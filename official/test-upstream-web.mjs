#!/usr/bin/env node
// QQ 官方机器人 · 云端 API 原生联网离线自测（全 mock：不联网、不写生产 state、不启停进程）。
// 运行：node official\test-upstream-web.mjs
// 覆盖（>=8 条）：
//   - nativeWeb 配置归一 / 开关（enabled=false 回滚旧 8083 本地联网）；
//   - /web 三态 → 请求头：云端恒定 x-kb-web: off；on 强制搜索、auto 新鲜度启发式、off 禁网；
//   - DeepSeek Search API 请求体/鉴权/结果解析；结果注入到最后一条 user 之前；
//   - 搜索失败：fallbackToLocalWeb=true → force（回退本地）+ 提示；false → 不联网；
//   - 回归：kbControlHeaders / webHeaderForMode 旧语义保留（回滚开关可见）。
import assert from 'node:assert/strict'

import {
  DEFAULTS,
  NATIVE_WEB_DEFAULTS,
  buildNativeWebRefBlock,
  extractNativeSearchQuery,
  injectNativeWebRefs,
  kbControlHeaders,
  nativeWebModeFromHeaders,
  prepareNativeWeb,
  resolveNativeWebConfig,
  searchNativeWeb,
  shouldNativeSearch,
  validateConfig,
} from './bridge.mjs'
import {
  COMMANDS,
  WEB_MODES,
  formatHelp,
  handleCommand,
  normalizeWebMode,
  parseCommand,
  webHeaderForMode,
} from './commands.mjs'

let caseNo = 0
let passed = 0
let failed = 0

async function test(name, fn) {
  caseNo += 1
  const label = `[${String(caseNo).padStart(2, '0')}] ${name}`
  try {
    await fn()
    passed += 1
    console.log(`PASS ${label}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${label}\n     ${error?.stack || error}`)
  }
}

const OLD_ENV = process.env.DEEPSEEK_API_KEY
process.env.DEEPSEEK_API_KEY = 'sk-test-upstream-web'

const SOURCE = {
  nativeWeb: {
    enabled: true,
    endpoint: 'https://api.deepseek.com/v1/tools/search',
    count: 3,
    needContent: false,
    maxCharsPerResult: 200,
    totalChars: 800,
    timeoutMs: 5000,
    fallbackToLocalWeb: false,
  },
}

const RESULTS = [
  {
    title: 'OpenAI 发布新模型',
    url: 'https://example.com/a',
    summary: '2026年10月23日，OpenAI 发布新模型，支持更长上下文。',
    date: '2026-10-23T01:00:00+00:00',
    site_name: '示例新闻',
    rerank_score: 2.5,
  },
  {
    title: '国内大模型降价',
    url: 'https://example.com/b',
    summary: '10月23日，多家国内厂商宣布降价。',
    date: '2026-10-23T02:00:00+00:00',
    site_name: '示例科技',
  },
]

function searchFetch(results = RESULTS) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options, body: JSON.parse(options.body || '{}') })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ results }),
    }
  }
  return { calls, fetchImpl }
}

function failingFetch(message = 'mock search 500') {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options })
    return {
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ error: { message } }),
    }
  }
  return { calls, fetchImpl }
}

console.log('== 1. 配置归一与 /web 三态 ==')

await test('resolveNativeWebConfig：默认开、DeepSeek Search API、5 条/2000 字；非法值回落', () => {
  const cfg = resolveNativeWebConfig({})
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.endpoint, 'https://api.deepseek.com/v1/tools/search')
  assert.equal(cfg.count, 5)
  assert.equal(cfg.fallbackToLocalWeb, false)
  const bad = resolveNativeWebConfig({
    nativeWeb: {
      enabled: false,
      endpoint: 'ftp://x',
      count: 999,
      totalChars: 1,
      timeoutMs: 10,
      fallbackToLocalWeb: 'yes',
    },
  })
  assert.equal(bad.enabled, false)
  assert.equal(bad.endpoint, NATIVE_WEB_DEFAULTS.endpoint)
  assert.equal(bad.count, 50)
  assert.equal(bad.totalChars, 400)
  assert.equal(bad.timeoutMs, 3000)
  assert.equal(bad.fallbackToLocalWeb, false)
})

await test('nativeWebModeFromHeaders：force/on → on；off → off；缺失/auto → auto', () => {
  assert.equal(nativeWebModeFromHeaders({ 'x-kb-web': 'force' }), 'on')
  assert.equal(nativeWebModeFromHeaders({ 'x-kb-web': 'off' }), 'off')
  assert.equal(nativeWebModeFromHeaders({}), 'auto')
  assert.equal(nativeWebModeFromHeaders({ 'x-kb-web': 'auto' }), 'auto')
})

await test('shouldNativeSearch：on 强制；auto 只认强时效词；off/禁用不搜', () => {
  assert.deepEqual(shouldNativeSearch({ mode: 'on', query: '你好' }), { search: true, reason: 'header-force' })
  const fresh = shouldNativeSearch({ mode: 'auto', query: '今天有什么AI新闻' })
  assert.equal(fresh.search, true)
  assert.equal(fresh.reason, 'fresh-intent')
  assert.equal(shouldNativeSearch({ mode: 'auto', query: '帮我写一首诗' }).search, false)
  assert.equal(shouldNativeSearch({ mode: 'off', query: '今天新闻' }).search, false)
  assert.equal(shouldNativeSearch({ mode: 'on', query: '今天新闻', config: { ...NATIVE_WEB_DEFAULTS, enabled: false } }).search, false)
})

await test('/web 指令：on/auto/off 回执与旧 x-kb-web 文案保留；帮助含三态', async () => {
  const runtime = { web: null, kb: true }
  const persist = []
  const ctx = {
    text: '/web on',
    parsed: parseCommand('/web on'),
    openid: 'USER_A',
    channel: 'c2c',
    runtime,
    auth: { isOwner: false, isAllowed: false },
    deps: {
      status: () => ({ webMode: normalizeWebMode(runtime.web), kb: true, kbForward: true }),
      persistRuntime: () => { persist.push(runtime.web); return true },
      logEvent: () => {},
      redact: (value) => value,
    },
  }
  const on = await handleCommand(ctx)
  assert.ok(on.reply.includes('x-kb-web: force'), on.reply)
  assert.equal(runtime.web, true)
  ctx.text = '/web off'
  ctx.parsed = parseCommand('/web off')
  const off = await handleCommand(ctx)
  assert.ok(off.reply.includes('x-kb-web: off'), off.reply)
  ctx.text = '/web auto'
  ctx.parsed = parseCommand('/web auto')
  const auto = await handleCommand(ctx)
  assert.ok(auto.reply.includes('web=auto'), auto.reply)
  assert.equal(persist.length, 3)
  const help = formatHelp({ isOwner: true, isGroup: false })
  assert.ok(help.includes('/web on|auto|off'), help)
  assert.deepEqual([...WEB_MODES], ['on', 'auto', 'off'])
  assert.equal(webHeaderForMode('on'), 'force')
  assert.deepEqual(kbControlHeaders({ web: 'on', kb: true }), { 'x-kb-web': 'force' })
  assert.equal(COMMANDS.find((item) => item.name === 'web').desc.includes('8083'), true)
})

console.log('== 2. 搜索与结果注入（mock Search API） ==')

await test('searchNativeWeb：POST /v1/tools/search，Bearer 鉴权，请求体 count/need_content 正确', async () => {
  const { calls, fetchImpl } = searchFetch()
  const out = await searchNativeWeb({ query: '今天AI新闻', config: resolveNativeWebConfig(SOURCE), apiKey: 'sk-test', fetchImpl })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/search')
  assert.equal(calls[0].options.headers.authorization, 'Bearer sk-test')
  assert.equal(calls[0].body.query, '今天AI新闻')
  assert.equal(calls[0].body.count, 3)
  assert.equal(calls[0].body.need_content, false)
  assert.equal(out.results.length, 2)
  assert.equal(out.status, 200)
})

await test('buildNativeWebRefBlock：含抓取时间、来源、日期、链接与总字数上限', () => {
  const block = buildNativeWebRefBlock(RESULTS, { now: Date.parse('2026-10-23T04:00:00Z'), config: resolveNativeWebConfig(SOURCE) })
  assert.ok(block.includes('2026-10-23 12:00'), block)
  assert.ok(block.includes('示例新闻'))
  assert.ok(block.includes('2026-10-23'))
  assert.ok(block.includes('https://example.com/a'))
  assert.ok(block.includes('不要编造'))
  const long = Array.from({ length: 20 }, (_, i) => ({
    title: `标题${i}`,
    summary: '很长的摘要'.repeat(100),
    date: '2026-10-23T00:00:00Z',
    site_name: '站点',
    url: `https://example.com/${i}`,
  }))
  const capped = buildNativeWebRefBlock(long, { now: Date.now(), config: { ...resolveNativeWebConfig(SOURCE), totalChars: 600 } })
  assert.ok(capped.length < 1400, `块过长：${capped.length}`)
})

await test('extractNativeSearchQuery：取最后一条 user，去「用户：」前缀与 @ 提及', () => {
  assert.equal(extractNativeSearchQuery([
    { role: 'user', content: '用户：旧问题' },
    { role: 'assistant', content: '旧回答' },
    { role: 'user', content: '用户：今天有什么AI新闻？ <@!123>' },
  ]), '今天有什么AI新闻？')
  const multimodal = extractNativeSearchQuery([{
    role: 'user',
    content: [{ type: 'text', text: '用户：最近AI有什么进展' }, { type: 'image_url', image_url: { url: 'data:x' } }],
  }])
  assert.equal(multimodal, '最近AI有什么进展')
})

await test('injectNativeWebRefs：作为独立 user 消息插到最后一条 user 之前（8083 会丢 system）', () => {
  const messages = [
    { role: 'assistant', content: '旧回答' },
    { role: 'user', content: '用户：今天新闻' },
  ]
  const out = injectNativeWebRefs(messages, '【联网资料】x')
  assert.equal(out.length, 3)
  assert.equal(out[1].content, '【联网资料】x')
  assert.equal(out[2].content, '用户：今天新闻')
  assert.equal(injectNativeWebRefs(messages, ''), messages)
})

console.log('== 3. prepareNativeWeb：请求头 / 注入 / 失败降级 ==')

await test('prepareNativeWeb on：8083 恒定 x-kb-web: off + 注入结果 + web_native_search 日志', async () => {
  const { calls, fetchImpl } = searchFetch()
  const logs = []
  const out = await prepareNativeWeb({
    messages: [{ role: 'user', content: '用户：今天有什么AI新闻？' }],
    source: SOURCE,
    controlHeaders: { 'x-kb-web': 'force' },
    requestId: 't1',
    log: (level, event, fields) => logs.push({ level, event, fields }),
    fetchImpl,
    now: Date.parse('2026-10-23T04:00:00Z'),
  })
  assert.equal(out.searched, true)
  assert.equal(out.controlHeaders['x-kb-web'], 'off')
  assert.equal(out.messages.length, 2)
  assert.ok(out.messages[0].content.includes('联网搜索结果'))
  assert.ok(out.messages[0].content.includes('OpenAI 发布新模型'))
  assert.equal(calls.length, 1)
  const log = logs.find((item) => item.event === 'web_native_search')
  assert.ok(log)
  assert.equal(log.fields.results, 2)
  assert.equal(typeof log.fields.ms, 'number')
})

await test('prepareNativeWeb off：不搜索、x-kb-web: off、不注入', async () => {
  const { calls, fetchImpl } = searchFetch()
  const messages = [{ role: 'user', content: '用户：今天有什么AI新闻？' }]
  const out = await prepareNativeWeb({
    messages,
    source: SOURCE,
    controlHeaders: { 'x-kb-web': 'off' },
    log: () => {},
    fetchImpl,
  })
  assert.equal(out.searched, false)
  assert.equal(out.controlHeaders['x-kb-web'], 'off')
  assert.equal(out.messages, messages)
  assert.equal(calls.length, 0)
})

await test('prepareNativeWeb auto：新鲜度问题搜索，普通问题不搜', async () => {
  const fresh = searchFetch()
  const a = await prepareNativeWeb({
    messages: [{ role: 'user', content: '用户：今天有什么AI新闻？' }],
    source: SOURCE,
    controlHeaders: {},
    log: () => {},
    fetchImpl: fresh.fetchImpl,
  })
  assert.equal(a.searched, true)
  assert.equal(fresh.calls.length, 1)

  const plain = searchFetch()
  const b = await prepareNativeWeb({
    messages: [{ role: 'user', content: '用户：帮我写一首诗' }],
    source: SOURCE,
    controlHeaders: {},
    log: () => {},
    fetchImpl: plain.fetchImpl,
  })
  assert.equal(b.searched, false)
  assert.equal(b.reason, 'no-strong-intent')
  assert.equal(plain.calls.length, 0)
})

await test('prepareNativeWeb 搜索失败 + fallbackToLocalWeb=true → 回退 x-kb-web: force 并提示', async () => {
  const { calls, fetchImpl } = failingFetch()
  const logs = []
  const out = await prepareNativeWeb({
    messages: [{ role: 'user', content: '用户：今天有什么AI新闻？' }],
    source: { nativeWeb: { ...SOURCE.nativeWeb, fallbackToLocalWeb: true } },
    controlHeaders: { 'x-kb-web': 'force' },
    requestId: 't2',
    log: (level, event, fields) => logs.push({ level, event, fields }),
    fetchImpl,
  })
  assert.equal(calls.length, 1)
  assert.equal(out.searched, false)
  assert.equal(out.fallbackLocal, true)
  assert.equal(out.controlHeaders['x-kb-web'], 'force')
  assert.ok(out.notice.includes('回退本地搜索'), out.notice)
  const log = logs.find((item) => item.event === 'web_native_search_failed')
  assert.ok(log)
  assert.equal(log.fields.fallbackLocal, true)
})

await test('prepareNativeWeb 搜索失败 + fallbackToLocalWeb=false → 保持 off、不联网、提示', async () => {
  const { fetchImpl } = failingFetch()
  const out = await prepareNativeWeb({
    messages: [{ role: 'user', content: '用户：今天有什么AI新闻？' }],
    source: SOURCE,
    controlHeaders: { 'x-kb-web': 'force' },
    log: () => {},
    fetchImpl,
  })
  assert.equal(out.searched, false)
  assert.equal(out.fallbackLocal, false)
  assert.equal(out.controlHeaders['x-kb-web'], 'off')
  assert.ok(out.notice.includes('未联网'), out.notice)
})

await test('nativeWeb.enabled=false：完全不改请求头（回滚到 8083 本地联网）', async () => {
  const { calls, fetchImpl } = searchFetch()
  const out = await prepareNativeWeb({
    messages: [{ role: 'user', content: '用户：今天有什么AI新闻？' }],
    source: { nativeWeb: { enabled: false } },
    controlHeaders: { 'x-kb-web': 'force' },
    log: () => {},
    fetchImpl,
  })
  assert.equal(out.enabled, false)
  assert.equal(out.searched, false)
  assert.equal(out.controlHeaders['x-kb-web'], 'force')
  assert.equal(calls.length, 0)
})

await test('validateConfig：nativeWeb 非法字段能被识别', () => {
  const source = {
    ...DEFAULTS,
    intents: ['C2C_MESSAGE_CREATE'],
    nativeWeb: { enabled: 'yes', endpoint: 'ftp://x', count: 0, totalChars: 1, timeoutMs: 10, fallbackToLocalWeb: 'yes', autoKeywords: 'x' },
  }
  const persona = { ok: true, text: '仅私聊 不站队 简体 不复述', chars: 20, limit: 6000 }
  const { problems } = validateConfig(source, persona)
  for (const key of ['nativeWeb.enabled', 'nativeWeb.endpoint', 'nativeWeb.count', 'nativeWeb.totalChars', 'nativeWeb.timeoutMs', 'nativeWeb.fallbackToLocalWeb', 'nativeWeb.autoKeywords']) {
    assert.ok(problems.some((item) => item.includes(key)), `缺少 ${key} 报错：${problems.join(' | ')}`)
  }
})

// 收尾
if (OLD_ENV === undefined) delete process.env.DEEPSEEK_API_KEY
else process.env.DEEPSEEK_API_KEY = OLD_ENV

console.log(`\n结果：${failed === 0 ? 'PASS' : 'FAIL'}（通过 ${passed} / 失败 ${failed} / 共 ${caseNo}）`)
if (failed > 0) process.exit(1)
