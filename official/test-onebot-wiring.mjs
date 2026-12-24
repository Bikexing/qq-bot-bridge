#!/usr/bin/env node
// test-onebot-wiring.mjs — t66：bridge 侧 OneBot 接线断言（官方路径零变化的静态契约）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(HERE, 'bridge.mjs'), 'utf8')

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('PASS ' + name) } catch (e) { failed += 1; console.log('FAIL ' + name); console.log('  ' + (e?.message ?? e)) }
}

await test('W1 传输层已导入且 oneBotApi/sender 均在 runService 内', () => {
  assert.ok(src.includes("from './onebot-transport.mjs'"), '必须导入 onebot-transport')
  const apiIdx = src.indexOf('const oneBotApi =')
  const senderIdx = src.indexOf('const sender = oneBotApi || api')
  assert.ok(apiIdx > 0, 'oneBotApi 存在')
  assert.ok(senderIdx > apiIdx, 'sender 定义在 oneBotApi 之后')
  assert.ok(src.includes("log('info', 'onebot_send_ok'"), '成功日志')
  assert.ok(src.includes("log('warn', 'onebot_send_failed'"), '失败日志')
  console.log('  oneBotApi → sender；onebot_send_ok/failed 日志齐备')
})

await test('W2 私聊/群发送点已统一走 sender（官方 api 对象未被改写）', () => {
  const senderIdx = src.indexOf('const sender = oneBotApi || api')
  const after = src.slice(senderIdx)
  const senderC2C = (after.match(/sender\.sendC2C\(/gu) || []).length
  assert.ok(senderC2C >= 10, `sender.sendC2C 至少 10 处，实际 ${senderC2C}`)
  const leftover = (after.match(/[^.\w]api\.sendC2C\(/gu) || []).length
  assert.equal(leftover, 0, 'runService 内不应残留 api.sendC2C')
  assert.ok(!src.includes('api.sendC2C = '), '不得改写官方 api 对象')
  console.log(`  sender.sendC2C ${senderC2C} 处；无残留、未改写 api`)
})

await test('W3 群文本与图片在 onebot 模式走垫片（函数入口分支）', () => {
  const sg = src.indexOf('async function sendGroupMessage(groupOpenid, content, msgId, msgSeq) {')
  assert.ok(sg > 0)
  assert.ok(src.slice(sg, sg + 400).includes('oneBotApi.sendText({ channel: \'group\''), 'sendGroupMessage 有 onebot 分支')
  const sd = src.indexOf('async function sendDigestImage({ channel, targetId, filePath, msgId, msgSeq }) {')
  assert.ok(sd > 0)
  assert.ok(src.slice(sd, sd + 500).includes('oneBotApi.sendImage'), 'sendDigestImage 有 onebot 分支')
  console.log('  群文本 / 图片两条入口都有 onebot 分支')
})

await test('W4 main 短路在 hasCredentials 之前；getToken 有 onebot 短路', () => {
  const mainIdx = src.indexOf("console.log(JSON.stringify({ event: 'onebot_mode_start'")
  const hcIdx = src.indexOf('if (!hasCredentials(source)) {', src.indexOf('async function main()'))
  assert.ok(mainIdx > 0, 'main 短路存在')
  assert.ok(mainIdx < hcIdx, '短路必须在 hasCredentials 之前')
  assert.ok(src.includes("if (oneBotCfg) return 'onebot'"), 'getToken 短路存在')
  const gtIdx = src.indexOf("if (oneBotCfg) return 'onebot'")
  const fnIdx = src.indexOf('const getToken = async (options = {}) => {')
  assert.ok(gtIdx > fnIdx, '短路位于 getToken 函数体内')
  console.log('  main 短路 < hasCredentials；getToken 内 onebot 短路')
})

await test('W5 官方路径未变：fullMessage/recall/msg_seq 语义函数仍在', () => {
  for (const k of ['isSyntheticProactiveMsgId', 'buildC2CBody', 'nextMsgSeq']) {
    assert.ok(src.includes(k), `缺少 ${k}`)
  }
  assert.ok(src.includes('ROBOT1.0_'), '官方 msg_id 前缀仍存在')
  console.log('  官方语义符号完整')
})

console.log('')
console.log('合计 ' + (passed + failed) + ' 条：通过 ' + passed + '，失败 ' + failed)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
