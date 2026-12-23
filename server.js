'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const mime = require('mime-types');
const { pipeline } = require('stream/promises');

const { loadConfig } = require('./lib/config');
const { Store } = require('./lib/store');
const {
  hashPassword, verifyPassword, randomToken, sha256, safeEqual, LoginLimiter
} = require('./lib/auth');
const {
  resolveInside, toPosixRel, extname, isImage, isVideo, isAudio, userPath, nameError, numberedName
} = require('./lib/util');
const { ThumbManager } = require('./lib/thumbs');
const { Timeline } = require('./lib/timeline');
const { VideoTranscoder } = require('./lib/video-transcoder');
const APP_VERSION = require('./package.json').version;

const COOKIE = 'nd_session';
const CHUNK_LIMIT = 8 * 1024 * 1024;
const THUMB_MIN = 32;
const THUMB_MAX = 2400;
const UPLOAD_RETENTION_MS = 7 * 24 * 3600 * 1000;
const SHARE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUBLIC_DIR = path.join(__dirname, 'public');

const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "style-src 'self'",
  "script-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'"
].join('; ');

const INLINE_IMAGE_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/x-icon'
]);

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

class KeyedMutex {
  constructor() { this.tails = new Map(); }

  async run(key, fn) {
    const previous = this.tails.get(key) || Promise.resolve();
    const result = previous.then(fn, fn);
    const guard = result.catch(() => {});
    this.tails.set(key, guard);
    try {
      return await result;
    } finally {
      if (this.tails.get(key) === guard) this.tails.delete(key);
    }
  }
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    try { out[key] = decodeURIComponent(value); } catch { out[key] = value; }
  }
  return out;
}

function serializeCookie(name, value, maxAgeSeconds) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (maxAgeSeconds != null) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
  return parts.join('; ');
}

function clientIp(req) { return req.socket.remoteAddress || 'unknown'; }

function clampThumb(v, fallback = 480) {
  const n = Number.parseInt(v, 10);
  return Math.min(THUMB_MAX, Math.max(THUMB_MIN, Number.isFinite(n) ? n : fallback));
}

function fileContentDisposition(name, inline) {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function isInlineMime(type) {
  return INLINE_IMAGE_TYPES.has(type) || type.startsWith('video/') || type.startsWith('audio/');
}

function diskSpace(dir) {
  if (typeof fs.statfsSync !== 'function') return null;
  try {
    const s = fs.statfsSync(dir);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

function describeEntry(name, st) {
  const isDir = st.isDirectory();
  let mediaType = null;
  if (!isDir) {
    if (isVideo(name)) mediaType = 'video';
    else if (isImage(name)) mediaType = 'image';
    else if (isAudio(name)) mediaType = 'audio';
  }
  return {
    name,
    type: isDir ? 'dir' : 'file',
    size: isDir ? 0 : st.size,
    mtime: st.mtimeMs,
    ext: isDir ? '' : extname(name),
    media: !!mediaType,
    mediaType
  };
}

async function lstatOrNull(abs) {
  try { return await fsp.lstat(abs); } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

// 逐级检查 root 到 abs 之间没有任何符号链接；缺失时返回 null。
// 这是阻止用户文件 API 通过符号链接逃逸出存储目录 / 分享目录的关键。
async function lstatNoSymlink(root, abs) {
  const rootAbs = path.resolve(root);
  const rel = path.relative(rootAbs, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw httpError(403, '禁止访问指定路径之外的目录');
  let current = rootAbs;
  let st;
  try { st = await fsp.lstat(current); } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) throw httpError(403, '不能访问符号链接');
  for (const seg of rel ? rel.split(path.sep) : []) {
    current = path.join(current, seg);
    try { st = await fsp.lstat(current); } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    }
    if (st.isSymbolicLink()) throw httpError(403, '不能访问符号链接');
  }
  return st;
}

async function getExistingSafe(root, rel) {
  const abs = userPath(root, rel == null || rel === '' ? '/' : rel);
  const st = await lstatNoSymlink(root, abs);
  if (!st) throw httpError(404, '文件或文件夹不存在');
  return { abs, st, rel: toPosixRel(root, abs) };
}

async function ensureDirSegments(root, rel) {
  const abs = userPath(root, rel == null || rel === '' ? '/' : rel);
  let current = root;
  for (const seg of path.relative(root, abs).split(path.sep).filter(Boolean)) {
    const error = nameError(seg);
    if (error) throw httpError(400, error);
    current = path.join(current, seg);
    const st = await lstatNoSymlink(root, current);
    if (st) {
      if (!st.isDirectory()) throw httpError(409, `“${seg}”不是文件夹`);
    } else {
      await fsp.mkdir(current);
    }
  }
  return { abs: current, st: await fsp.lstat(current), rel: toPosixRel(root, current) };
}

async function uniqueDestination(dirAbs, name) {
  for (let n = 0; n < 10000; n++) {
    const target = path.join(dirAbs, numberedName(name, n));
    if (!(await lstatOrNull(target))) return target;
  }
  throw httpError(409, '同名文件过多，无法生成新名称');
}

async function listDirectory(dirAbs) {
  const entries = await fsp.readdir(dirAbs, { withFileTypes: true });
  const list = [];
  for (const e of entries) {
    if (!e.name || e.name.startsWith('.')) continue;
    const abs = path.join(dirAbs, e.name);
    let st;
    try { st = await fsp.lstat(abs); } catch { continue; }
    if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) continue;
    list.push(describeEntry(e.name, st));
  }
  list.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
  });
  return list;
}

function updateSharesAfterRename(shares, oldRel, newRel) {
  let changed = false;
  for (const share of Object.values(shares)) {
    let touched = false;
    if (share.path === oldRel) {
      share.path = newRel;
      touched = true;
    } else if (share.path.startsWith(oldRel + '/')) {
      share.path = newRel + share.path.slice(oldRel.length);
      touched = true;
    }
    if (touched) {
      share.name = path.posix.basename(share.path) || share.name;
      changed = true;
    }
  }
  return changed;
}

function removeSharesUnder(shares, rel) {
  let changed = false;
  for (const [id, share] of Object.entries(shares)) {
    if (share.path === rel || share.path.startsWith(rel + '/')) {
      delete shares[id];
      changed = true;
    }
  }
  return changed;
}

function isSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function updateBackupPathsAfterRename(backups, oldRel, newRel) {
  let changed = false;
  for (const record of Object.values(backups)) {
    if (!record || typeof record.path !== 'string') continue;
    let touched = false;
    if (record.path === oldRel) {
      record.path = newRel;
      touched = true;
    } else if (record.path.startsWith(oldRel + '/')) {
      record.path = newRel + record.path.slice(oldRel.length);
      touched = true;
    }
    if (touched) {
      record.name = path.posix.basename(record.path) || record.name;
      changed = true;
    }
  }
  return changed;
}

function removeBackupsUnder(backups, rel) {
  let changed = false;
  for (const [hash, record] of Object.entries(backups)) {
    if (record && (record.path === rel || record.path.startsWith(rel + '/'))) {
      delete backups[hash];
      changed = true;
    }
  }
  return changed;
}

function hashFile(abs) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(abs);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function sharePublicJson(share) {
  return {
    id: share.id,
    name: share.name,
    path: share.path,
    type: share.type,
    createdAt: share.createdAt,
    expiresAt: share.expiresAt || null,
    hasPassword: !!share.password,
    expired: !!(share.expiresAt && share.expiresAt <= Date.now()),
    url: `/s/${share.id}`
  };
}

async function streamFile(req, res, abs, st, { forceDownload = false } = {}) {
  const name = path.basename(abs);
  const baseType = mime.lookup(name) || 'application/octet-stream';
  const inline = !forceDownload && isInlineMime(baseType);
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const lastModified = st.mtime.toUTCString();

  res.setHeader('Content-Type', baseType);
  res.setHeader('Content-Disposition', fileContentDisposition(name, inline));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");

  if (!req.headers.range && req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return;
  }

  const total = st.size;
  let rangeHeader = req.headers.range;
  if (rangeHeader && req.headers['if-range'] && req.headers['if-range'] !== etag && req.headers['if-range'] !== lastModified) {
    rangeHeader = null;
  }

  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
    let start = 0;
    let end = total - 1;
    let valid = !!m && !(m[1] === '' && m[2] === '') && total > 0;
    if (valid) {
      if (m[1] === '') {
        const suffix = Number(m[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) valid = false;
        else start = Math.max(total - suffix, 0);
      } else {
        start = Number(m[1]);
        end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= total) valid = false;
      }
    }
    if (!valid) {
      res.status(416);
      res.setHeader('Content-Range', `bytes */${total}`);
      res.end();
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', end - start + 1);
    try {
      await pipeline(fs.createReadStream(abs, { start, end }), res);
    } catch (err) {
      if (!['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET'].includes(err.code)) throw err;
    }
    return;
  }

  res.setHeader('Content-Length', total);
  if (req.method === 'HEAD') { res.end(); return; }
  try {
    await pipeline(fs.createReadStream(abs), res);
  } catch (err) {
    if (!['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET'].includes(err.code)) throw err;
  }
}

async function sendThumb(res, thumbPath, cacheControl = 'private, max-age=86400') {
  const st = await fsp.stat(thumbPath);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('Content-Length', st.size);
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  await pipeline(fs.createReadStream(thumbPath), res);
}

async function createApp(options = {}) {
  const config = options.config || loadConfig(options.configPath);
  const store = new Store(config.dataDir, config.storageRoot);
  const thumbs = new ThumbManager(store.thumbsDir);
  await thumbs.init();
  const timeline = new Timeline(store, config, thumbs);
  const transcoder = new VideoTranscoder(path.join(config.dataDir, 'video-cache'), {
    ffmpeg: thumbs.ffmpeg,
    maxBytes: config.videoCacheMaxBytes,
    concurrency: 1
  });
  await transcoder.init();
  /** 上传/启动/重新扫描后，自动把视频转成 720p 缓存，观看时无需再等待转码。 */
  async function warmVideoFile(abs) {
    try {
      if (!isVideo(abs)) return;
      const st = await fsp.stat(abs);
      if (st.isFile()) await transcoder.prepare(abs, st, 'medium');
    } catch (err) {
      console.error('自动预转码排队失败：', err && err.message ? err.message : err);
    }
  }
  async function warmAllVideoTranscodes() {
    const idx = timeline.get();
    if (!idx || !Array.isArray(idx.items)) return;
    for (const it of idx.items) {
      if (it.t !== 'video') continue;
      try {
        const info = await getExistingSafe(config.storageRoot, it.p);
        if (info.st.isFile()) await transcoder.prepare(info.abs, info.st, 'medium');
      } catch { /* 文件可能在扫描后被移动或删除 */ }
    }
  }
  const loginLimiter = new LoginLimiter();
  const shareLimiter = new LoginLimiter();
  const secret = store.getSecret();
  const uploadLocks = new KeyedMutex();
  const backupLocks = new KeyedMutex();

  async function backupRecordAvailable(record) {
    if (!record || typeof record.path !== 'string' || !Number.isSafeInteger(record.size)) return false;
    try {
      const info = await getExistingSafe(config.storageRoot, record.path);
      return info.st.isFile() && info.st.size === record.size;
    } catch {
      return false;
    }
  }

  const app = express();
  app.disable('x-powered-by');

  // ---------- 元数据辅助 ----------
  function issueSession(res) {
    const token = randomToken(32);
    const now = Date.now();
    const maxAgeMs = Math.round(config.tokenDays * 86400000);
    const sessions = store.getSessions();
    for (const [id, s] of Object.entries(sessions)) {
      if (!s || s.expiresAt <= now) delete sessions[id];
    }
    sessions[sha256(token)] = { createdAt: now, expiresAt: now + maxAgeMs };
    store.setSessions(sessions);
    res.append('Set-Cookie', serializeCookie(COOKIE, token, maxAgeMs / 1000));
  }

function getSession(req) {
  let token = parseCookies(req)[COOKIE];
  // 安卓原生播放器/部分系统下载器在后续 Range 请求里不稳定携带 Cookie；
  // 仅对媒体读取接口允许 ?token= 会话令牌，保证视频能在播放器内直连播放。
  if (!token && (req.method === 'GET' || req.method === 'HEAD')
      && ['/api/video', '/api/download', '/api/thumb'].includes(req.path)
      && req.query && typeof req.query.token === 'string') {
    token = req.query.token;
  }
  if (!token) return null;
    const id = sha256(token);
    const sessions = store.getSessions();
    const session = sessions[id];
    if (!session) return null;
    if (!session.expiresAt || session.expiresAt <= Date.now()) {
      delete sessions[id];
      store.setSessions(sessions);
      return null;
    }
    return { id, session, token };
  }

  function signGrant(share) {
    const now = Date.now();
    const hardExpiry = share.expiresAt || Infinity;
    const exp = Math.min(now + Math.round(config.shareTokenDays * 86400000), hardExpiry);
    if (exp <= now) return null;
    const signature = crypto.createHmac('sha256', `${secret}:${share.authSalt}`)
      .update(`${share.id}|${exp}`).digest('base64url');
    return `${exp}.${signature}`;
  }

  function verifyGrant(share, token) {
    if (!token || typeof token !== 'string') return false;
    const i = token.indexOf('.');
    if (i <= 0) return false;
    const exp = Number(token.slice(0, i));
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = crypto.createHmac('sha256', `${secret}:${share.authSalt}`)
      .update(`${share.id}|${exp}`).digest('base64url');
    return safeEqual(token.slice(i + 1), expected);
  }

  function shareCookieName(id) { return `nd_share_${id}`; }

  function findShare(id) {
    if (!SHARE_ID_RE.test(String(id || ''))) throw httpError(404, '分享链接不存在或已失效');
    const shares = store.getShares();
    const share = shares[id];
    if (!share) throw httpError(404, '分享链接不存在或已失效');
    if (share.expiresAt && share.expiresAt <= Date.now()) throw httpError(410, '分享链接已过期');
    return share;
  }

  async function shareSource(share) {
    try {
      return await getExistingSafe(config.storageRoot, share.path);
    } catch (err) {
      if (err.status === 404) throw httpError(404, '分享的内容不存在或已被删除');
      throw err;
    }
  }

  async function shareAccess(req) {
    const share = findShare(req.params.id);
    if (share.password) {
      const token = parseCookies(req)[shareCookieName(share.id)];
      if (!verifyGrant(share, token)) {
        const err = httpError(401, '此分享需要访问密码');
        err.shareAuth = true;
        throw err;
      }
    }
    const source = await shareSource(share);
    return { share, source };
  }

  // ---------- 磁盘占用 ----------
  let usageCache = { value: 0, at: 0 };
  function invalidateUsage() { usageCache = { value: 0, at: 0 }; }

  async function usedBytes() {
    if (Date.now() - usageCache.at < 30000) return usageCache.value;
    let total = 0;
    async function walk(dir) {
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) await walk(abs);
        else if (e.isFile()) {
          try { total += (await fsp.lstat(abs)).size; } catch { /* 文件可能刚被移走 */ }
        }
      }
    }
    await walk(config.storageRoot);
    usageCache = { value: total, at: Date.now() };
    return total;
  }

  // ---------- 上传临时文件 ----------
  function uploadMetaPath(id) { return path.join(store.uploadsDir, id + '.json'); }
  function uploadPartPath(id) { return path.join(store.uploadsDir, id + '.part'); }

  async function loadUpload(id) {
    if (!UPLOAD_ID_RE.test(String(id || ''))) return null;
    let meta;
    try { meta = JSON.parse(await fsp.readFile(uploadMetaPath(id), 'utf8')); }
    catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    if (!meta || meta.id !== id || !Number.isSafeInteger(meta.size) || meta.size < 0) return null;
    let st;
    try { st = await fsp.lstat(uploadPartPath(id)); } catch { return null; }
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return { ...meta, received: st.size };
  }

  async function cleanStaleUploads() {
    let entries;
    try { entries = await fsp.readdir(store.uploadsDir); } catch { return; }
    const cutoff = Date.now() - UPLOAD_RETENTION_MS;
    for (const name of entries) {
      const abs = path.join(store.uploadsDir, name);
      try {
        if (name.endsWith('.json') || name.endsWith('.part')) {
          const id = name.slice(0, name.lastIndexOf('.'));
          const jsonStat = await lstatOrNull(path.join(store.uploadsDir, id + '.json'));
          const partStat = await lstatOrNull(path.join(store.uploadsDir, id + '.part'));
          if (jsonStat && partStat) {
            // 只有元数据和临时分片都超过保留期才清理，避免误删仍在续传的会话。
            if (jsonStat.mtimeMs < cutoff && partStat.mtimeMs < cutoff) {
              await fsp.rm(path.join(store.uploadsDir, id + '.part'), { force: true });
              await fsp.rm(path.join(store.uploadsDir, id + '.json'), { force: true });
            }
          } else {
            const st = await lstatOrNull(abs);
            if (st && st.mtimeMs < cutoff) await fsp.rm(abs, { recursive: true, force: true });
          }
        } else {
          const st = await lstatOrNull(abs);
          if (st && st.mtimeMs < cutoff) await fsp.rm(abs, { recursive: true, force: true });
        }
      } catch { /* 忽略单条清理失败 */ }
    }
  }

  await cleanStaleUploads();
  const staleTimer = setInterval(() => { cleanStaleUploads().catch(() => {}); }, 6 * 3600 * 1000);
  if (staleTimer.unref) staleTimer.unref();

  // ---------- 全局中间件 ----------
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', CSP);
    if (req.path.startsWith('/api/') || req.path.startsWith('/s/')) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    }
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  // 对浏览器发起的写请求做同源校验（SameSite Cookie 之外再补一层）。
  app.use('/api', (req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      if (req.headers['sec-fetch-site'] === 'cross-site') {
        return res.status(403).json({ error: '已拒绝跨站请求' });
      }
      const origin = req.headers.origin;
      if (origin) {
        try {
          if (new URL(origin).host !== req.headers.host) return res.status(403).json({ error: '已拒绝跨站请求' });
        } catch {
          return res.status(403).json({ error: '已拒绝跨站请求' });
        }
      }
    }
    next();
  });

  // ---------- 认证（公开） ----------
  app.get('/api/auth/status', (req, res) => {
    const user = store.getUser();
    res.json({ authed: !!getSession(req), needsSetup: !user });
  });

  app.post('/api/auth/login', (req, res) => {
    const key = clientIp(req);
    const gate = loginLimiter.check(key);
    if (gate.blocked) {
      res.setHeader('Retry-After', String(gate.retryAfter));
      return res.status(429).json({ error: '尝试次数过多，请稍后再试' });
    }
    const user = store.getUser();
    if (!user) return res.status(503).json({ error: '尚未设置访问密码，请先在服务器上运行 netdisk-admin set-password' });
    const pwd = req.body && req.body.password;
    if (typeof pwd !== 'string' || pwd.length > 512) return res.status(400).json({ error: '密码格式不正确' });
    if (!verifyPassword(pwd, user.salt, user.hash)) {
      loginLimiter.fail(key);
      return res.status(401).json({ error: '密码错误' });
    }
    loginLimiter.success(key);
    issueSession(res);
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = parseCookies(req)[COOKIE];
    if (token) {
      const sessions = store.getSessions();
      const id = sha256(token);
      if (sessions[id]) { delete sessions[id]; store.setSessions(sessions); }
    }
    res.append('Set-Cookie', serializeCookie(COOKIE, '', 0));
    res.json({ ok: true });
  });

  function requireAuth(req, res, next) {
    const session = getSession(req);
    if (!session) return res.status(401).json({ error: '请先登录' });
    req.session = session;
    next();
  }

  app.post('/api/auth/change-password', requireAuth, (req, res) => {
    const user = store.getUser();
    if (!user) return res.status(400).json({ error: '尚未初始化账号' });
    const { oldPassword, newPassword } = req.body || {};
    if (!verifyPassword(String(oldPassword == null ? '' : oldPassword), user.salt, user.hash)) {
      return res.status(400).json({ error: '原密码错误' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 10 || newPassword.length > 128) {
      return res.status(400).json({ error: '新密码长度需为 10–128 位' });
    }
    if (newPassword === oldPassword) return res.status(400).json({ error: '新密码不能与原密码相同' });
    const salt = crypto.randomBytes(16).toString('hex');
    store.setUser({ salt, hash: hashPassword(newPassword, salt), algo: 'scrypt', updatedAt: Date.now() });
    store.setSessions({});
    issueSession(res);
    res.json({ ok: true });
  });

  // 安卓 App 每次打开时续期登录会话；旧令牌立即失效并下发新 Cookie。
  app.post('/api/auth/refresh', requireAuth, (req, res) => {
    const sessions = store.getSessions();
    if (sessions[req.session.id]) {
      delete sessions[req.session.id];
      store.setSessions(sessions);
    }
    issueSession(res);
    res.json({ ok: true });
  });

  // ---------- 公开分享（无需登录） ----------
  const publicRouter = express.Router();

  publicRouter.get('/shares/:id', wrap(async (req, res) => {
    const share = findShare(req.params.id);
    const token = parseCookies(req)[shareCookieName(share.id)];
    const unlocked = !share.password || verifyGrant(share, token);
    if (!unlocked) {
      return res.json({
        name: share.name,
        type: share.type,
        hasPassword: true,
        unlocked: false,
        expiresAt: share.expiresAt || null
      });
    }
    const source = await shareSource(share);
    const type = source.st.isDirectory() ? 'folder' : 'file';
    res.json({
      name: path.basename(source.abs) || '存储根目录',
      type,
      size: type === 'file' ? source.st.size : null,
      mtime: source.st.mtimeMs,
      hasPassword: !!share.password,
      unlocked: true,
      expiresAt: share.expiresAt || null,
      createdAt: share.createdAt
    });
  }));

  publicRouter.post('/shares/:id/unlock', wrap(async (req, res) => {
    const share = findShare(req.params.id);
    if (!share.password) return res.json({ ok: true });
    const key = `${share.id}|${clientIp(req)}`;
    const gate = shareLimiter.check(key);
    if (gate.blocked) {
      res.setHeader('Retry-After', String(gate.retryAfter));
      return res.status(429).json({ error: '尝试次数过多，请稍后再试' });
    }
    const pwd = req.body && req.body.password;
    if (typeof pwd !== 'string' || !verifyPassword(pwd, share.password.salt, share.password.hash)) {
      shareLimiter.fail(key);
      return res.status(401).json({ error: '访问密码错误' });
    }
    shareLimiter.success(key);
    const grant = signGrant(share);
    if (!grant) return res.status(410).json({ error: '分享链接已过期' });
    const remainingSec = share.expiresAt ? Math.ceil((share.expiresAt - Date.now()) / 1000) : config.shareTokenDays * 86400;
    res.append('Set-Cookie', serializeCookie(shareCookieName(share.id), grant, Math.min(config.shareTokenDays * 86400, remainingSec)));
    res.json({ ok: true });
  }));

  publicRouter.get('/shares/:id/browse', wrap(async (req, res) => {
    const { source } = await shareAccess(req);
    if (!source.st.isDirectory()) {
      return res.json({
        kind: 'file',
        current: '/',
        entries: [describeEntry(path.basename(source.abs), source.st)]
      });
    }
    const rel = req.query.path == null || req.query.path === '' ? '/' : req.query.path;
    const dir = await getExistingSafe(source.abs, rel);
    if (!dir.st.isDirectory()) throw httpError(400, '这不是文件夹');
    res.json({ kind: 'folder', current: dir.rel, entries: await listDirectory(dir.abs) });
  }));

  publicRouter.get('/shares/:id/download', wrap(async (req, res) => {
    const { source } = await shareAccess(req);
    let target = source;
    if (source.st.isDirectory()) {
      const rel = req.query.path;
      if (typeof rel !== 'string' || !rel || rel === '/') throw httpError(400, '请选择要下载的文件');
      target = await getExistingSafe(source.abs, rel);
      if (!target.st.isFile()) throw httpError(400, '文件夹暂不支持直接下载');
    } else if (!source.st.isFile()) {
      throw httpError(404, '分享的内容不存在或已被删除');
    }
    await streamFile(req, res, target.abs, target.st, { forceDownload: req.query.dl === '1' });
  }));

  publicRouter.get('/shares/:id/thumb', wrap(async (req, res) => {
    const { source } = await shareAccess(req);
    let target = source;
    if (source.st.isDirectory()) {
      const rel = req.query.path;
      if (typeof rel !== 'string' || !rel) throw httpError(400, '缺少文件路径');
      target = await getExistingSafe(source.abs, rel);
    }
    if (!target.st.isFile()) throw httpError(404, '无法生成的缩略图');
    try {
      const thumbPath = await thumbs.get(target.abs, clampThumb(req.query.w, 480), clampThumb(req.query.h, 480));
      await sendThumb(res, thumbPath, 'private, max-age=3600');
    } catch (err) {
      if (String(err.message).includes('unsupported')) return res.status(404).json({ error: '该文件没有缩略图' });
      throw err;
    }
  }));

  publicRouter.use((req, res) => res.status(404).json({ error: 'not found' }));
  app.use('/api/public', publicRouter);

  // ---------- 以下所有 /api 路由都需要登录 ----------
  app.use('/api', requireAuth);

  // ---------- 文件浏览 ----------
  app.get('/api/browse', wrap(async (req, res) => {
    const info = await getExistingSafe(config.storageRoot, req.query.path == null ? '/' : req.query.path);
    if (!info.st.isDirectory()) throw httpError(400, '这不是文件夹');
    res.json({ current: info.rel, entries: await listDirectory(info.abs) });
  }));

  app.get('/api/stats', wrap(async (req, res) => {
    const used = await usedBytes();
    const disk = diskSpace(config.storageRoot);
    const idx = timeline.get();
    res.json({
      used,
      total: disk ? disk.total : null,
      free: disk ? disk.free : null,
      ffmpeg: !!thumbs.ffmpeg,
      photos: idx ? idx.items.filter((i) => i.t === 'image').length : 0,
      videos: idx ? idx.items.filter((i) => i.t === 'video').length : 0
    });
  }));

  // ---------- 安卓自动备份：按 SHA-256 去重 ----------
  app.post('/api/backup/check', wrap(async (req, res) => {
    const hashes = req.body && req.body.hashes;
    if (!Array.isArray(hashes) || hashes.length > 500) throw httpError(400, 'hashes 必须是最多 500 项的数组');
    const unique = [...new Set(hashes.map((h) => (typeof h === 'string' ? h.toLowerCase() : '')))].filter(isSha256);
    const backups = store.getBackups();
    const known = {};
    let changed = false;
    for (const hash of unique) {
      const record = backups[hash];
      if (!record) continue;
      if (await backupRecordAvailable(record)) {
        known[hash] = {
          path: record.path,
          name: record.name || path.posix.basename(record.path),
          size: record.size
        };
      } else {
        delete backups[hash];
        changed = true;
      }
    }
    if (changed) store.setBackups(backups);
    res.json({ known });
  }));

  // ---------- 文件夹 / 重命名 / 移动 ----------
  app.post('/api/mkdir', wrap(async (req, res) => {
    const { path: rel, name } = req.body || {};
    const error = nameError(name);
    if (error) throw httpError(400, error);
    const base = await getExistingSafe(config.storageRoot, rel == null || rel === '' ? '/' : rel);
    if (!base.st.isDirectory()) throw httpError(400, '目标不是文件夹');
    const target = path.join(base.abs, name);
    if (await lstatOrNull(target)) throw httpError(409, '已存在同名项');
    await fsp.mkdir(target);
    res.json({ ok: true, path: toPosixRel(config.storageRoot, target) });
  }));

  app.post('/api/rename', wrap(async (req, res) => {
    const { path: rel, newName } = req.body || {};
    const error = nameError(newName);
    if (error) throw httpError(400, error);
    const source = await getExistingSafe(config.storageRoot, rel);
    if (source.rel === '/') throw httpError(400, '不能重命名根目录');
    const target = path.join(path.dirname(source.abs), newName);
    if (await lstatOrNull(target)) throw httpError(409, '已存在同名项');
    await fsp.rename(source.abs, target);
    const newRel = toPosixRel(config.storageRoot, target);
    const shares = store.getShares();
    if (updateSharesAfterRename(shares, source.rel, newRel)) store.setShares(shares);
    const backups = store.getBackups();
    if (updateBackupPathsAfterRename(backups, source.rel, newRel)) store.setBackups(backups);
    timeline.rescanSoon(600);
    res.json({ ok: true, path: newRel });
  }));

  app.post('/api/move', wrap(async (req, res) => {
    const { paths, dest } = req.body || {};
    if (!Array.isArray(paths) || !paths.length || paths.length > 1000) throw httpError(400, '请选择要移动的项目');
    const destInfo = await getExistingSafe(config.storageRoot, dest == null || dest === '' ? '/' : dest);
    if (!destInfo.st.isDirectory()) throw httpError(400, '目标不是文件夹');

    const sources = [];
    const seen = new Set();
    for (const rel of paths) {
      const info = await getExistingSafe(config.storageRoot, rel);
      if (info.rel === '/') throw httpError(400, '不能移动根目录');
      if (seen.has(info.rel)) continue;
      seen.add(info.rel);
      if (destInfo.abs === info.abs || destInfo.abs.startsWith(info.abs + path.sep)) {
        throw httpError(400, '不能把文件夹移动到它自己内部');
      }
      sources.push(info);
    }
    for (let i = 0; i < sources.length; i++) {
      for (let j = 0; j < sources.length; j++) {
        if (i !== j && sources[j].rel.startsWith(sources[i].rel + '/')) {
          throw httpError(400, '不能同时移动父文件夹和其中的项目');
        }
      }
    }
    const plans = [];
    const targetSet = new Set();
    for (const info of sources) {
      const target = path.join(destInfo.abs, path.basename(info.abs));
      if (targetSet.has(target)) throw httpError(409, '选中的项目中有同名项');
      targetSet.add(target);
      if (await lstatOrNull(target)) throw httpError(409, `目标已存在：${path.basename(target)}`);
      plans.push({ info, target, newRel: toPosixRel(config.storageRoot, target) });
    }

    const moved = [];
    try {
      for (const plan of plans) {
        await fsp.rename(plan.info.abs, plan.target);
        moved.push(plan);
      }
    } catch (err) {
      for (const plan of moved.reverse()) {
        await fsp.rename(plan.target, plan.info.abs).catch(() => {});
      }
      throw httpError(500, '移动失败，已尽量恢复到原位置');
    }
    const shares = store.getShares();
    let changed = false;
    for (const plan of moved) {
      if (updateSharesAfterRename(shares, plan.info.rel, plan.newRel)) changed = true;
    }
    if (changed) store.setShares(shares);
    const backups = store.getBackups();
    let backupsChanged = false;
    for (const plan of moved) {
      if (updateBackupPathsAfterRename(backups, plan.info.rel, plan.newRel)) backupsChanged = true;
    }
    if (backupsChanged) store.setBackups(backups);
    timeline.rescanSoon(600);
    res.json({ ok: true, moved: moved.length });
  }));

  // ---------- 删除（移入回收站） ----------
  app.post('/api/delete', wrap(async (req, res) => {
    const { paths } = req.body || {};
    if (!Array.isArray(paths) || !paths.length || paths.length > 1000) throw httpError(400, '请选择要删除的项目');
    const sources = [];
    const seen = new Set();
    for (const rel of paths) {
      const info = await getExistingSafe(config.storageRoot, rel);
      if (info.rel === '/') throw httpError(400, '不能删除根目录');
      if (seen.has(info.rel)) continue;
      seen.add(info.rel);
      sources.push(info);
    }
    for (let i = 0; i < sources.length; i++) {
      for (let j = 0; j < sources.length; j++) {
        if (i !== j && sources[j].rel.startsWith(sources[i].rel + '/')) {
          throw httpError(400, '不能同时删除父文件夹和其中的项目');
        }
      }
    }

    const trash = store.getTrash();
    const shares = store.getShares();
    const backups = store.getBackups();
    const deleted = [];
    const failed = [];
    let sharesChanged = false;
    let backupsChanged = false;
    for (const info of sources) {
      const id = crypto.randomBytes(12).toString('hex');
      try {
        await fsp.rename(info.abs, path.join(store.trashDir, id));
        trash[id] = {
          name: path.basename(info.abs),
          original: info.rel,
          type: info.st.isDirectory() ? 'dir' : 'file',
          size: info.st.isDirectory() ? 0 : info.st.size,
          deletedAt: Date.now()
        };
        deleted.push(info.rel);
        if (removeSharesUnder(shares, info.rel)) sharesChanged = true;
        if (removeBackupsUnder(backups, info.rel)) backupsChanged = true;
      } catch (err) {
        failed.push({ path: info.rel, error: err.code === 'ENOSPC' ? '存储空间不足' : '移动失败' });
      }
    }
    store.setTrash(trash);
    if (sharesChanged) store.setShares(shares);
    if (backupsChanged) store.setBackups(backups);
    if (deleted.length) { timeline.rescanSoon(500); invalidateUsage(); }
    if (!deleted.length && failed.length) throw httpError(500, `删除失败：${failed[0].error}`);
    res.json({ ok: true, deleted, failed });
  }));

  // ---------- 回收站 ----------
  app.get('/api/trash', wrap(async (req, res) => {
    const trash = store.getTrash();
    const entries = [];
    for (const [id, rec] of Object.entries(trash)) {
      if (!rec || !/^[a-f0-9]{16,64}$/.test(id)) continue;
      let st;
      try { st = await fsp.lstat(path.join(store.trashDir, id)); } catch { continue; }
      entries.push({ id, name: rec.name, original: rec.original, type: rec.type || 'file', size: rec.size || 0, deletedAt: rec.deletedAt || 0, mtime: st.mtimeMs });
    }
    entries.sort((a, b) => b.deletedAt - a.deletedAt);
    res.json({ entries });
  }));

  app.post('/api/trash/restore', wrap(async (req, res) => {
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) throw httpError(400, '请选择要恢复的项目');
    const trash = store.getTrash();
    const restored = [];
    const failed = [];
    for (const id of ids) {
      if (typeof id !== 'string' || !/^[a-f0-9]{16,64}$/.test(id) || !trash[id]) {
        failed.push({ id, error: '记录不存在' });
        continue;
      }
      const rec = trash[id];
      const src = path.join(store.trashDir, id);
      try {
        const srcStat = await lstatOrNull(src);
        if (!srcStat || srcStat.isSymbolicLink()) throw new Error('源文件不存在');
        const parentRel = path.posix.dirname(rec.original);
        const parent = await ensureDirSegments(config.storageRoot, parentRel === '.' ? '/' : parentRel);
        const target = await uniqueDestination(parent.abs, path.posix.basename(rec.original));
        await fsp.rename(src, target);
        delete trash[id];
        restored.push({ id, path: toPosixRel(config.storageRoot, target) });
      } catch (err) {
        failed.push({ id, error: err.message || '恢复失败' });
      }
    }
    store.setTrash(trash);
    if (restored.length) { timeline.rescanSoon(600); invalidateUsage(); }
    res.json({ ok: true, restored, failed });
  }));

  app.post('/api/trash/delete', wrap(async (req, res) => {
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) throw httpError(400, '请选择要彻底删除的项目');
    const trash = store.getTrash();
    for (const id of ids) {
      if (typeof id !== 'string' || !/^[a-f0-9]{16,64}$/.test(id)) continue;
      await fsp.rm(path.join(store.trashDir, id), { recursive: true, force: true });
      delete trash[id];
    }
    store.setTrash(trash);
    invalidateUsage();
    res.json({ ok: true });
  }));

  app.post('/api/trash/empty', wrap(async (req, res) => {
    const entries = await fsp.readdir(store.trashDir).catch(() => []);
    for (const name of entries) {
      await fsp.rm(path.join(store.trashDir, name), { recursive: true, force: true }).catch(() => {});
    }
    store.setTrash({});
    invalidateUsage();
    res.json({ ok: true });
  }));

  // ---------- 下载与缩略图 ----------
  app.get('/api/download', wrap(async (req, res) => {
    const info = await getExistingSafe(config.storageRoot, req.query.path);
    if (info.st.isDirectory()) throw httpError(400, '暂不支持打包下载文件夹');
    if (!info.st.isFile()) throw httpError(404, '文件不存在');
    await streamFile(req, res, info.abs, info.st, { forceDownload: req.query.dl === '1' });
  }));

  app.get('/api/thumb', wrap(async (req, res) => {
    const info = await getExistingSafe(config.storageRoot, req.query.path);
    if (!info.st.isFile()) throw httpError(404, '无法生成缩略图');
    try {
      const thumbPath = await thumbs.get(info.abs, clampThumb(req.query.w, 480), clampThumb(req.query.h, 480));
      await sendThumb(res, thumbPath);
    } catch (err) {
      if (String(err.message).includes('unsupported')) return res.status(404).json({ error: '该文件没有缩略图' });
      throw err;
    }
  }));

  // ---------- 分片 / 可续传上传 ----------
  app.post('/api/upload/start', wrap(async (req, res) => {
    const body = req.body || {};
    const error = nameError(body.name);
    if (error) throw httpError(400, error);
    const size = Number(body.size);
    if (!Number.isSafeInteger(size) || size < 0) throw httpError(400, '文件大小无效');

    // 安卓备份可带拍摄时间（MediaStore 的 DATE_TAKEN 毫秒时间戳）。文件没有 EXIF /
    // 视频创建时间时，服务器把它写成文件修改时间作为时间线兜底；非法值直接拒绝。
    let takenAt = null;
    if (body.takenAt != null && body.takenAt !== '') {
      const n = Number(body.takenAt);
      if (!Number.isFinite(n) || n < 946684800000 || n > Date.now() + 2 * 86400000) {
        throw httpError(400, 'takenAt 拍摄时间无效');
      }
      takenAt = Math.round(n);
    }

    // 可选：安卓 App 会带上文件内容的 SHA-256，用于跨重装/跨设备的备份去重。
    let sha = null;
    if (body.sha256 != null && body.sha256 !== '') {
      sha = String(body.sha256).toLowerCase();
      if (!isSha256(sha)) throw httpError(400, 'sha256 格式无效');
      const existing = store.getBackups()[sha];
      if (await backupRecordAvailable(existing)) {
        return res.json({
          duplicate: true,
          path: existing.path,
          name: existing.name || path.posix.basename(existing.path),
          size: existing.size,
          sha256: sha
        });
      }
    }

    const base = await getExistingSafe(config.storageRoot, body.dest == null || body.dest === '' ? '/' : body.dest);
    if (!base.st.isDirectory()) throw httpError(400, '目标不是文件夹');

    let destInfo = base;
    if (body.folder != null && body.folder !== '') {
      if (typeof body.folder !== 'string') throw httpError(400, '文件夹路径无效');
      const segments = body.folder.replace(/\\/g, '/').split('/').filter(Boolean);
      if (!segments.length || segments.length > 128) throw httpError(400, '文件夹路径无效');
      for (const seg of segments) {
        const segError = nameError(seg);
        if (segError) throw httpError(400, `文件夹${segError}`);
      }
      const folderPath = base.rel === '/' ? '/' + segments.join('/') : base.rel + '/' + segments.join('/');
      destInfo = await ensureDirSegments(config.storageRoot, folderPath);
    }

    if (UPLOAD_ID_RE.test(String(body.resumeId || ''))) {
      const previous = await loadUpload(body.resumeId);
      if (previous && previous.name === body.name && previous.size === size && previous.dest === destInfo.rel
          && (previous.sha256 || null) === sha && (previous.takenAt || null) === takenAt) {
        return res.json({ uploadId: previous.id, received: previous.received, size: previous.size, resumed: true });
      }
    }

    const disk = diskSpace(config.storageRoot);
    if (disk && size > Math.max(0, disk.free - config.reservedSpaceBytes)) {
      return res.status(507).json({ error: '服务器可用空间不足，无法开始上传' });
    }

    const id = crypto.randomUUID();
    const meta = { id, name: body.name, size, dest: destInfo.rel, createdAt: Date.now() };
    if (sha) meta.sha256 = sha;
    if (takenAt) meta.takenAt = takenAt;
    await fsp.writeFile(uploadMetaPath(id), JSON.stringify(meta), { mode: 0o600 });
    await fsp.writeFile(uploadPartPath(id), Buffer.alloc(0));
    res.json({ uploadId: id, received: 0, size, resumed: false });
  }));

  app.post('/api/upload/chunk',
    express.raw({ type: () => true, limit: CHUNK_LIMIT }),
    wrap(async (req, res) => {
      const id = String(req.headers['x-upload-id'] || '');
      if (!UPLOAD_ID_RE.test(id)) throw httpError(400, '上传会话无效');
      const offset = Number(req.headers['x-upload-offset']);
      if (!Number.isSafeInteger(offset) || offset < 0) throw httpError(400, '上传偏移量无效');
      const data = req.body;
      if (!Buffer.isBuffer(data)) throw httpError(400, '缺少上传数据');

      await uploadLocks.run(id, async () => {
        const meta = await loadUpload(id);
        if (!meta) throw httpError(404, '上传会话不存在或已过期');
        const received = meta.received;
        if (received > meta.size) throw httpError(409, '上传临时文件异常，请重新上传');
        if (offset > received) {
          return res.status(409).json({ error: '上传偏移不匹配，请刷新重试', received });
        }
        if (offset + data.length <= received) {
          return res.json({ ok: true, received });
        }
        const overlap = Math.max(0, received - offset);
        const toAppend = overlap ? data.subarray(overlap) : data;
        if (toAppend.length === 0) return res.json({ ok: true, received });
        if (received + toAppend.length > meta.size) throw httpError(400, '上传内容超出文件大小');
        try {
          await fsp.appendFile(uploadPartPath(id), toAppend);
        } catch (err) {
          if (err.code === 'ENOSPC') return res.status(507).json({ error: '服务器存储空间不足' });
          throw err;
        }
        res.json({ ok: true, received: received + toAppend.length });
      });
    })
  );

  app.get('/api/upload/status', wrap(async (req, res) => {
    const meta = await loadUpload(String(req.query.uploadId || ''));
    if (!meta) throw httpError(404, '上传会话不存在或已过期');
    res.json({ uploadId: meta.id, name: meta.name, size: meta.size, received: meta.received, dest: meta.dest });
  }));

  async function applyTakenAtMtime(abs, meta) {
    const t = Number(meta && meta.takenAt);
    if (!Number.isFinite(t) || t <= 0) return;
    try {
      const dt = new Date(t);
      await fsp.utimes(abs, dt, dt);
    } catch { /* 修改时间失败不影响上传 */ }
  }

  app.post('/api/upload/finish', wrap(async (req, res) => {
    const id = String((req.body || {}).uploadId || '');
    if (!UPLOAD_ID_RE.test(id)) throw httpError(400, '上传会话无效');
    await uploadLocks.run(id, async () => {
      const meta = await loadUpload(id);
      if (!meta) throw httpError(404, '上传会话不存在或已过期');
      if (meta.received !== meta.size) {
        return res.status(409).json({ error: '文件尚未上传完整', received: meta.received });
      }

      if (meta.sha256) {
        const actual = await hashFile(uploadPartPath(id));
        if (actual !== meta.sha256) {
          await fsp.rm(uploadPartPath(id), { force: true }).catch(() => {});
          await fsp.rm(uploadMetaPath(id), { force: true }).catch(() => {});
          return res.status(422).json({ error: '文件内容校验失败，请重新上传', expected: meta.sha256, actual, retry: true });
        }
        // 同一内容的多个上传并发完成时，用哈希锁保证只保留一份。
        await backupLocks.run(meta.sha256, async () => {
          const backups = store.getBackups();
          const existing = backups[meta.sha256];
          if (await backupRecordAvailable(existing)) {
            await fsp.rm(uploadPartPath(id), { force: true }).catch(() => {});
            await fsp.rm(uploadMetaPath(id), { force: true }).catch(() => {});
            return res.json({
              ok: true, duplicate: true, path: existing.path,
              name: existing.name || path.posix.basename(existing.path),
              size: existing.size, sha256: meta.sha256
            });
          }
          const dest = await getExistingSafe(config.storageRoot, meta.dest);
          if (!dest.st.isDirectory()) throw httpError(409, '目标文件夹已不存在');
          const finalAbs = await uniqueDestination(dest.abs, meta.name);
          try {
            await fsp.rename(uploadPartPath(id), finalAbs);
          } catch (err) {
            if (err.code === 'ENOSPC') return res.status(507).json({ error: '服务器存储空间不足' });
            throw err;
          }
          await applyTakenAtMtime(finalAbs, meta);
          warmVideoFile(finalAbs);
          const rel = toPosixRel(config.storageRoot, finalAbs);
          backups[meta.sha256] = {
            path: rel, size: meta.size, name: path.basename(finalAbs),
            sha256: meta.sha256, backedUpAt: Date.now()
          };
          store.setBackups(backups);
          await fsp.rm(uploadMetaPath(id), { force: true }).catch(() => {});
          invalidateUsage();
          timeline.rescanSoon(800);
          res.json({ ok: true, path: rel, name: path.basename(finalAbs), size: meta.size, sha256: meta.sha256, duplicate: false });
        });
        return;
      }

      const dest = await getExistingSafe(config.storageRoot, meta.dest);
      if (!dest.st.isDirectory()) throw httpError(409, '目标文件夹已不存在');
      const finalAbs = await uniqueDestination(dest.abs, meta.name);
      try {
        await fsp.rename(uploadPartPath(id), finalAbs);
      } catch (err) {
        if (err.code === 'ENOSPC') return res.status(507).json({ error: '服务器存储空间不足' });
        throw err;
      }
      await applyTakenAtMtime(finalAbs, meta);
      warmVideoFile(finalAbs);
      await fsp.rm(uploadMetaPath(id), { force: true }).catch(() => {});
      invalidateUsage();
      timeline.rescanSoon(800);
      res.json({ ok: true, path: toPosixRel(config.storageRoot, finalAbs), name: path.basename(finalAbs) });
    });
  }));

  app.post('/api/upload/abort', wrap(async (req, res) => {
    const id = String((req.body || {}).uploadId || '');
    if (UPLOAD_ID_RE.test(id)) {
      await uploadLocks.run(id, async () => {
        await fsp.rm(uploadPartPath(id), { force: true, recursive: true }).catch(() => {});
        await fsp.rm(uploadMetaPath(id), { force: true }).catch(() => {});
      });
    }
    res.json({ ok: true });
  }));

  // ---------- 时间线 ----------
  app.get('/api/timeline/status', (req, res) => res.json(timeline.status()));

  app.get('/api/timeline', (req, res) => {
    const idx = timeline.get();
    const status = timeline.status();
    const items = idx ? idx.items : [];
    // 旧的网页端不传 limit/type/cursor，继续一次返回完整索引，保持兼容。
    if (req.query.limit == null && req.query.type == null && req.query.cursor == null && req.query.from == null) {
      res.json(idx ? { updatedAt: idx.updatedAt, items, indexing: status.indexing, pending: status.pending }
        : { updatedAt: 0, items: [], indexing: status.indexing, pending: status.pending });
      return;
    }

    const type = req.query.type && req.query.type !== 'all' ? String(req.query.type) : null;
    if (type !== null && type !== 'image' && type !== 'video') {
      res.status(400).json({ error: 'type 参数只能是 image、video 或 all' });
      return;
    }
    let limit = Number.parseInt(req.query.limit, 10);
    if (!Number.isFinite(limit) || limit < 1) limit = 60;
    limit = Math.min(120, limit);

    // 时间线进度条跳转：from 是毫秒时间戳，首次请求从该时刻（含）开始向更早处取。
    let from = null;
    if (req.query.from != null && req.query.from !== '') {
      const parsed = Number(req.query.from);
      if (!Number.isFinite(parsed) || parsed < 0) {
        res.status(400).json({ error: 'from 时间参数无效' });
        return;
      }
      from = parsed;
    }

    let cursor = null;
    if (req.query.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString('utf8'));
        if (decoded && Number.isFinite(decoded.d) && typeof decoded.p === 'string' && decoded.p.length <= 4096) {
          cursor = { d: decoded.d, p: decoded.p };
        }
      } catch { /* 无效游标 */ }
      if (!cursor) {
        res.status(400).json({ error: '分页游标无效' });
        return;
      }
    }

    // before：从当前页第一项向“更新”的方向取一页（进度条跳转后向上滑动加载较新的内容）。
    let before = null;
    if (req.query.before != null && req.query.before !== '') {
      if (cursor) {
        res.status(400).json({ error: 'cursor 与 before 不能同时使用' });
        return;
      }
      try {
        const decoded = JSON.parse(Buffer.from(String(req.query.before), 'base64url').toString('utf8'));
        if (decoded && Number.isFinite(decoded.d) && typeof decoded.p === 'string' && decoded.p.length <= 4096) {
          before = { d: decoded.d, p: decoded.p };
        }
      } catch { /* 无效游标 */ }
      if (!before) {
        res.status(400).json({ error: '向上翻页游标无效' });
        return;
      }
    }

    // 索引已经按 (拍摄时间倒序, 路径正序) 排好；游标是上一页最后一项，
    // 只返回严格排在它后面的项目，期间有新增/删除也不会重复或漏页。
    const filtered = type ? items.filter((it) => it.t === type) : items;
    let start = 0;
    let end = filtered.length;
    if (before) {
      while (start < filtered.length) {
        const it = filtered[start];
        if (it.d > before.d || (it.d === before.d && it.p < before.p)) start += 1;
        else break;
      }
      end = start;
      start = Math.max(0, end - limit);
    } else if (cursor) {
      while (start < filtered.length) {
        const it = filtered[start];
        if (it.d < cursor.d || (it.d === cursor.d && it.p > cursor.p)) break;
        start += 1;
      }
    } else if (from != null) {
      while (start < filtered.length && filtered[start].d > from) start += 1;
    }
    const page = before ? filtered.slice(start, end) : filtered.slice(start, start + limit);
    let nextCursor = null;
    if (!before && page.length && start + limit < filtered.length) {
      const last = page[page.length - 1];
      nextCursor = Buffer.from(JSON.stringify({ d: last.d, p: last.p }), 'utf8').toString('base64url');
    }
    // 本页第一项之前还有更新内容时，返回 pgUp 游标；App / 网页用它向上加载更近的日期。
    let prevCursor = null;
    if (page.length && start > 0) {
      const first = page[0];
      prevCursor = Buffer.from(JSON.stringify({ d: first.d, p: first.p }), 'utf8').toString('base64url');
    }
    // 月份桶只用于进度条的刻度和标签，体积随年份增长而不是随照片数量增长。
    const monthBuckets = new Map();
    for (const it of filtered) {
      const dt = new Date(it.d);
      const key = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0');
      monthBuckets.set(key, (monthBuckets.get(key) || 0) + 1);
    }
    const months = Array.from(monthBuckets, ([k, n]) => ({ k, n }));

    res.json({
      updatedAt: idx ? idx.updatedAt : 0,
      items: page,
      indexing: status.indexing,
      pending: status.pending,
      total: filtered.length,
      nextCursor,
      prevCursor,
      range: {
        newest: filtered.length ? filtered[0].d : 0,
        oldest: filtered.length ? filtered[filtered.length - 1].d : 0
      },
      months
    });
  });

  app.post('/api/timeline/rescan', (req, res) => {
    timeline.rescan().then(() => warmAllVideoTranscodes()).catch((err) => console.error('时间轴扫描失败：', err.message));
    res.json({ ok: true });
  });

  // ---------- 图片 / 视频详情（按需读取分辨率，不做全量预计算） ----------
  app.get('/api/media/info', wrap(async (req, res) => {
    const info = await getExistingSafe(config.storageRoot, req.query.path);
    const image = isImage(info.abs);
    const video = isVideo(info.abs);
    if (!info.st.isFile() || (!image && !video)) throw httpError(400, '只能查看图片或视频的详情');
    let width = 0;
    let height = 0;
    let durationMs = 0;
    if (image) {
      const dims = await thumbs.imageDimensions(info.abs);
      width = dims.width;
      height = dims.height;
    } else if (thumbs.ffprobe) {
      const probe = await thumbs.probeVideo(info.abs);
      if (probe) {
        width = probe.width || 0;
        height = probe.height || 0;
        durationMs = probe.duration > 0 ? Math.round(probe.duration * 1000) : 0;
      }
    }
    res.json({
      path: info.rel,
      name: path.posix.basename(info.rel),
      type: image ? 'image' : 'video',
      size: info.st.size,
      mtime: info.st.mtimeMs,
      width,
      height,
      durationMs
    });
  }));

  // ---------- 视频：按需转码 / 缓存 / 播放 ----------
  function videoQuality(value) {
    const quality = String(value || '');
    return (quality === 'low' || quality === 'medium' || quality === 'original') ? quality : null;
  }
  async function videoInfo(rel) {
    const info = await getExistingSafe(config.storageRoot, rel);
    if (!info.st.isFile() || !isVideo(info.abs)) throw httpError(400, '只能播放或转码视频文件');
    return info;
  }

  app.post('/api/video/prepare', wrap(async (req, res) => {
    const body = req.body || {};
    const quality = videoQuality(body.quality);
    if (quality !== 'low' && quality !== 'medium') throw httpError(400, '清晰度参数只能是 low 或 medium');
    const info = await videoInfo(body.path);
    const result = await transcoder.prepare(info.abs, info.st, quality);
    res.status(result.status === 'invalid' ? 400 : 200).json({ quality, ...result });
  }));

  app.get('/api/video/status', wrap(async (req, res) => {
    const quality = videoQuality(req.query.quality || 'low');
    if (quality !== 'low' && quality !== 'medium') throw httpError(400, '清晰度参数只能是 low 或 medium');
    const info = await videoInfo(req.query.path);
    const result = await transcoder.status(info.abs, info.st, quality);
    res.json({ quality, ...result });
  }));

  app.get('/api/video', wrap(async (req, res) => {
    const quality = videoQuality(req.query.quality || 'original');
    if (!quality) throw httpError(400, '清晰度参数无效');
    const info = await videoInfo(req.query.path);
    if (quality === 'original') {
      // 原画直接按 HTTP Range 流式读取，不缓存完整副本。
      await streamFile(req, res, info.abs, info.st);
      return;
    }
    const result = await transcoder.getReady(info.abs, info.st, quality);
    if (result.status === 'ready' && result.path) {
      const st = await fsp.stat(result.path);
      await streamFile(req, res, result.path, st);
      return;
    }
    if (result.status === 'unavailable') throw httpError(503, result.error || '服务器无法转码，请切换到原画');
    if (result.status === 'failed') throw httpError(500, result.error || '视频转码失败，请切换到原画或稍后重试');
    if (result.status === 'missing') {
      // 没经过 prepare 直接请求时也启动任务，方便后续重试；VideoView 客户端会先 prepare 并轮询。
      await transcoder.prepare(info.abs, info.st, quality);
    }
    res.status(409).json({ error: '视频正在准备中，请稍候', processing: true, quality });
  }));

  // ---------- 分享管理（仅所有者） ----------
  app.get('/api/shares', wrap(async (req, res) => {
    const shares = store.getShares();
    const list = Object.values(shares).map(sharePublicJson).sort((a, b) => b.createdAt - a.createdAt);
    res.json({ shares: list });
  }));

  app.post('/api/shares', wrap(async (req, res) => {
    const body = req.body || {};
    const info = await getExistingSafe(config.storageRoot, body.path);
    const days = body.expiresInDays == null || body.expiresInDays === '' || Number(body.expiresInDays) === 0
      ? null : Number(body.expiresInDays);
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) {
      throw httpError(400, '有效期必须是 1–3650 天，或选择永久');
    }
    let password = null;
    if (body.password != null && body.password !== '') {
      if (typeof body.password !== 'string' || body.password.length < 6 || body.password.length > 128) {
        throw httpError(400, '访问密码长度需为 6–128 位');
      }
      const salt = crypto.randomBytes(16).toString('hex');
      password = { salt, hash: hashPassword(body.password, salt) };
    }
    let id;
    const shares = store.getShares();
    do { id = randomToken(18); } while (shares[id]);
    const share = {
      id,
      name: path.basename(info.abs) || '存储根目录',
      path: info.rel,
      type: info.st.isDirectory() ? 'folder' : 'file',
      createdAt: Date.now(),
      expiresAt: days === null ? null : Date.now() + days * 86400000,
      password,
      authSalt: crypto.randomBytes(16).toString('hex')
    };
    shares[id] = share;
    store.setShares(shares);
    res.json({ share: sharePublicJson(share) });
  }));

  app.delete('/api/shares/:id', wrap(async (req, res) => {
    const id = String(req.params.id || '');
    const shares = store.getShares();
    if (!SHARE_ID_RE.test(id) || !shares[id]) throw httpError(404, '分享链接不存在');
    delete shares[id];
    store.setShares(shares);
    res.json({ ok: true });
  }));

  // 所有者 API 的 404
  app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

  // ---------- 页面与静态资源 ----------
  app.get('/', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
  app.get('/s/:id', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'share.html')));
  app.use(express.static(PUBLIC_DIR, { index: 'index.html', etag: true, maxAge: 0 }));

  app.get('/healthz', (req, res) => res.json({ ok: true, version: APP_VERSION, backup: true }));

  // ---------- 错误处理 ----------
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    let status = err.status || 500;
    let message = err.message;
    if (err.type === 'entity.too.large') { status = 413; message = '请求体过大'; }
    else if (err.type === 'entity.parse.failed') { status = 400; message = '请求格式不正确'; }
    else if (err.code === 'ENOENT') { status = 404; message = '文件或文件夹不存在'; }
    else if (err.code === 'EEXIST') { status = 409; message = '已存在同名项'; }
    else if (err.code === 'ENOSPC') { status = 507; message = '服务器存储空间不足'; }
    else if (err.code === 'EACCES' || err.code === 'EPERM') { status = 500; message = '服务器没有权限执行此操作，请检查目录权限'; }
    if (status >= 500) console.error('服务器错误：', err && err.stack ? err.stack : err);
    if (!message || status === 500) message = '服务器内部错误';
    const payload = { error: message };
    if (err.shareAuth) payload.passwordRequired = true;
    res.status(status).json(payload);
  });

  const ctx = {
    app, config, store, thumbs, timeline, transcoder,
    server: null,
    async listen(port = config.port, host = config.host) {
      await new Promise((resolve, reject) => {
        const s = app.listen(port, host, () => { ctx.server = s; resolve(); });
        s.on('error', reject);
      });
      return ctx.server;
    },
    async close() {
      timeline.cancel();
      clearInterval(staleTimer);
      if (ctx.server) {
        const s = ctx.server;
        if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
        await new Promise((resolve) => s.close(() => resolve()));
        ctx.server = null;
      }
    }
  };

  // 启动后就在后台刷新时间线索引（复用旧缓存，不会重复解析未变化文件）。
  timeline.rescan().then(() => warmAllVideoTranscodes()).catch((err) => console.error('初始时间轴扫描失败：', err.message));
  return ctx;
}

async function main() {
  let ctx;
  try {
    ctx = await createApp();
    const server = await ctx.listen();
    const address = server.address();
    const shownHost = ctx.config.host === '0.0.0.0' || ctx.config.host === '::' ? '服务器IP' : ctx.config.host;
    console.log(`云屿网盘 v${APP_VERSION} 已启动：http://${shownHost}:${address.port}`);
    console.log(`监听：${ctx.config.host}:${address.port}`);
    console.log(`存储目录：${ctx.config.storageRoot}`);
    console.log(`数据目录：${ctx.config.dataDir}`);
    console.log(`ffmpeg：${ctx.thumbs.ffmpeg ? '已检测到（视频缩略图可用）' : '未检测到（视频缩略图降级为图标）'}`);
    console.log(`ffprobe：${ctx.thumbs.ffprobe ? '已检测到（视频拍摄时间与时长可用）' : '未检测到'}`);
    if (!ctx.store.getUser()) {
      console.warn('尚未设置访问密码：请运行 node bin/netdisk-admin.js set-password');
    }
  } catch (err) {
    console.error('启动失败：', err && err.stack ? err.stack : err);
    if (ctx) await ctx.close().catch(() => {});
    process.exit(1);
  }

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await ctx.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('unhandledRejection', (reason) => { console.error('unhandledRejection:', reason); });
  process.on('uncaughtException', (err) => {
    console.error('uncaughtException:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

if (require.main === module) main();

module.exports = { createApp, loadConfig };
