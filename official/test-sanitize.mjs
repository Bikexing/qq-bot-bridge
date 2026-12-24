#!/usr/bin/env node
// test-sanitize.mjs — 出站清洗：思考标签 / 伪工具调用 / 内部标记不得进正文。
import assert from 'node:assert/strict'
import { sanitizeReply } from './sanitize.mjs'

let passed = 0
let failed = 0
function test(name, fn) {
  try { fn(); passed += 1; console.log(`PASS ${name}`) } catch (e) { failed += 1; console.log(`FAIL ${name}`); console.log(`  ${e.message}`) }
}

test('S1 思考标签被剥', () => {
  assert.equal(sanitizeReply('<thinking>先想一下</thinking>咱吃米饭。'), '咱吃米饭。')
  assert.equal(sanitizeReply('咱吃米饭。<analysis>分析</analysis>'), '咱吃米饭。')
})

test('S2 伪工具调用块被剥', () => {
  assert.equal(sanitizeReply('<tool_call>{"name":"search"}</tool_call>咱去查。'), '咱去查。')
  assert.equal(sanitizeReply('<function_call>{"a":1}</function_call>好。'), '好。')
})

test('S3 行级内部标记被剥', () => {
  assert.equal(sanitizeReply('[KB]无职转生\n咱记得这个。'), '咱记得这个。')
  assert.equal(sanitizeReply('[QUERY:digest_count]\n咱查查。'), '咱查查。')
  assert.equal(sanitizeReply('[[PASS]]\n咱不接话。'), '咱不接话。')
  assert.equal(sanitizeReply('[DIGEST]\n搬一条。'), '搬一条。')
})

test('S4 自述思考/工具行被剥', () => {
  assert.equal(sanitizeReply('思考过程：先判断用户意图\n咱不知道。'), '咱不知道。')
  assert.equal(sanitizeReply('工具调用：search\n咱查一下。'), '咱查一下。')
})

test('S5 正常文本不被误删', () => {
  const ok = '<咱是鲸类娘。><爱吃米饭。>'
  assert.equal(sanitizeReply(ok), ok)
  assert.equal(sanitizeReply('咱调了下尾巴，没调工具。'), '咱调了下尾巴，没调工具。')
})

test('S6 空输入/纯标记 → 空串', () => {
  assert.equal(sanitizeReply(''), '')
  assert.equal(sanitizeReply('[KB]x\n[[PASS]]'), '')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
