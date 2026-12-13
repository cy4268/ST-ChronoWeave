/**
 * 双轨大模型调用网关（跟随主 API generateRaw / 独立 OpenAI 兼容服务端转发）与鲁棒 JSON 提取器。
 *
 * 工程防坑：
 * 1. 独立副 API 走酒馆服务端 `/api/backends/chat-completions/generate` 代理转发，零浏览器 CORS 风险；
 * 2. 请求体显式携带 `tool_choice: 'none'`，防止第三方酒馆脚本拦截 `window.fetch` 并塞入合成工具；
 * 3. JSON 提取器自动剥离 `<think>` 推理链并按括号栈平衡扫描，兼容 DeepSeek-R1/Claude/Gemini 等带思维链输出。
 */

import { getHostContext } from './host.js';
import { getSettings } from './settings.js';

export const ST_BACKEND_GENERATE_URL = '/api/backends/chat-completions/generate';
export const ST_BACKEND_STATUS_URL = '/api/backends/chat-completions/status';

let testCompletionOverride = null;

/**
 * 供单元测试与离线预览注入确定性模拟模型响应。
 */
export function setLlmCompletionOverride(fn) {
  testCompletionOverride = fn;
}

/**
 * 规范化 OpenAI 兼容 Base URL：
 * - 自动剥离末尾误填的 `/chat/completions` 或 `/models`；
 * - 纯域名（无路径）自动补齐 `/v1`；
 * - 已带自定义路径（如 `/api/v1`、`/v2`）保持原样。
 */
export function normalizeOpenAiBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed.replace(/\/chat\/completions$/i, '');
  }
  if (/\/models$/i.test(trimmed)) {
    return trimmed.replace(/\/models$/i, '');
  }
  if (/^https?:\/\/[^/?#]+$/i.test(trimmed)) {
    return `${trimmed}/v1`;
  }
  return trimmed;
}

/**
 * 生成备选的 `/v1` 切换地址（用于部分反代未挂载 `/v1` 或挂载在根路径时的自动重试）。
 */
export function alternateOpenAiBaseUrl(normalizedUrl) {
  const clean = String(normalizedUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  return /\/v1$/i.test(clean) ? clean.replace(/\/v1$/i, '') : `${clean}/v1`;
}

/**
 * 从各类 OpenAI 兼容反代（OneAPI / NewAPI / OpenRouter / Ollama / vLLM）响应体中提取去重排序的模型 ID 列表。
 */
export function extractModelIdsFromPayload(payload) {
  if (!payload) return [];
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];

  const seen = new Set();
  for (const item of rawList) {
    const id =
      typeof item === 'string'
        ? item.trim()
        : typeof item?.id === 'string'
          ? item.id.trim()
          : typeof item?.name === 'string'
            ? item.name.trim()
            : '';
    if (id) seen.add(id);
  }
  return Array.from(seen).sort((a, b) => a.localeCompare(b));
}

/**
 * 通过酒馆服务端 `/api/backends/chat-completions/status` 代理拉取副 API 可用模型列表（无浏览器跨域限制）。
 *
 * @param {{
 *   url: string,
 *   apiKey?: string,
 *   timeoutSec?: number,
 *   ctx?: any,
 *   fetchImpl?: typeof fetch
 * }} options
 * @returns {Promise<{ models: string[], resolvedUrl: string }>}
 */
export async function fetchSidecarModels(options) {
  const {
    url,
    apiKey = '',
    timeoutSec = 30,
    ctx = getHostContext(),
    fetchImpl = globalThis.fetch,
  } = options || {};

  const rawTrimmed = String(url || '').trim();
  if (!rawTrimmed) {
    throw new Error('请先填写副 API 接口地址');
  }
  if (!/^https?:\/\//i.test(rawTrimmed)) {
    throw new Error('副 API 接口地址需以 http:// 或 https:// 开头');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('当前运行环境不支持网络请求');
  }

  const primaryUrl = normalizeOpenAiBaseUrl(rawTrimmed);
  const firstAttempt = await tryFetchModelsAtUrl({
    baseUrl: primaryUrl,
    apiKey,
    timeoutSec,
    ctx,
    fetchImpl,
  });

  if (firstAttempt.ok && firstAttempt.models.length > 0) {
    return { models: firstAttempt.models, resolvedUrl: primaryUrl };
  }

  // SillyTavern /status 在上游 404/401 时常返回 HTTP 200 + { error: true, data: { data: [] } }，自动尝试切换 /v1 后缀重试一次
  const fallbackUrl = alternateOpenAiBaseUrl(primaryUrl);
  if (fallbackUrl && fallbackUrl !== primaryUrl) {
    const secondAttempt = await tryFetchModelsAtUrl({
      baseUrl: fallbackUrl,
      apiKey,
      timeoutSec,
      ctx,
      fetchImpl,
    });
    if (secondAttempt.ok && secondAttempt.models.length > 0) {
      return { models: secondAttempt.models, resolvedUrl: fallbackUrl };
    }
  }

  if (firstAttempt.ok && firstAttempt.models.length === 0) {
    throw new Error('接口连通但返回的模型列表为空，请直接在输入框手填模型名称');
  }

  throw new Error(
    firstAttempt.errorMessage || '拉取模型失败：请核对接口地址与密钥是否正确，或该渠道未开放 /models 列表接口',
  );
}

async function tryFetchModelsAtUrl({ baseUrl, apiKey, timeoutSec, ctx, fetchImpl }) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, Math.max(5, Number(timeoutSec) || 30) * 1000);

  try {
    const headers = {
      'Content-Type': 'application/json',
      ...(typeof ctx?.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
    };

    const resp = await fetchImpl(ST_BACKEND_STATUS_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        chat_completion_source: 'openai',
        reverse_proxy: baseUrl,
        proxy_password: String(apiKey || '').trim(),
      }),
      signal: ctrl.signal,
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return {
        ok: false,
        models: [],
        errorMessage: `拉取模型失败 (HTTP ${resp.status})${errText ? `: ${errText.slice(0, 120)}` : ''}`,
      };
    }

    const data = await resp.json().catch(() => null);
    const models = extractModelIdsFromPayload(data);
    // 注意：ST /status 失败时返回 { error: true, data: { data: [] } }
    if (data?.error && models.length === 0) {
      return {
        ok: false,
        models: [],
        errorMessage: typeof data.message === 'string' && data.message.trim()
          ? `拉取模型失败：${data.message.trim()}`
          : '',
      };
    }

    return { ok: true, models, errorMessage: '' };
  } catch (err) {
    return {
      ok: false,
      models: [],
      errorMessage: timedOut ? `拉取模型超时（超过 ${timeoutSec} 秒）` : `拉取模型异常：${err?.message || String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 调用副模型或主模型完成一次非流式结构化文本生成。
 *
 * @param {{
 *   systemPrompt: string,
 *   userPrompt: string,
 *   maxTokens?: number,
 *   temperature?: number,
 *   signal?: AbortSignal,
 *   purpose?: string
 * }} params
 * @returns {Promise<string>}
 */
export async function completeSidecarPrompt(params) {
  if (typeof testCompletionOverride === 'function') {
    return testCompletionOverride(params);
  }

  const ctx = getHostContext();
  const settings = getSettings(ctx);
  const {
    systemPrompt,
    userPrompt,
    maxTokens = settings.customApi?.maxTokens ?? 2200,
    temperature = settings.customApi?.temperature ?? 0.2,
    signal,
    purpose = '记忆推理',
  } = params;

  if (settings.apiMode === 'custom_openai') {
    const baseUrl = normalizeOpenAiBaseUrl(settings.customApi?.url);
    const model = String(settings.customApi?.model || '').trim();
    if (!baseUrl || !model) {
      throw new Error('独立副 API 尚未填写完整地址或模型名，请在织时设置中补齐或切回「跟随主 API」。');
    }
    return requestViaStBackendProxy({
      ctx,
      baseUrl,
      apiKey: settings.customApi?.apiKey || '',
      model,
      temperature,
      maxTokens,
      timeoutSec: settings.customApi?.timeoutSec ?? 60,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      signal,
      purpose,
    });
  }

  // 默认零配置轨道：跟随主 API（SillyTavern.getContext().generateRaw）
  if (!ctx || typeof ctx.generateRaw !== 'function') {
    throw new Error('当前酒馆环境未暴露 generateRaw 接口，请在设置中配置独立 OpenAI 兼容副 API。');
  }

  const rawText = await ctx.generateRaw({
    systemPrompt,
    prompt: userPrompt,
    responseLength: maxTokens,
  });
  return String(rawText ?? '').trim();
}

async function requestViaStBackendProxy({
  ctx,
  baseUrl,
  apiKey,
  model,
  temperature,
  maxTokens,
  timeoutSec,
  messages,
  signal,
  purpose,
}) {
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort();
  if (signal?.aborted) ctrl.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, Math.max(5, Number(timeoutSec) || 60) * 1000);

  try {
    const headers = {
      'Content-Type': 'application/json',
      ...(typeof ctx?.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
    };

    const body = {
      chat_completion_source: 'openai',
      reverse_proxy: baseUrl,
      proxy_password: apiKey,
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false,
      tool_choice: 'none',
      presence_penalty: 0,
      frequency_penalty: 0,
    };

    const resp = await fetch(ST_BACKEND_GENERATE_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`${purpose}请求失败 (HTTP ${resp.status}): ${errText.slice(0, 160)}`);
    }

    const data = await resp.json();
    const content =
      data?.choices?.[0]?.message?.content ??
      data?.content ??
      (typeof data === 'string' ? data : '');

    return String(content || '').trim();
  } catch (err) {
    if (timedOut) {
      throw new Error(`${purpose}超时（超过 ${timeoutSec} 秒）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * 从模型回复中安全提取首个合法 JSON 对象（兼容思维链块、Markdown 围栏及前后寒暄文本）。
 */
export function parseLooseJsonObject(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;

  // 1. 剥离推理模型的思维链
  let cleaned = rawText
    .replace(/<(?:think|thinking)(?:\s[^>]*)?>[\s\S]*?<\/(?:think|thinking)>/gi, '')
    .trim();

  // 2. 若整段就是合法 JSON 直接返回
  try {
    const direct = JSON.parse(cleaned);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  } catch {
    // 继续尝试代码块与括号平衡提取
  }

  // 3. 优先检查 ```json ... ``` 代码块
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      const fenced = JSON.parse(fenceMatch[1].trim());
      if (fenced && typeof fenced === 'object' && !Array.isArray(fenced)) return fenced;
    } catch {
      // 回落到括号栈扫描
    }
  }

  // 4. 括号栈平衡提取第一个完整 { ... }
  const start = cleaned.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const candidate = cleaned.slice(start, i + 1);
        try {
          const parsed = JSON.parse(candidate);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
          }
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}
