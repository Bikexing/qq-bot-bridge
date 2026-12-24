#!/usr/bin/env node
// timehint.mjs — 【当前时间】prompt 提示（t38）：模型无内置钟，在 user 内容里注入单行时间，
// 让它能回答"现在几点 / 今天几号 / 星期几"。时区固定 Asia/Shanghai（复用 availability.shanghaiParts，
// 只读其导出，不改时段窗口判定）；取消息到达时刻（调用方传 Date.now()）。
//
// 现状摸底结论（t38）：bridge 既有 buildTimeInfo 是「时段窗口倒计时」（给指令/状态回复用，不进模型 prompt），
// 无现成【当前时间】注入 → 新增本模块；QQBOT_TIME_HINT env 开关，默认开，=0/off/false/no 关闭零注入。

import { shanghaiParts } from './availability.mjs'

export const TIME_HINT_ENV = 'QQBOT_TIME_HINT'
export const WEEKDAY_NAMES = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']
/** 注入样例：【当前时间】2026-11-03 23:05 星期二 */
export const TIME_HINT_RE = /^【当前时间】\d{4}-\d{2}-\d{2} \d{2}:\d{2} 星期[日一二三四五六]$/

/** env 开关：默认开；QQBOT_TIME_HINT=0/off/false/no 关闭。 */
export function timeHintEnabled(env = process.env) {
  const value = String(env?.[TIME_HINT_ENV] ?? '').trim().toLowerCase()
  return !(value === '0' || value === 'off' || value === 'false' || value === 'no')
}

/** 单行时间提示（Asia/Shanghai 固定时区）。nowMs = 消息到达时刻。格式：HH:mm（clockText 带秒，不用它）。 */
export function buildTimeHint(nowMs = Date.now()) {
  const parts = shanghaiParts(Number(nowMs))
  const pad = (n) => String(n).padStart(2, '0')
  // 星期几：+8h 偏移后取 UTC 星期（与 shanghaiParts 同一固定偏移，不依赖本机时区）
  const weekday = WEEKDAY_NAMES[new Date(Number(nowMs) + 8 * 3600 * 1000).getUTCDay()]
  return `【当前时间】${parts.dateText} ${pad(parts.hour)}:${pad(parts.minute)} ${weekday}`
}
