#!/usr/bin/env node
// QQ 官方机器人「双人设路由」自测（纯函数 + 临时目录 fixture + 本地 mock）。
// 运行：node official\test-persona-route.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖：
//   - route→文件映射、缺省回落、缺文件/超上限回落+warn、必需条款缺失拒绝；
//   - /model 切换后下一条消息注入内容变化（断言真实 buildUserContent 输出）；
//   - /reload 重载两个人设文件（子进程 + mock 模型，不联网）；
//   - --check-config 两行输出、--dry-run / --list-commands / --availability 兼容。
//
// 原则：不连接腾讯、不发真实消息、不重启任何线上进程、不读写线上 config/state。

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
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-persona-route-'))
const CONFIG_DIR = join(ROOT, 'official')
const CONFIG_PATH = join(CONFIG_DIR, 'config.json')
const STATE_DIR = join(ROOT, 'state')
const GATEKEEPER_PATH = join(ROOT, 'gatekeeper.log')
const EVENTS_PATH = join(ROOT, 'events.json')
const LOG_DIR = join(CONFIG_DIR, 'logs')
const OFFICIAL_PATH = join(CONFIG_DIR, 'persona', 'official.txt')
const LOCAL_PATH = join(CONFIG_DIR, 'persona', 'local.txt')

mkdirSync(CONFIG_DIR, { recursive: true })
mkdirSync(STATE_DIR, { recursive: true })
mkdirSync(join(CONFIG_DIR, 'persona'), { recursive: true })

// CONFIG_DIR / STATE_DIR 在 bridge.mjs 模块加载时固化，所以必须在 import 前设置。
process.env.QQBOT_OFFICIAL_CONFIG = CONFIG_PATH
process.env.QQBOT_STATE_DIR = STATE_DIR
process.env.QQBOT_GATEKEEPER_LOG = GATEKEEPER_PATH
process.env.QQBOT_AVAILABILITY = 'off'
process.env.QQBOT_COMMANDS = ''
process.env.QQBOT_CLAIM_TOKEN = ''

const {
  DEFAULTS,
  buildUserContent,
  loadPersonaRoutes,
  mergeConfig,
  personaForRoute,
  resolvePersonaSelection,
  validateConfig,
  validatePersonaRoutes,
} = await import('./bridge.mjs')
const { handleCommand, parseCommand } = await import('./commands.mjs')

const TEST_OPENID = 'USER_1'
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
    for (const line of message.split('\n').slice(0, 10)) console.log(`     ${line}`)
  }
}

// ---------------------------------------------------------------------------
// 临时 fixture / 配置
// ---------------------------------------------------------------------------

const REQUIRED = ['仅私聊', '不站队', '简体', '不复述']

function countNonSpace(text) {
  return [...String(text).trim().replace(/\s+/gu, '')].length
}

function personaText(marker, extra = '') {
  return [
    '（本设定由程序拼接到用户消息前，作为身份约束使用）',
    '',
    `${marker} 人设：大肥鱼，鲸鱼娘。仅私聊，不站队，一律简体，不复述用户的话。${extra}`,
  ].join('\n')
}

function writeText(rel, text) {
  const file = join(CONFIG_DIR, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
  return file
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function makeSource({
  official = personaText('[OFFICIAL]'),
  local = personaText('[LOCAL]'),
  localPath = './persona/local.txt',
  localDisabled = false,
  noPersonaByRoute = false,
  cloudPath = '',
  limit = 6000,
  extra = {},
} = {}) {
  writeText('persona/official.txt', official)
  if (local !== null) writeText('persona/local.txt', local)
  const personaByRoute = {}
  if (!localDisabled && localPath) personaByRoute.local = localPath
  if (cloudPath) personaByRoute.cloud = cloudPath
  const source = mergeConfig(DEFAULTS, {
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
    personaByRoute,
    personaLimitChars: limit,
    sandbox: false,
    logDir: 'logs',
    rateLimitMsPerUser: 0,
    maxContextTurns: 4,
    ...extra,
  })
  if (noPersonaByRoute) delete source.personaByRoute
  return source
}

function validateAll(source) {
  const personas = loadPersonaRoutes(source)
  const validation = validateConfig(source, personas.base)
  const routeValidation = validatePersonaRoutes(personas)
  return {
    personas,
    problems: [...validation.problems, ...routeValidation.problems],
    warnings: [...validation.warnings, ...routeValidation.warnings],
  }
}

function injectedContent(persona, source) {
  const plan = buildUserContent({
    persona,
    history: [],
    text: '你好',
    attachments: [],
    source,
    route: { name: 'config', baseURL: 'http://127.0.0.1:1/v1' },
    switches: { kb: false, web: false },
  })
  return String(plan.messages[plan.messages.length - 1].content)
}

// ---------------------------------------------------------------------------
// 指令 harness（纯本地，不联网）：只给 /model 用
// ---------------------------------------------------------------------------

function commandContext(text, runtime) {
  const deps = {
    now: () => Date.now(),
    uptimeSec: () => 1,
    status: () => ({
      route: 'model',
      endpoint: 'http://127.0.0.1:8083/v1',
      model: 'mock',
      fallbackEndpoint: 'http://127.0.0.1:8081/v1',
      fallbackModel: 'mock-local',
      personaChars: 1,
      ctxTurns: 4,
      uptimeSec: 1,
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
    }),
    resetContext: () => 0,
    persistRuntime: () => true,
    claimOwner: () => true,
    verifyClaim: () => false,
    claimEnabled: false,
    reload: async () => ({ ok: true, persona: 'mock', personaChars: 1, model: 'mock', endpoint: 'mock' }),
    bench: async () => ({ ok: false }),
    recentLogs: () => [],
    timeInfo: () => ({}),
    routeInfo: (key) => ({ endpoint: `http://mock/${key}`, model: `model-${key}` }),
    logEvent: () => {},
    redact: (value) => value,
    info: {
      version: 'test',
      commandsVersion: 'test',
      nodeVersion: process.version,
      pid: 1,
      startedAt: '2026-10-20T00:00:00+08:00',
    },
  }
  return {
    text,
    parsed: parseCommand(text),
    openid: TEST_OPENID,
    runtime,
    auth: {
      isOwner: false,
      isAllowed: false,
      claimEnabled: false,
      canBootstrapOwner: false,
      verifyClaim: () => false,
    },
    deps,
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
  reply: '本鱼在吃饭啦。',
  onModelRequest: null,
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
        const index = mock.modelRequests.length
        mock.modelRequests.push({ path: url.pathname, body })
        if (typeof mock.onModelRequest === 'function') mock.onModelRequest(body, index)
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
  mock.reply = '本鱼在吃饭啦。'
  mock.onModelRequest = null
}

function lastUserContent(request) {
  const messages = request?.body?.messages || []
  return String(messages[messages.length - 1]?.content || '')
}

// v0.3.9：人设可能在首条 system（默认 style=system）或最后一条 user（style=user）。
// 只断言「人设文件内容是否生效」的用例用整条请求全文，与注入位置解耦。
function requestFullContent(request) {
  const messages = request?.body?.messages || []
  return messages.map((message) => String(message?.content ?? '')).join('\n')
}

function c2cEvent(text, msgId) {
  return {
    event: 'C2C_MESSAGE_CREATE',
    data: {
      id: msgId,
      content: text,
      timestamp: '2026-10-20T23:00:00+08:00',
      author: { user_openid: TEST_OPENID },
    },
  }
}

function readLogs() {
  if (!existsSync(LOG_DIR)) return ''
  return readdirSync(LOG_DIR)
    .filter((name) => name.endsWith('.log'))
    .map((name) => readFileSync(join(LOG_DIR, name), 'utf8'))
    .join('\n')
}

function logRecords() {
  const records = []
  for (const line of readLogs().split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      records.push(JSON.parse(line))
    } catch {
      // 忽略损坏行
    }
  }
  return records
}

function runBridge(args, { config = null, events = null, owner = false, env = {} } = {}) {
  if (config) writeJson(CONFIG_PATH, config)
  rmSync(STATE_DIR, { recursive: true, force: true })
  mkdirSync(STATE_DIR, { recursive: true })
  rmSync(LOG_DIR, { recursive: true, force: true })
  if (owner) {
    writeJson(join(STATE_DIR, 'owner.json'), {
      openid: TEST_OPENID,
      claimedAt: '2026-10-20T00:00:00.000Z',
      via: 'persona-route-test',
    })
  }
  writeFileSync(GATEKEEPER_PATH, '[窗口内 00:00-24:00]\n', 'utf8')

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
    ...env,
  }
  delete childEnv.QQBOT_SELFTEST_EVENTS
  delete childEnv.QQBOT_VISION_BASE_URL
  delete childEnv.DEEPSEEK_API_KEY
  if (events) {
    writeJson(EVENTS_PATH, events)
    childEnv.QQBOT_SELFTEST_EVENTS = EVENTS_PATH
  }

  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE, ...args], {
      cwd: HERE,
      windowsHide: true,
      env: childEnv,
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
}

function e2eConfig(source) {
  source.model.baseURL = `http://127.0.0.1:${mock.port}/v1`
  source.model.model = 'mock-model'
  source.fallbackModel.baseURL = `http://127.0.0.1:${mock.port}/v1/fallback`
  source.fallbackModel.model = 'mock-cloud'
  return source
}

// mock 服务必须先起来（E2E 子进程会连它；纯函数用例不受影响）。
await startMockServer()

// ---------------------------------------------------------------------------
// 1. resolvePersonaSelection：route → 路径映射（5 条）
// ---------------------------------------------------------------------------

await test('映射：无 personaByRoute 时 cloud/local 都回落到 personaFile', () => {
  const source = { personaFile: './persona/official.txt' }
  const cloud = resolvePersonaSelection(source, 'cloud')
  const local = resolvePersonaSelection(source, 'local')
  assert.equal(cloud.path, './persona/official.txt')
  assert.equal(local.path, './persona/official.txt')
  assert.equal(cloud.origin, 'personaFile')
  assert.equal(local.origin, 'personaFile')
})

await test('映射：只配 local 时，local 用覆盖文件、cloud 仍用 personaFile', () => {
  const source = {
    personaFile: './persona/official.txt',
    personaByRoute: { local: './persona/local.txt' },
  }
  const cloud = resolvePersonaSelection(source, 'cloud')
  const local = resolvePersonaSelection(source, 'local')
  assert.equal(cloud.path, './persona/official.txt')
  assert.equal(cloud.origin, 'personaFile')
  assert.equal(local.path, './persona/local.txt')
  assert.equal(local.origin, 'personaByRoute')
})

await test('映射：cloud + local 双覆盖各自生效', () => {
  const source = {
    personaFile: './persona/official.txt',
    personaByRoute: { cloud: './persona/cloud.txt', local: './persona/local.txt' },
  }
  assert.equal(resolvePersonaSelection(source, 'cloud').path, './persona/cloud.txt')
  assert.equal(resolvePersonaSelection(source, 'local').path, './persona/local.txt')
  assert.equal(resolvePersonaSelection(source, 'cloud').origin, 'personaByRoute')
})

await test('映射：route 大小写/空白容错，config 归一到 cloud', () => {
  const source = {
    personaFile: './persona/official.txt',
    personaByRoute: { cloud: './persona/cloud.txt' },
  }
  assert.equal(resolvePersonaSelection(source, ' CLOUD ').path, './persona/cloud.txt')
  assert.equal(resolvePersonaSelection(source, 'config').route, 'cloud')
  assert.equal(resolvePersonaSelection(source, 'config').path, './persona/cloud.txt')
  assert.equal(resolvePersonaSelection(source, 'unknown').route, 'cloud')
})

await test('映射：personaByRoute 非法类型时函数不崩，回落 personaFile', () => {
  const selection = resolvePersonaSelection({
    personaFile: './persona/official.txt',
    personaByRoute: 'not-an-object',
  }, 'local')
  assert.equal(selection.path, './persona/official.txt')
  assert.equal(selection.origin, 'personaFile')
})

// ---------------------------------------------------------------------------
// 2. loadPersonaRoutes / personaForRoute（10 条）
// ---------------------------------------------------------------------------

await test('加载：两个文件都载入，name/chars/ok/fallback 正确', () => {
  const source = makeSource()
  const personas = loadPersonaRoutes(source)
  assert.equal(personas.base.ok, true)
  assert.equal(personas.cloud.name, 'official.txt')
  assert.equal(personas.local.name, 'local.txt')
  assert.equal(personas.cloud.fallback, false)
  assert.equal(personas.local.fallback, false)
  assert.equal(personas.local.chars, countNonSpace(personaText('[LOCAL]')))
  assert.deepEqual(personas.warnings, [])
})

await test('加载：chars 按去空白计，BOM 会被剥掉', () => {
  const text = `\uFEFF${personaText('[LOCAL-BOM]')}`
  const source = makeSource({ local: text })
  const local = loadPersonaRoutes(source).local
  assert.equal(local.ok, true)
  assert.equal(local.chars, countNonSpace(personaText('[LOCAL-BOM]')))
  assert.equal(local.text.startsWith('\uFEFF'), false)
  assert.equal(local.text.startsWith('（本设定'), true)
})

await test('选择：config→官方、cloud→官方、local→本地', () => {
  const source = makeSource()
  const personas = loadPersonaRoutes(source)
  assert.equal(personaForRoute(personas, 'config').name, 'official.txt')
  assert.equal(personaForRoute(personas, 'cloud').name, 'official.txt')
  assert.equal(personaForRoute(personas, 'local').name, 'local.txt')
  assert.equal(personaForRoute(personas, undefined).name, 'official.txt')
})

await test('选择：传入旧的单 persona 对象时原样返回（兼容）', () => {
  const legacy = { name: 'legacy.txt', text: '仅私聊 不站队 简体 不复述', chars: 1 }
  assert.equal(personaForRoute(legacy, 'local'), legacy)
  assert.equal(personaForRoute(null, 'local'), null)
})

await test('回落：未配置 personaByRoute 时两条 route 用官方且不算告警', () => {
  const source = makeSource({ noPersonaByRoute: true })
  const personas = loadPersonaRoutes(source)
  assert.equal(personas.cloud.name, 'official.txt')
  assert.equal(personas.local.name, 'official.txt')
  assert.equal(personas.cloud.fallback, false)
  assert.equal(personas.local.fallback, false)
  assert.deepEqual(personas.warnings, [])
})

await test('回落：local 覆盖文件缺失 → 用官方文件 + warn，不崩', () => {
  const source = makeSource({ local: null, localPath: './persona/missing.txt' })
  const personas = loadPersonaRoutes(source)
  assert.equal(personas.local.ok, true)
  assert.equal(personas.local.name, 'official.txt')
  assert.equal(personas.local.fallback, true)
  assert.match(personas.local.fallbackReason, /文件不存在/)
  assert.equal(personas.warnings.length, 1)
  assert.match(personas.warnings[0], /已回落到 personaFile/)
})

await test('回落：local 覆盖文件超上限 → 用官方文件 + warn', () => {
  const longLocal = `${personaText('[LOCAL-LONG]')}${'很长的补充内容'.repeat(40)}`
  const source = makeSource({ local: longLocal, limit: 150 })
  const personas = loadPersonaRoutes(source)
  assert.equal(personas.base.ok, true)
  assert.equal(personas.local.name, 'official.txt')
  assert.equal(personas.local.fallback, true)
  assert.match(personas.local.fallbackReason, /超过上限/)
})

await test('回落：local 覆盖文件为空 → 用官方文件 + warn', () => {
  const source = makeSource({ local: '' })
  const personas = loadPersonaRoutes(source)
  assert.equal(personas.local.name, 'official.txt')
  assert.equal(personas.local.fallback, true)
  assert.match(personas.local.fallbackReason, /文件为空/)
})

await test('重载语义：磁盘文件变化后重新 load 得到新内容/新字数', () => {
  const source = makeSource({ local: personaText('[LOCAL-V1]') })
  const before = loadPersonaRoutes(source).local
  writeText('persona/local.txt', personaText('[LOCAL-V2]', '这是重载后的追加内容。'))
  const after = loadPersonaRoutes(source).local
  assert.match(before.text, /LOCAL-V1/)
  assert.match(after.text, /LOCAL-V2/)
  assert.equal(after.text.includes('LOCAL-V1'), false)
  assert.ok(after.chars > before.chars, `新字数 ${after.chars} 应大于旧字数 ${before.chars}`)
})

await test('加载：configuredFile 记录覆盖文件绝对路径，file 指向实际生效文件', () => {
  const source = makeSource()
  const local = loadPersonaRoutes(source).local
  assert.equal(local.origin, 'personaByRoute')
  assert.equal(local.configuredFile, LOCAL_PATH)
  assert.equal(local.file, LOCAL_PATH)
})

// ---------------------------------------------------------------------------
// 3. validateConfig / validatePersonaRoutes（8 条）
// ---------------------------------------------------------------------------

await test('校验：两边人设都合法 → 无 problems', () => {
  const source = makeSource()
  const result = validateAll(source)
  assert.equal(result.problems.length, 0, result.problems.join('；'))
})

await test('校验：local 缺「不复述」→ 拒绝并指出人设(local)', () => {
  const source = makeSource({
    local: personaText('[LOCAL]').replace('不复述', '不重复'),
  })
  const result = validateAll(source)
  assert.ok(result.problems.some((item) => item.includes('人设(local)缺少必需条款「不复述」')), result.problems.join('；'))
})

await test('校验：cloud 缺「不站队」→ 拒绝并指出人设(cloud)', () => {
  writeText('persona/cloud.txt', personaText('[CLOUD]').replace('不站队', '保持中立'))
  const source = makeSource({ cloudPath: './persona/cloud.txt' })
  const result = validateAll(source)
  assert.ok(result.problems.some((item) => item.includes('人设(cloud)缺少必需条款「不站队」')), result.problems.join('；'))
})

await test('校验：local 缺文件只回落+警告，不判为配置错误', () => {
  const source = makeSource({ local: null, localPath: './persona/missing.txt' })
  const result = validateAll(source)
  assert.deepEqual(result.problems, [])
  assert.ok(result.warnings.some((item) => item.includes('人设(local) 已回落到 personaFile')), result.warnings.join('；'))
})

await test('校验：配置默认人设缺必需条款 → 仍然拒绝', () => {
  const source = makeSource({
    official: personaText('[OFFICIAL]').replace('不站队', '有立场'),
  })
  const result = validateAll(source)
  assert.ok(result.problems.some((item) => item.includes('人设缺少官方版必需条款「不站队」')), result.problems.join('；'))
})

await test('校验：personaByRoute 不是对象 → 报错', () => {
  const source = makeSource({ extra: { personaByRoute: 'bad' } })
  const result = validateAll(source)
  assert.ok(result.problems.some((item) => item.includes('personaByRoute 必须是对象')), result.problems.join('；'))
})

await test('校验：personaByRoute.local 为空字符串 → 报错', () => {
  const source = makeSource()
  source.personaByRoute.local = ''
  const result = validateAll(source)
  assert.ok(result.problems.some((item) => item.includes('personaByRoute.local 必须是非空字符串')), result.problems.join('；'))
})

await test('校验：personaByRoute 含未知 route → 警告但不阻塞', () => {
  const source = makeSource()
  source.personaByRoute.weird = './persona/weird.txt'
  const result = validateAll(source)
  assert.equal(result.problems.length, 0, result.problems.join('；'))
  assert.ok(result.warnings.some((item) => item.includes('未知 route「weird」')), result.warnings.join('；'))
})

// ---------------------------------------------------------------------------
// 4. /model 热切换：下一条注入内容变化（5 条）
// ---------------------------------------------------------------------------

await test('热切换：默认 route 注入官方人设，不注入本地人设', () => {
  const source = makeSource()
  const { personas } = validateAll(source)
  const content = injectedContent(personaForRoute(personas, 'config'), source)
  assert.match(content, /OFFICIAL/)
  assert.equal(content.includes('[LOCAL]'), false)
})

await test('热切换：/model local 后 runtime=local，下一条注入本地人设（内容确实变化）', async () => {
  const source = makeSource()
  const { personas } = validateAll(source)
  const runtime = {}
  const before = injectedContent(personaForRoute(personas, runtime.model), source)
  const result = await handleCommand(commandContext('/model local', runtime))
  assert.match(result.reply, /OK route=local/)
  assert.equal(runtime.model, 'local')
  const after = injectedContent(personaForRoute(personas, runtime.model), source)
  assert.match(after, /LOCAL/)
  assert.equal(after.includes('OFFICIAL'), false)
  assert.notEqual(before, after)
  assert.ok(after.length !== before.length, '两次注入内容长度也应不同')
})

await test('热切换：/model cloud 后回到官方人设', async () => {
  const source = makeSource()
  const { personas } = validateAll(source)
  const runtime = { model: 'local' }
  const localContent = injectedContent(personaForRoute(personas, runtime.model), source)
  const result = await handleCommand(commandContext('/model cloud', runtime))
  assert.match(result.reply, /OK route=cloud/)
  assert.equal(runtime.model, 'cloud')
  const cloudContent = injectedContent(personaForRoute(personas, runtime.model), source)
  assert.match(cloudContent, /OFFICIAL/)
  assert.equal(cloudContent.includes('LOCAL'), false)
  assert.notEqual(localContent, cloudContent)
})

await test('热切换：/model model 回到配置默认（官方人设）', async () => {
  const source = makeSource()
  const { personas } = validateAll(source)
  const runtime = { model: 'local' }
  const result = await handleCommand(commandContext('/model model', runtime))
  assert.match(result.reply, /OK route=model/)
  assert.equal(runtime.model, 'config')
  const content = injectedContent(personaForRoute(personas, runtime.model), source)
  assert.match(content, /OFFICIAL/)
  assert.equal(content.includes('LOCAL'), false)
})

await test('热切换：本地覆盖文件缺失时 /model local 仍安全注入官方人设', async () => {
  const source = makeSource({ local: null, localPath: './persona/missing.txt' })
  const { personas } = validateAll(source)
  const runtime = {}
  await handleCommand(commandContext('/model local', runtime))
  assert.equal(runtime.model, 'local')
  const content = injectedContent(personaForRoute(personas, runtime.model), source)
  assert.match(content, /OFFICIAL/)
  assert.equal(content.includes('[LOCAL]'), false)
  assert.equal(personas.local.fallback, true)
})

// ---------------------------------------------------------------------------
// 5. CLI 兼容 / --check-config / E2E --reload（8 条）
// ---------------------------------------------------------------------------

await test('CLI --check-config：两行人设输出、字数正确、退出 0', async () => {
  const source = makeSource()
  const run = await runBridge(['--check-config'], { config: source })
  assert.equal(run.status, 0, run.stderr)
  const cloudLine = String(run.stdout).match(/^人设\(cloud\): (\S+)（(\d+) 字）$/m)
  const localLine = String(run.stdout).match(/^人设\(local\): (\S+)（(\d+) 字）$/m)
  assert.ok(cloudLine, '缺少人设(cloud)行')
  assert.ok(localLine, '缺少人设(local)行')
  assert.equal(cloudLine[1], 'official.txt')
  assert.equal(Number(cloudLine[2]), countNonSpace(personaText('[OFFICIAL]')))
  assert.equal(localLine[1], 'local.txt')
  assert.equal(Number(localLine[2]), countNonSpace(personaText('[LOCAL]')))
  assert.match(run.stdout, /config 合法: 是/)
})

await test('CLI --check-config：local 文件缺失 → 退出 0 + 回落警告', async () => {
  const source = makeSource({ local: null, localPath: './persona/missing.txt' })
  const run = await runBridge(['--check-config'], { config: source })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /人设\(local\): official\.txt（\d+ 字）/)
  assert.match(run.stdout, /警告: 人设\(local\) 已回落到 personaFile/)
})

await test('CLI --check-config：local 缺必需条款 → 退出 1 + 明确错误', async () => {
  const source = makeSource({
    local: personaText('[LOCAL]').replace('不复述', '不重复'),
  })
  const run = await runBridge(['--check-config'], { config: source })
  assert.equal(run.status, 1)
  assert.match(run.stdout, /人设\(local\)缺少必需条款「不复述」/)
  assert.match(run.stdout, /config 合法: 否/)
})

await test('CLI --check-config：没有 personaByRoute → 两行都指向 personaFile（向后兼容）', async () => {
  const source = makeSource({ noPersonaByRoute: true })
  const run = await runBridge(['--check-config'], { config: source })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /人设\(cloud\): official\.txt（\d+ 字）/)
  assert.match(run.stdout, /人设\(local\): official\.txt（\d+ 字）/)
})

await test('CLI --dry-run：双人设配置下仍可离线输出 messages', async () => {
  const source = makeSource()
  const run = await runBridge(['--dry-run', '--text', '你好'], { config: source })
  assert.equal(run.status, 0, run.stderr)
  const output = JSON.parse(run.stdout)
  assert.equal(output.dryRun, true)
  assert.equal(output.sent, false)
  assert.equal(output.persona.file, 'official.txt')
  // v0.3.9：默认注入位置已是 system（首条 system 消息），user 前言里不再放人设。
  assert.equal(output.structure.personaInSystem, true)
  assert.equal(output.structure.personaInUserPreamble, false)
})

await test('CLI --list-commands / --availability 仍然兼容', async () => {
  const source = makeSource()
  const list = await runBridge(['--list-commands'], { config: source })
  assert.equal(list.status, 0, list.stderr)
  assert.match(list.stdout, /共 \d+ 条/)
  const availability = await runBridge(['--availability'], { config: source })
  assert.equal(availability.status, 0, availability.stderr)
  const snapshot = JSON.parse(availability.stdout)
  assert.equal(snapshot.cli, 'availability')
  assert.ok('state' in snapshot)
})

await test('E2E /reload：重载官方人设文件，下一条消息注入内容变化', async () => {
  resetMock()
  const source = e2eConfig(makeSource({
    official: personaText('[OFFICIAL-A]'),
    local: personaText('[LOCAL]'),
  }))
  mock.onModelRequest = (body, index) => {
    if (index === 0) {
      writeText('persona/official.txt', personaText('[OFFICIAL-B]', '这是 /reload 之后的版本。'))
    }
  }
  const run = await runBridge([], {
    config: source,
    owner: true,
    events: [
      c2cEvent('你好', 'MSG_1'),
      c2cEvent('/reload', 'MSG_2'),
      c2cEvent('再问一次', 'MSG_3'),
    ],
  })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(mock.modelRequests.length, 2, `应只有 2 次模型请求，实际 ${mock.modelRequests.length}`)
  const first = requestFullContent(mock.modelRequests[0])
  const second = requestFullContent(mock.modelRequests[1])
  assert.match(first, /OFFICIAL-A/)
  assert.equal(first.includes('[LOCAL]'), false)
  assert.match(second, /OFFICIAL-B/)
  assert.equal(second.includes('OFFICIAL-A'), false)
  assert.notEqual(first, second)

  const records = logRecords()
  const loaded = records.filter((item) => item.event === 'persona_loaded')
  // 启动 3 条（config/cloud/local）+ /reload 后 3 条。
  assert.equal(loaded.length, 6, `persona_loaded 应有 6 条，实际 ${loaded.length}`)
  const routes = loaded.map((item) => item.route)
  for (const route of ['config', 'cloud', 'local']) {
    assert.ok(routes.includes(route), `缺少 persona_loaded(route=${route})`)
  }
  assert.ok(loaded.every((item) => Number(item.chars) > 0), 'persona_loaded 必须带 chars')
  assert.ok(records.some((item) => item.event === 'reload_done' && item.personaLocal === 'local.txt'))
  assert.ok(mock.apiRequests.some((item) => item.path.startsWith('/v2/users/')))
})

await test('E2E 启动：缺 local 文件时写 persona_loaded(fallback=true) 与回落 warn', async () => {
  resetMock()
  const source = e2eConfig(makeSource({
    official: personaText('[OFFICIAL]'),
    local: null,
    localPath: './persona/missing.txt',
  }))
  const run = await runBridge([], { config: source, events: [] })
  assert.equal(run.status, 0, run.stderr)
  const records = logRecords()
  const localLoaded = records.find((item) => item.event === 'persona_loaded' && item.route === 'local')
  assert.ok(localLoaded, '缺少 persona_loaded(route=local)')
  assert.equal(localLoaded.chars, countNonSpace(personaText('[OFFICIAL]')))
  assert.equal(localLoaded.fallback, true)
  assert.equal(localLoaded.file, 'official.txt')
  assert.ok(records.some((item) => item.event === 'persona_route_fallback'))
})

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------

console.log('')
console.log(`结果: ${passed}/${caseNo} 通过，${failed} 失败`)
try {
  if (mock.server) await new Promise((resolve) => mock.server.close(resolve))
} catch {
  // ignore
}
rmSync(ROOT, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
