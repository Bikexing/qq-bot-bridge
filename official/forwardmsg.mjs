#!/usr/bin/env node
// forwardmsg.mjs — 打包聊天记录（合并转发）解析（t65，按 t63 摸底结论）：
//   官方渠道现状=适配层只读 content+attachments、无 forward 消费（t63 结论：官方是否推送本身未验证）；
//   NapCat/OneBot 形态=附件 {type|content_type:'forward'|'merged', data:{messages|data|…} 节点数组}
//   （t63：适配层已按 OneBot 形态吃附件，逐节点可读出文本·样例未实测，本模块按三容器兼容 + mock e2e 断言）。
// 上限：节点 ≤50、总字数 ≤4000（超限截断并标记）、嵌套深度 ≤2；任何解析失败返回 '' 不抛（优雅回退）。
// 输出：每节点一行「昵称：文本」（昵称缺失只出行文本），供 bridge 当文字用注入对话上下文。

export const FORWARD_MAX_NODES = 50
export const FORWARD_MAX_CHARS = 4000
export const FORWARD_MAX_DEPTH = 2

const FORWARD_TYPES = new Set(['forward', 'merged', 'merge_forward', '合并转发'])

function nodeText(node, depth) {
  if (node == null) return ''
  if (typeof node === 'string') return node.trim()
  if (typeof node !== 'object') return ''
  if (depth > FORWARD_MAX_DEPTH) return ''
  // 容器层：NodeList/消息数组再剥一层
  const inner = node.messages ?? node.data?.messages
  if (Array.isArray(inner)) return inner.map((n) => nodeText(n, depth + 1)).filter(Boolean).join('\n')
  const raw = node.content ?? node.data?.content ?? node.data?.text ?? node.data?.msg ?? node.message ?? node.text
  if (raw == null) return ''
  if (typeof raw === 'object') {
    // 深层：{text:...} 或又一层 forward
    if (Array.isArray(raw)) return raw.map((n) => nodeText(n, depth + 1)).filter(Boolean).join('\n')
    return nodeText(raw, depth + 1)
  }
  const text = String(raw).trim()
  if (!text) return ''
  const sender = node.sender?.nickname ?? node.sender?.name ?? node.data?.sender?.nickname ?? node.data?.sender?.name ?? node.nickname ?? ''
  const who = String(sender).trim().replace(/[\r\n：:]/gu, ' ').slice(0, 40)
  return who ? `${who}：${text}` : text
}

function nodeContainer(item) {
  const data = item?.data
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.messages)) return data.messages
  if (Array.isArray(data?.data)) return data.data
  if (Array.isArray(item?.messages)) return item.messages
  if (Array.isArray(item)) return item
  return null
}

/**
 * 从消息附件里解析打包聊天记录文本。
 * @returns {string} 可读文本（无 forward 或失败 → ''，绝不抛）
 */
export function parseForwardText(attachments = {}) {
  try {
    const list = Array.isArray(attachments) ? attachments : []
    const out = []
    let nodes = 0
    let chars = 0
    let truncated = false
    for (const item of list) {
      const ct = String(
        (item && typeof item === 'object' ? (item.content_type ?? item.contentType ?? item.type) : item) ?? '',
      ).toLowerCase()
      const labeled = FORWARD_TYPES.has(ct) || ct.includes('forward') || ct.includes('merged')
      if (!labeled) continue
      const container = nodeContainer(item)
      if (!container) continue
      for (const node of container) {
        if (nodes >= FORWARD_MAX_NODES) { truncated = true; break }
        const line = nodeText(node, 1)
        if (!line) continue
        nodes += 1
        const room = FORWARD_MAX_CHARS - chars
        if (room <= 0) { truncated = true; break }
        const slice = line.length > room ? line.slice(0, room) : line
        out.push(slice)
        chars += slice.length
        if (chars >= FORWARD_MAX_CHARS) { truncated = true; break }
      }
      if (truncated) break
    }
    if (out.length === 0) return ''
    const head = `【聊天记录 ${nodes} 条${truncated ? '，已截断' : ''}】`
    return `${head}\n${out.join('\n')}`
  } catch {
    return '' // 优雅回退：解析失败当没有打包记录，消息链路不崩
  }
}
