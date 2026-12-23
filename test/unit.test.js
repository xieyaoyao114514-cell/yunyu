'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { resolveInside, toPosixRel, nameError, numberedName, truncateUtf8, userPath, extname } = require('../lib/util');
const { hashPassword, verifyPassword, LoginLimiter, randomToken, sha256, safeEqual } = require('../lib/auth');
const { parseDate } = require('../lib/timeline');

test('resolveInside 只允许存储根目录内的路径', () => {
  const root = path.resolve('/tmp/netdisk-test-root');
  assert.equal(resolveInside(root, '/a/b.txt'), path.join(root, 'a', 'b.txt'));
  assert.equal(resolveInside(root, 'a/../b.txt'), path.join(root, 'b.txt'));
  assert.equal(resolveInside(root, '/'), root);
  for (const bad of ['/../etc/passwd', 'a/../../etc/passwd', '..', '/a/../../../']) {
    assert.throws(() => resolveInside(root, bad), (err) => err.status === 403);
  }
  assert.throws(() => resolveInside(root, '/a\0b'), (err) => err.status === 400);
  assert.equal(toPosixRel(root, path.join(root, 'a', 'b.txt')), '/a/b.txt');
  assert.equal(toPosixRel(root, root), '/');
});

test('userPath 拒绝访问隐藏路径与内部目录', () => {
  const root = path.resolve('/tmp/netdisk-test-root');
  assert.equal(userPath(root, '/Photos/a.jpg'), path.join(root, 'Photos', 'a.jpg'));
  assert.throws(() => userPath(root, '/.trash'), (err) => err.status === 403);
  assert.throws(() => userPath(root, '/.uploads/abc.part'), (err) => err.status === 403);
  assert.throws(() => userPath(root, '/a/.hidden'), (err) => err.status === 403);
});

test('nameError 校验文件名', () => {
  for (const ok of ['照片.jpg', '2026 旅行', 'my-file_01.tar.gz', 'a']) assert.equal(nameError(ok), null, ok);
  for (const bad of ['', '.', '..', '.trash', 'a/b', 'a\\b', ' bad', 'bad ', 'a\nb', null, 42]) {
    assert.notEqual(nameError(bad), null, String(bad));
  }
  assert.notEqual(nameError('a'.repeat(256)), null);
  assert.equal(nameError('中'.repeat(85)), null);
  assert.notEqual(nameError('中'.repeat(86)), null);
});

test('编号重名与 UTF-8 截断不会超过 255 字节', () => {
  assert.equal(numberedName('photo.jpg', 0), 'photo.jpg');
  assert.equal(numberedName('photo.jpg', 2), 'photo (2).jpg');
  const longName = '照片'.repeat(80) + '.jpg';
  const next = numberedName(longName, 12);
  assert.ok(Buffer.byteLength(next, 'utf8') <= 255);
  assert.ok(next.endsWith(' (12).jpg'));
  assert.equal(truncateUtf8('你好世界', 6), '你好');
  assert.equal(extname('A.JPEG'), 'jpeg');
});

test('密码使用加盐 scrypt 且可校验', () => {
  const salt = '0123456789abcdef0123456789abcdef';
  const hash = hashPassword('correct horse battery staple', salt);
  assert.equal(hash.length, 128);
  assert.notEqual(hashPassword('correct horse battery staple', 'another-salt'), hash);
  assert.equal(verifyPassword('correct horse battery staple', salt, hash), true);
  assert.equal(verifyPassword('wrong', salt, hash), false);
  assert.equal(verifyPassword('', salt, 'not-hex'), false);
  assert.equal(verifyPassword('x', salt, null), false);
});

test('令牌工具产生足够长度且可比较', () => {
  const token = randomToken(18);
  assert.ok(token.length >= 24);
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(sha256('x').length, 64);
});

test('LoginLimiter 在连续失败后锁定', () => {
  const limiter = new LoginLimiter({ windowMs: 60000, maxFailures: 3, lockMs: 60000 });
  assert.equal(limiter.check('ip1').blocked, false);
  limiter.fail('ip1');
  limiter.fail('ip1');
  assert.equal(limiter.check('ip1').blocked, false);
  limiter.fail('ip1');
  const gate = limiter.check('ip1');
  assert.equal(gate.blocked, true);
  assert.ok(gate.retryAfter > 0);
  assert.equal(limiter.check('ip2').blocked, false);
  limiter.success('ip1');
  assert.equal(limiter.check('ip1').blocked, false);
});

test('parseDate 支持 EXIF 与 ISO 日期', () => {
  assert.equal(parseDate('2024:05:06 07:08:09', 'UTC'), Date.UTC(2024, 4, 6, 7, 8, 9));
  assert.equal(parseDate('2024:05:06 07:08:09', 'Asia/Shanghai'), Date.UTC(2024, 4, 5, 23, 8, 9));
  assert.equal(parseDate('2024-05-06 07:08:09', 'Asia/Shanghai'), Date.UTC(2024, 4, 5, 23, 8, 9));
  assert.equal(parseDate('2024-05-06T07:08:09.000Z'), Date.UTC(2024, 4, 6, 7, 8, 9));
  assert.equal(parseDate(null), null);
  assert.equal(parseDate('not-a-date'), null);
  const d = new Date(Date.UTC(2023, 0, 2, 3, 4, 5));
  assert.equal(parseDate(d), d.getTime());
});
