'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const { createApp } = require('../server');
const { hashPassword } = require('../lib/auth');

const PASSWORD = 'test-password-12345';

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

class Client {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  async req(url, { method = 'GET', body, raw = false, headers = {} } = {}) {
    const h = { ...headers };
    const ck = this.cookieHeader();
    if (ck) h.Cookie = ck;
    let payload;
    if (raw) payload = body;
    else if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.base + url, { method, headers: h, body: payload, redirect: 'manual' });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const [pair, ...attrs] = sc.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const maxAge = attrs.map((a) => a.trim().toLowerCase()).find((a) => a.startsWith('max-age='));
      if (maxAge && Number(maxAge.split('=')[1]) <= 0) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return { res, setCookies };
  }

  async json(url, opts) {
    const { res, setCookies } = await this.req(url, opts);
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
    return { status: res.status, data, headers: res.headers, setCookies };
  }
}

async function makeEnv() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'yunyu-test-'));
  const configPath = path.join(root, 'config.json');
  const storageRoot = path.join(root, 'storage');
  const dataDir = path.join(root, 'data');
  await fsp.writeFile(configPath, JSON.stringify({
    host: '127.0.0.1', port: 0, storageRoot, dataDir,
    tokenDays: 1, shareTokenDays: 1, reservedSpaceMB: 0
  }));
  const ctx = await createApp({ configPath });
  const salt = '00112233445566778899aabbccddeeff';
  ctx.store.setUser({ salt, hash: hashPassword(PASSWORD, salt), algo: 'scrypt', updatedAt: Date.now() });
  await ctx.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${ctx.server.address().port}`;
  const env = {
    root, configPath, storageRoot, dataDir, ctx, base,
    async close() {
      await env.ctx.close();
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }
  };
  return env;
}

async function login(env) {
  const c = new Client(env.base);
  const r = await c.json('/api/auth/login', { method: 'POST', body: { password: PASSWORD } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return c;
}

async function upload(client, { name, data, dest = '/', folder = '', resumeId, chunk = 4, takenAt }) {
  const bin = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  const startBody = { name, size: bin.length, dest, folder, resumeId };
  if (takenAt != null) startBody.takenAt = takenAt;
  const start = await client.json('/api/upload/start', {
    method: 'POST', body: startBody
  });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const id = start.data.uploadId;
  let received = start.data.received;
  while (received < bin.length) {
    const end = Math.min(received + chunk, bin.length);
    const { res } = await client.req('/api/upload/chunk', {
      method: 'POST', raw: true, body: bin.subarray(received, end),
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Upload-Id': id,
        'X-Upload-Offset': String(received)
      }
    });
    const dataOut = await res.json();
    assert.equal(res.status, 200, JSON.stringify(dataOut));
    received = dataOut.received;
  }
  const fin = await client.json('/api/upload/finish', { method: 'POST', body: { uploadId: id } });
  assert.equal(fin.status, 200, JSON.stringify(fin.data));
  return { ...fin.data, uploadId: id, start: start.data };
}

async function waitForTimeline(client, predicate, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const r = await client.json('/api/timeline');
    last = r.data;
    if (r.status === 200 && !r.data.indexing && !r.data.pending && predicate(r.data.items)) return r.data;
    await sleep(120);
  }
  throw new Error('timeline wait timeout: ' + JSON.stringify(last));
}

test('认证、限速与安全响应头', async (t) => {
  const env = await makeEnv();
  try {
    const c = new Client(env.base);
    let r = await c.json('/api/auth/status');
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { authed: false, needsSetup: false });

    r = await c.json('/api/browse');
    assert.equal(r.status, 401);

    r = await c.json('/api/auth/login', { method: 'POST', body: { password: 'wrong-password' } });
    assert.equal(r.status, 401);
    assert.match(r.data.error, /密码错误/);

    r = await c.json('/api/auth/login', { method: 'POST', body: { password: PASSWORD } });
    assert.equal(r.status, 200);
    assert.ok(c.cookies.get('nd_session'));
    const cookieHeader = r.setCookies.join('; ');
    assert.match(cookieHeader, /HttpOnly/i);
    assert.match(cookieHeader, /SameSite=Lax/i);

    r = await c.json('/api/auth/status');
    assert.equal(r.data.authed, true);

    const health = await fetch(env.base + '/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-powered-by'), null);
    assert.match(health.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');

    // 跨站写请求被拒绝
    const cross = await c.json('/api/mkdir', {
      method: 'POST', body: { path: '/', name: 'cross' }, headers: { Origin: 'http://evil.example' }
    });
    assert.equal(cross.status, 403);

    r = await c.json('/api/auth/logout', { method: 'POST' });
    assert.equal(r.status, 200);
    r = await c.json('/api/browse');
    assert.equal(r.status, 401);

    // 连续失败锁定，但使用独立客户端/独立 key 无法模拟多 IP；
    // 这里只验证限速达到阈值后的 429。
    const locked = new Client(env.base);
    for (let i = 0; i < 5; i++) await locked.json('/api/auth/login', { method: 'POST', body: { password: 'bad-' + i } });
    r = await locked.json('/api/auth/login', { method: 'POST', body: { password: PASSWORD } });
    assert.equal(r.status, 429);
    assert.ok(r.headers.get('retry-after'));
  } finally {
    await env.close();
  }
});

test('文件管理完整流程：上传、重名、目录、Range、缩略图、时间线、回收站与分享', async (t) => {
  const env = await makeEnv();
  try {
    const c = await login(env);
    const anon = new Client(env.base);

    await t.test('目录创建与非法路径校验', async () => {
      let r = await c.json('/api/mkdir', { method: 'POST', body: { path: '/', name: '相册' } });
      assert.equal(r.status, 200);
      r = await c.json('/api/mkdir', { method: 'POST', body: { path: '/', name: '相册' } });
      assert.equal(r.status, 409);
      for (const bad of ['.hidden', '../escape', 'a/b', '', ' bad']) {
        r = await c.json('/api/mkdir', { method: 'POST', body: { path: '/', name: bad } });
        assert.equal(r.status, 400, bad);
      }
      r = await c.json('/api/browse?path=' + encodeURIComponent('/../..'));
      assert.equal(r.status, 403);
      r = await c.json('/api/browse?path=' + encodeURIComponent('/.trash'));
      assert.equal(r.status, 403);
      r = await c.json('/api/browse');
      assert.equal(r.status, 200);
      assert.equal(r.data.current, '/');
      assert.ok(r.data.entries.some((e) => e.name === '相册' && e.type === 'dir'));
      assert.ok(!r.data.entries.some((e) => e.name.startsWith('.')));
    });

    await t.test('分片上传、重名自动改名、空文件与断点续传', async () => {
      let up = await upload(c, { name: 'hello.txt', data: 'hello world', chunk: 3 });
      assert.equal(up.name, 'hello.txt');
      assert.equal(up.path, '/hello.txt');
      let dl = await c.req('/api/download?path=' + encodeURIComponent('/hello.txt') + '&dl=1');
      assert.equal(dl.res.status, 200);
      assert.equal(await dl.res.text(), 'hello world');
      assert.match(dl.res.headers.get('content-disposition'), /^attachment;/);
      assert.equal(dl.res.headers.get('content-length'), '11');

      up = await upload(c, { name: 'hello.txt', data: 'second copy' });
      assert.equal(up.name, 'hello (1).txt');

      up = await upload(c, { name: 'empty.bin', data: '' });
      assert.equal(up.name, 'empty.bin');
      const empty = await c.req('/api/download?path=' + encodeURIComponent('/empty.bin'));
      assert.equal(empty.res.status, 200);
      assert.equal((await empty.res.arrayBuffer()).byteLength, 0);

      // 断点续传：上传前 4 个字节，再以 resumeId 恢复
      const binary = Buffer.from('0123456789abcdef');
      let r = await c.json('/api/upload/start', { method: 'POST', body: { name: 'resume.bin', size: binary.length, dest: '/' } });
      assert.equal(r.status, 200);
      const id = r.data.uploadId;
      let chunk = await c.req('/api/upload/chunk', {
        method: 'POST', raw: true, body: binary.subarray(0, 4),
        headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Id': id, 'X-Upload-Offset': '0' }
      });
      assert.equal((await chunk.res.json()).received, 4);

      // 重复发送同一偏移是幂等的（不会重复追加）
      chunk = await c.req('/api/upload/chunk', {
        method: 'POST', raw: true, body: binary.subarray(0, 4),
        headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Id': id, 'X-Upload-Offset': '0' }
      });
      assert.equal((await chunk.res.json()).received, 4);

      // 跳跃偏移被拒绝，并返回服务器当前进度
      chunk = await c.req('/api/upload/chunk', {
        method: 'POST', raw: true, body: binary.subarray(8, 12),
        headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Id': id, 'X-Upload-Offset': '8' }
      });
      assert.equal(chunk.res.status, 409);
      assert.equal((await chunk.res.json()).received, 4);

      r = await c.json('/api/upload/finish', { method: 'POST', body: { uploadId: id } });
      assert.equal(r.status, 409);
      assert.equal(r.data.received, 4);

      r = await c.json('/api/upload/start', {
        method: 'POST', body: { name: 'resume.bin', size: binary.length, dest: '/', resumeId: id }
      });
      assert.equal(r.data.resumed, true);
      assert.equal(r.data.received, 4);
      const id2 = r.data.uploadId;
      chunk = await c.req('/api/upload/chunk', {
        method: 'POST', raw: true, body: binary.subarray(4),
        headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Id': id2, 'X-Upload-Offset': '4' }
      });
      assert.equal((await chunk.res.json()).received, binary.length);
      r = await c.json('/api/upload/finish', { method: 'POST', body: { uploadId: id } });
      assert.equal(r.status, 200);
      dl = await c.req('/api/download?path=' + encodeURIComponent('/resume.bin'));
      assert.equal(Buffer.from(await dl.res.arrayBuffer()).toString(), '0123456789abcdef');

      // 超过声明大小 / 非法文件名
      r = await c.json('/api/upload/start', { method: 'POST', body: { name: '.evil', size: 3, dest: '/' } });
      assert.equal(r.status, 400);
      r = await c.json('/api/upload/start', { method: 'POST', body: { name: 'x.bin', size: -1, dest: '/' } });
      assert.equal(r.status, 400);
    });

    await t.test('文件夹上传、Range 与缓存验证', async () => {
      const up = await upload(c, { name: 'nested.txt', data: 'nested content', dest: '/相册', folder: '2026/旅行' });
      assert.equal(up.path, '/相册/2026/旅行/nested.txt');
      let r = await c.json('/api/browse?path=' + encodeURIComponent('/相册/2026/旅行'));
      assert.equal(r.status, 200);
      assert.ok(r.data.entries.some((e) => e.name === 'nested.txt'));

      // 0 字节文件上传完成前不应该响应 invalid
      r = await upload(c, { name: 'range.bin', data: '0123456789', chunk: 10 });
      let resp = await c.req('/api/download?path=' + encodeURIComponent('/range.bin'), { headers: { Range: 'bytes=2-5' } });
      assert.equal(resp.res.status, 206);
      assert.equal(resp.res.headers.get('content-range'), 'bytes 2-5/10');
      assert.equal(resp.res.headers.get('content-length'), '4');
      assert.equal(await resp.res.text(), '2345');

      resp = await c.req('/api/download?path=' + encodeURIComponent('/range.bin'), { headers: { Range: 'bytes=-3' } });
      assert.equal(resp.res.status, 206);
      assert.equal(await resp.res.text(), '789');

      resp = await c.req('/api/download?path=' + encodeURIComponent('/range.bin'), { headers: { Range: 'bytes=7-' } });
      assert.equal(resp.res.status, 206);
      assert.equal(await resp.res.text(), '789');

      resp = await c.req('/api/download?path=' + encodeURIComponent('/range.bin'), { headers: { Range: 'bytes=99-' } });
      assert.equal(resp.res.status, 416);
      assert.equal(resp.res.headers.get('content-range'), 'bytes */10');
      await resp.res.arrayBuffer();

      resp = await c.req('/api/download?path=' + encodeURIComponent('/range.bin'));
      const etag = resp.res.headers.get('etag');
      assert.ok(etag);
      await resp.res.arrayBuffer();
      resp = await c.req('/api/download?path=' + encodeURIComponent('/range.bin'), { headers: { 'If-None-Match': etag } });
      assert.equal(resp.res.status, 304);
      await resp.res.arrayBuffer();
    });

    await t.test('图片缩略图与危险类型不作为网页直接打开', async () => {
      const png = await sharp({ create: { width: 80, height: 60, channels: 3, background: { r: 190, g: 120, b: 80 } } }).png().toBuffer();
      await upload(c, { name: 'photo.png', data: png });
      let resp = await c.req('/api/thumb?path=' + encodeURIComponent('/photo.png') + '&w=120&h=120');
      assert.equal(resp.res.status, 200);
      assert.equal(resp.res.headers.get('content-type'), 'image/jpeg');
      const thumbBuf = Buffer.from(await resp.res.arrayBuffer());
      const meta = await sharp(thumbBuf).metadata();
      assert.equal(meta.format, 'jpeg');
      assert.ok(meta.width <= 120 && meta.height <= 120);

      resp = await c.req('/api/download?path=' + encodeURIComponent('/photo.png'));
      assert.equal(resp.res.status, 200);
      assert.match(resp.res.headers.get('content-disposition'), /^inline;/);
      await resp.res.arrayBuffer();

      for (const [name, type] of [['evil.html', 'text/html'], ['evil.svg', 'image/svg+xml']]) {
        await upload(c, { name, data: name.endsWith('.svg') ? '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' : '<script>alert(1)</script>' });
        resp = await c.req('/api/download?path=' + encodeURIComponent('/' + name));
        assert.equal(resp.res.status, 200);
        assert.equal(resp.res.headers.get('content-type'), type);
        assert.match(resp.res.headers.get('content-disposition'), /^attachment;/);
        assert.match(resp.res.headers.get('content-security-policy'), /sandbox/);
        await resp.res.arrayBuffer();
      }

      resp = await c.req('/api/thumb?path=' + encodeURIComponent('/evil.html'));
      assert.equal(resp.res.status, 404);
      await resp.res.arrayBuffer();
    });

    await t.test('时间线索引包含图片与视频并完成排序', async () => {
      await upload(c, { name: 'clip.mp4', data: Buffer.from('not a real video but enough for timeline indexing') });
      const exifJpg = await sharp({ create: { width: 24, height: 24, channels: 3, background: { r: 120, g: 160, b: 140 } } })
        .jpeg()
        .withExif({ IFD0: { Make: 'YunyuTest' }, IFD2: { DateTimeOriginal: '2021:08:09 10:11:12' } })
        .toBuffer();
      await upload(c, { name: 'exif.jpg', data: exifJpg });
      let r = await c.json('/api/timeline/rescan', { method: 'POST' });
      assert.equal(r.status, 200);
      const data = await waitForTimeline(c, (items) => items.some((i) => i.p === '/photo.png') && items.some((i) => i.p === '/clip.mp4') && items.some((i) => i.p === '/exif.jpg'));
      const photo = data.items.find((i) => i.p === '/photo.png');
      const clip = data.items.find((i) => i.p === '/clip.mp4');
      const exifItem = data.items.find((i) => i.p === '/exif.jpg');
      assert.equal(photo.t, 'image');
      assert.equal(clip.t, 'video');
      assert.equal(exifItem.t, 'image');
      const exifDate = new Date(exifItem.d);
      assert.equal(exifDate.getFullYear(), 2021);
      assert.equal(exifDate.getMonth(), 7);
      assert.equal(exifDate.getDate(), 9);
      for (let i = 1; i < data.items.length; i++) assert.ok(data.items[i - 1].d >= data.items[i].d);
      r = await c.json('/api/stats');
      assert.equal(r.status, 200);
      assert.ok(r.data.used > 0);
      assert.equal(typeof r.data.ffmpeg, 'boolean');
    });

    await t.test('重命名、移动冲突预检、删除、恢复与彻底删除', async () => {
      let r = await c.json('/api/mkdir', { method: 'POST', body: { path: '/', name: 'docs' } });
      assert.equal(r.status, 200);
      r = await c.json('/api/mkdir', { method: 'POST', body: { path: '/', name: 'dest' } });
      assert.equal(r.status, 200);
      await upload(c, { name: 'a.txt', data: 'alpha', dest: '/docs' });
      const upShare = await upload(c, { name: 'secret.txt', data: 'top secret', dest: '/' });

      r = await c.json('/api/shares', { method: 'POST', body: { path: '/docs', expiresInDays: 7 } });
      assert.equal(r.status, 200);
      const folderShare = r.data.share;
      assert.equal(folderShare.type, 'folder');
      assert.equal(folderShare.hasPassword, false);
      let pub = await anon.json('/api/public/shares/' + folderShare.id);
      assert.equal(pub.status, 200);
      assert.equal(pub.data.unlocked, true);
      pub = await anon.json('/api/public/shares/' + folderShare.id + '/browse?path=/');
      assert.equal(pub.status, 200);
      assert.ok(pub.data.entries.some((e) => e.name === 'a.txt'));

      // 重命名后分享仍有效，并跟随路径更新
      r = await c.json('/api/rename', { method: 'POST', body: { path: '/docs', newName: 'archive' } });
      assert.equal(r.status, 200);
      pub = await anon.json('/api/public/shares/' + folderShare.id);
      assert.equal(pub.status, 200);
      assert.equal(pub.data.name, 'archive');
      const ownerShares = await c.json('/api/shares');
      assert.equal(ownerShares.data.shares.find((x) => x.id === folderShare.id).name, 'archive');
      pub = await anon.json('/api/public/shares/' + folderShare.id + '/browse?path=' + encodeURIComponent('/../secret.txt'));
      assert.equal(pub.status, 403);

      // 移动多个项目时，如果有一个冲突，应全部保持原位
      await upload(c, { name: 'm1.txt', data: 'm1' });
      await upload(c, { name: 'm2.txt', data: 'm2' });
      await upload(c, { name: 'm2.txt', data: 'existing', dest: '/dest' });
      r = await c.json('/api/move', { method: 'POST', body: { paths: ['/m1.txt', '/m2.txt'], dest: '/dest' } });
      assert.equal(r.status, 409);
      let browse = await c.json('/api/browse?path=/');
      assert.ok(browse.data.entries.some((e) => e.name === 'm1.txt'));
      browse = await c.json('/api/browse?path=/dest');
      assert.ok(!browse.data.entries.some((e) => e.name === 'm1.txt'));

      r = await c.json('/api/move', { method: 'POST', body: { paths: ['/m1.txt'], dest: '/dest' } });
      assert.equal(r.status, 200);
      browse = await c.json('/api/browse?path=/dest');
      assert.ok(browse.data.entries.some((e) => e.name === 'm1.txt'));

      // 删除含分享的文件夹 -> 分享随之撤回，回收站可恢复
      r = await c.json('/api/delete', { method: 'POST', body: { paths: ['/archive'] } });
      assert.equal(r.status, 200);
      assert.deepEqual(r.data.deleted, ['/archive']);
      pub = await anon.json('/api/public/shares/' + folderShare.id);
      assert.equal(pub.status, 404);

      let trash = await c.json('/api/trash');
      assert.equal(trash.status, 200);
      const archive = trash.data.entries.find((e) => e.name === 'archive');
      assert.ok(archive);
      assert.equal(archive.original, '/archive');

      // 回收站/隐藏目录不能通过普通文件接口访问
      r = await c.json('/api/download?path=' + encodeURIComponent('/.trash/' + archive.id));
      assert.equal(r.status, 403);

      r = await c.json('/api/trash/restore', { method: 'POST', body: { ids: [archive.id] } });
      assert.equal(r.status, 200);
      assert.equal(r.data.restored.length, 1);
      browse = await c.json('/api/browse?path=/');
      assert.ok(browse.data.entries.some((e) => e.name === 'archive'));

      // 再删除并彻底删除
      r = await c.json('/api/delete', { method: 'POST', body: { paths: ['/archive'] } });
      assert.equal(r.status, 200);
      trash = await c.json('/api/trash');
      const archive2 = trash.data.entries.find((e) => e.name === 'archive');
      r = await c.json('/api/trash/delete', { method: 'POST', body: { ids: [archive2.id] } });
      assert.equal(r.status, 200);
      trash = await c.json('/api/trash');
      assert.ok(!trash.data.entries.some((e) => e.name === 'archive'));

      // 单文件分享：需要密码、错误密码、解锁、过期与撤回
      const pwdShare = await c.json('/api/shares', {
        method: 'POST', body: { path: upShare.path, expiresInDays: 1, password: 'share-secret' }
      });
      assert.equal(pwdShare.status, 200);
      const s = pwdShare.data.share;
      assert.equal(s.hasPassword, true);
      pub = await anon.json('/api/public/shares/' + s.id);
      assert.equal(pub.status, 200);
      assert.equal(pub.data.unlocked, false);
      pub = await anon.json('/api/public/shares/' + s.id + '/browse');
      assert.equal(pub.status, 401);
      assert.equal(pub.data.passwordRequired, true);
      pub = await anon.json('/api/public/shares/' + s.id + '/unlock', { method: 'POST', body: { password: 'wrong' } });
      assert.equal(pub.status, 401);
      pub = await anon.json('/api/public/shares/' + s.id + '/unlock', { method: 'POST', body: { password: 'share-secret' } });
      assert.equal(pub.status, 200);
      pub = await anon.json('/api/public/shares/' + s.id + '/browse');
      assert.equal(pub.status, 200);
      assert.equal(pub.data.entries[0].name, 'secret.txt');
      const pubDl = await anon.req('/api/public/shares/' + s.id + '/download?dl=1');
      assert.equal(pubDl.res.status, 200);
      assert.equal(await pubDl.res.text(), 'top secret');

      // 直接修改元数据模拟过期
      const sharesNow = env.ctx.store.getShares();
      sharesNow[s.id].expiresAt = Date.now() - 1000;
      env.ctx.store.setShares(sharesNow);
      pub = await anon.json('/api/public/shares/' + s.id);
      assert.equal(pub.status, 410);

      r = await c.json('/api/shares');
      assert.equal(r.status, 200);
      assert.ok(r.data.shares.every((x) => !('password' in x) && !('authSalt' in x)));
      const toRevoke = r.data.shares.find((x) => x.id === s.id);
      assert.ok(toRevoke.expired);
      r = await c.json('/api/shares/' + s.id, { method: 'DELETE' });
      assert.equal(r.status, 200);
      pub = await anon.json('/api/public/shares/' + s.id);
      assert.equal(pub.status, 404);
    });

    await t.test('修改密码会吊销其他会话，清空回收站', async () => {
      const other = await login(env);
      let r = await c.json('/api/auth/change-password', { method: 'POST', body: { oldPassword: PASSWORD, newPassword: 'new-test-password-67890' } });
      assert.equal(r.status, 200);
      // 当前客户端拿到了新的会话 Cookie
      r = await c.json('/api/browse');
      assert.equal(r.status, 200);
      r = await other.json('/api/browse');
      assert.equal(r.status, 401);
      r = await other.json('/api/auth/login', { method: 'POST', body: { password: PASSWORD } });
      assert.equal(r.status, 401);
      r = await other.json('/api/auth/login', { method: 'POST', body: { password: 'new-test-password-67890' } });
      assert.equal(r.status, 200);

      // 移动后剩下的条目清理
      await upload(c, { name: 'to-trash.txt', data: 'bye' });
      r = await c.json('/api/delete', { method: 'POST', body: { paths: ['/to-trash.txt'] } });
      assert.equal(r.status, 200);
      r = await c.json('/api/trash/empty', { method: 'POST' });
      assert.equal(r.status, 200);
      r = await c.json('/api/trash');
      assert.deepEqual(r.data.entries, []);
    });
  } finally {
    await env.close();
  }
});

test('安卓备份 API：会话续期、SHA-256 去重、路径同步与校验失败', async () => {
  const env = await makeEnv();
  try {
    const c = await login(env);
    const oldToken = c.cookies.get('nd_session');

    // 刷新会话：下发新令牌，旧令牌立即失效
    let r = await c.json('/api/auth/refresh', { method: 'POST' });
    assert.equal(r.status, 200);
    const newToken = c.cookies.get('nd_session');
    assert.ok(newToken && newToken !== oldToken);
    const oldClient = new Client(env.base);
    oldClient.cookies.set('nd_session', oldToken);
    r = await oldClient.json('/api/browse');
    assert.equal(r.status, 401);
    r = await oldClient.json('/api/auth/refresh', { method: 'POST' });
    assert.equal(r.status, 401);
    r = await c.json('/healthz');
    assert.equal(r.status, 200);
    assert.equal(r.data.backup, true);
    assert.match(r.data.version, /^1\.5\./);

    const content = Buffer.from('android-backup-content-0123456789');
    const sha = crypto.createHash('sha256').update(content).digest('hex');

    r = await c.json('/api/backup/check', { method: 'POST', body: { hashes: [] } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.known, {});
    r = await c.json('/api/backup/check', { method: 'POST', body: { hashes: [sha, 'not-a-hash'] } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.known, {});

    async function uploadSha(name, folder, buffer, { sha256, chunk = 7 } = {}) {
      const start = await c.json('/api/upload/start', {
        method: 'POST', body: { name, size: buffer.length, dest: '/', folder, sha256 }
      });
      if (start.status !== 200) return { start };
      if (start.data.duplicate) return { start };
      const id = start.data.uploadId;
      let offset = 0;
      while (offset < buffer.length) {
        const end = Math.min(offset + chunk, buffer.length);
        const ch = await c.json('/api/upload/chunk', {
          method: 'POST', raw: true, body: buffer.subarray(offset, end),
          headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Id': id, 'X-Upload-Offset': String(offset) }
        });
        assert.equal(ch.status, 200, JSON.stringify(ch.data));
        offset = ch.data.received;
      }
      const fin = await c.json('/api/upload/finish', { method: 'POST', body: { uploadId: id } });
      return { start, fin };
    }

    let res = await uploadSha('IMG_0001.jpg', '手机备份/2026-12-20', content, { sha256: sha });
    assert.equal(res.start.data.duplicate, undefined);
    assert.equal(res.fin.status, 200);
    assert.equal(res.fin.data.duplicate, false);
    assert.equal(res.fin.data.path, '/手机备份/2026-12-20/IMG_0001.jpg');
    assert.equal(res.fin.data.sha256, sha);

    r = await c.json('/api/backup/check', { method: 'POST', body: { hashes: [sha] } });
    assert.equal(r.status, 200);
    assert.equal(r.data.known[sha].path, '/手机备份/2026-12-20/IMG_0001.jpg');
    assert.equal(r.data.known[sha].size, content.length);

    // 相同内容即使换了日期文件夹和文件名，start 直接返回已存在记录，不产生第二份文件
    r = await c.json('/api/upload/start', {
      method: 'POST', body: { name: 'another-name.jpg', size: content.length, dest: '/', folder: '手机备份/2026-12-21', sha256: sha }
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.duplicate, true);
    assert.equal(r.data.path, '/手机备份/2026-12-20/IMG_0001.jpg');
    assert.equal(r.data.uploadId, undefined);
    r = await c.json('/api/browse?path=' + encodeURIComponent('/手机备份/2026-12-21'));
    assert.equal(r.status, 404);
    r = await c.json('/api/browse?path=' + encodeURIComponent('/手机备份/2026-12-20'));
    assert.equal(r.data.entries.filter((e) => e.type === 'file').length, 1);

    // 上传内容与声明哈希不符：返回 422 并清理临时文件
    res = await uploadSha('bad.jpg', '手机备份/2026-12-20', content, { sha256: '0'.repeat(64) });
    assert.equal(res.fin.status, 422);
    assert.equal(res.fin.data.retry, true);
    r = await c.json('/api/browse?path=' + encodeURIComponent('/手机备份/2026-12-20'));
    assert.ok(!r.data.entries.some((e) => e.name === 'bad.jpg'));

    // 重命名后备份索引同步
    r = await c.json('/api/rename', { method: 'POST', body: { path: '/手机备份/2026-12-20/IMG_0001.jpg', newName: 'IMG_renamed.jpg' } });
    assert.equal(r.status, 200);
    r = await c.json('/api/backup/check', { method: 'POST', body: { hashes: [sha] } });
    assert.equal(r.data.known[sha].path, '/手机备份/2026-12-20/IMG_renamed.jpg');

    // 移动后备份索引同步，重复上传返回新位置
    r = await c.json('/api/mkdir', { method: 'POST', body: { path: '/', name: '归档' } });
    assert.equal(r.status, 200);
    r = await c.json('/api/move', { method: 'POST', body: { paths: ['/手机备份/2026-12-20/IMG_renamed.jpg'], dest: '/归档' } });
    assert.equal(r.status, 200);
    r = await c.json('/api/backup/check', { method: 'POST', body: { hashes: [sha] } });
    assert.equal(r.data.known[sha].path, '/归档/IMG_renamed.jpg');
    r = await c.json('/api/upload/start', { method: 'POST', body: { name: 'x.jpg', size: content.length, dest: '/', folder: '手机备份/2026-12-23', sha256: sha } });
    assert.equal(r.data.duplicate, true);
    assert.equal(r.data.path, '/归档/IMG_renamed.jpg');

    // 移入回收站后去除备份索引；再次上传会重新建立索引
    r = await c.json('/api/delete', { method: 'POST', body: { paths: ['/归档/IMG_renamed.jpg'] } });
    assert.equal(r.status, 200);
    r = await c.json('/api/backup/check', { method: 'POST', body: { hashes: [sha] } });
    assert.deepEqual(r.data.known, {});
    res = await uploadSha('IMG_0001.jpg', '手机备份/2026-12-20', content, { sha256: sha });
    assert.equal(res.fin.status, 200);
    assert.equal(res.fin.data.duplicate, false);
    r = await c.json('/api/backup/check', { method: 'POST', body: { hashes: [sha] } });
    assert.equal(r.data.known[sha].path, '/手机备份/2026-12-20/IMG_0001.jpg');

    // 服务端文件被外部删除后，check 会清理失效索引并返回空
    await fsp.unlink(path.join(env.storageRoot, '手机备份', '2026-12-20', 'IMG_0001.jpg'));
    r = await c.json('/api/backup/check', { method: 'POST', body: { hashes: [sha] } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.known, {});
    assert.deepEqual(env.ctx.store.getBackups(), {});
  } finally {
    await env.close();
  }
});

test('符号链接无法通过文件或分享接口逃逸（支持时）', async (t) => {
  const env = await makeEnv();
  try {
    const c = await login(env);
    const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'yunyu-outside-'));
    const outsideFile = path.join(outsideDir, 'outside-secret.txt');
    await fsp.writeFile(outsideFile, 'do-not-leak');
    try {
      await fsp.symlink(outsideFile, path.join(env.storageRoot, 'escape.txt'), 'file');
      await fsp.symlink(outsideDir, path.join(env.storageRoot, 'escape-dir'), 'dir');
    } catch (err) {
      await fsp.rm(outsideDir, { recursive: true, force: true });
      t.skip('当前环境不允许创建符号链接：' + err.code);
      return;
    }
    let r = await c.json('/api/download?path=' + encodeURIComponent('/escape.txt'));
    assert.equal(r.status, 403);
    r = await c.json('/api/download?path=' + encodeURIComponent('/escape-dir/outside-secret.txt'));
    assert.equal(r.status, 403);
    r = await c.json('/api/browse?path=' + encodeURIComponent('/escape-dir'));
    assert.equal(r.status, 403);
    r = await c.json('/api/browse');
    assert.ok(!r.data.entries.some((e) => e.name.startsWith('escape')));
    const share = await c.json('/api/shares', { method: 'POST', body: { path: '/', expiresInDays: 1 } });
    assert.equal(share.status, 200);
    const anon = new Client(env.base);
    r = await anon.json('/api/public/shares/' + share.data.share.id + '/download?path=' + encodeURIComponent('/escape.txt'));
    assert.equal(r.status, 403);
    r = await anon.json('/api/public/shares/' + share.data.share.id + '/browse?path=' + encodeURIComponent('/escape-dir'));
    assert.equal(r.status, 403);
    await fsp.rm(outsideDir, { recursive: true, force: true });
  } finally {
    await env.close();
  }
});

test('服务重启后，分片上传会话仍可续传', async () => {
  const env = await makeEnv();
  try {
    let c = await login(env);
    const data = Buffer.from('persistent-upload-resume-payload');
    let r = await c.json('/api/upload/start', { method: 'POST', body: { name: 'resume-after-restart.bin', size: data.length, dest: '/' } });
    assert.equal(r.status, 200);
    const id = r.data.uploadId;
    let chunk = await c.req('/api/upload/chunk', {
      method: 'POST', raw: true, body: data.subarray(0, 7),
      headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Id': id, 'X-Upload-Offset': '0' }
    });
    assert.equal((await chunk.res.json()).received, 7);

    // 模拟服务重启（保留 storage/data 目录）
    await env.ctx.close();
    env.ctx = await createApp({ configPath: env.configPath });
    await env.ctx.listen(0, '127.0.0.1');
    env.base = `http://127.0.0.1:${env.ctx.server.address().port}`;
    c = new Client(env.base);
    r = await c.json('/api/auth/login', { method: 'POST', body: { password: PASSWORD } });
    assert.equal(r.status, 200);

    r = await c.json('/api/upload/status?uploadId=' + id);
    assert.equal(r.status, 200);
    assert.equal(r.data.received, 7);
    r = await c.json('/api/upload/start', {
      method: 'POST', body: { name: 'resume-after-restart.bin', size: data.length, dest: '/', resumeId: id }
    });
    assert.equal(r.data.resumed, true);
    assert.equal(r.data.received, 7);
    chunk = await c.req('/api/upload/chunk', {
      method: 'POST', raw: true, body: data.subarray(7),
      headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Id': id, 'X-Upload-Offset': '7' }
    });
    assert.equal((await chunk.res.json()).received, data.length);
    r = await c.json('/api/upload/finish', { method: 'POST', body: { uploadId: id } });
    assert.equal(r.status, 200);
    const dl = await c.req('/api/download?path=' + encodeURIComponent('/resume-after-restart.bin'));
    assert.equal(Buffer.from(await dl.res.arrayBuffer()).toString(), data.toString());
  } finally {
    await env.close();
  }
});

test('时间线分页：类型过滤、游标不重不漏、非法参数', async () => {
  const env = await makeEnv();
  try {
    const c = await login(env);
    for (let i = 0; i < 6; i++) {
      const jpg = await sharp({
        create: { width: 20 + i, height: 20, channels: 3, background: { r: 60 + i * 20, g: 120, b: 150 } }
      }).jpeg().toBuffer();
      await upload(c, { name: `page-${i}.jpg`, data: jpg });
    }
    await upload(c, { name: 'page-clip.mp4', data: Buffer.from('fake-video-for-pagination') });
    let r = await c.json('/api/timeline/rescan', { method: 'POST' });
    assert.equal(r.status, 200);
    const all = (await waitForTimeline(c, (items) => items.some((i) => i.p === '/page-0.jpg')
      && items.some((i) => i.p === '/page-clip.mp4') && items.length >= 7)).items;

    // 不传 limit 时旧接口仍返回完整数组，保持网页端兼容。
    assert.ok(Array.isArray(all));
    const allPaths = all.map((i) => i.p);

    const collected = [];
    let cursor = null;
    let pages = 0;
    do {
      const url = '/api/timeline?limit=2' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      r = await c.json(url);
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.ok(r.data.items.length <= 2);
      assert.ok(Array.isArray(r.data.items));
      assert.equal(r.data.total, all.length);
      collected.push(...r.data.items.map((i) => i.p));
      cursor = r.data.nextCursor;
      pages += 1;
      assert.ok(pages < 50);
    } while (cursor);
    assert.deepEqual(collected, allPaths);
    assert.equal(new Set(collected).size, all.length);

    for (const type of ['image', 'video']) {
      const expected = all.filter((i) => i.t === type).map((i) => i.p);
      const got = [];
      cursor = null;
      do {
        const url = '/api/timeline?limit=2&type=' + type + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
        r = await c.json(url);
        assert.equal(r.status, 200);
        assert.equal(r.data.total, expected.length);
        assert.ok(r.data.items.every((it) => it.t === type));
        got.push(...r.data.items.map((i) => i.p));
        cursor = r.data.nextCursor;
      } while (cursor);
      assert.deepEqual(got, expected);
    }

    r = await c.json('/api/timeline?limit=2&type=audio');
    assert.equal(r.status, 400);
    r = await c.json('/api/timeline?limit=2&cursor=not-a-valid-cursor');
    assert.equal(r.status, 400);
    r = await c.json('/api/timeline?limit=999');
    assert.equal(r.status, 200);
    assert.ok(r.data.items.length <= 120);
    r = await new Client(env.base).json('/api/timeline?limit=2');
    assert.equal(r.status, 401);
  } finally {
    await env.close();
  }
});

test('时间线按日期定位：from、月份刻度与越界/非法参数', async () => {
  const env = await makeEnv();
  try {
    const c = await login(env);
    const baseTimes = [];
    for (let i = 0; i < 8; i++) {
      const jpg = await sharp({ create: { width: 18, height: 18, channels: 3, background: { r: 150, g: 200, b: 230 } } })
        .jpeg().toBuffer();
      await upload(c, { name: `date-${i}.jpg`, data: jpg });
      const d = new Date(Date.UTC(2024, i, 10, 12, 0, 0));
      baseTimes.push(d.getTime());
      await fsp.utimes(path.join(env.storageRoot, `date-${i}.jpg`), d, d);
    }
    let r = await c.json('/api/timeline/rescan', { method: 'POST' });
    assert.equal(r.status, 200);
    const full = (await waitForTimeline(c, (items) => items.length === 8 && items[0].p === '/date-7.jpg'
      && items[items.length - 1].p === '/date-0.jpg')).items;
    assert.deepEqual(full.map((i) => i.p), ['/date-7.jpg', '/date-6.jpg', '/date-5.jpg', '/date-4.jpg',
      '/date-3.jpg', '/date-2.jpg', '/date-1.jpg', '/date-0.jpg']);

    // 选中 2024 年 5 月：从 date-4（5 月 10 日）开始，向更早处继续。
    const from = Date.UTC(2024, 4, 15, 12, 0, 0);
    r = await c.json('/api/timeline?limit=3&from=' + from);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.items.map((i) => i.p), ['/date-4.jpg', '/date-3.jpg', '/date-2.jpg']);
    assert.equal(r.data.total, 8);
    assert.equal(r.data.range.newest, baseTimes[7]);
    assert.equal(r.data.range.oldest, baseTimes[0]);
    assert.deepEqual(r.data.months.map((m) => m.k), ['2024-08', '2024-07', '2024-06', '2024-05',
      '2024-04', '2024-03', '2024-02', '2024-01']);
    assert.ok(r.data.months.every((m) => m.n === 1));

    const rest = [];
    let cursor = r.data.nextCursor;
    while (cursor) {
      r = await c.json('/api/timeline?limit=3&cursor=' + encodeURIComponent(cursor));
      assert.equal(r.status, 200);
      rest.push(...r.data.items.map((i) => i.p));
      cursor = r.data.nextCursor;
    }
    assert.deepEqual(rest, ['/date-1.jpg', '/date-0.jpg']);

    // 从 5 月跳到旧页后，prevCursor 指向本页第一项（date-4）；before 应返回它之前更新的 3 项。
    r = await c.json('/api/timeline?limit=3&from=' + from);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.items.map((i) => i.p), ['/date-4.jpg', '/date-3.jpg', '/date-2.jpg']);
    assert.ok(r.data.prevCursor);
    r = await c.json('/api/timeline?limit=3&before=' + encodeURIComponent(r.data.prevCursor));
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.items.map((i) => i.p), ['/date-7.jpg', '/date-6.jpg', '/date-5.jpg']);
    assert.equal(r.data.prevCursor, null);
    assert.equal(r.data.nextCursor, null);
    // 最新页没有更新内容可加载；before 与 cursor 互斥，非法 before 返回 400。
    r = await c.json('/api/timeline?limit=3');
    assert.equal(r.status, 200);
    assert.equal(r.data.prevCursor, null);
    r = await c.json('/api/timeline?limit=3&before=not-valid');
    assert.equal(r.status, 400);
    r = await c.json('/api/timeline?limit=3&cursor=abc&before=abc');
    assert.equal(r.status, 400);

    // 类型过滤后的月份刻度只包含照片（本测试全是图片）。
    r = await c.json('/api/timeline?limit=2&type=image&from=' + baseTimes[1]);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.items.map((i) => i.p), ['/date-1.jpg', '/date-0.jpg']);
    assert.equal(r.data.nextCursor, null);
    assert.equal(r.data.range.oldest, baseTimes[0]);

    // 比最早内容还早：空结果，不报错。
    r = await c.json('/api/timeline?limit=3&from=' + Date.UTC(2023, 0, 1));
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.items, []);
    assert.equal(r.data.nextCursor, null);
    assert.equal(r.data.range.newest, baseTimes[7]);

    r = await c.json('/api/timeline?limit=3&from=abc');
    assert.equal(r.status, 400);
    r = await c.json('/api/timeline?limit=3&from=-1');
    assert.equal(r.status, 400);
    r = await new Client(env.base).json('/api/timeline?limit=3&from=' + from);
    assert.equal(r.status, 401);
  } finally {
    await env.close();
  }
});

test('时间线日期兜底：旧备份目录日期、takenAt 与旧缓存重算', async () => {
  const env = await makeEnv();
  try {
    const c = await login(env);
    const jpg = await sharp({ create: { width: 20, height: 20, channels: 3, background: { r: 170, g: 210, b: 235 } } })
      .jpeg().toBuffer();

    // 无 EXIF 的老照片：服务器上传时间是现在，但备份目录是 2020-01-02。
    await upload(c, { name: 'old-folder.jpg', data: jpg, folder: '手机备份/2020-01-02' });
    const folderFile = path.join(env.storageRoot, '手机备份', '2020-01-02', 'old-folder.jpg');
    assert.ok((await fsp.stat(folderFile)).mtimeMs > Date.now() - 60_000);

    // 带 takenAt 的文件：即使不在手机备份目录，也应有真实的拍摄日期。
    const taken = Date.UTC(2019, 2, 4, 10, 0, 0);
    await upload(c, { name: 'taken-outside.jpg', data: jpg, folder: '归档', takenAt: taken });
    const takenFile = path.join(env.storageRoot, '归档', 'taken-outside.jpg');
    assert.ok(Math.abs((await fsp.stat(takenFile)).mtimeMs - taken) < 100);

    // 带同样 takenAt 的恢复上传可继续，非法 takenAt 被拒绝。
    const first = await c.json('/api/upload/start', { method: 'POST', body: { name: 'resume.jpg', size: 3, dest: '/', takenAt: taken } });
    const resumed = await c.json('/api/upload/start', { method: 'POST', body: { name: 'resume.jpg', size: 3, dest: '/', resumeId: first.data.uploadId, takenAt: taken } });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.data.resumed, true);
    assert.equal(resumed.data.uploadId, first.data.uploadId);
    assert.equal((await c.json('/api/upload/start', { method: 'POST', body: { name: 'bad.jpg', size: 3, dest: '/', takenAt: 123 } })).status, 400);

    let r = await c.json('/api/timeline/rescan', { method: 'POST' });
    assert.equal(r.status, 200);
    const data = await waitForTimeline(c, (items) => items.some((i) => i.p === '/手机备份/2020-01-02/old-folder.jpg')
      && items.some((i) => i.p === '/归档/taken-outside.jpg'));
    const oldItem = data.items.find((i) => i.p === '/手机备份/2020-01-02/old-folder.jpg');
    const takenItem = data.items.find((i) => i.p === '/归档/taken-outside.jpg');
    assert.equal(oldItem.ds, 'backup-folder');
    assert.equal(oldItem.d, new Date(2020, 0, 2, 12, 0, 0, 0).getTime());
    assert.equal(takenItem.ds, 'mtime');
    assert.equal(takenItem.d, taken);

    // 旧索引没有 ds 字段且 d 被上传时间污染：升级后 rescan 必须强制重算。
    const idx = env.ctx.store.getIndex();
    const polluted = idx.items.find((i) => i.p === oldItem.p);
    polluted.d = Date.now();
    delete polluted.ds;
    env.ctx.store.setIndex(idx);
    await c.json('/api/timeline/rescan', { method: 'POST' });
    const fixed = await waitForTimeline(c, (items) => {
      const it = items.find((i) => i.p === oldItem.p);
      return !!(it && it.ds === 'backup-folder' && it.d === oldItem.d);
    });
    assert.equal(fixed.items.find((i) => i.p === oldItem.p).d, new Date(2020, 0, 2, 12, 0, 0, 0).getTime());

    // 没有创建时间的视频（ffprobe 返回 creationTime:null）同样回退到备份目录日期。
    env.ctx.thumbs.ffprobe = 'ffprobe-stub';
    env.ctx.thumbs.probeVideo = async () => ({ duration: 8.5, creationTime: null, width: 640, height: 360 });
    await upload(c, { name: 'old-video.mp4', data: Buffer.from('fake-old-video'), folder: '手机备份/2018-06-07' });
    await c.json('/api/timeline/rescan', { method: 'POST' });
    const withVideo = await waitForTimeline(c, (items) => items.some((i) => i.p === '/手机备份/2018-06-07/old-video.mp4'));
    const v = withVideo.items.find((i) => i.p === '/手机备份/2018-06-07/old-video.mp4');
    assert.equal(v.t, 'video');
    assert.equal(v.ds, 'backup-folder');
    assert.equal(v.d, new Date(2018, 5, 7, 12, 0, 0, 0).getTime());
    assert.equal(v.dur, 8.5);
  } finally {
    await env.close();
  }
});

test('视频按需转码：任务合并、缓存复用、Range 播放与原画回退', async () => {
  const env = await makeEnv();
  try {
    const c = await login(env);
    const clip = Buffer.from('original-video-bytes-for-transcode-test');
    await upload(c, { name: 'clip.mp4', data: clip });
    const jpg = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 50, b: 100 } } })
      .jpeg().toBuffer();
    await upload(c, { name: 'not-video.jpg', data: jpg });

    // 用假转码器验证任务队列、API 和缓存；真实 ffmpeg 参数由单独的语法/实机验证覆盖。
    let calls = 0;
    const transcoder = env.ctx.transcoder;
    transcoder.ffmpeg = 'fake-ffmpeg-for-test';
    transcoder._transcode = async (abs, out, quality) => {
      calls += 1;
      await sleep(80);
      await fsp.writeFile(out, Buffer.from('TRANSCODED-' + quality + '-' + Buffer.byteLength(abs)));
    };

    let r = await c.json('/api/video/prepare', { method: 'POST', body: { path: '/clip.mp4', quality: 'low' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.status === 'processing' || r.data.status === 'ready');
    const first = await c.json('/api/video/prepare', { method: 'POST', body: { path: '/clip.mp4', quality: 'low' } });
    assert.equal(first.status, 200);
    assert.equal(calls, 1);

    let ready;
    for (let i = 0; i < 40; i++) {
      r = await c.json('/api/video/status?path=%2Fclip.mp4&quality=low');
      ready = r.data;
      if (r.status === 200 && r.data.status === 'ready') break;
      await sleep(50);
    }
    assert.equal(ready.status, 'ready', JSON.stringify(ready));
    assert.equal(calls, 1);
    r = await c.json('/api/video/prepare', { method: 'POST', body: { path: '/clip.mp4', quality: 'low' } });
    assert.equal(r.data.status, 'ready');
    assert.equal(calls, 1);

    let resp = await c.req('/api/video?path=%2Fclip.mp4&quality=low');
    assert.equal(resp.res.status, 200);
    assert.equal(resp.res.headers.get('content-type'), 'video/mp4');
    assert.equal(resp.res.headers.get('accept-ranges'), 'bytes');
    let body = Buffer.from(await resp.res.arrayBuffer());
    assert.ok(body.toString().startsWith('TRANSCODED-low-'));

    resp = await c.req('/api/video?path=%2Fclip.mp4&quality=low', { headers: { Range: 'bytes=0-3' } });
    assert.equal(resp.res.status, 206);
    assert.match(resp.res.headers.get('content-range'), /^bytes 0-3\//);
    body = Buffer.from(await resp.res.arrayBuffer());
    assert.equal(body.toString(), 'TRAN');

    resp = await c.req('/api/video?path=%2Fclip.mp4&quality=original');
    assert.equal(resp.res.status, 200);
    assert.equal(Buffer.from(await resp.res.arrayBuffer()).toString(), clip.toString());

    // medium 未 prepare 时第一次请求会启动任务并返回 409，随后可成功。
    resp = await c.req('/api/video?path=%2Fclip.mp4&quality=medium');
    assert.equal(resp.res.status, 409);
    await resp.res.arrayBuffer();
    for (let i = 0; i < 40; i++) {
      r = await c.json('/api/video/status?path=%2Fclip.mp4&quality=medium');
      if (r.data.status === 'ready') break;
      await sleep(50);
    }
    assert.equal(r.data.status, 'ready');
    resp = await c.req('/api/video?path=%2Fclip.mp4&quality=medium');
    assert.equal(resp.res.status, 200);
    assert.equal(Buffer.from(await resp.res.arrayBuffer()).toString().startsWith('TRANSCODED-medium-'), true);

    r = await c.json('/api/video/prepare', { method: 'POST', body: { path: '/clip.mp4', quality: 'ultra' } });
    assert.equal(r.status, 400);
    r = await c.json('/api/video/prepare', { method: 'POST', body: { path: '/not-video.jpg', quality: 'low' } });
    assert.equal(r.status, 400);
    r = await c.json('/api/video/status?path=%2Fmissing.mp4&quality=low');
    assert.equal(r.status, 404);
    r = await new Client(env.base).json('/api/video/prepare', { method: 'POST', body: { path: '/clip.mp4', quality: 'low' } });
    assert.equal(r.status, 401);

    // 上传完成后服务器应自动排队预转码 720p（medium），用户无需先调用 prepare。
    const callsBeforeWarm = calls;
    await upload(c, { name: 'auto-warm.mp4', data: Buffer.from('auto-warm-video-bytes') });
    let warmed = null;
    for (let i = 0; i < 60; i++) {
      r = await c.json('/api/video/status?path=%2Fauto-warm.mp4&quality=medium');
      warmed = r.data;
      if (r.status === 200 && r.data.status === 'ready') break;
      await sleep(50);
    }
    assert.equal(warmed.status, 'ready', JSON.stringify(warmed));
    assert.ok(calls > callsBeforeWarm, '上传后应自动调用转码');

    const cacheEntries = await fsp.readdir(path.join(env.dataDir, 'video-cache'));
    assert.ok(cacheEntries.some((name) => name.endsWith('.mp4')));
  } finally {
    await env.close();
  }
});

test('媒体详情 API：图片尺寸、视频分辨率/时长与权限校验', async () => {
  const env = await makeEnv();
  try {
    const c = await login(env);
    const jpg = await sharp({ create: { width: 123, height: 45, channels: 3, background: { r: 91, g: 205, b: 250 } } })
      .jpeg().toBuffer();
    await upload(c, { name: 'dims.jpg', data: jpg });
    await upload(c, { name: 'clip-detail.mp4', data: Buffer.from('fake-video-for-detail') });
    await upload(c, { name: 'note-detail.txt', data: 'plain text' });

    let r = await c.json('/api/media/info?path=%2Fdims.jpg');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.type, 'image');
    assert.equal(r.data.width, 123);
    assert.equal(r.data.height, 45);
    assert.equal(r.data.size, jpg.length);
    assert.equal(r.data.name, 'dims.jpg');
    assert.equal(r.data.path, '/dims.jpg');

    env.ctx.thumbs.ffprobe = 'ffprobe-stub';
    env.ctx.thumbs.probeVideo = async () => ({ duration: 12.5, creationTime: null, width: 1920, height: 1080 });
    r = await c.json('/api/media/info?path=%2Fclip-detail.mp4');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.type, 'video');
    assert.equal(r.data.width, 1920);
    assert.equal(r.data.height, 1080);
    assert.equal(r.data.durationMs, 12500);

    r = await c.json('/api/media/info?path=%2Fnote-detail.txt');
    assert.equal(r.status, 400);
    r = await c.json('/api/media/info?path=%2Fmissing.jpg');
    assert.equal(r.status, 404);
    r = await new Client(env.base).json('/api/media/info?path=%2Fdims.jpg');
    assert.equal(r.status, 401);
  } finally {
    await env.close();
  }
});
