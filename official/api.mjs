#!/usr/bin/env node
// QQ 官方机器人 API v2 客户端（零依赖）
// 已实现：
//   - sendC2C(openid, content, msgId, msgSeq) -> POST /v2/users/{openid}/messages
//   - getMe()                                  -> GET  /users/@me
// 约定：
//   - Authorization: "QQBot <access_token>"，token 只经 getToken 注入，绝不写日志。
//   - 任意接口返回 401 时强制刷新 token 并重试一次；仍失败则抛 ApiError。
//   - 沙箱/正式环境由 baseURL 决定；默认配置 sandbox=true 用沙箱域名。

export const API_BASES = Object.freeze({
  sandbox: 'https://sandbox.api.sgroup.qq.com',
  production: 'https://api.sgroup.qq.com',
})

export class ApiError extends Error {
  constructor(message, { status = 0, code = null, method = '', path = '', details = '' } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.method = method
    this.path = path
    this.details = details
  }
}

export function resolveApiBase(sandbox) {
  return sandbox === true ? API_BASES.sandbox : API_BASES.production
}

/**
 * 构造与真实发送完全一致的 C2C 消息体，供 --dry-run 复用。
 * msg_id/msg_seq 是“被动回复”凭据；主动消息没有 msg_id，但官方 Bot 不允许主动私聊。
 */
export function buildC2CBody(content, msgId, msgSeq) {
  const text = String(content ?? '').trim()
  if (!text) throw new ApiError('C2C 消息内容为空')
  const body = { content: text, msg_type: 0 }
  if (msgId !== undefined && msgId !== null && String(msgId).trim() !== '') {
    body.msg_id = String(msgId).trim()
  }
  if (Number.isInteger(msgSeq) && msgSeq > 0) {
    body.msg_seq = msgSeq
  }
  return body
}

function truncate(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function createQQApi({
  baseURL,
  getToken,
  timeoutMs = 20_000,
  fetchImpl = globalThis.fetch,
  onLog = () => {},
} = {}) {
  if (!baseURL) throw new ApiError('createQQApi 需要 baseURL')
  if (typeof getToken !== 'function') throw new ApiError('createQQApi 需要 getToken 函数')
  if (typeof fetchImpl !== 'function') throw new ApiError('当前 Node 没有全局 fetch（需要 Node 18+）')

  let root
  try {
    root = new URL(String(baseURL)).toString().replace(/\/+$/, '')
  } catch {
    throw new ApiError(`QQ API baseURL 不是合法 URL：${baseURL}`)
  }

  async function request(method, path, body) {
    let authRetried = false
    for (;;) {
      const token = await getToken({ forceRefresh: authRetried })
      const started = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const headers = {
          authorization: `QQBot ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': 'dsh-qq-official/0.1 (+node)',
        }
        const response = await fetchImpl(`${root}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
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

        if (response.status === 401 && !authRetried) {
          authRetried = true
          onLog('warn', 'api_auth_retry', { method, path, status: 401 })
          continue
        }

        if (!response.ok) {
          const numericCode = Number(data?.code)
          const code = Number.isFinite(numericCode) ? numericCode : null
          const message = data?.message || data?.msg || (raw ? truncate(raw, 300) : '')
          throw new ApiError(
            `QQ API ${method} ${path} 失败（HTTP ${response.status}${code !== null ? `, code=${code}` : ''}）：${message || '无错误信息'}`,
            { status: response.status, code, method, path, details: message ? truncate(message, 300) : '' },
          )
        }

        if (data === null && raw) {
          throw new ApiError(`QQ API ${method} ${path} 返回了非 JSON 内容（HTTP ${response.status}）`, {
            status: response.status,
            method,
            path,
            details: truncate(raw, 300),
          })
        }

        return {
          data: data ?? {},
          status: response.status,
          durationMs: Date.now() - started,
        }
      } catch (error) {
        if (error instanceof ApiError) throw error
        if (error?.name === 'AbortError') {
          throw new ApiError(`QQ API ${method} ${path} 超时（${timeoutMs}ms）`, { method, path })
        }
        throw new ApiError(`QQ API ${method} ${path} 网络错误：${error?.message || String(error)}`, {
          method,
          path,
        })
      } finally {
        clearTimeout(timer)
      }
    }
  }

  /**
   * 私聊被动回复：POST /v2/users/{openid}/messages
   * @param {string} openid 用户 openid（事件 author.user_openid / author.id）
   * @param {string} content 回复文本（纯文本）
   * @param {string} msgId 收到的消息 id（被动回复必需）
   * @param {number} msgSeq 同一 msg_id 下递增的回复序号
   */
  async function sendC2C(openid, content, msgId, msgSeq) {
    const id = String(openid ?? '').trim()
    if (!id) throw new ApiError('sendC2C: openid 为空')
    const body = buildC2CBody(content, msgId, msgSeq)
    const path = `/v2/users/${encodeURIComponent(id)}/messages`
    const result = await request('POST', path, body)
    onLog('info', 'api_send_c2c', {
      openid: id,
      msgSeq: body.msg_seq ?? null,
      hasMsgId: Boolean(body.msg_id),
      status: result.status,
      durationMs: result.durationMs,
      apiMessageId: result.data?.id ?? null,
    })
    return {
      ...result,
      request: { method: 'POST', path, body },
    }
  }

  /** GET /users/@me：拿到机器人自己的资料（也用于验证 token 是否有效）。 */
  async function getMe() {
    const result = await request('GET', '/users/@me')
    onLog('info', 'api_get_me', {
      status: result.status,
      durationMs: result.durationMs,
      id: result.data?.id ?? null,
      username: result.data?.username ?? null,
    })
    return result.data ?? {}
  }

  return { sendC2C, getMe, baseURL: root }
}
