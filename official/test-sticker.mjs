#!/usr/bin/env node
// test-sticker.mjs — t59 表情包/动图存档与复用：摸底断言/入库去重/上限 LRU/检索标签/指令三态/出站通道/合规清库。
// 全离线（mock fetch/send）；用法: node official\test-sticker.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-test-'))
process.env.QQBOT_STICKER_DIR = TMP

const {
  STICKER_MAX_BYTES,
  STICKER_MAX_COUNT,
  STICKER_MIN_SIM,
  backfillStickerEmbeddings,
  clearStickers,
  cosineSimilarity,
  enforceStickerQuota,
  handleStickerCommand,
  matchIncomingSticker,
  maybeDecorateSticker,
  openStickerDb,
  randomSticker,
  saveSticker,
  saveStickerFromAttachments,
  searchStickers,
  searchStickersVector,
  setStickerEmbedding,
  setStickerTag,
  stickerDecorateEnabled,
  stickerDir,
  stickerMinSim,
  configureStickerEmbedder,
  resetStickerEmbedder,
  resolveStickerVectorConfig,
  stickerEmbedBaseURL,
} = await import('./sticker.mjs')
const { readBusyTimeout, ensureColumns } = await import('./dbmig.mjs')
const { DatabaseSync } = await import('node:sqlite')

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}`)
    console.log(`     ${error?.stack?.split('\n').slice(0, 4).join('\n     ') || error}`)
  }
}

const GIF = Buffer.concat([Buffer.from('GIF89a-sticker-fixture-', 'latin1'), Buffer.alloc(64, 0x41)])
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(48, 0x42)])
const db = openStickerDb(path.join(TMP, 'db1'))

await test('S1 摸底源码断言：入站两形态 + 出站 file_type=1 通道（文件:行引用在注释）', () => {
  const HERE = fileURLToPath(new URL('.', import.meta.url))
  const emoji = readFileSync(path.join(HERE, 'emoji.mjs'), 'utf8')
  assert.ok(emoji.includes("contentType.startsWith('image/') || contentType === 'image') return 'image'"), 'emoji.mjs:402 官方/NapCat image 归一')
  assert.ok(emoji.includes('张图片/表情包'), 'emoji.mjs:441 提示句已含表情包口径')
  const video = readFileSync(path.join(HERE, 'video.mjs'), 'utf8')
  assert.ok(video.includes('export function isGifAttachment'), 'GIF 细分=isGifAttachment（t36）')
  const bridge = readFileSync(path.join(HERE, 'bridge.mjs'), 'utf8')
  assert.ok(bridge.includes('file_type: payload.fileType, // 1=图片'), '出站=sendDigestImage→/files file_type:1（bridge:6369/6372）')
  assert.ok(bridge.includes('export function shouldSkipAttachmentReply'), 't55 落点在位（skip 闸）')
  console.log('  摸底：官方 image 附件+NapCat type:image（emoji:402/441）、GIF=isGifAttachment、出站=file_type:1')
})

await test('S2 真实入库样例：本地缓存文件+元数据（来源/时间/sha256 去重）', () => {
  const r = saveSticker(GIF, { db, dir: path.join(TMP, 'db1'), channel: 'group', sender: 'USER_A', sourceUrl: 'https://multimedia.nt.qq.com.cn/file/meme.gif', now: 1000 })
  assert.equal(r.saved, true)
  assert.ok(fs.existsSync(r.filePath), '缓存文件存在')
  const row = db.prepare('SELECT * FROM sticker_items WHERE id = ?').get(r.id)
  assert.match(row.hash, /^[0-9a-f]{64}$/, 'sha256 哈希')
  assert.equal(row.channel, 'group')
  assert.equal(row.sender, 'USER_A')
  assert.equal(row.source_url, 'https://multimedia.nt.qq.com.cn/file/meme.gif')
  assert.equal(row.tag, '', 'GIF 标签先置空（待 t57 VL 答案联动打标）')
  assert.equal(row.created_at, 1000)
  assert.equal(row.bytes, GIF.length)
  // 去重：同字节再存 → duplicate 且不新增行
  const dup = saveSticker(GIF, { db, dir: path.join(TMP, 'db1'), now: 2000 })
  assert.deepEqual([dup.saved, dup.reason], [false, 'duplicate'])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sticker_items').get().n, 1)
  console.log(`  入库样例：id=${row.id} hash=${row.hash.slice(0, 12)}… bytes=${row.bytes} file=${path.basename(row.file_path)} channel=${row.channel} tag=（空，待打标）`)
})

await test('S3 上限：单文件≤10MB、库存≤500（可注入 LRU 淘汰最久未用+删文件）', () => {
  assert.equal(STICKER_MAX_BYTES, 10 * 1024 * 1024, '单文件上限 10MB')
  assert.equal(STICKER_MAX_COUNT, 500, '库存上限 500')
  const big = Buffer.alloc(STICKER_MAX_BYTES + 1, 0x43)
  const r = saveSticker(big, { db, dir: path.join(TMP, 'db1'), now: 3000 })
  assert.deepEqual([r.saved, r.reason], [false, 'too_large'])
  // 可注入小上限跑真实 LRU：5 条、上限 3、最久未用先删
  const lruDb = openStickerDb(path.join(TMP, 'db-lru'))
  const ids = []
  for (let i = 0; i < 5; i += 1) {
    const x = saveSticker(Buffer.from(`sticker-lru-${i}-payload`), { db: lruDb, dir: path.join(TMP, 'db-lru'), now: 100 + i })
    ids.push(x)
  }
  assert.equal(lruDb.prepare('SELECT COUNT(*) AS n FROM sticker_items').get().n, 5, '先 5 条')
  // 只 touch 最新一条（其余保持 last_used=0，最旧先死）
  lruDb.prepare('UPDATE sticker_items SET last_used_at = ? WHERE id = ?').run(999, ids[4].id)
  const eq = enforceStickerQuota(lruDb, { maxCount: 3 })
  assert.equal(eq.removed, 2, '超 2 条淘汰')
  assert.equal(lruDb.prepare('SELECT COUNT(*) AS n FROM sticker_items').get().n, 3, '剩 3 条')
  assert.ok(!fs.existsSync(ids[0].filePath), '最久未用的文件已删')
  assert.ok(fs.existsSync(ids[4].filePath), '最近用过的保留')
  lruDb.close()
  console.log(`  上限：10MB 拒 too_large；LRU 注入 maxCount=3 实删 2 条+文件（默认 500 常量在位）`)
})

await test('S4 附件批量入库（mock fetch）：官方与 NapCat 双形态、非 image 不收、超限跳过', async () => {
  const dir = path.join(TMP, 'db2')
  const store = openStickerDb(dir)
  const bytes = { 'a.png': PNG, 'b.gif': GIF }
  const fetchImpl = async (url) => {
    const pick = bytes[url.slice(-5)] ?? PNG
    return { ok: true, arrayBuffer: async () => Uint8Array.from(pick).buffer }
  }
  const out = await saveStickerFromAttachments({
    attachments: [
      { content_type: 'image/png', url: 'https://cdn.example/a.png' },
      { type: 'image', data: { url: 'https://cdn.example/b.gif' } }, // NapCat 形态
      { content_type: 'video/mp4', url: 'https://cdn.example/v.mp4' }, // 非 image 不收
      { content_type: 'audio/amr', url: 'https://cdn.example/v.amr' }, // 非 image 不收
    ],
    channel: 'private',
    sender: 'USER_B',
    fetchImpl,
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }], // 公网 IP → checkUrl 放行（SSRF 仍默认开）
    db: store,
    dir,
  })
  assert.equal(out.saved.length, 2, `官方+NapCat 各 1，实际 ${out.saved.length}`)
  assert.equal(store.prepare('SELECT COUNT(*) AS n FROM sticker_items').get().n, 2)
  store.close()
  console.log(`  附件入库：双形态各 1（bytes=${out.saved.map((s) => s.bytes).join('/')}），video/audio 不收`)
})

await test('S5 检索+标签：/表情包 关键词命中标签或文件名，touch 次数；GIF 标签=v57 VL 答案联动', () => {
  const dir = path.join(TMP, 'db3')
  const store = openStickerDb(dir)
  const a = saveSticker(Buffer.from('cat-dance-fixture-1'), { db: store, dir, filename: 'cat_dance.png', now: 10 })
  const b = saveSticker(Buffer.from('dog-bark-fixture-2'), { db: store, dir, filename: 'dog.png', now: 20 })
  // GIF 打标（bridge completion 调 setStickerTag 的同款路径）
  setStickerTag(a.id, '一只猫在踩奶', store)
  const hits1 = searchStickers('踩奶', { db: store, now: 30 })
  assert.equal(hits1.length, 1, '按标签命中')
  assert.equal(hits1[0].id, a.id)
  assert.equal(hits1[0].times_used, 1, 'touch 次数+1')
  const hits2 = searchStickers('DOG', { db: store, now: 40 }) // 大小写不敏感·文件名
  assert.equal(hits2.length, 1, '按文件名命中')
  assert.equal(searchStickers('不存在的词', { db: store })[0], undefined, '无命中')
  const rnd = randomSticker({ db: store, now: 50, rand: () => 0.99 })
  assert.ok(rnd && (rnd.id === a.id || rnd.id === b.id), '随机兜底返回库内一张')
  // t59：洗牌袋 + 最近排除 → 2 张库连续取应都轮到（不再死盯同一张）
  const picks = new Set([rnd.id])
  for (let i = 0; i < 3; i += 1) { const p = randomSticker({ db: store, now: 60 + i, rand: Math.random }); if (p) picks.add(p.id) }
  assert.equal(picks.size, 2, '两张都被轮到（反重复）')
  store.close()
  console.log(`  检索：标签「踩奶」→ id=${a.id}（times_used=1）、文件名 dog→id=${b.id}；随机兜底 ok；洗牌袋覆盖 2/2`)
})

await test('S6 指令三态：/表情包 <kw> 检索发送、/表情包 随机、/表情包清库 全删；非指令零打扰', async () => {
  const dir = path.join(TMP, 'db4')
  const store = openStickerDb(dir)
  saveSticker(GIF, { db: store, dir, now: 1 })
  const x = saveSticker(Buffer.from('kw-target-fixture'), { db: store, dir, now: 2 })
  setStickerTag(x.id, '滑稽笑脸', store)
  const sentImages = []
  const sentTexts = []
  const opts = {
    channel: 'group', targetId: 'G1', msgId: 'M1', msgSeq: 1,
    db: store, dir,
    embedImpl: async () => null, // 确定性：强制走 LIKE 降级（S6 不依赖 8090 实况）
    sendImage: async (p) => { sentImages.push(p) },
    sendText: async (t) => { sentTexts.push(t) },
    now: 100, rand: () => 0,
  }
  const r1 = await handleStickerCommand({ ...opts, text: '/表情包 滑稽' })
  assert.deepEqual([r1.handled, r1.reason], [true, 'sent'], JSON.stringify(r1))
  assert.equal(sentImages[0].filePath, x.filePath, '检索命中发送（出站通道注入）')
  const r2 = await handleStickerCommand({ ...opts, text: '/表情包' })
  assert.equal(r2.reason, 'sent', '随机一张')
  assert.equal(sentImages.length, 2)
  const r3 = await handleStickerCommand({ ...opts, text: '/表情包 无此词' })
  assert.equal(r3.reason, 'empty')
  assert.ok(sentTexts[0].includes('没搜到'), sentTexts[0])
  const r4 = await handleStickerCommand({ ...opts, text: '/表情包清库' })
  assert.equal(r4.reason, 'cleared')
  assert.equal(store.prepare('SELECT COUNT(*) AS n FROM sticker_items').get().n, 0, '行全删')
  assert.equal(fs.readdirSync(path.join(dir, 'files')).length, 0, '文件全删')
  assert.ok(sentTexts[1].includes('已清空'), '清库回执')
  const r5 = await handleStickerCommand({ ...opts, text: '随便聊聊' })
  assert.equal(r5.handled, false, '非指令零打扰')
  store.close()
  console.log(`  指令：检索命中发送 id=${x.id}、随机 ok、清库 cleared=2 行+文件删、非指令 handled:false`)
})

await test('S7 自动点缀开关默认关；开启时经注入通道补发一张', async () => {
  assert.equal(stickerDecorateEnabled({}), false, 'QQBOT_STICKER_DECORATE 默认关')
  assert.equal(stickerDecorateEnabled({ QQBOT_STICKER_DECORATE: '0' }), false)
  assert.equal(stickerDecorateEnabled({ QQBOT_STICKER_DECORATE: '1' }), true)
  const dir = path.join(TMP, 'db5')
  const store = openStickerDb(dir)
  saveSticker(Buffer.from('decorate-fixture'), { db: store, dir, now: 1 })
  const sent = []
  const off = await maybeDecorateSticker({ replyText: '哈哈哈', enabled: false, sendImage: async (p) => sent.push(p), db: store, dir })
  assert.deepEqual([off.sent, off.reason], [false, 'disabled'])
  assert.equal(sent.length, 0, '关=零发送')
  const on = await maybeDecorateSticker({ replyText: '哈哈哈', enabled: true, sendImage: async (p) => sent.push(p), db: store, dir, now: 2 })
  assert.equal(on.sent, true)
  assert.equal(sent.length, 1, '开=经注入通道发送一张')
  store.close()
  console.log('  点缀：默认关零发送；开启→注入通道发送 1 张')
})

await test('S8 出站通道与 bridge 接线源码断言：save 钩子×2、指令拦截×2、GIF 打标×2、file_type=1', () => {
  const HERE = fileURLToPath(new URL('.', import.meta.url))
  const bridge = readFileSync(path.join(HERE, 'bridge.mjs'), 'utf8')
  const c = (needle) => bridge.split(needle).length - 1
  assert.equal(c('const savedSticker = await saveStickerFromAttachments('), 2, '私聊/群保存钩子 ×2')
  assert.equal(c('const stickerCmd = await handleStickerCommand({'), 2, '双路指令拦截 ×2')
  assert.equal(c('if (stickerCmd.handled) return'), 2, '指令接管即 return ×2')
  assert.equal(c('setStickerTag(s.id, done.result.answer)'), 2, 'GIF VL 答案打标联动 ×2（复用 t57 结果）')
  assert.ok(bridge.includes('file_type: payload.fileType, // 1=图片'), '发送走既有 sendDigestImage file_type=1 通道')
  assert.ok(bridge.includes("from './sticker.mjs'") && bridge.includes('matchIncomingSticker') && bridge.includes('stickerMinSim'), 't61 import 就位（含向量匹配）')
  const sticker = readFileSync(path.join(HERE, 'sticker.mjs'), 'utf8')
  assert.ok(!sticker.includes('postQQJson') && !sticker.includes('sendC2C(') && !sticker.includes('sendGroupMessage('), '合规：模块零 QQ API 调用（发送全靠 bridge 注入，零外传）')
  assert.ok(sticker.includes('不外传'), '合规口径注释在位')
  console.log('  接线：save×2、指令×2、打标×2、file_type=1；sticker.mjs 零 QQ API 调用')
})

db.close()

// ---------- V. t61 向量库：入库/回填/选择性回复双侧/阈值可配/降级/指令语义检索 ----------

const tick = () => new Promise((r) => setTimeout(r, 20))
const MOCK_VEC = (v) => (async () => [v])
const BROKEN_VEC = (async () => { throw new Error('embed_endpoint_down(mock)') })

await test('V1 余弦与阈值：相同=1 正交=0；QQBOT_STICKER_MIN_SIM 默认 0.75 可配', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1, '相同向量=1')
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0, '正交=0')
  assert.equal(cosineSimilarity([], [1]), 0, '长度不一致=0 不抛')
  assert.equal(STICKER_MIN_SIM, 0.75, '默认阈值 0.75')
  assert.equal(stickerMinSim({}), 0.75)
  assert.equal(stickerMinSim({ QQBOT_STICKER_MIN_SIM: '0.9' }), 0.9, 'env 可配')
  assert.equal(stickerMinSim({ QQBOT_STICKER_MIN_SIM: '2' }), 0.75, '越界回默认')
  console.log('  余弦 1/0、阈值默认 0.75、env 0.9 生效/越界回默认')
})

await test('V2 向量入库+存量回填样例（维度实证）', async () => {
  const dir = path.join(TMP, 'db-vec')
  const store = openStickerDb(dir)
  // 入库即向量化（fire-and-forget → tick 等落地）
  saveSticker(Buffer.from('vec-save-fixture'), { db: store, dir, tag: '一只猫在踩奶', embedImpl: MOCK_VEC([0.1, 0.2, 0.3]), now: 1 })
  await tick()
  const row1 = store.prepare('SELECT id, embedding FROM sticker_items ORDER BY id DESC LIMIT 1').get()
  assert.ok(row1 && row1.embedding, '入库行已有 embedding')
  assert.equal(JSON.parse(row1.embedding).length, 3, '维度=3（mock）')
  // 打标 → 后台补向量（同款 fire-and-forget）
  const rowNew = saveSticker(Buffer.from('vec-tag-fixture'), { db: store, dir, embedImpl: async () => null, now: 2 })
  await tick()
  const before = store.prepare('SELECT embedding FROM sticker_items WHERE id = ?').get(rowNew.id)
  assert.equal(before.embedding, null, 'embed 失败 → NULL（待回填）')
  setStickerTag(rowNew.id, '滑稽笑脸', store, MOCK_VEC([1, 0]))
  await tick()
  const tagged = store.prepare('SELECT embedding FROM sticker_items WHERE id = ?').get(rowNew.id)
  assert.equal(JSON.parse(tagged.embedding).length, 2, '打标后向量化落地')
  // 存量惰性回填：造一行 NULL → backfill
  store.prepare("INSERT INTO sticker_items (hash, file_path, bytes, channel, sender, source_url, tag, filename, created_at, last_used_at, times_used) VALUES ('h-old','f-old',10,'group','u','https://x/old.png','老图','old.png',5,0,0)").run()
  const stats = await backfillStickerEmbeddings({ db: store, embedImpl: MOCK_VEC([0, 1, 0]), limit: 10 })
  assert.ok(stats.backfilled >= 1 && stats.dim === 3, JSON.stringify(stats))
  const left = store.prepare('SELECT COUNT(*) AS n FROM sticker_items WHERE embedding IS NULL').get().n
  assert.equal(left, 0, '存量全回填')
  console.log(`  样例：入库 dim=3、打标补 dim=2、回填 backfilled=${stats.backfilled} dim=${stats.dim}、NULL 剩 ${left}`)
  store.close()
})

await test('V3 选择性回复双侧：高相似≥0.75 回匹配 / 低相似不回 / embed 失败不回（不崩）', async () => {
  const dir = path.join(TMP, 'db-match')
  const store = openStickerDb(dir)
  saveSticker(Buffer.from('match-a-cat'), { db: store, dir, embedImpl: async () => null, now: 1 })
  saveSticker(Buffer.from('match-b-dog'), { db: store, dir, embedImpl: async () => null, now: 2 })
  const [a, b] = store.prepare('SELECT id FROM sticker_items ORDER BY id').all()
  setStickerEmbedding(a.id, [1, 0], store)
  setStickerEmbedding(b.id, [0, 1], store)
  // 高相似 → 回 A
  const hi = await matchIncomingSticker('猫踩奶', { db: store, embedImpl: MOCK_VEC([0.99, 0.01]), minSim: 0.75 })
  assert.ok(hi.hit && hi.hit.id === a.id, `高相似应命中 A：${JSON.stringify(hi)}`)
  assert.ok(hi.score >= 0.75, `score=${hi.score} ≥0.75`)
  // 低相似 → 不回（t55 零回复维持）
  const lo = await matchIncomingSticker('无关内容', { db: store, embedImpl: MOCK_VEC([0.5, 0.5]), minSim: 0.75 })
  assert.equal(lo.hit, null, '低相似不回')
  assert.equal(lo.reason, 'below_threshold')
  // embed 失败 → 不回不崩
  const fail = await matchIncomingSticker('x', { db: store, embedImpl: BROKEN_VEC, minSim: 0.75 })
  assert.deepEqual([fail.hit, fail.degraded], [null, true], 'embed 失败→零回复+degraded')
  console.log(`  双侧：高 sim=${hi.score} 命中 id=${a.id} 回；低 sim=${lo.score} 不回；失败 degraded 不崩`)
  store.close()
})

await test('V4 embed 失败降级：/表情包 语义检索断供 → 三字段关键词 LIKE 不崩不断供', async () => {
  const dir = path.join(TMP, 'db-degrade')
  const store = openStickerDb(dir)
  saveSticker(Buffer.from('degrade-fixture-1'), { db: store, dir, embedImpl: async () => null, now: 1 })
  setStickerTag(store.prepare('SELECT id FROM sticker_items').get().id, '滑稽笑脸', store, null)
  const broken = await searchStickersVector('滑稽', { db: store, embedImpl: BROKEN_VEC })
  assert.equal(broken.degraded, true, 'embed 失败标记降级')
  assert.ok(broken.hits.length >= 1 && String(broken.hits[0].tag).includes('滑稽笑脸'), 'LIKE 降级仍供到图（断供=0 才算断）')
  // 指令路径端到端（注入坏 embed → 走降级仍 sent）
  const sent = []
  const cmd = await handleStickerCommand({
    text: '/表情包 滑稽', channel: 'group', targetId: 'G', msgId: 'M',
    db: store, dir, embedImpl: BROKEN_VEC,
    sendImage: async (p) => { sent.push(p) }, sendText: async () => {},
  })
  assert.deepEqual([cmd.reason, sent.length], ['sent', 1], JSON.stringify(cmd))
  console.log('  t60：语义停用后，坏 embed 不影响 tag 检索；指令 path sent=1')
  store.close()
})

await test('V5 指令语义检索：向量 top-1（不设阈值）+ 选择性回复接线源码 + GIF rev1 零 sendImage', async () => {
  const dir = path.join(TMP, 'db-vecsearch')
  const store = openStickerDb(dir)
  saveSticker(Buffer.from('vs-a'), { db: store, dir, embedImpl: async () => null, now: 1 })
  saveSticker(Buffer.from('vs-b'), { db: store, dir, embedImpl: async () => null, now: 2 })
  const [a, b] = store.prepare('SELECT id FROM sticker_items ORDER BY id').all()
  setStickerEmbedding(a.id, [1, 0], store)
  setStickerEmbedding(b.id, [0.2, 0.8], store)
  const vs = await searchStickersVector('语义查询', { db: store, embedImpl: MOCK_VEC([0.9, 0.1]) })
  assert.equal(vs.degraded, false)
  assert.equal(vs.hits[0].id, a.id, 'top-1=最像的（指令不设阈值）')
  assert.ok(vs.hits[0].score >= vs.hits[1].score, '按分数降序')
  // 接线源码：闸内双侧 + GIF rev1 只打标不发图
  const HERE = fileURLToPath(new URL('.', import.meta.url))
  const bridge = readFileSync(path.join(HERE, 'bridge.mjs'), 'utf8')
  assert.ok(bridge.includes('matchIncomingSticker(incomingStickerText, { minSim: stickerMinSim() })'), 't55 闸内向量匹配（阈值可配）')
  assert.ok(bridge.includes("log('info', 'sticker_selective_reply'"), '≥阈值 发图分支在位（走 sendDigestImage）')
  assert.ok(bridge.includes('simScore: selective.score'), 'skip 日志带相似度（低相似零回复留痕）')
  const gifIdx = bridge.indexOf('setGifHint(gifHintKey, buildGifResultHint')
  const gifSnippet = bridge.slice(gifIdx, gifIdx + 500)
  assert.ok(gifSnippet.includes('setStickerTag(s.id, done.result.answer)'), 'GIF 答案只打标（t57）')
  assert.ok(!gifSnippet.includes('sendDigestImage') && !gifSnippet.includes('sendImage'), 'rev1：GIF completion 零 sendImage（t57 不回归）')
  console.log('  指令 top-1 不设阈值；闸内 matchIncomingSticker+score 留痕；GIF 只打标零 sendImage（rev1）')
  store.close()
})

await test('S9 t69：sticker 库 PRAGMA busy_timeout=3000 + 旧表缺列（含 embedding）迁移用例', () => {
  // ① 新库 busy_timeout 实证
  const freshDir = path.join(TMP, 's9-fresh')
  const fresh = openStickerDb(freshDir)
  assert.equal(readBusyTimeout(fresh), 3000, 'sticker 库 busy_timeout=3000')
  fresh.close()
  // ② 手工旧表（只有 id/hash/file_path/bytes——t59 之前的形态且缺 embedding）
  const oldDir = path.join(TMP, 's9-old')
  fs.mkdirSync(path.join(oldDir, 'files'), { recursive: true })
  const raw = new DatabaseSync(path.join(oldDir, 'stickers.db'))
  raw.exec('CREATE TABLE sticker_items (id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL UNIQUE, file_path TEXT NOT NULL, bytes INTEGER NOT NULL)')
  raw.exec("INSERT INTO sticker_items (hash, file_path, bytes) VALUES ('h1', 'f1', 10)")
  raw.close()
  // ③ openStickerDb → ensureColumns 补列（含 embedding）
  const migrated = openStickerDb(oldDir)
  const cols = migrated.prepare('PRAGMA table_info(sticker_items)').all().map((r) => r.name)
  for (const col of ['channel', 'tag', 'last_used_at', 'times_used', 'embedding']) {
    assert.ok(cols.includes(col), `迁移补齐：${col}`)
  }
  // ④ 迁移后完整 INSERT（saveSticker 同款列）+ SELECT embedding 可用
  const r = saveSticker(Buffer.from('s9-migrated-fixture'), { db: migrated, dir: oldDir, tag: '迁移后标签', now: 1, embedImpl: async () => null })
  assert.equal(r.saved, true)
  const row = migrated.prepare('SELECT channel, tag, embedding FROM sticker_items WHERE id = ?').get(r.id)
  assert.equal(row.channel, 'unknown', '新列默认值可用（channel 缺省 unknown）')
  assert.equal(row.tag, '迁移后标签', 'tag 列迁移后写读一致')
  assert.ok('embedding' in row, 'embedding 列可 SELECT（值可为 NULL）')
  migrated.close()
  // ⑤ 幂等：再次 open 零重复 ALTER
  const again = openStickerDb(oldDir)
  assert.ok(again.prepare('PRAGMA table_info(sticker_items)').all().some((x) => x.name === 'embedding'), '再次开库列仍在')
  assert.deepEqual(ensureColumns(again, 'sticker_items', { hash: 'TEXT', tag: 'TEXT' }), [], '已存在列零 ALTER')
  again.close()
  console.log('  PRAGMA busy_timeout=3000；旧表缺列（含 embedding）→补齐→saveSticker/SELECT 可用；幂等零重复 ALTER')
})

// ---------------------------------------------------------------------------
// t15：表情包向量通道跟随配置（8095/Qwen3-Embedding），不再默认 8090/bge
// ---------------------------------------------------------------------------

await test('V6 t15：默认向量通道 = config.official.json 的 infinity.vector（不再是 8090/bge）', () => {
  const cfgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'config.official.json')
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/u, ''))
  const expected = String(cfg?.infinity?.vector?.baseURL ?? '').trim()
  assert.ok(expected.length > 0, '配置里应有 infinity.vector.baseURL')

  resetStickerEmbedder()
  const resolved = resolveStickerVectorConfig()
  assert.equal(resolved.baseURL, expected, `默认通道应等于配置 baseURL（${expected}）`)
  assert.equal(stickerEmbedBaseURL(), expected)
  assert.ok(/127\.0\.0\.1:8095|:8095/u.test(resolved.baseURL), `默认通道应指向 8095，实际 ${resolved.baseURL}`)
  assert.ok(!resolved.baseURL.includes(':8090'), '默认通道不得再指向已死掉的 8090')

  // 注入优先（bridge 运行期注入）与清除回退
  assert.equal(configureStickerEmbedder({ baseURL: 'http://127.0.0.1:9999', model: 'probe' }), true)
  assert.equal(resolveStickerVectorConfig().baseURL, 'http://127.0.0.1:9999')
  assert.equal(configureStickerEmbedder(null), false)
  resetStickerEmbedder()
  assert.equal(resolveStickerVectorConfig().baseURL, expected)

  // 源码断言：默认 embedder 走 resolveStickerVectorConfig，不再硬编 INFINITY_DEFAULTS.vector
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'sticker.mjs'), 'utf8')
  assert.ok(src.includes('createVectorScorer({ config: resolveStickerVectorConfig() })'), '默认 embedder 应经 resolveStickerVectorConfig')
  assert.ok(!src.includes('createVectorScorer({ config: INFINITY_DEFAULTS.vector })'), '不得再硬编 INFINITY_DEFAULTS.vector')
  console.log(`  默认通道=${resolved.baseURL}（model=${resolved.model}）；8090 已不再出现于默认路径`)
})

await test('V7 t15：bridge 接线断言（启动注入通道 + 惰性回填）', () => {
  const bridgeSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'bridge.mjs'), 'utf8')
  assert.ok(bridgeSrc.includes('configureStickerEmbedder(vectorCfg)'), 'bridge 启动应注入配置向量通道')
  assert.ok(bridgeSrc.includes("log('info', 'sticker_embed_channel'"), '应记录实际使用的向量通道')
  assert.ok(bridgeSrc.includes('backfillStickerEmbeddings({ limit: 20 })'), '应存在惰性回填（NULL 行补齐）')
  assert.ok(bridgeSrc.includes("'sticker_embed_backfill'") && bridgeSrc.includes("'sticker_embed_backfill_failed'"), '回填结果/失败都要有日志')
  console.log('  bridge：sticker_embed_channel + backfill(limit=20) 接线在列')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) {
  console.log('结果：FAIL')
  process.exitCode = 1
} else {
  console.log('结果：PASS')
}
