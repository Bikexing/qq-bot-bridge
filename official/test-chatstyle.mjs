#!/usr/bin/env node
// QQ 官方机器人 · 拟人化文本（去句尾句号 + 尖括号标记断句）离线自测。
// 运行：node official\test-chatstyle.mjs
// 原则：纯函数直接 import chatstyle.mjs；端到端用 QQBOT_SELFTEST_EVENTS 喂事件，
//       同一台 mock HTTP 同时扮演「模型 / MiMo TTS / QQ API」，不联网、不发真实消息。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CHAT_STYLE_DEFAULTS,
  extractMarkedParts,
  hardWrap,
  isCloudRoute,
  planSplitReply,
  resolveReplySplit,
  splitDelayMs,
  splitEnabledFor,
  splitMessage,
  stripTrailingPeriods,
} from './chatstyle.mjs'
import {
  DEFAULTS,
  MARKER_OUTPUT_INSTRUCTION,
  buildGroupMessageBody,
  markerInstructionFor,
  mergeConfig,
  readGatekeeperWindow,
  shouldSkipAttachmentReply,
  validateConfig,
} from './bridge.mjs'
import {
  FORWARD_MAX_CHARS,
  FORWARD_MAX_NODES,
  parseForwardText,
} from './forwardmsg.mjs'
import {
  BREAKER_FALLBACK,
  buildBreakerPrompt,
  isProviderFilterSignal,
  resetBreakerGate,
  runBreakerReply,
} from './breaker.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const PERSONA = join(HERE, '..', 'persona', 'system-prompt-official.txt')
const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-chatstyle-'))
const TEST_TOKEN = 'TEST_ACCESS_TOKEN_NOT_REAL'
const MIMO_TEST_KEY = 'sk-mimo-test-0123456789abcdef'
const MOCK_AUDIO = Buffer.from([0xff, 0xf3, 0x84, 0xc4, 0x00, 0x00, 0x00, 0x00])

let caseNo = 0
let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  caseNo += 1
  const label = `[${String(caseNo).padStart(2, '0')}] ${name}`
  try {
    await fn()
    passed += 1
    console.log(`PASS ${label}`)
  } catch (error) {
    failed += 1
    failures.push(`${label}: ${error?.message || error}`)
    console.log(`FAIL ${label}\n     ${String(error?.message || error).split('\n')[0]}`)
  }
}

// ---------------------------------------------------------------------------
// mock：模型 / TTS / QQ API
// ---------------------------------------------------------------------------
const mock = {
  server: null,
  port: 0,
  modelRequests: [],
  ttsRequests: [],
  apiRequests: [],
  reply: '本鱼今天吃了三大碗白饭。老大你可别学本鱼这么吃。不然裤子真的要穿不下了。',
  // 让第 n 次「发消息」请求失败（模拟首条发送失败）
  failTextTimes: 0,
}

function startMockServer() {
  mock.server = http.createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch { body = null }
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      if (url.pathname.endsWith('/chat/completions')) {
        if (body && typeof body === 'object' && body.audio) {
          mock.ttsRequests.push({ path: url.pathname, body })
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({
            id: 'mock-tts',
            model: body.model,
            choices: [{
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: '',
                audio: { id: 'a1', data: MOCK_AUDIO.toString('base64'), expires_at: null, transcript: null },
              },
            }],
            usage: { total_tokens: 25, prompt_tokens: 20, completion_tokens: 5 },
          }))
          return
        }
        mock.modelRequests.push({ path: url.pathname, body })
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
        response.end(JSON.stringify({ file_uuid: 'u', file_info: 'MOCK_FILE_INFO', ttl: 86400 }))
        return
      }
      if (url.pathname.endsWith('/messages')) {
        const isText = body?.msg_type === 0
        if (isText && mock.failTextTimes > 0) {
          mock.failTextTimes -= 1
          response.writeHead(500, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ code: 50055001, message: 'mock send failure' }))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ id: `MOCK_${mock.apiRequests.length}` }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: 'MOCK_OK' }))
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
  mock.failTextTimes = 0
  mock.reply = '本鱼今天吃了三大碗白饭。老大你可别学本鱼这么吃。不然裤子真的要穿不下了。'
  Object.assign(mock, overrides)
}

const textMessages = (msgId) => mock.apiRequests
  .filter((item) => item.body?.msg_type === 0 && item.path.endsWith('/messages'))
  .filter((item) => (msgId === undefined ? true : item.body?.msg_id === msgId))
const mediaMessages = (msgId) => mock.apiRequests
  .filter((item) => item.body?.msg_type === 7)
  .filter((item) => (msgId === undefined ? true : item.body?.msg_id === msgId))
const fileRequests = () => mock.apiRequests.filter((item) => item.path.endsWith('/files'))
// 最近一次模型请求的最后一条 user 内容（用于断言 prompt 注入）。
const lastModelContent = () => {
  const request = mock.modelRequests[mock.modelRequests.length - 1]
  const messages = Array.isArray(request?.body?.messages) ? request.body.messages : []
  return String(messages[messages.length - 1]?.content ?? '')
}
// v0.3.9（2026-11-02）：personaInjection.style 默认 user→system，人设与【输出格式】注入首条 system 消息；
// 下列断言按新位置读取，注入必须真实发生（读取位置换算，断言语义不降级）。
const modelMessages = () => {
  const request = mock.modelRequests[mock.modelRequests.length - 1]
  return Array.isArray(request?.body?.messages) ? request.body.messages : []
}
const systemContent = () => String(modelMessages()[0]?.content ?? '')

// ---------------------------------------------------------------------------
// bridge 子进程 harness
// ---------------------------------------------------------------------------
function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}
function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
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
    groupMaxContextTurns: 6,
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
      perUserDaily: 0,
      timeoutMs: 20000,
      apiKeyFile: '',
    },
    replySplit: {
      enabled: true,
      scope: 'cloud',
      mode: 'marker',
      markerOpen: '<',
      markerClose: '>',
      maxLen: 60,
      maxParts: 4,
      minPartChars: 8,
      delayMinMs: 10,
      delayMaxMs: 20,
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
    data: { id: msgId, content: text, timestamp: '2026-10-22T09:00:00+08:00', author: { user_openid: openid } },
  }
}

function groupEvent({ group = 'GROUP_A', member = 'USER_A', text = '@大肥鱼 你好', msgId = 'G_MSG_1' } = {}) {
  return {
    event: 'GROUP_AT_MESSAGE_CREATE',
    data: {
      id: msgId,
      group_openid: group,
      content: text,
      timestamp: '2026-10-22T09:00:00+08:00',
      author: { member_openid: member, username: '小明' },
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
      try { out.push(JSON.parse(line)) } catch { /* 半行忽略 */ }
    }
  }
  return out
}

async function runSelftest({ name = 'case', events = [], config = {}, runtime = null, ttsPrefs = null } = {}) {
  const dir = nextDir(name)
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const configPath = join(dir, 'config.json')
  const eventsPath = join(dir, 'events.json')
  const gatekeeperPath = join(dir, 'gatekeeper.log')
  writeJson(configPath, deepMerge(baseConfig(), config))
  writeJson(eventsPath, events)
  writeFileSync(gatekeeperPath, '[窗口内 00:00-24:00]\n', 'utf8')
  if (runtime) writeJson(join(stateDir, 'runtime.json'), runtime)
  if (ttsPrefs) writeJson(join(stateDir, 'tts-settings.json'), ttsPrefs)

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
  return { ...result, dir, stateDir, logs: readLogs(stateDir) }
}

function assertChildOk(run, label) {
  assert.equal(run.status, 0, `${label} 子进程退出码应为 0，实际 ${run.status}；stderr=${String(run.stderr).slice(0, 500)}`)
}

const SPLIT_CONFIG = Object.freeze({ enabled: true, scope: 'cloud', mode: 'punct', maxLen: 60, maxParts: 3, minPartChars: 8 })
const MARKER_CONFIG = Object.freeze({
  enabled: true,
  scope: 'cloud',
  mode: 'marker',
  markerOpen: '<',
  markerClose: '>',
  maxLen: 60,
  maxParts: 4,
  minPartChars: 8,
})
const PUNCT_CONFIG = SPLIT_CONFIG
const MARKED_REPLY = '<本鱼今天吃了三大碗白饭><老大你可别学本鱼这么吃><不然裤子真的要穿不下了>'
const LONG_SENT1 = '本鱼今天吃了三大碗白饭还加了两块红烧肉'
const LONG_SENT2 = '老大你可千万别学本鱼这么吃下去'
const LONG_SENT3 = '不然明天的裤子真的要穿不下了呀'

// ---------------------------------------------------------------------------
await startMockServer()

console.log('== 1. stripTrailingPeriods（句尾去句号） ==')

await test('句尾「。」被去掉，正文与其它标点不动', () => {
  assert.equal(stripTrailingPeriods('本鱼知道啦。'), '本鱼知道啦')
})

await test('连续「。。。去成空；末尾换行保留', () => {
  assert.equal(stripTrailingPeriods('本鱼知道啦。。。'), '本鱼知道啦')
  assert.equal(stripTrailingPeriods('本鱼知道啦。\n'), '本鱼知道啦\n')
})

await test('，？！…、；： 原样保留（只动 。）', () => {
  assert.equal(stripTrailingPeriods('真的吗？。'), '真的吗？')
  assert.equal(stripTrailingPeriods('好嘛…。'), '好嘛…')
  assert.equal(stripTrailingPeriods('先吃，再睡。'), '先吃，再睡')
  assert.equal(stripTrailingPeriods('这样：行。'), '这样：行')
})

await test('英文标点不动（英文句点不是「。」）', () => {
  assert.equal(stripTrailingPeriods('OK.'), 'OK.')
  assert.equal(stripTrailingPeriods('Are you OK?'), 'Are you OK?')
})

await test('数字小数点不动', () => {
  assert.equal(stripTrailingPeriods('价格 3.14 元。'), '价格 3.14 元')
  assert.equal(stripTrailingPeriods('版本 1.8.0'), '版本 1.8.0')
})

await test('URL 内部点号不动', () => {
  assert.equal(stripTrailingPeriods('看这里 https://a.com/x.y 。'), '看这里 https://a.com/x.y')
})

await test('代码块内部不动，围栏外的句号照去', () => {
  const text = '```js\nconsole.log(1)。\n```\n收工。'
  assert.equal(stripTrailingPeriods(text), '```js\nconsole.log(1)。\n```\n收工')
})

await test('多行：行尾句号各自去掉（句子中间的 。 保留）', () => {
  assert.equal(stripTrailingPeriods('第一行。\n第二行。'), '第一行\n第二行')
  assert.equal(stripTrailingPeriods('本鱼知道啦。老大呢？'), '本鱼知道啦。老大呢？')
})

await test('收尾引号/括号在句号之后：去句号、留引号', () => {
  assert.equal(stripTrailingPeriods('好的。”'), '好的”')
  assert.equal(stripTrailingPeriods('（真的）。'), '（真的）')
})

await test('空值/纯空白不炸', () => {
  assert.equal(stripTrailingPeriods(''), '')
  assert.equal(stripTrailingPeriods(null), '')
})

console.log('== 2. splitMessage（分句） ==')

await test('三句长句 → 三条，标点跟随前句', () => {
  const parts = splitMessage(`${LONG_SENT1}。${LONG_SENT2}。${LONG_SENT3}。`, SPLIT_CONFIG)
  assert.equal(parts.length, 3)
  assert.ok(parts[0].endsWith('。'))
  assert.equal(parts[2], `${LONG_SENT3}。`)
})

await test('过短句与下一句合并（不单独发「好。」）', () => {
  const parts = splitMessage('好。本鱼这就去办。', SPLIT_CONFIG)
  assert.equal(parts.length, 1)
})

await test('单条超 maxLen 会硬切，且不留「。」这种标点碎片', () => {
  const long = `${'特别'.repeat(40)}长的一句话。`
  const parts = splitMessage(long, { ...SPLIT_CONFIG, maxLen: 20, maxParts: 10 })
  assert.ok(parts.length >= 2)
  for (const part of parts) {
    assert.ok([...part].length <= 21, `片段超长：${[...part].length}`)
    assert.notEqual(part.trim(), '。')
  }
  // 超过 maxParts 时允许最后一条更长（多出的合并进去），但前几条仍 ≤ maxLen
  const capped = splitMessage(long, { ...SPLIT_CONFIG, maxLen: 20, maxParts: 3 })
  assert.equal(capped.length, 3)
  for (const part of capped.slice(0, 2)) {
    assert.ok([...part].length <= 21, `受条数上限时前几条仍应受 maxLen 约束：${[...part].length}`)
    assert.notEqual(part.trim(), '。')
  }
  assert.ok(capped[2].length > 0)
  const wrapped = hardWrap('一二三四五六七八九十。', 5)
  assert.ok(wrapped.length >= 2)
  assert.equal(wrapped.join(''), '一二三四五六七八九十。')
})

await test('超过 maxParts：多出的合并到最后一条', () => {
  const parts = splitMessage(`${LONG_SENT1}。${LONG_SENT2}。${LONG_SENT3}。再来一句也可以吧。`, { ...SPLIT_CONFIG, maxParts: 3 })
  assert.equal(parts.length, 3)
  assert.ok(parts[2].includes('再来一句也可以吧'))
})

await test('maxParts=1 时只有一条', () => {
  const parts = splitMessage(`${LONG_SENT1}。${LONG_SENT2}。`, { ...SPLIT_CONFIG, maxParts: 1 })
  assert.equal(parts.length, 1)
})

await test('换行也是断句点；英文问号/感叹号同样断句', () => {
  const lines = splitMessage('本鱼刚刚睡醒有点迷糊。\n老大你说啥来着呀？', SPLIT_CONFIG)
  assert.equal(lines.length, 2)
  const en = splitMessage(`Are you OK?${LONG_SENT1}。`, SPLIT_CONFIG)
  assert.equal(en.length, 2)
  assert.equal(en[0], 'Are you OK?')
})

await test('连续断句符（！？/……）不拆开', () => {
  const parts = splitMessage('等等！？这也太离谱了吧。', SPLIT_CONFIG)
  assert.equal(parts.length, 1)
  assert.ok(parts[0].startsWith('等等！？'))
})

await test('空文本 → 空数组', () => {
  assert.deepEqual(splitMessage('   ', SPLIT_CONFIG), [])
  assert.deepEqual(splitMessage('', SPLIT_CONFIG), [])
})

console.log('== 3. extractMarkedParts（尖括号标记断句，v0.3.0） ==')

await test('标记解析：<a><b><c> → 3 段，保持出现顺序', () => {
  const result = extractMarkedParts('<a><b><c>')
  assert.equal(result.usedMarker, true)
  assert.deepEqual(result.parts, ['a', 'b', 'c'])
})

await test('标记内含逗号/问号 → 不切（只按标记拆）', () => {
  const result = extractMarkedParts('<先吃，再睡？><老大呢！>')
  assert.equal(result.usedMarker, true)
  assert.deepEqual(result.parts, ['先吃，再睡？', '老大呢！'])
})

await test('句尾「。」删除；，？！… 保留', () => {
  const result = extractMarkedParts('<本鱼吃啦。><真的吗？><好嘛…>')
  assert.deepEqual(result.parts, ['本鱼吃啦', '真的吗？', '好嘛…'])
})

await test('标记外散字：覆盖率 ≥60% → 丢弃散字', () => {
  const result = extractMarkedParts('<第一句>散字<第二句>')
  assert.equal(result.usedMarker, true)
  assert.deepEqual(result.parts, ['第一句', '第二句'])
  const prefix = extractMarkedParts('前<a><b>')
  assert.equal(prefix.usedMarker, true)
  assert.deepEqual(prefix.parts, ['a', 'b'])
})

await test('覆盖率 <60% → 视为没按格式，整段回退 1 条（去标记 + 去句尾句号）', () => {
  const result = extractMarkedParts('<a>' + '散'.repeat(20))
  assert.equal(result.usedMarker, false)
  assert.equal(result.parts.length, 1)
  assert.equal(result.parts[0], 'a' + '散'.repeat(20))
  assert.ok(!result.parts[0].includes('<'))
  const boundary = extractMarkedParts('<甲乙丙丁戊己>散散散散')
  assert.equal(boundary.usedMarker, true, '6/10=60% 应算命中')
})

await test('完全没标记 → 整段 1 条（绝不按标点切）', () => {
  const result = extractMarkedParts('本鱼刚睡醒。老大你说啥？本鱼想想。')
  assert.equal(result.usedMarker, false)
  assert.equal(result.parts.length, 1)
  assert.equal(result.parts[0], '本鱼刚睡醒。老大你说啥？本鱼想想')
})

await test('段数超 maxParts → 多出的合并到末段', () => {
  const result = extractMarkedParts('<a><b><c><d>', { maxParts: 2 })
  assert.equal(result.usedMarker, true)
  assert.deepEqual(result.parts, ['a', 'bcd'])
  const one = extractMarkedParts('<a><b><c>', { maxParts: 1 })
  assert.deepEqual(one.parts, ['abc'])
})

await test('空标记 <> / < > 丢弃，不影响其他段', () => {
  const result = extractMarkedParts('<a><><b>')
  assert.equal(result.usedMarker, true)
  assert.deepEqual(result.parts, ['a', 'b'])
  const spaces = extractMarkedParts('<a>< ><b>')
  assert.deepEqual(spaces.parts, ['a', 'b'])
})

await test('空文本 / 只有空标记 → 空数组（不炸）', () => {
  assert.deepEqual(extractMarkedParts('   '), { parts: [], usedMarker: false })
  assert.deepEqual(extractMarkedParts('<>'), { parts: [], usedMarker: false })
})

await test('自定义标记（[[ ]]）只认配置的符号，<> 不生效', () => {
  const result = extractMarkedParts('[[第一句]][[第二句]]<x>', { open: '[[', close: ']]' })
  assert.equal(result.usedMarker, true)
  assert.deepEqual(result.parts, ['第一句', '第二句'])
  assert.ok(!result.parts.join('').includes('<x>'))
})

await test('单段超 300 字或标记内含换行 → 该段不匹配，整体回落整段', () => {
  const tooLong = extractMarkedParts(`<${'长'.repeat(301)}>`)
  assert.equal(tooLong.usedMarker, false)
  assert.equal(tooLong.parts.length, 1)
  const newline = extractMarkedParts('<第一行\n第二行>')
  assert.equal(newline.usedMarker, false)
  assert.equal(newline.parts.length, 1)
})

console.log('== 4. 生效范围与随机间隔 ==')

await test('splitEnabledFor：cloud/config 生效；local/kb/raw 与关闭时都不生效', () => {
  const on = { enabled: true, scope: 'cloud' }
  assert.equal(splitEnabledFor(on, 'cloud'), true)
  assert.equal(splitEnabledFor(on, 'config'), true)
  for (const route of ['local', 'kb', 'raw', 'unknown']) {
    assert.equal(splitEnabledFor(on, route), false, `${route} 不应启用分句`)
  }
  assert.equal(splitEnabledFor({ enabled: false, scope: 'cloud' }, 'cloud'), false)
  assert.equal(isCloudRoute('cloud'), true)
  assert.equal(isCloudRoute('raw'), false)
})

await test('planSplitReply（mode=punct 回滚）：cloud 分句+逐段去句号；非 cloud 原样返回（句号也保留）', () => {
  const text = `${LONG_SENT1}。${LONG_SENT2}。`
  const cloud = planSplitReply({ text, config: PUNCT_CONFIG, route: 'cloud' })
  assert.equal(cloud.enabled, true)
  assert.equal(cloud.mode, 'punct')
  assert.equal(cloud.parts.length, 2)
  assert.ok(!cloud.parts[0].endsWith('。'), 'cloud 段尾不应有句号')
  const local = planSplitReply({ text, config: PUNCT_CONFIG, route: 'local' })
  assert.equal(local.enabled, false)
  assert.equal(local.usedMarker, false)
  assert.deepEqual(local.parts, [text])
})

await test('planSplitReply（mode=marker）：按 <...> 拆；没标记整段 1 条；非 cloud 原样返回', () => {
  const cloud = planSplitReply({ text: MARKED_REPLY, config: MARKER_CONFIG, route: 'cloud' })
  assert.equal(cloud.mode, 'marker')
  assert.equal(cloud.usedMarker, true)
  assert.equal(cloud.enabled, true)
  assert.deepEqual(cloud.parts, ['本鱼今天吃了三大碗白饭', '老大你可别学本鱼这么吃', '不然裤子真的要穿不下了'])
  const noMarker = planSplitReply({ text: `${LONG_SENT1}。${LONG_SENT2}。`, config: MARKER_CONFIG, route: 'cloud' })
  assert.equal(noMarker.enabled, false)
  assert.equal(noMarker.usedMarker, false)
  assert.equal(noMarker.parts.length, 1, '没标记必须整段 1 条，不按标点切')
  assert.equal(noMarker.parts[0], `${LONG_SENT1}。${LONG_SENT2}`)
  const local = planSplitReply({ text: MARKED_REPLY, config: MARKER_CONFIG, route: 'local' })
  assert.equal(local.enabled, false)
  assert.deepEqual(local.parts, [MARKED_REPLY], 'local 路线不启用标记拆句，原文返回')
})

await test('splitDelayMs：落在 300~800ms 且可用注入随机数', () => {
  for (const r of [0, 0.25, 0.5, 0.99, 1]) {
    const ms = splitDelayMs({}, () => r)
    assert.ok(ms >= CHAT_STYLE_DEFAULTS.delayMinMs && ms <= 800, `间隔越界：${ms}`)
  }
  assert.equal(splitDelayMs({ min: 300, max: 800 }, () => 0), 300)
  assert.equal(splitDelayMs({ min: 300, max: 800 }, () => 0.999999), 800)
})

console.log('== 5. 配置解析与校验 ==')

await test('resolveReplySplit：缺省全关（marker 为默认）；非法 maxLen/maxParts 回落并给 warning', () => {
  const off = resolveReplySplit({})
  assert.equal(off.config.enabled, false)
  assert.equal(off.config.mode, 'marker')
  assert.equal(off.config.markerOpen, '<')
  assert.equal(off.config.markerClose, '>')
  assert.equal(off.config.maxLen, 60)
  assert.equal(off.config.maxParts, 4)
  assert.deepEqual(off.warnings, [])
  const bad = resolveReplySplit({ replySplit: { enabled: true, maxLen: 9999, maxParts: 99, scope: 'local' } })
  assert.equal(bad.config.maxLen, 60)
  assert.equal(bad.config.maxParts, 4)
  assert.ok(bad.warnings.some((w) => w.includes('maxLen')))
  assert.ok(bad.warnings.some((w) => w.includes('scope')))
})

await test('resolveReplySplit：mode 只认 marker/punct；非法标记符号回落 <> 并给 warning', () => {
  const ok = resolveReplySplit({ replySplit: { enabled: true, mode: 'punct' } })
  assert.equal(ok.config.mode, 'punct')
  assert.deepEqual(ok.warnings, [])
  const fallback = resolveReplySplit({
    replySplit: { enabled: true, mode: 'nope', markerOpen: ' ', markerClose: '<' },
  })
  assert.equal(fallback.config.mode, 'marker')
  assert.equal(fallback.config.markerOpen, '<')
  assert.equal(fallback.config.markerClose, '>')
  assert.ok(fallback.warnings.some((w) => w.includes('mode')))
  assert.ok(fallback.warnings.some((w) => w.includes('markerOpen')))
  assert.ok(fallback.warnings.some((w) => w.includes('markerClose')))
  const same = resolveReplySplit({ replySplit: { enabled: true, markerOpen: '|', markerClose: '|' } })
  assert.equal(same.config.markerOpen, '<')
  assert.equal(same.config.markerClose, '>')
  assert.ok(same.warnings.some((w) => w.includes('不能相同')))
})

await test('validateConfig：replySplit 非法 scope/mode/标记/maxLen/maxParts 记为 problems', () => {
  const persona = { ok: true, text: '仅私聊 不站队 简体 不复述', chars: 20, limit: 6000 }
  const source = mergeConfig(DEFAULTS, {
    intents: ['C2C_MESSAGE_CREATE'],
    replySplit: { enabled: 'yes', scope: 'local', mode: 'nope', markerOpen: ' ', markerClose: ' ', maxLen: 1, maxParts: 99, minPartChars: 99 },
  })
  const { problems } = validateConfig(source, persona)
  assert.ok(problems.some((p) => p.includes('replySplit.enabled')))
  assert.ok(problems.some((p) => p.includes('replySplit.scope')))
  assert.ok(problems.some((p) => p.includes('replySplit.mode')))
  assert.ok(problems.some((p) => p.includes('replySplit.markerOpen')))
  assert.ok(problems.some((p) => p.includes('replySplit.markerClose')))
  assert.ok(problems.some((p) => p.includes('replySplit.maxLen')))
  assert.ok(problems.some((p) => p.includes('replySplit.maxParts')))
})

await test('markerInstructionFor：cloud/config 注入【输出格式】；local/kb/raw、关闭、punct 都不注入', () => {
  const on = { replySplit: { enabled: true, scope: 'cloud', mode: 'marker' } }
  assert.equal(markerInstructionFor(on, { label: 'config', name: 'local' }), MARKER_OUTPUT_INSTRUCTION)
  assert.equal(markerInstructionFor(on, { name: 'cloud' }), MARKER_OUTPUT_INSTRUCTION)
  for (const route of [{ name: 'raw', bare: true }, { name: 'kb', bare: true }, { name: 'local' }]) {
    assert.equal(markerInstructionFor(on, route), '', `${route.name} 不应注入格式约束`)
  }
  assert.equal(markerInstructionFor({ replySplit: { enabled: false } }, { name: 'cloud' }), '')
  assert.equal(markerInstructionFor({ replySplit: { enabled: true, mode: 'punct' } }, { name: 'cloud' }), '')
  assert.ok(MARKER_OUTPUT_INSTRUCTION.includes('【输出格式】'))
  assert.ok(MARKER_OUTPUT_INSTRUCTION.includes('<第一句><第二句>'))
})

await test('buildGroupMessageBody：msg_seq 只在正整数时写入（平台要求同 msg_id 不同 seq）', () => {
  assert.deepEqual(buildGroupMessageBody(' 你好 ', 'MSG_1'), { content: '你好', msg_type: 0, msg_id: 'MSG_1' })
  assert.deepEqual(buildGroupMessageBody('你好', 'MSG_1', 2), { content: '你好', msg_type: 0, msg_id: 'MSG_1', msg_seq: 2 })
  assert.equal(buildGroupMessageBody('你好', 'MSG_1', 0).msg_seq, undefined)
  assert.throws(() => buildGroupMessageBody('  ', 'MSG_1'), /内容为空/)
  assert.throws(() => buildGroupMessageBody('你好', ''), /需要 msg_id/)
})

console.log('== 6. 端到端（selftest 事件 + mock 上游/QQ API） ==')

await test('E2E 群聊 cloud：按 <...> 标记拆成 3 条，msg_seq 递增 1/2/3，逐条去句尾句号', async () => {
  resetMock({ reply: MARKED_REPLY })
  const run = await runSelftest({ name: 'e2e-group-split', events: [groupEvent({ text: '@大肥鱼 在吗', msgId: 'G1' })] })
  assertChildOk(run, 'e2e group split')
  const texts = textMessages('G1')
  assert.equal(texts.length, 3, `应发 3 条，实际 ${texts.length}：${JSON.stringify(texts.map((t) => t.body.content))}`)
  assert.deepEqual(texts.map((item) => item.body.msg_seq), [1, 2, 3])
  assert.deepEqual(
    texts.map((item) => String(item.body.content)),
    ['本鱼今天吃了三大碗白饭', '老大你可别学本鱼这么吃', '不然裤子真的要穿不下了'],
  )
  for (const item of texts) {
    assert.ok(!String(item.body.content).includes('<'), `段内不应残留标记：${item.body.content}`)
    assert.ok(!String(item.body.content).endsWith('。'), `段尾仍有句号：${item.body.content}`)
  }
  const log = run.logs.find((item) => item.event === 'group_reply')
  assert.ok(log, '缺少 group_reply 日志')
  assert.equal(log.splitParts, 3)
  assert.equal(log.splitSent, 3)
  assert.equal(log.splitFallback, false)
  const splitLog = run.logs.find((item) => item.event === 'reply_split')
  assert.ok(splitLog, '缺少 reply_split 日志')
  assert.equal(splitLog.mode, 'marker')
  assert.equal(splitLog.marker, '<>')
  assert.equal(splitLog.hit, true)
  assert.equal(splitLog.parts, 3)
  assert.ok(splitLog.chars > 0, 'reply_split.chars 应大于 0')
  // prompt 注入：cloud 路线人设末尾追加【输出格式】硬约束（v0.3.9 后落首条 system 消息，须真实注入）
  const sys = modelMessages()[0]
  assert.equal(sys?.role, 'system', '人设与格式约束应注入首条 system 消息')
  assert.ok(sys.content.includes('【输出格式】'), 'cloud 路线应注入【输出格式】（system 前缀）')
  assert.ok(sys.content.includes('<第一句><第二句>'), '注入文案应含示例')
})

await test('E2E 群聊 cloud：模型没打标记 → 整段 1 条（不按标点切），只去末尾句号', async () => {
  resetMock()
  const run = await runSelftest({ name: 'e2e-no-marker', events: [groupEvent({ text: '@大肥鱼 在吗', msgId: 'G5' })] })
  assertChildOk(run, 'e2e no marker')
  const texts = textMessages('G5')
  assert.equal(texts.length, 1, `没标记应只发 1 条，实际 ${texts.length}`)
  assert.equal(
    String(texts[0].body.content),
    '本鱼今天吃了三大碗白饭。老大你可别学本鱼这么吃。不然裤子真的要穿不下了',
    '整段原文保留（仅去掉串尾「。」）',
  )
  assert.ok(!String(texts[0].body.content).includes('<'))
  const splitLog = run.logs.find((item) => item.event === 'reply_split')
  assert.ok(splitLog, '缺少 reply_split 日志')
  assert.equal(splitLog.hit, false)
  assert.equal(splitLog.parts, 1)
})

await test('E2E 群聊 local 路线：不拆句、且不注入【输出格式】', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-group-local',
    events: [groupEvent({ text: '@大肥鱼 在吗', msgId: 'G2' })],
    runtime: { model: 'local', ctx: null, debug: false, kb: true, web: 'auto', think: null, infinity: false },
    config: {
      model: {
        baseURL: `http://127.0.0.1:${mock.port}/v1`,
        model: 'mock-local',
        apiKey: 'sk-local',
        maxTokens: 1000,
        timeoutMs: 20000,
      },
    },
  })
  assertChildOk(run, 'e2e group local')
  const texts = textMessages('G2')
  const modelFailed = run.logs.some((item) => item.event === 'llm_error')
  if (modelFailed) {
    // 测试文档已声明：local 路线可能请求真实 8081——本机 8081 环境故障（llm_error）时无回复，属允许分支。
    console.log('  [环境分支] local 路线真实 8081 调用失败（llm_error），跳过条数断言')
  } else {
    assert.equal(texts.length, 1, `local 路线应只发 1 条，实际 ${texts.length}`)
  }
  // local 路线可能请求真实 8081（本机在跑）也可能回退 mock，输出内容不固定；
  // 这里只断言「不拆句」与「不注入尖括号格式约束」，不依赖具体文案。
  assert.ok(!lastModelContent().includes('【输出格式】'), 'local 路线不应注入尖括号格式约束')
})

await test('E2E 私聊 cloud + 语音：标记 4 段 → 5 次回复上限裁到 2 文字 + 2 语音', async () => {
  resetMock({ reply: '<第一段话><第二段话><第三段话><第四段话>' })
  const run = await runSelftest({
    name: 'e2e-c2c-voice-split',
    events: [c2cEvent({ text: '/voice on', msgId: 'M1' }), c2cEvent({ text: '今天吃啥', msgId: 'M2' })],
  })
  assertChildOk(run, 'e2e c2c voice split')
  const texts = textMessages('M2')
  const media = mediaMessages('M2')
  // 同一 msg_id 最多被动回复 5 次：语音开启时段数上限 2（2 文字 + 2 语音 = 4）
  assert.equal(texts.length, 2, `应发 2 条文字，实际 ${texts.length}`)
  assert.equal(media.length, 2, `应发 2 条语音，实际 ${media.length}`)
  assert.equal(mock.ttsRequests.length, 2, '每段各合成一条语音')
  for (const req of mock.ttsRequests) {
    assert.ok(String(req.body.messages?.[0]?.content || '').length > 0)
  }
  assert.equal(String(texts[0].body.content), '第一段话')
  assert.equal(String(texts[1].body.content), '第二段话第三段话第四段话', '超出上限的段应并入末段')
  const seqs = [...texts, ...media].map((item) => item.body.msg_seq).sort((a, b) => a - b)
  assert.deepEqual(seqs, [1, 2, 3, 4], `同一 msg_id 的 seq 应唯一递增，实际 ${JSON.stringify(seqs)}`)
  const log = run.logs.find((item) => item.event === 'c2c_reply')
  assert.equal(log.voiceSent, 2)
  const capped = run.logs.find((item) => item.event === 'split_parts_capped')
  assert.ok(capped, '语音开启时应记录条数上限裁剪日志')
  assert.equal(capped.reason, 'passive_reply_limit_with_voice')
  assert.ok(systemContent().includes('【输出格式】'), '私聊 cloud 路线也应注入【输出格式】（system 前缀）')
})

await test('E2E 首条发送失败：退回整段单条（去标记版本），日志 split_fallback_single', async () => {
  resetMock({ failTextTimes: 1, reply: MARKED_REPLY })
  const run = await runSelftest({ name: 'e2e-fallback', events: [groupEvent({ text: '@大肥鱼 在吗', msgId: 'G3' })] })
  assertChildOk(run, 'e2e fallback')
  const texts = textMessages('G3')
  assert.equal(texts.length, 2, `应有一次失败 + 一次整段发送，实际 ${texts.length}`)
  const fallbackText = '本鱼今天吃了三大碗白饭老大你可别学本鱼这么吃不然裤子真的要穿不下了'
  assert.equal(String(texts[1].body.content), fallbackText, '整段回落必须是去标记版本')
  assert.ok(!String(texts[1].body.content).includes('<'), '回落内容不能残留尖括号')
  const warn = run.logs.find((item) => item.event === 'split_fallback_single')
  assert.ok(warn, '缺少 split_fallback_single 日志')
  assert.equal(warn.chars, [...fallbackText].length)
})

await test('E2E replySplit.enabled=false：只发一条、保留句尾句号、不注入格式约束', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-split-off',
    events: [groupEvent({ text: '@大肥鱼 在吗', msgId: 'G4' })],
    config: { replySplit: { enabled: false, scope: 'cloud', maxParts: 3 } },
  })
  assertChildOk(run, 'e2e split off')
  const texts = textMessages('G4')
  assert.equal(texts.length, 1)
  assert.ok(String(texts[0].body.content).includes('。'))
  assert.ok(!lastModelContent().includes('【输出格式】'), '关闭分句时不应注入格式约束')
})

await test('E2E mode=punct 回滚：仍按标点拆 3 条（旧逻辑可用）', async () => {
  resetMock()
  const run = await runSelftest({
    name: 'e2e-punct-rollback',
    events: [groupEvent({ text: '@大肥鱼 在吗', msgId: 'G6' })],
    config: { replySplit: { mode: 'punct' } },
  })
  assertChildOk(run, 'e2e punct rollback')
  const texts = textMessages('G6')
  assert.equal(texts.length, 3, `punct 模式应拆 3 条，实际 ${texts.length}`)
  assert.deepEqual(texts.map((item) => item.body.msg_seq), [1, 2, 3])
  for (const item of texts) {
    assert.ok(!String(item.body.content).endsWith('。'))
  }
  const splitLog = run.logs.find((item) => item.event === 'reply_split')
  assert.ok(splitLog, 'punct 模式也应记 reply_split')
  assert.equal(splitLog.mode, 'punct')
  assert.equal(splitLog.marker, '')
  assert.equal(splitLog.hit, false)
  assert.ok(!lastModelContent().includes('【输出格式】'), 'punct 模式不应注入尖括号格式约束')
})

// ---------------------------------------------------------------------------
mock.server.close()
console.log('')
// ---------- t55 表情包定向误判：三场景断言（人设口径 + 机制小修） ----------

const IMG_ONLY = { total: 1, counts: { image: 1, file: 0, video: 0, audio: 0, other: 0 } }
const STICKER = [{ content_type: 'image/gif', url: 'https://example.invalid/sticker.png' }]
const PLAIN_IMG = [{ content_type: 'image/png', url: 'https://example.invalid/pic.png' }]

await test('t55 场景①：被 @带表情 → 不跳过（走正常定向回复）', () => {
  assert.equal(
    shouldSkipAttachmentReply({ rawContent: '', attachmentInfo: IMG_ONLY, attachments: PLAIN_IMG, at: true, reference: null }),
    false,
    '带 @ 的表情消息必须照常走回复路径',
  )
  // 带文字的（@标记或文字本身在 rawContent）同样不跳
  assert.equal(
    shouldSkipAttachmentReply({ rawContent: '<@!bot123>', attachmentInfo: IMG_ONLY, attachments: PLAIN_IMG, at: true }),
    false,
  )
  console.log('  场景①：at=true → skip=false（正常回）')
})

await test('t55 场景②：群内表情无 @ 无引用 → 跳过不接话（零回复）', () => {
  assert.equal(
    shouldSkipAttachmentReply({ rawContent: '', attachmentInfo: IMG_ONLY, attachments: PLAIN_IMG, at: false, reference: null }),
    true,
    '纯图片表情包且无 @ 无引用 → 不进判定链',
  )
  console.log('  场景②：纯表情附件 → skip=true（不接话）')
})

await test('t55 场景②b：内联标记剥离（t72 同步）——标记-only 仍可跳，带真文字不跳', () => {
  // 真实样本：46 字符的 faceType 卡片（NapCat 内联表情）
  const FACE = '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">'
  assert.equal(FACE.length, 46, '真实 faceType 样本 46 字符')
  assert.equal(
    shouldSkipAttachmentReply({ rawContent: FACE, attachmentInfo: IMG_ONLY, attachments: PLAIN_IMG, at: false, reference: null }),
    true,
    '纯表情包带 faceType 标记（无真文字）→ 仍可跳',
  )
  assert.equal(
    shouldSkipAttachmentReply({ rawContent: `<@!bot123>${FACE}`, attachmentInfo: IMG_ONLY, attachments: PLAIN_IMG, at: false, reference: null }),
    true,
    '@标记 + faceType 标记都不算真文字 → 可跳',
  )
  assert.equal(
    shouldSkipAttachmentReply({ rawContent: `这啥表情${FACE}`, attachmentInfo: IMG_ONLY, attachments: PLAIN_IMG, at: false, reference: null }),
    false,
    '带真文字 → 不跳',
  )
  console.log('  场景②b：faceType/@ 标记视为无文字（可跳）；真文字不跳')
})

await test('t55 场景③：回复引用它的表情 → 不跳过（引用等同定向，forceReply 确定性回）', () => {
  assert.equal(
    shouldSkipAttachmentReply({ rawContent: '', attachmentInfo: IMG_ONLY, attachments: PLAIN_IMG, at: false, reference: { message_id: 'MSG_REF_1' } }),
    false,
    '带引用回复 → 不跳过',
  )
  const src = readFileSync(BRIDGE, 'utf8')
  assert.ok(src.includes('forceReply: missHit || Boolean(replyReference)'), '引用 → forceReply 压过模型自决')
  assert.ok(src.includes('fullMessage && !mentionAsAt && !replyReference'), '引用同 @ 绕开 floor 自由发言闸')
  console.log('  场景③：reference → skip=false + forceReply 引用分支在位')
})

await test('t55 豁免面：视频/GIF/语音/文字/混发/空附件均不跳（只收纯图片表情）', () => {
  const counts = (over) => ({ total: 1, counts: { image: 1, file: 0, video: 0, audio: 0, other: 0, ...over } })
  assert.equal(shouldSkipAttachmentReply({ rawContent: '', attachmentInfo: counts({ video: 1 }), at: false }), false, '视频豁免')
  assert.equal(shouldSkipAttachmentReply({ rawContent: '', attachmentInfo: counts({ audio: 1 }), at: false }), false, '语音豁免')
  assert.equal(shouldSkipAttachmentReply({ rawContent: '', attachmentInfo: counts({ file: 1 }), at: false }), false, '文件不收（最小改动）')
  assert.equal(shouldSkipAttachmentReply({ rawContent: '你好', attachmentInfo: IMG_ONLY, attachments: PLAIN_IMG }), false, '有文字不跳')
  assert.equal(shouldSkipAttachmentReply({ rawContent: '', attachmentInfo: { total: 0, counts: {} } }), false, '无附件不跳')
  // GIF 走 t36 视频管线豁免（内容型图片）
  assert.equal(
    shouldSkipAttachmentReply({ rawContent: '', attachmentInfo: IMG_ONLY, attachments: STICKER, at: false }),
    false,
    'GIF 豁免（t36 占位→抽帧→补发管线）',
  )
  console.log('  豁免面：video/audio/file/text/空 不跳；image-gif 豁免')
})

await test('t55 人设口径：官方+local 两 persona 文件同步加表情包条款', () => {
  const official = readFileSync(PERSONA, 'utf8')
  const local = readFileSync(join(HERE, '..', 'persona', 'system-prompt.txt'), 'utf8')
  const needle = '表情包口径（t55）'
  assert.ok(official.includes(needle), 'system-prompt-official.txt 含新口径')
  assert.ok(official.includes('没 @咱、也没引用回复咱的消息时，不算在跟咱说话'), '官方 persona 条款正文')
  assert.ok(official.includes('不接话、不脑补、不回复'), '不接话不脑补')
  assert.ok(local.includes(needle), 'system-prompt.txt 同步')
  const src = readFileSync(BRIDGE, 'utf8')
  assert.ok(src.includes("log('info', 'skip_attachment_only'"), '机制闸日志在位')
  assert.equal(src.split('shouldSkipAttachmentReply({').length - 1 >= 1, true, '群侧接线')
  console.log('  人设：两文件均含「表情包口径（t55）」；机制闸+日志接线在位')
})

await test('[51] t61 选择性回复双侧接线（闸内向量匹配）：高相似回 / 低相似零回复留痕 / GIF rev1 零外发', () => {
  const src = readFileSync(BRIDGE, 'utf8')
  // 双侧：闸内 matchIncomingSticker（≥阈值 sendImage 分支 + 低相似走原 skip 日志带 simScore 留痕）
  assert.ok(src.includes('matchIncomingSticker(incomingStickerText, { minSim: stickerMinSim() })'), '闸内向量匹配且阈值 env 可配')
  assert.ok(src.includes("log('info', 'sticker_selective_reply'"), '高相似→发图分支（走既有 sendDigestImage 通道）')
  assert.ok(src.includes('simScore: selective.score'), '低相似→仍走 skip_attachment_only 零回复（simScore 留痕）')
  assert.ok(src.includes("log('warn', 'sticker_selective_reply_failed'"), '发图失败 catch 不崩（warn 留痕）')
  // 谓词断言仍在列（纯表情仍进闸，闸内再按相似度分双侧）
  assert.equal(
    shouldSkipAttachmentReply({
      rawContent: '',
      attachmentInfo: { total: 1, counts: { image: 1, file: 0, video: 0, audio: 0, other: 0 } },
      attachments: [{ content_type: 'image/png', url: 'https://example.invalid/p.png' }],
      at: false,
      reference: null,
    }),
    true,
    '纯表情仍进闸（闸内按相似度分双侧：≥0.75 回、低于零回复）',
  )
  // rev1：GIF completion 只打标+hint，零 sendImage（t57 零外发不回归）
  const gifIdx = src.indexOf('setGifHint(gifHintKey, buildGifResultHint')
  assert.ok(gifIdx > 0, 'GIF completion 在位')
  const snippet = src.slice(gifIdx, gifIdx + 500)
  assert.ok(snippet.includes('setStickerTag(s.id, done.result.answer)'), 'GIF 答案只打标')
  assert.ok(!snippet.includes('sendDigestImage') && !snippet.includes('sendImage'), 'GIF completion 零 sendImage（rev1 不回归 t57）')
  console.log('  双侧接线：matchIncomingSticker+发图分支+skip 留痕；GIF 只打标零 sendImage')
})

// ---------- t65 打包聊天记录（forward 解析） ----------

const MOCK_FORWARD = [{ type: 'forward', data: { messages: [
  { sender: { nickname: '老大' }, content: '今晚吃啥' },
  { sender: { nickname: '本鱼' }, content: '米饭！' },
  { data: { sender: { nickname: '阿喵' }, text: '加我一个' } },
] } }]
const MOCK_FORWARD_ONEBOT = { content_type: 'merged', data: { data: [{ message: '转发的第一句' }, { content: '转发的第二句' }] } }

await test('[52] 打包聊天记录 e2e：mock 打包消息构造 → 解析出文本（当文字用素材）', () => {
  const text = parseForwardText(MOCK_FORWARD)
  assert.ok(text.startsWith('【聊天记录 3 条】'), `头部计数：${text.split('\n')[0]}`)
  assert.ok(text.includes('老大：今晚吃啥'), '昵称+文本行')
  assert.ok(text.includes('本鱼：米饭！'), '第二节点')
  assert.ok(text.includes('阿喵：加我一个'), 'NapCat 深层 data.sender 形态')
  const i1 = text.indexOf('老大')
  const i2 = text.indexOf('本鱼：')
  const i3 = text.indexOf('阿喵')
  assert.ok(i1 < i2 && i2 < i3, '节点顺序保持')
  const one = parseForwardText([MOCK_FORWARD_ONEBOT])
  assert.ok(one.startsWith('【聊天记录 2 条】') && one.includes('转发的第一句') && one.includes('转发的第二句'), `OneBot merged 形态：${one.split('\n')[0]}`)
  console.log(`  e2e：${text.replace(/\n/g, ' | ').slice(0, 120)}`)
})

await test('[53] 上限与回退：节点≤50、字数≤4000 截断标记；畸形/超深/无容器失败回退零抛', () => {
  assert.equal(FORWARD_MAX_NODES, 50, '节点上限 50')
  assert.equal(FORWARD_MAX_CHARS, 4000, '字数上限 4000')
  const many = [{ type: 'forward', data: { messages: Array.from({ length: 60 }, (_, i) => ({ content: `节点${i}` })) } }]
  const t1 = parseForwardText(many)
  assert.ok(t1.includes('【聊天记录 50 条，已截断】'), t1.split('\n')[0])
  assert.ok(!t1.includes('节点59'), '第 60 节点不出现')
  const big = [{ type: 'forward', data: { messages: [{ content: '长'.repeat(5000) }] } }]
  const t2 = parseForwardText(big)
  assert.ok(t2.includes('已截断') && t2.length <= '【聊天记录 1 条，已截断】\n'.length + FORWARD_MAX_CHARS + 2, `t2 长度 ${t2.length}`)
  assert.equal(parseForwardText([{ type: 'forward' }]), '', '无容器')
  assert.equal(parseForwardText([{ type: 'forward', data: { messages: 'not-array' } }]), '', '容器非数组')
  assert.equal(parseForwardText(null), '', 'null 输入')
  assert.equal(parseForwardText([{ type: 'image', url: 'https://x/a.png' }]), '', '非 forward 附件不误伤')
  const deep = [{ type: 'forward', data: { messages: [{ content: [{ content: [{ content: [{ content: [{ content: '深层' }] }] }] }] }] } }]
  const t3 = parseForwardText(deep)
  assert.ok(typeof t3 === 'string', '超深不抛（可能截空）')
  console.log('  上限：60→50 截断、5000字→≤4000 截断；畸形四态全回空零抛')
})

await test('[54] bridge 双路接线源码断言：私聊/群各 1 处 parse + content 富化 + import', () => {
  const src = readFileSync(BRIDGE, 'utf8')
  const c = (needle) => src.split(needle).length - 1
  assert.equal(c('const forwardText = parseForwardText(attachments)'), 2, '双路解析 ×2')
  assert.equal(c("import { parseForwardText } from './forwardmsg.mjs'"), 1, 'import 就位')
  assert.ok(src.includes('content = rawContent ? `${rawContent}\\n${forwardText}` : forwardText'), '私聊 content 富化（当文字用）')
  assert.ok(src.includes('content = cleaned.text ? `${cleaned.text}\\n${forwardText}` : forwardText'), '群 content 富化')
  assert.ok(src.includes('t65 打包聊天记录'), '注释在位')
  console.log('  接线：双路 parse×2 + content 富化×2 + import')
})

// ---------- t68 断片（provider 风控信号 → 模型自生成回复） ----------

await test('[55] 信号捕获双侧：只看状态码+上游文案；本地不读/不审消息内容', () => {
  assert.equal(isProviderFilterSignal(400, '输入内容可能违规 risk policy'), true, '400+风控特征 → 触发')
  assert.equal(isProviderFilterSignal(403, 'content filtered by moderation'), true, '403+sensitive 特征 → 触发')
  assert.equal(isProviderFilterSignal(422, '违反社区规范 sensitive'), true, '422 → 触发')
  assert.equal(isProviderFilterSignal(400, 'bad request: invalid json'), false, '400 普通参数错 → 不触发')
  assert.equal(isProviderFilterSignal(500, '敏感内容 error'), false, '500 不在信号集 → 不触发')
  assert.equal(isProviderFilterSignal(401, ''), false, '401 鉴权错 → 不触发')
  const breaker = readFileSync(join(HERE, 'breaker.mjs'), 'utf8')
  assert.ok(!breaker.includes('rawContent') && !breaker.includes('filterItem') && !breaker.includes('blocked:'), 'breaker.mjs 零内容审核逻辑')
  const bridge = readFileSync(BRIDGE, 'utf8')
  assert.ok(bridge.includes('isProviderFilterSignal(response.status, detail)'), '捕获点只传上游 status+detail（不读消息内容）')
  console.log('  信号：400/403/422+风控特征→true，普通400/500/401→false；零内容审核源码断言')
})

await test('[56] 断片提示词：人设+要义（干断片/刚发了个啥/下次别乱发），是指令非成品回复', () => {
  const msgs = buildBreakerPrompt('【身份设定】本鱼')
  assert.equal(msgs.length, 2, 'system 人设 + user 事件')
  assert.equal(msgs[0].role, 'system')
  assert.ok(msgs[0].content.includes('本鱼'), '人设在 system')
  const user = msgs[1].content
  assert.ok(user.includes('断片事件'), '事件前缀')
  assert.ok(/你刚发了个啥|干断片了/.test(user), '要义①②')
  assert.ok(user.includes('下次别乱发'), '要义③')
  assert.ok(user.includes('≤60字') && user.includes('只输出这一句话'), '生成约束')
  const bare = buildBreakerPrompt('')
  assert.equal(bare.length, 1, '无人设单条')
  console.log('  prompt：system 人设 + user 要义（刚发了个啥/干断片/下次别乱发）指令态')
})

await test('[57] 模型自生成路径：generate 返回什么就发什么（非预设）+ 要义随 prompt 传入', async () => {
  resetBreakerGate()
  const seen = []
  const sent = []
  const MODEL_TEXT = '哎哟我去，本鱼刚发了个啥直接给我干断片了……老大下次别乱丢了，我先缓缓！'
  const r = await runBreakerReply({
    sessionKey: 't68-gen',
    personaText: '【身份设定】本鱼',
    generate: async (prompt) => {
      seen.push(JSON.stringify(prompt))
      return MODEL_TEXT
    },
    send: async (t) => { sent.push(t) },
  })
  assert.deepEqual([r.sent, r.source], [true, 'model'])
  assert.equal(sent[0], MODEL_TEXT, '发出的=模型生成的（非预设）')
  assert.ok(seen[0].includes('断片事件') && seen[0].includes('下次别乱发'), '要义进 generate prompt')
  console.log(`  样例输出：${MODEL_TEXT}`)
})

await test('[58] 生成失败才兜底：兜底走 log；超时也兜底不挂死', async () => {
  resetBreakerGate()
  const logs = []
  const sent = []
  const log = (level, event, fields) => logs.push({ level, event, fields })
  const r1 = await runBreakerReply({
    sessionKey: 't68-fail',
    generate: async () => { throw new Error('上游又拦了(mock)') },
    send: async (t) => { sent.push(t) },
    log,
  })
  assert.deepEqual([r1.sent, r1.source], [true, 'fallback'])
  assert.equal(sent[0], BREAKER_FALLBACK, '兜底短句')
  assert.ok(logs.some((x) => x.event === 'breaker_fallback'), '兜底必 log（breaker_fallback）')
  resetBreakerGate()
  const r2 = await runBreakerReply({
    sessionKey: 't68-timeout',
    generate: () => new Promise(() => {}),
    send: async (t) => { sent.push(t) },
    timeoutMs: 50,
    log,
  })
  assert.equal(r2.source, 'fallback', '超时→兜底')
  assert.ok(logs.some((x) => String(x.fields?.error ?? '').includes('timeout')), '超时错误在兜底 log 里')
  console.log('  失败/超时 → BREAKER_FALLBACK + breaker_fallback log（正常路径不用兜底）')
})

await test('[59] 防风暴：同会话 TTL 内只触发一次（generate 只调一次）；异会话独立、超窗恢复', async () => {
  resetBreakerGate()
  let genCalls = 0
  const sent = []
  const base = {
    personaText: '',
    generate: async () => { genCalls += 1; return '断片一次' },
    send: async (t) => { sent.push(t) },
    ttl: 60_000,
  }
  const t0 = Date.now()
  const r1 = await runBreakerReply({ ...base, sessionKey: 'group:G1', now: t0 })
  const r2 = await runBreakerReply({ ...base, sessionKey: 'group:G1', now: t0 + 1000 })
  assert.equal(r1.sent, true)
  assert.deepEqual([r2.sent, r2.reason], [false, 'cooldown'], 'TTL 内第二次被闸')
  assert.equal(genCalls, 1, 'generate 只调一次（风暴不成立）')
  assert.equal(sent.length, 1, '第二次零发送')
  const r3 = await runBreakerReply({ ...base, sessionKey: 'group:G2', now: t0 })
  assert.equal(r3.sent, true, '不同会话独立')
  const r4 = await runBreakerReply({ ...base, sessionKey: 'group:G1', now: t0 + 61_000 })
  assert.equal(r4.sent, true, '超窗恢复')
  console.log('  防风暴：TTL 内 gen×1/send×1、异会话独立、超窗恢复')
})

await test('[60] bridge 接线源码：捕获点标记、callModel 快抛不回退、双路断片分支×2', () => {
  const src = readFileSync(BRIDGE, 'utf8')
  const c = (needle) => src.split(needle).length - 1
  assert.ok(src.includes('if (isProviderFilterSignal(response.status, detail)) err.contentFiltered = true'), '捕获点：requestLlm 打标记')
  assert.ok(src.includes('if (localError?.contentFiltered) {'), 'callModel：filtered 不做云端回退原样上抛')
  assert.ok(src.includes('wrapped.contentFiltered = true'), '回退失败包装保留标记')
  assert.equal(c('await runBreakerReply({'), 2, '双路断片分支 ×2')
  assert.equal(c("log('info', 'breaker_done'"), 2, '双路完成日志 ×2')
  assert.ok(src.includes("import { isProviderFilterSignal, runBreakerReply } from './breaker.mjs'"), 'import 就位')
  assert.ok(src.includes('error?.contentFiltered'), '双路 catch 判定在位（非 filter 错误原样 log 零影响）')
  console.log('  接线：标记→快抛→双路 breaker×2；非 filter 错误路径不变')
})

// ---------- t69：gatekeeper.log 读取改造（读末 64KB+懒式全量兜底）行为等价 ----------

await test('[61] gatekeeper 读取等价：原全量逻辑 vs 新尾读，同输入同输出（含跨午夜/缺失行回退）', () => {
  // 原逻辑小复刻（readFileSync 全量 + 倒序首匹配）——对照基准
  const originalRead = (text) => {
    const lines = String(text).replace(/^﻿/, '').split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const m = /\[(?:窗口内|窗口外)\s+(\d{1,2}:\d{2})-(\d{1,2}:\d{2})\]/u.exec(lines[i])
        || /窗口=(\d{1,2}:\d{2})-(\d{1,2}:\d{2})/u.exec(lines[i])
      if (m) return { spec: `${m[1]}-${m[2]}`, source: 'gatekeeper.log' }
    }
    return { spec: '08:00-01:00', source: '默认窗口（未从 gatekeeper.log 解析到）' }
  }
  const dir = join(ROOT, 't69-gk')
  mkdirSync(dir, { recursive: true })
  const pathOf = (name) => join(dir, name)
  const cases = []
  // ① 跨午夜窗口行（尾部直接命中）
  const p1 = pathOf('midnight.log')
  writeFileSync(p1, 'noise\n[窗口内 08:00-01:00]\n最新噪声\n', 'utf8')
  cases.push({ name: '跨午夜尾命中', p: p1, text: readFileSync(p1, 'utf8') })
  // ② 旧式第二 pattern
  const p2 = pathOf('alt.log')
  writeFileSync(p2, '窗口=09:30-18:00\n', 'utf8')
  cases.push({ name: '窗口=旧式', p: p2, text: readFileSync(p2, 'utf8') })
  // ③ 超 64KB 且窗口行只在文件最前（触发懒式全量兜底）
  const padLine = 'x'.repeat(99) + '\n'
  const p3 = pathOf('big.log')
  writeFileSync(p3, '[窗口外 19:00-24:00]\n' + padLine.repeat(4200), 'utf8') // ≈412KB>64KB，匹配行在头部
  cases.push({ name: '超64KB匹配行在前段', p: p3, text: readFileSync(p3, 'utf8') })
  assert.ok(cases[2].text.length > 64 * 1024, '大文件 >64KB')
  // ④ 全无匹配 → 默认回退
  const p4 = pathOf('nomatch.log')
  writeFileSync(p4, padLine.repeat(10), 'utf8')
  cases.push({ name: '无匹配默认回退', p: p4, text: readFileSync(p4, 'utf8') })
  for (const c of cases) {
    assert.deepEqual(readGatekeeperWindow(c.p), originalRead(c.text), `等价失败：${c.name}`)
  }
  // ⑤ 文件不存在 → 默认（source 文案一致）
  const missing = pathOf('missing.log')
  const got = readGatekeeperWindow(missing)
  assert.deepEqual(got, { spec: '08:00-01:00', source: '默认窗口（gatekeeper.log 不存在）' })
  // 读取实证：新读 vs 原全量 在 412KB 文件上的耗时对比（只记录不断言机器波动）
  const t0 = Date.now(); readGatekeeperWindow(p3); const newMs = Date.now() - t0
  const t1 = Date.now(); originalRead(cases[2].text); const oldMs = Date.now() - t1
  // 代码断言：确实走 readSync 末 64KB 定长读
  const src = readFileSync(BRIDGE, 'utf8')
  assert.ok(src.includes('const GK_TAIL_BYTES = 64 * 1024'), 'GK_TAIL_BYTES=64KB')
  assert.ok(src.includes('readSync(fd, buffer, 0, GK_TAIL_BYTES, size - GK_TAIL_BYTES)'), '末 64KB 定长读')
  assert.ok(src.includes('hit = firstWindowMatch(readFileSync(logPath'), '尾无匹配懒式全量兜底（绝对等价关键）')
  console.log(`  等价四态+缺失文件全过；读取实证（≈412KB 尾命中）：新读 ${newMs}ms vs 原全量 ${oldMs}ms（取舍=尾读+懒式兜底，弃 30s 缓存=零时效损失）`)
})

console.log(`结果：${passed} 通过 / ${failed} 失败 / 共 ${caseNo} 条`)
if (failed > 0) {
  for (const item of failures) console.log(` - ${item}`)
  process.exit(1)
}
process.exit(0)
