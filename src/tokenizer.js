/**
 * 零依赖中英混合分词器：Intl.Segmenter 词粒度 + CJK 双字重叠切分（Bi-gram）兜底。
 *
 * 设计原因：
 * 文学叙事中经常出现复合词变体（例如原文写「青玉佩」「老当铺」，数章后玩家只提「玉佩」「当铺」）。
 * 单纯按词切分容易因粒度不一致漏召回；同时产出词粒度 token 与 CJK 双字滑窗 token，
 * 既能让完整词匹配在 BM25 IDF 下获得更高权重，又能保证局部字面线索 100% 可召回。
 */

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/u;
const CJK_RUN_RE = /[\u3400-\u9FFF\uF900-\uFAFF]{2,}/gu;
const ALNUM_RUN_RE = /[a-z0-9]+(?:['_-][a-z0-9]+)*/giu;

// 高频虚词表：仅过滤单字虚词，绝不过滤双字及以上实词，防止误伤人名或专有名词
const CJK_SINGLE_STOPWORDS = new Set([
  '的', '了', '着', '过', '是', '在', '有', '和', '与', '及', '或', '而', '但', '却',
  '把', '被', '让', '给', '向', '往', '从', '到', '对', '于', '也', '都', '就', '才',
  '又', '还', '很', '太', '更', '最', '不', '没', '别', '吗', '呢', '吧', '啊', '呀',
  '哦', '嗯', '哈', '这', '那', '哪', '个', '些', '里', '上', '下', '中', '我', '你',
  '他', '她', '它', '们', '自己',
]);

const EN_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'is', 'are', 'was', 'were', 'be', 'been', 'it', 'this', 'that', 'as', 'by',
]);

let sharedSegmenter = null;

function getSegmenter() {
  if (sharedSegmenter !== null) return sharedSegmenter;
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      sharedSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
      return sharedSegmenter;
    } catch {
      sharedSegmenter = false;
    }
  } else {
    sharedSegmenter = false;
  }
  return sharedSegmenter;
}

/**
 * 将文本切分为用于建立倒排索引或查询的标准化词项数组（保留词频，供 BM25 TF 计算）。
 *
 * @param {string} text
 * @param {{ forQuery?: boolean }} [options]
 * @returns {string[]}
 */
export function tokenizeText(text, options = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const normalized = text.normalize('NFKC').toLowerCase();
  const tokens = [];
  const segmenter = getSegmenter();

  if (segmenter) {
    for (const seg of segmenter.segment(normalized)) {
      if (!seg.isWordLike) continue;
      const word = seg.segment.trim();
      if (!word) continue;
      if (CJK_CHAR_RE.test(word)) {
        if (word.length === 1) {
          if (!CJK_SINGLE_STOPWORDS.has(word)) tokens.push(word);
        } else {
          tokens.push(word);
        }
      } else if (!EN_STOPWORDS.has(word) && word.length > 1) {
        tokens.push(word);
      } else if (/^\d+$/.test(word)) {
        tokens.push(word);
      }
    }
  } else {
    // 无 Intl.Segmenter 环境的兜底路径
    for (const match of normalized.matchAll(ALNUM_RUN_RE)) {
      const w = match[0];
      if (!EN_STOPWORDS.has(w)) tokens.push(w);
    }
  }

  // 叠加 CJK 连续汉字双字滑窗（Bi-gram）：若词分词器已单独产出了完全相同的双字词，查询态去重防权重翻倍
  const seenBigramsInQuery = new Set(options.forQuery ? tokens : []);
  for (const match of normalized.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (options.forQuery) {
        if (!seenBigramsInQuery.has(bigram)) {
          seenBigramsInQuery.add(bigram);
          tokens.push(bigram);
        }
      } else {
        tokens.push(bigram);
      }
    }
  }

  return tokens;
}

/**
 * 稳定轻量 FNV-1a 32 位哈希（十六进制），用于检测某楼层文本是否发生编辑。
 */
export function hashTextFnv1a(text) {
  const str = String(text ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
