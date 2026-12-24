#!/usr/bin/env node
// 指令回执规范自测（commands v1.15.0 / bridge v0.3.8）
// 运行：node official\test-command-receipts.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖：
//   1. COMMANDS 全表遍历：合法参数执行一次，回执非空、不是「（无输出）」、不含绝对路径；
//   2. 改状态指令成功回执必须是 `✅ … → 生效值`，且带该指令的生效值关键字；
//   3. 失败/越界回执必须是 `❌ … 当前：原值`；
//   4. 无权限回执保持既有统一文案（DENY_REPLY / GROUP_DENY_REPLY）；
//   5. /forget、/reload、/voice、/persona、/infinity 全部子指令覆盖；
//   6. 空/纯空白回执兜底为 `✅ <指令> 已执行`；
//   7. CLI `--dry-run --text <指令> --as-owner` 全表遍历，reply 非空（含 /forget 的 dry-run 占位）。
//
// 原则：不联网、不发 QQ 消息、不启停任何进程、不写生产 state（CLI 用临时 state 目录，用完就删）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  COMMANDS,
  COMMANDS_VERSION,
  DENY_REPLY,
  GROUP_DENY_REPLY,
  RECEIPT_FAIL,
  RECEIPT_OK,
  handleCommand,
  parseCommand,
} from './commands.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const STATE_ROOT = join(HERE, 'state')
const OPENID = 'RECEIPT_OPENID_0001'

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
    for (const line of String(error?.stack || error).split('\n').slice(0, 6)) {
      console.log(`     ${line}`)
    }
  }
}

// ---------------------------------------------------------------------------
// 指令 harness（纯本地，无 IO；所有 deps 都给全，确保每条指令真的走到成功分支）
// ---------------------------------------------------------------------------

function routeInfoFor(key) {
  if (key === 'local') return { endpoint: 'http://127.0.0.1:8081/v1', model: 'glm-4-9b' }
  if (key === 'kb') return { endpoint: 'http://127.0.0.1:8081/v1', model: 'glm-4-9b' }
  if (key === 'raw') return { endpoint: 'http://127.0.0.1:8084/v1', model: 'glm-4-9b' }
  return { endpoint: 'http://127.0.0.1:8083/v1', model: 'deepseek-flash-kb' }
}

const INFINITY_STATUS = [
  'infinity=on（mock）',
  'route=cloud（仅 cloud 生效）',
  'mode=keyword｜threshold=0.55｜anchors=10｜cooldown=每群3次每分·每人30秒｜向量服务=未使用',
  '活跃态=off｜基础阈值=0.55 活跃阈值=0.45｜窗口=180s',
].join('\n')

function makeHarness(text, options = {}) {
  const runtime = {
    version: 1,
    debug: false,
    model: 'config',
    ctx: null,
    kb: true,
    web: true,
    think: null,
    kbPersona: false,
    personaStyle: 'user',
    ...(options.runtime || {}),
  }
  const calls = {
    persist: 0,
    resets: 0,
    tts: [],
    infinity: [],
    forget: [],
  }
  // 回执测试默认以 owner 执行（否则 owner 指令会先被权限门拦下）；
  // 群聊默认普通群成员，权限用例显式传 isOwner/isGroupAdmin/isAllowed。
  const isOwner = options.isOwner !== undefined
    ? options.isOwner === true
    : options.channel !== 'group'
  const owner = { openid: isOwner ? OPENID : '', via: '' }
  const auth = {
    isOwner,
    isAllowed: options.isAllowed === true,
    isGroupAdmin: options.isGroupAdmin === true,
    claimEnabled: options.claimEnabled === true,
    canBootstrapOwner: false,
    verifyClaim: (token) => options.claimEnabled === true && token === 'good-token',
  }
  const deps = {
    uptimeSec: () => 60,
    availability: () => ({ state: 'open', maintenance: { active: false } }),
    status: () => ({
      route: 'cloud upstream=mock（峰时） kbCompress=off(cloud) split=marker',
      endpoint: 'http://127.0.0.1:8083/v1',
      model: 'deepseek-flash-kb',
      fallbackEndpoint: 'https://api.deepseek.com/v1',
      fallbackModel: 'deepseek-chat',
      personaChars: 2233,
      personaMode: runtime.personaStyle || 'user',
      kbPersona: runtime.kbPersona === true ? 'on' : 'off',
      ctxTurns: runtime.ctx ?? 20,
      ctxTurnsStored: 3,
      ctxTokensEstimated: 0,
      ctxBudget: 65536,
      uptimeSec: 60,
      lastReplyMs: 123,
      kb: runtime.kb,
      webMode: runtime.web === true ? 'on' : (runtime.web === false ? 'off' : (runtime.web || 'auto')),
      kbForward: true,
      totalMessages: 0,
      debug: runtime.debug,
      think: runtime.think || 'config',
      owner: owner.openid ? 'yes' : 'none',
      channel: 'open',
    }),
    resetContext: () => {
      calls.resets += 1
      return 4
    },
    persistRuntime: () => {
      calls.persist += 1
      return true
    },
    personaInjection: () => ({
      style: runtime.personaStyle || 'user',
      kbUsePersona: runtime.kbPersona === true,
      rawUsePersona: false,
    }),
    routeInfo: (key) => routeInfoFor(key === 'config' ? 'cloud' : key),
    info: {
      version: '0.3.8',
      commandsVersion: COMMANDS_VERSION,
      nodeVersion: process.version,
      pid: 4242,
      startedAt: '2026-10-22T22:00:00+08:00',
    },
    reload: async () => (options.reloadResult || {
      ok: true,
      dryRun: true,
      persona: 'system-prompt-official.txt',
      personaChars: 2233,
      model: 'deepseek-flash-kb',
      endpoint: 'http://127.0.0.1:8083/v1',
    }),
    bench: async () => ({
      ok: true,
      route: 'cloud',
      endpoint: 'http://127.0.0.1:8083/v1',
      model: 'deepseek-flash-kb',
      durationMs: 800,
      promptTokens: 100,
      completionTokens: 50,
      tps: 50,
      finishReason: 'stop',
    }),
    recentLogs: () => [{ ts: '2026-10-22T14:00:00.000Z', level: 'info', event: 'receipt_selftest' }],
    timeInfo: () => ({
      active: true,
      window: '19:00-24:00',
      now: '22:00:00',
      nextLabel: '窗口关闭',
      nextAt: '24:00',
      remaining: '2h',
      source: 'gatekeeper.log',
    }),
    logEvent: () => {},
    redact: (value) => value,
    claimEnabled: options.claimEnabled === true,
    verifyClaim: (token) => options.claimEnabled === true && token === 'good-token',
    claimOwner: (id, via) => {
      owner.openid = id
      owner.via = via
      return options.claimOwnerOk !== false
    },
    quotaInfo: ({ scope = 'user', key = OPENID } = {}) => ({
      ok: true,
      scope,
      key,
      enabled: true,
      date: '2026-10-22',
      pairText: '0 / 100k',
      remainingText: '100k',
      requests: 0,
      lastAt: '-',
      resetAt: '2026-10-23T00:00:00+08:00',
      exempt: true,
      warnAtRatio: 0.9,
      warned: false,
      perUserDailyText: '100k',
      perGroupDailyText: '1M',
      file: 'state\\quota-2026-10-22.json',
    }),
    quotaReset: ({ scope = 'user', key = '' } = {}) => ({
      ok: true,
      beforeText: '1234',
      file: 'state\\quota-2026-10-22.json',
      scope,
      key,
    }),
    quotaConfig: () => ({ ownerExempt: true, exemptOpenIds: [] }),
    ttsStatusText: () => '语音=off（只发文字；本人设置，默认 off）',
    ttsVoiceListText: () => '音色清单：mimo_default / 冰糖',
    ttsSetEnabled: (enabled) => {
      calls.tts.push(enabled)
      return options.ttsSetEnabled !== false
    },
    infinityStatus: () => options.infinityStatusText ?? INFINITY_STATUS,
    infinityBaseThreshold: () => 0.55,
    infinitySetEnabled: (enabled) => {
      calls.infinity.push(['enabled', enabled])
      return { ok: true, saved: false }
    },
    infinitySetCooldown: (perMinute, seconds) => {
      calls.infinity.push(['cooldown', perMinute, seconds])
      return { ok: true, saved: false, perGroupPerMinute: perMinute, memberCooldownSec: seconds }
    },
    infinitySetThreshold: (value) => {
      calls.infinity.push(['threshold', value])
      return { ok: true, saved: false, threshold: value }
    },
    infinitySetMode: (value) => {
      calls.infinity.push(['mode', value])
      return { ok: true, saved: false, mode: value }
    },
    infinitySetActive: (windowSec, threshold) => {
      calls.infinity.push(['active', windowSec, threshold])
      return { ok: true, saved: false, windowSec, threshold, baseThreshold: 0.55 }
    },
    infinitySetActiveOff: () => {
      calls.infinity.push(['active-off'])
      return { ok: true, saved: false, baseThreshold: 0.55 }
    },
    infinityAnchorsList: () => '1. 大肥鱼\n2. 在吗',
    infinityAnchorsAdd: (value) => {
      calls.infinity.push(['anchors-add', value])
      return { ok: true, saved: false, index: 3, count: 3 }
    },
    infinityAnchorsDel: (index) => {
      calls.infinity.push(['anchors-del', index])
      return { ok: true, saved: false, index: Number(index), removed: '在吗', count: 2 }
    },
    forgetSelf: () => {
      calls.forget.push('self')
      return { messages: 4, fileRemoved: false }
    },
    forgetGroup: () => {
      calls.forget.push('group')
      return { ok: true, cleared: 3, fileRemoved: true }
    },
    forgetAll: () => {
      calls.forget.push('all')
      return { contexts: 6, historyFiles: 2, groupFiles: 1 }
    },
  }
  const ctx = {
    text,
    parsed: parseCommand(text),
    openid: options.openid || OPENID,
    runtime,
    auth: { ...auth, ...(options.auth || {}) },
    deps: { ...deps, ...(options.deps || {}) },
    channel: options.channel === 'group' ? 'group' : 'c2c',
    groupOpenid: 'GROUP_RECEIPT_1',
    contextKey: options.channel === 'group' ? 'group:GROUP_RECEIPT_1:RECEIPT_OPENID_0001' : OPENID,
  }
  return { ctx, runtime, calls, owner, auth, deps: ctx.deps, run: () => handleCommand(ctx) }
}

async function replyOf(text, options) {
  const harness = makeHarness(text, options)
  const result = await harness.run()
  return { reply: result.reply, result, harness }
}

// ---------------------------------------------------------------------------
// 断言小工具
// ---------------------------------------------------------------------------

const OK_RE = /^✅ /
const FAIL_RE = /^❌ /

function assertOkReceipt(reply, label = '') {
  assert.match(String(reply || '').trim(), OK_RE, `${label} 回执应以 ✅ 开头：${reply}`)
  assert.ok(String(reply).includes('→'), `${label} 成功回执应带 → 生效值：${reply}`)
}

function assertFailReceipt(reply, label = '') {
  assert.match(String(reply || '').trim(), FAIL_RE, `${label} 回执应以 ❌ 开头：${reply}`)
  assert.ok(String(reply).includes('当前：'), `${label} 失败回执应带「当前：」原值：${reply}`)
}

// 合法参数表（与 COMMANDS 一一对应；/claim 需要口令开关）
const LEGAL = new Map([
  ['help', '/help'],
  ['quota', '/quota'],
  ['status', '/status'],
  ['whoami', '/whoami'],
  ['version', '/version'],
  ['time', '/time'],
  ['model', '/model local'],
  ['persona', '/persona system'],
  ['bench', '/bench'],
  ['think', '/think mid'],
  ['kb', '/kb off'],
  ['web', '/web auto'],
  ['voice', '/voice on'],
  ['infinity', '/infinity on'],
  ['ctx', '/ctx 12'],
  ['new', '/new'],
  ['forget', '/forget'],
  ['debug', '/debug on'],
  ['log', '/log 3'],
  ['reload', '/reload'],
  ['claim', '/claim good-token'],
])

// 判断某条指令是否属于“改状态”（成功必须回 ✅ + 生效值）
const SETTING_COMMANDS = new Set([
  'model', 'persona', 'think', 'kb', 'web', 'voice', 'infinity', 'ctx',
  'new', 'forget', 'debug', 'reload', 'claim',
])

// ---------------------------------------------------------------------------
// 1. 版本 / 指令表
// ---------------------------------------------------------------------------

await test('版本：commands v1.15.0 / bridge v0.3.8', () => {
  assert.equal(COMMANDS_VERSION, '1.15.0')
  assert.equal(COMMANDS.length, 21)
  assert.equal(LEGAL.size, COMMANDS.length)
  for (const command of COMMANDS) {
    assert.ok(LEGAL.has(command.name), `合法参数表缺少 /${command.name}`)
  }
})

// ---------------------------------------------------------------------------
// 2. 全指令遍历：回执非空、无「（无输出）」、无绝对路径
// ---------------------------------------------------------------------------

await test('COMMANDS 全表遍历：每条合法执行一次，回执非空', async () => {
  for (const command of COMMANDS) {
    const text = LEGAL.get(command.name)
    const options = command.name === 'claim' ? { claimEnabled: true } : {}
    const { reply } = await replyOf(text, options)
    assert.equal(typeof reply, 'string', `/${command.name} reply 不是字符串`)
    assert.ok(reply.trim().length > 0, `/${command.name} 回执为空`)
    assert.ok(!reply.includes('（无输出）'), `/${command.name} 仍是旧兜底文案`)
    assert.ok(!/D:\\qq-bot|C:\\Users|\\\\qq-bot/u.test(reply), `/${command.name} 回执泄露绝对路径：${reply}`)
    if (SETTING_COMMANDS.has(command.name)) {
      assertOkReceipt(reply, `/${command.name}`)
    }
  }
})

await test('只读指令正常返回内容（不强行套 ✅ 模板）', async () => {
  const cases = [
    ['/help', '/model'],
    ['/quota', '配额'],
    ['/status', 'route='],
    ['/whoami', `openid=${OPENID}`],
    ['/version', 'bridge=0.3.8'],
    ['/time', '窗口'],
    ['/log 3', 'receipt_selftest'],
    ['/voice', '语音'],
    ['/voice list', '音色'],
    ['/infinity status', 'infinity='],
    ['/infinity anchors list', '大肥鱼'],
    ['/model', '当前 route='],
    ['/persona', '人设：'],
    ['/bench', 'bench route='],
  ]
  for (const [text, expected] of cases) {
    const { reply } = await replyOf(text)
    assert.ok(reply.includes(expected), `${text} 回执缺少「${expected}」：${reply}`)
  }
})

// ---------------------------------------------------------------------------
// 3. 改状态成功：✅ … → 生效值
// ---------------------------------------------------------------------------

await test('/model <档>：成功回执带 route/端点/无人设标记', async () => {
  const local = await replyOf('/model local')
  assertOkReceipt(local.reply, '/model local')
  assert.ok(local.reply.includes('OK route=local'), local.reply)
  assert.ok(local.reply.includes('glm-4-9b'), local.reply)

  const raw = await replyOf('/model raw')
  assertOkReceipt(raw.reply, '/model raw')
  assert.ok(raw.reply.includes('OK route=raw'), raw.reply)
  assert.ok(raw.reply.includes('http://127.0.0.1:8084/v1'), raw.reply)
  assert.ok(raw.reply.includes('无人设'), raw.reply)

  const kb = await replyOf('/model kb')
  assertOkReceipt(kb.reply, '/model kb')
  assert.ok(kb.reply.includes('OK route=kb'), kb.reply)
  assert.ok(kb.reply.includes('http://127.0.0.1:8081/v1'), kb.reply)
  assert.ok(kb.reply.includes('无人设'), kb.reply)

  const cloud = await replyOf('/model cloud')
  assertOkReceipt(cloud.reply, '/model cloud')
  assert.ok(cloud.reply.includes('OK route=cloud'), cloud.reply)
  assert.ok(cloud.reply.includes('deepseek-flash-kb'), cloud.reply)
})

await test('/think：成功回执带档位与 thinking 参数', async () => {
  const mid = await replyOf('/think mid')
  assertOkReceipt(mid.reply, '/think mid')
  assert.ok(mid.reply.includes('think=mid'), mid.reply)
  assert.ok(mid.reply.includes('"budget_tokens":512'), mid.reply)

  const off = await replyOf('/think off')
  assertOkReceipt(off.reply, '/think off')
  assert.ok(off.reply.includes('think=off'), off.reply)
  assert.ok(off.reply.includes('"type":"disabled"'), off.reply)
})

await test('/kb /web：成功回执带开关值与请求头', async () => {
  const kbOn = await replyOf('/kb on')
  assertOkReceipt(kbOn.reply, '/kb on')
  assert.ok(kbOn.reply.includes('kb=on'), kbOn.reply)

  const kbOff = await replyOf('/kb off')
  assertOkReceipt(kbOff.reply, '/kb off')
  assert.ok(kbOff.reply.includes('kb=off'), kbOff.reply)
  assert.ok(kbOff.reply.includes('x-kb-mode: off'), kbOff.reply)
  assert.ok(kbOff.reply.includes('软开关'), kbOff.reply)

  const webOn = await replyOf('/web on')
  assertOkReceipt(webOn.reply, '/web on')
  assert.ok(webOn.reply.includes('web=on'), webOn.reply)
  assert.ok(webOn.reply.includes('x-kb-web: force'), webOn.reply)

  const webOff = await replyOf('/web off')
  assertOkReceipt(webOff.reply, '/web off')
  assert.ok(webOff.reply.includes('web=off'), webOff.reply)
  assert.ok(webOff.reply.includes('x-kb-web: off'), webOff.reply)

  const webAuto = await replyOf('/web auto')
  assertOkReceipt(webAuto.reply, '/web auto')
  assert.ok(webAuto.reply.includes('web=auto'), webAuto.reply)
  assert.ok(/启发式|不发/u.test(webAuto.reply), webAuto.reply)
})

await test('/voice：on/off 成功回执带语音开关值', async () => {
  const on = await replyOf('/voice on')
  assertOkReceipt(on.reply, '/voice on')
  assert.ok(on.reply.includes('语音=on'), on.reply)
  assert.deepEqual(on.harness.calls.tts, [true])

  const off = await replyOf('/voice off', { runtime: { ttsEnabled: true } })
  assertOkReceipt(off.reply, '/voice off')
  assert.ok(off.reply.includes('语音=off'), off.reply)
  assert.deepEqual(off.harness.calls.tts, [false])
})

await test('/persona：on/off/system/user 回执都带生效值', async () => {
  const on = await replyOf('/persona on')
  assertOkReceipt(on.reply, '/persona on')
  assert.ok(on.reply.includes('kb 档人设=on'), on.reply)
  assert.ok(on.reply.includes('kb=on（user 模式）'), on.reply)
  assert.equal(on.harness.runtime.kbPersona, true)

  const off = await replyOf('/persona off')
  assertOkReceipt(off.reply, '/persona off')
  assert.ok(off.reply.includes('kb 档人设=off'), off.reply)

  const system = await replyOf('/persona system')
  assertOkReceipt(system.reply, '/persona system')
  assert.ok(system.reply.includes('人设注入=system'), system.reply)
  assert.ok(system.reply.includes('kb=off（system 模式）'), system.reply)
  assert.equal(system.harness.runtime.personaStyle, 'system')

  const user = await replyOf('/persona user')
  assertOkReceipt(user.reply, '/persona user')
  assert.ok(user.reply.includes('人设注入=user'), user.reply)
})

await test('/ctx：成功回执带新轮数与历史条数', async () => {
  const set = await replyOf('/ctx 12')
  assertOkReceipt(set.reply, '/ctx 12')
  assert.ok(set.reply.includes('ctx=12'), set.reply)
  assert.equal(set.harness.runtime.ctx, 12)

  const max = await replyOf('/ctx 50')
  assertOkReceipt(max.reply, '/ctx 50')
  assert.ok(max.reply.includes('ctx=50'), max.reply)
  assert.ok(max.reply.includes('历史最多 100 条消息'), max.reply)
})

await test('/new：成功回执带清空条数', async () => {
  const { reply } = await replyOf('/new')
  assertOkReceipt(reply, '/new')
  assert.ok(reply.includes('已新建对话'), reply)
  assert.ok(reply.includes('4 条消息'), reply)
})

await test('/debug：成功回执带开关值', async () => {
  const on = await replyOf('/debug on')
  assertOkReceipt(on.reply, '/debug on')
  assert.ok(on.reply.includes('debug=on'), on.reply)
  const off = await replyOf('/debug off', { runtime: { debug: true } })
  assertOkReceipt(off.reply, '/debug off')
  assert.ok(off.reply.includes('debug=off'), off.reply)
})

await test('/reload：成功回执带 route + persona 文件名/字数', async () => {
  const { reply } = await replyOf('/reload')
  assertOkReceipt(reply, '/reload')
  assert.ok(reply.includes('reload ok'), reply)
  assert.ok(reply.includes('route=cloud'), reply)
  assert.ok(reply.includes('persona=system-prompt-official.txt(2233字)'), reply)
})

await test('/claim：成功回执带 owner，且不回显口令', async () => {
  const { reply } = await replyOf('/claim good-token', { claimEnabled: true })
  assertOkReceipt(reply, '/claim')
  assert.ok(reply.includes('claim 成功'), reply)
  assert.ok(reply.includes(`owner=${OPENID}`), reply)
  assert.ok(!reply.includes('good-token'), reply)
})

// ---------------------------------------------------------------------------
// 4. /forget 全覆盖
// ---------------------------------------------------------------------------

await test('/forget：自清回执带条数与持久化状态', async () => {
  const { reply, harness } = await replyOf('/forget')
  assertOkReceipt(reply, '/forget')
  assert.ok(reply.includes('已清空你自己的对话记忆'), reply)
  assert.ok(reply.includes('4 条消息'), reply)
  assert.ok(reply.includes('无持久化文件'), reply)
  assert.deepEqual(harness.calls.forget, ['self'])
})

await test('/forget group：群管理可用，回执带清空条数；普通群友统一拒绝', async () => {
  for (const options of [{ channel: 'group', isGroupAdmin: true }, { channel: 'group', isOwner: true }, { channel: 'group', isAllowed: true }]) {
    const { reply, harness } = await replyOf('/forget group', options)
    assertOkReceipt(reply, '/forget group')
    assert.ok(reply.includes('已清空本群群记忆'), reply)
    assert.ok(reply.includes('3 条'), reply)
    assert.ok(reply.includes('持久化文件已删'), reply)
    assert.deepEqual(harness.calls.forget, ['group'])
  }
  const denied = await replyOf('/forget group', { channel: 'group' })
  assert.equal(denied.reply, GROUP_DENY_REPLY)
  assert.deepEqual(denied.harness.calls.forget, [])

  const c2c = await replyOf('/forget group')
  assertFailReceipt(c2c.reply, '/forget group c2c')
  assert.ok(c2c.reply.includes('只能在群里用'), c2c.reply)
})

await test('/forget all：二次确认拦截 + --yes 执行', async () => {
  const prompt = await replyOf('/forget all', { isOwner: true })
  assertFailReceipt(prompt.reply, '/forget all')
  assert.ok(prompt.reply.includes('二次确认'), prompt.reply)
  assert.ok(prompt.reply.includes('--yes'), prompt.reply)
  assert.deepEqual(prompt.harness.calls.forget, [])

  const done = await replyOf('/forget all --yes', { isOwner: true })
  assertOkReceipt(done.reply, '/forget all --yes')
  assert.ok(done.reply.includes('已清空全部记忆'), done.reply)
  assert.ok(done.reply.includes('历史文件 2 个'), done.reply)
  assert.ok(done.reply.includes('群记忆文件 1 个'), done.reply)
  assert.deepEqual(done.harness.calls.forget, ['all'])
})

// ---------------------------------------------------------------------------
// 5. /infinity 全覆盖
// ---------------------------------------------------------------------------

await test('/infinity on|off：成功回执带开关值（并保留 status 详情）', async () => {
  const on = await replyOf('/infinity on')
  assertOkReceipt(on.reply, '/infinity on')
  assert.ok(on.reply.includes('infinity=on'), on.reply)
  assert.ok(on.reply.includes('infinity=on（mock）'), on.reply)

  const off = await replyOf('/infinity off')
  assertOkReceipt(off.reply, '/infinity off')
  assert.ok(off.reply.includes('infinity=off'), off.reply)
})

await test('/infinity cooldown：成功带冷却生效值 + 下一条消息生效', async () => {
  const { reply } = await replyOf('/infinity cooldown 3 30')
  assertOkReceipt(reply, '/infinity cooldown')
  assert.ok(reply.includes('cooldown=每群3次每分·每人30秒'), reply)
  assert.ok(reply.includes('下一条消息生效'), reply)
})

await test('/infinity threshold / mode：成功带回显值', async () => {
  const threshold = await replyOf('/infinity threshold 0.45')
  assertOkReceipt(threshold.reply, '/infinity threshold')
  assert.ok(threshold.reply.includes('threshold=0.45'), threshold.reply)

  const mode = await replyOf('/infinity mode vector')
  assertOkReceipt(mode.reply, '/infinity mode')
  assert.ok(mode.reply.includes('mode=vector'), mode.reply)
})

await test('/infinity active：开/关成功回执带窗口、双阈值', async () => {
  const on = await replyOf('/infinity active 180 0.45')
  assertOkReceipt(on.reply, '/infinity active')
  assert.ok(on.reply.includes('活跃态=on'), on.reply)
  assert.ok(on.reply.includes('窗口=180s'), on.reply)
  assert.ok(on.reply.includes('活跃阈值=0.45'), on.reply)
  assert.ok(on.reply.includes('下一条消息生效'), on.reply)

  const off = await replyOf('/infinity active off')
  assertOkReceipt(off.reply, '/infinity active off')
  assert.ok(off.reply.includes('活跃态=off'), off.reply)
  assert.ok(off.reply.includes('基础阈值 0.55'), off.reply)
})

await test('/infinity anchors add|del：成功回执带序号/文本/剩余数量', async () => {
  const add = await replyOf('/infinity anchors add 大肥鱼是谁')
  assertOkReceipt(add.reply, '/infinity anchors add')
  assert.ok(add.reply.includes('已添加锚点 #3'), add.reply)
  assert.ok(add.reply.includes('大肥鱼是谁'), add.reply)

  const del = await replyOf('/infinity anchors del 2')
  assertOkReceipt(del.reply, '/infinity anchors del')
  assert.ok(del.reply.includes('已删除锚点 #2'), del.reply)
  assert.ok(del.reply.includes('在吗'), del.reply)
})

// ---------------------------------------------------------------------------
// 6. 失败/越界：❌ + 当前原值
// ---------------------------------------------------------------------------

await test('失败/越界回执统一：❌ 开头 + 「当前：」原值', async () => {
  const cases = [
    ['/model nope', '用法：/model'],
    ['/think huge', '用法：/think'],
    ['/kb maybe', '用法：/kb'],
    ['/web maybe', '用法：/web'],
    ['/debug maybe', '用法：/debug'],
    ['/ctx 99', '1~50'],
    ['/voice 乱写', '用法：/voice on|off|list'],
    ['/infinity 乱写', '用法：/infinity on|off|status'],
    ['/infinity cooldown 21 60', '冷却未改'],
    ['/infinity threshold 0.91', '阈值未改'],
    ['/infinity mode magic', '模式未改'],
    ['/infinity active 9 0.45', '活跃态未改'],
    ['/infinity active 180 0.6', '必须小于基础阈值'],
    ['/infinity anchors add', '用法：/infinity anchors add'],
    ['/infinity anchors del', '用法：/infinity anchors del'],
  ]
  for (const [text, expected] of cases) {
    const { reply } = await replyOf(text)
    assertFailReceipt(reply, text)
    assert.ok(reply.includes(expected), `${text} 回执缺少「${expected}」：${reply}`)
  }
})

await test('/persona 非法参数：保留旧「用法：/persona」前缀，但仍带 ❌ 与当前值', async () => {
  const { reply } = await replyOf('/persona maybe')
  assert.ok(reply.startsWith('用法：/persona'), reply)
  assert.ok(reply.includes(RECEIPT_FAIL), reply)
  assert.ok(reply.includes('当前：'), reply)
  assert.ok(reply.includes('kb=off'), reply)
})

await test('越界回执带边界说明与原值（冷却/阈值/活跃态）', async () => {
  const cooldown = await replyOf('/infinity cooldown 21 60')
  assertFailReceipt(cooldown.reply, 'cooldown 越界')
  assert.ok(cooldown.reply.includes('0~20'), cooldown.reply)
  assert.ok(cooldown.reply.includes('冷却未改'), cooldown.reply)

  const threshold = await replyOf('/infinity threshold 0.91')
  assertFailReceipt(threshold.reply, 'threshold 越界')
  assert.ok(threshold.reply.includes('0.3~0.9'), threshold.reply)

  const active = await replyOf('/infinity active 180 0.6')
  assertFailReceipt(active.reply, 'active 越界')
  assert.ok(active.reply.includes('必须小于基础阈值 0.55'), active.reply)
  assert.ok(active.reply.includes('活跃态未改'), active.reply)
})

await test('依赖缺失/动作失败也必须是 ❌ 回执（不静默）', async () => {
  const cases = [
    ['/voice on', { deps: { ttsSetEnabled: () => false } }, '语音开关保存失败'],
    ['/reload', { reloadResult: { ok: false, reason: '人设缺少官方版必需条款' } }, '已保留旧配置'],
    ['/claim wrong', { claimEnabled: true }, '口令不对'],
    ['/forget', { deps: { forgetSelf: undefined } }, '记忆清理未接入'],
    ['/infinity on', { deps: { infinityStatus: undefined } }, 'infinity 未接入'],
  ]
  for (const [text, options, expected] of cases) {
    const { reply } = await replyOf(text, options)
    assert.ok(reply.startsWith(RECEIPT_FAIL), `${text} 应以 ❌ 开头：${reply}`)
    assert.ok(reply.includes(expected), `${text} 回执缺少「${expected}」：${reply}`)
  }
  const reload = await replyOf('/reload', { reloadResult: { ok: false, reason: '人设缺少官方版必需条款' } })
  assertFailReceipt(reload.reply, '/reload 失败')
  assert.ok(reload.reply.includes('当前：route='), reload.reply)
})

// ---------------------------------------------------------------------------
// 7. 无权限：统一文案（不改）
// ---------------------------------------------------------------------------

await test('无权限回执：私聊 DENY_REPLY / 群内 GROUP_DENY_REPLY 原样返回', async () => {
  const c2c = await replyOf('/status', { isOwner: false })
  assert.equal(c2c.reply, DENY_REPLY)

  const groupSetting = await replyOf('/model local', { channel: 'group' })
  assert.equal(groupSetting.reply, GROUP_DENY_REPLY)
  assert.equal(groupSetting.harness.runtime.model, 'config', '被拒不得改状态')

  const groupVoice = await replyOf('/voice on', { channel: 'group' })
  assert.equal(groupVoice.reply, GROUP_DENY_REPLY)

  const groupTuning = await replyOf('/infinity cooldown 3 30', { channel: 'group' })
  assert.equal(groupTuning.reply, GROUP_DENY_REPLY)

  const groupForget = await replyOf('/forget group', { channel: 'group' })
  assert.equal(groupForget.reply, GROUP_DENY_REPLY)
  assert.deepEqual(groupForget.harness.calls.forget, [])
})

await test('群内只读/群管理放行：只读不被拒、群管理能改并回 ✅', async () => {
  for (const text of ['/help', '/quota', '/voice status', '/infinity status']) {
    const { reply } = await replyOf(text, { channel: 'group' })
    assert.notEqual(reply, GROUP_DENY_REPLY, `${text} 群内只读不应被拒`)
    assert.ok(reply.trim().length > 0)
  }
  const admin = await replyOf('/model local', { channel: 'group', isGroupAdmin: true })
  assertOkReceipt(admin.reply, '群管理员 /model')
  assert.equal(admin.harness.runtime.model, 'local')
})

// ---------------------------------------------------------------------------
// 8. 空/纯空白兜底
// ---------------------------------------------------------------------------

await test('空/纯空白回执兜底为 ✅ <指令> 已执行', async () => {
  const voice = await replyOf('/voice', { deps: { ttsStatusText: () => '   ' } })
  assert.equal(voice.reply, '✅ voice 已执行')

  const infinity = await replyOf('/infinity status', { deps: { infinityStatus: () => '' } })
  assert.equal(infinity.reply, '✅ infinity 已执行')
})

// ---------------------------------------------------------------------------
// 9. CLI --dry-run 全表遍历（与线上同一条 handleCommand 路径）
// ---------------------------------------------------------------------------

function makeStateDir(name) {
  const dir = join(STATE_ROOT, `_selftest-receipts-${name}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return dir
}

function runBridge(args, env) {
  return spawnSync(process.execPath, [BRIDGE, ...args], {
    cwd: HERE,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    env: { ...process.env, ...env },
  })
}

function parseJson(result, label) {
  assert.equal(result.status, 0, `${label} 退出码应为 0，实际 ${result.status}；stderr=${result.stderr}`)
  const text = String(result.stdout || '').trim()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} 输出不是 JSON：${text.slice(0, 300)}`)
  }
}

await test('CLI --dry-run 全表：每条指令 reply 非空（21/21）', () => {
  const dir = makeStateDir('all')
  try {
    const env = { QQBOT_STATE_DIR: dir }
    for (const command of COMMANDS) {
      const text = LEGAL.get(command.name)
      const result = runBridge(['--dry-run', '--text', text, '--as-owner'], env)
      const output = parseJson(result, `dry-run ${text}`)
      assert.ok(String(output.reply || '').trim().length > 0, `${text} CLI 回执为空`)
      assert.ok(output.replyChars > 0, `${text} replyChars 应为正数`)
      assert.ok(!output.reply.includes('（无输出）'), `${text} CLI 仍是旧兜底文案`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('CLI --dry-run：/forget 不再是「未接入」；/infinity on|off 不再失败', () => {
  const dir = makeStateDir('special')
  try {
    const env = { QQBOT_STATE_DIR: dir }
    const forget = parseJson(runBridge(['--dry-run', '--text', '/forget', '--as-owner'], env), 'forget')
    assert.match(forget.reply, /^✅ /, forget.reply)
    assert.ok(forget.reply.includes('已清空你自己的对话记忆'), forget.reply)
    assert.ok(forget.reply.includes('dry-run 未删'), forget.reply)

    const on = parseJson(runBridge(['--dry-run', '--text', '/infinity on', '--as-owner'], env), 'infinity on')
    assert.match(on.reply, /^✅ /, on.reply)
    assert.ok(on.reply.includes('infinity=on'), on.reply)

    const off = parseJson(runBridge(['--dry-run', '--text', '/infinity off', '--as-owner'], env), 'infinity off')
    assert.match(off.reply, /^✅ /, off.reply)
    assert.ok(off.reply.includes('infinity=off'), off.reply)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('CLI --dry-run：失败/越界也是 ❌ + 当前值', () => {
  const dir = makeStateDir('fail')
  try {
    const env = { QQBOT_STATE_DIR: dir }
    for (const text of ['/infinity cooldown 21 60', '/ctx 99', '/think huge']) {
      const output = parseJson(runBridge(['--dry-run', '--text', text, '--as-owner'], env), `dry-run ${text}`)
      assert.match(String(output.reply).trim(), FAIL_RE, `${text} 应以 ❌ 开头：${output.reply}`)
      assert.ok(String(output.reply).includes('当前：'), `${text} 缺少「当前：」：${output.reply}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('CLI --list-commands：版本 1.15.0、共 21 条', () => {
  const result = runBridge(['--list-commands'], {})
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes('v1.15.0'), result.stdout.slice(0, 200))
  assert.ok(result.stdout.includes('共 21 条'), result.stdout.slice(0, 200))
})

// ---------------------------------------------------------------------------

console.log('')
console.log(`总计 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) {
  console.log('结果：FAIL')
  process.exit(1)
}
console.log('结果：PASS')
process.exit(0)
