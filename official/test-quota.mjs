#!/usr/bin/env node
// 每日 token 配额（quota.mjs）+ /quota 指令 + bridge 配额接线 的离线自测。
// 运行：node official\test-quota.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 原则：
//   - 纯函数与存储测试不碰生产 state（临时目录 / 内存 io 注入）；
//   - E2E 的模型端点用本进程内的 mock HTTP 服务（127.0.0.1 随机端口，共 1 个端口），
//     不连 QQ、不发消息、不重启任何进程；
//   - 所有临时目录在结束时删除。

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  QUOTA_DEFAULTS,
  QUOTA_SCOPES,
  QUOTA_TEXTS,
  QUOTA_VERSION,
  addUsage,
  blockedTextFor,
  checkQuota,
  createQuotaStore,
  emptyQuotaState,
  extractUsage,
  formatUsage,
  formatUsagePair,
  markWarned,
  nextResetMs,
  normalizeQuotaConfig,
  normalizeQuotaState,
  quotaDateOf,
  quotaLimitsFor,
  quotaRecordOf,
  resetAtText,
  resetIfNewDay,
  resetQuotaEntry,
  shanghaiIso,
  warnTextFor,
} from './quota.mjs'
import {
  COMMANDS,
  COMMANDS_VERSION,
  DENY_REPLY,
  OWNER_COMMANDS,
  PUBLIC_COMMANDS,
  formatHelp,
  handleCommand,
  listCommandsText,
  parseCommand,
} from './commands.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const PERSONA = join(HERE, '..', 'persona', 'system-prompt-official.txt')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-quota-'))
const OPENID = 'QUOTA_TEST_OPENID_0001'
const OTHER_OPENID = 'QUOTA_TEST_OTHER_0001'
const OWNER_OPENID = 'QUOTA_TEST_OWNER_0001'
const GROUP_ID = 'QUOTA_TEST_GROUP_0001'

// 固定时间点（避免结果随运行时刻漂移；文件日期断言用动态 quotaDateOf 兜住跨零点）
const T2230 = Date.parse('2026-10-20T22:30:00+08:00')
const T0030_NEXT = Date.parse('2026-10-21T00:30:00+08:00')
const RESET_NEXT = Date.parse('2026-10-21T00:00:00+08:00')

let caseNo = 0
let passed = 0
let failed = 0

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
    for (const line of message.split('\n').slice(0, 6)) console.log(`     ${line}`)
  }
}

function tempDir(name) {
  const dir = join(ROOT, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function runBridge(args, env = {}) {
  return spawnSync(process.execPath, [BRIDGE, ...args], {
    cwd: HERE,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    env: { ...process.env, ...env },
  })
}

// mock 服务跑在本进程里，spawnSync 会阻塞事件循环，E2E 必须用异步 spawn。
function runBridgeAsync(args, env = {}, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE, ...args], {
      cwd: HERE,
      windowsHide: true,
      env: { ...process.env, ...env },
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

// bridge 的 logger 会把事件同时打到 stdout，JSON 结果前面可能有若干行 [official]。
function parseQuotaTurn(result, label) {
  assert.equal(result.status, 0, `${label} 退出码应为 0，实际 ${result.status}；stderr=${String(result.stderr).slice(0, 400)}`)
  const text = String(result.stdout || '')
  const marker = text.indexOf('\n{\n')
  const jsonText = marker >= 0 ? text.slice(marker + 1) : text.slice(text.indexOf('{'))
  try {
    return JSON.parse(jsonText)
  } catch {
    throw new Error(`${label} 输出不是 JSON：${text.slice(-600)}`)
  }
}

function quotaFileOf(stateDir) {
  return join(stateDir, `quota-${quotaDateOf(Date.now())}.json`)
}

function readQuotaState(stateDir) {
  const file = quotaFileOf(stateDir)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

function writeQuotaState(stateDir, state) {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(quotaFileOf(stateDir), `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

// ---------------------------------------------------------------------------
// /quota 指令 harness：deps 用真实 quota.mjs 纯函数，state 在内存里
// ---------------------------------------------------------------------------

function makeQuotaHarness(text, options = {}) {
  const openid = options.openid || OPENID
  const ownerOpenId = options.ownerOpenId === undefined ? OWNER_OPENID : options.ownerOpenId
  let quota = normalizeQuotaConfig(options.quota)
  const state = options.state || emptyQuotaState(quotaDateOf(Date.now()))
  const calls = { reset: [] }

  const summary = (scope, key) => {
    const limits = quotaLimitsFor(quota, { scope, key, ownerOpenId })
    const check = checkQuota({ scope, key, limits, state, nowMs: Date.now() })
    return {
      ...check,
      enabled: quota.enabled,
      usedText: formatUsage(check.used),
      limitText: formatUsage(check.limit),
      remainingText: formatUsage(check.remaining),
      pairText: formatUsagePair(check.used, check.limit),
      perUserDailyText: formatUsage(quota.perUserDaily),
      perGroupDailyText: formatUsage(quota.perGroupDaily),
      warnAtRatio: quota.warnAtRatio,
      ownerExempt: quota.ownerExempt,
      exemptOpenIds: quota.exemptOpenIds.slice(),
      file: 'state\\quota-test.json',
    }
  }

  const deps = {
    quotaInfo: ({ scope = 'user', key = openid } = {}) => summary(scope, key),
    quotaReset: ({ scope = 'user', key = '' } = {}) => {
      calls.reset.push({ scope, key })
      const result = resetQuotaEntry({ scope, key, state })
      return {
        ok: true,
        before: result.before,
        beforeText: formatUsage(result.before),
        scope,
        key,
        file: 'state\\quota-test.json',
        removed: result.removed,
      }
    },
    quotaConfig: () => quota,
  }
  const auth = {
    isOwner: options.isOwner === true,
    isAllowed: options.isAllowed === true,
    claimEnabled: false,
    canBootstrapOwner: false,
  }
  const ctx = { text, parsed: parseCommand(text), openid, runtime: {}, auth, deps }
  return {
    ctx,
    state,
    calls,
    run: () => handleCommand(ctx),
  }
}

function makeMemoryState(entries = {}) {
  const state = emptyQuotaState(quotaDateOf(Date.now()))
  for (const [scope, key, tokens, requests] of entries) {
    const bucket = scope === 'group' ? state.groups : state.users
    bucket[key] = { tokens, requests: requests ?? 1, lastAt: '', warnedAt: '' }
  }
  return state
}

// ---------------------------------------------------------------------------
// mock 模型服务（1 个端口，E2E 共用）
// ---------------------------------------------------------------------------

const mock = {
  server: null,
  port: 0,
  count: 0,
  mode: 'total', // total | estimate | none
  bodies: [],
  reply: '本鱼在，慢慢说。',
}

function startMockServer() {
  return new Promise((resolve) => {
    mock.server = http.createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk) => { raw += chunk })
      request.on('end', () => {
        mock.count += 1
        mock.bodies.push(raw)
        let usage = { prompt_tokens: 800, completion_tokens: 200, total_tokens: 1000 }
        if (mock.mode === 'estimate') usage = { prompt_tokens: 700, completion_tokens: 300 }
        if (mock.mode === 'none') usage = {}
        const body = {
          id: 'mock-quota',
          object: 'chat.completion',
          model: 'mock-model',
          choices: [{ index: 0, message: { role: 'assistant', content: mock.reply }, finish_reason: 'stop' }],
          usage,
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(body))
      })
    })
    mock.server.listen(0, '127.0.0.1', () => {
      mock.port = mock.server.address().port
      resolve()
    })
  })
}

function resetMock(mode = 'total') {
  mock.count = 0
  mock.mode = mode
  mock.bodies = []
}

function writeQuotaConfig(name, quotaOverrides = {}) {
  const dir = tempDir(name)
  const config = {
    mode: 'official-c2c',
    appId: 'TEST_APP_ID',
    appSecret: 'TEST_SECRET_NOT_REAL',
    intents: ['C2C_MESSAGE_CREATE'],
    allowGroups: false,
    allowedOpenIds: [],
    emoji: { enabled: false, scope: 'off' },
    vision: { enabled: false, scope: 'off' },
    quota: {
      enabled: true,
      perUserDaily: 100000,
      perGroupDaily: 1000000,
      warnAtRatio: 0.9,
      ownerExempt: true,
      exemptOpenIds: [],
      ...quotaOverrides,
    },
    model: {
      baseURL: `http://127.0.0.1:${mock.port}/v1`,
      model: 'mock-model',
      apiKey: 'sk-local',
      maxTokens: 500,
      timeoutMs: 15_000,
      temperature: 0.5,
    },
    fallbackModel: {
      baseURL: `http://127.0.0.1:${mock.port}/v1/fallback`,
      model: 'mock-model',
      apiKey: 'sk-local',
      maxTokens: 500,
      timeoutMs: 15_000,
    },
    personaFile: PERSONA,
    personaLimitChars: 6000,
    sandbox: false,
    logDir: 'logs',
    rateLimitMsPerUser: 0,
    maxContextTurns: 6,
  }
  const file = join(dir, 'config.json')
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  mkdirSync(join(dir, 'state'), { recursive: true })
  return { dir, file, stateDir: join(dir, 'state'), logDir: join(dir, 'logs') }
}

function runQuotaTurn(env, openid = OPENID, text = '你好', extra = []) {
  return runBridgeAsync(['--quota-turn', openid, text, ...extra], {
    QQBOT_OFFICIAL_CONFIG: env.file,
    QQBOT_STATE_DIR: env.stateDir,
    QQBOT_GATEKEEPER_LOG: join(env.dir, 'gatekeeper.log'),
  })
}

// ===========================================================================
// A. 默认值 / 时间基准
// ===========================================================================

await test('QUOTA_DEFAULTS 与需求一致（100k/用户、1M/群、90%、owner 豁免）', () => {
  assert.equal(QUOTA_DEFAULTS.enabled, true)
  assert.equal(QUOTA_DEFAULTS.perUserDaily, 100000)
  assert.equal(QUOTA_DEFAULTS.perGroupDaily, 1000000)
  assert.equal(QUOTA_DEFAULTS.warnAtRatio, 0.9)
  assert.equal(QUOTA_DEFAULTS.ownerExempt, true)
  assert.deepEqual([...QUOTA_DEFAULTS.exemptOpenIds], [])
})

await test('QUOTA_VERSION 与维度常量', () => {
  assert.equal(QUOTA_VERSION, '1.0.0')
  assert.deepEqual([...QUOTA_SCOPES], ['user', 'group'])
})

await test('quotaDateOf：上海 22:30 属于当天', () => {
  assert.equal(quotaDateOf(T2230), '2026-10-20')
})

await test('quotaDateOf：UTC 16:30（上海次日 00:30）已进入次日', () => {
  assert.equal(quotaDateOf(Date.parse('2026-10-20T16:30:00Z')), '2026-10-21')
})

await test('quotaDateOf：上海 00:00 整点算当天', () => {
  assert.equal(quotaDateOf(Date.parse('2026-10-21T00:00:00+08:00')), '2026-10-21')
})

await test('resetAtText：22:30 → 明天 00:00 +08:00', () => {
  assert.equal(resetAtText(T2230), '2026-10-21T00:00:00+08:00')
})

await test('nextResetMs：等于次日 00:00 +08:00 的毫秒值', () => {
  assert.equal(nextResetMs(T2230), RESET_NEXT)
  assert.ok(nextResetMs(Date.parse('2026-10-21T00:00:00+08:00')) > Date.parse('2026-10-21T00:00:00+08:00'))
})

await test('resetAtText：正好 00:00 时返回“次日”而不是当天', () => {
  assert.equal(resetAtText(Date.parse('2026-10-21T00:00:00+08:00')), '2026-10-22T00:00:00+08:00')
})

await test('shanghaiIso：输出带 +08:00 的本地时间', () => {
  assert.equal(shanghaiIso(T2230), '2026-10-20T22:30:00+08:00')
})

// ===========================================================================
// B. 跨日重置
// ===========================================================================

await test('resetIfNewDay：同一天不重置（对象原样返回）', () => {
  const state = emptyQuotaState('2026-10-20')
  state.users.A = { tokens: 10, requests: 1, lastAt: '', warnedAt: '' }
  const result = resetIfNewDay(state, '2026-10-20')
  assert.equal(result.reset, false)
  assert.equal(result.state, state)
  assert.equal(result.state.users.A.tokens, 10)
})

await test('resetIfNewDay：跨日归零（users/groups 清空、日期更新）', () => {
  const state = emptyQuotaState('2026-10-20')
  state.users.A = { tokens: 90000, requests: 3, lastAt: '', warnedAt: 'x' }
  state.groups.G = { tokens: 500000, requests: 2, lastAt: '', warnedAt: '' }
  const result = resetIfNewDay(state, '2026-10-21')
  assert.equal(result.reset, true)
  assert.equal(result.from, '2026-10-20')
  assert.equal(result.to, '2026-10-21')
  assert.deepEqual(result.state.users, {})
  assert.deepEqual(result.state.groups, {})
  assert.equal(result.state.date, '2026-10-21')
  // 原对象不被就地清空
  assert.equal(state.users.A.tokens, 90000)
})

await test('resetIfNewDay：接受毫秒时间戳', () => {
  const state = emptyQuotaState('2026-10-20')
  const result = resetIfNewDay(state, T0030_NEXT)
  assert.equal(result.reset, true)
  assert.equal(result.state.date, '2026-10-21')
})

await test('normalizeQuotaState：文件日期与当前日期不符 → 归零', () => {
  const raw = { date: '2026-10-19', users: { A: { tokens: 5 } }, groups: {} }
  const state = normalizeQuotaState(raw, '2026-10-20')
  assert.equal(state.date, '2026-10-20')
  assert.deepEqual(state.users, {})
})

await test('normalizeQuotaState：日期一致时保留并归一化记录字段', () => {
  const raw = { date: '2026-10-20', users: { A: { tokens: '12', requests: 2, lastAt: 'x' } }, groups: {} }
  const state = normalizeQuotaState(raw, '2026-10-20')
  assert.equal(state.users.A.tokens, 12)
  assert.equal(state.users.A.requests, 2)
  assert.equal(state.users.A.warnedAt, '')
})

// ===========================================================================
// C. checkQuota
// ===========================================================================

await test('checkQuota：新账本 allowed=true、used=0、remaining=limit', () => {
  const state = emptyQuotaState('2026-10-20')
  const check = checkQuota({
    scope: 'user', key: OPENID, limits: { limit: 100000, warnAtRatio: 0.9 }, state, nowMs: T2230,
  })
  assert.equal(check.allowed, true)
  assert.equal(check.used, 0)
  assert.equal(check.limit, 100000)
  assert.equal(check.remaining, 100000)
  assert.equal(check.warn, false)
  assert.equal(check.requests, 0)
  assert.equal(check.exempt, false)
  assert.equal(check.resetAt, '2026-10-21T00:00:00+08:00')
})

await test('checkQuota：89999 不提示、90000 起提示（90% 阈值）', () => {
  const limits = { limit: 100000, warnAtRatio: 0.9 }
  const below = makeMemoryState([['user', OPENID, 89999]])
  assert.equal(checkQuota({ scope: 'user', key: OPENID, limits, state: below, nowMs: T2230 }).warn, false)
  const at = makeMemoryState([['user', OPENID, 90000]])
  assert.equal(checkQuota({ scope: 'user', key: OPENID, limits, state: at, nowMs: T2230 }).warn, true)
  const near = makeMemoryState([['user', OPENID, 99999]])
  assert.equal(checkQuota({ scope: 'user', key: OPENID, limits, state: near, nowMs: T2230 }).warn, true)
})

await test('checkQuota：用满 limit → allowed=false、remaining=0', () => {
  const state = makeMemoryState([['user', OPENID, 100000]])
  const check = checkQuota({ scope: 'user', key: OPENID, limits: { limit: 100000 }, state, nowMs: T2230 })
  assert.equal(check.allowed, false)
  assert.equal(check.remaining, 0)
  assert.equal(check.warn, true)
})

await test('checkQuota：超过 limit → allowed=false、remaining 不为负', () => {
  const state = makeMemoryState([['user', OPENID, 150000]])
  const check = checkQuota({ scope: 'user', key: OPENID, limits: { limit: 100000 }, state, nowMs: T2230 })
  assert.equal(check.allowed, false)
  assert.equal(check.remaining, 0)
})

await test('checkQuota：group 维度用 perGroupDaily（1M）', () => {
  const state = makeMemoryState([['group', GROUP_ID, 500000]])
  const check = checkQuota({
    scope: 'group',
    key: GROUP_ID,
    limits: { perGroupDaily: 1000000, perUserDaily: 100000 },
    state,
    nowMs: T2230,
  })
  assert.equal(check.limit, 1000000)
  assert.equal(check.used, 500000)
  assert.equal(check.allowed, true)
})

await test('checkQuota：limits 传数字也生效', () => {
  const state = makeMemoryState([['user', OPENID, 5]])
  const check = checkQuota({ scope: 'user', key: OPENID, limits: 10, state, nowMs: T2230 })
  assert.equal(check.limit, 10)
  assert.equal(check.allowed, true)
})

await test('checkQuota：warnAtRatio=0 时永不提示', () => {
  const state = makeMemoryState([['user', OPENID, 99999]])
  const check = checkQuota({ scope: 'user', key: OPENID, limits: { limit: 100000, warnAtRatio: 0 }, state, nowMs: T2230 })
  assert.equal(check.warn, false)
})

await test('checkQuota：limit<=0 视为不限（防御，不误杀聊天）', () => {
  const state = makeMemoryState([['user', OPENID, 999999]])
  const check = checkQuota({ scope: 'user', key: OPENID, limits: { limit: 0 }, state, nowMs: T2230 })
  assert.equal(check.allowed, true)
  assert.equal(check.warn, false)
})

await test('checkQuota：key 为空不崩溃，用量按 0 处理', () => {
  const check = checkQuota({ scope: 'user', key: '', limits: { limit: 100000 }, state: emptyQuotaState('2026-10-20'), nowMs: T2230 })
  assert.equal(check.used, 0)
  assert.equal(check.key, '')
  assert.equal(check.allowed, true)
})

// ===========================================================================
// D. 累加 / 提示标记 / 清零
// ===========================================================================

await test('addUsage：累加 tokens 与 requests，lastAt 为 +08:00', () => {
  const state = emptyQuotaState('2026-10-20')
  const first = addUsage({ scope: 'user', key: OPENID, tokens: 1200, state, nowMs: T2230 })
  assert.equal(first.added, 1200)
  assert.equal(first.tokens, 1200)
  assert.equal(first.requests, 1)
  assert.equal(first.lastAt, '2026-10-20T22:30:00+08:00')
  const second = addUsage({ scope: 'user', key: OPENID, tokens: 300, state, nowMs: T2230 })
  assert.equal(second.tokens, 1500)
  assert.equal(second.requests, 2)
  assert.equal(state.users[OPENID].tokens, 1500)
})

await test('addUsage：负数/NaN 按 0 累加，但请求数仍 +1', () => {
  const state = emptyQuotaState('2026-10-20')
  const result = addUsage({ scope: 'user', key: OPENID, tokens: -50, state, nowMs: T2230 })
  assert.equal(result.added, 0)
  assert.equal(result.tokens, 0)
  assert.equal(result.requests, 1)
  const nan = addUsage({ scope: 'user', key: OPENID, tokens: Number.NaN, state, nowMs: T2230 })
  assert.equal(nan.tokens, 0)
  assert.equal(nan.requests, 2)
})

await test('addUsage：用户之间、用户与群之间互不影响', () => {
  const state = emptyQuotaState('2026-10-20')
  addUsage({ scope: 'user', key: 'A', tokens: 5000, state, nowMs: T2230 })
  addUsage({ scope: 'group', key: 'G', tokens: 500000, state, nowMs: T2230 })
  addUsage({ scope: 'user', key: 'B', tokens: 7, state, nowMs: T2230 })
  assert.equal(state.users.A.tokens, 5000)
  assert.equal(state.users.B.tokens, 7)
  assert.equal(state.groups.G.tokens, 500000)
  assert.equal(state.users.G, undefined)
  assert.equal(state.groups.A, undefined)
})

await test('addUsage：state 缺失 / key 为空会报错（防止静默丢账）', () => {
  assert.throws(() => addUsage({ scope: 'user', key: OPENID, tokens: 1 }), /state/)
  assert.throws(() => addUsage({ scope: 'user', key: '', tokens: 1, state: emptyQuotaState('2026-10-20') }), /key/)
})

await test('markWarned：第一次 true 并写 warnedAt，第二次 false', () => {
  const state = emptyQuotaState('2026-10-20')
  addUsage({ scope: 'user', key: OPENID, tokens: 90000, state, nowMs: T2230 })
  assert.equal(markWarned({ scope: 'user', key: OPENID, state, nowMs: T2230 }), true)
  assert.equal(state.users[OPENID].warnedAt, '2026-10-20T22:30:00+08:00')
  assert.equal(markWarned({ scope: 'user', key: OPENID, state, nowMs: T2230 }), false)
  const check = checkQuota({ scope: 'user', key: OPENID, limits: { limit: 100000 }, state, nowMs: T2230 })
  assert.equal(check.warned, true)
})

await test('markWarned：未知记录也能标记（新建空记录）', () => {
  const state = emptyQuotaState('2026-10-20')
  assert.equal(markWarned({ scope: 'group', key: GROUP_ID, state, nowMs: T2230 }), true)
  assert.equal(state.groups[GROUP_ID].warnedAt.startsWith('2026-10-20T22:30:00'), true)
})

await test('resetQuotaEntry：清零已有记录并返回 before', () => {
  const state = makeMemoryState([['user', OPENID, 4321], ['group', GROUP_ID, 999]])
  const userReset = resetQuotaEntry({ scope: 'user', key: OPENID, state })
  assert.equal(userReset.removed, true)
  assert.equal(userReset.before, 4321)
  assert.equal(state.users[OPENID], undefined)
  const groupReset = resetQuotaEntry({ scope: 'group', key: GROUP_ID, state })
  assert.equal(groupReset.removed, true)
  assert.equal(groupReset.before, 999)
  assert.equal(state.groups[GROUP_ID], undefined)
})

await test('resetQuotaEntry：不存在的记录返回 removed=false、before=0', () => {
  const state = emptyQuotaState('2026-10-20')
  const result = resetQuotaEntry({ scope: 'user', key: 'NOPE', state })
  assert.equal(result.removed, false)
  assert.equal(result.before, 0)
})

// ===========================================================================
// E. 限额 / 豁免
// ===========================================================================

await test('quotaLimitsFor：用户 100k、群 1M，默认不豁免', () => {
  const settings = normalizeQuotaConfig(QUOTA_DEFAULTS)
  const user = quotaLimitsFor(settings, { scope: 'user', key: OPENID, ownerOpenId: OWNER_OPENID })
  assert.equal(user.limit, 100000)
  assert.equal(user.warnAtRatio, 0.9)
  assert.equal(user.exempt, false)
  const group = quotaLimitsFor(settings, { scope: 'group', key: GROUP_ID, ownerOpenId: OWNER_OPENID })
  assert.equal(group.limit, 1000000)
})

await test('quotaLimitsFor：owner 默认豁免（ownerExempt=true）', () => {
  const settings = normalizeQuotaConfig({ ownerExempt: true })
  const limits = quotaLimitsFor(settings, { scope: 'user', key: OWNER_OPENID, ownerOpenId: OWNER_OPENID })
  assert.equal(limits.exempt, true)
})

await test('quotaLimitsFor：ownerExempt=false 时 owner 不再豁免', () => {
  const settings = normalizeQuotaConfig({ ownerExempt: false })
  const limits = quotaLimitsFor(settings, { scope: 'user', key: OWNER_OPENID, ownerOpenId: OWNER_OPENID })
  assert.equal(limits.exempt, false)
})

await test('quotaLimitsFor：exemptOpenIds 命中即豁免，未命中不豁免', () => {
  const settings = normalizeQuotaConfig({ exemptOpenIds: ['FRIEND_1'] })
  assert.equal(quotaLimitsFor(settings, { scope: 'user', key: 'FRIEND_1', ownerOpenId: '' }).exempt, true)
  assert.equal(quotaLimitsFor(settings, { scope: 'user', key: 'FRIEND_2', ownerOpenId: '' }).exempt, false)
})

await test('checkQuota：豁免用户超限也 allowed、且不提示 warn', () => {
  const state = makeMemoryState([['user', OPENID, 200000]])
  const check = checkQuota({
    scope: 'user', key: OPENID, limits: { limit: 100000, warnAtRatio: 0.9, exempt: true }, state, nowMs: T2230,
  })
  assert.equal(check.allowed, true)
  assert.equal(check.exempt, true)
  assert.equal(check.warn, false)
  assert.equal(check.remaining, 0)
})

await test('normalizeQuotaConfig：缺省回退默认值；enabled=false 保留', () => {
  const defaults = normalizeQuotaConfig()
  assert.equal(defaults.perUserDaily, 100000)
  assert.equal(defaults.perGroupDaily, 1000000)
  assert.equal(defaults.warnAtRatio, 0.9)
  assert.equal(defaults.enabled, true)
  const disabled = normalizeQuotaConfig({ enabled: false })
  assert.equal(disabled.enabled, false)
})

await test('normalizeQuotaConfig：非法数字回退；ratio 夹到 [0,1]；名单去空去重', () => {
  const settings = normalizeQuotaConfig({
    perUserDaily: 'abc',
    perGroupDaily: -5,
    warnAtRatio: 1.5,
    exemptOpenIds: ['A', 'A', '', '  B  ', null],
  })
  assert.equal(settings.perUserDaily, 100000)
  assert.equal(settings.perGroupDaily, 1000000)
  assert.equal(settings.warnAtRatio, 1)
  assert.deepEqual(settings.exemptOpenIds, ['A', 'B'])
})

// ===========================================================================
// F. usage 提取（计数依据）
// ===========================================================================

await test('extractUsage：total_tokens 优先，不标记估算', () => {
  const usage = extractUsage({ prompt_tokens: 900, completion_tokens: 300, total_tokens: 1500 })
  assert.equal(usage.tokens, 1500)
  assert.equal(usage.estimated, false)
  assert.equal(usage.source, 'total_tokens')
})

await test('extractUsage：缺 total → prompt+completion 估算并标记 estimated', () => {
  const usage = extractUsage({ prompt_tokens: 700, completion_tokens: 300 })
  assert.equal(usage.tokens, 1000)
  assert.equal(usage.estimated, true)
  assert.equal(usage.source, 'prompt_plus_completion')
})

await test('extractUsage：只有 prompt_tokens 也能估算', () => {
  const usage = extractUsage({ prompt_tokens: 123 })
  assert.equal(usage.tokens, 123)
  assert.equal(usage.estimated, true)
})

await test('extractUsage：usage 为空 → tokens:0 + source:missing（不猜固定值）', () => {
  const usage = extractUsage({})
  assert.equal(usage.tokens, 0)
  assert.equal(usage.estimated, true)
  assert.equal(usage.source, 'missing')
})

await test('extractUsage：total_tokens=0 但有 prompt/completion → 走估算', () => {
  const usage = extractUsage({ total_tokens: 0, prompt_tokens: 600, completion_tokens: 100 })
  assert.equal(usage.tokens, 700)
  assert.equal(usage.estimated, true)
  assert.equal(usage.source, 'prompt_plus_completion')
})

await test('extractUsage：undefined/null 不抛错', () => {
  assert.equal(extractUsage(undefined).source, 'missing')
  assert.equal(extractUsage(null).tokens, 0)
})

await test('extractUsage：字符串数字也能识别', () => {
  const usage = extractUsage({ total_tokens: '1234' })
  assert.equal(usage.tokens, 1234)
  assert.equal(usage.estimated, false)
})

// ===========================================================================
// G. 文案与格式化
// ===========================================================================

await test('formatUsage：999/1000/12400/100k/1M/1.2M/非法值', () => {
  assert.equal(formatUsage(0), '0')
  assert.equal(formatUsage(999), '999')
  assert.equal(formatUsage(1000), '1k')
  assert.equal(formatUsage(12400), '12.4k')
  assert.equal(formatUsage(100000), '100k')
  assert.equal(formatUsage(1000000), '1M')
  assert.equal(formatUsage(1234567), '1.2M')
  assert.equal(formatUsage(-5), '0')
  assert.equal(formatUsage(Number.NaN), '0')
})

await test('formatUsagePair：12.4k / 100k', () => {
  assert.equal(formatUsagePair(12400, 100000), '12.4k / 100k')
  assert.equal(formatUsagePair(0, 1000000), '0 / 1M')
})

await test('blockedTextFor(user)：与需求原文一致', () => {
  const text = blockedTextFor('user', { used: 100000, limit: 100000 })
  assert.equal(text, '本鱼今天的白饭额度用完了（100k/100k token），明天 00:00 再给你续上')
  assert.equal(text, QUOTA_TEXTS.userBlocked.replace('{used}', '100k').replace('{limit}', '100k'))
})

await test('blockedTextFor(group)：按群维度区分文案（含“这个群”）', () => {
  const group = blockedTextFor('group', { used: 1000000, limit: 1000000 })
  assert.ok(group.includes('这个群'))
  assert.ok(group.includes('群友'))
  assert.notEqual(group, blockedTextFor('user', { used: 1000000, limit: 1000000 }))
  assert.equal(blockedTextFor('群聊', { used: 1, limit: 1 }).includes('这个群'), true)
})

await test('warnTextFor：与需求原文一致', () => {
  assert.equal(warnTextFor({ used: 90500, limit: 100000 }), '（本鱼今天的额度快见底了：90.5k/100k）')
})

await test('QUOTA_TEXTS 模板保留 {used}/{limit} 占位符', () => {
  for (const key of ['userBlocked', 'groupBlocked', 'warn']) {
    assert.ok(QUOTA_TEXTS[key].includes('{used}'), `${key} 缺 {used}`)
    assert.ok(QUOTA_TEXTS[key].includes('{limit}'), `${key} 缺 {limit}`)
  }
})

// ===========================================================================
// H. 存储（创建 / 落盘 / 重读 / 跨日 / 损坏 / 注入）
// ===========================================================================

await test('createQuotaStore：缺少 stateDir 直接报错', () => {
  assert.throws(() => createQuotaStore({}), /stateDir/)
})

await test('createQuotaStore：初始空账本，add 后落盘且形状正确', () => {
  const dir = tempDir('store-basic')
  const store = createQuotaStore({ stateDir: dir, now: () => T2230 })
  assert.deepEqual(store.state(), emptyQuotaState('2026-10-20'))
  store.add({ scope: 'user', key: OPENID, tokens: 1200 })
  const file = join(dir, 'quota-2026-10-20.json')
  assert.equal(existsSync(file), true)
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.date, '2026-10-20')
  assert.equal(saved.users[OPENID].tokens, 1200)
  assert.equal(saved.users[OPENID].requests, 1)
  assert.equal(saved.users[OPENID].lastAt, '2026-10-20T22:30:00+08:00')
  assert.deepEqual(saved.groups, {})
})

await test('createQuotaStore：新实例重读同文件（进程重启后不丢）', () => {
  const dir = tempDir('store-reload')
  const first = createQuotaStore({ stateDir: dir, now: () => T2230 })
  first.add({ scope: 'user', key: OPENID, tokens: 4321 })
  const second = createQuotaStore({ stateDir: dir, now: () => T2230 })
  assert.equal(second.state().users[OPENID].tokens, 4321)
  assert.equal(second.check({ scope: 'user', key: OPENID, limits: { limit: 100000 } }).used, 4321)
})

await test('createQuotaStore：跨日自动换账本（旧文件保留、新账本从 0 开始）', () => {
  const dir = tempDir('store-crossday')
  const clock = { now: T2230 }
  const store = createQuotaStore({ stateDir: dir, now: () => clock.now })
  store.add({ scope: 'user', key: OPENID, tokens: 5000 })
  assert.equal(store.file().endsWith('quota-2026-10-20.json'), true)
  clock.now = T0030_NEXT
  assert.deepEqual(store.state().users, {})
  assert.equal(store.file().endsWith('quota-2026-10-21.json'), true)
  store.add({ scope: 'user', key: OPENID, tokens: 700 })
  const nextFile = JSON.parse(readFileSync(join(dir, 'quota-2026-10-21.json'), 'utf8'))
  assert.equal(nextFile.users[OPENID].tokens, 700)
  const oldFile = JSON.parse(readFileSync(join(dir, 'quota-2026-10-20.json'), 'utf8'))
  assert.equal(oldFile.users[OPENID].tokens, 5000)
})

await test('createQuotaStore：损坏 JSON → 空账本 + lastError，不抛', () => {
  const dir = tempDir('store-corrupt')
  writeFileSync(join(dir, 'quota-2026-10-20.json'), '{not-json', 'utf8')
  const store = createQuotaStore({ stateDir: dir, now: () => T2230 })
  assert.deepEqual(store.state().users, {})
  assert.ok(store.lastError.includes('解析失败'))
})

await test('createQuotaStore：注入 io 时完全走内存（不落磁盘）', () => {
  const files = new Map()
  const io = {
    read: (file) => (files.has(file) ? files.get(file) : null),
    write: (file, text) => {
      files.set(file, text)
      return true
    },
  }
  const store = createQuotaStore({ stateDir: 'mem-quota', now: () => T2230, io })
  assert.equal(store.state().users[OPENID], undefined)
  store.add({ scope: 'user', key: OPENID, tokens: 10 })
  assert.equal(files.size, 1)
  const [file] = [...files.keys()]
  assert.ok(file.includes('quota-2026-10-20.json'))
  assert.equal(JSON.parse(files.get(file)).users[OPENID].tokens, 10)
  assert.equal(existsSync(join(ROOT, 'mem-quota')), false)
})

await test('createQuotaStore：reset 后落盘记录消失', () => {
  const dir = tempDir('store-reset')
  const store = createQuotaStore({ stateDir: dir, now: () => T2230 })
  store.add({ scope: 'group', key: GROUP_ID, tokens: 900 })
  const result = store.reset({ scope: 'group', key: GROUP_ID })
  assert.equal(result.removed, true)
  assert.equal(result.before, 900)
  const saved = JSON.parse(readFileSync(join(dir, 'quota-2026-10-20.json'), 'utf8'))
  assert.deepEqual(saved.groups, {})
})

await test('quotaRecordOf：读记录不影响账本；不存在返回 null', () => {
  const state = makeMemoryState([['user', OPENID, 88]])
  assert.equal(quotaRecordOf(state, 'user', OPENID).tokens, 88)
  assert.equal(quotaRecordOf(state, 'user', 'MISSING'), null)
  assert.equal(quotaRecordOf(state, 'group', OPENID), null)
})

// ===========================================================================
// I. /quota 指令（权限 + 文案）
// ===========================================================================

await test('/quota 已注册：版本 1.11.0、共 21 条、public、公开 9 条', () => {
  assert.equal(COMMANDS_VERSION, '1.15.0')
  assert.equal(COMMANDS.length, 21)
  assert.equal(COMMANDS.find((item) => item.name === 'quota').permission, 'public')
  assert.equal(PUBLIC_COMMANDS.length, 9)
  assert.ok(PUBLIC_COMMANDS.includes('quota'))
  assert.equal(OWNER_COMMANDS.includes('quota'), false)
})

await test('listCommandsText：含 quota 行、共 21 条、公开权限列', () => {
  const text = listCommandsText()
  assert.ok(text.includes('共 21 条'))
  assert.ok(text.includes('| quota |'))
  assert.ok(text.includes('/quota [openid]'))
  assert.ok(text.includes('| 公开 |'))
})

await test('formatHelp：public 看到 /quota 且仍隐藏 owner 指令', () => {
  const publicView = formatHelp()
  const ownerView = formatHelp({ audience: 'owner' })
  assert.ok(publicView.includes('/quota'))
  assert.ok(publicView.includes('普通用户可用 9 条'))
  assert.ok(!publicView.includes('/status'))
  assert.ok(ownerView.includes('共 21 条'))
  assert.ok(ownerView.includes('公开 9 条'))
})

await test('/quota 普通用户：只看自己，含用量与“明天 00:00 重置”', async () => {
  const harness = makeQuotaHarness('/quota')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(result.denied, undefined)
  assert.ok(result.reply.includes('今日 token 用量：0 / 100k'), result.reply)
  assert.ok(result.reply.includes('（剩余 100k，请求 0 次）'), result.reply)
  assert.ok(result.reply.includes('明天 00:00 重置'), result.reply)
  assert.ok(!result.reply.includes('openid='), '普通用户回复不应带 openid 字段')
  assert.ok(!result.reply.includes('限额'), '普通用户回复不应暴露配置明细')
})

await test('/quota 普通用户：已有用量时显示 used/limit 与请求数', async () => {
  const harness = makeQuotaHarness('/quota', { state: makeMemoryState([['user', OPENID, 5000, 2]]) })
  const result = await harness.run()
  assert.ok(result.reply.includes('5k / 100k'), result.reply)
  assert.ok(result.reply.includes('请求 2 次'), result.reply)
})

await test('/quota 普通用户查他人：拒绝且不返回任何用量', async () => {
  const harness = makeQuotaHarness(`/quota ${OTHER_OPENID}`)
  const result = await harness.run()
  assert.equal(result.reply, DENY_REPLY)
  assert.ok(!result.reply.includes(OTHER_OPENID))
})

await test('/quota 普通用户想清零：拒绝且不调用 quotaReset', async () => {
  const harness = makeQuotaHarness(`/quota reset ${OTHER_OPENID}`)
  const result = await harness.run()
  assert.equal(result.reply, DENY_REPLY)
  assert.equal(harness.calls.reset.length, 0)
})

await test('/quota owner 看自己：豁免、限额、文件、重置时间齐全', async () => {
  const harness = makeQuotaHarness('/quota', { isOwner: true, openid: OWNER_OPENID })
  const result = await harness.run()
  assert.equal(result.executed, true)
  for (const field of ['配额（用户', `openid=${OWNER_OPENID}`, '豁免 是', '限额 每用户 100k/日 | 每群 1M/日', '文件', '重置 ']) {
    assert.ok(result.reply.includes(field), `缺少 ${field}：${result.reply}`)
  }
})

await test('/quota owner 查他人：显示目标 openid、非豁免、用量', async () => {
  const harness = makeQuotaHarness(`/quota ${OTHER_OPENID}`, {
    isOwner: true,
    openid: OWNER_OPENID,
    state: makeMemoryState([['user', OTHER_OPENID, 12345, 3]]),
  })
  const result = await harness.run()
  assert.ok(result.reply.includes(`openid=${OTHER_OPENID}`), result.reply)
  assert.ok(result.reply.includes('豁免 否'), result.reply)
  assert.ok(result.reply.includes('12.3k / 100k'), result.reply)
  assert.ok(result.reply.includes('请求 3 次'), result.reply)
})

await test('/quota owner 清零他人：调用一次 reset、账本真的清零', async () => {
  const harness = makeQuotaHarness(`/quota reset ${OTHER_OPENID}`, {
    isOwner: true,
    openid: OWNER_OPENID,
    state: makeMemoryState([['user', OTHER_OPENID, 4321, 2]]),
  })
  const result = await harness.run()
  assert.equal(harness.calls.reset.length, 1)
  assert.deepEqual(harness.calls.reset[0], { scope: 'user', key: OTHER_OPENID })
  assert.ok(result.reply.includes(`已清零 user=${OTHER_OPENID}`), result.reply)
  assert.ok(result.reply.includes('4.3k → 0'), result.reply)
  assert.equal(harness.state.users[OTHER_OPENID], undefined)
})

await test('/quota owner 清零群：scope=group 生效', async () => {
  const harness = makeQuotaHarness(`/quota reset group ${GROUP_ID}`, {
    isOwner: true,
    openid: OWNER_OPENID,
    state: makeMemoryState([['group', GROUP_ID, 999000, 4]]),
  })
  const result = await harness.run()
  assert.deepEqual(harness.calls.reset[0], { scope: 'group', key: GROUP_ID })
  assert.equal(harness.state.groups[GROUP_ID], undefined)
  assert.ok(result.reply.includes('999k → 0'), result.reply)
})

await test('/quota owner 查看群维度：限额 1M + 双计说明', async () => {
  const harness = makeQuotaHarness(`/quota group ${GROUP_ID}`, {
    isOwner: true,
    openid: OWNER_OPENID,
    state: makeMemoryState([['group', GROUP_ID, 500000, 2]]),
  })
  const result = await harness.run()
  assert.ok(result.reply.includes('配额（群'), result.reply)
  assert.ok(result.reply.includes(`group_openid=${GROUP_ID}`), result.reply)
  assert.ok(result.reply.includes('0 / 1M') || result.reply.includes('500k / 1M'), result.reply)
  assert.ok(result.reply.includes('群聊 @ 事件已支持'), result.reply)
})

await test('/quota 配额关闭时：普通用户看到“未启用”但仍能看用量', async () => {
  const harness = makeQuotaHarness('/quota', {
    quota: { enabled: false },
    state: makeMemoryState([['user', OPENID, 100, 1]]),
  })
  const result = await harness.run()
  assert.ok(result.reply.includes('每日配额未启用'), result.reply)
  assert.ok(result.reply.includes('100 / 100k'), result.reply)
})

await test('/quota deps 缺失时优雅降级（不抛错）', async () => {
  const ctx = {
    text: '/quota',
    parsed: parseCommand('/quota'),
    openid: OPENID,
    runtime: {},
    auth: { isOwner: false, isAllowed: false },
    deps: {},
  }
  const result = await handleCommand(ctx)
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('配额模块未接入'))
})

// ===========================================================================
// J. bridge CLI（离线）
// ===========================================================================

await test('CLI --list-commands：exit 0、含 /quota 与共 21 条', () => {
  const result = runBridge(['--list-commands'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes('共 21 条'), result.stdout.slice(0, 200))
  assert.ok(result.stdout.includes('| quota |'))
  assert.ok(result.stdout.includes('/quota [openid]'))
})

await test('CLI --check-config：exit 0、打印配额与存储位置', () => {
  const result = runBridge(['--check-config'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes('配额: on'), result.stdout)
  assert.ok(result.stdout.includes('每用户 100k/日'), result.stdout)
  assert.ok(result.stdout.includes('每群 1M/日'), result.stdout)
  assert.ok(result.stdout.includes('配额存储:'), result.stdout)
  assert.ok(result.stdout.includes('次日 00:00 自动归零'), result.stdout)
})

await test('CLI --dry-run /quota：exit 0、回复含重置时间', () => {
  const dir = tempDir('cli-dryrun-state')
  const result = runBridge(['--dry-run', '--text', '/quota'], { QQBOT_STATE_DIR: dir })
  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(result.stdout)
  assert.equal(output.command, 'quota')
  assert.ok(output.reply.includes('明天 00:00 重置'), output.reply)
})

// ===========================================================================
// K. mock 端到端（1 个端口；伪造消息 → 正常/拦截/估算/群维度/豁免）
// ===========================================================================

await startMockServer()

await test('E2E：第一次正常回复并记录 usage（1000 token）', async () => {
  resetMock('total')
  const env = writeQuotaConfig('e2e-normal')
  const output = parseQuotaTurn(await runQuotaTurn(env), 'E2E normal')
  assert.equal(output.blocked, false)
  assert.equal(output.modelCalled, true)
  assert.equal(output.delta, 1000)
  assert.equal(output.usageEstimated, false)
  assert.equal(output.usageSource, 'total_tokens')
  assert.equal(output.usedAfter, 1000)
  assert.equal(output.reply, mock.reply)
  assert.equal(mock.count, 1, '第一次应产生 1 次上游请求')
  const state = readQuotaState(env.stateDir)
  assert.equal(state.users[OPENID].tokens, 1000)
  assert.equal(state.users[OPENID].requests, 1)
  console.log(`  E2E证据：第一次 mock 上游请求=${mock.count} 次；账本 tokens=${state.users[OPENID].tokens}`)
})

await test('E2E：写满 100k 后第二次被拦，且上游请求数保持 0 新增', async () => {
  resetMock('total')
  const env = writeQuotaConfig('e2e-block')
  const first = parseQuotaTurn(await runQuotaTurn(env), 'E2E block #1')
  assert.equal(first.usedAfter, 1000)
  const state = readQuotaState(env.stateDir)
  state.users[OPENID].tokens = 100000
  writeQuotaState(env.stateDir, state)

  const before = mock.count
  const second = parseQuotaTurn(await runQuotaTurn(env), 'E2E block #2')
  assert.equal(second.blocked, true)
  assert.equal(second.modelCalled, false)
  assert.equal(second.used, 100000)
  assert.equal(second.limit, 100000)
  assert.equal(second.remaining, 0)
  assert.equal(second.reply, '本鱼今天的白饭额度用完了（100k/100k token），明天 00:00 再给你续上')
  assert.equal(mock.count, before, `超额后不得再请求上游：拦截前 ${before} 次，拦截后 ${mock.count} 次`)
  assert.equal(mock.count, 1)
  console.log(`  E2E证据：命中 100k 后第二次被拦；mock 上游请求 拦截前=${before} → 拦截后=${mock.count}（新增 ${mock.count - before} 次）`)
  console.log(`  E2E证据：拦截文案=${second.reply}`)
})

await test('E2E：接近上限首次提示一次，第二次不再提示（warnedAt 落盘）', async () => {
  resetMock('total')
  const env = writeQuotaConfig('e2e-warn')
  const seeded = emptyQuotaState(quotaDateOf(Date.now()))
  seeded.users[OPENID] = { tokens: 89500, requests: 1, lastAt: '', warnedAt: '' }
  writeQuotaState(env.stateDir, seeded)

  const first = parseQuotaTurn(await runQuotaTurn(env), 'E2E warn #1')
  assert.equal(first.blocked, false)
  assert.equal(first.warnLine, '（本鱼今天的额度快见底了：90.5k/100k）')
  assert.ok(first.reply.endsWith(first.warnLine), first.reply)
  const saved = readQuotaState(env.stateDir)
  assert.ok(saved.users[OPENID].warnedAt.length > 0, 'warnedAt 应落盘')

  const second = parseQuotaTurn(await runQuotaTurn(env), 'E2E warn #2')
  assert.equal(second.warnLine, '')
  assert.equal(second.reply.includes('额度快见底'), false)
  assert.equal(mock.count, 2)
  console.log(`  E2E证据：首次接近上限提示=${first.warnLine}；第二次提示为空、回复不含提示；mock 请求=${mock.count} 次`)
})

await test('E2E：usage 缺 total_tokens → prompt+completion 估算并打标', async () => {
  resetMock('estimate')
  const env = writeQuotaConfig('e2e-estimate')
  const output = parseQuotaTurn(await runQuotaTurn(env), 'E2E estimate')
  assert.equal(output.delta, 1000)
  assert.equal(output.usageEstimated, true)
  assert.equal(output.usageSource, 'prompt_plus_completion')
  assert.equal(output.usedAfter, 1000)
})

await test('E2E：usage 完全缺失 → 不猜数、tokens 记 0、日志有 quota_usage_missing', async () => {
  resetMock('none')
  const env = writeQuotaConfig('e2e-missing')
  const output = parseQuotaTurn(await runQuotaTurn(env), 'E2E missing usage')
  assert.equal(output.usageSource, 'missing')
  assert.equal(output.delta, 0)
  assert.equal(output.usedAfter, 0)
  const logFile = join(env.logDir, `official-${quotaDateOf(Date.now())}.log`)
  const logText = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
  assert.ok(logText.includes('quota_usage_missing'), '日志应记录 quota_usage_missing')
  assert.ok(logText.includes('"usageEstimated":true'), '日志应标记 usageEstimated')
  assert.ok(logText.includes('"usage_estimated":true'), '日志应标记 usage_estimated（需求字面写法）')
})

await test('E2E：quota_usage 日志的数字未被脱敏（delta/used 可见）', async () => {
  resetMock('total')
  const env = writeQuotaConfig('e2e-log')
  parseQuotaTurn(await runQuotaTurn(env), 'E2E log')
  const logFile = join(env.logDir, `official-${quotaDateOf(Date.now())}.log`)
  const logText = readFileSync(logFile, 'utf8')
  const line = logText.split('\n').find((item) => item.includes('"event":"quota_usage"'))
  assert.ok(line, '应有 quota_usage 日志')
  const record = JSON.parse(line)
  assert.equal(record.delta, 1000)
  assert.equal(record.used, 1000)
  assert.equal(record.usageEstimated, false)
})

await test('E2E：群维度 --scope group 正常计数，写满 1M 后被拦（群文案）', async () => {
  resetMock('total')
  const env = writeQuotaConfig('e2e-group')
  const first = parseQuotaTurn(
    await runQuotaTurn(env, OPENID, '大家好', ['--scope', 'group', '--key', GROUP_ID]),
    'E2E group #1',
  )
  assert.equal(first.scope, 'group')
  assert.equal(first.key, GROUP_ID)
  assert.equal(first.limit, 1000000)
  assert.equal(first.blocked, false)
  const state = readQuotaState(env.stateDir)
  assert.equal(state.groups[GROUP_ID].tokens, 1000)

  state.groups[GROUP_ID].tokens = 1000000
  writeQuotaState(env.stateDir, state)
  const before = mock.count
  const second = parseQuotaTurn(
    await runQuotaTurn(env, OPENID, '大家好', ['--scope', 'group', '--key', GROUP_ID]),
    'E2E group #2',
  )
  assert.equal(second.blocked, true)
  assert.equal(second.reply, '本鱼这个群今天的白饭额度用完了（1M/1M token），明天 00:00 再给群友续上')
  assert.equal(mock.count, before)
  console.log(`  E2E证据：群维度写满 1M 后被拦；mock 请求 拦截前=${before} → 拦截后=${mock.count}（新增 0）`)
})

await test('E2E：owner 默认豁免（用量 200k 仍能正常回复）', async () => {
  resetMock('total')
  const env = writeQuotaConfig('e2e-owner')
  writeFileSync(join(env.stateDir, 'owner.json'), JSON.stringify({
    openid: OWNER_OPENID, claimedAt: '2026-10-20T21:20:00+08:00', via: 'test',
  }), 'utf8')
  const state = emptyQuotaState(quotaDateOf(Date.now()))
  state.users[OWNER_OPENID] = { tokens: 200000, requests: 5, lastAt: '', warnedAt: '' }
  writeQuotaState(env.stateDir, state)

  const output = parseQuotaTurn(await runQuotaTurn(env, OWNER_OPENID), 'E2E owner')
  assert.equal(output.blocked, false)
  assert.equal(output.exempt, true)
  assert.equal(output.modelCalled, true)
  assert.equal(mock.count, 1)
})

await test('E2E：quota.enabled=false 时不拦截也不计数', async () => {
  resetMock('total')
  const env = writeQuotaConfig('e2e-disabled', { enabled: false })
  const state = emptyQuotaState(quotaDateOf(Date.now()))
  state.users[OPENID] = { tokens: 100000, requests: 5, lastAt: '', warnedAt: '' }
  writeQuotaState(env.stateDir, state)

  const output = parseQuotaTurn(await runQuotaTurn(env), 'E2E disabled')
  assert.equal(output.quotaEnabled, false)
  assert.equal(output.blocked, false)
  assert.equal(output.modelCalled, true)
  const after = readQuotaState(env.stateDir)
  assert.equal(after.users[OPENID].tokens, 100000, '关闭时不应累加')
})

await test('接线顺序：handleC2C 里 quota 判定在 callModel 之前，记账在其后', () => {
  const source = readFileSync(BRIDGE, 'utf8')
  const start = source.indexOf('async function handleC2C(')
  assert.ok(start > 0)
  const end = source.indexOf('async function handleGroupMessage', start)
  assert.ok(end > start)
  const body = source.slice(start, end)
  const gateIndex = body.indexOf('checkQuota({')
  const blockedIndex = body.indexOf("'quota_blocked'")
  const callModelIndex = body.indexOf('await callModel({')
  const recordIndex = body.indexOf('recordQuotaUsage({')
  assert.ok(gateIndex > 0, 'handleC2C 应调用 checkQuota')
  assert.ok(blockedIndex > gateIndex, 'quota_blocked 日志应在判定之后')
  assert.ok(callModelIndex > blockedIndex, '拦截分支必须写在 callModel 之前')
  assert.ok(recordIndex > callModelIndex, '记账应发生在模型成功之后')
  assert.ok(body.indexOf('return', blockedIndex) > blockedIndex, '拦截分支必须 return（不调模型）')
})

await test('接线：/bench 也计配额（deps.bench 传入 recordUsage）', () => {
  const source = readFileSync(BRIDGE, 'utf8')
  assert.ok(source.includes('bench: () => runBench({'))
  assert.ok(source.includes('recordUsage: (usage) => recordQuotaUsage({'))
  assert.ok(source.includes("route: 'bench'"))
})

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------

if (mock.server) {
  await new Promise((resolve) => mock.server.close(resolve))
}
rmSync(ROOT, { recursive: true, force: true })

console.log(`合计 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)
