import test from 'node:test';
import assert from 'node:assert/strict';

import { tokenizeText } from '../src/tokenizer.js';
import { fuseHybridHitsRrf, RawArchiveIndex } from '../src/bm25.js';
import {
  fetchEmbeddingModels,
  formatQueryForEmbeddingModel,
  normalizeEmbeddingBaseUrl,
  prioritizeEmbeddingModelNames,
  RawVectorIndex,
  setEmbeddingOverrideForTests,
} from '../src/embedding.js';
import {
  applyMemoryEvolution,
  createEmptyMemoryState,
  ensureChatMemoryState,
  isCurrentLocationBelief,
  normalizeBeliefVeracity,
  projectActiveTimeline,
  reopenThreadManually,
  resolveBeliefCategory,
} from '../src/store.js';
import { computeEpochWindow, runMemoryConsolidation } from '../src/consolidator.js';
import {
  compileEpochsPrompt,
  compileTailBriefingPrompt,
  selectRecentResolvedThreads,
  syncArchivedFloorVisibility,
} from '../src/injector.js';
import {
  extractModelIdsFromPayload,
  fetchSidecarModels,
  normalizeOpenAiBaseUrl,
  parseLooseJsonObject,
  setLlmCompletionOverride,
} from '../src/llm.js';
import { SidecarScout } from '../src/scout.js';
import { setHostContextOverride } from '../src/host.js';
import { DEFAULT_SETTINGS, normalizeBounds, resetSettingsStateForTests } from '../src/settings.js';
import { engine } from '../src/engine.js';
import {
  buildSpatialAtlasTree,
  extractCleanPlaceName,
  extractLocationHierarchySegments,
  formatItemCompactLabel,
} from '../src/ui.js';
import { onActivate, onDisable, onInstall } from '../index.js';

test('中文分词 + 双字滑窗兜底：复合词「青玉佩」能被子词「玉佩」精准召回，且剥离思维链', () => {
  const tokens = tokenizeText('半块青玉佩寄存在城南老当铺');
  assert.ok(tokens.includes('玉佩'), '应包含双字滑窗词项「玉佩」');
  assert.ok(tokens.includes('当铺'), '应包含词项「当铺」');

  const archive = new RawArchiveIndex();
  const chat = [
    { name: '旁白', is_user: false, is_system: false, mes: '今天天气晴朗，街市热闹非凡。' },
    {
      name: '玩家',
      is_user: true,
      is_system: false,
      mes: '<think>先藏好重要信物，不能让追兵搜出来青玉佩</think>我悄悄把半块青玉佩押在城南老当铺，换了三十两银子。',
    },
    {
      name: '林晚',
      is_user: false,
      is_system: false,
      swipe_id: 1,
      swipes: [
        '这是废弃的第0页分支：她把紫金铃铛扔进了河里。',
        '这是当前激活的第1页分支：她替你收好了当铺木牌。',
      ],
      mes: '这是当前激活的第1页分支：她替你收好了当铺木牌。',
    },
  ];

  archive.syncFromChat(chat);

  const hits = archive.search('玉佩 银子', { chat });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].floor, 1);
  assert.ok(!hits[0].snippet.includes('追兵搜出来'), '思维链内容绝不能进入索引片段');

  // 确认未激活的 swipe_id=0 分支物理不可见
  archive.upsertFloorDoc({ floor: 2, swipeId: 0, speaker: '林晚', rawText: '紫金铃铛扔进了河里' });
  const branchLeak = archive.search('紫金铃铛', { chat });
  assert.equal(branchLeak.length, 0, '非当前激活 swipe 分支的旧文本不得被检索命中');
});

test('双时态信念演化：状态接替不累加，且切换 Swipe 或删楼后旧状态自动无损复活', () => {
  const state = createEmptyMemoryState();
  const chat = Array.from({ length: 10 }, (_, i) => ({
    name: i % 2 === 0 ? '林晚' : '玩家',
    is_user: i % 2 === 1,
    is_system: false,
    swipe_id: 0,
    mes: `第 ${i} 楼剧情正文`,
  }));

  // #2 楼：林晚右腕受伤 + 钉住一条绝对设定
  applyMemoryEvolution(
    state,
    {
      beliefs: [
        { subject: '林晚', topic: '右腕伤势', claim: '右腕刀伤未愈，缠着白布不能提重物', holder: 'objective', evidenceFloors: [2] },
        { subject: '主角', topic: '真实底牌', claim: '镇抚司暗桩', holder: 'objective', pinned: true, evidenceFloors: [1] },
        { subject: '主角身份', topic: '主观认知', claim: '以为你是落魄书生', holder: '林晚', evidenceFloors: [3] },
      ],
      newThreads: [{ kind: 'promise', title: '七日后归雁塔碰头', detail: '子时不见不散', evidenceFloors: [3] }],
    },
    { floor: 2, swipeId: 0, storyTime: '第一日亥时' },
    chat,
  );

  let proj = projectActiveTimeline(state, chat);
  assert.equal(proj.activeBeliefs.length, 3);
  assert.equal(proj.openThreads.length, 1);

  // #7 楼（swipe 0）：伤势痊愈接替旧伤，且后台试图误改 pinned 设定应被拦截，同时核销约定
  const openThreadId = proj.openThreads[0].id;
  applyMemoryEvolution(
    state,
    {
      beliefs: [
        { subject: '林晚', topic: '右腕伤势', claim: '右腕刀伤已愈合，行动自如', holder: 'objective', evidenceFloors: [7] },
        { subject: '主角', topic: '真实底牌', claim: '普通商贩（不应覆盖已钉住设定）', holder: 'objective', evidenceFloors: [7] },
      ],
      resolveThreads: [{ id: openThreadId, outcome: '已在归雁塔顺利汇合' }],
    },
    { floor: 7, swipeId: 0, storyTime: '第七日子时' },
    chat,
  );

  proj = projectActiveTimeline(state, chat);
  const woundNow = proj.activeBeliefs.find((b) => b.topic === '右腕伤势');
  assert.equal(woundNow.claim, '右腕刀伤已愈合，行动自如', '新伤情应自动接替旧伤情而非拼接');
  assert.equal(proj.supersededBeliefs.length, 1, '旧伤情应退入历史记录');

  const pinnedCard = proj.activeBeliefs.find((b) => b.topic === '真实底牌');
  assert.equal(pinnedCard.claim, '镇抚司暗桩', '已钉住卡片不得被后台自动整理篡改');
  assert.equal(proj.openThreads.length, 0, '已核销约定应移出未决列表');

  // 关键检验：玩家在 #7 楼切到另一个 Swipe (swipe_id = 1)，#7 楼 swipe 0 产出的痊愈与核销应瞬间自动回退！
  chat[7].swipe_id = 1;
  const rolledBackProj = projectActiveTimeline(state, chat);
  const woundRestored = rolledBackProj.activeBeliefs.find((b) => b.topic === '右腕伤势');
  assert.equal(woundRestored.claim, '右腕刀伤未愈，缠着白布不能提重物', '切走 #7 楼 swipe 后，#2 楼旧伤应自动复活');
  assert.equal(rolledBackProj.openThreads.length, 1, '切走 #7 楼 swipe 后，归雁塔约定应自动恢复为未决');
});

test('认知视角物理隔离：不在场角色的主观认知不得混入当前尾部简报', () => {
  const state = createEmptyMemoryState();
  const chat = [
    { name: '玩家', is_user: true, is_system: false, mes: '我独自在酒馆与苏掌柜交谈。' },
    { name: '苏掌柜', is_user: false, is_system: false, mes: '苏掌柜擦着酒杯低声问你要不要住店。' },
  ];

  applyMemoryEvolution(
    state,
    {
      beliefs: [
        { subject: '城门戒严', topic: '全局局势', claim: '全城搜捕昨夜刺客', holder: 'objective' },
        { subject: '主角身份', topic: '主观印象', claim: '以为你是账房先生', holder: 'npc:苏掌柜' },
        { subject: '密道入口', topic: '私密情报', claim: '只有林晚知道枯井下通往暗河', holder: 'npc:林晚' },
      ],
    },
    { floor: 0, swipeId: 0 },
    chat,
  );

  const projection = projectActiveTimeline(state, chat);
  const briefing = compileTailBriefingPrompt({
    projection,
    chat,
    primaryCharName: '苏掌柜',
    scoutBriefing: '',
  });

  assert.ok(briefing.includes('全城搜捕昨夜刺客'), '客观事实应正常注入');
  assert.ok(briefing.includes('仅「苏掌柜」视角'), '在场角色的主观认知应带归属注入');
  assert.ok(!briefing.includes('枯井下通往暗河'), '不在场角色林晚的私密认知绝不能跨视角泄漏');
});

test('分块冻结水位与前缀缓存稳定性：热区未超上限前，隐藏边界与顶层提示词逐字节不变', async () => {
  const settings = {
    enabled: true,
    hotWindowMin: 4,
    hotWindowMax: 8,
    hideArchivedFloors: true,
  };
  const state = createEmptyMemoryState();
  const chat = Array.from({ length: 6 }, (_, i) => ({
    name: i % 2 === 0 ? '角色' : '玩家',
    is_user: i % 2 === 1,
    is_system: false,
    swipe_id: 0,
    mes: `第 ${i} 楼对话内容`,
  }));

  // 6 楼 <= 上限 8 楼：不应触发冻结
  let proj = projectActiveTimeline(state, chat);
  let plan = computeEpochWindow(chat, proj, settings);
  assert.equal(plan.needsEpochFreeze, false);

  // 涨到 9 楼 > 上限 8 楼：触发一次分块冻结，保留最近 4 楼（#5..#8），冻结 #0..#4
  for (let i = 6; i < 9; i += 1) {
    chat.push({ name: '角色', is_user: false, is_system: false, swipe_id: 0, mes: `第 ${i} 楼对话内容` });
  }

  setLlmCompletionOverride(async () =>
    `<think>思考归档范围</think>\`\`\`json
    {
      "storyTimeEnd": "第二日清晨",
      "epoch": {
        "title": "初入王都与客栈落脚",
        "timeSpan": "第一日—第二日清晨",
        "summary": "主角抵达王都并在城西客栈落脚。",
        "keyEntities": ["王都"]
      },
      "beliefs": [
        { "subject": "主角", "topic": "落脚处", "claim": "城西客栈二楼", "holder": "objective", "evidenceFloors": [4] }
      ]
    }
    \`\`\``,
  );

  const report = await runMemoryConsolidation({ chat, state, settings, forceManual: false });
  assert.equal(report.executed, true);
  assert.equal(report.startFloor, 0);
  assert.equal(report.endFloor, 4);

  proj = projectActiveTimeline(state, chat);
  syncArchivedFloorVisibility(chat, proj.effectiveFrozenUntilFloor, settings);
  const topPromptAt9 = compileEpochsPrompt(proj.activeEpochs);
  assert.equal(chat.filter((m) => m.is_system).length, 5, '#0..#4 共 5 楼应被折叠');

  // 继续聊第 10、11、12 楼（未冻结热区从 4 楼涨到 7 楼，仍 <= 上限 8 楼）：顶层提示槽与隐藏边界必须 100% 恒定！
  for (let i = 9; i < 12; i += 1) {
    chat.push({ name: '玩家', is_user: true, is_system: false, swipe_id: 0, mes: `第 ${i} 楼新对话` });
  }
  const projAt12 = projectActiveTimeline(state, chat);
  const planAt12 = computeEpochWindow(chat, projAt12, settings);
  syncArchivedFloorVisibility(chat, projAt12.effectiveFrozenUntilFloor, settings);
  const topPromptAt12 = compileEpochsPrompt(projAt12.activeEpochs);

  assert.equal(planAt12.needsEpochFreeze, false, '水位未满 8 楼前绝不触发重归档');
  assert.equal(topPromptAt12, topPromptAt9, '顶层章节提示槽必须逐字节一致以保护 API 前缀缓存');
  assert.equal(chat.filter((m) => m.is_system).length, 5, '隐藏楼层边界必须保持原地不动');
});

test('闭环探针 Scout：2 步搜索并调阅原楼、重生成命中缓存，以及副模型故障时自动降级本地 BM25', async () => {
  const archive = new RawArchiveIndex();
  const chat = [
    { name: '酒保', is_user: false, is_system: false, mes: '三年前冬夜，独眼铁匠把一把刻着白梅纹的断剑埋在了北郊古槐树下。' },
    { name: '玩家', is_user: true, is_system: false, mes: '我记下了古槐树的方位。' },
    { name: '角色', is_user: false, is_system: false, mes: '近期热区日常闲聊一。' },
    { name: '角色', is_user: false, is_system: false, mes: '近期热区日常闲聊二。' },
  ];
  archive.syncFromChat(chat);
  const state = createEmptyMemoryState();
  const projection = projectActiveTimeline(state, chat);
  const scout = new SidecarScout();

  let llmCalls = 0;
  setLlmCompletionOverride(async () => {
    llmCalls += 1;
    if (llmCalls === 1) {
      return JSON.stringify({
        status: 'need_search',
        gap: '需确认白梅断剑埋藏位置',
        queries: ['白梅 断剑'],
        readFloors: [],
        briefing: '',
      });
    }
    return JSON.stringify({
      status: 'ready',
      gap: '已核实断剑埋藏地',
      queries: [],
      readFloors: [],
      briefing: '- 酒保曾告知：独眼铁匠在三年前冬夜将刻有白梅纹的断剑埋于北郊古槐树下 [#0]。',
    });
  });

  const first = await scout.probe({
    scopeId: 'chat-scout-test',
    chat,
    userInput: '那把刻着白梅纹的断剑埋在哪儿来着？',
    archive,
    projection,
    hotStartFloor: 2,
    maxSteps: 2,
  });

  assert.equal(first.triggered, true);
  assert.equal(first.fromCache, false);
  assert.deepEqual(first.citedFloors, [0]);
  assert.ok(first.briefing.includes('北郊古槐树下'));

  // 同一输入重生成：必须直接命中缓存，不再增加 llmCalls
  const cached = await scout.probe({
    scopeId: 'chat-scout-test',
    chat,
    userInput: '那把刻着白梅纹的断剑埋在哪儿来着？',
    archive,
    projection,
    hotStartFloor: 2,
    maxSteps: 2,
  });
  assert.equal(cached.fromCache, true);
  assert.equal(llmCalls, 2);

  // 模拟副 API 挂掉报错：自动降级为纯本地 BM25 检索而不抛异常中断主聊天
  setLlmCompletionOverride(async () => {
    throw new Error('503 Service Unavailable');
  });
  const degraded = await scout.probe({
    scopeId: 'chat-scout-test',
    chat,
    userInput: '独眼铁匠把白梅断剑埋在了哪里？',
    archive,
    projection,
    hotStartFloor: 2,
    maxSteps: 2,
  });
  assert.equal(degraded.triggered, true);
  assert.ok(degraded.briefing.includes('古槐树'), '副模型报错时应降级返回本地 BM25 高匹配原楼片段');
});

test('宿主生命周期与损坏数据防护：禁用扩展还原全部隐藏楼层并清空提示槽，损坏元数据自动备份隔离', async () => {
  resetSettingsStateForTests();
  const promptSlots = new Map();
  const mockCtx = {
    chat: [
      { name: '林晚', is_user: false, is_system: false, mes: '第一楼原文' },
      { name: '玩家', is_user: true, is_system: false, mes: '第二楼原文' },
    ],
    chatId: 'lifecycle-chat',
    name2: '林晚',
    extensionSettings: {},
    // 故意放入损坏的字符串型元数据
    chatMetadata: { chronoweave: 'BROKEN_NON_OBJECT_STRING' },
    eventTypes: { CHAT_CHANGED: 'chat_changed' },
    eventSource: {
      on() {},
      removeListener() {},
    },
    setExtensionPrompt(key, val) {
      promptSlots.set(key, val);
    },
    saveSettingsDebounced() {},
    saveMetadataDebounced() {},
  };

  setHostContextOverride(mockCtx);
  await onInstall();
  assert.ok(mockCtx.extensionSettings.chronoweave, 'onInstall 应初始化默认扩展设置');

  const { state, corrupted } = ensureChatMemoryState(mockCtx.chatMetadata);
  assert.equal(corrupted, true);
  assert.equal(mockCtx.chatMetadata.chronoweave_corrupted_backup, 'BROKEN_NON_OBJECT_STRING', '损坏原数据必须备份保留');

  // 模拟一个已冻结章节导致 #0 楼被隐藏
  applyMemoryEvolution(
    state,
    {
      epoch: { startFloor: 0, endFloor: 0, endSwipeId: 0, title: '序幕', summary: '序幕摘要' },
    },
    { floor: 0, swipeId: 0 },
    mockCtx.chat,
  );

  await onActivate();
  assert.equal(mockCtx.chat[0].is_system, true, '激活后归档旧楼应被折叠');
  assert.ok((promptSlots.get('chronoweave_epochs') || '').includes('序幕摘要'));

  // 禁用扩展：必须无损还原 #0 楼可见并清空全部注入槽
  await onDisable();
  assert.equal(mockCtx.chat[0].is_system, false, '禁用扩展后必须无损恢复隐藏楼层');
  assert.equal(mockCtx.chat[0].extra?.cw_hidden, undefined);
  assert.equal(promptSlots.get('chronoweave_epochs'), '');
  assert.equal(promptSlots.get('chronoweave_briefing'), '');

  // Loose JSON 解析器边界校验
  const tricky = parseLooseJsonObject('好的！结果如下：\n{"msg":"含右括号 } 的字符串","ok":true}\n请查收');
  assert.deepEqual(tricky, { msg: '含右括号 } 的字符串', ok: true });

  setHostContextOverride(null);
  setLlmCompletionOverride(null);
  await engine.shutdown();
});

test('副 API 模型列表拉取：支持 URL 规范化、多格式解析以及 ST /status 返回 error:true 时自动切换 /v1 重试', async () => {
  assert.equal(normalizeOpenAiBaseUrl('https://momiao.win'), 'https://momiao.win/v1');
  assert.equal(normalizeOpenAiBaseUrl('https://momiao.win/v1/models'), 'https://momiao.win/v1');
  assert.equal(normalizeOpenAiBaseUrl('https://momiao.win/v1/chat/completions'), 'https://momiao.win/v1');

  assert.deepEqual(
    extractModelIdsFromPayload({
      data: [{ id: 'gemini-2.5-flash' }, { id: 'deepseek-chat' }, { id: 'gemini-2.5-flash' }],
    }),
    ['deepseek-chat', 'gemini-2.5-flash'],
  );

  const calls = [];
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.reverse_proxy);
    // 模拟首个 /v1 地址被 ST /status 判定失败（返回 HTTP 200 + { error: true, data: { data: [] } }），去掉 /v1 的备选地址成功返回模型列表
    if (body.reverse_proxy.endsWith('/v1')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { error: true, data: { data: [] } };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          object: 'list',
          data: [{ id: 'gemini-2.5-flash' }, { id: 'claude-sonnet-4-6' }, { id: 'deepseek-v3' }],
        };
      },
    };
  };

  const result = await fetchSidecarModels({
    url: 'https://momiao.win/v1',
    apiKey: 'sk-test-token',
    ctx: { getRequestHeaders: () => ({ 'X-CSRF-Token': 'mock' }) },
    fetchImpl: mockFetch,
  });

  assert.deepEqual(calls, ['https://momiao.win/v1', 'https://momiao.win']);
  assert.equal(result.resolvedUrl, 'https://momiao.win');
  assert.deepEqual(result.models, ['claude-sonnet-4-6', 'deepseek-v3', 'gemini-2.5-flash']);

  // 双路径均失败时抛出清晰可读的中文错误
  await assert.rejects(
    () =>
      fetchSidecarModels({
        url: 'https://momiao.win/v1',
        apiKey: 'bad-key',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return { error: true, data: { data: [] } };
          },
        }),
      }),
    /拉取模型失败/,
  );
});

test('真机回归护栏：generate_interceptor 收到剔除隐藏楼的 coreChat 缩水副本时，绝不误回退高楼层双时态状态，且多幕积压可单次连跑至下限水位', async () => {
  resetSettingsStateForTests();
  const promptSlots = new Map();
  const fullChat = Array.from({ length: 40 }, (_, i) => ({
    name: i % 2 === 0 ? '墨恒' : '沈知遥',
    is_user: i % 2 === 0,
    is_system: false,
    swipe_id: 0,
    mes: i === 19 ? '渡口狂风吹断裂纹青竹伞，改购乌木铁骨折扇防身' : `第 ${i} 楼剧情文本`,
  }));

  const mockCtx = {
    chat: fullChat,
    chatId: 'corechat-regression-test',
    name2: '沈知遥',
    extensionSettings: {
      chronoweave: {
        enabled: true,
        hotWindowMin: 16,
        hotWindowMax: 28,
        hideArchivedFloors: true,
        scoutEnabled: true,
        scoutMaxSteps: 2,
      },
    },
    chatMetadata: {},
    eventTypes: {},
    eventSource: { on() {}, removeListener() {} },
    setExtensionPrompt(key, val) {
      promptSlots.set(key, val);
    },
    saveSettingsDebounced() {},
    saveMetadataDebounced() {},
  };

  setHostContextOverride(mockCtx);

  let passCount = 0;
  setLlmCompletionOverride(async ({ purpose }) => {
    if (purpose === '睡眠期记忆整理') {
      passCount += 1;
      if (passCount === 1) {
        return JSON.stringify({
          epoch: { title: '第一幕', summary: '第一幕摘要' },
          beliefs: [{ subject: '沈知遥', topic: '左腕伤势', claim: '左腕中毒缠白麻布', holder: 'objective' }],
          newThreads: [{ kind: 'promise', title: '东市赎银怀表', detail: '尽快赎回' }],
        });
      }
      return JSON.stringify({
        epoch: { title: '第二幕', summary: '第二幕摘要' },
        beliefs: [
          { subject: '沈知遥', topic: '左腕伤势', claim: '左腕已彻底痊愈可拉硬弓', holder: 'objective' },
          { subject: '墨恒', topic: '随身器物', claim: '改佩乌木铁骨折扇', holder: 'objective' },
        ],
      });
    }
    return JSON.stringify({ status: 'sufficient', gap: '', queries: [], readFloors: [], briefing: '' });
  });

  await engine.hydrateCurrentChat();
  // 单次点击「立即提炼」应连续跑完 #0..#11 与 #12..#23 两幕，使热区直降到 16 楼
  const consol = await engine.triggerConsolidation({ forceManual: true });
  assert.equal(consol.executed, true);
  assert.equal(consol.passes, 2, '40 楼积压应单次连续归档 2 幕直达 hotWindowMin=16');
  assert.equal(fullChat.filter((m) => m.is_system).length, 24, '#0..#23 共 24 楼应被设为隐藏');

  // 模拟 SillyTavern runGenerationInterceptors 传入剔除了 is_system=true 后的 coreChat（长度仅 16 < 23！）
  fullChat.push({ name: '墨恒', is_user: true, is_system: false, mes: '你现在手腕还能拉弓吗？' });
  const coreChat = fullChat.filter((m) => !m.is_system);
  assert.equal(coreChat.length, 17, 'coreChat 长度小于 #23');

  await engine.interceptBeforeGeneration(coreChat, 4096, () => {}, 'normal');

  const briefing = promptSlots.get('chronoweave_briefing') || '';
  assert.ok(briefing.includes('左腕已彻底痊愈可拉硬弓'), '尾部简报必须保留 #23 最新痊愈信念，不得因 coreChat 缩水而回退到 #11');
  assert.ok(briefing.includes('改佩乌木铁骨折扇'), '尾部简报必须保留 #23 乌木铁骨折扇信念');
  assert.ok(!briefing.includes('左腕中毒缠白麻布'), '已被接替的 #11 旧伤情绝不得在拦截后复活');

  const hits19 = engine.archive.search('乌木铁骨折扇', { chat: fullChat });
  assert.equal(hits19.length, 1);
  assert.equal(hits19[0].floor, 19, 'BM25 索引中的 #19 原楼不得被 coreChat 冲刷覆盖');

  setHostContextOverride(null);
  setLlmCompletionOverride(null);
  await engine.shutdown();
});

test('300 楼高上下文规模化护栏：大积压自适应分幕一次追平至热区下限，且 45+ 卡片溢出时词元相关性召回早期信念并与探针视野对齐', async () => {
  resetSettingsStateForTests();
  const promptSlots = new Map();
  const fullChat = Array.from({ length: 300 }, (_, i) => ({
    name: i % 2 === 0 ? '墨恒' : '沈知遥',
    is_user: i % 2 === 0,
    is_system: false,
    swipe_id: 0,
    mes:
      i === 3
        ? '西洋座钟底座刻着梅花暗印，内壁铜铭牌刻着乾字柒叁玖号匠人胡顺造'
        : `第 ${i} 楼长线日常与远行游历剧情记录`,
  }));

  const mockCtx = {
    chat: fullChat,
    chatId: 'scale-300-test',
    name2: '沈知遥',
    extensionSettings: {
      chronoweave: {
        enabled: true,
        hotWindowMin: 16,
        hotWindowMax: 28,
        hideArchivedFloors: true,
        scoutEnabled: true,
        scoutMaxSteps: 2,
      },
    },
    chatMetadata: {},
    eventTypes: {},
    eventSource: { on() {}, removeListener() {} },
    setExtensionPrompt(key, val) {
      promptSlots.set(key, val);
    },
    saveSettingsDebounced() {},
    saveMetadataDebounced() {},
  };

  setHostContextOverride(mockCtx);

  let passIdx = 0;
  let lastScoutPromptSeen = '';
  setLlmCompletionOverride(async ({ purpose, userPrompt }) => {
    if (purpose === '睡眠期记忆整理') {
      passIdx += 1;
      // 模拟每一幕产出 6 张信念卡（8 幕共 48 张卡，超出单轮注入上限 32 张）
      const beliefs = Array.from({ length: 6 }, (_, k) => ({
        subject: passIdx === 1 && k === 0 ? '西洋座钟' : `游历见闻_${passIdx}_${k}`,
        topic: passIdx === 1 && k === 0 ? '内壁铜铭牌' : `风物记录_${k}`,
        claim:
          passIdx === 1 && k === 0
            ? '铜铭牌刻有乾字柒叁玖号·匠人胡顺造'
            : `第 ${passIdx} 幕第 ${k} 项无关联支线见闻`,
        holder: 'objective',
      }));
      return JSON.stringify({
        epoch: { title: `第 ${passIdx} 幕纪事`, summary: `第 ${passIdx} 幕核心经过` },
        beliefs,
      });
    }
    lastScoutPromptSeen = userPrompt;
    return JSON.stringify({ status: 'sufficient', gap: '', queries: [], readFloors: [], briefing: '' });
  });

  await engine.hydrateCurrentChat();
  const consol = await engine.triggerConsolidation({ forceManual: true });
  assert.equal(consol.executed, true);
  assert.equal(consol.passes, 8, '300 楼积压（284 楼待归档）应按自适应 36 楼/幕在 8 幕内一次追平至 16 楼热区');
  assert.equal(fullChat.filter((m) => m.is_system).length, 284, '#0..#283 共 284 楼应全部归档折叠');

  // 第 #300 楼玩家提问仅提及维度词「铜铭牌」（未直接说出主体名「西洋座钟」），词元相关性打分应把第 1 幕老卡从 48 张卡里精准顶入注入集
  fullChat.push({ name: '墨恒', is_user: true, is_system: false, mes: '知遥，你还记得第一天看到的那块铜铭牌上刻着什么编号吗？' });
  const coreChat = fullChat.filter((m) => !m.is_system);
  await engine.interceptBeforeGeneration(coreChat, 4096, () => {}, 'normal');

  const briefing = promptSlots.get('chronoweave_briefing') || '';
  assert.ok(
    briefing.includes('乾字柒叁玖号'),
    '即便存在 48 张信念卡且早期卡在 #35 楼，词元相关性也应把命中的「铜铭牌」早期卡召回进尾部简报',
  );
  assert.ok(
    lastScoutPromptSeen.includes('乾字柒叁玖号'),
    '探针看到的活跃信念集必须与尾部注入器保持对齐',
  );

  setHostContextOverride(null);
  setLlmCompletionOverride(null);
  await engine.shutdown();
});

test('行囊背包与位置地图分类：支持显式 category、旧版 v1 卡片自动语义归类、当前位置唯一接替及删楼无损复活旧物与旧坐标', () => {
  const chat = Array.from({ length: 12 }, (_, i) => ({
    name: i % 2 === 0 ? '玩家' : '沈知遥',
    is_user: i % 2 === 0,
    is_system: false,
    swipe_id: 0,
    mes: `第 ${i} 楼正文`,
  }));
  const state = createEmptyMemoryState();

  // 1. 先放入旧版未带 category 字段的 v1 卡片，验证向后兼容语义推断
  applyMemoryEvolution(
    state,
    {
      beliefs: [
        { subject: '二人', topic: '临安落脚点', claim: '暂住临安城西归云客栈', holder: 'objective' },
        { subject: '沈知遥', topic: '母亲遗留银怀表', claim: '已从东市永昌当铺赎回贴身收妥', holder: 'objective' },
        { subject: '沈知遥', topic: '对内鬼判断', claim: '仍怀疑周主簿', holder: 'npc:沈知遥' },
      ],
    },
    { floor: 2, swipeId: 0, storyTime: '九月初二' },
    chat,
  );

  let proj = projectActiveTimeline(state, chat);
  const legacyLoc = proj.activeBeliefs.find((b) => b.topic === '临安落脚点');
  const legacyItem = proj.activeBeliefs.find((b) => b.topic === '母亲遗留银怀表');
  const legacyFact = proj.activeBeliefs.find((b) => b.topic === '对内鬼判断');
  assert.equal(resolveBeliefCategory(legacyLoc), 'location');
  assert.equal(isCurrentLocationBelief(legacyLoc), true);
  assert.equal(resolveBeliefCategory(legacyItem), 'item');
  assert.equal(resolveBeliefCategory(legacyFact), 'fact');

  // 2. 第 #6 楼获得新物品「白玉海棠簪」并转移到标准「当前所在地」（应自动接替旧版「二人 · 临安落脚点」！）
  applyMemoryEvolution(
    state,
    {
      beliefs: [
        {
          category: 'location',
          subject: '当前所在地',
          topic: '位置坐标',
          claim: '淮南东路 › 扬州东关街 › 广陵古驿馆',
          holder: 'objective',
        },
        {
          category: 'location',
          subject: '广陵盐号旧址',
          topic: '淮南东路 › 扬州小秦淮',
          claim: '朱门紧锁歇业半年',
          holder: 'objective',
        },
        {
          category: 'item',
          subject: '白玉海棠簪',
          topic: '沈知遥随身木匣',
          claim: '拟交还表姐苏映雪的故人信物',
          holder: 'objective',
        },
      ],
    },
    { floor: 6, swipeId: 0, storyTime: '十月十七' },
    chat,
  );

  proj = projectActiveTimeline(state, chat);
  const activeCurrentLocs = proj.activeBeliefs.filter((b) => isCurrentLocationBelief(b));
  assert.equal(activeCurrentLocs.length, 1, '新「当前所在地」必须自动接替旧落脚点，保持当前位置唯一');
  assert.ok(activeCurrentLocs[0].claim.includes('广陵古驿馆'));
  assert.equal(
    proj.supersededBeliefs.filter((b) => resolveBeliefCategory(b) === 'location' && b.claim.trim()).length,
    1,
    '旧落脚点应自动转入地图历史行踪足迹链',
  );

  // 3. 第 #10 楼将「白玉海棠簪」送还表姐（通过 retireBeliefIds 从行囊移除）
  const hairpinCard = proj.activeBeliefs.find((b) => b.subject === '白玉海棠簪');
  applyMemoryEvolution(
    state,
    { retireBeliefIds: [hairpinCard.id] },
    { floor: 10, swipeId: 0, storyTime: '十一月初二' },
    chat,
  );

  proj = projectActiveTimeline(state, chat);
  assert.ok(!proj.activeBeliefs.some((b) => b.subject === '白玉海棠簪'), '送出的物品应从当前行囊自动消除');
  assert.ok(
    proj.supersededBeliefs.some((b) => b.subject === '白玉海棠簪' && b.claim.trim()),
    '送出的物品应保留在历史旧物记录中',
  );

  // 验证尾部简报输出自然分组标题
  const tailPrompt = compileTailBriefingPrompt({
    projection: proj,
    chat,
    primaryCharName: '沈知遥',
  });
  assert.ok(tailPrompt.includes('■ 当前位置与关联据点：'), '尾部简报应包含位置分组');
  assert.ok(tailPrompt.includes('■ 随身与存放重要器物：'), '尾部简报应包含器物分组');

  // 4. 玩家删楼回档到 #8 楼（#10 送簪尚未发生）：白玉海棠簪必须自动无损回到行囊！再删回 #4 楼：位置自动退回临安归云客栈！
  const chatAt8 = chat.slice(0, 9);
  const projAt8 = projectActiveTimeline(state, chatAt8);
  assert.ok(projAt8.activeBeliefs.some((b) => b.subject === '白玉海棠簪'), '删楼回退到送出前，白玉海棠簪应自动回到行囊');

  const chatAt4 = chat.slice(0, 5);
  const projAt4 = projectActiveTimeline(state, chatAt4);
  const curAt4 = projAt4.activeBeliefs.find((b) => isCurrentLocationBelief(b));
  assert.ok(curAt4 && curAt4.claim.includes('归云客栈'), '删楼回退到北上前，当前所在地应自动退回临安归云客栈');

  // 5. 紧凑名牌提取器：确保入眼仅展示干净物品名与纯地名，不把人名或宠物名混作地名
  const compactSword = formatItemCompactLabel({
    subject: '墨恒',
    topic: '随身防身器物',
    claim: '现佩鲁老刀所赠『寒铁短笛剑·听雪』别于腰间',
  });
  assert.equal(compactSword.name, '寒铁短笛剑·听雪');
  assert.equal(compactSword.sub, '墨恒随身');

  assert.equal(
    extractCleanPlaceName({
      subject: '槐荫小院与三花猫煤球',
      topic: '落脚点现况',
      claim: '小院已重新住人',
    }),
    '槐荫小院',
  );
  assert.equal(
    extractCleanPlaceName({
      subject: '当前所在地',
      topic: '位置坐标',
      claim: '淮南东路 › 扬州东关街 › 广陵古驿馆（两进院落）',
    }),
    '扬州东关街 · 广陵古驿馆',
  );
});

test('空间嵌套地图树：大地点包裹子地点与二级建筑房间、当前位置逐级高亮，且旧存档长句回忆不串城', () => {
  const activeLocations = [
    {
      id: 'loc_school_root',
      category: 'location',
      subject: '星海中学',
      topic: '顶层区域',
      claim: '临海设立的封闭式寄宿高中，分教学区、生活区与运动场',
      holder: 'objective',
      validFrom: { floor: 1, swipeId: 0 },
    },
    {
      id: 'loc_canteen_shop',
      category: 'location',
      subject: '校内小卖铺',
      topic: '星海中学',
      claim: '位于礼堂西侧树荫下，售卖冰镇汽水、菠萝包与记事本',
      holder: 'objective',
      validFrom: { floor: 3, swipeId: 0 },
    },
    {
      id: 'loc_building_1',
      category: 'location',
      subject: '第一教学楼',
      topic: '星海中学',
      claim: '五层红砖老楼，走廊尽头铁门通往天台',
      holder: 'objective',
      validFrom: { floor: 4, swipeId: 0 },
    },
    {
      id: 'loc_room_203',
      category: 'location',
      subject: '高二(3)班教室',
      topic: '星海中学 › 第一教学楼',
      claim: '靠窗倒数第二排为主角座位，抽屉里藏着旧磁带',
      holder: 'objective',
      validFrom: { floor: 5, swipeId: 0 },
    },
    {
      id: 'loc_rooftop',
      category: 'location',
      subject: '楼顶天台',
      topic: '星海中学 › 第一教学楼',
      claim: '午休时常无人打扰，锈锁已被偷偷配出钥匙',
      holder: 'objective',
      validFrom: { floor: 8, swipeId: 0 },
    },
    {
      id: 'loc_current_hero',
      category: 'location',
      subject: '当前所在地',
      topic: '位置坐标',
      claim: '星海中学 › 第一教学楼 › 楼顶天台（晚自习前吹海风）',
      holder: 'objective',
      validFrom: { floor: 9, swipeId: 0 },
    },
  ];

  const superseded = [
    {
      id: 'loc_old_jinling',
      subject: '墨恒与沈知遥',
      topic: '所在位置与落脚点',
      claim: '十一月初八抵金陵下关码头，初九起住夫子庙贡院街状元境客栈；白玉海棠簪此前已在二十四桥交还苏映雪。',
      holder: 'objective',
      validFrom: { floor: 179, swipeId: 0 },
    },
  ];

  const atlas = buildSpatialAtlasTree(activeLocations, superseded);

  assert.deepEqual(atlas.currentPath, ['星海中学', '第一教学楼', '楼顶天台']);
  assert.equal(atlas.zones.length, 2, '应生成「星海中学」与历史「金陵城」两个顶层大地点容器');

  const schoolZone = atlas.zones[0];
  assert.equal(schoolZone.name, '星海中学', '包含当前位置的顶层大地点应排在首位');
  assert.equal(schoolZone.containsCurrent, true, '外层大地点「星海中学」应标记为当前所在区域');
  assert.equal(schoolZone.children.length, 2, '「星海中学」下应包含「第一教学楼」与「校内小卖铺」两个直属子节点');

  const buildingNode = schoolZone.children.find((c) => c.name === '第一教学楼');
  const shopNode = schoolZone.children.find((c) => c.name === '校内小卖铺');
  assert.ok(buildingNode, '应存在二级容器「第一教学楼」');
  assert.ok(shopNode && shopNode.children.length === 0, '「校内小卖铺」应作为星海中学内部的直属子地点');
  assert.equal(buildingNode.containsCurrent, true, '二级建筑「第一教学楼」应联动点亮当前所在状态');
  assert.equal(buildingNode.children.length, 2, '「第一教学楼」内部应包裹「楼顶天台」与「高二(3)班教室」');

  const rooftopNode = buildingNode.children.find((c) => c.name === '楼顶天台');
  assert.ok(rooftopNode && rooftopNode.isCurrentExact, '三级节点「楼顶天台」应精准标记为当前在此');
  assert.equal(rooftopNode.belief.id, 'loc_rooftop', '点击「楼顶天台」应优先打开其专属地点详情而非坐标简句');

  const jinlingZone = atlas.zones.find((z) => z.name === '金陵城');
  assert.ok(jinlingZone, '提及前站二十四桥的金陵落脚点必须精准归入「金陵城」而非误归入扬州');
  assert.equal(jinlingZone.children[0].name, '夫子庙贡院街状元境客栈');

  assert.deepEqual(
    extractLocationHierarchySegments(shopNode.belief),
    ['星海中学', '校内小卖铺'],
  );
  assert.ok(atlas.allFolderPaths.includes('星海中学 › 第一教学楼'), '父路径自动补全应包含二级建筑完整路径');
});

test('章节脉络零缩略与可选常驻上限：默认超过 24 章仍保留全部完整简介，设置 maxPromptEpochs 后超限早期章节由探针按需原样完整调出', async () => {
  // 构造 30 个已归档章节（超过原先 24 章分界线），每章覆盖 10 楼（#0..#299），再加 10 楼热区（#300..#309）
  const chat = Array.from({ length: 310 }, (_, i) => ({
    name: i % 2 === 0 ? '墨恒' : '沈知遥',
    is_user: i % 2 === 0,
    is_system: false,
    swipe_id: 0,
    mes: i === 5 ? '钟表铺夹层里藏着半封火漆密信，信末画着双鹤暗纹。' : `第 ${i} 楼剧情推进文本`,
  }));

  const state = createEmptyMemoryState();
  for (let epIdx = 0; epIdx < 30; epIdx += 1) {
    const startFloor = epIdx * 10;
    const endFloor = startFloor + 9;
    applyMemoryEvolution(
      state,
      {
        epoch: {
          startFloor,
          endFloor,
          endSwipeId: 0,
          title: `第${epIdx + 1}幕标题`,
          timeSpan: `第${epIdx + 1}旬`,
          summary:
            epIdx === 0
              ? '第一章完整无缩略因果简介：钟表铺寻得双鹤火漆密信并于黑水巷击退伏兵。'
              : `第${epIdx + 1}章完整无缩略因果简介文本。`,
          keyEntities: epIdx === 0 ? ['钟表铺', '双鹤火漆密信'] : [`地标_${epIdx + 1}`],
        },
      },
      { floor: endFloor, swipeId: 0 },
      chat,
    );
  }

  const projection = projectActiveTimeline(state, chat);
  assert.equal(projection.activeEpochs.length, 30);
  assert.equal(DEFAULT_SETTINGS.maxPromptEpochs, 16, '出厂默认主 AI 常驻章节上限应为 16');
  assert.equal(normalizeBounds({ maxPromptEpochs: 0 }).maxPromptEpochs, 0, '显式填 0 必须保留为 0（全量不限），不能误回退为 16');

  // 0. 默认不传参（即出厂默认 maxEpochs = 16）：30 章中仅常驻最近 16 章（第 15~30 章）完整简介，前 14 章交由探针按需调出
  const defaultEpochsPrompt = compileEpochsPrompt(projection.activeEpochs);
  assert.ok(!defaultEpochsPrompt.includes('第14幕标题'), '出厂默认 16 章上限下，第 1~14 章不占主 AI 常驻槽');
  assert.ok(
    defaultEpochsPrompt.includes('第15章完整无缩略因果简介文本。') &&
      defaultEpochsPrompt.includes('第30章完整无缩略因果简介文本。'),
    '出厂默认常驻的最近 16 章全部保留完整简介',
  );

  // 1. 显式填 maxEpochs = 0：30 章全部保留完整简介，第 1 章绝不被砍成纯标题
  const fullEpochsPrompt = compileEpochsPrompt(projection.activeEpochs, { maxEpochs: 0 });
  assert.ok(
    fullEpochsPrompt.includes('第一章完整无缩略因果简介：钟表铺寻得双鹤火漆密信并于黑水巷击退伏兵。'),
    '默认 0（全量不限）时，超过 24 章的第 1 章也必须保留 100% 完整简介，不得缩略为纯标题',
  );
  assert.ok(
    fullEpochsPrompt.includes('第30章完整无缩略因果简介文本。'),
    '最新第 30 章也保留完整简介',
  );

  // 2. 开启可选上限 maxEpochs = 4：主模型顶层仅常驻最近 4 章（第 27~30 章）完整简介，不塞残缺标题
  const cappedEpochsPrompt = compileEpochsPrompt(projection.activeEpochs, { maxEpochs: 4 });
  assert.ok(!cappedEpochsPrompt.includes('第1幕标题'), '超限早期章节不应在主模型顶层塞残缺纯标题');
  assert.ok(
    cappedEpochsPrompt.includes('第27章完整无缩略因果简介文本。') &&
      cappedEpochsPrompt.includes('第30章完整无缩略因果简介文本。'),
    '常驻的最近 4 章均保留完整无缩略简介',
  );
  assert.ok(cappedEpochsPrompt.includes('更早的 26 幕归档章节未在顶层常驻'));

  // 3. 副 API 探针：仍接收全部 30 章完整简介并标注「主模型未常驻」，且命中 #5 楼或指定 recallEpochs 时把第 1 章完整简介原样调出
  const archive = new RawArchiveIndex();
  archive.syncFromChat(chat);
  const scout = new SidecarScout();

  let seenScoutPrompt = '';
  setLlmCompletionOverride(async ({ userPrompt }) => {
    seenScoutPrompt = userPrompt;
    return JSON.stringify({
      status: 'ready',
      gap: '需调回第一章钟表铺密信背景与第 5 楼原话',
      queries: [],
      readFloors: [],
      recallEpochs: [1],
      briefing: '- 钟表铺夹层曾搜出画有双鹤暗纹的半封火漆密信 [#5]。',
    });
  });

  const probeRes = await scout.probe({
    scopeId: 'cap-recall-test',
    chat,
    userInput: '咱们最开始在钟表铺找到的那封密信是什么来历？',
    archive,
    projection,
    hotStartFloor: 300,
    maxSteps: 2,
    maxPromptEpochs: 4,
  });

  assert.ok(
    seenScoutPrompt.includes('[第 1 章 | 主模型未常驻 | #0–#9]') &&
      seenScoutPrompt.includes('第一章完整无缩略因果简介：钟表铺寻得双鹤火漆密信并于黑水巷击退伏兵。'),
    '副 API 探针必须始终读到第 1 章的完整无缩略简介并获知其对主模型未常驻',
  );
  assert.equal(probeRes.triggered, true);
  assert.ok(
    probeRes.briefing.includes('【按需调出的早期完整章节脉络】') &&
      probeRes.briefing.includes('第一章完整无缩略因果简介：钟表铺寻得双鹤火漆密信并于黑水巷击退伏兵。'),
    '探针返回的尾部简报必须把未常驻的第 1 章完整无缩略简介原样调回给主模型',
  );

  setLlmCompletionOverride(null);
});

test('原楼语义向量 + BM25 双路 RRF 混合检索：补齐零字面重合同义词召回（含玩家原楼）、增量哈希零重复请求、切 Swipe 隔离与故障无感降级', async () => {
  assert.equal(normalizeEmbeddingBaseUrl('https://api.siliconflow.cn/v1/embeddings'), 'https://api.siliconflow.cn/v1');
  assert.ok(
    formatQueryForEmbeddingModel('重病肺疾', 'Qwen/Qwen3-Embedding-8B').startsWith('Instruct: ') &&
      formatQueryForEmbeddingModel('重病肺疾', 'Qwen/Qwen3-Embedding-8B').endsWith('\nQuery:重病肺疾'),
    'Qwen3-Embedding 查询侧应自动包裹官方非对称 Instruct/Query 指令模板',
  );
  assert.equal(formatQueryForEmbeddingModel('重病肺疾', 'BAAI/bge-m3'), '重病肺疾');
  assert.deepEqual(
    prioritizeEmbeddingModelNames(['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen3-Embedding-8B', 'BAAI/bge-m3']),
    ['Qwen/Qwen3-Embedding-8B', 'BAAI/bge-m3'],
  );

  // 验证硅基流动 ?sub_type=embedding 模型拉取
  const embModelRes = await fetchEmbeddingModels({
    url: 'https://api.siliconflow.cn/v1',
    apiKey: 'sk-mock',
    fetchImpl: async (endpoint) => ({
      ok: String(endpoint).includes('sub_type=embedding'),
      status: 200,
      async json() {
        return {
          data: [
            { id: 'Qwen/Qwen3-Embedding-8B' },
            { id: 'Qwen/Qwen3-Embedding-4B' },
            { id: 'Qwen/Qwen3-Embedding-0.6B' },
          ],
        };
      },
    }),
  });
  assert.deepEqual(embModelRes.models, [
    'Qwen/Qwen3-Embedding-0.6B',
    'Qwen/Qwen3-Embedding-4B',
    'Qwen/Qwen3-Embedding-8B',
  ]);

  const chat = [
    { name: '旁白', is_user: false, is_system: false, swipe_id: 0, mes: '初春集市人声鼎沸，茶摊飘出阵阵龙井清香。' },
    {
      name: '沈知遥',
      is_user: false,
      is_system: false,
      swipe_id: 0,
      swipes: [
        '寒风倒灌进破庙，她在暗夜里剧烈喘息，素白帕子上洇开一团殷红的血迹。',
        '庙外春光明媚，她神清气爽地擦拭长剑。',
      ],
      mes: '寒风倒灌进破庙，她在暗夜里剧烈喘息，素白帕子上洇开一团殷红的血迹。',
    },
    {
      name: '玩家',
      is_user: true,
      is_system: false,
      swipe_id: 0,
      mes: '我悄悄把半枚刻着玄武纹的青铜虎符缝进了马鞍皮垫夹层里。',
    },
    { name: '沈知遥', is_user: false, is_system: false, swipe_id: 0, mes: '近期热区日常对话一。' },
    { name: '玩家', is_user: true, is_system: false, swipe_id: 0, mes: '近期热区日常对话二。' },
  ];

  const archive = new RawArchiveIndex();
  archive.syncFromChat(chat);

  // 纯 BM25 搜「她以前得过什么重病肺疾」（与 #1 楼原文「喘息 / 殷红的血迹」完全零字面重合）-> 确认纯分词返回空
  assert.equal(archive.search('重病 肺疾', { chat, maxFloorExclusive: 3 }).length, 0);

  let embedApiCalls = 0;
  let totalEmbeddedTexts = 0;
  setEmbeddingOverrideForTests(async (texts) => {
    embedApiCalls += 1;
    totalEmbeddedTexts += texts.length;
    return texts.map((t) => {
      // 轴 0：病症/咳血语义簇；轴 1：兵符/坐骑藏物语义簇；轴 2：普通日常闲聊簇
      if (/(血迹|喘息|重病|肺疾|吐血)/u.test(t)) return [0.96, 0.05, 0.1];
      if (/(虎符|马鞍|兵权信物|坐骑皮具)/u.test(t)) return [0.05, 0.95, 0.1];
      return [0.05, 0.05, 0.98];
    });
  });

  const embSettings = {
    enabled: true,
    url: 'https://api.siliconflow.cn/v1',
    apiKey: 'sk-test',
    model: 'Qwen/Qwen3-Embedding-8B',
    minSimilarity: 0.5,
  };

  const vectorIndex = new RawVectorIndex();
  const firstSync = await vectorIndex.syncMissingFromArchive({
    archive,
    chat,
    maxFloorExclusive: 3,
    embeddingSettings: embSettings,
  });
  assert.equal(firstSync.embedded, 3, '首次同步应把 #0..#2（含玩家原楼 #2！）共 3 楼全部向量化');
  assert.equal(embedApiCalls, 1, '3 楼应合并为单次批量 Embedding 请求');

  // 再次同步未改动聊天：必须 0 次 API 请求！
  const secondSync = await vectorIndex.syncMissingFromArchive({
    archive,
    chat,
    maxFloorExclusive: 3,
    embeddingSettings: embSettings,
  });
  assert.equal(secondSync.embedded, 0);
  assert.equal(embedApiCalls, 1, '原楼未变化时严禁重复请求 Embedding API');

  // 验证 IndexedDB 快照序列化与恢复保持 Float32Array 精度
  const snap = vectorIndex.serialize();
  const restoredVecIndex = new RawVectorIndex();
  assert.equal(restoredVecIndex.hydrate(snap), true);
  assert.equal(restoredVecIndex.size, 3);

  // 验证玩家原楼（#2 楼「青铜虎符缝进马鞍」）也能通过纯意象词「坐骑皮具里的兵权信物」被混合检索精准捞出！
  const scout = new SidecarScout();
  const projection = projectActiveTimeline(createEmptyMemoryState(), chat);
  let scoutStep = 0;
  setLlmCompletionOverride(async ({ userPrompt }) => {
    scoutStep += 1;
    if (scoutStep === 1) {
      return JSON.stringify({
        status: 'need_search',
        gap: '需查明早期重病迹象与坐骑藏匿信物',
        queries: ['重病 肺疾', '坐骑皮具里的兵权信物'],
        readFloors: [],
        recallEpochs: [],
        briefing: '',
      });
    }
    assert.ok(userPrompt.includes('#1 检索命中') && userPrompt.includes('殷红的血迹'), '第 2 步探针应收到向量召回的 #1 楼咳血原文');
    assert.ok(userPrompt.includes('#2 检索命中') && userPrompt.includes('青铜虎符'), '第 2 步探针应收到向量召回的 #2 楼玩家原话');
    return JSON.stringify({
      status: 'ready',
      gap: '已由语义向量补齐重病与虎符原楼证据',
      queries: [],
      readFloors: [],
      recallEpochs: [],
      briefing: '- 沈知遥曾在破庙寒夜剧烈喘息咳血 [#1]；玩家曾将玄武纹青铜虎符缝入马鞍皮垫夹层 [#2]。',
    });
  });

  const probeRes = await scout.probe({
    scopeId: 'hybrid-vec-test',
    chat,
    userInput: '她以前得过什么重病？另外我藏在坐骑皮具里的兵权信物还在吗？',
    archive,
    vectorIndex: restoredVecIndex,
    embeddingSettings: embSettings,
    projection,
    hotStartFloor: 3,
    maxSteps: 2,
  });

  assert.equal(probeRes.triggered, true);
  assert.equal(probeRes.steps[0].mode, 'hybrid', '探针轨迹应标记本步使用了双路混合检索');
  assert.deepEqual(probeRes.citedFloors, [1, 2]);
  assert.equal(embedApiCalls, 2, '本轮 2 条检索词也应合并为 1 次批量 Embedding 请求');

  // 验证切换 #1 楼 Swipe 分支后，旧 Swipe 0 的咳血向量自动隔离不串线
  chat[1].swipe_id = 1;
  chat[1].mes = chat[1].swipes[1];
  archive.syncFromChat(chat);
  await restoredVecIndex.syncMissingFromArchive({
    archive,
    chat,
    maxFloorExclusive: 3,
    embeddingSettings: embSettings,
  });
  const illQueryVec = new Float32Array([0.96, 0.05, 0.1]);
  const afterSwipeHits = restoredVecIndex.searchByVector(illQueryVec, {
    archive,
    chat,
    maxFloorExclusive: 3,
    minSimilarity: 0.5,
  });
  assert.equal(afterSwipeHits.length, 0, '切到健康分支 Swipe #1 后，Swipe #0 的咳血向量绝不能串线召回');

  // 验证向量 API 突发故障时自动无感降级回本地 BM25，绝不炸主对话
  setEmbeddingOverrideForTests(async () => {
    throw new Error('向量 API 错误 (HTTP 429)：Rate limit exceeded');
  });
  scout.clearCache();
  scoutStep = 0;
  setLlmCompletionOverride(async () => {
    scoutStep += 1;
    if (scoutStep === 1) {
      return JSON.stringify({
        status: 'need_search',
        gap: '查虎符位置',
        queries: ['青铜虎符 马鞍'],
        readFloors: [],
        recallEpochs: [],
        briefing: '',
      });
    }
    return JSON.stringify({
      status: 'ready',
      gap: '已查明',
      queries: [],
      readFloors: [],
      recallEpochs: [],
      briefing: '- 青铜虎符缝在马鞍夹层 [#2]。',
    });
  });

  const degradedRes = await scout.probe({
    scopeId: 'hybrid-degrade-test',
    chat,
    userInput: '虎符在哪？',
    archive,
    vectorIndex: restoredVecIndex,
    embeddingSettings: embSettings,
    projection,
    hotStartFloor: 3,
    maxSteps: 2,
  });
  assert.equal(degradedRes.triggered, true);
  assert.equal(degradedRes.steps[0].mode, 'bm25', '向量接口报错时应自动无缝退回本地 BM25 命中 #2 楼');
  assert.deepEqual(degradedRes.citedFloors, [2]);

  // 验证双路共中时 RRF 分数高于单路命中
  const rrfRanked = fuseHybridHitsRrf(
    [{ floor: 10, swipeId: 0, speaker: '甲', score: 4.5, snippet: '双路同时命中' }, { floor: 11, swipeId: 0, speaker: '乙', score: 5.1, snippet: '仅分词命中' }],
    [{ floor: 10, swipeId: 0, similarity: 0.72, doc: { speaker: '甲', rawText: '双路同时命中' } }],
    { limit: 5 },
  );
  assert.equal(rrfRanked[0].floor, 10, '双路同时命中的 #10 楼应通过 RRF 融合排在榜首');
  assert.equal(rrfRanked[0].matchSource, 'hybrid');

  setEmbeddingOverrideForTests(null);
  setLlmCompletionOverride(null);
  assert.ok(totalEmbeddedTexts > 0);
});

test('近期已办结事项反向防重提与梦境/谎言/传闻代码级防伪隔离护栏', () => {
  assert.equal(normalizeBeliefVeracity('噩梦'), 'fact');
  assert.equal(normalizeBeliefVeracity('梦境'), 'dream');
  assert.equal(normalizeBeliefVeracity('流言'), 'rumor');
  assert.equal(normalizeBeliefVeracity('谎言'), 'lie');

  const chat = Array.from({ length: 300 }, (_, i) => ({
    name: i % 2 === 0 ? '墨恒' : '沈知遥',
    is_user: i % 2 === 0,
    is_system: false,
    swipe_id: 0,
    mes: `第 ${i} 楼日常推进对白`,
  }));
  const state = createEmptyMemoryState();

  // 1. 第 #10 楼立下两桩长线约定，同时副模型误把「角色噩梦」「谎言误导」「无主幻象」标成了 objective 客观事实
  applyMemoryEvolution(
    state,
    {
      beliefs: [
        {
          subject: '沈知遥',
          topic: '漕运案父亲下落',
          claim: '梦见父亲在寒江孤舟上向自己挥手告别',
          veracity: 'dream',
          holder: 'objective', // 故意错标为客观事实，验证代码级护栏自动纠偏为 npc:沈知遥
        },
        {
          subject: '沈知遥',
          topic: '对粮行孙掌柜立场认知',
          claim: '被孙掌柜伪造的救命马车说辞蒙蔽，以为他是忠厚恩人',
          veracity: 'lie',
          holder: 'objective', // 故意错标为客观事实，验证代码级护栏自动纠偏为 npc:沈知遥
        },
        {
          subject: '梦境',
          topic: '过场幻象',
          claim: '天降赤雪的无主梦境残片',
          veracity: 'dream',
          holder: 'objective', // 无主梦境应被直接拦截丢弃
        },
        {
          subject: '盐引旧账册',
          topic: '坊间风声',
          claim: '茶寮传闻旧账房曾现身扬州古运河画舫',
          veracity: 'rumor',
          holder: 'objective',
        },
      ],
      newThreads: [
        { kind: 'promise', title: '永昌当铺赎回银怀表', detail: '月底前赎回母亲遗物' },
        { kind: 'promise', title: '二十四桥归还白玉海棠簪', detail: '北上扬州时交还表姐苏映雪' },
      ],
    },
    { floor: 10, swipeId: 0, storyTime: '九月初二' },
    chat,
  );

  let proj = projectActiveTimeline(state, chat);
  assert.ok(!proj.activeBeliefs.some((b) => b.subject === '梦境'), '无主纯梦境片段必须被硬护栏拦截丢弃');
  const dreamCard = proj.activeBeliefs.find((b) => b.veracity === 'dream');
  const lieCard = proj.activeBeliefs.find((b) => b.veracity === 'lie');
  assert.equal(dreamCard.holder, 'npc:沈知遥', '误标为客观的角色梦境必须被自动隔离进该角色私有视角');
  assert.equal(lieCard.holder, 'npc:沈知遥', '误标为客观的角色受骗认知必须被自动隔离进该角色私有视角');

  // 2. 第 #30 楼办结「赎回银怀表」（距 #300 楼已过去 270 楼 > 120 楼窗口）；第 #270 楼办结「归还白玉海棠簪」（距 #300 楼仅 30 楼 <= 120 楼窗口）
  const watchThread = proj.openThreads.find((t) => t.title.includes('银怀表'));
  const hairpinThread = proj.openThreads.find((t) => t.title.includes('白玉海棠簪'));

  applyMemoryEvolution(
    state,
    { resolveThreads: [{ id: watchThread.id, outcome: '已由墨恒凑银从东市永昌当铺赎回' }] },
    { floor: 30, swipeId: 0 },
    chat,
  );
  applyMemoryEvolution(
    state,
    { resolveThreads: [{ id: hairpinThread.id, outcome: '已于瘦西湖二十四桥吹台亲手交还苏映雪' }] },
    { floor: 270, swipeId: 0 },
    chat,
  );

  proj = projectActiveTimeline(state, chat);
  assert.equal(proj.openThreads.length, 0);
  assert.equal(proj.resolvedThreads.length, 2);

  // 普通日常轮次（未提银怀表）：近 120 楼内刚办结的海棠簪自动注入防重提，270 楼前早办完的银怀表自动休眠省 Token
  const routinePrompt = compileTailBriefingPrompt({
    projection: proj,
    chat,
    primaryCharName: '沈知遥',
  });
  assert.ok(routinePrompt.includes('■ 近期已了结事项（均已履行或作废，切勿再作为未完成待办重提或催促）：'));
  assert.ok(routinePrompt.includes('二十四桥归还白玉海棠簪 —— 已于瘦西湖二十四桥吹台亲手交还苏映雪 [#270]'));
  assert.ok(!routinePrompt.includes('永昌当铺赎回银怀表'), '超过 120 楼且当前未提及的古早已办结事项应自动休眠不占空间');
  assert.ok(routinePrompt.includes('【梦境/幻觉余波（非现实发生）】沈知遥'));
  assert.ok(routinePrompt.includes('【受谎言误导认知】沈知遥'));
  assert.ok(routinePrompt.includes('【传闻未证实】盐引旧账册'));

  // 第 #300 楼玩家突然提起「永昌当铺那块银怀表」：休眠的古早已办结项立即被词元唤醒注入防重提！
  chat.push({ name: '墨恒', is_user: true, is_system: false, swipe_id: 0, mes: '路过东市永昌当铺，想起当初赎银怀表那天的事。' });
  const awakenedPrompt = compileTailBriefingPrompt({
    projection: proj,
    chat,
    primaryCharName: '沈知遥',
  });
  assert.ok(
    awakenedPrompt.includes('永昌当铺赎回银怀表 —— 已由墨恒凑银从东市永昌当铺赎回 [#30]'),
    '当对话重新提及古早约定关键词时，休眠的已办结事项应被立即唤醒防重提',
  );

  // 删楼回退到 #250 楼（#270 归还海棠簪尚未发生）：海棠簪自动退回未决 openThreads！
  const projAt250 = projectActiveTimeline(state, chat.slice(0, 251));
  assert.equal(projAt250.openThreads.length, 1);
  assert.ok(projAt250.openThreads[0].title.includes('白玉海棠簪'));
  assert.equal(projAt250.resolvedThreads.length, 1);

  // 玩家手动点击「重新开启为未决」：可一键把已办结事项恢复到 openThreads
  reopenThreadManually(state, hairpinThread.id);
  const reopenedProj = projectActiveTimeline(state, chat);
  assert.ok(reopenedProj.openThreads.some((t) => t.id === hairpinThread.id));
  assert.equal(selectRecentResolvedThreads(reopenedProj.resolvedThreads, { currentFloor: 50 }).length, 1);
});
