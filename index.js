import express from 'express';
import axios from 'axios';
import FormData from 'form-data';
import config from './config.js';
import { authMiddleware } from './lib/auth.js';
import { nextAccount, reportSuccess, reportFailure, getPoolStats, getAvailableModels } from './lib/account-pool.js';
import { loadAccounts, updateAccount, removeAccount, addAccount } from './lib/account-store.js';
import { importAccounts, triggerRegistration } from './lib/registrar.js';
import { startScheduler, runHealthCheck } from './lib/scheduler.js';
import { refreshCookies } from './lib/cookie-utils.js';
import { syncAccount } from './sync-account.js';

const app = express();
app.use(express.json());

// 所有 /v1/ 和 /admin/ 路由启用鉴权
app.use('/v1', authMiddleware);
app.use('/admin', authMiddleware);

// ==================== OpenAI 兼容接口 ====================

// /v1/models — 动态聚合活跃账号的模型列表
app.get('/v1/models', (req, res) => {
  const models = getAvailableModels();
  res.json({ object: 'list', data: models });
});

// 图片代理接口
app.get('/v1/files/:chatId/:fileId/download', async (req, res) => {
  try {
    const { chatId, fileId } = req.params;
    console.log(`\n=== 文件下载请求 ===`);
    console.log(`Chat ID: ${chatId}, File ID: ${fileId}`);

    // 用任意活跃账号的 cookie 下载
    const account = nextAccount();
    if (!account) {
      return res.status(503).json({ error: '无可用账号' });
    }

    const cookies = account.cookies.replace(/[\r\n]/g, '').trim();
    const fileUrl = `${config.nexos.baseUrl}/api/chat/${chatId}/files/${fileId}/download`;

    const response = await axios.get(fileUrl, {
      headers: {
        accept: '*/*',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'cache-control': 'no-cache',
        referer: `${config.nexos.baseUrl}/chat/${chatId}`,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
        cookie: cookies,
      },
      responseType: 'stream',
    });

    if (response.headers['content-type']) res.setHeader('Content-Type', response.headers['content-type']);
    if (response.headers['content-length']) res.setHeader('Content-Length', response.headers['content-length']);
    if (response.headers['content-disposition']) res.setHeader('Content-Disposition', response.headers['content-disposition']);

    response.data.pipe(res);
    console.log('文件下载成功');
  } catch (error) {
    console.error('\n=== 文件下载错误 ===');
    console.error('错误:', error.message);
    res.status(error.response?.status || 500).json({
      error: { message: error.message, type: 'file_download_error' },
    });
  }
});

// /v1/chat/completions — 核心聊天接口（多账号轮询）
app.post('/v1/chat/completions', async (req, res) => {
  try {
    console.log('\n=== 新聊天请求 ===');
    const { messages, model, temperature = 1, max_tokens = 128000, stream = false } = req.body;

    const requestedModel = model || 'claude-sonnet-4-6';

    // 从账号池获取下一个可用账号
    const account = nextAccount(requestedModel);
    if (!account) {
      console.error('无可用账号');
      return res.status(503).json({
        error: { message: '无可用账号，请稍后重试或添加新账号', type: 'service_unavailable' },
      });
    }

    const cookies = account.cookies.replace(/[\r\n]/g, '').trim();
    const chatId = req.headers['x-nexos-chat-id'] || req.body.chat_id || account.chatId;
    const handlerId = (account.modelMapping || {})[requestedModel];

    if (!handlerId) {
      console.error(`模型 '${requestedModel}' 在账号 ${account.email} 的映射中不存在`);
      return res.status(400).json({
        error: { message: `模型 '${requestedModel}' 不可用`, type: 'invalid_model' },
      });
    }

    console.log(`使用账号: ${account.email}`);
    console.log(`模型: ${requestedModel}, Handler: ${handlerId}`);
    console.log(`Chat ID: ${chatId}`);

    // 提取最后一条用户消息
    const lastUserMessage = messages.filter((m) => m.role === 'user').pop();
    if (!lastUserMessage) {
      return res.status(400).json({ error: '没有用户消息' });
    }

    // 根据模型调整 max_tokens
    let adjustedMaxTokens = max_tokens;
    if (requestedModel.toLowerCase().includes('gemini') && max_tokens > 65536) {
      adjustedMaxTokens = 65536;
    }

    // 获取对话历史的最新消息 ID
    let lastMessageId = null;
    const disableHistory = process.env.DISABLE_HISTORY === 'true' || req.body.disable_history === true;

    if (!disableHistory) {
      try {
        const historyResponse = await axios.get(
          `${config.nexos.baseUrl}/api/chat/${chatId}/history?offset=0`,
          {
            headers: {
              accept: '*/*',
              'content-type': 'application/json',
              referer: `${config.nexos.baseUrl}/chat/${chatId}`,
              'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
              cookie: cookies,
            },
          }
        );

        if (historyResponse.data?.items?.length > 0) {
          lastMessageId = historyResponse.data.items[0].id;
        }
      } catch (historyError) {
        console.warn('获取历史记录失败:', historyError.message);
      }
    }

    // 构建 nexos.ai 请求
    const formData = new FormData();
    formData.append('action', 'chat_completion');
    formData.append('chatId', chatId);

    const nexosData = {
      handler: { id: handlerId, type: 'model', fallbacks: true },
      user_message: { text: lastUserMessage.content, client_metadata: {}, files: [] },
      advanced_parameters: {},
      functionalityHeader: 'chat',
      tools: { web_search: { enabled: false }, deep_research: { enabled: false }, code_interpreter: { enabled: true } },
      enabled_integrations: [],
      chat: {},
    };

    if (req.body.max_tokens && adjustedMaxTokens) {
      nexosData.advanced_parameters.max_completion_tokens = adjustedMaxTokens;
    }
    if (temperature !== undefined && temperature !== 1) {
      nexosData.advanced_parameters.temperature = temperature;
    }
    if (lastMessageId) {
      nexosData.chat.last_message_id = lastMessageId;
    }

    formData.append('data', JSON.stringify(nexosData));

    // 发送请求
    const response = await axios.post(
      `${config.nexos.baseUrl}/api/chat/${chatId}`,
      formData,
      {
        headers: {
          ...formData.getHeaders(),
          accept: '*/*',
          'cache-control': 'no-cache',
          origin: config.nexos.baseUrl,
          referer: `${config.nexos.baseUrl}/chat/${chatId}`,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
          cookie: cookies,
        },
        responseType: stream ? 'stream' : 'json',
        validateStatus: () => true,
      }
    );

    console.log('响应状态:', response.status);

    // 读取响应数据
    let responseData = response.data;
    if (Buffer.isBuffer(responseData)) {
      responseData = responseData.toString('utf-8');
    } else if (responseData && typeof responseData === 'object' && responseData.read) {
      const chunks = [];
      for await (const chunk of responseData) {
        chunks.push(chunk);
      }
      responseData = Buffer.concat(chunks).toString('utf-8');
    }

    // 非 200 响应处理
    if (response.status !== 200) {
      console.error(`Nexos API 错误: ${response.status}`);
      await reportFailure(account.email);

      let parsedError;
      try {
        parsedError = typeof responseData === 'string' ? JSON.parse(responseData) : responseData;
      } catch {
        parsedError = responseData;
      }

      return res.status(response.status).json({
        error: {
          message: `Nexos API 返回 ${response.status}: ${response.statusText}`,
          type: 'nexos_api_error',
          details: parsedError,
        },
      });
    }

    // 请求成功，重置错误计数
    await reportSuccess(account.email);

    const serverHost = req.get('host') || `${config.server.host}:${config.server.port}`;

    if (stream) {
      // 流式响应
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      const lines = responseData.split('\n');
      let chunksSent = 0;
      let fileMapping = {};
      let textBuffer = '';

      for (const line of lines) {
        if (line.startsWith('data: ') && !line.includes('[DONE]')) {
          try {
            const jsonData = JSON.parse(line.substring(6));

            // 提取文件映射
            if (jsonData.tool_result?.result?.results) {
              for (const result of jsonData.tool_result.result.results) {
                if (result.files?.files) {
                  for (const file of result.files.files) {
                    if (file.name && file.file_uuid) {
                      fileMapping[file.name] = file.file_uuid;
                    }
                  }
                }
              }
            }

            if (jsonData.content?.text && jsonData.content_type === 'text') {
              textBuffer += jsonData.content.text;

              const hasCompleteImageLink = /!\[([^\]]*)\]\(sandbox:\/mnt\/output-data\/[^)]+\)/.test(textBuffer);
              const hasIncompleteImageLink = /!\[([^\]]*)\]\(sandbox:\/mnt\/output-data\/[^)]*$/.test(textBuffer);

              if (hasCompleteImageLink || (!hasIncompleteImageLink && textBuffer.length > 0)) {
                let processedText = replaceImageLinks(textBuffer, chatId, serverHost, fileMapping);

                if (processedText) {
                  const openaiChunk = {
                    id: `chatcmpl-${generateMessageId()}`,
                    object: 'chat.completion.chunk',
                    created: Math.floor(Date.now() / 1000),
                    model: model || 'nexos-chat',
                    choices: [{ index: 0, delta: { content: processedText }, finish_reason: null }],
                  };
                  res.write(`data: ${JSON.stringify(openaiChunk)}\n\n`);
                  chunksSent++;
                }
                textBuffer = '';
              }
            }
          } catch {
            // 忽略解析错误
          }
        }
      }

      // 发送缓冲区剩余文本
      if (textBuffer.length > 0) {
        const processedText = replaceImageLinks(textBuffer, chatId, serverHost, fileMapping);
        if (processedText) {
          const openaiChunk = {
            id: `chatcmpl-${generateMessageId()}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: model || 'nexos-chat',
            choices: [{ index: 0, delta: { content: processedText }, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(openaiChunk)}\n\n`);
          chunksSent++;
        }
      }

      console.log(`流式发送 ${chunksSent} 个 chunk`);
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      // 非流式响应
      const lines = responseData.split('\n');
      let fullText = '';
      let fileMapping = {};

      for (const line of lines) {
        if (line.startsWith('data: ') && !line.includes('[DONE]')) {
          try {
            const jsonData = JSON.parse(line.substring(6));

            if (jsonData.tool_result?.result?.results) {
              for (const result of jsonData.tool_result.result.results) {
                if (result.files?.files) {
                  for (const file of result.files.files) {
                    if (file.name && file.file_uuid) {
                      fileMapping[file.name] = file.file_uuid;
                    }
                  }
                }
              }
            }

            if (jsonData.content?.text !== undefined && jsonData.content_type === 'text' && jsonData.content.text) {
              fullText += jsonData.content.text;
            }
          } catch {
            // 忽略解析错误
          }
        }
      }

      const processedText = replaceImageLinks(fullText, chatId, serverHost, fileMapping);

      res.json({
        id: `chatcmpl-${generateMessageId()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: model || 'nexos-chat',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: processedText || 'No response' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    }
  } catch (error) {
    console.error('\n=== 请求错误 ===');
    console.error('错误:', error.message);

    res.status(500).json({
      error: { message: error.message, type: 'api_error', details: error.response?.data },
    });
  }
});

// 创建新对话
app.post('/v1/chat/create', async (req, res) => {
  try {
    const account = nextAccount();
    if (!account) {
      return res.status(503).json({ error: '无可用账号' });
    }

    const cookies = account.cookies.replace(/[\r\n]/g, '').trim();
    const response = await axios.get(`${config.nexos.baseUrl}/chat.data`, {
      headers: {
        accept: '*/*',
        referer: `${config.nexos.baseUrl}/`,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
        cookie: cookies,
      },
      maxRedirects: 0,
      validateStatus: (status) => status === 302 || status < 400,
    });

    const responseData = JSON.stringify(response.data);
    const chatIdMatch = responseData.match(/\/chat\/([a-f0-9-]{36})/);

    if (chatIdMatch?.[1]) {
      res.json({
        success: true,
        chatId: chatIdMatch[1],
        account: account.email,
        url: `${config.nexos.baseUrl}/chat/${chatIdMatch[1]}`,
      });
    } else {
      res.status(500).json({ error: '无法从响应中提取 chat ID' });
    }
  } catch (error) {
    res.status(500).json({ error: { message: error.message, type: 'api_error' } });
  }
});

// ==================== Admin 管理接口 ====================

// 查看账号池状态
app.get('/admin/accounts', (req, res) => {
  const accounts = loadAccounts().map((a) => ({
    email: a.email,
    status: a.status,
    balance: a.balance,
    errorCount: a.errorCount,
    lastCheck: a.lastCheck,
    createdAt: a.createdAt,
    chatId: a.chatId,
    modelCount: Object.keys(a.modelMapping || {}).length,
  }));
  const stats = getPoolStats();
  res.json({ stats, accounts });
});

// 移除指定账号
app.delete('/admin/accounts/:email', async (req, res) => {
  const { email } = req.params;
  const removed = await removeAccount(email);
  if (removed) {
    res.json({ success: true, message: `账号 ${email} 已移除` });
  } else {
    res.status(404).json({ error: `未找到账号 ${email}` });
  }
});

// 手动刷新某账号 cookie
app.post('/admin/refresh/:email', async (req, res) => {
  const { email } = req.params;
  const accounts = loadAccounts();
  const account = accounts.find((a) => a.email === email);

  if (!account) {
    return res.status(404).json({ error: `未找到账号 ${email}` });
  }

  try {
    const newCookies = await refreshCookies(account);
    const { chatId, modelMapping } = await syncAccount({ ...account, cookies: newCookies });
    await updateAccount(email, {
      cookies: newCookies,
      chatId,
      modelMapping,
      status: 'active',
      errorCount: 0,
      lastCheck: new Date().toISOString(),
    });
    res.json({ success: true, message: `${email} 刷新成功`, modelCount: Object.keys(modelMapping).length });
  } catch (err) {
    res.status(500).json({ error: `刷新失败: ${err.message}` });
  }
});

// 手动触发注册
app.post('/admin/register', async (req, res) => {
  const count = req.body.count || config.registrar.registerCount;
  try {
    const result = await triggerRegistration(count);
    res.json({ success: true, message: `注册脚本已执行`, count });
  } catch (err) {
    res.status(500).json({ error: `注册失败: ${err.message}` });
  }
});

// 手动导入账号
app.post('/admin/import', async (req, res) => {
  try {
    const imported = await importAccounts();
    res.json({ success: true, imported });
  } catch (err) {
    res.status(500).json({ error: `导入失败: ${err.message}` });
  }
});

// 手动触发健康检查
app.post('/admin/health-check', async (req, res) => {
  try {
    await runHealthCheck();
    const stats = getPoolStats();
    res.json({ success: true, stats });
  } catch (err) {
    res.status(500).json({ error: `健康检查失败: ${err.message}` });
  }
});

// 手动同步单个账号的模型映射
app.post('/admin/sync/:email', async (req, res) => {
  const { email } = req.params;
  const accounts = loadAccounts();
  const account = accounts.find((a) => a.email === email);

  if (!account) {
    return res.status(404).json({ error: `未找到账号 ${email}` });
  }

  try {
    const { chatId, modelMapping } = await syncAccount(account);
    await updateAccount(email, { chatId, modelMapping, lastCheck: new Date().toISOString() });
    res.json({ success: true, email, modelCount: Object.keys(modelMapping).length, models: Object.keys(modelMapping) });
  } catch (err) {
    res.status(500).json({ error: `同步失败: ${err.message}` });
  }
});

// ==================== 辅助函数 ====================

function generateMessageId() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function replaceImageLinks(text, chatId, serverHost, fileMapping) {
  if (!text) return text;

  // 替换 sandbox 格式的图片链接
  let processed = text.replace(
    /!\[([^\]]*)\]\(sandbox:\/mnt\/output-data\/([^)]+)\)/g,
    (match, alt, filename) => {
      const fileUuid = fileMapping?.[filename];
      if (fileUuid) {
        return `![${alt}](http://${serverHost}/v1/files/${chatId}/${fileUuid}/download)`;
      }
      return match;
    }
  );

  // 替换直接的 nexos.ai 链接
  const nexosPattern = new RegExp(`${config.nexos.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/api/chat/([^/]+)/files/([^/]+)/download`, 'g');
  processed = processed.replace(nexosPattern, (match, cId, fileId) => {
    return `http://${serverHost}/v1/files/${cId}/${fileId}/download`;
  });

  return processed;
}

// ==================== 启动服务 ====================

app.listen(config.server.port, config.server.host, () => {
  const host = `http://${config.server.host}:${config.server.port}`;
  console.log(`\n=== nexos2api 多账号代理服务 ===`);
  console.log(`监听: ${host}`);
  console.log(`鉴权: ${config.auth.enabled ? '已启用' : '未启用'}`);

  const stats = getPoolStats();
  console.log(`账号池: 总计 ${stats.total}, 活跃 ${stats.active}, 过期 ${stats.expired}, 错误 ${stats.error}`);

  console.log(`\n端点:`);
  console.log(`  GET  ${host}/v1/models`);
  console.log(`  POST ${host}/v1/chat/completions`);
  console.log(`  POST ${host}/v1/chat/create`);
  console.log(`  GET  ${host}/admin/accounts`);
  console.log(`  POST ${host}/admin/import`);
  console.log(`  POST ${host}/admin/register`);
  console.log(`  POST ${host}/admin/refresh/:email`);
  console.log(`  POST ${host}/admin/sync/:email`);
  console.log(`  POST ${host}/admin/health-check`);
  console.log(`  DEL  ${host}/admin/accounts/:email`);

  // 启动定时任务
  startScheduler();
});
