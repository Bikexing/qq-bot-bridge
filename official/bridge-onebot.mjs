#!/usr/bin/env node
// bridge-onebot.mjs — NapCat(OneBot v11) MVP 桥：WS 收消息 → 8085 模型 → HTTP 发送。
// 只做基础对话（私聊/群聊文本）；不带官方 API 的复杂特性，独立运行、独立日志。
// 配置：config.onebot.json（或环境变量覆盖）。
import { readFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const CFG_PATH = process.env.ONEBOT_CONFIG || join(HERE, 'config.onebot.json')
const cfg = JSON.parse(readFileSync(CFG_PATH, 'utf8'))
const LOG_PATH = resolve(HERE, cfg.logFile || 'logs/onebot.log')
mkdirSync(dirname(LOG_PATH), { recursive: true })
const log = (event, fields = {}) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields })
  try { appendFileSync(LOG_PATH, line + '\n') } catch { /* ignore */ }
  console.log(line)
}

const personaPath = resolve(ROOT, cfg.personaFile || 'persona/system-prompt-official.txt')
const persona = existsSync(personaPath) ? readFileSync(personaPath, 'utf8').trim() : ''
const history = new Map()
const MAX_TURNS = Math.max(2, Math.min(40, Number(cfg.maxTurns) || 16))
const SELF_ID = Number(cfg.selfId) || 0

function stripControl(text = '') {
  return String(text ?? '')
    .replace(/^[ \t]*\[(?:STICKER|KB|WEB|QUERY|DIGEST)\][^\n]*$/gmu, '')
    .replace(/^[ \t]*\[\[PASS\]\][ \t]*$/gmu, '')
    .trim()
}

async function askModel(key, userText) {
  const list = history.get(key) || []
  list.push({ role: 'user', content: userText })
  while (list.length > MAX_TURNS) list.shift()
  const messages = [
    { role: 'user', content: `${persona}\n\n${list.map((m) => `${m.role === 'user' ? '用户' : '你'}：${m.content}`).join('\n')}\n你：` },
  ]
  const res = await fetch(`${cfg.modelBaseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: cfg.model, temperature: Number(cfg.temperature) || 0.85, max_tokens: Number(cfg.maxTokens) || 800, stream: false, messages }),
    signal: AbortSignal.timeout(Number(cfg.timeoutMs) || 90000),
  })
  if (!res.ok) throw new Error(`model_http_${res.status}`)
  const data = await res.json()
  const text = stripControl(data?.choices?.[0]?.message?.content ?? '')
  if (!text) throw new Error('model_empty')
  list.push({ role: 'assistant', content: text })
  history.set(key, list)
  return text
}

async function onebot(action, body = {}) {
  const res = await fetch(`${cfg.httpBaseURL}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })
  const data = await res.json().catch(() => null)
  if (!data || data.status === 'failed' || data.retcode !== 0) throw new Error(`onebot_${action}_failed:${JSON.stringify(data)?.slice(0, 160)}`)
  return data
}

async function handleMessage(event) {
  try {
    const userId = Number(event.user_id)
    const groupId = event.group_id ? Number(event.group_id) : 0
    if (userId === SELF_ID) return
    if (event.message_type !== 'private' && event.message_type !== 'group') return
    // 只处理文本段（图片/表情暂不处理）
    const segs = Array.isArray(event.message) ? event.message : []
    const text = segs.filter((s) => s.type === 'text').map((s) => String(s.data?.text ?? '')).join(' ').trim()
    if (!text) return
    // 群聊：只回复被 @ 的消息，或配置白名单群（避免在无关群刷屏）
    if (groupId) {
      const atMe = segs.some((s) => s.type === 'at' && String(s.data?.qq ?? '') === String(SELF_ID))
      const allow = Array.isArray(cfg.groupAllowlist) ? cfg.groupAllowlist.map(Number) : []
      if (!atMe && !allow.includes(groupId)) return
    }
    const key = groupId ? `g:${groupId}` : `u:${userId}`
    log('msg_in', { type: event.message_type, userId, groupId: groupId || undefined, chars: text.length })
    const reply = await askModel(key, text)
    if (groupId) await onebot('send_group_msg', { group_id: groupId, message: reply })
    else await onebot('send_private_msg', { user_id: userId, message: reply })
    log('msg_out', { type: event.message_type, userId, groupId: groupId || undefined, chars: reply.length })
  } catch (error) {
    log('handle_failed', { error: String(error?.message ?? error).slice(0, 200) })
  }
}

function connect() {
  const url = `${cfg.wsBaseURL}?access_token=${encodeURIComponent(cfg.token)}`
  log('ws_connecting', { url: cfg.wsBaseURL })
  const ws = new WebSocket(url)
  ws.addEventListener('open', () => log('ws_open', {}))
  ws.addEventListener('message', (ev) => {
    let data
    try { data = JSON.parse(String(ev.data)) } catch { return }
    if (data.post_type === 'message') void handleMessage(data)
  })
  ws.addEventListener('close', (ev) => {
    log('ws_close', { code: ev.code })
    setTimeout(connect, Math.max(1000, Number(cfg.reconnectMs) || 5000))
  })
  ws.addEventListener('error', () => log('ws_error', {}))
}

log('startup', { selfId: SELF_ID, model: cfg.model, http: cfg.httpBaseURL })
connect()
