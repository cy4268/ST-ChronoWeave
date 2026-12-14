import test from 'node:test';
import assert from 'node:assert/strict';

import { tokenizeText } from '../src/tokenizer.js';
import { RawArchiveIndex } from '../src/bm25.js';
import {
  applyMemoryEvolution,
  createEmptyMemoryState,
  ensureChatMemoryState,
  projectActiveTimeline,
} from '../src/store.js';
import { computeEpochWindow, runMemoryConsolidation } from '../src/consolidator.js';
import {
  compileEpochsPrompt,
  compileTailBriefingPrompt,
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
import { resetSettingsStateForTests } from '../src/settings.js';
import { engine } from '../src/engine.js';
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
