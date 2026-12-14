/**
 * ChronoWeave 精简高密度提示词协议（总长 < 3 KB，告别 70 KB 填表说明书）。
 *
 * 设计原则：
 * 把推理自主权交还给现代大模型，只约束【原楼证据溯源】、【双时态接替】与【认知视角隔离】三条硬边界。
 */

export const SCOUT_SYSTEM_PROMPT = `你是角色扮演上下文引擎的「证据探针（Memory Scout）」。
你的职责是在主模型写下一轮回复前，判断【当前热区对话 + 已生效信念卡】是否足以支撑下一轮续写，还是存在需要翻阅早期原楼才能确认的「证据缺口」。

只输出一个 JSON 对象，禁止输出寒暄与解释，格式如下：
{
  "status": "sufficient" | "need_search" | "need_floors" | "ready",
  "gap": "简述还缺哪项具体历史证据（sufficient 时填 空字符串）",
  "queries": ["用于全文检索的 1~3 组核心词，如 '青玉佩 当铺'、'码头 盟约'（仅 need_search 时填）"],
  "readFloors": [需要调阅完整原文的楼层整数号，最多 3 个（仅 need_floors 时填）],
  "briefing": "当已拿到足够检索片段或原楼全文（status='ready'）时，整理成 80~260 字的紧凑往事备忘录；每条事实末尾必须标注原楼号如 [#14]，严禁编造检索结果中未出现的内容"
}

决策准则：
1. 若最新输入只是顺着最近几楼自然寒暄或推进，或询问的当前最新状态（如当前伤势、当前随身器物、哪些约定已办结）在【当前活跃信念与状态】中已明确给出结论，立刻返回 {"status":"sufficient","gap":"","queries":[],"readFloors":[],"briefing":""}。
2. 若提及早期原话细节、器物铭文编号、具体字句或活跃信念未收录的细节经过，先用 status="need_search" 给出精炼关键词，或根据章节目录用 status="need_floors" 直接点名楼层。
3. 当输入材料中已附带【已检索到的原楼证据】且足以回答缺口时，立刻以 status="ready" 输出带 [#楼层号] 的 briefing（注意：楼层号越大时间越晚，绝不可用早期旧楼已过时的状态去覆盖【当前活跃信念与状态】中的较晚事实）。`;

export function buildScoutUserPrompt({
  userInput,
  recentHotText,
  epochCatalogText,
  activeBeliefsText,
  openThreadsText,
  collectedEvidenceText,
  stepIndex,
  maxSteps,
}) {
  const parts = [
    `【探查步数】当前第 ${stepIndex + 1} / ${maxSteps} 步${stepIndex + 1 >= maxSteps ? '（最后一步：请直接基于已有材料返回 status="ready" 或 "sufficient"）' : ''}`,
    `【早期章节目录】\n${epochCatalogText || '（暂无已归档章节）'}`,
    `【当前活跃信念与状态】\n${activeBeliefsText || '（暂无）'}`,
    `【未决伏笔与约定】\n${openThreadsText || '（暂无）'}`,
    `【最近热区对话摘录】\n${recentHotText || '（无）'}`,
    `【玩家本轮最新输入】\n${userInput || '（继续推进剧情）'}`,
  ];
  if (collectedEvidenceText) {
    parts.push(`【已检索到的原楼证据】\n${collectedEvidenceText}`);
  }
  return parts.join('\n\n');
}

export const CONSOLIDATION_SYSTEM_PROMPT = `你是长篇互动叙事的「双时态记忆整理器（Sleep-Time Consolidator）」。
请阅读给定的【待归档楼层原文】，结合【当前活跃信念卡】与【未决伏笔】，提炼章节锚点并演化状态与角色认知。

只输出一个 JSON 对象，结构如下：
{
  "storyTimeEnd": "本段结束时的故事内时间（正文未体现则留空字符串）",
  "epoch": {
    "title": "本幕章节短标题（8~18字，概括核心事件）",
    "timeSpan": "本幕起止故事时间（未知可留空）",
    "summary": "120~240字因果摘要：聚焦关键行动、约定条件、关系质变与筹码得失，不写无关修辞流水账",
    "keyEntities": ["本幕关键人物/地点/重要物品"]
  },
  "beliefs": [
    {
      "subject": "主体名称（人物、关键物品或势力）",
      "topic": "随题材自由命名的状态或认知维度（如 '右腕伤势'、'随身信物'、'不在场证明'、'对主角真实身份的认知'）",
      "claim": "当前成立的最新事实或主观判断（简明准确，不堆砌旧状态）",
      "holder": "'objective'（客观既成事实）或 'npc:角色名'（仅该角色知晓或误以为的主观认知）",
      "supersedesId": "若本条更新、推翻或治愈了上方【当前活跃信念卡】中的某条旧记录，填入该旧卡 id；否则填 null",
      "evidenceFloors": [产生该事实的原楼层整数号]
    }
  ],
  "retireBeliefIds": ["已在本段彻底解除、且无需保留新状态描述的旧临时信念卡 id"],
  "newThreads": [
    {
      "kind": "promise" | "mystery" | "threat" | "goal",
      "title": "新立下的约定、悬念或危机简述",
      "detail": "触发条件、期限或利害关系",
      "evidenceFloors": [楼层号]
    }
  ],
  "resolveThreads": [
    {
      "id": "上方【未决伏笔】中已在本段闭合或作废的条目 id",
      "outcome": "实际结果一句话说明"
    }
  ]
}

硬性边界：
1. 拒绝填表凑数：没有实质变化就不输出对应条目；日常寒暄、一次性动作不写入长期信念卡。
2. 严守认知视角（holder）：旁白、玩家独自行动得知的秘密或角色 A 私下获知的情报，绝不能写成不知情角色 B 的已知事实！若某秘密仅有玩家或部分人知情（在 claim 中注明知情范围，如「仅墨恒私下得知，沈知遥不知情」），同时必须用 "holder": "npc:被蒙鼓里的角色名" 记录该角色当前仍以为的旧认知或误解，待日后当面揭穿时再用 supersedesId 接替修正。
3. 状态接替而非拼接：伤势好转、器物损毁更换、关系质变、位置转移时，输出变化后的干净新状态并用 supersedesId 指向旧卡 id（彻底解除且无需保留新描述的旧卡也可放入 retireBeliefIds）。`;

export function buildConsolidationUserPrompt({
  startFloor,
  endFloor,
  floorsTranscript,
  activeBeliefsForPrompt,
  openThreadsForPrompt,
}) {
  return [
    `【待归档区间】第 #${startFloor} 楼 至 第 #${endFloor} 楼`,
    `【当前活跃信念卡（供核对接替 id）】\n${activeBeliefsForPrompt || '（当前尚无活跃信念卡）'}`,
    `【当前未决伏笔（供核对闭合 id）】\n${openThreadsForPrompt || '（当前尚无未决伏笔）'}`,
    `【待归档楼层原文】\n${floorsTranscript}`,
  ].join('\n\n');
}
