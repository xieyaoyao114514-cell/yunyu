'use strict';

/* ============================================================
 *  云屿网盘 · 公开分享页面
 * ============================================================ */

const $id = (id) => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';
const BROWSER_IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp']);
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'tif', 'tiff', 'heic', 'heif']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mpg', 'mpeg', 'ts', 'mts', 'm2ts', '3gp', 'flv', 'wmv', 'ogv']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus']);

let shareId = '';
let apiBase = '';
let shareMeta = null;
let currentPath = '/';
let currentEntries = [];
let viewer = { list: [], index: -1 };
let closeViewerReturnFocus = null;

/* ---------- 工具 ---------- */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function iconSvg(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `/icons.svg#i-${name}`);
  svg.appendChild(use);
  return svg;
}

function textButton(label, className, onClick) {
  const btn = el('button', className, label);
  btn.type = 'button';
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}

function baseName(p) {
  const parts = String(p || '').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p || '');
}

function extOf(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('.');
  return i > 0 ? s.slice(i + 1).toLowerCase() : '';
}

function mediaTypeForName(name) {
  const ext = extOf(name);
  if (IMAGE_EXT.has(ext)) return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  return null;
}

function pad2(n) { return String(n).padStart(2, '0'); }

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

function formatDate(ms) {
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatShortDate(ms) {
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function formatMonthDay(ms) {
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function joinPath(base, name) { return base === '/' ? '/' + name : base + '/' + name; }

function legacyCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.left = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

async function copyToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  }
  return legacyCopy(text);
}

function toast(message, type = 'info') {
  const root = $id('toast-root');
  const node = el('div', 'toast' + (type === 'error' ? ' error' : ''));
  node.appendChild(iconSvg(type === 'error' ? 'alert-circle' : 'check-circle'));
  node.appendChild(el('span', '', message));
  root.appendChild(node);
  setTimeout(() => { node.classList.add('out'); setTimeout(() => node.remove(), 220); }, 3000);
}

/* ---------- URL 构造 ---------- */

function queryString(path) {
  return shareMeta && shareMeta.type === 'folder' ? '?path=' + encodeURIComponent(path) : '';
}

function contentUrl(path) { return apiBase + '/download' + queryString(path); }

function downloadUrl(path) {
  const base = apiBase + '/download';
  const params = [];
  if (shareMeta && shareMeta.type === 'folder') params.push('path=' + encodeURIComponent(path));
  params.push('dl=1');
  return base + '?' + params.join('&');
}

function thumbUrl(path, w = 480, h = 360) {
  const params = [];
  if (shareMeta && shareMeta.type === 'folder') params.push('path=' + encodeURIComponent(path));
  params.push('w=' + w, 'h=' + h);
  return apiBase + '/thumb?' + params.join('&');
}

function triggerDownload(path) {
  const a = document.createElement('a');
  a.href = downloadUrl(path);
  a.download = baseName(path) || '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ---------- 请求 ---------- */

async function request(suffix, { method = 'GET', body } = {}) {
  const init = { method, headers: { Accept: 'application/json' }, credentials: 'same-origin' };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let resp;
  try { resp = await fetch(apiBase + suffix, init); } catch { throw new Error('网络连接失败，请检查网络后重试'); }
  let data = null;
  try { data = await resp.json(); } catch { data = null; }
  if (!resp.ok) {
    if (resp.status === 401 && data && data.passwordRequired) {
      const err = new Error(data.error || '需要访问密码');
      err.needPassword = true;
      if (shareMeta) showLocked(shareMeta);
      throw err;
    }
    const err = new Error(data && data.error ? data.error : `请求失败（${resp.status}）`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ---------- 页面状态 ---------- */

const ALL_STATES = ['share-loading', 'share-error', 'share-locked', 'share-content'];

function showOnly(id) {
  ALL_STATES.forEach((s) => $id(s).classList.toggle('hidden', s !== id));
}

function showLoading() {
  closeViewer();
  showOnly('share-loading');
  $id('share-copy-btn').classList.add('hidden');
}

function showError(title, text) {
  closeViewer();
  $id('share-error-title').textContent = title;
  $id('share-error-text').textContent = text;
  showOnly('share-error');
  $id('share-copy-btn').classList.add('hidden');
  document.title = '分享不可用 · 云屿';
}

function showLocked(meta) {
  if (meta) shareMeta = meta;
  closeViewer();
  const name = shareMeta && shareMeta.name ? `「${shareMeta.name}」` : '';
  $id('share-locked-name').textContent = name ? `${name} 需要访问密码才能查看` : '请输入分享者提供的访问密码';
  $id('share-unlock-error').classList.add('hidden');
  $id('share-password').value = '';
  showOnly('share-locked');
  $id('share-copy-btn').classList.add('hidden');
  setTimeout(() => { try { $id('share-password').focus(); } catch { /* ignore */ } }, 50);
}

function shareKind(meta) {
  if (meta.type === 'folder') return 'folder';
  return mediaTypeForName(meta.name) || 'other';
}

function enterContent(meta) {
  shareMeta = meta;
  document.title = `${meta.name} · 云屿分享`;
  showOnly('share-content');
  $id('share-copy-btn').classList.remove('hidden');

  const kind = shareKind(meta);
  const iconBox = $id('share-type-icon');
  iconBox.replaceChildren(iconSvg(kind === 'folder' ? 'folder' : kind === 'image' ? 'photos' : kind === 'video' ? 'video' : 'file'));
  $id('share-kind-label').textContent = kind === 'folder' ? '共享文件夹' : kind === 'image' ? '共享照片' : kind === 'video' ? '共享视频' : kind === 'audio' ? '共享音频' : '共享文件';
  $id('share-title-text').textContent = meta.name;

  const metaParts = [];
  if (meta.type === 'file') metaParts.push(formatBytes(meta.size));
  if (meta.mtime) metaParts.push('更新于 ' + formatDate(meta.mtime));
  if (meta.expiresAt) metaParts.push('有效期至 ' + formatShortDate(meta.expiresAt));
  $id('share-meta-text').textContent = metaParts.join(' · ');

  const actions = $id('share-primary-actions');
  actions.replaceChildren();
  if (meta.type === 'file') {
    const download = el('a', 'btn primary');
    download.href = downloadUrl('');
    download.append(iconSvg('download'), el('span', '', '下载文件'));
    actions.appendChild(download);
  }

  if (meta.type === 'folder') {
    $id('share-file-body').classList.add('hidden');
    $id('share-folder-body').classList.remove('hidden');
    loadFolder('/');
  } else {
    $id('share-folder-body').classList.add('hidden');
    $id('share-file-body').classList.remove('hidden');
    renderFileShare(meta);
  }
}

function mediaFallback(iconName, title, text) {
  const box = el('div', 'share-media-fallback');
  box.append(iconSvg(iconName), el('strong', '', title), el('span', '', text));
  return box;
}

function renderFileShare(meta) {
  const body = $id('share-file-body');
  body.replaceChildren();
  const kind = shareKind(meta);
  if (kind === 'image') {
    const native = BROWSER_IMAGE_EXT.has(extOf(meta.name));
    const preview = el('div', 'share-preview');
    const wrap = el('div', 'share-image-wrap');
    const img = new Image();
    img.alt = meta.name;
    img.decoding = 'async';
    img.src = native ? contentUrl('') : thumbUrl('', 2000, 2000);
    img.addEventListener('error', () => {
      preview.replaceChildren(mediaFallback('photos', '无法预览这张图片', '当前浏览器或服务器暂时不支持此图片格式，请下载原文件查看。'));
    }, { once: true });
    wrap.appendChild(img);
    if (!native) wrap.appendChild(el('div', 'share-image-note', '已转换为预览图 · 下载可获取原图'));
    preview.appendChild(wrap);
    body.appendChild(preview);
  } else if (kind === 'video') {
    const preview = el('div', 'share-preview');
    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = contentUrl('');
    video.addEventListener('error', () => {
      preview.replaceChildren(mediaFallback('video', '无法在浏览器中播放', '这个视频的编码可能不受浏览器支持，请下载原文件后用本地播放器打开。'));
    }, { once: true });
    preview.appendChild(video);
    body.appendChild(preview);
  } else if (kind === 'audio') {
    const card = el('div', 'share-audio-card');
    const art = el('div', 'share-audio-art');
    art.appendChild(iconSvg('file'));
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    audio.src = contentUrl('');
    const fileName = el('div', 'share-audio-name', meta.name);
    audio.addEventListener('error', () => {
      card.replaceChildren(art, el('div', 'share-audio-name', '当前浏览器无法播放这个音频，请下载原文件。'));
    }, { once: true });
    card.append(art, fileName, audio);
    body.appendChild(card);
  } else {
    const card = el('div', 'share-unsupported');
    card.append(el('div', 'share-doc-tile', (extOf(meta.name) || 'FILE').slice(0, 6).toUpperCase()));
    card.append(el('h2', '', meta.name));
    card.appendChild(el('p', '', '这种类型的文件不支持在线预览，下载后即可查看。'));
    body.appendChild(card);
  }
}

/* ---------- 文件夹浏览 ---------- */

async function loadFolder(path) {
  try {
    const data = await request('/browse?path=' + encodeURIComponent(path));
    if (!data || data.kind !== 'folder') return;
    currentPath = data.current;
    currentEntries = data.entries || [];
    renderFolder();
  } catch (err) {
    if (err.needPassword) return;
    if (err.status === 404 && path !== '/') {
      toast('这个文件夹已不存在，已返回分享根目录', 'error');
      loadFolder('/');
      return;
    }
    showError('无法读取分享内容', err.message || '请稍后再试，或联系分享者。');
  }
}

function renderFolder() {
  const bc = $id('share-breadcrumb');
  bc.replaceChildren();
  const rootBtn = el('button', 'crumb' + (currentPath === '/' ? ' current' : ''));
  rootBtn.type = 'button';
  rootBtn.append(iconSvg('folder'), el('span', '', shareMeta.name));
  if (currentPath !== '/') rootBtn.addEventListener('click', () => loadFolder('/'));
  bc.appendChild(rootBtn);
  const parts = currentPath === '/' ? [] : currentPath.split('/').filter(Boolean);
  parts.forEach((part, i) => {
    const sep = iconSvg('chevron-right');
    sep.classList.add('crumb-sep');
    bc.appendChild(sep);
    const isCurrent = i === parts.length - 1;
    const b = el('button', 'crumb' + (isCurrent ? ' current' : ''), part);
    b.type = 'button';
    if (!isCurrent) b.addEventListener('click', () => loadFolder('/' + parts.slice(0, i + 1).join('/')));
    bc.appendChild(b);
  });
  $id('share-folder-count').textContent = `${currentEntries.length} 项`;

  const grid = $id('share-grid');
  grid.replaceChildren();
  const empty = currentEntries.length === 0;
  grid.classList.toggle('hidden', empty);
  $id('share-folder-empty').classList.toggle('hidden', !empty);
  currentEntries.forEach((entry) => grid.appendChild(buildShareItem(entry, joinPath(currentPath, entry.name))));
}

function buildShareItem(entry, fullPath) {
  const card = el('article', 'share-item');
  const open = el('button', 'share-item-open');
  open.type = 'button';
  open.setAttribute('aria-label', `${entry.type === 'dir' ? '打开文件夹' : '打开文件'}：${entry.name}`);

  const thumb = el('div', 'share-thumb');
  const mediaType = mediaTypeForName(entry.name);
  if (entry.type === 'dir') {
    thumb.classList.add('dir');
    thumb.appendChild(iconSvg('folder'));
  } else if (mediaType === 'image' || mediaType === 'video') {
    const img = new Image();
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = thumbUrl(fullPath, 480, 360);
    const badge = mediaType === 'video' ? el('span', 'share-video-badge') : null;
    if (badge) badge.append(iconSvg('play'), el('span', '', '视频'));
    img.addEventListener('error', () => {
      img.remove();
      if (badge) badge.remove();
      thumb.replaceChildren(el('span', 'share-doc-ext', (extOf(entry.name) || 'FILE').slice(0, 6).toUpperCase()));
    });
    thumb.appendChild(img);
    if (badge) thumb.appendChild(badge);
  } else {
    thumb.appendChild(el('span', 'share-doc-ext', (extOf(entry.name) || 'FILE').slice(0, 6).toUpperCase()));
  }

  const info = el('div', 'share-item-info');
  const name = el('div', 'share-item-name', entry.name);
  name.title = entry.name;
  const metaText = entry.type === 'dir' ? '文件夹' : `${formatBytes(entry.size)} · ${formatMonthDay(entry.mtime)}`;
  info.append(name, el('div', 'share-item-meta', metaText));
  open.append(thumb, info);

  open.addEventListener('click', () => {
    if (entry.type === 'dir') loadFolder(fullPath);
    else if (mediaType) openShareViewerFor(fullPath);
    else triggerDownload(fullPath);
  });

  const dl = el('a', 'share-item-download');
  dl.href = downloadUrl(fullPath);
  dl.title = '下载';
  dl.setAttribute('aria-label', `下载：${entry.name}`);
  dl.appendChild(iconSvg('download'));
  card.append(open, dl);
  return card;
}

/* ---------- 分享页查看器 ---------- */

function openShareViewerFor(path) {
  const list = currentEntries
    .filter((e) => e.type === 'file' && mediaTypeForName(e.name))
    .map((e) => ({
      path: joinPath(currentPath, e.name),
      name: e.name,
      mediaType: mediaTypeForName(e.name),
      size: e.size,
      date: e.mtime
    }));
  const idx = list.findIndex((x) => x.path === path);
  if (idx < 0) return;
  closeViewerReturnFocus = document.activeElement;
  viewer = { list, index: idx };
  $id('share-viewer').classList.remove('hidden');
  renderViewer();
  setTimeout(() => $id('sv-close').focus(), 30);
}

function closeViewer() {
  const node = $id('share-viewer');
  if (node.classList.contains('hidden')) return;
  const stage = $id('sv-stage');
  stage.querySelectorAll('video, audio').forEach((m) => { try { m.pause(); } catch { /* ignore */ } });
  stage.replaceChildren();
  node.classList.add('hidden');
  viewer = { list: [], index: -1 };
  if (closeViewerReturnFocus && typeof closeViewerReturnFocus.focus === 'function' && closeViewerReturnFocus.isConnected) {
    closeViewerReturnFocus.focus();
  }
  closeViewerReturnFocus = null;
}

function viewerItem() {
  return viewer.index >= 0 && viewer.index < viewer.list.length ? viewer.list[viewer.index] : null;
}

function viewerMessage(iconName, title, text, it) {
  const wrap = el('div', 'viewer-message');
  wrap.append(iconSvg(iconName), el('strong', '', title), el('p', '', text));
  if (it) {
    const btn = textButton('下载原文件', 'viewer-msg-btn', () => triggerDownload(it.path));
    wrap.appendChild(btn);
  }
  return wrap;
}

function renderViewer() {
  const stage = $id('sv-stage');
  stage.replaceChildren();
  const it = viewerItem();
  if (!it) return;
  const { list, index } = viewer;
  $id('sv-name').textContent = it.name;
  const parts = [`${index + 1} / ${list.length}`];
  if (it.size != null) parts.push(formatBytes(it.size));
  if (it.date) parts.push(formatDate(it.date));
  $id('sv-meta').textContent = parts.join(' · ');
  $id('sv-prev').classList.toggle('hidden', index <= 0);
  $id('sv-next').classList.toggle('hidden', index >= list.length - 1);

  if (it.mediaType === 'video') {
    const video = document.createElement('video');
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = contentUrl(it.path);
    video.addEventListener('error', () => {
      stage.replaceChildren(viewerMessage('video', '无法在浏览器中播放', '这个视频的编码可能不受浏览器支持，请下载原文件后用本地播放器打开。', it));
    }, { once: true });
    stage.appendChild(video);
  } else if (it.mediaType === 'audio') {
    const wrap = el('div', 'audio-view');
    const art = el('div', 'audio-art');
    art.appendChild(iconSvg('file'));
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.autoplay = true;
    audio.preload = 'metadata';
    audio.src = contentUrl(it.path);
    audio.addEventListener('error', () => {
      stage.replaceChildren(viewerMessage('file', '无法在浏览器中播放', '当前浏览器不支持这个音频格式，请下载原文件后使用本地播放器打开。', it));
    }, { once: true });
    wrap.append(art, el('div', 'audio-name', it.name), audio);
    stage.appendChild(wrap);
  } else {
    const ext = extOf(it.name);
    const native = BROWSER_IMAGE_EXT.has(ext);
    const wrap = el('div', 'viewer-media-wrap');
    const img = document.createElement('img');
    img.alt = it.name;
    img.decoding = 'async';
    img.src = native ? contentUrl(it.path) : thumbUrl(it.path, 2000, 2000);
    img.addEventListener('error', () => {
      stage.replaceChildren(viewerMessage('photos', '无法显示这张图片', native
        ? '文件可能已损坏，或当前浏览器不支持这个图片格式。'
        : '服务器暂时无法为这个格式生成预览图，请下载原文件查看。', it));
    }, { once: true });
    wrap.appendChild(img);
    if (!native) wrap.appendChild(el('div', 'viewer-image-note', '已转换为预览图 · 下载可获取原图'));
    stage.appendChild(wrap);
  }
}

function viewerNav(dir) {
  const next = viewer.index + dir;
  if (next < 0 || next >= viewer.list.length) return;
  viewer.index = next;
  renderViewer();
}

/* ---------- 启动 ---------- */

function bindEvents() {
  $id('share-unlock-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errorEl = $id('share-unlock-error');
    errorEl.classList.add('hidden');
    const pwd = $id('share-password').value;
    if (!pwd) return;
    const btn = $id('share-unlock-btn');
    btn.disabled = true;
    btn.textContent = '正在验证…';
    try {
      await request('/unlock', { method: 'POST', body: { password: pwd } });
      showOnly('share-loading');
      const meta = await request('');
      if (meta.unlocked === false) showLocked(meta);
      else enterContent(meta);
    } catch (err) {
      if (err.status === 401) errorEl.textContent = '访问密码不正确，请重新输入';
      else errorEl.textContent = err.message || '解锁失败，请稍后再试';
      errorEl.classList.remove('hidden');
      $id('share-password').select();
      $id('share-password').focus();
    } finally {
      btn.disabled = false;
      btn.textContent = '解锁查看';
    }
  });
  $id('share-password').addEventListener('input', () => $id('share-unlock-error').classList.add('hidden'));

  $id('share-copy-btn').addEventListener('click', async () => {
    const ok = await copyToClipboard(location.href);
    if (!ok) {
      toast('浏览器不允许自动复制，请手动复制地址栏中的链接', 'error');
      return;
    }
    const label = $id('share-copy-btn').querySelector('span');
    label.textContent = '已复制';
    toast('分享链接已复制', 'success');
    setTimeout(() => { label.textContent = '复制分享链接'; }, 1600);
  });

  $id('sv-close').addEventListener('click', closeViewer);
  $id('sv-prev').addEventListener('click', () => viewerNav(-1));
  $id('sv-next').addEventListener('click', () => viewerNav(1));
  $id('sv-download').addEventListener('click', () => {
    const it = viewerItem();
    if (it) triggerDownload(it.path);
  });

  document.addEventListener('keydown', (ev) => {
    if ($id('share-viewer').classList.contains('hidden')) return;
    if (ev.key === 'Escape') { closeViewer(); return; }
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'VIDEO' || tag === 'AUDIO') return;
      ev.preventDefault();
      viewerNav(ev.key === 'ArrowLeft' ? -1 : 1);
    }
  });

  let touchX = null;
  let touchY = null;
  const stage = $id('sv-stage');
  stage.addEventListener('touchstart', (ev) => {
    if (ev.touches.length !== 1) { touchX = null; return; }
    touchX = ev.touches[0].clientX;
    touchY = ev.touches[0].clientY;
  }, { passive: true });
  stage.addEventListener('touchend', (ev) => {
    if (touchX === null) return;
    const t = ev.changedTouches[0];
    const dx = t.clientX - touchX;
    const dy = t.clientY - touchY;
    touchX = null;
    touchY = null;
    if (!dx || Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    if (ev.target.closest('video, audio')) return;
    viewerNav(dx < 0 ? 1 : -1);
  }, { passive: true });
}

async function boot() {
  showLoading();
  try {
    const meta = await request('');
    if (meta.unlocked === false) showLocked(meta);
    else enterContent(meta);
  } catch (err) {
    if (err.needPassword) return;
    if (err.status === 404) showError('分享不存在或已失效', '这个分享可能已被撤回，或者链接有误。请向分享者确认。');
    else if (err.status === 410) showError('分享已过期', '分享者设置的有效期已经结束，请向分享者索取新的链接。');
    else showError('暂时无法打开分享', err.message || '请稍后再刷新本页重试。');
  }
}

(function init() {
  try {
    const parts = location.pathname.split('/').filter(Boolean);
    shareId = parts[0] === 's' && parts[1] ? decodeURIComponent(parts[1]) : '';
  } catch { shareId = ''; }
  bindEvents();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(shareId)) {
    showError('分享链接无效', '请确认链接是否完整，或者向分享者重新索取。');
    return;
  }
  apiBase = '/api/public/shares/' + encodeURIComponent(shareId);
  boot();
})();
