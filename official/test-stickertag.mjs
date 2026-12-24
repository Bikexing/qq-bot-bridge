#!/usr/bin/env node
// test-stickertag.mjs — t60 多词条 tag 机械检索（纯逻辑，离线）。
import assert from 'node:assert/strict'

const {
  parseTagList, serializeTagList, tagExactScore, tagScanScore,
  rankByTagExact, rankByTagScan, buildTagIndex,
} = await import('./stickertag.mjs')

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (e) { failed += 1; console.log(`FAIL ${name}`); console.log(`  ${e?.message ?? e}`) }
}

await test('G1 多词条存取 + 旧纯文本兼容', () => {
  assert.deepEqual(parseTagList('["猫","踩奶","可爱"]'), ['猫', '踩奶', '可爱'])
  assert.deepEqual(parseTagList('猫 踩奶 可爱'), ['猫', '踩奶', '可爱'], '空格分隔纯文本')
  assert.deepEqual(parseTagList('猫、可爱'), ['猫', '可爱'], '顿号')
  assert.deepEqual(parseTagList('单'), ['单'], '旧单词条')
  assert.deepEqual(parseTagList(''), [])
  assert.deepEqual(parseTagList(null), [])
  assert.equal(serializeTagList(['猫', '猫', '可爱']), '["猫","可爱"]', '去重序列化')
  assert.equal(serializeTagList([]), null)
  console.log('  存取：JSON 数组 / 空格 / 顿号 / 单词条均可；序列化去重')
})

await test('G2 精确命中：查询包含词条即命中，命中长度越大越靠前', () => {
  assert.ok(tagExactScore('猫', '["猫","踩奶"]') > 0)
  assert.ok(tagExactScore('我想看猫', '["猫"]') > 0, '中文「查询包含词条」')
  assert.equal(tagExactScore('狗', '["猫"]'), 0)
  const rows = [
    { id: 1, tag: '["猫"]', times_used: 5, last_used_at: 100 },
    { id: 2, tag: '["猫","踩奶"]', times_used: 0, last_used_at: 50 },
    { id: 3, tag: '["狗"]', times_used: 0, last_used_at: 10 },
  ]
  const ranked = rankByTagExact(rows, ['踩奶'], () => 0.5)
  assert.deepEqual(ranked.map((r) => r.id), [2], '只有 2 号含「踩奶」（精确 = 词条相等或查询包含词条）')
  assert.equal(ranked[0]._tagScore, 2, '命中词条长度 2')
  const rankedCat = rankByTagExact(rows, ['猫'], () => 0.5)
  assert.deepEqual(rankedCat.map((r) => r.id), [2, 1], '1/2 都含「猫」词条；2 号 times_used=0 排前')
  console.log('  精确：查询包含词条即命中；非命中不计入；同分按 times_used/last_used 次排')
})

await test('G3 精确优先于扫描；扫描能选出重合度最高', () => {
  const rows = [
    { id: 1, tag: '["猫"]', times_used: 9, last_used_at: 900 },
    { id: 2, tag: '["猫咪日常"]', times_used: 0, last_used_at: 0 },
  ]
  const exact = rankByTagExact(rows, ['猫'], () => 0.5)
  assert.equal(exact[0].id, 1, '精确命中（词条=猫）应压过「猫咪日常」')
  const scan = rankByTagScan([{ id: 1, tag: '["猫"]' }, { id: 2, tag: '["猫咪日常"]' }], '猫咪')
  assert.equal(scan[0].id, 2, '「猫咪」与「猫咪日常」重合度更高')
  assert.ok(tagScanScore('可爱猫', '["猫"]') > 0, '扫描对子串也给分')
  console.log('  优先：精确 1 号胜；扫描「猫咪」→ 2 号（重合度更高）')
})

await test('G4 无命中回空（交给洗牌袋兜底）', () => {
  assert.deepEqual(rankByTagExact([{ id: 1, tag: '["猫"]' }], ['完全无关'], () => 0.5), [])
  assert.deepEqual(rankByTagScan([{ id: 1, tag: '["猫"]' }], 'zzz'), [])
  console.log('  空转：精确/扫描均返回 []，由 stickerpick 洗牌袋兜底')
})

await test('G5 倒排索引 + 排序确定性', () => {
  const idx = buildTagIndex([{ id: 1, tag: '["猫","可爱"]' }, { id: 2, tag: '["猫"]' }])
  assert.deepEqual(idx.get('猫'), [1, 2])
  assert.deepEqual(idx.get('可爱'), [1])
  const rows = [
    { id: 1, tag: '["猫"]', times_used: 3, last_used_at: 10 },
    { id: 2, tag: '["猫"]', times_used: 1, last_used_at: 99 },
    { id: 3, tag: '["猫"]', times_used: 3, last_used_at: 5 },
  ]
  assert.deepEqual(rankByTagExact(rows, ['猫'], () => 0.1).map((r) => r.id), [2, 3, 1], 'times_used 升序 → last_used_at 升序')
  console.log('  索引：猫→[1,2]、可爱→[1]；排序 [2,3,1] 与预期一致')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
