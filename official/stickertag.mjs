#!/usr/bin/env node
// stickertag.mjs — t60：多词条 tag 机械检索（弃用语义命中）。
//
// tag 存储：JSON 数组字符串（如 '["猫","踩奶","可爱"]'）；旧纯文本视作单词条。
// 检索顺序：① tag 词条精确命中 → ② tag 表扫描打分为兜底 → ③ 洗牌袋随机（见 stickerpick.mjs）。

export function parseTagList(tag) {
  if (tag === null || tag === undefined) return []
  if (Array.isArray(tag)) return tag.map((t) => String(t).trim()).filter(Boolean)
  const raw = String(tag).trim()
  if (!raw) return []
  if (raw.startsWith('[')) {
    try {
      const arr = JSON.parse(raw)
      if (Array.isArray(arr)) return arr.map((t) => String(t).trim()).filter(Boolean)
    } catch { /* 落到纯文本分支 */ }
  }
  // 旧纯文本：按空白/逗号/顿号/竖线切分（单词条也走这里）
  return raw.split(/[\s,，、|]+/u).map((t) => t.trim()).filter(Boolean)
}

export function serializeTagList(tags) {
  const list = parseTagList(tags)
  if (!list.length) return null
  return JSON.stringify([...new Set(list)])
}

/** 精确命中：查询包含某词条（中文）或词条包含查询；返回命中词条长度（0 = 未命中）。 */
export function tagExactScore(queryTags = [], rowTags = []) {
  const q = parseTagList(queryTags)
  const row = parseTagList(rowTags)
  if (!q.length || !row.length) return 0
  let best = 0
  for (const qt of q) {
    for (const rt of row) {
      if (!rt) continue
      // 精确命中 = 词条相等 或 查询包含该词条（不反向：词条更长时交给扫描打分）
      if (qt === rt || qt.includes(rt)) best = Math.max(best, rt.length)
    }
  }
  return best
}

/** 兜底扫描：词条与查询的字符重合度（子串优先，其次二元组重合）。 */
export function tagScanScore(query = '', rowTags = []) {
  const q = String(query ?? '').trim().toLowerCase()
  if (!q) return 0
  const qBigrams = new Set()
  for (let i = 0; i < q.length - 1; i += 1) qBigrams.add(q.slice(i, i + 2))
  let best = 0
  for (const t of parseTagList(rowTags)) {
    const tag = t.toLowerCase()
    if (!tag) continue
    if (tag === q) { best = Math.max(best, 1); continue }
    if (tag.includes(q)) {
      // 词条完整覆盖查询（如查询「猫咪」撞上词条「猫咪日常」）→ 强匹配
      best = Math.max(best, 0.8 + 0.2 / (1 + Math.abs(tag.length - q.length)))
      continue
    }
    if (q.includes(tag)) {
      // 查询包含词条（如查询「我想看猫」撞上词条「猫」）→ 中匹配
      const cover = tag.length / Math.max(1, q.length)
      best = Math.max(best, 0.5 + 0.4 * cover + 0.05 / (1 + Math.abs(tag.length - q.length)))
      continue
    }
    if (!qBigrams.size || tag.length < 2) continue
    let hit = 0
    for (let i = 0; i < tag.length - 1; i += 1) if (qBigrams.has(tag.slice(i, i + 2))) hit += 1
    const denom = Math.max(1, tag.length - 1)
    best = Math.max(best, (hit / denom) * 0.5)
  }
  return best
}

/**
 * 精排序：tag 命中长度降序 → times_used ASC → last_used_at ASC → 随机键。
 * rows: [{id, tag, times_used, last_used_at}]
 */
export function rankByTagExact(rows = [], queryTags = [], rand = Math.random) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({ row, score: tagExactScore(queryTags, row.tag), tie: rand() }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score
      || (Number(a.row.times_used) || 0) - (Number(b.row.times_used) || 0)
      || (Number(a.row.last_used_at) || 0) - (Number(b.row.last_used_at) || 0)
      || a.tie - b.tie)
    .map((x) => ({ ...x.row, _tagScore: x.score }))
}

/** 兜底扫描排序：扫描分降序 → times_used ASC → last_used_at ASC。仅返回 score>0 的。 */
export function rankByTagScan(rows = [], query = '') {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({ row, score: tagScanScore(query, row.tag) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score
      || (Number(a.row.times_used) || 0) - (Number(b.row.times_used) || 0)
      || (Number(a.row.last_used_at) || 0) - (Number(b.row.last_used_at) || 0))
    .map((x) => ({ ...x.row, _tagScore: x.score }))
}

/** 给全部 tag 建倒排索引（词条 → ids），供分发/调试用。 */
export function buildTagIndex(rows = []) {
  const index = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    for (const tag of parseTagList(row.tag)) {
      if (!index.has(tag)) index.set(tag, [])
      index.get(tag).push(row.id)
    }
  }
  return index
}
