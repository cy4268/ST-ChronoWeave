/**
 * SillyTavern 宿主环境单点适配层与确定性生命周期清理器。
 *
 * 规则：
 * - 统一通过 window.SillyTavern.getContext()（或测试注入上下文）交互，绝不引用酒馆内部相对路径模块；
 * - 所有事件监听、提示词槽位、DOM 挂载、工具注册与定时器均配对注册进 DisposerRegistry，支持热禁用零残留卸载。
 */

export const PROMPT_KEYS = Object.freeze({
  EPOCHS: 'chronoweave_epochs',
  BRIEFING: 'chronoweave_briefing',
});

// SillyTavern script.js 标准枚举：IN_CHAT = 1, SYSTEM = 0
export const EXTENSION_PROMPT_IN_CHAT = 1;
export const EXTENSION_PROMPT_ROLE_SYSTEM = 0;

let overrideContext = null;

/**
 * 允许单元测试或离线沙盒预览注入模拟的 SillyTavern Context。
 */
export function setHostContextOverride(ctx) {
  overrideContext = ctx;
}

/**
 * 安全获取当前 SillyTavern 上下文；未就绪时返回 null。
 */
export function getHostContext() {
  if (overrideContext) return overrideContext;
  try {
    return globalThis.SillyTavern?.getContext?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * 解析事件常量表（兼容新式 eventTypes 与旧式 event_types）。
 */
export function getEventTypes(ctx = getHostContext()) {
  return ctx?.eventTypes ?? ctx?.event_types ?? {};
}

/**
 * 获取当前聊天唯一作用域键。
 */
export function getCurrentChatScopeId(ctx = getHostContext()) {
  if (!ctx) return null;
  if (typeof ctx.getCurrentChatId === 'function') {
    const id = ctx.getCurrentChatId();
    if (id) return String(id);
  }
  if (ctx.chatId) return String(ctx.chatId);
  if (ctx.groupId) return `group:${ctx.groupId}`;
  if (ctx.characterId !== undefined && ctx.characterId !== null) {
    const char = ctx.characters?.[ctx.characterId];
    return `char:${char?.avatar || ctx.characterId}`;
  }
  return null;
}

/**
 * 获取某条消息当前激活的 swipe 页码（缺省按 0 处理）。
 */
export function getActiveSwipeId(message) {
  if (!message || typeof message !== 'object') return 0;
  return typeof message.swipe_id === 'number' && Number.isInteger(message.swipe_id) && message.swipe_id >= 0
    ? message.swipe_id
    : 0;
}

/**
 * 提取消息当前有效文本，自动剥离思维链等非叙事块，防止脏数据污染索引与记忆提炼。
 */
export function extractCleanMessageText(message, stripTags = ['think', 'thinking']) {
  if (!message || typeof message !== 'object') return '';
  const swipeId = getActiveSwipeId(message);
  let raw = '';
  if (Array.isArray(message.swipes) && typeof message.swipes[swipeId] === 'string' && message.swipes[swipeId].trim()) {
    raw = message.swipes[swipeId];
  } else if (typeof message.mes === 'string') {
    raw = message.mes;
  }
  if (!raw) return '';

  let cleaned = raw;
  for (const tag of stripTags) {
    const safeTag = String(tag || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!safeTag) continue;
    const blockRe = new RegExp(`<${safeTag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${safeTag}>`, 'gi');
    cleaned = cleaned.replace(blockRe, '');
  }
  // 剔除未闭合的开端思维链残片
  cleaned = cleaned.replace(/<think(?:\s[^>]*)?>[\s\S]*$/gi, '');
  return cleaned.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 判断某楼层是否为参与剧情追踪的有效对话楼层（排除番外标记和非本引擎创建的纯系统提示楼）。
 */
export function isTrackableChatMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.extra?.cw_omit === true) return false;
  // 被本引擎分块归档隐藏的旧楼层依然属于合法剧情历史
  if (message.is_system === true && message.extra?.cw_hidden !== true) return false;
  const text = typeof message.mes === 'string' ? message.mes.trim() : '';
  return text.length > 0;
}

/**
 * 清空本扩展向宿主注册的全部提示词槽位。
 */
export function clearAllExtensionPrompts(ctx = getHostContext()) {
  if (!ctx || typeof ctx.setExtensionPrompt !== 'function') return;
  for (const key of Object.values(PROMPT_KEYS)) {
    ctx.setExtensionPrompt(key, '', EXTENSION_PROMPT_IN_CHAT, 0, false, EXTENSION_PROMPT_ROLE_SYSTEM);
  }
}

/**
 * 恢复由本扩展隐藏的所有历史楼层（用于禁用扩展或关闭自动隐藏时无损还原）。
 */
export function restoreHiddenFloors(chat) {
  if (!Array.isArray(chat)) return 0;
  let restored = 0;
  for (const msg of chat) {
    if (msg && msg.extra?.cw_hidden === true) {
      msg.is_system = false;
      delete msg.extra.cw_hidden;
      restored += 1;
    }
  }
  return restored;
}

/**
 * 确定性清理注册表：配对托管事件、DOM、工具与异步定时器。
 */
export class DisposerRegistry {
  constructor() {
    this._disposers = [];
  }

  add(fn) {
    if (typeof fn === 'function') {
      this._disposers.push(fn);
    }
    return fn;
  }

  listenEvent(eventSource, eventName, handler) {
    if (!eventSource || !eventName || typeof handler !== 'function') return;
    // 先尝试解绑防重入累积
    this._off(eventSource, eventName, handler);
    eventSource.on(eventName, handler);
    this.add(() => this._off(eventSource, eventName, handler));
  }

  _off(eventSource, eventName, handler) {
    if (typeof eventSource.removeListener === 'function') {
      eventSource.removeListener(eventName, handler);
    } else if (typeof eventSource.off === 'function') {
      eventSource.off(eventName, handler);
    }
  }

  disposeAll() {
    while (this._disposers.length > 0) {
      const fn = this._disposers.pop();
      try {
        fn();
      } catch (err) {
        console.warn('[ChronoWeave] cleanup warning:', err);
      }
    }
  }
}
