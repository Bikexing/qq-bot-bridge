#!/usr/bin/env node
// QQ 官方机器人群聊 @ 支持 · 全 mock 自测。
// 运行：node official\test-group.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 原则：
//   - 不连接腾讯 WebSocket / token 端点，不发真实消息，不重启任何线上进程；
//   - 模型与 QQ API 用本进程内 1 个 mock HTTP 服务（随机端口，共 1 个端口）；
//   - bridge 子进程通过 QQBOT_SELFTEST_EVENTS 注入事件，走正式 handleEvent 链路；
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
  GROUP_CHAT_CONSTRAINT,
  GROUP_EMPTY_MENTION_REPLY,
  OFFICIAL_INTENT_BITS,
  buildGroupMessageBody,
  cleanGroupMentions,
  computeOfficialIntents,
  evaluateGroupRateLimit,
  groupMessagesPath,
  groupQuotaSubjects,
  groupUnavailableReply,
  injectUserConstraint,
  mergeConfig,
  resolveGroupContextTurns,
  resolveGroupSettings,
  validateConfig,
} from './bridge.mjs'
import {
  COMMANDS,
  COMMANDS_VERSION,
  DENY_REPLY,
  GROUP_ADMIN_COMMANDS,
  GROUP_DENY_REPLY,
  GROUP_OWNER_ONLY_COMMANDS,
  GROUP_PUBLIC_COMMANDS,
  formatHelp,
  groupCommandAllowed,
  handleCommand,
  parseCommand,
} from './commands.mjs'
import {
  blockedTextFor,
  checkQuota,
  emptyQuotaState,
  normalizeQuotaConfig,
  quotaDateOf,
  quotaLimitsFor,
} from './quota.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const PERSONA = join(HERE, '..', 'persona', 'system-prompt-official.txt')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-group-'))
const TEST_TOKEN = 'TEST_ACCESS_TOKEN_NOT_REAL'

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
  modelStatus: 200,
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
        if (mock.modelStatus !== 200) {
          response.writeHead(mock.modelStatus, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'mock model error' } }))
          return
        }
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
      mock.apiRequests.push({
        method: request.method,
        path: url.pathname,
        body,
      })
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
  mock.usage = { total_tokens: 300, prompt_tokens: 200, completion_tokens: 100 }
  mock.modelStatus = 200
  mock.apiStatus = 200
  Object.assign(mock, overrides)
}

function groupRequests() {
  return mock.apiRequests.filter((item) => item.path.startsWith('/v2/groups/'))
}

function userRequests() {
  return mock.apiRequests.filter((item) => item.path.startsWith('/v2/users/'))
}

function lastModelText() {
  const request = mock.modelRequests[mock.modelRequests.length - 1]
  const messages = request?.body?.messages || []
  return String(messages[messages.length - 1]?.content || '')
}
// v0.3.9（2026-11-02）：personaInjection.style 默认 user→system，人设注入首条 system 消息；
// 按新位置读取（断言语义不降级：注入必须真实发生）。
function lastModelSystemText() {
  const request = mock.modelRequests[mock.modelRequests.length - 1]
  const messages = request?.body?.messages || []
  const system = messages.find((item) => item?.role === 'system')
  return String(system?.content || '')
}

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
    maxContextTurns: 6,
  }
}

function groupEvent({
  group = 'GROUP_TEST_0001',
  member = 'MEMBER_TEST_0001',
  text = '@大肥鱼 你好',
  msgId = 'GROUP_MSG_0001',
  attachments = [],
  bot = false,
  memberRole = null,
} = {}) {
  return {
    event: 'GROUP_AT_MESSAGE_CREATE',
    data: {
      id: msgId,
      group_openid: group,
      content: text,
      timestamp: '2026-10-20T22:30:00+08:00',
      author: {
        member_openid: member,
        ...(memberRole ? { member_role: memberRole } : {}),
        ...(bot ? { bot: true } : {}),
      },
      attachments,
    },
  }
}

// 生成一个「当前时刻肯定不在窗口内」的窗口（2 小时前的一分钟），避免测试依赖运行时刻。
function closedWindowSpec(nowMs = Date.now()) {
  const shifted = new Date(nowMs + 8 * 60 * 60 * 1000)
  const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
  const start = (minutes - 120 + 1440) % 1440
  const end = (start + 1) % 1440
  const fmt = (value) => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`
  return `${fmt(start)}-${fmt(end)}`
}

function c2cEvent({ openid = 'C2C_USER_0001', text = '你好', msgId = 'C2C_MSG_0001' } = {}) {
  return {
    event: 'C2C_MESSAGE_CREATE',
    data: {
      id: msgId,
      content: text,
      timestamp: '2026-10-20T22:30:00+08:00',
      author: { user_openid: openid },
    },
  }
}

function quotaFileOf(stateDir) {
  return join(stateDir, `quota-${quotaDateOf(Date.now())}.json`)
}

function readQuotaState(stateDir) {
  const file = quotaFileOf(stateDir)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

async function runSelftest({
  name = 'case',
  events = [],
  config = {},
  quotaState = null,
  owner = null,
  maintenance = null,
  gatekeeper = '[窗口内 00:00-24:00]',
} = {}) {
  const dir = nextDir(name)
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const configPath = join(dir, 'config.json')
  const eventsPath = join(dir, 'events.json')
  const gatekeeperPath = join(dir, 'gatekeeper.log')
  writeJson(configPath, deepMerge(baseConfig(), config))
  writeJson(eventsPath, events)
  writeFileSync(gatekeeperPath, `${gatekeeper}\n`, 'utf8')
  if (quotaState) writeJson(quotaFileOf(stateDir), quotaState)
  if (owner) writeJson(join(stateDir, 'owner.json'), owner)
  if (maintenance) writeJson(join(stateDir, 'maintenance.json'), maintenance)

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

  return { ...result, dir, stateDir, configPath, state: readQuotaState(stateDir) }
}

function assertChildOk(run, label) {
  assert.equal(run.status, 0, `${label} 子进程退出码应为 0，实际 ${run.status}；stderr=${String(run.stderr).slice(0, 500)}`)
}

// ---------------------------------------------------------------------------
// 纯函数：intent / 配置校验
// ---------------------------------------------------------------------------

const PERSONA_STUB = {
  ok: true,
  file: 'stub',
  chars: 20,
  limit: 6000,
  text: '仅私聊 不站队 简体 不复述',
}

function validateSource(overrides = {}) {
  return mergeConfig(DEFAULTS, {
    intents: ['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'],
    allowGroups: true,
    allowedGroupIds: [],
    groupMaxContextTurns: 4,
    groupRateLimitMsPerMember: 3000,
    groupRateLimitMsPerGroup: 2000,
    ...overrides,
  })
}

await startMockServer()

// ---------------------------------------------------------------------------
// 指令 harness（纯函数，不联网）
// ---------------------------------------------------------------------------

function makeCommandHarness(text, options = {}) {
  const openid = options.openid || 'MEMBER_TEST_0001'
  const runtime = options.runtime || {}
  const calls = { reset: [], persist: 0, quotaInfo: 0, claimOwner: 0 }
  const quota = normalizeQuotaConfig(options.quota)
  const summary = {
    enabled: true,
    scope: 'user',
    key: openid,
    date: quotaDateOf(Date.now()),
    used: 0,
    limit: 100000,
    remaining: 100000,
    requests: 0,
    lastAt: '',
    resetAt: '2026-10-21T00:00:00+08:00',
    exempt: false,
    warn: false,
    warned: false,
    pairText: '0 / 100k',
    remainingText: '100k',
    perUserDailyText: '100k',
    perGroupDailyText: '1M',
    warnAtRatio: 0.9,
    ownerExempt: true,
    exemptOpenIds: [],
    file: 'mock-quota.json',
  }
  const deps = {
    now: () => Date.now(),
    uptimeSec: () => 12,
    status: () => ({
      route: 'model',
      endpoint: 'http://127.0.0.1:8083/v1',
      model: 'deepseek-flash-kb',
      fallbackEndpoint: 'http://127.0.0.1:8081/v1',
      fallbackModel: 'local',
      personaChars: 1951,
      ctxTurns: 4,
      uptimeSec: 12,
      lastReplyMs: null,
      kb: true,
      web: true,
      totalMessages: 0,
      totalCommands: 0,
      totalReplies: 0,
      debug: false,
      think: 'config',
      owner: 'none',
      claimEnabled: false,
      allowedCount: 0,
      channel: 'open',
      channelWindow: '19:00-24:00',
    }),
    resetContext: (key) => {
      calls.reset.push(key)
      return 4
    },
    persistRuntime: () => {
      calls.persist += 1
      return true
    },
    claimOwner: () => {
      calls.claimOwner += 1
      return true
    },
    verifyClaim: () => options.verifyClaim === true,
    claimEnabled: options.claimEnabled === true,
    reload: async () => ({ ok: true, persona: 'stub', personaChars: 20, model: 'mock', endpoint: 'mock' }),
    bench: async () => ({ ok: true, route: 'model', endpoint: 'mock', model: 'mock', durationMs: 1 }),
    quotaInfo: () => {
      calls.quotaInfo += 1
      return summary
    },
    quotaReset: () => ({ ok: true, beforeText: '0', file: 'mock-quota.json', removed: true }),
    quotaConfig: () => quota,
    recentLogs: () => [],
    timeInfo: () => ({ active: true, window: '19:00-24:00', now: '22:30', nextLabel: '关闭', nextAt: '24:00', remaining: '1h', source: 'mock' }),
    routeInfo: (key) => ({ endpoint: `http://mock/${key}`, model: `mock-${key}` }),
    logEvent: () => {},
    redact: (value) => value,
    info: { version: '0.2.0', commandsVersion: COMMANDS_VERSION, nodeVersion: process.version, pid: 1, startedAt: 'mock' },
  }
  const ctx = {
    text,
    parsed: parseCommand(text),
    openid,
    channel: options.channel || 'group',
    groupOpenid: options.groupOpenid || 'GROUP_TEST_0001',
    contextKey: options.contextKey || `group:GROUP_TEST_0001:${openid}`,
    runtime,
    auth: {
      isOwner: options.isOwner === true,
      isAllowed: options.isAllowed === true,
      isGroupAdmin: options.isGroupAdmin === true,
      claimEnabled: options.claimEnabled === true,
      canBootstrapOwner: options.canBootstrapOwner === true,
      verifyClaim: deps.verifyClaim,
    },
    deps,
  }
  return { ctx, calls, runtime, run: () => handleCommand(ctx) }
}

// ---------------------------------------------------------------------------
// 1. intent 并集位（4 条）
// ---------------------------------------------------------------------------

await test('intent：仅私聊 = 1<<25 (33554432)', () => {
  assert.equal(OFFICIAL_INTENT_BITS.C2C_MESSAGE_CREATE, 33554432)
  assert.equal(OFFICIAL_INTENT_BITS.GROUP_AT_MESSAGE_CREATE, 33554432)
  assert.equal(computeOfficialIntents(['C2C_MESSAGE_CREATE']), 33554432)
})

await test('intent：群@ + 私聊取并集位，不重复算成 1<<30', () => {
  const bits = computeOfficialIntents(['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'])
  assert.equal(bits, 33554432)
  assert.equal(bits, 0x2000000)
})

await test('intent：重复事件不重复算位', () => {
  const bits = computeOfficialIntents([
    'C2C_MESSAGE_CREATE',
    'C2C_MESSAGE_CREATE',
    'GROUP_AT_MESSAGE_CREATE',
  ])
  assert.equal(bits, 33554432)
})

await test('intent：未知事件抛错', () => {
  assert.throws(() => computeOfficialIntents(['NOPE']), /未知 intent 事件/)
  assert.throws(() => computeOfficialIntents([]), /不能为空/)
})

// ---------------------------------------------------------------------------
// 2. 配置校验（8 条）
// ---------------------------------------------------------------------------

await test('配置：allowGroups=true + 两个事件 → 无群相关错误', () => {
  const result = validateConfig(validateSource(), PERSONA_STUB)
  assert.equal(result.problems.length, 0, result.problems.join('；'))
})

await test('配置：allowGroups=false 时禁止订阅群事件', () => {
  const result = validateConfig(validateSource({ allowGroups: false }), PERSONA_STUB)
  assert.ok(result.problems.some((item) => item.includes('allowGroups=false 时不能订阅')), result.problems.join('；'))
})

await test('配置：allowGroups=true 但漏订阅群事件 → 警告', () => {
  const result = validateConfig(validateSource({
    allowGroups: true,
    intents: ['C2C_MESSAGE_CREATE'],
  }), PERSONA_STUB)
  assert.ok(result.warnings.some((item) => item.includes('未含 GROUP_AT_MESSAGE_CREATE')), result.warnings.join('；'))
})

await test('配置：allowedGroupIds 非法元素/重复 → 报错+警告', () => {
  const result = validateConfig(validateSource({ allowedGroupIds: ['', 'G1', 'G1'] }), PERSONA_STUB)
  assert.ok(result.problems.some((item) => item.includes('allowedGroupIds')))
  assert.ok(result.warnings.some((item) => item.includes('allowedGroupIds 重复')))
})

await test('配置：groupMaxContextTurns 越界 → 报错', () => {
  const result = validateConfig(validateSource({ groupMaxContextTurns: 0 }), PERSONA_STUB)
  assert.ok(result.problems.some((item) => item.includes('groupMaxContextTurns')))
})

await test('配置：群限流负数/非整数 → 报错', () => {
  const result = validateConfig(validateSource({
    groupRateLimitMsPerMember: -1,
    groupRateLimitMsPerGroup: 1.5,
  }), PERSONA_STUB)
  assert.ok(result.problems.some((item) => item.includes('groupRateLimitMsPerMember')))
  assert.ok(result.problems.some((item) => item.includes('groupRateLimitMsPerGroup')))
})

await test('配置：resolveGroupSettings 默认值 4 / 3000 / 2000，空名单=所有群', () => {
  const settings = resolveGroupSettings({ allowGroups: true })
  assert.equal(settings.enabled, true)
  assert.equal(settings.allowAllGroups, true)
  assert.equal(settings.maxContextTurns, 4)
  assert.equal(settings.rateLimitMsPerMember, 3000)
  assert.equal(settings.rateLimitMsPerGroup, 2000)
})

await test('配置：群上下文轮数可覆盖，越界回退默认', () => {
  assert.equal(resolveGroupContextTurns({ groupMaxContextTurns: 8 }, {}), 8)
  assert.equal(resolveGroupContextTurns({ groupMaxContextTurns: 8 }, { ctx: 3 }), 3)
  assert.equal(resolveGroupContextTurns({ groupMaxContextTurns: 0 }, {}), 4)
  assert.equal(resolveGroupContextTurns({ groupMaxContextTurns: 99 }, {}), 4)
})

// ---------------------------------------------------------------------------
// 3. @ 清洗（9 条）
// ---------------------------------------------------------------------------

await test('@ 清洗：开头 @名字 + 普通空格', () => {
  const result = cleanGroupMentions('@大肥鱼 你好')
  assert.equal(result.text, '你好')
  assert.equal(result.hadMention, true)
  assert.equal(result.mentionCount, 1)
})

await test('@ 清洗：全角空格', () => {
  assert.equal(cleanGroupMentions('@大肥鱼\u3000你好').text, '你好')
  assert.equal(cleanGroupMentions('＠大肥鱼\u3000你好').text, '你好')
})

await test('@ 清洗：中间 @名字', () => {
  assert.equal(cleanGroupMentions('你好 @大肥鱼 在吗').text, '你好 在吗')
})

await test('@ 清洗：连续多个 @', () => {
  assert.equal(cleanGroupMentions('@大肥鱼@小肥鱼 你好').text, '你好')
})

await test('@ 清洗：名字后紧跟中文标点不吞正文', () => {
  assert.equal(cleanGroupMentions('@大肥鱼，你好').text, '你好')
  assert.equal(cleanGroupMentions('@大肥鱼！在吗').text, '在吗')
})

await test('@ 清洗：没有 @ 的普通文本原样保留', () => {
  const result = cleanGroupMentions('今天吃什么')
  assert.equal(result.text, '今天吃什么')
  assert.equal(result.hadMention, false)
})

await test('@ 清洗：只有 @ 没有正文 → 空串 + hadMention', () => {
  const result = cleanGroupMentions('@大肥鱼')
  assert.equal(result.text, '')
  assert.equal(result.hadMention, true)
})

await test('@ 清洗：官方 <@!xxx> markdown 提及', () => {
  assert.equal(cleanGroupMentions('<@!BOT_123> 你好').text, '你好')
  assert.equal(cleanGroupMentions('<@!BOT_123>').text, '')
})

await test('@ 清洗：空内容/纯空白不误判', () => {
  assert.equal(cleanGroupMentions('   ').text, '')
  assert.equal(cleanGroupMentions('').text, '')
})

// ---------------------------------------------------------------------------
// 4. 群约束 / 发送体 / 配额主体 / 限流（14 条）
// ---------------------------------------------------------------------------

await test('群约束：常量含 ≤60 字、不刷屏、不复读、不主动连发', () => {
  assert.ok(GROUP_CHAT_CONSTRAINT.includes('这是群聊'))
  assert.ok(GROUP_CHAT_CONSTRAINT.includes('≤60字'))
  assert.ok(GROUP_CHAT_CONSTRAINT.includes('不刷屏'))
  assert.ok(GROUP_CHAT_CONSTRAINT.includes('不复读'))
  assert.ok(GROUP_CHAT_CONSTRAINT.includes('不主动连发'))
})

await test('群约束：插在「用户：」行之前（user 前置内）', () => {
  const messages = [{ role: 'user', content: '【身份设定】\n...\n【硬性要求】\n1) ...\n用户：你好' }]
  const next = injectUserConstraint(messages, GROUP_CHAT_CONSTRAINT)
  const content = next[0].content
  assert.ok(content.includes(GROUP_CHAT_CONSTRAINT))
  assert.ok(content.indexOf(GROUP_CHAT_CONSTRAINT) < content.indexOf('用户：'))
  assert.equal(messages[0].content.includes(GROUP_CHAT_CONSTRAINT), false, '纯函数不应改动入参')
})

await test('群约束：没有用户行时追加到末尾', () => {
  const next = injectUserConstraint([{ role: 'user', content: 'hi' }], 'C')
  assert.equal(next[0].content, 'hi\nC')
})

await test('群约束：视觉数组 content 也能插入且保留图片 part', () => {
  const next = injectUserConstraint([{
    role: 'user',
    content: [
      { type: 'text', text: '【身份设定】\n用户：看图' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,xx' } },
    ],
  }], 'C')
  const parts = next[0].content
  assert.equal(parts[0].type, 'text')
  assert.ok(parts[0].text.includes('C'))
  assert.ok(parts[0].text.indexOf('C') < parts[0].text.indexOf('用户：'))
  assert.equal(parts[1].type, 'image_url')
})

await test('群发送体：恰好 content/msg_type/msg_id，不带 msg_seq', () => {
  const body = buildGroupMessageBody(' 你好 ', 'MSG_1')
  assert.deepEqual(body, { content: '你好', msg_type: 0, msg_id: 'MSG_1' })
})

await test('群发送体：空内容 / 缺 msg_id 抛错（被动回复必须带 msg_id）', () => {
  assert.throws(() => buildGroupMessageBody('   ', 'MSG_1'), /内容为空/)
  assert.throws(() => buildGroupMessageBody('你好', ''), /需要 msg_id/)
})

await test('群发送路径：/v2/groups/{group_openid}/messages 且 URL 编码', () => {
  assert.equal(groupMessagesPath('G_1'), '/v2/groups/G_1/messages')
  assert.equal(groupMessagesPath('G/1'), '/v2/groups/G%2F1/messages')
  assert.throws(() => groupMessagesPath(''), /openid 为空/)
})

await test('配额主体：一条群消息同时给出 group + user（顺序固定）', () => {
  const subjects = groupQuotaSubjects({
    group_openid: 'G_1',
    author: { member_openid: 'M_1' },
  })
  assert.deepEqual(subjects, [
    { scope: 'group', key: 'G_1' },
    { scope: 'user', key: 'M_1' },
  ])
})

await test('配额主体：缺 author 时仍保留群维度', () => {
  assert.deepEqual(groupQuotaSubjects({ group_openid: 'G_1' }), [{ scope: 'group', key: 'G_1' }])
})

await test('空 @ 文案：老大@本鱼是想说啥？', () => {
  assert.equal(GROUP_EMPTY_MENTION_REPLY, '老大@本鱼是想说啥？')
})

await test('群限流：成员档触发（3s 内）', () => {
  const result = evaluateGroupRateLimit({
    memberLastAt: Date.now() - 1000,
    groupLastAt: 0,
    memberLimitMs: 3000,
    groupLimitMs: 0,
  })
  assert.equal(result.limited, true)
  assert.ok(result.memberWaitMs > 0)
  assert.equal(result.groupWaitMs, 0)
})

await test('群限流：群档触发（不同成员也拦）', () => {
  const result = evaluateGroupRateLimit({
    memberLastAt: 0,
    groupLastAt: Date.now() - 500,
    memberLimitMs: 0,
    groupLimitMs: 2000,
  })
  assert.equal(result.limited, true)
  assert.ok(result.groupWaitMs > 0)
})

await test('群限流：0=关闭该档；超过窗口不拦', () => {
  assert.equal(evaluateGroupRateLimit({
    memberLastAt: Date.now() - 1,
    groupLastAt: Date.now() - 1,
    memberLimitMs: 0,
    groupLimitMs: 0,
  }).limited, false)
  assert.equal(evaluateGroupRateLimit({
    memberLastAt: Date.now() - 5000,
    groupLastAt: Date.now() - 5000,
    memberLimitMs: 3000,
    groupLimitMs: 2000,
  }).limited, false)
})

await test('可用性群文案：closed 用群版、maintenance 带 until', () => {
  assert.equal(
    groupUnavailableReply({ state: 'closed', nextOpenText: '19:00' }),
    '本鱼下班啦，19:00 再开张，群里先安静会儿',
  )
  assert.equal(
    groupUnavailableReply({ state: 'maintenance', maintenance: { untilKnown: true, untilText: '22:30' } }),
    '本鱼在检修，预计 22:30 回来',
  )
  assert.equal(groupUnavailableReply({ state: 'open' }), '')
})

await test('配额文案：群超额使用「这个群今天的白饭额度用完了」', () => {
  const text = blockedTextFor('group', { used: 1000000, limit: 1000000 })
  assert.ok(text.includes('这个群今天的白饭额度用完了'))
  assert.ok(text.includes('100k') || text.includes('1M'))
})

await test('配额纯函数：群 1M / 用户 100k 限额可分别检查', () => {
  const settings = normalizeQuotaConfig({ perUserDaily: 100000, perGroupDaily: 1000000 })
  const state = emptyQuotaState(quotaDateOf(Date.now()))
  const group = checkQuota({
    scope: 'group',
    key: 'G_1',
    limits: quotaLimitsFor(settings, { scope: 'group', key: 'G_1' }),
    state,
  })
  const user = checkQuota({
    scope: 'user',
    key: 'M_1',
    limits: quotaLimitsFor(settings, { scope: 'user', key: 'M_1' }),
    state,
  })
  assert.equal(group.limit, 1000000)
  assert.equal(user.limit, 100000)
  assert.equal(group.allowed, true)
  assert.equal(user.allowed, true)
})

// ---------------------------------------------------------------------------
// 5. 群权限矩阵（12 条）
// ---------------------------------------------------------------------------

await test('权限表：群内只读 help/quota；改设置 7 条（model/persona/voice/think/web/new/infinity）；owner-only 仅 claim', () => {
  assert.deepEqual([...GROUP_PUBLIC_COMMANDS], ['help', 'quota'])
  assert.deepEqual([...GROUP_ADMIN_COMMANDS], ['model', 'persona', 'voice', 'think', 'web', 'new', 'infinity'])
  assert.deepEqual([...GROUP_OWNER_ONLY_COMMANDS], ['claim'])
})

await test('groupCommandAllowed：普通群成员（非 owner/白名单/群管理）矩阵', () => {
  for (const name of ['help', 'quota']) {
    assert.equal(groupCommandAllowed(name, {}), true, `/${name} 群友应只读可用`)
  }
  for (const name of ['model', 'persona', 'voice', 'think', 'web', 'new', 'infinity', 'status', 'kb', 'debug', 'claim']) {
    assert.equal(groupCommandAllowed(name, {}), false, `/${name} 普通群成员不应可用`)
  }
})

await test('groupCommandAllowed：owner 全放行；Bot 管理员可用 /model 不能 /claim；群管理员可改设置不能 /status', () => {
  for (const command of COMMANDS) {
    assert.equal(groupCommandAllowed(command.name, { isOwner: true }), true, `/${command.name} owner 应可用`)
  }
  assert.equal(groupCommandAllowed('status', { isAllowed: true }), true)
  assert.equal(groupCommandAllowed('model', { isAllowed: true }), true)
  assert.equal(groupCommandAllowed('claim', { isAllowed: true }), false)
  assert.equal(groupCommandAllowed('model', { isGroupAdmin: true }), true)
  assert.equal(groupCommandAllowed('infinity', { isGroupAdmin: true }), true)
  assert.equal(groupCommandAllowed('status', { isGroupAdmin: true }), false)
  assert.equal(groupCommandAllowed('claim', { isGroupAdmin: true }), false)
})

await test('群指令：群管理员（member_role=admin）可以 /model 切档', async () => {
  const harness = makeCommandHarness('/model raw', { isGroupAdmin: true, runtime: { model: 'cloud' } })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('OK route=raw'))
  assert.equal(harness.runtime.model, 'raw')
  assert.equal(harness.calls.persist, 1)
  assert.equal(harness.calls.claimOwner, 0)
  assert.deepEqual(harness.calls.reset, [])
})

await test('群指令：普通群成员 /quota 只读自己（不再被拒）', async () => {
  const harness = makeCommandHarness('/quota')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(result.denied, undefined)
  assert.equal(harness.calls.quotaInfo, 1)
  assert.ok(result.reply.includes('今日 token 用量'), result.reply)
})

await test('群指令：普通群成员 /help 只有只读 2 条（不含改设置项）', async () => {
  const harness = makeCommandHarness('/help')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('群友只读可用 2 条'), result.reply)
  for (const name of ['help', 'quota']) assert.ok(result.reply.includes(`/${name}`))
  assert.ok(result.reply.includes('只读子命令：/voice status|list、/infinity status'))
  assert.ok(!result.reply.includes('/model'), '普通群成员 help 不得出现 /model')
  assert.ok(!result.reply.includes('/voice on'), '普通群成员 help 不得出现 /voice on|off')
  assert.ok(!result.reply.includes('/infinity on'), '普通群成员 help 不得出现 /infinity on|off')
  assert.ok(!result.reply.includes('/quota [openid]'), '群友 help 不应出现 /quota 查他人用法')
  assert.ok(!result.reply.includes('/status'), '群友 help 不应出现 /status')
})

await test('群指令：群管理员 /new 清空的是群上下文键（group:gid:member）', async () => {
  const harness = makeCommandHarness('/new', { isGroupAdmin: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.deepEqual(harness.calls.reset, ['group:GROUP_TEST_0001:MEMBER_TEST_0001'])
})

await test('群指令：Bot 管理员（allowedOpenIds）也能用 /model', async () => {
  const harness = makeCommandHarness('/model local', { isAllowed: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('OK route=local'))
  assert.equal(harness.runtime.model, 'local')
})

await test('群指令：owner 可以 /model 切换', async () => {
  const harness = makeCommandHarness('/model local', { isOwner: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('OK route=local'))
  assert.equal(harness.runtime.model, 'local')
})

await test('群指令：owner 可以 /quota 查看', async () => {
  const harness = makeCommandHarness('/quota', { isOwner: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('配额'))
  assert.equal(harness.calls.quotaInfo, 1)
})

await test('群指令：非 owner /claim 被拒且不写 owner', async () => {
  const harness = makeCommandHarness('/claim secret', { claimEnabled: true, verifyClaim: true })
  const result = await harness.run()
  assert.equal(result.denied, true)
  assert.equal(result.reply, DENY_REPLY)
  assert.equal(harness.calls.claimOwner, 0)
})

await test('群指令：群内不做首个调用者自动成为 owner', async () => {
  const harness = makeCommandHarness('/status', { canBootstrapOwner: true, isOwner: false })
  const result = await harness.run()
  assert.equal(result.denied, true)
  assert.equal(harness.calls.claimOwner, 0)
})

await test('回归：私聊 /model 仍然公开可用', async () => {
  const harness = makeCommandHarness('/model local', { channel: 'c2c' })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('OK route=local'))
  assert.equal(harness.runtime.model, 'local')
})

await test('群 help（owner 视图）显示全部 19 条并注明群内改设置需群管理级', () => {
  const view = formatHelp({ audience: 'owner', channel: 'group' })
  assert.ok(view.includes('群聊'))
  assert.ok(view.includes('共 21 条'))
  assert.ok(view.includes('/model'))
  assert.ok(view.includes('/quota'))
  assert.ok(view.includes('/infinity'))
  assert.ok(view.includes('群内改设置（模型档位/语音开关/思考/联网/上下文/infinity）需群主/群管理员/Bot 管理员'))
})

// ---------------------------------------------------------------------------
// 6. mock 端到端（12 条）
// ---------------------------------------------------------------------------

await test('E2E：群 @ 全链路 → 模型 1 次、人设+群约束、群接口 msg_id、双计配额', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'group-full',
    events: [groupEvent({ text: '@大肥鱼 你好' })],
    config: { groupRateLimitMsPerMember: 0, groupRateLimitMsPerGroup: 0 },
  })
  try {
    assertChildOk(run, 'group-full')
    assert.equal(mock.modelRequests.length, 1, '第一次群 @ 应调用 1 次模型')
    assert.equal(groupRequests().length, 1, '应发送到群接口 1 次')
    const request = groupRequests()[0]
    assert.equal(request.path, '/v2/groups/GROUP_TEST_0001/messages')
    assert.equal(request.body.msg_type, 0)
    assert.equal(request.body.msg_id, 'GROUP_MSG_0001', '被动回复必须带收到的 msg_id')
    assert.ok(String(request.body.content).length > 0)

    const text = lastModelText()
    // c1 裁定（2026-11-02）：以 PERSONA 文件为真相源取稳定前缀断言注入——对今后任何重写免疫。
    // 第三根因（已核实）：persona 文件 2026-11-02 10:23:12 被外部整体重写（1534B，【PERSONA_LOAD】鲸鱼娘版），
    // 旧标记 '【身份设定' 已不在文件中；注入本身在发生（system 消息=文件内容 strip 后原样注入）。
    const personaSrc = readFileSync(PERSONA, 'utf8')
    const personaStablePrefix = (
      personaSrc.split(/\r?\n/).find((line) => line.trim() && !line.trim().startsWith('（')) ?? personaSrc
    ).trim().slice(0, 60)
    assert.ok(
      lastModelSystemText().includes(personaStablePrefix),
      `人设确实注入首条 system 消息（以 PERSONA 文件稳定前缀为真相源：${JSON.stringify(personaStablePrefix)}）`,
    )
    assert.ok(text.includes(GROUP_CHAT_CONSTRAINT), '群约束应拼在 user 前置')
    assert.ok(text.includes('用户：你好'), '@ 清洗后的正文应进入用户原话')
    assert.ok(!text.includes('@大肥鱼'), '@ 提及不应进入模型输入')

    const state = readQuotaState(run.stateDir)
    assert.equal(state.groups.GROUP_TEST_0001.tokens, 300, '群维度应计 300')
    assert.equal(state.users.MEMBER_TEST_0001.tokens, 300, '用户维度也应计 300（双计）')
    assert.equal(state.users.MEMBER_TEST_0001.requests, 1)
    assert.ok(String(run.stdout).includes('"quotaGroupUsed":300'), 'group_reply 日志应记录群维度用量')
    assert.ok(String(run.stdout).includes('"quotaUserUsed":300'), 'group_reply 日志应记录用户维度用量')
    console.log(`  E2E证据：模型请求=${mock.modelRequests.length}；群接口=${request.path}；群 tokens=${state.groups.GROUP_TEST_0001.tokens}；用户 tokens=${state.users.MEMBER_TEST_0001.tokens}`)
  } finally {
    // 状态在断言前已读取
  }
})

await test('E2E：群配额写满 1M → 被拦且模型 0 请求（群文案）', async () => {
  resetMock()
  const date = quotaDateOf(Date.now())
  const run = await runSelftest({
    name: 'group-over',
    events: [groupEvent({ text: '@大肥鱼 你好', msgId: 'GROUP_OVER_1' })],
    quotaState: {
      date,
      users: {},
      groups: {
        GROUP_TEST_0001: { tokens: 1000000, requests: 3, lastAt: '', warnedAt: '' },
      },
    },
    config: { groupRateLimitMsPerMember: 0, groupRateLimitMsPerGroup: 0 },
  })
  assertChildOk(run, 'group-over')
  assert.equal(mock.modelRequests.length, 0, '群额度写满后不得请求模型')
  assert.equal(groupRequests().length, 1, '应回群版拦截文案')
  const content = String(groupRequests()[0].body.content)
  assert.ok(content.includes('这个群今天的白饭额度用完了'), content)
  const state = readQuotaState(run.stateDir)
  assert.equal(state.groups.GROUP_TEST_0001.tokens, 1000000, '拦截不应增加群用量')
  assert.equal(state.groups.GROUP_TEST_0001.requests, 3)
  console.log(`  E2E证据：群超限 → mock 模型请求=${mock.modelRequests.length}；回复=${content}`)
})

await test('E2E：用户配额写满 100k → 被拦且模型 0 请求（用户文案）', async () => {
  resetMock()
  const date = quotaDateOf(Date.now())
  const run = await runSelftest({
    name: 'user-over',
    events: [groupEvent({ text: '@大肥鱼 你好', msgId: 'USER_OVER_1' })],
    quotaState: {
      date,
      users: {
        MEMBER_TEST_0001: { tokens: 100000, requests: 2, lastAt: '', warnedAt: '' },
      },
      groups: {},
    },
    config: { groupRateLimitMsPerMember: 0, groupRateLimitMsPerGroup: 0 },
  })
  assertChildOk(run, 'user-over')
  assert.equal(mock.modelRequests.length, 0, '用户额度写满后不得请求模型')
  assert.equal(groupRequests().length, 1)
  const content = String(groupRequests()[0].body.content)
  assert.ok(content.includes('本鱼今天的白饭额度用完了'), content)
  assert.ok(!content.includes('这个群今天的白饭额度用完了'), '用户超限不应误报群额度')
  console.log(`  E2E证据：用户超限 → mock 模型请求=${mock.modelRequests.length}；回复=${content}`)
})

await test('E2E：群白名单不匹配 → 模型 0、发送 0', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'whitelist',
    events: [groupEvent({ group: 'GROUP_NOT_ALLOWED', text: '@大肥鱼 你好' })],
    config: { allowedGroupIds: ['GROUP_ONLY_THIS_ONE'] },
  })
  assertChildOk(run, 'whitelist')
  assert.equal(mock.modelRequests.length, 0)
  assert.equal(mock.apiRequests.length, 0, '非白名单群不应发送任何消息')
  assert.ok(String(run.stdout).includes('group_not_allowed'), '日志应有 group_not_allowed')
})

await test('E2E：closed 时群 @ → 群版下班文案，模型 0、不扣配额', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'closed',
    events: [groupEvent({ text: '@大肥鱼 在吗', msgId: 'CLOSED_1' })],
    gatekeeper: `[窗口外 ${closedWindowSpec()}]`,
  })
  assertChildOk(run, 'closed')
  assert.equal(mock.modelRequests.length, 0)
  assert.equal(groupRequests().length, 1)
  const content = String(groupRequests()[0].body.content)
  assert.ok(content.includes('本鱼下班啦'), content)
  assert.ok(content.includes('群里先安静会儿'), content)
  assert.equal(readQuotaState(run.stateDir), null, '关闭状态不应写配额账本')
})

await test('E2E：maintenance 时群 @ → 检修文案（带 until），模型 0', async () => {
  resetMock()
  const until = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  const run = await runSelftest({
    name: 'maintenance',
    events: [groupEvent({ text: '@大肥鱼 在吗', msgId: 'MAINT_1' })],
    maintenance: { active: true, until, reason: '自测检修' },
  })
  assertChildOk(run, 'maintenance')
  assert.equal(mock.modelRequests.length, 0)
  assert.equal(groupRequests().length, 1)
  const content = String(groupRequests()[0].body.content)
  assert.ok(content.includes('本鱼在检修'), content)
  assert.ok(content.includes('回来'), content)
  assert.equal(readQuotaState(run.stateDir), null, '维护状态不应写配额账本')
})

await test('E2E：closed 时群内公开指令仍可用（/help 不调模型、不计配额）', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'closed-help',
    events: [groupEvent({ text: '@大肥鱼 /help', msgId: 'CLOSED_HELP_1' })],
    gatekeeper: `[窗口外 ${closedWindowSpec()}]`,
  })
  assertChildOk(run, 'closed-help')
  assert.equal(mock.modelRequests.length, 0)
  assert.equal(groupRequests().length, 1)
  const content = String(groupRequests()[0].body.content)
  assert.ok(content.includes('群友只读可用 2 条'), content)
  assert.equal(readQuotaState(run.stateDir), null, '公开指令不消耗配额')
})

await test('E2E：群限流成员档 → 同群同成员第二条被拦，模型只 1 次', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'rate-member',
    events: [
      groupEvent({ text: '@大肥鱼 第一条', msgId: 'RATE_M_1' }),
      groupEvent({ text: '@大肥鱼 第二条', msgId: 'RATE_M_2' }),
    ],
    config: { groupRateLimitMsPerMember: 3000, groupRateLimitMsPerGroup: 0 },
  })
  assertChildOk(run, 'rate-member')
  assert.equal(mock.modelRequests.length, 1, '成员限流应挡住第二条')
  // 新行为：限流命中会回一句短提示 → 群发送 = 模型回复 1 + 限流提示 1
  assert.equal(groupRequests().length, 2, '模型 1 次 + 限流提示 1 次')
  assert.ok(String(run.stdout).includes('group_rate_limited'))
  assert.ok(String(run.stdout).includes('rate_limit_replied'))
})

await test('E2E：群限流群档 → 同群不同成员第二条被拦，模型只 1 次', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'rate-group',
    events: [
      groupEvent({ text: '@大肥鱼 成员一', msgId: 'RATE_G_1', member: 'MEMBER_A' }),
      groupEvent({ text: '@大肥鱼 成员二', msgId: 'RATE_G_2', member: 'MEMBER_B' }),
    ],
    config: { groupRateLimitMsPerMember: 0, groupRateLimitMsPerGroup: 2000 },
  })
  assertChildOk(run, 'rate-group')
  assert.equal(mock.modelRequests.length, 1, '群档限流应挡住同群第二条')
  // 新行为：限流命中会回一句短提示（群级去重，30s 内一次）
  assert.equal(groupRequests().length, 2, '模型 1 次 + 限流提示 1 次')
  assert.ok(String(run.stdout).includes('rate_limit_replied'))
})

await test('E2E：只有 @ 没有正文 → 回「老大@本鱼是想说啥？」，模型 0', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'empty-mention',
    events: [groupEvent({ text: '@大肥鱼', msgId: 'EMPTY_1' })],
    config: { groupRateLimitMsPerMember: 0, groupRateLimitMsPerGroup: 0 },
  })
  assertChildOk(run, 'empty-mention')
  assert.equal(mock.modelRequests.length, 0)
  assert.equal(groupRequests().length, 1)
  assert.equal(groupRequests()[0].body.content, GROUP_EMPTY_MENTION_REPLY)
  assert.equal(readQuotaState(run.stateDir), null)
})

await test('E2E：群里 /model 普通成员被拒（v1.9.0 收紧），模型 0、不产生 owner.json', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'group-model-denied',
    events: [groupEvent({ text: '@大肥鱼 /model cloud', msgId: 'DENY_1', memberRole: 'member' })],
    config: { groupRateLimitMsPerMember: 0, groupRateLimitMsPerGroup: 0 },
  })
  assertChildOk(run, 'group-model-denied')
  assert.equal(mock.modelRequests.length, 0)
  assert.equal(groupRequests().length, 1)
  assert.equal(groupRequests()[0].body.content, GROUP_DENY_REPLY)
  assert.equal(existsSync(join(run.stateDir, 'owner.json')), false, '群聊不得自动登记 owner')
  assert.ok(String(run.stdout).includes('"denied":true'), '群指令日志应标记 denied')
})

await test('E2E：上下文隔离（群A成员A / 群B成员B / 群A成员A 第三轮带历史）', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'context-isolation',
    events: [
      groupEvent({ group: 'GROUP_A', member: 'MEMBER_A', text: '@大肥鱼 甲一', msgId: 'CTX_1' }),
      groupEvent({ group: 'GROUP_B', member: 'MEMBER_B', text: '@大肥鱼 乙一', msgId: 'CTX_2' }),
      groupEvent({ group: 'GROUP_A', member: 'MEMBER_A', text: '@大肥鱼 甲二', msgId: 'CTX_3' }),
    ],
    config: { groupRateLimitMsPerMember: 0, groupRateLimitMsPerGroup: 0 },
  })
  assertChildOk(run, 'context-isolation')
  assert.equal(mock.modelRequests.length, 3)
  const lengths = mock.modelRequests.map((item) => item.body.messages.length)
  // v0.3.9 人设改首条 system：每次请求固定 +1 条 system 前缀，历史隔离语义不变（[1,1,3] → [2,2,4]）。
  assert.deepEqual(lengths, [2, 2, 4], '不同群/成员不共享历史；同群同成员第二轮带 2 条历史（另加 1 条 system 前缀）')
  assert.equal(mock.modelRequests[2].body.messages[0].role, 'system', '首条应为 system 人设前缀')
  assert.ok(mock.modelRequests[2].body.messages[1].content.includes('甲一'))
  console.log(`  E2E证据：三次请求 messages 长度=${lengths.join('/')}`)
})

await test('E2E：群消息按 msgid 去重（重复事件只处理一次）', async () => {
  resetMock()
  const duplicate = groupEvent({ text: '@大肥鱼 你好', msgId: 'DUP_1' })
  const run = await runSelftest({
    name: 'duplicate',
    events: [duplicate, duplicate],
    config: { groupRateLimitMsPerMember: 0, groupRateLimitMsPerGroup: 0 },
  })
  assertChildOk(run, 'duplicate')
  assert.equal(mock.modelRequests.length, 1)
  assert.equal(groupRequests().length, 1)
  assert.ok(String(run.stdout).includes('ignored_duplicate'))
})

await test('E2E：私聊回归 → /v2/users 发送、无群约束、只计用户配额', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'c2c-regression',
    events: [c2cEvent({ openid: 'C2C_USER_0001', text: '你好' })],
    config: { groupRateLimitMsPerMember: 0, groupRateLimitMsPerGroup: 0 },
  })
  assertChildOk(run, 'c2c-regression')
  assert.equal(mock.modelRequests.length, 1)
  assert.equal(userRequests().length, 1)
  assert.equal(userRequests()[0].path, '/v2/users/C2C_USER_0001/messages')
  assert.equal(userRequests()[0].body.msg_id, 'C2C_MSG_0001')
  assert.ok(!lastModelText().includes(GROUP_CHAT_CONSTRAINT), '私聊不应注入群约束')
  const state = readQuotaState(run.stateDir)
  assert.equal(state.users.C2C_USER_0001.tokens, 300)
  assert.deepEqual(state.groups, {}, '私聊不应产生任何群维度记录')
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
