#!/usr/bin/env node
// QQ 官方机器人 · 活跃态（active state）离线自测（bridge v0.3.8 / commands v1.15.0）
// 运行：node official\test-infinity-active.mjs
// 原则：
//   - 不依赖真实 8090：向量打分全部用注入的 mock scorer，时钟用假时钟，全程 <1s；
//   - 覆盖：默认配置、非法值回落、按群 activeUntil、双阈值判定（0.45~0.55 接话、<0.45 不接）、
//     窗口过期回 0.55、refreshOnHit 顺延/不顺延、限速与成员冷却仍拦截、
//     infinity off 完全忽略、8090 超时降级不进活跃态、/infinity active 全部边界、status 文案、日志字段。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  INFINITY_DEFAULTS,
  applyInfinityRuntimeConfig,
  createActiveStateStore,
  createFreeSpeakGate,
  formatInfinityActive,
  formatInfinityStatus,
  resolveActiveConfig,
  resolveInfinityConfig,
  validateInfinityActiveThreshold,
  validateInfinityActiveWindow,
} from './infinity.mjs'
import { COMMANDS_VERSION, DENY_REPLY, handleCommand, parseCommand } from './commands.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE_SOURCE = readFileSync(join(HERE, 'bridge.mjs'), 'utf8')

let caseNo = 0
let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  caseNo += 1
  const label = `[${String(caseNo).padStart(2, '0')}] ${name}`
  try {
    await fn()
    passed += 1
    console.log(`PASS ${label}`)
  } catch (error) {
    failed += 1
    failures.push(`${label}: ${error?.message || error}`)
    console.log(`FAIL ${label}\n     ${String(error?.message || error).split('\n')[0]}`)
  }
}

function fakeClock(start = 1_000_000) {
  let now = start
  return {
    now: () => now,
    advance: (ms) => { now += Number(ms) || 0 },
  }
}

function fakeScorer({ ok = true, error = 'mock_down', score = 0.5 } = {}) {
  const calls = { n: 0, texts: [] }
  return {
    calls,
    health: () => ({ state: ok ? 'up' : 'down', anchors: 3 }),
    score: async (text) => {
      calls.n += 1
      calls.texts.push(text)
      if (!ok) {
        return {
          ok: false, degraded: true, error, score: 0, threshold: 0.55,
          topAnchor: '', matched: false, ms: 1, cached: false,
        }
      }
      return {
        ok: true, degraded: false, score, threshold: 0.55,
        topAnchor: '大肥鱼', matched: score >= 0.55, ms: 1, cached: false,
      }
    },
  }
}

/** 一套「假时钟 + 可调活跃配置 + mock scorer + 闸门 + 活跃态存储」的世界。 */
function makeWorld({
  active = {},
  mode = 'vector',
  score = 0.5,
  ok = true,
  config = {},
} = {}) {
  const clock = fakeClock()
  let activeConfig = { ...INFINITY_DEFAULTS.active, ...active }
  const store = createActiveStateStore({
    getConfig: () => activeConfig,
    now: clock.now,
  })
  const scorer = fakeScorer({ ok, score })
  const gate = createFreeSpeakGate({
    config: { ...INFINITY_DEFAULTS, enabled: true, mode, p: 0, ...config },
    getScorer: () => scorer,
    getActiveState: (groupOpenid) => store.snapshot(groupOpenid),
    now: clock.now,
    random: () => 0.99,
  })
  return {
    clock,
    store,
    scorer,
    gate,
    setActive: (next) => { activeConfig = { ...activeConfig, ...next } },
    activeConfig: () => ({ ...activeConfig }),
  }
}

/**
 * 模拟 bridge 的自由发言链路：判定 → 命中才 commit → 只有「真实向量命中且回复成功」才进入活跃态。
 * 返回 decision（bridge 里真正回复成功后才调用 store.enter；这里把「回复成功」当作紧随其后）。
 */
async function decideMaybeReply(world, { groupOpenid = 'G', memberOpenid = 'U1', text = '一条非 @ 消息' } = {}) {
  const decision = await world.gate.decideAsync({ groupOpenid, memberOpenid, text })
  if (!decision.speak) return decision
  world.gate.commit({ groupOpenid, memberOpenid })
  if (decision.fallback !== true && decision.reason === 'vector') world.store.enter(groupOpenid)
  return decision
}

function infinityCtx({ text = '/infinity', channel = 'c2c', isOwner = true, deps = {} } = {}) {
  return {
    text,
    parsed: parseCommand(text),
    openid: 'OWNER_A',
    channel,
    groupOpenid: channel === 'group' ? 'GROUP_A' : '',
    contextKey: channel === 'group' ? 'group:GROUP_A:OWNER_A' : 'OWNER_A',
    runtime: {},
    auth: { isOwner, isAllowed: true, isGroupAdmin: false, claimEnabled: false, canBootstrapOwner: false },
    deps: { redact: (value) => value, logEvent: () => {}, ...deps },
  }
}

function makeActiveDeps({ baseThreshold = 0.55 } = {}) {
  const calls = { active: [], off: 0 }
  const deps = {
    infinityStatus: () => 'infinity=on（mock 状态）',
    infinityBaseThreshold: () => baseThreshold,
    infinitySetActive: (windowSec, threshold) => {
      calls.active.push([windowSec, threshold])
      return {
        ok: true, saved: true, enabled: true,
        windowSec, windowMs: windowSec * 1000, threshold, baseThreshold,
      }
    },
    infinitySetActiveOff: () => {
      calls.off += 1
      return { ok: true, saved: true, enabled: false, baseThreshold }
    },
  }
  return { deps, calls }
}

console.log('== 1. 配置解析与非法值回落 ==')

await test('默认：active.enabled=true / 窗口 180000ms / 阈值 0.45 / refreshOnHit=true，无 warning', () => {
  assert.deepEqual({ ...INFINITY_DEFAULTS.active }, {
    enabled: true,
    windowMs: 180_000,
    threshold: 0.45,
    refreshOnHit: true,
  })
  const { config, warnings } = resolveInfinityConfig({})
  assert.equal(config.active.enabled, true)
  assert.equal(config.active.windowMs, 180_000)
  assert.equal(config.active.threshold, 0.45)
  assert.equal(config.active.refreshOnHit, true)
  assert.equal(warnings.length, 0)
  const base = resolveInfinityConfig({ infinity: { vector: { threshold: 0.55 } } }).config
  assert.equal(base.active.threshold, 0.45)
  assert.ok(base.active.threshold < base.vector.threshold)
})

await test('配置生效：enabled=false / windowMs=60000 / threshold=0.42 / refreshOnHit=false 原样保留', () => {
  const { config, warnings } = resolveInfinityConfig({
    infinity: {
      active: { enabled: false, windowMs: 60_000, threshold: 0.42, refreshOnHit: false },
    },
  })
  assert.equal(config.active.enabled, false)
  assert.equal(config.active.windowMs, 60_000)
  assert.equal(config.active.threshold, 0.42)
  assert.equal(config.active.refreshOnHit, false)
  assert.equal(warnings.length, 0)
})

await test('非法值回落 + warning：窗口 9999/3600001、阈值 0.19/0.91、refreshOnHit 非布尔', () => {
  for (const windowMs of [9_999, 3_600_001, 'x']) {
    const { config, warnings } = resolveInfinityConfig({ infinity: { active: { windowMs } } })
    assert.equal(config.active.windowMs, 180_000, `windowMs=${windowMs} 应回落默认`)
    assert.ok(warnings.some((item) => item.includes('infinity.active.windowMs')), warnings.join('；'))
  }
  for (const threshold of [0.19, 0.91, 'x']) {
    const { config, warnings } = resolveInfinityConfig({ infinity: { active: { threshold } } })
    assert.equal(config.active.threshold, 0.45, `threshold=${threshold} 应回落默认`)
    assert.ok(warnings.some((item) => item.includes('infinity.active.threshold')), warnings.join('；'))
  }
  const { config, warnings } = resolveInfinityConfig({ infinity: { active: { refreshOnHit: 'yes' } } })
  assert.equal(config.active.refreshOnHit, true)
  assert.ok(warnings.some((item) => item.includes('infinity.active.refreshOnHit')))
})

await test('活跃阈值 ≥ 基础阈值 → 回落并 warning（基础 0.55 时 0.5/0.55/0.6 都不允许）', () => {
  for (const threshold of [0.55, 0.6, 0.8]) {
    const { config, warnings } = resolveInfinityConfig({
      infinity: { vector: { threshold: 0.55 }, active: { threshold } },
    })
    assert.ok(config.active.threshold < 0.55, `threshold=${threshold} 应被压低`)
    assert.equal(config.active.threshold, 0.45)
    assert.ok(warnings.some((item) => item.includes('必须小于基础阈值')))
  }
  // 基础阈值本身被调低到 0.4：默认 0.45 不再合法，应压到 0.39。
  const low = resolveInfinityConfig({ infinity: { vector: { threshold: 0.4 } } }).config
  assert.ok(low.active.threshold < 0.4, `active=${low.active.threshold}`)
  assert.equal(low.active.threshold, 0.39)
})

await test('applyInfinityRuntimeConfig：runtime.active 覆盖 config；非法项忽略', () => {
  const base = resolveInfinityConfig({ infinity: { active: { windowMs: 180_000, threshold: 0.45 } } }).config
  const merged = applyInfinityRuntimeConfig(base, {
    active: { enabled: false, windowMs: 90_000, threshold: 0.4, refreshOnHit: false },
  })
  assert.equal(merged.active.enabled, false)
  assert.equal(merged.active.windowMs, 90_000)
  assert.equal(merged.active.threshold, 0.4)
  assert.equal(merged.active.refreshOnHit, false)
  assert.equal(merged.vector.threshold, 0.55, '基础阈值不受 active 调参影响')

  const kept = applyInfinityRuntimeConfig(base, {
    active: { enabled: 'x', windowMs: 9_999, threshold: 0.8, refreshOnHit: 'x' },
  })
  assert.equal(kept.active.enabled, true)
  assert.equal(kept.active.windowMs, 180_000)
  assert.equal(kept.active.threshold, 0.45)
  assert.equal(kept.active.refreshOnHit, true)

  // runtime 活跃阈值必须低于基础阈值；基础阈值被调低后安全兜底。
  const tightened = applyInfinityRuntimeConfig(base, { threshold: 0.43, active: { threshold: 0.44 } })
  assert.ok(tightened.active.threshold < tightened.vector.threshold)
  assert.equal(tightened.active.threshold, 0.42)
})

console.log('== 2. 活跃态状态机 + 双阈值判定 ==')

await test('命中回复 → 进入活跃：activeUntil=now+180000，remainingMs 正确（按群隔离）', async () => {
  const world = makeWorld({ score: 0.8 })
  const before = world.store.snapshot('G1')
  assert.equal(before.active, false)
  assert.equal(before.threshold, 0.45)

  const decision = await decideMaybeReply(world, { groupOpenid: 'G1', text: '高相似' })
  assert.equal(decision.speak, true)
  assert.equal(decision.reason, 'vector')
  assert.equal(decision.fallback, false)

  const after = world.store.snapshot('G1')
  assert.equal(after.active, true)
  assert.equal(after.remainingMs, 180_000)
  assert.equal(world.store.entries()[0][0], 'G1')
  assert.equal(world.store.entries()[0][1], 1_000_000 + 180_000)
  // 别的群不受影响
  assert.equal(world.store.snapshot('G2').active, false)
})

await test('活跃期内 0.45~0.55 的消息也会接话（基础阈值下本该不接）', async () => {
  const world = makeWorld({ score: 0.5 })
  const cold = await world.gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '中等相似' })
  assert.equal(cold.speak, false, '未进入活跃态时 0.5 < 0.55 不接')
  assert.equal(cold.reason, 'vector_below_threshold')
  assert.equal(cold.active, false)

  // 进入活跃态（模拟上一条 0.8 命中并回复成功）
  world.store.enter('G')
  const warm = await world.gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U2', text: '中等相似' })
  assert.equal(warm.speak, true, '活跃态阈值 0.45，0.5 应接话')
  assert.equal(warm.reason, 'vector')
  assert.equal(warm.active, true)
  assert.equal(warm.threshold, 0.45)
  assert.equal(warm.baseThreshold, 0.55)
  assert.ok(warm.activeRemainingMs > 179_000)
})

await test('活跃期内 <0.45 仍不接（0.44 不接，0.45 边界接）', async () => {
  const low = makeWorld({ score: 0.44 })
  low.store.enter('G')
  const miss = await low.gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '低相似' })
  assert.equal(miss.speak, false)
  assert.equal(miss.active, true)
  assert.equal(miss.threshold, 0.45)

  const edge = makeWorld({ score: 0.45 })
  edge.store.enter('G')
  const hit = await edge.gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '边界' })
  assert.equal(hit.speak, true, 'score === threshold 也算命中')
})

await test('窗口过期（+180001ms）→ 回到基础阈值 0.55，0.5 重新不接', async () => {
  const world = makeWorld({ score: 0.5 })
  world.store.enter('G')
  world.clock.advance(180_001)
  const state = world.store.snapshot('G')
  assert.equal(state.active, false)
  assert.equal(state.remainingMs, 0)
  const decision = await world.gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '中等相似' })
  assert.equal(decision.speak, false)
  assert.equal(decision.threshold, 0.55)
  assert.equal(decision.active, false)
})

await test('refreshOnHit=true：活跃期内再命中 → 窗口顺延（从当前时刻重新算 180s）', async () => {
  const world = makeWorld({ score: 0.8, active: { refreshOnHit: true } })
  world.store.enter('G')
  const firstUntil = world.store.entries()[0][1]
  assert.equal(firstUntil, 1_000_000 + 180_000)
  world.clock.advance(100_000)
  const refreshed = world.store.enter('G')
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.entered, false)
  assert.equal(refreshed.remainingMs, 180_000)
  assert.equal(world.store.entries()[0][1], 1_100_000 + 180_000)
  assert.equal(world.store.snapshot('G').remainingMs, 180_000)
})

await test('refreshOnHit=false：活跃期内再命中 → 不顺延（保留原结束时间）', async () => {
  const world = makeWorld({ score: 0.8, active: { refreshOnHit: false } })
  world.store.enter('G')
  const firstUntil = world.store.entries()[0][1]
  world.clock.advance(100_000)
  const kept = world.store.enter('G')
  assert.equal(kept.refreshed, false)
  assert.equal(kept.active, true)
  assert.equal(kept.activeUntil, firstUntil)
  assert.equal(kept.remainingMs, 80_000)
  assert.equal(world.store.entries()[0][1], firstUntil)
})

await test('限速仍拦截：活跃态不能绕过每群每分钟次数（perGroupPerMinute=1 时第二条 group_rate_limit）', async () => {
  const world = makeWorld({ score: 0.8, config: { perGroupPerMinute: 1, memberCooldownMs: 0 } })
  world.store.enter('G')
  const first = await decideMaybeReply(world, { groupOpenid: 'G', memberOpenid: 'U1', text: '高1' })
  assert.equal(first.speak, true)
  const second = await world.gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U2', text: '高2' })
  assert.equal(second.speak, false)
  assert.equal(second.reason, 'group_rate_limit', '活跃态不得绕限速')
  assert.equal(world.scorer.calls.n, 1, '被限速拦截时不该再打向量服务')
})

await test('成员冷却仍拦截：活跃态内同成员 60s 内再次消息 → member_cooldown', async () => {
  const world = makeWorld({ score: 0.8, config: { perGroupPerMinute: 10, memberCooldownMs: 60_000 } })
  world.store.enter('G')
  const first = await decideMaybeReply(world, { groupOpenid: 'G', memberOpenid: 'U1', text: '高1' })
  assert.equal(first.speak, true)
  const again = await world.gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '高2' })
  assert.equal(again.speak, false)
  assert.equal(again.reason, 'member_cooldown')
  world.clock.advance(60_001)
  const recover = await world.gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '高3' })
  assert.equal(recover.speak, true)
})

await test('infinity off + 非 @ → 完全忽略（不判定、不调向量、不进入活跃态）', async () => {
  const world = makeWorld({ score: 0.9 })
  const offGate = createFreeSpeakGate({
    config: { ...INFINITY_DEFAULTS, enabled: false, mode: 'vector', perGroupPerMinute: 2 },
    getScorer: () => world.scorer,
    getActiveState: (groupOpenid) => world.store.snapshot(groupOpenid),
    now: world.clock.now,
  })
  const decision = await offGate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '本鱼在吗' })
  assert.equal(decision.speak, false)
  assert.equal(decision.reason, 'disabled')
  assert.equal(world.scorer.calls.n, 0, '关闭时不得调用向量服务')
  assert.equal(world.store.snapshot('G').active, false)
})

await test('8090 超时 → keyword 降级，且降级消息不进入活跃态', async () => {
  const world = makeWorld({ ok: false, score: 0 })
  const decision = await decideMaybeReply(world, { groupOpenid: 'G', text: '本鱼在吗' })
  assert.equal(decision.speak, true)
  assert.equal(decision.reason, 'keyword')
  assert.equal(decision.fallback, true)
  assert.equal(world.store.snapshot('G').active, false, '降级没有真实向量分，不能进入活跃态')

  const missWorld = makeWorld({ ok: false, score: 0 })
  const miss = await decideMaybeReply(missWorld, { groupOpenid: 'G', text: '今天天气不错' })
  assert.equal(miss.speak, false)
  assert.equal(miss.reason, 'not_selected')
  assert.equal(missWorld.store.snapshot('G').active, false)
})

await test('活跃态关闭（runtime active.enabled=false）→ 用基础阈值，enter 返回 disabled', async () => {
  const world = makeWorld({ score: 0.5 })
  world.setActive({ enabled: false })
  const entered = world.store.enter('G')
  assert.equal(entered.active, false)
  assert.equal(entered.reason, 'disabled')
  assert.equal(world.store.snapshot('G').active, false)
  const decision = await world.gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '中等相似' })
  assert.equal(decision.speak, false)
  assert.equal(decision.threshold, 0.55)
})

console.log('== 3. /infinity active 指令边界（owner） ==')

await test('/infinity active 180 0.45：正常写入回执（窗口/阈值/基础阈值/生效提示）', async () => {
  assert.equal(COMMANDS_VERSION, '1.15.0')
  const harness = makeActiveDeps({ baseThreshold: 0.55 })
  const result = await handleCommand(infinityCtx({ text: '/infinity active 180 0.45', deps: harness.deps }))
  assert.deepEqual(harness.calls.active, [[180, 0.45]])
  assert.ok(result.reply.includes('活跃态=on'), result.reply)
  assert.ok(result.reply.includes('窗口=180s'), result.reply)
  assert.ok(result.reply.includes('活跃阈值=0.45'), result.reply)
  assert.ok(result.reply.includes('下一条消息生效'), result.reply)
})

await test('/infinity active 窗口边界：9 拒 / 10 收 / 3600 收 / 3601 拒（拒绝时不调用 setter）', async () => {
  for (const [windowSec, ok] of [[9, false], [10, true], [3600, true], [3601, false]]) {
    const harness = makeActiveDeps()
    const result = await handleCommand(infinityCtx({ text: `/infinity active ${windowSec} 0.45`, deps: harness.deps }))
    assert.equal(validateInfinityActiveWindow(windowSec).ok, ok, `validate ${windowSec}`)
    if (ok) {
      assert.deepEqual(harness.calls.active, [[windowSec, 0.45]], `${windowSec} 应写入`)
      assert.ok(result.reply.includes(`窗口=${windowSec}s`), result.reply)
    } else {
      assert.deepEqual(harness.calls.active, [], `${windowSec} 不应写入`)
      assert.ok(result.reply.includes('活跃态未改'), result.reply)
      assert.ok(result.reply.includes('10~3600'), result.reply)
    }
  }
  assert.equal(validateInfinityActiveWindow('').ok, false)
  assert.equal(validateInfinityActiveWindow('1.5').ok, false)
})

await test('/infinity active 阈值边界：0.19 拒 / 0.2 收 / 0.9 拒（≥基础）/ 0.91 拒；0.55 等于基础 → 拒', async () => {
  const cases = [
    ['0.19', false, '0.19'],
    ['0.2', true, '0.2'],
    ['0.9', false, '0.9'],
    ['0.91', false, '0.91'],
    ['0.55', false, '0.55'],
    ['0.6', false, '0.6'],
    ['abc', false, 'abc'],
  ]
  for (const [value, ok] of cases) {
    const harness = makeActiveDeps({ baseThreshold: 0.55 })
    const result = await handleCommand(infinityCtx({ text: `/infinity active 180 ${value}`, deps: harness.deps }))
    assert.equal(validateInfinityActiveThreshold(value, 0.55).ok, ok, `validate ${value}`)
    if (ok) {
      assert.deepEqual(harness.calls.active, [[180, Number(value)]], `${value} 应写入`)
    } else {
      assert.deepEqual(harness.calls.active, [], `${value} 不应写入`)
      assert.ok(result.reply.includes('活跃态未改'), result.reply)
      if (value === '0.55' || value === '0.6') {
        assert.ok(result.reply.includes('必须小于基础阈值'), result.reply)
      }
    }
  }
  assert.equal(validateInfinityActiveThreshold('0.9', 0.95).ok, true, '基础阈值更高时 0.9 合法')
})

await test('/infinity active off：调用关闭接口，回执「活跃态=off」', async () => {
  const harness = makeActiveDeps()
  const result = await handleCommand(infinityCtx({ text: '/infinity active off', deps: harness.deps }))
  assert.equal(harness.calls.off, 1)
  assert.deepEqual(harness.calls.active, [])
  assert.ok(result.reply.includes('活跃态=off'), result.reply)
  assert.ok(result.reply.includes('基础阈值 0.55'), result.reply)
})

await test('/infinity active 非 owner → 拒绝且不调用 setter；缺参数回用法', async () => {
  const denied = makeActiveDeps()
  const result = await handleCommand(infinityCtx({
    text: '/infinity active 180 0.45', isOwner: false, deps: denied.deps,
  }))
  assert.equal(result.reply, DENY_REPLY)
  assert.deepEqual(denied.calls.active, [])

  const usage = makeActiveDeps()
  const empty = await handleCommand(infinityCtx({ text: '/infinity active', deps: usage.deps }))
  assert.ok(empty.reply.includes('用法：/infinity active'), empty.reply)
  assert.deepEqual(usage.calls.active, [])
})

console.log('== 4. status 文案 + 日志字段 ==')

await test('/infinity status：含活跃态=on(剩余Xs)｜基础阈值=0.55 活跃阈值=0.45；off 时如实写 off', () => {
  const config = resolveInfinityConfig({ infinity: { mode: 'vector' } }).config
  const on = formatInfinityStatus({
    enabled: true,
    route: 'cloud',
    config,
    turns: Infinity,
    vectorHealth: { state: 'up' },
    activeState: { enabled: true, active: true, threshold: 0.45, remainingMs: 120_000, windowMs: 180_000 },
  })
  assert.ok(on.includes('活跃态=on(剩余120s)'), on)
  assert.ok(on.includes('基础阈值=0.55'), on)
  assert.ok(on.includes('活跃阈值=0.45'), on)
  const idle = formatInfinityStatus({ enabled: true, route: 'cloud', config, turns: Infinity })
  assert.ok(idle.includes('活跃态=on'), idle)
  const off = formatInfinityStatus({
    enabled: true,
    route: 'cloud',
    config: resolveInfinityConfig({ infinity: { active: { enabled: false } } }).config,
    turns: Infinity,
  })
  assert.ok(off.includes('活跃态=off'), off)
  assert.equal(
    formatInfinityActive({ enabled: true, windowMs: 180_000, threshold: 0.45 }, { active: true, remainingMs: 90_000 }, 0.55),
    '活跃态=on(剩余90s)｜基础阈值=0.55 活跃阈值=0.45｜窗口=180s',
  )
})

await test('bridge 接线：infinity_active_enter / infinity_active_decision 存在且不含消息原文', () => {
  for (const event of ['infinity_active_enter', 'infinity_active_decision']) {
    const index = BRIDGE_SOURCE.indexOf(`'${event}'`)
    assert.ok(index > 0, `${event} 未接线`)
    const block = BRIDGE_SOURCE.slice(index, index + 520)
    assert.ok(block.includes('groupOpenid'), `${event} 应记 groupOpenid`)
    assert.ok(!block.includes('text:'), `${event} 不得记消息原文`)
  }
  const enterBlock = BRIDGE_SOURCE.slice(
    BRIDGE_SOURCE.indexOf("'infinity_active_enter'"),
    BRIDGE_SOURCE.indexOf("'infinity_active_enter'") + 400,
  )
  for (const field of ['windowMs', 'threshold', 'score']) {
    assert.ok(enterBlock.includes(field), `infinity_active_enter 应含 ${field}`)
  }
  const decisionBlock = BRIDGE_SOURCE.slice(
    BRIDGE_SOURCE.indexOf("'infinity_active_decision'"),
    BRIDGE_SOURCE.indexOf("'infinity_active_decision'") + 400,
  )
  for (const field of ['active', 'threshold', 'score', 'matched', 'remainingMs']) {
    assert.ok(decisionBlock.includes(field), `infinity_active_decision 应含 ${field}`)
  }
})

await test('applyInfinityRuntimeConfig：runtime active 为 null 字段时完全跟随 config（读盘缺省不误伤）', () => {
  const base = resolveInfinityConfig({ infinity: { active: { windowMs: 120_000, threshold: 0.4 } } }).config
  const merged = applyInfinityRuntimeConfig(base, {
    active: { enabled: null, windowMs: null, threshold: null, refreshOnHit: null },
  })
  assert.equal(merged.active.enabled, true)
  assert.equal(merged.active.windowMs, 120_000)
  assert.equal(merged.active.threshold, 0.4)
  assert.equal(merged.active.refreshOnHit, true)
  // resolveActiveConfig 单独调用也支持（配置/状态机共用同一套归一化）
  const resolved = resolveActiveConfig({ windowMs: 30_000, threshold: 0.35 }, 0.55)
  assert.equal(resolved.config.windowMs, 30_000)
  assert.equal(resolved.config.threshold, 0.35)
  assert.equal(resolved.warnings.length, 0)
})

console.log('')
if (failed > 0) {
  console.log(`FAILED：${failed} 条`)
  for (const item of failures) console.log(`  - ${item}`)
  process.exitCode = 1
} else {
  console.log(`ALL PASS：${passed} 条（零真实 8090 依赖）`)
}
