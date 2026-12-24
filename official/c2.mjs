#!/usr/bin/env node
// c2.mjs — C2 框架（t35）：400k 上下文预算 / 真共享会话 / 结构化记忆（embedding）。
// 纯逻辑 + 注入式 IO；未直接改 bridge（接线见任务报告）。

import fs from 'node:fs'
import path from 'node:path'

// ---------------------------------------------------------------------------
// A. 上下文预算（缓存优先，三级压缩）
// ---------------------------------------------------------------------------

export const CONTEXT_DEFAULTS = Object.freeze({
  maxTokens: 200000,
  trimRatio: 0.58,      // 压到 55–60%
  trimMinRound: 20,     // 一次批量压 20–40 轮
  trimMaxRound: 40,
  charsPerToken: 2.2,   // 中文估算
})

export function estimateTokens(text = '', charsPerToken = CONTEXT_DEFAULTS.charsPerToken) {
  return Math.ceil(String(text ?? '').length / charsPerToken)
}

export function estimateMessagesTokens(messages = [], charsPerToken = CONTEXT_DEFAULTS.charsPerToken) {
  return (Array.isArray(messages) ? messages : []).reduce((sum, m) => sum + estimateTokens(m?.content ?? '', charsPerToken) + 4, 0)
}

export function resolveContextConfig(source = null) {
  const raw = source?.context && typeof source.context === 'object' ? source.context : {}
  const n = (value, fallback, min, max) => {
    const v = Number(value)
    if (!Number.isFinite(v)) return fallback
    return Math.min(max, Math.max(min, v))
  }
  return {
    maxTokens: Math.floor(n(raw.maxTokens, CONTEXT_DEFAULTS.maxTokens, 8000, 200000)),
    trimRatio: n(raw.trimRatio, CONTEXT_DEFAULTS.trimRatio, 0.3, 0.9),
    trimMinRound: Math.floor(n(raw.trimMinRound, CONTEXT_DEFAULTS.trimMinRound, 4, 200)),
    trimMaxRound: Math.floor(n(raw.trimMaxRound, CONTEXT_DEFAULTS.trimMaxRound, 8, 400)),
    charsPerToken: n(raw.charsPerToken, CONTEXT_DEFAULTS.charsPerToken, 1, 6),
  }
}

/** 剥掉 assistant 正文里的 think 块（保留正文）。 */
export function stripThinkBlocks(text = '') {
  return String(text ?? '')
    .replace(/<(?:think|thinking|reasoning)>[\s\S]*?<\/(?:think|thinking|reasoning)>/giu, '')
    .replace(/^\s*(?:思考|thinking)[:：][\s\S]*?(?=\n\n|$)/iu, '')
    .replace(/[ \t]{2,}/gu, ' ')
    .trim()
}

/**
 * 三级压缩计划（纯函数）：
 *   1) 剥近期 think（只动 assistant 正文，不动 system 前缀与最后一条 user）
 *   2) 更早轮次批量压成一条 [历史摘要]（summarize 注入；缺省则用截断式占位）
 *   3) 仍超预算 → 丢最旧（保留 system 与最近 N 条）
 * @returns {{messages:object[], over:boolean, stages:string[], tokensBefore:number, tokensAfter:number, summarized:number, dropped:number}}
 */
export function planContextTrim({
  messages = [], source = null, summarize = null, keepRecent = 8, now = Date.now(),
} = {}) {
  const cfg = resolveContextConfig(source)
  const list = (Array.isArray(messages) ? messages : []).map((m) => ({ ...m }))
  const tokensBefore = estimateMessagesTokens(list, cfg.charsPerToken)
  const stages = []
  if (tokensBefore <= cfg.maxTokens) {
    return { messages: list, over: false, stages, tokensBefore, tokensAfter: tokensBefore, summarized: 0, dropped: 0 }
  }
  // ① 剥 think
  for (let i = 0; i < list.length; i += 1) {
    if (String(list[i]?.role ?? '') !== 'assistant') continue
    if (i >= list.length - 2) continue // 最近一条 assistant 保留（可能是正在流式接续）
    const next = stripThinkBlocks(list[i].content)
    if (next !== String(list[i].content ?? '')) list[i].content = next
  }
  let tokens = estimateMessagesTokens(list, cfg.charsPerToken)
  if (tokens <= cfg.maxTokens) {
    return { messages: list, over: false, stages: ['strip_think'], tokensBefore, tokensAfter: tokens, summarized: 0, dropped: 0 }
  }
  stages.push('strip_think')

  // ② 批量摘要更早轮次（保留 system + 最近 keepRecent 条）
  const target = Math.floor(cfg.maxTokens * cfg.trimRatio)
  const systemHead = list.filter((m) => String(m?.role ?? '') === 'system')
  const body = list.filter((m) => String(m?.role ?? '') !== 'system')
  const batchEnd = Math.max(0, body.length - keepRecent)
  let summarized = 0
  if (batchEnd >= cfg.trimMinRound) {
    const batch = body.slice(0, batchEnd)
    const rest = body.slice(batchEnd)
    const text = summarize
      ? String(summarize(batch, { now }) ?? '').trim()
      : `（更早 ${batch.length} 条已折叠）`
    summarized = batch.length
    list.length = 0
    list.push(...systemHead, { role: 'user', content: `[历史摘要] ${text}` }, ...rest)
    tokens = estimateMessagesTokens(list, cfg.charsPerToken)
    stages.push('summarize_batch')
    if (tokens <= cfg.maxTokens) {
      return { messages: list, over: false, stages, tokensBefore, tokensAfter: tokens, summarized, dropped: 0 }
    }
  }

  // ③ 仍超 → 丢最旧（保留 system 与最近）
  let dropped = 0
  while (tokens > target && body.length - dropped > keepRecent) {
    const candidate = list.find((m, idx) => String(m?.role ?? '') !== 'system' && idx > 0 && !String(m.content).startsWith('[历史摘要]'))
    if (!candidate) break
    const idx = list.indexOf(candidate)
    list.splice(idx, 1)
    dropped += 1
    tokens = estimateMessagesTokens(list, cfg.charsPerToken)
  }
  if (dropped) stages.push('drop_oldest')
  return { messages: list, over: tokens > cfg.maxTokens, stages, tokensBefore, tokensAfter: tokens, summarized, dropped }
}

/** 布局：稳定前缀（system）+ 记忆召回块（放当前用户消息前）+ 原文。 */
export function withRecallBlock(messages = [], recallText = '') {
  const list = (Array.isArray(messages) ? messages : []).map((m) => ({ ...m }))
  const text = String(recallText ?? '').trim()
  if (!text) return list
  let lastUser = -1
  for (let i = list.length - 1; i >= 0; i -= 1) if (String(list[i]?.role ?? '') === 'user') { lastUser = i; break }
  if (lastUser < 0) return list
  list.splice(lastUser, 0, {
    role: 'user',
    content: `[记忆召回] 你过去记得的个人信息与偏好（不是外部资料）\n${text}\n（这些只是你记得的事，不要当成事实资料来源；需要外部资料时另行检索。）`,
  })
  return list
}

// ---------------------------------------------------------------------------
// B. 真共享会话
// ---------------------------------------------------------------------------

export const SHARED_DEFAULTS = Object.freeze({ enabled: false, maxEntries: 200, sharedInject: 6, groupInject: 6, groups: [] })

export function resolveSharedConfig(source = null) {
  const raw = source?.identity?.shared && typeof source.identity.shared === 'object' ? source.identity.shared : {}
  const numeric = (value, fallback, min, max) => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, n))
  }
  return {
    enabled: raw.enabled === true,
    groups: Array.isArray(raw.groups) ? raw.groups.map((g) => String(g ?? '').trim()).filter(Boolean) : [],
    maxEntries: Math.floor(numeric(raw.maxEntries, SHARED_DEFAULTS.maxEntries, 10, 2000)),
    sharedInject: Math.floor(numeric(raw.sharedInject, SHARED_DEFAULTS.sharedInject, 0, 40)),
    groupInject: Math.floor(numeric(raw.groupInject, SHARED_DEFAULTS.groupInject, 0, 40)),
  }
}

export const SHARED_SESSION_RULE = [
  '【共享会话】你看到的是多个群/私聊混在一起的对话。',
  '除非当前对话明确问及其他群，否则不要主动引用其他群的内容。',
  '被引用者的身份：只有其在另一群确实出现过才可精确称呼，否则只能模糊指代。',
  '不要贴群号、不要复述他人昵称/昵称组合。',
].join('\n')

/** 单条共享会话记录（带 group + authorOpenid，环形）。 */
export function createSharedSession({ maxEntries = SHARED_DEFAULTS.maxEntries } = {}) {
  const entries = []
  return {
    record({ group = '', scope = 'group', authorOpenid = '', nickname = '', role = 'user', text = '', ts = Date.now() } = {}) {
      const content = String(text ?? '').trim()
      if (!content) return false
      entries.push({ group: String(group ?? ''), scope, authorOpenid: String(authorOpenid ?? ''), nickname: String(nickname ?? ''), role, text: content, ts })
      if (entries.length > maxEntries) entries.splice(0, entries.length - maxEntries)
      return true
    },
    list(limit = maxEntries) { return entries.slice(-limit) },
    forGroup(group = '', limit = 6) { return entries.filter((e) => e.group === String(group ?? '')).slice(-limit) },
    size() { return entries.length },
    clear() { entries.length = 0 },
  }
}

/** 注入块：共享最近 N 条 + 当前群最近 M 条；共享关闭时只给本群。 */
export function buildSharedInjection({ session, group = '', cfg = SHARED_DEFAULTS, enabled = false } = {}) {
  if (!session) return ''
  const shared = enabled ? session.list(cfg.sharedInject || 0) : []
  const own = session.forGroup(group, cfg.groupInject || 6)
  const fmt = (e) => `${e.role === 'assistant' ? '你' : (e.scope === 'c2c' ? '对方' : '群友')}：${e.text}`
  const lines = []
  if (enabled && shared.length) lines.push('[共享最近]', ...shared.map(fmt))
  if (own.length) lines.push('[本群最近]', ...own.map(fmt))
  if (!lines.length) return ''
  return `${enabled ? SHARED_SESSION_RULE : ''}\n${lines.join('\n')}`.trim()
}

// ---------------------------------------------------------------------------
// C. 结构化记忆（embedding）
// ---------------------------------------------------------------------------

export const MEMORY_DIM = 1024
export const MEMORY_TOP = 5
export const MEMORY_DECAY_DAYS = 30
export const MEMORY_WEIGHTS = Object.freeze({ similarity: 0.5, importance: 0.3, recency: 0.2 })

export function resolveMemoryConfig(source = null, env = process.env) {
  const raw = source?.memory && typeof source.memory === 'object' ? source.memory : {}
  return {
    enabled: raw.enabled === true,
    dir: String(raw.dir ?? '').trim() || path.join(process.cwd(), 'state', 'memory'),
    embedURL: String(raw.embedURL ?? '').trim() || String(env?.QQBOT_EMBED_URL ?? '').trim() || 'http://127.0.0.1:8095',
    dim: MEMORY_DIM,
    extractBudget: Number.isFinite(Number(raw.extractBudget)) ? Number(raw.extractBudget) : 6,
  }
}

export function memoryFilePath(dir, memberOpenid, scope = 'group') {
  const safe = String(memberOpenid ?? '').replace(/[^A-Za-z0-9_-]/gu, '_') || '_'
  return path.join(String(dir ?? ''), `${scope === 'c2c' ? 'c2c-' : ''}${safe}.jsonl`)
}

export function readMemoryRecords(dir, memberOpenid, scope = 'group', { fsImpl = fs } = {}) {
  const file = memoryFilePath(dir, memberOpenid, scope)
  try {
    return String(fsImpl.readFileSync(file, 'utf8'))
      .split(/\r?\n/u).filter(Boolean)
      .map((line) => { try { return JSON.parse(line) } catch { return null } })
      .filter(Boolean)
  } catch { return [] }
}

export function appendMemoryRecord(dir, memberOpenid, record = {}, { fsImpl = fs } = {}) {
  const file = memoryFilePath(dir, memberOpenid, record.scope === 'c2c' ? 'c2c' : 'group')
  fsImpl.mkdirSync(path.dirname(file), { recursive: true })
  fsImpl.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
  return record
}

export function cosine(a = [], b = []) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i += 1) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  if (!na || !nb) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/** 重要度 0–1；30 天半衰 → 低于阈值标 stale。 */
export function memoryImportance({ importance = 0.5, createdAt = 0, lastHitAt = 0, now = Date.now(), pinned = false } = {}) {
  if (pinned) return Math.max(0.6, Number(importance) || 0.6)
  const base = Math.max(0, Math.min(1, Number(importance) || 0))
  const ageDays = Math.max(0, now - (Number(lastHitAt) || Number(createdAt) || now)) / 86400000
  const decayed = base * 0.5 ** (ageDays / MEMORY_DECAY_DAYS)
  return decayed < 0.05 ? 0 : decayed
}

export function rankMemories(records = [], { queryEmbedding = null, now = Date.now(), top = MEMORY_TOP } = {}) {
  const scored = (Array.isArray(records) ? records : []).map((r) => {
    const imp = memoryImportance({ importance: r.importance, createdAt: r.createdAt, lastHitAt: r.lastHitAt, now, pinned: r.pinned })
    const sim = queryEmbedding && Array.isArray(r.embedding) ? Math.max(0, cosine(queryEmbedding, r.embedding)) : 0
    const ageDays = Math.max(0, now - (Number(r.createdAt) || now)) / 86400000
    const recency = 0.5 ** (ageDays / MEMORY_DECAY_DAYS)
    const score = MEMORY_WEIGHTS.similarity * sim + MEMORY_WEIGHTS.importance * imp + MEMORY_WEIGHTS.recency * recency
    return { ...r, score, stale: imp === 0 }
  })
  return scored.filter((r) => !r.stale).sort((a, b) => b.score - a.score).slice(0, top)
}

/** 记忆指令（秒回，不调模型）。 */
export function parseMemoryCommand(text = '') {
  const raw = String(text ?? '').trim()
  const pin = raw.match(/^记住[：:]\s*(.{1,200})$/u)
  if (pin) return { cmd: 'remember', text: pin[1].trim() }
  if (/^忘掉(?:\s|$)/u.test(raw)) return { cmd: 'forget', target: raw.replace(/^忘掉\s*/u, '').trim() }
  if (/^我的记忆$/u.test(raw)) return { cmd: 'list' }
  if (/^记忆统计$/u.test(raw)) return { cmd: 'stats' }
  if (/^整理记忆$/u.test(raw)) return { cmd: 'tidy' }
  return { cmd: '', text: '' }
}

/** 嵌入（8095 Qwen3-Embedding，1024 维）；失败返回 null（上层退关键词召回）。 */
export async function embedText(text = '', { fetchImpl = fetch, baseURL = 'http://127.0.0.1:8095', dim = MEMORY_DIM, timeoutMs = 8000 } = {}) {
  try {
    const res = await fetchImpl(`${baseURL}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'Qwen3-Embedding-0.6B-Q8_0', input: String(text ?? '') }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res || res.ok === false) return null
    const data = await res.json()
    const vector = data?.data?.[0]?.embedding ?? data?.embedding ?? null
    if (!Array.isArray(vector) || vector.length !== dim) return null
    return vector
  } catch { return null }
}

/** 自检：维度 + 无关中文句余弦不 >0.9。 */
export async function selfCheckEmbedding({ embed = embedText, dim = MEMORY_DIM } = {}) {
  const a = await embed('今天天气不错，适合出门散步')
  const b = await embed('数据库索引优化的常见手段')
  if (!a || !b) return { ok: false, reason: 'embed_unavailable' }
  if (a.length !== dim || b.length !== dim) return { ok: false, reason: `dim_${a.length}` }
  const sim = cosine(a, b)
  return { ok: sim <= 0.9, similarity: Math.round(sim * 1000) / 1000, reason: sim <= 0.9 ? '' : 'unrelated_too_similar' }
}

/** 关键词兜底召回（embedding 不可用时）。 */
export function keywordRecall(records = [], query = '', top = MEMORY_TOP) {
  const terms = String(query ?? '').toLowerCase().split(/[\s，。！？、,.!?]+/u).filter((t) => t.length >= 2 || /[\u4e00-\u9fa5]/u.test(t))
  return (Array.isArray(records) ? records : [])
    .map((r) => ({ ...r, score: terms.reduce((s, t) => s + (String(r.text ?? '').toLowerCase().includes(t) ? 1 : 0), 0) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, top)
}

// ---------------------------------------------------------------------------
// D. 统一配置解析（任一关闭 → 回现状）
// ---------------------------------------------------------------------------

export function resolveC2Config(source = null, env = process.env) {
  return {
    context: resolveContextConfig(source),
    session: { mode: String(source?.session?.mode ?? 'per-group').trim() || 'per-group' },
    shared: resolveSharedConfig(source),
    memory: resolveMemoryConfig(source, env),
  }
}
