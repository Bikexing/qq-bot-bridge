#!/usr/bin/env node
// 主动通知命令行（维护开始 / 维护结束 / 自测）
//
// 用法：
//   node official\notify-cli.mjs --kind test --openid <openid>
//   node official\notify-cli.mjs --kind start --reason "升级 8083" --until "22:00"
//   node official\notify-cli.mjs --kind end
//   node official\notify-cli.mjs --kind test --openid <openid> --dry-run
//
// 行为：
//   - 目标 openid 优先 --openid，其次 state\owner.json，最后 config.allowedOpenIds；
//   - 投递走 notify.mjs 的 sendWithFallback：QQ 主动私聊 → Windows 弹窗 → JSONL 失败账本；
//   - 默认占用「维护类」日配额（maxPerDay=8）；--dry-run 不联网、不占配额、不弹窗；
//   - 输出最后一行固定为 `RESULT_JSON {...}`，供 maintenance.ps1 解析；
//   - 退出码：0 = delivered=true（或 --dry-run 成功）；2 = 未投递/参数错误。
//
// 安全：不打印 AppSecret / access_token；msgId 只打印前缀，完整值放在 RESULT_JSON 里。

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_CONFIG,
  DEFAULT_MAX_PER_DAY,
  DEFAULT_STATE_DIR,
  buildNotifyContent,
  loadNotifyConfig,
  maskOpenId,
  msgIdPrefix,
  normalizeNotifyKind,
  readNotifyQuota,
  resolveOwnerOpenIds,
  sendWithFallback,
} from './notify.mjs'

const SELF_PATH = resolve(fileURLToPath(import.meta.url))

function argValue(argv, name) {
  const index = argv.indexOf(name)
  if (index < 0) return ''
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) return ''
  return String(value)
}

function hasFlag(argv, name) {
  return argv.includes(name)
}

function printHelp() {
  console.log([
    '主动通知 CLI（维护开始 / 结束 / 自测）',
    '',
    '用法:',
    '  node official\\notify-cli.mjs --kind start --reason "升级 8083" --until "22:00"',
    '  node official\\notify-cli.mjs --kind end',
    '  node official\\notify-cli.mjs --kind test --openid <openid> [--dry-run]',
    '',
    '说明:',
    '  --kind      start | end | test（也接受 maintenance_start / maintenance_end）',
    '  --openid    目标用户；省略则读 official\\state\\owner.json，再退回 config.allowedOpenIds',
    '  --reason    维护原因（start 用）',
    '  --until     预计恢复时间文案（start 用，原样显示，如 "22:00" / "10-21 00:30"）',
    '  --dry-run   只打印将要发送的内容与目标，不联网、不占配额、不弹窗',
    '  --state-dir 覆盖 state 目录（默认 official\\state）',
    '  --config   覆盖配置文件（默认 official\\config.official.json）',
    '  --max-per-day 覆盖维护类日配额（默认 8）',
    '  --json      只输出 RESULT_JSON 一行，便于脚本解析',
    '',
    '退出码: 0 = 投递成功（QQ 或弹窗兜底成功）/ dry-run；2 = 未投递或参数错误。',
    '投递链: ① QQ 主动私聊（200 且含 id）→ ② Windows 弹窗 → ③ logs\\notify-failures.log',
  ].join('\n'))
}

function formatChannels(channels) {
  if (!Array.isArray(channels) || channels.length === 0) return '[]'
  return channels
    .map((item) => {
      const status = item.ok === true ? 'ok' : (item.skipped === true ? 'skip' : 'fail')
      const extra = item.error ? `:${item.error}` : (item.method ? `:${item.method}` : '')
      return `${item.channel}(${status}${extra})`
    })
    .join(' → ')
}

async function main() {
  const argv = process.argv.slice(2)
  if (hasFlag(argv, '--help') || hasFlag(argv, '-h') || argv.length === 0) {
    printHelp()
    return argv.length === 0 ? 2 : 0
  }

  const kindArg = argValue(argv, '--kind')
  if (!kindArg) {
    console.error('[notify-cli] 缺少 --kind（start|end|test）')
    return 2
  }
  const kind = normalizeNotifyKind(kindArg)
  if (!['maintenance_start', 'maintenance_end', 'test'].includes(kind)) {
    console.error(`[notify-cli] --kind 只能是 start|end|test，当前: ${JSON.stringify(kindArg)}`)
    return 2
  }

  const dryRun = hasFlag(argv, '--dry-run')
  const jsonOnly = hasFlag(argv, '--json')
  const stateDir = argValue(argv, '--state-dir') || DEFAULT_STATE_DIR
  const configPath = argValue(argv, '--config') || DEFAULT_CONFIG
  const reason = argValue(argv, '--reason')
  const until = argValue(argv, '--until')
  const maxPerDayText = argValue(argv, '--max-per-day')
  const maxPerDay = maxPerDayText ? Number(maxPerDayText) : DEFAULT_MAX_PER_DAY
  if (maxPerDayText && (!Number.isFinite(maxPerDay) || maxPerDay < 0)) {
    console.error(`[notify-cli] --max-per-day 不合法: ${maxPerDayText}`)
    return 2
  }

  const config = loadNotifyConfig(configPath)
  const explicitOpenId = argValue(argv, '--openid').trim()
  const owners = explicitOpenId
    ? [explicitOpenId]
    : resolveOwnerOpenIds({ stateDir, allowedOpenIds: config.allowedOpenIds })
  const target = owners[0] || ''
  if (!explicitOpenId && !target) {
    console.error('[notify-cli] 没有通知目标：请传 --openid，或在 state\\owner.json 写入 {"openid":"..."}')
    return 2
  }

  const content = buildNotifyContent(kind, {
    reason,
    until,
    atMs: Date.now(),
  })
  const events = []
  const logger = (level, event, fields) => {
    events.push({ level, event, fields })
    if (!jsonOnly) console.error(`[notify-cli] ${event} ${JSON.stringify(fields)}`)
  }

  if (!jsonOnly) {
    console.log(`[notify-cli] kind=${kind} target=${maskOpenId(target)} dryRun=${dryRun}`)
    console.log(`[notify-cli] content=${content}`)
  }

  const result = await sendWithFallback({
    kind,
    content,
    openid: target,
    stateDir,
    configPath,
    maxPerDay,
    dryRun,
    logger,
  })

  const quota = readNotifyQuota(stateDir)
  const payload = {
    cli: 'notify-cli',
    kind,
    mode: dryRun ? 'dry-run' : 'real',
    delivered: result.delivered === true,
    channel: result.channel,
    primary: result.primary,
    fallback: result.fallback === true,
    msgId: result.msgId,
    msgIdPrefix: result.msgId ? msgIdPrefix(result.msgId, 16) : null,
    attempts: result.attempts,
    target: result.target,
    at: result.at,
    content,
    lastError: result.lastError,
    quota: result.quota,
    quotaToday: { date: quota.date, maintenance: quota.count, transition: quota.transitionCount },
    channels: (result.channels || []).map((item) => ({
      channel: item.channel,
      ok: item.ok === true,
      skipped: item.skipped === true,
      attempts: item.attempts ?? null,
      httpStatus: item.httpStatus ?? null,
      msgId: item.msgId ?? null,
      error: item.error ?? null,
      path: item.path ?? null,
      method: item.method ?? null,
      note: item.note ?? null,
    })),
  }

  if (!jsonOnly) {
    const deliveredText = result.delivered === true ? 'true' : 'false'
    console.log(`[notify-cli] delivered=${deliveredText} channel=${result.channel} attempts=${result.attempts}`)
    console.log(`[notify-cli] channels: ${formatChannels(result.channels)}`)
    if (result.msgId) console.log(`[notify-cli] msgId: ${result.msgId}（前缀 ${msgIdPrefix(result.msgId, 16)}）`)
    if (result.lastError) console.log(`[notify-cli] lastError: ${result.lastError}`)
    if (result.quota) {
      console.log(`[notify-cli] quota: ${result.quota.bucket} ${result.quota.used}/${result.quota.max}（剩 ${result.quota.remaining}，${result.quota.date}）`)
    }
  }
  console.log(`RESULT_JSON ${JSON.stringify(payload)}`)

  if (dryRun) return 0
  return result.delivered === true ? 0 : 2
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === SELF_PATH.toLowerCase()) {
  try {
    const code = await main()
    if (code !== 0) process.exit(code)
  } catch (error) {
    console.error(`[notify-cli] 致命错误：${error?.message || error}`)
    process.exit(2)
  }
}
