/**
 * ChronoWeave Shadow DOM 记忆检视抽屉（Progressive-Disclosure Inspector UI）。
 *
 * 设计架构（渐进式披露：一级高密度名录 + 二级滑出详情层）：
 * - 参考 Linear Inspector List/Sheet 分层、Apple HIG Dark Mode & Sheets 与 RPG 紧凑行囊/日志模式；
 * - 主视图严禁堆砌大段多行文本墙与重复操作按钮：
 *   1. 「行囊」：双列紧凑物品名牌格（入眼仅展示物品名与归属小字）；
 *   2. 「地图」：顶部单行当前所在地坐标条 + 双列据点名牌格 + 单行站点式行踪足迹链；
 *   3. 「状态」：按主体聚合的极简行列表（隐藏默认“客观”冗余标签，仅高亮私有认知视角）；
 *   4. 「章节」：单行待办伏笔与单行章节目录；
 * - 点击任意条目在抽屉内平滑滑出二级「详情与编辑层（Detail Sheet）」，支持 Esc 逐级关闭与窄屏安全区适配。
 */

import {
  fetchEmbeddingModels,
  normalizeEmbeddingBaseUrl,
  RECOMMENDED_EMBEDDING_MODELS,
} from './embedding.js';
import { getHostContext } from './host.js';
import { fetchSidecarModels, normalizeOpenAiBaseUrl } from './llm.js';
import { isCurrentLocationBelief, normalizeBeliefVeracity, resolveBeliefCategory } from './store.js';

const MODEL_CACHE_STORAGE_KEY = 'chronoweave_models_cache_v1';
const EMBED_MODEL_CACHE_STORAGE_KEY = 'chronoweave_embed_models_cache_v1';

const SHADOW_CSS = `
:host {
  all: initial;
  color-scheme: dark;
  --cw-canvas: #101216;
  --cw-surface-1: #161920;
  --cw-surface-2: #1d212a;
  --cw-surface-3: #252a35;
  --cw-sheet-bg: #181c24;
  --cw-border: rgba(255, 255, 255, 0.065);
  --cw-border-mid: rgba(255, 255, 255, 0.11);
  --cw-border-accent: rgba(217, 155, 82, 0.38);
  --cw-text: rgba(255, 255, 255, 0.92);
  --cw-text-sec: rgba(255, 255, 255, 0.60);
  --cw-text-muted: rgba(255, 255, 255, 0.38);
  --cw-accent: #d99b52;
  --cw-accent-soft: rgba(217, 155, 82, 0.14);
  --cw-persp: #74addb;
  --cw-persp-soft: rgba(116, 173, 219, 0.14);
  --cw-loc: #66b89c;
  --cw-loc-soft: rgba(102, 184, 156, 0.13);
  --cw-danger: #e06c65;
  --cw-danger-soft: rgba(224, 108, 101, 0.14);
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
  background: rgba(5, 6, 9, 0.56);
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
  width: min(440px, 100vw);
  height: 100vh;
  height: 100dvh;
  max-height: 100dvh;
  background: var(--cw-canvas);
  border-left: 1px solid var(--cw-border-mid);
  box-shadow: -20px 0 48px rgba(0, 0, 0, 0.52);
  z-index: 29991;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  transform: translateX(102%);
  transition: transform 0.22s cubic-bezier(0.16, 1, 0.3, 1);
}

.cw-drawer.is-open {
  transform: translateX(0);
}

/* ===== 1. 极简顶栏（消除重复计数器噪音） ===== */
.cw-header {
  padding: 13px 15px 11px;
  background: var(--cw-surface-1);
  border-bottom: 1px solid var(--cw-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
}

.cw-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.cw-title {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  letter-spacing: 0.01em;
  color: var(--cw-text);
  white-space: nowrap;
}

.cw-char-chip {
  font-size: 11.5px;
  color: var(--cw-text-sec);
  background: rgba(255, 255, 255, 0.055);
  border: 1px solid var(--cw-border);
  padding: 2px 7px;
  border-radius: 999px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 112px;
}

.cw-header-right {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-shrink: 0;
}

.cw-meter {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.035);
  border: 1px solid var(--cw-border);
  font-family: var(--cw-mono);
  font-size: 11px;
  color: var(--cw-text-sec);
  white-space: nowrap;
}

.cw-meter-track {
  width: 26px;
  height: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.1);
  overflow: hidden;
}

.cw-meter-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--cw-accent);
}

/* ===== 2. 轻反馈横幅 ===== */
.cw-alert {
  margin: 8px 14px 0;
  padding: 8px 11px;
  border-radius: 7px;
  background: var(--cw-danger-soft);
  border: 1px solid rgba(224, 108, 101, 0.32);
  color: #f3b8b4;
  font-size: 12px;
  line-height: 1.45;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
}

.cw-alert.is-ok {
  background: rgba(106, 191, 138, 0.12);
  border-color: rgba(106, 191, 138, 0.3);
  color: #b5e6c7;
}

/* ===== 3. 六分类页签导航 ===== */
.cw-tabs {
  display: flex;
  align-items: stretch;
  overflow-x: auto;
  scrollbar-width: none;
  background: var(--cw-surface-1);
  border-bottom: 1px solid var(--cw-border);
  padding: 0 10px;
  gap: 2px;
  flex-shrink: 0;
}

.cw-tabs::-webkit-scrollbar {
  display: none;
}

.cw-tab {
  flex: 1 0 auto;
  appearance: none;
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  color: var(--cw-text-sec);
  font-family: var(--cw-sans);
  font-size: 12.5px;
  font-weight: 500;
  padding: 9px 5px 8px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  white-space: nowrap;
  transition: color 0.14s ease, border-color 0.14s ease;
}

.cw-tab:hover {
  color: var(--cw-text);
}

.cw-tab[aria-selected="true"] {
  color: var(--cw-text);
  border-bottom-color: var(--cw-accent);
  font-weight: 600;
}

.cw-tab-num {
  font-family: var(--cw-mono);
  font-size: 10.5px;
  padding: 0 5px;
  line-height: 16px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.06);
  color: var(--cw-text-muted);
}

.cw-tab[aria-selected="true"] .cw-tab-num {
  background: var(--cw-accent-soft);
  color: var(--cw-accent);
}

/* ===== 4. 主滚动区与通用控件 ===== */
.cw-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  background: var(--cw-canvas);
  padding: 12px 14px 28px;
  padding-bottom: max(24px, env(safe-area-inset-bottom));
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.cw-subbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.cw-pills {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.cw-pill {
  appearance: none;
  border: 1px solid var(--cw-border);
  background: var(--cw-surface-1);
  color: var(--cw-text-sec);
  border-radius: 999px;
  padding: 3px 9px;
  font-size: 11.5px;
  font-family: var(--cw-sans);
  cursor: pointer;
  white-space: nowrap;
}

.cw-pill:hover {
  color: var(--cw-text);
  background: var(--cw-surface-2);
}

.cw-pill.is-active {
  background: var(--cw-accent-soft);
  border-color: var(--cw-border-accent);
  color: #f0be7e;
  font-weight: 600;
}

.cw-btn {
  appearance: none;
  border: 1px solid var(--cw-border-mid);
  background: var(--cw-surface-2);
  color: var(--cw-text);
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 12px;
  font-family: var(--cw-sans);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 29px;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.cw-btn:hover:not(:disabled) {
  background: var(--cw-surface-3);
  border-color: rgba(255, 255, 255, 0.2);
}

.cw-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.cw-btn-primary {
  background: var(--cw-accent-soft);
  border-color: var(--cw-border-accent);
  color: #f2c082;
  font-weight: 500;
}

.cw-btn-primary:hover:not(:disabled) {
  background: rgba(217, 155, 82, 0.24);
}

.cw-btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--cw-text-sec);
  padding: 4px 7px;
  min-height: 27px;
}

.cw-btn-ghost:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.055);
  color: var(--cw-text);
}

.cw-btn-danger {
  color: #eb857f;
  border-color: rgba(224, 108, 101, 0.26);
  background: rgba(224, 108, 101, 0.08);
}

.cw-btn-danger:hover:not(:disabled) {
  background: rgba(224, 108, 101, 0.18);
  border-color: rgba(224, 108, 101, 0.45);
}

.cw-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 2px 0;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--cw-text-muted);
}

/* ===== 5. 双列紧凑名牌格（用于「行囊」与「地图据点」：入眼仅展示名称） ===== */
.cw-tile-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
}

.cw-tile {
  appearance: none;
  width: 100%;
  text-align: left;
  background: var(--cw-surface-1);
  border: 1px solid var(--cw-border);
  border-radius: 8px;
  padding: 9px 11px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  transition: background 0.13s ease, border-color 0.13s ease, transform 0.1s ease;
}

.cw-tile:hover {
  background: var(--cw-surface-2);
  border-color: var(--cw-border-mid);
}

.cw-tile.is-pinned {
  border-color: rgba(217, 155, 82, 0.3);
}

.cw-tile.is-history {
  opacity: 0.58;
  border-style: dashed;
}

.cw-tile-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.cw-tile-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--cw-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.cw-tile-dots {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.cw-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.cw-dot-pin {
  background: var(--cw-accent);
}

.cw-dot-persp {
  background: var(--cw-persp);
}

.cw-tile-sub {
  font-size: 11.5px;
  color: var(--cw-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ===== 6. 地图顶部「当前所在地」单条坐标卡 & 单行足迹链 ===== */
.cw-current-loc {
  appearance: none;
  width: 100%;
  text-align: left;
  background: linear-gradient(135deg, rgba(102, 184, 156, 0.12) 0%, var(--cw-surface-1) 70%);
  border: 1px solid rgba(102, 184, 156, 0.32);
  border-radius: 9px;
  padding: 11px 13px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  transition: background 0.13s ease, border-color 0.13s ease;
}

.cw-current-loc:hover {
  border-color: rgba(102, 184, 156, 0.52);
  background: linear-gradient(135deg, rgba(102, 184, 156, 0.17) 0%, var(--cw-surface-2) 75%);
}

.cw-current-loc-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.cw-loc-kicker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 600;
  color: var(--cw-loc);
}

.cw-loc-pulse {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--cw-loc);
  box-shadow: 0 0 0 3px rgba(102, 184, 156, 0.2);
}

.cw-loc-name {
  font-size: 14px;
  font-weight: 650;
  color: var(--cw-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cw-loc-crumbs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  font-size: 13.5px;
  color: var(--cw-text-sec);
  line-height: 1.35;
}

.cw-loc-crumb-sep {
  color: var(--cw-text-muted);
  font-size: 12px;
}

.cw-loc-crumb-leaf {
  font-weight: 650;
  color: var(--cw-text);
}

/* ===== 6B. 空间嵌套版图（大地点蓝图框包裹子地点与二级建筑框） ===== */
.cw-atlas {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cw-zone {
  background-color: #13161d;
  background-image: radial-gradient(rgba(255, 255, 255, 0.055) 1px, transparent 1px);
  background-size: 14px 14px;
  border: 1px solid rgba(255, 255, 255, 0.085);
  border-radius: 11px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.cw-zone.is-active-zone {
  border-color: rgba(102, 184, 156, 0.4);
  box-shadow: inset 0 1px 0 rgba(102, 184, 156, 0.14);
}

.cw-zone.is-visited-only {
  opacity: 0.86;
}

.cw-zone-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 10px;
  background: rgba(22, 25, 32, 0.88);
  border-bottom: 1px solid var(--cw-border);
}

.cw-zone.is-collapsed .cw-zone-head {
  border-bottom: none;
}

.cw-zone-head-left {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
}

.cw-zone-fold {
  appearance: none;
  background: transparent;
  border: none;
  color: var(--cw-text-muted);
  font-size: 11px;
  width: 20px;
  height: 22px;
  padding: 0;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 4px;
  flex-shrink: 0;
}

.cw-zone-fold:hover {
  background: rgba(255, 255, 255, 0.06);
  color: var(--cw-text);
}

.cw-zone-title-btn {
  appearance: none;
  background: transparent;
  border: none;
  color: var(--cw-text);
  font-family: var(--cw-sans);
  font-size: 13.5px;
  font-weight: 650;
  padding: 2px 4px;
  border-radius: 5px;
  cursor: pointer;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.cw-zone-title-btn:hover {
  background: rgba(255, 255, 255, 0.06);
  color: #f3c892;
}

.cw-zone-count {
  font-size: 11px;
  color: var(--cw-text-muted);
  white-space: nowrap;
  flex-shrink: 0;
}

.cw-zone-add {
  appearance: none;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid var(--cw-border);
  color: var(--cw-text-sec);
  font-family: var(--cw-sans);
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 5px;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}

.cw-zone-add:hover {
  background: var(--cw-surface-3);
  color: var(--cw-text);
  border-color: var(--cw-border-mid);
}

.cw-zone-body {
  padding: 10px 10px 11px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 二级父容器（例如学校内的「第一教学楼」，内部还包含教室/天台等三级子地点） */
.cw-subzone {
  background: rgba(16, 18, 23, 0.76);
  border: 1px solid rgba(255, 255, 255, 0.085);
  border-left: 2.5px solid rgba(217, 155, 82, 0.48);
  border-radius: 8px;
  padding: 8px 9px 9px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.cw-subzone.is-active-subzone {
  border-color: rgba(102, 184, 156, 0.34);
  border-left-color: var(--cw-loc);
}

.cw-subzone-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.cw-subzone-title {
  appearance: none;
  background: transparent;
  border: none;
  color: var(--cw-text);
  font-family: var(--cw-sans);
  font-size: 12.5px;
  font-weight: 620;
  padding: 1px 4px;
  border-radius: 4px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.cw-subzone-title:hover {
  background: rgba(255, 255, 255, 0.06);
  color: #f3c892;
}

/* 子地点房间/设施块网格 */
.cw-spot-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.cw-spot-node {
  appearance: none;
  width: 100%;
  text-align: left;
  background: rgba(24, 28, 36, 0.92);
  border: 1px solid rgba(255, 255, 255, 0.085);
  border-radius: 7px;
  padding: 7px 9px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  font-family: var(--cw-sans);
  color: var(--cw-text);
  transition: background 0.12s ease, border-color 0.12s ease;
}

.cw-spot-node:hover {
  background: var(--cw-surface-3);
  border-color: rgba(255, 255, 255, 0.2);
}

.cw-spot-node.is-here {
  background: rgba(102, 184, 156, 0.14);
  border-color: rgba(102, 184, 156, 0.52);
}

.cw-spot-node.is-footprint {
  border-style: dashed;
  background: rgba(22, 25, 32, 0.68);
  opacity: 0.78;
}

.cw-spot-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.cw-spot-mark {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: rgba(217, 155, 82, 0.75);
  flex-shrink: 0;
}

.cw-spot-node.is-here .cw-spot-mark {
  background: var(--cw-loc);
  box-shadow: 0 0 0 2.5px rgba(102, 184, 156, 0.25);
}

.cw-spot-node.is-footprint .cw-spot-mark {
  background: transparent;
  border: 1.5px solid var(--cw-text-muted);
}

.cw-spot-name {
  font-size: 12.5px;
  font-weight: 550;
  color: var(--cw-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ===== 7. Linear 式紧凑分组行列表（用于「状态」「足迹」「章节与伏笔」） ===== */
.cw-list-group {
  background: var(--cw-surface-1);
  border: 1px solid var(--cw-border);
  border-radius: 9px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.cw-group-header {
  padding: 6px 12px 5px;
  font-size: 11px;
  font-weight: 600;
  color: var(--cw-text-muted);
  background: rgba(255, 255, 255, 0.02);
  border-bottom: 1px solid var(--cw-border);
}

.cw-row {
  appearance: none;
  width: 100%;
  text-align: left;
  background: transparent;
  border: none;
  border-bottom: 1px solid var(--cw-border);
  padding: 9px 12px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
  font-family: var(--cw-sans);
  color: var(--cw-text);
  transition: background 0.12s ease;
}

.cw-row:last-child {
  border-bottom: none;
}

.cw-row:hover {
  background: var(--cw-surface-2);
}

.cw-row.is-history {
  opacity: 0.6;
}

.cw-row-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.cw-row-title-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.cw-row-title {
  font-size: 13px;
  font-weight: 560;
  color: var(--cw-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cw-row-sub {
  font-size: 11.5px;
  color: var(--cw-text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cw-row-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.cw-tag {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.06);
  color: var(--cw-text-sec);
  white-space: nowrap;
}

.cw-tag-persp {
  background: var(--cw-persp-soft);
  color: var(--cw-persp);
}

.cw-tag-pin {
  background: var(--cw-accent-soft);
  color: var(--cw-accent);
}

.cw-tag-loc {
  background: var(--cw-loc-soft);
  color: var(--cw-loc);
}

.cw-mono-stamp {
  font-family: var(--cw-mono);
  font-size: 11px;
  color: var(--cw-text-muted);
  white-space: nowrap;
}

.cw-chevron {
  color: var(--cw-text-muted);
  font-size: 13px;
  line-height: 1;
}

.cw-route-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  border: 1.5px solid var(--cw-loc);
  flex-shrink: 0;
}

/* ===== 8. 二级滑出详情与编辑浮层（Contextual Detail & Editor Sheet） ===== */
.cw-sheet-mask {
  position: absolute;
  inset: 0;
  background: rgba(5, 7, 11, 0.62);
  z-index: 30;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  animation: cwFadeIn 0.14s ease-out;
}

.cw-sheet {
  background: var(--cw-sheet-bg);
  border-top: 1px solid rgba(255, 255, 255, 0.13);
  border-radius: 14px 14px 0 0;
  box-shadow: 0 -18px 44px rgba(0, 0, 0, 0.6);
  max-height: 86%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  animation: cwSlideUp 0.18s cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes cwFadeIn {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes cwSlideUp {
  from { transform: translateY(24px); opacity: 0.7; }
  to { transform: translateY(0); opacity: 1; }
}

.cw-sheet-head {
  padding: 13px 16px 11px;
  border-bottom: 1px solid var(--cw-border);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-shrink: 0;
}

.cw-sheet-titles {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.cw-sheet-badges {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.cw-sheet-title {
  margin: 0;
  font-size: 15.5px;
  font-weight: 650;
  color: var(--cw-text);
  line-height: 1.38;
  word-break: break-word;
}

.cw-sheet-body {
  padding: 14px 16px 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.cw-sheet-prose {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.72;
  color: var(--cw-text);
  white-space: pre-wrap;
  word-break: break-word;
}

.cw-sheet-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 4px;
  font-family: var(--cw-mono);
  font-size: 11.5px;
  color: var(--cw-text-muted);
}

.cw-floor-link {
  appearance: none;
  border: 1px solid rgba(217, 155, 82, 0.3);
  background: rgba(217, 155, 82, 0.1);
  color: #efc083;
  font-family: var(--cw-mono);
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 5px;
  cursor: pointer;
}

.cw-floor-link:hover {
  background: rgba(217, 155, 82, 0.22);
}

.cw-sheet-foot {
  padding: 10px 16px;
  padding-bottom: max(12px, env(safe-area-inset-bottom));
  border-top: 1px solid var(--cw-border);
  background: rgba(0, 0, 0, 0.16);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
}

/* ===== 9. 表单、设置与空状态 ===== */
.cw-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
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
  font-size: 11.5px;
  color: var(--cw-text-sec);
}

.cw-input,
.cw-textarea,
.cw-select {
  width: 100%;
  background: var(--cw-canvas);
  border: 1px solid var(--cw-border-mid);
  border-radius: 6px;
  color: var(--cw-text);
  font-family: var(--cw-sans);
  font-size: 13px;
  padding: 7px 9px;
}

.cw-textarea {
  min-height: 78px;
  resize: vertical;
  line-height: 1.58;
}

.cw-check-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--cw-border);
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
  font-size: 13px;
  font-weight: 500;
  color: var(--cw-text);
}

.cw-check-desc {
  font-size: 11.5px;
  color: var(--cw-text-muted);
  line-height: 1.45;
}

.cw-details {
  background: var(--cw-surface-1);
  border: 1px solid var(--cw-border);
  border-radius: 9px;
  overflow: hidden;
}

.cw-details > summary {
  padding: 10px 12px;
  font-size: 12.5px;
  font-weight: 550;
  color: var(--cw-text-sec);
  cursor: pointer;
  user-select: none;
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.cw-details > summary::-webkit-details-marker {
  display: none;
}

.cw-details-body {
  padding: 10px 12px 12px;
  border-top: 1px solid var(--cw-border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cw-empty {
  padding: 24px 14px;
  text-align: center;
  border: 1px dashed var(--cw-border-mid);
  border-radius: 9px;
  color: var(--cw-text-muted);
  font-size: 12.5px;
  line-height: 1.65;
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
  padding: 8px 9px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.025);
  border: 1px solid var(--cw-border);
}

.cw-model-hint {
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--cw-text-sec);
}

.cw-model-hint.is-ok { color: var(--cw-ok); }
.cw-model-hint.is-err { color: var(--cw-danger); }

.cw-pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.6;
  color: var(--cw-text-sec);
  background: var(--cw-canvas);
  border: 1px solid var(--cw-border);
  border-radius: 6px;
  padding: 8px 10px;
}

.cw-tab:focus-visible,
.cw-btn:focus-visible,
.cw-pill:focus-visible,
.cw-tile:focus-visible,
.cw-row:focus-visible,
.cw-current-loc:focus-visible,
.cw-floor-link:focus-visible,
.cw-input:focus-visible,
.cw-textarea:focus-visible,
.cw-select:focus-visible {
  outline: 2px solid var(--cw-accent);
  outline-offset: -1px;
}

@media (max-width: 640px) {
  .cw-drawer {
    width: 100vw;
    border-left: none;
  }
  .cw-btn {
    min-height: 34px;
  }
  .cw-form-row {
    grid-template-columns: 1fr;
  }
  .cw-meter {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .cw-backdrop,
  .cw-drawer,
  .cw-tab,
  .cw-sheet-mask,
  .cw-sheet {
    transition: none;
    animation: none;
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
    this.activeTab = 'beliefs'; // 'beliefs' | 'items' | 'map' | 'epochs' | 'scout' | 'settings'
    this.holderFilter = 'all';
    this.showSuperseded = false;
    this.showPastItems = false;
    this.showFootprints = false;
    this.showResolvedThreads = false;
    this.collapsedZones = new Set();

    /**
     * 二级浮层状态（null 表示未打开浮层）：
     * - { mode: 'inspect-belief', id: string, isHistory: boolean }
     * - { mode: 'edit-belief', draft: { id?, category, subject, topic, claim, holder, pinned } }
     * - { mode: 'inspect-thread', id: string }
     * - { mode: 'new-thread' }
     * - { mode: 'inspect-epoch', id: string }
     * - { mode: 'inspect-hit', floor: number, speaker: string, score: number, snippet: string }
     */
    this.sheetState = null;

    this.manualQuery = '';
    this.manualHits = null;
    this.isManualSearching = false;
    this.actionFeedback = '';
    this.settingsDraft = null;
    this.advancedSettingsOpen = false;
    this.isFetchingModels = false;
    this.fetchedModels = [];
    this.fetchedModelsUrl = '';
    this.modelFilterText = '';
    this.modelFetchStatus = null;

    this.isFetchingEmbedModels = false;
    this.fetchedEmbedModels = [];
    this.fetchedEmbedModelsUrl = '';
    this.embedModelFilterText = '';
    this.embedStatus = null;

    this._unsubscribe = null;
    this._onKeyDown = (e) => {
      if (e.key === 'Escape' && this.isOpen) {
        if (this.sheetState) {
          e.stopPropagation();
          this.sheetState = null;
          this.render();
        } else {
          this.close();
        }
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
    if (tab) {
      this.activeTab = tab;
      this.sheetState = null;
    }
    this.isOpen = true;
    if (this.backdropEl) this.backdropEl.classList.add('is-open');
    if (this.drawerEl) this.drawerEl.classList.add('is-open');
    this.render();
  }

  close() {
    this.isOpen = false;
    this.sheetState = null;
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
    const maxHot = Math.max(8, Number(settings.hotWindowMax) || 28);
    const remainToFreeze = Math.max(0, maxHot - unfrozenCount + 1);
    const meterPct = Math.min(100, Math.round((unfrozenCount / maxHot) * 100));

    const activeFacts = [];
    const activeItems = [];
    const rawActiveLocations = [];
    for (const b of projection.activeBeliefs) {
      const cat = resolveBeliefCategory(b);
      if (cat === 'item') activeItems.push(b);
      else if (cat === 'location') rawActiveLocations.push(b);
      else activeFacts.push(b);
    }

    const atlas = buildSpatialAtlasTree(rawActiveLocations, projection.supersededBeliefs);

    this.drawerEl.innerHTML = '';

    // 1. 极简顶栏（仅保留品牌名、角色胶囊、热区进度微标与主动作按钮）
    const header = document.createElement('header');
    header.className = 'cw-header';
    header.innerHTML = `
      <div class="cw-brand">
        <h2 class="cw-title">织时记忆</h2>
        <span class="cw-char-chip" title="${escapeHtml(vm.charName)} · 共 ${vm.totalFloors} 楼">${escapeHtml(vm.charName)}</span>
      </div>
      <div class="cw-header-right">
        <div class="cw-meter" title="当前总楼层 ${vm.totalFloors} 楼，未折叠热区 ${unfrozenCount}/${maxHot} 楼（再聊 ${remainToFreeze} 楼触发分幕归档）">
          <span>热区 ${unfrozenCount}/${maxHot}</span>
          <span class="cw-meter-track"><span class="cw-meter-fill" style="width:${meterPct}%"></span></span>
        </div>
        <button type="button" class="cw-btn cw-btn-primary" data-action="consolidate" ${vm.isConsolidating ? 'disabled' : ''}>
          ${vm.isConsolidating ? escapeHtml(vm.consolidationProgress || '整理中…') : '提炼'}
        </button>
        <button type="button" class="cw-btn cw-btn-ghost" data-action="close" aria-label="关闭档案抽屉">✕</button>
      </div>
    `;
    this.drawerEl.appendChild(header);

    // 2. 异常或操作反馈提示条
    const errMsg = diagnostics?.lastError || (vm.corrupted ? '检测到原记忆字段损坏，已自动备份隔离。' : '');
    if (errMsg || this.actionFeedback) {
      const alertEl = document.createElement('div');
      alertEl.className = `cw-alert ${!errMsg && this.actionFeedback ? 'is-ok' : ''}`;
      alertEl.innerHTML = `
        <span>${escapeHtml(errMsg || this.actionFeedback)}</span>
        <button type="button" class="cw-btn cw-btn-ghost" data-action="dismiss-alert">✕</button>
      `;
      this.drawerEl.appendChild(alertEl);
    }

    // 3. 六分类导航栏（数字微标克制内敛）
    const tabs = document.createElement('nav');
    tabs.className = 'cw-tabs';
    tabs.setAttribute('role', 'tablist');
    const epochBadgeCount = projection.openThreads.length + projection.activeEpochs.length;
    const tabDefs = [
      { id: 'beliefs', label: '状态', count: activeFacts.length },
      { id: 'items', label: '行囊', count: activeItems.length },
      { id: 'map', label: '地图', count: atlas.totalPlaceCount },
      { id: 'epochs', label: '章节', count: epochBadgeCount },
      { id: 'scout', label: '探针', count: null },
      { id: 'settings', label: '设置', count: null },
    ];
    for (const td of tabDefs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cw-tab';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(this.activeTab === td.id));
      btn.dataset.tab = td.id;
      const countHtml = td.count !== null ? `<span class="cw-tab-num">${td.count}</span>` : '';
      btn.innerHTML = `<span>${escapeHtml(td.label)}</span>${countHtml}`;
      tabs.appendChild(btn);
    }
    this.drawerEl.appendChild(tabs);

    // 4. 一级紧凑列表主体
    const body = document.createElement('div');
    body.className = 'cw-body';

    if (this.activeTab === 'beliefs') {
      this._renderBeliefsTab(body, vm, activeFacts);
    } else if (this.activeTab === 'items') {
      this._renderItemsTab(body, vm, activeItems);
    } else if (this.activeTab === 'map') {
      this._renderMapTab(body, atlas);
    } else if (this.activeTab === 'epochs') {
      this._renderEpochsTab(body, vm, remainToFreeze);
    } else if (this.activeTab === 'scout') {
      this._renderScoutTab(body, vm);
    } else if (this.activeTab === 'settings') {
      this._renderSettingsTab(body, vm);
    }

    this.drawerEl.appendChild(body);

    // 5. 二级详情 / 编辑滑出层（点击任意条目才按需呈现详情）
    if (this.sheetState) {
      const sheetMask = this._buildSheetOverlay(vm);
      if (sheetMask) {
        this.drawerEl.appendChild(sheetMask);
      }
    }

    this._bindDelegatedEvents();
  }

  /* ==================== Tab 1：状态（按主体聚合的紧凑单行列表） ==================== */
  _renderBeliefsTab(container, vm, activeFacts) {
    const supersededFacts = vm.projection.supersededBeliefs.filter(
      (b) => b.claim && b.claim.trim() && resolveBeliefCategory(b) === 'fact',
    );

    const holders = new Set(['all', 'objective']);
    for (const b of activeFacts) {
      if (b.holder) holders.add(b.holder);
    }

    const subbar = document.createElement('div');
    subbar.className = 'cw-subbar';
    const pillsHtml = Array.from(holders)
      .map((h) => {
        const label = h === 'all' ? '全部' : h === 'objective' ? '客观' : `${h.slice(4)}视角`;
        return `<button type="button" class="cw-pill ${this.holderFilter === h ? 'is-active' : ''}" data-holder="${escapeHtml(h)}">${escapeHtml(label)}</button>`;
      })
      .join('');

    subbar.innerHTML = `
      <div class="cw-pills">${pillsHtml}</div>
      <div style="display:flex;gap:5px;">
        ${
          supersededFacts.length > 0
            ? `<button type="button" class="cw-btn cw-btn-ghost" data-action="toggle-superseded">${this.showSuperseded ? '收起旧态' : `旧态 (${supersededFacts.length})`}</button>`
            : ''
        }
        <button type="button" class="cw-btn cw-btn-primary" data-action="new-belief">+ 新增</button>
      </div>
    `;
    container.appendChild(subbar);

    const filtered = activeFacts
      .filter((b) => this.holderFilter === 'all' || b.holder === this.holderFilter)
      .slice()
      .reverse();

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent =
        activeFacts.length === 0
          ? '尚无人物状态与认知记录。随对话推进自动提炼，也可点击右上角「+ 新增」登记。'
          : '该视角筛选下暂无条目。';
      container.appendChild(empty);
    } else {
      // 拥有 2 条以上记录的主体独立成组；仅 1 条记录的零散主体合并进同一张干净列表卡片，避免大量单行小盒子碎片化
      const { multiGroups, singleItems } = partitionBeliefsBySubject(filtered);
      for (const [subjectName, items] of multiGroups) {
        const groupBox = document.createElement('section');
        groupBox.className = 'cw-list-group';
        groupBox.innerHTML = `<div class="cw-group-header">${escapeHtml(subjectName)}</div>`;
        for (const b of items) {
          groupBox.appendChild(this._createFactRowEl(b, false, false));
        }
        container.appendChild(groupBox);
      }
      if (singleItems.length > 0) {
        const singleBox = document.createElement('section');
        singleBox.className = 'cw-list-group';
        if (multiGroups.length > 0) {
          singleBox.innerHTML = '<div class="cw-group-header">其他人物与线索</div>';
        }
        for (const b of singleItems) {
          singleBox.appendChild(this._createFactRowEl(b, false, true));
        }
        container.appendChild(singleBox);
      }
    }

    if (this.showSuperseded && supersededFacts.length > 0) {
      const head = document.createElement('div');
      head.className = 'cw-section-head';
      head.innerHTML = `<span>已归入历史的旧状态 (${supersededFacts.length})</span>`;
      container.appendChild(head);

      const histBox = document.createElement('section');
      histBox.className = 'cw-list-group';
      for (const b of supersededFacts.slice().reverse()) {
        histBox.appendChild(this._createFactRowEl(b, true));
      }
      container.appendChild(histBox);
    }
  }

  _createFactRowEl(b, isHistory, includeSubjectInTitle = isHistory) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `cw-row ${isHistory ? 'is-history' : ''}`;
    row.dataset.inspectBelief = b.id;
    if (isHistory) row.dataset.inspectHistory = '1';

    const isPersp = b.holder && b.holder !== 'objective';
    const perspTag = isPersp
      ? `<span class="cw-tag cw-tag-persp">${escapeHtml(b.holder.slice(4))}</span>`
      : '';
    const veracity = normalizeBeliefVeracity(b.veracity);
    const veracityMap = { rumor: '传闻', lie: '误导', dream: '梦境' };
    const veracityTag =
      veracity !== 'fact' && veracityMap[veracity]
        ? `<span class="cw-tag cw-tag-pin" title="非确凿客观事实（${veracityMap[veracity]}）">${veracityMap[veracity]}</span>`
        : '';
    const pinDot = b.pinned ? '<span class="cw-dot cw-dot-pin" title="已钉住"></span>' : '';
    const fNum = b.validFrom?.floor;
    const floorText = typeof fNum === 'number' && fNum >= 0 ? `#${fNum}` : '';
    const titleText = includeSubjectInTitle && b.topic ? `${b.subject} · ${b.topic}` : b.topic || b.subject;

    row.innerHTML = `
      <div class="cw-row-main">
        <div class="cw-row-title-line">
          ${pinDot}
          <span class="cw-row-title">${escapeHtml(titleText)}</span>
        </div>
        <span class="cw-row-sub">${escapeHtml(b.claim)}</span>
      </div>
      <div class="cw-row-right">
        ${veracityTag}
        ${perspTag}
        ${floorText ? `<span class="cw-mono-stamp">${floorText}</span>` : ''}
        <span class="cw-chevron">›</span>
      </div>
    `;
    return row;
  }

  /* ==================== Tab 2：行囊（双列紧凑名牌格：入眼仅展示物品名） ==================== */
  _renderItemsTab(container, vm, activeItems) {
    const supersededItems = vm.projection.supersededBeliefs.filter(
      (b) => b.claim && b.claim.trim() && resolveBeliefCategory(b) === 'item',
    );

    const subbar = document.createElement('div');
    subbar.className = 'cw-subbar';
    subbar.innerHTML = `
      <span style="font-size:12px;color:var(--cw-text-muted);">点击任意物品查看详情或操作</span>
      <div style="display:flex;gap:5px;">
        ${
          supersededItems.length > 0
            ? `<button type="button" class="cw-btn cw-btn-ghost" data-action="toggle-past-items">${this.showPastItems ? '收起旧物' : `旧物 (${supersededItems.length})`}</button>`
            : ''
        }
        <button type="button" class="cw-btn cw-btn-primary" data-action="new-item">+ 记入物品</button>
      </div>
    `;
    container.appendChild(subbar);

    if (activeItems.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent = '行囊暂无登记物品。剧情中获得或存放的重要器物会自动归入此处，也可点击「+ 记入物品」添加。';
      container.appendChild(empty);
    } else {
      const grid = document.createElement('div');
      grid.className = 'cw-tile-grid';
      for (const b of activeItems.slice().reverse()) {
        grid.appendChild(this._createItemTileEl(b, false));
      }
      container.appendChild(grid);
    }

    if (this.showPastItems && supersededItems.length > 0) {
      const head = document.createElement('div');
      head.className = 'cw-section-head';
      head.innerHTML = `<span>已消耗、损毁或送出的旧物 (${supersededItems.length})</span>`;
      container.appendChild(head);

      const pastGrid = document.createElement('div');
      pastGrid.className = 'cw-tile-grid';
      for (const b of supersededItems.slice().reverse()) {
        pastGrid.appendChild(this._createItemTileEl(b, true));
      }
      container.appendChild(pastGrid);
    }
  }

  _createItemTileEl(b, isHistory) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = `cw-tile ${b.pinned ? 'is-pinned' : ''} ${isHistory ? 'is-history' : ''}`;
    tile.dataset.inspectBelief = b.id;
    if (isHistory) tile.dataset.inspectHistory = '1';

    const parsed = formatItemCompactLabel(b);
    const isPersp = b.holder && b.holder !== 'objective';
    const dotsHtml = [
      b.pinned ? '<span class="cw-dot cw-dot-pin" title="已钉住"></span>' : '',
      isPersp ? `<span class="cw-dot cw-dot-persp" title="仅${escapeHtml(b.holder.slice(4))}知晓"></span>` : '',
    ].join('');

    tile.innerHTML = `
      <div class="cw-tile-top">
        <span class="cw-tile-name">${escapeHtml(parsed.name)}</span>
        ${dotsHtml ? `<span class="cw-tile-dots">${dotsHtml}</span>` : ''}
      </div>
      <span class="cw-tile-sub">${escapeHtml(parsed.sub)}</span>
    `;
    return tile;
  }

  /* ==================== Tab 3：地图（空间嵌套版图：大地点容器包裹子地点与二级建筑） ==================== */
  _renderMapTab(container, atlas) {
    const { currentHero, currentPath, zones, footprints } = atlas;

    const subbar = document.createElement('div');
    subbar.className = 'cw-subbar';
    subbar.innerHTML = `
      <span style="font-size:12px;color:var(--cw-text-muted);">大地点框内展示下属子地点，点任意节点查详情</span>
      <div style="display:flex;gap:5px;">
        <button type="button" class="cw-btn" data-action="set-current-location">更新位置</button>
        <button type="button" class="cw-btn cw-btn-primary" data-action="new-location">+ 记地点</button>
      </div>
    `;
    container.appendChild(subbar);

    // 1. 顶部当前所在地层级路径坐标条
    if (currentHero) {
      const heroBtn = document.createElement('button');
      heroBtn.type = 'button';
      heroBtn.className = 'cw-current-loc';
      heroBtn.dataset.inspectBelief = currentHero.id;
      const fNum = currentHero.validFrom?.floor;
      const floorHtml = typeof fNum === 'number' && fNum >= 0 ? `<span class="cw-mono-stamp">#${fNum}</span>` : '';
      const crumbsHtml = currentPath
        .map((seg, idx) =>
          idx === currentPath.length - 1
            ? `<span class="cw-loc-crumb-leaf">${escapeHtml(seg)}</span>`
            : `<span>${escapeHtml(seg)}</span><span class="cw-loc-crumb-sep">›</span>`,
        )
        .join('');

      heroBtn.innerHTML = `
        <div class="cw-current-loc-main">
          <span class="cw-loc-kicker"><span class="cw-loc-pulse"></span>当前位置</span>
          <div class="cw-loc-crumbs">${crumbsHtml}</div>
        </div>
        <div class="cw-row-right">
          ${floorHtml}
          <span class="cw-chevron">›</span>
        </div>
      `;
      container.appendChild(heroBtn);
    }

    if (zones.length === 0 && !currentHero) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent = '暂无位置与地图数据。提炼剧情后会自动生成大地点与内部子地点嵌套版图，也可点击右上角「+ 记地点」手动创建（例如先建「某某学校」，再在框内点「+ 子地点」加小卖铺或教学楼）。';
      container.appendChild(empty);
      return;
    }

    // 2. 空间嵌套版图（大地点容器包裹二级建筑框与子地点）
    const atlasWrap = document.createElement('div');
    atlasWrap.className = 'cw-atlas';

    for (const zone of zones) {
      const isCollapsed = this.collapsedZones.has(zone.key);
      const zoneEl = document.createElement('section');
      zoneEl.className = [
        'cw-zone',
        zone.containsCurrent ? 'is-active-zone' : '',
        zone.isHistoricalOnly && !zone.containsCurrent ? 'is-visited-only' : '',
        isCollapsed ? 'is-collapsed' : '',
      ]
        .filter(Boolean)
        .join(' ');

      const descCount = countAtlasDescendants(zone);
      const zoneInspectAttr = zone.belief
        ? `data-inspect-belief="${escapeHtml(zone.belief.id)}" ${zone.isHistoricalOnly ? 'data-inspect-history="1"' : ''}`
        : `data-inspect-zone="${escapeHtml(zone.fullPath)}"`;

      const statusBadge = zone.containsCurrent
        ? '<span class="cw-tag cw-tag-loc">当前区域</span>'
        : zone.isHistoricalOnly
          ? '<span class="cw-tag">曾到访</span>'
          : '';

      zoneEl.innerHTML = `
        <div class="cw-zone-head">
          <div class="cw-zone-head-left">
            <button type="button" class="cw-zone-fold" data-toggle-zone="${escapeHtml(zone.key)}" aria-label="折叠或展开区域">
              ${isCollapsed ? '▸' : '▾'}
            </button>
            <button type="button" class="cw-zone-title-btn" ${zoneInspectAttr}>${escapeHtml(zone.name)}</button>
            ${descCount > 0 ? `<span class="cw-zone-count">${descCount} 处</span>` : ''}
            ${statusBadge}
          </div>
          <button type="button" class="cw-zone-add" data-add-subloc="${escapeHtml(zone.fullPath)}">+ 子地点</button>
        </div>
      `;

      if (!isCollapsed) {
        const bodyEl = document.createElement('div');
        bodyEl.className = 'cw-zone-body';

        const subContainers = zone.children.filter((c) => c.children.length > 0);
        const directSpots = zone.children.filter((c) => c.children.length === 0);

        // 先渲染本身还包含三级子地点的二级父建筑框（如「学校」内的「第一教学楼」包裹教室/天台，或「临安城」内的「槐荫小院」包裹书房/西厢）
        for (const sub of subContainers) {
          const subBox = document.createElement('div');
          subBox.className = `cw-subzone ${sub.containsCurrent ? 'is-active-subzone' : ''}`;
          const subInspectAttr = sub.belief
            ? `data-inspect-belief="${escapeHtml(sub.belief.id)}" ${sub.isHistoricalOnly ? 'data-inspect-history="1"' : ''}`
            : `data-inspect-zone="${escapeHtml(sub.fullPath)}"`;
          const innerLeaves = flattenAtlasLeaves(sub, sub.fullPath);

          subBox.innerHTML = `
            <div class="cw-subzone-head">
              <button type="button" class="cw-subzone-title" ${subInspectAttr}>
                ${sub.isCurrentExact ? '<span class="cw-loc-pulse"></span>' : ''}
                <span>${escapeHtml(sub.name)}</span>
                <span class="cw-zone-count">(${innerLeaves.length})</span>
              </button>
              <button type="button" class="cw-zone-add" data-add-subloc="${escapeHtml(sub.fullPath)}">+ 子地点</button>
            </div>
          `;
          const subGrid = document.createElement('div');
          subGrid.className = 'cw-spot-grid';
          for (const leaf of innerLeaves) {
            subGrid.appendChild(this._createSpotNodeEl(leaf));
          }
          subBox.appendChild(subGrid);
          bodyEl.appendChild(subBox);
        }

        // 再渲染该大地点直属的子地点（如「学校」内的「小卖铺」「操场」）
        if (directSpots.length > 0) {
          const grid = document.createElement('div');
          grid.className = 'cw-spot-grid';
          for (const spot of directSpots) {
            grid.appendChild(this._createSpotNodeEl(spot));
          }
          bodyEl.appendChild(grid);
        }

        if (subContainers.length === 0 && directSpots.length === 0) {
          const hint = document.createElement('div');
          hint.style.cssText = 'font-size:11.5px;color:var(--cw-text-muted);padding:2px 4px;';
          hint.textContent = zone.isCurrentExact
            ? '当前正位于此处（点击右上角「+ 子地点」可在内部添加房间或子设施）'
            : '尚无下属子地点（点击右上角「+ 子地点」可添加内部设施）';
          bodyEl.appendChild(hint);
        }

        zoneEl.appendChild(bodyEl);
      }

      atlasWrap.appendChild(zoneEl);
    }

    container.appendChild(atlasWrap);

    // 3. 底部可按需展开的按时间顺序旅途足迹
    if (footprints.length > 0) {
      const head = document.createElement('div');
      head.className = 'cw-section-head';
      head.innerHTML = `
        <span>按时间回看旅途足迹 (${footprints.length} 站)</span>
        <button type="button" class="cw-btn cw-btn-ghost" data-action="toggle-footprints" style="min-height:22px;padding:1px 6px;font-size:11px;">
          ${this.showFootprints ? '收起' : '展开'}
        </button>
      `;
      container.appendChild(head);

      if (this.showFootprints) {
        const routeBox = document.createElement('section');
        routeBox.className = 'cw-list-group';
        for (const stop of footprints) {
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'cw-row';
          row.dataset.inspectBelief = stop.id;
          row.dataset.inspectHistory = '1';
          const stopName = extractLocationHierarchySegments(stop, { isCurrentHero: true }).join(' › ');
          const fNum = stop.validFrom?.floor;
          const floorText = typeof fNum === 'number' && fNum >= 0 ? `#${fNum}` : '';

          row.innerHTML = `
            <div class="cw-row-title-line" style="min-width:0;flex:1;">
              <span class="cw-route-dot"></span>
              <span class="cw-row-title">${escapeHtml(stopName)}</span>
            </div>
            <div class="cw-row-right">
              ${floorText ? `<span class="cw-mono-stamp">${floorText}</span>` : ''}
              <span class="cw-chevron">›</span>
            </div>
          `;
          routeBox.appendChild(row);
        }
        container.appendChild(routeBox);
      }
    }
  }

  _createSpotNodeEl(node) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = [
      'cw-spot-node',
      node.isCurrentExact ? 'is-here' : '',
      node.isHistoricalOnly && !node.isCurrentExact ? 'is-footprint' : '',
    ]
      .filter(Boolean)
      .join(' ');

    if (node.belief) {
      btn.dataset.inspectBelief = node.belief.id;
      if (node.isHistoricalOnly) btn.dataset.inspectHistory = '1';
    } else {
      btn.dataset.inspectZone = node.fullPath;
    }

    const rightHtml = node.isCurrentExact
      ? '<span class="cw-tag cw-tag-loc">在此</span>'
      : node.latestFloor >= 0
        ? `<span class="cw-mono-stamp">#${node.latestFloor}</span>`
        : '';

    btn.innerHTML = `
      <div class="cw-spot-left">
        <span class="cw-spot-mark"></span>
        <span class="cw-spot-name" title="${escapeHtml(node.displayLabel || node.name)}">${escapeHtml(node.displayLabel || node.name)}</span>
      </div>
      ${rightHtml}
    `;
    return btn;
  }

  /* ==================== Tab 4：章节（单行伏笔清单 + 已办结防重提记录 + 单行章节目录） ==================== */
  _renderEpochsTab(container, vm, remainToFreeze) {
    const { openThreads, resolvedThreads = [], activeEpochs } = vm.projection;
    const kindMap = { promise: '约定', mystery: '悬念', threat: '隐患', goal: '目标' };

    const threadHead = document.createElement('div');
    threadHead.className = 'cw-section-head';
    threadHead.innerHTML = `
      <span>未决约定与伏笔 (${openThreads.length})</span>
      <div style="display:flex;gap:5px;">
        ${
          resolvedThreads.length > 0
            ? `<button type="button" class="cw-btn cw-btn-ghost" data-action="toggle-resolved-threads" style="min-height:24px;padding:2px 7px;">${
                this.showResolvedThreads ? '收起已办结' : `已办结 (${resolvedThreads.length})`
              }</button>`
            : ''
        }
        <button type="button" class="cw-btn cw-btn-ghost" data-action="new-thread" style="min-height:24px;padding:2px 7px;">+ 记一条</button>
      </div>
    `;
    container.appendChild(threadHead);

    if (openThreads.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.style.padding = '14px 12px';
      empty.textContent = '当前没有挂起的未决约定或悬念。';
      container.appendChild(empty);
    } else {
      const threadGroup = document.createElement('section');
      threadGroup.className = 'cw-list-group';
      for (const t of openThreads.slice().reverse()) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'cw-row';
        row.dataset.inspectThread = t.id;
        const f = t.createdAt?.floor;
        row.innerHTML = `
          <div class="cw-row-title-line" style="min-width:0;flex:1;">
            <span class="cw-tag">${escapeHtml(kindMap[t.kind] || '伏笔')}</span>
            <span class="cw-row-title">${escapeHtml(t.title)}</span>
          </div>
          <div class="cw-row-right">
            ${typeof f === 'number' && f >= 0 ? `<span class="cw-mono-stamp">#${f}</span>` : ''}
            <span class="cw-chevron">›</span>
          </div>
        `;
        threadGroup.appendChild(row);
      }
      container.appendChild(threadGroup);
    }

    if (this.showResolvedThreads && resolvedThreads.length > 0) {
      const resHead = document.createElement('div');
      resHead.className = 'cw-section-head';
      resHead.innerHTML = `
        <span>已办结事项（近期办结项自动注入防重提 · 共 ${resolvedThreads.length} 条）</span>
      `;
      container.appendChild(resHead);

      const resGroup = document.createElement('section');
      resGroup.className = 'cw-list-group';
      for (const t of resolvedThreads.slice().reverse()) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'cw-row is-history';
        row.dataset.inspectThread = t.id;
        const rf = t.resolvedAt?.floor;
        row.innerHTML = `
          <div class="cw-row-main">
            <div class="cw-row-title-line">
              <span class="cw-tag">已办结</span>
              <span class="cw-row-title">${escapeHtml(t.title)}</span>
            </div>
            ${t.resolvedAt?.outcome ? `<span class="cw-row-sub">${escapeHtml(t.resolvedAt.outcome)}</span>` : ''}
          </div>
          <div class="cw-row-right">
            ${typeof rf === 'number' && rf >= 0 ? `<span class="cw-mono-stamp">#${rf}</span>` : ''}
            <span class="cw-chevron">›</span>
          </div>
        `;
        resGroup.appendChild(row);
      }
      container.appendChild(resGroup);
    }

    const epochCap =
      Number.isFinite(Number(vm.settings?.maxPromptEpochs)) && Number(vm.settings.maxPromptEpochs) > 0
        ? Math.trunc(Number(vm.settings.maxPromptEpochs))
        : 0;
    const omittedEpochCount =
      epochCap > 0 && activeEpochs.length > epochCap ? activeEpochs.length - epochCap : 0;
    const epochModeNote =
      epochCap > 0 ? ` · 主AI常驻近 ${epochCap} 章` : activeEpochs.length > 0 ? ' · 全量完整常驻' : '';

    const epochHead = document.createElement('div');
    epochHead.className = 'cw-section-head';
    epochHead.innerHTML = `
      <span>已冻结章节目录 (${activeEpochs.length}${escapeHtml(epochModeNote)})</span>
      <span style="font-weight:400;">再聊 ${remainToFreeze} 楼归档下一幕</span>
    `;
    container.appendChild(epochHead);

    if (activeEpochs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent = `热区尚未超过上限（${vm.settings.hotWindowMax} 楼），暂不折叠旧楼以保持 API 前缀缓存命中。`;
      container.appendChild(empty);
    } else {
      const epochGroup = document.createElement('section');
      epochGroup.className = 'cw-list-group';
      for (let i = activeEpochs.length - 1; i >= 0; i -= 1) {
        const ep = activeEpochs[i];
        const isOnDemandOnly = i < omittedEpochCount;
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'cw-row';
        row.dataset.inspectEpoch = ep.id;
        row.innerHTML = `
          <div class="cw-row-main">
            <span class="cw-row-title">${escapeHtml(ep.title)}</span>
            ${ep.timeSpan ? `<span class="cw-row-sub">${escapeHtml(ep.timeSpan)}</span>` : ''}
          </div>
          <div class="cw-row-right">
            ${isOnDemandOnly ? '<span class="cw-tag" title="该早期章节不在主 AI 顶层常驻，涉及时由副 API 探针按需原样完整调出">探针按需</span>' : ''}
            <span class="cw-mono-stamp">#${ep.startFloor}–#${ep.endFloor}</span>
            <span class="cw-chevron">›</span>
          </div>
        `;
        epochGroup.appendChild(row);
      }
      container.appendChild(epochGroup);
    }
  }

  /* ==================== Tab 5：探针（双路混合直搜 + 简洁探针记录） ==================== */
  _renderScoutTab(container, vm) {
    const searchPlaceholder = vm.vectorEnabled
      ? `双路混合检索：支持原词或同义词（分词 ${vm.indexedDocs} 楼 · 向量 ${vm.vectorDocs} 楼）…`
      : `搜人名、器物或台词残片（已索引 ${vm.indexedDocs} 楼）…`;
    const searchForm = document.createElement('form');
    searchForm.className = 'cw-search-bar';
    searchForm.dataset.form = 'search';
    searchForm.innerHTML = `
      <input class="cw-input" name="query" value="${escapeHtml(this.manualQuery)}" placeholder="${escapeHtml(searchPlaceholder)}" />
      <button type="submit" class="cw-btn cw-btn-primary" ${this.isManualSearching ? 'disabled' : ''}>${this.isManualSearching ? '检索中…' : '搜索'}</button>
    `;
    container.appendChild(searchForm);

    if (Array.isArray(this.manualHits)) {
      const hitHead = document.createElement('div');
      hitHead.className = 'cw-section-head';
      hitHead.innerHTML = `
        <span>检索结果 (${this.manualHits.length})</span>
        <span>${vm.vectorEnabled ? '分词 + 向量 RRF 双路融合' : '本地 BM25 分词'}</span>
      `;
      container.appendChild(hitHead);

      if (this.manualHits.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'cw-empty';
        empty.style.padding = '16px 12px';
        empty.textContent = '未在当前时间线的原楼中找到匹配内容。';
        container.appendChild(empty);
      } else {
        const hitGroup = document.createElement('section');
        hitGroup.className = 'cw-list-group';
        this.manualHits.forEach((h, idx) => {
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'cw-row';
          row.dataset.inspectHit = String(idx);
          const matchBadge =
            h.matchSource === 'hybrid'
              ? `<span class="cw-tag cw-tag-loc" title="分词与语义向量双路共同命中（余弦相似度 ${h.similarity}）">双路 ${h.similarity}</span>`
              : h.matchSource === 'vector'
                ? `<span class="cw-tag cw-tag-persp" title="纯向量语义召回（余弦相似度 ${h.similarity}）">语义 ${h.similarity}</span>`
                : '';
          row.innerHTML = `
            <div class="cw-row-main">
              <span class="cw-row-title">${escapeHtml(h.speaker)}</span>
              <span class="cw-row-sub">${escapeHtml(h.snippet)}</span>
            </div>
            <div class="cw-row-right">
              ${matchBadge}
              <span class="cw-mono-stamp">#${h.floor}</span>
              <span class="cw-chevron">›</span>
            </div>
          `;
          hitGroup.appendChild(row);
        });
        container.appendChild(hitGroup);
      }
    }

    const traceHead = document.createElement('div');
    traceHead.className = 'cw-section-head';
    traceHead.innerHTML = '<span>最近一轮生成前探针状态</span>';
    container.appendChild(traceHead);

    const lastScout = vm.diagnostics?.lastScout;
    if (!lastScout) {
      const empty = document.createElement('div');
      empty.className = 'cw-empty';
      empty.textContent = '本会话尚未触发生成前探查。发送消息时会自动在此记录是否调阅了早期原楼。';
      container.appendChild(empty);
      return;
    }

    const stepsDesc = (lastScout.steps || [])
      .map((s) => {
        if (s.action === 'search') {
          const modeLabel = s.mode === 'hybrid' ? '双路混合搜' : '搜';
          return `第 ${s.step} 步｜${modeLabel}：${(s.queries || []).join('、')} → 命中 ${(s.hitFloors || []).map((f) => `#${f}`).join(', ') || '无'}`;
        }
        if (s.action === 'read_floors') {
          return `第 ${s.step} 步｜读原楼：${(s.floors || []).map((f) => `#${f}`).join(', ')}`;
        }
        return `第 ${s.step} 步｜汇编回忆简报`;
      })
      .join('\n');

    const floorLinks = (lastScout.citedFloors || [])
      .map((f) => `<button type="button" class="cw-floor-link" data-jump-floor="${f}">#${f}</button>`)
      .join(' ');

    const traceBox = document.createElement('div');
    traceBox.className = 'cw-list-group';
    traceBox.style.padding = '11px 12px';
    traceBox.style.gap = '8px';
    traceBox.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <span style="font-size:13px;font-weight:600;">${lastScout.triggered ? '已调阅旧楼补齐证据' : '零噪音直通（未额外注入）'}</span>
        <span class="cw-mono-stamp">${lastScout.elapsedMs ?? 0} ms${lastScout.fromCache ? ' · 缓存' : ''}</span>
      </div>
      <div style="font-size:12px;color:var(--cw-text-sec);line-height:1.5;">${escapeHtml(lastScout.reason || '')}</div>
      ${floorLinks ? `<div style="display:flex;align-items:center;flex-wrap:wrap;gap:6px;font-size:11.5px;color:var(--cw-text-muted);">引用原楼：${floorLinks}</div>` : ''}
      ${
        stepsDesc || lastScout.briefing
          ? `<details class="cw-details" style="border-radius:6px;">
              <summary style="padding:7px 9px;font-size:11.5px;">查看探查步骤与注入全文 ▾</summary>
              <div class="cw-details-body" style="padding:8px 9px;">
                ${stepsDesc ? `<pre class="cw-pre">${escapeHtml(stepsDesc)}</pre>` : ''}
                ${lastScout.briefing ? `<pre class="cw-pre">${escapeHtml(lastScout.briefing)}</pre>` : ''}
              </div>
            </details>`
          : ''
      }
    `;
    container.appendChild(traceBox);
  }

  /* ==================== Tab 6：设置（分组卡片 + 高级参数折叠） ==================== */
  _renderSettingsTab(container, vm) {
    const base = vm.settings;
    const s = this.settingsDraft
      ? {
          ...base,
          ...this.settingsDraft,
          customApi: { ...base.customApi, ...(this.settingsDraft.customApi || {}) },
          embedding: { ...base.embedding, ...(this.settingsDraft.embedding || {}) },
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
      `<option value="">-- 点选已拉取模型（${
        filterKeyword ? `匹配 ${visibleModels.length} / ${this.fetchedModels.length}` : `共 ${this.fetchedModels.length} 个`
      }） --</option>`,
      ...visibleModels.map(
        (m) => `<option value="${escapeHtml(m)}" ${m === currentModel ? 'selected' : ''}>${escapeHtml(m)}</option>`,
      ),
    ].join('');

    const embCfg = s.embedding || {};
    const embEnabled = Boolean(embCfg.enabled);
    const embUrl = embCfg.url ?? 'https://api.siliconflow.cn/v1';
    const normEmbUrl = normalizeEmbeddingBaseUrl(embUrl);
    if (normEmbUrl && this.fetchedEmbedModelsUrl !== normEmbUrl) {
      const cachedEmb = loadCachedModelsForUrl(normEmbUrl, EMBED_MODEL_CACHE_STORAGE_KEY);
      if (cachedEmb.length > 0) {
        this.fetchedEmbedModels = cachedEmb;
        this.fetchedEmbedModelsUrl = normEmbUrl;
      }
    }
    const embModel = String(embCfg.model ?? 'Qwen/Qwen3-Embedding-8B').trim();
    const embFilterKw = this.embedModelFilterText.trim().toLowerCase();
    const visibleEmbModels = embFilterKw
      ? this.fetchedEmbedModels.filter((m) => m.toLowerCase().includes(embFilterKw))
      : this.fetchedEmbedModels;
    const embPresetOptionsHtml = RECOMMENDED_EMBEDDING_MODELS.map(
      (m) => `<option value="${escapeHtml(m)}"></option>`,
    ).join('');
    const embSelectOptionsHtml = [
      `<option value="">-- 点选已拉取向量模型（${
        embFilterKw
          ? `匹配 ${visibleEmbModels.length} / ${this.fetchedEmbedModels.length}`
          : `共 ${this.fetchedEmbedModels.length} 个`
      }） --</option>`,
      ...visibleEmbModels.map(
        (m) => `<option value="${escapeHtml(m)}" ${m === embModel ? 'selected' : ''}>${escapeHtml(m)}</option>`,
      ),
    ].join('');

    const form = document.createElement('form');
    form.className = 'cw-form';
    form.dataset.form = 'settings';
    form.innerHTML = `
      <section class="cw-list-group">
        <div class="cw-check-row">
          <div class="cw-check-info">
            <span class="cw-check-title">启用织时记忆引擎</span>
            <span class="cw-check-desc">关闭后立即清空注入并无损还原已折叠楼层</span>
          </div>
          <input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''} />
        </div>
        <div class="cw-check-row">
          <div class="cw-check-info">
            <span class="cw-check-title">生成前证据缺口探针</span>
            <span class="cw-check-desc">出现历史线索缺口时自动检索并调阅旧楼原文</span>
          </div>
          <input type="checkbox" name="scoutEnabled" ${s.scoutEnabled ? 'checked' : ''} />
        </div>
        <div class="cw-check-row">
          <div class="cw-check-info">
            <span class="cw-check-title">空闲期自动睡眠整理</span>
            <span class="cw-check-desc">热区满上限后趁阅读间隙静默归档章节与状态</span>
          </div>
          <input type="checkbox" name="sleepConsolidation" ${s.sleepConsolidation ? 'checked' : ''} />
        </div>
        <div class="cw-check-row">
          <div class="cw-check-info">
            <span class="cw-check-title">自动折叠已归档旧楼</span>
            <span class="cw-check-desc">将已归档早期楼层移出主上下文以节省长聊额度</span>
          </div>
          <input type="checkbox" name="hideArchivedFloors" ${s.hideArchivedFloors ? 'checked' : ''} />
        </div>
        <div class="cw-check-row">
          <div class="cw-check-info">
            <span class="cw-check-title">主 AI 常驻章节上限（0 = 全量不限）</span>
            <span class="cw-check-desc">默认 16（仅常驻近 16 章完整简介，更早章节由探针按需原样调出）；填 0 则全量常驻</span>
          </div>
          <input class="cw-input" type="number" min="0" max="500" name="maxPromptEpochs" value="${s.maxPromptEpochs ?? 16}" style="width:72px;text-align:center;flex-shrink:0;" />
        </div>
      </section>

      <section class="cw-list-group" style="padding:11px 12px;gap:9px;">
        <label class="cw-field">
          <span class="cw-label">整理与探针模型渠道</span>
          <select class="cw-select" name="apiMode">
            <option value="follow_main" ${s.apiMode === 'follow_main' ? 'selected' : ''}>跟随当前主对话 API（零配置）</option>
            <option value="custom_openai" ${s.apiMode === 'custom_openai' ? 'selected' : ''}>独立 OpenAI 兼容副 API（推荐配高速 Flash 模型）</option>
          </select>
        </label>

        <div id="cw-custom-api-fields" style="display:${s.apiMode === 'custom_openai' ? 'flex' : 'none'};flex-direction:column;gap:8px;">
          <label class="cw-field">
            <span class="cw-label">副 API 接口地址</span>
            <input class="cw-input" name="customUrl" value="${escapeHtml(currentUrl)}" placeholder="https://api.deepseek.com/v1" />
          </label>
          <label class="cw-field">
            <span class="cw-label">副 API 密钥</span>
            <input class="cw-input" type="password" name="customKey" value="${escapeHtml(s.customApi?.apiKey || '')}" placeholder="sk-..." />
          </label>
          <div class="cw-field">
            <span class="cw-label">副 API 模型名称</span>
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
                      ? `<input class="cw-input" data-role="model-filter" value="${escapeHtml(this.modelFilterText)}" placeholder="输入关键词筛选模型…" />`
                      : ''
                  }
                  <select class="cw-select" data-role="model-select" aria-label="选择已拉取的副 API 模型">
                    ${modelOptionsHtml}
                  </select>
                </div>`
              : ''
          }
        </div>
      </section>

      <section class="cw-list-group">
        <div class="cw-check-row">
          <div class="cw-check-info">
            <span class="cw-check-title">启用原楼语义向量混合检索</span>
            <span class="cw-check-desc">并联本地分词与千问/BGE 向量（RRF 双路融合），补齐纯同义词/意象回忆</span>
          </div>
          <input type="checkbox" name="embeddingEnabled" ${embEnabled ? 'checked' : ''} />
        </div>

        <div id="cw-embedding-fields" style="display:${embEnabled ? 'flex' : 'none'};flex-direction:column;gap:8px;padding:10px 12px 12px;border-top:1px solid var(--cw-border);">
          <label class="cw-field">
            <span class="cw-label">向量 API 接口地址（默认硅基流动，兼容任意 OpenAI /v1/embeddings）</span>
            <input class="cw-input" name="embeddingUrl" value="${escapeHtml(embUrl)}" placeholder="https://api.siliconflow.cn/v1" />
          </label>
          <label class="cw-field">
            <span class="cw-label">向量 API 密钥</span>
            <input class="cw-input" type="password" name="embeddingKey" value="${escapeHtml(embCfg.apiKey || '')}" placeholder="sk-...（硅基流动或对应渠道密钥）" />
          </label>
          <div class="cw-field">
            <span class="cw-label">向量模型名称（内置千问 8B/4B/0.6B 与 BGE 建议，也可拉取列表）</span>
            <div class="cw-model-row">
              <input class="cw-input" name="embeddingModel" list="cw-embed-presets" value="${escapeHtml(embModel)}" placeholder="Qwen/Qwen3-Embedding-8B" />
              <datalist id="cw-embed-presets">${embPresetOptionsHtml}</datalist>
              <button type="button" class="cw-btn" data-action="fetch-embed-models" ${this.isFetchingEmbedModels ? 'disabled' : ''}>
                ${this.isFetchingEmbedModels ? '拉取中…' : '拉取模型'}
              </button>
            </div>
          </div>
          ${
            this.fetchedEmbedModels.length > 0
              ? `<div class="cw-model-picker">
                  ${
                    this.fetchedEmbedModels.length > 8
                      ? `<input class="cw-input" data-role="embed-model-filter" value="${escapeHtml(this.embedModelFilterText)}" placeholder="筛选向量模型（如 Qwen3-Embedding）…" />`
                      : ''
                  }
                  <select class="cw-select" data-role="embed-model-select" aria-label="选择已拉取的向量模型">
                    ${embSelectOptionsHtml}
                  </select>
                </div>`
              : ''
          }
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding-top:2px;">
            <span class="cw-mono-stamp">
              本聊天已缓存 ${vm.vectorDocs}/${vm.indexedDocs} 楼${vm.vectorDim ? ` · ${vm.vectorDim} 维` : ''}
            </span>
            <div style="display:flex;gap:6px;">
              ${
                vm.vectorDocs > 0
                  ? `<button type="button" class="cw-btn cw-btn-ghost" data-action="rebuild-vectors" ${vm.isSyncingVectors ? 'disabled' : ''}>重算</button>`
                  : ''
              }
              <button type="button" class="cw-btn cw-btn-primary" data-action="sync-vectors" ${vm.isSyncingVectors ? 'disabled' : ''}>
                ${vm.isSyncingVectors ? escapeHtml(vm.vectorSyncProgress || '同步中…') : '测试并同步向量'}
              </button>
            </div>
          </div>
          ${
            this.embedStatus
              ? `<div class="cw-model-hint ${this.embedStatus.kind === 'ok' ? 'is-ok' : 'is-err'}">${escapeHtml(this.embedStatus.text)}</div>`
              : vm.vectorError
                ? `<div class="cw-model-hint is-err">${escapeHtml(vm.vectorError)}</div>`
                : ''
          }
        </div>
      </section>

      <details class="cw-details" ${this.advancedSettingsOpen ? 'open' : ''} data-role="advanced-details">
        <summary>
          <span>高级水位与原生工具参数</span>
          <span class="cw-mono-stamp">${s.hotWindowMin}–${s.hotWindowMax} 楼 · ${s.scoutMaxSteps} 步 ▾</span>
        </summary>
        <div class="cw-details-body">
          <div class="cw-form-row">
            <label class="cw-field">
              <span class="cw-label">归档后保留热区下限（楼）</span>
              <input class="cw-input" type="number" min="4" max="200" name="hotWindowMin" value="${s.hotWindowMin}" />
            </label>
            <label class="cw-field">
              <span class="cw-label">触发归档热区上限（楼）</span>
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
          <label class="cw-field">
            <span class="cw-label">向量语义最低余弦相似度门槛（0.15–0.85，默认 0.25）</span>
            <input class="cw-input" type="number" min="0.10" max="0.95" step="0.01" name="embeddingMinSim" value="${embCfg.minSimilarity ?? 0.25}" />
          </label>
          ${
            typeof getHostContext()?.registerFunctionTool === 'function'
              ? `<label style="display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12.5px;padding-top:4px;">
                  <span>同时向主模型开放原生工具调用（仅支持 Tool Use 的渠道开启）</span>
                  <input type="checkbox" name="nativeToolsEnabled" ${s.nativeToolsEnabled ? 'checked' : ''} />
                </label>`
              : ''
          }
          <div style="display:flex;justify-content:flex-start;padding-top:2px;">
            <button type="button" class="cw-btn" data-action="rebuild-index">重建本地全文索引缓存</button>
          </div>
        </div>
      </details>

      <div style="display:flex;justify-content:flex-end;">
        <button type="submit" class="cw-btn cw-btn-primary" style="min-width:108px;">保存设置</button>
      </div>
    `;
    container.appendChild(form);
  }

  /* ==================== 二级滑出层（详情检视 & 新建/编辑表单） ==================== */
  _buildSheetOverlay(vm) {
    const st = this.sheetState;
    if (!st) return null;

    const mask = document.createElement('div');
    mask.className = 'cw-sheet-mask';
    mask.dataset.role = 'sheet-mask';

    const sheet = document.createElement('div');
    sheet.className = 'cw-sheet';
    sheet.setAttribute('role', 'dialog');
    mask.appendChild(sheet);

    if (st.mode === 'inspect-belief') {
      const pool = st.isHistory ? vm.projection.supersededBeliefs : vm.projection.activeBeliefs;
      const b = pool.find((x) => x.id === st.id) || vm.projection.activeBeliefs.find((x) => x.id === st.id);
      if (!b) {
        this.sheetState = null;
        return null;
      }
      const cat = resolveBeliefCategory(b);
      const isPersp = b.holder && b.holder !== 'objective';
      const catLabel = cat === 'item' ? '行囊器物' : cat === 'location' ? '位置据点' : '状态与认知';
      const catClass = cat === 'location' ? 'cw-tag-loc' : '';

      let displayTitle = `${b.subject}${b.topic ? ` · ${b.topic}` : ''}`;
      let subBadge = '';
      let locFullPath = '';
      const isHeroLoc = cat === 'location' && isCurrentLocationBelief(b);
      if (cat === 'item') {
        const parsed = formatItemCompactLabel(b);
        displayTitle = parsed.name;
        subBadge = parsed.sub ? `<span class="cw-tag">${escapeHtml(parsed.sub)}</span>` : '';
      } else if (cat === 'location') {
        const segs = extractLocationHierarchySegments(b, { isCurrentHero: isHeroLoc });
        locFullPath = segs.join(' › ');
        displayTitle = segs[segs.length - 1] || extractCleanPlaceName(b);
        const parentTrail = segs.length > 1 ? segs.slice(0, -1).join(' › ') : '顶层大地点';
        subBadge = `<span class="cw-tag">${escapeHtml(parentTrail)}</span>`;
      }

      const fNum = b.validFrom?.floor;
      const hasFloor = typeof fNum === 'number' && fNum >= 0;
      const floorBtn = hasFloor
        ? `<button type="button" class="cw-floor-link" data-jump-floor="${fNum}">跳转第 #${fNum} 楼原文 ↗</button>`
        : '<span>手动登记</span>';
      const rawTime = String(b.validFrom?.storyTime || '').trim();
      const timeSpan = rawTime && (hasFloor || rawTime !== '手动设定') ? `<span>${escapeHtml(rawTime)}</span>` : '';

      const locationQuickBar =
        cat === 'location' && locFullPath
          ? `<div style="display:flex;flex-wrap:wrap;gap:6px;padding-top:2px;">
              ${
                !isHeroLoc
                  ? `<button type="button" class="cw-btn" data-move-here="${escapeHtml(locFullPath)}">设为当前位置</button>`
                  : ''
              }
              <button type="button" class="cw-btn" data-add-subloc="${escapeHtml(locFullPath)}">+ 在此地点内添加子地点</button>
            </div>`
          : '';

      const veracity = normalizeBeliefVeracity(b.veracity);
      const veracityFullMap = { rumor: '传闻未证实', lie: '受谎言误导', dream: '梦境 / 幻觉余波' };
      const veracityBadge =
        veracity !== 'fact' && veracityFullMap[veracity]
          ? `<span class="cw-tag cw-tag-pin">${veracityFullMap[veracity]}</span>`
          : '';

      sheet.innerHTML = `
        <div class="cw-sheet-head">
          <div class="cw-sheet-titles">
            <div class="cw-sheet-badges">
              <span class="cw-tag ${catClass}">${catLabel}</span>
              ${subBadge}
              ${veracityBadge}
              ${isPersp ? `<span class="cw-tag cw-tag-persp">仅「${escapeHtml(b.holder.slice(4))}」视角</span>` : ''}
              ${b.pinned ? '<span class="cw-tag cw-tag-pin">已钉住</span>' : ''}
              ${st.isHistory ? '<span class="cw-tag">历史记录</span>' : ''}
            </div>
            <h3 class="cw-sheet-title">${escapeHtml(displayTitle)}</h3>
          </div>
          <button type="button" class="cw-btn cw-btn-ghost" data-action="close-sheet" aria-label="关闭详情">✕</button>
        </div>
        <div class="cw-sheet-body">
          <p class="cw-sheet-prose">${escapeHtml(b.claim)}</p>
          ${locationQuickBar}
          <div class="cw-sheet-meta">
            ${floorBtn}
            ${timeSpan}
          </div>
        </div>
        ${
          st.isHistory
            ? ''
            : `<div class="cw-sheet-foot">
                <button type="button" class="cw-btn cw-btn-danger" data-revoke-id="${escapeHtml(b.id)}">
                  ${cat === 'item' ? '消耗 / 移除' : '作废移除'}
                </button>
                <div style="display:flex;gap:6px;">
                  <button type="button" class="cw-btn" data-pin-id="${escapeHtml(b.id)}">${b.pinned ? '取消钉住' : '钉住保护'}</button>
                  <button type="button" class="cw-btn cw-btn-primary" data-edit-id="${escapeHtml(b.id)}">编辑</button>
                </div>
              </div>`
        }
      `;
      return mask;
    }

    if (st.mode === 'inspect-zone') {
      const rawLocs = vm.projection.activeBeliefs.filter((b) => resolveBeliefCategory(b) === 'location');
      const atlas = buildSpatialAtlasTree(rawLocs, vm.projection.supersededBeliefs);
      const node = findAtlasNodeByPath(atlas.zones, st.fullPath);
      const zoneTitle = node ? node.name : st.fullPath.split('›').pop().trim();
      const parentTrail = st.fullPath.includes('›')
        ? st.fullPath.split('›').slice(0, -1).map((s) => s.trim()).join(' › ')
        : '顶层大地点';
      const childPills = node
        ? node.children
            .map((c) => {
              const attr = c.belief
                ? `data-inspect-belief="${escapeHtml(c.belief.id)}" ${c.isHistoricalOnly ? 'data-inspect-history="1"' : ''}`
                : `data-inspect-zone="${escapeHtml(c.fullPath)}"`;
              return `<button type="button" class="cw-pill" ${attr}>${escapeHtml(c.name)}</button>`;
            })
            .join('')
        : '';

      sheet.innerHTML = `
        <div class="cw-sheet-head">
          <div class="cw-sheet-titles">
            <div class="cw-sheet-badges">
              <span class="cw-tag cw-tag-loc">区域容器</span>
              <span class="cw-tag">${escapeHtml(parentTrail)}</span>
            </div>
            <h3 class="cw-sheet-title">${escapeHtml(zoneTitle)}</h3>
          </div>
          <button type="button" class="cw-btn cw-btn-ghost" data-action="close-sheet">✕</button>
        </div>
        <div class="cw-sheet-body">
          <p class="cw-sheet-prose" style="color:var(--cw-text-sec);">该区域由下属子地点自动汇聚生成，目前包含 ${node ? node.children.length : 0} 处直属子区域/据点。</p>
          ${childPills ? `<div style="display:flex;flex-wrap:wrap;gap:6px;">${childPills}</div>` : ''}
          <div style="display:flex;flex-wrap:wrap;gap:6px;padding-top:4px;">
            <button type="button" class="cw-btn" data-move-here="${escapeHtml(st.fullPath)}">设为当前位置</button>
            <button type="button" class="cw-btn" data-describe-zone="${escapeHtml(st.fullPath)}">补充区域说明</button>
            <button type="button" class="cw-btn cw-btn-primary" data-add-subloc="${escapeHtml(st.fullPath)}">+ 添加子地点</button>
          </div>
        </div>
      `;
      return mask;
    }

    if (st.mode === 'edit-belief') {
      const eb = st.draft;
      const cat = eb.category || 'fact';
      const isSettingCurrentCoord = cat === 'location' && eb.subject === '当前所在地';
      const perspName = eb.holder && eb.holder.startsWith('npc:') ? eb.holder.slice(4) : '';
      const rawLocs = vm.projection.activeBeliefs.filter((b) => resolveBeliefCategory(b) === 'location');
      const atlas = cat === 'location' ? buildSpatialAtlasTree(rawLocs, vm.projection.supersededBeliefs) : null;
      const parentOptionsHtml = atlas
        ? atlas.allFolderPaths.map((p) => `<option value="${escapeHtml(p)}"></option>`).join('')
        : '';
      const displayTopic =
        cat === 'location' && !isSettingCurrentCoord && eb.topic === '顶层区域' ? '' : eb.topic || '';

      const copyByCat = {
        fact: {
          title: eb.id ? '编辑状态或认知' : '新增状态或认知',
          subjectLabel: '主体（人物 / 势力 / 事件）',
          subjectPlaceholder: '例如：沈知遥 / 漕帮内鬼',
          topicLabel: '状态维度',
          topicPlaceholder: '例如：右腕伤势 / 对主角认知',
          topicRequired: true,
          claimLabel: '详细状态或主观认知描述',
          claimPlaceholder: '简明写出当前成立的事实；旧状态会被自动接替归档',
        },
        item: {
          title: eb.id ? '编辑行囊物品' : '记入行囊物品',
          subjectLabel: '物品名称',
          subjectPlaceholder: '例如：寒铁短笛剑·听雪 / 银怀表',
          topicLabel: '持有者或存放处',
          topicPlaceholder: '例如：墨恒随身 / 西厢木柜底层',
          topicRequired: true,
          claimLabel: '数量、特征与当前状态',
          claimPlaceholder: '例如：九寸厚壁寒铁横笛外鞘，剑脊错银「听雪」二字',
        },
        location: isSettingCurrentCoord
          ? {
              title: '更新当前所在地',
              subjectLabel: '坐标标识（保持默认即可）',
              subjectPlaceholder: '当前所在地',
              topicLabel: '坐标类型',
              topicPlaceholder: '位置坐标',
              topicRequired: true,
              claimLabel: '当前完整位置层级路径（用 › 分隔大小地点，括号内写简况）',
              claimPlaceholder: '例如：星海中学 › 第一教学楼 › 天台（晚风清凉）',
            }
          : {
              title: eb.id ? '编辑地点详情' : displayTopic ? `在「${displayTopic}」下添加子地点` : '记录大地点或子地点',
              subjectLabel: '地点自身名称',
              subjectPlaceholder: '例如：星海中学 / 校内小卖铺 / 第一教学楼',
              topicLabel: '上级父地点（留空即为顶层大地点；多级用 › 分隔）',
              topicPlaceholder: '留空 = 顶层大地点；或选/填如：星海中学',
              topicRequired: false,
              claimLabel: '该地点的环境布局、功能或现况',
              claimPlaceholder: '例如：位于教学楼西侧一楼角落，售卖冰镇汽水、面包与文具',
            },
      };
      const labels = copyByCat[cat] || copyByCat.fact;
      const curVeracity = normalizeBeliefVeracity(eb.veracity);

      sheet.innerHTML = `
        <div class="cw-sheet-head">
          <h3 class="cw-sheet-title">${escapeHtml(labels.title)}</h3>
          <button type="button" class="cw-btn cw-btn-ghost" data-action="close-sheet" aria-label="关闭表单">✕</button>
        </div>
        <form class="cw-sheet-body cw-form" data-form="belief">
          <div class="${cat === 'fact' ? 'cw-form-row' : ''}">
            <label class="cw-field">
              <span class="cw-label">归属分类</span>
              <select class="cw-select" name="category" data-role="belief-category">
                <option value="fact" ${cat === 'fact' ? 'selected' : ''}>状态与认知</option>
                <option value="item" ${cat === 'item' ? 'selected' : ''}>行囊物品</option>
                <option value="location" ${cat === 'location' ? 'selected' : ''}>位置与地图</option>
              </select>
            </label>
            ${
              cat === 'fact'
                ? `<label class="cw-field">
                    <span class="cw-label">真实性属性（防梦境/传言作真）</span>
                    <select class="cw-select" name="veracity">
                      <option value="fact" ${curVeracity === 'fact' ? 'selected' : ''}>确凿事实</option>
                      <option value="rumor" ${curVeracity === 'rumor' ? 'selected' : ''}>未证实传闻</option>
                      <option value="lie" ${curVeracity === 'lie' ? 'selected' : ''}>受谎言误导</option>
                      <option value="dream" ${curVeracity === 'dream' ? 'selected' : ''}>梦境 / 幻觉余波</option>
                    </select>
                  </label>`
                : ''
            }
          </div>
          <div class="cw-form-row">
            <label class="cw-field">
              <span class="cw-label">${escapeHtml(labels.subjectLabel)}</span>
              <input class="cw-input" name="subject" required value="${escapeHtml(eb.subject || '')}" placeholder="${escapeHtml(labels.subjectPlaceholder)}" />
            </label>
            <label class="cw-field">
              <span class="cw-label">${escapeHtml(labels.topicLabel)}</span>
              <input class="cw-input" name="topic" ${labels.topicRequired ? 'required' : ''} ${cat === 'location' && !isSettingCurrentCoord ? 'list="cw-parent-paths"' : ''} value="${escapeHtml(displayTopic)}" placeholder="${escapeHtml(labels.topicPlaceholder)}" />
              ${parentOptionsHtml ? `<datalist id="cw-parent-paths">${parentOptionsHtml}</datalist>` : ''}
            </label>
          </div>
          <label class="cw-field">
            <span class="cw-label">${escapeHtml(labels.claimLabel)}</span>
            <textarea class="cw-textarea" name="claim" required placeholder="${escapeHtml(labels.claimPlaceholder)}">${escapeHtml(eb.claim || '')}</textarea>
          </label>
          <div class="cw-form-row">
            <label class="cw-field">
              <span class="cw-label">私有认知视角（留空为公开客观）</span>
              <input class="cw-input" name="holderNpc" value="${escapeHtml(perspName)}" placeholder="留空 = 公开；或填角色名" />
            </label>
            <label class="cw-field" style="justify-content:flex-end;">
              <span style="display:flex;align-items:center;gap:6px;font-size:12px;padding-bottom:6px;">
                <input type="checkbox" name="pinned" ${eb.pinned ? 'checked' : ''} />
                钉住（防自动覆盖）
              </span>
            </label>
          </div>
          <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:4px;">
            <button type="button" class="cw-btn" data-action="close-sheet">取消</button>
            <button type="submit" class="cw-btn cw-btn-primary">保存</button>
          </div>
        </form>
      `;
      return mask;
    }

    if (st.mode === 'inspect-thread') {
      const t =
        vm.projection.openThreads.find((x) => x.id === st.id) ||
        (vm.projection.resolvedThreads || []).find((x) => x.id === st.id);
      if (!t) {
        this.sheetState = null;
        return null;
      }
      const isResolved = Boolean(t.resolvedAt);
      const kindMap = { promise: '约定 / 承诺', mystery: '悬念 / 谜团', threat: '隐患 / 危机', goal: '阶段目标' };
      const f = t.createdAt?.floor;
      const rf = t.resolvedAt?.floor;
      sheet.innerHTML = `
        <div class="cw-sheet-head">
          <div class="cw-sheet-titles">
            <div class="cw-sheet-badges">
              <span class="cw-tag">${escapeHtml(kindMap[t.kind] || '伏笔')}</span>
              ${isResolved ? '<span class="cw-tag cw-tag-loc">已办结 · 防重提生效</span>' : ''}
            </div>
            <h3 class="cw-sheet-title">${escapeHtml(t.title)}</h3>
          </div>
          <button type="button" class="cw-btn cw-btn-ghost" data-action="close-sheet">✕</button>
        </div>
        <div class="cw-sheet-body">
          <p class="cw-sheet-prose">${escapeHtml(t.detail || '暂无额外备注说明。')}</p>
          ${
            isResolved && t.resolvedAt?.outcome
              ? `<p class="cw-sheet-prose" style="color:var(--cw-ok);border-top:1px solid var(--cw-border);padding-top:8px;">办结结果：${escapeHtml(t.resolvedAt.outcome)}</p>`
              : ''
          }
          <div class="cw-sheet-meta">
            ${typeof f === 'number' && f >= 0 ? `<button type="button" class="cw-floor-link" data-jump-floor="${f}">立约第 #${f} 楼 ↗</button>` : '<span>手动添加</span>'}
            ${isResolved && typeof rf === 'number' && rf >= 0 ? `<button type="button" class="cw-floor-link" data-jump-floor="${rf}">办结第 #${rf} 楼 ↗</button>` : ''}
            ${t.createdAt?.storyTime ? `<span>${escapeHtml(t.createdAt.storyTime)}</span>` : ''}
          </div>
        </div>
        <div class="cw-sheet-foot" style="justify-content:flex-end;">
          ${
            isResolved
              ? `<button type="button" class="cw-btn" data-reopen-thread="${escapeHtml(t.id)}">重新开启为未决</button>`
              : `<button type="button" class="cw-btn cw-btn-primary" data-resolve-thread="${escapeHtml(t.id)}">标记已办结</button>`
          }
        </div>
      `;
      return mask;
    }

    if (st.mode === 'new-thread') {
      sheet.innerHTML = `
        <div class="cw-sheet-head">
          <h3 class="cw-sheet-title">新增约定或伏笔</h3>
          <button type="button" class="cw-btn cw-btn-ghost" data-action="close-sheet">✕</button>
        </div>
        <form class="cw-sheet-body cw-form" data-form="thread">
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
              <input class="cw-input" name="title" required placeholder="例如：除夕子时栖霞山开暗匣" />
            </label>
          </div>
          <label class="cw-field">
            <span class="cw-label">触发条件或备注（可选）</span>
            <textarea class="cw-textarea" name="detail" placeholder="例如：需带齐铜鹤钥匙与盐引账牌"></textarea>
          </label>
          <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:4px;">
            <button type="button" class="cw-btn" data-action="close-sheet">取消</button>
            <button type="submit" class="cw-btn cw-btn-primary">保存伏笔</button>
          </div>
        </form>
      `;
      return mask;
    }

    if (st.mode === 'inspect-epoch') {
      const ep = vm.projection.activeEpochs.find((x) => x.id === st.id);
      if (!ep) {
        this.sheetState = null;
        return null;
      }
      const entitiesHtml = (ep.keyEntities || [])
        .slice(0, 10)
        .map((ent) => `<span class="cw-tag">${escapeHtml(ent)}</span>`)
        .join('');
      sheet.innerHTML = `
        <div class="cw-sheet-head">
          <div class="cw-sheet-titles">
            <div class="cw-sheet-badges">
              <span class="cw-tag">章节脉络</span>
              <span class="cw-mono-stamp">#${ep.startFloor}–#${ep.endFloor}</span>
            </div>
            <h3 class="cw-sheet-title">《${escapeHtml(ep.title)}》</h3>
          </div>
          <button type="button" class="cw-btn cw-btn-ghost" data-action="close-sheet">✕</button>
        </div>
        <div class="cw-sheet-body">
          ${ep.timeSpan ? `<div style="font-size:12px;color:var(--cw-accent);">${escapeHtml(ep.timeSpan)}</div>` : ''}
          <p class="cw-sheet-prose">${escapeHtml(ep.summary)}</p>
          ${entitiesHtml ? `<div style="display:flex;flex-wrap:wrap;gap:5px;">${entitiesHtml}</div>` : ''}
          <div class="cw-sheet-meta">
            <button type="button" class="cw-floor-link" data-jump-floor="${ep.startFloor}">跳至本章起始 #${ep.startFloor} 楼 ↗</button>
          </div>
        </div>
      `;
      return mask;
    }

    if (st.mode === 'inspect-hit') {
      const modeLabel =
        st.matchSource === 'hybrid'
          ? `双路混合命中 · 语义 ${st.similarity} · 综合 ${st.score}`
          : st.matchSource === 'vector'
            ? `向量语义命中 · 相似度 ${st.similarity}`
            : `分词匹配度 ${st.score}`;
      sheet.innerHTML = `
        <div class="cw-sheet-head">
          <div class="cw-sheet-titles">
            <div class="cw-sheet-badges">
              <span class="cw-tag">原楼检索片段</span>
              <span class="cw-mono-stamp">${escapeHtml(modeLabel)}</span>
            </div>
            <h3 class="cw-sheet-title">${escapeHtml(st.speaker)} · 第 #${st.floor} 楼</h3>
          </div>
          <button type="button" class="cw-btn cw-btn-ghost" data-action="close-sheet">✕</button>
        </div>
        <div class="cw-sheet-body">
          <p class="cw-sheet-prose">${escapeHtml(st.snippet)}</p>
          <div class="cw-sheet-meta">
            <button type="button" class="cw-floor-link" data-jump-floor="${st.floor}">跳转第 #${st.floor} 楼原文 ↗</button>
          </div>
        </div>
      `;
      return mask;
    }

    return null;
  }

  /* ==================== 委托事件总线 ==================== */
  _bindDelegatedEvents() {
    if (!this.drawerEl || this._delegatedBound) return;
    this._delegatedBound = true;

    this.drawerEl.addEventListener('click', async (e) => {
      // 点击浮层半透明遮罩空白处关闭详情浮层
      if (e.target && e.target.dataset?.role === 'sheet-mask') {
        this.sheetState = null;
        this.render();
        return;
      }

      const target = e.target.closest('button');
      if (!target) return;

      if (target.dataset.tab) {
        this.activeTab = target.dataset.tab;
        this.sheetState = null;
        this.render();
        return;
      }
      if (target.dataset.holder) {
        this.holderFilter = target.dataset.holder;
        this.render();
        return;
      }
      if (target.dataset.toggleZone) {
        const zk = target.dataset.toggleZone;
        if (this.collapsedZones.has(zk)) this.collapsedZones.delete(zk);
        else this.collapsedZones.add(zk);
        this.render();
        return;
      }
      if (target.dataset.inspectZone) {
        this.sheetState = { mode: 'inspect-zone', fullPath: target.dataset.inspectZone };
        this.render();
        return;
      }
      if (target.dataset.addSubloc !== undefined) {
        const parentPath = String(target.dataset.addSubloc || '').trim();
        this.sheetState = {
          mode: 'edit-belief',
          draft: {
            category: 'location',
            subject: '',
            topic: parentPath,
            claim: '',
            holder: 'objective',
            pinned: true,
          },
        };
        this.render();
        return;
      }
      if (target.dataset.describeZone) {
        const fullPath = String(target.dataset.describeZone || '').trim();
        const segs = fullPath.split('›').map((s) => s.trim()).filter(Boolean);
        const leaf = segs[segs.length - 1] || fullPath;
        const parentPath = segs.length > 1 ? segs.slice(0, -1).join(' › ') : '';
        this.sheetState = {
          mode: 'edit-belief',
          draft: {
            category: 'location',
            subject: leaf,
            topic: parentPath,
            claim: '',
            holder: 'objective',
            pinned: true,
          },
        };
        this.render();
        return;
      }
      if (target.dataset.moveHere) {
        const fullPath = String(target.dataset.moveHere || '').trim();
        if (fullPath) {
          this.engine.upsertManualBelief({
            id: null,
            category: 'location',
            subject: '当前所在地',
            topic: '位置坐标',
            claim: fullPath,
            holder: 'objective',
            pinned: false,
          });
          this.sheetState = null;
          this.actionFeedback = `当前所在地已移动至：${fullPath}`;
          this.render();
        }
        return;
      }
      if (target.dataset.inspectBelief) {
        this.sheetState = {
          mode: 'inspect-belief',
          id: target.dataset.inspectBelief,
          isHistory: target.dataset.inspectHistory === '1',
        };
        this.render();
        return;
      }
      if (target.dataset.inspectThread) {
        this.sheetState = { mode: 'inspect-thread', id: target.dataset.inspectThread };
        this.render();
        return;
      }
      if (target.dataset.inspectEpoch) {
        this.sheetState = { mode: 'inspect-epoch', id: target.dataset.inspectEpoch };
        this.render();
        return;
      }
      if (target.dataset.inspectHit !== undefined) {
        const idx = Number(target.dataset.inspectHit);
        const h = Array.isArray(this.manualHits) ? this.manualHits[idx] : null;
        if (h) {
          this.sheetState = {
            mode: 'inspect-hit',
            floor: h.floor,
            speaker: h.speaker,
            score: h.score,
            matchSource: h.matchSource || 'bm25',
            similarity: h.similarity ?? null,
            snippet: h.snippet,
          };
          this.render();
        }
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
        this.sheetState = null;
        this.engine.revokeBeliefManually(target.dataset.revokeId);
        return;
      }
      if (target.dataset.editId) {
        const vm = this.engine.getViewModel();
        const found = vm.projection.activeBeliefs.find((b) => b.id === target.dataset.editId);
        if (found) {
          this.sheetState = {
            mode: 'edit-belief',
            draft: { ...found, category: resolveBeliefCategory(found) },
          };
          this.render();
        }
        return;
      }
      if (target.dataset.resolveThread) {
        this.sheetState = null;
        this.engine.resolveThreadManually(target.dataset.resolveThread);
        return;
      }
      if (target.dataset.reopenThread) {
        this.sheetState = null;
        this.engine.reopenThreadManually(target.dataset.reopenThread);
        return;
      }

      const action = target.dataset.action;
      if (!action) return;

      if (action === 'close') {
        this.close();
      } else if (action === 'close-sheet') {
        this.sheetState = null;
        this.render();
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
          this.actionFeedback = `提炼完成：新增 ${res.addedBeliefs} 条，更新替换 ${res.supersededBeliefs} 条${res.addedEpoch ? `，归档《${res.addedEpoch.title}》` : ''}。`;
        } else if (!res.error) {
          this.actionFeedback = res.reason || '当前无需整理';
        }
        this.render();
      } else if (action === 'new-belief') {
        this.sheetState = {
          mode: 'edit-belief',
          draft: { category: 'fact', subject: '', topic: '', claim: '', holder: 'objective', pinned: true },
        };
        this.render();
      } else if (action === 'new-item') {
        this.sheetState = {
          mode: 'edit-belief',
          draft: { category: 'item', subject: '', topic: '', claim: '', holder: 'objective', pinned: true },
        };
        this.render();
      } else if (action === 'new-location') {
        this.sheetState = {
          mode: 'edit-belief',
          draft: { category: 'location', subject: '', topic: '', claim: '', holder: 'objective', pinned: true },
        };
        this.render();
      } else if (action === 'set-current-location') {
        this.sheetState = {
          mode: 'edit-belief',
          draft: {
            category: 'location',
            subject: '当前所在地',
            topic: '位置坐标',
            claim: '',
            holder: 'objective',
            pinned: false,
          },
        };
        this.render();
      } else if (action === 'new-thread') {
        this.sheetState = { mode: 'new-thread' };
        this.render();
      } else if (action === 'toggle-superseded') {
        this.showSuperseded = !this.showSuperseded;
        this.render();
      } else if (action === 'toggle-past-items') {
        this.showPastItems = !this.showPastItems;
        this.render();
      } else if (action === 'toggle-footprints') {
        this.showFootprints = !this.showFootprints;
        this.render();
      } else if (action === 'toggle-resolved-threads') {
        this.showResolvedThreads = !this.showResolvedThreads;
        this.render();
      } else if (action === 'rebuild-index') {
        await this.engine.cleanAllCacheData();
        this.actionFeedback = '本地全文索引已根据当前聊天原楼完整重建（已缓存的语义向量不受影响）。';
        this.render();
      } else if (action === 'fetch-models') {
        await this._handleFetchModelsClick();
      } else if (action === 'fetch-embed-models') {
        await this._handleFetchEmbedModelsClick();
      } else if (action === 'sync-vectors') {
        await this._handleSyncVectorsClick(false);
      } else if (action === 'rebuild-vectors') {
        await this._handleSyncVectorsClick(true);
      }
    });

    this.drawerEl.addEventListener(
      'toggle',
      (e) => {
        if (e.target && e.target.dataset?.role === 'advanced-details') {
          this.advancedSettingsOpen = e.target.open;
        }
      },
      true,
    );

    this.drawerEl.addEventListener('input', (e) => {
      const el = e.target;
      if (el && el.dataset?.role === 'model-filter') {
        this.modelFilterText = el.value;
        this._refreshModelSelectOptionsOnly();
      } else if (el && el.dataset?.role === 'embed-model-filter') {
        this.embedModelFilterText = el.value;
        this._refreshEmbedModelSelectOptionsOnly();
      }
    });

    this.drawerEl.addEventListener('change', (e) => {
      const el = e.target;
      if (el && el.name === 'apiMode') {
        const customBox = this.drawerEl.querySelector('#cw-custom-api-fields');
        if (customBox) {
          customBox.style.display = el.value === 'custom_openai' ? 'flex' : 'none';
        }
      } else if (el && el.name === 'embeddingEnabled') {
        const embBox = this.drawerEl.querySelector('#cw-embedding-fields');
        if (embBox) {
          embBox.style.display = el.checked ? 'flex' : 'none';
        }
      } else if (el && el.dataset?.role === 'belief-category') {
        const form = el.closest('form[data-form="belief"]');
        if (form && this.sheetState?.mode === 'edit-belief') {
          const fd = new FormData(form);
          const holderNpc = String(fd.get('holderNpc') || '').trim();
          this.sheetState = {
            mode: 'edit-belief',
            draft: {
              ...this.sheetState.draft,
              category: String(el.value || 'fact'),
              veracity: String(fd.get('veracity') || this.sheetState.draft?.veracity || 'fact'),
              subject: String(fd.get('subject') || ''),
              topic: String(fd.get('topic') || ''),
              claim: String(fd.get('claim') || ''),
              holder: holderNpc ? `npc:${holderNpc}` : 'objective',
              pinned: fd.get('pinned') === 'on',
            },
          };
          this.render();
        }
      } else if (el && el.dataset?.role === 'model-select') {
        const chosen = String(el.value || '').trim();
        if (chosen) {
          const modelInput = this.drawerEl.querySelector('input[name="customModel"]');
          if (modelInput) modelInput.value = chosen;
          const patch = this._captureSettingsFormDraft();
          if (patch) {
            this.onUpdateSettings(patch);
            this.settingsDraft = null;
          }
          this.modelFetchStatus = { kind: 'ok', text: `已选定并保存模型：${chosen}` };
          const hintEl = this.drawerEl.querySelector('.cw-model-hint');
          if (hintEl) {
            hintEl.className = 'cw-model-hint is-ok';
            hintEl.textContent = this.modelFetchStatus.text;
          }
        }
      } else if (el && el.dataset?.role === 'embed-model-select') {
        const chosen = String(el.value || '').trim();
        if (chosen) {
          const embInput = this.drawerEl.querySelector('input[name="embeddingModel"]');
          if (embInput) embInput.value = chosen;
          const patch = this._captureSettingsFormDraft();
          if (patch) {
            this.onUpdateSettings(patch);
            this.settingsDraft = null;
          }
          this.embedStatus = { kind: 'ok', text: `已选定并保存向量模型：${chosen}` };
          this.render();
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
        const draftId = this.sheetState?.mode === 'edit-belief' ? this.sheetState.draft?.id || null : null;
        const chosenCategory = String(fd.get('category') || 'fact');
        const chosenVeracity = chosenCategory === 'fact' ? String(fd.get('veracity') || 'fact') : 'fact';
        const rawSubject = String(fd.get('subject') || '').trim();
        let rawTopic = String(fd.get('topic') || '').trim();
        if (chosenCategory === 'location' && !rawTopic) {
          rawTopic = rawSubject === '当前所在地' ? '位置坐标' : '顶层区域';
        }
        this.engine.upsertManualBelief({
          id: draftId,
          category: chosenCategory,
          veracity: chosenVeracity,
          subject: rawSubject,
          topic: rawTopic,
          claim: String(fd.get('claim') || ''),
          holder: holderNpc ? `npc:${holderNpc}` : 'objective',
          pinned: fd.get('pinned') === 'on',
        });
        this.sheetState = null;
        if (chosenCategory === 'item') this.activeTab = 'items';
        else if (chosenCategory === 'location') this.activeTab = 'map';
        else this.activeTab = 'beliefs';
        this.render();
      } else if (kind === 'thread') {
        this.engine.addManualThread({
          kind: String(fd.get('kind') || 'promise'),
          title: String(fd.get('title') || ''),
          detail: String(fd.get('detail') || ''),
        });
        this.sheetState = null;
        this.render();
      } else if (kind === 'search') {
        this.manualQuery = String(fd.get('query') || '').trim();
        if (!this.manualQuery) {
          this.manualHits = [];
          this.render();
          return;
        }
        this.isManualSearching = true;
        this.render();
        try {
          this.manualHits = await this.engine.searchArchiveHybridManually(this.manualQuery);
        } finally {
          this.isManualSearching = false;
          this.render();
        }
      } else if (kind === 'settings') {
        const patch = readSettingsPatchFromForm(fd);
        this.settingsDraft = null;
        this.modelFetchStatus = null;
        this.onUpdateSettings(patch);
        if (patch.embedding?.enabled) {
          this.engine.scheduleIdleVectorSync(300);
        }
        this.actionFeedback = '设置已保存生效。';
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
      `<option value="">-- 点选已拉取模型（${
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
      const { models, resolvedUrl } = await fetchSidecarModels({ url: rawUrl, apiKey: rawKey });
      this.fetchedModels = models;
      this.fetchedModelsUrl = normalizeOpenAiBaseUrl(resolvedUrl || rawUrl);
      this.modelFilterText = '';
      if (this.settingsDraft?.customApi && resolvedUrl) {
        this.settingsDraft.customApi.url = resolvedUrl;
      }
      saveCachedModelsForUrl(resolvedUrl || rawUrl, models);

      const currentModel = String(this.settingsDraft?.customApi?.model || '').trim();
      if (!currentModel && models.length === 1 && this.settingsDraft?.customApi) {
        this.settingsDraft.customApi.model = models[0];
        this.onUpdateSettings(this.settingsDraft);
        this.settingsDraft = null;
      }

      this.modelFetchStatus = {
        kind: 'ok',
        text: `已拉取 ${models.length} 个模型，从下方下拉框选择即自动保存。`,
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

  _refreshEmbedModelSelectOptionsOnly() {
    if (!this.drawerEl) return;
    const selectEl = this.drawerEl.querySelector('select[data-role="embed-model-select"]');
    const modelInput = this.drawerEl.querySelector('input[name="embeddingModel"]');
    if (!selectEl) return;

    const currentModel = String(modelInput?.value || '').trim();
    const kw = this.embedModelFilterText.trim().toLowerCase();
    const visible = kw
      ? this.fetchedEmbedModels.filter((m) => m.toLowerCase().includes(kw))
      : this.fetchedEmbedModels;

    selectEl.innerHTML = [
      `<option value="">-- 点选已拉取向量模型（${
        kw
          ? `匹配 ${visible.length} / ${this.fetchedEmbedModels.length}`
          : `共 ${this.fetchedEmbedModels.length} 个`
      }） --</option>`,
      ...visible.map(
        (m) => `<option value="${escapeHtml(m)}" ${m === currentModel ? 'selected' : ''}>${escapeHtml(m)}</option>`,
      ),
    ].join('');
  }

  async _handleFetchEmbedModelsClick() {
    if (this.isFetchingEmbedModels) return;
    const draft = this._captureSettingsFormDraft();
    const rawUrl = String(draft?.embedding?.url || '').trim();
    const rawKey = String(draft?.embedding?.apiKey || '').trim();

    this.isFetchingEmbedModels = true;
    this.embedStatus = null;
    this.render();

    try {
      const { models, resolvedUrl } = await fetchEmbeddingModels({ url: rawUrl, apiKey: rawKey });
      this.fetchedEmbedModels = models;
      this.fetchedEmbedModelsUrl = normalizeEmbeddingBaseUrl(resolvedUrl || rawUrl);
      this.embedModelFilterText = '';
      if (this.settingsDraft?.embedding && resolvedUrl) {
        this.settingsDraft.embedding.url = resolvedUrl;
      }
      saveCachedModelsForUrl(resolvedUrl || rawUrl, models, EMBED_MODEL_CACHE_STORAGE_KEY);
      this.embedStatus = {
        kind: 'ok',
        text: `已拉取 ${models.length} 个向量模型，可从下拉框直接选择。`,
      };
    } catch (err) {
      this.embedStatus = {
        kind: 'err',
        text: err?.message || String(err),
      };
    } finally {
      this.isFetchingEmbedModels = false;
      this.render();
    }
  }

  async _handleSyncVectorsClick(forceRebuild = false) {
    if (this.engine.isSyncingVectors) return;
    const patch = this._captureSettingsFormDraft();
    if (patch) {
      patch.embedding.enabled = true;
      this.onUpdateSettings(patch);
      this.settingsDraft = null;
    }

    this.embedStatus = null;
    this.render();

    try {
      const res = await this.engine.syncVectorArchive({ forceRebuild });
      this.embedStatus = {
        kind: 'ok',
        text: `向量接口连通正常（${res.dim || '未知'} 维）：本次新增向量化 ${res.embedded} 楼，当前聊天共就绪 ${res.totalCached}/${res.totalDocs} 楼。`,
      };
    } catch (err) {
      this.embedStatus = {
        kind: 'err',
        text: err?.message || String(err),
      };
    } finally {
      this.render();
    }
  }
}

/* ==================== 数据分组与干净标题提取辅助函数 ==================== */

function partitionBeliefsBySubject(list) {
  const map = new Map();
  for (const b of list) {
    const key = String(b.subject || '其他').trim() || '其他';
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(b);
  }
  const multiGroups = [];
  const singleItems = [];
  for (const [subjectName, items] of map.entries()) {
    if (items.length >= 2) multiGroups.push([subjectName, items]);
    else singleItems.push(items[0]);
  }
  return { multiGroups, singleItems };
}

/**
 * 构建支持「大地点包含子地点 / 多级建筑房间嵌套」的空间版图树（Spatial Atlas Tree）。
 *
 * 兼容两类输入：
 * 1. 显式多级父子卡片：如 subject="小卖铺", topic="星海中学"，或 subject="302教室", topic="星海中学 › 第一教学楼"；
 * 2. 旧版 v1 单层地点/行程卡片：自动提取所属城市/大区域作为外层容器，将具体院落/客栈/渡口归入其中作为子地点。
 */
export function buildSpatialAtlasTree(activeLocations, supersededBeliefs = []) {
  const currentCandidates = activeLocations.filter((b) => isCurrentLocationBelief(b));
  let currentHero = currentCandidates.find((b) => String(b.subject || '').trim() === '当前所在地') || null;
  if (!currentHero && currentCandidates.length > 0) {
    currentHero = currentCandidates.reduce((best, cur) =>
      (cur.validFrom?.floor ?? -1) >= (best.validFrom?.floor ?? -1) ? cur : best,
    );
  }

  const currentPath = currentHero ? extractLocationHierarchySegments(currentHero, { isCurrentHero: true }) : [];
  const landmarks = [];
  const extraFootprintsFromActive = [];

  for (const b of activeLocations) {
    if (currentHero && b.id === currentHero.id) continue;
    if (isCurrentLocationBelief(b)) {
      if (b.validFrom?.floor !== currentHero?.validFrom?.floor) {
        extraFootprintsFromActive.push(b);
      }
    } else {
      landmarks.push(b);
    }
  }

  const supersededLocs = supersededBeliefs.filter(
    (b) => b && b.claim && b.claim.trim() && resolveBeliefCategory(b) === 'location',
  );
  const allFootprints = [...supersededLocs, ...extraFootprintsFromActive].sort(
    (a, b) => (b.validFrom?.floor ?? -1) - (a.validFrom?.floor ?? -1),
  );

  // 时间顺序足迹去重列表
  const dedupedFootprints = [];
  const curJoin = currentPath.join(' › ');
  const seenFootKeys = new Set(curJoin ? [curJoin] : []);
  for (const fp of allFootprints) {
    const segs = extractLocationHierarchySegments(fp, { isCurrentHero: true });
    const joined = segs.join(' › ');
    const key = `${joined}@${fp.validFrom?.floor ?? -1}`;
    if (seenFootKeys.has(key)) continue;
    if (
      dedupedFootprints.length > 0 &&
      extractLocationHierarchySegments(dedupedFootprints[dedupedFootprints.length - 1], { isCurrentHero: true }).join(' › ') === joined
    ) {
      continue;
    }
    seenFootKeys.add(key);
    dedupedFootprints.push(fp);
  }

  /** @type {Map<string, any>} */
  const rootMap = new Map();

  function upsertPath(segments, { belief = null, isHistorical = false, isCurrentTarget = false } = {}) {
    const cleanSegs = segments.map((s) => String(s || '').trim()).filter(Boolean);
    if (cleanSegs.length === 0) return null;

    let levelMap = rootMap;
    let parentPath = '';
    let lastNode = null;
    const floor = typeof belief?.validFrom?.floor === 'number' ? belief.validFrom.floor : -1;

    for (let i = 0; i < cleanSegs.length; i += 1) {
      const segName = cleanSegs[i];
      const normKey = normalizePlaceCompareKey(segName);
      const fullPath = parentPath ? `${parentPath} › ${segName}` : segName;
      const isLeaf = i === cleanSegs.length - 1;

      let node = levelMap.get(normKey);
      if (!node) {
        node = {
          key: normKey,
          name: segName,
          fullPath,
          belief: null,
          isHistoricalOnly: isHistorical,
          isCurrentExact: false,
          containsCurrent: false,
          latestFloor: floor,
          childMap: new Map(),
          children: [],
        };
        levelMap.set(normKey, node);
      } else {
        if (!isHistorical) node.isHistoricalOnly = false;
        if (floor > node.latestFloor) node.latestFloor = floor;
        // 更短更干净的规范地名优先作为展示名
        if (!isHistorical && segName.length > 0 && segName.length <= node.name.length) {
          node.name = segName;
          node.fullPath = parentPath ? `${parentPath} › ${segName}` : segName;
        }
      }

      if (isCurrentTarget) {
        node.containsCurrent = true;
        node.isHistoricalOnly = false;
        if (isLeaf) node.isCurrentExact = true;
      }

      if (isLeaf && belief) {
        // 优先绑定活跃据点卡；若只有历史足迹或当前坐标卡，作为后备详情绑定
        if (!node.belief || (!isHistorical && (node.isHistoricalOnly || isCurrentLocationBelief(node.belief)))) {
          node.belief = belief;
        }
      }

      lastNode = node;
      parentPath = node.fullPath;
      levelMap = node.childMap;
    }
    return lastNode;
  }

  // 1. 先插入所有活跃固定据点（如「星海中学」「小卖铺」「广陵盐号旧址」）
  for (const lm of landmarks) {
    const segs = extractLocationHierarchySegments(lm, { isCurrentHero: false });
    upsertPath(segs, { belief: lm, isHistorical: false, isCurrentTarget: false });
  }

  // 2. 插入当前所在地路径并点亮「当前在此」信标
  if (currentHero && currentPath.length > 0) {
    upsertPath(currentPath, { belief: currentHero, isHistorical: false, isCurrentTarget: true });
  }

  // 3. 插入曾到访的历史足迹作为虚线探索节点（丰富世界版图）
  for (const fp of dedupedFootprints) {
    const segs = extractLocationHierarchySegments(fp, { isCurrentHero: true });
    upsertPath(segs, { belief: fp, isHistorical: true, isCurrentTarget: false });
  }

  // 递归将 childMap 转为排序后的 children 数组，并统计所有可作为父级路径的列表供表单自动补全
  const allFolderPaths = [];
  let totalPlaceCount = 0;

  function finalizeNodes(map, parentPath = '') {
    const arr = Array.from(map.values());
    for (const n of arr) {
      totalPlaceCount += 1;
      n.fullPath = parentPath ? `${parentPath} › ${n.name}` : n.name;
      allFolderPaths.push(n.fullPath);
      n.children = finalizeNodes(n.childMap, n.fullPath);
      delete n.childMap;
    }
    arr.sort((a, b) => {
      if (a.containsCurrent !== b.containsCurrent) return a.containsCurrent ? -1 : 1;
      if (a.isHistoricalOnly !== b.isHistoricalOnly) return a.isHistoricalOnly ? 1 : -1;
      return (b.latestFloor ?? -1) - (a.latestFloor ?? -1);
    });
    return arr;
  }

  const zones = finalizeNodes(rootMap);

  return {
    currentHero,
    currentPath,
    zones,
    footprints: dedupedFootprints,
    allFolderPaths,
    totalPlaceCount,
  };
}

const META_LOCATION_TOPIC_RE =
  /^(位置坐标|顶层区域|顶层地点|主区域|根节点|据点档案)$|(现况|所在位置|落脚点|位置与行程|行程进度|当前位置|当前住处)/u;
const BROAD_PROVINCE_RE = /^(江南道|淮南东路|江南东路|两浙西路|两浙路|京畿道)$/u;

/**
 * 从任意地点信念卡解析层级路径数组 `[大地点, 二级地点?, 具体子地点?]`。
 */
export function extractLocationHierarchySegments(b, { isCurrentHero = false } = {}) {
  if (!b) return [];
  const subject = String(b.subject || '').trim();
  const topic = String(b.topic || '').trim();
  const claim = String(b.claim || '').trim();

  const splitPath = (str) =>
    String(str || '')
      .split(/\s*(?:›|>|\/|→|->)\s*/u)
      .map((s) => s.trim())
      .filter(Boolean);

  // 1. 当前位置卡（如 subject="当前所在地", claim="星海中学 › 第一教学楼 › 天台（晚风）"）
  if (isCurrentHero || subject === '当前所在地' || /^(墨恒|沈知遥|二人|众人|主角|一行人)/u.test(subject)) {
    const headBeforeParen = claim.split(/[（(。；！\n]/u)[0].trim();
    if (/[›>/→]|->/u.test(headBeforeParen)) {
      let segs = splitPath(headBeforeParen);
      if (segs.length >= 3 && BROAD_PROVINCE_RE.test(segs[0])) {
        segs = segs.slice(1);
      }
      return segs;
    }
    const leaf = extractCleanPlaceName(b);
    const city = inferMacroParentZone(b, leaf);
    return city ? [city, stripLeadingZonePrefix(leaf, city)] : [leaf];
  }

  // 2. 显式携带上级父地点路径的据点/子地点卡（如 subject="校内小卖铺", topic="星海中学" 或 topic="星海中学 › 生活区"）
  let parentSegs = [];
  if (topic && !META_LOCATION_TOPIC_RE.test(topic)) {
    parentSegs = splitPath(topic);
    if (parentSegs.length >= 2 && BROAD_PROVINCE_RE.test(parentSegs[0])) {
      parentSegs = parentSegs.slice(1);
    }
  }

  let subjectSegs = /[›>/→]|->/u.test(subject) ? splitPath(subject) : [extractCleanPlaceName(b)];
  if (parentSegs.length > 0) {
    // 防止父路径末段与子名称重复
    const lastParent = parentSegs[parentSegs.length - 1];
    if (subjectSegs[0] === lastParent && subjectSegs.length > 1) {
      subjectSegs = subjectSegs.slice(1);
    } else if (subjectSegs.length === 1 && subjectSegs[0] === lastParent) {
      return parentSegs;
    }
    return [...parentSegs, ...subjectSegs];
  }

  // 3. 显式标记为顶层大地点的卡片（如 subject="星海中学", topic="顶层区域"）
  if (/^(顶层区域|顶层地点|主区域|根节点)$/u.test(topic)) {
    return subjectSegs;
  }

  // 4. 旧版 v1 存档自动推断所属大城市/区域作为外层容器
  const leaf = subjectSegs[subjectSegs.length - 1];
  const city = inferMacroParentZone(b, leaf);
  if (city && subjectSegs.length === 1) {
    return [city, stripLeadingZonePrefix(leaf, city)];
  }
  return subjectSegs;
}

function inferMacroParentZone(b, leafName) {
  const rules = [
    { re: /(临安|钱塘|槐荫|归云客栈|回春堂|永昌当铺|旧时光钟表铺|钟鼓楼|栖霞山|六和塔)/u, zone: '临安城' },
    { re: /(扬州|广陵|瓜洲|瘦西湖|二十四桥|东关街|富春茶社|通源旧茶栈)/u, zone: '扬州城' },
    { re: /(苏州|太湖|木渎|平江路|虎丘|寒山寺|平门)/u, zone: '苏州城' },
    { re: /(金陵|秦淮|夫子庙|贡院街|状元境|鸡鸣寺|乌衣巷|青溪石桥)/u, zone: '金陵城' },
    { re: /(徽州|歙县|休宁|齐云山|渔梁坝|新安|宏村)/u, zone: '徽州' },
    { re: /(临江县)/u, zone: '临江县' },
  ];

  const matchSource = (text) => {
    for (const r of rules) {
      if (r.re.test(text)) {
        if (leafName === r.zone || leafName === r.zone.replace(/城$/u, '')) return null;
        return r.zone;
      }
    }
    return null;
  };

  // 1. 优先从已提炼出的具体子地点名本身判断归属城市，避免长句回忆前站地名造成串城
  const fromLeaf = matchSource(String(leafName || ''));
  if (fromLeaf) return fromLeaf;

  // 2. 其次检查 subject + topic，最后才回退到 claim 首句
  const fromHeader = matchSource(`${b?.subject || ''} ${b?.topic || ''}`);
  if (fromHeader) return fromHeader;

  const firstClause = String(b?.claim || '').split(/[；。]/u)[0];
  return matchSource(firstClause);
}

function stripLeadingZonePrefix(leaf, zone) {
  const baseZone = zone.replace(/(?:城|县|府|市)$/u, '');
  if (leaf.length > baseZone.length + 1 && leaf.startsWith(baseZone)) {
    return leaf.slice(baseZone.length).replace(/^·/u, '').trim() || leaf;
  }
  return leaf;
}

function normalizePlaceCompareKey(name) {
  const s = String(name || '').trim().toLowerCase();
  if (!s) return '';
  // 将「城北槐荫小院」「槐荫巷小院」与「槐荫小院」归一到同一节点，同时保留普通「东/西/南/北」异名子地点不冲突
  if (s.includes('槐荫') && s.includes('小院')) return '槐荫小院';
  return s;
}

function countAtlasDescendants(node) {
  let count = 0;
  for (const c of node.children || []) {
    count += 1 + countAtlasDescendants(c);
  }
  return count;
}

function flattenAtlasLeaves(subNode, basePrefix) {
  const out = [];
  function walk(n) {
    if (!n.children || n.children.length === 0) {
      const rel = n.fullPath.startsWith(`${basePrefix} › `)
        ? n.fullPath.slice(basePrefix.length + 3)
        : n.name;
      out.push({ ...n, displayLabel: rel });
      return;
    }
    for (const c of n.children) walk(c);
  }
  for (const child of subNode.children || []) walk(child);
  return out;
}

function findAtlasNodeByPath(nodes, targetPath) {
  for (const n of nodes || []) {
    if (n.fullPath === targetPath) return n;
    const found = findAtlasNodeByPath(n.children, targetPath);
    if (found) return found;
  }
  return null;
}

const ITEM_NOUN_RE = /(怀表|钥匙|残页|账牌|底册|竹伞|油纸伞|折扇|短笛剑|铁笛|海棠簪|玉佩|银票|路引|歙砚|砚台|徽墨|松烟墨|夹袄|丹药|令牌|印信)/u;
const EVENT_TOPIC_RE = /(结果|经过|脱身|去向|备案|完好度|随身.*器物|防身器物)/u;

/**
 * 为「行囊」双列紧凑格提取干净短物品名与简短持有/存放小字。
 */
export function formatItemCompactLabel(b) {
  const subject = String(b?.subject || '').trim();
  const topic = String(b?.topic || '').trim();
  const claim = String(b?.claim || '').trim();

  let name = subject;
  let sub = topic;

  // 情况 1：旧版「沈知遥 · 母亲遗留银怀表」或「墨恒 · 除夕新年惊喜·寒梅油纸伞」
  if (!ITEM_NOUN_RE.test(subject) && ITEM_NOUN_RE.test(topic)) {
    name = topic.includes('·') ? topic.split('·').pop().trim() : topic;
    sub = `${subject}持有`;
  } else if (/随身.*器物|防身器物|随身兵刃/u.test(topic) && !ITEM_NOUN_RE.test(subject)) {
    // 情况 2：旧版「墨恒 · 随身防身器物」，从正文书名号/引号中抽现用器物专名
    const quoted = claim.match(/[『「]([^』」]{2,14})[』」]/u);
    name = quoted && quoted[1] ? quoted[1].trim() : `${subject}随身兵刃`;
    sub = `${subject}随身`;
  } else if (subject.includes('与') && /^[^与]{2,5}与(.+)$/u.test(subject) && !ITEM_NOUN_RE.test(subject.split('与')[0])) {
    // 情况 3：如「冯三思与盐漕分赃底册」——前半是人名、后半才是物品名
    name = subject.split('与').slice(1).join('与').trim();
  }

  // 若归属小字是冗长事件词（如「取钥暗记的执行结果」），从正文中提炼真实持有/存放位置
  if (!sub || EVENT_TOPIC_RE.test(sub)) {
    const holderMatch =
      claim.match(/由([^\s，。；、]{2,5}?)(?:贴身|随身)/u) ||
      claim.match(/收在([^\s，。；、]{2,10})/u) ||
      claim.match(/锁于([^\s，。；、]{2,10})/u) ||
      claim.match(/密发([^\s，。；、]{2,8})/u) ||
      claim.match(/寄存(?:在|于)([^\s，。；、]{2,9})/u);
    if (holderMatch && holderMatch[1]) {
      const matchedFull = holderMatch[0];
      const target = holderMatch[1].replace(/处$/, '');
      if (matchedFull.startsWith('收在') || matchedFull.startsWith('锁于')) sub = target;
      else if (matchedFull.startsWith('密发')) sub = `${target}备案`;
      else if (matchedFull.startsWith('寄存')) sub = `${target}寄存`;
      else sub = `${target}贴身`;
    } else if (b?.holder && b.holder.startsWith('npc:')) {
      sub = `${b.holder.slice(4)}私藏`;
    } else if (!sub || EVENT_TOPIC_RE.test(sub)) {
      sub = '已收妥';
    }
  }

  return { name, sub };
}

const VENUE_SUFFIX_RE = /(小院|客栈|驿馆|客舍|旧址|古渡|渡口|码头|茶社|茶栈|茶楼|茶阁|山庄|府邸|医馆|当铺|钟表铺|废矿|古亭|书肆|刀庐|江埠)/u;

/**
 * 为「地图」单行坐标与据点格提取纯正干净的地名（绝不把人物名或宠物名当成地名展示）。
 */
export function extractCleanPlaceName(b) {
  const subject = String(b?.subject || '').trim();
  const claim = String(b?.claim || '').trim();

  // 1. 若正文以标准层级路径开头（如「江南道 › 临安城北 › 槐荫小院（…）」），优先提取最后两级地名
  const crumbMatch = claim.match(/^([^（(。；\n]{2,36}›[^（(。；\n]{2,24})/u);
  if (crumbMatch && crumbMatch[1]) {
    const parts = crumbMatch[1].split('›').map((s) => s.trim()).filter(Boolean);
    return parts.length >= 2 ? `${parts[parts.length - 2]} · ${parts[parts.length - 1]}` : parts[0];
  }

  // 2. 若 subject 本身就是具体建筑/据点（如「槐荫小院与三花猫煤球」或「广陵盐号旧址」），剥离「与…」后缀保留纯地名
  if (subject && subject !== '当前所在地' && !/^(墨恒|沈知遥|二人|众人|主角|一行人)/u.test(subject)) {
    const stripped = subject.includes('与') ? subject.split('与')[0].trim() : subject;
    if (VENUE_SUFFIX_RE.test(stripped) || !subject.includes('与')) {
      return stripped;
    }
  }

  // 3. 从行程/落脚点正文中提取核心驻留建筑或城市水陆节点
  const venueMatches = Array.from(
    claim.matchAll(/(?:长住|移住|暂住|入住|住进|住|抵|泊|踏上|返回|重归|租下|在)([^，。；、（）()\s]{2,15}?(?:小院|客栈|驿馆|客舍|古渡|渡口|码头|废矿|刀庐|江埠|江口|巷))/gu),
  );
  if (venueMatches.length > 0) {
    return venueMatches[venueMatches.length - 1][1].replace(/带[^，。；]{1,6}?(?=小院|客栈|驿馆)/u, '').trim();
  }

  const directVenue = claim.match(/([^，。；、（）()\s]{2,14}?(?:小院|客栈|驿馆|客舍|古渡|渡口|码头|旧址|古亭))/u);
  if (directVenue && directVenue[1]) {
    return directVenue[1].replace(/带[^，。；]{1,6}?(?=小院|客栈|驿馆)/u, '').trim();
  }

  const routeMatch = claim.match(/(?:顺|沿|自)([^，。；]{2,8}?)(?:北上|东下|南下|西上|溯江)/u);
  if (routeMatch && routeMatch[1]) {
    return `${routeMatch[1]}水陆途次`;
  }

  const fallback = claim.split(/[，。；！（(\n]/u)[0] || subject;
  return fallback.length > 16 ? `${fallback.slice(0, 16)}…` : fallback;
}

function extractPlaceRegionHint(b) {
  const topic = String(b?.topic || '').trim();
  const claim = String(b?.claim || '').trim();
  if (topic && !/(现况|位置|落脚|坐标|行程)/u.test(topic)) {
    return topic;
  }
  const crumbMatch = claim.match(/^([^（(。；\n]{2,24})›/u);
  if (crumbMatch && crumbMatch[1]) return crumbMatch[1].trim();
  const cityMatch = `${b?.subject || ''} ${claim}`.match(/(临安|苏州|扬州|金陵|徽州|歙县|淳安|桐庐|京畿|临江县)/u);
  return cityMatch ? cityMatch[1] : '据点档案';
}

function readSettingsPatchFromForm(fd) {
  const rawMaxEpochs = String(fd.get('maxPromptEpochs') ?? '').trim();
  return {
    enabled: fd.get('enabled') === 'on',
    scoutEnabled: fd.get('scoutEnabled') === 'on',
    sleepConsolidation: fd.get('sleepConsolidation') === 'on',
    hideArchivedFloors: fd.get('hideArchivedFloors') === 'on',
    nativeToolsEnabled: fd.get('nativeToolsEnabled') === 'on',
    hotWindowMin: Number(fd.get('hotWindowMin')),
    hotWindowMax: Number(fd.get('hotWindowMax')),
    maxPromptEpochs: rawMaxEpochs === '' ? 16 : Number(rawMaxEpochs),
    scoutMaxSteps: Number(fd.get('scoutMaxSteps')),
    stateDepth: Number(fd.get('stateDepth')),
    apiMode: String(fd.get('apiMode') || 'follow_main'),
    customApi: {
      url: String(fd.get('customUrl') || ''),
      apiKey: String(fd.get('customKey') || ''),
      model: String(fd.get('customModel') || ''),
    },
    embedding: {
      enabled: fd.get('embeddingEnabled') === 'on',
      url: String(fd.get('embeddingUrl') || 'https://api.siliconflow.cn/v1'),
      apiKey: String(fd.get('embeddingKey') || ''),
      model: String(fd.get('embeddingModel') || 'Qwen/Qwen3-Embedding-8B'),
      minSimilarity: Number(fd.get('embeddingMinSim') ?? 0.25),
    },
  };
}

function loadCachedModelsForUrl(url, storageKey = MODEL_CACHE_STORAGE_KEY) {
  try {
    if (typeof localStorage === 'undefined') return [];
    const key = normalizeEmbeddingBaseUrl(url);
    if (!key) return [];
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const map = JSON.parse(raw);
    const list = map?.[key];
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x) : [];
  } catch {
    return [];
  }
}

function saveCachedModelsForUrl(url, models, storageKey = MODEL_CACHE_STORAGE_KEY) {
  try {
    if (typeof localStorage === 'undefined' || !Array.isArray(models)) return;
    const key = normalizeEmbeddingBaseUrl(url);
    if (!key) return;
    const raw = localStorage.getItem(storageKey);
    const map = raw ? JSON.parse(raw) : {};
    map[key] = models.slice(0, 500);
    localStorage.setItem(storageKey, JSON.stringify(map));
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
