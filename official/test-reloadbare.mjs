#!/usr/bin/env node
// QQ 官方机器人「/reload 不改变无人设档」自测（纯函数 + 临时目录 fixture + 本地 mock + 子进程 E2E）。
// 运行：node official\test-reloadbare.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖（≥8 条）：
//   - buildRoutePresets：kb/raw bare=true、local/cloud bare=false（reload 用的同一构造器）；
//   - personaForRoute：kb/raw 恒为空人设（0 字），local/cloud 仍是真人设；
//   - E2E（QQBOT_SELFTEST_EVENTS 子进程 + 本地 mock，不连腾讯、不打线上 8081/8083/8084）：
//       kb  /model kb → /reload → 下一条消息：reload 前后请求体都只有「历史 + 用户原文」；
//       raw 同上；local / cloud 对照：reload 后仍注入人设（防过度修复）；
//   - /reload 后 runtime.model 不变（kb/raw/local/cloud 各一，从 state\runtime.json 与请求路径双证）；
//   - /status 在 reload 后仍显示 route=kb（无人设+资料）/persona=0字、route=raw（无人设）/persona=0字；
//   - reload_done 日志带 route / routeBare / personaCharsAfterReload（0 = 无人设）；
//   - CLI --dry-run 跟随当前档位：kb/raw 打印 bare messages，local 仍拼人设（固定 local+base 会误判）。
//
// 原则：不连接腾讯、不发真实消息、不重启任何线上进程、不读写线上 config/state（全部指向临时目录）。

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-reloadbare-'))
const CONFIG_DIR = join(ROOT, 'official')
const CONFIG_PATH = join(CONFIG_DIR, 'config.json')
const STATE_DIR = join(ROOT, 'state')
const GATEKEEPER_PATH = join(ROOT, 'gatekeeper.log')
const EVENTS_PATH = join(ROOT, 'events.json')
const LOG_DIR = join(CONFIG_DIR, 'logs')
const RUNTIME_PATH = join(STATE_DIR, 'runtime.json')
const OWNER_PATH = join(STATE_DIR, 'owner.json')
const OFFICIAL_PATH = join(CONFIG_DIR, 'persona', 'official.txt')
const LOCAL_PATH = join(CONFIG_DIR, 'persona', 'local.txt')

const TEST_OPENID = 'USER_1'
const TEST_TOKEN = 'TEST_ACCESS_TOKEN_NOT_REAL'

const PERSONA_HEADER = '（本设定由程序拼接到用户消息前，作为身份约束使用）'
const OFFICIAL_TEXT = [
  PERSONA_HEADER,
  '',
  '官方人设：大肥鱼。仅私聊，不站队，一律简体，不复述用户的话。【OFFICIAL-MARKER】',
].join('\n')
const LOCAL_TEXT = [
  PERSONA_HEADER,
  '',
  '本地人设：大肥鱼。仅私聊，不站队，一律简体，不复述用户的话。【LOCAL-MARKER】',
].join('\n')

// 无人设断言用的标记：任一出现都说明提示词注入漏进了 kb/raw 请求体。
const BARE_MARKERS = ['【身份设定', '【硬性要求】', '【示范】', '【调试开关', '本鱼', '老大', '【OFFICIAL-MARKER】', '【LOCAL-MARKER】', '用户：']

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function writeText(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
}

mkdirSync(CONFIG_DIR, { recursive: true })
mkdirSync(STATE_DIR, { recursive: true })
writeText(OFFICIAL_PATH, OFFICIAL_TEXT)
writeText(LOCAL_PATH, LOCAL_TEXT)

function baseConfig() {
  return {
    mode: 'official-c2c',
    appId: 'TEST_APP_ID',
    appSecret: 'TEST_APP_SECRET',
    intents: ['C2C_MESSAGE_CREATE'],
    allowGroups: false,
    allowedOpenIds: [],
    allowedGroupIds: [],
    groupMaxContextTurns: 4,
    groupRateLimitMsPerMember: 3000,
    groupRateLimitMsPerGroup: 2000,
    emoji: { enabled: false, scope: 'off' },
    vision: { enabled: false, scope: 'off' },
    quota: { enabled: false },
    tts: { enabled: false },
    model: {
      baseURL: 'http://127.0.0.1:1/v1',
      model: 'mock-model',
      apiKey: 'sk-test',
      maxTokens: 100,
      timeoutMs: 5000,
      temperature: 0.5,
    },
    fallbackModel: {
      baseURL: 'http://127.0.0.1:1/v1',
      model: 'mock-cloud',
      apiKey: 'sk-test',
      maxTokens: 100,
      timeoutMs: 5000,
    },
    personaFile: './persona/official.txt',
    personaByRoute: { local: './persona/local.txt' },
    personaInjection: { style: 'user' },
    // 这两个注入与「人设」无关；本用例只验证人设/提示词路由，关掉以便断言请求体恰好是用户原文。
    kb: { cloudNoCompress: true, injectMode: 'auto' },
    infinity: { modelDecide: { enabled: false } },
    sandbox: false,
    logDir: 'logs',
    rateLimitMsPerUser: 0,
    maxContextTurns: 4,
  }
}

writeJson(CONFIG_PATH, baseConfig())

// CONFIG_DIR / STATE_DIR 在 bridge.mjs 模块加载时固化，所以必须在 import 前设置。
process.env.QQBOT_OFFICIAL_CONFIG = CONFIG_PATH
process.env.QQBOT_STATE_DIR = STATE_DIR
process.env.QQBOT_GATEKEEPER_LOG = GATEKEEPER_PATH
process.env.QQBOT_AVAILABILITY = 'off'
process.env.QQBOT_COMMANDS = ''
process.env.QQBOT_CLAIM_TOKEN = ''
delete process.env.QQBOT_SELFTEST_EVENTS
delete process.env.QQBOT_SELFTEST_ROUTE_BASE

const {
  DEFAULTS,
  buildRoutePresets,
  buildUserContent,
  loadPersonaRoutes,
  mergeConfig,
  personaForRoute,
} = await import('./bridge.mjs')
const { MODEL_PRESETS } = await import('./commands.mjs')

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
    for (const line of message.split('\n').slice(0, 12)) console.log(`     ${line}`)
  }
}

// ---------------------------------------------------------------------------
// mock 模型 / QQ API（E2E 子进程用；只监听 127.0.0.1）
// ---------------------------------------------------------------------------

const mock = {
  server: null,
  port: 0,
  modelRequests: [],
  apiRequests: [],
  reply: '收到。',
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
          usage: { total_tokens: 20, prompt_tokens: 10, completion_tokens: 10 },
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
  mock.reply = '收到。'
}

function c2cEvent(text, msgId) {
  return {
    event: 'C2C_MESSAGE_CREATE',
    data: {
      id: msgId,
      content: text,
      timestamp: '2026-10-22T20:00:00+08:00',
      author: { user_openid: TEST_OPENID },
    },
  }
}

function readLogRecords() {
  if (!existsSync(LOG_DIR)) return []
  const records = []
  for (const name of readdirSync(LOG_DIR).filter((item) => item.endsWith('.log'))) {
    const text = readFileSync(join(LOG_DIR, name), 'utf8')
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        records.push(JSON.parse(line))
      } catch {
        // 忽略损坏行
      }
    }
  }
  return records
}

function lastUserContent(request) {
  const messages = request?.body?.messages || []
  return String(messages[messages.length - 1]?.content || '')
}

function lastReplyText() {
  const sent = mock.apiRequests.filter((item) => String(item.path).startsWith('/v2/users/'))
  const body = sent[sent.length - 1]?.body
  return String(body?.content ?? '')
}

/**
 * 子进程 E2E：runtime.model=model，事件序列 = 普通消息 → /reload → 普通消息 → /status。
 * 四个档位的四个固定端点都被 QQBOT_SELFTEST_ROUTE_BASE 指向 mock（见 bridge v0.3.1）。
 */
function runReloadScenario({ model, config = baseConfig() }) {
  writeJson(CONFIG_PATH, config)
  rmSync(STATE_DIR, { recursive: true, force: true })
  mkdirSync(STATE_DIR, { recursive: true })
  // v0.3.3：默认 memory.dir 相对 config 目录（official/state），每个场景也要清，避免持久化历史串场。
  rmSync(join(CONFIG_DIR, 'state'), { recursive: true, force: true })
  rmSync(LOG_DIR, { recursive: true, force: true })
  writeJson(RUNTIME_PATH, { version: 1, model, kb: true, web: 'auto', think: null, infinity: null })
  writeJson(OWNER_PATH, {
    openid: TEST_OPENID,
    claimedAt: '2026-10-22T00:00:00.000Z',
    via: 'reloadbare-test',
  })
  writeText(GATEKEEPER_PATH, '[窗口内 00:00-24:00]\n')
  writeJson(EVENTS_PATH, [
    c2cEvent('你好', 'MSG_1'),
    c2cEvent('/reload', 'MSG_2'),
    c2cEvent('再问一次', 'MSG_3'),
    c2cEvent('/status', 'MSG_4'),
  ])

  const childEnv = {
    ...process.env,
    QQBOT_OFFICIAL_CONFIG: CONFIG_PATH,
    QQBOT_STATE_DIR: STATE_DIR,
    QQBOT_GATEKEEPER_LOG: GATEKEEPER_PATH,
    QQBOT_COMMANDS: '',
    QQBOT_AVAILABILITY: 'off',
    QQBOT_CLAIM_TOKEN: '',
    QQBOT_API_BASE: `http://127.0.0.1:${mock.port}`,
    QQBOT_TEST_ACCESS_TOKEN: TEST_TOKEN,
    QQBOT_SELFTEST_EVENTS: EVENTS_PATH,
    QQBOT_SELFTEST_ROUTE_BASE: `http://127.0.0.1:${mock.port}`,
  }
  delete childEnv.DEEPSEEK_API_KEY
  delete childEnv.MIMO_API_KEY

  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE], { cwd: HERE, windowsHide: true, env: childEnv })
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

function runBridgeCli(args, { runtime = null } = {}) {
  rmSync(STATE_DIR, { recursive: true, force: true })
  mkdirSync(STATE_DIR, { recursive: true })
  rmSync(join(CONFIG_DIR, 'state'), { recursive: true, force: true })
  rmSync(LOG_DIR, { recursive: true, force: true })
  if (runtime) writeJson(RUNTIME_PATH, runtime)
  writeText(GATEKEEPER_PATH, '[窗口内 00:00-24:00]\n')
  const childEnv = {
    ...process.env,
    QQBOT_OFFICIAL_CONFIG: CONFIG_PATH,
    QQBOT_STATE_DIR: STATE_DIR,
    QQBOT_GATEKEEPER_LOG: GATEKEEPER_PATH,
    QQBOT_COMMANDS: '',
    QQBOT_AVAILABILITY: 'off',
    QQBOT_CLAIM_TOKEN: '',
  }
  delete childEnv.QQBOT_SELFTEST_EVENTS
  delete childEnv.QQBOT_SELFTEST_ROUTE_BASE
  delete childEnv.DEEPSEEK_API_KEY
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE, ...args], { cwd: HERE, windowsHide: true, env: childEnv })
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

// mock 必须先起来（E2E 子进程会连它；纯函数/CLI 用例不受影响）。
await startMockServer()

const SOURCE = mergeConfig(DEFAULTS, {
  personaFile: './persona/official.txt',
  personaByRoute: { local: './persona/local.txt' },
  emoji: { enabled: false, scope: 'off' },
})
const PERSONAS = loadPersonaRoutes(SOURCE)

// ---------------------------------------------------------------------------
// 1. 构造器与 personaForRoute（reload 用的就是这两条纯函数）
// ---------------------------------------------------------------------------

await test('buildRoutePresets：kb/raw bare=true，local/cloud bare=false（reload 重建不改语义）', () => {
  const presets = buildRoutePresets({
    model: { maxTokens: 200, timeoutMs: 5000, temperature: 0.5 },
  })
  assert.equal(presets.kb.bare, true)
  assert.equal(presets.raw.bare, true)
  assert.equal(presets.local.bare, false)
  assert.equal(presets.cloud.bare, false)
  assert.equal(presets.kb.baseURL, MODEL_PRESETS.kb.baseURL)
  assert.equal(presets.raw.baseURL, MODEL_PRESETS.raw.baseURL)
})

await test('personaForRoute：kb/raw 恒为 0 字空人设，local 仍是本地人设（reload 前后都一样）', () => {
  for (const key of ['kb', 'raw']) {
    const persona = personaForRoute(PERSONAS, key)
    assert.equal(persona.chars, 0, `${key} 人设必须为 0 字`)
    assert.equal(persona.text, '')
    assert.equal(persona.bare, true)
  }
  assert.ok(personaForRoute(PERSONAS, 'local').chars > 0)
  assert.ok(personaForRoute(PERSONAS, 'local').text.includes('【LOCAL-MARKER】'))
})

await test('buildUserContent：同一条消息，kb/raw 出 bare messages，local 出人设前言', () => {
  const presets = buildRoutePresets({ model: {} })
  const kb = buildUserContent({
    persona: personaForRoute(PERSONAS, 'kb'),
    history: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }],
    text: '再问一次',
    source: SOURCE,
    route: { ...presets.kb, name: 'kb', label: 'kb' },
  })
  assert.deepEqual(kb.messages, [
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' },
    { role: 'user', content: '再问一次' },
  ])
  const local = buildUserContent({
    persona: personaForRoute(PERSONAS, 'local'),
    history: [],
    text: '再问一次',
    source: SOURCE,
    route: { ...presets.local, name: 'local', label: 'local' },
  })
  assert.match(lastUserContentSafe(local), /【身份设定（必须遵守）】/)
  assert.match(lastUserContentSafe(local), /【LOCAL-MARKER】/)
})

function lastUserContentSafe(plan) {
  return String(plan.messages[plan.messages.length - 1]?.content || '')
}

// ---------------------------------------------------------------------------
// 2. E2E：/reload 前后的真实请求体（kb / raw / local / cloud）
// ---------------------------------------------------------------------------

await test('E2E kb：/reload 前后请求体都只有「历史+原文」，无任何人设标记', async () => {
  resetMock()
  const run = await runReloadScenario({ model: 'kb' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(mock.modelRequests.length, 2, `应只有 2 次模型请求，实际 ${mock.modelRequests.length}`)
  for (const request of mock.modelRequests) {
    assert.ok(request.path.startsWith('/kb/'), `路由必须仍是 kb：${request.path}`)
    const json = JSON.stringify(request.body)
    for (const marker of BARE_MARKERS) {
      assert.equal(json.includes(marker), false, `reload 后 kb 请求体不应包含「${marker}」`)
    }
    assert.equal(request.body.model, MODEL_PRESETS.kb.model)
  }
  const first = mock.modelRequests[0].body.messages
  const second = mock.modelRequests[1].body.messages
  assert.deepEqual(first, [{ role: 'user', content: '你好' }])
  assert.deepEqual(second, [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '收到。' },
    { role: 'user', content: '再问一次' },
  ])
})

await test('E2E kb：/reload 后 runtime.model 仍是 kb（state 文件 + /status 双证）', async () => {
  resetMock()
  const run = await runReloadScenario({ model: 'kb' })
  assert.equal(run.status, 0, run.stderr)
  const saved = JSON.parse(readFileSync(RUNTIME_PATH, 'utf8'))
  assert.equal(saved.model, 'kb', '/reload 后 runtime.json 的 model 必须仍是 kb')
  const status = lastReplyText()
  assert.match(status, /route=kb（无人设\+资料）/)
  assert.match(status, /persona=0字/)
  assert.match(status, /endpoint=http:\/\/127\.0\.0\.1:\d+\/kb\/v1/)
})

await test('E2E kb：reload_done 日志带 route=kb / routeBare=true / personaCharsAfterReload=0', async () => {
  resetMock()
  const run = await runReloadScenario({ model: 'kb' })
  assert.equal(run.status, 0, run.stderr)
  const reload = readLogRecords().find((item) => item.event === 'reload_done')
  assert.ok(reload, '缺少 reload_done 日志')
  assert.equal(reload.route, 'kb')
  assert.equal(reload.routeBare, true)
  assert.equal(reload.personaCharsAfterReload, 0)
  assert.equal(reload.modelBefore, 'kb')
})

await test('E2E raw：/reload 前后请求体都无提示词注入，/status 显示 route=raw（无人设）', async () => {
  resetMock()
  const run = await runReloadScenario({ model: 'raw' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(mock.modelRequests.length, 2, `应只有 2 次模型请求，实际 ${mock.modelRequests.length}`)
  for (const request of mock.modelRequests) {
    assert.ok(request.path.startsWith('/raw/'), `路由必须仍是 raw：${request.path}`)
    const json = JSON.stringify(request.body)
    for (const marker of BARE_MARKERS) {
      assert.equal(json.includes(marker), false, `reload 后 raw 请求体不应包含「${marker}」`)
    }
  }
  assert.deepEqual(mock.modelRequests[0].body.messages, [{ role: 'user', content: '你好' }])
  const saved = JSON.parse(readFileSync(RUNTIME_PATH, 'utf8'))
  assert.equal(saved.model, 'raw')
  const status = lastReplyText()
  assert.match(status, /route=raw（无人设）/)
  assert.match(status, /persona=0字/)
})

await test('E2E local（对照，不能过度修复）：/reload 后仍注入本地人设与硬性要求', async () => {
  resetMock()
  const run = await runReloadScenario({ model: 'local' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(mock.modelRequests.length, 2)
  for (const request of mock.modelRequests) {
    assert.ok(request.path.startsWith('/local/'), `路由必须仍是 local：${request.path}`)
    const content = lastUserContent(request)
    assert.match(content, /【身份设定（必须遵守）】/)
    assert.match(content, /【LOCAL-MARKER】/)
    assert.match(content, /【硬性要求】/)
  }
  const saved = JSON.parse(readFileSync(RUNTIME_PATH, 'utf8'))
  assert.equal(saved.model, 'local')
  assert.match(lastReplyText(), /route=local/)
  assert.doesNotMatch(lastReplyText(), /persona=0字/)
})

await test('E2E cloud（对照）：/reload 后仍注入 cloud 人设（official.txt）', async () => {
  resetMock()
  const run = await runReloadScenario({ model: 'cloud' })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(mock.modelRequests.length, 2)
  for (const request of mock.modelRequests) {
    assert.ok(request.path.startsWith('/cloud/'), `路由必须仍是 cloud：${request.path}`)
    const content = lastUserContent(request)
    assert.match(content, /【身份设定（必须遵守）】/)
    assert.match(content, /【OFFICIAL-MARKER】/)
  }
  const saved = JSON.parse(readFileSync(RUNTIME_PATH, 'utf8'))
  assert.equal(saved.model, 'cloud')
  assert.match(lastReplyText(), /route=cloud/)
})

// ---------------------------------------------------------------------------
// 3. CLI --dry-run 跟随当前档位（固定 local+base 人设 → 复验 kb 会误判）
// ---------------------------------------------------------------------------

await test('CLI --dry-run（runtime.model=kb）：打印 bare messages，不拼人设', async () => {
  const run = await runBridgeCli(['--dry-run', '--text', '你好'], {
    runtime: { version: 1, model: 'kb', kb: true, web: 'auto' },
  })
  assert.equal(run.status, 0, run.stderr)
  const output = JSON.parse(run.stdout)
  assert.equal(output.route.key, 'kb')
  assert.equal(output.route.bare, true)
  assert.equal(output.persona.chars, 0)
  assert.equal(output.persona.file, '')
  assert.deepEqual(output.llm.messages[output.llm.messages.length - 1], { role: 'user', content: '你好' })
  const json = JSON.stringify(output.llm.messages)
  for (const marker of BARE_MARKERS) assert.equal(json.includes(marker), false, `dry-run(kb) 不应包含「${marker}」`)
})

await test('CLI --dry-run（runtime.model=raw）：打印 bare messages，端点 8084', async () => {
  const run = await runBridgeCli(['--dry-run', '--text', '你好'], {
    runtime: { version: 1, model: 'raw', kb: true, web: 'auto' },
  })
  assert.equal(run.status, 0, run.stderr)
  const output = JSON.parse(run.stdout)
  assert.equal(output.route.key, 'raw')
  assert.equal(output.route.bare, true)
  assert.equal(output.llm.url, 'http://127.0.0.1:8084/v1/chat/completions')
  const json = JSON.stringify(output.llm.messages)
  for (const marker of BARE_MARKERS) assert.equal(json.includes(marker), false, `dry-run(raw) 不应包含「${marker}」`)
})

await test('CLI --dry-run（runtime.model=local）：仍拼本地人设（对照）', async () => {
  const run = await runBridgeCli(['--dry-run', '--text', '你好'], {
    runtime: { version: 1, model: 'local', kb: true, web: 'auto' },
  })
  assert.equal(run.status, 0, run.stderr)
  const output = JSON.parse(run.stdout)
  assert.equal(output.route.key, 'local')
  assert.equal(output.route.bare, false)
  assert.ok(output.persona.chars > 0)
  const content = String(output.llm.messages[output.llm.messages.length - 1].content)
  assert.match(content, /【身份设定（必须遵守）】/)
  assert.match(content, /【LOCAL-MARKER】/)
})

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------

console.log('')
console.log(`结果: ${passed}/${caseNo} 通过，${failed} 失败（reload 不改变无人设档）`)
try {
  if (mock.server) await new Promise((resolve) => mock.server.close(resolve))
} catch {
  // ignore
}
rmSync(ROOT, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
