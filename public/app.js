'use strict';

/* ============================================================
 *  云屿网盘 · 前端
 *  原生 JS，无构建步骤。所有用户输入均通过 textContent 渲染。
 * ============================================================ */

const $id = (id) => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';
const BROWSER_IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp']);
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const CHUNK_SIZE = 4 * 1024 * 1024;
const TABS = ['files', 'all', 'photos', 'videos', 'shares', 'trash'];
const TIMELINE_TABS = ['all', 'photos', 'videos'];
const isTimelineTab = (tab) => TIMELINE_TABS.includes(tab);
const timelineKind = (view) => (view === 'all' ? '照片和视频' : view === 'photos' ? '照片' : '视频');

const state = {
  tab: 'files',
  authed: false,
  needsSetup: false,
  cwd: '/',
  entries: [],
  selection: new Set(),
  selectMode: false,
  filesReq: 0,
  timeline: { items: [], updatedAt: 0, indexing: false, pending: false },
  timelineReq: { all: 0, photos: 0, videos: 0 },
  timelineTimer: null,
  scrubbers: { photos: null, videos: null },
  shares: [],
  viewer: { list: [], index: -1, source: null, returnFocus: null }
};

let activeModalClose = null;
let popMenuEl = null;

/* ============================================================
 *  基础工具
 * ============================================================ */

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

function joinPath(base, name) {
  return base === '/' ? '/' + name : base + '/' + name;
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

function formatDur(seconds) {
  if (!seconds || seconds <= 0) return '';
  seconds = Math.round(seconds);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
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

function formatShortTime(ms) {
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatMonthDay(ms) {
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function thumbUrl(path, w = 480, h = 360) {
  return `/api/thumb?path=${encodeURIComponent(path)}&w=${w}&h=${h}`;
}

function ownerContentUrl(path) {
  return `/api/download?path=${encodeURIComponent(path)}`;
}

function validateName(name) {
  if (!name) return '名称不能为空';
  if (name.startsWith('.')) return '名称不能以点开头';
  if (/[\\/]/.test(name)) return '名称不能包含斜杠';
  if (/[\x00-\x1f\x7f]/.test(name)) return '名称包含非法字符';
  if (name !== name.trim()) return '名称首尾不能有空格';
  let bytes = 0;
  for (const ch of name) bytes += new TextEncoder().encode(ch).length;
  if (bytes > 255) return '名称过长';
  return null;
}

function copyToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(() => true).catch(() => legacyCopy(text));
  }
  return Promise.resolve(legacyCopy(text));
}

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

/* ============================================================
 *  API / Toast
 * ============================================================ */

async function api(url, options = {}) {
  const init = {
    method: options.method || 'GET',
    headers: { Accept: 'application/json', ...(options.headers || {}) },
    credentials: 'same-origin'
  };
  if (options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  let resp;
  try {
    resp = await fetch(url, init);
  } catch {
    throw new Error('网络连接失败，请检查网络后重试');
  }
  let data = null;
  const ct = resp.headers.get('content-type') || '';
  try { data = ct.includes('json') ? await resp.json() : await resp.text(); } catch { data = null; }
  if (!resp.ok) {
    if (resp.status === 401 && state.authed && !options.skipAuthRedirect) {
      showAuth('login', '登录已过期，请重新输入密码');
    }
    const err = new Error(data && typeof data === 'object' && data.error ? data.error : `请求失败（${resp.status}）`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

function guard(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      if (!(err && err.status === 401 && !state.authed)) {
        toast(err && err.message ? err.message : '操作失败', 'error');
      }
      return undefined;
    }
  };
}

function toast(message, type = 'info') {
  const root = $id('toast-root');
  const node = el('div', 'toast' + (type === 'error' ? ' error' : ''));
  node.appendChild(iconSvg(type === 'error' ? 'alert-circle' : type === 'success' ? 'check-circle' : 'info'));
  node.appendChild(el('span', '', message));
  root.appendChild(node);
  setTimeout(() => {
    node.classList.add('out');
    setTimeout(() => node.remove(), 220);
  }, type === 'error' ? 4300 : 2700);
}

/* ============================================================
 *  弹窗
 * ============================================================ */

function openModal({ title, subtitle = '', body = null, footer = [], wide = false, onClose = null }) {
  if (activeModalClose) activeModalClose();
  const root = $id('modal-root');
  root.classList.remove('hidden');
  root.innerHTML = '';

  const modal = el('div', 'modal' + (wide ? ' wide' : ''));
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', title);

  const head = el('div', 'modal-head');
  const titleWrap = el('div');
  titleWrap.appendChild(el('h2', 'modal-title', title));
  if (subtitle) titleWrap.appendChild(el('p', 'modal-sub', subtitle));
  const closeBtn = el('button', 'icon-btn modal-close');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', '关闭');
  closeBtn.appendChild(iconSvg('close'));
  head.append(titleWrap, closeBtn);

  const bodyEl = el('div', 'modal-body');
  if (body) bodyEl.appendChild(body);
  const footEl = el('div', 'modal-foot');
  footer.forEach((b) => footEl.appendChild(b));

  modal.append(head, bodyEl, footEl);
  root.appendChild(modal);

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    if (activeModalClose === close) activeModalClose = null;
    root.classList.add('hidden');
    root.innerHTML = '';
    root.onclick = null;
    if (onClose) onClose();
  }
  activeModalClose = close;
  closeBtn.addEventListener('click', close);
  root.onclick = (e) => { if (e.target === root) close(); };
  return { modal, body: bodyEl, footer: footEl, close };
}

function confirmDialog({ title, message, confirmText = '确定', danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    let dlg;
    const finish = (v) => { if (settled) return; settled = true; resolve(v); };
    const cancel = textButton('取消', 'btn ghost', () => { finish(false); dlg.close(); });
    const ok = textButton(confirmText, 'btn ' + (danger ? 'danger' : 'primary'), () => { finish(true); dlg.close(); });
    dlg = openModal({
      title,
      body: el('p', 'modal-message', message),
      footer: [cancel, ok],
      onClose: () => finish(false)
    });
    setTimeout(() => cancel.focus(), 30);
  });
}

function bindEnter(inputs, submit) {
  inputs.forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    });
  });
}

function promptDialog({ title, subtitle = '', label = '名称', value = '', placeholder = '', confirmText = '确定', validate = null, hint = '' }) {
  return new Promise((resolve) => {
    let settled = false;
    let dlg;
    const finish = (v) => { if (settled) return; settled = true; resolve(v); };

    const body = el('div');
    const field = el('div', 'field');
    const input = el('input', 'input');
    input.type = 'text';
    input.value = value || '';
    input.placeholder = placeholder || '';
    input.maxLength = 255;
    input.autocomplete = 'off';
    const inputId = 'prompt-input-' + Date.now();
    input.id = inputId;
    const labelEl = el('label', 'field-label', label);
    labelEl.htmlFor = inputId;
    field.append(labelEl, input);
    if (hint) field.appendChild(el('p', 'field-hint', hint));
    const errorEl = el('div', 'form-error hidden');
    errorEl.setAttribute('role', 'alert');
    body.append(field, errorEl);

    const submit = () => {
      const v = input.value.trim();
      const error = (validate ? validate(v) : (v ? null : '名称不能为空'));
      if (error) {
        errorEl.textContent = error;
        errorEl.classList.remove('hidden');
        input.focus();
        return;
      }
      finish(v);
      dlg.close();
    };
    const cancel = textButton('取消', 'btn ghost', () => { finish(null); dlg.close(); });
    const ok = textButton(confirmText, 'btn primary', submit);

    dlg = openModal({
      title, subtitle, body, footer: [cancel, ok], onClose: () => finish(null)
    });
    bindEnter([input], submit);
    setTimeout(() => { input.focus(); input.select(); }, 30);
  });
}

/* ============================================================
 *  认证与导航
 * ============================================================ */

function updateActiveNav() {
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    const active = btn.dataset.tab === state.tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-current', active ? 'page' : 'false');
  });
}

function showAuth(mode = 'login', message = '') {
  state.authed = false;
  state.needsSetup = mode === 'needs-setup';
  clearTimeout(state.timelineTimer);
  closePopMenu();
  if (activeModalClose) activeModalClose();
  closeViewer();
  $id('upload-panel').classList.add('hidden');
  $id('auth-view').classList.remove('hidden');
  $id('main-view').classList.add('hidden');

  const setup = state.needsSetup;
  $id('auth-title').textContent = setup ? '设置访问密码' : '欢迎回来';
  $id('auth-sub').textContent = setup ? '完成初始化后，就可以进入你的私人空间。' : '输入访问密码，进入你的私人空间';
  $id('auth-setup-note').classList.toggle('hidden', !setup);
  $id('auth-fields').classList.toggle('hidden', setup);
  $id('auth-submit').classList.toggle('hidden', setup);
  $id('auth-form').querySelector('.auth-foot').classList.toggle('hidden', setup);
  $id('auth-password').disabled = setup;
  $id('auth-password').value = '';
  $id('auth-password2')?.remove?.();
  $id('auth-submit').disabled = setup;
  const err = $id('auth-err');
  err.textContent = !setup && message ? message : '';
  err.classList.toggle('hidden', setup || !message);
  setTimeout(() => { if (!setup) $id('auth-password').focus(); }, 60);
}

function showMain() {
  state.authed = true;
  $id('auth-view').classList.add('hidden');
  $id('main-view').classList.remove('hidden');
  state.tab = 'files';
  updateActiveNav();
  switchTab('files');
  loadStats();
}

async function login(password) {
  await api('/api/auth/login', { method: 'POST', body: { password }, skipAuthRedirect: true });
  $id('auth-password').value = '';
  showMain();
}

async function logout() {
  try { await api('/api/auth/logout', { method: 'POST', skipAuthRedirect: true }); } catch { /* 即使网络异常也返回登录页 */ }
  location.reload();
}

function switchTab(tab) {
  if (!TABS.includes(tab)) tab = 'files';
  state.tab = tab;
  closePopMenu();
  hideDropOverlay();
  updateActiveNav();
  const views = { files: 'files-view', all: 'all-view', photos: 'photos-view', videos: 'videos-view', shares: 'shares-view', trash: 'trash-view' };
  Object.entries(views).forEach(([key, id]) => $id(id).classList.toggle('hidden', key !== tab));
  $id('main-content').scrollTop = 0;
  if (tab === 'files') loadFiles();
  else if (isTimelineTab(tab)) loadTimeline();
  else if (tab === 'shares') loadShares();
  else if (tab === 'trash') loadTrash();
}

async function loadStats() {
  try {
    const s = await api('/api/stats');
    const pct = s.total ? Math.min(100, Math.round((s.used / s.total) * 1000) / 10) : 0;
    $id('storage-fill').style.width = (s.used > 0 ? Math.max(pct, 0.8) : pct) + '%';
    $id('storage-percent').textContent = s.total ? (pct > 0 ? pct + '%' : s.used > 0 ? '<0.1%' : '0%') : '';
    if (s.total) $id('storage-text').textContent = `已用 ${formatBytes(s.used)}，剩余 ${formatBytes(s.free)}`;
    else $id('storage-text').textContent = `已用 ${formatBytes(s.used)}`;
  } catch { /* 存储信息不是关键路径 */ }
}

function openChangePasswordDialog() {
  let dlg;
  const body = el('div');
  const oldField = el('div', 'field');
  oldField.append(el('label', 'field-label', '原密码'));
  const oldInput = el('input', 'input');
  oldInput.type = 'password';
  oldInput.placeholder = '请输入当前访问密码';
  oldInput.autocomplete = 'current-password';
  oldInput.maxLength = 128;
  oldField.appendChild(oldInput);
  const newField = el('div', 'field');
  newField.append(el('label', 'field-label', '新密码'));
  const newInput = el('input', 'input');
  newInput.type = 'password';
  newInput.placeholder = '至少 10 位，建议使用随机密码';
  newInput.autocomplete = 'new-password';
  newInput.maxLength = 128;
  newField.append(newInput, el('p', 'field-hint', '修改后，其他设备上的登录会全部退出。'));
  const confirmField = el('div', 'field');
  confirmField.append(el('label', 'field-label', '确认新密码'));
  const confirmInput = el('input', 'input');
  confirmInput.type = 'password';
  confirmInput.placeholder = '再次输入新密码';
  confirmInput.autocomplete = 'new-password';
  confirmInput.maxLength = 128;
  confirmField.appendChild(confirmInput);
  const errorEl = el('div', 'form-error hidden');
  errorEl.setAttribute('role', 'alert');
  body.append(oldField, newField, confirmField, errorEl);

  const submit = async () => {
    errorEl.classList.add('hidden');
    if (!oldInput.value) { errorEl.textContent = '请输入原密码'; errorEl.classList.remove('hidden'); return; }
    if (newInput.value.length < 10) { errorEl.textContent = '新密码至少需要 10 位'; errorEl.classList.remove('hidden'); return; }
    if (newInput.value !== confirmInput.value) { errorEl.textContent = '两次输入的新密码不一致'; errorEl.classList.remove('hidden'); return; }
    ok.disabled = true;
    try {
      await api('/api/auth/change-password', { method: 'POST', body: { oldPassword: oldInput.value, newPassword: newInput.value } });
      dlg.close();
      toast('访问密码已修改，其他设备已退出登录', 'success');
    } catch (err) {
      if (state.authed) {
        errorEl.textContent = err.message || '修改失败';
        errorEl.classList.remove('hidden');
      }
    } finally {
      ok.disabled = false;
    }
  };
  const cancel = textButton('取消', 'btn ghost', () => dlg.close());
  const ok = textButton('修改密码', 'btn primary', submit);
  dlg = openModal({ title: '修改访问密码', body, footer: [cancel, ok] });
  bindEnter([oldInput, newInput, confirmInput], submit);
  setTimeout(() => oldInput.focus(), 30);
}

/* ============================================================
 *  文件列表
 * ============================================================ */

function updateFilesSub() {
  const dirs = state.entries.filter((e) => e.type === 'dir').length;
  const files = state.entries.length - dirs;
  if (!state.entries.length) $id('files-sub').textContent = '这个文件夹还是空的';
  else $id('files-sub').textContent = `${dirs} 个文件夹 · ${files} 个文件`;
}

async function loadFiles() {
  const seq = ++state.filesReq;
  try {
    const data = await api('/api/browse?path=' + encodeURIComponent(state.cwd));
    if (seq !== state.filesReq) return;
    state.cwd = data.current;
    state.entries = data.entries;
    if (!state.entries.length && state.selectMode) {
      state.selectMode = false;
      state.selection.clear();
    }
    for (const name of [...state.selection]) {
      if (!state.entries.some((e) => e.name === name)) state.selection.delete(name);
    }
    renderBreadcrumb(data.current);
    renderFiles();
    updateFilesSub();
  } catch (err) {
    if (seq !== state.filesReq) return;
    if ((err.status === 404 || err.status === 403 || err.status === 400) && state.cwd !== '/') {
      state.cwd = '/';
      loadFiles();
      return;
    }
    if (!(err.status === 401 && !state.authed)) toast(err.message || '读取文件夹失败', 'error');
  }
}

function renderBreadcrumb(current) {
  const bc = $id('breadcrumb');
  bc.replaceChildren();
  const rootBtn = el('button', 'crumb' + (current === '/' ? ' current' : ''));
  rootBtn.type = 'button';
  rootBtn.appendChild(iconSvg('files'));
  rootBtn.appendChild(el('span', '', '全部文件'));
  if (current !== '/') rootBtn.addEventListener('click', () => { state.cwd = '/'; loadFiles(); });
  bc.appendChild(rootBtn);
  const parts = current === '/' ? [] : current.split('/').filter(Boolean);
  parts.forEach((part, i) => {
    const sep = iconSvg('chevron-right');
    sep.classList.add('crumb-sep');
    bc.appendChild(sep);
    const p = '/' + parts.slice(0, i + 1).join('/');
    const isCurrent = i === parts.length - 1;
    const btn = el('button', 'crumb' + (isCurrent ? ' current' : ''), part);
    btn.type = 'button';
    btn.title = part;
    if (!isCurrent) btn.addEventListener('click', () => { state.cwd = p; loadFiles(); });
    bc.appendChild(btn);
  });
}

function renderFiles() {
  const grid = $id('files-grid');
  grid.replaceChildren();
  grid.classList.toggle('selecting', state.selectMode);
  state.entries.forEach((entry) => grid.appendChild(buildFileCard(entry)));
  $id('files-empty').classList.toggle('hidden', state.entries.length > 0);
  updateBatchBar();
  updateFilesSub();
}

function buildFileCard(entry) {
  const fullPath = joinPath(state.cwd, entry.name);
  const card = el('div', 'file-card');
  card.tabIndex = 0;
  card.dataset.path = fullPath;
  card.dataset.name = entry.name;
  card.setAttribute('aria-label', `${entry.type === 'dir' ? '文件夹' : '文件'}：${entry.name}`);
  if (state.selection.has(entry.name)) card.classList.add('selected');

  const thumb = el('div', 'file-thumb');
  if (entry.type === 'dir') {
    thumb.classList.add('dir');
    thumb.appendChild(iconSvg('folder'));
  } else if (entry.mediaType === 'image' || entry.mediaType === 'video') {
    const img = new Image();
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.src = thumbUrl(fullPath, 480, 360);
    let badge = null;
    if (entry.mediaType === 'video') {
      badge = el('span', 'video-badge');
      badge.append(iconSvg('play'), el('span', '', '视频'));
    }
    img.addEventListener('error', () => {
      img.remove();
      if (badge) badge.remove();
      thumb.classList.add('doc');
      thumb.appendChild(el('span', 'doc-ext', (entry.ext || 'FILE').slice(0, 6).toUpperCase()));
    });
    thumb.appendChild(img);
    if (badge) thumb.appendChild(badge);
  } else {
    thumb.classList.add('doc');
    thumb.appendChild(el('span', 'doc-ext', (entry.ext || 'FILE').slice(0, 6).toUpperCase()));
  }

  const check = el('span', 'file-check');
  check.appendChild(iconSvg('check'));

  const menuBtn = el('button', 'file-menu-btn');
  menuBtn.type = 'button';
  menuBtn.title = '更多操作';
  menuBtn.setAttribute('aria-label', `更多操作：${entry.name}`);
  menuBtn.appendChild(iconSvg('more'));
  menuBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openItemMenu(entry, fullPath, menuBtn);
  });

  const info = el('div', 'file-info');
  const nameEl = el('div', 'file-name', entry.name);
  nameEl.title = entry.name;
  const metaText = entry.type === 'dir' ? '文件夹' : `${formatBytes(entry.size)} · ${formatMonthDay(entry.mtime)}`;
  info.append(nameEl, el('div', 'file-meta', metaText));

  card.append(check, thumb, menuBtn, info);
  card.addEventListener('click', (ev) => {
    if (ev.target.closest('.file-menu-btn')) return;
    if (state.selectMode) toggleSelection(entry.name, card);
    else openFileEntry(entry, fullPath);
  });
  card.addEventListener('keydown', (ev) => {
    if (ev.target !== card) return;
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      if (state.selectMode) toggleSelection(entry.name, card);
      else openFileEntry(entry, fullPath);
    }
  });
  return card;
}

function toggleSelection(name, card) {
  if (state.selection.has(name)) state.selection.delete(name);
  else state.selection.add(name);
  card.classList.toggle('selected', state.selection.has(name));
  updateBatchBar();
}

function toggleSelectMode() {
  state.selectMode = !state.selectMode;
  state.selection.clear();
  renderFiles();
}

function exitSelectMode() {
  if (!state.selectMode && state.selection.size === 0) return;
  state.selectMode = false;
  state.selection.clear();
  renderFiles();
}

function updateBatchBar() {
  $id('batch-bar').classList.toggle('hidden', !state.selectMode);
  $id('batch-count').textContent = `已选 ${state.selection.size} 项`;
  $id('batch-move').disabled = state.selection.size === 0;
  $id('batch-delete').disabled = state.selection.size === 0;
  const selBtn = $id('btn-select');
  selBtn.classList.toggle('active', state.selectMode);
  selBtn.setAttribute('aria-pressed', state.selectMode ? 'true' : 'false');
  $id('btn-select-label').textContent = state.selectMode ? '完成' : '选择';
}

function openFileEntry(entry, fullPath) {
  if (entry.type === 'dir') {
    state.cwd = fullPath;
    state.selection.clear();
    state.selectMode = false;
    loadFiles();
    $id('main-content').scrollTop = 0;
    return;
  }
  if (entry.mediaType) {
    openViewerFromFileEntry(entry, fullPath);
    return;
  }
  downloadPath(fullPath);
}

function openViewerFromFileEntry(entry, fullPath) {
  const list = state.entries.filter((x) => x.mediaType).map((x) => ({
    path: joinPath(state.cwd, x.name),
    name: x.name,
    mediaType: x.mediaType,
    size: x.size,
    date: x.mtime
  }));
  const idx = list.findIndex((x) => x.path === fullPath);
  if (idx >= 0) openViewer(list, idx, 'files');
}

function downloadPath(path) {
  const a = document.createElement('a');
  a.href = '/api/download?path=' + encodeURIComponent(path) + '&dl=1';
  a.download = baseName(path) || '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function closePopMenu() {
  if (popMenuEl) {
    popMenuEl.remove();
    popMenuEl = null;
  }
}

function openItemMenu(entry, fullPath, trigger) {
  closePopMenu();
  const menu = el('div', 'pop-menu');
  menu.setAttribute('role', 'menu');
  const add = (label, iconName, fn, cls = '') => {
    const b = el('button', cls);
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.append(iconSvg(iconName), el('span', '', label));
    b.addEventListener('click', guard(async () => { closePopMenu(); await fn(); }));
    menu.appendChild(b);
  };
  if (entry.type === 'dir') {
    add('打开', 'folder', () => openFileEntry(entry, fullPath));
  } else {
    if (entry.mediaType) add('查看', entry.mediaType === 'video' ? 'video' : entry.mediaType === 'audio' ? 'file' : 'photos', () => openFileEntry(entry, fullPath));
    add('下载', 'download', () => downloadPath(fullPath));
  }
  add('分享', 'share', () => openCreateShare(fullPath, entry.name));
  menu.appendChild(el('div', 'pop-menu-sep'));
  add('重命名', 'edit', () => openRenameDialog(entry, fullPath));
  add('移动到…', 'folder', () => doMove([fullPath]));
  add('删除', 'trash', () => doDelete([fullPath]), 'danger');

  menu.style.left = '0px';
  menu.style.top = '0px';
  document.body.appendChild(menu);
  popMenuEl = menu;
  const rect = trigger.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const left = Math.min(Math.max(8, rect.right - mw), window.innerWidth - mw - 8);
  let top = rect.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 6);
  menu.style.left = Math.max(8, left) + 'px';
  menu.style.top = top + 'px';
}

async function openNewFolderDialog() {
  const name = await promptDialog({
    title: '新建文件夹',
    subtitle: '为你的文件建一个整齐的归处。',
    label: '文件夹名称',
    placeholder: '例如：2026 旅行',
    confirmText: '创建',
    validate: validateName
  });
  if (name === null) return;
  await api('/api/mkdir', { method: 'POST', body: { path: state.cwd, name } });
  toast('文件夹已创建', 'success');
  await loadFiles();
}

async function openRenameDialog(entry, fullPath) {
  const newName = await promptDialog({
    title: '重命名',
    subtitle: '修改后，指向原路径的分享链接也会自动更新。',
    label: '新名称',
    value: entry.name,
    confirmText: '保存',
    validate: validateName
  });
  if (newName === null || newName === entry.name) return;
  await api('/api/rename', { method: 'POST', body: { path: fullPath, newName } });
  toast('已重命名', 'success');
  await loadFiles();
}

async function doDelete(paths) {
  const ok = await confirmDialog({
    title: '移入回收站',
    message: `确定删除选中的 ${paths.length} 项吗？\n它们会先进入回收站，之后仍可恢复。`,
    confirmText: '移入回收站',
    danger: true
  });
  if (!ok) return;
  const res = await api('/api/delete', { method: 'POST', body: { paths } });
  if (res.failed && res.failed.length) {
    toast(`已删除 ${res.deleted.length} 项，${res.failed.length} 项失败：${res.failed[0].error}`, 'error');
  } else {
    toast('已移入回收站', 'success');
  }
  state.selectMode = false;
  state.selection.clear();
  await loadFiles();
  loadStats();
}

async function doMove(paths) {
  const dest = await pickFolder();
  if (dest === null) return;
  const res = await api('/api/move', { method: 'POST', body: { paths, dest } });
  toast(`已移动 ${res.moved || paths.length} 项`, 'success');
  state.selectMode = false;
  state.selection.clear();
  await loadFiles();
}

function pickFolder() {
  return new Promise((resolve) => {
    let settled = false;
    let current = '/';
    let dlg;
    const finish = (v) => { if (settled) return; settled = true; resolve(v); };

    const body = el('div');
    const picker = el('div', 'folder-picker');
    const pathEl = el('div', 'fp-path');
    const listEl = el('div', 'fp-list');
    picker.append(pathEl, listEl);
    body.append(picker, el('p', 'field-hint', '进入目标文件夹后，点击「移动到此文件夹」。'));

    const cancel = textButton('取消', 'btn ghost', () => { finish(null); dlg.close(); });
    const ok = textButton('移动到此文件夹', 'btn primary', () => { finish(current); dlg.close(); });
    dlg = openModal({ title: '移动到…', subtitle: '选择目标文件夹', body, footer: [cancel, ok], wide: true, onClose: () => finish(null) });

    function renderPath(cur) {
      pathEl.replaceChildren();
      const rootBtn = textButton('全部文件', '', () => go('/'));
      pathEl.appendChild(rootBtn);
      const parts = cur === '/' ? [] : cur.split('/').filter(Boolean);
      parts.forEach((part, i) => {
        pathEl.appendChild(el('span', '', '/'));
        const b = textButton(part, '', () => go('/' + parts.slice(0, i + 1).join('/')));
        pathEl.appendChild(b);
      });
    }

    function renderList(dirs) {
      listEl.replaceChildren();
      if (!dirs.length) {
        listEl.appendChild(el('div', 'fp-empty', '这里没有子文件夹，可以直接移动到当前位置'));
        return;
      }
      dirs.forEach((d) => {
        const b = el('button', 'fp-item');
        b.type = 'button';
        b.append(iconSvg('folder'), el('span', '', d.name));
        b.addEventListener('click', () => go(joinPath(current, d.name)));
        listEl.appendChild(b);
      });
    }

    async function go(p) {
      try {
        const data = await api('/api/browse?path=' + encodeURIComponent(p));
        current = data.current;
        renderPath(current);
        renderList(data.entries.filter((e) => e.type === 'dir'));
      } catch (err) {
        if (!(err.status === 401 && !state.authed)) toast(err.message || '读取文件夹失败', 'error');
        renderList([]);
      }
    }

    go('/');
  });
}

/* ============================================================
 *  分享
 * ============================================================ */

function expiryLabel(share) {
  if (!share.expiresAt) return '永久有效';
  if (share.expiresAt <= Date.now()) return '已过期';
  return '有效至 ' + formatShortDate(share.expiresAt);
}

function shareLink(share) { return location.origin + share.url; }

function openCreateShare(path, name) {
  let dlg;
  const body = el('div');

  const expiryField = el('div', 'field');
  expiryField.appendChild(el('div', 'field-label', '有效期'));
  const choices = el('div', 'choice-row');
  const options = [
    { value: '7', label: '7 天', checked: true },
    { value: '1', label: '1 天' },
    { value: '30', label: '30 天' },
    { value: 'never', label: '永久有效' }
  ];
  options.forEach((opt) => {
    const label = el('label', 'choice');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'share-expiry';
    input.value = opt.value;
    if (opt.checked) input.checked = true;
    label.append(input, el('span', '', opt.label));
    choices.appendChild(label);
  });
  expiryField.appendChild(choices);
  body.appendChild(expiryField);

  const pwdField = el('div', 'field');
  pwdField.append(el('label', 'field-label', '访问密码（可选）'));
  const pwdInput = el('input', 'input');
  pwdInput.type = 'password';
  pwdInput.placeholder = '留空则知道链接即可访问';
  pwdInput.autocomplete = 'new-password';
  pwdInput.maxLength = 128;
  pwdField.append(pwdInput, el('p', 'field-hint', '设置后至少 6 位。访问者需要先输入密码才能查看内容。'));
  body.appendChild(pwdField);

  const note = el('div', 'info-note');
  note.append(iconSvg('info'), el('span', '', '任何拿到链接的人都可以在有效期内访问，请只分享给信任的人。分享链接使用 HTTP 传输，不要在公共网络分享敏感文件。'));
  body.appendChild(note);

  const errorEl = el('div', 'form-error hidden');
  errorEl.setAttribute('role', 'alert');
  body.appendChild(errorEl);

  const submit = async () => {
    errorEl.classList.add('hidden');
    const selected = body.querySelector('input[name="share-expiry"]:checked');
    const expiry = selected ? selected.value : '7';
    const password = pwdInput.value;
    if (password && password.length < 6) {
      errorEl.textContent = '访问密码至少需要 6 位';
      errorEl.classList.remove('hidden');
      return;
    }
    ok.disabled = true;
    try {
      const res = await api('/api/shares', {
        method: 'POST',
        body: { path, expiresInDays: expiry === 'never' ? null : Number(expiry), password: password || undefined }
      });
      dlg.close();
      if (state.tab === 'shares') loadShares();
      showShareResult(res.share);
    } catch (err) {
      if (state.authed) {
        errorEl.textContent = err.message || '创建分享失败';
        errorEl.classList.remove('hidden');
      }
    } finally {
      ok.disabled = false;
    }
  };
  const cancel = textButton('取消', 'btn ghost', () => dlg.close());
  const ok = textButton('创建链接', 'btn primary', submit);
  dlg = openModal({
    title: '分享文件',
    subtitle: name || baseName(path),
    body, footer: [cancel, ok], wide: true
  });
  bindEnter([pwdInput], submit);
  setTimeout(() => pwdInput.focus(), 30);
}

function linkBox(link) {
  const box = el('div', 'link-box');
  const input = el('input', 'input');
  input.type = 'text';
  input.readOnly = true;
  input.value = link;
  input.setAttribute('aria-label', '分享链接');
  const copyBtn = el('button', 'btn primary');
  copyBtn.type = 'button';
  copyBtn.append(iconSvg('copy'), el('span', '', '复制链接'));
  copyBtn.addEventListener('click', async () => {
    const ok = await copyToClipboard(link);
    if (ok) {
      copyBtn.querySelector('span').textContent = '已复制';
      input.select();
      setTimeout(() => { if (copyBtn.isConnected) copyBtn.querySelector('span').textContent = '复制链接'; }, 1600);
      toast('链接已复制', 'success');
    } else {
      input.focus();
      input.select();
      toast('浏览器不允许自动复制，请按 Ctrl+C 复制已选中的链接', 'error');
    }
  });
  box.append(input, copyBtn);
  return box;
}

function showShareResult(share) {
  const body = el('div');
  const art = el('div', 'result-art');
  art.appendChild(iconSvg('link'));
  body.appendChild(art);
  body.appendChild(el('p', 'result-sub', `「${share.name}」的分享链接已经生成，${expiryLabel(share)}${share.hasPassword ? '，访问时需要输入密码' : ''}。`));
  body.appendChild(linkBox(shareLink(share)));
  const note = el('div', 'info-note');
  note.append(iconSvg('shield'), el('span', '', '你可以随时到「分享」页面查看或撤回链接。撤回后，链接会立即失效。'));
  body.appendChild(note);
  const done = textButton('完成', 'btn primary', () => dlg.close());
  const dlg = openModal({ title: '分享链接已创建', body, footer: [done] });
  setTimeout(() => {
    const input = body.querySelector('input');
    if (input) input.select();
  }, 40);
}

function showLinkOnlyDialog(link) {
  const body = el('div');
  body.appendChild(el('p', 'result-sub', '浏览器不允许自动复制，请手动复制下面的链接：'));
  body.appendChild(linkBox(link));
  const done = textButton('完成', 'btn primary', () => dlg.close());
  const dlg = openModal({ title: '复制分享链接', body, footer: [done] });
  setTimeout(() => { const i = body.querySelector('input'); if (i) i.select(); }, 40);
}

async function loadShares() {
  try {
    const data = await api('/api/shares');
    state.shares = data.shares || [];
    renderShares();
  } catch (err) {
    if (!(err.status === 401 && !state.authed)) toast(err.message || '读取分享列表失败', 'error');
  }
}

function renderShares() {
  const list = $id('shares-list');
  list.replaceChildren();
  $id('shares-empty').classList.toggle('hidden', state.shares.length > 0);
  state.shares.forEach((share) => list.appendChild(buildShareCard(share)));
}

function buildShareCard(share) {
  const card = el('article', 'share-card');
  const iconBox = el('div', 'share-icon');
  iconBox.appendChild(iconSvg(share.type === 'folder' ? 'folder' : 'file'));
  const main = el('div', 'share-main');
  const name = el('div', 'share-name', share.name);
  name.title = share.name;
  const path = el('div', 'share-path', '位置：' + share.path);
  const meta = el('div', 'share-meta');
  meta.appendChild(el('span', '', '创建于 ' + formatShortDate(share.createdAt)));
  const exp = el('span', 'pill' + (share.expired ? ' expired' : share.expiresAt ? '' : ' forever'));
  if (share.expired) exp.append(iconSvg('alert-circle'), el('span', '', '已过期'));
  else if (!share.expiresAt) exp.append(iconSvg('clock'), el('span', '', '永久有效'));
  else exp.append(iconSvg('clock'), el('span', '', '有效至 ' + formatShortDate(share.expiresAt)));
  meta.appendChild(exp);
  if (share.hasPassword) {
    const lock = el('span', 'pill locked');
    lock.append(iconSvg('lock'), el('span', '', '有访问密码'));
    meta.appendChild(lock);
  }
  main.append(name, path, meta);

  const actions = el('div', 'share-actions');
  const copyBtn = el('button', 'btn ghost small');
  copyBtn.type = 'button';
  copyBtn.append(iconSvg('copy'), el('span', '', '复制链接'));
  copyBtn.addEventListener('click', guard(async () => {
    const link = shareLink(share);
    const ok = await copyToClipboard(link);
    if (ok) toast('链接已复制', 'success');
    else showLinkOnlyDialog(link);
  }));
  actions.appendChild(copyBtn);
  if (!share.expired) {
    const open = el('a', 'btn ghost small');
    open.href = share.url;
    open.target = '_blank';
    open.rel = 'noopener';
    open.append(iconSvg('external'), el('span', '', '打开'));
    actions.appendChild(open);
  }
  const revoke = el('button', 'icon-btn');
  revoke.type = 'button';
  revoke.title = '撤回分享';
  revoke.setAttribute('aria-label', `撤回分享：${share.name}`);
  revoke.appendChild(iconSvg('trash'));
  revoke.addEventListener('click', guard(async () => {
    const ok = await confirmDialog({
      title: '撤回分享',
      message: `确定撤回「${share.name}」的分享链接吗？\n撤回后，已经拿到的链接会立即失效。`,
      confirmText: '撤回链接',
      danger: true
    });
    if (!ok) return;
    await api('/api/shares/' + encodeURIComponent(share.id), { method: 'DELETE' });
    toast('分享链接已撤回', 'success');
    await loadShares();
  }));
  actions.appendChild(revoke);

  card.append(iconBox, main, actions);
  return card;
}

/* ============================================================
 *  时间线
 * ============================================================ */

function setTimelineStatus(view, text, busy = false) {
  const node = $id(view + '-status');
  node.replaceChildren();
  if (busy) {
    const spin = iconSvg('spinner');
    spin.classList.add('spin');
    node.appendChild(spin);
  }
  node.appendChild(el('span', '', text));
}

function timelineItems(view) {
  if (view === 'all') return state.timeline.items;
  const type = view === 'photos' ? 'image' : 'video';
  return state.timeline.items.filter((i) => i.t === type);
}

function updateTimelineSummary(view, data) {
  const items = timelineItems(view);
  const busy = !!(data.indexing || data.pending);
  const noun = view === 'all' ? '项媒体' : view === 'photos' ? '张照片' : '个视频';
  if (busy) {
    $id(view + '-sub').textContent = `正在整理${timelineKind(view)}…`;
    setTimelineStatus(view, '正在扫描媒体', true);
  } else {
    $id(view + '-sub').textContent = items.length
      ? `共 ${items.length} ${noun} · 按拍摄时间排列`
      : '上传照片或视频后，会自动按时间整理到这里';
    setTimelineStatus(view, data.updatedAt ? `上次整理 ${formatShortTime(data.updatedAt)}` : '尚未整理', false);
  }
}

async function loadTimeline() {
  if (!isTimelineTab(state.tab)) return;
  const view = state.tab;
  const seq = ++state.timelineReq[view];
  setTimelineStatus(view, '正在整理…', true);
  const groups = $id(view + '-groups');
  if (!state.timeline.items.length && !groups.children.length) {
    const loading = el('div', 'timeline-loading');
    const spin = iconSvg('spinner');
    spin.classList.add('spin');
    loading.append(spin, el('span', '', `正在整理你的${timelineKind(view)}…`));
    groups.replaceChildren(loading);
  }
  try {
    const data = await api('/api/timeline');
    if (seq !== state.timelineReq[view] || state.tab !== view) return;
    state.timeline = data;
    renderTimeline(view, data.items);
    updateTimelineSummary(view, data);
    if (data.indexing || data.pending) {
      clearTimeout(state.timelineTimer);
      state.timelineTimer = setTimeout(() => {
        if (state.authed && state.tab === view) loadTimeline();
      }, 1400);
    }
  } catch (err) {
    if (seq !== state.timelineReq[view]) return;
    if (!(err.status === 401 && !state.authed)) {
      toast(err.message || '读取时间线失败', 'error');
      setTimelineStatus(view, '加载失败', false);
    }
  }
}

function timelineEmptyState(view) {
  const wrap = el('div', 'empty-state');
  const art = el('div', 'empty-art');
  art.appendChild(iconSvg(view === 'all' ? 'photos' : view === 'photos' ? 'photos' : 'video'));
  const title = view === 'all' ? '还没有照片或视频' : view === 'photos' ? '还没有照片' : '还没有视频';
  wrap.append(art, el('h2', '', title));
  wrap.appendChild(el('p', '', view === 'all'
    ? '把照片或视频上传到任意文件夹，系统会读取拍摄时间并按日期放在同一时间线里。'
    : view === 'photos'
      ? '把照片上传到任意文件夹，系统会读取拍摄时间并自动按日期整理。'
      : '把视频上传到任意文件夹，系统会自动生成封面和时长，并按拍摄时间排列。'));
  const actions = el('div', 'empty-actions');
  actions.appendChild(textButton('去上传文件', 'btn primary', () => switchTab('files')));
  wrap.appendChild(actions);
  return wrap;
}

function renderTimeline(view, allItems) {
  const groupsEl = $id(view + '-groups');
  const items = timelineItems(view);
  if (!items.length) {
    hideScrubber(view);
    groupsEl.replaceChildren(timelineEmptyState(view));
    return;
  }
  const groups = new Map();
  for (const it of items) {
    const d = new Date(it.d);
    if (Number.isNaN(d.getTime())) continue;
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (!groups.has(key)) groups.set(key, { date: d, items: [] });
    groups.get(key).items.push(it);
  }
  const frag = document.createDocumentFragment();
  const scrubGroups = [];
  const today = new Date();
  for (const group of groups.values()) {
    const d = group.date;
    const section = el('section', 'day-group');
    const head = el('header', 'day-head');
    head.appendChild(el('span', 'day-number', pad2(d.getDate())));
    const isToday = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    const label = `${d.getFullYear()}年${d.getMonth() + 1}月 · ${WEEKDAYS[d.getDay()]}${isToday ? ' · 今天' : ''}`;
    head.appendChild(el('span', 'day-label', label));
    head.appendChild(el('span', 'day-count', `${group.items.length} ${view === 'all' ? '项' : view === 'photos' ? '张' : '个'}`));
    const grid = el('div', 'media-grid');
    group.items.forEach((it) => grid.appendChild(buildMediaTile(view, it, items)));
    section.append(head, grid);
    frag.appendChild(section);
    scrubGroups.push({ t: new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), el: section });
  }
  groupsEl.replaceChildren(frag);
  setupScrubber(view, scrubGroups, items);
}

/* ---------- 右侧竖向时间线滑块：拖动时实时滚动页面 ---------- */

function hideScrubber(view) {
  state.scrubbers[view] = null;
  const root = $id(view + '-scrubber');
  if (!root) return;
  root.classList.add('hidden');
  root.classList.remove('is-dragging', 'show-bubble');
  clearTimeout(root._hideTimer);
}

function formatScrubDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function setScrubberPosition(view, fraction, targetMs) {
  const data = state.scrubbers[view];
  const root = $id(view + '-scrubber');
  if (!data || !root) return;
  const f = Math.max(0, Math.min(1, fraction));
  const rail = root.querySelector('.ts-rail');
  const thumb = root.querySelector('.ts-thumb');
  const fill = root.querySelector('.ts-fill');
  const bubble = root.querySelector('.ts-bubble');
  if (!rail || !thumb || !fill || !bubble) return;
  const rootRect = root.getBoundingClientRect();
  const railRect = rail.getBoundingClientRect();
  const railTop = railRect.top - rootRect.top;
  const height = Math.max(1, railRect.height);
  const y = railTop + height * f;
  thumb.style.top = y + 'px';
  fill.style.height = (height * f) + 'px';
  bubble.style.top = y + 'px';
  bubble.textContent = formatScrubDate(targetMs);
  root.setAttribute('aria-valuenow', String(Math.round(f * 100)));
  root.setAttribute('aria-valuetext', formatScrubDate(targetMs));
}

function findScrubberGroup(data, targetMs) {
  for (const g of data.groups) if (g.t <= targetMs) return g;
  return data.groups[data.groups.length - 1];
}

/** Update thumb + immediately scroll the main panel to the matching day group. */
function liveScrubTo(view, fraction) {
  const data = state.scrubbers[view];
  if (!data) return;
  const f = Math.max(0, Math.min(1, fraction));
  const span = data.newest - data.oldest;
  const target = span > 0 ? data.newest - f * span : data.newest;
  data.fraction = f;
  data.target = target;
  setScrubberPosition(view, f, target);
  const group = findScrubberGroup(data, target);
  if (!group) return;
  const main = $id('main-content');
  const mainRect = main.getBoundingClientRect();
  const groupRect = group.el.getBoundingClientRect();
  const nextTop = main.scrollTop + (groupRect.top - mainRect.top) - 12;
  main.scrollTop = Math.max(0, Math.min(main.scrollHeight - main.clientHeight, nextTop));
}

/** Keep the thumb in sync while the user scrolls the page normally. */
function syncScrubberFromScroll(view) {
  const data = state.scrubbers[view];
  const root = $id(view + '-scrubber');
  if (!data || !root || root.classList.contains('hidden') || root.classList.contains('is-dragging')) return;
  const main = $id('main-content');
  const mainTop = main.getBoundingClientRect().top;
  let current = data.groups[0];
  for (const g of data.groups) {
    if (g.el.getBoundingClientRect().top - mainTop <= 96) current = g;
    else break;
  }
  const span = data.newest - data.oldest;
  const fraction = span > 0 ? Math.max(0, Math.min(1, (data.newest - current.t) / span)) : 0;
  data.fraction = fraction;
  data.target = current.t;
  setScrubberPosition(view, fraction, current.t);
}

function setupScrubber(view, groups, items) {
  const root = $id(view + '-scrubber');
  if (!root) return;
  let newest = 0;
  let oldest = 0;
  for (const it of items) {
    const t = Number(it.d);
    if (!Number.isFinite(t)) continue;
    if (!newest || t > newest) newest = t;
    if (!oldest || t < oldest) oldest = t;
  }
  if (!groups.length || !newest) {
    hideScrubber(view);
    return;
  }
  const data = { groups, newest, oldest, fraction: 0, target: newest, dragging: false };
  state.scrubbers[view] = data;
  root.classList.remove('hidden', 'is-dragging', 'show-bubble');
  wireScrubber(view);
  requestAnimationFrame(() => {
    if (state.scrubbers[view] !== data) return;
    setScrubberPosition(view, 0, newest);
    syncScrubberFromScroll(view);
  });
}

function wireScrubber(view) {
  const root = $id(view + '-scrubber');
  if (!root || root.dataset.wired === '1') return;
  root.dataset.wired = '1';
  let activePointer = null;

  const fractionFromEvent = (ev) => {
    const rail = root.querySelector('.ts-rail');
    const rect = rail.getBoundingClientRect();
    return rect.height > 0 ? Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height)) : 0;
  };

  root.addEventListener('pointerdown', (ev) => {
    const data = state.scrubbers[view];
    if (!data) return;
    ev.preventDefault();
    data.dragging = true;
    activePointer = ev.pointerId;
    try { root.setPointerCapture(ev.pointerId); } catch { /* 某些浏览器不支持 */ }
    root.classList.add('is-dragging');
    root.classList.remove('show-bubble');
    clearTimeout(root._hideTimer);
    root.focus({ preventScroll: true });
    liveScrubTo(view, fractionFromEvent(ev));
  });

  root.addEventListener('pointermove', (ev) => {
    const data = state.scrubbers[view];
    if (!data || !data.dragging) return;
    liveScrubTo(view, fractionFromEvent(ev));
  });

  const endDrag = () => {
    const data = state.scrubbers[view];
    if (!data || !data.dragging) return;
    data.dragging = false;
    if (activePointer !== null) {
      try { root.releasePointerCapture(activePointer); } catch { /* 已经释放 */ }
      activePointer = null;
    }
    root.classList.remove('is-dragging');
    root.classList.add('show-bubble');
    clearTimeout(root._hideTimer);
    root._hideTimer = setTimeout(() => root.classList.remove('show-bubble'), 900);
  };
  root.addEventListener('pointerup', endDrag);
  root.addEventListener('pointercancel', endDrag);

  root.addEventListener('keydown', (ev) => {
    const data = state.scrubbers[view];
    if (!data) return;
    const step = data.groups.length > 1 ? 1 / (data.groups.length - 1) : 0.02;
    let f = data.fraction;
    if (ev.key === 'ArrowUp') f -= step;
    else if (ev.key === 'ArrowDown') f += step;
    else if (ev.key === 'Home') f = 0;
    else if (ev.key === 'End') f = 1;
    else return;
    ev.preventDefault();
    liveScrubTo(view, Math.max(0, Math.min(1, f)));
    root.classList.add('show-bubble');
    clearTimeout(root._hideTimer);
    root._hideTimer = setTimeout(() => root.classList.remove('show-bubble'), 900);
  });
}

function buildMediaTile(view, it, allItems) {
  const tile = el('button', 'media-tile');
  tile.type = 'button';
  const name = baseName(it.p);
  const isVideo = it.t === 'video';
  tile.setAttribute('aria-label', `查看${isVideo ? '视频' : '照片'}：${name}`);

  const img = new Image();
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = '';
  img.src = thumbUrl(it.p, 560, 560);
  img.addEventListener('error', () => tile.classList.add('broken'));
  tile.appendChild(img);

  const fallback = el('span', 'tile-fallback');
  fallback.append(iconSvg(isVideo ? 'video' : 'photos'), el('span', '', '暂时无法预览'));
  tile.appendChild(fallback);

  if (it.t === 'video') {
    const play = el('span', 'tile-play');
    play.appendChild(iconSvg('play'));
    tile.appendChild(play);
    const dur = formatDur(it.dur);
    if (dur) tile.appendChild(el('span', 'tile-duration', dur));
  }

  tile.addEventListener('click', () => {
    const list = allItems.map((x) => ({
      path: x.p,
      name: baseName(x.p),
      mediaType: x.t === 'image' ? 'image' : 'video',
      size: x.s,
      date: x.d,
      duration: x.dur
    }));
    const idx = list.findIndex((x) => x.path === it.p);
    if (idx >= 0) openViewer(list, idx, view);
  });
  return tile;
}

/* ============================================================
 *  查看器
 * ============================================================ */

function currentViewerItem() {
  const v = state.viewer;
  if (v.index < 0 || v.index >= v.list.length) return null;
  return v.list[v.index];
}

function openViewer(list, index, source) {
  if (!list.length || index < 0 || index >= list.length) return;
  state.viewer = { list, index, source, returnFocus: document.activeElement };
  $id('viewer').classList.remove('hidden');
  renderViewer();
  setTimeout(() => $id('viewer-close').focus(), 30);
}

function closeViewer() {
  const viewer = $id('viewer');
  if (viewer.classList.contains('hidden')) return;
  const focus = state.viewer.returnFocus;
  const stage = $id('viewer-stage');
  stage.querySelectorAll('video, audio').forEach((m) => { try { m.pause(); } catch { /* ignore */ } });
  stage.replaceChildren();
  viewer.classList.add('hidden');
  state.viewer = { list: [], index: -1, source: null, returnFocus: null };
  if (focus && typeof focus.focus === 'function' && focus.isConnected) focus.focus();
}

function viewerMessage(iconName, title, text, it) {
  const wrap = el('div', 'viewer-message');
  wrap.append(iconSvg(iconName), el('strong', '', title), el('p', '', text));
  if (it) {
    const btn = textButton('下载原文件', 'viewer-msg-btn', () => downloadPath(it.path));
    wrap.appendChild(btn);
  }
  return wrap;
}

function renderViewer() {
  const stage = $id('viewer-stage');
  const it = currentViewerItem();
  stage.replaceChildren();
  if (!it) return;

  const { list, index } = state.viewer;
  $id('viewer-name').textContent = it.name;
  const metaParts = [`${index + 1} / ${list.length}`];
  if (it.size != null) metaParts.push(formatBytes(it.size));
  if (it.date) metaParts.push(formatDate(it.date));
  $id('viewer-meta').textContent = metaParts.join(' · ');
  $id('viewer-prev').classList.toggle('hidden', index <= 0);
  $id('viewer-next').classList.toggle('hidden', index >= list.length - 1);

  const url = ownerContentUrl(it.path);
  if (it.mediaType === 'video') {
    const video = document.createElement('video');
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = url;
    video.addEventListener('error', () => {
      stage.replaceChildren(viewerMessage('video', '无法在浏览器中播放', '这个视频的编码可能不受浏览器支持。请下载原文件，用本地播放器打开。', it));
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
    audio.src = url;
    audio.addEventListener('error', () => {
      stage.replaceChildren(viewerMessage('file', '无法在浏览器中播放', '当前浏览器不支持这个音频格式。请下载原文件后使用本地播放器打开。', it));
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
    img.src = native ? url : thumbUrl(it.path, 2000, 2000);
    img.addEventListener('error', () => {
      stage.replaceChildren(viewerMessage('photos', '无法显示这张图片', native
        ? '文件可能已损坏，或当前浏览器不支持这个图片格式。'
        : '服务器暂时无法为这个格式生成预览图，请下载原文件查看。', it));
    }, { once: true });
    wrap.appendChild(img);
    if (!native) wrap.appendChild(el('div', 'viewer-image-note', '已转换为预览图 · 下载可获取原图'));
    stage.appendChild(wrap);
  }

  // 预加载相邻图片，左右切换更顺滑。
  for (const offset of [-1, 1]) {
    const near = list[index + offset];
    if (near && near.mediaType === 'image' && BROWSER_IMAGE_EXT.has(extOf(near.name))) {
      const pre = new Image();
      pre.src = ownerContentUrl(near.path);
    }
  }
}

function viewerNav(dir) {
  const { list, index } = state.viewer;
  const next = index + dir;
  if (next < 0 || next >= list.length) return;
  state.viewer.index = next;
  renderViewer();
}

/* ============================================================
 *  回收站
 * ============================================================ */

async function loadTrash() {
  try {
    const data = await api('/api/trash');
    renderTrash(data.entries || []);
  } catch (err) {
    if (!(err.status === 401 && !state.authed)) toast(err.message || '读取回收站失败', 'error');
  }
}

function renderTrash(entries) {
  const list = $id('trash-list');
  list.replaceChildren();
  $id('trash-empty-state').classList.toggle('hidden', entries.length > 0);
  $id('trash-empty-btn').classList.toggle('hidden', entries.length === 0);
  entries.forEach((entry) => list.appendChild(buildTrashRow(entry)));
}

function buildTrashRow(entry) {
  const row = el('div', 'trash-row');
  const iconBox = el('div', 'trash-icon');
  iconBox.appendChild(iconSvg(entry.type === 'dir' ? 'folder' : 'file'));
  const main = el('div', 'trash-main');
  const name = el('div', 'trash-name', entry.name);
  name.title = entry.name;
  const meta = el('div', 'trash-meta', `原位置：${entry.original} · 删除于 ${formatShortTime(entry.deletedAt)}`);
  meta.title = meta.textContent;
  main.append(name, meta);

  const actions = el('div', 'trash-actions');
  const restore = el('button', 'btn ghost small');
  restore.type = 'button';
  restore.append(iconSvg('refresh'), el('span', '', '恢复'));
  restore.addEventListener('click', guard(async () => {
    const res = await api('/api/trash/restore', { method: 'POST', body: { ids: [entry.id] } });
    if (res.failed && res.failed.length) toast('恢复失败：' + res.failed[0].error, 'error');
    else toast('已恢复到原位置', 'success');
    await loadTrash();
    loadStats();
  }));
  const del = el('button', 'btn danger-ghost small');
  del.type = 'button';
  del.append(iconSvg('trash'), el('span', '', '彻底删除'));
  del.addEventListener('click', guard(async () => {
    const ok = await confirmDialog({
      title: '彻底删除',
      message: `确定彻底删除「${entry.name}」吗？\n此操作不可恢复。`,
      confirmText: '彻底删除',
      danger: true
    });
    if (!ok) return;
    await api('/api/trash/delete', { method: 'POST', body: { ids: [entry.id] } });
    toast('已彻底删除', 'success');
    await loadTrash();
    loadStats();
  }));
  actions.append(restore, del);
  row.append(iconBox, main, actions);
  return row;
}

/* ============================================================
 *  上传（分片 + 断点续传 + 失败重试）
 * ============================================================ */

const uploadUi = { queue: [], active: 0, max: 2, seq: 0, jobs: new Map(), refreshTimer: null, hideTimer: null };

function resumeRead(key) {
  try { return localStorage.getItem(key) || null; } catch { return null; }
}
function resumeWrite(key, id) {
  try { localStorage.setItem(key, id); } catch { /* 隐私模式 */ }
}
function resumeClear(key, id) {
  try { if (!id || localStorage.getItem(key) === id) localStorage.removeItem(key); } catch { /* ignore */ }
}

function cancelledUploadError() {
  const err = new Error('已取消');
  err.canceled = true;
  return err;
}

function uploadFiles(fileList, { folderUpload = false } = {}) {
  if (!state.authed) return;
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const dest = state.cwd;
  clearTimeout(uploadUi.hideTimer);
  for (const file of files) {
    let folder = '';
    if (folderUpload) {
      const relative = String(file.webkitRelativePath || file.name).replace(/\\/g, '/');
      const parts = relative.split('/').filter(Boolean);
      parts.pop();
      folder = parts.join('/');
    }
    const job = {
      id: ++uploadUi.seq,
      file,
      name: file.name,
      size: file.size,
      lastModified: file.lastModified || 0,
      dest,
      folder,
      status: 'queued',
      received: 0,
      uploadId: null,
      error: null,
      cancelRequested: false,
      resumeKey: JSON.stringify(['v1', dest, folder, file.name, file.size, file.lastModified || 0]),
      row: null
    };
    uploadUi.jobs.set(job.id, job);
    uploadUi.queue.push(job);
    ensureUploadRow(job);
  }
  $id('upload-panel').classList.remove('hidden');
  processUploadQueue();
}

function ensureUploadRow(job) {
  const list = $id('upload-list');
  const row = el('div', 'upload-item');
  row.dataset.job = String(job.id);
  const top = el('div', 'upload-item-top');
  const name = el('div', 'upload-item-name', job.folder ? `${job.folder}/${job.name}` : job.name);
  name.title = job.folder ? `${job.folder}/${job.name}` : job.name;
  const status = el('span', 'upload-item-status');
  const actions = el('span', 'upload-item-actions');
  top.append(name, status, actions);
  const bar = el('div', 'upload-bar');
  const fill = el('div', 'upload-fill');
  bar.appendChild(fill);
  const sub = el('div', 'upload-item-sub');
  row.append(top, bar, sub);
  list.appendChild(row);
  job.row = row;
  job.statusEl = status;
  job.actionsEl = actions;
  job.fillEl = fill;
  job.subEl = sub;
  updateUploadRow(job);
}

function updateUploadRow(job) {
  if (!job.row) return;
  const { row, statusEl, actionsEl, fillEl, subEl } = job;
  row.className = 'upload-item' + (job.status === 'failed' ? ' failed' : job.status === 'done' ? ' done' : '');
  const pct = job.size > 0 ? Math.min(100, Math.round((job.received / job.size) * 100)) : (job.status === 'done' ? 100 : 0);
  fillEl.style.width = pct + '%';
  if (job.status === 'queued') {
    statusEl.textContent = '等待中';
    subEl.textContent = `${formatBytes(job.size)} · 准备上传`;
  } else if (job.status === 'uploading') {
    statusEl.textContent = job.size > 0 ? `${pct}%` : '保存中';
    subEl.textContent = `${formatBytes(job.received)} / ${formatBytes(job.size)}`;
  } else if (job.status === 'canceling') {
    statusEl.textContent = '取消中…';
    subEl.textContent = '正在停止上传';
  } else if (job.status === 'done') {
    statusEl.textContent = '已完成';
    subEl.textContent = `${formatBytes(job.size)} · 已保存`;
  } else if (job.status === 'failed') {
    statusEl.textContent = '失败';
    subEl.textContent = job.error || '上传失败';
  } else if (job.status === 'canceled') {
    statusEl.textContent = '已取消';
    subEl.textContent = '未上传';
  }
  actionsEl.replaceChildren();
  const addAction = (label, cls, fn) => {
    const b = el('button', 'upload-remove' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.addEventListener('click', guard(fn));
    actionsEl.appendChild(b);
  };
  if (job.status === 'queued' || job.status === 'uploading' || job.status === 'canceling') {
    addAction('取消', '', async () => cancelUpload(job));
  } else if (job.status === 'failed') {
    addAction('重试', 'retry', async () => retryUpload(job));
    addAction('移除', '', async () => cancelUpload(job));
  }
}

function updateUploadSummary() {
  const jobs = [...uploadUi.jobs.values()];
  const pending = jobs.filter((j) => ['queued', 'uploading', 'canceling'].includes(j.status)).length;
  const failed = jobs.filter((j) => j.status === 'failed').length;
  $id('upload-count').textContent = pending ? `${pending} 个进行中` : failed ? `${failed} 个失败` : (jobs.length ? '全部完成' : '');
  if (!pending && !failed && jobs.length && jobs.every((j) => j.status === 'done')) {
    clearTimeout(uploadUi.hideTimer);
    uploadUi.hideTimer = setTimeout(() => {
      const current = [...uploadUi.jobs.values()];
      if (current.length && current.every((j) => j.status === 'done')) {
        $id('upload-panel').classList.add('hidden');
        current.forEach((j) => removeUploadRow(j));
      }
    }, 3000);
  }
}

function processUploadQueue() {
  while (uploadUi.active < uploadUi.max && uploadUi.queue.length) {
    const job = uploadUi.queue.shift();
    if (!job || job.status !== 'queued') continue;
    uploadUi.active += 1;
    runUpload(job).catch((err) => {
      if (job.cancelRequested || (err && err.canceled)) {
        job.status = 'canceled';
        job.error = null;
        updateUploadRow(job);
        setTimeout(() => removeUploadRow(job), 650);
      } else {
        job.status = 'failed';
        job.error = err && err.message ? err.message : '上传失败';
        updateUploadRow(job);
      }
    }).finally(() => {
      uploadUi.active -= 1;
      updateUploadSummary();
      processUploadQueue();
    });
  }
  updateUploadSummary();
}

async function runUpload(job) {
  job.status = 'uploading';
  job.error = null;
  job.cancelRequested = false;
  updateUploadRow(job);

  let resumeId = job.uploadId;
  if (!resumeId) {
    const otherUsing = [...uploadUi.jobs.values()].some((o) => o !== job && o.resumeKey === job.resumeKey && o.uploadId
      && (o.status === 'uploading' || o.status === 'canceling' || (o.status === 'queued' && o.received > 0)));
    if (!otherUsing) resumeId = resumeRead(job.resumeKey);
  }
  const start = await api('/api/upload/start', {
    method: 'POST',
    body: { name: job.name, size: job.size, dest: job.dest, folder: job.folder || '', resumeId: resumeId || undefined }
  });
  job.uploadId = start.uploadId;
  resumeWrite(job.resumeKey, job.uploadId);
  let received = Number(start.received) || 0;
  job.received = Math.min(received, job.size);
  updateUploadRow(job);

  while (received < job.size) {
    if (job.cancelRequested) throw cancelledUploadError();
    const before = received;
    const end = Math.min(received + CHUNK_SIZE, job.size);
    const resp = await fetch('/api/upload/chunk', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Upload-Id': job.uploadId,
        'X-Upload-Offset': String(received)
      },
      body: job.file.slice(received, end)
    });
    let data = null;
    try { data = await resp.json(); } catch { data = null; }
    if (resp.status === 401 && state.authed) showAuth('login', '登录已过期，请重新输入密码');
    if (!resp.ok) {
      const err = new Error(data && data.error ? data.error : `分片上传失败（${resp.status}）`);
      err.status = resp.status;
      throw err;
    }
    if (!data || typeof data.received !== 'number' || data.received <= before) throw new Error('上传进度异常，请重试');
    received = data.received;
    job.received = Math.min(received, job.size);
    updateUploadRow(job);
  }
  if (job.cancelRequested) throw cancelledUploadError();
  const finished = await api('/api/upload/finish', { method: 'POST', body: { uploadId: job.uploadId } });
  job.status = 'done';
  job.received = job.size;
  job.finalName = finished.name;
  resumeClear(job.resumeKey, job.uploadId);
  updateUploadRow(job);
  scheduleFilesRefresh();
}

function retryUpload(job) {
  if (job.status !== 'failed') return;
  job.cancelRequested = false;
  job.error = null;
  job.status = 'queued';
  updateUploadRow(job);
  uploadUi.queue.push(job);
  processUploadQueue();
}

async function cancelUpload(job) {
  if (job.status === 'done' || job.status === 'canceled') return;
  job.cancelRequested = true;
  const qi = uploadUi.queue.indexOf(job);
  if (qi >= 0) uploadUi.queue.splice(qi, 1);
  const wasUploading = job.status === 'uploading';
  if (!wasUploading && job.status !== 'canceling') {
    job.status = 'canceled';
    updateUploadRow(job);
  }
  if (job.uploadId) {
    const id = job.uploadId;
    try { await api('/api/upload/abort', { method: 'POST', body: { uploadId: id } }); } catch { /* 失败时稍后仍可重试 */ }
    resumeClear(job.resumeKey, id);
    if (!wasUploading) job.uploadId = null;
  }
  updateUploadSummary();
  if (!wasUploading) setTimeout(() => removeUploadRow(job), 500);
}

function removeUploadRow(job) {
  if (job.row) job.row.remove();
  uploadUi.jobs.delete(job.id);
  updateUploadSummary();
}

function scheduleFilesRefresh() {
  if (!state.authed) return;
  clearTimeout(uploadUi.refreshTimer);
  uploadUi.refreshTimer = setTimeout(() => {
    if (state.authed && state.tab === 'files') loadFiles();
    loadStats();
  }, 450);
}

/* ============================================================
 *  拖拽上传
 * ============================================================ */

let dragDepth = 0;

function hasFileDrag(ev) {
  return !!(ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files'));
}

function hideDropOverlay() {
  dragDepth = 0;
  $id('drop-overlay').classList.add('hidden');
}

/* ============================================================
 *  事件绑定与启动
 * ============================================================ */

function bindEvents() {
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.authed) return;
      switchTab(btn.dataset.tab);
    });
  });

  $id('auth-password').addEventListener('input', () => $id('auth-err').classList.add('hidden'));
  $id('auth-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (state.needsSetup) return;
    const err = $id('auth-err');
    err.classList.add('hidden');
    const input = $id('auth-password');
    const pwd = input.value;
    if (!pwd) {
      err.textContent = '请输入访问密码';
      err.classList.remove('hidden');
      input.focus();
      return;
    }
    const submit = $id('auth-submit');
    submit.disabled = true;
    $id('auth-submit-label').textContent = '正在进入…';
    try {
      await login(pwd);
    } catch (e) {
      err.textContent = e.message || '登录失败';
      err.classList.remove('hidden');
      input.select();
      input.focus();
    } finally {
      submit.disabled = false;
      $id('auth-submit-label').textContent = '进入网盘';
    }
  });

  ['change-pwd-btn', 'mobile-change-pwd'].forEach((id) => $id(id).addEventListener('click', openChangePasswordDialog));
  ['logout-btn', 'mobile-logout'].forEach((id) => {
    $id(id).addEventListener('click', guard(logout));
  });

  $id('btn-upload').addEventListener('click', () => $id('file-input').click());
  $id('empty-upload').addEventListener('click', () => $id('file-input').click());
  $id('file-input').addEventListener('change', (ev) => {
    uploadFiles(ev.target.files);
    ev.target.value = '';
  });
  $id('btn-folder-upload').addEventListener('click', () => $id('folder-input').click());
  $id('folder-input').addEventListener('change', (ev) => {
    uploadFiles(ev.target.files, { folderUpload: true });
    ev.target.value = '';
  });
  if (!('webkitdirectory' in $id('folder-input'))) $id('btn-folder-upload').classList.add('hidden');

  $id('btn-newfolder').addEventListener('click', guard(openNewFolderDialog));
  $id('empty-folder').addEventListener('click', guard(openNewFolderDialog));
  $id('btn-refresh').addEventListener('click', async () => {
    const btn = $id('btn-refresh');
    btn.classList.add('btn-refreshing');
    try { await loadFiles(); } finally { btn.classList.remove('btn-refreshing'); }
  });
  $id('btn-select').addEventListener('click', toggleSelectMode);
  $id('batch-cancel').addEventListener('click', exitSelectMode);
  $id('batch-move').addEventListener('click', guard(async () => {
    if (!state.selection.size) return;
    await doMove([...state.selection].map((n) => joinPath(state.cwd, n)));
  }));
  $id('batch-delete').addEventListener('click', guard(async () => {
    if (!state.selection.size) return;
    await doDelete([...state.selection].map((n) => joinPath(state.cwd, n)));
  }));
  $id('shares-go-files').addEventListener('click', () => switchTab('files'));

  // 拖拽上传
  const filesView = $id('files-view');
  filesView.addEventListener('dragenter', (ev) => {
    if (!state.authed || state.tab !== 'files' || !hasFileDrag(ev)) return;
    ev.preventDefault();
    dragDepth += 1;
    $id('drop-overlay').classList.remove('hidden');
  });
  filesView.addEventListener('dragover', (ev) => {
    if (!state.authed || state.tab !== 'files' || !hasFileDrag(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
  });
  filesView.addEventListener('dragleave', (ev) => {
    if (!hasFileDrag(ev)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) $id('drop-overlay').classList.add('hidden');
  });
  filesView.addEventListener('drop', (ev) => {
    if (!state.authed || state.tab !== 'files' || !hasFileDrag(ev)) return;
    ev.preventDefault();
    hideDropOverlay();
    const files = ev.dataTransfer.files;
    if (files && files.length) uploadFiles(files);
    else toast('拖拽文件夹暂不支持，请使用「上传文件夹」按钮', 'error');
  });
  window.addEventListener('dragover', (ev) => {
    if (state.authed && state.tab === 'files' && hasFileDrag(ev)) ev.preventDefault();
  });
  window.addEventListener('drop', (ev) => {
    if (hasFileDrag(ev)) ev.preventDefault();
  });

  // 查看器
  $id('viewer-close').addEventListener('click', closeViewer);
  $id('viewer-prev').addEventListener('click', () => viewerNav(-1));
  $id('viewer-next').addEventListener('click', () => viewerNav(1));
  $id('viewer-download').addEventListener('click', () => {
    const it = currentViewerItem();
    if (it) downloadPath(it.path);
  });
  $id('viewer-share').addEventListener('click', () => {
    const it = currentViewerItem();
    if (it) openCreateShare(it.path, it.name);
  });

  let touchX = null;
  let touchY = null;
  const stage = $id('viewer-stage');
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

  // 时间线重新扫描
  TIMELINE_TABS.forEach((view) => {
    $id(view + '-rescan').addEventListener('click', guard(async () => {
      setTimelineStatus(view, '正在重新扫描…', true);
      await api('/api/timeline/rescan', { method: 'POST' });
      if (state.tab === view) loadTimeline();
    }));
  });

  // 回收站清空
  $id('trash-empty-btn').addEventListener('click', guard(async () => {
    const ok = await confirmDialog({
      title: '清空回收站',
      message: '确定彻底删除回收站里的全部内容吗？\n此操作不可恢复。',
      confirmText: '全部彻底删除',
      danger: true
    });
    if (!ok) return;
    await api('/api/trash/empty', { method: 'POST' });
    toast('回收站已清空', 'success');
    await loadTrash();
    loadStats();
  }));

  $id('upload-close').addEventListener('click', () => $id('upload-panel').classList.add('hidden'));

  document.addEventListener('pointerdown', (ev) => {
    if (popMenuEl && !popMenuEl.contains(ev.target) && !ev.target.closest('.file-menu-btn')) closePopMenu();
  });
  $id('main-content').addEventListener('scroll', closePopMenu, { passive: true });
  let scrubRaf = 0;
  $id('main-content').addEventListener('scroll', () => {
    if (!isTimelineTab(state.tab)) return;
    if (scrubRaf) return;
    scrubRaf = requestAnimationFrame(() => {
      scrubRaf = 0;
      if (isTimelineTab(state.tab)) syncScrubberFromScroll(state.tab);
    });
  }, { passive: true });
  window.addEventListener('resize', () => {
    closePopMenu();
    for (const view of TIMELINE_TABS) {
      const data = state.scrubbers[view];
      if (!data) continue;
      setScrubberPosition(view, data.fraction, data.target);
      if (state.tab === view) syncScrubberFromScroll(view);
    }
  });
  window.addEventListener('blur', closePopMenu);

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (activeModalClose) { activeModalClose(); return; }
      if (popMenuEl) { closePopMenu(); return; }
      if (!$id('viewer').classList.contains('hidden')) { closeViewer(); return; }
      if (state.authed && state.tab === 'files' && state.selectMode) { exitSelectMode(); return; }
    }
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
      if (activeModalClose || $id('viewer').classList.contains('hidden')) return;
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'VIDEO' || tag === 'AUDIO') return;
      ev.preventDefault();
      viewerNav(ev.key === 'ArrowLeft' ? -1 : 1);
    }
  });
}

async function init() {
  bindEvents();
  try {
    const s = await api('/api/auth/status', { skipAuthRedirect: true });
    if (s.authed) showMain();
    else if (s.needsSetup) showAuth('needs-setup');
    else showAuth('login');
  } catch (err) {
    showAuth('login', '无法连接服务器，请稍后刷新页面重试');
  }
}

init();
