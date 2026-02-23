/**
 * Cookie 工具函数：解析过期时间、判断有效性、通过浏览器刷新
 */

import axios from 'axios';
import https from 'https';

const BASE_URL = 'https://workspace.nexos.ai';
const REFRESHER_URL = process.env.REFRESHER_URL || 'http://refresher:5000';

// 通用 HTTPS GET 请求（仅供 validateCookies 使用）
function httpsGet(urlStr, cookies) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
          accept: '*/*',
          cookie: cookies,
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy();
      reject(new Error('请求超时'));
    });
    req.end();
  });
}

// 解析 session_expiry cookie 的过期时间
export function parseCookieExpiry(cookies) {
  if (!cookies) return null;

  // 从 cookie 字符串中提取 session_expiry 值
  const match = cookies.match(/session_expiry=([^;]+)/);
  if (!match) return null;

  try {
    // session_expiry 格式: base64编码的时间戳.签名
    const decoded = decodeURIComponent(match[1]);
    const [b64Timestamp] = decoded.split('.');
    const timestampStr = Buffer.from(b64Timestamp, 'base64').toString('utf8');
    const timestamp = parseInt(timestampStr, 10);
    if (isNaN(timestamp)) return null;
    return new Date(timestamp);
  } catch {
    return null;
  }
}

// 判断 cookie 是否已过期或即将过期（提前 30 分钟）
export function isExpired(account) {
  const expiry = parseCookieExpiry(account.cookies);
  if (!expiry) return true; // 无法解析视为过期
  const buffer = 30 * 60 * 1000; // 30 分钟缓冲
  return Date.now() + buffer >= expiry.getTime();
}

// 通过 refresher 服务（Camoufox 浏览器）刷新 cookie
export async function refreshCookies(account) {
  console.log(`[Cookie刷新] 开始刷新 ${account.email}（通过浏览器服务）...`);

  const res = await axios.post(
    `${REFRESHER_URL}/refresh`,
    { email: account.email, password: account.password },
    { timeout: 200000 }
  );

  if (res.data.error) {
    throw new Error(res.data.error);
  }

  const newCookies = res.data.cookies;
  if (!newCookies) {
    throw new Error('refresher 返回空 cookie');
  }

  console.log(`[Cookie刷新] ${account.email} 刷新完成，新 cookie 长度: ${newCookies.length}`);
  return newCookies;
}

// 向 nexos.ai 发简单请求验证 cookie 有效性
export async function validateCookies(cookies) {
  try {
    const res = await httpsGet(`${BASE_URL}/api/user`, cookies);
    return res.status === 200;
  } catch {
    return false;
  }
}
