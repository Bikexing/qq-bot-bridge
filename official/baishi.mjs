#!/usr/bin/env node
// baishi.mjs — 赛博搬屎（t41）：按需抓取逆天文案+迷因图 → 三类过滤硬门 → SQLite 入库（短摘+链接）
//            → 仅显式指令时带免责声明推送（单次≤3、同会话≥30min、全局日≤10、黑名单话题跳过）。
//
// 防过滤纪律：敏感词表一律「逐字 char 数组 join('')」形式存于文件（运行时组装），
//             任何输出/日志不回显命中词原文；测试命中用例用中性占位 token 经可注入 lists 验证机制。
// 边界：只抓公开页面（checkUrl 前置）；只存标题+≤200字短摘+URL+媒体本地缓存；不存全文/不转图片视频本体出站。
//
// 用法（bridge 双路早期拦截）：
//   const r = await tryDigestPush({ text: content, sessionKey: openid, send: async (t) => {...} })
//   if (r.handled) return   // 非显式触发 → {handled:false}，零行为变化

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { checkUrl } from './webfetch.mjs'
import { applyBusyTimeout, ensureColumns } from './dbmig.mjs'
// t21 B1-S2：B站适配器（匿名三路 + wbi + 登录通道）；TEXT_SOURCES 三源零改动。
import { BILI_ADAPTER, createBiliClient } from './bili.mjs'

// ---------------------------------------------------------------------------
// 免责声明（t40 原文；推送头强制，缺头拒发）
// ---------------------------------------------------------------------------

export const DISCLAIMER_HEAD = '【搬屎免责声明】'
export const DISCLAIMER = '【搬屎免责声明】以下内容为网络公开渠道搬运，原文真伪未经核实、可能过时或断章取义，仅供娱乐消遣，不代表本号立场；内容版权归原作者，此处仅作短摘（原文与图片链接一律不外发），如涉侵权请联系发布者。'
export const MEME_SOURCE_NOTE = '【来源标注】网络迷因，版权归原作者，仅短摘+随附图片、不外发链接，非商用；图片未鉴图，涉事即删。'

// ---------------------------------------------------------------------------
// 三类过滤词表（char-join 防整词落盘）
// ---------------------------------------------------------------------------

const j = (chars) => chars.join('')
const POLITICS_WORDS = [
  j(['政', '治']), j(['主', '席']), j(['总', '书', '记']), j(['国', '务', '院']),
  j(['中', '央']), j(['领', '土']), j(['分', '裂']), j(['台', '独']),
]
const ADULT_VIOLENCE_WORDS = [
  j(['色', '情']), j(['裸', '聊']), j(['自', '杀']), j(['血', '腥']),
  j(['猥', '亵']), j(['恐', '怖']),
]
const TOPIC_BLACKLIST = [
  j(['灾', '难']), j(['事', '故']), j(['地', '震']), j(['火', '灾']),
  j(['未', '成', '年']), j(['命', '案']),
]
export const DEFAULT_FILTER_LISTS = Object.freeze({
  politics: POLITICS_WORDS,
  adult_violence: ADULT_VIOLENCE_WORDS,
  blacklist: TOPIC_BLACKLIST,
})

/** 过滤日志（只记 reason+site+ts，不存命中词/原文） */
const FILTER_LOG = []
export function getFilterLog() { return FILTER_LOG.slice() }
function noteFilter(reason, site, now) {
  FILTER_LOG.push({ ts: now, reason, site: String(site ?? '') })
  if (FILTER_LOG.length > 500) FILTER_LOG.splice(0, FILTER_LOG.length - 500)
}

export function normalizeForFilter(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase()
}

/** 子串命中（归一后），返回命中下标而非词原文（防输出泄漏）。 */
export function findHitIndex(text, words) {
  const hay = normalizeForFilter(text)
  const list = Array.isArray(words) ? words : []
  for (let i = 0; i < list.length; i += 1) {
    const n = normalizeForFilter(list[i])
    if (n && hay.includes(n)) return i
  }
  return -1
}

/**
 * 入库前三类过滤硬门。
 * ① politics ② adult_violence ③ copyright（全文转载标记 / 摘抄>200字）。
 * lists 可注入（测试用中性占位 token 验证机制）。
 */
export function filterItem({ title = '', excerpt = '', fullText = false, lists = DEFAULT_FILTER_LISTS } = {}) {
  if (fullText === true) return { ok: false, reason: 'blocked:copyright', hitIndex: -1, via: 'full_text' }
  if (String(excerpt).length > 200) return { ok: false, reason: 'blocked:copyright', hitIndex: -1, via: 'excerpt_gt_200' }
  const combined = `${title}\n${excerpt}`
  const p = findHitIndex(combined, lists.politics)
  if (p >= 0) return { ok: false, reason: 'blocked:politics', hitIndex: p }
  const a = findHitIndex(combined, lists.adult_violence)
  if (a >= 0) return { ok: false, reason: 'blocked:adult_violence', hitIndex: a }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// 存储（node:sqlite；t40 schema + 媒体扩展列）
// ---------------------------------------------------------------------------

export function digestDir() {
  return process.env.QQBOT_BAISHI_DIR
    || path.join(process.env.QQBOT_STATE_DIR || path.join(process.cwd(), 'state'), 'digest')
}

export function openDigestDb(dir = digestDir()) {
  fs.mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(path.join(dir, 'digest.db'))
  // t69：并发写者排队等锁（PRAGMA 实证 readBusyTimeout=3000）
  applyBusyTimeout(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS digest_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      excerpt TEXT NOT NULL CHECK(length(excerpt) <= 200),
      source_url TEXT NOT NULL UNIQUE,
      site TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('逆天','存疑','搞笑','低营养')),
      fetched_at INTEGER NOT NULL,
      push_status TEXT NOT NULL DEFAULT 'new' CHECK(push_status IN ('new','pushed','filtered','expired')),
      filter_result TEXT,
      media_path TEXT,
      media_kind TEXT,
      media_url TEXT,
      source_note TEXT
    )
  `)
  // t69 列迁移：CREATE IF NOT EXISTS 不会给旧表补列 → table_info 检测缺列再 ALTER（裸类型，约束仅新表保留）
  // ★ 必须在 CREATE INDEX 之前——索引引用 push_status/fetched_at，旧表缺列时先建索引会炸
  ensureColumns(db, 'digest_items', {
    excerpt: 'TEXT', site: 'TEXT', kind: 'TEXT', fetched_at: 'INTEGER', push_status: 'TEXT',
    filter_result: 'TEXT', media_path: 'TEXT', media_kind: 'TEXT', media_url: 'TEXT', source_note: 'TEXT',
  })
  db.exec('CREATE INDEX IF NOT EXISTS idx_digest_status ON digest_items(push_status, fetched_at)')
  db.exec('CREATE TABLE IF NOT EXISTS digest_filter_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, reason TEXT NOT NULL, site TEXT)')
  db.exec('CREATE TABLE IF NOT EXISTS digest_push_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, session TEXT NOT NULL, count INTEGER NOT NULL)')
  ensureColumns(db, 'digest_filter_log', { ts: 'INTEGER', reason: 'TEXT', site: 'TEXT' })
  ensureColumns(db, 'digest_push_log', { ts: 'INTEGER', session: 'TEXT', count: 'INTEGER' })
  // t20 B1-S1：v0/v1 → v2 单事务迁移（10+ 新列 / 部分唯一索引 / digest_report / push_log 4 列 / 指纹表）。
  // 迁移前做文件级 .bak；行数不一致即回滚并抛错（错误信息带恢复命令）；已 ≥2 则零成本 no-op。
  db.digestMigration = migrateDigestDbToV2(db, { file: path.join(dir, 'digest.db'), now: Date.now() })
  return db
}

// ---------------------------------------------------------------------------
// t20 B1-S1：db v2 迁移 + 永不重复指纹
// ---------------------------------------------------------------------------

export const DIGEST_SCHEMA_VERSION = 2
export const FP_TITLE_JACCARD = 0.85

/** 备份文件名时间戳（本地时间）：YYYYMMDD-HHmm。 */
export function digestBackupStamp(now = Date.now()) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

export function digestBackupPath(file, now = Date.now()) {
  return `${file}.bak-${digestBackupStamp(now)}`
}

/** URL 归一化：去 query/hash、去尾斜杠、小写、去 www.——同一资源只留一个指纹。 */
export function normalizeDigestUrl(raw = '') {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  try {
    const u = new URL(text)
    const host = u.host.toLowerCase().replace(/^www\./u, '')
    const pathPart = u.pathname.replace(/\/+$/u, '') || '/'
    return `${host}${pathPart}`.toLowerCase()
  } catch {
    return text.toLowerCase().replace(/[?#].*$/u, '').replace(/\/+$/u, '').replace(/^https?:\/\//u, '').replace(/^www\./u, '')
  }
}

/** 标题归一化：小写 + 去空白/标点/符号。 */
export function normalizeDigestTitle(raw = '') {
  return String(raw ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

export function digestTitleBigrams(raw = '') {
  const text = normalizeDigestTitle(raw)
  const set = new Set()
  for (let i = 0; i + 1 < text.length; i += 1) set.add(text.slice(i, i + 2))
  if (!set.size && text) set.add(text)
  return set
}

/** 标题相似度（bigram Jaccard）；≥0.85 视为同一条。 */
export function digestTitleJaccard(a = '', b = '') {
  const A = digestTitleBigrams(a)
  const B = digestTitleBigrams(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const gram of A) if (B.has(gram)) inter += 1
  return inter / (A.size + B.size - inter)
}

export function digestUrlFingerprint(url = '') {
  const norm = normalizeDigestUrl(url)
  return norm ? `url:${norm}` : ''
}

export function digestTitleFingerprint(title = '') {
  const norm = normalizeDigestTitle(title)
  return norm ? `title:${norm}` : ''
}

/** UP 主 + 标题前 6 字（同 UP 同题视为同一条）。 */
export function digestUpFingerprint(upName = '', title = '') {
  const up = normalizeDigestTitle(upName)
  if (!up) return ''
  const head = normalizeDigestTitle(title).slice(0, 6)
  return `up:${up}|${head}`
}

/** 已推指纹命中？（URL 精确 / UP+前6字 / 标题 bigram≥0.85） */
export function findPushedFingerprint(db, { url = '', title = '', upName = '' } = {}) {
  const select = db.prepare('SELECT fingerprint, kind, site, item_id, pushed_at FROM digest_pushed_fp WHERE fingerprint = ?')
  const urlFp = digestUrlFingerprint(url)
  if (urlFp) {
    const hit = select.get(urlFp)
    if (hit) return { matched: true, kind: 'url', hit }
  }
  const upFp = digestUpFingerprint(upName, title)
  if (upFp) {
    const hit = select.get(upFp)
    if (hit) return { matched: true, kind: 'up_title', hit }
  }
  const titleNorm = normalizeDigestTitle(title)
  if (titleNorm) {
    const rows = db.prepare("SELECT fingerprint, kind, site, item_id, pushed_at FROM digest_pushed_fp WHERE kind = 'title'").all()
    for (const row of rows) {
      const other = String(row.fingerprint ?? '').slice('title:'.length)
      if (!other) continue
      if (other === titleNorm || digestTitleJaccard(other, titleNorm) >= FP_TITLE_JACCARD) {
        return { matched: true, kind: 'title', hit: row }
      }
    }
  }
  return { matched: false, kind: '', hit: null }
}

/** 记一条已推指纹（URL / 标题 / UP+前6字 三键；INSERT OR IGNORE 幂等）。 */
export function recordPushedFingerprints(db, { url = '', title = '', upName = '', site = '', itemId = null, now = Date.now() } = {}) {
  const stmt = db.prepare('INSERT OR IGNORE INTO digest_pushed_fp (fingerprint, kind, site, item_id, pushed_at) VALUES (?, ?, ?, ?, ?)')
  const written = []
  const push = (fp, kind) => {
    if (!fp) return
    stmt.run(fp, kind, String(site ?? ''), itemId ?? null, now)
    written.push(fp)
  }
  push(digestUrlFingerprint(url), 'url')
  push(digestTitleFingerprint(title), 'title')
  push(digestUpFingerprint(upName, title), 'up_title')
  return written
}

const DIGEST_V2_COLUMNS = {
  score: 'REAL',
  site_external_id: 'TEXT',
  external_id: 'TEXT',
  pushed_at: 'INTEGER',
  pick_rank: 'INTEGER',
  copy: 'TEXT',
  meme_tags: 'TEXT',
  author_name: 'TEXT',
  author_mid: 'TEXT',
  play_count: 'INTEGER',
  like_count: 'INTEGER',
}

/**
 * v0/v1 → v2：单事务补列 + (site, external_id) 部分唯一索引 + digest_report +
 * digest_push_log 4 列 + digest_pushed_fp；迁移前文件级 .bak；迁移后断言行数不变。
 * 幂等：user_version ≥2 直接返回（不重复 ALTER、不重复备份）。
 */
export function migrateDigestDbToV2(db, { file = '', now = Date.now() } = {}) {
  const current = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  const countOf = (sql) => Number(db.prepare(sql).get()?.n ?? 0)
  if (current >= DIGEST_SCHEMA_VERSION) {
    return { from: current, to: current, applied: false, backup: '', before: null, after: null }
  }
  const before = {
    items: countOf('SELECT COUNT(*) AS n FROM digest_items'),
    pushed: countOf("SELECT COUNT(*) AS n FROM digest_items WHERE push_status = 'pushed'"),
    pushLog: countOf('SELECT COUNT(*) AS n FROM digest_push_log'),
  }
  // 迁移前文件级备份（只对已有数据的老库做；全新空库不留 .bak）
  let backup = ''
  if (file && fs.existsSync(file) && (before.items > 0 || before.pushLog > 0)) {
    backup = digestBackupPath(file, now)
    if (!fs.existsSync(backup)) fs.copyFileSync(file, backup)
  }
  const recovery = backup
    ? `回滚：Copy-Item -LiteralPath '${backup}' -Destination '${file}' -Force 后重新打开库（openDigestDb）`
    : '回滚：用迁移前的 digest.db.bak-YYYYMMDD-HHmm 覆盖 digest.db 后重新打开库'
  try {
    db.exec('BEGIN IMMEDIATE')
    ensureColumns(db, 'digest_items', DIGEST_V2_COLUMNS)
    ensureColumns(db, 'digest_push_log', { item_id: 'INTEGER', report_id: 'INTEGER', rank: 'INTEGER', seed: 'INTEGER' })
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_digest_site_external ON digest_items(site, external_id) WHERE external_id IS NOT NULL AND external_id <> ''")
    db.exec(`CREATE TABLE IF NOT EXISTS digest_report (
      session TEXT NOT NULL,
      day TEXT NOT NULL,
      item_id INTEGER,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session, day)
    )`)
    db.exec(`CREATE TABLE IF NOT EXISTS digest_pushed_fp (
      fingerprint TEXT PRIMARY KEY,
      kind TEXT,
      site TEXT,
      item_id INTEGER,
      pushed_at INTEGER
    )`)
    db.exec(`PRAGMA user_version = ${DIGEST_SCHEMA_VERSION}`)
    const midItems = countOf('SELECT COUNT(*) AS n FROM digest_items')
    const midPushed = countOf("SELECT COUNT(*) AS n FROM digest_items WHERE push_status = 'pushed'")
    if (midItems !== before.items || midPushed !== before.pushed) {
      throw new Error(`行数不一致：items ${before.items}→${midItems}，pushed ${before.pushed}→${midPushed}`)
    }
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* 已回滚 */ }
    throw new Error(`digest v2 迁移失败：${error?.message ?? error}。${recovery}`)
  }
  return { from: current, to: DIGEST_SCHEMA_VERSION, applied: true, backup, before, after: before }
}


// ---------------------------------------------------------------------------
// 媒体缓存（t43 口径：单文件≤50MB、目录总量≤500MB、LRU 7 天清）
// ---------------------------------------------------------------------------

export const MEDIA_MAX_BYTES = 50 * 1024 * 1024
export const MEDIA_DIR_TOTAL_BYTES = 500 * 1024 * 1024
export const MEDIA_LRU_MS = 7 * 24 * 3600 * 1000

function mediaDirOf(dbDir) { return path.join(dbDir, 'media') }

export function enforceMediaQuota(dir, { now = Date.now(), totalCap = MEDIA_DIR_TOTAL_BYTES, lruMs = MEDIA_LRU_MS } = {}) {
  let files = []
  try {
    files = fs.readdirSync(dir).map((name) => {
      const p = path.join(dir, name)
      const st = fs.statSync(p)
      return { p, size: st.size, mtime: st.mtimeMs }
    })
  } catch { return { removed: 0 } }
  let removed = 0
  // ① LRU 7 天
  for (const f of files) {
    if (now - f.mtime > lruMs) { try { fs.rmSync(f.p, { force: true }); removed += 1 } catch { /* 尽力 */ } }
  }
  // ② 总量超 500MB：按最旧删
  files = files.filter((f) => fs.existsSync(f.p))
  let total = files.reduce((s, f) => s + f.size, 0)
  files.sort((a, b) => a.mtime - b.mtime)
  for (const f of files) {
    if (total <= totalCap) break
    try { fs.rmSync(f.p, { force: true }); total -= f.size; removed += 1 } catch { /* 尽力 */ }
  }
  return { removed }
}

/** 下载媒体（checkUrl 前置 + 50MB 硬上限）。无源 URL 不下载（由调用方跳过）。 */
export async function downloadMedia(url, { fetchImpl = fetch, lookupImpl, maxBytes = MEDIA_MAX_BYTES, timeoutMs = 30000 } = {}) {
  const verdict = await checkUrl(url, lookupImpl ? { lookupImpl } : {})
  if (verdict.blocked) throw new Error(`blocked_${verdict.reason || 'internal'}`)
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'Mozilla/5.0 (compatible; QQBot-Baishi/1.0)' } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const declared = Number(res.headers?.get?.('content-length') ?? NaN)
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('media_too_large')
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > maxBytes) throw new Error('media_too_large')
  return buf
}

// ---------------------------------------------------------------------------
// 入库（过滤硬门 → 文案直插 / 媒体先过滤周边文本再下载缓存）
// ---------------------------------------------------------------------------

/**
 * 入库一条。过滤命中即丢弃+日志（返回 {inserted:false, reason}）。
 * 媒体条目：raw.mediaUrl 存在且过滤通过 → 下载缓存（>50MB 降级为只存链接不缓存）。
 * 无源媒体不抓：无 mediaUrl 的普通文案行 media_path 为空。
 */
export async function ingestItem(db, raw, {
  lists = DEFAULT_FILTER_LISTS,
  now = Date.now(),
  fetchImpl = fetch,
  lookupImpl,
  downloadImpl,
  dbDir,
  kind = '逆天',
} = {}) {
  const title = String(raw.title ?? '').trim().slice(0, 160)
  const excerpt = String(raw.excerpt ?? '').trim()
  const site = String(raw.site ?? 'unknown')
  const url = String(raw.sourceUrl ?? '').trim()
  if (!title || !url) return { inserted: false, reason: 'bad_item' }
  // 过滤硬门（入库前；媒体类同样用周边文本=标题+短摘）
  const verdict = filterItem({ title, excerpt, fullText: raw.fullText === true, lists })
  if (!verdict.ok) {
    noteFilter(verdict.reason, site, now)
    db.prepare('INSERT INTO digest_filter_log (ts, reason, site) VALUES (?, ?, ?)').run(now, verdict.reason, site)
    return { inserted: false, reason: verdict.reason }
  }
  // 摘抄超 200：fetcher 侧本应截短；直插超长同样按版权硬门拒（filterItem 已拦 >200，这里兜底截断 200 内的）
  const excerpt200 = excerpt.slice(0, 200)
  let mediaPath = null
  let mediaKind = null
  if (raw.mediaUrl) {
    const dir = dbDir || digestDir()
    try {
      const download = downloadImpl || ((u) => downloadMedia(u, { fetchImpl, lookupImpl }))
      const buf = await download(raw.mediaUrl)
      if (buf.length > MEDIA_MAX_BYTES) throw new Error('media_too_large')
      const mediaDir = mediaDirOf(dir)
      fs.mkdirSync(mediaDir, { recursive: true })
      const ext = (String(raw.mediaUrl).split('?')[0].match(/\.(jpe?g|png|gif|webp)$/iu) || [, '.jpg'])[1]
      const fname = `${now}-${Buffer.from(String(raw.mediaUrl)).toString('hex').slice(0, 24)}${ext}`
      fs.writeFileSync(path.join(mediaDir, fname), buf)
      enforceMediaQuota(mediaDir, { now })
      mediaPath = path.join(mediaDir, fname)
      mediaKind = raw.mediaKind || '图片'
    } catch (error) {
      // 超限/下载失败 → 降级：只存链接不缓存（t43 口径），不阻断文案行
      if (String(error?.message) === 'media_too_large') {
        noteFilter('media_too_large_degraded_link', site, now)
      } else {
        noteFilter(`media_fetch_failed:${String(error?.message).slice(0, 40)}`, site, now)
      }
      mediaPath = null
      mediaKind = null
    }
  }
  const kindFinal = ['逆天', '存疑', '搞笑', '低营养'].includes(raw.kind) ? raw.kind : kind
  const res = db.prepare(`
    INSERT OR IGNORE INTO digest_items
      (title, excerpt, source_url, site, kind, fetched_at, push_status, filter_result, media_path, media_kind, media_url, source_note, external_id)
    VALUES (?, ?, ?, ?, ?, ?, 'new', NULL, ?, ?, ?, ?, ?)
  `).run(title, excerpt200, url, site, kindFinal, now, mediaPath, mediaKind, raw.mediaUrl ?? null, raw.sourceNote ?? null, raw.externalId ? String(raw.externalId).slice(0, 120) : null)
  const dup = Number(res.changes) === 0
  return { inserted: !dup, reason: dup ? 'duplicate' : 'ok', mediaPath, kind: kindFinal }
}

// ---------------------------------------------------------------------------
// 三源抓取（t43 换源：贴吧神贴 + 抖音热榜 + 虎扑步行街；纯热搜榜弃用）
// ---------------------------------------------------------------------------

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36'
const decodeEntities = (s) => String(s).replace(/&amp;/gu, '&').replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&quot;/gu, '"').replace(/&#(\d+);/gu, (_, d) => String.fromCodePoint(Number(d)))

export function parseTieba(text) {
  const j2 = JSON.parse(text)
  const list = j2?.data?.bang_topic?.topic_list
  if (!Array.isArray(list)) return []
  return list.map((t) => ({
    site: 'tieba',
    kind: '逆天',
    title: String(t.topic_name ?? ''),
    excerpt: String(t.topic_desc || t.abstract || '').slice(0, 400),
    sourceUrl: decodeEntities(String(t.topic_url || `https://tieba.baidu.com/hottopic/browse/hottopic?topic_id=${t.topic_id}`)),
    mediaUrl: t.topic_pic ? String(t.topic_pic) : null,
    mediaKind: '图片',
    sourceNote: '贴吧话题榜',
  }))
}

export function parseDouyin(text) {
  const j2 = JSON.parse(text)
  const list = j2?.data?.word_list
  if (!Array.isArray(list)) return []
  return list.map((w) => ({
    site: 'douyin',
    kind: '存疑',
    title: String(w.word ?? ''),
    excerpt: `抖音热榜第${w.max_rank ?? '?'}位，热度 ${w.hot_value ?? 0}`,
    sourceUrl: w.sentence_id ? `https://www.douyin.com/hot/${w.sentence_id}` : 'https://www.douyin.com/hot',
    mediaUrl: w.word_cover ? String(w.word_cover) : null,
    mediaKind: '图片',
    sourceNote: '抖音热榜',
  }))
}

export function parseHupu(text) {
  const re = /<a[^>]*href="(\/\d{6,}\.html)"[^>]*>([\s\S]*?)<\/a>/gu
  const out = []
  const seen = new Set()
  for (const m of text.matchAll(re)) {
    const href = m[1]
    if (seen.has(href)) continue
    seen.add(href)
    const title = decodeEntities(m[2].replace(/<[^>]+>/gu, ' ')).replace(/\s+/gu, ' ').trim()
    if (title.length < 4) continue
    out.push({
      site: 'hupu',
      kind: '搞笑',
      title: title.slice(0, 160),
      excerpt: title.slice(0, 200),
      sourceUrl: `https://bbs.hupu.com${href}`,
      mediaUrl: null,
      sourceNote: '虎扑步行街',
    })
    if (out.length >= 12) break
  }
  return out
}

export const TEXT_SOURCES = Object.freeze([
  { site: 'tieba', url: 'https://tieba.baidu.com/hottopic/browse/topicList', parse: parseTieba },
  { site: 'douyin', url: 'https://www.douyin.com/aweme/v1/web/hot/search/list/?device_platform=webapp&channel=web_hot', parse: parseDouyin, headers: { referer: 'https://www.douyin.com/' } },
  { site: 'hupu', url: 'https://bbs.hupu.com', parse: parseHupu },
])

/** 按需刷新：逐源 checkUrl→fetch→parse→ingest（单源失败不断全链）。 */
export async function refreshSources(db, {
  fetchImpl = fetch,
  lookupImpl,
  lists = DEFAULT_FILTER_LISTS,
  now = Date.now(),
  dbDir,
  perSourceLimit = 8,
  withMedia = true,
  // 2026-11-09：默认只搬 B站；要启用另外三个来源（贴吧/抖音/虎扑），把 'legacy' 加进 sources。
  sources = ['bilibili'],
} = {}) {
  const stats = { sources: 0, fetched: 0, inserted: 0, blocked: 0, media: 0, errors: [] }
  const wantLegacy = Array.isArray(sources) && sources.includes('legacy')
  for (const src of (wantLegacy ? TEXT_SOURCES : [])) {
    try {
      const verdict = await checkUrl(src.url, lookupImpl ? { lookupImpl } : {})
      if (verdict.blocked) { stats.errors.push(`${src.site}:blocked`); continue }
      const res = await fetchImpl(src.url, {
        headers: { 'user-agent': UA, ...(src.headers || {}) },
        signal: AbortSignal.timeout(15000),
      })
      if (!res.ok) { stats.errors.push(`${src.site}:HTTP${res.status}`); continue }
      const items = src.parse(await res.text())
      stats.sources += 1
      for (const item of items.slice(0, perSourceLimit)) {
        stats.fetched += 1
        // 媒体条目带图；非媒体源（hupu）不带
        const r = await ingestItem(db, item, { lists, now, fetchImpl, lookupImpl, dbDir })
        if (r.inserted) {
          stats.inserted += 1
          if (r.mediaPath) stats.media += 1
        } else if (String(r.reason).startsWith('blocked')) stats.blocked += 1
      }
      if (!withMedia) { /* 一期恒带图；withMedia 预留 */ }
    } catch (error) {
      stats.errors.push(`${src.site}:${String(error?.message ?? error).slice(0, 40)}`)
    }
  }
  // t21 B1-S2：适配器源（bilibili 三路）。任一通道失败/熔断只降该源，绝不阻塞整轮。
  const adapters = (Array.isArray(sources) && sources.includes('bilibili')) ? [BILI_ADAPTER] : []
  stats.adapters = []
  for (const adapter of adapters) {
    if (!adapter || typeof adapter.fetch !== 'function') continue
    try {
      const client = createBiliClient({ fetchImpl, now: () => now, stateDir: dbDir || digestDir() })
      const got = await adapter.fetch({ client })
      const channels = got?.stats?.channels ?? []
      stats.adapters.push({ site: adapter.site, ok: channels.some((c) => c.ok), channels })
      if (channels.some((c) => c.ok)) stats.sources += 1
      for (const item of (got?.items ?? []).slice(0, perSourceLimit)) {
        if (!item?.sourceUrl) continue
        const enriched = typeof adapter.enrich === 'function' ? await adapter.enrich(item, { client }) : item
        stats.fetched += 1
        const r = await ingestItem(db, enriched, { lists, now, fetchImpl, lookupImpl, dbDir })
        if (r.inserted) {
          stats.inserted += 1
          if (r.mediaPath) stats.media += 1
        } else if (String(r.reason).startsWith('blocked')) stats.blocked += 1
      }
    } catch (error) {
      stats.errors.push(`${adapter.site}:${String(error?.message ?? error).slice(0, 40)}`)
    }
  }
  return stats
}

// ---------------------------------------------------------------------------
// 显式触发 + 限额
// ---------------------------------------------------------------------------

export const DIGEST_COOLDOWN_MS = 30 * 60 * 1000
export const DIGEST_DAILY_LIMIT = 10
export const DIGEST_MAX_PER_PUSH = 3
const EXPLICIT_RE = /^\/digest(\s|$)/iu
const KEYWORD = ['搬', '屎'].join('')
// 2026-11-09：「搬点屎来」「搬个屎」「赛博搬屎」等变体也算显式触发（用户口语多变）。
const DIGEST_INTENT_RE = /搬(?:点|个|些|坨|一|几)?屎|赛博搬屎/u

export function isExplicitTrigger(text) {
  const t = String(text ?? '').trim()
  return EXPLICIT_RE.test(t) || t.includes(KEYWORD) || DIGEST_INTENT_RE.test(t)
}

export function digestEnabled(env = process.env) {
  const v = String(env?.QQBOT_DIGEST ?? '').trim().toLowerCase()
  return !(v === '0' || v === 'off' || v === 'false' || v === 'no')
}

// ---------------------------------------------------------------------------
// t64 同意门（一次性长免责 + 确认启用 + 状态持久化 + 关闭指令）
//   群聊：首次触发 → 发长免责 → 群主/管理员 /digest on 确认 → 启用（此后推送零免责）
//   私聊：首次触发 → 发长免责 → 用户 /digest on 确认 → 启用
//   未确认前拒绝发送内容（普通成员 /digest on 无效、群主/管理员生效）；/digest off 撤销。
//   状态落 state/digest-consent.json（tmp+rename 原子写，按群/按私聊独立桶）。
// ---------------------------------------------------------------------------

export const DIGEST_MARKER = '[DIGEST]'
export const CONSENT_REPROMPT_MS = 30 * 60 * 1000
// 长免责（t63 文案 + 补开启/关闭指引，便于用户知道怎么确认）
export const CONSENT_DISCLAIMER_GROUP = '【搬屎·群版】本功能仅群主/管理员开启后可用（群主/管理员发 /digest on 开启、/digest off 关闭）。推送内容为网络公开渠道搬运，真伪未核实、可能过时或断章取义，仅供娱乐，不代表本群与机器人立场；版权归原作者，仅短摘/表情包转发，涉侵权或不实请联系原发布者；敏感题材一律不推。'
export const CONSENT_DISCLAIMER_USER = '【搬屎·私聊】本功能首次使用需你确认开启（发 /digest on 开启、/digest off 关闭）。内容声明：网络搬运、真伪存疑、仅供娱乐、非商用、仅短摘+原图，涉事即删。'
// 30 分钟内重复触发 → 只回一行短提醒（避免长免责刷屏）
export const CONSENT_REMINDER_GROUP = '【搬屎】尚未开启：群主/管理员发送 /digest on 即可开启。'
export const CONSENT_REMINDER_USER = '【搬屎】尚未开启：发送 /digest on 即可开启。'
export const CONSENT_GRANTED = '【搬屎】已开启：此后推送不再带免责声明（关闭：/digest off）。'
export const CONSENT_REVOKED = '【搬屎】已关闭：再次使用需重新确认（/digest on 开启）。'
export const CONSENT_NEED_ADMIN = '【搬屎】仅群主/管理员可开启本功能。'
// 点缀（t63：默认关）——开启后才注入，告诉模型可输出 [DIGEST] 调用本功能块。
export const DIGEST_NUDGE_INSTRUCTION = '【可用功能】当用户想看「搬屎/发💩/整点乐子」时，你可以只回一个标记 [DIGEST]（可带一句口头禅），系统会接管发送内容；不要自己编造搬运内容。'
export function digestNudgeEnabled(env = process.env) {
  const v = String(env?.QQBOT_DIGEST_NUDGE ?? '').trim().toLowerCase()
  return v === '1' || v === 'on' || v === 'true' || v === 'yes'
}

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

export function consentStateDir() {
  return process.env.QQBOT_STATE_DIR || path.join(process.cwd(), 'state')
}
export function consentFilePath(stateDir = consentStateDir()) {
  return path.join(stateDir, 'digest-consent.json')
}
function consentBucket(scope) { return scope === 'group' ? 'groups' : 'users' }

export function readConsent(stateDir = consentStateDir()) {
  try {
    const raw = JSON.parse(fs.readFileSync(consentFilePath(stateDir), 'utf8'))
    return {
      groups: isObj(raw?.groups) ? raw.groups : {},
      users: isObj(raw?.users) ? raw.users : {},
    }
  } catch {
    return { groups: {}, users: {} }
  }
}

export function writeConsent(data, stateDir = consentStateDir()) {
  const file = consentFilePath(stateDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  return file
}

export function getConsent(scope, key, stateDir = consentStateDir()) {
  const data = readConsent(stateDir)
  const rec = data[consentBucket(scope)]?.[String(key ?? '')]
  return isObj(rec) ? rec : null
}

export function isConsented(scope, key, stateDir = consentStateDir()) {
  return getConsent(scope, key, stateDir)?.enabled === true
}

export function grantConsent(scope, key, grantedBy, stateDir = consentStateDir(), now = Date.now()) {
  const data = readConsent(stateDir)
  const bucket = consentBucket(scope)
  const id = String(key ?? '')
  const prev = isObj(data[bucket]?.[id]) ? data[bucket][id] : {}
  data[bucket][id] = { ...prev, enabled: true, grantedBy: String(grantedBy ?? ''), at: Number(now) || Date.now() }
  writeConsent(data, stateDir)
  return data[bucket][id]
}

export function revokeConsent(scope, key, stateDir = consentStateDir(), now = Date.now()) {
  const data = readConsent(stateDir)
  const bucket = consentBucket(scope)
  const id = String(key ?? '')
  const prev = isObj(data[bucket]?.[id]) ? data[bucket][id] : {}
  data[bucket][id] = { ...prev, enabled: false, revokedAt: Number(now) || Date.now() }
  writeConsent(data, stateDir)
  return data[bucket][id]
}

/** /digest on|off 开关命令识别（大小写不敏感、前后空白容忍）。 */
export function parseDigestCommand(text) {
  const t = String(text ?? '').trim().toLowerCase()
  if (/^\/digest\s+on$/u.test(t)) return 'on'
  if (/^\/digest\s+off$/u.test(t)) return 'off'
  return null
}

/**
 * 模型调用标记（t63 选型 A：标记 token 拦截，[SEND_FILE]/[[PASS]] 同款先例）：
 * 回复含 [DIGEST] → 剥掉标记返回剩余文字。模型不生成搬运内容本身——执行层从 DB 取。
 */
export function consumeDigestMarker(reply) {
  const raw = String(reply ?? '')
  if (!raw.includes(DIGEST_MARKER)) return { called: false, text: raw }
  const text = raw
    .split(DIGEST_MARKER)
    .join('')
    .replace(/[ \t]+$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  return { called: true, text }
}

/** 未确认态的长免责节流（30min 内重复触发只回短提醒）。 */
const consentPromptedAt = new Map()
export function _consentPromptedAtForTest() { return consentPromptedAt }

/** 上海零点（当日窗口，全局日限用）。 */
function dayStartMs(now) {
  const shifted = new Date(now + 8 * 3600 * 1000)
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - 8 * 3600 * 1000
}

export function dailyPushedCount(db, now = Date.now()) {
  const row = db.prepare('SELECT COALESCE(SUM(count), 0) AS n FROM digest_push_log WHERE ts >= ?').get(dayStartMs(now))
  return Number(row?.n ?? 0)
}

// ---------------------------------------------------------------------------
// 推送文本（免责强制 + 来源标注 + 媒体降级注明）
// ---------------------------------------------------------------------------

/** 无免责声明头 → null（调用方绝不发送）。 */
export function guardDisclaimer(text) {
  return String(text ?? '').startsWith(DISCLAIMER_HEAD) ? String(text) : null
}

export function buildDigestPush(db, {
  now = Date.now(),
  max = DIGEST_MAX_PER_PUSH,
  lists = DEFAULT_FILTER_LISTS,
  // t64：consented=true → 启用后推送零免责头（显式取代 t41「每条必带免责」）；默认 false 保持缺头拒发的旧安全语义。
  consented = false,
} = {}) {
  const rows = db.prepare("SELECT * FROM digest_items WHERE push_status = 'new' ORDER BY fetched_at DESC, id DESC").all()
  const picked = []
  for (const row of rows) {
    if (picked.length >= max) break
    // 黑名单话题：推送时再查一道，命中即跳（标 filtered）
    const hit = findHitIndex(`${row.title}\n${row.excerpt}`, lists.blacklist)
    if (hit >= 0) {
      db.prepare("UPDATE digest_items SET push_status = 'filtered', filter_result = 'blocked:blacklist' WHERE id = ?").run(row.id)
      noteFilter('blocked:blacklist', row.site, now)
      continue
    }
    // t20 B1-S1：永不重复——已推指纹（URL / UP+标题前6字 / 标题 bigram≥0.85）在候选阶段直接排除。
    const dup = findPushedFingerprint(db, { url: row.source_url, title: row.title, upName: row.author_name })
    if (dup.matched) {
      db.prepare("UPDATE digest_items SET push_status = 'filtered', filter_result = ? WHERE id = ?")
        .run(`dup:pushed_${dup.kind}`, row.id)
      continue
    }
    picked.push(row)
  }
  if (!picked.length) return { text: '', count: 0, items: [], skipped: true, reason: 'no_fresh' }
  // t46 去链接：推送文案 = [免责头] + 标签 + 标题 + 短摘，零 URL（原图链/降级链/原文链三行全部删除）；
  // 有本地缓存图的条目由 tryDigestPush 的 sendImage 单独发真图，失败也只回退纯文案（仍零链接）。
  const lines = consented ? [] : [DISCLAIMER]
  let hasMedia = false
  for (const [i, row] of picked.entries()) {
    lines.push('')
    lines.push(`${i + 1}.【${row.kind}】${row.title}（${row.site}）`)
    if (row.excerpt) lines.push(`   ${row.excerpt.slice(0, 200)}`)
    if (row.media_path && fs.existsSync(row.media_path)) hasMedia = true
  }
  lines.push('', hasMedia ? MEME_SOURCE_NOTE : MEME_SOURCE_NOTE.replace('；图片未鉴图，涉事即删。', '。'))
  let text = lines.join('\n')
  if (consented) text = text.replace(/^\n+/, '')
  // 免责强制只对「应带免责」的路径生效；consented 路径按契约零免责头。
  const safe = consented ? text : guardDisclaimer(text)
  if (!safe) return { text: '', count: 0, items: [], refused: 'no_disclaimer' }
  // t20 B1-S1：推送成功即写永久指纹（URL/标题/UP+前6字），供后续「永不重复」排除。
  for (const row of picked) {
    db.prepare("UPDATE digest_items SET push_status = 'pushed', pushed_at = ? WHERE id = ?").run(now, row.id)
    recordPushedFingerprints(db, {
      url: row.source_url,
      title: row.title,
      upName: row.author_name,
      site: row.site,
      itemId: row.id,
      now,
    })
  }
  db.prepare('INSERT INTO digest_push_log (ts, session, count) VALUES (?, ?, ?)').run(now, 'global', picked.length)
  return { text: safe, count: picked.length, items: picked }
}

// ---------------------------------------------------------------------------
// 媒体出站 payload（t46：QQ /files file_type=1 图 + msg_type=7 富媒体真发图已接入 push 流程，
// 见 tryDigestPush 的 sendImage 回调；发送失败只降级纯文案——文案本身零链接，兜底仍零链接）
// ---------------------------------------------------------------------------

export function uploadDigestImagePayload(filePath) {
  const buf = fs.readFileSync(filePath)
  if (buf.length > MEDIA_MAX_BYTES) throw new Error('media_too_large')
  return {
    fileType: 1,
    fileData: buf.toString('base64'),
    bytes: buf.length,
    name: path.basename(filePath),
  }
}

// ---------------------------------------------------------------------------
// 主入口：tryDigestPush（bridge 双路早期拦截）
// ---------------------------------------------------------------------------

/**
 * @param {{text:string, sessionKey:string, send:(t:string)=>Promise<void>, sendImage?:(p:{filePath:string,name:string})=>Promise<void>, now?:number, db?:object,
 *          fetchImpl?:Function, lookupImpl?:object, lists?:object, env?:object, cooldownMs?:number,
 *          scope?:'group'|'user', key?:string, memberRole?:string, stateDir?:string, origin?:'explicit'|'model'}} opts
 * @returns {Promise<{handled:boolean, reason?:string, pushed?:number, text?:string, imagesSent?:number, imagesFailed?:number}>}
 */
export async function tryDigestPush({
  text,
  sessionKey = 'default',
  send,
  sendImage,
  now = Date.now(),
  db,
  fetchImpl = fetch,
  lookupImpl,
  lists = DEFAULT_FILTER_LISTS,
  env = process.env,
  cooldownMs = DIGEST_COOLDOWN_MS,
  scope = 'user',
  key = '',
  memberRole = 'member',
  stateDir = '',
  origin = 'explicit',
  dailyReport = false,
} = {}) {
  const consentDir = String(stateDir ?? '').trim() || consentStateDir()
  const consentKey = String(key ?? '').trim() || String(sessionKey ?? '').trim()
  // 确认权限：群聊需群主/管理员；私聊用户本人即可确认。
  const canConfirm = scope === 'group'
    ? (memberRole === 'owner' || memberRole === 'admin')
    : true

  // ① 同意门开关命令：/digest on|off（始终可执行——关闭随时允许，开启需权限）
  const cmd = parseDigestCommand(text)
  if (cmd === 'off') {
    revokeConsent(scope, consentKey, consentDir, now)
    await send(CONSENT_REVOKED)
    return { handled: true, reason: 'consent_revoked' }
  }
  if (cmd === 'on') {
    if (!canConfirm) {
      await send(CONSENT_NEED_ADMIN)
      return { handled: true, reason: 'consent_denied_role' }
    }
    grantConsent(scope, consentKey, scope === 'group' ? memberRole : 'self', consentDir, now)
    await send(CONSENT_GRANTED)
    return { handled: true, reason: 'consent_granted' }
  }
  // ② 非显式触发且非模型调用 → 不接管（零推送、零行为变化）
  if (origin !== 'model' && !isExplicitTrigger(text)) return { handled: false, reason: 'not_explicit' }
  // ③ 总闸（默认开；QQBOT_DIGEST=0 全关）
  if (!digestEnabled(env)) return { handled: false, reason: 'disabled' }

  // ④ 同意门：未确认 → 发长免责（首次）/短提醒（30min 内重复），拒绝发送内容。
  if (!isConsented(scope, consentKey, consentDir)) {
    const pk = `${scope}:${consentKey}`
    const lastPrompt = consentPromptedAt.get(pk) ?? 0
    const repeat = now - lastPrompt < CONSENT_REPROMPT_MS
    consentPromptedAt.set(pk, now)
    await send(repeat
      ? (scope === 'group' ? CONSENT_REMINDER_GROUP : CONSENT_REMINDER_USER)
      : (scope === 'group' ? CONSENT_DISCLAIMER_GROUP : CONSENT_DISCLAIMER_USER))
    return { handled: true, reason: 'consent_required' }
  }

  const own = !db
  const store = db || openDigestDb()
  try {
    // ⑤ 同会话冷却（≥30min）——只发提示不带内容
    const last = sessionLastPush.get(String(sessionKey)) ?? 0
    if (now - last < cooldownMs) {
      await send(`【搬屎】同会话冷却中，${Math.ceil((cooldownMs - (now - last)) / 60000)} 分钟后再来。`)
      return { handled: true, reason: 'rate_session' }
    }
    // ⑥ 全局日限（≤10）
    if (dailyPushedCount(store, now) >= DIGEST_DAILY_LIMIT) {
      await send('【搬屎】今日搬运额度已用完（每日≤10 条），明天再来。')
      return { handled: true, reason: 'rate_daily' }
    }
    // ⑦' t22 B1-S3：日报路径（乐子人打分 + top6 随机选品 + 独立链接行；1 条/日/会话幂等）。
    if (dailyReport) {
      const leziBase = String(env?.QQBOT_LEZI_BASE_URL ?? '').trim() || 'http://127.0.0.1:8085/v1/chat/completions'
      const daily = await runDailyDigest({
        db: store,
        sessionKey,
        now,
        consented: true,
        fetchImpl,
        baseURL: leziBase,
        seed: now,
        log: (level, event, fields) => noteFilter(`${event}:${fields?.itemId ?? ''}`, 'digest', now),
      })
      if (daily.skipped) {
        const reason = daily.reason === 'report_exists' ? 'report_exists' : 'no_fresh'
        if (reason === 'no_fresh') {
          noteFilter('digest_skip_no_fresh', 'digest', now)
          try {
            store.prepare('INSERT INTO digest_filter_log (ts, reason, site) VALUES (?, ?, ?)').run(now, 'digest_skip_no_fresh', 'digest')
          } catch { /* 日志写失败不影响跳过 */ }
        }
        await send(reason === 'report_exists'
          ? '【搬屎】今天的日报已经发过了，明天见。'
          : '【搬屎】暂时没有没搬过的新货（池空），本次跳过。')
        return { handled: true, skipped: true, reason }
      }
      sessionLastPush.set(String(sessionKey), now)
      await send(daily.text)
      return { handled: true, reason: 'pushed', pushed: 1, text: daily.text, daily: true, imagesSent: 0, imagesFailed: 0 }
    }
    // ⑦ 按需抓取（失败不拦：库内已有新货照样推）
    try {
      await refreshSources(store, { fetchImpl, lookupImpl, lists, now, dbDir: digestDir() })
    } catch (error) {
      noteFilter(`refresh_failed:${String(error?.message).slice(0, 40)}`, 'refresh', now)
    }
    // ⑧ 组装（含黑名单跳过 + 单次≤3；已同意 → 零免责头）
    const built = buildDigestPush(store, { now, lists, consented: true })
    if (!built.count) {
      // t20 B1-S1：池空（全被过滤/全是搬过的）→ skip，不推送、不占冷却；事件写 digest_filter_log。
      noteFilter('digest_skip_no_fresh', 'digest', now)
      try {
        store.prepare('INSERT INTO digest_filter_log (ts, reason, site) VALUES (?, ?, ?)').run(now, 'digest_skip_no_fresh', 'digest')
      } catch { /* 日志写失败不影响跳过 */ }
      await send('【搬屎】暂时没有没搬过的新货（池空），本次跳过。')
      return { handled: true, skipped: true, reason: 'no_fresh' }
    }
    // ⑨ 免责强制只适用于「应带免责」路径；consented 路径按契约零免责头（显式取代 t41 逐条免责）。
    sessionLastPush.set(String(sessionKey), now)
    await send(built.text)
    // t46 媒体出站：文本（零链接）先发，再逐张发缓存真图；单张失败只计数不抛——
    // 最坏情况就是纯文案推送，仍然零链接（sendImage 未注入时同理，imagesSent=0）。
    let imagesSent = 0
    let imagesFailed = 0
    if (typeof sendImage === 'function') {
      for (const row of built.items) {
        if (!row.media_path || !fs.existsSync(row.media_path)) continue
        try {
          await sendImage({ filePath: row.media_path, name: path.basename(row.media_path) })
          imagesSent += 1
        } catch {
          imagesFailed += 1
        }
      }
    }
    return { handled: true, reason: 'pushed', pushed: built.count, text: built.text, imagesSent, imagesFailed }
  } finally {
    if (own) { try { store.close() } catch { /* 尽力 */ } }
  }
}

/** 会话冷却状态（进程内存即可：重启清零=放宽，不会误放行超限内容） */
const sessionLastPush = new Map()
export function _sessionLastPushForTest() { return sessionLastPush }

// ---------------------------------------------------------------------------
// t22 B1-S3：乐子人打分 / 随机选品 / 日报（独立链接行）
// ---------------------------------------------------------------------------

export const LEZI_TIMEOUT_MS = 8000
export const LEZI_MAX_CALLS = 6
export const LEZI_TEMPERATURE = 0.9
export const LEZI_MAX_TOKENS = 220
export const LEZI_COPY_MAX = 60
export const DIGEST_TOP_N = 6
export const DIGEST_SOFTMAX_T = 0.25
export const DIGEST_FRESH_HALF_LIFE_MS = 36 * 3600 * 1000
export const DIGEST_LINK_HOSTS = Object.freeze(['b23.tv', 'bilibili.com', 'www.bilibili.com', 'm.bilibili.com'])
export const DIGEST_SCORE_WEIGHTS = Object.freeze({ heat: 0.30, fresh: 0.20, literal: 0.20, source: 0.10, model: 0.20 })

// t24 F1：默认按**模块目录**解析（...\official\..\persona\persona-lezi.txt），
// 不再依赖 process.cwd()——生产桥 cwd=official/ 时旧实现会解析到不存在的
// official\persona\persona-lezi.txt，导致 persona 为空、日报恒走模板兜底。
export const BAISHI_MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

export function leziPersonaPath(dir = '', config = null) {
  const override = String(dir ?? '').trim() || String(config?.baishi?.personaDir ?? '').trim()
  if (override) return path.join(path.resolve(override), 'persona-lezi.txt')
  return path.resolve(BAISHI_MODULE_DIR, '..', 'persona', 'persona-lezi.txt')
}

const leziPersonaCache = new Map()
/** 读预设：按最终路径缓存；缺失只记一次 lezi_persona_missing，返回 ''（安全兜底，不崩）。 */
export function loadLeziPersona({ dir = '', config = null, log = () => {}, fsImpl = fs } = {}) {
  const file = leziPersonaPath(dir, config)
  if (leziPersonaCache.has(file)) return leziPersonaCache.get(file)
  let text = ''
  try {
    text = String(fsImpl.readFileSync(file, 'utf8')).trim()
  } catch {
    text = ''
    noteFilter('lezi_persona_missing', 'persona', Date.now())
    log('warn', 'lezi_persona_missing', { file })
  }
  leziPersonaCache.set(file, text)
  return text
}

export function _resetLeziPersonaCache() { leziPersonaCache.clear() }

export function stripUrls(text = '') {
  return String(text ?? '').replace(/https?:\/\/\S+/giu, '').replace(/\bbv[0-9a-z]{10}\b/giu, '').replace(/\s{2,}/gu, ' ').trim()
}

export function templateLeziCopy(item = {}) {
  const up = stripUrls(item.authorName || item.up || '') || '这个UP'
  const title = stripUrls(item.title || '') || '这条视频'
  return stripUrls(`【乐子】${up} 又把「${title.slice(0, 18)}」整出新花样，谁懂啊家人们`).slice(0, LEZI_COPY_MAX)
}

export function buildLeziUserContent(item = {}, { subtitleChars = 8000 } = {}) {
  const parts = [`标题：${stripUrls(item.title || '')}`]
  if (item.authorName) parts.push(`UP主：${stripUrls(item.authorName)}`)
  if (item.playCount) parts.push(`播放：${item.playCount}`)
  const subtitle = stripUrls(item.subtitle || item.excerpt || '').slice(0, subtitleChars)
  if (subtitle) parts.push(`字幕节选：${subtitle}`)
  const comments = stripUrls(item.commentSummary || '').slice(0, 800)
  if (comments) parts.push(`热评摘要：${comments}`)
  return parts.join('\n')
}

/** 解析乐子人输出；失败一律兜底 {score:0.5, copy:模板}，不重试、不抛。 */
export function parseLeziReply(raw, item = {}) {
  const text = String(raw ?? '').trim().replace(/^```(?:json)?/iu, '').replace(/```$/u, '')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const data = JSON.parse(text.slice(start, end + 1))
      const score = Number(data?.score)
      const copy = stripUrls(String(data?.copy ?? '')).slice(0, LEZI_COPY_MAX)
      const oneLiner = stripUrls(String(data?.oneLiner ?? '')).slice(0, 30)
      const tags = Array.isArray(data?.tags) ? data.tags.map((t) => stripUrls(String(t)).slice(0, 6)).filter(Boolean).slice(0, 4) : []
      if (Number.isFinite(score) && score >= 0 && score <= 1 && copy) {
        return { score: Math.round(score * 100) / 100, oneLiner, tags, copy, fallback: false }
      }
    } catch { /* 落到兜底 */ }
  }
  return { score: 0.5, oneLiner: '', tags: [], copy: templateLeziCopy(item), fallback: true }
}

/** 调 8085 乐子人打分（temperature 0.9 / max_tokens 220 / timeout 8s）。失败兜底 0.5，不重试。 */
export async function scoreItemLezi(item = {}, {
  fetchImpl = fetch,
  baseURL = 'http://127.0.0.1:8085/v1/chat/completions',
  model = 'deepseek-flash-kb',
  persona = '',
  timeoutMs = LEZI_TIMEOUT_MS,
  signal,
} = {}) {
  const system = String(persona ?? '').trim() || loadLeziPersona()
  if (!system || typeof fetchImpl !== 'function') return parseLeziReply('', item)
  try {
    const res = await fetchImpl(baseURL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: LEZI_TEMPERATURE,
        max_tokens: LEZI_MAX_TOKENS,
        stream: false,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: buildLeziUserContent(item) },
        ],
      }),
      signal: signal || AbortSignal.timeout(timeoutMs),
    })
    if (!res || res.ok === false) return parseLeziReply('', item)
    const data = await res.json()
    const content = data?.choices?.[0]?.message?.content ?? ''
    return parseLeziReply(content, item)
  } catch {
    return parseLeziReply('', item)
  }
}

const clamp01 = (value) => Math.max(0, Math.min(1, Number(value) || 0))

/** 五路分量：heat / fresh(36h 半衰) / literal / source / model。 */
export function digestScoreParts(item = {}, { now = Date.now(), modelScore = 0.5 } = {}) {
  const play = Number(item.playCount ?? 0) || 0
  const like = Number(item.likeCount ?? 0) || 0
  const heat = clamp01(Math.log10(1 + play + 2 * like) / 6)
  const age = Math.max(0, now - Number(item.fetchedAt ?? item.fetched_at ?? now))
  const fresh = clamp01(0.5 ** (age / DIGEST_FRESH_HALF_LIFE_MS))
  const literal = clamp01(normalizeDigestTitle(item.title ?? '').length / 24)
  const source = item.site === 'bilibili' ? 1 : 0.6
  const model = clamp01(modelScore)
  const w = DIGEST_SCORE_WEIGHTS
  return {
    heat, fresh, literal, source, model,
    total: clamp01(w.heat * heat + w.fresh * fresh + w.literal * literal + w.source * source + w.model * model),
  }
}

export function mulberry32(seed = 1) {
  let a = Number(seed) >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** softmax(T=0.25) 采样：分数相同/相近时也有随机性；rng 可注入以保证可复现。 */
export function softmaxSample(rows = [], { temperature = DIGEST_SOFTMAX_T, rng = Math.random } = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && Number.isFinite(r.score)) : []
  if (!list.length) return null
  const t = Math.max(0.01, Number(temperature) || DIGEST_SOFTMAX_T)
  const maxScore = Math.max(...list.map((r) => r.score))
  const weights = list.map((r) => Math.exp((r.score - maxScore) / t))
  const total = weights.reduce((s, v) => s + v, 0)
  let roll = rng() * total
  for (let i = 0; i < list.length; i += 1) {
    roll -= weights[i]
    if (roll <= 0) return list[i]
  }
  return list[list.length - 1]
}

/** 近 3 次已推的 site/tags/UP 重叠 → ×0.6；同 site 连续 >2 时丢弃。 */
export function applyDigestPenalties(rows = [], { recent = [], maxSameSiteRun = 2 } = {}) {
  const recentSites = new Set(recent.map((r) => r.site).filter(Boolean))
  const recentUps = new Set(recent.map((r) => r.authorName).filter(Boolean))
  const recentTags = new Set(recent.flatMap((r) => (Array.isArray(r.tags) ? r.tags : String(r.tags || '').split(',')).filter(Boolean)))
  let run = 0
  let lastSite = ''
  const out = []
  for (const row of rows) {
    const tags = Array.isArray(row.tags) ? row.tags : String(row.tags || '').split(',').filter(Boolean)
    const overlap = recentSites.has(row.site) || recentUps.has(row.authorName) || tags.some((t) => recentTags.has(t))
    const score = row.score * (overlap ? 0.6 : 1)
    const sameSite = row.site === lastSite
    run = sameSite ? run + 1 : 1
    lastSite = row.site
    if (run > maxSameSiteRun) continue
    out.push({ ...row, score, penalized: overlap })
  }
  return out
}

/** 独立链接行：只允许 b23.tv / bilibili.com；非 bilibili 源一律不给链接。 */
export function digestLinkFor(item = {}) {
  if (item.site !== 'bilibili') return ''
  const raw = String(item.sourceUrl || '').trim()
  let host = ''
  try { host = new URL(raw).host.toLowerCase() } catch { host = '' }
  if (host && DIGEST_LINK_HOSTS.includes(host)) return raw
  const bvid = String(item.externalId || '').trim()
  if (/^BV[0-9A-Za-z]{10}$/u.test(bvid)) return `https://www.bilibili.com/video/${bvid}`
  return ''
}

/** 日报正文：免责头（未同意时）+ 【逆天】标题（B站·UP·播放）+ copy + 独立 🔗 行。正文其余零 URL。 */
export function buildDailyReport({ item = {}, copy = '', consented = false } = {}) {
  const title = stripUrls(item.title || '')
  const up = stripUrls(item.authorName || '')
  const views = Number(item.playCount ?? 0) || 0
  const meta = [up ? `B站·${up}` : 'B站', views ? `${views} 播放` : ''].filter(Boolean).join('·')
  const body = stripUrls(String(copy || '').trim()) || templateLeziCopy(item)
  const link = digestLinkFor(item)
  const lines = []
  if (!consented) lines.push(DISCLAIMER)
  lines.push('', `【逆天】${title}（${meta}）`, body)
  if (link) lines.push('', `🔗 ${link}`)
  return { text: lines.join('\n').replace(/^\n+/u, ''), link, copy: body }
}

/** Asia/Shanghai 日期键（1 条/日/会话幂等用）。 */
export function digestDayKey(now = Date.now()) {
  const d = new Date(now + 8 * 3600 * 1000)
  return d.toISOString().slice(0, 10)
}

export function digestReportExists(db, session = '', day = '') {
  const row = db.prepare('SELECT 1 AS hit FROM digest_report WHERE session = ? AND day = ?').get(String(session), String(day))
  return Boolean(row?.hit)
}

/**
 * 日报主流程：候选（从未推过）→ 乐子人打分（每周期 ≤6 次）→ top6 + 惩罚 + softmax 采样
 * → 组日报 → 落库（digest_report 幂等 + 指纹 + push_log）。
 * 池空 → {skipped:true, reason:'no_fresh'}；当日已发 → {skipped:true, reason:'report_exists'}。
 */
export async function runDailyDigest({
  db,
  sessionKey = 'default',
  now = Date.now(),
  consented = false,
  fetchImpl = fetch,
  baseURL = 'http://127.0.0.1:8085/v1/chat/completions',
  persona = '',
  seed = now,
  recentLimit = 3,
  log = () => {},
} = {}) {
  const day = digestDayKey(now)
  if (digestReportExists(db, sessionKey, day)) return { skipped: true, reason: 'report_exists', day }
  const rows = db.prepare("SELECT * FROM digest_items WHERE push_status = 'new' ORDER BY fetched_at DESC, id DESC").all()
  const fresh = []
  for (const row of rows) {
    const dup = findPushedFingerprint(db, { url: row.source_url, title: row.title, upName: row.author_name })
    if (dup.matched) {
      db.prepare("UPDATE digest_items SET push_status = 'filtered', filter_result = ? WHERE id = ?").run(`dup:pushed_${dup.kind}`, row.id)
      continue
    }
    fresh.push({
      id: row.id, site: row.site, title: row.title, authorName: row.author_name || '',
      sourceUrl: row.source_url, externalId: row.external_id || '', playCount: row.play_count || 0,
      likeCount: row.like_count || 0, fetchedAt: row.fetched_at, excerpt: row.excerpt || '',
    })
  }
  if (!fresh.length) return { skipped: true, reason: 'no_fresh', day }
  // 每周期最多 6 次模型调用：只给「热度初步排序」靠前的 6 条打分
  const prelim = fresh
    .map((item) => ({ item, parts: digestScoreParts(item, { now, modelScore: 0.5 }) }))
    .sort((a, b) => b.parts.total - a.parts.total)
    .slice(0, LEZI_MAX_CALLS)
  const scored = []
  for (const { item } of prelim) {
    const lezi = await scoreItemLezi(item, { fetchImpl, baseURL, persona })
    const parts = digestScoreParts(item, { now, modelScore: lezi.score })
    scored.push({ ...item, copy: lezi.copy, oneLiner: lezi.oneLiner, tags: lezi.tags, modelScore: lezi.score, fallback: lezi.fallback, score: parts.total, parts })
  }
  const recent = db.prepare("SELECT site, title, meme_tags AS tags, author_name FROM digest_items WHERE push_status = 'pushed' ORDER BY pushed_at DESC, id DESC LIMIT ?")
    .all(recentLimit)
    .map((r) => ({ site: r.site, title: r.title, tags: r.tags || '', authorName: r.author_name || '' }))
  const top = applyDigestPenalties(scored.sort((a, b) => b.score - a.score).slice(0, DIGEST_TOP_N), { recent })
  if (!top.length) return { skipped: true, reason: 'no_fresh', day }
  const rng = mulberry32(seed)
  const picked = softmaxSample(top, { rng })
  if (!picked) return { skipped: true, reason: 'no_fresh', day }
  const report = buildDailyReport({ item: picked, copy: picked.copy, consented })
  db.prepare("UPDATE digest_items SET push_status = 'pushed', pushed_at = ?, score = ?, pick_rank = 1, copy = ?, meme_tags = ? WHERE id = ?")
    .run(now, picked.score, picked.copy, (picked.tags || []).join(','), picked.id)
  recordPushedFingerprints(db, { url: picked.sourceUrl, title: picked.title, upName: picked.authorName, site: picked.site, itemId: picked.id, now })
  db.prepare('INSERT INTO digest_report (session, day, item_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(session, day) DO NOTHING')
    .run(String(sessionKey), day, picked.id, now)
  db.prepare('INSERT INTO digest_push_log (ts, session, count) VALUES (?, ?, 1)').run(now, 'global')
  log('info', 'digest_daily', { sessionKey, day, itemId: picked.id, site: picked.site, score: picked.score, fallback: picked.fallback, candidates: fresh.length, link: Boolean(report.link) })
  return { skipped: false, reason: 'pushed', day, item: picked, text: report.text, link: report.link, copy: report.copy }
}


// ---------------------------------------------------------------------------
// t48：每小时定时入库 + 未发送库存上限
// ---------------------------------------------------------------------------

export const INGEST_DEFAULTS = Object.freeze({ enabled: true, intervalMs: 3600000, maxUnsent: 20, firstDelayMs: 60000 })

export function resolveIngestConfig(source = null) {
  const raw = source?.baishi?.ingest && typeof source.baishi.ingest === 'object' ? source.baishi.ingest : {}
  const num = (v, d, min, max) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return d
    return Math.min(max, Math.max(min, n))
  }
  return {
    enabled: raw.enabled !== false,
    intervalMs: Math.floor(num(raw.intervalMs, INGEST_DEFAULTS.intervalMs, 60000, 24 * 3600 * 1000)),
    maxUnsent: Math.floor(num(raw.maxUnsent, INGEST_DEFAULTS.maxUnsent, 1, 500)),
    firstDelayMs: Math.floor(num(raw.firstDelayMs, INGEST_DEFAULTS.firstDelayMs, 0, 3600000)),
  }
}

export function countUnsent(db) {
  try {
    return Number(db.prepare("SELECT COUNT(*) AS n FROM digest_items WHERE push_status = 'new'").get()?.n ?? 0)
  } catch { return 0 }
}

/** 给当前未打分条目补乐子人分数（每轮最多 limit 条，失败不抛）。 */
export async function scoreUnscored(db, { limit = 6, fetchImpl = fetch, now = Date.now(), baseURL, log = () => {} } = {}) {
  let rows = []
  try {
    rows = db.prepare('SELECT id, title, excerpt, source_url, site, author_name, play_count, like_count, fetched_at FROM digest_items WHERE push_status = \'new\' AND (score IS NULL) ORDER BY fetched_at DESC, id DESC LIMIT ?').all(limit)
  } catch { return 0 }
  let scored = 0
  for (const row of rows) {
    const lezi = await scoreItemLezi({ title: row.title, excerpt: row.excerpt, authorName: row.author_name, playCount: row.play_count, likeCount: row.like_count, site: row.site, sourceUrl: row.source_url }, { fetchImpl, baseURL })
    try {
      db.prepare('UPDATE digest_items SET score = ?, copy = ?, meme_tags = ? WHERE id = ?').run(lezi.score, lezi.copy, (lezi.tags || []).join(','), row.id)
      scored += 1
    } catch { /* 单条失败忽略 */ }
  }
  return scored
}

/**
 * 一轮入库：库存 >= maxUnsent → 跳过（不抓取/不打分/不写库）；否则 refreshSources + 打分。
 * 幂等由调用方 in-flight 标记保证。
 */
export async function runIngestTick({
  db, source = null, fetchImpl = fetch, now = Date.now(), log = () => {}, refresh = refreshSources, score = scoreUnscored,
} = {}) {
  const cfg = resolveIngestConfig(source)
  if (!cfg.enabled) { log('info', 'digest_ingest_skipped', { reason: 'disabled' }); return { skipped: true, reason: 'disabled' } }
  const unsent = countUnsent(db)
  if (unsent >= cfg.maxUnsent) {
    log('info', 'digest_ingest_skipped', { reason: 'backlog_full', unsent })
    return { skipped: true, reason: 'backlog_full', unsent }
  }
  try {
    const stats = await refresh(db, { fetchImpl, now, dbDir: digestDir() })
    const scored = await score(db, { fetchImpl, now, log })
    const after = countUnsent(db)
    log('info', 'digest_ingest_tick', {
      at: new Date(now).toISOString(),
      candidates: Number(stats?.fetched ?? 0),
      added: Number(stats?.inserted ?? 0),
      blocked: Number(stats?.blocked ?? 0),
      errors: Array.isArray(stats?.errors) ? stats.errors.slice(0, 3) : [],
      adapters: Array.isArray(stats?.adapters) ? stats.adapters.map((a) => ({ site: a.site, ok: a.ok })) : [],
      unsent: after,
      scored,
    })
    return { skipped: false, unsent: after, inserted: Number(stats?.inserted ?? 0), scored }
  } catch (error) {
    log('warn', 'digest_ingest_failed', { error: String(error?.message ?? error).slice(0, 120) })
    return { skipped: false, error: true }
  }
}

/** 定时器：上一轮未结束不叠加（in-flight）；unref 不阻塞退出。返回 { stop }。 */
export function startIngestTimer({ db, source = null, fetchImpl = fetch, log = () => {}, now = Date.now, tickImpl = runIngestTick } = {}) {
  const cfg = resolveIngestConfig(source)
  if (!cfg.enabled) { log('info', 'digest_ingest_skipped', { reason: 'disabled' }); return { stop: () => {} } }
  let inFlight = false
  let timer = null
  const fire = async () => {
    if (inFlight) { log('info', 'digest_ingest_skipped', { reason: 'in_flight' }); return }
    inFlight = true
    try { await tickImpl({ db, source, fetchImpl, now: now(), log }) } catch (error) { log('warn', 'digest_ingest_failed', { error: String(error?.message ?? error).slice(0, 120) }) } finally { inFlight = false }
  }
  const first = setTimeout(() => { void fire(); timer = setInterval(() => { void fire() }, cfg.intervalMs); timer.unref?.() }, cfg.firstDelayMs)
  first.unref?.()
  return { stop: () => { clearTimeout(first); if (timer) clearInterval(timer) } }
}


// ---------------------------------------------------------------------------
// t49：手动拉取（/digest，owner 显式触发；不再自动日报）
// ---------------------------------------------------------------------------

export const REPORT_DEFAULTS = Object.freeze({ auto: false })

export function resolveReportConfig(source = null) {
  const raw = source?.baishi?.report && typeof source.baishi.report === 'object' ? source.baishi.report : {}
  return { auto: raw.auto === true }
}

/**
 * 从库存（push_status='new'）挑 1 条：乐子人分优先 + 永不重复指纹 + 随机抖动。
 * 标记 pushed、写 digest_report（1 条/日/会话幂等由调用方 command 语义覆盖，这里只记 item）。
 */
export async function pullDigest({ db, sessionKey = 'default', now = Date.now(), consented = true, fetchImpl = fetch, score = scoreItemLezi, log = () => {}, rng = Math.random } = {}) {
  const unsent = Number(db.prepare("SELECT COUNT(*) AS n FROM digest_items WHERE push_status = 'new'").get()?.n ?? 0)
  if (!unsent) {
    log('info', 'digest_pull', { session: sessionKey, unsent: 0, picked: 0, id: null })
    return { skipped: true, reason: 'empty', unsent: 0 }
  }
  const rows = db.prepare("SELECT * FROM digest_items WHERE push_status = 'new' ORDER BY COALESCE(score, 0) DESC, fetched_at DESC, id DESC LIMIT 40").all()
  let picked = null
  for (const row of rows) {
    const dup = findPushedFingerprint(db, { url: row.source_url, title: row.title, upName: row.author_name })
    if (dup.matched) {
      db.prepare("UPDATE digest_items SET push_status = 'filtered', filter_result = ? WHERE id = ?").run(`dup:pushed_${dup.kind}`, row.id)
      continue
    }
    if (!picked || (Number(row.score) || 0) > (Number(picked.score) || 0) || rng() < 0.15) picked = row
    if (!picked) picked = row
    break
  }
  if (!picked) {
    log('info', 'digest_pull', { session: sessionKey, unsent, picked: 0, id: null })
    return { skipped: true, reason: 'all_dup', unsent }
  }
  let copy = picked.copy
  if (!copy) {
    const lezi = await score({ title: picked.title, excerpt: picked.excerpt, authorName: picked.author_name, playCount: picked.play_count, sourceUrl: picked.source_url, site: picked.site }, { fetchImpl })
    copy = lezi.copy
    try { db.prepare('UPDATE digest_items SET score = COALESCE(score, ?), copy = ? WHERE id = ?').run(lezi.score, copy, picked.id) } catch { /* 忽略 */ }
  }
  const item = { title: picked.title, authorName: picked.author_name, playCount: picked.play_count, sourceUrl: picked.source_url, externalId: picked.external_id, site: picked.site, copy }
  const report = buildDailyReport({ item, copy, consented })
  db.prepare("UPDATE digest_items SET push_status = 'pushed', pushed_at = ? WHERE id = ?").run(now, picked.id)
  recordPushedFingerprints(db, { url: picked.source_url, title: picked.title, upName: picked.author_name, site: picked.site, itemId: picked.id, now })
  try {
    db.prepare('INSERT INTO digest_report (session, day, item_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(session, day) DO NOTHING')
      .run(String(sessionKey), digestDayKey(now), picked.id, now)
  } catch { /* 表缺失时忽略 */ }
  log('info', 'digest_pull', { session: sessionKey, unsent, picked: 1, id: picked.id })
  return { skipped: false, unsent, item, text: report.text, link: report.link }
}
