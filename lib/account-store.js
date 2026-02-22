/**
 * 账号持久化存储
 * 负责 accounts.json 的读写操作，带简易文件锁防并发写入冲突
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNTS_FILE = path.resolve(__dirname, '../accounts.json');

let writeLock = false;
const writeQueue = [];

// 等待写锁释放
function acquireLock() {
  return new Promise((resolve) => {
    if (!writeLock) {
      writeLock = true;
      resolve();
    } else {
      writeQueue.push(resolve);
    }
  });
}

function releaseLock() {
  if (writeQueue.length > 0) {
    const next = writeQueue.shift();
    next();
  } else {
    writeLock = false;
  }
}

// 读取所有账号
export function loadAccounts() {
  try {
    if (!fs.existsSync(ACCOUNTS_FILE)) {
      return [];
    }
    const raw = fs.readFileSync(ACCOUNTS_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error('[账号存储] 读取失败:', err.message);
    return [];
  }
}

// 写入所有账号（带锁）
export async function saveAccounts(accounts) {
  await acquireLock();
  try {
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2), 'utf8');
  } finally {
    releaseLock();
  }
}

// 按 email 查找账号
export function findAccount(email) {
  const accounts = loadAccounts();
  return accounts.find((a) => a.email === email) || null;
}

// 添加单个账号（去重）
export async function addAccount(account) {
  const accounts = loadAccounts();
  const idx = accounts.findIndex((a) => a.email === account.email);
  if (idx >= 0) {
    // 已存在则更新
    accounts[idx] = { ...accounts[idx], ...account };
  } else {
    accounts.push(account);
  }
  await saveAccounts(accounts);
  return accounts;
}

// 更新账号字段
export async function updateAccount(email, fields) {
  const accounts = loadAccounts();
  const idx = accounts.findIndex((a) => a.email === email);
  if (idx === -1) return null;
  accounts[idx] = { ...accounts[idx], ...fields };
  await saveAccounts(accounts);
  return accounts[idx];
}

// 删除账号
export async function removeAccount(email) {
  const accounts = loadAccounts();
  const filtered = accounts.filter((a) => a.email !== email);
  if (filtered.length === accounts.length) return false;
  await saveAccounts(filtered);
  return true;
}

// 获取指定状态的账号列表
export function getAccountsByStatus(status) {
  return loadAccounts().filter((a) => a.status === status);
}

// 从 nexos_accounts.json 批量导入
export async function importFromNexosFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`导入文件不存在: ${filePath}`);
  }

  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const accounts = loadAccounts();
  const existingEmails = new Set(accounts.map((a) => a.email));
  let imported = 0;

  for (const src of raw) {
    if (existingEmails.has(src.email)) continue;

    accounts.push({
      email: src.email,
      password: src.password,
      cookies: src.cookies,
      chatId: src.chat_id || null,
      modelMapping: {},
      status: 'active',
      balance: 5.0,
      lastCheck: null,
      createdAt: src.created_at || new Date().toISOString(),
      errorCount: 0,
    });
    existingEmails.add(src.email);
    imported++;
  }

  await saveAccounts(accounts);
  return imported;
}
