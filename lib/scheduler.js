/**
 * 定时任务调度器
 * 1. 健康检查（含 cookie 刷新）
 * 2. 自动注册触发
 */

import { loadAccounts, updateAccount } from './account-store.js';
import { isExpired, refreshCookies, validateCookies } from './cookie-utils.js';
import { syncAccount } from '../sync-account.js';
import { getPoolStats } from './account-pool.js';
import { triggerRegistration, importAccounts } from './registrar.js';
import config from '../config.js';

let healthCheckTimer = null;
let autoRegisterTimer = null;

// 对单个账号执行健康检查
async function checkAccount(account) {
  const { email } = account;

  // 1. 检查 cookie 是否过期
  if (isExpired(account)) {
    console.log(`[健康检查] ${email} cookie 已过期或即将过期，尝试刷新...`);
    try {
      const newCookies = await refreshCookies(account);
      await updateAccount(email, { cookies: newCookies, errorCount: 0 });
      account.cookies = newCookies;

      // 刷新后重新同步模型映射
      const { chatId, modelMapping } = await syncAccount({ ...account, cookies: newCookies });
      await updateAccount(email, {
        chatId,
        modelMapping,
        lastCheck: new Date().toISOString(),
      });
      console.log(`[健康检查] ${email} cookie 刷新 + 模型同步成功`);
      return;
    } catch (err) {
      console.error(`[健康检查] ${email} cookie 刷新失败: ${err.message}`);
      const newErrorCount = (account.errorCount || 0) + 1;
      if (newErrorCount >= 3) {
        await updateAccount(email, { status: 'expired', errorCount: newErrorCount });
        console.warn(`[健康检查] ${email} 刷新连续失败 ${newErrorCount} 次，标记为 expired`);
      } else {
        await updateAccount(email, { errorCount: newErrorCount });
      }
      return;
    }
  }

  // 2. 验证 cookie 有效性
  const valid = await validateCookies(account.cookies);
  if (!valid) {
    console.warn(`[健康检查] ${email} cookie 验证失败，尝试刷新...`);
    try {
      const newCookies = await refreshCookies(account);
      await updateAccount(email, {
        cookies: newCookies,
        errorCount: 0,
        lastCheck: new Date().toISOString(),
      });
      console.log(`[健康检查] ${email} 刷新成功`);
    } catch (err) {
      console.error(`[健康检查] ${email} 刷新失败: ${err.message}`);
      await updateAccount(email, {
        status: 'error',
        errorCount: (account.errorCount || 0) + 1,
      });
    }
    return;
  }

  // 3. 更新检查时间
  await updateAccount(email, { lastCheck: new Date().toISOString() });
  console.log(`[健康检查] ${email} 正常`);
}

// 执行一轮完整健康检查
async function runHealthCheck() {
  console.log('\n[健康检查] 开始...');
  const accounts = loadAccounts().filter((a) => a.status === 'active');

  if (accounts.length === 0) {
    console.log('[健康检查] 无活跃账号');
    return;
  }

  console.log(`[健康检查] 检查 ${accounts.length} 个活跃账号`);

  for (const account of accounts) {
    try {
      await checkAccount(account);
    } catch (err) {
      console.error(`[健康检查] ${account.email} 异常: ${err.message}`);
    }
  }

  const stats = getPoolStats();
  console.log(`[健康检查] 完成。活跃: ${stats.active}, 过期: ${stats.expired}, 错误: ${stats.error}\n`);
}

// 检查是否需要自动注册新账号
async function runAutoRegister() {
  const stats = getPoolStats();
  const minActive = config.pool.minActiveAccounts;

  if (stats.active >= minActive) {
    console.log(`[自动注册] 活跃账号 ${stats.active} >= 阈值 ${minActive}，无需注册`);
    return;
  }

  const needed = minActive - stats.active;
  console.log(`[自动注册] 活跃账号不足 (${stats.active}/${minActive})，需要注册 ${needed} 个`);

  try {
    // 先尝试从源文件导入
    const imported = await importAccounts();
    if (imported > 0) {
      console.log(`[自动注册] 从源文件导入了 ${imported} 个新账号`);
      // 重新检查是否还需要注册
      const newStats = getPoolStats();
      if (newStats.active >= minActive) {
        console.log('[自动注册] 导入后已满足需求');
        return;
      }
    }

    // 仍不足则触发注册
    await triggerRegistration(needed);
  } catch (err) {
    console.error(`[自动注册] 失败: ${err.message}`);
  }
}

// 启动所有定时任务
export function startScheduler() {
  console.log('[调度器] 启动定时任务...');
  console.log(`[调度器] 健康检查间隔: ${config.scheduler.healthCheckInterval / 60000} 分钟`);
  console.log(`[调度器] 自动注册间隔: ${config.scheduler.autoRegisterInterval / 60000} 分钟`);

  // 启动后立即执行一次健康检查
  setTimeout(() => runHealthCheck().catch(console.error), 5000);

  healthCheckTimer = setInterval(() => {
    runHealthCheck().catch(console.error);
  }, config.scheduler.healthCheckInterval);

  autoRegisterTimer = setInterval(() => {
    runAutoRegister().catch(console.error);
  }, config.scheduler.autoRegisterInterval);
}

// 停止所有定时任务
export function stopScheduler() {
  if (healthCheckTimer) {
    clearInterval(healthCheckTimer);
    healthCheckTimer = null;
  }
  if (autoRegisterTimer) {
    clearInterval(autoRegisterTimer);
    autoRegisterTimer = null;
  }
  console.log('[调度器] 已停止');
}

// 手动触发健康检查（供 admin API 调用）
export { runHealthCheck, runAutoRegister };
