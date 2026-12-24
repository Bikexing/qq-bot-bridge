#!/usr/bin/env node
// test-sticker-marker.mjs — t63：parseStickerMarker 语义（命中/未命中/误标拒绝）+ 接线断言
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const { parseStickerMarker } = await import('./stickerMarker.mjs')
const HERE = path.dirname(fileURLToPath(import.meta.url))

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + name) } catch (e) { failed += 1; console.log('FAIL ' + name); console.log('  ' + (e?.message ?? e)) }
}

await test('SM1 命中：剥离该行，rest 为正文，tag 正确', () => {
  const r = parseStickerMarker('笑死我了\n[STICKER]笑死')
  assert.equal(r.matched, true)
  assert.equal(r.tag, '笑死')
  assert.equal(r.rest, '笑死我了')
  console.log('  tag=笑死，rest=笑死我了')
})

await test('SM2 未命中：普通文本原样返回', () => {
  const raw = '就是一句普通回复'
  const r = parseStickerMarker(raw)
  assert.equal(r.matched, false)
  assert.equal(r.tag, '')
  assert.equal(r.rest, raw)
  console.log('  无标记 → matched=false，rest 原文')
})

await test('SM3 误标拒绝：URL / 尖括号 / 空标签 / 超 12 字', () => {
  for (const bad of ['[STICKER]https://x.com/a', '[STICKER]<img>', '[STICKER]', '[STICKER]   ', '[STICKER]一二三四五六七八九十一二三']) {
    const r = parseStickerMarker(bad)
    assert.equal(r.matched, false, `应拒绝：${bad}`)
  }
  console.log('  URL/尖括号/空/超长 → 全部拒绝')
})

await test('SM4 只有标记没有正文：rest 为空（调用方只发图）', () => {
  const r = parseStickerMarker('[STICKER]无语')
  assert.equal(r.matched, true)
  assert.equal(r.tag, '无语')
  assert.equal(r.rest, '')
  console.log('  rest 为空 → 只发表情包')
})

await test('SM5 接线断言：bridge 先剥离再发送，且文字发出后补发一张', () => {
  const src = fs.readFileSync(path.join(HERE, 'bridge.mjs'), 'utf8')
  assert.ok(src.includes("import { parseStickerMarker } from './stickerMarker.mjs'"), '必须导入 parseStickerMarker')
  const marks = (src.match(/const stickerMark = parseStickerMarker\(reply\)/gu) || []).length
  assert.equal(marks, 2, '私聊与群各一处解析')
  const outIdx = src.indexOf('const outbound = bodyText ?')
  const parseIdx = src.indexOf('const stickerMark = parseStickerMarker(reply)')
  assert.ok(parseIdx > 0 && parseIdx < outIdx, '先解析再组正文')
  const sends = (src.match(/await sendStickerAuto\(\{/gu) || []).length
  assert.equal(sends, 2, '两条路径各一处补发')
  assert.ok(src.includes("log('info', 'sticker_auto_sent'"), '成功日志')
  assert.ok(src.includes("log('warn', 'sticker_auto_send_failed'"), '失败只 warn')
  console.log('  接线：2 处解析 + 2 处补发 + 两组日志')
})

console.log('')
console.log('合计 ' + (passed + failed) + ' 条：通过 ' + passed + '，失败 ' + failed)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
