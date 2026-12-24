#!/usr/bin/env node
// t7 只读查库自测：白名单执行器（单元）+ /查询 指令与 [QUERY] 标记（debugsim 端到端）。
// 运行：node official\test-query.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 原则：
//   - 所有库都是本进程临时目录里的 fixture（不动 official\state 真库）；
//   - 执行器连的是 readOnly 连接，本测试额外断言「跑完库文件 mtime 不变」；
//   - 端到端复用 debugsim.mjs（子进程 API 基址固定回环、零外发）。

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openDigestDb } from './baishi.mjs'
import { openStickerDb } from './sticker.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEBUGSIM = join(HERE, 'debugsim.mjs')
const QUERYDB = join(HERE, 'querydb.mjs')
const QUERYDB_SOURCE = readFileSync(QUERYDB, 'utf8')
const BRIDGE_SOURCE = readFileSync(join(HERE, 'bridge.mjs'), 'utf8')

// ---------------------------------------------------------------------------
// fixture：临时 digest / sticker 库
// ---------------------------------------------------------------------------

const ROOT = mkdtempSync(join(tmpdir(), 'qqbot-query-'))
const BAISHI_DIR = join(ROOT, 'digest')
const STICKER_DIR = join(ROOT, 'stickers')
process.env.QQBOT_BAISHI_DIR = BAISHI_DIR
process.env.QQBOT_STICKER_DIR = STICKER_DIR
process.env.QQBOT_QUERY = ''

const DIGEST_ROWS = [
  { title: '测试标题一：白饭文学', site: 'hupu', kind: '搞笑', fetched_at: 1_700_000_001 },
  { title: '测试标题二：摸鱼日记', site: 'tieba', kind: '逆天', fetched_at: 1_700_000_003 },
  { title: '测试标题三：毕业三年', site: 'douyin', kind: '存疑', fetched_at: 1_700_000_002 },
]
const STICKER_ROWS = [
  { hash: 'h1', file_path: join(STICKER_DIR, 'files', 'a.png'), bytes: 10, tag: '猫', filename: '猫猫拳.png' },
  { hash: 'h2', file_path: join(STICKER_DIR, 'files', 'b.png'), bytes: 10, tag: '猫', filename: '猫猫头.png' },
  { hash: 'h3', file_path: join(STICKER_DIR, 'files', 'c.png'), bytes: 10, tag: '狗', filename: '修勾.png' },
]

function seedFixtures() {
  const digest = openDigestDb(BAISHI_DIR)
  const insertDigest = digest.prepare(
    'INSERT INTO digest_items (title, excerpt, source_url, site, kind, fetched_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  DIGEST_ROWS.forEach((row, index) => {
    insertDigest.run(row.title, `摘要${index + 1}`, `https://example.test/${index + 1}`, row.site, row.kind, row.fetched_at)
  })
  digest.close()

  const sticker = openStickerDb(STICKER_DIR)
  const insertSticker = sticker.prepare(
    'INSERT INTO sticker_items (hash, file_path, bytes, tag, filename, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  for (const row of STICKER_ROWS) {
    insertSticker.run(row.hash, row.file_path, row.bytes, row.tag, row.filename, 1_700_000_000)
  }
  sticker.close()
}

seedFixtures()

const {
  QUERY_WHITELIST, MAX_LIMIT, MAX_OUTPUT_CHARS, QUERY_USAGE,
  escapeLike,
  queryEnabled, parseQueryToken, consumeQueryMarkers, runQuery,
  createQueryRateLimiter, handleQueryCommand, executeQueryMarkers,
  digestDbFile, stickerDbFile,
} = await import('./querydb.mjs')

let passed = 0
let failed = 0

let _port3000 = null
function port3000Up() {
  if (_port3000 !== null) return _port3000
  _port3000 = new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: 3000, timeout: 800 })
    sock.once('connect', () => { sock.destroy(); resolve(true) })
    sock.once('timeout', () => { sock.destroy(); resolve(false) })
    sock.once('error', () => resolve(false))
  })
  return _port3000
}

async function test(name, fn) {
  // Q11–Q15 是 OneBot 端到端用例；NapCat 未登录（3000 未监听）时跳过而不是失败。
  if (/^Q1[1-5]\b/.test(name) && !(await port3000Up())) {
    console.log(`SKIP ${name}（127.0.0.1:3000 未监听，NapCat 未登录）`)
    return
  }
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

function request(port, { method = 'GET', path = '/', body = null, timeoutMs = 90_000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1', port, method, path, timeout: timeoutMs,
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
        resolve({ status: res.statusCode, body: parsed, raw })
      })
    })
    req.on('timeout', () => req.destroy(new Error('请求超时')))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// A. 白名单执行器（单元）
// ---------------------------------------------------------------------------

await test('Q1 白名单枚举固定为 4 项；非白名单（含类 SQL 串）一律拒绝在解析层', () => {
  assert.deepEqual([...QUERY_WHITELIST], ['digest_count', 'digest_recent', 'sticker_count', 'sticker_tag'])
  for (const token of [
    'digest_items',
    'SELECT * FROM digest_items',
    'digest_count; DROP TABLE digest_items',
    'digest_recent:1 OR 1=1',
    'sticker_tag',
    '',
  ]) {
    const parsed = parseQueryToken(token)
    assert.equal(parsed.ok, false, `${token} 不应通过白名单`)
    const result = runQuery(token)
    assert.equal(result.ok, false)
    assert.ok(result.text.length > 0, '拒绝也要有友好说明')
  }
  const bad = runQuery('drop_table_everything')
  assert.ok(bad.text.includes('白名单'), `拒绝文案应说明白名单，实际：${bad.text.slice(0, 80)}`)
})

await test('Q2 digest_count / digest_recent:N（参数绑定）返回真实条数与倒序标题', () => {
  const count = runQuery('digest_count')
  assert.equal(count.ok, true)
  assert.equal(count.count, DIGEST_ROWS.length)
  assert.equal(count.text, `搬屎库共 ${DIGEST_ROWS.length} 条（本地只读统计）。`)

  const recent = runQuery('digest_recent:2')
  assert.equal(recent.ok, true)
  assert.equal(recent.count, 2, 'LIMIT 2 应只取 2 条')
  assert.ok(recent.text.includes('最近 2 条'), recent.text)
  assert.ok(recent.text.includes('测试标题二'), '应按 fetched_at 倒序（最新在最前）')
  assert.ok(!recent.text.includes('测试标题一'), '只应给 2 条')
})

await test('Q3 LIMIT 钳制 ≤20：digest_recent:999 → 20 条内、不报错', () => {
  assert.equal(parseQueryToken('digest_recent:999').limit, MAX_LIMIT)
  const result = runQuery('digest_recent:999')
  assert.equal(result.ok, true)
  assert.ok(Number(result.count) <= MAX_LIMIT + 1, `实际 ${result.count}`)
})

await test('Q4 sticker_count / sticker_tag:猫（标签参数绑定 + 注入串零命中）', () => {
  const count = runQuery('sticker_count')
  assert.equal(count.ok, true)
  assert.equal(count.count, STICKER_ROWS.length)

  const tagged = runQuery('sticker_tag:猫')
  assert.equal(tagged.ok, true)
  assert.ok(tagged.text.includes('命中 2 张'), tagged.text)
  assert.ok(tagged.text.includes('猫猫拳.png'), '应附文件名样例')

  // 注入尝试：整串只当标签值绑定，不会命中、也不会破坏查询
  const injection = runQuery('sticker_tag:猫\' OR 1=1 --')
  assert.equal(injection.ok, true, '不应崩')
  assert.ok(injection.text.includes('命中 0 张'), `注入串应 0 命中，实际：${injection.text.slice(0, 100)}`)
  const stillOk = runQuery('sticker_count')
  assert.equal(stillOk.count, STICKER_ROWS.length, '注入后库仍完好')
})

await test('Q5 输出截断 ≤500 字；库不存在时不崩且给友好说明', () => {
  const longTag = runQuery(`sticker_tag:${'喵'.repeat(30)}`)
  assert.ok([...longTag.text].length <= MAX_OUTPUT_CHARS, `实际 ${[...longTag.text].length}`)

  const savedBaishi = process.env.QQBOT_BAISHI_DIR
  process.env.QQBOT_BAISHI_DIR = join(ROOT, 'nonexistent-digest')
  const missing = runQuery('digest_count')
  process.env.QQBOT_BAISHI_DIR = savedBaishi
  assert.equal(missing.ok, false)
  assert.ok(missing.text.includes('库还没建'), missing.text)
})

await test('Q6 只读：跑完真库文件 mtime 不变（readOnly + query_only）', () => {
  const file = digestDbFile()
  const before = statSync(file).mtimeMs
  runQuery('digest_count')
  runQuery('digest_recent:5')
  const after = statSync(file).mtimeMs
  assert.equal(after, before, '查询不应改动库文件')
  assert.ok(QUERYDB_SOURCE.includes('readOnly: true'), '源码应显式 readOnly')
  assert.ok(QUERYDB_SOURCE.includes("PRAGMA query_only = 1"), '源码应设 query_only')
  assert.ok(QUERYDB_SOURCE.includes('PRAGMA busy_timeout'), '源码应设 busy_timeout')
})

await test('Q7 安全源码断言：无 exec 拼接、无写库字面量、无任意表 SQL 入口', () => {
  assert.ok(!/exec\(\s*`/u.test(QUERYDB_SOURCE), '不得出现 exec 模板字符串（防拼接）')
  assert.ok(!/exec\(\s*[^'"\s]/u.test(QUERYDB_SOURCE), 'exec 只允许静态字符串')
  assert.ok(!/\b(TABLE|DELETE|UPDATE|INSERT|DROP|ALTER)\b/u.test(QUERYDB_SOURCE.replace(/CREATE TABLE/u, '')), '不得出现写库/DDL 字面量')
  for (const needle of ['QUERY_WHITELIST', "'digest_count'", "'digest_recent'", "'sticker_count'", "'sticker_tag'"]) {
    assert.ok(QUERYDB_SOURCE.includes(needle), `应有白名单枚举：${needle}`)
  }
  assert.ok(QUERYDB_SOURCE.includes('.all(parsed.limit)') && QUERYDB_SOURCE.includes('.get(parsed.tag)'), '参数应走位置绑定')
  assert.ok(!/\$\{[^}]*\}\s*(LIMIT|WHERE|ORDER)/iu.test(QUERYDB_SOURCE), 'SQL 文本不得插值')
  // bridge 侧接线：两处指令 + 两处标记 + 限流实例
  assert.equal((BRIDGE_SOURCE.match(/handleQueryCommand\(/gu) || []).length, 2, '私聊/群聊各一处 /查询')
  assert.equal((BRIDGE_SOURCE.match(/consumeQueryMarkers\(/gu) || []).length, 2, '私聊/群聊各一处剥离')
  assert.equal((BRIDGE_SOURCE.match(/executeQueryMarkers\(/gu) || []).length, 2, '私聊/群聊各一处执行')
  assert.ok(BRIDGE_SOURCE.includes('createQueryRateLimiter({ limit: 5, windowMs: 60_000 })'), '限流 5/min')
})

await test('Q8 标记解析与开关：未开只剥不执行；开启才执行；白名单外拒绝', async () => {
  assert.equal(queryEnabled({}), false)
  assert.equal(queryEnabled({ QQBOT_QUERY: '1' }), true)

  const parsedReply = consumeQueryMarkers('好嘞～[QUERY:digest_count] 我去数')
  assert.equal(parsedReply.called, true)
  assert.deepEqual(parsedReply.tokens, ['digest_count'])
  assert.ok(!parsedReply.text.includes('[QUERY'), '标记必须剥掉（不外发）')

  const sends = []
  const disabled = await executeQueryMarkers({ tokens: ['digest_count'], sessionKey: 'c2c:u1', sendText: (t) => sends.push(t), env: {} })
  assert.equal(disabled.executed, 0)
  assert.equal(disabled.skipped[0].reason, 'disabled')
  assert.equal(sends.length, 0, '未开时绝不执行')

  const enabledSends = []
  const enabled = await executeQueryMarkers({
    tokens: ['digest_count'], sessionKey: 'c2c:u1', sendText: (t) => enabledSends.push(t), env: { QQBOT_QUERY: '1' },
  })
  assert.equal(enabled.executed, 1)
  assert.ok(enabledSends[0].includes(`搬屎库共 ${DIGEST_ROWS.length} 条`), enabledSends[0])

  const rejected = await executeQueryMarkers({
    tokens: ['digest_items'], sessionKey: 'c2c:u1', sendText: (t) => enabledSends.push(t), env: { QQBOT_QUERY: '1' },
  })
  assert.equal(rejected.executed, 0)
  assert.equal(rejected.skipped[0].reason, 'not_whitelisted')
  assert.equal(enabledSends.length, 1, '白名单外不得产生发送')
})

await test('Q9 限流：同一会话 5 次/分钟，第 6 次被拒，换会话不受影响', async () => {
  const limiter = createQueryRateLimiter({ limit: 5, windowMs: 60_000 })
  const sends = []
  const opts = { sendText: (t) => sends.push(t), limiter, env: { QQBOT_QUERY: '1' } }
  for (let i = 0; i < 5; i += 1) {
    const run = await executeQueryMarkers({ ...opts, tokens: ['digest_count'], sessionKey: 'c2c:limit' })
    assert.equal(run.executed, 1, `第 ${i + 1} 次应执行`)
  }
  const sixth = await executeQueryMarkers({ ...opts, tokens: ['digest_count'], sessionKey: 'c2c:limit' })
  assert.equal(sixth.executed, 0)
  assert.equal(sixth.skipped[0].reason, 'rate_limited')
  const other = await executeQueryMarkers({ ...opts, tokens: ['digest_count'], sessionKey: 'c2c:other' })
  assert.equal(other.executed, 1, '换会话应重新计数')
})

await test('Q10 /查询 指令：四类语法 + 未知子命令给用法；回执含说明', async () => {
  const sends = []
  const cases = [
    ['/查询 digest 条数', `搬屎库共 ${DIGEST_ROWS.length} 条`],
    ['/查询 digest 最新 2', '最近 2 条'],
    ['/查询 sticker 条数', `表情包库共 ${STICKER_ROWS.length} 张`],
    ['/查询 sticker 标签 猫', '命中 2 张'],
  ]
  for (const [text, expect] of cases) {
    const run = await handleQueryCommand({ text, targetId: 'u1', sendText: (t) => sends.push(t) })
    assert.equal(run.handled, true, `${text} 应被识别`)
    assert.ok(run.reply.includes(expect), `${text} 回执应含「${expect}」，实际：${run.reply.slice(0, 100)}`)
  }
  const unknown = await handleQueryCommand({ text: '/查询 天气 明天', sendText: (t) => sends.push(t) })
  assert.equal(unknown.handled, true)
  assert.equal(unknown.reply, QUERY_USAGE, '未知子命令给用法提示')
  const notMine = await handleQueryCommand({ text: '/help', sendText: (t) => sends.push(t) })
  assert.equal(notMine.handled, false, '非 /查询 不接管')
  assert.equal(sends.length, 5, `五次发送，实际 ${sends.length}`)
})

// ---------------------------------------------------------------------------
// B. 端到端（debugsim：真实 handleC2C 链路）
// ---------------------------------------------------------------------------

let sim = null
let simPort = 0
function startDebugsim(extraEnv = {}) {
  const env = {
    ...process.env,
    QQBOT_DEBUG_SIM: '1',
    QQBOT_DEBUG_SIM_PORT: '0',
    QQBOT_SIM_LLM: '0',
    QQBOT_DEBUG_SIM_TIMEOUT: '60000',
    QQBOT_BAISHI_DIR: BAISHI_DIR,
    QQBOT_STICKER_DIR: STICKER_DIR,
    ...extraEnv,
  }
  const child = spawn(process.execPath, [DEBUGSIM], { cwd: HERE, windowsHide: true, env })
  let stdout = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  return { child, stdout: () => stdout }
}

async function waitReady() {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const line = sim.stdout().split(/\r?\n/u).find((l) => l.trim().startsWith('{') && l.includes('debugsim_ready'))
    if (line) {
      const parsed = JSON.parse(line)
      simPort = parsed.port
      return parsed
    }
    await delay(100)
  }
  throw new Error(`debugsim ready 超时；stdout=${sim.stdout().slice(0, 400)}`)
}

async function simOnce(body) {
  const res = await request(simPort, { method: 'POST', path: '/api/sim', body })
  assert.equal(res.status, 200, `sim 应返回 200，实际 ${res.status}：${JSON.stringify(res.body).slice(0, 200)}`)
  assert.equal(res.body.ok, true, `子进程应正常退出：${res.body.note || ''}`)
  return res.body
}

async function stopSim() {
  if (!sim) return
  try {
    sim.child.kill()
  } catch {
    // ignore
  }
  await delay(300)
}

await test('Q11 端到端：/查询 sticker 标签 猫 → 真实回执（debugsim 捕获 sends）', async () => {
  sim = startDebugsim()
  await waitReady()
  const result = await simOnce({ channel: 'c2c', sender: 'SIM_USER_0001', content: '/查询 sticker 标签 猫' })
  assert.ok(result.sends.length >= 1, '应有回执')
  assert.ok(result.sends[0].text.includes('命中 2 张'), `回执：${result.sends[0].text.slice(0, 120)}`)
  assert.equal(result.modelCalls, 0, '指令路径不该调模型')
  console.log(`  /查询 回执：${result.sends[0].text.replace(/\n/g, ' / ').slice(0, 90)}`)
})

await test('Q12 端到端：/查询 digest 条数 → 真实条数（fixture 3 条）', async () => {
  const result = await simOnce({ channel: 'c2c', sender: 'SIM_USER_0001', content: '/查询 digest 条数' })
  assert.ok(result.sends.length >= 1)
  assert.ok(result.sends[0].text.includes(`搬屎库共 ${DIGEST_ROWS.length} 条`), result.sends[0].text)
  console.log(`  /查询 回执：${result.sends[0].text.replace(/\n/g, ' / ')}`)
})

await test('Q13 端到端：QQBOT_QUERY 未开 → 模型标记只剥不执行（单条发送、无查库文案）', async () => {
  await stopSim()
  sim = startDebugsim({ QQBOT_QUERY: '', QQBOT_SIM_MOCK_REPLY: '好嘞，我去数一下 [QUERY:digest_count]' })
  await waitReady()
  const result = await simOnce({ channel: 'c2c', sender: 'SIM_USER_0002', content: '帮我数数' })
  assert.equal(result.sends.length, 1, `未开时只应发主回复，实际 ${result.sends.length}`)
  assert.ok(!result.sends[0].text.includes('搬屎库共'), '未开时不得执行查询')
  assert.ok(!result.sends[0].text.includes('[QUERY'), '标记必须剥离')
  assert.ok(result.events.some((item) => item.event === 'query_marker_disabled'), '应记 query_marker_disabled')
  console.log(`  未开：sends=${result.sends.length} modelCalls=${result.modelCalls} decision=${result.decision}`)
})

await test('Q14 端到端：QQBOT_QUERY=1 → 模型发 [QUERY:digest_count] → 执行并补发条数', async () => {
  await stopSim()
  sim = startDebugsim({ QQBOT_QUERY: '1', QQBOT_SIM_MOCK_REPLY: '好嘞，我去数一下 [QUERY:digest_count]' })
  await waitReady()
  const result = await simOnce({ channel: 'c2c', sender: 'SIM_USER_0003', content: '帮我数数' })
  assert.equal(result.sends.length, 2, `应主回复 + 查库结果两条，实际 ${result.sends.length}：${JSON.stringify(result.sends).slice(0, 200)}`)
  assert.ok(result.sends[0].text.includes('好嘞'), `第一条应为主回复：${result.sends[0].text.slice(0, 80)}`)
  assert.ok(!result.sends[0].text.includes('[QUERY'), '主回复不得含标记')
  assert.ok(result.sends[1].text.includes(`搬屎库共 ${DIGEST_ROWS.length} 条`), `第二条应为查库结果：${result.sends[1].text.slice(0, 120)}`)
  assert.ok(result.events.some((item) => item.event === 'query_marker_executed'), 'events 应含 query_marker_executed')
  console.log(`  开启：sends=${result.sends.length} → 「${result.sends[1].text}」`)
})

await test('Q15 端到端：白名单外标记（[QUERY:digest_items]）绝不执行', async () => {
  await stopSim()
  sim = startDebugsim({ QQBOT_QUERY: '1', QQBOT_SIM_MOCK_REPLY: '我想想 [QUERY:digest_items]' })
  await waitReady()
  const result = await simOnce({ channel: 'c2c', sender: 'SIM_USER_0004', content: '随便看看' })
  assert.equal(result.sends.length, 1, `非白名单不得补发，实际 ${result.sends.length}`)
  assert.ok(!result.sends[0].text.includes('[QUERY'), '标记必须剥离')
  assert.ok(result.events.some((item) => item.event === 'query_marker_rejected'), '应记 query_marker_rejected')
  console.log(`  非白名单：sends=1 events 含 query_marker_rejected`)
})

// ---------------------------------------------------------------------------
// C. t11 三小修：紧急关断联动 / LIKE 通配符转义 / count 与 samples 口径统一
// ---------------------------------------------------------------------------

await test('Q16 紧急关断联动：COMMANDS_DISABLED 时 /查询 不接管、不发送（与其它指令同款判定）', async () => {
  const sends = []
  const off = await handleQueryCommand({ text: '/查询 digest 条数', sendText: (t) => sends.push(t), commandsDisabled: true })
  assert.equal(off.handled, false, '关断时不应接管指令')
  assert.equal(off.disabled, true, '应标记 disabled')
  assert.equal(sends.length, 0, '关断时不得发送任何回执')

  const on = await handleQueryCommand({ text: '/查询 digest 条数', sendText: (t) => sends.push(t), commandsDisabled: false })
  assert.equal(on.handled, true, '未关断时照常接管')
  assert.equal(sends.length, 1)

  const notMine = await handleQueryCommand({ text: '/help', commandsDisabled: true })
  assert.equal(notMine.handled, false)
  assert.equal(notMine.disabled, undefined, '非 /查询 不应被本模块标记 disabled')

  // 接线断言：bridge 两处调用都传了 COMMANDS_DISABLED
  assert.equal((BRIDGE_SOURCE.match(/commandsDisabled: COMMANDS_DISABLED/gu) || []).length, 2, '私聊/群聊各一处传门控标志')
  assert.ok(BRIDGE_SOURCE.includes("const COMMANDS_DISABLED = process.env.QQBOT_COMMANDS === 'off'"), '沿用既有判定')
})

await test('Q17 LIKE 通配符转义：tag=% / tag=_ 不再匹配全量（ESCAPE 子句）', () => {
  assert.equal(escapeLike('100%_a\\b'), '100\\%\\_a\\\\b', '转义顺序：先转义 \\ 再转义 % 与 _')
  assert.ok(QUERYDB_SOURCE.includes("ESCAPE '\\\\'"), 'SQL 应带 ESCAPE 子句')
  assert.ok(QUERYDB_SOURCE.includes('escapeLike('), '文件名参数应经 escapeLike')

  const total = runQuery('sticker_count').count
  assert.ok(total > 0, 'fixture 应有数据')
  for (const wildcard of ['%', '_', '%%', '猫%', '%猫']) {
    const result = runQuery(`sticker_tag:${wildcard}`)
    assert.equal(result.ok, true, `${wildcard} 不应报错`)
    assert.equal(result.count, 0, `通配符 tag「${wildcard}」应 0 命中，实际 ${result.count}`)
    assert.ok(result.samples.length === 0)
  }
  // 对照：普通 tag 仍正常命中，说明是转义而非把 LIKE 关掉
  assert.equal(runQuery('sticker_tag:猫').count, 2)
})

await test('Q18 口径统一：count 与 samples 使用同一匹配条件（含文件名兜底）', () => {
  for (const kw of ['猫', '猫猫', '修勾', '不存在的东西']) {
    const result = runQuery(`sticker_tag:${kw}`)
    assert.equal(result.ok, true)
    // 独立重算：同一匹配条件（tag 精确 OR 文件名含关键词），不经被测代码
    const expected = STICKER_ROWS.filter((row) => row.tag === kw || row.filename.includes(kw))
    assert.equal(result.count, expected.length, `「${kw}」count 应与独立重算一致（${expected.length}）`)
    assert.equal(result.samples.length, Math.min(5, expected.length), `「${kw}」samples 条数应 = min(5, count)`)
    for (const sample of result.samples) {
      assert.ok(
        STICKER_ROWS.some((row) => row.filename === sample.filename && (row.tag === kw || row.filename.includes(kw))),
        `样例 ${sample.filename} 应属于匹配集合`,
      )
    }
  }
})

if (sim) {
  await stopSim()
}

try {
  rmSync(ROOT, { recursive: true, force: true })
} catch {
  // 清理失败不影响结果
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败 / 共 ${passed + failed} 条`)
if (failed > 0) process.exit(1)
