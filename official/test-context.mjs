#!/usr/bin/env node
// v1.5 上下文扩展 + token 预算的离线自测（纯函数 + mock 指令处理，不联网/不启停进程）。
// 运行：node official\test-context.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖：
//   - 轮数默认 20 / 上限 50、群聊默认 20、/ctx 1~50 边界与越界拒绝
//   - estimateTokens 中英混合 / 纯 ASCII / 纯中文 / 图片占位（base64 不计）
//   - 超预算从最旧轮丢弃、保留最近 1 轮、预算极小只发本轮（minApplied）
//   - 群聊上下文键隔离、/new 清空后从 0 计、配置缺省回落 65536

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildUserPreamble } from '../persona/identity-guard.mjs'
import {
  CONTEXT_IMAGE_PLACEHOLDER,
  CONTEXT_MESSAGE_OVERHEAD,
  CONTEXT_TOKEN_BUDGET,
  DEFAULTS,
  MAX_CONTEXT_TURNS,
  contextKeyOf,
  estimateTextTokens,
  estimateTokens,
  resolveContextBudget,
  resolveContextTurns,
  resolveGroupContextTurns,
  resolveGroupSettings,
  trimHistoryForBudget,
} from './bridge.mjs'
import {
  DEFAULT_CONTEXT_TOKEN_BUDGET,
  DEFAULT_CONTEXT_TURNS,
  MAX_CONTEXT_TURNS as COMMANDS_MAX_CONTEXT_TURNS,
  formatHelp,
  handleCommand,
  parseCommand,
} from './commands.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = join(HERE, 'config.official.json')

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
    for (const line of message.split('\n').slice(0, 6)) console.log(`     ${line}`)
  }
}

function msg(content, role = 'user') {
  return { role, content }
}

function historyOf(turns, text = 'a', size = 40) {
  const body = text.repeat(size)
  const messages = []
  for (let i = 0; i < turns; i += 1) {
    messages.push(msg(body, 'user'), msg(body, 'assistant'))
  }
  return messages
}

// 极简指令 harness：只实现 /ctx、/new 需要的 deps；store 模拟上下文消息数组。
function makeCommandContext(text, options = {}) {
  const runtime = { ctx: null, ...(options.runtime || {}) }
  const store = options.store || []
  const calls = { reset: [], persist: 0 }
  const ctx = {
    text,
    parsed: parseCommand(text),
    openid: options.openid || 'MEMBER_0001',
    channel: options.channel || 'c2c',
    groupOpenid: options.groupOpenid || '',
    contextKey: options.contextKey || '',
    runtime,
    auth: {
      isOwner: options.isOwner !== false,
      isAllowed: options.isAllowed === true,
      claimEnabled: false,
    },
    deps: {
      status: () => ({
        ctxTurns: runtime.ctx || DEFAULT_CONTEXT_TURNS,
        ctxBudget: options.budget || DEFAULT_CONTEXT_TOKEN_BUDGET,
        ctxTurnsStored: Math.ceil(store.length / 2),
        ctxTokensEstimated: estimateTokens(store),
        ...(options.statusOverride || {}),
      }),
      resetContext: (key) => {
        calls.reset.push(key)
        const count = store.length
        store.length = 0
        return count
      },
      persistRuntime: () => {
        calls.persist += 1
        return true
      },
    },
  }
  return {
    ctx,
    runtime,
    store,
    calls,
    run: (nextText = text) => {
      ctx.text = nextText
      ctx.parsed = parseCommand(nextText)
      return handleCommand(ctx)
    },
  }
}

// 极简离线 E2E：mock 模型 + mock QQ API + selftest 事件，不连接腾讯、不发真实消息。
async function runBudgetSelftest({ budget = 1, events = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-ctx-e2e-'))
  const stateDir = join(dir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const gatekeeperPath = join(dir, 'gatekeeper.log')
  writeFileSync(gatekeeperPath, '[窗口内 00:00-24:00]\n', 'utf8')
  const modelRequests = []
  const apiRequests = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      let body = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        body = null
      }
      if (String(req.url || '').startsWith('/v1/chat/completions')) {
        modelRequests.push({ path: req.url, body })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { content: '本鱼在' }, finish_reason: 'stop' }],
          usage: { total_tokens: 20, prompt_tokens: 10, completion_tokens: 10 },
        }))
        return
      }
      apiRequests.push({ path: req.url, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'MOCK_MSG_ID' }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const config = {
    mode: 'official-c2c',
    appId: 'TEST_APP_ID',
    appSecret: 'TEST_APP_SECRET',
    intents: ['C2C_MESSAGE_CREATE'],
    allowGroups: false,
    allowedOpenIds: [],
    allowedGroupIds: [],
    // v0.3.9：本文件只测「上下文裁剪/预算」，与注入位置无关；
    // 显式钉住 style=user，避免默认值改成 system 后消息条数多一条、预算口径跟着变而带偏断言。
    personaInjection: { style: 'user', kbUsePersona: false, rawUsePersona: false },
    groupMaxContextTurns: 20,
    groupRateLimitMsPerMember: 0,
    groupRateLimitMsPerGroup: 0,
    emoji: { enabled: false, scope: 'off' },
    vision: { enabled: false, scope: 'off', model: 'deepseek-flash', maxTokens: 2000, maxImages: 2, maxBytes: 5242880, timeoutMs: 60000 },
    quota: { enabled: false, perUserDaily: 100000, perGroupDaily: 1000000, warnAtRatio: 0.9, ownerExempt: true, exemptOpenIds: [] },
    model: {
      baseURL: `http://127.0.0.1:${port}/v1`,
      model: 'mock-model',
      apiKey: 'sk-local',
      maxTokens: 1000,
      timeoutMs: 20000,
      temperature: 0.7,
    },
    fallbackModel: {
      baseURL: `http://127.0.0.1:${port}/v1/fallback`,
      model: 'mock-fallback',
      apiKey: 'sk-local',
      maxTokens: 1000,
      timeoutMs: 20000,
    },
    personaFile: join(HERE, '..', 'persona', 'system-prompt-official.txt'),
    personaLimitChars: 6000,
    sandbox: false,
    logDir: 'logs',
    rateLimitMsPerUser: 0,
    maxContextTurns: 5,
    contextTokenBudget: budget,
  }
  const configPath = join(dir, 'config.json')
  const eventsPath = join(dir, 'events.json')
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')
  writeFileSync(eventsPath, JSON.stringify(events), 'utf8')
  const env = {
    ...process.env,
    QQBOT_OFFICIAL_CONFIG: configPath,
    QQBOT_STATE_DIR: stateDir,
    QQBOT_GATEKEEPER_LOG: gatekeeperPath,
    QQBOT_API_BASE: `http://127.0.0.1:${port}`,
    QQBOT_TEST_ACCESS_TOKEN: 'TEST_ACCESS_TOKEN',
    QQBOT_SELFTEST_EVENTS: eventsPath,
    QQBOT_COMMANDS: '',
    QQBOT_AVAILABILITY: 'off',
    QQBOT_CLAIM_TOKEN: '',
    // t38：预算断言按「人设+本轮」精算 token；时间行注入会带偏固定预算口径（同 style=user 钉住哲学）→ 本 E2E 关时间提示。
    QQBOT_TIME_HINT: '0',
  }
  let stdout = ''
  let stderr = ''
  let status = null
  try {
    status = await new Promise((resolve) => {
      const child = spawn(process.execPath, [join(HERE, 'bridge.mjs')], {
        cwd: HERE,
        windowsHide: true,
        env,
      })
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // ignore
        }
      }, 30000)
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve(code)
      })
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
  return { status, stdout, stderr, modelRequests, apiRequests }
}

// ---------------------------------------------------------------------------
// 1. 默认值与配置（10 条）
// ---------------------------------------------------------------------------

await test('DEFAULTS 默认轮数=20', () => {
  assert.equal(DEFAULTS.maxContextTurns, 20)
  assert.equal(DEFAULT_CONTEXT_TURNS, 20)
})

await test('DEFAULTS 群聊默认轮数=20', () => {
  assert.equal(DEFAULTS.groupMaxContextTurns, 20)
})

await test('DEFAULTS token 预算=65536', () => {
  assert.equal(DEFAULTS.contextTokenBudget, 65536)
  assert.equal(CONTEXT_TOKEN_BUDGET, 65536)
  assert.equal(DEFAULT_CONTEXT_TOKEN_BUDGET, 65536)
})

await test('MAX_CONTEXT_TURNS=50，commands 与 bridge 同源', () => {
  assert.equal(MAX_CONTEXT_TURNS, 50)
  assert.equal(COMMANDS_MAX_CONTEXT_TURNS, 50)
  assert.equal(CONTEXT_IMAGE_PLACEHOLDER, 800)
  assert.equal(CONTEXT_MESSAGE_OVERHEAD, 4)
})

await test('config.official.json：私聊/群=20，预算=65536', () => {
  const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''))
  assert.equal(config.maxContextTurns, 20)
  assert.equal(config.groupMaxContextTurns, 20)
  assert.equal(config.contextTokenBudget, 65536)
})

await test('resolveContextTurns：缺省 20、上限 50、越界按 50 封顶', () => {
  assert.equal(resolveContextTurns({}, {}), 20)
  assert.equal(resolveContextTurns({ maxContextTurns: 50 }, {}), 50)
  assert.equal(resolveContextTurns({ maxContextTurns: 99 }, {}), 50)
  assert.equal(resolveContextTurns({ maxContextTurns: 6 }, { ctx: 50 }), 50)
})

await test('resolveContextTurns：运行时 /ctx 覆盖优先', () => {
  assert.equal(resolveContextTurns({ maxContextTurns: 20 }, { ctx: 3 }), 3)
  assert.equal(resolveContextTurns({ maxContextTurns: 20 }, { ctx: 0 }), 20)
  assert.equal(resolveContextTurns({ maxContextTurns: 20 }, { ctx: 51 }), 20)
})

await test('resolveGroupSettings：显式 20 生效；直接调用缺字段仍回落 4（DEFAULTS 提供 20）', () => {
  assert.equal(resolveGroupSettings({ groupMaxContextTurns: 20 }).maxContextTurns, 20)
  assert.equal(resolveGroupSettings({}).maxContextTurns, 4)
  assert.equal(resolveGroupSettings({ groupMaxContextTurns: 51 }).maxContextTurns, 4)
})

await test('resolveGroupContextTurns：默认 20、运行时覆盖 50 生效', () => {
  assert.equal(resolveGroupContextTurns({ groupMaxContextTurns: 20 }, {}), 20)
  assert.equal(resolveGroupContextTurns({ groupMaxContextTurns: 20 }, { ctx: 50 }), 50)
  assert.equal(resolveGroupContextTurns({ groupMaxContextTurns: 20 }, { ctx: 3 }), 3)
})

await test('resolveGroupContextTurns：运行时 51 越界 → 回落配置 20', () => {
  assert.equal(resolveGroupContextTurns({ groupMaxContextTurns: 20 }, { ctx: 51 }), 20)
})

await test('resolveContextBudget：缺省/非法回落 65536，显式值生效', () => {
  assert.equal(resolveContextBudget({}), 65536)
  assert.equal(resolveContextBudget({ contextTokenBudget: 8192 }), 8192)
  assert.equal(resolveContextBudget({ contextTokenBudget: 0 }), 65536)
  assert.equal(resolveContextBudget({ contextTokenBudget: '4096' }), 4096)
})

// ---------------------------------------------------------------------------
// 2. estimateTokens 口径（11 条）
// ---------------------------------------------------------------------------

await test('estimateTextTokens：纯中文 4 字 → ceil(4/1.5)=3', () => {
  assert.equal(estimateTextTokens('你好世界'), 3)
})

await test('estimateTextTokens：纯 ASCII 11 字 → ceil(11/4)=3', () => {
  assert.equal(estimateTextTokens('hello world'), 3)
})

await test('estimateTextTokens：中英混合分别上取整后相加', () => {
  // 中文 2 字 → 2；ASCII 5 字 → 2；合计 4
  assert.equal(estimateTextTokens('你好hello'), 4)
})

await test('estimateTextTokens：emoji/全角按非 ASCII（1/1.5 上取整）', () => {
  assert.equal(estimateTextTokens('🐟'), 1)
  assert.equal(estimateTextTokens('，，'), 2)
})

await test('estimateTextTokens：空串 = 0', () => {
  assert.equal(estimateTextTokens(''), 0)
  assert.equal(estimateTextTokens(null), 0)
})

await test('estimateTokens：空数组 = 0', () => {
  assert.equal(estimateTokens([]), 0)
  assert.equal(estimateTokens(null), 0)
})

await test('estimateTokens：每条消息 +4 开销', () => {
  assert.equal(estimateTokens([msg('abcd')]), 1 + 4)
  assert.equal(estimateTokens([msg('abcd'), msg('efgh')]), (1 + 4) * 2)
})

await test('estimateTokens：纯中文消息 = 字符/1.5 + 4', () => {
  assert.equal(estimateTokens([msg('你好世界')]), 3 + 4)
})

await test('estimateTokens：视觉多模态图片按 800 占位', () => {
  const messages = [{
    role: 'user',
    content: [
      { type: 'text', text: 'abcd' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
    ],
  }]
  assert.equal(estimateTokens(messages), 1 + 800 * 2 + 4)
})

await test('estimateTokens：base64 原串不计入（长短 data URL 同值）', () => {
  const build = (payload) => [{
    role: 'user',
    content: [
      { type: 'text', text: 'hi' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${payload}` } },
    ],
  }]
  const short = estimateTokens(build('A'.repeat(16)))
  const long = estimateTokens(build('A'.repeat(200000)))
  assert.equal(short, long)
})

await test('estimateTokens：非消息对象被忽略，不产生开销', () => {
  assert.equal(estimateTokens([null, {}, { role: 'user', content: 'abcd' }]), 5)
})

// ---------------------------------------------------------------------------
// 3. trimHistoryForBudget 双约束（10 条）
// ---------------------------------------------------------------------------

await test('轮数边界：20 轮以内原样保留', () => {
  const history = historyOf(20, '你好', 2)
  const plan = trimHistoryForBudget({ history, userMessage: msg('问题'), budget: 65536, maxTurns: 20 })
  assert.equal(plan.messages, 40)
  assert.equal(plan.turns, 20)
  assert.equal(plan.droppedTurns, 0)
  assert.equal(plan.trimmed, false)
  assert.equal(plan.minApplied, false)
})

await test('轮数边界：maxTurns=1 只保留最近 1 轮', () => {
  const history = historyOf(5, 'a', 1)
  const plan = trimHistoryForBudget({ history, userMessage: msg('a'), budget: 65536, maxTurns: 1 })
  assert.equal(plan.messages, 2)
  assert.equal(plan.turns, 1)
  assert.equal(plan.droppedTurns, 4)
  assert.deepEqual(plan.history.map((item) => item.content), ['a', 'a'])
})

await test('轮数边界：maxTurns=50 可保留 50 轮', () => {
  const history = historyOf(50, 'a', 1)
  const plan = trimHistoryForBudget({ history, userMessage: msg('a'), budget: 65536, maxTurns: 50 })
  assert.equal(plan.messages, 100)
  assert.equal(plan.turns, 50)
  assert.equal(plan.droppedTurns, 0)
})

await test('轮数边界：60 轮 + maxTurns=50 → 丢最旧 10 轮', () => {
  const history = historyOf(60, 'a', 1)
  const plan = trimHistoryForBudget({ history, userMessage: msg('a'), budget: 65536, maxTurns: 50 })
  assert.equal(plan.messages, 100)
  assert.equal(plan.droppedTurns, 10)
  assert.equal(plan.history[0].content, 'a')
})

await test('超预算：从最旧轮开始丢，保留最近的连续历史', () => {
  // 每条 40 ASCII = 10 + 4 = 14；5 轮=140；本轮固定 5；预算 100 → 丢最旧 2 轮后 89。
  const history = historyOf(5, 'a', 40)
  const plan = trimHistoryForBudget({ history, userMessage: msg('abcd'), budget: 100, maxTurns: 50 })
  assert.equal(plan.droppedTurns, 2)
  assert.equal(plan.messages, 6)
  assert.equal(plan.tokensEstimated, 5 + 6 * 14)
  assert.equal(plan.tokensEstimated <= 100, true)
  assert.equal(plan.history[0].content, history[4].content)
  assert.equal(plan.history[plan.history.length - 1].content, history[history.length - 1].content)
})

await test('超预算边界：预算刚好够最近 1 轮 → 保留 1 轮', () => {
  const history = historyOf(5, 'a', 40)
  const plan = trimHistoryForBudget({ history, userMessage: msg('abcd'), budget: 33, maxTurns: 50 })
  assert.equal(plan.messages, 2)
  assert.equal(plan.droppedTurns, 4)
  assert.equal(plan.minApplied, false)
  assert.equal(plan.tokensEstimated, 33)
})

await test('预算极小：连 1 轮都放不下 → 只发本轮（history 清空、minApplied）', () => {
  const history = historyOf(5, 'a', 40)
  const plan = trimHistoryForBudget({ history, userMessage: msg('abcd'), budget: 10, maxTurns: 50 })
  assert.equal(plan.history.length, 0)
  assert.equal(plan.messages, 0)
  assert.equal(plan.turns, 0)
  assert.equal(plan.minApplied, true)
  assert.equal(plan.tokensEstimated, 5, '只发本轮：估算只含本轮用户消息')
})

await test('预算为 0：不报错，只发本轮', () => {
  const plan = trimHistoryForBudget({ history: historyOf(2, 'a', 1), userMessage: msg('a'), budget: 0 })
  assert.equal(plan.history.length, 0)
  assert.equal(plan.minApplied, true)
  assert.equal(plan.budget, 0)
})

await test('图片占位计入预算：2 张图占 1600，预算 1000 → 丢光历史', () => {
  const plan = trimHistoryForBudget({
    history: historyOf(2, 'a', 1),
    userMessage: msg('abcd'),
    budget: 1000,
    imageCount: 2,
  })
  assert.equal(plan.history.length, 0)
  assert.equal(plan.minApplied, true)
  assert.equal(plan.tokensEstimated, 5 + 2 * 800)
})

await test('人设+本轮超预算：无历史也标记 minApplied（仍发本轮）', () => {
  const personaText = '本鱼'
  const expected = estimateTokens([{ role: 'user', content: buildUserPreamble(personaText, 'hi') }])
  const plan = trimHistoryForBudget({ history: [], personaText, userText: 'hi', budget: 1 })
  assert.equal(plan.history.length, 0)
  assert.equal(plan.minApplied, true)
  assert.equal(plan.tokensEstimated, expected)
})

await test('不修改传入的 history 数组/消息对象', () => {
  const history = historyOf(5, 'a', 40)
  const snapshot = JSON.parse(JSON.stringify(history))
  trimHistoryForBudget({ history, userMessage: msg('abcd'), budget: 10 })
  assert.deepEqual(history, snapshot)
})

// ---------------------------------------------------------------------------
// 4. 指令 /ctx 与 /new（10 条）
// ---------------------------------------------------------------------------

await test('/ctx 无参：显示当前/上限/实际保留/估算 token/预算', () => {
  const store = [msg('你好'), msg('本鱼在'), msg('第三句')]
  const harness = makeCommandContext('/ctx', { store })
  return harness.run().then((result) => {
    assert.equal(result.executed, true)
    assert.ok(result.reply.includes('ctx=20'), result.reply)
    assert.ok(result.reply.includes('上限 50'), result.reply)
    assert.ok(result.reply.includes('实际保留 2 轮'), result.reply)
    assert.ok(result.reply.includes('估算 18 token'), result.reply)
    assert.ok(result.reply.includes('预算 65536'), result.reply)
  })
})

await test('/ctx 1 接受并持久化', async () => {
  const harness = makeCommandContext('/ctx 1')
  const result = await harness.run()
  assert.equal(harness.runtime.ctx, 1)
  assert.equal(harness.calls.persist, 1)
  assert.ok(result.reply.includes('ctx=1'))
})

await test('/ctx 20 接受（默认值）', async () => {
  const harness = makeCommandContext('/ctx 20')
  const result = await harness.run()
  assert.equal(harness.runtime.ctx, 20)
  assert.ok(result.reply.includes('ctx=20'))
})

await test('/ctx 50 接受（新上限）', async () => {
  const harness = makeCommandContext('/ctx 50')
  const result = await harness.run()
  assert.equal(harness.runtime.ctx, 50)
  assert.ok(result.reply.includes('ctx=50'))
  assert.ok(result.reply.includes('历史最多 100 条消息'))
})

await test('/ctx 0 拒绝且不写 runtime', async () => {
  const harness = makeCommandContext('/ctx 0')
  const result = await harness.run()
  assert.equal(harness.runtime.ctx, null)
  assert.ok(result.reply.includes('1~50'))
  assert.equal(harness.calls.persist, 0)
})

await test('/ctx 51 拒绝（越界文案 1~50）', async () => {
  const harness = makeCommandContext('/ctx 51')
  const result = await harness.run()
  assert.equal(harness.runtime.ctx, null)
  assert.ok(result.reply.includes('用法：/ctx [1~50]'))
})

await test('/ctx 99 仍拒绝', async () => {
  const harness = makeCommandContext('/ctx 99')
  const result = await harness.run()
  assert.equal(harness.runtime.ctx, null)
  assert.ok(result.reply.includes('1~50'))
})

await test('/new 清空后 /ctx 从 0 计', async () => {
  const store = [msg('历史问'), msg('历史答')]
  const harness = makeCommandContext('/new', { store })
  const reset = await harness.run()
  assert.ok(reset.reply.includes('已新建对话'))
  assert.equal(harness.calls.reset[0], 'MEMBER_0001')
  const view = await harness.run('/ctx')
  assert.ok(view.reply.includes('实际保留 0 轮'), view.reply)
  assert.ok(view.reply.includes('估算 0 token'), view.reply)
})

await test('群聊上下文键：同群不同人 / 不同群互不相同', () => {
  const a = contextKeyOf({ channel: 'group', groupOpenid: 'G1', memberOpenid: 'A' })
  const b = contextKeyOf({ channel: 'group', groupOpenid: 'G1', memberOpenid: 'B' })
  const c = contextKeyOf({ channel: 'group', groupOpenid: 'G2', memberOpenid: 'A' })
  assert.equal(a, 'group:G1:A')
  assert.notEqual(a, b)
  assert.notEqual(a, c)
  assert.equal(contextKeyOf({ channel: 'c2c', openid: 'A' }), 'A')
})

await test('群聊 /new 清空的是 group:<gid>:<member> 键，不是 openid', async () => {
  const harness = makeCommandContext('/new', {
    channel: 'group',
    groupOpenid: 'G1',
    openid: 'A',
    contextKey: 'group:G1:A',
  })
  const result = await harness.run()
  assert.equal(result.executed, true)
  await harness.run('/new')
  assert.deepEqual(harness.calls.reset, ['group:G1:A', 'group:G1:A'])
})

await test('status 缺 ctxTurns 时 /ctx 回落默认 20（不显示 6）', async () => {
  const harness = makeCommandContext('/ctx', { statusOverride: { ctxTurns: undefined, ctxBudget: undefined } })
  const result = await harness.run()
  assert.ok(result.reply.includes('ctx=20'), result.reply)
  assert.ok(result.reply.includes('预算 65536'), result.reply)
})

await test('/help owner 视图的 /ctx 说明已同步 1~50', () => {
  const view = formatHelp({ audience: 'owner' })
  assert.ok(view.includes('/ctx [n]'))
  assert.ok(view.includes('1~50'))
})

// ---------------------------------------------------------------------------
// 5. 离线 E2E：预算=1 时只发本轮（mock 模型 / mock QQ API，不连腾讯）
// ---------------------------------------------------------------------------

await test('E2E：预算=1 → 两次请求都只发本轮 1 条消息，且日志记 context_trim_min', async () => {
  const events = [
    {
      event: 'C2C_MESSAGE_CREATE',
      data: {
        id: 'CTX_E2E_1',
        content: '第一句',
        timestamp: '2026-10-21T09:00:00+08:00',
        author: { user_openid: 'CTX_E2E_USER' },
      },
    },
    {
      event: 'C2C_MESSAGE_CREATE',
      data: {
        id: 'CTX_E2E_2',
        content: '第二句',
        timestamp: '2026-10-21T09:00:01+08:00',
        author: { user_openid: 'CTX_E2E_USER' },
      },
    },
  ]
  const run = await runBudgetSelftest({ budget: 1, events })
  assert.equal(run.status, 0, `子进程退出码应为 0，实际 ${run.status}；stderr=${run.stderr.slice(0, 300)}`)
  assert.equal(run.modelRequests.length, 2, '两条消息都应调用模型（预算小不报错）')
  for (const [index, request] of run.modelRequests.entries()) {
    const messages = request.body?.messages || []
    assert.equal(messages.length, 1, `第 ${index + 1} 次请求应只发本轮 1 条消息，实际 ${messages.length}`)
  }
  assert.ok(String(run.stdout).includes('context_trim_min'), '应记录 context_trim_min')
  assert.ok(String(run.stdout).includes('"budget":1'), '日志应带 budget=1')
  assert.equal(run.apiRequests.filter((item) => item.path.startsWith('/v2/users/')).length, 2)
})

await test('E2E：预算只够最近 1 轮 → 第 3 次请求丢最旧 1 轮（messages=3）并记 context_trim', async () => {
  const personaText = readFileSync(join(HERE, '..', 'persona', 'system-prompt-official.txt'), 'utf8')
  // 固定部分 = 人设 + 本轮（'第三句'）；每轮历史约 12 token（用户 6 + 助手 6）。
  const fixed = estimateTokens([{ role: 'user', content: buildUserPreamble(personaText, '第三句') }])
  const budget = fixed + 17
  const makeEvent = (id, content) => ({
    event: 'C2C_MESSAGE_CREATE',
    data: {
      id,
      content,
      timestamp: '2026-10-21T09:10:00+08:00',
      author: { user_openid: 'CTX_E2E_TRIM_USER' },
    },
  })
  const run = await runBudgetSelftest({
    budget,
    events: [
      makeEvent('CTX_TRIM_1', '第一句'),
      makeEvent('CTX_TRIM_2', '第二句'),
      makeEvent('CTX_TRIM_3', '第三句'),
    ],
  })
  assert.equal(run.status, 0, `子进程退出码应为 0，实际 ${run.status}；stderr=${run.stderr.slice(0, 300)}`)
  assert.equal(run.modelRequests.length, 3)
  const third = run.modelRequests[2].body?.messages || []
  assert.equal(third.length, 3, `第 3 次请求应保留最近 1 轮 + 本轮 = 3 条，实际 ${third.length}`)
  const text = String(run.stdout)
  assert.ok(text.includes('"event":"context_trim"'), '应记录 context_trim')
  assert.ok(text.includes('"droppedTurns":1'), '应丢最旧 1 轮')
  assert.ok(text.includes('"budget":' + String(budget)), '日志应带实际预算')
})

// ---------------------------------------------------------------------------

console.log('')
console.log(`总计 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed === 0 ? '结果：PASS' : '结果：FAIL')
process.exitCode = failed === 0 ? 0 : 1
