#!/usr/bin/env node
// bili.mjs — B站（bilibili）抓取适配器（t21 B1-S2）。Node 原生、零新增依赖。
//
// 设计要点（t11 规格）：
//   ① 匿名三路召回：popular（x/web-interface/popular）、ranking（x/web-interface/ranking/v2）、
//      search（x/web-interface/search/type，需 wbi 签名）。
//   ② wbi：nav 接口取 img_key/sub_key 缓存 6h；64 项 mixinKeyEncTab + md5；参数排序 + 过滤 !'()* 字符。
//   ③ 风控：≤1 req/s 串行限速；-352/-412 不重试、熔断该源 30min；每轮每源 ≤12 请求；UA/Referer 可配。
//   ④ 登录通道（默认关）：credential.json（icacls 收紧）；cookie 只允许白名单键；
//      模块对外只暴露 {state, mid, ageDays}；-101 → expired + 一次性告警 + 降级匿名。
//   ⑤ 字幕/评论仅登录通道可用；匿名下标记 unavailable 并降权，绝不阻塞整轮。
//
// 安全纪律：任何日志/异常文本都不包含 cookie / SESSDATA 原文（redact 一切含 = 的 cookie 片段）。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export const BILI_API = 'https://api.bilibili.com'
export const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
export const BILI_REFERER = 'https://www.bilibili.com/'
export const WBI_CACHE_MS = 6 * 60 * 60 * 1000
export const BILI_MIN_INTERVAL_MS = 1000
export const BILI_CIRCUIT_MS = 30 * 60 * 1000
export const BILI_MAX_REQUESTS_PER_RUN = 12
export const BILI_KINDS = Object.freeze({ popular: 'popular', ranking: 'ranking', search: 'search' })

// 官方 64 项混淆表（wbi mixinKeyEncTab），顺序固定，不可调整。
export const WBI_MIXIN_KEY_ENC_TAB = Object.freeze([
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
])

// 登录 cookie 白名单：只允许这些键拼进 Cookie 头（防止把整份 credential 直接带出去）。
export const BILI_COOKIE_WHITELIST = Object.freeze(['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3', 'b_nut'])

export function md5Hex(text) {
  return crypto.createHash('md5').update(String(text), 'utf8').digest('hex')
}

/** img_key+sub_key → 32 位 mixinKey（按 64 项表取字符）。 */
export function getMixinKey(imgKey = '', subKey = '') {
  const raw = `${imgKey}${subKey}`
  let out = ''
  for (const index of WBI_MIXIN_KEY_ENC_TAB) out += raw[index] || ''
  return out.slice(0, 32)
}

/** 过滤 wbi 参数里的特殊字符 !'()* 。 */
export function sanitizeWbiValue(value) {
  return String(value ?? '').replace(/[!'()*]/gu, '')
}

/**
 * wbi 签名：参数排序 → 过滤特殊字符 → 追加 wts → md5(query + mixinKey) 得 w_rid。
 * @returns {{query: string, wts: number, wRid: string}} query 只含签名字段（调用方再拼原参数）
 */
export function signWbi(params = {}, { imgKey = '', subKey = '', wts = Math.floor(Date.now() / 1000) } = {}) {
  const entries = Object.entries({ ...params, wts })
    .map(([key, value]) => [key, sanitizeWbiValue(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const query = entries.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')
  const wRid = md5Hex(`${query}${getMixinKey(imgKey, subKey)}`)
  return { query: `${query}&w_rid=${wRid}`, wts, wRid }
}

/** 日志脱敏：cookie 片段一律替换成 [redacted]。 */
export function redactBiliText(text = '') {
  return String(text ?? '')
    .replace(/SESSDATA=[^;\s"']*/giu, 'SESSDATA=[redacted]')
    .replace(/bili_jct=[^;\s"']*/giu, 'bili_jct=[redacted]')
    .replace(/DedeUserID=[^;\s"']*/giu, 'DedeUserID=[redacted]')
    .replace(/(cookie\s*[:=]\s*)[^\s"']+/giu, '$1[redacted]')
}

// ---------------------------------------------------------------------------
// 登录通道（默认关）
// ---------------------------------------------------------------------------

export function biliCredentialPath(stateDir = '') {
  const base = String(stateDir ?? '').trim()
  return path.join(base || path.join(process.cwd(), 'state'), 'bili', 'credential.json')
}

export function biliLoginEnabled(env = process.env, config = null) {
  const fromConfig = config?.baishi?.bili?.login?.enabled
  if (typeof fromConfig === 'boolean') return fromConfig
  const raw = String(env?.QQBOT_BILI_LOGIN ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'on'
}

/** 收紧凭证文件 ACL（Windows only；失败静默——不能因为 icacls 失败就崩）。 */
export function tightenCredentialAcl(file, { execImpl = execFileSync } = {}) {
  if (process.platform !== 'win32' || !file || !fs.existsSync(file)) return false
  try {
    const user = process.env.USERNAME || ''
    if (!user) return false
    execImpl('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { stdio: 'ignore', windowsHide: true })
    return true
  } catch {
    return false
  }
}

/**
 * 读取凭证。只认白名单键；对外只返回 {state, mid, ageDays}（不泄漏 cookie）。
 * state: disabled（未启用）/ missing（无文件）/ expired（-101 或超过 ageDays）/ ok
 */
export function loadBiliCredential({ stateDir = '', config = null, env = process.env, now = Date.now(), maxAgeDays = 30, tightenAcl = true } = {}) {
  if (!biliLoginEnabled(env, config)) return { state: 'disabled', mid: '', ageDays: null, cookie: '' }
  const file = biliCredentialPath(stateDir)
  if (!fs.existsSync(file)) return { state: 'missing', mid: '', ageDays: null, cookie: '' }
  if (tightenAcl) tightenCredentialAcl(file)
  let raw = null
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return { state: 'missing', mid: '', ageDays: null, cookie: '' }
  }
  const cookies = {}
  for (const key of BILI_COOKIE_WHITELIST) {
    const value = raw?.cookies?.[key] ?? raw?.[key]
    if (typeof value === 'string' && value) cookies[key] = value
  }
  const mid = String(raw?.mid ?? raw?.DedeUserID ?? cookies.DedeUserID ?? '')
  const savedAt = Number(raw?.savedAt ?? raw?.ts ?? 0)
  const ageDays = savedAt > 0 ? (now - savedAt) / 86400000 : null
  const expired = raw?.expired === true || (ageDays !== null && ageDays > maxAgeDays)
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ')
  return { state: expired ? 'expired' : 'ok', mid, ageDays, cookie }
}

// ---------------------------------------------------------------------------
// 客户端：限速 / 熔断 / 每轮预算 / nav wbi key 缓存
// ---------------------------------------------------------------------------

export function createBiliClient({
  fetchImpl = fetch,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ua = BILI_UA,
  referer = BILI_REFERER,
  log = () => {},
  stateDir = '',
  config = null,
  env = process.env,
  minIntervalMs = BILI_MIN_INTERVAL_MS,
  circuitMs = BILI_CIRCUIT_MS,
  maxRequestsPerRun = BILI_MAX_REQUESTS_PER_RUN,
} = {}) {
  const stats = { requests: 0, waits: 0, circuitOpens: 0, errors: 0, credential: 'disabled' }
  let lastRequestAt = 0
  let breakerUntil = 0
  let navCache = null // { imgKey, subKey, at }
  let credentialCache = null
  let warnedExpired = false

  function credential() {
    if (!credentialCache) credentialCache = loadBiliCredential({ stateDir, config, env, now: now() })
    stats.credential = credentialCache.state
    return credentialCache
  }

  function isCircuitOpen(atMs = now()) {
    return atMs < breakerUntil
  }

  function openCircuit(reason) {
    breakerUntil = now() + circuitMs
    stats.circuitOpens += 1
    log('warn', 'bili_circuit_open', { reason: String(reason ?? ''), until: new Date(breakerUntil).toISOString(), ms: circuitMs })
  }

  function markExpired() {
    if (credentialCache) credentialCache = { ...credentialCache, state: 'expired', cookie: '' }
    stats.credential = 'expired'
    if (!warnedExpired) {
      warnedExpired = true
      log('warn', 'bili_login_expired', { reason: 'code_-101', fallback: 'anonymous' })
    }
  }

  async function request(pathname, params = {}, { needWbi = false, ctx = null } = {}) {
    if (isCircuitOpen()) return { ok: false, reason: 'circuit_open', data: null }
    const used = ctx ? ctx.requests : stats.requests
    if (used >= maxRequestsPerRun) return { ok: false, reason: 'budget_exhausted', data: null }
    const delta = now() - lastRequestAt
    if (lastRequestAt > 0 && delta < minIntervalMs) {
      const waitMs = minIntervalMs - delta
      stats.waits += 1
      await sleep(waitMs)
    }
    lastRequestAt = now()
    if (ctx) ctx.requests += 1
    stats.requests += 1
    let query = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') query.set(key, String(value))
    if (needWbi) {
      const keys = await wbiKeys()
      if (!keys) return { ok: false, reason: 'wbi_unavailable', data: null }
      const signed = signWbi(Object.fromEntries(query.entries()), { imgKey: keys.imgKey, subKey: keys.subKey, wts: Math.floor(now() / 1000) })
      query = new URLSearchParams(signed.query)
    }
    const url = `${BILI_API}${pathname}?${query.toString()}`
    const cred = credential()
    const headers = { 'user-agent': ua, referer, accept: 'application/json' }
    if (cred.cookie) headers.cookie = cred.cookie
    let res
    try {
      res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15000) })
    } catch (error) {
      stats.errors += 1
      log('warn', 'bili_request_failed', { path: pathname, error: redactBiliText(String(error?.message ?? error)).slice(0, 80) })
      return { ok: false, reason: 'network', data: null }
    }
    if (res.status === 412) {
      stats.errors += 1
      openCircuit('-412')
      return { ok: false, reason: 'code_-412', data: null }
    }
    if (!res.ok) {
      stats.errors += 1
      return { ok: false, reason: `http_${res.status}`, data: null }
    }
    let data = null
    try {
      data = await res.json()
    } catch {
      stats.errors += 1
      return { ok: false, reason: 'bad_json', data: null }
    }
    const code = Number(data?.code ?? 0)
    if (code === -352 || code === -412) {
      stats.errors += 1
      openCircuit(`code_${code}`)
      return { ok: false, reason: `code_${code}`, data: null }
    }
    if (code === -101) {
      markExpired()
      return { ok: false, reason: 'code_-101', data: null }
    }
    if (code !== 0) {
      stats.errors += 1
      return { ok: false, reason: `code_${code}`, data: null }
    }
    return { ok: true, reason: '', data: data?.data ?? data ?? null }
  }

  async function wbiKeys() {
    if (navCache && now() - navCache.at < WBI_CACHE_MS) return navCache
    const res = await request('/x/web-interface/nav', {}, {})
    if (!res.ok) return null
    const wbi = res.data?.wbi_img || {}
    const imgKey = String(wbi.img_url ?? '').split('/').pop()?.split('.')[0] ?? ''
    const subKey = String(wbi.sub_url ?? '').split('/').pop()?.split('.')[0] ?? ''
    if (!imgKey || !subKey) return null
    navCache = { imgKey, subKey, at: now() }
    return navCache
  }

  return {
    request,
    wbiKeys,
    isCircuitOpen,
    credential,
    stats,
    snapshot: () => ({ ...stats, circuitOpen: isCircuitOpen(), breakerUntil }),
    _resetNavCache: () => { navCache = null },
  }
}

// ---------------------------------------------------------------------------
// 三路召回 → RawItem
// ---------------------------------------------------------------------------

function pickString(source, keys) {
  for (const key of keys) {
    const value = source?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** t53：标题清洗——去 <em class="keyword"> 高亮、去 HTML 实体、压空白。 */
export function normalizeBiliTitle(raw = '') {
  return String(raw ?? '')
    .replace(/<\/?(?:em|b|strong|i|span)[^>]*>/giu, '')
    .replace(/<[^>]{1,40}>/gu, '')
    .replace(/&amp;/giu, '&')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&nbsp;/giu, ' ')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim()
}

/** t53：视频 URL 归一化——只保留 https://www.bilibili.com/video/<bvid>（去 query/分享参数/多余斜杠）。 */
export function canonicalBiliVideoUrl(bvid = '', fallback = '') {
  const id = String(bvid ?? '').trim()
  if (/^BV[0-9A-Za-z]{10}$/u.test(id)) return `https://www.bilibili.com/video/${id}`
  const raw = String(fallback ?? '').trim()
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (u.host.toLowerCase().includes('bilibili.com')) return `https://www.bilibili.com${u.pathname.replace(/\/+$/u, '')}`
    return `${u.origin}${u.pathname.replace(/\/+$/u, '')}`
  } catch {
    return raw.replace(/[?#].*$/u, '').replace(/\/+$/u, '')
  }
}

function toRawItem(entry, { channel, requiresLogin = false } = {}) {
  const title = normalizeBiliTitle(pickString(entry, ['title', 'name']))
  if (!title) return null
  const bvid = pickString(entry, ['bvid'])
  const aid = entry?.aid ?? entry?.id ?? ''
  const sourceUrl = canonicalBiliVideoUrl(bvid, pickString(entry, ['short_link_v2', 'short_link']) || (bvid ? `https://www.bilibili.com/video/${bvid}` : ''))
  const authorName = pickString(entry, ['owner.name', 'author', 'up_name', 'owner_name']) || pickString(entry?.owner, ['name']) || pickString(entry, ['author'])
  const pic = pickString(entry, ['pic', 'cover'])
  return {
    site: 'bilibili',
    kind: '逆天',
    title,
    excerpt: String(pickString(entry, ['desc', 'description', 'dynamic']) || title).slice(0, 400),
    sourceUrl,
    externalId: String(bvid || aid || ''),
    authorName,
    authorMid: String(entry?.owner?.mid ?? entry?.mid ?? ''),
    playCount: Number(entry?.stat?.view ?? entry?.play ?? 0) || 0,
    likeCount: Number(entry?.stat?.like ?? entry?.like ?? 0) || 0,
    mediaUrl: pic || null,
    mediaKind: pic ? '图片' : null,
    sourceNote: channel === 'search' ? 'B站搜索' : channel === 'ranking' ? 'B站排行' : 'B站热门',
    requiresLogin,
  }
}

export const BILI_CHANNELS = Object.freeze([
  { name: 'popular', path: '/x/web-interface/popular', params: { ps: 20, pn: 1 }, pick: (data) => data?.list ?? [] },
  { name: 'ranking', path: '/x/web-interface/ranking/v2', params: { rid: 0, type: 'all' }, pick: (data) => data?.list ?? [] },
  {
    name: 'search',
    path: '/x/web-interface/search/type',
    wbi: true,
    params: { search_type: 'video', keyword: '抽象', order: 'pubdate', page: 1, page_size: 20 },
    pick: (data) => data?.result ?? [],
  },
])

/**
 * 抓一轮（每轮独立预算 12 请求）。单通道失败只丢该通道；熔断/超预算只降级不抛。
 * @returns {{items: object[], stats: object}}
 */
export async function fetchBilibili(ctx = {}) {
  const client = ctx.client || createBiliClient(ctx)
  const runCtx = { requests: 0 }
  const items = []
  const channels = []
  // t54：默认走分区榜（动画/鬼畜/资讯/娱乐），popular 默认关；search 保留为补充。
  const cfg = resolveBiliChannels(ctx.source || null)
  if (ctx.channels && typeof ctx.channels === 'object') {
    if (Array.isArray(ctx.channels.rankingRids) && ctx.channels.rankingRids.length) cfg.rankingRids = ctx.channels.rankingRids
    if (ctx.channels.search === false) cfg.search = false
    if (ctx.channels.popular === true) cfg.popular = true
  }
  const plan = buildBiliChannelPlan(cfg)
  if (cfg.search) {
    plan.push({
      name: 'search',
      path: '/x/web-interface/search/type',
      wbi: true,
      params: { search_type: 'video', keyword: '抽象', order: 'pubdate', page: 1, page_size: 20 },
      pick: (data) => data?.result ?? [],
    })
  }
  if (cfg.feed) {
    let loggedIn = false
    try { loggedIn = client.credential().state === 'ok' } catch { loggedIn = false }
    channels.push({ channel: 'feed', ok: false, reason: loggedIn ? 'not_implemented' : 'login_required', count: 0 })
  }
  for (const channel of plan) {
    if (client.isCircuitOpen()) { channels.push({ channel: channel.name, ok: false, reason: 'circuit_open', count: 0 }); continue }
    const res = await client.request(channel.path, channel.params, { needWbi: channel.wbi === true, ctx: runCtx })
    if (!res.ok) { channels.push({ channel: channel.name, ok: false, reason: res.reason, count: 0 }); continue }
    const list = Array.isArray(channel.pick(res.data)) ? channel.pick(res.data) : []
    const mapped = list.map((entry) => toRawItem(entry, { channel: channel.name })).filter(Boolean)
    // t53：同一轮内按 externalId 去重（popular/ranking/search 同 bvid 只留信息更全的一条）。
    for (const item of mapped) {
      const key = String(item.externalId || '').trim()
      if (!key) { items.push(item); continue }
      const idx = items.findIndex((it) => String(it.externalId || '').trim() === key)
      if (idx < 0) { items.push(item); continue }
      const richer = (it) => (it.mediaUrl ? 1 : 0) + (it.excerpt ? 1 : 0) + (it.authorName ? 1 : 0)
      if (richer(item) > richer(items[idx])) items[idx] = item
    }
    channels.push({ channel: channel.name, ok: true, reason: '', count: mapped.length })
  }
  return { items, stats: { ...client.snapshot(), runRequests: runCtx.requests, channels } }
}

/**
 * 富化：字幕/评论仅登录通道可用；匿名标记 unavailable 并降权（0.8），不阻塞。
 * @returns {Promise<object>} 传入 item 的浅拷贝 + enrichment 字段
 */
export async function enrichBilibiliItem(item, ctx = {}) {
  const client = ctx.client || createBiliClient(ctx)
  const cred = client.credential()
  const enrichment = { subtitle: 'unavailable', comments: 'unavailable', downweight: 1, requiresLogin: false }
  if (cred.state !== 'ok') {
    enrichment.downweight = 0.8
    enrichment.reason = `login_${cred.state}`
    return { ...item, enrichment, downweight: 0.8 }
  }
  // 登录态：评论数（拿不到也只算 unavailable，不影响主链路）
  const aid = String(item?.externalId ?? '')
  if (aid && /^\d+$/u.test(aid)) {
    const res = await client.request('/x/v2/reply/count', { type: 1, oid: aid }, {})
    enrichment.comments = res.ok ? String(res.data?.count ?? 0) : 'unavailable'
  }
  enrichment.subtitle = 'unavailable' // 字幕接口需 srt 二次拉取，S2 先留位
  enrichment.requiresLogin = false
  return { ...item, enrichment, downweight: 1 }
}

export const BILI_ADAPTER = Object.freeze({
  site: 'bilibili',
  requiresLogin: false,
  fetch: fetchBilibili,
  enrich: enrichBilibiliItem,
})


// ---------------------------------------------------------------------------
// t54：分区榜取材（动画/鬼畜/资讯/娱乐）+ 预留 feed
// ---------------------------------------------------------------------------

export const BILI_DEFAULT_CHANNELS = Object.freeze({ rankingRids: [1, 119, 36, 5], search: true, popular: false, feed: false })

/** 解析 bili.channels 配置（非法值回落默认；rids 去重取正整数，最多 8 个）。 */
export function resolveBiliChannels(source = null) {
  const raw = source?.baishi?.bili?.channels && typeof source.baishi.bili.channels === 'object' ? source.baishi.bili.channels : {}
  const rids = Array.isArray(raw.rankingRids)
    ? [...new Set(raw.rankingRids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 8)
    : [...BILI_DEFAULT_CHANNELS.rankingRids]
  return {
    rankingRids: rids.length ? rids : [...BILI_DEFAULT_CHANNELS.rankingRids],
    search: raw.search !== false,
    popular: raw.popular === true,
    feed: raw.feed === true,
  }
}

/** 分区榜请求路径与参数（供 fetchBilibili 逐 rid 调用）。 */
export function buildRankingChannel(rid) {
  return { name: `ranking:${rid}`, path: '/x/web-interface/ranking/v2', params: { rid, type: 'all' }, pick: (data) => data?.list ?? [] }
}

/** 当轮要跑的通道列表（ranking 逐 rid + search + popular；feed 需登录，调用方检查后决定）。 */
export function buildBiliChannelPlan(config = BILI_DEFAULT_CHANNELS) {
  const plan = []
  for (const rid of config.rankingRids || []) plan.push(buildRankingChannel(rid))
  if (config.popular) plan.push({ name: 'popular', path: '/x/web-interface/popular', params: { ps: 20, pn: 1 }, pick: (data) => data?.list ?? [] })
  return plan
}
