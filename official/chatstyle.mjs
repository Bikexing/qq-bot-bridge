#!/usr/bin/env node
// QQ 官方机器人 · 拟人化文本处理（v0.3.0：尖括号标记断句）
//   1) stripTrailingPeriods(text)：去掉「句尾的。」，其他标点（，？！…、；：及英文标点）原样保留；
//      不碰代码块内部、不碰 URL、不碰数字小数点（英文字符 . 一律不动）。
//   2) extractMarkedParts(text, {open, close, maxParts})：v0.3.0 主机制。模型用 < > 把每句括起来，
//      适配层只按 <...> 出现顺序提取；空段丢弃、每段去句尾「。」；标记外的散字覆盖率 ≥60% 时丢弃，
//      否则视为「模型没按格式」整体回退成 1 条原文（去标记 + 去句尾句号），绝不按标点瞎切。
//   3) splitMessage(text, {maxLen, maxParts, minPartChars})：v0.2.7 旧逻辑，mode="punct" 时保留可回滚。
//   4) planSplitReply({text, config, route})：按 mode 选「标记」或「标点」；仅 route=cloud 生效。
// 全部是纯函数（无 IO、无网络、无 state），便于直接单测。
// 说明：本文件只负责“怎么切/怎么去句号”，不发消息；发送（msg_seq 递增、随机间隔、首条失败回落）
//       由 bridge.mjs 的 deliverReplyParts() 负责。

export const CHAT_STYLE_DEFAULTS = Object.freeze({
  // 分句总开关；缺省关闭，只有 config.official.json 显式 replySplit.enabled=true 才生效。
  enabled: false,
  // 生效范围：仅联网 API（route=cloud）。local/kb/raw 一律不启用。
  scope: 'cloud',
  // v0.3.0：断句模式。marker（默认）= 只按模型输出的 <...> 标记拆；punct = 旧标点切句（可回滚）。
  mode: 'marker',
  markerOpen: '<',
  markerClose: '>',
  maxLen: 60,
  maxParts: 4,
  // 过短句（< 8 字）与下一句合并（仅 punct 模式）
  minPartChars: 8,
  // 逐条发送之间的随机间隔（像真人打字）
  delayMinMs: 300,
  delayMaxMs: 800,
})

// v0.3.0：标记段解析常量——单段最多 300 字（正则上限）、标记外散字覆盖率阈值 60%。
export const MAX_MARKER_CONTENT_CHARS = 300
export const MARKER_COVERAGE_THRESHOLD = 0.6

const BREAK_CHARS = '。！？!?…'
const CLOSERS = '”’"\'』」）)】]》»'

function toIntInRange(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const i = Math.floor(n)
  if (i < min || i > max) return fallback
  return i
}

// v0.3.0：标记符号合法化——1~2 个非空白字符；非法返回 null（由调用方回落默认并记 warning）。
function normalizeMarker(value) {
  if (value === undefined) return null
  const text = String(value).trim()
  const chars = [...text]
  if (chars.length < 1 || chars.length > 2) return null
  if (/[\s\u0000-\u001f]/u.test(text)) return null
  return text
}

/** 规范化 replySplit 配置（非法值回落默认 + warnings，不抛错）。 */
export function resolveReplySplit(source) {
  const raw = source && typeof source.replySplit === 'object' && source.replySplit !== null
    ? source.replySplit
    : {}
  const warnings = []
  const config = { ...CHAT_STYLE_DEFAULTS }
  config.enabled = raw.enabled === true

  if (raw.scope !== undefined) {
    const scope = String(raw.scope).trim().toLowerCase()
    if (scope === 'cloud') config.scope = 'cloud'
    else warnings.push(`replySplit.scope 只支持 "cloud"（当前: ${JSON.stringify(raw.scope)}），已按 cloud 处理`)
  }

  // v0.3.0：mode 只认 marker / punct；非法值回落 marker 并给 warning（不抛错）。
  if (raw.mode !== undefined) {
    const mode = String(raw.mode).trim().toLowerCase()
    if (mode === 'marker' || mode === 'punct') config.mode = mode
    else warnings.push(`replySplit.mode 只支持 "marker" / "punct"（当前: ${JSON.stringify(raw.mode)}），已按 marker 处理`)
  }

  // v0.3.0：标记符号。必须是 1~2 个字符、不含空白/换行，且两者不同；否则回落 <>。
  const markerOpen = normalizeMarker(raw.markerOpen)
  const markerClose = normalizeMarker(raw.markerClose)
  if (raw.markerOpen !== undefined && markerOpen === null) {
    warnings.push(`replySplit.markerOpen 需为 1~2 个非空白字符（当前: ${JSON.stringify(raw.markerOpen)}），已回落 "<"`)
  }
  if (raw.markerClose !== undefined && markerClose === null) {
    warnings.push(`replySplit.markerClose 需为 1~2 个非空白字符（当前: ${JSON.stringify(raw.markerClose)}），已回落 ">"`)
  }
  config.markerOpen = markerOpen ?? CHAT_STYLE_DEFAULTS.markerOpen
  config.markerClose = markerClose ?? CHAT_STYLE_DEFAULTS.markerClose
  if (config.markerOpen === config.markerClose) {
    warnings.push(`replySplit.markerOpen 与 markerClose 不能相同（当前都是 ${JSON.stringify(config.markerOpen)}），已回落 "<" / ">"`)
    config.markerOpen = CHAT_STYLE_DEFAULTS.markerOpen
    config.markerClose = CHAT_STYLE_DEFAULTS.markerClose
  }

  const maxLen = toIntInRange(raw.maxLen, config.maxLen, 10, 500)
  if (raw.maxLen !== undefined && maxLen !== Math.floor(Number(raw.maxLen))) {
    warnings.push(`replySplit.maxLen 需在 10~500（当前: ${JSON.stringify(raw.maxLen)}），已回落 ${CHAT_STYLE_DEFAULTS.maxLen}`)
  }
  config.maxLen = maxLen

  const maxParts = toIntInRange(raw.maxParts, config.maxParts, 1, 10)
  if (raw.maxParts !== undefined && maxParts !== Math.floor(Number(raw.maxParts))) {
    warnings.push(`replySplit.maxParts 需在 1~10（当前: ${JSON.stringify(raw.maxParts)}），已回落 ${CHAT_STYLE_DEFAULTS.maxParts}`)
  }
  config.maxParts = maxParts

  const minPartChars = toIntInRange(raw.minPartChars, config.minPartChars, 0, 40)
  if (raw.minPartChars !== undefined && minPartChars !== Math.floor(Number(raw.minPartChars))) {
    warnings.push(`replySplit.minPartChars 需在 0~40（当前: ${JSON.stringify(raw.minPartChars)}），已回落 ${CHAT_STYLE_DEFAULTS.minPartChars}`)
  }
  config.minPartChars = minPartChars

  const delayMinMs = toIntInRange(raw.delayMinMs, config.delayMinMs, 0, 5000)
  const delayMaxMs = toIntInRange(raw.delayMaxMs, config.delayMaxMs, 0, 5000)
  config.delayMinMs = Math.min(delayMinMs, delayMaxMs)
  config.delayMaxMs = Math.max(delayMinMs, delayMaxMs)

  return { config, warnings }
}

function charCount(text) {
  return [...String(text ?? '')].length
}

/**
 * 去掉行尾/串尾的「。」（含连续 。。），保留紧贴在句号后面的收尾引号/括号与行尾空白。
 * 不动：代码块（``` ~ ~ ~ 围栏）内部、英文字符 .（含数字小数点）、以及任何非 「。」 标点。
 */
export function stripTrailingPeriods(text) {
  const input = String(text ?? '')
  if (!input) return ''
  let inFence = false
  const lines = input.split('\n')
  const out = lines.map((line) => {
    const head = line.trimStart()
    const isFence = head.startsWith('```') || head.startsWith('~~~')
    if (isFence) {
      inFence = !inFence
      return line
    }
    if (inFence) return line
    const escaped = CLOSERS.replace(/[\\\]^]/g, '\\$&')
    const re = new RegExp(`([。]+)([${escaped}]*)([ \\t]*)$`, 'u')
    const next = line.replace(re, '$2$3')
    // 只在本行确实去掉句号时才收掉残留的行尾空白（没动过的行保持原样）
    return next === line ? line : next.replace(/[ \t]+$/u, '')
  })
  return out.join('\n')
}

// v0.3.0：把标记符号从文本里整体删掉（按字面量 split/join，不用正则，避免自定义符号转义出错）。
export function removeMarkers(text, open = CHAT_STYLE_DEFAULTS.markerOpen, close = CHAT_STYLE_DEFAULTS.markerClose) {
  let out = String(text ?? '')
  const o = String(open ?? '')
  const c = String(close ?? '')
  if (o) out = out.split(o).join('')
  if (c) out = out.split(c).join('')
  return out
}

function effectiveChars(text) {
  return [...String(text ?? '')].filter((ch) => !/\s/u.test(ch)).length
}

// 标记解析失败/覆盖率不足时的「整段原文」：去标记 + 去句尾句号 + trim。
function singleFromText(raw, open, close) {
  return stripTrailingPeriods(removeMarkers(raw, open, close)).trim()
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function escapeCharClass(text) {
  return String(text).replace(/[\\\]^\-]/gu, '\\$&')
}

/**
 * v0.3.0：从模型输出里按 <...> 提取逐条发送的片段（纯函数）。
 *   - 正则 open([^open+close\n]{1,300})close，按出现顺序提取；内容 trim()，空段丢弃，去句尾「。」；
 *   - 覆盖判定：标记段内容占「有效字符」（去掉空白后的码点数）≥ 60% → 丢弃标记外散字；
 *     否则视为「模型没按格式」→ 整段原文一条（去标记 + 去句尾句号），usedMarker=false；
 *   - 段数超过 maxParts 时，多出的全部并入最后一段。
 * @returns {{parts: string[], usedMarker: boolean}}
 */
export function extractMarkedParts(text, options = {}) {
  const raw = String(text ?? '')
  const open = String(options.open ?? CHAT_STYLE_DEFAULTS.markerOpen)
  const close = String(options.close ?? CHAT_STYLE_DEFAULTS.markerClose)
  const maxParts = toIntInRange(options.maxParts, CHAT_STYLE_DEFAULTS.maxParts, 1, 10)
  if (!raw.trim()) return { parts: [], usedMarker: false }
  if (!open || !close) {
    const single = singleFromText(raw, open, close)
    return { parts: single ? [single] : [], usedMarker: false }
  }

  // 先剔除「空标记」<>：正则要求内容 ≥1 字，空对会留在标记外把覆盖率拉低，这里直接忽略。
  const analysis = raw.split(`${open}${close}`).join('')
  const pattern = new RegExp(
    `${escapeRegExp(open)}([^${escapeCharClass(open + close)}\\n]{1,${MAX_MARKER_CONTENT_CHARS}})${escapeRegExp(close)}`,
    'gu',
  )
  const captures = []
  let covered = 0
  let outsideChars = 0
  let cursor = 0
  for (const match of analysis.matchAll(pattern)) {
    const index = Number(match.index) || 0
    outsideChars += effectiveChars(analysis.slice(cursor, index))
    cursor = index + String(match[0]).length
    const inner = String(match[1] ?? '').trim()
    covered += effectiveChars(inner)
    const cleaned = stripTrailingPeriods(inner).trim()
    if (cleaned) captures.push(cleaned)
  }
  outsideChars += effectiveChars(analysis.slice(cursor))

  // 覆盖率 = 标记段内容 /（标记段内容 + 标记外散字），分母不含标记符号本身。
  const effective = covered + outsideChars
  const ratio = effective > 0 ? covered / effective : 0
  if (captures.length === 0 || ratio < MARKER_COVERAGE_THRESHOLD) {
    const single = singleFromText(raw, open, close)
    return { parts: single ? [single] : [], usedMarker: false }
  }

  let parts = captures
  if (parts.length > maxParts) {
    parts = [...parts.slice(0, maxParts - 1), parts.slice(maxParts - 1).join('')]
  }
  return { parts, usedMarker: parts.length > 0 }
}

/** 把超长句按 ≤ maxLen 硬切：优先在 ，、；： 或空格处切，实在没有就按字数切。
 *  切点后紧跟标点时把标点留给前一段，避免出现「。」这种只剩标点的碎片（可能多出 1 字）。 */
export function hardWrap(text, maxLen = 60) {
  const chars = [...String(text ?? '')]
  const limit = Math.max(1, Math.floor(Number(maxLen) || 60))
  const chunks = []
  let rest = chars
  while (rest.length > limit) {
    let cut = -1
    for (let i = limit; i >= Math.floor(limit * 0.5); i -= 1) {
      if ('，,、；;：: \t'.includes(rest[i - 1])) { cut = i; break }
    }
    if (cut <= 0) cut = limit
    // 余下部分以断句/收尾标点开头时，把该标点并回前一段，别让标点单独成条
    while (cut < rest.length && '。！？!?…，,、；;：:”’"\'』」）)】]'.includes(rest[cut])) cut += 1
    chunks.push(rest.slice(0, cut).join('').trim())
    rest = rest.slice(cut)
  }
  const tail = rest.join('').trim()
  if (tail) chunks.push(tail)
  return chunks.filter(Boolean)
}

/**
 * 按句切分并按需合并：
 *   - 断句符：。！？!?…（连续标点如 ！？、…… 跟随前句）＋换行
 *   - 过短句（< minPartChars）与下一句合并（没有下一句则并入上一句）
 *   - 单条超过 maxLen 时按 hardWrap 再切
 *   - 超过 maxParts 条时，多出的全部并入最后一条
 * @returns {string[]} 切好的消息片段（不含空串；原文本为空时返回 []）
 */
export function splitMessage(text, options = {}) {
  const maxLen = toIntInRange(options.maxLen, CHAT_STYLE_DEFAULTS.maxLen, 10, 500)
  const maxParts = toIntInRange(options.maxParts, CHAT_STYLE_DEFAULTS.maxParts, 1, 10)
  const minPartChars = toIntInRange(options.minPartChars, CHAT_STYLE_DEFAULTS.minPartChars, 0, 40)
  const raw = String(text ?? '').replace(/\r\n?/g, '\n').trim()
  if (!raw) return []

  const sentences = []
  let buf = ''
  const pushBuf = () => {
    const clean = buf.trim()
    if (clean) sentences.push(clean)
    buf = ''
  }
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === '\n') {
      pushBuf()
      continue
    }
    buf += ch
    if (BREAK_CHARS.includes(ch)) {
      // 连续断句符（！？、…… 等）都归本句，避免把「？！」拆成两条
      while (i + 1 < raw.length && BREAK_CHARS.includes(raw[i + 1])) {
        i += 1
        buf += raw[i]
      }
      pushBuf()
    }
  }
  pushBuf()
  if (sentences.length === 0) return []

  // 过短句合并：贪心累加，直到当前片段 ≥ minPartChars 才切（最后一段无论多短都保留）。
  // 这样既能避免「好。」这种 1~2 字碎片单独发一条，也不会把整段回复合并成一条。
  const merged = []
  let current = ''
  for (const sentence of sentences) {
    current += sentence
    if (charCount(current) >= minPartChars) {
      merged.push(current)
      current = ''
    }
  }
  if (current) {
    const last = merged[merged.length - 1]
    // 尾部短句优先并回上一段，但并完会超过 maxLen 时让它单独成条，避免单条超长
    if (last === undefined || charCount(last + current) > maxLen) merged.push(current)
    else merged[merged.length - 1] = last + current
  }

  // 单条超长硬切
  const wrapped = []
  for (const part of merged) {
    if (charCount(part) <= maxLen) {
      wrapped.push(part)
      continue
    }
    wrapped.push(...hardWrap(part, maxLen))
  }

  if (wrapped.length <= maxParts) return wrapped
  // 超过条数上限：前面 maxParts-1 条照发，剩下的全部并入最后一条
  const head = wrapped.slice(0, Math.max(0, maxParts - 1))
  const tail = wrapped.slice(Math.max(0, maxParts - 1)).join('')
  if (!tail) return head
  return [...head, tail]
}

// 兼容别名：早期草稿叫 splitReply，避免外部脚本引用不到。
export const splitReply = splitMessage

/** route 是否属于「联网 API」：cloud 档与默认档（config 段直连 8083 云端）视为联网。 */
export function isCloudRoute(route) {
  const key = String(route ?? '').trim().toLowerCase()
  return key === 'cloud' || key === 'config' || key === 'model'
}

/** 分句是否对当前 route 生效（enabled + scope=cloud + route=cloud）。 */
export function splitEnabledFor(config, route) {
  const enabled = config?.enabled === true
  const scope = String(config?.scope ?? 'cloud').trim().toLowerCase()
  if (!enabled) return false
  if (scope === 'cloud' && !isCloudRoute(route)) return false
  return true
}

/** 逐条发送间隔：默认 300~800ms 随机（整数毫秒）。 */
export function splitDelayMs({ min = CHAT_STYLE_DEFAULTS.delayMinMs, max = CHAT_STYLE_DEFAULTS.delayMaxMs } = {}, random = Math.random) {
  const lo = Math.max(0, Math.floor(Number(min) || 0))
  const hi = Math.max(lo, Math.floor(Number(max) || 0))
  if (hi <= lo) return lo
  // 注入的 random() 可能返回 1（测试桩），先夹到 [0,1) 再换算，避免 max+1
  const roll = Math.min(0.999999999, Math.max(0, Number(random()) || 0))
  return lo + Math.floor(roll * (hi - lo + 1))
}

/**
 * 一步到位：按配置把回复文本整理成「要逐条发送的片段」。
 *   - mode="marker"（默认，v0.3.0）：只按模型输出的 <...> 拆；没标记/覆盖率 <60% → 整段 1 条（去标记 + 去句尾句号）；
 *   - mode="punct"（旧逻辑，可回滚）：先按标点分句、再逐段去句尾句号；
 *   - 非联网 API（local/kb/raw）或开关关闭时：原样返回单段，句号也不动。
 * single 字段 = 首条发送失败时回落用的「整段一条」文本（marker 模式已去标记，punct 模式为原文）。
 * @returns {{enabled: boolean, parts: string[], reason: string, mode: 'marker'|'punct', usedMarker: boolean, single: string}}
 */
export function planSplitReply({ text, config, route, ...rest } = {}) {
  const body = String(text ?? '').trim()
  const mode = String(config?.mode ?? CHAT_STYLE_DEFAULTS.mode).trim().toLowerCase() === 'punct' ? 'punct' : 'marker'
  if (!body) {
    return { enabled: false, parts: [], reason: 'empty', mode, usedMarker: false, single: '' }
  }
  if (!splitEnabledFor(config, route)) {
    return { enabled: false, parts: [body], reason: 'route_not_cloud_or_disabled', mode, usedMarker: false, single: body }
  }
  if (mode === 'punct') {
    const parts = splitMessage(body, config).map((part) => stripTrailingPeriods(part)).filter(Boolean)
    if (parts.length === 0) {
      return {
        enabled: false,
        parts: [stripTrailingPeriods(body)],
        reason: 'no_parts',
        mode,
        usedMarker: false,
        single: body,
      }
    }
    return {
      enabled: parts.length > 1,
      parts,
      reason: parts.length > 1 ? 'split' : 'single_part',
      mode,
      usedMarker: false,
      single: body,
    }
  }

  const extracted = extractMarkedParts(body, {
    open: config?.markerOpen,
    close: config?.markerClose,
    maxParts: config?.maxParts,
  })
  if (!extracted.usedMarker || extracted.parts.length === 0) {
    const single = extracted.parts[0] ?? body
    return { enabled: false, parts: [single], reason: 'marker_missing', mode, usedMarker: false, single }
  }
  const parts = extracted.parts
  return {
    enabled: parts.length > 1,
    parts,
    reason: parts.length > 1 ? 'marker_split' : 'marker_single',
    mode,
    usedMarker: true,
    single: parts.join(''),
  }
}
