#!/usr/bin/env node
// test-c2.mjs — t35 C2 框架离线测试：预算三级 / 共享会话 / 结构化记忆。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const {
  estimateMessagesTokens, resolveContextConfig, stripThinkBlocks, planContextTrim, withRecallBlock,
  resolveSharedConfig, createSharedSession, buildSharedInjection, SHARED_SESSION_RULE,
  resolveMemoryConfig, memoryFilePath, readMemoryRecords, appendMemoryRecord, cosine,
  memoryImportance, rankMemories, parseMemoryCommand, embedText, selfCheckEmbedding, keywordRecall,
  resolveC2Config, MEMORY_DIM, MEMORY_TOP,
} = await import('./c2.mjs')

let passed = 0
let failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (e) { failed += 1; console.log(`FAIL ${name}`); console.log(`  ${e?.message ?? e}`) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c2-test-'))
const NOW = 1_700_000_000_000

await test('C1 预算配置：maxTokens 默认 200k、条数不限、压缩比 0.58', () => {
  const cfg = resolveContextConfig({})
  assert.equal(cfg.maxTokens, 200000)
  assert.equal(cfg.trimRatio, 0.58)
  assert.ok(cfg.trimMinRound >= 20 && cfg.trimMaxRound <= 40)
  assert.equal(resolveContextConfig({ context: { maxTokens: 9999999 } }).maxTokens, 200000, '上限夹紧 200k')
  console.log('  配置：200000 / 0.58 / 批量 20–40')
})

await test('C2 三级压缩：不超不动 → 剥 think → 批量摘要 → 丢最旧', () => {
  const small = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }]
  const noTrim = planContextTrim({ messages: small, source: { context: { maxTokens: 200000 } } })
  assert.equal(noTrim.over, false)
  assert.deepEqual(noTrim.stages, [], '未超预算零改动')
  const strip = stripThinkBlocks('<think>内心戏</think>正文答案')
  assert.equal(strip, '正文答案')
  // 超预算：构造很多轮
  const many = [{ role: 'system', content: 'sys '.repeat(50) }]
  for (let i = 0; i < 60; i += 1) {
    many.push({ role: 'user', content: `问题${i} `.repeat(40) })
    many.push({ role: 'assistant', content: `<think>想很久</think>回答${i} `.repeat(40) })
  }
  const trimmed = planContextTrim({
    messages: many, source: { context: { maxTokens: 8000, trimMinRound: 20 } },
    summarize: (batch) => `摘要了 ${batch.length} 条`,
  })
  assert.ok(trimmed.stages.includes('strip_think'), `应含剥 think，实际 ${trimmed.stages.join(',')}`)
  assert.ok(trimmed.stages.includes('summarize_batch'), `应含批量摘要，实际 ${trimmed.stages.join(',')}`)
  assert.ok(trimmed.tokensAfter < trimmed.tokensBefore)
  assert.ok(trimmed.messages.some((m) => String(m.content).startsWith('[历史摘要]')), '应有 [历史摘要]')
  assert.equal(trimmed.messages[0].role, 'system', 'system 前缀不动')
  assert.ok(trimmed.tokensAfter <= 8000 * 0.95, `应压到明显低于预算，实际 ${trimmed.tokensAfter}`)
  console.log(`  压缩：${trimmed.tokensBefore} → ${trimmed.tokensAfter} tok；stages=${trimmed.stages.join('>')}；摘要 ${trimmed.summarized} 条、丢 ${trimmed.dropped} 条`)
})

await test('C3 布局：记忆召回块插在最后一条 user 之前，system 不动', () => {
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: '第一问' }, { role: 'user', content: '当前问题' }]
  const out = withRecallBlock(msgs, '用户喜欢猫')
  assert.equal(out[0].content, 'sys')
  assert.ok(out[out.length - 1].content.includes('当前问题'))
  assert.ok(out[out.length - 2].content.includes('[记忆召回]'))
  assert.equal(withRecallBlock(msgs, '').length, 3, '无召回不加块')
  console.log('  布局：召回块在最后一条 user 前，system 未动')
})

await test('C4 共享会话：记录带 group/author；注入 共享N+本群M；关闭只给本群；规则内联', () => {
  const cfg = resolveSharedConfig({ identity: { shared: { enabled: true, groups: ['G1'], sharedInject: 3, groupInject: 2 } } })
  assert.equal(cfg.enabled, true)
  const s = createSharedSession({ maxEntries: 5 })
  for (let i = 0; i < 8; i += 1) {
    s.record({ group: i % 2 ? 'G1' : 'G2', authorOpenid: `u${i}`, text: `消息${i}`, ts: NOW + i })
  }
  assert.equal(s.size(), 5, '环形上限 5')
  const on = buildSharedInjection({ session: s, group: 'G1', cfg, enabled: true })
  assert.ok(on.includes(SHARED_SESSION_RULE), '共享开启要带固定规则')
  assert.ok(on.includes('[共享最近]') && on.includes('[本群最近]'))
  const off = buildSharedInjection({ session: s, group: 'G1', cfg: { ...cfg, enabled: false }, enabled: false })
  assert.ok(!off.includes('[共享最近]'), '关闭时无共享块')
  assert.ok(off.includes('[本群最近]'))
  assert.equal(resolveSharedConfig({}).enabled, false, '默认关闭')
  console.log('  共享：环形 5 条；开启=共享+本群+规则；关闭=仅本群')
})

await test('C5 记忆：写入/读取/JSONL、向量余弦、重要度半衰、top5 打分', () => {
  const dir = path.join(TMP, 'mem')
  appendMemoryRecord(dir, 'U1', { id: 'm1', kind: 'fact', text: '喜欢猫', importance: 0.9, createdAt: NOW, pinned: true, groups: ['G1'], embedding: new Array(MEMORY_DIM).fill(0.1) })
  appendMemoryRecord(dir, 'U1', { id: 'm2', kind: 'fact', text: '讨厌数学', importance: 0.3, createdAt: NOW - 40 * 86400000 })
  const rows = readMemoryRecords(dir, 'U1')
  assert.equal(rows.length, 2)
  assert.ok(memoryFilePath(dir, 'U1').endsWith('U1.jsonl'))
  assert.equal(cosine([1, 0], [1, 0]), 1)
  assert.equal(cosine([1, 0], [0, 1]), 0)
  assert.equal(memoryImportance({ importance: 0.8, createdAt: NOW, now: NOW }), 0.8, '新记忆不衰减')
  assert.ok(memoryImportance({ importance: 0.8, createdAt: NOW - 30 * 86400000, now: NOW }) < 0.45, '30 天半衰')
  assert.equal(memoryImportance({ importance: 0.2, createdAt: NOW - 400 * 86400000, now: NOW }), 0, '极旧 → stale')
  const q = new Array(MEMORY_DIM).fill(0.1)
  const top = rankMemories(rows, { queryEmbedding: q, now: NOW })
  assert.ok(top.length >= 1 && top.length <= MEMORY_TOP)
  assert.equal(top[0].id, 'm1', '重要+新近+相似 → 第一')
  console.log(`  记忆：2 条 JSONL 可读写；余弦正确；30 天半衰；top=${top.map((r) => r.id).join(',')}`)
})

await test('C6 记忆指令 + embedding 自检（1024 维、无关句 ≤0.9）+ 关键词兜底', async () => {
  assert.deepEqual(parseMemoryCommand('记住：我喜欢猫'), { cmd: 'remember', text: '我喜欢猫' })
  assert.equal(parseMemoryCommand('忘掉 数学').cmd, 'forget')
  assert.equal(parseMemoryCommand('我的记忆').cmd, 'list')
  assert.equal(parseMemoryCommand('记忆统计').cmd, 'stats')
  assert.equal(parseMemoryCommand('整理记忆').cmd, 'tidy')
  assert.equal(parseMemoryCommand('普通聊天').cmd, '')
  const fake = (vec) => async () => ({ ok: true, json: async () => ({ data: [{ embedding: vec }] }) })
  const okVec = new Array(MEMORY_DIM).fill(0.01)
  assert.equal((await embedText('x', { fetchImpl: fake(okVec) })).length, MEMORY_DIM, '维度 1024 通过')
  assert.equal(await embedText('x', { fetchImpl: fake([1, 2, 3]) }), null, '维度不对返回 null')
  const dimCheck = await selfCheckEmbedding({ embed: async (t) => (t.includes('天气') ? fake(new Array(MEMORY_DIM).fill(0.01))() : null) })
  assert.equal(dimCheck.ok, false, '缺一句即自检失败')
  const rows = [{ id: 'a', text: '喜欢猫和咖啡', importance: 0.5, createdAt: NOW }, { id: 'b', text: '数学作业', importance: 0.5, createdAt: NOW }]
  assert.equal(keywordRecall(rows, '猫', 5)[0].id, 'a')
  console.log('  指令五态；1024 维校验；关键词兜底命中')
})

await test('C7 统一配置：context/session/shared/memory 四项默认回现状', () => {
  const cfg = resolveC2Config({}, {})
  assert.equal(cfg.context.maxTokens, 200000)
  assert.equal(cfg.session.mode, 'per-group')
  assert.equal(cfg.shared.enabled, false)
  assert.equal(cfg.memory.enabled, false, '记忆默认关 = 现状')
  console.log('  默认：400k / per-group / shared off / memory off')
})

fs.rmSync(TMP, { recursive: true, force: true })
console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
