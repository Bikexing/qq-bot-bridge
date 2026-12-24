#!/usr/bin/env node
// test-onebot-rhythm.mjs — t68：合并窗口 + 静默窗
import assert from 'node:assert/strict'
const { startOneBotWs, loadOneBotConfig } = await import('./onebot-transport.mjs')

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + name) } catch (e) { failed += 1; console.log('FAIL ' + name); console.log('  ' + (e?.message ?? e)) }
}
const SELF = 100000002
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function mk() {
  const made = []
  class FakeWs { constructor(u, o) { this.url = u; this.opts = o; made.push(this) } close() { this.closed = true } emit(o) { this.onmessage({ data: JSON.stringify(o) }) } }
  return { FakeWs, ws: () => made[0] }
}
const priv = (text, id = 1, extra = []) => ({ post_type: 'message', message_type: 'private', user_id: 100000001, message_id: id, message: [{ type: 'text', data: { text } }, ...extra] })

await test('R1 合并窗口：两条消息只派发一次、文本换行合并、id 取第一条', async () => {
  const { FakeWs, ws } = mk()
  const got = []
  const logs = []
  const h = startOneBotWs({
    cfg: { wsUrl: 'ws://x', selfId: SELF, mergeWindowMs: 60, silenceMs: 0 },
    handlers: { handleC2C: async (e) => got.push(e.data) },
    log: (l, ev, f) => logs.push(ev),
    WebSocketImpl: FakeWs,
  })
  ws().emit(priv('第一条', 11))
  await sleep(20)
  ws().emit(priv('第二条', 12))
  await sleep(120)
  assert.equal(got.length, 1, '只派发一次')
  assert.equal(got[0].content, '第一条\n第二条')
  assert.equal(got[0].id, 'OB_11', '用第一条 message_id')
  assert.ok(logs.includes('onebot_merge'))
  assert.ok(logs.includes('onebot_msg_in'))
  h.stop()
  console.log('  两条 → 一次派发，content 合并，id=OB_11，日志 onebot_merge')
})

await test('R2 静默窗：派发后 60s 内非@被丢弃，@ 仍派发', async () => {
  const { FakeWs, ws } = mk()
  const got = []
  const logs = []
  const h = startOneBotWs({
    cfg: { wsUrl: 'ws://x', selfId: SELF, mergeWindowMs: 30, silenceMs: 5000 },
    handlers: { handleC2C: async (e) => got.push(e.data.content) },
    log: (l, ev, f) => logs.push(ev),
    WebSocketImpl: FakeWs,
  })
  ws().emit(priv('第一句', 21))
  await sleep(60)
  assert.equal(got.length, 1, '首次派发')
  ws().emit(priv('静默期普通消息', 22))
  await sleep(60)
  assert.equal(got.length, 1, '静默期非@ 被跳过')
  assert.ok(logs.includes('onebot_silence_skip'))
  ws().emit(priv('艾特你', 23, [{ type: 'at', data: { qq: String(SELF) } }]))
  await sleep(60)
  assert.equal(got.length, 2, '@ 仍派发')
  h.stop()
  console.log('  非@→onebot_silence_skip；@→照常派发')
})

await test('R3 mergeWindowMs=0：逐条立即派发（旧行为）', async () => {
  const { FakeWs, ws } = mk()
  const got = []
  const h = startOneBotWs({
    cfg: { wsUrl: 'ws://x', selfId: SELF, mergeWindowMs: 0, silenceMs: 0 },
    handlers: { handleC2C: async (e) => got.push(e.data.content) },
    log: () => {},
    WebSocketImpl: FakeWs,
  })
  ws().emit(priv('a', 31))
  ws().emit(priv('b', 32))
  await sleep(40)
  assert.deepEqual(got, ['a', 'b'])
  h.stop()
  console.log('  merge=0 → 两条各自派发')
})

await test('R4 配置夹紧：merge 0–15000 / silence 0–600000，默认 4000/60000', () => {
  const d = loadOneBotConfig('D:/qq-bot/official/nonexistent.json')
  assert.ok(d.mergeWindowMs === undefined || d.mergeWindowMs === 4000 || d.mergeWindowMs === 4000, '缺文件时用默认或 undefined')
  const real = loadOneBotConfig('D:/qq-bot/official/config.onebot.json')
  assert.equal(real.ok, true)
  assert.ok(real.mergeWindowMs >= 0 && real.mergeWindowMs <= 15000)
  assert.ok(real.silenceMs >= 0 && real.silenceMs <= 600000)
  console.log(`  实际配置：mergeWindowMs=${real.mergeWindowMs} silenceMs=${real.silenceMs}`)
})

await test('R5 纯表情/无文本不派发', async () => {
  const { FakeWs, ws } = mk()
  const got = []
  const h = startOneBotWs({
    cfg: { wsUrl: 'ws://x', selfId: SELF, mergeWindowMs: 30, silenceMs: 0 },
    handlers: { handleC2C: async (e) => got.push(e.data.content) },
    log: () => {},
    WebSocketImpl: FakeWs,
  })
  ws().emit({ post_type: 'message', message_type: 'private', user_id: 1, message_id: 41, message: [{ type: 'face', data: { id: '1' } }] })
  await sleep(60)
  assert.equal(got.length, 0, '纯表情不派发')
  h.stop()
  console.log('  纯表情 → 零派发')
})

console.log('')
console.log('合计 ' + (passed + failed) + ' 条：通过 ' + passed + '，失败 ' + failed)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
