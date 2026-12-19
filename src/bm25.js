/**
 * 时间线感知的纯前端 Okapi BM25 原楼全文检索引擎（L0 Raw Archive）。
 *
 * 核心特性：
 * 1. 每条记录按 `${floor}:${swipeId}` 建档，带内容哈希增量跳过未改动楼层；
 * 2. 查询时动态对齐当前 chat 数组激活的 swipe_id，切分支、翻页或删楼无需重建整个索引即可物理隔离旧分支；
 * 3. 支持按楼层区间排除（例如自动跳过已在热区全文发送的最近 N 楼，避免重复注入浪费 Token）；
 * 4. 自带高密度证据片段截取器（extractSnippet），供探针快速扫读后再决定是否调阅整楼原文。
 */

import { hashTextFnv1a, tokenizeText } from './tokenizer.js';
import { extractCleanMessageText, getActiveSwipeId, isTrackableChatMessage } from './host.js';

const BM25_K1 = 1.5;
const BM25_B = 0.75;

export class RawArchiveIndex {
  constructor() {
    /** @type {Map<string, ArchiveDoc>} key = `${floor}:${swipeId}` */
    this.docs = new Map();
    /** @type {Map<string, Set<string>>} term -> Set<docKey> */
    this.inverted = new Map();
    this.dirty = false;
  }

  get size() {
    return this.docs.size;
  }

  /**
   * 写入或更新单个楼层-Swipe 原文文档。若哈希一致则零开销跳过。
   */
  upsertFloorDoc({ floor, swipeId = 0, speaker = '', isUser = false, rawText = '', storyTime = '' }) {
    const clean = String(rawText || '').trim();
    const key = `${floor}:${swipeId}`;
    if (!clean) {
      if (this.docs.has(key)) {
        this._removeDocByKey(key);
        this.dirty = true;
      }
      return false;
    }

    const contentHash = hashTextFnv1a(`${speaker}\u0000${storyTime}\u0000${clean}`);
    const existing = this.docs.get(key);
    if (existing && existing.contentHash === contentHash) {
      return false;
    }

    if (existing) {
      this._removeDocByKey(key);
    }

    const tokens = tokenizeText(`${speaker} ${clean}`);
    /** @type {Map<string, number>} */
    const tf = new Map();
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) || 0) + 1);
    }

    const doc = {
      key,
      floor,
      swipeId,
      speaker: String(speaker || ''),
      isUser: Boolean(isUser),
      storyTime: String(storyTime || ''),
      rawText: clean,
      contentHash,
      length: Math.max(1, tokens.length),
      tf,
    };

    this.docs.set(key, doc);
    for (const term of tf.keys()) {
      let bucket = this.inverted.get(term);
      if (!bucket) {
        bucket = new Set();
        this.inverted.set(term, bucket);
      }
      bucket.add(key);
    }
    this.dirty = true;
    return true;
  }

  _removeDocByKey(key) {
    const existing = this.docs.get(key);
    if (!existing) return;
    for (const term of existing.tf.keys()) {
      const bucket = this.inverted.get(term);
      if (bucket) {
        bucket.delete(key);
        if (bucket.size === 0) this.inverted.delete(term);
      }
    }
    this.docs.delete(key);
  }

  /**
   * 与当前 SillyTavern chat 数组增量同步。
   * 仅对新增或正文发生变化的楼层重分词，并清理超出当前聊天总楼层数的残留尾楼。
   */
  syncFromChat(chat, options = {}) {
    if (!Array.isArray(chat)) return { updated: 0, pruned: 0 };
    const stripTags = options.stripTags ?? ['think', 'thinking'];
    let updated = 0;

    for (let floor = 0; floor < chat.length; floor += 1) {
      const msg = chat[floor];
      if (!isTrackableChatMessage(msg)) continue;
      const swipeId = getActiveSwipeId(msg);
      const cleanText = extractCleanMessageText(msg, stripTags);
      const storyTime = typeof msg?.extra?.cw_story_time === 'string' ? msg.extra.cw_story_time : '';
      const changed = this.upsertFloorDoc({
        floor,
        swipeId,
        speaker: msg.name || (msg.is_user ? '玩家' : '角色'),
        isUser: Boolean(msg.is_user),
        rawText: cleanText,
        storyTime,
      });
      if (changed) updated += 1;
    }

    let pruned = 0;
    for (const [key, doc] of this.docs.entries()) {
      if (doc.floor >= chat.length) {
        this._removeDocByKey(key);
        pruned += 1;
        this.dirty = true;
      }
    }
    return { updated, pruned };
  }

  /**
   * 在当前有效时间线上执行 BM25 全文检索。
   *
   * @param {string} query 自由检索词（支持多关键词、人名、物品、台词残片）
   * @param {{
   *   chat?: any[],
   *   maxFloorExclusive?: number,
   *   minFloorInclusive?: number,
   *   speaker?: string,
   *   limit?: number,
   *   snippetChars?: number
   * }} [options]
   */
  search(query, options = {}) {
    const queryTerms = [...new Set(tokenizeText(query, { forQuery: true }))];
    if (queryTerms.length === 0 || this.docs.size === 0) return [];

    const chat = Array.isArray(options.chat) ? options.chat : null;
    const minFloor = typeof options.minFloorInclusive === 'number' ? options.minFloorInclusive : 0;
    const maxFloorEx = typeof options.maxFloorExclusive === 'number' ? options.maxFloorExclusive : Infinity;
    const speakerFilter = options.speaker ? String(options.speaker).trim().toLowerCase() : '';
    const limit = Math.max(1, Math.min(30, Number(options.limit) || 6));
    const snippetChars = Math.max(80, Math.min(1000, Number(options.snippetChars) || 260));

    // 1. 收集处于当前激活时间线上的全部有效文档，用以计算准确的 N 与平均文档长度 avgdl
    const activeDocs = [];
    /** @type {Set<string>} */
    const activeKeySet = new Set();
    let totalLen = 0;

    for (const doc of this.docs.values()) {
      if (doc.floor < minFloor || doc.floor >= maxFloorEx) continue;
      if (chat) {
        const msg = chat[doc.floor];
        if (!msg || msg.extra?.cw_omit === true) continue;
        if (getActiveSwipeId(msg) !== doc.swipeId) continue;
      }
      if (speakerFilter && !doc.speaker.toLowerCase().includes(speakerFilter)) continue;
      activeDocs.push(doc);
      activeKeySet.add(doc.key);
      totalLen += doc.length;
    }

    const N = activeDocs.length;
    if (N === 0) return [];
    const avgdl = totalLen / N;

    // 2. 仅遍历至少命中一个倒排词项的候选集，计算各词在活跃时间线上的真实 df 与 BM25 分数
    /** @type {Map<string, number>} */
    const scores = new Map();
    /** @type {Map<string, string[]>} */
    const matchedTermsByDoc = new Map();

    for (const term of queryTerms) {
      const posting = this.inverted.get(term);
      if (!posting || posting.size === 0) continue;

      const activeHits = [];
      for (const docKey of posting) {
        if (activeKeySet.has(docKey)) activeHits.push(docKey);
      }
      const df = activeHits.length;
      if (df === 0) continue;

      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      // 较长词项（>=2字具体词）赋予小幅区分度加成
      const lengthWeight = term.length >= 3 ? 1.25 : term.length === 2 ? 1.0 : 0.65;

      for (const docKey of activeHits) {
        const doc = this.docs.get(docKey);
        const freq = doc.tf.get(term) || 0;
        const tfNorm = (freq * (BM25_K1 + 1)) / (freq + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / avgdl)));
        const termScore = idf * tfNorm * lengthWeight;
        scores.set(docKey, (scores.get(docKey) || 0) + termScore);

        let hitList = matchedTermsByDoc.get(docKey);
        if (!hitList) {
          hitList = [];
          matchedTermsByDoc.set(docKey, hitList);
        }
        hitList.push(term);
      }
    }

    // 3. 原串连续短语加成 + 组装排序结果
    const rawPhrases = String(query || '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((p) => p.length >= 2);

    const ranked = [];
    for (const [docKey, baseScore] of scores.entries()) {
      const doc = this.docs.get(docKey);
      let finalScore = baseScore;
      const lowerRaw = doc.rawText.toLowerCase();
      for (const phrase of rawPhrases) {
        if (lowerRaw.includes(phrase)) {
          finalScore *= 1.22;
        }
      }
      const matchedTerms = matchedTermsByDoc.get(docKey) || [];
      ranked.push({
        floor: doc.floor,
        swipeId: doc.swipeId,
        speaker: doc.speaker,
        isUser: doc.isUser,
        storyTime: doc.storyTime,
        score: Number(finalScore.toFixed(4)),
        matchedTerms,
        snippet: extractEvidenceSnippet(doc.rawText, rawPhrases.length ? rawPhrases : matchedTerms, snippetChars),
      });
    }

    ranked.sort((a, b) => b.score - a.score || b.floor - a.floor);
    return ranked.slice(0, limit);
  }

  /**
   * 按楼层列表或区间精确调阅完整原楼正文（供探针第 2 步核实上下文）。
   */
  readFloors(floors, options = {}) {
    const chat = Array.isArray(options.chat) ? options.chat : null;
    const maxCharsPerFloor = Math.max(200, Math.min(6000, Number(options.maxCharsPerFloor) || 1600));
    const results = [];

    for (const rawFloor of floors) {
      const floor = Math.trunc(Number(rawFloor));
      if (!Number.isFinite(floor) || floor < 0) continue;

      if (chat && chat[floor]) {
        const msg = chat[floor];
        if (msg.extra?.cw_omit === true) continue;
        const swipeId = getActiveSwipeId(msg);
        const doc = this.docs.get(`${floor}:${swipeId}`);
        const text = doc ? doc.rawText : extractCleanMessageText(msg);
        if (!text) continue;
        results.push({
          floor,
          swipeId,
          speaker: msg.name || (msg.is_user ? '玩家' : '角色'),
          storyTime: doc?.storyTime || msg.extra?.cw_story_time || '',
          text: text.length > maxCharsPerFloor ? `${text.slice(0, maxCharsPerFloor)}…` : text,
        });
      } else {
        // 无 chat 引用时从索引找该楼最新的记录
        for (const doc of this.docs.values()) {
          if (doc.floor === floor) {
            results.push({
              floor: doc.floor,
              swipeId: doc.swipeId,
              speaker: doc.speaker,
              storyTime: doc.storyTime,
              text: doc.rawText.length > maxCharsPerFloor ? `${doc.rawText.slice(0, maxCharsPerFloor)}…` : doc.rawText,
            });
            break;
          }
        }
      }
    }
    return results;
  }

  /**
   * 序列化为可存入 IndexedDB 的纯 JSON 结构。
   */
  serialize() {
    const records = [];
    for (const doc of this.docs.values()) {
      records.push({
        floor: doc.floor,
        swipeId: doc.swipeId,
        speaker: doc.speaker,
        isUser: doc.isUser,
        storyTime: doc.storyTime,
        rawText: doc.rawText,
        contentHash: doc.contentHash,
        length: doc.length,
        tf: Array.from(doc.tf.entries()),
      });
    }
    return { schemaVersion: 1, records };
  }

  /**
   * 从 IndexedDB 快照快速恢复内存倒排表（免重跑分词）。
   */
  hydrate(snapshot) {
    if (!snapshot || snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.records)) {
      return false;
    }
    this.docs.clear();
    this.inverted.clear();
    for (const rec of snapshot.records) {
      if (typeof rec.floor !== 'number' || !Array.isArray(rec.tf)) continue;
      const key = `${rec.floor}:${rec.swipeId ?? 0}`;
      const tf = new Map(rec.tf);
      const doc = {
        key,
        floor: rec.floor,
        swipeId: rec.swipeId ?? 0,
        speaker: String(rec.speaker || ''),
        isUser: Boolean(rec.isUser),
        storyTime: String(rec.storyTime || ''),
        rawText: String(rec.rawText || ''),
        contentHash: String(rec.contentHash || ''),
        length: Math.max(1, Number(rec.length) || 1),
        tf,
      };
      this.docs.set(key, doc);
      for (const term of tf.keys()) {
        let bucket = this.inverted.get(term);
        if (!bucket) {
          bucket = new Set();
          this.inverted.set(term, bucket);
        }
        bucket.add(key);
      }
    }
    this.dirty = false;
    return true;
  }
}

/**
 * 围绕首个高价值命中词截取上下文证据窗口，保持首尾语句可读。
 */
export function extractEvidenceSnippet(text, terms, maxChars = 260) {
  const withoutTimeHeader = String(text || '').replace(/^\s*<time>[\s\S]*?<\/time>\s*/iu, '');
  const sourceText = withoutTimeHeader.trim() ? withoutTimeHeader : String(text || '');
  const clean = sourceText.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;

  const lower = clean.toLowerCase();
  let bestPos = -1;
  let bestLen = 0;

  for (const rawTerm of terms || []) {
    const t = String(rawTerm || '').toLowerCase();
    if (!t) continue;
    const pos = lower.indexOf(t);
    if (pos !== -1 && t.length > bestLen) {
      bestPos = pos;
      bestLen = t.length;
    }
  }

  if (bestPos === -1) {
    return `${clean.slice(0, maxChars)}…`;
  }

  const half = Math.floor(maxChars / 2);
  const start = Math.max(0, bestPos - half);
  const end = Math.min(clean.length, start + maxChars);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

/**
 * 双路倒数秩融合（Reciprocal Rank Fusion, RRF）：
 * 将精确关键词分词（BM25）与深层语义余弦向量（Dense Embedding）融合排序，
 * 既保住冷门编号/人名/原话的字面 100% 精准度，又补齐零字面重合的纯同义词/意象回忆。
 *
 * @param {Array<any>} bm25Hits
 * @param {Array<{ floor: number, swipeId: number, similarity: number, doc: any }>} vectorHits
 * @param {{ limit?: number, snippetChars?: number, queryTerms?: string[], rrfK?: number }} [options]
 */
export function fuseHybridHitsRrf(bm25Hits = [], vectorHits = [], options = {}) {
  const limit = Math.max(1, Math.min(30, Number(options.limit) || 6));
  const snippetChars = Math.max(80, Math.min(1000, Number(options.snippetChars) || 260));
  const rrfK = Math.max(10, Number(options.rrfK) || 60);
  const queryTerms = Array.isArray(options.queryTerms) ? options.queryTerms : [];

  if (vectorHits.length === 0) {
    return bm25Hits.slice(0, limit).map((h) => ({
      ...h,
      matchSource: h.matchSource || 'bm25',
      bm25Score: h.bm25Score ?? h.score,
      similarity: h.similarity ?? null,
    }));
  }

  /** @type {Map<string, any>} */
  const merged = new Map();

  bm25Hits.forEach((h, idx) => {
    const key = `${h.floor}:${h.swipeId ?? 0}`;
    merged.set(key, {
      floor: h.floor,
      swipeId: h.swipeId ?? 0,
      speaker: h.speaker,
      isUser: h.isUser,
      storyTime: h.storyTime,
      matchedTerms: h.matchedTerms || [],
      snippet: h.snippet,
      bm25Rank: idx + 1,
      bm25Score: h.score,
      vecRank: null,
      similarity: null,
    });
  });

  vectorHits.forEach((vh, idx) => {
    const key = `${vh.floor}:${vh.swipeId ?? 0}`;
    const existing = merged.get(key);
    if (existing) {
      existing.vecRank = idx + 1;
      existing.similarity = vh.similarity;
    } else {
      const doc = vh.doc;
      merged.set(key, {
        floor: vh.floor,
        swipeId: vh.swipeId ?? 0,
        speaker: doc?.speaker || '',
        isUser: Boolean(doc?.isUser),
        storyTime: doc?.storyTime || '',
        matchedTerms: [],
        snippet: extractEvidenceSnippet(doc?.rawText || '', queryTerms, snippetChars),
        bm25Rank: null,
        bm25Score: 0,
        vecRank: idx + 1,
        similarity: vh.similarity,
      });
    }
  });

  const fused = [];
  for (const item of merged.values()) {
    const bm25Rrf = item.bm25Rank ? 1 / (rrfK + item.bm25Rank) : 0;
    const vecRrf = item.vecRank ? 1.05 / (rrfK + item.vecRank) : 0;
    const rrfTotal = bm25Rrf + vecRrf;
    const matchSource =
      item.bm25Rank && item.vecRank ? 'hybrid' : item.vecRank ? 'vector' : 'bm25';

    fused.push({
      floor: item.floor,
      swipeId: item.swipeId,
      speaker: item.speaker,
      isUser: item.isUser,
      storyTime: item.storyTime,
      // 放大为直观可读的综合相关性分值（单路榜首 ≈ 3.3~3.4，双路共中榜首 ≈ 6.7+）
      score: Number((rrfTotal * 200).toFixed(4)),
      bm25Score: item.bm25Score,
      similarity: item.similarity,
      matchSource,
      matchedTerms: item.matchedTerms,
      snippet: item.snippet,
    });
  }

  fused.sort(
    (a, b) =>
      b.score - a.score ||
      (b.similarity ?? -1) - (a.similarity ?? -1) ||
      b.bm25Score - a.bm25Score ||
      b.floor - a.floor,
  );
  return fused.slice(0, limit);
}
