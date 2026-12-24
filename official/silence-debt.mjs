// ---------------------------------------------------------------------------
// v1.11.0：沉默负债惩罚（按语义相关度累计）——纯算法 + 原子持久化
//   负债 key：群维度 group:<groupId>、私聊维度 user:<userId>
//   每条记 { debt, passStreak, lastTs, lastScore }
//   累计：模型输出 PASS（被吞掉）时 debt += score（无向量分数按 keywordScore=0.6）、passStreak++
//   衰减：真回复后 debt *= 0.3、passStreak=0；距 lastTs 每满 10 分钟 debt *= 0.9（读时惰性算，无定时器）
//   惩罚：debt >= punishThreshold → 必须回复（本次不注入 [[PASS]]）
//   上限：debt 封顶 maxDebt，防止无限累积后永久强制
// 状态文件读写原子（临时文件 + rename），同 key 并发消息用进程内串行队列，保证不丢更新。
// ---------------------------------------------------------------------------

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 沉默负债缺省值（与 INFINITY_DEFAULTS.silenceDebt 同一口径）。 */
export const SILENCE_DEBT_DEFAULTS = Object.freeze({
  enabled: true,
  // 达到该负债值即进入「必须回复」（不注入判定指令）
  punishThreshold: 3,
  // 负债上限，防无限累积后永久强制
  maxDebt: 12,
  // keyword 命中且没有向量分数时，单次 PASS 记的 score
  keywordScore: 0.6,
  // 真正回复后的乘性衰减
  replyDecay: 0.3,
  // 时间衰减：每满 timeDecayIntervalMs 乘一次 timeDecayFactor（读时惰性计算）
  timeDecayFactor: 0.9,
  timeDecayIntervalMs: 600_000,
})

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toNumberInRange(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  if (n < min || n > max) return fallback
  return n
}

function round6(value) {
  return Math.round(Number(value) * 1e6) / 1e6
}

/** 群/私聊负债 key：group:<groupId> / user:<userId>。 */
export function debtKeyFor({ groupId = '', userId = '' } = {}) {
  const group = String(groupId ?? '').trim()
  if (group) return `group:${group}`
  const user = String(userId ?? '').trim()
  if (user) return `user:${user}`
  return ''
}

/** 规整策略配置（非法值回落默认，不抛错）。 */
export function normalizeDebtPolicy(raw = {}) {
  const src = isObject(raw) ? raw : {}
  const defaults = SILENCE_DEBT_DEFAULTS
  return {
    enabled: src.enabled !== false,
    punishThreshold: toNumberInRange(src.punishThreshold, defaults.punishThreshold, 0.1, 10_000),
    maxDebt: toNumberInRange(src.maxDebt, defaults.maxDebt, 0.1, 100_000),
    keywordScore: toNumberInRange(src.keywordScore, defaults.keywordScore, 0, 1),
    replyDecay: toNumberInRange(src.replyDecay, defaults.replyDecay, 0, 1),
    timeDecayFactor: toNumberInRange(src.timeDecayFactor, defaults.timeDecayFactor, 0, 1),
    timeDecayIntervalMs: Math.floor(toNumberInRange(src.timeDecayIntervalMs, defaults.timeDecayIntervalMs, 1000, 86_400_000)),
  }
}

/** 新建一条空负债。 */
export function createDebtEntry(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now()
  return { debt: 0, passStreak: 0, lastTs: ts, lastScore: null }
}

/** 规整从磁盘读到的条目（坏数据不抛错）。 */
export function normalizeDebtEntry(raw, policy = SILENCE_DEBT_DEFAULTS) {
  const cfg = normalizeDebtPolicy(policy)
  if (!isObject(raw)) return createDebtEntry()
  const debt = Number(raw.debt)
  const streak = Number(raw.passStreak)
  const ts = Number(raw.lastTs)
  const score = Number(raw.lastScore)
  return {
    debt: round6(Math.min(cfg.maxDebt, Math.max(0, Number.isFinite(debt) ? debt : 0))),
    passStreak: Number.isFinite(streak) && streak >= 0 ? Math.floor(streak) : 0,
    lastTs: Number.isFinite(ts) ? Math.floor(ts) : Date.now(),
    lastScore: Number.isFinite(score) ? round6(score) : null,
  }
}

/**
 * 时间衰减（惰性）：距 lastTs 每满 timeDecayIntervalMs，debt *= timeDecayFactor。
 * 返回新对象；lastTs 前移的整周期数 × 间隔，小数周期保留（不足一个周期不动）。
 */
export function applyTimeDecay(entry, nowMs = Date.now(), policy = SILENCE_DEBT_DEFAULTS) {
  const cfg = normalizeDebtPolicy(policy)
  const base = normalizeDebtEntry(entry, cfg)
  const now = Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now()
  const elapsed = now - base.lastTs
  if (elapsed < cfg.timeDecayIntervalMs || cfg.timeDecayFactor >= 1) return base
  const steps = Math.floor(elapsed / cfg.timeDecayIntervalMs)
  const debt = round6(Math.min(cfg.maxDebt, base.debt * (cfg.timeDecayFactor ** steps)))
  return {
    ...base,
    debt,
    // 只前移整周期，余数留给下次（保证「每满 10 分钟」精确，不会因为频繁读而吞掉零头）
    lastTs: base.lastTs + steps * cfg.timeDecayIntervalMs,
  }
}

/** 一次 PASS（被吞掉）：debt += score（封顶 maxDebt）、passStreak++、刷新 lastTs/lastScore。 */
export function addPassDebt(entry, { score = null, nowMs = Date.now() } = {}, policy = SILENCE_DEBT_DEFAULTS) {
  const cfg = normalizeDebtPolicy(policy)
  const base = applyTimeDecay(entry, nowMs, cfg)
  const now = Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now()
  const rawScore = score === null || score === undefined ? cfg.keywordScore : Number(score)
  const delta = Number.isFinite(rawScore) ? Math.max(0, rawScore) : cfg.keywordScore
  return {
    debt: round6(Math.min(cfg.maxDebt, base.debt + delta)),
    passStreak: base.passStreak + 1,
    lastTs: now,
    lastScore: round6(Math.min(1, delta)),
  }
}

/** 一次真回复：debt *= replyDecay（先做时间衰减）、passStreak=0。 */
export function applyReplyDecay(entry, { nowMs = Date.now() } = {}, policy = SILENCE_DEBT_DEFAULTS) {
  const cfg = normalizeDebtPolicy(policy)
  const base = applyTimeDecay(entry, nowMs, cfg)
  const now = Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs)) : Date.now()
  return {
    debt: round6(Math.min(cfg.maxDebt, base.debt * cfg.replyDecay)),
    passStreak: 0,
    lastTs: now,
    lastScore: base.lastScore,
  }
}

/** 是否已到「必须回复」阈值（默认 3.0）。 */
export function isMustReply(entry, policy = SILENCE_DEBT_DEFAULTS, nowMs = Date.now()) {
  const cfg = normalizeDebtPolicy(policy)
  const debt = Number(applyTimeDecay(entry, nowMs, cfg).debt) || 0
  return cfg.enabled !== false && debt >= cfg.punishThreshold
}

/** 单次 PASS 的计分值：有向量分数用分数，否则 keywordScore（默认 0.6）。 */
export function scoreForPass({ score = null } = {}, policy = SILENCE_DEBT_DEFAULTS) {
  const cfg = normalizeDebtPolicy(policy)
  const n = score === null || score === undefined ? NaN : Number(score)
  return Number.isFinite(n) ? round6(Math.max(0, Math.min(1, n))) : cfg.keywordScore
}

// ---------------------------------------------------------------------------
// 持久化：原子写（临时文件 + rename）+ 进程内串行队列（一次性读-改-写）
// ---------------------------------------------------------------------------

function readStateFile(file) {
  try {
    const text = readFileSync(file, 'utf8')
    const parsed = JSON.parse(text)
    return isObject(parsed) ? parsed : {}
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    return {}
  }
}

function writeStateFileAtomic(file, state) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

/**
 * 沉默负债存储。
 * @param {{ file: string, now?: () => number, getConfig?: () => object, fs?: object }} options
 *   fs 可注入（{ readState, writeState }），便于单测不碰真实磁盘行为。
 */
export function createSilenceDebtStore({ file = '', now = () => Date.now(), getConfig = () => SILENCE_DEBT_DEFAULTS, fs = null } = {}) {
  const readState = fs?.readState || (() => readStateFile(file))
  const writeState = fs?.writeState || ((state) => writeStateFileAtomic(file, state))
  // 进程内串行队列：同一个 key 的并发消息不会丢更新（读-改-写整体串行）。
  let tail = Promise.resolve()
  const enqueue = (task) => {
    const run = tail.then(task, task)
    tail = run.then(() => undefined, () => undefined)
    return run
  }

  const policy = () => normalizeDebtPolicy(getConfig())

  /** 只读快照（惰性时间衰减，不落盘）：{ debt, passStreak, lastTs, lastScore }。 */
  async function peek(key) {
    const cfg = policy()
    return enqueue(() => {
      const state = readState()
      const entry = normalizeDebtEntry(state[String(key)], cfg)
      return applyTimeDecay(entry, now(), cfg)
    })
  }

  /** PASS 记账：一次性读-改-写，返回 { before, after }。 */
  async function recordPass(key, score = null) {
    const cfg = policy()
    return enqueue(() => {
      const state = readState()
      const before = applyTimeDecay(normalizeDebtEntry(state[String(key)], cfg), now(), cfg)
      const after = addPassDebt(before, { score, nowMs: now() }, cfg)
      const next = { ...state, [String(key)]: after }
      writeState(next)
      return { before, after }
    })
  }

  /** 真回复记账：debt *= 0.3、passStreak=0（同样读-改-写 + 原子落盘）。 */
  async function recordReply(key) {
    const cfg = policy()
    return enqueue(() => {
      const state = readState()
      const before = applyTimeDecay(normalizeDebtEntry(state[String(key)], cfg), now(), cfg)
      const after = applyReplyDecay(before, { nowMs: now() }, cfg)
      const next = { ...state, [String(key)]: after }
      writeState(next)
      return { before, after }
    })
  }

  /** 同步快照（日志用；不做 IO）。 */
  function snapshotSync(key) {
    const cfg = policy()
    const state = readState()
    return applyTimeDecay(normalizeDebtEntry(state[String(key)], cfg), now(), cfg)
  }

  /** 该条目是否必须回复（同步，用配置阈值判定）。 */
  function mustReplyFor(entry) {
    const cfg = policy()
    return cfg.enabled !== false && Number(entry?.debt) >= cfg.punishThreshold
  }

  return { file, peek, recordPass, recordReply, snapshotSync, mustReplyFor, policy, now }
}
