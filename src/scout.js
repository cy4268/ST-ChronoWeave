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
import { fuseHybridHitsRrf } from './bm25.js';
import {
  buildVectorCacheScopeKey,
  isEmbeddingConfigured,
  requestEmbeddings,
} from './embedding.js';
import { selectRecentResolvedThreads, selectSceneScopedBeliefs } from './injector.js';
import { hashTextFnv1a, tokenizeText } from './tokenizer.js';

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
      vectorIndex = null,
      embeddingSettings = null,
      projection,
      hotStartFloor = 0,
      primaryCharName = '',
      maxSteps = 2,
      maxPromptEpochs = 0,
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

    const epochCap =
      Number.isFinite(Number(maxPromptEpochs)) && Number(maxPromptEpochs) > 0
        ? Math.trunc(Number(maxPromptEpochs))
        : 0;
    const allEpochs = Array.isArray(projection?.activeEpochs) ? projection.activeEpochs : [];
    const omittedEpochCount = epochCap > 0 && allEpochs.length > epochCap ? allEpochs.length - epochCap : 0;

    // 2. 缓存门：同一聊天、同一热区边界、同一常驻章数上限、同一向量配置、同一最新用户输入直接复用（防重生成反复扣费）
    const vecEnabled = Boolean(vectorIndex && isEmbeddingConfigured(embeddingSettings));
    const vecFlag = vecEnabled ? buildVectorCacheScopeKey('v', embeddingSettings) : 'bm25';
    const cacheKey = `${scopeId}|${chat.length}|${hotStartFloor}|cap:${epochCap}|${vecFlag}|${hashTextFnv1a(userInput)}`;
    if (this._lastCache && this._lastCache.key === cacheKey) {
      return {
        ...this._lastCache.result,
        fromCache: true,
        elapsedMs: Date.now() - startedAt,
      };
    }

    const recentHotText = buildRecentHotExcerpt(chat, hotStartFloor, stripTags);
    // 副 API 探针不携带世界书与人设预设，始终读取 100% 全量无缩略章节目录；若主模型设置了常驻章数上限，显式标出哪些早期章节对主模型未常驻
    const epochCatalogText = allEpochs
      .map((e, idx) => {
        const nonResidentTag = idx < omittedEpochCount ? ' | 主模型未常驻' : '';
        return `- [第 ${idx + 1} 章${nonResidentTag} | #${e.startFloor}–#${e.endFloor}] 《${e.title}》${e.timeSpan ? ` (${e.timeSpan})` : ''}：${e.summary}`;
      })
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
    const recentResolved = selectRecentResolvedThreads(projection.resolvedThreads, {
      currentFloor: chat.length,
      focusText: userInput,
      recentSceneText: `${userInput}\n${recentHotText}`,
    });
    const resolvedThreadsText = recentResolved
      .map((t) => {
        const rf = t.resolvedAt?.floor;
        const fTag = typeof rf === 'number' && rf >= 0 ? ` (#${rf})` : '';
        return `- [已办结] ${t.title}${t.resolvedAt?.outcome ? `：${t.resolvedAt.outcome}` : ''}${fTag}`;
      })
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
          resolvedThreadsText,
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

        const requestedEpochNums = Array.isArray(decision.recallEpochs)
          ? decision.recallEpochs.map((n) => Math.trunc(Number(n))).filter((n) => Number.isInteger(n) && n >= 1)
          : [];

        if (
          status === 'ready' &&
          ((typeof decision.briefing === 'string' && decision.briefing.trim()) ||
            (omittedEpochCount > 0 && requestedEpochNums.length > 0))
        ) {
          const rawBriefing = typeof decision.briefing === 'string' ? decision.briefing.trim() : '';
          const citedFloors = extractCitedFloors(rawBriefing, collectedByFloor);
          const recalledEpochBlock = formatRecalledNonResidentEpochs({
            allEpochs,
            omittedEpochCount,
            requestedEpochNums,
            citedFloors,
          });
          const mergedBriefing = [recalledEpochBlock, rawBriefing].filter(Boolean).join('\n\n');
          if (mergedBriefing) {
            steps.push({
              step: step + 1,
              action: 'synthesize',
              gap: String(decision.gap || ''),
              hitFloors: citedFloors,
            });
            const result = {
              triggered: true,
              reason: decision.gap ? `补齐证据缺口：${decision.gap}` : '已完成跨楼层脉络与原话核实',
              briefing: mergedBriefing,
              steps,
              citedFloors,
              elapsedMs: Date.now() - startedAt,
              fromCache: false,
            };
            this._lastCache = { key: cacheKey, result };
            return result;
          }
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

        // 执行多组关键词 BM25 + 可选语义向量 RRF 双路混合检索（need_search）
        const queries = Array.isArray(decision.queries) && decision.queries.length > 0
          ? decision.queries.map((q) => String(q || '').trim()).filter(Boolean).slice(0, 3)
          : [userInput].filter(Boolean);

        let queryVectors = null;
        if (vecEnabled && queries.length > 0) {
          try {
            await vectorIndex.syncMissingFromArchive({
              archive,
              chat,
              maxFloorExclusive: hotStartFloor,
              embeddingSettings,
              signal,
            });
            queryVectors = await requestEmbeddings(queries, {
              url: embeddingSettings.url,
              apiKey: embeddingSettings.apiKey,
              model: embeddingSettings.model,
              isQuery: true,
              timeoutSec: embeddingSettings.timeoutSec ?? 45,
              signal,
            });
          } catch (vecErr) {
            console.warn('[ChronoWeave] vector search degraded to BM25:', vecErr);
            queryVectors = null;
          }
        }

        const stepHitFloors = [];
        let usedVectorInStep = false;
        for (let qi = 0; qi < queries.length; qi += 1) {
          const q = queries[qi];
          const bm25Hits = archive.search(q, {
            chat,
            maxFloorExclusive: hotStartFloor,
            limit: queryVectors ? 8 : 4,
            snippetChars: 320,
          });

          let hits = bm25Hits.slice(0, 4);
          if (queryVectors && queryVectors[qi]) {
            const vecHits = vectorIndex.searchByVector(queryVectors[qi], {
              archive,
              chat,
              maxFloorExclusive: hotStartFloor,
              minSimilarity: embeddingSettings.minSimilarity ?? 0.25,
              limit: 8,
            });
            if (vecHits.length > 0) usedVectorInStep = true;
            hits = fuseHybridHitsRrf(bm25Hits, vecHits, {
              limit: 4,
              snippetChars: 320,
              queryTerms: [q],
            });
          }

          for (const h of hits) {
            stepHitFloors.push(h.floor);
            if (!collectedByFloor.has(h.floor)) {
              const modeTag =
                h.matchSource === 'hybrid'
                  ? `双路混合 · 语义 ${h.similarity}`
                  : h.matchSource === 'vector'
                    ? `向量语义 ${h.similarity}`
                    : `匹配度 ${h.score}`;
              collectedByFloor.set(
                h.floor,
                `[#${h.floor} 检索命中 | ${h.speaker}${h.storyTime ? ` | ${h.storyTime}` : ''} | ${modeTag}]\n${h.snippet}`,
              );
            }
          }
        }
        steps.push({
          step: step + 1,
          action: 'search',
          mode: usedVectorInStep ? 'hybrid' : 'bm25',
          gap: String(decision.gap || ''),
          queries,
          hitFloors: [...new Set(stepHitFloors)],
        });
      }

      // 步数达上限但已收集到有效原楼片段时，直接做确定性无损组装，不浪费已查到的证据
      if (collectedByFloor.size > 0) {
        const citedFloors = Array.from(collectedByFloor.keys()).sort((a, b) => a - b);
        const recalledEpochBlock = formatRecalledNonResidentEpochs({
          allEpochs,
          omittedEpochCount,
          requestedEpochNums: [],
          citedFloors,
        });
        const floorBlocks = Array.from(collectedByFloor.entries())
          .sort((a, b) => a[0] - b[0])
          .slice(0, 4)
          .map(([, block]) => block)
          .join('\n\n');
        const fallbackBriefing = [recalledEpochBlock, floorBlocks].filter(Boolean).join('\n\n');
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
      // 安全降级：副模型异常时退回本地 BM25（若开启向量则同步叠加向量语义检索），绝不阻断主对话
      const bm25Hits = userInput
        ? archive.search(userInput, { chat, maxFloorExclusive: hotStartFloor, limit: 6, snippetChars: 280 })
        : [];
      let mergedHits = bm25Hits.filter((h) => h.score >= 2.2).slice(0, 3);

      if (vecEnabled && userInput) {
        try {
          await vectorIndex.syncMissingFromArchive({
            archive,
            chat,
            maxFloorExclusive: hotStartFloor,
            embeddingSettings,
            signal,
          });
          const [qVec] = await requestEmbeddings([userInput], {
            url: embeddingSettings.url,
            apiKey: embeddingSettings.apiKey,
            model: embeddingSettings.model,
            isQuery: true,
            timeoutSec: embeddingSettings.timeoutSec ?? 45,
            signal,
          });
          const vecHits = qVec
            ? vectorIndex.searchByVector(qVec, {
                archive,
                chat,
                maxFloorExclusive: hotStartFloor,
                minSimilarity: embeddingSettings.minSimilarity ?? 0.25,
                limit: 6,
              })
            : [];
          if (vecHits.length > 0) {
            mergedHits = fuseHybridHitsRrf(
              bm25Hits.filter((h) => h.score >= 2.2),
              vecHits,
              { limit: 3, snippetChars: 280, queryTerms: [userInput] },
            );
          }
        } catch {
          // 保持纯本地 BM25 结果
        }
      }

      const hitFloors = mergedHits.map((h) => h.floor);
      const recalledEpochBlock = formatRecalledNonResidentEpochs({
        allEpochs,
        omittedEpochCount,
        requestedEpochNums: matchNonResidentEpochsByTokens(allEpochs, omittedEpochCount, userInput),
        citedFloors: hitFloors,
      });
      const floorLines = mergedHits
        .map((h) => `[#${h.floor} ${h.speaker}${h.storyTime ? ` · ${h.storyTime}` : ''}] ${h.snippet}`)
        .join('\n');
      const fallbackBriefing = [recalledEpochBlock, floorLines].filter(Boolean).join('\n\n');

      return {
        triggered: Boolean(fallbackBriefing),
        reason: `探针副模型异常（${err?.message || '未知错误'}），已自动降级为本地${vecEnabled ? '混合' : ' BM25 '}检索`,
        error: String(err?.message || err),
        briefing: fallbackBriefing,
        steps,
        citedFloors: hitFloors,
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

/**
 * 当主模型开启了「常驻章节上限」且本轮命中更早的未常驻章节时，将该章完整无缩略简介原样调出注入尾部简报。
 */
function formatRecalledNonResidentEpochs({
  allEpochs,
  omittedEpochCount,
  requestedEpochNums = [],
  citedFloors = [],
}) {
  if (!Array.isArray(allEpochs) || omittedEpochCount <= 0) return '';
  const pickedIndices = new Set();

  for (const num of requestedEpochNums) {
    const idx = num - 1;
    if (idx >= 0 && idx < omittedEpochCount) pickedIndices.add(idx);
  }
  for (const floor of citedFloors) {
    for (let idx = 0; idx < omittedEpochCount; idx += 1) {
      const ep = allEpochs[idx];
      if (ep && floor >= ep.startFloor && floor <= ep.endFloor) {
        pickedIndices.add(idx);
      }
    }
  }

  if (pickedIndices.size === 0) return '';
  const sorted = Array.from(pickedIndices).sort((a, b) => a - b).slice(0, 4);
  const lines = ['【按需调出的早期完整章节脉络】'];
  for (const idx of sorted) {
    const ep = allEpochs[idx];
    const timeTag = ep.timeSpan ? ` | ${ep.timeSpan}` : '';
    lines.push(`- [#${ep.startFloor}–#${ep.endFloor}${timeTag}] 《${ep.title}》：${ep.summary}`);
  }
  return lines.join('\n');
}

function matchNonResidentEpochsByTokens(allEpochs, omittedEpochCount, queryText) {
  if (!Array.isArray(allEpochs) || omittedEpochCount <= 0 || !queryText) return [];
  const qTokens = new Set(tokenizeText(queryText, { forQuery: true }).filter((t) => t && t.length >= 2));
  if (qTokens.size === 0) return [];
  const scored = [];
  for (let idx = 0; idx < omittedEpochCount; idx += 1) {
    const ep = allEpochs[idx];
    const docTokens = tokenizeText(`${ep.title || ''} ${(ep.keyEntities || []).join(' ')} ${ep.summary || ''}`, {
      forQuery: true,
    });
    let hits = 0;
    for (const tok of docTokens) {
      if (qTokens.has(tok)) hits += 1;
    }
    if (hits >= 2) scored.push({ num: idx + 1, hits });
  }
  scored.sort((a, b) => b.hits - a.hits);
  return scored.slice(0, 2).map((x) => x.num);
}
