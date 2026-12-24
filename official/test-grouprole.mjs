#!/usr/bin/env node
// 群内权限收紧（v0.2.9 / commands v1.9.0）· 全 mock 自测。
// 运行：node official\test-grouprole.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖：
//   - 群内“改设置”指令的权限矩阵：群主/群管理员/Bot 管理员（owner 或 allowedOpenIds）可改，
//     普通群成员只能只读；拒绝时不改状态、不写 runtime、不消耗配额；
//   - author.member_role 缺失 → 按 member 处理（保守），并记 group_role_missing（同群 60s 1 条）；
//   - 私聊不受影响（/model 等仍按原 public 规则）；
//   - /help 群内普通视图不含改设置项；/quota 群内普通成员只看自己。
//
// 原则：不连腾讯、不发真实消息、不重启任何进程；模型/API 用本进程内 mock HTTP 服务；
//       bridge 子进程通过 QQBOT_SELFTEST_EVENTS 注入事件，走正式 handleEvent 链路。

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  COMMANDS_VERSION,
  GROUP_ADMIN_COMMANDS,
  GROUP_DENY_REPLY,
  GROUP_PUBLIC_COMMANDS,
  DENY_REPLY,
  formatHelp,
  handleCommand,
  parseCommand,
} from './commands.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const PERSONA = join(HERE, '..', 'persona', 'system-prompt-official.txt')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-grouprole-'))
const TEST_TOKEN = 'TEST_ACCESS_TOKEN_NOT_REAL'
const OWNER_OPENID = 'OWNER_0001'
const ALLOWED_OPENID = 'ALLOWED_0001'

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

// ---------------------------------------------------------------------------
// 纯函数 harness（handleCommand，不联网）
// ---------------------------------------------------------------------------

function makeHarness(text, options = {}) {
  const openid = options.openid || 'MEMBER_TEST_0001'
  const runtime = options.runtime || { model: 'cloud', think: null, web: 'auto' }
  const calls = {
    persist: 0,
    reset: [],
    ttsSet: [],
    infinitySet: [],
    quotaInfo: 0,
    quotaReset: 0,
    status: 0,
  }
  const quotaSummary = {
    enabled: true,
    scope: 'user',
    key: openid,
    date: '2026-10-22',
    used: 0,
    limit: 100000,
    remaining: 100000,
    requests: 0,
    lastAt: '',
    resetAt: '2026-10-23T00:00:00+08:00',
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
    status: () => {
      calls.status += 1
      return {
        route: 'cloud',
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
        channelWindow: '00:00-24:00',
      }
    },
    resetContext: (key) => {
      calls.reset.push(key)
      return 4
    },
    persistRuntime: () => {
      calls.persist += 1
      return true
    },
    claimOwner: () => true,
    claimEnabled: false,
    verifyClaim: () => false,
    reload: async () => ({ ok: true }),
    bench: async () => ({ ok: true, route: 'model', endpoint: 'mock', model: 'mock', durationMs: 1 }),
    quotaInfo: () => {
      calls.quotaInfo += 1
      return quotaSummary
    },
    quotaReset: () => {
      calls.quotaReset += 1
      return { ok: true, beforeText: '0', file: 'mock-quota.json', removed: true }
    },
    quotaConfig: () => ({ ownerExempt: true, exemptOpenIds: [] }),
    recentLogs: () => [],
    timeInfo: () => ({
      active: true, window: '00:00-24:00', now: '22:30', nextLabel: '关闭',
      nextAt: '24:00', remaining: '1h', source: 'mock',
    }),
    routeInfo: (key) => ({ endpoint: `http://mock/${key}`, model: `mock-${key}` }),
    logEvent: () => {},
    redact: (value) => value,
    ttsStatusText: () => '语音=off（mock；/voice on 开启）',
    ttsVoiceListText: () => '音色：mimo_default、冰糖、茉莉',
    ttsSetEnabled: (enabled) => {
      calls.ttsSet.push(enabled)
      return true
    },
    infinityStatus: () => 'infinity=off（mock；route=cloud）',
    infinitySetEnabled: (enabled) => {
      calls.infinitySet.push(enabled)
      return { ok: true, enabled }
    },
    info: {
      version: '0.2.9',
      commandsVersion: COMMANDS_VERSION,
      nodeVersion: process.version,
      pid: 1,
      startedAt: 'mock',
    },
  }
  const ctx = {
    text,
    parsed: parseCommand(text),
    openid,
    channel: options.channel || 'group',
    groupOpenid: options.groupOpenid || 'GROUP_TEST_0001',
    contextKey: `group:GROUP_TEST_0001:${openid}`,
    runtime,
    auth: {
      isOwner: options.isOwner === true,
      isAllowed: options.isAllowed === true,
      isGroupAdmin: options.isGroupAdmin === true,
      claimEnabled: false,
      canBootstrapOwner: false,
    },
    deps,
  }
  return { ctx, calls, runtime, run: () => handleCommand(ctx) }
}

// ---------------------------------------------------------------------------
// mock QQ API（命令回复只走 /v2/groups|users/.../messages）
// ---------------------------------------------------------------------------

const mock = { server: null, port: 0, apiRequests: [] }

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
      mock.apiRequests.push({ method: request.method, path: url.pathname, body })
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

function groupReplies() {
  return mock.apiRequests
    .filter((item) => item.path.startsWith('/v2/groups/'))
    .map((item) => String(item.body?.content ?? ''))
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
    groupRateLimitMsPerMember: 0,
    groupRateLimitMsPerGroup: 0,
    emoji: { enabled: false, scope: 'off' },
    vision: { enabled: false, scope: 'off', model: 'deepseek-flash', maxTokens: 2000, maxImages: 2, maxBytes: 5242880, timeoutMs: 60000 },
    quota: { enabled: false, perUserDaily: 100000, perGroupDaily: 1000000, warnAtRatio: 0.9, ownerExempt: true, exemptOpenIds: [] },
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
  memberRole = null,
} = {}) {
  return {
    event: 'GROUP_AT_MESSAGE_CREATE',
    data: {
      id: msgId,
      group_openid: group,
      content: text,
      timestamp: '2026-10-22T09:40:00+08:00',
      author: {
        member_openid: member,
        ...(memberRole ? { member_role: memberRole } : {}),
      },
      attachments: [],
    },
  }
}

async function runSelftest({ name = 'case', events = [], config = {}, owner = null } = {}) {
  const dir = nextDir(name)
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const configPath = join(dir, 'config.json')
  const eventsPath = join(dir, 'events.json')
  const gatekeeperPath = join(dir, 'gatekeeper.log')
  writeFileSync(configPath, `${JSON.stringify({ ...baseConfig(), ...config }, null, 2)}\n`, 'utf8')
  writeFileSync(eventsPath, `${JSON.stringify(events, null, 2)}\n`, 'utf8')
  writeFileSync(gatekeeperPath, '[窗口内 00:00-24:00]\n', 'utf8')
  if (owner) writeFileSync(join(stateDir, 'owner.json'), `${JSON.stringify(owner, null, 2)}\n`, 'utf8')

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
  const runtimeFile = join(stateDir, 'runtime.json')
  const runtime = existsSync(runtimeFile) ? JSON.parse(readFileSync(runtimeFile, 'utf8')) : null
  return { ...result, dir, stateDir, runtime }
}

function assertChildOk(run, label) {
  assert.equal(run.status, 0, `${label} 子进程退出码应为 0，实际 ${run.status}；stderr=${String(run.stderr).slice(0, 500)}`)
}

await startMockServer()

// ---------------------------------------------------------------------------
// 0. 常量（2 条）
// ---------------------------------------------------------------------------

await test('权限表：群内只读 help/quota；改设置 7 条；版本 commands 1.11.0', () => {
  assert.deepEqual([...GROUP_PUBLIC_COMMANDS], ['help', 'quota'])
  assert.deepEqual([...GROUP_ADMIN_COMMANDS], ['model', 'persona', 'voice', 'think', 'web', 'new', 'infinity'])
  assert.equal(COMMANDS_VERSION, '1.15.0')
})

await test('拒绝文案：≤40 字、不带感叹号堆砌', () => {
  assert.equal(GROUP_DENY_REPLY, '这条得群主、管理员或者本鱼的 owner 来改哦')
  assert.ok([...GROUP_DENY_REPLY].length <= 40)
  assert.equal((GROUP_DENY_REPLY.match(/！/gu) || []).length, 0)
})

// ---------------------------------------------------------------------------
// 1. 权限矩阵（纯函数，12 条）
// ---------------------------------------------------------------------------

await test('群成员 /model raw → 拒绝、状态未变、文案正确', async () => {
  const harness = makeHarness('/model raw')
  const result = await harness.run()
  assert.equal(result.denied, true)
  assert.equal(result.executed, false)
  assert.equal(result.reply, GROUP_DENY_REPLY)
  assert.equal(harness.runtime.model, 'cloud', '被拒不得改运行时档位')
  assert.equal(harness.calls.persist, 0, '被拒不写 runtime')
})

await test('群管理员 /model raw → 成功（只切全局单档）', async () => {
  const harness = makeHarness('/model raw', { isGroupAdmin: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('OK route=raw'))
  assert.equal(harness.runtime.model, 'raw')
  assert.equal(harness.calls.persist, 1)
})

await test('群主（member_role=owner） /voice on → 成功', async () => {
  const harness = makeHarness('/voice on', { isGroupAdmin: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('语音=on'))
  assert.deepEqual(harness.calls.ttsSet, [true])
})

await test('群成员 /voice on → 拒绝、不写语音设置', async () => {
  const harness = makeHarness('/voice on')
  const result = await harness.run()
  assert.equal(result.denied, true)
  assert.equal(result.reply, GROUP_DENY_REPLY)
  assert.deepEqual(harness.calls.ttsSet, [])
})

await test('Bot owner（openid 匹配）即使 member_role=member 也能 /model kb', async () => {
  const harness = makeHarness('/model kb', { isOwner: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('OK route=kb'))
  assert.equal(harness.runtime.model, 'kb')
})

await test('allowedOpenIds 内用户 → /model kb 成功', async () => {
  const harness = makeHarness('/model kb', { isAllowed: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.runtime.model, 'kb')
})

await test('私聊不受影响：普通用户 /model kb 仍可用', async () => {
  const harness = makeHarness('/model kb', { channel: 'c2c' })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('OK route=kb'))
  assert.equal(harness.runtime.model, 'kb')
})

await test('群成员 /help 只有只读项，不含改设置指令', async () => {
  const harness = makeHarness('/help')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('群友只读可用 2 条'))
  assert.ok(result.reply.includes('/help'))
  assert.ok(result.reply.includes('/quota'))
  assert.ok(!result.reply.includes('/model'))
  assert.ok(!result.reply.includes('/voice on'))
  assert.ok(!result.reply.includes('/infinity on'))
})

await test('群管理员 /help 额外提示可改设置（普通成员视图不含）', () => {
  const memberView = formatHelp({ audience: 'public', channel: 'group' })
  const adminView = formatHelp({ audience: 'public', channel: 'group', groupAdmin: true })
  assert.ok(!memberView.includes('你是本群管理员'))
  assert.ok(adminView.includes('你是本群管理员'))
  assert.ok(adminView.includes('/model cloud|local|kb|raw'))
})

await test('群成员 /quota 仍可用且只看自己', async () => {
  const harness = makeHarness('/quota')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.calls.quotaInfo, 1)
  assert.ok(result.reply.includes('今日 token 用量'))
})

await test('群成员 /quota reset → 仍被拒（查他人/清零仅 bot owner）', async () => {
  const harness = makeHarness('/quota reset MEMBER_X')
  const result = await harness.run()
  assert.equal(result.reply, DENY_REPLY)
  assert.equal(harness.calls.quotaReset, 0, '被拒不得执行清零')
})

await test('群管理员 /infinity on → 成功（cloud 档）', async () => {
  const harness = makeHarness('/infinity on', { isGroupAdmin: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('infinity=on'))
  assert.deepEqual(harness.calls.infinitySet, [true])
})

await test('群成员 /infinity on → 拒绝、不切换', async () => {
  const harness = makeHarness('/infinity on')
  const result = await harness.run()
  assert.equal(result.denied, true)
  assert.equal(result.reply, GROUP_DENY_REPLY)
  assert.deepEqual(harness.calls.infinitySet, [])
})

await test('群成员 /infinity status、/voice list 只读可用', async () => {
  const infinity = makeHarness('/infinity status')
  const statusResult = await infinity.run()
  assert.equal(statusResult.executed, true)
  assert.ok(statusResult.reply.includes('infinity=off'))
  assert.deepEqual(infinity.calls.infinitySet, [])

  const voice = makeHarness('/voice list')
  const listResult = await voice.run()
  assert.equal(listResult.executed, true)
  assert.ok(listResult.reply.includes('音色：'))
  assert.deepEqual(voice.calls.ttsSet, [])
})

await test('群管理级 /think /web /new：管理员成功，成员拒绝且状态未变', async () => {
  const admin = makeHarness('/think mid', { isGroupAdmin: true })
  assert.equal((await admin.run()).executed, true)
  assert.equal(admin.runtime.think, 'mid')

  const member = makeHarness('/think mid')
  assert.equal((await member.run()).denied, true)
  assert.equal(member.runtime.think, null)

  const webAdmin = makeHarness('/web off', { isGroupAdmin: true })
  assert.equal((await webAdmin.run()).executed, true)
  assert.equal(webAdmin.runtime.web, false)

  const webMember = makeHarness('/web off')
  assert.equal((await webMember.run()).denied, true)
  assert.equal(webMember.runtime.web, 'auto')

  const newAdmin = makeHarness('/new', { isGroupAdmin: true })
  assert.equal((await newAdmin.run()).executed, true)
  assert.deepEqual(newAdmin.calls.reset, ['group:GROUP_TEST_0001:MEMBER_TEST_0001'])
})

// ---------------------------------------------------------------------------
// 2. 保持 bot owner 专属（2 条）
// ---------------------------------------------------------------------------

await test('群管理员 /status、/kb 仍被拒（调试/开关类不下放）', async () => {
  const status = makeHarness('/status', { isGroupAdmin: true })
  const statusResult = await status.run()
  assert.equal(statusResult.denied, true)
  assert.equal(statusResult.reply, DENY_REPLY)

  const kb = makeHarness('/kb on', { isGroupAdmin: true })
  const kbResult = await kb.run()
  assert.equal(kbResult.denied, true)
  assert.equal(kbResult.reply, DENY_REPLY)
})

await test('Bot 管理员可以 /status（白名单沿用旧权限）', async () => {
  const harness = makeHarness('/status', { isAllowed: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('route=cloud'))
})

await test('群管理员 /claim 仍被拒（群内仅 bot owner，且不做首个调用者认领）', async () => {
  const harness = makeHarness('/claim secret', { isGroupAdmin: true })
  harness.ctx.auth.claimEnabled = true
  const result = await harness.run()
  assert.equal(result.denied, true)
  assert.equal(result.reply, DENY_REPLY)
})

// ---------------------------------------------------------------------------
// 3. bridge 端到端：member_role 接线 / 缺失保守 / owner 与白名单（6 条）
// ---------------------------------------------------------------------------

await test('E2E：member_role 缺失 → 按 member 拒绝 + group_role_missing 同群只记 1 条', async () => {
  mock.apiRequests = []
  const run = await runSelftest({
    name: 'role-missing',
    events: [
      groupEvent({ text: '@大肥鱼 /model raw', msgId: 'MISSING_1' }),
      groupEvent({ text: '@大肥鱼 /voice on', msgId: 'MISSING_2', memberRole: '' }),
    ],
  })
  assertChildOk(run, 'role-missing')
  const replies = groupReplies()
  assert.equal(replies.length, 2, `应有 2 条群回复，实际 ${replies.length}`)
  assert.deepEqual(replies, [GROUP_DENY_REPLY, GROUP_DENY_REPLY])
  const missingLogs = String(run.stdout).split('\n').filter((line) => line.includes('group_role_missing'))
  assert.equal(missingLogs.length, 1, `group_role_missing 同群 60s 只应 1 条，实际 ${missingLogs.length}`)
  assert.ok(missingLogs[0].includes('"role":"member"'))
  assert.equal(run.runtime?.model, undefined, '被拒不写 model')
})

await test('E2E：群管理员（member_role=admin）批量改设置全部成功', async () => {
  mock.apiRequests = []
  const run = await runSelftest({
    name: 'admin-role',
    events: [
      groupEvent({ text: '@大肥鱼 /infinity on', msgId: 'ADMIN_1', memberRole: 'admin' }),
      groupEvent({ text: '@大肥鱼 /voice on', msgId: 'ADMIN_2', memberRole: 'admin' }),
      groupEvent({ text: '@大肥鱼 /think mid', msgId: 'ADMIN_3', memberRole: 'admin' }),
      groupEvent({ text: '@大肥鱼 /web off', msgId: 'ADMIN_4', memberRole: 'admin' }),
      groupEvent({ text: '@大肥鱼 /model raw', msgId: 'ADMIN_5', memberRole: 'admin' }),
      groupEvent({ text: '@大肥鱼 /new', msgId: 'ADMIN_6', memberRole: 'admin' }),
    ],
  })
  assertChildOk(run, 'admin-role')
  const joined = groupReplies().join('\n')
  assert.ok(!joined.includes(GROUP_DENY_REPLY), joined)
  for (const expected of ['infinity=on', '语音=on', 'think=mid', 'web=off', 'OK route=raw', '已新建对话']) {
    assert.ok(joined.includes(expected), `缺少成功回复：${expected}\n${joined}`)
  }
  assert.equal(run.runtime?.model, 'raw')
  assert.equal(run.runtime?.think, 'mid')
  assert.equal(run.runtime?.web, false)
  assert.equal(run.runtime?.infinity, true)
})

await test('E2E：群主（member_role=owner） /voice on → 成功', async () => {
  mock.apiRequests = []
  const run = await runSelftest({
    name: 'owner-role',
    events: [groupEvent({ text: '@大肥鱼 /voice on', msgId: 'OWNER_1', memberRole: 'owner' })],
  })
  assertChildOk(run, 'owner-role')
  assert.ok(groupReplies()[0].includes('语音=on'), groupReplies()[0])
})

await test('E2E：Bot owner（owner.json 匹配）即使 member_role=member 也能改设置', async () => {
  mock.apiRequests = []
  const run = await runSelftest({
    name: 'bot-owner',
    owner: { openid: OWNER_OPENID, claimedAt: '2026-10-22T09:00:00+08:00', via: 'test' },
    events: [
      groupEvent({ text: '@大肥鱼 /model kb', msgId: 'BOTOWNER_1', member: OWNER_OPENID, memberRole: 'member' }),
      groupEvent({ text: '@大肥鱼 /version', msgId: 'BOTOWNER_2', member: OWNER_OPENID, memberRole: 'member' }),
      groupEvent({ text: '@大肥鱼 /status', msgId: 'BOTOWNER_3', member: OWNER_OPENID, memberRole: 'member' }),
    ],
  })
  assertChildOk(run, 'bot-owner')
  const joined = groupReplies().join('\n')
  assert.ok(joined.includes('OK route=kb'), joined)
  assert.ok(joined.includes('bridge=0.11.5 commands=1.15.0'), `版本应已升级：${joined}`)
  assert.ok(joined.includes('route=kb'), joined)
})

await test('E2E：allowedOpenIds 用户可改设置', async () => {
  mock.apiRequests = []
  const run = await runSelftest({
    name: 'allowed-user',
    config: { allowedOpenIds: [ALLOWED_OPENID] },
    events: [
      groupEvent({ text: '@大肥鱼 /model kb', msgId: 'ALLOWED_1', member: ALLOWED_OPENID, memberRole: 'member' }),
    ],
  })
  assertChildOk(run, 'allowed-user')
  assert.ok(groupReplies()[0].includes('OK route=kb'), groupReplies()[0])
})

await test('E2E：普通群成员只读可用（/help /quota /infinity status /voice list）', async () => {
  mock.apiRequests = []
  const run = await runSelftest({
    name: 'member-readonly',
    events: [
      groupEvent({ text: '@大肥鱼 /help', msgId: 'READ_1', memberRole: 'member' }),
      groupEvent({ text: '@大肥鱼 /quota', msgId: 'READ_2', memberRole: 'member' }),
      groupEvent({ text: '@大肥鱼 /infinity status', msgId: 'READ_3', memberRole: 'member' }),
      groupEvent({ text: '@大肥鱼 /voice list', msgId: 'READ_4', memberRole: 'member' }),
    ],
  })
  assertChildOk(run, 'member-readonly')
  const replies = groupReplies()
  assert.equal(replies.length, 4)
  assert.ok(replies[0].includes('群友只读可用 2 条'))
  assert.ok(!replies[0].includes('/model'))
  assert.ok(/今日 token 用量|每日配额未启用/u.test(replies[1]), replies[1])
  assert.ok(replies[2].includes('infinity=off'))
  assert.ok(replies[3].includes('可用音色'), replies[3])
  assert.ok(!replies.join('\n').includes(GROUP_DENY_REPLY))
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
