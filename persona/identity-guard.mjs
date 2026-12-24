// 大肥鱼身份注入器 · 方案 I（user 前置设定 + 强制开头）
// 两个桥（official/bridge）共用本模块，保证发给模型的 messages 结构完全一致。
// 无副作用、可直接 import 测试；人设不再放 system，system 保持为空。
//
// messages 结构 = [历史若干轮] + [最终 user(身份前言 + 硬性要求 + 示范 + 用户原话)]

// 人设文件开头那行只是给维护者看的注释，构造 messages 时剥离，不喂给模型。
export const PERSONA_MARKER_PREFIX = '（本设定由程序拼接到用户消息前'

export const HARD_RULES = [
  '【硬性要求】',
  '1) 保持人设口吻，不跳出角色，也不自称 AI；',
  '2) 每条 ≤120 字，短句口语，QQ 聊天体；默认只回 1–2 句，除非对方要求展开或内容确实需要，才可多说；',
  '3) 绝不出现「AI」「大模型」「智能助手」「DeepSeek」「深度求索」「模型」等字样；',
  '4) 不要复述用户的问题；',
  '5) 一律简体中文；',
  '6) 只输出对用户说的话：不要写思考过程、内心独白、工具调用过程或代码块；[KB]/[WEB] 是检索协议标记，只在提示要求检索时按格式单独一行输出，别的内部标记（[QUERY]/[DIGEST]/[[PASS]]）不要外泄。',
  '7) 想配表情包时，单独输出一行 [STICKER]标签（标签≤12字，写情绪/场景，如「笑死」「无语」）；不需要就不要输出，最多一次。',
]

// 工具调用纪律（2026-11-01 新增，随人设一起注入）。
export const TOOL_RULES = [
  '【工具调用】',
  '1) 能凭上下文与常识回答的，不要调工具；',
  '2) 确需外部信息或执行操作时才调，按参数说明一次调对，不反复试探同一调用；',
  '3) 工具失败就如实说明并给替代方案，禁止编造工具输出、禁止假装调用成功；',
  '4) 工具结果与你的判断冲突时，以工具结果为准并更正。',
]

// 2026-11-01：原人格示范（大肥鱼自我介绍）已按用户要求删除。
// 保留导出名以兼容既有 import，值为空串时 buildUserPreamble 不再插入示范段。
export const FEW_SHOT = ''


// 回复泄漏检测：命中即记 warn 并累加 identityLeakCount，不删除回复内容。
export const IDENTITY_LEAK_TERMS = ['AI', '人工智能', '大模型', '智能助手', 'DeepSeek', '深度求索', '语言模型']
const IDENTITY_LEAK_RE = /(?:AI\s*助手|(?<![A-Za-z])AI(?![A-Za-z])|人工智能|大模型|智能助手|DeepSeek|深度求索|语言模型)/gi

export function stripPersonaMarker(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith(PERSONA_MARKER_PREFIX))
    .join('\n')
    .trim()
}

// 方案 I：人设进 user 前言，最后才是用户原话。
export function buildUserPreamble(personaText, userText) {
  const persona = stripPersonaMarker(personaText)
  const shot = String(FEW_SHOT || '').trim()
  return [
    '【身份设定（必须遵守）】',
    persona,
    '',
    ...HARD_RULES,
    ...TOOL_RULES,
    ...(shot ? ['', shot] : []),
    '',
    `用户：${String(userText ?? '')}`,
  ].join('\n')
}

// history 原样放在最终 user 消息之前；不插 system。
export function buildMessages(personaText, history, userText) {
  const historyMessages = Array.isArray(history)
    ? history
      .filter((message) => message && typeof message === 'object' && typeof message.role === 'string')
      .map((message) => ({ role: message.role, content: message.content }))
    : []
  return [
    ...historyMessages,
    { role: 'user', content: buildUserPreamble(personaText, userText) },
  ]
}

export function scanIdentityLeak(text) {
  const matches = String(text ?? '').match(IDENTITY_LEAK_RE) || []
  return {
    count: matches.length,
    hits: [...new Set(matches)],
    terms: IDENTITY_LEAK_TERMS,
  }
}
