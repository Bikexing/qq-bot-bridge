// QQ 官方机器人 · 视觉通路（纯函数 + 可注入依赖，零第三方依赖）
//
// 用途：把 C2C 消息里的图片附件下载下来，转成 DeepSeek 多模态请求需要的
// data:image/...;base64,...，并拼出「人设/表情线索在 text、图片在 image_url」
// 的 messages。只有 config.vision.enabled=true 且 scope 命中时才由 bridge 调用。
//
// 安全边界（本模块负责）：
//   - 只处理当前这条消息的 attachments，不跨消息取图；
//   - 单张超过 maxBytes、张数超过 maxImages、base64 总量超过 8MB 一律丢弃；
//   - 不读日志、不落盘、不打印 URL / base64 / token；
//   - 下载失败 / 401 / 403 / 超时 / 非 2xx 一律抛错，由调用方降级到文本路径。
//
// 本模块不联网（downloadAttachment 默认用 globalThis.fetch，测试可注入 fetchImpl）。

import { buildUserPreamble } from '../persona/identity-guard.mjs'
import { injectEmojiHint } from './emoji.mjs'

export const VISION_DEFAULTS = Object.freeze({
  enabled: false,
  scope: 'cloud',
  model: 'deepseek-flash',
  maxTokens: 2000,
  maxImages: 2,
  maxBytes: 5 * 1024 * 1024,
  timeoutMs: 60_000,
})

export const VISION_SCOPES = Object.freeze(['cloud', 'all', 'off'])

// 图片文件本身最大 5MB 时，base64 约 6.7MB；再叠加 JSON/文本就接近 8MB。
// 这里按 base64 字符串总长度做硬上限，超过直接丢弃（不发超大请求）。
export const MAX_VISION_REQUEST_BYTES = 8 * 1024 * 1024

export const VISION_FALLBACK_NOTICE = '【图片】这次图没拿到，别假装看见内容。'

const IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

const MAGIC_TYPES = Object.freeze([
  { type: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { type: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { type: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] },
])

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  return null
}

function normalizeType(value) {
  const type = String(value ?? '').trim().toLowerCase().split(';')[0].trim()
  if (type === 'image/jpg') return 'image/jpeg'
  return type
}

// 按文件头识别真实图片类型；识别不了返回 null。
export function sniffImageType(buffer) {
  const buf = toBuffer(buffer)
  if (!buf || buf.length < 4) return null
  for (const entry of MAGIC_TYPES) {
    if (entry.bytes.length > buf.length) continue
    if (entry.bytes.every((byte, index) => buf[index] === byte)) return entry.type
  }
  // WEBP: "RIFF" .... "WEBP"
  if (buf.length >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return null
}

export function normalizeImageContentType(value) {
  const type = normalizeType(value)
  return IMAGE_TYPES.includes(type) ? type : ''
}

// 转 data URL：优先按 magic 校正；magic 未知时只在声明的 image/* 合法时使用声明值。
export function toDataUrl(buffer, contentType = '') {
  const buf = toBuffer(buffer)
  if (!buf || buf.length === 0) throw new Error('图片为空，无法转换 data URL')
  const declared = normalizeImageContentType(contentType)
  const sniffed = sniffImageType(buf)
  const type = sniffed || declared
  if (!type) throw new Error('不是可识别的图片（仅支持 png/jpeg/webp/gif）')
  return `data:${type};base64,${buf.toString('base64')}`
}

function contentTypeOfAttachment(item) {
  const type = normalizeType(item?.content_type ?? item?.contentType ?? item?.type)
  if (type === 'image' || type.startsWith('image/')) return type
  return ''
}

// 只取当前消息里的图片附件：
//   - 非 image/* 直接忽略（不计入 dropped，避免文件/语音污染降级判断）；
//   - 缺 url / 超过 maxBytes / 超过 maxImages 的图片放进 dropped，调用方据此降级；
//   - 返回的 url 只给调用方下载用，禁止写日志。
export function pickImageAttachments(attachments, options = {}) {
  const maxImages = Number.isFinite(Number(options.maxImages))
    ? Math.max(0, Math.floor(Number(options.maxImages)))
    : VISION_DEFAULTS.maxImages
  const maxBytes = Number(options.maxBytes) > 0
    ? Math.floor(Number(options.maxBytes))
    : VISION_DEFAULTS.maxBytes
  const list = Array.isArray(attachments) ? attachments : []
  const picked = []
  const dropped = []
  let ignored = 0
  let imageCandidates = 0

  for (const raw of list) {
    const contentType = contentTypeOfAttachment(raw)
    if (!contentType) {
      ignored += 1
      continue
    }
    imageCandidates += 1
    const url = String(raw?.url ?? raw?.src ?? '').trim()
    const sizeNumber = Number(raw?.size ?? raw?.file_size ?? raw?.fileSize)
    const size = Number.isFinite(sizeNumber) && sizeNumber > 0 ? Math.floor(sizeNumber) : null
    const base = { contentType: contentType === 'image' ? '' : contentType, size }

    if (!url) {
      dropped.push({ ...base, reason: 'missing_url' })
      continue
    }
    if (size !== null && size > maxBytes) {
      dropped.push({ ...base, reason: 'too_large' })
      continue
    }
    picked.push({ url, contentType: base.contentType, size })
  }

  const images = picked.slice(0, maxImages)
  for (const item of picked.slice(maxImages)) {
    dropped.push({
      contentType: item.contentType,
      size: item.size,
      reason: 'too_many',
    })
  }

  return {
    images,
    dropped,
    ignored,
    imageCandidates,
    maxImages,
    maxBytes,
  }
}

function safeErrorDetail(error) {
  return String(error?.message || error).replace(/https?:\/\/[^\s]+/gi, '[url]')
}

async function fetchOnce(url, { token, timeoutMs, fetchImpl }) {
  // AbortSignal.timeout 覆盖整个响应体读取（不只是等响应头），避免大图慢慢流时无超时。
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined
  const headers = { accept: 'image/*, */*' }
  if (token) headers.authorization = `QQBot ${token}`
  return fetchImpl(url, {
    method: 'GET',
    headers,
    redirect: 'follow',
    ...(signal ? { signal } : {}),
  })
}

// 下载附件到 Buffer：
//   - 有 token 时先带 `Authorization: QQBot <token>`；
//   - 401/403 时自动去掉鉴权重试一次（QQ 附件 URL 有时是带签名的公开地址）；
//   - 非 2xx / 超时 / 超过 maxBytes 抛错，错误信息不含 URL / token；
//   - 不写日志、不落盘。
export async function downloadAttachment(url, options = {}) {
  const target = String(url ?? '').trim()
  if (!target) throw new Error('附件 URL 为空')
  const token = String(options.token ?? '').trim()
  const timeoutMs = Number(options.timeoutMs) > 0 ? Math.floor(Number(options.timeoutMs)) : VISION_DEFAULTS.timeoutMs
  const maxBytes = Number(options.maxBytes) > 0 ? Math.floor(Number(options.maxBytes)) : VISION_DEFAULTS.maxBytes
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境没有 fetch，无法下载附件')

  const attempt = async (useToken) => {
    try {
      return await fetchOnce(target, { token: useToken ? token : '', timeoutMs, fetchImpl })
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new Error(`附件下载超时（${timeoutMs}ms）`)
      }
      throw new Error(`附件下载失败：${safeErrorDetail(error)}`)
    }
  }

  let response = await attempt(Boolean(token))
  if ((response.status === 401 || response.status === 403) && token) {
    // 不读第一次的 body，直接丢弃；避免连接被占住。
    try {
      await response.body?.cancel?.()
    } catch {
      // 忽略
    }
    response = await attempt(false)
  }

  if (!response.ok) throw new Error(`附件下载失败（HTTP ${response.status}）`)

  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`附件超过大小上限（${maxBytes} 字节）`)
  }
  let buffer
  try {
    buffer = Buffer.from(await response.arrayBuffer())
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw new Error(`附件下载超时（${timeoutMs}ms）`)
    }
    throw new Error(`附件读取失败：${safeErrorDetail(error)}`)
  }
  if (buffer.length > maxBytes) throw new Error(`附件超过大小上限（${maxBytes} 字节）`)
  return buffer
}

// 预算规则（用户硬规矩）：
//   - 无图：永远用 model.maxTokens（线上当前 1000），绝不因文本长短变化；
//   - 有图：vision.maxTokens（默认 2000）；
//   - 只由调用方传入的 hasImage 布尔值决定，不看文本内容。
export function maxTokensFor({ hasImage = false, base = 1000, visionMax = 2000 } = {}) {
  const baseTokens = Number(base) > 0 ? Math.floor(Number(base)) : 1000
  if (!hasImage) return baseTokens
  const imageTokens = Number(visionMax) > 0 ? Math.floor(Number(visionMax)) : 2000
  return imageTokens
}

// 是否走视觉直连：只看「有图 + 开关 + scope」。
// cloud scope 只认线上路线（config/cloud 预设，或 baseURL 含 8083）；local 8081 不命中。
export function shouldUseVision({ vision, hasImage = false, routeName = '', baseURL = '' } = {}) {
  const section = vision && typeof vision === 'object' ? vision : {}
  const scopeRaw = String(section.scope ?? '').trim().toLowerCase() || 'cloud'
  const scope = VISION_SCOPES.includes(scopeRaw) ? scopeRaw : 'unknown'
  if (!hasImage) return { applies: false, reason: 'no_image', scope }
  if (section.enabled !== true) return { applies: false, reason: 'disabled', scope }
  if (scope === 'off') return { applies: false, reason: 'scope_off', scope }
  if (scope === 'all') return { applies: true, reason: 'scope_all', scope }
  if (scope === 'cloud') {
    const name = String(routeName ?? '').trim().toLowerCase()
    const url = String(baseURL ?? '')
    const isCloud = url.includes('8083')
      || name === 'cloud'
      || (name === 'config' && !url.includes('8081'))
    return { applies: isCloud, reason: isCloud ? 'cloud_route' : 'not_cloud_route', scope }
  }
  return { applies: false, reason: 'unknown_scope', scope }
}

function textFromContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
  }
  return ''
}

function imageUrlOf(image) {
  if (typeof image === 'string') return image.trim()
  if (!image || typeof image !== 'object') return ''
  return String(image.dataUrl ?? image.url ?? '').trim()
}

// 组装多模态 messages：
//   [历史（只保留文本）..., { role:'user', content:[ {type:'text',...}, {type:'image_url',...}, ... ] }]
// 人设硬性要求与表情线索都在 text 部分；图片只放最新一条；没有图片时退回普通字符串 messages。
// deps 可注入，便于单测：{ buildPreamble, injectHint }。
export function buildVisionMessages({
  persona,
  emojiHint = '',
  userText = '',
  images = [],
  history = [],
} = {}, deps = {}) {
  const buildPreamble = typeof deps.buildPreamble === 'function' ? deps.buildPreamble : buildUserPreamble
  const injectHint = typeof deps.injectHint === 'function' ? deps.injectHint : injectEmojiHint
  const personaText = typeof persona === 'string' ? persona : String(persona?.text ?? '')
  const safeHistory = (Array.isArray(history) ? history : [])
    .filter((message) => message && typeof message === 'object' && typeof message.role === 'string')
    .map((message) => ({ role: message.role, content: textFromContent(message.content) }))
    .filter((message) => message.content !== '')
    .map((message) => ({ role: message.role, content: message.content }))

  const base = [
    ...safeHistory,
    { role: 'user', content: buildPreamble(personaText, userText) },
  ]
  const withHint = emojiHint ? injectHint(base, emojiHint) : base
  const urls = (Array.isArray(images) ? images : [])
    .map(imageUrlOf)
    .filter((url) => /^data:image\//i.test(url) || /^https?:\/\//i.test(url))

  if (urls.length === 0) return withHint

  const last = withHint[withHint.length - 1]
  const lastText = typeof last?.content === 'string' ? last.content : textFromContent(last?.content)
  return [
    ...withHint.slice(0, -1),
    {
      role: 'user',
      content: [
        { type: 'text', text: lastText },
        ...urls.map((url) => ({ type: 'image_url', image_url: { url } })),
      ],
    },
  ]
}

// 降级时在最后一条 user 的「用户：」之前插一句“图没拿到”；不改变原有提示行。
export function injectVisionFallbackNotice(messages) {
  return injectEmojiHint(messages, VISION_FALLBACK_NOTICE)
}

// 已转好的 data URL 总长度（ASCII，字符数≈字节数），用于 8MB 请求体上限。
export function totalImagePayloadBytes(images = []) {
  return (Array.isArray(images) ? images : []).reduce((sum, image) => {
    const url = imageUrlOf(image)
    return sum + (url ? Buffer.byteLength(url, 'utf8') : 0)
  }, 0)
}

export function withinVisionRequestLimit(images = [], limit = MAX_VISION_REQUEST_BYTES) {
  const max = Number(limit) > 0 ? Math.floor(Number(limit)) : MAX_VISION_REQUEST_BYTES
  return totalImagePayloadBytes(images) <= max
}
