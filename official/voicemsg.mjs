#!/usr/bin/env node
// voicemsg.mjs — 语音消息转写（t53）：QQ 语音附件 → 嗅探格式 → ffmpeg 解码 wav → whisper small → 文本当消息内容用。
//
// 摸底结论（2026-11-04）：
//   - QQ/NapCat 语音 = SILK v3（腾讯头 \x02#!SILK_V3 或裸 #!SILK_V3；来源 hermes-agent#105154、QQ 富媒体文档）；
//     本机 ffmpeg（gyan essentials）解码器实测仅 amrnb/amrwb、**无 silk**；pypi 镜像 pysilk-v3 无包
//     → silk 走失败回退（bridge 保留既有「听不到声音」占位，不崩）。
//   - amr/wav/mp3/m4a/ogg 由 ffmpeg 解码（-ar 16000 -ac 1 pcm_s16le）→ whisper small 转写。
//   - whisper 环境 = 可用 QQBOT_VOICE_PYTHON 指向的 Python 环境（openai-whisper 20250625）+ small.pt 461MB（~/.cache/whisper），
//     ffmpeg 在 PATH（whisper 内部调用依赖）；与 video-read transcribe() 同款一次性 spawn。
// 失败一律 {ok:false, reason} 不抛 → bridge 回退既有占位不崩。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { downloadAttachment } from './vision.mjs'

export const VOICE_MAX_BYTES = 2 * 1024 * 1024
export const VOICE_TIMEOUT_MS = 15000
const FFMPEG = process.env.VIDEO_READ_FFMPEG || 'ffmpeg'
const WHISPER_PY = process.env.QQBOT_VOICE_PYTHON || 'python'

/** 按魔数嗅探语音容器格式（silk/amr/wav/mp3/m4a/ogg/unknown）。 */
export function sniffAudioFormat(buf) {
  if (!buf || typeof buf.length !== 'number' || buf.length < 4) return 'unknown'
  const s = buf.slice(0, 16).toString('latin1')
  if (s.includes('#!SILK_V3')) return 'silk'
  if (s.startsWith('#!AMR')) return 'amr'
  if (s.startsWith('RIFF') && s.slice(8, 12) === 'WAVE') return 'wav'
  if (s.startsWith('ID3')) return 'mp3'
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3'
  if (s.slice(4, 8) === 'ftyp') return 'm4a'
  if (s.startsWith('OggS')) return 'ogg'
  return 'unknown'
}

/** ffmpeg 解码任意容器 → 16k 单声道 wav（silk 无解码器，调用方先拦）。 */
export function decodeToWav({ inPath, outPath, ffmpegPath = FFMPEG, timeoutMs = 20000 } = {}) {
  const r = spawnSync(ffmpegPath, ['-y', '-i', inPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', outPath],
    { encoding: 'utf8', timeout: timeoutMs, windowsHide: true })
  if (r.status !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
    return { ok: false, reason: `ffmpeg_decode_${r.status ?? 'timeout'}` }
  }
  return { ok: true }
}

/** whisper small 一次性转写（与 video-read transcribe 同模式）；失败 {ok:false} 不抛。 */
export function whisperTranscribe(wavPath, { python = WHISPER_PY, model = 'small', timeoutMs = 60000, ffmpegPath = FFMPEG } = {}) {
  const outFile = `${wavPath}.transcript.json`
  const py = [
    'import sys,json,whisper',
    'm=whisper.load_model(sys.argv[1])',
    'r=m.transcribe(sys.argv[2], language="zh")',
    'json.dump({"text": r.get("text","")}, open(sys.argv[3],"w",encoding="utf-8"), ensure_ascii=False)',
  ].join(';')
  const r = spawnSync(python, ['-X', 'utf8', '-c', py, model, wavPath, outFile],
    {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      // whisper 内部用 PATH 找 ffmpeg 解码；node 环境 PATH 未必带 → 显式前置 ffmpeg 目录
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PATH: `${path.dirname(ffmpegPath)};${process.env.PATH || ''}` },
    })
  try {
    if (fs.existsSync(outFile)) {
      const text = String(JSON.parse(fs.readFileSync(outFile, 'utf8')).text ?? '').trim()
      fs.rmSync(outFile, { force: true })
      if (text) return { ok: true, text }
      return { ok: false, reason: 'empty_transcript' }
    }
  } catch { /* 落到统一失败 */ }
  return { ok: false, reason: `whisper_failed:${String(r.stderr || '').slice(-120)}` }
}

/**
 * 语音附件 → 转写文本。任何失败返回 {ok:false, reason}（不抛）。
 * silk/unknown → 直接回退（bridge 保留既有占位）。
 * t18 B2：`enabled=false`（config.voice.asr.enabled=false，缺省沿用 voice 总开关）时**首行直接返回**
 * {ok:false, reason:'asr_disabled'}——不下载附件、不解码、不 spawn ffmpeg/whisper、不加载 461MB 模型。
 */
export async function transcribeVoiceAttachment({
  url,
  token = '',
  fetchImpl,
  downloadImpl,
  ffmpegPath = FFMPEG,
  python = WHISPER_PY,
  timeoutMs = VOICE_TIMEOUT_MS,
  enabled = true,
} = {}) {
  // 关闭时零副作用：这一行必须在任何下载/解码/子进程之前。
  if (enabled !== true) return { ok: false, reason: 'asr_disabled' }
  try {
    const download = typeof downloadImpl === 'function'
      ? downloadImpl
      : (target) => downloadAttachment(target, { token, timeoutMs, maxBytes: VOICE_MAX_BYTES, fetchImpl })
    const buffer = await Promise.race([
      Promise.resolve().then(() => download(url)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('voice_download_timeout')), timeoutMs + 5000)),
    ])
    if (!buffer || typeof buffer.length !== 'number' || buffer.length === 0) return { ok: false, reason: 'empty_download' }
    if (buffer.length > VOICE_MAX_BYTES) return { ok: false, reason: 'too_large' }
    const format = sniffAudioFormat(buffer)
    // t18 B2 备注：SILK 目前仍无解码器（本机 ffmpeg 无 silk，pypi 无 pysilk-v3 包），
    // 保持既有「占位回退」不崩；本任务不改这条链路，只在注释里标注现状。
    if (format === 'silk') return { ok: false, reason: 'silk_unsupported' }
    if (format === 'unknown') return { ok: false, reason: 'unknown_format' }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voicemsg-'))
    try {
      const inPath = path.join(tmpDir, `in.${format}`)
      const outPath = path.join(tmpDir, 'in.wav')
      fs.writeFileSync(inPath, buffer)
      const dec = decodeToWav({ inPath, outPath, ffmpegPath })
      if (!dec.ok) return { ok: false, reason: dec.reason }
      const tr = whisperTranscribe(outPath, { python })
      if (!tr.ok) return { ok: false, reason: tr.reason }
      return { ok: true, text: tr.text, format }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* 尽力清理 */ }
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error).slice(0, 100) }
  }
}
