/**
 * POST /api/name
 * 豆包 · AI 起名接口（Vercel Node Serverless Function）
 *
 * 能力：
 *  1. 调用火山方舟 Responses API，SSE 流式把起名结果推给浏览器；
 *  2. 生成结束后，把「用户需求 + 名字方案 + 使用的模型」写入 Supabase；
 *  3. 所有密钥/地址全部来自环境变量，源码中不出现任何明文密钥。
 *
 * 环境变量（Vercel → Settings → Environment Variables，或本地 .env）：
 *  DOUBAO_API_KEY   必填，火山方舟（豆包）API Key；兼容旧名 ARK_API_KEY
 *  SUPABASE_URL     必填，形如 https://xxxx.supabase.co
 *  SUPABASE_ANON_KEY 必填，Supabase anon / publishable key；若配置了
 *                    SUPABASE_SERVICE_ROLE_KEY 则优先使用它（绕过 RLS）
 *  ARK_MODEL        选填，默认 doubao-seed-2-1-lite-260915
 *  ARK_ENDPOINT     选填，默认 https://ark.cn-beijing.volces.com/api/v3/responses
 *  ARK_WEB_SEARCH   选填，"true" 开启联网检索（默认 true），"false" 关闭
 *  SUPABASE_TABLE   选填，默认 naming_records
 */

import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

/* ------------------------------- 配置区 ------------------------------- */

const ARK_ENDPOINT =
  process.env.ARK_ENDPOINT || 'https://ark.cn-beijing.volces.com/api/v3/responses';
const ARK_MODEL = process.env.ARK_MODEL || 'doubao-seed-2-1-lite-260915';
const ENABLE_WEB_SEARCH = String(process.env.ARK_WEB_SEARCH ?? 'false') === 'true';
// 思考模式：disabled 时首字约 1s；enabled/auto 时首字可达 30s+，不适合流式起名
const THINKING = String(process.env.DOUBAO_THINKING || 'disabled').toLowerCase();
const TABLE = process.env.SUPABASE_TABLE || 'naming_records';

// 兼容两套命名：新的 DOUBAO_API_KEY 优先，旧的 ARK_API_KEY 兜底
const ARK_API_KEY = process.env.DOUBAO_API_KEY || process.env.ARK_API_KEY || '';
// 有 service_role 就用它（绕过 RLS）；只有 anon key 时依赖表上的 insert 策略
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '';
const USING_ANON_KEY = !process.env.SUPABASE_SERVICE_ROLE_KEY && Boolean(process.env.SUPABASE_ANON_KEY);

const MAX_REQUIREMENT_LEN = 600;
const MAX_SURNAME_LEN = 4;
const UPSTREAM_TIMEOUT_MS = 55_000;

/* ------------------------------ 工具函数 ------------------------------ */

const clean = (v, max) =>
  typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '';

/** 构造给模型的提示词：固定 Markdown 结构，便于前端稳定渲染 */
function buildPrompt({ surname, gender, style, requirement }) {
  const lines = [
    '你是一位精通中文姓名学、音韵学与传统文化典故的资深起名顾问，同时了解当下年轻人的审美偏好。',
    '',
    '【用户需求】',
    `- 姓氏：${surname || '未指定（请给出 2~3 个常见姓氏的搭配示例，或使用通用姓名）'}`,
    `- 性别倾向：${gender || '中性 / 未指定'}`,
    `- 风格偏好：${style || '温润、有文化感'}`,
    `- 补充要求：${requirement || '无'}`,
    '',
    '【输出要求】',
    '1. 严格给出 3 组完整的姓名方案，不要多也不要少；',
    '2. 与姓氏连读要通顺、无歧义、无不雅谐音，避免过度生僻字与烂大街的网红名；',
    '3. 名字需能落到具体典故、意象或字义，寓意解释要具体，不要空话套话；',
    '4. 用户写明的禁用字、禁忌与硬性条件必须 100% 执行，输出前逐字自查一遍，命中就立即换字；',
    '5. 严格按下面 Markdown 模板输出，不要输出开场白、结语、编号解释、代码块或任何模板外的内容；',
    '6. 每组的一级标题必须是「序号. 真实姓名」，即把模板里的「姓名」两个字直接替换成你起的名字（例：### 1. 林溪月），不要只写「### 1. 姓名」；',
    '',
    '### 1. 姓名',
    '- **拼音**：Zhang Zhiyuan',
    '- **用字解析**：逐字解释本义、引申义与搭配逻辑（60~100 字）',
    '- **寓意**：结合典故/意象说明寄托的期望与气质（80~120 字）',
    '- **音律与实用度**：声调平仄、口播顺口度、重名率与适用场景（40~80 字）',
    '',
    '### 2. 姓名',
    '- **拼音**：…',
    '- **用字解析**：…',
    '- **寓意**：…',
    '- **音律与实用度**：…',
    '',
    '### 3. 姓名',
    '- **拼音**：…',
    '- **用字解析**：…',
    '- **寓意**：…',
    '- **音律与实用度**：…',
  ];
  return lines.join('\n');
}

/** 极简 SSE 读取器：把上游字节流切成一个个事件块 */
async function* iterateSSE(body) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (block.trim()) yield block;
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) yield buffer;
}

/** 从事件块里取出 data 字段并解析 JSON */
function parseEventBlock(block) {
  const dataLines = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  const raw = dataLines.join('\n').trim();
  if (!raw || raw === '[DONE]') return { done: raw === '[DONE]' };
  try {
    return { data: JSON.parse(raw) };
  } catch {
    return {};
  }
}

/**
 * 只取出「正文增量」。
 * 注意：Seed 系列会先流式吐 reasoning（思考摘要）事件，其类型也是 *.delta，
 * 若不加类型判断会把思考过程当成起名结果推给用户，必须严格过滤。
 */
function extractDelta(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const type = String(obj.type || '');

  if (type === 'response.output_text.delta') {
    return typeof obj.delta === 'string' ? obj.delta : '';
  }
  if (type === 'response.content_part.delta' && obj.part?.type === 'output_text') {
    return obj.part.text || '';
  }
  if (type) return ''; // reasoning / tool_call / 生命周期事件一律丢弃

  // 兼容 chat/completions 风格（无 type 字段时）
  return obj.choices?.[0]?.delta?.content || '';
}

/** 消费一路 SSE 流：把正文增量交给 onDelta，同时收集 usage 与错误 */
async function consumeStream(upstream, onDelta, shouldStop) {
  let text = '';
  let usage = null;
  let finished = false;
  let errorMessage = '';

  for await (const block of iterateSSE(upstream.body)) {
    if (shouldStop && shouldStop()) break;
    const { data, done } = parseEventBlock(block);
    if (done) {
      finished = true;
      break;
    }
    if (!data) continue;

    const type = String(data.type || '');
    if (data.usage) usage = data.usage;
    if (data.response?.usage) usage = data.response.usage;

    if (type === 'error' || type === 'response.error') {
      errorMessage = data.error?.message || data.message || '模型返回错误';
      break;
    }

    const delta = extractDelta(data);
    if (delta) {
      text += delta;
      onDelta(delta);
    }

    if (type === 'response.completed' || type === 'response.done') finished = true;
  }

  const toolError = /web search|tool|function call/i.test(errorMessage);
  return { text, usage, finished, errorMessage, toolError };
}

/** 调用方舟一次；withTools=false 用于联网检索不可用时的降级重试 */
async function callArk({ prompt, withTools, signal }) {
  const payload = {
    model: ARK_MODEL,
    stream: true,
    input: [
      {
        role: 'user',
        content: [{ type: 'input_text', text: prompt }],
      },
    ],
  };
  if (['disabled', 'enabled', 'auto'].includes(THINKING)) {
    payload.thinking = { type: THINKING };
  }
  if (withTools) {
    payload.tools = [{ type: 'web_search', max_keyword: 3 }];
  }

  return fetch(ARK_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ARK_API_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(payload),
    signal,
  });
}

/* --------------------------- Supabase 落库 --------------------------- */

async function saveRecord({ surname, gender, style, requirement, prompt, result, usage, durationMs }) {
  const url = process.env.SUPABASE_URL;
  const key = SUPABASE_KEY;
  if (!url || !key) {
    return {
      saved: false,
      warning: '未配置 SUPABASE_URL / SUPABASE_ANON_KEY，本次结果未入库',
    };
  }

  try {
    const supabase = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // 自己生成 request_id：anon key + 仅 insert 策略时无法 SELECT 回读自增 id，
    // 用 uuid 作为对外可见的记录标识，两种密钥都能工作。
    const requestId = crypto.randomUUID();
    const payload = {
      request_id: requestId,
      surname: surname || null,
      gender: gender || null,
      style: style || null,
      requirement: requirement || null,
      prompt,
      result_text: result,
      model: ARK_MODEL,
      token_usage: usage || null,
      duration_ms: durationMs,
    };

    let { error } = await supabase.from(TABLE).insert(payload);

    // 旧表结构兜底：若库里还没有 request_id 列，去掉该字段重试一次
    if (error && isMissingColumn(error, 'request_id')) {
      console.warn('[supabase] request_id 列不存在，改用旧表结构写入');
      const { request_id, ...legacy } = payload;
      const retry = await supabase.from(TABLE).insert(legacy);
      error = retry.error;
      if (!error) return { saved: true, recordId: null };
    }

    if (error) throw error;

    if (USING_ANON_KEY) {
      console.log('[supabase] inserted with anon key (RLS insert policy in effect)');
    }
    return { saved: true, recordId: requestId };
  } catch (err) {
    console.error('[supabase] insert failed:', err?.message || err);
    const hint =
      USING_ANON_KEY && /row-level security|permission|policy/i.test(err?.message || '')
        ? '（若使用 anon key，请在 Supabase 执行 supabase.sql 中的 insert 策略）'
        : '';
    return { saved: false, warning: `入库失败：${err?.message || 'unknown error'}${hint}` };
  }
}

/* ------------------------------- 入口 ------------------------------- */

export default async function handler(req, res) {
  if (req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      service: 'ai-naming',
      model: ARK_MODEL,
      endpoint: '/api/name',
      method: 'POST',
    });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, GET');
    return json(res, 405, { error: '仅支持 POST 请求' });
  }

  const body = typeof req.body === 'string' ? safeParse(req.body) : req.body || {};
  const surname = clean(body.surname, MAX_SURNAME_LEN);
  const gender = clean(body.gender, 16);
  const style = clean(body.style, 32);
  const requirement = clean(body.requirement, MAX_REQUIREMENT_LEN);

  if (!surname && !requirement) {
    return json(res, 400, { error: '请至少填写姓氏或起名需求' });
  }

  if (!ARK_API_KEY) {
    return json(res, 500, {
      error: '服务端缺少 DOUBAO_API_KEY 环境变量（也兼容 ARK_API_KEY）',
    });
  }

  /* ---------- 建立 SSE 通道 ---------- */
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const startedAt = Date.now();
  let closed = false;
  const write = (event, data) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(': ping\n\n');
  }, 15_000);

  res.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(timer);
    if (!res.writableEnded) controller.abort();
  });

  const prompt = buildPrompt({ surname, gender, style, requirement });
  write('start', { model: ARK_MODEL, webSearch: ENABLE_WEB_SEARCH, at: Date.now() });

  const consume = (upstream) =>
    consumeStream(upstream, (t) => write('delta', { text: t }), () => closed);

  try {
    let upstream = await callArk({ prompt, withTools: ENABLE_WEB_SEARCH, signal: controller.signal });

    // 联网检索无权限/参数不被接受时，自动降级为纯模型生成，避免整体失败
    if (!upstream.ok && ENABLE_WEB_SEARCH && upstream.status < 500 && upstream.status !== 429) {
      const detail = await upstream.text().catch(() => '');
      console.warn('[ark] first call rejected, retry without tools:', upstream.status, detail.slice(0, 200));
      upstream = await callArk({ prompt, withTools: false, signal: controller.signal });
    }

    if (!upstream.ok || !upstream.body) {
      const detail = await upstream.text().catch(() => '');
      throw new Error(`方舟接口返回 ${upstream.status}：${detail.slice(0, 300)}`);
    }

    let { text: fullText, usage, finished, errorMessage, toolError } = await consume(upstream);

    // 账号未开通 web_search 时，方舟仍回 200，但在流里下发 error 事件；
    // 此时尚未输出正文，可安全地去掉 tools 重跑一次
    if (ENABLE_WEB_SEARCH && !fullText && (toolError || errorMessage)) {
      console.warn('[ark] in-stream tool error, retry without tools:', errorMessage);
      upstream = await callArk({ prompt, withTools: false, signal: controller.signal });
      if (!upstream.ok || !upstream.body) {
        const detail = await upstream.text().catch(() => '');
        throw new Error(`方舟接口返回 ${upstream.status}：${detail.slice(0, 300)}`);
      }
      const retried = await consume(upstream);
      fullText = retried.text;
      usage = retried.usage || usage;
      finished = retried.finished;
      errorMessage = retried.errorMessage;
    }

    if (!fullText.trim()) throw new Error(errorMessage || '模型未返回有效内容，请重试');

    clearInterval(heartbeat);
    write('status', { stage: 'saving', message: '正在写入数据库…' });

    const record = await saveRecord({
      surname,
      gender,
      style,
      requirement,
      prompt,
      result: fullText,
      usage,
      durationMs: Date.now() - startedAt,
    });

    write('done', {
      ...record,
      model: ARK_MODEL,
      chars: fullText.length,
      durationMs: Date.now() - startedAt,
      usage,
      finished,
    });
  } catch (err) {
    const aborted = err?.name === 'AbortError';
    console.error('[api/name]', aborted ? 'aborted/timeout' : err?.message || err);
    if (!aborted) {
      write('error', { message: err?.message || '生成失败，请稍后重试' });
    }
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timer);
    if (!res.writableEnded) res.end();
  }
}

function safeParse(str) {
  try {
    return JSON.parse(str);
  } catch {
    return {};
  }
}

/** 判断 Supabase 报错是否属于「列不存在」 */
function isMissingColumn(error, column) {
  const code = String(error?.code || '');
  const msg = String(error?.message || '');
  return (
    (code === '42703' || code === 'PGRST204') &&
    (!column || msg.includes(column))
  );
}

/** 纯 Node 风格的 JSON 响应，便于在 Vercel 之外的任意 Node 环境本地联调 */
function json(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

/* Vercel 函数级配置：SSE 需要较长的执行时间 */
export const config = { maxDuration: 60 };
