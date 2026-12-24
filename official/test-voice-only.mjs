#!/usr/bin/env node
// QQ 官方机器人 · 语音模式「只发语音」离线自测（mock；不联网、不触碰线上进程）。
// 运行：node official\test-voice-only.mjs
// 覆盖（>=10 条）：
//   - tts.onlyVoice 解析 / 每用户 text 覆盖 / state\tts-settings.json 持久化；
//   - /voice text on|off 指令层（成功、非法参数、deps 缺失）；
//   - 只发语音：不出文字、每段一条语音；marker 分段时每段一条语音；
//   - 三级降级 cosyvoice → mimo → sapi；全失败回落文字（绝不静默失声）；
//   - tts_voice_only 日志字段（engine/chars/bytes/fellBackToText/ms）；
//   - onlyVoice=false 时保持旧行为（文字 + 语音）。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  TTS_DEFAULTS,
  createTtsPrefsStore,
  formatTtsStatus,
  resolveTtsConfig,
  synthesizeSpeech,
} from './tts.mjs'
import {
  COMMANDS_VERSION,
  GROUP_DENY_REPLY,
  handleCommand,
  parseCommand,
} from './commands.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const PERSONA = join(HERE, '..', 'persona', 'system-prompt-official.txt')
const ROOT = join(tmpdir(), `qqbot-voice-only-${process.pid}-${Date.now()}`)
mkdirSync(ROOT, { recursive: true })

const MOCK_AUDIO = Buffer.alloc(2048, 7)
const TEST_TOKEN = 'test-token-not-real'
const MIMO_TEST_KEY = 'sk-test-voice-only'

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
    console.log(`FAIL ${label}\n     ${error?.stack || error}`)
  }
}

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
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
// mock：同一端口扮演 问答模型 / 本地 CosyVoice / MiMo TTS / QQ API
// ---------------------------------------------------------------------------
const mock = {
  server: null,
  port: 0,
  modelRequests: [],
  ttsRequests: [],
  localRequests: [],
  apiRequests: [],
  reply: '本鱼今天也吃了两碗白饭啦。',
  localStatus: 200,
  ttsStatus: 200,
  modelStatus: 200,
}

function startMockServer() {
  mock.server = http.createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch { body = null }
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      if (url.pathname.endsWith('/audio/speech')) {
        mock.localRequests.push({ path: url.pathname, body })
        if (mock.localStatus !== 200) {
          response.writeHead(mock.localStatus, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'mock local tts error' } }))
          return
        }
        response.writeHead(200, { 'content-type': 'audio/mpeg' })
        response.end(MOCK_AUDIO)
        return
      }
      if (url.pathname.endsWith('/chat/completions')) {
        if (body && typeof body === 'object' && body.audio) {
          mock.ttsRequests.push({ path: url.pathname, body })
          if (mock.ttsStatus !== 200) {
            response.writeHead(mock.ttsStatus, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: { message: 'mock tts error' } }))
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
                audio: { id: 'audio-1', data: MOCK_AUDIO.toString('base64'), expires_at: null, transcript: null },
              },
            }],
            usage: { total_tokens: 25 },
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
        response.end(JSON.stringify({ file_uuid: 'mock-file-uuid', file_info: 'MOCK_FILE_INFO', ttl: 86400 }))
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
  mock.localRequests = []
  mock.apiRequests = []
  mock.reply = '本鱼今天也吃了两碗白饭啦。'
  mock.localStatus = 200
  mock.ttsStatus = 200
  mock.modelStatus = 200
  Object.assign(mock, overrides)
}

const mediaMessages = () => mock.apiRequests.filter((item) => item.body?.msg_type === 7)
const textMessages = () => mock.apiRequests.filter((item) => item.body?.msg_type === 0)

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
      chain: ['cosyvoice', 'mimo', 'sapi'],
      onlyVoice: true,
      mimoTimeoutMs: 8000,
      local: {
        baseURL: `http://127.0.0.1:${mock.port}`,
        voice: '_default',
        speed: 1.0,
        instruct: '',
        seed: 0,
        timeoutMs: 8000,
      },
      sapi: { enabled: false, voice: 'Huihui', timeoutMs: 5000, mp3Helper: '', python: '' },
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
    replySplit: {
      enabled: true,
      scope: 'cloud',
      mode: 'marker',
      markerOpen: '<',
      markerClose: '>',
      maxLen: 60,
      maxParts: 4,
      minPartChars: 0,
      delayMinMs: 0,
      delayMaxMs: 0,
    },
    nativeWeb: { enabled: false },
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
    data: { id: msgId, content: text, timestamp: '2026-10-23T11:00:00+08:00', author: { user_openid: openid } },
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
      try { out.push(JSON.parse(line)) } catch { /* 忽略半行 */ }
    }
  }
  return out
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
    MIMO_API_KEY: MIMO_TEST_KEY,
  }
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE], { cwd: HERE, windowsHide: true, env })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, 40000)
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

// /voice 指令 harness
function voiceCtx({ text = '/voice', channel = 'c2c', deps = {}, openid = 'USER_A' } = {}) {
  return {
    text,
    parsed: parseCommand(text),
    openid,
    channel,
    groupOpenid: channel === 'group' ? 'GROUP_A' : '',
    contextKey: channel === 'group' ? 'group:GROUP_A:USER_A' : openid,
    runtime: {},
    auth: { isOwner: false, isAllowed: false, claimEnabled: false, canBootstrapOwner: false, isGroupAdmin: false },
    deps: { redact: (value) => value, logEvent: () => {}, ...deps },
  }
}

function makeVoiceDeps(overrides = {}) {
  const calls = { enabled: [], text: [] }
  const deps = {
    ttsStatusText: () => '语音状态：mock',
    ttsVoiceListText: () => '音色清单：mock',
    ttsSetEnabled: (enabled) => { calls.enabled.push(enabled); return true },
    ttsSetText: (text) => { calls.text.push(text); return true },
    ...overrides,
  }
  return { deps, calls }
}

// ---------------------------------------------------------------------------
// 开始
// ---------------------------------------------------------------------------
await startMockServer()

console.log('== 1. tts 纯函数（onlyVoice / prefs / status） ==')

await test('resolveTtsConfig：onlyVoice 默认 false（兼容旧配置）', () => {
  const { config } = resolveTtsConfig({ tts: { enabled: true } })
  assert.equal(config.onlyVoice, false)
  assert.equal(TTS_DEFAULTS.onlyVoice, false)
})

await test('resolveTtsConfig：onlyVoice=true 解析；非法值回落并 warning', () => {
  assert.equal(resolveTtsConfig({ tts: { onlyVoice: true } }).config.onlyVoice, true)
  const bad = resolveTtsConfig({ tts: { onlyVoice: 'yes' } })
  assert.equal(bad.config.onlyVoice, false)
  assert.ok(bad.warnings.some((item) => item.includes('tts.onlyVoice')))
})

await test('prefs store：text 默认未设置；setText 持久化到 tts-settings.json', () => {
  const dir = nextDir('prefs')
  const file = join(dir, 'tts-settings.json')
  const store = createTtsPrefsStore({
    stateDir: dir,
    readJson: (path) => (existsSync(path) ? readJson(path) : null),
    writeJson: (path, value) => { writeJson(path, value); return true },
  })
  assert.equal(store.snapshot('USER_A').textSet, false)
  assert.equal(store.snapshot('USER_A').text, false)
  assert.equal(store.setText('USER_A', true), true)
  const saved = readJson(file)
  assert.equal(saved.users.USER_A.text, true)
  assert.equal(store.snapshot('USER_A').text, true)
  assert.equal(store.snapshot('USER_A').textSet, true)
  store.setText('USER_A', false)
  assert.equal(readJson(file).users.USER_A.text, false)
})

await test('formatTtsStatus：默认显示「模式=只发语音」；/voice text on 后显示「语音+文字」', () => {
  const only = formatTtsStatus({
    config: { ...TTS_DEFAULTS, enabled: true, onlyVoice: true },
    pref: { enabled: true, textSet: false, text: false },
    quota: { used: 0, unlimited: true },
  })
  assert.ok(only.includes('模式=只发语音'), only)
  const both = formatTtsStatus({
    config: { ...TTS_DEFAULTS, enabled: true, onlyVoice: true },
    pref: { enabled: true, textSet: true, text: true },
    quota: { used: 0, unlimited: true },
  })
  assert.ok(both.includes('模式=语音+文字'), both)
})

await test('synthesizeSpeech：三级全失败时错误带 attempts（cosyvoice→mimo→sapi）', async () => {
  const failure = {
    ok: false,
    status: 500,
    headers: { get: () => 'application/json' },
    text: async () => 'boom',
    arrayBuffer: async () => Buffer.alloc(0),
  }
  await assert.rejects(
    synthesizeSpeech({
      apiKey: MIMO_TEST_KEY,
      config: {
        ...TTS_DEFAULTS,
        enabled: true,
        chain: ['cosyvoice', 'mimo', 'sapi'],
        local: { ...TTS_DEFAULTS.local, baseURL: 'http://127.0.0.1:9' },
        sapi: { ...TTS_DEFAULTS.sapi, enabled: true },
      },
      text: '吃白饭',
      fetchImpl: async () => failure,
      sapiImpl: async () => { throw new Error('sapi boom') },
    }),
    (error) => {
      assert.ok(Array.isArray(error.attempts), '缺少 attempts')
      assert.deepEqual(error.attempts.map((item) => item.engine), ['cosyvoice', 'mimo', 'sapi'])
      return true
    },
  )
})

console.log('== 2. /voice text 指令层 ==')

await test(`指令版本/注册：commands v/${COMMANDS_VERSION}；/voice text 可解析`, () => {
  assert.equal(COMMANDS_VERSION, '1.15.0')
  const voice = parseCommand('/voice text on')
  assert.equal(voice.name, 'voice')
  assert.deepEqual(voice.args, ['text', 'on'])
})

await test('/voice text on：调 deps.ttsSetText(true) 并回执 text=on', async () => {
  const { deps, calls } = makeVoiceDeps()
  const result = await handleCommand(voiceCtx({ text: '/voice text on', deps }))
  assert.deepEqual(calls.text, [true])
  assert.ok(result.reply.includes('text=on'), result.reply)
  assert.ok(result.reply.includes('同时发文字'), result.reply)
})

await test('/voice text off：调 deps.ttsSetText(false) 并回执只发语音', async () => {
  const { deps, calls } = makeVoiceDeps()
  const result = await handleCommand(voiceCtx({ text: '/voice text off', deps }))
  assert.deepEqual(calls.text, [false])
  assert.ok(result.reply.includes('text=off'), result.reply)
  assert.ok(result.reply.includes('只发语音'), result.reply)
})

await test('/voice text 非法参数 → 用法；deps 缺失 → 容错文案', async () => {
  const bad = await handleCommand(voiceCtx({ text: '/voice text 乱写', deps: makeVoiceDeps().deps }))
  assert.ok(bad.reply.includes('用法：/voice text on|off'), bad.reply)
  const missing = await handleCommand(voiceCtx({
    text: '/voice text on',
    deps: { ttsStatusText: () => '语音状态：mock' },
  }))
  assert.ok(missing.reply.includes('未接入'), missing.reply)
})

await test('群内改 /voice text 需管理权限（普通成员被拒）', async () => {
  const { deps } = makeVoiceDeps()
  const result = await handleCommand(voiceCtx({ text: '/voice text on', channel: 'group', deps }))
  assert.equal(result.reply, GROUP_DENY_REPLY)
})

console.log('== 3. E2E：语音模式只发语音 / 降级 / 回落 ==')

await test('E2E 只发语音：/voice on 后聊天 → 0 条文字 + 1 条语音；tts_voice_only(engine=cosyvoice)', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'voice-only-local',
    events: [c2cEvent({ text: '/voice on', msgId: 'M1' }), c2cEvent({ text: '今天吃啥', msgId: 'M2' })],
  })
  assertChildOk(run, 'voice-only-local')
  assert.equal(mock.localRequests.length, 1, '应走本地 CosyVoice')
  assert.equal(mock.ttsRequests.length, 0, '本地成功后不应再请求 MiMo')
  assert.equal(mediaMessages().length, 1, '应发 1 条语音')
  const chatTexts = textMessages().filter((item) => item.body.msg_id === 'M2')
  assert.equal(chatTexts.length, 0, '语音模式不应先发文字')
  const log = run.logs.find((item) => item.event === 'tts_voice_only' && item.fellBackToText === false)
  assert.ok(log, '缺少 tts_voice_only 成功日志')
  assert.equal(log.engine, 'cosyvoice')
  assert.ok(log.chars > 0 && log.chars <= Array.from(mock.reply).length, `chars=${log.chars}`)
  assert.equal(log.bytes, MOCK_AUDIO.length)
  assert.equal(typeof log.ms, 'number')
})

await test('E2E 二级降级：本地 500 → MiMo 成功，仍只发语音（engine=mimo）', async () => {
  resetMock({ localStatus: 500 })
  const run = await runSelftest({
    name: 'voice-only-mimo',
    events: [c2cEvent({ text: '/voice on', msgId: 'M1' }), c2cEvent({ text: '今天吃啥', msgId: 'M2' })],
  })
  assertChildOk(run, 'voice-only-mimo')
  assert.equal(mock.localRequests.length, 1)
  assert.equal(mock.ttsRequests.length, 1, '本地失败后应降级 MiMo')
  assert.equal(mediaMessages().length, 1)
  assert.equal(textMessages().filter((item) => item.body.msg_id === 'M2').length, 0)
  const log = run.logs.find((item) => item.event === 'tts_voice_only' && item.fellBackToText === false)
  assert.ok(log)
  assert.equal(log.engine, 'mimo')
})

await test('E2E 三级全失败：回落文字（fellBackToText=true），不静默失声', async () => {
  resetMock({ localStatus: 500, ttsStatus: 500 })
  const run = await runSelftest({
    name: 'voice-only-fallback-text',
    events: [c2cEvent({ text: '/voice on', msgId: 'M1' }), c2cEvent({ text: '今天吃啥', msgId: 'M2' })],
  })
  assertChildOk(run, 'voice-only-fallback-text')
  assert.equal(mediaMessages().length, 0, '全失败不应发语音')
  const chatTexts = textMessages().filter((item) => item.body.msg_id === 'M2')
  assert.equal(chatTexts.length, 1, '全失败必须回落文字')
  assert.ok(String(chatTexts[0].body.content).includes('白饭'))
  const log = run.logs.find((item) => item.event === 'tts_voice_only' && item.fellBackToText === true)
  assert.ok(log, '缺少回落日志')
  assert.equal(log.bytes, 0)
  assert.ok(String(log.engine).includes('cosyvoice'))
  assert.ok(String(log.engine).includes('mimo'))
})

await test('E2E /voice text on：恢复文字 + 语音（tts_voice_only 不出现）', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'voice-text-on',
    events: [
      c2cEvent({ text: '/voice on', msgId: 'M1' }),
      c2cEvent({ text: '/voice text on', msgId: 'M2' }),
      c2cEvent({ text: '今天吃啥', msgId: 'M3' }),
    ],
  })
  assertChildOk(run, 'voice-text-on')
  const prefs = readJson(join(run.stateDir, 'tts-settings.json'))
  assert.equal(prefs.users.USER_A.text, true)
  assert.equal(mediaMessages().length, 1)
  assert.equal(textMessages().filter((item) => item.body.msg_id === 'M3').length, 1)
  assert.ok(!run.logs.some((item) => item.event === 'tts_voice_only'), '文字+语音模式不应记 tts_voice_only')
})

await test('E2E marker 分段：2 段 → 2 条语音、0 条文字，msg_seq 递增', async () => {
  resetMock({ reply: '<本鱼今天吃白饭啦><老大也要好好吃饭>' })
  const run = await runSelftest({
    name: 'voice-only-marker',
    events: [c2cEvent({ text: '/voice on', msgId: 'M1' }), c2cEvent({ text: '今天吃啥', msgId: 'M2' })],
  })
  assertChildOk(run, 'voice-only-marker')
  const media = mediaMessages()
  assert.equal(media.length, 2, '每段应各一条语音')
  assert.equal(textMessages().filter((item) => item.body.msg_id === 'M2').length, 0)
  assert.ok(media[1].body.msg_seq > media[0].body.msg_seq, '语音 msg_seq 应递增')
  const logs = run.logs.filter((item) => item.event === 'tts_voice_only' && item.fellBackToText === false)
  assert.equal(logs.length, 2)
})

await test('E2E onlyVoice=false：保持旧行为（文字 + 语音）', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'legacy-text-plus-voice',
    config: { tts: { onlyVoice: false } },
    events: [c2cEvent({ text: '/voice on', msgId: 'M1' }), c2cEvent({ text: '今天吃啥', msgId: 'M2' })],
  })
  assertChildOk(run, 'legacy-text-plus-voice')
  assert.equal(mediaMessages().length, 1)
  assert.equal(textMessages().filter((item) => item.body.msg_id === 'M2').length, 1)
  assert.ok(!run.logs.some((item) => item.event === 'tts_voice_only'))
})

// 收尾
try { mock.server?.close() } catch { /* ignore */ }
try { rmSync(ROOT, { recursive: true, force: true }) } catch { /* ignore */ }

console.log(`\n结果：${failed === 0 ? 'PASS' : 'FAIL'}（通过 ${passed} / 失败 ${failed} / 共 ${caseNo}）`)
if (failed > 0) process.exit(1)
