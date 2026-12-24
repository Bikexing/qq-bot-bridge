// QQ 官方机器人 · 表情/附件理解模块（纯函数，零第三方依赖）
//
// 能力边界（重要）：
//   1) 文字表情（Unicode emoji + QQ 文本表情码 [微笑] 等）→ 能检测、能归类情绪/意图；
//   2) 图片 / 表情包 / 文件 / 语音 / 视频（C2C 事件的 attachments）→ 只能“知道有”，
//      看不到任何画面/声音/文件内容；提示词里会明确要求模型不要假装看见。
//
// 本模块不读文件、不联网、不写日志，方便 node:test / 自建 test-emoji.mjs 直接单测。
// 由 bridge.mjs 在组装最后一条 user 消息时调用；是否注入由 shouldInjectEmojiHint()
// 按 config.emoji.scope 判断（默认只给云端 8083 路线开）。

export const MAX_EMOJI_HINT_CHARS = 200

// 情绪/意图标签：内部 key -> 中文展示名。
export const MOOD_LABELS = Object.freeze({
  happy: '开心',
  sad: '难过',
  angry: '生气',
  question: '疑问',
  praise: '赞',
  mock: '调侃',
  speechless: '无语',
  comfort: '求安慰',
  surprise: '惊讶',
  intimate: '亲昵',
  shy: '害羞',
  tired: '疲惫',
  disgust: '嫌弃',
  fear: '害怕',
  excited: '激动',
  thanks: '感谢',
  greeting: '问候',
  awkward: '尴尬',
  envy: '羡慕',
  other: '未归类',
})

// ---------------------------------------------------------------------------
// Unicode emoji 码表（按主情绪分组；多情绪/特例在 OVERRIDES 里覆盖）
// ---------------------------------------------------------------------------

const EMOJI_GROUPS = [
  ['happy', '😀😃😄😁😆😅😂🤣😊😇🙂😉😌😍🥰😘😋😛😝😜🤪😎🤩🥳😏😺😸😹😻😽🙌👏🎉🎊🥂🍻🍰🎂🌞🌈💯✅🍉'],
  ['sad', '😞😔😟😕🙁☹️😣😖😫😩😢😭💔🥀😿🍂'],
  ['angry', '😤😠😡🤬👿💢💥🗯️😾'],
  ['question', '🤔🤨🧐🤷❓❔🤷‍♂️🤷‍♀️'],
  ['praise', '👍👌🙌💯🔥⭐🌟🏆🥇🎖️👏'],
  ['mock', '😏😒🙄😬🤭🤫😜😝🤪👀🐶'],
  ['speechless', '😑😐😶🤐🤦💤😴'],
  ['comfort', '🥺🤗🫂🙏😢😭'],
  ['surprise', '😮😯😲😳🤯😱🙀'],
  ['intimate', '❤️🧡💛💚💙💜🖤🤍🤎💕💞💓💗💖💘💝😍🥰😘😚😙🫶🤝💋🌹💐'],
  ['shy', '☺️😳😖😊'],
  ['tired', '😴🥱😪🤤😵‍💫🥴😵'],
  ['disgust', '🤢🤮🤧🤒💩👎🤮'],
  ['fear', '😨😰😥😱😧☠️👻💀'],
  ['excited', '🤩🥳😆🎉🔥⚡💥🙌🎊'],
  ['thanks', '🙏🤝🙇🙇‍♂️🙇‍♀️'],
  ['greeting', '👋🙋🤚🫡🖖'],
  ['awkward', '😅😓😥😬🤐'],
  ['envy', '😒😔🥺'],
]

const EMOJI_OVERRIDES = {
  '😭': ['sad', 'comfort'],
  '😢': ['sad', 'comfort'],
  '🥺': ['comfort', 'sad'],
  '😅': ['awkward', 'speechless'],
  '🙏': ['thanks', 'comfort'],
  '❤️': ['intimate', 'happy'],
  '❤': ['intimate', 'happy'],
  '👍': ['praise'],
  '🔥': ['praise', 'excited'],
  '✨': ['happy'],
  '😂': ['happy'],
  '🤔': ['question'],
  '💔': ['sad'],
  '😡': ['angry'],
  '👏': ['praise'],
  '💯': ['praise'],
  '🎉': ['happy', 'excited'],
  '😏': ['mock', 'shy'],
  '🙄': ['mock', 'speechless'],
  '😬': ['awkward', 'speechless'],
  '😴': ['tired', 'speechless'],
  '😒': ['mock', 'disgust'],
}

export const EMOJI_MOODS = (() => {
  const table = Object.create(null)
  for (const [mood, chars] of EMOJI_GROUPS) {
    for (const ch of [...chars]) {
      // 组合序列里的 VS16 / ZWJ / 性别符号不是独立表情，别写进码表。
      if (['\uFE0F', '\u200D', '\u2640', '\u2642'].includes(ch)) continue
      if (!table[ch]) table[ch] = [mood]
    }
  }
  for (const [emoji, moods] of Object.entries(EMOJI_OVERRIDES)) table[emoji] = moods.slice()
  return Object.freeze(table)
})()

// 不带 VS16 也常被当表情用的 BMP 符号（RGI_Emoji 通常只匹配带 VS16 的写法）。
const BARE_BMP_EMOJI = new Set([
  '❤', '♥', '☺', '☹', '☠', '❣', '✌', '✋', '✊', '✍', '☝', '☘', '☕', '⚡', '⚽', '⚾',
  '⛄', '⛅', '⛎', '⛔', '⛪', '⛲', '⛳', '⛵', '⛺', '⛽', '✅', '❌', '❎', '❓', '❔', '❕',
  '❗', '➕', '➖', '➗', '➡', '⬅', '⬆', '⬇', '⭐', '⭕', '〰', '㊗', '㊙',
])

// RGI_Emoji（Unicode 15.1，Node 24 的 v 标志支持整段匹配：ZWJ 家庭/肤色/旗帜都算 1 个）。
const RGI_EMOJI_RE = (() => {
  try {
    return new RegExp('\\p{RGI_Emoji}', 'gv')
  } catch {
    return null
  }
})()

// 老 Node 回退：按 Extended_Pictographic 粗匹配（本仓库目标 Node 24，正常走上面）。
const FALLBACK_EMOJI_RE = /[\u{1F1E6}-\u{1F1FF}]{2}|[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}](?:\uFE0F|[\u{1F3FB}-\u{1F3FF}])?(?:\u200D[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}](?:\uFE0F|[\u{1F3FB}-\u{1F3FF}])?)*|[0-9#*]\uFE0F?\u20E3/gu

function emojiRegex() {
  return RGI_EMOJI_RE || FALLBACK_EMOJI_RE
}

// ---------------------------------------------------------------------------
// QQ 文本表情码（[微笑] [doge] …）；覆盖 60~120 个常见码。
// ---------------------------------------------------------------------------

export const QQ_FACE_CODES = Object.freeze([
  { code: '[微笑]', moods: ['happy'] },
  { code: '[撇嘴]', moods: ['disgust'] },
  { code: '[色]', moods: ['intimate'] },
  { code: '[发呆]', moods: ['speechless'] },
  { code: '[得意]', moods: ['happy'] },
  { code: '[流泪]', moods: ['sad'] },
  { code: '[害羞]', moods: ['shy'] },
  { code: '[闭嘴]', moods: ['speechless'] },
  { code: '[睡]', moods: ['tired'] },
  { code: '[大哭]', moods: ['sad'] },
  { code: '[尴尬]', moods: ['awkward'] },
  { code: '[发怒]', moods: ['angry'] },
  { code: '[调皮]', moods: ['happy'] },
  { code: '[呲牙]', moods: ['happy'] },
  { code: '[惊讶]', moods: ['surprise'] },
  { code: '[难过]', moods: ['sad'] },
  { code: '[酷]', moods: ['happy'] },
  { code: '[冷汗]', moods: ['awkward'] },
  { code: '[抓狂]', moods: ['angry'] },
  { code: '[吐]', moods: ['disgust'] },
  { code: '[偷笑]', moods: ['mock'] },
  { code: '[可爱]', moods: ['happy'] },
  { code: '[白眼]', moods: ['disgust', 'mock'] },
  { code: '[傲慢]', moods: ['mock'] },
  { code: '[困]', moods: ['tired'] },
  { code: '[惊恐]', moods: ['fear'] },
  { code: '[流汗]', moods: ['awkward'] },
  { code: '[憨笑]', moods: ['happy'] },
  { code: '[悠闲]', moods: ['happy'] },
  { code: '[奋斗]', moods: ['excited'] },
  { code: '[咒骂]', moods: ['angry'] },
  { code: '[疑问]', moods: ['question'] },
  { code: '[嘘]', moods: ['speechless'] },
  { code: '[晕]', moods: ['speechless'] },
  { code: '[衰]', moods: ['sad'] },
  { code: '[骷髅]', moods: ['fear'] },
  { code: '[敲打]', moods: ['angry'] },
  { code: '[再见]', moods: ['greeting'] },
  { code: '[擦汗]', moods: ['awkward'] },
  { code: '[抠鼻]', moods: ['mock'] },
  { code: '[鼓掌]', moods: ['praise'] },
  { code: '[坏笑]', moods: ['mock'] },
  { code: '[哈欠]', moods: ['tired'] },
  { code: '[鄙视]', moods: ['disgust'] },
  { code: '[委屈]', moods: ['comfort'] },
  { code: '[快哭了]', moods: ['comfort'] },
  { code: '[阴险]', moods: ['mock'] },
  { code: '[亲亲]', moods: ['intimate'] },
  { code: '[吓]', moods: ['fear'] },
  { code: '[可怜]', moods: ['comfort'] },
  { code: '[西瓜]', moods: ['happy'] },
  { code: '[啤酒]', moods: ['happy'] },
  { code: '[咖啡]', moods: ['happy'] },
  { code: '[饭]', moods: ['happy'] },
  { code: '[猪头]', moods: ['mock'] },
  { code: '[玫瑰]', moods: ['intimate'] },
  { code: '[示爱]', moods: ['intimate'] },
  { code: '[爱心]', moods: ['intimate'] },
  { code: '[心碎]', moods: ['sad'] },
  { code: '[蛋糕]', moods: ['happy'] },
  { code: '[闪电]', moods: ['excited'] },
  { code: '[炸弹]', moods: ['angry'] },
  { code: '[刀]', moods: ['angry'] },
  { code: '[便便]', moods: ['disgust'] },
  { code: '[礼物]', moods: ['happy'] },
  { code: '[拥抱]', moods: ['intimate'] },
  { code: '[强]', moods: ['praise'] },
  { code: '[弱]', moods: ['mock'] },
  { code: '[握手]', moods: ['greeting'] },
  { code: '[胜利]', moods: ['praise'] },
  { code: '[抱拳]', moods: ['thanks'] },
  { code: '[拳头]', moods: ['praise'] },
  { code: '[差劲]', moods: ['disgust'] },
  { code: '[爱你]', moods: ['intimate'] },
  { code: '[OK]', moods: ['praise'] },
  { code: '[飞吻]', moods: ['intimate'] },
  { code: '[发抖]', moods: ['fear'] },
  { code: '[转圈]', moods: ['excited'] },
  { code: '[磕头]', moods: ['thanks'] },
  { code: '[挥手]', moods: ['greeting'] },
  { code: '[激动]', moods: ['excited'] },
  { code: '[捂脸]', moods: ['awkward'] },
  { code: '[机智]', moods: ['praise'] },
  { code: '[耶]', moods: ['happy'] },
  { code: '[吃瓜]', moods: ['mock'] },
  { code: '[加油]', moods: ['excited'] },
  { code: '[汗]', moods: ['awkward'] },
  { code: '[天啊]', moods: ['surprise'] },
  { code: '[Emm]', moods: ['speechless'] },
  { code: '[社会社会]', moods: ['mock'] },
  { code: '[旺柴]', moods: ['mock'] },
  { code: '[好的]', moods: ['praise'] },
  { code: '[打脸]', moods: ['mock'] },
  { code: '[哇]', moods: ['surprise'] },
  { code: '[翻白眼]', moods: ['disgust'] },
  { code: '[666]', moods: ['praise'] },
  { code: '[让我看看]', moods: ['question'] },
  { code: '[叹气]', moods: ['tired'] },
  { code: '[苦涩]', moods: ['sad'] },
  { code: '[裂开]', moods: ['sad'] },
  { code: '[doge]', moods: ['mock'] },
  { code: '[喵喵]', moods: ['intimate'] },
  { code: '[汪汪]', moods: ['happy'] },
  { code: '[破涕为笑]', moods: ['happy'] },
  { code: '[无语]', moods: ['speechless'] },
  { code: '[求抱抱]', moods: ['comfort'] },
  { code: '[抱抱]', moods: ['intimate'] },
  { code: '[贴贴]', moods: ['intimate'] },
  { code: '[摸摸]', moods: ['comfort'] },
  { code: '[震惊]', moods: ['surprise'] },
  { code: '[牛]', moods: ['praise'] },
  { code: '[棒]', moods: ['praise'] },
  { code: '[赞]', moods: ['praise'] },
  { code: '[谢谢]', moods: ['thanks'] },
  { code: '[你好]', moods: ['greeting'] },
  { code: '[拜拜]', moods: ['greeting'] },
  { code: '[晚安]', moods: ['greeting'] },
  { code: '[早安]', moods: ['greeting'] },
])

const QQ_CODE_MOODS = (() => {
  const map = new Map()
  for (const item of QQ_FACE_CODES) map.set(item.code.toLowerCase(), item.moods.slice())
  return map
})()

const QQ_CODE_RE = /\[([^[\]\r\n]{1,12})\]/gu

// ---------------------------------------------------------------------------
// 检测
// ---------------------------------------------------------------------------

function moodLabel(mood) {
  return MOOD_LABELS[mood] || MOOD_LABELS.other
}

function moodsForUnicode(text) {
  if (EMOJI_MOODS[text]) return EMOJI_MOODS[text].slice()
  const stripped = String(text).replace(/\uFE0F/gu, '')
  if (EMOJI_MOODS[stripped]) return EMOJI_MOODS[stripped].slice()
  const noModifier = stripped.replace(/[\u{1F3FB}-\u{1F3FF}]/gu, '')
  if (EMOJI_MOODS[noModifier]) return EMOJI_MOODS[noModifier].slice()
  if (/^[\u{1F1E6}-\u{1F1FF}]{2}$/u.test(stripped)) return ['greeting']
  if (stripped.includes('\u200D')) return ['intimate']
  const first = [...noModifier][0]
  if (first && EMOJI_MOODS[first]) return EMOJI_MOODS[first].slice()
  return ['other']
}

function addHit(hits, text, kind, index, trailing, moods) {
  const key = `${kind}:${text}`
  const previous = hits.get(key)
  if (previous) {
    previous.count += 1
    previous.trailing = previous.trailing || trailing
    return
  }
  hits.set(key, {
    text,
    kind,
    moods: moods.slice(),
    count: 1,
    index,
    trailing,
  })
}

function addMoodCounts(target, moods, weight) {
  for (const mood of moods) {
    const label = moodLabel(mood)
    target[label] = (target[label] || 0) + weight
  }
}

// 检测文本里的 Unicode emoji 与 QQ 文本表情码；按出现顺序返回，同一种去重计数。
export function detectEmoji(text) {
  const source = String(text ?? '')
  const hits = new Map()
  const covered = new Uint8Array(source.length)

  if (source) {
    const regex = emojiRegex()
    regex.lastIndex = 0
    let match
    while ((match = regex.exec(source)) !== null) {
      const emoji = match[0]
      if (!emoji) continue
      for (let i = match.index; i < match.index + emoji.length; i += 1) covered[i] = 1
      const trailing = source.slice(match.index + emoji.length).trim() === ''
      addHit(hits, emoji, 'unicode', match.index, trailing, moodsForUnicode(emoji))
    }
  }

  // 不带 VS16 的 BMP 符号补齐（RGI 不匹配裸 ❤ / ☺ 这类写法）。
  if (source) {
    for (let i = 0; i < source.length; i += 1) {
      if (covered[i]) continue
      const ch = source[i]
      if (!BARE_BMP_EMOJI.has(ch)) continue
      const trailing = source.slice(i + 1).trim() === ''
      addHit(hits, ch, 'unicode', i, trailing, moodsForUnicode(ch))
    }
  }

  // QQ 文本表情码：[微笑] [doge] [OK] …（大小写不敏感，未收录的 [图片] 之类不误判）。
  if (source) {
    QQ_CODE_RE.lastIndex = 0
    let match
    while ((match = QQ_CODE_RE.exec(source)) !== null) {
      const code = match[0]
      const moods = QQ_CODE_MOODS.get(code.toLowerCase())
      if (!moods) continue
      const trailing = source.slice(match.index + code.length).trim() === ''
      addHit(hits, code, 'code', match.index, trailing, moods)
    }
  }

  const list = [...hits.values()].sort((a, b) => a.index - b.index)
  const moodCounts = {}
  for (const hit of list) addMoodCounts(moodCounts, hit.moods, hit.count)
  const total = list.reduce((sum, hit) => sum + hit.count, 0)
  const unicodeCount = list.filter((hit) => hit.kind === 'unicode').reduce((sum, hit) => sum + hit.count, 0)
  const codeCount = list.filter((hit) => hit.kind === 'code').reduce((sum, hit) => sum + hit.count, 0)

  return {
    total,
    unicodeCount,
    codeCount,
    hits: list,
    moods: moodCounts,
    empty: total === 0,
  }
}

function normalizeHits(input) {
  if (Array.isArray(input)) return input
  if (input && Array.isArray(input.hits)) return input.hits
  return []
}

function formatHit(hit) {
  const label = moodLabel(Array.isArray(hit.moods) ? hit.moods[0] : hit.mood)
  const times = Number(hit.count) > 1 ? `×${hit.count}` : ''
  return `${hit.text}${times}（${label}）`
}

// 把检测结果写成一句可读描述：
//   😭×2（难过）、👍（赞）；文末还跟了一个 [doge]（调侃）
export function describeEmoji(input) {
  const hits = normalizeHits(input).filter((hit) => hit && hit.text)
  if (hits.length === 0) return ''
  const trailing = hits.filter((hit) => hit.kind === 'code' && hit.trailing)
  const inline = hits.filter((hit) => !(hit.kind === 'code' && hit.trailing))
  const parts = inline.map(formatHit)
  if (trailing.length === 0) return parts.join('、')
  const trailingText = trailing.map(formatHit).join('、')
  const prefix = trailing.length > 1 ? '文末还跟了 ' : '文末还跟了一个 '
  if (parts.length === 0) return `${prefix}${trailingText}`
  return `${parts.join('、')}；${prefix}${trailingText}`
}

// ---------------------------------------------------------------------------
// 附件（图片/表情包/文件/语音/视频）：只能“知道有”，读不了内容
// ---------------------------------------------------------------------------

export const ATTACHMENT_KINDS = Object.freeze(['image', 'file', 'audio', 'video', 'other'])

function attachmentKind(item) {
  const contentType = String(
    (item && typeof item === 'object' ? (item.content_type ?? item.contentType ?? item.type) : item) ?? '',
  ).trim().toLowerCase()
  const filename = String(item && typeof item === 'object' ? (item.filename ?? item.name ?? '') : '').trim()
  if (contentType.startsWith('image/') || contentType === 'image') return 'image'
  if (contentType.startsWith('audio/') || ['audio', 'voice', 'record'].includes(contentType)) return 'audio'
  if (contentType.startsWith('video/') || contentType === 'video') return 'video'
  if (contentType.startsWith('file/') || contentType === 'file') return 'file'
  if (!contentType && filename) return 'file'
  if (!contentType) return 'other'
  return 'other'
}

// 解析 C2C 事件的 attachments；返回类型统计，不保留 url/任何凭据。
export function detectAttachments(attachments) {
  const list = Array.isArray(attachments) ? attachments : []
  const counts = { image: 0, file: 0, audio: 0, video: 0, other: 0 }
  const items = []
  for (const raw of list) {
    const kind = attachmentKind(raw)
    counts[kind] += 1
    const contentType = String(
      (raw && typeof raw === 'object' ? (raw.content_type ?? raw.contentType ?? raw.type) : raw) ?? '',
    ).trim()
    const filename = String(raw && typeof raw === 'object' ? (raw.filename ?? raw.name ?? '') : '').trim()
    items.push({ kind, contentType, filename })
  }
  const total = items.length
  return {
    total,
    items,
    counts,
    hasImage: counts.image > 0,
    empty: total === 0,
  }
}

function attachmentSentences(info, { leading = true, videoRead = false, videoPending = false } = {}) {
  const sentences = []
  const lead = leading ? '另外' : ''
  const push = (kind, text) => {
    if (info.counts[kind] > 0) sentences.push(`${lead}${text}`)
  }
  push('image', `老大发了 ${info.counts.image} 张图片/表情包（本鱼看不到画面内容），请自然回应，不要假装看见了细节。`)
  push('file', `老大发了 ${info.counts.file} 个文件（本鱼打不开，看不到内容），别假装读过。`)
  push('audio', `老大发了 ${info.counts.audio} 段语音（本鱼听不到声音），别假装听过。`)
  // 视频三态：videoRead=摘要已注入（改短句）；videoPending=异步分析中（占位已回、观后感稍后补发）；否则回退旧句。
  push('video', videoRead
    ? `老大发了 ${info.counts.video} 段视频（已用本地模型读过，摘要见下【视频理解】）。`
    : videoPending
      ? `老大发了 ${info.counts.video} 段视频（本鱼先收着，正在后台看，观后感稍后补发）。`
      : `老大发了 ${info.counts.video} 段视频（本鱼看不了画面），别假装看过。`)
  push('other', `老大发了 ${info.counts.other} 个附件（本鱼打不开，看不到内容），别假装看过。`)
  return sentences
}

// ---------------------------------------------------------------------------
// 提示行
// ---------------------------------------------------------------------------

function clampHint(text, maxLen) {
  const rawLimit = Number(maxLen)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.max(20, Math.min(MAX_EMOJI_HINT_CHARS, Math.floor(rawLimit)))
    : MAX_EMOJI_HINT_CHARS
  const chars = [...String(text ?? '')]
  if (chars.length <= limit) return chars.join('')
  return `${chars.slice(0, limit - 1).join('')}…`
}

// 生成一行可注入的提示；没有文字表情也没有附件时返回空串。
// 返回长度硬上限 200 字（maxLen 只能往下调，不能突破 200）。
export function buildEmojiHint({ text = '', attachments = [], maxLen = MAX_EMOJI_HINT_CHARS, videoHint = '', videoPending = false } = {}) {
  const emoji = detectEmoji(text)
  const attach = detectAttachments(attachments)
  if (emoji.total === 0 && attach.total === 0) return ''

  const sentences = []
  if (emoji.total > 0) {
    sentences.push(`【表情线索】老大这条消息带了：${describeEmoji(emoji.hits)}。请顺着这个情绪回，别只当没看见。`)
  }
  const attachLines = attachmentSentences(attach, {
    leading: emoji.total > 0,
    videoRead: Boolean(String(videoHint ?? '').trim()) && !videoPending,
    videoPending,
  })
  if (attachLines.length > 0) {
    if (emoji.total > 0) {
      sentences.push(attachLines.join(''))
    } else {
      sentences.push(`【附件线索】${attachLines.join('').replace(/^另外/u, '')}`)
    }
  }
  return clampHint(sentences.join(''), maxLen)
}

// ---------------------------------------------------------------------------
// 作用范围：config.emoji = { enabled, scope: 'cloud' | 'all' | 'off' }
// ---------------------------------------------------------------------------

export const EMOJI_SCOPES = Object.freeze(['cloud', 'all', 'off'])

// scope=cloud：routeName==='cloud' 或 baseURL 含 8083（线上 deepseek-flash 路线）。
// 本地 8081 路线不命中；scope=off / enabled=false / 未知 scope 一律不注入（失败即关）。
export function shouldInjectEmojiHint({ emoji, routeName = '', baseURL = '' } = {}) {
  const section = emoji && typeof emoji === 'object' ? emoji : {}
  const enabled = section.enabled === true
  const scope = String(section.scope ?? 'cloud').trim().toLowerCase()
  if (!enabled) return { enabled, scope, applies: false, reason: 'disabled' }
  if (scope === 'off') return { enabled, scope, applies: false, reason: 'scope_off' }
  if (scope === 'all') return { enabled, scope, applies: true, reason: 'scope_all' }
  if (scope === 'cloud') {
    const isCloud = String(routeName).toLowerCase() === 'cloud' || String(baseURL).includes('8083')
    return { enabled, scope, applies: isCloud, reason: isCloud ? 'cloud_route' : 'not_cloud_route' }
  }
  return { enabled, scope, applies: false, reason: 'unknown_scope' }
}

// 去重签名：只看“带了哪些表情/附件”，不看具体文字；同一用户连续相同签名只注入一次。
export function emojiSignature({ text = '', attachments = [] } = {}) {
  const emoji = detectEmoji(text)
  const attach = detectAttachments(attachments)
  if (emoji.total === 0 && attach.total === 0) return ''
  // 只看“带了哪些”，不看次数：😭 与 😭😭 视为同一组表情，避免连续多条重复啰嗦。
  const emojiParts = emoji.hits
    .map((hit) => {
      const value = hit.kind === 'code' ? hit.text.toLowerCase() : hit.text
      return `${hit.kind}:${value}`
    })
    .sort()
  const attachParts = ATTACHMENT_KINDS.filter((kind) => attach.counts[kind] > 0)
  return `${emojiParts.join('|')}#${attachParts.join('|')}`
}

// bridge 的去重判断：同一用户上一轮签名与这一轮相同 → 跳过注入（保留第一次那条）。
export function shouldSkipEmojiHint(previousSignature, signature) {
  return Boolean(previousSignature && signature && previousSignature === signature)
}

// 把提示行插到人设/硬性要求之后、最后一行「用户：…」之前（保持用户原话在最后）。
export function injectEmojiHint(messages, hint) {
  const text = String(hint ?? '').trim()
  if (!text || !Array.isArray(messages) || messages.length === 0) return messages
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user' || typeof last.content !== 'string') return messages
  const lines = last.content.split('\n')
  let userLine = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^\s*用户[：:]/u.test(lines[i])) {
      userLine = i
      break
    }
  }
  if (userLine < 0) return messages
  const recent = lines.slice(Math.max(0, userLine - 2), userLine).map((line) => line.trim())
  if (recent.includes(text)) return messages
  const nextLines = lines.slice()
  nextLines.splice(userLine, 0, text, '')
  return [...messages.slice(0, -1), { ...last, content: nextLines.join('\n') }]
}

// 供自测/文档统计用（不是必须的 API，但方便报告覆盖数量）。
export const EMOJI_COVERAGE = Object.freeze({
  unicode: Object.keys(EMOJI_MOODS).length,
  qqCodes: QQ_FACE_CODES.length,
})
