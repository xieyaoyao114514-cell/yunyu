'use strict';

const fs = require('fs');
const path = require('path');

const APP_ROOT = path.resolve(__dirname, '..');

function loadConfig(configPath = process.env.NETDISK_CONFIG || path.join(APP_ROOT, 'config.json')) {
  const sourcePath = path.resolve(configPath);
  let fileCfg = {};

  if (fs.existsSync(sourcePath)) {
    try {
      let text = fs.readFileSync(sourcePath, 'utf8');
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      fileCfg = JSON.parse(text);
    } catch (err) {
      throw new Error(`无法读取配置文件 ${sourcePath}：${err.message}`);
    }
    if (!fileCfg || typeof fileCfg !== 'object' || Array.isArray(fileCfg)) {
      throw new Error(`配置文件格式错误：${sourcePath}`);
    }
  }

  const configDir = path.dirname(sourcePath);
  const defaults = {
    host: '0.0.0.0',
    port: 8080,
    storageRoot: path.join(APP_ROOT, 'storage'),
    dataDir: path.join(APP_ROOT, 'data'),
    tokenDays: 30,
    shareTokenDays: 7,
    reservedSpaceMB: 256,
    videoCacheMaxMB: 4096,
    mediaTimezone: 'Asia/Shanghai'
  };
  const merged = { ...defaults, ...fileCfg };
  const hasFileStorage = Object.prototype.hasOwnProperty.call(fileCfg, 'storageRoot');
  const hasFileData = Object.prototype.hasOwnProperty.call(fileCfg, 'dataDir');

  const config = {
    ...merged,
    configPath: sourcePath,
    storageRoot: path.resolve(hasFileStorage ? configDir : APP_ROOT, String(merged.storageRoot)),
    dataDir: path.resolve(hasFileData ? configDir : APP_ROOT, String(merged.dataDir))
  };

  config.port = Number(config.port);
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error('配置项 port 必须是 0–65535 的整数');
  }
  if (typeof config.host !== 'string' || !config.host.trim()) {
    throw new Error('配置项 host 不能为空');
  }
  for (const key of ['tokenDays', 'shareTokenDays']) {
    config[key] = Number(config[key]);
    if (!Number.isFinite(config[key]) || config[key] < 1 || config[key] > 3650) {
      throw new Error(`配置项 ${key} 必须是 1–3650 之间的数字`);
    }
  }
  config.reservedSpaceMB = Number(config.reservedSpaceMB);
  if (!Number.isFinite(config.reservedSpaceMB) || config.reservedSpaceMB < 0) {
    throw new Error('配置项 reservedSpaceMB 不能小于 0');
  }
  config.reservedSpaceBytes = Math.round(config.reservedSpaceMB * 1024 * 1024);
  config.videoCacheMaxMB = Number(config.videoCacheMaxMB);
  if (!Number.isFinite(config.videoCacheMaxMB) || config.videoCacheMaxMB < 1) {
    throw new Error('配置项 videoCacheMaxMB 必须大于 0（默认 4096）');
  }
  config.videoCacheMaxBytes = Math.round(config.videoCacheMaxMB * 1024 * 1024);
  if (typeof config.mediaTimezone !== 'string' || !config.mediaTimezone.trim()) {
    throw new Error('配置项 mediaTimezone 不能为空（默认 Asia/Shanghai）');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: config.mediaTimezone });
  } catch {
    throw new Error('配置项 mediaTimezone 不是有效的 IANA 时区，例如 Asia/Shanghai');
  }

  fs.mkdirSync(config.storageRoot, { recursive: true, mode: 0o750 });
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  // 解析根目录本身可能存在的符号链接；之后所有相对路径都落在真实目录内。
  config.storageRoot = fs.realpathSync(config.storageRoot);
  config.dataDir = fs.realpathSync(config.dataDir);

  if (config.storageRoot === path.parse(config.storageRoot).root || config.dataDir === path.parse(config.dataDir).root) {
    throw new Error('配置项 storageRoot 与 dataDir 不能是文件系统根目录');
  }
  const rel = path.relative(config.storageRoot, config.dataDir);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error('配置项 dataDir 不能位于 storageRoot 内部，否则元数据可能被文件接口访问');
  }

  return config;
}

module.exports = { loadConfig, APP_ROOT };
