#!/usr/bin/env node
// 指令系统 + 可用性状态机 + 通知 的离线自测（纯函数单测 + bridge CLI 端到端）。
// 运行：node official\test-commands.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 原则：不联网、不发 QQ 消息、不启停任何进程、不写生产 state（临时目录用完就删）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  COMMANDS,
  COMMAND_GROUPS,
  COMMANDS_VERSION,
  DENY_REPLY,
  MODEL_PRESETS,
  OWNER_COMMANDS,
  PERMISSIONS,
  PUBLIC_COMMANDS,
  THINK_PRESETS,
  applySoftSwitches,
  applyThinkingOverride,
  appendDebugBlock,
  buildChatRequestBody,
  commandPermission,
  formatDebugBlock,
  formatHelp,
  handleCommand,
  isPublicCommand,
  parseCommand,
  redactText,
  resolveCommand,
} from './commands.mjs'
import {
  AVAILABILITY_STATES,
  DEFAULT_WINDOW,
  WARMUP_MS,
  WARMUP_TEXT,
  buildChannelRecord,
  evaluateAvailability,
  formatShanghaiIso,
  loadAvailability,
  normalizeChannel,
  normalizeMaintenance,
  parseUntil,
  parseWindowSpec,
  recordTransition,
  shanghaiParts,
  shouldBlockChat,
  unavailableReply,
  warmupLine,
  windowInstants,
} from './availability.mjs'
import {
  buildNotificationText,
  notifyTransition,
  resolveOwnerOpenIds,
  shouldNotify,
} from './notify.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const CONFIG_PATH = join(HERE, 'config.official.json')
const STATE_ROOT = join(HERE, 'state')
const SECRET = 'TEST_SECRET_SHOULD_NOT_LEAK_9f3c'
const OPENID = 'OPENID_SELF_123456'
const OWNER_OPENID = 'MOCK_OWNER_OPENID_0001'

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
    const message = redactText(String(error?.stack || error), [SECRET])
    for (const line of message.split('\n').slice(0, 6)) console.log(`     ${line}`)
  }
}

// ---------------------------------------------------------------------------
// 固定时间点（避免测试结果随运行时刻漂移）
// ---------------------------------------------------------------------------

const NOW_MS = Date.parse('2026-10-20T20:30:00+08:00')
const AT_OPEN_MS = Date.parse('2026-10-20T19:02:00+08:00')
const NIGHT_MS = Date.parse('2026-10-21T03:00:00+08:00')

// ---------------------------------------------------------------------------
// 指令 harness（纯本地，无 IO）
// ---------------------------------------------------------------------------

function routeFor(key) {
  if (key === 'local') {
    return { endpoint: MODEL_PRESETS.local.baseURL, model: MODEL_PRESETS.local.model }
  }
  if (key === 'cloud') {
    return { endpoint: MODEL_PRESETS.cloud.baseURL, model: MODEL_PRESETS.cloud.model }
  }
  return { endpoint: 'http://127.0.0.1:8083/v1', model: 'deepseek-flash-kb' }
}

function defaultAvailability(overrides = {}) {
  return {
    state: 'open',
    stateSource: 'window',
    window: '19:00-24:00',
    windowSource: 'channel.json',
    inWindow: true,
    nextOpen: '2026-10-21T19:00:00+08:00',
    nextClose: '2026-10-21T00:00:00+08:00',
    nextOpenText: '10-21 19:00',
    nextCloseText: '10-21 00:00',
    maintenance: {
      active: false,
      expired: false,
      present: false,
      reason: '',
      until: '',
      untilText: '',
      untilKnown: false,
      invalidUntil: false,
    },
    warmupDue: false,
    warmupSource: '',
    channel: { present: true, valid: true, state: 'open', updatedAt: '2026-10-20T20:00:00+08:00', fresh: true },
    ...overrides,
  }
}

function makeHarness(text, options = {}) {
  const runtime = {
    version: 1,
    admin: { ownerOpenId: '', lastAdminOpenId: '' },
    debug: false,
    model: 'config',
    ctx: null,
    kb: true,
    web: true,
    think: null,
    updatedAt: '',
    ...(options.runtime || {}),
  }
  const owner = {
    openid: options.isOwner ? OPENID : (options.ownerOpenId || ''),
    claimedAt: '',
    via: '',
  }
  const availability = options.availability || defaultAvailability()
  const calls = {
    status: 0,
    persist: 0,
    reset: [],
    reload: 0,
    bench: 0,
    logs: 0,
    logCount: null,
    claimOwner: null,
    events: [],
  }
  const logs = Array.isArray(options.logs) ? options.logs : []
  const auth = {
    isOwner: options.isOwner === true,
    isAllowed: options.isAllowed === true,
    claimEnabled: options.claimEnabled === true,
    canBootstrapOwner: options.canBootstrapOwner === true,
    verifyClaim: (token) => options.claimEnabled === true && token === 'good-token',
  }
  const deps = {
    now: () => Date.now(),
    uptimeSec: () => 3600,
    availability: () => availability,
    status: () => {
      calls.status += 1
      const info = routeFor(runtime.model)
      return {
        route: runtime.model === 'config' ? 'model' : runtime.model,
        endpoint: info.endpoint,
        model: info.model,
        fallbackEndpoint: 'https://api.deepseek.com/v1',
        fallbackModel: 'deepseek-chat',
        personaChars: 1951,
        ctxTurns: runtime.ctx ?? 6,
        uptimeSec: 3600,
        lastReplyMs: 1234,
        kb: runtime.kb,
        web: runtime.web,
        totalMessages: 12,
        totalCommands: 3,
        totalReplies: 9,
        debug: runtime.debug,
        think: runtime.think || 'config',
        owner: owner.openid ? (owner.openid === OPENID ? 'yes' : 'other') : 'none',
        claimEnabled: auth.claimEnabled,
        channel: availability.state,
      }
    },
    resetContext: (id) => {
      calls.reset.push(id)
      return 5
    },
    persistRuntime: () => {
      calls.persist += 1
      return true
    },
    claimOwner: (id, via) => {
      calls.claimOwner = { id, via }
      if (options.claimOwnerOk === false) return false
      owner.openid = id
      owner.via = via
      return true
    },
    verifyClaim: (token) => options.claimEnabled === true && token === 'good-token',
    claimEnabled: options.claimEnabled === true,
    reload: async () => {
      calls.reload += 1
      return options.reloadResult || {
        ok: true,
        persona: 'system-prompt-official.txt',
        personaChars: 1951,
        model: 'deepseek-flash-kb',
        endpoint: 'http://127.0.0.1:8083/v1',
      }
    },
    bench: async () => {
      calls.bench += 1
      return options.benchResult || {
        ok: true,
        route: 'cloud',
        endpoint: 'http://127.0.0.1:8083/v1',
        model: 'deepseek-flash-kb',
        durationMs: 1000,
        promptTokens: 100,
        completionTokens: 50,
        tps: 50,
        finishReason: 'stop',
      }
    },
    recentLogs: (count) => {
      calls.logs += 1
      calls.logCount = count
      return logs.slice(-count)
    },
    timeInfo: () => ({
      window: '19:00-24:00',
      active: true,
      now: '20:06:13',
      nextLabel: '窗口关闭',
      nextAt: '24:00',
      remaining: '3h54m',
      source: 'gatekeeper.log',
    }),
    routeInfo: (key) => routeFor(key),
    logEvent: (event, fields) => {
      calls.events.push({ event, fields })
    },
    redact: (value) => redactText(value, [SECRET]),
    info: {
      version: '0.2.0',
      commandsVersion: COMMANDS_VERSION,
      nodeVersion: 'v24.19.0',
      pid: 12345,
      startedAt: '2026-10-20T19:25:53+08:00',
    },
  }
  const ctx = {
    text,
    parsed: parseCommand(text),
    openid: OPENID,
    runtime,
    auth,
    deps,
  }
  return { ctx, runtime, calls, auth, deps, owner, availability, run: () => handleCommand(ctx) }
}

// ---------------------------------------------------------------------------
// CLI / 临时 state 目录工具
// ---------------------------------------------------------------------------

function runNode(args, options = {}) {
  return spawnSync(process.execPath, args, {
    cwd: HERE,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    ...options,
  })
}

function parseJsonOutput(result, label) {
  assert.equal(result.status, 0, `${label} 退出码应为 0，实际 ${result.status}；stderr=${result.stderr}`)
  const text = String(result.stdout || '').trim()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} 输出不是 JSON：${text.slice(0, 400)}`)
  }
}

function makeStateDir(name) {
  const dir = join(STATE_ROOT, `_selftest-${name}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

function removeStateDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // 清理失败不影响测试结论
  }
}

function writeJson(dir, file, value) {
  writeFileSync(join(dir, file), `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readJson(dir, file) {
  return JSON.parse(readFileSync(join(dir, file), 'utf8').replace(/^\uFEFF/, ''))
}

function envFor(stateDir) {
  return { ...process.env, QQBOT_STATE_DIR: stateDir }
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function minuteText(total) {
  const value = ((total % 1440) + 1440) % 1440
  return `${pad2(Math.floor(value / 60))}:${pad2(value % 60)}`
}

// 覆盖「当前时刻」的窗口：前后各 120 分钟（跨零点也成立）
function windowCoveringNow(nowMs) {
  const minutes = shanghaiParts(nowMs).minutes
  return `${minuteText(minutes - 120)}-${minuteText(minutes + 120)}`
}

// 一定不含「当前时刻」的窗口：1 分钟窗口，落在 2 小时后
function windowNotCoveringNow(nowMs) {
  const minutes = shanghaiParts(nowMs).minutes
  const start = minutes + 120
  return `${minuteText(start)}-${minuteText(start + 1)}`
}

function channelRecord(overrides = {}) {
  const nowMs = overrides.nowMs || Date.now()
  return {
    state: 'open',
    window: DEFAULT_WINDOW,
    nextOpen: formatShanghaiIso(nowMs + 8 * 3600 * 1000),
    nextClose: formatShanghaiIso(nowMs + 4 * 3600 * 1000),
    maintenance: { reason: '', until: '' },
    updatedAt: formatShanghaiIso(nowMs),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// 1. 语法解析（10 条）
// ---------------------------------------------------------------------------

await test('解析 /help', () => {
  const parsed = parseCommand('/help')
  assert.equal(parsed.isCommand, true)
  assert.equal(parsed.known, true)
  assert.equal(parsed.name, 'help')
  assert.deepEqual(parsed.args, [])
})

await test('解析全角前缀 ／status', () => {
  const parsed = parseCommand('／status')
  assert.equal(parsed.name, 'status')
  assert.equal(parsed.known, true)
})

await test('命令名大小写不敏感 /HeLp', () => {
  assert.equal(parseCommand('/HeLp').name, 'help')
  assert.equal(parseCommand('/MODEL(local)').name, 'model')
})

await test('空格参数 /ctx 4', () => {
  assert.deepEqual(parseCommand('/ctx 4').args, ['4'])
})

await test('括号参数 /model(local)', () => {
  assert.deepEqual(parseCommand('/model(local)').args, ['local'])
})

await test('全角括号 /model（cloud）', () => {
  assert.deepEqual(parseCommand('/model（cloud）').args, ['cloud'])
})

await test('多余空白 /  status', () => {
  const parsed = parseCommand('/   status   ')
  assert.equal(parsed.name, 'status')
  assert.deepEqual(parsed.args, [])
})

await test('普通文本不当作指令', () => {
  assert.equal(parseCommand('hello /help'), null)
  assert.equal(parseCommand(''), null)
})

await test('未知指令 /unknown', () => {
  const parsed = parseCommand('/unknown')
  assert.equal(parsed.isCommand, true)
  assert.equal(parsed.known, false)
  assert.equal(parsed.name, 'unknown')
})

await test('单独斜杠 / 视为空指令', () => {
  const parsed = parseCommand('/')
  assert.equal(parsed.isCommand, true)
  assert.equal(parsed.known, false)
  assert.equal(parsed.name, '')
})

// ---------------------------------------------------------------------------
// 2. 权限模型：17 条 × 3 类用户矩阵 + 隐藏断言（12 条）
// ---------------------------------------------------------------------------

await test('指令表恰好 21 条（v1.11.0 新增 /forget），每条都有合法 permission', () => {
  assert.equal(COMMANDS.length, 21)
  for (const command of COMMANDS) {
    assert.ok(PERMISSIONS.includes(command.permission), `${command.name} permission 非法: ${command.permission}`)
    assert.ok(COMMAND_GROUPS.includes(command.group), `${command.name} group 非法`)
    assert.ok(command.usage.startsWith('/'), `${command.name} usage 应以 / 开头`)
    assert.ok(command.desc && command.desc.length > 0, `${command.name} 缺 desc`)
  }
})

await test('public 组恰好 9 条：help/new/forget/model/persona/think/web/quota/voice', () => {
  assert.deepEqual([...PUBLIC_COMMANDS].sort(), ['forget', 'help', 'model', 'new', 'persona', 'quota', 'think', 'voice', 'web'])
  assert.deepEqual([...OWNER_COMMANDS].sort(), [
    'bench', 'ctx', 'debug', 'infinity', 'kb', 'log', 'reload', 'status', 'time', 'version', 'whoami',
  ])
  assert.equal(commandPermission('claim'), 'token')
  assert.equal(isPublicCommand('new'), true)
  assert.equal(isPublicCommand('reset'), true, '/reset 是 /new 的别名，也应视为 public')
  assert.equal(isPublicCommand('status'), false)
})

await test('/new 与 /reset 解析到同一条指令', () => {
  assert.equal(resolveCommand('new').name, 'new')
  assert.equal(resolveCommand('reset').name, 'new')
  assert.equal(resolveCommand('RESET').name, 'new')
  assert.equal(parseCommand('/reset').name, 'reset')
})

await test('权限矩阵 · 普通用户（17 条逐条断言）', async () => {
  for (const command of COMMANDS) {
    if (command.name === 'claim') continue
    const harness = makeHarness(`/${command.name}`)
    const result = await harness.run()
    if (command.permission === 'public') {
      assert.equal(result.executed, true, `public 指令 /${command.name} 应可执行`)
      assert.notEqual(result.reply, DENY_REPLY, `public 指令 /${command.name} 不应被拒`)
    } else {
      assert.equal(result.executed, false, `owner 指令 /${command.name} 不应被执行`)
      assert.equal(result.denied, true, `owner 指令 /${command.name} 应标记 denied`)
      assert.equal(result.reply, DENY_REPLY, `owner 指令 /${command.name} 拒绝语必须唯一且不泄露内容`)
    }
  }
})

await test('权限矩阵 · owner（16 条可执行）', async () => {
  for (const command of COMMANDS) {
    if (command.name === 'claim') continue
    const harness = makeHarness(`/${command.name}`, { isOwner: true })
    const result = await harness.run()
    assert.equal(result.executed, true, `owner 应可执行 /${command.name}：${result.reply}`)
    assert.equal(result.permission, command.permission, `/${command.name} permission 标记不一致`)
  }
})

await test('权限矩阵 · 白名单（16 条可执行）', async () => {
  for (const command of COMMANDS) {
    if (command.name === 'claim') continue
    const harness = makeHarness(`/${command.name}`, { isAllowed: true })
    const result = await harness.run()
    assert.equal(result.executed, true, `白名单应可执行 /${command.name}：${result.reply}`)
  }
})

await test('权限矩阵 · /claim 三类用户都只按口令判定（不因身份放行/拦截）', async () => {
  for (const options of [{}, { isOwner: true }, { isAllowed: true }]) {
    const harness = makeHarness('/claim anything', options)
    const result = await harness.run()
    assert.equal(result.command, 'claim')
    assert.ok(result.reply.includes('claim 未启用'), `claim 未配置时应提示未启用：${result.reply}`)
    assert.equal(harness.calls.claimOwner, null)
  }
})

await test('未授权 /status：拒绝语正确、不执行、不泄露任何状态内容', async () => {
  const harness = makeHarness('/status', { isOwner: false, isAllowed: false })
  const result = await harness.run()
  assert.equal(result.reply, '本鱼只听老大的，这条得加白名单')
  assert.equal(result.reply, DENY_REPLY)
  assert.equal(result.denied, true)
  assert.equal(result.executed, false)
  assert.equal(harness.calls.status, 0, '被拒时不得读取状态')
  for (const leaked of ['route=', 'endpoint=', 'model=', 'uptime=', 'openid=']) {
    assert.ok(!result.reply.includes(leaked), `拒绝语泄露了 ${leaked}`)
  }
})

await test('未授权 /reload /bench /kb /debug 均不产生副作用', async () => {
  const reload = makeHarness('/reload')
  await reload.run()
  assert.equal(reload.calls.reload, 0)
  const bench = makeHarness('/bench')
  await bench.run()
  assert.equal(bench.calls.bench, 0)
  const kb = makeHarness('/kb off')
  await kb.run()
  assert.equal(kb.runtime.kb, true, '/kb 被拒时不得改状态')
  const debug = makeHarness('/debug on')
  await debug.run()
  assert.equal(debug.runtime.debug, false, '/debug 被拒时不得改状态')
})

await test('/help 普通用户只显示 public 组（隐藏 owner 指令）', async () => {
  const harness = makeHarness('/help')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes(`v${COMMANDS_VERSION}`))
  assert.ok(result.reply.includes('普通用户可用 9 条'))
  for (const name of PUBLIC_COMMANDS) {
    assert.ok(result.reply.includes(`/${name}`), `public 组缺 /${name}`)
  }
  for (const name of OWNER_COMMANDS) {
    assert.ok(!result.reply.includes(`/${name}`), `普通用户 /help 不应出现 /${name}`)
  }
  assert.ok(!result.reply.includes('/claim'), '普通用户 /help 不应出现 /claim')
  assert.ok(!result.reply.includes('本鱼'), '/help 应为系统风格')
})

await test('formatHelp 直接调用：public / owner 两套视图', () => {
  const publicView = formatHelp()
  const ownerView = formatHelp({ audience: 'owner' })
  assert.ok(publicView.includes('普通用户可用 9 条'))
  assert.ok(ownerView.includes('共 21 条'))
  for (const command of COMMANDS) {
    assert.ok(ownerView.includes(command.usage), `owner 视图缺 ${command.usage}`)
  }
  for (const name of OWNER_COMMANDS) {
    assert.ok(!publicView.includes(`/${name}`), `public 视图不应出现 /${name}`)
  }
  // owner 视图标出权限：公开 9 条 + owner 11 条 + 口令 1 条
  assert.ok(ownerView.includes('公开 9 条'))
  assert.ok(ownerView.includes('owner'))
})

await test('/help 白名单用户看到全量视图', async () => {
  const harness = makeHarness('/help', { isAllowed: true })
  const result = await harness.run()
  assert.ok(result.reply.includes('共 21 条'))
  assert.ok(result.reply.includes('/status'))
})

// ---------------------------------------------------------------------------
// 3. /help /status /whoami /version /time（10 条）
// ---------------------------------------------------------------------------

await test('未知指令回复引导 /help', async () => {
  const harness = makeHarness('/nope')
  const result = await harness.run()
  assert.equal(result.executed, false)
  assert.ok(result.reply.includes('/help'))
  assert.ok(result.reply.startsWith('未知指令'))
})

await test('/status 一行式且字段齐全（含 channel）', async () => {
  const harness = makeHarness('/status', { isOwner: true })
  const result = await harness.run()
  assert.ok(!result.reply.includes('\n'), '/status 应是一行')
  for (const field of [
    'route=', 'endpoint=', 'model=', 'persona=1951字', 'ctx=6', 'uptime=1h0m',
    'last=1234ms', 'kb=on(软)', 'web=on(软)', 'msgs=12', 'debug=off', 'think=config',
    'channel=open', 'owner=yes',
  ]) {
    assert.ok(result.reply.includes(field), `缺少字段 ${field}：${result.reply}`)
  }
})

await test('/status 在 maintenance 下显示 channel=maintenance', async () => {
  const harness = makeHarness('/status', {
    isOwner: true,
    availability: defaultAvailability({
      state: 'maintenance',
      maintenance: { active: true, expired: false, present: true, reason: '升级', until: '', untilText: '22:30', untilKnown: true, invalidUntil: false },
    }),
  })
  const result = await harness.run()
  assert.ok(result.reply.includes('channel=maintenance'), result.reply)
})

await test('/status 不回显 secret', async () => {
  const harness = makeHarness('/status', { isOwner: true })
  const result = await harness.run()
  assert.ok(!result.reply.includes(SECRET))
})

await test('/whoami owner 返回 openid 与权限级别', async () => {
  const harness = makeHarness('/whoami', { isOwner: true })
  const result = await harness.run()
  assert.ok(result.reply.includes(`openid=${OPENID}`))
  assert.ok(result.reply.includes('权限=owner'))
})

await test('/whoami 白名单用户标记「白名单」', async () => {
  const harness = makeHarness('/whoami', { isAllowed: true })
  const result = await harness.run()
  assert.ok(result.reply.includes('权限=白名单'))
})

await test('/whoami 普通用户被拒（openid 不外泄给非授权用户）', async () => {
  const harness = makeHarness('/whoami')
  const result = await harness.run()
  assert.equal(result.reply, DENY_REPLY)
})

await test('/version 返回版本与启动时间', async () => {
  const harness = makeHarness('/version', { isOwner: true })
  const result = await harness.run()
  for (const field of [
    'bridge=0.2.0', `commands=${COMMANDS_VERSION}`, 'node=v24.19.0',
    '启动=2026-10-20T19:25:53+08:00', 'uptime=1h0m',
  ]) {
    assert.ok(result.reply.includes(field), `缺少 ${field}：${result.reply}`)
  }
})

await test('/time 输出窗口、下次切换与通道状态', async () => {
  const harness = makeHarness('/time', { isOwner: true })
  const result = await harness.run()
  for (const field of [
    '窗口内 19:00-24:00', '现在=20:06:13', '下次=窗口关闭 24:00', '3h54m',
    '来源=gatekeeper.log', '通道=open',
  ]) {
    assert.ok(result.reply.includes(field), `缺少 ${field}：${result.reply}`)
  }
})

await test('/time 在 maintenance 下标注「维护中」', async () => {
  const harness = makeHarness('/time', {
    isOwner: true,
    availability: defaultAvailability({
      state: 'maintenance',
      maintenance: { active: true, expired: false, present: true, reason: '升级', until: '', untilText: '22:30', untilKnown: true, invalidUntil: false },
    }),
  })
  const result = await harness.run()
  assert.ok(result.reply.includes('通道=maintenance（维护中）'), result.reply)
})

// ---------------------------------------------------------------------------
// 4. /debug 与诊断块 / 软开关 / 脱敏（7 条）
// ---------------------------------------------------------------------------

await test('/debug on 打开诊断块并持久化', async () => {
  const harness = makeHarness('/debug on', { isOwner: true })
  const result = await harness.run()
  assert.equal(harness.runtime.debug, true)
  assert.ok(result.reply.includes('debug=on'))
  assert.equal(harness.calls.persist, 1)
})

await test('/debug off 关闭诊断块', async () => {
  const harness = makeHarness('/debug off', { isOwner: true, runtime: { debug: true } })
  const result = await harness.run()
  assert.equal(harness.runtime.debug, false)
  assert.ok(result.reply.includes('debug=off'))
})

await test('formatDebugBlock 包含 route/耗时/tokens/KB/联网/finish', () => {
  const block = formatDebugBlock({
    route: 'cloud',
    model: 'deepseek-flash-kb',
    ms: 1234,
    promptTokens: 100,
    completionTokens: 50,
    kbHits: 3,
    webCount: 1,
    finishReason: 'stop',
    switches: { kb: 'on', web: 'off', think: 'mid' },
  })
  for (const field of [
    'route=cloud', 'model=deepseek-flash-kb', 'ms=1234', 'prompt=100', 'completion=50',
    'kb=3', 'web=1', 'finish=stop', 'switch(kb=on,web=off,think=mid)',
  ]) {
    assert.ok(block.includes(field), `缺少 ${field}`)
  }
})

await test('appendDebugBlock 不超 1200 字且保留诊断块', () => {
  const long = '字'.repeat(1200)
  const block = formatDebugBlock({ route: 'cloud', model: 'm', ms: 1 })
  const output = appendDebugBlock(long, block, 1200)
  assert.ok([...output].length <= 1200, `长度 ${[...output].length}`)
  assert.ok(output.endsWith(block))
})

await test('applySoftSwitches 把约束插在「用户：」之前', () => {
  const messages = [{
    role: 'user',
    content: '【身份设定（必须遵守）】\n人设\n\n【硬性要求】\n要求\n\n用户：今天天气',
  }]
  const output = applySoftSwitches(messages, { kb: false, web: false })
  const content = output[0].content
  const lines = content.split('\n')
  const noticeLine = lines.findIndex((line) => line.includes('调试开关'))
  const userLine = lines.findIndex((line) => line.startsWith('用户：'))
  assert.ok(noticeLine > 0, '缺少软开关约束')
  assert.ok(noticeLine < userLine, '约束必须在用户问题之前')
  assert.ok(content.includes('知识库=关闭'))
  assert.ok(content.includes('联网=关闭'))
  assert.ok(content.endsWith('用户：今天天气'))
})

await test('applySoftSwitches 双开时不改消息', () => {
  const messages = [{ role: 'user', content: '用户：你好' }]
  assert.equal(applySoftSwitches(messages, { kb: true, web: true }), messages)
})

await test('redactText 兜底脱敏 Bearer/sk-/键值', () => {
  const text = `appSecret=${SECRET} Authorization: Bearer abcdefghijklmnop apiKey=sk-abcdefgh12345678`
  const output = redactText(text, [SECRET])
  assert.ok(!output.includes(SECRET))
  assert.ok(!output.includes('abcdefghijklmnop'))
  assert.ok(!output.includes('sk-abcdefgh12345678'))
})

// ---------------------------------------------------------------------------
// 5. /model /think（public 可执行）（7 条）
// ---------------------------------------------------------------------------

await test('/model(local) 普通用户可切换 8081/glm-4-9b', async () => {
  const harness = makeHarness('/model(local)')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.runtime.model, 'local')
  assert.ok(result.reply.includes('http://127.0.0.1:8081/v1'))
  assert.ok(result.reply.includes('glm-4-9b'))
  assert.ok(result.reply.includes('无需重启'))
  assert.ok(harness.calls.persist >= 1)
})

await test('/model(cloud) 后请求体走云端知识库端点/deepseek-flash-kb', async () => {
  const harness = makeHarness('/model(cloud)')
  const result = await harness.run()
  assert.equal(harness.runtime.model, 'cloud')
  assert.equal(MODEL_PRESETS.cloud.baseURL, 'http://127.0.0.1:8085/v1')
  const body = buildChatRequestBody({
    ...MODEL_PRESETS.cloud,
    maxTokens: 1000,
    temperature: 0.75,
  }, [{ role: 'user', content: 'ping' }])
  assert.equal(body.model, 'deepseek-flash-kb')
  assert.ok(result.reply.includes('8085'))
})

await test('/model(model) 回到配置默认端点', async () => {
  const harness = makeHarness('/model(model)', { runtime: { model: 'local' } })
  const result = await harness.run()
  assert.equal(harness.runtime.model, 'config')
  assert.ok(result.reply.includes('route=model'))
})

await test('/think off 后 thinking.type=disabled', async () => {
  const harness = makeHarness('/think off')
  const result = await harness.run()
  assert.equal(harness.runtime.think, 'off')
  const route = applyThinkingOverride({
    ...MODEL_PRESETS.cloud,
    maxTokens: 1000,
    temperature: 0.75,
  }, harness.runtime.think)
  const body = buildChatRequestBody(route, [{ role: 'user', content: 'ping' }])
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.ok(result.reply.includes('"type":"disabled"'))
})

await test('/think low 使用 budget_tokens=128', async () => {
  const harness = makeHarness('/think low')
  await harness.run()
  assert.equal(harness.runtime.think, 'low')
  assert.deepEqual(THINK_PRESETS.low, { type: 'enabled', budget_tokens: 128 })
  assert.deepEqual(applyThinkingOverride({}, 'low').thinking, { type: 'enabled', budget_tokens: 128 })
})

await test('/think mid 使用 budget_tokens=512', async () => {
  const harness = makeHarness('/think mid')
  await harness.run()
  assert.equal(harness.runtime.think, 'mid')
  assert.deepEqual(THINK_PRESETS.mid, { type: 'enabled', budget_tokens: 512 })
})

await test('/think 非法参数不改状态', async () => {
  const harness = makeHarness('/think huge')
  const result = await harness.run()
  assert.equal(harness.runtime.think, null)
  assert.ok(result.reply.includes('用法'))
})

// ---------------------------------------------------------------------------
// 6. /new /reset /ctx /kb /web（7 条）
// ---------------------------------------------------------------------------

await test('/new 普通用户可用：清空本人上下文', async () => {
  const harness = makeHarness('/new')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.deepEqual(harness.calls.reset, [OPENID])
  assert.ok(result.reply.includes('已新建对话'))
  assert.ok(result.reply.includes('5 条消息'))
})

await test('/reset 是 /new 的别名（同一行为，command=new alias=reset）', async () => {
  const harness = makeHarness('/reset')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(result.command, 'new')
  assert.equal(result.alias, 'reset')
  assert.deepEqual(harness.calls.reset, [OPENID])
  assert.ok(result.reply.includes('已新建对话'))
})

await test('/new owner 也可用（不影响权限矩阵）', async () => {
  const harness = makeHarness('/new', { isOwner: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(result.permission, 'public')
})

await test('/ctx 查看与设置（owner）', async () => {
  const view = makeHarness('/ctx', { isOwner: true })
  const viewResult = await view.run()
  assert.ok(viewResult.reply.includes('ctx=6'))
  const set = makeHarness('/ctx 4', { isOwner: true })
  const setResult = await set.run()
  assert.equal(set.runtime.ctx, 4)
  assert.ok(setResult.reply.includes('ctx=4'))
  assert.equal(set.calls.persist, 1)
})

await test('/ctx 99 拒绝越界', async () => {
  const harness = makeHarness('/ctx 99', { isOwner: true })
  const result = await harness.run()
  assert.equal(harness.runtime.ctx, null)
  assert.ok(result.reply.includes('用法'))
})

await test('/kb off owner 可关（普通用户被拒）', async () => {
  const owner = makeHarness('/kb off', { isOwner: true })
  const ownerResult = await owner.run()
  assert.equal(owner.runtime.kb, false)
  assert.ok(ownerResult.reply.includes('软开关'))
  const status = await makeHarness('/status', { isOwner: true, runtime: { kb: false } }).run()
  assert.ok(status.reply.includes('kb=off(软)'))
  const normal = makeHarness('/kb off')
  const normalResult = await normal.run()
  assert.equal(normal.runtime.kb, true)
  assert.equal(normalResult.reply, DENY_REPLY)
})

await test('/web off 普通用户可用（改本人设置）', async () => {
  const harness = makeHarness('/web off')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.runtime.web, false)
  assert.ok(result.reply.includes('web=off'))
})

// ---------------------------------------------------------------------------
// 7. /reload /log /bench /claim + bootstrap（11 条）
// ---------------------------------------------------------------------------

await test('/reload 成功', async () => {
  const harness = makeHarness('/reload', { isOwner: true })
  const result = await harness.run()
  assert.equal(harness.calls.reload, 1)
  assert.ok(result.reply.includes('reload ok'))
  // 该用例走 fixture 人设（1951 字），不要读真实文件
  assert.ok(result.reply.includes('persona=system-prompt-official.txt(1951字)'))
})

await test('/reload 失败保留旧配置', async () => {
  const harness = makeHarness('/reload', {
    isOwner: true,
    reloadResult: { ok: false, reason: '人设缺少官方版必需条款「仅私聊」' },
  })
  const result = await harness.run()
  assert.ok(result.reply.includes('reload 失败'))
  assert.ok(result.reply.includes('已保留旧配置'))
})

await test('/log 输出最近事件并脱敏', async () => {
  const logs = [{
    ts: '2026-10-20T12:00:00.000Z',
    level: 'error',
    event: 'c2c_send_failed',
    route: 'cloud',
    error: `appSecret=${SECRET}`,
  }]
  const harness = makeHarness('/log 5', { isOwner: true, logs })
  const result = await harness.run()
  assert.equal(harness.calls.logCount, 5)
  assert.ok(result.reply.includes('c2c_send_failed'))
  assert.ok(!result.reply.includes(SECRET), '/log 不得回显 secret')
})

await test('/log 默认 10 条、越界拒绝', async () => {
  const logs = Array.from({ length: 20 }, (_, index) => ({
    ts: `2026-10-20T12:00:${String(index).padStart(2, '0')}.000Z`,
    level: 'info',
    event: 'evt',
    count: index,
  }))
  const defaults = makeHarness('/log', { isOwner: true, logs })
  await defaults.run()
  assert.equal(defaults.calls.logCount, 10)
  const invalid = makeHarness('/log 99', { isOwner: true, logs })
  const result = await invalid.run()
  assert.ok(result.reply.includes('用法'))
  assert.equal(invalid.calls.logCount, null)
})

await test('/bench 返回耗时与 tok/s', async () => {
  const harness = makeHarness('/bench', { isOwner: true })
  const result = await harness.run()
  assert.equal(harness.calls.bench, 1)
  assert.ok(result.reply.includes('耗时=1000ms'))
  assert.ok(result.reply.includes('tok/s=50'))
  assert.ok(result.reply.includes('finish=stop'))
})

await test('/bench 无 usage 时标注上游未提供', async () => {
  const harness = makeHarness('/bench', {
    isOwner: true,
    benchResult: {
      ok: true,
      route: 'cloud',
      endpoint: 'http://127.0.0.1:8083/v1',
      model: 'deepseek-flash-kb',
      durationMs: 800,
      promptTokens: null,
      completionTokens: null,
      tps: null,
      finishReason: null,
    },
  })
  const result = await harness.run()
  assert.ok(result.reply.includes('prompt=上游未提供'))
  assert.ok(result.reply.includes('completion=上游未提供'))
  assert.ok(result.reply.includes('tok/s=上游未提供'))
})

await test('/claim 未配置口令时禁用', async () => {
  const harness = makeHarness('/claim anything')
  const result = await harness.run()
  assert.ok(result.reply.includes('claim 未启用'))
  assert.equal(harness.calls.claimOwner, null)
})

await test('/claim 口令错误不写 owner', async () => {
  const harness = makeHarness('/claim wrong', { claimEnabled: true })
  const result = await harness.run()
  assert.ok(result.reply.includes('口令不对'))
  assert.equal(harness.calls.claimOwner, null)
})

await test('/claim 成功且不回显口令', async () => {
  const harness = makeHarness('/claim good-token', { claimEnabled: true })
  const result = await harness.run()
  assert.ok(result.reply.includes('claim 成功'))
  assert.equal(harness.calls.claimOwner?.via, 'claim')
  assert.ok(!result.reply.includes('good-token'))
})

await test('首个调用者 bootstrap 后执行 owner 指令', async () => {
  const harness = makeHarness('/status', { canBootstrapOwner: true, isOwner: false })
  const result = await harness.run()
  assert.equal(result.bootstrap, true)
  assert.equal(result.executed, true)
  assert.equal(harness.calls.claimOwner?.via, 'first-caller')
  assert.ok(result.reply.includes('首个调用者已登记为 owner'))
  assert.ok(result.reply.includes('route='))
})

await test('bootstrap 只对 owner 指令生效，public 指令不触发认领', async () => {
  const harness = makeHarness('/new', { canBootstrapOwner: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.calls.claimOwner, null, 'public 指令不应触发 owner 认领')
})

// ---------------------------------------------------------------------------
// 8. 可用性状态机纯函数（19 条）
// ---------------------------------------------------------------------------

await test('parseWindowSpec 合法/非法', () => {
  assert.equal(parseWindowSpec('19:00-24:00').spec, '19:00-24:00')
  assert.equal(parseWindowSpec('22:00-02:00').crossMidnight, true)
  assert.equal(parseWindowSpec('19:00-24:30'), null)
  assert.equal(parseWindowSpec('25:00-26:00'), null)
  assert.equal(parseWindowSpec('19:00-19:00'), null)
  assert.equal(parseWindowSpec(''), null)
})

await test('windowInstants：窗口内 → 下次开=明天、下次关=今天 24:00', () => {
  const window = parseWindowSpec('19:00-24:00')
  const instants = windowInstants(NOW_MS, window)
  assert.equal(instants.inWindow, true)
  assert.equal(formatShanghaiIso(instants.nextOpenMs), '2026-10-21T19:00:00+08:00')
  assert.equal(formatShanghaiIso(instants.nextCloseMs), '2026-10-21T00:00:00+08:00')
})

await test('windowInstants：窗口外 → 下次开=今天 19:00', () => {
  const window = parseWindowSpec('19:00-24:00')
  const instants = windowInstants(NIGHT_MS, window)
  assert.equal(instants.inWindow, false)
  assert.equal(formatShanghaiIso(instants.nextOpenMs), '2026-10-21T19:00:00+08:00')
})

await test('windowInstants：跨零点窗口（22:00-02:00）', () => {
  const window = parseWindowSpec('22:00-02:00')
  assert.equal(windowInstants(Date.parse('2026-10-20T23:00:00+08:00'), window).inWindow, true)
  assert.equal(windowInstants(Date.parse('2026-10-21T01:00:00+08:00'), window).inWindow, true)
  assert.equal(windowInstants(NOW_MS, window).inWindow, false)
})

await test('evaluateAvailability：窗口内 = open，无文案', () => {
  const snapshot = evaluateAvailability({ nowMs: NOW_MS, fallbackWindow: '19:00-24:00' })
  assert.equal(snapshot.state, 'open')
  assert.equal(snapshot.inWindow, true)
  assert.equal(unavailableReply(snapshot), '')
  assert.equal(warmupLine(snapshot), '')
})

await test('evaluateAvailability：窗口外 = closed，文案含下次开放', () => {
  const snapshot = evaluateAvailability({ nowMs: NIGHT_MS, fallbackWindow: '19:00-24:00' })
  assert.equal(snapshot.state, 'closed')
  assert.equal(snapshot.nextOpenText, '10-21 19:00')
  assert.equal(unavailableReply(snapshot), '本鱼下班啦，10-21 19:00 再开张')
})

await test('evaluateAvailability：maintenance（until 已知）文案含预计恢复', () => {
  const snapshot = evaluateAvailability({
    nowMs: NOW_MS,
    fallbackWindow: '19:00-24:00',
    maintenanceRaw: { reason: '升级 8083', until: '2026-10-20T22:30:00+08:00' },
  })
  assert.equal(snapshot.state, 'maintenance')
  assert.equal(snapshot.maintenance.reason, '升级 8083')
  assert.equal(snapshot.maintenance.untilText, '10-20 22:30')
  assert.equal(unavailableReply(snapshot), '本鱼在检修，预计 10-20 22:30 回来，先别急')
})

await test('evaluateAvailability：maintenance（until 未填写）文案不同', () => {
  const snapshot = evaluateAvailability({
    nowMs: NOW_MS,
    fallbackWindow: '19:00-24:00',
    maintenanceRaw: { reason: '临时排查' },
  })
  assert.equal(snapshot.state, 'maintenance')
  assert.equal(snapshot.maintenance.untilKnown, false)
  assert.equal(unavailableReply(snapshot), '本鱼在检修，预计时间还没定，先别急')
})

await test('maintenance 过期 → 自动恢复 open（不用人工 off）', () => {
  const snapshot = evaluateAvailability({
    nowMs: NOW_MS,
    fallbackWindow: '19:00-24:00',
    maintenanceRaw: { reason: '演练', until: '2026-10-20T19:30:00+08:00' },
  })
  assert.equal(snapshot.state, 'open')
  assert.equal(snapshot.maintenance.expired, true)
  assert.equal(unavailableReply(snapshot), '')
})

await test('maintenance 优先级高于窗口：窗口外 + 维护 = maintenance', () => {
  const snapshot = evaluateAvailability({
    nowMs: NIGHT_MS,
    fallbackWindow: '19:00-24:00',
    maintenanceRaw: { reason: '夜间升级', until: '2026-10-21T05:00:00+08:00' },
  })
  assert.equal(snapshot.state, 'maintenance')
  assert.equal(snapshot.inWindow, false)
})

await test('maintenance until 支持裸 HH:MM（取下一次钟点）', () => {
  const parsed = parseUntil('22:30', NOW_MS)
  assert.equal(parsed.known, true)
  assert.equal(formatShanghaiIso(parsed.ms), '2026-10-20T22:30:00+08:00')
  const nextDay = parseUntil('08:00', NOW_MS)
  assert.equal(formatShanghaiIso(nextDay.ms), '2026-10-21T08:00:00+08:00')
  assert.equal(parseUntil('不是时间', NOW_MS).known, false)
})

await test('normalizeMaintenance：空对象 / 非法 JSON 视为无维护', () => {
  assert.equal(normalizeMaintenance(null, NOW_MS).active, false)
  assert.equal(normalizeMaintenance({}, NOW_MS).active, false)
  assert.equal(normalizeMaintenance([], NOW_MS).active, false)
  const invalid = normalizeMaintenance({ reason: 'x', until: '乱写' }, NOW_MS)
  assert.equal(invalid.active, true, '无法解析的 until 视为长期维护')
  assert.equal(invalid.untilKnown, false)
  assert.equal(invalid.invalidUntil, true)
})

await test('channel.json 解析：窗口与 nextOpen/nextClose 可读', () => {
  const raw = {
    state: 'open',
    window: '19:00-24:00',
    nextOpen: '2026-10-20T19:00:00+08:00',
    nextClose: '2026-10-21T00:00:00+08:00',
    maintenance: { reason: '', until: '' },
    updatedAt: formatShanghaiIso(NOW_MS),
  }
  const channel = normalizeChannel(raw)
  assert.equal(channel.present, true)
  assert.equal(channel.valid, true)
  assert.equal(channel.window, '19:00-24:00')
  assert.equal(channel.state, 'open')
  const snapshot = evaluateAvailability({ nowMs: NOW_MS, channelRaw: raw, fallbackWindow: '03:00-04:00' })
  assert.equal(snapshot.windowSource, 'channel.json')
  assert.equal(snapshot.state, 'open', 'channel.json 的窗口应覆盖 fallback')
})

await test('channel.json 损坏 → 回退 fallback 窗口，不崩', () => {
  const dir = makeStateDir('channel-broken')
  try {
    writeFileSync(join(dir, 'channel.json'), '{ this is not json', 'utf8')
    const snapshot = loadAvailability({ stateDir: dir, nowMs: NOW_MS, fallbackWindow: '19:00-24:00' })
    assert.equal(snapshot.window, '19:00-24:00')
    assert.equal(snapshot.windowSource, 'fallback')
    assert.equal(snapshot.state, 'open')
    assert.ok(snapshot.errors.channel, '应记录解析错误')
  } finally {
    removeStateDir(dir)
  }
})

await test('显式 window 优先于 channel.json 里的旧窗口（门禁 --window 权威）', () => {
  const dir = makeStateDir('window-override')
  try {
    // channel.json 里是 03:00-04:00（旧配置），门禁现在是 19:00-24:00
    writeJson(dir, 'channel.json', channelRecord({ window: '03:00-04:00' }))
    const snapshot = loadAvailability({
      stateDir: dir,
      nowMs: NOW_MS,
      window: '19:00-24:00',
      fallbackWindow: '19:00-24:00',
    })
    assert.equal(snapshot.window, '19:00-24:00')
    assert.equal(snapshot.windowSource, 'explicit')
    assert.equal(snapshot.state, 'open', '20:30 ? 19:00-24:00 ?')
  } finally {
    removeStateDir(dir)
  }
})

await test('channel.json 的 maintenance 信号（新鲜时）生效，过期则忽略', () => {
  const fresh = channelRecord({
    state: 'maintenance',
    window: '19:00-24:00',
    maintenance: { reason: '门禁 stack=none', until: '' },
    updatedAt: formatShanghaiIso(NOW_MS - 60_000),
  })
  const active = evaluateAvailability({ nowMs: NOW_MS, channelRaw: fresh, fallbackWindow: '19:00-24:00' })
  assert.equal(active.state, 'maintenance')
  assert.equal(active.maintenance.reason, '门禁 stack=none')

  const stale = channelRecord({
    state: 'maintenance',
    window: '19:00-24:00',
    maintenance: { reason: '门禁 stack=none', until: '' },
    updatedAt: formatShanghaiIso(NOW_MS - 10 * 60_000),
  })
  const ignored = evaluateAvailability({ nowMs: NOW_MS, channelRaw: stale, fallbackWindow: '19:00-24:00' })
  assert.equal(ignored.state, 'open', 'channel.json 超过 5 分钟就不该再抬成维护')
})

await test('shouldBlockChat：public 被拦、owner/白名单放行', () => {
  const closed = evaluateAvailability({ nowMs: NIGHT_MS, fallbackWindow: '19:00-24:00' })
  assert.equal(shouldBlockChat(closed), true)
  assert.equal(shouldBlockChat(closed, { isOwner: true }), false)
  assert.equal(shouldBlockChat(closed, { isAllowed: true }), false)
  const open = evaluateAvailability({ nowMs: NOW_MS, fallbackWindow: '19:00-24:00' })
  assert.equal(shouldBlockChat(open), false)
  assert.equal(shouldBlockChat(null), false)
})

await test('buildChannelRecord：字段与顺序符合契约', () => {
  const record = buildChannelRecord({
    nowMs: NOW_MS,
    state: 'open',
    window: '19:00-24:00',
    nextOpenMs: Date.parse('2026-10-21T19:00:00+08:00'),
    nextCloseMs: Date.parse('2026-10-21T00:00:00+08:00'),
    maintenance: { reason: '', until: '' },
  })
  assert.deepEqual(Object.keys(record), ['state', 'window', 'nextOpen', 'nextClose', 'maintenance', 'updatedAt'])
  assert.equal(record.state, 'open')
  assert.equal(record.window, '19:00-24:00')
  assert.equal(record.nextOpen, '2026-10-21T19:00:00+08:00')
  assert.equal(record.nextClose, '2026-10-21T00:00:00+08:00')
  assert.deepEqual(record.maintenance, { reason: '', until: '' })
  assert.equal(record.updatedAt, '2026-10-20T20:30:00+08:00')
  assert.ok(AVAILABILITY_STATES.includes(record.state))
})

await test('recordTransition 写 last-transition.json 且保留 from/to/at/reason', () => {
  const dir = makeStateDir('transition')
  try {
    const result = recordTransition(dir, { from: 'closed', to: 'open', atMs: NOW_MS, reason: '窗口定时开启' })
    assert.equal(result.written, true)
    const saved = readJson(dir, 'last-transition.json')
    assert.equal(saved.from, 'closed')
    assert.equal(saved.to, 'open')
    assert.equal(saved.at, '2026-10-20T20:30:00+08:00')
    assert.equal(saved.reason, '窗口定时开启')
  } finally {
    removeStateDir(dir)
  }
})

// ---------------------------------------------------------------------------
// 9. 5 分钟热身（4 条）
// ---------------------------------------------------------------------------

await test('刚 open（1 分钟前切换）→ 热身提示', () => {
  const snapshot = evaluateAvailability({
    nowMs: NOW_MS,
    fallbackWindow: '19:00-24:00',
    lastTransitionRaw: { from: 'closed', to: 'open', at: formatShanghaiIso(NOW_MS - 60_000) },
  })
  assert.equal(snapshot.state, 'open')
  assert.equal(snapshot.warmupDue, true)
  assert.equal(snapshot.warmupSource, 'transition')
  assert.equal(warmupLine(snapshot), WARMUP_TEXT)
  assert.equal(WARMUP_TEXT, '本鱼刚上班，先给你热个身')
})

await test('切换已过 6 分钟 → 不再热身', () => {
  const snapshot = evaluateAvailability({
    nowMs: NOW_MS,
    fallbackWindow: '19:00-24:00',
    lastTransitionRaw: { from: 'closed', to: 'open', at: formatShanghaiIso(NOW_MS - 6 * 60_000) },
  })
  assert.equal(snapshot.warmupDue, false)
  assert.equal(warmupLine(snapshot), '')
})

await test('没有 last-transition 但刚过窗口开启点 → 也热身（兜底）', () => {
  const snapshot = evaluateAvailability({ nowMs: AT_OPEN_MS, fallbackWindow: '19:00-24:00' })
  assert.equal(snapshot.state, 'open')
  assert.equal(snapshot.warmupDue, true)
  assert.equal(snapshot.warmupSource, 'window-start')
  assert.ok(NOW_MS - AT_OPEN_MS > WARMUP_MS)
})

await test('closed / maintenance 下不热身', () => {
  const closed = evaluateAvailability({
    nowMs: NIGHT_MS,
    fallbackWindow: '19:00-24:00',
    lastTransitionRaw: { from: 'open', to: 'closed', at: formatShanghaiIso(NIGHT_MS - 60_000) },
  })
  assert.equal(closed.warmupDue, false)
  const maintenance = evaluateAvailability({
    nowMs: NOW_MS,
    fallbackWindow: '19:00-24:00',
    maintenanceRaw: { reason: '升级' },
    lastTransitionRaw: { from: 'open', to: 'maintenance', at: formatShanghaiIso(NOW_MS - 60_000) },
  })
  assert.equal(maintenance.warmupDue, false)
})

// ---------------------------------------------------------------------------
// 10. 通知（文案 / 去重 / owner 解析 / mock 发送 / 账本）（8 条）
// ---------------------------------------------------------------------------

await test('通知文案：open', () => {
  const text = buildNotificationText({
    from: 'closed',
    to: 'open',
    atMs: NOW_MS,
    window: '19:00-24:00',
    nextCloseText: '10-21 00:00',
  })
  assert.ok(text.includes('closed → open'))
  assert.ok(text.includes('窗口 19:00-24:00'))
  assert.ok(text.includes('预计 10-21 00:00 关闭'))
  assert.ok(text.length < 400)
})

await test('通知文案：closed 与 maintenance 各不相同', () => {
  const closed = buildNotificationText({
    from: 'open', to: 'closed', atMs: NOW_MS, nextOpenText: '10-21 19:00',
  })
  const maintenance = buildNotificationText({
    from: 'open', to: 'maintenance', atMs: NOW_MS, reason: '升级 8083', untilText: '10-20 22:30',
  })
  assert.ok(closed.includes('下次开放 10-21 19:00'))
  assert.ok(maintenance.includes('原因 升级 8083'))
  assert.ok(maintenance.includes('预计恢复 10-20 22:30'))
  assert.notEqual(closed, maintenance)
})

await test('shouldNotify：首次通知 / 5 分钟内同切换去重 / 不同切换放行', () => {
  assert.deepEqual(
    shouldNotify({ previous: null, next: { from: 'closed', to: 'open', atMs: NOW_MS }, nowMs: NOW_MS }),
    { ok: true, reason: 'first' },
  )
  const previous = { from: 'closed', to: 'open', atMs: NOW_MS - 60_000 }
  assert.equal(shouldNotify({ previous, next: { from: 'closed', to: 'open', atMs: NOW_MS }, nowMs: NOW_MS }).ok, false)
  assert.equal(shouldNotify({ previous, next: { from: 'closed', to: 'open', atMs: NOW_MS }, nowMs: NOW_MS }).reason, 'duplicate')
  assert.equal(shouldNotify({ previous, next: { from: 'open', to: 'closed', atMs: NOW_MS }, nowMs: NOW_MS }).ok, true)
  // 超过 5 分钟的「同一 from→to」视为新一轮状态切换，允许通知
  assert.equal(shouldNotify({
    previous,
    next: { from: 'closed', to: 'open', atMs: NOW_MS + 10 * 60_000 },
    nowMs: NOW_MS + 10 * 60_000,
  }).ok, true)
})

await test('resolveOwnerOpenIds：owner.json 优先，缺失时退回白名单', () => {
  const dir = makeStateDir('owner-resolve')
  try {
    assert.deepEqual(resolveOwnerOpenIds({ stateDir: dir, allowedOpenIds: ['A', 'B'] }), ['A', 'B'])
    writeJson(dir, 'owner.json', { openid: OWNER_OPENID, claimedAt: '', via: 'claim' })
    assert.deepEqual(resolveOwnerOpenIds({ stateDir: dir, allowedOpenIds: ['A', 'B'] }), [OWNER_OPENID])
  } finally {
    removeStateDir(dir)
  }
})

await test('notifyTransition（mock-ok）：尝试推送 owner、写账本、不回显 token', async () => {
  const dir = makeStateDir('notify-ok')
  try {
    writeJson(dir, 'owner.json', { openid: OWNER_OPENID, claimedAt: '', via: 'claim' })
    const events = []
    const result = await notifyTransition({
      stateDir: dir,
      from: 'closed',
      to: 'open',
      atMs: NOW_MS,
      window: '19:00-24:00',
      nextCloseText: '10-21 00:00',
      transport: 'mock-ok',
      logger: (level, event) => events.push({ level, event }),
    })
    assert.equal(result.attempted, true)
    assert.equal(result.skipped, false)
    assert.deepEqual(result.openids, [OWNER_OPENID])
    assert.equal(result.results[0].ok, true)
    assert.equal(result.results[0].status, 'mock')
    assert.ok(result.text.includes('closed → open'))
    const ledger = readJson(dir, 'notify.json')
    assert.equal(ledger.to, 'open')
    assert.equal(ledger.status, 'sent')
    assert.equal(result.ledgerPersisted, true)
    assert.ok(!JSON.stringify(result).toLowerCase().includes('access_token'))
  } finally {
    removeStateDir(dir)
  }
})

await test('notifyTransition（writeLedger:false）演练不占真实去重窗口', async () => {
  const dir = makeStateDir('notify-no-ledger')
  try {
    writeJson(dir, 'owner.json', { openid: OWNER_OPENID, claimedAt: '', via: 'claim' })
    const first = await notifyTransition({
      stateDir: dir,
      from: 'closed',
      to: 'open',
      atMs: NOW_MS,
      transport: 'mock-ok',
      writeLedger: false,
    })
    assert.equal(first.attempted, true)
    assert.equal(first.ledgerPersisted, false)
    assert.equal(existsSync(join(dir, 'notify.json')), false, '演练不应写账本')
    const second = await notifyTransition({
      stateDir: dir,
      from: 'closed',
      to: 'open',
      atMs: NOW_MS + 1000,
      transport: 'mock-ok',
      writeLedger: false,
    })
    assert.equal(second.skipped, false, '没写账本就不该被当成重复')
  } finally {
    removeStateDir(dir)
  }
})

await test('notifyTransition（mock-fail）：失败只记 warn、写账本、5 分钟内不重试', async () => {
  const dir = makeStateDir('notify-fail')
  try {
    writeJson(dir, 'owner.json', { openid: OWNER_OPENID, claimedAt: '', via: 'claim' })
    const events = []
    const first = await notifyTransition({
      stateDir: dir,
      from: 'open',
      to: 'maintenance',
      atMs: NOW_MS,
      reason: '升级 8083',
      untilText: '10-20 22:30',
      transport: 'mock-fail',
      logger: (level, event, fields) => events.push({ level, event, fields }),
    })
    assert.equal(first.attempted, true)
    assert.equal(first.results[0].ok, false)
    assert.equal(first.ledger.status, 'failed')
    assert.ok(events.some((item) => item.level === 'warn' && item.event === 'channel_notify_failed'))
    const second = await notifyTransition({
      stateDir: dir,
      from: 'open',
      to: 'maintenance',
      atMs: NOW_MS + 60_000,
      transport: 'mock-fail',
      logger: () => {},
    })
    assert.equal(second.skipped, true, '5 分钟内同一切换不得重复尝试')
    assert.equal(second.reason, 'duplicate')
  } finally {
    removeStateDir(dir)
  }
})

await test('notifyTransition：没有 owner 时跳过并告警', async () => {
  const dir = makeStateDir('notify-no-owner')
  try {
    const events = []
    const result = await notifyTransition({
      stateDir: dir,
      from: 'closed',
      to: 'open',
      atMs: NOW_MS,
      transport: 'mock-ok',
      logger: (level, event) => events.push({ level, event }),
    })
    assert.equal(result.skipped, true)
    assert.equal(result.reason, 'no-owner')
    assert.ok(events.some((item) => item.event === 'channel_notify_no_owner'))
    assert.equal(existsSync(join(dir, 'notify.json')), false, '跳过时不应写账本')
  } finally {
    removeStateDir(dir)
  }
})

// ---------------------------------------------------------------------------
// 11. bridge CLI 端到端（dry-run，不联网）（17 条）
// ---------------------------------------------------------------------------

await test('CLI --list-commands 退出 0，含权限列与 /new 别名', () => {
  const result = runNode([BRIDGE, '--list-commands'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes('共 21 条'))
  assert.ok(result.stdout.includes('| 公开 |'))
  assert.ok(result.stdout.includes('| owner |'))
  assert.ok(result.stdout.includes('| 口令 |'))
  assert.ok(result.stdout.includes('/new（别名 /reset）'))
  assert.ok(!result.stdout.includes('| 任何人 |'), '旧权限列不应残留')
})

await test('CLI --check-config 退出 0，含通道状态与维护行', () => {
  const result = runNode([BRIDGE, '--check-config'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes('config 合法: 是'))
  assert.ok(result.stdout.includes('人设关键词'))
  assert.ok(result.stdout.includes('通道状态: '))
  assert.ok(result.stdout.includes('维护: '))
  assert.ok(result.stdout.includes('channel.json'))
})

await test('CLI --availability 输出 JSON 快照', () => {
  const dir = makeStateDir('cli-availability')
  try {
    writeJson(dir, 'channel.json', channelRecord({ window: windowCoveringNow(Date.now()) }))
    const result = runNode([BRIDGE, '--availability'], { env: envFor(dir) })
    const output = parseJsonOutput(result, '--availability')
    assert.equal(output.cli, 'availability')
    assert.equal(output.state, 'open')
    assert.equal(output.chatBlocked, false)
    assert.equal(output.windowSource, 'channel.json')
    assert.equal(output.unavailableReply, '')
  } finally {
    removeStateDir(dir)
  }
})

await test('CLI dry-run：open 状态走模型消息流程并带 warmup 字段', () => {
  const dir = makeStateDir('cli-open')
  try {
    writeJson(dir, 'channel.json', channelRecord({ window: windowCoveringNow(Date.now()) }))
    writeJson(dir, 'last-transition.json', {
      from: 'closed', to: 'open', at: formatShanghaiIso(Date.now() - 60_000), reason: '自测',
    })
    const result = runNode([BRIDGE, '--dry-run', '--text', '你好'], { env: envFor(dir) })
    const output = parseJsonOutput(result, 'dry-run open')
    assert.equal(output.sent, false)
    assert.ok(Array.isArray(output.structure ? [] : output.llm?.messages), 'open 应生成模型 messages')
    assert.equal(output.availability.state, 'open')
    assert.equal(output.warmup.due, true)
    assert.equal(output.warmup.prefix, WARMUP_TEXT)
  } finally {
    removeStateDir(dir)
  }
})

await test('CLI dry-run：closed 下普通用户聊天被拦，得到「下班」文案', () => {
  const dir = makeStateDir('cli-closed')
  try {
    writeJson(dir, 'channel.json', channelRecord({ window: windowNotCoveringNow(Date.now()) }))
    const result = runNode([BRIDGE, '--dry-run', '--text', '今天有什么新闻'], { env: envFor(dir) })
    const output = parseJsonOutput(result, 'dry-run closed')
    assert.equal(output.mode, 'availability')
    assert.equal(output.state, 'closed')
    assert.ok(output.reply.startsWith('本鱼下班啦，'))
    assert.ok(output.reply.endsWith('再开张'))
    assert.equal(output.availability.chatBlocked, true)
    assert.equal(output.sent, false)
  } finally {
    removeStateDir(dir)
  }
})

await test('CLI dry-run：maintenance 下普通用户聊天被拦，得到「检修」文案', () => {
  const dir = makeStateDir('cli-maintenance')
  try {
    writeJson(dir, 'channel.json', channelRecord({ window: windowCoveringNow(Date.now()) }))
    writeJson(dir, 'maintenance.json', {
      reason: '升级 8083 云端知识库',
      until: formatShanghaiIso(Date.now() + 2 * 3600 * 1000),
      setAt: formatShanghaiIso(Date.now()),
      setBy: 'selftest',
    })
    const result = runNode([BRIDGE, '--dry-run', '--text', '今天有什么新闻'], { env: envFor(dir) })
    const output = parseJsonOutput(result, 'dry-run maintenance')
    assert.equal(output.mode, 'availability')
    assert.equal(output.state, 'maintenance')
    assert.ok(output.reply.startsWith('本鱼在检修，预计 '))
    assert.ok(output.reply.endsWith('回来，先别急'))
    assert.equal(output.availability.maintenance.reason, '升级 8083 云端知识库')
    assert.ok(output.availability.maintenance.untilText)
  } finally {
    removeStateDir(dir)
  }
})

await test('CLI dry-run：closed/maintenance 下 public 指令仍可执行', () => {
  const dir = makeStateDir('cli-command-in-maintenance')
  try {
    writeJson(dir, 'channel.json', channelRecord({ window: windowNotCoveringNow(Date.now()) }))
    writeJson(dir, 'maintenance.json', { reason: '升级', until: formatShanghaiIso(Date.now() + 3600_000) })
    const model = runNode([BRIDGE, '--dry-run', '--text', '/model(local)'], { env: envFor(dir) })
    const modelOutput = parseJsonOutput(model, 'maintenance /model')
    assert.equal(modelOutput.mode, 'command')
    assert.equal(modelOutput.executed, true, '/model 是 public 指令，维护中也要能改设置')
    assert.ok(modelOutput.reply.includes('glm-4-9b'))
    const help = runNode([BRIDGE, '--dry-run', '--text', '/help'], { env: envFor(dir) })
    const helpOutput = parseJsonOutput(help, 'maintenance /help')
    assert.equal(helpOutput.executed, true)
    const status = runNode([BRIDGE, '--dry-run', '--text', '/status'], { env: envFor(dir) })
    const statusOutput = parseJsonOutput(status, 'maintenance /status')
    assert.equal(statusOutput.executed, false, '维护中普通用户仍不能跑 owner 指令')
    assert.equal(statusOutput.reply, DENY_REPLY)
  } finally {
    removeStateDir(dir)
  }
})

await test('CLI dry-run：closed 下 public 指令仍可执行（不受可用性门影响）', () => {
  const dir = makeStateDir('cli-command-closed')
  try {
    writeJson(dir, 'channel.json', channelRecord({ window: windowNotCoveringNow(Date.now()) }))
    const result = runNode([BRIDGE, '--dry-run', '--text', '/model(cloud)'], { env: envFor(dir) })
    const output = parseJsonOutput(result, 'closed /model(cloud)')
    assert.equal(output.mode, 'command')
    assert.equal(output.executed, true)
    assert.ok(output.reply.includes('8085'))
  } finally {
    removeStateDir(dir)
  }
})

await test('CLI dry-run：QQBOT_AVAILABILITY=off（回滚开关）聊天不再被拦', () => {
  const dir = makeStateDir('cli-availability-off')
  try {
    writeJson(dir, 'channel.json', channelRecord({ window: windowNotCoveringNow(Date.now()) }))
    const env = { ...envFor(dir), QQBOT_AVAILABILITY: 'off' }
    const result = runNode([BRIDGE, '--dry-run', '--text', '今天有什么新闻'], { env })
    const output = parseJsonOutput(result, 'dry-run gate off')
    assert.equal(output.mode, undefined, '旁路后应走模型消息流程，而不是 availability 分支')
    assert.equal(output.availability.state, 'closed')
    assert.equal(output.availability.chatBlocked, false)
    assert.equal(output.availability.gate, 'off（回滚开关）')
    assert.equal(output.availability.unavailableReply, '')
  } finally {
    removeStateDir(dir)
  }
})

await test('CLI dry-run：/new 普通用户可执行（清空上下文）', () => {
  const dir = makeStateDir('cli-new')
  try {
    writeJson(dir, 'channel.json', channelRecord({ window: windowCoveringNow(Date.now()) }))
    const result = runNode([BRIDGE, '--dry-run', '--text', '/new'], { env: envFor(dir) })
    const output = parseJsonOutput(result, 'dry-run /new')
    assert.equal(output.command, 'new')
    assert.equal(output.executed, true)
    assert.ok(output.reply.includes('已新建对话'))
  } finally {
    removeStateDir(dir)
  }
})

await test('CLI dry-run：/reset 别名同样可执行且报 command=new', () => {
  const dir = makeStateDir('cli-reset')
  try {
    const result = runNode([BRIDGE, '--dry-run', '--text', '/reset'], { env: envFor(dir) })
    const output = parseJsonOutput(result, 'dry-run /reset')
    assert.equal(output.command, 'new')
    assert.equal(output.executed, true)
  } finally {
    removeStateDir(dir)
  }
})

await test('CLI dry-run /status --as-owner 本地处理、不发送、含 channel', () => {
  // 用隔离 state（避免被线上 runtime.json 的 ctx 覆盖），ctx 期望取配置默认。
  const stateDir = makeStateDir('dryrun-status-owner')
  const result = runNode([BRIDGE, '--dry-run', '--text', '/status', '--as-owner'], { env: envFor(stateDir) })
  removeStateDir(stateDir)
  const output = parseJsonOutput(result, 'dry-run /status')
  assert.equal(output.sent, false)
  assert.equal(output.mode, 'command')
  assert.equal(output.command, 'status')
  assert.equal(output.executed, true)
  const personaPath2 = join(dirname(fileURLToPath(import.meta.url)), '..', 'persona', 'system-prompt-official.txt')
  const realChars = readFileSync(personaPath2, 'utf8').replace(/\s/g, '').length
  const cfg = JSON.parse(readFileSync(join(HERE, 'config.official.json'), 'utf8').replace(/^\uFEFF/, ''))
  const defaultCtx = Number(cfg.maxContextTurns)
  for (const field of ['route=', 'endpoint=', `persona=${realChars}字`, `ctx=${defaultCtx}`, 'uptime=', 'channel=']) {
    assert.ok(output.reply.includes(field), `缺少 ${field}：${output.reply}`)
  }
})

await test('CLI dry-run /status 未授权时拒绝且不泄露状态', () => {
  const result = runNode([BRIDGE, '--dry-run', '--text', '/status'])
  const output = parseJsonOutput(result, 'dry-run 未授权 /status')
  assert.equal(output.command, 'status')
  assert.equal(output.executed, false)
  assert.equal(output.reply, DENY_REPLY)
})

await test('CLI dry-run 输出不含 appSecret / claimToken', () => {
  const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''))
  const secret = String(config.appSecret || '').trim()
  const token = String(config.claimToken || '').trim()
  const result = runNode([BRIDGE, '--dry-run', '--text', '/status', '--as-owner'])
  assert.equal(result.status, 0, result.stderr)
  if (secret) assert.ok(!result.stdout.includes(secret), '输出泄露 appSecret')
  if (token) assert.ok(!result.stdout.includes(token), '输出泄露 claimToken')
})

await test('CLI --persist-state 落盘并在下个进程生效（/model + /think）', () => {
  const dir = makeStateDir('persist')
  try {
    const env = envFor(dir)
    const model = runNode([BRIDGE, '--dry-run', '--text', '/model(local)', '--as-owner', '--persist-state'], { env })
    assert.equal(model.status, 0, model.stderr)
    const think = runNode([BRIDGE, '--dry-run', '--text', '/think off', '--as-owner', '--persist-state'], { env })
    assert.equal(think.status, 0, think.stderr)
    const saved = readJson(dir, 'runtime.json')
    assert.equal(saved.model, 'local')
    assert.equal(saved.think, 'off')
    const status = runNode([BRIDGE, '--dry-run', '--text', '/status', '--as-owner'], { env })
    const output = parseJsonOutput(status, 'persist status')
    assert.ok(output.reply.includes('route=local'), output.reply)
    assert.ok(output.reply.includes('endpoint=http://127.0.0.1:8081/v1'), output.reply)
    assert.ok(output.reply.includes('think=off'), output.reply)
  } finally {
    removeStateDir(dir)
  }
})

await test('CLI /claim 用环境口令落盘 owner.json 且不回显口令', () => {
  const dir = makeStateDir('claim')
  const claimToken = 'selftest-claim-token-7d2a'
  try {
    const env = { ...envFor(dir), QQBOT_CLAIM_TOKEN: claimToken }
    const result = runNode([BRIDGE, '--dry-run', '--text', `/claim ${claimToken}`, '--persist-state'], { env })
    const output = parseJsonOutput(result, 'claim dry-run')
    assert.ok(output.reply.includes('claim 成功'))
    assert.ok(!result.stdout.includes(claimToken), '输出泄露 claimToken')
    const saved = readJson(dir, 'owner.json')
    assert.equal(saved.openid, 'dry-run-openid-0001')
    assert.equal(saved.via, 'claim')
  } finally {
    removeStateDir(dir)
  }
})

// ---------------------------------------------------------------------------
// gatekeeper 看护脚本属于本机运维层，未包含在公开仓库中，相关 CLI 用例不在此收录。

console.log('')
console.log(`总计 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) {
  console.log('结果：FAIL')
  process.exit(1)
}
console.log('结果：PASS')
process.exit(0)
