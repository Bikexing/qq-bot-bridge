#!/usr/bin/env node
// 网页触发规则 + SSRF 内网黑名单 自测（全 mock：不联网、不发 QQ 消息、不启停进程、不写生产 state）。
// 运行：node official\test-webtrigger.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖：
//   - extractUrls：http(s) 提取、尾部标点、去重、上限；
//   - 黑名单直连：127./10./172.16-31./192.168./169.254./100.64./0./224.+、localhost/*.local/*.internal/*.lan、[::1]/[fd00::]/[fe80::]、非 http(s) 协议——全部在发请求前拒绝（fetch 零调用）；
//   - DNS 解析到内网 → 拒绝（fail closed）；
//   - 重定向到内网 → 拒绝，且内网地址从未被请求（防绕过）；
//   - 重定向链放行 / 超跳数 / 非 2xx / 超大 / 超时 / HTML→文本；
//   - planWebFetch 触发规则：/web off、bare 路由、无 URL 不触发；
//   - buildUserContent：webHint 注入到最后一条 user 之前、裸路由不注入、空串不注入。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  RENDER_MIN_CHARS,
  WEBFETCH_DEFAULTS,
  WEBFETCH_RENDER_ENV,
  buildWebFetchBlock,
  checkUrl,
  extractUrls,
  fetchWebPage,
  htmlToText,
  isBlockedHostname,
  isPrivateIPv4,
  isPrivateIPv6,
  planWebFetch,
  renderFallbackEnabled,
  resolveWebFetchConfig,
} from './webfetch.mjs'
import { buildUserContent } from './bridge.mjs'

// playwright 是可选依赖（仅 JS 渲染回退用）。没装时跳过渲染相关用例，其余照常跑。
let RENDER_NAV_TIMEOUT_MS = 15000
let renderUrl = null
try {
  ({ RENDER_NAV_TIMEOUT_MS, renderUrl } = await import('./render/render.mjs'))
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
}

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
    console.log(`FAIL ${label}`)
    console.log(`     ${error?.stack?.split('\n').slice(0, 4).join('\n     ') || error}`)
  }
}

// ---------------------------------------------------------------------------
// mock fetch / mock DNS
// ---------------------------------------------------------------------------

function htmlResponse(html, { status = 200, headers = {} } = {}) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => map.get(String(name).toLowerCase()) ?? null },
    text: async () => html,
  }
}

function redirectResponse(location, status = 302) {
  return htmlResponse('', { status, headers: { location } })
}

/** routes: { [url]: () => response }；返回 { calls, fetchImpl }，calls 记录每次真实发出的请求。 */
function makeFetch(routes) {
  const calls = []
  const fetchImpl = async (url) => {
    const key = String(url)
    calls.push(key)
    const handler = routes[key]
    if (!handler) throw new Error(`unexpected fetch: ${key}`)
    return handler()
  }
  return { calls, fetchImpl }
}

function lookupReturning(addresses) {
  return async () => (Array.isArray(addresses) ? addresses.map((address) => ({ address })) : [{ address: addresses }])
}

const PUBLIC_IP = '93.184.216.34'

// ---------------------------------------------------------------------------
// 1. URL 提取
// ---------------------------------------------------------------------------

await test('extractUrls：提取 http/https 并去掉尾部标点', () => {
  const urls = extractUrls('看这个 https://example.com/a。备用 http://example.org/b,')
  assert.deepEqual(urls, ['https://example.com/a', 'http://example.org/b'])
})

await test('extractUrls：去重 + 最多 2 个', () => {
  const urls = extractUrls('https://example.com/a https://example.com/a https://example.com/b https://example.com/c')
  assert.deepEqual(urls, ['https://example.com/a', 'https://example.com/b'])
})

await test('extractUrls：无 URL 返回空数组', () => {
  assert.deepEqual(extractUrls('今天天气怎么样'), [])
  assert.deepEqual(extractUrls(''), [])
})

// ---------------------------------------------------------------------------
// 2. 黑名单：纯函数
// ---------------------------------------------------------------------------

await test('isPrivateIPv4：内网/保留段全命中', () => {
  for (const ip of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254',
    '172.16.0.9', '172.31.255.1', '192.0.0.1', '192.168.1.1', '198.18.0.1',
    '224.0.0.1', '255.255.255.255']) {
    assert.equal(isPrivateIPv4(ip), true, ip)
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1']) {
    assert.equal(isPrivateIPv4(ip), false, ip)
  }
})

await test('isPrivateIPv6：::1/fc00/fe80/ff00/映射v4 命中，公网 v6 放行', () => {
  for (const ip of ['::1', '::', 'fd00::1', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:192.168.0.1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateIPv6(ip), true, ip)
  }
  assert.equal(isPrivateIPv6('::ffff:8.8.8.8'), false)
  assert.equal(isPrivateIPv6('2606:4700:4700::1111'), false)
})

await test('isBlockedHostname：localhost 与内网后缀全命中，公网域名放行', () => {
  for (const host of ['localhost', 'foo.localhost', 'printer.local', 'svc.internal', 'db.intranet', 'nas.lan', 'router.home', 'app.corp', 'x.private']) {
    assert.equal(isBlockedHostname(host), true, host)
  }
  assert.equal(isBlockedHostname('example.com'), false)
  assert.equal(isBlockedHostname('127.0.0.1'), true)
  assert.equal(isBlockedHostname('[::1]'), true)
})

// ---------------------------------------------------------------------------
// 3. 黑名单：直连内网在发请求前拒绝（fetch 零调用）
// ---------------------------------------------------------------------------

await test('直连内网 IP/主机名：checkUrl 全部 blocked，fetch 从未被调用', async () => {
  const blocked = [
    'http://127.0.0.1/admin', 'http://10.1.2.3/', 'http://172.16.0.9/', 'http://172.31.255.1/',
    'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/',
    'http://0.0.0.0/', 'http://224.0.0.1/', 'http://localhost:8080/', 'http://foo.local/',
    'http://svc.internal/', 'http://[::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/',
    'ftp://example.com/file', 'file:///C:/Windows/System32/config/SAM',
  ]
  for (const url of blocked) {
    const verdict = await checkUrl(url)
    assert.equal(verdict.blocked, true, `${url} 应被拒绝，实际 ${JSON.stringify(verdict)}`)
  }
  // 走 fetchWebPage 全链路：确认 fetch 零调用（黑名单在请求发出前生效）。
  const { calls, fetchImpl } = makeFetch({})
  for (const url of blocked.slice(0, 8)) {
    const result = await fetchWebPage(url, { fetchImpl })
    assert.equal(result.ok, false, url)
    assert.equal(result.reason, 'blocked_internal', `${url} => ${result.reason}`)
  }
  assert.equal(calls.length, 0, `内网地址不应发出任何请求，实际 ${calls.length} 次`)
})

await test('公网 IP/域名放行并成功抓取', async () => {
  const { calls, fetchImpl } = makeFetch({
    [`http://${PUBLIC_IP}/page`]: () => htmlResponse('<html><head><title>公网页</title></head><body><p>hello <b>world</b></p></body></html>'),
  })
  const result = await fetchWebPage(`http://${PUBLIC_IP}/page`, { fetchImpl, lookupImpl: lookupReturning(PUBLIC_IP) })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.title, '公网页')
  assert.ok(result.text.includes('hello world'), result.text)
  assert.equal(calls.length, 1)
})

await test('DNS 解析到内网 → 拒绝（fail closed，fetch 零调用）', async () => {
  const { calls, fetchImpl } = makeFetch({})
  const result = await fetchWebPage('http://intranet.example.com/', { fetchImpl, lookupImpl: lookupReturning('10.0.0.5') })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'blocked_internal')
  assert.equal(result.detail, 'blocked_dns')
  assert.equal(calls.length, 0)
})

await test('DNS 失败 → 拒绝（fail closed）', async () => {
  const { calls, fetchImpl } = makeFetch({})
  const result = await fetchWebPage('http://no-such-host.example.com/', {
    fetchImpl,
    lookupImpl: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) },
  })
  assert.equal(result.ok, false)
  assert.equal(result.detail, 'dns_failed')
  assert.equal(calls.length, 0)
})

// ---------------------------------------------------------------------------
// 4. 重定向绕过：每一跳先过黑名单
// ---------------------------------------------------------------------------

await test('重定向到内网元数据地址：拒绝，且内网地址零请求', async () => {
  const internal = 'http://169.254.169.254/latest/meta-data/'
  const { calls, fetchImpl } = makeFetch({
    [`http://${PUBLIC_IP}/go`]: () => redirectResponse(internal),
  })
  const result = await fetchWebPage(`http://${PUBLIC_IP}/go`, { fetchImpl })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'blocked_redirect')
  assert.equal(result.detail, 'blocked_host')
  assert.deepEqual(calls, [`http://${PUBLIC_IP}/go`], '内网地址绝不能被请求')
  assert.ok(!calls.includes(internal))
})

await test('重定向到 10./192.168./localhost：同样拒绝', async () => {
  for (const target of ['http://10.0.0.1/x', 'http://192.168.0.1/x', 'http://localhost:9200/_cat/indices']) {
    const { calls, fetchImpl } = makeFetch({
      [`http://${PUBLIC_IP}/go`]: () => redirectResponse(target),
    })
    const result = await fetchWebPage(`http://${PUBLIC_IP}/go`, { fetchImpl })
    assert.equal(result.ok, false, target)
    assert.equal(result.reason, 'blocked_redirect', target)
    assert.equal(calls.length, 1, target)
  }
})

await test('重定向链放行：302 → 公网相对路径 → 200（hops=1）', async () => {
  const { calls, fetchImpl } = makeFetch({
    [`http://${PUBLIC_IP}/start`]: () => redirectResponse('/next'),
    [`http://${PUBLIC_IP}/next`]: () => htmlResponse('<title>终点</title><p>正文内容</p>'),
  })
  const result = await fetchWebPage(`http://${PUBLIC_IP}/start`, { fetchImpl })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.url, `http://${PUBLIC_IP}/next`)
  assert.equal(result.hops.length, 1)
  assert.equal(calls.length, 2)
})

await test('超过 maxRedirects：too_many_redirects', async () => {
  const { calls, fetchImpl } = makeFetch({
    [`http://${PUBLIC_IP}/loop`]: () => redirectResponse(`http://${PUBLIC_IP}/loop`),
  })
  const result = await fetchWebPage(`http://${PUBLIC_IP}/loop`, {
    fetchImpl,
    config: { ...WEBFETCH_DEFAULTS, maxRedirects: 2 },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'too_many_redirects')
  assert.equal(calls.length, 3, 'maxRedirects=2 → 最多 3 次请求')
})

// ---------------------------------------------------------------------------
// 5. HTTP 状态 / 体积 / 超时 / HTML→文本
// ---------------------------------------------------------------------------

await test('非 2xx：http_404', async () => {
  const { fetchImpl } = makeFetch({
    [`http://${PUBLIC_IP}/missing`]: () => htmlResponse('nope', { status: 404 }),
  })
  const result = await fetchWebPage(`http://${PUBLIC_IP}/missing`, { fetchImpl })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'http_404')
})

await test('content-length 超上限：too_large', async () => {
  const { fetchImpl } = makeFetch({
    [`http://${PUBLIC_IP}/big`]: () => htmlResponse('x', { headers: { 'content-length': String(50 * 1024 * 1024) } }),
  })
  const result = await fetchWebPage(`http://${PUBLIC_IP}/big`, {
    fetchImpl,
    config: { ...WEBFETCH_DEFAULTS, maxBytes: 1024 * 1024 },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'too_large')
})

await test('fetch 超时/中止：timeout', async () => {
  const fetchImpl = async () => { throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }) }
  const result = await fetchWebPage(`http://${PUBLIC_IP}/slow`, { fetchImpl })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'timeout')
})

await test('htmlToText：去 script/style、块级换行、实体解码、截断', () => {
  const html = '<html><head><title>A &amp; B</title><style>p{color:red}</style></head>'
    + '<body><script>alert(1)</script><h1>标题</h1><p>第一段&nbsp;&amp;&nbsp;第二段</p></body></html>'
  const { title, text } = htmlToText(html, 6000)
  assert.equal(title, 'A & B')
  assert.ok(!text.includes('alert(1)'), text)
  assert.ok(!text.includes('color:red'), text)
  assert.ok(text.includes('标题'), text)
  assert.ok(text.includes('第一段 & 第二段'), text)
  const clipped = htmlToText('<p>' + '字'.repeat(100) + '</p>', 10)
  assert.equal(clipped.text.length, 10)
})

// ---------------------------------------------------------------------------
// 6. 触发规则（planWebFetch）
// ---------------------------------------------------------------------------

await test('触发：消息含 URL + /web auto → 抓取并生成注入块', async () => {
  const { fetchImpl } = makeFetch({
    [`http://${PUBLIC_IP}/a`]: () => htmlResponse('<title>页A</title><p>内容A</p>'),
  })
  const plan = await planWebFetch({
    text: `帮我看看 http://${PUBLIC_IP}/a 讲了啥`,
    webMode: 'auto',
    fetchImpl,
  })
  assert.equal(plan.triggered, true)
  assert.equal(plan.results.length, 1)
  assert.equal(plan.results[0].ok, true)
  assert.ok(plan.block.includes('【网页抓取'), plan.block)
  assert.ok(plan.block.includes('内容A'), plan.block)
})

await test('不触发：/web off（即使有 URL 也不发请求）', async () => {
  const { calls, fetchImpl } = makeFetch({})
  const plan = await planWebFetch({ text: `http://${PUBLIC_IP}/a`, webMode: 'off', fetchImpl })
  assert.equal(plan.triggered, false)
  assert.equal(plan.reason, 'web_off')
  assert.equal(plan.block, '')
  assert.equal(calls.length, 0)
})

await test('不触发：bare/personaOnly 路由', async () => {
  const { calls, fetchImpl } = makeFetch({})
  const plan = await planWebFetch({ text: `http://${PUBLIC_IP}/a`, webMode: 'on', bare: true, fetchImpl })
  assert.equal(plan.triggered, false)
  assert.equal(plan.reason, 'not_injectable')
  assert.equal(calls.length, 0)
})

await test('不触发：文本没有 URL', async () => {
  const { calls, fetchImpl } = makeFetch({})
  const plan = await planWebFetch({ text: '你好呀', webMode: 'on', fetchImpl })
  assert.equal(plan.triggered, false)
  assert.equal(plan.reason, 'no_url')
  assert.equal(calls.length, 0)
})

await test('全失败时注入块带失败提示（模型不会把失败当内容）', async () => {
  const { fetchImpl } = makeFetch({
    'http://127.0.0.1/x': () => htmlResponse(''),
  })
  const plan = await planWebFetch({ text: 'http://127.0.0.1/x', webMode: 'on', fetchImpl })
  assert.equal(plan.triggered, true)
  assert.ok(plan.block.includes('抓取失败'), plan.block)
  assert.ok(plan.block.includes('blocked_internal'), plan.block)
})

await test('resolveWebFetchConfig：env 开关与上限生效', () => {
  const off = resolveWebFetchConfig({ QQBOT_WEBFETCH_ENABLED: 'off' })
  assert.equal(off.enabled, false)
  const custom = resolveWebFetchConfig({ QQBOT_WEBFETCH_MAX_URLS: '5', QQBOT_WEBFETCH_TIMEOUT_MS: '3000' })
  assert.equal(custom.maxUrls, 5)
  assert.equal(custom.timeoutMs, 3000)
  const fallback = resolveWebFetchConfig({})
  assert.equal(fallback.enabled, true)
  assert.equal(fallback.maxBytes, WEBFETCH_DEFAULTS.maxBytes)
})

// ---------------------------------------------------------------------------
// 7. buildUserContent 注入（bridge 侧）
// ---------------------------------------------------------------------------

const WEB_BLOCK = buildWebFetchBlock([
  { ok: true, url: `http://${PUBLIC_IP}/a`, title: '页A', text: '正文A', chars: 3, status: 200, hops: [], elapsedMs: 5 },
], { now: Date.now() })

await test('buildUserContent：webHint 注入到最后一条 user 之前', () => {
  const { messages, webInjected } = buildUserContent({
    persona: { text: '【身份设定】本鱼' },
    history: [],
    text: `看 http://${PUBLIC_IP}/a`,
    attachments: [],
    source: {},
    route: { name: 'cloud', bare: false },
    webHint: WEB_BLOCK,
  })
  assert.equal(webInjected, true)
  const last = messages[messages.length - 1]
  const injected = messages[messages.length - 2]
  assert.equal(last.role, 'user')
  assert.ok(String(last.content).includes(`http://${PUBLIC_IP}/a`), String(last.content))
  assert.equal(injected.role, 'user')
  assert.ok(String(injected.content).includes('【网页抓取'), String(injected.content))
})

await test('buildUserContent：bare 路由不注入（webInjected=false，消息数不变）', () => {
  const base = {
    persona: { text: '' },
    history: [],
    text: `看 http://${PUBLIC_IP}/a`,
    attachments: [],
    source: {},
    route: { name: 'raw', bare: true },
  }
  const plain = buildUserContent({ ...base })
  const withHint = buildUserContent({ ...base, webHint: WEB_BLOCK })
  assert.equal(withHint.webInjected, false)
  assert.equal(withHint.messages.length, plain.messages.length)
})

await test('buildUserContent：webHint 空串不注入、不改消息', () => {
  const base = {
    persona: { text: '【身份设定】本鱼' },
    history: [],
    text: '你好',
    attachments: [],
    source: {},
    route: { name: 'cloud', bare: false },
  }
  const plain = buildUserContent({ ...base })
  const withEmpty = buildUserContent({ ...base, webHint: '' })
  assert.equal(withEmpty.webInjected, false)
  assert.equal(withEmpty.messages.length, plain.messages.length)
  assert.deepEqual(withEmpty.messages, plain.messages)
})

await test('buildUserContent：webHint 与 videoHint 可共存（都注入）', () => {
  const { messages, webInjected, videoInjected } = buildUserContent({
    persona: { text: '【身份设定】本鱼' },
    history: [],
    text: `看 http://${PUBLIC_IP}/a`,
    attachments: [],
    source: {},
    route: { name: 'cloud', bare: false },
    videoHint: '【视频理解】老大发的视频：红色三段。',
    webHint: WEB_BLOCK,
  })
  assert.equal(webInjected, true)
  assert.equal(videoInjected, true)
  const joined = messages.map((m) => String(m.content)).join('\n')
  assert.ok(joined.includes('【网页抓取'), '网页块缺失')
  assert.ok(joined.includes('【视频理解】'), '视频块缺失')
})

// ---------------------------------------------------------------------------
// t32：本地渲染回退（Playwright headless Chromium，默认关）
// ---------------------------------------------------------------------------

await test('t32-1 渲染回退开关默认关闭，QQBOT_WEBFETCH_RENDER=1 开启（其余值不误触）', () => {
  assert.equal(renderFallbackEnabled({}), false, '默认必须关闭')
  assert.equal(renderFallbackEnabled({ [WEBFETCH_RENDER_ENV]: '0' }), false)
  assert.equal(renderFallbackEnabled({ [WEBFETCH_RENDER_ENV]: 'off' }), false)
  assert.equal(renderFallbackEnabled({ [WEBFETCH_RENDER_ENV]: '1' }), true)
  assert.equal(renderFallbackEnabled({ [WEBFETCH_RENDER_ENV]: 'true' }), true)
  assert.equal(renderFallbackEnabled({ [WEBFETCH_RENDER_ENV]: 'on' }), true)
  assert.equal(RENDER_MIN_CHARS, 120, 'JS 壳判定阈值')
})

await test('t32-2 SSRF 前置：renderUrl 对内网在启浏览器之前拒绝（launch spy=0）', async () => {
  if (!renderUrl) { console.log('  SKIP：未安装可选依赖 playwright'); return }
  let launches = 0
  const spy = async () => { launches += 1; throw new Error('不应启动') }
  const r = await renderUrl('http://127.0.0.1:9000/page', { launchImpl: spy })
  assert.equal(r.ok, false)
  assert.ok(String(r.reason).startsWith('blocked_'), r.reason)
  const r2 = await renderUrl('http://169.254.169.254/latest/', { launchImpl: spy })
  assert.equal(r2.ok, false)
  assert.equal(launches, 0, '黑名单必须先于 chromium.launch')
  assert.equal(RENDER_NAV_TIMEOUT_MS, 15000, '导航超时 15s')
})

await test('t32-3 真实渲染 JS 动态页：脚本执行后正文被抓出、chromium 用后关闭', async () => {
  if (!renderUrl) { console.log('  SKIP：未安装可选依赖 playwright'); return }
  // data: URL 里的非 ASCII 必须 percent 编码，否则 Chromium 解析会吞掉中文（自测踩过）
  const html = '<html><head><title>E2E-Render</title></head><body><script>document.body.innerHTML="<h1>JS_RENDER_OK_"+(4*2)+"</h1><p>动态正文</p>"</script></body></html>'
  const page = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
  let r
  try {
    r = await renderUrl(page)
  } catch (error) {
    if (/Executable doesn't exist|browserType\.launch/i.test(String(error?.message || ''))) {
      console.log('  SKIP：playwright 浏览器未安装（npx playwright install chromium）')
      return
    }
    throw error
  }
  if (!r.ok && /Executable doesn't exist|browserType\.launch|playwright/i.test(String(r.reason || ''))) {
    console.log('  SKIP：playwright 浏览器未安装（npx playwright install chromium）')
    return
  }
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.ok(r.markdown.includes('JS_RENDER_OK_8'), r.markdown)
  assert.ok(r.markdown.includes('动态正文'), r.markdown)
  assert.ok(r.markdown.startsWith('# E2E-Render'), 'title→# 标题')
  assert.equal(r.browserClosed, true, 'chromium 用后必关')
  assert.equal(r.blockedRequests, 0, 'data: 页无内网子请求')
})

await test('t32-4 回退接线：开关读取 + SSRF 拒绝不进渲染 + rendered 替换（源码断言）', () => {
  const src = readFileSync(new URL('./webfetch.mjs', import.meta.url), 'utf8')
  assert.ok(src.includes(`WEBFETCH_RENDER_ENV = '${'QQBOT_WEBFETCH_RENDER'}'`), '开关 env 名')
  assert.ok(src.includes("await import('./render/render.mjs')"), '懒加载渲染模块（关闭时零成本）')
  assert.ok(src.includes('const blockedNative = String(result.reason ?? \'\').startsWith(\'blocked\')'), 'SSRF 拒绝不进渲染回退')
  assert.ok(src.includes('if (rendered?.ok) result = rendered'), '渲染成功才替换，失败静默保留原生')
  assert.ok(src.includes('renderFallbackEnabled()'), 'planWebFetch 内按开关分支')
})

console.log('')
console.log(`合计 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) {
  console.log('结果：FAIL')
  process.exitCode = 1
} else {
  console.log('结果：PASS')
}
