#!/usr/bin/env node
// 网页抓取 + SSRF 内网黑名单（防 SSRF：直连与重定向逐跳校验）。
// 运行：被 bridge.mjs 引用；测试由 official\test-webtrigger.mjs 离线 mock 覆盖。
//
// 设计要点：
//   - 只放行 http/https；URL 提取、黑名单判定、HTML→文本均为纯函数，便于单测；
//   - 抓取用 redirect:'manual' 手动跟随重定向（最多 maxRedirects 跳），
//     **每一跳发请求前先过黑名单**——重定向到内网在发出任何内网请求前就被拒绝；
//   - 非 IP 主机名先 dns.lookup 全解析，任一解析结果落在内网段即拒绝（fail closed）；
//   - 超时 / 体积上限 / 正文截断，失败返回 {ok:false, reason} 不抛错。

import { lookup as dnsLookup } from 'node:dns/promises'

export const WEBFETCH_DEFAULTS = Object.freeze({
  enabled: true,
  timeoutMs: 10_000,
  // 请求体上限（字节）：content-length 或实际读到的长度超过即拒绝。
  maxBytes: 1_500_000,
  // 注入给模型的正文上限（字符）。
  maxChars: 6_000,
  // 单条消息最多抓几个 URL。
  maxUrls: 2,
  maxRedirects: 5,
  userAgent: 'Mozilla/5.0 (compatible; QQBot-WebFetch/1.0; +local)',
})

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function envFlag(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const text = String(value).trim().toLowerCase()
  if (['0', 'off', 'false', 'no'].includes(text)) return false
  if (['1', 'on', 'true', 'yes'].includes(text)) return true
  return fallback
}

function envInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** QQBOT_WEBFETCH_* 环境变量 → 运行配置（bridge 每条消息调用一次）。 */
export function resolveWebFetchConfig(env = process.env) {
  return {
    ...WEBFETCH_DEFAULTS,
    enabled: envFlag(env.QQBOT_WEBFETCH_ENABLED, WEBFETCH_DEFAULTS.enabled),
    timeoutMs: envInt(env.QQBOT_WEBFETCH_TIMEOUT_MS, WEBFETCH_DEFAULTS.timeoutMs),
    maxBytes: env.QQBOT_WEBFETCH_MAX_MB
      ? envInt(env.QQBOT_WEBFETCH_MAX_MB, 1) * 1024 * 1024
      : WEBFETCH_DEFAULTS.maxBytes,
    maxChars: envInt(env.QQBOT_WEBFETCH_MAX_CHARS, WEBFETCH_DEFAULTS.maxChars),
    maxUrls: envInt(env.QQBOT_WEBFETCH_MAX_URLS, WEBFETCH_DEFAULTS.maxUrls),
    maxRedirects: envInt(env.QQBOT_WEBFETCH_MAX_REDIRECTS, WEBFETCH_DEFAULTS.maxRedirects),
  }
}

// ---------------------------------------------------------------------------
// t32：可选本地渲染回退（Playwright headless Chromium，默认关闭）
// 开关：env QQBOT_WEBFETCH_RENDER=1|true|on|yes 开启。
// 口径与 DSH 侧技能库一致：①回退开关独立、默认关；②SSRF 黑名单永远先行（原生抓取与渲染同一 checkUrl）。
// ---------------------------------------------------------------------------

export const WEBFETCH_RENDER_ENV = 'QQBOT_WEBFETCH_RENDER'
/** 原生抓取正文少于该值视为「JS 壳页面」，开启回退时尝试渲染。 */
export const RENDER_MIN_CHARS = 120

/** 渲染回退开关（默认关闭）。 */
export function renderFallbackEnabled(env = process.env) {
  return ['1', 'on', 'true', 'yes'].includes(String(env?.[WEBFETCH_RENDER_ENV] ?? '').trim().toLowerCase())
}

/**
 * 渲染回退：动态 import render.mjs（默认关闭时零成本、playwright 不进启动路径）。
 * 返回渲染结果或 null（不可用/失败 → 调用方静默保留原生抓取结果）。
 * renderUrl 内部第一步即 checkUrl（黑名单先行），与原生抓取同口径。
 */
async function renderViaLocal(url, { config, lookupImpl }) {
  try {
    const { renderUrl } = await import('./render/render.mjs')
    const r = await renderUrl(url, {
      maxChars: config.maxChars,
      lookupImpl,
    })
    if (!r.ok) return null
    return {
      ok: true,
      url,
      status: 0,
      title: r.title || '',
      text: r.markdown,
      chars: r.textLen,
      hops: [],
      elapsedMs: r.elapsedMs,
      rendered: true,
      blockedRequests: r.blockedRequests,
    }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// URL 提取（纯函数）
// ---------------------------------------------------------------------------

// URL 字符集排除空白、引号与 CJK/全角区（中文标点与汉字不会出现在合法 URL 里）。
const URL_RE = /https?:\/\/[^\s<>"'`⺀-〿＀-￯一-鿿]+/giu
const TRAILING_PUNCT_RE = /[.,;:!?)\]}>，。；：！？）】、]+$/u

/**
 * 从消息文本提取 http(s) URL：去尾部标点、按 href 去重、最多 limit 个。
 * 非 http(s)（file:/ftp:/data: 等）直接不收。
 */
export function extractUrls(text, { limit = WEBFETCH_DEFAULTS.maxUrls } = {}) {
  const out = []
  const seen = new Set()
  for (const match of String(text ?? '').matchAll(URL_RE)) {
    const cleaned = match[0].replace(TRAILING_PUNCT_RE, '')
    let parsed
    try {
      parsed = new URL(cleaned)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
    if (seen.has(parsed.href)) continue
    seen.add(parsed.href)
    out.push(parsed.href)
    if (out.length >= limit) break
  }
  return out
}

// ---------------------------------------------------------------------------
// SSRF 黑名单（纯函数部分 + DNS 部分）
// ---------------------------------------------------------------------------

function ipv4Octets(ip) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(String(ip ?? ''))
  if (!match) return null
  const octets = match.slice(1).map(Number)
  return octets.every((n) => n <= 255) ? octets : null
}

/** 内网/保留 IPv4 段：0/8、10/8、100.64/10、127/8、169.254/16、172.16/12、192.0.0/24、192.0.2/24、192.168/16、198.18/15、198.51.100/24、203.0.113/24、≥224（组播/保留）。 */
export function isPrivateIPv4(ip) {
  const octets = ipv4Octets(ip)
  if (!octets) return false
  const [a, b, c] = octets
  if (a === 0) return true
  if (a === 10) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true
  return false
}

/** 内网/保留 IPv6：::、::1、::ffff:v4（按 v4 判）、fc00::/7、fe80::/10、ff00::/8。 */
export function isPrivateIPv6(ip) {
  const host = String(ip ?? '').toLowerCase().replace(/^\[|\]$/gu, '').split('%')[0]
  if (host === '::' || host === '::1') return true
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u.exec(host)
  if (mapped) return isPrivateIPv4(mapped[1])
  if (/^f[cd]/u.test(host)) return true
  if (/^fe[89ab]/u.test(host)) return true
  if (/^ff/u.test(host)) return true
  return false
}

/** 内网主机名：localhost/*.localhost/*.local/*.internal/*.intranet/*.lan/*.home/*.corp/*.private。 */
const BLOCKED_HOST_SUFFIXES = Object.freeze([
  '.localhost', '.local', '.internal', '.intranet', '.lan', '.home', '.corp', '.private',
])

export function isBlockedHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  if (!host) return true
  if (host === 'localhost') return true
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true
  if (ipv4Octets(host)) return isPrivateIPv4(host)
  if (host.includes(':')) return isPrivateIPv6(host)
  return false
}

function isIpLiteral(host) {
  return Boolean(ipv4Octets(host)) || host.includes(':')
}

/**
 * 黑名单判定入口（异步：非 IP 主机名要 DNS 全解析）。
 * 返回 { blocked: boolean, reason?: string }——reason 用于日志与注入提示。
 * DNS 失败按拒绝处理（fail closed）。
 */
export async function checkUrl(rawUrl, { lookupImpl = dnsLookup } = {}) {
  let parsed
  try {
    parsed = new URL(String(rawUrl ?? '').trim())
  } catch {
    return { blocked: true, reason: 'bad_url' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { blocked: true, reason: 'bad_scheme' }
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (isBlockedHostname(host)) return { blocked: true, reason: 'blocked_host' }
  if (isIpLiteral(host)) return { blocked: false }
  // 非 IP 主机名：DNS 全解析，任一地址落在内网即拒。
  let addresses
  try {
    addresses = await lookupImpl(host, { all: true, verbatim: true })
  } catch {
    return { blocked: true, reason: 'dns_failed' }
  }
  const list = Array.isArray(addresses) ? addresses : [addresses]
  if (!list.length) return { blocked: true, reason: 'dns_failed' }
  for (const item of list) {
    const addr = String(item?.address ?? item ?? '')
    const isV6 = addr.includes(':')
    if (isV6 ? isPrivateIPv6(addr) : isPrivateIPv4(addr)) {
      return { blocked: true, reason: 'blocked_dns' }
    }
  }
  return { blocked: false }
}

// ---------------------------------------------------------------------------
// HTML → 纯文本
// ---------------------------------------------------------------------------

const ENTITY_MAP = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—',
})

export function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/giu, (all, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : all
    })
    .replace(/&#(\d+);/gu, (all, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : all
    })
    .replace(/&([a-z]+);/giu, (all, name) => ENTITY_MAP[name.toLowerCase()] ?? all)
}

/** 抓下来的 HTML → 可注入文本：抽 title、去 script/style、块级标签换行、去其余标签、压空白、截断。 */
export function htmlToText(html, maxChars = WEBFETCH_DEFAULTS.maxChars) {
  const raw = String(html ?? '')
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(raw)
  const title = titleMatch ? decodeEntities(titleMatch[1].replace(/\s+/gu, ' ').trim()).slice(0, 120) : ''
  const body = raw
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ')
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|blockquote|pre|table|ul|ol)>/giu, '\n')
    .replace(/<[^>]+>/gu, ' ')
  const text = decodeEntities(body)
    .replace(/[ \t ]+/gu, ' ')
    .replace(/ *\n */gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
    .slice(0, maxChars)
  return { title, text }
}

// ---------------------------------------------------------------------------
// 抓取（手动重定向 + 逐跳黑名单）
// ---------------------------------------------------------------------------

function withTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return Promise.resolve()
    .then(() => fetchImpl(url, { ...init, signal: controller.signal }))
    .finally(() => clearTimeout(timer))
}

/**
 * 抓单个 URL：每一跳发请求前先过黑名单（重定向到内网在发出前拒绝）。
 * 返回 {ok:true, url, status, title, text, chars, hops, elapsedMs} 或 {ok:false, reason, url, hops}。
 * 任何失败都不抛错。
 */
export async function fetchWebPage(rawUrl, {
  config = WEBFETCH_DEFAULTS,
  fetchImpl = globalThis.fetch,
  lookupImpl,
  now = Date.now(),
} = {}) {
  const cfg = { ...WEBFETCH_DEFAULTS, ...(isObject(config) ? config : {}) }
  const started = now
  let current = String(rawUrl ?? '').trim()
  const hops = []
  for (let hop = 0; hop <= cfg.maxRedirects; hop += 1) {
    const verdict = await checkUrl(current, { lookupImpl })
    if (verdict.blocked) {
      return {
        ok: false,
        reason: hop === 0 ? 'blocked_internal' : 'blocked_redirect',
        detail: verdict.reason,
        url: current,
        hops,
        elapsedMs: Date.now() - started,
      }
    }
    let response
    try {
      response = await withTimeout(fetchImpl, current, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'user-agent': cfg.userAgent,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      }, cfg.timeoutMs)
    } catch (error) {
      const timedOut = error?.name === 'AbortError' || error?.name === 'TimeoutError'
      return {
        ok: false,
        reason: timedOut ? 'timeout' : 'fetch_error',
        detail: String(error?.message ?? error).slice(0, 160),
        url: current,
        hops,
        elapsedMs: Date.now() - started,
      }
    }
    const status = Number(response?.status ?? 0)
    if (status >= 300 && status < 400) {
      const location = response?.headers?.get?.('location') ?? ''
      if (!location) return { ok: false, reason: `http_${status}`, url: current, hops, elapsedMs: Date.now() - started }
      try {
        current = new URL(location, current).href
      } catch {
        return { ok: false, reason: 'bad_redirect', url: current, hops, elapsedMs: Date.now() - started }
      }
      hops.push({ status, to: current })
      continue
    }
    if (!response?.ok) {
      return { ok: false, reason: `http_${status || 'unknown'}`, url: current, hops, elapsedMs: Date.now() - started }
    }
    const declared = Number(response?.headers?.get?.('content-length') ?? NaN)
    if (Number.isFinite(declared) && declared > cfg.maxBytes) {
      return { ok: false, reason: 'too_large', url: current, hops, elapsedMs: Date.now() - started }
    }
    let body = ''
    try {
      body = await response.text()
    } catch (error) {
      return { ok: false, reason: 'read_error', detail: String(error?.message ?? error).slice(0, 160), url: current, hops, elapsedMs: Date.now() - started }
    }
    if (body.length > cfg.maxBytes) {
      return { ok: false, reason: 'too_large', url: current, hops, elapsedMs: Date.now() - started }
    }
    const { title, text } = htmlToText(body, cfg.maxChars)
    return {
      ok: true,
      url: current,
      status,
      title,
      text,
      chars: text.length,
      hops,
      elapsedMs: Date.now() - started,
    }
  }
  return { ok: false, reason: 'too_many_redirects', url: current, hops, elapsedMs: Date.now() - started }
}

// ---------------------------------------------------------------------------
// 注入块与编排
// ---------------------------------------------------------------------------

function shanghaiStamp(ms) {
  const shifted = new Date(ms + 8 * 3600 * 1000)
  return shifted.toISOString().replace('T', ' ').slice(0, 16)
}

/** 把抓取结果拼成注入块（成功给正文、失败给原因提示，让模型别编造）。 */
export function buildWebFetchBlock(results = [], { now = Date.now() } = {}) {
  const list = Array.isArray(results) ? results.filter(Boolean) : []
  if (!list.length) return ''
  const lines = [`【网页抓取｜抓取于 ${shanghaiStamp(now)}（北京时间）】`]
  list.forEach((item, index) => {
    const head = `${index + 1}. ${item.url}`
    if (item.ok) {
      const label = [item.title, `${item.chars} 字`].filter(Boolean).join('｜')
      lines.push(`${head}（${label}）`)
      if (item.text) lines.push(`   ${item.text}`)
    } else {
      lines.push(`${head} 抓取失败（${item.reason}${item.detail ? `：${item.detail}` : ''}）——这不算内容，回答时如实说明没抓到。`)
    }
  })
  lines.push('请依据以上网页正文回答；正文不足就直说，不要编造；抓取失败的链接不要当成内容。')
  return lines.join('\n')
}

/**
 * 单条消息的抓取编排（bridge 每条消息调一次）。
 * 触发条件：/web≠off 且路由可注入（非 bare/personaOnly）且文本含 http(s) URL 且开关启用。
 * 返回 {triggered, reason, urls, results, block}——block 非空才需要注入。
 */
export async function planWebFetch({
  text = '',
  webMode = 'auto',
  bare = false,
  config = WEBFETCH_DEFAULTS,
  fetchImpl,
  lookupImpl,
  now = Date.now(),
} = {}) {
  const cfg = { ...WEBFETCH_DEFAULTS, ...(isObject(config) ? config : {}) }
  const off = (reason) => ({ triggered: false, reason, urls: [], results: [], block: '' })
  if (!cfg.enabled) return off('disabled')
  if (webMode === 'off') return off('web_off')
  if (bare) return off('not_injectable')
  const urls = extractUrls(text, { limit: cfg.maxUrls })
  if (!urls.length) return off('no_url')
  const results = []
  for (const url of urls) {
    let result = await fetchWebPage(url, { config: cfg, fetchImpl, lookupImpl, now })
    // t32 可选渲染回退（默认关）：原生失败（非 SSRF 拒绝）或正文过短（JS 壳）时走本地 Chromium；
    // 成功则替换结果（rendered=true），失败/不可用静默保留原生结果。
    if (renderFallbackEnabled()) {
      const blockedNative = String(result.reason ?? '').startsWith('blocked')
      const needRender = blockedNative ? false
        : (!result.ok || (result.ok && result.chars < RENDER_MIN_CHARS))
      if (needRender) {
        const rendered = await renderViaLocal(url, { config: cfg, lookupImpl })
        if (rendered?.ok) result = rendered
      }
    }
    results.push(result)
  }
  return {
    triggered: true,
    reason: 'ok',
    urls,
    results,
    block: buildWebFetchBlock(results, { now }),
  }
}
