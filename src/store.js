/**
 * ChronoWeave 最小充分结构存储层（L1 双时态信念卡 + L2 章节锚点与未决伏笔）。
 *
 * 持久化位置：SillyTavern `chatMetadata.chronoweave`（随单个聊天文件保存、导出和跨设备同步）。
 *
 * 核心不变量：
 * 1. 损坏数据保护：遇到无法识别的非对象结构绝不静默清空覆盖，保留原引用备份并给出结构错误标记；
 * 2. 双时态无损投影（projectActiveTimeline）：
 *    每条信念卡、伏笔核销和章节锚点均绑定创建/生效时的 `(floor, swipeId)`。
 *    当玩家删楼或切换某楼的 swipe 分支时，脱离当前时间线的节点自动失活；
 *    更关键的是——如果新信念 B 曾经接替（supersede）了旧信念 A，一旦 B 所在的楼层/分支被回退，
 *    A 的接替者不再处于有效时间线上，A 会在投影中【自动复活】，无需任何脆弱的逆向补丁重放！
 */

import { getActiveSwipeId } from './host.js';

export const METADATA_KEY = 'chronoweave';
export const STORE_SCHEMA_VERSION = 1;
export const BELIEF_CATEGORIES = Object.freeze(['fact', 'item', 'location']);
export const BELIEF_VERACITIES = Object.freeze(['fact', 'rumor', 'lie', 'dream']);

/**
 * 归一化信念真实性标签（防梦境、臆想、谎言与未证实传闻混入客观既成事实）。
 * @param {any} rawVeracity
 * @returns {'fact' | 'rumor' | 'lie' | 'dream'}
 */
export function normalizeBeliefVeracity(rawVeracity) {
  if (typeof rawVeracity !== 'string') return 'fact';
  const s = rawVeracity.trim().toLowerCase();
  if (!s || s === 'fact' || s === 'true' || s === 'verified' || s === '确凿' || s === '事实') {
    return 'fact';
  }
  if (s === 'rumor' || s === 'hearsay' || s === 'gossip' || s === '传闻' || s === '流言' || s === '道听途说') {
    return 'rumor';
  }
  if (s === 'lie' || s === 'deception' || s === 'falsehood' || s === '谎言' || s === '伪装' || s === '误导') {
    return 'lie';
  }
  if (s === 'dream' || s === 'illusion' || s === 'imagination' || s === 'hallucination' || s === '梦境' || s === '幻觉' || s === '臆想') {
    return 'dream';
  }
  return 'fact';
}

/**
 * 归一化显式信念分类标签；未指定或无法识别时返回 null 以便回退至语义推断。
 * @param {any} rawCategory
 * @returns {'fact' | 'item' | 'location' | null}
 */
export function normalizeBeliefCategory(rawCategory) {
  if (typeof rawCategory !== 'string') return null;
  const s = rawCategory.trim().toLowerCase();
  if (!s) return null;
  if (s === 'item' || s === 'items' || s === 'inventory' || s === '物品' || s === '器物' || s === '行囊' || s === '背包') {
    return 'item';
  }
  if (s === 'location' || s === 'locations' || s === 'map' || s === 'place' || s === '地点' || s === '位置' || s === '地图' || s === '据点') {
    return 'location';
  }
  if (s === 'fact' || s === 'status' || s === 'belief' || s === 'character' || s === '状态' || s === '信念' || s === '认知') {
    return 'fact';
  }
  return null;
}

const LOCATION_TOPIC_RE = /(所在位置|当前位置|位置坐标|落脚点|当前住处|居住地|驻地|行程进度|位置与行程|所属区域|区域坐标|据点现况|地点现况)/u;
const LOCATION_SUBJECT_RE = /^(当前所在地|当前位置)|(?:小院|客栈|驿馆|旧址|古渡|码头|茶社|茶栈|茶楼|山庄|府邸|医馆|当铺|钟表铺|废矿|古亭|书肆|刀庐)$/u;
const LOCATION_HINT_TOPIC_RE = /(现况|位置|落脚|住处|布局|环境|区域|行程)/u;

const ITEM_TOPIC_RE = /(随身.*器物|防身器物|随身兵刃|持有|存放|行囊|背包|信物|遗物|兵刃|武器|器物完好|贴身收|包袱)/u;
const ITEM_SUBJECT_RE = /(怀表|钥匙|残页|账牌|底册|竹伞|油纸伞|折扇|短笛剑|铁笛|海棠簪|玉佩|银票|路引|歙砚|砚台|徽墨|松烟墨|夹袄|包袱|行囊|丹药|令牌|印信)/u;
const NON_ITEM_PERSON_TOPIC_RE = /(关系|嫌疑|内鬼|判断|认知|决定|行程|伤势)/u;

/**
 * 解析一张信念卡的最终展示分类（兼容早期未写入 `category` 字段的 v1 存档卡片）。
 * @param {any} belief
 * @returns {'fact' | 'item' | 'location'}
 */
export function resolveBeliefCategory(belief) {
  if (!belief || typeof belief !== 'object') return 'fact';
  const explicit = normalizeBeliefCategory(belief.category);
  if (explicit) return explicit;

  const subject = String(belief.subject || '').trim();
  const topic = String(belief.topic || '').trim();
  const claim = String(belief.claim || '').trim();

  if (
    subject === '当前所在地' ||
    LOCATION_TOPIC_RE.test(topic) ||
    (LOCATION_SUBJECT_RE.test(subject) && LOCATION_HINT_TOPIC_RE.test(topic))
  ) {
    return 'location';
  }

  if (
    ITEM_TOPIC_RE.test(topic) ||
    (ITEM_SUBJECT_RE.test(subject) && !NON_ITEM_PERSON_TOPIC_RE.test(topic)) ||
    (ITEM_SUBJECT_RE.test(topic) && /(收妥|收入|贴身|随身|锁于|别于腰间|揣在|包袱)/.test(claim))
  ) {
    return 'item';
  }

  return 'fact';
}

/**
 * 判断某张地点卡是否代表主角团的「当前所在地 / 落脚点」（用于在地图页签顶部置顶或串联历史行踪链）。
 * @param {any} belief
 * @returns {boolean}
 */
export function isCurrentLocationBelief(belief) {
  if (!belief || resolveBeliefCategory(belief) !== 'location') return false;
  const subject = String(belief.subject || '').trim();
  const topic = String(belief.topic || '').trim();
  return (
    subject === '当前所在地' ||
    /(所在位置|当前位置|位置坐标|落脚点|当前住处|位置与行程|行程进度)/u.test(`${subject} ${topic}`)
  );
}

export function createEmptyMemoryState() {
  return {
    schemaVersion: STORE_SCHEMA_VERSION,
    /** @type {BeliefCard[]} */
    beliefs: [],
    /** @type {OpenThread[]} */
    threads: [],
    /** @type {EpochAnchor[]} */
    epochs: [],
    /** 最近一次分块冻结截止楼层（用于保护前缀缓存的水位锚点，-1 表示尚未归档任何旧楼） */
    frozenUntilFloor: -1,
    /** 最近一次后台整理与探针状态诊断（仅保留最近一次摘要，不膨胀体积） */
    diagnostics: {
      lastScout: null,
      lastConsolidation: null,
      lastError: null,
    },
  };
}

function generateId(prefix) {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/**
 * 安全读取或初始化 chatMetadata.chronoweave；损坏数据保留现场不静默抹除。
 */
export function ensureChatMemoryState(chatMetadata) {
  if (!chatMetadata || typeof chatMetadata !== 'object') {
    return { state: createEmptyMemoryState(), corrupted: false };
  }

  const raw = chatMetadata[METADATA_KEY];
  if (raw === undefined || raw === null) {
    const fresh = createEmptyMemoryState();
    chatMetadata[METADATA_KEY] = fresh;
    return { state: fresh, corrupted: false };
  }

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    // 保留损坏原值到备份键，返回隔离的内存态并标记 corrupted
    chatMetadata[`${METADATA_KEY}_corrupted_backup`] = raw;
    const recovered = createEmptyMemoryState();
    recovered.diagnostics.lastError = '检测到 chatMetadata.chronoweave 数据结构异常，已备份原字段并启用安全隔离态。';
    chatMetadata[METADATA_KEY] = recovered;
    return { state: recovered, corrupted: true };
  }

  // 补齐缺失数组字段，保留未知扩展字段
  if (!Array.isArray(raw.beliefs)) raw.beliefs = [];
  if (!Array.isArray(raw.threads)) raw.threads = [];
  if (!Array.isArray(raw.epochs)) raw.epochs = [];
  if (typeof raw.frozenUntilFloor !== 'number') raw.frozenUntilFloor = -1;
  if (!raw.diagnostics || typeof raw.diagnostics !== 'object') {
    raw.diagnostics = { lastScout: null, lastConsolidation: null, lastError: null };
  }
  if (!raw.schemaVersion) raw.schemaVersion = STORE_SCHEMA_VERSION;

  return { state: raw, corrupted: false };
}

/**
 * 判定一个 `(floor, swipeId)` 时间戳是否处于当前聊天的有效时间线上。
 * `floor === -1` 代表玩家手动创建、不绑定特定消息楼层的常驻记录，始终有效。
 */
export function isAnchorOnActiveTimeline(anchor, chat) {
  if (!anchor || typeof anchor.floor !== 'number') return true;
  if (anchor.floor < 0) return true;
  if (!Array.isArray(chat)) return true;
  if (anchor.floor >= chat.length) return false;

  const msg = chat[anchor.floor];
  if (!msg || msg.extra?.cw_omit === true) return false;
  if (anchor.swipeId === null || anchor.swipeId === undefined) return true;
  return getActiveSwipeId(msg) === anchor.swipeId;
}

/**
 * 纯函数：从全量双时态历史记录投影出【当前时间线生效视图】。
 */
export function projectActiveTimeline(state, chat) {
  if (!state || typeof state !== 'object') {
    return {
      activeBeliefs: [],
      supersededBeliefs: [],
      openThreads: [],
      resolvedThreads: [],
      activeEpochs: [],
      effectiveFrozenUntilFloor: -1,
    };
  }

  // 1. 先筛出创建时间点在当前有效时间线上的全部信念卡
  const timelineBeliefs = state.beliefs.filter((b) => b && isAnchorOnActiveTimeline(b.validFrom, chat));
  const timelineBeliefIds = new Set(timelineBeliefs.map((b) => b.id));

  const activeBeliefs = [];
  const supersededBeliefs = [];

  for (const belief of timelineBeliefs) {
    if (belief.revoked === true) {
      supersededBeliefs.push(belief);
      continue;
    }
    // 只有当接替者本身也在当前有效时间线上时，接替才成立；否则旧状态自动复活！
    if (belief.supersededBy && timelineBeliefIds.has(belief.supersededBy)) {
      supersededBeliefs.push(belief);
    } else {
      activeBeliefs.push(belief);
    }
  }

  // 2. 投影伏笔与约定
  const openThreads = [];
  const resolvedThreads = [];
  for (const thread of state.threads) {
    if (!thread || !isAnchorOnActiveTimeline(thread.createdAt, chat)) continue;
    if (thread.revoked === true) continue;
    if (thread.resolvedAt && isAnchorOnActiveTimeline(thread.resolvedAt, chat)) {
      resolvedThreads.push(thread);
    } else {
      openThreads.push(thread);
    }
  }

  // 3. 投影有效冻结章节与安全隐藏边界
  const activeEpochs = [];
  let maxEpochEnd = -1;
  for (const ep of state.epochs) {
    if (!ep || typeof ep.endFloor !== 'number') continue;
    if (Array.isArray(chat) && ep.endFloor >= chat.length) continue;
    const endAnchor = { floor: ep.endFloor, swipeId: ep.endSwipeId };
    if (!isAnchorOnActiveTimeline(endAnchor, chat)) continue;
    activeEpochs.push(ep);
    if (ep.endFloor > maxEpochEnd) maxEpochEnd = ep.endFloor;
  }
  activeEpochs.sort((a, b) => a.startFloor - b.startFloor);

  const effectiveFrozenUntilFloor = Array.isArray(chat)
    ? Math.min(maxEpochEnd, chat.length - 1)
    : maxEpochEnd;

  return {
    activeBeliefs,
    supersededBeliefs,
    openThreads,
    resolvedThreads,
    activeEpochs,
    effectiveFrozenUntilFloor,
  };
}

/**
 * 归一化认知视角标签：'objective' | 'npc:<角色名>'
 */
export function normalizeHolder(rawHolder) {
  const s = String(rawHolder ?? 'objective').trim();
  if (!s || s.toLowerCase() === 'objective' || s === '客观' || s === '客观事实') {
    return 'objective';
  }
  if (s.toLowerCase().startsWith('npc:')) {
    const name = s.slice(4).trim();
    return name ? `npc:${name}` : 'objective';
  }
  return `npc:${s}`;
}

/**
 * 向状态库应用一批演化增量（来自后台整理器或玩家手动编辑）。
 *
 * 自动接替规则：
 * - 若新信念显式指定 `supersedesId`，或与某条当前活跃且未钉住（`!pinned`）的同 `(subject, topic, holder)` 信念冲突，
 *   自动将旧信念的 `supersededBy` 指向新信念 ID——既防止同维度条目无限堆叠，又保留完整历史演变链！
 */
export function applyMemoryEvolution(state, delta, anchor = { floor: -1, swipeId: 0, storyTime: '' }, chat = null) {
  const summary = {
    addedBeliefs: 0,
    supersededBeliefs: 0,
    addedThreads: 0,
    resolvedThreads: 0,
    addedEpoch: null,
  };
  if (!state || !delta || typeof delta !== 'object') return summary;

  const projection = projectActiveTimeline(state, chat);
  const activeByKey = new Map();
  const activeById = new Map();
  for (const b of projection.activeBeliefs) {
    activeById.set(b.id, b);
    const compositeKey = `${b.subject.trim().toLowerCase()}\u0000${b.topic.trim().toLowerCase()}\u0000${b.holder.toLowerCase()}`;
    activeByKey.set(compositeKey, b);
  }

  // 1. 新增或接替信念卡
  if (Array.isArray(delta.beliefs)) {
    for (const item of delta.beliefs) {
      if (!item || typeof item !== 'object') continue;
      const subject = String(item.subject || '').trim();
      const topic = String(item.topic || '').trim();
      const claim = String(item.claim || '').trim();
      if (!subject || !topic || !claim) continue;

      let holder = normalizeHolder(item.holder);
      const category = normalizeBeliefCategory(item.category) || resolveBeliefCategory({ subject, topic, claim });
      const veracity = category === 'fact' ? normalizeBeliefVeracity(item.veracity) : 'fact';

      // 代码级非事实隔离硬护栏：梦境/幻觉（dream）与谎言误导（lie）绝不允许污染 objective 客观既成事实池！
      if ((veracity === 'dream' || veracity === 'lie') && holder === 'objective' && !delta.allowOverridePinned) {
        const isGenericSubject = /^(众人|全城|世人|江湖|朝廷|局势|流言|传闻|梦境|幻觉)$/u.test(subject);
        if (!isGenericSubject && category === 'fact') {
          holder = `npc:${subject}`;
        } else if (veracity === 'dream') {
          // 无具体角色归属的纯梦境/幻象片段直接丢弃，防止日后被当成真实历史
          continue;
        }
      }

      const compositeKey = `${subject.toLowerCase()}\u0000${topic.toLowerCase()}\u0000${holder.toLowerCase()}`;

      // 定位要接替的旧信念（优先显式 supersedesId，其次同主体+同维度+同视角匹配）
      let targetOld = item.supersedesId ? activeById.get(String(item.supersedesId)) : null;
      if (!targetOld) {
        targetOld = activeByKey.get(compositeKey) || null;
      }
      // 若新卡为标准「当前所在地」客观坐标卡，自动接替旧版存档中可能存在的其他客观当前位置卡，保证当前坐标唯一
      if (!targetOld && category === 'location' && holder === 'objective' && subject === '当前所在地') {
        targetOld =
          projection.activeBeliefs.find(
            (b) => b.holder === 'objective' && !b.pinned && isCurrentLocationBelief(b),
          ) || null;
      }

      // 若旧信念内容与新内容完全一致，跳过无意义重复写入
      if (targetOld && targetOld.claim.trim() === claim) {
        continue;
      }
      // 玩家手动钉住的绝对设定（pinned），AI 后台整理不得擅自覆盖（手动编辑允许传 allowOverridePinned）
      if (targetOld && targetOld.pinned === true && !delta.allowOverridePinned) {
        continue;
      }

      const evidenceFloors = Array.isArray(item.evidenceFloors)
        ? item.evidenceFloors.map((n) => Math.trunc(Number(n))).filter((n) => Number.isFinite(n) && n >= 0)
        : anchor.floor >= 0
          ? [anchor.floor]
          : [];

      const newBelief = {
        id: generateId('b'),
        category,
        veracity,
        subject,
        topic,
        claim,
        holder,
        pinned: Boolean(item.pinned),
        validFrom: {
          floor: typeof item.floor === 'number' ? item.floor : anchor.floor,
          swipeId: typeof item.swipeId === 'number' ? item.swipeId : anchor.swipeId,
          storyTime: String(item.storyTime ?? anchor.storyTime ?? '').trim(),
        },
        supersededBy: null,
        revoked: false,
        evidenceFloors: [...new Set(evidenceFloors)],
        updatedAt: Date.now(),
      };

      state.beliefs.push(newBelief);
      summary.addedBeliefs += 1;

      if (targetOld) {
        targetOld.supersededBy = newBelief.id;
        summary.supersededBeliefs += 1;
      }
      activeById.set(newBelief.id, newBelief);
      activeByKey.set(compositeKey, newBelief);
    }
  }

  // 2. 显式作废过时信念（例如临时状态彻底解除且无需保留新状态描述）
  if (Array.isArray(delta.retireBeliefIds)) {
    for (const rawId of delta.retireBeliefIds) {
      const old = activeById.get(String(rawId));
      if (!old || (old.pinned && !delta.allowOverridePinned)) continue;
      // 创建一个轻量解除节点作为接替者，确保删楼回滚时解除动作也能自动回退！
      const retireNode = {
        id: generateId('b_end'),
        category: resolveBeliefCategory(old),
        subject: old.subject,
        topic: old.topic,
        claim: '',
        holder: old.holder,
        pinned: false,
        validFrom: {
          floor: anchor.floor,
          swipeId: anchor.swipeId,
          storyTime: String(anchor.storyTime ?? '').trim(),
        },
        supersededBy: null,
        revoked: true,
        evidenceFloors: anchor.floor >= 0 ? [anchor.floor] : [],
        updatedAt: Date.now(),
      };
      state.beliefs.push(retireNode);
      old.supersededBy = retireNode.id;
      summary.supersededBeliefs += 1;
    }
  }

  // 3. 新增未决伏笔与约定
  if (Array.isArray(delta.newThreads)) {
    const existingTitles = new Set(projection.openThreads.map((t) => t.title.trim().toLowerCase()));
    for (const item of delta.newThreads) {
      if (!item || typeof item !== 'object') continue;
      const title = String(item.title || '').trim();
      if (!title || existingTitles.has(title.toLowerCase())) continue;

      const kind = ['promise', 'mystery', 'threat', 'goal'].includes(item.kind) ? item.kind : 'promise';
      const evidenceFloors = Array.isArray(item.evidenceFloors)
        ? item.evidenceFloors.map((n) => Math.trunc(Number(n))).filter((n) => Number.isFinite(n) && n >= 0)
        : anchor.floor >= 0
          ? [anchor.floor]
          : [];

      state.threads.push({
        id: generateId('t'),
        kind,
        title,
        detail: String(item.detail || '').trim(),
        createdAt: {
          floor: anchor.floor,
          swipeId: anchor.swipeId,
          storyTime: String(anchor.storyTime ?? '').trim(),
        },
        resolvedAt: null,
        revoked: false,
        evidenceFloors: [...new Set(evidenceFloors)],
      });
      existingTitles.add(title.toLowerCase());
      summary.addedThreads += 1;
    }
  }

  // 4. 核销已了结的伏笔或约定
  if (Array.isArray(delta.resolveThreads)) {
    const openById = new Map(projection.openThreads.map((t) => [t.id, t]));
    for (const item of delta.resolveThreads) {
      if (!item) continue;
      const id = typeof item === 'string' ? item : String(item.id || '');
      const target = openById.get(id);
      if (!target) continue;
      target.resolvedAt = {
        floor: anchor.floor,
        swipeId: anchor.swipeId,
        outcome: String(item.outcome || '已在剧情中闭合').trim(),
      };
      summary.resolvedThreads += 1;
    }
  }

  // 5. 新增章节冻结锚点（Epoch）
  if (delta.epoch && typeof delta.epoch === 'object') {
    const { startFloor, endFloor, endSwipeId = anchor.swipeId, title, summary: epSummary, timeSpan = '', keyEntities = [] } = delta.epoch;
    if (typeof startFloor === 'number' && typeof endFloor === 'number' && endFloor >= startFloor && epSummary) {
      // 替换重叠区间的旧同起点归档，保持幂等
      state.epochs = state.epochs.filter((e) => !(e.startFloor === startFloor && e.endFloor === endFloor && e.endSwipeId === endSwipeId));
      const newEpoch = {
        id: generateId('ep'),
        startFloor,
        endFloor,
        endSwipeId,
        title: String(title || `第 #${startFloor}–#${endFloor} 楼章节`).trim(),
        summary: String(epSummary).trim(),
        timeSpan: String(timeSpan || '').trim(),
        keyEntities: Array.isArray(keyEntities) ? keyEntities.map((x) => String(x).trim()).filter(Boolean) : [],
        createdAt: Date.now(),
      };
      state.epochs.push(newEpoch);
      if (endFloor > state.frozenUntilFloor) {
        state.frozenUntilFloor = endFloor;
      }
      summary.addedEpoch = newEpoch;
    }
  }

  return summary;
}

/**
 * 玩家手动直接修改单条信念卡的文字、视角或钉住状态。
 */
export function editBeliefManually(state, beliefId, patch) {
  if (!state || !Array.isArray(state.beliefs)) return null;
  const target = state.beliefs.find((b) => b && b.id === beliefId);
  if (!target) return null;

  const nextCat = normalizeBeliefCategory(patch.category);
  if (nextCat) target.category = nextCat;
  if (patch.veracity !== undefined) {
    target.veracity = target.category === 'fact' ? normalizeBeliefVeracity(patch.veracity) : 'fact';
  }
  if (typeof patch.subject === 'string' && patch.subject.trim()) target.subject = patch.subject.trim();
  if (typeof patch.topic === 'string' && patch.topic.trim()) target.topic = patch.topic.trim();
  if (typeof patch.claim === 'string' && patch.claim.trim()) target.claim = patch.claim.trim();
  if (typeof patch.holder === 'string') target.holder = normalizeHolder(patch.holder);
  if (typeof patch.pinned === 'boolean') target.pinned = patch.pinned;
  if (typeof patch.revoked === 'boolean') target.revoked = patch.revoked;
  target.updatedAt = Date.now();
  return target;
}

/**
 * 玩家手动将已办结的伏笔重新开启为未决状态。
 */
export function reopenThreadManually(state, threadId) {
  if (!state || !Array.isArray(state.threads)) return null;
  const target = state.threads.find((t) => t && t.id === threadId);
  if (!target) return null;
  target.resolvedAt = null;
  target.revoked = false;
  return target;
}
