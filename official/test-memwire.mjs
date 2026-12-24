#!/usr/bin/env node
// test-memwire.mjs — t41 接线断言：召回顺序/五指令/selfCheck 降级/默认关。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const { memoryEnabled, runMemoryCommand, parseExtracted, scheduleMemoryExtract } = await import('./memextract.mjs')
const { rankMemories, keywordRecall, withRecallBlock, selfCheckEmbedding } = await import('./c2.mjs')

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (e) { failed += 1; console.log(`FAIL ${name}`); console.log(`  ${e?.message ?? e}`) }
}
const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'memwire-'))
const NOW = 1_700_000_000_000

await test('M1 默认关：memory.enabled=false → memoryEnabled false，零行为', () => {
  assert.equal(memoryEnabled({}), false)
  assert.equal(memoryEnabled({ memory: { enabled: true } }), true)
  console.log('  默认关：{} → false；显式 true → true')
})

await test('M2 召回：top5 顺序（相似+重要+新近）且插在最后一条 user 之前', () => {
  const vec = new Array(1024).fill(0.01)
  const rows = [
    { id: 'a', text: '喜欢猫', importance: 0.9, createdAt: NOW, embedding: vec },
    { id: 'b', text: '旧事', importance: 0.2, createdAt: NOW - 60 * 86400000, embedding: vec },
    { id: 'c', text: '一般', importance: 0.5, createdAt: NOW - 5 * 86400000, embedding: vec },
  ]
  const top = rankMemories(rows, { queryEmbedding: vec, now: NOW })
  assert.ok(top.length <= 5)
  assert.equal(top[0].id, 'a', '重要+新近+相似应第一')
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: '问题' }]
  const out = withRecallBlock(msgs, top.map((r, i) => `${i + 1}. ${r.text}`).join('\n'))
  assert.equal(out[0].content, 'sys', 'system 不动')
  assert.ok(out[out.length - 2].content.includes('[记忆召回]'), '召回块在最后 user 前')
  console.log(`  召回：top=${top.map((r) => r.id).join(',')}，插块位置正确`)
})

await test('M3 8095 不可用 → keywordRecall 兜底（中文单字词放行）', async () => {
  const rows = [{ id: 'a', text: '喜欢猫和咖啡' }, { id: 'b', text: '数学作业' }]
  assert.equal(keywordRecall(rows, '猫', 5)[0].id, 'a', '单字「猫」应命中')
  const check = await selfCheckEmbedding({ embed: async () => null })
  assert.equal(check.ok, false, 'embedding 不可用 → 自检失败（调用方应降级）')
  console.log('  兜底：单字中文命中；embedding 不可用自检返回 ok=false')
})

await test('M4 五指令：文案正确、remember 钉住、forget 删条、stats 统计', () => {
  const dir = path.join(TMP, 'mem')
  const mem = (cmd) => runMemoryCommand(cmd, { dir, memberOpenid: 'U9', scope: 'c2c' })
  assert.ok(mem({ cmd: 'remember', text: '每周三跑步' }).reply.includes('记住了'))
  assert.ok(mem({ cmd: 'stats' }).reply.includes('共 1 条'))
  assert.ok(mem({ cmd: 'list' }).reply.includes('每周三跑步'))
  assert.ok(mem({ cmd: 'forget', target: '跑步' }).reply.includes('忘掉'))
  assert.ok(mem({ cmd: 'tidy' }).reply.includes('整理完成'))
  const files = fs.readdirSync(dir)
  assert.ok(files.some((n) => n.startsWith('c2c-U9')), `c2c 分存前缀，实际 ${files.join(',')}`)
  console.log('  五指令：remember/stats/list/forget/tidy 全通，c2c 前缀分存')
})

await test('M5 接线断言：召回在 F2 之前、群/私聊各一处指令、启动自检为 fire-and-forget', () => {
  const src = fs.readFileSync(path.join(HERE, 'bridge.mjs'), 'utf8')
  const recallIdx = src.indexOf("log('info', 'memory_recall'")
  const sharedIdx = src.indexOf("log('info', 'shared_injected'")
  assert.ok(recallIdx > 0 && recallIdx < sharedIdx, '召回必须在 F2 注入之前')
  assert.ok(src.includes('resolveStructMemoryConfig'), 'c2 的 resolveMemoryConfig 已别名，避免与 bridge 自有同名函数冲突')
  const cmds = (src.match(/runMemoryCommand\(/gu) || []).length
  assert.ok(cmds >= 2, `群/私聊各一处，实际 ${cmds}`)
  assert.ok(src.includes("log('warn', 'memory_embed_fallback'"), '启动自检失败要有降级日志')
  assert.ok(src.includes('memoryEnabled(source)') && src.includes('memoryEnabled(currentSource)'), '双开关门控')
  console.log(`  接线：召回先于 F2；指令 ${cmds} 处；selfCheck 降级日志在位`)
})


await test('M6 抽取：disabled/角色扮演跳过、成功写入（含 c2c）、失败不抛只 warn', async () => {
  const dir = path.join(TMP, 'extract')
  const logs = []
  const base = { log: (l, e) => logs.push(e), now: NOW, dir }
  const off = await scheduleMemoryExtract({ ...base, source: {}, memberOpenid: 'U1', text: '喜欢猫' })
  assert.equal(off.skipped, true); assert.equal(off.reason, 'disabled')
  const rp = await scheduleMemoryExtract({ ...base, source: { memory: { enabled: true }, roleplay: { enabled: true } }, memberOpenid: 'U1', text: '扮演' })
  assert.equal(rp.skipped, true); assert.equal(rp.reason, 'roleplay')
  const ok = await scheduleMemoryExtract({
    ...base, source: { memory: { enabled: true } }, memberOpenid: 'U1', scope: 'c2c', text: '喜欢猫',
    extract: async () => [{ text: '喜欢猫', importance: 0.8 }],
    save: async (facts, o) => { assert.equal(o.scope, 'c2c'); return facts },
    embed: async () => null,
  })
  assert.equal(ok.count, 1)
  assert.ok(logs.includes('memory_extracted'))
  const bad = await scheduleMemoryExtract({ ...base, source: { memory: { enabled: true } }, memberOpenid: 'U1', text: 'x', extract: async () => { throw new Error('offline') } })
  assert.equal(bad.error, true)
  assert.ok(logs.includes('memory_extract_failed'))
  console.log('  抽取：disabled/roleplay 跳过；成功 count=1 且 scope=c2c；失败只 warn')
})

fs.rmSync(TMP, { recursive: true, force: true })
console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
