/**
 * Bearer Token 鉴权中间件
 */

import config from '../config.js';

export function authMiddleware(req, res, next) {
  // 鉴权未启用时直接放行
  if (!config.auth.enabled) {
    return next();
  }

  // 无配置 key 时跳过鉴权（开发模式）
  const apiKeys = config.auth.apiKeys;
  if (!apiKeys || apiKeys.length === 0) {
    return next();
  }

  const authHeader = req.headers['authorization'];
  if (!authHeader) {
    return res.status(401).json({
      error: {
        message: '缺少 Authorization 头',
        type: 'auth_error',
        code: 'missing_api_key',
      },
    });
  }

  // 支持 "Bearer <key>" 格式
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;

  if (!apiKeys.includes(token)) {
    return res.status(401).json({
      error: {
        message: 'API Key 无效',
        type: 'auth_error',
        code: 'invalid_api_key',
      },
    });
  }

  next();
}
