#!/usr/bin/env node
// onebot-transport.mjs — t65：OneBot(NapCat) 传输适配层（纯逻辑，可单测）
//
// 目标：让 bridge.mjs 在 mode=onebot 时复用全部功能，而不用另写一套。
// 本模块只负责「协议翻译」：
//   1) 读 config.onebot.json（ws/http/token/selfId）
//   2) OneBot message 事件 → bridge 现有 handleC2C/handleGroupMessage 期望的形状
//   3) 文本/图片/语音 → OneBot 发送 API 的 payload
//   4) 响应判定（retcode === 0）
// 真正的 WebSocket 连接与 api 垫片由 bridge 侧按 findings 接线。

import fsImpl from 'node:fs'

export const ONEBOT_DEFAULTS = Object.freeze({
  enabled: false,
  mergeWindowMs: 4000,
  silenceMs: 60000,
  http: 'http://127.0.0.1:3000',
  ws: 'ws://127.0.0.1:3001',
  token: '',
  selfId: 0,
})

/** bridge 侧判断是否走 OneBot：source.mode / source.transport === 'onebot'。 */
export function isOneBotMode(source = null) {
  // 测试隔离：debugsim 等测试进程用真实 official 路径发到本地模拟端，不碰 NapCat。
  if (String(process.env.QQBOT_FORCE_OFFICIAL || '') === '1') return false
  const m = String(source?.mode ?? source?.transport ?? '').toLowerCase()
  return m === 'onebot' || m === 'napcat'
}

/** 读 config.onebot.json（缺文件/坏 JSON → 默认值 + ok:false，不抛）。 */
export function loadOneBotConfig(filePath, { fs = fsImpl } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const ws = String(raw.ws ?? ONEBOT_DEFAULTS.ws)
    const token = String(raw.token ?? raw.access_token ?? '')
    const wsUrl = token && !/[?&]access_token=/u.test(ws)
      ? `${ws}${ws.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`
      : ws
    const clamp = (v, d, min, max) => {
      const n = Number(v)
      if (!Number.isFinite(n)) return d
      return Math.floor(Math.min(max, Math.max(min, n)))
    }
    return {
      ok: true,
      enabled: raw.enabled !== false,
      mergeWindowMs: clamp(raw.mergeWindowMs, ONEBOT_DEFAULTS.mergeWindowMs, 0, 15000),
      silenceMs: clamp(raw.silenceMs, ONEBOT_DEFAULTS.silenceMs, 0, 600000),
      http: String(raw.http ?? ONEBOT_DEFAULTS.http).replace(/\/+$/u, ''),
      ws,
      wsUrl,
      token,
      selfId: Number(raw.selfId ?? raw.self_id ?? 0) || 0,
      modelBaseURL: raw.modelBaseURL ?? null,
      persona: raw.persona ?? null,
    }
  } catch (error) {
    return { ok: false, ...ONEBOT_DEFAULTS, wsUrl: ONEBOT_DEFAULTS.ws, error: String(error?.message ?? error) }
  }
}

/** OneBot 消息段 → { text, attachments }（image/record 归入 attachments，GIF 识别 image/gif）。 */
export function parseOneBotSegments(message = []) {
  const segs = Array.isArray(message) ? message : []
  const texts = []
  const attachments = []
  for (const seg of segs) {
    const type = String(seg?.type ?? '')
    const data = seg?.data ?? {}
    if (type === 'text') { texts.push(String(data.text ?? '')); continue }
    if (type === 'at') { texts.push(`<@${String(data.qq ?? '')}>`); continue }
    if (type === 'face') { texts.push(String(data.raw?.faceText ?? '')); continue }
    if (type === 'image') {
      const url = String(data.url ?? data.file ?? '')
      const isGif = /\.gif(?:$|\?)/iu.test(url) || String(data.sub_type ?? '') === '1'
      attachments.push({ content_type: isGif ? 'image/gif' : 'image/jpeg', url, filename: String(data.file ?? '') })
      continue
    }
    if (type === 'record' || type === 'voice') {
      attachments.push({ content_type: 'audio/silk', url: String(data.url ?? data.file ?? '') })
      continue
    }
    if (type === 'reply') { continue }
  }
  const text = texts.join('').trim()
  return { text, attachments }
}

/** 私聊事件 → handleC2C 期望形状；非私聊/自身消息 → null。 */
export function toC2CEvent(evt = {}, { selfId = 0 } = {}) {
  if (String(evt?.post_type ?? '') !== 'message') return null
  if (String(evt?.message_type ?? '') !== 'private') return null
  const userId = Number(evt.user_id ?? 0)
  if (!userId || (selfId && userId === selfId)) return null
  const { text, attachments } = parseOneBotSegments(evt.message)
  if (!text && !attachments.length) return null
  return {
    openid: `u_${userId}`,
    content: text,
    id: `OB_${evt.message_id ?? ''}`,
    timestamp: Number(evt.time ?? Math.floor(Date.now() / 1000)),
    attachments,
    raw: evt,
  }
}

/** 群消息事件 → handleGroupMessage 期望形状；非群聊/自身消息 → null。 */
export function toGroupEvent(evt = {}, { selfId = 0 } = {}) {
  if (String(evt?.post_type ?? '') !== 'message') return null
  if (String(evt?.message_type ?? '') !== 'group') return null
  const groupId = Number(evt.group_id ?? 0)
  const userId = Number(evt.user_id ?? 0)
  if (!groupId || !userId || (selfId && userId === selfId)) return null
  const { text, attachments } = parseOneBotSegments(evt.message)
  if (!text && !attachments.length) return null
  const sender = evt.sender ?? {}
  return {
    group_openid: `g_${groupId}`,
    member_openid: `u_${userId}`,
    content: text,
    id: `OB_${evt.message_id ?? ''}`,
    timestamp: Number(evt.time ?? Math.floor(Date.now() / 1000)),
    author: { member_openid: `u_${userId}`, username: String(sender.card || sender.nickname || userId) },
    attachments,
    raw: evt,
  }
}

/** 文本 → OneBot 消息段数组。 */
export function buildTextSegments(text = '') {
  const t = String(text ?? '')
  return t ? [{ type: 'text', data: { text: t } }] : []
}

/** 本地文件 → base64:// 图片段（读不到则返回 null，由调用方降级）。 */
export function buildImageSegment(filePath, { fs = fsImpl } = {}) {
  try {
    const buf = fs.readFileSync(filePath)
    return { type: 'image', data: { file: `base64://${buf.toString('base64')}` } }
  } catch { return null }
}

/** 语音段（NapCat 支持 file 为本地路径或 base64）。 */
export function buildRecordSegment(file) {
  if (!file) return null
  return { type: 'record', data: { file: String(file) } }
}

/** 发送 action + 参数（私聊/群聊文本）。 */
export function buildSendPayload({ channel, targetId, text = '', segments = null }) {
  const id = String(targetId ?? '').replace(/^[ug]_/u, '')
  const numId = Number(id)
  const message = Array.isArray(segments) && segments.length ? segments : buildTextSegments(text)
  return channel === 'group'
    ? { action: 'send_group_msg', params: { group_id: numId, message } }
    : { action: 'send_private_msg', params: { user_id: numId, message } }
}

/** 响应判定：retcode === 0 且 status !== 'failed'。 */
export function oneBotOk(res = {}) {
  if (!res || typeof res !== 'object') return false
  if (String(res.status ?? '') === 'failed') return false
  const rc = Number(res.retcode ?? -1); return rc === 0 || rc === 200
}

/** 从响应里取 message_id（失败 → null）。 */
export function oneBotMessageId(res = {}) {
  const data = res?.data ?? {}
  const id = data.message_id ?? data.messageId ?? null
  return id === null || id === undefined ? null : String(id)
}

// ---------------------------------------------------------------------------
// t67：合成 bridge 内部期望的「官方事件形状」（{ data: {...} }）
// handleC2C(event) / handleGroupMessage(event, options) 都从 event.data 取值。
// ---------------------------------------------------------------------------

export function toOfficialC2CEvent(evt = {}, { selfId = 0 } = {}) {
  const flat = toC2CEvent(evt, { selfId })
  if (!flat) return null
  return {
    data: {
      id: flat.id,
      content: flat.content,
      timestamp: flat.timestamp,
      author: { user_openid: flat.openid, id: flat.openid },
      attachments: flat.attachments,
    },
  }
}

export function toOfficialGroupEvent(evt = {}, { selfId = 0 } = {}) {
  const flat = toGroupEvent(evt, { selfId })
  if (!flat) return null
  return {
    data: {
      id: flat.id,
      content: flat.content,
      timestamp: flat.timestamp,
      group_openid: flat.group_openid,
      author: { member_openid: flat.member_openid, user_openid: flat.member_openid, username: flat.author?.username ?? '' },
      attachments: flat.attachments,
    },
  }
}

/** 启动 OneBot WS 收消息循环（断线退避重连；异常不中断循环）。 */
/**
 * 启动 OneBot WS 收消息循环（合并窗口 + 静默窗；断线 3s 退避；异常不中断）。
 * cfg.mergeWindowMs（默认 4000，0=逐条立即派发）、cfg.silenceMs（默认 60000，0=关闭静默）。
 */
export function startOneBotWs({ cfg, handlers = {}, log = () => {}, WebSocketImpl = globalThis.WebSocket, retryMs = 3000, now = Date.now } = {}) {
  let closedByUser = false
  let ws = null
  let retryTimer = null
  const chats = new Map()
  const mergeWindowMs = Math.max(0, Number(cfg && cfg.mergeWindowMs !== undefined ? cfg.mergeWindowMs : 4000) || 0)
  const silenceMs = Math.max(0, Number(cfg && cfg.silenceMs !== undefined ? cfg.silenceMs : 60000) || 0)
  if (!cfg || !cfg.wsUrl || typeof WebSocketImpl !== 'function') {
    log('warn', 'onebot_ws_unavailable', { hasUrl: Boolean(cfg && cfg.wsUrl), hasImpl: typeof WebSocketImpl === 'function' })
    return { stop: () => {} }
  }

  const chatState = (key) => {
    if (!chats.has(key)) chats.set(key, { buf: [], first: null, hasAt: false, timer: null, silentUntil: 0 })
    return chats.get(key)
  }

  const dispatchMerged = async (key, st) => {
    const count = st.buf.length
    const text = st.buf.join('\n')
    const first = st.first
    const hasAt = st.hasAt
    st.buf = []
    st.first = null
    st.hasAt = false
    st.timer = null
    if (!first || !text) return
    if (silenceMs > 0 && st.silentUntil > now() && !hasAt) {
      log('info', 'onebot_silence_skip', { chat: key, count })
      return
    }
    try {
      const merged = { ...first.evt, message: [{ type: 'text', data: { text } }], message_id: first.evt.message_id, _merged: hasAt }
      if (first.kind === 'private') {
        const event = toOfficialC2CEvent(merged, { selfId: cfg.selfId })
        if (!event) return
        log('info', 'onebot_merge', { chat: key, count, chars: text.length, ms: mergeWindowMs })
        log('info', 'onebot_msg_in', { type: 'private', user: String(first.userId), group: null, chars: text.length })
        if (handlers.handleC2C) await handlers.handleC2C(event)
      } else {
        const event = toOfficialGroupEvent(merged, { selfId: cfg.selfId })
        if (!event) return
        log('info', 'onebot_merge', { chat: key, count, chars: text.length, ms: mergeWindowMs })
        log('info', 'onebot_msg_in', { type: 'group', user: String(first.userId), group: String(first.evt.group_id ?? ''), chars: text.length })
        if (handlers.handleGroupMessage) await handlers.handleGroupMessage(event, {})
      }
      if (silenceMs > 0) st.silentUntil = now() + silenceMs
    } catch (error) {
      log('warn', 'onebot_dispatch_failed', { error: String(error && error.message ? error.message : error).slice(0, 160) })
    }
  }

  const accept = (evt) => {
    if (!evt || String(evt.post_type ?? '') !== 'message') return
    const type = String(evt.message_type ?? '')
    const userId = Number(evt.user_id ?? 0)
    if (Number(evt.self_id || 0) && userId && userId === Number(evt.self_id)) return
    if (Number(cfg.selfId || 0) && userId === Number(cfg.selfId)) return
    const segs = Array.isArray(evt.message) ? evt.message : []
    const hasAt = segs.some((x) => x && x.type === 'at')
    const replyRef = segs.some((x) => x && x.type === 'reply')
    const text = segs.filter((x) => x && x.type === 'text').map((x) => String(x.data && x.data.text ? x.data.text : '')).join('').trim()
    const flat = type === 'private' ? toC2CEvent(evt, { selfId: cfg.selfId }) : (type === 'group' ? toGroupEvent(evt, { selfId: cfg.selfId }) : null)
    if (!flat) return
    const key = type === 'private' ? flat.openid : flat.group_openid
    const st = chatState(key)
    if (mergeWindowMs <= 0) {
      st.buf = [text || flat.content]
      st.first = { evt, kind: type, userId }
      st.hasAt = hasAt || replyRef
      void dispatchMerged(key, st)
      return
    }
    if (!st.buf.length) {
      st.first = { evt, kind: type, userId }
      st.hasAt = hasAt || replyRef
    } else if (hasAt || replyRef) {
      st.hasAt = true
    }
    st.buf.push(text || flat.content)
    if (st.timer) clearTimeout(st.timer)
    st.timer = setTimeout(() => { st.timer = null; void dispatchMerged(key, st) }, mergeWindowMs)
    if (st.timer.unref) st.timer.unref()
  }

  const scheduleRetry = () => {
    if (closedByUser || retryTimer) return
    retryTimer = setTimeout(() => { retryTimer = null; if (!closedByUser) connect() }, retryMs)
    if (retryTimer.unref) retryTimer.unref()
  }

  const connect = () => {
    try {
      const headers = cfg.token ? { authorization: 'Bearer ' + cfg.token } : {}
      ws = new WebSocketImpl(cfg.wsUrl, { headers })
    } catch (error) {
      log('warn', 'onebot_ws_error', { error: String(error && error.message ? error.message : error).slice(0, 160) })
      scheduleRetry()
      return
    }
    ws.onopen = () => log('info', 'onebot_ws_open', { selfId: cfg.selfId })
    ws.onmessage = (ev) => {
      let payload = null
      try { payload = JSON.parse(String(ev && ev.data !== undefined ? ev.data : ev)) } catch { return }
      try { accept(payload) } catch (error) { log('warn', 'onebot_dispatch_failed', { error: String(error && error.message ? error.message : error).slice(0, 160) }) }
    }
    ws.onerror = () => log('warn', 'onebot_ws_error', {})
    ws.onclose = () => {
      log('info', 'onebot_ws_close', { byUser: closedByUser })
      if (!closedByUser) scheduleRetry()
    }
  }

  connect()
  return {
    stop: () => {
      closedByUser = true
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
      for (const st of chats.values()) { if (st.timer) { clearTimeout(st.timer); st.timer = null } }
      try { if (ws && ws.close) ws.close() } catch { /* 忽略 */ }
    },
  }
}
