#!/usr/bin/env node
// test-stickermarker.mjs — 兼容层：t61 语义已并入 t63（空标签/超长改为拒绝），此处只留一致性检查
import assert from 'node:assert/strict'
const { parseStickerMarker, shouldSendSticker, STICKER_MARKER_RE } = await import('./stickerMarker.mjs')

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + name) } catch (e) { failed += 1; console.log('FAIL ' + name); console.log('  ' + (e?.message ?? e)) }
}

await test('K1 与 t63 语义一致：matched/tag/rest 三字段齐全', () => {
  const r = parseStickerMarker('好累\n[STICKER]累了')
  for (const k of ['matched', 'tag', 'rest', 'keyword', 'hasMarker']) assert.ok(k in r, `缺字段 ${k}`)
  assert.equal(r.matched, r.hasMarker)
  assert.equal(r.tag, r.keyword)
  assert.equal(r.rest, '好累')
  console.log('  matched/hasMarker、tag/keyword 对齐')
})

await test('K2 空标签不再视为随机（t63 起拒绝）', () => {
  const r = parseStickerMarker('[STICKER]')
  assert.equal(r.matched, false)
  assert.equal(shouldSendSticker(r), false)
  console.log('  空标签 → 拒绝（与 t61 相反，属预期变更）')
})

await test('K3 正则仍为整行锚定', () => {
  assert.equal(STICKER_MARKER_RE.test('  [STICKER]笑死'), true)
  assert.equal(STICKER_MARKER_RE.test('我提到[STICKER]在句中'), false)
  console.log('  行首锚定，行内提及不匹配')
})

console.log('')
console.log('合计 ' + (passed + failed) + ' 条：通过 ' + passed + '，失败 ' + failed)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
