#!/usr/bin/env node
// sticker.mjs — 表情包/动图存档与复用（t59）：收到即存（哈希去重+标签+上限 LRU），
// 显式指令 /表情包 检索复用发送，/表情包清库 合规清库。
//
// 摸底（t59）：
//   入站形态——官方=image 附件 {content_type:'image/png'|'image/gif', url}（emoji.mjs:402 image/*→kind
//     image、:441 提示句已含「图片/表情包」；GIF 细分=video.mjs isGifAttachment）；NapCat={type:'image',
//     url/data.url}（t36 归一口径）。落点=群侧 t55 skip 闸前 / 私聊 digest 前统一钩子 + GIF 分支联动打标。
//   出站能力——t46 已实装图片出站：bridge:6369 sendDigestImage → uploadDigestImagePayload → /files
//     file_type:1（base64 直传，msg_type=7）。表情包复用=字节原样走同一通道；QQ 图片消息对 gif 保动画
//     是官方口径（入站收到即 gif image 形态，原样回发同形态）；线上动画效果待实装窗口验证，测试用 mock 断言。
// 合规：仅存用户发到本会话的内容、只落本地缓存**不外传**（本模块零 QQ API 调用，发送由 bridge 注入）、
//   单文件 ≤10MB、库存 ≤500 超限 LRU、/表情包清库 一键全删（行+文件）。
//
// 指令：/表情包 <关键词>（检索标签或文件名）| /表情包（随机一张）| /表情包清库（清库回执）。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { checkUrl } from './webfetch.mjs'
import { applyBusyTimeout, ensureColumns } from './dbmig.mjs'
import { fileURLToPath } from 'node:url'
import { INFINITY_DEFAULTS, cosineSimilarity, createVectorScorer } from './infinity.mjs'
import { excludeRecent, nextShuffledSticker, pushRecent, resolveStickerDiversity } from './stickerpick.mjs'
import { parseTagList, rankByTagExact, rankByTagScan, serializeTagList } from './stickertag.mjs'
export { cosineSimilarity } from './infinity.mjs' // t61：余弦直接复用出口（测试/调用方从本模块拿）

export const STICKER_MAX_BYTES = 10 * 1024 * 1024
export const STICKER_MAX_COUNT = 500
export const STICKER_MAX_PER_MESSAGE = 3 // 单条消息最多入库张数（防刷）

/** 进程级共享句柄（bridge 打标/简单更新免传 db；与其它 store 惯例一致）。 */
let stickerDbSingleton = null
export function getStickerDb(dir = stickerDir()) {
  if (!stickerDbSingleton) stickerDbSingleton = openStickerDb(dir)
  return stickerDbSingleton
}

/** 缓存根：QQBOT_STICKER_DIR 优先，否则沿惯例 QQBOT_STATE_DIR||cwd/state 下的 stickers/。 */
export function stickerDir() {
  return process.env.QQBOT_STICKER_DIR
    || path.join(process.env.QQBOT_STATE_DIR || path.join(process.cwd(), 'state'), 'stickers')
}

export function openStickerDb(dir = stickerDir()) {
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true })
  const db = new DatabaseSync(path.join(dir, 'stickers.db'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS sticker_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hash TEXT NOT NULL UNIQUE,
      file_path TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      channel TEXT NOT NULL DEFAULT 'unknown',
      sender TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL DEFAULT '',
      tag TEXT NOT NULL DEFAULT '',
      filename TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL DEFAULT 0,
      times_used INTEGER NOT NULL DEFAULT 0
    )
  `)
  // t69：busy_timeout + 列迁移（table_info 检测缺列再 ALTER；替代 t61 的单条 try-ALTER）
  // ★ 必须在 CREATE INDEX 之前——索引引用 tag/last_used_at，旧表缺列时先建索引会炸
  applyBusyTimeout(db)
  ensureColumns(db, 'sticker_items', {
    bytes: 'INTEGER', channel: 'TEXT', sender: 'TEXT', source_url: 'TEXT',
    tag: 'TEXT', filename: 'TEXT', created_at: 'INTEGER', last_used_at: 'INTEGER',
    times_used: 'INTEGER', embedding: 'TEXT',
  })
  db.exec('CREATE INDEX IF NOT EXISTS idx_sticker_tag ON sticker_items(tag)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_sticker_used ON sticker_items(last_used_at)')
  return db
}

const EXT_BY_MAGIC = (buf) => {
  if (buf.length >= 6 && buf.slice(0, 6).toString('latin1').startsWith('GIF8')) return '.gif'
  if (buf.length >= 8 && buf.slice(0, 8).toString('latin1').startsWith('PNG\r\n')) return '.png'
  if (buf.length >= 3 && buf.slice(0, 3).toString('latin1') === 'PNG') return '.png'
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return '.jpg'
  if (buf.length >= 12 && buf.slice(4, 8).toString('latin1') === 'ftyp') return '.webp'
  return '.jpg'
}

/** 库存上限：>maxCount 按最久未用 LRU 淘汰（行+文件一起删）。 */
export function enforceStickerQuota(db, { maxCount = STICKER_MAX_COUNT } = {}) {
  const rows = db.prepare('SELECT COUNT(*) AS n FROM sticker_items').get()
  let over = Number(rows?.n ?? 0) - maxCount
  if (over <= 0) return { removed: 0 }
  const oldest = db.prepare('SELECT id, file_path FROM sticker_items ORDER BY last_used_at ASC, created_at ASC LIMIT ?').all(over)
  for (const row of oldest) {
    db.prepare('DELETE FROM sticker_items WHERE id = ?').run(row.id)
    try { fs.rmSync(row.file_path, { force: true }) } catch { /* 尽力删 */ }
  }
  return { removed: oldest.length }
}

/**
 * 入库一条缓冲（哈希去重；>10MB 拒）。
 * @returns {{saved:boolean, reason?:string, id?:number, hash?:string, filePath?:string}}
 */
export function saveSticker(buffer, {
  db,
  dir = stickerDir(),
  channel = 'unknown',
  sender = '',
  sourceUrl = '',
  tag = '',
  filename = '',
  now = Date.now(),
  maxBytes = STICKER_MAX_BYTES,
  maxCount = STICKER_MAX_COUNT,
  embedImpl = undefined, // t61：向量化注入（默认走配置向量通道；测试可注入/传 null 跳过）
} = {}) {
  if (!buffer || typeof buffer.length !== 'number' || buffer.length === 0) return { saved: false, reason: 'empty' }
  if (buffer.length > maxBytes) return { saved: false, reason: 'too_large' }
  const hash = crypto.createHash('sha256').update(buffer).digest('hex')
  const dup = db.prepare('SELECT id, file_path FROM sticker_items WHERE hash = ?').get(hash)
  if (dup) return { saved: false, reason: 'duplicate', id: dup.id, hash }
  const filePath = path.join(dir, 'files', `${hash}${EXT_BY_MAGIC(buffer)}`)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, buffer)
  const res = db.prepare(`
    INSERT INTO sticker_items (hash, file_path, bytes, channel, sender, source_url, tag, filename, created_at, last_used_at, times_used)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
  `).run(hash, filePath, buffer.length, String(channel), String(sender), String(sourceUrl), String(tag).slice(0, 200), String(filename).slice(0, 120), now)
  enforceStickerQuota(db, { maxCount })
  const id = Number(res.lastInsertRowid)
  // t61：入库即向量化（描述=tag→文件名→URL basename→「表情包」兜底；fire-and-forget，失败静默）
  embedStickerText(stickerEmbeddingText({ tag, filename, source_url: sourceUrl }), { embedImpl })
    .then((v) => { if (v) setStickerEmbedding(id, v, db) })
    .catch(() => { /* 后台向量化失败静默 */ })
  return { saved: true, id, hash, filePath }
}

/** 从消息附件批量入库（仅 image 类含 GIF；checkUrl 前置+10MB 上限；任何失败不抛）。 */
export async function saveStickerFromAttachments({
  attachments = [],
  channel = 'unknown',
  sender = '',
  fetchImpl = fetch,
  lookupImpl,
  db,
  dir = stickerDir(),
  now = Date.now(),
} = {}) {
  const out = { saved: [], skipped: 0, errors: [] }
  // 无图片附件 → 直接返回（不碰 db，普通文字消息零开销）
  const images = (attachments || []).filter((item) => {
    const ct = String(item?.content_type ?? item?.contentType ?? item?.type ?? '').toLowerCase()
    const nested = item?.data && typeof item.data === 'object' ? item.data : {}
    const url = String(item?.url ?? nested.url ?? nested.file ?? item?.file ?? '').trim()
    return Boolean(url) && (ct.startsWith('image/') || ct === 'image')
  }).slice(0, STICKER_MAX_PER_MESSAGE)
  if (images.length === 0) return out
  let store = db
  let owned = false
  try {
    if (!store) { store = openStickerDb(dir); owned = true }
    for (const item of images) {
      try {
        const nested = item?.data && typeof item.data === 'object' ? item.data : {}
        const url = String(item?.url ?? nested.url ?? nested.file ?? item?.file ?? '').trim()
        const verdict = await checkUrl(url, lookupImpl ? { lookupImpl } : {})
        if (verdict.blocked) { out.skipped += 1; out.errors.push('blocked'); continue }
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; QQBot-Sticker/1.0)' } })
        if (!res.ok) { out.skipped += 1; out.errors.push(`http_${res.status}`); continue }
        const buf = Buffer.from(await res.arrayBuffer())
        const r = saveSticker(buf, { db: store, dir, channel, sender, sourceUrl: url, now })
        if (r.saved) out.saved.push({ id: r.id, hash: r.hash, filePath: r.filePath, bytes: buf.length, sourceUrl: url })
        else out.skipped += 1
      } catch (error) {
        out.skipped += 1
        out.errors.push(String(error?.message ?? error).slice(0, 40))
      }
    }
    return out
  } catch (error) {
    out.errors.push(String(error?.message ?? error).slice(0, 60))
    return out
  } finally {
    if (owned) { try { store.close() } catch { /* 尽力 */ } }
  }
}

/** GIF 标签：复用 t57 的 VL 答案（bridge completion 联动调用）。t61：打标后后台补向量（fire-and-forget，失败静默）。 */
export function setStickerTag(id, tag, db = getStickerDb(), embedImpl = undefined) {
  const text = serializeTagList(tag) ?? String(tag ?? '').slice(0, 200)
  db.prepare('UPDATE sticker_items SET tag = ? WHERE id = ?').run(text, Number(id))
  const row = db.prepare('SELECT id, tag, filename, source_url FROM sticker_items WHERE id = ?').get(Number(id))
  if (row && text) {
    embedStickerText(text, { embedImpl })
      .then((v) => { if (v) setStickerEmbedding(row.id, v, db) })
      .catch(() => { /* 后台打标失败静默——不阻断回复链 */ })
  }
}

/** 检索：标签或文件名包含关键词（NFKC 归一、大小写不敏感）；无关键词返回 null。 */
export function searchStickers(keyword, { db, limit = 5, now = Date.now() } = {}) {
  const kw = String(keyword ?? '').normalize('NFKC').trim().toLowerCase()
  if (!kw) return []
  const like = `%${kw.replace(/[%_]/gu, '')}%`
  const rows = db.prepare(`
    SELECT id, file_path, tag, filename, source_url, bytes, times_used, last_used_at FROM sticker_items
    WHERE LOWER(tag) LIKE ? OR LOWER(filename) LIKE ? OR LOWER(source_url) LIKE ?
    LIMIT 200
  `).all(like, like, like)
  if (!rows.length) return []
  const cfg = resolveStickerDiversity(null)
  const state = loadPickState()
  const { candidates } = excludeRecent(rows.map((r) => r.id), state.recent, cfg.recentExclude)
  const allowed = new Set(candidates)
  const pool = rows.filter((r) => allowed.has(r.id))
  // ① tag 词条精确命中（t60：弃用语义）
  const exact = rankByTagExact(pool, [kw])
  const seen = new Set(exact.map((r) => r.id))
  // ①b 旧单词条兼容：tag 文本包含查询（如词条「一只猫在踩奶」命中「踩奶」）
  const loose = pool.filter((r) => !seen.has(r.id) && String(r.tag ?? '').toLowerCase().includes(kw))
  for (const r of loose) seen.add(r.id)
  // ② 文件名/URL 包含兜底
  const byName = pool.filter((r) => !seen.has(r.id)
    && (String(r.filename ?? '').toLowerCase().includes(kw) || String(r.source_url ?? '').toLowerCase().includes(kw)))
  const ordered = [...exact, ...loose, ...byName]
  if (Number(limit) === 1 && exact.length > 1) {
    const picked = weightedPick(exact, now)
    if (picked) return [touchSticker(picked, db, now)]
  }
  return ordered.slice(0, Number(limit)).map((r) => touchSticker(r, db, now))
}

/** t60+：精确命中多个时按权重随机（tag 分 / 使用次数 × 久未使用的加成）。 */
export function weightedPick(rows = [], now = Date.now(), rand = Math.random) {
  const list = Array.isArray(rows) ? rows : []
  if (!list.length) return null
  const weights = list.map((r) => {
    const tagScore = Math.max(0.01, Number(r._tagScore) || 1)
    const used = Number(r.times_used) || 0
    const last = Number(r.last_used_at) || 0
    const staleDays = last ? Math.min(30, Math.max(0, (now - last) / 86400000)) : 30
    return (tagScore / (1 + used)) * (1 + staleDays / 10)
  })
  const total = weights.reduce((a, b) => a + b, 0)
  let x = rand() * total
  for (let i = 0; i < list.length; i += 1) {
    x -= weights[i]
    if (x <= 0) return list[i]
  }
  return list[list.length - 1]
}

/** 全库 tag 词表（超过 limit 时等距抽样，供模型选择）。 */
export function sampleTagVocabulary(db, limit = 120) {
  const rows = db.prepare('SELECT id, tag FROM sticker_items').all()
  const seen = new Set()
  const tags = []
  for (const row of rows) {
    for (const t of parseTagList(row.tag)) {
      if (!t || seen.has(t)) continue
      seen.add(t)
      tags.push(t)
    }
  }
  if (tags.length <= limit) return tags
  const step = tags.length / limit
  const out = []
  for (let i = 0; i < limit; i += 1) out.push(tags[Math.floor(i * step)])
  return out
}

/** 精确未命中时，把词表交给模型挑一个（8085，x-kb-mode off）。失败返回 ''. */
export async function chooseTagByModel(query, tags = [], {
  fetchImpl = fetch,
  baseURL = 'http://127.0.0.1:8085/v1/chat/completions',
  model = 'deepseek-flash-kb',
  timeoutMs = 8000,
} = {}) {
  const q = String(query ?? '').trim()
  const list = Array.isArray(tags) ? tags.slice(0, 200) : []
  if (!q || !list.length) return ''
  const prompt = [
    '你是表情包检索助手。用户想找一张表情包：',
    q,
    '可选标签（只能从中选一个）：',
    list.join('、'),
    '只输出一个最合适的标签原文；没有合适的就输出 NONE。不要解释。',
  ].join('\n')
  try {
    const res = await fetchImpl(baseURL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kb-mode': 'off' },
      body: JSON.stringify({ model, temperature: 0.2, max_tokens: 300, stream: false, messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return ''
    const data = await res.json()
    const text = String(data?.choices?.[0]?.message?.content ?? '').trim().split(/\n/u)[0].trim()
    if (!text || /^NONE$/iu.test(text)) return ''
    return list.find((t) => t === text) || list.find((t) => text.includes(t)) || ''
  } catch { return '' }
}

/** ② tag 表扫描兜底：精准未命中时按词条/查询重合度取一张。 */
export function pickStickerByTagScan(query, { db, now = Date.now(), rand = Math.random } = {}) {
  const rows = db.prepare('SELECT id, file_path, tag, filename, bytes, times_used, last_used_at FROM sticker_items').all()
  if (!rows.length) return null
  const cfg = resolveStickerDiversity(null)
  const state = loadPickState()
  const { candidates } = excludeRecent(rows.map((r) => r.id), state.recent, cfg.recentExclude)
  const allowed = new Set(candidates)
  const ranked = rankByTagScan(rows.filter((r) => allowed.has(r.id)), query)
  if (!ranked.length) return null
  const top = ranked[0]
  savePickState({ bag: state.bag, recent: pushRecent(state.recent, top.id, cfg.recentExclude) })
  return touchSticker(top, db, now)
}

export function randomSticker({ db, now = Date.now(), rand = Math.random } = {}) {
  const rows = db.prepare('SELECT id, file_path, tag, filename, bytes FROM sticker_items').all()
  if (!rows.length) return null
  const cfg = resolveStickerDiversity(null)
  const state = loadPickState()
  const pick = nextShuffledSticker({ ids: rows.map((r) => r.id), bag: state.bag, recentIds: state.recent, cfg, rand })
  if (!pick.id) return null
  const row = rows.find((r) => Number(r.id) === Number(pick.id))
  if (!row) return null
  savePickState({ bag: pick.bag, recent: pushRecent(state.recent, pick.id, cfg.recentExclude) })
  return { ...touchSticker(row, db, now), via: pick.via, recentBlocked: pick.blocked }
}

function pickStatePath() { return path.join(stickerDir(), 'pick-state.json') }
function loadPickState() {
  try {
    const raw = JSON.parse(fs.readFileSync(pickStatePath(), 'utf8'))
    return { bag: Array.isArray(raw?.bag) ? raw.bag : [], recent: Array.isArray(raw?.recent) ? raw.recent : [] }
  } catch { return { bag: [], recent: [] } }
}
function savePickState(state) {
  try { fs.writeFileSync(pickStatePath(), JSON.stringify({ bag: state.bag ?? [], recent: state.recent ?? [] }), 'utf8') } catch { /* 尽力 */ }
}
function touchSticker(row, db, now) {
  db.prepare('UPDATE sticker_items SET last_used_at = ?, times_used = times_used + 1 WHERE id = ?').run(now, row.id)
  return { ...row, last_used_at: now, times_used: Number(row.times_used ?? 0) + 1, exists: fs.existsSync(row.file_path) }
}

/** 合规清库：全部行 + 本地文件删除。 */
export function clearStickers({ db, dir = stickerDir() } = {}) {
  const n = Number(db.prepare('SELECT COUNT(*) AS n FROM sticker_items').get()?.n ?? 0)
  db.prepare('DELETE FROM sticker_items').run()
  const filesDir = path.join(dir, 'files')
  let removed = 0
  try {
    for (const f of fs.readdirSync(filesDir)) {
      try { fs.rmSync(path.join(filesDir, f), { force: true }); removed += 1 } catch { /* 尽力 */ }
    }
  } catch { /* 目录不存在 */ }
  return { cleared: n, filesRemoved: removed }
}

/** 自动点缀开关：默认关；QQBOT_STICKER_DECORATE=1/on 才开。 */
export function stickerDecorateEnabled(env = process.env) {
  const v = String(env?.QQBOT_STICKER_DECORATE ?? '').trim().toLowerCase()
  return v === '1' || v === 'on' || v === 'true'
}

/**
 * 显式指令处理（bridge 双路早期拦截，模式同 tryDigestPush）。
 * /表情包 <kw> 检索 | /表情包 随机 | /表情包清库 清库；其余 → {handled:false} 零打扰。
 * sendImage/sendText 由 bridge 注入（出站走既有 sendDigestImage file_type=1 通道）。
 */
export async function handleStickerCommand({
  text,
  channel = 'private',
  targetId = '',
  msgId = '',
  msgSeq,
  sendText,
  sendImage,
  db,
  dir = stickerDir(),
  now = Date.now(),
  rand = Math.random,
  embedImpl = undefined, // t61：语义检索注入（默认走配置向量通道；失败降级 LIKE）
} = {}) {
  const t = String(text ?? '').trim()
  if (!/^\/表情包/u.test(t)) return { handled: false }
  let store = db
  let owned = false
  try {
    if (!store) { store = openStickerDb(dir); owned = true }
    if (/^\/表情包\s*清库(\s|$)/u.test(t)) {
      const r = clearStickers({ db: store, dir })
      if (sendText) await sendText(`表情包库已清空：删 ${r.cleared} 条记录、${r.filesRemoved} 个本地文件（仅本地缓存，本就没外传过）。`)
      return { handled: true, reason: 'cleared', ...r }
    }
    const kw = t.replace(/^\/表情包\s*/u, '').replace(/^清库\s*/u, '').trim()
    // t60：弃用语义命中。① tag 词条精确命中 → ② tag 表扫描兜底 → ③ 洗牌袋随机。
    let hit = null
    let degraded = false
    if (kw) {
      hit = searchStickers(kw, { db: store, limit: 1, now })[0] ?? null
      if (!hit) hit = pickStickerByTagScan(kw, { db: store, now, rand })
      if (!hit) {
        const vocab = sampleTagVocabulary(store)
        const chosen = await chooseTagByModel(kw, vocab)
        if (chosen) hit = searchStickers(chosen, { db: store, limit: 1, now })[0] ?? null
      }
    } else {
      hit = randomSticker({ db: store, now, rand })
    }
    if (!hit || !hit.exists) {
      if (sendText) await sendText(kw ? `没搜到带「${kw}」的表情包，库里${kw ? '' : '还是空的'}。` : '表情包库还是空的，先发点表情包我攒着。')
      return { handled: true, reason: 'empty', keyword: kw }
    }
    await sendImage({ filePath: hit.file_path, channel, targetId, msgId, msgSeq, id: hit.id, tag: hit.tag })
    return { handled: true, reason: 'sent', id: hit.id, filePath: hit.file_path, tag: hit.tag, keyword: kw, degraded, score: hit.score ?? null }
  } catch (error) {
    if (sendText) await sendText(`表情包发送失败了：${String(error?.message ?? error).slice(0, 60)}`)
    return { handled: true, reason: 'error', error: String(error?.message ?? error).slice(0, 120) }
  } finally {
    if (owned) { try { store.close() } catch { /* 尽力 */ } }
  }
}

/**
 * 自动点缀（可选，默认关）：开启时按回复文案关键词检索一张补发；
 * 关闭时零行为。发送同样走 bridge 注入的出站通道。
 */
export async function maybeDecorateSticker({
  replyText,
  enabled = stickerDecorateEnabled(),
  channel = 'private',
  targetId = '',
  msgId = '',
  msgSeq,
  sendImage,
  db,
  dir = stickerDir(),
  now = Date.now(),
  rand = Math.random,
} = {}) {
  if (!enabled) return { sent: false, reason: 'disabled' }
  const kw = String(replyText ?? '').normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 4)
  let store = db
  let owned = false
  try {
    if (!store) { store = openStickerDb(dir); owned = true }
    const hit = (kw && searchStickers(kw, { db: store, limit: 1, now })[0]) || randomSticker({ db: store, now, rand })
    if (!hit || !hit.exists) return { sent: false, reason: 'empty' }
    await sendImage({ filePath: hit.file_path, channel, targetId, msgId, msgSeq, id: hit.id, tag: hit.tag })
    return { sent: true, id: hit.id, filePath: hit.file_path }
  } catch (error) {
    return { sent: false, reason: String(error?.message ?? error).slice(0, 80) }
  } finally {
    if (owned) { try { store.close() } catch { /* 尽力 */ } }
  }
}

// ---------------------------------------------------------------------------
// t61/t15：表情包向量库——复用配置的向量通道（config.official.json infinity.vector → 默认 127.0.0.1:8095 / Qwen3-Embedding）。
// 描述文本 = tag（GIF=t57 VL 答案）→ 文件名 → URL basename → 「表情包」兜底。
// embedImpl 可注入（测试/降级）；embed 失败返回 null 不抛 → 指令路径降级关键词 LIKE、
// 选择性回复路径视为低相似（零回复），不崩不断供。
// ---------------------------------------------------------------------------

export const STICKER_MIN_SIM = 0.75

/** 选择性回复相似度阈值：默认 0.75，env QQBOT_STICKER_MIN_SIM 可配（0..1）。 */
export function stickerMinSim(env = process.env) {
  const v = Number(env?.QQBOT_STICKER_MIN_SIM)
  return Number.isFinite(v) && v >= 0 && v <= 1 ? v : STICKER_MIN_SIM
}

let embedderSingleton = null
// t15：向量通道改由配置决定（config.official.json 的 infinity.vector → 127.0.0.1:8095 / Qwen3-Embedding / 1024 维）。
// 旧的 INFINITY_DEFAULTS.vector 指向 8090 本地 bge，而 8090 早已不监听 → embedding 全为 null。
// 解析顺序：bridge 注入的配置（运行期权威）→ config.official.json 的 infinity.vector → INFINITY_DEFAULTS.vector 兜底。
let embedVectorOverride = null
let configFileCache = { file: '', mtimeMs: -1, vector: null }

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** bridge 启动时注入运行期向量配置（与决策向量同一通道）；传空/false 可清除注入。 */
export function configureStickerEmbedder(vectorConfig) {
  if (!vectorConfig || typeof vectorConfig !== 'object' || !String(vectorConfig.baseURL ?? '').trim()) {
    embedVectorOverride = null
    embedderSingleton = null
    return false
  }
  embedVectorOverride = { ...INFINITY_DEFAULTS.vector, ...vectorConfig }
  embedderSingleton = null
  configFileCache = { file: '', mtimeMs: -1, vector: null }
  return true
}

/** 测试用：清掉注入与单例缓存，回到「按配置文件解析」。 */
export function resetStickerEmbedder() {
  embedVectorOverride = null
  embedderSingleton = null
  configFileCache = { file: '', mtimeMs: -1, vector: null }
}

/**
 * 解析表情包向量通道配置：注入 → 配置文件 infinity.vector（按 mtime 缓存）→ 默认兜底。
 * 只读配置文件，不改任何配置。
 */
export function resolveStickerVectorConfig(env = process.env) {
  if (embedVectorOverride) return embedVectorOverride
  const configured = String(env?.QQBOT_OFFICIAL_CONFIG || '').trim()
  const file = configured ? path.resolve(configured) : path.join(HERE, 'config.official.json')
  try {
    const mtimeMs = fs.statSync(file).mtimeMs
    if (configFileCache.file === file && configFileCache.mtimeMs === mtimeMs && configFileCache.vector) {
      return configFileCache.vector
    }
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''))
    const vector = raw?.infinity?.vector
    if (vector && typeof vector === 'object' && String(vector.baseURL ?? '').trim()) {
      const merged = { ...INFINITY_DEFAULTS.vector, ...vector }
      configFileCache = { file, mtimeMs, vector: merged }
      return merged
    }
  } catch {
    // 配置缺失/不可读 → 回落默认（只影响向量通道，不影响入库）
  }
  return INFINITY_DEFAULTS.vector
}

/** 表情包向量通道的 baseURL（供启动日志/自检断言）。 */
export function stickerEmbedBaseURL(env = process.env) {
  return String(resolveStickerVectorConfig(env)?.baseURL ?? '')
}

function getDefaultEmbedder() {
  if (!embedderSingleton) embedderSingleton = createVectorScorer({ config: resolveStickerVectorConfig() })
  return embedderSingleton
}

/** 行→描述文本（打标用）。 */
export function stickerEmbeddingText(row = {}) {
  const tag = String(row.tag ?? '').trim()
  if (tag) return tag
  const filename = String(row.filename ?? '').replace(/\.[a-z0-9]+$/iu, '').trim()
  if (filename && !/^[0-9a-f]{16,}$/iu.test(filename)) return filename
  try {
    const base = path.basename(String(row.source_url ?? '').split('?')[0]).replace(/\.[a-z0-9]+$/iu, '')
    if (base && !/^[0-9a-f]{16,}$/iu.test(base)) return base
  } catch { /* 兜底 */ }
  return '表情包'
}

/** 文本→向量；失败 null（不抛）。 */
export async function embedStickerText(text, { embedImpl } = {}) {
  const q = String(text ?? '').trim()
  if (!q) return null
  try {
    const impl = embedImpl || getDefaultEmbedder().embed
    const vectors = await impl([q])
    const v = Array.isArray(vectors) ? vectors[0] : null
    return Array.isArray(v) && v.length > 0 && v.every((x) => Number.isFinite(Number(x))) ? v.map(Number) : null
  } catch {
    return null
  }
}

export function setStickerEmbedding(id, vector, db = getStickerDb()) {
  if (!Array.isArray(vector) || vector.length === 0) return false
  db.prepare('UPDATE sticker_items SET embedding = ? WHERE id = ?').run(JSON.stringify(vector), Number(id))
  return true
}

function parseEmbedding(text) {
  try {
    const v = JSON.parse(String(text ?? ''))
    return Array.isArray(v) && v.length > 0 && v.every((x) => Number.isFinite(Number(x))) ? v : null
  } catch {
    return null
  }
}

/** 单行打标后向量化（fire-and-forget 也行，这里给可 await 版）。 */
export async function embedStickerRow(row, { db = getStickerDb(), embedImpl } = {}) {
  const vector = await embedStickerText(stickerEmbeddingText(row), { embedImpl })
  if (!vector) return { ok: false, reason: 'embed_failed' }
  setStickerEmbedding(row.id, vector, db)
  return { ok: true, dim: vector.length }
}

/** 存量惰性回填：只处理 embedding IS NULL 的行（批量上限），贴样例维度。 */
export async function backfillStickerEmbeddings({ db = getStickerDb(), embedImpl, limit = 20 } = {}) {
  const rows = db.prepare('SELECT id, tag, filename, source_url FROM sticker_items WHERE embedding IS NULL ORDER BY id LIMIT ?').all(Number(limit))
  const stats = { total: rows.length, backfilled: 0, failed: 0, dim: 0 }
  for (const row of rows) {
    const r = await embedStickerRow(row, { db, embedImpl })
    if (r.ok) { stats.backfilled += 1; stats.dim = r.dim } else stats.failed += 1
  }
  return stats
}

/**
 * 语义检索（/表情包 指令用）：embed query → 与库内向量余弦 top-1（不设阈值，显式要图取最像的）。
 * embed 失败/端点不可用 → 降级三字段关键词 LIKE（degraded:true），不崩不断供。
 */
export async function searchStickersVector(query, { db = getStickerDb(), embedImpl, limit = 5, now = Date.now() } = {}) {
  const vector = await embedStickerText(query, { embedImpl })
  if (!vector) {
    return { degraded: true, reason: 'embed_unavailable', hits: searchStickers(query, { db, limit, now }) }
  }
  const rows = db.prepare('SELECT id, file_path, tag, filename, bytes, times_used, embedding FROM sticker_items WHERE embedding IS NOT NULL').all()
  const scored = rows
    .map((row) => ({ row, score: cosineSimilarity(vector, parseEmbedding(row.embedding)) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Number(limit) || 5))
    .map((x) => ({ ...touchSticker(x.row, db, now), score: Math.round(x.score * 1000) / 1000 }))
  if (scored.length === 0) {
    return { degraded: true, reason: 'no_vectors', hits: searchStickers(query, { db, limit, now }) }
  }
  return { degraded: false, hits: scored }
}

/**
 * 选择性回复匹配（t55 闸/GIF completion 用）：余弦 top-1 ≥阈值 → hit，否则 null。
 * embed 失败 → {hit:null, degraded:true}（维持零回复，不崩）。
 */
export async function matchIncomingSticker(text, {
  db = getStickerDb(),
  embedImpl,
  minSim = STICKER_MIN_SIM,
  now = Date.now(),
} = {}) {
  const vector = await embedStickerText(text, { embedImpl })
  if (!vector) return { hit: null, score: 0, degraded: true, reason: 'embed_unavailable' }
  const rows = db.prepare('SELECT id, file_path, tag, filename, bytes, times_used, embedding FROM sticker_items WHERE embedding IS NOT NULL').all()
  if (rows.length === 0) return { hit: null, score: 0, degraded: false, reason: 'no_vectors' }
  let top = null
  let topScore = -1
  for (const row of rows) {
    const v = parseEmbedding(row.embedding)
    if (!v) continue
    const s = cosineSimilarity(vector, v)
    if (s > topScore) { topScore = s; top = row }
  }
  const score = Math.round(Math.max(0, topScore) * 1000) / 1000
  if (!top || topScore < Number(minSim)) return { hit: null, score, degraded: false, reason: 'below_threshold' }
  return { hit: touchSticker(top, db, now), score, degraded: false }
}
