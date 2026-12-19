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

import { fuseHybridHitsRrf, RawArchiveIndex } from './bm25.js';
import {
  buildVectorCacheScopeKey,
  isEmbeddingConfigured,
  RawVectorIndex,
  requestEmbeddings,
} from './embedding.js';
import {
  clearAllCachedIndexes,
  clearCachedVectorScope,
  loadCachedIndexSnapshot,
  loadCachedVectorSnapshot,
  saveCachedIndexSnapshot,
  saveCachedVectorSnapshot,
} from './idb-cache.js';
import {
  applyMemoryEvolution,
  editBeliefManually,
  ensureChatMemoryState,
  projectActiveTimeline,
  reopenThreadManually,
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
    this.vectorIndex = new RawVectorIndex();
    this.scout = new SidecarScout();
    this.activeScopeId = null;
    this.isConsolidating = false;
    this.consolidationProgress = '';
    this.isSyncingVectors = false;
    this.vectorSyncProgress = '';
    this.isProbing = false;
    this.lastScoutBriefing = '';
    this._subscribers = new Set();
    this._idleTimer = null;
    this._vectorIdleTimer = null;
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
      this.vectorIndex.clearMemory();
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

    await this._hydrateVectorCacheForScope(scopeId, settings);
    if (isEmbeddingConfigured(settings.embedding)) {
      this.scheduleIdleVectorSync(1000);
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
    if (isEmbeddingConfigured(settings.embedding)) {
      this.scheduleIdleVectorSync(900);
    }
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
    if (isEmbeddingConfigured(settings.embedding)) {
      this.scheduleIdleVectorSync(1200);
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
    this.consolidationProgress = '整理中…';
    this.notify();

    try {
      // 日常自动睡眠整理单次最多跑 3 幕；玩家对百楼/三百楼长存档点击手动「立即提炼」时单次最多连跑 16 幕（配合自适应分幕跨度可一次消化 550+ 楼积压），且每完成一幕即时落盘更新界面
      const maxPasses = forceManual ? 16 : 3;
      let lastReport = { executed: false, reason: '无需整理' };
      const agg = {
        executed: false,
        passes: 0,
        addedBeliefs: 0,
        supersededBeliefs: 0,
        addedThreads: 0,
        resolvedThreads: 0,
        addedEpochs: [],
      };

      for (let pass = 0; pass < maxPasses; pass += 1) {
        const allowManualBeliefPass = forceManual && pass === 0;
        const report = await runMemoryConsolidation({
          chat: ctx.chat,
          state,
          settings,
          forceManual: allowManualBeliefPass,
          continueToMin: pass > 0 || forceManual,
          signal: ctrl.signal,
        });

        if (getCurrentChatScopeId(ctx) !== scopeSnapshot) {
          return { executed: false, reason: '聊天已切换，已取消写回' };
        }

        if (!report.executed) {
          if (pass === 0) lastReport = report;
          break;
        }

        lastReport = report;
        agg.executed = true;
        agg.passes += 1;
        agg.addedBeliefs += report.addedBeliefs || 0;
        agg.supersededBeliefs += report.supersededBeliefs || 0;
        agg.addedThreads += report.addedThreads || 0;
        agg.resolvedThreads += report.resolvedThreads || 0;
        if (report.addedEpoch) agg.addedEpochs.push(report.addedEpoch);

        // 每幕完成后立即保存检查点并刷新折叠与面板进度，防止长存档中途网络抖动丢失已归档幕次
        this._persistMetadata(ctx);
        this.refreshContextProjection({ scoutBriefing: this.lastScoutBriefing });

        // 若本轮只是热区内提炼信念（未达到跨幕冻结水位），只跑 1 次即停
        if (report.mode !== 'epoch_freeze') break;

        const nextProj = projectActiveTimeline(state, ctx.chat);
        const nextPlan = computeEpochWindow(ctx.chat, nextProj, settings, { continueToMin: true });
        if (!nextPlan.needsEpochFreeze) break;

        const remainToMin = Math.max(0, nextPlan.unfrozenFloors.length - (Number(settings?.hotWindowMin) || 16));
        this.consolidationProgress = `整理中（已完成 ${agg.passes} 幕 · 剩 ${remainToMin} 楼）…`;
        this.notify();
      }

      if (agg.executed) {
        this.archive.syncFromChat(ctx.chat, { stripTags: settings.stripTags });
        if (scopeSnapshot) {
          await saveCachedIndexSnapshot(scopeSnapshot, this.archive.serialize());
          this.archive.dirty = false;
        }
        return {
          ...lastReport,
          passes: agg.passes,
          addedBeliefs: agg.addedBeliefs,
          supersededBeliefs: agg.supersededBeliefs,
          addedThreads: agg.addedThreads,
          resolvedThreads: agg.resolvedThreads,
          addedEpoch: agg.addedEpochs[agg.addedEpochs.length - 1] || null,
          addedEpochs: agg.addedEpochs,
        };
      }
      return lastReport;
    } catch (err) {
      state.diagnostics.lastError = `记忆整理失败：${err?.message || String(err)}`;
      return { executed: false, error: state.diagnostics.lastError };
    } finally {
      this.isConsolidating = false;
      this.consolidationProgress = '';
      this._consolidationAbort = null;
      this.notify();
    }
  }

  /**
   * SillyTavern `generate_interceptor` 入口：生成前按需触发闭环探针并刷新尾部提示槽。
   *
   * ⚠️ 关键宿主陷阱防护：
   * SillyTavern `runGenerationInterceptors(coreChat)` 传入的首参数 `coreChat` 是已经剔除了所有 `is_system === true`
   * 隐藏楼层后的缩水副本！绝不能用 `coreChat` 去同步全文索引或计算双时态楼层投影，否则当 `coreChat.length` 小于
   * 已归档楼层号时，会误判最新章节已被删楼并错误回退到旧状态。此处必须始终以完整的 `ctx.chat` 为唯一真实时间线！
   */
  async interceptBeforeGeneration(interceptorChat, _contextSize, _abort, type) {
    if (type === 'quiet') return;
    const ctx = getHostContext();
    if (!ctx) return;
    const settings = getSettings(ctx);

    if (!settings.enabled) {
      clearAllExtensionPrompts(ctx);
      return;
    }

    const fullChat =
      Array.isArray(ctx.chat) && ctx.chat.length >= (Array.isArray(interceptorChat) ? interceptorChat.length : 0)
        ? ctx.chat
        : interceptorChat;
    if (!Array.isArray(fullChat) || fullChat.length === 0) return;

    this.archive.syncFromChat(fullChat, { stripTags: settings.stripTags });
    const { state } = ensureChatMemoryState(ctx.chatMetadata);
    const projection = projectActiveTimeline(state, fullChat);
    const windowPlan = computeEpochWindow(fullChat, projection, settings);

    let scoutBriefing = '';
    if (settings.scoutEnabled && windowPlan.hotStartFloor > 0) {
      const latestUserMsg =
        findLatestUserMessageText(fullChat, settings.stripTags) ||
        findLatestUserMessageText(Array.isArray(interceptorChat) ? interceptorChat : [], settings.stripTags);
      this.isProbing = true;
      this.notify();
      try {
        await this._hydrateVectorCacheForScope(getCurrentChatScopeId(ctx), settings);
        const probeReport = await this.scout.probe({
          scopeId: getCurrentChatScopeId(ctx) || 'default',
          chat: fullChat,
          userInput: latestUserMsg,
          archive: this.archive,
          vectorIndex: this.vectorIndex,
          embeddingSettings: settings.embedding,
          projection,
          hotStartFloor: windowPlan.hotStartFloor,
          primaryCharName: ctx.name2 || '',
          maxSteps: settings.scoutMaxSteps,
          maxPromptEpochs: settings.maxPromptEpochs,
          stripTags: settings.stripTags,
        });
        if (this.vectorIndex.dirty && this.vectorIndex.scopeKey) {
          await saveCachedVectorSnapshot(this.vectorIndex.scopeKey, this.vectorIndex.serialize());
          this.vectorIndex.dirty = false;
        }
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

    this.refreshContextProjection({ scoutBriefing, targetChat: fullChat });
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

    const epochsPrompt = compileEpochsPrompt(projection.activeEpochs, {
      maxEpochs: settings.maxPromptEpochs,
    });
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
          const hits = await this.searchArchiveHybridManually(String(query || ''), { limit: 5 });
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

  upsertManualBelief({
    id = null,
    category = 'fact',
    veracity = 'fact',
    subject,
    topic,
    claim,
    holder = 'objective',
    pinned = true,
  }) {
    const ctx = getHostContext();
    if (!ctx) return null;
    const { state } = ensureChatMemoryState(ctx.chatMetadata);

    if (id) {
      const edited = editBeliefManually(state, id, { category, veracity, subject, topic, claim, holder, pinned });
      this._persistMetadata(ctx);
      this.refreshContextProjection();
      this.notify();
      return edited;
    }

    applyMemoryEvolution(
      state,
      {
        allowOverridePinned: true,
        beliefs: [{ category, veracity, subject, topic, claim, holder, pinned, floor: -1, swipeId: 0 }],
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

  reopenThreadManually(threadId) {
    const ctx = getHostContext();
    if (!ctx) return;
    const { state } = ensureChatMemoryState(ctx.chatMetadata);
    reopenThreadManually(state, threadId);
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

  /**
   * 手动或原生工具执行的双路混合检索（未开启向量或请求失败时自动回退纯 BM25）。
   */
  async searchArchiveHybridManually(query, { limit = 10, snippetChars = 300 } = {}) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];
    const ctx = getHostContext();
    const settings = getSettings(ctx);
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;

    if (chat) {
      this.archive.syncFromChat(chat, { stripTags: settings.stripTags });
    }
    const bm25Hits = this.archive.search(cleanQ, { chat, limit: Math.max(10, limit), snippetChars });

    if (!isEmbeddingConfigured(settings.embedding)) {
      return bm25Hits.slice(0, limit);
    }

    try {
      await this.syncVectorArchive({ maxFloorExclusive: Infinity });
      const [qVec] = await requestEmbeddings([cleanQ], {
        url: settings.embedding.url,
        apiKey: settings.embedding.apiKey,
        model: settings.embedding.model,
        isQuery: true,
        timeoutSec: settings.embedding.timeoutSec ?? 45,
      });
      if (!qVec) return bm25Hits.slice(0, limit);
      const vecHits = this.vectorIndex.searchByVector(qVec, {
        archive: this.archive,
        chat,
        minSimilarity: settings.embedding.minSimilarity ?? 0.25,
        limit: Math.max(10, limit),
      });
      return fuseHybridHitsRrf(bm25Hits, vecHits, {
        limit,
        snippetChars,
        queryTerms: [cleanQ],
      });
    } catch (err) {
      console.warn('[ChronoWeave] manual hybrid search degraded to BM25:', err);
      return bm25Hits.slice(0, limit);
    }
  }

  /**
   * 空闲期静默增量同步当前聊天的原楼语义向量。
   */
  scheduleIdleVectorSync(delayMs = 1000) {
    if (this._vectorIdleTimer) clearTimeout(this._vectorIdleTimer);
    this._vectorIdleTimer = setTimeout(() => {
      this._vectorIdleTimer = null;
      const runTask = () => {
        this.syncVectorArchive().catch((err) => {
          console.warn('[ChronoWeave] idle vector sync skipped:', err?.message || err);
        });
      };
      if (typeof globalThis.requestIdleCallback === 'function') {
        globalThis.requestIdleCallback(() => runTask(), { timeout: 2500 });
      } else {
        runTask();
      }
    }, delayMs);
  }

  async _hydrateVectorCacheForScope(scopeId, settings) {
    if (!scopeId || !isEmbeddingConfigured(settings?.embedding)) {
      return;
    }
    const expectedKey = buildVectorCacheScopeKey(scopeId, settings.embedding);
    if (this.vectorIndex.scopeKey === expectedKey) {
      return;
    }
    const cached = await loadCachedVectorSnapshot(expectedKey);
    this.vectorIndex.hydrate(cached, expectedKey);
  }

  /**
   * 增量同步当前聊天的原楼语义向量并写入 IndexedDB（支持设置页一键测试与强制重算）。
   */
  async syncVectorArchive({ maxFloorExclusive = Infinity, forceRebuild = false, embeddingOverride = null } = {}) {
    const ctx = getHostContext();
    const settings = getSettings(ctx);
    const embCfg = embeddingOverride || settings.embedding;
    if (!isEmbeddingConfigured(embCfg)) {
      throw new Error('请先开启原楼语义向量混合检索，并填好接口地址与向量模型');
    }

    const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;
    const scopeId = getCurrentChatScopeId(ctx) || 'default';
    if (chat) {
      this.archive.syncFromChat(chat, { stripTags: settings.stripTags });
    }

    const expectedKey = buildVectorCacheScopeKey(scopeId, embCfg);
    if (forceRebuild) {
      await clearCachedVectorScope(expectedKey);
      this.vectorIndex.clearMemory();
      this.vectorIndex.scopeKey = expectedKey;
    } else if (this.vectorIndex.scopeKey !== expectedKey) {
      const cached = await loadCachedVectorSnapshot(expectedKey);
      this.vectorIndex.hydrate(cached, expectedKey);
    }

    this.isSyncingVectors = true;
    this.vectorSyncProgress = '连接向量接口…';
    this.notify();

    try {
      const stats = await this.vectorIndex.syncMissingFromArchive({
        archive: this.archive,
        chat,
        maxFloorExclusive,
        embeddingSettings: embCfg,
        onProgress: (done, total) => {
          this.vectorSyncProgress = `向量化 ${done}/${total}…`;
          this.notify();
        },
      });

      // 若本聊天原本已 100% 缓存（或为空聊天），在手动点击测试时仍发 1 条轻量握手探针验证 Key 与模型确实可用
      let verifiedDim = stats.dim || this.vectorIndex.dim;
      if (stats.embedded === 0 && (forceRebuild || embeddingOverride || verifiedDim === 0)) {
        const [probeVec] = await requestEmbeddings(['织时原楼向量连通性测试'], {
          url: embCfg.url,
          apiKey: embCfg.apiKey,
          model: embCfg.model,
          timeoutSec: embCfg.timeoutSec ?? 45,
        });
        verifiedDim = probeVec?.length || verifiedDim;
        if (!this.vectorIndex.dim && verifiedDim) this.vectorIndex.dim = verifiedDim;
      }

      if (this.vectorIndex.dirty && expectedKey) {
        await saveCachedVectorSnapshot(expectedKey, this.vectorIndex.serialize());
        this.vectorIndex.dirty = false;
      }

      return {
        ok: true,
        embedded: stats.embedded,
        totalCached: this.vectorIndex.size,
        totalDocs: this.archive.size,
        dim: verifiedDim,
      };
    } finally {
      this.isSyncingVectors = false;
      this.vectorSyncProgress = '';
      this.notify();
    }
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
      vectorEnabled: isEmbeddingConfigured(settings.embedding),
      vectorDocs: this.vectorIndex.size,
      vectorDim: this.vectorIndex.dim,
      isSyncingVectors: this.isSyncingVectors,
      vectorSyncProgress: this.vectorSyncProgress || '',
      vectorError: this.vectorIndex.lastError || '',
      isConsolidating: this.isConsolidating,
      consolidationProgress: this.consolidationProgress || '',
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
    if (this._vectorIdleTimer) {
      clearTimeout(this._vectorIdleTimer);
      this._vectorIdleTimer = null;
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
