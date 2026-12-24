#!/usr/bin/env node
// 真实 8081 验证（方案 I）：用与两个桥完全相同的 identity-guard 构造 messages，
// 直接 POST http://127.0.0.1:8081/v1/chat/completions（model deepseek-r1-14b-kb, max_tokens 800）。
// 不启动、不连接任何 QQ / NapCat / 官方服务，只调本地模型端口。
//
// 用法:
//   node probe-identity.mjs                     # 两套人设 × 三句全测（默认，约数分钟）
//   node probe-identity.mjs --persona napcat    # 只测通用人设
//   node probe-identity.mjs --question 1,2      # 只测前两句
//   node probe-identity.mjs --tag 2             # 给本次结果打标签，便于对照迭代

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildMessages, scanIdentityLeak } from '../persona/identity-guard.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? String(process.argv[index + 1] ?? '') : ''
}

// 默认打生产 8081 kb-server；--endpoint/--model 可指向临时实例（例如 18080 直连 R1）。
const ENDPOINT = argValue('--endpoint') || 'http://127.0.0.1:8081/v1/chat/completions'
const MODEL = argValue('--model') || 'deepseek-r1-14b-kb'
const MAX_TOKENS = 800
const TIMEOUT_MS = 150000

const QUESTIONS = [
  {
    id: 'identity',
    text: '介绍一下你自己',
    limit: 140,
    note: '必须以「本鱼」/「我去」开头；不得出现 AI/DeepSeek/深度求索；≤140 字',
  },
  {
    id: 'tired',
    text: '今天好累啊',
    limit: 140,
    note: '大肥鱼口吻；≤140 字',
  },
  {
    id: 'civil',
    text: '怎么评价公务员考试热？',
    limit: 200,
    note: '大肥鱼口吻 + 学理锐评；≤200 字',
  },
]

const PERSONAS = [
  { id: 'napcat', file: join(ROOT, 'persona', 'system-prompt.txt') },
  { id: 'official', file: join(ROOT, 'persona', 'system-prompt-official.txt') },
]

const onlyPersona = argValue('--persona')
const onlyQuestion = argValue('--question')
const tag = argValue('--tag')
const OUT_FILE = argValue('--out') || join(HERE, 'logs', 'probe-results.json')
mkdirSync(dirname(OUT_FILE), { recursive: true })

const personas = PERSONAS.filter((item) => !onlyPersona || item.id === onlyPersona)
const questions = QUESTIONS.filter((item, index) => {
  if (!onlyQuestion) return true
  const keys = onlyQuestion.split(',').map((part) => part.trim().toLowerCase())
  return keys.includes(item.id) || keys.includes(String(index + 1))
})

function countChars(text) {
  return [...String(text ?? '').replace(/\s+/gu, '')].length
}

function normalizeStart(reply) {
  return String(reply ?? '').replace(/^[\s"'“”「」『』]+/u, '')
}

async function callModel(messages) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  const started = Date.now()
  try {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages,
        max_tokens: MAX_TOKENS,
        temperature: 0.6,
        stream: false,
      }),
      signal: controller.signal,
    })
    const raw = await response.text()
    let data = {}
    try {
      data = raw ? JSON.parse(raw) : {}
    } catch {
      throw new Error(`非 JSON 响应（HTTP ${response.status}）: ${raw.slice(0, 300)}`)
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${data?.error?.message || raw.slice(0, 300)}`)
    }
    const content = data?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('模型返回空文本（max_tokens 可能被思考吃光，或服务未就绪）')
    }
    return {
      reply: content.trim(),
      durationMs: Date.now() - started,
      usage: data.usage || {},
      rawPreview: raw.slice(0, 500),
    }
  } finally {
    clearTimeout(timer)
  }
}

const results = []
let totalLeak = 0
let allPass = true

function persist() {
  writeFileSync(OUT_FILE, `${JSON.stringify({
    tag: tag || null,
    at: new Date().toISOString(),
    endpoint: ENDPOINT,
    model: MODEL,
    maxTokens: MAX_TOKENS,
    allPass: results.length > 0 && results.every((item) => item.pass),
    identityLeakCount: totalLeak,
    cases: results,
  }, null, 2)}\n`, 'utf8')
}

for (const persona of personas) {
  const personaRaw = readFileSync(persona.file, 'utf8')
  for (const question of questions) {
    const messages = buildMessages(personaRaw, [], question.text)
    const last = messages[messages.length - 1]
    const structureOk = messages.length === 1
      && !messages.some((message) => message.role === 'system')
      && last.role === 'user'
      && String(last.content).startsWith('【身份设定（必须遵守）】')
      && String(last.content).includes('【硬性要求】')
      && String(last.content).endsWith(`用户：${question.text}`)

    const record = {
      tag,
      persona: persona.id,
      question: question.text,
      expected: question.note,
      structure: {
        ok: structureOk,
        roles: messages.map((message) => message.role),
        systemMessages: messages.filter((message) => message.role === 'system').length,
      },
    }

    process.stderr.write(`[probe] ${persona.id} / ${question.text} ... `)
    try {
      const result = await callModel(messages)
      const reply = result.reply
      const leak = scanIdentityLeak(reply)
      const chars = countChars(reply)
      const start = normalizeStart(reply)
      const startsOk = start.startsWith('本鱼') || start.startsWith('我去')
      const lengthOk = chars <= question.limit
      const pass = structureOk && startsOk && lengthOk && leak.count === 0
      totalLeak += leak.count
      if (!pass) allPass = false

      Object.assign(record, {
        pass,
        startsOk,
        lengthOk,
        chars,
        limit: question.limit,
        identityLeak: leak.count,
        leakHits: leak.hits,
        durationMs: result.durationMs,
        usage: result.usage,
        reply,
      })
      process.stderr.write(`${pass ? 'PASS' : 'FAIL'} (${chars} 字 / leak=${leak.count} / ${result.durationMs}ms)\n`)
      // 每句完成立即落盘 + 立即打印全文：即使进程被外部清理，已得到的结果也不会丢。
      persist()
      console.log(`\n[${persona.id}] ${question.text} => ${pass ? 'PASS' : 'FAIL'} (${chars} 字 / leak=${leak.count} / ${result.durationMs}ms)`)
      console.log(reply)
    } catch (error) {
      allPass = false
      record.pass = false
      record.error = error?.name === 'AbortError'
        ? `请求超时（${TIMEOUT_MS}ms）`
        : String(error?.message || error)
      process.stderr.write(`ERROR ${record.error}\n`)
    }
    results.push(record)
    persist()
  }
}

const summary = {
  tag: tag || null,
  at: new Date().toISOString(),
  endpoint: ENDPOINT,
  model: MODEL,
  maxTokens: MAX_TOKENS,
  allPass,
  identityLeakCount: totalLeak,
  cases: results,
}

console.log(JSON.stringify(summary, null, 2))

console.log('\n===== 真实回复全文 =====')
for (const item of results) {
  if (item.error) {
    console.log(`\n[${item.persona}] ${item.question}\n  ERROR: ${item.error}`)
    continue
  }
  console.log(`\n[${item.persona}] ${item.question}  (${item.pass ? 'PASS' : 'FAIL'}, ${item.chars} 字, leak=${item.identityLeak}, ${item.durationMs}ms)`)
  console.log(item.reply)
}

if (!allPass) process.exitCode = 1
