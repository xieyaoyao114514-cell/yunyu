'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

// 固定预设让客户端只选“清晰度”，不暴露任意 ffmpeg 参数。
const PRESETS = {
  low: {
    label: '省流 480p',
    maxWidth: 854,
    maxHeight: 480,
    crf: 28,
    maxRate: '900k',
    bufSize: '1800k',
    audioBitrate: '96k',
    preset: 'veryfast'
  },
  medium: {
    label: '均衡 720p',
    maxWidth: 1280,
    maxHeight: 720,
    crf: 24,
    maxRate: '2200k',
    bufSize: '4400k',
    audioBitrate: '128k',
    preset: 'veryfast'
  }
};

const CACHE_VERSION = 'v1';
const STDERR_LIMIT = 4096;

function cleanError(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-2)
    .join(' / ')
    .slice(0, 240);
}

/**
 * 按需把视频转成小码率 H.264/AAC MP4，原子写入 dataDir/video-cache 并复用。
 * 同一缓存键的任务会合并；并发默认 1，避免小服务器被 ffmpeg 占满。
 */
class VideoTranscoder {
  constructor(cacheDir, options = {}) {
    this.cacheDir = cacheDir;
    this.ffmpeg = options.ffmpeg || null;
    this.maxBytes = Math.max(0, Number(options.maxBytes) || 0);
    this.concurrency = Math.max(1, Number(options.concurrency) || 1);
    this.timeoutMs = Math.max(30000, Number(options.timeoutMs) || 30 * 60 * 1000);
    this.queue = [];
    this.active = 0;
    this.jobs = new Map(); // cache key -> { status, error, createdAt }
  }

  async init() {
    await fsp.mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
    // 上次异常退出遗留的临时文件。只清理超过 1 天的，避免误删仍可能存在的进程输出。
    try {
      const entries = await fsp.readdir(this.cacheDir);
      const cutoff = Date.now() - 24 * 3600 * 1000;
      for (const name of entries) {
        if (!name.includes('.tmp.')) continue;
        const abs = path.join(this.cacheDir, name);
        try {
          const st = await fsp.stat(abs);
          if (st.mtimeMs < cutoff) await fsp.rm(abs, { force: true });
        } catch { /* ignore */ }
      }
    } catch { /* cache dir 刚创建 */ }
    await this._evict();
  }

  preset(quality) {
    return Object.prototype.hasOwnProperty.call(PRESETS, quality) ? PRESETS[quality] : null;
  }

  key(abs, st, quality) {
    return crypto.createHash('sha1')
      .update(`${CACHE_VERSION}|${abs}|${st.mtimeMs}|${st.size}|${quality}`)
      .digest('hex') + '.mp4';
  }

  cachePath(abs, st, quality) {
    return path.join(this.cacheDir, this.key(abs, st, quality));
  }

  async _isReady(file) {
    try {
      const st = await fsp.stat(file);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  _public(job) {
    if (!job) return { status: 'missing' };
    if (job.status === 'ready') return { status: 'ready' };
    if (job.status === 'failed') return { status: 'failed', error: job.error || '视频转码失败，请切换到原画或稍后重试' };
    return { status: 'processing' };
  }

  /** 查询状态。不会自动开始转码；先调用 prepare。 */
  async status(abs, st, quality) {
    if (!this.preset(quality)) return { status: 'invalid' };
    if (!this.ffmpeg) return { status: 'unavailable', error: '服务器未安装 ffmpeg，无法转码，请切换到原画播放' };
    const out = this.cachePath(abs, st, quality);
    if (await this._isReady(out)) return { status: 'ready' };
    const job = this.jobs.get(this.key(abs, st, quality));
    if (job && job.status === 'ready') this.jobs.delete(this.key(abs, st, quality));
    return this._public(job);
  }

  /** 开始或复用转码任务；立即返回当前状态，不等待 ffmpeg 完成。 */
  async prepare(abs, st, quality) {
    if (!this.preset(quality)) return { status: 'invalid' };
    if (!this.ffmpeg) return { status: 'unavailable', error: '服务器未安装 ffmpeg，无法转码，请切换到原画播放' };
    const key = this.key(abs, st, quality);
    const out = path.join(this.cacheDir, key);
    if (await this._isReady(out)) return { status: 'ready' };
    let job = this.jobs.get(key);
    if (job && job.status === 'ready') {
      if (await this._isReady(out)) return { status: 'ready' };
      this.jobs.delete(key);
      job = null;
    }
    if (!job || job.status === 'failed') {
      job = { key, status: 'processing', error: null, createdAt: Date.now(), abs, quality, size: st.size, mtimeMs: st.mtimeMs };
      this.jobs.set(key, job);
      this._enqueue(() => this._run(job, out)).catch(() => {});
    }
    return this._public(job);
  }

  /** 返回已就绪的缓存文件路径；未就绪时返回当前状态。 */
  async getReady(abs, st, quality) {
    const current = await this.status(abs, st, quality);
    if (current.status !== 'ready') return current;
    return { status: 'ready', path: this.cachePath(abs, st, quality) };
  }

  _enqueue(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this._drain();
    });
  }

  _drain() {
    while (this.active < this.concurrency && this.queue.length) {
      const item = this.queue.shift();
      this.active += 1;
      Promise.resolve().then(item.fn).then(item.resolve, item.reject).finally(() => {
        this.active -= 1;
        this._drain();
      });
    }
  }

  _args(abs, out, quality) {
    const p = PRESETS[quality];
    const scale = `scale=min(${p.maxWidth}\\,iw):min(${p.maxHeight}\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2`;
    return [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
      '-i', abs,
      '-map', '0:V:0',
      '-map', '0:a:0?',
      '-vf', scale,
      '-c:v', 'libx264',
      '-preset', p.preset,
      '-crf', String(p.crf),
      '-maxrate', p.maxRate,
      '-bufsize', p.bufSize,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', p.audioBitrate,
      '-ac', '2',
      '-sn', '-dn',
      '-movflags', '+faststart',
      '-f', 'mp4',
      out
    ];
  }

  _transcode(abs, out, quality) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(this.ffmpeg, this._args(abs, out, quality), {
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true
        });
      } catch (err) {
        reject(err);
        return;
      }
      let settled = false;
      let stderr = '';
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(new Error(`转码超时（超过 ${Math.round(this.timeoutMs / 60000)} 分钟）`));
      }, this.timeoutMs);
      if (timer.unref) timer.unref();
      child.on('error', (err) => finish(new Error(`无法启动 ffmpeg：${err.message}`)));
      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          stderr = (stderr + chunk.toString()).slice(-STDERR_LIMIT);
        });
      }
      child.on('close', (code, signal) => {
        if (code === 0) return finish(null);
        const detail = cleanError(stderr);
        finish(new Error(`视频转码失败${detail ? '：' + detail : (signal ? '（' + signal + '）' : '')}`));
      });
    });
  }

  async _run(job, out) {
    const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp.mp4`;
    try {
      const st = await fsp.stat(job.abs).catch(() => null);
      if (!st || !st.isFile() || st.size !== job.size || st.mtimeMs !== job.mtimeMs) {
        throw new Error('原视频已发生变化，请重新打开视频');
      }
      await this._transcode(job.abs, tmp, job.quality);
      const built = await fsp.stat(tmp).catch(() => null);
      if (!built || !built.isFile() || built.size === 0) throw new Error('转码没有生成有效的视频文件');
      if (await this._isReady(out)) await fsp.rm(tmp, { force: true }).catch(() => {});
      else await fsp.rename(tmp, out);
      job.status = 'ready';
      job.error = null;
      await this._evict();
    } catch (err) {
      job.status = 'failed';
      job.error = String((err && err.message) || '视频转码失败').slice(0, 240);
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async _evict() {
    if (!this.maxBytes) return;
    let entries;
    try { entries = await fsp.readdir(this.cacheDir); } catch { return; }
    const files = [];
    let total = 0;
    for (const name of entries) {
      if (!name.endsWith('.mp4') || name.includes('.tmp.')) continue;
      const abs = path.join(this.cacheDir, name);
      try {
        const st = await fsp.stat(abs);
        if (!st.isFile()) continue;
        total += st.size;
        files.push({ abs, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* ignore */ }
    }
    if (total <= this.maxBytes) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files) {
      if (total <= this.maxBytes) break;
      try {
        await fsp.rm(file.abs, { force: true });
        total -= file.size;
      } catch { /* Windows 下正在播放的文件可能暂时无法删除，下次再清理 */ }
    }
  }
}

module.exports = { VideoTranscoder, PRESETS };
