// QQ 官方机器人 · 人声合成（MiMo TTS）模块
//
// 设计约束（与 commands.mjs / quota.mjs 一致的风格）：
//   - 零第三方依赖，只用 Node 内置 fetch；
//   - 不 import bridge.mjs，不直接读写生产文件/网络：fs / fetch / 时间全部注入，便于纯函数单测；
//   - 绝不打印 API Key；错误文案统一脱敏（只带 HTTP 码/错误码/上游 message 片段）。
//
// 上游事实（2026-10-21 实测，见 README-语音.md）：
//   - MiMo TTS 不在 /v1/audio/speech（404），而是 OpenAI Chat Completions 形态：
//       POST https://api.xiaomimimo.com/v1/chat/completions
//       { model: "mimo-v2.5-tts",
//         messages: [ { role: "assistant", content: "要合成的文本" } ],
//         audio: { format: "mp3"|"wav"|"pcm"|"pcm16", voice: "mimo_default"|"冰糖"|... } }
//   - 返回 choices[0].message.audio.data（base64）；user 角色可选（放风格指令，不进合成文本）。
//   - 计费：官方文档标注「限时免费」。
//   - QQ 侧：语音富媒体 file_type=3，实测 mp3 可直接上传/发送（无需 SILK 转码）。

import { execFile as nodeExecFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinFsPath } from 'node:path'

export const TTS_DEFAULTS = Object.freeze({
  enabled: false, // 功能总开关（默认关；开启后仍由每位用户 /voice on 自行决定）
  scope: 'cloud', // cloud = 只走 MiMo 云端 TTS（不做本地模型兜底）
  provider: 'mimo',
  baseURL: 'https://api.xiaomimimo.com/v1',
  endpoint: '', // 留空 = baseURL + /chat/completions；填了则原样使用
  model: 'mimo-v2.5-tts',
  voice: 'mimo_default',
  format: 'mp3', // QQ 语音实测接受 mp3；wav 也可，体积更大
  maxChars: 200, // 合成前把回复截到 200 字
  // v1.15/0.3.8：语音模式是否只发语音（不发文字）。缺省 false 保持旧行为（文字先发、语音后补），
  // 官方 config.official.json 显式写 true；/voice text on|off 可按人覆盖。
  onlyVoice: false,
  perUserDaily: 0, // 每人每天语音条数上限；0 = 不限（MiMo TTS 免费，v0.2.7 取消 30 条限制）
  timeoutMs: 60_000,
  apiKeyFile: '',
  // ---- v1.0 本地降级链（2026-10-22）----
  // 默认只用 mimo，保持旧行为；生产 config 显式写 ["mimo","cosyvoice","sapi"]。
  // auto = 展开成 mimo → cosyvoice → sapi。
  chain: Object.freeze(['mimo']),
  mimoTimeoutMs: 20_000, // 链路模式下 MiMo 的单独超时；0/缺省 = 用 timeoutMs
  // 本地 CosyVoice2 服务（127.0.0.1:8092）
  local: Object.freeze({
    baseURL: 'http://127.0.0.1:8092',
    voice: '_default', // refs 目录里的参考音色 id（预留：放 wav+txt 即可换“类山新”）
    speed: 1.0, // 0.5~2.0
    instruct: '', // 自然语言控制（情感/方言/语速），空 = 纯零样本克隆
    seed: 0, // 0 = 每次随机；>0 = 固定种子（可复现）
    timeoutMs: 15_000,
  }),
  // Windows SAPI 兜底（System.Speech，本机离线，最后一道）
  sapi: Object.freeze({
    enabled: true,
    voice: 'Huihui',
    timeoutMs: 20_000,
    mp3Helper: '', // 可选：wav→mp3 辅助脚本（venv python 调 lameenc）
    python: '',
  }),
})

// 降级链可用引擎（顺序即优先级）
export const TTS_ENGINES = Object.freeze(['mimo', 'cosyvoice', 'sapi'])

export const TTS_FORMATS = Object.freeze(['mp3', 'wav'])

// 内置音色（MiMo 文档 mimo-v2.5-tts 的 voice 取值）
export const TTS_VOICES = Object.freeze([
  Object.freeze({ id: 'mimo_default', name: 'MiMo-默认', lang: '中文', gender: '女（国内集群=冰糖）' }),
  Object.freeze({ id: '冰糖', name: '冰糖', lang: '中文', gender: '女' }),
  Object.freeze({ id: '茉莉', name: '茉莉', lang: '中文', gender: '女' }),
  Object.freeze({ id: '苏打', name: '苏打', lang: '中文', gender: '男' }),
  Object.freeze({ id: '白桦', name: '白桦', lang: '中文', gender: '男' }),
  Object.freeze({ id: 'Mia', name: 'Mia', lang: '英文', gender: '女' }),
  Object.freeze({ id: 'Chloe', name: 'Chloe', lang: '英文', gender: '女' }),
  Object.freeze({ id: 'Milo', name: 'Milo', lang: '英文', gender: '男' }),
  Object.freeze({ id: 'Dean', name: 'Dean', lang: '英文', gender: '男' }),
])

export const TTS_VOICE_IDS = Object.freeze(TTS_VOICES.map((item) => item.id))

// 语音消息的文件类型（QQ 富媒体 file_type）
export const QQ_FILE_TYPE_VOICE = 3
// QQ 语音软限制 20MB / 硬限制 200MB（官方文档）
export const TTS_MAX_AUDIO_BYTES = 20 * 1024 * 1024

export class TtsError extends Error {
  constructor(message, { stage = 'unknown', status = 0, code = null } = {}) {
    super(message)
    this.name = 'TtsError'
    this.stage = stage
    this.status = status
    this.code = code
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const toInt = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}
const toFloat = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 本地日期戳 YYYY-MM-DD（配额文件按本地日切）。 */
export function ttsDateStamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 语音配额文件名：state/tts-quota-<date>.json（与需求约定一致）。 */
export function ttsQuotaFileName(date = new Date()) {
  return `tts-quota-${ttsDateStamp(date)}.json`
}

/** 每人语音设置文件名：state/tts-settings.json。 */
export const TTS_SETTINGS_FILE = 'tts-settings.json'

/**
 * 归一化 config.tts：非法值回落默认并给出 warning（不抛，保证 --check-config 可用）。
 * @param {object} source 配置对象（含 tts 段）
 * @returns {{config: object, warnings: string[]}}
 */
export function resolveTtsConfig(source) {
  const raw = isObject(source?.tts) ? source.tts : {}
  const warnings = []
  const config = { ...TTS_DEFAULTS }

  config.enabled = raw.enabled === true
  if (raw.onlyVoice !== undefined) {
    if (typeof raw.onlyVoice === 'boolean') config.onlyVoice = raw.onlyVoice
    else warnings.push(`tts.onlyVoice 必须是布尔值（当前: ${JSON.stringify(raw.onlyVoice)}），已回落 ${TTS_DEFAULTS.onlyVoice}`)
  }
  if (raw.scope !== undefined) {
    const scope = String(raw.scope).trim().toLowerCase()
    if (scope === 'cloud') config.scope = 'cloud'
    else warnings.push(`tts.scope 只支持 "cloud"（当前: ${JSON.stringify(raw.scope)}），已按 cloud 处理`)
  }
  if (raw.provider !== undefined) {
    const provider = String(raw.provider).trim().toLowerCase()
    if (provider === 'mimo') config.provider = 'mimo'
    else warnings.push(`tts.provider 只支持 "mimo"（当前: ${JSON.stringify(raw.provider)}）`)
  }

  const baseURL = String(raw.baseURL ?? config.baseURL).trim()
  config.baseURL = baseURL.replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(config.baseURL)) {
    warnings.push(`tts.baseURL 不是 http(s) 地址：${JSON.stringify(raw.baseURL)}，已回落默认`)
    config.baseURL = TTS_DEFAULTS.baseURL
  }

  const endpoint = String(raw.endpoint ?? '').trim()
  config.endpoint = endpoint
  if (endpoint && !/^https?:\/\//i.test(endpoint)) {
    warnings.push(`tts.endpoint 不是 http(s) 地址：${JSON.stringify(endpoint)}，已忽略（改用 baseURL+/chat/completions）`)
    config.endpoint = ''
  }

  const model = String(raw.model ?? config.model).trim()
  if (!model) {
    warnings.push('tts.model 为空，已回落 mimo-v2.5-tts')
    config.model = TTS_DEFAULTS.model
  } else {
    config.model = model
  }

  const voice = String(raw.voice ?? config.voice).trim()
  if (!TTS_VOICE_IDS.includes(voice)) {
    warnings.push(`tts.voice 不在内置音色表（${JSON.stringify(raw.voice)}），已回落 ${TTS_DEFAULTS.voice}`)
    config.voice = TTS_DEFAULTS.voice
  } else {
    config.voice = voice
  }

  const format = String(raw.format ?? config.format).trim().toLowerCase()
  if (!TTS_FORMATS.includes(format)) {
    warnings.push(`tts.format 只支持 ${TTS_FORMATS.join('/')}（当前: ${JSON.stringify(raw.format)}），已回落 mp3`)
    config.format = TTS_DEFAULTS.format
  } else {
    config.format = format
  }

  const maxChars = toInt(raw.maxChars, config.maxChars)
  if (maxChars < 20 || maxChars > 600) {
    warnings.push(`tts.maxChars 需在 20~600（当前: ${raw.maxChars}），已回落 ${TTS_DEFAULTS.maxChars}`)
    config.maxChars = TTS_DEFAULTS.maxChars
  } else {
    config.maxChars = maxChars
  }

  // 0 = 不限（TTS 免费，不再限额）；1~500 为每日上限。负数/超范围回落默认。
  const perUserDaily = toInt(raw.perUserDaily, config.perUserDaily)
  if (perUserDaily < 0 || perUserDaily > 500) {
    warnings.push(`tts.perUserDaily 需在 0~500（0=不限；当前: ${raw.perUserDaily}），已回落 ${TTS_DEFAULTS.perUserDaily}`)
    config.perUserDaily = TTS_DEFAULTS.perUserDaily
  } else {
    config.perUserDaily = perUserDaily
  }

  const timeoutMs = toInt(raw.timeoutMs, config.timeoutMs)
  if (timeoutMs < 5_000 || timeoutMs > 120_000) {
    warnings.push(`tts.timeoutMs 需在 5000~120000（当前: ${raw.timeoutMs}），已回落 ${TTS_DEFAULTS.timeoutMs}`)
    config.timeoutMs = TTS_DEFAULTS.timeoutMs
  } else {
    config.timeoutMs = timeoutMs
  }

  config.apiKeyFile = String(raw.apiKeyFile ?? '').trim()

  // ---- 降级链（v1.0）----
  const rawChain = raw.chain
  if (rawChain === undefined) {
    config.chain = [...TTS_DEFAULTS.chain]
  } else {
    const list = Array.isArray(rawChain) ? rawChain : [rawChain]
    const chain = []
    for (const item of list) {
      const name = String(item ?? '').trim().toLowerCase()
      if (!name) continue
      if (name === 'auto') {
        for (const engine of TTS_ENGINES) if (!chain.includes(engine)) chain.push(engine)
        continue
      }
      if (!TTS_ENGINES.includes(name)) {
        warnings.push(`tts.chain 含未知引擎 ${JSON.stringify(item)}（只支持 ${TTS_ENGINES.join('/')}/auto），已忽略`)
        continue
      }
      if (!chain.includes(name)) chain.push(name)
    }
    if (!chain.length) {
      warnings.push(`tts.chain 无有效引擎（${JSON.stringify(rawChain)}），已回落 ["mimo"]`)
      config.chain = [...TTS_DEFAULTS.chain]
    } else {
      config.chain = chain
    }
  }

  const mimoTimeoutMs = toInt(raw.mimoTimeoutMs, config.mimoTimeoutMs)
  if (mimoTimeoutMs < 3_000 || mimoTimeoutMs > 120_000) {
    warnings.push(`tts.mimoTimeoutMs 需在 3000~120000（当前: ${raw.mimoTimeoutMs}），已回落 ${TTS_DEFAULTS.mimoTimeoutMs}`)
    config.mimoTimeoutMs = TTS_DEFAULTS.mimoTimeoutMs
  } else {
    config.mimoTimeoutMs = mimoTimeoutMs
  }

  // ---- 本地 CosyVoice2 ----
  const rawLocal = isObject(raw.local) ? raw.local : {}
  const local = { ...TTS_DEFAULTS.local }
  const localBase = String(rawLocal.baseURL ?? local.baseURL).trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(localBase)) {
    warnings.push(`tts.local.baseURL 不是 http(s) 地址：${JSON.stringify(rawLocal.baseURL)}，已回落 ${TTS_DEFAULTS.local.baseURL}`)
  } else {
    local.baseURL = localBase
  }
  const localVoice = String(rawLocal.voice ?? local.voice).trim()
  if (!localVoice || localVoice.length > 80) {
    warnings.push(`tts.local.voice 为空或过长（当前: ${JSON.stringify(rawLocal.voice)}），已回落 ${TTS_DEFAULTS.local.voice}`)
  } else {
    local.voice = localVoice
  }
  const localSpeed = toFloat(rawLocal.speed, local.speed)
  if (!(localSpeed >= 0.5 && localSpeed <= 2.0)) {
    warnings.push(`tts.local.speed 需在 0.5~2.0（当前: ${rawLocal.speed}），已回落 1.0`)
    local.speed = TTS_DEFAULTS.local.speed
  } else {
    local.speed = Math.round(localSpeed * 100) / 100
  }
  local.instruct = String(rawLocal.instruct ?? local.instruct ?? '').trim().slice(0, 200)
  const localSeed = toInt(rawLocal.seed, local.seed)
  if (localSeed < 0 || localSeed > 2_147_483_647) {
    warnings.push(`tts.local.seed 需为 0~2147483647（当前: ${rawLocal.seed}），已回落 0`)
    local.seed = TTS_DEFAULTS.local.seed
  } else {
    local.seed = localSeed
  }
  const localTimeoutMs = toInt(rawLocal.timeoutMs, local.timeoutMs)
  if (localTimeoutMs < 2_000 || localTimeoutMs > 60_000) {
    warnings.push(`tts.local.timeoutMs 需在 2000~60000（当前: ${rawLocal.timeoutMs}），已回落 ${TTS_DEFAULTS.local.timeoutMs}`)
    local.timeoutMs = TTS_DEFAULTS.local.timeoutMs
  } else {
    local.timeoutMs = localTimeoutMs
  }
  config.local = local

  // ---- Windows SAPI 兜底 ----
  const rawSapi = isObject(raw.sapi) ? raw.sapi : {}
  const sapi = { ...TTS_DEFAULTS.sapi }
  sapi.enabled = rawSapi.enabled === undefined ? sapi.enabled : rawSapi.enabled === true
  const sapiVoice = String(rawSapi.voice ?? sapi.voice).trim()
  if (!sapiVoice) {
    warnings.push('tts.sapi.voice 为空，已回落 Huihui')
  } else {
    sapi.voice = sapiVoice.slice(0, 80)
  }
  const sapiTimeoutMs = toInt(rawSapi.timeoutMs, sapi.timeoutMs)
  if (sapiTimeoutMs < 2_000 || sapiTimeoutMs > 60_000) {
    warnings.push(`tts.sapi.timeoutMs 需在 2000~60000（当前: ${rawSapi.timeoutMs}），已回落 ${TTS_DEFAULTS.sapi.timeoutMs}`)
    sapi.timeoutMs = TTS_DEFAULTS.sapi.timeoutMs
  } else {
    sapi.timeoutMs = sapiTimeoutMs
  }
  sapi.mp3Helper = String(rawSapi.mp3Helper ?? sapi.mp3Helper ?? '').trim()
  sapi.python = String(rawSapi.python ?? sapi.python ?? '').trim()
  config.sapi = sapi

  return { config, warnings }
}

/** 请求地址：endpoint 优先，否则 baseURL + /chat/completions。 */
export function ttsRequestUrl(config) {
  const endpoint = String(config?.endpoint ?? '').trim()
  if (endpoint) return endpoint
  const base = String(config?.baseURL ?? TTS_DEFAULTS.baseURL).trim().replace(/\/+$/, '')
  return `${base}/chat/completions`
}

/**
 * 把模型回复整理成「适合朗读」的文本：去 Markdown/代码/URL/@提及/emoji，压空白，按字数截断。
 * 不改变语义，只做朗读净化。
 * @returns {{text: string, originalChars: number, truncated: boolean}}
 */
export function sanitizeSpeechText(input, maxChars = TTS_DEFAULTS.maxChars) {
  const limit = Math.max(1, toInt(maxChars, TTS_DEFAULTS.maxChars))
  let text = String(input ?? '')

  // 代码块整段丢弃（读代码没意义）
  text = text.replace(/```[\s\S]*?```/g, ' ')
  text = text.replace(/`([^`]*)`/g, '$1')
  // 链接/裸 URL
  text = text.replace(/https?:\/\/[^\s)）】"'<>]+/gi, ' ')
  // QQ / 群 @ 标记
  text = text.replace(/<@!?[^>\s]+>/g, ' ')
  text = text.replace(/[@＠][^\s@＠，,。！？!?：:；;、（）()【】\[\]「」『』"'“”‘’…]+/gu, ' ')
  // Markdown 记号
  text = text.replace(/[#*_~>|]/g, ' ')
  text = text.replace(/^\s*[-+]\s+/gm, ' ')
  // 常见 emoji / 符号（保留中文标点）
  text = text.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}\u{2B00}-\u{2BFF}]/gu, ' ')
  // 括号里的旁白/表情说明（如「（笑）」）不影响朗读，但连续标点会拖节奏，做一次收敛
  text = text.replace(/[ \t\u3000]+/g, ' ')
  // Markdown 去掉后中文之间常留空格；朗读时合并（英文单词之间的空格保留）
  for (let i = 0; i < 2; i += 1) {
    text = text.replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, '$1$2')
  }
  text = text.replace(/\n{2,}/g, '\n')
  text = text.replace(/\s*([，。！？；：、,.!?;:])\s*/g, '$1')
  text = text.replace(/^[\s\n]+|[\s\n]+$/g, '')

  const originalChars = countReadableChars(text)
  let truncated = false
  if (originalChars > limit) {
    text = smartTruncate(text, limit)
    truncated = true
  }
  return { text, originalChars, truncated }
}

/** 朗读有效字数（去空白）。 */
export function countReadableChars(text) {
  return Array.from(String(text ?? '').replace(/\s+/g, '')).length
}

/**
 * 按最大字数截断；尽量在句末标点处收尾，避免半句话。
 */
export function smartTruncate(text, limit) {
  const chars = Array.from(String(text ?? ''))
  if (chars.length <= limit) return chars.join('')
  const cut = chars.slice(0, limit)
  const stopMarks = '。！？!?；;，,'.split('')
  for (let i = cut.length - 1; i >= Math.floor(limit * 0.6); i -= 1) {
    if (stopMarks.includes(cut[i])) {
      return cut.slice(0, i + 1).join('')
    }
  }
  return cut.join('')
}

/** 构造 MiMo TTS 请求体（OpenAI Chat Completions 形态）。 */
export function buildTtsRequest({ text, voice = TTS_DEFAULTS.voice, format = 'mp3', model = TTS_DEFAULTS.model, style = '' }) {
  const body = {
    model,
    messages: [],
    audio: { format, voice },
  }
  const instruction = String(style ?? '').trim()
  if (instruction) body.messages.push({ role: 'user', content: instruction })
  body.messages.push({ role: 'assistant', content: String(text ?? '') })
  return body
}

/** 从 MiMo 响应里取 base64 音频并解码；结构不对就抛 TtsError。 */
export function parseTtsResponse(json) {
  const message = json?.choices?.[0]?.message
  const data = message?.audio?.data
  if (typeof data !== 'string' || !data.trim()) {
    const why = typeof json?.error?.message === 'string' ? json.error.message : '响应缺少 choices[0].message.audio.data'
    throw new TtsError(`TTS 响应无音频：${why}`, { stage: 'parse' })
  }
  let bytes
  try {
    bytes = Buffer.from(data, 'base64')
  } catch {
    throw new TtsError('TTS 响应音频 base64 解码失败', { stage: 'parse' })
  }
  if (!bytes || bytes.length === 0) throw new TtsError('TTS 响应音频为空', { stage: 'parse' })
  if (bytes.length > TTS_MAX_AUDIO_BYTES) {
    throw new TtsError(`TTS 音频超过 QQ 语音软限制（${bytes.length} > ${TTS_MAX_AUDIO_BYTES}）`, { stage: 'parse' })
  }
  return { bytes, usage: json?.usage ?? null }
}

function redactErrorText(text, apiKey) {
  let out = String(text ?? '')
  const key = String(apiKey ?? '')
  if (key && out.includes(key)) out = out.split(key).join('***')
  out = out.replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
  return out.slice(0, 240)
}

/**
 * 调用 MiMo 生成语音（单引擎，保留旧语义；降级链由 synthesizeSpeech 调度）。
 * @param {object} options
 * @param {string} options.apiKey 明文 Key（不落日志）
 * @param {object} options.config resolveTtsConfig().config
 * @param {string} options.text 已净化、已截断的朗读文本
 * @param {Function} [options.fetchImpl]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{bytes: Buffer, format: string, voice: string, model: string, ms: number, requestChars: number, usage: object|null}>}
 */
export async function synthesizeMimoSpeech({
  apiKey,
  config,
  text,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  if (!apiKey) throw new TtsError('未配置 MiMo API Key（tts.apiKeyFile 为空或文件读不到）', { stage: 'auth' })
  if (typeof fetchImpl !== 'function') throw new TtsError('当前 Node 没有全局 fetch（需要 18+）', { stage: 'env' })
  const speech = String(text ?? '').trim()
  if (!speech) throw new TtsError('朗读文本为空', { stage: 'input' })

  const cfg = config || TTS_DEFAULTS
  const url = ttsRequestUrl(cfg)
  const body = buildTtsRequest({
    text: speech,
    voice: cfg.voice,
    format: cfg.format,
    model: cfg.model,
  })

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1_000, toInt(cfg.timeoutMs, TTS_DEFAULTS.timeoutMs)))
  const onAbort = () => controller.abort()
  if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
  const started = Date.now()
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${String(apiKey).trim()}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const raw = await response.text()
    let json = null
    try {
      json = raw ? JSON.parse(raw) : null
    } catch {
      json = null
    }
    if (!response.ok) {
      const message = json?.error?.message || json?.message || raw || ''
      throw new TtsError(
        `TTS 上游 ${response.status}：${redactErrorText(message, apiKey)}`,
        { stage: 'http', status: response.status, code: Number.isFinite(Number(json?.error?.code)) ? Number(json.error.code) : null },
      )
    }
    if (!json) throw new TtsError('TTS 上游返回非 JSON', { stage: 'http', status: response.status })
    const { bytes, usage } = parseTtsResponse(json)
    return {
      bytes,
      format: cfg.format,
      voice: cfg.voice,
      model: cfg.model,
      ms: Date.now() - started,
      requestChars: countReadableChars(speech),
      usage,
    }
  } catch (error) {
    if (error instanceof TtsError) throw error
    if (error?.name === 'AbortError') {
      throw new TtsError(`TTS 请求超时（${cfg.timeoutMs}ms）`, { stage: 'timeout' })
    }
    throw new TtsError(`TTS 请求网络错误：${redactErrorText(error?.message || error, apiKey)}`, { stage: 'network' })
  } finally {
    clearTimeout(timer)
    if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
  }
}

// ---------------------------------------------------------------------------
// 本地 CosyVoice2（OpenAI 兼容 /v1/audio/speech，127.0.0.1:8092）
// ---------------------------------------------------------------------------

/** 本地服务合成地址。 */
export function localSpeechUrl(local) {
  const base = String(local?.baseURL ?? TTS_DEFAULTS.local.baseURL).trim().replace(/\/+$/, '')
  return `${base}/v1/audio/speech`
}

/**
 * 调本地 CosyVoice2 服务（返回 mp3 或 wav 二进制）。
 * @returns {Promise<{bytes: Buffer, format: string, voice: string, model: string, engine: string, ms: number, requestChars: number}>}
 */
export async function synthesizeCosyVoiceSpeech({ config, text, fetchImpl = globalThis.fetch, signal } = {}) {
  const cfg = config || TTS_DEFAULTS
  const local = { ...TTS_DEFAULTS.local, ...(isObject(cfg.local) ? cfg.local : {}) }
  if (typeof fetchImpl !== 'function') throw new TtsError('当前 Node 没有全局 fetch（需要 18+）', { stage: 'env' })
  const speech = String(text ?? '').trim()
  if (!speech) throw new TtsError('朗读文本为空', { stage: 'input' })

  const controller = new AbortController()
  const timeoutMs = Math.max(1_000, toInt(local.timeoutMs, TTS_DEFAULTS.local.timeoutMs))
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
  const started = Date.now()
  try {
    const response = await fetchImpl(localSpeechUrl(local), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'audio/mpeg,audio/wav' },
      body: JSON.stringify({
        model: 'cosyvoice2',
        input: speech,
        voice: local.voice || '_default',
        speed: Number.isFinite(Number(local.speed)) ? Number(local.speed) : 1.0,
        instruct: String(local.instruct || ''),
        seed: toInt(local.seed, 0),
        response_format: cfg.format === 'wav' ? 'wav' : 'mp3',
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      let message = ''
      try {
        message = String(await response.text()).slice(0, 200)
      } catch {
        message = ''
      }
      throw new TtsError(`本地 TTS ${response.status}：${redactErrorText(message, '') || 'no body'}`, {
        stage: 'local-http',
        status: response.status,
      })
    }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (!buffer.length) throw new TtsError('本地 TTS 返回空音频', { stage: 'local-parse' })
    if (buffer.length > TTS_MAX_AUDIO_BYTES) {
      throw new TtsError(`本地 TTS 音频超过 QQ 语音限制（${buffer.length} > ${TTS_MAX_AUDIO_BYTES}）`, { stage: 'local-parse' })
    }
    const contentType = String(response.headers?.get?.('content-type') || '')
    const format = contentType.includes('wav') ? 'wav' : 'mp3'
    const headerNumber = (name) => {
      const n = Number(response.headers?.get?.(name))
      return Number.isFinite(n) && n > 0 ? n : null
    }
    return {
      bytes: buffer,
      format,
      voice: local.voice,
      model: 'cosyvoice2',
      engine: 'cosyvoice',
      ms: Date.now() - started,
      requestChars: countReadableChars(speech),
      firstChunkMs: headerNumber('x-tts-first-chunk-ms'),
      audioSec: headerNumber('x-tts-audio-sec'),
      rtf: headerNumber('x-tts-rtf'),
    }
  } catch (error) {
    if (error instanceof TtsError) throw error
    if (error?.name === 'AbortError') throw new TtsError(`本地 TTS 超时（${timeoutMs}ms）`, { stage: 'local-timeout' })
    throw new TtsError(`本地 TTS 网络错误：${redactErrorText(error?.message || error, '')}`, { stage: 'local-network' })
  } finally {
    clearTimeout(timer)
    if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
  }
}

// Windows System.Speech（SAPI）兜底：只产出 wav；有 mp3Helper 时再转 mp3。
const SAPI_PS_SCRIPT = [
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  '$want = $env:TTS_VOICE',
  'try { $s.SelectVoice($want) } catch { try { $s.SelectVoice("Microsoft $want Desktop") } catch { } }',
  '$s.Rate = 0',
  '$s.SetOutputToWaveFile($env:TTS_OUT)',
  '$s.Speak($env:TTS_TEXT)',
  '$s.Dispose()',
  'Write-Output "sapi-ok"',
].join('; ')

function runExecFile(execFileImpl, file, args, options) {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (error, stdout, stderr) => {
      if (settled) return
      settled = true
      if (error) {
        error.stderrText = String(stderr || '')
        reject(error)
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
      }
    }
    try {
      execFileImpl(file, args, options, done)
    } catch (error) {
      done(error)
    }
  })
}

/**
 * Windows SAPI 兜底合成。默认 Huihui；可用 tts.sapi.python + tts.sapi.mp3Helper 把 wav 转 mp3。
 * @returns {Promise<{bytes: Buffer, format: string, voice: string, model: string, engine: string, ms: number, requestChars: number}>}
 */
export async function synthesizeSapiSpeech({ config, text, signal, execFileImpl = nodeExecFile } = {}) {
  const cfg = config || TTS_DEFAULTS
  const sapi = { ...TTS_DEFAULTS.sapi, ...(isObject(cfg.sapi) ? cfg.sapi : {}) }
  if (sapi.enabled !== true) throw new TtsError('SAPI 未启用（tts.sapi.enabled=false）', { stage: 'sapi-disabled' })
  if (typeof execFileImpl !== 'function') throw new TtsError('SAPI 需要 child_process.execFile', { stage: 'env' })
  const speech = String(text ?? '').trim()
  if (!speech) throw new TtsError('朗读文本为空', { stage: 'input' })
  if (signal?.aborted) throw new TtsError('SAPI 已取消', { stage: 'abort' })

  const started = Date.now()
  const dir = mkdtempSync(joinFsPath(tmpdir(), 'qqbot-tts-sapi-'))
  const wavPath = joinFsPath(dir, 'sapi.wav')
  const mp3Path = joinFsPath(dir, 'sapi.mp3')
  try {
    await runExecFile(execFileImpl, 'powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SAPI_PS_SCRIPT,
    ], {
      env: { ...process.env, TTS_TEXT: speech, TTS_OUT: wavPath, TTS_VOICE: sapi.voice || 'Huihui' },
      timeout: Math.max(1_000, toInt(sapi.timeoutMs, TTS_DEFAULTS.sapi.timeoutMs)),
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    })
    let wav
    try {
      wav = readFileSync(wavPath)
    } catch {
      throw new TtsError('SAPI 没有生成 wav（可能未安装 Huihui 语音）', { stage: 'sapi-parse' })
    }
    if (!wav.length) throw new TtsError('SAPI 生成的 wav 为空', { stage: 'sapi-parse' })

    let bytes = wav
    let format = 'wav'
    if (sapi.mp3Helper && sapi.python) {
      try {
        await runExecFile(execFileImpl, sapi.python, [sapi.mp3Helper, wavPath, mp3Path], {
          timeout: Math.max(1_000, toInt(sapi.timeoutMs, TTS_DEFAULTS.sapi.timeoutMs)),
          windowsHide: true,
        })
        const mp3 = readFileSync(mp3Path)
        if (mp3.length) {
          bytes = mp3
          format = 'mp3'
        }
      } catch {
        // 转码失败就保留 wav（由上层决定能否直传）
      }
    }
    if (bytes.length > TTS_MAX_AUDIO_BYTES) {
      throw new TtsError(`SAPI 音频超过 QQ 语音限制（${bytes.length} > ${TTS_MAX_AUDIO_BYTES}）`, { stage: 'sapi-parse' })
    }
    return {
      bytes,
      format,
      voice: sapi.voice,
      model: 'sapi',
      engine: 'sapi',
      ms: Date.now() - started,
      requestChars: countReadableChars(speech),
    }
  } catch (error) {
    if (error instanceof TtsError) throw error
    if (error?.killed || error?.signal === 'SIGTERM') {
      throw new TtsError(`SAPI 超时（${sapi.timeoutMs}ms）`, { stage: 'sapi-timeout' })
    }
    throw new TtsError(`SAPI 调用失败：${redactErrorText(error?.stderrText || error?.message || error, '')}`, { stage: 'sapi-error' })
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}

/**
 * 语音合成总入口：按 tts.chain 依次尝试 mimo → cosyvoice → sapi，失败自动降级。
 * 单引擎 ["mimo"]（旧配置默认）保持原 synthesizeMimoSpeech 的报错语义。
 * @returns {Promise<object>} 附带 engine / failovers 字段
 */
export async function synthesizeSpeech({ apiKey, config, text, fetchImpl, signal, sapiImpl, execFileImpl } = {}) {
  const cfg = config || TTS_DEFAULTS
  const chain = Array.isArray(cfg.chain) && cfg.chain.length ? cfg.chain : TTS_DEFAULTS.chain
  if (chain.length === 1 && chain[0] === 'mimo') {
    return synthesizeMimoSpeech({ apiKey, config: cfg, text, fetchImpl, signal })
  }

  const attempts = []
  const options = { apiKey, config: cfg, text, fetchImpl, signal, execFileImpl }
  for (const engine of chain) {
    if (signal?.aborted) throw new TtsError('TTS 已取消', { stage: 'abort' })
    const started = Date.now()
    try {
      let out
      if (engine === 'mimo') {
        const mimoBudget = toInt(cfg.mimoTimeoutMs, 0) > 0 ? cfg.mimoTimeoutMs : cfg.timeoutMs
        out = await synthesizeMimoSpeech({ ...options, config: { ...cfg, timeoutMs: mimoBudget } })
      } else if (engine === 'cosyvoice') {
        out = await synthesizeCosyVoiceSpeech(options)
      } else if (engine === 'sapi') {
        out = typeof sapiImpl === 'function'
          ? await sapiImpl({ config: cfg, text, signal })
          : await synthesizeSapiSpeech(options)
      } else {
        throw new TtsError(`未知引擎：${engine}`, { stage: 'chain' })
      }
      return { ...out, engine: out.engine || engine, failovers: attempts }
    } catch (error) {
      const err = error instanceof TtsError ? error : new TtsError(String(error?.message || error), { stage: 'unknown' })
      attempts.push({
        engine,
        stage: err.stage || 'unknown',
        status: err.status || 0,
        ms: Date.now() - started,
        error: redactErrorText(err.message, apiKey),
      })
    }
  }
  const last = attempts[attempts.length - 1]
  const error = new TtsError(
    `TTS 全部引擎失败（${attempts.map((a) => `${a.engine}:${a.stage}`).join(' → ')}）：${last?.error || ''}`,
    { stage: 'chain' },
  )
  // v1.15：把每一级失败明细挂到错误上，供适配层记录 tts_voice_only（不改变旧调用方的 message 语义）。
  error.attempts = attempts
  throw error
}

/**
 * 每人语音开关存储（state/tts-settings.json）。
 * 结构：{ version:1, users: { openid: { enabled, voice, updatedAt } } }
 */
export function createTtsPrefsStore({ stateDir, readJson, writeJson, file = TTS_SETTINGS_FILE, now = Date.now } = {}) {
  const path = joinPath(stateDir, file)
  let state = { version: 1, users: {} }
  try {
    const loaded = typeof readJson === 'function' ? readJson(path) : null
    if (isObject(loaded) && isObject(loaded.users)) {
      state = { version: 1, users: { ...loaded.users } }
    }
  } catch {
    state = { version: 1, users: {} }
  }

  const keyOf = (openid) => String(openid ?? '').trim()

  function snapshot(openid) {
    const key = keyOf(openid)
    const item = isObject(state.users[key]) ? state.users[key] : {}
    return {
      openid: key,
      enabled: item.enabled === true,
      voice: typeof item.voice === 'string' && TTS_VOICE_IDS.includes(item.voice) ? item.voice : '',
      // v1.15：/voice text on|off——语音模式下是否也发文字。textSet=false 表示未显式设置（跟 config.onlyVoice）。
      text: item.text === true,
      textSet: typeof item.text === 'boolean',
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
    }
  }

  function setEnabled(openid, enabled) {
    const key = keyOf(openid)
    if (!key) return false
    const current = isObject(state.users[key]) ? state.users[key] : {}
    state.users[key] = {
      ...current,
      enabled: enabled === true,
      updatedAt: new Date(now()).toISOString(),
    }
    return save()
  }

  // v1.15：语音模式下是否同时发文字（true=文字+语音，false=只发语音）。
  function setText(openid, text) {
    const key = keyOf(openid)
    if (!key) return false
    const current = isObject(state.users[key]) ? state.users[key] : {}
    state.users[key] = {
      ...current,
      text: text === true,
      updatedAt: new Date(now()).toISOString(),
    }
    return save()
  }

  function setVoice(openid, voice) {
    const key = keyOf(openid)
    if (!key) return false
    const id = String(voice ?? '').trim()
    if (!TTS_VOICE_IDS.includes(id)) return false
    const current = isObject(state.users[key]) ? state.users[key] : {}
    state.users[key] = { ...current, voice: id, updatedAt: new Date(now()).toISOString() }
    return save()
  }

  function save() {
    if (typeof writeJson !== 'function') return false
    try {
      return writeJson(path, state) !== false
    } catch {
      return false
    }
  }

  return {
    file: () => path,
    snapshot,
    isEnabled: (openid) => snapshot(openid).enabled,
    setEnabled,
    setText,
    setVoice,
    save,
    state: () => state,
  }
}

/**
 * 语音条数配额（state/tts-quota-<date>.json），与 token 配额完全分离。
 * 结构：{ date, perUser: { openid: count }, warned: { openid: true } }
 */
export function createTtsQuotaStore({ stateDir, readJson, writeJson, now = Date.now } = {}) {
  let date = ttsDateStamp(new Date(now()))
  let path = joinPath(stateDir, ttsQuotaFileName(new Date(now())))
  let state = { date, perUser: {}, warned: {} }

  function reset() {
    date = ttsDateStamp(new Date(now()))
    path = joinPath(stateDir, ttsQuotaFileName(new Date(now())))
    state = { date, perUser: {}, warned: {} }
  }

  function load() {
    const nextDate = ttsDateStamp(new Date(now()))
    const nextPath = joinPath(stateDir, ttsQuotaFileName(new Date(now())))
    const dateChanged = nextDate !== date || nextPath !== path
    date = nextDate
    path = nextPath
    if (dateChanged) {
      state = { date, perUser: {}, warned: {} }
      return
    }
    try {
      const loaded = typeof readJson === 'function' ? readJson(path) : null
      if (isObject(loaded) && isObject(loaded.perUser)) {
        state = {
          date,
          perUser: { ...loaded.perUser },
          warned: isObject(loaded.warned) ? { ...loaded.warned } : {},
        }
      }
    } catch {
      // 文件损坏按空处理，不影响聊天
    }
  }

  function save() {
    if (typeof writeJson !== 'function') return false
    try {
      return writeJson(path, state) !== false
    } catch {
      return false
    }
  }

  function info(openid, limit) {
    load()
    const key = String(openid ?? '').trim()
    const used = Number.isFinite(Number(state.perUser[key])) ? Math.max(0, Math.trunc(Number(state.perUser[key]))) : 0
    const rawLimit = toInt(limit, TTS_DEFAULTS.perUserDaily)
    // limit <= 0 视为不限（TTS 免费，v0.2.7 起默认不限；仍照常计数，只是不再拦截）
    const unlimited = !(rawLimit > 0)
    const cap = unlimited ? 0 : Math.max(1, rawLimit)
    return {
      date,
      used,
      limit: cap,
      unlimited,
      remaining: unlimited ? Infinity : Math.max(0, cap - used),
      over: unlimited ? false : used >= cap,
      file: path,
    }
  }

  function consume(openid, limit) {
    load()
    const key = String(openid ?? '').trim()
    if (!key) return info(openid, limit)
    const used = Number.isFinite(Number(state.perUser[key])) ? Math.max(0, Math.trunc(Number(state.perUser[key]))) : 0
    state.perUser[key] = used + 1
    save()
    const rawLimit = toInt(limit, TTS_DEFAULTS.perUserDaily)
    return { date, used: used + 1, limit: rawLimit > 0 ? rawLimit : 0, unlimited: !(rawLimit > 0) }
  }

  /** 超限提示每天只提示一次：返回 true 表示这次该提示。 */
  function markWarned(openid) {
    load()
    const key = String(openid ?? '').trim()
    if (!key) return false
    if (state.warned[key] === true) return false
    state.warned[key] = true
    save()
    return true
  }

  return {
    file: () => path,
    info,
    consume,
    markWarned,
    reset,
    save,
    state: () => state,
  }
}

/** /voice list 输出文本。 */
export function formatTtsVoiceList({ current = TTS_DEFAULTS.voice } = {}) {
  const lines = [`可用音色（${TTS_VOICES.length} 个；当前默认 ${current}）：`]
  for (const voice of TTS_VOICES) {
    lines.push(`- ${voice.id}（${voice.name}｜${voice.lang}｜${voice.gender}）${voice.id === current ? ' ← 当前' : ''}`)
  }
  lines.push('切换默认音色需改 config.official.json 的 tts.voice（音色全站统一）。')
  return lines.join('\n')
}

/** /voice 状态文本。 */
export function formatTtsStatus({ config, pref, quota } = {}) {
  const cfg = config || TTS_DEFAULTS
  const on = pref?.enabled === true
  const unlimited = quota?.unlimited === true || !(Number(cfg.perUserDaily) > 0)
  const capText = unlimited ? '不限' : quota?.limit ?? cfg.perUserDaily
  const chain = Array.isArray(cfg.chain) && cfg.chain.length ? cfg.chain : TTS_DEFAULTS.chain
  const local = { ...TTS_DEFAULTS.local, ...(isObject(cfg.local) ? cfg.local : {}) }
  // v1.15：语音模式输出形态——默认跟 config.onlyVoice；/voice text on|off 显式设置优先。
  const explicitText = typeof pref?.text === 'boolean' && pref.textSet !== false ? pref.text : null
  const textAlso = explicitText === null ? cfg.onlyVoice === false : explicitText
  const lines = [
    `语音=${on ? 'on' : 'off'}（${on ? '语音模式' : '只发文字'}；本人设置，默认 off）`,
    `模式=${textAlso ? '语音+文字' : '只发语音'}（${textAlso ? '每段先发文字、再发语音' : '每段只发语音，TTS 全失败才回落文字'}；/voice text on|off 可改）`,
    `音色=${cfg.voice}｜格式=${cfg.format}｜单条上限=${cfg.maxChars} 字`,
    `链路=${chain.join(' → ')}｜本地=${local.baseURL}（voice=${local.voice}, speed=${local.speed}${local.instruct ? `, instruct=${local.instruct}` : ''}）`,
    `今日语音：${quota?.used ?? 0}/${capText} 条${unlimited ? '（已取消每日条数限制）' : ''}（独立计数，不占 token 配额）`,
  ]
  if (cfg.enabled !== true) lines.push('提示：config.tts.enabled=false，语音功能整体关闭。')
  return lines.join('\n')
}

/** 拼路径（避免依赖 node:path 以便纯函数测试）。 */
function joinPath(dir, file) {
  const base = String(dir ?? '').replace(/[\\/]+$/, '')
  const name = String(file ?? '').replace(/^[\\/]+/, '')
  if (!base) return name
  const sep = base.includes('\\') ? '\\' : '/'
  return `${base}${sep}${name}`
}
