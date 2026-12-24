#!/usr/bin/env node
// test-typing.mjs — t52 打字间隔纯函数测试（离线）。
import assert from 'node:assert/strict'

const { TYPING_DEFAULTS, resolveTypingConfig, typingDelayForPart, typingDelaysForParts } = await import('./typing.mjs')

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (e) { failed += 1; console.log(`FAIL ${name}`); console.log(`  ${e?.message ?? e}`) }
}

await test('T1 线性与夹紧：短文本取 min，长文本取 max，中间按字数×220（速度 1/4）', () => {
  const cfg = { ...TYPING_DEFAULTS, jitter: 0 }
  assert.equal(typingDelayForPart('', cfg), 0, '空文本零延迟')
  assert.equal(typingDelayForPart('短', cfg), 1200, '1 字 → min 1200')
  assert.equal(typingDelayForPart('一'.repeat(10), cfg), 2200, '10 字 → 2200')
  assert.equal(typingDelayForPart('一'.repeat(100), cfg), 10000, '100 字 → max 10000')
  assert.equal(typingDelayForPart('一'.repeat(46), cfg), 10000, '46×220=10120 → 夹到 10000')
  console.log('  线性：1→1200、10→2200、46/100→10000（min/max 夹紧）')
})

await test('T2 jitter 边界：rng=0 → ×(1-j)，rng=1 → ×(1+j)', () => {
  const cfg = { ...TYPING_DEFAULTS, jitter: 0.2, minMs: 0, maxMs: 10000 }
  const low = typingDelayForPart('一'.repeat(10), cfg, () => 0)
  const high = typingDelayForPart('一'.repeat(10), cfg, () => 0.999999)
  assert.equal(low, 1760, `rng=0 → 2200×0.8=1760，实际 ${low}`)
  assert.equal(high, 2640, `rng≈1 → 2200×1.2=2640，实际 ${high}`)
  console.log(`  jitter：下界 ${low}、上界 ${high}（基准 2200 ±20%）`)
})

await test('T3 enabled=false 零等待；配置解析默认值与夹紧', () => {
  assert.equal(typingDelayForPart('一'.repeat(50), { ...TYPING_DEFAULTS, enabled: false }), 0)
  const cfg = resolveTypingConfig({})
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.msPerChar, 220)
  assert.equal(cfg.minMs, 1200)
  assert.equal(cfg.maxMs, 10000)
  assert.equal(cfg.jitter, 0.2)
  const clamped = resolveTypingConfig({ chatstyle: { typingDelay: { msPerChar: 9999, jitter: 9, minMs: -5 } } })
  assert.equal(clamped.msPerChar, 500, 'msPerChar 上限 500')
  assert.equal(clamped.jitter, 0.9, 'jitter 上限 0.9')
  assert.equal(clamped.minMs, 0, 'minMs 下限 0')
  const off = resolveTypingConfig({ replySplit: { typingDelay: { enabled: false } } })
  assert.equal(off.enabled, false, 'replySplit 下也能配')
  console.log('  开关：enabled=false→0；默认 220/1200/10000/0.2；越界夹紧；两处配置位置均可')
})

await test('T4 分句多条各自计算；异常输入不抛', () => {
  const cfg = { ...TYPING_DEFAULTS, jitter: 0 }
  assert.deepEqual(typingDelaysForParts(['一二三', '一二三四五六七八九十'], cfg), [1200, 2200])
  assert.deepEqual(typingDelaysForParts([], cfg), [])
  assert.equal(typingDelayForPart(null, cfg), 0)
  assert.equal(typingDelayForPart(undefined, { ...TYPING_DEFAULTS, enabled: false }), 0)
  assert.equal(Number.isFinite(typingDelayForPart('x', { ...TYPING_DEFAULTS, maxMs: 0 })), true, 'maxMs=0 不产生 Infinity/NaN')
  console.log('  分句：3 字→1200、10 字→2200；空数组/None 不抛')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
