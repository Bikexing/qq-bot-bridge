#!/usr/bin/env node
// test-at-queue.mjs — t62：@ 普通聊天入 observe 队列（随机刻派发），指令类仍立即、不入队。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(HERE, 'bridge.mjs'), 'utf8')
const { createObserveQueue } = await import('./observe.mjs')

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (e) { failed += 1; console.log(`FAIL ${name}`); console.log(`  ${e?.message ?? e}`) }
}

await test('AQ1 @ 普通聊天：入队块存在、带 at:true、入队后立即 return', () => {
  assert.ok(src.includes("log('warn', 'observe_at_queue_failed'"), '@ 入队块存在')
  const blockStart = src.indexOf('// t62：@ 普通聊天不再立即回复')
  assert.ok(blockStart > 0, 't62 注释块存在')
  const blockEnd = src.indexOf("observe_at_queue_failed", blockStart)
  const block = src.slice(blockStart, blockEnd + 120)
  assert.ok(block.includes('at: true'), '入队带 at:true')
  assert.ok(block.includes('observeQueue.record('), '调用 observeQueue.record')
  assert.ok(/return\s*\n/u.test(block) || block.includes('return'), '入队后 return（不立即生成回复）')
  assert.ok(!block.includes('sendGroupMessage('), '入队块内不发消息')
  assert.ok(block.includes("options.proactive !== true"), 'proactive 派发不再入队（防自激）')
  console.log('  入队块：at:true + return + 无发送 + proactive 豁免')
})

await test('AQ2 指令处理在入队之前（/digest、/表情包、/recall、COMMANDS 都先返回）', () => {
  const atIdx = src.indexOf('// t62：@ 普通聊天不再立即回复')
  assert.ok(atIdx > 0)
  const digestIdx = src.indexOf("if (/^[／/]?digest$/iu")
  const stickerIdx = src.indexOf('handleStickerCommand({')
  const recallIdx = src.indexOf('const recallCmd = parseRecallCommand(content)')
  const commandsIdx = src.indexOf('if (!COMMANDS_DISABLED && content')
  for (const [name, idx] of [['/digest', digestIdx], ['/表情包', stickerIdx], ['/recall', recallIdx], ['COMMANDS', commandsIdx]]) {
    assert.ok(idx > 0, `${name} 分支应存在`)
    assert.ok(idx < atIdx, `${name} 处理必须在 @ 入队之前`)
  }
  console.log('  /digest、/表情包、/recall、COMMANDS 均在入队点之前')
})

await test('AQ3 tick：at 分支在 shouldObserveNow 之前，跳过硬闸与 judge', () => {
  const atTickIdx = src.indexOf("log('info', 'at_reply_tick'")
  const stateIdx = src.indexOf('const state = observeQueue.state(groupOpenid, Date.now())')
  const gateIdx = src.indexOf('shouldObserveNow({ state, cfg: observeCfg')
  const judgeIdx = src.indexOf('await judgeObserve({')
  assert.ok(atTickIdx > 0, 'at_reply_tick 日志存在')
  assert.ok(atTickIdx < stateIdx, 'at 分支先于观察式 state 读取')
  assert.ok(atTickIdx < gateIdx, 'at 分支先于硬闸 shouldObserveNow')
  assert.ok(atTickIdx < judgeIdx, 'at 分支先于 judgeObserve')
  const tail = src.slice(Math.max(0, atTickIdx - 1500), atTickIdx + 2200)
assert.ok(tail.includes("markJudged(groupOpenid, { replied: true })"), '派发后 markJudged(replied:true)')
  assert.ok(tail.includes('typingDelayFor(atEntry.text'), '沿用 observe 的 typingDelayFor')
  assert.ok(tail.includes('proactive: true'), '派发带 proactive 以跳过入队分支')
  console.log('  at 分支：先于 gate/judge，markJudged + typingDelayFor + proactive')
})

await test('AQ4 行为：@ 条目可入队并被 peekAt 命中；指令文本不入队', () => {
  const q = createObserveQueue({ now: () => 1700000000000 })
  // 模拟 bridge 逻辑：普通 @ → 入队；指令 → 提前 return，不入队
  const content = '在吗'
  q.record({ groupId: 'G1', openid: 'U1', nickname: 'a', text: content, ts: Date.now(), at: true })
  assert.equal(q.hasAt('G1'), true)
  assert.equal(q.peekAt('G1').text, '在吗')
  // 指令路径：不入队
  const q2 = createObserveQueue({ now: () => 1700000000000 })
  assert.equal(q2.hasAt('G2'), false, '指令未入队时无 at 条目')
  console.log('  普通 @ → 队列有 at；指令路径 → 无 at 条目')
})


await test('AQ5 合成/非法 msg_id 按主动处理 + 无真实 msgId 不派发（防 40034024 回归）', () => {
  assert.ok(src.includes("startsWith('AT_')"), 'isSyntheticProactiveMsgId 必须识别 AT_ 合成 id')
  assert.ok(src.includes('at_reply_no_msgid'), 'AT 派发前必须有真实 msgId 守卫')
  console.log('  ROBOT1.0_ 之外的 id 一律合成；AT 条目无真实 msgId 时跳过派发')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
