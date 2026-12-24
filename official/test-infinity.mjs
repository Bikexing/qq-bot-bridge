#!/usr/bin/env node
// QQ 官方机器人 · infinity 模式离线自测（不限轮数 / 群记忆 / 自由发言 / 平台受限降级）。
// 运行：node official\test-infinity.mjs
// 原则：纯函数与假时钟直接单测；端到端用 QQBOT_SELFTEST_EVENTS 喂事件 + mock HTTP（模型/TTS/QQ API）。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  INFINITY_DEFAULTS,
  buildGroupMemoryBlock,
  createFreeSpeakGate,
  createGroupMemoryStore,
  createLogThrottle,
  formatInfinityStatus,
  infinityActiveFor,
  infinityContextTurns,
  matchesInfinityKeyword,
  messageMentionsSelf,
  resolveInfinityConfig,
} from './infinity.mjs'
import { DEFAULTS, mergeConfig, trimHistoryForBudget, validateConfig } from './bridge.mjs'
import { COMMANDS_VERSION, DENY_REPLY, handleCommand, parseCommand } from './commands.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const PERSONA = join(HERE, '..', 'persona', 'system-prompt-official.txt')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-infinity-'))
const TEST_TOKEN = 'TEST_ACCESS_TOKEN_NOT_REAL'
const MIMO_TEST_KEY = 'sk-mimo-test-0123456789abcdef'
const MOCK_AUDIO = Buffer.from([0xff, 0xf3, 0x84, 0xc4, 0x00, 0x00, 0x00, 0x00])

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

// ---------------------------------------------------------------------------
// mock：模型 / TTS / QQ API
// ---------------------------------------------------------------------------
const mock = {
  server: null,
  port: 0,
  modelRequests: [],
  apiRequests: [],
  reply: '本鱼刚睡醒。你问的这个问题有点意思。本鱼想想怎么说。',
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
        if (body && typeof body === 'object' && body.audio) {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({
            id: 'mock-tts',
            model: body.model,
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '', audio: { data: MOCK_AUDIO.toString('base64') } } }],
            usage: { total_tokens: 20, prompt_tokens: 15, completion_tokens: 5 },
          }))
          return
        }
        mock.modelRequests.push({ path: url.pathname, body })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          id: 'mock-chat',
          model: 'mock-model',
          choices: [{ index: 0, message: { role: 'assistant', content: mock.reply }, finish_reason: 'stop' }],
          usage: { total_tokens: 300, prompt_tokens: 200, completion_tokens: 100 },
        }))
        return
      }
      mock.apiRequests.push({ method: request.method, path: url.pathname, body })
      if (url.pathname.endsWith('/files')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ file_info: 'MOCK_FILE_INFO', ttl: 86400 }))
        return
      }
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

function resetMock(overrides = {}) {
  mock.modelRequests = []
  mock.apiRequests = []
  mock.reply = '本鱼刚睡醒。你问的这个问题有点意思。本鱼想想怎么说。'
  Object.assign(mock, overrides)
}

const textMessages = (msgId) => mock.apiRequests
  .filter((item) => item.body?.msg_type === 0 && item.path.endsWith('/messages'))
  .filter((item) => (msgId === undefined ? true : item.body?.msg_id === msgId))

// ---------------------------------------------------------------------------
// bridge harness
// ---------------------------------------------------------------------------
function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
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

let dirNo = 0
function nextDir(name) {
  dirNo += 1
  const dir = join(ROOT, `${String(dirNo).padStart(2, '0')}-${name.replace(/[^\w-]/g, '_')}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function baseConfig() {
  return {
    mode: 'official-c2c',
    appId: 'TEST_APP_ID',
    appSecret: 'TEST_APP_SECRET',
    intents: ['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'],
    allowGroups: true,
    allowedOpenIds: [],
    allowedGroupIds: [],
    groupMaxContextTurns: 1,
    groupRateLimitMsPerMember: 0,
    groupRateLimitMsPerGroup: 0,
    emoji: { enabled: false, scope: 'off' },
    vision: { enabled: false, scope: 'off', model: 'deepseek-flash', maxTokens: 2000, maxImages: 2, maxBytes: 5242880, timeoutMs: 60000 },
    quota: { enabled: true, perUserDaily: 100000, perGroupDaily: 1000000, warnAtRatio: 0.9, ownerExempt: true, exemptOpenIds: [] },
    tts: { enabled: false, scope: 'cloud', provider: 'mimo', voice: 'mimo_default', format: 'mp3', maxChars: 200, perUserDaily: 0, timeoutMs: 20000, apiKeyFile: '' },
    replySplit: { enabled: true, scope: 'cloud', maxLen: 60, maxParts: 3, minPartChars: 8, delayMinMs: 10, delayMaxMs: 20 },
    infinity: {
      enabled: false,
      p: 0.05,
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
    maxContextTurns: 1,
  }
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

function groupFullEvent({ group = 'GROUP_A', member = 'USER_B', text = '有人在吗？', msgId = 'G_FULL_1', nick = '小红', mentions } = {}) {
  const data = {
    id: msgId,
    group_openid: group,
    content: text,
    timestamp: '2026-10-22T09:00:00+08:00',
    author: { member_openid: member, username: nick },
  }
  if (Array.isArray(mentions)) data.mentions = mentions
  return { event: 'GROUP_MESSAGE_CREATE', data }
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

async function runSelftest({ name = 'case', events = [], config = {}, runtime = null, owner = 'OWNER_A' } = {}) {
  const dir = nextDir(name)
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const configPath = join(dir, 'config.json')
  const eventsPath = join(dir, 'events.json')
  const gatekeeperPath = join(dir, 'gatekeeper.log')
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
    MIMO_API_KEY: MIMO_TEST_KEY,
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
  return { ...result, dir, stateDir, logs: readLogs(stateDir) }
}

function assertChildOk(run, label) {
  assert.equal(run.status, 0, `${label} 子进程退出码应为 0，实际 ${run.status}；stderr=${String(run.stderr).slice(0, 500)}`)
}

function fakeClock(start = Date.parse('2026-10-22T09:00:00+08:00')) {
  let now = start
  return {
    now: () => now,
    advance: (ms) => { now += ms },
  }
}

// ---------------------------------------------------------------------------
await startMockServer()

console.log('== 1. 配置与生效范围 ==')

await test('resolveInfinityConfig：缺省关闭 + 默认 p/频率/冷却/记忆上限', () => {
  const { config, warnings } = resolveInfinityConfig({})
  assert.equal(config.enabled, false)
  // t16：默认 p 0.05 → 0.10（与 floor 未命中接话通道统一 REPLY_MISS_CHANCE）。
  assert.equal(config.p, 0.10)
  assert.equal(config.perGroupPerMinute, 2)
  assert.equal(config.memberCooldownMs, 60000)
  assert.equal(config.memoryPerGroup, 200)
  assert.deepEqual(warnings, [])
  assert.ok(Array.isArray(config.keywords) && config.keywords.length > 0)
})

await test('resolveInfinityConfig：非法值回落并给 warning', () => {
  const { config, warnings } = resolveInfinityConfig({
    infinity: { enabled: true, p: 9, perGroupPerMinute: -1, memberCooldownMs: -5, memoryPerGroup: 5 },
  })
  assert.equal(config.enabled, true)
  // t16：默认 p 0.10；越界值 9 回落默认。
  assert.equal(config.p, 0.10)
  assert.equal(config.perGroupPerMinute, 2)
  assert.equal(config.memberCooldownMs, 60000)
  assert.equal(config.memoryPerGroup, 200)
  assert.ok(warnings.length >= 4)
})

await test('infinityActiveFor：cloud/config 生效；local/kb/raw 与关闭时都不生效', () => {
  const on = { enabled: true }
  assert.equal(infinityActiveFor(on, 'cloud'), true)
  assert.equal(infinityActiveFor(on, 'config'), true)
  for (const route of ['local', 'kb', 'raw']) {
    assert.equal(infinityActiveFor(on, route), false, `${route} 不应生效`)
  }
  assert.equal(infinityActiveFor({ enabled: false }, 'cloud'), false)
})

await test('infinityContextTurns：生效时 Infinity；否则沿用原轮数（含非法回落 20）', () => {
  assert.equal(infinityContextTurns(20, { enabled: true, route: 'cloud' }), Infinity)
  assert.equal(infinityContextTurns(20, { enabled: true, route: 'local' }), 20)
  assert.equal(infinityContextTurns(6, { enabled: false, route: 'cloud' }), 6)
  assert.equal(infinityContextTurns(0, { enabled: false, route: 'cloud' }), 20)
})

await test('resolveInfinityConfig：ignoreFullMessagesWhenOff 默认 true，显式 false 才回滚旧行为', () => {
  assert.equal(resolveInfinityConfig({}).config.ignoreFullMessagesWhenOff, true)
  assert.equal(resolveInfinityConfig({ infinity: { enabled: false } }).config.ignoreFullMessagesWhenOff, true)
  assert.equal(resolveInfinityConfig({ infinity: { ignoreFullMessagesWhenOff: false } }).config.ignoreFullMessagesWhenOff, false)
  assert.equal(resolveInfinityConfig({ infinity: { ignoreFullMessagesWhenOff: true } }).config.ignoreFullMessagesWhenOff, true)
  const bad = resolveInfinityConfig({ infinity: { ignoreFullMessagesWhenOff: 'no' } })
  assert.equal(bad.config.ignoreFullMessagesWhenOff, true, '非布尔应回落默认 true')
  assert.ok(bad.warnings.some((item) => item.includes('ignoreFullMessagesWhenOff')))
})

await test('trimHistoryForBudget：maxTurns=Infinity 不按轮数裁剪，但仍受 token 预算约束', () => {
  const history = []
  for (let i = 0; i < 40; i += 1) {
    history.push({ role: 'user', content: `问题${i}` }, { role: 'assistant', content: `回答${i}` })
  }
  const unlimited = trimHistoryForBudget({
    history,
    userMessage: { role: 'user', content: '本轮问题' },
    budget: 65536,
    maxTurns: Infinity,
  })
  assert.equal(unlimited.history.length, history.length)
  const tight = trimHistoryForBudget({
    history,
    userMessage: { role: 'user', content: '本轮问题' },
    budget: 200,
    maxTurns: Infinity,
  })
  assert.ok(tight.history.length < history.length, 'token 预算仍应裁掉最旧轮')
  const capped = trimHistoryForBudget({ history, userMessage: { role: 'user', content: '本轮问题' }, budget: 65536, maxTurns: 2 })
  assert.equal(capped.history.length, 4)
})

await test('validateConfig：infinity 非法字段记为 problems', () => {
  const persona = { ok: true, text: '仅私聊 不站队 简体 不复述', chars: 20, limit: 6000 }
  const source = mergeConfig(DEFAULTS, {
    intents: ['C2C_MESSAGE_CREATE'],
    infinity: { enabled: 'yes', p: 2, perGroupPerMinute: -1, memberCooldownMs: -1, memoryPerGroup: 1, keywords: 'x' },
  })
  const { problems } = validateConfig(source, persona)
  assert.ok(problems.some((p) => p.includes('infinity.enabled')))
  assert.ok(problems.some((p) => p.includes('infinity.p')))
  assert.ok(problems.some((p) => p.includes('infinity.perGroupPerMinute')))
  assert.ok(problems.some((p) => p.includes('infinity.memoryPerGroup')))
  assert.ok(problems.some((p) => p.includes('infinity.keywords')))
})

await test('validateConfig：infinity.ignoreFullMessagesWhenOff 非布尔记为 problems', () => {
  const persona = { ok: true, text: '仅私聊 不站队 简体 不复述', chars: 20, limit: 6000 }
  const source = mergeConfig(DEFAULTS, {
    intents: ['C2C_MESSAGE_CREATE'],
    infinity: { ignoreFullMessagesWhenOff: 'yes' },
  })
  const { problems } = validateConfig(source, persona)
  assert.ok(problems.some((p) => p.includes('infinity.ignoreFullMessagesWhenOff')), JSON.stringify(problems))
})

console.log('== 2. 群记忆（环形缓冲） ==')

await test('群记忆写入/读取：保留 openid + 昵称 + 时间', () => {
  const clock = fakeClock()
  const store = createGroupMemoryStore({ limit: 5, now: clock.now })
  store.push('GROUP_A', { openid: 'USER_A', nick: '小明', text: '今天吃白饭', ts: clock.now() })
  clock.advance(60_000)
  store.push('GROUP_A', { openid: 'USER_B', nick: '小红', text: '谁在', ts: clock.now() })
  const list = store.list('GROUP_A')
  assert.equal(list.length, 2)
  assert.equal(list[0].nick, '小明')
  assert.equal(list[1].openid, 'USER_B')
  assert.ok(list[1].ts > list[0].ts)
  assert.equal(store.size('GROUP_A'), 2)
})

await test('群记忆裁剪：超过上限只留最新 N 条；不同群互相隔离', () => {
  const store = createGroupMemoryStore({ limit: 3, now: () => 0 })
  for (let i = 1; i <= 5; i += 1) store.push('GROUP_A', { openid: 'U', text: `第${i}条`, ts: i })
  const list = store.list('GROUP_A')
  assert.equal(list.length, 3)
  assert.deepEqual(list.map((item) => item.text), ['第3条', '第4条', '第5条'])
  store.push('GROUP_B', { openid: 'U', text: '别的群', ts: 9 })
  assert.equal(store.size('GROUP_B'), 1)
  assert.equal(store.total(), 4)
  assert.equal(store.clear('GROUP_A'), 3)
  assert.equal(store.size('GROUP_A'), 0)
})

await test('buildGroupMemoryBlock：带时间/昵称/openid 摘要；空记忆返回空串；可截断', () => {
  const entries = [
    { openid: 'USER_AAAA1111', nick: '小明', text: '有人吗', ts: Date.parse('2026-10-22T01:05:00Z') },
    { openid: 'USER_BBBB2222', nick: '', text: '本鱼在不在', ts: Date.parse('2026-10-22T01:06:00Z') },
  ]
  const block = buildGroupMemoryBlock(entries, { maxChars: 1200 })
  assert.ok(block.includes('小明'))
  assert.ok(block.includes('09:05'), `缺少时间：${block}`)
  assert.ok(block.includes('USER_BBB'), `缺少 openid 摘要：${block}`)
  assert.equal(buildGroupMemoryBlock([]), '')
  const tiny = buildGroupMemoryBlock(entries, { maxChars: 20 })
  assert.equal(tiny, '')
})

console.log('== 2.5 全量消息判定与日志去重（v0.2.8） ==')

await test('messageMentionsSelf：mentions 含 bot=true → 命中（全量事件里的 @机器人）', () => {
  assert.equal(messageMentionsSelf({ mentions: [{ id: 'BOT_1', bot: true, username: '大肥鱼' }] }), true)
  assert.equal(messageMentionsSelf({ mentions: [{ id: 'BOT_1', is_bot: true }] }), true)
  assert.equal(messageMentionsSelf({ mentions: [{ id: 'U1', bot: false }] }), false)
  assert.equal(messageMentionsSelf({ mentions: [{ id: 'all', bot: false }] }), false)
  assert.equal(messageMentionsSelf({}), false)
  assert.equal(messageMentionsSelf({ mentions: [] }), false)
  assert.equal(messageMentionsSelf({ mentions: ['BOT_1'] }), false, '纯字符串没有 bot 标记 → 不认')
})

await test('messageMentionsSelf：已知自身 openid 时只认精确命中（别的机器人不算）', () => {
  const data = { mentions: [{ id: 'BOT_SELF', bot: true }, { id: 'U2', bot: false }] }
  assert.equal(messageMentionsSelf(data, { selfOpenids: ['BOT_SELF'] }), true)
  assert.equal(messageMentionsSelf({ mentions: [{ id: 'OTHER_BOT', bot: true }] }, { selfOpenids: ['BOT_SELF'] }), false)
})

await test('createLogThrottle：同群 60s 内只放行 1 条，满 60s 恢复，不同群互不影响（假时钟）', () => {
  const clock = fakeClock()
  const gate = createLogThrottle({ windowMs: 60_000, now: clock.now })
  assert.equal(gate.allow('GROUP_A'), true)
  assert.equal(gate.allow('GROUP_A'), false)
  assert.equal(gate.allow('GROUP_A'), false)
  assert.equal(gate.allow('GROUP_B'), true)
  clock.advance(59_999)
  assert.equal(gate.allow('GROUP_A'), false)
  clock.advance(1)
  assert.equal(gate.allow('GROUP_A'), true, '满 60s 应恢复')
  assert.equal(gate.allow(''), false)
})

console.log('== 3. 自由发言判定（假时钟） ==')

await test('matchesInfinityKeyword：问号/怎么/本鱼 命中；普通陈述不命中', () => {
  assert.equal(matchesInfinityKeyword('有人在吗？'), true)
  assert.equal(matchesInfinityKeyword('这个到底怎么弄'), true)
  assert.equal(matchesInfinityKeyword('本鱼今天没吃饭'), true)
  assert.equal(matchesInfinityKeyword('今天天气不错'), false)
  assert.equal(matchesInfinityKeyword(''), false)
})

await test('gate：关键词命中直接发言（reason=keyword）', () => {
  const clock = fakeClock()
  const gate = createFreeSpeakGate({
    config: { ...INFINITY_DEFAULTS, enabled: true, p: 0 },
    now: clock.now,
    random: () => 0.99,
  })
  const decision = gate.decide({ groupOpenid: 'G', memberOpenid: 'U1', text: '本鱼在吗' })
  assert.equal(decision.speak, true)
  assert.equal(decision.reason, 'keyword')
})

await test('gate：概率发言（random < p 才说；否则 not_selected）', () => {
  const clock = fakeClock()
  const low = createFreeSpeakGate({ config: { ...INFINITY_DEFAULTS, enabled: true, p: 0.05 }, now: clock.now, random: () => 0.01 })
  assert.equal(low.decide({ groupOpenid: 'G', memberOpenid: 'U1', text: '今天天气不错' }).reason, 'random')
  const high = createFreeSpeakGate({ config: { ...INFINITY_DEFAULTS, enabled: true, p: 0.05 }, now: clock.now, random: () => 0.9 })
  const skipped = high.decide({ groupOpenid: 'G', memberOpenid: 'U1', text: '今天天气不错' })
  assert.equal(skipped.speak, false)
  assert.equal(skipped.reason, 'not_selected')
})

await test('gate：每群每分钟最多 2 次（第三次 group_rate_limit，另一群不受影响）', () => {
  const clock = fakeClock()
  const gate = createFreeSpeakGate({ config: { ...INFINITY_DEFAULTS, enabled: true, p: 0 }, now: clock.now })
  const ctx = (member) => ({ groupOpenid: 'G1', memberOpenid: member, text: '本鱼呢' })
  assert.equal(gate.decide(ctx('U1')).speak, true)
  gate.commit(ctx('U1'))
  assert.equal(gate.decide(ctx('U2')).speak, true)
  gate.commit(ctx('U2'))
  const third = gate.decide(ctx('U3'))
  assert.equal(third.speak, false)
  assert.equal(third.reason, 'group_rate_limit')
  assert.equal(gate.decide({ groupOpenid: 'G2', memberOpenid: 'U1', text: '本鱼呢' }).speak, true)
  clock.advance(61_000)
  assert.equal(gate.decide(ctx('U3')).speak, true, '满一分钟应恢复')
})

await test('gate：同一成员 60s 冷却（另一成员可以；满 60s 后恢复）', () => {
  const clock = fakeClock()
  const gate = createFreeSpeakGate({ config: { ...INFINITY_DEFAULTS, enabled: true, p: 0, perGroupPerMinute: 10 }, now: clock.now })
  const first = { groupOpenid: 'G', memberOpenid: 'U1', text: '本鱼在吗' }
  assert.equal(gate.decide(first).speak, true)
  gate.commit(first)
  const again = gate.decide(first)
  assert.equal(again.speak, false)
  assert.equal(again.reason, 'member_cooldown')
  assert.equal(gate.decide({ ...first, memberOpenid: 'U2' }).speak, true)
  clock.advance(60_001)
  assert.equal(gate.decide(first).speak, true)
})

await test('gate：decide 不计数，只 commit 才写限速；关闭时不发言', () => {
  const clock = fakeClock()
  const gate = createFreeSpeakGate({ config: { ...INFINITY_DEFAULTS, enabled: true, p: 0, perGroupPerMinute: 10 }, now: clock.now })
  const ctx = { groupOpenid: 'G', memberOpenid: 'U1', text: '本鱼在吗' }
  assert.equal(gate.decide(ctx).speak, true)
  assert.equal(gate.decide(ctx).speak, true, '未 commit 前不应被限速')
  gate.commit(ctx)
  assert.equal(gate.decide(ctx).reason, 'member_cooldown')
  const off = createFreeSpeakGate({ config: { ...INFINITY_DEFAULTS, enabled: false }, now: clock.now })
  assert.equal(off.decide(ctx).reason, 'disabled')
})

console.log('== 4. status 文案（平台受限要如实写） ==')

await test('formatInfinityStatus：平台没开全量时写明「不下发非 @ 群消息」，自由发言降级为仅 @', () => {
  const text = formatInfinityStatus({
    enabled: true,
    route: 'cloud',
    config: { ...INFINITY_DEFAULTS, enabled: true },
    turns: Infinity,
    budget: 65536,
    memory: { total: 12, groups: 1, limit: 200 },
    platform: { ...INFINITY_DEFAULTS.platform, groupFullMessage: false },
  })
  assert.ok(text.includes('infinity=on'))
  assert.ok(text.includes('不限（仅受 token 预算约束）'))
  assert.ok(text.includes('群记忆=12 条'))
  assert.ok(text.includes('平台：不下发非 @ 群消息'))
  assert.ok(text.includes('自由发言仅对 @ 消息生效'))
  assert.ok(text.includes('接收所有消息'))
})

await test('formatInfinityStatus：平台已开全量 → 自由发言对非 @ 生效；非 cloud 提示不生效', () => {
  const text = formatInfinityStatus({
    enabled: true,
    route: 'cloud',
    config: { ...INFINITY_DEFAULTS, enabled: true },
    turns: Infinity,
    memory: { total: 0, groups: 0, limit: 200 },
    platform: { ...INFINITY_DEFAULTS.platform, groupFullMessage: true },
  })
  assert.ok(text.includes('已下发全量群消息'))
  assert.ok(text.includes('自由发言对非 @ 消息有效'))
  const local = formatInfinityStatus({ enabled: true, route: 'local', config: { ...INFINITY_DEFAULTS, enabled: true }, turns: 20 })
  assert.ok(local.includes('不是联网 API'))
})

await test('formatInfinityStatus：新增「全量消息=已开/未开（关闭时忽略非@消息=on/off）」', () => {
  const base = { enabled: false, route: 'cloud', config: { ...INFINITY_DEFAULTS }, turns: 20 }
  const off = formatInfinityStatus(base)
  assert.ok(off.includes('全量消息=未开（关闭时忽略非@消息=on）'), off)
  const rollback = formatInfinityStatus({ ...base, config: { ...INFINITY_DEFAULTS, ignoreFullMessagesWhenOff: false } })
  assert.ok(rollback.includes('全量消息=未开（关闭时忽略非@消息=off）'), rollback)
  const platformOn = formatInfinityStatus({
    ...base,
    platform: { ...INFINITY_DEFAULTS.platform, groupFullMessage: true },
  })
  assert.ok(platformOn.includes('全量消息=已开'), platformOn)
})

console.log('== 5. /infinity 指令层（权限 / cloud-only） ==')

function infinityCtx({ text = '/infinity', channel = 'c2c', isOwner = true, deps = {} } = {}) {
  return {
    text,
    parsed: parseCommand(text),
    openid: 'OWNER_A',
    channel,
    groupOpenid: channel === 'group' ? 'GROUP_A' : '',
    contextKey: channel === 'group' ? 'group:GROUP_A:OWNER_A' : 'OWNER_A',
    runtime: {},
    auth: { isOwner, isAllowed: true, claimEnabled: false, canBootstrapOwner: false },
    deps: { redact: (value) => value, logEvent: () => {}, ...deps },
  }
}

function makeInfinityDeps({ statusText = 'infinity=mock', setResult = { ok: true } } = {}) {
  const calls = { set: [] }
  const deps = {
    infinityStatus: () => statusText,
    infinitySetEnabled: (enabled) => { calls.set.push(enabled); return setResult },
  }
  return { deps, calls }
}

await test('指令注册：/infinity 为 owner、群内群管理级可改；版本 1.11.0', async () => {
  assert.equal(COMMANDS_VERSION, '1.15.0')
  const { resolveCommand, isGroupOwnerOnlyCommand, groupCommandAllowed } = await import('./commands.mjs')
  const command = resolveCommand('infinity')
  assert.ok(command, '/infinity 未注册')
  assert.equal(command.permission, 'owner')
  assert.equal(isGroupOwnerOnlyCommand('infinity'), false)
  assert.equal(groupCommandAllowed('infinity', { isOwner: false, isAllowed: true }), true, '群内 Bot 管理员可改')
  assert.equal(groupCommandAllowed('infinity', { isOwner: false, isGroupAdmin: true }), true, '群主/群管理员可改')
  assert.equal(groupCommandAllowed('infinity', {}), false, '普通群成员不可改')
  assert.equal(groupCommandAllowed('infinity', { isOwner: true }), true)
})

await test('/infinity on：非 owner 被拒（不调 setter）', async () => {
  const { deps, calls } = makeInfinityDeps()
  const result = await handleCommand(infinityCtx({ text: '/infinity on', isOwner: false, deps }))
  assert.equal(result.reply, DENY_REPLY)
  assert.deepEqual(calls.set, [])
})

await test('/infinity on：cloud 成功 → setter(true) + 回执 + 状态', async () => {
  const { deps, calls } = makeInfinityDeps({ statusText: 'infinity=mock 状态' })
  const result = await handleCommand(infinityCtx({ text: '/infinity on', deps }))
  assert.deepEqual(calls.set, [true])
  assert.ok(result.reply.includes('infinity=on'))
  assert.ok(result.reply.includes('infinity=mock 状态'))
})

await test('/infinity on：local/kb/raw 下被拒（bridge 返回 route_not_cloud）', async () => {
  const { deps, calls } = makeInfinityDeps({ setResult: { ok: false, reason: '当前 route=local；infinity 只在联网 API（cloud）下启用，先 /model cloud 再开' } })
  const result = await handleCommand(infinityCtx({ text: '/infinity on', deps }))
  assert.deepEqual(calls.set, [true])
  assert.ok(result.reply.includes('只在联网 API'), result.reply)
  assert.ok(result.reply.includes('route=local'))
})

await test('/infinity off / status / 非法参数', async () => {
  const { deps, calls } = makeInfinityDeps()
  const off = await handleCommand(infinityCtx({ text: '/infinity off', deps }))
  assert.deepEqual(calls.set, [false])
  assert.ok(off.reply.includes('infinity=off'))
  const status = await handleCommand(infinityCtx({ text: '/infinity status', deps }))
  assert.ok(status.reply.includes('infinity=mock'))
  const bare = await handleCommand(infinityCtx({ text: '/infinity', deps }))
  assert.ok(bare.reply.includes('infinity=mock'))
  const bad = await handleCommand(infinityCtx({ text: '/infinity 乱写', deps }))
  assert.ok(bad.reply.includes('用法：/infinity on|off|status'))
})

console.log('== 6. 端到端（selftest 事件 + mock 上游/QQ API） ==')

await test('E2E infinity off + ignoreFullMessagesWhenOff=false（回滚）：全量群消息只进群记忆，不调模型、不回话', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-infinity-off',
    events: [groupFullEvent({ text: '有人在吗？', msgId: 'GF1' })],
    config: { infinity: { enabled: false, ignoreFullMessagesWhenOff: false, p: 1, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 } },
  })
  assertChildOk(run, 'infinity off')
  assert.equal(mock.modelRequests.length, 0, '未开 infinity 不应调模型')
  assert.equal(textMessages().length, 0, '未开 infinity 不应回话')
  const only = run.logs.find((item) => item.event === 'group_full_message_memory_only')
  assert.ok(only, '缺少 memory_only 日志')
})

await test('E2E infinity off（默认）：非 @ 全量消息被忽略——模型 0 / 发送 0 / 群记忆 0 / 日志 group_full_msg_ignored', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-infinity-off-ignore',
    events: [
      groupFullEvent({ text: '群里随便聊聊', msgId: 'GF1', member: 'USER_B' }),
      c2cEvent({ openid: 'OWNER_A', text: '/infinity status', msgId: 'M2' }),
    ],
    config: { infinity: { enabled: false, p: 1, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 } },
  })
  assertChildOk(run, 'infinity off ignore')
  assert.equal(mock.modelRequests.length, 0, '忽略时不应调模型')
  assert.equal(textMessages('GF1').length, 0, '忽略时不应往群里发消息')
  const ignored = run.logs.filter((item) => item.event === 'group_full_msg_ignored')
  assert.equal(ignored.length, 1, `应有 1 条 group_full_msg_ignored，实际 ${ignored.length}`)
  assert.ok(ignored[0].groupOpenid, '日志应带 groupOpenid')
  assert.ok(ignored[0].memberOpenid, '日志应带 memberOpenid')
  assert.ok(ignored[0].chars > 0, '日志应带 chars')
  assert.equal(ignored[0].text, undefined, '日志不应包含正文')
  assert.equal(ignored[0].content, undefined, '日志不应包含正文')
  assert.ok(!run.logs.some((item) => item.event === 'group_full_message_memory_only'), '默认不应走 memory_only')
  assert.ok(!run.logs.some((item) => item.event === 'quota_usage'), '忽略时不应计配额')
  const status = String(textMessages('M2')[0]?.body?.content || '')
  assert.ok(status.includes('群记忆=0 条'), `群记忆应为 0：${status}`)
  assert.ok(status.includes('关闭时忽略非@消息=on'), `status 缺新行：${status}`)
})

await test('E2E 日志去重：同群 60s 内多条被忽略的全量消息只记 1 条 group_full_msg_ignored', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-infinity-off-log-dedupe',
    events: [
      groupFullEvent({ text: '第一条', msgId: 'GF1', member: 'USER_B' }),
      groupFullEvent({ text: '第二条', msgId: 'GF2', member: 'USER_C' }),
      groupFullEvent({ text: '第三条', msgId: 'GF3', member: 'USER_D' }),
    ],
  })
  assertChildOk(run, 'infinity off log dedupe')
  assert.equal(mock.modelRequests.length, 0)
  assert.equal(textMessages().length, 0)
  assert.equal(run.logs.filter((item) => item.event === 'group_full_msg_ignored').length, 1, '同群 60s 内只应记 1 条')
})

await test('E2E infinity off + 全量消息 mentions 含机器人 → 识别为 @ 并入观察队列', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-infinity-off-mention',
    events: [groupFullEvent({
      text: '@大肥鱼 在吗',
      msgId: 'GFM1',
      member: 'USER_B',
      mentions: [{ id: 'BOT_OPENID', username: '大肥鱼', bot: true }],
    })],
    config: {
      botOpenid: 'BOT_OPENID',
      replySplit: { enabled: false },
      infinity: { enabled: false, p: 0, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 },
    },
  })
  assertChildOk(run, 'infinity off mention')
  // t62 起 @ 普通聊天先入观察队列，由后台 tick 延迟派发；自测子进程喂完事件即退出，不会立即调模型。
  assert.equal(mock.modelRequests.length, 0, '@ 消息应入队延迟派发，不应同步调模型')
  assert.ok(run.logs.some((item) => item.event === 'group_full_msg_mention_as_at'), '缺少 mention_as_at 日志')
  assert.ok(run.logs.some((item) => item.event === 'observe_queued' && item.at === true), '缺少 @ 入队日志')
  assert.ok(!run.logs.some((item) => item.event === 'group_full_msg_ignored'), '不应记忽略日志')
})

await test('E2E infinity off + ignoreFullMessagesWhenOff=false：旧行为——写群记忆、不回复', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-infinity-off-remember',
    events: [
      groupFullEvent({ text: '今天吃白饭', msgId: 'GF1', member: 'USER_B' }),
      c2cEvent({ openid: 'OWNER_A', text: '/infinity status', msgId: 'M2' }),
    ],
    config: { infinity: { enabled: false, ignoreFullMessagesWhenOff: false, p: 1, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 } },
  })
  assertChildOk(run, 'infinity off remember')
  assert.equal(mock.modelRequests.length, 0)
  assert.equal(textMessages('GF1').length, 0)
  assert.ok(run.logs.some((item) => item.event === 'group_full_message_memory_only'), '应走旧 memory_only 分支')
  assert.ok(!run.logs.some((item) => item.event === 'group_full_msg_ignored'), '回滚时不应记忽略日志')
  const status = String(textMessages('M2')[0]?.body?.content || '')
  assert.ok(status.includes('群记忆=1 条'), `旧行为应写 1 条群记忆：${status}`)
})

await test('E2E infinity on：非 @ 全量消息维持现有逻辑——关键词不命中只记忆、不发言', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-infinity-on-memory',
    events: [
      groupFullEvent({ text: '今天天气不错', msgId: 'GF1', member: 'USER_B' }),
      c2cEvent({ openid: 'OWNER_A', text: '/infinity status', msgId: 'M2' }),
    ],
    config: { infinity: { enabled: true, p: 0, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 } },
  })
  assertChildOk(run, 'infinity on memory')
  assert.equal(mock.modelRequests.length, 0, '关键词不命中且 p=0 不应发言')
  const skips = run.logs.filter((item) => item.event === 'infinity_skip')
  assert.ok(skips.some((item) => item.reason === 'not_selected'), '应记 not_selected')
  assert.ok(!run.logs.some((item) => item.event === 'group_full_msg_ignored'), 'infinity 开启不应忽略')
  const status = String(textMessages('M2')[0]?.body?.content || '')
  assert.ok(status.includes('群记忆=1 条'), `infinity 开启应写群记忆：${status}`)
})

await test('E2E infinity on：非 @ 关键词消息会插话；每分钟 2 次上限生效', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-infinity-speak',
    events: [
      c2cEvent({ openid: 'OWNER_A', text: '/infinity on', msgId: 'M1' }),
      groupFullEvent({ text: '本鱼在吗？', member: 'USER_B', msgId: 'GF1' }),
      groupFullEvent({ text: '本鱼今天怎么这么安静', member: 'USER_C', msgId: 'GF2' }),
      groupFullEvent({ text: '本鱼还在不在呀', member: 'USER_D', msgId: 'GF3' }),
    ],
    config: { infinity: { enabled: true, p: 0, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 } },
  })
  assertChildOk(run, 'infinity speak')
  assert.equal(mock.modelRequests.length, 2, `每分钟最多 2 次自由发言，实际模型请求 ${mock.modelRequests.length}`)
  const speaks = run.logs.filter((item) => item.event === 'infinity_speak')
  assert.equal(speaks.length, 2)
  assert.ok(speaks.every((item) => item.reason === 'keyword'))
  const limited = run.logs.filter((item) => item.event === 'infinity_skip' && item.reason === 'group_rate_limit')
  assert.ok(limited.length >= 1, '第三次应被每群每分钟上限拦下')
  const replies = run.logs.filter((item) => item.event === 'group_reply')
  assert.ok(replies.length >= 1, '自由发言应走正常回复链路')
  assert.ok(replies.every((item) => item.infinity === true), `infinity 标记缺失：${JSON.stringify(replies.map((r) => r.infinity))}`)
  const memorySizes = replies.map((item) => item.memoryEntries)
  assert.ok(Math.max(...memorySizes) >= 2, `群记忆应累计到 2 条以上，实际 ${JSON.stringify(memorySizes)}`)
  const skipLogs = run.logs.filter((item) => item.event === 'infinity_skip')
  assert.ok(skipLogs.some((item) => item.reason === 'group_rate_limit'), `限速日志缺失：${JSON.stringify(skipLogs.map((s) => s.reason))}`)
})

await test('E2E infinity on + cloud：历史轮数不受 groupMaxContextTurns 限制', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-infinity-turns',
    events: [
      c2cEvent({ openid: 'OWNER_A', text: '/infinity on', msgId: 'M1' }),
      groupAtEvent({ text: '@大肥鱼 第一句', msgId: 'GA1' }),
      groupAtEvent({ text: '@大肥鱼 第二句', msgId: 'GA2' }),
      groupAtEvent({ text: '@大肥鱼 第三句', msgId: 'GA3' }),
    ],
    config: { groupMaxContextTurns: 1, maxContextTurns: 1, infinity: { enabled: true, p: 0, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 } },
  })
  assertChildOk(run, 'infinity turns')
  assert.equal(mock.modelRequests.length, 3)
  const counts = mock.modelRequests.map((item) => (item.body.messages || []).length)
  // 第 3 次请求：infinity 下应带上前两轮（4 条历史）+ 本轮 = 5 条；
  // v0.3.9（2026-11-02）人设改首条 system 消息 → 再 +1 = 6 条；若按 1 轮限制只会是 4 条。
  assert.equal(counts[2], 6, `第 3 次请求消息数应为 6（不限轮数 + system 前缀），实际 ${counts[2]}（全部：${JSON.stringify(counts)}）`)
  assert.deepEqual(counts, [2, 4, 6], '三次请求应逐轮带全历史（含 1 条 system 前缀）')
  const log = run.logs.filter((item) => item.event === 'group_reply').at(-1)
  assert.equal(log.contextTurnsLimit, 'infinity')
})

await test('E2E infinity on + local 路由：/infinity 被拒，状态不写入 true', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-infinity-local',
    events: [c2cEvent({ openid: 'OWNER_A', text: '/infinity on', msgId: 'M1' })],
    runtime: { model: 'local', ctx: null, debug: false, kb: true, web: 'auto', think: null, infinity: false },
    config: { infinity: { enabled: true, p: 0, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 } },
  })
  assertChildOk(run, 'infinity local')
  const reply = textMessages('M1')[0]
  assert.ok(reply, '应有拒绝文案')
  assert.ok(String(reply.body.content).includes('只在联网 API'), String(reply.body.content))
  const rejected = run.logs.find((item) => item.event === 'infinity_rejected')
  assert.ok(rejected, '缺少 infinity_rejected 日志')
  assert.equal(rejected.route, 'local')
})

await test('E2E infinity status：/infinity status 文案含平台限制说明', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-infinity-status',
    events: [c2cEvent({ openid: 'OWNER_A', text: '/infinity on', msgId: 'M1' }), c2cEvent({ openid: 'OWNER_A', text: '/infinity status', msgId: 'M2' })],
    config: { infinity: { enabled: true, p: 0.05, perGroupPerMinute: 2, memberCooldownMs: 60000, memoryPerGroup: 200 } },
  })
  assertChildOk(run, 'infinity status')
  const texts = textMessages('M2')
  assert.equal(texts.length, 1)
  const content = String(texts[0].body.content)
  assert.ok(content.includes('infinity=on'), content)
  assert.ok(content.includes('不下发非 @ 群消息'), content)
  assert.ok(content.includes('自由发言仅对 @ 消息生效'), content)
})

// ---------------------------------------------------------------------------
mock.server.close()
console.log('')
console.log(`结果：${passed} 通过 / ${failed} 失败 / 共 ${caseNo} 条`)
if (failed > 0) {
  for (const item of failures) console.log(` - ${item}`)
  process.exit(1)
}
process.exit(0)
