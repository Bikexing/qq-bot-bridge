// ---------------------------------------------------------------------------
// v1.11.0：模型自决接话（C 混合 B）——纯算法层
//   1) 向量 floor 先筛：similarity < floor 的消息不生成（keyword 命中照旧放行）
//   2) 生成前把「接话判定」指令追加进本次请求的提示词末尾（不写人设文件）
//   3) 模型回 [[PASS]] → 不发送
// 本文件只做纯函数：不读写文件、不联网、不碰日志，便于 test\reply-decision.mjs 直接断言。
// 依赖注入点：floor / sentinel / 各开关全部由调用方传入（缺省见 REPLY_DECISION_DEFAULTS）。
// ---------------------------------------------------------------------------

/** 模型自决接话的缺省值（与 INFINITY_DEFAULTS.modelDecide 保持同一口径）。 */
export const REPLY_DECISION_DEFAULTS = Object.freeze({
  enabled: true,
  sentinel: '[[PASS]]',
  // t16 情绪降权：prefer-silence → balanced——「倾向不接话」不再作为默认取向，
  // 拿不准时接与不接都可以（情绪/沉默只能影响取向文案，不能单独否决回复）。
  passBias: 'balanced',
  // t16 被 @ 必回：true = @ 命中时不注入 [[PASS]] 判定（回复概率 100%，近必然）。
  forceOnAt: true,
  forceOnPrivate: false,
})

/** t16 语义未命中低概率接话：floor 以下 90% 跳过、10% 照常接话（5%~15% 区间内取值）。 */
export const REPLY_MISS_CHANCE = 0.10

/** 读未命中接话概率（QQBOT_REPLY_MISS_CHANCE）：空/非法回落 REPLY_MISS_CHANCE，clamp 到 [0,1]。 */
export function resolveMissChance(env = process.env) {
  const text = env?.QQBOT_REPLY_MISS_CHANCE
  if (text === undefined || text === null || String(text).trim() === '') return REPLY_MISS_CHANCE
  const raw = Number(String(text).trim())
  if (!Number.isFinite(raw)) return REPLY_MISS_CHANCE
  return Math.min(1, Math.max(0, raw))
}

/**
 * 未命中低概率抽签（rand 可注入 → 测试确定性可测）。
 * @returns {{ hit: boolean, roll: number, p: number }} hit = roll < p 才接话。
 */
export function rollMissChance({ chance = REPLY_MISS_CHANCE, rand = Math.random } = {}) {
  const p = Math.min(1, Math.max(0, Number(chance)))
  const roll = Number(rand())
  return { hit: roll < p, roll, p }
}

/** passBias 白名单（--check-config 与 resolveInfinityConfig 共用）。 */
export const PASS_BIAS_MODES = Object.freeze(['prefer-silence', 'balanced', 'prefer-reply'])

/** 向量 floor 缺省值（与 INFINITY_DEFAULTS.vector.floor 同一口径）。 */
export const REPLY_VECTOR_FLOOR = 0.45

/** 各 passBias 对应的取向说明（拼进判定指令；不含方括号哨兵本身）。 */
const PASS_BIAS_LINES = Object.freeze({
  'prefer-silence': '取向：默认倾向不接话。只有这条消息明确在叫本鱼、在问本鱼，或话题与本鱼明显相关时，才正常回复。',
  balanced: '取向：拿不准时按“这句话是不是在跟我说话”来判断，接与不接都可以。',
  'prefer-reply': '取向：默认倾向接话，只有明显与本鱼无关时才输出哨兵。',
})

/** 规整哨兵字符串（非空字符串才认，否则回落 [[PASS]]）。 */
export function normalizeSentinel(value, fallback = REPLY_DECISION_DEFAULTS.sentinel) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text || fallback
}

/** 规整 passBias（非法回落 prefer-silence）。 */
export function normalizePassBias(value, fallback = REPLY_DECISION_DEFAULTS.passBias) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return PASS_BIAS_MODES.includes(text) ? text : fallback
}

/**
 * 生成「接话判定」指令文本。只在本次请求的提示词末尾追加，不写进人设文件。
 * 硬约束：只输出 [[PASS]] 四个字符加方括号、不要输出任何其它内容。
 */
export function buildPassInstruction({ sentinel = REPLY_DECISION_DEFAULTS.sentinel, passBias = REPLY_DECISION_DEFAULTS.passBias } = {}) {
  const mark = normalizeSentinel(sentinel)
  const bias = normalizePassBias(passBias)
  const biasLine = PASS_BIAS_LINES[bias] || PASS_BIAS_LINES[REPLY_DECISION_DEFAULTS.passBias]
  return `【接话判定】${biasLine}\n如果你判断这条消息不需要你接话，只输出 ${mark} 四个字符加方括号、不要输出任何其它内容；否则正常回复。`
}

// 包裹在哨兵外面的标点（【「『（(“《 等）；方括号本身不剥，否则会吃掉哨兵。
const LEADING_WRAPPER = /^[\s\u3000]*[【「『（(“"'《〈<\u3010]+/u

/**
 * 回复文本是否是「不接话」哨兵。
 * 规则（按需求）：trim 后等于或以哨兵开头；大小写不敏感；允许首尾空白与包裹标点。
 *   '[[PASS]]' / '[[pass]]' / '  [[PASS]]  ' / '[[PASS]]。' / '【[[PASS]]】' → true
 *   '你好[[PASS]]' / 'PASS' / '' → false
 */
export function isPassReply(text, sentinel = REPLY_DECISION_DEFAULTS.sentinel) {
  const value = String(text ?? '').trim()
  if (!value) return false
  const target = normalizeSentinel(sentinel).toLowerCase()
  const stripped = value.replace(LEADING_WRAPPER, '').toLowerCase()
  return stripped.startsWith(target) || value.toLowerCase().startsWith(target)
}

/**
 * 向量 floor 判定（纯函数）：score < floor 且不是关键词命中 → 不生成。
 * score 缺失（keyword 路径 / 向量降级）时一律放行，交给下一步。
 * @returns {{ eligible: boolean, gate: 'below-floor'|'keyword'|'vector', reason: string }}
 */
export function decideFloorGate({ score = null, floor = REPLY_VECTOR_FLOOR, keywordMatched = false } = {}) {
  const limit = Number(floor)
  const raw = score === null || score === undefined ? null : Number(score)
  if (keywordMatched) return { eligible: true, gate: 'keyword', reason: 'keyword' }
  if (raw === null || !Number.isFinite(raw)) return { eligible: true, gate: 'vector', reason: 'no_score' }
  if (Number.isFinite(limit) && raw < limit) {
    return { eligible: false, gate: 'below-floor', reason: `score ${raw} < floor ${limit}` }
  }
  return { eligible: true, gate: 'vector', reason: 'above_floor' }
}

/**
 * 本次请求要不要注入哨兵判定指令。
 *   mustReply=true（沉默负债触发）→ 不注入（模型没有 pass 选项）
 *   forceReply=true（t16 未命中低概率接话命中）→ 不注入（抽签已定要接，模型没有 pass 选项）
 *   enabled=false → 不注入（退回「过 floor 即回复」的旧行为）
 *   forceOnAt/forceOnPrivate 命中 → 不注入
 */
export function decideInstruction({ enabled = true, mustReply = false, forceReply = false, isAt = false, isPrivate = false, forceOnAt = false, forceOnPrivate = false } = {}) {
  if (enabled !== true) return { inject: false, reason: 'model_decide_off' }
  if (mustReply === true) return { inject: false, reason: 'must_reply' }
  if (forceReply === true) return { inject: false, reason: 'miss_chance' }
  if (isAt === true && forceOnAt === true) return { inject: false, reason: 'force_on_at' }
  if (isPrivate === true && forceOnPrivate === true) return { inject: false, reason: 'force_on_private' }
  return { inject: true, reason: 'model_decide' }
}

/**
 * 最终决策：'send' | 'pass' | 'must-send'。
 *   mustReply 时模型没有 pass 选项，一律 must-send（即便文本里出现哨兵也不吞）。
 */
export function decideReplyOutcome({ enabled = true, mustReply = false, passReply = false } = {}) {
  if (enabled !== true) return 'send'
  if (mustReply === true) return 'must-send'
  if (passReply === true) return 'pass'
  return 'send'
}

/**
 * 把判定指令追加到 messages 最后一条 user 消息的末尾（提示词末尾）。
 * content 可能是字符串，也可能是 [{type:'text'},{type:'image_url'}] 数组；不就地改入参。
 */
export function appendPassInstruction(messages, instruction = '') {
  const text = String(instruction ?? '').trim()
  if (!text) return messages
  if (!Array.isArray(messages) || messages.length === 0) return messages
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user') return messages
  if (typeof last.content === 'string') {
    return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${text}` }]
  }
  if (Array.isArray(last.content)) {
    const parts = last.content.map((part) => ({ ...part }))
    const textPart = parts.find((part) => part?.type === 'text' && typeof part.text === 'string')
    if (textPart) textPart.text = `${textPart.text}\n\n${text}`
    else parts.push({ type: 'text', text })
    return [...messages.slice(0, -1), { ...last, content: parts }]
  }
  return messages
}

/** 日志用：openid/群号只留前 n 位（不落全量标识）。 */
export function hashPrefix(value, length = 8) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  const n = Math.max(1, Math.min(24, Math.floor(Number(length) || 8)))
  return text.slice(0, n)
}
