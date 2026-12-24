#!/usr/bin/env node
// QQ 官方机器人 · 表情/附件理解模块离线自测。
// 运行：node official\test-emoji.mjs
// 覆盖：Unicode emoji（ZWJ/肤色/旗帜/裸符号）、QQ 文本表情码、去重计数、情绪归类、
//       提示行生成/截断、attachments 各类型、scope=off/cloud/all 行为、注入位置、CLI。
// 原则：不联网、不发 QQ 消息、不启停进程、不写生产 state。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  EMOJI_COVERAGE,
  EMOJI_MOODS,
  MAX_EMOJI_HINT_CHARS,
  QQ_FACE_CODES,
  buildEmojiHint,
  describeEmoji,
  detectAttachments,
  detectEmoji,
  emojiSignature,
  injectEmojiHint,
  shouldInjectEmojiHint,
  shouldSkipEmojiHint,
} from './emoji.mjs'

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
    for (const line of message.split('\n').slice(0, 8)) console.log(`     ${line}`)
  }
}

function runBridge(args) {
  return spawnSync(process.execPath, [BRIDGE, ...args], {
    cwd: HERE,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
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

// ---------------------------------------------------------------------------
// 1. Unicode emoji 检测
// ---------------------------------------------------------------------------

await test('基础 Unicode emoji：😭😭👍 检测为 3 个 emoji、4 次出现', () => {
  const result = detectEmoji('好耶😭😭👍[doge]')
  assert.equal(result.total, 4)
  assert.equal(result.unicodeCount, 3)
  assert.equal(result.codeCount, 1)
  const cry = result.hits.find((hit) => hit.text === '😭')
  assert.equal(cry.count, 2)
  assert.equal(cry.kind, 'unicode')
})

await test('同一种 emoji 去重计数：😭😭😭 只留 1 条、count=3', () => {
  const result = detectEmoji('😭😭😭')
  assert.equal(result.hits.length, 1)
  assert.equal(result.hits[0].count, 3)
  assert.equal(result.total, 3)
})

await test('ZWJ 家庭表情 👨‍👩‍👧‍👦 整段算 1 个，不拆成 4 个', () => {
  const result = detectEmoji('一家人👨‍👩‍👧‍👦')
  assert.equal(result.total, 1)
  assert.equal(result.hits[0].text, '👨‍👩‍👧‍👦')
  assert.ok([...result.hits[0].text].length > 4)
})

await test('肤色修饰 👍🏽 算 1 个，情绪归到「赞」', () => {
  const result = detectEmoji('👍🏽')
  assert.equal(result.total, 1)
  assert.equal(result.hits[0].text, '👍🏽')
  assert.ok(result.hits[0].moods.includes('praise'))
})

await test('国旗 🇨🇳 算 1 个，情绪归到「问候」', () => {
  const result = detectEmoji('🇨🇳')
  assert.equal(result.total, 1)
  assert.equal(result.hits[0].text, '🇨🇳')
  assert.deepEqual(result.hits[0].moods, ['greeting'])
})

await test('❤️ 与不带 VS16 的裸 ❤ 都能检测到', () => {
  const withVs = detectEmoji('❤️')
  const bare = detectEmoji('❤')
  assert.equal(withVs.total, 1)
  assert.equal(bare.total, 1)
  assert.ok(withVs.hits[0].moods.includes('intimate'))
  assert.ok(bare.hits[0].moods.includes('intimate'))
})

await test('需求点名的 12 个常见符号全部命中且各算 1 个', () => {
  const text = '❤️👍🔥😭😂🤔🙏✨💔😅😡🥺'
  const result = detectEmoji(text)
  assert.equal(result.total, 12)
  const hits = result.hits.map((hit) => hit.text)
  for (const symbol of ['❤️', '👍', '🔥', '😭', '😂', '🤔', '🙏', '✨', '💔', '😅', '😡', '🥺']) {
    assert.ok(hits.includes(symbol), `缺少 ${symbol}`)
  }
})

await test('中英混排只挑 emoji，不误伤普通文字', () => {
  const result = detectEmoji('lol 笑死 😂 ok [doge] 收工')
  assert.equal(result.total, 2)
  assert.deepEqual(result.hits.map((hit) => hit.text), ['😂', '[doge]'])
})

await test('无表情纯文本：total=0、hint 为空串', () => {
  const result = detectEmoji('今天天气不错，出门走走')
  assert.equal(result.total, 0)
  assert.equal(result.empty, true)
  assert.equal(buildEmojiHint({ text: '今天天气不错，出门走走' }), '')
})

await test('组合键帽 1️⃣ 整段算 1 个，不重复计数', () => {
  const result = detectEmoji('第一1️⃣')
  assert.equal(result.total, 1)
  assert.equal(result.hits[0].count, 1)
})

await test('情绪聚合去重计数：😭😭👍 → 难过×2、赞×1', () => {
  const result = detectEmoji('😭😭👍')
  assert.equal(result.moods['难过'], 2)
  assert.equal(result.moods['赞'], 1)
})

// ---------------------------------------------------------------------------
// 2. QQ 文本表情码
// ---------------------------------------------------------------------------

await test('QQ 表情码 [doge] 归为 code，情绪「调侃」', () => {
  const result = detectEmoji('这波[doge]')
  assert.equal(result.codeCount, 1)
  assert.equal(result.hits[0].kind, 'code')
  assert.equal(result.hits[0].text, '[doge]')
  assert.deepEqual(result.hits[0].moods, ['mock'])
})

await test('QQ 表情码 [微笑] 情绪「开心」', () => {
  const result = detectEmoji('[微笑] 早上好')
  assert.equal(result.total, 1)
  assert.deepEqual(result.hits[0].moods, ['happy'])
})

await test('QQ 表情码大小写不敏感：[DOGE] 同样识别为调侃', () => {
  const result = detectEmoji('[DOGE]')
  assert.equal(result.total, 1)
  assert.deepEqual(result.hits[0].moods, ['mock'])
})

await test('未收录的方括号（[图片]/[文件]）不当作表情码', () => {
  const result = detectEmoji('[图片] [文件] [链接]')
  assert.equal(result.total, 0)
})

await test('表情码在文末：describeEmoji 用「文末还跟了一个」', () => {
  const desc = describeEmoji(detectEmoji('好耶[doge]').hits)
  assert.ok(desc.includes('文末还跟了一个 [doge]（调侃）'), desc)
})

await test('表情码在句中：describeEmoji 不写「文末」', () => {
  const desc = describeEmoji(detectEmoji('[doge] 这合理吗').hits)
  assert.ok(desc.includes('[doge]（调侃）'))
  assert.ok(!desc.includes('文末'))
})

await test('表情码覆盖数量在 60~120 个之间（需求区间）', () => {
  assert.ok(QQ_FACE_CODES.length >= 60, `仅 ${QQ_FACE_CODES.length} 个`)
  assert.ok(QQ_FACE_CODES.length <= 120, `多达 ${QQ_FACE_CODES.length} 个`)
  assert.equal(EMOJI_COVERAGE.qqCodes, QQ_FACE_CODES.length)
})

await test('Unicode 码表覆盖 >=100 个键', () => {
  assert.ok(Object.keys(EMOJI_MOODS).length >= 100)
  assert.ok(EMOJI_COVERAGE.unicode >= 100)
})

// ---------------------------------------------------------------------------
// 3. 提示行
// ---------------------------------------------------------------------------

await test('describeEmoji 输出：😭×2（难过）、👍（赞）；文末还跟了一个 [doge]（调侃）', () => {
  const desc = describeEmoji(detectEmoji('好耶😭😭👍[doge]').hits)
  assert.equal(desc, '😭×2（难过）、👍（赞）；文末还跟了一个 [doge]（调侃）')
})

await test('buildEmojiHint 输出与需求示例逐字一致', () => {
  const hint = buildEmojiHint({ text: '好耶😭😭👍[doge]' })
  assert.equal(
    hint,
    '【表情线索】老大这条消息带了：😭×2（难过）、👍（赞）；文末还跟了一个 [doge]（调侃）。请顺着这个情绪回，别只当没看见。',
  )
})

await test('提示行默认不超过 200 字', () => {
  const text = '😀😃😄😁😆😅😂🤣😊😇🙂😉😌😍🥰😘😋😛😝😜🤪😎🤩🥳😏😺🐶👋👍🔥✨💯🎉😮😯😲😳🤯😱🙀😢😭💔🥺🤗🙏😤😠😡🤬👿💢💥'
  const hint = buildEmojiHint({ text })
  assert.ok([...hint].length <= MAX_EMOJI_HINT_CHARS, `实际 ${[...hint].length} 字`)
})

await test('maxLen=60 时截断到 60 字并以省略号结尾', () => {
  const text = '😀😃😄😁😆😅😂🤣😊😇🙂😉😌😍🥰😘😋😛😝😜🤪😎🤩🥳😏😺🐶👋👍🔥✨💯🎉'
  const hint = buildEmojiHint({ text, maxLen: 60 })
  assert.equal([...hint].length, 60)
  assert.equal(hint.at(-1), '…')
})

await test('maxLen=500 也不能突破 200 字硬上限', () => {
  const text = '😀😃😄😁😆😅😂🤣😊😇🙂😉😌😍🥰😘😋😛😝😜🤪😎🤩🥳😏😺🐶👋👍🔥✨💯🎉😮😯😲😳🤯😱🙀😢😭💔🥺🤗🙏😤😠😡🤬👿💢💥'
  const hint = buildEmojiHint({ text, maxLen: 500 })
  assert.ok([...hint].length <= MAX_EMOJI_HINT_CHARS)
})

// ---------------------------------------------------------------------------
// 4. 附件（只能“知道有”）
// ---------------------------------------------------------------------------

await test('detectAttachments 解析 image/file/audio/video/other 五类', () => {
  const info = detectAttachments([
    { content_type: 'image/png', filename: 'a.png' },
    { content_type: 'file', filename: 'b.docx' },
    { content_type: 'audio/amr' },
    { content_type: 'video/mp4' },
    { content_type: 'application/zip' },
  ])
  assert.equal(info.total, 5)
  assert.deepEqual(info.counts, { image: 1, file: 1, audio: 1, video: 1, other: 1 })
  assert.equal(info.hasImage, true)
})

await test('detectAttachments 空值/非数组安全返回 0', () => {
  assert.equal(detectAttachments(undefined).total, 0)
  assert.equal(detectAttachments(null).total, 0)
  assert.equal(detectAttachments([]).empty, true)
})

await test('纯图片：提示行只说“看不到画面内容”', () => {
  const hint = buildEmojiHint({ text: '看看这个', attachments: [{ content_type: 'image/jpeg' }] })
  assert.ok(hint.startsWith('【附件线索】'))
  assert.ok(hint.includes('1 张图片/表情包'))
  assert.ok(hint.includes('看不到画面内容'))
  assert.ok(hint.includes('不要假装看见了细节'))
  assert.ok(!hint.includes('【表情线索】'))
})

await test('file/audio/video 各自给一句“看不到内容”的提示', () => {
  const hint = buildEmojiHint({
    text: '',
    attachments: [
      { content_type: 'file' },
      { content_type: 'audio/amr' },
      { content_type: 'video/mp4' },
    ],
  })
  assert.ok(hint.includes('1 个文件'))
  assert.ok(hint.includes('打不开，看不到内容'))
  assert.ok(hint.includes('1 段语音'))
  assert.ok(hint.includes('听不到声音'))
  assert.ok(hint.includes('1 段视频'))
  assert.ok(hint.includes('看不了画面'))
})

await test('表情 + 图片：表情线索在前，附件提示以「另外」追加', () => {
  const hint = buildEmojiHint({
    text: '好耶😭',
    attachments: [{ content_type: 'image/png' }],
  })
  assert.ok(hint.startsWith('【表情线索】'))
  assert.ok(hint.includes('另外老大发了 1 张图片/表情包'))
})

await test('多张图片按数量提示（2 张）', () => {
  const hint = buildEmojiHint({
    text: '',
    attachments: [{ content_type: 'image/png' }, { content_type: 'image/gif' }],
  })
  assert.ok(hint.includes('2 张图片/表情包'))
})

await test('附件提示同样不超过 200 字', () => {
  const hint = buildEmojiHint({
    text: '😭😭😭',
    attachments: Array.from({ length: 9 }, (_, i) => ({
      content_type: i % 2 === 0 ? 'image/png' : 'file',
    })),
  })
  assert.ok([...hint].length <= MAX_EMOJI_HINT_CHARS)
})

// ---------------------------------------------------------------------------
// 5. scope 作用范围
// ---------------------------------------------------------------------------

await test('scope=off：任何路线都不注入', () => {
  const decision = shouldInjectEmojiHint({
    emoji: { enabled: true, scope: 'off' },
    routeName: 'cloud',
    baseURL: 'http://127.0.0.1:8083/v1',
  })
  assert.equal(decision.applies, false)
  assert.equal(decision.reason, 'scope_off')
})

await test('scope=cloud + 云端路线：注入', () => {
  const decision = shouldInjectEmojiHint({
    emoji: { enabled: true, scope: 'cloud' },
    routeName: 'cloud',
    baseURL: 'http://127.0.0.1:8083/v1',
  })
  assert.equal(decision.applies, true)
  assert.equal(decision.reason, 'cloud_route')
})

await test('scope=cloud + 配置主路线 8083（routeName=config/local）：按 baseURL 命中', () => {
  const decision = shouldInjectEmojiHint({
    emoji: { enabled: true, scope: 'cloud' },
    routeName: 'local',
    baseURL: 'http://127.0.0.1:8083/v1',
  })
  assert.equal(decision.applies, true)
})

await test('scope=cloud + 本地 8081 路线：不注入', () => {
  const decision = shouldInjectEmojiHint({
    emoji: { enabled: true, scope: 'cloud' },
    routeName: 'local',
    baseURL: 'http://127.0.0.1:8081/v1',
  })
  assert.equal(decision.applies, false)
  assert.equal(decision.reason, 'not_cloud_route')
})

await test('scope=all：本地 8081 也注入', () => {
  const decision = shouldInjectEmojiHint({
    emoji: { enabled: true, scope: 'all' },
    routeName: 'local',
    baseURL: 'http://127.0.0.1:8081/v1',
  })
  assert.equal(decision.applies, true)
  assert.equal(decision.reason, 'scope_all')
})

await test('enabled=false：即使 scope=all 也不注入', () => {
  const decision = shouldInjectEmojiHint({
    emoji: { enabled: false, scope: 'all' },
    routeName: 'cloud',
    baseURL: 'http://127.0.0.1:8083/v1',
  })
  assert.equal(decision.applies, false)
  assert.equal(decision.reason, 'disabled')
})

await test('缺少 emoji 配置段：默认不注入（失败即关）', () => {
  const decision = shouldInjectEmojiHint({ routeName: 'cloud', baseURL: 'http://127.0.0.1:8083/v1' })
  assert.equal(decision.applies, false)
  assert.equal(decision.enabled, false)
})

await test('未知 scope：不注入并标记 unknown_scope', () => {
  const decision = shouldInjectEmojiHint({
    emoji: { enabled: true, scope: 'local' },
    routeName: 'local',
    baseURL: 'http://127.0.0.1:8081/v1',
  })
  assert.equal(decision.applies, false)
  assert.equal(decision.reason, 'unknown_scope')
})

// ---------------------------------------------------------------------------
// 6. 注入位置 / 去重签名
// ---------------------------------------------------------------------------

function sampleMessages(userText = '你好😭') {
  return [
    {
      role: 'user',
      content: `【身份设定（必须遵守）】\n大肥鱼人设\n\n【硬性要求】\n1) 每句以本鱼开头；\n【示范】用户：你是谁 → 本鱼大肥鱼。\n\n用户：${userText}`,
    },
  ]
}

await test('injectEmojiHint 插在人设/硬性要求之后、用户原话之前', () => {
  const messages = injectEmojiHint(sampleMessages('你好😭'), '【表情线索】测试提示')
  const content = messages[0].content
  assert.ok(content.includes('【硬性要求】'))
  assert.ok(content.indexOf('【表情线索】测试提示') > content.indexOf('【硬性要求】'))
  assert.ok(content.endsWith('用户：你好😭'))
  assert.ok(content.includes('【表情线索】测试提示\n\n用户：你好😭'))
})

await test('injectEmojiHint 不修改原 messages 数组（纯函数）', () => {
  const messages = sampleMessages('你好😭')
  const before = JSON.stringify(messages)
  injectEmojiHint(messages, '【表情线索】测试提示')
  assert.equal(JSON.stringify(messages), before)
})

await test('injectEmojiHint 重复调用幂等，不会插两条', () => {
  const once = injectEmojiHint(sampleMessages('你好😭'), '【表情线索】测试提示')
  const twice = injectEmojiHint(once, '【表情线索】测试提示')
  assert.equal(twice[0].content, once[0].content)
})

await test('injectEmojiHint 找不到「用户：」行时原样返回', () => {
  const messages = [{ role: 'user', content: '没有人设前缀的普通消息' }]
  const result = injectEmojiHint(messages, '【表情线索】测试提示')
  assert.equal(result[0].content, '没有人设前缀的普通消息')
})

await test('去重签名：同样表情不同文字 → 相同签名', () => {
  const left = emojiSignature({ text: '😭😭 好惨' })
  const right = emojiSignature({ text: '呜呜😭😭' })
  assert.equal(left, right)
  assert.notEqual(left, '')
})

await test('去重签名：同种表情次数不同 → 仍视为同一组（防连续啰嗦）', () => {
  assert.equal(emojiSignature({ text: '😭' }), emojiSignature({ text: '😭😭' }))
})

await test('去重签名：不同表情集合 → 签名不同', () => {
  assert.notEqual(emojiSignature({ text: '😭' }), emojiSignature({ text: '😡' }))
})

await test('去重签名：无表情无附件 → 空串', () => {
  assert.equal(emojiSignature({ text: '今天吃什么' }), '')
  assert.equal(emojiSignature({ text: '', attachments: [] }), '')
})

await test('去重签名：同样文案但附件类型不同 → 签名不同', () => {
  const none = emojiSignature({ text: '看' })
  const image = emojiSignature({ text: '看', attachments: [{ content_type: 'image/png' }] })
  const file = emojiSignature({ text: '看', attachments: [{ content_type: 'file' }] })
  assert.notEqual(none, image)
  assert.notEqual(image, file)
})

await test('去重判断：连续相同签名跳过、首条不跳、不同签名不跳', () => {
  const first = emojiSignature({ text: '😭😭' })
  const second = emojiSignature({ text: '呜呜😭' })
  assert.equal(shouldSkipEmojiHint('', first), false)
  assert.equal(shouldSkipEmojiHint(first, second), true)
  assert.equal(shouldSkipEmojiHint(first, emojiSignature({ text: '👍' })), false)
})

// ---------------------------------------------------------------------------
// 7. CLI（离线，不联网）
// ---------------------------------------------------------------------------

await test('CLI --emoji-test 退出 0，输出 JSON 且提示行正确', () => {
  const result = runBridge(['--emoji-test', '好耶😭😭👍[doge]'])
  const output = parseBridgeJson(result, '--emoji-test')
  assert.equal(output.cli, 'emoji-test')
  assert.equal(output.detection.total, 4)
  assert.ok(output.hint.includes('😭×2（难过）'))
  assert.ok(output.hint.includes('文末还跟了一个 [doge]（调侃）'))
})

await test('CLI --emoji-test --route cloud/local：云端注入、本地不注入', () => {
  const cloud = parseBridgeJson(runBridge(['--emoji-test', '好耶😭😭[doge]', '--route', 'cloud']), 'cloud')
  const local = parseBridgeJson(runBridge(['--emoji-test', '好耶😭😭[doge]', '--route', 'local']), 'local')
  assert.equal(cloud.routes.cloud.applies, true)
  assert.equal(cloud.routes.cloud.injected, true)
  assert.equal(cloud.routes.cloud.lastUserHasHint, true)
  assert.equal(cloud.routes.local.applies, false)
  assert.equal(local.routes.local.injected, false)
  assert.equal(local.routes.local.lastUserHasHint, false)
})

await test('CLI --emoji-test --attach image/png：带图片提示且仍不联网', () => {
  const result = runBridge(['--emoji-test', '看看这个', '--attach', 'image/png'])
  const output = parseBridgeJson(result, '--emoji-test --attach')
  assert.equal(output.attachments.counts.image, 1)
  assert.ok(output.hint.includes('1 张图片/表情包'))
  assert.ok(output.hint.includes('看不到画面内容'))
})

await test('CLI --emoji-test 纯文本：hint 为空串、退出 0', () => {
  const output = parseBridgeJson(runBridge(['--emoji-test', '今天天气不错']), '--emoji-test 纯文本')
  assert.equal(output.detection.total, 0)
  assert.equal(output.hint, '')
})

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

console.log('')
console.log(`合计 ${caseNo} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) process.exit(1)
