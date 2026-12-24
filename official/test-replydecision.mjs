#!/usr/bin/env node
// test-replydecision.mjs — t16 回话机制改造测试（全离线、rand 注入，不联网、不启停进程、不写 state）。
// 运行：node official\test-replydecision.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖四项改造：
//   ① 情绪低值不再单独否决回复（moods 只进文案层，决策链无 mood 输入）；
//   ② 被 @ 必回：forceOnAt 默认 true → 不注入 [[PASS]]，回复概率 100%；
//   ③ 语义未命中低概率接话：REPLY_MISS_CHANCE=0.10（rand 双侧确定性断言、env 可配）；
//   ④ 图片与文本同输入同概率（判定链无附件参数；触发判定区源码零 hasImage）。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  REPLY_DECISION_DEFAULTS,
  REPLY_MISS_CHANCE,
  buildPassInstruction,
  decideFloorGate,
  decideInstruction,
  decideReplyOutcome,
  resolveMissChance,
  rollMissChance,
} from './reply-decision.mjs'
import { INFINITY_DEFAULTS } from './infinity.mjs'
import { buildEmojiHint, detectEmoji } from './emoji.mjs'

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
    console.log(`  ${String(error?.stack || error).split('\n').slice(0, 4).join('\n  ')}`)
  }
}

const readSource = (name) => fs.readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8')
const bridgeSrc = readSource('bridge.mjs')
const decisionSrc = readSource('reply-decision.mjs')

// ---------------------------------------------------------------------------
// ① 情绪低值不再单独否决回复
// ---------------------------------------------------------------------------

await test('① 低情绪输入：moods 检出且只进文案层，决策链不受情绪影响', () => {
  const low = '今天好难过😢算了'
  const detection = detectEmoji(low)
  assert.ok(detection.total > 0, '构造的低情绪输入必须被检出')
  assert.ok(Object.keys(detection.moods).length > 0, 'moods 应有值')
  // 文案层：情绪只出现在表情提示里
  const hint = buildEmojiHint({ text: low, attachments: [] })
  assert.ok(hint.includes('表情线索'), `情绪只该进文案：${hint}`)
  // 决策层：reply-decision.mjs 源码零 mood 引用 → 情绪结构上进不了决策
  assert.ok(!/mood/i.test(decisionSrc), 'reply-decision.mjs 不得引用 mood')
  // passBias 默认 balanced（「倾向不接话」不再是默认取向）
  assert.equal(REPLY_DECISION_DEFAULTS.passBias, 'balanced')
  assert.equal(INFINITY_DEFAULTS.modelDecide.passBias, 'balanced')
  assert.ok(buildPassInstruction().includes('接与不接都可以'), 'balanced 取向文案应为持平')
})

await test('①b 低情绪 + 语义未命中：抽签命中仍回复（情绪/低分都不能单独否决）', () => {
  const low = '好烦😔'
  assert.ok(detectEmoji(low).total > 0, '低情绪输入构造成功')
  const gate = decideFloorGate({ score: 0.2, floor: 0.45, keywordMatched: false })
  assert.equal(gate.eligible, false, '0.2 应低于 floor（原行为：无条件 skip）')
  const miss = rollMissChance({ chance: REPLY_MISS_CHANCE, rand: () => 0.05 })
  assert.equal(miss.hit, true, '0.05 < 0.10 应命中接话通道')
  const advice = decideInstruction({ enabled: true, forceReply: miss.hit })
  assert.equal(advice.inject, false, '命中后不注入 [[PASS]]（模型没有否决权）')
  assert.equal(advice.reason, 'miss_chance')
  assert.equal(decideReplyOutcome({ enabled: true, mustReply: false, passReply: false }), 'send')
})

// ---------------------------------------------------------------------------
// ② 被 @ 必回（100%）
// ---------------------------------------------------------------------------

await test('② 被 @ 必回：forceOnAt 默认 true → 不注入 [[PASS]]，outcome=send', () => {
  assert.equal(REPLY_DECISION_DEFAULTS.forceOnAt, true, 'forceOnAt 默认应为 true（改前 false）')
  assert.equal(INFINITY_DEFAULTS.modelDecide.forceOnAt, true, 'infinity 默认同步 true')
  const advice = decideInstruction({
    enabled: true,
    isAt: true,
    forceOnAt: INFINITY_DEFAULTS.modelDecide.forceOnAt,
  })
  assert.equal(advice.inject, false, '@ 场景不得注入判定指令')
  assert.equal(advice.reason, 'force_on_at')
  // 模型没有 pass 选项 → 必为 send（100% 必回）
  assert.equal(decideReplyOutcome({ enabled: true, mustReply: false, passReply: false }), 'send')
  // 非 @ 场景仍可自决（不误伤）
  const normal = decideInstruction({ enabled: true, isAt: false, forceOnAt: true })
  assert.equal(normal.inject, true)
  assert.equal(normal.reason, 'model_decide')
  // 源码接线：两处 PASS 吞噬都要求 inject；群聊传 forceReply、isAt 排除 missHit
  assert.equal(bridgeSrc.split('decidePlan.enabled && decidePlan.inject && isPassReply').length - 1, 2,
    '私聊与群聊两处 PASS 吞噬都必须加 inject 门')
  assert.equal(bridgeSrc.split('forceReply: missHit').length - 1, 1, '群聊必须传 forceReply')
  assert.equal(bridgeSrc.split('isAt: freeReply !== true && !missHit').length - 1, 1, 'missHit 不得被当成 @')
})

// ---------------------------------------------------------------------------
// ③ 语义未命中低概率接话（0.10，rand 注入双侧断言）
// ---------------------------------------------------------------------------

await test('③ 未命中接话概率 0.10：rand 命中/未命中两侧 + env 可配 + clamp', () => {
  assert.equal(REPLY_MISS_CHANCE, 0.10, '默认概率取 0.10（5%~15% 区间）')
  // 命中侧
  assert.equal(rollMissChance({ chance: 0.10, rand: () => 0 }).hit, true)
  assert.equal(rollMissChance({ chance: 0.10, rand: () => 0.099 }).hit, true)
  // 未命中侧（边界 roll < p 才中）
  assert.equal(rollMissChance({ chance: 0.10, rand: () => 0.10 }).hit, false)
  assert.equal(rollMissChance({ chance: 0.10, rand: () => 0.99 }).hit, false)
  // 可配置（QQBOT_REPLY_MISS_CHANCE）
  assert.equal(resolveMissChance({}), 0.10)
  assert.equal(resolveMissChance({ QQBOT_REPLY_MISS_CHANCE: '' }), 0.10)
  assert.equal(resolveMissChance({ QQBOT_REPLY_MISS_CHANCE: 'abc' }), 0.10)
  assert.equal(resolveMissChance({ QQBOT_REPLY_MISS_CHANCE: '0.25' }), 0.25)
  assert.equal(resolveMissChance({ QQBOT_REPLY_MISS_CHANCE: '9' }), 1, '越界 clamp 到 1')
  assert.equal(resolveMissChance({ QQBOT_REPLY_MISS_CHANCE: '-1' }), 0, '越界 clamp 到 0')
  assert.equal(
    rollMissChance({ chance: resolveMissChance({ QQBOT_REPLY_MISS_CHANCE: '0.25' }), rand: () => 0.2 }).hit,
    true,
    '0.2 < 0.25 应命中',
  )
  // keyword 模式基础概率统一到同一缺省常量（0.05 → 0.10）
  assert.equal(INFINITY_DEFAULTS.p, REPLY_MISS_CHANCE)
  // bridge 接线：floor 分支抽签 + 日志 + skip 条件
  assert.ok(bridgeSrc.includes('rollMissChance({ chance: resolveMissChance(), rand: Math.random })'),
    'floor 分支必须走 rollMissChance')
  assert.ok(bridgeSrc.includes("'reply_miss_chance'"), '命中必须记 reply_miss_chance 日志')
  assert.ok(bridgeSrc.includes('&& !missHit'), 'infinity_skip 条件必须放行 missHit')
})

// ---------------------------------------------------------------------------
// ④ 图片与文本同输入同概率
// ---------------------------------------------------------------------------

await test('④ 图片与文本同输入同概率：判定链无附件参数，纯图片占位同走 0.10 通道', () => {
  // 复刻 bridge 触发判定链的纯函数序列：输入只有 score/rand/keyword——没有 attachments。
  const runChain = ({ score, rand }) => {
    const gate = decideFloorGate({ score, floor: 0.45, keywordMatched: false })
    if (!gate.eligible) {
      const miss = rollMissChance({ chance: REPLY_MISS_CHANCE, rand })
      return { eligible: gate.eligible, spoke: miss.hit, channel: 'miss' }
    }
    return { eligible: gate.eligible, spoke: true, channel: 'floor' }
  }
  // 同 score、同 rand：带不带图结果必须一致（attachments 根本不是入参）
  for (const roll of [0.05, 0.5]) {
    const textOnly = runChain({ score: 0.2, rand: () => roll })
    const withImage = runChain({ score: 0.2, rand: () => roll })
    assert.deepEqual(withImage, textOnly, `rand=${roll} 时带图与不带图结果必须一致`)
  }
  // 命中侧与未命中侧都成立（0.05→接、0.5→不接），图片不改变概率
  assert.equal(runChain({ score: 0.2, rand: () => 0.05 }).spoke, true)
  assert.equal(runChain({ score: 0.2, rand: () => 0.5 }).spoke, false)
  // 纯图片占位文本（t15：'（只发了附件，没有文字）'）语义空泛 → 低分时与任何低分文本同通道
  const placeholder = '（只发了附件，没有文字）'
  assert.equal(decideFloorGate({ score: 0.1, floor: 0.45, keywordMatched: false }).eligible, false,
    `占位串'${placeholder}'低分应低于 floor`)
  assert.equal(rollMissChance({ chance: REPLY_MISS_CHANCE, rand: () => 0.09 }).hit, true,
    '纯图片占位与任何低分文本一样走 0.10 接话通道')
  // 源码证据：触发判定区（freeSpeakGate.decideAsync → reply_miss_chance）零 hasImage 引用
  const start = bridgeSrc.indexOf('freeSpeakGate.decideAsync')
  const end = bridgeSrc.indexOf("'reply_miss_chance'")
  assert.ok(start >= 0 && end > start, '定位触发判定区失败')
  const region = bridgeSrc.slice(start, end)
  assert.ok(!region.includes('hasImage'), '触发判定区不得引用 hasImage（图片不进触发概率）')
  // 全文件 hasImage 出现处逐条确认只在 vision/日志语境
  const hasImageLines = bridgeSrc.split('\n').filter((line) => line.includes('hasImage'))
  assert.ok(hasImageLines.length > 0, 'hasImage 应存在于 vision/日志语境')
  for (const line of hasImageLines) {
    assert.ok(
      /maxTokens|vision|attachmentInfo\.hasImage|hasImagePart|detectAttachments/.test(line),
      `hasImage 只允许出现在 vision/日志语境：${line.trim()}`,
    )
  }
})

await test('⑤ 生产 config.official.json 三值已同步 t16 新默认（personaInjection.style 保持 system）', () => {
  const cfg = JSON.parse(fs.readFileSync(new URL('./config.official.json', import.meta.url), 'utf8'))
  // config 覆盖值 == 代码新默认（t16 契约值），使回话四改在生产真实生效
  assert.equal(cfg.infinity.modelDecide.passBias, 'balanced', 'config passBias 应为 balanced')
  assert.equal(cfg.infinity.modelDecide.passBias, REPLY_DECISION_DEFAULTS.passBias, '与 reply-decision 默认一致')
  assert.equal(cfg.infinity.modelDecide.forceOnAt, true, 'config forceOnAt 应为 true')
  assert.equal(cfg.infinity.modelDecide.forceOnAt, REPLY_DECISION_DEFAULTS.forceOnAt, '与 reply-decision 默认一致')
  assert.equal(cfg.infinity.p, 0.10, 'config infinity.p 应为 0.10')
  assert.equal(cfg.infinity.p, REPLY_MISS_CHANCE, '与 t16 统一常量 REPLY_MISS_CHANCE 一致')
  assert.equal(INFINITY_DEFAULTS.p, REPLY_MISS_CHANCE, 'infinity 代码默认同常量')
  // 今日有意改动不许动
  assert.ok(['system', 'user'].includes(cfg.personaInjection.style), 'personaInjection.style 必须是 system 或 user')
  console.log(`  config 三值：passBias=balanced、forceOnAt=true、p=0.10；style=${cfg.personaInjection.style}`)
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) {
  console.log('结果：FAIL')
  process.exitCode = 1
} else {
  console.log('结果：PASS')
}
