#!/usr/bin/env node
// QQ 官方机器人 · infinity 模式（v0.2.7 新增）
// 目标（仅联网 API / route=cloud 生效）：
//   1) 不限制上下文轮数（仍受 contextTokenBudget 约束）
//   2) 群记忆：把群里收到的消息（不论是否 @）写进每群环形缓冲（默认 200 条）
//   3) 自由发言：对「非 @ 群消息」用轻量判定决定要不要插话，且限速
// 平台事实（2026-10 实测 + 官方文档）：
//   平台有「群消息（全量模式）」事件 GROUP_MESSAGE_CREATE（intent 仍是 GROUP_AND_C2C_EVENT=1<<25），
//   但前提是机器人在开放平台开启了「接收所有消息」。本 bot 当前只收到 GROUP_AT_MESSAGE_CREATE，
//   所以自由发言默认是「能力已就绪、等平台开关」的状态，status 里会如实写明降级文案。
// 全部纯函数 / 可注入时钟与随机数，便于单测。
import { isCloudRoute } from './chatstyle.mjs'
import { PASS_BIAS_MODES, REPLY_MISS_CHANCE, normalizePassBias, normalizeSentinel } from './reply-decision.mjs'
import { normalizeDebtPolicy } from './silence-debt.mjs'

export const INFINITY_DEFAULTS = Object.freeze({
  enabled: false,
  // v0.2.8：infinity 关闭时忽略「非 @ 的全量群消息」——不记忆、不调模型、不回复、不计配额。
  // 设 false = 回滚旧行为：仍然写群记忆（只记忆、不发言）。
  ignoreFullMessagesWhenOff: true,
  // v0.3.4：触发方式（keyword=关键词+随机｜vector=向量相似度｜hybrid=关键词优先 + 向量兜底）。
  // 默认 keyword = 保持 v0.2.x 旧行为；config.official.json 显式写 vector 才走本地 embedding 8090。
  mode: 'keyword',
  // v0.3.4：向量触发参数（仅 mode=vector|hybrid 时使用；锚点不存用户原话，只是「这类话题该接话」的代表句）。
  vector: {
    baseURL: 'http://127.0.0.1:8090',
    model: 'bge',
    // 相似度阈值 0.3~0.9（越界回落默认 + warning）
    threshold: 0.55,
    anchors: [
      '大肥鱼', '你是谁', '机器人', '本鱼', '这个机器人怎么用',
      '帮忙查一下', '你知道这个吗', '能不能问你', '在吗', '有人吗',
    ],
    timeoutMs: 3000,
    cacheSize: 512,
    // v1.11.0：向量 floor——相似度低于 floor 的非关键词消息「不生成」（省钱、不打扰）。
    // 与 threshold 分工：threshold 是「值不值得接话」的旧闸门；floor 是「值不值得让模型看」的廉价前置筛。
    // modelDecide.enabled=true 时，score ∈ [floor, threshold) 的消息也会生成给模型自决（C 混合 B）。
    floor: 0.45,
  },
  // v0.3.5：活跃态（active state）。某条非 @ 群消息「向量命中且实际回复」后，本群在 windowMs 内
  // 改用更低的 threshold（默认 0.45，基础 0.55）；命中并回复时可按 refreshOnHit 顺延窗口。
  // 只影响向量判定的阈值——限速（perGroupPerMinute / memberCooldownMs）与 infinity off 语义完全不变。
  active: {
    enabled: true,
    windowMs: 180_000,
    threshold: 0.45,
    refreshOnHit: true,
  },
  // v1.11.0：模型自决接话（C 混合 B）。过 floor 后不强制回复，而是在本次请求的提示词末尾
  // 追加「接话判定」指令；模型只回哨兵 = 不发送。enabled=false 退回「过 floor 即回复」旧行为。
  modelDecide: {
    enabled: true,
    // 模型用来表示「不接话」的哨兵；判定时大小写不敏感、允许首尾空白与包裹标点
    sentinel: '[[PASS]]',
    // prefer-silence=默认倾向不接话｜balanced=持平｜prefer-reply=默认倾向接话
    // t16 情绪降权：默认 prefer-silence → balanced（倾向不接话不再作为默认取向）。
    passBias: 'balanced',
    // t16 被 @ 必回：置 true = @ 命中时不注入哨兵指令（回复概率 100%）；私聊仍可自决
    forceOnAt: true,
    forceOnPrivate: false,
  },
  // v1.11.0：沉默负债惩罚。模型 PASS（被吞掉）按语义相关度累计，到阈值后强制回复一次。
  silenceDebt: {
    enabled: true,
    // 达到该负债值进入「必须回复」（不注入哨兵指令）
    punishThreshold: 3,
    // 负债上限，防无限累积后永久强制
    maxDebt: 12,
    // keyword 命中且无向量分数时，单次 PASS 记的 score
    keywordScore: 0.6,
    // 真回复后：debt *= replyDecay、passStreak=0
    replyDecay: 0.3,
    // 时间衰减（读时惰性计算，无定时器）：每满 timeDecayIntervalMs 乘一次 timeDecayFactor
    timeDecayFactor: 0.9,
    timeDecayIntervalMs: 600_000,
  },
  // 自由发言基础概率（关键词命中时不受此概率限制）
  // t16：0.05 → REPLY_MISS_CHANCE(0.10)，与 floor 未命中接话通道统一同一缺省值（5%~15% 区间）。
  p: REPLY_MISS_CHANCE,
  // v0.3.9：白名单群（有人在就接，跳过向量判定；仍受限速）
  alwaysReplyGroups: [],
  // 每个群每分钟最多自由发言次数
  perGroupPerMinute: 2,
  // 同一成员被自由回应的冷却时间
  memberCooldownMs: 60_000,
  // 每群群记忆条数上限（环形缓冲）
  memoryPerGroup: 200,
  // 轮数无上限的标志（bridge 用它替换 /ctx 的轮数）
  turns: Infinity,
  // 触发自由发言的问句/关键词（命中即视为“值得插话”）
  keywords: [
    '本鱼', '机器人', 'bot', 'Bot', 'BOT',
    '？', '?',
    '怎么', '为什么', '为啥', '是不是', '能不能', '可不可以', '有没有',
    '谁', '啥', '吗',
  ],
  // 平台能力开关（探测结论；false 时 status 会写明降级）
  platform: {
    // 平台是否真的把「非 @ 群消息」推给我们：需要开放平台开启「接收所有消息」
    groupFullMessage: false,
    fullEvent: 'GROUP_MESSAGE_CREATE',
    atEvent: 'GROUP_AT_MESSAGE_CREATE',
    intent: 1 << 25,
    docUrl: 'https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html',
  },
})

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toIntInRange(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const i = Math.floor(n)
  if (i < min || i > max) return fallback
  return i
}

/** 触发方式白名单（配置与 /infinity mode 共用）。 */
export const INFINITY_MODES = Object.freeze(['keyword', 'vector', 'hybrid'])

/** 深拷贝一份 infinity 配置（含 vector.anchors），避免共享引用被就地改。 */
export function cloneInfinityConfig(config = INFINITY_DEFAULTS) {
  const source = isObject(config) ? config : INFINITY_DEFAULTS
  const vector = isObject(source.vector) ? source.vector : INFINITY_DEFAULTS.vector
  const active = isObject(source.active) ? source.active : INFINITY_DEFAULTS.active
  return {
    ...source,
    keywords: [...(Array.isArray(source.keywords) ? source.keywords : INFINITY_DEFAULTS.keywords)],
    alwaysReplyGroups: [...(Array.isArray(source.alwaysReplyGroups) ? source.alwaysReplyGroups : [])],
    vector: {
      ...vector,
      anchors: [...(Array.isArray(vector.anchors) ? vector.anchors : INFINITY_DEFAULTS.vector.anchors)],
    },
    active: { ...active },
    // v1.11.0：模型自决接话 + 沉默负债（都是对象，跟着深拷贝，避免共享引用被就地改）
    modelDecide: { ...(isObject(source.modelDecide) ? source.modelDecide : INFINITY_DEFAULTS.modelDecide) },
    silenceDebt: { ...(isObject(source.silenceDebt) ? source.silenceDebt : INFINITY_DEFAULTS.silenceDebt) },
    platform: { ...(isObject(source.platform) ? source.platform : INFINITY_DEFAULTS.platform) },
  }
}

/** 规范化 infinity 配置（非法值回落默认 + warnings，不抛错）。 */
export function resolveInfinityConfig(source) {
  const raw = isObject(source?.infinity) ? source.infinity : {}
  const warnings = []
  const config = cloneInfinityConfig(INFINITY_DEFAULTS)
  config.enabled = raw.enabled === true
  // v0.2.8：默认 true（关闭时忽略非 @ 全量消息）；只有显式写 false 才回滚到「永远记忆」。
  config.ignoreFullMessagesWhenOff = raw.ignoreFullMessagesWhenOff !== false
  if (raw.ignoreFullMessagesWhenOff !== undefined && typeof raw.ignoreFullMessagesWhenOff !== 'boolean') {
    warnings.push(`infinity.ignoreFullMessagesWhenOff 需是布尔值（当前: ${JSON.stringify(raw.ignoreFullMessagesWhenOff)}），已按 true 处理`)
  }

  // v0.3.4：触发方式 + 向量参数（非法值只 warning，不阻塞启动）。
  const modeRaw = typeof raw.mode === 'string' ? raw.mode.trim().toLowerCase() : ''
  if (INFINITY_MODES.includes(modeRaw)) config.mode = modeRaw
  else if (raw.mode !== undefined) {
    warnings.push(`infinity.mode 只能是 ${INFINITY_MODES.join('/')}（当前: ${JSON.stringify(raw.mode)}），已回落 ${INFINITY_DEFAULTS.mode}`)
  }
  const vectorRaw = isObject(raw.vector) ? raw.vector : {}
  const defaultVector = INFINITY_DEFAULTS.vector
  const vector = { ...defaultVector, anchors: [...defaultVector.anchors] }
  if (typeof vectorRaw.baseURL === 'string' && /^https?:\/\//iu.test(vectorRaw.baseURL.trim())) {
    vector.baseURL = vectorRaw.baseURL.trim().replace(/\/+$/u, '')
  } else if (vectorRaw.baseURL !== undefined) {
    warnings.push(`infinity.vector.baseURL 需是 http(s) 地址（当前: ${JSON.stringify(vectorRaw.baseURL)}），已回落 ${defaultVector.baseURL}`)
  }
  if (typeof vectorRaw.model === 'string' && vectorRaw.model.trim()) vector.model = vectorRaw.model.trim()
  else if (vectorRaw.model !== undefined) {
    warnings.push(`infinity.vector.model 需是非空字符串（当前: ${JSON.stringify(vectorRaw.model)}），已回落 ${defaultVector.model}`)
  }
  const threshold = Number(vectorRaw.threshold)
  if (Number.isFinite(threshold) && threshold >= 0.3 && threshold <= 0.9) vector.threshold = threshold
  else if (vectorRaw.threshold !== undefined) {
    warnings.push(`infinity.vector.threshold 需在 0.3~0.9（当前: ${JSON.stringify(vectorRaw.threshold)}），已回落 ${defaultVector.threshold}`)
  }
  const timeoutMs = toIntInRange(vectorRaw.timeoutMs, vector.timeoutMs, 200, 30_000)
  if (vectorRaw.timeoutMs !== undefined && timeoutMs !== Math.floor(Number(vectorRaw.timeoutMs))) {
    warnings.push(`infinity.vector.timeoutMs 需在 200~30000（当前: ${JSON.stringify(vectorRaw.timeoutMs)}），已回落 ${defaultVector.timeoutMs}`)
  }
  vector.timeoutMs = timeoutMs
  const cacheSize = toIntInRange(vectorRaw.cacheSize, defaultVector.cacheSize, 16, 4096)
  if (vectorRaw.cacheSize !== undefined && cacheSize !== Math.floor(Number(vectorRaw.cacheSize))) {
    warnings.push(`infinity.vector.cacheSize 需在 16~4096（当前: ${JSON.stringify(vectorRaw.cacheSize)}），已回落 ${defaultVector.cacheSize}`)
  }
  vector.cacheSize = cacheSize
  // v1.11.0：向量 floor（0~1）。它只是「值不值得让模型看」的前置筛，不替代 threshold。
  const floorRaw = Number(vectorRaw.floor)
  if (Number.isFinite(floorRaw) && floorRaw >= 0 && floorRaw <= 1) vector.floor = floorRaw
  else if (vectorRaw.floor !== undefined) {
    warnings.push(`infinity.vector.floor 需在 0~1（当前: ${JSON.stringify(vectorRaw.floor)}），已回落 ${defaultVector.floor}`)
  }
  if (Array.isArray(vectorRaw.anchors)) {
    const anchors = []
    for (const item of vectorRaw.anchors) {
      const text = normalizeAnchorText(item)
      if (text && !anchors.includes(text)) anchors.push(text)
    }
    if (anchors.length > 0) vector.anchors = anchors
    else warnings.push('infinity.vector.anchors 为空（或全部非法），已沿用内置锚点')
  }
  config.vector = vector  // v0.3.9：白名单群透传（resolveInfinityConfig 是逐字段重建，必须在末尾显式搬运）
    if (Array.isArray(raw.alwaysReplyGroups)) {
      const list = raw.alwaysReplyGroups.map((v) => String(v ?? '').trim()).filter(Boolean)
      if (list.length > 0) config.alwaysReplyGroups = list
    }

  // v0.3.5：活跃态（active state）——只影响向量判定阈值；活跃阈值必须低于基础阈值。
  const activeResolved = resolveActiveConfig(raw.active, vector.threshold)
  config.active = activeResolved.config
  for (const warning of activeResolved.warnings) warnings.push(warning)

  const p = Number(raw.p)
  if (Number.isFinite(p) && p >= 0 && p <= 1) config.p = p
  else if (raw.p !== undefined) {
    warnings.push(`infinity.p 需在 0~1（当前: ${JSON.stringify(raw.p)}），已回落 ${INFINITY_DEFAULTS.p}`)
    config.p = INFINITY_DEFAULTS.p
  }

  const perGroupPerMinute = toIntInRange(raw.perGroupPerMinute, config.perGroupPerMinute, 0, 60)
  if (raw.perGroupPerMinute !== undefined && perGroupPerMinute !== Math.floor(Number(raw.perGroupPerMinute))) {
    warnings.push(`infinity.perGroupPerMinute 需在 0~60（当前: ${JSON.stringify(raw.perGroupPerMinute)}），已回落 ${INFINITY_DEFAULTS.perGroupPerMinute}`)
  }
  config.perGroupPerMinute = perGroupPerMinute

  const memberCooldownMs = toIntInRange(raw.memberCooldownMs, config.memberCooldownMs, 0, 86_400_000)
  if (raw.memberCooldownMs !== undefined && memberCooldownMs !== Math.floor(Number(raw.memberCooldownMs))) {
    warnings.push(`infinity.memberCooldownMs 需在 0~86400000（当前: ${JSON.stringify(raw.memberCooldownMs)}），已回落 ${INFINITY_DEFAULTS.memberCooldownMs}`)
  }
  config.memberCooldownMs = memberCooldownMs

  const memoryPerGroup = toIntInRange(raw.memoryPerGroup, config.memoryPerGroup, 10, 2000)
  if (raw.memoryPerGroup !== undefined && memoryPerGroup !== Math.floor(Number(raw.memoryPerGroup))) {
    warnings.push(`infinity.memoryPerGroup 需在 10~2000（当前: ${JSON.stringify(raw.memoryPerGroup)}），已回落 ${INFINITY_DEFAULTS.memoryPerGroup}`)
  }
  config.memoryPerGroup = memoryPerGroup

  if (Array.isArray(raw.keywords)) {
    const list = raw.keywords.map((item) => String(item ?? '').trim()).filter(Boolean)
    if (list.length > 0) config.keywords = list
    else warnings.push('infinity.keywords 为空数组，已沿用内置关键词')
  }

  if (isObject(raw.platform) && raw.platform.groupFullMessage === true) {
    config.platform.groupFullMessage = true
  }

  // v1.11.0：模型自决接话（C 混合 B）——过 floor 后不强制回复，模型回哨兵即不发送。
  const decideRaw = isObject(raw.modelDecide) ? raw.modelDecide : {}
  const modelDecide = { ...INFINITY_DEFAULTS.modelDecide }
  if (decideRaw.enabled !== undefined) {
    if (typeof decideRaw.enabled === 'boolean') modelDecide.enabled = decideRaw.enabled
    else warnings.push(`infinity.modelDecide.enabled 需是布尔值（当前: ${JSON.stringify(decideRaw.enabled)}），已按 ${modelDecide.enabled} 处理`)
  }
  if (decideRaw.sentinel !== undefined) {
    const sentinel = normalizeSentinel(decideRaw.sentinel, '')
    if (sentinel) modelDecide.sentinel = sentinel
    else warnings.push(`infinity.modelDecide.sentinel 需是非空字符串（当前: ${JSON.stringify(decideRaw.sentinel)}），已回落 ${INFINITY_DEFAULTS.modelDecide.sentinel}`)
  }
  if (decideRaw.passBias !== undefined) {
    const bias = normalizePassBias(decideRaw.passBias, '')
    if (bias) modelDecide.passBias = bias
    else warnings.push(`infinity.modelDecide.passBias 只能是 ${PASS_BIAS_MODES.join('/')}（当前: ${JSON.stringify(decideRaw.passBias)}），已回落 ${INFINITY_DEFAULTS.modelDecide.passBias}`)
  }
  for (const key of ['forceOnAt', 'forceOnPrivate']) {
    if (decideRaw[key] === undefined) continue
    if (typeof decideRaw[key] === 'boolean') modelDecide[key] = decideRaw[key]
    else warnings.push(`infinity.modelDecide.${key} 需是布尔值（当前: ${JSON.stringify(decideRaw[key])}），已按 ${INFINITY_DEFAULTS.modelDecide[key]} 处理`)
  }
  config.modelDecide = modelDecide

  // v1.11.0：沉默负债惩罚（阈值/上限/衰减系数）。
  if (raw.silenceDebt !== undefined && !isObject(raw.silenceDebt)) {
    warnings.push(`infinity.silenceDebt 需是对象（当前: ${JSON.stringify(raw.silenceDebt)}），已沿用默认（阈值 ${INFINITY_DEFAULTS.silenceDebt.punishThreshold} / 上限 ${INFINITY_DEFAULTS.silenceDebt.maxDebt}）`)
  }
  const debtRaw = isObject(raw.silenceDebt) ? raw.silenceDebt : {}
  const debtPolicy = normalizeDebtPolicy({ ...INFINITY_DEFAULTS.silenceDebt, ...debtRaw })
  // 只把「非法值」报 warning：与默认值不同的合法值不报。
  for (const [key, min, max] of [
    ['punishThreshold', 0.1, 10_000],
    ['maxDebt', 0.1, 100_000],
    ['keywordScore', 0, 1],
    ['replyDecay', 0, 1],
    ['timeDecayFactor', 0, 1],
    ['timeDecayIntervalMs', 1000, 86_400_000],
  ]) {
    if (debtRaw[key] === undefined) continue
    const n = Number(debtRaw[key])
    if (!Number.isFinite(n) || n < min || n > max) {
      warnings.push(`infinity.silenceDebt.${key} 需在 ${min}~${max}（当前: ${JSON.stringify(debtRaw[key])}），已回落 ${INFINITY_DEFAULTS.silenceDebt[key]}`)
    }
  }
  if (debtRaw.enabled !== undefined && typeof debtRaw.enabled !== 'boolean') {
    warnings.push(`infinity.silenceDebt.enabled 需是布尔值（当前: ${JSON.stringify(debtRaw.enabled)}），已按 ${INFINITY_DEFAULTS.silenceDebt.enabled} 处理`)
  }
  if (debtPolicy.punishThreshold > debtPolicy.maxDebt) {
    warnings.push(`infinity.silenceDebt.punishThreshold(${debtPolicy.punishThreshold}) 大于 maxDebt(${debtPolicy.maxDebt})，将永远达不到强制阈值`)
  }
  config.silenceDebt = debtPolicy

  return { config, warnings }
}

/** infinity 是否对当前 route 生效（仅联网 API）。 */
export function infinityActiveFor(config, route) {
  return config?.enabled === true && isCloudRoute(route)
}

/** 上下文轮数：开启 infinity 且联网时无上限（Infinity），否则沿用原轮数。 */
export function infinityContextTurns(baseTurns, { enabled = false, route = '' } = {}) {
  if (enabled === true && isCloudRoute(route)) return Infinity
  const turns = Number(baseTurns)
  return Number.isFinite(turns) && turns > 0 ? turns : 20
}

// ---------------------------------------------------------------------------
// v0.2.8：全量群消息的「是否 @ 了机器人」判定 + 日志去重
// ---------------------------------------------------------------------------

/**
 * 归一化消息的 mentions（QQ 官方文档：GROUP_MESSAGE_CREATE.mentions 是 User[]，
 * 每项含 id / username / bot / member_openid 等；也容忍纯字符串写法）。
 * @returns {Array<{ id: string, isBot: boolean }>}
 */
export function collectMentionEntries(mentions) {
  const list = Array.isArray(mentions) ? mentions : []
  const out = []
  for (const item of list) {
    if (typeof item === 'string') {
      const id = item.trim()
      if (id) out.push({ id, isBot: false })
      continue
    }
    if (!isObject(item)) continue
    const id = String(item.id ?? item.member_openid ?? item.user_openid ?? item.openid ?? '').trim()
    const isBot = item.bot === true || item.is_bot === true || item.isBot === true
    if (id || isBot) out.push({ id, isBot })
  }
  return out
}

/**
 * 这条消息是否 @ 了机器人自己（全量事件里 @ 机器人不一定另发 GROUP_AT_MESSAGE_CREATE）。
 *   1) 已知自身 openid（selfOpenids）且命中 → 命中；
 *   2) 未知自身 openid 时，退一步认 mentions 里 bot=true 的条目（群里普通成员不会被标成 bot）；
 *   3) `<@all>`（@全体）不算 @ 机器人。
 */
export function messageMentionsSelf(data, { selfOpenids = [] } = {}) {
  const mentions = collectMentionEntries(data?.mentions)
  if (mentions.length === 0) return false
  const known = new Set(
    (Array.isArray(selfOpenids) ? selfOpenids : []).map((value) => String(value ?? '').trim()).filter(Boolean),
  )
  for (const item of mentions) {
    if (item.id && known.has(item.id)) return true
  }
  if (known.size > 0) return false
  return mentions.some((item) => item.isBot && item.id !== 'all')
}

/**
 * 日志去重闸门（v0.2.8）：同一 key（群 openid）在 windowMs 内最多放行一次。
 * 时钟可注入，便于假时钟单测。
 */
export function createLogThrottle({ windowMs = 60_000, now = () => Date.now() } = {}) {
  const window = Math.max(0, Math.floor(Number(windowMs) || 0))
  const last = new Map()
  function allow(key) {
    const text = String(key ?? '').trim()
    if (!text) return false
    const nowMs = now()
    const prev = last.get(text)
    if (prev !== undefined && nowMs - prev < window) return false
    last.set(text, nowMs)
    return true
  }
  function reset() {
    last.clear()
  }
  return { allow, reset, windowMs: window, size: () => last.size }
}

// ---------------------------------------------------------------------------
// 群记忆（每群一个环形缓冲）
// ---------------------------------------------------------------------------

export function createGroupMemoryStore({ limit = INFINITY_DEFAULTS.memoryPerGroup, now = () => Date.now() } = {}) {
  const cap = Math.max(1, Math.floor(Number(limit) || INFINITY_DEFAULTS.memoryPerGroup))
  const groups = new Map() // groupOpenid -> entries[]

  function list(groupOpenid) {
    return groups.get(String(groupOpenid ?? '').trim()) || []
  }

  function push(groupOpenid, entry = {}) {
    const key = String(groupOpenid ?? '').trim()
    const text = String(entry.text ?? '').trim()
    if (!key || !text) return false
    const bucket = groups.get(key) || []
    bucket.push({
      openid: String(entry.openid ?? '').trim(),
      nick: String(entry.nick ?? '').trim(),
      text,
      ts: Number.isFinite(Number(entry.ts)) ? Math.floor(Number(entry.ts)) : now(),
    })
    while (bucket.length > cap) bucket.shift()
    groups.set(key, bucket)
    return true
  }

  /**
   * v0.3.3：用持久化文件里的旧群记忆整体替换某群缓冲（懒加载时调用）。
   * 只保留有 text 的条目、按上限截到最近 N 条；返回实际载入条数。
   */
  function replace(groupOpenid, entries = []) {
    const key = String(groupOpenid ?? '').trim()
    if (!key) return 0
    const bucket = []
    for (const item of Array.isArray(entries) ? entries : []) {
      if (!item || typeof item !== 'object') continue
      const text = String(item.text ?? '').trim()
      if (!text) continue
      bucket.push({
        openid: String(item.openid ?? '').trim(),
        nick: String(item.nickname ?? item.nick ?? '').trim(),
        text,
        ts: Number.isFinite(Number(item.ts)) ? Math.floor(Number(item.ts)) : 0,
      })
    }
    const kept = bucket.length > cap ? bucket.slice(-cap) : bucket
    groups.set(key, kept)
    return kept.length
  }

  function size(groupOpenid) {
    return list(groupOpenid).length
  }

  function clear(groupOpenid) {
    const key = String(groupOpenid ?? '').trim()
    const had = groups.get(key)?.length || 0
    groups.delete(key)
    return had
  }

  function total() {
    let sum = 0
    for (const bucket of groups.values()) sum += bucket.length
    return sum
  }

  return { limit: () => cap, push, replace, list, size, clear, total, groups }
}

function shortOpenid(openid) {
  const key = String(openid ?? '').trim()
  return key ? key.slice(0, 8) : '未知'
}

function clockOf(ts) {
  const shifted = new Date(Number(ts) + 8 * 60 * 60 * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`
}

/**
 * 群记忆 → 注入上下文的一小段文本。
 * @returns {string} 空记忆返回 ''
 */
export function buildGroupMemoryBlock(entries = [], { maxChars = 1200, selfOpenid = '' } = {}) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length === 0) return ''
  const lines = ['【本群最近的聊天记录（给你当上下文用，不是每条都要回）】']
  let used = lines[0].length
  const picked = []
  // 从最新往前挑，保证新消息优先；再反转回时间顺序
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i]
    const who = String(item.nick || '').trim() || shortOpenid(item.openid)
    const tag = selfOpenid && String(item.openid) === String(selfOpenid) ? '（本鱼自己）' : ''
    const line = `- ${clockOf(item.ts)} ${who}${tag}：${String(item.text ?? '').replace(/\s+/gu, ' ').slice(0, 120)}`
    if (used + line.length > maxChars) break
    used += line.length
    picked.push(line)
  }
  if (picked.length === 0) return ''
  lines.push(...picked.reverse())
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 自由发言判定（关键词 / 概率 / 频率 / 成员冷却）
// ---------------------------------------------------------------------------

/** 内容是否命中「值得插话」的问句 / 关键词。 */
export function matchesInfinityKeyword(text, keywords = INFINITY_DEFAULTS.keywords) {
  const value = String(text ?? '')
  if (!value.trim()) return false
  for (const word of keywords) {
    if (word && value.includes(word)) return true
  }
  return false
}

/**
 * 自由发言闸门（有状态，但时钟/随机数可注入，便于假时钟单测）。
 *   判定顺序：总开关 → 每群每分钟次数 → 成员冷却 → 触发方式（keyword/vector/hybrid）。
 *   decide()      同步版：只做 keyword/random 语义（旧调用点与老单测兼容；vector 模式返回 vector_required）。
 *   decideAsync() 异步版：vector/hybrid 会 await 注入的 scorer 算相似度，bridge 主链路用这个。
 *   只有返回 speak=true 时调用方才真正发言并 commit()；commit() 才写限速状态。
 * 选项：
 *   - config      配置快照（默认 INFINITY_DEFAULTS）
 *   - getConfig   可选：每次判定时取最新配置（/infinity 前端调参、/reload 热更新时用）
 *   - isEnabled   可选：总开关判定的外部函数（bridge 用它叠加 runtime.infinity 与配置默认）
 *   - getScorer   可选：返回 { score(text) → {ok,score,topAnchor,matched,ms,cached,degraded,error} } 的对象
 *   - onVectorFallback 可选：向量不可用而回退关键词时的回调（bridge 用来记 warn，不含正文）
 *   - getActiveState 可选：(groupOpenid) → { active, threshold, remainingMs }；活跃期内用更低阈值
 *     （v0.3.5）。只改向量阈值，不改限速顺序；活跃态不进入时 threshold 用 scorer/config 的。
 */
export function createFreeSpeakGate({
  config = INFINITY_DEFAULTS,
  getConfig = null,
  isEnabled = null,
  getScorer = null,
  onVectorFallback = null,
  getActiveState = null,
  now = () => Date.now(),
  random = Math.random,
} = {}) {
  const groupSpeaks = new Map() // groupOpenid -> [ts...]
  const memberLast = new Map() // `${group}:${member}` -> ts
  const windowMs = 60_000
  const resolveConfig = () => (typeof getConfig === 'function' ? (getConfig() || INFINITY_DEFAULTS) : config)

  function recentSpeaks(groupOpenid, nowMs) {
    const key = String(groupOpenid ?? '').trim()
    const bucket = (groupSpeaks.get(key) || []).filter((ts) => nowMs - ts < windowMs)
    groupSpeaks.set(key, bucket)
    return bucket
  }

  // 所有触发方式共用的前置闸门（开关 / 每群每分钟 / 成员冷却 / 空文本）。
  function precheck({ groupOpenid = '', memberOpenid = '', text = '' } = {}) {
    const cfg = resolveConfig()
    const mode = cfg.mode || 'keyword'
    const on = typeof isEnabled === 'function' ? isEnabled() === true : cfg.enabled === true
    if (!on) return { blocked: { speak: false, reason: 'disabled', mode } }
    const nowMs = now()
    const groupKey = String(groupOpenid).trim()
    const memberKey = `${groupKey}:${String(memberOpenid).trim()}`
    if (cfg.perGroupPerMinute > 0) {
      const recent = recentSpeaks(groupKey, nowMs)
      if (recent.length >= cfg.perGroupPerMinute) return { blocked: { speak: false, reason: 'group_rate_limit', mode } }
    }
    if (cfg.memberCooldownMs > 0) {
      const last = memberLast.get(memberKey) || 0
      if (last && nowMs - last < cfg.memberCooldownMs) return { blocked: { speak: false, reason: 'member_cooldown', mode } }
    }
    if (!String(text ?? '').trim()) return { blocked: { speak: false, reason: 'empty', mode } }
    const alwaysList = Array.isArray(cfg.alwaysReplyGroups) ? cfg.alwaysReplyGroups : []
    const always = alwaysList.length > 0 && alwaysList.map((v) => String(v).trim()).includes(groupKey)
    return { cfg, mode, always }
  }

  // 关键词 + 随机（keyword 模式，以及向量降级后的回退语义）。
  function keywordDecision(cfg, text, extra = {}) {
    if (matchesInfinityKeyword(text, cfg.keywords)) {
      return { speak: true, reason: 'keyword', roll: null, mode: cfg.mode || 'keyword', ...extra }
    }
    const roll = random()
    if (roll < cfg.p) return { speak: true, reason: 'random', roll, mode: cfg.mode || 'keyword', ...extra }
    return { speak: false, reason: 'not_selected', roll, mode: cfg.mode || 'keyword', ...extra }
  }

  function decide(ctx = {}) {
    const pre = precheck(ctx)
    if (pre.blocked) return pre.blocked
    // 纯 vector 模式需要网络求向量，同步 API 不做判定（主链路走 decideAsync）。
    if (pre.mode === 'vector') return { speak: false, reason: 'vector_required', mode: 'vector' }
    return keywordDecision(pre.cfg, String(ctx.text ?? ''))
  }

  async function decideAsync(ctx = {}) {
    const pre = precheck(ctx)
    if (pre.blocked) return pre.blocked
    const cfg = pre.cfg
    const text = String(ctx.text ?? '')
    if (pre.always === true) {
      return { speak: true, reason: 'always_group', roll: null, mode: pre.mode, score: null, threshold: null, matched: true }
    }
    if (pre.mode === 'keyword') return keywordDecision(cfg, text)
    // hybrid：关键词先命中最省事，不再打 embedding 服务。
    if (pre.mode === 'hybrid' && matchesInfinityKeyword(text, cfg.keywords)) {
      return { speak: true, reason: 'keyword', roll: null, mode: 'hybrid' }
    }
    const scorer = typeof getScorer === 'function' ? getScorer() : null
    if (!scorer || typeof scorer.score !== 'function') {
      if (typeof onVectorFallback === 'function') onVectorFallback({ reason: 'scorer_missing' })
      return keywordDecision(cfg, text, { fallback: true, fallbackReason: 'scorer_missing' })
    }
    const result = await scorer.score(text)
    if (!result || result.ok !== true || result.degraded === true) {
      const fallbackReason = String(result?.error || 'vector_unavailable')
      if (typeof onVectorFallback === 'function') onVectorFallback({ reason: fallbackReason, ms: result?.ms ?? null })
      return keywordDecision(cfg, text, {
        fallback: true,
        fallbackReason,
        score: Number.isFinite(Number(result?.score)) ? Number(result.score) : null,
        ms: result?.ms ?? null,
      })
    }
    const baseThreshold = Number.isFinite(Number(result.threshold))
      ? Number(result.threshold)
      : Number(cfg.vector?.threshold ?? 0.55)
    // v0.3.5：活跃期内改用更低的 active.threshold（只影响此处的匹配线，不影响限速）。
    let activeInfo = null
    if (typeof getActiveState === 'function') {
      try {
        activeInfo = getActiveState(ctx.groupOpenid)
      } catch {
        activeInfo = null
      }
    }
    const useActive = activeInfo?.active === true && Number.isFinite(Number(activeInfo.threshold))
    const threshold = useActive ? Number(activeInfo.threshold) : baseThreshold
    const score = Number(result.score) || 0
    let matched = score >= threshold
    let reason = matched ? 'vector' : 'vector_below_threshold'
    // v0.3.9 修复：向量分数略低于阈值、但消息里**直接点名机器人**（keywords 命中）时也算匹配。
    // 典型场景：@ 不到它、但群里在说「大肥鱼/本鱼/机器人」——0.48~0.55 的灰区被漏掉。
    if (!matched && matchesInfinityKeyword(text, cfg.keywords)) {
      matched = true
      reason = 'vector_keyword_boost'
    }
    return {
      speak: matched,
      reason,
      roll: null,
      mode: pre.mode,
      score,
      threshold,
      baseThreshold,
      active: useActive,
      activeRemainingMs: useActive ? Math.max(0, Number(activeInfo.remainingMs) || 0) : 0,
      topAnchor: String(result.topAnchor ?? ''),
      matched,
      ms: Number(result.ms) || 0,
      cached: result.cached === true,
      fallback: false,
    }
  }

  function commit({ groupOpenid = '', memberOpenid = '' } = {}) {
    const nowMs = now()
    const groupKey = String(groupOpenid).trim()
    const bucket = recentSpeaks(groupKey, nowMs)
    bucket.push(nowMs)
    groupSpeaks.set(groupKey, bucket)
    memberLast.set(`${groupKey}:${String(memberOpenid).trim()}`, nowMs)
    return { groupCount: bucket.length }
  }

  function reset() {
    groupSpeaks.clear()
    memberLast.clear()
  }

  return {
    decide,
    decideAsync,
    commit,
    reset,
    groupCount: (groupOpenid) => recentSpeaks(groupOpenid, now()).length,
  }
}

/**
 * /infinity status 文本。platform.groupFullMessage=false 时如实写「平台不下发非 @ 消息」，
 * 不假装能自由发言。
 */
export function formatInfinityStatus({
  enabled = false,
  route = '',
  config = INFINITY_DEFAULTS,
  turns = null,
  budget = null,
  memory = { total: 0, groups: 0, limit: 0 },
  freeSpeak = { groups: 0, lastMinute: 0 },
  platform = INFINITY_DEFAULTS.platform,
  vectorHealth = null,
  activeState = null,
} = {}) {
  const cloud = isCloudRoute(route)
  const active = enabled === true && cloud
  const mode = INFINITY_MODES.includes(config.mode) ? config.mode : 'keyword'
  const anchors = Array.isArray(config.vector?.anchors) ? config.vector.anchors.length : 0
  const threshold = Number(config.vector?.threshold ?? INFINITY_DEFAULTS.vector.threshold)
  const vectorState = mode === 'keyword'
    ? '未使用'
    : (vectorHealth?.state === 'up' ? 'up' : 'down')
  const lines = []
  lines.push(`infinity=${enabled ? 'on' : 'off'}${active ? '（生效中）' : ''}`)
  if (enabled && !cloud) lines.push('提示：当前 route 不是联网 API（cloud），infinity 不生效（local/kb/raw 一律不启用）')
  lines.push(`route=${route || '-'}（仅 cloud 生效）`)
  lines.push(`上下文轮数=${active && turns === Infinity ? '不限（仅受 token 预算约束）' : (Number.isFinite(Number(turns)) ? `${turns} 轮` : '默认')}${budget ? `｜预算 ${budget} token` : ''}`)
  lines.push(`群记忆=${memory.total || 0} 条（${memory.groups || 0} 个群；每群上限 ${memory.limit || config.memoryPerGroup}）`)
  // v0.2.8：全量消息能力 + 关闭时的忽略策略（一行看全）
  lines.push(`全量消息=${platform?.groupFullMessage === true ? '已开' : '未开'}（关闭时忽略非@消息=${config.ignoreFullMessagesWhenOff === false ? 'off' : 'on'}）`)
  lines.push(`自由发言 p=${config.p}｜每群 ${config.perGroupPerMinute}/分钟｜同成员冷却 ${Math.round((config.memberCooldownMs || 0) / 1000)}s${freeSpeak.lastMinute ? `｜最近 1 分钟 ${freeSpeak.lastMinute} 次` : ''}`)
  // v0.3.4：向量触发与冷却（前端可调值一眼看全；/infinity cooldown|threshold|mode|anchors 可改）。
  lines.push(`mode=${mode}｜threshold=${threshold}｜anchors=${anchors}｜cooldown=${formatInfinityCooldown(config)}｜向量服务=${vectorState}`)
  // v0.3.5：活跃态（本群是否处于活跃期 + 双阈值 + 窗口）。
  lines.push(formatInfinityActive(config.active, activeState, threshold))
  if (mode !== 'keyword' && vectorState !== 'up') {
    lines.push('向量服务不可用 → 自动回退 keyword 模式（关键词+随机），不会因此不说话')
  }
  if (platform?.groupFullMessage === true) {
    lines.push(`平台：已下发全量群消息（${platform.fullEvent}），自由发言对非 @ 消息有效（仅 infinity 开启时；关闭时忽略非 @）`)
  } else {
    lines.push(`平台：不下发非 @ 群消息（当前只收 ${platform?.atEvent || 'GROUP_AT_MESSAGE_CREATE'}）→ 自由发言仅对 @ 消息生效`)
    lines.push('要开全量：开放平台给机器人开启「接收所有消息」（事件 GROUP_MESSAGE_CREATE，intent 仍为 1<<25）')
  }
  return lines.join('\n')
}

// ===========================================================================
// v0.3.4：向量触发（本地 embedding 8090）+ 冷却 / 阈值 / 锚点的前端可调校验
//   - 全部纯函数或可注入 fetch/时钟，test-infinity-vector.mjs 不需要真实 8090；
//   - 相似度 = 与全部锚点的最大余弦；>= threshold 才接话；
//   - 服务不可用/超时 → scorer 返回 degraded，闸门自动退回 keyword 语义（不会因此不说话）；
//   - 日志只记 score/threshold/topAnchor/matched/ms，不记消息原文。
// ===========================================================================

export const INFINITY_COOLDOWN_LIMITS = Object.freeze({
  maxPerGroupPerMinute: 20,
  maxMemberCooldownSec: 3600,
})

export const MAX_INFINITY_ANCHORS = 200
// 8090 挂掉后，30s 内不再重试（避免每条消息都白等 3s 超时）；期间直接走关键词回退。
export const INFINITY_VECTOR_RETRY_MS = 30_000

function parseIntStrict(raw) {
  const text = String(raw ?? '').trim()
  if (!/^-?\d+$/u.test(text)) return null
  const n = Number(text)
  return Number.isSafeInteger(n) ? n : null
}

function round4(value) {
  return Math.round((Number(value) || 0) * 10_000) / 10_000
}

/** 冷却文案（/infinity status 与指令回执共用）。 */
export function formatInfinityCooldown(config = INFINITY_DEFAULTS) {
  const perMinute = Number.isFinite(Number(config.perGroupPerMinute)) ? Math.floor(Number(config.perGroupPerMinute)) : 0
  const seconds = Math.round((Number(config.memberCooldownMs) || 0) / 1000)
  return `每群${perMinute}次每分·每人${seconds}秒`
}

/** 锚点文本归一化：压空白、截 50 字，空串返回 ''。 */
export function normalizeAnchorText(raw) {
  const text = String(raw ?? '').replace(/\s+/gu, ' ').trim()
  if (!text) return ''
  return text.slice(0, 50)
}

/** /infinity anchors add：返回 { ok, anchors, text, index, reason }。 */
export function addInfinityAnchor(list, raw) {
  const anchors = Array.isArray(list) ? list.map(normalizeAnchorText).filter(Boolean) : []
  const text = normalizeAnchorText(raw)
  if (!text) return { ok: false, reason: '锚点不能为空', anchors }
  if (anchors.includes(text)) return { ok: false, reason: `锚点已存在：${text}`, anchors }
  if (anchors.length >= MAX_INFINITY_ANCHORS) {
    return { ok: false, reason: `锚点最多 ${MAX_INFINITY_ANCHORS} 个`, anchors }
  }
  return { ok: true, anchors: [...anchors, text], text, index: anchors.length + 1 }
}

/** /infinity anchors del <序号>（1 基）：返回 { ok, anchors, removed, index, reason }。 */
export function delInfinityAnchor(list, indexRaw) {
  const anchors = Array.isArray(list) ? list.map(normalizeAnchorText).filter(Boolean) : []
  const index = parseIntStrict(indexRaw)
  if (index === null || index < 1 || index > anchors.length) {
    return { ok: false, reason: `序号需在 1~${anchors.length}`, anchors }
  }
  const next = [...anchors]
  const [removed] = next.splice(index - 1, 1)
  return { ok: true, anchors: next, removed, index }
}

/** /infinity cooldown：每分钟次数 0~20、成员冷却秒 0~3600（越界报错且不改）。 */
export function validateInfinityCooldown(perGroupPerMinuteRaw, memberCooldownSecRaw) {
  const perGroup = parseIntStrict(perGroupPerMinuteRaw)
  if (perGroup === null || perGroup < 0 || perGroup > INFINITY_COOLDOWN_LIMITS.maxPerGroupPerMinute) {
    return { ok: false, error: `每群每分钟次数需是 0~${INFINITY_COOLDOWN_LIMITS.maxPerGroupPerMinute} 的整数（收到: ${String(perGroupPerMinuteRaw ?? '').trim() || '空'}）` }
  }
  const seconds = parseIntStrict(memberCooldownSecRaw)
  if (seconds === null || seconds < 0 || seconds > INFINITY_COOLDOWN_LIMITS.maxMemberCooldownSec) {
    return { ok: false, error: `同成员冷却秒数需是 0~${INFINITY_COOLDOWN_LIMITS.maxMemberCooldownSec} 的整数（收到: ${String(memberCooldownSecRaw ?? '').trim() || '空'}）` }
  }
  return { ok: true, perGroupPerMinute: perGroup, memberCooldownSec: seconds, memberCooldownMs: seconds * 1000 }
}

/** /infinity threshold：0.3~0.9（含边界；0.29 / 0.91 报错且不改）。 */
export function validateInfinityThreshold(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return { ok: false, error: '阈值需是 0.3~0.9 的数字' }
  const value = Number(text)
  if (!Number.isFinite(value) || value < 0.3 || value > 0.9) {
    return { ok: false, error: `阈值需在 0.3~0.9（收到: ${text}）` }
  }
  return { ok: true, threshold: round4(value) }
}

/** /infinity mode：vector | keyword | hybrid。 */
export function validateInfinityMode(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  if (!INFINITY_MODES.includes(value)) {
    return { ok: false, error: `模式只能是 ${INFINITY_MODES.join('/')}（收到: ${value || '空'}）` }
  }
  return { ok: true, mode: value }
}

// ===========================================================================
// v0.3.5：活跃态（active state）
//   进入：某条非 @ 群消息「向量判定命中（score >= 当前阈值）且实际回复成功」后，
//         本群 activeUntil = now + windowMs；
//   生效：活跃期内判定阈值改用 active.threshold（默认 0.45），否则用 vector.threshold（默认 0.55）；
//   顺延：活跃期内再次向量命中并回复 → refreshOnHit=true 时窗口重算；
//   边界：只影响向量阈值——限速/成员冷却照旧，infinity off 仍完全忽略非 @ 消息；
//         活跃阈值必须 < 基础阈值（配置与指令都校验）。
// ===========================================================================

export const INFINITY_ACTIVE_LIMITS = Object.freeze({
  minWindowSec: 10,
  maxWindowSec: 3600,
  minThreshold: 0.2,
  maxThreshold: 0.9,
})

/**
 * 活跃态配置归一化（不抛错）：windowMs 10000~3600000；threshold 0.2~0.9 且必须 < 基础阈值。
 * 非法值回落默认 + warning（与 resolveInfinityConfig 其他段同一风格）。
 */
export function resolveActiveConfig(raw, baseThreshold = INFINITY_DEFAULTS.vector.threshold) {
  const source = isObject(raw) ? raw : {}
  const defaults = INFINITY_DEFAULTS.active
  const warnings = []
  const baseRaw = Number(baseThreshold)
  const base = Number.isFinite(baseRaw) && baseRaw > 0 && baseRaw <= 1
    ? baseRaw
    : INFINITY_DEFAULTS.vector.threshold
  const config = { ...defaults }
  if (source.enabled !== undefined) {
    if (typeof source.enabled === 'boolean') config.enabled = source.enabled
    else warnings.push(`infinity.active.enabled 需是布尔值（当前: ${JSON.stringify(source.enabled)}），已按 ${defaults.enabled} 处理`)
  }
  const windowRaw = Number(source.windowMs)
  if (Number.isFinite(windowRaw)
    && windowRaw >= INFINITY_ACTIVE_LIMITS.minWindowSec * 1000
    && windowRaw <= INFINITY_ACTIVE_LIMITS.maxWindowSec * 1000) {
    config.windowMs = Math.floor(windowRaw)
  } else if (source.windowMs !== undefined) {
    warnings.push(`infinity.active.windowMs 需在 ${INFINITY_ACTIVE_LIMITS.minWindowSec * 1000}~${INFINITY_ACTIVE_LIMITS.maxWindowSec * 1000}（10~3600 秒；当前: ${JSON.stringify(source.windowMs)}），已回落 ${defaults.windowMs}`)
  }
  const thresholdRaw = Number(source.threshold)
  if (Number.isFinite(thresholdRaw)
    && thresholdRaw >= INFINITY_ACTIVE_LIMITS.minThreshold
    && thresholdRaw <= INFINITY_ACTIVE_LIMITS.maxThreshold) {
    config.threshold = round4(thresholdRaw)
  } else if (source.threshold !== undefined) {
    warnings.push(`infinity.active.threshold 需在 ${INFINITY_ACTIVE_LIMITS.minThreshold}~${INFINITY_ACTIVE_LIMITS.maxThreshold}（当前: ${JSON.stringify(source.threshold)}），已回落 ${defaults.threshold}`)
  }
  if (config.threshold >= base) {
    const fallback = Math.max(
      INFINITY_ACTIVE_LIMITS.minThreshold,
      Math.min(defaults.threshold, round4(base - 0.01)),
    )
    warnings.push(`infinity.active.threshold=${config.threshold} 必须小于基础阈值 ${base}，已回落 ${fallback}`)
    config.threshold = fallback
  }
  if (source.refreshOnHit !== undefined) {
    if (typeof source.refreshOnHit === 'boolean') config.refreshOnHit = source.refreshOnHit
    else warnings.push(`infinity.active.refreshOnHit 需是布尔值（当前: ${JSON.stringify(source.refreshOnHit)}），已按 ${defaults.refreshOnHit} 处理`)
  }
  return { config, warnings }
}

/** /infinity active <窗口秒数>：10~3600 的整数秒（9/3601 拒绝）。 */
export function validateInfinityActiveWindow(raw) {
  const text = String(raw ?? '').trim()
  const seconds = parseIntStrict(text)
  if (seconds === null
    || seconds < INFINITY_ACTIVE_LIMITS.minWindowSec
    || seconds > INFINITY_ACTIVE_LIMITS.maxWindowSec) {
    return {
      ok: false,
      error: `窗口需是 ${INFINITY_ACTIVE_LIMITS.minWindowSec}~${INFINITY_ACTIVE_LIMITS.maxWindowSec} 的整数秒（收到: ${text || '空'}）`,
    }
  }
  return { ok: true, windowSec: seconds, windowMs: seconds * 1000 }
}

/** /infinity active <窗口> <活跃阈值>：0.2~0.9 且必须小于基础阈值。 */
export function validateInfinityActiveThreshold(raw, baseThreshold = INFINITY_DEFAULTS.vector.threshold) {
  const text = String(raw ?? '').trim()
  if (!text) {
    return { ok: false, error: `活跃阈值需是 ${INFINITY_ACTIVE_LIMITS.minThreshold}~${INFINITY_ACTIVE_LIMITS.maxThreshold} 的数字` }
  }
  const value = Number(text)
  if (!Number.isFinite(value)
    || value < INFINITY_ACTIVE_LIMITS.minThreshold
    || value > INFINITY_ACTIVE_LIMITS.maxThreshold) {
    return { ok: false, error: `活跃阈值需在 ${INFINITY_ACTIVE_LIMITS.minThreshold}~${INFINITY_ACTIVE_LIMITS.maxThreshold}（收到: ${text}）` }
  }
  const baseRaw = Number(baseThreshold)
  const base = Number.isFinite(baseRaw) && baseRaw > 0 ? baseRaw : INFINITY_DEFAULTS.vector.threshold
  if (round4(value) >= base) {
    return { ok: false, error: `活跃阈值必须小于基础阈值 ${round4(base)}（收到: ${text}）` }
  }
  return { ok: true, threshold: round4(value), baseThreshold: round4(base) }
}

/** /infinity status 的活跃态一行：`活跃态=on(剩余Xs)/off｜基础阈值=0.55 活跃阈值=0.45｜窗口=180s`。 */
export function formatInfinityActive(
  active = INFINITY_DEFAULTS.active,
  snapshot = null,
  baseThreshold = INFINITY_DEFAULTS.vector.threshold,
) {
  const cfg = isObject(active) ? active : INFINITY_DEFAULTS.active
  const threshold = Number.isFinite(Number(cfg.threshold)) ? Number(cfg.threshold) : INFINITY_DEFAULTS.active.threshold
  const base = Number.isFinite(Number(baseThreshold)) ? Number(baseThreshold) : INFINITY_DEFAULTS.vector.threshold
  const windowMs = Number.isFinite(Number(cfg.windowMs)) ? Number(cfg.windowMs) : INFINITY_DEFAULTS.active.windowMs
  const enabled = cfg.enabled !== false
  const isActive = enabled && snapshot?.active === true
  const remainingSec = isActive ? Math.max(0, Math.ceil(Number(snapshot?.remainingMs) / 1000)) : 0
  const state = enabled ? (isActive ? `on(剩余${remainingSec}s)` : 'on') : 'off（/infinity active <窗口秒> <活跃阈值> 开启）'
  return `活跃态=${state}｜基础阈值=${base} 活跃阈值=${threshold}｜窗口=${Math.round(windowMs / 1000)}s`
}

/**
 * 按群维护活跃态（activeUntil 只存内存，不落盘）。
 *   snapshot(groupOpenid) → { enabled, active, threshold, remainingMs, windowMs }
 *   enter(groupOpenid)    → 命中并实际回复后调用：进入窗口；已活跃时按 refreshOnHit 决定是否顺延
 * 时钟可注入（假时钟单测）；配置函数每次现取（/infinity active 改完下一条消息生效）。
 */
export function createActiveStateStore({ getConfig = () => INFINITY_DEFAULTS.active, now = () => Date.now() } = {}) {
  const activeUntil = new Map()
  const normalize = () => {
    const raw = typeof getConfig === 'function' ? getConfig() : getConfig
    const source = isObject(raw) ? raw : INFINITY_DEFAULTS.active
    const defaults = INFINITY_DEFAULTS.active
    const windowRaw = Number(source.windowMs)
    const thresholdRaw = Number(source.threshold)
    return {
      enabled: source.enabled !== false,
      windowMs: Number.isFinite(windowRaw)
        && windowRaw >= INFINITY_ACTIVE_LIMITS.minWindowSec * 1000
        && windowRaw <= INFINITY_ACTIVE_LIMITS.maxWindowSec * 1000
        ? Math.floor(windowRaw)
        : defaults.windowMs,
      threshold: Number.isFinite(thresholdRaw)
        && thresholdRaw >= INFINITY_ACTIVE_LIMITS.minThreshold
        && thresholdRaw <= INFINITY_ACTIVE_LIMITS.maxThreshold
        ? round4(thresholdRaw)
        : defaults.threshold,
      refreshOnHit: source.refreshOnHit !== false,
    }
  }

  function snapshot(groupOpenid) {
    const cfg = normalize()
    const key = String(groupOpenid ?? '').trim()
    const nowMs = now()
    const base = {
      enabled: cfg.enabled,
      active: false,
      threshold: cfg.threshold,
      remainingMs: 0,
      windowMs: cfg.windowMs,
      refreshOnHit: cfg.refreshOnHit,
    }
    if (!cfg.enabled || !key) return base
    const until = activeUntil.get(key) || 0
    if (until > nowMs) return { ...base, active: true, remainingMs: until - nowMs }
    if (until) activeUntil.delete(key)
    return base
  }

  function enter(groupOpenid) {
    const cfg = normalize()
    const key = String(groupOpenid ?? '').trim()
    const nowMs = now()
    if (!cfg.enabled) {
      return { active: false, entered: false, refreshed: false, reason: 'disabled', threshold: cfg.threshold, remainingMs: 0, windowMs: cfg.windowMs }
    }
    if (!key) {
      return { active: false, entered: false, refreshed: false, reason: 'no_group', threshold: cfg.threshold, remainingMs: 0, windowMs: cfg.windowMs }
    }
    const prev = activeUntil.get(key) || 0
    const wasActive = prev > nowMs
    // 已活跃且 refreshOnHit=false：不顺延，保留原窗口结束时间。
    if (wasActive && cfg.refreshOnHit !== true) {
      return { active: true, entered: false, refreshed: false, reason: 'active_kept', threshold: cfg.threshold, activeUntil: prev, remainingMs: prev - nowMs, windowMs: cfg.windowMs }
    }
    const until = nowMs + cfg.windowMs
    activeUntil.set(key, until)
    return {
      active: true,
      entered: !wasActive,
      refreshed: wasActive,
      reason: wasActive ? 'refreshed' : 'entered',
      threshold: cfg.threshold,
      activeUntil: until,
      remainingMs: cfg.windowMs,
      windowMs: cfg.windowMs,
    }
  }

  function clear(groupOpenid) {
    const key = String(groupOpenid ?? '').trim()
    return key ? activeUntil.delete(key) : false
  }

  function reset() {
    activeUntil.clear()
  }

  return {
    snapshot,
    enter,
    clear,
    reset,
    size: () => activeUntil.size,
    entries: () => [...activeUntil.entries()],
  }
}

/**
 * runtime.json 的 infinityTuning 覆盖到配置上（runtime 优先；前端可调项）。
 * v0.3.5：新增 active 段（enabled/windowMs/threshold/refreshOnHit）。
 * 纯函数，不写盘；非法值忽略（保持 config 值）。
 */
export function applyInfinityRuntimeConfig(config = INFINITY_DEFAULTS, tuning = null) {
  const next = cloneInfinityConfig(config)
  if (!isObject(tuning)) return next
  const mode = validateInfinityMode(tuning.mode)
  if (mode.ok) next.mode = mode.mode
  const threshold = validateInfinityThreshold(tuning.threshold)
  if (threshold.ok) next.vector.threshold = threshold.threshold
  const perGroup = parseIntStrict(tuning.perGroupPerMinute)
  if (perGroup !== null && perGroup >= 0 && perGroup <= INFINITY_COOLDOWN_LIMITS.maxPerGroupPerMinute) {
    next.perGroupPerMinute = perGroup
  }
  const cooldownMs = parseIntStrict(tuning.memberCooldownMs)
  if (cooldownMs !== null && cooldownMs >= 0 && cooldownMs <= INFINITY_COOLDOWN_LIMITS.maxMemberCooldownSec * 1000) {
    next.memberCooldownMs = cooldownMs
  }
  // v0.3.5：活跃态前端调参（defaultRuntimeState 会把非法/缺省字段存成 null → 这里自然忽略）。
  if (isObject(tuning.active)) {
    const rawActive = tuning.active
    if (typeof rawActive.enabled === 'boolean') next.active.enabled = rawActive.enabled
    const activeWindow = parseIntStrict(rawActive.windowMs)
    if (activeWindow !== null
      && activeWindow >= INFINITY_ACTIVE_LIMITS.minWindowSec * 1000
      && activeWindow <= INFINITY_ACTIVE_LIMITS.maxWindowSec * 1000) {
      next.active.windowMs = activeWindow
    }
    const activeThreshold = Number(rawActive.threshold)
    if (Number.isFinite(activeThreshold)
      && activeThreshold >= INFINITY_ACTIVE_LIMITS.minThreshold
      && activeThreshold <= INFINITY_ACTIVE_LIMITS.maxThreshold
      && round4(activeThreshold) < next.vector.threshold) {
      next.active.threshold = round4(activeThreshold)
    }
    if (typeof rawActive.refreshOnHit === 'boolean') next.active.refreshOnHit = rawActive.refreshOnHit
  }
  // 安全兜底：基础阈值被调低到活跃阈值以下时，活跃阈值跟着压低（保证「活跃态只会更宽松」）。
  if (next.active.threshold >= next.vector.threshold) {
    next.active.threshold = Math.max(
      INFINITY_ACTIVE_LIMITS.minThreshold,
      Math.min(INFINITY_DEFAULTS.active.threshold, round4(next.vector.threshold - 0.01)),
    )
  }
  return next
}

/** 用 state\infinity-anchors.json 里的锚点覆盖配置锚点（文件存在且非空才覆盖）。 */
export function withInfinityAnchors(config = INFINITY_DEFAULTS, anchors = null) {
  const next = cloneInfinityConfig(config)
  if (!Array.isArray(anchors)) return next
  const list = anchors.map(normalizeAnchorText).filter(Boolean)
  if (list.length === 0) return next
  next.vector.anchors = list.slice(0, MAX_INFINITY_ANCHORS)
  return next
}

// ---------------------------------------------------------------------------
// 向量服务客户端（本地 bge / POST /v1/embeddings）
// ---------------------------------------------------------------------------

/** 余弦相似度（长度不一致/空向量返回 0，绝不抛错）。 */
export function cosineSimilarity(left, right) {
  const a = Array.isArray(left) ? left : []
  const b = Array.isArray(right) ? right : []
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i])
    const y = Number(b[i])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (normA <= 0 || normB <= 0) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

/** 简易 LRU（Map 插入序 + 命中移到末尾），用于消息向量缓存。 */
export function createLruCache(size = INFINITY_DEFAULTS.vector.cacheSize) {
  const cap = Math.max(1, Math.floor(Number(size) || INFINITY_DEFAULTS.vector.cacheSize))
  const map = new Map()
  return {
    get(key) {
      if (!map.has(key)) return undefined
      const value = map.get(key)
      map.delete(key)
      map.set(key, value)
      return value
    },
    set(key, value) {
      if (map.has(key)) map.delete(key)
      map.set(key, value)
      while (map.size > cap) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        map.delete(oldest)
      }
      return true
    },
    has: (key) => map.has(key),
    size: () => map.size,
    limit: () => cap,
    clear: () => map.clear(),
  }
}

function normalizeVectorConfig(raw) {
  const source = isObject(raw) ? raw : {}
  const defaults = INFINITY_DEFAULTS.vector
  const threshold = Number(source.threshold)
  const timeoutMs = Number(source.timeoutMs)
  const cacheSize = Number(source.cacheSize)
  const anchors = (Array.isArray(source.anchors) ? source.anchors : defaults.anchors)
    .map(normalizeAnchorText)
    .filter(Boolean)
  return {
    baseURL: typeof source.baseURL === 'string' && source.baseURL.trim()
      ? source.baseURL.trim().replace(/\/+$/u, '')
      : defaults.baseURL,
    model: typeof source.model === 'string' && source.model.trim() ? source.model.trim() : defaults.model,
    threshold: Number.isFinite(threshold) && threshold >= 0.3 && threshold <= 0.9 ? threshold : defaults.threshold,
    anchors: anchors.slice(0, MAX_INFINITY_ANCHORS),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs >= 200 && timeoutMs <= 30_000
      ? Math.floor(timeoutMs)
      : defaults.timeoutMs,
    cacheSize: Number.isFinite(cacheSize) && cacheSize >= 16 && cacheSize <= 4096
      ? Math.floor(cacheSize)
      : defaults.cacheSize,
  }
}

function parseEmbeddingResponse(json, expectCount) {
  const data = Array.isArray(json?.data) ? json.data : null
  if (!data || data.length !== expectCount) return null
  const vectors = []
  for (const item of data) {
    const embedding = Array.isArray(item?.embedding) ? item.embedding.map(Number) : null
    if (!embedding || embedding.length === 0 || !embedding.every((value) => Number.isFinite(value))) return null
    vectors.push(embedding)
  }
  const dim = vectors[0].length
  if (!vectors.every((vector) => vector.length === dim)) return null
  return vectors
}

/**
 * 向量打分器。
 *   - 启动 warmup() 批量 embed 锚点并常驻；
 *   - score(text)：消息向量走 LRU（默认 512），返回与锚点的最大余弦；
 *   - 8090 不可用/超时/返回异常 → { ok:false, degraded:true }，由闸门回退 keyword；
 *   - 失败后 30s 内不再打网络（nextRetryAt），期间直接降级，保证群里不被拖慢。
 */
export function createVectorScorer({
  config = INFINITY_DEFAULTS.vector,
  fetchImpl = null,
  now = () => Date.now(),
} = {}) {
  let current = normalizeVectorConfig(config)
  let anchorVectors = []
  let state = 'idle'
  let lastError = ''
  let lastOkAt = 0
  let nextRetryAt = 0
  let warming = null
  let cache = createLruCache(current.cacheSize)

  function setConfig(next) {
    const normalized = normalizeVectorConfig(next)
    const anchorsChanged = normalized.anchors.join('\u0000') !== current.anchors.join('\u0000')
    if (normalized.cacheSize !== current.cacheSize) cache = createLruCache(normalized.cacheSize)
    if (anchorsChanged || normalized.baseURL !== current.baseURL || normalized.model !== current.model) {
      anchorVectors = []
      cache.clear()
      state = 'idle'
      nextRetryAt = 0
      lastError = ''
    }
    current = normalized
    return current
  }

  async function embed(texts) {
    const doFetch = fetchImpl || globalThis.fetch
    if (typeof doFetch !== 'function') throw new Error('fetch_unavailable')
    const list = Array.isArray(texts) ? texts.map((item) => String(item ?? '')) : []
    if (list.length === 0) throw new Error('empty_input')
    const controller = new AbortController()
    // 注意：定时器必须保持 ref（不能 unref）——否则只有它挂着的进程会直接退出，
    // 超时/中止逻辑在测试与单进程调用里都不会触发。
    const timer = setTimeout(() => controller.abort(), current.timeoutMs)
    try {
      const response = await doFetch(`${current.baseURL}/v1/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: current.model, input: list }),
        signal: controller.signal,
      })
      if (!response || response.ok === false) throw new Error(`http_${response?.status ?? 'unknown'}`)
      const json = typeof response.json === 'function' ? await response.json() : response
      const vectors = parseEmbeddingResponse(json, list.length)
      if (!vectors) throw new Error('bad_response')
      return vectors
    } finally {
      clearTimeout(timer)
    }
  }

  async function warmup() {
    if (current.anchors.length === 0) {
      state = 'down'
      lastError = 'no_anchors'
      return { ok: false, error: 'no_anchors', count: 0, ms: 0 }
    }
    if (warming) return warming
    const started = now()
    state = 'warming'
    warming = (async () => {
      try {
        const vectors = await embed(current.anchors)
        anchorVectors = current.anchors.map((text, index) => ({ text, vector: vectors[index] }))
        state = 'up'
        lastError = ''
        lastOkAt = now()
        nextRetryAt = 0
        return { ok: true, count: anchorVectors.length, ms: now() - started }
      } catch (error) {
        anchorVectors = []
        state = 'down'
        lastError = String(error?.message || error || 'vector_error').slice(0, 120)
        nextRetryAt = now() + INFINITY_VECTOR_RETRY_MS
        return { ok: false, error: lastError, count: 0, ms: now() - started }
      } finally {
        warming = null
      }
    })()
    return warming
  }

  function degraded(error, startedMs) {
    const ms = Math.max(0, now() - startedMs)
    return {
      ok: false,
      degraded: true,
      error: String(error || 'vector_unavailable').slice(0, 120),
      score: 0,
      threshold: current.threshold,
      topAnchor: '',
      matched: false,
      ms,
      cached: false,
    }
  }

  async function score(text) {
    const value = String(text ?? '').trim()
    const started = now()
    if (!value) return degraded('empty', started)
    if (anchorVectors.length === 0) {
      if (now() < nextRetryAt) return degraded(lastError || 'vector_unavailable', started)
      const warmed = await warmup()
      if (!warmed.ok) return degraded(warmed.error || 'warmup_failed', started)
    }
    let vector = cache.get(value)
    const cached = Boolean(vector)
    if (!vector) {
      try {
        const vectors = await embed([value])
        vector = vectors[0]
        cache.set(value, vector)
      } catch (error) {
        state = 'down'
        lastError = String(error?.message || error || 'vector_error').slice(0, 120)
        nextRetryAt = now() + INFINITY_VECTOR_RETRY_MS
        return degraded(lastError, started)
      }
    }
    let best = -1
    let topAnchor = ''
    for (const item of anchorVectors) {
      const similarity = cosineSimilarity(vector, item.vector)
      if (similarity > best) {
        best = similarity
        topAnchor = item.text
      }
    }
    const similarity = best < 0 ? 0 : Math.min(1, best)
    state = 'up'
    lastOkAt = now()
    nextRetryAt = 0
    return {
      ok: true,
      degraded: false,
      score: round4(similarity),
      threshold: current.threshold,
      topAnchor,
      matched: similarity >= current.threshold,
      ms: Math.max(0, now() - started),
      cached,
    }
  }

  function health() {
    return {
      state: anchorVectors.length > 0 ? 'up' : state,
      anchors: anchorVectors.length,
      cached: cache.size(),
      lastError,
      lastOkAt,
      threshold: current.threshold,
      baseURL: current.baseURL,
      model: current.model,
    }
  }

  function reset() {
    anchorVectors = []
    cache.clear()
    state = 'idle'
    lastError = ''
    nextRetryAt = 0
    warming = null
  }

  return {
    embed, // t61：向量通道复用出口（表情包向量库打同一 /v1/embeddings 端点；纯附加，不改既有行为）
    warmup,
    score,
    setConfig,
    health,
    reset,
    cache,
    config: () => ({ ...current, anchors: [...current.anchors] }),
  }
}
