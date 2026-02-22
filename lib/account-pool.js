/**
 * 账号池：轮询选取活跃账号、标记失败、错误计数管理
 */

import { loadAccounts, updateAccount } from './account-store.js';
import config from '../config.js';

let roundRobinIndex = 0;

// 获取所有活跃且支持指定模型的账号
function getActiveAccounts(requestedModel) {
  const accounts = loadAccounts();
  return accounts.filter((a) => {
    if (a.status !== 'active') return false;
    // 如果指定了模型，检查该账号是否有对应映射
    if (requestedModel && Object.keys(a.modelMapping || {}).length > 0) {
      return !!a.modelMapping[requestedModel];
    }
    return true;
  });
}

// Round-robin 轮询选取下一个可用账号
export function nextAccount(requestedModel) {
  const active = getActiveAccounts(requestedModel);
  if (active.length === 0) return null;

  roundRobinIndex = roundRobinIndex % active.length;
  const account = active[roundRobinIndex];
  roundRobinIndex = (roundRobinIndex + 1) % active.length;
  return account;
}

// 报告请求成功，重置错误计数
export async function reportSuccess(email) {
  await updateAccount(email, { errorCount: 0 });
}

// 报告请求失败，累加错误计数，达到阈值则标记 error
export async function reportFailure(email) {
  const accounts = loadAccounts();
  const account = accounts.find((a) => a.email === email);
  if (!account) return;

  const newErrorCount = (account.errorCount || 0) + 1;
  const maxErrors = config.pool?.maxErrorCount || 3;

  if (newErrorCount >= maxErrors) {
    await updateAccount(email, {
      errorCount: newErrorCount,
      status: 'error',
    });
    console.warn(`[账号池] ${email} 连续 ${newErrorCount} 次失败，已标记为 error`);
  } else {
    await updateAccount(email, { errorCount: newErrorCount });
    console.warn(`[账号池] ${email} 失败计数: ${newErrorCount}/${maxErrors}`);
  }
}

// 获取池状态统计
export function getPoolStats() {
  const accounts = loadAccounts();
  const stats = { total: accounts.length, active: 0, expired: 0, error: 0, registering: 0 };
  for (const a of accounts) {
    if (stats[a.status] !== undefined) {
      stats[a.status]++;
    }
  }
  return stats;
}

// 聚合所有活跃账号的模型列表（取并集）
export function getAvailableModels() {
  const accounts = loadAccounts().filter((a) => a.status === 'active');
  const modelMap = new Map();

  for (const account of accounts) {
    for (const [name, handlerId] of Object.entries(account.modelMapping || {})) {
      if (!modelMap.has(name)) {
        // 推断 owned_by
        let ownedBy = 'nexos';
        if (name.startsWith('claude')) ownedBy = 'anthropic';
        else if (name.startsWith('gemini') || name.startsWith('imagen')) ownedBy = 'google';
        else if (name.startsWith('gpt')) ownedBy = 'openai';
        else if (name.startsWith('grok')) ownedBy = 'xai';
        else if (name.startsWith('mistral')) ownedBy = 'mistral';

        modelMap.set(name, {
          id: name,
          object: 'model',
          created: 1677610602,
          owned_by: ownedBy,
        });
      }
    }
  }

  return Array.from(modelMap.values());
}
