#!/usr/bin/env node
// test-onebot-ws.mjs — t67：WS 分发（mock WebSocket）+ 官方事件形状
import assert from 'node:assert/strict'
const { toOfficialC2CEvent, toOfficialGroupEvent, startOneBotWs, loadOneBotConfig } = await import('./onebot-transport.mjs')

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + name) } catch (e) { failed += 1; console.log('FAIL ' + name); console.log('  ' + (e?.message ?? e)) }
}
const SELF = 100000002

function makeFakeWs() {
  const made = []
  class FakeWs {
    constructor(url, opts) { this.url = url; this.opts = opts; made.push(this) }
    close() { this.closed = true; if (this.onclose) this.onclose() }
    emit(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }) }
  }
  return { FakeWs, made }
}

await test('WS1 官方事件形状：data.author + attachments', () => {
  const c = toOfficialC2CEvent({ post_type: 'message', message_type: 'private', user_id: 100000001, message_id: 7, message: [{ type: 'text', data: { text: '在吗' } }] }, { selfId: SELF })
  assert.equal(c.data.id, 'OB_7')
  assert.equal(c.data.content, '在吗')
  assert.equal(c.data.author.user_openid, 'u_100000001')
  assert.deepEqual(c.data.attachments, [])
  const g = toOfficialGroupEvent({ post_type: 'message', message_type: 'group', group_id: 9, user_id: 1, message_id: 8, sender: { nickname: 'n' }, message: [{ type: 'text', data: { text: 'hi' } }] }, { selfId: SELF })
  assert.equal(g.data.group_openid, 'g_9')
  assert.equal(g.data.author.member_openid, 'u_1')
  assert.equal(g.data.author.username, 'n')
  console.log('  私聊/群事件 data 形状与 bridge 一致')
})

await test('WS2 连接与分发：私聊/群各调用一次 handler', async () => {
  const { FakeWs, made } = makeFakeWs()
  const calls = []
  const logs = []
  const ws = startOneBotWs({
    cfg: { wsUrl: 'ws://127.0.0.1:3001?access_token=t', selfId: SELF, token: 't', mergeWindowMs: 0, silenceMs: 0 },
    handlers: { handleC2C: async (e) => calls.push(['c2c', e.data.content]), handleGroupMessage: async (e) => calls.push(['group', e.data.content]) },
    log: (l, ev, f) => logs.push(ev),
    WebSocketImpl: FakeWs,
  })
  assert.equal(made.length, 1)
  assert.ok(made[0].url.includes('access_token=t'))
  assert.ok(made[0].opts.headers.authorization.startsWith('Bearer '))
  made[0].emit({ post_type: 'message', message_type: 'private', user_id: 100000001, message_id: 1, message: [{ type: 'text', data: { text: '在吗' } }] })
  made[0].emit({ post_type: 'message', message_type: 'group', group_id: 9, user_id: 2, message_id: 2, message: [{ type: 'text', data: { text: '群里的' } }] })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(calls, [['c2c', '在吗'], ['group', '群里的']])
  assert.ok(logs.includes('onebot_msg_in'))
  ws.stop()
  console.log('  私聊 → handleC2C；群 → handleGroupMessage；onebot_msg_in 已记')
})

await test('WS3 自身消息/非 message/非JSON 全部忽略', async () => {
  const { FakeWs, made } = makeFakeWs()
  const calls = []
  const ws = startOneBotWs({
    cfg: { wsUrl: 'ws://x', selfId: SELF, token: '', mergeWindowMs: 0, silenceMs: 0 },
    handlers: { handleC2C: async () => calls.push('c2c'), handleGroupMessage: async () => calls.push('group') },
    log: () => {},
    WebSocketImpl: FakeWs,
  })
  made[0].emit({ post_type: 'message', message_type: 'private', user_id: SELF, message_id: 3, message: [{ type: 'text', data: { text: '自己' } }] })
  made[0].emit({ post_type: 'meta_event', meta_event_type: 'heartbeat' })
  if (made[0].onmessage) made[0].onmessage({ data: 'not-json' })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(calls, [])
  ws.stop()
  console.log('  自身消息 / 心跳 / 坏 JSON → 零派发')
})

await test('WS4 handler 抛错只 warn，不中断循环', async () => {
  const { FakeWs, made } = makeFakeWs()
  const logs = []
  const ok = []
  const ws = startOneBotWs({
    cfg: { wsUrl: 'ws://x', selfId: SELF, mergeWindowMs: 0, silenceMs: 0 },
    handlers: {
      handleC2C: async (e) => { if (e.data.content === '炸') throw new Error('boom'); ok.push(e.data.content) },
    },
    log: (l, ev) => logs.push(ev),
    WebSocketImpl: FakeWs,
  })
  made[0].emit({ post_type: 'message', message_type: 'private', user_id: 1, message_id: 1, message: [{ type: 'text', data: { text: '炸' } }] })
  made[0].emit({ post_type: 'message', message_type: 'private', user_id: 1, message_id: 2, message: [{ type: 'text', data: { text: '第二条' } }] })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(ok, ['第二条'], '第二条仍被处理')
  assert.ok(logs.includes('onebot_dispatch_failed'))
  ws.stop()
  console.log('  抛错记录 onebot_dispatch_failed，后续消息照常处理')
})

await test('WS5 stop 可关闭连接；无 WebSocket 时降级 warn', async () => {
  const { FakeWs, made } = makeFakeWs()
  const ws = startOneBotWs({ cfg: { wsUrl: 'ws://x', selfId: 0, mergeWindowMs: 0, silenceMs: 0 }, handlers: {}, log: () => {}, WebSocketImpl: FakeWs })
  ws.stop()
  assert.equal(made[0].closed, true)
  const logs = []
  startOneBotWs({ cfg: { wsUrl: 'ws://x' }, log: (l, ev) => logs.push(ev), WebSocketImpl: null })
  assert.ok(logs.includes('onebot_ws_unavailable'))
  console.log('  stop 关闭连接；缺实现时 onebot_ws_unavailable')
})

console.log('')
console.log('合计 ' + (passed + failed) + ' 条：通过 ' + passed + '，失败 ' + failed)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
