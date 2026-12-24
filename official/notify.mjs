#!/usr/bin/env node
// 通道通知 + 「必发」通知链路
//
// 目标（用户要求）：维护/状态通知必须真正发出，不再只是 dry-run 或只记日志。
//
// 投递链（sendWithFallback）：
//   ① QQ 官方机器人「主动私聊」：POST https://api.sgroup.qq.com/v2/users/{openid}/messages
//      body = { content, msg_type: 0 }        ← 主动消息绝不能带 msg_id / msg_seq
//      成功判据 = HTTP 200 且响应 JSON 含非空 id；最多 3 次尝试，退避 1s / 3s。
//   ② QQ 失败 → Windows 弹窗（WScript.Shell.Popup；失败再试 msg.exe）。
//      无界面会话下进程可能失败/超时，但一律不抛异常，继续下一通道。
//   ③ 仍失败 → 追加 logs\notify-failures.log（JSONL），并返回 delivered=false。
//
// 配额（防止把主动消息额度打爆）：
//   state\notify-quota.json = { date, count, transitionCount, updatedAt }
//   - 维护类（maintenance_start / maintenance_end / test）默认每天 8 条；
//   - 状态切换类（transition）单独计数，默认每天 24 条，不占维护配额；
//   - 超额 → 不调 API，直接走兜底，并记 notify_quota_exceeded。
//
// 安全：不打印、不落盘 access_token / AppSecret；日志里只有 openid、消息体长度、
//       msgId 前缀与错误信息。
//
// 调用方：
//   - official\notify-cli.mjs ：维护开始/结束/自测（maintenance.ps1 同步调用）；
//   - official\bridge.mjs     ：channel_transition（上线/下线/维护切换），5 分钟去重；
//   - gatekeeper.mjs          ：同样走 notifyTransition（去重账本避免双发）。
//
// CLI（旧的通道切换预览）：
//   node official\notify.mjs --from closed --to open --dry-run
//   node official\notify.mjs --from closed --to open --send
// 主动通知请用：
//   node official\notify-cli.mjs --kind test --openid <id>

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createTokenProvider } from './auth.mjs'
import { buildC2CBody, resolveApiBase } from './api.mjs'
import {
  DEFAULT_WINDOW,
  formatClockText,
  formatShanghaiIso,
  readJsonFile,
  shanghaiParts,
  stateFilePaths,
  writeJsonAtomic,
} from './availability.mjs'

export const DEFAULT_DEDUPE_MS = 5 * 60 * 1000
export const OWNER_FILE = 'owner.json'
export const NOTIFY_TRANSPORTS = Object.freeze(['real', 'mock-ok', 'mock-fail'])
export const QUOTA_FILE = 'notify-quota.json'
export const FAILURE_LOG = 'notify-failures.log'
export const DEFAULT_MAX_PER_DAY = 8
export const DEFAULT_MAX_TRANSITIONS_PER_DAY = 24
export const DEFAULT_RETRIES = 3
export const DEFAULT_RETRY_DELAY_MS = 1000
export const RETRY_BACKOFF_MS = Object.freeze([1000, 3000])
export const NOTIFY_KINDS = Object.freeze([
  'maintenance_start',
  'maintenance_end',
  'test',
  'transition',
  'general',
])
export const MAINTENANCE_KINDS = Object.freeze(['maintenance_start', 'maintenance_end', 'test', 'general'])

const KIND_ALIASES = Object.freeze({
  start: 'maintenance_start',
  maintenance_start: 'maintenance_start',
  'maintenance-start': 'maintenance_start',
  maintenance: 'maintenance_start',
  end: 'maintenance_end',
  maintenance_end: 'maintenance_end',
  'maintenance-end': 'maintenance_end',
  test: 'test',
  self_test: 'test',
  transition: 'transition',
  general: 'general',
})

const HERE = dirname(fileURLToPath(import.meta.url))
const SELF_PATH = resolve(fileURLToPath(import.meta.url))
export const DEFAULT_CONFIG = join(HERE, 'config.official.json')
export const DEFAULT_STATE_DIR = join(HERE, 'state')

function truncate(value, max = 200) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function errorText(error) {
  if (error === null || error === undefined) return '未知错误'
  if (typeof error === 'string') return error
  return String(error.message || error)
}

function sleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, Math.max(0, Number(ms) || 0))
  })
}

export function maskOpenId(openid) {
  const text = String(openid ?? '')
  return text.length > 10 ? `${text.slice(0, 4)}…${text.slice(-4)}` : text
}

/** 审计用：msgId 只留前缀，绝不整条落日志（主动消息 id 很长）。 */
export function msgIdPrefix(msgId, max = 12) {
  const text = String(msgId ?? '')
  return text.length > max ? text.slice(0, max) : text
}

export function normalizeNotifyKind(kind) {
  const key = String(kind ?? '').trim().toLowerCase()
  return KIND_ALIASES[key] || 'general'
}

export function quotaBucketForKind(kind) {
  return normalizeNotifyKind(kind) === 'transition' ? 'transition' : 'maintenance'
}

// ---------------------------------------------------------------------------
// 文案（用户视角，简短）
// ---------------------------------------------------------------------------

export function buildMaintenanceStartText({ reason = '', until = '' } = {}) {
  const reasonText = String(reason ?? '').trim() || '例行维护'
  const untilText = String(until ?? '').trim() || '待定'
  return `【维护通知】本鱼开始维护：${reasonText}，预计 ${untilText} 恢复。期间消息会收到"检修中"提示。`
}

export function buildMaintenanceEndText() {
  return '【维护完成】本鱼已恢复营业，刚才耽误的现在补给你。'
}

export function buildTestText({ atMs = Date.now() } = {}) {
  return `【通知自测】本鱼主动消息链路正常（${formatClockText(atMs)}）。收到这条说明维护通知能真发出来。`
}

export function buildNotifyContent(kind, { reason = '', until = '', atMs = Date.now() } = {}) {
  const normalized = normalizeNotifyKind(kind)
  if (normalized === 'maintenance_start') return buildMaintenanceStartText({ reason, until })
  if (normalized === 'maintenance_end') return buildMaintenanceEndText()
  if (normalized === 'test') return buildTestText({ atMs })
  const custom = String(reason ?? '').trim()
  return custom || buildTestText({ atMs })
}

// ---------------------------------------------------------------------------
// 配额（state\notify-quota.json）
// ---------------------------------------------------------------------------

export function quotaFilePath(stateDir = DEFAULT_STATE_DIR) {
  return join(stateDir, QUOTA_FILE)
}

function quotaDate(nowMs = Date.now()) {
  return shanghaiParts(nowMs).dateText
}

export function readNotifyQuota(stateDir = DEFAULT_STATE_DIR, nowMs = Date.now()) {
  const date = quotaDate(nowMs)
  const read = readJsonFile(quotaFilePath(stateDir))
  const raw = read.value && typeof read.value === 'object' && !Array.isArray(read.value) ? read.value : {}
  const storedDate = String(raw.date ?? '').trim()
  if (storedDate !== date) {
    return { date, count: 0, transitionCount: 0, updatedAt: '', reset: Boolean(storedDate), storedDate }
  }
  return {
    date,
    count: Math.max(0, Math.floor(Number(raw.count) || 0)),
    transitionCount: Math.max(0, Math.floor(Number(raw.transitionCount) || 0)),
    updatedAt: String(raw.updatedAt ?? ''),
    reset: false,
    storedDate,
  }
}

/**
 * 预占一个发送配额。成功 = 已把计数 +1 写盘（写盘失败也不阻止发送，但 written=false）。
 * @returns {{ok:boolean, reason:string, bucket:string, date:string, used:number, max:number, remaining:number, written:boolean}}
 */
export function reserveQuota({
  stateDir = DEFAULT_STATE_DIR,
  bucket = 'maintenance',
  maxPerDay = DEFAULT_MAX_PER_DAY,
  maxTransitionPerDay = DEFAULT_MAX_TRANSITIONS_PER_DAY,
  nowMs = Date.now(),
} = {}) {
  const quota = readNotifyQuota(stateDir, nowMs)
  const isTransition = bucket === 'transition'
  const rawLimit = Number(isTransition ? maxTransitionPerDay : maxPerDay)
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : (isTransition ? DEFAULT_MAX_TRANSITIONS_PER_DAY : DEFAULT_MAX_PER_DAY)
  const used = isTransition ? quota.transitionCount : quota.count
  const info = {
    bucket: isTransition ? 'transition' : 'maintenance',
    date: quota.date,
    used,
    max: limit,
    remaining: Math.max(0, limit - used),
  }
  if (used >= limit) return { ok: false, reason: 'quota-exceeded', ...info, remaining: 0, written: false }
  const next = {
    date: quota.date,
    count: isTransition ? quota.count : quota.count + 1,
    transitionCount: isTransition ? quota.transitionCount + 1 : quota.transitionCount,
    updatedAt: formatShanghaiIso(nowMs),
  }
  const written = writeJsonAtomic(quotaFilePath(stateDir), next)
  return { ok: true, reason: '', ...info, used: used + 1, remaining: Math.max(0, limit - used - 1), written }
}

// ---------------------------------------------------------------------------
// 去重
// ---------------------------------------------------------------------------

/**
 * 是否应该通知。
 * @param {object} input
 * @param {object|null} input.previous  上一次通知账本 {from,to,at,atMs}
 * @param {object} input.next           本次切换 {from,to,atMs}
 * @returns {{ok:boolean, reason:string}}
 */
export function shouldNotify({ previous = null, next = null, nowMs = Date.now(), dedupeMs = DEFAULT_DEDUPE_MS } = {}) {
  if (!next || !next.to) return { ok: false, reason: 'no-target' }
  if (!previous || !previous.to) return { ok: true, reason: 'first' }
  const sameTransition = previous.to === next.to && String(previous.from ?? '') === String(next.from ?? '')
  if (!sameTransition) return { ok: true, reason: 'changed' }
  const prevAt = Number.isFinite(Number(previous.atMs))
    ? Number(previous.atMs)
    : Date.parse(String(previous.at ?? ''))
  const age = nowMs - (Number.isFinite(prevAt) ? prevAt : 0)
  if (age >= 0 && age < dedupeMs) return { ok: false, reason: 'duplicate' }
  return { ok: true, reason: 'stale-duplicate' }
}

export function readNotifyLedger(stateDir) {
  const read = readJsonFile(stateFilePaths(stateDir).notify)
  const value = read.value
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { at: '', from: '', to: '', status: '', atMs: null }
  }
  return {
    at: String(value.at ?? ''),
    atMs: Number.isFinite(Date.parse(String(value.at ?? ''))) ? Date.parse(value.at) : null,
    from: String(value.from ?? ''),
    to: String(value.to ?? ''),
    status: String(value.status ?? ''),
  }
}

// ---------------------------------------------------------------------------
// 配置 / owner 解析
// ---------------------------------------------------------------------------

export function loadNotifyConfig(configPath = DEFAULT_CONFIG) {
  const read = readJsonFile(configPath)
  if (!read.value || typeof read.value !== 'object') {
    return { ok: false, error: read.error || 'config 为空', appId: '', appSecret: '', sandbox: true, allowedOpenIds: [] }
  }
  const appId = String(read.value.appId ?? '').trim()
  const appSecret = String(read.value.appSecret ?? '').trim()
  const allowedOpenIds = (Array.isArray(read.value.allowedOpenIds) ? read.value.allowedOpenIds : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
  return {
    ok: Boolean(appId && appSecret),
    error: appId && appSecret ? '' : 'appId/appSecret 未配置',
    appId,
    appSecret,
    sandbox: read.value.sandbox !== false,
    allowedOpenIds,
  }
}

/**
 * 通知对象：owner.json 的 openid 优先；没有 owner 才退回 allowedOpenIds（白名单）。
 * 返回去重后的 openid 数组（最多 3 个，避免一次状态切换推太多人）。
 */
export function resolveOwnerOpenIds({ stateDir = DEFAULT_STATE_DIR, allowedOpenIds = [] } = {}) {
  const ownerRead = readJsonFile(join(stateDir, OWNER_FILE))
  const ownerId = String(ownerRead.value?.openid ?? ownerRead.value?.ownerOpenId ?? '').trim()
  if (ownerId) return [ownerId]
  const list = (Array.isArray(allowedOpenIds) ? allowedOpenIds : [])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
  return [...new Set(list)].slice(0, 3)
}

// ---------------------------------------------------------------------------
// ① QQ 主动私聊（带重试 + 配额）
// ---------------------------------------------------------------------------

/**
 * 发送一条 QQ 主动私聊。
 *
 * 注意：主动消息不带 msg_id / msg_seq。带 msg_id 会被 QQ 判为
 * 「40034024 请求参数msg_id无效或越权」。
 *
 * @param {string} openid 目标用户 openid
 * @param {string} content 纯文本正文
 * @param {object} [options]
 * @param {string} [options.kind] maintenance_start|maintenance_end|test|transition|general
 * @param {number} [options.retries=3] 最多尝试次数（含首次）；退避 1s / 3s
 * @param {number} [options.retryDelayMs=1000]
 * @param {number[]|null} [options.backoffMs] 自定义退避（毫秒），默认 [1000, 3000]
 * @param {boolean} [options.enforceQuota=true] 是否检查/占用配额
 * @param {number} [options.maxPerDay=8] 维护类日上限
 * @param {number} [options.maxTransitionPerDay=24] 状态切换类日上限
 * @param {string|null} [options.quotaBucket] 覆盖配额桶（maintenance|transition）
 * @param {string} [options.stateDir]
 * @param {string} [options.configPath]
 * @param {Function} [options.fetchImpl]
 * @param {object|null} [options.tokenProvider] 测试注入 {get({forceRefresh})}
 * @param {Function} [options.sleepImpl]
 * @param {Function} [options.logger] (level, event, fields)
 * @param {number} [options.timeoutMs=20000]
 * @param {number} [options.nowMs]
 * @returns {Promise<{ok:boolean,id:string|null,attempts:number,lastError:string,httpStatus:number,quotaExceeded:boolean,kind:string,channel:string,quota:object|null}>}
 */
export async function sendActiveC2C(openid, content, {
  kind = 'general',
  retries = DEFAULT_RETRIES,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  backoffMs = null,
  enforceQuota = true,
  maxPerDay = DEFAULT_MAX_PER_DAY,
  maxTransitionPerDay = DEFAULT_MAX_TRANSITIONS_PER_DAY,
  quotaBucket = null,
  stateDir = DEFAULT_STATE_DIR,
  configPath = DEFAULT_CONFIG,
  fetchImpl = globalThis.fetch,
  tokenProvider = null,
  sleepImpl = sleep,
  logger = () => {},
  timeoutMs = 20_000,
  nowMs = Date.now(),
} = {}) {
  const normalizedKind = normalizeNotifyKind(kind)
  const target = String(openid ?? '').trim()
  const text = String(content ?? '').trim()
  const result = {
    ok: false,
    id: null,
    attempts: 0,
    lastError: '',
    httpStatus: 0,
    quotaExceeded: false,
    kind: normalizedKind,
    channel: 'qq-c2c',
    quota: null,
  }
  if (!target) return { ...result, lastError: 'openid 为空' }
  if (!text) return { ...result, lastError: 'content 为空' }
  if (typeof fetchImpl !== 'function') return { ...result, lastError: '当前 Node 没有全局 fetch（需要 Node 18+）' }

  const bucket = quotaBucket || quotaBucketForKind(normalizedKind)
  if (enforceQuota) {
    const quota = reserveQuota({ stateDir, bucket, maxPerDay, maxTransitionPerDay, nowMs })
    result.quota = {
      bucket: quota.bucket,
      date: quota.date,
      used: quota.used,
      max: quota.max,
      remaining: quota.remaining,
      written: quota.written,
    }
    if (!quota.ok) {
      logger('warn', 'notify_quota_exceeded', {
        kind: normalizedKind,
        bucket: quota.bucket,
        used: quota.used,
        max: quota.max,
        date: quota.date,
      })
      return {
        ...result,
        quotaExceeded: true,
        lastError: `quota-exceeded（${quota.bucket} ${quota.used}/${quota.max} ${quota.date}）`,
      }
    }
    logger('info', 'notify_quota_reserved', {
      kind: normalizedKind,
      bucket: quota.bucket,
      used: quota.used,
      max: quota.max,
      remaining: quota.remaining,
      date: quota.date,
    })
  }

  const config = loadNotifyConfig(configPath)
  if (!config.ok) {
    logger('warn', 'notify_no_credentials', { kind: normalizedKind, error: config.error })
    return { ...result, lastError: config.error }
  }
  const provider = tokenProvider || createTokenProvider({
    appId: config.appId,
    appSecret: config.appSecret,
    fetchImpl: typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch,
  })
  const endpoint = `${resolveApiBase(config.sandbox)}/v2/users/${encodeURIComponent(target)}/messages`
  const delays = Array.isArray(backoffMs) && backoffMs.length > 0
    ? backoffMs.map((item) => Math.max(0, Number(item) || 0))
    : [Math.max(0, Number(retryDelayMs) || 0), Math.max(1000, Number(retryDelayMs) || 0) * 3]
  const maxAttempts = Math.max(1, Math.floor(Number(retries) || DEFAULT_RETRIES))
  let attempts = 0
  let lastError = ''
  let lastStatus = 0

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attempts = attempt
    const forceRefresh = attempt > 1 && lastStatus === 401
    let response = null
    let raw = ''
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 20_000))
    try {
      const token = await provider.get({ forceRefresh })
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          authorization: `QQBot ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'dsh-qq-official/0.2 (+node)',
        },
        body: JSON.stringify(buildC2CBody(text)),
        signal: controller.signal,
      })
      raw = await response.text()
      lastStatus = Number(response.status) || 0
      let data = null
      if (raw) {
        try {
          data = JSON.parse(raw)
        } catch {
          data = null
        }
      }
      const msgId = typeof data?.id === 'string' ? data.id.trim() : ''
      if (lastStatus === 200 && msgId) {
        logger('info', 'notify_sent', {
          kind: normalizedKind,
          channel: 'qq-c2c',
          attempts,
          httpStatus: 200,
          msgIdPrefix: msgIdPrefix(msgId),
          openid: target,
          chars: [...text].length,
        })
        return {
          ...result,
          ok: true,
          id: msgId,
          attempts,
          lastError: '',
          httpStatus: 200,
        }
      }
      if (lastStatus === 200) {
        lastError = 'HTTP 200 但响应缺少 id 字段'
      } else {
        const code = Number(data?.code)
        const message = data?.message || data?.msg || truncate(raw, 200)
        lastError = `HTTP ${lastStatus}${Number.isFinite(code) ? `, code=${code}` : ''}：${String(message || '无错误信息').slice(0, 200)}`
      }
    } catch (error) {
      lastError = error?.name === 'AbortError'
        ? `QQ API 超时（${timeoutMs}ms）`
        : `QQ API 网络错误：${errorText(error)}`
    } finally {
      clearTimeout(timer)
    }

    logger('warn', 'notify_attempt_failed', {
      kind: normalizedKind,
      attempt,
      maxAttempts,
      httpStatus: lastStatus,
      error: truncate(lastError, 240),
    })
    if (attempt < maxAttempts) {
      const delay = delays[Math.min(attempt - 1, delays.length - 1)] || 0
      await sleepImpl(delay)
    }
  }

  logger('warn', 'notify_failed', {
    kind: normalizedKind,
    attempts,
    httpStatus: lastStatus,
    lastError: truncate(lastError, 300),
  })
  return { ...result, ok: false, attempts, lastError: truncate(lastError, 300), httpStatus: lastStatus }
}

// ---------------------------------------------------------------------------
// ② Windows 弹窗兜底
// ---------------------------------------------------------------------------

export function buildPopupScript({ seconds = 30 } = {}) {
  const wait = Math.max(1, Math.min(600, Math.floor(Number(seconds) || 30)))
  return [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    '  $shell = New-Object -ComObject WScript.Shell',
    `  $result = $shell.Popup($env:DSH_NOTIFY_TEXT, ${wait}, $env:DSH_NOTIFY_TITLE, 64)`,
    '  Write-Output ("POPUP_RESULT:" + $result)',
    '  exit 0',
    '} catch {',
    '  Write-Output ("POPUP_ERROR:" + $_.Exception.Message)',
    '  exit 4',
    '}',
  ].join('\n')
}

function runProcess(command, args, { timeoutMs = 45_000, spawnImpl = spawn, env = null } = {}) {
  return new Promise((resolvePromise) => {
    let child = null
    let timer = null
    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolvePromise(value)
    }
    try {
      child = spawnImpl(command, args, {
        env: env || process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish({ exitCode: null, stdout: '', stderr: '', error: errorText(error) })
      return
    }
    timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 已经退出/无法 kill：忽略，按超时处理
      }
      finish({ exitCode: null, stdout, stderr, timedOut: true, error: `弹窗进程超时（${timeoutMs}ms）` })
    }, Math.max(1000, Number(timeoutMs) || 45_000))
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.once?.('error', (error) => {
      finish({ exitCode: null, stdout, stderr, error: errorText(error) })
    })
    child.once('close', (code) => {
      finish({ exitCode: code, stdout, stderr })
    })
  })
}

/**
 * Windows 弹窗。实现要能在无界面会话下「不报错」：
 *   - WScript.Shell.Popup 走 powershell -NonInteractive，最多等 popupSeconds 秒；
 *   - 进程整体 45 秒看门狗，超时直接 kill，不会挂住调用方；
 *   - WScript 失败再试 msg.exe；
 *   - 任何异常都被吞掉并返回 {ok:false, attempts}。
 */
export async function sendWindowsPopup({
  title = '本鱼通知',
  content = '',
  popupSeconds = 30,
  timeoutMs = 45_000,
  platform = process.platform,
  spawnImpl = spawn,
  logger = () => {},
} = {}) {
  const text = String(content ?? '').trim()
  const popupTitle = String(title ?? '').trim() || '本鱼通知'
  if (!text) return { channel: 'windows-popup', ok: false, error: '弹窗内容为空' }
  if (platform !== 'win32') return { channel: 'windows-popup', ok: false, error: `非 Windows 平台（${platform}），跳过弹窗` }

  const attempts = []
  const waitSeconds = Math.max(5, Math.min(600, Math.floor(Number(popupSeconds) || 30)))

  try {
    const script = buildPopupScript({ seconds: waitSeconds })
    const res = await runProcess('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      script,
    ], {
      spawnImpl,
      timeoutMs,
      env: {
        ...process.env,
        DSH_NOTIFY_TEXT: text.slice(0, 1000),
        DSH_NOTIFY_TITLE: popupTitle.slice(0, 100),
      },
    })
    const combined = `${res.stdout}\n${res.stderr}`
    const match = /POPUP_RESULT:(-?\d+)/u.exec(combined)
    const code = match ? Number(match[1]) : null
    if (res.exitCode === 0 && code !== null && code !== 0) {
      const result = {
        channel: 'windows-popup',
        ok: true,
        method: 'wscript',
        acknowledged: code === 1,
        exitCode: 0,
        attempts,
      }
      logger('info', 'notify_popup_sent', { method: 'wscript', acknowledged: result.acknowledged })
      return result
    }
    attempts.push({
      method: 'wscript',
      ok: false,
      exitCode: res.exitCode,
      result: code,
      error: truncate(combined.trim() || res.error || '弹窗未显示', 200),
    })
  } catch (error) {
    attempts.push({ method: 'wscript', ok: false, error: truncate(errorText(error), 200) })
  }

  try {
    const res = await runProcess('msg.exe', ['*', `/time:${waitSeconds}`, text.slice(0, 900)], {
      spawnImpl,
      timeoutMs,
      env: process.env,
    })
    if (res.exitCode === 0) {
      logger('info', 'notify_popup_sent', { method: 'msg' })
      return { channel: 'windows-popup', ok: true, method: 'msg', acknowledged: false, exitCode: 0, attempts }
    }
    attempts.push({
      method: 'msg',
      ok: false,
      exitCode: res.exitCode,
      error: truncate(`${res.stdout} ${res.stderr}`.trim() || res.error || 'msg.exe 失败', 200),
    })
  } catch (error) {
    attempts.push({ method: 'msg', ok: false, error: truncate(errorText(error), 200) })
  }

  const last = attempts[attempts.length - 1] || {}
  const lastError = `${last.method || 'popup'}：${last.error || `exit ${last.exitCode ?? '未知'}`}`
  logger('warn', 'notify_popup_failed', { error: lastError, attempts })
  return { channel: 'windows-popup', ok: false, error: truncate(lastError, 300), attempts }
}

// ---------------------------------------------------------------------------
// ③ JSONL 失败账本
// ---------------------------------------------------------------------------

export function defaultFailureLogPath(stateDir = DEFAULT_STATE_DIR) {
  return join(dirname(stateDir), 'logs', FAILURE_LOG)
}

/** 追加一行 JSONL：所有通道都失败时兜底留痕（绝不含 token）。 */
export function appendNotifyFailure({
  stateDir = DEFAULT_STATE_DIR,
  logPath = '',
  kind = 'general',
  content = '',
  channels = [],
  lastError = '',
  target = '',
  nowMs = Date.now(),
} = {}) {
  const file = logPath || defaultFailureLogPath(stateDir)
  const record = {
    at: formatShanghaiIso(nowMs),
    kind: normalizeNotifyKind(kind),
    delivered: false,
    target: maskOpenId(target),
    contentPreview: truncate(content, 400),
    channels: channels.map((item) => ({
      channel: item.channel,
      ok: item.ok === true,
      error: item.error ? truncate(item.error, 300) : undefined,
      attempts: item.attempts,
      quotaExceeded: item.quotaExceeded === true ? true : undefined,
    })),
    lastError: truncate(lastError, 400),
  }
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
    return { channel: 'jsonl', ok: true, path: file }
  } catch (error) {
    return { channel: 'jsonl', ok: false, path: file, error: truncate(errorText(error), 200) }
  }
}

// ---------------------------------------------------------------------------
// 必发链路：QQ → 弹窗 → JSONL
// ---------------------------------------------------------------------------

/**
 * 发送一条「必须发出」的通知。
 *
 * @returns {Promise<{
 *   delivered:boolean, dryRun:boolean, kind:string, content:string, target:string, at:string,
 *   channel:string, primary:string, msgId:string|null, attempts:number, lastError:string,
 *   quota:object|null, channels:object[]
 * }>}
 */
export async function sendWithFallback({
  kind = 'general',
  content = '',
  openid = '',
  stateDir = DEFAULT_STATE_DIR,
  configPath = DEFAULT_CONFIG,
  enforceQuota = true,
  maxPerDay = DEFAULT_MAX_PER_DAY,
  maxTransitionPerDay = DEFAULT_MAX_TRANSITIONS_PER_DAY,
  retries = DEFAULT_RETRIES,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  backoffMs = null,
  fetchImpl = globalThis.fetch,
  tokenProvider = null,
  sleepImpl = sleep,
  popupImpl = null,
  popup = {},
  failureLogPath = '',
  logger = () => {},
  nowMs = Date.now(),
  dryRun = false,
} = {}) {
  const normalizedKind = normalizeNotifyKind(kind)
  const text = String(content ?? '').trim()
  const config = loadNotifyConfig(configPath)
  const explicitOpenId = String(openid ?? '').trim()
  const owners = explicitOpenId
    ? [explicitOpenId]
    : resolveOwnerOpenIds({ stateDir, allowedOpenIds: config.allowedOpenIds })
  const target = owners[0] || ''
  const at = formatShanghaiIso(nowMs)
  const base = {
    delivered: false,
    dryRun: Boolean(dryRun),
    kind: normalizedKind,
    content: text,
    target: maskOpenId(target),
    at,
    channel: 'none',
    primary: 'none',
    msgId: null,
    attempts: 0,
    lastError: '',
    quota: null,
    channels: [],
  }

  if (!text) {
    return { ...base, lastError: 'content 为空', channels: [{ channel: 'none', ok: false, error: 'content 为空' }] }
  }

  if (dryRun) {
    return {
      ...base,
      dryRun: true,
      channel: 'dry-run',
      lastError: 'dry-run：未联网、未发送、未占配额',
      channels: [
        {
          channel: 'qq-c2c',
          ok: false,
          skipped: true,
          attempts: 0,
          note: target ? 'dry-run：将向该 owner 发送' : 'dry-run：没有可用 owner',
        },
        { channel: 'windows-popup', ok: false, skipped: true, note: 'dry-run：不会弹窗' },
        { channel: 'jsonl', ok: false, skipped: true, note: 'dry-run：不写失败账本' },
      ],
    }
  }

  const channels = []

  // ① QQ 主动私聊
  if (!target) {
    channels.push({ channel: 'qq-c2c', ok: false, skipped: true, error: 'no-owner', attempts: 0 })
    logger('warn', 'notify_no_owner', {
      kind: normalizedKind,
      note: 'owner.json 为空且 allowedOpenIds 为空，QQ 通道跳过',
    })
  } else if (!config.ok) {
    channels.push({ channel: 'qq-c2c', ok: false, skipped: true, error: config.error, attempts: 0 })
    logger('warn', 'notify_no_credentials', { kind: normalizedKind, error: config.error })
  } else {
    const qq = await sendActiveC2C(target, text, {
      kind: normalizedKind,
      retries,
      retryDelayMs,
      backoffMs,
      enforceQuota,
      maxPerDay,
      maxTransitionPerDay,
      stateDir,
      configPath,
      fetchImpl,
      tokenProvider,
      sleepImpl,
      logger,
      nowMs,
    })
    base.attempts = qq.attempts
    base.quota = qq.quota
    channels.push({
      channel: 'qq-c2c',
      ok: qq.ok === true,
      attempts: qq.attempts,
      httpStatus: qq.httpStatus || null,
      msgId: qq.ok && qq.id ? msgIdPrefix(qq.id) : null,
      quotaExceeded: qq.quotaExceeded === true,
      error: qq.ok ? null : truncate(qq.lastError || 'QQ 发送失败', 300),
    })
    if (qq.ok) {
      return {
        ...base,
        delivered: true,
        channel: 'qq-c2c',
        primary: 'qq-c2c',
        msgId: qq.id,
        lastError: '',
        channels,
      }
    }
    base.lastError = qq.lastError || 'QQ 发送失败'
  }

  // ② Windows 弹窗
  const popupFn = typeof popupImpl === 'function' ? popupImpl : sendWindowsPopup
  let popupResult
  try {
    popupResult = await popupFn({
      title: '本鱼通知（QQ 推送失败）',
      content: text,
      logger,
      ...popup,
    })
  } catch (error) {
    popupResult = { channel: 'windows-popup', ok: false, error: truncate(errorText(error), 200) }
  }
  channels.push({
    channel: popupResult.channel || 'windows-popup',
    ok: popupResult.ok === true,
    method: popupResult.method ?? null,
    acknowledged: popupResult.acknowledged === true,
    error: popupResult.ok === true ? null : truncate(popupResult.error || '弹窗失败', 300),
  })
  if (popupResult.ok === true) {
    return {
      ...base,
      delivered: true,
      channel: 'windows-popup',
      primary: 'windows-popup',
      fallback: true,
      lastError: '',
      channels,
    }
  }
  base.lastError = popupResult.error || base.lastError || 'QQ 与弹窗均失败'

  // ③ JSONL 失败账本
  const ledger = appendNotifyFailure({
    stateDir,
    logPath: failureLogPath,
    kind: normalizedKind,
    content: text,
    channels,
    lastError: base.lastError,
    target,
    nowMs,
  })
  channels.push(ledger)
  logger('warn', 'notify_all_channels_failed', {
    kind: normalizedKind,
    channels: channels.map((item) => ({ channel: item.channel, ok: item.ok === true })),
    lastError: truncate(base.lastError, 300),
    failureLog: ledger.path || '',
    failureLogWritten: ledger.ok === true,
  })
  return {
    ...base,
    delivered: false,
    channel: 'none',
    lastError: truncate(base.lastError, 300),
    channels,
  }
}

// ---------------------------------------------------------------------------
// 状态切换通知（保留原接口：去重 + 账本；real 走 sendWithFallback）
// ---------------------------------------------------------------------------

/**
 * 状态切换通知（不抛异常）。返回结构化结果，调用方决定怎么记日志。
 * transport=real 时投递走 sendWithFallback（QQ → 弹窗 → JSONL），
 * 使用独立的 transition 配额，不占维护通知额度。
 *
 * @returns {Promise<{attempted:boolean, skipped:boolean, reason:string, text:string, openids:string[], results:object[], ledger:object|null}>}
 */
export async function notifyTransition({
  stateDir = DEFAULT_STATE_DIR,
  configPath = DEFAULT_CONFIG,
  from = '',
  to = '',
  atMs = Date.now(),
  reason = '',
  window = DEFAULT_WINDOW,
  nextOpenText = '',
  nextCloseText = '',
  untilText = '',
  transport = 'real',
  dedupeMs = DEFAULT_DEDUPE_MS,
  ownerOpenIds = null,
  writeLedger = true,
  maxTransitionPerDay = DEFAULT_MAX_TRANSITIONS_PER_DAY,
  deliver = null,
  logger = () => {},
} = {}) {
  const base = { attempted: false, skipped: true, reason: '', text: '', openids: [], results: [], ledger: null }
  try {
    if (!to) return { ...base, reason: 'no-target' }
    const ledger = readNotifyLedger(stateDir)
    const decision = shouldNotify({
      previous: ledger,
      next: { from, to, atMs },
      nowMs: atMs,
      dedupeMs,
    })
    if (!decision.ok) {
      logger('info', 'channel_notify_skipped', { from, to, reason: decision.reason })
      return { ...base, skipped: true, reason: decision.reason }
    }

    const text = buildNotificationText({ from, to, atMs, window, reason, nextOpenText, nextCloseText, untilText })
    const config = loadNotifyConfig(configPath)
    const openids = ownerOpenIds !== null
      ? (Array.isArray(ownerOpenIds) ? ownerOpenIds.filter(Boolean).slice(0, 3) : [])
      : resolveOwnerOpenIds({ stateDir, allowedOpenIds: config.allowedOpenIds })
    if (openids.length === 0) {
      logger('warn', 'channel_notify_no_owner', { from, to, note: 'owner.json 为空且 allowedOpenIds 为空，未推送' })
      return { ...base, skipped: true, reason: 'no-owner', text }
    }
    if (transport === 'real' && !config.ok) {
      logger('warn', 'channel_notify_no_credentials', { from, to, error: config.error })
      return { ...base, skipped: true, reason: 'no-credentials', text, openids }
    }

    const results = []
    if (transport === 'real') {
      const deliverFn = typeof deliver === 'function' ? deliver : sendWithFallback
      for (const openid of openids) {
        const delivery = await deliverFn({
          kind: 'transition',
          content: text,
          openid,
          stateDir,
          configPath,
          maxTransitionPerDay,
          logger,
          nowMs: atMs,
        })
        const channelSummary = Array.isArray(delivery.channels)
          ? delivery.channels.map((item) => `${item.channel}:${item.ok === true ? 'ok' : 'fail'}`).join(',')
          : ''
        results.push({
          openid,
          ok: delivery.delivered === true,
          status: delivery.channel,
          apiMessageId: delivery.msgId ?? null,
          attempts: delivery.attempts ?? 0,
          error: delivery.delivered === true ? '' : truncate(delivery.lastError || 'all-channels-failed', 200),
          channels: channelSummary,
        })
        if (delivery.delivered === true) {
          logger('info', 'channel_notify_sent', {
            from,
            to,
            openid,
            channel: delivery.channel,
            attempts: delivery.attempts ?? 0,
            chars: [...text].length,
          })
        } else {
          logger('warn', 'channel_notify_failed', {
            from,
            to,
            openid,
            error: truncate(delivery.lastError || 'all-channels-failed', 200),
            channels: channelSummary,
          })
        }
      }
    } else if (transport === 'mock-fail') {
      for (const openid of openids) {
        const error = 'mock 模拟推送失败（HTTP 400）'
        results.push({ openid, ok: false, error, attempts: 0 })
        logger('warn', 'channel_notify_failed', { from, to, openid, error, mock: true })
      }
    } else {
      for (const openid of openids) {
        results.push({ openid, ok: true, status: 'mock', note: 'dry-run：未联网、未发送', attempts: 0 })
      }
    }

    const sent = results.filter((item) => item.ok).length
    const failed = results.length - sent
    const nextLedger = {
      at: formatShanghaiIso(atMs),
      from,
      to,
      transport,
      status: failed === 0 ? 'sent' : (sent > 0 ? 'partial' : 'failed'),
      openids,
      sent,
      failed,
      error: failed > 0 ? truncate(results.find((item) => !item.ok)?.error || '', 160) : '',
    }
    // 失败也记账本：5 分钟内不会重复尝试（避免重试风暴）。
    // 手工 dry-run 默认不写账本，免得把真实的 5 分钟去重窗口吃掉。
    if (writeLedger) writeJsonAtomic(stateFilePaths(stateDir).notify, nextLedger)
    return {
      attempted: true,
      skipped: false,
      reason: failed === 0 ? 'sent' : 'partial-failure',
      text,
      openids,
      results,
      ledger: nextLedger,
      ledgerPersisted: writeLedger,
    }
  } catch (error) {
    logger('warn', 'channel_notify_error', { from, to, error: truncate(errorText(error), 200) })
    return { ...base, reason: 'error', error: truncate(errorText(error), 200) }
  }
}

// ---------------------------------------------------------------------------
// 状态切换文案（保留）
// ---------------------------------------------------------------------------

export function stateLabel(state) {
  if (state === 'open') return '开放'
  if (state === 'closed') return '关闭'
  if (state === 'maintenance') return '维护'
  return String(state ?? '未知')
}

/**
 * 通知正文（≤ 400 字，带状态、窗口、下一步时间）。
 * 三种目标状态三种文案，避免「一条模板套所有」。
 */
export function buildNotificationText({
  from = '',
  to = '',
  atMs = Date.now(),
  window = DEFAULT_WINDOW,
  reason = '',
  nextOpenText = '',
  nextCloseText = '',
  untilText = '',
} = {}) {
  const clock = formatClockText(atMs)
  const lines = [`【通道状态】${from || '未知'} → ${to || '未知'}（${clock}）`, `窗口 ${window || DEFAULT_WINDOW}`]
  if (to === 'open') {
    lines.push(`从现在起开放${nextCloseText ? `，预计 ${nextCloseText} 关闭` : ''}`)
  } else if (to === 'closed') {
    lines.push(`下次开放 ${nextOpenText || '见窗口配置'}`)
  } else if (to === 'maintenance') {
    lines.push(`原因 ${reason || '未填写'}`)
    lines.push(`预计恢复 ${untilText || '待定'}`)
  } else {
    lines.push(`原因 ${reason || '未填写'}`)
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// CLI（状态切换预览，默认 dry-run；--send 才真发）
// ---------------------------------------------------------------------------

function argValue(argv, name) {
  const index = argv.indexOf(name)
  if (index < 0) return ''
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) return ''
  return String(value)
}

function hasFlag(argv, name) {
  return argv.includes(name)
}

function printHelp() {
  console.log([
    '通道状态通知（QQ 官方机器人 C2C）',
    '',
    '用法:',
    '  node official\\notify.mjs --from closed --to open [--dry-run]',
    '  node official\\notify.mjs --from open --to maintenance --reason "升级 8083" --until "2026-10-20T22:30:00+08:00" --dry-run',
    '  node official\\notify.mjs --from closed --to open --mock-fail [--write-ledger]',
    '  node official\\notify.mjs --from closed --to open --send     # 真推（QQ → 弹窗 → JSONL）',
    '',
    '默认 --dry-run（mock 传输）：只打印将要发送的文案与目标 owner，不获取 token、不联网、不写去重账本。',
    '真发（--send）走 sendWithFallback：QQ 主动私聊 → Windows 弹窗 → logs\\notify-failures.log。',
    '主动维护通知请用: node official\\notify-cli.mjs --kind start|end|test [--openid <id>] [--dry-run]',
    '',
    '选项: --state-dir <dir>  --config <file>  --at <ISO>  --window <08:00-01:00>',
    '      --next-open <MM-DD HH:MM>  --next-close <MM-DD HH:MM>  --until <MM-DD HH:MM>',
    '      --write-ledger（演练去重时才用：把本次写进 notify.json；真发自动写）',
    '退出码: 0 = 完成（即使 mock 失败）；2 = 参数错误。',
  ].join('\n'))
}

async function main() {
  const argv = process.argv.slice(2)
  if (hasFlag(argv, '--help') || hasFlag(argv, '-h')) {
    printHelp()
    return 0
  }
  const from = argValue(argv, '--from')
  const to = argValue(argv, '--to')
  if (!to) {
    console.error('缺少 --to（open|closed|maintenance）')
    return 2
  }
  if (!['open', 'closed', 'maintenance'].includes(to)) {
    console.error(`--to 只能是 open|closed|maintenance，当前: ${JSON.stringify(to)}`)
    return 2
  }
  const atText = argValue(argv, '--at')
  const atMs = atText ? Date.parse(atText) : Date.now()
  if (!Number.isFinite(atMs)) {
    console.error(`--at 不是合法时间: ${atText}`)
    return 2
  }
  const transport = hasFlag(argv, '--send')
    ? 'real'
    : hasFlag(argv, '--mock-fail')
      ? 'mock-fail'
      : 'mock-ok'
  const stateDir = argValue(argv, '--state-dir') || DEFAULT_STATE_DIR
  const configPath = argValue(argv, '--config') || DEFAULT_CONFIG
  const reason = argValue(argv, '--reason')
  const window = argValue(argv, '--window') || DEFAULT_WINDOW
  const nextOpenText = argValue(argv, '--next-open')
  const nextCloseText = argValue(argv, '--next-close')
  const untilText = argValue(argv, '--until')
  // 只有真发或显式 --write-ledger 才写去重账本；手工 dry-run 不占真实去重窗口。
  const writeLedger = transport === 'real' || hasFlag(argv, '--write-ledger')

  const events = []
  const result = await notifyTransition({
    stateDir,
    configPath,
    from,
    to,
    atMs,
    reason,
    window,
    nextOpenText,
    nextCloseText,
    untilText,
    transport,
    writeLedger,
    logger: (level, event, fields) => events.push({ level, event, fields }),
  })

  const preview = result.openids.length > 0 && result.text
    ? {
      url: `${resolveApiBase(loadNotifyConfig(configPath).sandbox)}/v2/users/<openid>/messages`,
      bodies: result.openids.map((openid) => ({
        openid: `${String(openid).slice(0, 4)}…${String(openid).slice(-4)}`,
        body: buildC2CBody(result.text),
      })),
    }
    : null

  console.log(JSON.stringify({
    cli: 'notify',
    transport: transport === 'real' ? 'real' : transport,
    from,
    to,
    at: formatShanghaiIso(atMs),
    attempted: result.attempted,
    skipped: result.skipped,
    reason: result.reason,
    ledgerPersisted: result.ledgerPersisted === true,
    ownerCount: result.openids.length,
    owners: result.openids.map((openid) => `${String(openid).slice(0, 4)}…${String(openid).slice(-4)}`),
    text: result.text,
    results: result.results.map((item) => ({
      openid: `${String(item.openid).slice(0, 4)}…${String(item.openid).slice(-4)}`,
      ok: item.ok,
      status: item.status ?? null,
      error: item.error ?? null,
      channels: item.channels ?? null,
    })),
    preview,
    ledger: result.ledger,
    events,
  }, null, 2))
  return 0
}

// 只有「直接执行本文件」才跑 CLI；被 bridge / gatekeeper import 时不执行。
const invokedDirectly = process.argv[1]
  && resolve(process.argv[1]).toLowerCase() === SELF_PATH.toLowerCase()

if (invokedDirectly) {
  try {
    const code = await main()
    if (code !== 0) process.exit(code)
  } catch (error) {
    console.error(`[notify] ${error?.message || error}`)
    process.exit(1)
  }
}
