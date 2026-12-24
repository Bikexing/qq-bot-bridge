#!/usr/bin/env node
// sanitize.mjs — 出站文本清洗：剥掉模型偶发写进正文的思考过程 / 伪工具调用 / 内部标记。
// 只在发送前清洗，不改历史库原文；保守匹配，避免误删正常中文。

const THINK_TAGS = [
  /<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/giu,
  /<analysis>[\s\S]*?<\/analysis>/giu,
  /<reasoning>[\s\S]*?<\/reasoning>/giu,
  /<tool_call>[\s\S]*?<\/tool_call>/giu,
  /<function_call>[\s\S]*?<\/function_call>/giu,
]

// 行级内部标记（整行删除）：伪工具调用 / 检索标记 / 内部判定
const MARKER_LINE_RES = [
  /^\s*\[(?:TOOL|TOOL_CALL|FUNCTION|FUNCTION_CALL)\][^\n]*$/gmu,
  /^\s*\[QUERY:[^\n]*$/gmu,
  /^\s*\[KB\][^\n]*$/gmu,
  /^\s*\[DIGEST\][^\n]*$/gmu,
  /^\s*\[\[PASS\]\]\s*$/gmu,
]

// 行级前缀（整行删除）：模型自述"我在思考/调工具"
const PREFIX_LINE_RE = /^\s*(?:工具调用|调用工具|检索过程|思考过程|内心独白|内心OS|思考：|分析：)[^\n]*$/gmu

export function sanitizeReply(input = '') {
  let text = String(input ?? '')
  for (const re of THINK_TAGS) text = text.replace(re, '')
  for (const re of MARKER_LINE_RES) text = text.replace(re, '')
  text = text.replace(PREFIX_LINE_RE, '')
  // 折叠因删除产生的连续空行（保留最多一个空行）
  text = text.replace(/[ \t]+\n/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim()
  return text
}

export const SANITIZE_STRIP_TAGS = THINK_TAGS.length
