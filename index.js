/**
 * ChronoWeave · 织时记忆引擎 — SillyTavern 浏览器扩展入口。
 *
 * 完整支持 ST v1.18+ 生命周期钩子（onInstall / onActivate / onEnable / onDisable / onClean）
 * 以及全局生成前拦截器（globalThis.ChronoWeave_interceptGeneration）。
 */

import {
  DEFAULT_SETTINGS,
  EXTENSION_ID,
  getSettings,
  hydrateSettings,
  updateSettings,
} from './src/settings.js';
import {
  DisposerRegistry,
  getEventTypes,
  getHostContext,
} from './src/host.js';
import { engine } from './src/engine.js';
import { ChronoWeaveDrawerUI } from './src/ui.js';

let activeRuntime = false;
const disposers = new DisposerRegistry();
let drawerUi = null;

/**
 * 挂载给 SillyTavern manifest.generate_interceptor 的全局钩子函数。
 */
globalThis.ChronoWeave_interceptGeneration = async function ChronoWeave_interceptGeneration(
  chat,
  contextSize,
  abort,
  type,
) {
  if (!activeRuntime) return;
  await engine.interceptBeforeGeneration(chat, contextSize, abort, type);
};

/**
 * 首次安装扩展：初始化默认命名空间配置。
 */
export async function onInstall() {
  const ctx = getHostContext();
  if (!ctx || !ctx.extensionSettings) return;
  if (!ctx.extensionSettings[EXTENSION_ID]) {
    ctx.extensionSettings[EXTENSION_ID] = structuredClone(DEFAULT_SETTINGS);
    ctx.saveSettingsDebounced?.();
  }
}

/**
 * 扩展加载期启动。
 */
export async function onActivate() {
  await bootstrapRuntime();
}

/**
 * 用户在扩展管理面板启用本扩展。
 */
export async function onEnable() {
  await bootstrapRuntime();
}

/**
 * 用户在扩展管理面板禁用本扩展：确定性解绑全部事件、还原隐藏楼层、清空提示槽、卸载 DOM。
 */
export async function onDisable() {
  activeRuntime = false;
  disposers.disposeAll();
  if (drawerUi) {
    drawerUi.unmount();
    drawerUi = null;
  }
  await engine.shutdown();
}

/**
 * 用户在扩展管理面板点击清理扩展缓存数据。
 */
export async function onClean() {
  await engine.cleanAllCacheData();
}

async function bootstrapRuntime() {
  if (activeRuntime) return;
  const ctx = getHostContext();
  if (!ctx) return;

  activeRuntime = true;
  hydrateSettings(ctx);

  // 1. 挂载 Shadow DOM 档案抽屉（挂在 documentElement 根层，规避 body 上的滤镜或变换导致移动端 fixed 高度塌缩）
  if (typeof document !== 'undefined' && (document.documentElement || document.body)) {
    drawerUi = new ChronoWeaveDrawerUI({
      engine,
      onUpdateSettings: async (patch) => {
        updateSettings(ctx, patch);
        engine.refreshContextProjection();
        await engine.syncNativeFunctionTools();
        syncHostSettingsPanelCheckboxes(ctx);
      },
    });
    drawerUi.mount(document.documentElement || document.body);
    disposers.add(() => {
      drawerUi?.unmount();
      drawerUi = null;
    });

    mountHostEntryControls(ctx);
  }

  // 2. 订阅酒馆核心事件总线（全部配对进 disposers）
  const ev = getEventTypes(ctx);
  const { eventSource } = ctx;
  if (eventSource && typeof eventSource.on === 'function') {
    if (ev.CHAT_CHANGED) {
      disposers.listenEvent(eventSource, ev.CHAT_CHANGED, () => {
        engine.hydrateCurrentChat();
      });
    }
    if (ev.CHARACTER_MESSAGE_RENDERED) {
      disposers.listenEvent(eventSource, ev.CHARACTER_MESSAGE_RENDERED, () => {
        engine.onCharacterMessageRendered();
      });
    }
    for (const mutEv of [ev.MESSAGE_DELETED, ev.MESSAGE_EDITED, ev.MESSAGE_SWIPED, ev.MESSAGE_SWIPE_DELETED]) {
      if (mutEv) {
        disposers.listenEvent(eventSource, mutEv, () => {
          engine.onTimelineMutated();
        });
      }
    }
  }

  // 3. 可选注册斜杠命令（/cw-panel, /cw-search, /cw-consolidate）
  registerOptionalSlashCommands(ctx);

  // 4. 首次同步当前打开的聊天
  await engine.hydrateCurrentChat();
}

function mountHostEntryControls(ctx) {
  // A. 顶栏快捷图标入口（严格对齐 SillyTavern 原生 #top-settings-holder > .drawer 图标槽规格，不挤占窄格文字）
  const existingDrawer = document.getElementById('chronoweave-topbar-drawer');
  if (existingDrawer) existingDrawer.remove();

  const topbarParent =
    document.getElementById('top-settings-holder') ||
    document.getElementById('form_sheld') ||
    document.body;

  const drawerWrap = document.createElement('div');
  drawerWrap.id = 'chronoweave-topbar-drawer';
  drawerWrap.className = 'drawer';
  drawerWrap.innerHTML = `
    <div class="drawer-toggle drawer-header">
      <div id="chronoweave-topbar-btn" class="drawer-icon fa-solid fa-box-archive fa-fw closedIcon interactable" title="织时记忆档案 (ChronoWeave)" aria-label="织时记忆档案">
        <span class="cw-dot"></span>
      </div>
    </div>
  `;
  const btn = drawerWrap.querySelector('#chronoweave-topbar-btn');
  btn?.addEventListener('click', (e) => {
    e.stopPropagation();
    drawerUi?.toggle();
  });
  topbarParent.appendChild(drawerWrap);

  const unsubBusy = engine.subscribe((vm) => {
    btn?.classList.toggle('is-busy', Boolean(vm.isConsolidating || vm.isProbing));
  });
  disposers.add(() => {
    unsubBusy();
    drawerWrap.remove();
  });

  // A2. 魔棒扩展菜单入口（#extensionsMenu，贴近聊天输入框，符合酒馆用户高频操作习惯）
  const wandMenu = document.getElementById('extensionsMenu');
  if (wandMenu) {
    const existingWandItem = document.getElementById('chronoweave-wand-item');
    if (existingWandItem) existingWandItem.remove();
    const wandItem = document.createElement('div');
    wandItem.id = 'chronoweave-wand-item';
    wandItem.className = 'list-group-item flex-container flexGap5 interactable';
    wandItem.tabIndex = 0;
    wandItem.innerHTML = `<div class="fa-solid fa-box-archive extensionsMenuExtensionButton"></div><span>织时记忆档案</span>`;
    wandItem.addEventListener('click', () => drawerUi?.toggle());
    wandMenu.appendChild(wandItem);
    disposers.add(() => wandItem.remove());
  }

  // B. 酒馆扩展设置面板折叠卡片（#extensions_settings2 优先）
  const settingsRoot =
    document.getElementById('extensions_settings2') ||
    document.getElementById('extensions_settings');
  if (!settingsRoot) return;

  const existingPanel = document.getElementById('chronoweave-ext-settings');
  if (existingPanel) existingPanel.remove();

  const s = getSettings(ctx);
  const card = document.createElement('div');
  card.id = 'chronoweave-ext-settings';
  card.className = 'chronoweave-settings-card';
  card.innerHTML = `
    <div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>ChronoWeave · 织时记忆引擎</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        <label class="checkbox_label" style="margin-top:6px;">
          <input id="cw-host-enabled-checkbox" type="checkbox" ${s.enabled ? 'checked' : ''} />
          <span>启用织时上下文记忆引擎</span>
        </label>
        <div class="chronoweave-settings-summary">
          零损原楼全文检索 + 双时态信念卡片 + 缓存友好分块归档。
        </div>
        <div class="chronoweave-settings-actions">
          <input id="cw-host-open-drawer" class="menu_button" type="button" value="打开记忆档案抽屉" />
          <input id="cw-host-open-settings" class="menu_button" type="button" value="渠道与水位设置" />
        </div>
      </div>
    </div>
  `;
  settingsRoot.appendChild(card);

  const checkbox = card.querySelector('#cw-host-enabled-checkbox');
  checkbox?.addEventListener('change', async () => {
    updateSettings(ctx, { enabled: Boolean(checkbox.checked) });
    engine.refreshContextProjection();
    await engine.syncNativeFunctionTools();
    engine.notify();
  });

  card.querySelector('#cw-host-open-drawer')?.addEventListener('click', () => drawerUi?.open('beliefs'));
  card.querySelector('#cw-host-open-settings')?.addEventListener('click', () => drawerUi?.open('settings'));

  disposers.add(() => card.remove());
}

function syncHostSettingsPanelCheckboxes(ctx) {
  if (typeof document === 'undefined') return;
  const checkbox = document.getElementById('cw-host-enabled-checkbox');
  if (checkbox) {
    checkbox.checked = Boolean(getSettings(ctx).enabled);
  }
}

function registerOptionalSlashCommands(ctx) {
  const { SlashCommandParser, SlashCommand } = ctx;
  if (!SlashCommandParser || typeof SlashCommandParser.addCommandObject !== 'function' || !SlashCommand?.fromProps) {
    return;
  }
  // 防止热重载重复注册同名命令报错
  const existing = SlashCommandParser.commands || {};

  if (!existing['cw-panel']) {
    SlashCommandParser.addCommandObject(
      SlashCommand.fromProps({
        name: 'cw-panel',
        callback: () => {
          drawerUi?.open('beliefs');
          return '';
        },
        helpString: '打开织时记忆档案抽屉面板。',
      }),
    );
  }

  if (!existing['cw-search']) {
    SlashCommandParser.addCommandObject(
      SlashCommand.fromProps({
        name: 'cw-search',
        callback: (_named, unnamed) => {
          const q = String(unnamed ?? '').trim();
          const hits = engine.searchArchiveManually(q);
          return JSON.stringify(hits);
        },
        helpString: '在当前聊天原楼索引中检索关键词并返回 JSON 结果。',
      }),
    );
  }

  if (!existing['cw-consolidate']) {
    SlashCommandParser.addCommandObject(
      SlashCommand.fromProps({
        name: 'cw-consolidate',
        callback: async () => {
          const res = await engine.triggerConsolidation({ forceManual: true });
          return JSON.stringify(res);
        },
        helpString: '立即对当前未整理楼层执行一次信念提炼或章节归档。',
      }),
    );
  }
}

// 兼容 SillyTavern v1.14 ~ v1.16（仅通过 <script type="module"> 加载而不调用 manifest.hooks.activate）；
// 在 v1.17+ 下与 onActivate 共享 activeRuntime 幂等锁，严格只启动一次。
if (typeof window !== 'undefined' && typeof document !== 'undefined' && window.SillyTavern?.getContext) {
  const safeAutoBoot = () => {
    bootstrapRuntime().catch((err) => console.error('[ChronoWeave] auto-bootstrap failed:', err));
  };
  if (typeof window.jQuery === 'function') {
    window.jQuery(safeAutoBoot);
  } else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', safeAutoBoot, { once: true });
  } else {
    safeAutoBoot();
  }
  const hostCtx = getHostContext();
  const hostEv = getEventTypes(hostCtx);
  if (hostCtx?.eventSource && typeof hostCtx.eventSource.once === 'function' && hostEv.APP_READY) {
    hostCtx.eventSource.once(hostEv.APP_READY, safeAutoBoot);
  }
}
