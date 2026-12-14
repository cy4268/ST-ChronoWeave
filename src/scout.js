/**
 * 检索即推理探针（Sidecar Scout —— MemR³ 证据缺口闭环控制器）。
 *
 * 执行流程：
 * 1. 快速短路门：如果当前没有任何已被滑出热区的归档旧楼，0 延迟直接放行（无需调 LLM）；
 * 2. 重生成缓存门：玩家点击重生成（Regenerate）或翻页（Swipe）且输入未变时，毫秒级直接复用上轮探针结果；
 * 3. 最多 N 步（默认 2 步）证据缺口推理循环：
 *    - 模型判断热区 + 活跃信念已足够 -> `sufficient`，0 噪音退出；
 *    - 模型指出缺口并给出检索词或目标楼层 -> 本地 BM25 毫秒级检索 / 调阅原楼全文 -> 汇总成带 `[#楼层]` 引用的回忆简报。
 * 4. 故障兜底：副 API 超时或解析失败时，自动降级为纯本地 BM25 关键词直检，绝不卡死玩家正常聊天。
 */

import { completeSidecarPrompt, parseLooseJsonObject } from './llm.js';
import { buildScoutUserPrompt, SCOUT_SYSTEM_PROMPT } from './prompts.js';
import { extractCleanMessageText } from './host.js';
import { selectSceneScopedBeliefs } from './injector.js';
import { hashTextFnv1a } from './tokenizer.js';

export class SidecarScout {
  constructor() {
    this._lastCache = null;
  }

  clearCache() {
    this._lastCache = null;
  }

  /**
   * 在主模型生成前执行探查。
   *
   * @param {{
   *   scopeId: string,
   *   chat: any[],
   *   userInput: string,
   *   archive: import('./bm25.js').RawArchiveIndex,
   *   projection: ReturnType<import('./store.js').projectActiveTimeline>,
   *   hotStartFloor: number,
   *   maxSteps?: number,
   *   stripTags?: string[],
   *   signal?: AbortSignal
   * }} params
   */
  async probe(params) {
    const startedAt = Date.now();
    const {
      scopeId = 'default',
      chat = [],
      userInput = '',
      archive,
      projection,
      hotStartFloor = 0,
      primaryCharName = '',
      maxSteps = 2,
      stripTags = ['think', 'thinking'],
      signal,
    } = params;

    // 1. 短路门：所有历史都在当前热区原文窗口内，无需翻旧账
    if (hotStartFloor <= 0) {
      return {
        triggered: false,
        reason: '全部楼层均在当前热区原文窗口内，无需额外检索',
        briefing: '',
        steps: [],
        citedFloors: [],
        elapsedMs: Date.now() - startedAt,
        fromCache: false,
      };
    }

    // 2. 缓存门：同一聊天、同一热区边界、同一最新用户输入直接复用（防重生成反复扣费）
    const cacheKey = `${scopeId}|${chat.length}|${hotStartFloor}|${hashTextFnv1a(userInput)}`;
    if (this._lastCache && this._lastCache.key === cacheKey) {
      return {
        ...this._lastCache.result,
        fromCache: true,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const recentHotText = buildRecentHotExcerpt(chat, hotStartFloor, stripTags);
    const epochCatalogText = projection.activeEpochs
      .map((e) => `- [#${e.startFloor}–#${e.endFloor}] ${e.title}${e.timeSpan ? ` (${e.timeSpan})` : ''}：${e.summary}`)
      .join('\n');
    // 与尾部注入器使用完全一致的筛选集合：只有确实被注入给主模型的信念卡才展示给探针，杜绝超百楼卡片溢出时探针误判 sufficient
    const scopedBeliefs = selectSceneScopedBeliefs(projection.activeBeliefs, {
      recentSceneText: `${userInput}\n${recentHotText}`,
      focusText: userInput,
      primaryCharName,
    });
    const alignedBeliefs = [...scopedBeliefs.objective, ...scopedBeliefs.perspective];
    const activeBeliefsText = alignedBeliefs
      .map((b) => `- [${b.holder === 'objective' ? '客观' : b.holder}] ${b.subject}·${b.topic}：${b.claim} (#${b.validFrom.floor})`)
      .join('\n');
    const openThreadsText = projection.openThreads
      .map((t) => `- [${t.kind}] ${t.title}${t.detail ? `（${t.detail}）` : ''} (#${t.createdAt.floor})`)
      .join('\n');

    const steps = [];
    /** @type {Map<number, string>} floor -> formatted evidence block */
    const collectedByFloor = new Map();
    const boundedSteps = Math.max(1, Math.min(3, maxSteps));

    try {
      for (let step = 0; step < boundedSteps; step += 1) {
        const collectedEvidenceText = Array.from(collectedByFloor.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([, block]) => block)
          .join('\n\n');

        const prompt = buildScoutUserPrompt({
          userInput,
          recentHotText,
          epochCatalogText,
          activeBeliefsText,
          openThreadsText,
          collectedEvidenceText,
          stepIndex: step,
          maxSteps: boundedSteps,
        });

        const rawResp = await completeSidecarPrompt({
          systemPrompt: SCOUT_SYSTEM_PROMPT,
          userPrompt: prompt,
          maxTokens: 900,
          temperature: 0.1,
          signal,
          purpose: '探针检索推理',
        });

        const decision = parseLooseJsonObject(rawResp);
        if (!decision) {
          throw new Error('探针模型未返回可解析的 JSON 对象');
        }

        const status = String(decision.status || 'sufficient').toLowerCase();

        if (status === 'sufficient') {
          const result = {
            triggered: false,
            reason: '探针确认当前热区与活跃信念已足够，无需注入旧楼片段',
            briefing: '',
            steps,
            citedFloors: [],
            elapsedMs: Date.now() - startedAt,
            fromCache: false,
          };
          this._lastCache = { key: cacheKey, result };
          return result;
        }

        if (status === 'ready' && typeof decision.briefing === 'string' && decision.briefing.trim()) {
          const citedFloors = extractCitedFloors(decision.briefing, collectedByFloor);
          steps.push({
            step: step + 1,
            action: 'synthesize',
            gap: String(decision.gap || ''),
            hitFloors: citedFloors,
          });
          const result = {
            triggered: true,
            reason: decision.gap ? `补齐证据缺口：${decision.gap}` : '已完成跨楼层原话核实',
            briefing: decision.briefing.trim(),
            steps,
            citedFloors,
            elapsedMs: Date.now() - startedAt,
            fromCache: false,
          };
          this._lastCache = { key: cacheKey, result };
          return result;
        }

        // 执行原楼全文调阅（need_floors）
        if (status === 'need_floors' && Array.isArray(decision.readFloors) && decision.readFloors.length > 0) {
          const targetFloors = decision.readFloors
            .map((f) => Math.trunc(Number(f)))
            .filter((f) => Number.isFinite(f) && f >= 0 && f < hotStartFloor)
            .slice(0, 3);
          const readDocs = archive.readFloors(targetFloors, { chat, maxCharsPerFloor: 1100 });
          for (const d of readDocs) {
            collectedByFloor.set(
              d.floor,
              `[#${d.floor} 原楼全文 | ${d.speaker}${d.storyTime ? ` | ${d.storyTime}` : ''}]\n${d.text}`,
            );
          }
          steps.push({
            step: step + 1,
            action: 'read_floors',
            gap: String(decision.gap || ''),
            floors: targetFloors,
            hitFloors: readDocs.map((d) => d.floor),
          });
          continue;
        }

        // 执行多组关键词 BM25 检索（need_search）
        const queries = Array.isArray(decision.queries) && decision.queries.length > 0
          ? decision.queries.map((q) => String(q || '').trim()).filter(Boolean).slice(0, 3)
          : [userInput].filter(Boolean);

        const stepHitFloors = [];
        for (const q of queries) {
          const hits = archive.search(q, {
            chat,
            maxFloorExclusive: hotStartFloor,
            limit: 4,
            snippetChars: 320,
          });
          for (const h of hits) {
            stepHitFloors.push(h.floor);
            if (!collectedByFloor.has(h.floor)) {
              collectedByFloor.set(
                h.floor,
                `[#${h.floor} 检索命中 | ${h.speaker}${h.storyTime ? ` | ${h.storyTime}` : ''} | 匹配度 ${h.score}]\n${h.snippet}`,
              );
            }
          }
        }
        steps.push({
          step: step + 1,
          action: 'search',
          gap: String(decision.gap || ''),
          queries,
          hitFloors: [...new Set(stepHitFloors)],
        });
      }

      // 步数达上限但已收集到有效原楼片段时，直接做确定性无损组装，不浪费已查到的证据
      if (collectedByFloor.size > 0) {
        const citedFloors = Array.from(collectedByFloor.keys()).sort((a, b) => a - b);
        const fallbackBriefing = Array.from(collectedByFloor.entries())
          .sort((a, b) => a[0] - b[0])
          .slice(0, 4)
          .map(([, block]) => block)
          .join('\n\n');
        const result = {
          triggered: true,
          reason: '探针步数封顶，直接呈递命中的原楼证据片段',
          briefing: fallbackBriefing,
          steps,
          citedFloors,
          elapsedMs: Date.now() - startedAt,
          fromCache: false,
        };
        this._lastCache = { key: cacheKey, result };
        return result;
      }

      return {
        triggered: false,
        reason: '未在早期归档楼层中检索到高相关原文',
        briefing: '',
        steps,
        citedFloors: [],
        elapsedMs: Date.now() - startedAt,
        fromCache: false,
      };
    } catch (err) {
      // 安全降级：副模型异常时退回纯本地 BM25 直检用户输入，绝不阻断主对话
      const localHits = userInput
        ? archive.search(userInput, { chat, maxFloorExclusive: hotStartFloor, limit: 3, snippetChars: 280 })
        : [];
      const highConfidenceHits = localHits.filter((h) => h.score >= 2.2);
      const fallbackBriefing = highConfidenceHits
        .map((h) => `[#${h.floor} ${h.speaker}${h.storyTime ? ` · ${h.storyTime}` : ''}] ${h.snippet}`)
        .join('\n');

      return {
        triggered: highConfidenceHits.length > 0,
        reason: `探针副模型异常（${err?.message || '未知错误'}），已自动降级为本地 BM25 检索`,
        error: String(err?.message || err),
        briefing: fallbackBriefing,
        steps,
        citedFloors: highConfidenceHits.map((h) => h.floor),
        elapsedMs: Date.now() - startedAt,
        fromCache: false,
      };
    }
  }
}

function buildRecentHotExcerpt(chat, hotStartFloor, stripTags) {
  const start = Math.max(hotStartFloor, chat.length - 4);
  const lines = [];
  for (let i = start; i < chat.length; i += 1) {
    const msg = chat[i];
    if (!msg || msg.extra?.cw_omit) continue;
    const text = extractCleanMessageText(msg, stripTags);
    if (!text) continue;
    const speaker = msg.name || (msg.is_user ? '玩家' : '角色');
    const clipped = text.length > 360 ? `${text.slice(0, 360)}…` : text;
    lines.push(`[#${i} ${speaker}] ${clipped}`);
  }
  return lines.join('\n');
}

function extractCitedFloors(briefingText, collectedByFloor) {
  const found = new Set();
  for (const m of String(briefingText || '').matchAll(/#(\d+)/g)) {
    const n = Number(m[1]);
    if (Number.isInteger(n)) found.add(n);
  }
  if (found.size === 0) {
    for (const k of collectedByFloor.keys()) found.add(k);
  }
  return Array.from(found).sort((a, b) => a - b);
}
