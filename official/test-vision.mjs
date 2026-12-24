#!/usr/bin/env node
// QQ 官方机器人 · 视觉通路离线自测。
// 运行：node official\test-vision.mjs
// 原则：不联网、不发 QQ 消息、不启停进程、不写生产 state；
//       只有 mock 监听 127.0.0.1 的 1 个临时端口（≤2 端口要求）。

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MAX_VISION_REQUEST_BYTES,
  VISION_DEFAULTS,
  VISION_FALLBACK_NOTICE,
  buildVisionMessages,
  downloadAttachment,
  injectVisionFallbackNotice,
  maxTokensFor,
  pickImageAttachments,
  shouldUseVision,
  sniffImageType,
  toDataUrl,
  totalImagePayloadBytes,
  withinVisionRequestLimit,
} from './vision.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'bridge.mjs')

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
    const message = String(error?.stack || error)
    for (const line of message.split('\n').slice(0, 10)) console.log(`     ${line}`)
  }
}

function runBridge(args, env = {}) {
  return spawnSync(process.execPath, [BRIDGE, ...args], {
    cwd: HERE,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...env },
  })
}

// 异步版：mock 服务跑在本进程里，spawnSync 会阻塞事件循环，必须用 spawn。
function runBridgeAsync(args, env = {}, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE, ...args], {
      cwd: HERE,
      env: { ...process.env, ...env },
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, signal: timedOut ? 'timeout' : null, stdout, stderr })
    })
  })
}

function parseBridgeJson(result, label) {
  assert.equal(result.status, 0, `${label} 退出码应为 0，实际 ${result.status}\n${result.stderr}`)
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`${label} 输出不是 JSON: ${error.message}\n${result.stdout.slice(0, 800)}`)
  }
}

// 证据落盘前脱敏：图片 URL 只留前缀与长度，绝不写 base64/完整 URL。
function sanitizeRequestForEvidence(body) {
  const messages = (Array.isArray(body.messages) ? body.messages : []).map((message) => {
    if (typeof message.content === 'string') {
      return { role: message.role, content: message.content }
    }
    return {
      role: message.role,
      content: (Array.isArray(message.content) ? message.content : []).map((part) => {
        if (part?.type === 'image_url') {
          const url = String(part?.image_url?.url ?? '')
          return {
            type: 'image_url',
            scheme: url.startsWith('data:') ? 'data' : (url.startsWith('https:') ? 'https' : 'other'),
            contentType: /^data:([^;,]+)/i.exec(url)?.[1] ?? '',
            urlChars: url.length,
            note: 'base64/URL 已脱敏，不落盘',
          }
        }
        return { type: part?.type ?? 'unknown', text: String(part?.text ?? '') }
      }),
    }
  })
  return {
    model: body.model,
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    stream: body.stream,
    thinking: body.thinking ?? null,
    hasImagePart: messages.some((message) => Array.isArray(message.content)
      && message.content.some((part) => part.type === 'image_url')),
    messages,
  }
}

// 1x1 PNG（真实可解析的最小图片）
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)])
const GIF = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(16)])
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ', 'ascii'), Buffer.alloc(16)])

// ---------------------------------------------------------------------------
// mock：1 个端口，同时充当附件图片源与聊天接口
// ---------------------------------------------------------------------------

function startMock() {
  const captured = []
  const getRequests = []
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    if (req.method === 'GET') {
      getRequests.push({ pathname, headers: req.headers })
      if (pathname === '/sticker.png') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(PNG.length) })
        res.end(PNG)
        return
      }
      if (pathname === '/authed.png') {
        if (req.headers.authorization) {
          res.writeHead(401, { 'content-type': 'text/plain' })
          res.end('unauthorized')
          return
        }
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(PNG)
        return
      }
      if (pathname === '/forbidden.png') {
        if (req.headers.authorization) {
          res.writeHead(403, { 'content-type': 'text/plain' })
          res.end('forbidden')
          return
        }
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(PNG)
        return
      }
      if (pathname === '/big.png') {
        const big = Buffer.alloc(2048, 1)
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(big)
        return
      }
      if (pathname === '/slow.png') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'image/png' })
          res.end(PNG)
        }, 400)
        return
      }
      if (pathname === '/error.png') {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('boom')
        return
      }
    }
    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw || '{}')
      captured.push({ pathname, headers: req.headers, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { content: 'mock 视觉回复' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 123,
          completion_tokens: 45,
          total_tokens: 168,
          completion_tokens_details: { reasoning_tokens: 12 },
        },
      }))
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        captured,
        getRequests,
        base: `http://127.0.0.1:${server.address().port}`,
      })
    })
  })
}

// ---------------------------------------------------------------------------
// 1. magic / data URL
// ---------------------------------------------------------------------------

await test('magic 识别 PNG', () => assert.equal(sniffImageType(PNG), 'image/png'))
await test('magic 识别 JPEG', () => assert.equal(sniffImageType(JPEG), 'image/jpeg'))
await test('magic 识别 GIF', () => assert.equal(sniffImageType(GIF), 'image/gif'))
await test('magic 识别 WEBP', () => assert.equal(sniffImageType(WEBP), 'image/webp'))
await test('magic 识别未知字节返回 null', () => assert.equal(sniffImageType(Buffer.from('hello world')), null))

await test('toDataUrl(PNG) 前缀与 base64 正确', () => {
  const url = toDataUrl(PNG, 'image/png')
  assert.ok(url.startsWith('data:image/png;base64,'))
  assert.equal(url, `data:image/png;base64,${PNG.toString('base64')}`)
})

await test('toDataUrl 按 magic 校正错标的 content-type', () => {
  const url = toDataUrl(JPEG, 'image/png')
  assert.ok(url.startsWith('data:image/jpeg;base64,'))
})

await test('toDataUrl 接受 Uint8Array', () => {
  const url = toDataUrl(new Uint8Array(PNG), 'image/png')
  assert.ok(url.startsWith('data:image/png;base64,'))
})

await test('toDataUrl 未知 magic 时回退合法声明类型', () => {
  const url = toDataUrl(Buffer.from('not-an-image'), 'image/png')
  assert.ok(url.startsWith('data:image/png;base64,'))
})

await test('toDataUrl 拒绝非图片声明', () => {
  assert.throws(() => toDataUrl(Buffer.from('plain'), 'text/plain'), /不是可识别的图片/)
})

await test('toDataUrl 拒绝空 Buffer', () => {
  assert.throws(() => toDataUrl(Buffer.alloc(0), 'image/png'), /图片为空/)
})

// ---------------------------------------------------------------------------
// 2. pickImageAttachments
// ---------------------------------------------------------------------------

await test('pick：取图片、忽略非图片、按声明大小返回', () => {
  const result = pickImageAttachments([
    { content_type: 'image/png', url: 'https://x/a.png', size: 100 },
    { content_type: 'file', url: 'https://x/f.txt' },
    { content_type: 'audio/silk', url: 'https://x/a.silk' },
  ], { maxImages: 2, maxBytes: 1024 })
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].url, 'https://x/a.png')
  assert.equal(result.images[0].contentType, 'image/png')
  assert.equal(result.images[0].size, 100)
  assert.equal(result.dropped.length, 0)
  assert.equal(result.ignored, 2)
})

await test('pick：缺 url 进 dropped，reason=missing_url', () => {
  const result = pickImageAttachments([{ content_type: 'image/png', size: 10 }], {})
  assert.equal(result.images.length, 0)
  assert.equal(result.dropped[0].reason, 'missing_url')
})

await test('pick：单张超过 maxBytes 进 dropped，reason=too_large', () => {
  const result = pickImageAttachments([{ content_type: 'image/png', url: 'https://x/a.png', size: 2048 }], { maxBytes: 1024 })
  assert.equal(result.images.length, 0)
  assert.equal(result.dropped[0].reason, 'too_large')
})

await test('pick：超过 maxImages 进 dropped，reason=too_many', () => {
  const result = pickImageAttachments([
    { content_type: 'image/png', url: 'https://x/a.png' },
    { content_type: 'image/jpeg', url: 'https://x/b.jpg' },
    { content_type: 'image/gif', url: 'https://x/c.gif' },
  ], { maxImages: 2 })
  assert.equal(result.images.length, 2)
  assert.deepEqual(result.dropped.map((item) => item.reason), ['too_many'])
})

await test('pick：默认上限来自 VISION_DEFAULTS', () => {
  const result = pickImageAttachments([
    { content_type: 'image/png', url: 'https://x/a.png' },
    { content_type: 'image/png', url: 'https://x/b.png' },
    { content_type: 'image/png', url: 'https://x/c.png' },
  ])
  assert.equal(result.images.length, VISION_DEFAULTS.maxImages)
  assert.equal(result.maxBytes, VISION_DEFAULTS.maxBytes)
})

await test('pick：空数组安全返回', () => {
  const result = pickImageAttachments(null, {})
  assert.deepEqual(result.images, [])
  assert.deepEqual(result.dropped, [])
})

await test('pick：content_type=image 也识别为图片（声明为空）', () => {
  const result = pickImageAttachments([{ content_type: 'image', url: 'https://x/a' }], {})
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].contentType, '')
})

// ---------------------------------------------------------------------------
// 3. 预算与范围
// ---------------------------------------------------------------------------

await test('maxTokensFor：有图返回 visionMax=2000', () => {
  assert.equal(maxTokensFor({ hasImage: true, base: 1000, visionMax: 2000 }), 2000)
})

await test('maxTokensFor：无图返回 base=1000', () => {
  assert.equal(maxTokensFor({ hasImage: false, base: 1000, visionMax: 2000 }), 1000)
})

await test('maxTokensFor：无图不会被 visionMax 影响', () => {
  assert.equal(maxTokensFor({ hasImage: false, base: 1000, visionMax: 9999 }), 1000)
})

await test('maxTokensFor：非法值回退默认', () => {
  assert.equal(maxTokensFor({ hasImage: true, base: 0, visionMax: 0 }), 2000)
  assert.equal(maxTokensFor({ hasImage: false, base: 0 }), 1000)
})

await test('shouldUseVision：无图不启用', () => {
  const result = shouldUseVision({ vision: VISION_DEFAULTS, hasImage: false, routeName: 'config', baseURL: 'http://127.0.0.1:8083/v1' })
  assert.equal(result.applies, false)
  assert.equal(result.reason, 'no_image')
})

await test('shouldUseVision：enabled=false 不启用', () => {
  const result = shouldUseVision({ vision: { ...VISION_DEFAULTS, enabled: false }, hasImage: true, routeName: 'config', baseURL: 'http://127.0.0.1:8083/v1' })
  assert.equal(result.applies, false)
  assert.equal(result.reason, 'disabled')
})

await test('shouldUseVision：cloud scope + 8083 命中', () => {
  const result = shouldUseVision({ vision: { ...VISION_DEFAULTS, enabled: true }, hasImage: true, routeName: 'config', baseURL: 'http://127.0.0.1:8083/v1' })
  assert.equal(result.applies, true)
  assert.equal(result.reason, 'cloud_route')
})

await test('shouldUseVision：cloud scope + 本地 8081 不命中', () => {
  const result = shouldUseVision({ vision: { ...VISION_DEFAULTS, enabled: true }, hasImage: true, routeName: 'local', baseURL: 'http://127.0.0.1:8081/v1' })
  assert.equal(result.applies, false)
  assert.equal(result.reason, 'not_cloud_route')
})

await test('shouldUseVision：scope=all 本地也命中', () => {
  const result = shouldUseVision({ vision: { ...VISION_DEFAULTS, enabled: true, scope: 'all' }, hasImage: true, routeName: 'local', baseURL: 'http://127.0.0.1:8081/v1' })
  assert.equal(result.applies, true)
  assert.equal(result.reason, 'scope_all')
})

await test('shouldUseVision：scope=off 不命中', () => {
  const result = shouldUseVision({ vision: { ...VISION_DEFAULTS, enabled: true, scope: 'off' }, hasImage: true, routeName: 'config', baseURL: 'http://127.0.0.1:8083/v1' })
  assert.equal(result.applies, false)
  assert.equal(result.reason, 'scope_off')
})

await test('shouldUseVision：未知 scope 失败即关', () => {
  const result = shouldUseVision({ vision: { ...VISION_DEFAULTS, enabled: true, scope: 'weird' }, hasImage: true })
  assert.equal(result.applies, false)
  assert.equal(result.reason, 'unknown_scope')
})

// ---------------------------------------------------------------------------
// 4. buildVisionMessages
// ---------------------------------------------------------------------------

const persona = { text: '测试人设：本鱼是一条鱼。' }
const image = { dataUrl: 'data:image/png;base64,AAAA' }

await test('buildVisionMessages：text 在前、image_url 在后', () => {
  const messages = buildVisionMessages({
    persona,
    emojiHint: '【表情线索】测试',
    userText: '看图',
    images: [image],
    history: [],
  })
  const last = messages[messages.length - 1]
  assert.equal(messages.length, 1)
  assert.equal(last.role, 'user')
  assert.ok(Array.isArray(last.content))
  assert.equal(last.content[0].type, 'text')
  assert.equal(last.content[1].type, 'image_url')
  assert.equal(last.content[1].image_url.url, image.dataUrl)
})

await test('buildVisionMessages：人设、表情线索都在 text 部分', () => {
  const messages = buildVisionMessages({
    persona,
    emojiHint: '【表情线索】测试',
    userText: '看图',
    images: [image],
    history: [],
  })
  const text = messages.at(-1).content[0].text
  assert.ok(text.includes('测试人设：本鱼是一条鱼。'))
  assert.ok(text.includes('【表情线索】测试'))
  assert.ok(text.endsWith('用户：看图'))
})

await test('buildVisionMessages：历史保留文本、不带图片', () => {
  const messages = buildVisionMessages({
    persona,
    emojiHint: '',
    userText: '最新',
    images: [image],
    history: [
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '旧图消息' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
        ],
      },
    ],
  })
  assert.equal(messages.length, 4)
  assert.equal(messages[0].content, '旧问题')
  assert.equal(messages[1].content, '旧回答')
  assert.equal(messages[2].content, '旧图消息')
  assert.ok(!JSON.stringify(messages.slice(0, 3)).includes('BBBB'))
})

await test('buildVisionMessages：无图时返回普通字符串 messages', () => {
  const messages = buildVisionMessages({ persona, emojiHint: '', userText: '纯文字', images: [], history: [] })
  assert.equal(messages.length, 1)
  assert.equal(typeof messages[0].content, 'string')
  assert.ok(!JSON.stringify(messages).includes('image_url'))
})

await test('buildVisionMessages：多图按顺序追加', () => {
  const messages = buildVisionMessages({
    persona,
    userText: '两张图',
    images: [
      { dataUrl: 'data:image/png;base64,AAAA' },
      { dataUrl: 'data:image/jpeg;base64,BBBB' },
    ],
  })
  const parts = messages.at(-1).content
  assert.equal(parts.length, 3)
  assert.deepEqual(parts.slice(1).map((part) => part.image_url.url), [
    'data:image/png;base64,AAAA',
    'data:image/jpeg;base64,BBBB',
  ])
})

await test('buildVisionMessages：没有合法图片时不产生 image_url', () => {
  const messages = buildVisionMessages({ persona, userText: 'x', images: [{ dataUrl: 'not-a-url' }] })
  assert.equal(typeof messages.at(-1).content, 'string')
})

await test('buildVisionMessages：不修改入参', () => {
  const history = [{ role: 'user', content: '旧' }]
  const images = [{ dataUrl: 'data:image/png;base64,AAAA' }]
  const snapshot = JSON.stringify({ history, images })
  buildVisionMessages({ persona, emojiHint: 'hint', userText: 'x', images, history })
  assert.equal(JSON.stringify({ history, images }), snapshot)
})

await test('buildVisionMessages：可注入 preamble/hint 依赖', () => {
  const calls = []
  const messages = buildVisionMessages({
    persona,
    emojiHint: 'H',
    userText: '注入',
    images: [image],
    history: [],
  }, {
    buildPreamble: (_persona, text) => {
      calls.push('preamble')
      return `P:${text}`
    },
    injectHint: (input, hint) => {
      calls.push('hint')
      return input.map((message, index) => (
        index === input.length - 1 ? { ...message, content: `${message.content}\n${hint}` } : message
      ))
    },
  })
  assert.deepEqual(calls, ['preamble', 'hint'])
  assert.equal(messages.at(-1).content[0].text, 'P:注入\nH')
})

await test('injectVisionFallbackNotice：只加一句“图没拿到”', () => {
  const messages = [{ role: 'user', content: '【身份设定】\n\n用户：看这个' }]
  const next = injectVisionFallbackNotice(messages)
  assert.equal(next.length, 1)
  assert.ok(next[0].content.includes(VISION_FALLBACK_NOTICE))
  assert.ok(next[0].content.includes('图没拿到'))
  assert.ok(next[0].content.endsWith('用户：看这个'))
})

// ---------------------------------------------------------------------------
// 5. 8MB 请求体上限
// ---------------------------------------------------------------------------

await test('totalImagePayloadBytes：累加 data URL 长度', () => {
  assert.equal(totalImagePayloadBytes([{ dataUrl: 'data:image/png;base64,AAAA' }]), 26)
})

await test('withinVisionRequestLimit：小图在 8MB 内', () => {
  assert.equal(withinVisionRequestLimit([image]), true)
})

await test('withinVisionRequestLimit：超过自定义上限返回 false', () => {
  assert.equal(withinVisionRequestLimit([{ dataUrl: 'x'.repeat(2048) }], 1024), false)
  assert.equal(MAX_VISION_REQUEST_BYTES, 8 * 1024 * 1024)
})

// ---------------------------------------------------------------------------
// 6. downloadAttachment（mock）
// ---------------------------------------------------------------------------

const mock = await startMock()
const envMock = {
  QQBOT_VISION_BASE_URL: `${mock.base}/v1`,
  DEEPSEEK_API_KEY: 'test-key-not-real',
  QQBOT_AVAILABILITY: 'off',
}

await test('downloadAttachment：带 QQBot token，返回 Buffer', async () => {
  mock.getRequests.length = 0
  const buffer = await downloadAttachment(`${mock.base}/sticker.png`, { token: 'abc', timeoutMs: 5000 })
  assert.equal(buffer.length, PNG.length)
  assert.equal(mock.getRequests.length, 1)
  assert.equal(mock.getRequests[0].headers.authorization, 'QQBot abc')
})

await test('downloadAttachment：无 token 时不带 authorization', async () => {
  mock.getRequests.length = 0
  await downloadAttachment(`${mock.base}/sticker.png`, { timeoutMs: 5000 })
  assert.equal(mock.getRequests.length, 1)
  assert.equal(mock.getRequests[0].headers.authorization, undefined)
})

await test('downloadAttachment：401 时去掉鉴权重试一次', async () => {
  mock.getRequests.length = 0
  const buffer = await downloadAttachment(`${mock.base}/authed.png`, { token: 'secret-token', timeoutMs: 5000 })
  assert.equal(buffer.length, PNG.length)
  assert.equal(mock.getRequests.length, 2)
  assert.equal(mock.getRequests[0].headers.authorization, 'QQBot secret-token')
  assert.equal(mock.getRequests[1].headers.authorization, undefined)
})

await test('downloadAttachment：403 时去掉鉴权重试一次', async () => {
  mock.getRequests.length = 0
  const buffer = await downloadAttachment(`${mock.base}/forbidden.png`, { token: 'secret-token', timeoutMs: 5000 })
  assert.equal(buffer.length, PNG.length)
  assert.equal(mock.getRequests.length, 2)
  assert.equal(mock.getRequests[1].headers.authorization, undefined)
})

await test('downloadAttachment：非 2xx 抛错且不含 URL', async () => {
  await assert.rejects(
    () => downloadAttachment(`${mock.base}/error.png`, { timeoutMs: 5000 }),
    (error) => {
      assert.match(error.message, /HTTP 500/)
      assert.ok(!error.message.includes('http://'))
      return true
    },
  )
})

await test('downloadAttachment：超时抛错', async () => {
  await assert.rejects(
    () => downloadAttachment(`${mock.base}/slow.png`, { timeoutMs: 50 }),
    /超时/,
  )
})

await test('downloadAttachment：超过 maxBytes 抛错', async () => {
  await assert.rejects(
    () => downloadAttachment(`${mock.base}/big.png`, { maxBytes: 1000, timeoutMs: 5000 }),
    /大小上限/,
  )
})

await test('downloadAttachment：空 URL 直接抛错', async () => {
  await assert.rejects(() => downloadAttachment('', {}), /URL 为空/)
})

// ---------------------------------------------------------------------------
// 7. bridge CLI / mock 请求体
// ---------------------------------------------------------------------------

await test('CLI --vision-test 缺少参数时退出 2', () => {
  const result = runBridge(['--vision-test'])
  assert.equal(result.status, 2)
  assert.ok(result.stderr.includes('用法'))
})

await test('CLI --check-config 新增视觉两行且退出 0', () => {
  const result = runBridge(['--check-config'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes('视觉理解: on'))
  assert.ok(result.stdout.includes('视觉预算: 有图 max_tokens=2000'))
  assert.ok(result.stdout.includes('无图 max_tokens=1000'))
})

await test('mock：有图请求 max_tokens=2000 且含 image_url', async () => {
  mock.captured.length = 0
  const result = await runBridgeAsync([
    '--vision-test', `${mock.base}/sticker.png`, '--text', '这张图是什么？',
  ], envMock)
  const output = parseBridgeJson(result, '--vision-test mock')
  assert.equal(output.ok, true)
  assert.equal(output.mode, 'image')
  assert.equal(output.maxTokensUsed, 2000)
  assert.equal(output.image.count, 1)
  assert.equal(mock.captured.length, 1)
  const body = mock.captured[0].body
  assert.equal(body.model, 'deepseek-flash')
  assert.equal(body.max_tokens, 2000)
  assert.ok(!('thinking' in body) || body.thinking?.type !== 'disabled')
  const parts = body.messages.at(-1).content
  assert.ok(Array.isArray(parts))
  assert.equal(parts[0].type, 'text')
  assert.ok(parts[0].text.includes('【身份设定（必须遵守）】'))
  assert.ok(parts[0].text.includes('【图片】'))
  assert.ok(!parts[0].text.includes('看不到画面内容'))
  assert.ok(parts.slice(1).every((part) => part.type === 'image_url'))
  assert.ok(parts[1].image_url.url.startsWith('data:image/png;base64,'))
  assert.equal(body.messages.filter((message) => Array.isArray(message.content)).length, 1)
  writeFileSync(
    join(HERE, 'state', 'vision-mock-image-request.json'),
    `${JSON.stringify(sanitizeRequestForEvidence(body), null, 2)}\n`,
    'utf8',
  )
})

await test('mock：有图输出不含 base64 / key / URL 路径', async () => {
  mock.captured.length = 0
  const result = await runBridgeAsync([
    '--vision-test', `${mock.base}/sticker.png`, '--text', '这张图是什么？',
  ], envMock)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!result.stdout.includes('base64,'))
  assert.ok(!result.stdout.includes('test-key-not-real'))
  assert.ok(!result.stdout.includes('/sticker.png'))
  assert.ok(!result.stdout.includes('iVBOR'))
})

await test('mock：无图对照 max_tokens=1000 且无 image_url', async () => {
  mock.captured.length = 0
  const result = await runBridgeAsync([
    '--vision-test', '--text', '纯文字问题', '--probe-base', `${mock.base}/v1`,
  ], envMock)
  const output = parseBridgeJson(result, '--vision-test text-control')
  assert.equal(output.ok, true)
  assert.equal(output.mode, 'text-control')
  assert.equal(output.maxTokensUsed, 1000)
  assert.equal(output.hasImagePart, false)
  assert.equal(mock.captured.length, 1)
  const body = mock.captured[0].body
  assert.equal(body.max_tokens, 1000)
  assert.ok(!JSON.stringify(body.messages).includes('image_url'))
  writeFileSync(
    join(HERE, 'state', 'vision-mock-text-request.json'),
    `${JSON.stringify(sanitizeRequestForEvidence(body), null, 2)}\n`,
    'utf8',
  )
})

await test('CLI --dry-run 无图：llm.maxTokens=1000 且无 image_url', () => {
  const result = runBridge(['--dry-run', '--text', '纯文字问题'], { QQBOT_AVAILABILITY: 'off' })
  const output = parseBridgeJson(result, '--dry-run')
  assert.equal(output.llm.maxTokens, 1000)
  assert.equal(JSON.stringify(output.llm.messages).includes('image_url'), false)
})

await test('CLI --vision-test URL：能走通附件下载链（无 token 时直连）', async () => {
  // bridge 的附件下载默认不带 token；这里验证 URL 路径能下载并继续发视觉请求。
  mock.captured.length = 0
  const result = await runBridgeAsync([
    '--vision-test', `${mock.base}/authed.png`, '--text', '看图',
  ], envMock)
  // /authed.png 无鉴权时返回 200；401/403 重试由 downloadAttachment 单测覆盖。
  const output = parseBridgeJson(result, '--vision-test authed')
  assert.equal(output.ok, true)
  assert.equal(output.image.contentType, 'image/png')
})

// ---------------------------------------------------------------------------
// 9. 降级链（组件级）：任一环节失败 → 回落 1000 + 只加一句“图没拿到”
// ---------------------------------------------------------------------------

const baseMessages = [{ role: 'user', content: '【身份设定】\n\n用户：看图' }]

await test('降级链：图片超过 maxBytes → dropped:too_large → 回落 1000', () => {
  const picked = pickImageAttachments([
    { content_type: 'image/png', url: 'https://x/big.png', size: 6 * 1024 * 1024 },
  ], { maxBytes: 5 * 1024 * 1024, maxImages: 2 })
  assert.equal(picked.images.length, 0)
  assert.deepEqual(picked.dropped.map((item) => item.reason), ['too_large'])
  assert.equal(maxTokensFor({ hasImage: false, base: 1000, visionMax: 2000 }), 1000)
  const next = injectVisionFallbackNotice(baseMessages)
  assert.ok(next[0].content.includes(VISION_FALLBACK_NOTICE))
})

await test('降级链：下载失败 → 不构造 image_url → 回落 1000', async () => {
  let failed = false
  try {
    await downloadAttachment(`${mock.base}/error.png`, { timeoutMs: 5000 })
  } catch {
    failed = true
  }
  assert.equal(failed, true)
  const next = injectVisionFallbackNotice(baseMessages)
  assert.ok(next[0].content.includes('图没拿到'))
  assert.ok(!JSON.stringify(next).includes('image_url'))
  assert.equal(maxTokensFor({ hasImage: false, base: 1000, visionMax: 2000 }), 1000)
})

await test('降级链：base64 超过请求体上限 → 丢弃 → 回落 1000', () => {
  const tooBig = [{ dataUrl: `data:image/png;base64,${'A'.repeat(2048)}` }]
  assert.equal(withinVisionRequestLimit(tooBig, 1024), false)
  assert.equal(maxTokensFor({ hasImage: false, base: 1000, visionMax: 2000 }), 1000)
  assert.ok(injectVisionFallbackNotice(baseMessages)[0].content.includes('图没拿到'))
})

// ---------------------------------------------------------------------------
// 8. 汇总 / 关闭 mock
// ---------------------------------------------------------------------------

await new Promise((resolve) => mock.server.close(resolve))

console.log('')
console.log(`合计 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) process.exit(1)
