#!/usr/bin/env node
// QQ 官方机器人 · 限流命中提示（rateLimitReply）全 mock 自测。
// 运行：node official\test-ratelimit.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 原则：
//   - 不连接腾讯 WebSocket / token 端点，不发真实消息，不重启任何线上进程；
//   - 模型与 QQ API 用本进程内 mock HTTP 服务（随机端口）；
//   - 桥接子进程通过 QQBOT_SELFTEST_EVENTS 注入事件，走正式 handleEvent 链路；
//   - 30 秒跨窗口用可注入时钟的 createRateLimitReplyGate 单测，不真等 30 秒；
//   - 所有临时目录在结束时删除。

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULTS,
  RATE_LIMIT_REPLY_DEFAULTS,
  RATE_LIMIT_REPLY_DEDUPE_MS,
  RATE_LIMIT_REPLY_MAX_CHARS,
  createRateLimitReplyGate,
  mergeConfig,
  normalizeRateLimitReplyText,
  resolveRateLimitReply,
} from './bridge.mjs'
import { quotaDateOf } from './quota.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const PERSONA = join(HERE, '..', 'persona', 'system-prompt-official.txt')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-ratelimit-'))
const TEST_TOKEN = 'TEST_ACCESS_TOKEN_NOT_REAL'

const DEFAULT_PRIVATE = RATE_LIMIT_REPLY_DEFAULTS.private
const DEFAULT_GROUP = RATE_LIMIT_REPLY_DEFAULTS.group
const charsOf = (text) => [...String(text ?? '').replace(/\s+/gu, '')].length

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
    for (const line of message.split('\n').slice(0, 8)) console.log(`     ${line}`)
  }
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

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

// ---------------------------------------------------------------------------
// mock 服务（模型 + QQ API 共 1 个端口）
// ---------------------------------------------------------------------------

const mock = {
  server: null,
  port: 0,
  modelRequests: [],
  apiRequests: [],
  reply: '本鱼在群里也吃白饭。',
  usage: { total_tokens: 300, prompt_tokens: 200, completion_tokens: 100 },
  apiStatus: 200,
}

function startMockServer() {
  mock.server = http.createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      let body = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        body = null
      }
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      if (url.pathname.endsWith('/chat/completions')) {
        mock.modelRequests.push({ path: url.pathname, body })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          id: 'mock-chat',
          model: 'mock-model',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: mock.reply },
            finish_reason: 'stop',
          }],
          usage: mock.usage,
        }))
        return
      }
      mock.apiRequests.push({ method: request.method, path: url.pathname, body })
      if (mock.apiStatus !== 200) {
        response.writeHead(mock.apiStatus, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ code: 500, message: 'mock api error' }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: 'MOCK_API_REPLY_ID' }))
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
  mock.reply = '本鱼在群里也吃白饭。'
  mock.apiStatus = 200
  Object.assign(mock, overrides)
}

const groupCalls = () => mock.apiRequests.filter((item) => item.path.startsWith('/v2/groups/'))
const c2cCalls = () => mock.apiRequests.filter((item) => item.path.startsWith('/v2/users/'))

// ---------------------------------------------------------------------------
// bridge 子进程 harness
// ---------------------------------------------------------------------------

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
    groupMaxContextTurns: 4,
    groupRateLimitMsPerMember: 3000,
    groupRateLimitMsPerGroup: 2000,
    emoji: { enabled: false, scope: 'off' },
    vision: { enabled: false, scope: 'off', model: 'deepseek-flash', maxTokens: 2000, maxImages: 2, maxBytes: 5242880, timeoutMs: 60000 },
    quota: {
      enabled: true,
      perUserDaily: 100000,
      perGroupDaily: 1000000,
      warnAtRatio: 0.9,
      ownerExempt: true,
      exemptOpenIds: [],
    },
    model: {
      baseURL: `http://127.0.0.1:${mock.port}/v1`,
      model: 'mock-model',
      apiKey: 'sk-local',
      maxTokens: 800,
      timeoutMs: 20000,
      temperature: 0.7,
    },
    fallbackModel: {
      baseURL: `http://127.0.0.1:${mock.port}/v1/fallback`,
      model: 'mock-fallback',
      apiKey: 'sk-local',
      maxTokens: 800,
      timeoutMs: 20000,
    },
    personaFile: PERSONA,
    personaLimitChars: 6000,
    sandbox: false,
    logDir: 'logs',
    rateLimitMsPerUser: 3000,
    maxContextTurns: 6,
  }
}

function groupEvent({
  group = 'GROUP_TEST_0001',
  member = 'MEMBER_TEST_0001',
  text = '@大肥鱼 你好',
  msgId = 'GROUP_MSG_0001',
} = {}) {
  return {
    event: 'GROUP_AT_MESSAGE_CREATE',
    data: {
      id: msgId,
      group_openid: group,
      content: text,
      timestamp: '2026-10-21T23:40:00+08:00',
      author: { member_openid: member },
      attachments: [],
    },
  }
}

function c2cEvent({ openid = 'C2C_USER_0001', text = '你好', msgId = 'C2C_MSG_0001' } = {}) {
  return {
    event: 'C2C_MESSAGE_CREATE',
    data: {
      id: msgId,
      content: text,
      timestamp: '2026-10-21T23:40:00+08:00',
      author: { user_openid: openid },
    },
  }
}

async function runSelftest({ name = 'case', events = [], config = {} } = {}) {
  const dir = nextDir(name)
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const configPath = join(dir, 'config.json')
  const eventsPath = join(dir, 'events.json')
  const gatekeeperPath = join(dir, 'gatekeeper.log')
  writeJson(configPath, deepMerge(baseConfig(), config))
  writeJson(eventsPath, events)
  writeFileSync(gatekeeperPath, '[窗口内 00:00-24:00]\n', 'utf8')

  const env = {
    ...process.env,
    QQBOT_OFFICIAL_CONFIG: configPath,
    QQBOT_STATE_DIR: stateDir,
    QQBOT_GATEKEEPER_LOG: gatekeeperPath,
    QQBOT_API_BASE: `http://127.0.0.1:${mock.port}`,
    QQBOT_TEST_ACCESS_TOKEN: TEST_TOKEN,
    QQBOT_SELFTEST_EVENTS: eventsPath,
    // 测试必须固定走自己的配置/状态，不能继承线上开关
    QQBOT_COMMANDS: '',
    QQBOT_AVAILABILITY: '',
    QQBOT_CLAIM_TOKEN: '',
  }

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE], {
      cwd: HERE,
      windowsHide: true,
      env,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
    }, 30000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })

  return { ...result, dir, stateDir }
}

function assertChildOk(run, label) {
  assert.equal(run.status, 0, `${label} 子进程退出码应为 0，实际 ${run.status}；stderr=${String(run.stderr).slice(0, 500)}`)
}

function logRecords(text) {
  const out = []
  for (const line of String(text).split(/\r?\n/)) {
    const at = line.indexOf('{"ts":')
    if (at < 0) continue
    try {
      out.push(JSON.parse(line.slice(at)))
    } catch {
      // 非日志行忽略
    }
  }
  return out
}

function eventsOf(run, name) {
  // warn/error 走 stderr，其余走 stdout；两路都扫。
  return logRecords(`${run.stdout}\n${run.stderr}`).filter((record) => record.event === name)
}

function quotaRequests(run) {
  const file = join(run.stateDir, `quota-${quotaDateOf(Date.now())}.json`)
  if (!existsSync(file)) return 0
  const state = JSON.parse(readFileSync(file, 'utf8'))
  const sum = (section) => Object.values(section || {})
    .reduce((total, item) => total + (Number(item?.requests) || 0), 0)
  return sum(state.users) + sum(state.groups)
}

await startMockServer()

// ---------------------------------------------------------------------------
// 一、纯函数：文案解析 / 30s 去重闸门
// ---------------------------------------------------------------------------

await test('默认文案：私聊/群各一句、互不相同、≤30 字', () => {
  const resolved = resolveRateLimitReply(DEFAULTS)
  assert.equal(resolved.private, DEFAULT_PRIVATE)
  assert.equal(resolved.group, DEFAULT_GROUP)
  assert.notEqual(resolved.private, resolved.group)
  assert.ok(charsOf(resolved.private) <= RATE_LIMIT_REPLY_MAX_CHARS)
  assert.ok(charsOf(resolved.group) <= RATE_LIMIT_REPLY_MAX_CHARS)
})

await test('配置对象覆盖：rateLimitReply.private / group 各自生效', () => {
  const resolved = resolveRateLimitReply({ rateLimitReply: { private: '私聊自定义文案', group: '群聊自定义文案' } })
  assert.equal(resolved.private, '私聊自定义文案')
  assert.equal(resolved.group, '群聊自定义文案')
})

await test('单字符串配置：私聊与群共用同一句', () => {
  const resolved = resolveRateLimitReply({ rateLimitReply: '统一限流提示' })
  assert.equal(resolved.private, '统一限流提示')
  assert.equal(resolved.group, '统一限流提示')
})

await test('文案归一化：空白回退默认、首尾空格裁剪、超长截到 30 字', () => {
  assert.equal(normalizeRateLimitReplyText('   ', '兜底'), '兜底')
  assert.equal(normalizeRateLimitReplyText('  自定义  '), '自定义')
  assert.equal(normalizeRateLimitReplyText('鱼'.repeat(40)), '鱼'.repeat(RATE_LIMIT_REPLY_MAX_CHARS))
  assert.equal(resolveRateLimitReply({ rateLimitReply: { private: '   ' } }).private, DEFAULT_PRIVATE)
})

await test('去重闸门：首次放行、29.999s 拦截（retryAfter=1ms）、30s 再放行', () => {
  let now = 1_000_000
  const gate = createRateLimitReplyGate({ now: () => now })
  assert.equal(gate.allow('private:user-1').allowed, true)
  now += RATE_LIMIT_REPLY_DEDUPE_MS - 1
  const blocked = gate.allow('private:user-1')
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.retryAfterMs, 1)
  now += 1
  assert.equal(gate.allow('private:user-1').allowed, true)
})

await test('30s 内同一 key 连续 3 次命中只放行 1 次，窗口过后再放行', () => {
  let now = 2_000_000
  const gate = createRateLimitReplyGate({ now: () => now })
  assert.deepEqual([
    gate.allow('group:g-1').allowed,
    gate.allow('group:g-1').allowed,
    gate.allow('group:g-1').allowed,
  ], [true, false, false])
  now += RATE_LIMIT_REPLY_DEDUPE_MS
  assert.equal(gate.allow('group:g-1').allowed, true)
})

await test('私聊/群/不同用户各自独立计数，互不串味', () => {
  const gate = createRateLimitReplyGate({ now: () => 3_000_000 })
  assert.equal(gate.allow('private:user-1').allowed, true)
  assert.equal(gate.allow('group:group-1').allowed, true)
  assert.equal(gate.allow('private:user-2').allowed, true)
  assert.equal(gate.allow('private:user-1').allowed, false)
  assert.equal(gate.allow('group:group-1').allowed, false)
  assert.equal(gate.allow('group:group-2').allowed, true)
})

await test('过期记录清理：prune 后 size 归零，旧 key 可再次放行', () => {
  let now = 4_000_000
  const gate = createRateLimitReplyGate({ now: () => now })
  assert.equal(gate.allow('private:user-1').allowed, true)
  assert.equal(gate.allow('group:group-1').allowed, true)
  assert.equal(gate.size(), 2)
  now += RATE_LIMIT_REPLY_DEDUPE_MS
  gate.prune()
  assert.equal(gate.size(), 0)
  assert.equal(gate.allow('private:user-1').allowed, true)
})

await test('maxKeys 硬上限：超过容量淘汰最旧 key，不会无限增长', () => {
  const gate = createRateLimitReplyGate({ now: () => 5_000_000, maxKeys: 3 })
  for (const key of ['a', 'b', 'c', 'd']) assert.equal(gate.allow(key).allowed, true)
  assert.equal(gate.size(), 3)
  assert.equal(gate.allow('b').allowed, false, 'b 仍在窗口内')
  assert.equal(gate.allow('a').allowed, true, '最旧的 a 已被淘汰，可重新放行')
  assert.equal(gate.size(), 3)
  assert.equal(gate.allow('c').allowed, false, '本轮只淘汰最旧的 b，c 仍在窗口内')
})

await test('空 key 不放行：不产生发送机会', () => {
  const gate = createRateLimitReplyGate({ now: () => 6_000_000 })
  const result = gate.allow('   ')
  assert.equal(result.allowed, false)
  assert.equal(result.reason, 'empty-key')
  assert.equal(gate.size(), 0)
})

await test('常量与默认配置接线：30s / 30 字 / DEFAULTS.rateLimitReply', () => {
  assert.equal(RATE_LIMIT_REPLY_DEDUPE_MS, 30000)
  assert.equal(RATE_LIMIT_REPLY_MAX_CHARS, 30)
  assert.equal(DEFAULTS.rateLimitReply.private, DEFAULT_PRIVATE)
  assert.equal(DEFAULTS.rateLimitReply.group, DEFAULT_GROUP)
  assert.equal(mergeConfig(DEFAULTS, {}).rateLimitReply.group, DEFAULT_GROUP)
})

// ---------------------------------------------------------------------------
// 二、E2E：真实 handleEvent 链路（全 mock）
// ---------------------------------------------------------------------------

await test('E2E：群限流命中回 1 条提示（事件 rate_limit_replied），第 3 次被 30s 去重', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-group-rate',
    events: [
      groupEvent({ text: '@大肥鱼 第一句', msgId: 'GR_1' }),
      groupEvent({ text: '@大肥鱼 第二句', msgId: 'GR_2' }),
      groupEvent({ text: '@大肥鱼 第三句', msgId: 'GR_3' }),
    ],
  })
  assertChildOk(run, 'e2e-group-rate')
  assert.equal(mock.modelRequests.length, 1, '限流提示不调模型')
  assert.equal(groupCalls().length, 2, '首条正常回复 + 1 条限流提示，第三次命中不再发送')
  assert.equal(groupCalls()[1].body.content, DEFAULT_GROUP)
  assert.equal(eventsOf(run, 'group_rate_limited').length, 2, '保留原 group_rate_limited')
  const notices = eventsOf(run, 'rate_limit_replied')
  assert.equal(notices.length, 1)
  assert.equal(notices[0].channel, 'group')
  assert.equal(notices[0].group, 'GROUP_TEST_0001')
  assert.equal(notices[0].member, 'MEMBER_TEST_0001')
  assert.equal(notices[0].chars, charsOf(DEFAULT_GROUP))
  assert.equal(quotaRequests(run), 2, '群+用户双计各 1；限流提示不增加配额计数')
})

await test('E2E：私聊限流命中回 1 条提示，30s 内不刷屏，不计配额', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-private-rate',
    events: [
      c2cEvent({ text: '第一句', msgId: 'PP_1' }),
      c2cEvent({ text: '第二句', msgId: 'PP_2' }),
      c2cEvent({ text: '第三句', msgId: 'PP_3' }),
    ],
  })
  assertChildOk(run, 'e2e-private-rate')
  assert.equal(mock.modelRequests.length, 1)
  assert.equal(c2cCalls().length, 2)
  assert.equal(c2cCalls()[1].body.content, DEFAULT_PRIVATE)
  assert.equal(eventsOf(run, 'rate_limited').length, 2, '保留原 rate_limited')
  const notices = eventsOf(run, 'rate_limit_replied')
  assert.equal(notices.length, 1)
  assert.equal(notices[0].channel, 'private')
  assert.equal(notices[0].member, 'C2C_USER_0001')
  assert.equal(notices[0].chars, charsOf(DEFAULT_PRIVATE))
  assert.equal(quotaRequests(run), 1)
})

await test('E2E：私聊与群各自独立，各回各的限流提示', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-both-channels',
    events: [
      c2cEvent({ text: '私聊一', msgId: 'BC_P1' }),
      groupEvent({ text: '@大肥鱼 群一', msgId: 'BC_G1' }),
      c2cEvent({ text: '私聊二', msgId: 'BC_P2' }),
      groupEvent({ text: '@大肥鱼 群二', msgId: 'BC_G2' }),
    ],
  })
  assertChildOk(run, 'e2e-both-channels')
  assert.equal(mock.modelRequests.length, 2)
  assert.equal(c2cCalls().length, 2)
  assert.equal(groupCalls().length, 2)
  const notices = eventsOf(run, 'rate_limit_replied')
  assert.equal(notices.length, 2)
  assert.deepEqual(notices.map((item) => item.channel).sort(), ['group', 'private'])
  assert.equal(c2cCalls()[1].body.content, DEFAULT_PRIVATE)
  assert.equal(groupCalls()[1].body.content, DEFAULT_GROUP)
})

await test('E2E：私聊指令在限流窗口内不触发限流提示', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-private-command',
    events: [
      c2cEvent({ text: '你好', msgId: 'PC_1' }),
      c2cEvent({ text: '/help', msgId: 'PC_2' }),
    ],
  })
  assertChildOk(run, 'e2e-private-command')
  assert.equal(mock.modelRequests.length, 1)
  assert.equal(c2cCalls().length, 2)
  assert.ok(String(c2cCalls()[1].body.content).includes('指令'), '指令正常回复')
  assert.equal(eventsOf(run, 'rate_limit_replied').length, 0)
  assert.equal(eventsOf(run, 'rate_limited').length, 0, '指令不占私聊限流')
})

await test('E2E：群内指令在限流窗口内不触发限流提示', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-group-command',
    events: [
      groupEvent({ text: '@大肥鱼 你好', msgId: 'GC_1' }),
      groupEvent({ text: '@大肥鱼 /help', msgId: 'GC_2' }),
    ],
  })
  assertChildOk(run, 'e2e-group-command')
  assert.equal(mock.modelRequests.length, 1)
  assert.equal(groupCalls().length, 2)
  assert.ok(String(groupCalls()[1].body.content).includes('群友只读可用'), '群指令正常回复')
  assert.equal(eventsOf(run, 'rate_limit_replied').length, 0)
  assert.equal(eventsOf(run, 'group_rate_limited').length, 0, '指令不占群限流')
})

await test('E2E：私聊提示发送失败只记 warn，主流程不抛、退出码 0', async () => {
  resetMock({ apiStatus: 500 })
  const run = await runSelftest({
    name: 'e2e-private-fail',
    events: [
      c2cEvent({ text: '一', msgId: 'PF_1' }),
      c2cEvent({ text: '二', msgId: 'PF_2' }),
      c2cEvent({ text: '三', msgId: 'PF_3' }),
    ],
  })
  assertChildOk(run, 'e2e-private-fail')
  assert.equal(mock.modelRequests.length, 1)
  assert.equal(c2cCalls().length, 2, '正常回复 1 次 + 提示 1 次（第三次命中被 30s 去重，无发送）')
  assert.ok(eventsOf(run, 'c2c_send_failed').length >= 1, '正常回复失败已被捕获')
  const failedNotices = eventsOf(run, 'rate_limit_reply_failed')
  assert.equal(failedNotices.length, 1)
  assert.equal(failedNotices[0].channel, 'private')
  assert.equal(eventsOf(run, 'rate_limit_replied').length, 0)
  assert.equal(eventsOf(run, 'uncaught_exception').length, 0)
  assert.equal(eventsOf(run, 'selftest_done').length, 1)
})

await test('E2E：群提示发送失败只记 warn，主流程不抛、退出码 0', async () => {
  resetMock({ apiStatus: 500 })
  const run = await runSelftest({
    name: 'e2e-group-fail',
    events: [
      groupEvent({ text: '@大肥鱼 一', msgId: 'GF_1' }),
      groupEvent({ text: '@大肥鱼 二', msgId: 'GF_2' }),
      groupEvent({ text: '@大肥鱼 三', msgId: 'GF_3' }),
    ],
  })
  assertChildOk(run, 'e2e-group-fail')
  assert.equal(mock.modelRequests.length, 1)
  assert.ok(eventsOf(run, 'group_send_failed').length >= 1, '正常回复失败已被捕获')
  const failedNotices = eventsOf(run, 'rate_limit_reply_failed')
  assert.equal(failedNotices.length, 1)
  assert.equal(failedNotices[0].channel, 'group')
  assert.equal(eventsOf(run, 'uncaught_exception').length, 0)
  assert.equal(eventsOf(run, 'selftest_done').length, 1)
})

await test('E2E：config.rateLimitReply 自定义文案真正生效', async () => {
  resetMock()
  const privateText = '老大别催，本鱼在嚼饭呢～'
  const run = await runSelftest({
    name: 'e2e-custom-reply',
    events: [
      c2cEvent({ text: '一', msgId: 'CR_1' }),
      c2cEvent({ text: '二', msgId: 'CR_2' }),
    ],
    config: { rateLimitReply: { private: privateText, group: '群里也等等～' } },
  })
  assertChildOk(run, 'e2e-custom-reply')
  assert.equal(c2cCalls().length, 2)
  assert.equal(c2cCalls()[1].body.content, privateText)
  const notices = eventsOf(run, 'rate_limit_replied')
  assert.equal(notices.length, 1)
  assert.equal(notices[0].chars, charsOf(privateText))
})

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

await new Promise((resolve) => {
  mock.server.close(resolve)
})
rmSync(ROOT, { recursive: true, force: true })

console.log(`\n合计 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
process.exitCode = failed > 0 ? 1 : 0
