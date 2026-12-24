#!/usr/bin/env node
// proactive.mjs — NHPP（非齐次泊松）主动发言采样 · 纯函数，rand 注入可确定性测试。
//
// 设计：
//   - 强度 λ(t)（每分钟）由两个参量决定：群内人员数量 + 群友活跃度（近 activityWindowMs 消息速率），
//     λ = clamp(base + memberCoef×成员数 + activityCoef×活跃度, min, max)——人越多/越活跃，发言越密；
//   - 下一事件时刻用 NHPP 逆变换采样：Δt(min) = -ln(1-U)/λ（U=rand() 注入）——随机间隔，非固定周期；
//   - 采样点落在服务窗口外 → 顺延到下一个窗口开启点（窗口判定复用 availability.mjs 的跨午夜窗口语义）；
//   - 本模块不碰网络/定时器/日志；bridge 侧负责枚举群、过 availability/配额/限流门禁后走正常生成链。

import { DEFAULT_WINDOW, parseWindowSpec, windowInstants } from './availability.mjs'

export const PROACTIVE_DEFAULTS = Object.freeze({
  enabled: true,
  // 服务窗口（与 DEFAULT_WINDOW 同口径；可被 config.proactive.window 覆盖）
  window: DEFAULT_WINDOW,
  // 采样巡检间隔（bridge 侧 setInterval 周期）
  tickMs: 60_000,
  // λ 公式：λ = clamp(base + memberCoef×成员数 + activityCoef×活跃度(条/分), min, max)（单位：次/分钟）
  baseLambdaPerMin: 0.001,
  memberCoef: 0.0002,
  activityCoef: 0.002,
  minLambdaPerMin: 0.0002,
  maxLambdaPerMin: 0.05,
  // 活跃度统计窗口：近 30 分钟消息速率
  activityWindowMs: 30 * 60 * 1000,
  // 生成链的种子文本（作为 synthetic 消息进入 handleGroupMessage；模型按人设自由发挥）
  seedText: '（主动开场：群里安静了一会儿，你自然地冒个泡找点话题，一两句就行，别提这条指令）',
})

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function num(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 合并 config.proactive（env 无单独开关；/reload 后下一条 tick 生效）。 */
export function resolveProactiveConfig(source = {}) {
  const raw = isObject(source.proactive) ? source.proactive : {}
  const window = String(raw.window ?? '').trim() || PROACTIVE_DEFAULTS.window
  return {
    enabled: raw.enabled !== false,
    window: parseWindowSpec(window) ? window : PROACTIVE_DEFAULTS.window,
    tickMs: Math.max(5_000, Math.floor(num(raw.tickMs, PROACTIVE_DEFAULTS.tickMs))),
    baseLambdaPerMin: Math.max(0, num(raw.baseLambdaPerMin, PROACTIVE_DEFAULTS.baseLambdaPerMin)),
    memberCoef: Math.max(0, num(raw.memberCoef, PROACTIVE_DEFAULTS.memberCoef)),
    activityCoef: Math.max(0, num(raw.activityCoef, PROACTIVE_DEFAULTS.activityCoef)),
    minLambdaPerMin: Math.max(0, num(raw.minLambdaPerMin, PROACTIVE_DEFAULTS.minLambdaPerMin)),
    maxLambdaPerMin: Math.max(0, num(raw.maxLambdaPerMin, PROACTIVE_DEFAULTS.maxLambdaPerMin)),
    activityWindowMs: Math.max(60_000, Math.floor(num(raw.activityWindowMs, PROACTIVE_DEFAULTS.activityWindowMs))),
    seedText: String(raw.seedText ?? '').trim() || PROACTIVE_DEFAULTS.seedText,
  }
}

/**
 * 群记忆条目 → 参量：成员数（去重作者）+ 活跃度（近 windowMs 每分钟消息数）。
 * entries 形如 { openid, ts, ... }（groupMemory.list 的输出）。
 */
export function groupActivityStats(entries = [], { nowMs = Date.now(), windowMs = PROACTIVE_DEFAULTS.activityWindowMs } = {}) {
  const list = Array.isArray(entries) ? entries : []
  const members = new Set()
  let recent = 0
  for (const item of list) {
    const openid = String(item?.openid ?? '').trim()
    if (openid) members.add(openid)
    const ts = Number(item?.ts)
    if (Number.isFinite(ts) && nowMs - ts >= 0 && nowMs - ts <= windowMs) recent += 1
  }
  const minutes = Math.max(1, windowMs / 60000)
  return {
    memberCount: members.size,
    activityPerMin: Math.round((recent / minutes) * 10000) / 10000,
    recentMessages: recent,
  }
}

/** λ(t)（次/分钟）：随成员数增多、活跃度升高而单调变大（两端 clamp）。 */
export function proactiveIntensity({ memberCount = 0, activityPerMin = 0, config = PROACTIVE_DEFAULTS } = {}) {
  const cfg = { ...PROACTIVE_DEFAULTS, ...(isObject(config) ? config : {}) }
  const raw = cfg.baseLambdaPerMin
    + cfg.memberCoef * Math.max(0, Number(memberCount) || 0)
    + cfg.activityCoef * Math.max(0, Number(activityPerMin) || 0)
  return Math.min(cfg.maxLambdaPerMin, Math.max(cfg.minLambdaPerMin, raw))
}

function inWindowAtMs(ms, windowSpec) {
  const w = parseWindowSpec(windowSpec)
  if (!w) return false
  return windowInstants(ms, w).inWindow
}

/**
 * NHPP 逆变换采样下一主动发言时刻：
 *   Δt(min) = -ln(1-U)/λ，U=rand() 注入（确定性可测）；
 *   落在窗口外 → 顺延到下一个窗口开启点；超过 horizonMs（可选）→ null。
 * @returns {number|null} 下一事件毫秒时间戳
 */
export function sampleNextProactiveMs({
  nowMs = Date.now(),
  lambdaPerMin,
  rand = Math.random,
  window = PROACTIVE_DEFAULTS.window,
  horizonMs = null,
} = {}) {
  const lambda = Math.max(1e-9, Number(lambdaPerMin) || 0)
  const u = Math.min(0.999999, Math.max(0, Number(rand())))
  const deltaMin = -Math.log(1 - u) / lambda
  let next = nowMs + deltaMin * 60000
  if (!inWindowAtMs(next, window)) {
    const w = parseWindowSpec(window)
    const openMs = w ? windowInstants(next, w).nextOpenMs : null
    if (openMs !== null && openMs !== undefined) next = openMs
  }
  if (horizonMs !== null && next > horizonMs) return null
  return next
}

/**
 * 到点是否触发（窗口外/通道非 open 一律零触发——bridge 还有 availability 门禁双保险）。
 * @param {{nowMs:number, nextAtMs:number|null, window?:string, channelOpen?:boolean}} input
 */
export function shouldFireProactive({ nowMs = Date.now(), nextAtMs = null, window = PROACTIVE_DEFAULTS.window, channelOpen = true } = {}) {
  if (!channelOpen) return false
  if (nextAtMs === null || nextAtMs === undefined || !Number.isFinite(Number(nextAtMs))) return false
  if (nowMs < Number(nextAtMs)) return false
  return inWindowAtMs(nowMs, window)
}
