#!/usr/bin/env node
// KB 相关性自判护栏（t22）——防「关键词撞车就硬套资料」式答非所问。
//
// 摸底结论（决定方案）：云端 KB 由 8085 在**服务端**把资料拼进 prompt，bridge 只拿得到
// `x-kb-ref-chars` 头，拿不到片段正文；`GET /kb/search` 的 hits 只有 src/topic/title/score/
// titleBoost/matchedTitle/titleMatch/vecScore/ftsNorm/vecNorm，**没有正文片段**（带 full=1/text=1 也一样）。
// 因此无法在适配层对「问题 vs 片段」算余弦做过滤（那需要改 8081/8085，超出本任务边界）。
// 择优方案：①用 /kb/search 的元数据先判「这次检索到底靠不靠谱」（命中数/标题精确度/得分），
// ②把判定结果变成注入 prompt 的强约束护栏：先逐条自检是否直接回应用户问题，不相关就丢弃并如实说没查到。

export const KB_GUARD_ENV = 'QQBOT_KB_GUARD'
export const KB_GUARD_MARK = '【KB 相关性自检】'
export const KB_SEARCH_BASE_ENV = 'QQBOT_KB_SEARCH_BASE'

// 护栏探查超时：实测单次 /kb/search 可到 1347ms（8090 向量服务缺席时更慢），
// 1500ms 太紧会让护栏偶发超时、白白降级成「没查到」；统一放宽到 2500ms（两处默认值都取这里）。
export const KB_GUARD_TIMEOUT_MS = 2500

// strong 的「字面重叠」门槛（t2）：只看 score 会把无关条目判成强相关——
// 「我的世界红石电路怎么搭？」命中 連贏/阮子健/布氏樹蛙 也 score≈0.6（matchedTitle=false）→ strong。
// 查询有效词（≥2 字、去停用词）与命中标题/短摘的重叠命中数 ≥2，或比例 ≥0.34，才算 strong；否则降 weak。
export const KB_GUARD_MIN_OVERLAP = 2
export const KB_GUARD_MIN_OVERLAP_RATIO = 0.34

// 中文没有分词器：用 2 字滑窗当「词」，再剔掉这些纯功能词组合，免得疑问句被当成命中。
const STOP_BIGRAMS = new Set([
  '怎么', '什么', '如何', '为何', '为什', '哪些', '哪个', '多少', '请问', '帮我', '告诉',
  '一下', '可以', '能否', '是否', '这个', '那个', '我们', '你们', '他们', '就是', '还是',
  '以及', '因为', '所以', '但是', '如果', '可是', '然后', '现在', '刚才', '之前', '之后',
  '里面', '东西', '一个', '一些', '有没', '没有', '知道', '觉得', '应该', '需要', '能够',
  '可能', '时候', '问题', '意思', '区别', '举例', '例子', '说明', '它是', '是不',
])

/** 护栏开关：默认开；QQBOT_KB_GUARD=0/off/false 关闭。 */
export function kbGuardEnabled(env = process.env) {
  const raw = String(env?.[KB_GUARD_ENV] ?? '').trim().toLowerCase()
  if (!raw) return true
  return !['0', 'off', 'false', 'no'].includes(raw)
}

/** 取查询的「有效词」：latin/数字 ≥2 字符；中文按 2 字滑窗并去掉功能词组合。 */
export function queryTerms(question = '') {
  const text = String(question ?? '').toLowerCase()
  const terms = new Set()
  for (const match of text.matchAll(/[a-z0-9][a-z0-9._+-]*/gu)) {
    if (match[0].length >= 2) terms.add(match[0])
  }
  for (const match of text.matchAll(/[\u3400-\u9fff]+/gu)) {
    const run = match[0]
    for (let i = 0; i + 1 < run.length; i += 1) {
      const bigram = run.slice(i, i + 2)
      if (STOP_BIGRAMS.has(bigram)) continue
      terms.add(bigram)
    }
  }
  return [...terms]
}

/**
 * 查询与命中条目的字面重叠：hits 的元数据通常只有 title（服务端不给正文片段），
 * 若哪天给了 snippet/summary/text 就一并纳入 haystack。返回 { matched, total, ratio, terms }。
 */
export function literalOverlap(question = '', hit = null) {
  const terms = queryTerms(question)
  if (!terms.length) return { matched: 0, total: 0, ratio: 0, terms: [] }
  const hayParts = []
  for (const key of ['title', 'snippet', 'summary', 'text', 'desc', 'excerpt']) {
    const value = hit?.[key]
    if (typeof value === 'string' && value) hayParts.push(value)
  }
  const hay = hayParts.join(' ').toLowerCase()
  const matchedTerms = hay ? terms.filter((term) => hay.includes(term)) : []
  // 分母封顶 6：长问句不该因为字多就把比例压到永远达不到阈值。
  const ratio = matchedTerms.length / Math.min(terms.length, 6)
  return {
    matched: matchedTerms.length,
    total: terms.length,
    ratio: Math.min(1, Number(ratio.toFixed(3))),
    terms: matchedTerms.slice(0, 8),
  }
}

/**
 * 检索结果的「可信度」分级：strong=标题精确命中，或「分数够高 **且** 字面有重叠」；
 * weak=分数够但字面不沾边（检索退化，如 t2 的 連贏/阮子健/布氏樹蛙）、或标题只词面相近；none=无命中。
 * 不传 question 时（老调用/单测）退化为纯分数判定，语义与 t22 一致。
 */
export function classifyHits(hits = [], {
  strongScore = 0.6,
  question = '',
  minOverlap = KB_GUARD_MIN_OVERLAP,
  minOverlapRatio = KB_GUARD_MIN_OVERLAP_RATIO,
} = {}) {
  const list = Array.isArray(hits) ? hits.filter((h) => h && typeof h === 'object') : []
  if (list.length === 0) {
    return { verdict: 'none', hits: 0, top: null, exactTitle: false, overlap: { matched: 0, total: 0, ratio: 0 } }
  }
  const top = list[0]
  const exactTitle = top.titleMatch === 'exact' || (top.matchedTitle === true && Number(top.titleBoost) >= 100)
  const score = Number(top.score ?? 0)
  const overlap = literalOverlap(question, top)
  const hasQuestion = overlap.total > 0
  const literalOk = !hasQuestion || overlap.matched >= minOverlap || overlap.ratio >= minOverlapRatio
  const verdict = exactTitle || (score >= strongScore && literalOk) ? 'strong' : 'weak'
  return {
    verdict,
    hits: list.length,
    top: { title: String(top.title ?? '').slice(0, 60), score, exactTitle },
    exactTitle,
    overlap,
  }
}

/** 生成注入用的护栏文本（三条路径：strong / weak / none）。 */
export function buildGuardrail(verdict) {
  const base = `${KB_GUARD_MARK}下面是服务端检索到的参考资料（可能含噪声）。回答前先逐条判断：该条是否**直接回应**用户当前问题？只使用真正相关的条目，不相关的一律丢弃；严禁因为关键词相似就把资料硬套成答案。`
  if (verdict?.verdict === 'none') {
    return `${KB_GUARD_MARK}本次知识库没有检索到相关内容。不要假装引用资料；先如实说「没查到相关内容」，再用常识谨慎回答。`
  }
  if (verdict?.verdict === 'weak') {
    const top = verdict.top ? `（仅命中词面相近标题：${verdict.top.title || '未知'}，得分 ${verdict.top.score}）` : ''
    return `${base}本次检索只命中词面相近的标题${top}，相关度不可靠：若资料不能直接回答问题，直接说没查到，改用常识回答，不要转述无关资料。`
  }
  return `${base}若全部不相关，就直接说没查到相关内容，不要编造或转述无关段落。`
}

function searchBaseFromUrl(url) {
  try {
    const u = new URL(String(url ?? ''))
    return `${u.protocol}//${u.host}`
  } catch {
    return ''
  }
}

/**
 * 调 /kb/search 拿检索元数据（不取正文，只用于可信度分级）。
 * 秒级超时 + 任何失败都降级为 {ok:false}，绝不拖慢/打断主链路。
 */
export async function probeKbRelevance({
  baseURL = '',
  question = '',
  timeoutMs = KB_GUARD_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const q = String(question ?? '').trim()
  const base = String(baseURL ?? '').trim().replace(/\/+$/u, '')
  if (!q || !base) return { ok: false, reason: 'no_input', hits: [] }
  try {
    const response = await fetchImpl(`${base}/kb/search?q=${encodeURIComponent(q)}&topic=all`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response || response.ok === false) return { ok: false, reason: `http_${response?.status ?? 'unknown'}`, hits: [] }
    const json = await response.json()
    const hits = Array.isArray(json?.hits) ? json.hits : []
    return { ok: true, hits, routedBy: String(json?.routedBy ?? ''), vectorError: String(json?.vectorError ?? '') }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error).slice(0, 60), hits: [] }
  }
}

/** 取最后一条 user 消息里的「用户原话」（去掉【…】提示块），用于检索。 */
export function extractUserQuestion(messages = []) {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role !== 'user') continue
    const text = String(list[i].content ?? '')
    const line = text.split(/\r?\n/u).find((l) => l.includes('用户：')) || text
    const cleaned = line.replace(/^.*?用户：/u, '').replace(/【[^】]*】/gu, ' ').trim()
    return (cleaned || text).slice(0, 200)
  }
  return ''
}

/**
 * 主入口：给云 KB 路由准备护栏文本（不修改消息，只返回文本与元数据，由调用方拼进最后一条 user）。
 * 返回 { enabled, applied, verdict, text, reason, probe }。
 */
export async function prepareKbGuard({
  messages = [],
  routeUrl = '',
  env = process.env,
  fetchImpl = fetch,
  log = () => {},
  requestId = '',
  timeoutMs = KB_GUARD_TIMEOUT_MS,
} = {}) {
  if (!kbGuardEnabled(env)) return { enabled: false, applied: false, text: '', verdict: null }
  const question = extractUserQuestion(messages)
  if (!question) return { enabled: true, applied: false, text: '', verdict: null, reason: 'no_question' }
  const base = String(env?.[KB_SEARCH_BASE_ENV] ?? '').trim() || searchBaseFromUrl(routeUrl)
  const probe = await probeKbRelevance({ baseURL: base, question, fetchImpl, timeoutMs })
  const verdict = probe.ok
    ? classifyHits(probe.hits, { question })
    : { verdict: 'unknown', hits: 0, top: null, exactTitle: false, overlap: { matched: 0, total: 0, ratio: 0 } }
  const text = probe.ok
    ? buildGuardrail(verdict)
    // 探查失败（KB 超时/不可达）也要给护栏：宁可不引用，也别硬套。
    : buildGuardrail({ verdict: 'none' })
  log('info', 'kb_relevance_guard', {
    requestId,
    base,
    ok: probe.ok,
    reason: probe.reason || '',
    verdict: verdict.verdict,
    hits: verdict.hits,
    topTitle: verdict.top?.title ?? '',
    topScore: verdict.top?.score ?? null,
    overlap: verdict.overlap?.matched ?? 0,
    overlapTotal: verdict.overlap?.total ?? 0,
    chars: text.length,
  })
  return { enabled: true, applied: true, verdict, text, probe: { ok: probe.ok, reason: probe.reason || '' } }
}

/** 把护栏拼到最后一条 user 消息末尾（不破坏 system 前缀，利于 prompt 缓存）。 */
export function injectGuardrail(messages = [], text = '') {
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : []
  if (!text) return list
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role !== 'user') continue
    list[i].content = `${String(list[i].content ?? '')}\n${text}`
    return list
  }
  list.push({ role: 'user', content: text })
  return list
}
