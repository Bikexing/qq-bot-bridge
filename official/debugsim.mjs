#!/usr/bin/env node
// QQ 会话模拟调试接口（localhost 隔离 · 零外发）· t4
//
// 用途：在本地用 HTTP 请求模拟一条真实 QQ 私聊/群聊消息，驱动 bridge 的正式 handleEvent 链路
// （handleC2C / handleGroupMessage），把机器人的出站消息与决策原样捕回来，方便调试全链路。
//
// 隔离三原则（任何一条不满足都不启动）：
//   1) 只绑 127.0.0.1（默认 8098），从不监听 0.0.0.0；
//   2) 子进程强制 QQBOT_API_BASE=http://127.0.0.1:<本端口>：所有 QQ 发送打到本进程的捕获端点，
//      只记录、不回放、不转发；绝不触碰腾讯生产域名；QQBOT_TEST_ACCESS_TOKEN 用假 token，不刷真 token；
//   3) 配置/状态/日志/门闸全部落在临时目录（QQBOT_OFFICIAL_CONFIG / QQBOT_STATE_DIR / QQBOT_GATEKEEPER_LOG），
//      不写 official\config.official.json、不写 official\state、不碰 8090/8095 进程。
//
// 启动：QQBOT_DEBUG_SIM=1 node official\debugsim.mjs
//   QQBOT_DEBUG_SIM_PORT     监听端口（默认 8098；0 = 随机端口，测试用）
//   QQBOT_SIM_LLM            1（默认）/ 0：0 = 模型调用指向本进程 mock（零费用、确定性回复）；1 = 走真实配置端点
//   QQBOT_DEBUG_SIM_TIMEOUT  单次模拟超时毫秒（默认 30000）
//   QQBOT_SIM_MOCK_REPLY     mock 模式固定回复文本
//
// 端点：
//   GET  /                 最小 HTML 表单（文本框 + 场景按钮 + 结果面板）
//   GET  /api/health       {ok, host, port, llm, bridge, config}
//   GET  /api/scenarios    8 组可复制场景（含 curl 示例）
//   POST /api/sim          {channel:c2c|group, sender, content, mentions, groupMode, group, attachments, reference, msgId, llm, window}
//                          -> {ok, channel, decision, sends, events, modelCalls, elapsedMs, isolation}
//   POST /v2/users/:openid/messages 与 /v2/groups/:gid/messages -> QQ API 捕获端点（不转发）

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')
const REAL_CONFIG = join(HERE, 'config.official.json')
const REAL_PERSONA = resolve(HERE, '..', 'persona', 'system-prompt-official.txt')
const SIM_TOKEN = 'SIM_ACCESS_TOKEN_NOT_REAL'
const HOST = '127.0.0.1'
const DEFAULT_PORT = 8098
const DEFAULT_TIMEOUT = 30_000

// ---------------------------------------------------------------------------
// 启动闸：没有 QQBOT_DEBUG_SIM=1 就拒绝启动（防止误开生产调试口）
// ---------------------------------------------------------------------------

if (String(process.env.QQBOT_DEBUG_SIM || '').trim() !== '1') {
  console.error('[debugsim] 拒绝启动：需要 QQBOT_DEBUG_SIM=1（本地调试接口，只绑 127.0.0.1，零外发）')
  console.error('[debugsim] 用法：$env:QQBOT_DEBUG_SIM=1; node official\\debugsim.mjs')
  process.exit(3)
}

const PORT_CONFIG = (() => {
  const raw = String(process.env.QQBOT_DEBUG_SIM_PORT ?? '').trim()
  if (!raw) return DEFAULT_PORT
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value >= 0 && value <= 65535 ? value : DEFAULT_PORT
})()
const LLM_ENABLED = String(process.env.QQBOT_SIM_LLM ?? '1').trim() !== '0'
const SIM_TIMEOUT = Math.max(3000, Number.parseInt(String(process.env.QQBOT_DEBUG_SIM_TIMEOUT ?? ''), 10) || DEFAULT_TIMEOUT)
const MOCK_REPLY = String(process.env.QQBOT_SIM_MOCK_REPLY || '【sim·mock】本地模拟回复（零费用，不调真模型）。')

// 监听后才知道真实端口（PORT_CONFIG=0 时由内核分配），后续一律用 activePort
let activePort = PORT_CONFIG

function originOf(port = activePort) {
  return `http://${HOST}:${port}`
}

// ---------------------------------------------------------------------------
// 配置：读真实配置做底，密钥替换成假值；运行期副作用全部收敛到临时目录
// ---------------------------------------------------------------------------

function readRealConfig() {
  if (!existsSync(REAL_CONFIG)) return {}
  try {
    return JSON.parse(readFileSync(REAL_CONFIG, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    console.error(`[debugsim] 读取真实配置失败，改用最小配置：${error?.message || error}`)
    return {}
  }
}

const REAL = readRealConfig()
const BOT_MEMBER_IDS = Array.isArray(REAL.botMemberOpenids) ? REAL.botMemberOpenids.map((v) => String(v)) : []
const BOT_MEMBER = BOT_MEMBER_IDS[0] || 'SIM_BOT_MEMBER_0001'

function buildConfig({ llm, port, logDir }) {
  const model = REAL.model && typeof REAL.model === 'object' ? { ...REAL.model } : {}
  const fallback = REAL.fallbackModel && typeof REAL.fallbackModel === 'object' ? { ...REAL.fallbackModel } : null
  if (!llm) {
    // 零费用：config 档指向本进程 mock；local/cloud/kb/raw 四档由 QQBOT_SELFTEST_ROUTE_BASE 接管
    model.baseURL = `${originOf(port)}/sim-llm/v1`
    model.model = 'sim-mock-model'
    if (fallback) {
      fallback.baseURL = `${originOf(port)}/sim-llm/fallback`
      fallback.model = 'sim-mock-fallback'
    }
  }
  return {
    ...REAL,
    // 凭据：永不把真实 appId/appSecret 写进临时配置
    appId: 'SIM_APP_ID',
    appSecret: 'SIM_APP_SECRET',
    botOpenid: String(REAL.botOpenid || 'SIM_BOT_OPENID'),
    botMemberOpenids: BOT_MEMBER_IDS.length > 0 ? BOT_MEMBER_IDS : [BOT_MEMBER],
    sandbox: false,
    allowGroups: true,
    allowedOpenIds: [],
    allowedGroupIds: [],
    emoji: { ...(REAL.emoji || {}), enabled: false, scope: 'off' },
    vision: { ...(REAL.vision || {}), enabled: false, scope: 'off' },
    ...(REAL.tts ? { tts: { ...REAL.tts, enabled: false } } : {}),
    quota: { ...(REAL.quota || {}), enabled: false },
    rateLimitMsPerUser: 0,
    groupRateLimitMsPerMember: 0,
    groupRateLimitMsPerGroup: 0,
    maxContextTurns: 6,
    personaFile: REAL_PERSONA,
    logDir,
    model,
    ...(fallback ? { fallbackModel: fallback } : {}),
  }
}

// ---------------------------------------------------------------------------
// 场景样例（HTTP API + curl 可直接复制）
// ---------------------------------------------------------------------------

function scenarios(port = activePort) {
  const base = originOf(port)
  const make = (id, title, body, note) => ({
    id,
    title,
    curl: `curl -s -X POST ${base}/api/sim -H "content-type: application/json" -d "${JSON.stringify(body).replace(/"/g, '\\"')}"`,
    body,
    note,
  })
  const IMG = { type: 'image', content_type: 'image/png', url: 'http://127.0.0.1/placeholder.png', filename: 'sticker.png' }
  const GIF = { type: 'image', content_type: 'image/gif', url: 'http://127.0.0.1/placeholder.gif', filename: 'anim.gif' }
  const VIDEO = { type: 'video', content_type: 'video/mp4', url: 'http://127.0.0.1/placeholder.mp4', filename: 'clip.mp4' }
  const VOICE = { type: 'audio', content_type: 'audio/amr', url: 'http://127.0.0.1/placeholder.amr', filename: 'voice.amr' }
  const FORWARD = {
    type: 'file',
    content_type: 'file/forward',
    filename: '聊天记录.json',
    url: '',
    data: {
      type: 'forward',
      nodes: [{ sender: '甲', content: '晚上吃啥' }, { sender: '乙', content: '白饭' }],
    },
  }
  return [
    make('text', '① 私聊文本', { channel: 'c2c', sender: 'SIM_USER_0001', content: '你好，今天吃啥？' }, '最基础的私聊文字，走 handleC2C'),
    make('at', '② 群聊被 @', { channel: 'group', group: 'SIM_GROUP_0001', sender: 'SIM_MEMBER_0001', content: '在吗', mentions: true }, 'GROUP_AT_MESSAGE_CREATE，机器人在 @ 列表里'),
    make('sticker', '③ 群纯表情包（应零回复）', { channel: 'group', group: 'SIM_GROUP_0001', sender: 'SIM_MEMBER_0001', content: '', mentions: true, attachments: [IMG] }, 't55：纯图片无文字则跳过'),
    make('gif', '④ 群动图', { channel: 'group', group: 'SIM_GROUP_0001', sender: 'SIM_MEMBER_0001', content: '', mentions: true, attachments: [GIF] }, 'GIF 走独立管线（豁免 t55）'),
    make('video', '⑤ 私聊视频', { channel: 'c2c', sender: 'SIM_USER_0002', content: '', attachments: [VIDEO] }, '视频占位 + 异步分析（无 GPU 时回退）'),
    make('voice', '⑥ 私聊语音', { channel: 'c2c', sender: 'SIM_USER_0003', content: '', attachments: [VOICE] }, '语音转写管线（silk/amr 回退）'),
    make('forward', '⑦ 私聊合并转发', { channel: 'c2c', sender: 'SIM_USER_0004', content: '看看这个', attachments: [FORWARD] }, 't65：forward 节点拼进正文'),
    make('command', '⑧ 指令 /help', { channel: 'c2c', sender: 'SIM_USER_0001', content: '/help' }, '指令分发在模型之前，零 token'),
  ]
}

// ---------------------------------------------------------------------------
// 捕获槽（QQ API 与 mock LLM 共用本进程的 HTTP 服务）
// ---------------------------------------------------------------------------

const captures = {
  apiRequests: [],
  modelRequests: [],
}

function resetCaptures() {
  captures.apiRequests = []
  captures.modelRequests = []
}

function describeSend(entry) {
  const body = entry.body && typeof entry.body === 'object' ? entry.body : {}
  const path = String(entry.path || '')
  const channel = path.startsWith('/v2/groups/') ? 'group' : (path.startsWith('/v2/users/') ? 'c2c' : 'other')
  if (typeof body.content === 'string' && body.content.trim()) {
    return { type: 'text', channel, text: body.content, path }
  }
  const filePath = String(body.file_image ?? body.url ?? body.file_path ?? body.media ?? '').trim()
  if (filePath) return { type: 'file', channel, filePath, path }
  return { type: 'other', channel, path }
}

// ---------------------------------------------------------------------------
// 模拟一次会话：临时目录 + 子进程（正式 handleEvent 链路）+ 捕获
// ---------------------------------------------------------------------------

let runChain = Promise.resolve()
let seq = 0

function simulate(request) {
  // 串行执行：同一时刻只跑一个子进程，避免捕获槽互相干扰
  const run = () => runOnce(request)
  const next = runChain.then(run, run)
  runChain = next.catch(() => {})
  return next
}

async function runOnce(request) {
  const started = Date.now()
  seq += 1
  const dir = mkdtempSync(join(tmpdir(), `qqbot-debugsim-${String(seq).padStart(3, '0')}-`))
  const stateDir = join(dir, 'state')
  const logDir = join(dir, 'logs')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  const wantLlm = request.llm === undefined ? LLM_ENABLED : Boolean(request.llm)
  const { event, meta } = buildEvent(request)
  const eventsPath = join(dir, 'events.json')
  const configPath = join(dir, 'config.official.json')
  const gatekeeperPath = join(dir, 'gatekeeper.log')

  writeFileSync(eventsPath, `${JSON.stringify([event], null, 2)}\n`, 'utf8')
  writeFileSync(configPath, `${JSON.stringify(buildConfig({ llm: wantLlm, port: activePort, logDir }), null, 2)}\n`, 'utf8')
  writeFileSync(gatekeeperPath, `${String(request.window || '[窗口内 00:00-24:00]')}\n`, 'utf8')
  // t18：可选指定 /model 档位（config|local|cloud|kb|raw），用于验证特定路由（如 cloud KB 注入）。
  const routePreset = String(request.route || process.env.QQBOT_SIM_ROUTE || '').trim()
  if (routePreset) {
    writeFileSync(join(stateDir, 'runtime.json'), `${JSON.stringify({ version: 1, model: routePreset }, null, 2)}\n`, 'utf8')
  }

  const env = {
    ...process.env,
    QQBOT_OFFICIAL_CONFIG: configPath,
    QQBOT_STATE_DIR: stateDir,
    QQBOT_GATEKEEPER_LOG: gatekeeperPath,
    QQBOT_SELFTEST_EVENTS: eventsPath,
    // 隔离核心：腾讯 API 基址固定指向本进程（捕获），假 token 不刷真 token
    QQBOT_API_BASE: originOf(activePort),
    QQBOT_TEST_ACCESS_TOKEN: SIM_TOKEN,
    // 不继承线上运维开关
    QQBOT_COMMANDS: '',
    QQBOT_AVAILABILITY: '',
    QQBOT_CLAIM_TOKEN: '',
  }
  if (wantLlm) delete env.QQBOT_SELFTEST_ROUTE_BASE
  else env.QQBOT_SELFTEST_ROUTE_BASE = `${originOf(activePort)}/sim-llm`

  resetCaptures()

  const child = spawn(process.execPath, [BRIDGE], { cwd: HERE, windowsHide: true, env })
  let stderr = ''
  child.stdout.on('data', () => {})
  child.stderr.on('data', (chunk) => { stderr += chunk })

  const status = await new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      resolvePromise(-1)
    }, SIM_TIMEOUT)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise(code)
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolvePromise(-2)
    })
  })

  const sends = captures.apiRequests.map(describeSend)
  const logEvents = readLogEvents(logDir)
  const modelCalls = captures.modelRequests.length
  // t22：把真实下发 prompt 的结构带回来（不落全量文本）——用于验证 KB 护栏 / 人设是否注入。
  const firstBody = captures.modelRequests[0]?.body
  const firstMessages = Array.isArray(firstBody?.messages) ? firstBody.messages : []
  const lastUser = [...firstMessages].reverse().find((m) => m?.role === 'user')
  const prompt = {
    messages: firstMessages.length,
    roles: firstMessages.map((m) => String(m?.role ?? '')),
    systemChars: String(firstMessages.find((m) => m?.role === 'system')?.content ?? '').length,
    userChars: String(lastUser?.content ?? '').length,
    userTail: String(lastUser?.content ?? '').slice(-320),
    hasKbGuard: /【KB 相关性自检】/u.test(String(lastUser?.content ?? '')),
    hasPersona: /【PERSONA_LOAD】/u.test(firstMessages.map((m) => String(m?.content ?? '')).join('\n')),
  }
  const decision = deriveDecision(sends, logEvents)
  const elapsedMs = Date.now() - started

  const result = {
    ok: status === 0,
    channel: meta.channel,
    event: event.event,
    decision,
    sends,
    events: logEvents.slice(-40),
    modelCalls,
    prompt,
    llm: wantLlm ? 'real' : 'mock',
    isolation: {
      apiBase: originOf(activePort),
      token: 'fake',
      selftestEvents: true,
      routeBase: wantLlm ? '' : `${originOf(activePort)}/sim-llm`,
      localhostOnly: true,
    },
    elapsedMs,
    exitCode: status,
    note: status === 0
      ? ''
      : (status === -1 ? `子进程超时（${SIM_TIMEOUT}ms）` : `子进程退出码 ${status}；stderr=${stderr.slice(0, 500)}`),
  }

  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // 临时目录清不掉不影响结果
  }
  return result
}

function readLogEvents(logDir) {
  try {
    const file = join(logDir, `official-${localDateStamp()}.log`)
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8')
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => {
        try {
          const record = JSON.parse(line)
          const { ts, level, event, ...fields } = record
          return { at: ts, level, event, ...pick(fields) }
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

function pick(fields) {
  const out = {}
  for (const key of ['openid', 'groupOpenid', 'memberOpenid', 'chars', 'charsHeader', 'webChars', 'webCharsHeader', 'compress', 'reason', 'note', 'text', 'model', 'route', 'apiStatus', 'msgId', 'error', 'status', 'fallback', 'verdict', 'hits', 'probeOk', 'topTitle']) {
    if (fields[key] !== undefined && fields[key] !== null) {
      out[key] = typeof fields[key] === 'string' ? fields[key].slice(0, 160) : fields[key]
    }
  }
  return out
}

function localDateStamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function deriveDecision(sends, events) {
  if (sends.length > 0) return 'replied'
  const interesting = [...events].reverse().find((item) => /skip|ignored|denied|unavailable|quota|limit|failed|error/iu.test(String(item.event || '')))
  return interesting ? `silent:${interesting.event}` : 'silent'
}

// ---------------------------------------------------------------------------
// 事件构造（官方 v2 schema：C2C_MESSAGE_CREATE / GROUP_AT_MESSAGE_CREATE / GROUP_MESSAGE_CREATE）
// ---------------------------------------------------------------------------

function buildEvent(request = {}) {
  const channel = String(request.channel || 'c2c') === 'group' ? 'group' : 'c2c'
  const attachments = Array.isArray(request.attachments) ? request.attachments : []
  const msgId = String(request.msgId || `SIM_MSG_${Date.now()}_${seq}`)
  const timestamp = new Date().toISOString()
  const content = String(request.content ?? '')

  if (channel === 'c2c') {
    const sender = String(request.sender || 'SIM_USER_0001')
    const data = {
      id: msgId,
      content,
      timestamp,
      author: { user_openid: sender },
      attachments,
    }
    if (request.reference) data.message_reference = { message_id: String(request.reference) }
    return { event: { event: 'C2C_MESSAGE_CREATE', data }, meta: { channel, sender, msgId } }
  }

  const group = String(request.group || 'SIM_GROUP_0001')
  const sender = String(request.sender || 'SIM_MEMBER_0001')
  const wantsAt = request.mentions === true
    || (Array.isArray(request.mentions) && request.mentions.length > 0)
    || String(request.groupMode || '') === 'at'
  const hasMarkup = /<@!?[^>\s]+>/u.test(content)
  const finalContent = wantsAt && !hasMarkup ? `<@!${BOT_MEMBER}> ${content}` : content
  const data = {
    id: msgId,
    content: finalContent,
    timestamp,
    group_openid: group,
    author: { member_openid: sender, ...(request.memberRole ? { member_role: String(request.memberRole) } : {}) },
    attachments,
  }
  if (request.reference) data.message_reference = { message_id: String(request.reference) }
  if (Array.isArray(request.mentions) && request.mentions.length > 0) {
    data.mentions = [{ id: String(REAL.botOpenid || 'SIM_BOT_OPENID') }]
  }
  return {
    event: { event: wantsAt ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE', data },
    meta: { channel, sender, group, msgId, mentionAsAt: wantsAt },
  }
}

// ---------------------------------------------------------------------------
// HTTP 服务
// ---------------------------------------------------------------------------

function readBody(request) {
  return new Promise((resolvePromise, rejectPromise) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 2_000_000) {
        rejectPromise(new Error('请求体过大'))
        request.destroy()
      }
    })
    request.on('end', () => {
      if (!raw.trim()) return resolvePromise({})
      try {
        resolvePromise(JSON.parse(raw))
      } catch (error) {
        rejectPromise(new Error(`JSON 解析失败：${error?.message || error}`))
      }
    })
    request.on('error', rejectPromise)
  })
}

function json(response, status, payload) {
  const body = JSON.stringify(payload, null, 2)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(body)
}

function htmlOf(port) {
  const list = scenarios(port)
  const buttons = list.map((item) => `<button type="button" data-scenario="${item.id}">${item.title}</button>`).join('\n')
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>QQ 会话模拟 · debugsim</title>
<style>
body{font:14px/1.6 system-ui,"Segoe UI",sans-serif;margin:0;padding:18px;background:#0f1115;color:#e6e6e6}
h1{font-size:17px;margin:0 0 10px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0}
textarea{width:100%;min-height:64px;background:#171a21;color:#e6e6e6;border:1px solid #2b3040;border-radius:6px;padding:8px}
select,input{background:#171a21;color:#e6e6e6;border:1px solid #2b3040;border-radius:6px;padding:5px 7px}
button{background:#1f6feb;color:#fff;border:0;border-radius:6px;padding:6px 10px;cursor:pointer}
button:hover{background:#2b7ff5}
pre{background:#0b0d11;border:1px solid #2b3040;border-radius:8px;padding:10px;white-space:pre-wrap;max-height:420px;overflow:auto}
small{color:#8b93a7}
</style></head><body>
<h1>QQ 会话模拟调试台 <small>127.0.0.1:${port} · 零外发</small></h1>
<div class="row">
  <select id="channel"><option value="c2c">私聊 c2c</option><option value="group">群聊 group</option></select>
  <input id="sender" value="SIM_USER_0001" size="18" title="发送者 openid">
  <label><input type="checkbox" id="mentions"> 群内 @ 机器人</label>
  <label><input type="checkbox" id="llm"> 走真实模型</label>
  <label>附件
    <select id="attach">
      <option value="">无</option>
      <option value="image">图片/表情包</option>
      <option value="gif">动图 GIF</option>
      <option value="video">视频</option>
      <option value="voice">语音</option>
      <option value="forward">合并转发</option>
    </select>
  </label>
  <button type="button" id="send">发送模拟</button>
</div>
<div class="row"><textarea id="content" placeholder="输入消息文本（群聊会自动加 @ 标记）">你好，今天吃啥？</textarea></div>
<div class="row">${buttons}</div>
<pre id="out">（结果会显示在这里）</pre>
<script>
const attachMap = {
  image: [{ type: 'image', content_type: 'image/png', url: 'http://127.0.0.1/placeholder.png', filename: 'sticker.png' }],
  gif: [{ type: 'image', content_type: 'image/gif', url: 'http://127.0.0.1/placeholder.gif', filename: 'anim.gif' }],
  video: [{ type: 'video', content_type: 'video/mp4', url: 'http://127.0.0.1/placeholder.mp4', filename: 'clip.mp4' }],
  voice: [{ type: 'audio', content_type: 'audio/amr', url: 'http://127.0.0.1/placeholder.amr', filename: 'voice.amr' }],
  forward: [{
    type: 'file', content_type: 'file/forward', filename: '聊天记录.json', url: '',
    data: { type: 'forward', nodes: [{ sender: '甲', content: '晚上吃啥' }, { sender: '乙', content: '白饭' }] },
  }],
};
const out = document.getElementById('out');
async function run(body) {
  out.textContent = '跑路中…';
  const started = performance.now();
  try {
    const res = await fetch('/api/sim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    data.roundTripMs = Math.round(performance.now() - started);
    out.textContent = JSON.stringify(data, null, 2);
  } catch (error) {
    out.textContent = '请求失败：' + error.message;
  }
}
document.getElementById('send').onclick = () => {
  const attach = document.getElementById('attach').value;
  run({
    channel: document.getElementById('channel').value,
    sender: document.getElementById('sender').value,
    content: document.getElementById('content').value,
    mentions: document.getElementById('mentions').checked,
    llm: document.getElementById('llm').checked,
    attachments: attach ? attachMap[attach] : [],
  });
};
document.querySelectorAll('button[data-scenario]').forEach((btn) => {
  btn.onclick = async () => {
    const res = await fetch('/api/scenarios');
    const data = await res.json();
    const found = data.scenarios.find((item) => item.id === btn.dataset.scenario);
    if (found) run(found.body);
  };
});
</script>
</body></html>`
}

const server = http.createServer((request, response) => {
  let url
  try {
    url = new URL(request.url || '/', originOf())
  } catch {
    json(response, 400, { ok: false, error: 'bad url' })
    return
  }
  const path = url.pathname

  if (request.method === 'GET' && (path === '/' || path === '/index.html')) {
    const body = htmlOf(activePort)
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(body)
    return
  }

  if (request.method === 'GET' && path === '/api/health') {
    json(response, 200, { ok: true, host: HOST, port: activePort, llm: LLM_ENABLED ? 'real' : 'mock', bridge: BRIDGE, config: REAL_CONFIG })
    return
  }

  if (request.method === 'GET' && path === '/api/scenarios') {
    json(response, 200, { ok: true, scenarios: scenarios(activePort) })
    return
  }

  if (request.method === 'POST' && path === '/api/sim') {
    readBody(request).then(async (body) => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        json(response, 400, { ok: false, error: 'body 必须是 JSON 对象' })
        return
      }
      try {
        json(response, 200, await simulate(body))
      } catch (error) {
        json(response, 500, { ok: false, error: String(error?.message || error) })
      }
    }).catch((error) => json(response, 400, { ok: false, error: String(error?.message || error) }))
    return
  }

  // --- 模型 mock（QQBOT_SIM_LLM=0 时生效；路径形如 /sim-llm/local/v1/chat/completions）---
  if (request.method === 'POST' && path.endsWith('/chat/completions')) {
    readBody(request).then((body) => {
      captures.modelRequests.push({ path, body })
      if (LLM_ENABLED) {
        // 真实模型模式下不该有请求打到本机 mock：明确报错，避免「假通过」
        json(response, 409, { error: { message: 'debugsim: QQBOT_SIM_LLM=1 时不应调用本地 mock' } })
        return
      }
      // t18：可选模拟 KB 响应头（QQBOT_SIM_KB_CHARS=0 → 真 0 字；不设 → 完全缺头），
      // 用来区分「缺头」与「真 0 字」两种语义。
      const kbCharsEnv = process.env.QQBOT_SIM_KB_CHARS
      const extraHeaders = {}
      if (kbCharsEnv !== undefined && String(kbCharsEnv).trim() !== '') {
        extraHeaders['x-kb-ref-chars'] = String(kbCharsEnv).trim()
        extraHeaders['x-kb-web-chars'] = '0'
      }
      const payload = {
        id: 'sim-mock-chat',
        object: 'chat.completion',
        model: 'sim-mock-model',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: MOCK_REPLY },
          finish_reason: 'stop',
        }],
        usage: { total_tokens: 42, prompt_tokens: 30, completion_tokens: 12 },
      }
      const payloadText = JSON.stringify(payload, null, 2)
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...extraHeaders,
      })
      response.end(payloadText)
    }).catch(() => json(response, 400, { error: { message: 'bad body' } }))
    return
  }

  // --- QQ API 捕获端点：只记录，不回放、不转发（零外发）---
  if (request.method === 'POST' && path.startsWith('/v2/')) {
    readBody(request).then((body) => {
      captures.apiRequests.push({ method: request.method, path, body })
      json(response, 200, { id: `SIM_CAPTURED_${captures.apiRequests.length}`, timestamp: new Date().toISOString() })
    }).catch(() => json(response, 400, { code: 400, message: 'bad body' }))
    return
  }

  if (request.method === 'GET' && path.startsWith('/v2/')) {
    // 少量 GET（如 /users/@me）：同样只应答不转发
    captures.apiRequests.push({ method: request.method, path, body: null })
    json(response, 200, { id: 'SIM_BOT_OPENID', username: 'sim-bot' })
    return
  }

  json(response, 404, { ok: false, error: `未知端点 ${request.method} ${path}` })
})

server.listen(PORT_CONFIG, HOST, () => {
  const actual = server.address()
  // 只绑 localhost：任何非回环地址都直接退出
  if (!actual || actual.address !== HOST) {
    console.error(`[debugsim] FATAL: 监听地址 ${actual?.address} 不是 ${HOST}，拒绝继续`)
    process.exit(4)
  }
  activePort = actual.port
  const payload = {
    event: 'debugsim_ready',
    host: HOST,
    port: activePort,
    llm: LLM_ENABLED ? 'real' : 'mock',
    bridge: BRIDGE,
    hint: `GET ${originOf(activePort)}/ 打开调试台`,
  }
  // ready 行既是人读提示，也是 test-debugsim.mjs 的握手协议（JSON 一行）
  console.log(JSON.stringify(payload))
  console.log(`[debugsim] 本地调试接口已启动：${originOf(activePort)}/  （只绑 ${HOST}，零外发；LLM=${payload.llm}）`)
})

server.on('error', (error) => {
  console.error(`[debugsim] 启动失败：${error?.message || error}`)
  process.exit(5)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 500)
  })
}
