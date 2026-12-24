// 每日 token 配额（按用户 / 按群）· 纯函数 + 可注入存储
//
// 设计约束：
//   - 计时基准固定 Asia/Shanghai（+08:00，无夏令时），文件按本地日期切分：
//       state\quota-YYYY-MM-DD.json
//     跨日不需要定时器：读/写前先按当天日期取文件，日期不同即视为新的一天（自动归零）。
//   - 本模块不读 process.env、不写死路径；存储由 createQuotaStore({stateDir}) 注入，
//     文件 IO 也可通过 io 注入（便于纯本地单测，不碰生产 state）。
//   - 计数依据只能是上游返回的 usage：total_tokens 优先；缺失时用
//     prompt_tokens + completion_tokens 估算并标记 estimated:true；两者都没有
//     就返回 0 且 source:'missing'（绝不猜固定值）。
//   - checkQuota / addUsage / resetIfNewDay / formatUsage 都是纯函数：
//     传入 state 对象，不触碰磁盘；只有 createQuotaStore 负责落盘。
//
// 状态文件形状（user 维度键 = openid，group 维度键 = group_openid）：
// {
//   "date": "2026-10-20",
//   "users":  { "<openid>":       { "tokens": 0, "requests": 0, "lastAt": "", "warnedAt": "" } },
//   "groups": { "<group_openid>": { "tokens": 0, "requests": 0, "lastAt": "", "warnedAt": "" } }
// }
// warnedAt 是额外字段：保证「接近上限」提示对同一用户/群每天只出现一次。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const QUOTA_VERSION = '1.0.0'

// 维度：user=私聊用户（openid）；group=群（group_openid）。当前适配层只收 C2C 事件，
// group 维度先留好，等以后开群直接复用同一套计数与拦截。
export const QUOTA_SCOPES = Object.freeze(['user', 'group'])

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

export const QUOTA_DEFAULTS = Object.freeze({
  enabled: true,
  perUserDaily: 100_000,
  perGroupDaily: 1_000_000,
  warnAtRatio: 0.9,
  ownerExempt: true,
  exemptOpenIds: [],
})

// 文案模板：{used}/{limit} 用 formatUsage 填，单位 token。
export const QUOTA_TEXTS = Object.freeze({
  userBlocked: '本鱼今天的白饭额度用完了（{used}/{limit} token），明天 00:00 再给你续上',
  groupBlocked: '本鱼这个群今天的白饭额度用完了（{used}/{limit} token），明天 00:00 再给群友续上',
  warn: '（本鱼今天的额度快见底了：{used}/{limit}）',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function toMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : Date.now()
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : Date.now()
  }
  const number = Number(value)
  return Number.isFinite(number) ? number : Date.now()
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

// 上海时区的本地日期戳 YYYY-MM-DD（决定 quota-<date>.json 文件名）。
export function quotaDateOf(now = Date.now()) {
  const shifted = new Date(toMs(now) + SHANGHAI_OFFSET_MS)
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`
}

// 上海时区的 ISO 时间戳（含 +08:00），用于 lastAt / resetAt / 日志。
export function shanghaiIso(now = Date.now()) {
  const iso = new Date(toMs(now) + SHANGHAI_OFFSET_MS).toISOString()
  return iso.replace(/\.\d{3}Z$/, '+08:00')
}

// 下一次归零时刻：次日 00:00 +08:00 的毫秒值。
export function nextResetMs(now = Date.now()) {
  const shifted = toMs(now) + SHANGHAI_OFFSET_MS
  const dayStart = Math.floor(shifted / DAY_MS) * DAY_MS
  return dayStart + DAY_MS - SHANGHAI_OFFSET_MS
}

// 次日 00:00 +08:00 的可读 ISO，如 "2026-10-21T00:00:00+08:00"。
export function resetAtText(now = Date.now()) {
  return shanghaiIso(nextResetMs(now))
}

export function emptyQuotaState(date = quotaDateOf()) {
  const stamp = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : quotaDateOf()
  return { date: stamp, users: {}, groups: {} }
}

function normalizeRecord(raw) {
  if (!isObject(raw)) return { tokens: 0, requests: 0, lastAt: '', warnedAt: '' }
  const tokens = Math.max(0, Math.floor(Number(raw.tokens) || 0))
  const requests = Math.max(0, Math.floor(Number(raw.requests) || 0))
  return {
    tokens,
    requests,
    lastAt: String(raw.lastAt ?? '').trim(),
    warnedAt: String(raw.warnedAt ?? '').trim(),
  }
}

function normalizeBucket(raw) {
  const out = {}
  if (!isObject(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    const name = String(key ?? '').trim()
    if (!name) continue
    out[name] = normalizeRecord(value)
  }
  return out
}

// 把磁盘内容归一化；日期与请求的日期不一致时按“新的一天”重置（防止拿错文件/手工拷贝）。
export function normalizeQuotaState(raw, date = quotaDateOf()) {
  const stamp = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : quotaDateOf()
  if (!isObject(raw)) return emptyQuotaState(stamp)
  const rawDate = String(raw.date ?? '').trim()
  if (rawDate && rawDate !== stamp) return emptyQuotaState(stamp)
  return {
    date: stamp,
    users: normalizeBucket(raw.users),
    groups: normalizeBucket(raw.groups),
  }
}

// 跨日自动归零：state.date 与当前日期不同就换成空账本。
// 返回 {state, reset, from, to}；不改动传入对象（store 负责替换缓存）。
export function resetIfNewDay(state, nowInput = Date.now()) {
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(nowInput ?? ''))
    ? String(nowInput)
    : quotaDateOf(nowInput)
  const from = isObject(state) ? String(state.date ?? '') : ''
  if (from === to) return { state, reset: false, from, to }
  return { state: emptyQuotaState(to), reset: true, from, to }
}

export function normalizeScope(scope) {
  const text = String(scope ?? '').trim().toLowerCase()
  if (text === 'group' || text === 'groups' || text === '群' || text === '群聊') return 'group'
  return 'user'
}

function bucketKeyOf(scope) {
  return normalizeScope(scope) === 'group' ? 'groups' : 'users'
}

// 限额解析：limits 可以是数字，也可以是 {limit, perUserDaily, perGroupDaily, warnAtRatio, exempt}。
export function resolveLimit(limits, scope = 'user') {
  if (typeof limits === 'number' || (typeof limits === 'string' && limits.trim() !== '')) {
    const direct = Number(limits)
    return Number.isFinite(direct) && direct > 0 ? Math.floor(direct) : 0
  }
  if (!isObject(limits)) return 0
  const scoped = normalizeScope(scope) === 'group' ? limits.perGroupDaily : limits.perUserDaily
  for (const candidate of [scoped, limits.limit, limits.daily]) {
    const number = Number(candidate)
    if (Number.isFinite(number) && number > 0) return Math.floor(number)
  }
  return 0
}

function resolveWarnRatio(limits) {
  if (!isObject(limits)) return QUOTA_DEFAULTS.warnAtRatio
  // 对象里没写 warnAtRatio 时按默认 0.9；显式 0 表示关闭提示。
  if (!('warnAtRatio' in limits)) return QUOTA_DEFAULTS.warnAtRatio
  const number = Number(limits.warnAtRatio)
  if (!Number.isFinite(number) || number <= 0) return 0
  return Math.min(1, number)
}

function resolveExempt(limits) {
  return isObject(limits) && limits.exempt === true
}

// 读取某个键的账本记录（不存在返回 null，不写 state）。
export function quotaRecordOf(state, scope, key) {
  const stamp = isObject(state) ? String(state.date ?? '') : ''
  const bucket = isObject(state) ? state[bucketKeyOf(scope)] : null
  const name = String(key ?? '').trim()
  if (!stamp || !name || !isObject(bucket)) return null
  const record = bucket[name]
  return isObject(record) ? record : null
}

// 配额检查（纯函数）。
// → {allowed, used, limit, remaining, warn, resetAt, ...}
//   exempt=true 时永远 allowed、不提示 warn（owner 调试豁免）；
//   limit<=0 视为不限（配置校验已保证为正，这里只做防御）。
export function checkQuota({ scope, key, limits, state, nowMs = Date.now() } = {}) {
  const scopeName = normalizeScope(scope)
  const name = String(key ?? '').trim()
  const limit = resolveLimit(limits, scopeName)
  const warnAtRatio = resolveWarnRatio(limits)
  const exempt = resolveExempt(limits)
  const date = isObject(state) && state.date ? String(state.date) : quotaDateOf(nowMs)
  const record = quotaRecordOf(state, scopeName, name)
  const used = record ? Math.max(0, Math.floor(Number(record.tokens) || 0)) : 0
  const requests = record ? Math.max(0, Math.floor(Number(record.requests) || 0)) : 0
  const ratio = limit > 0 ? used / limit : 0
  const allowed = exempt || limit <= 0 || used < limit
  const warn = !exempt && limit > 0 && warnAtRatio > 0 && used >= limit * warnAtRatio
  return {
    scope: scopeName,
    key: name,
    date,
    allowed,
    exempt,
    used,
    limit,
    remaining: limit > 0 ? Math.max(0, limit - used) : 0,
    requests,
    lastAt: record ? String(record.lastAt ?? '') : '',
    warn,
    warned: Boolean(record && String(record.warnedAt ?? '').trim()),
    warnedAt: record ? String(record.warnedAt ?? '') : '',
    ratio,
    warnAtRatio,
    resetAt: resetAtText(nowMs),
    resetAtMs: nextResetMs(nowMs),
  }
}

// 累加用量（纯函数，原地更新 state）。
// → {scope, key, added, tokens, requests, lastAt, warnedAt}
// 只应在“上游请求成功”后调用；失败不调用即不扣。
export function addUsage({ scope, key, tokens = 0, state, nowMs = Date.now() } = {}) {
  const scopeName = normalizeScope(scope)
  const name = String(key ?? '').trim()
  const bucketName = bucketKeyOf(scopeName)
  if (!isObject(state)) throw new Error('addUsage 需要可变的 state 对象')
  if (!isObject(state[bucketName])) state[bucketName] = {}
  if (!name) throw new Error('addUsage 需要非空 key')
  const added = Math.max(0, Math.floor(Number(tokens) || 0))
  const current = normalizeRecord(state[bucketName][name])
  const next = {
    tokens: current.tokens + added,
    requests: current.requests + 1,
    lastAt: shanghaiIso(nowMs),
    warnedAt: current.warnedAt,
  }
  state[bucketName][name] = next
  return { scope: scopeName, key: name, added, ...next }
}

// 「额度快见底」每日只提示一次：第一次调用写入 warnedAt 并返回 true，之后返回 false。
export function markWarned({ scope, key, state, nowMs = Date.now() } = {}) {
  const scopeName = normalizeScope(scope)
  const name = String(key ?? '').trim()
  const bucketName = bucketKeyOf(scopeName)
  if (!isObject(state) || !name) return false
  if (!isObject(state[bucketName])) state[bucketName] = {}
  const current = normalizeRecord(state[bucketName][name])
  if (current.warnedAt) return false
  state[bucketName][name] = { ...current, warnedAt: shanghaiIso(nowMs) }
  return true
}

// 清零某用户/某群的今日用量（保留 requests/lastAt？不保留：整条记录删除，等价于当天没用过）。
export function resetQuotaEntry({ scope, key, state } = {}) {
  const scopeName = normalizeScope(scope)
  const name = String(key ?? '').trim()
  const bucketName = bucketKeyOf(scopeName)
  if (!isObject(state) || !name || !isObject(state[bucketName])) {
    return { scope: scopeName, key: name, removed: false, before: 0 }
  }
  const current = state[bucketName][name]
  const before = isObject(current) ? Math.max(0, Math.floor(Number(current.tokens) || 0)) : 0
  if (!isObject(current)) return { scope: scopeName, key: name, removed: false, before: 0 }
  delete state[bucketName][name]
  return { scope: scopeName, key: name, removed: true, before }
}

function positiveInt(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

function ratioValue(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return fallback
  return Math.min(1, number)
}

function stringList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = String(item ?? '').trim()
    if (text && !out.includes(text)) out.push(text)
  }
  return out
}

// 归一化 config.quota；字段缺失/非法一律回退默认值（bridge 的 validateConfig 会另报错）。
export function normalizeQuotaConfig(value) {
  const source = isObject(value) ? value : {}
  return {
    enabled: source.enabled !== false,
    perUserDaily: positiveInt(source.perUserDaily, QUOTA_DEFAULTS.perUserDaily),
    perGroupDaily: positiveInt(source.perGroupDaily, QUOTA_DEFAULTS.perGroupDaily),
    warnAtRatio: ratioValue(source.warnAtRatio, QUOTA_DEFAULTS.warnAtRatio),
    ownerExempt: source.ownerExempt !== false,
    exemptOpenIds: stringList(source.exemptOpenIds),
  }
}

// 计算某次检查用的 limits（含 owner / exemptOpenIds 豁免判定）。
// ownerOpenId 由调用方从 state\owner.json 传进来；key 与 owner 相同即豁免。
export function quotaLimitsFor(config, { scope, key, ownerOpenId = '' } = {}) {
  const settings = normalizeQuotaConfig(config)
  const scopeName = normalizeScope(scope)
  const name = String(key ?? '').trim()
  const owner = String(ownerOpenId ?? '').trim()
  const ownerMatch = Boolean(owner) && name === owner
  return {
    limit: scopeName === 'group' ? settings.perGroupDaily : settings.perUserDaily,
    warnAtRatio: settings.warnAtRatio,
    exempt: (settings.ownerExempt && ownerMatch) || settings.exemptOpenIds.includes(name),
  }
}

// 人类可读的 token 数：999 → "999"；12400 → "12.4k"；100000 → "100k"；1000000 → "1M"。
export function formatUsage(value) {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number) || number <= 0) return '0'
  if (number < 1000) return String(number)
  if (number < 1_000_000) {
    const thousands = number / 1000
    const text = thousands >= 100 ? String(Math.round(thousands)) : thousands.toFixed(1).replace(/\.0$/, '')
    return `${text}k`
  }
  const millions = number / 1_000_000
  const text = millions >= 100 ? String(Math.round(millions)) : millions.toFixed(1).replace(/\.0$/, '')
  return `${text}M`
}

// "12.4k / 100k"
export function formatUsagePair(used, limit) {
  return `${formatUsage(used)} / ${formatUsage(limit)}`
}

function readCount(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null
}

// v0.3.9：缓存命中字段（prompt cache 可观测性）。
// 三种上游口径，按优先级取第一个存在的，**有就取、没有就 null，绝不编数**：
//   1) DeepSeek 原生：usage.prompt_cache_hit_tokens / usage.prompt_cache_miss_tokens
//   2) OpenAI 风格  ：usage.prompt_tokens_details.cached_tokens
//   3) Anthropic 风格：usage.cache_read_input_tokens
// 返回 {cacheHitTokens, cacheMissTokens, cacheSource, cacheHitRate}；
//   cacheSource 说明命中的是哪个字段（都没命中 → null）；
//   cacheHitRate = hit / (hit + miss)；只有 hit 没有 miss 时退化为 hit / promptTokens（prompt 为 0/null 则 null）。
export function extractCacheUsage(usage, promptTokens = null) {
  const source = isObject(usage) ? usage : {}
  const details = isObject(source.prompt_tokens_details) ? source.prompt_tokens_details : {}
  const prompt = promptTokens === undefined ? readCount(source.prompt_tokens) : promptTokens

  const deepseekHit = readCount(source.prompt_cache_hit_tokens)
  const openaiHit = readCount(details.cached_tokens)
  const anthropicHit = readCount(source.cache_read_input_tokens)

  let hit = null
  let cacheSource = null
  if (deepseekHit !== null) {
    hit = deepseekHit
    cacheSource = 'prompt_cache_hit_tokens'
  } else if (openaiHit !== null) {
    hit = openaiHit
    cacheSource = 'prompt_tokens_details.cached_tokens'
  } else if (anthropicHit !== null) {
    hit = anthropicHit
    cacheSource = 'cache_read_input_tokens'
  }

  // miss 只认显式字段（不拿 prompt-hit 反推，避免把「未上报」当成「全新 token」）。
  const miss = readCount(source.prompt_cache_miss_tokens)

  let hitRate = null
  if (hit !== null) {
    const hitPlusMiss = hit + (miss !== null ? miss : 0)
    if (miss !== null && hitPlusMiss > 0) {
      hitRate = hit / hitPlusMiss
    } else if (miss === null && prompt !== null && prompt > 0) {
      hitRate = hit / prompt
    }
    if (hitRate !== null) hitRate = Math.round(hitRate * 10000) / 10000
  }

  return {
    cacheHitTokens: hit,
    cacheMissTokens: miss,
    cacheSource,
    cacheHitRate: hitRate,
  }
}

// 从上游 usage 里取本次消耗：total_tokens 优先；没有就 prompt+completion 估算（estimated:true）；
// 两者都没有 → tokens:0 + source:'missing'（不猜固定值）。
// v0.3.9：缓存命中只做度量，**不改计费口径**——命中部分在 prompt_tokens/total_tokens 里已含，
//   所以 tokens 一律沿用上游原值，绝不把 cached 当成 0 再重算（否则配额会被少记）。
export function extractUsage(usage) {
  const source = isObject(usage) ? usage : {}
  const read = readCount
  const total = read(source.total_tokens)
  const prompt = read(source.prompt_tokens)
  const completion = read(source.completion_tokens)
  const cache = extractCacheUsage(source, prompt)
  const base = {
    promptTokens: prompt,
    completionTokens: completion,
    cacheHitTokens: cache.cacheHitTokens,
    cacheMissTokens: cache.cacheMissTokens,
    cacheSource: cache.cacheSource,
    cacheHitRate: cache.cacheHitRate,
  }
  if (total !== null && total > 0) {
    return { tokens: total, estimated: false, source: 'total_tokens', ...base }
  }
  if (prompt !== null || completion !== null) {
    return {
      tokens: Math.max(0, (prompt || 0) + (completion || 0)),
      estimated: true,
      source: 'prompt_plus_completion',
      ...base,
    }
  }
  return { tokens: 0, estimated: true, source: 'missing', ...base }
}

// 超额文案（按 scope 区分用户/群）。
export function blockedTextFor(scope, { used, limit } = {}) {
  const template = normalizeScope(scope) === 'group' ? QUOTA_TEXTS.groupBlocked : QUOTA_TEXTS.userBlocked
  return template
    .replace('{used}', formatUsage(used))
    .replace('{limit}', formatUsage(limit))
}

// 接近上限的轻提示（每天一次，由 markWarned 控制）。
export function warnTextFor({ used, limit } = {}) {
  return QUOTA_TEXTS.warn
    .replace('{used}', formatUsage(used))
    .replace('{limit}', formatUsage(limit))
}

function defaultIo() {
  return {
    read(file) {
      try {
        return readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      } catch {
        return null
      }
    },
    write(file, text) {
      try {
        mkdirSync(dirname(file), { recursive: true })
        const tmp = `${file}.tmp`
        writeFileSync(tmp, text, 'utf8')
        renameSync(tmp, file)
        return true
      } catch {
        return false
      }
    },
  }
}

// 可注入存储：stateDir + now() + io{read,write}。默认文件 state\quota-<date>.json，
// 每次 state() 都按 now() 检查日期，跨日自动换账本（不需要定时器）。
export function createQuotaStore({ stateDir, now = () => Date.now(), io } = {}) {
  const dir = String(stateDir ?? '').trim()
  if (!dir) throw new Error('createQuotaStore 需要 stateDir')
  const storeIo = isObject(io) && typeof io.read === 'function' && typeof io.write === 'function'
    ? io
    : defaultIo()
  let cached = null // {date, state}
  let lastError = ''

  function fileForDate(date) {
    return join(dir, `quota-${date}.json`)
  }

  function file() {
    return fileForDate(quotaDateOf(now()))
  }

  function loadForDate(date) {
    const path = fileForDate(date)
    const raw = storeIo.read(path)
    if (raw === null || raw === '') return { state: emptyQuotaState(date), error: '' }
    try {
      const parsed = JSON.parse(raw)
      return { state: normalizeQuotaState(parsed, date), error: '' }
    } catch (error) {
      return { state: emptyQuotaState(date), error: `state 解析失败 ${path}: ${error?.message || error}` }
    }
  }

  function state() {
    const date = quotaDateOf(now())
    if (cached && cached.date === date) return cached.state
    const loaded = loadForDate(date)
    lastError = loaded.error
    cached = { date, state: loaded.state }
    return cached.state
  }

  function save() {
    const date = quotaDateOf(now())
    const current = state()
    const ok = storeIo.write(fileForDate(date), `${JSON.stringify(current, null, 2)}\n`)
    if (!ok) lastError = `state 写入失败 ${fileForDate(date)}`
    return ok
  }

  return {
    stateDir: dir,
    state,
    save,
    file,
    check: ({ scope, key, limits }) => checkQuota({ scope, key, limits, state: state(), nowMs: now() }),
    add: ({ scope, key, tokens }) => {
      const record = addUsage({ scope, key, tokens, state: state(), nowMs: now() })
      save()
      return record
    },
    reset: ({ scope, key }) => {
      const result = resetQuotaEntry({ scope, key, state: state() })
      if (result.removed) save()
      return result
    },
    get lastError() {
      return lastError
    },
  }
}
