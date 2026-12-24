#!/usr/bin/env node
// kbtrigger.mjs — KB 由模型主动触发（两段式）；t33。
//
// 纯函数模块（无 IO、无网络）：
//   buildKbHint()                  → 追加到 Stage1 user 末尾的提示
//   parseKbMarker(text)            → 只认行首 `^[ \t]*\[KB\][ \t]*(.{1,24})$`；过滤 URL / 纯符号
//   buildStage2User(original, kw)  → `用户：<原话>\n【检索词】kw`
//   stripKbMarker(text)            → 去掉所有 `[KB]…` 行
//   resolveKbInjectMode({...})     → 'model' | 'auto'（含 kb.injectModeGroups 灰度白名单）

export const KB_MARKER_MAX_CHARS = 24
export const KB_MARKER_LINE_RE = /^[ \t]*\[KB\][ \t]*(.{1,24})$/u
export const KB_MARKER_GLOBAL_RE = /^[ \t]*\[KB\][ \t]*.*$/gmu
export const KB_INJECT_MODES = Object.freeze(['auto', 'model'])

export const KB_HINT = [
  '',
  '【资料检索】你有一条外部资料检索通道，但它不会自动开。',
  '当你需要外部资料（事实、新闻、人物、作品、数据等）才能答准时，必须单独输出一行：',
  '[KB]关键词',
  '（行首标记，关键词 ≤24 字；**关键词必须是具体主题/人名/作品名/事件名（2–12 字），不要照抄用户原句，也不要写“查资料”“看看”这类指令**。）',
  '（需要检索时**先用一句话给出初步答案**，再输出该行。）',
  '注意：你「记得的事」（记忆召回）不算外部资料，不要为它触发检索。',
  '资料库只覆盖百科与主题库；需要**实时/新闻/最新动态/核验传闻**时，不要用 [KB]，改用单独一行：',
  '[WEB]检索词',
  '不需要外部资料就不要输出这些标记，直接回答。',
].join('\n')

export function buildKbHint() {
  return KB_HINT
}

/** URL / 纯符号 / 空白 / 指令性短语 → 不是有效检索词。 */
export function isKbKeywordUsable(keyword = '') {
  const text = String(keyword ?? '').trim()
  if (!text) return false
  if (/^(?:https?:\/\/|www\.)/iu.test(text)) return false
  if (/[a-z0-9-]+\.[a-z]{2,}(?:\/\S*)?$/iu.test(text)) return false
  // 2026-11-09：模型有时把用户原话（"去查资料看看有没有"）当关键词，直接拒绝。
  if (/(?:查资料|查一下|搜一下|搜索一下|看看|有没有|帮我查|去查|翻一下)/u.test(text)) return false
  // 去掉符号/空白/数字后必须还剩至少 2 个字母或汉字
  const meaningful = text.replace(/[\s\p{P}\p{S}\p{N}]+/gu, '')
  return meaningful.length >= 2
}

/**
 * 解析模型输出里的 KB 标记：只认**行首**，关键词 1..24 字，过滤 URL/纯符号。
 * @returns {{matched:boolean, keyword:string, raw:string}}
 */
export function parseKbMarker(text = '') {
  const lines = String(text ?? '').split(/\r?\n/u)
  for (const line of lines) {
    const m = line.match(KB_MARKER_LINE_RE)
    if (!m) continue
    const keyword = String(m[1] ?? '').trim()
    if (keyword.length > KB_MARKER_MAX_CHARS) continue
    if (!isKbKeywordUsable(keyword)) continue
    return { matched: true, keyword, raw: line }
  }
  return { matched: false, keyword: '', raw: '' }
}

/** Stage2 用户消息：原话 + 检索词（供服务端按词检索）。 */
export function buildStage2User(original = '', keyword = '') {
  const text = String(original ?? '').trim()
  const kw = String(keyword ?? '').trim()
  if (!kw) return text
  return `用户：${text}\n【检索词】${kw}`
}

/** 去掉输出里残留的 [KB]… 行（模型有时会在正文里重复）。 */
export function stripKbMarker(text = '') {
  return String(text ?? '')
    .replace(KB_MARKER_GLOBAL_RE, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/** 把提示追加到最后一条 user 消息末尾（不修改入参）。 */
export function appendKbHint(messages = [], hint = KB_HINT) {
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (String(list[i]?.role ?? '') === 'user') {
      list[i].content = `${String(list[i].content ?? '')}\n${hint}`
      return list
    }
  }
  return list
}

/** 把最后一条 user 换成 Stage2 形式（保留 system/history）。 */
export function withStage2User(messages = [], original = '', keyword = '') {
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (String(list[i]?.role ?? '') === 'user') {
      list[i].content = buildStage2User(original, keyword)
      return list
    }
  }
  return list
}

/**
 * 注入模式解析：
 *   - runtime.kb === false（/kb off）→ 'auto'（最高优先，调用方也不会走到这里）
 *   - config.kb.injectMode 非法/缺省 → 'model'
 *   - 'auto' → 原路径（逐字节恢复现状）
 *   - injectModeGroups 非空时：key 不在名单 → 'auto'（灰度外保持现状）
 */
export function resolveKbInjectMode({ source = null, key = '', runtime = null } = {}) {
  if (runtime && runtime.kb === false) return 'auto'
  const kb = source && typeof source === 'object' && source.kb && typeof source.kb === 'object' ? source.kb : {}
  const raw = String(kb.injectMode ?? '').trim().toLowerCase()
  const mode = KB_INJECT_MODES.includes(raw) ? raw : 'model'
  if (mode !== 'model') return 'auto'
  const groups = Array.isArray(kb.injectModeGroups) ? kb.injectModeGroups.map((item) => String(item ?? '').trim()).filter(Boolean) : []
  if (!groups.length) return 'model'
  const scope = String(key ?? '').trim()
  return groups.includes(scope) ? 'model' : 'auto'
}
