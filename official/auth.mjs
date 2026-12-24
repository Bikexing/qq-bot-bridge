#!/usr/bin/env node
// QQ 官方机器人鉴权（API v2）
// 职责：用 AppID + AppSecret 调 POST https://bots.qq.com/app/getAppAccessToken 换 access_token。
// 约定：
//   - 零第三方依赖，只用 Node 内置 fetch（Node 18+；本项目运行于 Node 24）。
//   - token 只放内存，提前 60 秒刷新；不打印、不落盘、不写日志。
//   - 并发调用共享同一个刷新请求，避免把鉴权接口打爆。
//   - --check-config 不会走到这里，因此离线自检不会发出任何网络请求。

export const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
export const EARLY_REFRESH_MS = 60_000
export const DEFAULT_TIMEOUT_MS = 15_000

let cache = {
  appId: '',
  token: '',
  expiresAt: 0,
  obtainedAt: 0,
  refreshes: 0,
}
let inflight = null

export class TokenError extends Error {
  constructor(message, { code = null, status = 0 } = {}) {
    super(message)
    this.name = 'TokenError'
    this.code = code
    this.status = status
  }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

export function hasCredentials({ appId, appSecret } = {}) {
  return isNonEmptyString(appId) && isNonEmptyString(appSecret)
}

export function clearTokenCache() {
  cache = { appId: '', token: '', expiresAt: 0, obtainedAt: 0, refreshes: 0 }
  inflight = null
}

// 只暴露“有没有、还剩多久、刷新过几次”，绝不返回 token 本身。
export function getTokenSnapshot(now = Date.now()) {
  const hasToken = Boolean(cache.token)
  return {
    hasToken,
    valid: hasToken && now < cache.expiresAt,
    expiresInSec: hasToken ? Math.max(0, Math.round((cache.expiresAt - now) / 1000)) : 0,
    refreshes: cache.refreshes,
    obtainedAt: cache.obtainedAt || null,
  }
}

async function requestToken({ appId, appSecret, timeoutMs, fetchImpl, now }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ appId, clientSecret: appSecret }),
      signal: controller.signal,
    })
    const raw = await response.text()
    let data = null
    if (raw) {
      try {
        data = JSON.parse(raw)
      } catch {
        data = null
      }
    }
    if (!response.ok) {
      const code = Number(data?.code)
      const message = data?.message || data?.msg || `HTTP ${response.status}`
      throw new TokenError(
        `获取 access_token 失败（HTTP ${response.status}${Number.isFinite(code) ? `, code=${code}` : ''}）：${String(message).slice(0, 200)}`,
        { code: Number.isFinite(code) ? code : null, status: response.status },
      )
    }
    if (!data || !isNonEmptyString(data.access_token)) {
      throw new TokenError('access_token 响应缺少 access_token 字段')
    }
    const expiresIn = Number(data.expires_in)
    const ttlMs = Number.isFinite(expiresIn) && expiresIn > 0
      ? Math.min(expiresIn, 86_400) * 1000
      : 7_200_000 // 文档通常为 7200 秒；响应异常时按 2 小时处理
    const obtainedAt = now()
    cache = {
      appId,
      token: data.access_token.trim(),
      expiresAt: obtainedAt + ttlMs,
      obtainedAt,
      refreshes: cache.appId === appId ? cache.refreshes + 1 : 1,
    }
    return { token: cache.token, expiresAt: cache.expiresAt, cached: false }
  } catch (error) {
    if (error instanceof TokenError) throw error
    if (error?.name === 'AbortError') {
      throw new TokenError(`获取 access_token 超时（${timeoutMs}ms）`)
    }
    throw new TokenError(`获取 access_token 网络错误：${error?.message || String(error)}`)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 获取 access_token。默认复用内存缓存；距离过期不足 60 秒时自动刷新。
 * @param {object} options
 * @param {string} options.appId
 * @param {string} options.appSecret
 * @param {boolean} [options.forceRefresh] 强制刷新（401 重试用）
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.now] 便于测试注入时间
 * @returns {Promise<{token: string, expiresAt: number, cached: boolean}>}
 */
export async function getAccessToken({
  appId,
  appSecret,
  forceRefresh = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  if (!hasCredentials({ appId, appSecret })) {
    throw new TokenError('AppID/AppSecret 未配置，无法获取 access_token')
  }
  if (typeof fetchImpl !== 'function') {
    throw new TokenError('当前 Node 没有全局 fetch（需要 Node 18+）')
  }
  const appIdText = appId.trim()
  const appSecretText = appSecret.trim()

  if (
    !forceRefresh
    && cache.token
    && cache.appId === appIdText
    && now() < cache.expiresAt - EARLY_REFRESH_MS
  ) {
    return { token: cache.token, expiresAt: cache.expiresAt, cached: true }
  }

  if (inflight && inflight.appId === appIdText) return inflight.promise

  const promise = requestToken({
    appId: appIdText,
    appSecret: appSecretText,
    timeoutMs,
    fetchImpl,
    now,
  })
  inflight = { appId: appIdText, promise }
  try {
    return await promise
  } finally {
    if (inflight && inflight.promise === promise) inflight = null
  }
}

/**
 * 给 api.mjs / ws.mjs 用的轻量 token provider。
 * get({forceRefresh}) 返回 token 字符串；snapshot() 只返回安全摘要。
 */
export function createTokenProvider({
  appId,
  appSecret,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  return {
    async get({ forceRefresh = false } = {}) {
      const result = await getAccessToken({
        appId,
        appSecret,
        forceRefresh,
        timeoutMs,
        fetchImpl,
        now,
      })
      return result.token
    },
    snapshot() {
      return getTokenSnapshot(now())
    },
  }
}
