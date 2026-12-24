#!/usr/bin/env node
// stickerMarker.mjs — t61/t63：模型自决表情包标记 [STICKER]标签（1–12 字，整行匹配）。
export const STICKER_MARKER_RE = /^[ \t]*\[STICKER\][ \t]*(.*)$/iu

/**
 * 解析并剥离 [STICKER] 行（整行匹配；行内提及不算）。
 * @returns {{ matched: boolean, tag: string, rest: string, keyword: string|null, hasMarker: boolean }}
 *   命中时 rest 为剥离后的正文；空标签 / 超 12 字 / 含 URL 或尖括号 → 视为误标（matched=false，原文保留）
 */
export function parseStickerMarker(text = '') {
  const lines = String(text ?? '').split(/\r?\n/u)
  let matched = false
  let tag = ''
  const kept = []
  for (const line of lines) {
    if (matched) { kept.push(line); continue }
    const m = STICKER_MARKER_RE.exec(line)
    if (!m) { kept.push(line); continue }
    const raw = String(m[1] ?? '').trim()
    if (!raw || [...raw].length > 12 || /https?:\/\//iu.test(raw) || /[<>]/u.test(raw)) { kept.push(line); continue }
    matched = true
    tag = raw
  }
  const rest = kept.join('\n').replace(/\n{3,}/gu, '\n\n').trim()
  return { matched, tag, rest, keyword: matched ? tag : null, hasMarker: matched }
}

/** 是否需要发表情包（有合法标记即可）。 */
export function shouldSendSticker(parsed) {
  if (!parsed) return false
  if (typeof parsed.matched === 'boolean') return parsed.matched
  return Boolean(parsed.hasMarker)
}
