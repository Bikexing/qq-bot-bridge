#!/usr/bin/env node
// test-timehint.mjs — t38【当前时间】注入测试：格式/固定时区/双路/开关/跨日跨年跨午夜边界/真实 prompt 含时间行。
// 全离线（不联网、不发消息）；用法: node official\test-timehint.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  TIME_HINT_ENV,
  TIME_HINT_RE,
  WEEKDAY_NAMES,
  buildTimeHint,
  timeHintEnabled,
} from './timehint.mjs'
import { buildUserContent } from './bridge.mjs'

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

// 上海时刻 → epoch ms（固定 +08，与实现同偏移；期望字符串在测试里独立写出）
const sh = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h, mi) - 8 * 3600 * 1000

await test('格式：固定时区 Asia/Shanghai，【当前时间】YYYY-MM-DD HH:mm 星期X', () => {
  assert.equal(buildTimeHint(sh(2026, 11, 3, 15, 5)), '【当前时间】2026-11-03 15:05 星期二')
  assert.ok(TIME_HINT_RE.test(buildTimeHint(sh(2026, 11, 3, 15, 5))), '格式正则')
  assert.ok(WEEKDAY_NAMES.length === 7 && WEEKDAY_NAMES[0] === '星期日')
  // 时刻取传入 nowMs（消息到达时刻），不读本机墙钟
  assert.ok(TIME_HINT_RE.test(buildTimeHint(sh(2027, 1, 1, 0, 0))))
})

await test('跨午夜边界：00:00 整点与 23:59 末分钟', () => {
  assert.equal(buildTimeHint(sh(2026, 11, 4, 0, 0)), '【当前时间】2026-11-04 00:00 星期三')
  assert.equal(buildTimeHint(sh(2026, 11, 3, 23, 59)), '【当前时间】2026-11-03 23:59 星期二')
})

await test('跨日边界：23:59 → 次日 00:01 日期与星期同步翻转', () => {
  assert.equal(buildTimeHint(sh(2026, 11, 3, 23, 59)), '【当前时间】2026-11-03 23:59 星期二')
  assert.equal(buildTimeHint(sh(2026, 11, 4, 0, 1)), '【当前时间】2026-11-04 00:01 星期三')
})

await test('跨年边界：2026-12-31 23:59 → 2027-01-01 00:00', () => {
  assert.equal(buildTimeHint(sh(2026, 12, 31, 23, 59)), '【当前时间】2026-12-31 23:59 星期四')
  assert.equal(buildTimeHint(sh(2027, 1, 1, 0, 0)), '【当前时间】2027-01-01 00:00 星期五')
})

await test(`开关：${TIME_HINT_ENV} 默认开，0/off/false/no 关`, () => {
  assert.equal(timeHintEnabled({}), true, '默认开')
  assert.equal(timeHintEnabled({ [TIME_HINT_ENV]: '' }), true)
  assert.equal(timeHintEnabled({ [TIME_HINT_ENV]: '1' }), true)
  assert.equal(timeHintEnabled({ [TIME_HINT_ENV]: '0' }), false, '=0 关')
  assert.equal(timeHintEnabled({ [TIME_HINT_ENV]: 'off' }), false)
  assert.equal(timeHintEnabled({ [TIME_HINT_ENV]: 'false' }), false)
  assert.equal(timeHintEnabled({ [TIME_HINT_ENV]: 'no' }), false)
})

await test('真实 prompt：问「今天几号」语境含时间行（私聊/群聊同参）+ timeInjected 标记', () => {
  const hint = buildTimeHint(sh(2026, 11, 3, 9, 30))
  const { messages, timeInjected } = buildUserContent({
    persona: { text: '【身份设定】本鱼' },
    history: [],
    text: '今天几号？现在几点了？',
    attachments: [],
    source: {},
    route: { name: 'cloud', bare: false },
    videoHint: '',
    timeHint: hint,
  })
  assert.equal(timeInjected, true, '应注入')
  const last = messages.filter((m) => m.role === 'user').pop()
  assert.ok(last.content.includes('今天几号？现在几点了？'), '原问题保留')
  assert.ok(last.content.includes('【当前时间】2026-11-03 09:30 星期二'), '时间行注入')
  const line = String(last.content).split('\n').find((l) => l.startsWith('【当前时间】'))
  assert.ok(line && TIME_HINT_RE.test(line), `时间行格式：${line}`)
})

await test('裸路由/无人设档不注入（零污染）+ 关闭开关时 buildUserContent 收空串零注入', () => {
  const hint = buildTimeHint(sh(2026, 11, 3, 9, 30))
  const bare = buildUserContent({
    persona: { text: '【身份设定】本鱼' },
    history: [],
    text: '今天几号？',
    attachments: [],
    source: {},
    route: { name: 'raw', bare: true },
    timeHint: hint,
  })
  assert.equal(bare.timeInjected, false, 'bare 不注入')
  assert.ok(!JSON.stringify(bare.messages).includes('【当前时间】'), 'bare 内容零时间行')
  const off = buildUserContent({
    persona: { text: '【身份设定】本鱼' },
    history: [],
    text: '今天几号？',
    attachments: [],
    source: {},
    route: { name: 'cloud', bare: false },
    timeHint: '',
  })
  assert.equal(off.timeInjected, false, '开关关→空串→零注入')
})

await test('双路接线源码断言：私聊/群聊各 1 处 timeHintEnabled()?buildTimeHint:空 + import', () => {
  const src = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8')
  assert.equal(src.split('timeHintEnabled() ? buildTimeHint(Date.now()) : \'\'').length - 1, 2, '私聊+群聊双路各一处')
  assert.ok(src.includes("import { timeHintEnabled, buildTimeHint } from './timehint.mjs'"), 'import 就位')
  assert.equal(src.split('timeHint: timeHintEnabled()').length - 1, 2, '两处都作为 timeHint 传入 buildUserContent')
  assert.ok(src.includes('const timeInjected = Boolean(timeText) && !bare && !personaOnly'), '注入门槛与 videoText 同款')
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) {
  console.log('结果：FAIL')
  process.exitCode = 1
} else {
  console.log('结果：PASS')
}
