/**
 * ChronoWeave 设置管理与服务端同步守门。
 *
 * 规则：
 * 1. 配置存于 SillyTavern 的 extensionSettings.chronoweave，通过 saveSettingsDebounced 跨端落盘；
 * 2. 未完成首次 hydrateSettings 前禁止向宿主覆盖回写，防止默认配置冲掉服务端已有值；
 * 3. 合并时保留未知字段，避免未来降级或外部协作字段丢失。
 */

export const EXTENSION_ID = 'chronoweave';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  /** 分块冻结下限水位：归档后保留在热区的最近楼层数 */
  hotWindowMin: 16,
  /** 分块冻结上限水位：未突破此楼层数前绝不挪动隐藏边界，保护 API 前缀缓存 */
  hotWindowMax: 28,
  /** 是否自动将已归档进章节的旧楼层设为系统隐藏（退出时可无损恢复） */
  hideArchivedFloors: true,
  /** 生成前是否启用检索即推理旁路探针（Sidecar Scout） */
  scoutEnabled: true,
  /** 探针单轮最大闭环步数（1~3） */
  scoutMaxSteps: 2,
  /** 回复完成后是否在空闲期异步执行分幕与信念演化 */
  sleepConsolidation: true,
  /** 可选：向主对话模型暴露原生 Function Calling 记忆检索工具 */
  nativeToolsEnabled: false,
  /** 推理调用渠道：'follow_main' 跟随主 API | 'custom_openai' 独立 OpenAI 兼容副渠道 */
  apiMode: 'follow_main',
  customApi: {
    url: '',
    apiKey: '',
    model: '',
    temperature: 0.2,
    maxTokens: 2200,
    timeoutSec: 60,
  },
  /** 可选：原楼语义向量混合检索（默认预填硅基流动千问 Embedding，开启后与本地 BM25 执行 RRF 双路融合） */
  embedding: {
    enabled: false,
    url: 'https://api.siliconflow.cn/v1',
    apiKey: '',
    model: 'Qwen/Qwen3-Embedding-8B',
    minSimilarity: 0.25,
    timeoutSec: 45,
  },
  /** 冻结章节概览注入深度（高于热区上限水位即可置顶于可见聊天历史之上，避免 9999 触发 ST 逐层空循环） */
  epochDepth: 120,
  /** 主模型顶层常驻章节上限（默认 16 = 主模型常驻最近 16 章完整简介，更早章节由探针按需原样调出；0 = 全量常驻不限） */
  maxPromptEpochs: 16,
  /** 动态活跃信念 + 当轮探针证据简报注入深度（低深度贴近最新回复，不破前缀缓存） */
  stateDepth: 1,
  /** 清洗正文时额外剥离的自定义块标签名（如思维链 think、状态栏 status） */
  stripTags: ['think', 'thinking'],
});

let hydrated = false;
let memoryFallbackSettings = structuredClone(DEFAULT_SETTINGS);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 深合并默认项到现有对象，保留未知用户字段，补齐缺失字段。
 */
export function mergeDefaults(target, defaults) {
  const out = isPlainObject(target) ? { ...target } : {};
  for (const [key, defVal] of Object.entries(defaults)) {
    if (isPlainObject(defVal)) {
      out[key] = mergeDefaults(out[key], defVal);
    } else if (out[key] === undefined) {
      out[key] = Array.isArray(defVal) ? [...defVal] : defVal;
    }
  }
  return normalizeBounds(out);
}

/**
 * 约束水位与数值合法范围，防止异常输入引发死循环。
 */
export function normalizeBounds(raw) {
  const s = { ...raw };
  const minHot = Math.max(4, Math.min(200, Math.trunc(Number(s.hotWindowMin) || 16)));
  const maxHot = Math.max(minHot + 4, Math.min(300, Math.trunc(Number(s.hotWindowMax) || 28)));
  s.hotWindowMin = minHot;
  s.hotWindowMax = maxHot;
  s.scoutMaxSteps = Math.max(1, Math.min(3, Math.trunc(Number(s.scoutMaxSteps) || 2)));
  const rawEpochDepth = Math.trunc(Number(s.epochDepth) ?? 120);
  s.epochDepth = rawEpochDepth >= 9999 ? 120 : Math.max(10, Math.min(400, rawEpochDepth));
  const rawMaxEpochs =
    s.maxPromptEpochs === undefined || s.maxPromptEpochs === null || s.maxPromptEpochs === ''
      ? 16
      : Math.trunc(Number(s.maxPromptEpochs));
  s.maxPromptEpochs = !Number.isFinite(rawMaxEpochs) ? 16 : rawMaxEpochs <= 0 ? 0 : Math.min(500, rawMaxEpochs);
  s.stateDepth = Math.max(0, Math.min(50, Math.trunc(Number(s.stateDepth) ?? 1)));
  if (!['follow_main', 'custom_openai'].includes(s.apiMode)) {
    s.apiMode = 'follow_main';
  }
  if (!Array.isArray(s.stripTags)) {
    s.stripTags = ['think', 'thinking'];
  }
  if (isPlainObject(s.customApi)) {
    s.customApi = {
      url: String(s.customApi.url ?? '').trim(),
      apiKey: String(s.customApi.apiKey ?? '').trim(),
      model: String(s.customApi.model ?? '').trim(),
      temperature: Math.max(0, Math.min(2, Number(s.customApi.temperature ?? 0.2))),
      maxTokens: Math.max(256, Math.min(16384, Math.trunc(Number(s.customApi.maxTokens) || 2200))),
      timeoutSec: Math.max(5, Math.min(300, Math.trunc(Number(s.customApi.timeoutSec) || 60))),
    };
  }
  if (isPlainObject(s.embedding)) {
    const rawSim = Number(s.embedding.minSimilarity);
    s.embedding = {
      enabled: Boolean(s.embedding.enabled),
      url: String(s.embedding.url ?? 'https://api.siliconflow.cn/v1').trim() || 'https://api.siliconflow.cn/v1',
      apiKey: String(s.embedding.apiKey ?? '').trim(),
      model: String(s.embedding.model ?? 'Qwen/Qwen3-Embedding-8B').trim() || 'Qwen/Qwen3-Embedding-8B',
      minSimilarity: Number.isFinite(rawSim) ? Math.max(0.1, Math.min(0.95, rawSim)) : 0.25,
      timeoutSec: Math.max(5, Math.min(180, Math.trunc(Number(s.embedding.timeoutSec) || 45))),
    };
  }
  return s;
}

/**
 * 从宿主上下文初始化并对齐设置；幂等。
 */
export function hydrateSettings(ctx) {
  if (!ctx || !isPlainObject(ctx.extensionSettings)) {
    return memoryFallbackSettings;
  }
  const merged = mergeDefaults(ctx.extensionSettings[EXTENSION_ID], DEFAULT_SETTINGS);
  ctx.extensionSettings[EXTENSION_ID] = merged;
  memoryFallbackSettings = merged;
  hydrated = true;
  return merged;
}

/**
 * 读取当前生效设置。
 */
export function getSettings(ctx) {
  if (ctx && isPlainObject(ctx.extensionSettings)) {
    if (!hydrated || !isPlainObject(ctx.extensionSettings[EXTENSION_ID])) {
      return hydrateSettings(ctx);
    }
    return ctx.extensionSettings[EXTENSION_ID];
  }
  return memoryFallbackSettings;
}

/**
 * 更新部分设置并防抖落盘；未 hydrate 时先完成 hydrate 防冲刷。
 */
export function updateSettings(ctx, patch) {
  const current = getSettings(ctx);
  const next = mergeDefaults(
    {
      ...current,
      ...patch,
      customApi: isPlainObject(patch?.customApi)
        ? { ...current.customApi, ...patch.customApi }
        : current.customApi,
      embedding: isPlainObject(patch?.embedding)
        ? { ...current.embedding, ...patch.embedding }
        : current.embedding,
    },
    DEFAULT_SETTINGS,
  );

  if (ctx && isPlainObject(ctx.extensionSettings)) {
    ctx.extensionSettings[EXTENSION_ID] = next;
    memoryFallbackSettings = next;
    if (hydrated && typeof ctx.saveSettingsDebounced === 'function') {
      ctx.saveSettingsDebounced();
    }
  } else {
    memoryFallbackSettings = next;
  }
  return next;
}

/**
 * 仅供测试重置模块态。
 */
export function resetSettingsStateForTests() {
  hydrated = false;
  memoryFallbackSettings = structuredClone(DEFAULT_SETTINGS);
}
