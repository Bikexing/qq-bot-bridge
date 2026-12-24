#!/usr/bin/env node
// test-observe-at.mjs — t61：@ 入队标记（hasAt / peekAt）
import assert from 'node:assert/strict'
const { createObserveQueue } = await import('./observe.mjs')

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + name) } catch (e) { failed += 1; console.log('FAIL ' + name); console.log('  ' + (e?.message ?? e)) }
}

await test('A1 @ 标记：普通消息 at=false，@ 消息 at=true 且可 peek', () => {
  const q = createObserveQueue({ now: () => 1700000000000 })
  assert.equal(q.record({ groupId: 'G1', openid: 'U1', text: '<@bot> 在吗' }), true)
  assert.equal(q.hasAt('G1'), false, '普通消息不带 at')
  assert.equal(q.peekAt('G1'), null)
  assert.equal(q.record({ groupId: 'G1', openid: 'U2', text: '<@bot> 快来', at: true }), true)
  assert.equal(q.hasAt('G1'), true)
  const hit = q.peekAt('G1')
  assert.equal(hit.openid, 'U2')
  assert.equal(hit.at, true)
  assert.equal(hit.text, '快来', 'stripMentions 后入队')
  console.log('  普通 at=false；@ 消息可 peekAt，文本已剥提及')
})

await test('A2 群隔离与上限：at 条目不串群，超出上限被裁', () => {
  const q = createObserveQueue({ now: () => 1700000000000, maxPerGroup: 3 })
  q.record({ groupId: 'G1', openid: 'U1', text: 'x', at: true })
  q.record({ groupId: 'G2', openid: 'U2', text: 'y' })
  assert.equal(q.hasAt('G1'), true)
  assert.equal(q.hasAt('G2'), false)
  for (let i = 0; i < 5; i += 1) q.record({ groupId: 'G2', openid: 'U2', text: 'm' + i })
  assert.equal(q.peek('G2').length, 3, '按群裁剪到 maxPerGroup')
  assert.equal(q.hasAt('G404'), false)
  console.log('  群隔离正确；上限裁剪不影响另一群 at')
})

console.log('')
console.log('合计 ' + (passed + failed) + ' 条：通过 ' + passed + '，失败 ' + failed)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
