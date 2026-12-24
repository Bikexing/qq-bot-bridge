#!/usr/bin/env node
// test-announce.mjs — t31 更新公告机制离线测试（不联网、不发真实消息、不写生产 state）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const {
  buildAnnounceText, listAnnounceGroupKeys, readAnnounceState, runAnnounce,
  announceStatePath, shouldAnnounce,
} = await import('./announce.mjs')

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
    console.log(`  ${error?.message ?? error}`)
  }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'announce-test-'))
const GROUP_DIR = path.join(TMP, 'groupmem')
fs.mkdirSync(GROUP_DIR, { recursive: true })
for (const name of ['50FF44CECBBF0A02F7A5B10DA4CC6353.json', 'A4840141F7D46AD3AB59FFA35F9252BF.json', 'bad name!.json', 'x.txt']) {
  fs.writeFileSync(path.join(GROUP_DIR, name), '{}', 'utf8')
}

await test('A1 文案模板：标题行 + 顿号连接 + 句号，不含文件名/具体改动', () => {
  const text = buildAnnounceText({ version: '0.8.0', items: ['性能优化', '人设优化', '数据库查询优化', '语音识别升级'] })
  assert.equal(text, '【更新公告】版本 0.8.0\n本次更新：性能优化、人设优化、数据库查询优化、语音识别升级。')
  assert.ok(!text.includes('.mjs'), '不得出现文件名')
  assert.equal(buildAnnounceText({ version: '0.8.0', items: [] }), '【更新公告】版本 0.8.0\n本次更新：。')
  console.log('  文案：标题+顿号+句号；无文件名')
})

await test('A2 群枚举：只认合法 key（非法名与 .txt 排除）', () => {
  const keys = listAnnounceGroupKeys(GROUP_DIR)
  assert.deepEqual(keys, ['50FF44CECBBF0A02F7A5B10DA4CC6353', 'A4840141F7D46AD3AB59FFA35F9252BF'].sort())
  assert.deepEqual(listAnnounceGroupKeys(path.join(TMP, 'nope')), [], '目录不存在 → 空')
  console.log(`  群枚举：${keys.length} 个合法 key（非法名/txt 已排除）`)
})

await test('A3 幂等：同版本第二次不发；已发版本落盘', async () => {
  const stateDir = path.join(TMP, 'state1')
  const calls = []
  const senders = { c2c: async (id) => calls.push(`c2c:${id}`), group: async (id) => calls.push(`group:${id}`) }
  const first = await runAnnounce({ version: '0.8.0', items: ['性能优化'], stateDir, groupDir: GROUP_DIR, ownerOpenid: 'OWNER1', senders, delayMs: 0, sleep: async () => {} })
  assert.equal(first.skipped, false)
  assert.equal(calls.length, 3, `1 个 owner + 2 个群，实际 ${calls.join(',')}`)
  const state = readAnnounceState(stateDir)
  assert.equal(state.version, '0.8.0')
  const second = await runAnnounce({ version: '0.8.0', items: ['性能优化'], stateDir, groupDir: GROUP_DIR, ownerOpenid: 'OWNER1', senders, delayMs: 0, sleep: async () => {} })
  assert.equal(second.skipped, true)
  assert.equal(second.reason, 'already_sent')
  assert.equal(calls.length, 3, '第二次不得再发')
  console.log('  idempotent：首轮 3 渠道，二轮 skipped=already_sent，发送数不变')
})

await test('A4 单渠道失败重试 1 次：首失败后成功；持续失败进 failed 清单', async () => {
  const stateDir = path.join(TMP, 'state2')
  let c2cAttempts = 0
  let groupAttempts = 0
  const senders = {
    c2c: async () => {
      c2cAttempts += 1
      if (c2cAttempts === 1) throw new Error('HTTP 500')
    },
    group: async () => { groupAttempts += 1; throw new Error('HTTP 403') },
  }
  const out = await runAnnounce({ version: '0.8.1', items: ['x'], stateDir, groupDir: GROUP_DIR, ownerOpenid: 'OWNER1', senders, delayMs: 0, sleep: async () => {} })
  assert.equal(c2cAttempts, 2, 'c2c 应重试 1 次（共 2 次）')
  assert.equal(groupAttempts, 4, '2 个群各 2 次尝试')
  assert.equal(out.sent.length, 1)
  assert.equal(out.failed.length, 2)
  assert.ok(out.failed.every((item) => item.target.startsWith('group:') && item.error.includes('403')))
  const state = readAnnounceState(stateDir)
  assert.equal(state.failed.length, 2, '失败渠道留档')
  console.log(`  重试：c2c 2 次后成功；群 2×2 次均失败并记 failed(${state.failed.length})`)
})

await test('A5 dry-run：只返回文案与目标数，零发送', async () => {
  const stateDir = path.join(TMP, 'state3')
  let calls = 0
  const senders = { c2c: async () => { calls += 1 }, group: async () => { calls += 1 } }
  const out = await runAnnounce({ version: '0.9.0', items: ['a', 'b'], stateDir, groupDir: GROUP_DIR, ownerOpenid: 'OWNER1', senders, dryRun: true })
  assert.equal(calls, 0, 'dry-run 不得发送')
  assert.equal(out.dryRun, true)
  assert.equal(out.targets.owner, true)
  assert.equal(out.targets.groups, 2)
  assert.ok(out.text.includes('本次更新：a、b。'))
  assert.equal(readAnnounceState(stateDir).version, undefined, 'dry-run 不写 state')
  console.log(`  dry-run：targets owner=${out.targets.owner}/groups=${out.targets.groups}，发送 0 次`)
})

await test('A6 开关与判定：enabled=false → disabled；版本不同 → 发', () => {
  assert.equal(shouldAnnounce({ state: { version: '0.8.0' }, version: '0.8.0' }), false)
  assert.equal(shouldAnnounce({ state: { version: '0.7.0' }, version: '0.8.0' }), true)
  assert.equal(shouldAnnounce({ state: {}, version: '0.8.0', enabled: false }), false)
  assert.equal(announceStatePath('/tmp/x').endsWith('announce.json'), true)
  console.log('  shouldAnnounce：同版本 false / 异版本 true / enabled=false false')
})

fs.rmSync(TMP, { recursive: true, force: true })
console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
console.log(failed > 0 ? '结果：FAIL' : '结果：PASS')
if (failed > 0) process.exitCode = 1
