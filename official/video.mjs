// video.mjs — QQ bot 视频理解接入（依赖外部 video-read 模块（可用 QQBOT_VIDEO_MODULE 指定），抽帧+推理）。
// 职责链：挑视频附件 → 下载到临时文件 → 调 video-read describeVideo（默认 ds-vision：DS flash vision 抽帧→OCR→组合，
// 失败回退本地 VL；也可 local/local3/cloud）→ 生成提示行/观后感。
// 失败/超时/未启用一律返回 ''，让调用方回退旧的「看不了画面」附件句——不阻断、不改路由。
// 只在消息链调用（bridge）；QQBOT_VIDEO_ENGINE=local 可回退到纯本地 GPU。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { downloadAttachment } from './vision.mjs'

export const VIDEO_DEFAULTS = Object.freeze({
  enabled: true,
  // t45 方案A：ds-vision=DS 原生 OCR（deepseek-flash vision，抽帧→OCR→组合，默认）；
  // t48 接棒：失败回退链 ds-vision→omni（Qwen2.5-Omni-7B 本地，t44 A/B 最优）→cloud；
  // =local/=local3 旧 VL 模型已删（t48 预授权删除）→ resolveVideoConfig 映射到 omni；cloud=DeepSeek API（不回退）。
  engine: 'ds-vision',
  timeoutMs: 180000,
  maxBytes: 64 * 1024 * 1024,
  downloadTimeoutMs: 30000,
  question: '这个视频在讲什么？请用中文简要描述画面主要内容与变化（≤200字）。',
  moduleUrl: '',
})

function envFlag(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  return !['0', 'off', 'false', 'no'].includes(String(value).trim().toLowerCase())
}

// 读 env 配置（QQBOT_VIDEO_*），全部可覆盖默认值。
export function resolveVideoConfig(env = process.env) {
  const engine = String(env.QQBOT_VIDEO_ENGINE || '').trim().toLowerCase()
  // t48 选项清理：有效值=ds-vision（默认）/omni/cloud；=local/=local3（旧 VL，模型已删）映射→omni。
  const resolvedEngine = engine === 'local' || engine === 'local3'
    ? 'omni'
    : (['ds-vision', 'omni', 'cloud'].includes(engine) ? engine : VIDEO_DEFAULTS.engine)
  return {
    enabled: envFlag(env.QQBOT_VIDEO_ENABLED, VIDEO_DEFAULTS.enabled),
    engine: resolvedEngine,
    timeoutMs: Number(env.QQBOT_VIDEO_TIMEOUT_MS) > 0 ? Math.floor(Number(env.QQBOT_VIDEO_TIMEOUT_MS)) : VIDEO_DEFAULTS.timeoutMs,
    maxBytes: Number(env.QQBOT_VIDEO_MAX_MB) > 0 ? Math.floor(Number(env.QQBOT_VIDEO_MAX_MB) * 1024 * 1024) : VIDEO_DEFAULTS.maxBytes,
    downloadTimeoutMs: Number(env.QQBOT_VIDEO_DOWNLOAD_TIMEOUT_MS) > 0 ? Math.floor(Number(env.QQBOT_VIDEO_DOWNLOAD_TIMEOUT_MS)) : VIDEO_DEFAULTS.downloadTimeoutMs,
    question: String(env.QQBOT_VIDEO_QUESTION || '').trim() || VIDEO_DEFAULTS.question,
    moduleUrl: String(env.QQBOT_VIDEO_MODULE || '').trim() || VIDEO_DEFAULTS.moduleUrl,
  }
}

// 从 attachments 里挑出可读的视频（有 url 的 video/*），其余丢弃。
export function pickVideoAttachments(attachments) {
  const list = Array.isArray(attachments) ? attachments : []
  const videos = []
  const dropped = []
  for (const item of list) {
    const contentType = String(item?.content_type ?? item?.contentType ?? item?.type ?? '').trim().toLowerCase()
    const url = String(item?.url ?? '').trim()
    const isVideo = contentType.startsWith('video/') || contentType === 'video'
    if (!isVideo) continue
    if (!url) { dropped.push({ reason: 'no_url' }); continue }
    videos.push({ url, contentType, filename: String(item?.filename ?? item?.name ?? '') })
  }
  return { videos, dropped }
}

function clampChars(text, maxChars) {
  const chars = [...String(text ?? '')]
  if (chars.length <= maxChars) return chars.join('')
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

// 成功结果 → 注入行；失败/空答案返回 ''。整行（含元信息）按 maxLen 截断。
export function buildVideoHint(result, { maxLen = 300 } = {}) {
  if (!result || result.ok !== true) return ''
  const answer = String(result.answer ?? '').trim()
  if (!answer) return ''
  const meta = []
  if (result.model) meta.push(String(result.model))
  if (Number.isFinite(result.elapsedSec)) meta.push(`耗时 ${result.elapsedSec}s`)
  if (Number.isFinite(result.vramGB)) meta.push(`显存 ${result.vramGB}GB`)
  const metaText = meta.length ? `（${meta.join('，')}）` : ''
  return clampChars(`【视频理解】老大发的视频${metaText}：${answer}`, maxLen)
}

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

// t45 方案A：DS 原生 OCR 接入——engine='ds-vision' 时走 video-read 的 cloud 引擎
// （ffmpeg 抽帧 → 帧 base64 → DeepSeek deepseek-flash vision 一次调用，原生 read text from screenshots → 组合答案）。
// 60s 上限；失败/超时回退本地 omni（t48 接棒，旧 local VL 模型已删），绝不把消息链留在失败态。
export const DSVISION_TIMEOUT_MS = 60000
async function runDsVision(mod, { filePath, question }) {
  try {
    const cloud = await withTimeout(
      Promise.resolve().then(() => mod.describeVideo(filePath, question, { engine: 'cloud', audio: 'off' })),
      DSVISION_TIMEOUT_MS,
      'DS vision',
    )
    return { ...cloud, engine: 'ds-vision' }
  } catch (dsError) {
    const local = await mod.describeVideo(filePath, question, { engine: 'omni', audio: 'off' })
    return { ...local, engine: 'omni', dsFallbackReason: String(dsError?.message ?? dsError).slice(0, 160) }
  }
}

// 下载 + 推理。runner 可注入（测试用）：runner({ filePath, question, engine, moduleUrl, timeoutMs })
// 默认 runner 走 video-read.mjs describeVideo。任何失败都返回 { ok:false, reason }，不抛。
export async function describeVideoForBot({
  url,
  token = '',
  config = resolveVideoConfig(),
  runner,
  fetchImpl,
  downloadImpl,
} = {}) {
  const started = Date.now()
  let tempFile = null
  try {
    const download = typeof downloadImpl === 'function'
      ? downloadImpl
      : (target) => downloadAttachment(target, {
        token,
        timeoutMs: config.downloadTimeoutMs,
        maxBytes: config.maxBytes,
        fetchImpl,
      })
    const buffer = await withTimeout(
      Promise.resolve().then(() => download(url)),
      config.downloadTimeoutMs + 5000,
      '视频下载',
    )
    if (!buffer || typeof buffer.length !== 'number' || buffer.length === 0) {
      return { ok: false, reason: 'empty_download', elapsedSec: 0 }
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-video-'))
    tempFile = path.join(tmpDir, 'video.mp4')
    fs.writeFileSync(tempFile, buffer)

    const run = typeof runner === 'function'
      ? runner
      : async ({ filePath, question, engine, moduleUrl }) => {
        const mod = await import(moduleUrl)
        if (typeof mod.describeVideo !== 'function') throw new Error('video-read.mjs 未导出 describeVideo')
        if (engine === 'ds-vision') return runDsVision(mod, { filePath, question })
        return mod.describeVideo(filePath, question, { engine, audio: 'off' })
      }
    // 推理整体受 config.timeoutMs 约束（自定义 runner 同样受限，防止消息链被拖死）。
    const result = await withTimeout(
      Promise.resolve().then(() => run({
        filePath: tempFile,
        question: config.question,
        engine: config.engine,
        moduleUrl: config.moduleUrl,
        timeoutMs: config.timeoutMs,
        elapsedMs: Date.now() - started,
      })),
      config.timeoutMs,
      '视频理解',
    )
    const answer = String(result?.answer ?? '').trim()
    if (!answer) return { ok: false, reason: 'empty_answer', elapsedSec: (Date.now() - started) / 1000 }
    const local = result?.local ?? null
    return {
      ok: true,
      answer,
      model: result?.model ?? null,
      engine: result?.engine ?? config.engine,
      elapsedSec: Math.round(((result?.elapsedSec ?? (Date.now() - started) / 1000)) * 10) / 10,
      vramGB: Number(local?.vramGB) || null,
      framesUsed: Number(local?.framesUsed) || null,
      loadSec: Number(local?.loadSec) || null,
      inferSec: Number(local?.inferSec) || null,
      bytes: buffer.length,
    }
  } catch (error) {
    return {
      ok: false,
      reason: String(error?.message ?? error).slice(0, 300),
      elapsedSec: Math.round((Date.now() - started) / 100) / 10,
    }
  } finally {
    if (tempFile) {
      try { fs.rmSync(path.dirname(tempFile), { recursive: true, force: true }) } catch { /* 尽力清理 */ }
    }
  }
}

// 消息链入口：没开/没视频 → ''；有视频 → 成功注入行，失败回退 ''。
export async function videoHintForAttachments({
  attachments,
  token = '',
  config = resolveVideoConfig(),
  runner,
  fetchImpl,
  downloadImpl,
} = {}) {
  if (!config.enabled) return { hint: '', result: { ok: false, reason: 'disabled' } }
  const { videos } = pickVideoAttachments(attachments)
  if (videos.length === 0) return { hint: '', result: { ok: false, reason: 'no_video' } }
  const result = await describeVideoForBot({
    url: videos[0].url,
    token,
    config,
    runner,
    fetchImpl,
    downloadImpl,
  })
  const hint = buildVideoHint(result, { maxLen: 300 })
  return { hint, result, videoCount: videos.length }
}

// ---------------------------------------------------------------------------
// 异步流水线（t13）：占位回复 → 后台串行推理 → 观后感补发
// ---------------------------------------------------------------------------

// 占位回复：收到视频立即发，不等推理（t53 自然化：口语、无模板感）。
export const VIDEO_ASYNC_PLACEHOLDER = '视频收到啦～本鱼这就去看，看完回来跟老大细说'
// 推理期间的 prompt 注入行：替掉「看不了画面」，避免模型当场否认正在后台看的视频。
// t53 自然化：保留【视频理解】结构标签与「正在后台看」语义（测试断言），句子改口语。
export const VIDEO_PENDING_HINT = '【视频理解】老大发的视频本鱼正在后台看，看完马上补一条说人话的，老大先正常聊。'
// t46 GIF 专用口径：GIF-only 消息的占位与 pending 注入一律用「动图」措辞，零「视频/观后感」字样。
// t53 自然化：同样口语化（仍零「视频/观后感」）。
export const GIF_ASYNC_PLACEHOLDER = '动图先收下～本鱼这就抽帧瞧瞧，看完单独给你回一条'
export const GIF_PENDING_HINT = '【动图理解】老大发的动图本鱼正在后台抽帧琢磨，看完单独回你一条，老大先正常聊。'

// 成功 → 补发消息；失败/空答案 → ''（不发半截）。
// t46 自然化：去掉旧模板生硬标签；t53 再自然化——opener 改成随口一句话，答案直接接后面。
// kind='gif' 用动图措辞（零「视频/观后感」）。
export function buildVideoFollowup(result, { maxLen = 500, kind = 'video' } = {}) {
  if (!result || result.ok !== true) return ''
  const answer = String(result.answer ?? '').trim()
  if (!answer) return ''
  const opener = kind === 'gif' ? '这动图有点意思，本鱼看完是这样的：' : '这视频本鱼看完了，给老大念叨念叨：'
  return clampChars(`${opener}${answer}`, maxLen)
}

// ---------------------------------------------------------------------------
// t57：GIF 理解的跨消息提示库——silent GIF 分析期间存 pending hint，完成后存结果 hint，
// 供同一会话「紧随的消息」注入 prompt（零外发）；10min TTL 过期；分析失败清空（静默不脑补）。
// ---------------------------------------------------------------------------

export const GIF_HINT_TTL_MS = 10 * 60 * 1000
export const GIF_RESULT_HINT_PREFIX = '【动图理解】'
const gifHintStore = new Map() // key → { hint, at }

export function setGifHint(key, hint) {
  const text = String(hint ?? '').trim()
  if (!text) { gifHintStore.delete(String(key)); return }
  gifHintStore.set(String(key), { hint: text, at: Date.now() })
}

export function peekGifHint(key, now = Date.now()) {
  const entry = gifHintStore.get(String(key))
  if (!entry) return ''
  if (Number(now) - entry.at > GIF_HINT_TTL_MS) { gifHintStore.delete(String(key)); return '' }
  return entry.hint
}

export function clearGifHint(key) {
  gifHintStore.delete(String(key))
}

/** 分析成功 → 结果提示行（【动图理解】+ 答案，零「视频/观后感」结构标签）。 */
export function buildGifResultHint(answer) {
  const text = String(answer ?? '').trim()
  return text ? `${GIF_RESULT_HINT_PREFIX}${text}` : ''
}

// GPU 单实例：模块级串行队列——后一个 job 等前一个彻底结束（含失败）才开始。
let videoQueueTail = Promise.resolve()
export function enqueueVideoJob(job) {
  const run = videoQueueTail.then(() => job())
  videoQueueTail = run.then(() => undefined, () => undefined)
  return run
}

// 异步编排（bridge 私聊/群聊双路共用）：
//   同步返回 { hint, reason, started }——hint 直接给 prompt 注入，completion 供测试/调用方等待；
//   内部：① 先发占位（回复路径上唯一等待项）② 推理丢进串行队列（不 await）
//        ③ 完成后：成功→sendFollowup(观后感)+onDone；失败/超时→只 onDone，不发半截。
// runner / fetchImpl / downloadImpl / enqueue 均可注入（测试离线跑，不起 GPU）。
export async function startVideoAsync({
  attachments,
  token = '',
  config = resolveVideoConfig(),
  kind = 'video', // t46：'gif' → 占位/pending/补发全用动图口径（零「视频/观后感」）
  sendPlaceholder = async () => {},
  sendFollowup = async () => {},
  onDone = () => {},
  enqueue = enqueueVideoJob,
  runner,
  fetchImpl,
  downloadImpl,
  silent = false, // t57：静默模式（GIF-only 无@无文字）——零占位零观后感，分析照常后台队列
} = {}) {
  const { videos } = pickVideoAttachments(attachments)
  if (!config.enabled) return { hint: '', reason: 'disabled', started: false, completion: Promise.resolve(null) }
  if (videos.length === 0) return { hint: '', reason: 'no_video', started: false, completion: Promise.resolve(null) }
  const isGif = kind === 'gif'

  const safeOnDone = (payload) => {
    try { onDone(payload) } catch { /* 日志回调不阻断流水线 */ }
  }

  // ① 占位先发：发送失败不拦后台推理（bridge 的 sendPlaceholder 自带 log）。t57 silent：不发不等。
  if (!silent) {
    try {
      await sendPlaceholder(isGif ? GIF_ASYNC_PLACEHOLDER : VIDEO_ASYNC_PLACEHOLDER)
    } catch { /* 占位失败继续排队推理 */ }
  }

  // ② 后台排队（此 promise 不 await——回复路径到此为止）。
  const completion = enqueue(async () => {
    const result = await describeVideoForBot({
      url: videos[0].url,
      token,
      config,
      runner,
      fetchImpl,
      downloadImpl,
    })
    const followup = buildVideoFollowup(result, { kind })
    let followupSent = false
    let sendError = ''
    if (followup && !silent) {
      try {
        await sendFollowup(followup)
        followupSent = true
      } catch (error) {
        sendError = String(error?.message ?? error).slice(0, 200)
      }
    }
    safeOnDone({ result, followupSent, sendError })
    return { result, followupSent, sendError }
  }).catch((error) => {
    const result = { ok: false, reason: String(error?.message ?? error).slice(0, 300), elapsedSec: 0 }
    safeOnDone({ result, followupSent: false, sendError: '' })
    return { result, followupSent: false, sendError: '' }
  })

  return { hint: isGif ? GIF_PENDING_HINT : VIDEO_PENDING_HINT, reason: 'async_pending', started: true, completion }
}

// ---------------------------------------------------------------------------
// t30：网络视频链接（URL→下载→VL→观后感）——复用 t13 异步管线
// ---------------------------------------------------------------------------

import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { checkUrl } from './webfetch.mjs'

const execFileAsync = promisify(execFile)

/** 上限三常量（合同：50MB / 10min 处理 / 视频时长 ≤600s）。 */
export const URL_VIDEO_MAX_BYTES = 50 * 1024 * 1024
export const URL_VIDEO_TIMEOUT_MS = 10 * 60 * 1000
export const URL_VIDEO_MAX_DURATION_SEC = 600

const DEFAULT_BILI_DL = process.env.QQBOT_BILI_DL || 'tools/bili-dl.mjs'
const FFMPEG_CANDIDATES = [process.env.FFMPEG_PATH, 'ffmpeg'].filter(Boolean)
const DIRECT_VIDEO_EXT_RE = /\.(mp4|flv|m3u8|ts|mov|m4v)(\?|#|$)/iu
const BILI_RE = /(bilibili\.com|b23\.tv)/iu

/** bili-dl 调用参数（纯函数，测试直接断言；bili-dl 只调用不修改）。 */
export function buildBiliArgs(url, { biliDlPath = process.env.QQBOT_BILI_DL || DEFAULT_BILI_DL, outDir, maxBytes = URL_VIDEO_MAX_BYTES, qn = 64 } = {}) {
  return [biliDlPath, '--url', url, '--qn', String(qn), '--max-bytes', String(maxBytes), '--json', '--out', outDir]
}

/**
 * 分类首个候选 URL（复用 webfetch.extractUrls 的输出）：
 *   bilibili|b23.tv → bili；扩展名 mp4/flv/m3u8… → direct；否则 HEAD(≤3s) 判 video/* → direct；其余 page。
 * 注意：调用方必须先过 checkUrl（SSRF）再 HEAD，避免对内网发探测请求。
 */
export async function classifyUrl(url, { fetchImpl = fetch, headTimeoutMs = 3000, kind } = {}) {
  const raw = String(url ?? '').trim()
  if (kind === 'bili' || BILI_RE.test(raw)) return { kind: 'bili', url: raw }
  let pathname = raw
  try { pathname = new URL(raw).pathname } catch { /* 保持原串 */ }
  if (DIRECT_VIDEO_EXT_RE.test(pathname)) return { kind: 'direct', url: raw, via: 'ext' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), headTimeoutMs)
  try {
    const res = await fetchImpl(raw, { method: 'HEAD', redirect: 'follow', signal: controller.signal })
    const type = String(res.headers?.get?.('content-type') ?? '').toLowerCase()
    if (type.startsWith('video/')) return { kind: 'direct', url: raw, via: 'head', contentType: type }
    return { kind: 'page', url: raw, contentType: type }
  } catch {
    return { kind: 'page', url: raw, reason: 'head_failed' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 取视频字节（后台 job 内调用）：
 *   bili → spawn bili-dl（--json 输出末段 JSON 解析出 file，读盘返回 Buffer，≤50MB 由 bili-dl 自证）；
 *   direct → fetch 流式下载 + 50MB 硬上限。
 * 返回 Buffer；任何失败 throw → describeVideoForBot 捕获为 {ok:false, reason}。
 */
export async function acquireVideoBuffer({
  kind,
  url,
  maxBytes = URL_VIDEO_MAX_BYTES,
  fetchImpl = fetch,
  biliDlPath = process.env.QQBOT_BILI_DL || DEFAULT_BILI_DL,
  outDir,
  biliRunner,
} = {}) {
  if (kind === 'bili') {
    const dir = outDir || fs.mkdtempSync(path.join(os.tmpdir(), 'bili-dl-out-'))
    const args = buildBiliArgs(url, { biliDlPath, outDir: dir, maxBytes })
    let stdout
    if (typeof biliRunner === 'function') {
      stdout = await biliRunner(args)
    } else {
      // 异步 spawn（不阻塞事件循环；bili-dl 内部自带 50MB/下载超时）
      const res = await execFileAsync(process.execPath, args, {
        timeout: URL_VIDEO_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      })
      stdout = String(res.stdout ?? '')
    }
    const jsonStart = String(stdout).lastIndexOf('\n{')
    if (jsonStart < 0) throw new Error('bili-dl 未输出 JSON 结果')
    const parsed = JSON.parse(String(stdout).slice(jsonStart + 1))
    if (!parsed.file || !fs.existsSync(parsed.file)) throw new Error(`bili-dl 产物不存在：${parsed.file || '(空)'}`)
    const buf = fs.readFileSync(parsed.file)
    if (buf.length > maxBytes) throw new Error(`bili-dl 产物超过上限 ${maxBytes}B`)
    return buf
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), URL_VIDEO_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { redirect: 'follow', signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const declared = Number(res.headers?.get?.('content-length') ?? NaN)
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`超过体积上限 ${maxBytes}B（content-length=${declared}）`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > maxBytes) throw new Error(`实际下载超过上限 ${maxBytes}B`)
    return buf
  } finally {
    clearTimeout(timer)
  }
}

/** ffmpeg -i 解析时长（秒）；文件不存在/解析失败 → null（不因此判失败，交给调用方决定）。 */
export function probeDurationSec(file, { ffmpegPath } = {}) {
  const bins = [ffmpegPath, ...FFMPEG_CANDIDATES].filter(Boolean)
  for (const bin of bins) {
    try {
      const out = execFileSync(bin, ['-i', file], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] })
      const text = String(out)
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/u.exec(text)
      if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
      const errText = String(out)
      const m2 = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/u.exec(errText)
      if (m2) return Number(m2[1]) * 3600 + Number(m2[2]) * 60 + Number(m2[3])
    } catch (error) {
      const text = `${error?.stdout ?? ''}${error?.stderr ?? ''}`
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/u.exec(text)
      if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
    }
  }
  return null
}

/** 时长上限判定（纯函数）。 */
export function checkDurationSec(sec, maxSec = URL_VIDEO_MAX_DURATION_SEC) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return { ok: true, reason: 'unknown' }
  if (Number(sec) > maxSec) return { ok: false, reason: `too_long(${Math.round(Number(sec))}s>${maxSec}s)` }
  return { ok: true, sec: Number(sec) }
}

/**
 * 网络视频链接入口（bridge 三元判定的 URL 分支）：
 *   ① checkUrl SSRF 黑名单 → 拒绝（不发占位，交回 planWebFetch 网页回）；
 *   ② classifyUrl → page 拒绝（不发占位，同上）；
 *   ③ 接受 → 复用 t13 startVideoAsync：占位→后台（下载+时长校验+VL）→观后感。
 * downloadImpl 内：acquire（bili-dl/直链，50MB）→ 写临时文件 → probeDuration（>600s 拒）→ 返回 Buffer。
 */
export async function videoFlowFromUrl({
  urls = [],
  token = '',
  config = resolveVideoConfig(),
  sendPlaceholder = async () => {},
  sendFollowup = async () => {},
  onDone = () => {},
  enqueue = enqueueVideoJob,
  runner,
  fetchImpl,
  lookupImpl,
  biliRunner,
  biliDlPath,
  probeDuration = probeDurationSec,
} = {}) {
  const url = String(urls[0] ?? '').trim()
  if (!url) return { accepted: false, reason: 'no_url', hint: '' }
  // ① SSRF：下载/HEAD 前先过黑名单（纯判定 + DNS，失败即拒）
  let verdict
  try {
    verdict = await checkUrl(url, lookupImpl ? { lookupImpl } : {})
  } catch {
    verdict = { blocked: true, reason: 'check_error' }
  }
  if (verdict.blocked) return { accepted: false, reason: `blocked_${verdict.reason || 'internal'}`, hint: '' }
  // ② 分类（bili 纯正则无网络；直链看扩展名；否则 HEAD 判 video/*）
  const cls = await classifyUrl(url, { fetchImpl })
  if (cls.kind === 'page') return { accepted: false, reason: 'not_video', hint: '' }

  // ③ 接受：urlConfig 按合同上限（50MB / 10min 总时长）
  const urlConfig = { ...config, maxBytes: URL_VIDEO_MAX_BYTES, timeoutMs: URL_VIDEO_TIMEOUT_MS, downloadTimeoutMs: URL_VIDEO_TIMEOUT_MS }
  const downloadImpl = async () => {
    const buf = await acquireVideoBuffer({
      kind: cls.kind,
      url,
      maxBytes: URL_VIDEO_MAX_BYTES,
      fetchImpl,
      biliDlPath,
      biliRunner,
    })
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'url-video-'))
    const tmpFile = path.join(tmpDir, 'clip.mp4')
    fs.writeFileSync(tmpFile, buf)
    try {
      const dur = probeDuration(tmpFile)
      const check = checkDurationSec(dur)
      if (!check.ok) throw new Error(check.reason)
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* 尽力清理 */ }
    }
    return buf
  }

  const flow = await startVideoAsync({
    attachments: [{ content_type: 'video/mp4', url }],
    token,
    config: urlConfig,
    sendPlaceholder,
    sendFollowup,
    onDone,
    enqueue,
    runner,
    fetchImpl,
    downloadImpl,
  })
  return { ...flow, accepted: flow.started === true, classify: cls.kind, url }
}

// ---------------------------------------------------------------------------
// t36：GIF 读取（识别 → 下载 ≤10MB → 时长 ≤15s → ffmpeg 自适应抽帧 → mp4 → 复用 VL 管线）
// t53 帧率重标定：短 GIF（≤3s）恒定 8fps（2s=16帧、3s=24帧），更长的按总帧 24 均摊；
//   总帧上限 8→24（GIF_MAX_FRAMES），体积 10MB / 时长 15s 护栏不变。
// ---------------------------------------------------------------------------

export const GIF_MAX_BYTES = 10 * 1024 * 1024
export const GIF_MAX_DURATION_SEC = 15
export const GIF_MAX_FRAMES = 24
/** t53：短 GIF 判定与恒定抽帧率（≤3s → 8fps，满足 2s≥16 帧） */
export const GIF_SHORT_SEC = 3
export const GIF_SHORT_FPS = 8

/**
 * GIF 识别（改动最小的图片管线复用入口）：
 *   - QQ 官方渠道：图片消息 content_type='image/gif'，或 url/文件名以 .gif 结尾；
 *   - NapCat/OneBot 兼容：{type:'image', url / data.url / file} 中 url 以 .gif 结尾。
 * 非 GIF 一律 false（png/jpg 等走原图片提示句，不进本管线）。
 */
export function isGifAttachment(item) {
  if (!item || typeof item !== 'object') return false
  const contentType = String(item.content_type ?? item.contentType ?? item.type ?? '').trim().toLowerCase()
  const nested = item.data && typeof item.data === 'object' ? item.data : {}
  const url = String(item.url ?? nested.url ?? nested.file ?? item.file ?? '').trim()
  // 没有可下载地址的不接管（filename 单独存在也下载不了）
  if (!url) return false
  const gifish = (v) => v.split(/[?#]/u)[0].endsWith('.gif')
  if (contentType === 'image/gif') return true
  return gifish(url.toLowerCase())
}

/**
 * GIF → 自适应抽帧 mp4 buffer（供 describeVideoForBot 的 downloadImpl 直接返回）。
 * 上限：体积 10MB（下载即查）/ 时长 15s（ffmpeg 探测）/ 总帧 24（t53 重标定）。
 * 抽帧率：dur≤3s 恒定 8fps（2s=16帧）；更长按 24/dur 均摊；-frames:v 24 硬帽。
 * 任何失败 throw → describeVideoForBot 捕获为 {ok:false, reason}，回退不崩。
 */
export async function gifToMp4Buffer({
  url,
  token = '',
  config = resolveVideoConfig(),
  fetchImpl,
  downloadImpl,
  probeDuration = probeDurationSec,
} = {}) {
  const download = typeof downloadImpl === 'function'
    ? downloadImpl
    : (target) => downloadAttachment(target, {
      token,
      timeoutMs: config.downloadTimeoutMs,
      maxBytes: GIF_MAX_BYTES,
      fetchImpl,
    })
  const buffer = await withTimeout(
    Promise.resolve().then(() => download(url)),
    config.downloadTimeoutMs + 5000,
    'GIF 下载',
  )
  if (!buffer || typeof buffer.length !== 'number' || buffer.length === 0) throw new Error('GIF 下载为空')
  if (buffer.length > GIF_MAX_BYTES) throw new Error(`GIF 超过体积上限 ${GIF_MAX_BYTES}B`)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-gif-'))
  try {
    const input = path.join(tmpDir, 'in.gif')
    fs.writeFileSync(input, buffer)
    const dur = probeDuration(input)
    const check = checkDurationSec(dur, GIF_MAX_DURATION_SEC)
    if (!check.ok) throw new Error(check.reason)
    // t53 自适应抽帧率：短 GIF（≤3s）恒定 8fps（2s=16帧），更长按总帧 24 均摊；-frames:v 24 硬帽
    const fps = dur ? (dur <= GIF_SHORT_SEC ? GIF_SHORT_FPS : GIF_MAX_FRAMES / dur) : 1
    const out = path.join(tmpDir, 'out.mp4')
    let lastError = null
    for (const bin of FFMPEG_CANDIDATES) {
      try {
        await execFileAsync(bin, [
          '-y', '-i', input,
          '-vf', `fps=${fps}`,
          '-frames:v', String(GIF_MAX_FRAMES),
          '-pix_fmt', 'yuv420p',
          '-an',
          out,
        ], { timeout: 30000, windowsHide: true })
        if (fs.existsSync(out)) break
      } catch (error) {
        if (!fs.existsSync(out)) lastError = error
      }
    }
    if (!fs.existsSync(out)) throw new Error(`GIF 抽帧失败：${String(lastError?.message ?? 'ffmpeg 不可用').slice(0, 160)}`)
    const mp4 = fs.readFileSync(out)
    if (!mp4.length) throw new Error('GIF 抽帧产物为空')
    return mp4
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* 尽力清理 */ }
  }
}
