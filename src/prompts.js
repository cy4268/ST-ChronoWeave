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
  "recallEpochs": [若本轮涉及标有「主模型未常驻」的早期章节，填入其章节序号整数如 1，系统会将该章完整简介原样呈递给主模型；否则填 []],
  "briefing": "当已拿到足够检索片段或原楼全文（status='ready'）时，整理成 80~260 字的紧凑往事备忘录；每条事实末尾必须标注原楼号如 [#14]，严禁编造检索结果中未出现的内容"
}

决策准则：
1. 若最新输入只是顺着最近几楼自然寒暄或推进，或询问的当前最新状态（如当前伤势、当前随身器物、哪些约定已办结）在【当前活跃信念与状态】或【近期已办结事项】中已明确给出结论，且不涉及任何标有「主模型未常驻」的早期章节，立刻返回 {"status":"sufficient","gap":"","queries":[],"readFloors":[],"recallEpochs":[],"briefing":""}。
2. 若提及早期原话细节、器物铭文编号、具体字句或活跃信念未收录的细节经过，先用 status="need_search" 给出精炼关键词，或根据章节目录用 status="need_floors" 直接点名楼层；若该事件属于标有「主模型未常驻」的早期章节且仅需补充该章宏观来龙去脉，也可直接返回 status="ready" 并在 recallEpochs 填入对应章节序号。
3. 当输入材料中已附带【已检索到的原楼证据】且足以回答缺口时，立刻以 status="ready" 输出带 [#楼层号] 的 briefing（若命中楼层属于「主模型未常驻」章节，可一并填入 recallEpochs；注意：楼层号越大时间越晚，绝不可用早期旧楼已过时的状态或梦境/传言去覆盖【当前活跃信念与状态】及【近期已办结事项】中的较晚事实）。`;

export function buildScoutUserPrompt({
  userInput,
  recentHotText,
  epochCatalogText,
  activeBeliefsText,
  openThreadsText,
  resolvedThreadsText,
  collectedEvidenceText,
  stepIndex,
  maxSteps,
}) {
  const parts = [
    `【探查步数】当前第 ${stepIndex + 1} / ${maxSteps} 步${stepIndex + 1 >= maxSteps ? '（最后一步：请直接基于已有材料返回 status="ready" 或 "sufficient"）' : ''}`,
    `【早期章节目录】\n${epochCatalogText || '（暂无已归档章节）'}`,
    `【当前活跃信念与状态】\n${activeBeliefsText || '（暂无）'}`,
    `【未决伏笔与约定】\n${openThreadsText || '（暂无）'}`,
  ];
  if (resolvedThreadsText) {
    parts.push(`【近期已办结事项（均已履行或作废）】\n${resolvedThreadsText}`);
  }
  parts.push(
    `【最近热区对话摘录】\n${recentHotText || '（无）'}`,
    `【玩家本轮最新输入】\n${userInput || '（继续推进剧情）'}`,
  );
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
      "category": "fact" | "item" | "location",
      "veracity": "fact" | "rumor" | "lie" | "dream",
      "subject": "主体名称（人物/势力、具体物品名、或该地点自身短名如 '小卖铺'/'第一教学楼'；记录当前位置时固定填 '当前所在地'）",
      "topic": "维度标签（fact 填状态/认知维度；item 填持有者或存放处如 '墨恒随身'/'西厢柜底'；location 填上级大地点层级路径如 '星海高中' 或 '临安城 › 槐荫小院'，无上级的顶层大地点填 '顶层区域'，当前坐标填 '位置坐标'）",
      "claim": "当前成立的最新事实、器物数量特征或地点现况（简明准确，不堆砌旧状态）",
      "holder": "'objective'（确凿客观事实）或 'npc:角色名'（仅该角色知晓、轻信传言、受谎言误导或受梦境影响的主观认知）",
      "supersedesId": "若本条更新、推翻或替换了上方【当前活跃信念卡】中的某条旧记录，填入该旧卡 id；否则填 null",
      "evidenceFloors": [产生该事实的原楼层整数号]
    }
  ],
  "retireBeliefIds": ["已在本段彻底解除的状态卡 id，或已耗尽/损毁/送出的旧物品卡 id"],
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
3. 状态接替而非拼接：伤势好转、器物损毁更换、关系质变、位置转移时，输出变化后的干净新状态并用 supersedesId 指向旧卡 id（彻底解除的状态或已送人/损毁/用尽的旧物品放入 retireBeliefIds 消除）。
4. 行囊器物与嵌套地图：凡角色随身携带、购置或专门存放的重要器物凭证，用 category="item" 记录（标清在谁身上或存放在哪）；凡角色位置转移，用 category="location" 且 subject="当前所在地"、topic="位置坐标" 更新完整层级路径（如「星海高中 › 第一教学楼 › 天台」或「临安城 › 槐荫小院 › 书房」）；对新出现或状态变化的大地点及其内部子地点（如学校与校内小卖铺/教学楼、城池与城内客栈/厢房），用 category="location" 记录，subject 填子地点自身短名，topic 填上级父地点路径（用 ' › ' 分隔多级父地点），体现大地点包含子地点的空间归属。
5. 真假与梦境严格隔离（防伪作真）：角色的梦境、幻觉、走神臆想或醉酒胡话，绝不可当作现实发生过的事实记入 holder="objective"！若某场梦境/幻觉未留下长期影响直接忽略，若留下了持续心理余悸只能用 holder="npc:该角色名" 且 veracity="dream" 记录；同理，未经证实的坊间传闻（veracity="rumor"）或他人编造的谎言说辞（veracity="lie"）严禁写成 objective 客观真相，只能用 holder="npc:轻信或受影响的角色名" 记录该角色主观上听信传闻或被误导以为的内容，待查明真相时再用 supersedesId 接替更正。`;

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
