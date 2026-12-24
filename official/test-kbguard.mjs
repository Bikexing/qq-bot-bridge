#!/usr/bin/env node
// t22 自测：KB 相关性自判护栏（纯函数 + 注入 + 真实 /kb/search 探查）
// 运行：node official\test-kbguard.mjs
// t8 增补：K9~K13 —— strong 的字面重叠门槛（检索退化不再判强）+ 探查超时 1500→2500ms。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const {
  kbGuardEnabled, classifyHits, buildGuardrail, probeKbRelevance,
  extractUserQuestion, prepareKbGuard, injectGuardrail, KB_GUARD_MARK,
  KB_GUARD_TIMEOUT_MS, queryTerms, literalOverlap,
} = await import('./kbguard.mjs')

const GUARD_SRC = readFileSync(new URL('./kbguard.mjs', import.meta.url), 'utf8')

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
    for (const line of String(error?.stack || error).split('\n').slice(0, 5)) console.log(`     ${line}`)
  }
}

const mockFetch = (hits, { status = 200 } = {}) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => ({ hits, routedBy: 'mock' }),
})

// ---------------------------------------------------------------------------

await test('K1 开关默认开；QQBOT_KB_GUARD=0/off 可关', () => {
  assert.equal(kbGuardEnabled({}), true)
  assert.equal(kbGuardEnabled({ QQBOT_KB_GUARD: '1' }), true)
  for (const off of ['0', 'off', 'false', 'no']) assert.equal(kbGuardEnabled({ QQBOT_KB_GUARD: off }), false)
})

await test('K2 分级：标题精确/高分=strong；仅词面撞车=weak；无命中=none', () => {
  assert.equal(classifyHits([]).verdict, 'none')
  assert.equal(classifyHits([{ title: '我的世界', score: 0.6, titleMatch: 'exact', matchedTitle: true, titleBoost: 100 }]).verdict, 'strong')
  assert.equal(classifyHits([{ title: '世界', score: 0.18, titleMatch: 'prefix', matchedTitle: true, titleBoost: 30 }]).verdict, 'weak')
  assert.equal(classifyHits([{ title: '随便', score: 0.9 }]).verdict, 'strong', '高分也算强相关')
})

await test('K3 护栏文本：三档措辞不同且都含强约束（逐条自检/丢弃/严禁硬套/如实说没查到）', () => {
  const strong = buildGuardrail({ verdict: 'strong', top: { title: 'x', score: 0.6 } })
  const weak = buildGuardrail({ verdict: 'weak', top: { title: '世界', score: 0.18 } })
  const none = buildGuardrail({ verdict: 'none', top: null })
  for (const text of [strong, weak, none]) {
    assert.ok(text.startsWith(KB_GUARD_MARK), '应带统一标记，便于断言/排查')
    assert.ok(/直接回应/u.test(text) || /没查到/u.test(text), '应要求先判断是否直接回应或如实说没查到')
  }
  assert.ok(/不相关的一律丢弃/u.test(strong) && /严禁.*硬套/u.test(strong), '强档必须含丢弃+禁止硬套')
  assert.ok(/相关度不可靠/u.test(weak), '弱档必须点明相关度不可靠')
  assert.ok(/没有检索到相关内容/u.test(none), '无命中必须说明没检索到')
  assert.ok(!/不要假装引用/u.test(strong), '强档不应出现「不要假装引用」')
})

await test('K4 用户问句抽取：从最后一条 user 里抠掉【…】提示块与「用户：」前缀', () => {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '【当前时间】2026-11-05 21:00 星期四\n\n用户：我的世界是什么游戏\n\n【接话判定】……' },
  ]
  assert.equal(extractUserQuestion(messages), '我的世界是什么游戏')
  assert.equal(extractUserQuestion([{ role: 'user', content: '量子纠缠好吃吗' }]), '量子纠缠好吃吗')
  assert.equal(extractUserQuestion([]), '')
})

await test('K5 探查：mock /kb/search 命中 → ok + hits；HTTP 失败 → ok:false 且不抛', async () => {
  const ok = await probeKbRelevance({ baseURL: 'http://127.0.0.1:1', question: 'q', fetchImpl: mockFetch([{ title: 't', score: 0.5 }]) })
  assert.equal(ok.ok, true)
  assert.equal(ok.hits.length, 1)
  const bad = await probeKbRelevance({ baseURL: 'http://127.0.0.1:1', question: 'q', fetchImpl: mockFetch([], { status: 500 }) })
  assert.equal(bad.ok, false)
  const thrown = await probeKbRelevance({
    baseURL: 'http://127.0.0.1:1', question: 'q', fetchImpl: async () => { throw new Error('boom') },
  })
  assert.equal(thrown.ok, false)
  assert.ok(String(thrown.reason).includes('boom'))
})

await test('K6 prepareKbGuard：三档端到端（含探查失败降级为「没查到」护栏）', async () => {
  const messages = [{ role: 'user', content: '用户：我的世界是什么游戏' }]
  const mk = (hits) => prepareKbGuard({
    messages, routeUrl: 'http://127.0.0.1:9/v1', env: { QQBOT_KB_SEARCH_BASE: 'http://127.0.0.1:9' },
    fetchImpl: mockFetch(hits), log: () => {},
  })
  const strong = await mk([{ title: '我的世界', score: 0.6, titleMatch: 'exact', matchedTitle: true, titleBoost: 100 }])
  assert.equal(strong.applied, true)
  assert.equal(strong.verdict.verdict, 'strong')
  const weak = await mk([{ title: '世界', score: 0.18, titleMatch: 'prefix', matchedTitle: true, titleBoost: 30 }])
  assert.equal(weak.verdict.verdict, 'weak')
  const none = await mk([])
  assert.equal(none.verdict.verdict, 'none')

  const failed = await prepareKbGuard({
    messages, routeUrl: 'http://127.0.0.1:9/v1', env: {},
    fetchImpl: async () => { throw new Error('unreachable') }, log: () => {},
  })
  assert.equal(failed.applied, true, '探查失败也要给护栏（宁可不引用）')
  assert.ok(/没有检索到相关内容/u.test(failed.text))

  const disabled = await prepareKbGuard({ messages, env: { QQBOT_KB_GUARD: '0' }, log: () => {} })
  assert.equal(disabled.applied, false, '关掉时不注入')
})

await test('K7 injectGuardrail：只拼到最后一条 user，system 前缀不动（利于 prompt 缓存）', () => {
  const messages = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
  ]
  const out = injectGuardrail(messages, 'GUARD')
  assert.equal(out.length, 4)
  assert.equal(out[0].content, 'SYS')
  assert.equal(out[1].content, 'u1')
  assert.equal(out[3].content, 'u2\nGUARD')
  assert.equal(messages[3].content, 'u2', '不得修改入参')
})

await test('K8 bridge 接线源码断言（云 KB 路由触发 + 经验事件）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  assert.ok(src.includes("from './kbguard.mjs'"), '应导入 kbguard')
  assert.ok(src.includes('await prepareKbGuard({') && src.includes('messages = injectGuardrail(messages, guard.text)'), '应注入护栏')
  assert.ok(src.includes("log('info', 'kb_guard_injected'"), 'bridge 应记 kb_guard_injected')
  const guardSrc = readFileSync(new URL('./kbguard.mjs', import.meta.url), 'utf8')
  assert.ok(guardSrc.includes("log('info', 'kb_relevance_guard'"), 'kbguard 应记 kb_relevance_guard（verdict/hits/得分）')
  assert.ok(/cloudKbRouteOf\(kbRouteUrl\) \|\| routes\.local\?\.label === 'cloud'/u.test(src), '触发条件应覆盖 8085/8083 与 cloud 档')
})

// ---------------------------------------------------------------------------
// t8：strong 的字面重叠门槛 + 探查超时余量
// ---------------------------------------------------------------------------

const T2_QUERY = '我的世界红石电路怎么搭？'
// t2 实测原始命中（8090 向量缺席时 /kb/search 给的就是这几条，score≈0.6 且 matchedTitle=false）
const T2_HITS = [
  { title: '連贏', score: 0.6, matchedTitle: false, titleBoost: 0, titleMatch: '' },
  { title: '阮子健', score: 0.6, matchedTitle: false, titleBoost: 0, titleMatch: '' },
  { title: '布氏樹蛙', score: 0.58, matchedTitle: false, titleBoost: 0, titleMatch: '' },
]

await test('K9 有效词切分：中文 2 字滑窗去功能词、latin ≥2 字（疑问句不产生假命中）', () => {
  const terms = queryTerms(T2_QUERY)
  for (const expected of ['我的', '世界', '红石', '石电', '电路']) {
    assert.ok(terms.includes(expected), `应切出「${expected}」，实际 ${terms.join('/')}`)
  }
  assert.ok(!terms.includes('怎么'), '功能词「怎么」应剔除')
  assert.ok(!terms.includes('什么'), '功能词「什么」应剔除')
  assert.ok(terms.every((term) => term.length >= 2), '有效词都 ≥2 字')
  const latin = queryTerms('Lumia 920 红石')
  assert.ok(latin.includes('lumia'), 'latin 词应小写保留')
  assert.ok(latin.includes('920'), '数字串保留')
  // 无关标题字面零重叠；相关标题重合 ≥2（滑窗会带上「的世」这类跨界 2 字，故用 ≥2 而非精确值）
  assert.equal(literalOverlap(T2_QUERY, T2_HITS[0]).matched, 0)
  const worldOverlap = literalOverlap(T2_QUERY, { title: '我的世界' })
  assert.ok(worldOverlap.matched >= 2, `「我的世界」应重合 ≥2 个有效词，实际 ${worldOverlap.matched}`)
  assert.ok(worldOverlap.terms.includes('我的') && worldOverlap.terms.includes('世界'), `实际重合词：${worldOverlap.terms.join('/')}`)
})

await test('K9b 无关命中 + score 0.6 → 不得 strong（t2 复现：連贏/阮子健/布氏樹蛙）', () => {
  const verdict = classifyHits(T2_HITS, { question: T2_QUERY })
  assert.notEqual(verdict.verdict, 'strong', '检索退化时不得判强相关')
  assert.equal(verdict.verdict, 'weak', '降级为 weak（三档语义内，不新增 unknown/ok=false）')
  assert.equal(verdict.overlap.matched, 0, '与无关标题零重叠')
  assert.ok(verdict.overlap.total >= 3, `查询应切出多个有效词，实际 ${verdict.overlap.total}`)
  assert.equal(verdict.top.score, 0.6)
  // t22 老语义：不传 question 时纯分数判定不变（单测/老调用兼容）
  assert.equal(classifyHits(T2_HITS).verdict, 'strong', '无 question 时保持旧行为')
})

await test('K10 标题精确命中 → strong；字面重叠足够（≥2 词）也 strong', () => {
  const exact = classifyHits(
    [{ title: '我的世界', score: 0.6, titleMatch: 'exact', matchedTitle: true, titleBoost: 100 }],
    { question: T2_QUERY },
  )
  assert.equal(exact.verdict, 'strong')
  assert.equal(exact.top.title, '我的世界')

  const overlapOnly = classifyHits([{ title: '红石电路', score: 0.62 }], { question: T2_QUERY })
  assert.equal(overlapOnly.verdict, 'strong', '字面命中 红石/石电/电路 三个有效词应算强相关')
  assert.ok(overlapOnly.overlap.matched >= 2, `重叠命中数应 ≥2，实际 ${overlapOnly.overlap.matched}`)
})

await test('K11 弱相关 → weak（分数不够，或只 1 个有效词重叠）', () => {
  const lowScore = classifyHits([{ title: '红石电路', score: 0.18 }], { question: T2_QUERY })
  assert.equal(lowScore.verdict, 'weak', '分数不够即使字面命中也是 weak')

  const oneTerm = classifyHits([{ title: '世界', score: 0.9 }], { question: T2_QUERY })
  assert.equal(oneTerm.verdict, 'weak', '只 1 个有效词重叠（<2 且比例 <0.34）不得 strong')
  assert.equal(oneTerm.overlap.matched, 1)

  const prefix = classifyHits(
    [{ title: '世界', score: 0.3, titleMatch: 'prefix', matchedTitle: true, titleBoost: 30 }],
    { question: T2_QUERY },
  )
  assert.equal(prefix.verdict, 'weak', '标题只词面相近仍是 weak')
})

await test('K12 探查超时 → 原行为（ok:false 不抛、护栏降级「没查到」、结构不变）', async () => {
  const timeoutError = new Error('The operation was aborted due to timeout')
  const timedOut = await probeKbRelevance({
    baseURL: 'http://127.0.0.1:1',
    question: T2_QUERY,
    fetchImpl: async () => { throw timeoutError },
  })
  assert.equal(timedOut.ok, false)
  assert.ok(String(timedOut.reason).includes('timeout'), `reason 应保留原始错误：${timedOut.reason}`)
  assert.deepEqual(timedOut.hits, [])
  assert.ok('reason' in timedOut && 'hits' in timedOut, 'probe 返回结构不变')

  const guard = await prepareKbGuard({
    messages: [{ role: 'user', content: `用户：${T2_QUERY}` }],
    routeUrl: 'http://127.0.0.1:9/v1',
    env: { QQBOT_KB_SEARCH_BASE: 'http://127.0.0.1:9' },
    fetchImpl: async () => { throw timeoutError },
    log: () => {},
  })
  assert.equal(guard.applied, true, '超时也要给护栏')
  assert.equal(guard.probe.ok, false)
  assert.ok(/没有检索到相关内容/u.test(guard.text), '超时降级为三档里的 none 护栏')
})

await test('K13 探查默认超时 = 2500ms（两处默认值对齐，无 1500 残留）', () => {
  assert.equal(KB_GUARD_TIMEOUT_MS, 2500, '导出常量应为 2500')
  assert.ok(GUARD_SRC.includes('KB_GUARD_TIMEOUT_MS = 2500'), '源码应定义 2500ms 常量')
  assert.ok(!/timeoutMs\s*=\s*1500/u.test(GUARD_SRC), '不应再出现 1500ms 默认超时')
  const wired = GUARD_SRC.split('timeoutMs = KB_GUARD_TIMEOUT_MS').length - 1
  assert.ok(wired >= 2, `probeKbRelevance 与 prepareKbGuard 两处默认值都要对齐，实际 ${wired} 处`)
})

console.log(`\n结果：${passed} 通过 / ${failed} 失败 / 共 ${passed + failed} 条`)
if (failed > 0) process.exit(1)
