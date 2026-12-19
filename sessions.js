// ACP 会话池 v1.1.14-p1.1：多锚点楼层指纹 + @Depth 连续 system 世界书抗误判 + hide 滑窗继承 + ACP 实时模型列表被动同步
import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { AcpClient, DEFAULT_AGY_PATH, isAndroidPlatform, normalizeProxyUrl } from './acp.js';
import { MAX_DELTA_TOTAL_CHARS, planSystemSync } from './worldbook.js';

const PREFERRED_TOOL_TEXT_KEYS = ['response', 'content', 'text', 'output', 'reply', 'story', 'message'];
const OVERSIZED_PARA_LINE_DIFF_CHARS = 3000;
const MAX_DELTA_UNIT_CHUNK_CHARS = 4000;
// 复用会话时允许随本轮用户输入附带的尾部固定锚点总字数上限（覆盖卢克之光 231 字 + 尾部格式/CoT 规则，同时避免万字静态块重复刷屏）
const MAX_TAIL_ANCHOR_REPEAT_CHARS = 3500;
// 同一对话最多并存的不同模型底座轨道数（主模型 + 副模型救场各占一轨，互不顶掉缓存，超出自动淘汰最久未用轨）
const MAX_LANES_PER_CHAT = 2;

/**
 * 提取模型底座系列名（剥离思维档位后缀），使同系列调档共用会话，跨底座（如 neon <-> carbon / claude）自动分轨隔离保缓存。
 * @param {string} [model]
 * @returns {string}
 */
export function extractModelFamily(model) {
  const raw = String(model || 'default').trim().toLowerCase() || 'default';
  return raw.replace(/-(?:none|minimal|low|medium|high|xhigh|max)$/i, '') || raw;
}

function safePathSegment(str) {
  return String(str || 'default').replace(/[^a-z0-9._-]/gi, '_').slice(0, 64) || 'default';
}

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function decodeLiteralUnicodeEscapes(text) {
  return String(text || '').replace(/\\u([0-9a-fA-F]{4})/g, (m, hex) => {
    const code = parseInt(hex, 16);
    return code >= 0x20 ? String.fromCharCode(code) : m;
  });
}

/**
 * 归一化段落文本以忽略常见动态时间戳/秒数微变与字面量 `\uXXXX` 解码差异，避免因 `{{time}}` 或码点解码正则把旧设定/楼层误判为新内容。
 * @param {string} text
 */
function normalizeParagraphForFingerprint(text) {
  return decodeLiteralUnicodeEscapes(text)
    .replace(/\b\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\b/g, '<DATE>')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '<TIME>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 提取 AI 回复楼层的多锚点指纹集合 `{ coreHash, anchors }`：
 * - 同时索引剥离外围标签后的 `<story>` 纯正文句段指纹，以及剥除 `seeds` 后的 `<meow_FM>` / 摘要块指纹；
 * - 完美兼容喵喵电波（MoM / 砂糖 V4.6）等预设在刚生成（带 `<prologue>`）、浅楼层（`去八股正则` 删词 + 剥序言）、深楼层（`minDepth: 5` 整段删掉 `<story>` 只留 `<meow_FM>` 摘要）三次形态变换下的同一楼层识别，且跨楼层零碰撞。
 * @param {string} text
 * @returns {{ coreHash: string, anchors: string[] }}
 */
function extractFloorAnchors(text) {
  const decoded = decodeLiteralUnicodeEscapes(text);
  const anchors = new Set();

  // 1. 提取 `<meow_FM>` 电波摘要锚点（剥除 `seeds:` 以对齐 MoM `minDepth: 5` 伏笔剔除正则）
  const meowMatch = decoded.match(/<meow_FM\b[^>]*>([\s\S]*?)<\/meow_FM>/i);
  if (meowMatch) {
    const withoutSeeds = meowMatch[1]
      .replace(/seeds[:：][\s\S]*$/i, ' ')
      .replace(/<[^>]{1,200}>/g, ' ');
    const mn = normalizeParagraphForFingerprint(withoutSeeds);
    if (mn.length >= 16) {
      anchors.add(sha256Short(`meow|${mn.slice(0, 240)}`));
      const plotMatch = withoutSeeds.match(/plot[:：]\s*([^\r\n]+)/i);
      const serialMatch = withoutSeeds.match(/serial[:：]\s*([^\s\r\n]+)/i);
      if (plotMatch) {
        const serialTag = serialMatch ? serialMatch[1].trim() : '';
        const plotNorm = normalizeParagraphForFingerprint(plotMatch[1]);
        if (plotNorm.length >= 10) {
          anchors.add(sha256Short(`meowp|${serialTag}|${plotNorm.slice(0, 120)}`));
        }
      }
    }
  }

  // 2. 剥离思维链、序言、小剧场、选项、状态栏、角色表、变量更新、折叠块与代码块，提取纯净叙事核心指纹
  const stripped = decoded
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, ' ')
    .replace(/<thought\b[^>]*>[\s\S]*?<\/thought>/gi, ' ')
    .replace(/<cot\b[^>]*>[\s\S]*?<\/cot>/gi, ' ')
    .replace(/<pro[^>]{0,30}>[\s\S]*?<\/pro[^>]{0,30}>/gi, ' ')
    .replace(/<snow\b[^>]*>[\s\S]*?<\/snow>/gi, ' ')
    .replace(/<branches\b[^>]*>[\s\S]*?<\/branches>/gi, ' ')
    .replace(/<xuan\b[^>]*>[\s\S]*?<\/xuan>/gi, ' ')
    .replace(/<advice\b[^>]*>[\s\S]*?<\/advice>/gi, ' ')
    .replace(/<seeds\b[^>]*>[\s\S]*?<\/seeds>/gi, ' ')
    .replace(/<char_date\b[^>]*>[\s\S]*?<\/char_date>/gi, ' ')
    .replace(/<meow_FM\b[^>]*>[\s\S]*?<\/meow_FM>/gi, ' ')
    .replace(/<内部团建>[\s\S]*?<\/内部团建>/gi, ' ')
    .replace(
      /<(?:状态|动态|StatusBlock|UpdateVariable|finish|disclaimer)\b[^>]*>[\s\S]*?<\/(?:状态|动态|StatusBlock|UpdateVariable|finish|disclaimer)>/gi,
      ' ',
    )
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]{1,200}>/g, ' ');

  const normalized = normalizeParagraphForFingerprint(stripped);
  const basis =
    normalized.length > 0 ? normalized.slice(0, 240) : normalizeParagraphForFingerprint(decoded).slice(0, 240);
  const coreHash = sha256Short(basis);
  anchors.add(coreHash);

  // 3. 从 `<story>` 或纯净正文中抽样首/中/尾代表性长句锚点（抵抗 `去八股正则` 在局部句子删词导致的整段前缀漂移）
  const storyMatch = decoded.match(/<story\b[^>]*>([\s\S]*?)<\/story>/i);
  const proseSource = storyMatch
    ? storyMatch[1]
        .replace(/<(?:xuan|advice|状态|动态)\b[^>]*>[\s\S]*?<\/(?:xuan|advice|状态|动态)>/gi, ' ')
        .replace(
          /^[ \t]*@(?:立绘|章节|地点|场景|背景|登场|退场|离场|人物|情绪|身份|特效|幕字|音乐|BGM|配乐|环境音|背景音|音效|通讯)[^\r\n]*$/gmi,
          ' ',
        )
        .replace(/<[^>]{1,200}>/g, ' ')
    : stripped;
  const sentences = proseSource
    .split(/[。！？!?\r\n]+/)
    .map((s) => normalizeParagraphForFingerprint(s))
    .filter((s) => s.length >= 20 && !s.startsWith('@'));
  if (sentences.length > 0) {
    const picks = new Set([
      sentences[0],
      sentences[Math.floor(sentences.length / 2)],
      sentences[sentences.length - 1],
    ]);
    for (const s of picks) {
      anchors.add(sha256Short(`sent|${s.slice(0, 96)}`));
    }
  }

  return { coreHash, anchors: [...anchors] };
}

function anchorsOverlap(anchorsA, anchorsB) {
  if (!Array.isArray(anchorsA) || !Array.isArray(anchorsB) || anchorsA.length === 0 || anchorsB.length === 0) {
    return false;
  }
  return anchorsA.some((h) => anchorsB.includes(h));
}

function splitIntoParagraphs(text) {
  return String(text || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 8);
}

/**
 * 若段落是标准 Markdown 表格（含表头、分隔线与数据行），拆分为 `{ headerKey, headerLines, dataRows }`，
 * 使记忆表格/数据库插件（如 st-memory-enhancement）更新单行时仅增量发送「表头 + 新增/变更行」，
 * 避免每轮重复注入整张数千字大表并彻底突破超长单表体积上限。
 * @param {string} para
 * @returns {{ headerKey: string, headerLines: string[], dataRows: string[] } | null}
 */
function parseMarkdownTableParagraph(para) {
  const lines = String(para || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 3) return null;

  const isPipeRow = (line) => line.startsWith('|') && line.endsWith('|') && line.length >= 3;
  const isSeparatorRow = (line) =>
    isPipeRow(line) && /^\|[\s:|-]+\|$/.test(line) && line.includes('-');

  const sepIdx = lines.findIndex(isSeparatorRow);
  if (sepIdx < 1 || sepIdx > 4 || !isPipeRow(lines[sepIdx - 1])) {
    return null;
  }

  const headerLines = lines.slice(0, sepIdx + 1);
  const tailLines = lines.slice(sepIdx + 1);
  const dataRows = tailLines.filter(isPipeRow);
  if (dataRows.length === 0 || tailLines.length - dataRows.length > 1) {
    return null;
  }

  const headerKey = normalizeParagraphForFingerprint(headerLines.join('\n'));
  return { headerKey, headerLines, dataRows };
}

function makeTableRowFingerprint(headerKey, rowLine) {
  return sha256Short(`tblrow|${headerKey}|${normalizeParagraphForFingerprint(rowLine)}`);
}

function makeLineUnitFingerprint(lineUnit) {
  return sha256Short(`ln|${normalizeParagraphForFingerprint(lineUnit)}`);
}

/**
 * 将超长非表格段落按单换行 `\n`（及超长无换行单行硬切块）拆分为细粒度去重单元：
 * - 既能完整提取不用双换行 `\n\n` 分段的万字单条世界书（零截断、零丢失），
 * - 又能避免「数万字合并大预设里仅有 1 行随机宏微变」时把整块旧设定重复刷屏。
 * @param {string} para
 * @returns {string[]}
 */
function splitParagraphIntoLineUnits(para) {
  const rawLines = String(para || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 4);
  const units = [];
  for (const line of rawLines) {
    if (line.length <= MAX_DELTA_UNIT_CHUNK_CHARS) {
      units.push(line);
    } else {
      for (let pos = 0; pos < line.length; pos += MAX_DELTA_UNIT_CHUNK_CHARS) {
        const slice = line.slice(pos, pos + MAX_DELTA_UNIT_CHUNK_CHARS).trim();
        if (slice.length >= 4) units.push(slice);
      }
    }
  }
  return units;
}

/**
 * 为新建/重建会话初始化已知系统设定指纹集合（同时索引段落指纹、Markdown 表格行指纹及中长段落单行指纹）。
 * @param {string[]} systemSegments
 * @returns {Set<string>}
 */
function buildInitialKnownParagraphHashes(systemSegments) {
  const known = new Set();
  for (const seg of systemSegments || []) {
    for (const para of splitIntoParagraphs(seg)) {
      known.add(sha256Short(normalizeParagraphForFingerprint(para)));
      const table = parseMarkdownTableParagraph(para);
      if (table) {
        for (const row of table.dataRows) {
          known.add(makeTableRowFingerprint(table.headerKey, row));
        }
      } else if (para.length >= 400) {
        for (const unit of splitParagraphIntoLineUnits(para)) {
          known.add(makeLineUnitFingerprint(unit));
        }
      }
    }
  }
  return known;
}

function longestCommonPrefixLength(a, b) {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) {
    i++;
  }
  return i;
}

/**
 * 将 OpenAI 消息中的 content（字符串、富文本数组、或输出封装型 tool_calls 参数）统一提取为纯文本。
 * @param {unknown} content
 * @param {Array<any>} [toolCalls]
 * @returns {string}
 */
export function extractTextContent(content, toolCalls = undefined) {
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
          return part.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  } else if (content !== null && content !== undefined) {
    text = String(content);
  }

  if (text.trim()) {
    return text;
  }

  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    const extracted = [];
    for (const tc of toolCalls) {
      const rawArgs = tc?.function?.arguments;
      if (typeof rawArgs !== 'string' || !rawArgs.trim()) continue;
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          let found = '';
          for (const key of PREFERRED_TOOL_TEXT_KEYS) {
            if (typeof parsed[key] === 'string' && parsed[key].trim()) {
              found = parsed[key];
              break;
            }
          }
          if (!found) {
            const stringVals = Object.values(parsed).filter((v) => typeof v === 'string' && v.trim());
            if (stringVals.length === 1) {
              found = stringVals[0];
            }
          }
          if (found) extracted.push(found);
        }
      } catch {
        // ignore
      }
    }
    if (extracted.length > 0) {
      return extracted.join('\n');
    }
  }

  return text;
}

/**
 * 判断从 `startIdx` 开始是否紧跟着主预设 Pre-History `system` 块（>= 2 条连续 system 或单条 >= 1200 字 system）。
 * 用于识别前置预设里的引导型 user/assistant（如砂糖 V4.0 的 ToolCall 引导、Izumi 的前置指南、三人逆行/浪潮的前置回应）。
 */
function hasPreHistorySystemClusterAt(items, startIdx) {
  if (startIdx >= items.length || items[startIdx].role !== 'system') return false;
  let count = 0;
  let chars = 0;
  for (let k = startIdx; k < items.length && items[k].role === 'system'; k++) {
    count += 1;
    chars += items[k].text.length;
    if ((count >= 2 && chars >= 300) || chars >= 1200) return true;
  }
  return false;
}

/**
 * 定位真实聊天记录 `chatHistory` 的起始下标（跳过前置预设区的 system 以及前置 user/assistant 引导块）。
 * @param {Array<{role: string, text: string}>} items
 * @returns {number}
 */
function findChatStartIndex(items) {
  let sysCharsSeen = 0;
  let nonSysSeen = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.role === 'system') {
      sysCharsSeen += item.text.length;
      continue;
    }
    if (item.role !== 'user' && item.role !== 'assistant') {
      continue;
    }

    // 仅在尚未跨过主预设块（前部 system 累计 < 2500 字且非 system 块 < 3 条）时检测是否为前置预设引导消息
    if (sysCharsSeen < 2500 && nonSysSeen < 3) {
      if (hasPreHistorySystemClusterAt(items, i + 1)) {
        nonSysSeen += 1;
        continue;
      }
      // 兼容 Izumi 等在最顶部放置 [assistant(接), user(指南)] 后紧接主预设 system 块的布局
      if (
        sysCharsSeen === 0 &&
        i === 0 &&
        i + 2 < items.length &&
        (items[i + 1].role === 'user' || items[i + 1].role === 'assistant') &&
        hasPreHistorySystemClusterAt(items, i + 2)
      ) {
        nonSysSeen += 1;
        continue;
      }
    }

    return i;
  }

  return items.length;
}

/**
 * 标记 `chatStartIdx` 之后哪些消息属于尾部 Post-History 区（Zone 3：如破限尾注、卢克之光定性声明、糖糖公司多段 CoT 预填、尾部 assistant 预填）。
 * @param {Array<{role: string, text: string}>} items
 * @param {number} chatStartIdx
 * @returns {boolean[]}
 */
function markPostHistoryFlags(items, chatStartIdx) {
  const flags = new Array(items.length).fill(false);
  if (chatStartIdx >= items.length) return flags;

  // 1. 查找真正的「Post-History system 屏障」：chatStartIdx 之后出现的连续 >= 2 条 system（或最末尾 system），
  //    且其后满足：
  //    (a) 不再存在 `user -> assistant -> user` 多轮历史交替；
  //    (b) 不再存在 `assistant -> user` 历史末楼交替（彻底兼容明日方舟 V2.1 等在 @Depth >= 2 插入多条连续 system 世界书的布局）；
  //    (c) 若前面尚未出现任何 chatHistory `user`（如开启了「去除历史用户消息」正则），其后不得仍有紧跟尾部 system 群的玩家 `user` 消息。
  let postBarrierIdx = -1;
  let seenUserBefore = items[chatStartIdx]?.role === 'user';
  for (let i = chatStartIdx + 1; i < items.length; i++) {
    if (items[i].role === 'user') {
      seenUserBefore = true;
      continue;
    }
    if (items[i].role !== 'system') continue;
    let runEnd = i;
    while (runEnd + 1 < items.length && items[runEnd + 1].role === 'system') {
      runEnd += 1;
    }
    const runLen = runEnd - i + 1;
    const isAtVeryTail = runEnd === items.length - 1;
    if (runLen >= 2 || isAtVeryTail) {
      let hasChatFloorPairAfter = false;
      let seenUserAfter = false;
      let seenAsstAfter = false;
      let seenAsstAfterUser = false;
      for (let m = runEnd + 1; m < items.length; m++) {
        if (items[m].role === 'user') {
          if (seenAsstAfter || seenAsstAfterUser) {
            hasChatFloorPairAfter = true;
            break;
          }
          seenUserAfter = true;
        } else if (items[m].role === 'assistant') {
          seenAsstAfter = true;
          if (seenUserAfter) {
            seenAsstAfterUser = true;
          }
        }
      }

      let hasMainSystemBarrierAfterSingleUser = false;
      if (!hasChatFloorPairAfter && seenUserAfter && !seenAsstAfter) {
        let sawUser = false;
        for (let m = runEnd + 1; m < items.length; m++) {
          if (items[m].role === 'user') {
            sawUser = true;
          } else if (sawUser && items[m].role === 'system') {
            const nextIsSys = m + 1 < items.length && items[m + 1].role === 'system';
            const sysAtTail = m === items.length - 1;
            if (
              (!seenUserBefore && (nextIsSys || sysAtTail)) ||
              (nextIsSys && m + 2 < items.length && items[m + 2].role === 'system')
            ) {
              hasMainSystemBarrierAfterSingleUser = true;
              break;
            }
          }
        }
      }

      if (!hasChatFloorPairAfter && !hasMainSystemBarrierAfterSingleUser) {
        postBarrierIdx = i;
        break;
      }
    }
    i = runEnd;
  }

  if (postBarrierIdx >= 0) {
    for (let i = postBarrierIdx; i < items.length; i++) {
      flags[i] = true;
    }
  }

  // 2. 仅当无 system 屏障（postBarrierIdx < 0）时，识别直接跟在 chatHistory 玩家消息末尾的「连续 >= 2 条 assistant 思维链/格式块」（如糖糖公司 V4.5）；
  //    要求前面已出现过至少一条 chatHistory user 消息，防止误伤「去除历史用户消息」正则产生的连续历史 assistant 楼层。
  if (postBarrierIdx < 0) {
    let seenChatUser = items[chatStartIdx]?.role === 'user';
    for (let i = chatStartIdx + 1; i < items.length; i++) {
      if (flags[i]) continue;
      if (items[i].role === 'user') {
        seenChatUser = true;
        continue;
      }
      if (items[i].role !== 'assistant') continue;
      let asstRunEnd = i;
      while (asstRunEnd + 1 < items.length && items[asstRunEnd + 1].role === 'assistant') {
        asstRunEnd += 1;
      }
      if (asstRunEnd > i && seenChatUser) {
        let hasLaterSingleAsst = false;
        for (let m = asstRunEnd + 1; m < items.length; m++) {
          if (items[m].role === 'assistant' && !flags[m]) {
            hasLaterSingleAsst = true;
            break;
          }
        }
        if (!hasLaterSingleAsst) {
          for (let m = i; m < items.length; m++) {
            flags[m] = true;
          }
          break;
        }
      }
      i = asstRunEnd;
    }
  }

  // 3. 最末尾若以 assistant 结尾（其后没有任何 user 消息），且前面已有至少一条 user 消息，则必为尾部预填（Prefill）
  let hasAnyChatUser = false;
  for (let i = chatStartIdx; i < items.length; i++) {
    if (items[i].role === 'user' && !flags[i]) {
      hasAnyChatUser = true;
      break;
    }
  }
  if (hasAnyChatUser) {
    for (let i = items.length - 1; i >= chatStartIdx; i--) {
      if (items[i].role === 'system') continue;
      if (items[i].role === 'assistant') {
        flags[i] = true;
      } else {
        break;
      }
    }
  }

  return flags;
}

/**
 * 用首个聊天楼层为无标识客户端生成候选键。复用前仍须核对实际历史。
 * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} messages
 * @returns {string}
 */
export function computeChatKey(messages) {
  const normalizedItems = [];
  for (const m of messages || []) {
    if (!m || m.role === 'tool') continue;
    const text = extractTextContent(m.content, m.tool_calls);
    if (!text) continue;
    normalizedItems.push({ role: String(m.role || ''), text });
  }

  if (normalizedItems.length === 0) {
    return sha256Short('empty');
  }

  const chatStartIdx = findChatStartIndex(normalizedItems);
  let openingGreetingSlice = '';
  let firstUserSlice = '';

  if (chatStartIdx < normalizedItems.length) {
    const firstChat = normalizedItems[chatStartIdx];
    if (firstChat.role === 'assistant') {
      openingGreetingSlice = normalizeParagraphForFingerprint(firstChat.text.slice(0, 384));
    } else if (firstChat.role === 'user') {
      firstUserSlice = normalizeParagraphForFingerprint(firstChat.text.slice(0, 256));
    }
  }

  if (openingGreetingSlice || firstUserSlice) {
    return sha256Short(`chat_v2|${openingGreetingSlice}|${firstUserSlice}`);
  }

  const first = normalizedItems[0];
  const fallbackSlice = normalizeParagraphForFingerprint(first.text.slice(0, 512));
  return sha256Short(`fallback_v2|${first.role}|${fallbackSlice}`);
}

/**
 * 三区结构化解析：将 `messages` 拆分为 Pre-History 预设、历史对话、本轮真实玩家输入与 Post-History 尾部锚点，
 * 保留可见历史、完整对话与系统设定摘要，分别用于核对续聊和重抽。
 * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} messages
 */
export function analyzeMessages(messages) {
  const rawItems = [];
  for (let i = 0; i < (messages || []).length; i++) {
    const msg = messages[i];
    if (!msg || msg.role === 'tool') continue;
    const role = String(msg.role || '');
    const text = extractTextContent(msg.content, msg.tool_calls);
    if (!text || !text.trim()) continue;
    rawItems.push({ role, text, number: i + 1 });
  }

  const chatStartIdx = findChatStartIndex(rawItems);
  const postFlags = markPostHistoryFlags(rawItems, chatStartIdx);

  // 在真实 chatHistory 区（chatStartIdx 之后且非 Post-History）寻找最后一条已完成的历史 assistant 回复楼层
  let lastChatAssistantIdx = -1;
  for (let i = rawItems.length - 1; i >= chatStartIdx; i--) {
    if (!postFlags[i] && rawItems[i].role === 'assistant') {
      lastChatAssistantIdx = i;
      break;
    }
  }

  const activeTurnStartIdx = lastChatAssistantIdx >= 0 ? lastChatAssistantIdx + 1 : chatStartIdx;

  const systemSegments = [];
  const preDialogueParts = [];
  const priorDialogueParts = [];
  const priorUserHashes = [];
  const chatAssistants = [];
  const chatAssistantHashes = [];
  const activePlayerParts = [];
  const activePromptParts = [];
  const nonSystemSeq = [];
  const dialogue = [];
  const history = [];
  const systemPositions = [];
  const layout = { input: [], system: [], prompt: [] };
  const initialDialogue = [];

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    const isPost = postFlags[i];

    if (item.role === 'system') {
      systemSegments.push(item.text);
      systemPositions.push([i, item.text]);
      layout.input.push(item.number + ' system');
      layout.system.push(item.number);
      continue;
    }

    if (item.role !== 'user' && item.role !== 'assistant') {
      continue;
    }

    layout.input.push(item.number + ' ' + item.role);
    if (i < activeTurnStartIdx) initialDialogue.push(item.number);
    else layout.prompt.push(item.number);
    const hash = sha256Short(normalizeParagraphForFingerprint(item.text));
    const point = {
      role: item.role,
      text: item.text,
      hash,
      isPostHistory: isPost,
      isPreHistory: i < chatStartIdx,
    };
    nonSystemSeq.push(point);
    if (!point.isPreHistory && !isPost) {
      dialogue.push(point);
      if (i < activeTurnStartIdx) history.push(point);
    }

    if (i >= chatStartIdx && !isPost && item.role === 'assistant') {
      const { coreHash, anchors } = extractFloorAnchors(item.text);
      point.anchors = anchors;
      chatAssistants.push({ hash, coreHash, anchors });
      chatAssistantHashes.push(hash);
    }

    if (i < chatStartIdx) {
      const label = item.role === 'assistant' ? 'Assistant' : 'User';
      preDialogueParts.push(`${label}: ${item.text}`);
    } else if (i < activeTurnStartIdx) {
      const label = item.role === 'assistant' ? 'Assistant' : 'User';
      priorDialogueParts.push(`${label}: ${item.text}`);
      if (item.role === 'user' && !isPost) {
        priorUserHashes.push(hash);
      }
    } else {
      activePromptParts.push(item.text);
      if (item.role === 'user' && !isPost) {
        activePlayerParts.push(item.text);
      }
    }
  }

  let promptBodyText = activePromptParts.join('\n\n');
  let playerUserText = activePlayerParts.join('\n\n');

  // 兜底：若极端情况下无任何 chatHistory 非 system 消息（如纯 system 请求或全在 pre 区）
  if (!promptBodyText && rawItems.length > 0) {
    const lastItem = rawItems[rawItems.length - 1];
    layout.prompt.push(lastItem.number);
    promptBodyText = lastItem.text;
    playerUserText = lastItem.text;
  }
  if (!playerUserText) {
    playerUserText = promptBodyText;
  }

  // 检测酒馆是否开启了 `Single user message`（把数万字全部压进唯一一条 user 消息，无任何 system）
  const isSingleMergedUserMessage =
    systemSegments.length === 0 && rawItems.length === 1 && promptBodyText.length > 4000;

  const systemBlocks = [];
  if (systemSegments.length > 0) {
    systemBlocks.push(systemSegments.join('\n'));
  }
  if (preDialogueParts.length > 0) {
    systemBlocks.push(`<preset_preamble>\n${preDialogueParts.join('\n\n')}\n</preset_preamble>`);
  }
  if (priorDialogueParts.length > 0) {
    systemBlocks.push(
      `<prior_conversation_history>\n${priorDialogueParts.join('\n\n')}\n</prior_conversation_history>`,
    );
  }
  const systemPrompt = systemBlocks.join('\n\n');
  layout.system = layout.system.concat(initialDialogue);
  // A fixed end instruction follows the newest user as the conversation grows.
  // Other positions are relative to the number of non-system messages before them.
  const nonSystemCount = rawItems.length - systemPositions.length;
  const systemSnapshot = systemPositions.map(([index, text], order) => {
    const before = index - order;
    return { position: before > 0 && before === nonSystemCount ? 'tail' : before, text };
  });

  return {
    userText: promptBodyText,
    playerUserText,
    userHash: sha256Short(normalizeParagraphForFingerprint(playerUserText)),
    systemSegments,
    systemSnapshot,
    layout,
    systemFingerprint: sha256Short(JSON.stringify(systemPositions)),
    systemPrompt,
    history,
    dialogue,
    priorUserHashes,
    chatAssistants,
    chatAssistantHashes,
    lastChatAssistantHash:
      chatAssistantHashes.length > 0 ? chatAssistantHashes[chatAssistantHashes.length - 1] : null,
    lastChatAssistantCoreHash:
      chatAssistants.length > 0 ? chatAssistants[chatAssistants.length - 1].coreHash : null,
    lastChatAssistantAnchors:
      chatAssistants.length > 0 ? chatAssistants[chatAssistants.length - 1].anchors : [],
    nonSystemSeq,
    isSingleMergedUserMessage,
  };
}

/**
 * The incoming history must end with the last generated answer. A hidden prefix
 * is fine if the entire visible suffix still matches, in order and by role.
 * Only scoped clients in relaxed mode may match assistant text after preset filters.
 */
export function didTimelineAdvance(entry, analyzed, { strict = false, end = analyzed.history.length } = {}) {
  const expected = entry?.completedDialogue;
  if (!expected || entry.lastTurnWasAborted || !end || end > expected.length) return false;
  for (let i = end - 1; i >= 0; i--) {
    const previous = expected[expected.length - end + i];
    const current = analyzed.history[i];
    if (current.role !== previous.role) return false;
    if (current.text === previous.text) continue;
    if (strict || !entry.scoped || current.role !== 'assistant' ||
        !anchorsOverlap(previous.anchors, current.anchors)) return false;
  }
  return true;
}

/**
 * 检测本轮请求是否为与上一轮序列 100% 一致的纯重 Roll（未删楼、未改玩家台词、且上一轮未中途停止）。
 */
export function isExactRerollRequest(entry, analyzed) {
  if (!entry?.hasCompletedAnyTurn || entry.lastTurnWasAborted ||
      entry.lastSystemFingerprint !== analyzed.systemFingerprint) {
    return false;
  }
  const prev = entry.prevNonSystemSeq;
  const curr = analyzed.nonSystemSeq;
  if (!Array.isArray(prev) || prev.length === 0 || prev.length !== curr.length) {
    return false;
  }
  for (let i = 0; i < prev.length; i++) {
    if (prev[i].role !== curr[i].role || prev[i].text !== curr[i].text) {
      return false;
    }
  }
  return true;
}

/** The caller has already verified the visible history and any intervening model turns. */
export function resolveReusedTurnDelta(entry, analyzed, missed = []) {
  if (isExactRerollRequest(entry, analyzed)) {
    return {
      isRegenerate: true,
      bridgedTurnsCount: 0,
      playerUserText: entry.lastPlayerUserText,
      promptBodyText: entry.lastPromptBodyText,
    };
  }

  const body = [];
  if (missed.length) {
    const lines = missed.map(x => `${x.role === 'assistant' ? 'Assistant' : 'User'}: ${x.text}`);
    body.push('[中间轮次剧情同步（请将以下对话视为已发生的正式剧情）]\n' + lines.join('\n\n'));
  }

  // Preserve short post-history instructions, but avoid repeating a long, unchanged tail.
  const current = analyzed.nonSystemSeq;
  const previous = entry.prevNonSystemSeq || [];
  let suffix = 0;
  let tailChars = 0;
  while (suffix < Math.min(current.length, previous.length)) {
    const item = current.at(-1 - suffix);
    const old = previous.at(-1 - suffix);
    if (!item.isPostHistory || !old.isPostHistory || item.role !== old.role || item.text !== old.text) break;
    tailChars += item.text.length + (suffix ? 2 : 0);
    suffix++;
  }
  let prompt = analyzed.userText;
  if (tailChars > MAX_TAIL_ANCHOR_REPEAT_CHARS && prompt.length > tailChars + 2) {
    prompt = prompt.slice(0, -tailChars - 2);
  }
  body.push(prompt);
  return {
    isRegenerate: false,
    bridgedTurnsCount: missed.filter(x => x.role === 'assistant').length,
    playerUserText: analyzed.playerUserText,
    promptBodyText: body.join('\n\n'),
  };
}

export function foldMessages(messages, hasLiveSession) {
  const analyzed = analyzeMessages(messages);
  if (hasLiveSession) {
    return { systemPrompt: '', userText: analyzed.userText };
  }
  return { systemPrompt: analyzed.systemPrompt, userText: analyzed.userText };
}

function turnFailureCode(result, signal) {
  if (result.timedOut || result.stopReason === 'timeout') return 'prompt_timeout';
  if (signal?.aborted || result.aborted || result.stopReason === 'cancelled') return 'prompt_cancelled';
  if (result.stopReason !== 'end_turn' && result.stopReason !== 'max_tokens') return 'incomplete_reply';
  if (!result.hasAssistantText || !result.text.trim()) return 'empty_reply';
  return null;
}

export class SessionPool {
  /**
   * @param {object} options
   * @param {string} [options.agyPath]
   * @param {string} options.workspacesRoot
   * @param {number} [options.idleTimeoutMs]
   * @param {number} [options.turnTimeoutMs]
   * @param {boolean} [options.includeThoughts]
   * @param {boolean} [options.autoRebuildOnEdit]
   * @param {boolean} [options.injectWorldbookDelta]
   * @param {'strict'|'legacy'} [options.worldbookMode]
   * @param {boolean} [options.useSandbox]
   * @param {string} [options.proxyUrl]
   * @param {(level: string, event: string, meta?: object) => void} [options.log]
   */
  constructor(options) {
    this.agyPath = options.agyPath || DEFAULT_AGY_PATH;
    this.workspacesRoot = options.workspacesRoot;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000;
    this.turnTimeoutMs = options.turnTimeoutMs ?? 300 * 1000;
    this.includeThoughts = Boolean(options.includeThoughts);
    // 有显式聊天标识时默认检查回退，无标识时始终检查。
    this.autoRebuildOnRewind = options.autoRebuildOnRewind !== false;
    // 可选复用完全相同的重抽请求。
    this.keepCacheOnReroll = Boolean(options.keepCacheOnReroll);
    // 默认关闭前文微变强制重建，防止酒馆深度注入（@Depth）与提示词正则误杀缓存
    this.autoRebuildOnEdit = Boolean(options.autoRebuildOnEdit);
    this.injectWorldbookDelta = options.injectWorldbookDelta !== false;
    this.worldbookMode = options.worldbookMode === 'legacy' ? 'legacy' : 'strict';
    // 安卓原生 Termux 非 Root 环境内核不支持 Linux User Namespace 沙箱，默认跳过避免首轮无效重试延迟（协议层仍 100% 拦截全部工具）
    this.useSandbox =
      options.useSandbox !== undefined
        ? Boolean(options.useSandbox) && (!isAndroidPlatform() || process.env.AGY_ACP_SANDBOX === '1')
        : !isAndroidPlatform();
    this.proxyUrl = normalizeProxyUrl(options.proxyUrl || '');
    this.onModelsDiscovered =
      typeof options.onModelsDiscovered === 'function' ? options.onModelsDiscovered : null;
    this.log = options.log || (() => {});

    /** @type {Map<string, any>} */
    this.sessions = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    this.chatQueues = new Map();
    /** @type {Promise<unknown>} */
    this.globalQueue = Promise.resolve();
    this.disposed = false;

    this.latestTier = null;
    /** @type {Array<{ts: string, code: string, message: string}>} */
    this.warnings = [];
    /** @type {Array<{ts: string, model: string, error: string}>} */
    this.recentErrors = [];
    this.lastTurnMetrics = null;
    this.lastUsageMetrics = null;
    this.totals = {
      requests: 0,
      reportedFields: {},
      usageTurns: 0,
      systemCharsSent: 0,
      promptCharsSent: 0,
      deltaChars: 0,
      turns: 0,
      failedTurns: 0,
      reusedTurns: 0,
      rebuiltTurns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      thoughtTokens: 0,
      totalTokens: 0,
      byModel: Object.create(null),
    };

    this.reapTimer = setInterval(() => {
      this.reapIdleSessions().catch((err) => {
        this.log('WARN', 'session_reap_error', { error: err.message });
      });
    }, 60_000);
    this.reapTimer.unref?.();
  }

  /**
   * 记录耗额诊断告警（去重保留最近 5 条，供前端面板直接提示用户优化设置）。
   * @param {string} code
   * @param {string} message
   */
  addWarning(code, message) {
    const existingIdx = this.warnings.findIndex((w) => w.code === code);
    const item = { ts: new Date().toISOString(), code, message };
    if (existingIdx >= 0) {
      this.warnings.splice(existingIdx, 1);
    }
    this.warnings.unshift(item);
    if (this.warnings.length > 5) {
      this.warnings.length = 5;
    }
  }

  clearWarnings() {
    this.warnings = [];
    this.recentErrors = [];
  }

  recordError(model, errMsg) {
    this.totals.failedTurns += 1;
    const cleaned = String(errMsg || 'unknown error')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 260);
    this.recentErrors.unshift({
      ts: new Date().toISOString(),
      model: String(model || 'default'),
      error: cleaned,
    });
    if (this.recentErrors.length > 5) {
      this.recentErrors.length = 5;
    }
  }

  /**
   * 运行期动态调整配置（无需重启 SillyTavern）。
   */
  updateConfig(patch = {}) {
    if (typeof patch.turnTimeoutSeconds === 'number' && Number.isFinite(patch.turnTimeoutSeconds)) {
      const clamped = Math.max(30, Math.min(900, Math.round(patch.turnTimeoutSeconds)));
      this.turnTimeoutMs = clamped * 1000;
    }
    if (typeof patch.includeThoughts === 'boolean') {
      this.includeThoughts = patch.includeThoughts;
      for (const entry of this.sessions.values()) {
        entry.client.includeThoughts = patch.includeThoughts;
      }
    }
    if (typeof patch.autoRebuildOnRewind === 'boolean') {
      this.autoRebuildOnRewind = patch.autoRebuildOnRewind;
    }
    if (typeof patch.keepCacheOnReroll === 'boolean') {
      this.keepCacheOnReroll = patch.keepCacheOnReroll;
    }
    if (typeof patch.autoRebuildOnEdit === 'boolean') {
      this.autoRebuildOnEdit = patch.autoRebuildOnEdit;
    }
    if (typeof patch.injectWorldbookDelta === 'boolean') {
      this.injectWorldbookDelta = patch.injectWorldbookDelta;
    }
    if (['strict', 'legacy'].includes(patch.worldbookMode)) {
      this.worldbookMode = patch.worldbookMode;
    }
    if (typeof patch.proxyUrl === 'string') {
      this.proxyUrl = normalizeProxyUrl(patch.proxyUrl);
    }
    this.log('INFO', 'session_pool_config_updated', {
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
      includeThoughts: this.includeThoughts,
      autoRebuildOnRewind: this.autoRebuildOnRewind,
      keepCacheOnReroll: this.keepCacheOnReroll,
      autoRebuildOnEdit: this.autoRebuildOnEdit,
      injectWorldbookDelta: this.injectWorldbookDelta,
      worldbookMode: this.worldbookMode,
      hasCustomProxy: Boolean(this.proxyUrl),
    });
  }

  /**
   * 手动重置指定 laneKey / chatKey 或全部活跃会话。
   * @param {string} [targetKey]
   */
  async resetSessions(targetKey = '') {
    return this.#runWithGlobalLock(async () => {
      const targets = [];
      if (targetKey) {
        for (const [key, entry] of this.sessions) {
          if (key === targetKey || entry.chatKey === targetKey) {
            this.sessions.delete(key);
            targets.push(entry);
          }
        }
      } else {
        for (const entry of this.sessions.values()) {
          targets.push(entry);
        }
        this.sessions.clear();
      }

      await Promise.allSettled(targets.map((entry) => entry.client.close()));
      this.log('INFO', 'sessions_reset', {
        target: targetKey || 'all',
        closedCount: targets.length,
      });
      return { closedCount: targets.length };
    });
  }

  runChatTurn({ messages, model, scope, onStart, onChunk, signal, validateReply }) {
    if (this.disposed) {
      return Promise.reject(new Error('SessionPool has been shut down'));
    }

    if (scope !== undefined && (typeof scope !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(scope))) {
      return Promise.reject(Object.assign(new Error('Invalid X-Agy-Scope'), { statusCode: 400, code: 'invalid_scope' }));
    }
    const analyzed = analyzeMessages(messages);
    // Resolve once. A scope never enters the legacy sliding-window matcher in either direction.
    const queueChatKey = scope
      ? 'scope-' + sha256Short(scope)
      : this.#resolveLegacyKey(computeChatKey(messages), analyzed);

    this.totals.requests += 1;
    const task = async () => {
      if (signal?.aborted) {
        return {
          chatKey: queueChatKey,
          text: '',
          stopReason: 'cancelled',
          finishReason: null,
          failureCode: 'prompt_cancelled',
          usage: null,
          timedOut: false,
          aborted: true,
          permissionDeniedCount: 0,
        };
      }

      return this.#runWithGlobalLock(() =>
        this.#executeTurn(queueChatKey, analyzed, model, { scoped: Boolean(scope), onStart, onChunk, signal, validateReply }),
      );
    };

    const prevChatChain = this.chatQueues.get(queueChatKey) || Promise.resolve();
    const nextChatChain = prevChatChain.then(task, task);
    const trackedChain = nextChatChain
      .catch(() => {})
      .finally(() => {
        if (this.chatQueues.get(queueChatKey) === trackedChain) {
          this.chatQueues.delete(queueChatKey);
        }
      });
    this.chatQueues.set(queueChatKey, trackedChain);

    return nextChatChain;
  }

  async reapIdleSessions() {
    if (this.disposed) return;
    const now = Date.now();
    const expired = [];

    for (const [laneKey, entry] of this.sessions) {
      if (!entry.busy && now - entry.lastActiveAt > this.idleTimeoutMs) {
        expired.push([laneKey, entry]);
      }
    }

    for (const [laneKey, entry] of expired) {
      if (this.sessions.get(laneKey) !== entry) continue;
      this.sessions.delete(laneKey);
      this.log('INFO', 'session_idle_reaped', {
        chatKey: entry.chatKey,
        laneKey,
        sessionId: entry.client.sessionId,
        idleMs: now - entry.lastActiveAt,
      });
      await entry.client.close();
    }
  }

  getStats() {
    const items = [];
    for (const [laneKey, entry] of this.sessions) {
      items.push({
        chatKey: entry.chatKey,
        laneKey,
        modelFamily: entry.modelFamily,
        sessionId: entry.client.sessionId,
        pid: entry.client.child?.pid ?? null,
        model: entry.client.currentModel,
        busy: entry.busy,
        turnCount: entry.turnCount,
        createdAt: new Date(entry.createdAt).toISOString(),
        lastActiveAt: new Date(entry.lastActiveAt).toISOString(),
        contextWindow: entry.client.contextWindow,
        lastUsage: entry.lastUsage || null,
        deferredChars: entry.deferredChars ?? 0,
      });
    }
    return {
      activeSessions: items.length,
      queuedChats: this.chatQueues.size,
      idleTimeoutMinutes: Math.round(this.idleTimeoutMs / 60_000),
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
      includeThoughts: this.includeThoughts,
      autoRebuildOnRewind: this.autoRebuildOnRewind,
      keepCacheOnReroll: this.keepCacheOnReroll,
      autoRebuildOnEdit: this.autoRebuildOnEdit,
      injectWorldbookDelta: this.injectWorldbookDelta,
      worldbookMode: this.worldbookMode,
      tier: this.latestTier,
      warnings: this.warnings,
      recentErrors: this.recentErrors,
      lastTurnMetrics: this.lastTurnMetrics,
      lastUsageMetrics: this.lastUsageMetrics,
      totals: this.totals,
      sessions: items,
    };
  }

  async closeAll() {
    this.disposed = true;
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }

    const entries = [...this.sessions.values()];
    this.sessions.clear();

    await Promise.allSettled(entries.map((entry) => entry.client.close()));
    this.log('INFO', 'session_pool_closed', { closedCount: entries.length });
  }

  #runWithGlobalLock(fn) {
    const next = this.globalQueue.then(fn, fn);
    this.globalQueue = next.catch(() => {});
    return next;
  }

  #recordTurn(model, usage, delivery) {
    const totals = this.totals;
    const key = model || 'default';
    const bucket = totals.byModel[key] ??= {
      turns: 0, usageTurns: 0, reportedFields: {}, inputTokens: 0, cachedReadTokens: 0,
      thoughtTokens: 0, outputTokens: 0, totalTokens: 0,
    };
    if (delivery.reused) totals.reusedTurns++;
    if (delivery.rebuilt) totals.rebuiltTurns++;
    totals.systemCharsSent += delivery.systemCharsSent;
    totals.promptCharsSent += delivery.promptCharsSent;
    totals.deltaChars += delivery.deltaChars;

    const input = usage?.inputTokens ?? null;
    const cached = usage?.cachedReadTokens ?? null;
    const output = usage?.outputTokens ?? null;
    const thought = usage?.thoughtTokens ?? null;
    const measured = input != null && cached != null && input + cached > 0;
    for (const counters of [totals, bucket]) {
      counters.turns++;
      if (!usage) continue;
      counters.usageTurns++;
      for (const field of ['inputTokens', 'outputTokens', 'cachedReadTokens', 'thoughtTokens', 'totalTokens']) {
        if (usage[field] == null) continue;
        counters[field] += usage[field];
        counters.reportedFields[field] = (counters.reportedFields[field] ?? 0) + 1;
      }
    }

    const metrics = {
      ts: new Date().toISOString(), turn: totals.turns, model: key, hasUsage: Boolean(usage),
      inputTokens: input, cachedReadTokens: cached, outputTokens: output, thoughtTokens: thought,
      totalTokens: usage?.totalTokens ?? null,
      cacheHitPercent: measured ? Math.round(cached * 1000 / (input + cached)) / 10 : null,
    };
    this.lastTurnMetrics = { ...metrics, ...delivery };
    if (usage) this.lastUsageMetrics = metrics;

    if (delivery.deferredChars) {
      this.addWarning('worldbook_delta_batched',
        `第 ${metrics.turn} 轮设定分批发送，完成时尚余 ${delivery.deferredChars.toLocaleString()} 字符。下一轮设定不变时继续补发。`);
    } else if (delivery.largeRebuild) {
      this.addWarning('worldbook_large_delta_rebuilt',
        `第 ${metrics.turn} 轮设定有大幅变更，已新建会话并加载完整设定和可见历史。`);
    }
    if (thought >= 5000 || output >= 10000) {
      this.addWarning('high_output_burn',
        `第 ${metrics.turn} 轮输出 ${output?.toLocaleString() ?? '未提供'} Token，思考 ${thought?.toLocaleString() ?? '未提供'} Token。可按需选择较低思考档位。`);
    }
  }

  #resolveLegacyKey(rawChatKey, analyzed) {
    const matches = new Set();
    for (const entry of this.sessions.values()) {
      if (entry.scoped || !entry.client.isAlive()) continue;
      if (entry.chatKey === rawChatKey) return rawChatKey;
      if (didTimelineAdvance(entry, analyzed, { strict: true })) matches.add(entry.chatKey);
    }
    // Ambiguous windows start in their own lane instead of picking the most recent chat.
    return matches.size === 1 ? matches.values().next().value : rawChatKey;
  }

  #matchHistory(entry, analyzed) {
    const strict = this.autoRebuildOnEdit;
    if (didTimelineAdvance(entry, analyzed, { strict })) return [];
    // Switching back to an earlier model: verify the latest lane and the boundary
    // at the earlier lane's real last reply before sending the intervening dialogue.
    const siblingMatches = [...this.sessions.values()].some(other =>
      other !== entry && other.chatKey === entry.chatKey && other.client.isAlive() &&
      didTimelineAdvance(other, analyzed, { strict }));
    if (!siblingMatches) return null;
    const limit = Math.min(entry.completedDialogue.length, analyzed.history.length - 1);
    for (let end = limit; end > 0; end--) {
      if (didTimelineAdvance(entry, analyzed, { strict, end })) return analyzed.history.slice(end);
    }
    return null;
  }

  /**
   * 纯只读规划本轮动态世界书/总结增量（两阶段提交第 1 阶段，绝不提前写入 `entry.knownParagraphHashes`）：
   * 1. 仅在实际发送且本轮生成成功后才由调用方提交 `hashesToCommit`，彻底修复超限跳过、中途停止或报错重试时设定永久丢失的问题（Issue #1）；
   * 2. 超长非表格单段（>3000 字）自动按单换行细粒度去重分块，Markdown 表格按变更行分块，不再一刀切丢弃超长单段；
   * 3. 单轮新增设定 <= 20000 字时直接当轮完整注入保缓存；> 20000 字时优先触发一次干净会话重建全量同步（若刚重建过仍连续超 20000 字则自动降级为分批限额注入，未发块不打标留待下轮补发）。
   */
  #planLegacyWorldbookDelta(entry, systemSegments) {
    const seenInPass = new Set();
    const zeroTextHashes = [];
    /** @type {Array<{ text: string, hashes: string[] }>} */
    const candidateBlocks = [];

    for (const seg of systemSegments) {
      for (const para of splitIntoParagraphs(seg)) {
        const fp = sha256Short(normalizeParagraphForFingerprint(para));
        if (entry.knownParagraphHashes.has(fp) || seenInPass.has(fp)) continue;
        seenInPass.add(fp);

        // 1) 标准 Markdown 记忆表格：仅抽取「表头 + 新增/变更行」，超大表自动按 8000 字切分子表块
        const table = parseMarkdownTableParagraph(para);
        if (table) {
          const changedRows = [];
          for (const row of table.dataRows) {
            const rowFp = makeTableRowFingerprint(table.headerKey, row);
            if (entry.knownParagraphHashes.has(rowFp) || seenInPass.has(rowFp)) continue;
            seenInPass.add(rowFp);
            changedRows.push({ row, rowFp });
          }
          if (changedRows.length === 0) {
            zeroTextHashes.push(fp);
            continue;
          }

          const headerPrefix = table.headerLines.join('\n');
          const maxTableChunkChars = MAX_DELTA_UNIT_CHUNK_CHARS * 2;
          const subTables = [];
          let curRows = [];
          let curLen = headerPrefix.length;

          for (const item of changedRows) {
            if (curRows.length > 0 && curLen + 1 + item.row.length > maxTableChunkChars) {
              subTables.push(curRows);
              curRows = [];
              curLen = headerPrefix.length;
            }
            curRows.push(item);
            curLen += 1 + item.row.length;
          }
          if (curRows.length > 0) subTables.push(curRows);

          for (let idx = 0; idx < subTables.length; idx++) {
            const chunkRows = subTables[idx];
            const hashes = chunkRows.map((r) => r.rowFp);
            if (idx === subTables.length - 1) {
              hashes.push(fp);
            }
            candidateBlocks.push({
              text: `${headerPrefix}\n${chunkRows.map((r) => r.row).join('\n')}`,
              hashes,
            });
          }
          continue;
        }

        // 2) 超长非表格段落（> 3000 字）：按单换行细粒度比对指纹并按 4000 字分块，既保住万字无空行世界书又防大预设微变刷屏
        if (para.length > OVERSIZED_PARA_LINE_DIFF_CHARS) {
          const units = splitParagraphIntoLineUnits(para);
          const freshUnits = [];
          for (const unit of units) {
            const uFp = makeLineUnitFingerprint(unit);
            if (entry.knownParagraphHashes.has(uFp) || seenInPass.has(uFp)) continue;
            seenInPass.add(uFp);
            freshUnits.push({ unit, uFp });
          }
          if (freshUnits.length === 0) {
            zeroTextHashes.push(fp);
            continue;
          }

          const subChunks = [];
          let curUnits = [];
          let curLen = 0;
          for (const item of freshUnits) {
            if (curUnits.length > 0 && curLen + 1 + item.unit.length > MAX_DELTA_UNIT_CHUNK_CHARS) {
              subChunks.push(curUnits);
              curUnits = [];
              curLen = 0;
            }
            curUnits.push(item);
            curLen += (curLen > 0 ? 1 : 0) + item.unit.length;
          }
          if (curUnits.length > 0) subChunks.push(curUnits);

          for (let idx = 0; idx < subChunks.length; idx++) {
            const grp = subChunks[idx];
            const hashes = grp.map((u) => u.uFp);
            if (idx === subChunks.length - 1) {
              hashes.push(fp);
            }
            candidateBlocks.push({
              text: grp.map((u) => u.unit).join('\n'),
              hashes,
            });
          }
          continue;
        }

        // 3) 常规段落（<= 3000 字）
        const hashes = [fp];
        if (para.length >= 400) {
          for (const unit of splitParagraphIntoLineUnits(para)) {
            hashes.push(makeLineUnitFingerprint(unit));
          }
        }
        candidateBlocks.push({ text: para, hashes });
      }
    }

    if (candidateBlocks.length === 0) {
      return {
        shouldRebuild: false,
        text: '',
        count: 0,
        rawTotalChars: 0,
        deferredCount: 0,
        deferredChars: 0,
        hashesToCommit: zeroTextHashes,
      };
    }

    const rawTotalChars = candidateBlocks.reduce((sum, b) => sum + b.text.length, 0);

    if (rawTotalChars > MAX_DELTA_TOTAL_CHARS) {
      if (!entry.justRebuiltForLargeWorldbook) {
        return {
          shouldRebuild: true,
          text: '',
          count: 0,
          rawTotalChars,
          deferredCount: candidateBlocks.length,
          deferredChars: rawTotalChars,
          hashesToCommit: [],
        };
      }

      // 防循环降级：若刚因大世界书重建过紧接着下一轮又产生 >20000 字新内容，改为按预算分批注入，未发块不记已知留待后续轮次继续补发
      const selected = [];
      let packedChars = 0;
      for (const block of candidateBlocks) {
        if (selected.length > 0 && packedChars + block.text.length > MAX_DELTA_TOTAL_CHARS) {
          break;
        }
        selected.push(block);
        packedChars += block.text.length;
      }
      const deferredBlocks = candidateBlocks.slice(selected.length);
      const deferredChars = deferredBlocks.reduce((sum, b) => sum + b.text.length, 0);

      return {
        shouldRebuild: false,
        text: selected.map((b) => b.text).join('\n\n'),
        count: selected.length,
        rawTotalChars,
        deferredCount: deferredBlocks.length,
        deferredChars,
        hashesToCommit: [...zeroTextHashes, ...selected.flatMap((b) => b.hashes)],
      };
    }

    return {
      shouldRebuild: false,
      text: candidateBlocks.map((b) => b.text).join('\n\n'),
      count: candidateBlocks.length,
      rawTotalChars,
      deferredCount: 0,
      deferredChars: 0,
      hashesToCommit: [...zeroTextHashes, ...candidateBlocks.flatMap((b) => b.hashes)],
    };
  }

  async #executeTurn(chatKey, analyzed, model, options) {
    const { scoped, onStart, onChunk, signal, validateReply } = options;
    if (signal?.aborted) {
      return {
        chatKey,
        text: '',
        stopReason: 'cancelled',
        finishReason: null,
        failureCode: 'prompt_cancelled',
        usage: null,
        timedOut: false,
        aborted: true,
        permissionDeniedCount: 0,
      };
    }

    const startedAt = Date.now();

    if (analyzed.isSingleMergedUserMessage) {
      this.addWarning(
        'single_user_postprocessing',
        '检测到酒馆将数万字设定合并成了单条 user 消息（无 system 分离），会严重破坏缓存并重复消耗额度！请到「插头图标 → 提示词后处理（Prompt Post-Processing）」改为 None 或 Merge contiguous roles。',
      );
    }

    const modelFamily = extractModelFamily(model);
    const laneKey = `${chatKey}::${modelFamily}`;

    let entry = this.sessions.get(laneKey);
    let rebuilt = false;

    if (entry && !entry.client.isAlive()) {
      this.sessions.delete(laneKey);
      entry = undefined;
    }

    // A partial or failed prompt may have changed the remote context. Never reuse it,
    // even if rewind detection is disabled or the caller kept the partial text.
    if (entry?.lastTurnWasAborted) {
      this.sessions.delete(laneKey);
      await entry.client.close();
      entry = undefined;
      rebuilt = true;
    }

    let missed = [];
    if (entry) {
      const exactReroll = isExactRerollRequest(entry, analyzed);
      const continuation = exactReroll ? null : this.#matchHistory(entry, analyzed);
      // Explicit scopes can opt out of rewind detection. Legacy callers have no
      // chat identity, so unverified history must never enter an existing session.
      const checkHistory = !scoped || this.autoRebuildOnRewind || this.autoRebuildOnEdit;
      if (checkHistory && continuation === null && !(exactReroll && this.keepCacheOnReroll)) {
        this.sessions.delete(laneKey);
        this.log('INFO', 'session_rebuilding_history_modified', {
          chatKey, laneKey, oldSessionId: entry.client.sessionId, exactReroll,
        });
        await entry.client.close();
        entry = undefined;
        rebuilt = true;
      } else {
        missed = continuation ?? [];
      }
    }

    // Capture configuration once. A live settings change must not relabel a turn already in flight.
    const syncMode = this.injectWorldbookDelta ? this.worldbookMode : 'off';
    let plannedDelta = null;
    let rebuiltForLargeWorldbook = false;
    let worldbookAction = syncMode === 'off' ? 'off' : 'initial';
    if (entry && syncMode !== 'off') {
      if (entry.syncMode !== syncMode) {
        plannedDelta = { shouldRebuild: true, action: 'mode-change' };
      } else if (syncMode === 'strict') {
        plannedDelta = planSystemSync(entry, analyzed.systemSnapshot);
      } else {
        plannedDelta = this.#planLegacyWorldbookDelta(entry, analyzed.systemSegments);
      }
      worldbookAction = plannedDelta.action ?? 'legacy';
      if (plannedDelta.shouldRebuild) {
        rebuiltForLargeWorldbook = Boolean(plannedDelta.large || plannedDelta.rawTotalChars > MAX_DELTA_TOTAL_CHARS);
        this.sessions.delete(laneKey);
        this.log('INFO', 'session_rebuilding_worldbook_change', {
          chatKey, laneKey, oldSessionId: entry.client.sessionId, worldbookAction, rebuiltForLargeWorldbook,
        });
        await entry.client.close();
        entry = undefined;
        plannedDelta = null;
        rebuilt = true;
      }
    }

    const reused = Boolean(entry);
    let initialFirstTurnUser = analyzed.userText;
    let systemCharsSent = 0;

    if (!entry) {
      // 同一 chatKey 下若已并存达到 MAX_LANES_PER_CHAT 条模型轨道，淘汰最久未使用的空闲轨道以控内存
      const siblingLanes = [];
      for (const [k, e] of this.sessions) {
        if (e.chatKey === chatKey && !e.busy) {
          siblingLanes.push([k, e]);
        }
      }
      if (siblingLanes.length >= MAX_LANES_PER_CHAT) {
        siblingLanes.sort((a, b) => a[1].lastActiveAt - b[1].lastActiveAt);
        const [evictKey, evictEntry] = siblingLanes[0];
        this.sessions.delete(evictKey);
        this.log('INFO', 'session_lane_lru_evicted', {
          chatKey,
          evictedLaneKey: evictKey,
          sessionId: evictEntry.client.sessionId,
        });
        await evictEntry.client.close();
      }

      const cwd = path.join(this.workspacesRoot, chatKey, safePathSegment(modelFamily));
      const client = new AcpClient({
        agyPath: this.agyPath,
        cwd,
        chatKey: laneKey,
        includeThoughts: this.includeThoughts,
        useSandbox: this.useSandbox,
        proxyUrl: this.proxyUrl,
        log: this.log,
      });

      // 若首轮遇到 Single user message 超长单消息，将前部设定剥入 systemPrompt 便于后续复用缓存
      let initialSystemPrompt = analyzed.systemPrompt;
      if (analyzed.isSingleMergedUserMessage && analyzed.userText.length > 4000) {
        const splitPos = analyzed.userText.lastIndexOf('\n\n', analyzed.userText.length - 400);
        if (splitPos > 2000) {
          analyzed.layout.system = analyzed.layout.prompt.slice();
          initialSystemPrompt = analyzed.userText.slice(0, splitPos);
          initialFirstTurnUser = analyzed.userText.slice(splitPos + 2);
        }
      }

      const createdEntry = {
        chatKey,
        scoped,
        laneKey,
        modelFamily,
        client,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        lastPlayerUserText: null,
        lastPromptBodyText: null,
        prevNonSystemSeq: null,
        lastRawSingleUserText: null,
        lastSystemFingerprint: null,
        completedDialogue: [],
        lastChatAssistantCount: 0,
        lastChatAssistantCoreHash: null,
        lastChatAssistantAnchors: [],
        lastGeneratedReplyCoreHash: null,
        lastGeneratedReplyAnchors: [],
        hasCompletedAnyTurn: false,
        lastTurnWasAborted: false,
        justRebuiltForLargeWorldbook: false,
        systemSnapshot: null,
        pendingWorldbook: null,
        // Bound diagnostic output for large imported histories. Keep both endpoints visible.
        initialLayout: Object.fromEntries(Object.entries(analyzed.layout).map(([key, items]) =>
          [key, items.length > 48 ? [...items.slice(0, 24), '…', ...items.slice(-24)] : items])),
        knownParagraphHashes: new Set(),
        turnCount: 0,
        busy: true,
        lastUsage: null,
      };

      const evictSelf = () => {
        if (this.sessions.get(laneKey) === createdEntry) {
          this.sessions.delete(laneKey);
          this.log('WARN', 'session_evicted_for_self_heal', {
            chatKey,
            laneKey,
            sessionId: client.sessionId,
          });
        }
      };

      client.on('exit', evictSelf);
      client.on('error', evictSelf);

      try {
        await client.start();
        await client.newSession({ systemPrompt: initialSystemPrompt });
        systemCharsSent = initialSystemPrompt.length;
      } catch (err) {
        if (err && typeof err === 'object' && !err.stderrHint && client.recentStderr) {
          err.stderrHint = client.recentStderr;
        }
        await client.close();
        if (this.useSandbox) {
          this.log('WARN', 'sandbox_unavailable_fallback', {
            chatKey,
            laneKey,
            error: err.message,
          });
          this.useSandbox = false;
          return this.#executeTurn(chatKey, analyzed, model, options);
        }
        this.recordError(model, err?.stderrHint ? `${err.message} | ${err.stderrHint}` : err?.message);
        throw err;
      }

      if (client.tier) {
        this.latestTier = client.tier;
      }
      if (this.onModelsDiscovered && Array.isArray(client.availableModels) && client.availableModels.length > 0) {
        try {
          this.onModelsDiscovered(client.availableModels);
        } catch {
          // ignore
        }
      }

      this.sessions.set(laneKey, createdEntry);
      entry = createdEntry;
    } else {
      entry.busy = true;
      entry.lastActiveAt = Date.now();
    }

    let isRegenerate = false;
    let bridgedTurnsCount = 0;
    let effectivePlayerUserText = analyzed.playerUserText;
    let promptBodyText = initialFirstTurnUser;

    if (reused) {
      const resolved = resolveReusedTurnDelta(entry, analyzed, missed);
      isRegenerate = resolved.isRegenerate;
      bridgedTurnsCount = resolved.bridgedTurnsCount || 0;
      effectivePlayerUserText = resolved.playerUserText;
      promptBodyText = resolved.promptBodyText;
    }

    if (isRegenerate) {
      this.log('INFO', 'session_regenerate_detected', {
        chatKey,
        laneKey,
        keepCacheOnReroll: this.keepCacheOnReroll,
        sessionId: entry.client.sessionId,
      });
    }
    if (bridgedTurnsCount > 0) {
      this.log('INFO', 'session_cross_model_bridged', {
        chatKey,
        laneKey,
        bridgedTurnsCount,
        sessionId: entry.client.sessionId,
      });
    }

    let promptText = promptBodyText;
    if (isRegenerate && reused && this.keepCacheOnReroll) {
      promptText =
        '[系统指令：玩家对上一轮生成的回复点击了重新生成（重Roll）。请将你刚才生成的上一版回复视为已作废草稿完全忽略，切勿认为玩家把同一句话重复说了第二遍，直接针对下方本轮输入换一个全新构思重新撰写回复。]\n\n' +
        promptText;
    }

    // 若用户在 Single user message 模式下连续对话，自动裁掉公共长前缀避免滚雪球重复发 8 万字
    if (
      reused &&
      analyzed.isSingleMergedUserMessage &&
      typeof entry.lastRawSingleUserText === 'string' &&
      entry.lastRawSingleUserText.length > 3000
    ) {
      const commonLen = longestCommonPrefixLength(entry.lastRawSingleUserText, analyzed.userText);
      if (commonLen > 3000 && commonLen < analyzed.userText.length) {
        promptText = analyzed.userText.slice(commonLen).trim() || analyzed.userText.slice(-2000);
      }
    }

    let deltaWorldbookCount = 0;
    if (reused && plannedDelta && plannedDelta.count > 0 && plannedDelta.text) {
      deltaWorldbookCount = plannedDelta.count;
      const label = plannedDelta.action === 'replace-batch'
        ? '动态世界书整体替换，撤销此前的动态设定。以下为新版第一批'
        : plannedDelta.action === 'continue' ? '接续上批动态世界书' : '补充设定/动态世界书';
      promptText = `[${label}]\n${plannedDelta.text}\n\n${promptText}`;
      this.log('INFO', 'session_worldbook_delta_injected', {
        chatKey,
        sessionId: entry.client.sessionId,
        deltaSegments: plannedDelta.count,
        deltaChars: plannedDelta.text.length,
        deferredChars: plannedDelta.deferredChars || 0,
      });
    }

    let promptStarted = false;
    try {
      const previousModel = entry.client.currentModel;
      const confirmedModel = model ? await entry.client.setModel(model) : previousModel;
      if (reused && previousModel && previousModel !== confirmedModel) {
        this.addWarning(
          'model_switch_cache_miss',
          `会话已从 ${previousModel} 切换到 ${confirmedModel}，本轮缓存命中率可能变化。`,
        );
      }

      if (typeof onStart === 'function') {
        onStart({
          chatKey,
          model: confirmedModel,
          sessionId: entry.client.sessionId,
          reused,
          rebuilt,
        });
      }

      promptStarted = true;
      const turnResult = await entry.client.prompt(promptText, {
        onChunk,
        timeoutMs: this.turnTimeoutMs,
        includeThoughts: this.includeThoughts,
        signal,
      });

      const result = {
        chatKey, laneKey, model: confirmedModel, sessionId: entry.client.sessionId,
        reused, rebuilt, ...turnResult,
      };
      const failureCode = turnFailureCode(turnResult, signal);
      if (failureCode) {
        entry.lastTurnWasAborted = true;
        this.recordError(confirmedModel, failureCode);
        this.log('WARN', 'session_turn_incomplete', {
          chatKey, laneKey, sessionId: entry.client.sessionId, failureCode, stopReason: turnResult.stopReason,
        });
        return { ...result, failureCode, finishReason: null };
      }
      // An invalid tool payload must not advance history or worldbook fingerprints either.
      validateReply?.(turnResult);

      const gen = extractFloorAnchors(turnResult.text);
      const pendingWorldbook = plannedDelta?.pending ?? null;
      const systemSnapshot = syncMode === 'strict' && !pendingWorldbook ? analyzed.systemSnapshot : null;
      let knownParagraphHashes;
      if (syncMode === 'legacy') {
        knownParagraphHashes = reused ? entry.knownParagraphHashes : buildInitialKnownParagraphHashes(analyzed.systemSegments);
        for (const hash of plannedDelta?.hashesToCommit ?? []) knownParagraphHashes.add(hash);
      } else {
        // Keep the diagnostic set limited to complete, delivered snapshots. Strict matching uses no hashes.
        knownParagraphHashes = worldbookAction === 'unchanged' ? entry.knownParagraphHashes
          : new Set((systemSnapshot ?? []).map(s => sha256Short(s.text)));
      }
      // All validation is complete. Publish only the last successful turn, with no await in between.
      Object.assign(entry, {
        hasCompletedAnyTurn: true,
        lastTurnWasAborted: false,
        turnCount: entry.turnCount + 1,
        lastChatAssistantCount: analyzed.chatAssistants.length,
        lastChatAssistantCoreHash: analyzed.lastChatAssistantCoreHash,
        lastChatAssistantAnchors: analyzed.lastChatAssistantAnchors,
        lastGeneratedReplyCoreHash: gen.coreHash,
        lastGeneratedReplyAnchors: gen.anchors,
        lastPlayerUserText: effectivePlayerUserText,
        lastPromptBodyText: promptBodyText,
        prevNonSystemSeq: analyzed.nonSystemSeq,
        lastRawSingleUserText: analyzed.isSingleMergedUserMessage ? analyzed.userText : null,
        lastSystemFingerprint: analyzed.systemFingerprint,
        completedDialogue: [
          ...analyzed.dialogue,
          { role: 'assistant', text: turnResult.text, anchors: gen.anchors },
        ],
        knownParagraphHashes, syncMode, systemSnapshot, pendingWorldbook,
        deferredChars: plannedDelta?.deferredChars ?? 0,
        justRebuiltForLargeWorldbook: rebuiltForLargeWorldbook || plannedDelta?.rawTotalChars > MAX_DELTA_TOTAL_CHARS,
        lastUsage: turnResult.usage,
      });

      const delivery = {
        worldbookAction, systemCharsSent, promptCharsSent: promptText.length,
        deltaChars: plannedDelta?.text?.length ?? 0, deferredChars: entry.deferredChars,
        largeRebuild: rebuiltForLargeWorldbook,
      };
      this.#recordTurn(confirmedModel, turnResult.usage, {
        reused, rebuilt, ...delivery, layout: entry.initialLayout,
      });

      this.log('INFO', 'session_turn_completed', {
        chatKey,
        laneKey,
        sessionId: entry.client.sessionId,
        reused,
        rebuilt,
        isRegenerate,
        bridgedTurnsCount,
        deltaWorldbookCount,
        model: confirmedModel,
        ...delivery,
        userChars: effectivePlayerUserText.length,
        replyChars: turnResult.text.length,
        permissionDeniedCount: turnResult.permissionDeniedCount || 0,
        stopReason: turnResult.stopReason,
        finishReason: turnResult.finishReason,
        durationMs: Date.now() - startedAt,
        usage: turnResult.usage,
      });

      return result;
    } catch (err) {
      // A rejected switch on a clean, established session did not send a prompt.
      if (promptStarted || !entry.hasCompletedAnyTurn) entry.lastTurnWasAborted = true;
      this.recordError(model, err?.stderrHint ? `${err.message} | ${err.stderrHint}` : err?.message);
      this.log('ERROR', 'session_turn_failed', {
        chatKey,
        laneKey,
        sessionId: entry.client.sessionId,
        reused,
        durationMs: Date.now() - startedAt,
        error: err.message,
      });
      if (!entry.client.isAlive()) {
        if (this.sessions.get(laneKey) === entry) {
          this.sessions.delete(laneKey);
        }
      }
      throw err;
    } finally {
      entry.busy = false;
      entry.lastActiveAt = Date.now();
    }
  }
}
