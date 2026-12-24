#!/usr/bin/env node
// test-shared.mjs — t38 F2 共享会话：默认关零注入、开启注入内容、原子写、容量与损坏容错。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const {
  SHARED_MAX_ENTRIES, sharedFilePath, loadSharedEntries, appendShared, buildSharedBlock, insertSharedBlock,
} = await import('./sharedstore.mjs')
const { SHARED_SESSION_RULE, resolveC2Config } = await import('./c2.mjs')

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (e) { failed += 1; console.log(`FAIL ${name}`); console.log(`  ${e?.message ?? e}`) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-test-'))
const FILE = sharedFilePath(TMP)

await test('S1 默认零影响：perGroup / shared=false 时 resolveC2Config + buildSharedBlock 返回空', () => {
  const cfg = resolveC2Config({})
  assert.equal(cfg.session.mode, 'per-group')
  assert.equal(cfg.shared.enabled, false, '默认关闭')
  assert.equal(buildSharedBlock([{ group: 'G', text: 'x' }], { group: 'G', enabled: false }), '', '关闭时零注入')
  assert.deepEqual(insertSharedBlock([{ role: 'user', content: 'q' }], ''), [{ role: 'user', content: 'q' }])
  console.log('  默认：perGroup + shared=false → 注入块为空、消息原样')
})

await test('S2 原子写 + 容量 2000 + 损坏容错', () => {
  for (let i = 0; i < 5; i += 1) appendShared(FILE, { group: i % 2 ? 'G1' : 'G2', scope: 'group', authorOpenid: `u${i}`, text: `消息${i}`, ts: 1000 + i })
  const rows = loadSharedEntries(FILE)
  assert.equal(rows.length, 5)
  assert.deepEqual(Object.keys(rows[0]).sort(), ['authorOpenid', 'group', 'scope', 'text', 'ts'])
  assert.equal(fs.existsSync(`${FILE}.tmp-${process.pid}`), false, 'tmp 已 rename，无残留')
  assert.equal(SHARED_MAX_ENTRIES, 2000)
  fs.writeFileSync(FILE, '{bad json', 'utf8')
  assert.deepEqual(loadSharedEntries(FILE), [], '损坏文件 → 空数组不抛')
  // 空 text 不写
  const before = loadSharedEntries(FILE).length
  assert.equal(appendShared(FILE, { text: '   ' }).written, false)
  assert.equal(loadSharedEntries(FILE).length, before)
  console.log('  存储：5 条结构正确、无 tmp 残留、损坏容错、空文本跳过')
})

await test('S3 开启注入：包含规则 + 共享最近 + 本群最近；插在最后一条 user 之前', () => {
  const entries = [
    ...Array.from({ length: 30 }, (_, i) => ({ group: 'G2', scope: 'group', authorOpenid: 'u', text: `别群${i}`, ts: i })),
    ...Array.from({ length: 8 }, (_, i) => ({ group: 'G1', scope: 'group', authorOpenid: 'u', text: `本群${i}`, ts: 100 + i })),
    { group: '', scope: 'c2c', authorOpenid: 'u', text: '私聊一句', ts: 200 },
  ]
  const block = buildSharedBlock(entries, { group: 'G1', enabled: true, sharedLimit: 30, groupLimit: 6 })
  assert.ok(block.includes(SHARED_SESSION_RULE), '必须带共享规则')
  assert.ok(block.includes('[共享最近]') && block.includes('[本群最近]'))
  assert.ok(block.includes('本群7'), '本群最近包含最新一条')
  assert.ok(block.includes('私聊一句'), '私聊也进共享')
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: '当前问题' }]
  const out = insertSharedBlock(msgs, block)
  assert.equal(out[0].content, 'sys', 'system 前缀不动')
  assert.equal(out.length, 3)
  assert.ok(out[1].content.includes('[共享最近]'), '注入块在最后一条 user 之前')
  assert.equal(out[2].content, '当前问题')
  console.log(`  注入：规则+共享+本群（block ${block.length} 字），插在最后 user 前，system 未动`)
})

await test('S4 接线断言：落库在群/私聊入口、注入仅 shared 且 enabled、日志只记条数', () => {
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\//u, '')), 'bridge.mjs'), 'utf8')
  assert.ok(src.includes("from './sharedstore.mjs'"), '必须 import sharedstore')
  assert.ok(src.includes('shared_recorded'), '落库日志在')
  assert.ok(src.includes("scope: 'group'") && src.includes("scope: 'c2c'"), '群/私聊两种 scope 都写')
  assert.ok(src.includes('shared_injected'), '注入日志在')
  assert.ok(src.includes("c2cfg.session.mode === 'shared' && c2cfg.shared.enabled"), '注入必须双开关')
  const idx = src.indexOf('shared_injected')
  const tail = src.slice(idx, idx + 400)
  assert.ok(!/content:|text:/.test(tail), '注入日志不得打印正文/内容')
  // t40：6 处 callModel 调用点必须传 kbKey（群=groupOpenid / 私聊=c2c-<openid>）
  const kbKeys = (src.match(/kbKey: /gu) || []).length
  assert.ok(kbKeys >= 6, `callModel 调用点应 >=6 处传 kbKey，实际 ${kbKeys}`)
  assert.ok(src.includes("return groupOpenid") && src.includes("c2c-${openid}"), '群/私聊 kbKey 语义正确')
  console.log('  接线：双开关门控、两处落库、日志仅条数')
})

fs.rmSync(TMP, { recursive: true, force: true })
console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
