#!/usr/bin/env node
// /web 三态 + /kb 开关 + 8083 请求头 的离线自测（全 mock：不联网、不启停进程、不写生产 state）。
// 运行：node official\test-webtoogle.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖：
//   - commands.mjs 三态持久化（on/auto/off；旧布尔 true/false 兼容）与 /status、/help 文案；
//   - bridge.mjs kbControlHeaders：on→x-kb-web: force / off→x-kb-web: off / auto→不发头；
//     /kb off→x-kb-mode: off；
//   - buildLlmRequestHeaders / buildVisionRequestHeaders：视觉直连永远不带 x-kb-* 头；
//   - 权限：/web 公开可用，/kb 仅 owner。

import assert from 'node:assert/strict'

import {
  COMMANDS,
  COMMANDS_VERSION,
  WEB_MODES,
  formatHelp,
  handleCommand,
  listCommandsText,
  normalizeWebMode,
  parseCommand,
  webHeaderForMode,
} from './commands.mjs'
import {
  buildLlmRequestHeaders,
  buildVisionRequestHeaders,
  kbControlHeaders,
  kbEnabledOf,
  webModeOf,
} from './bridge.mjs'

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
    console.log(`     ${error?.stack?.split('\n').slice(0, 4).join('\n     ') || error}`)
  }
}

const STATUS_BASE = {
  route: 'model',
  endpoint: 'http://127.0.0.1:8083/v1',
  model: 'deepseek-flash-kb',
  fallbackEndpoint: 'https://api.deepseek.com/v1',
  fallbackModel: 'deepseek-chat',
  personaChars: 1951,
  ctxTurns: 6,
  uptimeSec: 3600,
  lastReplyMs: 1234,
  totalMessages: 12,
  totalCommands: 3,
  totalReplies: 9,
  debug: false,
  think: 'config',
  owner: 'yes',
  channel: 'open',
}

// 模拟 commands.mjs 需要的 ctx；runtime 与生产同形（web 可为 true/false/'auto'）。
function makeHarness(text, options = {}) {
  const runtime = {
    version: 1,
    admin: { ownerOpenId: '', lastAdminOpenId: '' },
    debug: false,
    model: 'config',
    ctx: null,
    kb: true,
    web: 'auto',
    think: null,
    updatedAt: '',
    ...(options.runtime || {}),
  }
  const calls = { persist: 0, status: 0 }
  const ctx = {
    text,
    parsed: parseCommand(text),
    openid: 'MOCK_OPENID_0001',
    channel: options.channel || 'c2c',
    runtime,
    auth: {
      isOwner: options.isOwner === true,
      isAllowed: false,
      claimEnabled: false,
      canBootstrapOwner: false,
    },
    deps: {
      uptimeSec: () => 3600,
      persistRuntime: () => {
        calls.persist += 1
        return true
      },
      status: () => {
        calls.status += 1
        return {
          ...STATUS_BASE,
          kb: runtime.kb !== false,
          web: runtime.web,
          // 模拟新 bridge 快照字段（真实 statusSnapshot 会提供）
          webMode: normalizeWebMode(runtime.web),
          kbForward: true,
        }
      },
    },
  }
  return { ctx, runtime, calls, run: () => handleCommand(ctx) }
}

function commandOf(name) {
  return COMMANDS.find((item) => item.name === name)
}

// ---------------------------------------------------------------------------
// 1. 版本 / 指令表 / 三态纯函数
// ---------------------------------------------------------------------------

await test('指令版本为 1.11.0', () => {
  assert.equal(COMMANDS_VERSION, '1.15.0')
})

await test('/web 用法为 on|auto|off，描述注明 8083 请求头', () => {
  const command = commandOf('web')
  assert.equal(command.usage, '/web on|auto|off')
  assert.ok(command.desc.includes('8083'))
  assert.ok(command.desc.includes('on') && command.desc.includes('auto') && command.desc.includes('off'))
})

await test('/kb 描述注明 x-kb-mode: off', () => {
  const command = commandOf('kb')
  assert.ok(command.desc.includes('x-kb-mode: off'))
})

await test('WEB_MODES 三态顺序固定', () => {
  assert.deepEqual([...WEB_MODES], ['on', 'auto', 'off'])
})

await test('normalizeWebMode：旧布尔 true→on / false→off', () => {
  assert.equal(normalizeWebMode(true), 'on')
  assert.equal(normalizeWebMode(false), 'off')
})

await test('normalizeWebMode：字符串 on/auto/off 与 force 归一', () => {
  assert.equal(normalizeWebMode('on'), 'on')
  assert.equal(normalizeWebMode('force'), 'on')
  assert.equal(normalizeWebMode('auto'), 'auto')
  assert.equal(normalizeWebMode('off'), 'off')
})

await test('normalizeWebMode：缺省/未知值回落 auto', () => {
  assert.equal(normalizeWebMode(undefined), 'auto')
  assert.equal(normalizeWebMode(null), 'auto')
  assert.equal(normalizeWebMode('???'), 'auto')
})

await test('webHeaderForMode：on→force / off→off / auto→空串', () => {
  assert.equal(webHeaderForMode('on'), 'force')
  assert.equal(webHeaderForMode(true), 'force')
  assert.equal(webHeaderForMode('off'), 'off')
  assert.equal(webHeaderForMode(false), 'off')
  assert.equal(webHeaderForMode('auto'), '')
})

// ---------------------------------------------------------------------------
// 2. /web 三态指令（持久化 + 文案）
// ---------------------------------------------------------------------------

await test('/web on：runtime.web=true、持久化 1 次、提示 x-kb-web: force', async () => {
  const harness = makeHarness('/web on')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.runtime.web, true)
  assert.equal(harness.calls.persist, 1)
  assert.ok(result.reply.includes('web=on'))
  assert.ok(result.reply.includes('x-kb-web: force'))
})

await test('/web auto：runtime.web="auto"、持久化、提示不发头', async () => {
  const harness = makeHarness('/web auto', { runtime: { web: true } })
  const result = await harness.run()
  assert.equal(harness.runtime.web, 'auto')
  assert.equal(harness.calls.persist, 1)
  assert.ok(result.reply.includes('web=auto'))
  assert.ok(result.reply.includes('不发') || result.reply.includes('启发式'))
})

await test('/web off：runtime.web=false、持久化、提示 x-kb-web: off', async () => {
  const harness = makeHarness('/web off', { runtime: { web: 'auto' } })
  const result = await harness.run()
  assert.equal(harness.runtime.web, false)
  assert.equal(harness.calls.persist, 1)
  assert.ok(result.reply.includes('web=off'))
  assert.ok(result.reply.includes('x-kb-web: off'))
})

await test('/web 无参数显示当前 on 模式（不再叫软开关）', async () => {
  const result = await makeHarness('/web', { runtime: { web: true } }).run()
  assert.ok(result.reply.includes('web=on'))
  assert.ok(result.reply.includes('联网模式'))
  assert.ok(!result.reply.includes('软开关'))
})

await test('/web 无参数显示当前 auto 模式', async () => {
  const result = await makeHarness('/web', { runtime: { web: 'auto' } }).run()
  assert.ok(result.reply.includes('web=auto'))
})

await test('/web 无参数显示当前 off 模式', async () => {
  const result = await makeHarness('/web', { runtime: { web: false } }).run()
  assert.ok(result.reply.includes('web=off'))
})

await test('/web 非法参数：提示用法且不改状态', async () => {
  const harness = makeHarness('/web maybe', { runtime: { web: 'auto' } })
  const result = await harness.run()
  assert.equal(harness.runtime.web, 'auto')
  assert.equal(harness.calls.persist, 0)
  assert.ok(result.reply.includes('用法'))
})

await test('旧值兼容：runtime.web=true 的 /web 显示 on', async () => {
  const result = await makeHarness('/web', { runtime: { web: true } }).run()
  assert.ok(result.reply.includes('web=on'))
})

await test('/web off 普通用户可用（public）', async () => {
  const harness = makeHarness('/web off', { isOwner: false })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.runtime.web, false)
})

// ---------------------------------------------------------------------------
// 3. /kb 开关（持久化 + 文案 + 权限）
// ---------------------------------------------------------------------------

await test('/kb off：runtime.kb=false、持久化、提示 x-kb-mode: off', async () => {
  const harness = makeHarness('/kb off', { isOwner: true })
  const result = await harness.run()
  assert.equal(harness.runtime.kb, false)
  assert.equal(harness.calls.persist, 1)
  assert.ok(result.reply.includes('kb=off'))
  assert.ok(result.reply.includes('x-kb-mode: off'))
})

await test('/kb on：runtime.kb=true、持久化、不再带 off 头', async () => {
  const harness = makeHarness('/kb on', { isOwner: true, runtime: { kb: false } })
  const result = await harness.run()
  assert.equal(harness.runtime.kb, true)
  assert.equal(harness.calls.persist, 1)
  assert.ok(result.reply.includes('kb=on'))
  assert.ok(result.reply.includes('不发 x-kb-mode'))
})

await test('/kb 无参数显示当前状态', async () => {
  const on = await makeHarness('/kb', { isOwner: true, runtime: { kb: true } }).run()
  assert.ok(on.reply.includes('kb=on'))
  const off = await makeHarness('/kb', { isOwner: true, runtime: { kb: false } }).run()
  assert.ok(off.reply.includes('kb=off'))
})

await test('/kb 非法参数提示用法且不改状态', async () => {
  const harness = makeHarness('/kb maybe', { isOwner: true })
  const result = await harness.run()
  assert.equal(harness.runtime.kb, true)
  assert.equal(harness.calls.persist, 0)
  assert.ok(result.reply.includes('用法'))
})

await test('/kb off 普通用户被拒且不改状态', async () => {
  const harness = makeHarness('/kb off', { isOwner: false })
  const result = await harness.run()
  assert.equal(result.executed, false)
  assert.equal(harness.runtime.kb, true)
  assert.equal(harness.calls.persist, 0)
})

// ---------------------------------------------------------------------------
// 4. 请求头映射（bridge.kbControlHeaders / buildLlmRequestHeaders）
// ---------------------------------------------------------------------------

await test('kbControlHeaders：auto + kb on → 不发任何控制头', () => {
  assert.deepEqual(kbControlHeaders({ web: 'auto', kb: true }), {})
  assert.deepEqual(kbControlHeaders({}), {})
})

await test('kbControlHeaders：on/true → x-kb-web: force', () => {
  assert.deepEqual(kbControlHeaders({ web: 'on', kb: true }), { 'x-kb-web': 'force' })
  assert.deepEqual(kbControlHeaders({ web: true, kb: true }), { 'x-kb-web': 'force' })
})

await test('kbControlHeaders：off/false → x-kb-web: off', () => {
  assert.deepEqual(kbControlHeaders({ web: 'off', kb: true }), { 'x-kb-web': 'off' })
  assert.deepEqual(kbControlHeaders({ web: false, kb: true }), { 'x-kb-web': 'off' })
})

await test('kbControlHeaders：kb off → x-kb-mode: off', () => {
  assert.deepEqual(kbControlHeaders({ web: 'auto', kb: false }), { 'x-kb-mode': 'off' })
})

await test('kbControlHeaders：on + kb off → 两个头同时带', () => {
  assert.deepEqual(
    kbControlHeaders({ web: 'on', kb: false }),
    { 'x-kb-web': 'force', 'x-kb-mode': 'off' },
  )
})

await test('webModeOf / kbEnabledOf：旧布尔与字符串一致归一', () => {
  assert.equal(webModeOf({ web: true }), 'on')
  assert.equal(webModeOf({ web: false }), 'off')
  assert.equal(webModeOf({ web: 'auto' }), 'auto')
  assert.equal(webModeOf({}), 'auto')
  assert.equal(kbEnabledOf({ kb: false }), false)
  assert.equal(kbEnabledOf({}), true)
})

await test('buildLlmRequestHeaders：/web on 的请求头含 x-kb-web: force', () => {
  const headers = buildLlmRequestHeaders(kbControlHeaders({ web: 'on', kb: true }))
  assert.equal(headers['x-kb-web'], 'force')
  assert.equal(headers['content-type'], 'application/json')
  assert.equal(headers['x-kb-mode'], undefined)
})

await test('buildLlmRequestHeaders：/web off + /kb off 的请求头齐全', () => {
  const headers = buildLlmRequestHeaders(kbControlHeaders({ web: 'off', kb: false }), 'mock-key')
  assert.equal(headers['x-kb-web'], 'off')
  assert.equal(headers['x-kb-mode'], 'off')
  assert.equal(headers.authorization, 'Bearer mock-key')
})

await test('视觉直连请求头永远不带 x-kb-*（/web、/kb 设置不影响）', () => {
  const headers = buildVisionRequestHeaders('mock-key')
  assert.equal(headers['x-kb-web'], undefined)
  assert.equal(headers['x-kb-mode'], undefined)
  assert.equal(headers['content-type'], 'application/json')
  assert.equal(headers.authorization, 'Bearer mock-key')
})

// ---------------------------------------------------------------------------
// 5. /status 与 /help 展示
// ---------------------------------------------------------------------------

await test('/status on+on：显示 web=on（→8083 force）与 kb=on（→8083 注入）', async () => {
  const result = await makeHarness('/status', { isOwner: true, runtime: { web: 'on', kb: true } }).run()
  assert.ok(!result.reply.includes('\n'))
  assert.ok(result.reply.includes('web=on（→8083 force）'), result.reply)
  assert.ok(result.reply.includes('kb=on（→8083 注入）'), result.reply)
})

await test('/status auto：显示服务端启发式', async () => {
  const result = await makeHarness('/status', { isOwner: true, runtime: { web: 'auto', kb: true } }).run()
  assert.ok(result.reply.includes('web=auto（→8083 启发式）'), result.reply)
})

await test('/status off + kb off：显示两个服务端 off', async () => {
  const result = await makeHarness('/status', { isOwner: true, runtime: { web: 'off', kb: false } }).run()
  assert.ok(result.reply.includes('web=off（→8083 off）'), result.reply)
  assert.ok(result.reply.includes('kb=off（→8083 off 跳过）'), result.reply)
})

await test('/help（owner）列出 /web on|auto|off 新用法', () => {
  const text = formatHelp({ audience: 'owner' })
  assert.ok(text.includes('/web on|auto|off'), text)
})

await test('/help（群聊普通用户）显示只读项与改设置权限说明', () => {
  const text = formatHelp({ audience: 'public', channel: 'group' })
  assert.ok(text.includes('/voice status'), text)
  assert.ok(/群主|管理员/.test(text), text)
  assert.ok(!text.includes('/web on'), '改设置指令不再出现在普通成员帮助里')
})

await test('--list-commands 文本包含 v1.4.0 与 /web on|auto|off', () => {
  const text = listCommandsText()
  assert.ok(text.includes(`v${COMMANDS_VERSION}`))
  assert.ok(text.includes('/web on|auto|off'))
  assert.ok(text.includes('x-kb-mode: off'))
})

console.log('')
console.log(`总计 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) {
  console.log('结果：FAIL')
  process.exitCode = 1
} else {
  console.log('结果：PASS')
}
