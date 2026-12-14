/**
 * ChronoWeave Shadow DOM 档案盒式记忆检视抽屉（Archival Memory Drawer）。
 *
 * 视觉与交互准则：
 * - 完全封装于 Shadow Root 内，不污染酒馆宿主样式，也不受第三方角色卡全局 CSS 破坏；
 * - 弹窗与编辑表单全部在 Shadow Root 内联展开（不使用跳出 Shadow Root 的外部挂载）；
 * - 遵循编辑部卡片盒（Zettelkasten Editorial Archive）深色分层炭灰美学，无装饰性英文小字；
 * - 支持视角筛选、原楼跳转高亮、实时本地 BM25 试搜、键盘 Esc 关闭及窄屏自适应。
 */

import { getHostContext } from './host.js';
import { fetchSidecarModels, normalizeOpenAiBaseUrl } from './llm.js';

const MODEL_CACHE_STORAGE_KEY = 'chronoweave_models_cache_v1';

const SHADOW_CSS = `
:host {
  all: initial;
  --cw-bg: #15171c;
  --cw-bg-elevated: #1c1f26;
  --cw-card: #21252e;
  --cw-card-hover: #272c37;
  --cw-border: rgba(255, 255, 255, 0.09);
  --cw-border-strong: rgba(217, 155, 82, 0.38);
  --cw-text: rgba(255, 255, 255, 0.91);
  --cw-text-secondary: rgba(255, 255, 255, 0.62);
  --cw-text-muted: rgba(255, 255, 255, 0.42);
  --cw-accent: #d99b52;
  --cw-accent-soft: rgba(217, 155, 82, 0.15);
  --cw-persp: #74addb;
  --cw-persp-soft: rgba(116, 173, 219, 0.15);
  --cw-danger: #e06c65;
  --cw-danger-soft: rgba(224, 108, 101, 0.15);
  --cw-ok: #6abf8a;
  --cw-mono: "JetBrains Mono", "Cascadia Mono", "SFMono-Regular", Consolas, monospace;
  --cw-sans: "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", system-ui, -apple-system, sans-serif;
  display: block;
  position: fixed;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  overflow: visible;
  z-index: 29990;
  font-family: var(--cw-sans);
  color: var(--cw-text);
}

*, *::before, *::after {
  box-sizing: border-box;
}

.cw-backdrop {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  height: 100dvh;
  background: rgba(7, 8, 11, 0.56);
  z-index: 29990;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}

.cw-backdrop.is-open {
  opacity: 1;
  pointer-events: auto;
}

.cw-drawer {
  position: fixed;
  top: 0;
  right: 0;
  width: min(460px, 100vw);
  height: 100vh;
  height: 100dvh;
  max-height: 100dvh;
  background: var(--cw-bg);
  border-left: 1px solid var(--cw-border);
  box-shadow: -16px 0 44px rgba(0, 0, 0, 0.48);
  z-index: 29991;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transform: translateX(102%);
  transition: transform 0.24s cubic-bezier(0.16, 1, 0.3, 1);
}

.cw-drawer.is-open {
  transform: translateX(0);
}

.cw-header {
  padding: 16px 18px 12px;
  background: var(--cw-bg-elevated);
  border-bottom: 1px solid var(--cw-border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cw-header-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.cw-title-group {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.cw-title {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
  letter-spacing: 0.01em;
  color: var(--cw-text);
  white-space: nowrap;
}

.cw-char-label {
  font-size: 13px;
  color: var(--cw-accent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cw-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.cw-status-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  font-size: 12px;
  color: var(--cw-text-secondary);
  font-family: var(--cw-mono);
}

.cw-alert {
  margin: 10px 16px 0;
  padding: 10px 12px;
  border-radius: 7px;
  background: var(--cw-danger-soft);
  border: 1px solid rgba(224, 108, 101, 0.36);
  color: #f4b7b3;
  font-size: 12.5px;
  line-height: 1.5;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.cw-tabs {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  background: var(--cw-bg-elevated);
  border-bottom: 1px solid var(--cw-border);
  padding: 0 10px;
}

.cw-tab {
  appearance: none;
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  color: var(--cw-text-secondary);
  font-family: var(--cw-sans);
  font-size: 13px;
  font-weight: 500;
  padding: 11px 4px 10px;
  cursor: pointer;
  text-align: center;
  transition: color 0.15s ease, border-color 0.15s ease;
}

.cw-tab:hover {
  color: var(--cw-text);
}

.cw-tab[aria-selected="true"] {
  color: var(--cw-accent);
  border-bottom-color: var(--cw-accent);
  font-weight: 600;
}

.cw-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  background: var(--cw-bg);
  padding: 14px 16px 24px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.cw-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cw-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.cw-pill {
  appearance: none;
  border: 1px solid var(--cw-border);
  background: var(--cw-bg-elevated);
  color: var(--cw-text-secondary);
  border-radius: 999px;
  padding: 4px 10px;
  font-size: 12px;
  font-family: var(--cw-sans);
  cursor: pointer;
}

.cw-pill.is-active {
  background: var(--cw-accent-soft);
  border-color: var(--cw-border-strong);
  color: var(--cw-accent);
  font-weight: 600;
}

.cw-btn {
  appearance: none;
  border: 1px solid var(--cw-border);
  background: var(--cw-card);
  color: var(--cw-text);
  border-radius: 6px;
  padding: 6px 11px;
  font-size: 12.5px;
  font-family: var(--cw-sans);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 32px;
  white-space: nowrap;
  flex-shrink: 0;
}

.cw-btn:hover:not(:disabled) {
  background: var(--cw-card-hover);
  border-color: rgba(255, 255, 255, 0.18);
}

.cw-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.cw-btn-primary {
  background: var(--cw-accent-soft);
  border-color: var(--cw-border-strong);
  color: #f1be80;
}

.cw-btn-primary:hover:not(:disabled) {
  background: rgba(217, 155, 82, 0.25);
}

.cw-btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--cw-text-secondary);
  padding: 4px 8px;
  min-height: 28px;
}

.cw-btn-ghost:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.06);
  color: var(--cw-text);
}

.cw-btn-danger:hover:not(:disabled) {
  color: var(--cw-danger);
  border-color: rgba(224, 108, 101, 0.4);
}

.cw-tab:focus-visible,
.cw-btn:focus-visible,
.cw-pill:focus-visible,
.cw-floor-link:focus-visible,
.cw-input:focus-visible,
.cw-textarea:focus-visible,
.cw-select:focus-visible {
  outline: 2px solid var(--cw-accent);
  outline-offset: 2px;
}

.cw-card {
  background: var(--cw-card);
  border: 1px solid var(--cw-border);
  border-radius: 8px;
  padding: 12px 13px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.cw-card.is-pinned {
  border-color: var(--cw-border-strong);
}

.cw-card.is-superseded {
  opacity: 0.64;
  border-style: dashed;
}

.cw-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.cw-card-subject {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--cw-text);
}

.cw-card-topic {
  color: var(--cw-text-secondary);
  font-weight: 400;
}

.cw-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.cw-badge {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.07);
  color: var(--cw-text-secondary);
}

.cw-badge-persp {
  background: var(--cw-persp-soft);
  color: var(--cw-persp);
  border: 1px solid rgba(116, 173, 219, 0.3);
}

.cw-badge-pin {
  background: var(--cw-accent-soft);
  color: var(--cw-accent);
}

.cw-card-claim {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.62;
  color: var(--cw-text);
  word-break: break-word;
}

.cw-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 2px;
}

.cw-stamps {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-family: var(--cw-mono);
  font-size: 11.5px;
  color: var(--cw-text-muted);
}

.cw-floor-link {
  appearance: none;
  border: 1px solid rgba(217, 155, 82, 0.28);
  background: rgba(217, 155, 82, 0.09);
  color: var(--cw-accent);
  font-family: var(--cw-mono);
  font-size: 11.5px;
  padding: 1px 6px;
  border-radius: 4px;
  cursor: pointer;
}

.cw-floor-link:hover {
  background: rgba(217, 155, 82, 0.22);
}

.cw-card-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.cw-form {
  background: var(--cw-bg-elevated);
  border: 1px solid var(--cw-border-strong);
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.cw-form-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.cw-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cw-label {
  font-size: 12px;
  color: var(--cw-text-secondary);
}

.cw-input,
.cw-textarea,
.cw-select {
  width: 100%;
  background: var(--cw-bg);
  border: 1px solid var(--cw-border);
  border-radius: 6px;
  color: var(--cw-text);
  font-family: var(--cw-sans);
  font-size: 13px;
  padding: 7px 9px;
}

.cw-textarea {
  min-height: 68px;
  resize: vertical;
  line-height: 1.55;
}

.cw-check-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.05);
}

.cw-check-row:last-child {
  border-bottom: none;
}

.cw-check-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cw-check-title {
  font-size: 13.5px;
  color: var(--cw-text);
}

.cw-check-desc {
  font-size: 12px;
  color: var(--cw-text-secondary);
  line-height: 1.48;
}

.cw-empty {
  padding: 26px 16px;
  text-align: center;
  border: 1px dashed var(--cw-border);
  border-radius: 8px;
  color: var(--cw-text-secondary);
  font-size: 13px;
  line-height: 1.65;
}

.cw-section-title {
  margin: 4px 0 2px;
  font-size: 13px;
  font-weight: 600;
  color: var(--cw-text-secondary);
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.cw-timeline {
  border-left: 2px solid rgba(217, 155, 82, 0.32);
  margin-left: 6px;
  padding-left: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cw-search-bar {
  display: flex;
  gap: 6px;
}

.cw-model-row {
  display: flex;
  gap: 6px;
  align-items: center;
}

.cw-model-picker {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid var(--cw-border);
}

.cw-model-hint {
  font-size: 12px;
  line-height: 1.45;
  color: var(--cw-text-secondary);
}

.cw-model-hint.is-ok {
  color: var(--cw-ok);
}

.cw-model-hint.is-err {
  color: var(--cw-danger);
}

.cw-pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--cw-text);
  background: var(--cw-bg);
  border: 1px solid var(--cw-border);
  border-radius: 6px;
  padding: 9px 10px;
}

@media (max-width: 640px) {
  .cw-drawer {
    width: 100vw;
    border-left: none;
  }
  .cw-btn {
    min-height: 38px;
  }
  .cw-form-row {
    grid-template-columns: 1fr;
  }
}

@media (prefers-reduced-motion: reduce) {
  .cw-backdrop,
  .cw-drawer,
  .cw-tab {
    transition: none;
  }
}
`;

export class ChronoWeaveDrawerUI {
  /**
   * @param {{
   *   engine: import('./engine.js').ChronoWeaveEngine,
   *   onUpdateSettings: (patch: Record<string, any>) => void,
   *   onJumpToFloor?: (floor: number) => void
   * }} deps
   */
  constructor(deps) {
    this.engine = deps.engine;
    this.onUpdateSettings = deps.onUpdateSettings;
    this.onJumpToFloor = deps.onJumpToFloor || defaultJumpToFloor;

    this.hostEl = null;
    this.shadow = null;
    this.isOpen = false;
    this.activeTab = 'beliefs'; // 'beliefs' | 'scout' | 'epochs' | 'settings'
    this.holderFilter = 'all';
    this.showSuperseded = false;
    this.editingBelief = null; // null | { id?, subject, topic, claim, holder, pinned }
    this.addingThread = false;
    this.manualQuery = '';
    this.manualHits = null;
    this.actionFeedback = '';
    this.settingsDraft = null;
    this.isFetchingModels = false;
    this.fetchedModels = [];
    this.fetchedModelsUrl = '';
    this.modelFilterText = '';
    this.modelFetchStatus = null; // { kind: 'ok' | 'err', text: string }

    this._unsubscribe = null;
    this._onKeyDown = (e) => {
      if (e.key === 'Escape' && this.isOpen) {
        this.close();
      }
    };
  }

  mount(parent = document.documentElement || document.body) {
    if (this.hostEl) return;
    this.hostEl = document.createElement('div');
    this.hostEl.id = 'chronoweave-shadow-host';
    this.shadow = this.hostEl.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = SHADOW_CSS;

    this.backdropEl = document.createElement('div');
    this.backdropEl.className = 'cw-backdrop';
    this.backdropEl.addEventListener('click', () => this.close());

    this.drawerEl = document.createElement('aside');
    this.drawerEl.className = 'cw-drawer';
    this.drawerEl.setAttribute('role', 'dialog');
    this.drawerEl.setAttribute('aria-label', '织时记忆档案');

    this.shadow.append(styleEl, this.backdropEl, this.drawerEl);
    parent.appendChild(this.hostEl);

    document.addEventListener('keydown', this._onKeyDown);
    this._unsubscribe = this.engine.subscribe(() => {
      if (this.isOpen) this.render();
    });

    this.render();
  }

  unmount() {
    document.removeEventListener('keydown', this._onKeyDown);
    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
    }
    if (this.hostEl) {
      this.hostEl.remove();
      this.hostEl = null;
      this.shadow = null;
      this.drawerEl = null;
      this.backdropEl = null;
    }
    this._delegatedBound = false;
    this.isOpen = false;
  }

  open(tab = null) {
    if (tab) this.activeTab = tab;
    this.isOpen = true;
    if (this.backdropEl) this.backdropEl.classList.add('is-open');
    if (this.drawerEl) this.drawerEl.classList.add('is-open');
    this.render();
  }

  close() {
    this.isOpen = false;
    if (this.backdropEl) this.backdropEl.classList.remove('is-open');
    if (this.drawerEl) this.drawerEl.classList.remove('is-open');
  }

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  }

  render() {
    if (!this.drawerEl) return;
    const vm = this.engine.getViewModel();
    const { projection, windowPlan, settings, diagnostics } = vm;

    const unfrozenCount = windowPlan.unfrozenFloors.length;
    const remainToFreeze = Math.max(0, settings.hotWindowMax - unfrozenCount + 1);

    this.drawerEl.innerHTML = '';

    // 1. 顶部档案栏
    const header = document.createElement('header');
    header.className = 'cw-header';
    header.innerHTML = `
      <div class="cw-header-top">
        <div class="cw-title-group">
          <h2 class="cw-title">织时记忆档案</h2>
          <span class="cw-char-label">${escapeHtml(vm.charName)}</span>
        </div>
        <div class="cw-header-actions">
          <button type="button" class="cw-btn cw-btn-primary" data-action="consolidate" ${vm.isConsolidating ? 'disabled' : ''}>
            ${vm.isConsolidating ? escapeHtml(vm.consolidationProgress || '整理中…') : '立即提炼'}
          </button>
          <button type="button" class="cw-btn cw-btn-ghost" data-action="close" aria-label="关闭档案抽屉">✕</button>
        </div>
      </div>
      <div class="cw-status-strip">
        <span>总楼层 ${vm.totalFloors}</span>
        <span>热区 ${unfrozenCount}/${settings.hotWindowMax} 楼</span>
        <span>活跃信念 ${projection.activeBeliefs.length}</span>
        <span>未决伏笔 ${projection.openThreads.length}</span>
      </div>
    `;
    this.drawerEl.appendChild(header);

    // 2. 错误或操作反馈提示条
    const errMsg = diagnostics?.lastError || (vm.corrupted ? '检测到原记忆字段损坏，已自动备份隔离。' : '');
    if (errMsg || this.actionFeedback) {
      const alertEl = document.createElement('div');
      alertEl.className = 'cw-alert';
      if (!errMsg && this.actionFeedback) {
        alertEl.style.background = 'rgba(106, 191, 138, 0.14)';
        alertEl.style.borderColor = 'rgba(106, 191, 138, 0.35)';
        alertEl.style.color = '#b4e7c6';
      }
      alertEl.innerHTML = `
        <span>${escapeHtml(errMsg || this.actionFeedback)}</span>
        <button type="button" class="cw-btn cw-btn-ghost" data-action="dismiss-alert">知道了</button>
      `;
      this.drawerEl.appendChild(alertEl);
    }

    // 3. 四分类导航页签
    const tabs = document.createElement('nav');
    tabs.className = 'cw-tabs';
    tabs.setAttribute('role', 'tablist');
    const tabDefs = [
      { id: 'beliefs', label: `信念与状态 (${projection.activeBeliefs.length})` },
      { id: 'scout', label: '探针与检索' },
      { id: 'epochs', label: `章节与伏笔 (${projection.openThreads.length})` },
      { id: 'settings', label: '引擎设置' },
    ];
    for (const td of tabDefs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cw-tab';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(this.activeTab === td.id));
      btn.dataset.tab = td.id;
      btn.textContent = td.label;
      tabs.appendChild(btn);
    }
    this.drawerEl.appendChild(tabs);

    // 4. 内容主体
    const body = document.createElement('div');
    body.className = 'cw-body';

    if (this.activeTab === 'beliefs') {
      this._renderBeliefsTab(body, vm);
    } else if (this.activeTab === 'scout') {
      this._renderScoutTab(body, vm);
    } else if (this.activeTab === 'epochs') {
      this._renderEpochsTab(body, vm, remainToFreeze);
    } else if (this.activeTab === 'settings') {
      this._renderSettingsTab(body, vm);
    }

    this.drawerEl.appendChild(body);
    this._bindDelegatedEvents();
  }

  _renderBeliefsTab(container, vm) {
    const { activeBeliefs, supersededBeliefs } = vm.projection;

    // 收集出现过的所有视角供过滤
    const holders = new Set(['all', 'objective']);
    for (const b of activeBeliefs) {
      if (b.holder) holders.add(b.holder);
    }

    const toolbar = document.createElement('div');
    toolbar.className = 'cw-toolbar';

    const pillsHtml = Array.from(holders)
      .map((h) => {
        const label = h === 'all' ? '全部视角' : h === 'objective' ? '客观事实' : `仅「${h.slice(4)}」`;
        return `<button type="button" class="cw-pill ${this.holderFilter === h ? 'is-active' : ''}" data-holder="${escapeHtml(h)}">${escapeHtml(label)}</button>`;
      })
      .join('');

    toolbar.innerHTML = `
      <div class="cw-pills">${pillsHtml}</div>
      <div style="display:flex;gap:6px;">
        <button type="button" class="cw-btn cw-btn-ghost" data-action="toggle-superseded">
          ${this.showSuperseded ? '隐藏旧历史' : '看演变历史'}
        </button>
        <button type="button" class="cw-btn cw-btn-primary" data-action="new-belief">+ 新增卡片</button>
      </div>
    `;
    container.appendChild(toolbar);

    // 内联新增/编辑表单
    if (this.editingBelief) {
      const eb = this.editingBelief;
      const perspName = eb.holder && eb.holder.startsWith('npc:') ? eb.holder.slice(4) : '';
      const form = document.createElement('form');
      form.className = 'cw-form';
      form.dataset.form = 'belief';
      form.innerHTML = `
        <div class="cw-form-row">
          <label class="cw-field">
            <span class="cw-label">主体（人物 / 物品 / 势力）</span>
            <input class="cw-input" name="subject" required value="${escapeHtml(eb.subject || '')}" placeholder="例如：林晚 / 青玉佩" />
          </label>
          <label class="cw-field">
            <span class="cw-label">维度（自由命名）</span>
            <input class="cw-input" name="topic" required value="${escapeHtml(eb.topic || '')}" placeholder="例如：右腕伤势 / 对主角认知" />
          </label>
        </div>
        <label class="cw-field">
          <span class="cw-label">当前成立的事实或主观认知</span>
          <textarea class="cw-textarea" name="claim" required placeholder="简明写出当前状态；旧状态会被自动接替归档">${escapeHtml(eb.claim || '')}</textarea>
        </label>
        <div class="cw-form-row">
          <label class="cw-field">
            <span class="cw-label">认知视角（留空为客观事实，填角色名则仅该角色知晓/误以为）</span>
            <input class="cw-input" name="holderNpc" value="${escapeHtml(perspName)}" placeholder="留空 = 客观事实；或填如：林晚" />
          </label>
          <label class="cw-field" style="justify-content:flex-end;">
            <span style="display:flex;align-items:center;gap:6px;font-size:12.5px;padding-bottom:6px;">
              <input type="checkbox" name="pinned" ${eb.pinned ? 'checked' : ''} />
              钉住（防止后台整理自动覆盖）
            </span>
          </label>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" class="cw-btn" data-action="cancel-belief">取消</button>
          <button type="submit" class="cw-btn cw-btn-primary">保存卡片</button>
        </div>
      `;
      container.appendChild(form);
    }

    const filtered = activeBeliefs
      .filter((b) => this.holderFilter === 'all' || b.holder === this.holderFilter)
      .slice()
      .reverse();

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent =
        activeBeliefs.length === 0
          ? '当前还没有沉淀出信念或状态卡片。你可以继续正常推进对话，或点击右上角「立即提炼」从现有楼层生成，也可以手动新增核心设定。'
          : '当前视角筛选下没有匹配卡片，可切回「全部视角」查看。';
      container.appendChild(empty);
    } else {
      for (const b of filtered) {
        container.appendChild(this._createBeliefCardEl(b, false));
      }
    }

    if (this.showSuperseded) {
      const historyCards = supersededBeliefs.filter((b) => b.claim && b.claim.trim());
      const title = document.createElement('div');
      title.className = 'cw-section-title';
      title.textContent = `已被新剧情接替的历史记录 (${historyCards.length})`;
      container.appendChild(title);

      if (historyCards.length === 0) {
        const note = document.createElement('div');
        note.className = 'cw-empty';
        note.textContent = '尚无被接替或作废的旧状态。';
        container.appendChild(note);
      } else {
        for (const b of historyCards.slice().reverse()) {
          container.appendChild(this._createBeliefCardEl(b, true));
        }
      }
    }
  }

  _createBeliefCardEl(b, isHistory) {
    const card = document.createElement('article');
    card.className = `cw-card ${b.pinned ? 'is-pinned' : ''} ${isHistory ? 'is-superseded' : ''}`;
    const isPersp = b.holder && b.holder !== 'objective';
    const perspText = isPersp ? `仅「${b.holder.slice(4)}」视角` : '客观事实';

    const floorNum = b.validFrom?.floor;
    const hasValidFloor = typeof floorNum === 'number' && floorNum >= 0;
    const floorBtn = hasValidFloor
      ? `<button type="button" class="cw-floor-link" data-jump-floor="${floorNum}">#${floorNum}</button>`
      : '<span>手动设定</span>';
    const rawTime = String(b.validFrom?.storyTime || '').trim();
    const storyTime =
      rawTime && (hasValidFloor || rawTime !== '手动设定')
        ? `<span>· ${escapeHtml(rawTime)}</span>`
        : '';

    card.innerHTML = `
      <div class="cw-card-head">
        <div class="cw-card-subject">
          ${escapeHtml(b.subject)} <span class="cw-card-topic">· ${escapeHtml(b.topic)}</span>
        </div>
        <div class="cw-badges">
          ${b.pinned ? '<span class="cw-badge cw-badge-pin">已钉住</span>' : ''}
          <span class="cw-badge ${isPersp ? 'cw-badge-persp' : ''}">${escapeHtml(perspText)}</span>
        </div>
      </div>
      <p class="cw-card-claim">${escapeHtml(b.claim)}</p>
      <div class="cw-card-foot">
        <div class="cw-stamps">
          ${floorBtn}
          ${storyTime}
          ${isHistory ? '<span>· 已归入历史</span>' : ''}
        </div>
        ${
          isHistory
            ? ''
            : `<div class="cw-card-actions">
                <button type="button" class="cw-btn cw-btn-ghost" data-pin-id="${escapeHtml(b.id)}">${b.pinned ? '松开' : '钉住'}</button>
                <button type="button" class="cw-btn cw-btn-ghost" data-edit-id="${escapeHtml(b.id)}">编辑</button>
                <button type="button" class="cw-btn cw-btn-ghost cw-btn-danger" data-revoke-id="${escapeHtml(b.id)}">作废</button>
              </div>`
        }
      </div>
    `;
    return card;
  }

  _renderScoutTab(container, vm) {
    // 1. 玩家直查本地原楼索引
    const searchForm = document.createElement('form');
    searchForm.className = 'cw-search-bar';
    searchForm.dataset.form = 'search';
    searchForm.innerHTML = `
      <input class="cw-input" name="query" value="${escapeHtml(this.manualQuery)}" placeholder="输入任意人名、信物或台词残片，直搜全部原楼…" />
      <button type="submit" class="cw-btn cw-btn-primary">检索原楼</button>
    `;
    container.appendChild(searchForm);

    if (Array.isArray(this.manualHits)) {
      const hitTitle = document.createElement('div');
      hitTitle.className = 'cw-section-title';
      hitTitle.innerHTML = `<span>本地全文检索命中 (${this.manualHits.length} 条 · 已索引 ${vm.indexedDocs} 楼)</span>`;
      container.appendChild(hitTitle);

      if (this.manualHits.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'cw-empty';
        empty.textContent = '在当前时间线的原楼中没有找到匹配词项。';
        container.appendChild(empty);
      } else {
        for (const h of this.manualHits) {
          const item = document.createElement('div');
          item.className = 'cw-card';
          item.innerHTML = `
            <div class="cw-card-head">
              <span class="cw-card-subject">${escapeHtml(h.speaker)}</span>
              <div class="cw-stamps">
                <span>匹配度 ${h.score}</span>
                <button type="button" class="cw-floor-link" data-jump-floor="${h.floor}">#${h.floor}</button>
              </div>
            </div>
            <p class="cw-card-claim">${escapeHtml(h.snippet)}</p>
          `;
          container.appendChild(item);
        }
      }
    }

    // 2. 最近一轮生成前探针推理轨迹
    const traceTitle = document.createElement('div');
    traceTitle.className = 'cw-section-title';
    traceTitle.textContent = '最近一轮生成前探针记录';
    container.appendChild(traceTitle);

    const lastScout = vm.diagnostics?.lastScout;
    if (!lastScout) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent = '本会话尚未触发主对话生成。发送消息时，探针会在此记录是否发现了证据缺口以及调阅了哪几楼原话。';
      container.appendChild(empty);
      return;
    }

    const traceCard = document.createElement('div');
    traceCard.className = 'cw-card';
    const floorLinks = (lastScout.citedFloors || [])
      .map((f) => `<button type="button" class="cw-floor-link" data-jump-floor="${f}">#${f}</button>`)
      .join(' ');

    const stepsDesc = (lastScout.steps || [])
      .map((s) => {
        if (s.action === 'search') {
          return `第 ${s.step} 步｜检索关键词：${(s.queries || []).join('、')} → 命中 ${(s.hitFloors || []).map((f) => `#${f}`).join(', ') || '无'}`;
        }
        if (s.action === 'read_floors') {
          return `第 ${s.step} 步｜调阅完整原楼：${(s.floors || []).map((f) => `#${f}`).join(', ')}`;
        }
        return `第 ${s.step} 步｜证据核实完毕，汇编回忆简报`;
      })
      .join('\n');

    traceCard.innerHTML = `
      <div class="cw-card-head">
        <span class="cw-card-subject">${lastScout.triggered ? '已补齐往事证据并注入尾部' : '零噪音放行（未额外注入）'}</span>
        <span class="cw-stamps">${lastScout.elapsedMs ?? 0} ms${lastScout.fromCache ? ' · 命中缓存' : ''}</span>
      </div>
      <p class="cw-card-claim" style="color:var(--cw-text-secondary);">${escapeHtml(lastScout.reason || '')}</p>
      ${stepsDesc ? `<pre class="cw-pre">${escapeHtml(stepsDesc)}</pre>` : ''}
      ${lastScout.briefing ? `<pre class="cw-pre">${escapeHtml(lastScout.briefing)}</pre>` : ''}
      ${floorLinks ? `<div class="cw-stamps">引用原楼：${floorLinks}</div>` : ''}
    `;
    container.appendChild(traceCard);
  }

  _renderEpochsTab(container, vm, remainToFreeze) {
    const { openThreads, activeEpochs } = vm.projection;

    // 1. 未决伏笔与约定
    const threadHead = document.createElement('div');
    threadHead.className = 'cw-section-title';
    threadHead.innerHTML = `
      <span>未决约定与伏笔 (${openThreads.length})</span>
      <button type="button" class="cw-btn cw-btn-ghost" data-action="toggle-thread-form">+ 手动记一条</button>
    `;
    container.appendChild(threadHead);

    if (this.addingThread) {
      const form = document.createElement('form');
      form.className = 'cw-form';
      form.dataset.form = 'thread';
      form.innerHTML = `
        <div class="cw-form-row">
          <label class="cw-field">
            <span class="cw-label">类型</span>
            <select class="cw-select" name="kind">
              <option value="promise">约定 / 承诺</option>
              <option value="mystery">悬念 / 谜团</option>
              <option value="threat">隐患 / 危机</option>
              <option value="goal">阶段目标</option>
            </select>
          </label>
          <label class="cw-field">
            <span class="cw-label">简短标题</span>
            <input class="cw-input" name="title" required placeholder="例如：三日后子时城南破庙赴约" />
          </label>
        </div>
        <label class="cw-field">
          <span class="cw-label">触发条件或备注（可选）</span>
          <input class="cw-input" name="detail" placeholder="例如：需携带半块青玉佩作为信物" />
        </label>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button type="button" class="cw-btn" data-action="toggle-thread-form">取消</button>
          <button type="submit" class="cw-btn cw-btn-primary">保存伏笔</button>
        </div>
      `;
      container.appendChild(form);
    }

    if (openThreads.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent = '当前没有挂起的未决约定或悬念。';
      container.appendChild(empty);
    } else {
      const kindMap = { promise: '约定', mystery: '悬念', threat: '隐患', goal: '目标' };
      for (const t of openThreads.slice().reverse()) {
        const card = document.createElement('div');
        card.className = 'cw-card';
        const f = t.createdAt?.floor;
        card.innerHTML = `
          <div class="cw-card-head">
            <span class="cw-card-subject">[${kindMap[t.kind] || '伏笔'}] ${escapeHtml(t.title)}</span>
            <button type="button" class="cw-btn cw-btn-ghost" data-resolve-thread="${escapeHtml(t.id)}">标记办结</button>
          </div>
          ${t.detail ? `<p class="cw-card-claim" style="color:var(--cw-text-secondary);">${escapeHtml(t.detail)}</p>` : ''}
          <div class="cw-stamps">
            ${typeof f === 'number' && f >= 0 ? `<button type="button" class="cw-floor-link" data-jump-floor="${f}">#${f}</button>` : '<span>手动添加</span>'}
          </div>
        `;
        container.appendChild(card);
      }
    }

    // 2. 分块归档章节脉络
    const epochHead = document.createElement('div');
    epochHead.className = 'cw-section-title';
    epochHead.innerHTML = `
      <span>已冻结章节脉络 (${activeEpochs.length})</span>
      <span style="font-size:11.5px;font-weight:400;color:var(--cw-text-muted);">再聊 ${remainToFreeze} 楼触发下一次分幕</span>
    `;
    container.appendChild(epochHead);

    if (activeEpochs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent = `热区楼层尚未超过上限水位（${vm.settings.hotWindowMax} 楼）。在此之前不折叠旧楼、不改写顶部提示词，确保主对话连续命中 API 前缀缓存。`;
      container.appendChild(empty);
    } else {
      const timeline = document.createElement('div');
      timeline.className = 'cw-timeline';
      for (const ep of activeEpochs.slice().reverse()) {
        const node = document.createElement('div');
        node.className = 'cw-card';
        node.innerHTML = `
          <div class="cw-card-head">
            <span class="cw-card-subject">《${escapeHtml(ep.title)}》</span>
            <div class="cw-stamps">
              <button type="button" class="cw-floor-link" data-jump-floor="${ep.startFloor}">#${ep.startFloor}–#${ep.endFloor}</button>
              ${ep.timeSpan ? `<span>· ${escapeHtml(ep.timeSpan)}</span>` : ''}
            </div>
          </div>
          <p class="cw-card-claim">${escapeHtml(ep.summary)}</p>
        `;
        timeline.appendChild(node);
      }
      container.appendChild(timeline);
    }
  }

  _renderSettingsTab(container, vm) {
    const base = vm.settings;
    const s = this.settingsDraft
      ? {
          ...base,
          ...this.settingsDraft,
          customApi: { ...base.customApi, ...(this.settingsDraft.customApi || {}) },
        }
      : base;

    const currentUrl = s.customApi?.url || '';
    const normUrl = normalizeOpenAiBaseUrl(currentUrl);
    if (normUrl && this.fetchedModelsUrl !== normUrl) {
      const cached = loadCachedModelsForUrl(normUrl);
      if (cached.length > 0) {
        this.fetchedModels = cached;
        this.fetchedModelsUrl = normUrl;
      }
    }

    const filterKeyword = this.modelFilterText.trim().toLowerCase();
    const visibleModels = filterKeyword
      ? this.fetchedModels.filter((m) => m.toLowerCase().includes(filterKeyword))
      : this.fetchedModels;

    const currentModel = String(s.customApi?.model || '').trim();
    const modelOptionsHtml = [
      `<option value="">-- 从已拉取列表中选择模型（${
        filterKeyword ? `匹配 ${visibleModels.length} / ${this.fetchedModels.length}` : `共 ${this.fetchedModels.length} 个`
      }） --</option>`,
      ...visibleModels.map(
        (m) => `<option value="${escapeHtml(m)}" ${m === currentModel ? 'selected' : ''}>${escapeHtml(m)}</option>`,
      ),
    ].join('');

    const wrap = document.createElement('form');
    wrap.className = 'cw-card';
    wrap.dataset.form = 'settings';
    wrap.innerHTML = `
      <div class="cw-check-row">
        <div class="cw-check-info">
          <span class="cw-check-title">启用织时记忆引擎</span>
          <span class="cw-check-desc">关闭后立刻清空全部注入槽并还原已折叠的历史楼层</span>
        </div>
        <input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''} />
      </div>

      <div class="cw-check-row">
        <div class="cw-check-info">
          <span class="cw-check-title">生成前证据缺口探针</span>
          <span class="cw-check-desc">仅当热区外存在旧楼且当前对话出现历史线索缺口时，最多追查 ${s.scoutMaxSteps} 步原楼</span>
        </div>
        <input type="checkbox" name="scoutEnabled" ${s.scoutEnabled ? 'checked' : ''} />
      </div>

      <div class="cw-check-row">
        <div class="cw-check-info">
          <span class="cw-check-title">空闲期自动睡眠整理</span>
          <span class="cw-check-desc">热区突破上限水位后，趁阅读间隙在后台静默归档章节并演化双时态信念</span>
        </div>
        <input type="checkbox" name="sleepConsolidation" ${s.sleepConsolidation ? 'checked' : ''} />
      </div>

      <div class="cw-check-row">
        <div class="cw-check-info">
          <span class="cw-check-title">自动折叠已归档章节的原楼</span>
          <span class="cw-check-desc">把已冻结进章节的早期原楼移出主上下文，靠探针按需调阅原文，省长对话额度</span>
        </div>
        <input type="checkbox" name="hideArchivedFloors" ${s.hideArchivedFloors ? 'checked' : ''} />
      </div>

      <div class="cw-form-row" style="margin-top:6px;">
        <label class="cw-field">
          <span class="cw-label">归档后保留热区楼数（下限）</span>
          <input class="cw-input" type="number" min="4" max="200" name="hotWindowMin" value="${s.hotWindowMin}" />
        </label>
        <label class="cw-field">
          <span class="cw-label">触发分块归档楼数（上限）</span>
          <input class="cw-input" type="number" min="8" max="300" name="hotWindowMax" value="${s.hotWindowMax}" />
        </label>
      </div>

      <div class="cw-form-row">
        <label class="cw-field">
          <span class="cw-label">探针最大追查步数（1–3）</span>
          <input class="cw-input" type="number" min="1" max="3" name="scoutMaxSteps" value="${s.scoutMaxSteps}" />
        </label>
        <label class="cw-field">
          <span class="cw-label">尾部简报注入深度（Depth）</span>
          <input class="cw-input" type="number" min="0" max="30" name="stateDepth" value="${s.stateDepth}" />
        </label>
      </div>

      <label class="cw-field" style="margin-top:4px;">
        <span class="cw-label">整理与探针模型渠道</span>
        <select class="cw-select" name="apiMode">
          <option value="follow_main" ${s.apiMode === 'follow_main' ? 'selected' : ''}>跟随当前主对话 API（零配置开箱即用）</option>
          <option value="custom_openai" ${s.apiMode === 'custom_openai' ? 'selected' : ''}>独立 OpenAI 兼容副 API（推荐配便宜高速的 Flash 模型）</option>
        </select>
      </label>

      <div id="cw-custom-api-fields" style="display:${s.apiMode === 'custom_openai' ? 'flex' : 'none'};flex-direction:column;gap:8px;margin-top:4px;">
        <label class="cw-field">
          <span class="cw-label">副 API 接口地址（经酒馆服务端转发，无跨域限制）</span>
          <input class="cw-input" name="customUrl" value="${escapeHtml(currentUrl)}" placeholder="https://api.deepseek.com/v1" />
        </label>
        <label class="cw-field">
          <span class="cw-label">副 API 密钥</span>
          <input class="cw-input" type="password" name="customKey" value="${escapeHtml(s.customApi?.apiKey || '')}" placeholder="sk-..." />
        </label>
        <div class="cw-field">
          <span class="cw-label">副 API 模型名称（可手填，或点击右侧拉取列表直接选）</span>
          <div class="cw-model-row">
            <input class="cw-input" name="customModel" value="${escapeHtml(currentModel)}" placeholder="deepseek-chat / gemini-2.5-flash" />
            <button type="button" class="cw-btn cw-btn-primary" data-action="fetch-models" ${this.isFetchingModels ? 'disabled' : ''}>
              ${this.isFetchingModels ? '拉取中…' : '拉取模型'}
            </button>
          </div>
        </div>
        ${
          this.modelFetchStatus
            ? `<div class="cw-model-hint ${this.modelFetchStatus.kind === 'ok' ? 'is-ok' : 'is-err'}">${escapeHtml(this.modelFetchStatus.text)}</div>`
            : ''
        }
        ${
          this.fetchedModels.length > 0
            ? `<div class="cw-model-picker">
                ${
                  this.fetchedModels.length > 8
                    ? `<input class="cw-input" data-role="model-filter" value="${escapeHtml(this.modelFilterText)}" placeholder="输入关键词快速筛选模型（如 flash / deepseek / claude）…" />`
                    : ''
                }
                <select class="cw-select" data-role="model-select" aria-label="选择已拉取的副 API 模型">
                  ${modelOptionsHtml}
                </select>
              </div>`
            : ''
        }
      </div>

      ${
        typeof getHostContext()?.registerFunctionTool === 'function'
          ? `<div class="cw-check-row" style="margin-top:4px;">
              <div class="cw-check-info">
                <span class="cw-check-title">同时向主模型开放原生工具调用</span>
                <span class="cw-check-desc">仅对支持 Function Calling 且未开启冲突破限模板的主渠道启用</span>
              </div>
              <input type="checkbox" name="nativeToolsEnabled" ${s.nativeToolsEnabled ? 'checked' : ''} />
            </div>`
          : `<div class="cw-check-row" style="margin-top:4px;">
              <div class="cw-check-info">
                <span class="cw-check-title">主模型原生工具调用（当前宿主未启用）</span>
                <span class="cw-check-desc">当前环境未检测到 registerFunctionTool，已自动保持兼容性更好的旁路探针模式</span>
              </div>
            </div>`
      }

      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:10px;">
        <button type="button" class="cw-btn" data-action="rebuild-index">重建全文索引缓存</button>
        <button type="submit" class="cw-btn cw-btn-primary">保存设置</button>
      </div>
    `;
    container.appendChild(wrap);
  }

  _bindDelegatedEvents() {
    if (!this.drawerEl || this._delegatedBound) return;
    this._delegatedBound = true;

    this.drawerEl.addEventListener('click', async (e) => {
      const target = e.target.closest('button');
      if (!target) return;

      if (target.dataset.tab) {
        this.activeTab = target.dataset.tab;
        this.render();
        return;
      }
      if (target.dataset.holder) {
        this.holderFilter = target.dataset.holder;
        this.render();
        return;
      }
      if (target.dataset.jumpFloor !== undefined) {
        const floor = Number(target.dataset.jumpFloor);
        if (Number.isInteger(floor)) this.onJumpToFloor(floor);
        return;
      }
      if (target.dataset.pinId) {
        this.engine.togglePinBelief(target.dataset.pinId);
        return;
      }
      if (target.dataset.revokeId) {
        this.engine.revokeBeliefManually(target.dataset.revokeId);
        return;
      }
      if (target.dataset.editId) {
        const vm = this.engine.getViewModel();
        const found = vm.projection.activeBeliefs.find((b) => b.id === target.dataset.editId);
        if (found) {
          this.editingBelief = { ...found };
          this.render();
        }
        return;
      }
      if (target.dataset.resolveThread) {
        this.engine.resolveThreadManually(target.dataset.resolveThread);
        return;
      }

      const action = target.dataset.action;
      if (!action) return;

      if (action === 'close') {
        this.close();
      } else if (action === 'dismiss-alert') {
        this.actionFeedback = '';
        const ctx = getHostContext();
        if (ctx?.chatMetadata?.chronoweave?.diagnostics) {
          ctx.chatMetadata.chronoweave.diagnostics.lastError = null;
        }
        this.render();
      } else if (action === 'consolidate') {
        this.actionFeedback = '';
        const res = await this.engine.triggerConsolidation({ forceManual: true });
        if (res.executed) {
          this.actionFeedback = `提炼完成：新增 ${res.addedBeliefs} 张信念卡，接替 ${res.supersededBeliefs} 张旧卡${res.addedEpoch ? `，归档章节《${res.addedEpoch.title}》` : ''}。`;
        } else if (!res.error) {
          this.actionFeedback = res.reason || '当前无需整理';
        }
        this.render();
      } else if (action === 'new-belief') {
        this.editingBelief = { subject: '', topic: '', claim: '', holder: 'objective', pinned: true };
        this.render();
      } else if (action === 'cancel-belief') {
        this.editingBelief = null;
        this.render();
      } else if (action === 'toggle-superseded') {
        this.showSuperseded = !this.showSuperseded;
        this.render();
      } else if (action === 'toggle-thread-form') {
        this.addingThread = !this.addingThread;
        this.render();
      } else if (action === 'rebuild-index') {
        await this.engine.cleanAllCacheData();
        this.actionFeedback = '本地全文索引已根据当前聊天原楼完整重建。';
        this.render();
      } else if (action === 'fetch-models') {
        await this._handleFetchModelsClick();
      }
    });

    this.drawerEl.addEventListener('input', (e) => {
      const el = e.target;
      if (el && el.dataset?.role === 'model-filter') {
        this.modelFilterText = el.value;
        this._refreshModelSelectOptionsOnly();
      }
    });

    this.drawerEl.addEventListener('change', (e) => {
      const el = e.target;
      if (el && el.name === 'apiMode') {
        const customBox = this.drawerEl.querySelector('#cw-custom-api-fields');
        if (customBox) {
          customBox.style.display = el.value === 'custom_openai' ? 'flex' : 'none';
        }
      } else if (el && el.dataset?.role === 'model-select') {
        const chosen = String(el.value || '').trim();
        if (chosen) {
          const modelInput = this.drawerEl.querySelector('input[name="customModel"]');
          if (modelInput) {
            modelInput.value = chosen;
          }
          const patch = this._captureSettingsFormDraft();
          if (patch) {
            this.onUpdateSettings(patch);
            this.settingsDraft = null;
          }
          this.modelFetchStatus = {
            kind: 'ok',
            text: `已选定并保存模型：${chosen}`,
          };
          const hintEl = this.drawerEl.querySelector('.cw-model-hint');
          if (hintEl) {
            hintEl.className = 'cw-model-hint is-ok';
            hintEl.textContent = this.modelFetchStatus.text;
          }
        }
      }
    });

    this.drawerEl.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.target;
      const kind = form.dataset.form;
      const fd = new FormData(form);

      if (kind === 'belief') {
        const holderNpc = String(fd.get('holderNpc') || '').trim();
        this.engine.upsertManualBelief({
          id: this.editingBelief?.id || null,
          subject: String(fd.get('subject') || ''),
          topic: String(fd.get('topic') || ''),
          claim: String(fd.get('claim') || ''),
          holder: holderNpc ? `npc:${holderNpc}` : 'objective',
          pinned: fd.get('pinned') === 'on',
        });
        this.editingBelief = null;
        this.render();
      } else if (kind === 'thread') {
        this.engine.addManualThread({
          kind: String(fd.get('kind') || 'promise'),
          title: String(fd.get('title') || ''),
          detail: String(fd.get('detail') || ''),
        });
        this.addingThread = false;
        this.render();
      } else if (kind === 'search') {
        this.manualQuery = String(fd.get('query') || '').trim();
        this.manualHits = this.manualQuery ? this.engine.searchArchiveManually(this.manualQuery) : [];
        this.render();
      } else if (kind === 'settings') {
        const patch = readSettingsPatchFromForm(fd);
        this.settingsDraft = null;
        this.modelFetchStatus = null;
        this.onUpdateSettings(patch);
        this.actionFeedback = '设置已保存并同步生效。';
        this.render();
      }
    });
  }

  _captureSettingsFormDraft() {
    if (!this.drawerEl) return null;
    const form = this.drawerEl.querySelector('form[data-form="settings"]');
    if (!form) return this.settingsDraft;
    const fd = new FormData(form);
    this.settingsDraft = readSettingsPatchFromForm(fd);
    return this.settingsDraft;
  }

  _refreshModelSelectOptionsOnly() {
    if (!this.drawerEl) return;
    const selectEl = this.drawerEl.querySelector('select[data-role="model-select"]');
    const modelInput = this.drawerEl.querySelector('input[name="customModel"]');
    if (!selectEl) return;

    const currentModel = String(modelInput?.value || '').trim();
    const kw = this.modelFilterText.trim().toLowerCase();
    const visible = kw
      ? this.fetchedModels.filter((m) => m.toLowerCase().includes(kw))
      : this.fetchedModels;

    selectEl.innerHTML = [
      `<option value="">-- 从已拉取列表中选择模型（${
        kw ? `匹配 ${visible.length} / ${this.fetchedModels.length}` : `共 ${this.fetchedModels.length} 个`
      }） --</option>`,
      ...visible.map(
        (m) => `<option value="${escapeHtml(m)}" ${m === currentModel ? 'selected' : ''}>${escapeHtml(m)}</option>`,
      ),
    ].join('');
  }

  async _handleFetchModelsClick() {
    if (this.isFetchingModels) return;
    const draft = this._captureSettingsFormDraft();
    const rawUrl = String(draft?.customApi?.url || '').trim();
    const rawKey = String(draft?.customApi?.apiKey || '').trim();

    this.isFetchingModels = true;
    this.modelFetchStatus = null;
    this.render();

    try {
      const { models, resolvedUrl } = await fetchSidecarModels({
        url: rawUrl,
        apiKey: rawKey,
      });
      this.fetchedModels = models;
      this.fetchedModelsUrl = normalizeOpenAiBaseUrl(resolvedUrl || rawUrl);
      this.modelFilterText = '';
      if (this.settingsDraft?.customApi && resolvedUrl) {
        this.settingsDraft.customApi.url = resolvedUrl;
      }
      saveCachedModelsForUrl(resolvedUrl || rawUrl, models);

      // 若原先尚未填模型且只返回了唯一一个模型，自动帮填并保存
      const currentModel = String(this.settingsDraft?.customApi?.model || '').trim();
      if (!currentModel && models.length === 1 && this.settingsDraft?.customApi) {
        this.settingsDraft.customApi.model = models[0];
        this.onUpdateSettings(this.settingsDraft);
        this.settingsDraft = null;
      }

      this.modelFetchStatus = {
        kind: 'ok',
        text: `成功拉取 ${models.length} 个可用模型，从下方下拉框点选即自动保存生效。`,
      };
    } catch (err) {
      this.modelFetchStatus = {
        kind: 'err',
        text: err?.message || String(err),
      };
    } finally {
      this.isFetchingModels = false;
      this.render();
    }
  }
}

function readSettingsPatchFromForm(fd) {
  return {
    enabled: fd.get('enabled') === 'on',
    scoutEnabled: fd.get('scoutEnabled') === 'on',
    sleepConsolidation: fd.get('sleepConsolidation') === 'on',
    hideArchivedFloors: fd.get('hideArchivedFloors') === 'on',
    nativeToolsEnabled: fd.get('nativeToolsEnabled') === 'on',
    hotWindowMin: Number(fd.get('hotWindowMin')),
    hotWindowMax: Number(fd.get('hotWindowMax')),
    scoutMaxSteps: Number(fd.get('scoutMaxSteps')),
    stateDepth: Number(fd.get('stateDepth')),
    apiMode: String(fd.get('apiMode') || 'follow_main'),
    customApi: {
      url: String(fd.get('customUrl') || ''),
      apiKey: String(fd.get('customKey') || ''),
      model: String(fd.get('customModel') || ''),
    },
  };
}

function loadCachedModelsForUrl(url) {
  try {
    if (typeof localStorage === 'undefined') return [];
    const key = normalizeOpenAiBaseUrl(url);
    if (!key) return [];
    const raw = localStorage.getItem(MODEL_CACHE_STORAGE_KEY);
    if (!raw) return [];
    const map = JSON.parse(raw);
    const list = map?.[key];
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x) : [];
  } catch {
    return [];
  }
}

function saveCachedModelsForUrl(url, models) {
  try {
    if (typeof localStorage === 'undefined' || !Array.isArray(models)) return;
    const key = normalizeOpenAiBaseUrl(url);
    if (!key) return;
    const raw = localStorage.getItem(MODEL_CACHE_STORAGE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    map[key] = models.slice(0, 500);
    localStorage.setItem(MODEL_CACHE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // 忽略隐私模式或配额限制
  }
}

function defaultJumpToFloor(floor) {
  if (typeof document === 'undefined') return;
  const msgEl = document.querySelector(`.mes[mesid="${floor}"]`);
  if (msgEl && typeof msgEl.scrollIntoView === 'function') {
    msgEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const prevOutline = msgEl.style.outline;
    msgEl.style.outline = '2px solid #d99b52';
    setTimeout(() => {
      msgEl.style.outline = prevOutline;
    }, 1800);
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
