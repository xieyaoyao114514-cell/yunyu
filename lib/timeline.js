'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const exifr = require('exifr');
const { isImage, isVideo } = require('./util');

// 无时区的拍摄时间（EXIF 的 "YYYY:MM:DD HH:MM:SS" 或 ffprobe 的朴素时间）按指定 IANA 时区解释。
// 这样服务器系统时区是 UTC 时，手机拍的 10:11 也不会被显示成 18:11。
function wallClockToEpoch(y, mo, day, h, mi, s, timeZone) {
  if (!timeZone) return new Date(y, mo - 1, day, h, mi, s).getTime();
  const guess = Date.UTC(y, mo - 1, day, h, mi, s);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  const fields = (ms) => {
    const out = {};
    for (const part of fmt.formatToParts(new Date(ms))) {
      if (part.type !== 'literal') out[part.type] = Number(part.value);
    }
    return out;
  };
  const asIfUtc = (f) => Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
  let offset = asIfUtc(fields(guess)) - guess;
  let target = guess - offset;
  // 在夏令时切换日再校一次，保证跨时区偏移的边界日期也正确。
  offset = asIfUtc(fields(target)) - target;
  return guess - offset;
}

// 解析 EXIF / 视频元数据中的日期，兼容 "YYYY:MM:DD HH:MM:SS" 与 ISO 格式。
// 带 Z / 显式时区偏移的 ISO 日期按绝对时刻解析；无时区的拍摄时间按 timeZone（默认服务器本地）解释。
function parseDate(v, timeZone) {
  if (v == null) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.trim();
    const m = /^(\d{4})[:/-](\d{2})[:/-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(s);
    if (m) {
      const t = wallClockToEpoch(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6], timeZone);
      return Number.isNaN(t) ? null : t;
    }
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

// 安卓 App 备份目录固定是 /手机备份/YYYY-MM-DD/，目录日期来自手机 MediaStore 的
// DATE_TAKEN / DATE_ADDED；旧备份没有 EXIF、视频也没有 creation_time 时，用它兜底，
// 避免把几个月前刚补传的老照片按服务器上传时间放到时间线最上面。
function backupFolderDate(relPath) {
  const m = /^\/?手机备份\/(\d{4})-(\d{2})-(\d{2})\//.exec(String(relPath || ''));
  if (!m) return null;
  const y = +m[1], mo = +m[2], day = +m[3];
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return null;
  const t = new Date(y, mo - 1, day, 12, 0, 0, 0);
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== day) return null;
  return t.getTime();
}

// 扫描整个存储目录，建立媒体（图片/视频）时间轴索引。
// 对未变化的文件复用上次索引里的拍摄时间和时长，避免每次重扫都运行 EXIF/ffprobe。
class Timeline {
  constructor(store, config, thumbs) {
    this.store = store;
    this.config = config;
    this.thumbs = thumbs;
    this.mediaTimezone = config.mediaTimezone || 'Asia/Shanghai';
    this.indexing = false;
    this._pending = false;
    this._timer = null;
    this._stopped = false;
  }

  status() {
    const idx = this.store.getIndex();
    return {
      indexing: this.indexing,
      pending: this.hasPendingWork(),
      lastUpdated: idx ? idx.updatedAt : 0,
      count: idx ? idx.items.length : 0
    };
  }

  hasPendingWork() { return this.indexing || this._pending || this._timer !== null; }

  get() { return this.store.getIndex(); }

  async rescan() {
    if (this._stopped) return false;
    if (this.indexing) { this._pending = true; return false; }
    this.indexing = true;
    try {
      do {
        this._pending = false;
        const items = await this.scan(this.config.storageRoot);
        if (this._stopped) return false;
        this.store.setIndex({ version: 3, updatedAt: Date.now(), items });
      } while (this._pending && !this._stopped);
      return true;
    } finally {
      this.indexing = false;
    }
  }

  // 文件发生变更后延迟重建索引（防抖）。
  rescanSoon(delay = 1200) {
    if (this._stopped) return;
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this._timer = null;
      this.rescan().catch((err) => console.error('时间轴扫描失败：', err.message));
    }, delay);
    if (this._timer.unref) this._timer.unref();
  }

  cancel() {
    this._stopped = true;
    this._pending = false;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  }

  async scan(root) {
    const old = this.store.getIndex();
    const cache = new Map(((old && old.items) || []).map((item) => [item.p, item]));
    const items = [];
    const thumbs = this.thumbs;
    const mediaTimezone = this.mediaTimezone;

    async function walk(dir, relBase) {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const name = e.name;
        if (name.startsWith('.') || e.isSymbolicLink()) continue;
        const abs = path.join(dir, name);
        if (e.isDirectory()) {
          await walk(abs, relBase + name + '/');
          continue;
        }
        if (!e.isFile()) continue;
        const img = isImage(name);
        const vid = isVideo(name);
        if (!img && !vid) continue;
        let st;
        try { st = await fsp.lstat(abs); } catch { continue; }
        if (!st.isFile()) continue;

        const p = relBase + name;
        const prev = cache.get(p);
        let d = st.mtimeMs;
        let dur = 0;
        let ds = 'mtime';

        // 旧版索引没有 ds：强制重算一次，让缺少 EXIF 的旧备份改用目录日期。
        if (prev && prev.m === st.mtimeMs && prev.s === st.size && prev.t && prev.ds) {
          d = prev.d;
          dur = prev.dur || 0;
          ds = prev.ds;
        } else if (img) {
          let parsed = null;
          try {
            // reviveValues:false 保留相机写入的墙上时间字符串，再按 mediaTimezone 解释。
            const exif = await exifr.parse(abs, { pick: ['DateTimeOriginal', 'CreateDate'], reviveValues: false });
            parsed = exif ? parseDate(exif.DateTimeOriginal || exif.CreateDate, mediaTimezone) : null;
          } catch { /* 无 EXIF 或解析失败时继续兜底 */ }
          if (parsed) { d = parsed; ds = 'exif'; }
          else {
            const folderDate = backupFolderDate(p);
            if (folderDate) { d = folderDate; ds = 'backup-folder'; }
          }
        } else if (vid && thumbs && thumbs.ffprobe) {
          const probe = await thumbs.probeVideo(abs);
          if (probe) {
            const parsed = probe.creationTime ? parseDate(probe.creationTime, mediaTimezone) : null;
            if (parsed) { d = parsed; ds = 'ffprobe'; }
            dur = probe.duration || 0;
          }
        }

        if (ds === 'mtime') {
          const folderDate = backupFolderDate(p);
          if (folderDate) { d = folderDate; ds = 'backup-folder'; }
        }

        items.push({ p, t: img ? 'image' : 'video', d, s: st.size, m: st.mtimeMs, dur, ds });
      }
    }

    await walk(root, '/');
    items.sort((a, b) => (b.d - a.d) || a.p.localeCompare(b.p));
    return items;
  }
}

module.exports = { Timeline, parseDate, backupFolderDate };
