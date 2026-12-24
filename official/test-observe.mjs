#!/usr/bin/env node
// test-observe.mjs — t34 观察式接话（C1）离线测试：队列/规则/判断/延迟/接线断言。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const {
  stripMentions, createObserveQueue, resolveObserveConfig, shouldObserveNow,
  buildJudgeMessages, parseJudgeReply, judgeObserve, decideObserve, typingDelayFor,
  OBSERVE_DEFAULTS, OBSERVE_TYPING_MIN_MS, OBSERVE_TYPING_MAX_MS,
} = await import('./observe.mjs')

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (error) { failed += 1; console.log(`FAIL ${name}`); console.log(`  ${error?.message ?? error}`) }
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const NOW = 1_700_000_000_000
const CFG = { ...OBSERVE_DEFAULTS, enabled: true }

await test('O1 提及剥离：<@openid> 与 <@all> 去掉、空白归一', () => {
  assert.equal(stripMentions('<@!123456> 你看这个'), '你看这个')
  assert.equal(stripMentions('<@all> 开会了'), '开会了')
  assert.equal(stripMentions('a  <@ABC>  b'), 'a b')
  assert.equal(stripMentions('<@all>'), '')
  console.log('  剥离：<@id>/<@!id>/<@all> 均去掉，空消息变空串')
})

await test('O2 队列：记录/未读指针/上限/按群隔离；清空只在接话后', () => {
  const q = createObserveQueue()
  for (let i = 0; i < 25; i += 1) q.record({ groupId: 'G1', openid: 'u', nickname: 'n', text: `消息${i}`, ts: NOW + i })
  assert.equal(q.state('G1', NOW).unread.length, 20, '每群最多留 20 条')
  assert.equal(q.hasUnread('G1'), true)
  assert.equal(q.hasUnread('G2'), false)
  assert.equal(q.state('G1', NOW).unread.at(-1).text, '消息24')
  q.markJudged('G1', { replied: true, ts: NOW })
  assert.equal(q.hasUnread('G1'), false, '接话后未读清空')
  assert.equal(q.state('G1', NOW).replies, 1)
  console.log('  队列：25 条→留 20；按群隔离；接话后未读清零并计数')
})

await test('O3 规则前置：冷却 5min / 日 6 / 判断 5min1次 / 日 30', () => {
  const q = createObserveQueue()
  q.record({ groupId: 'G', text: 'hi', ts: NOW })
  const st = () => q.state('G', NOW)
  assert.deepEqual(shouldObserveNow({ state: st(), cfg: CFG, now: NOW }), { ok: true, reason: '' })
  q.markJudged('G', { replied: true, ts: NOW })
  q.record({ groupId: 'G', text: 'hi2', ts: NOW + 1000 })
  assert.equal(shouldObserveNow({ state: q.state('G', NOW + 1000), cfg: CFG, now: NOW + 1000 }).reason, 'cooldown')
  // 冷却过但判断节流未过
  assert.equal(shouldObserveNow({ state: q.state('G', NOW + 5 * 60_000 + 1), cfg: CFG, now: NOW + 5 * 60_000 + 1 }).ok, true)
  // 日上限
  const q2 = createObserveQueue()
  q2.record({ groupId: 'H', text: 'x', ts: NOW })
  q2.markJudged('H', { replied: true, ts: NOW })
  q2.record({ groupId: 'H', text: 'y', ts: NOW })
  const s2 = q2.state('H', NOW)
  s2.replies = CFG.dailyLimit
  s2.lastReplyAt = 0
  assert.equal(shouldObserveNow({ state: s2, cfg: CFG, now: NOW }).reason, 'daily_limit')
  s2.replies = 0
  s2.judgeCount = CFG.judgeDailyLimit
  assert.equal(shouldObserveNow({ state: s2, cfg: CFG, now: NOW }).reason, 'judge_daily_limit')
  s2.judgeCount = 1
  s2.lastJudgeAt = NOW
  assert.equal(shouldObserveNow({ state: s2, cfg: CFG, now: NOW + 1000 }).reason, 'judge_throttle')
  assert.equal(shouldObserveNow({ state: s2, cfg: { ...CFG, enabled: false }, now: NOW }).reason, 'disabled')
  console.log('  规则：cooldown / daily_limit / judge_daily_limit / judge_throttle / disabled 全部命中')
})

await test('O4 判断：prompt 含主 persona 与 ≤8 条；解析 yes/no；失败回退 p', async () => {
  const msgs = Array.from({ length: 12 }, (_, i) => ({ nickname: `u${i}`, text: `t${i}` }))
  const built = buildJudgeMessages({ persona: '主 persona', messages: msgs })
  assert.ok(built[0].content.includes('主 persona'))
  assert.equal(built[1].content.split('\n').length, 8, '只取最近 8 条')
  assert.deepEqual(parseJudgeReply('{"reply":"yes","how":"接一句"}'), { reply: 'yes', how: '接一句', fallback: false })
  assert.deepEqual(parseJudgeReply('```json\n{"reply":"NO"}\n```'), { reply: 'no', how: '', fallback: false })
  assert.equal(parseJudgeReply('随便说说').fallback, true)
  const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"reply":"yes","how":"hi"}' } }], usage: { prompt_tokens: 10, completion_tokens: 3 } }) })
  const judged = await judgeObserve({ persona: 'p', messages: msgs, fetchImpl: okFetch })
  assert.equal(judged.ok, true)
  assert.equal(judged.decision.reply, 'yes')
  const badFetch = async () => { throw new Error('offline') }
  const bad = await judgeObserve({ persona: 'p', messages: msgs, fetchImpl: badFetch })
  assert.equal(bad.ok, false)
  assert.equal(decideObserve({ judgeOk: false, p: 1, rng: () => 0.5 }).reply, 'yes', 'p=1 时兜底必接')
  assert.equal(decideObserve({ judgeOk: false, p: 0, rng: () => 0.5 }).reply, 'no', 'p=0 时兜底不接')
  assert.equal(decideObserve({ judgeOk: false, p: 0.25, rng: () => 0.1 }).via, 'fallback_p')
  console.log('  judge：8 条上下文；yes/no 解析；失败 → p 兜底（p=1 必接、p=0 不接）')
})

await test('O5 打字延迟：300–2500ms 上下界，可关闭', () => {
  assert.equal(typingDelayFor('', { enabled: true }), OBSERVE_TYPING_MIN_MS)
  assert.equal(typingDelayFor('短', { enabled: true }), OBSERVE_TYPING_MIN_MS)
  assert.equal(typingDelayFor('长'.repeat(200), { enabled: true }), OBSERVE_TYPING_MAX_MS)
  assert.equal(typingDelayFor('十个字十个字十个字十', { enabled: true }), 600)
  assert.equal(typingDelayFor('任意', { enabled: false }), 0)
  console.log(`  延迟：空→${OBSERVE_TYPING_MIN_MS}ms，200 字→${OBSERVE_TYPING_MAX_MS}ms，关闭→0`)
})

await test('O6 配置默认关闭 + 接线断言：非@只排队不回复、@ 仍即时、日志四件套', () => {
  const cfg = resolveObserveConfig({})
  assert.equal(cfg.enabled, false, '默认关闭（回滚态=现状）')
  assert.equal(cfg.dailyLimit, 6)
  assert.equal(cfg.judgeDailyLimit, 30)
  assert.equal(cfg.p, 0.25)
  const src = fs.readFileSync(path.join(HERE, 'bridge.mjs'), 'utf8')
  assert.ok(src.includes("from './observe.mjs'"), '必须 import observe')
  for (const ev of ['observe_queued', 'observe_judge', 'observe_skipped', 'observe_typing_delay']) {
    assert.ok(src.includes(`'${ev}'`), `缺日志 ${ev}`)
  }
  assert.ok(src.includes('GROUP_MESSAGE_CREATE'), '全量非@事件已接线')
  const queuedIdx = src.indexOf('observe_queued')
  assert.ok(src.includes('handleGroupMessage(event, { fullMessage: false })'), '@ 派发仍走 fullMessage:false 入口（t62 后 @ 普通聊天改为入队，见 test-at-queue）')
  const branchIdx = src.indexOf('if (fullMessage && !mentionAsAt && !infinityOn')
  assert.ok(branchIdx > 0 && queuedIdx > branchIdx, '非@排队分支仍在（t62 新增 @ 入队块单独守护）')
  const tail = src.slice(queuedIdx, queuedIdx + 900)
  assert.ok(tail.includes('return'), '排队后直接 return（不立即回复）')
  assert.ok(!tail.includes('sendGroupMessage'), '该分支内不得直接发消息')
  console.log('  接线：默认关闭；四类日志齐备；排队在非@分支且立即 return，@ 分支未动')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
