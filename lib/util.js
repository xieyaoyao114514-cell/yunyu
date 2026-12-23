'use strict';

const path = require('path');

// 把用户传入的相对路径安全地解析到 root 内部，防止目录穿越。
// 传入的 rel 一律视为「相对于 root」的路径，即使以 / 开头也只表示 root 本身/其下。
function resolveInside(root, rel) {
  const rootAbs = path.resolve(root);
  const raw = String(rel == null || rel === '' ? '/' : rel);
  if (raw.includes('\0')) {
    const err = new Error('路径包含非法字符');
    err.status = 400;
    throw err;
  }
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const p = path.resolve(rootAbs, cleaned);
  if (p !== rootAbs && !p.startsWith(rootAbs + path.sep)) {
    const err = new Error('禁止访问存储目录之外的路径');
    err.status = 403;
    throw err;
  }
  return p;
}

// 绝对路径 -> 相对 root 的 POSIX 风格路径（以 / 开头）。
function toPosixRel(rootAbs, absPath) {
  let rel = path.relative(rootAbs, absPath).split(path.sep).join('/');
  if (!rel) rel = '/';
  if (!rel.startsWith('/')) rel = '/' + rel;
  return rel;
}

function extname(name) {
  return path.extname(String(name)).toLowerCase().replace(/^\./, '');
}

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'tif', 'tiff', 'heic', 'heif']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mpg', 'mpeg', 'ts', 'mts', 'm2ts', '3gp', 'flv', 'wmv', 'ogv']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus']);

function isImage(name) { return IMAGE_EXT.has(extname(name)); }
function isVideo(name) { return VIDEO_EXT.has(extname(name)); }
function isAudio(name) { return AUDIO_EXT.has(extname(name)); }
function isMedia(name) { return isImage(name) || isVideo(name) || isAudio(name); }

// 返回具体错误说明；合法时返回 null。所有新建条目都必须经过这里。
// 以 . 开头的名字一律拒绝，避免用户创建的文件落入 .trash / .uploads 或消失不见。
function nameError(name) {
  if (typeof name !== 'string' || !name) return '名称不能为空';
  if (name === '.' || name === '..' || name.startsWith('.')) return '名称不能以点开头';
  if (/[\\/]/.test(name)) return '名称不能包含斜杠';
  if (/[\x00-\x1f\x7f]/.test(name)) return '名称包含非法字符';
  if (name !== name.trim()) return '名称首尾不能有空格';
  if (Buffer.byteLength(name, 'utf8') > 255) return '名称过长';
  return null;
}

function invalidName(name) { return nameError(name) !== null; }

// 用户可见的存储根目录下解析：额外禁止任何以点开头的内部路径段。
function userPath(root, rel) {
  const abs = resolveInside(root, rel);
  const posix = toPosixRel(root, abs);
  if (posix.split('/').some((seg) => seg.startsWith('.'))) {
    const err = new Error('不能访问隐藏文件或内部目录');
    err.status = 403;
    throw err;
  }
  return abs;
}

function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

// 同名冲突时的候选名称：foo.txt -> foo (1).txt，并保证最终不超过 255 字节。
function numberedName(name, n) {
  if (!n) return name;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  const suffix = ` (${n})`;
  const maxBase = 255 - Buffer.byteLength(ext + suffix, 'utf8');
  return truncateUtf8(base, Math.max(0, maxBase)) + suffix + ext;
}

function formatBytes(n) {
  if (n == null || Number.isNaN(Number(n))) return '';
  n = Number(n);
  if (n < 1024) return n + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = -1;
  do { v /= 1024; i++; } while (v >= 1024 && i < units.length - 1);
  return v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2) + ' ' + units[i];
}

module.exports = {
  resolveInside, toPosixRel, extname, isImage, isVideo, isAudio, isMedia,
  nameError, invalidName, userPath, truncateUtf8, numberedName, formatBytes,
  IMAGE_EXT, VIDEO_EXT, AUDIO_EXT
};
