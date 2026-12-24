#!/usr/bin/env node
// QQ 机器人通知可靠性离线自测（全 mock）
//
// 运行：node official\test-notify.mjs
// 原则：不联网、不发 QQ 消息、不弹窗、不写生产 state（只在 official\state\_notify-selftest\ 下建临时目录）。
// 覆盖：重试成功/全失败、200 但无 id 判失败、配额超额、fallback 顺序、
//       JSONL 账本、去重、不打印 token、CLI dry-run 等。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_MAX_PER_DAY,
  DEFAULT_MAX_TRANSITIONS_PER_DAY,
  appendNotifyFailure,
  buildMaintenanceEndText,
  buildMaintenanceStartText,
  buildNotifyContent,
  buildPopupScript,
  buildTestText,
  defaultFailureLogPath,
  maskOpenId,
  msgIdPrefix,
  normalizeNotifyKind,
  notifyTransition,
  quotaFilePath,
  readNotifyQuota,
  reserveQuota,
  sendActiveC2C,
  sendWindowsPopup,
  sendWithFallback,
  shouldNotify,
} from './notify.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, 'notify-cli.mjs')
const STATE_ROOT = join(HERE, 'state', '_notify-selftest')
const OPENID = '0123456789ABCDEF0123456789ABCDEF'
const TOKEN = 'TEST_TOKEN_SHOULD_NOT_LEAK_9f3a'
const APP_SECRET = 'TEST_APP_SECRET_SHOULD_NOT_LEAK_7c1d'
const MSG_ID = 'ROBOT1.0_TestMessageIdPrefixABCDEFGHIJKLMNOPQRSTUVWXYZ'

let caseNo = 0
let passed = 0
let failed = 0
let dirSeq = 0

async function test(name, fn) {
  caseNo += 1
  const label = `[${String(caseNo).padStart(2, '0')}] ${name}`
  try {
    await fn()
    passed += 1
    console.log(`PASS ${label}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${label}`)
    const message = String(error?.stack || error)
    for (const line of message.split('\n').slice(0, 12)) console.log(`     ${line}`)
  }
}

function freshDir(label) {
  dirSeq += 1
  const dir = join(STATE_ROOT, `${label}-${process.pid}-${dirSeq}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function writeMockConfig(stateDir, { sandbox = false, allowedOpenIds = [] } = {}) {
  const file = join(stateDir, 'config.mock.json')
  writeFileSync(file, JSON.stringify({
    appId: 'mock-app-id',
    appSecret: APP_SECRET,
    sandbox,
    allowedOpenIds,
  }, null, 2), 'utf8')
  return file
}

function writeOwner(stateDir, openid = OPENID) {
  writeFileSync(join(stateDir, 'owner.json'), JSON.stringify({ openid, claimedAt: 'test', via: 'test' }), 'utf8')
}

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function makeResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body ?? {})
    },
  }
}

function makeFetch(script) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: String(init.method || 'GET'),
      headers: init.headers || {},
      body: init.body ? JSON.parse(String(init.body)) : null,
    }
    calls.push(call)
    const step = typeof script === 'function' ? script(calls.length - 1, call) : script[calls.length - 1]
    if (!step) throw new Error(`mock fetch 调用次数超出预期（第 ${calls.length} 次）`)
    if (step.throw) throw step.throw
    return makeResponse(step.status ?? 200, step.body ?? {})
  }
  fetchImpl.calls = calls
  return fetchImpl
}

function makeTokenProvider(secret = TOKEN) {
  const stats = { calls: 0, forceRefresh: [] }
  return {
    stats,
    async get(options = {}) {
      stats.calls += 1
      stats.forceRefresh.push(Boolean(options.forceRefresh))
      return secret
    },
    snapshot() {
      return { hasToken: true, valid: true, expiresInSec: 3600, refreshes: 0, obtainedAt: Date.now() }
    },
  }
}

function makeLogger() {
  const events = []
  const logger = (level, event, fields) => {
    events.push({ level, event, fields: fields || {} })
  }
  logger.events = events
  logger.names = () => events.map((item) => item.event)
  return logger
}

function makeSleeps() {
  const sleeps = []
  return {
    sleeps,
    sleepImpl: async (ms) => {
      sleeps.push(ms)
    },
  }
}

function makePopup(result = { ok: true, channel: 'windows-popup', method: 'test', acknowledged: true }) {
  const calls = []
  const fn = async (options) => {
    calls.push(options)
    return typeof result === 'function' ? result(options) : result
  }
  fn.calls = calls
  return fn
}

function sendOptions(stateDir, configPath, overrides = {}) {
  const tokenProvider = overrides.tokenProvider || makeTokenProvider()
  const logger = overrides.logger || makeLogger()
  const sleeper = overrides.sleeper || makeSleeps()
  return {
    tokenProvider,
    logger,
    sleeper,
    options: {
      kind: 'test',
      stateDir,
      configPath,
      tokenProvider,
      logger,
      sleepImpl: sleeper.sleepImpl,
      timeoutMs: 5000,
      ...overrides.options,
    },
  }
}

// ---------------------------------------------------------------------------
// 1. 文案
// ---------------------------------------------------------------------------

await test('维护开始文案包含原因、恢复时间与「检修中」提示', () => {
  const text = buildMaintenanceStartText({ reason: '升级 8083', until: '22:00' })
  assert.ok(text.startsWith('【维护通知】'))
  assert.ok(text.includes('升级 8083'))
  assert.ok(text.includes('预计 22:00 恢复'))
  assert.ok(text.includes('检修中'))
})

await test('维护完成文案固定为「本鱼已恢复营业」', () => {
  assert.equal(buildMaintenanceEndText(), '【维护完成】本鱼已恢复营业，刚才耽误的现在补给你。')
})

await test('自测文案包含「通知自测」；start/end 别名归一化正确', () => {
  const text = buildTestText({ atMs: Date.parse('2026-10-20T21:30:00+08:00') })
  assert.ok(text.includes('【通知自测】'))
  assert.equal(normalizeNotifyKind('start'), 'maintenance_start')
  assert.equal(normalizeNotifyKind('end'), 'maintenance_end')
  assert.equal(normalizeNotifyKind('test'), 'test')
  assert.equal(normalizeNotifyKind('unknown'), 'general')
  const start = buildNotifyContent('start', { reason: '升级', until: '22:00' })
  assert.ok(start.includes('【维护通知】'))
  const end = buildNotifyContent('end')
  assert.equal(end, buildMaintenanceEndText())
})

// ---------------------------------------------------------------------------
// 2. 主动消息请求契约（不带 msg_id）
// ---------------------------------------------------------------------------

await test('主动私聊请求：body 只有 content/msg_type，URL/鉴权正确', async () => {
  const stateDir = freshDir('contract')
  const configPath = writeMockConfig(stateDir, { sandbox: false })
  const fetchImpl = makeFetch([{ status: 200, body: { id: MSG_ID } }])
  const { options, tokenProvider } = sendOptions(stateDir, configPath, { options: { fetchImpl } })
  const result = await sendActiveC2C(OPENID, '测试正文', options)
  assert.equal(result.ok, true)
  assert.equal(fetchImpl.calls.length, 1)
  const call = fetchImpl.calls[0]
  assert.equal(call.url, `https://api.sgroup.qq.com/v2/users/${OPENID}/messages`)
  assert.equal(call.method, 'POST')
  assert.deepEqual(Object.keys(call.body).sort(), ['content', 'msg_type'])
  assert.equal(call.body.content, '测试正文')
  assert.equal(call.body.msg_type, 0)
  assert.equal(call.body.msg_id, undefined)
  assert.equal(call.body.msg_seq, undefined)
  assert.equal(call.headers.authorization, `QQBot ${TOKEN}`)
  assert.equal(tokenProvider.stats.calls, 1)
})

await test('沙箱配置使用 sandbox.api.sgroup.qq.com', async () => {
  const stateDir = freshDir('sandbox')
  const configPath = writeMockConfig(stateDir, { sandbox: true })
  const fetchImpl = makeFetch([{ status: 200, body: { id: MSG_ID } }])
  const { options } = sendOptions(stateDir, configPath, { options: { fetchImpl } })
  await sendActiveC2C(OPENID, '沙箱正文', options)
  assert.ok(fetchImpl.calls[0].url.startsWith('https://sandbox.api.sgroup.qq.com/'))
})

// ---------------------------------------------------------------------------
// 3. 重试 / 成功判据
// ---------------------------------------------------------------------------

await test('测试消息成功：200 且含 id → ok/attempts/msgId 正确', async () => {
  const stateDir = freshDir('ok')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([{ status: 200, body: { id: MSG_ID } }])
  const { options, logger } = sendOptions(stateDir, configPath, { options: { fetchImpl } })
  const result = await sendActiveC2C(OPENID, '维护测试', options)
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 1)
  assert.equal(result.id, MSG_ID)
  assert.equal(result.lastError, '')
  assert.equal(result.httpStatus, 200)
  const sent = logger.events.find((item) => item.event === 'notify_sent')
  assert.ok(sent)
  assert.equal(sent.fields.kind, 'test')
  assert.equal(sent.fields.attempts, 1)
  assert.equal(sent.fields.msgIdPrefix, MSG_ID.slice(0, 12))
  assert.equal(sent.fields.msgId, undefined)
})

await test('HTTP 200 但响应没有 id → 判失败并重试满 3 次', async () => {
  const stateDir = freshDir('no-id')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([{ status: 200, body: {} }, { status: 200, body: { id: '' } }, { status: 200, body: { id: null } }])
  const sleeper = makeSleeps()
  const { options, logger } = sendOptions(stateDir, configPath, { options: { fetchImpl }, sleeper })
  const result = await sendActiveC2C(OPENID, '无 id', options)
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 3)
  assert.ok(result.lastError.includes('缺少 id'))
  assert.deepEqual(sleeper.sleeps, [1000, 3000])
  assert.ok(logger.names().includes('notify_failed'))
})

await test('HTTP 201 不算成功（成功判据是 200）', async () => {
  const stateDir = freshDir('status-201')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([{ status: 201, body: { id: MSG_ID } }])
  const { options } = sendOptions(stateDir, configPath, { options: { fetchImpl, retries: 1 } })
  const result = await sendActiveC2C(OPENID, '201', options)
  assert.equal(result.ok, false)
  assert.ok(result.lastError.includes('HTTP 201'))
})

await test('首次 500、第二次 200 → 重试成功（attempts=2，退避 1s）', async () => {
  const stateDir = freshDir('retry-ok')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([
    { status: 500, body: { code: 500, message: 'boom' } },
    { status: 200, body: { id: MSG_ID } },
  ])
  const sleeper = makeSleeps()
  const { options } = sendOptions(stateDir, configPath, { options: { fetchImpl }, sleeper })
  const result = await sendActiveC2C(OPENID, '重试成功', options)
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 2)
  assert.deepEqual(sleeper.sleeps, [1000])
})

await test('前两次 500、第三次 200 → attempts=3，退避 1s/3s', async () => {
  const stateDir = freshDir('retry-third')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([
    { status: 500, body: { code: 500 } },
    { status: 500, body: { code: 500 } },
    { status: 200, body: { id: MSG_ID } },
  ])
  const sleeper = makeSleeps()
  const { options } = sendOptions(stateDir, configPath, { options: { fetchImpl }, sleeper })
  const result = await sendActiveC2C(OPENID, '第三次成功', options)
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 3)
  assert.deepEqual(sleeper.sleeps, [1000, 3000])
})

await test('三次全 500 → ok=false，lastError 带 HTTP 500，记 notify_failed', async () => {
  const stateDir = freshDir('all-fail')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([
    { status: 500, body: { code: 500, message: 'boom' } },
    { status: 500, body: { code: 500, message: 'boom' } },
    { status: 500, body: { code: 500, message: 'boom' } },
  ])
  const sleeper = makeSleeps()
  const { options, logger } = sendOptions(stateDir, configPath, { options: { fetchImpl }, sleeper })
  const result = await sendActiveC2C(OPENID, '全失败', options)
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 3)
  assert.equal(result.id, null)
  assert.ok(result.lastError.includes('HTTP 500'))
  assert.deepEqual(sleeper.sleeps, [1000, 3000])
  const failedEvents = logger.events.filter((item) => item.event === 'notify_failed')
  assert.equal(failedEvents.length, 1)
  assert.equal(failedEvents[0].fields.attempts, 3)
  assert.ok(failedEvents[0].fields.lastError.includes('HTTP 500'))
})

await test('网络异常 → 重试 3 次后失败，lastError 标记网络错误', async () => {
  const stateDir = freshDir('network')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([
    { throw: new Error('ECONNRESET') },
    { throw: new Error('ECONNRESET') },
    { throw: new Error('ECONNRESET') },
  ])
  const { options } = sendOptions(stateDir, configPath, { options: { fetchImpl } })
  const result = await sendActiveC2C(OPENID, '网络异常', options)
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 3)
  assert.ok(result.lastError.includes('网络错误'))
})

await test('AbortError → lastError 标记超时，重试仍走满', async () => {
  const stateDir = freshDir('timeout')
  const configPath = writeMockConfig(stateDir)
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
  const fetchImpl = makeFetch([{ throw: abort }, { throw: abort }, { throw: abort }])
  const { options } = sendOptions(stateDir, configPath, { options: { fetchImpl } })
  const result = await sendActiveC2C(OPENID, '超时', options)
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 3)
  assert.ok(result.lastError.includes('超时'))
})

await test('token 获取失败同样被重试，最终 ok=false', async () => {
  const stateDir = freshDir('token-fail')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([{ status: 200, body: { id: MSG_ID } }])
  const brokenToken = {
    calls: 0,
    async get() {
      this.calls += 1
      throw new Error('token 服务不可用')
    },
  }
  const { options } = sendOptions(stateDir, configPath, { tokenProvider: brokenToken, options: { fetchImpl } })
  const result = await sendActiveC2C(OPENID, 'token 挂', options)
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 3)
  assert.equal(brokenToken.calls, 3)
  assert.equal(fetchImpl.calls.length, 0)
})

// ---------------------------------------------------------------------------
// 4. 配额
// ---------------------------------------------------------------------------

await test('配额耗尽：第 9 条不调 API，直接 quotaExceeded 并记 notify_quota_exceeded', async () => {
  const stateDir = freshDir('quota-full')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([
    { status: 200, body: { id: MSG_ID } },
    { status: 200, body: { id: MSG_ID } },
  ])
  const { options, logger } = sendOptions(stateDir, configPath, {
    options: { fetchImpl, maxPerDay: 1 },
  })
  const first = await sendActiveC2C(OPENID, '第一条', options)
  assert.equal(first.ok, true)
  const second = await sendActiveC2C(OPENID, '第二条', options)
  assert.equal(second.ok, false)
  assert.equal(second.quotaExceeded, true)
  assert.equal(second.attempts, 0)
  assert.equal(fetchImpl.calls.length, 1)
  assert.ok(logger.names().includes('notify_quota_exceeded'))
})

await test('配额文件形状为 {date,count,transitionCount}，并记录本次已用/上限', async () => {
  const stateDir = freshDir('quota-shape')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([{ status: 200, body: { id: MSG_ID } }])
  const { options } = sendOptions(stateDir, configPath, { options: { fetchImpl } })
  const result = await sendActiveC2C(OPENID, '计数', options)
  assert.equal(result.quota.bucket, 'maintenance')
  assert.equal(result.quota.used, 1)
  assert.equal(result.quota.max, DEFAULT_MAX_PER_DAY)
  assert.equal(result.quota.remaining, DEFAULT_MAX_PER_DAY - 1)
  const raw = readJsonFile(quotaFilePath(stateDir))
  assert.match(raw.date, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(raw.count, 1)
  assert.equal(raw.transitionCount, 0)
  assert.ok(raw.updatedAt)
})

await test('配额跨调用累计：连发 2 条后 count=2', async () => {
  const stateDir = freshDir('quota-count')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([
    { status: 200, body: { id: MSG_ID } },
    { status: 200, body: { id: MSG_ID } },
  ])
  const { options } = sendOptions(stateDir, configPath, { options: { fetchImpl, maxPerDay: 5 } })
  await sendActiveC2C(OPENID, '一', options)
  await sendActiveC2C(OPENID, '二', options)
  const quota = readNotifyQuota(stateDir)
  assert.equal(quota.count, 2)
  assert.equal(quota.transitionCount, 0)
})

await test('跨天重置：昨天/空日期的计数不占用今天配额', () => {
  const stateDir = freshDir('quota-reset')
  writeFileSync(quotaFilePath(stateDir), JSON.stringify({ date: '1900-01-01', count: 99, transitionCount: 99 }), 'utf8')
  const quota = readNotifyQuota(stateDir)
  assert.equal(quota.date === '1900-01-01', false)
  assert.equal(quota.count, 0)
  assert.equal(quota.transitionCount, 0)
  assert.equal(quota.reset, true)
  const reserved = reserveQuota({ stateDir, bucket: 'maintenance', maxPerDay: 8 })
  assert.equal(reserved.ok, true)
  assert.equal(reserved.used, 1)
})

await test('transition 独立计数：不占维护配额（维护 1/1 用满后切换仍可发）', async () => {
  const stateDir = freshDir('quota-buckets')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([
    { status: 200, body: { id: MSG_ID } },
    { status: 200, body: { id: MSG_ID } },
    { status: 200, body: { id: MSG_ID } },
  ])
  const { options } = sendOptions(stateDir, configPath, {
    options: { fetchImpl, maxPerDay: 1, maxTransitionPerDay: 3 },
  })
  const start = await sendActiveC2C(OPENID, '维护开始', { ...options, kind: 'start' })
  assert.equal(start.ok, true)
  assert.equal(start.quota.bucket, 'maintenance')
  const blocked = await sendActiveC2C(OPENID, '维护再发', { ...options, kind: 'test' })
  assert.equal(blocked.quotaExceeded, true)
  const transition = await sendActiveC2C(OPENID, '上线通知', { ...options, kind: 'transition' })
  assert.equal(transition.ok, true)
  assert.equal(transition.quota.bucket, 'transition')
  assert.equal(transition.quota.used, 1)
  assert.equal(transition.quota.max, 3)
  const quota = readNotifyQuota(stateDir)
  assert.equal(quota.count, 1)
  assert.equal(quota.transitionCount, 1)
})

await test('reserveQuota 返回值：used/max/remaining/written 与超额原因', () => {
  const stateDir = freshDir('quota-reserve')
  const first = reserveQuota({ stateDir, bucket: 'maintenance', maxPerDay: 2 })
  assert.equal(first.ok, true)
  assert.equal(first.used, 1)
  assert.equal(first.remaining, 1)
  assert.equal(first.written, true)
  const second = reserveQuota({ stateDir, bucket: 'maintenance', maxPerDay: 2 })
  assert.equal(second.ok, true)
  assert.equal(second.used, 2)
  const third = reserveQuota({ stateDir, bucket: 'maintenance', maxPerDay: 2 })
  assert.equal(third.ok, false)
  assert.equal(third.reason, 'quota-exceeded')
  assert.equal(third.used, 2)
  assert.equal(third.remaining, 0)
})

// ---------------------------------------------------------------------------
// 5. fallback 顺序
// ---------------------------------------------------------------------------

await test('fallback：QQ 成功时 delivered=true，不触发弹窗/JSONL', async () => {
  const stateDir = freshDir('fallback-qq')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([{ status: 200, body: { id: MSG_ID } }])
  const popupImpl = makePopup()
  const logger = makeLogger()
  const result = await sendWithFallback({
    kind: 'test',
    content: 'QQ 直接成功',
    openid: OPENID,
    stateDir,
    configPath,
    fetchImpl,
    tokenProvider: makeTokenProvider(),
    sleepImpl: makeSleeps().sleepImpl,
    popupImpl,
    logger,
  })
  assert.equal(result.delivered, true)
  assert.equal(result.channel, 'qq-c2c')
  assert.equal(result.primary, 'qq-c2c')
  assert.equal(result.msgId, MSG_ID)
  assert.equal(result.attempts, 1)
  assert.equal(popupImpl.calls.length, 0)
  assert.equal(result.channels.length, 1)
  assert.equal(result.channels[0].channel, 'qq-c2c')
  assert.equal(result.channels[0].ok, true)
})

await test('fallback：QQ 失败 → 弹窗成功，channels 顺序为 qq-c2c → windows-popup', async () => {
  const stateDir = freshDir('fallback-popup')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([
    { status: 500, body: { code: 500 } },
    { status: 500, body: { code: 500 } },
    { status: 500, body: { code: 500 } },
  ])
  const popupImpl = makePopup({ ok: true, channel: 'windows-popup', method: 'wscript', acknowledged: false })
  const logger = makeLogger()
  const result = await sendWithFallback({
    kind: 'start',
    content: 'QQ 挂了，弹窗兜底',
    openid: OPENID,
    stateDir,
    configPath,
    fetchImpl,
    tokenProvider: makeTokenProvider(),
    sleepImpl: makeSleeps().sleepImpl,
    popupImpl,
    logger,
  })
  assert.equal(result.delivered, true)
  assert.equal(result.channel, 'windows-popup')
  assert.equal(result.primary, 'windows-popup')
  assert.equal(result.fallback, true)
  assert.equal(popupImpl.calls.length, 1)
  assert.equal(popupImpl.calls[0].content, 'QQ 挂了，弹窗兜底')
  assert.deepEqual(result.channels.map((item) => item.channel), ['qq-c2c', 'windows-popup'])
  assert.equal(result.channels[0].ok, false)
  assert.equal(result.channels[1].ok, true)
})

await test('fallback：QQ 与弹窗都失败 → JSONL 账本 + delivered=false', async () => {
  const stateDir = freshDir('fallback-jsonl')
  const configPath = writeMockConfig(stateDir)
  const failureLogPath = join(stateDir, 'logs', 'notify-failures.log')
  const fetchImpl = makeFetch([
    { status: 500, body: { code: 500 } },
    { status: 500, body: { code: 500 } },
    { status: 500, body: { code: 500 } },
  ])
  const popupImpl = makePopup({ ok: false, channel: 'windows-popup', error: '弹窗不可用' })
  const logger = makeLogger()
  const result = await sendWithFallback({
    kind: 'end',
    content: '全通道失败',
    openid: OPENID,
    stateDir,
    configPath,
    failureLogPath,
    fetchImpl,
    tokenProvider: makeTokenProvider(),
    sleepImpl: makeSleeps().sleepImpl,
    popupImpl,
    logger,
  })
  assert.equal(result.delivered, false)
  assert.equal(result.channel, 'none')
  assert.deepEqual(result.channels.map((item) => item.channel), ['qq-c2c', 'windows-popup', 'jsonl'])
  assert.equal(result.channels[2].ok, true)
  assert.equal(existsSync(failureLogPath), true)
  const lines = readFileSync(failureLogPath, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  const record = JSON.parse(lines[0])
  assert.equal(record.delivered, false)
  assert.equal(record.kind, 'maintenance_end')
  assert.equal(record.contentPreview, '全通道失败')
  assert.equal(record.channels.length, 2)
  assert.ok(!JSON.stringify(record).includes(TOKEN))
  assert.ok(!JSON.stringify(record).includes(APP_SECRET))
  assert.ok(logger.names().includes('notify_all_channels_failed'))
})

await test('JSONL 追加：连续两次全失败写两行', async () => {
  const stateDir = freshDir('jsonl-append')
  const failureLogPath = join(stateDir, 'logs', 'notify-failures.log')
  for (const content of ['第一条', '第二条']) {
    appendNotifyFailure({
      stateDir,
      logPath: failureLogPath,
      kind: 'test',
      content,
      channels: [{ channel: 'qq-c2c', ok: false, error: 'HTTP 500' }],
      lastError: 'HTTP 500',
      target: OPENID,
    })
  }
  const lines = readFileSync(failureLogPath, 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  assert.equal(JSON.parse(lines[0]).contentPreview, '第一条')
  assert.equal(JSON.parse(lines[1]).contentPreview, '第二条')
})

await test('无 owner：QQ 通道 skip(no-owner)，弹窗仍会兜底', async () => {
  const stateDir = freshDir('no-owner')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([{ status: 200, body: { id: MSG_ID } }])
  const popupImpl = makePopup({ ok: true, channel: 'windows-popup', method: 'test' })
  const result = await sendWithFallback({
    kind: 'test',
    content: '没有 owner',
    stateDir,
    configPath,
    fetchImpl,
    tokenProvider: makeTokenProvider(),
    popupImpl,
    logger: makeLogger(),
  })
  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(result.delivered, true)
  assert.equal(result.channel, 'windows-popup')
  assert.equal(result.channels[0].channel, 'qq-c2c')
  assert.equal(result.channels[0].error, 'no-owner')
})

await test('dry-run：不联网、不弹窗、不写配额，channels 全 skip', async () => {
  const stateDir = freshDir('dry-run')
  const configPath = writeMockConfig(stateDir)
  const fetchImpl = makeFetch([{ status: 200, body: { id: MSG_ID } }])
  const popupImpl = makePopup()
  const tokenProvider = makeTokenProvider()
  const result = await sendWithFallback({
    kind: 'start',
    content: '演练内容',
    openid: OPENID,
    stateDir,
    configPath,
    fetchImpl,
    tokenProvider,
    popupImpl,
    dryRun: true,
    logger: makeLogger(),
  })
  assert.equal(result.dryRun, true)
  assert.equal(result.delivered, false)
  assert.equal(result.channel, 'dry-run')
  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(popupImpl.calls.length, 0)
  assert.equal(tokenProvider.stats.calls, 0)
  assert.equal(existsSync(quotaFilePath(stateDir)), false)
  assert.deepEqual(result.channels.map((item) => item.channel), ['qq-c2c', 'windows-popup', 'jsonl'])
  assert.ok(result.channels.every((item) => item.skipped === true))
})

await test('fallback：配额超额时跳过 QQ，直接弹窗兜底', async () => {
  const stateDir = freshDir('fallback-quota')
  const configPath = writeMockConfig(stateDir)
  const quota = readNotifyQuota(stateDir)
  writeFileSync(quotaFilePath(stateDir), JSON.stringify({
    date: quota.date,
    count: DEFAULT_MAX_PER_DAY,
    transitionCount: 0,
  }), 'utf8')
  const fetchImpl = makeFetch([{ status: 200, body: { id: MSG_ID } }])
  const popupImpl = makePopup({ ok: true, channel: 'windows-popup', method: 'test' })
  const result = await sendWithFallback({
    kind: 'start',
    content: '配额满了',
    openid: OPENID,
    stateDir,
    configPath,
    fetchImpl,
    tokenProvider: makeTokenProvider(),
    popupImpl,
    logger: makeLogger(),
  })
  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(result.delivered, true)
  assert.equal(result.channel, 'windows-popup')
  assert.equal(result.channels[0].quotaExceeded, true)
})

// ---------------------------------------------------------------------------
// 6. 去重
// ---------------------------------------------------------------------------

await test('去重：首次放行、5 分钟内重复拦截、超过 5 分钟放行、切换变化放行', () => {
  const now = Date.now()
  assert.equal(shouldNotify({ previous: null, next: { from: 'open', to: 'closed' }, nowMs: now }).ok, true)
  const previous = { from: 'open', to: 'closed', atMs: now - 60_000 }
  assert.equal(shouldNotify({ previous, next: { from: 'open', to: 'closed' }, nowMs: now }).ok, false)
  assert.equal(shouldNotify({ previous, next: { from: 'open', to: 'closed' }, nowMs: now }).reason, 'duplicate')
  assert.equal(shouldNotify({ previous, next: { from: 'open', to: 'closed' }, nowMs: now + 6 * 60_000 }).ok, true)
  assert.equal(shouldNotify({ previous, next: { from: 'closed', to: 'open' }, nowMs: now }).ok, true)
})

await test('notifyTransition mock-ok：不占配额、写去重账本 sent=1', async () => {
  const stateDir = freshDir('transition-mock')
  writeOwner(stateDir)
  const result = await notifyTransition({
    stateDir,
    configPath: join(HERE, 'config.official.json'),
    from: 'open',
    to: 'closed',
    atMs: Date.now(),
    transport: 'mock-ok',
    logger: makeLogger(),
  })
  assert.equal(result.attempted, true)
  assert.equal(result.skipped, false)
  assert.equal(result.results.length, 1)
  assert.equal(result.ledger.sent, 1)
  assert.equal(result.ledger.failed, 0)
  assert.equal(existsSync(quotaFilePath(stateDir)), false)
  const ledger = readJsonFile(join(stateDir, 'notify.json'))
  assert.equal(ledger.to, 'closed')
  assert.equal(ledger.status, 'sent')
})

await test('notifyTransition 5 分钟内同 (from→to) 只发一次', async () => {
  const stateDir = freshDir('transition-dedupe')
  writeOwner(stateDir)
  const atMs = Date.now()
  const first = await notifyTransition({
    stateDir,
    from: 'open',
    to: 'maintenance',
    atMs,
    transport: 'mock-ok',
    logger: makeLogger(),
  })
  assert.equal(first.attempted, true)
  const second = await notifyTransition({
    stateDir,
    from: 'open',
    to: 'maintenance',
    atMs: atMs + 1000,
    transport: 'mock-ok',
    logger: makeLogger(),
  })
  assert.equal(second.attempted, false)
  assert.equal(second.skipped, true)
  assert.equal(second.reason, 'duplicate')
  const ledger = readJsonFile(join(stateDir, 'notify.json'))
  assert.equal(ledger.sent, 1)
})

await test('notifyTransition mock-fail：账本 status=failed、failed=1', async () => {
  const stateDir = freshDir('transition-fail')
  writeOwner(stateDir)
  const result = await notifyTransition({
    stateDir,
    from: 'maintenance',
    to: 'open',
    atMs: Date.now(),
    transport: 'mock-fail',
    logger: makeLogger(),
  })
  assert.equal(result.ledger.status, 'failed')
  assert.equal(result.ledger.failed, 1)
  assert.equal(result.ledger.sent, 0)
})

await test('notifyTransition real：投递委托 received kind=transition 且带 fallback 结果', async () => {
  const stateDir = freshDir('transition-deliver')
  writeOwner(stateDir)
  const captured = []
  const deliver = async (options) => {
    captured.push(options)
    return {
      delivered: true,
      channel: 'qq-c2c',
      msgId: MSG_ID,
      attempts: 1,
      channels: [{ channel: 'qq-c2c', ok: true }],
    }
  }
  const logger = makeLogger()
  const configPath = join(stateDir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ appId: 'TEST_APP_ID', appSecret: APP_SECRET, allowedOpenIds: [] }), 'utf8')
  const result = await notifyTransition({
    stateDir,
    configPath,
    from: 'closed',
    to: 'open',
    atMs: Date.now(),
    transport: 'real',
    deliver,
    logger,
  })
  assert.equal(captured.length, 1)
  assert.equal(captured[0].kind, 'transition')
  assert.equal(captured[0].openid, OPENID)
  assert.ok(captured[0].content.includes('【通道状态】'))
  assert.equal(result.ledger.sent, 1)
  assert.equal(result.results[0].channels, 'qq-c2c:ok')
  assert.ok(logger.names().includes('channel_notify_sent'))
})

// ---------------------------------------------------------------------------
// 7. 脱敏 / 弹窗 / CLI
// ---------------------------------------------------------------------------

await test('msgId 与 openid 脱敏：前缀正确、不带完整值', () => {
  assert.equal(msgIdPrefix(MSG_ID, 12), MSG_ID.slice(0, 12))
  assert.equal(msgIdPrefix('short', 12), 'short')
  assert.ok(maskOpenId(OPENID).includes('…'))
  assert.equal(maskOpenId(OPENID).length, 9)
  assert.ok(!maskOpenId(OPENID).includes(OPENID.slice(4, 12)))
})

await test('弹窗脚本：WScript.Shell.Popup + 环境变量传文案（避免引号注入）', () => {
  const script = buildPopupScript({ seconds: 20 })
  assert.ok(script.includes('WScript.Shell'))
  assert.ok(script.includes('$env:DSH_NOTIFY_TEXT'))
  assert.ok(script.includes('$env:DSH_NOTIFY_TITLE'))
  assert.ok(script.includes(', 20,'))
  assert.ok(script.includes('POPUP_RESULT:'))
})

await test('sendWindowsPopup：非 Windows 安全返回，不抛异常', async () => {
  const result = await sendWindowsPopup({ content: 'x', platform: 'linux' })
  assert.equal(result.ok, false)
  assert.ok(result.error.includes('非 Windows'))
})

await test('sendWindowsPopup：spawn 失败也不抛异常（无界面会话安全）', async () => {
  const result = await sendWindowsPopup({
    content: '无界面会话',
    platform: 'win32',
    popupSeconds: 5,
    timeoutMs: 1000,
    spawnImpl: () => {
      throw new Error('spawn EPERM（模拟无界面会话）')
    },
    logger: makeLogger(),
  })
  assert.equal(result.ok, false)
  assert.ok(Array.isArray(result.attempts))
  assert.equal(result.attempts.length, 2)
})

await test('sendWindowsPopup：WScript 返回 1 → 视为已显示并记 notify_popup_sent', async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    process.nextTick(() => {
      child.stdout.emit('data', 'POPUP_RESULT:1\n')
      child.emit('close', 0)
    })
    return child
  }
  const logger = makeLogger()
  const result = await sendWindowsPopup({
    content: '弹窗显示',
    platform: 'win32',
    popupSeconds: 5,
    timeoutMs: 1000,
    spawnImpl: fakeSpawn,
    logger,
  })
  assert.equal(result.ok, true)
  assert.equal(result.method, 'wscript')
  assert.equal(result.acknowledged, true)
  assert.ok(logger.names().includes('notify_popup_sent'))
})

await test('不打印 token / AppSecret：日志、失败账本、结果 JSON 均不含密钥', async () => {
  const stateDir = freshDir('no-secret')
  const configPath = writeMockConfig(stateDir)
  const failureLogPath = join(stateDir, 'logs', 'notify-failures.log')
  const fetchImpl = makeFetch([
    { status: 500, body: { code: 500, message: 'boom' } },
    { status: 500, body: { code: 500, message: 'boom' } },
    { status: 500, body: { code: 500, message: 'boom' } },
  ])
  const logger = makeLogger()
  const result = await sendWithFallback({
    kind: 'test',
    content: '检查密钥泄漏',
    openid: OPENID,
    stateDir,
    configPath,
    failureLogPath,
    fetchImpl,
    tokenProvider: makeTokenProvider(),
    sleepImpl: makeSleeps().sleepImpl,
    popupImpl: makePopup({ ok: false, channel: 'windows-popup', error: 'no popup' }),
    logger,
  })
  const allLogs = JSON.stringify(logger.events)
  const resultJson = JSON.stringify(result)
  const failureJson = readFileSync(failureLogPath, 'utf8')
  for (const blob of [allLogs, resultJson, failureJson]) {
    assert.ok(!blob.includes(TOKEN), '日志/结果/账本不应包含 access_token')
    assert.ok(!blob.includes(APP_SECRET), '日志/结果/账本不应包含 appSecret')
    assert.ok(!blob.includes('QQBot '), '日志不应包含 Authorization 头')
  }
})

await test('CLI --dry-run：退出码 0、输出 RESULT_JSON、delivered=false、不写配额', () => {
  const stateDir = freshDir('cli-dry')
  const result = spawnSync(process.execPath, [
    CLI,
    '--kind', 'test',
    '--openid', OPENID,
    '--dry-run',
    '--state-dir', stateDir,
  ], { cwd: HERE, encoding: 'utf8', timeout: 30_000 })
  assert.equal(result.status, 0, result.stderr)
  const line = result.stdout.split(/\r?\n/).find((item) => item.startsWith('RESULT_JSON '))
  assert.ok(line, result.stdout)
  const payload = JSON.parse(line.slice('RESULT_JSON '.length))
  assert.equal(payload.mode, 'dry-run')
  assert.equal(payload.delivered, false)
  assert.equal(payload.channel, 'dry-run')
  assert.equal(payload.target.includes('…'), true)
  assert.equal(existsSync(quotaFilePath(stateDir)), false)
  assert.ok(!result.stdout.includes(TOKEN))
})

await test('CLI 缺少 --kind → 退出码 2；end 文案正确', () => {
  const bad = spawnSync(process.execPath, [CLI, '--dry-run'], { cwd: HERE, encoding: 'utf8', timeout: 30_000 })
  assert.equal(bad.status, 2)
  assert.ok(bad.stderr.includes('--kind') || bad.stdout.includes('--kind'))
  const stateDir = freshDir('cli-end')
  const end = spawnSync(process.execPath, [
    CLI,
    '--kind', 'end',
    '--openid', OPENID,
    '--dry-run',
    '--state-dir', stateDir,
  ], { cwd: HERE, encoding: 'utf8', timeout: 30_000 })
  assert.equal(end.status, 0, end.stderr)
  const line = end.stdout.split(/\r?\n/).find((item) => item.startsWith('RESULT_JSON '))
  const payload = JSON.parse(line.slice('RESULT_JSON '.length))
  assert.equal(payload.content, buildMaintenanceEndText())
})

await test('失败账本默认路径位于 official\\logs\\notify-failures.log', () => {
  const stateDir = freshDir('default-log')
  assert.equal(defaultFailureLogPath(stateDir), join(dirname(stateDir), 'logs', 'notify-failures.log'))
})

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

console.log('')
console.log(`合计 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
console.log(`临时 state 目录：${STATE_ROOT}`)
if (failed > 0) process.exit(1)
