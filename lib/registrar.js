/**
 * 注册触发器
 * 调用 1.py 注册脚本并将结果导入账号池
 */

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { importFromNexosFile, loadAccounts, saveAccounts } from './account-store.js';
import { syncAccount } from '../sync-account.js';
import config from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 触发注册脚本
export function triggerRegistration(count) {
  const scriptPath = path.resolve(__dirname, '..', config.registrar.scriptPath);
  const registerCount = count || config.registrar.registerCount;

  console.log(`[注册器] 触发注册 ${registerCount} 个账号，脚本: ${scriptPath}`);

  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      REGISTER_COUNT: String(registerCount),
    };

    const child = spawn('python', [scriptPath], {
      env,
      cwd: path.dirname(scriptPath),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data) => {
      const text = data.toString();
      stdout += text;
      // 实时输出日志
      process.stdout.write(`[注册器-stdout] ${text}`);
    });

    child.stderr.on('data', (data) => {
      const text = data.toString();
      stderr += text;
      process.stderr.write(`[注册器-stderr] ${text}`);
    });

    child.on('close', (code) => {
      if (code === 0) {
        console.log(`[注册器] 脚本执行完成 (exit: ${code})`);
        resolve({ stdout, stderr, code });
      } else {
        console.error(`[注册器] 脚本执行失败 (exit: ${code})`);
        reject(new Error(`注册脚本退出码: ${code}\n${stderr}`));
      }
    });

    child.on('error', (err) => {
      reject(new Error(`无法启动注册脚本: ${err.message}`));
    });
  });
}

// 从源文件导入新账号并同步模型映射
export async function importAccounts() {
  const sourcePath = path.resolve(__dirname, '..', config.registrar.accountsSourcePath);
  console.log(`[注册器] 从 ${sourcePath} 导入账号...`);

  const imported = await importFromNexosFile(sourcePath);
  console.log(`[注册器] 导入了 ${imported} 个新账号`);

  if (imported > 0) {
    // 对新导入的账号同步模型映射
    const accounts = loadAccounts();
    let synced = 0;

    for (const account of accounts) {
      // 跳过已有映射的账号
      if (Object.keys(account.modelMapping || {}).length > 0 && account.chatId) continue;
      if (account.status !== 'active') continue;

      try {
        const { chatId, modelMapping } = await syncAccount(account);
        account.chatId = chatId;
        account.modelMapping = modelMapping;
        account.lastCheck = new Date().toISOString();
        synced++;
        console.log(`[注册器] ${account.email} 模型同步成功 (${Object.keys(modelMapping).length} 个模型)`);
      } catch (err) {
        console.error(`[注册器] ${account.email} 模型同步失败: ${err.message}`);
        account.status = 'error';
      }
    }

    await saveAccounts(accounts);
    console.log(`[注册器] 模型同步完成: ${synced} 个账号`);
  }

  return imported;
}
