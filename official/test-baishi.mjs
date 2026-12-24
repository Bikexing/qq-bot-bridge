#!/usr/bin/env node
// test-baishi.mjs — t41 赛博搬屎测试：过滤硬门/入库分级/免责强制/触发限额/媒体出站降级/三源解析/真实抓取样例。
// 离线为主（mock fetch/download）；T11 为真实公开源抓取样例（tieba 主源，探针实测 200）。
// 词表纪律：命中用例全用中性占位 token（注入 lists），真实词表不在本文件出现。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readFileSync } from 'node:fs'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'baishi-test-'))
process.env.QQBOT_BAISHI_DIR = TMP

const {
  DISCLAIMER, DISCLAIMER_HEAD, MEME_SOURCE_NOTE,
  DEFAULT_FILTER_LISTS, filterItem, getFilterLog,
  openDigestDb, ingestItem, buildDigestPush, guardDisclaimer,
  isExplicitTrigger, digestEnabled, dailyPushedCount, DIGEST_MAX_PER_PUSH,
  parseTieba, parseDouyin, parseHupu, refreshSources, tryDigestPush,
  uploadDigestImagePayload, enforceMediaQuota, MEDIA_MAX_BYTES,
  // t64 同意门 + 模型功能块
  isConsented, grantConsent, revokeConsent, getConsent, consentFilePath,
  parseDigestCommand, consumeDigestMarker, DIGEST_MARKER,
  CONSENT_DISCLAIMER_GROUP, CONSENT_DISCLAIMER_USER, CONSENT_GRANTED, CONSENT_REVOKED,
  CONSENT_NEED_ADMIN, CONSENT_REMINDER_USER, CONSENT_REMINDER_GROUP,
  DIGEST_NUDGE_INSTRUCTION, digestNudgeEnabled,
  // t20 B1-S1：v2 迁移 + 永不重复指纹
  DIGEST_SCHEMA_VERSION, findPushedFingerprint, recordPushedFingerprints,
  digestUrlFingerprint, digestTitleJaccard, digestUpFingerprint,
} = await import('./baishi.mjs')
const { pullDigest, resolveReportConfig, INGEST_DEFAULTS, countUnsent, resolveIngestConfig, runIngestTick, scoreUnscored, startIngestTimer } = await import('./baishi.mjs')
const { readBusyTimeout, ensureColumns } = await import('./dbmig.mjs')
// t21 B1-S2：B站适配器（离线 mock fetch）
const {
  WBI_MIXIN_KEY_ENC_TAB, getMixinKey, signWbi, createBiliClient,
  loadBiliCredential, biliCredentialPath, fetchBilibili, enrichBilibiliItem,
  normalizeBiliTitle, canonicalBiliVideoUrl,
  BILI_DEFAULT_CHANNELS, buildBiliChannelPlan, buildRankingChannel, resolveBiliChannels,
  BILI_MAX_REQUESTS_PER_RUN,
} = await import('./bili.mjs')// t22 B1-S3：乐子人打分 / 选品 / 日报
const {
  parseLeziReply, scoreItemLezi, softmaxSample, mulberry32, digestLinkFor,
  applyDigestPenalties, runDailyDigest, LEZI_COPY_MAX,
  // t24 F1：persona 路径必须基于模块目录，不依赖 cwd
  loadLeziPersona, leziPersonaPath, _resetLeziPersonaCache,
} = await import('./baishi.mjs')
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
const NEUTRAL = Object.freeze({
  politics: ['XBLOCKPOLITICS_A', 'XBLOCKPOLITICS_B'],
  adult_violence: ['XBLOCKVIOLENCE_A', 'XBLOCKVIOLENCE_B'],
  blacklist: ['XBLOCKTOPIC_A'],
})
const offlineFetch = () => Promise.reject(new Error('offline_test'))
const seed = (db, n, { now = Date.now(), prefix = 'S' } = {}) => {
  for (let i = 0; i < n; i += 1) {
    db.prepare(`INSERT OR IGNORE INTO digest_items (title, excerpt, source_url, site, kind, fetched_at, push_status) VALUES (?, ?, ?, ?, '逆天', ?, 'new')`)
      .run(`${prefix}标题${i}`, `短摘${i}`, `https://example.invalid/${prefix}${i}`, 'tieba', now + i)
  }
}

await test('T1 过滤硬门三类×各≥2命中（中性占位注入）：命中即丢弃+日志不存原文', async () => {
  const db = openDigestDb(path.join(TMP, 't1'))
  // politics ×2
  assert.deepEqual(filterItem({ title: 'a XBLOCKPOLITICS_A b', excerpt: '', lists: NEUTRAL }), { ok: false, reason: 'blocked:politics', hitIndex: 0 })
  assert.equal(filterItem({ title: '正常标题', excerpt: '含 XBLOCKPOLITICS_B 的短摘', lists: NEUTRAL }).reason, 'blocked:politics')
  // adult_violence ×2
  assert.equal(filterItem({ title: 'XBLOCKVIOLENCE_A', excerpt: '', lists: NEUTRAL }).reason, 'blocked:adult_violence')
  assert.equal(filterItem({ title: '正常', excerpt: '短摘里有 XBLOCKVIOLENCE_B', lists: NEUTRAL }).reason, 'blocked:adult_violence')
  // copyright ×2：摘抄>200 / 全文转载标记
  assert.equal(filterItem({ title: 't', excerpt: 'x'.repeat(201), lists: NEUTRAL }).reason, 'blocked:copyright')
  assert.equal(filterItem({ title: 't', excerpt: '短', fullText: true, lists: NEUTRAL }).reason, 'blocked:copyright')
  // ingest 命中即弃：DB 零行 + filter_log 记 reason/site（不含命中词）
  const r1 = await ingestItem(db, { title: 'XBLOCKPOLITICS_A', excerpt: 'e', sourceUrl: 'https://x.invalid/1', site: 'tieba' }, { lists: NEUTRAL, fetchImpl: offlineFetch })
  assert.equal(r1.inserted, false)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM digest_items').get().n, 0)
  const logRow = db.prepare("SELECT reason, site FROM digest_filter_log WHERE reason='blocked:politics'").get()
  assert.ok(logRow && logRow.site === 'tieba', JSON.stringify(logRow))
  assert.ok(!JSON.stringify(getFilterLog()).includes('XBLOCKPOLITICS_A'), '日志不回显命中词')
  db.close()
  console.log('  用例：politics×2 / adult_violence×2 / copyright×2 全命中，DB 0 行，log 只含 reason+site')
})

await test('T2 入库分级·文案类：标题+≤200字短摘+来源URL，去重', async () => {
  const db = openDigestDb(path.join(TMP, 't2'))
  const r = await ingestItem(db, { title: '某网友电梯里表演后空翻', excerpt: '短摘：视频里他翻过去了，围观群众鼓掌。'.repeat(2), sourceUrl: 'https://example.invalid/post/1', site: 'hupu', kind: '搞笑' }, { lists: NEUTRAL, fetchImpl: offlineFetch })
  assert.equal(r.inserted, true)
  const row = db.prepare('SELECT * FROM digest_items WHERE id = 1').get()
  assert.ok(row.title && row.excerpt.length <= 200 && row.source_url && row.kind === '搞笑' && row.push_status === 'new')
  const dup = await ingestItem(db, { title: '重复', excerpt: 'e', sourceUrl: 'https://example.invalid/post/1', site: 'hupu' }, { lists: NEUTRAL, fetchImpl: offlineFetch })
  assert.equal(dup.reason, 'duplicate')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM digest_items').get().n, 1)
  console.log(`  文案样例：【${row.kind}】${row.title}｜${row.excerpt.slice(0, 40)}…｜${row.source_url}`)
  db.close()
})

await test('T3 入库分级·迷因媒体：本地缓存≤50MB+源URL+来源标注；超限降级只发链接；无源不抓', async () => {
  const db = openDigestDb(path.join(TMP, 't3'))
  const fake = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array(100).fill(0x41)])
  const ok = await ingestItem(db, {
    title: '沙雕表情包大赏', excerpt: '一楼晒图', sourceUrl: 'https://example.invalid/pic/9', site: 'tieba',
    mediaUrl: 'https://tb1.bdstatic.com/meme.jpg', mediaKind: '图片', sourceNote: '贴吧话题榜',
  }, { lists: NEUTRAL, dbDir: path.join(TMP, 't3'), downloadImpl: async () => fake })
  assert.equal(ok.inserted, true)
  assert.ok(ok.mediaPath && fs.existsSync(ok.mediaPath), '缓存文件存在')
  const row = db.prepare('SELECT * FROM digest_items WHERE id = 1').get()
  assert.equal(row.media_url, 'https://tb1.bdstatic.com/meme.jpg')
  assert.equal(row.source_note, '贴吧话题榜')
  // 超 50MB → 降级只存链接（media_path 空）+ 日志
  const big = await ingestItem(db, {
    title: '超大图', excerpt: 's', sourceUrl: 'https://example.invalid/pic/big', site: 'tieba',
    mediaUrl: 'https://tb1.bdstatic.com/big.jpg',
  }, { lists: NEUTRAL, dbDir: path.join(TMP, 't3'), downloadImpl: async () => Buffer.alloc(MEDIA_MAX_BYTES + 1, 0x42) })
  const rowBig = db.prepare("SELECT * FROM digest_items WHERE source_url LIKE '%big'").get()
  assert.equal(rowBig.media_path, null, '超限不缓存')
  assert.equal(big.mediaPath, null)
  // 无源媒体不抓：无 mediaUrl → 不产生文件
  const textOnly = await ingestItem(db, { title: '纯文案', excerpt: 's', sourceUrl: 'https://example.invalid/t/1', site: 'douyin' }, { lists: NEUTRAL, dbDir: path.join(TMP, 't3'), downloadImpl: async () => { throw new Error('不应下载') } })
  assert.equal(textOnly.mediaPath, null)
  const mediaFiles = fs.readdirSync(path.join(TMP, 't3', 'media'))
  assert.equal(mediaFiles.length, 1, `只有1个缓存文件，实际 ${mediaFiles.length}`)
  console.log(`  媒体样例：${path.basename(ok.mediaPath)}（${fake.length}B 缓存）+ media_url 源链 + 来源标注「${row.source_note}」`)
  db.close()
})

await test('T4 媒体类周边文本同过词表：标题命中占位词 → 不下载不入库', async () => {
  const db = openDigestDb(path.join(TMP, 't4'))
  let downloads = 0
  const r = await ingestItem(db, {
    title: '带 XBLOCKPOLITICS_A 的图', excerpt: 's', sourceUrl: 'https://example.invalid/m/1', site: 'tieba',
    mediaUrl: 'https://tb1.bdstatic.com/x.jpg',
  }, { lists: NEUTRAL, dbDir: path.join(TMP, 't4'), downloadImpl: async () => { downloads += 1; return Buffer.from('x') } })
  assert.equal(r.inserted, false)
  assert.equal(r.reason, 'blocked:politics')
  assert.equal(downloads, 0, '过滤先行，零下载')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM digest_items').get().n, 0)
  console.log('  周边文本（标题+短摘）命中 → 丢弃且不下载')
  db.close()
})

await test('T5 免责强制：推送头必带免责声明，guard 无头即拒（不发送）', async () => {
  const db = openDigestDb(path.join(TMP, 't5'))
  seed(db, 1, { prefix: 'D' })
  const built = buildDigestPush(db, { now: Date.now(), lists: NEUTRAL })
  assert.ok(built.text.startsWith(DISCLAIMER_HEAD), '推送文本必须以免责头开头')
  assert.ok(built.text.includes(DISCLAIMER.slice(0, 20)), '完整免责声明在头部')
  assert.equal(guardDisclaimer('没有免责头的内容'), null, '无免责头 → 拒')
  assert.ok(guardDisclaimer(built.text) === built.text, '有头放行')
  db.close()
  console.log(`  免责样例（首行）：${DISCLAIMER.slice(0, 40)}…`)
})

await test('T6 触发与限额①：非显式零推送；显式（/digest、搬屎）才推；总闸默认开、=0 全关；启用后零免责头', async () => {
  const db = openDigestDb(path.join(TMP, 't6'))
  const sdir = path.join(TMP, 't6-state')
  seed(db, 2, { prefix: 'G' })
  const sent = []
  const send = async (t) => { sent.push(t) }
  // 非显式 → 不接管、零发送
  const off = await tryDigestPush({ text: '今天天气怎么样', sessionKey: 's6a', send, db, fetchImpl: offlineFetch, env: {}, now: Date.now(), stateDir: sdir, key: 'u6', scope: 'user' })
  assert.equal(off.handled, false)
  assert.equal(sent.length, 0, '非显式触发零推送')
  assert.equal(isExplicitTrigger('/digest'), true)
  assert.equal(isExplicitTrigger('给老整点搬屎'), true)
  assert.equal(isExplicitTrigger('随便聊聊'), false)
  // t64 同意门：首次 /digest on → 确认启用（持久化）
  const granted = await tryDigestPush({ text: '/digest on', sessionKey: 's6b', send, db, env: {}, now: Date.now(), stateDir: sdir, key: 'u6', scope: 'user' })
  assert.equal(granted.reason, 'consent_granted')
  assert.equal(sent[0], CONSENT_GRANTED)
  assert.equal(isConsented('user', 'u6', sdir), true, '确认后持久化启用')
  // 显式 + 已启用 → 推送内容（t64：启用后零免责头，显式取代 t41「每条必带免责」）
  const on = await tryDigestPush({ text: '来点搬屎', sessionKey: 's6b', send, db, fetchImpl: offlineFetch, env: {}, now: Date.now(), stateDir: sdir, key: 'u6', scope: 'user' })
  assert.equal(on.handled, true)
  assert.equal(on.reason, 'pushed')
  assert.equal(sent.length, 2)
  assert.ok(!sent[1].startsWith(DISCLAIMER_HEAD), '启用后推送零免责头')
  assert.ok(!sent[1].includes(DISCLAIMER), '启用后正文不含完整免责声明')
  assert.ok(sent[1].includes('【逆天】'), `内容仍在（标签+标题）：${sent[1].slice(0, 60)}`)
  // 总闸 =0 → 显式也零推送
  const killed = await tryDigestPush({ text: '搬屎', sessionKey: 's6c', send, db, fetchImpl: offlineFetch, env: { QQBOT_DIGEST: '0' }, now: Date.now(), stateDir: sdir, key: 'u6', scope: 'user' })
  assert.equal(killed.handled, false)
  assert.equal(sent.length, 2, '总闸关零新增发送')
  assert.equal(digestEnabled({}), true)
  assert.equal(digestEnabled({ QQBOT_DIGEST: '0' }), false)
  db.close()
  console.log('  非显式零发送；/digest on 启用→推送零免责头；QQBOT_DIGEST=0 全关')
})

await test('T7 触发与限额②：单次≤3、同会话≥30min 冷却、全局日≤10、黑名单话题跳过', async () => {
  const db = openDigestDb(path.join(TMP, 't7'))
  const sdir = path.join(TMP, 't7-state')
  const now = Date.now()
  seed(db, 4, { prefix: 'L' }) // 4 条 new → 只推 3
  // 黑名单：1 条占位词命中 → 跳过标 filtered
  db.prepare(`INSERT INTO digest_items (title, excerpt, source_url, site, kind, fetched_at, push_status) VALUES (?, 's', 'https://example.invalid/blk', 'tieba', '逆天', ?, 'new')`)
    .run(`话题 XBLOCKTOPIC_A`, now + 99)
  // t64：先过同意门（否则首条推送会被拒发，测不到限额）
  await tryDigestPush({ text: '/digest on', sessionKey: 's7-grant', send: async () => {}, db, env: {}, now, stateDir: sdir, key: 'u7', scope: 'user' })
  const sent = []
  const send = async (t) => { sent.push(t) }
  const r1 = await tryDigestPush({ text: '搬屎', sessionKey: 's7', send, db, fetchImpl: offlineFetch, env: {}, lists: NEUTRAL, now, stateDir: sdir, key: 'u7', scope: 'user' })
  assert.equal(r1.reason, 'pushed')
  assert.equal(r1.pushed, DIGEST_MAX_PER_PUSH, `单次≤3，实际 ${r1.pushed}`)
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM digest_items WHERE push_status='filtered' AND filter_result='blocked:blacklist'").get().n === 1, '黑名单标 filtered')
  assert.ok(!sent[0].includes('XBLOCKTOPIC_A'), '黑名单内容不出现')
  // 同会话冷却：立即再发 → 只发冷却提示（无免责内容）
  const r2 = await tryDigestPush({ text: '再来点搬屎', sessionKey: 's7', send, db, fetchImpl: offlineFetch, env: {}, now: now + 60_000, stateDir: sdir, key: 'u7', scope: 'user' })
  assert.equal(r2.reason, 'rate_session')
  assert.ok(sent[1].includes('冷却'), sent[1])
  assert.ok(!sent[1].startsWith(DISCLAIMER_HEAD), '冷却提示不带内容免责头')
  // 全局日限：push_log 计数 ≥10 → 拒
  for (let i = 0; i < 10; i += 1) db.prepare('INSERT INTO digest_push_log (ts, session, count) VALUES (?, ?, 1)').run(now, 'x')
  const r3 = await tryDigestPush({ text: '搬屎', sessionKey: 's7-other', send, db, fetchImpl: offlineFetch, env: {}, lists: NEUTRAL, now, stateDir: sdir, key: 'u7', scope: 'user' })
  assert.equal(r3.reason, 'rate_daily')
  assert.equal(sent.length, 3, `冷却提示+日限提示=3 次发送，实际 ${sent.length}`)
  assert.ok(sent[2].includes('额度'), sent[2])
  assert.ok(!sent[2].startsWith(DISCLAIMER_HEAD), '日限提示不带内容免责头')
  db.close()
  console.log(`  限额：单次 ${DIGEST_MAX_PER_PUSH} 条、冷却提示、日限10 拒、黑名单1 条跳过`)
})

await test('T8 三源解析（fixture 实结构）：贴吧 topic_url+pic / 抖音 word+sentence_id / 虎扑帖子链', () => {
  const tieba = JSON.stringify({ data: { bang_topic: { topic_list: [{ topic_id: 1, topic_name: '测试话题', topic_desc: '描述短摘', topic_url: 'https://tieba.baidu.com/hottopic/browse/hottopic?topic_id=1&amp;topic_name=x', topic_pic: 'https://tiebapic.baidu.com/pic.jpg' }] } } })
  const t = parseTieba(tieba)[0]
  assert.equal(t.site, 'tieba')
  assert.equal(t.kind, '逆天')
  assert.ok(t.sourceUrl.includes('&topic_name'), `实体解码: ${t.sourceUrl}`)
  assert.equal(t.mediaUrl, 'https://tiebapic.baidu.com/pic.jpg')
  const douyin = JSON.stringify({ data: { word_list: [{ word: '热榜话题一', hot_value: 123, sentence_id: '987', max_rank: 1 }] } })
  const d = parseDouyin(douyin)[0]
  assert.equal(d.sourceUrl, 'https://www.douyin.com/hot/987')
  assert.equal(d.kind, '存疑')
  const hupu = '<a href="/643585341.html">步行街神贴标题测试</a><a href="/643585341.html">重复</a>'
  const h = parseHupu(hupu)
  assert.equal(h.length, 1, '去重')
  assert.equal(h[0].sourceUrl, 'https://bbs.hupu.com/643585341.html')
  assert.equal(h[0].kind, '搞笑')
  console.log(`  解析样例：tieba ${t.sourceUrl.slice(0, 50)}… | douyin ${d.sourceUrl} | hupu ${h[0].sourceUrl}`)
})

await test('T9 媒体出站：uploadDigestImagePayload=file_type1+base64；推送文案零链接（t46 去链接）', async () => {
  const db = openDigestDb(path.join(TMP, 't9'))
  const img = path.join(TMP, 'fixture.jpg')
  fs.writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]))
  const payload = uploadDigestImagePayload(img)
  assert.equal(payload.fileType, 1, 'QQ /files 图片 file_type=1')
  assert.ok(payload.fileData.length > 0 && Buffer.from(payload.fileData, 'base64').equals(fs.readFileSync(img)), 'base64 往返一致')
  // t46 去链接：有缓存图的条目也不再往文案塞任何链接（真图由 sendImage 单独发）
  seed(db, 1, { prefix: 'M' })
  db.prepare(`INSERT OR REPLACE INTO digest_items (title, excerpt, source_url, site, kind, fetched_at, push_status, media_path, media_kind, media_url) VALUES ('带图条目','短摘内容','https://example.invalid/m/2','tieba','逆天',?,'new',?,'图片','https://tb1.bdstatic.com/a.jpg')`)
    .run(Date.now(), img)
  const built = buildDigestPush(db, { now: Date.now(), lists: NEUTRAL })
  assert.ok(!/https?:\/\//iu.test(built.text), `推送文本必须零 URL：${built.text.slice(0, 160)}`)
  assert.ok(!built.text.includes('http'), '零 http 字样')
  assert.ok(!built.text.includes('出站未启用'), '旧「出站未启用+原图链」口径已删')
  assert.ok(built.text.includes('带图条目'), '标题仍在')
  assert.ok(built.text.includes('短摘内容'), '短摘仍在')
  assert.ok(built.text.startsWith(DISCLAIMER_HEAD), '免责头仍在')
  assert.ok(built.text.includes(MEME_SOURCE_NOTE), '有缓存图 → 完整迷因来源标注（含未鉴图）')
  db.close()
  console.log('  出站：payload fileType=1 就位；推送文案=免责头+标签+标题+短摘，零 URL（图走 sendImage 单独发）')
})

await test('T10 桥接双路接线源码断言：显式+模型标记×双路、同意门、发图接线', () => {
  const bridge = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  const bcount = (needle) => bridge.split(needle).length - 1
  // t64：4 处调用 = 私聊显式 + 群显式 + 私聊模型标记 + 群模型标记
  assert.equal(bcount('await tryDigestPush({'), 4, '双路×（显式+模型标记）各一处')
  assert.ok(bridge.includes('consumeDigestMarker,'), 'import consumeDigestMarker 就位')
  assert.equal(bcount('if (digestC2C.handled) return'), 1)
  assert.equal(bcount('if (digestGroup.handled) return'), 1)
  // t64 同意门接线：双路各传 scope/key/role/stateDir（bridge 为 CRLF，用 \r?\n 匹配）
  assert.ok(/scope: 'user',\r?\n\s+key: openid,/.test(bridge), '私聊同意门按 openid 独立存')
  assert.ok(/scope: 'group',\r?\n\s+key: groupOpenid,/.test(bridge), '群同意门按群 openid 独立存')
  assert.ok(bridge.includes('memberRole: groupRole,'), '群确认权限取 author.member_role')
  assert.ok(bcount('stateDir: STATE_DIR') >= 4, '同意门状态落 state 惯例目录')
  // t64 模型标记拦截：双路剥标记 + origin=model 执行功能块
  assert.equal(bcount('consumeDigestMarker(rawReply)'), 2, '双路剥 [DIGEST] 标记')
  assert.equal(bcount("origin: 'model'"), 2, '双路模型调用走 origin=model')
  assert.equal(bcount('digest_block_called'), 2, '双路功能块执行日志')
  // t64 点缀默认关（env 开关 + 注入位）
  assert.ok(bridge.includes('digestNudgeText()'), '注入点缀由 digestNudgeText 决定')
  assert.ok(bridge.includes('digestNudge = '), 'buildUserContent 收 digestNudge 参数')
  // t46 发图接线：闭包抽出后显式+模型两处复用；t59 表情包指令仍 inline（sendImage: async ({ filePath }) ×2）
  assert.equal(bcount('sendImage: digestC2CSendImage'), 2, '私聊 digest 发图闭包（显式+模型各1）')
  assert.equal(bcount('sendImage: digestGroupSendImage'), 2, '群 digest 发图闭包（显式+模型各1）')
  assert.equal(bcount('sendImage: async ({ filePath })'), 2, 't59 表情包指令双路 sendImage')
  assert.ok(bridge.includes('uploadDigestImagePayload(filePath)'), 'file_type=1 payload 出站路径在位')
  assert.ok(bridge.includes('file_type: payload.fileType'), '上传用 payload.fileType（=1）')
  assert.ok(bcount('digest_image_sent') >= 2, '双路发图成功日志')
  const baishi = readFileSync(new URL('./baishi.mjs', import.meta.url), 'utf8')
  // t64 同意门本体：未确认拒发 + 已确认走 consented:true 零免责（取代 t41 逐条免责）
  assert.ok(baishi.includes('if (!isConsented(scope, consentKey, consentDir))'), '同意门在位')
  assert.ok(baishi.includes("reason: 'consent_required'"), '未确认拒发分支')
  assert.ok(baishi.includes('buildDigestPush(store, { now, lists, consented: true })'), '启用后组装走 consented:true 零免责')
  assert.ok(baishi.includes('CREATE TABLE IF NOT EXISTS digest_push_log'), '日限计数表')
  assert.ok(baishi.includes('imagesSent, imagesFailed'), '发图成功/失败计数回传')
  console.log('  bridge 显式+模型×双路=4 调用、同意门 scope/key/role/stateDir、剥标记×2、发图闭包×2 在位')
})

await test('T11 真实抓取样例（公开源 GET）：≥1 条逆天文案入库 + ≥1 条迷因媒体缓存', async () => {
  const db = openDigestDb(path.join(TMP, 't11'))
  const stats = await refreshSources(db, { now: Date.now(), dbDir: path.join(TMP, 't11'), perSourceLimit: 5, sources: ['legacy', 'bilibili'] })
  console.log(`  抓取统计：sources=${stats.sources} fetched=${stats.fetched} inserted=${stats.inserted} media=${stats.media} blocked=${stats.blocked} errors=${JSON.stringify(stats.errors)}`)
  assert.ok(stats.inserted >= 1, `至少1条文案入库，实际 ${stats.inserted}（errors=${JSON.stringify(stats.errors)}）`)
  const anyText = db.prepare("SELECT title, excerpt, source_url, site, kind FROM digest_items WHERE media_path IS NULL LIMIT 1").get()
  assert.ok(anyText, '有文案样例')
  const anyMedia = db.prepare("SELECT title, media_path, media_url, source_note FROM digest_items WHERE media_path IS NOT NULL LIMIT 1").get()
  assert.ok(anyMedia && fs.existsSync(anyMedia.media_path), '有媒体样例且文件在')
  console.log(`  文案入库样例：【${anyText.kind}】${anyText.title.slice(0, 40)}｜${anyText.excerpt.slice(0, 50)}…｜${anyText.source_url.slice(0, 60)}`)
  console.log(`  媒体入库样例：${anyMedia.title.slice(0, 30)}｜缓存 ${path.basename(anyMedia.media_path)}｜源 ${String(anyMedia.media_url).slice(0, 60)}｜标注 ${anyMedia.source_note}`)
  db.close()
})

await test('T12 限额辅助：enforceMediaQuota LRU 7天 + 总量500MB 降序删', () => {
  const dir = path.join(TMP, 't12-media')
  fs.mkdirSync(dir, { recursive: true })
  const old = path.join(dir, 'old.jpg')
  const fresh = path.join(dir, 'fresh.jpg')
  fs.writeFileSync(old, Buffer.alloc(100, 1))
  fs.writeFileSync(fresh, Buffer.alloc(100, 2))
  const oldTime = Date.now() - 8 * 24 * 3600 * 1000
  fs.utimesSync(old, oldTime / 1000, oldTime / 1000)
  const r1 = enforceMediaQuota(dir, { now: Date.now() })
  assert.equal(r1.removed, 1, 'LRU 删过期')
  assert.ok(!fs.existsSync(old) && fs.existsSync(fresh))
  console.log('  LRU：8天前文件被清，新文件保留；总量>500MB 时按最旧删（逻辑同函数）')
})

await test('T13 发图接入 push 流程：sendImage 成功计数；失败回退纯文案仍零链接', async () => {
  const db = openDigestDb(path.join(TMP, 't13'))
  const img = path.join(TMP, 'fixture13.jpg')
  fs.writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9, 9]))
  const insert = (title, at, n) => db.prepare(`INSERT INTO digest_items (title, excerpt, source_url, site, kind, fetched_at, push_status, media_path, media_kind, media_url) VALUES (?, '短摘内容13', ?, 'tieba', '逆天', ?, 'new', ?, '图片', 'https://tb1.bdstatic.com/c.jpg')`)
    .run(title, `https://example.invalid/m/13-${n}`, at, img)
  // ① 成功路径：文本（零链接）先发，sendImage 收到缓存真图路径，imagesSent=1
  insert('带图条目A', Date.now(), 1)
  // t64：先过同意门（否则首条推送被拒发，测不到发图）
  await tryDigestPush({ text: '/digest on', sessionKey: 't13-grant', send: async () => {}, db, env: {}, now: Date.now(), stateDir: path.join(TMP, 't13-state'), key: 'u13', scope: 'user' })
  const sent = []
  const images = []
  const r1 = await tryDigestPush({
    text: '搬屎', sessionKey: 't13a', send: async (t) => { sent.push(t) },
    sendImage: async (p) => { images.push(p) },
    db, fetchImpl: offlineFetch, env: {}, now: Date.now(),
    stateDir: path.join(TMP, 't13-state'), key: 'u13', scope: 'user',
  })
  assert.equal(r1.reason, 'pushed')
  assert.equal(r1.imagesSent, 1, `应发出 1 张图，实际 ${r1.imagesSent}`)
  assert.equal(r1.imagesFailed, 0)
  assert.equal(images.length, 1)
  assert.equal(images[0].filePath, img, 'sendImage 收到缓存图路径')
  assert.ok(!/https?:\/\//iu.test(sent[0]), `推送文本零 URL：${sent[0].slice(0, 120)}`)
  // ② 失败回退：sendImage 抛错（如被动窗口过期）→ 不炸、计 failed，文本已发仍零链接
  insert('带图条目B', Date.now() + 1000, 2)
  const sent2 = []
  const r2 = await tryDigestPush({
    text: '搬屎', sessionKey: 't13b', send: async (t) => { sent2.push(t) },
    sendImage: async () => { throw new Error('QQ 富媒体窗口过期(mock)') },
    db, fetchImpl: offlineFetch, env: {}, now: Date.now() + 60_000,
    stateDir: path.join(TMP, 't13-state'), key: 'u13', scope: 'user',
  })
  assert.equal(r2.reason, 'pushed', '发图失败不影响文案推送')
  assert.equal(r2.imagesSent, 0)
  assert.equal(r2.imagesFailed, 1, '失败计 1')
  assert.ok(!/https?:\/\//iu.test(sent2[0]), '失败回退的纯文案同样零 URL')
  assert.ok(!sent2[0].startsWith(DISCLAIMER_HEAD), 't64 启用后回退文案也零免责头')
  // ③ 未注入 sendImage：纯文案路径零链接、零异常
  insert('带图条目C', Date.now() + 2000, 3)
  const r3 = await tryDigestPush({
    text: '搬屎', sessionKey: 't13c', send: async () => {},
    db, fetchImpl: offlineFetch, env: {}, now: Date.now() + 120_000,
    stateDir: path.join(TMP, 't13-state'), key: 'u13', scope: 'user',
  })
  assert.equal(r3.reason, 'pushed')
  assert.equal(r3.imagesSent, 0)
  db.close()
  console.log('  发图：成功 imagesSent=1 / 失败 imagesFailed=1 不炸 / 未注入 sendImage → 三态文本全部零 URL')
})

await test('T14 模型功能块 e2e：模型回 [DIGEST] → 剥标记 → origin=model 执行 → 从 DB 取内容发送', async () => {
  // ① 标记识别与剥离（口头禅保留 / 只回标记 / 无标记）
  const m1 = consumeDigestMarker(`好嘞，给你整点 ${DIGEST_MARKER}`)
  assert.equal(m1.called, true)
  assert.equal(m1.text, '好嘞，给你整点', '剥标记保留口头禅')
  const m2 = consumeDigestMarker(`${DIGEST_MARKER}${DIGEST_MARKER}`)
  assert.equal(m2.called, true)
  assert.equal(m2.text, '', '只回标记 → 剥后为空（bridge 执行完即 return，不发空文字）')
  const m0 = consumeDigestMarker('普通回复')
  assert.equal(m0.called, false)
  assert.equal(m0.text, '普通回复')
  // ② 模型调用 → 功能块从 DB 取内容（模型不生成搬运内容本身）
  const db = openDigestDb(path.join(TMP, 't14'))
  const sdir = path.join(TMP, 't14-state')
  seed(db, 2, { prefix: 'M14' })
  await tryDigestPush({ text: '/digest on', sessionKey: 't14-grant', send: async () => {}, db, env: {}, now: Date.now(), stateDir: sdir, key: 'u14', scope: 'user' })
  const sent = []
  const call = consumeDigestMarker(`这就给你 ${DIGEST_MARKER}`)
  assert.equal(call.called, true)
  const run = await tryDigestPush({
    text: '', origin: 'model', scope: 'user', key: 'u14', memberRole: 'owner', stateDir: sdir,
    sessionKey: 't14-c2c', send: async (t) => { sent.push(t) },
    db, fetchImpl: offlineFetch, env: {}, now: Date.now(),
  })
  assert.equal(run.handled, true)
  assert.equal(run.reason, 'pushed')
  assert.equal(sent.length, 1)
  assert.ok(sent[0].includes('M14标题0') || sent[0].includes('M14标题1'), '功能块从 DB 取内容（非模型生成）')
  assert.ok(!sent[0].includes(DIGEST_MARKER), '标记不外发')
  assert.ok(!sent[0].startsWith(DISCLAIMER_HEAD), '启用后零免责头')
  // ③ 未同意时 origin=model 同样被同意门拦（模型也绕不过）
  const db2 = openDigestDb(path.join(TMP, 't14b'))
  seed(db2, 1, { prefix: 'M14b' })
  const sent2 = []
  const run2 = await tryDigestPush({
    text: '', origin: 'model', scope: 'user', key: 'u14-not-yet', stateDir: path.join(TMP, 't14b-state'),
    sessionKey: 't14b', send: async (t) => { sent2.push(t) },
    db: db2, fetchImpl: offlineFetch, env: {}, now: Date.now(),
  })
  assert.equal(run2.reason, 'consent_required')
  assert.equal(sent2.length, 1)
  assert.equal(sent2[0], CONSENT_DISCLAIMER_USER, '未同意先发长免责')
  assert.ok(!sent2[0].includes('M14b标题'), '未同意不发内容')
  db.close(); db2.close()
  console.log('  模型 [DIGEST] → 剥标记 → origin=model 从 DB 发内容；未同意同样被拦（模型绕不过同意门）')
})

await test('T15 同意门·群聊双态：首次长免责拒发；普通成员确认无效、群主确认生效；启用后零免责', async () => {
  const db = openDigestDb(path.join(TMP, 't15'))
  const sdir = path.join(TMP, 't15-state')
  seed(db, 2, { prefix: 'G15' })
  const sent = []
  const send = async (t) => { sent.push(t) }
  const base = { db, send, fetchImpl: offlineFetch, env: {}, now: Date.now(), stateDir: sdir, key: 'group-t15', scope: 'group', sessionKey: 'group-t15:m1' }
  // ① 首次触发 → 群版长免责，拒绝发送内容
  const r1 = await tryDigestPush({ ...base, text: '搬屎' })
  assert.equal(r1.reason, 'consent_required')
  assert.equal(sent[0], CONSENT_DISCLAIMER_GROUP, '首次发群版长免责')
  assert.ok(!sent[0].includes('G15标题'), '未确认不发内容')
  assert.equal(isConsented('group', 'group-t15', sdir), false)
  // ② 普通成员确认 → 无效
  const r2 = await tryDigestPush({ ...base, text: '/digest on', memberRole: 'member' })
  assert.equal(r2.reason, 'consent_denied_role')
  assert.equal(sent[1], CONSENT_NEED_ADMIN)
  assert.equal(isConsented('group', 'group-t15', sdir), false, '普通成员确认无效')
  // ③ 30min 内重复触发 → 短提醒（不重发长免责）
  const r3 = await tryDigestPush({ ...base, text: '搬屎' })
  assert.equal(r3.reason, 'consent_required')
  assert.equal(sent[2], CONSENT_REMINDER_GROUP, '重复触发回短提醒')
  // ④ 群主确认 → 生效并持久化
  const r4 = await tryDigestPush({ ...base, text: '/digest on', memberRole: 'owner' })
  assert.equal(r4.reason, 'consent_granted')
  assert.equal(sent[3], CONSENT_GRANTED)
  assert.equal(isConsented('group', 'group-t15', sdir), true, '群主确认生效')
  // ⑤ 启用后推送零免责头
  const r5 = await tryDigestPush({ ...base, text: '搬屎', sessionKey: 'group-t15:m2' })
  assert.equal(r5.reason, 'pushed')
  assert.ok(sent[4].includes('G15标题'), '内容发出')
  assert.ok(!sent[4].startsWith(DISCLAIMER_HEAD), '启用后零免责头')
  db.close()
  console.log('  群双态：成员确认无效 / owner 生效 → 启用后零免责；重复触发 30min 短提醒')
})

await test('T16 同意门·私聊 + 关闭指令 + 持久化：长免责→on→零免责→off→回长免责', async () => {
  const db = openDigestDb(path.join(TMP, 't16'))
  const sdir = path.join(TMP, 't16-state')
  seed(db, 1, { prefix: 'U16' })
  const sent = []
  const send = async (t) => { sent.push(t) }
  const call = (over) => tryDigestPush({ db, fetchImpl: offlineFetch, env: {}, now: Date.now(), stateDir: sdir, key: 'u16', scope: 'user', sessionKey: 'u16-s', send, ...over })
  // ① 首次 → 私聊长免责，拒发内容
  const r1 = await call({ text: '搬屎' })
  assert.equal(r1.reason, 'consent_required')
  assert.equal(sent[0], CONSENT_DISCLAIMER_USER)
  assert.ok(!sent[0].includes('U16标题'), '未确认不发内容')
  // ② 用户确认 → 启用
  const r2 = await call({ text: '/digest on' })
  assert.equal(r2.reason, 'consent_granted')
  assert.equal(isConsented('user', 'u16', sdir), true)
  // ③ 启用后推送零免责头
  const r3 = await call({ text: '搬屎' })
  assert.equal(r3.reason, 'pushed')
  assert.ok(sent[2].includes('U16标题'))
  assert.ok(!sent[2].startsWith(DISCLAIMER_HEAD), '启用后零免责头')
  // ④ 状态持久化（state 惯例：文件落盘 + 重读仍 enabled）
  const file = consentFilePath(sdir)
  assert.ok(fs.existsSync(file), 'digest-consent.json 落盘')
  const rec = getConsent('user', 'u16', sdir)
  assert.equal(rec.enabled, true)
  assert.equal(rec.grantedBy, 'self')
  assert.ok(Number(rec.at) > 0)
  // 按群/按私聊独立桶：同文件同 key，user 已同意 ≠ group 已同意
  assert.equal(isConsented('group', 'u16', sdir), false, '群桶独立（私聊同意不带给群）')
  // ⑤ 关闭指令 → 撤销（持久化 disabled）
  const r4 = await call({ text: '/digest off' })
  assert.equal(r4.reason, 'consent_revoked')
  assert.equal(sent[3], CONSENT_REVOKED)
  assert.equal(isConsented('user', 'u16', sdir), false, '关闭后持久化为未同意')
  // ⑥ 关闭后再触发 → 回到需确认态
  const r5 = await call({ text: '搬屎' })
  assert.equal(r5.reason, 'consent_required')
  assert.ok(!sent[4].includes('U16标题'), '撤销后不发内容')
  db.close()
  console.log('  私聊：长免责→on 启用→零免责→off 撤销→再触发回需确认；digest-consent.json 落盘可重读')
})

await test('T17 buildDigestPush consented 双态 + parseDigestCommand + 点缀默认关', () => {
  const dbA = openDigestDb(path.join(TMP, 't17a'))
  seed(dbA, 1, { prefix: 'C17' })
  // ① 默认（未传 consented）→ 仍带免责头 + guard 放行（t41 旧安全语义保留）
  const legacy = buildDigestPush(dbA, { now: Date.now(), lists: NEUTRAL })
  assert.equal(legacy.count, 1)
  assert.ok(legacy.text.startsWith(DISCLAIMER_HEAD), '默认路径仍带免责头')
  assert.ok(guardDisclaimer(legacy.text) === legacy.text, 'guard 放行')
  // ② consented=true → 零免责头（t64 显式取代 t41「每条必带免责」）
  const dbB = openDigestDb(path.join(TMP, 't17b'))
  seed(dbB, 1, { prefix: 'C17' })
  const consented = buildDigestPush(dbB, { now: Date.now(), lists: NEUTRAL, consented: true })
  assert.equal(consented.count, 1)
  assert.ok(!consented.text.startsWith(DISCLAIMER_HEAD), 'consented 零免责头')
  assert.ok(!consented.text.includes(DISCLAIMER), 'consented 不含完整免责声明')
  assert.ok(consented.text.includes('C17标题0'), '内容仍在')
  assert.ok(consented.text.includes(MEME_SOURCE_NOTE.slice(0, 12)), '来源标注仍在')
  // ③ 开关命令解析
  assert.equal(parseDigestCommand('/digest on'), 'on')
  assert.equal(parseDigestCommand('  /DIGEST ON  '), 'on')
  assert.equal(parseDigestCommand('/digest off'), 'off')
  assert.equal(parseDigestCommand('/digest'), null)
  assert.equal(parseDigestCommand('搬屎'), null)
  // ④ 点缀默认关（t63 选型：A 标记拦截 + 点缀默认关）
  assert.equal(digestNudgeEnabled({}), false, '点缀默认关')
  assert.equal(digestNudgeEnabled({ QQBOT_DIGEST_NUDGE: '1' }), true)
  assert.ok(DIGEST_NUDGE_INSTRUCTION.includes(DIGEST_MARKER), '点缀提示含 [DIGEST] 标记')
  dbA.close(); dbB.close()
  console.log('  consented 双态（默认带免责/启用零免责）+ /digest on|off 解析 + 点缀默认关')
})

await test('T18 t69：PRAGMA busy_timeout=3000 实证 + 旧表缺列迁移后 INSERT/SELECT 可用', () => {
  // ① busy_timeout 实证（新库开库即生效）
  const fresh = openDigestDb(path.join(TMP, 't18-fresh'))
  assert.equal(readBusyTimeout(fresh), 3000, 'digest 库 busy_timeout=3000')
  fresh.close()
  // ② 迁移用例：手工构造【缺列】digest_items（只有 id/title/source_url）
  const dirOld = path.join(TMP, 't18-old')
  fs.mkdirSync(dirOld, { recursive: true })
  const raw = new DatabaseSync(path.join(dirOld, 'digest.db'))
  raw.exec('CREATE TABLE digest_items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, source_url TEXT NOT NULL UNIQUE)')
  raw.exec("INSERT INTO digest_items (title, source_url) VALUES ('旧行', 'https://x/old')")
  raw.close()
  // ③ openDigestDb → CREATE IF NOT EXISTS 跳过旧表 → ensureColumns 补列
  const migrated = openDigestDb(dirOld)
  assert.equal(readBusyTimeout(migrated), 3000, '迁移库 busy_timeout=3000')
  const info = migrated.prepare('PRAGMA table_info(digest_items)').all().map((r) => r.name)
  for (const col of ['excerpt', 'media_path', 'push_status', 'source_note']) {
    assert.ok(info.includes(col), `迁移后缺列应补齐：${col}`)
  }
  // ④ 迁移后 INSERT（含新列）/SELECT 可用；旧行还在
  migrated.prepare(`
    INSERT INTO digest_items (title, excerpt, source_url, site, kind, fetched_at, push_status, filter_result, media_path, media_kind, media_url, source_note)
    VALUES ('新行', '短摘', 'https://x/new', 'tieba', '逆天', 1, 'new', NULL, NULL, NULL, NULL, NULL)
  `).run()
  const row = migrated.prepare("SELECT title, media_path, push_status FROM digest_items WHERE source_url = 'https://x/new'").get()
  assert.deepEqual([row.title, row.media_path, row.push_status], ['新行', null, 'new'], '含新列 INSERT+SELECT 可用')
  assert.equal(migrated.prepare('SELECT COUNT(*) AS n FROM digest_items').get().n, 2, '旧行保留')
  migrated.close()
  // ⑤ ensureColumns 幂等：第二次开库零新增（不重复 ALTER 不报错）
  const again = openDigestDb(dirOld)
  const info2 = again.prepare('PRAGMA table_info(digest_items)').all()
  assert.ok(info2.some((r) => r.name === 'media_path'), '再次开库列仍在')
  again.close()
  const direct = ensureColumns(fresh2Noop(), 'digest_items', { title: 'TEXT' })
  function fresh2Noop() { return openDigestDb(path.join(TMP, 't18-noop')) }
  assert.deepEqual(direct, [], '已存在列零 ALTER（幂等）')
  console.log('  PRAGMA busy_timeout=3000（新库+迁移库）；旧表缺列→补齐→INSERT/SELECT 可用；幂等零重复 ALTER')
})

await test('T19 t20：db v2 迁移（单事务/新列/部分唯一索引/digest_report/push_log 4 列/指纹表/文件级 .bak/48 行 6 推不变/幂等）', () => {
  const dir = path.join(TMP, 't20-migrate')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'digest.db')
  // 手工构造 v0（user_version=0）生产形态库：48 条 items，其中 6 条 pushed
  const raw = new DatabaseSync(file)
  raw.exec(`CREATE TABLE digest_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, excerpt TEXT NOT NULL,
    source_url TEXT NOT NULL UNIQUE, site TEXT NOT NULL, kind TEXT NOT NULL,
    fetched_at INTEGER NOT NULL, push_status TEXT NOT NULL DEFAULT 'new', filter_result TEXT,
    media_path TEXT, media_kind TEXT, media_url TEXT, source_note TEXT)`)
  raw.exec(`CREATE TABLE digest_push_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, session TEXT NOT NULL, count INTEGER NOT NULL)`)
  const ins = raw.prepare("INSERT INTO digest_items (title, excerpt, source_url, site, kind, fetched_at, push_status) VALUES (?, '短摘', ?, 'tieba', '逆天', ?, ?)")
  for (let i = 0; i < 48; i += 1) ins.run(`旧标题${i}`, `https://x/old/${i}`, i, i < 6 ? 'pushed' : 'new')
  raw.exec("INSERT INTO digest_push_log (ts, session, count) VALUES (1, 'global', 3)")
  raw.close()

  const db = openDigestDb(dir)
  const m = db.digestMigration
  assert.equal(m.applied, true, '首次打开应执行迁移')
  assert.equal(m.from, 0)
  assert.equal(m.to, DIGEST_SCHEMA_VERSION)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, DIGEST_SCHEMA_VERSION, 'user_version=2')
  assert.ok(m.backup && fs.existsSync(m.backup), `迁移前应生成文件级 .bak（${m.backup}）`)
  const cols = db.prepare('PRAGMA table_info(digest_items)').all().map((r) => r.name)
  for (const col of ['score', 'site_external_id', 'pushed_at', 'pick_rank', 'copy', 'meme_tags', 'author_name', 'author_mid', 'play_count', 'like_count']) {
    assert.ok(cols.includes(col), `digest_items 缺列：${col}`)
  }
  const logCols = db.prepare('PRAGMA table_info(digest_push_log)').all().map((r) => r.name)
  for (const col of ['item_id', 'report_id', 'rank', 'seed']) assert.ok(logCols.includes(col), `push_log 缺列：${col}`)
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_digest_site_external'").get(), '缺 (site, external_id) 部分唯一索引')
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='digest_report'").get(), '缺 digest_report')
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='digest_pushed_fp'").get(), '缺 digest_pushed_fp')
  const items = db.prepare('SELECT COUNT(*) AS n FROM digest_items').get().n
  const pushed = db.prepare("SELECT COUNT(*) AS n FROM digest_items WHERE push_status='pushed'").get().n
  assert.equal(items, 48, `迁移后 48 行不变，实际 ${items}`)
  assert.equal(pushed, 6, `迁移后 pushed=6 不变，实际 ${pushed}`)
  db.close()

  // 幂等：再开两次不报错、不再备份、行数不变
  const db2 = openDigestDb(dir)
  assert.equal(db2.digestMigration.applied, false, '第二次开库不应重复迁移')
  assert.equal(db2.prepare('PRAGMA user_version').get().user_version, 2)
  assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM digest_items').get().n, 48)
  db2.close()
  const db3 = openDigestDb(dir)
  db3.close()
  const baks = fs.readdirSync(dir).filter((n) => n.includes('.bak-'))
  assert.equal(baks.length, 1, `只应有一个 .bak，实际 ${baks.join(',')}`)
  console.log(`  迁移证据：user_version 0→2；items=48 / pushed=6 不变；备份 ${path.basename(m.backup)}；二次开库 no-op（.bak 仍 1 份）`)
})

await test('T20 t20：永不重复指纹（URL 归一化唯一 / 标题 bigram≥0.85 / UP+标题前6字 / 无关不误杀）', () => {
  const db = openDigestDb(path.join(TMP, 't20-fp'))
  // ① URL：query/hash/尾斜杠/大小写/www 归一为同一指纹
  assert.equal(
    digestUrlFingerprint('https://www.Example.com/a/b/?from=x#frag'),
    digestUrlFingerprint('https://example.com/a/b'),
    'URL 归一化后应同一指纹',
  )
  recordPushedFingerprints(db, { url: 'https://example.com/a/b/?from=x', title: '某UP主这标题真离谱', upName: '某UP主', site: 'bilibili', itemId: 1, now: 100 })
  assert.equal(findPushedFingerprint(db, { url: 'https://example.com/a/b' }).kind, 'url', 'URL 归一化命中')
  assert.equal(findPushedFingerprint(db, { url: 'https://example.com/a/other' }).matched, false, '不同路径不命中')
  // ② 标题：加字/空格/标点后 Jaccard ≥0.85 仍命中
  const j = digestTitleJaccard('某UP主这标题真离谱', '某UP主 这标题真离谱啊')
  assert.ok(j >= 0.85, `近似标题 Jaccard 应 ≥0.85，实际 ${j}`)
  assert.equal(findPushedFingerprint(db, { title: '某UP主 这标题真离谱啊' }).kind, 'title', '近似标题命中')
  assert.equal(findPushedFingerprint(db, { title: '完全不同的另一条新闻标题' }).matched, false, '无关标题不误杀')
  // ③ UP+标题前 6 字
  assert.equal(digestUpFingerprint('某UP主', '这标题真离谱啊兄弟们'), digestUpFingerprint('某UP主', '这标题真离谱'), 'UP+前6字应同一指纹')
  recordPushedFingerprints(db, { title: '这标题真离谱别看了', upName: '某UP主', site: 'bilibili', itemId: 2, now: 300 })
  const upHit = findPushedFingerprint(db, { title: '这标题真离谱啊兄弟们', upName: '某UP主' })
  assert.equal(upHit.matched, true)
  assert.equal(upHit.kind, 'up_title', `UP 指纹应命中 up_title，实际 ${upHit.kind}`)
  // 重复记录幂等
  recordPushedFingerprints(db, { url: 'https://example.com/a/b', title: '某UP主这标题真离谱', upName: '某UP主', site: 'bilibili', itemId: 1, now: 200 })
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM digest_pushed_fp').get().n, 5, '两条记录共 5 个去重指纹（3+2），重复写入不增行')
  db.close()
  console.log(`  指纹证据：URL 归一化命中/异路径不中；近似标题 Jaccard=${j.toFixed(3)} 命中；无关标题不误杀；UP+前6字命中；三键共 3 行`)
})

await test('T21 t20：已推条目不再进候选 + 池空 → skip/no_fresh（不推送、不占冷却、记 digest_skip_no_fresh）', async () => {
  const db = openDigestDb(path.join(TMP, 't20-skip'))
  const sdir = path.join(TMP, 't20-skip-state')
  const now = Date.now()
  const sent = []
  const send = async (t) => { sent.push(t) }
  await tryDigestPush({ text: '/digest on', sessionKey: 's20', send, db, env: {}, now, stateDir: sdir, key: 'u20', scope: 'user' })
  // 池空（零 new 条目）→ skip
  const empty = await tryDigestPush({ text: '搬屎', sessionKey: 's20', send, db, fetchImpl: offlineFetch, env: {}, now, stateDir: sdir, key: 'u20', scope: 'user' })
  assert.equal(empty.handled, true)
  assert.equal(empty.skipped, true, '池空必须返回 skipped:true')
  assert.equal(empty.reason, 'no_fresh')
  assert.ok(sent[1].includes('池空'), `应提示池空，实际：${sent[1]}`)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM digest_filter_log WHERE reason='digest_skip_no_fresh'").get().n >= 1, true, '应记 digest_skip_no_fresh')
  assert.equal(dailyPushedCount(db, now), 0, 'skip 不占日限')

  // 已推指纹不再进候选：先推一条 → 同 URL/同标题的新行应被排除
  seed(db, 1, { prefix: 'S20' })
  const first = await tryDigestPush({ text: '搬屎', sessionKey: 's20', send, db, fetchImpl: offlineFetch, env: {}, now: now + 1000, stateDir: sdir, key: 'u20', scope: 'user' })
  assert.equal(first.reason, 'pushed', 'seed 后应能推（证明 skip 没占冷却）')
  const pushedRow = db.prepare("SELECT title, source_url FROM digest_items WHERE push_status='pushed' ORDER BY id DESC LIMIT 1").get()
  const ins = db.prepare("INSERT INTO digest_items (title, excerpt, source_url, site, kind, fetched_at, push_status) VALUES (?, '短摘', ?, 'tieba', '逆天', ?, 'new')")
  ins.run(pushedRow.title, 'https://example.invalid/dup-different-url', now + 2000)
  const built = buildDigestPush(db, { now: now + 3000, lists: NEUTRAL, consented: true })
  assert.equal(built.skipped, true, '同标题不同 URL 也应被指纹排除 → 池空')
  assert.equal(built.reason, 'no_fresh')
  const dupRow = db.prepare("SELECT filter_result FROM digest_items WHERE source_url='https://example.invalid/dup-different-url'").get()
  assert.ok(String(dupRow.filter_result).startsWith('dup:pushed_'), `重复行应标 dup:pushed_*，实际 ${dupRow.filter_result}`)
  db.close()
  console.log('  跳池证据：池空→skipped/no_fresh（不占冷却、记 digest_skip_no_fresh）；同标题新行→dup:pushed_title 排除')
})


// ---------------------------------------------------------------------------
// t21 B1-S2：B站适配器（wbi / 限速 / 熔断 / 预算 / 登录通道 / 日志守门）
// ---------------------------------------------------------------------------

await test('T22 t21 wbi 签名固定向量（64 项 mixin 表 + 排序 + 特殊字符过滤 + md5）', () => {
  const imgKey = '7cd084941338484aae1ad9425b84077c'
  const subKey = '4932caff0ff746eab6f01bf08b70ac45'
  assert.equal(WBI_MIXIN_KEY_ENC_TAB.length, 64, 'mixin 表必须 64 项')
  assert.equal(getMixinKey(imgKey, subKey), 'ea1db124af3c7062474693fa704f4ff8', 'mixinKey 固定向量')
  const signed = signWbi({ foo: '114', bar: '514' }, { imgKey, subKey, wts: 1700000000 })
  assert.equal(signed.query, 'bar=514&foo=114&wts=1700000000&w_rid=b087ee77bc14a2c3f19eb6ab9d167c5f', '固定向量签名')
  assert.equal(signed.wRid, 'b087ee77bc14a2c3f19eb6ab9d167c5f')
  // 特殊字符 !'()* 被过滤；参数按 key 升序
  const filtered = signWbi({ q: "a!b'c(d)e*f", a: '1' }, { imgKey, subKey, wts: 1 })
  assert.ok(!/[!'()*]/u.test(filtered.query), `特殊字符应被过滤：${filtered.query}`)
  assert.ok(filtered.query.startsWith('a=1&q=abcdef'), `参数应排序且过滤：${filtered.query}`)
  console.log('  wbi 向量：mixin=ea1db124…；w_rid=b087ee77…；特殊字符过滤 + key 排序通过')
})

await test('T23 t21 限速 ≤1 req/s（fake clock：第二次请求等待剩余间隔）', async () => {
  const waits = []
  let t = 1_000_000
  let fetches = 0
  const client = createBiliClient({
    now: () => t,
    sleep: async (ms) => { waits.push(ms) },
    fetchImpl: async () => { fetches += 1; return { ok: true, status: 200, json: async () => ({ code: 0, data: { list: [] } }) } },
    log: () => {},
  })
  const ctx = { requests: 0 }
  await client.request('/x/web-interface/popular', {}, { ctx })
  t += 300
  await client.request('/x/web-interface/popular', {}, { ctx })
  assert.equal(fetches, 2)
  assert.deepEqual(waits, [700], `应等待 700ms 补齐 1s 间隔，实际 ${JSON.stringify(waits)}`)
  t += 5000
  await client.request('/x/web-interface/popular', {}, { ctx })
  assert.deepEqual(waits, [700], '间隔足够时不等待')
  console.log('  限速：间隔 300ms → 等待 700ms；间隔 5s → 零等待')
})

await test('T24 t21 风控：-412 熔断 30min（不重试、只记一次日志、到期自动恢复）', async () => {
  const logs = []
  let t = 2_000_000
  let fetches = 0
  const client = createBiliClient({
    now: () => t,
    sleep: async () => {},
    fetchImpl: async () => { fetches += 1; return { ok: true, status: 200, json: async () => ({ code: -412 }) } },
    log: (level, event, fields) => logs.push({ level, event, fields }),
  })
  const first = await client.request('/x/web-interface/popular', {}, {})
  assert.equal(first.reason, 'code_-412')
  assert.equal(client.isCircuitOpen(), true)
  const second = await client.request('/x/web-interface/popular', {}, {})
  assert.equal(second.reason, 'circuit_open')
  assert.equal(fetches, 1, '熔断期间不得再发请求')
  assert.equal(logs.filter((x) => x.event === 'bili_circuit_open').length, 1, '只记一次熔断日志')
  t += 29 * 60 * 1000
  assert.equal(client.isCircuitOpen(), true, '29 分钟仍在熔断期')
  t += 60 * 1000 + 1
  assert.equal(client.isCircuitOpen(), false, '30 分钟后恢复')
  console.log('  -412 → 熔断 30min：期间零请求、日志一次、到期恢复')
})

await test('T25 t21 每轮每源 ≤12 请求（超限只降级不抛）', async () => {
  let fetches = 0
  let t = 3_000_000
  const client = createBiliClient({
    now: () => t,
    sleep: async () => {},
    fetchImpl: async () => { fetches += 1; return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) } },
    log: () => {},
  })
  const ctx = { requests: 0 }
  for (let i = 0; i < BILI_MAX_REQUESTS_PER_RUN; i += 1) {
    t += 1000
    const res = await client.request('/x', {}, { ctx })
    assert.equal(res.ok, true, `第 ${i + 1} 次应放行`)
  }
  t += 1000
  const over = await client.request('/x', {}, { ctx })
  assert.equal(over.ok, false)
  assert.equal(over.reason, 'budget_exhausted')
  assert.equal(fetches, BILI_MAX_REQUESTS_PER_RUN, '超预算后不得再发请求')
  console.log(`  预算：${BILI_MAX_REQUESTS_PER_RUN} 次放行，第 ${BILI_MAX_REQUESTS_PER_RUN + 1} 次 budget_exhausted`)
})

await test('T26 t21 登录通道：disabled/missing/ok/expired 四态；导出仅 {state,mid,ageDays}；-101 降级', async () => {
  const dir = path.join(TMP, 't21-bili')
  fs.mkdirSync(path.join(dir, 'bili'), { recursive: true })
  const now = 1_700_000_000_000
  // ① 默认关 → disabled
  assert.equal(loadBiliCredential({ stateDir: dir, env: {}, now }).state, 'disabled')
  // ② 启用但无文件 → missing
  assert.equal(loadBiliCredential({ stateDir: dir, env: { QQBOT_BILI_LOGIN: '1' }, now }).state, 'missing')
  // ③ 正常
  const cred = loadBiliCredential({ stateDir: dir, env: {}, config: { baishi: { bili: { login: { enabled: true } } } }, now })
  assert.equal(cred.state, 'missing', 'config 开启但文件缺失')
  fs.writeFileSync(biliCredentialPath(dir), JSON.stringify({ cookies: { SESSDATA: 'SECRET123', bili_jct: 'JCT456' }, mid: '42', savedAt: now - 2 * 86400000 }), 'utf8')
  const ok = loadBiliCredential({ stateDir: dir, env: { QQBOT_BILI_LOGIN: '1' }, now, tightenAcl: false })
  assert.equal(ok.state, 'ok')
  assert.ok(ok.cookie.includes('SESSDATA='), '内部 cookie 可用')
  const exported = { state: ok.state, mid: ok.mid, ageDays: Math.round(ok.ageDays) }
  assert.equal(exported.mid, '42')
  assert.equal(exported.ageDays, 2)
  assert.ok(!JSON.stringify(exported).includes('SECRET123'), '对外导出不得含 cookie 原文')
  // ④ 过期（超过 30 天）
  const aged = loadBiliCredential({ stateDir: dir, env: { QQBOT_BILI_LOGIN: '1' }, now: now + 40 * 86400000, tightenAcl: false })
  assert.equal(aged.state, 'expired')
  // ⑤ -101 → expired + 一次性告警 + 降级匿名（日志不含 cookie）
  const logs = []
  let t = 4_000_000
  const client = createBiliClient({
    now: () => t,
    sleep: async () => {},
    stateDir: dir,
    env: { QQBOT_BILI_LOGIN: '1' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ code: -101 }) }),
    log: (level, event, fields) => logs.push({ level, event, fields }),
  })
  const r1 = await client.request('/x/v2/reply/count', {}, {})
  assert.equal(r1.ok, false)
  assert.equal(r1.reason, 'code_-101')
  assert.equal(client.credential().state, 'expired', '-101 后凭证标记 expired')
  t += 2000
  await client.request('/x', {}, {})
  assert.equal(logs.filter((x) => x.event === 'bili_login_expired').length, 1, '一次性告警只记一条')
  assert.ok(!JSON.stringify(logs).includes('SECRET123'), '日志不得出现 cookie 原文')
  assert.ok(!JSON.stringify(logs).includes('JCT456'), '日志不得出现 bili_jct 原文')
  console.log('  凭证四态 disabled/missing/ok/expired；导出仅 {state,mid,ageDays}；-101→expired+一次性告警；日志无 cookie')
})

await test('T27 t21 整轮抓取：wbi/失败只降该通道，匿名降权不阻塞；日志守门', async () => {
  const dir = path.join(TMP, 't21-run')
  fs.mkdirSync(path.join(dir, 'bili'), { recursive: true })
  fs.writeFileSync(biliCredentialPath(dir), JSON.stringify({ cookies: { SESSDATA: 'SECRET123' }, mid: '42', savedAt: Date.now() }), 'utf8')
  const logs = []
  const client = createBiliClient({
    now: () => 5_000_000,
    sleep: async () => {},
    stateDir: dir,
    env: { QQBOT_BILI_LOGIN: '1' },
    fetchImpl: async (url) => {
      if (String(url).includes('/x/web-interface/nav')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { wbi_img: { img_url: 'https://x/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://x/4932caff0ff746eab6f01bf08b70ac45.png' } } }) }
      }
      if (String(url).includes('/x/web-interface/popular')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 0, data: { list: [{ bvid: 'BV1xx', title: '抽象标题', desc: '描述', owner: { mid: 7, name: 'UP主' }, stat: { view: 100, like: 9 }, pic: 'https://x/p.jpg' }] } }),
        }
      }
      if (String(url).includes('/x/web-interface/ranking/v2')) {
        // t54：默认先跑分区榜；这里返回空列表，避免 412 触发熔断把后面的 popular 一起挡掉。
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { list: [] } }) }
      }
      return { ok: false, status: 412, json: async () => ({}) }
    },
    log: (level, event, fields) => logs.push({ level, event, fields }),
  })
  const { items, stats } = await fetchBilibili({ client, channels: { popular: true } })
  assert.equal(items.length, 1, 'popular 通道应有 1 条')
  assert.equal(items[0].externalId, 'BV1xx')
  assert.equal(items[0].site, 'bilibili')
  const okChannels = stats.channels.filter((c) => c.ok).length
  assert.ok(okChannels >= 1)
  const failed = stats.channels.filter((c) => !c.ok)
  assert.ok(failed.length >= 1, '至少一个通道失败（412）')
  assert.ok(failed.every((c) => c.reason), '失败通道带原因')
  // 匿名（凭证不可用）时富化标记 unavailable 并降权
  const anonClient = createBiliClient({ now: () => 6_000_000, sleep: async () => {}, stateDir: path.join(TMP, 'nope'), env: {}, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ code: 0, data: {} }) }), log: () => {} })
  const enriched = await enrichBilibiliItem(items[0], { client: anonClient })
  assert.equal(enriched.enrichment.subtitle, 'unavailable')
  assert.equal(enriched.enrichment.comments, 'unavailable')
  assert.equal(enriched.downweight, 0.8, '匿名降权 0.8')
  // 日志守门：整轮日志不含 cookie 原文
  assert.ok(!JSON.stringify(logs).includes('SECRET123'), '日志不得出现 SESSDATA 原文')
  assert.ok(!JSON.stringify(logs).toLowerCase().includes('sessdata='), '日志不得出现 SESSDATA= 原文')
  console.log(`  整轮：items=${items.length}，ok 通道=${okChannels}，失败通道=${failed.length}（只降该源）；匿名富化降权 0.8；日志无 cookie`)
})


// ---------------------------------------------------------------------------
// t22 B1-S3：乐子人打分 / 随机选品 / 日报（链接行 + 幂等）
// ---------------------------------------------------------------------------

function seedDailyRow(db, i, extra = {}) {
  const now = 1_700_000_000_000
  db.prepare(`INSERT INTO digest_items
    (title, excerpt, source_url, site, kind, fetched_at, push_status, external_id, author_name, play_count, like_count)
    VALUES (?, '短摘', ?, ?, '逆天', ?, 'new', ?, ?, ?, ?)`)
    .run(extra.title ?? `标题${i}`, extra.url ?? `https://www.bilibili.com/video/BV${String(i).padStart(10, '1')}`, extra.site ?? 'bilibili', extra.fetchedAt ?? now - i * 3600_000, extra.externalId ?? `BV${String(i).padStart(10, '1')}`, extra.up ?? `UP${i}`, extra.play ?? 1000 * i, extra.like ?? 10 * i)
}

await test('T28 t22 乐子人输出解析：严格 JSON / 围栏 / 非法 → 0.5 + 模板文案（不重试）', () => {
  const ok = parseLeziReply('{"score": 0.72, "oneLiner": "企鹅也有KPI", "tags": ["联动","错位"], "copy": "企鹅今天也没批下预算"}', { title: 'x' })
  assert.equal(ok.fallback, false)
  assert.equal(ok.score, 0.72)
  assert.equal(ok.oneLiner, '企鹅也有KPI')
  assert.deepEqual(ok.tags, ['联动', '错位'])
  const fenced = parseLeziReply('```json\n{"score":0.9,"oneLiner":"a","tags":["b"],"copy":"c"}\n```', { title: 'x' })
  assert.equal(fenced.score, 0.9, '应容忍代码块围栏')
  for (const bad of ['', '不是 JSON', '{"score": 5, "copy": "x"}', '{"score": 0.4}']) {
    const r = parseLeziReply(bad, { title: '如何正确刷牙', authorName: 'UP甲' })
    assert.equal(r.fallback, true, `非法输出应兜底：${bad}`)
    assert.equal(r.score, 0.5, '兜底分数 0.5')
    assert.ok(r.copy.length <= LEZI_COPY_MAX, `兜底文案 ≤60 字，实际 ${r.copy.length}`)
  }
  // 打分调用失败（fetch 抛错）→ 同样兜底，不抛
  return scoreItemLezi({ title: 't' }, { fetchImpl: async () => { throw new Error('offline') }, persona: '预设' }).then((r) => {
    assert.equal(r.fallback, true)
    assert.equal(r.score, 0.5)
    console.log('  解析：合法 JSON 保留/围栏容忍/四类非法兜底 0.5+模板文案；fetch 抛错不重试')
  })
})

await test('T29 t22 softmax 采样可复现（seed）+ 权重语义（高分为主但不唯一）', () => {
  const rows = [{ id: 1, score: 0.9 }, { id: 2, score: 0.5 }, { id: 3, score: 0.2 }]
  const a = softmaxSample(rows, { rng: mulberry32(42) })
  const b = softmaxSample(rows, { rng: mulberry32(42) })
  assert.equal(a.id, b.id, '同 seed 必须同结果')
  const picks = new Set()
  for (let s = 1; s <= 200; s += 1) picks.add(softmaxSample(rows, { rng: mulberry32(s) }).id)
  assert.ok(picks.size >= 2, `T=0.25 下应有随机性，实际 ${[...picks].join(',')}`)
  const high = [...Array(200).keys()].filter((s) => softmaxSample(rows, { rng: mulberry32(s) }).id === 1).length
  assert.ok(high > 100, `高分项应占多数，实际 ${high}/200`)
  console.log(`  softmax：seed 可复现；200 次覆盖 ${picks.size} 个候选，最高分命中 ${high}/200`)
})

await test('T30 t22 日报：1 条/日/会话幂等 + 永不重复 + 独立链接行白名单', async () => {
  const db = openDigestDb(path.join(TMP, 't22-daily'))
  const now = 1_700_000_000_000
  for (let i = 1; i <= 8; i += 1) seedDailyRow(db, i, { fetchedAt: now - i * 3600_000 })
  const mockFetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: '{"score":0.8,"oneLiner":"有活","tags":["抽象"],"copy":"这活儿够离谱，评论区已经开演了"}' } }] }),
  })
  const first = await runDailyDigest({ db, sessionKey: 's22', now, consented: true, fetchImpl: mockFetch, persona: '预设', seed: 7 })
  assert.equal(first.skipped, false)
  assert.equal(first.reason, 'pushed')
  assert.ok(first.text.includes('【逆天】'), '日报应含【逆天】行')
  assert.ok(first.text.includes(`🔗 https://www.bilibili.com/video/BV`), 'B站条目应有独立 🔗 行')
  const urls = first.text.match(/https?:\/\/\S+/gu) || []
  assert.equal(urls.length, 1, `正文只允许 1 个链接，实际 ${urls.join(',')}`)
  assert.equal(new URL(urls[0]).host, 'www.bilibili.com', 'host 白名单')
  assert.ok(first.copy.length <= LEZI_COPY_MAX)
  // 幂等：同日再跑 → report_exists
  const second = await runDailyDigest({ db, sessionKey: 's22', now: now + 60_000, consented: true, fetchImpl: mockFetch, persona: '预设', seed: 8 })
  assert.equal(second.skipped, true)
  assert.equal(second.reason, 'report_exists')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM digest_report').get().n, 1, 'digest_report 只有 1 行')
  // 永不重复：已推标题/URL 的同分候选不得再进池
  const dupUrl = db.prepare("SELECT source_url, title FROM digest_items WHERE push_status='pushed' LIMIT 1").get()
  db.prepare(`INSERT INTO digest_items (title, excerpt, source_url, site, kind, fetched_at, push_status)
    VALUES (?, '短摘', 'https://example.invalid/another', 'tieba', '逆天', ?, 'new')`).run(dupUrl.title, now)
  const third = await runDailyDigest({ db, sessionKey: 's23', now: now + 86_400_000, consented: true, fetchImpl: mockFetch, persona: '预设', seed: 9 })
  if (!third.skipped) assert.notEqual(third.item.title, dupUrl.title, '同标题不得再被选中')
  // 链接白名单：非白名单 host 不给链接；非 bilibili 源不给链接
  assert.equal(digestLinkFor({ site: 'bilibili', sourceUrl: 'https://evil.example.com/x' }), '')
  assert.equal(digestLinkFor({ site: 'tieba', sourceUrl: 'https://www.bilibili.com/video/BV1xx' }), '')
  assert.equal(digestLinkFor({ site: 'bilibili', sourceUrl: 'https://b23.tv/abc' }), 'https://b23.tv/abc')
  db.close()
  console.log('  日报：含【逆天】+ 独立 🔗（唯一 URL，host 白名单）；同日二次 report_exists；同标题不再入选')
})

await test('T31 t22 选品惩罚：近 3 次 site/UP 重叠 ×0.6、同 site 连续 ≤2', () => {
  const rows = [
    { id: 1, site: 'bilibili', authorName: 'UP甲', tags: ['抽象'], score: 0.9 },
    { id: 2, site: 'bilibili', authorName: 'UP乙', tags: ['日常'], score: 0.8 },
    { id: 3, site: 'bilibili', authorName: 'UP丙', tags: ['论战'], score: 0.7 },
    { id: 4, site: 'bilibili', authorName: 'UP丁', tags: ['日常'], score: 0.6 },
  ]
  const out = applyDigestPenalties(rows, { recent: [{ site: 'bilibili', authorName: 'UP甲', tags: ['抽象'] }] })
  assert.equal(out.length, 2, `同 site 连续超过 2 应被丢弃，实际 ${out.map((r) => r.id).join(',')}`)
  assert.ok(Math.abs(out[0].score - 0.9 * 0.6) < 1e-9, '重叠项 ×0.6')
  assert.equal(out[0].penalized, true)
  console.log('  惩罚：重叠 ×0.6（0.54）；同 site 连续第 3 条起丢弃')
})


// ---------------------------------------------------------------------------
// t24 F1/F2：persona 路径不依赖 cwd；test-tts 汇总数（见 test-tts.mjs）
// ---------------------------------------------------------------------------

await test('T32 t24 persona 路径：基于模块目录解析 + personaDir 覆盖 + 缺失 warn 一次', () => {
  _resetLeziPersonaCache()
  const p = leziPersonaPath()
  assert.ok(path.isAbsolute(p), '默认应返回绝对路径')
  assert.ok(p.endsWith('persona' + path.sep + 'persona-lezi.txt'), '默认路径应指向 repo/persona/persona-lezi.txt，实际 ' + p)
  assert.ok(!p.includes(path.sep + 'official' + path.sep + 'persona' + path.sep), '不得落在 official/persona 下')
  // 本测试进程的 cwd 就是 official（生产桥 cwd）——非空即证明不依赖 cwd
  const persona = loadLeziPersona()
  assert.ok(persona.length > 0, `cwd=${process.cwd()} 下 persona 应非空，实际 ${persona.length} 字`)
  assert.ok(persona.includes('乐子人'), 'system 应含预设关键句')
  // personaDir 覆盖
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lezi-'))
  fs.writeFileSync(path.join(tmp, 'persona-lezi.txt'), '覆盖后的预设：乐子值判定', 'utf8')
  assert.ok(loadLeziPersona({ dir: tmp }).includes('覆盖后的预设'), 'personaDir 覆盖生效')
  // 缺失：warn 一次 + 空串兜底，不崩
  const logs = []
  const missingDir = path.join(tmp, 'nope')
  assert.equal(loadLeziPersona({ dir: missingDir, log: (lvl, ev) => logs.push(ev) }), '')
  assert.equal(loadLeziPersona({ dir: missingDir, log: (lvl, ev) => logs.push(ev) }), '')
  assert.equal(logs.filter((e) => e === 'lezi_persona_missing').length, 1, '同一路径只 warn 一次')
  assert.equal(getFilterLog().filter((x) => x.reason === 'lezi_persona_missing').length >= 1, true, '事件进 FILTER_LOG')
  fs.rmSync(tmp, { recursive: true, force: true })
  console.log(`  persona：cwd=${process.cwd()} → ${persona.length} 字；覆盖生效；缺失 warn 一次且空串兜底`)
})

await test('T33 t24 scoreItemLezi 真的发请求（mock fetch）：system 含预设 / temp .9 / max_tokens 220', async () => {
  _resetLeziPersonaCache()
  const calls = []
  const r = await scoreItemLezi({ title: '标题', authorName: 'UP', playCount: 10 }, {
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) })
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"score":0.8,"oneLiner":"x","tags":["a"],"copy":"文案"}' } }] }) }
    },
  })
  assert.equal(calls.length, 1, '必须真的调用 fetch（旧实现 persona 为空时 0 调用）')
  assert.equal(calls[0].url, 'http://127.0.0.1:8085/v1/chat/completions')
  assert.equal(calls[0].body.model, 'deepseek-flash-kb')
  assert.equal(calls[0].body.temperature, 0.9)
  assert.equal(calls[0].body.max_tokens, 220)
  assert.ok(calls[0].body.messages[0].content.includes('乐子人'), 'system 必须是预设正文')
  assert.equal(r.fallback, false)
  assert.equal(r.score, 0.8)
  console.log('  scoreItemLezi：fetch 1 次、system 含预设、temp=0.9、max_tokens=220，解析成功')
})


// t48：入库定时器 + 库存上限
await test('I1 t48 库存未满：正常抓取+打分，日志 digest_ingest_tick', async () => {
  const db = openDigestDb(path.join(TMP, 'ingest1'))
  const logs = []
  const out = await runIngestTick({
    db, source: { baishi: { ingest: { enabled: true, maxUnsent: 20 } } }, now: 1_700_000_000_000,
    log: (l, e, f) => logs.push({ e, f }),
    refresh: async () => ({ inserted: 3, fetched: 3 }), score: async () => 2,
  })
  assert.equal(out.skipped, false)
  assert.equal(out.inserted, 3)
  assert.ok(logs.some((x) => x.e === 'digest_ingest_tick'), '必须有 tick 日志')
  db.close()
  console.log('  未满：inserted=3、scored=2、日志 digest_ingest_tick')
})

await test('I2 t48 库存达上限：跳过且不抓取/不打分', async () => {
  const db = openDigestDb(path.join(TMP, 'ingest2'))
  for (let i = 0; i < 20; i += 1) {
    db.prepare("INSERT INTO digest_items (title, excerpt, source_url, site, kind, fetched_at, push_status) VALUES (?, 's', ?, 'tieba', '逆天', ?, 'new')").run(`t${i}`, `https://x/i${i}`, 1000 + i)
  }
  let refreshed = 0
  const logs = []
  const out = await runIngestTick({
    db, source: {}, now: 1_700_000_000_000, log: (l, e, f) => logs.push({ e, f }),
    refresh: async () => { refreshed += 1; return { inserted: 1 } }, score: async () => 1,
  })
  assert.equal(out.skipped, true)
  assert.equal(out.reason, 'backlog_full')
  assert.equal(refreshed, 0, '不得触发抓取')
  assert.ok(logs.some((x) => x.e === 'digest_ingest_skipped' && x.f.reason === 'backlog_full'))
  db.close()
  console.log('  满库：reason=backlog_full、refresh=0、日志 digest_ingest_skipped')
})

await test('I3 t48 配置可关 + 定时器不阻塞启动（unref/stop）', async () => {
  assert.equal(resolveIngestConfig({}).enabled, true)
  assert.equal(resolveIngestConfig({ baishi: { ingest: { enabled: false } } }).enabled, false)
  const db = openDigestDb(path.join(TMP, 'ingest3'))
  const out = await runIngestTick({ db, source: { baishi: { ingest: { enabled: false } } }, log: () => {}, refresh: async () => ({ inserted: 1 }) })
  assert.equal(out.skipped, true); assert.equal(out.reason, 'disabled')
  const started = Date.now()
  const timer = startIngestTimer({ db, source: { baishi: { ingest: { enabled: true, firstDelayMs: 60000, intervalMs: 3600000 } } }, log: () => {} })
  assert.ok(Date.now() - started < 100, '启动不阻塞')
  timer.stop()
  db.close()
  console.log('  配置可关；startIngestTimer 立即返回并可 stop')
})


// t49：手动拉取（/digest）
await test('P1 t49 库存空：pullDigest 回 skipped/empty，不写状态', async () => {
  const db = openDigestDb(path.join(TMP, 'pull1'))
  const out = await pullDigest({ db, sessionKey: 's1', now: 1_700_000_000_000, log: () => {} })
  assert.equal(out.skipped, true)
  assert.equal(out.reason, 'empty')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM digest_items WHERE push_status='pushed'").get().n, 0)
  db.close()
  console.log('  空库存：skipped/empty，零推送')
})

await test('P2 t49 有库存：选 1 条、标 pushed、写 digest_report；第二次不重复', async () => {
  const db = openDigestDb(path.join(TMP, 'pull2'))
  seed(db, 3, { prefix: 'PULL' })
  const first = await pullDigest({ db, sessionKey: 's2', now: 1_700_000_000_000, log: () => {} })
  assert.equal(first.skipped, false)
  assert.ok(first.text.includes('【逆天】'))
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM digest_items WHERE push_status='pushed'").get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM digest_pushed_fp').get().n >= 1, true)
  const second = await pullDigest({ db, sessionKey: 's2b', now: 1_700_000_001_000, log: () => {} })
  if (!second.skipped) assert.notEqual(second.item.title, first.item.title, '第二次不得推同一条')
  db.close()
  console.log('  有库存：选 1 条并标 pushed/写指纹；第二次不重复')
})

await test('P3 t49 自动路径默认关：resolveReportConfig({}).auto === false', () => {
  assert.equal(resolveReportConfig({}).auto, false)
  assert.equal(resolveReportConfig({ baishi: { report: { auto: true } } }).auto, true)
  console.log('  report.auto 默认 false（不再自动日报）')
})


// t53：同视频只入库一条
await test('Q1 t53 标题清洗 + URL 归一化', () => {
  assert.equal(normalizeBiliTitle('<em class="keyword">抽象</em>标题 &amp; 梗'), '抽象标题 & 梗')
  assert.equal(normalizeBiliTitle('  <em>高亮</em>  多余   空白  '), '高亮 多余 空白')
  assert.equal(canonicalBiliVideoUrl('BV1xx411c7mD'), 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(canonicalBiliVideoUrl('', 'https://www.bilibili.com/video/BV1yy411c7mE?share_source=copy&vd_source=1'), 'https://www.bilibili.com/video/BV1yy411c7mE')
  assert.equal(canonicalBiliVideoUrl('', 'https://b23.tv/abc?x=1'), 'https://b23.tv/abc')
  console.log('  清洗：<em>与实体去掉；URL 去 query、保留 video/<bvid>')
})

await test('Q2 t53 同一 bvid 多通道 → 只保留 1 条（且标题已清洗）', async () => {
  const entry = { bvid: 'BV1xx411c7mD', title: '<em class="keyword">抽象</em>标题', desc: 'd', owner: { name: 'UP' }, stat: { view: 10, like: 1 }, pic: 'https://x/p.jpg' }
  const client = {
    request: async () => ({ ok: true, data: { list: [entry], result: [entry] } }),
    isCircuitOpen: () => false,
    snapshot: () => ({ requests: 1 }),
    credential: () => ({ state: 'disabled' }),
  }
  const { items } = await fetchBilibili({ client, channels: { popular: true } })
  assert.equal(items.length, 1, `同 bvid 应只 1 条，实际 ${items.length}`)
  assert.equal(items[0].externalId, 'BV1xx411c7mD')
  assert.equal(items[0].title, '抽象标题')
  assert.equal(items[0].sourceUrl, 'https://www.bilibili.com/video/BV1xx411c7mD')
  console.log('  去重：popular/ranking 同 bvid → items=1，标题/URL 已规范化')
})


// t54：分区榜取材
await test('R1 t54 通道配置默认与覆盖', () => {
  const d = resolveBiliChannels({})
  assert.deepEqual(d.rankingRids, [1, 119, 36, 5])
  assert.equal(d.search, true)
  assert.equal(d.popular, false)
  assert.equal(d.feed, false)
  const c = resolveBiliChannels({ baishi: { bili: { channels: { rankingRids: [119, 119, 0, 'x', 5], search: false, popular: true } } } })
  assert.deepEqual(c.rankingRids, [119, 5], '去重 + 过滤非法 rid')
  assert.equal(c.search, false)
  assert.equal(c.popular, true)
  console.log('  配置：默认 1/119/36/5（资讯区无排行榜，用知识区替代）、search 开、popular/feed 关；非去重与非法值被过滤')
})

await test('R2 t54 分区榜路径与计划（popular 默认不进计划）', () => {
  const ch = buildRankingChannel(119)
  assert.equal(ch.path, '/x/web-interface/ranking/v2')
  assert.deepEqual(ch.params, { rid: 119, type: 'all' })
  assert.deepEqual(ch.pick({ list: [1, 2] }), [1, 2])
  const plan = buildBiliChannelPlan(resolveBiliChannels({}))
  assert.equal(plan.length, 4, '默认 4 个分区榜')
  assert.deepEqual(plan.map((p) => p.params.rid), [1, 119, 36, 5])
  const withPopular = buildBiliChannelPlan(resolveBiliChannels({ baishi: { bili: { channels: { popular: true } } } }))
  assert.equal(withPopular.length, 5, 'popular 开启后 5 个')
  console.log('  计划：默认 4 区间榜（rid 顺序正确）；popular 开 → 5')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) {
  console.log('结果：FAIL')
  process.exitCode = 1
} else {
  console.log('结果：PASS')
}