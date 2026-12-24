#!/usr/bin/env node
// test-recall.mjs — t32 撤回功能离线测试（不联网、不发真实消息、不写生产 state）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const {
  RECALL_WINDOW_MS, RECALL_MAX, RECALL_PER_GROUP, RECALL_C2C_TEXT,
  createRecallBuffer, clampRecallCount, parseRecallCommand, parseSelfRecallLine,
  recallGroupMessages, recallReplyText, recallErrorText,
} = await import('./recall.mjs')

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
    console.log(`  ${error?.message ?? error}`)
  }
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const NOW = 1_700_000_000_000

await test('R1 环形缓冲：每群最近 50 条、超限丢最旧、按群隔离', () => {
  const buf = createRecallBuffer({ perGroup: RECALL_PER_GROUP, now: () => NOW })
  for (let i = 0; i < 60; i += 1) buf.record({ groupId: 'G1', msgId: `m${i}`, ts: NOW + i })
  const list = buf.list('G1')
  assert.equal(list.length, RECALL_PER_GROUP, `应只留 ${RECALL_PER_GROUP} 条，实际 ${list.length}`)
  assert.equal(list[0].msgId, 'm10', '最旧的被丢弃')
  assert.equal(list.at(-1).msgId, 'm59')
  buf.record({ groupId: 'G2', msgId: 'x1', ts: NOW })
  assert.equal(buf.list('G2').length, 1, '群之间互不影响')
  assert.deepEqual(buf.list('NOPE'), [])
  console.log(`  缓冲：60 条写入后保留 ${list.length} 条（m10..m59），按群隔离`)
})

await test('R2 条数夹紧：默认 1，<1→1，>10→10；命令解析 /recall、撤回、全角斜杠', () => {
  assert.equal(clampRecallCount(undefined), 1)
  assert.equal(clampRecallCount('3'), 3)
  assert.equal(clampRecallCount(0), 1)
  assert.equal(clampRecallCount(-5), 1)
  assert.equal(clampRecallCount(99), RECALL_MAX)
  assert.deepEqual(parseRecallCommand('/recall'), { matched: true, count: 1 })
  assert.deepEqual(parseRecallCommand('/recall 3'), { matched: true, count: 3 })
  assert.deepEqual(parseRecallCommand('撤回'), { matched: true, count: 1 })
  assert.deepEqual(parseRecallCommand('／撤回 5'), { matched: true, count: 5 })
  assert.deepEqual(parseRecallCommand('撤回 99'), { matched: true, count: 10 })
  assert.deepEqual(parseRecallCommand('帮我撤回一下'), { matched: false, count: 0 })
  console.log('  夹紧：默认 1 / 0→1 / 99→10；/recall、撤回、全角斜杠均可解析')
})

await test('R3 2 分钟边界：1:59 可撤、2:01 跳过（边界上 2:00 整仍可撤）', async () => {
  const buf = createRecallBuffer()
  buf.record({ groupId: 'G', msgId: 'fresh', ts: NOW - 119_000 })
  buf.record({ groupId: 'G', msgId: 'edge', ts: NOW - 120_000 })
  buf.record({ groupId: 'G', msgId: 'old', ts: NOW - 121_000 })
  const deleted = []
  const result = await recallGroupMessages({
    buffer: buf, groupId: 'G', count: 3, now: NOW, delayMs: 0,
    deleteFn: async (id) => { deleted.push(id) },
  })
  assert.deepEqual(deleted.sort(), ['edge', 'fresh'].sort(), `1:59 与 2:00 可撤、2:01 跳过，实际 ${deleted.join(',')}`)
  assert.equal(result.ok, 2)
  assert.equal(result.expired, 1)
  assert.equal(RECALL_WINDOW_MS, 120_000)
  console.log(`  边界：删除 ${deleted.join('/')}；2:01 那条 skipped(expired=${result.expired})`)
})

await test('R4 错误码映射：40064004/40062003/40061001，失败不抛', async () => {
  assert.equal(recallErrorText(40064004), '超过撤回时限（2 分钟）')
  assert.equal(recallErrorText(40062003), '无操作权限')
  assert.equal(recallErrorText(40061001), '参数无效')
  assert.ok(recallErrorText(49999999).includes('49999999'), '未知码保留原码')
  const buf = createRecallBuffer()
  buf.record({ groupId: 'G', msgId: 'a', ts: NOW })
  buf.record({ groupId: 'G', msgId: 'b', ts: NOW })
  const result = await recallGroupMessages({
    buffer: buf, groupId: 'G', count: 2, now: NOW, delayMs: 0,
    deleteFn: async (id) => { const e = new Error('fail'); e.code = id === 'b' ? 40064004 : 40062003; throw e },
  })
  assert.equal(result.ok, 0)
  assert.equal(result.failed.length, 2)
  assert.deepEqual(result.failed.map((f) => f.code).sort(), [40062003, 40064004].sort())
  assert.ok(recallReplyText(result).includes('超过撤回时限'), '回复取首个失败原因')
  console.log(`  映射：40064004→超时、40062003→无权限、40061001→参数无效；失败计入 failed 不抛`)
})

await test('R5 自撤控制行：仅首行生效、条数夹紧、正文保留、非首行不触发', () => {
  assert.deepEqual(parseSelfRecallLine('[撤回]'), { matched: true, count: 1, rest: '' })
  assert.deepEqual(parseSelfRecallLine('[撤回 3]\n好，我撤了'), { matched: true, count: 3, rest: '好，我撤了' })
  assert.deepEqual(parseSelfRecallLine('[撤回 99]\n正文'), { matched: true, count: 10, rest: '正文' })
  const notFirst = parseSelfRecallLine('你看这条 [撤回] 行不行')
  assert.equal(notFirst.matched, false, '非首行不触发')
  assert.equal(notFirst.rest, '你看这条 [撤回] 行不行', '未触发时正文原样返回')
  const plain = parseSelfRecallLine('普通回复')
  assert.equal(plain.matched, false)
  console.log('  自撤行：[撤回] / [撤回 n] 首行生效，99→10；正文保留；非首行不触发')
})

await test('R6 结果文案：成功/全过期/无记录/全失败', () => {
  assert.equal(recallReplyText({ ok: 2, candidates: 2, expired: 0, failed: [] }), '已撤回 2 条。')
  assert.ok(recallReplyText({ ok: 1, candidates: 1, expired: 1, failed: [] }).includes('1 条超过 2 分钟跳过'))
  assert.ok(recallReplyText({ ok: 0, candidates: 0, expired: 3, failed: [] }).includes('超过 2 分钟时限'))
  assert.ok(recallReplyText({ ok: 0, candidates: 0, expired: 0, failed: [] }).includes('还没有我发过的消息'))
  assert.ok(recallReplyText({ ok: 0, candidates: 1, expired: 0, failed: [{ message: '无操作权限' }] }).includes('无操作权限'))
  assert.ok(RECALL_C2C_TEXT.includes('单聊暂不支持撤回'))
  console.log('  文案：已撤回 N 条 / 全过期 / 无记录 / 失败原因 四态齐备')
})

await test('R7 接线断言：自撤在发送前拦截、owner 命令与 C2C 提示在位、日志带 trigger', () => {
  const src = fs.readFileSync(path.join(HERE, 'bridge.mjs'), 'utf8')
  assert.ok(src.includes('parseSelfRecallLine(content)'), '必须解析首行自撤标记')
  assert.ok(src.includes("trigger: 'self'") && src.includes("trigger: 'owner'"), '两种 trigger 都要有')
  assert.ok(src.includes('recallBuffer.record({ groupId: groupOpenid'), '发送成功后要记录 msgId')
  assert.ok(src.includes('RECALL_C2C_TEXT'), '私聊要提示不支持')
  const selfIdx = src.indexOf('parseSelfRecallLine(content)')
  const bodyIdx = src.indexOf('const body = isSyntheticProactiveMsgId(msgId)')
  assert.ok(selfIdx > 0 && selfIdx < bodyIdx, '自撤拦截必须在组装 body 之前（标记行不发出）')
  console.log('  接线：自撤先于 body 组装；owner/self trigger 与 C2C 提示均在位')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
