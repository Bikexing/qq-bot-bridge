#!/usr/bin/env node
// typing.mjs — t52：按字数模拟打字间隔（纯函数 + 配置解析；发送路径接线见任务报告）。
//
// delay = clamp(chars * msPerChar * (1 ± jitter), minMs, maxMs)
// 语音/图片不等待；分句时每个 part 各自计算。

export const TYPING_DEFAULTS = Object.freeze({
  enabled: true,
  msPerChar: 220,
  minMs: 1200,
  maxMs: 10000,
  jitter: 0.2,
})

/** 从 source.chatstyle.typingDelay（或 source.replySplit.typingDelay）解析；非法值回落默认。 */
export function resolveTypingConfig(source = null) {
  const raw = (source?.chatstyle?.typingDelay && typeof source.chatstyle.typingDelay === 'object')
    ? source.chatstyle.typingDelay
    : (source?.replySplit?.typingDelay && typeof source.replySplit.typingDelay === 'object' ? source.replySplit.typingDelay : {})
  const num = (v, d, min, max) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return d
    return Math.min(max, Math.max(min, n))
  }
  return {
    enabled: raw.enabled !== false,
    msPerChar: num(raw.msPerChar, TYPING_DEFAULTS.msPerChar, 0, 500),
    minMs: Math.floor(num(raw.minMs, TYPING_DEFAULTS.minMs, 0, 60000)),
    maxMs: Math.floor(num(raw.maxMs, TYPING_DEFAULTS.maxMs, 0, 60000)),
    jitter: num(raw.jitter, TYPING_DEFAULTS.jitter, 0, 0.9),
  }
}

/**
 * 计算单个 part 的打字延迟（毫秒）。
 * @param {string} text 该 part 正文
 * @param {object} cfg resolveTypingConfig 的结果
 * @param {() => number} rng 注入随机源（默认 Math.random），便于测试
 */
export function typingDelayForPart(text = '', cfg = TYPING_DEFAULTS, rng = Math.random) {
  const c = cfg || TYPING_DEFAULTS
  if (c.enabled === false) return 0
  const chars = String(text ?? '').length
  if (!chars) return 0
  const base = chars * Number(c.msPerChar || 0)
  const j = Math.max(0, Math.min(0.9, Number(c.jitter) || 0))
  // jitter：在 [1-j, 1+j] 之间均匀抖动
  const factor = j > 0 ? 1 - j + rng() * 2 * j : 1
  const raw = base * factor
  const min = Number(c.minMs) || 0
  const max = Number(c.maxMs) || 0
  const clamped = Math.min(Math.max(min, Number.isFinite(max) && max > 0 ? max : Infinity), Math.max(min, raw))
  return Math.round(clamped)
}

/** 给一组分句计算延迟数组（每 part 各自算；空数组 → []）。 */
export function typingDelaysForParts(parts = [], cfg = TYPING_DEFAULTS, rng = Math.random) {
  return (Array.isArray(parts) ? parts : []).map((t) => typingDelayForPart(t, cfg, rng))
}

export const TYPING_DELAY_LOG_EVENT = 'typing_delay'
