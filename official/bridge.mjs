#!/usr/bin/env node
// QQ 官方机器人（bot.q.qq.com，API v2）私聊 + 群聊@ 适配层 · 主程序
// 链路：手机 QQ -> 腾讯官方 Bot -> WebSocket(出站) -> bridge.mjs -> 本地模型 8081（失败回退云端）-> 官方 API 回复
// 零第三方依赖（Node 24 内置 fetch + WebSocket）。
//
// 通道：
//   - 私聊 C2C_MESSAGE_CREATE        -> POST /v2/users/{openid}/messages
//   - 群聊 GROUP_AT_MESSAGE_CREATE   -> POST /v2/groups/{group_openid}/messages
//   两个事件在 QQ 侧共用 intent 1<<25 (33554432)，computeOfficialIntents 对同名位只 OR 一次。
//
// 常用命令：
//   node bridge.mjs --check-config   离线校验配置（不联网、不连接、不发消息）
//   node bridge.mjs --dry-run        打印一条 sendC2C 请求体（不发送）
//   node bridge.mjs --once <openid> <text> [--msg-id <收到的消息id>]
//                                    仅调试；需要真实凭据，没凭据直接报错退出
//   node bridge.mjs                  正式运行（会连接腾讯 WebSocket，需先填 AppID/AppSecret）
//
// 安全约定：
//   - 不打印、不落盘 access_token / AppSecret；日志只记事件与耗时。
//   - 配置里的 appId/appSecret 为空时 --check-config 仍能通过（只警告），方便离线验收。
//   - 群聊默认关闭；config.allowGroups=true 才处理 GROUP_AT_MESSAGE_CREATE。
//
// v0.3.8（2026-10-23，语音只发语音 + 云端改用 API 原生联网 / commands v1.15.0）：
//   A. 语音模式（/voice on）默认只发语音：按 replySplit 分段，每段一条语音，不再先发文字。
//      降级仍为 cosyvoice → mimo → sapi；三引擎全失败才回落文字（绝不静默失声）。
//      日志 tts_voice_only {engine, chars, bytes, fellBackToText, ms}；tts.onlyVoice=true 开启。
//   B. /voice text on|off（每人）：语音模式下是否也发文字；写 state\tts-settings.json。默认 off。
//   C. 云端 8083 路线不再做本地联网：请求恒定带 x-kb-web: off；联网改走 DeepSeek 官方
//      Search API（POST https://api.deepseek.com/v1/tools/search，¥5/千次），检索结果作为
//      user 消息注入后转发。MiMo/DSF 的 chat 接口本身不支持 web_search（已实测），故由适配层搜索。
//   D. /web on|auto|off 语义：on=强制 API 搜索；auto=按新鲜度启发式（上游无原生联网字段）；
//      off=禁网。x-kb-web 头保留作回滚（nativeWeb.enabled=false 回到旧本地联网）。
//   E. 版本号 0.3.7 → 0.3.8；commands.mjs 1.14.0 → 1.15.0；人设/记忆/峰谷/断句不涉及。
//
// v0.3.7（2026-10-22，指令优先级：先判指令、再判冷却/限流）：
//   A. 核实并固化判定顺序（v0.3.6 代码已是指令优先；本版把它显式化并补回归测试）：
//      私聊 handleC2C：去重 → 【指令（含未知）→ 执行/回执并 return】→ 白名单 → 限流 → 可用性 → 配额 → 模型；
//      群聊 handleGroupMessage：去重 → 群记忆 → 【指令（含未知）→ 执行/回执并 return】→ 限流 → 可用性 → 配额 → 模型。
//   B. 指令通道彻底跳过限流：不 check / 不计数 perGroupPerMinute、rateLimitMsPerMember、rateLimitMsPerGroup、
//      rateLimitMsPerUser；不调 markGroupReply、不写 lastReplyAt（不刷新成员冷却时间戳）；不消耗 token 配额、不调模型。
//   C. 新增日志 command_priority {command, channel, known, rateLimit:'skipped', cooldown:'not-refreshed', quota:'skipped'}，
//      作为「指令在限流之前」的在线证据（不记正文/参数）。
//   D. 未知指令（/ 或 ／ 开头的未知命令名）同样走指令通道回「未知指令 …」，不存在被限流吞掉的路径。
//   E. 版本号 0.3.6 → 0.3.7；向量触发/活跃态/记忆持久化/断句/峰谷/人设均不涉及；commands.mjs 保持 v1.14.0。
//
// v0.3.6（2026-10-22，指令回执统一 / commands v1.14.0）：
//   A. 指令回执规范由 commands.mjs v1.14.0 实现：改状态成功回 `✅ … → 生效值`，失败回
//      `❌ 没改成：原因。当前：原值`；无权限文案不变。本层只负责透传 reply，不改指令语义。
//   B. dry-run 自检补 forgetSelf / forgetGroup / forgetAll 只读占位（返回 0 条 + dryRun:true），
//      使 `--dry-run --text '/forget…'` 也能拿到可核对回执（原先回「记忆清理未接入」，属回执缺陷）。
//   C. 版本号 0.3.5 → 0.3.6；不涉及路由、人设、记忆、限流、向量触发与活跃态逻辑。
//
// v0.3.5（2026-10-22，活跃态：向量命中后短时降低阈值 / commands v1.13.0）：
//   A. config.infinity.active = { enabled(true), windowMs(180000), threshold(0.45), refreshOnHit(true) }。
//      某条非 @ 群消息「向量命中（score >= 当前阈值）且实际回复成功」后，本群 activeUntil = now + windowMs
//      （内存 Map，不落盘）；活跃期内向量判定阈值改用 0.45，窗口过期回 0.55。
//   B. 活跃期内再次向量命中并回复 → refreshOnHit=true 时窗口顺延；false 时保留原结束时间。
//   C. 红线不变：infinity.enabled=false 仍完全忽略非 @ 消息；每群每分钟次数 / 同成员冷却照旧（活跃态不绕限速）；
//      8090 挂了仍回退 keyword（回退的消息不进入活跃态，因为没有真实向量分）。
//   D. 日志：infinity_active_enter {groupOpenid,windowMs,threshold,score}；
//      infinity_active_decision {active,threshold,score,matched,remainingMs}（不记消息原文）。
//   E. 指令（owner）：/infinity active <窗口秒 10-3600> <活跃阈值 0.2-0.9 且 < 基础阈值>、/infinity active off；
//      写 runtime.infinityTuning.active（runtime 优先 config），下一条消息生效；/infinity status 增活跃态一行。
//
// v0.3.4（2026-10-22，向量触发 + 冷却前端可调 / commands v1.12.0）：
//   A. config.infinity.mode = keyword|vector|hybrid（默认 keyword，保持旧行为）。vector 模式用本地
//      embedding（默认 8090 / bge / 768 维）：启动时批量 embed 锚点并常驻，消息向量 LRU 512，
//      score = 与所有锚点的最大余弦，>= threshold（0.3~0.9）才接话。
//   B. 降级：8090 不可用/超时（默认 3000ms）→ 本条消息立即退回 keyword 语义（关键词+随机）并记
//      warn infinity_vector_fallback（60s 内最多 1 条）；失败后 30s 内不再打网络，避免每条消息白等。
//   C. 判定日志 infinity_vector_decision {score,threshold,topAnchor,matched,ms,cached}，不含消息原文。
//   D. 前端可调（仅 owner）：/infinity cooldown <每群每分钟> <同成员秒>、/infinity threshold <0.3-0.9>、
//      /infinity mode vector|keyword|hybrid、/infinity anchors list|add <文本>|del <序号>。
//      冷却/阈值/模式写 state\runtime.json 的 infinityTuning（runtime 优先于 config）；锚点写
//      state\infinity-anchors.json；下一条消息即生效，无需重启。
//   E. /infinity status 增：mode / threshold / anchors=N / cooldown=每群X次每分·每人Y秒 / 向量服务=up|down。
//   F. 限速与冷却语义不变；infinity.enabled=false 时仍完全忽略非 @ 全量消息（不记忆/不判定）。
//
// v0.3.3（2026-10-22，记忆持久化 / commands v1.11.0）：
//   A. 对话历史落盘：config.memory（persist/dir/groupDir/maxTurns/idleExpireMs/flushDebounceMs）默认开启；
//      每用户/每群会话一个 state\history\<safe(openid)>.json；首次说话懒加载，每轮防抖 1500ms 合并写，
//      SIGINT/SIGTERM/进程退出/selftest 结束强制 flushAll；updatedAt 超 30 分钟视为空（文件保留，覆写覆盖）。
//   B. 群记忆落盘：state\groupmem\<safe(group_openid)>.json，每群最多 memoryPerGroup 条（默认 200），
//      懒加载/防抖同上；infinity 关闭（infinityEnabledNow=false）时不写（遵守“关闭时忽略非@消息”）。
//   C. 双约束不变：载入的历史仍按轮数（contextTurns）与 token 预算（trimHistoryForBudget）裁剪；
//      文件损坏/JSON 解析失败只记 warn（history_load_failed / groupmem_load_failed），不崩。
//   D. commands v1.11.0 新增 /forget：自己（public）/ 本群（群主/群管理员/Bot 管理员）/
//      全部（仅 owner，需 --yes）；只清记忆，不动配额与 TTS 统计。
//
// v0.3.2（2026-10-22，模型名修正 + 人设注入策略 / commands v1.10.0）：
//   A. 模型名：本地 llama-server 8080 实际服务 glm-4-9b（qwen3/r1 gguf 已删）。commands.mjs 的
//      MODEL_PRESETS.local/.kb/.raw 改为 glm-4-9b；config.model.localModelName（可选）再覆盖一次，
//      避免以后换模型又要改代码。/status 四档显示实际模型名（cloud=deepseek-flash-kb，其余=glm-4-9b）。
//   B. config.personaInjection（+ runtime 覆盖）：style=user|system、kbUsePersona、rawUsePersona。
//      style=system 时人设放进 messages[0]（role=system），user 消息只带「用户：<原话>」，不再拼前缀。
//      kbUsePersona=true → kb 档取消 bare，注入 local 人设，端点仍是 8081（KB 仍由服务端注入）；
//      rawUsePersona=true → raw 档只加人设（personaOnly），端点仍是 8084，裸接口语义不变。
//   C. /persona 指令写 runtime.personaStyle / kbPersona / rawPersona 并持久化；/status 增
//      personaMode=user|system、kbPersona=on|off；/reload 与 --dry-run 同样按新策略组装。
//
// v0.3.1（2026-10-22，无人设档 reload 加固：/reload 绝不改变当前 route，也不给 kb/raw 补人设）：
//   A. /reload 只重建 source/personas/routes/presets，不改 runtime.model；重建后用当前 runtime.model
//      重新解析 active（resolveActiveRoutes），非法 model 才归一为 config。reload_done 日志补
//      modelBefore / route / routeBare / personaRoute / personaCharsAfterReload，排障时一眼看出「reload 后还是不是无人设档」。
//   B. --dry-run 文本消息改为按「当前 route」组装（kb/raw 打印 bare messages；local/cloud 仍拼人设），
//      不再固定用 local 路由 + base 人设（旧行为会让 reload 后复验 kb 的人看到人设，误判成人设回流）。
//   C. 自测专用 QQBOT_SELFTEST_ROUTE_BASE（仅 QQBOT_SELFTEST_EVENTS 模式生效）：把四档固定端点指向本地 mock，
//      让 test-reloadbare.mjs 能离线抓到 kb/raw reload 前后的真实请求体。
//
// v0.3.0（2026-10-22，断句改为「尖括号标记」：不再按标点自动切）：
//   A. chatstyle.mjs 新增 extractMarkedParts()：模型输出用 < > 把每一句括起来，适配层只按 <...> 拆；
//      标记外的散字覆盖率 ≥60% 丢弃，否则（或完全没标记）整段 1 条回落（去标记 + 去句尾句号），绝不按标点瞎切。
//      replySplit.mode="marker"（默认）/ "punct"（旧逻辑，可回滚）；markerOpen/markerClose 可配（默认 < >），maxParts=4。
//   B. cloud 路线且 replySplit.enabled 时，bridge 在组装请求时给人设末尾追加【输出格式】硬约束
//      （不改 persona 文件；local/kb/raw 不注入）。
//   C. 发送：usedMarker=true 按 parts 逐条发（msg_seq 递增、300–800ms 间隔）；usedMarker=false 整段发 1 条；
//      一律 ≤5 条（语音开启时 ≤2 段）；首条失败回落整段（去标记版本），部分失败只 warn。
//   D. 新增日志 reply_split（mode/marker/hit/parts/chars）；--check-config 显示 replySplit: marker（<...> 触发）；
//      /status 在 route 字段末尾附 split=marker / split=punct / split=off（commands.mjs 冻结，只能搭 route）。
//
// v0.2.9（2026-10-22，群内权限收紧：只有群管理/群主/Bot 管理员能改群内设置）：
//   A. 群事件读 author.member_role（owner/admin/member），计算 isGroupAdmin；dispatchCommand
//      透传到 commands.mjs 的 ctx.auth。字段缺失/非法值一律按 member 处理（保守优先）。
//   B. 缺失时记 group_role_missing（同群 60s 最多 1 条，仅记 groupOpenid/memberOpenid，不含正文）。
//   C. “改设置”指令（/model /voice on|off /think /web /new /infinity on|off）在群内需
//      群主/群管理员或机器人管理员（bot owner/allowedOpenIds）；普通群成员只能只读。
//   D. 指令层实现见 commands.mjs v1.9.0；适配层不改指令语义，只负责身份透传。
//
// v0.2.8（2026-10-22，群消息开关：不开 infinity 就别读全群）：
//   A. infinity 关闭（含 runtime override）时，GROUP_MESSAGE_CREATE（非 @ 全量消息）直接忽略：
//      不写群记忆、不调模型、不回复、不计配额；只留一条 group_full_msg_ignored（同群 60s 最多 1 条，
//      字段只有 groupOpenid/memberOpenid/chars，不含正文）。
//   B. 例外：该消息 mentions 里含机器人自己（bot=true；等价于 @ 了机器人但由全量事件推送）→ 按普通 @ 消息
//      处理（正常回复，照旧受群限流/配额约束；先等 1.2s 让可能的 AT 事件接管，避免双回）。
//   C. infinity 开启时行为不变（群记忆 + 自由发言概率判定）。
//   D. 新增 config.infinity.ignoreFullMessagesWhenOff（默认 true；false = 回滚旧行为：仍然只记忆不发言），
//      /infinity status 增加一行「全量消息=已开/未开（关闭时忽略非@消息=on/off）」。
//
// v0.2.7（2026-10-22，拟人化：句尾去句号 / 自动分句 / 语音不限条数 / infinity 模式）：
//   A. chatstyle.mjs：回复按 。！？!?…\n 分句（标点跟随前句、过短句合并、单条 ≤60 字、最多 3 条），
//      每段去掉句尾的「。」（，？！…、；： 与英文标点保留，代码块/URL/小数点不动）；
//      每条用递增 msg_seq 发（同一 msg_id 必须不同 seq，否则平台 40054005 去重），
//      段间 300–800ms 随机间隔；首条失败退回整段单条发送，部分失败只记 warn。
//      仅 route=cloud（含默认 config 档，即 8083 云端）生效，local/kb/raw 不启用。
//   B. 语音同样分句：每段各合成一条语音（文字逐段先发），某段失败只降级该段文字。
//   C. tts.perUserDaily 语义改为 0 = 不限（MiMo TTS 免费），仍照常计数、日志保留 tts_sent。
//   D. infinity 模式（/infinity on|off|status，仅 owner，仅 cloud）：上下文轮数不设上限（仍受
//      contextTokenBudget 约束）、每群群记忆环形缓冲（默认 200 条，带 openid/昵称/时间）、
//      对非 @ 群消息按「关键词/概率 + 每群每分钟 2 次 + 同成员 60s 冷却」决定是否插话。
//      平台事实：全量群消息事件 GROUP_MESSAGE_CREATE 存在（intent 仍 1<<25），但需开放平台开启
//      「接收所有消息」；没开时只收 GROUP_AT_MESSAGE_CREATE，/infinity status 会如实写明降级。
//
// v0.2.6（2026-10-22，kb 档＝有资料库 + 无人设）：
//   A. 新增 kb 档：不新开端口，仍请求 8081（知识库/两级压缩由服务端完成），但 route.bare=true
//      → 适配层跳过人设/硬性要求/示范、群聊约束、软开关、表情提示，messages = 历史 + 用户原文。
//   B. /status 显示 route=kb（无人设+资料）、persona=0字；视觉/配额/限流/TTS 行为不变（视觉 scope=cloud 不命中）。
//   C. kb 档保留云端回退（8081 不可用 → 8083，消息已是无人设版）；raw 档仍然绝不回退云端。
//   D. /model 群内放开由 commands.mjs v1.7.0 负责（适配层权限逻辑不变）。
//
// v0.2.5（2026-10-22，本地裸接口 raw）：
//   A. /model 增加 raw 档（8084 raw-proxy → 8080）：该档跳过一切提示词注入——不拼人设/硬性要求/示范、
//      不注入软开关与表情提示、不拼群聊约束、不压缩历史；messages = 历史 + 用户原文。
//   B. raw 档不做云端回退（明确要裸本地，8084 不可用就报错，不偷偷换云端）；/status 显示 route=raw（无人设）。
//   C. 表情/视觉/配额/TTS 逻辑不变（视觉 scope=cloud、raw 不命中）。
//
// v0.2.4（2026-10-21，人声合成 MiMo TTS）：
//   A. 新增 tts.mjs：MiMo TTS 走 POST /v1/chat/completions（文本放 assistant，audio.format=mp3），
//      返回 base64 音频；内置音色 9 个（mimo_default/冰糖/茉莉/苏打/白桦/Mia/Chloe/Milo/Dean）。
//   B. 本人 /voice on 后，模型文字回复先发（保底），再合成 ≤tts.maxChars 字语音，经 QQ 富媒体
//      file_type=3 上传 + msg_type=7 发送（实测 mp3 可直接发，无需 SILK 转码）；失败只记 warn。
//   C. 语音条数独立配额（state\tts-quota-<date>.json，每人 tts.perUserDaily 条/日），不计 token 配额；
//      超限只发文字并每天提示一次。开关存 state\tts-settings.json。
//
// v0.2.2（2026-10-21，联网资料策略）：
//   A. 仅 8083 云端 KB 路线自动带 x-kb-compress: off（config.kb.cloudNoCompress=true，设 false 回退）；
//      8081 本地路线不发该头（服务端 auto，照旧两级压缩）。
//   B. 每次请求记录 kb_ref_tokens 事件（KB 响应头 x-kb-ref-chars/x-kb-web-chars + 估算 token），
//      并按用户/群累计到 state\kb-ref-<date>.json；/quota 显示「已用 X / 100k（含联网资料约 Y token）」。
//      参考资料在主请求 prompt 内，上游 usage 已包含；估算值只用于展示，不重复计入配额。
//   C. /status 的 route 字段附 kbCompress=off(cloud)/auto(local)（commands.mjs 冻结，不改指令层）。

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { runAnnounce } from './announce.mjs'
import { isExplicitTrigger, openDigestDb, pullDigest, resolveIngestConfig, resolveReportConfig, startIngestTimer } from './baishi.mjs'
import { memoryEnabled, runMemoryCommand, scheduleMemoryExtract } from './memextract.mjs'
import {
  SHARED_GROUP_LIMIT, SHARED_SHARED_LIMIT, appendShared, buildSharedBlock, insertSharedBlock, loadSharedEntries, sharedFilePath,
} from './sharedstore.mjs'
import {
  planContextTrim, resolveC2Config, withRecallBlock,
  embedText, keywordRecall, parseMemoryCommand, rankMemories, readMemoryRecords, selfCheckEmbedding,
  resolveMemoryConfig as resolveStructMemoryConfig,
} from './c2.mjs'
import {
  createObserveQueue, decideObserve, judgeObserve, resolveObserveConfig, shouldObserveNow, stripMentions, typingDelayFor,
} from './observe.mjs'
import {
  appendKbHint, buildKbHint, parseKbMarker, resolveKbInjectMode, stripKbMarker, withStage2User,
} from './kbtrigger.mjs'
import {
  createRecallBuffer, parseRecallCommand, parseSelfRecallLine, recallGroupMessages, recallReplyText, RECALL_C2C_TEXT, RECALL_DELAY_MS,
} from './recall.mjs'
import { fileURLToPath } from 'node:url'
import { randomUUID, timingSafeEqual } from 'node:crypto'

import { createTokenProvider, hasCredentials } from './auth.mjs'
import { ApiError, buildC2CBody, createQQApi, resolveApiBase } from './api.mjs'
import { QQWebSocketClient, WS_URL, resolveWsUrl } from './ws.mjs'
import {
  CHAT_STYLE_DEFAULTS,
  isCloudRoute,
  planSplitReply,
  resolveReplySplit,
  splitDelayMs,
  splitEnabledFor,
} from './chatstyle.mjs'
import { resolveTypingConfig, typingDelayForPart } from './typing.mjs'
import { sanitizeReply as stripLeaks } from './sanitize.mjs'
import {
  INFINITY_DEFAULTS,
  addInfinityAnchor,
  applyInfinityRuntimeConfig,
  buildGroupMemoryBlock,
  createActiveStateStore,
  createFreeSpeakGate,
  createGroupMemoryStore,
  createLogThrottle,
  createVectorScorer,
  delInfinityAnchor,
  formatInfinityStatus,
  messageMentionsSelf,
  normalizeAnchorText,
  resolveInfinityConfig,
  validateInfinityActiveThreshold,
  validateInfinityActiveWindow,
  validateInfinityCooldown,
  validateInfinityMode,
  validateInfinityThreshold,
  withInfinityAnchors,
} from './infinity.mjs'
// v1.11.0：模型自决接话（C 混合 B）+ 沉默负债惩罚——纯算法在下列两个模块里，本文件只做接线。
import {
  REPLY_DECISION_DEFAULTS,
  appendPassInstruction,
  buildPassInstruction,
  decideFloorGate,
  decideInstruction,
  decideReplyOutcome,
  hashPrefix,
  isPassReply,
  resolveMissChance,
  rollMissChance,
} from './reply-decision.mjs'
import { createSilenceDebtStore, SILENCE_DEBT_DEFAULTS, debtKeyFor } from './silence-debt.mjs'
import {
  HARD_RULES,
  IDENTITY_LEAK_TERMS,
  TOOL_RULES,
  buildMessages,
  buildUserPreamble,
  scanIdentityLeak,
  stripPersonaMarker,
} from '../persona/identity-guard.mjs'
import {
  COMMANDS_VERSION,
  DEFAULT_CONTEXT_TOKEN_BUDGET,
  DEFAULT_CONTEXT_TURNS,
  MAX_CONTEXT_TURNS,
  MODEL_PRESETS,
  PERSONA_INJECTION_DEFAULTS,
  applySoftSwitches,
  applyThinkingOverride,
  appendDebugBlock,
  buildChatRequestBody,
  formatDebugBlock,
  handleCommand,
  listCommandsText,
  normalizePersonaStyle,
  normalizeWebMode,
  parseCommand,
  redactText,
  resolvePersonaInjection,
  webHeaderForMode,
} from './commands.mjs'
import {
  QUOTA_DEFAULTS,
  addUsage,
  blockedTextFor,
  checkQuota,
  createQuotaStore,
  extractUsage,
  formatUsage,
  formatUsagePair,
  markWarned,
  normalizeQuotaConfig,
  quotaDateOf,
  quotaLimitsFor,
  quotaRecordOf,
  resetAtText,
  warnTextFor,
} from './quota.mjs'
import {
  QQ_FILE_TYPE_VOICE,
  TTS_DEFAULTS,
  TTS_VOICES,
  TTS_VOICE_IDS,
  TtsError,
  createTtsPrefsStore,
  createTtsQuotaStore,
  formatTtsStatus,
  formatTtsVoiceList,
  resolveTtsConfig,
  sanitizeSpeechText,
  synthesizeSpeech,
  ttsRequestUrl,
} from './tts.mjs'
import {
  DEFAULT_WINDOW,
  loadAvailability,
  recordTransition,
  shouldBlockChat,
  stateFilePaths,
  unavailableReply,
  warmupLine,
} from './availability.mjs'
import { notifyTransition, sendWithFallback } from './notify.mjs'
import {
  EMOJI_COVERAGE,
  EMOJI_SCOPES,
  MAX_EMOJI_HINT_CHARS,
  buildEmojiHint,
  detectAttachments,
  detectEmoji,
  emojiSignature,
  injectEmojiHint,
  shouldInjectEmojiHint,
  shouldSkipEmojiHint,
} from './emoji.mjs'
import { resolveVideoConfig, startVideoAsync, videoFlowFromUrl, isGifAttachment, gifToMp4Buffer, VIDEO_ASYNC_PLACEHOLDER, GIF_PENDING_HINT, setGifHint, peekGifHint, clearGifHint, buildGifResultHint } from './video.mjs'
import { timeHintEnabled, buildTimeHint } from './timehint.mjs'
import {
  tryDigestPush,
  uploadDigestImagePayload,
  consumeDigestMarker,
  DIGEST_NUDGE_INSTRUCTION,
  digestNudgeEnabled,
} from './baishi.mjs'
import { transcribeVoiceAttachment } from './voicemsg.mjs'
import { saveStickerFromAttachments, handleStickerCommand, setStickerTag, matchIncomingSticker, stickerMinSim, configureStickerEmbedder, backfillStickerEmbeddings } from './sticker.mjs'
import { getStickerDb, pickStickerByTagScan, randomSticker, searchStickers } from './sticker.mjs'
import { parseStickerMarker } from './stickerMarker.mjs'
import { buildImageSegment, buildRecordSegment, buildSendPayload, buildTextSegments, isOneBotMode, loadOneBotConfig, oneBotMessageId, oneBotOk, startOneBotWs } from './onebot-transport.mjs'
// t7 只读查库：白名单执行器 + /查询 指令 + 模型 [QUERY:...] 标记（默认关、限流、绝不接受原始 SQL）
import { handleQueryCommand, consumeQueryMarkers, executeQueryMarkers, createQueryRateLimiter } from './querydb.mjs'
// t22：KB 相关性自判护栏（防答非所问；KB 正文由 8085 服务端注入，适配层只拿 /kb/search 元数据判可信度）
import { prepareKbGuard, injectGuardrail, kbGuardEnabled } from './kbguard.mjs'
import { parseForwardText } from './forwardmsg.mjs'
import { isProviderFilterSignal, runBreakerReply } from './breaker.mjs'

/** t53：语音附件判定（官方 audio/* 与 NapCat voice/record 同款口径，与 emoji.detectAttachments 一致）。 */
function isVoiceAttachment(item) {
  const ct = String(item?.content_type ?? item?.contentType ?? item?.type ?? '').toLowerCase()
  return ct.startsWith('audio/') || ['audio', 'voice', 'record'].includes(ct)
}
function firstVoiceUrl(list) {
  for (const item of list || []) {
    if (isVoiceAttachment(item)) return String(item?.url ?? item?.data?.url ?? item?.file ?? '').trim()
  }
  return ''
}

/**
 * t72：QQ 内联标记剥离——faceType 卡片（真实样本 `<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">` 46 字符）、
 * <face …>/<qpic …>/<emoji …> 尖括号标记与 <@!…> @ 标记**都不算真文字**；空串/仅标记/@标记 → 返回空。
 * @ 的定向判定不受影响（走 mentionAsAt/markers 独立通道），保留真文字。
 */
export function stripQqInlineMarkers(text) {
  let s = String(text ?? '')
  s = s.replace(/<\s*faceType=[^>]*>/giu, '')
  s = s.replace(/<\s*face\b[^>]*>/giu, '')
  s = s.replace(/<\s*qpic\b[^>]*>/giu, '')
  s = s.replace(/<\s*emoji\b[^>]*>/giu, '')
  s = s.replace(/<\s*@!?[^>]*>/gu, '')
  return s
}

/**
 * t72：gifSilent 统一判定——剥离 QQ 内联标记后判空才算「无文字」；
 * 群侧 @（mentionAsAt）/引用回复仍属定向，不静默（私聊调用时不传这两项）。
 */
export function isGifSilent(rawContent, { mentionAsAt = false, replyReference = false } = {}) {
  return !stripQqInlineMarkers(rawContent).trim() && !mentionAsAt && !replyReference
}

/**
 * t55 表情包定向误判小修：纯图片附件（表情包等）且无文字、无 @、无引用回复 → 不进群判定链（零回复）。
 * 豁免：带 @ / 带引用 / 有文字（含语音转写前的占位不含）/ 视频(GIF 同走 t36 管线)/ 语音 / 非图片混发 → 走原路径。
 * 私聊不适用（私聊全回是产品行为）；文件/其他类附件也不变（最小改动，只收表情包/图片）。
 */
export function shouldSkipAttachmentReply({ rawContent, attachmentInfo, attachments = [], at = false, reference = null } = {}) {
  if (at || reference) return false
  // t72：先剥 QQ 内联标记（faceType 卡片等）——仅真文字才算“有文字”
  if (stripQqInlineMarkers(rawContent).trim()) return false
  const info = attachmentInfo ?? { total: 0, counts: {} }
  if (!info.total) return false
  const c = info.counts || {}
  const imageOnly = (c.image ?? 0) > 0 && (c.file ?? 0) === 0 && (c.video ?? 0) === 0 && (c.audio ?? 0) === 0 && (c.other ?? 0) === 0
  if (!imageOnly) return false
  // GIF 属图片类但走 t36 视频管线（占位→抽帧→补发）→ 豁免
  if ((attachments || []).some((a) => isGifAttachment(a))) return false
  return true
}
import { planWebFetch, extractUrls } from './webfetch.mjs'
import {
  groupActivityStats,
  proactiveIntensity,
  resolveProactiveConfig,
  sampleNextProactiveMs,
  shouldFireProactive,
} from './proactive.mjs'
import {
  MAX_VISION_REQUEST_BYTES,
  VISION_DEFAULTS,
  VISION_SCOPES,
  buildVisionMessages,
  downloadAttachment,
  injectVisionFallbackNotice,
  maxTokensFor,
  pickImageAttachments,
  shouldUseVision,
  sniffImageType,
  toDataUrl,
  withinVisionRequestLimit,
} from './vision.mjs'

const VERSION = '0.11.5'
const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = process.env.QQBOT_OFFICIAL_CONFIG
  ? resolve(process.env.QQBOT_OFFICIAL_CONFIG)
  : join(HERE, 'config.official.json')
const CONFIG_DIR = dirname(CONFIG_PATH)
// 调试指令系统的持久化状态（runtime.json / owner.json），不放任何密钥。
const STATE_DIR = process.env.QQBOT_STATE_DIR
  ? resolve(process.env.QQBOT_STATE_DIR)
  : join(HERE, 'state')
const RUNTIME_PATH = join(STATE_DIR, 'runtime.json')
const OWNER_PATH = join(STATE_DIR, 'owner.json')
// v0.3.4：向量触发的锚点独立落盘（/infinity anchors add|del 写这里，下一条消息生效）。
// 文件不存在/损坏时沿用 config.infinity.vector.anchors；不存任何用户消息原文。
const INFINITY_ANCHORS_PATH = join(STATE_DIR, 'infinity-anchors.json')
const GATEKEEPER_LOG = process.env.QQBOT_GATEKEEPER_LOG
  ? resolve(process.env.QQBOT_GATEKEEPER_LOG)
  : join(CONFIG_DIR, '..', 'gatekeeper.log')
// 运维回滚开关：创建 official\state\commands.disabled 或设 QQBOT_COMMANDS=off 后重启，
// 指令分发整体旁路（普通聊天保持原逻辑）。删除该文件即可重新启用。
const COMMANDS_DISABLED = process.env.QQBOT_COMMANDS === 'off'
  || existsSync(join(STATE_DIR, 'commands.disabled'))
// 运维回滚开关：创建 official\state\availability.disabled 或设 QQBOT_AVAILABILITY=off 后重启，
// 可用性门（下班/检修拦截聊天）整体旁路，聊天恢复「一直能问」的旧行为。
// channel.json / 指令系统 / 通知不受影响。
const AVAILABILITY_DISABLED = process.env.QQBOT_AVAILABILITY === 'off'
  || existsSync(join(STATE_DIR, 'availability.disabled'))
const PROCESS_STARTED_AT = Date.now()
// 2026-10-19：人设上限改为读 config.personaLimitChars（默认 6000）。
// 云端 deepseek-flash 上下文足够，人设可以写丰满些；旧值 1200 仅作历史回退参考。
const DEFAULT_PERSONA_LIMIT = 6000
// v0.2.7：同一个 msg_id 最多被动回复 5 次（平台文档），分句+语音加起来不能超。
const MAX_PASSIVE_REPLIES_PER_MSG = 5
const DEFAULT_CLOUD_KEY_FILE = join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh', 'cache', 'ds_key.txt')
// MiMo（小米）TTS 密钥文件；只读取，不打印内容。可用 config.tts.apiKeyFile 覆盖。
const DEFAULT_TTS_KEY_FILE = join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh', 'cache', 'mimo_key.txt')
// 视觉直连：绕过 8083 的 KB 代理，直接打 DeepSeek 多模态接口。
// QQBOT_VISION_BASE_URL 仅用于自测把请求指向本地 mock，正式环境不设置。
const DEFAULT_VISION_BASE_URL = 'https://api.deepseek.com/v1'
const MAX_INPUT_CHARS = 2000
// v0.2.7：1200 → 1500。/help owner 视图（19 条指令）已接近 1300 字，
// 旧上限会把「标 * 的 N 条」「公开 7 条」这类页脚截掉；QQ 单条上限远高于此，故放宽。
const MAX_REPLY_CHARS = 1500
const IDLE_TIMEOUT_MS = 5 * 60 * 1000
const SEEN_TTL_MS = 10 * 60 * 1000
const MAX_SEEN = 500
// 2026-11-02：机器人已接入群聊，「仅私聊」不再是必需条款（DSH-FIX-GROUP-20261102）
const REQUIRED_PERSONA_TERMS = ['不站队', '简体', '不复述']

// v1.5 上下文双约束：轮数上限 50（默认 20）+ token 预算 64k（默认 65536）。
// 估算口径：中文（非 ASCII）字符数 / 1.5 上取整 + ASCII 字符数 / 4 上取整 + 每消息 4；
// 图片按固定占位 800 计，base64 原串不计入。纯函数，见 estimateTokens / trimHistoryForBudget。
export const CONTEXT_TOKEN_BUDGET = DEFAULT_CONTEXT_TOKEN_BUDGET
export const CONTEXT_IMAGE_PLACEHOLDER = 800
export const CONTEXT_MESSAGE_OVERHEAD = 4
// 轮数上限与默认值由 commands.mjs 统一定义，这里转出便于测试/其它模块直接引用。
export { MAX_CONTEXT_TURNS }

// 通道可用性（open / closed / maintenance）用的状态文件路径。
const STATE_FILES = stateFilePaths(STATE_DIR)
// 每周窗口从 gatekeeper.log / channel.json 解析；channel.json 由 gatekeeper 每 tick 写。
const AVAILABILITY_NOTIFY_DEDUPE_MS = 5 * 60 * 1000

// v0.2.1：峰谷路由默认配置（用户未配置/配置非法时不加头 → 服务端默认 deepseek）。
// 峰时 = 北京时间 08:30–次日 00:30（贵）→ MiMo；谷时 = 00:30–08:30（便宜）→ DeepSeek。
export const PEAK_VALLEY_DEFAULTS = Object.freeze({
  enabled: false,
  peak: { upstream: 'mimo', from: '08:30', to: '00:30' },
  valley: { upstream: 'deepseek' },
})

// v0.2.3：限流命中不再静默丢弃，回一句人设短文案（纯文本直发，不调模型、不计配额）。
// 同一私聊用户 / 同一群 30 秒内最多回一次，防止刷屏；窗口内其余命中仍然静默。
export const RATE_LIMIT_REPLY_DEDUPE_MS = 30_000
export const RATE_LIMIT_REPLY_MAX_CHARS = 30
export const RATE_LIMIT_REPLY_MAX_KEYS = 500
export const RATE_LIMIT_REPLY_DEFAULTS = Object.freeze({
  private: '别急嘛老大，本鱼还没咽下去呢，两秒后再发～',
  group: '本鱼在喘口气，隔两秒再喊本鱼嘛～',
})

// v0.3.3：记忆持久化（对话历史 + 群记忆）默认值。
//   dir/groupDir 相对 config.official.json 所在目录解析（默认 official\state\...）；
//   maxTurns 是落盘/载入的轮数上限（防文件无限长，仍受 contextTurns 与 token 预算二次裁剪）；
//   idleExpireMs = 0 表示不按时间过期；flushDebounceMs = 0 表示每轮立即落盘。
export const MEMORY_DEFAULTS = Object.freeze({
  persist: true,
  dir: 'state\\history',
  groupDir: 'state\\groupmem',
  maxTurns: DEFAULT_CONTEXT_TURNS,
  idleExpireMs: 30 * 60 * 1000,
  flushDebounceMs: 1500,
})

// v0.3.8：云端「API 原生联网」默认值。
// DeepSeek chat/completions 不支持 web_search 字段（实测 422/静默忽略），但官方提供独立
// Search API：POST https://api.deepseek.com/v1/tools/search（自研搜索引擎，¥5/千次成功请求）。
// 适配层在转发 8083 前先搜一次，把结果作为 user 消息注入；8083 恒定带 x-kb-web: off 不再本地联网。
export const NATIVE_WEB_DEFAULTS = Object.freeze({
  enabled: true,
  endpoint: 'https://api.deepseek.com/v1/tools/search',
  count: 5,
  needContent: false,
  maxCharsPerResult: 420,
  totalChars: 2000,
  timeoutMs: 12_000,
  // 搜索失败时是否回滚到 8083 本地联网（x-kb-web: force）。默认 false：本地联网问题多，失败就如实无网。
  fallbackToLocalWeb: false,
  // /web auto：上游 chat 没有原生联网字段，由适配层按「新鲜度意图」决定是否搜（保守，只认强时效词）。
  autoKeywords: Object.freeze([
    '今天', '今日', '最新', '最近', '现在', '刚刚', '新闻', '本周', '昨天', '明天',
    '天气', '股价', '汇率', '比分', '发布会', '多少钱', '进展', '上线',
  ]),
})

export const DEFAULTS = {
  mode: 'official-c2c',
  appId: '',
  appSecret: '',
  intents: ['C2C_MESSAGE_CREATE'],
  allowGroups: false,
  allowedOpenIds: [],
  // 群聊：allowedGroupIds 为空 = 所有群可 @；群上下文默认 20 轮；
  // 群内限流分两档（成员 / 群），保护多人并发与刷屏。
  allowedGroupIds: [],
  groupMaxContextTurns: DEFAULT_CONTEXT_TURNS,
  groupRateLimitMsPerMember: 3000,
  groupRateLimitMsPerGroup: 2000,
  model: {
    baseURL: 'http://127.0.0.1:8081/v1',
    model: 'deepseek-r1-14b-kb',
    apiKey: 'sk-local',
    maxTokens: 800,
    timeoutMs: 60_000,
    temperature: 0.6,
  },
  fallbackModel: {
    baseURL: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    apiKeyFile: DEFAULT_CLOUD_KEY_FILE,
    maxTokens: 800,
    timeoutMs: 60_000,
    temperature: 0.6,
  },
  personaFile: '../persona/system-prompt-official.txt',
  personaLimitChars: 6000,
  // 表情理解默认关：只有显式 enabled:true 且 scope 命中（cloud / all）才注入提示。
  emoji: { enabled: false, scope: 'cloud' },
  // 视觉理解默认关；打开后只对「图片附件 + cloud 路线」生效，直连 DeepSeek 多模态。
  vision: { ...VISION_DEFAULTS },
  // 每日 token 配额：按 Asia/Shanghai 日期切分 state\quota-<date>.json，次日 00:00 自动归零。
  // 计数只认上游 usage；上限用完直接回文案、不调模型（owner 默认豁免）。
  quota: { ...QUOTA_DEFAULTS },
  // v0.2.4：人声合成（MiMo TTS）。默认关；开启后每位用户自行 /voice on。
  // 语音条数独立配额（state\tts-quota-<date>.json），不计入 token 配额；失败只记 warn。
  tts: { ...TTS_DEFAULTS },
  // v0.3.3：记忆持久化（重启后上下文与群记忆仍在）。默认开；persist=false 整体回滚到纯内存。
  memory: { ...MEMORY_DEFAULTS },
  // v0.2.7：拟人化分句 + 句尾去句号（默认关：只有 config.official.json 显式 replySplit.enabled=true 才生效）。
  replySplit: { ...CHAT_STYLE_DEFAULTS },
  // v0.2.7：infinity 模式（默认关；仅 route=cloud 生效）。
  infinity: {
    ...INFINITY_DEFAULTS,
    keywords: [...INFINITY_DEFAULTS.keywords],
    active: { ...INFINITY_DEFAULTS.active },
    platform: { ...INFINITY_DEFAULTS.platform },
  },
  // v0.2.2：KB 压缩策略。cloudNoCompress=true 时仅 8083 云端 KB 路线带 x-kb-compress: off
  // （联网资料不压缩、全量注入）；8081 本地路线永远 auto（小模型照旧压缩）。设为 false 可回退旧行为。
  kb: { cloudNoCompress: true },
  // v0.3.8：云端 API 原生联网（默认开；nativeWeb.enabled=false = 回滚到 8083 本地联网）。
  nativeWeb: { ...NATIVE_WEB_DEFAULTS, autoKeywords: [...NATIVE_WEB_DEFAULTS.autoKeywords] },
  // v0.2.1：峰谷路由（默认关；config.official.json 显式 enabled=true 才生效）
  peakValleyRouting: {
    ...PEAK_VALLEY_DEFAULTS,
    peak: { ...PEAK_VALLEY_DEFAULTS.peak },
    valley: { ...PEAK_VALLEY_DEFAULTS.valley },
  },
  // v1.10.0：人设注入策略（/persona 可覆盖 style / kb / raw；默认保持现状：user + kb/raw 无人设）。
  personaInjection: { ...PERSONA_INJECTION_DEFAULTS },
  sandbox: true,
  logDir: 'logs',
  rateLimitMsPerUser: 3000,
  // 限流提示文案（可选覆盖）：{ private, group }；也可写单个字符串同时用于两通道。
  rateLimitReply: { ...RATE_LIMIT_REPLY_DEFAULTS },
  maxContextTurns: DEFAULT_CONTEXT_TURNS,
  // v1.5：历史消息的 token 总预算（人设 + 历史 + 本轮用户消息 + 图片占位）。
  contextTokenBudget: CONTEXT_TOKEN_BUDGET,
}

const MODEL_DEFAULTS = {
  // 本地思考模型：max_tokens=300/400 时思考可能吃光输出，按实测必须 >=800。
  local: { maxTokens: 800, timeoutMs: 60_000 },
  cloud: { maxTokens: 800, timeoutMs: 60_000 },
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export function mergeConfig(base, override) {
  if (Array.isArray(override)) return override.slice()
  if (isObject(base) && isObject(override)) {
    const out = { ...base }
    for (const key of Object.keys(override)) {
      out[key] = key in base ? mergeConfig(base[key], override[key]) : override[key]
    }
    return out
  }
  return override === undefined ? base : override
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`无法读取或解析配置 ${file}: ${error.message}`)
  }
}

// ---------------------------------------------------------------------------
// QQ intent 位：C2C_MESSAGE_CREATE 与 GROUP_AT_MESSAGE_CREATE 在 QQ 侧共用
// 1<<25（GROUP_AND_C2C_EVENT）。这里显式映射到同一个位并用位或去重，
// 避免 ws.mjs 里历史占位（群=1<<30）把 intents 算成 1073741824+33554432。
// 事件名合法性与算位都以本表为准，不再引用 ws.mjs 里的历史占位位。
// ---------------------------------------------------------------------------
export const OFFICIAL_INTENT_BITS = Object.freeze({
  C2C_MESSAGE_CREATE: 1 << 25,
  GROUP_AT_MESSAGE_CREATE: 1 << 25,
  // t27: platform all-messages event; shares bit 1<<25 (ORed once, never 1073741824).
  GROUP_MESSAGE_CREATE: 1 << 25,
})

export function computeOfficialIntents(eventNames) {
  if (!Array.isArray(eventNames) || eventNames.length === 0) {
    throw new Error('intents 事件列表不能为空')
  }
  let bits = 0
  const seen = new Set()
  for (const name of eventNames) {
    const bit = OFFICIAL_INTENT_BITS[name]
    if (!bit) {
      throw new Error(`未知 intent 事件：${name}（可选：${Object.keys(OFFICIAL_INTENT_BITS).join(', ')}）`)
    }
    if (seen.has(name)) continue // 重复事件不重复算位
    seen.add(name)
    bits |= bit
  }
  return bits
}

function countChars(text) {
  return [...String(text ?? '').replace(/\s+/gu, '')].length
}

// 人设字数上限：config.personaLimitChars（正整数）优先，缺省/非法回退 6000。
function resolvePersonaLimit(source) {
  const n = Number(source?.personaLimitChars)
  if (Number.isFinite(n) && n > 0) return Math.floor(n)
  return DEFAULT_PERSONA_LIMIT
}

function truncate(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function formatBytes(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return '0B'
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`
  return `${Math.floor(n)}B`
}

function chatCompletionsUrl(baseURL) {
  const base = String(baseURL || '').trim().replace(/\/+$/, '')
  if (!base) return ''
  if (/\/chat\/completions$/i.test(base)) return base
  return `${base}/chat/completions`
}

function localDateStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const SECRET_KEY_RE = /(token|secret|authorization|clientsecret|apikey)/i
// v0.3.9：这几个键名含 "token" 但值是**计数**不是凭据（llm_usage 的缓存度量），
// 放行白名单，避免被打码成 [redacted] 导致「缓存命中看不见」。
const LOG_PLAIN_COUNT_KEY_RE = /^(promptTokens|completionTokens|cacheHitTokens|cacheMissTokens)$/

function redactValue(value, depth = 0) {
  if (depth > 4) return '[depth]'
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactValue(item, depth + 1))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (LOG_PLAIN_COUNT_KEY_RE.test(key)) {
        out[key] = item
        continue
      }
      out[key] = SECRET_KEY_RE.test(key) ? '[redacted]' : redactValue(item, depth + 1)
    }
    return out
  }
  if (typeof value === 'string') return value.length > 500 ? `${value.slice(0, 500)}…` : value
  return value
}

function causeCodes(error) {
  const codes = []
  let current = error
  for (let i = 0; current && i < 6; i += 1) {
    if (current.code) codes.push(String(current.code))
    if (Array.isArray(current.errors)) {
      for (const inner of current.errors) {
        if (inner?.code) codes.push(String(inner.code))
      }
    }
    current = current.cause
  }
  return [...new Set(codes)]
}

function errorText(error) {
  const parts = []
  if (error?.name) parts.push(error.name)
  if (error?.message) parts.push(error.message)
  let text = parts.join(': ') || String(error)
  const codes = causeCodes(error)
  if (codes.length) text += ` [${codes.join(',')}]`
  return truncate(text, 600)
}

function isConnectionRefused(error) {
  return causeCodes(error).includes('ECONNREFUSED')
}

// ---------------------------------------------------------------------------
// 配置 / 人设 / 路由
// ---------------------------------------------------------------------------

// 读取单个 route 的人设文件。route 为空 = 配置默认 personaFile；
// route=local/cloud 时错误文案带「人设(local)」前缀，方便 check-config 定位。
function loadPersonaFile(source, configuredPath, route = '') {
  const limit = resolvePersonaLimit(source)
  const label = route ? `人设(${route})` : '人设'
  const configured = String(configuredPath ?? '').trim()
  if (!configured) {
    return {
      ok: false,
      file: '',
      name: '',
      chars: 0,
      text: '',
      limit,
      route,
      error: route
        ? `personaByRoute.${route} 缺失（应填写相对 config.official.json 的路径，例如 ../persona/system-prompt-local.txt）`
        : 'personaFile 缺失（应填写相对 config.official.json 的路径，例如 ../persona/system-prompt-official.txt）',
    }
  }
  // 约定：相对 config.official.json 所在目录（official\），而不是相对仓库根。
  const file = resolve(CONFIG_DIR, configured)
  const name = basename(file)
  if (!existsSync(file)) {
    return { ok: false, file, name, chars: 0, text: '', limit, route, error: `${label}文件不存在: ${file}` }
  }
  let raw
  try {
    raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    return { ok: false, file, name, chars: 0, text: '', limit, route, error: `${label}文件不可读: ${file}: ${error.message}` }
  }
  const text = raw.trim()
  const chars = countChars(text)
  if (!text) return { ok: false, file, name, chars, text: '', limit, route, error: `${label}文件为空: ${file}` }
  if (chars > limit) {
    return {
      ok: false,
      file,
      name,
      chars,
      text,
      limit,
      route,
      error: `${label} ${chars} 字，超过上限 ${limit} 字（按去掉空白后的字符数计；改 config.personaLimitChars 可调）`,
    }
  }
  return { ok: true, file, name, chars, limit, text, route, error: '' }
}

// 配置默认人设（config route 直接用它；两条正常 route 缺省时也回落到它）。
function loadPersona(source) {
  return loadPersonaFile(source, source?.personaFile, '')
}

// 当前 route 的人设路径：local/cloud 优先 personaByRoute[key]，缺省回落 personaFile。
// 纯函数，便于单测。route 只认 local / cloud；其他值（config 等）按 cloud 看待。
export function resolvePersonaSelection(source, route) {
  const key = String(route ?? '').trim().toLowerCase() === 'local' ? 'local' : 'cloud'
  const section = isObject(source?.personaByRoute) ? source.personaByRoute : {}
  const configured = String(section[key] ?? '').trim()
  return {
    route: key,
    configured,
    path: configured || String(source?.personaFile ?? '').trim(),
    origin: configured ? 'personaByRoute' : 'personaFile',
  }
}

function loadRoutePersona(source, route, base) {
  const selection = resolvePersonaSelection(source, route)
  if (selection.origin === 'personaFile') {
    // 未配置该 route 的覆盖文件：正常回落到 personaFile，不算告警。
    return { ...base, route, origin: 'personaFile', fallback: false, configuredFile: '', fallbackReason: '' }
  }
  const loaded = loadPersonaFile(source, selection.configured, route)
  if (loaded.ok) {
    return { ...loaded, origin: 'personaByRoute', fallback: false, configuredFile: loaded.file, fallbackReason: '' }
  }
  // 缺文件 / 不可读 / 为空 / 超上限：该 route 回落 personaFile，只记 warn 不崩。
  return {
    ...base,
    route,
    origin: 'personaFile',
    fallback: true,
    configuredFile: loaded.file,
    fallbackReason: loaded.error,
  }
}

// 一次性加载「配置默认 + 各 route 覆盖」的人设。启动、/reload、--check-config 共用。
export function loadPersonaRoutes(source) {
  const base = loadPersona(source)
  const cloud = loadRoutePersona(source, 'cloud', base)
  const local = loadRoutePersona(source, 'local', base)
  const warnings = [cloud, local]
    .filter((item) => item.fallback)
    .map((item) => `人设(${item.route}) 已回落到 personaFile：${item.fallbackReason}`)
  return { base, cloud, local, warnings }
}

// 按「当前生效 route」选人设：config（配置默认）→ personaFile；local/cloud → 对应覆盖或回落。
// v1.10.0：kb/raw 默认无人设（返回空人设，/status 显示 0 字）；
//   personaInjection.kbUsePersona / rawUsePersona 为 true 时改为载入 personas.local
//   （kb/raw 与 local 同模型，用户自定义人格就是 local 那份），route 标成当前档。
// 兼容旧调用：第二参即可（不传 injection = 保持旧的「kb/raw 无人设」行为）。
export function personaForRoute(personas, presetKey, injection = PERSONA_INJECTION_DEFAULTS) {
  if (!personas || typeof personas !== 'object') return personas
  const key = String(presetKey ?? '').trim().toLowerCase()
  const inj = injection && typeof injection === 'object'
    ? { ...PERSONA_INJECTION_DEFAULTS, ...injection }
    : PERSONA_INJECTION_DEFAULTS
  const personaEnabled = (key === 'kb' && inj.kbUsePersona === true)
    || (key === 'raw' && inj.rawUsePersona === true)
  // raw 裸接口 / kb 有资料无人设：默认都跳过人设注入，返回空人设。
  if ((key === 'raw' || key === 'kb') && !personaEnabled) {
    return {
      ok: true,
      route: key,
      name: '',
      file: '',
      chars: 0,
      text: '',
      limit: 0,
      bare: true,
      error: '',
    }
  }
  if (personaEnabled) {
    const chosen = personas.local || personas.base || personas
    return {
      ...chosen,
      route: key,
      bare: false,
      origin: chosen?.origin ? `${chosen.origin}+personaInjection` : 'personaInjection',
    }
  }
  const chosen = key === 'local'
    ? personas.local
    : (key === 'cloud' ? personas.cloud : personas.base)
  return chosen || personas.base || personas
}

// 两条 route 的人设都必须能加载并通过必需条款校验；
// 覆盖文件缺文件/超上限只回落+告警（问题列表为空），缺必需条款才算配置错误。
export function validatePersonaRoutes(personas) {
  const problems = []
  const warnings = []
  for (const route of ['cloud', 'local']) {
    const item = personas?.[route]
    if (!item) {
      problems.push(`人设(${route}) 未加载`)
      continue
    }
    if (item.fallback) warnings.push(`人设(${route}) 已回落到 personaFile：${item.fallbackReason}`)
    if (!item.ok) {
      problems.push(`人设(${route}) 不可用：${item.error}`)
      continue
    }
    for (const term of REQUIRED_PERSONA_TERMS) {
      if (!item.text.includes(term)) {
        problems.push(`人设(${route})缺少必需条款「${term}」，请检查 ${item.file}`)
      }
    }
  }
  return { problems, warnings }
}

function buildModelRoute(name, section, defaults) {
  const source = isObject(section) ? section : {}
  const baseURL = String(source.baseURL ?? '').trim()
  // apiKey：apiKeyFile 优先（避免默认值 sk-local 覆盖真实密钥）；否则用 apiKey
  const apiKeyFile = String(source.apiKeyFile ?? '').trim()
  let apiKey = ''
  if (apiKeyFile) {
    try {
      apiKey = readFileSync(resolve(apiKeyFile), 'utf8').replace(/^\uFEFF/, '').trim()
    } catch {
      apiKey = ''
    }
  }
  if (!apiKey && typeof source.apiKey === 'string') apiKey = source.apiKey.trim()
  // thinking：透传给 OpenAI 兼容端点（DeepSeek/MiMo 用 {type:'enabled'|'disabled', budget_tokens}）
  const thinking = isObject(source.thinking) ? source.thinking : null
  return {
    name,
    baseURL,
    url: chatCompletionsUrl(baseURL),
    model: String(source.model ?? '').trim(),
    apiKey,
    apiKeyFile,
    thinking,
    maxTokens: Number(source.maxTokens) || defaults.maxTokens,
    timeoutMs: Number(source.timeoutMs) || defaults.timeoutMs,
    temperature: Number.isFinite(Number(source.temperature)) ? Number(source.temperature) : 0.6,
    // raw 裸接口：true = 适配层跳过人设/软开关/表情等一切提示词注入（见 buildUserContent）。
    bare: source.bare === true,
  }
}

function buildRoutes(source) {
  return {
    local: buildModelRoute('local', source.model, MODEL_DEFAULTS.local),
    cloud: buildModelRoute('cloud', source.fallbackModel, MODEL_DEFAULTS.cloud),
  }
}

// 视觉配置归一化：缺字段用 VISION_DEFAULTS；maxTokens 的 base 取 model.maxTokens。
function resolveVisionConfig(source) {
  const section = isObject(source?.vision) ? source.vision : {}
  const baseTokens = Number(source?.model?.maxTokens) > 0
    ? Math.floor(Number(source.model.maxTokens))
    : 1000
  const scopeRaw = String(section.scope ?? '').trim().toLowerCase()
  return {
    enabled: section.enabled === true,
    scope: VISION_SCOPES.includes(scopeRaw) ? scopeRaw : VISION_DEFAULTS.scope,
    model: String(section.model ?? '').trim() || VISION_DEFAULTS.model,
    maxTokens: Number(section.maxTokens) > 0
      ? Math.floor(Number(section.maxTokens))
      : VISION_DEFAULTS.maxTokens,
    maxImages: Number(section.maxImages) > 0
      ? Math.floor(Number(section.maxImages))
      : VISION_DEFAULTS.maxImages,
    maxBytes: Number(section.maxBytes) > 0
      ? Math.floor(Number(section.maxBytes))
      : VISION_DEFAULTS.maxBytes,
    timeoutMs: Number(section.timeoutMs) >= 1000
      ? Math.floor(Number(section.timeoutMs))
      : VISION_DEFAULTS.timeoutMs,
    baseTokens,
  }
}

function visionChatUrl(override = '') {
  const base = String(override ?? '').trim()
    || String(process.env.QQBOT_VISION_BASE_URL ?? '').trim()
    || DEFAULT_VISION_BASE_URL
  return chatCompletionsUrl(base)
}

// raw 裸接口路线（route.bare=true）：只发历史 + 用户原文。
// 不拼人设/硬性要求/示范、不注入软开关、不拼群聊约束、不加表情提示 —— 这是「无提示词」的定义。
export function buildBareMessages(history = [], text = '') {
  const historyMessages = Array.isArray(history)
    ? history
      .filter((message) => message && typeof message === 'object' && typeof message.role === 'string')
      .map((message) => ({ role: message.role, content: message.content }))
    : []
  return [
    ...historyMessages,
    { role: 'user', content: String(text ?? '') },
  ]
}

// v1.10.0：style=system 的 messages 结构。
//   首条 = { role:'system', content: 人设（剥离维护者注释） + HARD_RULES + TOOL_RULES }；
//   历史原样；最后一条 user 只带「用户：原话」。
// v0.3.9：硬性要求/工具纪律从「最后一条 user」搬进 **首条 system**，让静态前缀逐轮完全一致
//   → prompt cache 的公共前缀可命中。动态内容（表情线索 / 群约束 / [[PASS]] 判定指令 / KB 资料）
//   仍然只落在最后一条 user 上，绝不进 system（进了就会让前缀每轮变、缓存全废）。
// 保留「用户：」前缀是为了让 applySoftSwitches / injectUserConstraint（群约束）仍能定位到最后一条用户消息。
export function buildSystemPersonaMessages(personaText, history = [], text = '') {
  const historyMessages = Array.isArray(history)
    ? history
      .filter((message) => message && typeof message === 'object' && typeof message.role === 'string')
      .map((message) => ({ role: message.role, content: message.content }))
    : []
  const persona = stripPersonaMarker(personaText).trim()
  const systemText = [persona, '', ...HARD_RULES, ...TOOL_RULES].join('\n').trim()
  return [
    ...(persona ? [{ role: 'system', content: systemText }] : []),
    ...historyMessages,
    { role: 'user', content: `用户：${String(text ?? '')}` },
  ]
}

// v0.3.0：cloud 路线的输出格式硬约束（bridge 组装时追加到人设末尾，不改进 persona\* 文件）。
// local / kb / raw 路线不注入（小模型/裸接口不折腾）；replySplit.enabled=false 或 mode=punct 也不注入。
export const MARKER_OUTPUT_INSTRUCTION = '【输出格式】把要说的话拆成 1–4 句，每句单独用尖括号包起来，形如：<第一句><第二句>。句子内部不要用尖括号；不要输出任何尖括号之外的文字。'

/** 当前 route 是否需要注入尖括号格式约束；需要则返回约束文本，否则返回 ''。 */
export function markerInstructionFor(source, route) {
  const routeKey = String(route?.label || route?.name || '').trim().toLowerCase()
  const cfg = resolveReplySplit(source).config
  if (cfg.mode !== 'marker') return ''
  if (!splitEnabledFor(cfg, routeKey)) return ''
  return MARKER_OUTPUT_INSTRUCTION
}

// t64 点缀（默认关）：QQBOT_DIGEST_NUDGE=1/on 时才注入 [DIGEST] 可用功能提示——
// 让模型知道可只回标记调用搬屎功能块（执行层从 DB 取内容，模型不生成搬运内容）。
export function digestNudgeText(env = process.env) {
  return digestNudgeEnabled(env) ? DIGEST_NUDGE_INSTRUCTION : ''
}

// 组装最后一条 user：人设 → 软开关 → 表情线索 → 用户原话。
// v1.10.0：personaStyle='system' 时人设改放首条 system 消息（user 只带「用户：原话」），
//   user 模式保持现状。route.personaOnly（raw 且 rawUsePersona=true）只加人设，不注入软开关/群约束/表情。
// 表情提示只在 config.emoji.enabled && scope 命中时插入；线上 8083 路线命中，
// 本地 8081 路线不命中（用户要求只给线上开）。previousSignature 用于同一用户连续相同表情去重。
export function buildUserContent({
  persona,
  history = [],
  text = '',
  attachments = [],
  source,
  route,
  switches = {},
  previousSignature = '',
  constraint = '',
  personaStyle = 'user',
  videoHint = '',
  videoPending = false,
  webHint = '',
  timeHint = '',
  digestNudge = '',
} = {}) {
  const bare = route?.bare === true
  const personaOnly = route?.personaOnly === true
  const style = normalizePersonaStyle(personaStyle)
  const hasPersona = String(persona?.text ?? '').trim() !== ''
  // v0.3.0：cloud 路线的人设末尾追加「尖括号逐句」硬约束（不改 persona 文件；bare 档天然跳过）。
  const markerInstruction = bare ? '' : markerInstructionFor(source, route)
  let personaText = markerInstruction
    ? `${String(persona?.text ?? '').trimEnd()}\n\n${markerInstruction}`
    : String(persona?.text ?? '')
  // t64 点缀（默认关）：开启时在人设末尾追加 [DIGEST] 可用功能提示（bare 档不注入，保 prompt 缓存前缀稳定）。
  const nudgeText = bare ? '' : String(digestNudge ?? '').trim()
  if (nudgeText) personaText = `${personaText}\n\n${nudgeText}`
  const useSystem = style === 'system' && hasPersona && !bare
  const personaMessages = () => (useSystem
    ? buildSystemPersonaMessages(personaText, history, text)
    : buildMessages(personaText, history, text))
  const baseMessages = bare
    ? buildBareMessages(history, text)
    : (personaOnly
      ? (hasPersona ? personaMessages() : buildBareMessages(history, text))
      : injectUserConstraint(applySoftSwitches(personaMessages(), switches), constraint))
  // raw 裸接口 / kb 无人设 / raw 只加人设：关闭表情提示（它也是提示词注入；emoji.scope=cloud 时本来也轮不到 8084/8081）。
  const decision = (bare || personaOnly)
    ? {
      applies: false,
      reason: bare
        ? (route?.name === 'raw' ? 'raw_route' : 'bare_route')
        : 'raw_persona_only',
      scope: String(source?.emoji?.scope ?? ''),
    }
    : shouldInjectEmojiHint({
      emoji: source?.emoji,
      routeName: route?.name || route?.label || '',
      baseURL: route?.baseURL || '',
    })
  const hint = decision.applies
    ? buildEmojiHint({ text, attachments, maxLen: MAX_EMOJI_HINT_CHARS, videoHint, videoPending })
    : ''
  const signature = hint ? emojiSignature({ text, attachments }) : ''
  const deduped = Boolean(hint) && shouldSkipEmojiHint(previousSignature, signature)
  let messages = hint && !deduped ? injectEmojiHint(baseMessages, hint) : baseMessages
  // 视频理解摘要：独立于表情去重（每条视频都是新内容），同样只在非裸路由注入。
  const videoText = String(videoHint ?? '').trim()
  const videoInjected = Boolean(videoText) && !bare && !personaOnly
  if (videoInjected) messages = injectEmojiHint(messages, videoText)
  // 网页抓取正文：独立 user 消息插到最后一条 user 之前（与搜索结果注入同风格），裸路由不注入。
  const webText = String(webHint ?? '').trim()
  const webInjected = Boolean(webText) && !bare && !personaOnly
  if (webInjected) messages = injectNativeWebRefs(messages, webText)
  // t38 时间上下文：与 videoText 同款（独立于表情去重），非裸路由注入，单行【当前时间】。
  const timeText = String(timeHint ?? '').trim()
  const timeInjected = Boolean(timeText) && !bare && !personaOnly
  if (timeInjected) messages = injectEmojiHint(messages, timeText)
  return { messages, decision, hint, signature, deduped, injected: Boolean(hint && !deduped), videoInjected, webInjected, timeInjected }
}

// 群聊约束：拼进最后一条 user 的人设前置里（system 仍为空），只对群通道生效。
export const GROUP_CHAT_CONSTRAINT = '【群聊约束（必须遵守，优先于上文）】这是群聊，说话更要短（≤60字），不刷屏、不复读、不主动连发。'
export const GROUP_EMPTY_MENTION_REPLY = '老大@本鱼是想说啥？'

// 把约束插到「用户：」行之前；找不到用户行就追加到末尾。纯函数，便于单测。
function injectConstraintIntoText(content, constraint) {
  const lines = String(content ?? '').split('\n')
  let userLine = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^\s*用户[：:]/u.test(lines[i])) {
      userLine = i
      break
    }
  }
  if (userLine < 0) return `${content}\n${constraint}`
  const nextLines = lines.slice()
  nextLines.splice(userLine, 0, constraint)
  return nextLines.join('\n')
}

export function injectUserConstraint(messages, constraint = '') {
  const text = String(constraint ?? '').trim()
  if (!text || !Array.isArray(messages) || messages.length === 0) return messages
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user') return messages
  // 文本路径：content 是字符串。
  if (typeof last.content === 'string') {
    return [...messages.slice(0, -1), { ...last, content: injectConstraintIntoText(last.content, text) }]
  }
  // 视觉路径：content 是 [{type:'text',text}, {type:'image_url',...}] 数组。
  if (Array.isArray(last.content)) {
    const parts = last.content.map((part) => ({ ...part }))
    const textPart = parts.find((part) => part?.type === 'text' && typeof part.text === 'string')
    if (textPart) {
      textPart.text = injectConstraintIntoText(textPart.text, text)
    } else {
      parts.push({ type: 'text', text })
    }
    return [...messages.slice(0, -1), { ...last, content: parts }]
  }
  return messages
}

// ---------------------------------------------------------------------------
// v1.5 上下文 token 预算（纯函数；不联网、不读写文件，便于 test-context.mjs 直接断言）
// ---------------------------------------------------------------------------

// 单段文本估算：非 ASCII（中文/全角/emoji）按「字符数 / 1.5」上取整，
// ASCII 按「字符数 / 4」上取整，两者相加。不在这里加消息开销。
export function estimateTextTokens(text) {
  const value = String(text ?? '')
  let nonAscii = 0
  let ascii = 0
  for (const char of value) {
    if (char.codePointAt(0) <= 0x7f) ascii += 1
    else nonAscii += 1
  }
  return Math.ceil(nonAscii / 1.5) + Math.ceil(ascii / 4)
}

// 单条消息 content：字符串按文本估算；多模态数组里 text 走文本估算，
// image_url 只按固定占位 800 计（data URL/base64 原串不计入预算）。
function estimateContentTokens(content) {
  if (typeof content === 'string') return estimateTextTokens(content)
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'image_url' || part.image_url) {
      total += CONTEXT_IMAGE_PLACEHOLDER
    } else if (typeof part.text === 'string') {
      total += estimateTextTokens(part.text)
    }
  }
  return total
}

// messages -> 估算 token；每条消息额外 +4（role/分隔符/请求结构开销）。
export function estimateTokens(messages) {
  if (!Array.isArray(messages)) return 0
  let total = 0
  for (const message of messages) {
    if (!message || typeof message !== 'object' || typeof message.role !== 'string') continue
    total += CONTEXT_MESSAGE_OVERHEAD + estimateContentTokens(message.content)
  }
  return total
}

// 预算配置：正整数优先；非法/缺省回落到 65536（validateConfig 会单独报错）。
export function resolveContextBudget(source) {
  const value = Number(source?.contextTokenBudget)
  if (Number.isFinite(value) && value > 0) return Math.floor(value)
  return CONTEXT_TOKEN_BUDGET
}

// 按路线收紧预算：本地模型（GLM 32k / Qwen3 32k）吃不下 64k，切本地时自动降到更小上限，
// 避免历史一长就 HTTP 400 exceed_context_size。配置形如：
//   "contextTokenBudgetByRoute": { "local": 24576 }
// 缺省/非法时不改（沿用 contextTokenBudget）。
export function resolveBudgetForRoute(source, routeName) {
  const base = resolveContextBudget(source)
  const map = source?.contextTokenBudgetByRoute
  if (!map || typeof map !== 'object') return base
  const cap = Number(map[String(routeName || '')])
  if (Number.isFinite(cap) && cap > 0) return Math.min(base, Math.floor(cap))
  return base
}

// 双约束裁剪：
//   1) 最多 maxTurns 轮（2*maxTurns 条消息，保留最近的）；
//   2) 人设+历史+本轮用户消息+图片占位 <= budget；超出从最旧轮开始丢（每轮 2 条）。
// 边界：连最近 1 轮都放不下时丢掉全部历史，只发本轮（minApplied=true，不报错）。
export function trimHistoryForBudget({
  history = [],
  userMessage = null,
  personaText = '',
  userText = '',
  budget = CONTEXT_TOKEN_BUDGET,
  maxTurns = MAX_CONTEXT_TURNS,
  imageCount = 0,
} = {}) {
  const sourceHistory = (Array.isArray(history) ? history : [])
    .filter((message) => message && typeof message === 'object' && typeof message.role === 'string')
  // v0.2.7：infinity 模式传 Infinity = 不限轮数（仍受下面的 token 预算约束）。
  const rawTurns = Number(maxTurns)
  const turnLimit = rawTurns === Infinity
    ? Infinity
    : Math.max(1, Math.min(MAX_CONTEXT_TURNS, Math.floor(rawTurns || DEFAULT_CONTEXT_TURNS)))
  const maxMessages = turnLimit * 2
  const capped = sourceHistory.length > maxMessages
    ? sourceHistory.slice(-maxMessages)
    : sourceHistory.slice()
  const parsedBudget = Number(budget)
  const budgetTokens = Number.isFinite(parsedBudget) && parsedBudget >= 0
    ? Math.floor(parsedBudget)
    : CONTEXT_TOKEN_BUDGET
  // 本轮用户消息：调用方通常传入已拼好人设/软开关/表情线索的最后一条 user；
  // 纯函数测试也可以只给 personaText + userText，由 buildUserPreamble 拼出同样结构。
  const fixedMessage = userMessage && typeof userMessage === 'object'
    ? userMessage
    : { role: 'user', content: buildUserPreamble(String(personaText ?? ''), String(userText ?? '')) }
  const fixedTokens = estimateTokens([fixedMessage])
    + Math.max(0, Math.floor(Number(imageCount) || 0)) * CONTEXT_IMAGE_PLACEHOLDER

  let kept = capped
  while (kept.length > 2) {
    if (fixedTokens + estimateTokens(kept) <= budgetTokens) break
    kept = kept.slice(2)
  }
  let minApplied = false
  if (kept.length > 0 && fixedTokens + estimateTokens(kept) > budgetTokens) {
    kept = []
    minApplied = true
  }
  const tokensEstimated = fixedTokens + estimateTokens(kept)
  // 本轮单独就超预算：仍发本轮（不能把用户当前消息丢了），只记 min。
  if (tokensEstimated > budgetTokens) minApplied = true

  const droppedMessages = sourceHistory.length - kept.length
  return {
    history: kept,
    turns: Math.ceil(kept.length / 2),
    messages: kept.length,
    droppedTurns: Math.ceil(droppedMessages / 2),
    tokensEstimated,
    budget: budgetTokens,
    maxTurns: turnLimit,
    trimmed: droppedMessages > 0,
    minApplied,
  }
}

// 群/私聊上下文键：私聊=openid；群=group:<group_openid>:<member_openid>（同群不同人隔离）。
export function contextKeyOf({
  channel = 'c2c',
  openid = '',
  groupOpenid = '',
  memberOpenid = '',
} = {}) {
  const member = String(openid || memberOpenid || '').trim()
  if (String(channel).toLowerCase() !== 'group') return member
  const group = String(groupOpenid ?? '').trim()
  if (!group) throw new Error('群聊上下文键需要 groupOpenid')
  return `group:${group}:${member}`
}

// @ 提及清洗：支持「@名字」「＠名字」、名字后跟空白/全角空格、开头/中间/连续多次；
// 名字后紧跟中英文标点时不吞正文（例如 "@大肥鱼，你好" → "你好"）。
// <@!xxx> 这种官方 markdown 提及也一并清掉。
const GROUP_MENTION_MARKUP_RE = /<@!?[^>\s]+>/gu
const GROUP_MENTION_TOKEN_RE = /[@＠][^\s@＠，,。！？!?：:；;、（）()【】\[\]「」『』"'“”‘’…]+/gu

export function cleanGroupMentions(input) {
  const raw = String(input ?? '').replace(/\u0000/g, '').replace(/\u200b/g, '')
  const markupCount = (raw.match(GROUP_MENTION_MARKUP_RE) || []).length
  const namedCount = (raw.match(GROUP_MENTION_TOKEN_RE) || []).length
  let text = raw
    .replace(GROUP_MENTION_MARKUP_RE, ' ')
    .replace(GROUP_MENTION_TOKEN_RE, ' ')
    // 只有 @ 没跟名字（"@ 你好"）也清掉
    .replace(/^[@＠][\s\u3000]+/u, '')
    .replace(/^[\s\u3000，,。.！!？?：:；;、~～\-—]+/u, '')
    .replace(/[ \t\u3000]+/gu, ' ')
    .replace(/\s*\n\s*/gu, '\n')
    .trim()
  return {
    raw,
    text,
    hadMention: markupCount + namedCount > 0,
    mentionCount: markupCount + namedCount,
  }
}

function intInRangeOr(value, fallback, min = 0, max = 20) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  const int = Math.floor(number)
  // 越界视为配置错误：运行时回退默认值（validateConfig 会单独报错）。
  return int < min || int > max ? fallback : int
}

function stringListOf(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = String(item ?? '').trim()
    if (text && !out.includes(text)) out.push(text)
  }
  return out
}

// 群聊配置归一化（校验由 validateConfig 负责；运行时永远拿到可用值）。
export function resolveGroupSettings(source) {
  const section = isObject(source) ? source : {}
  const allowedGroupIds = stringListOf(section.allowedGroupIds)
  return {
    enabled: section.allowGroups === true,
    allowedGroupIds,
    allowAllGroups: allowedGroupIds.length === 0,
    // 缺省由 DEFAULTS.groupMaxContextTurns=20 提供（mergeConfig 后一定存在）；
    // 直接调用且字段缺失/显式写坏时回落 4，与历史行为一致。
    maxContextTurns: intInRangeOr(section.groupMaxContextTurns, 4, 1, MAX_CONTEXT_TURNS),
    rateLimitMsPerMember: intInRangeOr(section.groupRateLimitMsPerMember, 3000, 0, 3_600_000),
    rateLimitMsPerGroup: intInRangeOr(section.groupRateLimitMsPerGroup, 2000, 0, 3_600_000),
  
    // v0.3.10：默认忽略「其他机器人」的消息，避免两个机器人互相回话形成永动循环。
    //   author.bot===true 已在调用处拦一次；这里补两类平台可能不下发 bot 标记的情况：
    //   ① 已知机器人 openid 黑名单；② 昵称命中机器人样式词。
    ignoreBots: section.ignoreBots !== false,
    ignoreBotOpenIds: stringListOf(section.ignoreBotOpenIds),
    ignoreBotNamePatterns: Array.isArray(section.ignoreBotNamePatterns)
      ? section.ignoreBotNamePatterns.map((v) => String(v ?? '').trim()).filter(Boolean)
      : ['机器人', '小助手', '助手Bot', 'Bot', 'GPT', 'AI助理'],
  }
}

/**
 * v0.3.10：判断一条群消息的作者是否为「其他机器人」。
 *   返回命中的理由字符串（用于日志），否则空串。
 *   判据顺序：author.bot → openid 黑名单 → 昵称样式词（大小写不敏感包含匹配）。
 */
export function botAuthorReason(author, settings) {
  const src = isObject(author) ? author : {}
  if (src.bot === true || src.is_bot === true || src.isBot === true) return 'flag'
  if (!settings || settings.ignoreBots === false) return ''
  const openid = String(src.member_openid ?? src.openid ?? src.id ?? '').trim()
  const blacklist = Array.isArray(settings.ignoreBotOpenIds) ? settings.ignoreBotOpenIds : []
  if (openid && blacklist.includes(openid)) return 'openid'
  const name = String(src.username ?? src.nick ?? '').trim()
  if (name) {
    const patterns = Array.isArray(settings.ignoreBotNamePatterns) ? settings.ignoreBotNamePatterns : []
    const lower = name.toLowerCase()
    for (const pattern of patterns) {
      const needle = String(pattern ?? '').trim().toLowerCase()
      if (needle && lower.includes(needle)) return `name:${pattern}`
    }
  }
  return ''
}
// 限流提示文案归一化：缺省/空白回退默认；超长按字符截断（默认上限 30 字）。
export function normalizeRateLimitReplyText(value, fallback = '') {
  const text = String(value ?? '').trim()
  if (!text) return fallback
  const chars = [...text]
  return chars.length > RATE_LIMIT_REPLY_MAX_CHARS
    ? chars.slice(0, RATE_LIMIT_REPLY_MAX_CHARS).join('')
    : text
}

// rateLimitReply 支持 { private, group } 对象或单个字符串（两通道共用）。
export function resolveRateLimitReply(source) {
  const raw = source?.rateLimitReply
  if (typeof raw === 'string') {
    const shared = normalizeRateLimitReplyText(raw, '')
    if (shared) return { private: shared, group: shared }
  }
  const section = isObject(raw) ? raw : {}
  return {
    private: normalizeRateLimitReplyText(section.private, RATE_LIMIT_REPLY_DEFAULTS.private),
    group: normalizeRateLimitReplyText(section.group, RATE_LIMIT_REPLY_DEFAULTS.group),
  }
}

// 限流提示去重闸门：同 key 在 windowMs 内只放行一次；时间可注入，便于单测 30s 边界。
// 超过 windowMs 的记录在后续调用时清掉；另有 maxKeys 硬上限防异常 key 撑爆内存。
export function createRateLimitReplyGate({
  windowMs = RATE_LIMIT_REPLY_DEDUPE_MS,
  now = () => Date.now(),
  maxKeys = RATE_LIMIT_REPLY_MAX_KEYS,
} = {}) {
  const lastAt = new Map()
  const window = Math.max(0, Number(windowMs) || 0)
  const cap = Math.max(1, Math.floor(Number(maxKeys) || 1))

  function prune(nowMs) {
    for (const [key, ts] of lastAt) {
      if (nowMs - ts >= window) lastAt.delete(key)
    }
    while (lastAt.size > cap) {
      const oldest = lastAt.keys().next().value
      if (oldest === undefined) break
      lastAt.delete(oldest)
    }
  }

  function allow(key) {
    const id = String(key ?? '').trim()
    if (!id) return { allowed: false, retryAfterMs: window, reason: 'empty-key' }
    const nowMs = now()
    const previous = lastAt.get(id)
    if (previous !== undefined && nowMs - previous < window) {
      return { allowed: false, retryAfterMs: Math.max(0, window - (nowMs - previous)) }
    }
    lastAt.set(id, nowMs)
    // 过期清理 + 硬上限：超过容量（或到常用阈值）才扫一遍，避免每条限流都全表遍历。
    if (lastAt.size > cap || lastAt.size >= 32) prune(nowMs)
    return { allowed: true, retryAfterMs: 0 }
  }

  return { allow, size: () => lastAt.size, prune: () => prune(now()) }
}

// 群内上下文轮数：/ctx 的运行时覆盖优先，否则用 config.groupMaxContextTurns（默认 20）。
export function resolveGroupContextTurns(source, runtime) {
  const value = Number(runtime?.ctx)
  if (Number.isInteger(value) && value >= 1 && value <= MAX_CONTEXT_TURNS) return value
  return resolveGroupSettings(source).maxContextTurns
}

// 一条群消息的配额主体：群 + 用户都要计（群维度用 group_openid，用户维度用 member_openid）。
// 顺序固定为 group → user，拦截时优先报群额度。
export function groupQuotaSubjects(data) {
  const author = isObject(data?.author) ? data.author : {}
  const groupOpenid = String(data?.group_openid ?? data?.groupOpenId ?? '').trim()
  const memberOpenid = String(
    author.member_openid ?? author.user_openid ?? author.id ?? '',
  ).trim()
  const subjects = []
  if (groupOpenid) subjects.push({ scope: 'group', key: groupOpenid })
  if (memberOpenid) subjects.push({ scope: 'user', key: memberOpenid })
  return subjects
}

// t18 B2：语音按需开关 —— 关闭时零副作用（不下载、不解码、不 spawn、不探测本地引擎）。
// ASR：config.voice.asr.enabled 显式优先；否则沿用 voice.enabled；两者都没配 → 开（沿用既有行为）。
export function resolveAsrEnabled(source = {}) {
  const voice = isObject(source?.voice) ? source.voice : {}
  const asr = isObject(voice.asr) ? voice.asr : {}
  if (asr.enabled === false) return false
  if (asr.enabled === true) return true
  return voice.enabled !== false
}

// TTS：config.voice.tts.enabled 显式优先；否则沿用 config.tts.enabled（旧语义：缺省=关）。
export function resolveTtsEnabled(source = {}) {
  const tts = isObject(source?.tts) ? source.tts : {}
  const voice = isObject(source?.voice) ? source.voice : {}
  const nested = isObject(voice.tts) ? voice.tts.enabled : undefined
  if (nested === false) return false
  if (nested === true) return true
  return tts.enabled === true
}

// 纯决策（可注入测试）：enabled=false 时第一分支直接 skip/disabled，
// 不读 pref/quota，也不碰任何引擎（因此不会 ping 8092、不会尝试拉起本地 cosyvoice）。
export function planVoiceReplyDecision({
  enabled = false,
  userOpenid = '',
  pref = null,
  quota = null,
  replyText = '',
  channel = '',
  config = {},
} = {}) {
  if (enabled !== true) return { action: 'skip', reason: 'disabled' }
  const key = String(userOpenid ?? '').trim()
  if (!key) return { action: 'skip', reason: 'no_openid' }
  if (!pref || pref.enabled !== true) return { action: 'skip', reason: 'user_off' }
  if (quota && quota.over) return { action: 'skip', reason: 'quota', quota }
  const speech = sanitizeSpeechText(replyText, config?.maxChars)
  if (!speech.text) return { action: 'skip', reason: 'empty_text' }
  return { action: 'send', key, channel, speech, quota, voice: pref.voice || config?.voice }
}

export function groupMessagesPath(groupOpenid) {
  const id = String(groupOpenid ?? '').trim()
  if (!id) throw new Error('群 openid 为空，无法构造发送路径')
  return `/v2/groups/${encodeURIComponent(id)}/messages`
}

// 被动回复群消息必须带 msg_id；v0.2.7 起支持 msg_seq：
// 同一 msg_id 回复多条时必须给不同 msg_seq（平台说明：相同 msg_id+msg_seq 会失败 40054005，
// 每个 msg_id 最多回 5 次），因此分句逐条发送不能省略它。
export function buildGroupMessageBody(content, msgId, msgSeq) {
  const text = String(content ?? '').trim()
  if (!text) throw new Error('群消息内容为空')
  const id = String(msgId ?? '').trim()
  if (!id) throw new Error('群被动回复需要 msg_id')
  const body = { content: text, msg_type: 0, msg_id: id }
  if (Number.isInteger(msgSeq) && msgSeq > 0) body.msg_seq = msgSeq
  return body
}

// 主动群消息（没有被动 msg_id 窗口）：只允许 content + msg_type。
// 平台口径（README-通知.md:20-21）：主动消息一旦带 msg_id/msg_seq 就判 40034024，因此必须一律不带。
export function buildGroupActiveMessageBody(content) {
  const text = String(content ?? '').trim()
  if (!text) throw new Error('群消息内容为空')
  return { content: text, msg_type: 0 }
}

// bridge 内部为主动推送合成的假事件 id（PROACTIVE_<group>_<ts>）：不是平台下发的被动凭据，
// 绝不能当 msg_id/msg_seq 用——带了就是 40034024。判断用 trim 后的前缀，大小写按原样。
export function isSyntheticProactiveMsgId(msgId) {
  const id = String(msgId ?? '').trim()
  if (!id) return false
  return id.startsWith('PROACTIVE_') || id.startsWith('AT_')
}

// t9 L3：平台级抑制码——40034105=无权限、40034100=频控。
// 这两个不是代码 bug，重试只会继续刷平台侧失败；命中后记一次 proactive_suppressed（群/码/到期），
// 该群 24h 内不再「主动」推送（被动回复完全不受影响），同群同码不重复刷日志。
export const PROACTIVE_SUPPRESS_CODES = Object.freeze([40034105, 40034100])
export const PROACTIVE_SUPPRESS_MS = 24 * 60 * 60 * 1000

export function createProactiveSuppressor({
  log = () => {},
  ttlMs = PROACTIVE_SUPPRESS_MS,
} = {}) {
  const ttl = Math.max(60_000, Number(ttlMs) || PROACTIVE_SUPPRESS_MS)
  const state = new Map()
  const keyOf = (groupOpenid) => String(groupOpenid ?? '').trim()
  const isSuppressed = (groupOpenid, atMs = Date.now()) => {
    const key = keyOf(groupOpenid)
    if (!key) return false
    const entry = state.get(key)
    if (!entry) return false
    if (atMs >= entry.until) {
      state.delete(key)
      return false
    }
    return true
  }
  // 返回 true 表示这次真的记了日志（同群同码重复命中返回 false，避免刷屏）。
  const note = (groupOpenid, code, atMs = Date.now()) => {
    const key = keyOf(groupOpenid)
    const numeric = Number(code)
    if (!key || !Number.isFinite(numeric)) return false
    const entry = state.get(key)
    const alreadyNoted = Boolean(entry) && entry.code === numeric && atMs < entry.until
    const until = atMs + ttl
    state.set(key, { code: numeric, until, notedAt: atMs })
    if (alreadyNoted) return false
    log('warn', 'proactive_suppressed', {
      groupOpenid: String(key).slice(0, 80),
      code: numeric,
      reason: numeric === 40034105 ? 'no_permission' : 'rate_limited',
      ttlMs: ttl,
      until: new Date(until).toISOString(),
    })
    return true
  }
  const snapshot = () => [...state.entries()].map(([groupOpenid, value]) => ({ groupOpenid, ...value }))
  return { isSuppressed, note, snapshot }
}

// 群限流双档：成员 3s（默认）/ 群 2s（默认）。纯函数便于单测。
export function evaluateGroupRateLimit({
  memberLastAt = 0,
  groupLastAt = 0,
  nowMs = Date.now(),
  memberLimitMs = 3000,
  groupLimitMs = 2000,
} = {}) {
  const memberWaitMs = Math.max(0, Math.floor(memberLimitMs) - (nowMs - Number(memberLastAt || 0)))
  const groupWaitMs = Math.max(0, Math.floor(groupLimitMs) - (nowMs - Number(groupLastAt || 0)))
  return {
    limited: memberWaitMs > 0 || groupWaitMs > 0,
    memberWaitMs,
    groupWaitMs,
  }
}

// 群版不可用文案：与私聊同一可用性快照，只换称呼与「群里安静」口径。
export function groupUnavailableReply(snapshot) {
  if (!snapshot || snapshot.state === 'open') return ''
  if (snapshot.state === 'closed') {
    const nextOpen = snapshot.nextOpenText || snapshot.nextOpen || '明天'
    return `本鱼下班啦，${nextOpen} 再开张，群里先安静会儿`
  }
  if (snapshot.state === 'maintenance') {
    if (snapshot?.maintenance?.untilKnown && snapshot.maintenance.untilText) {
      return `本鱼在检修，预计 ${snapshot.maintenance.untilText} 回来`
    }
    return '本鱼在检修，预计时间还没定，群里先安静会儿'
  }
  return ''
}

// ---------------------------------------------------------------------------
// 每日 token 配额：接线（计数/判定都在 quota.mjs，这里只负责事件与文案）
// ---------------------------------------------------------------------------

// 私聊配额主体：user/openid。群聊用 groupQuotaSubjects()（group + user 双主体），
// 两者最终都走 quota.mjs 的 checkQuota/recordQuotaUsage，不复制计数逻辑。
function quotaSubjectOf(data) {
  const author = isObject(data?.author) ? data.author : {}
  const groupOpenid = String(data?.group_openid ?? data?.groupOpenId ?? '').trim()
  const userOpenid = String(author.user_openid ?? author.member_openid ?? author.id ?? '').trim()
  if (groupOpenid) return { scope: 'group', key: groupOpenid, userOpenid }
  return { scope: 'user', key: userOpenid, userOpenid }
}

function quotaSettingsOf(source) {
  return normalizeQuotaConfig(source?.quota)
}

// ---------------------------------------------------------------------------
// v0.2.2：今日「联网资料估算 token」计数（独立小账本，不塞进 quota-<date>.json，
// 因为 normalizeQuotaState 只认 date/users/groups，扩展字段会被丢掉）。
//   state\kb-ref-<YYYY-MM-DD>.json
//   { date, users: { <key>: { webChars, webEst, refChars, refEst, requests, lastAt } }, groups: {...}, updatedAt }
// 口径：webChars/refChars 来自 KB 响应头 x-kb-web-chars / x-kb-ref-chars；
//       webEst = estimateRefTokens(webChars)（与 estimateTextTokens 同口径，中文基准）。
// 纯函数 + 可注入 stateDir/now，测试写临时目录，不碰生产 state。
// ---------------------------------------------------------------------------
export function kbRefCounterFilePath(stateDir, now = Date.now()) {
  const dir = String(stateDir ?? '').trim()
  return join(dir, `kb-ref-${quotaDateOf(now)}.json`)
}

export function emptyKbRefCounter(date = quotaDateOf()) {
  const stamp = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : quotaDateOf()
  return { date: stamp, users: {}, groups: {}, updatedAt: '' }
}

function normalizeKbRefRecord(raw) {
  const source = isObject(raw) ? raw : {}
  const num = (value) => Math.max(0, Math.floor(Number(value) || 0))
  return {
    webChars: num(source.webChars),
    webEst: num(source.webEst),
    refChars: num(source.refChars),
    refEst: num(source.refEst),
    requests: num(source.requests),
    lastAt: String(source.lastAt ?? '').trim(),
  }
}

export function normalizeKbRefCounter(raw, date = quotaDateOf()) {
  const stamp = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : quotaDateOf()
  if (!isObject(raw) || String(raw.date ?? '').trim() !== stamp) return emptyKbRefCounter(stamp)
  const bucket = (value) => {
    const out = {}
    if (!isObject(value)) return out
    for (const [key, record] of Object.entries(value)) {
      const name = String(key ?? '').trim()
      if (name) out[name] = normalizeKbRefRecord(record)
    }
    return out
  }
  return {
    date: stamp,
    users: bucket(raw.users),
    groups: bucket(raw.groups),
    updatedAt: String(raw.updatedAt ?? '').trim(),
  }
}

function readKbRefCounterState(stateDir, now = Date.now()) {
  const date = quotaDateOf(now)
  try {
    const text = readFileSync(kbRefCounterFilePath(stateDir, now), 'utf8').replace(/^\uFEFF/, '')
    return normalizeKbRefCounter(JSON.parse(text), date)
  } catch {
    return emptyKbRefCounter(date)
  }
}

export function readKbRefCounter({ stateDir, scope = 'user', key = '', now = Date.now() } = {}) {
  const state = readKbRefCounterState(stateDir, now)
  const name = String(key ?? '').trim()
  const bucketName = String(scope).toLowerCase() === 'group' ? 'groups' : 'users'
  const record = name && isObject(state[bucketName]) ? state[bucketName][name] : null
  const value = normalizeKbRefRecord(record)
  return { date: state.date, ...value }
}

export function addKbRefCounter({ stateDir, scope = 'user', key = '', webChars = 0, refChars = 0, now = Date.now() } = {}) {
  const name = String(key ?? '').trim()
  if (!String(stateDir ?? '').trim() || !name) return normalizeKbRefRecord(null)
  const date = quotaDateOf(now)
  const state = readKbRefCounterState(stateDir, now)
  const bucketName = String(scope).toLowerCase() === 'group' ? 'groups' : 'users'
  if (!isObject(state[bucketName])) state[bucketName] = {}
  const current = normalizeKbRefRecord(state[bucketName][name])
  const web = Math.max(0, Math.floor(Number(webChars) || 0))
  const ref = Math.max(0, Math.floor(Number(refChars) || 0))
  const next = {
    webChars: current.webChars + web,
    webEst: current.webEst + estimateRefTokens(web),
    refChars: current.refChars + ref,
    refEst: current.refEst + estimateRefTokens(ref),
    requests: current.requests + 1,
    lastAt: new Date(Number(now) || Date.now()).toISOString(),
  }
  state[bucketName][name] = next
  state.updatedAt = next.lastAt
  saveJsonAtomic(kbRefCounterFilePath(stateDir, now), state)
  return next
}

// 清零某用户/某群的当日联网资料估算（/quota reset 时同步，避免出现「已用 0 / 100k（含联网资料约 1.2k）」）。
export function resetKbRefCounter({ stateDir, scope = 'user', key = '', now = Date.now() } = {}) {
  const name = String(key ?? '').trim()
  if (!String(stateDir ?? '').trim() || !name) return { removed: false, before: 0, beforeChars: 0 }
  const state = readKbRefCounterState(stateDir, now)
  const bucketName = String(scope).toLowerCase() === 'group' ? 'groups' : 'users'
  const current = isObject(state[bucketName]) ? state[bucketName][name] : null
  if (!isObject(current)) return { removed: false, before: 0, beforeChars: 0 }
  const normalized = normalizeKbRefRecord(current)
  delete state[bucketName][name]
  state.updatedAt = new Date(Number(now) || Date.now()).toISOString()
  saveJsonAtomic(kbRefCounterFilePath(stateDir, now), state)
  return { removed: true, before: normalized.webEst, beforeChars: normalized.webChars }
}

// ---------------------------------------------------------------------------
// v0.3.9：今日 prompt 缓存命中账本（独立小账本，与 kb-ref 同款，不塞进 quota-<date>.json，
// 因为 normalizeQuotaState 只认 date/users/groups，扩展字段会被丢掉；也不动配额语义）。
//   state\cache-<YYYY-MM-DD>.json
//   { date, users: { <key>: { hit, miss, prompt, requests, lastAt } }, groups: {...}, updatedAt }
// 口径：hit / miss 只来自 extractUsage 读到的**显式**字段（缺失记 0，绝不拿 prompt-hit 反推）；
//       prompt = 上游 prompt_tokens 原值（含缓存命中部分），只在「有 hit 没 miss」时用于算命中率。
// ---------------------------------------------------------------------------
export function cacheStatsFilePath(stateDir, now = Date.now()) {
  const dir = String(stateDir ?? '').trim()
  return join(dir, `cache-${quotaDateOf(now)}.json`)
}

export function emptyCacheStats(date = quotaDateOf()) {
  const stamp = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : quotaDateOf()
  return { date: stamp, users: {}, groups: {}, updatedAt: '' }
}

function normalizeCacheStatsRecord(raw) {
  const source = isObject(raw) ? raw : {}
  const num = (value) => Math.max(0, Math.floor(Number(value) || 0))
  return {
    hit: num(source.hit),
    miss: num(source.miss),
    prompt: num(source.prompt),
    requests: num(source.requests),
    lastAt: String(source.lastAt ?? '').trim(),
  }
}

export function normalizeCacheStats(raw, date = quotaDateOf()) {
  const stamp = /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : quotaDateOf()
  if (!isObject(raw) || String(raw.date ?? '').trim() !== stamp) return emptyCacheStats(stamp)
  const bucket = (value) => {
    const out = {}
    if (!isObject(value)) return out
    for (const [key, record] of Object.entries(value)) {
      const name = String(key ?? '').trim()
      if (name) out[name] = normalizeCacheStatsRecord(record)
    }
    return out
  }
  return {
    date: stamp,
    users: bucket(raw.users),
    groups: bucket(raw.groups),
    updatedAt: String(raw.updatedAt ?? '').trim(),
  }
}

// 命中率：有 miss 用 hit/(hit+miss)；没有 miss 字段时退化为 hit/prompt；都算不出来 → null（不编）。
export function cacheHitRateOf({ hit = 0, miss = null, prompt = 0 } = {}) {
  const h = Math.max(0, Math.floor(Number(hit) || 0))
  const m = miss === null || miss === undefined ? null : Math.max(0, Math.floor(Number(miss) || 0))
  if (m !== null && h + m > 0) return Math.round((h / (h + m)) * 10000) / 10000
  if (m === null && Number(prompt) > 0) return Math.round((h / Number(prompt)) * 10000) / 10000
  return null
}

function readCacheStatsState(stateDir, now = Date.now()) {
  try {
    const text = readFileSync(cacheStatsFilePath(stateDir, now), 'utf8').replace(/^\uFEFF/, '')
    return normalizeCacheStats(JSON.parse(text), quotaDateOf(now))
  } catch {
    return emptyCacheStats(quotaDateOf(now))
  }
}

export function readCacheStats({ stateDir, scope = 'user', key = '', now = Date.now() } = {}) {
  const state = readCacheStatsState(stateDir, now)
  const name = String(key ?? '').trim()
  const bucketName = String(scope).toLowerCase() === 'group' ? 'groups' : 'users'
  const record = name && isObject(state[bucketName]) ? state[bucketName][name] : null
  const value = normalizeCacheStatsRecord(record)
  return {
    date: state.date,
    ...value,
    hitRate: value.requests > 0 ? cacheHitRateOf(value) : null,
  }
}

export function addCacheStats({ stateDir, scope = 'user', key = '', hit = null, miss = null, prompt = null, now = Date.now() } = {}) {
  const name = String(key ?? '').trim()
  if (!String(stateDir ?? '').trim() || !name) return normalizeCacheStatsRecord(null)
  const state = readCacheStatsState(stateDir, now)
  const bucketName = String(scope).toLowerCase() === 'group' ? 'groups' : 'users'
  if (!isObject(state[bucketName])) state[bucketName] = {}
  const current = normalizeCacheStatsRecord(state[bucketName][name])
  const next = {
    hit: current.hit + Math.max(0, Math.floor(Number(hit) || 0)),
    miss: current.miss + Math.max(0, Math.floor(Number(miss) || 0)),
    prompt: current.prompt + Math.max(0, Math.floor(Number(prompt) || 0)),
    requests: current.requests + 1,
    lastAt: new Date(Number(now) || Date.now()).toISOString(),
  }
  state[bucketName][name] = next
  state.updatedAt = next.lastAt
  saveJsonAtomic(cacheStatsFilePath(stateDir, now), state)
  return next
}

// 一次模型调用的缓存度量日志（字段名按需求固定：route/model/promptTokens/completionTokens/
// cacheHitTokens/cacheMissTokens/cacheHitRate；没有的字段给 null，不编数）。
export function buildLlmUsageLog({ route = '', model = '', usage } = {}) {
  const extracted = extractUsage(usage)
  return {
    route: route || null,
    model: model || null,
    promptTokens: extracted.promptTokens,
    completionTokens: extracted.completionTokens,
    cacheHitTokens: extracted.cacheHitTokens,
    cacheMissTokens: extracted.cacheMissTokens,
    cacheSource: extracted.cacheSource,
    cacheHitRate: extracted.cacheHitRate,
  }
}

// 一次模型调用后的缓存审计：①记一条 llm_usage（键名按需求固定）；②按主体累加当日缓存账本。
// 放在「模型返回之后、后续空回复/记账分支之前」，保证空回复那次调用也留下痕迹。
export function recordLlmUsageAudit({ log, route = '', model = '', usage, subjects = [], stateDir = STATE_DIR, now = Date.now() }) {
  const fields = buildLlmUsageLog({ route, model, usage })
  log('info', 'llm_usage', fields)
  for (const subject of subjects) {
    const key = String(subject?.key ?? '').trim()
    if (!key) continue
    addCacheStats({
      stateDir,
      scope: String(subject?.scope ?? 'user'),
      key,
      hit: fields.cacheHitTokens,
      miss: fields.cacheMissTokens,
      prompt: fields.promptTokens,
      now,
    })
  }
  return fields
}

// /quota 展示串：有联网资料用量时按需求写成「已用 X / 100k（含联网资料约 Y token）」，
// 没有时保持旧格式「X / 100k」，避免旧文案/测试漂移。纯函数。
export function formatQuotaPairText(used, limit, kbEstUsage = 0) {
  const pair = formatUsagePair(used, limit)
  const est = Math.max(0, Math.floor(Number(kbEstUsage) || 0))
  return est > 0 ? `已用 ${pair}（含联网资料约 ${formatUsage(est)} token）` : pair
}

// /quota 指令用的只读快照：数字与展示串都算好，commands.mjs 不需要 import 本模块。
export function buildQuotaInfo({ store, source, ownerOpenId, scope = 'user', key = '', stateDir = STATE_DIR }) {
  const settings = quotaSettingsOf(source)
  const scopeName = String(scope).toLowerCase() === 'group' ? 'group' : 'user'
  const limits = quotaLimitsFor(settings, { scope: scopeName, key, ownerOpenId })
  const check = checkQuota({ scope: scopeName, key, limits, state: store.state(), nowMs: Date.now() })
  // v0.2.2：今日联网资料估算 token（单独账本；没有记录时显示 0，不编数）。
  const kbRef = readKbRefCounter({ stateDir, scope: scopeName, key: check.key, now: Date.now() })
  // v0.3.9：当日 prompt 缓存命中（独立账本；没有记录时 hit=0/requests=0，commands.mjs 显示「暂无数据」）。
  const cacheStats = readCacheStats({ stateDir, scope: scopeName, key: check.key, now: Date.now() })
  // v0.2.2：/quota 展示串（含「联网资料约 Y token」；Y=0 时保持旧格式，兼容旧测试/文案）。
  const pairText = formatQuotaPairText(check.used, check.limit, kbRef.webEst)
  return {
    enabled: settings.enabled,
    scope: scopeName,
    key: check.key,
    date: check.date,
    used: check.used,
    limit: check.limit,
    remaining: check.remaining,
    requests: check.requests,
    lastAt: check.lastAt,
    warn: check.warn,
    warned: check.warned,
    exempt: check.exempt,
    resetAt: check.resetAt,
    ratio: check.ratio,
    usedText: formatUsage(check.used),
    limitText: formatUsage(check.limit),
    remainingText: formatUsage(check.remaining),
    pairText,
    // v0.2.2：联网资料口径（字符与估算 token；估算 = 非 ASCII 字符/1.5，与上下文预算同口径）
    kbRefChars: kbRef.webChars,
    kbRefTokens: kbRef.webEst,
    kbRefText: formatUsage(kbRef.webEst),
    kbRefRequests: kbRef.requests,
    // v0.3.9：prompt 缓存命中（当日累计；上游没回缓存字段时 requests=0，展示层写「暂无数据」）
    cacheHitTokens: cacheStats.hit,
    cacheMissTokens: cacheStats.miss,
    cachePromptTokens: cacheStats.prompt,
    cacheRequests: cacheStats.requests,
    cacheHitRate: cacheStats.hitRate,
    cacheFile: cacheStatsFilePath(stateDir, Date.now()),
    perUserDailyText: formatUsage(settings.perUserDaily),
    perGroupDailyText: formatUsage(settings.perGroupDaily),
    warnAtRatio: settings.warnAtRatio,
    ownerExempt: settings.ownerExempt,
    exemptOpenIds: settings.exemptOpenIds.slice(),
    // 口径说明（commands.mjs 冻结，只能挂在 owner 版最后一行「文件」后展示）
    file: `${store.file()}（口径：联网资料随主请求计入 usage；走压缩时摘要那次模型调用单独计量、不计入主请求 usage）`,
  }
}

// 请求成功后记账（失败不调用）。usage 缺失时不猜固定值：只记一条 quota_usage_missing。
// 日志字段避开 token 字样（日志脱敏规则会把含 token 的键打码，证据要能看见数字）。
// v0.2.2：kbRef = { refChars, webChars } 时同时累加当日联网资料账本（配额关闭也照记，便于 /quota 展示）。
function recordQuotaUsage({ store, log, source, scope, key, usage, route = '', kbRef = null }) {
  const settings = quotaSettingsOf(source)
  const refChars = Math.max(0, Math.floor(Number(kbRef?.refChars) || 0))
  const webChars = Math.max(0, Math.floor(Number(kbRef?.webChars) || 0))
  if (refChars > 0 || webChars > 0) {
    const record = addKbRefCounter({
      stateDir: STATE_DIR, scope, key, webChars, refChars, now: Date.now(),
    })
    log('info', 'kb_ref_usage', {
      scope,
      key: truncate(key, 48),
      chars: refChars,
      webChars,
      estUsage: estimateRefTokens(refChars),
      webEstUsage: estimateRefTokens(webChars),
      dayEstUsage: record.webEst,
      dayRequests: record.requests,
      route: route || null,
    })
  }
  if (!settings.enabled) return { enabled: false, recorded: false, estimated: false, tokens: 0, used: 0 }
  const extracted = extractUsage(usage)
  const base = {
    scope,
    key: truncate(key, 48),
    route: route || null,
    delta: extracted.tokens,
    usageEstimated: extracted.estimated,
    // 兼容需求里的字面写法 usage_estimated:true（两个键同值，方便日志检索）
    usage_estimated: extracted.estimated,
    usageSource: extracted.source,
  }
  if (extracted.source === 'missing') {
    const record = quotaRecordOf(store.state(), scope, key)
    const used = record ? Math.max(0, Math.floor(Number(record.tokens) || 0)) : 0
    log('warn', 'quota_usage_missing', { ...base, used, note: '上游未返回 usage，未计入（不猜固定值）' })
    return { ...extracted, scope, key, enabled: true, recorded: false, used }
  }
  const record = addUsage({ scope, key, tokens: extracted.tokens, state: store.state(), nowMs: Date.now() })
  store.save()
  log('info', 'quota_usage', {
    ...base,
    used: record.tokens,
    requests: record.requests,
    limit: quotaLimitsFor(settings, { scope, key, ownerOpenId: '' }).limit,
  })
  return {
    ...extracted,
    scope,
    key,
    enabled: true,
    recorded: true,
    used: record.tokens,
    requests: record.requests,
  }
}

// ---------------------------------------------------------------------------
// 调试指令系统：状态文件 / 运行时端点 / 脱敏 / 状态快照
// ---------------------------------------------------------------------------

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

function defaultRuntimeState() {
  return {
    version: 1,
    admin: { ownerOpenId: '', lastAdminOpenId: '' },
    debug: false,
    model: 'config',
    ctx: null,
    kb: true,
    web: 'auto',
    think: null,
    // v0.2.7：infinity 模式开关（持久化；仅 route=cloud 生效）。null = 未设置，采用 config 默认。
    infinity: null,
    // v0.3.4：向量触发的前端可调项（/infinity cooldown|threshold|mode 写入；null = 跟随 config）。
    // 与 config 合并时 runtime 优先；锚点不在这里（独立 state\infinity-anchors.json）。
    infinityTuning: {
      mode: null,
      threshold: null,
      perGroupPerMinute: null,
      memberCooldownMs: null,
      // v0.3.5：活跃态（/infinity active 写入；null = 跟随 config）。
      active: { enabled: null, windowMs: null, threshold: null, refreshOnHit: null },
    },
    updatedAt: '',
  }
}

function saveJsonAtomic(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, text, 'utf8')
      return true
    } catch {
      return false
    }
  }
}

// ---------------------------------------------------------------------------
// v0.3.3 记忆持久化（对话历史 + 群记忆）
//   - 纯函数/可注入时钟与定时器：resolveMemoryConfig / createHistoryPersistence /
//     createGroupMemoryPersistence 都能在 test-memory.mjs 里用临时目录 + 假时钟验证；
//   - 写盘走 saveJsonAtomic（tmp + rename），异步失败只记 warn，绝不影响聊天主链路；
//   - 文件名 safe(openid)：openid 本身是十六进制安全字符，其它字符统一替换为 `_`。
// ---------------------------------------------------------------------------

/** openid / contextKey → 安全文件名（不含路径分隔符与冒号）。 */
export function safeMemoryId(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/gu, '_') || '_'
}

/** 归一化 config.memory；非法值回落默认并给出 warning（不抛错、不阻塞启动）。 */
export function resolveMemoryConfig(source) {
  const raw = isObject(source?.memory) ? source.memory : {}
  const warnings = []
  if (source?.memory !== undefined && !isObject(source.memory)) {
    warnings.push('memory 必须是对象（当前不是），已按默认值处理')
  }
  const config = {
    persist: MEMORY_DEFAULTS.persist,
    dir: MEMORY_DEFAULTS.dir,
    groupDir: MEMORY_DEFAULTS.groupDir,
    maxTurns: MEMORY_DEFAULTS.maxTurns,
    idleExpireMs: MEMORY_DEFAULTS.idleExpireMs,
    flushDebounceMs: MEMORY_DEFAULTS.flushDebounceMs,
  }

  if (raw.persist !== undefined) {
    if (typeof raw.persist === 'boolean') config.persist = raw.persist
    else warnings.push(`memory.persist 需是布尔值（当前: ${JSON.stringify(raw.persist)}），已按 ${MEMORY_DEFAULTS.persist} 处理`)
  }
  for (const key of ['dir', 'groupDir']) {
    if (raw[key] === undefined) continue
    if (typeof raw[key] !== 'string' || !raw[key].trim()) {
      warnings.push(`memory.${key} 需是非空字符串路径（当前: ${JSON.stringify(raw[key])}），已回落 ${MEMORY_DEFAULTS[key]}`)
      continue
    }
    config[key] = raw[key].trim()
  }
  const intRange = (key, min, max) => {
    if (raw[key] === undefined) return
    const n = Number(raw[key])
    if (Number.isInteger(n) && n >= min && n <= max) config[key] = n
    else warnings.push(`memory.${key} 需是 ${min}~${max} 的整数（当前: ${JSON.stringify(raw[key])}），已回落 ${MEMORY_DEFAULTS[key]}`)
  }
  intRange('maxTurns', 1, MAX_CONTEXT_TURNS)
  intRange('idleExpireMs', 0, 30 * 24 * 60 * 60 * 1000)
  intRange('flushDebounceMs', 0, 60_000)
  return { config, warnings }
}

/** config.memory 的 dir/groupDir（相对 config.official.json 所在目录）→ 绝对路径。 */
export function resolveMemoryDirs(config = MEMORY_DEFAULTS) {
  const raw = isObject(config) ? config : {}
  const pick = (value, fallback) => {
    const text = String(value ?? '').trim()
    return text || fallback
  }
  return {
    historyDir: resolve(CONFIG_DIR, pick(raw.dir, MEMORY_DEFAULTS.dir)),
    groupDir: resolve(CONFIG_DIR, pick(raw.groupDir, MEMORY_DEFAULTS.groupDir)),
  }
}

/**
 * 通用「懒加载 + 防抖写盘」JSON 文件仓库（历史与群记忆共用）。
 * 注入 setTimeoutFn/clearTimeoutFn/writeJson 后可在假时钟下断言「3 轮只写 1 次」。
 */
export function createDebouncedJsonStore({
  dir = '',
  flushDebounceMs = MEMORY_DEFAULTS.flushDebounceMs,
  now = () => Date.now(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  writeJson = saveJsonAtomic,
  readText = (file) => readFileSync(file, 'utf8').replace(/^\uFEFF/, ''),
  removeFile = (file) => unlinkSync(file),
  listFiles = (directory) => readdirSync(directory),
  log = () => {},
  loadFailedEvent = 'memory_load_failed',
  saveFailedEvent = 'memory_save_failed',
} = {}) {
  const root = String(dir ?? '').trim()
  const debounceMs = Math.max(0, Math.floor(Number(flushDebounceMs) || 0))
  const timers = new Map() // safeId -> timer
  const pending = new Map() // safeId -> { value, at }
  const stats = { loads: 0, loadFailures: 0, writes: 0, writeFailures: 0, forgotten: 0 }

  const fileOf = (id) => (root ? join(root, `${safeMemoryId(id)}.json`) : '')

  function cancel(key) {
    const timer = timers.get(key)
    if (timer === undefined) return
    try {
      clearTimeoutFn(timer)
    } catch {
      // 假定时器可能已触发；忽略
    }
    timers.delete(key)
  }

  function loadRaw(id) {
    const file = fileOf(id)
    if (!file) return { ok: false, reason: 'disabled' }
    if (!existsSync(file)) return { ok: false, reason: 'missing' }
    try {
      const parsed = JSON.parse(readText(file))
      stats.loads += 1
      return { ok: true, value: parsed, file }
    } catch (error) {
      stats.loadFailures += 1
      // 只记文件名与错误，不打印历史/群记忆正文。
      log('warn', loadFailedEvent, { file: basename(file), error: truncate(errorText(error), 160) })
      return { ok: false, reason: 'invalid', file }
    }
  }

  function writeNow(id) {
    const key = safeMemoryId(id)
    const item = pending.get(key)
    const file = fileOf(key)
    if (!item || !file) return false
    if (writeJson(file, item.value) === true) {
      stats.writes += 1
      pending.delete(key)
      return true
    }
    stats.writeFailures += 1
    log('warn', saveFailedEvent, { file: basename(file) })
    return false
  }

  function schedule(id, value) {
    const file = fileOf(id)
    if (!file) return false
    const key = safeMemoryId(id)
    pending.set(key, { value, at: now() })
    cancel(key)
    if (debounceMs <= 0) return writeNow(key)
    const timer = setTimeoutFn(() => {
      timers.delete(key)
      writeNow(key)
    }, debounceMs)
    timers.set(key, timer)
    return true
  }

  function flush(id) {
    const key = safeMemoryId(id)
    cancel(key)
    return writeNow(key)
  }

  function flushAll() {
    let count = 0
    for (const key of [...pending.keys()]) {
      cancel(key)
      if (writeNow(key)) count += 1
    }
    return count
  }

  function forget(id) {
    const key = safeMemoryId(id)
    cancel(key)
    pending.delete(key)
    const file = fileOf(key)
    if (!file || !existsSync(file)) return false
    try {
      removeFile(file)
      stats.forgotten += 1
      return true
    } catch (error) {
      log('warn', 'memory_forget_failed', { file: basename(file), error: truncate(errorText(error), 160) })
      return false
    }
  }

  function forgetAll() {
    for (const key of [...timers.keys()]) cancel(key)
    pending.clear()
    if (!root) return 0
    let names = []
    try {
      names = listFiles(root)
    } catch {
      return 0
    }
    let removed = 0
    for (const name of names) {
      if (!String(name).endsWith('.json')) continue
      try {
        removeFile(join(root, name))
        removed += 1
        stats.forgotten += 1
      } catch {
        // 单个文件删不掉不影响其余
      }
    }
    return removed
  }

  return {
    dir: root,
    fileOf,
    loadRaw,
    schedule,
    flush,
    flushAll,
    forget,
    forgetAll,
    stats: () => ({ ...stats, pending: pending.size, timers: timers.size }),
  }
}

/** 规范化一组历史消息（role/content/ts），并按 maxTurns 裁到最近 N 轮。 */
function normalizeHistoryMessages(messages, maxTurns, nowMs = Date.now()) {
  const cap = Math.max(1, Math.floor(Number(maxTurns) || MEMORY_DEFAULTS.maxTurns)) * 2
  const list = []
  for (const item of Array.isArray(messages) ? messages : []) {
    if (!item || typeof item !== 'object') continue
    const role = item.role === 'assistant' ? 'assistant' : (item.role === 'user' ? 'user' : '')
    const content = typeof item.content === 'string' ? item.content : ''
    if (!role || !content) continue
    const ts = Number.isFinite(Number(item.ts)) ? Math.floor(Number(item.ts)) : nowMs
    list.push({ role, content, ts })
  }
  return list.length > cap ? list.slice(-cap) : list
}

/** 组装落盘记录：{ openid, updatedAt, turns: [{role, content, ts}] }。 */
export function buildHistoryRecord(openid, messages, options = {}) {
  const maxTurns = options.maxTurns ?? MEMORY_DEFAULTS.maxTurns
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now()
  return {
    openid: String(openid ?? ''),
    updatedAt: new Date(nowMs).toISOString(),
    turns: normalizeHistoryMessages(messages, maxTurns, nowMs),
  }
}

/**
 * 对话历史持久化：懒加载 + 空闲过期 + 每轮防抖写盘 + /forget 删除。
 * load(contextKey) → { messages, reason?, updatedAt? }；永不为损坏文件抛错。
 */
export function createHistoryPersistence({
  dir = '',
  idleExpireMs = MEMORY_DEFAULTS.idleExpireMs,
  maxTurns = MEMORY_DEFAULTS.maxTurns,
  flushDebounceMs = MEMORY_DEFAULTS.flushDebounceMs,
  now = () => Date.now(),
  log = () => {},
  ...storeOptions
} = {}) {
  const store = createDebouncedJsonStore({
    dir,
    flushDebounceMs,
    now,
    log,
    loadFailedEvent: 'history_load_failed',
    saveFailedEvent: 'history_save_failed',
    ...storeOptions,
  })
  const idleMs = Math.max(0, Math.floor(Number(idleExpireMs) || 0))
  const capTurns = Math.max(1, Math.min(MAX_CONTEXT_TURNS, Math.floor(Number(maxTurns) || MEMORY_DEFAULTS.maxTurns)))

  function load(contextKey) {
    const result = store.loadRaw(contextKey)
    if (!result.ok) return { messages: [], reason: result.reason }
    const parsed = result.value
    if (!isObject(parsed) || !Array.isArray(parsed.turns)) {
      log('warn', 'history_load_failed', { file: basename(result.file), reason: 'shape' })
      return { messages: [], reason: 'shape' }
    }
    const updatedAt = Date.parse(String(parsed.updatedAt ?? ''))
    const updatedMs = Number.isFinite(updatedAt) ? updatedAt : 0
    if (idleMs > 0 && updatedMs > 0 && now() - updatedMs > idleMs) {
      return { messages: [], reason: 'expired', updatedAt: updatedMs }
    }
    return {
      messages: normalizeHistoryMessages(parsed.turns, capTurns, now()),
      updatedAt: updatedMs,
    }
  }

  function save(contextKey, messages) {
    return store.schedule(contextKey, buildHistoryRecord(contextKey, messages, {
      maxTurns: capTurns,
      nowMs: now(),
    }))
  }

  return {
    dir: store.dir,
    fileOf: store.fileOf,
    load,
    save,
    flush: store.flush,
    flushAll: store.flushAll,
    forget: store.forget,
    forgetAll: store.forgetAll,
    stats: store.stats,
  }
}

/** 规范化群记忆条目（内部字段 nick；落盘字段 nickname）。 */
function normalizeGroupMemoryEntries(entries, limit = INFINITY_DEFAULTS.memoryPerGroup) {
  const cap = Math.max(1, Math.floor(Number(limit) || INFINITY_DEFAULTS.memoryPerGroup))
  const list = []
  for (const item of Array.isArray(entries) ? entries : []) {
    if (!item || typeof item !== 'object') continue
    const text = String(item.text ?? '').trim()
    if (!text) continue
    list.push({
      openid: String(item.openid ?? '').trim(),
      nick: String(item.nickname ?? item.nick ?? '').trim(),
      ts: Number.isFinite(Number(item.ts)) ? Math.floor(Number(item.ts)) : 0,
      text,
    })
  }
  return list.length > cap ? list.slice(-cap) : list
}

/**
 * 群记忆持久化：文件 { groupOpenid, updatedAt, messages: [{openid, nickname, ts, text}] }。
 * 读损坏只 warn（groupmem_load_failed），不崩；加载结果由调用方 replace 进环形缓冲。
 */
export function createGroupMemoryPersistence({
  dir = '',
  limit = INFINITY_DEFAULTS.memoryPerGroup,
  flushDebounceMs = MEMORY_DEFAULTS.flushDebounceMs,
  now = () => Date.now(),
  log = () => {},
  ...storeOptions
} = {}) {
  const store = createDebouncedJsonStore({
    dir,
    flushDebounceMs,
    now,
    log,
    loadFailedEvent: 'groupmem_load_failed',
    saveFailedEvent: 'groupmem_save_failed',
    ...storeOptions,
  })
  const cap = Math.max(1, Math.floor(Number(limit) || INFINITY_DEFAULTS.memoryPerGroup))

  function loadRecord(groupOpenid) {
    const result = store.loadRaw(groupOpenid)
    if (!result.ok) return { messages: [], reason: result.reason }
    const parsed = result.value
    if (!isObject(parsed) || !Array.isArray(parsed.messages)) {
      log('warn', 'groupmem_load_failed', { file: basename(result.file), reason: 'shape' })
      return { messages: [], reason: 'shape' }
    }
    return { messages: normalizeGroupMemoryEntries(parsed.messages, cap) }
  }

  function saveRecord(groupOpenid, entries) {
    const messages = normalizeGroupMemoryEntries(entries, cap).map((item) => ({
      openid: item.openid,
      nickname: item.nick,
      ts: item.ts,
      text: item.text,
    }))
    return store.schedule(groupOpenid, {
      groupOpenid: String(groupOpenid ?? ''),
      updatedAt: new Date(now()).toISOString(),
      messages,
    })
  }

  return {
    dir: store.dir,
    fileOf: store.fileOf,
    loadRecord,
    saveRecord,
    flush: store.flush,
    flushAll: store.flushAll,
    forget: store.forget,
    forgetAll: store.forgetAll,
    stats: store.stats,
  }
}

// t17 B0：群记忆是懒加载的（某群第一次进消息才读盘），而 proactiveTick 只遍历内存里的
// groupMemory.groups —— 重启后若无人 @ 机器人，groups 恒空，主动发言会永久停摆。
// 启动时把 state\groupmem\*.json 的 key 枚举出来，逐个交给 ensureGroupMemoryLoaded 拉回内存。
// 容错：目录不存在/为空/文件名不是安全 openid 形态都跳过；损坏文件由 loadRecord 记 groupmem_load_failed，不抛。
export function listPersistedGroupKeys(dir = '') {
  const root = String(dir ?? '').trim()
  if (!root) return []
  let names = []
  try {
    names = readdirSync(root)
  } catch {
    return []
  }
  const keys = []
  for (const name of names) {
    if (typeof name !== 'string' || !name.endsWith('.json')) continue
    const stem = name.slice(0, -5)
    // 安全 openid 形态：首字符字母数字、长度 4~128、且 safeMemoryId 幂等（保证 ensureGroupMemoryLoaded 用同一个 key）
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/u.test(stem)) continue
    if (safeMemoryId(stem) !== stem) continue
    keys.push(stem)
  }
  return keys
}

export function hydrateGroupMemoryFromDisk({
  dir = '',
  ensureLoaded = () => 0,
  log = () => {},
  now = () => Date.now(),
  truncate: trunc = (value, width) => String(value ?? '').slice(0, width),
} = {}) {
  const started = now()
  const keys = listPersistedGroupKeys(dir)
  let groups = 0
  let messages = 0
  let skipped = 0
  for (const key of keys) {
    try {
      const loaded = Number(ensureLoaded(key)) || 0
      if (loaded > 0) {
        groups += 1
        messages += loaded
      } else {
        skipped += 1
      }
    } catch (error) {
      log('warn', 'groupmem_hydrate_failed', {
        groupOpenid: trunc(key, 80),
        error: trunc(String(error?.message ?? error), 160),
      })
    }
  }
  const ms = Math.max(0, now() - started)
  log('info', 'groupmem_hydrated', { dir, files: keys.length, groups, messages, skipped, ms })
  return { dir, files: keys.length, groups, messages, skipped, ms, keys }
}

function loadRuntimeState() {
  try {
    if (!existsSync(RUNTIME_PATH)) return { state: defaultRuntimeState(), error: '' }
    const raw = readFileSync(RUNTIME_PATH, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw || '{}')
    const state = { ...defaultRuntimeState(), ...(isObject(parsed) ? parsed : {}) }
    const defaults = defaultRuntimeState()
    state.admin = isObject(parsed?.admin) ? { ...defaults.admin, ...parsed.admin } : defaults.admin
    // 2026-10-22：raw 裸接口 / kb 有资料无人设也写进 runtime.model（/model 持久化后重启仍生效）。
    if (!['config', 'local', 'cloud', 'kb', 'raw'].includes(state.model)) state.model = 'config'
    if (!Number.isInteger(state.ctx) || state.ctx < 1 || state.ctx > 20) state.ctx = null
    if (!['off', 'low', 'mid'].includes(state.think)) state.think = null
    // v1.10.0：/persona 写入的三项（null = 跟随 config.personaInjection）。
    state.personaStyle = parsed?.personaStyle === 'system' || parsed?.personaStyle === 'user'
      ? parsed.personaStyle
      : null
    state.kbPersona = typeof parsed?.kbPersona === 'boolean' ? parsed.kbPersona : null
    state.rawPersona = typeof parsed?.rawPersona === 'boolean' ? parsed.rawPersona : null
    state.debug = state.debug === true
    state.kb = state.kb !== false
    // infinity：true/false 为显式开关；其它（缺省/null）保持 null → 采用 config.infinity.enabled
    state.infinity = typeof parsed?.infinity === 'boolean' ? parsed.infinity : null
    // v0.3.4：infinityTuning（前端调参）逐项校验；非法/缺省一律 null = 跟随 config。
    const tuningRaw = isObject(parsed?.infinityTuning) ? parsed.infinityTuning : {}
    const tuningMode = validateInfinityMode(tuningRaw.mode)
    const tuningThreshold = validateInfinityThreshold(tuningRaw.threshold)
    const tuningPerGroup = Number(tuningRaw.perGroupPerMinute)
    const tuningCooldown = Number(tuningRaw.memberCooldownMs)
    // v0.3.5：活跃态（/infinity active）逐项校验；非法/缺省 null = 跟随 config。
    const tuningActiveRaw = isObject(tuningRaw.active) ? tuningRaw.active : {}
    const tuningActiveWindow = Number(tuningActiveRaw.windowMs)
    const tuningActiveThreshold = Number(tuningActiveRaw.threshold)
    state.infinityTuning = {
      mode: tuningMode.ok ? tuningMode.mode : null,
      threshold: tuningThreshold.ok ? tuningThreshold.threshold : null,
      perGroupPerMinute: Number.isInteger(tuningPerGroup) && tuningPerGroup >= 0 && tuningPerGroup <= 20
        ? tuningPerGroup
        : null,
      memberCooldownMs: Number.isInteger(tuningCooldown) && tuningCooldown >= 0 && tuningCooldown <= 3_600_000
        ? tuningCooldown
        : null,
      active: {
        enabled: typeof tuningActiveRaw.enabled === 'boolean' ? tuningActiveRaw.enabled : null,
        windowMs: Number.isInteger(tuningActiveWindow) && tuningActiveWindow >= 10_000 && tuningActiveWindow <= 3_600_000
          ? tuningActiveWindow
          : null,
        threshold: Number.isFinite(tuningActiveThreshold) && tuningActiveThreshold >= 0.2 && tuningActiveThreshold <= 0.9
          ? tuningActiveThreshold
          : null,
        refreshOnHit: typeof tuningActiveRaw.refreshOnHit === 'boolean' ? tuningActiveRaw.refreshOnHit : null,
      },
    }
    // v1.4.0：联网三态。旧状态布尔值兼容：true→on（强制联网）、false→off；缺省/未知→auto。
    state.web = normalizeWebMode(state.web)
    return { state, error: '' }
  } catch (error) {
    return { state: defaultRuntimeState(), error: errorText(error) }
  }
}

function saveRuntimeState(state) {
  return saveJsonAtomic(RUNTIME_PATH, state)
}

// v0.3.4：向量触发锚点（state\infinity-anchors.json）。文件缺失/损坏/空数组 → null（沿用 config）。
function loadInfinityAnchors() {
  try {
    if (!existsSync(INFINITY_ANCHORS_PATH)) return { anchors: null, error: '' }
    const raw = readFileSync(INFINITY_ANCHORS_PATH, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw || '{}')
    const list = Array.isArray(parsed?.anchors) ? parsed.anchors : []
    const anchors = list.map(normalizeAnchorText).filter(Boolean)
    return { anchors: anchors.length > 0 ? anchors : null, error: '' }
  } catch (error) {
    return { anchors: null, error: errorText(error) }
  }
}

function saveInfinityAnchors(anchors) {
  const list = (Array.isArray(anchors) ? anchors : []).map(normalizeAnchorText).filter(Boolean)
  return saveJsonAtomic(INFINITY_ANCHORS_PATH, {
    version: 1,
    anchors: list,
    updatedAt: new Date().toISOString(),
  })
}

function defaultOwnerState() {
  return { openid: '', claimedAt: '', via: '' }
}

function loadOwnerState() {
  try {
    if (!existsSync(OWNER_PATH)) return { state: defaultOwnerState(), error: '' }
    const raw = readFileSync(OWNER_PATH, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw || '{}')
    const openid = String(parsed?.openid ?? parsed?.ownerOpenId ?? '').trim()
    return {
      state: openid
        ? {
          openid,
          claimedAt: String(parsed?.claimedAt ?? '').trim(),
          via: String(parsed?.via ?? '').trim(),
        }
        : defaultOwnerState(),
      error: '',
    }
  } catch (error) {
    return { state: defaultOwnerState(), error: errorText(error) }
  }
}

function saveOwnerState(owner) {
  return saveJsonAtomic(OWNER_PATH, {
    openid: String(owner?.openid ?? '').trim(),
    claimedAt: String(owner?.claimedAt ?? '').trim(),
    via: String(owner?.via ?? '').trim(),
  })
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ''))
  const b = Buffer.from(String(right ?? ''))
  return a.length === b.length && timingSafeEqual(a, b)
}

// 实际密钥只用于“输出前替换”，绝不写日志/回显。
function buildRedactor(source) {
  const secrets = []
  const add = (value) => {
    const text = String(value ?? '').trim()
    if (text.length >= 4) secrets.push(text)
  }
  add(source?.appSecret)
  add(source?.claimToken)
  add(process.env.QQBOT_CLAIM_TOKEN)
  add(process.env.DEEPSEEK_API_KEY)
  try {
    add(loadCloudKey(source).key)
  } catch {
    // 密钥文件不可读时无需加入替换表
  }
  return (text) => redactText(text, secrets)
}

// v0.3.1：自测专用端点覆盖。只有 QQBOT_SELFTEST_EVENTS 模式（--selftest 喂事件）才生效，
// 把 local/cloud/kb/raw 四个固定端点指向本地 mock，测试就不会打到线上 8081/8083/8084。
// 正式进程不设这两个环境变量 → 恒等于固定端点，行为与既有实现一致。
const SELFTEST_ROUTE_BASE = (() => {
  if (!String(process.env.QQBOT_SELFTEST_EVENTS || '').trim()) return ''
  return String(process.env.QQBOT_SELFTEST_ROUTE_BASE || '').trim().replace(/\/+$/u, '')
})()

function presetBaseURL(kind, fallback) {
  return SELFTEST_ROUTE_BASE ? `${SELFTEST_ROUTE_BASE}/${kind}/v1` : fallback
}

export function buildRoutePresets(source) {
  const base = isObject(source?.model) ? source.model : {}
  // v1.10.0：本地档模型名 = config.model.localModelName（可选）→ MODEL_PRESETS.<档>.model。
  // 只影响 8081/8084 三档；cloud/config（8083）继续用各自配置，不看 localModelName。
  const localModelName = String(base.localModelName ?? '').trim()
  const localModel = localModelName || MODEL_PRESETS.local.model
  const kbModel = localModelName || MODEL_PRESETS.kb.model
  const rawModel = localModelName || MODEL_PRESETS.raw.model
  const common = {
    maxTokens: base.maxTokens,
    timeoutMs: base.timeoutMs,
    temperature: base.temperature,
    thinking: base.thinking,
    apiKey: base.apiKey,
    apiKeyFile: base.apiKeyFile,
  }
  return {
    config: buildModelRoute('config', base, MODEL_DEFAULTS.local),
    local: buildModelRoute('local', {
      ...common,
      baseURL: presetBaseURL('local', MODEL_PRESETS.local.baseURL),
      model: localModel,
    }, MODEL_DEFAULTS.local),
    cloud: buildModelRoute('cloud', {
      ...common,
      baseURL: presetBaseURL('cloud', MODEL_PRESETS.cloud.baseURL),
      model: MODEL_PRESETS.cloud.model,
    }, MODEL_DEFAULTS.cloud),
    // raw：8084 裸接口。bare=true 全局关闭人设/软开关/表情注入；thinking 不覆盖（裸接口不改请求内容）。
    raw: buildModelRoute('raw', {
      ...common,
      baseURL: presetBaseURL('raw', MODEL_PRESETS.raw.baseURL),
      model: rawModel,
      thinking: null,
      bare: MODEL_PRESETS.raw.bare === true,
    }, MODEL_DEFAULTS.local),
    // kb：8081（与 local 同端点，KB 由服务端注入）。bare=true 只跳过提示词注入，/think 仍生效。
    kb: buildModelRoute('kb', {
      ...common,
      baseURL: presetBaseURL('kb', MODEL_PRESETS.kb.baseURL),
      model: kbModel,
      bare: MODEL_PRESETS.kb.bare === true,
    }, MODEL_DEFAULTS.local),
  }
}

function routeInfoOf(route) {
  return {
    key: String(route?.name ?? ''),
    endpoint: String(route?.baseURL ?? ''),
    model: String(route?.model ?? ''),
  }
}

function resolveActiveRoutes(runtime, presets, fallbackRoute) {
  const presetKey = ['config', 'local', 'cloud', 'kb', 'raw'].includes(runtime?.model) ? runtime.model : 'config'
  const preset = presets[presetKey] || presets.config
  // raw / kb 用独立 route 名（日志/状态/视觉作用域都按各自判定）；其它预设沿用 local 名。
  const primary = {
    ...preset,
    name: presetKey === 'raw' ? 'raw' : (presetKey === 'kb' ? 'kb' : 'local'),
    label: presetKey,
  }
  const fallback = { ...fallbackRoute, name: 'cloud', label: 'fallback' }
  // 裸接口不吃 /think：只有 raw 不往请求体里加 thinking（/think 对 raw 不生效）；kb 是 8081 正常模型，/think 照旧。
  const applyThink = (route) => (route.name === 'raw' ? route : applyThinkingOverride(route, runtime?.think))
  return {
    presetKey,
    primary: applyThink(primary),
    fallback: applyThink(fallback),
  }
}

// v1.10.0：把 personaInjection 策略应用到已解析的 active 路线上（纯函数，测试可直接断言）。
//   kbUsePersona=true  → kb 档取消 bare：人设按 style 注入，资料仍由 8081 服务端注入（端点不变）。
//   rawUsePersona=true → raw 档取消 bare，但标 personaOnly：只加人设，不注入软开关/群约束/表情，
//                        端点仍是 8084，裸接口"适配层不改请求内容"的语义只放开了人设一项。
// 默认 false 时原样返回（kb/raw 仍是 bare，无回归）。
export function applyPersonaInjection(active, injection = PERSONA_INJECTION_DEFAULTS) {
  const inj = injection && typeof injection === 'object'
    ? { ...PERSONA_INJECTION_DEFAULTS, ...injection }
    : PERSONA_INJECTION_DEFAULTS
  if (!active || !active.primary) return active
  const primary = { ...active.primary }
  if (active.presetKey === 'kb' && inj.kbUsePersona === true) {
    primary.bare = false
    primary.personaInjection = true
  } else if (active.presetKey === 'raw' && inj.rawUsePersona === true) {
    primary.bare = false
    primary.personaOnly = true
    primary.personaInjection = true
  }
  return { ...active, primary }
}

export function resolveContextTurns(source, runtime) {
  const value = Number(runtime?.ctx)
  if (Number.isInteger(value) && value >= 1 && value <= MAX_CONTEXT_TURNS) return value
  return Math.max(1, Math.min(
    MAX_CONTEXT_TURNS,
    Number(source?.maxContextTurns) || DEFAULT_CONTEXT_TURNS,
  ))
}

function formatShanghaiIso(ms) {
  const shifted = new Date(Number(ms) + SHANGHAI_OFFSET_MS)
  const pad = (n) => String(n).padStart(2, '0')
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+08:00`
}

function statusSnapshot({ source, persona, runtime, stats, owner, openid, allowedOpenIds, claimEnabled, uptimeSec, active, availability = null, contextStats = null }) {
  const primary = active.primary
  const fallback = active.fallback
  const routeLabel = active.presetKey === 'config' ? 'model' : active.presetKey
  const storedTurns = Math.max(0, Math.floor(Number(contextStats?.turns) || 0))
  const storedTokens = Math.max(0, Math.floor(Number(contextStats?.tokensEstimated) || 0))
  // v0.2.1：/status 的 route= 后附峰谷信息（commands.mjs 冻结，不改；字段仍是 route）。
  const peakConfigured = isObject(source?.peakValleyRouting) && source.peakValleyRouting.enabled === true
  const peakDecision = resolveUpstreamByClock(new Date(), source?.peakValleyRouting)
  const cloudKbRoute = cloudKbRouteOf(primary.baseURL || primary.url || '')
  // v0.2.2：/status 显示压缩策略（commands.mjs 冻结，只能搭在 route 字段里）：
  // 云端 8083 = off（资料不压缩）；本地 8081 = auto（照旧压缩）。config.kb.cloudNoCompress=false 时云端回 auto。
  const kbCompressText = statusKbCompressLabel(source, primary.baseURL || primary.url || '')
  // v0.3.0：/status 显示断句模式（commands.mjs 冻结，同样只能搭在 route 字段末尾）。
  const splitCfg = resolveReplySplit(source).config
  const splitActive = splitEnabledFor(splitCfg, active.presetKey)
  const splitText = splitActive ? `split=${splitCfg.mode}` : 'split=off'
  // raw 裸接口单独标注「无人设」；kb 标注「无人设+资料」。
  // v1.10.0：personaInjection 打开后 kb/raw 有人设，标注随实际注入状态变化。
  const injection = resolvePersonaInjection(source, runtime)
  const routeText = active.presetKey === 'raw'
    ? `raw（${injection.rawUsePersona ? '人设 on' : '无人设'}） ${splitText}`
    : active.presetKey === 'kb'
      ? `kb（${injection.kbUsePersona ? '人设+资料' : '无人设+资料'}） ${splitText}`
      : peakConfigured && cloudKbRoute
        ? `${routeLabel} upstream=${peakDecision.upstream}（${peakDecision.phase === 'peak' ? '峰时' : '谷时'}） ${kbCompressText} ${splitText}`
        : `${routeLabel} ${kbCompressText} ${splitText}`
  return {
    route: routeText,
    endpoint: primary.baseURL,
    model: primary.model,
    fallbackEndpoint: fallback.baseURL,
    fallbackModel: fallback.model,
    personaChars: Number(persona?.chars) || 0,
    personaFile: String(persona?.name ?? ''),
    personaRoute: String(persona?.route ?? ''),
    // v1.10.0：/status 增字段（commands.mjs statusLine 渲染 personaMode / kbPersona）。
    personaMode: injection.style,
    kbPersona: injection.kbUsePersona ? 'on' : 'off',
    rawPersona: injection.rawUsePersona ? 'on' : 'off',
    personaOnly: active.primary.personaOnly === true,
    ctxTurns: resolveContextTurns(source, runtime),
    ctxBudget: resolveContextBudget(source),
    ctxTurnsStored: storedTurns,
    ctxTokensEstimated: storedTokens,
    uptimeSec: Math.max(0, Number(uptimeSec) || 0),
    lastReplyMs: stats.lastReply?.durationMs ?? null,
    kb: runtime.kb !== false,
    web: runtime.web,
    webMode: normalizeWebMode(runtime.web),
    kbForward: true,
    upstream: peakDecision.upstream,
    upstreamPhase: peakDecision.phase,
    upstreamEnabled: peakConfigured,
    upstreamCloudRoute: cloudKbRoute,
    totalMessages: Number(stats.totalMessages) || 0,
    totalCommands: Number(stats.totalCommands) || 0,
    totalReplies: Number(stats.totalReplies) || 0,
    debug: runtime.debug === true,
    think: runtime.think || 'config',
    owner: owner?.openid ? (owner.openid === openid ? 'yes' : 'other') : 'none',
    claimEnabled: Boolean(claimEnabled),
    allowedCount: allowedOpenIds?.size ?? 0,
    channel: availability?.state ?? '',
    channelWindow: availability?.window ?? '',
  }
}

function readLogFile(logDir) {
  return join(logDir, `official-${localDateStamp()}.log`)
}

// ---------------------------------------------------------------------------
// v1.4.0：/web 三态 + /kb 开关 → 8083 请求头（服务端 v12.1 按请求生效）
// ---------------------------------------------------------------------------

export function webModeOf(runtime) {
  return normalizeWebMode(runtime?.web)
}

export function kbEnabledOf(runtime) {
  return runtime?.kb !== false
}

// 纯函数：返回本次请求要带的控制头（空对象 = 服务端默认 auto/注入）。
//   web=on  → x-kb-web: force（强制联网）
//   web=off → x-kb-web: off（本请求禁网）
//   web=auto/未设置 → 不发 x-kb-web（服务端启发式）
//   kb=off  → x-kb-mode: off（服务端跳过检索/注入/摘要）
export function kbControlHeaders(runtime) {
  const headers = {}
  const mode = webModeOf(runtime)
  const webHeader = webHeaderForMode(mode)
  if (webHeader) headers['x-kb-web'] = webHeader
  if (!kbEnabledOf(runtime)) headers['x-kb-mode'] = 'off'
  return headers
}

// v0.2.2：x-kb-compress 只对云端 KB 路线生效（本地 8081 小模型照旧压缩）。
// t18：8083 被 IROK driver.service 占用 → 云端 KB 迁到 8085（CLOUD_KB_PORT）。
// 仍接受 8083（旧端口/回滚场景），但默认常量已指向 8085。
export const CLOUD_KB_PORT = 8085
const CLOUD_KB_PORT_RE = /:808[35](?:\/|$)/

export function cloudKbRouteOf(url) {
  return CLOUD_KB_PORT_RE.test(String(url ?? ''))
}

export function kbCompressHeaderFor(source, url) {
  if (!cloudKbRouteOf(url)) return {}
  const section = isObject(source?.kb) ? source.kb : {}
  if (section.cloudNoCompress === false) return {}
  return { 'x-kb-compress': 'off' }
}

// 联网资料字符 → token 估算。口径与 estimateTextTokens 一致（非 ASCII 字符/1.5 上取整）；
// KB 参考资料以中文为主，这里按「全中文基准」估（标题里的少量 ASCII 会让真实值略低）。
export function estimateRefTokens(chars) {
  const n = Math.max(0, Math.floor(Number(chars) || 0))
  return n > 0 ? Math.ceil(n / 1.5) : 0
}

// /status 的压缩策略标签（纯函数；commands.mjs 冻结，只能搭在 route 字段里展示）。
export function statusKbCompressLabel(source, url) {
  const enabled = isObject(source?.kb) ? source.kb.cloudNoCompress !== false : true
  return cloudKbRouteOf(url)
    ? `kbCompress=${enabled ? 'off' : 'auto'}(cloud)`
    : 'kbCompress=auto(local)'
}

// ---------------------------------------------------------------------------
// v0.3.8：云端 API 原生联网（DeepSeek 官方 Search API）
//   背景（2026-10-23 实测）：
//     - DSF chat/completions：tools:[{type:"web_search"}] → HTTP 422（只接受 function）；
//       enable_search / web_search / search 均被静默忽略（200，但回答自称无联网能力）。
//     - MiMo chat：tools:[{type:"web_search"}] → 400「webSearchEnabled is false」（账号未开通
//       联网插件），字段本身存在；本机 key 当前不可用。
//     - DeepSeek 官方另有 Search API：POST /v1/tools/search（¥5/千次成功请求），返回
//       title/url/summary/date/site_name 等结构化结果 —— 这是「API 自带的联网服务」。
//   实现：8083 恒定 x-kb-web: off（不再本地 8088 联网）；需要联网时适配层先调 Search API，
//   把结果注入一条 user 消息后转发。x-kb-web 头保留作回滚开关（nativeWeb.enabled=false）。
// ---------------------------------------------------------------------------

const NATIVE_WEB_MAX_QUERY_CHARS = 120

/** 归一化 config.nativeWeb；非法值回落默认（--check-config 另报问题）。 */
export function resolveNativeWebConfig(source) {
  const raw = isObject(source?.nativeWeb) ? source.nativeWeb : {}
  const cfg = { ...NATIVE_WEB_DEFAULTS, autoKeywords: [...NATIVE_WEB_DEFAULTS.autoKeywords] }
  cfg.enabled = raw.enabled !== false
  const endpoint = String(raw.endpoint ?? cfg.endpoint).trim()
  if (/^https?:\/\//i.test(endpoint)) cfg.endpoint = endpoint
  const count = Number(raw.count)
  if (Number.isFinite(count)) cfg.count = Math.min(50, Math.max(1, Math.trunc(count)))
  if (typeof raw.needContent === 'boolean') cfg.needContent = raw.needContent
  const perResult = Number(raw.maxCharsPerResult)
  if (Number.isFinite(perResult)) cfg.maxCharsPerResult = Math.min(2000, Math.max(80, Math.trunc(perResult)))
  const totalChars = Number(raw.totalChars)
  if (Number.isFinite(totalChars)) cfg.totalChars = Math.min(8000, Math.max(400, Math.trunc(totalChars)))
  const timeoutMs = Number(raw.timeoutMs)
  if (Number.isFinite(timeoutMs)) cfg.timeoutMs = Math.min(60_000, Math.max(3_000, Math.trunc(timeoutMs)))
  cfg.fallbackToLocalWeb = raw.fallbackToLocalWeb === true
  if (Array.isArray(raw.autoKeywords)) {
    const words = raw.autoKeywords.map((item) => String(item ?? '').trim()).filter(Boolean)
    if (words.length) cfg.autoKeywords = words
  }
  return cfg
}

/** 从请求控制头反推 /web 三态：force/on → on；off → off；缺失/auto → auto。 */
export function nativeWebModeFromHeaders(controlHeaders = {}) {
  const raw = String(controlHeaders?.['x-kb-web'] ?? '').trim().toLowerCase()
  if (raw === 'force' || raw === 'on' || raw === 'true' || raw === '1') return 'on'
  if (raw === 'off' || raw === 'false' || raw === '0') return 'off'
  return 'auto'
}

/** 是否需要走 API 原生搜索（纯函数；auto 只认强时效词）。 */
export function shouldNativeSearch({ mode = 'auto', query = '', config = NATIVE_WEB_DEFAULTS } = {}) {
  const text = String(query ?? '').trim()
  if (config?.enabled === false) return { search: false, reason: 'disabled' }
  if (mode === 'off') return { search: false, reason: 'web-off' }
  if (!text) return { search: false, reason: 'no-query' }
  if (mode === 'on') return { search: true, reason: 'header-force' }
  const keywords = Array.isArray(config?.autoKeywords) ? config.autoKeywords : []
  const hit = keywords.find((word) => word && text.includes(word))
  if (hit) return { search: true, reason: 'fresh-intent', keyword: hit }
  // 2026-11-13：auto 只认时效词会漏掉事实核验（「英伟达CEO辞职了吗」实测完全没搜）。
  // 提问句（?/？、结尾吗/呢）与明确查证动词也触发联网。
  if (/[?？]/u.test(text) || /[吗呢么][?？]?$/u.test(text) || /(?:查一下|查查|搜一下|搜搜|帮我查|帮我搜|核实|证实|辟谣|是真的吗)/u.test(text)) {
    return { search: true, reason: 'question-intent' }
  }
  return { search: false, reason: 'no-strong-intent' }
}

/**
 * 从 messages 取用户问题（最后一条 user；兼容 "用户：xxx" 前缀与多模态 content 数组）。
 * 只用于搜索 query，不写回上下文；截到 120 字（Search API 上限 128）。
 */
export function extractNativeSearchQuery(messages = []) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || message.role !== 'user') continue
    let text = ''
    if (typeof message.content === 'string') {
      text = message.content
    } else if (Array.isArray(message.content)) {
      text = message.content
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n')
    }
    if (!text.trim()) continue
    // persona 注入后最后一条 user 形如「用户：原话」；历史里也可能带「用户：」「本鱼：」。
    const lines = text.split('\n')
    const userLine = [...lines].reverse().find((line) => /^\s*用户[：:]/.test(line))
    if (userLine) text = userLine.replace(/^\s*用户[：:]\s*/u, '')
    text = text
      .replace(/<@!?[^>]+>/g, '')
      .replace(/\[[^\]]{0,12}\]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (text) return text.slice(0, NATIVE_WEB_MAX_QUERY_CHARS)
  }
  return ''
}

function nativeWebDateLabel(value, fallback = '') {
  const raw = String(value ?? '').trim()
  if (!raw) return fallback
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return raw.slice(0, 10)
  return formatShanghaiIso(ms).replace('T', ' ').slice(0, 16)
}

/** 把 Search API 的 results 拼成注入块（带抓取时间、来源、日期与字数上限）。 */
export function buildNativeWebRefBlock(results = [], { now = Date.now(), config = NATIVE_WEB_DEFAULTS } = {}) {
  const list = Array.isArray(results) ? results.filter((item) => item && (item.title || item.summary || item.snippet)) : []
  if (!list.length) return ''
  const cfg = { ...NATIVE_WEB_DEFAULTS, ...(isObject(config) ? config : {}) }
  const stamp = formatShanghaiIso(now).replace('T', ' ').slice(0, 16)
  const lines = [`【联网搜索结果｜DeepSeek 官方 Search API｜抓取于 ${stamp}（北京时间）】`]
  let used = 0
  let index = 0
  for (const item of list) {
    const title = String(item.title ?? '').trim() || '(无标题)'
    const site = String(item.site_name ?? '').trim()
    const date = nativeWebDateLabel(item.date, '日期未知')
    const url = String(item.url ?? '').trim()
    const summary = String(item.summary || item.snippet || '').replace(/\s+/g, ' ').trim()
    const head = `${index + 1}. ${title}${site ? `（${site}` : '（'}${date ? `｜${date}` : ''}）`
    const body = summary ? summary.slice(0, cfg.maxCharsPerResult) : ''
    const entry = [head, body].filter(Boolean).join('\n   ')
    if (used + entry.length > cfg.totalChars && index > 0) break
    lines.push(entry)
    if (url) lines.push(`   链接：${url}`)
    used += entry.length + (url ? url.length + 8 : 0)
    index += 1
    if (index >= cfg.count) break
  }
  lines.push('请优先依据以上当天/近期资料回答；引用时标明来源与日期；资料不足以回答就直说没查到，不要编造。')
  return lines.join('\n')
}

/** 把联网资料作为独立 user 消息插到最后一条 user 之前（8083 会丢弃 system 消息，故不用 system）。 */
export function injectNativeWebRefs(messages = [], block = '') {
  if (!Array.isArray(messages) || !block) return messages
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') { lastUser = i; break }
  }
  if (lastUser < 0) return messages
  return [...messages.slice(0, lastUser), { role: 'user', content: block }, ...messages.slice(lastUser)]
}

/** 调 DeepSeek 官方 Search API；失败抛错（由 prepareNativeWeb 记录并降级）。 */
export async function searchNativeWeb({
  query,
  config = NATIVE_WEB_DEFAULTS,
  apiKey = '',
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const cfg = { ...NATIVE_WEB_DEFAULTS, ...(isObject(config) ? config : {}) }
  const text = String(query ?? '').trim().slice(0, NATIVE_WEB_MAX_QUERY_CHARS)
  if (!text) throw new Error('搜索 query 为空')
  if (!apiKey) throw new Error('缺少 DeepSeek API Key（nativeWeb 复用 fallbackModel.apiKeyFile）')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs)
  const onAbort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
  const started = Date.now()
  try {
    const response = await fetchImpl(cfg.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        query: text,
        count: cfg.count,
        need_content: cfg.needContent === true,
        ori_question: text,
      }),
      signal: controller.signal,
    })
    const raw = await response.text()
    let data = null
    try { data = raw ? JSON.parse(raw) : null } catch { data = null }
    if (!response.ok) {
      const detail = data?.error?.message || data?.message || raw.slice(0, 200)
      throw new Error(`Search API HTTP ${response.status}: ${detail}`)
    }
    const results = Array.isArray(data?.results) ? data.results : []
    return { results, ms: Date.now() - started, status: response.status, endpoint: cfg.endpoint }
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`Search API 超时（${cfg.timeoutMs}ms）`)
    throw error
  } finally {
    clearTimeout(timer)
    if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
  }
}

/**
 * 在调用 8083 之前准备联网：
 *   1) 云端路线恒定 x-kb-web: off（关掉 8083 本地搜索）；
 *   2) on/auto(新鲜度命中) 时调 Search API，把结果注入 messages；
 *   3) 失败时按 nativeWeb.fallbackToLocalWeb 决定是否回滚 x-kb-web: force。
 * 非 8083 路线不调用本函数（本地 8081/8084 行为不变）。
 */
export async function prepareNativeWeb({
  messages = [],
  source = null,
  controlHeaders = {},
  requestId = '',
  log = () => {},
  fetchImpl,
  now = Date.now(),
} = {}) {
  const config = resolveNativeWebConfig(source)
  const mode = nativeWebModeFromHeaders(controlHeaders)
  if (!config.enabled) {
    return { messages, controlHeaders, mode, enabled: false, searched: false, fallbackLocal: false, notice: '' }
  }
  const headers = { ...(controlHeaders || {}), 'x-kb-web': 'off' }
  if (mode === 'off') {
    return { messages, controlHeaders: headers, mode, enabled: true, searched: false, reason: 'web-off', fallbackLocal: false, notice: '' }
  }
  const query = extractNativeSearchQuery(messages)
  const decision = shouldNativeSearch({ mode, query, config })
  if (!decision.search) {
    return { messages, controlHeaders: headers, mode, enabled: true, searched: false, reason: decision.reason, fallbackLocal: false, notice: '' }
  }
  let apiKey = ''
  try {
    apiKey = loadCloudKey(source).key
  } catch (error) {
    log('warn', 'web_native_key_missing', { requestId, error: truncate(errorText(error), 160) })
  }
  try {
    const found = await searchNativeWeb({ query, config, apiKey, fetchImpl })
    const block = buildNativeWebRefBlock(found.results, { now, config })
    const injected = injectNativeWebRefs(messages, block)
    log('info', 'web_native_search', {
      requestId,
      mode,
      reason: decision.reason,
      results: found.results.length,
      queryChars: query.length,
      refChars: block.length,
      ms: found.ms,
      endpoint: config.endpoint,
    })
    return {
      messages: injected,
      controlHeaders: headers,
      mode,
      enabled: true,
      searched: true,
      results: found.results.length,
      refChars: block.length,
      ms: found.ms,
      fallbackLocal: false,
      notice: '',
    }
  } catch (error) {
    const fallbackLocal = config.fallbackToLocalWeb && mode === 'on'
    if (fallbackLocal) headers['x-kb-web'] = 'force'
    const notice = fallbackLocal
      ? '上游原生联网失败，已回退本地搜索'
      : '上游原生联网失败，本条未联网'
    log('warn', 'web_native_search_failed', {
      requestId,
      mode,
      fallbackLocal,
      error: truncate(errorText(error), 240),
    })
    return {
      messages,
      controlHeaders: headers,
      mode,
      enabled: true,
      searched: false,
      reason: 'search-failed',
      fallbackLocal,
      notice,
      error: errorText(error),
    }
  }
}

// ---------------------------------------------------------------------------
// v0.2.1：峰谷路由（北京时间）
//   峰时 08:30–次日 00:30 → 默认 mimo；谷时 00:30–08:30 → 默认 deepseek。
//   只对 8083 云端 KB 路线生效；8081 本地路线与视觉直连永远不发 x-kb-upstream。
// ---------------------------------------------------------------------------

function normalizeUpstreamName(value) {
  const text = String(value ?? '').trim().toLowerCase()
  return text === 'mimo' || text === 'deepseek' ? text : 'deepseek'
}

// "HH:MM" / "HH:MM:SS" → 当日分钟数（含秒的小数）；非法返回 null。
export function parseClockToMinutes(value) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value ?? '').trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = Number(match[3] || 0)
  if (hour > 23 || minute > 59 || second > 59) return null
  return hour * 60 + minute + second / 60
}

// now 支持 Date / 毫秒数 / ISO 字符串；一律按 UTC+8 取北京时间，不受宿主时区影响。
function beijingMinutesOfDay(now) {
  let ms
  if (now instanceof Date) ms = now.getTime()
  else if (typeof now === 'number') ms = now
  else ms = Date.parse(String(now))
  if (!Number.isFinite(ms)) ms = Date.now()
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  return shifted.getUTCHours() * 60
    + shifted.getUTCMinutes()
    + shifted.getUTCSeconds() / 60
    + shifted.getUTCMilliseconds() / 60000
}

function formatMinutesOfDay(value) {
  const total = ((Math.round(value) % 1440) + 1440) % 1440
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`
}

// 纯函数：按北京时间 + 配置判定当前应走哪条上游。
// 返回 { upstream, phase:'peak'|'valley', peak, enabled, reason, minutesOfDay, peakWindow }。
//   配置缺失/非法/enabled!==true → enabled=false、upstream=deepseek（调用方据此不加头）。
export function resolveUpstreamByClock(now = new Date(), cfg = null) {
  const minutesOfDay = beijingMinutesOfDay(now)
  const base = {
    upstream: 'deepseek',
    phase: 'valley',
    peak: false,
    enabled: false,
    reason: '',
    minutesOfDay: Math.round(minutesOfDay * 1000) / 1000,
    peakWindow: { ...PEAK_VALLEY_DEFAULTS.peak },
  }
  if (!isObject(cfg)) return { ...base, reason: 'no-config' }
  if (cfg.enabled !== true) return { ...base, reason: 'disabled' }
  const peakCfg = isObject(cfg.peak) ? cfg.peak : {}
  const valleyCfg = isObject(cfg.valley) ? cfg.valley : {}
  const parsedFrom = parseClockToMinutes(peakCfg.from)
  const parsedTo = parseClockToMinutes(peakCfg.to)
  const from = parsedFrom === null ? parseClockToMinutes(PEAK_VALLEY_DEFAULTS.peak.from) : parsedFrom
  const toRaw = parsedTo === null ? parseClockToMinutes(PEAK_VALLEY_DEFAULTS.peak.to) : parsedTo
  // 跨零点：to <= from 时把 to 顺延到次日（例如 08:30→00:30 = 510→1470）。
  const to = toRaw <= from ? toRaw + 1440 : toRaw
  const inPeak = (minutesOfDay >= from && minutesOfDay < to)
    || (minutesOfDay + 1440 >= from && minutesOfDay + 1440 < to)
  const phase = inPeak ? 'peak' : 'valley'
  const section = inPeak ? peakCfg : valleyCfg
  return {
    upstream: normalizeUpstreamName(section?.upstream),
    phase,
    peak: inPeak,
    enabled: true,
    reason: 'clock',
    minutesOfDay: Math.round(minutesOfDay * 1000) / 1000,
    peakWindow: { from: formatMinutesOfDay(from), to: formatMinutesOfDay(to) },
  }
}

// 纯函数：本次请求要追加的峰谷请求头；非云端 KB 路线返回 {}。
export function peakValleyHeaderFor(source, now = new Date(), routeUrl = '') {
  const url = String(routeUrl ?? '')
  if (!CLOUD_KB_PORT_RE.test(url)) return {}
  const decision = resolveUpstreamByClock(now, source?.peakValleyRouting)
  if (!decision.enabled) return {}
  return { 'x-kb-upstream': decision.upstream }
}

function readRecentLogs(logDir, count) {
  const file = readLogFile(logDir)
  try {
    if (!existsSync(file)) return []
    const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    const records = []
    for (const line of lines.slice(-400)) {
      try {
        const record = JSON.parse(line)
        if (isObject(record)) records.push(record)
      } catch {
        // 跳过损坏行
      }
    }
    return records.slice(-Math.max(1, Math.min(50, Number(count) || 10)))
  } catch {
    return []
  }
}

function parseWindowSpec(spec) {
  const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/u.exec(String(spec ?? '').trim())
  if (!match) return null
  const startHour = Number(match[1])
  const startMinute = Number(match[2])
  const endHour = Number(match[3])
  const endMinute = Number(match[4])
  if (startHour > 23 || startMinute > 59 || endHour > 24 || endMinute > 59) return null
  if (endHour === 24 && endMinute !== 0) return null
  const startMin = startHour * 60 + startMinute
  const endMin = endHour === 24 ? 1440 : endHour * 60 + endMinute
  if (startMin === endMin) return null
  const pad = (n) => String(n).padStart(2, '0')
  return {
    spec: `${pad(startHour)}:${pad(startMinute)}-${pad(endHour)}:${pad(endMinute)}`,
    startMin,
    endMin,
  }
}

// t69（t50 审计 P2）：406KB gatekeeper.log 不再每消息全量读——读末 64KB（本函数尾行倒序扫描=tail 语义，
// 常见路径零损失）；尾 64KB 无窗口匹配 → 懒式全量读兜底 → 与原全量读在所有输入上绝对等价。
// 取舍（用户批准 A 二选一）：弃 30s 缓存——缓存会把窗口变化延迟最多 30s=行为不等价；尾读零时效损失。
const GK_TAIL_BYTES = 64 * 1024

function firstWindowMatch(text) {
  const lines = String(text ?? '').replace(/^﻿/u, '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = /\[(?:窗口内|窗口外)\s+(\d{1,2}:\d{2})-(\d{1,2}:\d{2})\]/u.exec(lines[i])
      || /窗口=(\d{1,2}:\d{2})-(\d{1,2}:\d{2})/u.exec(lines[i])
    if (match) return { spec: `${match[1]}-${match[2]}`, source: 'gatekeeper.log' }
  }
  return null
}

export function readGatekeeperWindow(logPath = GATEKEEPER_LOG) {
  try {
    if (!existsSync(logPath)) return { spec: '08:00-01:00', source: '默认窗口（gatekeeper.log 不存在）' }
    const size = statSync(logPath).size
    if (size > GK_TAIL_BYTES) {
      let hit = null
      const fd = openSync(logPath, 'r')
      try {
        const buffer = Buffer.alloc(GK_TAIL_BYTES)
        const read = readSync(fd, buffer, 0, GK_TAIL_BYTES, size - GK_TAIL_BYTES)
        hit = firstWindowMatch(buffer.subarray(0, read).toString('utf8'))
      } finally {
        closeSync(fd)
      }
      if (hit) return hit
      hit = firstWindowMatch(readFileSync(logPath, 'utf8')) // 尾无匹配（窗口行更老）→ 全量兜底=绝对等价
      if (hit) return hit
    } else {
      const hit = firstWindowMatch(readFileSync(logPath, 'utf8'))
      if (hit) return hit
    }
  } catch {
    // 读不到就回退默认窗口
  }
  return { spec: '08:00-01:00', source: '默认窗口（未从 gatekeeper.log 解析到）' }
}

// 通道可用性快照：窗口优先用 channel.json（gatekeeper 写），读不到再回退 gatekeeper.log。
// 纯读文件，不联网；每次调用都重新读，保证 19:00 / 24:00 边界不错位。
function availabilitySnapshot(nowMs = Date.now(), fallbackWindow = '') {
  const fallback = fallbackWindow || readGatekeeperWindow().spec || DEFAULT_WINDOW
  return loadAvailability({ stateDir: STATE_DIR, nowMs, fallbackWindow: fallback })
}

// dry-run / --availability 对外输出的可用性摘要（不含任何密钥）。
function availabilityReport(snapshot, { isOwner = false, isAllowed = false } = {}) {
  return {
    state: snapshot.state,
    stateSource: snapshot.stateSource,
    gate: AVAILABILITY_DISABLED ? 'off（回滚开关）' : 'on',
    window: snapshot.window,
    windowSource: snapshot.windowSource,
    inWindow: snapshot.inWindow,
    now: snapshot.now,
    nextOpen: snapshot.nextOpen,
    nextClose: snapshot.nextClose,
    nextOpenText: snapshot.nextOpenText,
    nextCloseText: snapshot.nextCloseText,
    maintenance: snapshot.maintenance,
    warmupDue: snapshot.warmupDue,
    warmupSource: snapshot.warmupSource,
    warmupText: warmupLine(snapshot),
    chatBlocked: !AVAILABILITY_DISABLED && shouldBlockChat(snapshot, { isOwner, isAllowed }),
    unavailableReply: AVAILABILITY_DISABLED ? '' : unavailableReply(snapshot),
    channel: snapshot.channel,
    lastTransition: snapshot.lastTransition,
    errors: snapshot.errors || {},
  }
}

function buildTimeInfo(nowMs = Date.now()) {
  const found = readGatekeeperWindow()
  const window = parseWindowSpec(found.spec) || parseWindowSpec('19:00-24:00')
  const shifted = new Date(nowMs + SHANGHAI_OFFSET_MS)
  const nowMin = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
  const dayStartMs = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
  ) - SHANGHAI_OFFSET_MS
  const active = window.startMin < window.endMin
    ? (nowMin >= window.startMin && nowMin < window.endMin)
    : (nowMin >= window.startMin || nowMin < window.endMin)
  const candidates = []
  for (const offset of [-1, 0, 1]) {
    const base = dayStartMs + offset * 86400000
    candidates.push({ label: '窗口开启', at: base + window.startMin * 60000 })
    candidates.push({ label: '窗口关闭', at: base + window.endMin * 60000 })
  }
  const next = candidates.filter((item) => item.at > nowMs).sort((a, b) => a.at - b.at)[0] || null
  const pad = (n) => String(n).padStart(2, '0')
  const nextDate = next ? new Date(next.at + SHANGHAI_OFFSET_MS) : null
  const nextAt = next
    ? (next.label === '窗口关闭' && window.endMin === 1440
      ? '24:00'
      : `${pad(nextDate.getUTCHours())}:${pad(nextDate.getUTCMinutes())}`)
    : '-'
  const remainingMs = next ? Math.max(0, next.at - nowMs) : 0
  const remainingMin = Math.floor(remainingMs / 60000)
  const remaining = next
    ? (remainingMin >= 60
      ? `${Math.floor(remainingMin / 60)}h${remainingMin % 60}m`
      : `${remainingMin}m`)
    : '-'
  return {
    window: window.spec,
    active,
    now: `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`,
    nextLabel: next ? next.label : '-',
    nextAt,
    remaining,
    source: found.source,
  }
}

function cloudKeyStatus(source) {
  if (String(process.env.DEEPSEEK_API_KEY || '').trim()) {
    return { ok: true, source: '环境变量 DEEPSEEK_API_KEY', path: '' }
  }
  const configured = String(source?.fallbackModel?.apiKeyFile ?? '').trim() || DEFAULT_CLOUD_KEY_FILE
  const file = resolve(configured)
  try {
    if (!existsSync(file)) return { ok: false, source: '密钥文件不存在', path: file }
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim()
    if (!raw) return { ok: false, source: '密钥文件为空', path: file }
    return { ok: true, source: '密钥文件', path: file }
  } catch {
    return { ok: false, source: '密钥文件不可读', path: file }
  }
}

function loadCloudKey(source) {
  const envKey = String(process.env.DEEPSEEK_API_KEY || '').trim()
  if (envKey) return { key: envKey, source: 'env' }
  const configured = String(source?.fallbackModel?.apiKeyFile ?? '').trim() || DEFAULT_CLOUD_KEY_FILE
  const file = resolve(configured)
  if (!existsSync(file)) throw new Error(`云端回退密钥文件不存在：${file}`)
  const key = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim()
  if (!key) throw new Error(`云端回退密钥文件为空：${file}`)
  return { key, source: 'file' }
}

// MiMo TTS 密钥状态：只报「有没有、来源」，绝不返回 Key 内容。
function ttsKeyStatus(source) {
  if (String(process.env.MIMO_API_KEY || '').trim()) {
    return { ok: true, source: '环境变量 MIMO_API_KEY', path: '' }
  }
  const configured = String(source?.tts?.apiKeyFile ?? '').trim() || DEFAULT_TTS_KEY_FILE
  const file = resolve(configured)
  try {
    if (!existsSync(file)) return { ok: false, source: '密钥文件不存在', path: file }
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim()
    if (!raw) return { ok: false, source: '密钥文件为空', path: file }
    return { ok: true, source: '密钥文件', path: file }
  } catch {
    return { ok: false, source: '密钥文件不可读', path: file }
  }
}

function loadTtsKey(source) {
  const envKey = String(process.env.MIMO_API_KEY || '').trim()
  if (envKey) return { key: envKey, source: 'env' }
  const configured = String(source?.tts?.apiKeyFile ?? '').trim() || DEFAULT_TTS_KEY_FILE
  const file = resolve(configured)
  if (!existsSync(file)) throw new TtsError(`MiMo 密钥文件不存在：${file}`, { stage: 'auth' })
  const key = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim()
  if (!key) throw new TtsError(`MiMo 密钥文件为空：${file}`, { stage: 'auth' })
  return { key, source: 'file' }
}

export function validateConfig(source, persona) {
  const problems = []
  const warnings = []

  // 2026-11-16：新增 onebot 传输模式（NapCat）；官方模式仍为 official-c2c。
  if (source.mode !== 'official-c2c' && source.mode !== 'onebot') {
    problems.push(`mode 必须是 "official-c2c" 或 "onebot"（当前: ${JSON.stringify(source.mode)}）`)
  }

  if (typeof source.appId !== 'string') problems.push('appId 必须是字符串')
  if (typeof source.appSecret !== 'string') problems.push('appSecret 必须是字符串')
  const appId = typeof source.appId === 'string' ? source.appId.trim() : ''
  const appSecret = typeof source.appSecret === 'string' ? source.appSecret.trim() : ''
  if (!appId && !appSecret) {
    warnings.push('未配置凭据（appId/appSecret 为空）：离线自检可用，但无法上线')
  } else if (!appId) {
    problems.push('appSecret 已填但 appId 为空，凭据不完整')
  } else if (!appSecret) {
    problems.push('appId 已填但 appSecret 为空，凭据不完整')
  } else {
    warnings.push('已配置凭据（内容不显示）；请勿把 config.official.json 发到聊天或仓库')
  }

  const intentSeen = new Set()
  if (!Array.isArray(source.intents) || source.intents.length === 0) {
    problems.push('intents 必须是非空数组，例如 ["C2C_MESSAGE_CREATE", "GROUP_AT_MESSAGE_CREATE"]')
  } else {
    for (const name of source.intents) {
      if (typeof name !== 'string' || !OFFICIAL_INTENT_BITS[name]) {
        problems.push(`intents 含未知事件 ${JSON.stringify(name)}（可选：${Object.keys(OFFICIAL_INTENT_BITS).join('、')}）`)
        continue
      }
      if (intentSeen.has(name)) warnings.push(`intents 重复事件：${name}`)
      intentSeen.add(name)
    }
    if (!intentSeen.has('C2C_MESSAGE_CREATE')) {
      problems.push('intents 必须包含 C2C_MESSAGE_CREATE，否则收不到私聊')
    }
    if (source.allowGroups === true) {
      if (!intentSeen.has('GROUP_AT_MESSAGE_CREATE')) {
        warnings.push('allowGroups=true 但 intents 未含 GROUP_AT_MESSAGE_CREATE：收不到群@事件')
      }
    } else if (source.allowGroups === false && intentSeen.has('GROUP_AT_MESSAGE_CREATE')) {
      problems.push('allowGroups=false 时不能订阅 GROUP_AT_MESSAGE_CREATE（该事件会被忽略）')
    }
  }

  if (typeof source.allowGroups !== 'boolean') {
    problems.push('allowGroups 必须是布尔值（true=处理群聊@，false=只做私聊）')
  }

  if (!Array.isArray(source.allowedGroupIds)) {
    problems.push('allowedGroupIds 必须是数组（空数组 = 所有群可 @）')
  } else {
    const seenGroups = new Set()
    for (const groupId of source.allowedGroupIds) {
      if (typeof groupId !== 'string' || !groupId.trim()) {
        problems.push('allowedGroupIds 里只能放非空字符串 group_openid')
        continue
      }
      const name = groupId.trim()
      if (seenGroups.has(name)) warnings.push(`allowedGroupIds 重复：${name}`)
      seenGroups.add(name)
    }
    if (source.allowGroups !== true && seenGroups.size > 0) {
      warnings.push('allowedGroupIds 非空但 allowGroups=false：群聊未启用，白名单不会生效')
    }
  }

  const groupTurns = Number(source.groupMaxContextTurns)
  if (!Number.isInteger(groupTurns) || groupTurns < 1 || groupTurns > MAX_CONTEXT_TURNS) {
    problems.push(`groupMaxContextTurns 必须是 1~${MAX_CONTEXT_TURNS} 的整数（默认 20）`)
  }

  for (const [key, label] of [
    ['groupRateLimitMsPerMember', 'groupRateLimitMsPerMember'],
    ['groupRateLimitMsPerGroup', 'groupRateLimitMsPerGroup'],
  ]) {
    const value = Number(source[key])
    if (!Number.isInteger(value) || value < 0) {
      problems.push(`${label} 必须是 >= 0 的整数（毫秒；0=关闭该档限流）`)
    }
  }

  if (!Array.isArray(source.allowedOpenIds)) {
    problems.push('allowedOpenIds 必须是数组（空数组 = 不限制）')
  } else {
    const seen = new Set()
    for (const openid of source.allowedOpenIds) {
      if (typeof openid !== 'string' || !openid.trim()) {
        problems.push('allowedOpenIds 里只能放非空字符串 openid')
        continue
      }
      if (seen.has(openid.trim())) warnings.push(`allowedOpenIds 重复：${openid.trim()}`)
      seen.add(openid.trim())
    }
  }

  for (const [name, section] of [['model', source.model], ['fallbackModel', source.fallbackModel]]) {
    if (!isObject(section)) {
      problems.push(`${name} 必须是对象`)
      continue
    }
    const baseURL = String(section.baseURL ?? '').trim()
    if (!baseURL) {
      problems.push(`${name}.baseURL 缺失`)
    } else {
      try {
        new URL(baseURL)
      } catch {
        problems.push(`${name}.baseURL 不是合法 URL: ${baseURL}`)
      }
    }
    if (!String(section.model ?? '').trim()) problems.push(`${name}.model 缺失`)
    if (name === 'model') {
      if (!(Number(section.maxTokens) > 0)) problems.push('model.maxTokens 必须是正整数')
      if (!(Number(section.timeoutMs) >= 1000)) problems.push('model.timeoutMs 必须 >= 1000')
    }
  }

  if (!persona.ok) {
    problems.push(persona.error)
  } else {
    for (const term of REQUIRED_PERSONA_TERMS) {
      if (!persona.text.includes(term)) {
        problems.push(`人设缺少官方版必需条款「${term}」，请检查 ${persona.file}`)
      }
    }
  }

  // personaByRoute：可选；只允许 cloud / local 两个键，值必须是非空字符串。
  if (source.personaByRoute !== undefined) {
    if (!isObject(source.personaByRoute)) {
      problems.push('personaByRoute 必须是对象，例如 { "local": "../persona/system-prompt-local.txt" }')
    } else {
      for (const [key, value] of Object.entries(source.personaByRoute)) {
        if (!['cloud', 'local'].includes(key)) {
          warnings.push(`personaByRoute 含未知 route「${key}」（只认 cloud / local，已忽略）`)
          continue
        }
        if (typeof value !== 'string' || !value.trim()) {
          problems.push(`personaByRoute.${key} 必须是非空字符串路径（相对 config.official.json 所在目录）`)
        }
      }
    }
  }

  // v1.10.0：personaInjection 可选；style 只认 user/system，kb/raw 开关必须是布尔。
  if (source.personaInjection !== undefined) {
    if (!isObject(source.personaInjection)) {
      problems.push('personaInjection 必须是对象，例如 { "style": "user", "kbUsePersona": false, "rawUsePersona": false }')
    } else {
      const style = source.personaInjection.style
      if (style !== undefined && !['user', 'system'].includes(String(style).trim().toLowerCase())) {
        problems.push('personaInjection.style 只能是 "user" 或 "system"')
      }
      for (const key of ['kbUsePersona', 'rawUsePersona']) {
        if (source.personaInjection[key] !== undefined && typeof source.personaInjection[key] !== 'boolean') {
          problems.push(`personaInjection.${key} 必须是布尔值（true/false）`)
        }
      }
    }
  }

  // v0.3.3：memory（可选；非法值只警告并回落默认，不阻塞上线——持久化坏了也不该让机器人停摆）。
  if (source.memory !== undefined) {
    if (!isObject(source.memory)) {
      warnings.push('memory 必须是对象，例如 { "persist": true, "dir": "state\\\\history", "groupDir": "state\\\\groupmem" }')
    } else {
      const raw = source.memory
      if (raw.persist !== undefined && typeof raw.persist !== 'boolean') {
        warnings.push('memory.persist 必须是布尔值（true=落盘，false=纯内存）')
      }
      for (const key of ['dir', 'groupDir']) {
        if (raw[key] !== undefined && (typeof raw[key] !== 'string' || !raw[key].trim())) {
          warnings.push(`memory.${key} 必须是非空字符串路径（相对 config.official.json 所在目录）`)
        }
      }
      const ranges = [['maxTurns', 1, MAX_CONTEXT_TURNS], ['idleExpireMs', 0, 30 * 24 * 60 * 60 * 1000], ['flushDebounceMs', 0, 60_000]]
      for (const [key, min, max] of ranges) {
        if (raw[key] === undefined) continue
        const value = Number(raw[key])
        if (!Number.isInteger(value) || value < min || value > max) {
          warnings.push(`memory.${key} 必须是 ${min}~${max} 的整数（毫秒；0=不过期/立即写）`)
        }
      }
    }
  }

  if (typeof source.sandbox !== 'boolean') {
    problems.push('sandbox 必须是布尔值（true=沙箱，false=正式）')
  } else if (source.sandbox === true) {
    warnings.push('sandbox=true：API 走沙箱域名；若后台是正式环境，请把 sandbox 改成 false')
  }

  if (!String(source.logDir ?? '').trim()) problems.push('logDir 缺失')

  const rate = Number(source.rateLimitMsPerUser)
  if (!Number.isInteger(rate) || rate < 0) {
    problems.push('rateLimitMsPerUser 必须是 >= 0 的整数（毫秒）')
  }

  // 限流提示文案（可选）：字符串或 { private, group }；空白/超长的具体值由运行时归一化兜底。
  if (source.rateLimitReply !== undefined) {
    const reply = source.rateLimitReply
    if (typeof reply === 'string') {
      if (!reply.trim()) problems.push('rateLimitReply 字符串不能为空')
    } else if (!isObject(reply)) {
      problems.push('rateLimitReply 必须是字符串或对象 { "private": "...", "group": "..." }')
    } else {
      for (const key of ['private', 'group']) {
        if (reply[key] === undefined) continue
        if (typeof reply[key] !== 'string' || !reply[key].trim()) {
          problems.push(`rateLimitReply.${key} 必须是非空字符串`)
        } else if (countChars(reply[key]) > RATE_LIMIT_REPLY_MAX_CHARS) {
          warnings.push(`rateLimitReply.${key} 超过 ${RATE_LIMIT_REPLY_MAX_CHARS} 字，运行时将截断`)
        }
      }
    }
  }

  const turns = Number(source.maxContextTurns)
  if (!Number.isInteger(turns) || turns < 1 || turns > MAX_CONTEXT_TURNS) {
    problems.push(`maxContextTurns 必须是 1~${MAX_CONTEXT_TURNS} 的整数（默认 20）`)
  }

  // v1.5：上下文 token 预算。正整数；<4096 时只够人设+最近 1 轮，给出警告。
  const contextBudget = Number(source.contextTokenBudget)
  if (!Number.isInteger(contextBudget) || contextBudget < 1) {
    problems.push('contextTokenBudget 必须是正整数（token；默认 65536）')
  } else if (contextBudget < 4096) {
    warnings.push(`contextTokenBudget=${contextBudget} < 4096：可能连人设+1 轮都放不下，会只发本轮`)
  } else if (contextBudget > 1_048_576) {
    warnings.push(`contextTokenBudget=${contextBudget} > 1048576：超出上游上下文能力时请求可能被拒`)
  }

  const cloudKey = cloudKeyStatus(source)
  if (!cloudKey.ok) {
    warnings.push(`云端回退密钥不可用（${cloudKey.source}）：本地连续失败时将无法回退云端`)
  }

  // 视觉理解：字段缺失回退默认值；未知 scope 视为配置错误（运行时会失败即关）。
  const visionSection = source.vision
  if (!isObject(visionSection)) {
    problems.push('vision 必须是对象，例如 { "enabled": true, "scope": "cloud", "model": "deepseek-flash" }')
  } else {
    if (typeof visionSection.enabled !== 'boolean') problems.push('vision.enabled 必须是布尔值')
    const visionScope = String(visionSection.scope ?? '').trim().toLowerCase()
    if (!VISION_SCOPES.includes(visionScope)) {
      problems.push(`vision.scope 只能是 ${VISION_SCOPES.join(' / ')}（当前 ${JSON.stringify(visionSection.scope)}）`)
    }
    if (!String(visionSection.model ?? '').trim()) problems.push('vision.model 缺失')
    if (!(Number(visionSection.maxTokens) > 0)) problems.push('vision.maxTokens 必须是正整数')
    if (!Number.isInteger(Number(visionSection.maxImages)) || Number(visionSection.maxImages) < 1 || Number(visionSection.maxImages) > 8) {
      problems.push('vision.maxImages 必须是 1~8 的整数')
    }
    if (!(Number(visionSection.maxBytes) >= 1024)) problems.push('vision.maxBytes 必须是 >= 1024 的整数（字节）')
    if (!(Number(visionSection.timeoutMs) >= 5000)) problems.push('vision.timeoutMs 必须 >= 5000')
    if (Number(visionSection.maxBytes) > MAX_VISION_REQUEST_BYTES) {
      warnings.push(`vision.maxBytes=${formatBytes(visionSection.maxBytes)} 超过单次请求上限 ${formatBytes(MAX_VISION_REQUEST_BYTES)}，超大图片会在发出前被丢弃`)
    }
    if (Number(visionSection.maxTokens) > 0 && Number(visionSection.maxTokens) < 1500) {
      warnings.push('vision.maxTokens < 1500：思考可能吃光输出，建议 >= 2000')
    }
    if (visionSection.enabled === true && !cloudKey.ok) {
      warnings.push('vision.enabled=true 但云端密钥不可用：有图消息会降级回文本路径（max_tokens 回到 1000）')
    }
  }

  // 每日 token 配额：只校验形状与取值；enabled=false 时完全不检查也不计数。
  const quotaSection = source.quota
  if (!isObject(quotaSection)) {
    problems.push('quota 必须是对象，例如 { "enabled": true, "perUserDaily": 100000, "perGroupDaily": 1000000 }')
  } else {
    if (typeof quotaSection.enabled !== 'boolean') problems.push('quota.enabled 必须是布尔值')
    const perUser = Number(quotaSection.perUserDaily)
    if (!Number.isInteger(perUser) || perUser <= 0) {
      problems.push('quota.perUserDaily 必须是正整数（token/日/用户）')
    }
    const perGroup = Number(quotaSection.perGroupDaily)
    if (!Number.isInteger(perGroup) || perGroup <= 0) {
      problems.push('quota.perGroupDaily 必须是正整数（token/日/群）')
    }
    const warnRatio = Number(quotaSection.warnAtRatio)
    if (!Number.isFinite(warnRatio) || warnRatio <= 0 || warnRatio > 1) {
      problems.push('quota.warnAtRatio 必须是 (0,1] 的小数（0.9 = 用掉 90% 时提示一次）')
    }
    if (typeof quotaSection.ownerExempt !== 'boolean') problems.push('quota.ownerExempt 必须是布尔值')
    if (!Array.isArray(quotaSection.exemptOpenIds)) {
      problems.push('quota.exemptOpenIds 必须是数组（空数组 = 只豁免 owner）')
    } else {
      const seen = new Set()
      for (const openid of quotaSection.exemptOpenIds) {
        if (typeof openid !== 'string' || !openid.trim()) {
          problems.push('quota.exemptOpenIds 里只能放非空字符串 openid')
          continue
        }
        if (seen.has(openid.trim())) warnings.push(`quota.exemptOpenIds 重复：${openid.trim()}`)
        seen.add(openid.trim())
      }
    }
    if (quotaSection.enabled === true && Number.isInteger(perUser) && perUser > 0 && perUser < 1000) {
      warnings.push('quota.perUserDaily < 1000：一条消息就可能用完当日额度，建议 >= 100000')
    }
  }

  // v0.2.2：KB 压缩策略（可选；缺省=DEFAULTS 的 cloudNoCompress=true）。只校验形状。
  if (source.kb !== undefined) {
    if (!isObject(source.kb)) {
      problems.push('kb 必须是对象，例如 { "cloudNoCompress": true }')
    } else if (source.kb.cloudNoCompress !== undefined && typeof source.kb.cloudNoCompress !== 'boolean') {
      problems.push('kb.cloudNoCompress 必须是布尔值（true=8083 云端不压缩；false=回退旧行为）')
    }
  }

  // v0.3.8：云端 API 原生联网（DeepSeek Search API）。
  if (source.nativeWeb !== undefined) {
    const native = source.nativeWeb
    if (!isObject(native)) {
      problems.push('nativeWeb 必须是对象，例如 { "enabled": true, "endpoint": "https://api.deepseek.com/v1/tools/search" }')
    } else {
      if (native.enabled !== undefined && typeof native.enabled !== 'boolean') {
        problems.push('nativeWeb.enabled 必须是布尔值（false=回滚 8083 本地联网）')
      }
      if (native.endpoint !== undefined && !/^https?:\/\//i.test(String(native.endpoint))) {
        problems.push('nativeWeb.endpoint 必须是 http(s) URL（默认 DeepSeek /v1/tools/search）')
      }
      for (const [name, min, max] of [['count', 1, 50], ['maxCharsPerResult', 80, 2000], ['totalChars', 400, 8000], ['timeoutMs', 3000, 60000]]) {
        if (native[name] === undefined) continue
        const value = Number(native[name])
        if (!Number.isFinite(value) || value < min || value > max) {
          problems.push(`nativeWeb.${name} 需在 ${min}~${max}`)
        }
      }
      if (native.fallbackToLocalWeb !== undefined && typeof native.fallbackToLocalWeb !== 'boolean') {
        problems.push('nativeWeb.fallbackToLocalWeb 必须是布尔值')
      }
      if (native.autoKeywords !== undefined && (!Array.isArray(native.autoKeywords) || native.autoKeywords.some((item) => typeof item !== 'string'))) {
        problems.push('nativeWeb.autoKeywords 必须是字符串数组')
      }
    }
  }

  // 人声合成（MiMo TTS v0.2.4）：默认关；开启后仍需每位用户 /voice on 才对他生效。
  // 语音条数独立配额，不计入 token 配额；合成失败只记 warn，不影响文字回复。
  const ttsSection = source.tts
  if (!isObject(ttsSection)) {
    problems.push('tts 必须是对象，例如 { "enabled": true, "provider": "mimo", "model": "mimo-v2.5-tts", "voice": "mimo_default", "format": "mp3" }')
  } else {
    for (const warning of resolveTtsConfig(source).warnings) warnings.push(warning)
    if (typeof ttsSection.enabled !== 'boolean') problems.push('tts.enabled 必须是布尔值')
    if (ttsSection.onlyVoice !== undefined && typeof ttsSection.onlyVoice !== 'boolean') {
      problems.push('tts.onlyVoice 必须是布尔值（true=语音模式只发语音；TTS 全失败才回文字）')
    }
    if (ttsSection.maxChars !== undefined
      && !(Number(ttsSection.maxChars) >= 20 && Number(ttsSection.maxChars) <= 600)) {
      problems.push('tts.maxChars 需在 20~600（默认 200）')
    }
    if (ttsSection.perUserDaily !== undefined) {
      const perUser = Number(ttsSection.perUserDaily)
      if (!Number.isInteger(perUser) || perUser < 0 || perUser > 500) {
        problems.push('tts.perUserDaily 需在 0~500 的整数（0=不限，默认 0）')
      }
    }
    if (ttsSection.enabled === true) {
      const keyState = ttsKeyStatus(source)
      if (!keyState.ok) {
        warnings.push(`tts.enabled=true 但 MiMo 密钥不可用（${keyState.source}）：语音会失败并只记 warn，文字回复不受影响`)
      }
      if (String(ttsSection.scope ?? 'cloud').trim().toLowerCase() !== 'cloud') {
        warnings.push('tts.scope 只支持 cloud：其它取值按 cloud 处理')
      }
    }
  }

  // 表情理解：只校验开关/作用域；未知 scope 视为配置错误（运行时会失败即关）。
  const emojiSection = source.emoji
  if (!isObject(emojiSection)) {
    problems.push('emoji 必须是对象，例如 { "enabled": true, "scope": "cloud" }')
  } else {
    if (typeof emojiSection.enabled !== 'boolean') problems.push('emoji.enabled 必须是布尔值')
    const emojiScope = String(emojiSection.scope ?? '').trim().toLowerCase()
    if (!EMOJI_SCOPES.includes(emojiScope)) {
      problems.push(`emoji.scope 只能是 ${EMOJI_SCOPES.join(' / ')}（当前 ${JSON.stringify(emojiSection.scope)}）`)
    }
    if (emojiSection.enabled === true
      && emojiScope === 'cloud'
      && !cloudKbRouteOf(source.model?.baseURL)) {
      warnings.push(`emoji.scope=cloud 但 model.baseURL 不是云端 KB 端点（8085/8083）：默认主路线不会注入表情提示（切 /model cloud 或改 endpoint 后才生效）`)
    }
  }

  // v0.2.7：拟人化分句（replySplit）。缺省 = DEFAULTS.replySplit（enabled=false）；
  // 只有显式 enabled=true 且 route=cloud 才生效；校验范围与 chatstyle.resolveReplySplit 保持一致。
  // v0.3.0：新增 mode（marker|punct）/ markerOpen / markerClose（尖括号标记断句）。
  if (source.replySplit !== undefined) {
    const split = source.replySplit
    if (!isObject(split)) {
      problems.push('replySplit 必须是对象，例如 { "enabled": true, "scope": "cloud", "mode": "marker", "maxLen": 60, "maxParts": 4 }')
    } else {
      for (const warning of resolveReplySplit(source).warnings) warnings.push(warning)
      if (split.enabled !== undefined && typeof split.enabled !== 'boolean') {
        problems.push('replySplit.enabled 必须是布尔值')
      }
      if (split.scope !== undefined && String(split.scope).trim().toLowerCase() !== 'cloud') {
        problems.push('replySplit.scope 只支持 "cloud"（local/kb/raw 不启用分句）')
      }
      if (split.mode !== undefined && !['marker', 'punct'].includes(String(split.mode).trim().toLowerCase())) {
        problems.push('replySplit.mode 只支持 "marker" / "punct"（默认 marker；punct=旧标点切句，可回滚）')
      }
      const markerField = (name, value) => {
        if (value === undefined) return
        const chars = [...String(value).trim()]
        if (!(chars.length >= 1 && chars.length <= 2) || /[\s\u0000-\u001f]/u.test(String(value).trim())) {
          problems.push(`replySplit.${name} 需为 1~2 个非空白字符（默认 "<" / ">"）`)
        }
      }
      markerField('markerOpen', split.markerOpen)
      markerField('markerClose', split.markerClose)
      if (split.markerOpen !== undefined && split.markerClose !== undefined
        && String(split.markerOpen).trim() === String(split.markerClose).trim()) {
        problems.push('replySplit.markerOpen 与 markerClose 不能相同')
      }
      if (split.maxLen !== undefined
        && !(Number.isInteger(Number(split.maxLen)) && Number(split.maxLen) >= 10 && Number(split.maxLen) <= 500)) {
        problems.push('replySplit.maxLen 需在 10~500 的整数（默认 60）')
      }
      if (split.maxParts !== undefined
        && !(Number.isInteger(Number(split.maxParts)) && Number(split.maxParts) >= 1 && Number(split.maxParts) <= 10)) {
        problems.push('replySplit.maxParts 需在 1~10 的整数（默认 4）')
      }
      if (split.minPartChars !== undefined
        && !(Number.isInteger(Number(split.minPartChars)) && Number(split.minPartChars) >= 0 && Number(split.minPartChars) <= 40)) {
        problems.push('replySplit.minPartChars 需在 0~40 的整数（默认 8）')
      }
    }
  }

  // v0.2.7：infinity 模式。默认关；开启后仅 route=cloud 生效（与 replySplit 同一 scope 约定）。
  if (source.infinity !== undefined) {
    const infinity = source.infinity
    if (!isObject(infinity)) {
      problems.push('infinity 必须是对象，例如 { "enabled": false, "p": 0.05, "perGroupPerMinute": 2, "memoryPerGroup": 200 }')
    } else {
      for (const warning of resolveInfinityConfig(source).warnings) warnings.push(warning)
      if (infinity.enabled !== undefined && typeof infinity.enabled !== 'boolean') {
        problems.push('infinity.enabled 必须是布尔值')
      }
      if (infinity.p !== undefined && !(Number(infinity.p) >= 0 && Number(infinity.p) <= 1)) {
        problems.push('infinity.p 需在 0~1（默认 0.05）')
      }
      if (infinity.perGroupPerMinute !== undefined
        && !(Number.isInteger(Number(infinity.perGroupPerMinute))
          && Number(infinity.perGroupPerMinute) >= 0
          && Number(infinity.perGroupPerMinute) <= 60)) {
        problems.push('infinity.perGroupPerMinute 需在 0~60 的整数（默认 2）')
      }
      if (infinity.memberCooldownMs !== undefined
        && !(Number.isInteger(Number(infinity.memberCooldownMs))
          && Number(infinity.memberCooldownMs) >= 0
          && Number(infinity.memberCooldownMs) <= 86_400_000)) {
        problems.push('infinity.memberCooldownMs 需在 0~86400000 的整数（默认 60000）')
      }
      if (infinity.memoryPerGroup !== undefined
        && !(Number.isInteger(Number(infinity.memoryPerGroup))
          && Number(infinity.memoryPerGroup) >= 10
          && Number(infinity.memoryPerGroup) <= 2000)) {
        problems.push('infinity.memoryPerGroup 需在 10~2000 的整数（默认 200）')
      }
      if (infinity.keywords !== undefined
        && !(Array.isArray(infinity.keywords) && infinity.keywords.every((item) => typeof item === 'string'))) {
        problems.push('infinity.keywords 必须是字符串数组')
      }
      if (infinity.ignoreFullMessagesWhenOff !== undefined && typeof infinity.ignoreFullMessagesWhenOff !== 'boolean') {
        problems.push('infinity.ignoreFullMessagesWhenOff 必须是布尔值（默认 true）')
      }
      // v0.3.4：向量触发段（mode / vector.*）。非法值由 resolveInfinityConfig 回落并给 warning，
      // 这里只拦「类型明显不对」的写法，避免 --check-config 假装配置真的生效。
      if (infinity.mode !== undefined
        && !['keyword', 'vector', 'hybrid'].includes(String(infinity.mode).trim().toLowerCase())) {
        problems.push('infinity.mode 只能是 keyword|vector|hybrid（默认 keyword）')
      }
      if (infinity.vector !== undefined) {
        if (!isObject(infinity.vector)) {
          problems.push('infinity.vector 必须是对象（baseURL/model/threshold/anchors/timeoutMs/cacheSize）')
        } else {
          const vector = infinity.vector
          if (vector.baseURL !== undefined
            && !(typeof vector.baseURL === 'string' && /^https?:\/\//iu.test(vector.baseURL.trim()))) {
            problems.push('infinity.vector.baseURL 必须是 http(s) 地址（默认 http://127.0.0.1:8090）')
          }
          if (vector.model !== undefined && !(typeof vector.model === 'string' && vector.model.trim())) {
            problems.push('infinity.vector.model 必须是非空字符串（默认 bge）')
          }
          if (vector.threshold !== undefined
            && !(Number.isFinite(Number(vector.threshold))
              && Number(vector.threshold) >= 0.3
              && Number(vector.threshold) <= 0.9)) {
            problems.push('infinity.vector.threshold 需在 0.3~0.9（默认 0.55）')
          }
          if (vector.anchors !== undefined
            && !(Array.isArray(vector.anchors) && vector.anchors.every((item) => typeof item === 'string'))) {
            problems.push('infinity.vector.anchors 必须是字符串数组')
          }
          if (vector.timeoutMs !== undefined
            && !(Number.isInteger(Number(vector.timeoutMs))
              && Number(vector.timeoutMs) >= 200
              && Number(vector.timeoutMs) <= 30_000)) {
            problems.push('infinity.vector.timeoutMs 需在 200~30000 的整数（默认 3000）')
          }
          if (vector.cacheSize !== undefined
            && !(Number.isInteger(Number(vector.cacheSize))
              && Number(vector.cacheSize) >= 16
              && Number(vector.cacheSize) <= 4096)) {
            problems.push('infinity.vector.cacheSize 需在 16~4096 的整数（默认 512）')
          }
        }
      }
      // v0.3.5：活跃态（active state）——只影响向量阈值；活跃阈值必须低于基础阈值。
      if (infinity.active !== undefined) {
        if (!isObject(infinity.active)) {
          problems.push('infinity.active 必须是对象（enabled/windowMs/threshold/refreshOnHit）')
        } else {
          const activeCfg = infinity.active
          if (activeCfg.enabled !== undefined && typeof activeCfg.enabled !== 'boolean') {
            problems.push('infinity.active.enabled 必须是布尔值（默认 true）')
          }
          if (activeCfg.windowMs !== undefined
            && !(Number.isInteger(Number(activeCfg.windowMs))
              && Number(activeCfg.windowMs) >= 10_000
              && Number(activeCfg.windowMs) <= 3_600_000)) {
            problems.push('infinity.active.windowMs 需在 10000~3600000 的整数（10~3600 秒，默认 180000）')
          }
          if (activeCfg.refreshOnHit !== undefined && typeof activeCfg.refreshOnHit !== 'boolean') {
            problems.push('infinity.active.refreshOnHit 必须是布尔值（默认 true）')
          }
          const activeBase = resolveInfinityConfig(source).config.vector.threshold
          if (activeCfg.threshold !== undefined) {
            const activeValue = Number(activeCfg.threshold)
            if (!(Number.isFinite(activeValue) && activeValue >= 0.2 && activeValue <= 0.9)) {
              problems.push('infinity.active.threshold 需在 0.2~0.9（默认 0.45）')
            } else if (activeValue >= activeBase) {
              problems.push(`infinity.active.threshold 必须小于基础阈值 ${activeBase}（当前: ${activeValue}）`)
            }
          }
        }
      }
      if (infinity.enabled === true && source.allowGroups !== true) {
        warnings.push('infinity.enabled=true 但 allowGroups=false：群聊未启用，群记忆/自由发言不会发生')
      }
      if (infinity.mode === 'vector' && isObject(infinity.vector) && Array.isArray(infinity.vector.anchors)
        && infinity.vector.anchors.length === 0) {
        warnings.push('infinity.mode=vector 但 anchors 为空：向量判定永远不命中，会一直不说话')
      }
    }
  }

  return { problems, warnings, appId, appSecret }
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

export function createLogger(logDir) {
  mkdirSync(logDir, { recursive: true })
  const file = join(logDir, `official-${localDateStamp()}.log`)

  function log(level, event, fields = {}) {
    const record = {
      ts: new Date().toISOString(),
      level,
      event,
      ...redactValue(fields),
    }
    try {
      appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
    } catch (error) {
      console.error(`[official] 写日志失败: ${error?.message || error}`)
    }
    const detail = Object.keys(record).length > 3 ? ` ${JSON.stringify(record)}` : ''
    const line = `[official] ${record.ts} [${level}] ${event}${detail}`
    if (level === 'error') console.error(line)
    else console.log(line)
  }

  return { log, file }
}

// ---------------------------------------------------------------------------
// 模型调用（本地优先，失败回退云端）
// ---------------------------------------------------------------------------

// 方案 I：人设与硬性要求全部拼进最后一条 user 消息（buildMessages 由 identity-guard.mjs
// 统一提供），system 保持为空。命中 AI 自称字眼只看不删，累加 identityLeakCount。
let identityLeakCount = 0

function trackIdentityLeak(replyText, log, fields = {}) {
  const scan = scanIdentityLeak(replyText)
  if (scan.count === 0) return scan
  identityLeakCount += scan.count
  log('warn', 'identity_leak', {
    ...fields,
    count: scan.count,
    identityLeakCount,
    hits: scan.hits,
    note: '回复包含 AI 自称字眼（内容未删除，仅统计）',
  })
  return scan
}

// v1.4.0：请求头组合抽成纯函数，便于单测（不读全局、不含密钥打印）。
// 文本/云端请求可带 x-kb-web / x-kb-mode；视觉直连（api.deepseek.com）永远不带这两个头。
export function buildLlmRequestHeaders(controlHeaders = {}, apiKey = '') {
  const headers = { ...(controlHeaders || {}), 'content-type': 'application/json', accept: 'application/json' }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  return headers
}

export function buildVisionRequestHeaders(apiKey = '') {
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  return headers
}

async function requestLlm(route, messages, requestId, log, controlHeaders = {}, source = null) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), route.timeoutMs)
  const body = buildChatRequestBody(route, messages)
  // v0.2.1：仅 8083 云端 KB 路线按北京时间追加 x-kb-upstream；8081 本地路线不加。
  const now = new Date()
  const peakHeaders = peakValleyHeaderFor(source, now, route.url)
  const upstreamHeader = peakHeaders['x-kb-upstream'] || ''
  const peakPhase = upstreamHeader
    ? resolveUpstreamByClock(now, source?.peakValleyRouting).phase
    : ''
  const effectiveControlHeaders = { ...(controlHeaders || {}), ...peakHeaders, ...kbCompressHeaderFor(source, route.url) }
  log('info', 'llm_request', {
    requestId,
    route: route.name,
    routeLabel: route.label || route.name,
    model: route.model,
    messages: messages.length,
    maxTokens: route.maxTokens,
    timeoutMs: route.timeoutMs,
    kbWeb: effectiveControlHeaders['x-kb-web'] || 'auto',
    kbMode: effectiveControlHeaders['x-kb-mode'] || 'on',
    kbCompress: effectiveControlHeaders['x-kb-compress'] || 'auto',
    upstream: upstreamHeader || 'default',
    upstreamPhase: peakPhase,
  })
  try {
    const headers = buildLlmRequestHeaders(effectiveControlHeaders, route.apiKey)
    const response = await fetch(route.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const raw = await response.text()
    let data = {}
    try {
      data = raw ? JSON.parse(raw) : {}
    } catch {
      throw new Error(`模型返回非 JSON（HTTP ${response.status}）`)
    }
    if (!response.ok) {
      const detail = data?.error?.message || data?.message || truncate(raw, 300)
      const err = new Error(`模型 HTTP ${response.status}: ${detail}`)
      // t68 断片：捕获 provider 回复风控信号（只看状态码+上游文案特征，本地不读/不审消息内容）
      if (isProviderFilterSignal(response.status, detail)) err.contentFiltered = true
      throw err
    }
    const content = data?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error('模型返回空文本（本地思考模型可能把 max_tokens 耗在思考上，或服务未就绪）')
    }
    const durationMs = Date.now() - started
    const usage = data.usage || {}
    const finishReason = data?.choices?.[0]?.finish_reason ?? null
    const kb = isObject(data?.kb) ? data.kb : null
    // v0.2.2：从 KB 响应头取参考资料字符（off 时为全量正文）；估算 token 只用于展示，
    // 真正的计费口径仍是上游 usage（参考资料在主请求 prompt 内，天然包含）。
    // t18：缺头（headers.has()=false）与「真 0 字」必须可区分——缺头返回 null，真 0 返回 0。
    const headerNumber = (name) => {
      const raw = response.headers.get(name)
      if (raw === null || raw === undefined) return null
      const text = String(raw).trim()
      if (!text) return null
      const value = Number(text)
      return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
    }
    const kbRefChars = headerNumber('x-kb-ref-chars')
    const kbWebChars = headerNumber('x-kb-web-chars')
    const kbRefCharsPresent = response.headers.has('x-kb-ref-chars')
    const kbWebCharsPresent = response.headers.has('x-kb-web-chars')
    const kbCompressUsed = response.headers.get('x-kb-compress')
      || (kbCompressHeaderFor(source, route.url)['x-kb-compress'] ? 'off' : 'auto')
    const kbRefEstimate = estimateRefTokens(kbRefChars)
    const kbWebEstimate = estimateRefTokens(kbWebChars)
    if (kbRefChars !== null || kbWebChars !== null) {
      log('info', 'kb_ref_tokens', {
        requestId,
        route: route.name,
        // chars=null 表示该头缺失（KB 未介入/请求未过服务端）；chars=0 才是「真 0 字」。
        chars: kbRefChars,
        charsHeader: kbRefCharsPresent,
        webChars: kbWebChars,
        webCharsHeader: kbWebCharsPresent,
        estUsage: kbRefEstimate,
        webEstUsage: kbWebEstimate,
        compress: kbCompressUsed,
        countedInPromptUsage: true,
        note: '参考资料在主请求 prompt 内，上游 usage.prompt_tokens/total_tokens 已包含；此处 estUsage 仅供展示',
      })
    }
    log('info', 'llm_response', {
      requestId,
      route: route.name,
      routeLabel: route.label || route.name,
      model: route.model,
      durationMs,
      promptTokens: usage.prompt_tokens ?? null,
      completionTokens: usage.completion_tokens ?? null,
      finishReason,
      kbHits: kb?.hits ?? null,
      web: kb?.web ?? null,
      kbRefChars,
      kbWebChars,
      kbCompress: kbCompressUsed,
      contentChars: content.length,
    })
    return {
      content: content.trim(),
      durationMs,
      usage,
      finishReason,
      kb,
      kbRefChars,
      kbWebChars,
      kbCompress: kbCompressUsed,
      kbRefEstimate,
      kbWebEstimate,
      route: route.name,
      routeLabel: route.label || route.name,
    }
  } catch (error) {
    const label = route.name === 'cloud' ? '云端模型' : (route.name === 'kb' ? '本地资料模型(kb)' : '本地模型')
    const message = error?.name === 'AbortError'
      ? `${label}请求超时（${route.timeoutMs}ms）`
      : `${label}调用失败：${error?.message || error}`
    log('error', 'llm_error', {
      requestId,
      route: route.name,
      durationMs: Date.now() - started,
      error: message,
    })
    const wrapped = new Error(message)
    wrapped.cause = error
    throw wrapped
  } finally {
    clearTimeout(timer)
  }
}

// 视觉直连：绕过 8083 的纯文本 KB 代理，直接打 DeepSeek 多模态接口。
// 不发送 thinking:disabled（默认思考保持开启）；max_tokens 由调用方按「有图」规则传入。
async function requestVisionModel({
  url,
  apiKey,
  model,
  messages,
  maxTokens,
  timeoutMs,
  temperature,
  requestId,
  imageCount = 0,
  imageBytes = 0,
  log = null,
}) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const body = {
    model,
    messages,
    max_tokens: maxTokens,
    temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.75,
    stream: false,
  }
  log?.('info', 'vision_request', {
    requestId,
    model,
    endpoint: url,
    imageCount,
    imageBytes,
    maxTokensUsed: maxTokens,
    degraded: false,
    degradeReason: '',
  })
  try {
    const headers = buildVisionRequestHeaders(apiKey)
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const raw = await response.text()
    let data = {}
    try {
      data = raw ? JSON.parse(raw) : {}
    } catch {
      throw new Error(`视觉模型返回非 JSON（HTTP ${response.status}）`)
    }
    if (!response.ok) {
      const detail = data?.error?.message || data?.message || truncate(raw, 300)
      throw new Error(`视觉模型 HTTP ${response.status}: ${detail}`)
    }
    const content = data?.choices?.[0]?.message?.content
    const usage = isObject(data?.usage) ? data.usage : {}
    return {
      content: typeof content === 'string' ? content.trim() : '',
      durationMs: Date.now() - started,
      usage,
      finishReason: data?.choices?.[0]?.finish_reason ?? null,
      reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens
        ?? usage?.reasoning_tokens
        ?? null,
      model,
      maxTokensUsed: maxTokens,
    }
  } catch (error) {
    const durationMs = Date.now() - started
    const message = error?.name === 'AbortError'
      ? `视觉模型请求超时（${timeoutMs}ms）`
      : `视觉模型调用失败：${error?.message || error}`
    const wrapped = new Error(message)
    wrapped.cause = error
    wrapped.durationMs = durationMs
    throw wrapped
  } finally {
    clearTimeout(timer)
  }
}

let localFailureStreak = 0

// t33：KB 两段式（Stage1 带 x-kb-mode: off + 提示；有 [KB] 标记才 Stage2 默认注入）。
// auto 模式完全不走这里，原 callModel 路径逐字节保持现状。
function lastUserContent(messages = []) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (String(messages[i]?.role ?? '') === 'user') return String(messages[i]?.content ?? '')
  }
  return ''
}

// 2026-11-13：联网也改成「模型自决」——Stage1 里模型需要外部信息时输出 [WEB]检索词，
// 由适配层真调 Search API 并把结果注入 Stage2；不再靠关键词判断是否联网。
export const WEB_MARKER_RE = /^[ \t]*\[WEB\][ \t]*(.{1,24})$/u
export const WEB_HINT = [
  '',
  '【联网】需要外部实时信息（新闻/最新事实/核验传闻）才能答准时，先单独输出一行：',
  '[WEB]检索词',
  '（行首标记，检索词 ≤24 字，写具体主题/人名/事件；不需要联网就不要输出这个标记。）',
].join('\n')

export function parseWebMarker(text = '') {
  for (const line of String(text ?? '').split(/\r?\n/u)) {
    const m = line.match(WEB_MARKER_RE)
    if (!m) continue
    const keyword = String(m[1] ?? '').trim()
    if (!keyword || keyword.length > 24) continue
    if (!/[^\s\p{P}\p{S}\p{N}]/u.test(keyword)) continue
    return { matched: true, keyword }
  }
  return { matched: false, keyword: '' }
}

export function stripWebMarker(text = '') {
  return String(text ?? '').replace(/^[ \t]*\[WEB\][^\n]*$/gmu, '').trim()
}

export function appendWebHint(messages = [], hint = WEB_HINT) {
  const list = (Array.isArray(messages) ? messages : []).map((m) => ({ ...m }))
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (String(list[i]?.role ?? '') !== 'user') continue
    list[i] = { ...list[i], content: `${String(list[i].content ?? '')}${hint}` }
    break
  }
  return list
}

async function callModelKbTwoStage({ source, routes, messages, requestId, log, controlHeaders = {} }) {
  const startedAt = Date.now()
  const originalUser = lastUserContent(messages)
  const stage1Headers = { ...controlHeaders, 'x-kb-mode': 'off' }
  const stage1 = await requestLlm(routes.local, appendWebHint(appendKbHint(messages, buildKbHint())), requestId, log, stage1Headers, source)
  const marker = parseKbMarker(stage1.content)
  const webMarker = parseWebMarker(stage1.content)
  log('info', 'kb_stage1', {
    requestId,
    ms: stage1.durationMs,
    chars: String(stage1.content ?? '').length,
    promptTokens: stage1.usage?.prompt_tokens ?? null,
    completionTokens: stage1.usage?.completion_tokens ?? null,
    marker: marker.matched,
    webMarker: webMarker.matched,
  })
  // 模型自决联网：Stage1 输出 [WEB]检索词 → 适配层调 Search API，结果注入 Stage2。
  let webRefs = ''
  if (webMarker.matched) {
    try {
      const webConfig = resolveNativeWebConfig(source)
      if (webConfig.enabled) {
        const apiKey = loadCloudKey(source).key
        const found = await searchNativeWeb({ query: webMarker.keyword, config: webConfig, apiKey })
        webRefs = buildNativeWebRefBlock(found.results, { config: webConfig })
        log('info', 'web_native_search', {
          requestId,
          mode: 'auto',
          reason: 'model',
          results: found.results.length,
          keywordChars: webMarker.keyword.length,
          refChars: webRefs.length,
          ms: found.ms,
        })
      }
    } catch (error) {
      log('warn', 'web_native_search_failed', { requestId, mode: 'auto', error: errorText(error) })
    }
  }
  const base = { ...stage1, content: stripWebMarker(stripKbMarker(stage1.content)) }
  if (!marker.matched) {
    if (!webRefs) return { ...base, kbTrigger: { mode: 'model', stage: 1, injected: false } }
    try {
      const stage2Messages = injectNativeWebRefs(messages, webRefs)
      const stage2 = await requestLlm(routes.local, stage2Messages, requestId, log, { ...controlHeaders }, source)
      if (!String(stage2.content ?? '').trim()) throw new Error('empty_stage2')
      log('info', 'web_stage2', { requestId, ms: stage2.durationMs, chars: String(stage2.content).length, refChars: webRefs.length })
      return {
        ...stage2,
        content: stripWebMarker(stage2.content),
        webTrigger: { mode: 'auto', stage: 2, searched: true },
        kbTrigger: { mode: 'model', stage: 1, injected: false },
      }
    } catch (error) {
      log('warn', 'web_stage2_fallback', { requestId, ms: Date.now() - startedAt, error: errorText(error) })
      return { ...base, kbTrigger: { mode: 'model', stage: 1, injected: false } }
    }
  }
  log('info', 'kb_marker_detected', { requestId, keywordChars: marker.keyword.length })
  // Stage2：去掉 x-kb-mode（服务端默认注入）；kbguard 照旧（含 overlap 门槛）。
  // 2026-11-09 修复：服务端用「最后一条 user」做检索 query，若把原话也塞进同一条 user，
  // query 会被"用户：去查资料看看有没有"污染（实测命中「用户界面」）。因此最后一条 user
  // 只保留检索词，原话放前一条 user 供模型理解。
  let stage2Messages = withStage2User(messages, originalUser, marker.keyword)
  stage2Messages = [...stage2Messages, { role: 'user', content: marker.keyword }]
  if (webRefs) stage2Messages = injectNativeWebRefs(stage2Messages, webRefs)
  try {
    const kbRouteUrl = routes.local?.url || routes.local?.baseURL || ''
    const guard = await prepareKbGuard({ messages: stage2Messages, routeUrl: kbRouteUrl, log, requestId })
    if (guard.applied && guard.text) {
      stage2Messages = injectGuardrail(stage2Messages, guard.text)
      log('info', 'kb_guard_injected', { requestId, stage: 2, verdict: guard.verdict?.verdict ?? '', hits: guard.verdict?.hits ?? 0 })
    }
  } catch (error) {
    log('warn', 'kb_guard_failed', { requestId, stage: 2, error: errorText(error) })
  }
  try {
    const stage2 = await requestLlm(routes.local, stage2Messages, requestId, log, { ...controlHeaders }, source)
    if (!String(stage2.content ?? '').trim()) throw new Error('empty_stage2')
    log('info', 'kb_stage2', {
      requestId,
      ms: stage2.durationMs,
      chars: String(stage2.content ?? '').length,
      promptTokens: stage2.usage?.prompt_tokens ?? null,
      completionTokens: stage2.usage?.completion_tokens ?? null,
      kbHits: stage2.kb?.hits ?? null,
    })
    return { ...stage2, content: stripWebMarker(stripKbMarker(stage2.content)), kbTrigger: { mode: 'model', stage: 2, injected: true, keywordChars: marker.keyword.length }, webTrigger: webRefs ? { mode: 'auto', stage: 2, searched: true } : null }
  } catch (error) {
    log('warn', 'kb_stage2_fallback', { requestId, ms: Date.now() - startedAt, error: errorText(error) })
    return { ...base, kbTrigger: { mode: 'model', stage: 2, injected: true, fallback: true } }
  }
}

// t37 F5：预算压缩的批量摘要（8085、x-kb-mode: off、低成本）；失败回落占位 + context_summary_fallback。
function makeBatchSummarizer({ apiBase, log, requestId }) {
  return async (batch = []) => {
    try {
      const lines = batch.map((m) => `${m.role === 'assistant' ? '你' : '用户'}：${String(m.content ?? '').slice(0, 400)}`).join('\n')
      const res = await fetch(`${apiBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-kb-mode': 'off' },
        body: JSON.stringify({
          model: 'deepseek-flash-kb',
          temperature: 0.3,
          max_tokens: 400,
          stream: false,
          messages: [
            { role: 'system', content: '把下面的对话压缩成一段中文要点（≤300 字），只保留事实、称呼与未完成事项；不要评论、不要列表。' },
            { role: 'user', content: lines },
          ],
        }),
        signal: AbortSignal.timeout(15000),
      })
      if (!res || res.ok === false) throw new Error(`HTTP ${res?.status ?? 0}`)
      const data = await res.json()
      const text = String(data?.choices?.[0]?.message?.content ?? '').trim()
      if (!text) throw new Error('empty_summary')
      log('info', 'context_summary', { requestId, batch: batch.length, chars: text.length })
      return text
    } catch (error) {
      log('warn', 'context_summary_fallback', { requestId, batch: batch.length, error: errorText(error) })
      return `（更早 ${batch.length} 条已折叠）`
    }
  }
}

async function callModel({ source, routes, messages, requestId, log, controlHeaders = {}, kbKey = '' }) {
  const apiBase = resolveApiBase(source.sandbox)
  // t36 F1：400k 预算（缓存优先）。（t33 的 KB 分流已移到预算/召回/共享之后，见下方）超预算才触发三级压缩（剥 think → 批量摘要 → 丢最旧），
  // 未超时零改动；system 稳定前缀由 planContextTrim 保留。
  {
    // t41 W2：记忆召回（默认关）。embedding 不可用/失败 → keywordRecall；只在命中时插块，system 前缀不动。
    if (memoryEnabled(source)) {
      try {
        const memCfg = resolveStructMemoryConfig(source)
        const query = lastUserContent(messages).replace(/^用户：/u, '')
        const scope = String(kbKey || '').startsWith('c2c-') ? 'c2c' : 'group'
        const memberKey = String(kbKey || '').replace(/^c2c-/u, '')
        const rows = memberKey ? readMemoryRecords(memCfg.dir, memberKey, scope) : []
        let picked = []
        let via = 'none'
        if (rows.length) {
          const vec = query ? await embedText(query, { baseURL: memCfg.embedURL }) : null
          if (vec) { picked = rankMemories(rows, { queryEmbedding: vec, now: Date.now() }); via = 'embedding' } else { picked = keywordRecall(rows, query); via = 'keyword' }
        }
        if (picked.length) {
          messages = withRecallBlock(messages, picked.map((r, i) => `${i + 1}. ${r.text}`).join('\n'))
          log('info', 'memory_recall', { requestId, count: picked.length, via })
        }
      } catch (error) {
        log('warn', 'memory_recall_failed', { requestId, error: errorText(error) })
      }
    }
    // t38 F2：共享会话注入（默认关；仅 session.mode=shared 且 identity.shared.enabled 时生效）。
    // 注入块插在最后一条 user 之前，不进 system 稳定前缀（缓存前缀不受影响）。
    {
      const c2cfg = resolveC2Config(source)
      if (c2cfg.session.mode === 'shared' && c2cfg.shared.enabled) {
        try {
          const entries = loadSharedEntries(sharedFilePath(STATE_DIR))
          const block = buildSharedBlock(entries, {
            group: kbKey || '',
            enabled: true,
            sharedLimit: c2cfg.shared.sharedInject || SHARED_SHARED_LIMIT,
            groupLimit: c2cfg.shared.groupInject || SHARED_GROUP_LIMIT,
          })
          if (block) {
            messages = insertSharedBlock(messages, block)
            log('info', 'shared_injected', { requestId, sharedEntries: entries.length, blockChars: block.length })
          }
        } catch (error) {
          log('warn', 'shared_inject_failed', { requestId, error: errorText(error) })
        }
      }
    }
    const trimmed = planContextTrim({ messages, source, summarize: makeBatchSummarizer({ apiBase, log, requestId }) })
    if (trimmed.stages.length) {
      messages = trimmed.messages
      log('info', 'context_trimmed', {
        requestId,
        from: trimmed.tokensBefore,
        to: trimmed.tokensAfter,
        dropped: trimmed.dropped,
        summarized: trimmed.summarized,
        stages: trimmed.stages.join('>'),
      })
    }
  }
  // t33：KB 由模型主动触发（默认 model）；预算/召回/共享已在上方统一准备，两条路径都吃到。
  if (resolveKbInjectMode({ source, key: kbKey }) === 'model') {
    return await callModelKbTwoStage({ source, routes, messages, requestId, log, controlHeaders })
  }
  // v0.3.8：云端 8083 路线不再本地联网；需要联网时先走 API 原生搜索并注入结果。
  // 非 8083 路线（8081/8084/视觉直连）完全不碰，保持原行为。
  let prepared = { messages, controlHeaders, enabled: false, searched: false, fallbackLocal: false, notice: '' }
  if (cloudKbRouteOf(routes.local?.url || routes.local?.baseURL || '')) {
    prepared = await prepareNativeWeb({ messages, source, controlHeaders, requestId, log })
    messages = prepared.messages
    controlHeaders = prepared.controlHeaders
    if (prepared.notice) {
      log('warn', 'web_native_notice', { requestId, notice: prepared.notice, fallbackLocal: prepared.fallbackLocal })
    }
  }
  // t22：KB 相关性自判护栏——先按 /kb/search 元数据判「这次检索靠不靠谱」，
  // 再把强约束拼到最后一条 user（不破坏 system 前缀；KB 正文由服务端注入，适配层拿不到片段）。
  // 触发条件：云端 KB 端点（8085/8083）或云端档（label=cloud，selftest 指向 mock 时也能验）。
  {
    const kbRouteUrl = routes.local?.url || routes.local?.baseURL || ''
    const isCloudKb = cloudKbRouteOf(kbRouteUrl) || routes.local?.label === 'cloud' || routes.local?.name === 'cloud'
    if (isCloudKb) {
      try {
        const guard = await prepareKbGuard({ messages, routeUrl: kbRouteUrl, log, requestId })
        if (guard.applied && guard.text) {
          messages = injectGuardrail(messages, guard.text)
          log('info', 'kb_guard_injected', {
            requestId,
            verdict: guard.verdict?.verdict ?? '',
            hits: guard.verdict?.hits ?? 0,
            probeOk: guard.probe?.ok === true,
          })
        }
      } catch (error) {
        log('warn', 'kb_guard_failed', { requestId, error: errorText(error) })
      }
    }
  }
  try {
    const result = await requestLlm(routes.local, messages, requestId, log, controlHeaders, source)
    localFailureStreak = 0
    return { ...result, fallback: false, primary: 'local', nativeWeb: prepared.searched ? { searched: true, results: prepared.results } : null }
  } catch (localError) {
    // t68：内容被 provider 风控拦 → 不做云端回退（同一内容再发大概率同样被拦），保留标记原样上抛给调用方
    if (localError?.contentFiltered) {
      log('warn', 'provider_filtered', { requestId, route: routes.local?.name || 'local', error: errorText(localError) })
      throw localError
    }
    localFailureStreak += 1
    // raw 裸接口不做云端回退：用户明确选了「本地裸接口」，8084/8080 不可用就如实报错，
    // 不偷偷把无人设请求转发到云端（否则 route=raw 的语义就假了）。
    // kb 档例外：它要的是「有资料无人设」，8083 同样由服务端注入 KB，回退后语义不变，故保留回退。
    if (routes.local?.name === 'raw') {
      log('warn', 'raw_no_fallback', {
        requestId,
        endpoint: routes.local.baseURL,
        error: errorText(localError),
      })
      throw localError
    }
    const refused = isConnectionRefused(localError)
    if (!(refused || localFailureStreak >= 2)) throw localError

    log('warn', 'fallback', {
      requestId,
      from: 'local',
      to: 'cloud',
      reason: refused ? 'connection_refused' : `local_failed_${localFailureStreak}_times`,
      error: errorText(localError),
    })

    let cloudKey
    try {
      cloudKey = loadCloudKey(source)
    } catch (keyError) {
      log('error', 'fallback_failed', { requestId, error: errorText(keyError) })
      throw new Error(`本地模型不可用且云端回退密钥不可用：${localError.message}；${keyError.message}`)
    }

    try {
      const result = await requestLlm({ ...routes.cloud, apiKey: cloudKey.key }, messages, requestId, log, controlHeaders, source)
      log('info', 'fallback_done', {
        requestId,
        route: 'cloud',
        durationMs: result.durationMs,
        keySource: cloudKey.source,
      })
      return { ...result, fallback: true, primary: 'local' }
    } catch (cloudError) {
      log('error', 'fallback_failed', { requestId, error: errorText(cloudError) })
      const wrapped = new Error(`本地模型不可用且云端回退失败：${localError.message}；云端：${cloudError.message}`)
      if (cloudError?.contentFiltered || localError?.contentFiltered) wrapped.contentFiltered = true
      throw wrapped
    }
  }
}

// ---------------------------------------------------------------------------
// 自检 / dry-run
// ---------------------------------------------------------------------------

function runCheckConfig(source, personas, validation) {
  const persona = personas.base
  const { problems, warnings } = validation
  let intents = 0
  let intentsText = '(无效)'
  try {
    intents = computeOfficialIntents(source.intents)
    intentsText = String(source.intents.join(', '))
  } catch {
    intents = 0
    intentsText = '(无效)'
  }
  const groupSettings = resolveGroupSettings(source)
  const allowedGroups = groupSettings.allowedGroupIds.length
  const subscribed = new Set(Array.isArray(source.intents) ? source.intents : [])
  const groupBitsNote = subscribed.has('C2C_MESSAGE_CREATE') && subscribed.has('GROUP_AT_MESSAGE_CREATE')
    ? '（群@与私聊共用 1<<25，只算一次）'
    : ''
  const routes = buildRoutes(source)
  const localPresets = buildRoutePresets(source)
  const injection = resolvePersonaInjection(source, {})
  const cloudKey = cloudKeyStatus(source)
  const vision = resolveVisionConfig(source)
  const quotaSettings = normalizeQuotaConfig(source.quota)
  const ttsCfg = resolveTtsConfig(source).config
  const ttsKey = ttsKeyStatus(source)
  // v0.3.3：记忆持久化摘要（--check-config 必显 memory 段）。
  const memoryCfg = resolveMemoryConfig(source)
  const memoryDirs = resolveMemoryDirs(memoryCfg.config)
  const apiBase = resolveApiBase(source.sandbox)
  const wsUrl = resolveWsUrl(source.sandbox)
  const logDir = resolve(CONFIG_DIR, String(source.logDir || 'logs'))
  const appId = typeof source.appId === 'string' ? source.appId.trim() : ''
  const appSecret = typeof source.appSecret === 'string' ? source.appSecret.trim() : ''
  const credentialsText = appId && appSecret
    ? '已配置（内容不显示）'
    : '未配置（appId/appSecret 为空）'
  const allowedOpenIds = Array.isArray(source.allowedOpenIds) ? source.allowedOpenIds.length : 0
  const termsOf = (item) => REQUIRED_PERSONA_TERMS
    .map((term) => `${term}=${item?.ok && item.text.includes(term) ? '有' : '无'}`)
  const cloudPersona = personas.cloud
  const localPersona = personas.local
  const availability = availabilitySnapshot()
  const peakDecision = resolveUpstreamByClock(new Date(), source.peakValleyRouting)
  const maintenanceText = availability.maintenance.active
    ? `维护中（原因=${availability.maintenance.reason || '未填写'}；预计恢复=${availability.maintenance.untilText || '待定'}）`
    : '无'

  const lines = [
    '[check-config] QQ 官方机器人（C2C 私聊 + 群聊@）配置检查',
    '离线模式：不访问 bots.qq.com、不连接 WebSocket、不发送任何消息',
    `配置文件: ${CONFIG_PATH}`,
    `config 合法: ${problems.length === 0 ? '是' : '否'}`,
    ...problems.map((problem) => `  - 错误: ${problem}`),
    ...warnings.map((warning) => `  - 警告: ${warning}`),
    `mode: ${source.mode}`,
    `凭据: ${credentialsText}`,
    `intents 事件: ${intentsText}`,
    `intents 位: ${intents || '(无效)'}${intents ? ` (0x${intents.toString(16)})` : ''}${groupBitsNote}`,
    `订阅事件: READY, RESUMED, ${Array.isArray(source.intents) ? source.intents.join(', ') : '(无效)'}`,
    `群聊: ${groupSettings.enabled
      ? `on（白名单 ${allowedGroups} 个群${allowedGroups === 0 ? '，空=所有群可 @' : '，仅服务列出的群'}；群上下文 ${groupSettings.maxContextTurns} 轮；群限流 成员 ${groupSettings.rateLimitMsPerMember}ms / 群 ${groupSettings.rateLimitMsPerGroup}ms；配额双计 群+用户）`
      : 'off（allowGroups=false；只收私聊）'}`,
    `WebSocket: ${wsUrl}（sandbox=${source.sandbox}；正式环境 ${WS_URL}；出站连接，不需要公网服务器/端口映射/域名备案）`,
    `API: ${apiBase}（sandbox=${source.sandbox}）`,
    `主模型: ${routes.local.url}  model=${routes.local.model}  maxTokens=${routes.local.maxTokens}  timeout=${routes.local.timeoutMs}ms`,
    `本地模型名: config.model.localModelName=${String(source?.model?.localModelName ?? '').trim() || '(未配置→用 MODEL_PRESETS 默认)'}（只覆盖 local/kb/raw 三档 8081/8084 的显示与请求 model；cloud 不受影响）`,
    `回退模型: ${routes.cloud.url}  model=${routes.cloud.model}  密钥=${cloudKey.ok ? `已设置（${cloudKey.source}）` : `未设置（${cloudKey.source}）`}`,
    `裸接口(raw): ${localPresets.raw.baseURL}  model=${localPresets.raw.model}  —— 默认无人设/无 KB/不压缩/不剥思考（raw-proxy.mjs → 8080 纯透传）；人设=${injection.rawUsePersona ? 'on（/persona raw 打开时由适配层注入，端点仍是 8084）' : 'off（/model raw 跳过人设注入；不回退云端）'}`,
    `有资料(kb): ${localPresets.kb.baseURL}  model=${localPresets.kb.model}  —— 无端口新增：KB 仍由 8081 服务端注入；人设=${injection.kbUsePersona ? `on（/persona on：载入 ${localPersona?.name || 'local 人设'}）` : 'off（跳过人设/群约束/软开关/表情；/persona on 可开）'}；8081 不可用时回退 8083`,
    `峰谷路由: ${isObject(source.peakValleyRouting) && source.peakValleyRouting.enabled === true
      ? `on（峰时 ${peakDecision.peakWindow.from}–次日 ${peakDecision.peakWindow.to} → ${normalizeUpstreamName(source.peakValleyRouting.peak?.upstream)}；谷时 ${peakDecision.peakWindow.to}–${peakDecision.peakWindow.from} → ${normalizeUpstreamName(source.peakValleyRouting.valley?.upstream)}；当前 ${peakDecision.phase === 'peak' ? '峰时' : '谷时'} → ${peakDecision.upstream}；仅 8083 云端KB 带 x-kb-upstream）`
      : 'off（不发送 x-kb-upstream，服务端默认 deepseek）'}`,
    `KB 压缩: ${(isObject(source.kb) ? source.kb.cloudNoCompress !== false : true)
      ? '云端 8083 带 x-kb-compress: off（联网资料不压缩、全量注入）；本地 8081 保持 auto（两级压缩）'
      : 'off（不发送 x-kb-compress，两侧都按服务端 auto 压缩）'}`,
    `API 原生联网: ${(() => {
      const native = resolveNativeWebConfig(source)
      if (!native.enabled) return 'off（nativeWeb.enabled=false：回滚 8083 本地联网，x-kb-web 头恢复原语义）'
      return `on（${native.endpoint}；每次 ${native.count} 条，总字数 ≤${native.totalChars}，超时 ${native.timeoutMs}ms；云端 8083 恒定 x-kb-web: off；失败回退本地=${native.fallbackToLocalWeb ? 'on' : 'off'}）`
    })()}`,
    `人设(cloud): ${cloudPersona.name || '(未配置)'}（${cloudPersona.chars} 字）`,
    `人设(local): ${localPersona.name || '(未配置)'}（${localPersona.chars} 字）`,
    `人设上限来源: config.personaLimitChars=${Number(source.personaLimitChars) > 0 ? Number(source.personaLimitChars) : `未设置→默认 ${DEFAULT_PERSONA_LIMIT}`}（按去掉空白后的字符数计，两条 route 共用）`,
    `人设路径: ${persona.file || '(未配置)'}（相对 config.official.json 所在目录；personaByRoute 缺省时两条 route 都回落到这里）`,
    `人设关键词(cloud): ${termsOf(cloudPersona).join('  ')}`,
    `人设关键词(local): ${termsOf(localPersona).join('  ')}`,
    `人设选择: /model 当前 route=config 时用 personaFile；route=local/cloud 时优先 personaByRoute[route]（缺文件/超上限回落 personaFile 并记 warn）；route=raw/kb 默认跳过人设注入（kb=有资料无人设，仍请求 8081），personaInjection.kbUsePersona/rawUsePersona=true 时载入 personaByRoute.local`,
    `人设注入: style=${injection.style}（${injection.style === 'system' ? '首条 system 消息=人设+HARD_RULES+TOOL_RULES（静态前缀，逐轮不变，利于 prompt 缓存），历史原样，user 只带「用户：原话」；表情线索/群约束/[[PASS]] 判定指令/KB 资料只落最后一条 user' : 'user 消息前置，system 为空'}）；kb=${injection.kbUsePersona ? 'on' : 'off'}｜raw=${injection.rawUsePersona ? 'on' : 'off'}｜cloud/local=always；强制开头=无（人格由 persona 文件定义）；回复泄漏统计=on（${IDENTITY_LEAK_TERMS.join('、')}）；切回旧结构=/persona user 或 config.personaInjection.style=\"user\"`,
    `缓存度量: 每次模型调用记 llm_usage（promptTokens/completionTokens/cacheHitTokens/cacheMissTokens/cacheHitRate）；读 prompt_cache_hit_tokens（DeepSeek）/prompt_tokens_details.cached_tokens（OpenAI）/cache_read_input_tokens（Anthropic）；日累计落 ${join(STATE_DIR, 'cache-<date>.json')}，/quota 展示「缓存命中：X tokens（命中率 Y%）」`,
    `表情理解: ${isObject(source.emoji) && source.emoji.enabled === true
      ? `on（scope=${source.emoji.scope}；Unicode 码表 ${EMOJI_COVERAGE.unicode} 键 + QQ 文本表情码 ${EMOJI_COVERAGE.qqCodes} 个；图片/表情包在 vision 开启且命中 cloud 时走视觉直连，否则只提示“有”）`
      : 'off（config.emoji.enabled=false；不注入任何表情/附件提示）'}`,
    `表情作用域: ${isObject(source.emoji) ? source.emoji.scope : '(未配置)'}（cloud=仅 8083/cloud 路线；all=所有；off=关）`,
    `视觉理解: ${vision.enabled
      ? `on（scope=${vision.scope}；模型=${vision.model}；直连 ${visionChatUrl()} 绕过 8083 KB；上限 ${vision.maxImages} 张 / 单张 ${formatBytes(vision.maxBytes)} / 请求体 ${formatBytes(MAX_VISION_REQUEST_BYTES)}；密钥=${cloudKey.ok ? `已设置（${cloudKey.source}）` : `未设置（${cloudKey.source}）`}）`
      : 'off（config.vision.enabled=false；图片继续走文本提示“看不到画面内容”）'}`,
    `视觉预算: 有图 max_tokens=${vision.maxTokens} / 无图 max_tokens=${vision.baseTokens}（只由 attachments 是否含 image/* 决定，不看文本；下载失败/超限/超张数时回落 ${vision.baseTokens}）`,
    `人声合成: ${ttsCfg.enabled
      ? `on（provider=${ttsCfg.provider}；端点=${ttsRequestUrl(ttsCfg)}；模型=${ttsCfg.model}；音色=${ttsCfg.voice}（共 ${TTS_VOICE_IDS.length} 个内置）；格式=${ttsCfg.format}；单条上限 ${ttsCfg.maxChars} 字；每人 ${ttsCfg.perUserDaily > 0 ? `${ttsCfg.perUserDaily} 条/日` : '不限条数（0=不限）'}；onlyVoice=${ttsCfg.onlyVoice === true ? 'on（语音模式只发语音，三引擎全失败才回文字）' : 'off（文字+语音）'}；密钥=${ttsKey.ok ? `已设置（${ttsKey.source}）` : `未设置（${ttsKey.source}）`}；QQ 语音 file_type=${QQ_FILE_TYPE_VOICE} 直传 ${ttsCfg.format}，无需转码；官方标注限时免费）`
      : 'off（config.tts.enabled=false；/voice 仍可查状态与音色表，但不会合成）'}`,
    `拟人化分句: ${(() => {
      const cfg = resolveReplySplit(source).config
      if (!cfg.enabled) return 'off（config.replySplit.enabled=false：不分句、不去句尾句号）'
      if (cfg.mode === 'punct') {
        return `replySplit: punct（旧逻辑；scope=cloud；标点 。！？!?…\\n 切句，过短句合并，单条 ≤${cfg.maxLen} 字、最多 ${cfg.maxParts} 条；每段去句尾「。」；local/kb/raw 不启用）`
      }
      return `replySplit: marker（<...> 触发）；scope=cloud；模型用 ${cfg.markerOpen} ${cfg.markerClose} 括句，适配层只按标记拆；标记外散字覆盖率<60% 或没标记 → 整段 1 条（去标记+去句尾「。」，绝不按标点切）；最多 ${cfg.maxParts} 段；段间 ${cfg.delayMinMs}~${cfg.delayMaxMs}ms 随机；local/kb/raw 不启用`
    })()}`,
    `infinity: ${resolveInfinityConfig(source).config.enabled
      ? `on（仅 cloud 生效；轮数不限、令牌预算 ${resolveContextBudget(source)} 仍生效；群记忆每群 ${resolveInfinityConfig(source).config.memoryPerGroup} 条；自由发言 p=${resolveInfinityConfig(source).config.p}、每群 ${resolveInfinityConfig(source).config.perGroupPerMinute}/分钟、成员冷却 ${Math.round(resolveInfinityConfig(source).config.memberCooldownMs / 1000)}s；平台全量群消息开关=${resolveInfinityConfig(source).config.platform.groupFullMessage ? 'on' : 'off（不下发非 @ 消息）'}）`
      : `off（config.infinity.enabled=false；可用 /infinity on 打开，仅 owner、仅 cloud；关闭时忽略非@全量消息=${resolveInfinityConfig(source).config.ignoreFullMessagesWhenOff === false ? 'off（仍写群记忆）' : 'on（不记忆不回复）'}）`}`,
    `向量触发: mode=${resolveInfinityConfig(source).config.mode}｜threshold=${resolveInfinityConfig(source).config.vector.threshold}｜anchors=${resolveInfinityConfig(source).config.vector.anchors.length}｜timeoutMs=${resolveInfinityConfig(source).config.vector.timeoutMs}｜cacheSize=${resolveInfinityConfig(source).config.vector.cacheSize}｜服务=${resolveInfinityConfig(source).config.vector.baseURL}/v1/embeddings（model=${resolveInfinityConfig(source).config.vector.model}）；锚点覆盖文件 ${INFINITY_ANCHORS_PATH}；/infinity cooldown|threshold|mode|anchors 前端可调，下一条消息生效`,
    `接话判定: floor=${resolveInfinityConfig(source).config.vector.floor}（相似度 < floor 不生成；keyword 命中照旧放行）｜modelDecide=${resolveInfinityConfig(source).config.modelDecide.enabled ? 'on' : 'off（过 floor 即回复）'}｜sentinel=${resolveInfinityConfig(source).config.modelDecide.sentinel}｜passBias=${resolveInfinityConfig(source).config.modelDecide.passBias}｜forceOnAt=${resolveInfinityConfig(source).config.modelDecide.forceOnAt ? 'on' : 'off'}｜forceOnPrivate=${resolveInfinityConfig(source).config.modelDecide.forceOnPrivate ? 'on' : 'off'}；判定指令只在本次请求的提示词末尾追加，不写人设文件`,
    `沉默负债: ${resolveInfinityConfig(source).config.silenceDebt.enabled ? `on（debt += score，keyword 无向量分按 ${resolveInfinityConfig(source).config.silenceDebt.keywordScore}；到 ${resolveInfinityConfig(source).config.silenceDebt.punishThreshold} 强制回复一次；真回复后 ×${resolveInfinityConfig(source).config.silenceDebt.replyDecay} 且 passStreak=0；距 lastTs 每满 ${Math.round(resolveInfinityConfig(source).config.silenceDebt.timeDecayIntervalMs / 60000)} 分钟 ×${resolveInfinityConfig(source).config.silenceDebt.timeDecayFactor}（读时惰性算）；上限 ${resolveInfinityConfig(source).config.silenceDebt.maxDebt}）` : 'off（silenceDebt.enabled=false；只判定不记账，不强制回复）'}｜状态文件 ${join(STATE_DIR, 'silence-debt.json')}（原子写 + 进程内串行队列）`,
    `活跃态: ${(() => {
      const cfg = resolveInfinityConfig(source).config
      const activeCfg = isObject(cfg.active) ? cfg.active : INFINITY_DEFAULTS.active
      if (activeCfg.enabled === false) {
        return `off（/infinity active <10-3600秒> <0.2-0.9> 开启；基础阈值 ${cfg.vector.threshold} 不降低）`
      }
      return `on｜窗口=${Math.round(activeCfg.windowMs / 1000)}s｜活跃阈值=${activeCfg.threshold}｜基础阈值=${cfg.vector.threshold}｜refreshOnHit=${activeCfg.refreshOnHit ? 'on' : 'off'}（仅「向量命中且实际回复」后进入；限速/冷却照旧；/infinity active off 关闭）`
    })()}`,
    `语音存储: ${join(STATE_DIR, 'tts-settings.json')}（每人开关）+ ${join(STATE_DIR, 'tts-quota-<YYYY-MM-DD>.json')}（每人每日条数，独立于 token 配额）`,
    `记忆持久化: ${memoryCfg.config.persist ? 'on' : 'off（memory.persist=false，纯内存，重启失忆）'}（对话历史 ${memoryDirs.historyDir}：每用户/每群会话 ≤${memoryCfg.config.maxTurns} 轮，${memoryCfg.config.idleExpireMs > 0 ? `${Math.round(memoryCfg.config.idleExpireMs / 60000)} 分钟无活动视为过期` : '不按时间过期'}；群记忆 ${memoryDirs.groupDir}：每群 ≤${resolveInfinityConfig(source).config.memoryPerGroup} 条；防抖 ${memoryCfg.config.flushDebounceMs}ms，SIGINT/退出强制 flush；/forget 可清）`,
    ...(memoryCfg.warnings.length > 0 ? [`记忆配置告警: ${memoryCfg.warnings.join('；')}`] : []),
    `配额: ${quotaSettings.enabled
      ? `on（每用户 ${formatUsage(quotaSettings.perUserDaily)}/日；每群 ${formatUsage(quotaSettings.perGroupDaily)}/日；警告阈值 ${Math.round(quotaSettings.warnAtRatio * 100)}%；owner 豁免=${quotaSettings.ownerExempt ? 'on' : 'off'}；额外豁免 ${quotaSettings.exemptOpenIds.length} 个 openid；超出后不调模型）`
      : 'off（config.quota.enabled=false；不检查也不计数）'}`,
    `配额存储: ${join(STATE_DIR, 'quota-<YYYY-MM-DD>.json')}（按 Asia/Shanghai 日期切分，次日 00:00 自动归零，无定时器）`,
    `限流: 私聊每 openid ${source.rateLimitMsPerUser}ms；群聊 成员 ${groupSettings.rateLimitMsPerMember}ms / 群 ${groupSettings.rateLimitMsPerGroup}ms；上下文: 私聊 ${source.maxContextTurns} 轮 / 群 ${groupSettings.maxContextTurns} 轮 / 5 分钟过期；输入上限 ${MAX_INPUT_CHARS} 字；回复上限 ${MAX_REPLY_CHARS} 字`,
    `上下文预算: contextTokenBudget=${resolveContextBudget(source)} token（双约束：轮数上限 ${MAX_CONTEXT_TURNS}；估算=非 ASCII 字符/1.5 + ASCII 字符/4 + 每消息 4；图片仅按 ${CONTEXT_IMAGE_PLACEHOLDER} 占位；超出从最旧轮丢，至少保留最近 1 轮）`,
    `白名单: 私聊 ${allowedOpenIds} 条${allowedOpenIds === 0 ? '（不限制）' : ''}；群 ${allowedGroups} 条${allowedGroups === 0 ? '（不限制=所有群可 @）' : '（仅列出的 group_openid）'}`,
    `通道状态: ${availability.state}（窗口 ${availability.window}，来源 ${availability.windowSource}；下次开放 ${availability.nextOpenText || '-'}；下次关闭 ${availability.nextCloseText || '-'}）`,
    `维护: ${maintenanceText}`,
    `可用性门: ${AVAILABILITY_DISABLED ? 'off（回滚开关已开：聊天不再因下班/检修被拦）' : 'on（下班/检修时普通用户聊天被拦，public 指令仍可用）'}`,
    `状态文件: ${STATE_FILES.channel}（gatekeeper 每 tick 写）｜${STATE_FILES.maintenance}（maintenance.ps1 on|off）`,
    `日志: ${logDir}`,
  ]

  if (problems.length > 0) {
    lines.push('结论: 配置有误，请先修正上面的错误。')
  } else if (!appId && !appSecret) {
    lines.push('结论: 离线自检通过；未配置凭据，无法上线（按 README 第 4 步填写 AppID/AppSecret）。')
  } else {
    lines.push('结论: 离线自检通过；凭据已配置，可执行 start-official.ps1 上线。')
  }

  console.log(lines.join('\n'))
  return problems.length === 0 ? 0 : 1
}

async function runDryRunCommand(source, persona, parsed, options = {}) {
  const runtime = loadRuntimeState().state
  const ownerState = loadOwnerState().state
  const routes = buildRoutes(source)
  const presets = buildRoutePresets(source)
  const injection = resolvePersonaInjection(source, runtime)
  const active = applyPersonaInjection(resolveActiveRoutes(runtime, presets, routes.cloud), injection)
  const dryPersonas = loadPersonaRoutes(source)
  const openid = 'dry-run-openid-0001'
  const asOwner = options.asOwner === true
  const allowedOpenIds = new Set(
    (Array.isArray(source.allowedOpenIds) ? source.allowedOpenIds : [])
      .map((item) => String(item).trim())
      .filter(Boolean),
  )
  const claimToken = String(source.claimToken ?? process.env.QQBOT_CLAIM_TOKEN ?? '').trim()
  const logDir = resolve(CONFIG_DIR, String(source.logDir || 'logs'))
  const redact = buildRedactor(source)
  const persistState = options.persistState === true
  // dry-run 的配额查询只读真实 state；默认不允许清零（要加 --persist-state 才写）。
  const quotaStore = createQuotaStore({ stateDir: STATE_DIR, now: () => Date.now() })
  const stats = { totalMessages: 0, totalCommands: 0, totalReplies: 0, lastReply: null }
  let owner = asOwner
    ? { openid, claimedAt: 'dry-run', via: 'dry-run' }
    : ownerState
  const deps = {
    now: () => Date.now(),
    uptimeSec: () => Math.round(process.uptime()),
    availability: () => availabilitySnapshot(),
    status: () => statusSnapshot({
      source,
      persona: personaForRoute(dryPersonas, active.presetKey, injection),
      runtime,
      stats,
      owner,
      openid,
      allowedOpenIds,
      claimEnabled: Boolean(claimToken),
      uptimeSec: Math.round(process.uptime()),
      active,
      availability: availabilitySnapshot(),
    }),
    // v1.10.0：/persona 读当前策略（dry-run 用同一份 config+runtime 合并结果）。
    personaInjection: () => resolvePersonaInjection(source, runtime),
    resetContext: () => 0,
    // v0.2.8 修正：dry-run 是 CLI 自检路径，拿不到线上闭包里的 tts/infinity 状态机，
    // 这里给只读占位文案（不写状态、不调模型），避免回落到"未接入"报错。
    ttsStatusText: () => '语音：CLI 自检模式（线上 /voice 看真实状态；判定逻辑见 test-tts）',
    ttsVoiceListText: () => '音色（dry-run 占位）：mimo_default / 冰糖 / 茉莉 / 苏打 / 白桦 / Mia / Chloe / Milo / Dean',
    ttsSetEnabled: () => true,
    ttsSetText: () => true,
    // v0.3.6：dry-run 的 /forget 回执（只读占位，不删任何东西；commands 会标「dry-run 未删」）。
    forgetSelf: () => ({ messages: 0, fileRemoved: false, dryRun: true }),
    forgetGroup: () => ({ ok: true, cleared: 0, fileRemoved: false, dryRun: true }),
    forgetAll: () => ({ contexts: 0, historyFiles: 0, groupFiles: 0, groups: 0, dryRun: true }),
    infinityStatus: () => 'infinity：CLI 自检模式（线上 /infinity status 看真实状态；判定逻辑见 test-infinity / test-infinity-vector）',
    // v0.3.6：返回 {ok:true} 而不是裸 true，dry-run 的 /infinity on|off 才能拿到成功回执。
    infinitySetEnabled: () => ({ ok: true, saved: false }),
    // v0.3.4：dry-run 下前端调参也走同一套纯校验（不写盘，回执里能看到边界报错）。
    infinitySetCooldown: (perGroupPerMinute, memberCooldownSec) => {
      const checked = validateInfinityCooldown(perGroupPerMinute, memberCooldownSec)
      return checked.ok
        ? { ok: true, perGroupPerMinute: checked.perGroupPerMinute, memberCooldownSec: checked.memberCooldownSec, saved: false }
        : { ok: false, reason: checked.error }
    },
    infinitySetThreshold: (value) => {
      const checked = validateInfinityThreshold(value)
      return checked.ok ? { ok: true, threshold: checked.threshold, saved: false } : { ok: false, reason: checked.error }
    },
    infinitySetMode: (value) => {
      const checked = validateInfinityMode(value)
      return checked.ok ? { ok: true, mode: checked.mode, saved: false } : { ok: false, reason: checked.error }
    },
    // v0.3.5：活跃态（dry-run 只做与线上同一套校验，不写盘）。
    infinityBaseThreshold: () => resolveInfinityConfig(source).config.vector.threshold,
    infinitySetActive: (windowSec, threshold) => {
      const checkedWindow = validateInfinityActiveWindow(windowSec)
      if (!checkedWindow.ok) return { ok: false, reason: checkedWindow.error }
      const checkedThreshold = validateInfinityActiveThreshold(threshold, resolveInfinityConfig(source).config.vector.threshold)
      if (!checkedThreshold.ok) return { ok: false, reason: checkedThreshold.error }
      return {
        ok: true,
        saved: false,
        enabled: true,
        windowSec: checkedWindow.windowSec,
        windowMs: checkedWindow.windowMs,
        threshold: checkedThreshold.threshold,
        baseThreshold: checkedThreshold.baseThreshold,
      }
    },
    infinitySetActiveOff: () => ({ ok: true, saved: false, enabled: false }),
    infinityAnchorsList: () => `锚点（dry-run 占位，线上看 /infinity anchors list）：${resolveInfinityConfig(source).config.vector.anchors.join('、')}`,
    infinityAnchorsAdd: (text) => {
      const result = addInfinityAnchor(resolveInfinityConfig(source).config.vector.anchors, text)
      return result.ok ? { ok: true, saved: false, index: result.index, count: result.anchors.length } : result
    },
    infinityAnchorsDel: (index) => {
      const result = delInfinityAnchor(resolveInfinityConfig(source).config.vector.anchors, index)
      return result.ok
        ? { ok: true, saved: false, index: result.index, removed: result.removed, count: result.anchors.length }
        : result
    },
    persistRuntime: () => {
      if (!persistState) return true
      runtime.admin = isObject(runtime.admin)
        ? runtime.admin
        : { ownerOpenId: '', lastAdminOpenId: '' }
      runtime.admin.ownerOpenId = owner.openid || ''
      runtime.updatedAt = new Date().toISOString()
      return saveRuntimeState(runtime)
    },
    claimOwner: (id, via) => {
      owner = { openid: id, claimedAt: new Date().toISOString(), via }
      if (persistState && !saveOwnerState(owner)) return false
      return true
    },
    verifyClaim: (token) => Boolean(claimToken) && safeEqual(token, claimToken),
    claimEnabled: Boolean(claimToken),
    reload: async () => {
      try {
        const nextSource = mergeConfig(DEFAULTS, readJson(CONFIG_PATH))
        const nextPersonas = loadPersonaRoutes(nextSource)
        const nextPersona = nextPersonas.base
        const validation = validateConfig(nextSource, nextPersona)
        const routeValidation = validatePersonaRoutes(nextPersonas)
        const problems = [...validation.problems, ...routeValidation.problems]
        if (problems.length > 0) {
          return { ok: false, reason: problems.join('；') }
        }
        const nextPresets = buildRoutePresets(nextSource)
        return {
          ok: true,
          dryRun: true,
          persona: nextPersona.name,
          personaChars: nextPersona.chars,
          personaRoutes: {
            cloud: { file: nextPersonas.cloud?.name || '', chars: nextPersonas.cloud?.chars || 0 },
            local: { file: nextPersonas.local?.name || '', chars: nextPersonas.local?.chars || 0 },
          },
          model: nextPresets.config.model,
          endpoint: nextPresets.config.baseURL,
        }
      } catch (error) {
        return { ok: false, reason: errorText(error) }
      }
    },
    bench: async () => ({ ok: false, error: 'dry-run 不发起模型请求（避免联网）' }),
    quotaInfo: ({ scope = 'user', key = openid } = {}) => buildQuotaInfo({
      store: quotaStore,
      source,
      ownerOpenId: owner.openid,
      scope,
      key,
    }),
    quotaReset: ({ scope = 'user', key = '' } = {}) => {
      if (!persistState) {
        return { ok: false, reason: 'dry-run 只读（加 --persist-state 才允许清零）', before: 0, beforeText: '0', scope, key }
      }
      const result = quotaStore.reset({ scope, key })
      const kbReset = resetKbRefCounter({ stateDir: STATE_DIR, scope, key })
      return {
        ok: true,
        before: result.before,
        beforeText: formatUsage(result.before),
        scope,
        key,
        file: quotaStore.file(),
        removed: result.removed,
        kbRefBefore: kbReset.before,
      }
    },
    quotaConfig: () => quotaSettingsOf(source),
    recentLogs: (count) => readRecentLogs(logDir, count),
    timeInfo: () => buildTimeInfo(),
    routeInfo: (key) => routeInfoOf(key === 'config' ? presets.config : (presets[key] || presets.config)),
    logEvent: () => {},
    redact,
    info: {
      version: VERSION,
      commandsVersion: COMMANDS_VERSION,
      nodeVersion: process.version,
      pid: process.pid,
      startedAt: formatShanghaiIso(PROCESS_STARTED_AT),
    },
  }
  const auth = {
    isOwner: asOwner,
    isAllowed: allowedOpenIds.has(openid),
    claimEnabled: Boolean(claimToken),
    canBootstrapOwner: false,
    verifyClaim: (token) => Boolean(claimToken) && safeEqual(token, claimToken),
  }
  const result = await handleCommand({
    text: parsed.raw,
    parsed,
    openid,
    runtime,
    auth,
    deps,
  })
  const output = {
    dryRun: true,
    sent: false,
    mode: 'command',
    note: '本地处理调试指令；未获取 token、未连接 QQ、未发消息；/bench 不在 dry-run 发请求',
    command: result.command || parsed.name || '(unknown)',
    alias: result.alias || '',
    permission: result.permission || '',
    openid,
    asOwner,
    runtime: {
      model: runtime.model,
      ctx: runtime.ctx,
      ctxBudget: resolveContextBudget(source),
      kb: runtime.kb,
      web: runtime.web,
      think: runtime.think,
      debug: runtime.debug,
    },
    reply: result.reply,
    replyChars: [...String(result.reply ?? '')].length,
    executed: result.executed === true,
    availability: availabilityReport(availabilitySnapshot(), {
      isOwner: asOwner,
      isAllowed: allowedOpenIds.has(openid),
    }),
  }
  console.log(JSON.stringify(output, null, 2))
  return 0
}

function runDryRun(source, persona, options = {}) {
  const routes = buildRoutes(source)
  const intents = computeOfficialIntents(source.intents)
  const apiBase = resolveApiBase(source.sandbox)
  const openid = 'dry-run-openid-0001'
  const msgId = 'DRY_RUN_MSG_ID'
  const msgSeq = 1
  const body = buildC2CBody('（dry-run）本鱼在线，这条回复不会发送。', msgId, msgSeq)
  const request = {
    method: 'POST',
    url: `${apiBase}/v2/users/${encodeURIComponent(openid)}/messages`,
    headers: {
      'content-type': 'application/json',
      authorization: 'QQBot <access_token>（占位，不打印真实 token）',
    },
    body,
  }

  const sampleText = String(options.text ?? '').trim() || '（dry-run）这是当前用户消息，不会发送。'
  const parsedCommand = parseCommand(sampleText)
  if (parsedCommand) {
    return runDryRunCommand(source, persona, parsedCommand, options)
  }

  const asOwner = options.asOwner === true
  const allowedOpenIds = new Set(
    (Array.isArray(source.allowedOpenIds) ? source.allowedOpenIds : [])
      .map((item) => String(item).trim())
      .filter(Boolean),
  )
  const isAllowed = allowedOpenIds.has(openid)
  const availability = availabilitySnapshot()
  const report = availabilityReport(availability, { isOwner: asOwner, isAllowed })

  // 可用性门：closed / maintenance 下，普通用户的聊天消息被拦，只回状态文案。
  if (!AVAILABILITY_DISABLED && shouldBlockChat(availability, { isOwner: asOwner, isAllowed })) {
    const reply = unavailableReply(availability)
    console.log(JSON.stringify({
      dryRun: true,
      sent: false,
      mode: 'availability',
      note: '通道不可用：聊天消息被可用性门拦下（未调模型、未获取 token、未发消息）',
      state: availability.state,
      openid,
      asOwner,
      reply,
      replyChars: [...String(reply)].length,
      availability: report,
    }, null, 2))
    return 0
  }

  // v0.3.1：dry-run 跟随「当前生效档位」——runtime.model=kb/raw 时打印 bare messages（历史+原文），
  // local/cloud 才拼人设。旧行为固定用 local 路由 + base 人设，会让 reload 后复验 kb 的人看到人设而误判。
  const runtime = loadRuntimeState().state
  const presets = buildRoutePresets(source)
  const injection = resolvePersonaInjection(source, runtime)
  const active = applyPersonaInjection(resolveActiveRoutes(runtime, presets, routes.cloud), injection)
  const dryPersonas = loadPersonaRoutes(source)
  const routePersona = personaForRoute(dryPersonas, active.presetKey, injection)
  const routeBare = active.primary.bare === true

  const history = [
    { role: 'user', content: '（dry-run）历史提问：为什么有些改革推不动？' },
    { role: 'assistant', content: '（dry-run）历史回答：个人暴论，先看制度成本。' },
  ]
  const emojiPlan = buildUserContent({
    persona: routePersona,
    history,
    text: sampleText,
    attachments: [],
    source,
    route: active.primary,
    switches: { kb: true, web: true },
    personaStyle: injection.style,
  })
  const messages = emojiPlan.messages
  const finalUser = messages[messages.length - 1] || {}
  const finalContent = String(finalUser.content ?? '')
  const personaBody = stripPersonaMarker(routePersona.text)
  const systemMessages = messages.filter((message) => message.role === 'system')
  // v0.3.9：style=system 时人设与硬性要求都搬到了首条 system，dry-run 的结构标记必须两种模式都判得准。
  const systemText = systemMessages.map((message) => String(message.content ?? '')).join('\n')
  const allText = `${systemText}\n${finalContent}`
  const structure = {
    totalMessages: messages.length,
    systemMessages: systemMessages.length,
    historyMessages: messages.length - 1,
    lastRole: finalUser.role,
    // v1.10.0：system 模式看首条 system 是否人设；user 模式看 user 前言。
    personaInSystem: systemMessages.length > 0
      && systemText.includes(personaBody),
    personaInUserPreamble: finalContent.startsWith('【身份设定（必须遵守）】')
      && finalContent.includes(personaBody),
    // v0.3.9：硬性要求默认已在首条 system 里，两种模式合起来判。
    hardRulesPresent: allText.includes('【硬性要求】')
      && allText.includes('必须以「本鱼」或「我去」开头'),
    originalTextLast: finalContent.endsWith(`用户：${sampleText}`),
    userPreamblePreview: truncate(finalContent, 600),
  }
  // v1.5：dry-run 也展示 token 预算与估算（与线上同一套 estimateTokens 口径）。
  const contextBudget = resolveContextBudget(source)
  const contextTokensEstimated = estimateTokens(messages)

  console.log(JSON.stringify({
    dryRun: true,
    sent: false,
    note: '未获取 token、未连接 QQ、未发出任何请求；authorization 仅为占位符',
    // v0.3.1：当前生效档位（来自 state\runtime.json 的 model）。bare=true 表示该档无人设。
    route: {
      key: active.presetKey,
      label: active.presetKey === 'config' ? 'model' : active.presetKey,
      bare: routeBare,
      endpoint: active.primary.baseURL,
      model: active.primary.model,
      personaRoute: routePersona.route || active.presetKey,
      note: routeBare
        ? '无人设档（kb/raw）：messages = 历史 + 用户原文，不拼人设/硬性要求/软开关/表情'
        : (injection.style === 'system'
          ? '有人设档且 style=system：messages[0]={role:system} 放人设，user 只带「用户：原话」'
          : '有人设档（config/local/cloud）：人设拼进最后一条 user 的前言'),
    },
    persona: {
      file: routePersona.name,
      chars: routePersona.chars,
      limit: routePersona.limit || resolvePersonaLimit(source),
      injection: { ...injection },
      placement: routeBare
        ? '（无人设档不注入）'
        : (injection.style === 'system' ? 'system 消息（首条）' : 'user 消息前置（system 为空）'),
      markerStripped: Boolean(routePersona.text) && personaBody !== routePersona.text.trim(),
    },
    intents: {
      events: source.intents,
      bits: intents,
      hex: `0x${intents.toString(16)}`,
    },
    api: { baseURL: apiBase, sandbox: source.sandbox },
    context: {
      turnsLimit: Number(source.maxContextTurns) || DEFAULT_CONTEXT_TURNS,
      tokenBudget: contextBudget,
      turnsKept: Math.max(1, Math.ceil((messages.length - 1) / 2)),
      historyMessages: messages.length - 1,
      tokensEstimated: contextTokensEstimated,
      formula: '非 ASCII 字符/1.5 上取整 + ASCII 字符/4 上取整 + 每消息 4；图片按 800 占位',
    },
    llm: {
      url: active.primary.url,
      model: active.primary.model,
      maxTokens: active.primary.maxTokens,
      timeoutMs: active.primary.timeoutMs,
      historyTurns: source.maxContextTurns,
      contextBudget,
      contextTokensEstimated,
      messages,
    },
    structure,
    emoji: {
      configured: isObject(source.emoji) ? source.emoji : null,
      route: { name: active.primary.name, baseURL: active.primary.baseURL },
      applies: emojiPlan.decision.applies,
      reason: emojiPlan.decision.reason,
      hint: emojiPlan.hint,
      hintChars: [...emojiPlan.hint].length,
      injected: emojiPlan.injected,
      deduped: false,
    },
    identityLeakTerms: IDENTITY_LEAK_TERMS,
    identityLeakCount,
    request,
    warmup: {
      due: availability.warmupDue,
      source: availability.warmupSource,
      prefix: warmupLine(availability),
    },
    availability: report,
  }, null, 2))
  return 0
}

// ---------------------------------------------------------------------------
// --emoji-test：离线查看检测结果 + 注入范围（可选 --probe 打本地 mock）
// ---------------------------------------------------------------------------

const EMOJI_TEST_ROUTES = {
  cloud: {
    name: 'cloud',
    label: 'cloud',
    baseURL: MODEL_PRESETS.cloud.baseURL,
    model: MODEL_PRESETS.cloud.model,
    maxTokens: 32,
    temperature: 0,
  },
  local: {
    name: 'local',
    label: 'local',
    baseURL: MODEL_PRESETS.local.baseURL,
    model: MODEL_PRESETS.local.model,
    maxTokens: 32,
    temperature: 0,
  },
}

function emojiTestArgText(argv, startIndex) {
  const parts = []
  for (let i = startIndex; i < argv.length; i += 1) {
    if (String(argv[i]).startsWith('--')) break
    parts.push(String(argv[i]))
  }
  return parts.join(' ').trim()
}

async function runEmojiTest(argv, source, persona) {
  const index = argv.indexOf('--emoji-test')
  const text = emojiTestArgText(argv, index + 1)
  const attachIndex = argv.indexOf('--attach')
  const rawAttach = attachIndex >= 0 ? String(argv[attachIndex + 1] ?? '') : ''
  const attachments = rawAttach
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((contentType) => ({ content_type: contentType }))
  const routeIndex = argv.indexOf('--route')
  const routeKeyRaw = routeIndex >= 0 ? String(argv[routeIndex + 1] ?? '').trim().toLowerCase() : 'cloud'
  const routeKey = ['cloud', 'local'].includes(routeKeyRaw) ? routeKeyRaw : 'cloud'
  const probeIndex = argv.indexOf('--probe')
  const probeUrl = probeIndex >= 0 ? String(argv[probeIndex + 1] ?? '').trim() : ''

  if (!text && attachments.length === 0) {
    console.error('用法: node bridge.mjs --emoji-test "文本" [--attach image/png,file] [--route cloud|local] [--probe <url>]')
    return 2
  }

  const detection = detectEmoji(text)
  const attachmentInfo = detectAttachments(attachments)
  const hint = buildEmojiHint({ text, attachments, maxLen: MAX_EMOJI_HINT_CHARS })
  const personaText = persona?.ok ? persona.text : '（人设文件不可用，仅验证注入位置）'
  // 和 handleC2C 一致：纯附件消息用占位文本，避免最后一行是空的「用户：」。
  const previewText = text || (attachmentInfo.total > 0 ? '（只发了附件，没有文字）' : '')
  const routePreviews = {}
  for (const key of ['cloud', 'local']) {
    const plan = buildUserContent({
      persona: { text: personaText },
      history: [],
      text: previewText,
      attachments,
      source,
      route: EMOJI_TEST_ROUTES[key],
      switches: { kb: true, web: true },
    })
    const lastUser = plan.messages[plan.messages.length - 1] || {}
    const lastUserContent = String(lastUser.content ?? '')
    routePreviews[key] = {
      endpoint: EMOJI_TEST_ROUTES[key].baseURL,
      applies: plan.decision.applies,
      reason: plan.decision.reason,
      injected: plan.injected,
      hintChars: [...plan.hint].length,
      lastUserHasHint: lastUserContent.includes('【表情线索】') || lastUserContent.includes('【附件线索】'),
      originalTextLast: lastUserContent.endsWith(`用户：${previewText}`),
      lastUserTail: lastUserContent.length > 360 ? `…${lastUserContent.slice(-360)}` : lastUserContent,
    }
  }

  const result = {
    cli: 'emoji-test',
    offline: true,
    config: CONFIG_PATH,
    emojiConfig: isObject(source.emoji) ? source.emoji : null,
    text,
    attachments: attachmentInfo,
    detection: {
      total: detection.total,
      unicodeCount: detection.unicodeCount,
      codeCount: detection.codeCount,
      hits: detection.hits,
      moods: detection.moods,
    },
    hint,
    hintChars: [...hint].length,
    hintMaxLen: MAX_EMOJI_HINT_CHARS,
    coverage: EMOJI_COVERAGE,
    routes: routePreviews,
  }

  if (probeUrl) {
    const route = EMOJI_TEST_ROUTES[routeKey]
    const plan = buildUserContent({
      persona: { text: personaText },
      history: [],
      text: previewText,
      attachments,
      source,
      route,
      switches: { kb: true, web: true },
    })
    const body = buildChatRequestBody(route, plan.messages)
    try {
      const response = await fetch(probeUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      })
      const raw = await response.text()
      result.probe = {
        url: probeUrl,
        route: routeKey,
        applies: plan.decision.applies,
        status: response.status,
        request: {
          model: body.model,
          max_tokens: body.max_tokens,
          messages: body.messages,
        },
        response: truncate(raw, 300),
      }
    } catch (error) {
      result.probe = { url: probeUrl, route: routeKey, error: errorText(error) }
    }
  }

  console.log(JSON.stringify(result, null, 2))
  return 0
}

// ---------------------------------------------------------------------------
// --vision-test：用本地 key 真跑一次视觉接口（或指向 mock 做预算对照）
// ---------------------------------------------------------------------------

function parseVisionTestArgs(argv) {
  const index = argv.indexOf('--vision-test')
  const rest = argv.slice(index + 1)
  const options = { target: '', text: '', probeBase: '', model: '' }
  const positionals = []
  for (let i = 0; i < rest.length; i += 1) {
    const token = String(rest[i])
    if (token === '--text') {
      options.text = String(rest[i + 1] ?? '').trim()
      i += 1
      continue
    }
    if (token === '--probe-base') {
      options.probeBase = String(rest[i + 1] ?? '').trim()
      i += 1
      continue
    }
    if (token === '--model') {
      options.model = String(rest[i + 1] ?? '').trim()
      i += 1
      continue
    }
    if (token.startsWith('--')) continue
    positionals.push(token)
  }
  options.target = positionals.shift() || ''
  if (!options.text) options.text = positionals.join(' ').trim()
  return options
}

function previewText(text, max = 200) {
  const chars = [...String(text ?? '')]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

async function postJson(url, body, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const raw = await response.text()
    let data = {}
    try {
      data = raw ? JSON.parse(raw) : {}
    } catch {
      throw new Error(`返回非 JSON（HTTP ${response.status}）`)
    }
    if (!response.ok) {
      const detail = data?.error?.message || data?.message || truncate(raw, 300)
      throw new Error(`HTTP ${response.status}: ${detail}`)
    }
    return data
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`请求超时（${timeoutMs}ms）`)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function runVisionTest(argv, source, persona) {
  const options = parseVisionTestArgs(argv)
  const vision = resolveVisionConfig(source)
  const endpoint = visionChatUrl(options.probeBase)

  // 无图对照：只在 --probe-base 指向 mock 时跑，验证现有文本路径 max_tokens=1000 且无 image_url。
  if (!options.target) {
    if (!options.text || !options.probeBase) {
      console.error('用法: node bridge.mjs --vision-test <图片路径或URL> [--text "配文"] [--probe-base <mock地址>]')
      console.error('      node bridge.mjs --vision-test --text "纯文字" --probe-base <mock地址>   # 无图对照')
      return 2
    }
    const routes = buildRoutes(source)
    const plan = buildUserContent({
      persona,
      history: [],
      text: options.text,
      attachments: [],
      source,
      route: routes.local,
      switches: { kb: true, web: true },
    })
    const body = buildChatRequestBody({
      ...routes.local,
      maxTokens: maxTokensFor({ hasImage: false, base: vision.baseTokens, visionMax: vision.maxTokens }),
    }, plan.messages)
    try {
      const data = await postJson(endpoint, body, 15_000)
      const content = String(data?.choices?.[0]?.message?.content ?? '')
      console.log(JSON.stringify({
        cli: 'vision-test',
        ok: true,
        mode: 'text-control',
        note: '无图对照：走现有文本路径请求体（仅把 endpoint 指向 mock，不联网）',
        endpoint,
        model: body.model,
        maxTokensUsed: body.max_tokens,
        hasImagePart: false,
        imageUrlParts: 0,
        usage: isObject(data?.usage) ? data.usage : {},
        finishReason: data?.choices?.[0]?.finish_reason ?? null,
        contentChars: [...content].length,
        contentPreview: previewText(content, 200),
      }, null, 2))
      return 0
    } catch (error) {
      console.error(JSON.stringify({ cli: 'vision-test', ok: false, mode: 'text-control', error: errorText(error) }, null, 2))
      return 1
    }
  }

  let buffer
  let sourceKind = 'file'
  try {
    if (/^https?:\/\//i.test(options.target)) {
      sourceKind = 'url'
      buffer = await downloadAttachment(options.target, {
        timeoutMs: vision.timeoutMs,
        maxBytes: vision.maxBytes,
      })
    } else {
      buffer = readFileSync(resolve(options.target))
      if (buffer.length > vision.maxBytes) {
        throw new Error(`图片超过大小上限（${formatBytes(vision.maxBytes)}）`)
      }
    }
  } catch (error) {
    console.error(JSON.stringify({ cli: 'vision-test', ok: false, mode: 'image', error: errorText(error) }, null, 2))
    return 1
  }

  let dataUrl
  const sniffed = sniffImageType(buffer) || ''
  try {
    dataUrl = toDataUrl(buffer, sniffed)
  } catch (error) {
    console.error(JSON.stringify({ cli: 'vision-test', ok: false, mode: 'image', error: errorText(error) }, null, 2))
    return 1
  }
  const image = { dataUrl, bytes: buffer.length, contentType: sniffed }
  if (!withinVisionRequestLimit([image])) {
    console.error(JSON.stringify({
      cli: 'vision-test',
      ok: false,
      mode: 'image',
      error: `base64 后超过请求体上限（${formatBytes(MAX_VISION_REQUEST_BYTES)}），已丢弃`,
    }, null, 2))
    return 1
  }

  let key
  try {
    key = loadCloudKey(source)
  } catch (error) {
    console.error(JSON.stringify({ cli: 'vision-test', ok: false, mode: 'image', error: errorText(error) }, null, 2))
    return 1
  }

  const userText = options.text || '（只发了图片，没有文字）'
  const emojiHint = buildEmojiHint({ text: options.text, attachments: [], maxLen: MAX_EMOJI_HINT_CHARS })
  const visionHint = [
    emojiHint,
    '【图片】这条消息带了 1 张图片，直接看图片内容回答；看不清就如实说。',
  ].filter(Boolean).join('\n')
  const messages = buildVisionMessages({
    persona,
    emojiHint: visionHint,
    userText,
    images: [image],
    history: [],
  })
  const model = options.model || vision.model
  const visionMaxTokens = maxTokensFor({ hasImage: true, base: vision.baseTokens, visionMax: vision.maxTokens })
  const started = Date.now()
  let result
  try {
    result = await requestVisionModel({
      url: endpoint,
      apiKey: key.key,
      model,
      messages,
      maxTokens: visionMaxTokens,
      timeoutMs: vision.timeoutMs,
      temperature: source?.model?.temperature,
      requestId: 'vision-test',
      imageCount: 1,
      imageBytes: buffer.length,
    })
  } catch (error) {
    console.error(JSON.stringify({
      cli: 'vision-test',
      ok: false,
      mode: 'image',
      endpoint,
      model,
      maxTokensUsed: visionMaxTokens,
      durationMs: error?.durationMs ?? (Date.now() - started),
      error: errorText(error),
    }, null, 2))
    return 1
  }

  const content = String(result.content ?? '').trim()
  if (!content) {
    console.error(JSON.stringify({
      cli: 'vision-test',
      ok: false,
      mode: 'image',
      endpoint,
      model,
      maxTokensUsed: result.maxTokensUsed,
      durationMs: result.durationMs,
      usage: result.usage,
      finishReason: result.finishReason,
      error: '视觉模型返回空文本（思考可能吃光 max_tokens）',
    }, null, 2))
    return 1
  }

  console.log(JSON.stringify({
    cli: 'vision-test',
    ok: true,
    mode: 'image',
    endpoint,
    model,
    sourceKind,
    image: {
      count: 1,
      bytes: buffer.length,
      contentType: sniffed || '(未知)',
      dataUrlChars: dataUrl.length,
    },
    maxTokensUsed: result.maxTokensUsed,
    durationMs: result.durationMs,
    finishReason: result.finishReason,
    reasoningTokens: result.reasoningTokens,
    usage: result.usage,
    contentChars: [...content].length,
    contentPreview: previewText(content, 200),
  }, null, 2))
  return 0
}

// ---------------------------------------------------------------------------
// --once 调试
// ---------------------------------------------------------------------------

function parseOnceArgs(rest) {
  const args = rest.slice()
  let msgId = ''
  const msgIdIndex = args.indexOf('--msg-id')
  if (msgIdIndex >= 0) {
    msgId = String(args[msgIdIndex + 1] ?? '').trim()
    args.splice(msgIdIndex, 2)
  }
  const openid = String(args.shift() ?? '').trim()
  const text = args.join(' ').trim()
  return { openid, text, msgId }
}

async function runOnce(rest, source, persona) {
  if (!hasCredentials(source)) {
    console.error('[official] --once 需要真实 AppID/AppSecret；当前配置为空，已退出（未联网）。')
    return 2
  }
  const { openid, text, msgId } = parseOnceArgs(rest)
  if (!openid || !text) {
    console.error('用法: node bridge.mjs --once <openid> <text> [--msg-id <收到的消息id>]')
    return 2
  }

  const logDir = resolve(CONFIG_DIR, String(source.logDir || 'logs'))
  const { log } = createLogger(logDir)
  const routes = buildRoutes(source)
  const apiBase = resolveApiBase(source.sandbox)
  const tokenProvider = createTokenProvider({
    appId: source.appId.trim(),
    appSecret: source.appSecret.trim(),
  })
  const getToken = async (options = {}) => tokenProvider.get(options)
  const api = createQQApi({ baseURL: apiBase, getToken, timeoutMs: 20_000, onLog: log })
  const intents = computeOfficialIntents(source.intents)

  log('info', 'once_start', {
    openid,
    chars: countChars(text),
    hasMsgId: Boolean(msgId),
    intents,
    sandbox: source.sandbox,
  })

  try {
    const requestId = randomUUID()
    const emojiPlan = buildUserContent({
      persona,
      history: [],
      text,
      attachments: [],
      source,
      route: routes.local,
      switches: {},
    })
    const messages = emojiPlan.messages
    const result = await callModel({ source, routes, messages, requestId, log, kbKey: (() => { try { if (typeof groupOpenid === 'string' && groupOpenid) return groupOpenid; if (typeof openid === 'string' && openid) return `c2c-${openid}`; } catch { /* TDZ */ } return ''; })() })
    const reply = sanitizeReply(result.content)
    const leak = trackIdentityLeak(reply, log, { requestId, openid, phase: 'once' })
    const sent = await api.sendC2C(openid, reply, msgId || '', msgId ? 1 : undefined)
    log('info', 'once_sent', {
      route: result.route,
      fallback: result.fallback === true,
      msgSeq: msgId ? 1 : null,
      status: sent.status,
      replyChars: countChars(reply),
      identityLeak: leak.count,
      identityLeakCount,
    })
    console.log(JSON.stringify({
      ok: true,
      sent: true,
      note: msgId
        ? '按被动回复发送（msg_id + msg_seq=1）'
        : '未提供 --msg-id，按主动消息尝试；官方 Bot 不允许主动私聊时会被平台拒绝',
      openid,
      route: result.route,
      fallback: result.fallback === true,
      msgId: msgId || null,
      msgSeq: msgId ? 1 : null,
      replyChars: countChars(reply),
      apiStatus: sent.status,
      apiMessageId: sent.data?.id ?? null,
      identityLeak: leak.count,
      identityLeakCount,
      reply,
    }, null, 2))
    return 0
  } catch (error) {
    log('error', 'once_failed', { error: errorText(error) })
    console.error(`[official] --once 失败: ${errorText(error)}`)
    return 1
  }
}

// ---------------------------------------------------------------------------
// 配额端到端自测（--quota-turn）：伪造一条消息，走与 handleC2C 相同的
// 配额闸门 / 用法记账 / 接近上限提示；不连接 QQ、不发送任何消息。
// 用途：配合本地 mock 模型端点，证明「超额被拦后上游请求数不再增加」。
// ---------------------------------------------------------------------------

function parseQuotaTurnArgs(argv, startIndex) {
  const rest = argv.slice(startIndex + 1)
  const takeFlag = (name) => {
    const index = rest.indexOf(name)
    if (index < 0) return ''
    const value = String(rest[index + 1] ?? '').trim()
    rest.splice(index, 2)
    return value
  }
  const probe = takeFlag('--probe')
  const scope = takeFlag('--scope')
  const key = takeFlag('--key')
  const openid = String(rest.shift() ?? '').trim()
  const text = rest.join(' ').trim()
  return { openid, text, probe, scope, key }
}

async function runQuotaTurn(argv, source, persona) {
  const index = argv.indexOf('--quota-turn')
  const args = parseQuotaTurnArgs(argv, index)
  if (!args.openid || !args.text) {
    console.error('用法: node bridge.mjs --quota-turn <openid> <text> [--probe <模型mock地址>] [--scope user|group] [--key <openid|group_openid>]')
    return 2
  }
  if (!persona.ok) {
    console.error(`[official] --quota-turn 需要可用人设：${persona.error}`)
    return 2
  }

  // 伪造消息体：以后开群把 { group_openid } 传进来即可复用 quotaSubjectOf。
  const fakeData = String(args.scope).toLowerCase() === 'group'
    ? { group_openid: args.key || args.openid, author: { member_openid: args.openid } }
    : { author: { user_openid: args.openid } }
  const subject = quotaSubjectOf(fakeData)
  const effective = args.probe
    ? { ...source, model: { ...source.model, baseURL: args.probe, apiKey: 'sk-probe' } }
    : source
  const logDir = resolve(CONFIG_DIR, String(effective.logDir || 'logs'))
  const { log } = createLogger(logDir)
  const routes = buildRoutes(effective)
  const quotaStore = createQuotaStore({ stateDir: STATE_DIR, now: () => Date.now() })
  const ownerState = loadOwnerState().state
  const settings = quotaSettingsOf(effective)
  const limits = quotaLimitsFor(settings, { scope: subject.scope, key: subject.key, ownerOpenId: ownerState.openid })
  const check = checkQuota({ scope: subject.scope, key: subject.key, limits, state: quotaStore.state(), nowMs: Date.now() })
  const output = {
    cli: 'quota-turn',
    mode: 'simulated-c2c',
    note: '伪造消息驱动配额闸门；不连接 QQ、不发消息；--probe 时模型请求只打本地 mock',
    scope: check.scope,
    key: check.key,
    date: check.date,
    quotaEnabled: settings.enabled,
    used: check.used,
    limit: check.limit,
    remaining: check.remaining,
    resetAt: check.resetAt,
    exempt: check.exempt,
    quotaFile: quotaStore.file(),
    probe: args.probe || null,
  }

  if (settings.enabled && !check.allowed) {
    const reply = sanitizeReply(blockedTextFor(check.scope, { used: check.used, limit: check.limit }))
    log('warn', 'quota_blocked', {
      scope: check.scope,
      key: truncate(check.key, 48),
      used: check.used,
      limit: check.limit,
      remaining: check.remaining,
      resetAt: check.resetAt,
      exempt: check.exempt,
      cli: 'quota-turn',
    })
    console.log(JSON.stringify({
      ...output,
      ok: true,
      blocked: true,
      modelCalled: false,
      reply,
      replyChars: countChars(reply),
      warnLine: '',
    }, null, 2))
    return 0
  }

  const requestId = `quota-turn-${randomUUID().slice(0, 8)}`
  const emojiPlan = buildUserContent({
    persona,
    history: [],
    text: args.text,
    attachments: [],
    source: effective,
    route: routes.local,
    switches: {},
  })
  let result
  try {
    result = await callModel({ source: effective, routes, messages: emojiPlan.messages, requestId, log, kbKey: (() => { try { if (typeof groupOpenid === 'string' && groupOpenid) return groupOpenid; if (typeof openid === 'string' && openid) return `c2c-${openid}`; } catch { /* TDZ */ } return ''; })() })
  } catch (error) {
    log('error', 'quota_turn_model_failed', { error: errorText(error) })
    console.log(JSON.stringify({
      ...output,
      ok: false,
      blocked: false,
      modelCalled: true,
      error: errorText(error),
    }, null, 2))
    return 1
  }
  const cleanReply = sanitizeReply(result.content)
  const used = recordQuotaUsage({
    store: quotaStore,
    log,
    source: effective,
    scope: subject.scope,
    key: subject.key,
    usage: result.usage,
    route: result.route,
    kbRef: { chars: result.kbRefChars, webChars: result.kbWebChars },
  })
  let warnLine = ''
  if (settings.enabled && !check.exempt) {
    const post = checkQuota({ scope: subject.scope, key: subject.key, limits, state: quotaStore.state(), nowMs: Date.now() })
    if (post.warn && !post.warned
      && markWarned({ scope: subject.scope, key: subject.key, state: quotaStore.state(), nowMs: Date.now() })) {
      quotaStore.save()
      warnLine = warnTextFor({ used: post.used, limit: post.limit })
      log('info', 'quota_warn', {
        scope: post.scope,
        key: truncate(post.key, 48),
        used: post.used,
        limit: post.limit,
        cli: 'quota-turn',
      })
    }
  }
  const reply = warnLine ? `${cleanReply}\n${warnLine}` : cleanReply
  console.log(JSON.stringify({
    ...output,
    ok: true,
    blocked: false,
    modelCalled: true,
    route: result.route,
    usageEstimated: used.estimated === true,
    usageSource: used.source,
    delta: used.tokens,
    usedAfter: used.used,
    warn: check.warn,
    warnLine,
    reply,
    replyChars: countChars(reply),
  }, null, 2))
  return 0
}

// ---------------------------------------------------------------------------
// 正式运行（WebSocket）
// ---------------------------------------------------------------------------

function sanitizeReply(text) {
  let reply = stripLeaks(String(text ?? ''))
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/\u200b/g, '')
    .trim()
  reply = reply.replace(/\n{3,}/g, '\n\n')
  if (countChars(reply) > MAX_REPLY_CHARS) {
    reply = `${[...reply].slice(0, MAX_REPLY_CHARS - 1).join('')}…`
  }
  return reply
}

// 视觉尝试：只处理当前这条消息的图片；失败/超限返回 degraded=true，由调用方回落文本路径。
// 返回的 messages 已经是最终要发的消息（视觉版或文本版 + 降级提示）。
async function tryVisionReply({
  source,
  persona,
  content,
  history,
  attachments,
  active,
  requestId,
  log,
  constraint = '',
}) {
  const vision = resolveVisionConfig(source)
  const decision = shouldUseVision({
    vision,
    hasImage: detectAttachments(attachments).hasImage,
    routeName: active.presetKey,
    baseURL: active.primary.baseURL,
  })
  const base = vision.baseTokens
  if (!decision.applies) {
    return {
      decision,
      messages: null,
      result: null,
      degraded: false,
      degradeReason: '',
      attempted: false,
      imageCount: 0,
      imageBytes: 0,
      maxTokensUsed: base,
      vision,
    }
  }

  const picked = pickImageAttachments(attachments, {
    maxImages: vision.maxImages,
    maxBytes: vision.maxBytes,
  })
  let degradeReason = ''
  if (picked.dropped.length > 0) {
    const reasons = [...new Set(picked.dropped.map((item) => item.reason))]
    degradeReason = `dropped:${reasons.join('+')}`
  } else if (picked.images.length === 0) {
    degradeReason = 'no_usable_image'
  }

  let blobs = []
  let imageBytes = 0
  if (!degradeReason) {
    try {
      blobs = await Promise.all(picked.images.map(async (image) => {
        const buffer = await downloadAttachment(image.url, {
          timeoutMs: vision.timeoutMs,
          maxBytes: vision.maxBytes,
        })
        return {
          buffer,
          dataUrl: toDataUrl(buffer, image.contentType),
          contentType: sniffImageType(buffer) || image.contentType || '',
        }
      }))
      imageBytes = blobs.reduce((sum, item) => sum + item.buffer.length, 0)
      if (!withinVisionRequestLimit(blobs)) degradeReason = 'request_too_large'
    } catch {
      // 错误信息可能含 URL，不写日志；只记通用原因。
      degradeReason = 'download_failed'
    }
  }

  let cloudKey = null
  if (!degradeReason) {
    try {
      cloudKey = loadCloudKey(source)
    } catch {
      degradeReason = 'key_unavailable'
    }
  }

  if (degradeReason) {
    log('warn', 'vision_response', {
      requestId,
      route: active.presetKey,
      model: vision.model,
      durationMs: 0,
      imageCount: picked.images.length,
      imageBytes,
      promptTokens: null,
      completionTokens: null,
      reasoningTokens: null,
      maxTokensUsed: base,
      fallbackMaxTokens: base,
      finishReason: null,
      contentChars: 0,
      degraded: true,
      degradeReason,
      attempted: false,
      droppedReasons: [...new Set(picked.dropped.map((item) => item.reason))],
    })
    return {
      decision,
      messages: null,
      result: null,
      degraded: true,
      degradeReason,
      attempted: false,
      imageCount: picked.images.length,
      imageBytes,
      maxTokensUsed: base,
      vision,
    }
  }

  const emojiHint = buildEmojiHint({ text: content, attachments: [], maxLen: MAX_EMOJI_HINT_CHARS })
  const imageHint = `【图片】这条消息带了 ${blobs.length} 张图片，直接看图片内容回答；看不清就如实说。`
  const visionHint = [emojiHint, imageHint].filter(Boolean).join('\n')
  const visionMessages = injectUserConstraint(buildVisionMessages({
    persona,
    emojiHint: visionHint,
    userText: content,
    images: blobs.map((item) => ({ dataUrl: item.dataUrl, bytes: item.buffer.length, contentType: item.contentType })),
    history,
  }), constraint)
  // 预算硬规则：有图才用 visionMax；本分支一定是「下载成功的真图」。
  const visionMaxTokens = maxTokensFor({ hasImage: true, base, visionMax: vision.maxTokens })

  try {
    const result = await requestVisionModel({
      url: visionChatUrl(),
      apiKey: cloudKey.key,
      model: vision.model,
      messages: visionMessages,
      maxTokens: visionMaxTokens,
      timeoutMs: vision.timeoutMs,
      temperature: source?.model?.temperature,
      requestId,
      imageCount: blobs.length,
      imageBytes,
      log,
    })
    const usage = isObject(result.usage) ? result.usage : {}
    if (!result.content) {
      log('warn', 'vision_response', {
        requestId,
        route: active.presetKey,
        model: vision.model,
        durationMs: result.durationMs,
        imageCount: blobs.length,
        imageBytes,
        promptTokens: usage.prompt_tokens ?? null,
        completionTokens: usage.completion_tokens ?? null,
        reasoningTokens: result.reasoningTokens ?? null,
        maxTokensUsed: visionMaxTokens,
        fallbackMaxTokens: base,
        finishReason: result.finishReason,
        contentChars: 0,
        degraded: true,
        degradeReason: 'empty_content',
        attempted: true,
      })
      return {
        decision,
        messages: null,
        result: null,
        degraded: true,
        degradeReason: 'empty_content',
        attempted: true,
        imageCount: blobs.length,
        imageBytes,
        maxTokensUsed: visionMaxTokens,
        usage,
        vision,
      }
    }
    log('info', 'vision_response', {
      requestId,
      route: active.presetKey,
      model: vision.model,
      durationMs: result.durationMs,
      imageCount: blobs.length,
      imageBytes,
      promptTokens: usage.prompt_tokens ?? null,
      completionTokens: usage.completion_tokens ?? null,
      reasoningTokens: result.reasoningTokens ?? null,
      maxTokensUsed: visionMaxTokens,
      fallbackMaxTokens: base,
      finishReason: result.finishReason,
      contentChars: result.content.length,
      degraded: false,
      degradeReason: '',
      attempted: true,
    })
    return {
      decision,
      messages: visionMessages,
      result: {
        ...result,
        route: 'vision',
        routeLabel: 'vision',
        fallback: false,
        kb: null,
      },
      degraded: false,
      degradeReason: '',
      attempted: true,
      imageCount: blobs.length,
      imageBytes,
      maxTokensUsed: visionMaxTokens,
      usage,
      vision,
    }
  } catch (error) {
    log('warn', 'vision_response', {
      requestId,
      route: active.presetKey,
      model: vision.model,
      durationMs: error?.durationMs ?? 0,
      imageCount: blobs.length,
      imageBytes,
      promptTokens: null,
      completionTokens: null,
      reasoningTokens: null,
      maxTokensUsed: visionMaxTokens,
      fallbackMaxTokens: base,
      finishReason: null,
      contentChars: 0,
      degraded: true,
      degradeReason: 'request_failed',
      attempted: true,
      error: errorText(error),
    })
    return {
      decision,
      messages: null,
      result: null,
      degraded: true,
      degradeReason: 'request_failed',
      attempted: true,
      imageCount: blobs.length,
      imageBytes,
      maxTokensUsed: visionMaxTokens,
      vision,
    }
  }
}

async function runService(source, personas) {
  const logDir = resolve(CONFIG_DIR, String(source.logDir || 'logs'))
  const { log, file: logFile } = createLogger(logDir)
  // t9 L3：主动推送平台抑制状态（进程内即可：重启后重新探测，最多多发一次失败请求）。
  const proactiveSuppressor = createProactiveSuppressor({ log })
  let currentSource = source
  // personas = { base, cloud, local, warnings }；聊天时按当前生效 route 选其中一个。
  let currentPersonas = personas
  let currentPersona = personas.base
  let routes = buildRoutes(currentSource)
  let presets = buildRoutePresets(currentSource)
  let redact = buildRedactor(currentSource)
  // t15：表情包向量通道跟随配置（config.official.json 的 infinity.vector → 8095/Qwen3-Embedding），
  // 不再用 INFINITY_DEFAULTS.vector（8090/bge 已不监听，导致 embedding 全 null）。
  try {
    const infinityResolved = resolveInfinityConfig(currentSource)
    const vectorCfg = infinityResolved?.config?.vector
    configureStickerEmbedder(vectorCfg)
    log('info', 'sticker_embed_channel', {
      baseURL: String(vectorCfg?.baseURL ?? ''),
      model: String(vectorCfg?.model ?? ''),
      warnings: Array.isArray(infinityResolved?.warnings) ? infinityResolved.warnings.length : 0,
    })
  } catch (error) {
    log('warn', 'sticker_embed_channel_failed', { error: errorText(error) })
  }
  // QQBOT_SELFTEST_EVENTS 仅自测用：直接喂事件给 onEvent，不连接腾讯 WebSocket。
  // 另外两个测试钩子（API 基址 / 假 token）只在 selftest 模式下生效，正式进程不受环境影响。
  const selftestEventsPath = String(process.env.QQBOT_SELFTEST_EVENTS || '').trim()
  const testMode = Boolean(selftestEventsPath)
  const apiBase = testMode && String(process.env.QQBOT_API_BASE || '').trim()
    ? String(process.env.QQBOT_API_BASE).trim().replace(/\/+$/u, '')
    : resolveApiBase(currentSource.sandbox)
  const wsUrl = resolveWsUrl(currentSource.sandbox)
  const intents = computeOfficialIntents(currentSource.intents)
  // t7：查库标记限流（同一会话 ≤5 次/分钟）；只约束模型标记，/查询 指令是人工触发不占额。
  const queryLimiter = createQueryRateLimiter({ limit: 5, windowMs: 60_000 })
  let allowedOpenIds = new Set(
    (Array.isArray(currentSource.allowedOpenIds) ? currentSource.allowedOpenIds : [])
      .map((openid) => String(openid).trim())
      .filter(Boolean),
  )
  const runtimeLoad = loadRuntimeState()
  let runtime = runtimeLoad.state
  const ownerLoad = loadOwnerState()
  let owner = ownerLoad.state
  const stats = {
    totalMessages: 0,
    totalCommands: 0,
    totalReplies: 0,
    lastReply: null,
  }
  if (runtimeLoad.error) log('warn', 'runtime_state_load_failed', { error: runtimeLoad.error })
  if (ownerLoad.error) log('warn', 'owner_state_load_failed', { error: ownerLoad.error })

  // 每日配额账本（state\quota-<日期>.json）。启动时预热一次，读取失败只告警不阻塞服务。
  const quotaStore = createQuotaStore({ stateDir: STATE_DIR, now: () => Date.now() })
  quotaStore.state()
  if (quotaStore.lastError) log('warn', 'quota_state_load_failed', { error: truncate(quotaStore.lastError, 200) })

  // v0.2.4 人声合成（MiMo TTS）：总开关配置 + 每人开关 + 每人每日条数（独立于 token 配额）。
  // 读失败/写失败都只告警，绝不影响文字回复。
  let ttsConfig = resolveTtsConfig(currentSource).config
  const ttsPrefs = createTtsPrefsStore({
    stateDir: STATE_DIR,
    readJson,
    writeJson: (file, value) => saveJsonAtomic(file, value),
    now: () => Date.now(),
  })
  const ttsQuota = createTtsQuotaStore({
    stateDir: STATE_DIR,
    readJson,
    writeJson: (file, value) => saveJsonAtomic(file, value),
    now: () => Date.now(),
  })
  // 预热一次：建目录/读旧账本，读失败按空处理。
  try {
    ttsQuota.info('', ttsConfig.perUserDaily)
  } catch (error) {
    log('warn', 'tts_quota_load_failed', { error: truncate(errorText(error), 200) })
  }

  // --- 通道状态（可用性门）---------------------------------------------------
  // 适配层 24 小时常驻，所以「下班/检修」由这里判断并回文案，而不是靠杀进程。
  let windowFallback = readGatekeeperWindow().spec
  let lastChannelState = null
  let channelCheckBusy = false

  function currentAvailability(nowMs = Date.now()) {
    return availabilitySnapshot(nowMs, windowFallback)
  }

  function describeAvailability(snapshot) {
    return {
      state: snapshot.state,
      stateSource: snapshot.stateSource,
      window: snapshot.window,
      windowSource: snapshot.windowSource,
      maintenance: snapshot.maintenance.active,
      nextOpen: snapshot.nextOpen,
      nextClose: snapshot.nextClose,
      warmupDue: snapshot.warmupDue,
    }
  }

  async function checkChannelTransition(reasonLabel = '巡检') {
    if (channelCheckBusy) return
    channelCheckBusy = true
    try {
      const availability = currentAvailability()
      if (lastChannelState === null) {
        lastChannelState = availability.state
        log('info', 'channel_state_init', describeAvailability(availability))
        return
      }
      if (availability.state === lastChannelState) return

      const from = lastChannelState
      lastChannelState = availability.state
      const atMs = Date.now()
      const reason = availability.state === 'maintenance'
        ? (availability.maintenance.reason || reasonLabel)
        : reasonLabel
      const recorded = recordTransition(STATE_DIR, { from, to: availability.state, atMs, reason })
      log('info', 'channel_transition', {
        from,
        to: availability.state,
        reason,
        window: availability.window,
        nextOpen: availability.nextOpen,
        nextClose: availability.nextClose,
        transitionWritten: recorded.written === true,
      })
      try {
        // 状态切换通知也走「必发」链路：QQ 主动私聊 → Windows 弹窗 → JSONL 失败账本。
        // transition 使用独立配额（不占维护通知的 8 条/天）；真实发送只在 transport=real 时发生，
        // --dry-run / 测试路径不会走到这里，也不会发真实消息。
        const result = await notifyTransition({
          stateDir: STATE_DIR,
          configPath: CONFIG_PATH,
          from,
          to: availability.state,
          atMs,
          reason,
          window: availability.window,
          nextOpenText: availability.nextOpenText,
          nextCloseText: availability.nextCloseText,
          untilText: availability.maintenance.untilText,
          transport: 'real',
          dedupeMs: AVAILABILITY_NOTIFY_DEDUPE_MS,
          deliver: sendWithFallback,
          logger: (level, event, fields) => log(level === 'warn' ? 'warn' : 'info', event, fields),
        })
        log('info', 'channel_notify_result', {
          from,
          to: availability.state,
          attempted: result.attempted === true,
          skipped: result.skipped === true,
          reason: result.reason,
          owners: result.openids.length,
          sent: result.ledger?.sent ?? 0,
          failed: result.ledger?.failed ?? 0,
          channels: result.results.map((item) => item.channels || ''),
        })
      } catch (error) {
        log('warn', 'channel_notify_error', { error: truncate(errorText(error), 160) })
      }
    } catch (error) {
      log('warn', 'channel_transition_error', { error: truncate(errorText(error), 200) })
    } finally {
      channelCheckBusy = false
    }
  }

  {
    const availability = currentAvailability()
    lastChannelState = availability.state
    log('info', 'channel_state_init', describeAvailability(availability))
  }

  function contextTurns() {
    return resolveContextTurns(currentSource, runtime)
  }

  // v0.2.7：infinity 生效时轮数不设上限（Infinity）；仍由 contextTokenBudget 兜底裁剪。
  // v0.2.7：infinity 是否开启。/infinity on|off 写 runtime.infinity（显式覆盖）；
  // runtime 还没写过（null）时采用 config.infinity.enabled 作为默认。
  function infinityEnabledNow() {
    if (runtime.infinity === true) return true
    if (runtime.infinity === false) return false
    return infinityConfig.enabled === true
  }

  function infinityActiveNow(routeKey) {
    const key = routeKey === undefined ? currentActiveRoutes().presetKey : routeKey
    return infinityEnabledNow() && isCloudRoute(key)
  }

  function effectiveContextTurns(routeKey) {
    if (infinityActiveNow(routeKey)) return Infinity
    return resolveContextTurns(currentSource, runtime)
  }

  function currentActiveRoutes() {
    // v1.10.0：先按 runtime.model 解析档位，再叠加 personaInjection（kb/raw 可能因此取消 bare）。
    return applyPersonaInjection(
      resolveActiveRoutes(runtime, presets, routes.cloud),
      resolvePersonaInjection(currentSource, runtime),
    )
  }

  // 当前人设注入策略（/status、/reload、日志共用）。
  function currentPersonaInjection() {
    return resolvePersonaInjection(currentSource, runtime)
  }

  const contexts = new Map() // contextKey -> { messages, updatedAt }；群 = group:<gid>:<member>
  const lastReplyAt = new Map() // 私聊 openid -> timestamp
  const seenMessages = new Map() // msgId -> timestamp（私聊/群共用，按 msgid 去重）
  const msgSeqByOpenid = new Map() // openid -> seq
  // v0.2.7：同一 msg_id 的被动回复序号（分句/语音共用一条递增链，平台要求同 msg_id 不能重复 seq）。
  const msgSeqByMsgId = new Map() // msgId -> seq
  // v0.2.7：GROUP_MESSAGE_CREATE（全量模式）与 GROUP_AT_MESSAGE_CREATE 可能同时到达同一 msg_id；
  // atSeen 记录「这条已经由 @ 事件处理」，full 路径等 1.2s 后若命中就静默，避免双回复。
  const atHandledMsgIds = new Map() // msgId -> timestamp
  // 全量模式事件 / 群记忆各自的去重表（不与 @ 事件共用，避免互相顶掉）
  const seenFullMessages = new Map() // msgId -> timestamp
  const seenMemoryMsgIds = new Map() // msgId -> timestamp
  // v0.2.7：infinity 群记忆（每群环形缓冲）+ 自由发言闸门。
  // 总开关 = runtime.infinity（/infinity on|off 持久化）优先；runtime 未写过时采用 config.infinity.enabled。
  let infinityConfig = resolveInfinityConfig(currentSource).config
  // v0.3.4：锚点（文件优先于 config）+ 向量配置 + 打分器。rebuildInfinityConfig 是唯一的合并入口
  // （config → runtime.infinityTuning 覆盖 → anchors 文件覆盖），/infinity 调参与 /reload 都走它。
  const infinityAnchorsResolved = loadInfinityAnchors()
  if (infinityAnchorsResolved.error) {
    log('warn', 'infinity_anchors_load_failed', { error: truncate(infinityAnchorsResolved.error, 160) })
  }
  let infinityAnchors = infinityAnchorsResolved.anchors
  const infinityScorer = createVectorScorer({
    config: infinityConfig.vector,
    fetchImpl: typeof fetch === 'function' ? fetch : null,
    now: () => Date.now(),
  })

  function rebuildInfinityConfig() {
    const resolved = resolveInfinityConfig(currentSource)
    let next = applyInfinityRuntimeConfig(resolved.config, runtime.infinityTuning)
    if (Array.isArray(infinityAnchors) && infinityAnchors.length > 0) {
      next = withInfinityAnchors(next, infinityAnchors)
    }
    infinityConfig = next
    infinityScorer.setConfig(next.vector)
    return next
  }
  rebuildInfinityConfig()

  // -------------------------------------------------------------------------
  // v1.11.0：模型自决接话（C 混合 B）+ 沉默负债惩罚 —— 接线层
  //   纯算法在 official\reply-decision.mjs / official\silence-debt.mjs；这里只做「读配置 → 记账 → 记日志」。
  //   状态文件 official\state\silence-debt.json：{ "group:<id>|user:<id>": {debt,passStreak,lastTs,lastScore} }
  // -------------------------------------------------------------------------
  const silenceDebtStore = createSilenceDebtStore({
    file: join(STATE_DIR, 'silence-debt.json'),
    now: () => Date.now(),
    getConfig: () => infinityConfig.silenceDebt || SILENCE_DEBT_DEFAULTS,
  })

  /** 当前生效的「模型自决」配置（每次现取 → /reload 后下一条消息生效）。 */
  function modelDecideConfig() {
    const raw = isObject(infinityConfig.modelDecide) ? infinityConfig.modelDecide : REPLY_DECISION_DEFAULTS
    return {
      enabled: raw.enabled !== false,
      sentinel: raw.sentinel || REPLY_DECISION_DEFAULTS.sentinel,
      passBias: raw.passBias || REPLY_DECISION_DEFAULTS.passBias,
      forceOnAt: raw.forceOnAt === true,
      forceOnPrivate: raw.forceOnPrivate === true,
    }
  }

  /**
   * 生成前算一条「接话判定计划」：是否注入哨兵指令、是否已被沉默负债逼成必须回复。
   * key = group:<groupId> / user:<userId>（state 文件主键；日志只打前缀）。
   */
  async function planReplyDecision({ key, score = null, gate = 'vector', isAt = false, isPrivate = false, forceReply = false, soft = false, ctx = {} } = {}) {
    const cfg = modelDecideConfig()
    // 2026-11-15：向量不可用（score 缺失）时仍允许回复，但降低回复欲望——本次改用 prefer-silence 偏向，
    // 模型更容易输出 [[PASS]]；token 计费与上下文预算照常计算（不跳过模型调用）。
    const passBias = soft ? 'prefer-silence' : cfg.passBias
    const entry = await silenceDebtStore.peek(key)
    const mustReply = silenceDebtStore.mustReplyFor(entry)
    const advice = decideInstruction({
      enabled: cfg.enabled,
      mustReply,
      forceReply,
      isAt,
      isPrivate,
      forceOnAt: cfg.forceOnAt,
      forceOnPrivate: cfg.forceOnPrivate,
    })
    const plan = {
      key,
      score: score === null || score === undefined ? null : Number(score),
      gate,
      sentinel: cfg.sentinel,
      enabled: cfg.enabled,
      mustReply,
      forceReply: forceReply === true,
      inject: advice.inject,
      reason: advice.reason,
      instruction: advice.inject ? buildPassInstruction({ sentinel: cfg.sentinel, passBias }) : '',
      soft: soft === true,
      debt: Number(entry.debt) || 0,
      passStreak: Number(entry.passStreak) || 0,
    }
    if (mustReply) {
      log('info', 'must_reply', {
        ...ctx,
        keyPrefix: hashPrefix(key, 12),
        debt: plan.debt,
        passStreak: plan.passStreak,
        threshold: Number(infinityConfig.silenceDebt?.punishThreshold) || SILENCE_DEBT_DEFAULTS.punishThreshold,
        gate,
        score: plan.score,
        note: '负债到阈值：本次不注入 [[PASS]] 判定指令（模型没有 pass 选项）',
      })
    }
    return plan
  }

  /** 模型只回哨兵 → 不发送：记 model_pass（@ 场景记 model_pass_at）+ reply_decision。 */
  async function settlePassReply(plan, ctx = {}, { isAt = false } = {}) {
    const result = await silenceDebtStore.recordPass(plan.key, plan.score)
    log('info', isAt ? 'model_pass_at' : 'model_pass', {
      ...ctx,
      keyPrefix: hashPrefix(plan.key, 12),
      sentinel: plan.sentinel,
      gate: plan.gate,
      score: plan.score,
      debt: result.after.debt,
      passStreak: result.after.passStreak,
      note: '模型判定不需要接话，本条未发送',
    })
    log('info', 'reply_decision', {
      ...ctx,
      score: plan.score,
      floor: Number(infinityConfig.vector.floor),
      gate: plan.gate,
      decision: 'pass',
      debt: result.after.debt,
      passStreak: result.after.passStreak,
    })
    return result.after
  }

  /** 真发出去了：记 reply_decision，并按 replyDecay(0.3) 衰减负债。 */
  async function settleReplySent(plan, ctx = {}) {
    const result = await silenceDebtStore.recordReply(plan.key)
    log('info', 'reply_decision', {
      ...ctx,
      score: plan.score,
      floor: Number(infinityConfig.vector.floor),
      gate: plan.gate,
      decision: plan.mustReply ? 'must-send' : 'send',
      debt: result.after.debt,
      passStreak: result.after.passStreak,
    })
    return result.after
  }

  /** 低于 floor 不生成：只记一条 reply_decision（decision=skip，gate=below-floor）。 */
  function logBelowFloor({ key, score, ctx = {} }) {
    const entry = silenceDebtStore.snapshotSync(key)
    log('info', 'reply_decision', {
      ...ctx,
      score,
      floor: Number(infinityConfig.vector.floor),
      gate: 'below-floor',
      decision: 'skip',
      debt: entry.debt,
      passStreak: entry.passStreak,
    })
  }

  // v0.3.5：活跃态（按群 activeUntil，仅内存）。getConfig 每次现取 → /infinity active 改完下一条消息生效。
  const activeState = createActiveStateStore({
    getConfig: () => infinityConfig.active,
    now: () => Date.now(),
  })
  // t32：群消息撤回缓冲（每群最近 50 条机器人消息；重启清空）。
  const recallBuffer = createRecallBuffer()
  // t34 C1：非@消息观察队列（与 proactive 共用 tick；重启清空）。
  const observeQueue = createObserveQueue()
  let replySplitConfig = resolveReplySplit(currentSource).config
  const groupMemory = createGroupMemoryStore({
    limit: infinityConfig.memoryPerGroup,
    now: () => Date.now(),
  })
  // v0.3.3：记忆持久化（对话历史 + 群记忆）。默认开；config.memory.persist=false 回滚到纯内存。
  // 目录在启动时解析一次（/reload 不改目录，改目录需重启，README-记忆.md 有说明）。
  const memoryResolved = resolveMemoryConfig(currentSource)
  const memoryConfig = memoryResolved.config
  const memoryDirs = resolveMemoryDirs(memoryConfig)
  for (const warning of memoryResolved.warnings) {
    log('warn', 'memory_config_warning', { warning: truncate(warning, 240) })
  }
  const historyPersistence = memoryConfig.persist
    ? createHistoryPersistence({
      dir: memoryDirs.historyDir,
      idleExpireMs: memoryConfig.idleExpireMs,
      maxTurns: memoryConfig.maxTurns,
      flushDebounceMs: memoryConfig.flushDebounceMs,
      now: () => Date.now(),
      log,
    })
    : null
  const groupMemoryPersistence = memoryConfig.persist
    ? createGroupMemoryPersistence({
      dir: memoryDirs.groupDir,
      limit: infinityConfig.memoryPerGroup,
      flushDebounceMs: memoryConfig.flushDebounceMs,
      now: () => Date.now(),
      log,
    })
    : null
  // 群记忆懒加载标记：某群第一次进消息/读记忆时才读盘，避免启动扫全目录。
  const groupMemoryLoaded = new Set()

  function ensureGroupMemoryLoaded(groupOpenid) {
    const key = String(groupOpenid ?? '').trim()
    if (!key || !groupMemoryPersistence || groupMemoryLoaded.has(key)) return 0
    groupMemoryLoaded.add(key)
    const record = groupMemoryPersistence.loadRecord(key)
    if (record.messages.length === 0) return 0
    const loaded = groupMemory.replace(key, record.messages)
    log('info', 'groupmem_loaded', { groupOpenid: truncate(key, 80), messages: loaded })
    return loaded
  }

  // t17 B0：启动即水合已落盘的群记忆 —— 否则重启后无人 @ 时 groupMemory.groups 恒空，
  // proactiveTick 循环零次，主动发言永久停摆。扫描/损坏文件只 warn，绝不阻塞启动。
  const groupMemHydration = groupMemoryPersistence
    ? hydrateGroupMemoryFromDisk({
      dir: memoryDirs.groupDir,
      ensureLoaded: ensureGroupMemoryLoaded,
      log,
    })
    : { dir: memoryDirs.groupDir, files: 0, groups: 0, messages: 0, skipped: 0, ms: 0, keys: [] }

  function scheduleGroupMemorySave(groupOpenid) {
    const key = String(groupOpenid ?? '').trim()
    if (!key || !groupMemoryPersistence) return false
    // 遵守现有「infinity 关闭时忽略非@消息」：关闭时不落盘（回滚档只记忆不发言，也不落盘）。
    if (!infinityEnabledNow()) return false
    return groupMemoryPersistence.saveRecord(key, groupMemory.list(key))
  }

  // 进程退出/信号/自测结束：把防抖队列全部强制写盘（sync，失败只 warn）。
  function flushMemoryNow() {
    let count = 0
    try {
      if (historyPersistence) count += historyPersistence.flushAll()
    } catch (error) {
      log('warn', 'history_flush_failed', { error: truncate(errorText(error), 160) })
    }
    try {
      if (groupMemoryPersistence) count += groupMemoryPersistence.flushAll()
    } catch (error) {
      log('warn', 'groupmem_flush_failed', { error: truncate(errorText(error), 160) })
    }
    return count
  }

  // v0.3.4：向量不可用而回退关键词时的 warn 闸门（60s 最多 1 条，避免服务挂了刷屏）。
  const vectorFallbackLogGate = createLogThrottle({ windowMs: 60_000, now: () => Date.now() })
  const freeSpeakGate = createFreeSpeakGate({
    getConfig: () => infinityConfig,
    isEnabled: () => infinityEnabledNow(),
    getScorer: () => infinityScorer,
    // v0.3.5：活跃期内把向量判定阈值降到 active.threshold（只改阈值，限速顺序不变）。
    getActiveState: (groupOpenid) => activeState.snapshot(groupOpenid),
    onVectorFallback: ({ reason = '', ms = null } = {}) => {
      if (!vectorFallbackLogGate.allow('global')) return
      log('warn', 'infinity_vector_fallback', {
        reason: truncate(reason, 120),
        ms,
        mode: infinityConfig.mode,
        threshold: infinityConfig.vector.threshold,
        baseURL: infinityConfig.vector.baseURL,
      })
    },
    now: () => Date.now(),
    random: Math.random,
  })
  // v0.3.4：启动时批量 embed 锚点（mode=vector|hybrid 才做；不阻塞启动、不因失败退出）。
  // selftest 模式跳过（离线单测/端到端不该打真实 8090）。
  if (infinityConfig.mode !== 'keyword' && !testMode) {
    const warmStarted = Date.now()
    infinityScorer.warmup().then((result) => {
      log(result.ok ? 'info' : 'warn', result.ok ? 'infinity_vector_ready' : 'infinity_vector_fallback', {
        mode: infinityConfig.mode,
        anchors: result.count ?? 0,
        ms: result.ms ?? (Date.now() - warmStarted),
        threshold: infinityConfig.vector.threshold,
        baseURL: infinityConfig.vector.baseURL,
        model: infinityConfig.vector.model,
        error: result.ok ? undefined : truncate(result.error || '', 120),
      })
    }).catch((error) => {
      log('warn', 'infinity_vector_fallback', { reason: truncate(errorText(error), 120), mode: infinityConfig.mode })
    })
  }
  // v0.2.8：infinity 关闭时「忽略全量非 @ 消息」的日志闸门——同群 60s 最多记 1 条，防刷屏。
  const fullIgnoreLogGate = createLogThrottle({ windowMs: 60_000, now: () => Date.now() })
  // v0.2.9：author.member_role 缺失的日志闸门——同群 60s 最多 1 条（按 member 保守处理）。
  const groupRoleMissingLogGate = createLogThrottle({ windowMs: 60_000, now: () => Date.now() })
  // 群限流两档：成员键 group:member；群键 group_openid。只在通过限流后更新。
  const groupMemberLastReplyAt = new Map()
  const groupLastReplyAt = new Map()
  // 限流提示去重：private:<openid> / group:<group_openid> -> 最近一次提示时间。
  const rateLimitReplyGate = createRateLimitReplyGate()
  // openid/contextKey -> 上一轮注入的表情签名；连续多条相同表情只提示一次，免得啰嗦。
  const emojiHintSeen = new Map()

  const tokenProvider = createTokenProvider({
    appId: currentSource.appId.trim(),
    appSecret: currentSource.appSecret.trim(),
  })
  // QQBOT_TEST_ACCESS_TOKEN 仅自测用：跳过真实 token 端点，不打印、不落盘。
  const testAccessToken = testMode ? String(process.env.QQBOT_TEST_ACCESS_TOKEN || '').trim() : ''
  const getToken = async (options = {}) => {
    // t66：onebot 模式不走官方 token
    if (oneBotCfg) return 'onebot'
    if (testAccessToken) return testAccessToken
    const before = tokenProvider.snapshot()
    const token = await tokenProvider.get(options)
    const after = tokenProvider.snapshot()
    if (!before.hasToken || after.refreshes !== before.refreshes) {
      log('info', 'token_ready', {
        expiresInSec: after.expiresInSec,
        refreshes: after.refreshes,
      })
    }
    return token
  }
  const api = createQQApi({ baseURL: apiBase, getToken, timeoutMs: 20_000, onLog: log })
  // t66：OneBot(NapCat) 传输垫片——mode=onebot 时用 HTTP action 代替官方发送；官方路径零变化。
  const oneBotCfg = isOneBotMode(source) ? loadOneBotConfig(join(HERE, 'config.onebot.json')) : null
  const oneBotApi = oneBotCfg && oneBotCfg.enabled ? {
    channel: 'onebot',
    async call(action, params) {
      const res = await fetch(`${oneBotCfg.http}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(oneBotCfg.token ? { authorization: `Bearer ${oneBotCfg.token}` } : {}) },
        body: JSON.stringify(params),
      })
      const raw = await res.text().catch(() => '')
      try { return JSON.parse(raw) } catch { return { status: 'failed', retcode: -1, raw } }
    },
    async sendText({ channel, targetId, text }) {
      const chars = String(text ?? '').length
      const payload = buildSendPayload({ channel, targetId, text })
      try {
        const res = await this.call(payload.action, payload.params)
        if (!oneBotOk(res)) throw new Error(`retcode=${res?.retcode ?? '?'}`)
        log('info', 'onebot_send_ok', { kind: channel === 'group' ? 'group_text' : 'private_text', target: truncate(String(targetId ?? ''), 40), chars })
        return { data: { id: oneBotMessageId(res) }, status: 200, durationMs: 0, request: payload }
      } catch (error) {
        log('warn', 'onebot_send_failed', { kind: channel === 'group' ? 'group_text' : 'private_text', error: errorText(error) })
        throw error
      }
    },
    async sendC2C(openid, content) { return this.sendText({ channel: 'private', targetId: openid, text: content }) },
    async sendImage({ channel, targetId, filePath }) {
      const seg = buildImageSegment(filePath)
      if (!seg) throw new Error('onebot_image_read_failed')
      const payload = buildSendPayload({ channel, targetId, segments: [seg] })
      const res = await this.call(payload.action, payload.params)
      if (!oneBotOk(res)) {
        log('warn', 'onebot_send_failed', { kind: 'image', error: `retcode=${res?.retcode ?? '?'}` })
        throw new Error('onebot_image_failed')
      }
      log('info', 'onebot_send_ok', { kind: 'image', target: truncate(String(targetId ?? ''), 40), chars: 0 })
      return { data: { id: oneBotMessageId(res) }, status: 200 }
    },
    async sendRecord({ channel, targetId, file }) {
      const seg = buildRecordSegment(file)
      if (!seg) throw new Error('onebot_record_missing')
      const payload = buildSendPayload({ channel, targetId, segments: [seg] })
      const res = await this.call(payload.action, payload.params)
      if (!oneBotOk(res)) throw new Error(`retcode=${res?.retcode ?? '?'}`)
      log('info', 'onebot_send_ok', { kind: 'record', target: truncate(String(targetId ?? ''), 40), chars: 0 })
      return { data: { id: oneBotMessageId(res) }, status: 200 }
    },
  } : null
  // t66：统一发送器（onebot 模式用垫片，官方模式仍是 api）
  const sender = oneBotApi || api

  // 群发送（api.mjs 未改动，群发送在 bridge 内实现，复用同一 token/日志约定）。
  // 被动回复必须带 msg_id；主动推送的合成 id（PROACTIVE_ 开头）只能走主动 body，
  // 带 msg_id/msg_seq 会被平台判 40034024。401 强制刷新 token 后重试一次；错误信息不包含 token。
  // t32：DELETE 群消息（撤回）。错误码挂在 error.code 上交给 recall.mjs 映射。
  async function deleteGroupMessage(groupOpenid, messageId) {
    const token = await getToken({})
    const path = `/v2/groups/${encodeURIComponent(groupOpenid)}/messages/${encodeURIComponent(messageId)}`
    const res = await fetch(`${apiBase}${path}`, { method: 'DELETE', headers: { authorization: `QQBot ${token}`, accept: 'application/json' } })
    const raw = await res.text().catch(() => '')
    let data = null
    try { data = raw ? JSON.parse(raw) : null } catch { data = null }
    if (!res.ok) {
      const code = Number(data?.code)
      const error = new Error(data?.message || data?.msg || `HTTP ${res.status}`)
      error.code = Number.isFinite(code) ? code : 0
      throw error
    }
    return true
  }

  // t49：/digest 手动拉取（打开库 → pullDigest → 组文案；失败只回提示）。
  async function runDigestPullForGroup(groupOpenid) {
    try {
      const db = openDigestDb()
      const out = await pullDigest({ db, sessionKey: groupOpenid, now: Date.now(), consented: true, log })
      if (out.skipped) return { text: out.reason === 'empty' ? '暂无新内容（库存已空），等下一次入库。' : '库存里都是搬过的了，等新货。' }
      return { text: out.text }
    } catch (error) {
      log('warn', 'digest_pull_failed', { error: errorText(error) })
      return { text: '拉取失败，稍后再试。' }
    }
  }
  async function sendGroupMessage(groupOpenid, content, msgId, msgSeq) {
    // t66：onebot 模式直接走 /send_group_msg（官方 msg_id/msg_seq 不适用）
    if (oneBotApi) return oneBotApi.sendText({ channel: 'group', targetId: groupOpenid, text: content })
    // 2026-11-25：官方通道的 group_openid 必须是 32 位 HEX；OneBot 残留 key（g_<数字>）会让平台回 11321/404，
    // 命中直接跳过并告警，避免主动推送继续刷失败。
    if (/^g_\d+$/.test(String(groupOpenid ?? ''))) {
      log('warn', 'group_send_invalid_key', { groupOpenid: truncate(String(groupOpenid ?? ''), 80), msgId: truncate(String(msgId ?? ''), 60) })
      return { data: {}, status: 0, durationMs: 0, skipped: true, invalidKey: true }
    }
    if (!String(content ?? '').trim()) {
      log('warn', 'group_send_empty_skip', { groupOpenid: truncate(groupOpenid, 80), msgId: truncate(String(msgId ?? ''), 60) })
      return { data: {}, status: 0, durationMs: 0, skipped: true, empty: true }
    }
    const path = groupMessagesPath(groupOpenid)
    // t32 自撤：模型输出**首行** [撤回] / [撤回 n] → 该行不发出，撤回本群最近 n 条机器人消息；
    // 控制行后若无正文则只撤回、不再发任何消息。
    const selfRecall = parseSelfRecallLine(content)
    if (selfRecall.matched) {
      const recallResult = await recallGroupMessages({
        buffer: recallBuffer,
        groupId: groupOpenid,
        count: selfRecall.count,
        deleteFn: (messageId) => deleteGroupMessage(groupOpenid, messageId),
        delayMs: RECALL_DELAY_MS,
      })
      log('info', 'recall_attempt', { groupOpenid: truncate(groupOpenid, 80), count: selfRecall.count, trigger: 'self' })
      log('info', 'recall_done', {
        groupOpenid: truncate(groupOpenid, 80),
        requested: recallResult.requested,
        ok: recallResult.ok,
        expired: recallResult.expired,
        failedCodes: recallResult.failed.map((item) => item.code),
        trigger: 'self',
      })
      if (!String(selfRecall.rest || '').trim()) {
        return { data: {}, status: 0, durationMs: 0, skipped: true, recall: recallResult }
      }
      content = selfRecall.rest
    }
    const body = isSyntheticProactiveMsgId(msgId)
      ? buildGroupActiveMessageBody(content)
      : buildGroupMessageBody(content, msgId, msgSeq)
    let authRetried = false
    for (;;) {
      const token = await getToken({ forceRefresh: authRetried })
      const started = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 20_000)
      try {
        const response = await fetch(`${apiBase}${path}`, {
          method: 'POST',
          headers: {
            authorization: `QQBot ${token}`,
            'content-type': 'application/json',
            accept: 'application/json',
            'user-agent': 'dsh-qq-official/0.2 (+node)',
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        const raw = await response.text()
        let data = null
        if (raw) {
          try {
            data = JSON.parse(raw)
          } catch {
            data = null
          }
        }
        if (response.status === 401 && !authRetried) {
          authRetried = true
          log('warn', 'api_auth_retry', { method: 'POST', path, status: 401 })
          continue
        }
        if (!response.ok) {
          const numericCode = Number(data?.code)
          const code = Number.isFinite(numericCode) ? numericCode : null
          const message = data?.message || data?.msg || (raw ? truncate(raw, 300) : '')
          // t9 L3：主动推送撞平台权限(40034105)/频控(40034100) → 记一次抑制，24h 内该群不再主动推送；
          // 被动回复（真实 msg_id）不受影响，照旧抛错给调用方处理。
          if (isSyntheticProactiveMsgId(msgId) && code !== null && PROACTIVE_SUPPRESS_CODES.includes(code)) {
            proactiveSuppressor.note(groupOpenid, code)
          }
          throw new ApiError(
            `QQ API POST ${path} 失败（HTTP ${response.status}${code !== null ? `, code=${code}` : ''}）：${message || '无错误信息'}`,
            { status: response.status, code, method: 'POST', path, details: message ? truncate(message, 300) : '' },
          )
        }
        if (data === null && raw) {
          throw new ApiError(`QQ API POST ${path} 返回了非 JSON 内容（HTTP ${response.status}）`, {
            status: response.status,
            method: 'POST',
            path,
            details: truncate(raw, 300),
          })
        }
        const result = { data: data ?? {}, status: response.status, durationMs: Date.now() - started }
        log('info', 'api_send_group', {

          groupOpenid: truncate(groupOpenid, 80),
          hasMsgId: Boolean(body.msg_id),
          msgChars: countChars(body.content),
          status: result.status,
          durationMs: result.durationMs,
          apiMessageId: result.data?.id ?? null,
        })
        // t32：记入撤回缓冲（每群最近 50 条；2 分钟内可撤）。
        if (result.data?.id) recallBuffer.record({ groupId: groupOpenid, msgId: result.data.id, ts: Date.now(), kind: 'text' })
        return { ...result, request: { method: 'POST', path, body } }
      } catch (error) {
        if (error instanceof ApiError) throw error
        if (error?.name === 'AbortError') {
          throw new ApiError(`QQ API POST ${path} 超时（20000ms）`, { method: 'POST', path })
        }
        throw new ApiError(`QQ API POST ${path} 网络错误：${error?.message || String(error)}`, {
          method: 'POST',
          path,
        })
      } finally {
        clearTimeout(timer)
      }
    }
  }

  // -------------------------------------------------------------------------
  // v0.2.4 人声合成（MiMo TTS）→ QQ 语音消息
  //   1) synthesizeSpeech() 内存里拿 mp3 字节（不落盘）
  //   2) POST /v2/users|groups/{id}/files {file_type:3, file_data(base64)} 换 file_info
  //   3) POST .../messages {msg_type:7, media:{file_info}, msg_id, msg_seq} 被动回复
  //      msg_id 缺失时退回 srv_send_msg=true 直发（主动消息，占主动频次）
  //   任意一步失败只记 warn，绝不抛给调用方（文字回复已经发出）。
  // -------------------------------------------------------------------------
  async function postQQJson(path, body) {
    let authRetried = false
    for (;;) {
      const token = await getToken({ forceRefresh: authRetried })
      const started = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 30_000)
      try {
        const response = await fetch(`${apiBase}${path}`, {
          method: 'POST',
          headers: {
            authorization: `QQBot ${token}`,
            'content-type': 'application/json',
            accept: 'application/json',
            'user-agent': 'dsh-qq-official/0.2 (+node)',
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        const raw = await response.text()
        let data = null
        if (raw) {
          try {
            data = JSON.parse(raw)
          } catch {
            data = null
          }
        }
        if (response.status === 401 && !authRetried) {
          authRetried = true
          log('warn', 'api_auth_retry', { method: 'POST', path, status: 401 })
          continue
        }
        if (!response.ok) {
          const numericCode = Number(data?.code)
          const code = Number.isFinite(numericCode) ? numericCode : null
          const message = data?.message || data?.msg || (raw ? truncate(raw, 300) : '')
          throw new ApiError(
            `QQ API POST ${path} 失败（HTTP ${response.status}${code !== null ? `, code=${code}` : ''}）：${message || '无错误信息'}`,
            { status: response.status, code, method: 'POST', path, details: message ? truncate(message, 300) : '' },
          )
        }
        if (data === null && raw) {
          throw new ApiError(`QQ API POST ${path} 返回了非 JSON 内容（HTTP ${response.status}）`, {
            status: response.status,
            method: 'POST',
            path,
            details: truncate(raw, 300),
          })
        }
        return { data: data ?? {}, status: response.status, durationMs: Date.now() - started }
      } catch (error) {
        if (error instanceof ApiError) throw error
        if (error?.name === 'AbortError') {
          throw new ApiError(`QQ API POST ${path} 超时（30000ms）`, { method: 'POST', path })
        }
        throw new ApiError(`QQ API POST ${path} 网络错误：${error?.message || String(error)}`, {
          method: 'POST',
          path,
        })
      } finally {
        clearTimeout(timer)
      }
    }
  }

  function voiceFilesPath({ channel, targetId }) {
    return channel === 'group'
      ? `/v2/groups/${encodeURIComponent(targetId)}/files`
      : `/v2/users/${encodeURIComponent(targetId)}/files`
  }

  // 上传语音文件（file_type=3）。二进制走 file_data(base64)，单次 <5MB 足够（mp3 语音通常几十 KB）。
  async function uploadVoiceFile({ channel, targetId, bytes, format = 'mp3', srvSendMsg = false }) {
    const body = {
      file_type: QQ_FILE_TYPE_VOICE,
      file_name: `voice.${format || 'mp3'}`,
      file_data: Buffer.from(bytes).toString('base64'),
      srv_send_msg: srvSendMsg === true,
    }
    const result = await postQQJson(voiceFilesPath({ channel, targetId }), body)
    return {
      status: result.status,
      durationMs: result.durationMs,
      fileInfo: String(result.data?.file_info ?? ''),
      messageId: result.data?.id ?? null,
      ttl: result.data?.ttl ?? null,
    }
  }

  async function sendVoiceMedia({ channel, targetId, fileInfo, msgId, msgSeq }) {
    const path = channel === 'group'
      ? groupMessagesPath(targetId)
      : `/v2/users/${encodeURIComponent(targetId)}/messages`
    const body = { msg_type: 7, media: { file_info: fileInfo } }
    // 主动消息（合成 PROACTIVE_ id）不得带 msg_id/msg_seq，否则 40034024。
    if (!isSyntheticProactiveMsgId(msgId)) {
      if (msgId) body.msg_id = String(msgId)
      if (Number.isInteger(msgSeq) && msgSeq > 0) body.msg_seq = msgSeq
    }
    const result = await postQQJson(path, body)
    return { status: result.status, durationMs: result.durationMs, messageId: result.data?.id ?? null }
  }

  // t46 搬屎图片出站：file_type=1 上传（复用 baishi uploadDigestImagePayload，base64 直传）
  // → msg_type=7 富媒体发送（被动窗口，与文字推送同 msg_id、msg_seq 递增）。
  // 失败上抛给 tryDigestPush 调用方（其内部逐张 catch → imagesFailed），推送文本已发出且零链接。
// t63：模型自决发表情包（[STICKER]标签 → 出站一张；失败只 warn，不影响文字）
async function sendStickerAuto({ channel, targetId, msgId, tag, log }) {
  try {
    const db = getStickerDb()
    let row = null
    try { row = (searchStickers(tag, { db, limit: 5 }) || [])[0] || null } catch { /* 忽略 */ }
    if (!row) { try { row = pickStickerByTagScan(tag, { db }) } catch { /* 忽略 */ } }
    if (!row) { try { row = randomSticker({ db }) } catch { /* 忽略 */ } }
    const filePath = row && (row.file_path || row.path)
    if (!filePath) {
      log('warn', 'sticker_auto_send_failed', { tag, error: 'no_sticker_file' })
      return null
    }
    await sendDigestImage({ channel, targetId, filePath, msgId, msgSeq: nextSeqForMsgId(msgId) })
    log('info', 'sticker_auto_sent', { id: row.id ?? null, tag })
    return row
  } catch (error) {
    log('warn', 'sticker_auto_send_failed', { tag, error: errorText(error) })
    return null
  }
}

  // t64：收到新表情包后自动打标签（VL 生成 2-4 个中文短词）→ setStickerTag 落库并补向量。
  async function autoTagSticker({ id, filePath, requestId, log }) {
    try {
      if (!id || !filePath || !existsSync(filePath)) { log('info', 'sticker_auto_tag_skip', { id, reason: 'no_file' }); return }
      const st = statSync(filePath)
      if (!st.size || st.size > 4 * 1024 * 1024) { log('info', 'sticker_auto_tag_skip', { id, reason: 'size' }); return }
      const buf = readFileSync(filePath)
      const ext = String(filePath.split('.').pop() || 'png').toLowerCase()
      const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
        : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/png'
      const dataUrl = `data:${mime};base64,${buf.toString('base64')}`
      const vision = resolveVisionConfig(currentSource)
      const key = loadCloudKey(currentSource)?.key
      if (!key) { log('info', 'sticker_auto_tag_skip', { id, reason: 'no_key' }); return }
      const res = await requestVisionModel({
        url: `${String(vision.baseURL || 'https://api.deepseek.com/v1').replace(/\/$/, '')}/chat/completions`,
        apiKey: key,
        model: vision.model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '给这张表情包打标签：2-4个中文短词，写情绪/梗/画面，每个≤6字，只用空格分隔，不要标点，不要解释。' },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        }],
        maxTokens: 40,
        timeoutMs: 20000,
        temperature: 0.2,
        requestId,
        imageCount: 1,
        imageBytes: buf.length,
        log,
      })
      const raw = String(res?.content ?? res?.choices?.[0]?.message?.content ?? '').trim()
      const tags = raw.replace(/[^\u4e00-\u9fa5A-Za-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 4).join(' ')
      if (!tags || tags.length > 40) return
      setStickerTag(id, tags)
      log('info', 'sticker_auto_tag', { id, tag: tags })
    } catch (error) {
      log('warn', 'sticker_auto_tag_failed', { id, error: errorText(error) })
    }
  }

  async function sendDigestImage({ channel, targetId, filePath, msgId, msgSeq }) {
    // t66：onebot 模式图片走 image 段（base64://）
    if (oneBotApi) return oneBotApi.sendImage({ channel: channel === 'group' ? 'group' : 'private', targetId, filePath })
    const payload = uploadDigestImagePayload(filePath)
    const up = await postQQJson(voiceFilesPath({ channel, targetId }), {
      file_type: payload.fileType, // 1=图片
      file_name: payload.name,
      file_data: payload.fileData,
      srv_send_msg: false,
    })
    const fileInfo = String(up.data?.file_info ?? '')
    if (!fileInfo) throw new Error('digest image upload 缺 file_info')
    const messagesPath = channel === 'group'
      ? groupMessagesPath(targetId)
      : `/v2/users/${encodeURIComponent(targetId)}/messages`
    const body = { msg_type: 7, media: { file_info: fileInfo } }
    // 主动消息（合成 PROACTIVE_ id）不得带 msg_id/msg_seq，否则 40034024。
    if (!isSyntheticProactiveMsgId(msgId)) {
      if (msgId) body.msg_id = String(msgId)
      if (Number.isInteger(msgSeq) && msgSeq > 0) body.msg_seq = msgSeq
    }
    const sent = await postQQJson(messagesPath, body)
    return { status: sent.status, messageId: sent.data?.id ?? null }
  }

  // v0.3.8：语音模式下是否也发文字。
  //   显式 /voice text on|off（pref.textSet=true）优先；否则跟 config.tts.onlyVoice：
  //   onlyVoice=true（官方配置）→ 只发语音；false（旧配置/测试）→ 旧行为（文字+语音）。
  function resolveVoiceTextMode({ config = ttsConfig, pref = null } = {}) {
    const explicit = pref && typeof pref.text === 'boolean' && pref.textSet !== false ? pref.text : null
    const onlyVoice = config?.onlyVoice !== false
    const textAlso = explicit === null ? !onlyVoice : explicit
    return { onlyVoice, textAlso, explicit }
  }

  // 语音资格判定：总开关 → 本人开关 → 今日条数 → 文本净化截断。
  // t18 B2：总开关（config.voice.tts.enabled / config.tts.enabled）关闭时**在这里就返回**——
  // 不读 pref/quota、不探测本地引擎（不 ping 8092、不尝试拉起 cosyvoice），直接文字回复。
  function planVoiceReply({ userOpenid, replyText, channel }) {
    const enabled = resolveTtsEnabled(currentSource)
    if (!enabled) return { action: 'skip', reason: 'disabled' }
    const key = String(userOpenid ?? '').trim()
    let pref = { enabled: false, voice: '' }
    try {
      pref = ttsPrefs.snapshot(key)
    } catch {
      pref = { enabled: false, voice: '' }
    }
    let quota = null
    try {
      quota = ttsQuota.info(key, ttsConfig.perUserDaily)
    } catch {
      quota = null
    }
    const decision = planVoiceReplyDecision({
      enabled,
      userOpenid: key,
      pref,
      quota,
      replyText,
      channel,
      config: ttsConfig,
    })
    if (decision.reason === 'quota' && key) {
      let notice = ''
      try {
        // 超限每天只提示一次；返回 true 表示本次该提示。
        notice = ttsQuota.markWarned(key)
          ? `（今日语音 ${quota.used}/${quota.limit} 条已用完，本条只发文字）`
          : ''
      } catch {
        notice = ''
      }
      return { ...decision, notice }
    }
    return decision
  }

  // 生成并发送语音；任何失败只 warn，返回 {sent:false}。
  async function deliverVoiceReply(plan, { targetId, msgId, seq }) {
    if (!plan || plan.action !== 'send') return { sent: false, reason: plan?.reason || 'no_plan' }
    const started = Date.now()
    try {
      const keyInfo = loadTtsKey(currentSource)
      const synth = await synthesizeSpeech({
        apiKey: keyInfo.key,
        config: { ...ttsConfig, voice: plan.voice || ttsConfig.voice },
        text: plan.speech.text,
      })
      let sent
      // 主动消息（合成 PROACTIVE_ id）不是被动凭据：不能塞 msg_id/msg_seq，直接走 srv_send_msg 上传。
      if (msgId && !isSyntheticProactiveMsgId(msgId)) {
        const upload = await uploadVoiceFile({
          channel: plan.channel,
          targetId,
          bytes: synth.bytes,
          format: synth.format,
        })
        if (!upload.fileInfo) throw new TtsError('QQ 上传语音未返回 file_info', { stage: 'upload' })
        // v0.2.7：群/私聊都用调用方给的 msg_seq（分句后同一 msg_id 会有多条回复，
        // 平台要求不同 seq，否则 40054005 去重失败）；没给就私聊沿用旧计数、群保持默认。
        const msgSeq = Number.isInteger(seq) && seq > 0
          ? seq
          : (plan.channel === 'c2c' ? nextMsgSeq(plan.key) : undefined)
        sent = await sendVoiceMedia({
          channel: plan.channel,
          targetId,
          fileInfo: upload.fileInfo,
          msgId,
          msgSeq,
        })
      } else {
        // 没有 msg_id：只能走主动消息（srv_send_msg=true），会占主动消息频次。
        const upload = await uploadVoiceFile({
          channel: plan.channel,
          targetId,
          bytes: synth.bytes,
          format: synth.format,
          srvSendMsg: true,
        })
        sent = { status: upload.status, messageId: upload.messageId }
      }
      let quota = null
      try {
        quota = ttsQuota.consume(plan.key)
      } catch {
        quota = null
      }
      log('info', 'tts_sent', {
        channel: plan.channel,
        user: truncate(plan.key, 48),
        target: truncate(targetId, 80),
        model: synth.model,
        voice: synth.voice,
        format: synth.format,
        requestChars: synth.requestChars,
        audioBytes: synth.bytes.length,
        synthMs: synth.ms,
        status: sent.status,
        msgId: sent.messageId,
        totalMs: Date.now() - started,
        quotaUsed: quota?.used ?? null,
        quotaLimit: ttsConfig.perUserDaily,
      })
      // v0.3.8：把引擎/字节/耗时带回给调用方，语音模式日志 tts_voice_only 用。
      return {
        sent: true,
        ...sent,
        engine: synth.engine || 'unknown',
        bytes: synth.bytes?.length || 0,
        chars: countChars(plan.speech.text),
        synthMs: synth.ms ?? (Date.now() - started),
      }
    } catch (error) {
      log('warn', 'tts_failed', {
        channel: plan.channel,
        user: truncate(plan.key, 48),
        target: truncate(targetId, 80),
        stage: error?.stage || 'unknown',
        status: Number(error?.status) || null,
        requestChars: plan.speech?.text ? countChars(plan.speech.text) : 0,
        ms: Date.now() - started,
        error: truncate(errorText(error), 240),
      })
      // v0.3.8：三引擎全失败时把逐级 engine 带回给 tts_voice_only 日志。
      const attempts = Array.isArray(error?.attempts) ? error.attempts : []
      return {
        sent: false,
        reason: 'error',
        attempts,
        engine: attempts.length ? attempts.map((item) => item.engine).join('→') : 'none',
      }
    }
  }

  // /voice 依赖：状态文本 / 音色表 / 本人开关。
  function ttsStatusTextFor(userOpenid) {
    const key = String(userOpenid ?? '').trim()
    let pref = { enabled: false, voice: '' }
    let quota = null
    try {
      pref = ttsPrefs.snapshot(key)
    } catch {
      pref = { enabled: false, voice: '' }
    }
    try {
      quota = ttsQuota.info(key, ttsConfig.perUserDaily)
    } catch {
      quota = null
    }
    return formatTtsStatus({
      config: { ...ttsConfig, voice: pref.voice || ttsConfig.voice },
      pref,
      quota,
    })
  }

  function ttsSetEnabledFor(userOpenid, enabled) {
    const ok = ttsPrefs.setEnabled(userOpenid, enabled === true)
    log('info', 'tts_pref_set', {
      openid: truncate(userOpenid, 48),
      enabled: enabled === true,
      saved: ok,
    })
    return ok
  }

  // v0.3.8：/voice text on|off —— 语音模式下是否也发文字（写 state\tts-settings.json）。
  function ttsSetTextFor(userOpenid, text) {
    const ok = ttsPrefs.setText(userOpenid, text === true)
    log('info', 'tts_text_pref_set', {
      openid: truncate(userOpenid, 48),
      text: text === true,
      saved: ok,
    })
    return ok
  }

  // -------------------------------------------------------------------------
  // v0.2.7 infinity：/infinity status 文本 + owner 开关（仅联网 API）
  // v0.3.4：+ 向量触发（mode/threshold/anchors/向量服务状态）+ 冷却/阈值/模式/锚点前端可调
  // -------------------------------------------------------------------------
  function infinityStatusText(ctx = {}) {
    const active = currentActiveRoutes()
    const on = infinityEnabledNow()
    const activeNow = infinityActiveNow(active.presetKey)
    return formatInfinityStatus({
      enabled: on,
      route: active.presetKey,
      config: infinityConfig,
      turns: activeNow ? Infinity : resolveContextTurns(currentSource, runtime),
      budget: resolveBudgetForRoute(currentSource, active.presetKey),
      memory: {
        total: groupMemory.total(),
        groups: groupMemory.groups.size,
        limit: infinityConfig.memoryPerGroup,
      },
      platform: infinityConfig.platform,
      vectorHealth: infinityScorer.health(),
      // v0.3.5：活跃态（群内看本群剩余秒数；私聊/未进入显示 on/off）。
      activeState: activeState.snapshot(ctx?.groupOpenid),
    })
  }

  // 模式切到 vector/hybrid（或锚点变动）后补一次批量 embed；失败只记 warn，主链路自动回退关键词。
  function warmupVectorIfNeeded(reason = 'config_change') {
    if (infinityConfig.mode === 'keyword' || testMode) return
    const started = Date.now()
    infinityScorer.warmup().then((result) => {
      log(result.ok ? 'info' : 'warn', result.ok ? 'infinity_vector_ready' : 'infinity_vector_fallback', {
        reason,
        mode: infinityConfig.mode,
        anchors: result.count ?? 0,
        ms: result.ms ?? (Date.now() - started),
        threshold: infinityConfig.vector.threshold,
        error: result.ok ? undefined : truncate(result.error || '', 120),
      })
    }).catch((error) => {
      log('warn', 'infinity_vector_fallback', { reason, error: truncate(errorText(error), 120) })
    })
  }

  function saveInfinityTuning() {
    runtime.updatedAt = new Date().toISOString()
    return saveRuntimeState(runtime)
  }

  /** /infinity cooldown <每群每分钟> <同成员秒>：校验 → 写 runtime.infinityTuning → 立即生效。 */
  function setInfinityCooldown(perGroupPerMinuteRaw, memberCooldownSecRaw) {
    const checked = validateInfinityCooldown(perGroupPerMinuteRaw, memberCooldownSecRaw)
    if (!checked.ok) {
      log('warn', 'infinity_tuning_rejected', { field: 'cooldown', reason: truncate(checked.error, 160) })
      return { ok: false, reason: checked.error }
    }
    runtime.infinityTuning = {
      ...runtime.infinityTuning,
      perGroupPerMinute: checked.perGroupPerMinute,
      memberCooldownMs: checked.memberCooldownMs,
    }
    const saved = saveInfinityTuning()
    const before = { perGroupPerMinute: infinityConfig.perGroupPerMinute, memberCooldownMs: infinityConfig.memberCooldownMs }
    rebuildInfinityConfig()
    freeSpeakGate.reset()
    log('info', 'infinity_tuning', {
      field: 'cooldown',
      beforePerGroupPerMinute: before.perGroupPerMinute,
      beforeMemberCooldownMs: before.memberCooldownMs,
      perGroupPerMinute: checked.perGroupPerMinute,
      memberCooldownMs: checked.memberCooldownMs,
      saved,
    })
    return {
      ok: true,
      saved,
      perGroupPerMinute: checked.perGroupPerMinute,
      memberCooldownSec: checked.memberCooldownSec,
    }
  }

  /** /infinity threshold <0.3-0.9>。 */
  function setInfinityThreshold(raw) {
    const checked = validateInfinityThreshold(raw)
    if (!checked.ok) {
      log('warn', 'infinity_tuning_rejected', { field: 'threshold', reason: truncate(checked.error, 160) })
      return { ok: false, reason: checked.error }
    }
    const before = infinityConfig.vector.threshold
    runtime.infinityTuning = { ...runtime.infinityTuning, threshold: checked.threshold }
    const saved = saveInfinityTuning()
    rebuildInfinityConfig()
    log('info', 'infinity_tuning', { field: 'threshold', before, threshold: checked.threshold, saved })
    return { ok: true, saved, threshold: checked.threshold }
  }

  /** /infinity mode vector|keyword|hybrid。 */
  function setInfinityMode(raw) {
    const checked = validateInfinityMode(raw)
    if (!checked.ok) {
      log('warn', 'infinity_tuning_rejected', { field: 'mode', reason: truncate(checked.error, 160) })
      return { ok: false, reason: checked.error }
    }
    const before = infinityConfig.mode
    runtime.infinityTuning = { ...runtime.infinityTuning, mode: checked.mode }
    const saved = saveInfinityTuning()
    rebuildInfinityConfig()
    warmupVectorIfNeeded(`mode:${checked.mode}`)
    log('info', 'infinity_tuning', { field: 'mode', before, mode: checked.mode, saved })
    return { ok: true, saved, mode: checked.mode }
  }

  /** v0.3.5：/infinity active <窗口秒 10-3600> <活跃阈值 0.2-0.9 且 < 基础阈值>。 */
  function setInfinityActive(windowRaw, thresholdRaw) {
    const checkedWindow = validateInfinityActiveWindow(windowRaw)
    if (!checkedWindow.ok) {
      log('warn', 'infinity_tuning_rejected', { field: 'active_window', reason: truncate(checkedWindow.error, 160) })
      return { ok: false, reason: checkedWindow.error }
    }
    const checkedThreshold = validateInfinityActiveThreshold(thresholdRaw, infinityConfig.vector.threshold)
    if (!checkedThreshold.ok) {
      log('warn', 'infinity_tuning_rejected', { field: 'active_threshold', reason: truncate(checkedThreshold.error, 160) })
      return { ok: false, reason: checkedThreshold.error }
    }
    const before = { ...infinityConfig.active }
    runtime.infinityTuning = {
      ...runtime.infinityTuning,
      active: {
        ...(isObject(runtime.infinityTuning?.active) ? runtime.infinityTuning.active : {}),
        enabled: true,
        windowMs: checkedWindow.windowMs,
        threshold: checkedThreshold.threshold,
      },
    }
    const saved = saveInfinityTuning()
    rebuildInfinityConfig()
    activeState.reset()
    log('info', 'infinity_tuning', {
      field: 'active',
      enabled: true,
      beforeWindowMs: before.windowMs,
      beforeThreshold: before.threshold,
      windowMs: checkedWindow.windowMs,
      threshold: checkedThreshold.threshold,
      baseThreshold: checkedThreshold.baseThreshold,
      saved,
    })
    return {
      ok: true,
      saved,
      enabled: true,
      windowSec: checkedWindow.windowSec,
      windowMs: checkedWindow.windowMs,
      threshold: checkedThreshold.threshold,
      baseThreshold: checkedThreshold.baseThreshold,
    }
  }

  /** v0.3.5：/infinity active off（基础阈值不变，向量命中不再降阈值）。 */
  function setInfinityActiveOff() {
    const before = { ...infinityConfig.active }
    runtime.infinityTuning = {
      ...runtime.infinityTuning,
      active: {
        ...(isObject(runtime.infinityTuning?.active) ? runtime.infinityTuning.active : {}),
        enabled: false,
      },
    }
    const saved = saveInfinityTuning()
    rebuildInfinityConfig()
    activeState.reset()
    log('info', 'infinity_tuning', { field: 'active', enabled: false, beforeEnabled: before.enabled, saved })
    return {
      ok: true,
      saved,
      enabled: false,
      threshold: infinityConfig.active.threshold,
      baseThreshold: infinityConfig.vector.threshold,
    }
  }

  /** /infinity anchors list：返回当前锚点文本（不含拼音/正文，纯配置）。 */
  function infinityAnchorsListText() {
    const anchors = Array.isArray(infinityConfig.vector?.anchors) ? infinityConfig.vector.anchors : []
    const health = infinityScorer.health()
    const lines = [`锚点共 ${anchors.length} 个（mode=${infinityConfig.mode}｜threshold=${infinityConfig.vector.threshold}｜向量服务=${health.state === 'up' ? 'up' : 'down'}）`]
    anchors.slice(0, 50).forEach((text, index) => lines.push(`${index + 1}. ${text}`))
    if (anchors.length > 50) lines.push(`…（仅显示前 50 个）`)
    lines.push('用法：/infinity anchors add <文本>｜/infinity anchors del <序号>｜/infinity anchors list')
    return lines.join('\n')
  }

  /** /infinity anchors add <文本>：写 state\infinity-anchors.json → 立即生效（重算向量）。 */
  function infinityAnchorsAdd(raw) {
    const result = addInfinityAnchor(infinityConfig.vector?.anchors, raw)
    if (!result.ok) return { ok: false, reason: result.reason }
    const before = Array.isArray(infinityConfig.vector?.anchors) ? infinityConfig.vector.anchors.length : 0
    infinityAnchors = [...result.anchors]
    const saved = saveInfinityAnchors(infinityAnchors)
    rebuildInfinityConfig()
    warmupVectorIfNeeded('anchors_add')
    log('info', 'infinity_anchors_change', { action: 'add', index: result.index, before, after: result.anchors.length, chars: result.text.length, saved })
    return { ok: true, saved, index: result.index, count: result.anchors.length, text: result.text }
  }

  /** /infinity anchors del <序号>：序号 1 基；删空时回退到 config 锚点并提醒。 */
  function infinityAnchorsDel(indexRaw) {
    const result = delInfinityAnchor(infinityConfig.vector?.anchors, indexRaw)
    if (!result.ok) return { ok: false, reason: result.reason }
    infinityAnchors = [...result.anchors]
    const saved = saveInfinityAnchors(infinityAnchors)
    rebuildInfinityConfig()
    warmupVectorIfNeeded('anchors_del')
    log('info', 'infinity_anchors_change', { action: 'del', index: result.index, removedChars: result.removed.length, after: result.anchors.length, saved })
    return { ok: true, saved, index: result.index, removed: result.removed, count: result.anchors.length }
  }

  function setInfinityEnabled(enabled) {
    const active = currentActiveRoutes()
    if (enabled === true && !isCloudRoute(active.presetKey)) {
      log('warn', 'infinity_rejected', {
        reason: 'route_not_cloud',
        route: active.presetKey,
      })
      return {
        ok: false,
        reason: `当前 route=${active.presetKey}；infinity 只在联网 API（cloud）下启用，先 /model cloud 再开`,
      }
    }
    runtime.infinity = enabled === true
    runtime.updatedAt = new Date().toISOString()
    const saved = saveRuntimeState(runtime)
    if (!saved) log('warn', 'runtime_save_failed', {})
    if (enabled === true) warmupVectorIfNeeded('infinity_on')
    log('info', 'infinity_toggle', {
      enabled: enabled === true,
      route: active.presetKey,
      saved,
      memoryPerGroup: infinityConfig.memoryPerGroup,
      p: infinityConfig.p,
      mode: infinityConfig.mode,
      threshold: infinityConfig.vector.threshold,
      anchors: Array.isArray(infinityConfig.vector?.anchors) ? infinityConfig.vector.anchors.length : 0,
      platformFullMessage: infinityConfig.platform.groupFullMessage === true,
    })
    return { ok: true, enabled: enabled === true, saved }
  }

  // -------------------------------------------------------------------------
  // v0.2.7 拟人化发送：分句逐条 + 每段语音 + msg_seq 递增 + 首条失败回落整段
  //   - 分句/去句号由 chatstyle.mjs 纯函数决定（仅 route=cloud 生效）；
  //   - 同一 msg_id 的每条消息（含语音）都取自己的 msg_seq（平台不允许重复 seq）；
  //   - 段间 300~800ms 随机间隔（像真人打字）；
  //   - 首条失败 → 退回整段单条；其余段失败只记 warn，已发出的不追回。
  // -------------------------------------------------------------------------
  const sleep = (ms) => new Promise((done) => setTimeout(done, Math.max(0, Math.floor(Number(ms) || 0))))

  function nextSeqForMsgId(msgId) {
    const key = String(msgId ?? '').trim()
    if (!key) return 1
    const next = (msgSeqByMsgId.get(key) || 0) + 1
    msgSeqByMsgId.set(key, next >= 1_000_000_000 ? 1 : next)
    return next
  }

  async function sendTextOnce({ channel, targetId, msgId, text, seq }) {
    if (channel === 'group') {
      const sent = await sendGroupMessage(targetId, text, msgId, seq)
      return { status: sent.status, messageId: sent.data?.id ?? null, seq }
    }
    const sent = await sender.sendC2C(targetId, text, msgId, seq)
    return { status: sent.status, messageId: sent.data?.id ?? null, seq }
  }

  async function deliverReplyParts({
    channel,
    targetId,
    userOpenid,
    msgId,
    text,
    routeKey,
    requestId,
    voiceEnabled = false,
  }) {
    // 2026-11-09：发送前清洗思考过程/伪工具调用/内部标记，避免偶发泄漏到正文。
    text = sanitizeReply(text)
    const plan = planSplitReply({ text, config: replySplitConfig, route: routeKey })
    // v0.3.0：marker 模式下 single = 去标记/去句尾句号的整段原文；punct 模式 = 原文（旧行为）。
    const singleText = plan.single || text
    const fallbackText = singleText || text
    let parts = plan.parts.length > 0 ? plan.parts : [singleText]
    // v0.3.8：语音模式默认只发语音（tts.onlyVoice=true 且 /voice text 未显式 on）。
    //   只发语音时每段只占 1 条被动回复，段数上限回到 5；文字+语音仍是 2 段。
    let voicePref = { enabled: false, text: false, textSet: false }
    try {
      voicePref = ttsPrefs.snapshot(userOpenid)
    } catch {
      voicePref = { enabled: false, text: false, textSet: false }
    }
    const voiceMode = resolveVoiceTextMode({ config: ttsConfig, pref: voicePref })
    const voiceOnly = voiceEnabled === true && voiceMode.textAlso === false
    // 平台硬限制：同一个 msg_id 最多被动回复 5 次（文档「每个消息最多回复 5 次」，
    // 超了会 40034128/40054005）。语音是一段一条富媒体消息，也会占这个额度：
    //   - 纯文字 / 只发语音：最多 5 段；
    //   - 文字+语音：最多 2 段（2 条文字 + 2 条语音 = 4 条，留 1 条余量）。
    const maxPartsByPlatform = voiceEnabled && voiceMode.textAlso ? 2 : MAX_PASSIVE_REPLIES_PER_MSG
    if (parts.length > maxPartsByPlatform) {
      log('warn', 'split_parts_capped', {
        requestId,
        channel,
        planned: parts.length,
        capped: maxPartsByPlatform,
        reason: voiceEnabled ? (voiceOnly ? 'passive_reply_limit_voice_only' : 'passive_reply_limit_with_voice') : 'passive_reply_limit',
      })
      parts = [
        ...parts.slice(0, maxPartsByPlatform - 1),
        parts.slice(maxPartsByPlatform - 1).join(''),
      ]
    }
    // v0.3.0：断句决策日志（只在 replySplit 对当前 route 生效时记，local/kb/raw 不刷屏）。
    if (splitEnabledFor(replySplitConfig, routeKey)) {
      log('info', 'reply_split', {
        requestId,
        channel,
        route: routeKey,
        mode: plan.mode,
        marker: plan.mode === 'punct' ? '' : `${replySplitConfig.markerOpen}${replySplitConfig.markerClose}`,
        hit: plan.usedMarker === true,
        parts: parts.length,
        chars: countChars(text),
      })
    }
    const result = {
      parts,
      sent: [],
      sentCount: 0,
      fallback: false,
      voiceSent: 0,
      voiceFailed: 0,
      delays: [],
    }
    let voiceAttempts = 0
    // t52：按字数模拟打字间隔（只作用于文本 part；语音/图片不等待）。
    const typingCfg = process.env.QQBOT_SELFTEST_EVENTS ? { enabled: false } : resolveTypingConfig({ replySplit: replySplitConfig })
    const typingWait = async (partText, index) => {
      try {
        const ms = typingDelayForPart(partText, typingCfg)
        if (ms > 0) {
          log('info', 'typing_delay', { requestId, channel, ms, chars: countChars(partText), part: index })
          await sleep(ms)
        }
      } catch (error) {
        log('warn', 'typing_delay_failed', { requestId, error: errorText(error) })
      }
    }
    const sendVoiceFor = async (segmentText) => {
      if (!voiceEnabled) return { sent: false, reason: 'voice-disabled' }
      // 语音也计入同一 msg_id 的被动回复次数；额度用完就只发文字（该段降级）。
      // 只发语音时每段只有 1 条消息，已发条数 = result.sent.length；文字+语音时按计划段数算。
      const usedReplies = (voiceOnly ? result.sent.length : parts.length) + voiceAttempts
      if (usedReplies >= MAX_PASSIVE_REPLIES_PER_MSG) {
        log('warn', 'tts_segment_skipped', {
          requestId,
          channel,
          reason: 'passive_reply_limit',
          usedReplies,
          limit: MAX_PASSIVE_REPLIES_PER_MSG,
          segmentChars: countChars(segmentText),
        })
        return { sent: false, reason: 'passive_reply_limit' }
      }
      voiceAttempts += 1
      const voicePlan = planVoiceReply({
        userOpenid,
        replyText: segmentText,
        channel,
      })
      if (voicePlan.action !== 'send') {
        // t18 B2：总开关关闭时用独立事件名 tts_skipped reason=disabled（区别于按人/配额跳过）。
        if (voicePlan.reason === 'disabled') {
          log('info', 'tts_skipped', {
            requestId,
            channel,
            reason: 'disabled',
            segmentChars: countChars(segmentText),
          })
        } else {
          log('info', 'tts_segment_skipped', {
            requestId,
            channel,
            reason: voicePlan.reason,
            segmentChars: countChars(segmentText),
          })
        }
        return { sent: false, reason: voicePlan.reason, notice: voicePlan.notice || '' }
      }
      const startedVoice = Date.now()
      const delivered = await deliverVoiceReply(voicePlan, {
        targetId,
        msgId,
        seq: nextSeqForMsgId(msgId),
      })
      if (delivered.sent) result.voiceSent += 1
      else result.voiceFailed += 1
      return {
        ...delivered,
        reason: delivered.sent ? '' : 'tts-failed',
        chars: countChars(segmentText),
        ms: delivered.synthMs || (Date.now() - startedVoice),
      }
    }

    // 语音模式只发语音时，voice 失败（三引擎全挂）才发文字；绝不静默失声。
    const logVoiceOnly = (fields) => log('info', 'tts_voice_only', { requestId, channel, ...fields })

    for (let i = 0; i < parts.length; i += 1) {
      if (voiceOnly) {
        const voice = await sendVoiceFor(parts[i])
        if (voice.sent) {
          result.sent.push({ index: i, seq: voice.seq, status: voice.status, chars: voice.chars, voice: true })
          result.sentCount += 1
          logVoiceOnly({
            engine: voice.engine || 'unknown',
            chars: voice.chars || 0,
            bytes: voice.bytes || 0,
            fellBackToText: false,
            ms: voice.ms || 0,
            index: i,
            parts: parts.length,
          })
          if (i < parts.length - 1) {
            const waitMs = splitDelayMs(replySplitConfig)
            result.delays.push(waitMs)
            await sleep(waitMs)
          }
          continue
        }
        // 降级：该段改发文字（带 quota/失败提示）。仍然遵守 msg_seq 递增与首条失败整段回落。
        const fallbackContent = voice.notice ? `${parts[i]}\n${voice.notice}` : parts[i]
        await typingWait(fallbackContent, i)
        const seq = nextSeqForMsgId(msgId)
        try {
          const sent = await sendTextOnce({ channel, targetId, msgId, text: fallbackContent, seq })
          result.sent.push({ index: i, seq, status: sent.status, chars: countChars(fallbackContent), textFallback: true })
          result.sentCount += 1
          logVoiceOnly({
            engine: voice.engine || 'none',
            chars: voice.chars || 0,
            bytes: 0,
            fellBackToText: true,
            ms: voice.ms || 0,
            reason: voice.reason || 'tts-failed',
            index: i,
            parts: parts.length,
          })
        } catch (error) {
          if (parts.length === 1) throw error
          // t9 L2：主动消息（合成 PROACTIVE_ id）不做「整段再发一次」回落——那会把一次失败变成两次主动请求。
          if (i === 0 && !isSyntheticProactiveMsgId(msgId)) {
            const fallbackSeq = nextSeqForMsgId(msgId)
            const sent = await sendTextOnce({ channel, targetId, msgId, text: fallbackText, seq: fallbackSeq })
            result.fallback = true
            result.sentCount = 1
            result.sent = [{ index: 0, seq: fallbackSeq, status: sent.status, chars: countChars(fallbackText), fallback: true }]
            log('warn', 'split_fallback_single', {
              requestId,
              channel,
              parts: parts.length,
              chars: countChars(fallbackText),
              reason: errorText(error),
            })
            return result
          }
          log('warn', 'split_part_failed', {
            requestId,
            channel,
            index: i,
            seq,
            chars: countChars(fallbackContent),
            error: errorText(error),
          })
          break
        }
        if (i < parts.length - 1) {
          const waitMs = splitDelayMs(replySplitConfig)
          result.delays.push(waitMs)
          await sleep(waitMs)
        }
        continue
      }

      // 旧行为（tts.onlyVoice=false 或 /voice text on）：先发文字，再补语音。
      await typingWait(parts[i], i)
      const seq = nextSeqForMsgId(msgId)
      try {
        const sent = await sendTextOnce({ channel, targetId, msgId, text: parts[i], seq })
        result.sent.push({ index: i, seq, status: sent.status, chars: countChars(parts[i]) })
        result.sentCount += 1
      } catch (error) {
        // 只有一条消息时不做降级：直接把异常抛给调用方（保持旧的 c2c_send_failed / group_send_failed 语义）
        if (parts.length === 1) throw error
        if (i === 0 && parts.length > 1 && !isSyntheticProactiveMsgId(msgId)) {
          // 首条就失败：退回「整段一条」发送（v0.3.0：marker 模式回落的是去标记版本，seq 继续递增）
          // t9 L2：主动消息（合成 PROACTIVE_ id）不走这条回落——避免一次失败变两次主动请求。
          const fallbackSeq = nextSeqForMsgId(msgId)
          const sent = await sendTextOnce({ channel, targetId, msgId, text: fallbackText, seq: fallbackSeq })
          result.fallback = true
          result.sentCount = 1
          result.sent = [{ index: 0, seq: fallbackSeq, status: sent.status, chars: countChars(fallbackText), fallback: true }]
          log('warn', 'split_fallback_single', {
            requestId,
            channel,
            parts: parts.length,
            chars: countChars(fallbackText),
            reason: errorText(error),
          })
          await sendVoiceFor(fallbackText)
          return result
        }
        log('warn', 'split_part_failed', {
          requestId,
          channel,
          index: i,
          seq,
          chars: countChars(parts[i]),
          error: errorText(error),
        })
        break
      }
      await sendVoiceFor(parts[i])
      if (i < parts.length - 1) {
        const waitMs = splitDelayMs(replySplitConfig)
        result.delays.push(waitMs)
        await sleep(waitMs)
      }
    }
    return result
  }

  function pruneSeen(now) {
    for (const map of [seenMessages, seenFullMessages, seenMemoryMsgIds, atHandledMsgIds]) {
      for (const [id, ts] of map) {
        if (now - ts > SEEN_TTL_MS) map.delete(id)
      }
      while (map.size > MAX_SEEN) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        map.delete(oldest)
      }
    }
  }

  // v0.2.7：按指定的去重表判重（全量模式事件、群记忆各用一张表；msg_seq 也按 msgId 记）。
  function isDuplicateIn(map, msgId) {
    const now = Date.now()
    const key = String(msgId ?? '').trim()
    if (!key) return false
    const prev = map.get(key)
    if (prev && now - prev < SEEN_TTL_MS) return true
    map.set(key, now)
    pruneSeen(now)
    return false
  }

  function isDuplicate(msgId) {
    const now = Date.now()
    const prev = seenMessages.get(msgId)
    if (prev && now - prev < SEEN_TTL_MS) return true
    seenMessages.set(msgId, now)
    pruneSeen(now)
    return false
  }

  function isRateLimited(openid) {
    const rateLimitMs = Math.max(0, Number(currentSource.rateLimitMsPerUser) || 0)
    if (rateLimitMs <= 0) return false
    const now = Date.now()
    const previous = lastReplyAt.get(openid) || 0
    const waitMs = rateLimitMs - (now - previous)
    if (waitMs <= 0) return false
    log('info', 'rate_limited', { openid, waitMs: Math.round(waitMs), rateLimitMs })
    return true
  }

  function nextMsgSeq(openid) {
    const next = (msgSeqByOpenid.get(openid) || 0) + 1
    msgSeqByOpenid.set(openid, next >= 1_000_000_000 ? 1 : next)
    return next
  }

  function getHistory(contextKey, turns = contextTurns()) {
    let entry = contexts.get(contextKey)
    // v0.3.3：懒加载——某用户/会话第一次说话时读 state\history\<safe>.json（不启动扫全目录）。
    if (!entry && historyPersistence) {
      const loaded = historyPersistence.load(contextKey)
      if (loaded.messages.length > 0) {
        entry = { messages: loaded.messages, updatedAt: Date.now() }
        contexts.set(contextKey, entry)
        log('info', 'history_loaded', {
          key: truncate(contextKey, 48),
          messages: loaded.messages.length,
          expired: loaded.reason === 'expired',
        })
      }
    }
    if (!entry) return []
    if (Date.now() - entry.updatedAt > IDLE_TIMEOUT_MS) {
      contexts.delete(contextKey)
      return []
    }
    return entry.messages.slice(-(turns * 2))
  }

  function remember(contextKey, userText, replyText, turns = contextTurns()) {
    const now = Date.now()
    const entry = contexts.get(contextKey) || { messages: [], updatedAt: now }
    entry.messages.push(
      { role: 'user', content: userText, ts: now },
      { role: 'assistant', content: replyText, ts: now },
    )
    const maxHistoryMessages = turns * 2
    if (entry.messages.length > maxHistoryMessages) {
      entry.messages = entry.messages.slice(-maxHistoryMessages)
    }
    entry.updatedAt = now
    contexts.set(contextKey, entry)
    // v0.3.3：每轮结束防抖写盘（1500ms 合并；SIGINT/退出强制 flush）。写失败只 warn，不影响回复。
    if (historyPersistence) historyPersistence.save(contextKey, entry.messages)
  }

  // 群限流：成员档 + 群档同时判定；通过后才更新时间戳（失败/被拒不更新时间戳）。
  function isGroupRateLimited(groupOpenid, memberOpenid, settings) {
    const memberKey = `${groupOpenid}:${memberOpenid}`
    const result = evaluateGroupRateLimit({
      memberLastAt: groupMemberLastReplyAt.get(memberKey) || 0,
      groupLastAt: groupLastReplyAt.get(groupOpenid) || 0,
      nowMs: Date.now(),
      memberLimitMs: settings.rateLimitMsPerMember,
      groupLimitMs: settings.rateLimitMsPerGroup,
    })
    if (!result.limited) return false
    log('info', 'group_rate_limited', {
      groupOpenid: truncate(groupOpenid, 80),
      memberOpenid: truncate(memberOpenid, 80),
      waitMemberMs: result.memberWaitMs,
      waitGroupMs: result.groupWaitMs,
      memberLimitMs: settings.rateLimitMsPerMember,
      groupLimitMs: settings.rateLimitMsPerGroup,
    })
    return true
  }

  function markGroupReply(groupOpenid, memberOpenid) {
    const now = Date.now()
    groupMemberLastReplyAt.set(`${groupOpenid}:${memberOpenid}`, now)
    groupLastReplyAt.set(groupOpenid, now)
  }

  // 限流命中提示：纯文本直发（私聊 api.sendC2C / 群 sendGroupMessage），不调模型、不计配额。
  // 同一私聊用户 / 同一群 30s 内只回一次；发送失败只记 warn，不重试。
  async function replyRateLimitHit({ channel, memberOpenid, groupOpenid, msgId }) {
    const key = channel === 'group' ? `group:${groupOpenid}` : `private:${memberOpenid}`
    const gate = rateLimitReplyGate.allow(key)
    const fields = {
      channel,
      member: truncate(memberOpenid, 80),
      group: truncate(groupOpenid, 80),
    }
    if (!gate.allowed) {
      log('info', 'rate_limit_reply_skipped', {
        ...fields,
        retryAfterMs: gate.retryAfterMs,
        dedupeMs: RATE_LIMIT_REPLY_DEDUPE_MS,
      })
      return
    }
    const text = resolveRateLimitReply(currentSource)[channel === 'group' ? 'group' : 'private']
    try {
      if (channel === 'group') {
        const sent = await sendGroupMessage(groupOpenid, text, msgId)
        log('info', 'rate_limit_replied', { ...fields, chars: countChars(text), status: sent.status })
      } else {
        const seq = nextMsgSeq(memberOpenid)
        const sent = await sender.sendC2C(memberOpenid, text, msgId, seq)
        log('info', 'rate_limit_replied', {
          ...fields,
          chars: countChars(text),
          status: sent.status,
          msgSeq: seq,
        })
      }
    } catch (error) {
      log('warn', 'rate_limit_reply_failed', { ...fields, error: errorText(error) })
    }
  }

  // 人设加载日志：route + chars 是排障/验收的关键字段。
  function logPersonasLoaded(personas) {
    for (const [route, item] of [
      ['config', personas?.base],
      ['cloud', personas?.cloud],
      ['local', personas?.local],
    ]) {
      log('info', 'persona_loaded', {
        route,
        chars: Number(item?.chars) || 0,
        file: item?.name || '',
        origin: item?.origin || '',
        fallback: item?.fallback === true,
        limit: Number(item?.limit) || 0,
        reason: item?.fallback ? truncate(item.fallbackReason, 240) : '',
      })
    }
  }

  async function reloadConfig() {
    try {
      const nextSource = mergeConfig(DEFAULTS, readJson(CONFIG_PATH))
      const nextPersonas = loadPersonaRoutes(nextSource)
      const nextPersona = nextPersonas.base
      const nextValidation = validateConfig(nextSource, nextPersona)
      const routeValidation = validatePersonaRoutes(nextPersonas)
      const nextProblems = [...nextValidation.problems, ...routeValidation.problems]
      if (nextProblems.length > 0) {
        log('warn', 'reload_refused', { problems: nextProblems.length })
        return { ok: false, reason: nextProblems.join('；') }
      }
      currentSource = nextSource
      currentPersonas = nextPersonas
      currentPersona = nextPersona
      routes = buildRoutes(currentSource)
      presets = buildRoutePresets(currentSource)
      // v0.3.1：/reload 不碰 runtime.model（只换配置与人设），重建后用「当前档位」重新解析 active；
      // 只有 model 非法时才归一为 config。这样 kb/raw 档 reload 后仍是 bare，不会补回人设。
      const modelBefore = runtime.model
      if (!['config', 'local', 'cloud', 'kb', 'raw'].includes(runtime.model)) runtime.model = 'config'
      const injectionAfterReload = resolvePersonaInjection(currentSource, runtime)
      const activeAfterReload = applyPersonaInjection(
        resolveActiveRoutes(runtime, presets, routes.cloud),
        injectionAfterReload,
      )
      const personaAfterReload = personaForRoute(
        currentPersonas,
        activeAfterReload.presetKey,
        injectionAfterReload,
      )
      allowedOpenIds = new Set(
        (Array.isArray(currentSource.allowedOpenIds) ? currentSource.allowedOpenIds : [])
          .map((item) => String(item).trim())
          .filter(Boolean),
      )
      redact = buildRedactor(currentSource)
      ttsConfig = resolveTtsConfig(currentSource).config
      // v0.2.7：分句 / infinity 配置随 /reload 热更新（群记忆条数上限变更需重启才重建缓冲）
      const nextSplit = resolveReplySplit(currentSource)
      const nextInfinity = resolveInfinityConfig(currentSource)
      replySplitConfig = nextSplit.config
      infinityConfig = nextInfinity.config
      // v0.3.4：config 变了要重新叠加 runtime.infinityTuning + 锚点文件，并把向量参数推给打分器。
      rebuildInfinityConfig()
      freeSpeakGate.reset()
      fullIgnoreLogGate.reset()
      vectorFallbackLogGate.reset()
      for (const warning of [...nextSplit.warnings, ...nextInfinity.warnings]) {
        log('warn', 'reload_warning', { warning: truncate(warning, 200) })
      }
      logPersonasLoaded(currentPersonas)
      log('info', 'reload_done', {
        persona: currentPersona.name,
        personaChars: currentPersona.chars,
        personaLocal: currentPersonas.local?.name || '',
        personaLocalChars: currentPersonas.local?.chars || 0,
        model: presets.config.model,
        modelURL: presets.config.baseURL,
        // v0.3.1：reload 前后的当前档位 + 是否 bare + 该档人设字数（0 = 无人设）。
        modelBefore,
        route: activeAfterReload.presetKey,
        routeBare: activeAfterReload.primary.bare === true,
        routeEndpoint: activeAfterReload.primary.baseURL,
        personaRoute: personaAfterReload.route || activeAfterReload.presetKey,
        personaCharsAfterReload: Number(personaAfterReload.chars) || 0,
        // v1.10.0：reload 后的人设注入策略（system/user + kb/raw 开关）。
        personaMode: injectionAfterReload.style,
        kbPersona: injectionAfterReload.kbUsePersona ? 'on' : 'off',
        rawPersona: injectionAfterReload.rawUsePersona ? 'on' : 'off',
        personaOnly: activeAfterReload.primary.personaOnly === true,
        allowedOpenIds: allowedOpenIds.size,
        note: 'QQ 凭据 / WebSocket / intents 变更仍需重启；/reload 不改变当前 route',
      })
      return {
        ok: true,
        persona: currentPersona.name,
        personaChars: currentPersona.chars,
        personaRoutes: {
          cloud: { file: currentPersonas.cloud?.name || '', chars: currentPersonas.cloud?.chars || 0 },
          local: { file: currentPersonas.local?.name || '', chars: currentPersonas.local?.chars || 0 },
        },
        model: presets.config.model,
        endpoint: presets.config.baseURL,
        // v0.3.1：当前生效档位（区别于 config 默认）；commands.mjs 冻结，暂只供日志/测试断言。
        activeRoute: activeAfterReload.presetKey,
        activeBare: activeAfterReload.primary.bare === true,
        activePersonaChars: Number(personaAfterReload.chars) || 0,
        personaInjection: { ...injectionAfterReload },
      }
    } catch (error) {
      log('error', 'reload_failed', { error: errorText(error) })
      return { ok: false, reason: errorText(error) }
    }
  }

  async function runBench(meta = {}) {
    const active = currentActiveRoutes()
    const route = {
      ...active.primary,
      // 基准只测端点吞吐，关掉思考避免 max_tokens 被 reasoning 吃光导致空回复。
      thinking: { type: 'disabled' },
      maxTokens: Math.min(Number(active.primary.maxTokens) || 64, 64),
      temperature: 0.2,
      timeoutMs: Math.min(Number(active.primary.timeoutMs) || 30_000, 30_000),
    }
    const requestId = `bench-${randomUUID().slice(0, 8)}`
    const label = active.presetKey === 'config' ? 'model' : active.presetKey
    try {
      const result = await requestLlm(
        route,
        [{ role: 'user', content: '请只回复：pong' }],
        requestId,
        log,
        {},
        currentSource,
      )
      // /bench 也消耗模型：成功才记账（token 只认 usage，owner 豁免只影响拦截不影响记账）。
      if (typeof meta.recordUsage === 'function') {
        try {
          meta.recordUsage({
            ...result.usage,
            kbRefChars: result.kbRefChars,
            kbWebChars: result.kbWebChars,
          })
        } catch (error) {
          log('warn', 'quota_bench_record_failed', { error: truncate(errorText(error), 160) })
        }
      }
      const promptTokens = result.usage?.prompt_tokens ?? null
      const completionTokens = result.usage?.completion_tokens ?? null
      const seconds = result.durationMs / 1000
      return {
        ok: true,
        route: label,
        endpoint: route.baseURL,
        model: route.model,
        durationMs: result.durationMs,
        promptTokens,
        completionTokens,
        tps: completionTokens !== null && seconds > 0
          ? Math.round((completionTokens / seconds) * 10) / 10
          : null,
        finishReason: result.finishReason ?? null,
        sample: truncate(result.content, 80),
      }
    } catch (error) {
      return {
        ok: false,
        route: label,
        endpoint: route.baseURL,
        model: route.model,
        error: errorText(error),
      }
    }
  }

  function buildCommandContext(parsed, openid, options = {}) {
    const active = currentActiveRoutes()
    const activePersona = personaForRoute(currentPersonas, active.presetKey, currentPersonaInjection())
    const channel = options.channel === 'group' ? 'group' : 'c2c'
    const groupOpenid = channel === 'group' ? String(options.groupOpenid ?? '').trim() : ''
    const contextKey = String(options.contextKey ?? '').trim()
      || contextKeyOf({ channel, openid, groupOpenid })
    const claimToken = String(currentSource.claimToken ?? process.env.QQBOT_CLAIM_TOKEN ?? '').trim()
    const isOwner = Boolean(owner.openid) && owner.openid === openid
    const isAllowed = allowedOpenIds.has(openid)
    // v0.2.9：群身份（author.member_role）→ 是否群管理级；私聊恒为 false。
    const groupRole = channel === 'group'
      ? (options.groupRole === 'owner' || options.groupRole === 'admin' ? options.groupRole : 'member')
      : ''
    const isGroupAdmin = channel === 'group'
      && (options.isGroupAdmin === true || groupRole === 'owner' || groupRole === 'admin')
    const claimEnabled = Boolean(claimToken)
    const verifyClaim = (token) => claimEnabled && safeEqual(token, claimToken)
    const uptimeSec = () => Math.max(0, Math.round((Date.now() - PROCESS_STARTED_AT) / 1000))
    const contextStatsOf = () => {
      // v0.3.3：/ctx 先触发一次懒加载，重启后也能看到持久化历史（不改变返回口径）。
      getHistory(contextKey, resolveContextTurns(currentSource, runtime))
      const entry = contexts.get(contextKey)
      const messages = Array.isArray(entry?.messages)
        ? entry.messages.slice(-(resolveContextTurns(currentSource, runtime) * 2))
        : []
      return {
        turns: Math.ceil(messages.length / 2),
        messages: messages.length,
        // /ctx 的「估算 token」只算会保留的历史；人设/本轮消息/图片在真正请求时另行计入预算。
        tokensEstimated: estimateTokens(messages),
      }
    }

    const persistRuntime = () => {
      runtime.admin = isObject(runtime.admin)
        ? runtime.admin
        : { ownerOpenId: '', lastAdminOpenId: '' }
      runtime.admin.ownerOpenId = owner.openid || ''
      runtime.updatedAt = new Date().toISOString()
      const saved = saveRuntimeState(runtime)
      if (!saved) log('warn', 'runtime_save_failed', {})
      return saved
    }

    const deps = {
      now: () => Date.now(),
      uptimeSec,
      availability: () => currentAvailability(),
      status: () => statusSnapshot({
        source: currentSource,
        persona: activePersona,
        runtime,
        stats,
        owner,
        openid,
        allowedOpenIds,
        claimEnabled,
        uptimeSec: uptimeSec(),
        active,
        availability: currentAvailability(),
        contextStats: contextStatsOf(),
      }),
      resetContext: (id) => {
        const key = String(id ?? '').trim() || contextKey
        const entry = contexts.get(key)
        const count = Array.isArray(entry?.messages) ? entry.messages.length : 0
        contexts.delete(key)
        // v0.3.3：/new（及 /reset）同时删持久化文件，否则重启后旧历史会回来。
        const fileRemoved = historyPersistence ? historyPersistence.forget(key) : false
        log('info', 'context_reset', {
          key: truncate(key, 48),
          messages: count,
          persistedRemoved: fileRemoved,
        })
        return count
      },
      // v0.3.3 /forget：只清记忆（历史/群记忆），绝不碰配额、TTS 与运行配置。
      forgetSelf: () => {
        let entry = contexts.get(contextKey)
        let loadedFromDisk = false
        // 重启后还没说过话就 /forget：先把文件读出来数条数，再删（回执才不是“0 条”）。
        if (!entry && historyPersistence) {
          const loaded = historyPersistence.load(contextKey)
          if (loaded.messages.length > 0) {
            entry = { messages: loaded.messages, updatedAt: Date.now() }
            loadedFromDisk = true
          }
        }
        const messages = Array.isArray(entry?.messages) ? entry.messages.length : 0
        contexts.delete(contextKey)
        const fileRemoved = historyPersistence ? historyPersistence.forget(contextKey) : false
        log('info', 'memory_forget_self', {
          key: truncate(contextKey, 48),
          messages,
          persistedRemoved: fileRemoved,
          loadedFromDisk,
          by: truncate(openid, 48),
        })
        return { messages, fileRemoved }
      },
      forgetAll: () => {
        let messages = 0
        for (const [key, entry] of [...contexts.entries()]) {
          messages += Array.isArray(entry?.messages) ? entry.messages.length : 0
          contexts.delete(key)
        }
        const historyFiles = historyPersistence ? historyPersistence.forgetAll() : 0
        const groupFiles = groupMemoryPersistence ? groupMemoryPersistence.forgetAll() : 0
        let groups = 0
        for (const key of [...groupMemory.groups.keys()]) {
          if (groupMemory.clear(key) > 0) groups += 1
        }
        groupMemoryLoaded.clear()
        log('info', 'memory_forget_all', {
          messages,
          historyFiles,
          groupFiles,
          groups,
          by: truncate(openid, 48),
        })
        return { contexts: messages, historyFiles, groupFiles, groups }
      },
      forgetGroup: () => {
        const key = String(groupOpenid ?? '').trim()
        if (!key) return { ok: false, reason: 'not_group' }
        ensureGroupMemoryLoaded(key)
        const cleared = groupMemory.clear(key)
        groupMemoryLoaded.delete(key)
        const fileRemoved = groupMemoryPersistence ? groupMemoryPersistence.forget(key) : false
        log('info', 'groupmem_forget', {
          groupOpenid: truncate(key, 80),
          cleared,
          persistedRemoved: fileRemoved,
          by: truncate(openid, 48),
        })
        return { ok: true, cleared, fileRemoved }
      },
      persistRuntime,
      claimOwner: (id, via) => {
        const next = {
          openid: String(id ?? '').trim(),
          claimedAt: new Date().toISOString(),
          via: String(via ?? ''),
        }
        if (!next.openid) return false
        if (!saveOwnerState(next)) {
          log('warn', 'owner_save_failed', { openid: next.openid })
          return false
        }
        owner = next
        persistRuntime()
        log('info', 'owner_claimed', { openid: owner.openid, via: owner.via })
        return true
      },
      verifyClaim,
      claimEnabled,
      reload: reloadConfig,
      // /bench 会真打一次模型：成功才把 usage 记到调用者名下（owner 豁免只免拦截，不免记账）。
      bench: () => runBench({
        // 标签保持 (usage) => ...（test-quota 87 条会按源码字符串校验接线）；
        // KB 字符数由 runBench 挂到 usage 的附加字段上，extractUsage 只读 total/prompt/completion。
        recordUsage: (usage) => recordQuotaUsage({
          store: quotaStore,
          log,
          source: currentSource,
          scope: 'user',
          key: openid,
          usage,
          route: 'bench',
          kbRef: { chars: usage?.kbRefChars, webChars: usage?.kbWebChars },
        }),
      }),
      // /quota：只读快照 + owner 清零；权限由 commands.mjs 判定（public 只能看自己）。
      quotaInfo: ({ scope = 'user', key = openid } = {}) => buildQuotaInfo({
        store: quotaStore,
        source: currentSource,
        ownerOpenId: owner.openid,
        scope,
        key,
      }),
      quotaReset: ({ scope = 'user', key = '' } = {}) => {
        const result = quotaStore.reset({ scope, key })
        const kbReset = resetKbRefCounter({ stateDir: STATE_DIR, scope, key })
        log('info', 'quota_reset', {
          scope,
          key: truncate(key, 48),
          before: result.before,
          removed: result.removed,
          kbRefBefore: kbReset.before,
          by: truncate(openid, 48),
        })
        return {
          ok: true,
          before: result.before,
          beforeText: formatUsage(result.before),
          scope,
          key,
          file: quotaStore.file(),
          removed: result.removed,
        }
      },
      quotaConfig: () => quotaSettingsOf(currentSource),
      // /voice（v0.2.4）：人声合成开关/状态/音色表。只读写 state\tts-settings.json，不调模型。
      ttsStatusText: () => ttsStatusTextFor(openid),
      ttsVoiceListText: () => formatTtsVoiceList({ current: ttsConfig.voice }),
      ttsSetEnabled: (enabled) => ttsSetEnabledFor(openid, enabled === true),
      ttsSetText: (text) => ttsSetTextFor(openid, text === true),
      // /infinity（v0.2.7）：状态文本 + owner 开关。仅 route=cloud 生效；local/kb/raw 下拒绝开启。
      infinityStatus: (ctx) => infinityStatusText(ctx),
      infinitySetEnabled: (enabled) => setInfinityEnabled(enabled),
      // /infinity（v0.3.4）：向量触发与冷却的前端调参（owner）；写 runtime/anchors 后下一条消息生效。
      infinitySetCooldown: (perGroupPerMinute, memberCooldownSec) => setInfinityCooldown(perGroupPerMinute, memberCooldownSec),
      infinitySetThreshold: (value) => setInfinityThreshold(value),
      infinitySetMode: (value) => setInfinityMode(value),
      // /infinity（v0.3.5）：活跃态（owner）；活跃阈值必须 < 基础阈值（commands 先用它做前置校验）。
      infinityBaseThreshold: () => Number(infinityConfig.vector.threshold) || 0.55,
      infinitySetActive: (windowSec, threshold) => setInfinityActive(windowSec, threshold),
      infinitySetActiveOff: () => setInfinityActiveOff(),
      infinityAnchorsList: () => infinityAnchorsListText(),
      infinityAnchorsAdd: (text) => infinityAnchorsAdd(text),
      infinityAnchorsDel: (index) => infinityAnchorsDel(index),
      recentLogs: (count) => readRecentLogs(logDir, count),
      timeInfo: () => buildTimeInfo(),
      routeInfo: (key) => routeInfoOf(key === 'config' ? presets.config : (presets[key] || presets.config)),
      // v1.10.0：/persona 读取 config.personaInjection + runtime 覆盖后的策略。
      personaInjection: () => currentPersonaInjection(),
      logEvent: (event, fields = {}) => log('info', event, fields),
      redact,
      info: {
        version: VERSION,
        commandsVersion: COMMANDS_VERSION,
        nodeVersion: process.version,
        pid: process.pid,
        startedAt: formatShanghaiIso(PROCESS_STARTED_AT),
        channel,
        groupOpenid,
      },
    }

    return {
      text: parsed.raw,
      parsed,
      openid,
      channel,
      groupOpenid,
      contextKey,
      runtime,
      auth: {
        isOwner,
        isAllowed,
        // v0.2.9：群内改设置还需群主/群管理员（author.member_role）。
        isGroupAdmin,
        groupRole,
        claimEnabled,
        // 群聊不允许首个调用者自动成为 owner（防止群友靠发指令夺权）。
        canBootstrapOwner: channel !== 'group'
          && allowedOpenIds.size === 0
          && !owner.openid
          && !claimEnabled,
        verifyClaim,
      },
      deps,
    }
  }

  async function dispatchCommand(parsed, openid, msgId, options = {}) {
    stats.totalCommands += 1
    const channel = options.channel === 'group' ? 'group' : 'c2c'
    const groupOpenid = channel === 'group' ? String(options.groupOpenid ?? '').trim() : ''
    const commandName = parsed?.name || '(empty)'
    log('info', 'command_received', {
      command: commandName,
      openid,
      channel,
      groupOpenid: groupOpenid ? truncate(groupOpenid, 80) : undefined,
      groupRole: channel === 'group' ? String(options.groupRole || 'member') : undefined,
      known: parsed?.known === true,
      argCount: Array.isArray(parsed?.args) ? parsed.args.length : 0,
      note: '指令参数不入日志（/claim 口令永不出现在日志/回复）',
    })
    // v0.3.7：指令优先级证据——本函数只会在两条入口的限流判定之前被调用；这里显式记录
    // 「已跳过限流 / 未刷新冷却 / 跳过配额」，线上日志与 test-command-priority.mjs 可双向核对（不含正文/参数）。
    log('info', 'command_priority', {
      command: commandName,
      channel,
      groupOpenid: groupOpenid ? truncate(groupOpenid, 80) : undefined,
      known: parsed?.known === true,
      rateLimit: 'skipped',
      cooldown: 'not-refreshed',
      quota: 'skipped',
      note: '指令通道：先处理、后限流；不占任何冷却名额',
    })

    let reply = ''
    let outcome = null
    try {
      const ctx = buildCommandContext(parsed, openid, options)
      outcome = await handleCommand(ctx)
      reply = outcome.reply
      if (outcome.admin && outcome.executed) {
        runtime.admin = isObject(runtime.admin)
          ? runtime.admin
          : { ownerOpenId: '', lastAdminOpenId: '' }
        runtime.admin.lastAdminOpenId = openid
        runtime.updatedAt = new Date().toISOString()
        if (!saveRuntimeState(runtime)) log('warn', 'runtime_save_failed', {})
      }
    } catch (error) {
      log('error', 'command_error', { command: commandName, openid, error: errorText(error) })
      reply = '指令执行失败（内部错误，详见日志）'
    }

    let seq = 0
    try {
      const safeReply = sanitizeReply(reply)
      if (channel === 'group') {
        const sent = await sendGroupMessage(groupOpenid, safeReply, msgId)
        log('info', 'group_command_reply', {
          command: commandName,
          groupOpenid: truncate(groupOpenid, 80),
          memberOpenid: truncate(openid, 80),
          groupRole: String(options.groupRole || 'member'),
          status: sent.status,
          replyChars: countChars(safeReply),
          executed: outcome?.executed === true,
          denied: outcome?.denied === true,
        })
      } else {
        seq = nextMsgSeq(openid)
        const sent = await sender.sendC2C(openid, safeReply, msgId, seq)
        log('info', 'command_reply', {
          command: commandName,
          openid,
          msgSeq: seq,
          status: sent.status,
          replyChars: countChars(safeReply),
          executed: outcome?.executed === true,
          denied: outcome?.denied === true,
        })
      }
    } catch (error) {
      log('error', 'command_send_failed', {
        command: commandName,
        openid,
        channel,
        msgSeq: seq,
        error: errorText(error),
      })
    }
  }

  async function handleC2C(event) {
    const data = event?.data
    if (!data || typeof data !== 'object') return
    const author = isObject(data.author) ? data.author : {}
    const openid = String(author.user_openid ?? author.id ?? '').trim()
    const msgId = String(data.id ?? '').trim()
    const rawContent = String(data.content ?? '').replace(/\u0000/g, '').trim()
    // QQ 官方 C2C：表情包/图片/文件/语音/视频走 attachments；本适配层只识别类型，读不了内容。
    const attachments = Array.isArray(data.attachments) ? data.attachments : []
    const attachmentInfo = detectAttachments(attachments)
    let content = rawContent
      || (attachmentInfo.total > 0 ? '（只发了附件，没有文字）' : '')
    // t65 打包聊天记录：forward 节点解析出文本当文字用（节点≤50/字数≤4000 截断；失败回退原样不崩）
    const forwardText = parseForwardText(attachments)
    if (forwardText) content = rawContent ? `${rawContent}\n${forwardText}` : forwardText

    if (!openid) {
      log('warn', 'ignored_missing_openid', { msgId: msgId ? truncate(msgId, 80) : '(none)' })
      return
    }
        const botReasonC2C = botAuthorReason(author, { ignoreBots: true, ignoreBotOpenIds: [], ignoreBotNamePatterns: [] })
        if (botReasonC2C) {
          log('info', 'ignored_bot_author', { openid, reason: botReasonC2C })
          return
        }
    if (!content) {
      log('info', 'ignored_empty', { openid })
      return
    }
    const inputChars = countChars(content)
    if (inputChars > MAX_INPUT_CHARS) {
      log('info', 'ignored_too_long', { openid, chars: inputChars, limit: MAX_INPUT_CHARS })
      return
    }
    if (!msgId) {
      log('warn', 'ignored_missing_msg_id', { openid })
      return
    }
    if (isDuplicate(msgId)) {
      log('info', 'ignored_duplicate', { openid, msgId: truncate(msgId, 80) })
      return
    }

    stats.totalMessages += 1
    // t59：表情包/图片收到即存（本地缓存，sha256 去重+≤10MB+库存 LRU；仅存会话内容、不外传）
    const savedSticker = await saveStickerFromAttachments({ attachments, channel: 'private', sender: openid })
  {
    const hasVideoish = (attachments || []).some((a) => isGifAttachment(a)) || (attachmentInfo?.counts?.video ?? 0) > 0
    if (!hasVideoish) for (const st of savedSticker?.saved ?? []) void autoTagSticker({ id: st.id, filePath: st.filePath, requestId: null, log })
  }
    // t41 赛博搬屎：显式指令（/digest 或含「搬屎」）→ tryDigestPush 接管（推送带免责头）并 return；
    // 非显式 → {handled:false}，零行为变化、零推送。
    // t64：发送闭包抽出——显式触发与模型 [DIGEST] 标记两条路径共用（同意门在 tryDigestPush 内）。
    const digestC2CSend = async (t) => { await sender.sendC2C(openid, t, msgId, nextMsgSeq(openid)) }
    // t46：缓存真图逐张发出（file_type=1）；失败由 tryDigestPush 计 imagesFailed，文本已零链接发出。
    const digestC2CSendImage = async ({ filePath }) => {
      try {
        const sent = await sendDigestImage({ channel: 'private', targetId: openid, filePath, msgId, msgSeq: nextMsgSeq(openid) })
        log('info', 'digest_image_sent', { openid, status: sent.status })
      } catch (error) {
        log('warn', 'digest_image_failed', { openid, error: errorText(error) })
        throw error
      }
    }
    // 2026-11-09：口语触发（「搬点屎来」等）改走拉取式日报（1 条 + 链接），与 /digest 同源；
    // 不再走旧 tryDigestPush（旧格式不带链接）。
    if (isExplicitTrigger(content)) {
      try {
        const db = openDigestDb()
        const out = await pullDigest({ db, sessionKey: `c2c:${openid}`, now: Date.now(), consented: true, log })
        await digestC2CSend(out.skipped ? (out.reason === 'empty' ? '暂无新内容（库存已空）。' : '库存里都是搬过的了。') : out.text)
      } catch (error) {
        log('warn', 'digest_pull_failed', { channel: 'c2c', error: errorText(error) })
      }
      return
    }
    const digestC2C = await tryDigestPush({
        dailyReport: true,
      text: content,
      sessionKey: `c2c:${openid}`,
      // t64 同意门：按私聊 openid 独立存状态；私聊用户本人即可确认（memberRole 恒 owner）。
      scope: 'user',
      key: openid,
      memberRole: 'owner',
      stateDir: STATE_DIR,
      send: digestC2CSend,
      sendImage: digestC2CSendImage,
    })
    if (digestC2C.handled) return
    // t59：/表情包 显式指令（检索/随机/清库）——出站复用 t46 sendDigestImage(file_type=1)；非指令零打扰
    const stickerCmd = await handleStickerCommand({
      text: content,
      channel: 'private',
      targetId: openid,
      msgId,
      // msg_seq 只在真正发送的闭包内取（惰性）——顶层 eager 取号会烧掉计数器污染后续拆条 seq
      sendText: async (t) => { await sender.sendC2C(openid, t, msgId, nextMsgSeq(openid)) },
      sendImage: async ({ filePath }) => {
        await sendDigestImage({ channel: 'private', targetId: openid, filePath, msgId, msgSeq: nextMsgSeq(openid) })
      },
    })
    if (stickerCmd.handled) return
    // t7：/查询 只读查库指令（人工触发；白名单执行器，绝不接受原始 SQL）
    // t11：与其它指令同款紧急关断门（QQBOT_COMMANDS=off / state\commands.disabled）
    const queryCmd = await handleQueryCommand({
      text: content,
      channel: 'private',
      targetId: openid,
      stateDir: STATE_DIR,
      log,
      commandsDisabled: COMMANDS_DISABLED,
      sendText: async (t) => { await sender.sendC2C(openid, t, msgId, nextMsgSeq(openid)) },
    })
    if (queryCmd.handled) return
    // t53 语音消息：附件含语音 → 下载解码转写，文本当本条消息内容用；
    // silk/解码/转写失败 → 保留既有占位（「听不到声音」提示）不崩。
    let voiceText = ''
    if (attachmentInfo.counts.audio > 0) {
      const voiceUrl = firstVoiceUrl(attachments)
      if (voiceUrl) {
        const vr = await transcribeVoiceAttachment({ url: voiceUrl, enabled: resolveAsrEnabled(currentSource) })
        if (vr.ok && vr.text) {
          voiceText = vr.text.slice(0, MAX_INPUT_CHARS)
          content = rawContent ? `${rawContent}（语音说：${voiceText}）` : voiceText
          log('info', 'voice_transcribed', { openid, format: vr.format, chars: voiceText.length })
        } else {
          log('info', 'voice_transcribe_skipped', { openid, reason: vr.reason })
        }
      }
    }
    // v0.3.7 指令优先级门：先判指令（/ 或 ／ 前缀，已知/未知都算）→ 执行并回执、return。
    // 因此指令永远走不到下面的白名单/限流/可用性/配额；不占冷却名额、不刷成员冷却时间戳、不调模型。
    // 回滚开关：official\state\commands.disabled 存在时整体旁路。
    if (!COMMANDS_DISABLED) {
      // t32：单聊官方无撤回接口 → 只回提示。
      // t42 W1：私聊入站事实抽取（c2c 前缀分存）。
      void scheduleMemoryExtract({ source: currentSource, memberOpenid: openid, scope: 'c2c', text: stripMentions(content), log })
        .catch((error) => log('warn', 'memory_extract_failed', { error: errorText(error) }))
      // t41 W3：私聊记忆指令秒回。
      if (memoryEnabled(currentSource)) {
        const memCmd = parseMemoryCommand(content)
        if (memCmd.cmd) {
          const out = runMemoryCommand(memCmd, { dir: resolveStructMemoryConfig(currentSource).dir, memberOpenid: openid, scope: 'c2c' })
          if (out.reply) await sender.sendC2C(openid, out.reply, msgId)
          return
        }
      }
      // t38 F2：私聊消息同样进共享环（scope=c2c）。
      try {
        const sharedText = stripMentions(content)
        if (sharedText) {
          const saved = appendShared(sharedFilePath(STATE_DIR), { ts: Date.now(), group: '', scope: 'c2c', authorOpenid: openid, text: sharedText })
          if (saved.written) log('info', 'shared_recorded', { scope: 'c2c', entries: saved.count, chars: countChars(sharedText) })
        }
      } catch (error) {
        log('warn', 'shared_persist_failed', { scope: 'c2c', error: errorText(error) })
      }
      if (parseRecallCommand(content).matched) {
        await sender.sendC2C(openid, RECALL_C2C_TEXT, msgId)
        return
      }
      const parsedCommand = parseCommand(content)
      if (parsedCommand) {
        await dispatchCommand(parsedCommand, openid, msgId)
        return
      }
    }

    if (allowedOpenIds.size > 0 && !allowedOpenIds.has(openid)) {
      log('info', 'ignored_not_allowed', { openid, allowed: allowedOpenIds.size })
      return
    }
    if (isRateLimited(openid)) {
      // 旧行为是静默 return；现在回一句限流提示（30s 内同用户只回一次）。
      await replyRateLimitHit({ channel: 'private', memberOpenid: openid, groupOpenid: '', msgId })
      return
    }

    // 可用性门：closed / maintenance 时普通用户的「聊天」被拦下，只回状态文案。
    // public 指令在上面已执行完（改本人设置不消耗模型），不受此门影响；
    // owner / 白名单视为特权身份，可在下班/维护期间强制交互（便于自测）。
    const availability = currentAvailability()
    const isOwnerUser = Boolean(owner.openid) && owner.openid === openid
    const isAllowedUser = allowedOpenIds.has(openid)
    if (!AVAILABILITY_DISABLED
      && shouldBlockChat(availability, { isOwner: isOwnerUser, isAllowed: isAllowedUser })) {
      lastReplyAt.set(openid, Date.now())
      const text = sanitizeReply(unavailableReply(availability))
      const seq = nextMsgSeq(openid)
      try {
        const sent = await sender.sendC2C(openid, text, msgId, seq)
        log('info', 'channel_unavailable_reply', {
          openid,
          msgId: truncate(msgId, 80),
          msgSeq: seq,
          state: availability.state,
          stateSource: availability.stateSource,
          maintenance: availability.maintenance.active,
          status: sent.status,
          replyChars: countChars(text),
        })
      } catch (error) {
        log('error', 'channel_unavailable_send_failed', {
          openid,
          state: availability.state,
          error: errorText(error),
        })
      }
      return
    }
    lastReplyAt.set(openid, Date.now())

    // 配额闸门：在调模型（含视觉）之前判定；超额直接回人设文案，不产生任何上游请求。
    // 这是私聊路径，固定 user/openid；群聊的群+用户双计在 handleGroupMessage 里。
    const quotaSubject = quotaSubjectOf(data)
    const quotaSettings = quotaSettingsOf(currentSource)
    let quotaCheck = null
    let quotaLimits = null
    if (quotaSettings.enabled) {
      quotaLimits = quotaLimitsFor(quotaSettings, {
        scope: quotaSubject.scope,
        key: quotaSubject.key,
        ownerOpenId: owner.openid,
      })
      quotaCheck = checkQuota({
        scope: quotaSubject.scope,
        key: quotaSubject.key,
        limits: quotaLimits,
        state: quotaStore.state(),
        nowMs: Date.now(),
      })
      if (!quotaCheck.allowed) {
        log('warn', 'quota_blocked', {
          scope: quotaCheck.scope,
          key: truncate(quotaCheck.key, 48),
          used: quotaCheck.used,
          limit: quotaCheck.limit,
          remaining: quotaCheck.remaining,
          resetAt: quotaCheck.resetAt,
          exempt: quotaCheck.exempt,
          msgId: truncate(msgId, 80),
        })
        const text = sanitizeReply(blockedTextFor(quotaCheck.scope, {
          used: quotaCheck.used,
          limit: quotaCheck.limit,
        }))
        const seq = nextMsgSeq(openid)
        try {
          const sent = await sender.sendC2C(openid, text, msgId, seq)
          log('info', 'quota_blocked_reply', {
            scope: quotaCheck.scope,
            key: truncate(quotaCheck.key, 48),
            msgSeq: seq,
            status: sent.status,
            replyChars: countChars(text),
            modelCalled: false,
          })
        } catch (error) {
          log('error', 'quota_blocked_send_failed', {
            scope: quotaCheck.scope,
            error: errorText(error),
          })
        }
        return
      }
    }

    const active = currentActiveRoutes()
    // 热切换：每次消息都按当前 runtime.model 选人设，/model 后下一条立即生效。
    // v1.10.0：kb/raw 的 personaInjection 与 system/user 注入方式一并在这里读取。
    const injection = currentPersonaInjection()
    const activePersona = personaForRoute(currentPersonas, active.presetKey, injection)
    const requestId = randomUUID()
    const visionConfig = resolveVisionConfig(currentSource)
    const contextBudget = resolveBudgetForRoute(currentSource, active.presetKey)
    const contextTurns = effectiveContextTurns(active.presetKey)
    const history = getHistory(openid, contextTurns)
    // 视频理解（异步 t13）：先回占位 → 推理进 GPU 单实例队列后台跑 → 完成后主动补发观后感。
    // 回复路径只等占位发送，不 await VL 推理；失败/超时 → 不发半截，只 log（onDone）。
    // t30 三元判定：附件视频→t13 管线；文本含视频 URL→URL 管线（SSRF+分类通过才发占位）；
    // 否则原路（videoPlan 为空 → planWebFetch 当网页回，零占位）。
    // t36 GIF 分支：无视频附件但有 GIF（官方 image/gif 或 NapCat *.gif）→ ffmpeg 抽帧走 t13 管线。
    // t57：GIF-only（无文字）→ 静默后台分析，结果 hint 并入后续 prompt（零外发）。
    const videoUrlList = extractUrls(content)
    const gifAttachment = attachmentInfo.counts.video > 0 ? null : (attachments || []).find(isGifAttachment)
    // t72：剥 QQ 内联标记后判空（faceType 卡片/@标记等不算真文字）
    const gifSilent = isGifSilent(rawContent)
    const gifHintKey = `c2c:${openid}`
    const videoSendPlaceholder = async (placeholderText) => {
      try {
        const seq = nextMsgSeq(openid)
        const sent = await sender.sendC2C(openid, placeholderText || VIDEO_ASYNC_PLACEHOLDER, msgId, seq)
        log('info', 'video_placeholder_sent', { requestId, openid, status: sent?.status })
      } catch (error) {
        log('warn', 'video_placeholder_failed', { requestId, openid, error: errorText(error) })
      }
    }
    const videoSendFollowup = async (text) => {
      const seq = nextMsgSeq(openid)
      const sent = await sender.sendC2C(openid, text, msgId, seq)
      log('info', 'video_followup_sent', { requestId, openid, status: sent?.status, chars: countChars(text) })
    }
    const videoOnDone = ({ result, followupSent }) => {
      if (result?.ok) {
        log('info', 'video_read_ok', {
          requestId,
          openid,
          engine: result.engine,
          model: result.model,
          elapsedSec: result.elapsedSec,
          vramGB: result.vramGB,
          framesUsed: result.framesUsed,
          followupSent,
        })
      } else if (!['no_video', 'disabled', 'async_pending'].includes(result?.reason)) {
        log('warn', 'video_read_failed', {
          requestId,
          openid,
          reason: result?.reason,
          elapsedSec: result?.elapsedSec,
        })
      }
    }
    const videoFlow = attachmentInfo.counts.video > 0
      ? await startVideoAsync({
        attachments,
        config: resolveVideoConfig(),
        sendPlaceholder: videoSendPlaceholder,
        sendFollowup: videoSendFollowup,
        onDone: videoOnDone,
      })
      : gifAttachment
        ? (async () => {
          // t57：gifSilent → 零占位零观后感（silent 跳过外发），分析照常串行队列；
          // 先存 pending hint，完成改存结果 hint（失败清空，仅 onDone log 零外发）。
          const flow = await startVideoAsync({
            // 合成 attachment 标成 video/mp4：下载由 gifToMp4Buffer 接管（真实输入是 gif），标 video/* 才过 pickVideoAttachments。
            // kind='gif'：占位/pending/补发全走动图口径（零「视频/观后感」），与视频分支互斥不叠加。
            attachments: [{ content_type: 'video/mp4', url: String(gifAttachment.url ?? '') }],
            kind: 'gif',
            silent: gifSilent,
            config: resolveVideoConfig(),
            sendPlaceholder: videoSendPlaceholder,
            sendFollowup: videoSendFollowup,
            onDone: videoOnDone,
            downloadImpl: (target) => gifToMp4Buffer({ url: target, config: resolveVideoConfig() }),
          })
          if (gifSilent && flow.started) {
            setGifHint(gifHintKey, GIF_PENDING_HINT)
            flow.completion
              .then((done) => {
                if (done?.result?.ok) {
                  setGifHint(gifHintKey, buildGifResultHint(done.result.answer))
                  // t59：GIF 标签复用 t57 的 VL 答案（本条消息入库的每张都打标，供 /表情包 检索）
                  for (const s of savedSticker?.saved ?? []) setStickerTag(s.id, done.result.answer)
                } else {
                  clearGifHint(gifHintKey)
                }
              })
              .catch(() => clearGifHint(gifHintKey))
          }
          return flow
        })()
        : videoUrlList.length > 0
          ? await videoFlowFromUrl({
            urls: videoUrlList,
            config: resolveVideoConfig(),
            sendPlaceholder: videoSendPlaceholder,
            sendFollowup: videoSendFollowup,
            onDone: videoOnDone,
          })
          : { hint: '', reason: 'no_video', started: false, accepted: false }
    // t57：GIF-only 静默——分析已在后台，本条不外发任何消息（跳过抓页/判定/生成）。
    if (gifAttachment && gifSilent && videoFlow.started) {
      log('info', 'gif_silent_background', { requestId, groupOpenid: typeof groupOpenid === 'undefined' ? undefined : groupOpenid, openid: typeof openid === 'undefined' ? undefined : openid })
      return
    }
    const videoPlan = {
      hint: videoFlow.hint || peekGifHint(gifHintKey),
      pending: videoFlow.reason === 'async_pending',
      result: { ok: false, reason: videoFlow.reason },
    }
    // 网页抓取：消息含 http(s) URL 且 /web≠off 时抓正文（黑名单与重定向逐跳校验在 webfetch.mjs）。
    // t30：URL 被视频管线接管（accepted）时跳过本条抓取（去重）；拒绝/未接管 → 原路当网页回。
    const webPlan = videoFlow.accepted === true
      ? { triggered: false, results: [], block: '', reason: 'video_url_taken' }
      : await planWebFetch({
        text: content,
        webMode: webModeOf(runtime),
        bare: active.primary?.bare === true || active.primary?.personaOnly === true,
      })
    if (webPlan.triggered) {
      for (const item of webPlan.results) {
        if (item.ok) {
          log('info', 'web_fetch_ok', {
            requestId,
            openid,
            url: truncate(item.url, 120),
            status: item.status,
            chars: item.chars,
            hops: item.hops?.length ?? 0,
            elapsedMs: item.elapsedMs,
          })
        } else {
          log('warn', 'web_fetch_failed', {
            requestId,
            openid,
            url: truncate(item.url, 120),
            reason: item.reason,
            detail: item.detail || '',
            hops: item.hops?.length ?? 0,
          })
        }
      }
    }
    const buildEmojiPlan = (historyForPlan) => buildUserContent({
      persona: activePersona,
      history: historyForPlan,
      text: content,
      // t53：语音转写成功后，语音附件不再参与表情提示（否则会并存「听不到声音」矛盾句）
      attachments: voiceText ? attachments.filter((a) => !isVoiceAttachment(a)) : attachments,
      source: currentSource,
      route: active.primary,
      switches: { kb: kbEnabledOf(runtime), web: webModeOf(runtime) !== 'off' },
      previousSignature: emojiHintSeen.get(openid) || '',
      personaStyle: injection.style,
      videoHint: videoPlan.hint,
      videoPending: videoPlan.pending === true,
      webHint: webPlan.block,
      timeHint: timeHintEnabled() ? buildTimeHint(Date.now()) : '',
      digestNudge: digestNudgeText(),
    })
    let emojiPlan = buildEmojiPlan(history)
    // 双约束：轮数（history 已按 contextTurns 截过）+ token 预算（人设+历史+本轮+图片占位）。
    const visionDecision = shouldUseVision({
      vision: visionConfig,
      hasImage: attachmentInfo.hasImage,
      routeName: active.presetKey,
      baseURL: active.primary.baseURL,
    })
    const imagePlaceholders = visionDecision.applies
      ? Math.min(Number(visionConfig.maxImages) || 0, attachmentInfo.counts.image)
      : 0
    const contextPlan = trimHistoryForBudget({
      history,
      userMessage: emojiPlan.messages[emojiPlan.messages.length - 1],
      budget: contextBudget,
      maxTurns: contextTurns,
      imageCount: imagePlaceholders,
    })
    let historyUsed = history
    if (contextPlan.trimmed) {
      historyUsed = contextPlan.history
      emojiPlan = buildEmojiPlan(historyUsed)
      log('info', 'context_trim', {
        requestId,
        openid,
        turns: contextPlan.turns,
        tokensEstimated: contextPlan.tokensEstimated,
        budget: contextPlan.budget,
        droppedTurns: contextPlan.droppedTurns,
        historyMessages: contextPlan.messages,
        imagePlaceholders,
      })
    }
    if (contextPlan.minApplied) {
      log('warn', 'context_trim_min', {
        requestId,
        openid,
        turns: contextPlan.turns,
        tokensEstimated: contextPlan.tokensEstimated,
        budget: contextPlan.budget,
        droppedTurns: contextPlan.droppedTurns,
      })
    }
    const messages = emojiPlan.messages
    // 记住签名：下一轮同样表情不再啰嗦；没有表情线索时清掉，避免隔轮误判“连续”。
    if (emojiPlan.injected) emojiHintSeen.set(openid, emojiPlan.signature)
    else if (!emojiPlan.hint) emojiHintSeen.delete(openid)
    // v1.11.0：接话判定计划（私聊：forceOnPrivate=false 时模型可以自己决定不接话）。
    // 私聊没有向量分数 → PASS 记账按 silenceDebt.keywordScore(0.6)。
    const decidePlan = await planReplyDecision({
      key: debtKeyFor({ userId: openid }),
      score: null,
      gate: 'keyword',
      isPrivate: true,
      ctx: { requestId, channel: 'c2c', userHash: hashPrefix(openid, 8) },
    })
    log('info', 'c2c_received', {
      requestId,
      openid,
      msgId: truncate(msgId, 80),
      chars: inputChars,
      historyMessages: historyUsed.length,
      historyMessagesBefore: history.length,
      contextTurnsLimit: contextTurns,
      contextTurnsKept: contextPlan.turns,
      contextTokensEstimated: contextPlan.tokensEstimated,
      contextBudget: contextPlan.budget,
      contextDroppedTurns: contextPlan.droppedTurns,
      modelRoute: active.presetKey,
      model: active.primary.model,
      personaRoute: activePersona.route || active.presetKey,
      personaFile: activePersona.name || '',
      personaChars: activePersona.chars || 0,
      attachments: attachmentInfo.total,
      attachmentKinds: attachmentInfo.counts,
      hasImage: attachmentInfo.hasImage,
      visionEnabled: visionConfig.enabled,
      visionScope: visionConfig.scope,
      emojiApplies: emojiPlan.decision.applies,
      emojiInjected: emojiPlan.injected,
      emojiDeduped: emojiPlan.deduped,
      emojiHintChars: [...emojiPlan.hint].length,
      text: truncate(content, 200),
    })
    if (emojiPlan.hint) {
      log('info', 'emoji_hint', {
        requestId,
        openid,
        route: active.presetKey,
        endpoint: active.primary.baseURL,
        scope: currentSource.emoji?.scope || 'off',
        applies: emojiPlan.decision.applies,
        injected: emojiPlan.injected,
        deduped: emojiPlan.deduped,
        chars: [...emojiPlan.hint].length,
        attachments: attachmentInfo.counts,
        hint: truncate(emojiPlan.hint, 220),
      })
    }

    const started = Date.now()
    let visionAttempt
    try {
      visionAttempt = await tryVisionReply({
        source: currentSource,
        persona: activePersona,
        content,
        history: historyUsed,
        attachments,
        active,
        requestId,
        log,
      })
    } catch (error) {
      // 视觉链路的意外错误不能吞掉用户消息：按降级处理，继续走文本模型。
      log('error', 'vision_failed', { requestId, error: errorText(error) })
      visionAttempt = {
        result: null,
        messages: null,
        degraded: true,
        degradeReason: 'internal_error',
        attempted: false,
        imageCount: 0,
        imageBytes: 0,
        maxTokensUsed: visionConfig.baseTokens,
      }
    }
    const baseModelMessages = visionAttempt.result ? visionAttempt.messages : (
      visionAttempt.degraded ? injectVisionFallbackNotice(messages) : messages
    )
    // v1.11.0：把「接话判定」指令追加到本次请求的提示词末尾（只在本次请求生效，不写人设文件）。
    const modelMessages = decidePlan.inject
      ? appendPassInstruction(baseModelMessages, decidePlan.instruction)
      : baseModelMessages
    let result
    try {
      result = visionAttempt.result || await callModel({
        source: currentSource,
        routes: { local: active.primary, cloud: active.fallback },
        messages: modelMessages,

        kbKey: (() => { try { if (typeof groupOpenid === 'string' && groupOpenid) return groupOpenid; if (typeof openid === 'string' && openid) return `c2c-${openid}`; } catch { } return ''; })(),
        requestId,
        log,
        controlHeaders: kbControlHeaders(runtime),
      })
    } catch (error) {
      // t68 断片：provider 风控信号 → 二次模型调用亲自生成“断片”回复（防风暴闸；本地不审内容）
      if (error?.contentFiltered) {
        log('warn', 'c2c_provider_filtered', { requestId, openid, error: errorText(error) })
        const breaker = await runBreakerReply({
          sessionKey: `c2c:${openid}`,
          personaText: String(activePersona?.text ?? ''),
          generate: async (promptMessages) => {
            const r = await callModel({
              source: currentSource,
              routes: { local: active.primary, cloud: active.fallback },
              messages: promptMessages,

              kbKey: (() => { try { if (typeof groupOpenid === 'string' && groupOpenid) return groupOpenid; if (typeof openid === 'string' && openid) return `c2c-${openid}`; } catch { } return ''; })(),
              requestId,
              log,
              controlHeaders: kbControlHeaders(runtime),
            })
            return r?.content
          },
          send: async (t) => { await sender.sendC2C(openid, t, msgId, nextMsgSeq(openid)) },
          log,
        })
        log('info', 'breaker_done', { requestId, openid, sent: breaker.sent, source: breaker.source ?? breaker.reason ?? '' })
        return
      }
      log('error', 'c2c_model_failed', {
        requestId,
        openid,
        durationMs: Date.now() - started,
        error: errorText(error),
        visionDegraded: visionAttempt.degraded,
        visionDegradeReason: visionAttempt.degradeReason,
      })
      return
    }

    // v0.3.9：缓存度量（私聊）——每次模型调用一条 llm_usage + 当日缓存账本。
    recordLlmUsageAudit({
      log,
      route: result.route === 'vision'
        ? 'vision'
        : (result.fallback === true ? 'fallback' : (active.presetKey === 'config' ? 'model' : active.presetKey)),
      model: result.model,
      usage: result.usage,
      subjects: [quotaSubject],
    })

    const rawReply = sanitizeReply(result.content)
    if (!rawReply) {
      // 空回复也算上游成功（token 已消耗）：照常记账后再丢弃，避免漏计。
      recordQuotaUsage({
        store: quotaStore,
        log,
        source: currentSource,
        scope: quotaSubject.scope,
        key: quotaSubject.key,
        usage: result.usage,
        route: result.route === 'vision' ? 'vision' : 'local',
        kbRef: { chars: result.kbRefChars, webChars: result.kbWebChars },
      })
      log('warn', 'c2c_empty_reply', { requestId, openid })
      return
    }
    // t64：模型调用搬屎功能块——回复含 [DIGEST] → 剥标记（剩余口头禅照常发），功能块在配额记账后执行。
    const digestCall = consumeDigestMarker(rawReply)
    // t7：[QUERY:...] 标记总是剥离（绝不外发）；QQBOT_QUERY 未开时只剥不执行
    const queryCall = consumeQueryMarkers(digestCall.called ? digestCall.text : rawReply)
    const cleanReply = queryCall.text
    const leak = trackIdentityLeak(cleanReply, log, { requestId, openid, phase: 'c2c' })
    const usedVision = result.route === 'vision'
    // 非 vision 时按 callModel 的 fallback 标记区分主/备（kb/raw 也是主路线，不能只看名字是不是 local）。
    const usedFallback = !usedVision && result.fallback === true
    const usedRoute = usedVision
      ? { model: result.model, baseURL: visionChatUrl() }
      : (usedFallback ? active.fallback : active.primary)
    const usedLabel = usedVision
      ? 'vision'
      : (usedFallback
        ? 'fallback'
        : (active.presetKey === 'config' ? 'model' : active.presetKey))
    stats.lastReply = {
      durationMs: result.durationMs,
      route: usedLabel,
      at: Date.now(),
      usage: result.usage || {},
      finishReason: result.finishReason ?? null,
      kb: isObject(result.kb) ? result.kb : null,
      vision: usedVision,
    }

    // 请求成功才记账（失败已在上面 return，不扣）。tokens 只认上游 usage：
    // total_tokens 优先，缺失时用 prompt+completion 估算并打 usageEstimated:true。
    const quotaUsage = recordQuotaUsage({
      store: quotaStore,
      log,
      source: currentSource,
      scope: quotaSubject.scope,
      key: quotaSubject.key,
      usage: result.usage,
      route: usedLabel,
      kbRef: { chars: result.kbRefChars, webChars: result.kbWebChars },
    })

    // t64：执行搬屎功能块（同意门 + 从 DB 取内容发送，模型不生成内容本身）。
    // 放在配额记账之后：模型调用已计费；功能块自己发消息。模型只回标记（无其它文字）→ 执行完直接 return。
    if (digestCall.called && currentSource?.digest?.modelMarker === true) {
      const digestRun = await tryDigestPush({
        dailyReport: true,
        text: '',
        origin: 'model',
        scope: 'user',
        key: openid,
        memberRole: 'owner',
        stateDir: STATE_DIR,
        sessionKey: `c2c:${openid}`,
        send: digestC2CSend,
        sendImage: digestC2CSendImage,
      })
      log('info', 'digest_block_called', { requestId, openid, reason: digestRun.reason ?? '', handled: digestRun.handled === true })
      if (!cleanReply) return
    }

    // v1.11.0：模型自决接话——回复只含哨兵 [[PASS]] 时不发送，记 model_pass 并计入沉默负债。
    // 放在配额记账之后：token 已经烧掉，照常计费，只是不发出去。
    if (decidePlan.enabled && decidePlan.inject && isPassReply(cleanReply, decidePlan.sentinel)) {
      await settlePassReply(decidePlan, { requestId, channel: 'c2c', userHash: hashPrefix(openid, 8) }, { isAt: false })
      return
    }

    // 接近上限：本条首次跨过 warnAtRatio 才提示一次（warnedAt 落盘，当天不再重复）。
    let quotaWarnLine = ''
    if (quotaSettings.enabled && quotaLimits && !quotaLimits.exempt) {
      const post = checkQuota({
        scope: quotaSubject.scope,
        key: quotaSubject.key,
        limits: quotaLimits,
        state: quotaStore.state(),
        nowMs: Date.now(),
      })
      if (post.warn && !post.warned && markWarned({
        scope: quotaSubject.scope,
        key: quotaSubject.key,
        state: quotaStore.state(),
        nowMs: Date.now(),
      })) {
        quotaStore.save()
        quotaWarnLine = warnTextFor({ used: post.used, limit: post.limit })
        log('info', 'quota_warn', {
          scope: post.scope,
          key: truncate(post.key, 48),
          used: post.used,
          limit: post.limit,
          ratio: Math.round(post.ratio * 100),
        })
      }
    }

    let reply = cleanReply
    if (runtime.debug) {
      const kb = isObject(result.kb) ? result.kb : {}
      reply = appendDebugBlock(cleanReply, formatDebugBlock({
        route: usedLabel,
        model: usedRoute.model,
        ms: result.durationMs,
        promptTokens: result.usage?.prompt_tokens ?? null,
        completionTokens: result.usage?.completion_tokens ?? null,
        reasonTokens: result.reasoningTokens ?? null,
        kbHits: typeof kb.hits === 'number' ? kb.hits : null,
        webCount: kb.webTriggered === true ? 1 : (kb.webTriggered === false ? 0 : null),
        finishReason: result.finishReason ?? null,
        switches: {
          kb: runtime.kb !== false ? 'on' : 'off',
          web: webModeOf(runtime),
          think: runtime.think || 'config',
          vision: usedVision ? 'on' : 'off',
        },
      }), MAX_REPLY_CHARS)
    }

    // 额度提示放最末尾（在 debug 块之后），只加在发送内容里，不进上下文。
    if (quotaWarnLine) reply = `${reply}\n${quotaWarnLine}`

    // v0.2.4：语音资格在文字发送前算好（超限提示要跟着文字一起发，避免多发一条消息）。
    const voicePlan = planVoiceReply({ userOpenid: openid, replyText: cleanReply, channel: 'c2c' })
    if (voicePlan.notice) reply = `${reply}\n${voicePlan.notice}`

    // 刚上班 5 分钟内，首条聊天回复前加一句热身提示（只加在发送内容里，不进上下文历史）。
    const warm = warmupLine(availability)
    // t63：模型自决表情包——先剥离 [STICKER] 行，再按正文发送；文字发出后补发一张。
    const stickerMark = parseStickerMarker(reply)
    if (stickerMark.matched) log('info', 'sticker_auto_marker', { tag: stickerMark.tag })
    const bodyText = stickerMark.rest || ''
    const outbound = bodyText ? (warm ? sanitizeReply(`${warm}\n${bodyText}`) : sanitizeReply(bodyText)) : (warm ? sanitizeReply(warm) : '')
    const delivery = { parts: [outbound], sent: [], sentCount: 0, fallback: false, voiceSent: 0, voiceFailed: 0 }
    try {
      // v0.2.7：cloud 路线自动分句逐条发（每条递增 msg_seq、段间随机间隔），语音也逐段。
      const sent = await deliverReplyParts({
        channel: 'c2c',
        targetId: openid,
        userOpenid: openid,
        msgId,
        text: outbound,
        routeKey: active.presetKey,
        requestId,
        voiceEnabled: voicePlan.action === 'send',
      })
      Object.assign(delivery, sent)
      if (stickerMark.matched) await sendStickerAuto({ channel: 'private', targetId: openid, msgId, tag: stickerMark.tag, log })
      remember(openid, content, cleanReply, effectiveContextTurns(active.presetKey))
      stats.totalReplies += 1
      // v1.11.0：真回复了 → 负债 *= 0.3、passStreak 清零（含 must-send 场景）。
      await settleReplySent(decidePlan, { requestId, channel: 'c2c', userHash: hashPrefix(openid, 8) })
      log('info', 'c2c_reply', {
        requestId,
        openid,
        msgId: truncate(msgId, 80),
        msgSeq: delivery.sent[0]?.seq ?? 1,
        splitParts: delivery.parts.length,
        splitSent: delivery.sentCount,
        splitFallback: delivery.fallback,
        voiceSent: delivery.voiceSent,
        voiceFailed: delivery.voiceFailed,
        route: usedLabel,
        personaRoute: activePersona.route || active.presetKey,
        personaFile: activePersona.name || '',
        fallback: result.fallback === true,
        modelMs: result.durationMs,
        totalMs: Date.now() - started,
        replyChars: countChars(cleanReply),
        debug: runtime.debug === true,
        warmup: Boolean(warm),
        channel: availability.state,
        kbHits: result.kb?.hits ?? null,
        web: result.kb?.web ?? null,
        finishReason: result.finishReason ?? null,
        apiStatus: delivery.sent[0]?.status ?? null,
        apiMessageId: null,
        identityLeak: leak.count,
        identityLeakCount,
        vision: usedVision,
        visionImageCount: usedVision ? visionAttempt.imageCount : 0,
        visionImageBytes: usedVision ? visionAttempt.imageBytes : 0,
        visionDegraded: visionAttempt.degraded,
        visionDegradeReason: visionAttempt.degradeReason,
        maxTokensUsed: usedVision
          ? visionAttempt.maxTokensUsed
          : (result.fallback === true ? active.fallback.maxTokens : active.primary.maxTokens),
        quotaUsed: quotaUsage.used ?? null,
        quotaLimit: quotaCheck ? quotaCheck.limit : null,
        quotaEstimated: quotaUsage.estimated === true,
        quotaWarn: Boolean(quotaWarnLine),
        text: truncate(cleanReply, 300),
      })
    } catch (error) {
      log('error', 'c2c_send_failed', {
        requestId,
        openid,
        msgId: truncate(msgId, 80),
        msgSeq: delivery.sent[0]?.seq ?? null,
        error: errorText(error),
      })
    }

    // t7：模型发起的只读查库标记——主回复发出后再补一条结果（白名单执行器，默认关 + ≤5/min）。
    if (queryCall.called && queryCall.tokens.length > 0) {
      const queryRun = await executeQueryMarkers({
        tokens: queryCall.tokens,
        sessionKey: `c2c:${openid}`,
        sendText: digestC2CSend,
        limiter: queryLimiter,
        stateDir: STATE_DIR,
        log,
      })
      log('info', 'query_block_done', { requestId, openid, executed: queryRun.executed, skipped: queryRun.skipped.length })
    }
  }

  // -------------------------------------------------------------------------
  // 群聊：GROUP_AT_MESSAGE_CREATE（@ 触发）+ GROUP_MESSAGE_CREATE（全量模式，需平台开启）
  // 与私聊共用：可用性门 → 指令 → 配额 → 人设/表情/视觉 → 模型 → 回复。
  // 差异：@ 清洗、群白名单、成员/群双档限流、群+用户双计配额、群上下文隔离、
  //       user 前置追加群约束、发送走 /v2/groups/{group_openid}/messages（带 msg_id + msg_seq）。
  // v0.2.7：infinity 模式下，非 @ 群消息进群记忆并按概率/关键词自由发言（限速）。
  // -------------------------------------------------------------------------
  async function handleGroupMessage(event, options = {}) {
    const data = event?.data
    if (!data || typeof data !== 'object') return
    const freeSpeak = options.freeSpeak === true
    const fullMessage = options.fullMessage === true
    // 自由发言回复：全量模式判定通过后置 true，后面的限流/可用性/配额分支改成静默处理。
    let freeReply = freeSpeak
    // v0.3.5：本条自由发言的判定结果（用于回复成功后进入/刷新活跃态；只认真实向量命中）。
    let freeDecision = null
    // t16：语义未命中低概率接话命中位（floor 以下抽签命中 → 照常生成，压过 skip 与模型自决）。
    let missHit = false
    const settings = resolveGroupSettings(currentSource)
    if (!settings.enabled) {
      log('warn', 'group_event_ignored', { note: 'allowGroups=false（群聊未启用）' })
      return
    }
    const author = isObject(data.author) ? data.author : {}
    // v0.2.9：群内身份（官方 schema：member | admin | owner）。
    // 缺失/未知一律按 member（保守：宁可少给权限）；缺失时在指令分发处记一次 group_role_missing。
    const rawGroupRole = String(author.member_role ?? author.memberRole ?? '').trim().toLowerCase()
    const groupRoleMissing = !rawGroupRole
    const groupRole = rawGroupRole === 'owner' || rawGroupRole === 'admin' ? rawGroupRole : 'member'
    const isGroupAdmin = groupRole === 'owner' || groupRole === 'admin'
    const groupOpenid = String(data.group_openid ?? data.groupOpenId ?? '').trim()
    const memberOpenid = String(
      author.member_openid ?? author.user_openid ?? author.id ?? '',
    ).trim()
    const msgId = String(data.id ?? '').trim()
    const timestamp = String(data.timestamp ?? '').trim()

    if (!groupOpenid || !memberOpenid) {
      log('warn', 'group_ignored_missing_id', {
        groupOpenid: groupOpenid ? truncate(groupOpenid, 80) : '(none)',
        memberOpenid: memberOpenid ? truncate(memberOpenid, 80) : '(none)',
      })
      return
    }
        const botReasonGroup = botAuthorReason(author, settings)
        if (botReasonGroup) {
          log('info', 'group_ignored_bot_author', {
            groupOpenid: truncate(groupOpenid, 80),
            author: truncate(String(author.username ?? ''), 40),
            reason: botReasonGroup,
          })
          return
        }
    // 群白名单：空 = 所有群；非空 = 只服务列出的 group_openid。
    if (!settings.allowAllGroups && !settings.allowedGroupIds.includes(groupOpenid)) {
      log('info', 'group_not_allowed', {
        groupOpenid: truncate(groupOpenid, 80),
        allowed: settings.allowedGroupIds.length,
      })
      return
    }
    if (!msgId) {
      log('warn', 'group_ignored_missing_msg_id', { groupOpenid: truncate(groupOpenid, 80) })
      return
    }
    // 全量模式事件单独去重（不占 @ 事件的去重位），否则同一条 @ 消息的两个事件会互相顶掉。
    if (fullMessage && isDuplicateIn(seenFullMessages, msgId)) {
      log('info', 'ignored_duplicate_full', {
        groupOpenid: truncate(groupOpenid, 80),
        msgId: truncate(msgId, 80),
      })
      return
    }

    const rawContent = String(data.content ?? '').replace(/\u0000/g, '').trim()
    const attachments = Array.isArray(data.attachments) ? data.attachments : []
    const attachmentInfo = detectAttachments(attachments)
    const cleaned = cleanGroupMentions(rawContent)
    let content = cleaned.text
      || (attachmentInfo.total > 0 ? '（只发了附件，没有文字）' : '')
    // t65 打包聊天记录（群侧同款）：forward 节点文本当文字用（上限截断；失败回退不崩）
    const forwardText = parseForwardText(attachments)
    if (forwardText) content = cleaned.text ? `${cleaned.text}\n${forwardText}` : forwardText
    const contextKey = contextKeyOf({ channel: 'group', groupOpenid, memberOpenid })
    const infinityOn = infinityEnabledNow()

    // v0.2.8：全量群消息（GROUP_MESSAGE_CREATE）在 infinity 关闭时默认完全不处理：
    //   不写群记忆、不调模型、不回复、不计配额。只留一条 group_full_msg_ignored
    //   （同群 60s 最多 1 条；字段只有 groupOpenid/memberOpenid/chars，不含正文）。
    // 例外：mentions 里含机器人自己（等于「@ 了机器人」但由全量事件推送）→ 当普通 @ 消息处理。
    // 回滚开关：infinity.ignoreFullMessagesWhenOff=false 时退回旧行为（仍写群记忆，但不发言）。
    let mentionAsAt = false
    let atOthers = false
    // v0.3.9 修复：**@ 消息在「接收所有消息」模式下由 GROUP_MESSAGE_CREATE 推送**，
    // 以前只在 infinity 关闭时才做 mentions 判定 → infinity 开启时 @ 消息被当成普通消息走向量判定 → 擦边不回。
    // 现在无论 infinity 开关，先判「是否 @ 了机器人」：命中就按普通 @ 消息处理（正常回复）。
    if (fullMessage) {
      const botId = String(source.botOpenid ?? '').trim()
      const botMemberIds = Array.isArray(source.botMemberOpenids) ? source.botMemberOpenids.map((v) => String(v ?? '').trim()).filter(Boolean) : []
      const selfOpenids = [...(botId ? [botId] : []), ...botMemberIds]
      const mentionByArr = messageMentionsSelf(data, { selfOpenids })
      const markers = Array.from(rawContent.matchAll(/<@!?([^>\s]{2,64})>/g)).map((m) => m[1])
      // v0.3.9b：QQ 群消息里的 @ 标记用的是 **成员 openid**（32 位哈希），与 /users/@me 的数值 id 不同域。
      //   只认「标记 id ∈ 机器人自身 id 集合」，**不再猜**——否则群里 @ 别人也会被当成 @ 机器人，
      //   表现为「别人聊天时机器人一直插话（通道关闭时尤其明显）」。
      const markerIds = new Set(selfOpenids)
      const mentionByMarkup = markers.some((id) => markerIds.has(id) || markerIds.has(id.replace(/^!/, '')))
      mentionAsAt = mentionByArr || mentionByMarkup
      // v0.3.9c：@ 的是别人（有标记但不是我）→ 这条不是对我说的，整条跳过（不回复、不插话）。
      atOthers = !mentionAsAt && markers.length > 0
      if (markers.length > 0) {
        log('info', 'group_at_probe', {
          groupOpenid: truncate(groupOpenid, 80),
          memberOpenid: truncate(memberOpenid, 80),
          markers: markers.slice(0, 3).map((v) => truncate(v, 40)),
          mentionCount: Array.isArray(data.mentions) ? data.mentions.length : 0,
          botId: truncate(botId, 40),
          matched: mentionAsAt,
          atOthers,
          chars: countChars(content),
        })
      }
      if (mentionAsAt) {
        log('info', 'group_full_msg_mention_as_at', {
          groupOpenid: truncate(groupOpenid, 80),
          memberOpenid: truncate(memberOpenid, 80),
          byArray: mentionByArr,
          byMarkup: mentionByMarkup,
          chars: countChars(content),
        })
      }
      if (atOthers) {
        log('info', 'group_at_others_skip', {
          groupOpenid: truncate(groupOpenid, 80),
          memberOpenid: truncate(memberOpenid, 80),
          chars: countChars(content),
        })
        return
      }
    }
    if (fullMessage && !mentionAsAt && !infinityOn && infinityConfig.ignoreFullMessagesWhenOff !== false && options.proactive !== true) {
      // t34 C1：观察式接话——非@消息不立即回复，剥掉提及标记后进观察队列 + 写群记忆（供活跃度）。
      // 2026-11-09：观察队列不受 60s 日志节流影响，每条非@消息都要入队，否则 C1 几乎收不到样本。
      const observeCfg = resolveObserveConfig(currentSource)
      if (observeCfg.enabled) {
        const text = stripMentions(content)
        if (text) {
          try {
            ensureGroupMemoryLoaded(groupOpenid)
            groupMemory.push(groupOpenid, { openid: memberOpenid, nickname: String(author?.username ?? '').trim(), text, ts: Date.now() })
            scheduleGroupMemorySave(groupOpenid)
          } catch (error) {
            log('warn', 'observe_memory_failed', { groupOpenid: truncate(groupOpenid, 80), error: errorText(error) })
          }
          observeQueue.record({ groupId: groupOpenid, openid: memberOpenid, nickname: String(author?.username ?? '').trim(), text, ts: Date.now() })
          log('info', 'observe_queued', {
            groupOpenid: truncate(groupOpenid, 80),
            chars: countChars(text),
            unread: observeQueue.peek(groupOpenid).length,
          })
        }
        return
      }
      if (fullIgnoreLogGate.allow(groupOpenid)) {
        log('info', 'group_full_msg_ignored', {
          groupOpenid: truncate(groupOpenid, 80),
          memberOpenid: truncate(memberOpenid, 80),
          chars: countChars(content),
          reason: 'infinity_off',
        })
      }
      return
    }

    if (options.proactive !== true) stats.totalMessages += 1
    // t59：表情包/图片收到即存（本地缓存去重+上限 LRU）——放在 t55 skip 闸前，被跳过的纯表情也入档
    const savedSticker = await saveStickerFromAttachments({ attachments, channel: 'group', sender: memberOpenid })
  {
    const hasVideoish = (attachments || []).some((a) => isGifAttachment(a)) || (attachmentInfo?.counts?.video ?? 0) > 0
    if (!hasVideoish) for (const st of savedSticker?.saved ?? []) void autoTagSticker({ id: st.id, filePath: st.filePath, requestId: null, log })
  }

    // t55 表情包定向误判小修：纯图片附件（表情包）且无文字、无 @、无引用 → 不进判定链零回复
    // （连群记忆也不写，避免占位句刷记忆）；GIF/视频/语音各自管线豁免；私聊不变。
    const replyReference = data.message_reference ?? data.reference ?? data.referMsg ?? data.reply ?? null
    if (options.proactive !== true && shouldSkipAttachmentReply({
      rawContent,
      attachmentInfo,
      attachments,
      at: mentionAsAt,
      reference: replyReference,
    })) {
      // t61 选择性回复：入站表情包/纯图片先做向量匹配——余弦 top-1 ≥阈值(QQBOT_STICKER_MIN_SIM 默认0.75)
      // → 回一张库内匹配表情包（既有 sendDigestImage file_type=1 通道）；<阈值/embed 失败 → 维持 t55 零回复。
      // （GIF 不走此闸（t55 豁免），且按 rev1：GIF 答案只打标+hint，不触发任何 sendImage。）
      let selective = { hit: null, score: 0, degraded: false, reason: 'not_tried' }
      try {
        const firstImageUrl = (attachments || []).map((a) => String(a?.url ?? a?.data?.url ?? '')).find(Boolean) || ''
        const incomingStickerText = String(rawContent ?? '').trim()
          || (firstImageUrl ? (firstImageUrl.split('?')[0].split('/').pop() || '') : '')
        selective = await matchIncomingSticker(incomingStickerText, { minSim: stickerMinSim() })
      } catch (error) {
        selective = { hit: null, score: 0, degraded: true, reason: String(error?.message ?? error).slice(0, 60) }
      }
      if (selective.hit && selective.hit.file_path) {
        try {
          await sendDigestImage({ channel: 'group', targetId: groupOpenid, filePath: selective.hit.file_path, msgId, msgSeq: nextSeqForMsgId(msgId) })
          log('info', 'sticker_selective_reply', {
            groupOpenid: truncate(groupOpenid, 80),
            memberOpenid: truncate(memberOpenid, 80),
            score: selective.score,
            id: selective.hit.id,
            degraded: selective.degraded === true,
            threshold: stickerMinSim(),
          })
        } catch (error) {
          log('warn', 'sticker_selective_reply_failed', { groupOpenid: truncate(groupOpenid, 80), error: String(error?.message ?? error).slice(0, 80) })
        }
        return
      }
      log('info', 'skip_attachment_only', {
        requestId: randomUUID(),
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        images: attachmentInfo.counts.image ?? 0,
        chars: countChars(content),
        simScore: selective.score ?? 0,
        simReason: selective.reason ?? '',
      })
      return
    }

    // v0.2.7 群记忆：不论是否 @ 都记（infinity 关闭时不记），AT/full 双事件按 msgId 只记一次。
    // v0.2.8：ignoreFullMessagesWhenOff=false 时，infinity 关闭也照旧写群记忆（只记忆、不发言）。
    // t18：主动发言是合成事件，不写群记忆（不是成员消息）。
    const rememberDespiteOff = fullMessage && !infinityOn && infinityConfig.ignoreFullMessagesWhenOff === false
    if (options.proactive !== true && (infinityOn || rememberDespiteOff) && !isDuplicateIn(seenMemoryMsgIds, msgId)) {
      // v0.3.3：先懒加载本群旧记忆（第一次收到本群消息时读盘），再 push，再防抖落盘。
      ensureGroupMemoryLoaded(groupOpenid)
      groupMemory.push(groupOpenid, {
        openid: memberOpenid,
        nick: String(author.username ?? '').trim(),
        text: content,
        ts: Date.now(),
      })
      scheduleGroupMemorySave(groupOpenid)
    }

    // t18 主动发言（NHPP 采样触发的合成事件）：不走 freeSpeak/floor 判定（不是用户消息），
    // 直接落入下方公共生成链——限流/可用性/配额/reply-decision 全部照常（不绕过门禁）。
    if (options.proactive === true) {
      log('info', 'proactive_dispatch', {
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        msgId: truncate(msgId, 80),
        chars: countChars(content),
      })
    } else if (fullMessage && !mentionAsAt && !replyReference) {
      // 全量模式：只有 infinity（且联网 API）才允许自由发言；否则只进群记忆，不打扰群。
      // t55：带引用回复的（表情包引用它/它）同 @ 一样绕开 floor 自由发言闸，走定向回复路径。
      if (!infinityActiveNow()) {
        log('info', 'group_full_message_memory_only', {
          groupOpenid: truncate(groupOpenid, 80),
          memberOpenid: truncate(memberOpenid, 80),
          infinity: infinityEnabledNow(),
          route: currentActiveRoutes().presetKey,
          chars: countChars(content),
        })
        return
      }
      // v0.3.4：mode=vector|hybrid 时这里是异步判定（打本地 embedding 8090；失败/超时自动回退关键词）。
      const decision = await freeSpeakGate.decideAsync({
        groupOpenid,
        memberOpenid,
        text: content,
      })
      // 向量判定日志：只记分数/阈值/命中锚点/耗时，不记消息原文。降级单独记 warn（闸门内 60s 去重）。
      if (infinityConfig.mode !== 'keyword') {
        log('info', 'infinity_vector_decision', {
          groupOpenid: truncate(groupOpenid, 80),
          score: decision.score ?? null,
          threshold: decision.threshold ?? infinityConfig.vector.threshold,
          topAnchor: truncate(decision.topAnchor || '', 40),
          matched: decision.matched === true,
          ms: decision.ms ?? null,
          cached: decision.cached === true,
          mode: infinityConfig.mode,
          fallback: decision.fallback === true,
          reason: decision.reason,
        })
      }
      // v0.3.5：活跃期内（用 0.45 判定）单独记一条，便于核对「这条是在活跃态里接的」。
      if (decision.active === true) {
        log('info', 'infinity_active_decision', {
          groupOpenid: truncate(groupOpenid, 80),
          active: true,
          threshold: decision.threshold,
          score: decision.score ?? null,
          matched: decision.matched === true,
          remainingMs: Math.max(0, Math.floor(Number(decision.activeRemainingMs) || 0)),
        })
      }
      // v1.11.0：向量 floor 先筛——相似度 < floor 的非关键词消息「不生成」（省钱、也不打扰）。
      // modelDecide.enabled=true 时，score ∈ [floor, threshold) 的消息也会生成给模型自决（C 混合 B）；
      // 随机 p 抽签（not_selected）不算过 floor，仍按旧逻辑沉默。
      const decideCfg = modelDecideConfig()
      const floorGate = decideFloorGate({
        score: decision.score,
        floor: infinityConfig.vector.floor,
        keywordMatched: decision.reason === 'keyword'
          || decision.reason === 'vector_keyword_boost'
          || decision.reason === 'always_group',
      })
      // 闸门自己已经决定要接话（always_group / random）时不被 floor 推翻，只在闸门没给「接」时才拦。
      // t16 语义未命中低概率接话：floor 以下不再无条件 skip——按 REPLY_MISS_CHANCE（默认 0.10，
      // QQBOT_REPLY_MISS_CHANCE 可配）抽签，命中则照常接话（log reply_miss_chance）。
      if (!floorGate.eligible && decision.speak !== true) {
        const miss = rollMissChance({ chance: resolveMissChance(), rand: Math.random })
        if (miss.hit) {
          missHit = true
          log('info', 'reply_miss_chance', {
            groupOpenid: truncate(groupOpenid, 80),
            score: decision.score ?? null,
            floor: infinityConfig.vector.floor,
            p: miss.p,
            roll: Math.round(miss.roll * 1000) / 1000,
            note: '语义未命中低概率接话：抽签命中，继续生成',
          })
        } else {
          logBelowFloor({
            key: debtKeyFor({ groupId: groupOpenid }),
            score: decision.score ?? null,
            ctx: { channel: 'group', groupHash: hashPrefix(groupOpenid, 8), memberHash: hashPrefix(memberOpenid, 8) },
          })
          return
        }
      }
      const floorElevates = decideCfg.enabled
        && decision.speak !== true
        && decision.reason === 'vector_below_threshold'
        && floorGate.gate === 'vector'
      if (decision.speak !== true && !floorElevates && !missHit) {
        log('info', 'infinity_skip', {
          groupOpenid: truncate(groupOpenid, 80),
          memberOpenid: truncate(memberOpenid, 80),
          reason: decision.reason,
          roll: decision.roll,
          p: infinityConfig.p,
          chars: countChars(content),
        })
        return
      }
      // 宽限 1.2s：这条要是 @ 了机器人，@ 事件会先接管，别回两遍
      await sleep(1200)
      if (atHandledMsgIds.has(msgId)) {
        log('info', 'infinity_skip_at_handled', {
          groupOpenid: truncate(groupOpenid, 80),
          msgId: truncate(msgId, 80),
        })
        return
      }
      freeSpeakGate.commit({ groupOpenid, memberOpenid })
      freeDecision = decision
      freeReply = true
      log('info', 'infinity_speak', {
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        reason: decision.reason,
        roll: decision.roll,
        p: infinityConfig.p,
        mode: infinityConfig.mode,
        score: decision.score ?? null,
        threshold: decision.threshold ?? null,
        fallback: decision.fallback === true,
        chars: countChars(content),
      })
    } else if (mentionAsAt) {
      // v0.2.8：全量事件里的「@ 了机器人」当普通 @ 消息处理。
      // 宽限 1.2s：同一条消息若另有 GROUP_AT_MESSAGE_CREATE，让 @ 事件先接管，避免回两遍。
      await sleep(1200)
      if (atHandledMsgIds.has(msgId)) {
        log('info', 'group_full_msg_mention_at_handled', {
          groupOpenid: truncate(groupOpenid, 80),
          msgId: truncate(msgId, 80),
        })
        return
      }
      if (isDuplicate(msgId)) {
        log('info', 'ignored_duplicate', {
          channel: 'group',
          groupOpenid: truncate(groupOpenid, 80),
          msgId: truncate(msgId, 80),
        })
        return
      }
      atHandledMsgIds.set(msgId, Date.now())
      while (atHandledMsgIds.size > MAX_SEEN) {
        const oldest = atHandledMsgIds.keys().next().value
        if (oldest === undefined) break
        atHandledMsgIds.delete(oldest)
      }
      log('info', 'group_full_msg_mention_as_at', {
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        msgId: truncate(msgId, 80),
        chars: countChars(content),
      })
    } else {
      // @ 事件：先登记「这条已由 @ 处理」，再走原有去重
      atHandledMsgIds.set(msgId, Date.now())
      while (atHandledMsgIds.size > MAX_SEEN) {
        const oldest = atHandledMsgIds.keys().next().value
        if (oldest === undefined) break
        atHandledMsgIds.delete(oldest)
      }
      if (isDuplicate(msgId)) {
        log('info', 'ignored_duplicate', {
          channel: 'group',
          groupOpenid: truncate(groupOpenid, 80),
          msgId: truncate(msgId, 80),
        })
        return
      }
    }

    // v0.3.7 指令优先级门：与私聊一致，在限流/可用性/配额之前处理；命中即执行回执并 return，
    // 所以 isGroupRateLimited / markGroupReply 对指令完全不可达（指令不占冷却、不刷新成员冷却时间戳）。
    // 权限差异由 commands.mjs 按 channel=group 判定。
    // 全量模式（非 @）消息一律不解析指令，避免群友随口一句 /model 改全局档位；
    // v0.2.8：全量事件里「@ 了机器人」的那条已按 @ 消息处理，允许解析指令。
    // t41 赛博搬屎：群侧同款——显式指令接管并 return，非显式零行为变化。
    // t64：发送闭包抽出——显式触发与模型 [DIGEST] 标记两条路径共用（同意门在 tryDigestPush 内）。
    const digestGroupSend = async (t) => { await sendGroupMessage(groupOpenid, t, msgId, nextSeqForMsgId(msgId)) }
    // t46：缓存真图逐张发出（file_type=1）；msg_seq 与文字推送同计数器递增（同 msg_id 多条必须不同 seq）。
    const digestGroupSendImage = async ({ filePath }) => {
      try {
        const sent = await sendDigestImage({ channel: 'group', targetId: groupOpenid, filePath, msgId, msgSeq: nextSeqForMsgId(msgId) })
        log('info', 'digest_image_sent', { groupOpenid, status: sent.status })
      } catch (error) {
        log('warn', 'digest_image_failed', { groupOpenid, error: errorText(error) })
        throw error
      }
    }
    // 2026-11-09：群内搬屎必须 @ 机器人才触发（避免非@消息误触发）；私聊不受此限。
    if (isExplicitTrigger(content) && (!fullMessage || mentionAsAt)) {
      const pulled = await runDigestPullForGroup(groupOpenid)
      await digestGroupSend(pulled.text)
      return
    }
    const digestGroup = await tryDigestPush({
        dailyReport: true,
      text: content,
      sessionKey: `group:${groupOpenid}:${memberOpenid}`,
      // t64 同意门：按群 openid 独立存状态；确认权限=群主/管理员（groupRole，缺失保守按 member）。
      scope: 'group',
      key: groupOpenid,
      memberRole: groupRole,
      stateDir: STATE_DIR,
      send: digestGroupSend,
      sendImage: digestGroupSendImage,
    })
    if (digestGroup.handled) return
    // t59：/表情包 显式指令（群侧同款）——出站 sendDigestImage file_type=1，msg_seq 与文字同计数器递增
    const stickerCmd = await handleStickerCommand({
      text: content,
      channel: 'group',
      targetId: groupOpenid,
      msgId,
      // msg_seq 惰性取号（只在真发送的闭包内），避免顶层 eager 烧计数器污染拆条 seq
      sendText: async (t) => { await sendGroupMessage(groupOpenid, t, msgId, nextSeqForMsgId(msgId)) },
      sendImage: async ({ filePath }) => {
        await sendDigestImage({ channel: 'group', targetId: groupOpenid, filePath, msgId, msgSeq: nextSeqForMsgId(msgId) })
      },
    })
    if (stickerCmd.handled) return
    // t7：/查询 只读查库指令（群侧同款；人工触发，白名单执行器）
    // t11：与其它指令同款紧急关断门（QQBOT_COMMANDS=off / state\commands.disabled）
    const queryCmd = await handleQueryCommand({
      text: content,
      channel: 'group',
      targetId: groupOpenid,
      stateDir: STATE_DIR,
      log,
      commandsDisabled: COMMANDS_DISABLED,
      sendText: async (t) => { await sendGroupMessage(groupOpenid, t, msgId, nextSeqForMsgId(msgId)) },
    })
    if (queryCmd.handled) return
    // t53 语音消息（群侧同款）：转写成功 → 文本当本条消息内容；失败 → 既有占位不崩。
    let voiceText = ''
    if (attachmentInfo.counts.audio > 0) {
      const voiceUrl = firstVoiceUrl(attachments)
      if (voiceUrl) {
        const vr = await transcribeVoiceAttachment({ url: voiceUrl, enabled: resolveAsrEnabled(currentSource) })
        if (vr.ok && vr.text) {
          voiceText = vr.text.slice(0, MAX_INPUT_CHARS)
          content = cleaned.text ? `${cleaned.text}（语音说：${voiceText}）` : voiceText
          log('info', 'voice_transcribed', { groupOpenid, memberOpenid, format: vr.format, chars: voiceText.length })
        } else {
          log('info', 'voice_transcribe_skipped', { groupOpenid, memberOpenid, reason: vr.reason })
        }
      }
    }

    // t32：/recall [n]（仅 owner；只撤该群、2 分钟窗口内、机器人自己发的消息）。
    {
      // t42 W1：入站事实抽取（异步、不阻塞；角色扮演跳过；memory.enabled=false 直接返回）。
      void scheduleMemoryExtract({ source: currentSource, memberOpenid, scope: 'group', text: stripMentions(content), log })
        .catch((error) => log('warn', 'memory_extract_failed', { error: errorText(error) }))
      // t41 W3：记忆指令秒回（不派发模型回合）。
      if (memoryEnabled(currentSource)) {
        const memCmd = parseMemoryCommand(content)
        if (memCmd.cmd) {
          const out = runMemoryCommand(memCmd, { dir: resolveStructMemoryConfig(currentSource).dir, memberOpenid, scope: 'group' })
          if (out.reply) await sendGroupMessage(groupOpenid, out.reply, msgId)
          return
        }
      }
      // t38 F2：共享会话落库（与 session.mode 无关都写，供切换；失败只 warn，不打印正文）。
      try {
        const sharedText = stripMentions(content)
        if (sharedText) {
          const saved = appendShared(sharedFilePath(STATE_DIR), { ts: Date.now(), group: groupOpenid, scope: 'group', authorOpenid: memberOpenid, text: sharedText })
          if (saved.written) log('info', 'shared_recorded', { scope: 'group', entries: saved.count, chars: countChars(sharedText) })
        }
      } catch (error) {
        log('warn', 'shared_persist_failed', { scope: 'group', error: errorText(error) })
      }
      // t49：/digest 手动拉取（owner；自动日报已关，只由显式命令触发）。
      if (/^[／/]?digest$/iu.test(String(content || '').trim())) {
        if (!(owner?.openid && owner.openid === memberOpenid)) {
          await sendGroupMessage(groupOpenid, '搬屎只有 owner 能拉。', msgId)
          return
        }
        const pulled = await runDigestPullForGroup(groupOpenid)
        await sendGroupMessage(groupOpenid, pulled.text, msgId)
        return
      }
      const recallCmd = parseRecallCommand(content)
      if (recallCmd.matched) {
        if (!(owner?.openid && owner.openid === memberOpenid)) {
          await sendGroupMessage(groupOpenid, '撤回只有 owner 能用。', msgId)
          return
        }
        const recallResult = await recallGroupMessages({
          buffer: recallBuffer,
          groupId: groupOpenid,
          count: recallCmd.count,
          deleteFn: (messageId) => deleteGroupMessage(groupOpenid, messageId),
          delayMs: RECALL_DELAY_MS,
        })
        log('info', 'recall_attempt', { groupOpenid: truncate(groupOpenid, 80), count: recallCmd.count, trigger: 'owner' })
        log('info', 'recall_done', {
          groupOpenid: truncate(groupOpenid, 80),
          requested: recallResult.requested,
          ok: recallResult.ok,
          expired: recallResult.expired,
          failedCodes: recallResult.failed.map((item) => item.code),
          trigger: 'owner',
        })
        await sendGroupMessage(groupOpenid, recallReplyText(recallResult), msgId)
        return
      }
    }
    if (!COMMANDS_DISABLED && content && (!fullMessage || mentionAsAt)) {
      const parsedCommand = parseCommand(content)
      if (parsedCommand) {
        // v0.2.9：member_role 缺失 → 按 member 处理（保守），同群 60s 最多记一条。
        if (groupRoleMissing && groupRoleMissingLogGate.allow(groupOpenid)) {
          log('info', 'group_role_missing', {
            groupOpenid: truncate(groupOpenid, 80),
            memberOpenid: truncate(memberOpenid, 80),
            role: 'member',
            note: 'author.member_role 缺失，按普通成员处理（不改设置）',
          })
        }
        await dispatchCommand(parsedCommand, memberOpenid, msgId, {
          channel: 'group',
          groupOpenid,
          contextKey,
          groupRole,
          isGroupAdmin,
        })
        return
      }
    }

    const inputChars = countChars(content)
    if (inputChars > MAX_INPUT_CHARS) {
      log('info', 'group_ignored_too_long', {
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        chars: inputChars,
        limit: MAX_INPUT_CHARS,
      })
      return
    }

    // 双档限流：成员（默认 3s）+ 群（默认 2s）；指令不占限流。
    if (isGroupRateLimited(groupOpenid, memberOpenid, settings)) {
      // 命中后回一句限流提示（同一群 30s 内只回一次），不再静默丢弃；自由发言/主动发言命中则静默。
      if (!freeReply && options.proactive !== true) await replyRateLimitHit({ channel: 'group', memberOpenid, groupOpenid, msgId })
      else log('info', options.proactive === true ? 'proactive_skip' : 'infinity_skip', {
        reason: 'group_rate_limit',
        groupOpenid: truncate(groupOpenid, 80),
      })
      return
    }
    markGroupReply(groupOpenid, memberOpenid)

    const availability = currentAvailability()
    const isOwnerUser = Boolean(owner.openid) && owner.openid === memberOpenid
    const isAllowedUser = allowedOpenIds.has(memberOpenid)
    if (!AVAILABILITY_DISABLED
      && shouldBlockChat(availability, { isOwner: isOwnerUser, isAllowed: isAllowedUser })) {
      // 自由发言/主动发言不往群里发「下班/检修」文案，避免每条都刷；@ 消息照旧提示。
      if (freeReply || options.proactive === true) {
        log('info', options.proactive === true ? 'proactive_skip' : 'infinity_skip', {
          reason: 'channel_unavailable',
          state: availability.state,
          groupOpenid: truncate(groupOpenid, 80),
        })
        return
      }
      const text = sanitizeReply(groupUnavailableReply(availability))
      try {
        const sent = await sendGroupMessage(groupOpenid, text, msgId)
        log('info', 'group_unavailable_reply', {
          groupOpenid: truncate(groupOpenid, 80),
          memberOpenid: truncate(memberOpenid, 80),
          state: availability.state,
          stateSource: availability.stateSource,
          maintenance: availability.maintenance.active,
          status: sent.status,
          replyChars: countChars(text),
        })
      } catch (error) {
        log('error', 'group_unavailable_send_failed', {
          groupOpenid: truncate(groupOpenid, 80),
          state: availability.state,
          error: errorText(error),
        })
      }
      return
    }

    // 只有 @ 没有正文：回一句轻提示，不调模型、不计配额。
    if (!content) {
      if (freeReply) return
      const text = GROUP_EMPTY_MENTION_REPLY
      try {
        const sent = await sendGroupMessage(groupOpenid, text, msgId)
        log('info', 'group_empty_mention_reply', {
          groupOpenid: truncate(groupOpenid, 80),
          memberOpenid: truncate(memberOpenid, 80),
          status: sent.status,
          replyChars: countChars(text),
          modelCalled: false,
        })
      } catch (error) {
        log('error', 'group_empty_mention_send_failed', {
          groupOpenid: truncate(groupOpenid, 80),
          error: errorText(error),
        })
      }
      return
    }

    // 配额闸门：同一条请求同时检查「群」与「用户」，任一超限即拦截；
    // 判定在模型调用之前，拦截时上游 0 请求。
    const quotaSubjects = groupQuotaSubjects(data)
    const quotaSettings = quotaSettingsOf(currentSource)
    let quotaBlock = null
    if (quotaSettings.enabled) {
      for (const subject of quotaSubjects) {
        const limits = quotaLimitsFor(quotaSettings, {
          scope: subject.scope,
          key: subject.key,
          ownerOpenId: owner.openid,
        })
        const check = checkQuota({
          scope: subject.scope,
          key: subject.key,
          limits,
          state: quotaStore.state(),
          nowMs: Date.now(),
        })
        if (!check.allowed) {
          quotaBlock = check
          break
        }
      }
    }
    if (quotaBlock) {
      log('warn', 'group_quota_blocked', {
        scope: quotaBlock.scope,
        key: truncate(quotaBlock.key, 48),
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        used: quotaBlock.used,
        limit: quotaBlock.limit,
        remaining: quotaBlock.remaining,
        exempt: quotaBlock.exempt,
        msgId: truncate(msgId, 80),
      })
      const text = sanitizeReply(blockedTextFor(quotaBlock.scope, {
        used: quotaBlock.used,
        limit: quotaBlock.limit,
      }))
      if (freeReply) {
        log('info', 'infinity_skip', {
          reason: 'quota_blocked',
          scope: quotaBlock.scope,
          groupOpenid: truncate(groupOpenid, 80),
        })
        return
      }
      try {
        const sent = await sendGroupMessage(groupOpenid, text, msgId)
        log('info', 'group_quota_blocked_reply', {
          scope: quotaBlock.scope,
          key: truncate(quotaBlock.key, 48),
          status: sent.status,
          replyChars: countChars(text),
          modelCalled: false,
        })
      } catch (error) {
        log('error', 'group_quota_blocked_send_failed', {
          scope: quotaBlock.scope,
          error: errorText(error),
        })
      }
      return
    }

    // v0.2.7：infinity 生效时群上下文轮数不限（Infinity），仍受 contextTokenBudget 约束。
    const active = currentActiveRoutes()
    const groupTurns = infinityActiveNow(active.presetKey)
      ? Infinity
      : resolveGroupContextTurns(currentSource, runtime)
    // 群聊同样按当前 route 选人设，/model 切换后下一条群@立即生效。
    // v1.10.0：与私聊同一份 personaInjection（kb/raw 开关 + system/user 注入位置）。
    const injection = currentPersonaInjection()
    const activePersona = personaForRoute(currentPersonas, active.presetKey, injection)
    const requestId = randomUUID()
    const visionConfig = resolveVisionConfig(currentSource)
    const contextBudget = resolveBudgetForRoute(currentSource, active.presetKey)
    const history = getHistory(contextKey, groupTurns)
    // v0.2.7：infinity 时把群记忆（每群最近 N 条）拼进群约束，让机器人知道群里刚才在聊什么。
    // v0.3.3：读群记忆前先懒加载该群的持久化文件（仅 infinity 生效时有意义）。
    if (infinityActiveNow(active.presetKey)) ensureGroupMemoryLoaded(groupOpenid)
    const memoryBlock = infinityActiveNow(active.presetKey)
      ? buildGroupMemoryBlock(groupMemory.list(groupOpenid), { maxChars: 1200 })
      : ''
    const groupConstraint = memoryBlock ? `${GROUP_CHAT_CONSTRAINT}\n${memoryBlock}` : GROUP_CHAT_CONSTRAINT
    // 视频理解（异步 t13 + t30 URL 分支）：附件视频→t13；文本视频 URL→URL 管线（过 SSRF+分类才占位）；
    // 否则原路（videoPlan 为空 → planWebFetch 当网页回，零占位）。
    // t36 GIF 分支：无视频附件但有 GIF（官方 image/gif 或 NapCat *.gif）→ ffmpeg 抽帧走 t13 管线。
    // t57：GIF-only（无文字；引用定向豁免见下方 gifSilent 判定）→ 静默后台分析，结果 hint 并入后续 prompt（零外发）。
    const videoUrlList = extractUrls(content)
    const gifAttachment = attachmentInfo.counts.video > 0 ? null : (attachments || []).find(isGifAttachment)
    // t72：剥 QQ 内联标记后判空；@（mentionAsAt）与引用仍定向不静默
    // t62：@ 普通聊天不再立即回复 —— 入 observe 队列，由 proactiveTick 在随机刻派发。
    // 指令类（/digest、/recall、/表情包、/查询…）与显式搬运已在此点之前 handled 并 return。
    if (mentionAsAt && options.proactive !== true) {
      try {
        const atText = stripMentions(content)
        if (atText) {
          observeQueue.record({ groupId: groupOpenid, openid: memberOpenid, nickname: String(author?.username ?? '').trim(), text: atText, ts: Date.now(), at: true, msgId, msgSeq: options?.msgSeq })
          log('info', 'observe_queued', {
            groupOpenid: truncate(groupOpenid, 80),
            at: true,
            chars: countChars(atText),
            unread: observeQueue.peek(groupOpenid).length,
          })
          return
        }
      } catch (error) {
        log('warn', 'observe_at_queue_failed', { groupOpenid: truncate(groupOpenid, 80), error: errorText(error) })
      }
    }
    const gifSilent = isGifSilent(rawContent, { mentionAsAt, replyReference })
    const gifHintKey = `group:${groupOpenid}`
    const videoSendPlaceholder = async (placeholderText) => {
      try {
        const sent = await sendGroupMessage(groupOpenid, placeholderText || VIDEO_ASYNC_PLACEHOLDER, msgId)
        log('info', 'video_placeholder_sent', { requestId, groupOpenid, status: sent?.status })
      } catch (error) {
        log('warn', 'video_placeholder_failed', { requestId, groupOpenid, error: errorText(error) })
      }
    }
    const videoSendFollowup = async (text) => {
      const sent = await sendGroupMessage(groupOpenid, text, msgId)
      log('info', 'video_followup_sent', { requestId, groupOpenid, status: sent?.status, chars: countChars(text) })
    }
    const videoOnDone = ({ result, followupSent }) => {
      if (result?.ok) {
        log('info', 'video_read_ok', {
          requestId,
          groupOpenid,
          engine: result.engine,
          model: result.model,
          elapsedSec: result.elapsedSec,
          vramGB: result.vramGB,
          framesUsed: result.framesUsed,
          followupSent,
        })
      } else if (!['no_video', 'disabled', 'async_pending'].includes(result?.reason)) {
        log('warn', 'video_read_failed', {
          requestId,
          groupOpenid,
          reason: result?.reason,
          elapsedSec: result?.elapsedSec,
        })
      }
    }
    const videoFlow = attachmentInfo.counts.video > 0
      ? await startVideoAsync({
        attachments,
        config: resolveVideoConfig(),
        sendPlaceholder: videoSendPlaceholder,
        sendFollowup: videoSendFollowup,
        onDone: videoOnDone,
      })
      : gifAttachment
        ? (async () => {
          // t57：gifSilent → 零占位零观后感（silent 跳过外发），分析照常串行队列；
          // 先存 pending hint，完成改存结果 hint（失败清空，仅 onDone log 零外发）。
          const flow = await startVideoAsync({
            // 合成 attachment 标成 video/mp4：下载由 gifToMp4Buffer 接管（真实输入是 gif），标 video/* 才过 pickVideoAttachments。
            // kind='gif'：占位/pending/补发全走动图口径（零「视频/观后感」），与视频分支互斥不叠加。
            attachments: [{ content_type: 'video/mp4', url: String(gifAttachment.url ?? '') }],
            kind: 'gif',
            silent: gifSilent,
            config: resolveVideoConfig(),
            sendPlaceholder: videoSendPlaceholder,
            sendFollowup: videoSendFollowup,
            onDone: videoOnDone,
            downloadImpl: (target) => gifToMp4Buffer({ url: target, config: resolveVideoConfig() }),
          })
          if (gifSilent && flow.started) {
            setGifHint(gifHintKey, GIF_PENDING_HINT)
            flow.completion
              .then((done) => {
                if (done?.result?.ok) {
                  setGifHint(gifHintKey, buildGifResultHint(done.result.answer))
                  // t59：GIF 标签复用 t57 的 VL 答案（本条消息入库的每张都打标，供 /表情包 检索）
                  for (const s of savedSticker?.saved ?? []) setStickerTag(s.id, done.result.answer)
                } else {
                  clearGifHint(gifHintKey)
                }
              })
              .catch(() => clearGifHint(gifHintKey))
          }
          return flow
        })()
        : videoUrlList.length > 0
          ? await videoFlowFromUrl({
            urls: videoUrlList,
            config: resolveVideoConfig(),
            sendPlaceholder: videoSendPlaceholder,
            sendFollowup: videoSendFollowup,
            onDone: videoOnDone,
          })
          : { hint: '', reason: 'no_video', started: false, accepted: false }
    // t57：GIF-only 静默——分析已在后台，本条不外发任何消息（跳过抓页/判定/生成）。
    if (gifAttachment && gifSilent && videoFlow.started) {
      log('info', 'gif_silent_background', { requestId, groupOpenid: typeof groupOpenid === 'undefined' ? undefined : groupOpenid, openid: typeof openid === 'undefined' ? undefined : openid })
      return
    }
    const videoPlan = {
      hint: videoFlow.hint || peekGifHint(gifHintKey),
      pending: videoFlow.reason === 'async_pending',
      result: { ok: false, reason: videoFlow.reason },
    }
    // 网页抓取：与私聊同一套触发规则（/web≠off + 消息含 URL + 可注入路由）。
    // t30：URL 被视频管线接管（accepted）时跳过本条抓取；拒绝/未接管 → 原路当网页回。
    const webPlan = videoFlow.accepted === true
      ? { triggered: false, results: [], block: '', reason: 'video_url_taken' }
      : await planWebFetch({
        text: content,
        webMode: webModeOf(runtime),
        bare: active.primary?.bare === true || active.primary?.personaOnly === true,
      })
    if (webPlan.triggered) {
      for (const item of webPlan.results) {
        if (item.ok) {
          log('info', 'web_fetch_ok', {
            requestId,
            groupOpenid,
            url: truncate(item.url, 120),
            status: item.status,
            chars: item.chars,
            hops: item.hops?.length ?? 0,
            elapsedMs: item.elapsedMs,
          })
        } else {
          log('warn', 'web_fetch_failed', {
            requestId,
            groupOpenid,
            url: truncate(item.url, 120),
            reason: item.reason,
            detail: item.detail || '',
            hops: item.hops?.length ?? 0,
          })
        }
      }
    }
    // 群约束拼在 user 前置里（system 仍为空），人设文本不改。
    const buildEmojiPlan = (historyForPlan) => buildUserContent({
      persona: activePersona,
      history: historyForPlan,
      text: content,
      // t53：语音转写成功后，语音附件不再参与表情提示（同私聊）
      attachments: voiceText ? attachments.filter((a) => !isVoiceAttachment(a)) : attachments,
      source: currentSource,
      route: active.primary,
      switches: { kb: kbEnabledOf(runtime), web: webModeOf(runtime) !== 'off' },
      previousSignature: emojiHintSeen.get(contextKey) || '',
      constraint: groupConstraint,
      personaStyle: injection.style,
      videoHint: videoPlan.hint,
      videoPending: videoPlan.pending === true,
      webHint: webPlan.block,
      timeHint: timeHintEnabled() ? buildTimeHint(Date.now()) : '',
      digestNudge: digestNudgeText(),
    })
    let emojiPlan = buildEmojiPlan(history)
    // 与私聊同一套双约束；群内额外还有 groupRateLimit 与群/用户双计配额，均在更早阶段生效。
    const visionDecision = shouldUseVision({
      vision: visionConfig,
      hasImage: attachmentInfo.hasImage,
      routeName: active.presetKey,
      baseURL: active.primary.baseURL,
    })
    const imagePlaceholders = visionDecision.applies
      ? Math.min(Number(visionConfig.maxImages) || 0, attachmentInfo.counts.image)
      : 0
    const contextPlan = trimHistoryForBudget({
      history,
      userMessage: emojiPlan.messages[emojiPlan.messages.length - 1],
      budget: contextBudget,
      maxTurns: groupTurns,
      imageCount: imagePlaceholders,
    })
    let historyUsed = history
    if (contextPlan.trimmed) {
      historyUsed = contextPlan.history
      emojiPlan = buildEmojiPlan(historyUsed)
      log('info', 'context_trim', {
        requestId,
        channel: 'group',
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        turns: contextPlan.turns,
        tokensEstimated: contextPlan.tokensEstimated,
        budget: contextPlan.budget,
        droppedTurns: contextPlan.droppedTurns,
        historyMessages: contextPlan.messages,
        imagePlaceholders,
      })
    }
    if (contextPlan.minApplied) {
      log('warn', 'context_trim_min', {
        requestId,
        channel: 'group',
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        turns: contextPlan.turns,
        tokensEstimated: contextPlan.tokensEstimated,
        budget: contextPlan.budget,
        droppedTurns: contextPlan.droppedTurns,
      })
    }
    const messages = emojiPlan.messages
    if (emojiPlan.injected) emojiHintSeen.set(contextKey, emojiPlan.signature)
    else if (!emojiPlan.hint) emojiHintSeen.delete(contextKey)
    // v1.11.0：接话判定计划（@ 与非 @ 都不强制回复；modelDecide.forceOnAt=true 时 @ 退回强制回复）。
    // t16：missHit（未命中低概率接话命中）→ forceReply 压过模型自决；此时并非 @，isAt 保持 false。
    const decidePlan = await planReplyDecision({
      key: debtKeyFor({ groupId: groupOpenid }),
      score: isObject(freeDecision) && Number.isFinite(Number(freeDecision.score)) ? Number(freeDecision.score) : null,
      gate: freeReply ? (String(infinityConfig.mode) === 'keyword' ? 'keyword' : 'vector') : 'keyword',
      isAt: freeReply !== true && !missHit && options.proactive !== true,
      soft: freeReply === true && !Number.isFinite(Number(freeDecision?.score)),
      // t55：引用回复（replyReference）等同定向 → forceReply 压过模型自决，确定性回。
      forceReply: missHit || Boolean(replyReference),
      ctx: { requestId, channel: 'group', groupHash: hashPrefix(groupOpenid, 8), memberHash: hashPrefix(memberOpenid, 8) },
    })
    log('info', 'group_received', {
      requestId,
      groupOpenid: truncate(groupOpenid, 80),
      memberOpenid: truncate(memberOpenid, 80),
      msgId: truncate(msgId, 80),
      timestamp: timestamp || undefined,
      chars: inputChars,
      mentionCount: cleaned.mentionCount,
      historyMessages: historyUsed.length,
      historyMessagesBefore: history.length,
      contextTurnsLimit: groupTurns,
      contextTurnsKept: contextPlan.turns,
      contextTokensEstimated: contextPlan.tokensEstimated,
      contextBudget: contextPlan.budget,
      contextDroppedTurns: contextPlan.droppedTurns,
      modelRoute: active.presetKey,
      model: active.primary.model,
      personaRoute: activePersona.route || active.presetKey,
      personaFile: activePersona.name || '',
      personaChars: activePersona.chars || 0,
      attachments: attachmentInfo.total,
      attachmentKinds: attachmentInfo.counts,
      hasImage: attachmentInfo.hasImage,
      visionEnabled: visionConfig.enabled,
      visionScope: visionConfig.scope,
      emojiApplies: emojiPlan.decision.applies,
      emojiInjected: emojiPlan.injected,
      emojiDeduped: emojiPlan.deduped,
      text: truncate(content, 200),
    })

    const started = Date.now()
    let visionAttempt
    try {
      visionAttempt = await tryVisionReply({
        source: currentSource,
        persona: activePersona,
        content,
        history: historyUsed,
        attachments,
        active,
        requestId,
        log,
        constraint: groupConstraint,
      })
    } catch (error) {
      log('error', 'group_vision_failed', { requestId, error: errorText(error) })
      visionAttempt = {
        result: null,
        messages: null,
        degraded: true,
        degradeReason: 'internal_error',
        attempted: false,
        imageCount: 0,
        imageBytes: 0,
        maxTokensUsed: visionConfig.baseTokens,
      }
    }
    const baseModelMessages = visionAttempt.result ? visionAttempt.messages : (
      visionAttempt.degraded ? injectVisionFallbackNotice(messages) : messages
    )
    // v1.11.0：把「接话判定」指令追加到本次请求的提示词末尾（只在本次请求生效，不写人设文件）。
    const modelMessages = decidePlan.inject
      ? appendPassInstruction(baseModelMessages, decidePlan.instruction)
      : baseModelMessages
    let result
    try {
      result = visionAttempt.result || await callModel({
        source: currentSource,
        routes: { local: active.primary, cloud: active.fallback },
        messages: modelMessages,

        kbKey: (() => { try { if (typeof groupOpenid === 'string' && groupOpenid) return groupOpenid; if (typeof openid === 'string' && openid) return `c2c-${openid}`; } catch { } return ''; })(),
        requestId,
        log,
        controlHeaders: kbControlHeaders(runtime),
      })
    } catch (error) {
      // t68 断片（群侧同款）：provider 风控信号 → 模型自生成断片回复；同群一次拦截只触发一次
      if (error?.contentFiltered) {
        log('warn', 'group_provider_filtered', { requestId, groupOpenid: truncate(groupOpenid, 80), error: errorText(error) })
        const breaker = await runBreakerReply({
          sessionKey: `group:${groupOpenid}`,
          personaText: String(activePersona?.text ?? ''),
          generate: async (promptMessages) => {
            const r = await callModel({
              source: currentSource,
              routes: { local: active.primary, cloud: active.fallback },
              messages: promptMessages,

              kbKey: (() => { try { if (typeof groupOpenid === 'string' && groupOpenid) return groupOpenid; if (typeof openid === 'string' && openid) return `c2c-${openid}`; } catch { } return ''; })(),
              requestId,
              log,
              controlHeaders: kbControlHeaders(runtime),
            })
            return r?.content
          },
          send: async (t) => { await sendGroupMessage(groupOpenid, t, msgId, nextSeqForMsgId(msgId)) },
          log,
        })
        log('info', 'breaker_done', { requestId, groupOpenid: truncate(groupOpenid, 80), sent: breaker.sent, source: breaker.source ?? breaker.reason ?? '' })
        return
      }
      log('error', 'group_model_failed', {
        requestId,
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        durationMs: Date.now() - started,
        error: errorText(error),
        visionDegraded: visionAttempt.degraded,
      })
      return
    }

    // v0.3.9：缓存度量（群聊）——每次模型调用一条 llm_usage；群维度 + 用户维度各累加一份缓存账本。
    recordLlmUsageAudit({
      log,
      route: result.route === 'vision'
        ? 'vision'
        : (result.fallback === true ? 'fallback' : (active.presetKey === 'config' ? 'model' : active.presetKey)),
      model: result.model,
      usage: result.usage,
      subjects: quotaSubjects,
    })

    const rawReply = sanitizeReply(result.content)
    if (!rawReply) {
      // 空回复也消耗了上游 token：群+用户都照常记账，避免漏计。
      for (const subject of quotaSubjects) {
        recordQuotaUsage({
          store: quotaStore,
          log,
          source: currentSource,
          scope: subject.scope,
          key: subject.key,
          usage: result.usage,
          route: result.route === 'vision' ? 'vision' : 'local',
          kbRef: { chars: result.kbRefChars, webChars: result.kbWebChars },
        })
      }
      log('warn', 'group_empty_reply', {
        requestId,
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
      })
      return
    }
    // t64：模型调用搬屎功能块——回复含 [DIGEST] → 剥标记（剩余口头禅照常发），功能块在配额记账后执行。
    const digestCall = consumeDigestMarker(rawReply)
    // t7：[QUERY:...] 标记总是剥离（绝不外发）；QQBOT_QUERY 未开时只剥不执行
    const queryCall = consumeQueryMarkers(digestCall.called ? digestCall.text : rawReply)
    const cleanReply = queryCall.text
    const leak = trackIdentityLeak(cleanReply, log, {
      requestId,
      groupOpenid: truncate(groupOpenid, 80),
      memberOpenid: truncate(memberOpenid, 80),
      phase: 'group',
    })
    const usedVision = result.route === 'vision'
    // 非 vision 时按 callModel 的 fallback 标记区分主/备（kb/raw 也是主路线，不能只看名字是不是 local）。
    const usedFallback = !usedVision && result.fallback === true
    const usedRoute = usedVision
      ? { model: result.model, baseURL: visionChatUrl() }
      : (usedFallback ? active.fallback : active.primary)
    const usedLabel = usedVision
      ? 'vision'
      : (usedFallback
        ? 'fallback'
        : (active.presetKey === 'config' ? 'model' : active.presetKey))
    stats.lastReply = {
      durationMs: result.durationMs,
      route: usedLabel,
      at: Date.now(),
      usage: result.usage || {},
      finishReason: result.finishReason ?? null,
      kb: isObject(result.kb) ? result.kb : null,
      vision: usedVision,
    }

    // 双计：群维度 + 用户维度各自累加同一份 usage（只认上游 usage）。
    const quotaRecords = quotaSubjects.map((subject) => recordQuotaUsage({
      store: quotaStore,
      log,
      source: currentSource,
      scope: subject.scope,
      key: subject.key,
      usage: result.usage,
      route: usedLabel,
      kbRef: { chars: result.kbRefChars, webChars: result.kbWebChars },
    }))
    const groupQuotaUsage = quotaRecords.find((item) => item.scope === 'group') || null
    const userQuotaUsage = quotaRecords.find((item) => item.scope === 'user') || null

    // t64：执行搬屎功能块（同意门 + 从 DB 取内容发送，模型不生成内容本身）。
    // 放在群/用户双计记账之后：模型调用已计费；功能块自己发消息。只回标记 → 执行完直接 return。
    if (digestCall.called && currentSource?.digest?.modelMarker === true) {
      const digestRun = await tryDigestPush({
        dailyReport: true,
        text: '',
        origin: 'model',
        scope: 'group',
        key: groupOpenid,
        memberRole: groupRole,
        stateDir: STATE_DIR,
        sessionKey: `group:${groupOpenid}:${memberOpenid}`,
        send: digestGroupSend,
        sendImage: digestGroupSendImage,
      })
      log('info', 'digest_block_called', {
        requestId,
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        reason: digestRun.reason ?? '',
        handled: digestRun.handled === true,
      })
      if (!cleanReply) return
    }

    // v1.11.0：模型自决接话——只回哨兵 [[PASS]] 时不发送；@ 命中时单独记 model_pass_at。
    // 放在群/用户双计记账之后：token 已消耗，配额照扣，只是不发出去。
    if (decidePlan.enabled && decidePlan.inject && isPassReply(cleanReply, decidePlan.sentinel)) {
      await settlePassReply(
        decidePlan,
        { requestId, channel: 'group', groupHash: hashPrefix(groupOpenid, 8), memberHash: hashPrefix(memberOpenid, 8) },
        { isAt: freeReply !== true },
      )
      return
    }

    let reply = cleanReply
    if (runtime.debug) {
      const kb = isObject(result.kb) ? result.kb : {}
      reply = appendDebugBlock(cleanReply, formatDebugBlock({
        route: usedLabel,
        model: usedRoute.model,
        ms: result.durationMs,
        promptTokens: result.usage?.prompt_tokens ?? null,
        completionTokens: result.usage?.completion_tokens ?? null,
        reasonTokens: result.reasoningTokens ?? null,
        kbHits: typeof kb.hits === 'number' ? kb.hits : null,
        webCount: kb.webTriggered === true ? 1 : (kb.webTriggered === false ? 0 : null),
        finishReason: result.finishReason ?? null,
        switches: {
          kb: runtime.kb !== false ? 'on' : 'off',
          web: webModeOf(runtime),
          think: runtime.think || 'config',
          vision: usedVision ? 'on' : 'off',
        },
      }), MAX_REPLY_CHARS)
    }

    // v0.2.4：群内语音按「成员」维度（谁开谁收），与 token 配额一样双计分离。
    const voicePlan = planVoiceReply({ userOpenid: memberOpenid, replyText: cleanReply, channel: 'group' })
    if (voicePlan.notice) reply = `${reply}\n${voicePlan.notice}`

    const warm = warmupLine(availability)
    // t63：模型自决表情包——先剥离 [STICKER] 行，再按正文发送；文字发出后补发一张。
    const stickerMark = parseStickerMarker(reply)
    if (stickerMark.matched) log('info', 'sticker_auto_marker', { tag: stickerMark.tag })
    const bodyText = stickerMark.rest || ''
    const outbound = bodyText ? (warm ? sanitizeReply(`${warm}\n${bodyText}`) : sanitizeReply(bodyText)) : (warm ? sanitizeReply(warm) : '')
    try {
      // v0.2.7：cloud 路线分句逐条发（递增 msg_seq + 段间随机间隔 + 每段语音）。
      const delivery = await deliverReplyParts({
        channel: 'group',
        targetId: groupOpenid,
        userOpenid: memberOpenid,
        msgId,
        text: outbound,
        routeKey: active.presetKey,
        requestId,
        voiceEnabled: voicePlan.action === 'send',
      })
      if (stickerMark.matched) await sendStickerAuto({ channel: 'group', targetId: groupOpenid, msgId, tag: stickerMark.tag, log })
      remember(contextKey, content, cleanReply, groupTurns)
      stats.totalReplies += 1
      // v1.11.0：真回复了 → 负债 *= 0.3、passStreak 清零（含 must-send 场景）。
      await settleReplySent(decidePlan, { requestId, channel: 'group', groupHash: hashPrefix(groupOpenid, 8), memberHash: hashPrefix(memberOpenid, 8) })
      // v0.3.5：真实向量命中且本条已回复成功 → 进入/刷新本群活跃态（下一条非 @ 消息用更低阈值）。
      // 只认 reason=vector 且未降级：keyword 回退（8090 挂了）没有真实分数，不进入活跃态。
      if (freeDecision
        && freeDecision.fallback !== true
        && freeDecision.reason === 'vector'
        && Array.isArray(delivery.sent)
        && delivery.sent.length > 0) {
        const entered = activeState.enter(groupOpenid)
        if (entered.entered) {
          log('info', 'infinity_active_enter', {
            groupOpenid: truncate(groupOpenid, 80),
            windowMs: entered.windowMs,
            threshold: entered.threshold,
            score: freeDecision.score ?? null,
          })
        }
      }
      log('info', 'group_reply', {
        requestId,
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        msgId: truncate(msgId, 80),
        msgSeq: delivery.sent[0]?.seq ?? 1,
        splitParts: delivery.parts.length,
        splitSent: delivery.sentCount,
        splitFallback: delivery.fallback,
        splitDelays: delivery.delays,
        voiceSent: delivery.voiceSent,
        voiceFailed: delivery.voiceFailed,
        infinity: freeReply,
        route: usedLabel,
        personaRoute: activePersona.route || active.presetKey,
        personaFile: activePersona.name || '',
        fallback: result.fallback === true,
        modelMs: result.durationMs,
        totalMs: Date.now() - started,
        replyChars: countChars(cleanReply),
        debug: runtime.debug === true,
        warmup: Boolean(warm),
        channel: availability.state,
        contextTurnsLimit: groupTurns === Infinity ? 'infinity' : groupTurns,
        contextTurnsKept: contextPlan.turns,
        contextTokensEstimated: contextPlan.tokensEstimated,
        contextBudget: contextPlan.budget,
        contextDroppedTurns: contextPlan.droppedTurns,
        historyMessages: historyUsed.length,
        memoryEntries: memoryBlock ? groupMemory.size(groupOpenid) : 0,
        vision: usedVision,
        visionDegraded: visionAttempt.degraded,
        quotaGroupUsed: groupQuotaUsage?.used ?? null,
        quotaGroupDelta: groupQuotaUsage?.tokens ?? null,
        quotaUserUsed: userQuotaUsage?.used ?? null,
        quotaUserDelta: userQuotaUsage?.tokens ?? null,
        quotaEstimated: (groupQuotaUsage?.estimated === true) || (userQuotaUsage?.estimated === true),
        apiStatus: delivery.sent[0]?.status ?? null,
        apiMessageId: null,
        identityLeak: leak.count,
        identityLeakCount,
        visionImageCount: usedVision ? visionAttempt.imageCount : 0,
        maxTokensUsed: usedVision
          ? visionAttempt.maxTokensUsed
          : (result.fallback === true ? active.fallback.maxTokens : active.primary.maxTokens),
        text: truncate(cleanReply, 300),
      })
    } catch (error) {
      log('error', 'group_send_failed', {
        requestId,
        groupOpenid: truncate(groupOpenid, 80),
        memberOpenid: truncate(memberOpenid, 80),
        msgId: truncate(msgId, 80),
        error: errorText(error),
      })
    }

    // t7：模型发起的只读查库标记（群侧同款）——主回复发出后再补一条结果（默认关 + ≤5/min）。
    if (queryCall.called && queryCall.tokens.length > 0) {
      const queryRun = await executeQueryMarkers({
        tokens: queryCall.tokens,
        sessionKey: `group:${groupOpenid}:${memberOpenid}`,
        sendText: digestGroupSend,
        limiter: queryLimiter,
        stateDir: STATE_DIR,
        log,
      })
      log('info', 'query_block_done', {
        requestId,
        groupOpenid: truncate(groupOpenid, 80),
        executed: queryRun.executed,
        skipped: queryRun.skipped.length,
      })
    }
  }

  // 事件分发：诊断日志 + 按通道处理。selftest 模式直接 await，正式模式不阻塞 WS。
  async function handleEvent(event) {
    if (event?.event) {
      log('info', 'ws_event_type', {
        event: event.event,
        id: event.id,
        type: event.type,
        hasData: Boolean(event.d),
        openid: event?.d?.author?.user_openid || event?.d?.author?.id || undefined,
        groupOpenid: event?.d?.group_openid || undefined,
      })
    }
    if (event?.event === 'C2C_MESSAGE_CREATE') {
      await handleC2C(event)
    } else if (event?.event === 'GROUP_AT_MESSAGE_CREATE') {
      await handleGroupMessage(event, { fullMessage: false })
    } else if (event?.event === 'GROUP_MESSAGE_CREATE') {
      // v0.2.7：全量模式（需开放平台开启「接收所有消息」）。非 @ 消息进群记忆，infinity 下可按概率插话。
      await handleGroupMessage(event, { fullMessage: true })
    } else if (event?.event && !['READY', 'RESUMED', 'C2C_MSG_RECEIVE', 'C2C_MSG_REJECT', 'GROUP_MSG_RECEIVE', 'GROUP_MSG_REJECT'].includes(event.event)) {
      log('warn', 'event_unhandled', { event: event.event, note: '未实现的事件类型（频道/其他通道）' })
    }
  }

  // 2026-11-16：onebot 模式下由 OneBot WS 收消息，不能再连官方 WS（否则 4004 auth fail 循环）。
  const ws = oneBotCfg ? null : new QQWebSocketClient({
    getToken,
    intents,
    wsUrl,
    onEvent: (event) => {
      handleEvent(event).catch((error) => {
        log('error', 'event_handler_error', { event: event?.event || '', error: errorText(error) })
      })
    },
    onLog: (level, event, fields) => log(level, event, fields),
  })

  const pruneTimer = setInterval(() => {
    const now = Date.now()
    for (const [openid, entry] of contexts) {
      if (now - entry.updatedAt > IDLE_TIMEOUT_MS) contexts.delete(openid)
    }
    for (const [openid, ts] of lastReplyAt) {
      if (now - ts > 60 * 60 * 1000) lastReplyAt.delete(openid)
    }
    pruneSeen(now)
    for (const openid of msgSeqByOpenid.keys()) {
      if (!contexts.has(openid) && !lastReplyAt.has(openid)) msgSeqByOpenid.delete(openid)
    }
    for (const key of emojiHintSeen.keys()) {
      if (!contexts.has(key)) emojiHintSeen.delete(key)
    }
    for (const [key, ts] of groupMemberLastReplyAt) {
      if (now - ts > 60 * 60 * 1000) groupMemberLastReplyAt.delete(key)
    }
    for (const [key, ts] of groupLastReplyAt) {
      if (now - ts > 60 * 60 * 1000) groupLastReplyAt.delete(key)
    }
  }, 60_000)
  pruneTimer.unref?.()

  // 通道巡检：每 60 秒重读窗口/维护状态；发现切换就写 last-transition.json + 通知 owner。
  const channelTimer = setInterval(() => {
    try {
      windowFallback = readGatekeeperWindow().spec
    } catch {
      // 读不到就沿用旧窗口
    }
    void checkChannelTransition('巡检')
  }, 60_000)
  channelTimer.unref?.()

  // t18 NHPP 主动发言巡检：每 tick 推进各群「下一发言时刻」（-ln(1-U)/λ 逆变换，λ 含成员数+活跃度）；
  // 只在服务窗口（默认 08:00-01:00）内且通道 open 才触发；到点合成事件走 handleGroupMessage
  // 正常生成链（proactive 分支）——限流/可用性/配额/reply-decision 全部照常，不绕过门禁。
  const proactiveNextAt = new Map()
  const proactiveTick = () => {
    try {
      const cfg = resolveProactiveConfig(currentSource)
      if (!cfg.enabled) return
      const now = Date.now()
      const availability = currentAvailability()
      const channelOpen = AVAILABILITY_DISABLED || availability.state === 'open'
      const resample = (groupOpenid) => {
        const stats = groupActivityStats(groupMemory.list(groupOpenid), { nowMs: now, windowMs: cfg.activityWindowMs })
        const lambda = proactiveIntensity({ memberCount: stats.memberCount, activityPerMin: stats.activityPerMin, config: cfg })
        const nextAt = sampleNextProactiveMs({ nowMs: now, lambdaPerMin: lambda, window: cfg.window })
        return { stats, lambda, nextAt: nextAt === null ? Number.POSITIVE_INFINITY : nextAt }
      }
      for (const groupOpenid of groupMemory.groups.keys()) {
        if (!proactiveNextAt.has(groupOpenid)) {
          const first = resample(groupOpenid)
          proactiveNextAt.set(groupOpenid, first.nextAt)
          continue
        }
        const nextAt = proactiveNextAt.get(groupOpenid)
        // t9 L3：该群因平台无权限/频控被抑制 → 到点也不主动推送（proactive_suppressed 已记过一次，
        // 这里静默跳过；nextAt 保持不动，到期后按原计划恢复），不影响被动回复。
        // t34 C1：有未读非@消息 → 先走观察判断（规则前置 + 一次轻量调用），接不接都 continue，
        // 不与原 proactive 叠加；判断/延迟/派发全在 async IIFE 内（tick 保持同步，异常不外泄）。
        {
          const observeCfg = resolveObserveConfig(currentSource)
          if (observeCfg.enabled && observeQueue.hasUnread(groupOpenid)) {
            void (async () => {
              // t62：@ 条目跳过硬闸与 judge，直接用其原文按同一套打字延迟派发。
              const atEntry = observeQueue.peekAt(groupOpenid)
              if (atEntry) {
                const startedAt = Date.now()
                try {
                  if (!String(atEntry.msgId || '').trim().startsWith('ROBOT1.0_')) {
                    log('warn', 'at_reply_no_msgid', { groupOpenid: truncate(groupOpenid, 80) })
                    observeQueue.markJudged(groupOpenid, { replied: false })
                    return
                  }
                  const atDelay = typingDelayFor(atEntry.text, { enabled: observeCfg.typingDelay })
                  if (atDelay > 0) await new Promise((resolve) => setTimeout(resolve, atDelay))
                  log('info', 'at_reply_tick', { groupOpenid: truncate(groupOpenid, 80), waitedMs: Date.now() - startedAt })
                  const atFiredAt = Date.now()
                  observeQueue.markJudged(groupOpenid, { replied: true })
                  await handleGroupMessage({
                    data: {
                      id: atEntry.msgId || `AT_${groupOpenid}_${atFiredAt}`,
                      group_openid: groupOpenid,
                      content: atEntry.text,
                      timestamp: formatShanghaiIso(atFiredAt),
                      author: { member_openid: atEntry.openid || 'AT_SELF', username: atEntry.nickname || 'member' },
                    },
                  }, { proactive: true, fullMessage: true })
                } catch (error) {
                  log('warn', 'at_reply_failed', { groupOpenid: truncate(groupOpenid, 80), error: errorText(error) })
                }
                return
              }
              const state = observeQueue.state(groupOpenid, Date.now())
              const gate = shouldObserveNow({ state, cfg: observeCfg, now: Date.now() })
              if (!gate.ok) {
                log('info', 'observe_skipped', { groupOpenid: truncate(groupOpenid, 80), reason: gate.reason })
                return
              }
              const judged = await judgeObserve({
                persona: String(currentPersona?.text || currentPersona?.content || ''),
                messages: observeQueue.peek(groupOpenid),
              })
              const verdict = decideObserve({ judgeOk: judged.ok, decision: judged.decision, p: observeCfg.p })
              log('info', 'observe_judge', {
                groupOpenid: truncate(groupOpenid, 80),
                ok: judged.ok,
                ms: judged.ms,
                promptTokens: judged.promptTokens ?? null,
                completionTokens: judged.completionTokens ?? null,
                decision: verdict.reply,
                via: verdict.via,
              })
              observeQueue.markJudged(groupOpenid, { replied: verdict.reply === 'yes' })
              if (verdict.reply !== 'yes') return
              const delay = typingDelayFor(verdict.how || cfg.seedText, { enabled: observeCfg.typingDelay })
              log('info', 'observe_typing_delay', { groupOpenid: truncate(groupOpenid, 80), ms: delay })
              if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
              const firedAt = Date.now()
              const event = {
                data: {
                  id: `OBSERVE_${groupOpenid}_${firedAt}`,
                  group_openid: groupOpenid,
                  content: verdict.how || cfg.seedText,
                  timestamp: formatShanghaiIso(firedAt),
                  author: { member_openid: 'OBSERVE_SELF', username: 'observe' },
                },
              }
              await handleGroupMessage(event, { proactive: true, fullMessage: true })
            })().catch((error) => log('warn', 'observe_dispatch_failed', {
              groupOpenid: truncate(groupOpenid, 80),
              error: errorText(error),
            }))
            continue
          }
        }
        if (proactiveSuppressor.isSuppressed(groupOpenid, now)) continue
        if (!shouldFireProactive({ nowMs: now, nextAtMs: nextAt, window: cfg.window, channelOpen })) {
          // 过期但窗口外/通道关：重采样（避免开窗瞬间集中补发）
          if (now >= nextAt || nextAt === Number.POSITIVE_INFINITY) {
            proactiveNextAt.set(groupOpenid, resample(groupOpenid).nextAt)
          }
          continue
        }
        const { stats, lambda } = resample(groupOpenid)
        proactiveNextAt.set(groupOpenid, stats ? (sampleNextProactiveMs({ nowMs: now, lambdaPerMin: lambda, window: cfg.window }) ?? Number.POSITIVE_INFINITY) : nextAt)
        log('info', 'proactive_fired', {
          groupOpenid: truncate(groupOpenid, 80),
          memberCount: stats.memberCount,
          activityPerMin: stats.activityPerMin,
          lambdaPerMin: Math.round(lambda * 100000) / 100000,
          nextAt: formatShanghaiIso(proactiveNextAt.get(groupOpenid)),
        })
        const event = {
          data: {
            id: `PROACTIVE_${groupOpenid}_${now}`,
            group_openid: groupOpenid,
            content: cfg.seedText,
            timestamp: formatShanghaiIso(now),
            author: { member_openid: 'PROACTIVE_SELF', username: 'proactive' },
          },
        }
        void handleGroupMessage(event, { proactive: true, fullMessage: true })
          .catch((error) => log('warn', 'proactive_dispatch_failed', {
            groupOpenid: truncate(groupOpenid, 80),
            error: errorText(error),
          }))
      }
      for (const key of [...proactiveNextAt.keys()]) {
        if (!groupMemory.groups.has(key)) proactiveNextAt.delete(key)
      }
    } catch (error) {
      log('warn', 'proactive_tick_failed', { error: errorText(error) })
    }
  }
  const proactiveTimer = setInterval(proactiveTick, resolveProactiveConfig(currentSource).tickMs)
  proactiveTimer.unref?.()

  for (const warning of currentPersonas.warnings || []) {
    log('warn', 'persona_route_fallback', { reason: truncate(warning, 240) })
  }
  logPersonasLoaded(currentPersonas)

  // t41 W3：启动自检 embedding（1024 维 / 无关句 ≤0.9）；失败只 warn 并标注关键词降级。
  if (memoryEnabled(currentSource)) {
    void (async () => {
      try {
        const check = await selfCheckEmbedding()
        if (!check.ok) log('warn', 'memory_embed_fallback', { reason: check.reason || '', similarity: check.similarity ?? null })
        else log('info', 'memory_embed_ok', { similarity: check.similarity })
      } catch (error) {
        log('warn', 'memory_embed_fallback', { error: errorText(error) })
      }
    })()
  }
  log('info', 'startup', {
    version: VERSION,
    commandsVersion: COMMANDS_VERSION,
    commandsEnabled: !COMMANDS_DISABLED,
    availabilityGate: AVAILABILITY_DISABLED ? 'off' : 'on',
    pid: process.pid,
    config: CONFIG_PATH,
    logFile,
    stateDir: STATE_DIR,
    stateFiles: STATE_FILES,
    channelState: lastChannelState,
    sandbox: currentSource.sandbox,
    apiBase,
    wsUrl,
    intents,
    intentsHex: `0x${intents.toString(16)}`,
    allowGroups: currentSource.allowGroups === true,
    allowedGroupIds: resolveGroupSettings(currentSource).allowedGroupIds.length,
    groupMaxContextTurns: resolveGroupSettings(currentSource).maxContextTurns,
    groupRateLimitMsPerMember: resolveGroupSettings(currentSource).rateLimitMsPerMember,
    groupRateLimitMsPerGroup: resolveGroupSettings(currentSource).rateLimitMsPerGroup,
    persona: currentPersona.name,
    personaChars: currentPersona.chars,
    personaLocal: currentPersonas.local?.name || '',
    personaLocalChars: currentPersonas.local?.chars || 0,
    personaLocalFallback: currentPersonas.local?.fallback === true,
    personaCloud: currentPersonas.cloud?.name || '',
    personaCloudChars: currentPersonas.cloud?.chars || 0,
    personaPlacement: resolvePersonaInjection(currentSource, runtime).style === 'system'
      ? 'system 消息（首条）；user 只带「用户：原话」'
      : 'user 前置（system 为空）',
    personaMode: resolvePersonaInjection(currentSource, runtime).style,
    kbPersona: resolvePersonaInjection(currentSource, runtime).kbUsePersona ? 'on' : 'off',
    rawPersona: resolvePersonaInjection(currentSource, runtime).rawUsePersona ? 'on' : 'off',
    emojiEnabled: currentSource.emoji?.enabled === true,
    emojiScope: currentSource.emoji?.scope || 'off',
    visionEnabled: currentSource.vision?.enabled === true,
    visionScope: currentSource.vision?.scope || 'off',
    visionModel: resolveVisionConfig(currentSource).model,
    quotaEnabled: quotaSettingsOf(currentSource).enabled,
    quotaPerUserDaily: quotaSettingsOf(currentSource).perUserDaily,
    quotaPerGroupDaily: quotaSettingsOf(currentSource).perGroupDaily,
    quotaWarnAtRatio: quotaSettingsOf(currentSource).warnAtRatio,
    quotaOwnerExempt: quotaSettingsOf(currentSource).ownerExempt,
    quotaStateFile: quotaStore.file(),
    model: presets.config.model,
    modelURL: presets.config.url,
    maxTokens: presets.config.maxTokens,
    fallbackModel: routes.cloud.model,
    runtimeModel: runtime.model,
    debug: runtime.debug === true,
    kb: runtime.kb !== false,
    web: webModeOf(runtime),
    webHeader: kbControlHeaders(runtime)['x-kb-web'] || 'auto',
    think: runtime.think || 'config',
    rateLimitMs: Math.max(0, Number(currentSource.rateLimitMsPerUser) || 0),
    maxContextTurns: resolveContextTurns(currentSource, runtime),
    contextTokenBudget: resolveContextBudget(currentSource),
    // v0.2.7：拟人化开关一眼可见（排障/验收用）；v0.3.0 增断句模式与标记符号。
    replySplitEnabled: replySplitConfig.enabled === true,
    replySplitScope: replySplitConfig.scope,
    replySplitMode: replySplitConfig.mode,
    replySplitMarker: replySplitConfig.mode === 'punct' ? '' : `${replySplitConfig.markerOpen}${replySplitConfig.markerClose}`,
    replySplitMaxLen: replySplitConfig.maxLen,
    replySplitMaxParts: replySplitConfig.maxParts,
    infinityEnabled: infinityEnabledNow(),
    infinityP: infinityConfig.p,
    infinityPerGroupPerMinute: infinityConfig.perGroupPerMinute,
    infinityMemoryPerGroup: infinityConfig.memoryPerGroup,
    infinityPlatformFullMessage: infinityConfig.platform.groupFullMessage === true,
    infinityIgnoreFullMessagesWhenOff: infinityConfig.ignoreFullMessagesWhenOff !== false,
    // v0.3.4：向量触发与前端可调参数（不含消息内容）。
    infinityMode: infinityConfig.mode,
    infinityThreshold: infinityConfig.vector.threshold,
    infinityAnchors: Array.isArray(infinityConfig.vector?.anchors) ? infinityConfig.vector.anchors.length : 0,
    infinityVectorState: infinityScorer.health().state,
    // v0.3.5：活跃态参数（排障一眼看出窗口/双阈值/是否启用）。
    infinityActiveEnabled: infinityConfig.active.enabled !== false,
    infinityActiveWindowMs: infinityConfig.active.windowMs,
    infinityActiveThreshold: infinityConfig.active.threshold,
    infinityActiveRefreshOnHit: infinityConfig.active.refreshOnHit !== false,
    ttsPerUserDaily: ttsConfig.perUserDaily,
    ttsUnlimited: !(Number(ttsConfig.perUserDaily) > 0),
    contextImagePlaceholder: CONTEXT_IMAGE_PLACEHOLDER,
    // v0.3.3：记忆持久化（排障/验收一眼看出存哪、多大、多久过期）。
    memoryPersist: memoryConfig.persist,
    memoryHistoryDir: memoryConfig.persist ? memoryDirs.historyDir : '',
    memoryGroupDir: memoryConfig.persist ? memoryDirs.groupDir : '',
    memoryMaxTurns: memoryConfig.maxTurns,
    memoryIdleExpireMs: memoryConfig.idleExpireMs,
    memoryFlushDebounceMs: memoryConfig.flushDebounceMs,
    allowedOpenIds: allowedOpenIds.size,
    owner: Boolean(owner.openid),
    channelWindow: windowFallback,
  })

  // 自测模式：不连接腾讯 WebSocket，按顺序把 JSON 事件喂给同一条 handleEvent 链路，
  // 处理完直接退出。仅当环境变量 QQBOT_SELFTEST_EVENTS 指向文件时启用。
  if (selftestEventsPath) {
    let events
    try {
      events = JSON.parse(readFileSync(resolve(selftestEventsPath), 'utf8').replace(/^\uFEFF/, ''))
    } catch (error) {
      log('error', 'selftest_events_invalid', { error: errorText(error), file: selftestEventsPath })
      return 1
    }
    if (!Array.isArray(events)) events = [events]
    log('info', 'selftest_start', { events: events.length, apiBase })
    for (const event of events) {
      await handleEvent(event)
    }
    // v0.3.3：自测进程退出前强制把防抖队列写盘（否则下一次“重启”读不到历史）。
    flushMemoryNow()
    log('info', 'selftest_done', { events: events.length })
    return 0
  }

  // t15：存量表情包惰性回填——embedding 为 NULL 的行走配置向量通道补齐（8095/1024 维）。
  // 只在正式服务跑（自测/测试模式跳过，避免测试打真库/真网络）；失败只告警，不影响服务。
  void (async () => {
    try {
      const stats = await backfillStickerEmbeddings({ limit: 20 })
      if (stats.total > 0) log('info', 'sticker_embed_backfill', { ...stats })
      else log('info', 'sticker_embed_backfill_skip', { reason: 'no_null_rows' })
    } catch (error) {
      log('warn', 'sticker_embed_backfill_failed', { error: errorText(error) })
    }
  })()

  if (ws) ws.start()
  else log('info', 'official_ws_skipped', { reason: 'onebot_mode' })

  let shuttingDown = false
  const shutdown = (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    log('info', 'shutdown', { signal })
    // v0.3.3：SIGINT/SIGTERM 强制 flush 记忆（防抖队列里还没落盘的历史/群记忆）。
    flushMemoryNow()
    try {
      ws?.stop()
    } catch (error) {
      log('warn', 'shutdown_error', { error: errorText(error) })
    }
    setTimeout(() => process.exit(0), 100)
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('uncaughtException', (error) => {
    log('error', 'uncaught_exception', { error: errorText(error) })
    flushMemoryNow()
    process.exit(1)
  })
  process.on('unhandledRejection', (error) => {
    log('error', 'unhandled_rejection', { error: errorText(error) })
  })
  // v0.3.3：即使走 process.exit（非信号）也最后尝试一次同步 flush；退出阶段失败静默。
  process.on('exit', () => {
    try {
      flushMemoryNow()
    } catch {
      // 退出阶段尽力而为
    }
  })

  
  // t31：版本更新公告（owner 主动 C2C + 所有 groupmem 群；主动消息不带 msg_id）。
  // state\announce.json 记版本 → 同版本只发一次；announce.enabled=false 可整体关闭。
  // 自测子进程（QQBOT_SELFTEST_EVENTS）与 --selftest 一律不发公告，避免测试打真消息。
  // 2026-11-09：Hotfix 版本默认不发公告（避免连续热修刷屏）；announce.hotfix=true 可强制。
  if (VERSION && currentSource?.announce?.enabled !== false && !process.env.QQBOT_SELFTEST_EVENTS && !process.argv.includes('--selftest')
    && !(String(VERSION).includes('Hotfix') && currentSource?.announce?.hotfix !== true)) {
    void runAnnounce({
      version: VERSION,
      items: Array.isArray(currentSource?.announce?.items) ? currentSource.announce.items : [],
      stateDir: STATE_DIR,
      groupDir: memoryDirs.groupDir,
      ownerOpenid: owner?.openid || '',
      senders: {
        c2c: async (targetOpenid, text) => { await sender.sendC2C(targetOpenid, text) },
        group: async (groupOpenid, text) => { await postQQJson(groupMessagesPath(groupOpenid), { content: text, msg_type: 0 }) },
      },
      log,
    }).catch((error) => log('warn', 'announce_error', { error: truncate(errorText(error), 160) }))
  }

  // t51：搬屎每小时入库定时器（惰性打开 digest db；失败只 warn，不影响启动）。
  let ingestTimer = null
  try {
    const ingestCfg = resolveIngestConfig(currentSource)
    if (ingestCfg.enabled) {
      ingestTimer = startIngestTimer({ db: openDigestDb(), source: currentSource, log })
      log('info', 'digest_ingest_timer_started', { intervalMs: ingestCfg.intervalMs, maxUnsent: ingestCfg.maxUnsent })
    }
  } catch (error) {
    log('warn', 'digest_ingest_timer_failed', { error: errorText(error) })
  }
  // t67：OneBot 模式启动 WS 收消息（官方模式不建连）
  let oneBotWs = null
  if (oneBotCfg) {
    oneBotWs = startOneBotWs({ cfg: oneBotCfg, handlers: { handleC2C, handleGroupMessage }, log })
    log('info', 'onebot_ws_started', { selfId: oneBotCfg.selfId ? String(oneBotCfg.selfId) : null })
  }
log('info', 'service_started', {
    note: '等待腾讯 WebSocket 事件；Ctrl+C 或 stop-official.ps1 停止',
  })
  return 0
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printHelp() {
  console.log([
    `QQ 官方机器人私聊 + 群聊@ 适配层 v${VERSION}（零依赖，Node 24）`,
    '',
    '用法:',
    '  node bridge.mjs --check-config',
    '      离线校验配置，打印配置摘要 / intents 位 / 订阅事件；不联网。',
    '  node bridge.mjs --list-commands',
    '      打印调试指令表后退出；不联网。',
    '  node bridge.mjs --availability [--as-owner]',
    '      打印通道可用性快照（open/closed/maintenance + 文案）；只读，不联网。',
    '  node bridge.mjs --dry-run [--text <用户原话>] [--as-owner] [--persist-state]',
    '      打印最终 messages 或一条调试指令的本地处理结果；不获取 token、不发送。',
    '      --persist-state 仅自测用：把开关写入 QQBOT_STATE_DIR（默认 official\\state）。',
    '  node bridge.mjs --emoji-test "文本" [--attach image/png,file] [--route cloud|local] [--probe <url>]',
    '      离线打印表情/QQ 表情码/附件的检测结果与提示行；不联网（--probe 仅打本地 mock）。',
    '  node bridge.mjs --vision-test <图片路径或URL> [--text "配文"] [--probe-base <mock地址>]',
    '      用本地云端 key 真跑一次视觉接口，打印 usage 与前 200 字；--probe-base 仅自测指向 mock。',
    '  node bridge.mjs --vision-test --text "纯文字" --probe-base <mock地址>',
    '      无图对照：打印现有文本路径请求体（max_tokens=1000、无 image_url），只打 mock。',
    '  node bridge.mjs --quota-turn <openid> <text> [--probe <模型mock地址>] [--scope user|group] [--key <id>]',
    '      配额自测：伪造一条消息，走与正式聊天相同的配额闸门+记账；不连接 QQ、不发消息。',
    '  node bridge.mjs --once <openid> <text> [--msg-id <收到的消息id>]',
    '      仅调试：调模型并发送一条私聊；需要真实凭据。',
    '  群聊：config.allowGroups=true 且 intents 含 GROUP_AT_MESSAGE_CREATE 后，',
    '      处理群内 @ 消息并回复到 /v2/groups/{group_openid}/messages（需在 QQ 开放平台开群权限）。',
    '      若平台给机器人开了「接收所有消息」，还会收到 GROUP_MESSAGE_CREATE（非 @ 也推送），',
    '      infinity 模式（/infinity on，仅 owner、仅 cloud）才会对这些消息自由发言。',
    '  node bridge.mjs',
    '      正式运行：连接腾讯 WebSocket，需在 config.official.json 填 AppID/AppSecret。',
    '',
    '示例:',
    '  node bridge.mjs --check-config',
    '  node bridge.mjs --list-commands',
    '  node bridge.mjs --dry-run',
    '  node bridge.mjs --dry-run --text "/status" --as-owner',
    '  node bridge.mjs --once 1A2B3C4D "威权主义是什么" --msg-id ROBOT1.0_xxx',
  ].join('\n'))
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp()
    return 0
  }

  if (argv.includes('--list-commands')) {
    console.log(listCommandsText())
    return 0
  }

  // 只读可用性快照：不联网、不写文件，便于排障与自测取证。
  if (argv.includes('--availability')) {
    const snapshot = availabilitySnapshot()
    console.log(JSON.stringify({
      cli: 'availability',
      stateDir: STATE_DIR,
      ...availabilityReport(snapshot, {
        isOwner: argv.includes('--as-owner'),
        isAllowed: false,
      }),
    }, null, 2))
    return 0
  }

  let source
  try {
    source = mergeConfig(DEFAULTS, readJson(CONFIG_PATH))
  } catch (error) {
    console.error(`[official] FATAL: ${error.message}`)
    return 1
  }

  const personas = loadPersonaRoutes(source)
  const persona = personas.base
  const validation = validateConfig(source, persona)
  const personaRouteValidation = validatePersonaRoutes(personas)
  validation.problems.push(...personaRouteValidation.problems)
  validation.warnings.push(...personaRouteValidation.warnings)

  if (argv.includes('--emoji-test')) {
    return runEmojiTest(argv, source, persona)
  }

  if (argv.includes('--vision-test')) {
    return runVisionTest(argv, source, persona)
  }

  // 配额自测：只跑配额闸门 + 记账（可指向本地 mock 模型），不连接 QQ。
  if (argv.includes('--quota-turn')) {
    return runQuotaTurn(argv, source, persona)
  }

  if (argv.includes('--check-config')) {
    return runCheckConfig(source, personas, validation)
  }

  if (validation.problems.length > 0) {
    console.error('[official] 配置有误，无法继续：')
    for (const problem of validation.problems) console.error(`  - ${problem}`)
    return 1
  }

  if (argv.includes('--dry-run')) {
    const textIndex = argv.indexOf('--text')
    const text = textIndex >= 0 ? String(argv[textIndex + 1] ?? '') : ''
    return runDryRun(source, persona, {
      text,
      asOwner: argv.includes('--as-owner'),
      persistState: argv.includes('--persist-state'),
    })
  }

  const onceIndex = argv.indexOf('--once')
  if (onceIndex >= 0) {
    return runOnce(argv.slice(onceIndex + 1), source, persona)
  }

  // t66：onebot 模式不需要官方 AppID/AppSecret，直接进 runService
  if (isOneBotMode(source)) {
    console.log(JSON.stringify({ event: 'onebot_mode_start', transport: 'onebot', selfId: loadOneBotConfig(join(HERE, 'config.onebot.json')).selfId }))
    return runService(source, personas)
  }

  if (!hasCredentials(source)) {
    console.error('[official] FATAL: 未配置 AppID/AppSecret，无法上线。')
    console.error('           先按 README-官方版.md 第 4 步填写 config.official.json，再运行 --check-config。')
    return 1
  }

  return runService(source, personas)
}

// 只有直接执行才跑 CLI；被 test-group.mjs import 时只导出纯函数，不启动服务。
const isMainModule = Boolean(process.argv[1])
  && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMainModule) {
  const exitCode = await main()
  if (exitCode !== 0) process.exit(exitCode)
}

