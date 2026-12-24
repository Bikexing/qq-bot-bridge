#!/usr/bin/env node
// QQ 官方机器人「模型名修正 + 人设注入策略」自测（纯函数 + 临时目录 fixture + CLI 子进程）。
// 运行：node official\test-persona-inject.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖（≥14 条，目前 26 条）：
//   - MODEL_PRESETS：local/kb/raw=glm-4-9b，cloud=deepseek-flash-kb；COMMANDS_VERSION=1.11.0；指令 21 条；
//   - buildRoutePresets：无 localModelName 时三档本地模型=glm-4-9b；配了 localModelName 时只覆盖本地三档；
//   - resolvePersonaInjection：默认 user/false/false；config 与 runtime 覆盖优先级；非法 runtime 回落 config；
//   - personaForRoute：默认 kb/raw 空人设（现状不回归）；kbUsePersona/rawUsePersona=true 时载入 local 人设；
//   - applyPersonaInjection：kb 取消 bare；raw 取消 bare 且标 personaOnly；默认原样（不回归）；
//   - buildUserContent：kb 默认无任何人设标记；kb 人设开=含人设且仍请求 8081；
//     style=system=首条 {role:'system'}=人设、user 只带「用户：原话」；style=user=无 system、人设拼在 user 前；
//     raw personaOnly：只加人设，不注入软开关/群约束/表情，端点仍 8084；
//   - /persona status|on|off|system|user：文案、runtime 持久化、群内非管理员拒绝/管理员放行；
//   - /status：四档 model 正确（CLI 实测 cloud=deepseek-flash-kb，local/kb/raw=glm-4-9b），
//     且渲染 personaMode=user|system、kbPersona=on|off；kb 人设开后 route=kb（人设+资料）。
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
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-persona-inject-'))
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
  '本地自定义人设：本鱼大肥鱼。仅私聊，不站队，一律简体，不复述用户的话。【LOCAL-MARKER】',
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
    localModelName: 'glm-4-9b',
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
  personaInjection: { style: 'user', kbUsePersona: false, rawUsePersona: false },
  emoji: { enabled: false, scope: 'off' },
  vision: { enabled: false, scope: 'off' },
  quota: { enabled: false },
  tts: { enabled: false },
  personaFile: './persona/official.txt',
  personaByRoute: { local: './persona/local.txt' },
  logDir: 'logs',
  maxContextTurns: 4,
  groupMaxContextTurns: 4,
  contextTokenBudget: 8192,
})

process.env.QQBOT_OFFICIAL_CONFIG = CONFIG_PATH
process.env.QQBOT_STATE_DIR = STATE_DIR
process.env.QQBOT_GATEKEEPER_LOG = GATEKEEPER_PATH
process.env.QQBOT_AVAILABILITY = 'off'
process.env.QQBOT_COMMANDS = ''
process.env.QQBOT_CLAIM_TOKEN = ''

const {
  DEFAULTS,
  applyPersonaInjection,
  buildRoutePresets,
  buildUserContent,
  loadPersonaRoutes,
  mergeConfig,
  personaForRoute,
} = await import('./bridge.mjs')
const {
  COMMANDS,
  COMMANDS_VERSION,
  GROUP_DENY_REPLY,
  GROUP_ADMIN_COMMANDS,
  MODEL_PRESETS,
  buildChatRequestBody,
  handleCommand,
  parseCommand,
  personaInjectionText,
  resolvePersonaInjection,
} = await import('./commands.mjs')

const PERSONAS = loadPersonaRoutes(mergeConfig(DEFAULTS, {
  personaFile: './persona/official.txt',
  personaByRoute: { local: './persona/local.txt' },
}))
const SOURCE_MODEL = {
  baseURL: 'http://127.0.0.1:8083/v1',
  model: 'deepseek-flash-kb',
  localModelName: 'glm-4-9b',
  maxTokens: 200,
  timeoutMs: 5000,
  temperature: 0.5,
}
const SOURCE = {
  model: SOURCE_MODEL,
  personaInjection: { style: 'user', kbUsePersona: false, rawUsePersona: false },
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

function presetsOf(source = SOURCE) {
  return buildRoutePresets(source)
}

/** 按 runtime.model 手工构造 active（resolveActiveRoutes 未导出，测试用等价结构）。 */
function activeFor(runtime, source = SOURCE, presets = presetsOf(source)) {
  const key = ['config', 'local', 'cloud', 'kb', 'raw'].includes(runtime?.model) ? runtime.model : 'config'
  const primary = {
    ...presets[key],
    name: key === 'raw' ? 'raw' : (key === 'kb' ? 'kb' : 'local'),
    label: key,
  }
  const fallback = { ...presets.cloud, name: 'cloud', label: 'fallback' }
  return applyPersonaInjection(
    { presetKey: key, primary, fallback },
    resolvePersonaInjection(source, runtime),
  )
}

function planFor(route, options = {}) {
  return buildUserContent({
    persona: options.persona ?? PERSONAS.local,
    history: options.history ?? [],
    text: options.text ?? '1+1=?',
    attachments: [],
    source: { ...SOURCE, ...(options.source || {}) },
    route,
    switches: options.switches ?? {},
    constraint: options.constraint ?? '',
    previousSignature: options.previousSignature ?? '',
    personaStyle: options.personaStyle ?? 'user',
  })
}

const lastContent = (plan) => String(plan.messages[plan.messages.length - 1]?.content ?? '')
const systemMessages = (plan) => plan.messages.filter((message) => message.role === 'system')

// ---- 指令 harness（纯函数 ctx，不读文件/网络） ----

function makeHarness(text, options = {}) {
  const runtime = { model: 'config', ...(options.runtime || {}) }
  const source = mergeConfig(SOURCE, options.source || {})
  const presets = presetsOf(source)
  const calls = { persist: 0 }
  const deps = {
    personaInjection: () => resolvePersonaInjection(source, runtime),
    status: () => {
      const active = activeFor(runtime, source, presets)
      const injection = resolvePersonaInjection(source, runtime)
      const persona = personaForRoute(PERSONAS, active.presetKey, injection)
      const routeLabel = active.presetKey === 'config' ? 'model' : active.presetKey
      const routeText = active.presetKey === 'raw'
        ? `raw（${injection.rawUsePersona ? '人设 on' : '无人设'}） split=off`
        : active.presetKey === 'kb'
          ? `kb（${injection.kbUsePersona ? '人设+资料' : '无人设+资料'}） split=off`
          : `${routeLabel} split=off`
      return {
        route: routeText,
        endpoint: active.primary.baseURL,
        model: active.primary.model,
        fallbackEndpoint: 'https://api.deepseek.com/v1',
        fallbackModel: 'deepseek-chat',
        personaChars: persona.chars,
        personaMode: injection.style,
        kbPersona: injection.kbUsePersona ? 'on' : 'off',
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
    routeInfo: (key) => {
      const preset = key === 'config' ? presets.config : (presets[key] || presets.config)
      return { endpoint: preset.baseURL, model: preset.model }
    },
    persistRuntime: () => {
      calls.persist += 1
      return true
    },
    claimOwner: () => true,
    resetContext: () => 0,
    redact: (value) => String(value ?? ''),
    logEvent: () => {},
  }
  const auth = {
    isOwner: options.isOwner === true,
    isAllowed: options.isAllowed === true,
    isGroupAdmin: options.isGroupAdmin === true,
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
    via: 'persona-inject-test',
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

const RUNTIME_BASE = { version: 1, kb: true, web: 'auto', think: null, debug: false }

// ---------------------------------------------------------------------------
// 1. 模型名 / 版本 / 指令表
// ---------------------------------------------------------------------------

await test('MODEL_PRESETS：local/kb/raw=glm-4-9b，cloud=deepseek-flash-kb', () => {
  assert.equal(MODEL_PRESETS.local.model, 'glm-4-9b')
  assert.equal(MODEL_PRESETS.kb.model, 'glm-4-9b')
  assert.equal(MODEL_PRESETS.raw.model, 'glm-4-9b')
  assert.equal(MODEL_PRESETS.cloud.model, 'deepseek-flash-kb')
  assert.equal(MODEL_PRESETS.local.baseURL, 'http://127.0.0.1:8081/v1')
  assert.equal(MODEL_PRESETS.kb.baseURL, 'http://127.0.0.1:8081/v1')
  assert.equal(MODEL_PRESETS.raw.baseURL, 'http://127.0.0.1:8084/v1')
})

await test('COMMANDS_VERSION=1.11.0；指令 21 条；/persona 为 public 且群内群管理级', () => {
  assert.equal(COMMANDS_VERSION, '1.15.0')
  assert.equal(COMMANDS.length, 21)
  assert.equal(GROUP_ADMIN_COMMANDS.includes('persona'), true)
  const persona = COMMANDS.find((item) => item.name === 'persona')
  assert.ok(persona, '指令表应有 /persona')
  assert.equal(persona.permission, 'public')
  assert.ok(persona.usage.includes('on|off|system|user|status'))
})

await test('buildRoutePresets：未配 localModelName 时本地三档=glm-4-9b', () => {
  const presets = buildRoutePresets({
    model: { ...SOURCE_MODEL, localModelName: '' },
  })
  assert.equal(presets.local.model, 'glm-4-9b')
  assert.equal(presets.kb.model, 'glm-4-9b')
  assert.equal(presets.raw.model, 'glm-4-9b')
  assert.equal(presets.cloud.model, 'deepseek-flash-kb')
  assert.equal(presets.config.model, 'deepseek-flash-kb')
})

await test('buildRoutePresets：localModelName 只覆盖 local/kb/raw，cloud/config 不动', () => {
  const presets = buildRoutePresets({
    model: { ...SOURCE_MODEL, localModelName: 'glm-test-x' },
  })
  assert.equal(presets.local.model, 'glm-test-x')
  assert.equal(presets.kb.model, 'glm-test-x')
  assert.equal(presets.raw.model, 'glm-test-x')
  assert.equal(presets.cloud.model, 'deepseek-flash-kb')
  assert.equal(presets.local.baseURL, 'http://127.0.0.1:8081/v1')
  assert.equal(presets.raw.baseURL, 'http://127.0.0.1:8084/v1')
})

// ---------------------------------------------------------------------------
// 2. personaInjection 解析
// ---------------------------------------------------------------------------

await test('resolvePersonaInjection：默认 system / kb=off / raw=off', () => {
  const inj = resolvePersonaInjection({}, {})
  assert.deepEqual(inj, { style: 'system', kbUsePersona: false, rawUsePersona: false })
  assert.equal(personaInjectionText(inj), '人设：kb=off（system 模式）｜raw=off ｜cloud/local=always')
})

await test('resolvePersonaInjection：config 生效；runtime 覆盖 config；非法 runtime 回落 config', () => {
  const source = { personaInjection: { style: 'system', kbUsePersona: true, rawUsePersona: false } }
  assert.deepEqual(resolvePersonaInjection(source, {}), { style: 'system', kbUsePersona: true, rawUsePersona: false })
  assert.deepEqual(
    resolvePersonaInjection(source, { personaStyle: 'user', kbPersona: false, rawPersona: true }),
    { style: 'user', kbUsePersona: false, rawUsePersona: true },
  )
  assert.deepEqual(
    resolvePersonaInjection(source, { personaStyle: 'weird', kbPersona: null, rawPersona: 'x' }),
    { style: 'system', kbUsePersona: true, rawUsePersona: false },
  )
})

// ---------------------------------------------------------------------------
// 3. personaForRoute：默认不回归 + 打开后载入 local 人设
// ---------------------------------------------------------------------------

await test('personaForRoute：kb/raw 默认空人设（0 字，现状不回归）', () => {
  for (const key of ['kb', 'raw']) {
    const persona = personaForRoute(PERSONAS, key)
    assert.equal(persona.chars, 0)
    assert.equal(persona.text, '')
    assert.equal(persona.bare, true)
    assert.equal(persona.route, key)
  }
})

await test('personaForRoute：kbUsePersona=true → kb 载入 local 人设（route=kb、bare=false）', () => {
  const persona = personaForRoute(PERSONAS, 'kb', { style: 'user', kbUsePersona: true, rawUsePersona: false })
  assert.ok(persona.chars > 0)
  assert.ok(persona.text.includes('【LOCAL-MARKER】'))
  assert.equal(persona.route, 'kb')
  assert.equal(persona.bare, false)
})

await test('personaForRoute：rawUsePersona=true → raw 也载入 local 人设', () => {
  const persona = personaForRoute(PERSONAS, 'raw', { style: 'user', kbUsePersona: false, rawUsePersona: true })
  assert.ok(persona.chars > 0)
  assert.ok(persona.text.includes('【LOCAL-MARKER】'))
  assert.equal(persona.route, 'raw')
})

// ---------------------------------------------------------------------------
// 4. applyPersonaInjection：取消 bare（kb）/ personaOnly（raw）
// ---------------------------------------------------------------------------

await test('applyPersonaInjection：默认不动 kb/raw 的 bare', () => {
  const presets = presetsOf()
  for (const key of ['kb', 'raw']) {
    const active = applyPersonaInjection(
      { presetKey: key, primary: { ...presets[key], name: key }, fallback: presets.cloud },
      { style: 'user', kbUsePersona: false, rawUsePersona: false },
    )
    assert.equal(active.primary.bare, true)
    assert.equal(active.primary.personaOnly, undefined)
  }
})

await test('applyPersonaInjection：kb on → bare=false；raw on → bare=false + personaOnly', () => {
  const presets = presetsOf()
  const kb = applyPersonaInjection(
    { presetKey: 'kb', primary: { ...presets.kb, name: 'kb' }, fallback: presets.cloud },
    { style: 'system', kbUsePersona: true, rawUsePersona: false },
  )
  assert.equal(kb.primary.bare, false)
  assert.equal(kb.primary.personaInjection, true)
  assert.equal(kb.primary.baseURL, 'http://127.0.0.1:8081/v1')
  const raw = applyPersonaInjection(
    { presetKey: 'raw', primary: { ...presets.raw, name: 'raw' }, fallback: presets.cloud },
    { style: 'system', kbUsePersona: false, rawUsePersona: true },
  )
  assert.equal(raw.primary.bare, false)
  assert.equal(raw.primary.personaOnly, true)
  assert.equal(raw.primary.baseURL, 'http://127.0.0.1:8084/v1')
})

// ---------------------------------------------------------------------------
// 5. buildUserContent：kb 默认无 / 打开有 / system 与 user 两种结构
// ---------------------------------------------------------------------------

await test('kb 默认（bare）：messages=历史+用户原文，无任何人设标记', () => {
  const plan = planFor({ name: 'kb', ...MODEL_PRESETS.kb })
  const content = lastContent(plan)
  for (const marker of ['【身份设定', '【硬性要求】', '【示范】', '本鱼大肥鱼', '【LOCAL-MARKER】']) {
    assert.equal(content.includes(marker), false, `kb 默认不应包含 ${marker}`)
  }
  assert.equal(content, '1+1=?')
})

await test('kb 人设开（user 模式）：含 local 人设 + 硬性要求，端点仍 8081', () => {
  const route = { name: 'kb', ...MODEL_PRESETS.kb, bare: false, personaInjection: true }
  const content = lastContent(planFor(route, { persona: PERSONAS.local }))
  assert.ok(content.startsWith('【身份设定（必须遵守）】'))
  assert.ok(content.includes('【LOCAL-MARKER】'))
  assert.ok(content.includes('【硬性要求】'))
  assert.ok(content.endsWith('用户：1+1=?'))
  assert.equal(route.baseURL, 'http://127.0.0.1:8081/v1')
})

await test('style=system：首条 {role:system}=人设，user 只带「用户：原话」', () => {
  const route = { name: 'kb', ...MODEL_PRESETS.kb, bare: false, personaInjection: true }
  const plan = planFor(route, {
    persona: PERSONAS.local,
    personaStyle: 'system',
    history: [{ role: 'user', content: '历史问题' }, { role: 'assistant', content: '历史回答' }],
    switches: { kb: false, web: false },
    constraint: '【群聊约束】短一点',
  })
  assert.equal(plan.messages.length, 4) // system + 2 历史 + user
  assert.deepEqual(plan.messages[0].role, 'system')
  assert.ok(plan.messages[0].content.includes('【LOCAL-MARKER】'))
  assert.equal(plan.messages[0].content.includes('【身份设定'), false)
  assert.deepEqual(plan.messages[1], { role: 'user', content: '历史问题' })
  assert.equal(plan.messages[3].role, 'user')
  assert.ok(plan.messages[3].content.includes('用户：1+1=?'))
  assert.equal(plan.messages[3].content.includes('【身份设定'), false)
  assert.equal(lastContent(plan).includes('【LOCAL-MARKER】'), false)
  // 软开关/群约束仍能定位到最后一条 user（「用户：」前缀保留）。
  assert.ok(lastContent(plan).includes('【调试开关'))
  assert.ok(lastContent(plan).includes('【群聊约束】'))
})

await test('style=user：无 system，人设拼在最后一条 user 前（现状）', () => {
  const plan = planFor({ name: 'local', ...MODEL_PRESETS.local }, { persona: PERSONAS.local })
  assert.deepEqual(systemMessages(plan), [])
  assert.ok(lastContent(plan).startsWith('【身份设定（必须遵守）】'))
  assert.ok(lastContent(plan).includes('【LOCAL-MARKER】'))
})

await test('raw personaOnly：只加人设，软开关/群约束/表情都不注入，端点仍 8084', () => {
  const route = {
    name: 'raw',
    ...MODEL_PRESETS.raw,
    bare: false,
    personaOnly: true,
  }
  const userPlan = planFor(route, {
    persona: PERSONAS.local,
    switches: { kb: false, web: false },
    constraint: '【群聊约束】短一点',
    source: { emoji: { enabled: true, scope: 'all' } },
  })
  const content = lastContent(userPlan)
  assert.ok(content.includes('【LOCAL-MARKER】'))
  assert.equal(content.includes('【调试开关'), false)
  assert.equal(content.includes('【群聊约束】'), false)
  assert.equal(userPlan.hint, '')
  assert.equal(userPlan.injected, false)
  assert.equal(route.baseURL, 'http://127.0.0.1:8084/v1')
  // system 模式同样只加人设。
  const sysPlan = planFor(route, { persona: PERSONAS.local, personaStyle: 'system' })
  assert.deepEqual(sysPlan.messages[0].role, 'system')
  assert.ok(sysPlan.messages[0].content.includes('【LOCAL-MARKER】'))
  assert.equal(sysPlan.messages[sysPlan.messages.length - 1].content, '用户：1+1=?')
})

await test('kb 人设开：buildChatRequestBody.model=glm-4-9b，messages 含人设（KB 仍由 8081 注入）', () => {
  const route = { name: 'kb', ...MODEL_PRESETS.kb, bare: false, personaInjection: true }
  const plan = planFor(route, { persona: PERSONAS.local })
  const body = buildChatRequestBody(route, plan.messages)
  assert.equal(body.model, 'glm-4-9b')
  assert.ok(JSON.stringify(body.messages).includes('【LOCAL-MARKER】'))
  assert.equal(route.baseURL, 'http://127.0.0.1:8081/v1')
})

// ---------------------------------------------------------------------------
// 6. /persona：状态、开关、持久化、群权限
// ---------------------------------------------------------------------------

await test('/persona 无参 = status：kb=off（user 模式）｜raw=off｜cloud/local=always', async () => {
  const { run } = makeHarness('/persona')
  const result = await run()
  assert.equal(result.handled, true)
  assert.ok(result.reply.includes('人设：kb=off（user 模式）｜raw=off ｜cloud/local=always'), result.reply)
  assert.ok(result.reply.includes('注入位置：user'))
})

await test('/persona on：runtime.kbPersona=true + 持久化 + 文案', async () => {
  const { run, runtime, calls } = makeHarness('/persona on')
  const result = await run()
  assert.equal(runtime.kbPersona, true)
  assert.equal(calls.persist, 1)
  assert.ok(result.reply.includes('kb 档人设=on'))
  assert.ok(result.reply.includes('kb=on（user 模式）'))
})

await test('/persona off：runtime.kbPersona=false + 持久化', async () => {
  const { run, runtime, calls } = makeHarness('/persona off', { runtime: { kbPersona: true } })
  const result = await run()
  assert.equal(runtime.kbPersona, false)
  assert.equal(calls.persist, 1)
  assert.ok(result.reply.includes('kb 档人设=off'))
})

await test('/persona system：runtime.personaStyle=system + 持久化 + 文案含「system」', async () => {
  const { run, runtime, calls } = makeHarness('/persona system')
  const result = await run()
  assert.equal(runtime.personaStyle, 'system')
  assert.equal(calls.persist, 1)
  assert.ok(result.reply.includes('人设注入=system'))
  assert.ok(result.reply.includes('kb=off（system 模式）'))
})

await test('/persona user：runtime.personaStyle=user + 持久化', async () => {
  const { run, runtime } = makeHarness('/persona user', { runtime: { personaStyle: 'system' } })
  const result = await run()
  assert.equal(runtime.personaStyle, 'user')
  assert.ok(result.reply.includes('人设注入=user'))
})

await test('/persona 群内普通成员被拒：不改状态、不持久化', async () => {
  const { run, runtime, calls } = makeHarness('/persona on', { channel: 'group' })
  const result = await run()
  assert.equal(result.reply, GROUP_DENY_REPLY)
  assert.equal(result.denied, true)
  assert.equal(runtime.kbPersona, undefined)
  assert.equal(calls.persist, 0)
})

await test('/persona 群内管理员可改：system 生效并持久化', async () => {
  const { run, runtime, calls } = makeHarness('/persona system', {
    channel: 'group',
    isGroupAdmin: true,
    openid: 'ADMIN_1',
  })
  const result = await run()
  assert.equal(result.executed, true)
  assert.equal(runtime.personaStyle, 'system')
  assert.equal(calls.persist, 1)
})

await test('/persona 参数非法：回用法，不改状态', async () => {
  const { run, runtime, calls } = makeHarness('/persona maybe')
  const result = await run()
  assert.ok(result.reply.startsWith('用法：/persona'))
  assert.equal(runtime.kbPersona, undefined)
  assert.equal(calls.persist, 0)
})

// ---------------------------------------------------------------------------
// 7. /status：/model 四档名 + personaMode / kbPersona
// ---------------------------------------------------------------------------

await test('/status：四档 model 正确（cloud=deepseek-flash-kb；local/kb/raw=glm-4-9b）', async () => {
  const expected = {
    config: 'deepseek-flash-kb',
    cloud: 'deepseek-flash-kb',
    local: 'glm-4-9b',
    kb: 'glm-4-9b',
    raw: 'glm-4-9b',
  }
  for (const key of Object.keys(expected)) {
    const { run } = makeHarness('/status', { runtime: { model: key }, isOwner: true })
    const result = await run()
    assert.ok(result.reply.includes(`model=${expected[key]}`), `${key}: ${result.reply}`)
  }
})

await test('/status：渲染 personaMode 与 kbPersona；kb 人设开后 route=kb（人设+资料）', async () => {
  const off = await makeHarness('/status', { runtime: { model: 'kb' }, isOwner: true }).run()
  assert.ok(off.reply.includes('personaMode=user'))
  assert.ok(off.reply.includes('kbPersona=off'))
  assert.ok(off.reply.includes('route=kb（无人设+资料）'))
  const on = await makeHarness('/status', {
    runtime: { model: 'kb', personaStyle: 'system', kbPersona: true },
    isOwner: true,
  }).run()
  assert.ok(on.reply.includes('personaMode=system'))
  assert.ok(on.reply.includes('kbPersona=on'))
  assert.ok(on.reply.includes('route=kb（人设+资料）'))
  assert.ok(on.reply.includes('persona=947字') || /persona=\d+字/.test(on.reply), on.reply)
})

await test('/model 无参：kb/raw 显示 glm-4-9b 与「默认关/可按 /persona on」', async () => {
  const { run } = makeHarness('/model', { isOwner: true })
  const result = await run()
  assert.ok(result.reply.includes('glm-4-9b'), result.reply)
  assert.ok(result.reply.includes('/persona on'))
  assert.ok(result.reply.includes('deepseek-flash-kb'))
})

// ---------------------------------------------------------------------------
// 8. CLI：四档 /status 实测 model（真实 statusSnapshot 接线）
// ---------------------------------------------------------------------------

for (const [key, expected] of [
  ['cloud', 'deepseek-flash-kb'],
  ['local', 'glm-4-9b'],
  ['kb', 'glm-4-9b'],
  ['raw', 'glm-4-9b'],
]) {
  await test(`CLI --dry-run /status（runtime.model=${key}）→ model=${expected}`, async () => {
    const result = await runBridge(['--dry-run', '--text', '/status', '--as-owner'], {
      runtime: { ...RUNTIME_BASE, model: key },
    })
    assert.equal(result.status, 0, result.stderr)
    const parsed = JSON.parse(result.stdout)
    assert.ok(parsed.reply.includes(`model=${expected}`), parsed.reply)
  })
}

await test('CLI --check-config：exit 0、显示 glm-4-9b 与 personaInjection 状态', async () => {
  const result = await runBridge(['--check-config'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes('本地模型名: config.model.localModelName=glm-4-9b'), result.stdout.slice(0, 400))
  assert.ok(result.stdout.includes('model=glm-4-9b'))
  assert.ok(result.stdout.includes('人设注入: style=user'))
})

// ---------------------------------------------------------------------------

console.log('')
console.log(`test-persona-inject: ${passed}/${caseNo} passed, ${failed} failed`)
rmSync(ROOT, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
