#!/usr/bin/env node
// QQ 官方机器人 · 记忆持久化离线自测（v0.3.3 / commands v1.11.0）。
// 运行：node official\test-memory.mjs
// 覆盖：
//   - config.memory 归一化与 --check-config 同源规则（默认/非法回落 warning）
//   - 历史文件格式 { openid, updatedAt, turns:[{role,content,ts}] }、safe(openid) 文件名
//   - 防抖写盘（假时钟：连续 3 轮只写 1 次）、flushAll、过期、损坏文件只 warn
//   - 群记忆文件 { groupOpenid, updatedAt, messages:[{openid,nickname,ts,text}] } 与上限
//   - /forget 权限与效果（自己 / 本群 / 全部；非 owner 的 /forget all 拒绝）
//   - 端到端：QQBOT_SELFTEST_EVENTS + mock 上游，模拟重启后请求体仍带历史轮数；
//     infinity 关闭时群消息不落盘；token 预算仍裁最旧轮。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULTS,
  MEMORY_DEFAULTS,
  buildHistoryRecord,
  createGroupMemoryPersistence,
  createHistoryPersistence,
  mergeConfig,
  resolveMemoryConfig,
  resolveMemoryDirs,
  safeMemoryId,
  trimHistoryForBudget,
  validateConfig,
} from './bridge.mjs'
import {
  INFINITY_DEFAULTS,
  createGroupMemoryStore,
  resolveInfinityConfig,
} from './infinity.mjs'
import {
  COMMANDS,
  COMMANDS_VERSION,
  DENY_REPLY,
  GROUP_DENY_REPLY,
  handleCommand,
  listCommandsText,
  parseCommand,
  resolveCommand,
} from './commands.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const PERSONA = join(HERE, '..', 'persona', 'system-prompt-official.txt')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-memory-'))
const TEST_TOKEN = 'TEST_ACCESS_TOKEN_NOT_REAL'

let caseNo = 0
let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  caseNo += 1
  const label = `[${String(caseNo).padStart(2, '0')}] ${name}`
  try {
    await fn()
    passed += 1
    console.log(`PASS ${label}`)
  } catch (error) {
    failed += 1
    failures.push(`${label}: ${error?.message || error}`)
    console.log(`FAIL ${label}\n     ${String(error?.message || error).split('\n')[0]}`)
  }
}

let dirNo = 0
function nextDir(name) {
  dirNo += 1
  const dir = join(ROOT, `${String(dirNo).padStart(2, '0')}-${String(name).replace(/[^\w-]/g, '_')}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function deepMerge(base, override) {
  if (Array.isArray(override)) return override.slice()
  if (override !== null && typeof override === 'object' && !Array.isArray(override)
    && base !== null && typeof base === 'object' && !Array.isArray(base)) {
    const out = { ...base }
    for (const key of Object.keys(override)) out[key] = deepMerge(base[key], override[key])
    return out
  }
  return override === undefined ? base : override
}

function fakeClock(start = Date.parse('2026-10-22T09:00:00+08:00')) {
  let now = start
  return {
    now: () => now,
    advance: (ms) => { now += ms },
  }
}

function fakeTimers() {
  let seq = 0
  const queue = new Map()
  return {
    setTimeoutFn: (fn, ms) => { seq += 1; queue.set(seq, { fn, ms }); return seq },
    clearTimeoutFn: (id) => { queue.delete(id) },
    runAll: () => {
      const items = [...queue.values()]
      queue.clear()
      for (const item of items) item.fn()
    },
    pending: () => queue.size,
  }
}

// ---------------------------------------------------------------------------
// mock：模型 / QQ API
// ---------------------------------------------------------------------------
const mock = {
  server: null,
  port: 0,
  modelRequests: [],
  apiRequests: [],
  reply: '本鱼的记忆测试回复。',
}

function startMockServer() {
  mock.server = http.createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch { body = null }
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      if (url.pathname.endsWith('/chat/completions')) {
        mock.modelRequests.push({ path: url.pathname, body })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          id: 'mock-chat',
          model: 'mock-model',
          choices: [{ index: 0, message: { role: 'assistant', content: mock.reply }, finish_reason: 'stop' }],
          usage: { total_tokens: 120, prompt_tokens: 80, completion_tokens: 40 },
        }))
        return
      }
      mock.apiRequests.push({ method: request.method, path: url.pathname, body })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: 'MOCK_MSG' }))
    })
  })
  return new Promise((resolve) => {
    mock.server.listen(0, '127.0.0.1', () => {
      mock.port = mock.server.address().port
      resolve(mock.port)
    })
  })
}

function resetMock() {
  mock.modelRequests = []
  mock.apiRequests = []
  mock.reply = '本鱼的记忆测试回复。'
}

const textMessages = (msgId) => mock.apiRequests
  .filter((item) => item.body?.msg_type === 0 && item.path.endsWith('/messages'))
  .filter((item) => (msgId === undefined ? true : item.body?.msg_id === msgId))

// ---------------------------------------------------------------------------
// bridge selftest harness（同一 dir 可跑多次 = 模拟重启）
// ---------------------------------------------------------------------------
function baseConfig() {
  return {
    mode: 'official-c2c',
    appId: 'TEST_APP_ID',
    appSecret: 'TEST_APP_SECRET',
    intents: ['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'],
    allowGroups: true,
    allowedOpenIds: [],
    allowedGroupIds: [],
    groupMaxContextTurns: 20,
    groupRateLimitMsPerMember: 0,
    groupRateLimitMsPerGroup: 0,
    emoji: { enabled: false, scope: 'off' },
    vision: { enabled: false, scope: 'off', model: 'deepseek-flash', maxTokens: 2000, maxImages: 2, maxBytes: 5242880, timeoutMs: 60000 },
    quota: { enabled: true, perUserDaily: 100000, perGroupDaily: 1000000, warnAtRatio: 0.9, ownerExempt: true, exemptOpenIds: [] },
    tts: { enabled: false, scope: 'cloud', provider: 'mimo', voice: 'mimo_default', format: 'mp3', maxChars: 200, perUserDaily: 0, timeoutMs: 20000, apiKeyFile: '' },
    replySplit: { enabled: false },
    infinity: {
      enabled: false,
      p: 0,
      perGroupPerMinute: 2,
      memberCooldownMs: 60000,
      memoryPerGroup: 200,
    },
    model: {
      baseURL: `http://127.0.0.1:${mock.port}/v1`,
      model: 'mock-model',
      apiKey: 'sk-local',
      maxTokens: 1000,
      timeoutMs: 20000,
      temperature: 0.7,
    },
    fallbackModel: {
      baseURL: `http://127.0.0.1:${mock.port}/v1/fallback`,
      model: 'mock-fallback',
      apiKey: 'sk-local',
      maxTokens: 1000,
      timeoutMs: 20000,
    },
    personaFile: PERSONA,
    personaLimitChars: 6000,
    sandbox: false,
    logDir: 'logs',
    rateLimitMsPerUser: 0,
    maxContextTurns: 20,
    contextTokenBudget: 65536,
  }
}

let runSeq = 0
async function runSelftest({ name = 'case', dir = null, events = [], config = {}, runtime = null, owner = 'OWNER_A' } = {}) {
  const base = dir || nextDir(name)
  const stateDir = join(base, 'state')
  mkdirSync(stateDir, { recursive: true })
  runSeq += 1
  const configPath = join(base, 'config.json')
  const eventsPath = join(base, `events-${runSeq}.json`)
  const gatekeeperPath = join(base, 'gatekeeper.log')
  writeJson(configPath, deepMerge(baseConfig(), config))
  writeJson(eventsPath, events)
  writeFileSync(gatekeeperPath, '[窗口内 00:00-24:00]\n', 'utf8')
  if (runtime) writeJson(join(stateDir, 'runtime.json'), runtime)
  if (owner) writeJson(join(stateDir, 'owner.json'), { openid: owner, claimedAt: '2026-10-22T00:00:00.000Z', via: 'test' })

  const env = {
    ...process.env,
    QQBOT_OFFICIAL_CONFIG: configPath,
    QQBOT_STATE_DIR: stateDir,
    QQBOT_GATEKEEPER_LOG: gatekeeperPath,
    QQBOT_API_BASE: `http://127.0.0.1:${mock.port}`,
    QQBOT_TEST_ACCESS_TOKEN: TEST_TOKEN,
    QQBOT_SELFTEST_EVENTS: eventsPath,
    QQBOT_COMMANDS: '',
    QQBOT_AVAILABILITY: '',
    QQBOT_CLAIM_TOKEN: '',
  }
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE], { cwd: HERE, windowsHide: true, env })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, 60000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
  return { ...result, dir: base, stateDir, logs: readLogs(stateDir) }
}

function readLogs(stateDir) {
  const logDir = join(stateDir, '..', 'logs')
  if (!existsSync(logDir)) return []
  const out = []
  for (const file of readdirSync(logDir)) {
    if (!file.startsWith('official-') || !file.endsWith('.log')) continue
    for (const line of readFileSync(join(logDir, file), 'utf8').split('\n')) {
      if (!line.trim()) continue
      try { out.push(JSON.parse(line)) } catch { /* 忽略半行 */ }
    }
  }
  return out
}

function assertChildOk(run, label) {
  assert.equal(run.status, 0, `${label} 子进程退出码应为 0，实际 ${run.status}；stderr=${String(run.stderr).slice(0, 500)}`)
}

function c2cEvent({ openid = 'OWNER_A', text = '你好', msgId = 'C2C_1' } = {}) {
  return {
    event: 'C2C_MESSAGE_CREATE',
    data: { id: msgId, content: text, timestamp: '2026-10-22T09:00:00+08:00', author: { user_openid: openid } },
  }
}

function groupAtEvent({ group = 'GROUP_A', member = 'USER_A', text = '@大肥鱼 你好', msgId = 'G_AT_1', nick = '小明' } = {}) {
  return {
    event: 'GROUP_AT_MESSAGE_CREATE',
    data: {
      id: msgId,
      group_openid: group,
      content: text,
      timestamp: '2026-10-22T09:00:00+08:00',
      author: { member_openid: member, username: nick },
    },
  }
}

function groupFullEvent({ group = 'GROUP_A', member = 'USER_B', text = '群里随便聊聊', msgId = 'G_FULL_1', nick = '小红' } = {}) {
  return {
    event: 'GROUP_MESSAGE_CREATE',
    data: {
      id: msgId,
      group_openid: group,
      content: text,
      timestamp: '2026-10-22T09:00:00+08:00',
      author: { member_openid: member, username: nick },
    },
  }
}

function historyFileOf(dir, openid) {
  return join(dir, 'state', 'history', `${safeMemoryId(openid)}.json`)
}

function groupFileOf(dir, groupOpenid) {
  return join(dir, 'state', 'groupmem', `${safeMemoryId(groupOpenid)}.json`)
}

// ---------------------------------------------------------------------------
// 指令 mock ctx（只测 /forget 权限与副作用，不 import bridge）
// ---------------------------------------------------------------------------
function makeForgetCtx(text, { channel = 'c2c', isOwner = false, isAllowed = false, isGroupAdmin = false, groupOpenid = '', deps = {} } = {}) {
  return {
    text,
    parsed: parseCommand(text),
    openid: channel === 'group' ? 'MEMBER_A' : 'OWNER_A',
    channel,
    groupOpenid: channel === 'group' ? (groupOpenid || 'GROUP_A') : '',
    contextKey: channel === 'group' ? `group:${groupOpenid || 'GROUP_A'}:MEMBER_A` : 'OWNER_A',
    runtime: {},
    auth: { isOwner, isAllowed, isGroupAdmin, claimEnabled: false, canBootstrapOwner: false },
    deps: { redact: (value) => value, logEvent: () => {}, ...deps },
  }
}

// ---------------------------------------------------------------------------
await startMockServer()

console.log('== 1. 配置与文件名 ==')

await test('MEMORY_DEFAULTS：默认开启、目录/轮数/30 分钟/1500ms 防抖', () => {
  assert.equal(MEMORY_DEFAULTS.persist, true)
  assert.equal(MEMORY_DEFAULTS.dir, 'state\\history')
  assert.equal(MEMORY_DEFAULTS.groupDir, 'state\\groupmem')
  assert.equal(MEMORY_DEFAULTS.maxTurns, 20)
  assert.equal(MEMORY_DEFAULTS.idleExpireMs, 1800000)
  assert.equal(MEMORY_DEFAULTS.flushDebounceMs, 1500)
  const { config, warnings } = resolveMemoryConfig({})
  assert.deepEqual(config, MEMORY_DEFAULTS)
  assert.deepEqual(warnings, [])
})

await test('resolveMemoryConfig：非法值回落默认并给 warning（不抛错）', () => {
  const { config, warnings } = resolveMemoryConfig({
    memory: { persist: 'yes', dir: '', groupDir: 42, maxTurns: 999, idleExpireMs: -1, flushDebounceMs: 'x' },
  })
  assert.equal(config.persist, true)
  assert.equal(config.dir, MEMORY_DEFAULTS.dir)
  assert.equal(config.groupDir, MEMORY_DEFAULTS.groupDir)
  assert.equal(config.maxTurns, 20)
  assert.equal(config.idleExpireMs, 1800000)
  assert.equal(config.flushDebounceMs, 1500)
  assert.ok(warnings.length >= 5, `应有 ≥5 条 warning，实际 ${warnings.length}: ${warnings.join(' | ')}`)
})

await test('validateConfig：memory 非法只给 warning、不产生 problem', () => {
  const persona = { ok: true, text: '仅私聊 不站队 简体 不复述', chars: 20, limit: 6000, file: PERSONA }
  const source = mergeConfig(DEFAULTS, {
    intents: ['C2C_MESSAGE_CREATE'],
    memory: { persist: 'on', maxTurns: 0 },
  })
  const result = validateConfig(source, persona)
  assert.equal(result.problems.length, 0, `不应有 problem：${result.problems.join(' | ')}`)
  assert.ok(result.warnings.some((item) => item.includes('memory.persist')), result.warnings.join(' | '))
  assert.ok(result.warnings.some((item) => item.includes('memory.maxTurns')), result.warnings.join(' | '))
})

await test('safeMemoryId：十六进制 openid 原样；:/\\ 等替换为 _；空值给 _', () => {
  assert.equal(safeMemoryId('A1B2C3D4E5F6'), 'A1B2C3D4E5F6')
  assert.equal(safeMemoryId('group:GROUP_A:USER_A'), 'group_GROUP_A_USER_A')
  assert.equal(safeMemoryId('a/b\\c d'), 'a_b_c_d')
  assert.equal(safeMemoryId(''), '_')
  const dirs = resolveMemoryDirs({ dir: 'state\\history', groupDir: 'state\\groupmem' })
  assert.ok(dirs.historyDir.endsWith(join('state', 'history')), dirs.historyDir)
  assert.ok(dirs.groupDir.endsWith(join('state', 'groupmem')), dirs.groupDir)
})

console.log('== 2. 历史文件：格式 / 防抖 / 过期 / 损坏 ==')

await test('buildHistoryRecord：{openid,updatedAt,turns[{role,content,ts}]}，按 maxTurns 截最近轮', () => {
  const now = Date.parse('2026-10-22T09:00:00+08:00')
  const messages = []
  for (let i = 0; i < 30; i += 1) {
    messages.push({ role: 'user', content: `问${i}`, ts: now + i }, { role: 'assistant', content: `答${i}`, ts: now + i })
  }
  const record = buildHistoryRecord('OPENID_X', messages, { maxTurns: 2, nowMs: now })
  assert.equal(record.openid, 'OPENID_X')
  assert.equal(record.updatedAt, new Date(now).toISOString())
  assert.equal(record.turns.length, 4, 'maxTurns=2 → 最多 4 条消息')
  assert.deepEqual(record.turns.map((item) => item.role), ['user', 'assistant', 'user', 'assistant'])
  assert.equal(record.turns.at(-1).content, '答29')
  assert.equal(typeof record.turns[0].ts, 'number')
})

await test('写盘→重建持久化实例→读回（同一目录），文件格式符合约定', () => {
  const dir = nextDir('history-roundtrip')
  const clock = fakeClock()
  const first = createHistoryPersistence({ dir, idleExpireMs: 1800000, maxTurns: 20, flushDebounceMs: 0, now: clock.now })
  first.save('OPENID_1', [
    { role: 'user', content: '第一问', ts: clock.now() },
    { role: 'assistant', content: '第一答', ts: clock.now() },
  ])
  const file = first.fileOf('OPENID_1')
  assert.ok(existsSync(file), '历史文件应已写入')
  const parsed = readJson(file)
  assert.equal(parsed.openid, 'OPENID_1')
  assert.ok(Number.isFinite(Date.parse(parsed.updatedAt)))
  assert.equal(parsed.turns.length, 2)
  assert.equal(parsed.turns[0].role, 'user')
  assert.equal(parsed.turns[0].content, '第一问')

  const second = createHistoryPersistence({ dir, idleExpireMs: 1800000, maxTurns: 20, flushDebounceMs: 1500, now: clock.now })
  const loaded = second.load('OPENID_1')
  assert.deepEqual(loaded.messages.map((item) => item.content), ['第一问', '第一答'])
})

await test('动态重新 import bridge 模块后仍能读回（模拟重启，新模块实例）', async () => {
  const dir = nextDir('history-reimport')
  const clock = fakeClock()
  const first = createHistoryPersistence({ dir, flushDebounceMs: 0, now: clock.now })
  first.save('REIMPORT_ID', [{ role: 'user', content: '旧记忆', ts: clock.now() }])
  const url = new URL('./bridge.mjs', import.meta.url)
  url.searchParams.set('memory-reimport', String(Date.now()))
  const fresh = await import(url.href)
  const second = fresh.createHistoryPersistence({ dir, flushDebounceMs: 1500, now: clock.now })
  const loaded = second.load('REIMPORT_ID')
  assert.equal(loaded.messages.length, 1)
  assert.equal(loaded.messages[0].content, '旧记忆')
})

await test('防抖（假时钟）：连续 3 轮 save 只写 1 次盘，flushAll 兜底', () => {
  const dir = nextDir('history-debounce')
  const clock = fakeClock()
  const timers = fakeTimers()
  const writes = []
  const store = createHistoryPersistence({
    dir,
    flushDebounceMs: 1500,
    now: clock.now,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    writeJson: (file, value) => { writes.push({ file, value }); return true },
    log: () => {},
  })
  store.save('D1', [{ role: 'user', content: '第1轮' }])
  clock.advance(100)
  store.save('D1', [{ role: 'user', content: '第1轮' }, { role: 'user', content: '第2轮' }])
  clock.advance(100)
  store.save('D1', [{ role: 'user', content: '第1轮' }, { role: 'user', content: '第2轮' }, { role: 'user', content: '第3轮' }])
  assert.equal(writes.length, 0, '防抖窗口内不应写盘')
  assert.equal(timers.pending(), 1, '连续 save 应只保留 1 个定时器')
  timers.runAll()
  assert.equal(writes.length, 1, `3 轮应合并为 1 次写盘，实际 ${writes.length}`)
  assert.equal(writes[0].value.turns.length, 3, '最后一次内容应包含全部 3 轮的消息')
  assert.equal(store.flushAll(), 0, '定时器触发后队列应为空')
})

await test('过期：updatedAt 超 30 分钟 → load 按空处理，但文件保留', () => {
  const dir = nextDir('history-expired')
  const old = Date.parse('2026-10-22T09:00:00+08:00')
  const now = old + 31 * 60 * 1000
  writeJson(join(dir, 'OLD_ID.json'), buildHistoryRecord('OLD_ID', [
    { role: 'user', content: '很旧的话' },
    { role: 'assistant', content: '很旧的答' },
  ], { nowMs: old }))
  const store = createHistoryPersistence({ dir, idleExpireMs: 1800000, now: () => now })
  const loaded = store.load('OLD_ID')
  assert.equal(loaded.messages.length, 0)
  assert.equal(loaded.reason, 'expired')
  assert.ok(existsSync(join(dir, 'OLD_ID.json')), '过期只忽略、不删除文件')
})

await test('损坏文件：JSON 解析失败 → 空结果 + history_load_failed warn，不崩', () => {
  const dir = nextDir('history-corrupt')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'BROKEN.json'), '{ 这不是 json', 'utf8')
  const warnings = []
  const store = createHistoryPersistence({
    dir,
    now: () => Date.now(),
    log: (level, event, fields) => warnings.push({ level, event, fields }),
  })
  const loaded = store.load('BROKEN')
  assert.deepEqual(loaded.messages, [])
  assert.equal(loaded.reason, 'invalid')
  assert.ok(warnings.some((item) => item.event === 'history_load_failed' && item.level === 'warn'), JSON.stringify(warnings))
  assert.ok(!JSON.stringify(warnings).includes('这不是 json'), 'warn 不应包含文件正文')
})

await test('损坏文件：JSON 合法但结构不对（turns 不是数组）→ warn shape', () => {
  const dir = nextDir('history-shape')
  writeJson(join(dir, 'SHAPE.json'), { openid: 'SHAPE', turns: 'oops' })
  const warnings = []
  const store = createHistoryPersistence({ dir, log: (level, event) => warnings.push({ level, event }) })
  assert.deepEqual(store.load('SHAPE').messages, [])
  assert.ok(warnings.some((item) => item.event === 'history_load_failed'), JSON.stringify(warnings))
})

await test('载入后仍受 token 预算约束：超预算丢最旧轮、保留最近', () => {
  const dir = nextDir('history-budget')
  const messages = []
  for (let i = 0; i < 10; i += 1) {
    messages.push({ role: 'user', content: '很长的历史问题'.repeat(8) }, { role: 'assistant', content: '很长的历史回答'.repeat(8) })
  }
  const store = createHistoryPersistence({ dir, flushDebounceMs: 0, maxTurns: 20 })
  store.save('BUDGET', messages)
  const loaded = store.load('BUDGET')
  assert.equal(loaded.messages.length, 20)
  const plan = trimHistoryForBudget({
    history: loaded.messages,
    userMessage: { role: 'user', content: '本轮问题' },
    budget: 400,
    maxTurns: 20,
  })
  assert.ok(plan.trimmed, '应触发预算裁剪')
  assert.ok(plan.history.length < loaded.messages.length)
  assert.ok(plan.droppedTurns > 0)
})

console.log('== 3. 群记忆文件 ==')

await test('群记忆 roundtrip：文件 {groupOpenid,updatedAt,messages[{openid,nickname,ts,text}]}，上限生效', () => {
  const dir = nextDir('groupmem-roundtrip')
  const clock = fakeClock()
  const store = createGroupMemoryPersistence({ dir, limit: 3, flushDebounceMs: 0, now: clock.now })
  store.saveRecord('GROUP_X', [
    { openid: 'U1', nick: '小明', text: '第一条', ts: clock.now() },
    { openid: 'U2', nick: '小红', text: '第二条', ts: clock.now() },
    { openid: 'U3', nick: '小刚', text: '第三条', ts: clock.now() },
    { openid: 'U4', nick: '小美', text: '第四条', ts: clock.now() },
  ])
  const file = store.fileOf('GROUP_X')
  const parsed = readJson(file)
  assert.equal(parsed.groupOpenid, 'GROUP_X')
  assert.ok(Number.isFinite(Date.parse(parsed.updatedAt)))
  assert.equal(parsed.messages.length, 3, 'limit=3 只保留最近 3 条')
  assert.deepEqual(parsed.messages.map((item) => item.text), ['第二条', '第三条', '第四条'])
  assert.equal(parsed.messages[0].nickname, '小红')
  assert.equal(parsed.messages[0].openid, 'U2')
  assert.equal(typeof parsed.messages[0].ts, 'number')

  const store2 = createGroupMemoryPersistence({ dir, limit: 3, flushDebounceMs: 1500, now: clock.now })
  const loaded = store2.loadRecord('GROUP_X')
  assert.deepEqual(loaded.messages.map((item) => item.nick), ['小红', '小刚', '小美'])
  const ring = createGroupMemoryStore({ limit: 3, now: clock.now })
  assert.equal(ring.replace('GROUP_X', loaded.messages), 3)
  assert.deepEqual(ring.list('GROUP_X').map((item) => item.text), ['第二条', '第三条', '第四条'])
})

await test('群记忆损坏文件：空结果 + groupmem_load_failed warn，不崩', () => {
  const dir = nextDir('groupmem-corrupt')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'GROUP_BAD.json'), 'not-json{', 'utf8')
  const warnings = []
  const store = createGroupMemoryPersistence({ dir, log: (level, event) => warnings.push({ level, event }) })
  assert.deepEqual(store.loadRecord('GROUP_BAD').messages, [])
  assert.ok(warnings.some((item) => item.event === 'groupmem_load_failed'), JSON.stringify(warnings))
})

await test('createGroupMemoryStore.replace：载入旧记忆后 push 仍按上限环形缓冲', () => {
  const clock = fakeClock()
  const store = createGroupMemoryStore({ limit: 3, now: clock.now })
  assert.equal(store.replace('G', [{ openid: 'U1', nick: 'A', text: 'a' }, { openid: 'U2', nick: 'B', text: 'b' }]), 2)
  store.push('G', { openid: 'U3', text: 'c' })
  store.push('G', { openid: 'U4', text: 'd' })
  assert.deepEqual(store.list('G').map((item) => item.text), ['b', 'c', 'd'])
})

console.log('== 4. /forget 指令层（权限与效果） ==')

await test('/forget 注册：public、版本 1.11.0、指令表 21 条、帮助可发现', () => {
  assert.equal(COMMANDS_VERSION, '1.15.0')
  assert.equal(COMMANDS.length, 21)
  const command = resolveCommand('forget')
  assert.ok(command, '/forget 未注册')
  assert.equal(command.permission, 'public')
  assert.ok(command.usage.startsWith('/forget'))
  const listed = listCommandsText()
  assert.ok(listed.includes('/forget'), listed.slice(0, 200))
})

await test('/forget（自己）：调用 forgetSelf、回执含条数与“配额/TTS 不受影响”', async () => {
  const calls = []
  const ctx = makeForgetCtx('/forget', {
    deps: { forgetSelf: () => { calls.push('self'); return { messages: 2, fileRemoved: true } } },
  })
  const result = await handleCommand(ctx)
  assert.equal(result.executed, true)
  assert.deepEqual(calls, ['self'])
  assert.ok(result.reply.includes('2 条消息'), result.reply)
  assert.ok(result.reply.includes('持久化文件已删'), result.reply)
  assert.ok(result.reply.includes('配额') && result.reply.includes('TTS'), result.reply)
})

await test('/forget（自己）：群内普通群友也可用（清自己在当前群的会话）', async () => {
  const calls = []
  const ctx = makeForgetCtx('/forget', {
    channel: 'group',
    deps: { forgetSelf: () => { calls.push('self'); return { messages: 4, fileRemoved: false } } },
  })
  const result = await handleCommand(ctx)
  assert.equal(result.executed, true)
  assert.deepEqual(calls, ['self'])
  assert.ok(result.reply.includes('4 条消息'))
  assert.ok(result.reply.includes('无持久化文件'))
})

await test('/forget group：普通群友被拒（不改群记忆）', async () => {
  const calls = []
  const ctx = makeForgetCtx('/forget group', {
    channel: 'group',
    deps: { forgetGroup: () => { calls.push('group'); return { ok: true, cleared: 1 } } },
  })
  const result = await handleCommand(ctx)
  assert.equal(result.reply, GROUP_DENY_REPLY)
  assert.deepEqual(calls, [])
})

await test('/forget group：群管理员/群主/Bot 管理员可用；私聊提示只能在群里用', async () => {
  for (const options of [{ isGroupAdmin: true }, { isOwner: true }, { isAllowed: true }]) {
    const calls = []
    const ctx = makeForgetCtx('/forget group', {
      channel: 'group',
      ...options,
      deps: { forgetGroup: () => { calls.push('group'); return { ok: true, cleared: 3, fileRemoved: true } } },
    })
    const result = await handleCommand(ctx)
    assert.deepEqual(calls, ['group'], `${JSON.stringify(options)} 应放行`)
    assert.ok(result.reply.includes('3 条'), result.reply)
    assert.ok(result.reply.includes('持久化文件已删'))
  }
  const c2c = makeForgetCtx('/forget group', { deps: { forgetGroup: () => ({ ok: true, cleared: 0 }) } })
  const denied = await handleCommand(c2c)
  assert.ok(denied.reply.includes('只能在群里用'), denied.reply)
})

await test('/forget all：非 owner 即使带 --yes 也拒绝、不调用 forgetAll', async () => {
  const calls = []
  const ctx = makeForgetCtx('/forget all --yes', {
    deps: { forgetAll: () => { calls.push('all'); return { contexts: 1 } } },
  })
  const result = await handleCommand(ctx)
  assert.equal(result.reply, DENY_REPLY)
  assert.deepEqual(calls, [])
})

await test('/forget all：owner 不带 --yes 只提示不执行；带 --yes 才调用 forgetAll', async () => {
  const calls = []
  const deps = { forgetAll: () => { calls.push('all'); return { contexts: 6, historyFiles: 2, groupFiles: 1 } } }
  const confirmCtx = makeForgetCtx('/forget all', { isOwner: true, deps })
  const prompt = await handleCommand(confirmCtx)
  assert.deepEqual(calls, [])
  assert.ok(prompt.reply.includes('--yes'), prompt.reply)
  assert.ok(prompt.reply.includes('二次确认'), prompt.reply)

  const runCtx = makeForgetCtx('/forget all --yes', { isOwner: true, deps })
  const result = await handleCommand(runCtx)
  assert.deepEqual(calls, ['all'])
  assert.ok(result.reply.includes('对话 6 条'), result.reply)
  assert.ok(result.reply.includes('历史文件 2 个'), result.reply)
  assert.ok(result.reply.includes('群记忆文件 1 个'), result.reply)
})

await test('/forget 未知参数：只回用法，不执行任何清理', async () => {
  const calls = []
  const deps = {
    forgetSelf: () => { calls.push('self'); return { messages: 0 } },
    forgetGroup: () => { calls.push('group'); return { ok: true } },
    forgetAll: () => { calls.push('all'); return {} },
  }
  const result = await handleCommand(makeForgetCtx('/forget nope', { isOwner: true, deps }))
  assert.deepEqual(calls, [])
  assert.ok(result.reply.includes('用法：/forget'), result.reply)
})

console.log('== 5. 端到端（selftest 事件 + mock 上游，模拟重启） ==')

await test('E2E 重启：第一次对话落盘，第二次进程启动后请求体仍带历史（轮数=2）', async () => {
  resetMock()
  const dir = nextDir('e2e-restart')
  const run1 = await runSelftest({
    dir,
    name: 'restart-1',
    events: [c2cEvent({ text: '记住第一句话', msgId: 'R1' })],
  })
  assertChildOk(run1, 'restart run1')
  const file = historyFileOf(dir, 'OWNER_A')
  assert.ok(existsSync(file), '第一次对话后应写历史文件')
  const record = readJson(file)
  assert.equal(record.turns.length, 2, '一轮 = user + assistant 两条')
  assert.equal(record.turns[0].content, '记住第一句话')

  resetMock()
  const run2 = await runSelftest({
    dir,
    name: 'restart-2',
    events: [c2cEvent({ text: '第二句话', msgId: 'R2' })],
  })
  assertChildOk(run2, 'restart run2')
  const received = run2.logs.find((item) => item.event === 'c2c_received' && item.msgId === 'R2')
  assert.ok(received, '缺少第二次启动的 c2c_received')
  assert.equal(received.historyMessages, 2, `重启后首条请求应带 2 条历史，实际 ${received.historyMessages}`)
  const body = mock.modelRequests[0]?.body || {}
  const messages = Array.isArray(body.messages) ? body.messages : []
  const joined = JSON.stringify(messages)
  assert.ok(joined.includes('记住第一句话'), '请求体应包含重启前的用户消息')
  assert.ok(joined.includes('本鱼的记忆测试回复。'), '请求体应包含重启前的助手回复')
  assert.ok(messages.length >= 3, `请求体消息数应 ≥3（历史 2 + 本轮 1），实际 ${messages.length}`)
  const loadedLog = run2.logs.find((item) => item.event === 'history_loaded')
  assert.ok(loadedLog, '缺少 history_loaded 日志')
  assert.equal(loadedLog.messages, 2)
  assert.equal(loadedLog.text, undefined, '日志不应包含消息正文')
  assert.equal(loadedLog.content, undefined, '日志不应包含消息正文')
  assert.equal(readJson(file).turns.length, 4, '第二次对话后文件应累计 2 轮')
})

await test('E2E 过期：文件 updatedAt 超 30 分钟 → 重启后按空处理，回复后覆写为新历史', async () => {
  resetMock()
  const dir = nextDir('e2e-expired')
  const old = Date.now() - 31 * 60 * 1000
  writeJson(historyFileOf(dir, 'OWNER_A'), buildHistoryRecord('OWNER_A', [
    { role: 'user', content: '过期的话' },
    { role: 'assistant', content: '过期的答' },
  ], { nowMs: old }))
  const run = await runSelftest({ dir, name: 'expired', events: [c2cEvent({ text: '新的话题', msgId: 'E1' })] })
  assertChildOk(run, 'expired')
  const received = run.logs.find((item) => item.event === 'c2c_received')
  assert.equal(received.historyMessages, 0, '过期历史不应注入请求')
  assert.ok(!JSON.stringify(mock.modelRequests).includes('过期的话'), '请求体不应包含过期历史')
  const record = readJson(historyFileOf(dir, 'OWNER_A'))
  assert.equal(record.turns.length, 2, '回复后应覆写为新的一轮')
  assert.ok(Date.parse(record.updatedAt) > old)
})

await test('E2E token 预算：载入的长历史超预算 → 丢最旧轮（context_trim / droppedTurns）', async () => {
  resetMock()
  const dir = nextDir('e2e-budget')
  const turns = []
  for (let i = 0; i < 20; i += 1) {
    turns.push({ role: 'user', content: `第${i}个很长的历史问题` + '长'.repeat(60), ts: Date.now() })
    turns.push({ role: 'assistant', content: `第${i}个很长的历史回答` + '长'.repeat(60), ts: Date.now() })
  }
  writeJson(historyFileOf(dir, 'OWNER_A'), {
    openid: 'OWNER_A',
    updatedAt: new Date().toISOString(),
    turns,
  })
  const run = await runSelftest({
    dir,
    name: 'budget',
    events: [c2cEvent({ text: '本轮问题', msgId: 'B1' })],
    config: { contextTokenBudget: 700 },
  })
  assertChildOk(run, 'budget')
  const received = run.logs.find((item) => item.event === 'c2c_received')
  assert.ok(received, '缺少 c2c_received')
  assert.ok(received.historyMessagesBefore === 40, `应载入 40 条历史，实际 ${received.historyMessagesBefore}`)
  assert.ok(received.contextDroppedTurns > 0, `预算应裁掉最旧轮，实际 droppedTurns=${received.contextDroppedTurns}`)
  assert.ok(received.historyMessages < 40, `请求历史应少于 40 条，实际 ${received.historyMessages}`)
  assert.ok(run.logs.some((item) => item.event === 'context_trim'), '缺少 context_trim 日志')
})

await test('E2E maxTurns 载入上限：文件有 30 轮，载入最多 20 轮（memory.maxTurns）', async () => {
  resetMock()
  const dir = nextDir('e2e-maxturns')
  const turns = []
  for (let i = 0; i < 30; i += 1) {
    turns.push({ role: 'user', content: `问题${i}`, ts: Date.now() })
    turns.push({ role: 'assistant', content: `回答${i}`, ts: Date.now() })
  }
  writeJson(historyFileOf(dir, 'OWNER_A'), { openid: 'OWNER_A', updatedAt: new Date().toISOString(), turns })
  const run = await runSelftest({ dir, name: 'maxturns', events: [c2cEvent({ text: '继续', msgId: 'M1' })] })
  assertChildOk(run, 'maxturns')
  const loadedLog = run.logs.find((item) => item.event === 'history_loaded')
  assert.ok(loadedLog)
  assert.equal(loadedLog.messages, 40, 'memory.maxTurns=20 → 最多 40 条消息')
  assert.ok(!JSON.stringify(mock.modelRequests).includes('问题0'), '最旧轮应被丢弃')
})

await test('E2E /forget：删自己的持久化历史；下一次重启不再带旧对话', async () => {
  resetMock()
  const dir = nextDir('e2e-forget')
  const run1 = await runSelftest({ dir, name: 'forget-1', events: [c2cEvent({ text: '要被忘掉的话', msgId: 'F1' })] })
  assertChildOk(run1, 'forget run1')
  const file = historyFileOf(dir, 'OWNER_A')
  assert.ok(existsSync(file))

  resetMock()
  const run2 = await runSelftest({ dir, name: 'forget-2', events: [c2cEvent({ text: '/forget', msgId: 'F2' })] })
  assertChildOk(run2, 'forget run2')
  const reply = String(textMessages('F2')[0]?.body?.content || '')
  assert.ok(reply.includes('已清空你自己的对话记忆'), reply)
  assert.ok(!existsSync(file), '/forget 后历史文件应被删除')
  const forgetLog = run2.logs.find((item) => item.event === 'memory_forget_self')
  assert.ok(forgetLog, '缺少 memory_forget_self 日志')
  assert.equal(forgetLog.messages, 2)
  assert.equal(forgetLog.text, undefined, '记忆日志不应包含消息正文')
  assert.equal(forgetLog.content, undefined, '记忆日志不应包含消息正文')

  resetMock()
  const run3 = await runSelftest({ dir, name: 'forget-3', events: [c2cEvent({ text: '全新开始', msgId: 'F3' })] })
  assertChildOk(run3, 'forget run3')
  const received = run3.logs.find((item) => item.event === 'c2c_received' && item.msgId === 'F3')
  assert.ok(received, '缺少第三次启动的 c2c_received')
  assert.equal(received.historyMessages, 0, '/forget 后重启不应再带旧历史')
})

await test('E2E /forget all --yes：清全部历史与群记忆文件（owner）', async () => {
  resetMock()
  const dir = nextDir('e2e-forget-all')
  writeJson(historyFileOf(dir, 'OWNER_A'), buildHistoryRecord('OWNER_A', [{ role: 'user', content: '个人历史' }]))
  writeJson(historyFileOf(dir, 'OTHER_B'), buildHistoryRecord('OTHER_B', [{ role: 'user', content: '别人的历史' }]))
  writeJson(groupFileOf(dir, 'GROUP_A'), { groupOpenid: 'GROUP_A', updatedAt: new Date().toISOString(), messages: [{ openid: 'U1', nickname: '小明', ts: Date.now(), text: '群记忆' }] })
  const run = await runSelftest({ dir, name: 'forget-all', events: [c2cEvent({ text: '/forget all --yes', msgId: 'A1' })] })
  assertChildOk(run, 'forget all')
  const reply = String(textMessages('A1')[0]?.body?.content || '')
  assert.ok(reply.includes('已清空全部记忆'), reply)
  assert.ok(reply.includes('历史文件 2 个'), reply)
  assert.ok(reply.includes('群记忆文件 1 个'), reply)
  assert.ok(!existsSync(historyFileOf(dir, 'OWNER_A')))
  assert.ok(!existsSync(historyFileOf(dir, 'OTHER_B')))
  assert.ok(!existsSync(groupFileOf(dir, 'GROUP_A')))
})

await test('E2E 群记忆重启：infinity 开启 → 群消息落盘；重启后回复请求带旧群记忆', async () => {
  resetMock()
  const dir = nextDir('e2e-groupmem')
  const infinity = { enabled: true, p: 0, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 }
  const run1 = await runSelftest({
    dir,
    name: 'groupmem-1',
    events: [groupFullEvent({ text: '群里刚才在聊白饭', msgId: 'GM1', member: 'USER_B', nick: '小红' })],
    config: { infinity },
  })
  assertChildOk(run1, 'groupmem run1')
  const file = groupFileOf(dir, 'GROUP_A')
  assert.ok(existsSync(file), 'infinity 开启时群消息应落盘')
  const record = readJson(file)
  assert.equal(record.groupOpenid, 'GROUP_A')
  assert.ok(Number.isFinite(Date.parse(record.updatedAt)))
  assert.equal(record.messages.length, 1)
  assert.equal(record.messages[0].text, '群里刚才在聊白饭')
  assert.equal(record.messages[0].nickname, '小红')
  assert.equal(record.messages[0].openid, 'USER_B')

  resetMock()
  const run2 = await runSelftest({
    dir,
    name: 'groupmem-2',
    events: [groupAtEvent({ text: '@大肥鱼 刚才聊到哪了', msgId: 'GM2' })],
    config: { infinity, replySplit: { enabled: false } },
  })
  assertChildOk(run2, 'groupmem run2')
  const loaded = run2.logs.find((item) => item.event === 'groupmem_loaded')
  assert.ok(loaded, '重启后应懒加载群记忆')
  assert.equal(loaded.messages, 1)
  const body = JSON.stringify(mock.modelRequests[0]?.body || {})
  assert.ok(body.includes('群里刚才在聊白饭'), '重启后的群回复请求应带旧群记忆')
  const record2 = readJson(file)
  assert.ok(record2.messages.length >= 2, `群记忆应累计，实际 ${record2.messages.length}`)
})

await test('E2E infinity 关闭：回滚档只写内存 → 群记忆不落盘', async () => {
  resetMock()
  const dir = nextDir('e2e-groupmem-off')
  const run = await runSelftest({
    dir,
    name: 'groupmem-off',
    events: [groupFullEvent({ text: '不该落盘', msgId: 'GO1' })],
    config: {
      infinity: { enabled: false, ignoreFullMessagesWhenOff: false, p: 1, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 },
    },
  })
  assertChildOk(run, 'groupmem off')
  assert.equal(mock.modelRequests.length, 0)
  assert.ok(!existsSync(groupFileOf(dir, 'GROUP_A')), 'infinity 关闭时群消息不应落盘')
  const dirFiles = existsSync(join(dir, 'state', 'groupmem')) ? readdirSync(join(dir, 'state', 'groupmem')) : []
  assert.deepEqual(dirFiles, [])
})

// ---------------------------------------------------------------------------
mock.server.close()
if (failed === 0) {
  rmSync(ROOT, { recursive: true, force: true })
} else {
  console.log(`\n（失败时保留临时目录便于排查：${ROOT}）`)
}
console.log('')
console.log(`结果：${passed} 通过 / ${failed} 失败 / 共 ${caseNo} 条`)
if (failed > 0) {
  for (const item of failures) console.log(` - ${item}`)
  process.exit(1)
}
process.exit(0)
