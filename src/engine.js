/**
 * ChronoWeave 运行时总控协调器（Engine Coordinator）。
 *
 * 负责串联：
 * - L0 原楼全文索引（RawArchiveIndex + IndexedDB 快照恢复）
 * - L1/L2 双时态状态投影（projectActiveTimeline）
 * - 生成前闭环探针拦截（interceptBeforeGeneration）
 * - 回复后空闲期异步睡眠整理（scheduleSleepConsolidation）
 * - 可选主模型原生 Function Tool 注册（syncNativeFunctionTools）
 * - UI 观察者订阅通知
 */

import { RawArchiveIndex } from './bm25.js';
import { clearAllCachedIndexes, loadCachedIndexSnapshot, saveCachedIndexSnapshot } from './idb-cache.js';
import {
  applyMemoryEvolution,
  editBeliefManually,
  ensureChatMemoryState,
  projectActiveTimeline,
} from './store.js';
import { SidecarScout } from './scout.js';
import { computeEpochWindow, runMemoryConsolidation } from './consolidator.js';
import {
  compileEpochsPrompt,
  compileTailBriefingPrompt,
  flushPromptsToHost,
  syncArchivedFloorVisibility,
} from './injector.js';
import {
  clearAllExtensionPrompts,
  extractCleanMessageText,
  getCurrentChatScopeId,
  getHostContext,
  restoreHiddenFloors,
} from './host.js';
import { getSettings } from './settings.js';

const NATIVE_TOOL_NAMES = Object.freeze({
  SEARCH: 'chronoweave_search_archive',
  READ_FLOORS: 'chronoweave_read_floors',
});

export class ChronoWeaveEngine {
  constructor() {
    this.archive = new RawArchiveIndex();
    this.scout = new SidecarScout();
    this.activeScopeId = null;
    this.isConsolidating = false;
    this.isProbing = false;
    this.lastScoutBriefing = '';
    this._subscribers = new Set();
    this._idleTimer = null;
    this._consolidationAbort = null;
    this._toolsRegistered = false;
  }

  subscribe(listener) {
    if (typeof listener === 'function') {
      this._subscribers.add(listener);
      return () => this._subscribers.delete(listener);
    }
    return () => {};
  }

  notify() {
    const snapshot = this.getViewModel();
    for (const fn of this._subscribers) {
      try {
        fn(snapshot);
      } catch (err) {
        console.warn('[ChronoWeave] subscriber error:', err);
      }
    }
  }

  /**
   * 切换或首次载入聊天时，恢复本地全文索引并刷新时间线投影与注入槽。
   */
  async hydrateCurrentChat() {
    this._cancelPendingConsolidation();
    const ctx = getHostContext();
    const settings = getSettings(ctx);
    const scopeId = getCurrentChatScopeId(ctx);
    this.activeScopeId = scopeId;
    this.lastScoutBriefing = '';
    this.scout.clearCache();

    if (!ctx || !Array.isArray(ctx.chat)) {
      this.archive = new RawArchiveIndex();
      this.notify();
      return;
    }

    this.archive = new RawArchiveIndex();
    if (scopeId) {
      const cached = await loadCachedIndexSnapshot(scopeId);
      if (cached) {
        this.archive.hydrate(cached);
      }
    }

    const syncStats = this.archive.syncFromChat(ctx.chat, { stripTags: settings.stripTags });
    if (scopeId && (syncStats.updated > 0 || syncStats.pruned > 0 || this.archive.dirty)) {
      await saveCachedIndexSnapshot(scopeId, this.archive.serialize());
      this.archive.dirty = false;
    }

    this.refreshContextProjection({ scoutBriefing: '' });
    await this.syncNativeFunctionTools();
    this.notify();
  }

  /**
   * 发生消息编辑、删楼或切 Swipe 时：无需任何复杂重放，直接增量同步索引并重做时间线纯函数投影！
   */
  async onTimelineMutated() {
    const ctx = getHostContext();
    if (!ctx || !Array.isArray(ctx.chat)) return;
    const settings = getSettings(ctx);
    const scopeId = getCurrentChatScopeId(ctx);

    this.scout.clearCache();
    this.archive.syncFromChat(ctx.chat, { stripTags: settings.stripTags });
    if (scopeId && this.archive.dirty) {
      await saveCachedIndexSnapshot(scopeId, this.archive.serialize());
      this.archive.dirty = false;
    }

    this.refreshContextProjection({ scoutBriefing: '' });
    this.notify();
  }

  /**
   * AI 回复渲染完毕后：增量更新全文索引，并在突破水位时排入空闲期睡眠整理队列。
   */
  async onCharacterMessageRendered() {
    const ctx = getHostContext();
    if (!ctx || !Array.isArray(ctx.chat)) return;
    const settings = getSettings(ctx);
    if (!settings.enabled) return;

    const scopeId = getCurrentChatScopeId(ctx);
    this.archive.syncFromChat(ctx.chat, { stripTags: settings.stripTags });
    if (scopeId && this.archive.dirty) {
      await saveCachedIndexSnapshot(scopeId, this.archive.serialize());
      this.archive.dirty = false;
    }

    const { state } = ensureChatMemoryState(ctx.chatMetadata);
    const projection = projectActiveTimeline(state, ctx.chat);
    const windowPlan = computeEpochWindow(ctx.chat, projection, settings);

    if (settings.sleepConsolidation && windowPlan.needsEpochFreeze) {
      this.scheduleSleepConsolidation();
    } else {
      this.refreshContextProjection({ scoutBriefing: this.lastScoutBriefing });
      this.notify();
    }
  }

  /**
   * 趁用户阅读回复与打字思考的空闲窗口异步跑记忆整理，不卡主界面。
   */
  scheduleSleepConsolidation(delayMs = 800) {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      const runTask = () => {
        this.triggerConsolidation({ forceManual: false }).catch((err) => {
          console.warn('[ChronoWeave] sleep consolidation failed:', err);
        });
      };
      if (typeof globalThis.requestIdleCallback === 'function') {
        globalThis.requestIdleCallback(() => runTask(), { timeout: 2500 });
      } else {
        runTask();
      }
    }, delayMs);
  }

  /**
   * 执行整理（自动满幕冻结 或 玩家点击手动立即提炼）。
   */
  async triggerConsolidation({ forceManual = true } = {}) {
    const ctx = getHostContext();
    if (!ctx || !Array.isArray(ctx.chat)) {
      return { executed: false, reason: '当前无活动聊天' };
    }
    if (this.isConsolidating) {
      return { executed: false, reason: '后台正在整理记忆，请稍候' };
    }

    const settings = getSettings(ctx);
    const { state } = ensureChatMemoryState(ctx.chatMetadata);
    const scopeSnapshot = getCurrentChatScopeId(ctx);
    const ctrl = new AbortController();
    this._consolidationAbort = ctrl;
    this.isConsolidating = true;
    this.notify();

    try {
      const report = await runMemoryConsolidation({
        chat: ctx.chat,
        state,
        settings,
        forceManual,
        signal: ctrl.signal,
      });

      // 若整理期间用户已切走聊天，放弃跨聊天写回
      if (getCurrentChatScopeId(ctx) !== scopeSnapshot) {
        return { executed: false, reason: '聊天已切换，已取消写回' };
      }

      if (report.executed) {
        this._persistMetadata(ctx);
        this.archive.syncFromChat(ctx.chat, { stripTags: settings.stripTags });
        if (scopeSnapshot) {
          await saveCachedIndexSnapshot(scopeSnapshot, this.archive.serialize());
          this.archive.dirty = false;
        }
        this.refreshContextProjection({ scoutBriefing: this.lastScoutBriefing });
      }
      return report;
    } catch (err) {
      state.diagnostics.lastError = `记忆整理失败：${err?.message || String(err)}`;
      return { executed: false, error: state.diagnostics.lastError };
    } finally {
      this.isConsolidating = false;
      this._consolidationAbort = null;
      this.notify();
    }
  }

  /**
   * SillyTavern `generate_interceptor` 入口：生成前按需触发闭环探针并刷新尾部提示槽。
   */
  async interceptBeforeGeneration(chat, _contextSize, _abort, type) {
    if (type === 'quiet') return;
    const ctx = getHostContext();
    if (!ctx) return;
    const settings = getSettings(ctx);

    if (!settings.enabled) {
      clearAllExtensionPrompts(ctx);
      return;
    }

    const activeChat = Array.isArray(chat) ? chat : ctx.chat;
    if (!Array.isArray(activeChat) || activeChat.length === 0) return;

    this.archive.syncFromChat(activeChat, { stripTags: settings.stripTags });
    const { state } = ensureChatMemoryState(ctx.chatMetadata);
    const projection = projectActiveTimeline(state, activeChat);
    const windowPlan = computeEpochWindow(activeChat, projection, settings);

    let scoutBriefing = '';
    if (settings.scoutEnabled && windowPlan.hotStartFloor > 0) {
      const latestUserMsg = findLatestUserMessageText(activeChat, settings.stripTags);
      this.isProbing = true;
      this.notify();
      try {
        const probeReport = await this.scout.probe({
          scopeId: getCurrentChatScopeId(ctx) || 'default',
          chat: activeChat,
          userInput: latestUserMsg,
          archive: this.archive,
          projection,
          hotStartFloor: windowPlan.hotStartFloor,
          maxSteps: settings.scoutMaxSteps,
          stripTags: settings.stripTags,
        });
        scoutBriefing = probeReport.briefing || '';
        this.lastScoutBriefing = scoutBriefing;
        state.diagnostics.lastScout = {
          ...probeReport,
          timestamp: Date.now(),
        };
        if (probeReport.error) {
          state.diagnostics.lastError = probeReport.reason;
        }
      } finally {
        this.isProbing = false;
      }
    } else {
      this.lastScoutBriefing = '';
      state.diagnostics.lastScout = {
        triggered: false,
        reason: !settings.scoutEnabled
          ? '已在设置中关闭生成前探针'
          : '全部历史均在热区原文窗口内，零延迟直通',
        briefing: '',
        steps: [],
        citedFloors: [],
        elapsedMs: 0,
        timestamp: Date.now(),
      };
    }

    this.refreshContextProjection({ scoutBriefing, targetChat: activeChat });
    this.notify();
  }

  /**
   * 重新计算双时态时间线投影、同步旧楼隐藏标记并向宿主写入双槽提示词。
   */
  refreshContextProjection({ scoutBriefing = this.lastScoutBriefing, targetChat = null } = {}) {
    const ctx = getHostContext();
    if (!ctx) return null;
    const chat = Array.isArray(targetChat) ? targetChat : ctx.chat;
    const settings = getSettings(ctx);
    const { state } = ensureChatMemoryState(ctx.chatMetadata);
    const projection = projectActiveTimeline(state, chat);

    syncArchivedFloorVisibility(chat, projection.effectiveFrozenUntilFloor, settings);

    const epochsPrompt = compileEpochsPrompt(projection.activeEpochs);
    const briefingPrompt = compileTailBriefingPrompt({
      projection,
      chat: Array.isArray(chat) ? chat : [],
      primaryCharName: ctx.name2 || '',
      scoutBriefing,
      stripTags: settings.stripTags,
    });

    flushPromptsToHost(ctx, { epochsPrompt, briefingPrompt, settings });
    return { projection, epochsPrompt, briefingPrompt };
  }

  /**
   * 可选：向支持 Function Calling 的主模型直接暴露记忆搜索与原楼调阅工具。
   */
  async syncNativeFunctionTools() {
    const ctx = getHostContext();
    if (!ctx || typeof ctx.registerFunctionTool !== 'function') return;
    const settings = getSettings(ctx);

    if (!settings.enabled || !settings.nativeToolsEnabled) {
      if (this._toolsRegistered && typeof ctx.unregisterFunctionTool === 'function') {
        try {
          await ctx.unregisterFunctionTool(NATIVE_TOOL_NAMES.SEARCH);
          await ctx.unregisterFunctionTool(NATIVE_TOOL_NAMES.READ_FLOORS);
        } catch {
          // 忽略注销异常
        }
        this._toolsRegistered = false;
      }
      return;
    }

    if (this._toolsRegistered) return;
    try {
      await ctx.registerFunctionTool({
        name: NATIVE_TOOL_NAMES.SEARCH,
        displayName: '检索早期对话原楼',
        description: '使用关键词在当前聊天的全部历史原楼中做 BM25 全文检索，返回匹配楼层号与证据片段。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索关键词，如人物、信物、地点或约定内容' },
          },
          required: ['query'],
        },
        action: async ({ query }) => {
          const hits = this.archive.search(String(query || ''), { chat: ctx.chat, limit: 5 });
          return JSON.stringify(hits, null, 2);
        },
      });

      await ctx.registerFunctionTool({
        name: NATIVE_TOOL_NAMES.READ_FLOORS,
        displayName: '调阅指定楼层完整原文',
        description: '按楼层整数号列表读取早期对话的完整原文。',
        parameters: {
          type: 'object',
          properties: {
            floors: { type: 'array', items: { type: 'number' }, description: '要读取的楼层号数组，最多 3 个' },
          },
          required: ['floors'],
        },
        action: async ({ floors }) => {
          const list = Array.isArray(floors) ? floors.slice(0, 3) : [];
          const docs = this.archive.readFloors(list, { chat: ctx.chat });
          return JSON.stringify(docs, null, 2);
        },
      });
      this._toolsRegistered = true;
    } catch (err) {
      console.warn('[ChronoWeave] registerFunctionTool unsupported or failed:', err);
    }
  }

  /* ==================== 玩家手动编辑接口（供抽屉 UI 调用） ==================== */

  upsertManualBelief({ id = null, subject, topic, claim, holder = 'objective', pinned = true }) {
    const ctx = getHostContext();
    if (!ctx) return null;
    const { state } = ensureChatMemoryState(ctx.chatMetadata);

    if (id) {
      const edited = editBeliefManually(state, id, { subject, topic, claim, holder, pinned });
      this._persistMetadata(ctx);
      this.refreshContextProjection();
      this.notify();
      return edited;
    }

    applyMemoryEvolution(
      state,
      {
        allowOverridePinned: true,
        beliefs: [{ subject, topic, claim, holder, pinned, floor: -1, swipeId: 0 }],
      },
      { floor: -1, swipeId: 0, storyTime: '手动设定' },
      ctx.chat,
    );
    this._persistMetadata(ctx);
    this.refreshContextProjection();
    this.notify();
    return true;
  }

  togglePinBelief(beliefId) {
    const ctx = getHostContext();
    if (!ctx) return;
    const { state } = ensureChatMemoryState(ctx.chatMetadata);
    const target = state.beliefs.find((b) => b && b.id === beliefId);
    if (!target) return;
    target.pinned = !target.pinned;
    target.updatedAt = Date.now();
    this._persistMetadata(ctx);
    this.refreshContextProjection();
    this.notify();
  }

  revokeBeliefManually(beliefId) {
    const ctx = getHostContext();
    if (!ctx) return;
    const { state } = ensureChatMemoryState(ctx.chatMetadata);
    editBeliefManually(state, beliefId, { revoked: true, pinned: false });
    this._persistMetadata(ctx);
    this.refreshContextProjection();
    this.notify();
  }

  addManualThread({ kind = 'promise', title, detail = '' }) {
    const ctx = getHostContext();
    if (!ctx || !String(title || '').trim()) return;
    const { state } = ensureChatMemoryState(ctx.chatMetadata);
    applyMemoryEvolution(
      state,
      { newThreads: [{ kind, title, detail, evidenceFloors: [] }] },
      { floor: -1, swipeId: 0, storyTime: '手动记录' },
      ctx.chat,
    );
    this._persistMetadata(ctx);
    this.refreshContextProjection();
    this.notify();
  }

  resolveThreadManually(threadId, outcome = '玩家手动标记已办结') {
    const ctx = getHostContext();
    if (!ctx) return;
    const { state } = ensureChatMemoryState(ctx.chatMetadata);
    applyMemoryEvolution(
      state,
      { resolveThreads: [{ id: threadId, outcome }] },
      { floor: -1, swipeId: 0 },
      ctx.chat,
    );
    this._persistMetadata(ctx);
    this.refreshContextProjection();
    this.notify();
  }

  searchArchiveManually(query) {
    const ctx = getHostContext();
    return this.archive.search(String(query || ''), {
      chat: ctx?.chat ?? null,
      limit: 10,
      snippetChars: 300,
    });
  }

  async cleanAllCacheData() {
    await clearAllCachedIndexes();
    this.scout.clearCache();
    const ctx = getHostContext();
    if (ctx && Array.isArray(ctx.chat)) {
      const settings = getSettings(ctx);
      this.archive = new RawArchiveIndex();
      this.archive.syncFromChat(ctx.chat, { stripTags: settings.stripTags });
    }
    this.notify();
  }

  /**
   * 汇总供抽屉界面渲染的只读视图模型。
   */
  getViewModel() {
    const ctx = getHostContext();
    const settings = getSettings(ctx);
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    const { state, corrupted } = ensureChatMemoryState(ctx?.chatMetadata);
    const projection = projectActiveTimeline(state, chat);
    const windowPlan = computeEpochWindow(chat, projection, settings);

    return {
      scopeId: getCurrentChatScopeId(ctx),
      charName: ctx?.name2 || '当前角色',
      totalFloors: chat.length,
      indexedDocs: this.archive.size,
      isConsolidating: this.isConsolidating,
      isProbing: this.isProbing,
      corrupted,
      settings,
      projection,
      windowPlan,
      diagnostics: state.diagnostics,
    };
  }

  /**
   * 禁用扩展时的完整清理：解除定时器、还原隐藏楼层、清空宿主提示槽、注销工具。
   */
  async shutdown() {
    this._cancelPendingConsolidation();
    const ctx = getHostContext();
    if (ctx) {
      clearAllExtensionPrompts(ctx);
      if (Array.isArray(ctx.chat)) {
        restoreHiddenFloors(ctx.chat);
      }
      if (this._toolsRegistered && typeof ctx.unregisterFunctionTool === 'function') {
        try {
          await ctx.unregisterFunctionTool(NATIVE_TOOL_NAMES.SEARCH);
          await ctx.unregisterFunctionTool(NATIVE_TOOL_NAMES.READ_FLOORS);
        } catch {
          // 忽略
        }
        this._toolsRegistered = false;
      }
    }
  }

  _cancelPendingConsolidation() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    if (this._consolidationAbort) {
      this._consolidationAbort.abort();
      this._consolidationAbort = null;
    }
  }

  _persistMetadata(ctx) {
    if (!ctx) return;
    if (typeof ctx.saveMetadataDebounced === 'function') {
      ctx.saveMetadataDebounced();
    } else if (typeof ctx.saveMetadata === 'function') {
      ctx.saveMetadata();
    }
  }
}

function findLatestUserMessageText(chat, stripTags) {
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const m = chat[i];
    if (m && m.is_user && !m.extra?.cw_omit) {
      return extractCleanMessageText(m, stripTags);
    }
  }
  return '';
}

export const engine = new ChronoWeaveEngine();
