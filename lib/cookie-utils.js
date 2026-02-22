/**
 * Cookie 工具函数：解析过期时间、判断有效性、登录刷新
 */

import https from 'https';

const BASE_URL = 'https://workspace.nexos.ai';

// 通用 HTTPS GET 请求
export function httpsGet(urlStr, cookies) {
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

// 通用 HTTPS POST 请求
export function httpsPost(urlStr, data, cookies, contentType = 'application/json') {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const body = typeof data === 'string' ? data : JSON.stringify(data);
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': contentType,
          'content-length': Buffer.byteLength(body),
          cookie: cookies || '',
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
        },
      },
      (res) => {
        let responseBody = '';
        // 收集 Set-Cookie 头
        const setCookies = res.headers['set-cookie'] || [];
        res.on('data', (chunk) => (responseBody += chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: responseBody, headers: res.headers, setCookies })
        );
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy();
      reject(new Error('请求超时'));
    });
    req.write(body);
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

// 通过 Ory Kratos 登录流程刷新 cookie
export async function refreshCookies(account) {
  console.log(`[Cookie刷新] 开始刷新 ${account.email}...`);

  // 1. 初始化登录流程
  const initRes = await httpsGet(
    `${BASE_URL}/self-service/login/browser`,
    ''
  );

  // 从响应头提取 csrf token 和 flow id
  let flowId = null;
  let csrfToken = null;
  let initCookies = '';

  // 收集 Set-Cookie
  const setCookieHeaders = initRes.headers['set-cookie'] || [];
  initCookies = setCookieHeaders.map((c) => c.split(';')[0]).join('; ');

  // 从响应体或重定向中提取 flow id
  try {
    const bodyData = JSON.parse(initRes.body);
    flowId = bodyData.id;
    // 从 ui.nodes 中提取 csrf_token
    if (bodyData.ui && bodyData.ui.nodes) {
      for (const node of bodyData.ui.nodes) {
        if (node.attributes && node.attributes.name === 'csrf_token') {
          csrfToken = node.attributes.value;
          break;
        }
      }
    }
  } catch {
    // 尝试从 URL 中提取 flow id
    const flowMatch = initRes.body.match(/flow=([a-f0-9-]+)/);
    if (flowMatch) flowId = flowMatch[1];
  }

  if (!flowId) {
    throw new Error('无法获取登录 flow ID');
  }

  // 2. 提交登录凭证
  const loginPayload = {
    method: 'password',
    identifier: account.email,
    password: account.password,
    csrf_token: csrfToken || '',
  };

  const loginRes = await httpsPost(
    `${BASE_URL}/self-service/login?flow=${flowId}`,
    loginPayload,
    initCookies
  );

  // 3. 收集新 cookie
  const loginSetCookies = loginRes.headers['set-cookie'] || [];
  if (loginSetCookies.length === 0 && loginRes.status >= 400) {
    throw new Error(`登录失败: HTTP ${loginRes.status} - ${loginRes.body.substring(0, 200)}`);
  }

  // 合并所有 cookie
  const cookieMap = new Map();

  // 解析原始 cookie
  for (const part of (account.cookies || '').split('; ')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx > 0) {
      cookieMap.set(part.substring(0, eqIdx), part.substring(eqIdx + 1));
    }
  }

  // 用新 cookie 覆盖
  for (const sc of [...setCookieHeaders, ...loginSetCookies]) {
    const cookiePart = sc.split(';')[0];
    const eqIdx = cookiePart.indexOf('=');
    if (eqIdx > 0) {
      cookieMap.set(cookiePart.substring(0, eqIdx), cookiePart.substring(eqIdx + 1));
    }
  }

  const newCookies = Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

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
