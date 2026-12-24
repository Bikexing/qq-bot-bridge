#!/usr/bin/env node
// observe.mjs — C1 观察式接话（t34）：非@消息进队列 + 与 proactive 共用 tick 的拟真接话判定。
// 纯逻辑 + 可注入 judge；不自己起定时器（由 proactiveTick 驱动）。

export const OBSERVE_MAX_CONTEXT = 8
export const OBSERVE_TYPING_MIN_MS = 300
export const OBSERVE_TYPING_MAX_MS = 2500
export const OBSERVE_JUDGE_TIMEOUT_MS = 8000

export const OBSERVE_DEFAULTS = Object.freeze({
  enabled: false,
  cooldownMs: 5 * 60 * 1000,
  dailyLimit: 6,
  judgeDailyLimit: 30,
  judgePerGroupMs: 5 * 60 * 1000,
  p: 0.25,
  typingDelay: true,
})

/** 去掉 <@openid> / <@all> 等平台提及标记。 */
export function stripMentions(text = '') {
  return String(text ?? '')
    .replace(/<@!?[^>\s]{1,64}>/gu, '')
    .replace(/<@all>/giu, '')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim()
}

/** 每群观察队列：未读指针 + 冷却/日计数（进程内，重启清空）。 */
export function createObserveQueue({ now = Date.now, maxPerGroup = 20 } = {}) {
  const groups = new Map()
  const bucket = (key) => {
    if (!groups.has(key)) groups.set(key, { unread: [], lastSeenAt: 0, lastReplyAt: 0, lastJudgeAt: 0, judgeCount: 0, replies: 0, day: '' })
    return groups.get(key)
  }
  const dayKey = (ts) => new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10)
  return {
    record({ groupId = '', openid = '', nickname = '', text = '', ts = now(), at = false } = {}) {
      const key = String(groupId ?? '').trim()
      const content = stripMentions(text)
      if (!key || !content) return false
      const entry = bucket(key)
      const day = dayKey(ts)
      if (entry.day !== day) { entry.day = day; entry.replies = 0; entry.judgeCount = 0 }
      entry.unread.push({ openid: String(openid ?? ''), nickname: String(nickname ?? ''), text: content, ts, at: at === true })
      if (entry.unread.length > maxPerGroup) entry.unread.splice(0, entry.unread.length - maxPerGroup)
      entry.lastSeenAt = ts
      return true
    },
    state(groupId = '', ts = now()) {
      const key = String(groupId ?? '').trim()
      if (!groups.has(key)) return null
      const entry = groups.get(key)
      const day = dayKey(ts)
      if (entry.day !== day) { entry.day = day; entry.replies = 0; entry.judgeCount = 0 }
      return entry
    },
    hasAt(groupId = '') {
      const entry = groups.get(String(groupId ?? '').trim())
      return Boolean(entry && entry.unread.some((m) => m.at === true))
    },
    peekAt(groupId = '') {
      const entry = groups.get(String(groupId ?? '').trim())
      if (!entry) return null
      const hit = entry.unread.find((m) => m.at === true)
      return hit || null
    },
    hasUnread(groupId = '') {
      const entry = groups.get(String(groupId ?? '').trim())
      return Boolean(entry && entry.unread.length)
    },
    peek(groupId = '', limit = OBSERVE_MAX_CONTEXT) {
      const entry = groups.get(String(groupId ?? '').trim())
      return entry ? entry.unread.slice(-limit) : []
    },
    markJudged(groupId = '', { replied = false, ts = now() } = {}) {
      const entry = this.state(groupId, ts)
      if (!entry) return false
      entry.lastJudgeAt = ts
      entry.judgeCount += 1
      if (replied) { entry.lastReplyAt = ts; entry.replies += 1; entry.unread = [] }
      return true
    },
    clear(groupId = '') { return groups.delete(String(groupId ?? '').trim()) },
    size() { return groups.size },
  }
}

/** 配置解析：reply.observe.*（缺省见 OBSERVE_DEFAULTS；非法值回落默认）。 */
export function resolveObserveConfig(source = null) {
  const raw = source && typeof source === 'object' && source.reply && typeof source.reply === 'object' && source.reply.observe && typeof source.reply.observe === 'object' ? source.reply.observe : {}
  const num = (value, fallback, min, max) => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, n))
  }
  return {
    enabled: raw.enabled === true,
    cooldownMs: num(raw.cooldownMs, OBSERVE_DEFAULTS.cooldownMs, 0, 24 * 3600 * 1000),
    dailyLimit: Math.floor(num(raw.dailyLimit, OBSERVE_DEFAULTS.dailyLimit, 0, 100)),
    judgeDailyLimit: Math.floor(num(raw.judgeDailyLimit, OBSERVE_DEFAULTS.judgeDailyLimit, 0, 1000)),
    judgePerGroupMs: num(raw.judgePerGroupMs, OBSERVE_DEFAULTS.judgePerGroupMs, 0, 3600 * 1000),
    p: num(raw.p, OBSERVE_DEFAULTS.p, 0, 1),
    typingDelay: raw.typingDelay !== false,
  }
}

/**
 * 规则前置：冷却 / 日上限 / 判断频率（无副作用，调用方决定是否 markJudged）。
 * @returns {{ok:boolean, reason:string}}
 */
export function shouldObserveNow({ state = null, cfg = OBSERVE_DEFAULTS, now = Date.now() } = {}) {
  if (!cfg.enabled) return { ok: false, reason: 'disabled' }
  if (!state || !state.unread.length) return { ok: false, reason: 'no_unread' }
  if (state.lastReplyAt && now - state.lastReplyAt < cfg.cooldownMs) return { ok: false, reason: 'cooldown' }
  if (state.replies >= cfg.dailyLimit) return { ok: false, reason: 'daily_limit' }
  if (state.judgeCount >= cfg.judgeDailyLimit) return { ok: false, reason: 'judge_daily_limit' }
  if (state.lastJudgeAt && now - state.lastJudgeAt < cfg.judgePerGroupMs) return { ok: false, reason: 'judge_throttle' }
  return { ok: true, reason: '' }
}

/** 判断用 prompt：主 persona + 最近 ≤8 条观察消息。 */
export function buildJudgeMessages({ persona = '', messages = [] } = {}) {
  const context = (Array.isArray(messages) ? messages : []).slice(-OBSERVE_MAX_CONTEXT)
    .map((item) => `${item.nickname || '群友'}：${item.text}`).join('\n')
  const system = [
    String(persona ?? '').trim(),
    '',
    '【接话判断】下面是群里最近的非 @ 消息。只判断「此刻插一句话是否自然」，不要罗列分析。',
    '只输出 JSON：{"reply":"yes"|"no","how":"一句话接法（yes 时给，≤40 字）"}',
  ].join('\n')
  return [
    { role: 'system', content: system },
    { role: 'user', content: context || '（暂无消息）' },
  ]
}

/** 解析判断输出；非法/空 → {reply:'no', fallback:true}（调用方再用 p 兜底）。 */
export function parseJudgeReply(text = '') {
  const raw = String(text ?? '').trim().replace(/^```(?:json)?/iu, '').replace(/```$/u, '')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const data = JSON.parse(raw.slice(start, end + 1))
      const reply = String(data?.reply ?? '').trim().toLowerCase()
      const how = String(data?.how ?? '').trim().slice(0, 80)
      if (reply === 'yes' || reply === 'no') return { reply, how, fallback: false }
    } catch { /* 落到兜底 */ }
  }
  return { reply: 'no', how: '', fallback: true }
}

/**
 * 一次轻量判断调用（直接打 8085；失败/超时 → 返回 {ok:false}，由调用方按 p 兜底）。
 */
export async function judgeObserve({
  persona = '', messages = [], fetchImpl = fetch,
  baseURL = 'http://127.0.0.1:8085/v1/chat/completions', model = 'deepseek-flash-kb',
  timeoutMs = OBSERVE_JUDGE_TIMEOUT_MS, temperature = 0.6, maxTokens = 80,
} = {}) {
  const started = Date.now()
  try {
    const res = await fetchImpl(baseURL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kb-mode': 'off' },
      body: JSON.stringify({ model, temperature, max_tokens: maxTokens, stream: false, messages: buildJudgeMessages({ persona, messages }) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res || res.ok === false) return { ok: false, decision: { reply: 'no' }, ms: Date.now() - started }
    const data = await res.json()
    const content = data?.choices?.[0]?.message?.content ?? ''
    return { ok: true, decision: parseJudgeReply(content), ms: Date.now() - started, promptTokens: data?.usage?.prompt_tokens ?? null, completionTokens: data?.usage?.completion_tokens ?? null }
  } catch (error) {
    return { ok: false, decision: { reply: 'no' }, ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 80) }
  }
}

/** 判定落锤：judge 失败 → 按 p 兜底；成功按 reply。 */
export function decideObserve({ judgeOk = false, decision = null, p = OBSERVE_DEFAULTS.p, rng = Math.random } = {}) {
  if (judgeOk && decision && (decision.reply === 'yes' || decision.reply === 'no')) {
    return { reply: decision.reply, how: decision.how || '', via: 'judge' }
  }
  return { reply: rng() < p ? 'yes' : 'no', how: '', via: 'fallback_p' }
}

/** 打字延迟：按字数线性 300–2500ms（typingDelay=false 时 0）。 */
export function typingDelayFor(text = '', { enabled = true, minMs = OBSERVE_TYPING_MIN_MS, maxMs = OBSERVE_TYPING_MAX_MS } = {}) {
  if (!enabled) return 0
  const chars = String(text ?? '').length
  if (chars <= 0) return minMs
  const perChar = 60
  return Math.min(maxMs, Math.max(minMs, chars * perChar))
}
