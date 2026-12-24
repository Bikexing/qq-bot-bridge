#!/usr/bin/env node
// 峰谷路由离线自测（纯函数；不联网、不启停服务、不写生产 state）。
// 运行：node official\test-peakvalley.mjs
// 覆盖：峰/谷边界、跨零点、enabled=false、配置缺失、非法值回落、8083/8081/视觉路线区分、
//       时区无关性、真实 config.official.json 接线、DEFAULTS 默认关闭。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULTS,
  PEAK_VALLEY_DEFAULTS,
  parseClockToMinutes,
  peakValleyHeaderFor,
  resolveUpstreamByClock,
} from './bridge.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLOUD_URL = 'http://127.0.0.1:8083/v1'
const LOCAL_URL = 'http://127.0.0.1:8081/v1'

// 北京时间 2026-10-21 h:m:s → Date（用 UTC 反推，避免宿主时区影响）
function bj(hour, minute, second = 0) {
  return new Date(Date.UTC(2026, 9, 21, hour - 8, minute, second))
}

const ENABLED = {
  enabled: true,
  peak: { upstream: 'mimo', from: '08:30', to: '00:30' },
  valley: { upstream: 'deepseek' },
}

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
    console.log(`     ${error?.stack?.split('\n').slice(0, 4).join('\n     ') || error}`)
  }
}

// ---------------------------------------------------------------------------
// 1. 峰/谷边界（默认 08:30–次日 00:30）
// ---------------------------------------------------------------------------

await test('08:30:00 整点 → 峰时 mimo', () => {
  const d = resolveUpstreamByClock(bj(8, 30, 0), ENABLED)
  assert.equal(d.enabled, true)
  assert.equal(d.phase, 'peak')
  assert.equal(d.upstream, 'mimo')
})

await test('08:29:59 差一秒 → 谷时 deepseek', () => {
  const d = resolveUpstreamByClock(bj(8, 29, 59), ENABLED)
  assert.equal(d.phase, 'valley')
  assert.equal(d.upstream, 'deepseek')
})

await test('00:29:59 跨零点末秒 → 峰时 mimo', () => {
  const d = resolveUpstreamByClock(bj(0, 29, 59), ENABLED)
  assert.equal(d.phase, 'peak')
  assert.equal(d.upstream, 'mimo')
})

await test('00:30:00 → 谷时 deepseek', () => {
  const d = resolveUpstreamByClock(bj(0, 30, 0), ENABLED)
  assert.equal(d.phase, 'valley')
  assert.equal(d.upstream, 'deepseek')
})

await test('00:00:00 午夜仍在峰时（跨零点区间内）', () => {
  const d = resolveUpstreamByClock(bj(0, 0, 0), ENABLED)
  assert.equal(d.phase, 'peak')
  assert.equal(d.upstream, 'mimo')
})

await test('23:59:59 峰时最后一秒 → mimo', () => {
  const d = resolveUpstreamByClock(bj(23, 59, 59), ENABLED)
  assert.equal(d.phase, 'peak')
  assert.equal(d.upstream, 'mimo')
})

await test('12:00 白天 → 峰时 mimo', () => {
  assert.equal(resolveUpstreamByClock(bj(12, 0), ENABLED).upstream, 'mimo')
})

await test('19:00 QQ 开放窗口 → 峰时 mimo（实际几乎总走 MiMo）', () => {
  const d = resolveUpstreamByClock(bj(19, 0), ENABLED)
  assert.equal(d.phase, 'peak')
  assert.equal(d.upstream, 'mimo')
})

await test('08:00 谷时 → deepseek', () => {
  assert.equal(resolveUpstreamByClock(bj(8, 0), ENABLED).upstream, 'deepseek')
})

await test('03:00 谷时 → deepseek', () => {
  assert.equal(resolveUpstreamByClock(bj(3, 0), ENABLED).upstream, 'deepseek')
})

await test('07:59:59 → 仍谷时 deepseek', () => {
  assert.equal(resolveUpstreamByClock(bj(7, 59, 59), ENABLED).upstream, 'deepseek')
})

// ---------------------------------------------------------------------------
// 2. 自定义跨零点窗口（23:00–01:00）
// ---------------------------------------------------------------------------

const CROSS = {
  enabled: true,
  peak: { upstream: 'mimo', from: '23:00', to: '01:00' },
  valley: { upstream: 'deepseek' },
}

await test('自定义 23:00–01:00：23:30 峰时', () => {
  assert.equal(resolveUpstreamByClock(bj(23, 30), CROSS).upstream, 'mimo')
})

await test('自定义 23:00–01:00：00:30 峰时', () => {
  assert.equal(resolveUpstreamByClock(bj(0, 30), CROSS).upstream, 'mimo')
})

await test('自定义 23:00–01:00：01:00 谷时', () => {
  const d = resolveUpstreamByClock(bj(1, 0), CROSS)
  assert.equal(d.phase, 'valley')
  assert.equal(d.upstream, 'deepseek')
})

await test('自定义 23:00–01:00：22:59 谷时', () => {
  assert.equal(resolveUpstreamByClock(bj(22, 59), CROSS).upstream, 'deepseek')
})

// ---------------------------------------------------------------------------
// 3. 关闭 / 缺省 / 非法值
// ---------------------------------------------------------------------------

await test('enabled=false：判定为 disabled、upstream=deepseek，8083 不加头', () => {
  const d = resolveUpstreamByClock(bj(12, 0), { ...ENABLED, enabled: false })
  assert.equal(d.enabled, false)
  assert.equal(d.upstream, 'deepseek')
  assert.equal(d.reason, 'disabled')
  assert.deepEqual(peakValleyHeaderFor({ peakValleyRouting: { ...ENABLED, enabled: false } }, bj(12, 0), CLOUD_URL), {})
})

await test('配置缺省（undefined）：回落 deepseek、不加头', () => {
  const d = resolveUpstreamByClock(bj(12, 0), undefined)
  assert.equal(d.enabled, false)
  assert.equal(d.upstream, 'deepseek')
  assert.equal(d.reason, 'no-config')
  assert.deepEqual(peakValleyHeaderFor({}, bj(12, 0), CLOUD_URL), {})
})

await test('配置为 {}：回落 deepseek、不加头', () => {
  assert.equal(resolveUpstreamByClock(bj(12, 0), {}).upstream, 'deepseek')
  assert.deepEqual(peakValleyHeaderFor({ peakValleyRouting: {} }, bj(12, 0), CLOUD_URL), {})
})

await test('peak.upstream 非法 → 回落 deepseek', () => {
  const d = resolveUpstreamByClock(bj(12, 0), {
    enabled: true,
    peak: { upstream: 'mistral', from: '08:30', to: '00:30' },
    valley: { upstream: 'deepseek' },
  })
  assert.equal(d.upstream, 'deepseek')
})

await test('valley.upstream 非法 → 回落 deepseek', () => {
  const d = resolveUpstreamByClock(bj(3, 0), {
    enabled: true,
    peak: { upstream: 'mimo', from: '08:30', to: '00:30' },
    valley: { upstream: 'claude' },
  })
  assert.equal(d.upstream, 'deepseek')
})

await test('时间串非法 → 沿用默认 08:30–00:30 窗口', () => {
  const d = resolveUpstreamByClock(bj(12, 0), {
    enabled: true,
    peak: { upstream: 'mimo', from: 'bad', to: '25:99' },
    valley: { upstream: 'deepseek' },
  })
  assert.equal(d.phase, 'peak')
  assert.equal(d.upstream, 'mimo')
  assert.equal(d.peakWindow.from, '08:30')
  assert.equal(d.peakWindow.to, '00:30')
})

await test('自定义 valley 走 mimo（证明两端都可配）', () => {
  const d = resolveUpstreamByClock(bj(3, 0), {
    enabled: true,
    peak: { upstream: 'deepseek', from: '08:30', to: '00:30' },
    valley: { upstream: 'mimo' },
  })
  assert.equal(d.phase, 'valley')
  assert.equal(d.upstream, 'mimo')
})

// ---------------------------------------------------------------------------
// 4. 请求头只在 8083 云端 KB 路线出现
// ---------------------------------------------------------------------------

await test('8083 + 峰时 → x-kb-upstream: mimo', () => {
  assert.deepEqual(
    peakValleyHeaderFor({ peakValleyRouting: ENABLED }, bj(12, 0), CLOUD_URL),
    { 'x-kb-upstream': 'mimo' },
  )
})

await test('8083 + 谷时 → x-kb-upstream: deepseek', () => {
  assert.deepEqual(
    peakValleyHeaderFor({ peakValleyRouting: ENABLED }, bj(3, 0), CLOUD_URL),
    { 'x-kb-upstream': 'deepseek' },
  )
})

await test('8081 本地路线：峰时也不加头', () => {
  assert.deepEqual(peakValleyHeaderFor({ peakValleyRouting: ENABLED }, bj(12, 0), LOCAL_URL), {})
})

await test('视觉/回退直连 api.deepseek.com：不加头', () => {
  assert.deepEqual(
    peakValleyHeaderFor({ peakValleyRouting: ENABLED }, bj(12, 0), 'https://api.deepseek.com/v1/chat/completions'),
    {},
  )
})

// ---------------------------------------------------------------------------
// 5. 时区无关 / 输入形态 / 真实配置接线
// ---------------------------------------------------------------------------

await test('时区无关：ISO UTC 00:30Z = 北京 08:30 → 峰时 mimo', () => {
  assert.equal(resolveUpstreamByClock('2026-10-21T00:30:00Z', ENABLED).upstream, 'mimo')
})

await test('时区无关：ISO UTC 00:29:59Z = 北京 08:29:59 → 谷时 deepseek', () => {
  assert.equal(resolveUpstreamByClock('2026-10-21T00:29:59Z', ENABLED).upstream, 'deepseek')
})

await test('now 支持毫秒时间戳', () => {
  const ms = bj(12, 0).getTime()
  assert.equal(resolveUpstreamByClock(ms, ENABLED).upstream, 'mimo')
})

await test('parseClockToMinutes：合法/非法', () => {
  assert.equal(parseClockToMinutes('08:30'), 510)
  assert.equal(parseClockToMinutes('00:30'), 30)
  assert.equal(parseClockToMinutes('23:59:59'), 1439 + 59 / 60)
  assert.equal(parseClockToMinutes('24:00'), null)
  assert.equal(parseClockToMinutes('8:3'), null)
  assert.equal(parseClockToMinutes(''), null)
})

await test('真实 config.official.json：峰/谷两端正确（是否启用由部署配置决定）', () => {
  const source = JSON.parse(readFileSync(join(HERE, 'config.official.json'), 'utf8').replace(/^\uFEFF/, ''))
  assert.equal(typeof source.peakValleyRouting.enabled, 'boolean')
  assert.equal(source.peakValleyRouting.peak.from, '08:30')
  assert.equal(source.peakValleyRouting.peak.to, '00:30')
  assert.equal(source.peakValleyRouting.peak.upstream, 'mimo')
  assert.equal(source.peakValleyRouting.valley.upstream, 'deepseek')
})

await test('DEFAULTS 峰谷路由默认关闭（未配置的旧配置行为不变）', () => {
  assert.equal(DEFAULTS.peakValleyRouting.enabled, false)
  assert.equal(PEAK_VALLEY_DEFAULTS.peak.from, '08:30')
  assert.equal(resolveUpstreamByClock(bj(12, 0), DEFAULTS.peakValleyRouting).enabled, false)
})

// ---------------------------------------------------------------------------

console.log(`\n${passed}/${caseNo} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
