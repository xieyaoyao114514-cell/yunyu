'use strict';

const crypto = require('crypto');

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

// scrypt 加盐哈希（Node 内置，不依赖原生扩展）。
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  if (typeof password !== 'string') throw new TypeError('password must be a string');
  return crypto.scryptSync(password, salt, 64, SCRYPT_PARAMS).toString('hex');
}

function verifyPassword(password, salt, expectedHex) {
  try {
    const actual = crypto.scryptSync(String(password == null ? '' : password), String(salt || ''), 64, SCRYPT_PARAMS);
    const expected = Buffer.from(String(expectedHex || ''), 'hex');
    return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

// 按 IP 的登录失败限速；锁定期间即使密码正确也不放行。
// 只保存在内存中，重启服务会清空，适合单实例部署。
class LoginLimiter {
  constructor({ windowMs = 15 * 60 * 1000, maxFailures = 5, lockMs = 15 * 60 * 1000 } = {}) {
    this.windowMs = windowMs;
    this.maxFailures = maxFailures;
    this.lockMs = lockMs;
    this.entries = new Map();
  }

  check(key) {
    const now = Date.now();
    const e = this.entries.get(key);
    if (!e) return { blocked: false };
    if (e.lockedUntil && e.lockedUntil > now) {
      return { blocked: true, retryAfter: Math.ceil((e.lockedUntil - now) / 1000) };
    }
    if ((e.lockedUntil && e.lockedUntil <= now) || now - e.firstAt > this.windowMs) {
      this.entries.delete(key);
    }
    return { blocked: false };
  }

  fail(key) {
    const now = Date.now();
    let e = this.entries.get(key);
    if (!e || now - e.firstAt > this.windowMs) {
      e = { count: 0, firstAt: now, lockedUntil: 0 };
    }
    e.count += 1;
    if (e.count >= this.maxFailures) e.lockedUntil = now + this.lockMs;
    this.entries.set(key, e);
    if (this.entries.size > 5000) this._prune(now);
    return { blocked: e.lockedUntil > now };
  }

  success(key) { this.entries.delete(key); }

  _prune(now) {
    for (const [key, e] of this.entries) {
      const expired = (e.lockedUntil && e.lockedUntil <= now) || (!e.lockedUntil && now - e.firstAt > this.windowMs);
      if (expired) this.entries.delete(key);
    }
  }
}

module.exports = { hashPassword, verifyPassword, randomToken, sha256, safeEqual, LoginLimiter };
