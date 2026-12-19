/**
 * 缓存感知上下文编译器与认知视角隔离注入器（Cache-Aware Context Injector）。
 *
 * 双槽分离策略：
 * 1. 顶层冻结章节槽（`chronoweave_epochs`，默认 depth = 9999）：
 *    仅放已冻结归档的 `activeEpochs`。在弹性热区水位未满的十余轮对话中逐字不变，保护 API 前缀缓存；
 * 2. 尾部动态简报槽（`chronoweave_briefing`，默认 depth = 1）：
 *    贴近最新对话放入「在场相关活跃信念 + 未决伏笔 + 本轮探针调阅的原楼证据」，
 *    并严格执行 `holder` 视角隔离——不在场的其他角色私密认知不混入，在场角色的主观认知显式标注归属。
 */

import {
  clearAllExtensionPrompts,
  EXTENSION_PROMPT_IN_CHAT,
  EXTENSION_PROMPT_ROLE_SYSTEM,
  extractCleanMessageText,
  isTrackableChatMessage,
  PROMPT_KEYS,
  restoreHiddenFloors,
} from './host.js';
import { isCurrentLocationBelief, normalizeBeliefVeracity, resolveBeliefCategory } from './store.js';
import { tokenizeText } from './tokenizer.js';

/**
 * 同步归档旧楼层的 `is_system` 隐藏标记（仅在分块冻结边界变化或开关切换时产生改动）。
 */
export function syncArchivedFloorVisibility(chat, effectiveFrozenUntilFloor, settings) {
  if (!Array.isArray(chat)) return { hiddenCount: 0, restoredCount: 0 };

  if (!settings?.enabled || !settings?.hideArchivedFloors || effectiveFrozenUntilFloor < 0) {
    const restoredCount = restoreHiddenFloors(chat);
    return { hiddenCount: 0, restoredCount };
  }

  let hiddenCount = 0;
  let restoredCount = 0;

  for (let floor = 0; floor < chat.length; floor += 1) {
    const msg = chat[floor];
    if (!msg || typeof msg !== 'object') continue;

    if (floor <= effectiveFrozenUntilFloor) {
      if (isTrackableChatMessage(msg) && !msg.is_system) {
        msg.is_system = true;
        msg.extra = { ...(msg.extra || {}), cw_hidden: true };
        hiddenCount += 1;
      } else if (msg.extra?.cw_hidden === true) {
        hiddenCount += 1;
      }
    } else if (msg.extra?.cw_hidden === true) {
      // 当玩家回退或调大热区窗口后，越界楼层自动恢复可见
      msg.is_system = false;
      delete msg.extra.cw_hidden;
      restoredCount += 1;
    }
  }

  return { hiddenCount, restoredCount };
}

/**
 * 编译顶层稳定章节概览文本（幕内恒定）。
 *
 * - `maxEpochs > 0`（默认 `16`）：主模型顶层常驻最近 `maxEpochs` 章完整简介，更早章节不塞缩略残片，交由探针在相关时按需原样完整调出；
 * - `maxEpochs <= 0`（填 `0`）：全量发送所有已冻结章节的完整简介，不设章数上限。
 */
export function compileEpochsPrompt(activeEpochs, { maxEpochs = 16 } = {}) {
  if (!Array.isArray(activeEpochs) || activeEpochs.length === 0) {
    return '';
  }
  const parsed = maxEpochs === undefined || maxEpochs === null ? 16 : Number(maxEpochs);
  const cap = Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
  const omittedCount = cap > 0 && activeEpochs.length > cap ? activeEpochs.length - cap : 0;
  const residentEpochs = omittedCount > 0 ? activeEpochs.slice(-cap) : activeEpochs;

  const lines = [
    '<chronoweave_past_epochs>',
    '【前情章节脉络（早期楼层已折叠，以下为按时间顺序归档的核心经过）】',
  ];
  if (omittedCount > 0) {
    lines.push(
      `（注：更早的 ${omittedCount} 幕归档章节未在顶层常驻，若当前话题涉及早期脉络，已由尾部记忆简报按需原样调出）`,
    );
  }
  for (let idx = 0; idx < residentEpochs.length; idx += 1) {
    const ep = residentEpochs[idx];
    const timeTag = ep.timeSpan ? ` | ${ep.timeSpan}` : '';
    lines.push(`- [#${ep.startFloor}–#${ep.endFloor}${timeTag}] 《${ep.title}》：${ep.summary}`);
  }
  lines.push('</chronoweave_past_epochs>');
  return lines.join('\n');
}

/**
 * 按近期在场上下文 + 词元相关性筛选并做认知视角隔离的活跃信念卡。
 * 支持百楼以上高上下文：即便第 #3 楼的早期活跃信念排在几十张新卡之前，只要本轮提问命中其主体/维度/断言词元即优先召回。
 */
export function selectSceneScopedBeliefs(
  activeBeliefs,
  { recentSceneText = '', focusText = '', primaryCharName = '', maxCards = 32 } = {},
) {
  if (!Array.isArray(activeBeliefs) || activeBeliefs.length === 0) {
    return { objective: [], perspective: [] };
  }

  const sceneLower = `${primaryCharName} ${focusText} ${recentSceneText}`.toLowerCase();
  const focusLower = String(focusText || '').toLowerCase();
  const primaryLower = String(primaryCharName || '').trim().toLowerCase();
  const focusTokenSet = new Set(
    tokenizeText(focusText, { forQuery: true }).filter((tok) => tok && tok.length >= 2),
  );
  const sceneTokenSet = new Set(
    tokenizeText(recentSceneText, { forQuery: true }).filter((tok) => tok && tok.length >= 2),
  );

  const scoredObjective = [];
  const scoredPerspective = [];

  for (const b of activeBeliefs) {
    if (!b || !b.claim) continue;
    const subjectLower = b.subject.toLowerCase();
    const inFocus = Boolean(subjectLower && focusLower.includes(subjectLower));
    const inScene = Boolean(subjectLower && sceneLower.includes(subjectLower));
    let focusOverlap = 0;
    let ambientOverlap = 0;
    if (focusTokenSet.size > 0 || sceneTokenSet.size > 0) {
      const cardTokens = new Set(
        tokenizeText(`${b.subject || ''} ${b.topic || ''} ${b.claim || ''}`, { forQuery: true }).filter(
          (tok) => tok && tok.length >= 2,
        ),
      );
      for (const tok of cardTokens) {
        if (focusTokenSet.has(tok)) focusOverlap += 1;
        else if (sceneTokenSet.has(tok)) ambientOverlap += 1;
      }
    }
    const isCurrentLoc = isCurrentLocationBelief(b);
    const weight =
      (b.pinned ? 100 : 0) +
      (isCurrentLoc ? 28 : 0) +
      (inFocus ? 32 : inScene ? 18 : 0) +
      Math.min(56, focusOverlap * 16 + ambientOverlap * 4) +
      Math.max(0, b.validFrom?.floor ?? 0) * 0.01;

    if (b.holder === 'objective') {
      scoredObjective.push({ belief: b, weight });
    } else if (b.holder.startsWith('npc:')) {
      const holderName = b.holder.slice(4).trim();
      const holderLower = holderName.toLowerCase();
      // 视角隔离门：只有当前在场角色或主角色卡本人的主观认知才注入，杜绝无关角色秘密串戏
      if (!sceneLower.trim() || (holderLower && (holderLower === primaryLower || sceneLower.includes(holderLower)))) {
        scoredPerspective.push({ belief: b, holderName, weight: weight + 10 });
      }
    }
  }

  scoredObjective.sort((a, b) => b.weight - a.weight);
  scoredPerspective.sort((a, b) => b.weight - a.weight);

  const objBudget = Math.max(8, Math.floor(maxCards * 0.65));
  const perspBudget = Math.max(4, maxCards - objBudget);

  return {
    objective: scoredObjective.slice(0, objBudget).map((x) => x.belief),
    perspective: scoredPerspective.slice(0, perspBudget).map((x) => ({ ...x.belief, holderName: x.holderName })),
  };
}

/**
 * 挑选需要注入「近期已了结事项（反向防重提记忆）」的已办结约定与伏笔：
 * 1. 最近 `recentWindowFloors`（默认 120 楼，约 3~4 幕）内刚办结的事项优先入选，防止原楼刚滑出热区后主 AI 惯性重复催办；
 * 2. 更早办结的旧事项平时自动休眠不占空间，一旦本轮对话词元重新提及该话题则即时唤醒防失忆重提。
 */
export function selectRecentResolvedThreads(
  resolvedThreads,
  { currentFloor = 0, focusText = '', recentSceneText = '', recentWindowFloors = 120, maxItems = 4 } = {},
) {
  if (!Array.isArray(resolvedThreads) || resolvedThreads.length === 0) return [];

  const focusTokens = new Set(
    tokenizeText(focusText, { forQuery: true }).filter((tok) => tok && tok.length >= 2),
  );
  const sceneTokens = new Set(
    tokenizeText(recentSceneText, { forQuery: true }).filter((tok) => tok && tok.length >= 2),
  );

  const candidates = [];
  for (const t of resolvedThreads) {
    if (!t || !t.title) continue;
    const resFloor = typeof t.resolvedAt?.floor === 'number' ? t.resolvedAt.floor : -1;
    // 手动办结（floor === -1）视为当前最新办结
    const effectiveFloor = resFloor < 0 ? currentFloor : resFloor;
    const ageFloors = Math.max(0, currentFloor - effectiveFloor);
    const isRecent = resFloor < 0 || ageFloors <= recentWindowFloors;

    let focusHits = 0;
    let sceneHits = 0;
    if (focusTokens.size > 0 || sceneTokens.size > 0) {
      const threadTokens = new Set(
        tokenizeText(`${t.title || ''} ${t.detail || ''} ${t.resolvedAt?.outcome || ''}`, {
          forQuery: true,
        }).filter((tok) => tok && tok.length >= 2),
      );
      for (const tok of threadTokens) {
        if (focusTokens.has(tok)) focusHits += 1;
        else if (sceneTokens.has(tok)) sceneHits += 1;
      }
    }

    if (!isRecent && focusHits === 0 && sceneHits < 2) {
      continue;
    }

    const weight =
      focusHits * 25 +
      sceneHits * 8 +
      (isRecent ? Math.max(2, 30 - ageFloors * 0.2) : 0) +
      effectiveFloor * 0.01;
    candidates.push({ thread: t, weight });
  }

  candidates.sort((a, b) => b.weight - a.weight);
  return candidates.slice(0, Math.max(1, maxItems)).map((x) => x.thread);
}

function formatVeracityPrefix(belief) {
  const v = normalizeBeliefVeracity(belief?.veracity);
  if (v === 'rumor') return '【传闻未证实】';
  if (v === 'lie') return '【受谎言误导认知】';
  if (v === 'dream') return '【梦境/幻觉余波（非现实发生）】';
  return '';
}

/**
 * 编译尾部动态上下文简报（自然叙事备忘录风格，避免机械电子表格破坏小说文风）。
 */
export function compileTailBriefingPrompt({
  projection,
  chat = [],
  primaryCharName = '',
  scoutBriefing = '',
  stripTags = ['think', 'thinking'],
}) {
  if (!projection) return '';

  const recentTexts = [];
  let focusText = '';
  for (let i = Math.max(0, chat.length - 5); i < chat.length; i += 1) {
    const t = extractCleanMessageText(chat[i], stripTags);
    if (t) {
      recentTexts.push(t);
      if (i === chat.length - 1) {
        focusText = t;
      }
    }
  }
  const recentSceneText = recentTexts.join('\n');

  const { objective, perspective } = selectSceneScopedBeliefs(projection.activeBeliefs, {
    recentSceneText,
    focusText,
    primaryCharName,
  });
  const openThreads = projection.openThreads.slice(-10);
  const recentResolved = selectRecentResolvedThreads(projection.resolvedThreads, {
    currentFloor: chat.length,
    focusText,
    recentSceneText,
  });
  const cleanScout = String(scoutBriefing || '').trim();

  if (
    objective.length === 0 &&
    perspective.length === 0 &&
    openThreads.length === 0 &&
    recentResolved.length === 0 &&
    !cleanScout
  ) {
    return '';
  }

  const sections = ['<chronoweave_context_briefing>'];
  sections.push('【当前叙事状态与记忆备忘（仅供续写保持前后一致，请自然融入表演，勿在正文中机械播报条目）】');

  if (objective.length > 0) {
    const locCards = [];
    const itemCards = [];
    const factCards = [];
    for (const b of objective) {
      const cat = resolveBeliefCategory(b);
      if (cat === 'location') locCards.push(b);
      else if (cat === 'item') itemCards.push(b);
      else factCards.push(b);
    }

    if (locCards.length > 0) {
      sections.push('■ 当前位置与关联据点：');
      for (const b of locCards) {
        const floorRef = b.validFrom?.floor >= 0 ? ` [#${b.validFrom.floor}]` : '';
        sections.push(`- ${b.subject}（${b.topic}）：${b.claim}${floorRef}`);
      }
    }
    if (itemCards.length > 0) {
      sections.push('■ 随身与存放重要器物：');
      for (const b of itemCards) {
        const floorRef = b.validFrom?.floor >= 0 ? ` [#${b.validFrom.floor}]` : '';
        sections.push(`- ${b.subject}（${b.topic}）：${b.claim}${floorRef}`);
      }
    }
    if (factCards.length > 0) {
      sections.push('■ 既成客观状态：');
      for (const b of factCards) {
        const floorRef = b.validFrom?.floor >= 0 ? ` [#${b.validFrom.floor}]` : '';
        const vTag = formatVeracityPrefix(b);
        sections.push(`- ${vTag}${b.subject}（${b.topic}）：${b.claim}${floorRef}`);
      }
    }
  }

  if (perspective.length > 0) {
    sections.push('■ 角色主观认知防穿帮边界（硬约束：角色言行与推理只能基于其自身知晓的信息；凡标注某角色「不知情/仍以为/传闻/梦境」的事项，哪怕上方客观状态另有真相，该角色也绝不可未卜先知，且梦境幻觉与未证实传闻绝不可当作客观现实）：');
    for (const b of perspective) {
      const floorRef = b.validFrom?.floor >= 0 ? ` [#${b.validFrom.floor}]` : '';
      const vTag = formatVeracityPrefix(b);
      sections.push(`- 仅「${b.holderName}」视角｜${vTag}${b.subject}（${b.topic}）：${b.claim}${floorRef}`);
    }
  }

  if (openThreads.length > 0) {
    const kindLabel = { promise: '约定', mystery: '悬念', threat: '隐患', goal: '目标' };
    sections.push('■ 尚未了结的约定与伏笔（未到触发时机无需强行揭晓，但不可自相矛盾）：');
    for (const t of openThreads) {
      const label = kindLabel[t.kind] || '伏笔';
      const detail = t.detail ? ` —— ${t.detail}` : '';
      sections.push(`- [${label}] ${t.title}${detail}`);
    }
  }

  if (recentResolved.length > 0) {
    sections.push('■ 近期已了结事项（均已履行或作废，切勿再作为未完成待办重提或催促）：');
    for (const t of recentResolved) {
      const resFloor = t.resolvedAt?.floor;
      const floorRef = typeof resFloor === 'number' && resFloor >= 0 ? ` [#${resFloor}]` : '';
      const outcome = t.resolvedAt?.outcome ? ` —— ${t.resolvedAt.outcome}` : '';
      sections.push(`- [已办结] ${t.title}${outcome}${floorRef}`);
    }
  }

  if (cleanScout) {
    sections.push('■ 本轮关联往事原楼核实：');
    sections.push(cleanScout);
  }

  sections.push('</chronoweave_context_briefing>');
  return sections.join('\n');
}

/**
 * 将双槽提示词刷新写入 SillyTavern 宿主。
 */
export function flushPromptsToHost(ctx, { epochsPrompt = '', briefingPrompt = '', settings }) {
  if (!ctx || typeof ctx.setExtensionPrompt !== 'function') return;
  if (!settings?.enabled) {
    clearAllExtensionPrompts(ctx);
    return;
  }

  ctx.setExtensionPrompt(
    PROMPT_KEYS.EPOCHS,
    epochsPrompt,
    EXTENSION_PROMPT_IN_CHAT,
    settings.epochDepth ?? 9999,
    false,
    EXTENSION_PROMPT_ROLE_SYSTEM,
  );

  ctx.setExtensionPrompt(
    PROMPT_KEYS.BRIEFING,
    briefingPrompt,
    EXTENSION_PROMPT_IN_CHAT,
    settings.stateDepth ?? 1,
    false,
    EXTENSION_PROMPT_ROLE_SYSTEM,
  );
}
