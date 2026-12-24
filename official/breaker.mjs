#!/usr/bin/env node
// breaker.mjs — 断片（t68）：provider 回复风控拦截 → 二次模型调用亲自生成“断片”回复（非预设）。
//
// 分层（t63 摸底口径）：本地**不做内容判定**——只捕获上游信号（HTTP 状态 + 上游错误文案特征）；
// 回复文本必须由模型二次生成（提示词=人设+要义），生成失败才允许兜底短句（兜底必 log）；
// 防风暴：同一会话一次拦截只触发一次断片（进程内 TTL 闸，超窗自动放行下一次）。

export const BREAKER_COOLDOWN_MS = 10 * 60 * 1000
export const BREAKER_GENERATE_TIMEOUT_MS = 15_000
/** 仅生成失败时的兜底（会 log breaker_fallback；正常路径永不使用）。 */
export const BREAKER_FALLBACK = '……本鱼刚断片了，你刚发的啥？下次别乱丢。'

const FILTER_STATUS = new Set([400, 403, 422])
const FILTER_FEATURE = /敏感|违规|审核|安全|risk|sensitive|content[_\- ]?policy|violat|inappropriate|prohibited|content[_\- ]?filter|moderation/iu

/**
 * provider 风控信号识别：只看 HTTP 状态与上游错误文案（本地不读消息内容、不审内容）。
 * @param {number} status HTTP 状态码
 * @param {string} detail 上游错误文案（data.error.message 等）
 */
export function isProviderFilterSignal(status, detail = '') {
  if (!FILTER_STATUS.has(Number(status))) return false
  return FILTER_FEATURE.test(String(detail ?? ''))
}

/**
 * 断片提示词：人设（system）+ 事件要义（user）。这是“让模型自己写”的指令，不是成品回复。
 */
export function buildBreakerPrompt(personaText = '') {
  const persona = String(personaText ?? '').trim()
  const event = [
    '【断片事件】刚才那条消息被服务商的内容风控拦截了（你看不到原文也正常，别复述任何敏感内容）。',
    '现在请用你自己的口吻，亲自回一句“断片”感言，要义：',
    '1) 你刚发了个啥（把本鱼/我干断片了）；2) 抱怨一下这次断片；3) 提醒下次别乱发。',
    '要求：用你的人设语气，≤60字，只输出这一句话，不要任何解释或标记。',
  ].join('\n')
  return persona
    ? [{ role: 'system', content: persona }, { role: 'user', content: event }]
    : [{ role: 'user', content: event }]
}

const breakerGate = new Map() // sessionKey → lastAt

/** 防风暴闸：同会话 TTL 内只放行一次（放行即记账，生成失败也算“那一次”）。 */
export function breakerShouldFire(key, now = Date.now(), ttl = BREAKER_COOLDOWN_MS) {
  const k = String(key)
  const last = breakerGate.get(k)
  if (Number.isFinite(last) && Number(now) - last < ttl) return false
  breakerGate.set(k, Number(now))
  return true
}

export function resetBreakerGate() {
  breakerGate.clear()
}

/**
 * 断片执行：闸 → 二次生成（15s 超时）→ 发送；生成失败 → log + 兜底短句。
 * generate/send/log 全注入（bridge=callModel/sendC2C；测试=mock）。
 */
export async function runBreakerReply({
  sessionKey = 'default',
  personaText = '',
  generate,
  send,
  now = Date.now(),
  ttl = BREAKER_COOLDOWN_MS,
  timeoutMs = BREAKER_GENERATE_TIMEOUT_MS,
  fallback = BREAKER_FALLBACK,
  log,
} = {}) {
  if (!breakerShouldFire(sessionKey, now, ttl)) {
    if (typeof log === 'function') log('warn', 'breaker_suppressed', { sessionKey, cooldownMs: ttl })
    return { sent: false, reason: 'cooldown' }
  }
  try {
    if (typeof generate !== 'function') throw new Error('generate_unavailable')
    const prompt = buildBreakerPrompt(personaText)
    const text = await Promise.race([
      Promise.resolve().then(() => generate(prompt)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('breaker_generate_timeout')), timeoutMs)),
    ])
    const clean = String(text ?? '').trim()
    if (!clean) throw new Error('breaker_empty_reply')
    await send(clean)
    return { sent: true, source: 'model', text: clean }
  } catch (error) {
    // 兜底：仅生成/发送链失败时启用（必 log，报告须说明）
    if (typeof log === 'function') log('warn', 'breaker_fallback', { sessionKey, error: String(error?.message ?? error).slice(0, 120) })
    try {
      await send(fallback)
      return { sent: true, source: 'fallback', text: fallback }
    } catch (sendError) {
      if (typeof log === 'function') log('error', 'breaker_send_failed', { sessionKey, error: String(sendError?.message ?? sendError).slice(0, 120) })
      return { sent: false, reason: 'send_failed' }
    }
  }
}
