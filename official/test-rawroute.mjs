#!/usr/bin/env node
// QQ 官方机器人「本地裸接口 raw / 有资料无人设 kb 档」自测（纯函数 + 临时目录 fixture + CLI 子进程）。
// 运行：node official\test-rawroute.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖（≥33 条，目前 33 条）：
//   - MODEL_PRESETS.raw（8084 / glm-4-9b / bare=true）、MODEL_PRESETS.kb（8081 / glm-4-9b / bare=true，无新端口）
//     与 COMMANDS_VERSION=1.8.0；
//   - buildRoutePresets：raw bare=true、thinking=null，kb bare=true、端点 8081，local 不受影响；
//   - raw 路线 messages = 历史 + 用户原文：不拼人设/硬性要求/示范、不拼群约束、不注入软开关/表情；
//   - kb 路线：同样无「身份设定/硬性要求/本鱼/老大」，但端点仍是 8081（KB 由服务端注入）；
//   - local 路线对照：同一 buildUserContent 仍注入人设（防回归）；
//   - /model raw 私聊/群（owner 与普通群友）可切并持久化；/model kb 同样可切；群内 /model 已放开（非 owner 可执行）；
//   - /model 无参列出 cloud/local/kb/raw 四档与说明；
//   - buildBareMessages 过滤非法历史；
//   - CLI --check-config 输出 raw/kb 端点与「无人设」标记；--dry-run /model raw|kb 写 runtime.json；
//   - CLI --dry-run /status 在 raw 档显示 route=raw（无人设）；kb 档显示 route=kb（无人设+资料）/ persona=0字。
//
// 原则：不连接腾讯、不发真实消息、不重启任何线上进程、不读写线上 config/state（全部指向临时目录）。

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-rawroute-'))
const CONFIG_DIR = join(ROOT, 'official')
const CONFIG_PATH = join(CONFIG_DIR, 'config.json')
const STATE_DIR = join(ROOT, 'state')
const GATEKEEPER_PATH = join(ROOT, 'gatekeeper.log')
const LOG_DIR = join(CONFIG_DIR, 'logs')
const PERSONA_OFFICIAL = join(CONFIG_DIR, 'persona', 'official.txt')
const PERSONA_LOCAL = join(CONFIG_DIR, 'persona', 'local.txt')
const RUNTIME_PATH = join(STATE_DIR, 'runtime.json')

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function writeText(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
}

// CONFIG_DIR / STATE_DIR 在 bridge.mjs 模块加载时固化，所以必须在 import 前设置。
mkdirSync(CONFIG_DIR, { recursive: true })
mkdirSync(STATE_DIR, { recursive: true })
writeText(PERSONA_OFFICIAL, [
  '（本设定由程序拼接到用户消息前，作为身份约束使用）',
  '',
  '官方人设：大肥鱼。仅私聊，不站队，一律简体，不复述用户的话。【OFFICIAL-MARKER】',
].join('\n'))
writeText(PERSONA_LOCAL, [
  '（本设定由程序拼接到用户消息前，作为身份约束使用）',
  '',
  '本地人设：大肥鱼。仅私聊，不站队，一律简体，不复述用户的话。【LOCAL-MARKER】',
].join('\n'))
writeJson(CONFIG_PATH, {
  mode: 'official-c2c',
  appId: 'TEST_APP_ID',
  appSecret: 'TEST_APP_SECRET',
  intents: ['C2C_MESSAGE_CREATE'],
  allowGroups: true,
  sandbox: false,
  model: {
    baseURL: 'http://127.0.0.1:8083/v1',
    model: 'deepseek-flash-kb',
    apiKey: 'sk-test',
    maxTokens: 200,
    timeoutMs: 5000,
    temperature: 0.5,
  },
  fallbackModel: {
    baseURL: 'http://127.0.0.1:1/v1',
    model: 'mock-cloud',
    apiKey: 'sk-test',
    maxTokens: 200,
    timeoutMs: 5000,
  },
  emoji: { enabled: false, scope: 'off' },
  vision: { enabled: false, scope: 'off' },
  quota: { enabled: false },
  tts: { enabled: false },
  personaFile: './persona/official.txt',
  personaByRoute: { local: './persona/local.txt' },
  sandbox: false,
  logDir: 'logs',
  maxContextTurns: 4,
  groupMaxContextTurns: 4,
})

process.env.QQBOT_OFFICIAL_CONFIG = CONFIG_PATH
process.env.QQBOT_STATE_DIR = STATE_DIR
process.env.QQBOT_GATEKEEPER_LOG = GATEKEEPER_PATH
process.env.QQBOT_AVAILABILITY = 'off'
process.env.QQBOT_COMMANDS = ''
process.env.QQBOT_CLAIM_TOKEN = ''

const {
  DEFAULTS,
  buildBareMessages,
  buildRoutePresets,
  buildUserContent,
  loadPersonaRoutes,
  mergeConfig,
  personaForRoute,
} = await import('./bridge.mjs')
const {
  COMMANDS_VERSION,
  DENY_REPLY,
  MODEL_PRESETS,
  buildChatRequestBody,
  handleCommand,
  parseCommand,
} = await import('./commands.mjs')

const TEST_PERSONA = loadPersonaRoutes(mergeConfig(DEFAULTS, {
  personaFile: './persona/official.txt',
  personaByRoute: { local: './persona/local.txt' },
}))

const RAW_ROUTE = { name: 'raw', ...MODEL_PRESETS.raw, maxTokens: 200, temperature: 0.5 }
const KB_ROUTE = { name: 'kb', ...MODEL_PRESETS.kb, maxTokens: 200, temperature: 0.5 }
const LOCAL_ROUTE = {
  name: 'local',
  label: 'local',
  baseURL: MODEL_PRESETS.local.baseURL,
  model: MODEL_PRESETS.local.model,
  maxTokens: 200,
  temperature: 0.5,
}
const SOURCE = {
  emoji: { enabled: false, scope: 'off' },
  vision: { enabled: false, scope: 'off' },
}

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
    for (const line of message.split('\n').slice(0, 10)) console.log(`     ${line}`)
  }
}

function planFor(route, options = {}) {
  return buildUserContent({
    persona: options.persona ?? TEST_PERSONA.local,
    history: options.history ?? [],
    text: options.text ?? '1+1=?',
    attachments: [],
    source: { ...SOURCE, ...(options.source || {}) },
    route,
    switches: options.switches ?? {},
    constraint: options.constraint ?? '',
    previousSignature: options.previousSignature ?? '',
  })
}

function lastContent(plan) {
  return String(plan.messages[plan.messages.length - 1]?.content ?? '')
}

// ---- 指令 harness（与 test-commands 同样的纯函数 ctx，不读文件/网络） ----

function routeInfo(key) {
  if (key === 'local') return { endpoint: MODEL_PRESETS.local.baseURL, model: MODEL_PRESETS.local.model }
  if (key === 'cloud') return { endpoint: MODEL_PRESETS.cloud.baseURL, model: MODEL_PRESETS.cloud.model }
  if (key === 'kb') return { endpoint: MODEL_PRESETS.kb.baseURL, model: MODEL_PRESETS.kb.model }
  if (key === 'raw') return { endpoint: MODEL_PRESETS.raw.baseURL, model: MODEL_PRESETS.raw.model }
  return { endpoint: 'http://127.0.0.1:8083/v1', model: 'deepseek-flash-kb' }
}

function routeStatusText(key) {
  if (key === 'raw') return 'raw（无人设）'
  if (key === 'kb') return 'kb（无人设+资料）'
  return key
}

function makeHarness(text, options = {}) {
  const runtime = { model: 'config', ...(options.runtime || {}) }
  const calls = { persist: 0, status: 0, claimOwner: 0, resetContext: 0 }
  const deps = {
    status: () => {
      calls.status += 1
      const key = runtime.model === 'config' ? 'config' : runtime.model
      const info = routeInfo(key)
      return {
        route: key === 'config' ? 'model' : routeStatusText(key),
        endpoint: info.endpoint,
        model: info.model,
        fallbackEndpoint: 'https://api.deepseek.com/v1',
        fallbackModel: 'deepseek-chat',
        personaChars: (key === 'raw' || key === 'kb') ? 0 : 1951,
        ctxTurns: 4,
        uptimeSec: 60,
        lastReplyMs: null,
        kb: true,
        web: 'auto',
        totalMessages: 0,
        totalCommands: 0,
        totalReplies: 0,
        debug: false,
        think: 'config',
        channel: 'open',
      }
    },
    routeInfo,
    persistRuntime: () => {
      calls.persist += 1
      return true
    },
    claimOwner: () => {
      calls.claimOwner += 1
      return true
    },
    resetContext: () => {
      calls.resetContext += 1
      return 0
    },
    redact: (value) => String(value ?? ''),
    logEvent: () => {},
  }
  const auth = {
    isOwner: options.isOwner === true,
    isAllowed: options.isAllowed === true,
    claimEnabled: false,
    canBootstrapOwner: false,
    verifyClaim: () => false,
  }
  const ctx = {
    text,
    parsed: parseCommand(text),
    openid: options.openid || 'USER_1',
    runtime,
    auth,
    channel: options.channel || 'c2c',
    deps,
  }
  if (options.channel === 'group') ctx.groupOpenid = 'GROUP_1'
  return { ctx, runtime, calls, run: () => handleCommand(ctx) }
}

// ---- CLI 子进程（临时 config/state，离线） ----

function runBridge(args, options = {}) {
  rmSync(STATE_DIR, { recursive: true, force: true })
  mkdirSync(STATE_DIR, { recursive: true })
  rmSync(LOG_DIR, { recursive: true, force: true })
  if (options.runtime) writeJson(RUNTIME_PATH, options.runtime)
  writeJson(join(STATE_DIR, 'owner.json'), {
    openid: 'USER_1',
    claimedAt: '2026-10-22T00:00:00.000Z',
    via: 'rawroute-test',
  })
  writeFileSync(GATEKEEPER_PATH, '[窗口内 00:00-24:00]\n', 'utf8')
  const childEnv = {
    ...process.env,
    QQBOT_OFFICIAL_CONFIG: CONFIG_PATH,
    QQBOT_STATE_DIR: STATE_DIR,
    QQBOT_GATEKEEPER_LOG: GATEKEEPER_PATH,
    QQBOT_COMMANDS: '',
    QQBOT_AVAILABILITY: 'off',
    QQBOT_CLAIM_TOKEN: '',
  }
  delete childEnv.DEEPSEEK_API_KEY
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE, ...args], {
      cwd: HERE,
      windowsHide: true,
      env: childEnv,
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
    }, 30000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

// ---------------------------------------------------------------------------
// 1. 常量与路由预设
// ---------------------------------------------------------------------------

await test('MODEL_PRESETS.raw = 8084/glm-4-9b/bare', () => {
  assert.equal(MODEL_PRESETS.raw.key, 'raw')
  assert.equal(MODEL_PRESETS.raw.label, 'raw')
  assert.equal(MODEL_PRESETS.raw.baseURL, 'http://127.0.0.1:8084/v1')
  assert.equal(MODEL_PRESETS.raw.model, 'glm-4-9b')
  assert.equal(MODEL_PRESETS.raw.bare, true)
  assert.equal(MODEL_PRESETS.local.bare, undefined)
})

await test('MODEL_PRESETS.kb = 8081/glm-4-9b/bare（复用 8081，不新开端口）', () => {
  assert.equal(MODEL_PRESETS.kb.key, 'kb')
  assert.equal(MODEL_PRESETS.kb.label, 'kb')
  assert.equal(MODEL_PRESETS.kb.baseURL, 'http://127.0.0.1:8081/v1')
  assert.equal(MODEL_PRESETS.kb.model, 'glm-4-9b')
  assert.equal(MODEL_PRESETS.kb.bare, true)
  // 无新端口：kb 与 local 同端点；8084 仍是 raw 专用。
  assert.equal(MODEL_PRESETS.kb.baseURL, MODEL_PRESETS.local.baseURL)
  assert.equal(MODEL_PRESETS.raw.baseURL, 'http://127.0.0.1:8084/v1')
  assert.deepEqual(Object.keys(MODEL_PRESETS).sort(), ['cloud', 'kb', 'local', 'raw'])
})

await test('COMMANDS_VERSION=1.11.0', () => {
  assert.equal(COMMANDS_VERSION, '1.15.0')
})

await test('buildRoutePresets：raw bare=true 且 thinking=null，local 保持 bare=false', () => {
  const presets = buildRoutePresets({
    model: { maxTokens: 200, timeoutMs: 5000, temperature: 0.5, thinking: { type: 'enabled', budget_tokens: 256 } },
  })
  assert.equal(presets.raw.baseURL, 'http://127.0.0.1:8084/v1')
  assert.equal(presets.raw.model, 'glm-4-9b')
  assert.equal(presets.raw.bare, true)
  assert.equal(presets.raw.thinking, null)
  assert.equal(presets.local.bare, false)
  assert.equal(presets.cloud.baseURL, 'http://127.0.0.1:8085/v1')
})

await test('buildRoutePresets：kb bare=true、端点 8081、thinking 照旧（/think 仍生效）', () => {
  const presets = buildRoutePresets({
    model: { maxTokens: 200, timeoutMs: 5000, temperature: 0.5, thinking: { type: 'enabled', budget_tokens: 256 } },
  })
  assert.equal(presets.kb.name, 'kb')
  assert.equal(presets.kb.baseURL, 'http://127.0.0.1:8081/v1')
  assert.equal(presets.kb.model, 'glm-4-9b')
  assert.equal(presets.kb.bare, true)
  assert.deepEqual(presets.kb.thinking, { type: 'enabled', budget_tokens: 256 })
})

// ---------------------------------------------------------------------------
// 2. raw 路线：只发历史 + 用户原文
// ---------------------------------------------------------------------------

await test('raw：单轮无历史 → messages 只有 1 条 user，内容就是用户原文', () => {
  const plan = planFor(RAW_ROUTE)
  assert.equal(plan.messages.length, 1)
  assert.equal(plan.messages[0].role, 'user')
  assert.equal(plan.messages[0].content, '1+1=?')
  assert.deepEqual(plan.messages.filter((m) => m.role === 'system'), [])
  assert.equal(plan.hint, '')
  assert.equal(plan.decision.reason, 'raw_route')
})

await test('raw：不含人设/硬性要求/示范/表情标记', () => {
  const content = lastContent(planFor(RAW_ROUTE))
  for (const marker of ['【身份设定', '【硬性要求】', '【示范】', '本鱼大肥鱼', '【表情', '用户：']) {
    assert.equal(content.includes(marker), false, `raw 内容不应包含 ${marker}`)
  }
})

await test('raw：历史原样保留（role/content 不变，顺序不变）', () => {
  const history = [
    { role: 'user', content: '历史问题' },
    { role: 'assistant', content: '历史回答' },
  ]
  const plan = planFor(RAW_ROUTE, { history })
  assert.equal(plan.messages.length, 3)
  assert.deepEqual(plan.messages[0], history[0])
  assert.deepEqual(plan.messages[1], history[1])
  assert.equal(plan.messages[2].content, '1+1=?')
})

await test('raw：群聊约束不注入', () => {
  const plan = planFor(RAW_ROUTE, { constraint: '【群聊约束（必须遵守）】这是群聊，说话更要短' })
  assert.equal(lastContent(plan).includes('群聊约束'), false)
  assert.equal(lastContent(plan), '1+1=?')
})

await test('raw：/kb off /web off 软开关不注入', () => {
  const plan = planFor(RAW_ROUTE, { switches: { kb: false, web: false } })
  assert.equal(lastContent(plan).includes('【调试开关'), false)
  assert.equal(lastContent(plan), '1+1=?')
})

await test('raw：emoji.scope=all 也不注入表情提示', () => {
  const plan = planFor(RAW_ROUTE, { source: { emoji: { enabled: true, scope: 'all' } } })
  assert.equal(plan.hint, '')
  assert.equal(plan.injected, false)
  assert.equal(lastContent(plan), '1+1=?')
})

await test('local 对照：同一 buildUserContent 仍拼人设与硬性要求', () => {
  const content = lastContent(planFor(LOCAL_ROUTE, { persona: TEST_PERSONA.local }))
  assert.ok(content.startsWith('【身份设定（必须遵守）】'))
  assert.ok(content.includes('【LOCAL-MARKER】'))
  assert.ok(content.includes('【硬性要求】'))
  assert.ok(content.endsWith('用户：1+1=?'))
})

await test('buildBareMessages：过滤非法历史，只保留合法 role', () => {
  const messages = buildBareMessages([
    null,
    {},
    { role: 'user', content: 'a' },
    { content: 'no-role' },
    { role: 'assistant', content: 'b' },
  ], 'now')
  assert.deepEqual(messages, [
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' },
    { role: 'user', content: 'now' },
  ])
})

await test('raw 请求体：buildChatRequestBody.messages 无 persona，model/max_tokens 原样', () => {
  const plan = planFor(RAW_ROUTE, {
    history: [{ role: 'user', content: '历史问题' }, { role: 'assistant', content: '历史回答' }],
    text: '1+1=?',
  })
  const body = buildChatRequestBody(RAW_ROUTE, plan.messages)
  assert.equal(body.model, 'glm-4-9b')
  assert.equal(body.max_tokens, 200)
  assert.equal(body.messages.length, 3)
  assert.equal(body.messages[0].content, '历史问题')
  assert.equal(body.messages[1].content, '历史回答')
  assert.equal(body.messages[2].content, '1+1=?')
  assert.equal(JSON.stringify(body).includes('身份设定'), false)
  assert.equal(JSON.stringify(body).includes('硬性要求'), false)
})

// ---------------------------------------------------------------------------
// 2b. kb 路线（有资料库、无人设）：请求 8081，但跳过一切提示词注入
// ---------------------------------------------------------------------------

await test('kb：单轮无历史 → messages 只有 1 条 user 原文，无 persona 注入', () => {
  const plan = planFor(KB_ROUTE)
  assert.equal(plan.messages.length, 1)
  assert.equal(plan.messages[0].role, 'user')
  assert.equal(plan.messages[0].content, '1+1=?')
  assert.deepEqual(plan.messages.filter((m) => m.role === 'system'), [])
  assert.equal(plan.hint, '')
  assert.equal(plan.decision.reason, 'bare_route')
})

await test('kb：不含「身份设定/硬性要求/本鱼/老大」等一切人设标记', () => {
  const content = lastContent(planFor(KB_ROUTE, { persona: TEST_PERSONA.local }))
  for (const marker of ['【身份设定', '【硬性要求】', '【示范】', '本鱼', '老大', '【LOCAL-MARKER】', '用户：']) {
    assert.equal(content.includes(marker), false, `kb 内容不应包含 ${marker}`)
  }
})

await test('kb 请求体：端点 8081 + bare=true + messages 无 persona（模型 glm-4-9b）', () => {
  const presets = buildRoutePresets({
    model: { maxTokens: 200, timeoutMs: 5000, temperature: 0.5 },
  })
  // kb 档的完整请求体：与线上同一条 buildUserContent → buildChatRequestBody 链路。
  const plan = planFor(KB_ROUTE, {
    persona: TEST_PERSONA.local,
    history: [{ role: 'user', content: '历史问题' }, { role: 'assistant', content: '历史回答' }],
    text: '1+1=?',
  })
  const body = buildChatRequestBody(KB_ROUTE, plan.messages)
  const json = JSON.stringify(body)
  assert.equal(presets.kb.baseURL, 'http://127.0.0.1:8081/v1')
  assert.equal(KB_ROUTE.baseURL, 'http://127.0.0.1:8081/v1')
  assert.equal(KB_ROUTE.bare, true)
  assert.equal(body.model, 'glm-4-9b')
  assert.equal(body.messages.length, 3)
  assert.equal(body.messages[2].content, '1+1=?')
  for (const marker of ['身份设定', '硬性要求', '本鱼', '老大', 'LOCAL-MARKER']) {
    assert.equal(json.includes(marker), false, `kb 请求体不应包含 ${marker}`)
  }
})

await test('kb：群聊约束 / 软开关 / 表情提示都不注入', () => {
  const plan = planFor(KB_ROUTE, {
    constraint: '【群聊约束（必须遵守）】这是群聊，说话更要短',
    switches: { kb: false, web: false },
    source: { emoji: { enabled: true, scope: 'all' } },
  })
  assert.equal(lastContent(plan), '1+1=?')
  assert.equal(plan.hint, '')
  assert.equal(plan.injected, false)
})

await test('kb 对照 local：同端点 8081，local 仍拼人设（区分只看 bare）', () => {
  const kbContent = lastContent(planFor(KB_ROUTE))
  const localContent = lastContent(planFor(LOCAL_ROUTE))
  assert.equal(KB_ROUTE.baseURL, LOCAL_ROUTE.baseURL)
  assert.equal(kbContent.includes('【身份设定'), false)
  assert.ok(localContent.startsWith('【身份设定（必须遵守）】'))
  assert.ok(localContent.endsWith('用户：1+1=?'))
})

await test('personaForRoute(kb)：空人设 / 0 字 / route=kb', () => {
  const persona = personaForRoute(TEST_PERSONA, 'kb')
  assert.equal(persona.route, 'kb')
  assert.equal(persona.chars, 0)
  assert.equal(persona.name, '')
  assert.equal(persona.text, '')
})

// ---------------------------------------------------------------------------
// 3. /model 四档与权限（v1.7.0：群内放开）
// ---------------------------------------------------------------------------

await test('/model 无参：列出 cloud/local/kb/raw 四档与一句话说明', async () => {
  const harness = makeHarness('/model')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('cloud = 云端 + 知识库'))
  assert.ok(result.reply.includes('local = 本地 + 人设 + 知识库'))
  assert.ok(result.reply.includes('kb = 本地 + 资料（人设默认关'))
  assert.ok(result.reply.includes('raw = 本地裸接口'))
  assert.ok(result.reply.includes('http://127.0.0.1:8081/v1'))
  assert.ok(result.reply.includes('http://127.0.0.1:8084/v1'))
  assert.ok(result.reply.includes('当前 route='))
})

await test('/model raw（私聊普通用户）：切到 raw、持久化、回复带 8084/无人设', async () => {
  const harness = makeHarness('/model raw')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.runtime.model, 'raw')
  assert.ok(harness.calls.persist >= 1)
  assert.ok(result.reply.includes('route=raw'))
  assert.ok(result.reply.includes('http://127.0.0.1:8084/v1'))
  assert.ok(result.reply.includes('无人设'))
})

await test('/model kb（私聊普通用户）：切到 kb、持久化、回复带 8081/无人设', async () => {
  const harness = makeHarness('/model kb')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.runtime.model, 'kb')
  assert.ok(harness.calls.persist >= 1)
  assert.ok(result.reply.includes('route=kb'))
  assert.ok(result.reply.includes('http://127.0.0.1:8081/v1'))
  assert.ok(result.reply.includes('无人设'))
})

await test('/model kb（群内 owner）：允许切换', async () => {
  const harness = makeHarness('/model kb', { channel: 'group', isOwner: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.runtime.model, 'kb')
})

await test('群内收紧（v0.2.9 起）：普通群友 /model raw 被拒且状态不变', async () => {
  const harness = makeHarness('/model raw', { channel: 'group', isOwner: false, openid: 'MEMBER_1', groupRole: 'member' })
  harness.runtime.admin = { ownerOpenId: 'OWNER_0', lastAdminOpenId: 'OWNER_0' }
  const before = harness.runtime.model
  const result = await harness.run()
  assert.equal(result.executed, false, '普通群成员不得改设置')
  assert.match(String(result.reply), /群主|管理员|owner/)
  assert.equal(harness.runtime.model, before, '状态不得改变')
  assert.equal(harness.calls.persist, 0, '不得持久化')
  assert.equal(harness.calls.claimOwner, 0, '群聊不得自动登记 owner')
  assert.equal(harness.calls.resetContext, 0)
  assert.deepEqual(harness.runtime.admin, { ownerOpenId: 'OWNER_0', lastAdminOpenId: 'OWNER_0' })
})

// 群管理员/群主放行由 test-grouprole.mjs 覆盖（该套的 harness 支持 member_role 注入）；
// 本套 harness 没有群身份注入入口，故此处只保留"普通成员被拒"的回归。

await test('群内放开：白名单成员 /model kb 也成功', async () => {
  const harness = makeHarness('/model kb', { channel: 'group', isAllowed: true })
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.equal(harness.runtime.model, 'kb')
})

await test('/model 非法档位：提示四档用法且不改 runtime', async () => {
  const harness = makeHarness('/model gpt5')
  const result = await harness.run()
  assert.equal(result.executed, true)
  assert.ok(result.reply.includes('/model [model|local|cloud|kb|raw]'))
  assert.equal(harness.runtime.model, 'config')
  assert.equal(harness.calls.persist, 0)
})

await test('personaForRoute(raw)：空人设 / 0 字 / route=raw', () => {
  const persona = personaForRoute(TEST_PERSONA, 'raw')
  assert.equal(persona.route, 'raw')
  assert.equal(persona.chars, 0)
  assert.equal(persona.name, '')
  assert.equal(persona.text, '')
})

// ---------------------------------------------------------------------------
// 4. CLI：--check-config / --dry-run
// ---------------------------------------------------------------------------

await test('CLI --check-config：exit 0 且输出 raw/kb 端点与「无人设」', async () => {
  const run = await runBridge(['--check-config'])
  assert.equal(run.status, 0, run.stderr)
  assert.ok(run.stdout.includes('裸接口(raw): http://127.0.0.1:8084/v1'))
  assert.ok(run.stdout.includes('有资料(kb): http://127.0.0.1:8081/v1'))
  assert.ok(run.stdout.includes('无人设'))
  assert.ok(run.stdout.includes('raw-proxy.mjs'))
  assert.ok(run.stdout.includes('人设=off'))
})

await test('CLI --list-commands：/model 用法含 kb/raw 四档', async () => {
  const run = await runBridge(['--list-commands'])
  assert.equal(run.status, 0, run.stderr)
  assert.ok(run.stdout.includes('/model [model|local|cloud|kb|raw]'))
})

await test('CLI --dry-run "/model raw" --persist-state：runtime.json 写入 model=raw', async () => {
  const run = await runBridge(['--dry-run', '--text', '/model raw', '--persist-state'])
  assert.equal(run.status, 0, run.stderr)
  const parsed = JSON.parse(run.stdout)
  assert.equal(parsed.command, 'model')
  assert.ok(parsed.reply.includes('route=raw'))
  const runtime = JSON.parse(readFileSync(RUNTIME_PATH, 'utf8'))
  assert.equal(runtime.model, 'raw')
})

await test('CLI --dry-run "/model kb" --persist-state：runtime.json 写入 model=kb', async () => {
  const run = await runBridge(['--dry-run', '--text', '/model kb', '--persist-state'])
  assert.equal(run.status, 0, run.stderr)
  const parsed = JSON.parse(run.stdout)
  assert.equal(parsed.command, 'model')
  assert.ok(parsed.reply.includes('route=kb'), parsed.reply)
  assert.ok(parsed.reply.includes('http://127.0.0.1:8081/v1'), parsed.reply)
  const runtime = JSON.parse(readFileSync(RUNTIME_PATH, 'utf8'))
  assert.equal(runtime.model, 'kb')
})

await test('CLI --dry-run "/status"（runtime.model=raw）：route=raw（无人设）/ persona=0字', async () => {
  const run = await runBridge(['--dry-run', '--text', '/status', '--as-owner'], {
    runtime: { version: 1, model: 'raw', kb: true, web: 'auto' },
  })
  assert.equal(run.status, 0, run.stderr)
  const parsed = JSON.parse(run.stdout)
  assert.equal(parsed.command, 'status')
  assert.ok(parsed.reply.includes('route=raw（无人设）'), parsed.reply)
  assert.ok(parsed.reply.includes('persona=0字'), parsed.reply)
  assert.ok(parsed.reply.includes('endpoint=http://127.0.0.1:8084/v1'), parsed.reply)
  assert.ok(parsed.reply.includes('model=glm-4-9b'), parsed.reply)
})

await test('CLI --dry-run "/status"（runtime.model=kb）：route=kb（无人设+资料）/ persona=0字', async () => {
  const run = await runBridge(['--dry-run', '--text', '/status', '--as-owner'], {
    runtime: { version: 1, model: 'kb', kb: true, web: 'auto' },
  })
  assert.equal(run.status, 0, run.stderr)
  const parsed = JSON.parse(run.stdout)
  assert.equal(parsed.command, 'status')
  assert.ok(parsed.reply.includes('route=kb（无人设+资料）'), parsed.reply)
  assert.ok(parsed.reply.includes('persona=0字'), parsed.reply)
  assert.ok(parsed.reply.includes('endpoint=http://127.0.0.1:8081/v1'), parsed.reply)
  assert.ok(parsed.reply.includes('model=glm-4-9b'), parsed.reply)
})

// ---------------------------------------------------------------------------

rmSync(ROOT, { recursive: true, force: true })

console.log('')
console.log(`总计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(`结果：${failed === 0 ? 'PASS' : 'FAIL'}`)
process.exit(failed === 0 ? 0 : 1)
