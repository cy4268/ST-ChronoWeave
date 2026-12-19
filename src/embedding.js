/**
 * 原楼语义向量网关与时间线感知增量向量索引（Dense Vector Archive for Hybrid RRF Search）。
 *
 * 与传统插件只向量化「单楼压缩摘要」不同：
 * 1. 本模块直接对【每一楼（含玩家楼与 AI 楼）的清洗后原楼正文】生成语义向量，绝不因摘要漏记而丢失语义线索；
 * 2. 按 `${floor}:${swipeId}` + `contentHash` + `modelScope` 增量缓存于浏览器 IndexedDB（存储 L2 单位归一化后的 Float32Array），
 *    未改动的历史楼层永远零重复请求；切换 Swipe 或删楼时查询端自动按当前激活时间线过滤；
 * 3. 原生适配硅基流动（SiliconFlow `Qwen/Qwen3-Embedding-8B / 4B / 0.6B`、`BAAI/bge-m3`）及所有标准 OpenAI `/v1/embeddings` 兼容接口；
 * 4. 任何网络超时、额度耗尽或未填密钥均优雅静默降级回纯本地 BM25，绝不阻塞主对话。
 */

import { alternateOpenAiBaseUrl, extractModelIdsFromPayload, fetchSidecarModels, normalizeOpenAiBaseUrl } from './llm.js';
import { getActiveSwipeId } from './host.js';

/** 单批最多发送 24 条原楼文本，兼顾硅基流动/各类反代的 TPM 与请求体积上限 */
const EMBED_BATCH_SIZE = 24;
/** 单楼送入 Embedding 的最大字符数（约 3500~4500 Token，远在 Qwen3-Embedding 32K 上限内且避免超长冗余状态栏稀释语义） */
const MAX_EMBED_CHARS_PER_FLOOR = 6000;
const RETRY_DELAY_MS = 750;

export const RECOMMENDED_EMBEDDING_MODELS = Object.freeze([
  'Qwen/Qwen3-Embedding-8B',
  'Qwen/Qwen3-Embedding-4B',
  'Qwen/Qwen3-Embedding-0.6B',
  'BAAI/bge-m3',
  'Pro/BAAI/bge-m3',
  'text-embedding-3-small',
]);

let testEmbeddingOverride = null;

/**
 * 供单元测试注入确定性向量生成函数：`(texts: string[], config: any) => Promise<number[][] | Float32Array[]>`
 */
export function setEmbeddingOverrideForTests(fn) {
  testEmbeddingOverride = fn;
}

/**
 * 规范化 Embedding Base URL（自动剥离末尾误填的 `/embeddings`、`/chat/completions` 或 `/models`，纯域名补 `/v1`）。
 */
export function normalizeEmbeddingBaseUrl(rawUrl) {
  const cleaned = String(rawUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/embeddings$/i, '');
  return normalizeOpenAiBaseUrl(cleaned);
}

/**
 * 判断当前设置是否已启用并配齐可用的向量渠道。
 */
export function isEmbeddingConfigured(embeddingSettings) {
  if (!embeddingSettings || !embeddingSettings.enabled) return false;
  if (typeof testEmbeddingOverride === 'function') return true;
  const url = normalizeEmbeddingBaseUrl(embeddingSettings.url);
  const model = String(embeddingSettings.model || '').trim();
  return Boolean(url && model);
}

/**
 * 生成绑定「聊天作用域 + 渠道地址 + 模型名」的缓存隔离键，避免切换不同维度模型（如 0.6B 1024维 切 8B 4096维）时串库。
 */
export function buildVectorCacheScopeKey(scopeId, embeddingSettings) {
  const url = normalizeEmbeddingBaseUrl(embeddingSettings?.url || 'mock://local');
  const model = String(embeddingSettings?.model || 'default').trim();
  return `${scopeId}::${url}::${model}`;
}

/**
 * 对向量做原地 L2 单位归一化（归一化后两点积即等于余弦相似度 Cosine Similarity）。
 * @param {ArrayLike<number>} rawVec
 * @returns {Float32Array}
 */
export function l2NormalizeVector(rawVec) {
  const len = rawVec?.length || 0;
  const out = new Float32Array(len);
  if (len === 0) return out;

  let sumSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = Number(rawVec[i]) || 0;
    out[i] = v;
    sumSq += v * v;
  }
  if (sumSq > 1e-12) {
    const invNorm = 1 / Math.sqrt(sumSq);
    for (let i = 0; i < len; i += 1) {
      out[i] *= invNorm;
    }
  }
  return out;
}

/**
 * 计算两个等长 L2 归一化向量的余弦相似度（纯点积）。
 */
export function dotCosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length === 0 || vecA.length !== vecB.length) return -1;
  let sum = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    sum += vecA[i] * vecB[i];
  }
  return sum;
}

/**
 * 按官方模型训练规范格式化「查询侧（Query）」文本（注意：仅用于查询向量，原楼文档侧一律保持纯原文不加前缀！）：
 * - 阿里千问 `Qwen3-Embedding` 系列采用非对称指令模板 `Instruct: ...\nQuery:...`（不加时短查询词与长段落余弦分偏低）；
 * - 智源 `bge-large-zh / bge-base-zh` 系列采用官方中文检索前缀；
 * - `bge-m3` / OpenAI `text-embedding-3-*` 等对称/自带路由模型保持纯文本。
 */
export function formatQueryForEmbeddingModel(query, model = '') {
  const clean = String(query || '').trim();
  if (!clean) return ' ';
  const m = String(model || '').trim();
  if (/qwen3[-_./]*embedding/i.test(m)) {
    return `Instruct: Given a search query, retrieve relevant story dialogue passages that answer or relate to the query\nQuery:${clean}`;
  }
  if (/bge-(?:large|base|small)-zh/i.test(m)) {
    return `为这个句子生成表示以用于检索相关文章：${clean}`;
  }
  return clean;
}

/**
 * 调用硅基流动 / OpenAI 兼容 `/embeddings` 接口批量向量化文本。
 *
 * @param {string[]} texts
 * @param {{
 *   url: string,
 *   apiKey?: string,
 *   model: string,
 *   isQuery?: boolean,
 *   timeoutSec?: number,
 *   signal?: AbortSignal,
 *   fetchImpl?: typeof fetch
 * }} config
 * @returns {Promise<Float32Array[]>}
 */
export async function requestEmbeddings(texts, config) {
  if (!Array.isArray(texts) || texts.length === 0) return [];

  const model = String(config?.model || '').trim();
  const isQuery = Boolean(config?.isQuery);

  const sanitizedTexts = texts.map((t) => {
    const raw = String(t || '').trim();
    if (!raw) return ' ';
    const formatted = isQuery ? formatQueryForEmbeddingModel(raw, model) : raw;
    return formatted.length > MAX_EMBED_CHARS_PER_FLOOR
      ? formatted.slice(0, MAX_EMBED_CHARS_PER_FLOOR)
      : formatted;
  });

  if (typeof testEmbeddingOverride === 'function') {
    const mocked = await testEmbeddingOverride(sanitizedTexts, config);
    return mocked.map((v) => l2NormalizeVector(v));
  }

  const baseUrl = normalizeEmbeddingBaseUrl(config?.url);
  const apiKey = String(config?.apiKey || '').trim();
  const timeoutSec = Math.max(8, Math.min(180, Number(config?.timeoutSec) || 45));
  const fetchImpl = config?.fetchImpl || globalThis.fetch;

  if (!baseUrl) throw new Error('请先填写向量 API 接口地址（如 https://api.siliconflow.cn/v1）');
  if (!model) throw new Error('请先填写向量模型名称（如 Qwen/Qwen3-Embedding-8B）');
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持 fetch 网络请求');

  const out = [];
  for (let offset = 0; offset < sanitizedTexts.length; offset += EMBED_BATCH_SIZE) {
    const batch = sanitizedTexts.slice(offset, offset + EMBED_BATCH_SIZE);
    const batchVecs = await requestSingleEmbeddingBatch({
      baseUrl,
      apiKey,
      model,
      batch,
      timeoutSec,
      signal: config?.signal,
      fetchImpl,
    });
    out.push(...batchVecs);
  }
  return out;
}

async function requestSingleEmbeddingBatch({ baseUrl, apiKey, model, batch, timeoutSec, signal, fetchImpl }) {
  const endpoint = `${baseUrl}/embeddings`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const maxAttempts = 2;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) throw new Error('向量请求已取消');

    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutSec * 1000);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const resp = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          input: batch,
          encoding_format: 'float',
        }),
        signal: ctrl.signal,
      });

      if ((resp.status === 429 || resp.status >= 500) && attempt < maxAttempts - 1) {
        lastError = new Error(`向量接口繁忙 (HTTP ${resp.status})`);
      } else if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        let detail = errText.slice(0, 180);
        try {
          const errJson = JSON.parse(errText);
          detail = errJson?.error?.message || errJson?.message || detail;
        } catch {
          // 保留原始文本片段
        }
        throw new Error(`向量 API 错误 (HTTP ${resp.status})${detail ? `：${detail}` : ''}`);
      } else {
        const payload = await resp.json();
        if (!Array.isArray(payload?.data) || payload.data.length !== batch.length) {
          throw new Error('向量 API 返回格式异常：data 数组长度与请求不一致');
        }
        const sorted = payload.data.slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        return sorted.map((item) => {
          if (!Array.isArray(item?.embedding) || item.embedding.length === 0) {
            throw new Error('向量 API 返回了空的 embedding 数组');
          }
          return l2NormalizeVector(item.embedding);
        });
      }
    } catch (err) {
      if (signal?.aborted && !timedOut) throw new Error('向量请求已取消');
      lastError = timedOut
        ? new Error(`向量请求超时（超过 ${timeoutSec} 秒）`)
        : err instanceof Error
          ? err
          : new Error(String(err));
      // 4xx 鉴权或模型名错误无需重试
      if (/HTTP 4\d\d/.test(lastError.message) && !/HTTP 429/.test(lastError.message)) {
        throw lastError;
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    if (attempt < maxAttempts - 1) {
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
  }

  throw lastError || new Error('向量请求失败');
}

/**
 * 拉取可用 Embedding 向量模型列表（优先筛选硅基流动 `?sub_type=embedding` 或名称含 embed/bge/m3e/bce 的向量模型，置顶展示）。
 */
export async function fetchEmbeddingModels(options) {
  const { url, apiKey = '', timeoutSec = 25, ctx, fetchImpl = globalThis.fetch } = options || {};
  const baseUrl = normalizeEmbeddingBaseUrl(url);
  if (!baseUrl) throw new Error('请先填写向量 API 接口地址');

  // 1. 对支持直连 CORS 的渠道（如硅基流动 api.siliconflow.cn），优先尝试带 sub_type=embedding 参数直拉纯净向量模型列表
  if (typeof fetchImpl === 'function') {
    for (const candidateBase of [baseUrl, alternateOpenAiBaseUrl(baseUrl)].filter(Boolean)) {
      const subTypeModels = await tryDirectEmbeddingModelsFetch({
        endpoint: `${candidateBase}/models?type=text&sub_type=embedding`,
        apiKey,
        timeoutSec,
        fetchImpl,
      });
      if (subTypeModels.length > 0) {
        return { models: prioritizeEmbeddingModelNames(subTypeModels), resolvedUrl: candidateBase };
      }
    }
  }

  // 2. 回退通过酒馆服务端 /api/backends/chat-completions/status 代理拉取全量模型并将向量模型排在最前
  const res = await fetchSidecarModels({ url: baseUrl, apiKey, timeoutSec, ctx, fetchImpl });
  return {
    models: prioritizeEmbeddingModelNames(res.models),
    resolvedUrl: res.resolvedUrl,
  };
}

async function tryDirectEmbeddingModelsFetch({ endpoint, apiKey, timeoutSec, fetchImpl }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(5, timeoutSec) * 1000);
  try {
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${String(apiKey).trim()}`;
    const resp = await fetchImpl(endpoint, { method: 'GET', headers, signal: ctrl.signal });
    if (!resp.ok) return [];
    const data = await resp.json().catch(() => null);
    return extractModelIdsFromPayload(data);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function prioritizeEmbeddingModelNames(models) {
  if (!Array.isArray(models)) return [];
  const embedRe = /(embed|bge|m3e|bce|gte|e5|jina-embeddings|text-embedding)/i;
  const preferred = [];
  const others = [];
  for (const m of models) {
    if (embedRe.test(m)) preferred.push(m);
    else others.push(m);
  }
  // 若该渠道明确存在向量模型名称，仅优先返回向量模型（若全部都不匹配关键词则原样返回以兼容自定义命名）
  return preferred.length > 0 ? preferred : others;
}

/**
 * 驻留内存并与 IndexedDB 双向同步的单聊天原楼语义向量索引。
 */
export class RawVectorIndex {
  constructor() {
    /** @type {string} */
    this.scopeKey = '';
    /** @type {number} */
    this.dim = 0;
    /** @type {Map<string, { key: string, floor: number, swipeId: number, contentHash: string, vector: Float32Array }>} */
    this.entries = new Map();
    this.dirty = false;
    this._syncInFlight = null;
    this.lastError = '';
  }

  get size() {
    return this.entries.size;
  }

  clearMemory() {
    this.scopeKey = '';
    this.dim = 0;
    this.entries.clear();
    this.dirty = false;
    this.lastError = '';
  }

  /**
   * 序列化为可直接存入 IndexedDB 的结构（保留原生 Float32Array 二进制，免 Base64 膨胀）。
   */
  serialize() {
    const records = [];
    for (const item of this.entries.values()) {
      records.push({
        key: item.key,
        floor: item.floor,
        swipeId: item.swipeId,
        contentHash: item.contentHash,
        vector: item.vector,
      });
    }
    return {
      version: 1,
      scopeKey: this.scopeKey,
      dim: this.dim,
      records,
    };
  }

  hydrate(snapshot, expectedScopeKey = '') {
    this.clearMemory();
    this.scopeKey = expectedScopeKey || String(snapshot?.scopeKey || '');
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.records)) {
      return false;
    }
    if (expectedScopeKey && snapshot.scopeKey && snapshot.scopeKey !== expectedScopeKey) {
      return false;
    }

    let detectedDim = Number(snapshot.dim) || 0;
    for (const r of snapshot.records) {
      if (!r || typeof r.floor !== 'number' || !r.vector) continue;
      const vec = r.vector instanceof Float32Array ? r.vector : Float32Array.from(r.vector);
      if (vec.length === 0) continue;
      if (!detectedDim) detectedDim = vec.length;
      if (vec.length !== detectedDim) continue;
      const key = r.key || `${r.floor}:${r.swipeId ?? 0}`;
      this.entries.set(key, {
        key,
        floor: r.floor,
        swipeId: r.swipeId ?? 0,
        contentHash: String(r.contentHash || ''),
        vector: vec,
      });
    }
    this.dim = detectedDim;
    this.dirty = false;
    return true;
  }

  /**
   * 与 `RawArchiveIndex` 中的原楼文档增量对账并补齐缺失/变动的向量（Single-Flight 防并发重复计费）。
   *
   * @param {{
   *   archive: import('./bm25.js').RawArchiveIndex,
   *   chat?: any[],
   *   maxFloorExclusive?: number,
   *   embeddingSettings: any,
   *   signal?: AbortSignal,
   *   onProgress?: (done: number, total: number) => void
   * }} params
   */
  async syncMissingFromArchive(params) {
    const {
      archive,
      chat = null,
      maxFloorExclusive = Infinity,
      embeddingSettings,
      signal,
      onProgress,
    } = params || {};

    if (!archive || !isEmbeddingConfigured(embeddingSettings)) {
      return { embedded: 0, pruned: 0, totalCached: this.entries.size, dim: this.dim };
    }

    if (this._syncInFlight) {
      await this._syncInFlight.catch(() => {});
    }

    const run = async () => {
      let pruned = 0;
      if (Array.isArray(chat)) {
        for (const [key, item] of this.entries.entries()) {
          if (item.floor >= chat.length) {
            this.entries.delete(key);
            pruned += 1;
            this.dirty = true;
          }
        }
      }

      // 收集当前激活时间线上、在 maxFloorExclusive 范围内且尚未向量化（或正文已编辑导致 contentHash 变化）的原楼
      const todoDocs = [];
      for (const doc of archive.docs.values()) {
        if (doc.floor >= maxFloorExclusive) continue;
        if (Array.isArray(chat)) {
          const msg = chat[doc.floor];
          if (!msg || msg.extra?.cw_omit === true) continue;
          if (getActiveSwipeId(msg) !== doc.swipeId) continue;
        }
        const existing = this.entries.get(doc.key);
        if (existing && existing.contentHash === doc.contentHash && (!this.dim || existing.vector.length === this.dim)) {
          continue;
        }
        todoDocs.push(doc);
      }

      todoDocs.sort((a, b) => a.floor - b.floor);
      if (todoDocs.length === 0) {
        return { embedded: 0, pruned, totalCached: this.entries.size, dim: this.dim };
      }

      let embedded = 0;
      for (let i = 0; i < todoDocs.length; i += EMBED_BATCH_SIZE) {
        const batchDocs = todoDocs.slice(i, i + EMBED_BATCH_SIZE);
        const inputs = batchDocs.map((d) =>
          `${d.speaker ? `${d.speaker}：` : ''}${d.storyTime ? `[${d.storyTime}] ` : ''}${d.rawText}`,
        );
        const vectors = await requestEmbeddings(inputs, {
          url: embeddingSettings.url,
          apiKey: embeddingSettings.apiKey,
          model: embeddingSettings.model,
          timeoutSec: embeddingSettings.timeoutSec ?? 45,
          signal,
        });

        for (let k = 0; k < batchDocs.length; k += 1) {
          const d = batchDocs[k];
          const vec = vectors[k];
          if (!vec || vec.length === 0) continue;
          if (this.dim && this.dim !== vec.length) {
            // 若模型返回的向量维度发生变化（例如同别名反代换了底座），自动重置本库旧维度记录防点积失配
            this.entries.clear();
          }
          this.dim = vec.length;
          this.entries.set(d.key, {
            key: d.key,
            floor: d.floor,
            swipeId: d.swipeId,
            contentHash: d.contentHash,
            vector: vec,
          });
          embedded += 1;
          this.dirty = true;
        }

        if (typeof onProgress === 'function') {
          onProgress(Math.min(todoDocs.length, i + batchDocs.length), todoDocs.length);
        }
      }

      this.lastError = '';
      return { embedded, pruned, totalCached: this.entries.size, dim: this.dim };
    };

    this._syncInFlight = run();
    try {
      return await this._syncInFlight;
    } catch (err) {
      this.lastError = err?.message || String(err);
      throw err;
    } finally {
      this._syncInFlight = null;
    }
  }

  /**
   * 用已算好的查询向量在当前激活时间线上执行余弦相似度检索。
   *
   * @param {Float32Array} queryVec
   * @param {{
   *   archive: import('./bm25.js').RawArchiveIndex,
   *   chat?: any[],
   *   minFloorInclusive?: number,
   *   maxFloorExclusive?: number,
   *   minSimilarity?: number,
   *   limit?: number
   * }} options
   */
  searchByVector(queryVec, options) {
    if (!queryVec || queryVec.length === 0 || this.entries.size === 0) return [];
    const {
      archive,
      chat = null,
      minFloorInclusive = 0,
      maxFloorExclusive = Infinity,
      minSimilarity = 0.25,
      limit = 10,
    } = options || {};

    const scored = [];
    for (const item of this.entries.values()) {
      if (item.floor < minFloorInclusive || item.floor >= maxFloorExclusive) continue;
      if (item.vector.length !== queryVec.length) continue;

      if (Array.isArray(chat)) {
        const msg = chat[item.floor];
        if (!msg || msg.extra?.cw_omit === true) continue;
        if (getActiveSwipeId(msg) !== item.swipeId) continue;
      }

      const doc = archive?.docs?.get(item.key);
      if (!doc || doc.contentHash !== item.contentHash) continue;

      const sim = dotCosineSimilarity(queryVec, item.vector);
      if (sim >= minSimilarity) {
        scored.push({
          key: item.key,
          floor: item.floor,
          swipeId: item.swipeId,
          similarity: Number(sim.toFixed(4)),
          doc,
        });
      }
    }

    scored.sort((a, b) => b.similarity - a.similarity || b.floor - a.floor);
    if (scored.length === 0) return [];
    // 动态相对分差收敛：既允许短抽象查询词召回 0.26~0.38 区间的真实同义词榜首，又在榜首高分（如 0.60）时自动滤掉低分长尾噪音
    const adaptiveFloor = Math.max(minSimilarity, scored[0].similarity - 0.12);
    return scored.filter((x) => x.similarity >= adaptiveFloor).slice(0, Math.max(1, limit));
  }
}
