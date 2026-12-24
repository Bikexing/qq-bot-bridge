#!/usr/bin/env node
// test-stickerpick.mjs — t59 反强化取样 + 洗牌袋（纯逻辑，离线）。
import assert from 'node:assert/strict'

const {
  STICKER_DIVERSITY_DEFAULTS, resolveStickerDiversity, shuffleIds,
  excludeRecent, pushRecent, nextShuffledSticker,
} = await import('./stickerpick.mjs')

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (e) { failed += 1; console.log(`FAIL ${name}`); console.log(`  ${e?.message ?? e}`) }
}

/** 确定性伪随机（可复现）。 */
function seeded(seed = 1) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

await test('S1 连续 10 次取样：同一张不超过 2 次（5 候选）', () => {
  const ids = [1, 2, 3, 4, 5]
  const rand = seeded(42)
  const cfg = { ...STICKER_DIVERSITY_DEFAULTS }
  let bag = []
  let recent = []
  const counts = new Map()
  for (let i = 0; i < 10; i += 1) {
    const r = nextShuffledSticker({ ids, bag, recentIds: recent, cfg, rand })
    bag = r.bag
    recent = pushRecent(recent, r.id, cfg.recentExclude)
    counts.set(r.id, (counts.get(r.id) || 0) + 1)
  }
  const max = Math.max(...counts.values())
  assert.ok(max <= 2, `同一张最多 2 次，实际分布 ${[...counts.entries()].map(([k, v]) => `${k}:${v}`).join(',')}`)
  assert.equal(counts.size, 5, '10 次应覆盖全部 5 张（袋式轮换）')
  console.log(`  10 次分布：${[...counts.entries()].map(([k, v]) => `${k}×${v}`).join(' ')}（覆盖 5 张，最多 2 次）`)
})

await test('S2 最近 5 个 id 被排除；候选不足时放开', () => {
  const ids = [1, 2, 3, 4, 5, 6]
  const rand = () => 0.5
  const recent = [1, 2, 3, 4, 5]
  const r = nextShuffledSticker({ ids, bag: [], recentIds: recent, cfg: { recentExclude: 5, bag: true }, rand })
  assert.equal(r.id, 6, `唯一不在 recent 的应被选中，实际 ${r.id}`)
  assert.ok(r.blocked >= 1)
  // 候选全部被排除 → 放开
  const all = nextShuffledSticker({ ids: [1, 2], bag: [], recentIds: [1, 2], cfg: { recentExclude: 5, bag: true }, rand })
  assert.ok([1, 2].includes(all.id), '全被排除时应放开取一张')
  assert.equal(excludeRecent([1, 2], [1, 2], 5).candidates.length, 2, 'excludeRecent 空集放开')
  console.log('  排除：recent 5 个全排除 → 取 6；全被排除则放开')
})

await test('S3 袋取完一轮才重复', () => {
  const ids = [11, 12, 13]
  const rand = seeded(7)
  const cfg = { recentExclude: 0, bag: true }
  let bag = []
  const seen = []
  for (let i = 0; i < 3; i += 1) {
    const r = nextShuffledSticker({ ids, bag, recentIds: [], cfg, rand })
    bag = r.bag
    seen.push(r.id)
  }
  assert.equal(new Set(seen).size, 3, `一轮内不重复，实际 ${seen.join(',')}`)
  assert.equal(bag.length, 0, '一轮取完袋应空')
  const next = nextShuffledSticker({ ids, bag, recentIds: [], cfg, rand })
  assert.equal(next.via, 'bag')
  assert.equal(next.bag.length, 2, '用尽后重新洗牌（剩 2）')
  console.log(`  袋式：一轮 ${seen.join('→')} 全不同；用尽后重洗`)
})

await test('S4 配置关闭：退回随机（bag=false）与默认值解析', () => {
  const r = nextShuffledSticker({ ids: [1, 2, 3], bag: [], recentIds: [1, 2, 3], cfg: { recentExclude: 5, bag: false }, rand: () => 0.99 })
  assert.equal(r.via, 'random')
  assert.ok([1, 2, 3].includes(r.id))
  const d = resolveStickerDiversity({})
  assert.deepEqual(d, { recentExclude: 5, bag: true })
  const off = resolveStickerDiversity({ sticker: { diversity: { recentExclude: 99, bag: false } } })
  assert.equal(off.recentExclude, 20, 'recentExclude 上限 20')
  assert.equal(off.bag, false)
  console.log('  关闭：via=random 不排除；默认 {5,true}；越界夹到 20')
})

await test('S5 边界：空 ids / 单张 / 洗牌不改入参', () => {
  assert.equal(nextShuffledSticker({ ids: [], bag: [], recentIds: [], cfg: STICKER_DIVERSITY_DEFAULTS }).id, null)
  assert.equal(nextShuffledSticker({ ids: [7], bag: [], recentIds: [7], cfg: STICKER_DIVERSITY_DEFAULTS, rand: seeded(3) }).id, 7, '单张即使被排除也应放开')
  const src = [1, 2, 3]
  const out = shuffleIds(src, seeded(9))
  assert.deepEqual(src, [1, 2, 3], 'shuffle 不改入参')
  assert.deepEqual([...out].sort(), [1, 2, 3], '洗牌是同集合')
  console.log('  边界：空→null；单张放开；shuffle 不改入参')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
