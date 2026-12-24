#!/usr/bin/env node
// debugsim 自测（t4）：起服务 → 三类模拟 → 断言 sends/events/决策/隔离。
// 运行：node official\test-debugsim.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 原则：
//   - 不连腾讯、不发真实消息：debugsim 子进程把 QQ API 基址固定到它自己（127.0.0.1），
//     本测试只断言"消息确实被捕获在本机"，从未出现真实 QQ API 调用；
//   - 模型默认用 mock（QQBOT_SIM_LLM=0）：零费用、确定性回复；
//   - 只起本地 HTTP 服务，不重启 8090/8095，不写 official\state。

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEBUGSIM = join(HERE, 'debugsim.mjs')
const SOURCE = readFileSync(DEBUGSIM, 'utf8')

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}`)
    for (const line of String(error?.stack || error).split('\n').slice(0, 8)) console.log(`     ${line}`)
  }
}

// ---------------------------------------------------------------------------
// HTTP 小工具
// ---------------------------------------------------------------------------

function request(port, { method = 'GET', path = '/', body = null, timeoutMs = 90_000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      timeout: timeoutMs,
      headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
    }, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { raw += chunk })
      res.on('end', () => {
        let parsed = null
        try {
          parsed = JSON.parse(raw)
        } catch {
          parsed = raw
        }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw })
      })
    })
    req.on('timeout', () => { req.destroy(new Error(`请求超时 ${timeoutMs}ms`)) })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(port, path, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const res = await request(port, { path, timeoutMs: 2000 })
      if (res.status === 200) return res
    } catch {
      // 还没起来
    }
    if (Date.now() > deadline) throw new Error(`等待 ${path} 超时（${timeoutMs}ms）`)
    await delay(150)
  }
}

// ---------------------------------------------------------------------------
// 起 debugsim 子进程（端口 0 = 随机，避免与真实 8098 冲突）
// ---------------------------------------------------------------------------

let server = null
let serverPort = 0
let ready = null

function startDebugsim(extraEnv = {}) {
  const env = {
    ...process.env,
    QQBOT_DEBUG_SIM: '1',
    QQBOT_DEBUG_SIM_PORT: '0',
    QQBOT_SIM_LLM: '0',
    QQBOT_DEBUG_SIM_TIMEOUT: '60000',
    ...extraEnv,
  }
  const child = spawn(process.execPath, [DEBUGSIM], { cwd: HERE, windowsHide: true, env })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  return { child, stdout: () => stdout, stderr: () => stderr }
}

function parseReady(stdout) {
  for (const line of String(stdout).split(/\r?\n/u)) {
    if (!line.trim().startsWith('{')) continue
    try {
      const record = JSON.parse(line)
      if (record?.event === 'debugsim_ready') return record
    } catch {
      // 忽略非 JSON 行
    }
  }
  return null
}

// ---------------------------------------------------------------------------

await test('Q1 未设 QQBOT_DEBUG_SIM=1 时拒绝启动（退出码 3）', async () => {
  const env = { ...process.env, QQBOT_DEBUG_SIM: '', QQBOT_DEBUG_SIM_PORT: '0' }
  const child = spawn(process.execPath, [DEBUGSIM], { cwd: HERE, windowsHide: true, env })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } resolve('timeout') }, 8000)
    child.on('close', (value) => { clearTimeout(timer); resolve(value) })
  })
  assert.notEqual(code, 0, '未开 QQBOT_DEBUG_SIM 时不应正常启动')
  assert.equal(code, 3, `退出码应为 3，实际 ${code}`)
  assert.ok(/QQBOT_DEBUG_SIM=1/u.test(stderr), `stderr 应提示需要 QQBOT_DEBUG_SIM=1，实际：${stderr.slice(0, 200)}`)
})

await test('Q2 起服务：ready 握手 + 仅绑 127.0.0.1 + health', async () => {
  const handle = startDebugsim()
  server = handle.child
  const deadline = Date.now() + 15000
  while (!ready) {
    ready = parseReady(handle.stdout())
    if (ready) break
    if (Date.now() > deadline) throw new Error(`ready 超时；stdout=${handle.stdout().slice(0, 500)} stderr=${handle.stderr().slice(0, 500)}`)
    await delay(100)
  }
  serverPort = ready.port
  assert.ok(serverPort > 0, '端口应为随机正整数')
  assert.equal(ready.host, '127.0.0.1', 'ready.host 必须是 127.0.0.1')

  const health = await waitFor(serverPort, '/api/health')
  assert.equal(health.body.ok, true)
  assert.equal(health.body.host, '127.0.0.1', 'health.host 必须是回环地址')
  assert.equal(health.body.port, serverPort)
  assert.equal(health.body.llm, 'mock', 'QQBOT_SIM_LLM=0 时应为 mock')
  console.log(`  health：host=${health.body.host} port=${health.body.port} llm=${health.body.llm}`)
})

await test('Q3 GET / 最小 HTML 表单（文本框 + 场景按钮）', async () => {
  const res = await request(serverPort, { path: '/' })
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'].includes('text/html'), true)
  for (const needle of ['QQ 会话模拟', '<textarea', 'data-scenario="text"', 'data-scenario="command"', '/api/sim']) {
    assert.ok(res.raw.includes(needle), `HTML 应包含 ${needle}`)
  }
  console.log(`  HTML：${res.raw.length} 字节，含 textarea + 8 组场景按钮`)
})

await test('Q4 GET /api/scenarios 返回 8 组可复制 curl 场景', async () => {
  const res = await request(serverPort, { path: '/api/scenarios' })
  assert.equal(res.status, 200)
  const list = res.body.scenarios
  assert.equal(list.length, 8, `应 8 组，实际 ${list.length}`)
  const ids = list.map((item) => item.id).join(',')
  assert.equal(ids, 'text,at,sticker,gif,video,voice,forward,command')
  for (const item of list) {
    assert.ok(item.curl.startsWith('curl -s -X POST http://127.0.0.1:'), `${item.id} 的 curl 必须指向 localhost`)
    assert.ok(item.body && typeof item.body === 'object', `${item.id} 应带可直接 POST 的 body`)
  }
  console.log(`  场景：${ids}`)
})

await test('Q5 私聊文本 → 真实 handleC2C 链路 → sends 捕获正确（含 events/decision/elapsedMs）', async () => {
  const res = await request(serverPort, {
    method: 'POST',
    path: '/api/sim',
    body: { channel: 'c2c', sender: 'SIM_USER_0001', content: '你好，今天吃啥？' },
  })
  assert.equal(res.status, 200)
  const data = res.body
  assert.equal(data.ok, true, `子进程应正常退出：${data.note || ''}`)
  assert.equal(data.channel, 'c2c')
  assert.equal(data.event, 'C2C_MESSAGE_CREATE')
  assert.ok(Array.isArray(data.sends) && data.sends.length >= 1, '应捕到出站消息')
  const send = data.sends[0]
  assert.equal(send.channel, 'c2c')
  assert.equal(send.type, 'text')
  assert.ok(String(send.text).includes('【sim·mock】'), `mock 回复应原样发出，实际：${String(send.text).slice(0, 120)}`)
  assert.ok(send.path.startsWith('/v2/users/'), `私聊发送路径应为 /v2/users/…，实际 ${send.path}`)
  assert.equal(data.decision, 'replied')
  assert.equal(data.modelCalls, 1, '应恰好调用一次模型')
  assert.ok(Array.isArray(data.events) && data.events.some((item) => item.event === 'c2c_reply'), 'events 应含 c2c_reply')
  assert.ok(Number.isFinite(data.elapsedMs) && data.elapsedMs > 0, 'elapsedMs 应为正数')
  console.log(`  私聊文本：sends=${data.sends.length} decision=${data.decision} modelCalls=${data.modelCalls} elapsed=${data.elapsedMs}ms`)
  console.log(`  发送文本：${String(send.text).slice(0, 60)}`)
})

await test('Q6 群聊被 @ → 走 handleGroupMessage → 群发送路径 + events', async () => {
  const res = await request(serverPort, {
    method: 'POST',
    path: '/api/sim',
    body: { channel: 'group', group: 'SIM_GROUP_0001', sender: 'SIM_MEMBER_0001', content: '在吗', mentions: true },
  })
  assert.equal(res.status, 200)
  const data = res.body
  assert.equal(data.ok, true, `子进程应正常退出：${data.note || ''}`)
  assert.equal(data.event, 'GROUP_AT_MESSAGE_CREATE')
  assert.ok(data.sends.length >= 1, '群 @ 应回复')
  assert.equal(data.sends[0].channel, 'group')
  assert.ok(data.sends[0].path.startsWith('/v2/groups/'), `群发送路径应为 /v2/groups/…，实际 ${data.sends[0].path}`)
  assert.ok(data.events.some((item) => item.event === 'group_reply'), 'events 应含 group_reply')
  console.log(`  群 @：sends=${data.sends.length} path=${data.sends[0].path}`)
})

await test('Q7 群聊纯表情包（t55）→ 零回复且 decision 指明跳过', async () => {
  const res = await request(serverPort, {
    method: 'POST',
    path: '/api/sim',
    body: {
      channel: 'group',
      group: 'SIM_GROUP_0001',
      sender: 'SIM_MEMBER_0001',
      content: '',
      mentions: true,
      attachments: [{ type: 'image', content_type: 'image/png', url: 'http://127.0.0.1/x.png', filename: 'sticker.png' }],
    },
  })
  assert.equal(res.status, 200)
  const data = res.body
  assert.equal(data.ok, true, `子进程应正常退出：${data.note || ''}`)
  assert.equal(data.sends.length, 0, `纯表情包应零外发，实际 ${JSON.stringify(data.sends)}`)
  assert.ok(String(data.decision).startsWith('silent'), `decision 应静默，实际 ${data.decision}`)
  console.log(`  纯表情包：sends=0 decision=${data.decision}`)
})

await test('Q8 指令 /help → 指令层直接回执，零模型调用', async () => {
  const res = await request(serverPort, {
    method: 'POST',
    path: '/api/sim',
    body: { channel: 'c2c', sender: 'SIM_USER_0001', content: '/help' },
  })
  assert.equal(res.status, 200)
  const data = res.body
  assert.equal(data.ok, true, `子进程应正常退出：${data.note || ''}`)
  assert.ok(data.sends.length >= 1, '指令应有回执')
  assert.equal(data.modelCalls, 0, '指令分发在模型之前，不应调模型')
  console.log(`  指令 /help：sends=${data.sends.length} modelCalls=${data.modelCalls}`)
})

await test('Q9 零外发与仅回环：隔离字段 + 源码断言（无腾讯域名、API 基址固定回环）', async () => {
  const res = await request(serverPort, {
    method: 'POST',
    path: '/api/sim',
    body: { channel: 'c2c', sender: 'SIM_USER_0002', content: '隔离检查' },
  })
  const iso = res.body.isolation
  assert.equal(iso.localhostOnly, true)
  assert.equal(iso.token, 'fake')
  assert.equal(iso.selftestEvents, true)
  assert.ok(iso.apiBase.startsWith('http://127.0.0.1:'), `apiBase 必须回环，实际 ${iso.apiBase}`)
  assert.ok(iso.routeBase.startsWith('http://127.0.0.1:'), `mock LLM 基址必须回环，实际 ${iso.routeBase}`)

  // 源码层：绝不出现腾讯域名；必须强制 API 基址 + 假 token + selftest 事件
  assert.ok(!/sgroup\.qq\.com|api\.sgroup|qq\.com/iu.test(SOURCE), 'debugsim 源码不应出现任何腾讯域名')
  for (const needle of [
    'QQBOT_API_BASE: originOf(activePort)',
    'QQBOT_TEST_ACCESS_TOKEN: SIM_TOKEN',
    'QQBOT_SELFTEST_EVENTS: eventsPath',
    "const HOST = '127.0.0.1'",
    'server.listen(PORT_CONFIG, HOST',
  ]) {
    assert.ok(SOURCE.includes(needle), `源码应包含隔离断言：${needle}`)
  }
  console.log(`  隔离：apiBase=${iso.apiBase} routeBase=${iso.routeBase} token=${iso.token}`)
})

await test('Q10 关停服务（无残留监听）', async () => {
  if (!server) return
  server.kill()
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000)
    server.on('close', () => { clearTimeout(timer); resolve() })
  })
  let still = true
  try {
    await request(serverPort, { path: '/api/health', timeoutMs: 800 })
    still = true
  } catch {
    still = false
  }
  assert.equal(still, false, '服务关停后不应再响应')
})

// ---------------------------------------------------------------------------
// t18：KB 注入头语义——「缺头」与「真 0 字」必须可区分
// ---------------------------------------------------------------------------

async function runOnceWithEnv(extraEnv, body = {}) {
  const handle = startDebugsim(extraEnv)
  let ready = null
  const deadline = Date.now() + 15000
  while (!ready) {
    const line = handle.stdout().split(/\r?\n/u).find((l) => l.trim().startsWith('{') && l.includes('debugsim_ready'))
    if (line) ready = JSON.parse(line)
    else if (Date.now() > deadline) throw new Error(`ready 超时：${handle.stdout().slice(0, 300)}`)
    else await delay(100)
  }
  const res = await request(ready.port, { method: 'POST', path: '/api/sim', body })
  try {
    handle.child.kill()
  } catch {
    // ignore
  }
  await delay(200)
  return res.body
}

await test('Q11 t18：KB 响应头完全缺失 → 不记 kb_ref_tokens（缺头 ≠ 0 字）', async () => {
  const result = await runOnceWithEnv({ QQBOT_SIM_KB_CHARS: '' }, { channel: 'c2c', sender: 'SIM_KB_A', content: '你好呀' })
  assert.equal(result.ok, true, `子进程应正常退出：${result.note || ''}`)
  const kbEvents = result.events.filter((item) => item.event === 'kb_ref_tokens')
  assert.equal(kbEvents.length, 0, `缺头时不应记录 kb_ref_tokens，实际：${JSON.stringify(kbEvents).slice(0, 200)}`)
  console.log('  缺头：kb_ref_tokens 事件数 = 0')
})

await test('Q12 t18：x-kb-ref-chars=0 → chars=0 且 charsHeader=true（真 0 字可分辨）', async () => {
  const result = await runOnceWithEnv({ QQBOT_SIM_KB_CHARS: '0' }, { channel: 'c2c', sender: 'SIM_KB_B', content: '你好呀' })
  assert.equal(result.ok, true, `子进程应正常退出：${result.note || ''}`)
  const kbEvent = result.events.find((item) => item.event === 'kb_ref_tokens')
  assert.ok(kbEvent, `应记录 kb_ref_tokens，实际事件：${result.events.map((x) => x.event).join(',')}`)
  assert.equal(kbEvent.chars, 0, `chars 应为 0，实际 ${kbEvent.chars}`)
  assert.equal(kbEvent.charsHeader, true, 'charsHeader 应为 true（说明头存在）')
  console.log(`  真 0 字：chars=${kbEvent.chars} charsHeader=${kbEvent.charsHeader}`)
})

console.log(`\n结果：${passed} 通过 / ${failed} 失败 / 共 ${passed + failed} 条`)
if (failed > 0) {
  console.log('（调试提示：手动复跑 `QQBOT_DEBUG_SIM=1 node official\\debugsim.mjs` 查看 8098 页面）')
  process.exit(1)
}
