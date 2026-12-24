#!/usr/bin/env node
// announce.mjs — 版本更新公告（全渠道：owner 主动 C2C + 所有已加载群）
//
// 契约（t31 0.8.0 发布基础）：
//   - 文案只来自 {version, items}，不写具体改动、不写文件名：
//       【更新公告】版本 {version}
//       本次更新：{items.join('、')}。
//   - 主动消息：C2C 用 buildC2CBody(content)（不带 msg_id/msg_seq）；群消息 {content, msg_type:0}（同样不带 msg_id）。
//   - 群列表只从 state\groupmem\*.json 的**合法 key** 枚举（与群记忆同一套 safe id 规则）。
//   - 幂等：state\announce.json 记录已发版本；同版本只发一次；失败渠道记录并重试 1 次。
//   - 每渠道间隔 ≥1s；不打印任何凭据；--dry-run 只打印文案与目标渠道数，不发消息。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildC2CBody, createQQApi, resolveApiBase } from './api.mjs'
import { createTokenProvider } from './auth.mjs'

export const ANNOUNCE_STATE_FILE = 'announce.json'
export const ANNOUNCE_MIN_INTERVAL_MS = 1000
export const ANNOUNCE_RETRIES = 1

export const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_STATE_DIR = path.join(MODULE_DIR, 'state')
export const DEFAULT_GROUP_DIR = path.join(DEFAULT_STATE_DIR, 'groupmem')
export const DEFAULT_CONFIG_PATH = path.join(MODULE_DIR, 'config.official.json')

/** 公告文案（唯一模板；空 items 不出「、」尾巴）。 */
export function buildAnnounceText({ version = '', items = [] } = {}) {
  const ver = String(version ?? '').trim()
  const list = (Array.isArray(items) ? items : []).map((item) => String(item ?? '').trim()).filter(Boolean)
  return `【更新公告】版本 ${ver}\n本次更新：${list.join('、')}。`
}

/** 枚举群记忆文件 → 合法 group key（与 bridge.safeMemoryId 同一规则：只认幂等的安全 id）。 */
export function listAnnounceGroupKeys(dir = DEFAULT_GROUP_DIR, { fsImpl = fs } = {}) {
  let names = []
  try {
    names = fsImpl.readdirSync(dir)
  } catch {
    return []
  }
  const keys = []
  for (const name of names) {
    if (typeof name !== 'string' || !name.endsWith('.json')) continue
    const stem = name.slice(0, -5)
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/u.test(stem)) continue
    if (stem.replace(/[^A-Za-z0-9_-]/gu, '_') !== stem) continue
    keys.push(stem)
  }
  return keys.sort()
}

export function announceStatePath(stateDir = DEFAULT_STATE_DIR) {
  return path.join(String(stateDir || DEFAULT_STATE_DIR), ANNOUNCE_STATE_FILE)
}

export function readAnnounceState(stateDir = DEFAULT_STATE_DIR) {
  try {
    const parsed = JSON.parse(fs.readFileSync(announceStatePath(stateDir), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function writeAnnounceState(stateDir, state = {}) {
  const file = announceStatePath(stateDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
  return file
}

/** 是否该发：enabled !== false 且记录版本不同。 */
export function shouldAnnounce({ state = {}, version = '', enabled = true } = {}) {
  if (enabled === false) return false
  return String(state?.version ?? '') !== String(version ?? '')
}

/**
 * 发公告。senders 由调用方注入（离线测试用），真实运行见 main()。
 * @returns {Promise<{skipped:boolean, reason?:string, text:string, dryRun?:boolean, targets?:object, sent:string[], failed:Array<{target:string,error:string}>}>}
 */
export async function runAnnounce({
  version = '',
  items = [],
  stateDir = DEFAULT_STATE_DIR,
  groupDir = DEFAULT_GROUP_DIR,
  ownerOpenid = '',
  senders = {},
  enabled = true,
  dryRun = false,
  delayMs = ANNOUNCE_MIN_INTERVAL_MS,
  retries = ANNOUNCE_RETRIES,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  log = () => {},
} = {}) {
  const text = buildAnnounceText({ version, items })
  const groups = listAnnounceGroupKeys(groupDir)
  const targets = { owner: Boolean(String(ownerOpenid ?? '').trim()), groups: groups.length }
  const state = readAnnounceState(stateDir)
  if (!shouldAnnounce({ state, version, enabled })) {
    return { skipped: true, reason: enabled === false ? 'disabled' : 'already_sent', text, sent: [], failed: [] }
  }
  if (dryRun) {
    return { skipped: false, dryRun: true, text, targets, sent: [], failed: [] }
  }

  const sent = []
  const failed = []
  const queue = []
  const owner = String(ownerOpenid ?? '').trim()
  if (owner && typeof senders.c2c === 'function') queue.push({ target: `c2c:${owner}`, kind: 'c2c', run: () => senders.c2c(owner, text) })
  if (typeof senders.group === 'function') {
    for (const key of groups) queue.push({ target: `group:${key}`, kind: 'group', run: () => senders.group(key, text) })
  }

  for (const [index, channel] of queue.entries()) {
    if (index > 0 && delayMs > 0) await sleep(delayMs)
    let ok = false
    let lastError = ''
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        await channel.run()
        ok = true
        break
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 120)
        log('warn', 'announce_channel_failed', { target: channel.target, attempt: attempt + 1, error: lastError })
      }
    }
    if (ok) sent.push(channel.target)
    else failed.push({ target: channel.target, error: lastError })
  }

  // 版本落盘：即使部分失败也记版本（避免每次重启重发同一批），失败清单留档便于人工补发。
  writeAnnounceState(stateDir, {
    version: String(version ?? ''),
    sentAt: new Date(now()).toISOString(),
    items: (Array.isArray(items) ? items : []).map((item) => String(item ?? '').trim()).filter(Boolean),
    sent,
    failed,
  })
  log('info', 'announce_done', { version: String(version ?? ''), sent: sent.length, failed: failed.length })
  return { skipped: false, text, targets, sent, failed }
}

// ---------------------------------------------------------------------------
// CLI：node official\announce.mjs --version 0.8.0 [--items a,b,c] [--dry-run] [--owner openid]
// ---------------------------------------------------------------------------

function parseArgs(argv = []) {
  const out = { version: '', items: [], dryRun: false, owner: '', stateDir: DEFAULT_STATE_DIR }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--version') out.version = String(argv[++i] ?? '')
    else if (arg === '--items') out.items = String(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    else if (arg === '--owner') out.owner = String(argv[++i] ?? '')
    else if (arg === '--state-dir') out.stateDir = String(argv[++i] ?? '')
  }
  return out
}

function readOwnerOpenid(stateDir) {
  for (const file of ['owner.json', 'runtime.json']) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, file), 'utf8'))
      const openid = String(parsed?.openid ?? parsed?.ownerOpenId ?? '').trim()
      if (openid) return openid
    } catch { /* 缺文件就下一个 */ }
  }
  return ''
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.version) {
    console.error('用法：node announce.mjs --version 0.8.0 [--items 性能优化,人设优化] [--dry-run] [--owner openid]')
    process.exitCode = 2
    return
  }
  let config = {}
  try { config = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, 'utf8')) } catch { config = {} }
  const enabled = config?.announce?.enabled !== false
  const owner = args.owner || readOwnerOpenid(args.stateDir)
  const items = args.items.length ? args.items : (Array.isArray(config?.announce?.items) ? config.announce.items : [])

  if (args.dryRun) {
    const out = await runAnnounce({ version: args.version, items, stateDir: args.stateDir, ownerOpenid: owner, enabled, dryRun: true })
    console.log(out.text)
    console.log(`目标渠道：owner=${out.targets.owner ? 1 : 0} groups=${out.targets.groups}（合计 ${(out.targets.owner ? 1 : 0) + out.targets.groups}）`)
    if (out.skipped) console.log(`（skipped：${out.reason}）`)
    return
  }

  const getToken = createTokenProvider({ appId: config.appId, appSecret: config.appSecret })
  const api = createQQApi({ baseURL: resolveApiBase(config.sandbox === true), getToken })
  const base = resolveApiBase(config.sandbox === true)
  const senders = {
    c2c: async (openid, text) => { await api.sendC2C(openid, text) },
    group: async (groupOpenid, text) => {
      const token = await getToken({})
      const res = await fetch(`${base}/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, {
        method: 'POST',
        headers: { authorization: `QQBot ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ content: text, msg_type: 0 }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
    },
  }
  const out = await runAnnounce({
    version: args.version,
    items,
    stateDir: args.stateDir,
    ownerOpenid: owner,
    senders,
    enabled,
    log: (level, event, fields) => console.log(JSON.stringify({ level, event, ...fields })),
  })
  console.log(JSON.stringify({ version: args.version, skipped: out.skipped, reason: out.reason ?? '', sent: out.sent.length, failed: out.failed.length }))
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(`announce 失败：${String(error?.message ?? error)}`)
    process.exitCode = 1
  })
}
