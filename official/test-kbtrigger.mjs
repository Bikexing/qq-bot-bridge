#!/usr/bin/env node
// test-kbtrigger.mjs — t33 KB 两段式纯函数与接线断言（离线）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const {
  KB_HINT, KB_MARKER_MAX_CHARS, buildKbHint, parseKbMarker, buildStage2User,
  stripKbMarker, appendKbHint, withStage2User, resolveKbInjectMode, isKbKeywordUsable,
} = await import('./kbtrigger.mjs')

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

await test('K1 提示词：含 [KB] 行首标记、≤24 字说明、要求先给初步答案', () => {
  const hint = buildKbHint()
  assert.equal(hint, KB_HINT)
  assert.ok(hint.includes('[KB]关键词'))
  assert.ok(hint.includes('24'))
  assert.ok(hint.includes('初步答案'), '必须要求先给一句初步答案')
  console.log('  提示：含 [KB]关键词 / 24 字 / 先给初步答案')
})

await test('K2 标记解析边界：行首可、行中不可、超 24 字不可、URL 不可、纯符号不可', () => {
  assert.deepEqual(parseKbMarker('好，我先说一句。\n[KB]高松灯 二创').keyword, '高松灯 二创')
  assert.equal(parseKbMarker('好，我先说一句。\n[KB]高松灯 二创').matched, true, '行首标记应命中')
  assert.equal(parseKbMarker('我建议查 [KB]高松灯').matched, false, '行中标记不命中')
  assert.equal(parseKbMarker(`[KB]${'长'.repeat(25)}`).matched, false, '超 24 字不命中')
  assert.equal(parseKbMarker(`[KB]${'长'.repeat(24)}`).matched, true, '恰好 24 字命中')
  assert.equal(parseKbMarker('[KB]https://example.com/a').matched, false, 'URL 不命中')
  assert.equal(parseKbMarker('[KB]www.example.com').matched, false, '裸域名不命中')
  assert.equal(parseKbMarker('[KB]！！！？？？').matched, false, '纯符号不命中')
  assert.equal(parseKbMarker('  [KB]  抽象文化  ').matched, true, '行首空白可，关键词 trim')
  assert.equal(KB_MARKER_MAX_CHARS, 24)
  assert.equal(isKbKeywordUsable('a'), false, '单字符太弱')
  console.log('  解析：行首命中；行中/超长/URL/纯符号全部不命中；24 字边界准确')
})

await test('K3 Stage2 user 格式 + strip 标记 + append/withStage2 不改入参', () => {
  assert.equal(buildStage2User('高松灯是谁', '高松灯 二创'), '用户：高松灯是谁\n【检索词】高松灯 二创')
  assert.equal(buildStage2User('原话', ''), '原话')
  assert.equal(stripKbMarker('[KB]高松灯\n正文第一句\n正文第二句'), '正文第一句\n正文第二句')
  assert.equal(stripKbMarker('只有标记\n[KB]x'), '只有标记')
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '原话' },
  ]
  const hinted = appendKbHint(messages)
  assert.ok(hinted[1].content.includes('原话') && hinted[1].content.includes('[KB]关键词'))
  assert.equal(messages[1].content, '原话', '不得修改入参')
  const stage2 = withStage2User(messages, '原话', '关键词A')
  assert.equal(stage2[1].content, '用户：原话\n【检索词】关键词A')
  assert.equal(stage2[0].content, 'sys', 'system 不动')
  assert.equal(messages[1].content, '原话', 'withStage2User 也不改入参')
  console.log('  Stage2 格式正确；strip 去标记；append/withStage2 均不修改入参')
})

await test('K4 注入模式：默认 model、auto 原路径、/kb off 最高优先、灰度白名单', () => {
  assert.equal(resolveKbInjectMode({ source: {} }), 'model', '缺省 = model')
  assert.equal(resolveKbInjectMode({ source: { kb: { injectMode: 'auto' } } }), 'auto')
  assert.equal(resolveKbInjectMode({ source: { kb: { injectMode: 'AUTO' } } }), 'auto', '大小写不敏感')
  assert.equal(resolveKbInjectMode({ source: { kb: { injectMode: 'bogus' } } }), 'model', '非法值回落 model')
  assert.equal(resolveKbInjectMode({ source: { kb: { injectMode: 'model' } }, runtime: { kb: false } }), 'auto', '/kb off → auto')
  const gray = { kb: { injectMode: 'model', injectModeGroups: ['G1', 'G2'] } }
  assert.equal(resolveKbInjectMode({ source: gray, key: 'G1' }), 'model', '白名单内 → model')
  assert.equal(resolveKbInjectMode({ source: gray, key: 'G9' }), 'auto', '白名单外 → auto')
  assert.equal(resolveKbInjectMode({ source: { kb: { injectMode: 'model', injectModeGroups: [] } } }), 'model', '空名单 = 全部')
  console.log('  模式：默认 model；auto/非法/…off 回落正确；灰度名单内外分流正确')
})

await test('K5 接线断言：callModel 分流、Stage1 带 x-kb-mode off、Stage2 去头、失败回退、日志齐备', () => {
  const src = fs.readFileSync(path.join(HERE, 'bridge.mjs'), 'utf8')
  assert.ok(src.includes("from './kbtrigger.mjs'"), '必须 import kbtrigger')
  const gateIdx = src.indexOf('resolveKbInjectMode({ source, key: kbKey })')
  const fnIdx = src.indexOf('async function callModelKbTwoStage(')
  const prepIdx = src.indexOf('const trimmed = planContextTrim(')
  assert.ok(gateIdx > 0 && fnIdx > 0, '两段式函数与分流门都在位')
  assert.ok(prepIdx > 0 && prepIdx < gateIdx, '预算/召回/共享前置必须先于 KB 分流（防回归 t43-F1）')
  assert.ok(src.includes("'x-kb-mode': 'off'") && src.includes('stage1Headers'), 'Stage1 必须带 x-kb-mode: off')
  assert.ok(src.includes('appendKbHint(messages'), 'Stage1 必须追加提示')
  assert.ok(src.includes('withStage2User(messages'), 'Stage2 必须换 user')
  assert.ok(src.includes('prepareKbGuard({ messages: stage2Messages'), 'Stage2 必须跑 kbguard')
  for (const event of ['kb_stage1', 'kb_marker_detected', 'kb_stage2', 'kb_stage2_fallback']) {
    assert.ok(src.includes(`'${event}'`), `缺日志事件 ${event}`)
  }
  const stage1HeaderIdx = src.indexOf('stage1Headers')
  const stripIdx = src.indexOf('kbTrigger: { mode: \'model\', stage: 1, injected: false }')
  assert.ok(stage1HeaderIdx > 0 && stripIdx > 0, '无标记 → 直接返回（1 次调用）')
  const fallbackIdx = src.indexOf("kb_stage2_fallback")
  assert.ok(fallbackIdx > 0 && src.indexOf('...base', fallbackIdx) > fallbackIdx, 'Stage2 失败回退 Stage1 文本')
  console.log('  接线：分流门/Stage1 off 头/提示追加/Stage2 换 user+kbguard/四类日志/回退分支 全部在位')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
