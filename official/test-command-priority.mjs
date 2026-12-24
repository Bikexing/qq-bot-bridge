#!/usr/bin/env node
// QQ 官方机器人 · 指令优先级（先判指令、后判冷却/限流）全 mock 自测（bridge v0.3.7）
// 运行：node official\test-command-priority.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖：
//   1. parseCommand：/ 与 ／ 前缀；已知/未知/非指令的「是否指令通道」判定；
//   2. 群聊冷却窗口内发指令 → 正常回执，无 group_rate_limited / rate_limit_replied /「喘口气」文案；
//   3. 群聊连续 3 条指令（0ms 间隔）→ 3 条回执、api_send_group=3、限流计数 0、不调模型、不占配额；
//   4. 群聊指令不刷新成员冷却时间戳（普通→指令→普通，第三条仍被限流拦截）；
//   5. 群聊普通消息仍受限流（回归）；
//   6. 群聊未知指令 /whatever 在冷却窗口内 → 回「未知指令」，不被限流吞；
//   7. 群聊全角 ／help 同样走指令通道；
//   8. 私聊冷却窗口内发指令 → 正常回执，无 rate_limited / rate_limit_replied；
//   9. 私聊连续 3 条指令 → 3 条回执、限流 0、不调模型、不占配额；
//  10. 私聊普通消息仍受限流（回归）；
//  11. 私聊未知指令在冷却窗口内 → 回「未知指令」；
//  12. 群+私聊交叉 6 条指令 → 6 条回执、限流 0；
//  13. CLI --check-config → exit 0（回归）。
//
// 原则：
//   - 不连接腾讯 WebSocket / token 端点，不发真实消息，不重启任何线上进程；
//   - 模型与 QQ API 用本进程内 mock HTTP 服务（随机端口）；
//   - 桥接子进程通过 QQBOT_SELFTEST_EVENTS 注入事件，走正式 handleEvent 链路；
//   - 临时目录在结束时删除。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { RATE_LIMIT_REPLY_DEFAULTS } from './bridge.mjs'
import { parseCommand } from './commands.mjs'
import { quotaDateOf } from './quota.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const PERSONA = join(HERE, '..', 'persona', 'system-prompt-official.txt')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-command-priority-'))
const TEST_TOKEN = 'TEST_ACCESS_TOKEN_NOT_REAL'

// 冷却窗口拉长到 15s：整条 selftest 事件链一定落在同一窗口内，测「窗口内」不靠机器速度。
const COOLDOWN_MS = 15_000
const DEFAULT_GROUP = RATE_LIMIT_REPLY_DEFAULTS.group
const DEFAULT_PRIVATE = RATE_LIMIT_REPLY_DEFAULTS.private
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

function resetMock() {
  mock.modelRequests = []
  mock.apiRequests = []
}

const groupCalls = () => mock.apiRequests.filter((item) => item.path.startsWith('/v2/groups/'))
const c2cCalls = () => mock.apiRequests.filter((item) => item.path.startsWith('/v2/users/'))
const contentOf = (call) => String(call?.body?.content ?? '')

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
    // 冷却窗口：成员/群都 15s，保证同一 selftest 里的普通消息一定命中「冷却中」。
    groupRateLimitMsPerMember: COOLDOWN_MS,
    groupRateLimitMsPerGroup: COOLDOWN_MS,
    emoji: { enabled: false, scope: 'off' },
    vision: {
      enabled: false,
      scope: 'off',
      model: 'deepseek-flash',
      maxTokens: 2000,
      maxImages: 2,
      maxBytes: 5242880,
      timeoutMs: 60000,
    },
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
    rateLimitMsPerUser: COOLDOWN_MS,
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
      timestamp: '2026-10-22T23:00:00+08:00',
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
      timestamp: '2026-10-22T23:00:00+08:00',
      author: { user_openid: openid },
    },
  }
}

function testEnv({ configPath, stateDir, gatekeeperPath, eventsPath = '' }) {
  return {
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

  const env = testEnv({ configPath, stateDir, gatekeeperPath, eventsPath })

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

// 指令通道必须完全跳过限流：既没有限流判定日志、也没有「喘口气」提示。
function assertNoCooldown(run, label) {
  assert.equal(eventsOf(run, 'rate_limit_replied').length, 0, `${label}：不应出现 rate_limit_replied`)
  assert.equal(eventsOf(run, 'rate_limited').length, 0, `${label}：私聊不应出现 rate_limited`)
  assert.equal(eventsOf(run, 'group_rate_limited').length, 0, `${label}：群聊不应出现 group_rate_limited`)
  for (const call of mock.apiRequests) {
    const content = contentOf(call)
    assert.ok(
      content !== DEFAULT_PRIVATE && content !== DEFAULT_GROUP,
      `${label}：回复被「喘口气」顶掉了（${charsOf(content)} 字）：${content}`,
    )
  }
}

// 需要人工核对原始证据时：QQBOT_PRIORITY_EVIDENCE=1 node test-command-priority.mjs
const EVIDENCE = process.env.QQBOT_PRIORITY_EVIDENCE === '1'
function printEvidence(run, label) {
  if (!EVIDENCE) return
  const wanted = new Set([
    'group_received', 'command_received', 'command_priority', 'group_command_reply',
    'group_rate_limited', 'rate_limit_replied', 'api_send_group',
  ])
  console.log(`  EVIDENCE ${label}:`)
  for (const record of logRecords(`${run.stdout}\n${run.stderr}`)) {
    if (!wanted.has(record.event)) continue
    console.log(`    ${JSON.stringify(record)}`)
  }
  for (const call of mock.apiRequests) {
    console.log(`    send ${call.path} body.content=${JSON.stringify(contentOf(call))}`)
  }
}

await startMockServer()

// ---------------------------------------------------------------------------
// 一、纯函数：什么算「指令通道」
// ---------------------------------------------------------------------------

await test('parseCommand：/ 与 ／ 前缀、已知/未知、非指令（指令通道判定）', () => {
  const known = parseCommand('/status')
  assert.equal(known?.isCommand, true)
  assert.equal(known?.known, true)
  assert.equal(known?.name, 'status')

  assert.equal(parseCommand('／status')?.known, true, '全角斜杠也算指令')
  assert.equal(parseCommand('/model local')?.name, 'model', '带参数仍是同一条指令')
  assert.equal(parseCommand('  /help  ')?.known, true, '首尾空白不影响')

  const unknown = parseCommand('/whatever')
  assert.equal(unknown?.isCommand, true, '未知指令也必须进指令通道（要回「未知指令」提示）')
  assert.equal(unknown?.known, false)
  assert.equal(parseCommand('/')?.isCommand, true, '只有斜杠也算指令通道')

  assert.equal(parseCommand('你好'), null, '普通消息不是指令')
  assert.equal(parseCommand('   '), null)
})

// ---------------------------------------------------------------------------
// 二、群聊：指令先于限流
// ---------------------------------------------------------------------------

await test('E2E 群聊：冷却窗口内发指令 → 正常回执，无「喘口气」、无 rate_limit_replied', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'group-command-in-window',
    events: [
      groupEvent({ text: '@大肥鱼 你好', msgId: 'GCP_1' }),
      groupEvent({ text: '@大肥鱼 /help', msgId: 'GCP_2' }),
    ],
  })
  assertChildOk(run, 'group-command-in-window')
  assert.equal(mock.modelRequests.length, 1, '指令不调模型（只有普通消息 1 次）')
  assert.equal(groupCalls().length, 2, '普通回复 1 条 + 指令回执 1 条')
  assert.ok(contentOf(groupCalls()[1]).includes('指令'), `指令回执异常：${contentOf(groupCalls()[1])}`)
  assertNoCooldown(run, '群聊指令')

  const received = eventsOf(run, 'command_received')
  assert.equal(received.length, 1)
  assert.equal(received[0].known, true)
  assert.equal(eventsOf(run, 'group_command_reply').length, 1)

  // v0.3.7 证据日志：指令在限流之前处理，且不刷新冷却/不占配额。
  const priority = eventsOf(run, 'command_priority')
  assert.equal(priority.length, 1, '应记录 command_priority 证据')
  assert.equal(priority[0].rateLimit, 'skipped')
  assert.equal(priority[0].cooldown, 'not-refreshed')
  assert.equal(priority[0].quota, 'skipped')
  assert.equal(quotaRequests(run), 2, '只有普通消息占配额（群+用户各 1）')
  printEvidence(run, '群聊冷却窗口内 /help')
})

await test('E2E 群聊：连续 3 条指令（0ms 间隔）→ 3 条回执、api_send_group=3、限流计数 0', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'group-three-commands',
    events: [
      groupEvent({ text: '@大肥鱼 /help', msgId: 'G3C_1' }),
      groupEvent({ text: '@大肥鱼 /model', msgId: 'G3C_2' }),
      groupEvent({ text: '@大肥鱼 /help', msgId: 'G3C_3' }),
    ],
  })
  assertChildOk(run, 'group-three-commands')
  assert.equal(groupCalls().length, 3, '3 条指令都要回执')
  assert.equal(eventsOf(run, 'api_send_group').length, 3, 'api_send_group 计数应为 3')
  assert.equal(eventsOf(run, 'command_received').length, 3)
  assert.equal(eventsOf(run, 'group_command_reply').length, 3)
  assert.equal(eventsOf(run, 'command_priority').length, 3)
  assert.equal(mock.modelRequests.length, 0, '指令不调模型')
  assert.equal(quotaRequests(run), 0, '指令不消耗 token 配额')
  assertNoCooldown(run, '群聊连续指令')
  // 群内 /model 改档需群管理：普通成员收到的是「无权」回执——同样是回执，绝不被限流顶掉。
  const replies = eventsOf(run, 'group_command_reply')
  for (const item of replies) {
    assert.equal(item.status, 200, `指令回执发送失败：${JSON.stringify(item)}`)
    assert.ok(Number(item.replyChars) > 0, `指令回执为空：${JSON.stringify(item)}`)
  }
})

await test('E2E 群聊：指令不刷新成员冷却时间戳（普通→指令→普通，第三条仍被拦）', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'group-command-no-refresh',
    events: [
      groupEvent({ text: '@大肥鱼 你好', msgId: 'GNR_1' }),
      groupEvent({ text: '@大肥鱼 /help', msgId: 'GNR_2' }),
      groupEvent({ text: '@大肥鱼 再说一句', msgId: 'GNR_3' }),
    ],
  })
  assertChildOk(run, 'group-command-no-refresh')
  assert.equal(mock.modelRequests.length, 1, '只有第一条普通消息调模型')
  assert.equal(groupCalls().length, 3, '普通回复 1 + 指令回执 1 + 限流提示 1')
  assert.ok(contentOf(groupCalls()[1]).includes('指令'), '中间那条是指令回执')
  assert.equal(contentOf(groupCalls()[2]), DEFAULT_GROUP, '指令之后的普通消息仍受冷却限制 → 回「喘口气」')
  assert.equal(eventsOf(run, 'group_rate_limited').length, 1, '指令没有刷新冷却时间戳')
  assert.equal(eventsOf(run, 'rate_limit_replied').length, 1)
  assert.equal(eventsOf(run, 'command_priority').length, 1)
})

await test('E2E 群聊：普通消息仍受限流（回归）', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'group-normal-regression',
    events: [
      groupEvent({ text: '@大肥鱼 一', msgId: 'GNRM_1' }),
      groupEvent({ text: '@大肥鱼 二', msgId: 'GNRM_2' }),
      groupEvent({ text: '@大肥鱼 三', msgId: 'GNRM_3' }),
    ],
  })
  assertChildOk(run, 'group-normal-regression')
  assert.equal(mock.modelRequests.length, 1, '冷却窗口内只允许首条调模型')
  assert.equal(groupCalls().length, 2, '模型回复 1 + 限流提示 1（30s 去重后不再刷）')
  assert.equal(contentOf(groupCalls()[1]), DEFAULT_GROUP)
  assert.equal(eventsOf(run, 'group_rate_limited').length, 2)
  assert.equal(eventsOf(run, 'rate_limit_replied').length, 1)
})

await test('E2E 群聊：未知指令 /whatever 在冷却窗口内 → 回「未知指令」，不被限流吞', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'group-unknown-command',
    events: [
      groupEvent({ text: '@大肥鱼 你好', msgId: 'GUC_1' }),
      groupEvent({ text: '@大肥鱼 /whatever', msgId: 'GUC_2' }),
    ],
  })
  assertChildOk(run, 'group-unknown-command')
  assert.equal(groupCalls().length, 2)
  assert.ok(contentOf(groupCalls()[1]).includes('未知指令'), `未知指令回执异常：${contentOf(groupCalls()[1])}`)
  const received = eventsOf(run, 'command_received')
  assert.equal(received.length, 1)
  assert.equal(received[0].known, false, '未知指令也要进指令通道并记 known=false')
  assertNoCooldown(run, '群聊未知指令')
})

await test('E2E 群聊：全角 ／help 同样走指令通道（冷却窗口内也回执）', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'group-fullwidth-command',
    events: [
      groupEvent({ text: '@大肥鱼 你好', msgId: 'GFW_1' }),
      groupEvent({ text: '@大肥鱼 ／help', msgId: 'GFW_2' }),
    ],
  })
  assertChildOk(run, 'group-fullwidth-command')
  assert.equal(groupCalls().length, 2)
  assert.ok(contentOf(groupCalls()[1]).includes('指令'), `全角指令回执异常：${contentOf(groupCalls()[1])}`)
  assert.equal(eventsOf(run, 'command_received')[0]?.known, true)
  assertNoCooldown(run, '群聊全角指令')
})

// ---------------------------------------------------------------------------
// 三、私聊：同样规则
// ---------------------------------------------------------------------------

await test('E2E 私聊：冷却窗口内发指令 → 正常回执，无 rate_limited / rate_limit_replied', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'private-command-in-window',
    events: [
      c2cEvent({ text: '你好', msgId: 'PCP_1' }),
      c2cEvent({ text: '/model', msgId: 'PCP_2' }),
    ],
  })
  assertChildOk(run, 'private-command-in-window')
  assert.equal(mock.modelRequests.length, 1)
  assert.equal(c2cCalls().length, 2)
  assert.ok(contentOf(c2cCalls()[1]).includes('当前 route='), `指令回执异常：${contentOf(c2cCalls()[1])}`)
  assertNoCooldown(run, '私聊指令')
  assert.equal(eventsOf(run, 'command_received').length, 1)
  assert.equal(eventsOf(run, 'command_reply').length, 1)
  const priority = eventsOf(run, 'command_priority')
  assert.equal(priority.length, 1)
  assert.equal(priority[0].channel, 'c2c')
  assert.equal(quotaRequests(run), 1, '只有普通消息占配额')
})

await test('E2E 私聊：连续 3 条指令（0ms 间隔）→ 全部回执、限流 0、不调模型', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'private-three-commands',
    events: [
      c2cEvent({ text: '/help', msgId: 'P3C_1' }),
      c2cEvent({ text: '/model', msgId: 'P3C_2' }),
      c2cEvent({ text: '/think', msgId: 'P3C_3' }),
    ],
  })
  assertChildOk(run, 'private-three-commands')
  assert.equal(c2cCalls().length, 3)
  assert.equal(eventsOf(run, 'command_received').length, 3)
  assert.equal(eventsOf(run, 'command_reply').length, 3)
  assert.equal(eventsOf(run, 'command_priority').length, 3)
  assert.equal(mock.modelRequests.length, 0)
  assert.equal(quotaRequests(run), 0)
  assertNoCooldown(run, '私聊连续指令')
})

await test('E2E 私聊：普通消息仍受限流（回归）', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'private-normal-regression',
    events: [
      c2cEvent({ text: '一', msgId: 'PNRM_1' }),
      c2cEvent({ text: '二', msgId: 'PNRM_2' }),
      c2cEvent({ text: '三', msgId: 'PNRM_3' }),
    ],
  })
  assertChildOk(run, 'private-normal-regression')
  assert.equal(mock.modelRequests.length, 1)
  assert.equal(c2cCalls().length, 2, '模型回复 1 + 限流提示 1（30s 去重后不再刷）')
  assert.equal(contentOf(c2cCalls()[1]), DEFAULT_PRIVATE)
  assert.equal(eventsOf(run, 'rate_limited').length, 2)
  assert.equal(eventsOf(run, 'rate_limit_replied').length, 1)
})

await test('E2E 私聊：未知指令 /whatever 在冷却窗口内 → 回「未知指令」', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'private-unknown-command',
    events: [
      c2cEvent({ text: '你好', msgId: 'PUC_1' }),
      c2cEvent({ text: '/whatever', msgId: 'PUC_2' }),
    ],
  })
  assertChildOk(run, 'private-unknown-command')
  assert.equal(c2cCalls().length, 2)
  assert.ok(contentOf(c2cCalls()[1]).includes('未知指令'), `未知指令回执异常：${contentOf(c2cCalls()[1])}`)
  assert.equal(eventsOf(run, 'command_received')[0]?.known, false)
  assertNoCooldown(run, '私聊未知指令')
})

// ---------------------------------------------------------------------------
// 四、群/私聊交叉 + CLI 回归
// ---------------------------------------------------------------------------

await test('E2E 群+私聊交叉：6 条指令（0ms 间隔）→ 6 条回执、限流 0、互不影响', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'cross-channel-commands',
    events: [
      groupEvent({ text: '@大肥鱼 /help', msgId: 'XC_1' }),
      c2cEvent({ text: '/help', msgId: 'XC_2' }),
      groupEvent({ text: '@大肥鱼 /model', msgId: 'XC_3' }),
      c2cEvent({ text: '/model', msgId: 'XC_4' }),
      groupEvent({ text: '@大肥鱼 /help', msgId: 'XC_5' }),
      c2cEvent({ text: '/think', msgId: 'XC_6' }),
    ],
  })
  assertChildOk(run, 'cross-channel-commands')
  assert.equal(groupCalls().length, 3)
  assert.equal(c2cCalls().length, 3)
  assert.equal(eventsOf(run, 'command_received').length, 6)
  assert.equal(eventsOf(run, 'command_priority').length, 6)
  assert.equal(mock.modelRequests.length, 0)
  assert.equal(quotaRequests(run), 0)
  assertNoCooldown(run, '群+私聊交叉指令')
})

await test('CLI --check-config：exit 0（回归）', () => {
  const dir = nextDir('check-config')
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const configPath = join(dir, 'config.json')
  const gatekeeperPath = join(dir, 'gatekeeper.log')
  writeJson(configPath, baseConfig())
  writeFileSync(gatekeeperPath, '[窗口内 00:00-24:00]\n', 'utf8')

  const result = spawnSync(process.execPath, [BRIDGE, '--check-config'], {
    cwd: HERE,
    windowsHide: true,
    encoding: 'utf8',
    env: testEnv({ configPath, stateDir, gatekeeperPath }),
  })
  assert.equal(result.status, 0, `--check-config 应 exit 0；stdout=${String(result.stdout).slice(0, 500)}`)
  assert.ok(String(result.stdout).includes('[check-config]'), '应打印配置检查头')
  assert.ok(String(result.stdout).includes('config 合法: 是'), '配置应合法')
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
