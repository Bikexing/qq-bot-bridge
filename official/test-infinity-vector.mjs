#!/usr/bin/env node
// QQ 官方机器人 · 向量触发 + 冷却前端可调 离线自测（v0.3.4 / commands v1.12.0）
// 运行：node official\test-infinity-vector.mjs
// 原则：
//   - 不依赖真实的 8090：embedding 服务全部用本地 http mock（随机端口）或注入 fetchImpl；
//   - 计时/超时用注入 fetchImpl + 真实 AbortController，全程 <1s；
//   - 覆盖：阈值上下、8090 超时/500/坏响应降级、LRU 命中与淘汰、限速冷却、infinity off 完全忽略、
//     cooldown 边界（-1/0/20/21）、threshold 边界（0.29/0.3/0.9/0.91）、anchors add/del/list、hybrid 关键词。
import assert from 'node:assert/strict'
import http from 'node:http'

import {
  INFINITY_DEFAULTS,
  addInfinityAnchor,
  applyInfinityRuntimeConfig,
  createFreeSpeakGate,
  createLruCache,
  createVectorScorer,
  cosineSimilarity,
  delInfinityAnchor,
  formatInfinityCooldown,
  formatInfinityStatus,
  resolveInfinityConfig,
  validateInfinityCooldown,
  validateInfinityMode,
  validateInfinityThreshold,
  withInfinityAnchors,
} from './infinity.mjs'
import { COMMANDS_VERSION, DENY_REPLY, GROUP_DENY_REPLY, handleCommand, parseCommand } from './commands.mjs'

let caseNo = 0
let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  caseNo += 1
  const label = `[${String(caseNo).padStart(2, '0')}] ${name}`
  try {
    await fn()
    passed += 1
    console.log(`PASS ${label}`)
  } catch (error) {
    failed += 1
    failures.push(`${label}: ${error?.message || error}`)
    console.log(`FAIL ${label}\n     ${String(error?.message || error).split('\n')[0]}`)
  }
}

// ---------------------------------------------------------------------------
// mock embedding 服务（随机端口，按文本返回固定向量）
// ---------------------------------------------------------------------------
const VECTORS = {
  'A句': [1, 0, 0],
  'B句': [0, 1, 0],
  'C句': [0, 0, 1],
  'A近': [0.9, 0.1, 0],
  '半近': [0.5, 0.5, 0.5],
  'A远B远': [1, 1, 0],
}

function startEmbedServer({ status = 200, delayMs = 0, badShape = false } = {}) {
  const state = { requests: 0, lastBody: null, batchSizes: [] }
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      state.requests += 1
      state.lastBody = body
      let input = []
      try {
        const parsed = JSON.parse(body || '{}')
        input = Array.isArray(parsed.input) ? parsed.input : [parsed.input]
      } catch {
        input = []
      }
      state.batchSizes.push(input.length)
      const finish = () => {
        if (status !== 200) {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end('{"error":"mock_fail"}')
          return
        }
        const data = input.map((text) => ({
          embedding: badShape ? 'not-an-array' : (VECTORS[text] || [0.2, 0.2, 0.2]),
        }))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data }))
      }
      if (delayMs > 0) setTimeout(finish, delayMs)
      else finish()
    })
  })
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      done({
        url: `http://127.0.0.1:${port}`,
        state,
        close: () => new Promise((closed) => server.close(() => closed())),
      })
    })
  })
}

function vectorConfigOf(url, overrides = {}) {
  return {
    baseURL: url,
    model: 'bge',
    threshold: 0.55,
    anchors: ['A句', 'B句', 'C句'],
    timeoutMs: 1000,
    cacheSize: 16,
    ...overrides,
  }
}

function fakeClock(start = 1_000_000) {
  let now = start
  return {
    now: () => now,
    advance: (ms) => { now += Number(ms) || 0 },
  }
}

function fakeScorer({ ok = true, error = 'mock_down', high = 0.8, low = 0.2 } = {}) {
  const calls = { n: 0, texts: [] }
  return {
    calls,
    health: () => ({ state: ok ? 'up' : 'down', anchors: 3 }),
    score: async (text) => {
      calls.n += 1
      calls.texts.push(text)
      if (!ok) {
        return {
          ok: false, degraded: true, error, score: 0, threshold: 0.55,
          topAnchor: '', matched: false, ms: 9, cached: false,
        }
      }
      const score = String(text).includes('高') ? high : low
      return {
        ok: true, degraded: false, score, threshold: 0.55,
        topAnchor: '大肥鱼', matched: score >= 0.55, ms: 7, cached: false,
      }
    },
  }
}

console.log('== 1. 配置解析与校验边界 ==')

await test('resolveInfinityConfig：默认 mode=keyword、vector 默认值（8090/bge/0.55/512/10 锚点）', () => {
  const { config } = resolveInfinityConfig({})
  assert.equal(config.mode, 'keyword')
  assert.equal(config.vector.baseURL, 'http://127.0.0.1:8090')
  assert.equal(config.vector.model, 'bge')
  assert.equal(config.vector.threshold, 0.55)
  assert.equal(config.vector.timeoutMs, 3000)
  assert.equal(config.vector.cacheSize, 512)
  assert.equal(config.vector.anchors.length, 10)
})

await test('resolveInfinityConfig：mode=vector + vector 段生效（锚点去重）', () => {
  const { config, warnings } = resolveInfinityConfig({
    infinity: {
      mode: 'vector',
      vector: {
        baseURL: 'http://127.0.0.1:8090/',
        model: 'bge',
        threshold: 0.62,
        anchors: ['大肥鱼', '大肥鱼', '在吗'],
        timeoutMs: 1200,
        cacheSize: 64,
      },
    },
  })
  assert.deepEqual(warnings, [])
  assert.equal(config.mode, 'vector')
  assert.equal(config.vector.baseURL, 'http://127.0.0.1:8090')
  assert.equal(config.vector.threshold, 0.62)
  assert.deepEqual(config.vector.anchors, ['大肥鱼', '在吗'])
  assert.equal(config.vector.timeoutMs, 1200)
  assert.equal(config.vector.cacheSize, 64)
})

await test('resolveInfinityConfig：mode 非法 → keyword + warning；threshold 0.29/0.91 回落 + warning', () => {
  const badMode = resolveInfinityConfig({ infinity: { mode: 'magic' } })
  assert.equal(badMode.config.mode, 'keyword')
  assert.ok(badMode.warnings.some((item) => item.includes('infinity.mode')))
  const low = resolveInfinityConfig({ infinity: { vector: { threshold: 0.29 } } })
  assert.equal(low.config.vector.threshold, 0.55)
  assert.ok(low.warnings.some((item) => item.includes('threshold')))
  const high = resolveInfinityConfig({ infinity: { vector: { threshold: 0.91 } } })
  assert.equal(high.config.vector.threshold, 0.55)
})

await test('validateInfinityThreshold：0.29 拒 / 0.3 收 / 0.9 收 / 0.91 拒', () => {
  assert.equal(validateInfinityThreshold(0.29).ok, false)
  assert.equal(validateInfinityThreshold(0.3).ok, true)
  assert.equal(validateInfinityThreshold(0.9).ok, true)
  assert.equal(validateInfinityThreshold(0.91).ok, false)
  assert.equal(validateInfinityThreshold('').ok, false)
  assert.equal(validateInfinityThreshold('abc').ok, false)
  assert.equal(validateInfinityThreshold(0.55).threshold, 0.55)
})

await test('validateInfinityCooldown：次数 -1/0/20/21、秒 -1/0/3600/3601', () => {
  assert.equal(validateInfinityCooldown(-1, 60).ok, false)
  assert.equal(validateInfinityCooldown(0, 0).ok, true)
  assert.equal(validateInfinityCooldown(20, 3600).ok, true)
  assert.equal(validateInfinityCooldown(21, 60).ok, false)
  assert.equal(validateInfinityCooldown(2, -1).ok, false)
  assert.equal(validateInfinityCooldown(2, 60).memberCooldownMs, 60000)
  assert.equal(validateInfinityCooldown(2, 3601).ok, false)
  assert.equal(validateInfinityCooldown('2.5', 60).ok, false, '必须是整数')
  assert.equal(validateInfinityCooldown('', 60).ok, false)
})

await test('validateInfinityMode：三值合法 + 非法拒绝', () => {
  assert.equal(validateInfinityMode('vector').mode, 'vector')
  assert.equal(validateInfinityMode('KEYWORD').mode, 'keyword')
  assert.equal(validateInfinityMode('hybrid').mode, 'hybrid')
  assert.equal(validateInfinityMode('xx').ok, false)
  assert.equal(validateInfinityMode('').ok, false)
})

await test('anchors：add 去重/归一化、del 1 基/越界、list 顺序', () => {
  const added = addInfinityAnchor(['大肥鱼'], '  你能干嘛  ')
  assert.equal(added.ok, true)
  assert.deepEqual(added.anchors, ['大肥鱼', '你能干嘛'])
  const dup = addInfinityAnchor(['大肥鱼'], '大肥鱼')
  assert.equal(dup.ok, false)
  assert.ok(dup.reason.includes('已存在'))
  const empty = addInfinityAnchor([], '   ')
  assert.equal(empty.ok, false)
  const del = delInfinityAnchor(['a', 'b', 'c'], 2)
  assert.equal(del.ok, true)
  assert.equal(del.removed, 'b')
  assert.deepEqual(del.anchors, ['a', 'c'])
  assert.equal(delInfinityAnchor(['a'], 5).ok, false)
  assert.equal(delInfinityAnchor(['a'], 0).ok, false)
})

await test('applyInfinityRuntimeConfig：runtime 覆盖 config（mode/threshold/cooldown 优先）', () => {
  const base = resolveInfinityConfig({
    infinity: { mode: 'keyword', perGroupPerMinute: 2, memberCooldownMs: 60000, vector: { threshold: 0.55 } },
  }).config
  const merged = applyInfinityRuntimeConfig(base, {
    mode: 'hybrid',
    threshold: 0.66,
    perGroupPerMinute: 5,
    memberCooldownMs: 120000,
  })
  assert.equal(merged.mode, 'hybrid')
  assert.equal(merged.vector.threshold, 0.66)
  assert.equal(merged.perGroupPerMinute, 5)
  assert.equal(merged.memberCooldownMs, 120000)
  // 非法值忽略，不覆盖
  const kept = applyInfinityRuntimeConfig(base, { mode: 'xx', threshold: 0.99, perGroupPerMinute: 99 })
  assert.equal(kept.mode, 'keyword')
  assert.equal(kept.vector.threshold, 0.55)
  assert.equal(kept.perGroupPerMinute, 2)
})

await test('withInfinityAnchors：文件锚点覆盖配置；空数组保持配置', () => {
  const base = resolveInfinityConfig({ infinity: { vector: { anchors: ['配置锚点'] } } }).config
  assert.deepEqual(withInfinityAnchors(base, ['运行时锚点1', '运行时锚点2']).vector.anchors, ['运行时锚点1', '运行时锚点2'])
  assert.deepEqual(withInfinityAnchors(base, []).vector.anchors, ['配置锚点'])
})

console.log('== 2. 余弦 / LRU / 向量服务（mock HTTP，不碰真实 8090） ==')

await test('cosineSimilarity：同向=1、正交=0、长度不符=0、零向量=0', () => {
  assert.equal(Math.round(cosineSimilarity([1, 2, 3], [1, 2, 3]) * 1000) / 1000, 1)
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0)
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0)
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0)
  assert.equal(cosineSimilarity(null, [1]), 0)
})

await test('createLruCache：命中移动、容量淘汰最旧', () => {
  const cache = createLruCache(2)
  cache.set('a', 1)
  cache.set('b', 2)
  assert.equal(cache.get('a'), 1, '命中 a')
  cache.set('c', 3) // 淘汰最旧的 b
  assert.equal(cache.size(), 2)
  assert.equal(cache.has('b'), false)
  assert.equal(cache.has('a'), true)
  assert.equal(cache.has('c'), true)
})

await test('scorer：warmup 一次批量 embed 锚点 → health=up / anchors=3', async () => {
  const server = await startEmbedServer()
  try {
    const scorer = createVectorScorer({ config: vectorConfigOf(server.url) })
    const warm = await scorer.warmup()
    assert.equal(warm.ok, true)
    assert.equal(warm.count, 3)
    assert.equal(server.state.requests, 1, '锚点应一次批量请求')
    assert.equal(server.state.batchSizes[0], 3)
    const health = scorer.health()
    assert.equal(health.state, 'up')
    assert.equal(health.anchors, 3)
  } finally {
    await server.close()
  }
})

await test('scorer：score 近锚点 > threshold 命中，topAnchor 正确', async () => {
  const server = await startEmbedServer()
  try {
    const scorer = createVectorScorer({ config: vectorConfigOf(server.url) })
    await scorer.warmup()
    const result = await scorer.score('A近')
    assert.equal(result.ok, true)
    assert.equal(result.matched, true)
    assert.equal(result.topAnchor, 'A句')
    assert.ok(result.score > 0.9, `score 应接近 1，实际 ${result.score}`)
    assert.equal(server.state.requests, 2, 'warmup + 1 条消息')
  } finally {
    await server.close()
  }
})

await test('scorer：threshold=0.9 时 [1,1,0] 不命中；threshold=0.3 时命中（阈值边界实际生效）', async () => {
  const server = await startEmbedServer()
  try {
    const high = createVectorScorer({ config: vectorConfigOf(server.url, { threshold: 0.9 }) })
    await high.warmup()
    const miss = await high.score('A远B远')
    assert.equal(miss.ok, true)
    assert.equal(miss.matched, false)
    assert.ok(miss.score < 0.9)
    const low = createVectorScorer({ config: vectorConfigOf(server.url, { threshold: 0.3 }) })
    await low.warmup()
    assert.equal((await low.score('A远B远')).matched, true)
  } finally {
    await server.close()
  }
})

await test('scorer：同文本第二次走 LRU（不再请求、cached=true）', async () => {
  const server = await startEmbedServer()
  try {
    const scorer = createVectorScorer({ config: vectorConfigOf(server.url) })
    await scorer.warmup()
    const first = await scorer.score('A近')
    const second = await scorer.score('A近')
    assert.equal(first.cached, false)
    assert.equal(second.cached, true)
    assert.equal(server.state.requests, 2, 'warmup + 首次消息；第二次命中缓存')
    assert.equal(second.score, first.score)
  } finally {
    await server.close()
  }
})

await test('scorer：超时（AbortController）→ degraded + health=down', async () => {
  const timeoutFetch = (url, options) => new Promise((resolve, reject) => {
    if (options?.signal) {
      options.signal.addEventListener('abort', () => reject(new Error('The operation was aborted')))
    }
  })
  const scorer = createVectorScorer({
    config: vectorConfigOf('http://127.0.0.1:9', { timeoutMs: 50 }),
    fetchImpl: timeoutFetch,
  })
  const warm = await scorer.warmup()
  assert.equal(warm.ok, false)
  assert.ok(String(warm.error).includes('abort'), `error 应含 abort，实际 ${warm.error}`)
  assert.equal(scorer.health().state, 'down')
  const result = await scorer.score('在吗')
  assert.equal(result.ok, false)
  assert.equal(result.degraded, true)
})

await test('scorer：HTTP 500 → degraded；30s 内快速回退不再打网络，退避后才重试', async () => {
  const server = await startEmbedServer({ status: 500 })
  let clockNow = 1_000_000
  try {
    const scorer = createVectorScorer({ config: vectorConfigOf(server.url), now: () => clockNow })
    const warm = await scorer.warmup()
    assert.equal(warm.ok, false)
    assert.equal(server.state.requests, 1, 'warmup 应尝试一次')
    const first = await scorer.score('在吗')
    assert.equal(first.degraded, true)
    assert.equal(server.state.requests, 1, '刚失败过：30s 退避期内直接降级，不再白等网络')
    clockNow += 31_000
    const retried = await scorer.score('在吗')
    assert.equal(retried.degraded, true)
    assert.ok(server.state.requests > 1, '退避结束后应重试一次')
    assert.equal(scorer.health().state, 'down')
  } finally {
    await server.close()
  }
})

await test('scorer：200 但响应结构不对 → degraded（bad_response）', async () => {
  const server = await startEmbedServer({ badShape: true })
  try {
    const scorer = createVectorScorer({ config: vectorConfigOf(server.url) })
    const warm = await scorer.warmup()
    assert.equal(warm.ok, false)
    assert.ok(String(warm.error).includes('bad_response'), warm.error)
    const result = await scorer.score('A近')
    assert.equal(result.degraded, true)
  } finally {
    await server.close()
  }
})

console.log('== 3. 闸门（vector / hybrid / 降级 / 限速冷却 / 关闭） ==')

function gateWith({ mode = 'vector', scorer = null, config = {}, enabled = true, onVectorFallback = null } = {}) {
  const clock = fakeClock()
  const gate = createFreeSpeakGate({
    config: { ...INFINITY_DEFAULTS, enabled, mode, p: 0, ...config },
    getScorer: () => scorer,
    onVectorFallback,
    now: clock.now,
    random: () => 0.99,
  })
  return { gate, clock }
}

await test('vector：相似度命中 → speak=true / reason=vector / 透传 score+topAnchor', async () => {
  const scorer = fakeScorer()
  const { gate } = gateWith({ scorer })
  const decision = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '高相似消息' })
  assert.equal(scorer.calls.n, 1)
  assert.equal(decision.speak, true)
  assert.equal(decision.reason, 'vector')
  assert.equal(decision.score, 0.8)
  assert.equal(decision.threshold, 0.55)
  assert.equal(decision.topAnchor, '大肥鱼')
  assert.equal(decision.fallback, false)
})

await test('vector：相似度不够但含关键词 → 关键词兜底接话（v0.3.9 起）', async () => {
  const scorer = fakeScorer()
  const { gate } = gateWith({ scorer })
  const decision = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '本鱼在吗' })
  assert.equal(decision.speak, true)
  assert.equal(decision.reason, 'vector_keyword_boost')
  assert.equal(decision.matched, true)
})

await test('vector：相似度不够且不含关键词 → 不接话', async () => {
  const scorer = fakeScorer()
  const { gate } = gateWith({ scorer })
  const decision = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '今天天气不错' })
  assert.equal(decision.speak, false)
  assert.equal(decision.reason, 'vector_below_threshold')
  assert.equal(decision.matched, false)
})

await test('hybrid：关键词命中直接说话，不调用向量服务', async () => {
  const scorer = fakeScorer()
  const { gate } = gateWith({ mode: 'hybrid', scorer })
  const decision = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '本鱼在吗' })
  assert.equal(decision.speak, true)
  assert.equal(decision.reason, 'keyword')
  assert.equal(scorer.calls.n, 0, 'hybrid 关键词命中不该打 8090')
})

await test('hybrid：关键词没中 + 向量命中 → 接话（reason=vector）', async () => {
  const scorer = fakeScorer()
  const { gate } = gateWith({ mode: 'hybrid', scorer })
  const decision = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '高相似但不含关键词' })
  assert.equal(scorer.calls.n, 1)
  assert.equal(decision.speak, true)
  assert.equal(decision.reason, 'vector')
})

await test('降级：向量服务挂掉 → 退回 keyword（关键词命中仍说话，fallback=true + 回调）', async () => {
  const scorer = fakeScorer({ ok: false, error: 'connect ECONNREFUSED' })
  const fallbacks = []
  const { gate } = gateWith({ scorer, onVectorFallback: (info) => fallbacks.push(info) })
  const hit = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '本鱼在吗' })
  assert.equal(hit.speak, true)
  assert.equal(hit.reason, 'keyword')
  assert.equal(hit.fallback, true)
  assert.ok(String(hit.fallbackReason).includes('ECONNREFUSED'))
  assert.equal(fallbacks.length, 1)
  const miss = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U2', text: '今天天气不错' })
  assert.equal(miss.speak, false, 'p=0 时回退关键词也不该说话')
  assert.equal(miss.reason, 'not_selected')
})

await test('限速：vector 模式仍受每群每分钟次数限制（第三次 group_rate_limit）', async () => {
  const scorer = fakeScorer()
  const { gate } = gateWith({ scorer, config: { perGroupPerMinute: 2, memberCooldownMs: 0 } })
  const first = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '高1' })
  assert.equal(first.speak, true)
  gate.commit({ groupOpenid: 'G', memberOpenid: 'U1' })
  const second = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U2', text: '高2' })
  assert.equal(second.speak, true)
  gate.commit({ groupOpenid: 'G', memberOpenid: 'U2' })
  const third = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U3', text: '高3' })
  assert.equal(third.speak, false)
  assert.equal(third.reason, 'group_rate_limit')
})

await test('冷却：vector 模式仍受同成员冷却限制（默认 60s，冷却期内 member_cooldown）', async () => {
  const scorer = fakeScorer()
  const { gate, clock } = gateWith({ scorer, config: { perGroupPerMinute: 10 } })
  const first = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '高1' })
  assert.equal(first.speak, true)
  gate.commit({ groupOpenid: 'G', memberOpenid: 'U1' })
  const again = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '高2' })
  assert.equal(again.speak, false)
  assert.equal(again.reason, 'member_cooldown')
  clock.advance(60_001)
  const recover = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '高3' })
  assert.equal(recover.speak, true)
})

await test('关闭：infinity off 时 decideAsync 直接 disabled，且完全不调用向量服务', async () => {
  const scorer = fakeScorer()
  const { gate } = gateWith({ scorer, enabled: false })
  const decision = await gate.decideAsync({ groupOpenid: 'G', memberOpenid: 'U1', text: '高相似' })
  assert.equal(decision.speak, false)
  assert.equal(decision.reason, 'disabled')
  assert.equal(scorer.calls.n, 0)
})

await test('decide 同步版：vector 模式返回 vector_required；keyword 模式行为不变', async () => {
  const scorer = fakeScorer()
  const vectorGate = gateWith({ scorer }).gate
  assert.equal(vectorGate.decide({ groupOpenid: 'G', memberOpenid: 'U1', text: '本鱼' }).reason, 'vector_required')
  const keywordGate = gateWith({ mode: 'keyword', scorer: null }).gate
  assert.equal(keywordGate.decide({ groupOpenid: 'G', memberOpenid: 'U1', text: '本鱼在吗' }).reason, 'keyword')
})

console.log('== 4. status 文案 / /infinity 子指令（owner 权限 + 边界） ==')

await test('formatInfinityStatus：mode/threshold/anchors/cooldown/向量服务 一行看全', () => {
  const config = resolveInfinityConfig({
    infinity: { mode: 'vector', perGroupPerMinute: 3, memberCooldownMs: 90000, vector: { threshold: 0.6, anchors: ['a', 'b', 'c'] } },
  }).config
  const up = formatInfinityStatus({ enabled: true, route: 'cloud', config, turns: Infinity, vectorHealth: { state: 'up' } })
  assert.ok(up.includes('mode=vector'), up)
  assert.ok(up.includes('threshold=0.6'), up)
  assert.ok(up.includes('anchors=3'), up)
  assert.ok(up.includes('cooldown=每群3次每分·每人90秒'), up)
  assert.ok(up.includes('向量服务=up'), up)
  const down = formatInfinityStatus({ enabled: true, route: 'cloud', config, turns: Infinity, vectorHealth: { state: 'down' } })
  assert.ok(down.includes('向量服务=down'), down)
  assert.ok(down.includes('回退 keyword'), down)
  const keyword = formatInfinityStatus({
    enabled: true, route: 'cloud',
    config: resolveInfinityConfig({ infinity: { mode: 'keyword' } }).config,
    turns: Infinity,
  })
  assert.ok(keyword.includes('向量服务=未使用'), keyword)
  assert.equal(formatInfinityCooldown({ perGroupPerMinute: 2, memberCooldownMs: 60000 }), '每群2次每分·每人60秒')
})

function infinityCtx({ text = '/infinity', channel = 'c2c', isOwner = true, isAllowed = true, isGroupAdmin = false, deps = {} } = {}) {
  return {
    text,
    parsed: parseCommand(text),
    openid: 'OWNER_A',
    channel,
    groupOpenid: channel === 'group' ? 'GROUP_A' : '',
    contextKey: channel === 'group' ? 'group:GROUP_A:OWNER_A' : 'OWNER_A',
    runtime: {},
    auth: { isOwner, isAllowed, isGroupAdmin, claimEnabled: false, canBootstrapOwner: false },
    deps: { redact: (value) => value, logEvent: () => {}, ...deps },
  }
}

function makeTuningDeps() {
  const calls = { cooldown: [], threshold: [], mode: [], add: [], del: [] }
  const deps = {
    infinityStatus: () => 'infinity=on（mock 状态）',
    infinitySetEnabled: () => ({ ok: true }),
    infinitySetCooldown: (perMinute, seconds) => {
      calls.cooldown.push([perMinute, seconds])
      return { ok: true, saved: true, perGroupPerMinute: perMinute, memberCooldownSec: seconds }
    },
    infinitySetThreshold: (value) => {
      calls.threshold.push(value)
      return { ok: true, saved: true, threshold: value }
    },
    infinitySetMode: (value) => {
      calls.mode.push(value)
      return { ok: true, saved: true, mode: value }
    },
    infinityAnchorsList: () => '1. 大肥鱼\n2. 在吗',
    infinityAnchorsAdd: (text) => {
      calls.add.push(text)
      return { ok: true, saved: true, index: 3, count: 3, text }
    },
    infinityAnchorsDel: (index) => {
      calls.del.push(index)
      return { ok: true, saved: true, index: Number(index), removed: '在吗', count: 2 }
    },
  }
  return { deps, calls }
}

await test('/infinity cooldown：正常写入回执；21 / -1 越界报错且不调用 setter', async () => {
  assert.equal(COMMANDS_VERSION, '1.15.0')
  const ok = makeTuningDeps()
  const result = await handleCommand(infinityCtx({ text: '/infinity cooldown 3 120', deps: ok.deps }))
  assert.deepEqual(ok.calls.cooldown, [[3, 120]])
  assert.ok(result.reply.includes('每群3次每分·每人120秒'), result.reply)
  assert.ok(result.reply.includes('下一条消息生效'), result.reply)

  const over = makeTuningDeps()
  const bad = await handleCommand(infinityCtx({ text: '/infinity cooldown 21 60', deps: over.deps }))
  assert.ok(bad.reply.includes('冷却未改'), bad.reply)
  assert.ok(bad.reply.includes('0~20'), bad.reply)
  assert.deepEqual(over.calls.cooldown, [])

  const negative = makeTuningDeps()
  const minus = await handleCommand(infinityCtx({ text: '/infinity cooldown -1 0', deps: negative.deps }))
  assert.ok(minus.reply.includes('冷却未改'))
  assert.deepEqual(negative.calls.cooldown, [])

  const badSec = makeTuningDeps()
  const seconds = await handleCommand(infinityCtx({ text: '/infinity cooldown 2 3601', deps: badSec.deps }))
  assert.ok(seconds.reply.includes('冷却未改'))
  assert.deepEqual(badSec.calls.cooldown, [])
})

await test('/infinity threshold：0.9 边界可写；0.91 / 0.29 报错且不改', async () => {
  const ok = makeTuningDeps()
  const high = await handleCommand(infinityCtx({ text: '/infinity threshold 0.9', deps: ok.deps }))
  assert.deepEqual(ok.calls.threshold, [0.9])
  assert.ok(high.reply.includes('threshold=0.9'), high.reply)
  for (const bad of ['0.91', '0.29', 'abc']) {
    const harness = makeTuningDeps()
    const result = await handleCommand(infinityCtx({ text: `/infinity threshold ${bad}`, deps: harness.deps }))
    assert.ok(result.reply.includes('阈值未改'), result.reply)
    assert.deepEqual(harness.calls.threshold, [])
  }
})

await test('/infinity mode：vector/keyword/hybrid 可写；非法值报错且不改', async () => {
  for (const mode of ['vector', 'keyword', 'hybrid']) {
    const harness = makeTuningDeps()
    const result = await handleCommand(infinityCtx({ text: `/infinity mode ${mode}`, deps: harness.deps }))
    assert.deepEqual(harness.calls.mode, [mode])
    assert.ok(result.reply.includes(`mode=${mode}`), result.reply)
  }
  const bad = makeTuningDeps()
  const result = await handleCommand(infinityCtx({ text: '/infinity mode magic', deps: bad.deps }))
  assert.ok(result.reply.includes('模式未改'), result.reply)
  assert.deepEqual(bad.calls.mode, [])
})

await test('/infinity anchors：list/add/del 分派到 deps；add 空文本报用法', async () => {
  const harness = makeTuningDeps()
  const list = await handleCommand(infinityCtx({ text: '/infinity anchors list', deps: harness.deps }))
  assert.ok(list.reply.includes('大肥鱼'), list.reply)
  const add = await handleCommand(infinityCtx({ text: '/infinity anchors add 大肥鱼是谁', deps: harness.deps }))
  assert.deepEqual(harness.calls.add, ['大肥鱼是谁'])
  assert.ok(add.reply.includes('已添加锚点 #3'), add.reply)
  const del = await handleCommand(infinityCtx({ text: '/infinity anchors del 2', deps: harness.deps }))
  assert.deepEqual(harness.calls.del, ['2'])
  assert.ok(del.reply.includes('已删除锚点 #2'), del.reply)
  const empty = await handleCommand(infinityCtx({ text: '/infinity anchors add', deps: harness.deps }))
  assert.ok(empty.reply.includes('用法：/infinity anchors add'), empty.reply)
  assert.deepEqual(harness.calls.add, ['大肥鱼是谁'])
})

await test('权限：调参仅 bot owner（私聊非 owner 拒绝；群内群管理员也拒绝；status 仍只读）', async () => {
  const harness = makeTuningDeps()
  const denied = await handleCommand(infinityCtx({
    text: '/infinity cooldown 2 60', isOwner: false, isAllowed: false, deps: harness.deps,
  }))
  assert.equal(denied.reply, DENY_REPLY)
  assert.equal(denied.denied, true)
  assert.deepEqual(harness.calls.cooldown, [])

  // allowedOpenIds（Bot 管理员）也不等于 owner：能过外层 owner 门，但调参仍被拒。
  const allowed = await handleCommand(infinityCtx({
    text: '/infinity threshold 0.6', isOwner: false, deps: harness.deps,
  }))
  assert.equal(allowed.reply, DENY_REPLY)
  assert.deepEqual(harness.calls.threshold, [])

  const groupAdmin = await handleCommand(infinityCtx({
    text: '/infinity threshold 0.6', channel: 'group', isOwner: false, isGroupAdmin: true, deps: harness.deps,
  }))
  assert.equal(groupAdmin.reply, GROUP_DENY_REPLY)
  assert.deepEqual(harness.calls.threshold, [])

  const readOnly = await handleCommand(infinityCtx({ text: '/infinity status', isOwner: false, deps: harness.deps }))
  assert.ok(readOnly.reply.includes('infinity=on'), readOnly.reply)
})

await test('回归：/infinity on|off 仍可群管理级；非法参数仍回旧用法串', async () => {
  const harness = makeTuningDeps()
  const on = await handleCommand(infinityCtx({ text: '/infinity on', channel: 'group', isOwner: false, isGroupAdmin: true, deps: harness.deps }))
  assert.ok(on.reply.includes('infinity=on'), on.reply)
  const bad = await handleCommand(infinityCtx({ text: '/infinity 乱写', deps: harness.deps }))
  assert.ok(bad.reply.includes('用法：/infinity on|off|status'), bad.reply)
})

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
console.log('')
if (failed > 0) {
  console.log(`FAILED ${failed} / ${caseNo}`)
  for (const item of failures) console.log(` - ${item}`)
  process.exitCode = 1
} else {
  console.log(`ALL PASS：${passed} 条（零真实 8090 依赖）`)
}
