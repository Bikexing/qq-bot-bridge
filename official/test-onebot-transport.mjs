#!/usr/bin/env node
// test-onebot-transport.mjs — t65：OneBot 传输适配（纯逻辑）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const {
  isOneBotMode, loadOneBotConfig, parseOneBotSegments, toC2CEvent, toGroupEvent,
  buildTextSegments, buildImageSegment, buildRecordSegment, buildSendPayload, oneBotOk, oneBotMessageId,
} = await import('./onebot-transport.mjs')

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + name) } catch (e) { failed += 1; console.log('FAIL ' + name); console.log('  ' + (e?.message ?? e)) }
}

const SELF = 100000002

await test('OB1 模式判定 + 配置读取（token 拼进 ws url）', () => {
  assert.equal(isOneBotMode({ mode: 'onebot' }), true)
  assert.equal(isOneBotMode({ transport: 'napcat' }), true)
  assert.equal(isOneBotMode({ mode: 'official' }), false)
  assert.equal(isOneBotMode(null), false)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-'))
  const file = path.join(dir, 'config.onebot.json')
  fs.writeFileSync(file, JSON.stringify({ http: 'http://127.0.0.1:3000/', ws: 'ws://127.0.0.1:3001', token: 'tk', selfId: SELF }), 'utf8')
  const cfg = loadOneBotConfig(file)
  assert.equal(cfg.ok, true)
  assert.equal(cfg.http, 'http://127.0.0.1:3000', '去尾斜杠')
  assert.equal(cfg.selfId, SELF)
  assert.ok(cfg.wsUrl.includes('access_token=tk'), 'token 拼进 wsUrl')
  const bad = loadOneBotConfig(path.join(dir, 'nope.json'))
  assert.equal(bad.ok, false, '缺文件不抛')
  fs.rmSync(dir, { recursive: true, force: true })
  console.log('  onebot/napcat 判定；配置读取与 token 拼接；缺文件降级')
})

await test('OB2 消息段解析：text/at/image(GIF)/record', () => {
  const { text, attachments } = parseOneBotSegments([
    { type: 'text', data: { text: '在吗' } },
    { type: 'at', data: { qq: '123' } },
    { type: 'image', data: { url: 'https://x/a.gif', file: 'a.gif' } },
    { type: 'record', data: { file: 'v.silk' } },
  ])
  assert.equal(text, '在吗<@123>')
  assert.equal(attachments.length, 2)
  assert.equal(attachments[0].content_type, 'image/gif', 'gif 识别')
  assert.equal(attachments[1].content_type, 'audio/silk')
  assert.deepEqual(parseOneBotSegments([]), { text: '', attachments: [] })
  console.log('  文本/at 拼接；gif 与语音归入 attachments')
})

await test('OB3 私聊事件合成：u_ 前缀、OB_ 前缀、自身消息忽略', () => {
  const evt = { post_type: 'message', message_type: 'private', user_id: 100000001, message_id: 77, time: 1700000000, message: [{ type: 'text', data: { text: '在吗' } }] }
  const e = toC2CEvent(evt, { selfId: SELF })
  assert.equal(e.openid, 'u_100000001')
  assert.equal(e.id, 'OB_77')
  assert.equal(e.content, '在吗')
  assert.equal(toC2CEvent({ ...evt, user_id: SELF }, { selfId: SELF }), null, '自身消息忽略')
  assert.equal(toC2CEvent({ ...evt, message_type: 'group' }, { selfId: SELF }), null, '群消息不走私聊')
  console.log('  openid=u_…、id=OB_…；自身/异类事件 → null')
})

await test('OB4 群事件合成：g_/u_ 前缀 + author.username', () => {
  const evt = {
    post_type: 'message', message_type: 'group', group_id: 999, user_id: 100000001, message_id: 88, time: 1700000000,
    sender: { nickname: '主号', card: '群名片' },
    message: [{ type: 'text', data: { text: '看这个' } }, { type: 'image', data: { url: 'https://x/b.jpg' } }],
  }
  const e = toGroupEvent(evt, { selfId: SELF })
  assert.equal(e.group_openid, 'g_999')
  assert.equal(e.member_openid, 'u_100000001')
  assert.equal(e.author.username, '群名片', '优先群名片')
  assert.equal(e.content, '看这个')
  assert.equal(e.attachments.length, 1)
  assert.equal(toGroupEvent({ ...evt, group_id: 0 }, { selfId: SELF }), null)
  console.log('  group_openid=g_999、author 优先群名片')
})

await test('OB5 发送 payload：文本/图片/语音 + retcode 判定', () => {
  const p = buildSendPayload({ channel: 'private', targetId: 'u_123', text: '你好' })
  assert.equal(p.action, 'send_private_msg')
  assert.equal(p.params.user_id, 123, '去掉 u_ 前缀并转数字')
  assert.deepEqual(p.params.message, [{ type: 'text', data: { text: '你好' } }])
  const g = buildSendPayload({ channel: 'group', targetId: 'g_999', text: 'hi' })
  assert.equal(g.action, 'send_group_msg')
  assert.equal(g.params.group_id, 999)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob2-'))
  const img = path.join(dir, 'a.png')
  fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4E, 0x47]))
  const seg = buildImageSegment(img)
  assert.equal(seg.type, 'image')
  assert.ok(seg.data.file.startsWith('base64://'))
  assert.equal(buildImageSegment(path.join(dir, 'missing.png')), null, '读不到返回 null')
  assert.equal(buildRecordSegment('v.silk').type, 'record')
  assert.equal(buildRecordSegment(''), null)

  assert.equal(oneBotOk({ status: 'ok', retcode: 0 }), true)
  assert.equal(oneBotOk({ status: 'failed', retcode: 0 }), false)
  assert.equal(oneBotOk({ retcode: 100 }), false)
  assert.equal(oneBotOk(null), false)
  assert.equal(oneBotMessageId({ status: 'ok', retcode: 0, data: { message_id: 42 } }), '42')
  assert.equal(oneBotMessageId({ retcode: 1 }), null)
  fs.rmSync(dir, { recursive: true, force: true })
  console.log('  payload 前缀剥离；图片 base64；oneBotOk/oneBotMessageId 判定')
})

await test('OB6 空文本不组装空发送（避免空消息被平台拒）', () => {
  assert.deepEqual(buildTextSegments(''), [])
  assert.deepEqual(buildTextSegments('x'), [{ type: 'text', data: { text: 'x' } }])
  console.log('  空文本 → 空段数组，由调用方跳过')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
