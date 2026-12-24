#!/usr/bin/env node
// QQ 官方机器人 WebSocket 客户端（零第三方依赖）
// 协议要点（2026-09 版文档）：
//   连接 wss://api.sgroup.qq.com/websocket
//   op 10 hello { heartbeat_interval }        -> 启动 op 1 心跳
//   op 2  identify { token, intents, shard, properties }
//   op 1  心跳 { d: 最近一次 s }
//   op 11 心跳 ACK
//   op 0  事件分发（t=C2C_MESSAGE_CREATE / READY / RESUMED ...）
//   op 7  服务端要求重连（保留 session 可 resume）
//   op 9  无效 session（清空 session，重新 identify）
//   断线重连：1s 起指数退避，上限 60s，带 ±20% 抖动。
// 安全：token 只出现在发给腾讯的 identify/resume 帧里，不打印、不进日志、不进错误信息。

export const WS_URL = 'wss://api.sgroup.qq.com/websocket'
export const SANDBOX_WS_URL = 'wss://sandbox.api.sgroup.qq.com/websocket'

export function resolveWsUrl(sandbox) {
  return sandbox === true ? SANDBOX_WS_URL : WS_URL
}

// 按本项目约定：私聊 C2C = 1<<25；群 = 1<<30（默认不订阅群）。
// 注：官方文档当前把 GROUP_AT_MESSAGE_CREATE 也归在 GROUP_AND_C2C_EVENT(1<<25)；
// v1 只做私聊、allowGroups 强制 false，因此群位不会被使用，启用群聊前需按最新文档复核。
export const INTENT_BITS = Object.freeze({
  C2C_MESSAGE_CREATE: 1 << 25,
  GROUP_AT_MESSAGE_CREATE: 1 << 30,
})

export function computeIntents(eventNames) {
  if (!Array.isArray(eventNames) || eventNames.length === 0) {
    throw new Error('intents 事件列表不能为空')
  }
  let bits = 0
  for (const name of eventNames) {
    const bit = INTENT_BITS[name]
    if (!bit) {
      throw new Error(`未知 intent 事件：${name}（可选：${Object.keys(INTENT_BITS).join(', ')}）`)
    }
    bits |= bit
  }
  return bits
}

export function describeIntents(bits) {
  return Object.entries(INTENT_BITS)
    .filter(([, bit]) => (bits & bit) === bit)
    .map(([name]) => name)
}

function errorText(error) {
  return String(error?.message || error || '未知错误').slice(0, 300)
}

export class QQWebSocketClient {
  constructor({
    getToken,
    intents,
    wsUrl = WS_URL,
    onEvent = () => {},
    onLog = () => {},
    WebSocketImpl = globalThis.WebSocket,
    reconnectMinMs = 1000,
    reconnectMaxMs = 60_000,
    helloTimeoutMs = 30_000,
    random = Math.random,
  } = {}) {
    if (typeof getToken !== 'function') throw new Error('QQWebSocketClient 需要 getToken 函数')
    if (typeof WebSocketImpl !== 'function') {
      throw new Error('当前 Node 没有全局 WebSocket（需要 Node 22+；本项目要求 Node 24）')
    }
    if (!Number.isInteger(intents) || intents <= 0) {
      throw new Error('QQWebSocketClient 需要正整数 intents 位掩码')
    }

    this.getToken = getToken
    this.intents = intents
    this.wsUrl = wsUrl
    this.onEvent = onEvent
    this.onLog = onLog
    this.WebSocketImpl = WebSocketImpl
    this.reconnectMinMs = Math.max(200, Number(reconnectMinMs) || 1000)
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, Number(reconnectMaxMs) || 60_000)
    this.helloTimeoutMs = Math.max(1000, Number(helloTimeoutMs) || 30_000)
    this.random = random

    this.stopped = false
    this.ws = null
    this.connecting = false
    this.ready = false
    this.sessionId = null
    this.lastSeq = null
    this.attempt = 0
    this.heartbeatInterval = null
    this.heartbeatTimer = null
    this.helloTimer = null
    this.closeFallbackTimer = null
    this.reconnectTimer = null
    this.helloReceived = false
    this.lastAckAt = 0
    this.identifyStarted = false
    this.tokenRefreshNeeded = false
  }

  start() {
    this.stopped = false
    this.connect({ resume: false })
    return this
  }

  connect({ resume = false } = {}) {
    if (this.stopped) return
    if (this.connecting || this.ws) return
    this.connecting = true
    this.helloReceived = false
    this.onLog('info', 'ws_connecting', {
      attempt: this.attempt + 1,
      resume: Boolean(resume && this.sessionId),
      url: this.wsUrl,
    })

    let ws
    try {
      ws = new this.WebSocketImpl(this.wsUrl)
    } catch (error) {
      this.connecting = false
      this.onLog('error', 'ws_construct_failed', { error: errorText(error) })
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    this.ready = false

    this.helloTimer = setTimeout(() => {
      if (this.ws !== ws || this.helloReceived || this.stopped) return
      this.onLog('warn', 'ws_hello_timeout', { timeoutMs: this.helloTimeoutMs })
      this.forceReconnect('hello_timeout')
    }, this.helloTimeoutMs)

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return
      this.connecting = false
      this.onLog('info', 'ws_open', {})
    })
    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return
      this.handleMessage(ws, event).catch((error) => {
        this.onLog('error', 'ws_message_failed', { error: errorText(error) })
      })
    })
    ws.addEventListener('error', (event) => {
      if (this.ws !== ws) return
      this.onLog('warn', 'ws_error', {
        error: errorText(event?.message || event?.error || 'WebSocket error'),
        name: String(event?.error?.name || ''),
        stack: String(event?.error?.stack || '').slice(0, 400),
      })
    })
    ws.addEventListener('close', (event) => {
      this.handleClose(ws, event)
    })
  }

  async handleMessage(ws, event) {
    let text
    if (typeof event?.data === 'string') {
      text = event.data
    } else if (event?.data && typeof event.data.text === 'function') {
      text = await event.data.text()
    } else if (event?.data) {
      text = Buffer.from(event.data).toString('utf8')
    } else {
      return
    }

    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      this.onLog('warn', 'ws_bad_json', { chars: text.length })
      return
    }

    const op = payload?.op
    if (op === 10) {
      this.handleHello(payload?.d)
      return
    }
    if (op === 0) {
      this.handleDispatch(payload)
      return
    }
    if (op === 11) {
      this.lastAckAt = Date.now()
      return
    }
    if (op === 7) {
      this.onLog('info', 'ws_reconnect_requested', {})
      this.forceReconnect('server_reconnect')
      return
    }
    if (op === 9) {
      this.onLog('warn', 'ws_invalid_session', {})
      this.resetSession()
      this.forceReconnect('invalid_session')
      return
    }
    this.onLog('debug', 'ws_op_ignored', { op })
  }

  handleHello(data) {
    this.helloReceived = true
    if (this.helloTimer) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
    const interval = Number(data?.heartbeat_interval)
    this.heartbeatInterval = Number.isFinite(interval) && interval > 0 ? Math.round(interval) : 41_250
    this.onLog('info', 'ws_hello', { heartbeatIntervalMs: this.heartbeatInterval })
    this.startHeartbeat()
    this.identifyOrResume().catch((error) => {
      this.onLog('error', 'ws_identify_failed', { error: errorText(error) })
      this.forceReconnect('identify_failed')
    })
  }

  handleDispatch(payload) {
    if (Number.isInteger(payload?.s)) this.lastSeq = payload.s
    if (payload?.t === 'READY') {
      const sessionId = payload?.d?.session_id
      if (typeof sessionId === 'string' && sessionId) this.sessionId = sessionId
      this.ready = true
      this.attempt = 0
      this.onLog('info', 'ws_ready', {
        session: Boolean(this.sessionId),
        shard: Array.isArray(payload?.d?.shard) ? payload.d.shard.join('/') : null,
      })
    } else if (payload?.t === 'RESUMED') {
      this.ready = true
      this.attempt = 0
      this.onLog('info', 'ws_resumed', { seq: this.lastSeq })
    }
    if (typeof payload?.t === 'string' && payload.t) {
      this.onEvent({ event: payload.t, data: payload.d, seq: payload.s, id: payload.id })
    }
  }

  async identifyOrResume() {
    if (this.identifyStarted || this.stopped) return
    const ws = this.ws
    if (!ws || ws.readyState !== 1) return
    this.identifyStarted = true
    try {
      const token = await this.getToken(this.tokenRefreshNeeded ? { forceRefresh: true } : {})
      this.tokenRefreshNeeded = false
      if (this.stopped || this.ws !== ws || ws.readyState !== 1) return
      const canResume = Boolean(this.sessionId) && this.lastSeq !== null
      if (canResume) {
        this.send(6, {
          token: `QQBot ${token}`,
          session_id: this.sessionId,
          seq: this.lastSeq,
        })
        this.onLog('info', 'ws_resume_sent', { seq: this.lastSeq })
      } else {
        this.send(2, {
          token: `QQBot ${token}`,
          intents: this.intents,
          shard: [0, 1],
          properties: {
            $os: 'linux',
            $browser: 'dsh-official',
            $device: 'dsh-official',
          },
        })
        this.onLog('info', 'ws_identify_sent', {
          intents: this.intents,
          intentsHex: `0x${this.intents.toString(16)}`,
          shard: '0/1',
        })
      }
    } finally {
      this.identifyStarted = false
    }
  }

  startHeartbeat() {
    this.stopHeartbeat()
    this.lastAckAt = Date.now()
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== 1 || this.stopped) return
      const now = Date.now()
      const staleAfter = this.heartbeatInterval * 2 + 10_000
      if (now - this.lastAckAt > staleAfter) {
        this.onLog('warn', 'ws_heartbeat_timeout', { sinceAckMs: now - this.lastAckAt })
        this.forceReconnect('heartbeat_timeout')
        return
      }
      this.send(1, this.lastSeq)
    }, this.heartbeatInterval)
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  send(op, d) {
    const ws = this.ws
    if (!ws || ws.readyState !== 1 || this.stopped) {
      this.onLog('warn', 'ws_send_skipped', { op })
      return false
    }
    try {
      ws.send(JSON.stringify(d === undefined ? { op } : { op, d }))
      return true
    } catch (error) {
      this.onLog('warn', 'ws_send_failed', { op, error: errorText(error) })
      return false
    }
  }

  forceReconnect(reason) {
    if (this.stopped) return
    this.stopHeartbeat()
    const ws = this.ws
    if (!ws) {
      this.scheduleReconnect()
      return
    }
    this.onLog('info', 'ws_force_reconnect', { reason })
    try {
      ws.close(4000, String(reason).slice(0, 100))
    } catch {
      // 忽略：close 事件会兜底；若不会触发，下面的兜底定时器负责重连
    }
    if (this.closeFallbackTimer) clearTimeout(this.closeFallbackTimer)
    this.closeFallbackTimer = setTimeout(() => {
      this.closeFallbackTimer = null
      if (this.ws !== ws || this.stopped) return
      this.onLog('warn', 'ws_close_timeout', { reason })
      this.ws = null
      this.connecting = false
      this.ready = false
      this.scheduleReconnect()
    }, 2500)
  }

  handleClose(ws, event) {
    if (this.ws !== ws) return
    this.ws = null
    this.connecting = false
    this.ready = false
    this.identifyStarted = false
    this.helloReceived = false
    this.stopHeartbeat()
    if (this.helloTimer) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
    if (this.closeFallbackTimer) {
      clearTimeout(this.closeFallbackTimer)
      this.closeFallbackTimer = null
    }

    const code = Number(event?.code) || 0
    const reason = String(event?.reason || '').slice(0, 200)
    this.onLog('info', 'ws_close', {
      code,
      reason: reason || '(空)',
      hadSession: Boolean(this.sessionId),
      willResume: Boolean(this.sessionId) && this.lastSeq !== null,
    })

    if (this.stopped) return
    // token 失效类关闭码：清空 session 并强制换 token，下一次重新 identify（而不是无效 resume）。
    if (code === 4004 || code === 4006) {
      this.tokenRefreshNeeded = true
      this.resetSession()
    }
    if (code === 4009) this.resetSession()
    this.scheduleReconnect()
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return
    const attempt = this.attempt + 1
    this.attempt = attempt
    const base = Math.min(
      this.reconnectMaxMs,
      this.reconnectMinMs * Math.pow(2, Math.min(attempt - 1, 10)),
    )
    const jitter = 0.8 + this.random() * 0.4
    const delayMs = Math.max(500, Math.round(base * jitter))
    this.onLog('info', 'ws_reconnect_scheduled', {
      attempt,
      delayMs,
      resume: Boolean(this.sessionId) && this.lastSeq !== null,
    })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect({ resume: Boolean(this.sessionId) && this.lastSeq !== null })
    }, delayMs)
  }

  resetSession() {
    this.sessionId = null
    this.lastSeq = null
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    this.stopHeartbeat()
    for (const timer of [this.helloTimer, this.closeFallbackTimer, this.reconnectTimer]) {
      if (timer) clearTimeout(timer)
    }
    this.helloTimer = null
    this.closeFallbackTimer = null
    this.reconnectTimer = null
    const ws = this.ws
    this.ws = null
    this.ready = false
    if (ws) {
      try {
        ws.close(1000, 'client_stop')
      } catch {
        // 忽略关闭异常
      }
    }
    this.onLog('info', 'ws_stopped', {})
  }

  getStatus() {
    return {
      stopped: this.stopped,
      connected: Boolean(this.ws) && this.ws.readyState === 1,
      ready: this.ready,
      hasSession: Boolean(this.sessionId),
      lastSeq: this.lastSeq,
      attempt: this.attempt,
      heartbeatIntervalMs: this.heartbeatInterval,
      intents: this.intents,
      intentsHex: `0x${this.intents.toString(16)}`,
    }
  }
}
