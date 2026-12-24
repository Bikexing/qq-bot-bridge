#!/usr/bin/env node
// 运行全部离线自测：official/test-*.mjs + napcat-bridge/test-offline.mjs。
// 用法：node scripts/run-tests.mjs [过滤词]
// 退出码：0 = 全部通过；1 = 有失败。
import { spawn } from 'node:child_process'
import { readdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OFFICIAL = join(ROOT, 'official')
const NAPCAT = join(ROOT, 'napcat-bridge')
const filter = process.argv.slice(2).join(' ').trim().toLowerCase()

const cases = readdirSync(OFFICIAL)
  .filter((name) => /^test-.*\.mjs$/u.test(name))
  .sort()
  .map((name) => ({ name, cwd: OFFICIAL, file: join(OFFICIAL, name) }))
if (existsSync(join(NAPCAT, 'test-offline.mjs'))) {
  cases.push({ name: 'napcat-bridge/test-offline.mjs', cwd: NAPCAT, file: join(NAPCAT, 'test-offline.mjs') })
}

const selected = filter ? cases.filter((item) => item.name.toLowerCase().includes(filter)) : cases
const TIMEOUT_MS = 150000
const CONCURRENCY = 3
const results = []
let next = 0

function runOne(item) {
  return new Promise((resolveDone) => {
    const started = Date.now()
    const child = spawn(process.execPath, [item.file], { cwd: item.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill() }, TIMEOUT_MS)
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveDone({ name: item.name, code, timedOut, ms: Date.now() - started, out, err })
    })
  })
}

async function worker() {
  while (next < selected.length) {
    const item = selected[next++]
    const result = await runOne(item)
    results.push(result)
    const ok = result.code === 0 && !result.timedOut
    const tail = `${result.out}\n${result.err}`.trim().split(/\r?\n/u).filter(Boolean).slice(-2).join(' | ').slice(0, 200)
    console.log(`${ok ? 'PASS' : 'FAIL'} ${result.name} (${Math.round(result.ms / 1000)}s)${result.timedOut ? ' TIMEOUT' : ''} :: ${tail}`)
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker))
const failed = results.filter((item) => item.code !== 0 || item.timedOut)
console.log('')
console.log(`===== ${results.length - failed.length}/${results.length} 通过 =====`)
if (failed.length > 0) {
  console.log(`失败：${failed.map((item) => item.name).join(', ')}`)
  for (const item of failed) {
    console.log(`\n--- ${item.name} ---`)
    console.log(`${item.out}\n${item.err}`.trim().split(/\r?\n/u).slice(-15).join('\n'))
  }
  process.exitCode = 1
}
