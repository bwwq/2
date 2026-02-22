/**
 * 全局配置
 * modelMapping 已移至每账号数据中，此处只保留通用配置
 */

import dotenv from 'dotenv';
dotenv.config();

export default {
  // Nexos.ai 基础配置
  nexos: {
    baseUrl: 'https://workspace.nexos.ai',
  },

  // 服务器配置
  server: {
    port: parseInt(process.env.PORT, 10) || 3000,
    host: process.env.HOST || '0.0.0.0',
  },

  // 鉴权配置
  auth: {
    apiKeys: process.env.API_KEYS ? process.env.API_KEYS.split(',').map((k) => k.trim()) : [],
    enabled: process.env.AUTH_ENABLED !== 'false', // 默认启用
  },

  // 账号池配置
  pool: {
    maxErrorCount: parseInt(process.env.MAX_ERROR_COUNT, 10) || 3,
    minActiveAccounts: parseInt(process.env.MIN_ACTIVE_ACCOUNTS, 10) || 3,
  },

  // 定时任务配置（毫秒）
  scheduler: {
    healthCheckInterval: parseInt(process.env.HEALTH_CHECK_INTERVAL, 10) || 30 * 60 * 1000, // 30 分钟
    autoRegisterInterval: parseInt(process.env.AUTO_REGISTER_INTERVAL, 10) || 60 * 60 * 1000, // 1 小时
  },

  // 注册器配置
  registrar: {
    scriptPath: process.env.REGISTER_SCRIPT || '../../1.py',
    accountsSourcePath: process.env.ACCOUNTS_SOURCE || '../../demo/nexos_accounts.json',
    registerCount: parseInt(process.env.REGISTER_COUNT, 10) || 5,
  },
};
