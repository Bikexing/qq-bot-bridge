#!/usr/bin/env node
// QQ 官方机器人 · v0.3.10 机器人互搏防护自测（默认不回复其他机器人）
// 运行：node official\test-botguard.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖：author.bot 标记 / is_bot 变体 / openid 黑名单 / 昵称样式词（大小写不敏感）
//       人类放行 / ignoreBots=false 关闭放行 / 关闭后平台标记仍拦 / 缺省样式词 / 空对象不抛错

import assert from 'node:assert/strict'

import { botAuthorReason, resolveGroupSettings } from './bridge.mjs'

let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${passed + failed} ${name}`)
  } catch (error) {
    failed += 1
    failures.push({ name, error })
    console.log(`FAIL ${passed + failed} ${name} → ${error?.message ?? error}`)
  }
}

const baseSettings = resolveGroupSettings({
  allowGroups: true,
  allowedGroupIds: [],
  ignoreBotOpenIds: ['BOT_OPENID_1'],
  ignoreBotNamePatterns: ['机器人', '小助手', 'Bot'],
})

await test('author.bot=true → 命中 flag', async () => {
  assert.equal(botAuthorReason({ bot: true, username: '随便' }, baseSettings), 'flag')
})

await test('author.is_bot=true → 命中 flag', async () => {
  assert.equal(botAuthorReason({ is_bot: true }, baseSettings), 'flag')
})

await test('author.isBot=true → 命中 flag', async () => {
  assert.equal(botAuthorReason({ isBot: true }, baseSettings), 'flag')
})

await test('openid 在黑名单 → 命中 openid', async () => {
  assert.equal(botAuthorReason({ member_openid: 'BOT_OPENID_1', username: '人类名字' }, baseSettings), 'openid')
})

await test('昵称含「机器人」→ 命中 name:*', async () => {
  const reason = botAuthorReason({ member_openid: 'X', username: '小助手机器人' }, baseSettings)
  assert.ok(reason.startsWith('name:'), `期望 name:...，实际 ${reason}`)
})

await test('昵称大小写不敏感（MyBOT → Bot）', async () => {
  const reason = botAuthorReason({ username: 'MyBOT' }, baseSettings)
  assert.ok(reason.startsWith('name:'), `期望 name:...，实际 ${reason}`)
})

await test('普通人类（无标记/不在黑名单/名字无样式词）→ 放行', async () => {
  assert.equal(botAuthorReason({ member_openid: 'HUMAN_1', username: '张三' }, baseSettings), '')
})

await test('ignoreBots=false → 昵称与黑名单都放行', async () => {
  const off = resolveGroupSettings({ allowGroups: true, ignoreBots: false })
  assert.equal(botAuthorReason({ member_openid: 'BOT_OPENID_1', username: '小助手机器人' }, off), '')
})

await test('ignoreBots=false 但 author.bot=true 仍拦（平台标记优先）', async () => {
  const off = resolveGroupSettings({ allowGroups: true, ignoreBots: false })
  assert.equal(botAuthorReason({ bot: true }, off), 'flag')
})

await test('缺省配置 → 使用内置样式词', async () => {
  const dflt = resolveGroupSettings({ allowGroups: true })
  assert.ok(Array.isArray(dflt.ignoreBotNamePatterns) && dflt.ignoreBotNamePatterns.length > 0, '默认样式词不应为空')
  const reason = botAuthorReason({ username: '某助手Bot' }, dflt)
  assert.ok(reason.startsWith('name:'), `期望命中默认样式，实际 ${reason}`)
})

await test('空 author / undefined → 放行且不抛错', async () => {
  assert.equal(botAuthorReason(undefined, baseSettings), '')
  assert.equal(botAuthorReason({}, baseSettings), '')
  assert.equal(botAuthorReason(null, null), '')
})

console.log('')
console.log(`结果：${passed} 通过 / ${failed} 失败 / 共 ${passed + failed} 条`)
if (failed > 0) {
  for (const item of failures) console.log(`  - ${item.name}: ${item.error?.message ?? item.error}`)
}
process.exit(failed === 0 ? 0 : 1)
