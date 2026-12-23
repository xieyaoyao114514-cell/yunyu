'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const sharp = require('sharp');
const { isImage, isVideo } = require('./util');

function hasTool(cmd) {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawn(cmd, ['-version'], { stdio: 'ignore' });
    } catch {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } resolve(false); }, 5000);
    p.on('error', () => { clearTimeout(timer); resolve(false); });
    p.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}

function run(cmd, args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'ignore'] });
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { p.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`${cmd} timeout`));
    }, timeoutMs);
    p.on('error', (err) => { if (settled) return; settled = true; clearTimeout(timer); reject(err); });
    p.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(); else reject(new Error(`${cmd} exit ${code}`));
    });
  });
}

function runCapture(cmd, args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (err) {
      reject(err);
      return;
    }
    let out = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { p.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`${cmd} timeout`));
    }, timeoutMs);
    p.stdout.on('data', (d) => { if (out.length < 2 * 1024 * 1024) out += d; });
    p.on('error', (err) => { if (settled) return; settled = true; clearTimeout(timer); reject(err); });
    p.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(out); else reject(new Error(`${cmd} exit ${code}`));
    });
  });
}

// 缩略图管理器：图片用 sharp，视频用 ffmpeg（自动检测，缺失则降级为无缩略图）。
// 带并发限制与同一缩略图的请求合并，避免时间线一次滚动触发大量 ffmpeg 进程。
class ThumbManager {
  constructor(thumbsDir, { concurrency = 2 } = {}) {
    this.thumbsDir = thumbsDir;
    this.concurrency = concurrency;
    fs.mkdirSync(thumbsDir, { recursive: true });
    this.ffmpeg = null;
    this.ffprobe = null;
    this.queue = [];
    this.active = 0;
    this.inFlight = new Map();
  }

  async init() {
    const [ffmpeg, ffprobe] = await Promise.all([hasTool('ffmpeg'), hasTool('ffprobe')]);
    this.ffmpeg = ffmpeg ? 'ffmpeg' : null;
    this.ffprobe = ffprobe ? 'ffprobe' : null;
  }

  key(abs, st, w, h) {
    return crypto.createHash('sha1').update(`v2|${abs}|${st.mtimeMs}|${st.size}|${w}|${h}`).digest('hex') + '.jpg';
  }

  async get(abs, w, h) {
    const st = await fsp.stat(abs);
    if (!isImage(abs) && !(isVideo(abs) && this.ffmpeg)) throw new Error('unsupported media');
    const name = this.key(abs, st, w, h);
    const out = path.join(this.thumbsDir, name);
    if (await this._exists(out)) return out;

    const existing = this.inFlight.get(name);
    if (existing) return existing;

    const task = this._limited(() => this._generate(abs, st, w, h, out))
      .finally(() => { this.inFlight.delete(name); });
    this.inFlight.set(name, task);
    return task;
  }

  _limited(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this._drain();
    });
  }

  _drain() {
    while (this.active < this.concurrency && this.queue.length) {
      const job = this.queue.shift();
      this.active += 1;
      Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => {
        this.active -= 1;
        this._drain();
      });
    }
  }

  async _exists(file) {
    try { await fsp.access(file); return true; } catch { return false; }
  }

  async _generate(abs, st, w, h, out) {
    if (await this._exists(out)) return out;
    const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp.jpg`;
    try {
      if (isImage(abs)) {
        await this.imageThumb(abs, tmp, w, h);
      } else {
        const probe = await this.probeVideo(abs);
        const duration = probe ? probe.duration : 0;
        let t = 0;
        if (duration > 2) t = Math.min(Math.max(duration * 0.1, 0.1), 30);
        try {
          await this.videoThumb(abs, tmp, w, t);
        } catch {
          // 某些视频在目标时间点没有关键帧，退回到第一帧再试一次。
          await this.videoThumb(abs, tmp, w, 0);
        }
      }
      try {
        await fsp.rename(tmp, out);
      } catch (err) {
        // 并发进程可能已生成同名文件（Windows 下重命名行为略有不同）。
        if (await this._exists(out)) {
          await fsp.rm(tmp, { force: true }).catch(() => {});
          return out;
        }
        throw err;
      }
      return out;
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async imageThumb(abs, out, w, h) {
    await sharp(abs, { failOn: 'none', limitInputPixels: 100_000_000, sequentialRead: true })
      .rotate()
      .resize({ width: w, height: h, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: { r: 245, g: 243, b: 239 } })
      .jpeg({ quality: 82 })
      .toFile(out);
  }

  async probeVideo(abs) {
    if (!this.ffprobe) return null;
    try {
      const out = await runCapture(this.ffprobe, [
        '-v', 'error',
        '-show_entries', 'format=duration:format_tags=creation_time:stream=codec_type,width,height:stream_tags=rotate',
        '-of', 'json',
        abs
      ]);
      const j = JSON.parse(out);
      const fmt = j.format || {};
      const tags = fmt.tags || {};
      const streams = Array.isArray(j.streams) ? j.streams : [];
      const videoStream = streams.find((s) => s && s.codec_type === 'video') || {};
      let width = Number(videoStream.width) || 0;
      let height = Number(videoStream.height) || 0;
      const rotate = Math.abs(Number(videoStream.tags && videoStream.tags.rotate) || 0) % 180;
      if (rotate === 90) { const t = width; width = height; height = t; }
      return {
        duration: Number.parseFloat(fmt.duration) || 0,
        creationTime: tags.creation_time || tags.CREATION_TIME || null,
        width,
        height
      };
    } catch {
      return null;
    }
  }

  async videoThumb(abs, out, w, t) {
    const targetW = Math.max(64, Math.min(1280, w));
    await run(this.ffmpeg, [
      '-y', '-v', 'error',
      '-ss', String(t),
      '-i', abs,
      '-frames:v', '1',
      '-vf', `scale=${targetW}:-2`,
      '-q:v', '3',
      '-f', 'image2',
      out
    ], 30000);
  }

  /** Returns display dimensions for an image (orientation 5-8 swaps width/height). */
  async imageDimensions(abs) {
    try {
      const meta = await sharp(abs, { failOn: 'none', limitInputPixels: 400_000_000 }).metadata();
      let width = Number(meta.width) || 0;
      let height = Number(meta.height) || 0;
      const orientation = Number(meta.orientation) || 1;
      if (orientation >= 5 && orientation <= 8) { const t = width; width = height; height = t; }
      return { width, height };
    } catch {
      return { width: 0, height: 0 };
    }
  }
}

module.exports = { ThumbManager };
