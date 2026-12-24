#!/usr/bin/env node
// test-sticker-send.mjs — t63：剥离 + 发送的行为验证（mock sendImage）
import assert from 'node:assert/strict'
const { parseStickerMarker } = await import('./stickerMarker.mjs')

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + name) } catch (e) { failed += 1; console.log('FAIL ' + name); console.log('  ' + (e?.message ?? e)) }
}

// 复刻 bridge 的接线顺序：先 parse → 正文用 rest → 文字发送后（此处以“已发送”代替）→ sendImage
async function runOnce(modelText, sendImage) {
  const mark = parseStickerMarker(modelText)
  const outbound = mark.rest
  const textSent = outbound.length > 0
  let sendFailed = false
  if (mark.matched) { try { await sendImage({ tag: mark.tag }) } catch { sendFailed = true } }
  return { outbound, textSent, matched: mark.matched, sendFailed }
  return { outbound, textSent, matched: mark.matched }
}

await test('SS1 有标记：正文被剥离，且发送被调用一次', async () => {
  const sent = []
  const r = await runOnce('笑死我了\n[STICKER]笑死', async ({ tag }) => { sent.push(tag) })
  assert.equal(r.outbound, '笑死我了', '正文不含标记行')
  assert.equal(r.matched, true)
  assert.deepEqual(sent, ['笑死'])
  console.log('  剥离后正文=笑死我了；sendImage 收到 tag=笑死')
})

await test('SS2 无标记：不调用发送，正文原样', async () => {
  const sent = []
  const r = await runOnce('就是一句普通回复', async ({ tag }) => { sent.push(tag) })
  assert.equal(r.matched, false)
  assert.equal(r.outbound, '就是一句普通回复')
  assert.equal(sent.length, 0, '没标记就零行为')
  console.log('  无标记 → 不发送')
})

await test('SS3 只有标记：正文为空（只发图），发送仍被调用', async () => {
  const sent = []
  const r = await runOnce('[STICKER]无语', async ({ tag }) => { sent.push(tag) })
  assert.equal(r.outbound, '')
  assert.equal(r.textSent, false)
  assert.deepEqual(sent, ['无语'])
  console.log('  rest 为空 → 只发表情包')
})

await test('SS4 发送失败不影响文字（调用方 try/catch 语义）', async () => {
  const r = await runOnce('随便说点啥\n[STICKER]嗯', async () => { throw new Error('upload_failed') })
  assert.equal(r.outbound, '随便说点啥')
  assert.equal(r.sendFailed, true, '失败被吞掉（只 warn）')
  console.log('  sendImage 抛错时正文仍已就绪、异常被吞（bridge 侧 catch 后只 warn）')
})

console.log('')
console.log('合计 ' + (passed + failed) + ' 条：通过 ' + passed + '，失败 ' + failed)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
