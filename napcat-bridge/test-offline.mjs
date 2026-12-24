#!/usr/bin/env node
// Offline end-to-end self-test for the QQ bridge.
// - Starts a mock NapCat OneBot HTTP + WebSocket server.
// - Starts bridge/server.mjs against it.
// - Sends: self msg, group msg without @, one real private msg, a rate-limited duplicate,
//   then /help, /reset, /status and a group @/status.
// - Makes exactly ONE mock model call (本地 mock，零外发); everything else is commands/filters.
// Usage: node test-offline.mjs

import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const LOG_DIR = join(HERE, 'logs', 'self-test')
const TEST_CONFIG = join(HERE, 'config.test.json')
const RESULT_JSON = join(HERE, 'logs', 'self-test-result.json')
const RESULT_TXT = join(HERE, 'logs', 'self-test-output.txt')
const WS_PORT = 13001
const HTTP_PORT = 13000
const LLM_PORT = 13080
const TOKEN = 'test-token-local'
const SELF_ID = 10001
const MODEL_USER = 20002
const HELP_USER = 20003
const RESET_USER = 20004
const STATUS_USER = 20005
const GROUP_USER = 20006
const GROUP_ID = 30001

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function loadJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function writeResult(result, transcript) {
  mkdirSync(join(HERE, 'logs'), { recursive: true })
  writeFileSync(RESULT_JSON, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  writeFileSync(RESULT_TXT, transcript, 'utf8')
}

const prodConfig = loadJson(join(HERE, 'config.json'))
const testConfig = JSON.parse(JSON.stringify(prodConfig))
testConfig.napcat.wsUrl = `ws://127.0.0.1:${WS_PORT}`
testConfig.napcat.httpUrl = `http://127.0.0.1:${HTTP_PORT}`
testConfig.napcat.token = TOKEN
testConfig.logDir = LOG_DIR
testConfig.bot.maxContextRounds = 6
// 离线自测固定走云端并把“一次模型调用”作为断言，避免打到本地检索/模型端口。
testConfig.mode = 'cloud'
testConfig.fallbackToCloud = false
// 云端模型也走本地 mock：不消耗真实 DeepSeek 额度、不需要真实 key。
testConfig.cloud.baseURL = `http://127.0.0.1:${LLM_PORT}/v1/chat/completions`
testConfig.cloud.model = 'mock-chat'
writeFileSync(TEST_CONFIG, `${JSON.stringify(testConfig, null, 2)}\n`, 'utf8')

rmSync(LOG_DIR, { recursive: true, force: true })
mkdirSync(LOG_DIR, { recursive: true })

const calls = []
const sockets = new Set()
let messageSeq = 5000
let httpServer
let llmServer
let wsHttpServer
let child
let finished = false
let acceptWsConnection
const wsConnectionPromise = new Promise((resolve) => { acceptWsConnection = resolve })

function apiResponse(res, data) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ status: 'ok', retcode: 0, data }))
}

function startHttpMock() {
  return new Promise((resolve, reject) => {
    httpServer = createServer((req, res) => {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const action = String(req.url || '/').replace(/^\//, '').split('?')[0]
        let body = {}
        try {
          body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
        } catch {
          body = { _raw: Buffer.concat(chunks).toString('utf8') }
        }
        if (action === 'get_login_info') {
          apiResponse(res, { user_id: SELF_ID, nickname: '自测机器人' })
          return
        }
        calls.push({ action, body, at: Date.now() })
        apiResponse(res, { message_id: messageSeq++ })
      })
    })
    httpServer.on('error', reject)
    httpServer.listen(HTTP_PORT, '127.0.0.1', resolve)
  })
}

function startLlmMock() {
  return new Promise((resolve, reject) => {
    llmServer = createServer((req, res) => {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({
          id: 'mock-chat',
          model: 'mock-chat',
          choices: [{ index: 0, message: { role: 'assistant', content: '自测通过：我是 mock 模型。' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }))
      })
    })
    llmServer.on('error', reject)
    llmServer.listen(LLM_PORT, '127.0.0.1', resolve)
  })
}

function wsFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  let header
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length])
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([header, payload])
}

function startWsMock() {
  return new Promise((resolve, reject) => {
    wsHttpServer = createServer((req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' })
      res.end('WebSocket only')
    })
    wsHttpServer.on('upgrade', (req, socket) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${WS_PORT}`)
      if (url.searchParams.get('access_token') !== TOKEN) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
        return
      }
      const accept = createHash('sha1')
        .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64')
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'))
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => sockets.delete(socket))
      socket.on('data', () => { /* bridge does not need to send WS frames in this test */ })
      acceptWsConnection({ socket, url })
    })
    wsHttpServer.on('error', reject)
    wsHttpServer.listen(WS_PORT, '127.0.0.1', resolve)
  })
}

function privateEvent(userId, text) {
  const messageId = messageSeq++
  return {
    self_id: SELF_ID,
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    time: Math.floor(Date.now() / 1000),
    message_id: messageId,
    user_id: userId,
    sender: { user_id: userId, nickname: `用户${userId}` },
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
  }
}

function groupEvent(userId, text, atSelf) {
  const messageId = messageSeq++
  const segments = []
  if (atSelf) segments.push({ type: 'at', data: { qq: String(SELF_ID) } })
  segments.push({ type: 'text', data: { text: atSelf ? ` ${text}` : text } })
  return {
    self_id: SELF_ID,
    post_type: 'message',
    message_type: 'group',
    sub_type: 'normal',
    time: Math.floor(Date.now() / 1000),
    message_id: messageId,
    group_id: GROUP_ID,
    user_id: userId,
    sender: { user_id: userId, nickname: `群友${userId}` },
    message: segments,
    raw_message: `${atSelf ? `[CQ:at,qq=${SELF_ID}] ` : ''}${text}`,
  }
}

function send(socket, event) {
  socket.write(wsFrame(JSON.stringify(event)))
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(120)
  }
  console.error(`[self-test] timeout waiting for: ${label}`)
  return false
}

function sends(action, userId) {
  return calls.filter((c) => c.action === action && String(c.body.user_id) === String(userId))
}

function groupSends(groupId) {
  return calls.filter((c) => c.action === 'send_group_msg' && String(c.body.group_id) === String(groupId))
}

function safeReadLog() {
  const date = new Date()
  const file = join(
    LOG_DIR,
    `bridge-${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}.log`,
  )
  if (!existsSync(file)) return { file, events: [], raw: '' }
  const raw = readFileSync(file, 'utf8')
  const events = raw.split(/\r?\n/).filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return { raw: line } }
  })
  return { file, events, raw }
}

function stopChild() {
  if (!child || child.exitCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(), 3000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try { child.kill() } catch { resolve() }
  })
}

async function finish(ok, reason, transcriptParts) {
  if (finished) return
  finished = true
  await sleep(400)
  await stopChild()
  for (const socket of sockets) {
    try { socket.destroy() } catch {}
  }
  sockets.clear()
  await new Promise((resolve) => httpServer?.close(resolve) || resolve())
  await new Promise((resolve) => llmServer?.close(resolve) || resolve())
  await new Promise((resolve) => wsHttpServer?.close(resolve) || resolve())

  const log = safeReadLog()
  const llmRequests = log.events.filter((e) => e.event === 'llm_request')
  const llmResponses = log.events.filter((e) => e.event === 'llm_response')
  const modelReply = sends('send_private_msg', MODEL_USER)
  const helpReply = sends('send_private_msg', HELP_USER)
  const resetReply = sends('send_private_msg', RESET_USER)
  const statusReply = sends('send_private_msg', STATUS_USER)
  const groupReply = groupSends(GROUP_ID)
  const selfReply = sends('send_private_msg', SELF_ID)
  const logEvents = new Set(log.events.map((e) => e.event))

  const checks = {
    ws_connected: logEvents.has('ws_connected'),
    one_model_call: llmRequests.length === 1,
    model_replied_nonempty: llmResponses.length === 1 && llmResponses[0].contentChars > 0,
    private_reply_sent: modelReply.length === 1 && String(modelReply[0].body.message || '').length > 0,
    self_message_ignored: selfReply.length === 0 && logEvents.has('skip_self_message'),
    group_without_at_ignored: logEvents.has('skip_group_no_at') && groupReply.length === 1,
    rate_limit_applied: logEvents.has('skip_rate_limited') && modelReply.length === 1,
    help_command: helpReply.length === 1 && String(helpReply[0].body.message || '').includes('/status'),
    reset_command: resetReply.length === 1 && String(resetReply[0].body.message || '').includes('上下文已清空'),
    status_command: statusReply.length === 1 && String(statusReply[0].body.message || '').includes('运行时长'),
    group_at_command: groupReply.length === 1 && String(groupReply[0].body.message || '').includes('运行时长'),
    reply_logged: logEvents.has('reply_sent') && logEvents.has('llm_response'),
  }
  const allOk = ok && Object.values(checks).every(Boolean)
  const result = {
    ok: allOk,
    at: new Date().toISOString(),
    reason,
    checks,
    llm: {
      calls: llmRequests.length,
      durationMs: llmResponses[0]?.durationMs ?? null,
      promptTokens: llmResponses[0]?.promptTokens ?? null,
      completionTokens: llmResponses[0]?.completionTokens ?? null,
      replyPreview: llmResponses[0]?.text ? String(llmResponses[0].text).slice(0, 200) : '',
    },
    received: calls.map((c) => ({
      action: c.action,
      user_id: c.body.user_id,
      group_id: c.body.group_id,
      chars: String(c.body.message || '').length,
      preview: String(c.body.message || '').slice(0, 120),
    })),
    logFile: log.file,
    logEvents: [...logEvents],
  }
  const transcript = [
    ...transcriptParts,
    '',
    '===== MOCK NAPCAT RECEIVED =====',
    JSON.stringify(result.received, null, 2),
    '',
    '===== BRIDGE LOG =====',
    log.raw,
    '',
    '===== RESULT =====',
    JSON.stringify({ ok: allOk, checks, llm: result.llm }, null, 2),
  ].join('\n')
  writeResult(result, transcript)
  console.log(transcript)

  if (!allOk) {
    console.error(`[self-test] FAILED: ${reason}`)
    process.exitCode = 1
  } else {
    console.log('[self-test] PASS')
  }
}

async function main() {
  const transcript = [
    `QQ bridge offline self-test ${new Date().toISOString()}`,
    `config: ${TEST_CONFIG}`,
    `mock http: ${HTTP_PORT}, mock ws: ${WS_PORT}`,
    `model: ${testConfig.cloud?.model ?? testConfig.llm?.model ?? '(unknown)'}`,
  ]
  console.error('[self-test] starting mock HTTP...')
  await startHttpMock()
  console.error('[self-test] starting mock model...')
  await startLlmMock()
  console.error('[self-test] starting mock WebSocket...')
  await startWsMock()
  transcript.push('mock NapCat: HTTP + WebSocket listening')
  console.error('[self-test] mocks listening; starting bridge...')

  child = spawn(process.execPath, [join(HERE, 'server.mjs')], {
    cwd: HERE,
    env: { ...process.env, QQBOT_CONFIG: TEST_CONFIG, DEEPSEEK_API_KEY: 'sk-test-offline-not-real' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let childExited = false
  child.on('exit', (code) => {
    childExited = true
    transcript.push(`bridge exited code=${code}`)
  })
  child.stdout?.on('data', (data) => transcript.push(data.toString('utf8').trimEnd()))
  child.stderr?.on('data', (data) => transcript.push(data.toString('utf8').trimEnd()))

  const wsConn = await Promise.race([
    wsConnectionPromise,
    sleep(15000).then(() => null),
  ])
  if (!wsConn) return finish(false, 'mock WS did not receive bridge connection in 15s', transcript)
  const { socket } = wsConn
  const ready = await waitFor(
    () => transcript.some((line) => line.includes('[info] ws_connected')),
    10000,
    'bridge ws_connected',
  )
  if (!ready) return finish(false, 'bridge did not log ws_connected in 10s', transcript)
  if (childExited) return finish(false, 'bridge process exited before test messages', transcript)

  await sleep(700)
  transcript.push('sending self message (must be ignored)')
  send(socket, privateEvent(SELF_ID, '这是我自己发的消息，应被忽略'))
  await sleep(150)
  transcript.push('sending group message WITHOUT at (must be ignored)')
  send(socket, groupEvent(MODEL_USER, '群消息未 @，应被忽略', false))
  await sleep(150)
  transcript.push('sending one private message to mock model')
  send(socket, privateEvent(MODEL_USER, '自测：请用一句话介绍你自己，并务必包含「自测通过」四个字。'))
  await sleep(150)
  transcript.push('sending duplicate private message within 3s (must be rate-limited)')
  send(socket, privateEvent(MODEL_USER, '这条应被 3 秒限流忽略'))

  const modelReply = await waitFor(
    () => sends('send_private_msg', MODEL_USER).length >= 1,
    60000,
    'real model reply',
  )
  if (!modelReply) return finish(false, 'no model reply within 60s', transcript)

  transcript.push('model reply received; sending commands')
  send(socket, privateEvent(HELP_USER, '/help'))
  await sleep(120)
  send(socket, privateEvent(RESET_USER, '/reset'))
  await sleep(120)
  send(socket, privateEvent(STATUS_USER, '/status'))
  await sleep(120)
  send(socket, groupEvent(GROUP_USER, '/status', true))

  const commandsDone = await waitFor(
    () =>
      sends('send_private_msg', HELP_USER).length >= 1 &&
      sends('send_private_msg', RESET_USER).length >= 1 &&
      sends('send_private_msg', STATUS_USER).length >= 1 &&
      groupSends(GROUP_ID).length >= 1,
    20000,
    'command replies',
  )
  if (!commandsDone) return finish(false, 'command replies missing within 20s', transcript)

  // Give the bridge a moment to flush the last log line.
  await sleep(300)
  return finish(true, 'completed', transcript)
}

main().catch((error) => {
  console.error(error)
  finish(false, `uncaught: ${error?.stack || error}`, [`uncaught: ${error?.stack || error}`])
})
