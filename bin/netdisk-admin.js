#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const { loadConfig } = require('../lib/config');
const { Store } = require('../lib/store');
const { hashPassword } = require('../lib/auth');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readAllStdin() {
  return new Promise((resolve, reject) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      text += chunk;
      if (text.length > 4096) { reject(new Error('输入过长')); process.stdin.destroy(); }
    });
    process.stdin.on('end', () => resolve(text));
    process.stdin.on('error', reject);
  });
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(question);
    if (!stdin.isTTY) {
      readAllStdin().then((text) => resolve(text.split(/\r?\n/)[0] || '')).catch(reject);
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let input = '';
    const cleanup = () => {
      stdin.removeListener('data', onData);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          cleanup();
          stdout.write('\n');
          reject(new Error('已取消'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stdout.write('\n');
          resolve(input);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          input = input.slice(0, -1);
        } else if (ch >= ' ') {
          input += ch;
        }
      }
    };
    stdin.on('data', onData);
  });
}

function printHelp() {
  console.log([
    '云屿网盘管理工具',
    '',
    '用法：',
    '  node bin/netdisk-admin.js set-password                 交互式设置新密码（不回显）',
    '  node bin/netdisk-admin.js set-password --generate      生成随机强密码并设置',
    '  node bin/netdisk-admin.js set-password --password-stdin  从标准输入读取一行新密码',
    '  node bin/netdisk-admin.js reset-sessions               让所有已登录设备退出',
    '  node bin/netdisk-admin.js status                       查看数据目录与初始化状态',
    '',
    '可用环境变量 NETDISK_CONFIG 指定配置文件（默认是项目根目录的 config.json）。',
    '设置密码会让所有现有登录会话失效。'
  ].join('\n'));
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  const config = loadConfig();
  const store = new Store(config.dataDir, config.storageRoot);

  if (command === 'status') {
    console.log(`配置文件：${config.configPath}`);
    console.log(`存储目录：${config.storageRoot}`);
    console.log(`数据目录：${config.dataDir}`);
    console.log(`访问密码：${store.getUser() ? '已设置' : '尚未设置'}`);
    console.log(`有效登录会话：${Object.keys(store.getSessions()).length} 个`);
    return;
  }

  if (command === 'reset-sessions') {
    store.setSessions({});
    console.log('已清除所有登录会话。');
    return;
  }

  if (command === 'set-password') {
    let password;
    const generated = args.includes('--generate');
    if (generated) {
      password = crypto.randomBytes(12).toString('base64url');
    } else if (args.includes('--password-stdin')) {
      const text = await readAllStdin();
      password = text.split(/\r?\n/)[0].trim();
    } else {
      password = await promptHidden('请输入新的访问密码（至少 10 位）：');
      const again = await promptHidden('请再次输入确认：');
      if (password !== again) fail('两次输入不一致。');
      if (!password) fail('密码不能为空。');
    }

    if (typeof password !== 'string' || password.length < 10 || password.length > 128) {
      fail('访问密码长度需为 10–128 位。');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    store.setUser({ salt, hash: hashPassword(password, salt), algo: 'scrypt', updatedAt: Date.now() });
    store.setSessions({});
    if (generated) {
      if (args.includes('--quiet')) console.log(password);
      else console.log(`新的访问密码：${password}`);
    } else {
      console.log('访问密码已更新，所有现有登录会话已失效。');
    }
    return;
  }

  fail(`未知命令：${command}\n\n${printHelp.toString()}`);
}

main().catch((err) => fail(err && err.message ? err.message : String(err)));
