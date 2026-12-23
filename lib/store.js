'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 基于 JSON 文件的轻量元数据存储（单用户、单进程场景足够，不引入数据库）。
// 注意：dataDir 与 storageRoot 分开放置，用户文件接口永远访问不到 dataDir。
class Store {
  constructor(dataDir, storageRoot) {
    this.dataDir = dataDir;
    this.storageRoot = storageRoot;
    this.thumbsDir = path.join(dataDir, 'thumbs');
    this.uploadsDir = path.join(storageRoot, '.uploads');
    this.trashDir = path.join(storageRoot, '.trash');
    for (const dir of [dataDir, this.thumbsDir, this.uploadsDir, this.trashDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    try { fs.chmodSync(dataDir, 0o700); } catch { /* Windows */ }
  }

  _file(name) { return path.join(this.dataDir, name); }

  readJson(name, fallback) {
    try {
      return JSON.parse(fs.readFileSync(this._file(name), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return fallback;
      throw new Error(`读取数据文件 ${name} 失败：${err.message}`);
    }
  }

  writeJson(name, data, mode = 0o600) {
    const file = this._file(name);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, mode); } catch { /* Windows */ }
  }

  getUser() { return this.readJson('user.json', null); }
  setUser(user) { this.writeJson('user.json', user); }

  getSessions() { return this.readJson('sessions.json', {}); }
  setSessions(sessions) { this.writeJson('sessions.json', sessions); }

  getShares() { return this.readJson('shares.json', {}); }
  setShares(shares) { this.writeJson('shares.json', shares); }

  getTrash() { return this.readJson('trash.json', {}); }
  setTrash(trash) { this.writeJson('trash.json', trash); }

  getBackups() { return this.readJson('backups.json', {}); }
  setBackups(backups) { this.writeJson('backups.json', backups); }

  getIndex() { return this.readJson('index.json', null); }
  setIndex(index) { this.writeJson('index.json', index); }

  getSecret() {
    const file = this._file('secret.key');
    try {
      const existing = fs.readFileSync(file, 'utf8').trim();
      if (existing.length >= 32) return existing;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, secret, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
    return secret;
  }
}

module.exports = { Store };
