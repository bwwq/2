/**
 * 账号同步工具
 *
 * 功能：
 * 1. 从 nexos_accounts.json 导入账号到 accounts.json
 * 2. 对单个账号获取 modelMapping
 * 3. 保留 CLI 入口兼容 node sync-account.js
 *
 * 用法：
 *   node sync-account.js              # 导入所有账号并同步模型映射
 *   node sync-account.js <email>      # 同步指定账号的模型映射
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadAccounts, saveAccounts, importFromNexosFile } from './lib/account-store.js';
import { httpsGet } from './lib/cookie-utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACCOUNTS_SOURCE = path.resolve(__dirname, '../../demo/nexos_accounts.json');

// 模型名称标准化映射
export const MODEL_NAME_MAP = {
  'anthropic.claude-haiku-4-5': 'claude-haiku-4-5',
  'anthropic.claude-opus-4-5': 'claude-opus-4-5',
  'anthropic.claude-opus-4-6': 'claude-opus-4-6',
  'anthropic.claude-sonnet-4-5': 'claude-sonnet-4-5',
  'anthropic.claude-sonnet-4-6': 'claude-sonnet-4-6',
  'gemini-2.5-flash': 'gemini-2-5-flash',
  'gemini-2.5-pro': 'gemini-2-5-pro',
  'gemini-3-flash-preview': 'gemini-3-flash-preview',
  'gemini-3-pro-preview': 'gemini-3-pro-preview',
  'gemini-3.1-pro-preview': 'gemini-3-1-pro-preview',
  'gpt-5-eu': 'gpt-5',
  'gpt-5.1': 'gpt-5-1',
  'gpt-5.2': 'gpt-5-2',
  'grok-4-fast-non-reasoning': 'grok-4-fast',
  'grok-4-fast-reasoning': 'grok-4-fast-reasoning',
  'grok-4-1-fast-non-reasoning': 'grok-4-1-fast',
  'grok-4-1-fast-reasoning': 'grok-4-1-fast-reasoning',
  'grok-code-fast-1': 'grok-code-fast-1',
  'imagen-4.0-generate-001': 'imagen-4',
  'mistral-large-2512': 'mistral-large-3',
  'mistral-medium-2505': 'mistral-medium-3',
  'mistral-medium-2508': 'mistral-medium-3-1',
};

// 创建新对话获取 chatId
export async function createChat(cookies) {
  const res = await httpsGet('https://workspace.nexos.ai/chat.data', cookies);
  if (res.status === 200 || res.status === 202) {
    const match = res.body.match(/\/chat\/([a-f0-9-]{36})/);
    if (match) return match[1];
  }
  return null;
}

// 从聊天页面数据提取模型映射
export async function fetchModelMapping(cookies, chatId) {
  const res = await httpsGet(`https://workspace.nexos.ai/chat/${chatId}.data`, cookies);
  if (res.status !== 200) {
    throw new Error(`获取模型数据失败: HTTP ${res.status}`);
  }

  const arr = JSON.parse(res.body);

  // 找 userModels 索引
  let userModelsIdx = -1;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] === 'userModels') {
      userModelsIdx = i + 1;
      break;
    }
  }

  if (userModelsIdx === -1) {
    throw new Error('未找到 userModels 数据');
  }

  const modelIndices = arr[userModelsIdx];
  const mapping = {};

  for (const mi of modelIndices) {
    const modelObj = arr[mi];
    const uuid = arr[modelObj['_66']];
    const detailIdx = modelObj['_233'];
    if (detailIdx === undefined) continue;
    const detail = arr[detailIdx];
    const bmIdx = detail['_253'];
    const baseName = bmIdx !== undefined ? arr[bmIdx] : null;
    const displayName = arr[modelObj['_78']] || '';

    if (!baseName || !uuid) continue;

    const cleanName = baseName.replace(/@.*$/, '');
    const friendlyName = MODEL_NAME_MAP[cleanName];

    if (!friendlyName) {
      console.log(`  跳过: ${baseName} (${displayName})`);
      continue;
    }

    mapping[friendlyName] = uuid;
    console.log(`  ${friendlyName} -> ${uuid} (${displayName})`);
  }

  return mapping;
}

// 对单个账号执行完整同步：确保 chatId + 获取 modelMapping
export async function syncAccount(account) {
  let { cookies, chatId, email } = account;

  // 确保有 chatId
  if (!chatId) {
    console.log(`[同步] ${email} 无 chatId，创建新对话...`);
    chatId = await createChat(cookies);
    if (!chatId) {
      throw new Error('创建对话失败，cookie 可能已过期');
    }
    console.log(`[同步] ${email} 新对话: ${chatId}`);
  }

  // 获取模型映射
  console.log(`[同步] ${email} 获取模型映射...`);
  const modelMapping = await fetchModelMapping(cookies, chatId);

  if (Object.keys(modelMapping).length === 0) {
    throw new Error('未获取到任何模型');
  }

  console.log(`[同步] ${email} 同步完成: ${Object.keys(modelMapping).length} 个模型`);
  return { chatId, modelMapping };
}

// CLI 入口
async function main() {
  console.log('=== Nexos 账号同步工具 ===\n');

  const targetEmail = process.argv[2];

  if (targetEmail) {
    // 同步指定账号
    const accounts = loadAccounts();
    const account = accounts.find((a) => a.email === targetEmail);
    if (!account) {
      console.error(`✗ 未找到账号: ${targetEmail}`);
      process.exit(1);
    }

    try {
      const { chatId, modelMapping } = await syncAccount(account);
      account.chatId = chatId;
      account.modelMapping = modelMapping;
      account.lastCheck = new Date().toISOString();
      await saveAccounts(accounts);
      console.log(`\n✓ 账号 ${targetEmail} 同步完成`);
    } catch (err) {
      console.error(`✗ 同步失败: ${err.message}`);
      process.exit(1);
    }
  } else {
    // 导入所有账号并同步
    console.log(`从 ${ACCOUNTS_SOURCE} 导入...`);
    const imported = await importFromNexosFile(ACCOUNTS_SOURCE);
    console.log(`✓ 新导入 ${imported} 个账号\n`);

    const accounts = loadAccounts();
    let successCount = 0;

    for (const account of accounts) {
      if (Object.keys(account.modelMapping || {}).length > 0 && account.chatId) {
        console.log(`跳过已同步的账号: ${account.email}`);
        continue;
      }

      try {
        const { chatId, modelMapping } = await syncAccount(account);
        account.chatId = chatId;
        account.modelMapping = modelMapping;
        account.lastCheck = new Date().toISOString();
        successCount++;
      } catch (err) {
        console.error(`✗ ${account.email} 同步失败: ${err.message}`);
        account.status = 'error';
        account.errorCount = (account.errorCount || 0) + 1;
      }
    }

    await saveAccounts(accounts);
    console.log(`\n=== 同步完成: ${successCount}/${accounts.length} 成功 ===`);
  }
}

// 仅在直接运行时执行 CLI
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch((err) => {
    console.error('同步失败:', err);
    process.exit(1);
  });
}
