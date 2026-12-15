/**
 * 分块冻结水位规划器与睡眠期异步整理器（Sleep-Time Consolidator）。
 *
 * 核心设计：
 * 1. 前缀缓存保护（Epoch Chunking）：
 *    未冻结热区楼层数在 `[hotWindowMin, hotWindowMax]` 之间波动时，绝不每楼移动隐藏边界，
 *    连续十余轮保持聊天前缀逐字节恒定，最大化命中大模型 API 的 KV Prefix Cache；
 * 2. 满幕归档 vs 手动即时提炼：
 *    - 自动睡眠整理：当未冻结楼层超过 `hotWindowMax` 时，将最老的一批楼层（保留最近 `hotWindowMin` 楼在热区）打包冻结为新章节并演化信念；
 *    - 玩家手动点击「立即提炼」：若楼层尚少未超 `hotWindowMin`，仅提炼/更新信念卡与伏笔而不隐藏热区原文，方便新开档随时体验与校准。
 */

import { completeSidecarPrompt, parseLooseJsonObject } from './llm.js';
import { buildConsolidationUserPrompt, CONSOLIDATION_SYSTEM_PROMPT } from './prompts.js';
import { applyMemoryEvolution, projectActiveTimeline, resolveBeliefCategory } from './store.js';
import { extractCleanMessageText, getActiveSwipeId, isTrackableChatMessage } from './host.js';

/**
 * 计算当前聊天的热区与分块归档计划。
 *
 * @param {any[]} chat
 * @param {any} projection
 * @param {any} settings
 * @param {{ continueToMin?: boolean }} [options] `continueToMin=true` 用于已触发归档后的连续追赶批次，直至热区回落到 `hotWindowMin`
 */
export function computeEpochWindow(chat, projection, settings, options = {}) {
  if (!Array.isArray(chat) || chat.length === 0) {
    return {
      frozenUntilFloor: -1,
      hotStartFloor: 0,
      unfrozenFloors: [],
      needsEpochFreeze: false,
      remainingOverflowFloors: 0,
      freezeRange: null,
    };
  }

  const frozenUntil = projection?.effectiveFrozenUntilFloor ?? -1;
  const unfrozenFloors = [];
  for (let i = Math.max(0, frozenUntil + 1); i < chat.length; i += 1) {
    if (isTrackableChatMessage(chat[i])) {
      unfrozenFloors.push(i);
    }
  }

  const hotStartFloor = unfrozenFloors.length > 0 ? unfrozenFloors[0] : chat.length;
  const minHot = Math.max(4, Number(settings?.hotWindowMin) || 16);
  const maxHot = Math.max(minHot + 4, Number(settings?.hotWindowMax) || 28);
  const threshold = options.continueToMin ? minHot : maxHot;

  if (unfrozenFloors.length > threshold) {
    const normalBatch = Math.max(6, maxHot - minHot);
    const overflow = unfrozenFloors.length - minHot;
    // 日常逐轮推进与两幕以内小积压（overflow <= 2 倍单幕，如 <= 24 楼）保持精细单幕（12 楼）；导入百楼/三百楼历史长存档（overflow > 2 倍单幕）时按 3 倍单幕（上限 36 楼）高速追平
    const maxBatch = overflow > normalBatch * 2
      ? Math.min(36, normalBatch * 3)
      : normalBatch;
    const freezeSlice = unfrozenFloors.slice(0, Math.min(overflow, maxBatch));
    return {
      frozenUntilFloor: frozenUntil,
      hotStartFloor,
      unfrozenFloors,
      needsEpochFreeze: freezeSlice.length > 0,
      remainingOverflowFloors: Math.max(0, overflow - freezeSlice.length),
      freezeRange: freezeSlice.length > 0
        ? { startFloor: freezeSlice[0], endFloor: freezeSlice[freezeSlice.length - 1], floors: freezeSlice }
        : null,
    };
  }

  return {
    frozenUntilFloor: frozenUntil,
    hotStartFloor,
    unfrozenFloors,
    needsEpochFreeze: false,
    remainingOverflowFloors: 0,
    freezeRange: null,
  };
}

/**
 * 执行一次记忆整理（自动分幕归档或手动即时信念提炼）。
 *
 * @param {{
 *   chat: any[],
 *   state: any,
 *   settings: any,
 *   forceManual?: boolean,
 *   signal?: AbortSignal
 * }} params
 */
export async function runMemoryConsolidation(params) {
  const startedAt = Date.now();
  const { chat, state, settings, forceManual = false, signal } = params;
  if (!Array.isArray(chat) || chat.length === 0 || !state) {
    return { executed: false, reason: '当前聊天为空' };
  }

  const projection = projectActiveTimeline(state, chat);
  const plan = computeEpochWindow(chat, projection, settings, {
    continueToMin: Boolean(params.continueToMin),
  });

  let targetFloors = [];
  let shouldCreateEpoch = false;

  if (plan.needsEpochFreeze && plan.freezeRange) {
    targetFloors = plan.freezeRange.floors;
    shouldCreateEpoch = true;
  } else if (forceManual && plan.unfrozenFloors.length > 0) {
    const minHot = Math.max(4, Number(settings?.hotWindowMin) || 16);
    if (plan.unfrozenFloors.length > minHot) {
      // 超出最低热区水位时，手动操作同样可归档溢出部分
      targetFloors = plan.unfrozenFloors.slice(0, plan.unfrozenFloors.length - minHot);
      shouldCreateEpoch = true;
    } else {
      // 楼层较少时，只提炼最近未整理楼层的信念卡与伏笔，不折叠隐藏原文
      targetFloors = plan.unfrozenFloors.slice(-Math.min(12, plan.unfrozenFloors.length));
      shouldCreateEpoch = false;
    }
  } else {
    return {
      executed: false,
      reason: `热区当前 ${plan.unfrozenFloors.length} 楼（上限水位 ${settings?.hotWindowMax ?? 28} 楼），保持前缀冻结以复用缓存`,
    };
  }

  if (targetFloors.length === 0) {
    return { executed: false, reason: '没有需要整理的有效对话楼层' };
  }

  const startFloor = targetFloors[0];
  const endFloor = targetFloors[targetFloors.length - 1];
  const endSwipeId = getActiveSwipeId(chat[endFloor]);
  const stripTags = settings?.stripTags ?? ['think', 'thinking'];

  const transcriptLines = [];
  for (const floor of targetFloors) {
    const msg = chat[floor];
    const clean = extractCleanMessageText(msg, stripTags);
    if (!clean) continue;
    const speaker = msg.name || (msg.is_user ? '玩家' : '角色');
    const clipped = clean.length > 1800 ? `${clean.slice(0, 1800)}…` : clean;
    transcriptLines.push(`[#${floor} ${speaker}]\n${clipped}`);
  }

  if (transcriptLines.length === 0) {
    return { executed: false, reason: '选定楼层清洗后无有效正文' };
  }

  const activeBeliefsForPrompt = projection.activeBeliefs
    .map(
      (b) =>
        `- id="${b.id}" | [${resolveBeliefCategory(b)}|${b.holder}] ${b.subject} · ${b.topic}：${b.claim}${b.pinned ? ' [玩家已钉住，禁止覆盖]' : ''}`,
    )
    .join('\n');

  const openThreadsForPrompt = projection.openThreads
    .map((t) => `- id="${t.id}" | [${t.kind}] ${t.title}${t.detail ? `（${t.detail}）` : ''}`)
    .join('\n');

  const userPrompt = buildConsolidationUserPrompt({
    startFloor,
    endFloor,
    floorsTranscript: transcriptLines.join('\n\n'),
    activeBeliefsForPrompt,
    openThreadsForPrompt,
  });

  const rawResp = await completeSidecarPrompt({
    systemPrompt: CONSOLIDATION_SYSTEM_PROMPT,
    userPrompt,
    maxTokens: settings?.customApi?.maxTokens ?? 2200,
    temperature: 0.2,
    signal,
    purpose: '睡眠期记忆整理',
  });

  const parsed = parseLooseJsonObject(rawResp);
  if (!parsed) {
    throw new Error('整理模型返回的内容无法解析为 JSON 对象');
  }

  const storyTimeEnd = typeof parsed.storyTimeEnd === 'string' ? parsed.storyTimeEnd.trim() : '';
  if (storyTimeEnd && chat[endFloor]) {
    chat[endFloor].extra = { ...(chat[endFloor].extra || {}), cw_story_time: storyTimeEnd };
  }

  const delta = {
    beliefs: Array.isArray(parsed.beliefs) ? parsed.beliefs : [],
    retireBeliefIds: Array.isArray(parsed.retireBeliefIds) ? parsed.retireBeliefIds : [],
    newThreads: Array.isArray(parsed.newThreads) ? parsed.newThreads : [],
    resolveThreads: Array.isArray(parsed.resolveThreads) ? parsed.resolveThreads : [],
    epoch: shouldCreateEpoch && parsed.epoch && typeof parsed.epoch === 'object'
      ? {
          startFloor,
          endFloor,
          endSwipeId,
          title: parsed.epoch.title,
          summary: parsed.epoch.summary,
          timeSpan: parsed.epoch.timeSpan || storyTimeEnd,
          keyEntities: parsed.epoch.keyEntities,
        }
      : null,
  };

  const applied = applyMemoryEvolution(
    state,
    delta,
    { floor: endFloor, swipeId: endSwipeId, storyTime: storyTimeEnd },
    chat,
  );

  const report = {
    executed: true,
    mode: shouldCreateEpoch ? 'epoch_freeze' : 'belief_refresh',
    startFloor,
    endFloor,
    storyTimeEnd,
    ...applied,
    elapsedMs: Date.now() - startedAt,
    timestamp: Date.now(),
  };

  state.diagnostics.lastConsolidation = report;
  state.diagnostics.lastError = null;
  return report;
}
