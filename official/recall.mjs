#!/usr/bin/env node
// recall.mjs — 群消息撤回（t32）。只做撤回：不做任何内容检查/过滤。
//
// 官方能力：DELETE /v2/groups/{group_openid}/messages/{message_id}；发送超过 2 分钟不可撤回；10 QPS。
// 单聊（C2C）官方无撤回接口 → 只提示，不实现。

export const RECALL_WINDOW_MS = 2 * 60 * 1000
export const RECALL_MAX = 10
export const RECALL_PER_GROUP = 50
export const RECALL_DELAY_MS = 200

export const RECALL_ERROR_MAP = Object.freeze({
  40064004: '超过撤回时限（2 分钟）',
  40062003: '无操作权限',
  40061001: '参数无效',
})

export const RECALL_C2C_TEXT = '单聊暂不支持撤回（官方未开放单聊撤回接口）。群里发 /recall 才有效。'

/** 错误码 → 人话（未知码保留原码）。 */
export function recallErrorText(code) {
  const numeric = Number(code)
  if (Number.isFinite(numeric) && RECALL_ERROR_MAP[numeric]) return RECALL_ERROR_MAP[numeric]
  return Number.isFinite(numeric) ? `撤回失败（错误码 ${numeric}）` : '撤回失败（未知错误）'
}

/** 进程内环形缓冲：每群最近 perGroup 条机器人消息（重启即清空）。 */
export function createRecallBuffer({ perGroup = RECALL_PER_GROUP, now = Date.now } = {}) {
  const groups = new Map()
  return {
    record({ groupId = '', msgId = '', ts = now(), kind = 'text' } = {}) {
      const key = String(groupId ?? '').trim()
      const id = String(msgId ?? '').trim()
      if (!key || !id) return false
      const list = groups.get(key) || []
      list.push({ groupId: key, msgId: id, ts: Number(ts) || now(), kind: String(kind || 'text') })
      if (list.length > perGroup) list.splice(0, list.length - perGroup)
      groups.set(key, list)
      return true
    },
    list(groupId = '') {
      return [...(groups.get(String(groupId ?? '').trim()) || [])]
    },
    clear(groupId = '') {
      return groups.delete(String(groupId ?? '').trim())
    },
    size() {
      return groups.size
    },
  }
}

/** n 默认 1；非数字按 1；<1 夹到 1；>10 夹到 10。 */
export function clampRecallCount(value) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n <= 0) return 1
  return Math.min(RECALL_MAX, n)
}

/** `/recall`、`/recall 3`、`撤回`、`撤回 5`（允许全角斜杠与多余空格）。 */
export function parseRecallCommand(text = '') {
  const raw = String(text ?? '').trim()
  const m = raw.match(/^[／/]?\s*(?:recall|撤回)(?:\s+(\d{1,3}))?\s*$/iu)
  if (!m) return { matched: false, count: 0 }
  return { matched: true, count: clampRecallCount(m[1] ?? 1) }
}

/**
 * 撤回该群最近 count 条（跳过超过 2 分钟的）。逐条串行、间隔 delayMs。
 * deleteFn(msgId) 抛错时读 error.code 做映射；不抛给调用方。
 */
export async function recallGroupMessages({
  buffer,
  groupId = '',
  count = 1,
  deleteFn,
  now = Date.now(),
  delayMs = RECALL_DELAY_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  logger = () => {},
} = {}) {
  const requested = clampRecallCount(count)
  const all = typeof buffer?.list === 'function' ? buffer.list(groupId) : []
  const recent = all.slice(-requested).reverse() // 最近的最先撤
  const fresh = recent.filter((entry) => now - Number(entry.ts || 0) <= RECALL_WINDOW_MS)
  const expired = recent.length - fresh.length
  const failed = []
  let ok = 0
  for (const [index, entry] of fresh.entries()) {
    if (index > 0 && delayMs > 0) await sleep(delayMs)
    try {
      if (typeof deleteFn === 'function') await deleteFn(entry.msgId)
      ok += 1
    } catch (error) {
      const code = Number(error?.code)
      failed.push({ msgId: entry.msgId, code: Number.isFinite(code) ? code : 0, message: recallErrorText(code) })
      logger('warn', 'recall_item_failed', { code: Number.isFinite(code) ? code : 0 })
    }
  }
  return { requested, candidates: fresh.length, expired, ok, failed }
}

/** 结果 → 一句话（不检查/不复述被撤回内容）。 */export function recallReplyText(result = {}) {
  const { ok = 0, expired = 0, candidates = 0, failed = [] } = result
  if (ok > 0) {
    const tail = (expired > 0 ? `，${expired} 条超过 2 分钟跳过` : '') + (failed.length ? `，${failed.length} 条失败（${failed[0].message}）` : '')
    return `已撤回 ${ok} 条${tail}。`
  }
  if (candidates === 0 && expired > 0) return `没有可撤回的消息：${expired} 条都超过 2 分钟时限。`
  if (candidates === 0) return '这个群还没有我发过的消息记录（重启后缓冲会清空）。'
  if (failed.length) return `撤回失败：${failed[0].message}。`
  return '没有可撤回的消息。'
}


/**
 * 自撤控制行：**首行**必须是 `[撤回]` 或 `[撤回 n]`（独占一行）。
 * 返回 {matched, count, rest}：rest 是控制行之后的正文（可能为空）。
 * 非首行出现（正文里提到）不算触发。
 */
export function parseSelfRecallLine(text = '') {
  const raw = String(text ?? '')
  const lines = raw.split(/\r?\n/u)
  const first = String(lines[0] ?? '').trim()
  const m = first.match(/^\[(?:撤回|recall)(?:\s+(\d{1,3}))?\]$/iu)
  if (!m) return { matched: false, count: 0, rest: raw }
  const rest = lines.slice(1).join('\n').replace(/^\n+/u, '').trim()
  return { matched: true, count: clampRecallCount(m[1] ?? 1), rest }
}