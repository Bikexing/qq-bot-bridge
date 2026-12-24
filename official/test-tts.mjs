#!/usr/bin/env node
// QQ 官方机器人 · 人声合成（MiMo TTS）离线自测。
// 运行：node official\test-tts.mjs
// 原则：全部 mock（不联网、不发 QQ 消息、不启停任何进程、不写生产 state）。
//   - 纯函数部分直接 import tts.mjs / commands.mjs；
//   - 端到端部分用 bridge.mjs 的 QQBOT_SELFTEST_EVENTS 钩子（同一台 mock HTTP 同时扮演
//     MiMo TTS + 模型 + QQ API），进程退出码即结果。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  COMMANDS,
  COMMANDS_VERSION,
  GROUP_PUBLIC_COMMANDS,
  PUBLIC_COMMANDS,
  handleCommand,
  parseCommand,
} from './commands.mjs'
import {
  DEFAULTS,
  mergeConfig,
  planVoiceReplyDecision,
  resolveTtsEnabled,
  validateConfig,
} from './bridge.mjs'
import {
  QQ_FILE_TYPE_VOICE,
  TTS_DEFAULTS,
  TTS_VOICES,
  buildTtsRequest,
  createTtsPrefsStore,
  createTtsQuotaStore,
  formatTtsStatus,
  formatTtsVoiceList,
  parseTtsResponse,
  resolveTtsConfig,
  sanitizeSpeechText,
  smartTruncate,
  synthesizeSpeech,
  ttsDateStamp,
  ttsQuotaFileName,
  ttsRequestUrl,
} from './tts.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const PERSONA = join(HERE, '..', 'persona', 'system-prompt-official.txt')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-tts-'))
const TEST_TOKEN = 'TEST_ACCESS_TOKEN_NOT_REAL'
const MIMO_TEST_KEY = 'sk-mimo-test-0123456789abcdef'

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
    for (const line of String(error?.stack || error).split('\n').slice(0, 8)) console.log(`     ${line}`)
  }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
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

// ---------------------------------------------------------------------------
// mock：同一端口扮演 模型 / MiMo TTS / QQ API
// ---------------------------------------------------------------------------
const MOCK_AUDIO_BYTES = Buffer.from([0xff, 0xf3, 0x84, 0xc4, 0x00, 0x00, 0x00, 0x00])

const mock = {
  server: null,
  port: 0,
  modelRequests: [],
  ttsRequests: [],
  apiRequests: [],
  reply: '本鱼今天也吃了两碗白饭啦。',
  ttsStatus: 200,
  modelStatus: 200,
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
        // 带 audio 字段 = MiMo TTS 请求；否则是聊天模型请求。
        if (body && typeof body === 'object' && body.audio) {
          mock.ttsRequests.push({ path: url.pathname, body })
          if (mock.ttsStatus !== 200) {
            response.writeHead(mock.ttsStatus, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: { message: 'mock tts error', code: 'invalid_request' } }))
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({
            id: 'mock-tts',
            model: body.model,
            object: 'chat.completion',
            choices: [{
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: '',
                audio: { id: 'audio-1', data: MOCK_AUDIO_BYTES.toString('base64'), expires_at: null, transcript: null },
              },
            }],
            usage: { total_tokens: 25, prompt_tokens: 20, completion_tokens: 5 },
          }))
          return
        }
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
          choices: [{ index: 0, message: { role: 'assistant', content: mock.reply }, finish_reason: 'stop' }],
          usage: { total_tokens: 300, prompt_tokens: 200, completion_tokens: 100 },
        }))
        return
      }

      mock.apiRequests.push({ method: request.method, path: url.pathname, body })
      if (url.pathname.endsWith('/files')) {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          file_uuid: 'mock-file-uuid',
          file_info: 'MOCK_FILE_INFO',
          ttl: 86400,
          ...(body?.srv_send_msg === true ? { id: 'MOCK_ACTIVE_SEND_ID' } : {}),
        }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: 'MOCK_MSG_ID' }))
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
  mock.ttsRequests = []
  mock.apiRequests = []
  mock.reply = '本鱼今天也吃了两碗白饭啦。'
  mock.ttsStatus = 200
  mock.modelStatus = 200
  Object.assign(mock, overrides)
}

const mediaMessages = () => mock.apiRequests.filter((item) => item.body?.msg_type === 7)
const textMessages = () => mock.apiRequests.filter((item) => item.body?.msg_type === 0)
const fileRequests = () => mock.apiRequests.filter((item) => item.path.endsWith('/files'))

// ---------------------------------------------------------------------------
// bridge 子进程 harness（QQBOT_SELFTEST_EVENTS）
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
    quota: { enabled: true, perUserDaily: 100000, perGroupDaily: 1000000, warnAtRatio: 0.9, ownerExempt: true, exemptOpenIds: [] },
    tts: {
      enabled: true,
      scope: 'cloud',
      provider: 'mimo',
      baseURL: `http://127.0.0.1:${mock.port}/v1`,
      endpoint: '',
      model: 'mimo-v2.5-tts',
      voice: 'mimo_default',
      format: 'mp3',
      maxChars: 200,
      perUserDaily: 30,
      timeoutMs: 20000,
      apiKeyFile: '',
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

function c2cEvent({ openid = 'USER_A', text = '你好', msgId = 'C2C_MSG_1' } = {}) {
  return {
    event: 'C2C_MESSAGE_CREATE',
    data: { id: msgId, content: text, timestamp: '2026-10-21T23:00:00+08:00', author: { user_openid: openid } },
  }
}

function groupEvent({ group = 'GROUP_A', member = 'USER_A', text = '@大肥鱼 你好', msgId = 'G_MSG_1', memberRole = null } = {}) {
  return {
    event: 'GROUP_AT_MESSAGE_CREATE',
    data: {
      id: msgId,
      group_openid: group,
      content: text,
      timestamp: '2026-10-21T23:00:00+08:00',
      author: {
        member_openid: member,
        ...(memberRole ? { member_role: memberRole } : {}),
      },
    },
  }
}

function readLogs(stateDir) {
  const logDir = join(stateDir, '..', 'logs')
  if (!existsSync(logDir)) return []
  const out = []
  for (const file of readdirSync(logDir)) {
    if (!file.startsWith('official-') || !file.endsWith('.log')) continue
    for (const line of readFileSync(join(logDir, file), 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        out.push(JSON.parse(line))
      } catch {
        // 忽略半行
      }
    }
  }
  return out
}

async function runSelftest({ name = 'case', events = [], config = {}, ttsQuota = null } = {}) {
  const dir = nextDir(name)
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const configPath = join(dir, 'config.json')
  const eventsPath = join(dir, 'events.json')
  const gatekeeperPath = join(dir, 'gatekeeper.log')
  writeJson(configPath, deepMerge(baseConfig(), config))
  writeJson(eventsPath, events)
  writeFileSync(gatekeeperPath, '[窗口内 00:00-24:00]\n', 'utf8')
  if (ttsQuota) writeJson(join(stateDir, ttsQuotaFileName(new Date())), ttsQuota)

  const env = {
    ...process.env,
    QQBOT_OFFICIAL_CONFIG: configPath,
    QQBOT_STATE_DIR: stateDir,
    QQBOT_GATEKEEPER_LOG: gatekeeperPath,
    QQBOT_API_BASE: `http://127.0.0.1:${mock.port}`,
    QQBOT_TEST_ACCESS_TOKEN: TEST_TOKEN,
    QQBOT_SELFTEST_EVENTS: eventsPath,
    QQBOT_COMMANDS: '',
    QQBOT_AVAILABILITY: 'off',
    QQBOT_CLAIM_TOKEN: '',
    MIMO_API_KEY: MIMO_TEST_KEY,
  }

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE], { cwd: HERE, windowsHide: true, env })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
    }, 40000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })

  return { ...result, dir, stateDir, configPath, logs: readLogs(stateDir) }
}

function assertChildOk(run, label) {
  assert.equal(run.status, 0, `${label} 子进程退出码应为 0，实际 ${run.status}；stderr=${String(run.stderr).slice(0, 500)}`)
}

// ---------------------------------------------------------------------------
// /voice 指令 harness（纯函数，不联网）
// ---------------------------------------------------------------------------
function voiceCtx({ text = '/voice', channel = 'c2c', deps = {}, openid = 'USER_A' } = {}) {
  const parsed = parseCommand(text)
  return {
    text,
    parsed,
    openid,
    channel,
    groupOpenid: channel === 'group' ? 'GROUP_A' : '',
    contextKey: channel === 'group' ? 'group:GROUP_A:USER_A' : openid,
    runtime: {},
    auth: { isOwner: false, isAllowed: false, claimEnabled: false, canBootstrapOwner: false },
    deps: {
      redact: (value) => value,
      logEvent: () => {},
      ...deps,
    },
  }
}

function makeVoiceDeps(overrides = {}) {
  const calls = { set: [] }
  const deps = {
    ttsStatusText: () => '语音状态：mock',
    ttsVoiceListText: () => '音色清单：mock',
    ttsSetEnabled: (enabled) => { calls.set.push(enabled); return true },
    ...overrides,
  }
  return { deps, calls }
}

// ---------------------------------------------------------------------------
// 开始
// ---------------------------------------------------------------------------
await startMockServer()

console.log('== 1. tts.mjs 纯函数 ==')

await test('resolveTtsConfig：缺省= 关 + mimo-v2.5-tts/mimo_default/mp3/200/0（0=不限）', () => {
  const { config, warnings } = resolveTtsConfig({})
  assert.equal(config.enabled, false)
  assert.equal(config.provider, 'mimo')
  assert.equal(config.model, 'mimo-v2.5-tts')
  assert.equal(config.voice, 'mimo_default')
  assert.equal(config.format, 'mp3')
  assert.equal(config.maxChars, 200)
  assert.equal(config.perUserDaily, 0)
  assert.deepEqual(warnings, [])
})

await test('resolveTtsConfig：非法 voice/format 回落并给出 warning', () => {
  const { config, warnings } = resolveTtsConfig({ tts: { enabled: true, voice: '不存在', format: 'flac' } })
  assert.equal(config.voice, TTS_DEFAULTS.voice)
  assert.equal(config.format, 'mp3')
  assert.equal(warnings.length, 2)
  assert.ok(warnings.some((w) => w.includes('tts.voice')))
  assert.ok(warnings.some((w) => w.includes('tts.format')))
})

await test('resolveTtsConfig：maxChars/perUserDaily 越界回落默认', () => {
  const { config, warnings } = resolveTtsConfig({ tts: { maxChars: 5, perUserDaily: 9999 } })
  assert.equal(config.maxChars, 200)
  assert.equal(config.perUserDaily, 0)
  assert.equal(warnings.length, 2)
})

await test('ttsRequestUrl：默认拼接 /chat/completions；显式 endpoint 优先', () => {
  assert.equal(ttsRequestUrl({ baseURL: 'https://api.xiaomimimo.com/v1' }), 'https://api.xiaomimimo.com/v1/chat/completions')
  assert.equal(ttsRequestUrl({ baseURL: 'https://x/v1', endpoint: 'https://x/custom' }), 'https://x/custom')
})

await test('buildTtsRequest：文本进 assistant，audio 带 format/voice，无 style 时只 1 条消息', () => {
  const body = buildTtsRequest({ text: '吃白饭', voice: '冰糖', format: 'mp3' })
  assert.deepEqual(body.messages, [{ role: 'assistant', content: '吃白饭' }])
  assert.deepEqual(body.audio, { format: 'mp3', voice: '冰糖' })
  assert.equal(body.model, 'mimo-v2.5-tts')
})

await test('buildTtsRequest：style 指令进 user 消息（不进合成文本）', () => {
  const body = buildTtsRequest({ text: '吃白饭', style: '懒散一点' })
  assert.equal(body.messages.length, 2)
  assert.deepEqual(body.messages[0], { role: 'user', content: '懒散一点' })
  assert.deepEqual(body.messages[1], { role: 'assistant', content: '吃白饭' })
})

await test('parseTtsResponse：base64 解码成功', () => {
  const { bytes } = parseTtsResponse({ choices: [{ message: { audio: { data: Buffer.from('abc').toString('base64') } } }] })
  assert.equal(bytes.toString(), 'abc')
})

await test('parseTtsResponse：缺音频/空音频抛 TtsError(stage=parse)', () => {
  assert.throws(() => parseTtsResponse({ choices: [{ message: {} }] }), /TTS 响应无音频/)
  assert.throws(() => parseTtsResponse({}), (error) => error.stage === 'parse')
})

await test('sanitizeSpeechText：去 Markdown/URL/@提及/emoji，保留中文语义', () => {
  const { text } = sanitizeSpeechText('**你好**呀 https://x.com/a <@!123> 🍚 今天吃了两碗白饭啦', 200)
  assert.ok(text.includes('你好'))
  assert.ok(text.includes('今天吃了两碗白饭啦'))
  assert.ok(!text.includes('http'))
  assert.ok(!text.includes('**'))
  assert.ok(!text.includes('<@'))
  assert.ok(!text.includes('🍚'))
  assert.ok(!text.includes('你好 呀'), '中文之间不应因去 Markdown 留下空格')
})

await test('sanitizeSpeechText：超 200 字截断并标记', () => {
  const long = '白'.repeat(300)
  const out = sanitizeSpeechText(long, 200)
  assert.equal(out.truncated, true)
  assert.ok(Array.from(out.text).length <= 200)
  assert.equal(out.originalChars, 300)
})

await test('smartTruncate：优先在句末标点收尾', () => {
  assert.equal(smartTruncate('第一句话。第二句话很长很长很长', 8), '第一句话。')
  assert.equal(smartTruncate('短句', 10), '短句')
})

console.log('== 2. 开关与配额存储 ==')

await test('prefs：默认 off；setEnabled 持久化并可读回', () => {
  const dir = nextDir('prefs')
  const store = createTtsPrefsStore({ stateDir: dir, readJson, writeJson })
  assert.equal(store.isEnabled('USER_A'), false)
  assert.equal(store.setEnabled('USER_A', true), true)
  assert.equal(store.isEnabled('USER_A'), true)
  const reloaded = createTtsPrefsStore({ stateDir: dir, readJson, writeJson })
  assert.equal(reloaded.isEnabled('USER_A'), true)
  assert.equal(reloaded.isEnabled('USER_B'), false)
})

await test('prefs：按 openid 隔离（A 开不影响 B）', () => {
  const dir = nextDir('prefs-isolate')
  const store = createTtsPrefsStore({ stateDir: dir, readJson, writeJson })
  store.setEnabled('USER_A', true)
  assert.equal(store.snapshot('USER_A').enabled, true)
  assert.equal(store.snapshot('USER_B').enabled, false)
})

await test('quota：consume/info/over 边界正确', () => {
  const dir = nextDir('quota')
  const store = createTtsQuotaStore({ stateDir: dir, readJson, writeJson })
  assert.equal(store.info('USER_A', 2).used, 0)
  store.consume('USER_A')
  store.consume('USER_A')
  const info = store.info('USER_A', 2)
  assert.equal(info.used, 2)
  assert.equal(info.over, true)
  assert.equal(store.info('USER_B', 2).over, false)
})

await test('quota：markWarned 每人每天只提示一次', () => {
  const dir = nextDir('quota-warn')
  const store = createTtsQuotaStore({ stateDir: dir, readJson, writeJson })
  assert.equal(store.markWarned('USER_A'), true)
  assert.equal(store.markWarned('USER_A'), false)
  assert.equal(store.markWarned('USER_B'), true)
})

await test('quota：跨日自动重置（注入 now）', () => {
  const dir = nextDir('quota-roll')
  let current = new Date('2026-10-21T10:00:00+08:00').getTime()
  const store = createTtsQuotaStore({ stateDir: dir, readJson, writeJson, now: () => current })
  store.consume('USER_A')
  assert.equal(store.info('USER_A', 30).used, 1)
  current = new Date('2026-10-22T00:05:00+08:00').getTime()
  assert.equal(store.info('USER_A', 30).used, 0)
})

await test('formatTtsVoiceList：9 个内置音色且含冰糖/Dean', () => {
  const text = formatTtsVoiceList({ current: 'mimo_default' })
  assert.equal(TTS_VOICES.length, 9)
  assert.ok(text.includes('冰糖'))
  assert.ok(text.includes('Dean'))
  assert.ok(text.includes('mimo_default'))
})

await test('formatTtsStatus：显示开关、今日条数；0=不限（v0.2.7 取消 30 条限制）', () => {
  const unlimited = formatTtsStatus({
    config: { ...TTS_DEFAULTS, enabled: true, voice: '冰糖' },
    pref: { enabled: true },
    quota: { used: 3, limit: 0, unlimited: true },
  })
  assert.ok(unlimited.includes('语音=on'))
  assert.ok(unlimited.includes('3/不限'), unlimited)
  assert.ok(unlimited.includes('已取消每日条数限制'), unlimited)
  assert.ok(unlimited.includes('不占 token 配额'))
  const limited = formatTtsStatus({
    config: { ...TTS_DEFAULTS, enabled: true, voice: '冰糖', perUserDaily: 30 },
    pref: { enabled: true },
    quota: { used: 3, limit: 30 },
  })
  assert.ok(limited.includes('3/30'), limited)
})

console.log('== 3. synthesizeSpeech（mock fetch） ==')

await test('synthesizeSpeech：成功返回 mp3 字节与耗时', async () => {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { audio: { data: MOCK_AUDIO_BYTES.toString('base64') } } }],
        usage: { total_tokens: 25 },
      }),
    }
  }
  const out = await synthesizeSpeech({
    apiKey: MIMO_TEST_KEY,
    config: { ...TTS_DEFAULTS, baseURL: 'http://mock/v1', timeoutMs: 5000 },
    text: '吃白饭',
    fetchImpl,
  })
  assert.equal(out.bytes.length, MOCK_AUDIO_BYTES.length)
  assert.equal(out.format, 'mp3')
  assert.equal(calls[0].url, 'http://mock/v1/chat/completions')
  assert.equal(calls[0].body.messages[0].role, 'assistant')
})

await test('synthesizeSpeech：HTTP 500 → TtsError(stage=http)，错误文案不含 Key', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 500,
    text: async () => JSON.stringify({ error: { message: `boom ${MIMO_TEST_KEY}` } }),
  })
  await assert.rejects(
    synthesizeSpeech({ apiKey: MIMO_TEST_KEY, config: { ...TTS_DEFAULTS }, text: '吃白饭', fetchImpl }),
    (error) => {
      assert.equal(error.stage, 'http')
      assert.equal(error.status, 500)
      assert.ok(!String(error.message).includes(MIMO_TEST_KEY), '错误文案不应含明文 Key')
      return true
    },
  )
})

await test('synthesizeSpeech：AbortError → stage=timeout', async () => {
  const fetchImpl = async () => {
    const error = new Error('aborted')
    error.name = 'AbortError'
    throw error
  }
  await assert.rejects(
    synthesizeSpeech({ apiKey: MIMO_TEST_KEY, config: { ...TTS_DEFAULTS }, text: '吃白饭', fetchImpl }),
    (error) => error.stage === 'timeout',
  )
})

console.log('== 4. /voice 指令层 ==')

await test('指令注册：/voice 为 public；总数 19 / 公开 7 / 群内只读 help+quota', () => {
  const voice = COMMANDS.find((item) => item.name === 'voice')
  assert.ok(voice, '/voice 未注册')
  assert.equal(voice.permission, 'public')
  assert.equal(COMMANDS.length, 21)
  assert.equal(PUBLIC_COMMANDS.length, 9)
  assert.ok(PUBLIC_COMMANDS.includes('voice'))
  assert.deepEqual([...GROUP_PUBLIC_COMMANDS], ['help', 'quota'])
  assert.equal(COMMANDS_VERSION, '1.15.0')
})

await test('/voice（无参）→ 状态文本', async () => {
  const { deps } = makeVoiceDeps()
  const result = await handleCommand(voiceCtx({ deps }))
  assert.ok(result.reply.includes('语音状态：mock'))
})

await test('/voice on → 调 deps.ttsSetEnabled(true) 并回执', async () => {
  const { deps, calls } = makeVoiceDeps()
  const result = await handleCommand(voiceCtx({ text: '/voice on', deps }))
  assert.deepEqual(calls.set, [true])
  assert.ok(result.reply.includes('语音=on'))
})

await test('/voice off → 调 deps.ttsSetEnabled(false)', async () => {
  const { deps, calls } = makeVoiceDeps()
  const result = await handleCommand(voiceCtx({ text: '/voice off', deps }))
  assert.deepEqual(calls.set, [false])
  assert.ok(result.reply.includes('语音=off'))
})

await test('/voice list → 音色表；非法参数 → 用法', async () => {
  const { deps } = makeVoiceDeps()
  const list = await handleCommand(voiceCtx({ text: '/voice list', deps }))
  assert.ok(list.reply.includes('音色清单：mock'))
  const bad = await handleCommand(voiceCtx({ text: '/voice 乱写', deps }))
  assert.ok(bad.reply.includes('用法：/voice on|off|list'))
})

await test('/voice：deps 缺失时给容错文案而不是抛错', async () => {
  const result = await handleCommand(voiceCtx({ deps: { ttsStatusText: undefined } }))
  assert.ok(result.reply.includes('人声合成未接入'))
})

console.log('== 5. bridge 接线与配置校验 ==')

await test('bridge 源码接线：tts 模块 + 两处 deliverReplyParts（私聊/群聊）+ 每段一条语音', () => {
  const source = readFileSync(BRIDGE, 'utf8')
  assert.ok(source.includes("from './tts.mjs'"))
  assert.ok(source.includes('QQ_FILE_TYPE_VOICE'))
  assert.ok(source.includes('msg_type: 7'))
  // v0.2.7：语音改为「分句后每段一条」，发送入口统一在 deliverReplyParts 里
  assert.equal((source.match(/await deliverReplyParts\(/g) || []).length, 2, '私聊/群聊各应有一处分句发送入口')
  assert.ok(source.includes('const delivered = await deliverVoiceReply(voicePlan'))
  assert.ok(source.includes('ttsStatusText: () => ttsStatusTextFor(openid)'))
})

await test('validateConfig：tts 段缺省/非法（voice 等）能被识别', () => {
  const persona = { ok: true, text: '仅私聊 不站队 简体 不复述', chars: 20, limit: 6000 }
  const source = mergeConfig(DEFAULTS, {
    intents: ['C2C_MESSAGE_CREATE'],
    tts: { enabled: 'yes', voice: 'nope', maxChars: 5, perUserDaily: 9999 },
  })
  const { problems, warnings } = validateConfig(source, persona)
  assert.ok(problems.some((p) => p.includes('tts.enabled')))
  assert.ok(problems.some((p) => p.includes('tts.maxChars')))
  assert.ok(problems.some((p) => p.includes('tts.perUserDaily')))
  assert.ok(warnings.some((w) => w.includes('tts.voice')))
  // v0.2.7：perUserDaily=0 合法（= 不限），不再报错
  const zero = validateConfig(mergeConfig(DEFAULTS, {
    intents: ['C2C_MESSAGE_CREATE'],
    tts: { enabled: false, perUserDaily: 0 },
  }), persona)
  assert.ok(!zero.problems.some((p) => p.includes('tts.perUserDaily')))
})

await test('--check-config：exit 0 且输出人声合成 on（密钥来自环境变量）', async () => {
  const dir = nextDir('check-config')
  const configPath = join(dir, 'config.json')
  writeJson(configPath, deepMerge(baseConfig(), {}))
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE, '--check-config'], {
      cwd: HERE,
      windowsHide: true,
      env: { ...process.env, QQBOT_OFFICIAL_CONFIG: configPath, MIMO_API_KEY: MIMO_TEST_KEY },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
  assert.equal(result.status, 0, `--check-config 应 exit 0；stderr=${result.stderr.slice(0, 300)}`)
  assert.ok(result.stdout.includes('config 合法: 是'))
  assert.ok(result.stdout.includes('人声合成: on'))
  assert.ok(result.stdout.includes('限时免费'))
  assert.ok(!result.stdout.includes(MIMO_TEST_KEY))
})

console.log('== 6. 端到端（QQBOT_SELFTEST_EVENTS + mock 上游/QQ API） ==')

await test('E2E /voice on：写入 state/tts-settings.json，回执含 语音=on', async () => {
  resetMock()
  const run = await runSelftest({ name: 'e2e-on', events: [c2cEvent({ text: '/voice on', msgId: 'M1' })] })
  assertChildOk(run, '/voice on')
  const prefs = readJson(join(run.stateDir, 'tts-settings.json'))
  assert.equal(prefs.users.USER_A.enabled, true)
  const text = textMessages().find((item) => String(item.body.content || '').includes('语音=on'))
  assert.ok(text, '未找到 /voice on 回执')
})

await test('E2E 开启后聊天：先发文字，再上传 file_type=3，再发 msg_type=7（msg_seq 递增）', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-voice',
    events: [c2cEvent({ text: '/voice on', msgId: 'M1' }), c2cEvent({ text: '今天吃啥', msgId: 'M2' })],
  })
  assertChildOk(run, 'e2e voice')

  assert.equal(mock.modelRequests.length, 1, '应只有 1 次模型请求')
  assert.equal(mock.ttsRequests.length, 1, '应只有 1 次 TTS 请求')

  const tts = mock.ttsRequests[0].body
  assert.equal(tts.model, 'mimo-v2.5-tts')
  assert.equal(tts.audio.format, 'mp3')
  assert.equal(tts.audio.voice, 'mimo_default')
  assert.deepEqual(tts.messages, [{ role: 'assistant', content: mock.reply }])

  const upload = fileRequests()[0]
  assert.ok(upload, '未上传语音文件')
  assert.equal(upload.path, '/v2/users/USER_A/files')
  assert.equal(upload.body.file_type, 3)
  assert.equal(upload.body.srv_send_msg, false, '被动回复应 srv_send_msg=false，改走 msg_type=7')
  assert.ok(String(upload.body.file_data).length > 0)
  assert.ok(String(upload.body.file_name).endsWith('.mp3'))

  const media = mediaMessages()
  assert.equal(media.length, 1, '应发 1 条语音消息')
  assert.equal(media[0].path, '/v2/users/USER_A/messages')
  assert.equal(media[0].body.media.file_info, 'MOCK_FILE_INFO')
  assert.equal(media[0].body.msg_id, 'M2')

  const texts = textMessages().filter((item) => item.body.msg_id === 'M2')
  assert.equal(texts.length, 1)
  assert.ok(media[0].body.msg_seq > texts[0].body.msg_seq, '语音 msg_seq 应大于同 msg_id 的文字')

  const sentLog = run.logs.find((item) => item.event === 'tts_sent')
  assert.ok(sentLog, '缺少 tts_sent 日志')
  assert.equal(sentLog.audioBytes, MOCK_AUDIO_BYTES.length)
  assert.equal(sentLog.quotaUsed, 1)
})

await test('E2E 默认关：没开 /voice 时只发文字，不请求 TTS', async () => {
  resetMock()
  const run = await runSelftest({ name: 'e2e-off', events: [c2cEvent({ text: '今天吃啥', msgId: 'M9' })] })
  assertChildOk(run, 'e2e off')
  assert.equal(mock.ttsRequests.length, 0)
  assert.equal(fileRequests().length, 0)
  assert.equal(mediaMessages().length, 0)
  assert.equal(textMessages().length, 1)
})

await test('E2E TTS 上游 500：文字仍发出，无语音消息，日志 tts_failed(stage=http)', async () => {
  resetMock({ ttsStatus: 500 })
  const run = await runSelftest({
    name: 'e2e-tts-fail',
    events: [c2cEvent({ text: '/voice on', msgId: 'M1' }), c2cEvent({ text: '今天吃啥', msgId: 'M2' })],
  })
  assertChildOk(run, 'e2e tts fail')
  const text = textMessages().find((item) => item.body.msg_id === 'M2')
  assert.ok(text, '文字回复应照常发出')
  // 刚开窗/刚上班 5 分钟内会多一行热身提示，这里只断言正文仍在、没有被语音失败拖累。
  assert.ok(String(text.body.content).includes(mock.reply), `文字正文缺失：${text.body.content}`)
  assert.equal(mediaMessages().length, 0)
  const failure = run.logs.find((item) => item.event === 'tts_failed')
  assert.ok(failure, '缺少 tts_failed 日志')
  assert.equal(failure.stage, 'http')
  assert.equal(failure.status, 500)
})

await test('E2E 配额超限：只发文字 + 每天只提示一次', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-quota',
    events: [
      c2cEvent({ text: '/voice on', msgId: 'M1' }),
      c2cEvent({ text: '第一句', msgId: 'M2' }),
      c2cEvent({ text: '第二句', msgId: 'M3' }),
    ],
    ttsQuota: { date: ttsDateStamp(new Date()), perUser: { USER_A: 30 }, warned: {} },
  })
  assertChildOk(run, 'e2e quota')
  assert.equal(mock.ttsRequests.length, 0, '超限不应再请求 TTS')
  assert.equal(mediaMessages().length, 0)
  const first = textMessages().find((item) => item.body.msg_id === 'M2')
  const second = textMessages().find((item) => item.body.msg_id === 'M3')
  assert.ok(String(first.body.content).includes('今日语音 30/30'), '首条应带一次超限提示')
  assert.ok(!String(second.body.content).includes('今日语音'), '第二条不应重复提示')
  const quota = readJson(join(run.stateDir, ttsQuotaFileName(new Date())))
  assert.equal(quota.warned.USER_A, true)
})

await test('E2E 群聊：按成员隔离（A 开有语音、B 未开没有），走 /v2/groups', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-group',
    events: [
      groupEvent({ member: 'USER_A', text: '/voice on', msgId: 'G1', memberRole: 'admin' }),
      groupEvent({ member: 'USER_A', text: '@大肥鱼 今天吃啥', msgId: 'G2' }),
      groupEvent({ member: 'USER_B', text: '@大肥鱼 今天吃啥', msgId: 'G3' }),
    ],
  })
  assertChildOk(run, 'e2e group')
  assert.equal(mock.ttsRequests.length, 1, '只应给开了语音的成员生成 1 条')
  const upload = fileRequests()[0]
  assert.ok(upload.path.startsWith('/v2/groups/GROUP_A/files'))
  const media = mediaMessages()
  assert.equal(media.length, 1)
  assert.equal(media[0].path, '/v2/groups/GROUP_A/messages')
  assert.equal(media[0].body.msg_id, 'G2')
  // v0.2.7：群语音也带 msg_seq（同一 msg_id 不能重复 seq；seg1 文字=1、语音=2）
  assert.equal(media[0].body.msg_seq, 2, '群语音应带递增 msg_seq')
})

await test('E2E 200 字截断：长回复只合成前 200 字', async () => {
  resetMock({ reply: '白'.repeat(300) })
  const run = await runSelftest({
    name: 'e2e-truncate',
    events: [c2cEvent({ text: '/voice on', msgId: 'M1' }), c2cEvent({ text: '讲长一点', msgId: 'M2' })],
  })
  assertChildOk(run, 'e2e truncate')
  assert.equal(mock.ttsRequests.length, 1)
  const spoken = String(mock.ttsRequests[0].body.messages[0].content)
  assert.ok(Array.from(spoken).length <= 200, `合成文本应 ≤200 字，实际 ${Array.from(spoken).length}`)
  const text = textMessages().find((item) => item.body.msg_id === 'M2')
  assert.ok(Array.from(String(text.body.content)).length > 200, '文字回复不应被截断')
})

await test('E2E 安全：子进程 stdout/stderr 不含 MiMo Key', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-secret',
    events: [c2cEvent({ text: '/voice on', msgId: 'M1' }), c2cEvent({ text: '今天吃啥', msgId: 'M2' })],
  })
  assertChildOk(run, 'e2e secret')
  assert.ok(!run.stdout.includes(MIMO_TEST_KEY), 'stdout 泄露 Key')
  assert.ok(!run.stderr.includes(MIMO_TEST_KEY), 'stderr 泄露 Key')
  for (const line of run.logs) {
    assert.ok(!JSON.stringify(line).includes(MIMO_TEST_KEY), '日志泄露 Key')
  }
})

// ---------------------------------------------------------------------------

console.log('')
try {
  rmSync(ROOT, { recursive: true, force: true })
} catch {
  // 临时目录清不掉不影响结果
}
// ---------------------------------------------------------------------------
// t18 B2：语音按需 —— tts 关闭时零副作用（不探测本地引擎、不读 pref/quota）
// ---------------------------------------------------------------------------

await test('t18 tts 关闭：决策直接 disabled，不进入引擎探测（不 ping 8092）', () => {
  const cfg = resolveTtsConfig({ tts: { enabled: true } }).config
  const off = planVoiceReplyDecision({ enabled: false, userOpenid: 'U1', replyText: '你好', config: cfg })
  assert.equal(off.action, 'skip')
  assert.equal(off.reason, 'disabled', '关闭必须走 disabled，而不是 user_off/quota')
  // 关闭优先于其它所有跳过条件（空 openid / 本人关闭 / 配额超限 / 空文本）
  const both = planVoiceReplyDecision({ enabled: false, userOpenid: '', pref: { enabled: false }, quota: { over: true }, replyText: '', config: cfg })
  assert.equal(both.reason, 'disabled')
  // 开启时语义不变
  const on = planVoiceReplyDecision({ enabled: true, userOpenid: 'U1', pref: { enabled: true }, replyText: '你好', config: cfg })
  assert.equal(on.action, 'send')
  const userOff = planVoiceReplyDecision({ enabled: true, userOpenid: 'U1', pref: { enabled: false }, replyText: '你好', config: cfg })
  assert.equal(userOff.reason, 'user_off')
  console.log('  关闭→disabled；开启→send / user_off 语义不变')
})

await test('t18 开关注解：voice.tts.enabled 显式优先，缺省沿用 tts.enabled（缺省=关）', () => {
  assert.equal(resolveTtsEnabled({ tts: { enabled: true } }), true)
  assert.equal(resolveTtsEnabled({ tts: { enabled: true }, voice: { tts: { enabled: false } } }), false, 'voice.tts.enabled=false 覆盖')
  assert.equal(resolveTtsEnabled({ voice: { tts: { enabled: true } } }), true, '显式 true 可单独开启')
  assert.equal(resolveTtsEnabled({}), false, '两者都缺省 → 关（沿用旧语义）')
})

await test('t18 接线：planVoiceReply 在探测前守卫，且记 tts_skipped reason=disabled', () => {
  const src = readFileSync(BRIDGE, 'utf8')
  assert.ok(src.includes('const enabled = resolveTtsEnabled(currentSource)'), 'planVoiceReply 必须现取开关')
  assert.ok(src.includes("if (!enabled) return { action: 'skip', reason: 'disabled' }"), '关闭时在读取 pref/quota 之前返回')
  assert.ok(src.includes("log('info', 'tts_skipped'"), '必须记 tts_skipped')
  const guardIdx = src.indexOf("if (!enabled) return { action: 'skip', reason: 'disabled' }")
  const synthIdx = src.indexOf('await synthesizeSpeech({')
  assert.ok(guardIdx > 0 && synthIdx > guardIdx, '守卫必须在 synthesizeSpeech 之前（不探测本地引擎）')
})


if (mock.server) mock.server.close()
console.log(`总共 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) {
  console.log('结果：FAIL')
  process.exit(1)
}
console.log('结果：PASS')
process.exit(0)