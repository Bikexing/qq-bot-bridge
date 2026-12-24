#!/usr/bin/env node
// memextract.mjs — t39 F3：记忆抽取（8085）+ 落盘（复用 c2 的 embedding/写入原语）。
import {
  MEMORY_DIM, appendMemoryRecord, embedText, memoryFilePath, readMemoryRecords, resolveMemoryConfig,
} from './c2.mjs'

export const EXTRACT_TIMEOUT_MS = 10000

export function buildExtractMessages(text = '') {
  // 注意：8085 会替换/丢弃客户端 system 消息（见 2026-11-09 人设问题），
  // 所以抽取指令必须放在 user 消息里，否则模型看不到 JSON 约束。
  const body = String(text ?? '').slice(0, 1200)
  return [
    {
      role: 'user',
      content: [
        '任务：从下面这句用户发言里抽取值得长期记住的事实（偏好、身份、长期约定、重要实体）。',
        '只输出 JSON：{"facts":[{"text":"一句中文事实（≤40字）","importance":0.0-1.0}]}',
        '没有值得记的就输出 {"facts":[]}；不要解释、不要多余字段。',
        '',
        `发言：${body}`,
      ].join('\n'),
    },
  ]
}

export function parseExtracted(raw = '') {
  const text = String(raw ?? '').trim().replace(/^```(?:json)?/iu, '').replace(/```$/u, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const data = JSON.parse(text.slice(start, end + 1))
      const facts = Array.isArray(data?.facts) ? data.facts : []
      return facts
        .map((f) => ({ text: String(f?.text ?? '').trim().slice(0, 200), importance: Math.max(0, Math.min(1, Number(f?.importance) || 0.5)) }))
        .filter((f) => f.text)
        .slice(0, 6)
    } catch { /* 落到空 */ }
  }
  return []
}

/** 调 8085 抽取（temp .3、max_tokens 200、10s、x-kb-mode off）；失败返回 []（调用方只 warn）。 */
export async function extractFacts(text = '', {
  fetchImpl = fetch, baseURL = 'http://127.0.0.1:8085/v1/chat/completions', model = 'deepseek-flash-kb', timeoutMs = EXTRACT_TIMEOUT_MS,
} = {}) {
  try {
    const res = await fetchImpl(baseURL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kb-mode': 'off' },
      body: JSON.stringify({ model, temperature: 0.3, max_tokens: 200, stream: false, messages: buildExtractMessages(text) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res || res.ok === false) return []
    const data = await res.json()
    return parseExtracted(data?.choices?.[0]?.message?.content ?? '')
  } catch { return [] }
}

/** 写入 JSONL（embedding 写入即算；embedding 失败仍写，退关键词召回）。 */
export async function saveFacts(facts = [], {
  dir, memberOpenid, scope = 'group', now = Date.now(), embed = embedText, fsImpl = undefined,
} = {}) {
  const saved = []
  for (const fact of Array.isArray(facts) ? facts : []) {
    const embedding = await embed(fact.text)
    const record = {
      id: `m_${now}_${saved.length}`,
      kind: 'fact',
      text: fact.text,
      importance: Number(fact.importance) || 0.5,
      createdAt: now,
      lastHitAt: 0,
      pinned: false,
      groups: scope === 'group' ? ['*'] : [],
      embedding: Array.isArray(embedding) && embedding.length === MEMORY_DIM ? embedding : null,
    }
    appendMemoryRecord(dir, memberOpenid, { ...record, scope }, fsImpl ? { fsImpl } : undefined)
    saved.push(record)
  }
  return saved
}

/** 记忆指令执行（秒回文案；不含正文日志）。 */
export function runMemoryCommand(cmd = {}, {
  dir, memberOpenid, scope = 'group', now = Date.now(), fsImpl = undefined,
} = {}) {
  const name = cmd.cmd
  if (name === 'remember') {
    const record = {
      id: `m_${now}_pin`, kind: 'fact', text: cmd.text, importance: 0.8, createdAt: now, lastHitAt: 0, pinned: true,
      groups: scope === 'group' ? ['*'] : [], embedding: null,
    }
    appendMemoryRecord(dir, memberOpenid, { ...record, scope }, fsImpl ? { fsImpl } : undefined)
    return { reply: `记住了：${cmd.text}`, count: 1 }
  }
  const rows = readMemoryRecords(dir, memberOpenid, scope, fsImpl ? { fsImpl } : undefined)
  if (name === 'forget') {
    const target = String(cmd.target ?? '').trim()
    if (!target) return { reply: '要忘掉什么？用「忘掉 <关键词>」告诉我。', count: 0 }
    const keep = rows.filter((r) => !String(r.text ?? '').includes(target))
    const removed = rows.length - keep.length
    if (removed > 0) {
      const file = memoryFilePath(dir, memberOpenid, scope)
      try {
        fsImpl?.writeFileSync?.(file, `${keep.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
      } catch { /* 忽略 */ }
    }
    return { reply: removed ? `忘掉了 ${removed} 条相关记忆。` : '没找到相关记忆。', count: removed }
  }
  if (name === 'list') {
    const top = rows.slice(-5).map((r, i) => `${i + 1}. ${String(r.text ?? '').slice(0, 40)}`)
    return { reply: rows.length ? `我记得 ${rows.length} 条，最近：\n${top.join('\n')}` : '还没有记忆。', count: rows.length }
  }
  if (name === 'stats') {
    const pinned = rows.filter((r) => r.pinned).length
    const withVec = rows.filter((r) => Array.isArray(r.embedding)).length
    return { reply: `记忆统计：共 ${rows.length} 条（钉住 ${pinned}，有向量 ${withVec}）。`, count: rows.length }
  }
  if (name === 'tidy') {
    const keep = rows.filter((r) => r.pinned || (Number(r.importance) || 0) >= 0.3)
    return { reply: `整理完成：保留 ${keep.length}/${rows.length} 条（钉住或重要度≥0.3）。`, count: keep.length }
  }
  return { reply: '', count: 0 }
}

export function memoryEnabled(source = null, env = process.env) {
  return resolveMemoryConfig(source, env).enabled === true
}


/**
 * t42 W1：回复/入站后异步抽取（不阻塞）。角色扮演/场景轮次跳过；memory.enabled=false 直接返回。
 * @returns {Promise<{skipped:boolean, reason?:string, count?:number}>}
 */
export async function scheduleMemoryExtract({ source, memberOpenid, scope = 'group', text = '', log = () => {}, now = Date.now(), extract = extractFacts, save = saveFacts, dir, embed } = {}) {
  if (!memoryEnabled(source)) return { skipped: true, reason: 'disabled' }
  if (!String(memberOpenid ?? '').trim()) return { skipped: true, reason: 'no_member' }
  if (source?.roleplay?.enabled === true || source?.personaMode === 'roleplay' || source?.scene?.enabled === true) {
    return { skipped: true, reason: 'roleplay' }
  }
  const body = String(text ?? '').trim()
  if (!body) return { skipped: true, reason: 'empty' }
  try {
    const facts = await extract(body)
    if (!facts.length) return { skipped: false, count: 0 }
    const resolvedDir = dir || (await import('./c2.mjs')).resolveMemoryConfig(source).dir
    const saved = await save(facts, { dir: resolvedDir, memberOpenid, scope, now, embed: embed || (await import('./c2.mjs')).embedText })
    log('info', 'memory_extracted', { count: saved.length, chars: body.length })
    return { skipped: false, count: saved.length }
  } catch (error) {
    log('warn', 'memory_extract_failed', { error: String(error?.message ?? error).slice(0, 120) })
    return { skipped: false, count: 0, error: true }
  }
}
