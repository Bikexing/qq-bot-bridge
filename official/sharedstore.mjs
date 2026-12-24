#!/usr/bin/env node
// sharedstore.mjs — t38 F2：跨群共享会话存储 + 注入块（默认关，perGroup 时零影响）。
import fs from 'node:fs'
import path from 'node:path'
import { SHARED_SESSION_RULE } from './c2.mjs'

export const SHARED_MAX_ENTRIES = 2000
export const SHARED_SHARED_LIMIT = 30
export const SHARED_GROUP_LIMIT = 6

export function sharedFilePath(stateDir = '') {
  return path.join(String(stateDir ?? '').trim() || process.cwd(), 'session', 'shared.json')
}

/** 读取（损坏/缺失 → 空数组，不抛）。 */
export function loadSharedEntries(file, { fsImpl = fs } = {}) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'))
    const list = Array.isArray(parsed) ? parsed : parsed?.entries
    return Array.isArray(list) ? list.filter((e) => e && typeof e === 'object') : []
  } catch {
    return []
  }
}

/** 追加一条（环形上限 2000；tmp+rename 原子写；失败抛出由调用方 warn）。 */
export function appendShared(file, entry = {}, { max = SHARED_MAX_ENTRIES, fsImpl = fs, now = Date.now } = {}) {
  const text = String(entry.text ?? '').trim()
  if (!text) return { count: loadSharedEntries(file, { fsImpl }).length, written: false }
  const entries = loadSharedEntries(file, { fsImpl })
  entries.push({
    ts: Number(entry.ts) || now(),
    group: String(entry.group ?? ''),
    scope: entry.scope === 'c2c' ? 'c2c' : 'group',
    authorOpenid: String(entry.authorOpenid ?? ''),
    text,
  })
  const trimmed = entries.length > max ? entries.slice(-max) : entries
  fsImpl.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fsImpl.writeFileSync(tmp, `${JSON.stringify({ version: 1, entries: trimmed })}\n`, 'utf8')
  fsImpl.renameSync(tmp, file)
  return { count: trimmed.length, written: true }
}

/**
 * 注入块：shared 最近 N + 当前群最近 M + 规则；enabled=false 或 mode!=shared 时返回 ''（零影响）。
 */
export function buildSharedBlock(entries = [], { group = '', enabled = false, sharedLimit = SHARED_SHARED_LIMIT, groupLimit = SHARED_GROUP_LIMIT } = {}) {
  if (!enabled) return ''
  const list = Array.isArray(entries) ? entries : []
  const shared = list.slice(-Math.max(0, sharedLimit))
  const own = list.filter((e) => e.group === group).slice(-Math.max(0, groupLimit))
  if (!shared.length && !own.length) return ''
  const fmt = (e) => `${e.scope === 'c2c' ? '私聊' : '群'}${e.role === 'assistant' ? '你' : '友'}：${e.text}`
  const lines = [SHARED_SESSION_RULE]
  if (shared.length) lines.push('[共享最近]', ...shared.map(fmt))
  if (own.length) lines.push('[本群最近]', ...own.map(fmt))
  return lines.join('\n')
}

/** 插到最后一条 user 之前（不动 system 前缀）。 */
export function insertSharedBlock(messages = [], block = '') {
  const list = (Array.isArray(messages) ? messages : []).map((m) => ({ ...m }))
  const text = String(block ?? '').trim()
  if (!text) return list
  let lastUser = -1
  for (let i = list.length - 1; i >= 0; i -= 1) if (String(list[i]?.role ?? '') === 'user') { lastUser = i; break }
  if (lastUser < 0) return list
  list.splice(lastUser, 0, { role: 'user', content: text })
  return list
}
