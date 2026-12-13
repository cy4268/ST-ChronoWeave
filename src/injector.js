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
 */
export function compileEpochsPrompt(activeEpochs) {
  if (!Array.isArray(activeEpochs) || activeEpochs.length === 0) {
    return '';
  }
  const lines = [
    '<chronoweave_past_epochs>',
    '【前情章节脉络（早期楼层已折叠，以下为按时间顺序归档的核心经过）】',
  ];
  for (const ep of activeEpochs) {
    const timeTag = ep.timeSpan ? ` | ${ep.timeSpan}` : '';
    lines.push(`- [#${ep.startFloor}–#${ep.endFloor}${timeTag}] 《${ep.title}》：${ep.summary}`);
  }
  lines.push('</chronoweave_past_epochs>');
  return lines.join('\n');
}

/**
 * 按近期在场上下文筛选并做认知视角隔离的活跃信念卡。
 */
export function selectSceneScopedBeliefs(activeBeliefs, { recentSceneText = '', primaryCharName = '', maxCards = 28 } = {}) {
  if (!Array.isArray(activeBeliefs) || activeBeliefs.length === 0) {
    return { objective: [], perspective: [] };
  }

  const sceneLower = `${primaryCharName} ${recentSceneText}`.toLowerCase();
  const primaryLower = String(primaryCharName || '').trim().toLowerCase();

  const scoredObjective = [];
  const scoredPerspective = [];

  for (const b of activeBeliefs) {
    if (!b || !b.claim) continue;
    const subjectLower = b.subject.toLowerCase();
    const inScene = subjectLower && sceneLower.includes(subjectLower);
    const weight = (b.pinned ? 100 : 0) + (inScene ? 20 : 0) + Math.max(0, b.validFrom?.floor ?? 0) * 0.01;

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
  for (let i = Math.max(0, chat.length - 5); i < chat.length; i += 1) {
    const t = extractCleanMessageText(chat[i], stripTags);
    if (t) recentTexts.push(t);
  }
  const recentSceneText = recentTexts.join('\n');

  const { objective, perspective } = selectSceneScopedBeliefs(projection.activeBeliefs, {
    recentSceneText,
    primaryCharName,
  });
  const openThreads = projection.openThreads.slice(-10);
  const cleanScout = String(scoutBriefing || '').trim();

  if (objective.length === 0 && perspective.length === 0 && openThreads.length === 0 && !cleanScout) {
    return '';
  }

  const sections = ['<chronoweave_context_briefing>'];
  sections.push('【当前叙事状态与记忆备忘（仅供续写保持前后一致，请自然融入表演，勿在正文中机械播报条目）】');

  if (objective.length > 0) {
    sections.push('■ 既成客观状态：');
    for (const b of objective) {
      const floorRef = b.validFrom?.floor >= 0 ? ` [#${b.validFrom.floor}]` : '';
      sections.push(`- ${b.subject}（${b.topic}）：${b.claim}${floorRef}`);
    }
  }

  if (perspective.length > 0) {
    sections.push('■ 角色主观认知边界（注意：仅对应角色本人知晓或误以为如此，其他未获知的角色不得跨视角全知）：');
    for (const b of perspective) {
      const floorRef = b.validFrom?.floor >= 0 ? ` [#${b.validFrom.floor}]` : '';
      sections.push(`- 仅「${b.holderName}」视角｜${b.subject}（${b.topic}）：${b.claim}${floorRef}`);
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
