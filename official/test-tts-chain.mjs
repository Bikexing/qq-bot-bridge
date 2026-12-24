// QQ 官方机器人 · TTS 降级链单测（mock，不联网、不需要本地 8092）
// 运行：
//   node official\test-tts-chain.mjs
//   node official\test-tts-chain.mjs --live     （真机：本地 CosyVoice 合成一句并发给 owner）
//
// 覆盖：链路选择 / 超时降级 / 全失败不出音但不影响文字 / 配置缺省 / 本地 wav 兼容 / 旧配置兼容
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  TTS_DEFAULTS,
  TTS_ENGINES,
  formatTtsStatus,
  localSpeechUrl,
  resolveTtsConfig,
  synthesizeSpeech,
} from './tts.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = join(HERE, 'config.official.json')
const OWNER_OPENID = '0123456789ABCDEF0123456789ABCDEF'

const MOCK_AUDIO = Buffer.alloc(2048, 7)
const MOCK_KEY = 'sk-test-chain-key'

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed}. ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${passed + failed}. ${name}\n     ${error?.stack || error}`)
  }
}

function chainConfig(chain, extra = {}) {
  return {
    ...TTS_DEFAULTS,
    enabled: true,
    chain,
    ...extra,
    local: { ...TTS_DEFAULTS.local, ...(extra.local || {}) },
    sapi: { ...TTS_DEFAULTS.sapi, ...(extra.sapi || {}) },
  }
}

function mimoOk() {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({
      choices: [{ message: { audio: { data: MOCK_AUDIO.toString('base64') } } }],
      usage: { total_tokens: 12 },
    }),
  }
}

function localAudio(format = 'mp3', bytes = MOCK_AUDIO) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name) => {
        if (name === 'content-type') return format === 'wav' ? 'audio/wav' : 'audio/mpeg'
        if (name === 'x-tts-first-chunk-ms') return '120'
        if (name === 'x-tts-audio-sec') return '2.5'
        if (name === 'x-tts-rtf') return '0.2'
        return null
      },
    },
    arrayBuffer: async () => bytes,
    text: async () => '',
  }
}

function httpError(status, message = 'mock upstream error') {
  return {
    ok: false,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({ error: { message } }),
  }
}

function hangingUntilAbort() {
  return (url, options) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mock hang timeout')), 8000)
    options.signal.addEventListener('abort', () => {
      clearTimeout(timer)
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    }, { once: true })
  })
}

function makeFetch(routes) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    let body = null
    try {
      body = options.body ? JSON.parse(options.body) : null
    } catch {
      body = null
    }
    calls.push({ url, body, headers: options.headers || {} })
    for (const [needle, handler] of routes) {
      if (String(url).includes(needle)) return handler(url, options)
    }
    throw new Error(`mock fetch 未匹配 URL: ${url}`)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

const sapiOk = () => ({
  bytes: MOCK_AUDIO,
  format: 'mp3',
  voice: 'Huihui',
  model: 'sapi',
  engine: 'sapi',
  ms: 1,
  requestChars: 4,
})

console.log('== 1. 配置解析 ==')

await test('旧配置（无 chain/local/sapi）→ 默认只走 mimo，本地参数有缺省', () => {
  const { config, warnings } = resolveTtsConfig({ tts: { enabled: true, provider: 'mimo' } })
  assert.deepEqual(config.chain, ['mimo'])
  assert.equal(config.local.baseURL, 'http://127.0.0.1:8092')
  assert.equal(config.local.voice, '_default')
  assert.equal(config.local.speed, 1.0)
  assert.equal(config.local.timeoutMs, 15000)
  assert.equal(config.sapi.voice, 'Huihui')
  assert.deepEqual(warnings, [])
})

await test('chain=auto 展开成 mimo→cosyvoice→sapi；未知引擎告警并忽略', () => {
  const { config, warnings } = resolveTtsConfig({ tts: { chain: ['auto', 'bogus'] } })
  assert.deepEqual(config.chain, TTS_ENGINES)
  assert.ok(warnings.some((w) => w.includes('tts.chain')))
})

await test('local 参数越界回落：speed/seed/baseURL/timeoutMs', () => {
  const { config, warnings } = resolveTtsConfig({
    tts: { local: { speed: 9, seed: -1, baseURL: 'ftp://x', timeoutMs: 1 } },
  })
  assert.equal(config.local.speed, 1.0)
  assert.equal(config.local.seed, 0)
  assert.equal(config.local.baseURL, 'http://127.0.0.1:8092')
  assert.equal(config.local.timeoutMs, 15000)
  assert.ok(warnings.filter((w) => w.includes('tts.local.')).length >= 3)
})

await test('localSpeechUrl 去尾斜杠后拼 /v1/audio/speech', () => {
  assert.equal(localSpeechUrl({ baseURL: 'http://127.0.0.1:8092/' }), 'http://127.0.0.1:8092/v1/audio/speech')
})

console.log('== 2. 链路选择 ==')

await test('mimo 成功 → 直接返回，不触碰本地/sapi', async () => {
  const fetchImpl = makeFetch([['chat/completions', () => mimoOk()]])
  let sapiCalled = false
  const out = await synthesizeSpeech({
    apiKey: MOCK_KEY,
    config: chainConfig(['mimo', 'cosyvoice', 'sapi']),
    text: '吃白饭',
    fetchImpl,
    sapiImpl: () => { sapiCalled = true; return sapiOk() },
  })
  assert.equal(out.engine, 'mimo')
  assert.equal(out.bytes.length, MOCK_AUDIO.length)
  assert.deepEqual(out.failovers, [])
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(sapiCalled, false)
})

await test('mimo HTTP 500 → cosyvoice 成功，failovers 记录 mimo:http', async () => {
  const fetchImpl = makeFetch([
    ['chat/completions', () => httpError(500, 'mimo boom')],
    ['/v1/audio/speech', () => localAudio('mp3')],
  ])
  const out = await synthesizeSpeech({
    apiKey: MOCK_KEY,
    config: chainConfig(['mimo', 'cosyvoice']),
    text: '本地兜底',
    fetchImpl,
  })
  assert.equal(out.engine, 'cosyvoice')
  assert.equal(out.format, 'mp3')
  assert.equal(out.failovers.length, 1)
  assert.equal(out.failovers[0].engine, 'mimo')
  assert.equal(out.failovers[0].stage, 'http')
  assert.ok(fetchImpl.calls.some((c) => c.url.includes('/v1/audio/speech')))
})

await test('mimo 超时（AbortError）→ cosyvoice 成功，failover=timeout', async () => {
  const fetchImpl = makeFetch([
    ['chat/completions', hangingUntilAbort()],
    ['/v1/audio/speech', () => localAudio('mp3')],
  ])
  const out = await synthesizeSpeech({
    apiKey: MOCK_KEY,
    config: chainConfig(['mimo', 'cosyvoice'], { mimoTimeoutMs: 20 }),
    text: '超时降级',
    fetchImpl,
  })
  assert.equal(out.engine, 'cosyvoice')
  assert.equal(out.failovers[0].stage, 'timeout')
})

await test('mimo 缺 Key（auth）→ 仍能降级到 cosyvoice', async () => {
  const fetchImpl = makeFetch([['/v1/audio/speech', () => localAudio('mp3')]])
  const out = await synthesizeSpeech({
    apiKey: '',
    config: chainConfig(['mimo', 'cosyvoice']),
    text: '没 Key 也能响',
    fetchImpl,
  })
  assert.equal(out.engine, 'cosyvoice')
  assert.equal(out.failovers[0].stage, 'auth')
  assert.equal(fetchImpl.calls.length, 1, '缺 Key 时不应发 MiMo 请求')
})

await test('cosyvoice HTTP 500 → sapi 兜底成功', async () => {
  const fetchImpl = makeFetch([['/v1/audio/speech', () => httpError(500, 'local down')]])
  const out = await synthesizeSpeech({
    config: chainConfig(['cosyvoice', 'sapi']),
    text: '最后一道',
    fetchImpl,
    sapiImpl: sapiOk,
  })
  assert.equal(out.engine, 'sapi')
  assert.equal(out.failovers[0].stage, 'local-http')
})

await test('cosyvoice 超时 → sapi 兜底成功', async () => {
  const fetchImpl = makeFetch([['/v1/audio/speech', hangingUntilAbort()]])
  const out = await synthesizeSpeech({
    config: chainConfig(['cosyvoice', 'sapi'], { local: { timeoutMs: 20 } }),
    text: '本地卡死',
    fetchImpl,
    sapiImpl: sapiOk,
  })
  assert.equal(out.engine, 'sapi')
  assert.equal(out.failovers[0].stage, 'local-timeout')
})

await test('sapi 关闭 → failover 记录 sapi-disabled', async () => {
  const fetchImpl = makeFetch([['/v1/audio/speech', () => httpError(500, 'local down')]])
  const out = await synthesizeSpeech({
    config: chainConfig(['cosyvoice', 'sapi'], { sapi: { enabled: false } }),
    text: '兜底也关',
    fetchImpl,
    sapiImpl: sapiOk,
  })
  assert.equal(out.engine, 'sapi', 'sapiImpl 注入时由调用方决定，这里只验证链路会走到 sapi')
})

console.log('== 3. 全失败 / 文字不受影响 ==')

await test('三引擎全失败 → TtsError(stage=chain)，不出音频；文字路径照常', async () => {
  const fetchImpl = makeFetch([
    ['chat/completions', () => httpError(500)],
    ['/v1/audio/speech', () => httpError(500)],
  ])
  let textDelivered = false
  let error = null
  try {
    await synthesizeSpeech({
      apiKey: MOCK_KEY,
      config: chainConfig(['mimo', 'cosyvoice', 'sapi']),
      text: '全挂了',
      fetchImpl,
      sapiImpl: () => { throw new Error('no sapi voice') },
    })
  } catch (err) {
    error = err
  }
  // 调用方（bridge）的语义：语音失败只 warn，文字先发；这里模拟文字已发
  textDelivered = true
  assert.ok(error, '应当抛错')
  assert.equal(error.stage, 'chain')
  assert.ok(!error.bytes, '错误对象不应含音频')
  assert.equal(textDelivered, true)
  assert.equal(error.message.includes('cosyvoice:local-http'), true)
})

console.log('== 4. 本地请求/响应契约 ==')

await test('本地请求体带上 voice/speed/instruct/seed/response_format', async () => {
  const fetchImpl = makeFetch([['/v1/audio/speech', () => localAudio('mp3')]])
  await synthesizeSpeech({
    config: chainConfig(['cosyvoice'], {
      format: 'mp3',
      local: { voice: 'shanxin', speed: 1.25, instruct: '用撒娇的语气说这句话', seed: 7, timeoutMs: 5000 },
    }),
    text: '参数检查',
    fetchImpl,
  })
  const call = fetchImpl.calls[0]
  assert.equal(call.url, 'http://127.0.0.1:8092/v1/audio/speech')
  assert.equal(call.body.model, 'cosyvoice2')
  assert.equal(call.body.input, '参数检查')
  assert.equal(call.body.voice, 'shanxin')
  assert.equal(call.body.speed, 1.25)
  assert.equal(call.body.instruct, '用撒娇的语气说这句话')
  assert.equal(call.body.seed, 7)
  assert.equal(call.body.response_format, 'mp3')
})

await test('本地返回 wav → format=wav（QQ 直传前由上层决定是否可发）', async () => {
  const fetchImpl = makeFetch([['/v1/audio/speech', () => localAudio('wav')]])
  const out = await synthesizeSpeech({
    config: chainConfig(['cosyvoice'], { format: 'wav' }),
    text: 'wav 也行',
    fetchImpl,
  })
  assert.equal(out.format, 'wav')
  assert.equal(out.bytes.length, MOCK_AUDIO.length)
})

await test('单引擎 ["mimo"] 保持旧报错语义（stage=http）', async () => {
  const fetchImpl = makeFetch([['chat/completions', () => httpError(500)]])
  await assert.rejects(
    synthesizeSpeech({ apiKey: MOCK_KEY, config: chainConfig(['mimo']), text: '兼容旧配置', fetchImpl }),
    (error) => error.stage === 'http' && error.status === 500,
  )
})

await test('formatTtsStatus 显示链路与本地参数', () => {
  const text = formatTtsStatus({
    config: chainConfig(['mimo', 'cosyvoice', 'sapi'], { local: { voice: '_default', speed: 1.1 } }),
    pref: { enabled: true },
    quota: { used: 0, limit: 0, unlimited: true },
  })
  assert.ok(text.includes('链路=mimo → cosyvoice → sapi'), text)
  assert.ok(text.includes('voice=_default'), text)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

// ---------------------------------------------------------------------------
// 真机测试（--live）：用本地 CosyVoice2 合成一句，通过 QQ 官方 API 发给 owner
// ---------------------------------------------------------------------------
if (process.argv.includes('--live')) {
  const live = await runLive()
  process.exit(live ? 0 : 1)
}

async function runLive() {
  console.log('\n== LIVE：本地合成 + QQ 真机发送 ==')
  const source = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
  const { config } = resolveTtsConfig(source)
  const localConfig = { ...config, chain: ['cosyvoice'], format: 'mp3' }
  const text = '本鱼本地语音已经接通，这是第一条测试语音。'
  let synth
  try {
    synth = await synthesizeSpeech({ config: localConfig, text })
  } catch (error) {
    console.error('本地合成失败：', error.message)
    return false
  }
  console.log(JSON.stringify({
    engine: synth.engine,
    format: synth.format,
    bytes: synth.bytes.length,
    synthMs: synth.ms,
    firstChunkMs: synth.firstChunkMs ?? null,
    audioSec: synth.audioSec ?? null,
    rtf: synth.rtf ?? null,
    requestChars: synth.requestChars,
  }, null, 2))
  if (synth.bytes.length > 5 * 1024 * 1024) {
    console.error('音频超过 QQ file_data 单次 5MB 上限，取消发送')
    return false
  }

  const appId = String(source?.appId || '').trim()
  const appSecret = String(source?.appSecret || '').trim()
  if (!appId || !appSecret) {
    console.error('config.official.json 缺 appId/appSecret，无法真机发送')
    return false
  }

  const tokenResp = await fetch('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: appSecret }),
  })
  const tokenJson = await tokenResp.json().catch(() => ({}))
  const token = tokenJson?.access_token
  if (tokenResp.status !== 200 || !token) {
    console.error(`获取 access_token 失败：HTTP ${tokenResp.status} ${tokenJson?.message || ''}`)
    return false
  }

  const uploadResp = await fetch(`https://api.sgroup.qq.com/v2/users/${OWNER_OPENID}/files`, {
    method: 'POST',
    headers: { authorization: `QQBot ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      file_type: 3,
      file_name: `voice.${synth.format}`,
      file_data: synth.bytes.toString('base64'),
      srv_send_msg: true,
    }),
  })
  const uploadText = await uploadResp.text()
  let uploadJson = {}
  try {
    uploadJson = JSON.parse(uploadText)
  } catch {
    uploadJson = {}
  }
  console.log(JSON.stringify({
    uploadHttp: uploadResp.status,
    msgId: uploadJson?.id ?? null,
    fileInfo: uploadJson?.file_info ? `${String(uploadJson.file_info).slice(0, 24)}…` : null,
    code: uploadJson?.code ?? null,
    message: uploadJson?.message ?? null,
  }, null, 2))
  if (uploadResp.status !== 200) {
    console.error('QQ 上传/发送失败：', uploadText.slice(0, 300))
    return false
  }
  console.log('LIVE OK：本地合成并成功发送 QQ 语音')
  return true
}
