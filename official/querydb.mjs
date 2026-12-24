#!/usr/bin/env node
// 只读查库执行器（t7）——白名单 + 位置参数绑定 + 只读连接，绝不接受原始 SQL。
//
// 设计要点：
//   1) 只有 4 个白名单查询：digest_count / digest_recent:N / sticker_count / sticker_tag:kw；
//      任何非白名单字符串（包括整段 SQL）在 parseQueryToken 就被拒绝，执行层根本见不到 SQL 文本。
//   2) SQL 全部是模块内写死的常量语句，用户输入只经 `?` 位置参数绑定，从不拼进 SQL 字符串。
//   3) 连接以 readOnly 打开并设 PRAGMA query_only=1 + busy_timeout，物理上无法写库。
//   4) 结果 LIMIT ≤ 20、输出截断 ≤ 500 字（MAX_OUTPUT_CHARS）。
//   5) 两条入口共用同一条执行链：/查询 指令（人工）与模型 [QUERY:...] 标记（默认关 + 限流）。
//
// 用法：
//   /查询 digest 条数          → 搬屎库总条数
//   /查询 digest 最新 5        → 最近入库 5 条（标题/站点/类型）
//   /查询 sticker 条数         → 表情包库总条数
//   /查询 sticker 标签 猫      → 该标签命中数 + 文件名样例
//   模型标记：[QUERY:digest_count] [QUERY:digest_recent:5] [QUERY:sticker_tag:猫]
//   开关：QQBOT_QUERY=1（默认关）；限流：同一会话 ≤5 次/分钟。

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))

export const QUERY_ENV_KEY = 'QQBOT_QUERY'
export const QUERY_MARKER_RE = /\[QUERY:([^\]\s]{1,80})\]/gu
export const QUERY_WHITELIST = Object.freeze(['digest_count', 'digest_recent', 'sticker_count', 'sticker_tag'])
export const MAX_LIMIT = 20
export const MAX_OUTPUT_CHARS = 500
export const QUERY_USAGE = [
  '用法：/查询 digest 条数 ｜ /查询 digest 最新 5 ｜ /查询 sticker 条数 ｜ /查询 sticker 标签 猫',
].join('\n')

/** 开关：QQBOT_QUERY=1/on/true 才启用模型标记（指令始终可用，人工触发）。 */
export function queryEnabled(env = process.env) {
  return /^(1|on|true|yes)$/iu.test(String(env?.[QUERY_ENV_KEY] ?? '').trim())
}

/** 状态根目录：显式传参 > QQBOT_STATE_DIR > official/state（与 bridge 的 STATE_DIR 默认一致）。 */
export function stateRoot(explicit) {
  return explicit ? String(explicit) : (process.env.QQBOT_STATE_DIR || join(HERE, 'state'))
}

export function digestDbFile(opts = {}) {
  const dir = process.env.QQBOT_BAISHI_DIR || join(stateRoot(opts.stateDir), 'digest')
  return join(dir, 'digest.db')
}

export function stickerDbFile(opts = {}) {
  const dir = process.env.QQBOT_STICKER_DIR || join(stateRoot(opts.stateDir), 'stickers')
  return join(dir, 'stickers.db')
}

// ---------------------------------------------------------------------------
// 只读连接（readOnly + query_only + busy_timeout）
// ---------------------------------------------------------------------------

function openReadOnly(file) {
  if (!existsSync(file)) return { db: null, reason: 'db_missing' }
  let db = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    // 静态 PRAGMA，无任何变量拼接；失败也不放行写能力
    db.exec('PRAGMA busy_timeout = 2000')
    db.exec('PRAGMA query_only = 1')
  } catch (error) {
    try {
      db?.close()
    } catch {
      // ignore
    }
    return { db: null, reason: `db_open_failed: ${String(error?.message ?? error).slice(0, 80)}` }
  }
  return { db }
}

function clampLimit(value) {  const n = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(n)) return null
  return Math.max(1, Math.min(MAX_LIMIT, n))
}

function clip(text) {
  const chars = [...String(text ?? '')]
  return chars.length <= MAX_OUTPUT_CHARS ? chars.join('') : `${chars.slice(0, MAX_OUTPUT_CHARS - 1).join('')}…`
}

// ---------------------------------------------------------------------------
// 标记解析（白名单闸：不认识的 token 一律拒绝，绝不进入 SQL 层）
// ---------------------------------------------------------------------------

/**
 * LIKE 参数转义：用户串里的 \ % _ 一律加反斜杠，配合 SQL 的 `ESCAPE '\'` 使用。
 * 这样「%」「_」只当普通字符，不会退化成通配符把全库匹配进来。
 */
export function escapeLike(text) {
  return String(text ?? '').replace(/[\\%_]/gu, (ch) => `\\${ch}`)
}

export function parseQueryToken(token) {
  const raw = String(token ?? '').trim()
  if (!raw) return { ok: false, reason: 'empty' }
  const [name, ...rest] = raw.split(':')
  const arg = rest.join(':').trim()
  if (!QUERY_WHITELIST.includes(name)) return { ok: false, reason: 'not_whitelisted' }

  if (name === 'digest_recent') {
    // LIMIT 只接受纯数字（任何夹带字符一律拒绝，不做宽松数字解析）
    if (arg && !/^\d{1,4}$/u.test(arg)) return { ok: false, reason: 'bad_limit' }
    const limit = clampLimit(arg || 5)
    if (limit === null) return { ok: false, reason: 'bad_limit' }
    return { ok: true, name, limit }
  }
  if (name === 'sticker_tag') {
    if (!arg) return { ok: false, reason: 'missing_tag' }
    if ([...arg].length > 40) return { ok: false, reason: 'tag_too_long' }
    return { ok: true, name, tag: arg }
  }
  if (arg) return { ok: false, reason: 'unexpected_arg' }
  return { ok: true, name }
}

/** 模型回复里的 [QUERY:...]：总是剥离（不外发），返回 token 列表。 */
export function consumeQueryMarkers(reply) {
  const raw = String(reply ?? '')
  const tokens = [...raw.matchAll(QUERY_MARKER_RE)].map((m) => String(m[1] || '').trim()).filter(Boolean)
  if (tokens.length === 0) return { called: false, text: raw, tokens: [] }
  const text = raw
    .replace(QUERY_MARKER_RE, '')
    .replace(/[ \t]+$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  return { called: true, text, tokens }
}

// ---------------------------------------------------------------------------
// 白名单执行器（唯一出口）
// ---------------------------------------------------------------------------

export function runQuery(token, opts = {}) {
  const parsed = parseQueryToken(token)
  if (!parsed.ok) {
    const reasonText = {
      not_whitelisted: '这个查询不在白名单里',
      bad_limit: `条数要写 1~${MAX_LIMIT}`,
      missing_tag: '标签不能为空',
      tag_too_long: '标签太长（≤40 字）',
      unexpected_arg: '这个查询不接受参数',
      empty: '查询为空',
    }[parsed.reason] || '查询不合法'
    return { ok: false, token: String(token ?? ''), reason: parsed.reason, text: `${reasonText}。${QUERY_USAGE}` }
  }

  const file = parsed.name.startsWith('digest_') ? digestDbFile(opts) : stickerDbFile(opts)
  const { db, reason } = openReadOnly(file)
  if (!db) {
    const friendly = reason === 'db_missing' ? '库还没建（0 条）' : '库暂时打不开'
    return { ok: false, token: String(token ?? ''), reason, text: clip(`${friendly}。`) }
  }

  try {
    if (parsed.name === 'digest_count') {
      const row = db.prepare('SELECT COUNT(*) AS n FROM digest_items').get()
      const n = Number(row?.n ?? 0)
      return { ok: true, token: `digest_count`, count: n, text: clip(`搬屎库共 ${n} 条（本地只读统计）。`) }
    }
    if (parsed.name === 'digest_recent') {
      const rows = db
        .prepare('SELECT title, site, kind FROM digest_items ORDER BY fetched_at DESC, id DESC LIMIT ?')
        .all(parsed.limit)
      const lines = rows.map((row, index) => `${index + 1}. ${String(row.title ?? '').slice(0, 40)}（${String(row.site ?? '')}·${String(row.kind ?? '')}）`)
      const body = lines.length > 0 ? lines.join('\n') : '（还没有入库条目）'
      return {
        ok: true,
        token: `digest_recent:${parsed.limit}`,
        count: rows.length,
        text: clip(`最近 ${rows.length} 条（按入库时间倒序）：\n${body}`),
      }
    }
    if (parsed.name === 'sticker_count') {
      const row = db.prepare('SELECT COUNT(*) AS n FROM sticker_items').get()
      const n = Number(row?.n ?? 0)
      return { ok: true, token: 'sticker_count', count: n, text: clip(`表情包库共 ${n} 张（本地只读统计）。`) }
    }
    // sticker_tag：精确标签 + 文件名包含共用同一匹配条件（count 与 samples 口径完全一致）。
    // 文件名兜底走 LIKE，用户串里的 %/_/\ 先转义并声明 ESCAPE，避免通配符把全库都匹配进来。
    const likePattern = `%${escapeLike(parsed.tag)}%`
    const exactRow = db.prepare('SELECT COUNT(*) AS n FROM sticker_items WHERE tag = ?').get(parsed.tag)
    const exactCount = Number(exactRow?.n ?? 0)
    const totalRow = db
      .prepare("SELECT COUNT(*) AS n FROM sticker_items WHERE tag = ? OR filename LIKE ? ESCAPE '\\'")
      .get(parsed.tag, likePattern)
    const n = Number(totalRow?.n ?? 0)
    const sampleRows = n > 0
      ? db
        .prepare("SELECT filename, tag FROM sticker_items WHERE tag = ? OR filename LIKE ? ESCAPE '\\' ORDER BY times_used DESC, id DESC LIMIT ?")
        .all(parsed.tag, likePattern, Math.min(5, MAX_LIMIT))
      : []
    const sample = sampleRows.map((row) => String(row.filename ?? '').slice(0, 30))
    const fuzzyCount = Math.max(0, n - exactCount)
    const how = fuzzyCount > 0 ? `标签精确 ${exactCount} + 文件名包含 ${fuzzyCount}` : `标签精确匹配 ${exactCount}`
    const tail = sample.length > 0 ? `\n样例：${sample.join('、')}` : ''
    return {
      ok: true,
      token: `sticker_tag:${parsed.tag}`,
      count: n,
      samples: sampleRows.map((row) => ({ filename: String(row.filename ?? ''), tag: String(row.tag ?? '') })),
      text: clip(`命中 ${n} 张（${how}「${parsed.tag}」）。${tail}`),
    }
  } catch (error) {
    return { ok: false, token: String(token ?? ''), reason: 'db_error', text: clip(`查询失败：${String(error?.message ?? error).slice(0, 60)}`) }
  } finally {
    try {
      db.close()
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// 限流（同一会话 ≤ limit 次 / windowMs）
// ---------------------------------------------------------------------------

export function createQueryRateLimiter({ limit = 5, windowMs = 60_000, now = () => Date.now() } = {}) {
  const hits = new Map()
  return {
    allow(key) {
      const k = String(key || 'anonymous')
      const t = now()
      const list = (hits.get(k) || []).filter((ts) => t - ts < windowMs)
      if (list.length >= limit) {
        hits.set(k, list)
        return false
      }
      list.push(t)
      hits.set(k, list)
      return true
    },
    reset() {
      hits.clear()
    },
    count(key) {
      return (hits.get(String(key || 'anonymous')) || []).length
    },
  }
}

// ---------------------------------------------------------------------------
// 入口 A：/查询 指令（人工触发，始终可用）
// ---------------------------------------------------------------------------

function commandToToken(rest) {
  const text = String(rest ?? '').trim()
  if (!text) return { usage: true }
  const parts = text.split(/\s+/u)
  const head = parts[0].toLowerCase()
  const second = (parts[1] || '').toLowerCase()
  const tail = parts.slice(2).join(' ').trim()

  if (['digest', '搬屎', '搬屎库', '消化'].includes(head)) {
    if (['条数', '数量', 'count', '总数'].includes(second) || second === '') return { token: 'digest_count' }
    if (['最新', '最近', 'recent', 'latest'].includes(second)) {
      const n = tail || parts[2] || ''
      const limit = clampLimit(n || 5)
      if (limit === null) return { usage: true }
      return { token: `digest_recent:${limit}` }
    }
    return { usage: true }
  }
  if (['sticker', '表情', '表情包'].includes(head)) {
    if (['条数', '数量', 'count', '总数'].includes(second) || second === '') return { token: 'sticker_count' }
    if (['标签', 'tag', '搜索', '找'].includes(second)) {
      const tag = tail
      if (!tag) return { usage: true }
      return { token: `sticker_tag:${tag}` }
    }
    return { usage: true }
  }
  return { usage: true }
}

/**
 * 处理 /查询。返回 {handled}：非本指令 → handled:false，零副作用。
 * 指令是人工触发，不走 QQBOT_QUERY 开关（开关只约束模型标记）。
 */
export async function handleQueryCommand({
  text,
  channel = 'private',
  targetId = '',
  sendText,
  stateDir,
  log = () => {},
  commandsDisabled = false,
} = {}) {
  const raw = String(text ?? '').trim()
  const match = raw.match(/^\/(?:查询|query)(?:\s+([\s\S]*))?$/iu)
  if (!match) return { handled: false }
  // 紧急关断（QQBOT_COMMANDS=off 或 state\commands.disabled）与其它指令同款：不接管、不回复。
  if (commandsDisabled) {
    log('info', 'query_command_disabled', {
      channel,
      target: String(targetId || '').slice(0, 48),
      text: raw.slice(0, 40),
    })
    return { handled: false, disabled: true }
  }
  const mapped = commandToToken(match[1] || '')
  const reply = mapped.usage || !mapped.token
    ? QUERY_USAGE
    : runQuery(mapped.token, { stateDir }).text
  log('info', 'query_command', {
    channel,
    target: String(targetId || '').slice(0, 48),
    token: mapped.token || '',
    usage: Boolean(mapped.usage),
  })
  if (typeof sendText === 'function') await sendText(reply)
  return { handled: true, token: mapped.token || '', reply }
}

// ---------------------------------------------------------------------------
// 入口 B：模型 [QUERY:...] 标记（默认关 + 限流；关闭时只剥标记绝不执行）
// ---------------------------------------------------------------------------

/**
 * 执行本轮回复里的查询标记。返回 {executed, skipped:[{token,reason}], replies:[]}。
 * 永不抛异常：任何失败都降级成一条说明或静默跳过。
 */
export async function executeQueryMarkers({
  tokens = [],
  sessionKey = '',
  sendText,
  limiter = null,
  stateDir,
  log = () => {},
  maxPerTurn = 2,
  env = process.env,
} = {}) {
  const list = (Array.isArray(tokens) ? tokens : []).slice(0, Math.max(1, maxPerTurn))
  if (list.length === 0) return { executed: 0, skipped: [], replies: [] }
  if (!queryEnabled(env)) {
    log('info', 'query_marker_disabled', { sessionKey: String(sessionKey).slice(0, 64), tokens: list.map((t) => String(t).slice(0, 40)) })
    return { executed: 0, skipped: list.map((token) => ({ token, reason: 'disabled' })), replies: [] }
  }

  const executed = []
  const skipped = []
  const replies = []
  for (const token of list) {
    const parsed = parseQueryToken(token)
    if (!parsed.ok) {
      skipped.push({ token, reason: parsed.reason })
      log('info', 'query_marker_rejected', { sessionKey: String(sessionKey).slice(0, 64), token: String(token).slice(0, 40), reason: parsed.reason })
      continue
    }
    if (limiter && !limiter.allow(sessionKey)) {
      skipped.push({ token, reason: 'rate_limited' })
      log('info', 'query_marker_rate_limited', { sessionKey: String(sessionKey).slice(0, 64), token: String(token).slice(0, 40) })
      continue
    }
    const result = runQuery(token, { stateDir })
    executed.push({ token, ok: result.ok, reason: result.reason || '' })
    log('info', 'query_marker_executed', {
      sessionKey: String(sessionKey).slice(0, 64),
      token: String(token).slice(0, 40),
      ok: result.ok,
      reason: result.reason || '',
    })
    if (typeof sendText === 'function') {
      try {
        await sendText(result.text)
        replies.push(result.text)
      } catch (error) {
        log('warn', 'query_marker_send_failed', { sessionKey: String(sessionKey).slice(0, 64), error: String(error?.message ?? error).slice(0, 80) })
      }
    }
  }
  return { executed: executed.length, skipped, replies, details: executed }
}
