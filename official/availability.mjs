#!/usr/bin/env node
// 通道可用性状态机（open / closed / maintenance）· 纯函数为主，可离线单测
//
// 为什么单独成模块：
//   - bridge.mjs（适配层）与 gatekeeper.mjs（门禁）都要判定「现在能不能聊天」，
//     两处必须用同一套算法，否则会出现「门禁说关、适配层还回模型」的错位；
//   - 本模块不做网络、不启动进程，只读 official\state\*.json 与本地时间；
//   - authoritative 的输入只有三样：本地时间（Asia/Shanghai）+ 窗口配置 + maintenance.json，
//     channel.json 只用来「共享窗口配置 / 维护信号」，坏了/过期了也能回退。
//
// 状态优先级：maintenance > closed > open
//   1. maintenance.json 存在且未过期（或 until 为空/无法解析 → 视为长期维护）→ maintenance
//   2. 当前不在窗口内 → closed
//   3. 其余 → open
//   （channel.json 的 state=maintenance 且更新时间在 5 分钟内，也能把状态抬成 maintenance，
//     让 gatekeeper --stack none 的维护模式被适配层感知。）
//
// 状态文件（全部在 official\state\）：
//   channel.json         gatekeeper 每个 tick 写：{state,window,nextOpen,nextClose,maintenance,updatedAt}
//   maintenance.json     maintenance.ps1 on|off 写/删：{reason,until,setAt,setBy}
//   last-transition.json 状态切换时写：{from,to,at,reason}
//   notify.json          通知去重账本（notify.mjs 维护）
//
// 安全：本模块不接触 appSecret / token，不含任何密钥。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// t18（2026-11-02）：服务时段 8:00 至次日 1:00（跨午夜窗口，parseWindowSpec/inWindowAt 原生支持）。
// 边界可配：channel.json / gatekeeper --window / fallbackWindow 均可覆盖本默认值。
export const DEFAULT_WINDOW = '08:00-01:00'
export const WARMUP_MS = 5 * 60 * 1000
export const WARMUP_TEXT = '本鱼刚上班，先给你热个身'
export const CHANNEL_MAX_AGE_MS = 5 * 60 * 1000
export const AVAILABILITY_STATES = Object.freeze(['open', 'closed', 'maintenance'])

export const CHANNEL_FILE = 'channel.json'
export const MAINTENANCE_FILE = 'maintenance.json'
export const LAST_TRANSITION_FILE = 'last-transition.json'
export const NOTIFY_FILE = 'notify.json'

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

// ---------------------------------------------------------------------------
// 时间格式化（全部按 Asia/Shanghai 固定 +08:00，不依赖系统时区）
// ---------------------------------------------------------------------------

function pad2(value) {
  return String(value).padStart(2, '0')
}

export function shanghaiParts(nowMs = Date.now()) {
  const shifted = new Date(Number(nowMs) + SHANGHAI_OFFSET_MS)
  const year = shifted.getUTCFullYear()
  const month = shifted.getUTCMonth() + 1
  const day = shifted.getUTCDate()
  const hour = shifted.getUTCHours()
  const minute = shifted.getUTCMinutes()
  const second = shifted.getUTCSeconds()
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    minutes: hour * 60 + minute,
    dateText: `${year}-${pad2(month)}-${pad2(day)}`,
    clockText: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
  }
}

export function formatShanghaiIso(nowMs = Date.now()) {
  const parts = shanghaiParts(nowMs)
  return `${parts.dateText}T${parts.clockText}+08:00`
}

// 'MM-DD HH:MM'：给人看的短时间（回到用户文案里）
export function formatClockText(nowMs = Date.now()) {
  const parts = shanghaiParts(nowMs)
  return `${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}`
}

// ---------------------------------------------------------------------------
// 窗口解析 / 下次开关
// ---------------------------------------------------------------------------

// 与 bridge.mjs 的 parseWindowSpec 同语义（这里再实现一遍是为了让本模块可独立单测）。
export function parseWindowSpec(spec) {
  const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u.exec(String(spec ?? '').trim())
  if (!match) return null
  const startHour = Number(match[1])
  const startMinute = Number(match[2])
  const endHour = Number(match[3])
  const endMinute = Number(match[4])
  if (startHour > 23 || startMinute > 59 || endHour > 24 || endMinute > 59) return null
  if (endHour === 24 && endMinute !== 0) return null
  const startMin = startHour * 60 + startMinute
  const endMin = endHour === 24 ? 1440 : endHour * 60 + endMinute
  if (startMin === endMin) return null
  return {
    spec: `${pad2(startHour)}:${pad2(startMinute)}-${pad2(endHour)}:${pad2(endMinute)}`,
    startMin,
    endMin,
    crossMidnight: endMin < startMin,
    startText: `${pad2(startHour)}:${pad2(startMinute)}`,
    endText: `${pad2(endHour)}:${pad2(endMinute)}`,
  }
}

function inWindowAt(minutes, window) {
  if (window.startMin < window.endMin) {
    return minutes >= window.startMin && minutes < window.endMin
  }
  return minutes >= window.startMin || minutes < window.endMin
}

/**
 * 一次算出：现在是否在窗口内、下一个开启时刻、下一个关闭时刻（毫秒）。
 * 返回的 nextOpenMs / nextCloseMs 一定是严格晚于 nowMs 的最近一次。
 */
export function windowInstants(nowMs, window) {
  const parts = shanghaiParts(nowMs)
  const dayStartMs = Date.UTC(parts.year, parts.month - 1, parts.day) - SHANGHAI_OFFSET_MS
  let nextOpenMs = null
  let nextCloseMs = null
  let latestOpenMs = null
  for (const offset of [-1, 0, 1, 2]) {
    const base = dayStartMs + offset * DAY_MS
    const openAt = base + window.startMin * 60000
    const closeAt = base + window.endMin * 60000
    if (openAt > nowMs && (nextOpenMs === null || openAt < nextOpenMs)) nextOpenMs = openAt
    if (closeAt > nowMs && (nextCloseMs === null || closeAt < nextCloseMs)) nextCloseMs = closeAt
    if (openAt <= nowMs && (latestOpenMs === null || openAt > latestOpenMs)) latestOpenMs = openAt
  }
  return {
    inWindow: inWindowAt(parts.minutes, window),
    nextOpenMs,
    nextCloseMs,
    latestOpenMs,
    nowMin: parts.minutes,
  }
}

// ---------------------------------------------------------------------------
// 状态文件解析
// ---------------------------------------------------------------------------

export function readJsonFile(file) {
  try {
    if (!existsSync(file)) return { value: null, error: '', missing: true }
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim()
    if (!raw) return { value: null, error: 'empty', missing: false }
    return { value: JSON.parse(raw), error: '', missing: false }
  } catch (error) {
    return { value: null, error: String(error?.message || error), missing: false }
  }
}

export function writeJsonAtomic(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, text, 'utf8')
      return true
    } catch {
      return false
    }
  }
}

// until 支持：ISO（带 +08:00 / Z）+ 裸 HH:MM（取「下一次」这个钟点）。
export function parseUntil(text, nowMs = Date.now()) {
  const raw = String(text ?? '').trim()
  if (!raw) return { ms: null, known: false, raw }
  const clock = /^(\d{1,2}):(\d{2})$/u.exec(raw)
  if (clock) {
    const hour = Number(clock[1])
    const minute = Number(clock[2])
    if (hour > 23 || minute > 59) return { ms: null, known: false, raw }
    const parts = shanghaiParts(nowMs)
    const dayStartMs = Date.UTC(parts.year, parts.month - 1, parts.day) - SHANGHAI_OFFSET_MS
    let ms = dayStartMs + hour * 60 * 60000 + minute * 60000
    if (ms <= nowMs) ms += DAY_MS
    return { ms, known: true, raw }
  }
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) return { ms: null, known: false, raw }
  return { ms: parsed, known: true, raw }
}

/**
 * maintenance.json → {present, active, expired, reason, until, untilMs, untilText, untilKnown, invalidUntil}
 * - 文件不存在 → 全部 false；
 * - until 为空 / 无法解析 → active=true 且 untilKnown=false（长期维护，需要人工 off）；
 * - until 可解析 → nowMs < untilMs 时 active，否则 expired。
 */
export function normalizeMaintenance(raw, nowMs = Date.now()) {
  const empty = {
    present: false,
    active: false,
    expired: false,
    reason: '',
    until: '',
    untilMs: null,
    untilText: '',
    untilKnown: false,
    invalidUntil: false,
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty
  if (Object.keys(raw).length === 0) return empty
  if (raw.active === false && !raw.until && !raw.reason) return empty
  const reason = String(raw.reason ?? raw.msg ?? '').trim()
  const untilRaw = String(raw.until ?? raw.untilAt ?? '').trim()
  const parsed = parseUntil(untilRaw, nowMs)
  const invalidUntil = Boolean(untilRaw) && !parsed.known
  let active = true
  let expired = false
  if (parsed.known) {
    active = nowMs < parsed.ms
    expired = !active
  }
  return {
    present: true,
    active,
    expired,
    reason,
    until: untilRaw,
    untilMs: parsed.known ? parsed.ms : null,
    untilText: parsed.known ? formatClockText(parsed.ms) : '',
    untilKnown: parsed.known,
    invalidUntil,
  }
}

function normalizeTransition(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { present: false, from: '', to: '', atMs: null, at: '', reason: '' }
  }
  const to = String(raw.to ?? '').trim()
  const at = String(raw.at ?? '').trim()
  const atMs = Date.parse(at)
  return {
    present: Boolean(to),
    from: String(raw.from ?? '').trim(),
    to,
    at,
    atMs: Number.isFinite(atMs) ? atMs : null,
    reason: String(raw.reason ?? '').trim(),
  }
}

export function normalizeChannel(raw) {
  const empty = {
    present: false,
    valid: false,
    state: '',
    window: '',
    nextOpen: '',
    nextClose: '',
    maintenance: { reason: '', until: '' },
    updatedAt: '',
    updatedAtMs: null,
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty
  const state = String(raw.state ?? '').trim()
  const window = String(raw.window ?? '').trim()
  const updatedAt = String(raw.updatedAt ?? '').trim()
  const updatedAtMs = Date.parse(updatedAt)
  const maintenance = raw.maintenance && typeof raw.maintenance === 'object'
    ? {
      reason: String(raw.maintenance.reason ?? '').trim(),
      until: String(raw.maintenance.until ?? '').trim(),
    }
    : { reason: '', until: '' }
  return {
    present: true,
    valid: AVAILABILITY_STATES.includes(state) && Boolean(parseWindowSpec(window)),
    state,
    window,
    nextOpen: String(raw.nextOpen ?? '').trim(),
    nextClose: String(raw.nextClose ?? '').trim(),
    maintenance,
    updatedAt,
    updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : null,
  }
}

// ---------------------------------------------------------------------------
// 核心判定
// ---------------------------------------------------------------------------

/**
 * @param {object} input
 * @param {number} [input.nowMs]
 * @param {object|null} [input.channelRaw]         channel.json 的原始对象（可为 null）
 * @param {object|null} [input.maintenanceRaw]     maintenance.json 的原始对象（可为 null）
 * @param {object|null} [input.lastTransitionRaw]  last-transition.json 的原始对象
 * @param {string} [input.fallbackWindow]          没有 channel.json 时的窗口（来自 gatekeeper.log / 默认）
 * @param {number} [input.warmupMs]
 * @param {number} [input.channelMaxAgeMs]
 * @returns {object} 不可变快照（不写文件、不发网络）
 */
export function evaluateAvailability(input = {}) {
  const nowMs = Number.isFinite(Number(input.nowMs)) ? Number(input.nowMs) : Date.now()
  const warmupMs = Number.isFinite(Number(input.warmupMs)) ? Number(input.warmupMs) : WARMUP_MS
  const channelMaxAgeMs = Number.isFinite(Number(input.channelMaxAgeMs))
    ? Number(input.channelMaxAgeMs)
    : CHANNEL_MAX_AGE_MS

  const channel = normalizeChannel(input.channelRaw)
  const maintenance = normalizeMaintenance(input.maintenanceRaw, nowMs)
  const lastTransition = normalizeTransition(input.lastTransitionRaw)

  const explicitWindow = parseWindowSpec(input.window)
  const channelWindow = channel.valid ? parseWindowSpec(channel.window) : null
  const fallbackWindow = parseWindowSpec(input.fallbackWindow)
  const window = explicitWindow || channelWindow || fallbackWindow || parseWindowSpec(DEFAULT_WINDOW)
  const windowSource = explicitWindow
    ? 'explicit'
    : channelWindow
      ? 'channel.json'
      : fallbackWindow
        ? 'fallback'
        : 'default'

  const instants = windowInstants(nowMs, window)
  const channelFresh = Boolean(
    channel.present
    && channel.updatedAtMs
    && nowMs - channel.updatedAtMs >= 0
    && nowMs - channel.updatedAtMs <= channelMaxAgeMs,
  )
  const channelSignalsMaintenance = channelFresh && channel.state === 'maintenance'

  let state = 'open'
  let stateSource = 'window'
  if (maintenance.active) {
    state = 'maintenance'
    stateSource = 'maintenance.json'
  } else if (!instants.inWindow) {
    state = 'closed'
    stateSource = 'window'
  } else if (channelSignalsMaintenance) {
    state = 'maintenance'
    stateSource = 'channel.json'
  }

  // 5 分钟热身：优先看 last-transition.json，其次看「刚过窗口开启点」。
  let warmupDue = false
  let warmupSource = ''
  if (state === 'open') {
    if (
      lastTransition.to === 'open'
      && lastTransition.atMs !== null
      && nowMs - lastTransition.atMs >= 0
      && nowMs - lastTransition.atMs <= warmupMs
    ) {
      warmupDue = true
      warmupSource = 'transition'
    } else if (instants.latestOpenMs !== null && nowMs - instants.latestOpenMs <= warmupMs) {
      warmupDue = true
      warmupSource = 'window-start'
    }
  }

  const maintenanceReason = maintenance.active
    ? maintenance.reason
    : (channelSignalsMaintenance ? channel.maintenance.reason : '')
  const maintenanceUntil = maintenance.active ? maintenance.until : ''

  return {
    nowMs,
    now: formatShanghaiIso(nowMs),
    nowText: shanghaiParts(nowMs).clockText,
    state,
    stateSource,
    states: AVAILABILITY_STATES.slice(),
    inWindow: instants.inWindow,
    window: window.spec,
    windowSource,
    windowStart: window.startText,
    windowEnd: window.endText,
    nextOpenMs: instants.nextOpenMs,
    nextCloseMs: instants.nextCloseMs,
    nextOpen: instants.nextOpenMs === null ? '' : formatShanghaiIso(instants.nextOpenMs),
    nextClose: instants.nextCloseMs === null ? '' : formatShanghaiIso(instants.nextCloseMs),
    nextOpenText: instants.nextOpenMs === null ? '' : formatClockText(instants.nextOpenMs),
    nextCloseText: instants.nextCloseMs === null ? '' : formatClockText(instants.nextCloseMs),
    maintenance: {
      active: maintenance.active,
      expired: maintenance.expired,
      present: maintenance.present,
      reason: maintenanceReason,
      until: maintenanceUntil,
      untilText: maintenance.active ? maintenance.untilText : '',
      untilKnown: maintenance.active ? maintenance.untilKnown : false,
      invalidUntil: maintenance.invalidUntil,
    },
    channel: {
      present: channel.present,
      valid: channel.valid,
      state: channel.state,
      updatedAt: channel.updatedAt,
      fresh: channelFresh,
      nextOpen: channel.nextOpen,
      nextClose: channel.nextClose,
      signalsMaintenance: channelSignalsMaintenance,
    },
    lastTransition: {
      present: lastTransition.present,
      from: lastTransition.from,
      to: lastTransition.to,
      at: lastTransition.at,
      atMs: lastTransition.atMs,
      reason: lastTransition.reason,
    },
    warmupDue,
    warmupSource,
  }
}

/**
 * 读取 official\state\ 下的三个状态文件并判定（唯一的 IO 入口，bridge / gatekeeper 共用）。
 * @param {object} input
 * @param {string} input.stateDir
 * @param {number} [input.nowMs]
 * @param {string} [input.fallbackWindow] 没有 channel.json 时用的窗口（gatekeeper.log / 默认）
 * @param {string} [input.window]         显式窗口，优先级最高（门禁用它锁死自己的 --window）
 */
export function loadAvailability({
  stateDir,
  nowMs = Date.now(),
  fallbackWindow = '',
  window = '',
  warmupMs,
  channelMaxAgeMs,
} = {}) {
  if (!stateDir) throw new Error('loadAvailability 需要 stateDir')
  const channelRead = readJsonFile(join(stateDir, CHANNEL_FILE))
  const maintenanceRead = readJsonFile(join(stateDir, MAINTENANCE_FILE))
  const transitionRead = readJsonFile(join(stateDir, LAST_TRANSITION_FILE))
  const snapshot = evaluateAvailability({
    nowMs,
    window,
    channelRaw: channelRead.value,
    maintenanceRaw: maintenanceRead.value,
    lastTransitionRaw: transitionRead.value,
    fallbackWindow,
    warmupMs,
    channelMaxAgeMs,
  })
  return {
    ...snapshot,
    errors: {
      channel: channelRead.error,
      maintenance: maintenanceRead.error,
      lastTransition: transitionRead.error,
    },
    files: stateFilePaths(stateDir),
  }
}

export function stateFilePaths(stateDir) {
  return {
    channel: join(stateDir, CHANNEL_FILE),
    maintenance: join(stateDir, MAINTENANCE_FILE),
    lastTransition: join(stateDir, LAST_TRANSITION_FILE),
    notify: join(stateDir, NOTIFY_FILE),
  }
}

// ---------------------------------------------------------------------------
// 用户可见文案（三种状态三套文案，禁止一句套所有）
// ---------------------------------------------------------------------------

export function describeState(state) {
  if (state === 'open') return '开放'
  if (state === 'closed') return '关闭（下班）'
  if (state === 'maintenance') return '维护中'
  return '未知'
}

/**
 * 通道不可用时给普通用户的回复。
 * 返回 '' 表示状态是 open（不拦）。
 */
export function unavailableReply(snapshot) {
  const state = snapshot?.state
  if (state === 'closed') {
    const nextOpen = snapshot.nextOpenText || snapshot.nextOpen || '明天'
    return `本鱼下班啦，${nextOpen} 再开张`
  }
  if (state === 'maintenance') {
    if (snapshot?.maintenance?.untilKnown && snapshot.maintenance.untilText) {
      return `本鱼在检修，预计 ${snapshot.maintenance.untilText} 回来，先别急`
    }
    return '本鱼在检修，预计时间还没定，先别急'
  }
  return ''
}

export function warmupLine(snapshot) {
  return snapshot?.warmupDue ? WARMUP_TEXT : ''
}

/**
 * 聊天消息是否要被可用性门拦下。
 * owner / 白名单 = 特权身份，可以在 closed / maintenance 下强制交互（等价于“强制一次”）。
 */
export function shouldBlockChat(snapshot, { isOwner = false, isAllowed = false } = {}) {
  if (!snapshot) return false
  if (snapshot.state === 'open') return false
  return !(isOwner || isAllowed)
}

// ---------------------------------------------------------------------------
// channel.json 契约（gatekeeper 每个 tick 写）
// ---------------------------------------------------------------------------

export function buildChannelRecord({ nowMs = Date.now(), state, window, nextOpenMs, nextCloseMs, maintenance }) {
  return {
    state: AVAILABILITY_STATES.includes(state) ? state : 'closed',
    window: typeof window === 'string' ? window : String(window?.spec ?? DEFAULT_WINDOW),
    nextOpen: Number.isFinite(Number(nextOpenMs)) ? formatShanghaiIso(Number(nextOpenMs)) : '',
    nextClose: Number.isFinite(Number(nextCloseMs)) ? formatShanghaiIso(Number(nextCloseMs)) : '',
    maintenance: {
      reason: String(maintenance?.reason ?? '').trim(),
      until: String(maintenance?.until ?? '').trim(),
    },
    updatedAt: formatShanghaiIso(nowMs),
  }
}

// ---------------------------------------------------------------------------
// 状态切换记录（last-transition.json）
// ---------------------------------------------------------------------------

export function recordTransition(stateDir, { from = '', to, atMs = Date.now(), reason = '' } = {}) {
  const prev = readJsonFile(join(stateDir, LAST_TRANSITION_FILE)).value
  const record = {
    from: String(from ?? ''),
    to: String(to ?? ''),
    at: formatShanghaiIso(atMs),
    reason: String(reason ?? ''),
  }
  const written = writeJsonAtomic(join(stateDir, LAST_TRANSITION_FILE), record)
  return { record, written, previous: normalizeTransition(prev) }
}

export function readTransition(stateDir) {
  return normalizeTransition(readJsonFile(join(stateDir, LAST_TRANSITION_FILE)).value)
}
