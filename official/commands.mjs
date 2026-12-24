// QQ 官方机器人调试指令系统（system-style / 纯本地处理）
//
// 设计约束：
//   - 本模块不 import bridge.mjs，不直接读写文件/网络，所有副作用通过 ctx.deps 注入；
//   - 便于 official/test-commands.mjs 做纯函数单测；
//   - 指令回复是“系统风格”纯文本，不带人设语气；未授权拒绝语除外（按需求保留人设）；
//   - 任何输出最后都过 ctx.deps.redact()，保证不泄露 appSecret / token / 密钥。
//
// 权限模型（v1.5.0；v1.7.0 起 /model 群内公开，见下）：
//   public = 普通用户可用：/help /new /model /think /web /quota /voice（只改本人设置/看本人用量，不消耗模型）
//   owner  = owner 或 config.allowedOpenIds 白名单可用：其余全部（含未来新增指令，默认 owner）
//   token  = /claim 专用：任何人可调用，但必须口令正确（否则无法完成认领）
//   /reset 是 /new 的别名（同一实现），保留是为了不打断老习惯。
//   /quota 是 public 指令，但“查他人 / 清零 / 群维度”三件事在 handler 内部再按 owner 判定。
//
// 群聊差异（ctx.channel === 'group'，v1.3.0；v1.5.0 群内公开加 /voice；v1.7.0 再加 /model；
// v1.9.0 起群内“改设置”收紧为群管理级）：
//   - 群内所有人只读：/help、/quota（仅自己）；/voice（无参/status/list）、/infinity status；
//   - 群管理级（群主 owner / 群管理员 admin / 机器人管理员 = bot owner 或 allowedOpenIds）：
//     /model /voice on|off /think /web /new /infinity on|off（都会改全局或群内设置）；
//   - /quota 的查他人/清零/群维度仍仅 bot owner；
//   - 其它 owner 指令（/status /kb /ctx /debug ...）：bot owner 或白名单可用（沿用私聊规则，不动）；
//   - /claim 群内仅 owner；群聊不做“首个调用者自动成为 owner”的引导。
//   - /forget（v1.11.0）：自清对所有群友可用；/forget group 需群管理级；/forget all 仅 bot owner。
//   - author.member_role 缺失时由 bridge 按 member 处理（保守），并记 group_role_missing。
//
// 联网/知识库（v1.4.0，服务端 v12.1 头部协议）：
//   /web on|auto|off 三态：on = 请求带 x-kb-web: force（强制联网）；auto = 不发头（服务端启发式）；
//                            off = 请求带 x-kb-web: off（本请求禁网）。
//   /kb on|off：off = 请求带 x-kb-mode: off（服务端跳过检索/注入/摘要）；on = 不发头（默认注入）。
//   布尔值兼容：web=true → on，web=false → off；未设置/auto → auto。
//
// v1.6.0（2026-10-22）：/model 增加 raw 档（本地裸接口 8084：无人设/无 KB/不压缩/不剥思考，纯透传 8080）。
//   三档：cloud = 云端+知识库｜local = 本地+人设+知识库｜raw = 本地裸接口（无人设/无资料）。
//   权限不变：/model 群内仍仅 owner；raw 档由适配层跳过人设注入（见 bridge.mjs）。
//
// v1.7.0（2026-10-22）：
//   A. 新增 kb 档（有资料库、无人设）：仍走 8081（KB 由服务端注入），但适配层按 bare 跳过人设/
//      群约束/软开关/表情提示 —— 复用 raw 的 bare 机制，不需要新端口。四档：cloud/local/kb/raw。
//   B. /model 群内放开：permission 保持 public，且从 GROUP_OWNER_ONLY_COMMANDS 移入 GROUP_PUBLIC_COMMANDS；
//      群内任何成员可 /model cloud|local|kb|raw。注意 runtime.model 是进程级单档（不是按人隔离），
//      切档后所有人跟随；其它指令权限不变（/quota 群内仍 owner）。
//
// v1.9.0（2026-10-22，群内权限收紧）：
//   群内“会改设置”的指令只允许群主/群管理员/机器人管理员（bot owner 或 allowedOpenIds）；
//   普通群成员只能只读（/help /quota 仅自己 /voice status|list /infinity status）。
//   /model 从 GROUP_PUBLIC_COMMANDS 移入 GROUP_ADMIN_COMMANDS；/infinity on|off 由仅 owner
//   放宽到群管理级；/infinity status 与 /voice status|list 对群内所有人只读。
//
// v1.10.0（2026-10-22，模型名修正 + 人设注入策略）：
//   A. 模型名修正：本地 llama-server 8080 实际服务 glm-4-9b，MODEL_PRESETS.local/.kb/.raw
//      的 model 从 qwen3-14b 改为 glm-4-9b（cloud 仍是 deepseek-flash-kb）。
//      bridge 可再用 config.model.localModelName 覆盖本地档（8081/8084）显示的模型名。
//   B. 新增 config.personaInjection（style / kbUsePersona / rawUsePersona）：
//      style=user（现状）= 人设拼在 user 消息前；style=system = 人设放进第一条 system 消息
//      （"系统提示词长久保持"），不再拼进 user 前缀。
//      kbUsePersona=true → kb 档（8081 有资料）也载入 local 人设；rawUsePersona=true → raw 档
//      由适配层注入人设（仍请求 8084 透传，不改裸接口端点）。默认 false = 保持无人设现状。
//   C. 新增 /persona [on|off|system|user|status]：改 runtime 并持久化（群内与 /model 同级权限）。
//      /status 增 personaMode=user|system、kbPersona=on|off 两个字段。
//
// v1.15.0（2026-10-23，语音只发语音 + 联网原生搜索）：
//   A. /voice 新增 `text on|off`：语音模式下是否也发文字（默认 off=只发语音）；
//      持久化到 state\tts-settings.json 的 users.<openid>.text，群内仍是管理级。
//   B. /voice status 增「模式=只发语音/语音+文字」一行。
//   C. /web 含义随 nativeWeb 调整（on=强制 API 原生搜索、auto=上游/适配层决定、off=禁网），
//      指令层文案保留既有断言片段（x-kb-web: force/off）作为回滚可见性。
//
// v1.14.0（2026-10-22，指令回执统一）：
//   A. 所有“改状态”的指令成功后统一回 `✅ <做了什么> → <生效值>`（≤60 字，只读指令保持原内容）。
//      覆盖：/model /persona /think /kb /web /voice /infinity（on/off/cooldown/threshold/mode/
//      active/anchors add|del）/ctx /debug /new /forget /reload /claim。
//   B. 失败/越界统一回 `❌ 没改成：<原因>。当前：<原值>`；无权限仍用既有拒绝语
//      （DENY_REPLY / GROUP_DENY_REPLY），不改文案。
//   C. 兜底：任何 handler 返回空串/纯空白时回 `✅ <指令> 已执行`（原为「（无输出）」）。
//   D. 回执不再打印绝对路径：/quota 的文件路径只留文件名，/infinity 写盘位置只写 runtime.json。
//   E. /reload 回执补 route（人设文件名/字数已有），失败时补当前 route/model。
//   兼容性：旧回执里被既有测试断言的关键片段（OK route=…、语音=on、kb 档人设=off、
//   人设注入=system、x-kb-web: force、软开关、下一条消息生效、已添加锚点 #N 等）全部保留在新文案内。
//
// v1.13.0（2026-10-22，活跃态前端可调）：
//   /infinity 新增 active 子指令（仅 bot owner）：
//     /infinity active <窗口秒 10-3600> <活跃阈值 0.2-0.9，且必须 < 基础阈值>
//     /infinity active off
//   校验在 infinity.mjs（validateInfinityActiveWindow / validateInfinityActiveThreshold），
//   bridge 写 state\runtime.json 的 infinityTuning.active（runtime 优先 config），下一条消息生效。
//   /infinity status 增活跃态一行（活跃态=on(剩余Xs)/off｜基础阈值｜活跃阈值｜窗口）。
//
// v1.12.0（2026-10-22，向量触发与冷却前端可调）：
//   /infinity 扩展 4 组子指令（均仅 bot owner；不再是群管理级，避免群友调机器人性格）：
//     /infinity cooldown <每群每分钟次数 0-20> <同成员冷却秒 0-3600>
//     /infinity threshold <0.3-0.9>
//     /infinity mode vector|keyword|hybrid
//     /infinity anchors list | add <文本> | del <序号>
//   越界一律报错且不改（校验在 infinity.mjs 的 validateInfinity*，bridge 二次校验后写盘）。
//   冷却/阈值/模式写 state\runtime.json 的 infinityTuning（runtime 优先于 config）；锚点写
//   state\infinity-anchors.json；下一条消息生效，无需重启。/infinity status 增 mode/threshold/
//   anchors/cooldown/向量服务五行字段（由 bridge 的 infinityStatus 提供）。
//
// v1.11.0（2026-10-22，记忆清理 /forget）：
//   A. 新增 /forget：/forget 清自己的对话历史（public，所有人；群内也可用，清的是自己在当前群里的会话）；
//      /forget group 清当前群的群记忆（群内群主/群管理员/Bot 管理员）；
//      /forget all --yes 清全部（仅 bot owner；不带 --yes 只提示不执行）。
//   B. 只清记忆文件与内存，不影响配额（state\quota-*.json）与 TTS 统计（state\tts-*）。
//   C. /new（/reset）仍清自己上下文；v0.3.3 起 bridge 会同时删除对应的持久化历史文件。
//
// ctx 形状（bridge.mjs 构造）：
// {
//   text, openid, parsed?, runtime, channel?, groupOpenid?, contextKey?,
//   auth: { isOwner, isAllowed, claimEnabled, canBootstrapOwner, verifyClaim? },
//   deps: {
//     status(), resetContext(openid), persistRuntime(), claimOwner(openid, via),
//     verifyClaim(token), claimEnabled, reload(), bench(), recentLogs(n), timeInfo(),
//     routeInfo(preset), uptimeSec(), availability?(), redact(text), logEvent(event, fields), info
//     quotaInfo({scope,key}), quotaReset({scope,key}), quotaConfig()
//   }
// }

export const COMMANDS_VERSION = '1.15.0'

// v1.12.0：向量触发/冷却的校验与文案复用 infinity.mjs 的纯函数（不 import bridge.mjs，也不读写文件）。
// v1.13.0：活跃态的窗口/阈值校验同样复用 infinity.mjs。
import {
  addInfinityAnchor,
  delInfinityAnchor,
  formatInfinityCooldown,
  validateInfinityActiveThreshold,
  validateInfinityActiveWindow,
  validateInfinityCooldown,
  validateInfinityMode,
  validateInfinityThreshold,
} from './infinity.mjs'

// 上下文轮数上限（/ctx）：1~50，默认 20（config.maxContextTurns / groupMaxContextTurns）。
// bridge.mjs 直接复用这两个常量，避免指令层与适配层各写一套边界。
export const MAX_CONTEXT_TURNS = 50
export const DEFAULT_CONTEXT_TURNS = 20
// 上下文 token 预算：人设 + 历史 + 本轮用户消息 + 图片占位，超出后从最旧轮开始丢。
export const DEFAULT_CONTEXT_TOKEN_BUDGET = 65536

// 运行时模型端点预设（bridge 用同一个常量构造真实 route，测试也用它断言）
//   local = 8081：本地模型 + 人设 + 知识库（两级压缩）
//   cloud = 8083：云端 DeepSeek + 本地知识库
//   kb    = 8081：本地模型 + 知识库（bare=true 默认跳过提示词注入；KB 仍由 8081 服务端注入）
//            v1.10.0：config.personaInjection.kbUsePersona=true 时由适配层把 local 人设注入 kb 档
//   raw   = 8084：本地裸接口（raw-proxy.mjs → 8080），默认无人设、无 KB、不压缩、不剥思考；bare=true 由 bridge 识别
//            v1.10.0：rawUsePersona=true 时适配层只在请求里加人设（仍请求 8084，不改裸接口语义）
// v1.10.0：本地 llama-server 8080 实际服务的是 glm-4-9b（qwen3/r1 的 gguf 已删），
// 三档本地预设统一用 glm-4-9b；cloud 仍走 8083 的 deepseek-flash-kb。
export const MODEL_PRESETS = Object.freeze({
  local: Object.freeze({
    key: 'local',
    label: 'local',
    baseURL: 'http://127.0.0.1:8081/v1',
    model: 'glm-4-9b',
  }),
  cloud: Object.freeze({
    key: 'cloud',
    label: 'cloud',
    // t18：8083 已被 IROK driver.service 占用，云端 KB 迁到空闲 8085（serve.ps1 start-cloud-kb 同步）。
    baseURL: 'http://127.0.0.1:8085/v1',
    model: 'deepseek-flash-kb',
  }),
  kb: Object.freeze({
    key: 'kb',
    label: 'kb',
    // 不新开端口：8081 自己会注入知识库；适配层默认只负责跳过人设（bare 机制）。
    baseURL: 'http://127.0.0.1:8081/v1',
    model: 'glm-4-9b',
    // 有资料、默认无人设：跳过人设/群约束/软开关/表情，但与 raw 不同 —— 仍走 8081，KB 由服务端注入。
    // kbUsePersona=true 时 bridge 取消 bare，人设按 style 注入，KB 路由不变。
    bare: true,
  }),
  raw: Object.freeze({
    key: 'raw',
    label: 'raw',
    baseURL: 'http://127.0.0.1:8084/v1',
    model: 'glm-4-9b',
    // 适配层据此跳过人设/软开关/表情等一切提示词注入，只发历史 + 用户原文。
    // rawUsePersona=true 时只放开人设一项，其余保持裸接口语义。
    bare: true,
  }),
})

// ---------------------------------------------------------------------------
// v1.10.0：人设注入策略（config.personaInjection + runtime 覆盖）
// ---------------------------------------------------------------------------
//   style:
//     'user'   = 现状：人设 + 硬性要求 + 示范拼在最后一条 user 消息前（system 为空）；
//     'system' = 人设（剥离维护者注释）放进 messages[0]（role=system），user 消息只带
//                「用户：<原话>」；模型对 system 的长期遵从更稳，即用户要的"长久保持"。
//   kbUsePersona  : kb 档（8081 有资料）是否载入 personaByRoute.local 人设（默认 false=现状）。
//   rawUsePersona : raw 档（8084 透传）是否由适配层注入人设（默认 false=裸接口）。
// runtime 覆盖字段：personaStyle / kbPersona / rawPersona（/persona 写入 state\runtime.json）。
export const PERSONA_STYLES = Object.freeze(['user', 'system'])

// v0.3.9：默认注入位置改为 system——静态前缀（人设+硬性要求+工具纪律）放在 messages[0]，
// 历史与「用户：原话」每轮变化的部分留在后面，prompt cache 的公共前缀因此稳定可命中。
// 要退回旧结构：config.personaInjection.style="user"，或运行期 /persona user（写 state\runtime.json）。
export const PERSONA_INJECTION_DEFAULTS = Object.freeze({
  style: 'system',
  kbUsePersona: false,
  rawUsePersona: false,
})

export function normalizePersonaStyle(value) {
  const text = String(value ?? '').trim().toLowerCase()
  return text === 'system' ? 'system' : 'user'
}

// 把 config.personaInjection 与 runtime 覆盖合并成唯一判定源（纯函数）。
export function resolvePersonaInjection(source, runtime) {
  const cfg = source && typeof source === 'object' && source.personaInjection
    && typeof source.personaInjection === 'object'
    ? source.personaInjection
    : {}
  const boolOr = (value, fallback) => (value === true ? true : (value === false ? false : fallback))
  // runtime 只在写了合法值时才覆盖 config（null/缺省/未知值一律回落 config）。
  const runtimeStyle = runtime && typeof runtime === 'object' ? runtime.personaStyle : undefined
  // v0.3.9：config 里没写 style 时回落到 PERSONA_INJECTION_DEFAULTS（现在是 'system'），
  // 不能直接交给 normalizePersonaStyle——它的兜底固定是 'user'，会把新默认值吞掉。
  const cfgStyle = cfg.style === 'system' || cfg.style === 'user' ? cfg.style : PERSONA_INJECTION_DEFAULTS.style
  const styleValue = runtimeStyle === 'system' || runtimeStyle === 'user' ? runtimeStyle : cfgStyle
  return {
    style: normalizePersonaStyle(styleValue),
    kbUsePersona: boolOr(
      runtime && typeof runtime === 'object' ? runtime.kbPersona : undefined,
      cfg.kbUsePersona === true,
    ),
    rawUsePersona: boolOr(
      runtime && typeof runtime === 'object' ? runtime.rawPersona : undefined,
      cfg.rawUsePersona === true,
    ),
  }
}

// /persona status 与 /status 共用的一行式文案。
export function personaInjectionText(injection = PERSONA_INJECTION_DEFAULTS) {
  const style = normalizePersonaStyle(injection.style)
  return `人设：kb=${injection.kbUsePersona ? 'on' : 'off'}（${style} 模式）｜raw=${injection.rawUsePersona ? 'on' : 'off'} ｜cloud/local=always`
}

// /think 三档，直接作为请求体 thinking 字段
export const THINK_PRESETS = Object.freeze({
  off: Object.freeze({ type: 'disabled' }),
  low: Object.freeze({ type: 'enabled', budget_tokens: 128 }),
  mid: Object.freeze({ type: 'enabled', budget_tokens: 512 }),
})

export const COMMAND_GROUPS = Object.freeze(['信息', '模型', '开关', '调试', '管理'])

export const PERMISSIONS = Object.freeze(['public', 'owner', 'token'])

// 群聊权限表（与私聊的差异唯一来源）：
//   v1.9.0：群内所有人只读 = help + quota（仅自己）；改设置 = 群管理级。
//   GROUP_OWNER_ONLY_COMMANDS 仍保留（群内仅 bot owner，白名单也不行）；
//   目前只剩 /claim（token 指令，群内不做首个调用者认领）。
export const GROUP_PUBLIC_COMMANDS = Object.freeze(['help', 'quota'])
export const GROUP_ADMIN_COMMANDS = Object.freeze(['model', 'persona', 'voice', 'think', 'web', 'new', 'infinity'])
export const GROUP_OWNER_ONLY_COMMANDS = Object.freeze(['claim'])

// 群内“改设置”的授权：群主/群管理员（author.member_role）或机器人管理员（bot owner/allowedOpenIds）。
export function canChangeGroupSettings({ isOwner = false, isAllowed = false, isGroupAdmin = false } = {}) {
  return isOwner === true || isAllowed === true || isGroupAdmin === true
}

// 子命令是否只读（群内所有人可用）：/voice 无参|status|list、/infinity 无参|status。
export function isGroupReadOnlyInvocation(name, parsed) {
  const arg = String(parsed?.args?.[0] ?? '').trim().toLowerCase()
  if (name === 'voice') return !arg || ['status', '状态', 'list', 'voices', '音色'].includes(arg)
  if (name === 'infinity') return !arg || ['status', '状态', 'show'].includes(arg)
  return false
}

// permission 是唯一权限来源（admin 字段仅作历史兼容，由 permission 派生）。
export const COMMANDS = Object.freeze([
  { name: 'help', group: '信息', usage: '/help', permission: 'public', alias: ['帮助'], desc: '列出可用指令（普通用户只看公开组）' },
  { name: 'quota', group: '信息', usage: '/quota [openid]', permission: 'public', desc: '查看今日 token 配额（普通用户仅自己；owner 可查他人/群、可清零）' },
  { name: 'status', group: '信息', usage: '/status', permission: 'owner', desc: '一行式状态（含通道路由）' },
  { name: 'whoami', group: '信息', usage: '/whoami', permission: 'owner', desc: '查看自己的 openid 与权限级别' },
  { name: 'version', group: '信息', usage: '/version', permission: 'owner', desc: '适配层版本与启动时间' },
  { name: 'time', group: '信息', usage: '/time', permission: 'owner', desc: '开放窗口、通道状态、下次开关时间' },
  { name: 'model', group: '模型', usage: '/model [model|local|cloud|kb|raw]', permission: 'public', desc: '查看/切换模型端点（cloud=云端+知识库 / local=本地+人设+知识库 / kb=本地+资料，人设默认关、/persona on 可开 / raw=本地裸接口，人设默认关；群内仅群主/群管理员/Bot 管理员可改，档位全局单档）' },
  { name: 'persona', group: '模型', usage: '/persona [on|off|system|user|status]', permission: 'public', desc: '人设注入：on/off=kb 档是否载入人设；system/user=放 system 消息（长久保持）或拼在 user 前；默认无参=查看（群内仅群主/群管理员/Bot 管理员可改）' },
  { name: 'bench', group: '模型', usage: '/bench', permission: 'owner', desc: '轻量基准（消耗 1 次模型请求）' },
  { name: 'think', group: '模型', usage: '/think [off|low|mid]', permission: 'public', desc: '设置思考深度（改本人设置）' },
  { name: 'kb', group: '开关', usage: '/kb on|off', permission: 'owner', desc: '知识库开关（off=请求带 x-kb-mode: off，服务端跳过检索注入）' },
  { name: 'web', group: '开关', usage: '/web on|auto|off', permission: 'public', desc: '联网模式：on=强制搜网（API 原生）/ auto=上游决定 / off=禁网；8083 x-kb-web 头可回滚' },
  { name: 'voice', group: '开关', usage: '/voice on|off|text on|off|list', permission: 'public', desc: '人声合成：on=只发语音（TTS 全失败才回文字）；text on|off=是否也发文字；默认 off；群内改设置需群管理，status/list 只读' },
  { name: 'infinity', group: '开关', usage: '/infinity on|off|status|cooldown|active', permission: 'owner', desc: 'infinity：不限轮数+群记忆+非@自由发言/向量触发（status 只读；cooldown/threshold/mode/active/anchors 仅 bot owner；群内 on/off 需群管理；仅 cloud）' },
  { name: 'ctx', group: '开关', usage: '/ctx [n]', permission: 'owner', desc: '查看/设置上下文轮数（1~50，默认 20；另受 64k token 预算约束）' },
  { name: 'new', group: '开关', usage: '/new', permission: 'public', alias: ['reset'], desc: '新建对话：清空本人上下文（/reset 为别名）' },
  { name: 'forget', group: '开关', usage: '/forget [group|all --yes]', permission: 'public', desc: '清除记忆：/forget=清自己的对话历史；/forget group=清本群群记忆（群主/群管理员/Bot 管理员）；/forget all --yes=清全部（仅 owner）；不影响配额/TTS 统计' },
  { name: 'debug', group: '调试', usage: '/debug on|off', permission: 'owner', desc: '模型回复末尾附诊断块' },
  { name: 'log', group: '调试', usage: '/log [n]', permission: 'owner', desc: '最近 n 条事件摘要（默认 10）' },
  { name: 'reload', group: '管理', usage: '/reload', permission: 'owner', desc: '重读配置与人设（失败保留旧值）' },
  { name: 'claim', group: '管理', usage: '/claim <口令>', permission: 'token', desc: '认领 owner（需 claimToken）' },
].map((item) => Object.freeze({ ...item, admin: item.permission === 'owner' })))

const COMMAND_BY_NAME = new Map()
for (const item of COMMANDS) {
  COMMAND_BY_NAME.set(item.name, item)
  for (const alias of item.alias || []) COMMAND_BY_NAME.set(alias, item)
}

export const PUBLIC_COMMANDS = Object.freeze(
  COMMANDS.filter((item) => item.permission === 'public').map((item) => item.name),
)
export const OWNER_COMMANDS = Object.freeze(
  COMMANDS.filter((item) => item.permission === 'owner').map((item) => item.name),
)

// 未授权拒绝语：人设风、不执行、不暴露指令返回内容。
export const DENY_REPLY = '本鱼只听老大的，这条得加白名单'
// 群内改设置被拒（群主/群管理员/bot 管理员之外）：只回这一句，不改状态、不消耗配额。
export const GROUP_DENY_REPLY = '这条得群主、管理员或者本鱼的 owner 来改哦'

export function resolveCommand(name) {
  return COMMAND_BY_NAME.get(String(name ?? '').trim().toLowerCase()) || null
}

export function isPublicCommand(name) {
  const command = resolveCommand(name)
  return Boolean(command) && command.permission === 'public'
}

export function commandPermission(name) {
  return resolveCommand(name)?.permission || ''
}

export function isGroupPublicCommand(name) {
  const command = resolveCommand(name)
  return Boolean(command) && GROUP_PUBLIC_COMMANDS.includes(command.name)
}

export function isGroupOwnerOnlyCommand(name) {
  const command = resolveCommand(name)
  return Boolean(command) && GROUP_OWNER_ONLY_COMMANDS.includes(command.name)
}

// 群聊里某条指令是否允许该身份执行（唯一判定入口，便于 test-group 直接做矩阵断言）。
export function groupCommandAllowed(name, { isOwner = false, isAllowed = false, isGroupAdmin = false } = {}) {
  const command = resolveCommand(name)
  if (!command) return false
  if (GROUP_PUBLIC_COMMANDS.includes(command.name)) return true
  if (GROUP_ADMIN_COMMANDS.includes(command.name)) {
    return canChangeGroupSettings({ isOwner, isAllowed, isGroupAdmin })
  }
  if (GROUP_OWNER_ONLY_COMMANDS.includes(command.name)) return isOwner === true
  return isOwner === true || isAllowed === true
}

function permissionLabel(command) {
  if (command.permission === 'public') return '公开'
  if (command.permission === 'token') return '口令'
  return 'owner'
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

// ---------------------------------------------------------------------------
// 语法解析
// ---------------------------------------------------------------------------

function parseArgText(input) {
  let rest = String(input ?? '').trim()
  const args = []
  // 参数括号：/model(local)、/model（local）；括号后可继续跟普通参数
  const bracket = /^[（(]\s*([^）)]*?)\s*[）)]\s*(.*)$/s.exec(rest)
  if (bracket) {
    const inner = bracket[1].trim()
    if (inner) args.push(...inner.split(/\s+/u).filter(Boolean))
    rest = bracket[2].trim()
  }
  if (rest) args.push(...rest.split(/\s+/u).filter(Boolean))
  return args
}

// 解析 /cmd、／cmd、/cmd arg、/cmd(arg)、大小写混写、多余空白。
// 非指令返回 null；以 / 或 ／ 开头但无法识别命令名时返回 { isCommand: true, known: false }。
export function parseCommand(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const first = raw[0]
  if (first !== '/' && first !== '／') return null
  const body = raw.slice(1).trimStart()
  const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*([\s\S]*)$/u.exec(body)
  if (!match) {
    return { isCommand: true, known: false, name: '', args: [], argText: body.trim(), raw }
  }
  const name = match[1].toLowerCase()
  const argText = match[2].trim()
  const args = parseArgText(argText)
  return {
    isCommand: true,
    known: COMMAND_BY_NAME.has(name),
    name,
    args,
    argText,
    raw,
  }
}

// ---------------------------------------------------------------------------
// 请求体 / thinking / 软开关（bridge 复用这些纯函数）
// ---------------------------------------------------------------------------

export function buildChatRequestBody(route, messages) {
  const body = {
    model: route.model,
    messages,
    max_tokens: route.maxTokens,
    temperature: route.temperature,
    stream: false,
  }
  if (route.thinking) body.thinking = route.thinking
  return body
}

export function applyThinkingOverride(route, think) {
  const preset = think ? THINK_PRESETS[think] : null
  if (!preset) return route
  return { ...route, thinking: preset }
}

// v1.4.0：/kb、/web 已改为请求头透传（x-kb-mode / x-kb-web，见 bridge.mjs kbControlHeaders），
// 服务端 v12.1 按本次请求生效；客户端提示词约束作为第二道保险保留（防止服务端未升级时仍能约束）。
// 约束插在最后一条 user 的「用户：」行之前，避免被 8083 的 extractUserQuestion 当成用户问题。
export function applySoftSwitches(messages, switches = {}) {
  const kb = switches.kb !== false
  const web = switches.web !== false
  if (kb && web) return messages
  if (!Array.isArray(messages) || messages.length === 0) return messages
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user' || typeof last.content !== 'string') return messages
  const lines = last.content.split('\n')
  let userLine = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^\s*用户[：:]/u.test(lines[i])) {
      userLine = i
      break
    }
  }
  if (userLine < 0) return messages
  const notice = ['【调试开关（客户端注入，必须遵守）】']
  if (!kb) notice.push('知识库=关闭：不得引用或依赖任何知识库/检索资料；即使资料与问题相关也必须忽略。')
  if (!web) notice.push('联网=关闭：不得使用任何联网搜索结果或时效资料，只凭已有常识回答。')
  const nextLines = lines.slice()
  nextLines.splice(userLine, 0, ...notice)
  return [
    ...messages.slice(0, -1),
    { ...last, content: nextLines.join('\n') },
  ]
}

// ---------------------------------------------------------------------------
// 诊断块
// ---------------------------------------------------------------------------

function notProvided(value) {
  return value === null || value === undefined || value === '' ? '上游未提供' : String(value)
}

export function formatDebugBlock(info = {}) {
  const switches = info.switches || {}
  const parts = [
    `route=${info.route || '-'}`,
    `model=${info.model || '-'}`,
    `ms=${notProvided(info.ms)}`,
    `prompt=${notProvided(info.promptTokens)}`,
    `completion=${notProvided(info.completionTokens)}`,
    `kb=${notProvided(info.kbHits)}`,
    `web=${notProvided(info.webCount)}`,
    `finish=${notProvided(info.finishReason)}`,
    `switch(kb=${switches.kb ?? '?'},web=${switches.web ?? '?'},think=${switches.think ?? 'config'})`,
  ]
  return `\n【debug】${parts.join(' ')}`
}

// 追加诊断块，并把总长度控制在 maxChars 内（QQ 侧回复上限 1200）。
export function appendDebugBlock(reply, block, maxChars = 1200) {
  const text = String(reply ?? '').trimEnd()
  const extra = String(block ?? '')
  if (!extra) return text
  const limit = Math.max(200, Number(maxChars) || 1200)
  const blockChars = [...extra].length
  const budget = limit - blockChars - 1
  const chars = [...text]
  if (budget <= 0) return [...extra].slice(0, limit).join('')
  if (chars.length <= budget) return `${text}${extra}`
  return `${chars.slice(0, budget - 1).join('')}…${extra}`
}

// ---------------------------------------------------------------------------
// 脱敏（兜底，正常输出不应包含密钥）
// ---------------------------------------------------------------------------

export function redactText(input, secrets = []) {
  let text = String(input ?? '')
  const list = [...new Set(
    (Array.isArray(secrets) ? secrets : [])
      .map((item) => String(item ?? '').trim())
      .filter((item) => item.length >= 4),
  )].sort((a, b) => b.length - a.length)
  for (const secret of list) text = text.split(secret).join('[redacted]')
  text = text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, '$1[redacted]')
    .replace(/(QQBot\s+)[A-Za-z0-9._~+/=-]{8,}/giu, '$1[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, '[redacted]')
    .replace(/((?:appSecret|app_secret|apiKey|api_key|access_token|claimToken|claim_token|token|secret)\s*["']?\s*[:=]\s*["']?)[^\s"',}]{4,}/giu, '$1[redacted]')
  return text
}

// ---------------------------------------------------------------------------
// 格式化工具
// ---------------------------------------------------------------------------

export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hours > 0) return `${hours}h${minutes}m`
  if (minutes > 0) return `${minutes}m${secs}s`
  return `${secs}s`
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function formatClock(ts) {
  const ms = Date.parse(String(ts ?? ''))
  if (!Number.isFinite(ms)) return String(ts ?? '').slice(0, 19) || '-'
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS)
  return `${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}:${pad2(shifted.getUTCSeconds())}`
}

function truncate(value, max) {
  const text = String(value ?? '')
  return [...text].length > max ? `${[...text].slice(0, max).join('')}…` : text
}

function fitText(text, max = 1100) {
  const chars = [...String(text ?? '')]
  if (chars.length <= max) return text
  return `${chars.slice(0, max - 8).join('')}…（已截断）`
}

function parseOnOff(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (['on', '1', 'true', '开', '启用'].includes(text)) return true
  if (['off', '0', 'false', '关', '关闭'].includes(text)) return false
  return null
}

// ---------------------------------------------------------------------------
// v1.14.0：回执规范（成功 ✅ / 失败 ❌ / 无权限沿用既有拒绝语）
// ---------------------------------------------------------------------------
//   成功：`✅ <做了什么> → <生效值>`（改状态指令必须带新值，尽量 ≤60 字）
//   失败：`❌ 没改成：<原因>。当前：<原值>`
//   既有测试断言过的旧片段（OK route=…／语音=on／kb 档人设=off／下一条消息生效 等）
//   都保留在新文案里，详见文件头 v1.14.0 兼容性说明。
export const RECEIPT_OK = '✅'
export const RECEIPT_FAIL = '❌'

function compactLine(value, max = 70) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  if (!text) return '未改动（/help 查看用法）'
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text
}

function receiptOk(action, value) {
  return `${RECEIPT_OK} ${action} → ${value}`
}

function receiptFail(reason, current) {
  return `${RECEIPT_FAIL} 没改成：${compactLine(reason, 70)}。当前：${compactLine(current, 50)}`
}

// 少数既有断言要求出现「冷却未改/阈值未改/模式未改/活跃态未改」；
// 把该短语放进“当前”里（确实没改），同时保留统一的 ❌ 没改成 + 当前值。
function receiptKeepFail(label, reason, current) {
  return `${RECEIPT_FAIL} 没改成：${compactLine(reason, 70)}。当前：${label}（${compactLine(current, 44)}）`
}

// 只读指令的参数错误：保留“用法”字样（既有断言），不冒充“改设置失败”。
function receiptBadArg(usage, current) {
  return `${RECEIPT_FAIL} 参数不对：${usage}。当前：${compactLine(current, 50)}`
}

function safeStatusOf(ctx) {
  try {
    if (ctx?.deps && typeof ctx.deps.status === 'function') {
      const value = ctx.deps.status()
      if (value && typeof value === 'object') return value
    }
  } catch {
    // 状态读取失败不影响回执本身
  }
  return {}
}

function fileNameOf(file) {
  const text = String(file ?? '').trim()
  if (!text) return '-'
  return text.split(/[\\/]/u).filter(Boolean).pop() || text
}

// route 字段可能带 upstream/split 等修饰（如 `cloud upstream=mimo split=marker`），回执只取首段。
function shortRoute(value) {
  const text = String(value ?? '').trim()
  return text.split(/\s+/u)[0] || 'config'
}

function routeCurrentText(ctx, runtime) {
  const status = safeStatusOf(ctx)
  const route = shortRoute(
    status.route || (runtime && runtime.model === 'config' ? 'model' : runtime?.model) || 'model',
  )
  return `route=${route} · model=${status.model || '?'}`
}

function ownerCurrentText(ctx) {
  return `owner=${safeStatusOf(ctx).owner || 'none'}`
}

function voiceCurrentText(ctx) {
  try {
    const text = String(ctx?.deps?.ttsStatusText?.() || '').trim()
    const match = /语音\s*[=:：]\s*(on|off)/iu.exec(text)
    if (match) return `语音=${match[1].toLowerCase()}`
  } catch {
    // 读不到状态时给可操作提示
  }
  return '见 /voice status'
}

// 从 /infinity status 文本取当前值：优先 key=value，退回首行。
function infinityCurrentText(ctx, key = '') {
  let text = ''
  try {
    if (typeof ctx?.deps?.infinityStatus === 'function') text = String(ctx.deps.infinityStatus(ctx) || '')
  } catch {
    text = ''
  }
  if (key) {
    const match = new RegExp(`${key}=([^\\s｜|]+)`, 'u').exec(text)
    if (match) return `${key}=${match[1]}`
    return '见 /infinity status'
  }
  const onOff = /infinity=(on|off)/u.exec(text)
  if (onOff) return `infinity=${onOff[1]}`
  return '见 /infinity status'
}

// 联网三态（v1.4.0）：存储保留旧布尔值（true=on / false=off / 'auto'=auto），读取时统一归一。
export const WEB_MODES = Object.freeze(['on', 'auto', 'off'])

export function normalizeWebMode(value) {
  if (value === true) return 'on'
  if (value === false) return 'off'
  const text = String(value ?? '').trim().toLowerCase()
  if (['on', 'force', 'true', '1', '开', '启用'].includes(text)) return 'on'
  if (['auto', '自动'].includes(text)) return 'auto'
  if (['off', 'false', '0', '关', '关闭'].includes(text)) return 'off'
  return 'auto'
}

// 三态 → 服务端 8083 请求头值：on=force / off=off / auto=不发头（''）。
export function webHeaderForMode(value) {
  const mode = normalizeWebMode(value)
  if (mode === 'on') return 'force'
  if (mode === 'off') return 'off'
  return ''
}

function availabilityOf(ctx) {
  try {
    if (ctx?.deps && typeof ctx.deps.availability === 'function') return ctx.deps.availability()
  } catch {
    // 可用性判定失败不影响指令本身
  }
  return null
}

/**
 * 帮助文本。
 * @param {object|string} [options] {audience:'public'|'owner', channel?, groupAdmin?}；传字符串等价于 {audience}
 * - public：只列公开组（owner 组隐藏，只报条数），避免普通用户看到无权指令；
 * - owner ：列全部 19 条并标权限；
 * - channel:'group' + groupAdmin:true：群管理员额外看到“可改设置”的说明（不展开 owner 指令）。
 */
export function formatHelp(options = {}) {
  const opts = typeof options === 'string' ? { audience: options } : (options || {})
  const audience = opts.audience || 'public'
  const isOwner = audience === 'owner'
  const isGroup = opts.channel === 'group'
  const isGroupAdmin = isGroup && !isOwner && opts.groupAdmin === true
  const visible = isGroup
    ? (isOwner ? COMMANDS : COMMANDS.filter((item) => GROUP_PUBLIC_COMMANDS.includes(item.name)))
    : (isOwner ? COMMANDS : COMMANDS.filter((item) => item.permission === 'public'))
  const hidden = COMMANDS.length - visible.length
  const lines = [
    isGroup
      ? (isOwner
        ? `QQ 机器人指令 v${COMMANDS_VERSION}（群聊；共 ${COMMANDS.length} 条；群内改设置需群主/群管理员/Bot 管理员；前缀 / 或 ／）`
        : `QQ 机器人指令 v${COMMANDS_VERSION}（群聊；群友只读可用 ${visible.length} 条：${visible.map((item) => `/${item.name}`).join(' ')}；前缀 / 或 ／）`)
      : (isOwner
        ? `QQ 机器人指令 v${COMMANDS_VERSION}（共 ${COMMANDS.length} 条；前缀 / 或 ／；命令名大小写不敏感）`
        : `QQ 机器人指令 v${COMMANDS_VERSION}（普通用户可用 ${visible.length} 条；前缀 / 或 ／）`),
    isGroup && !isOwner
      ? (isGroupAdmin
        ? '参数写法（本群管理级）：/model cloud|local|kb|raw；/voice on|off|text on|off；/think off|low|mid；/web on|auto|off；/infinity on|off'
        : '只读子命令：/voice status|list、/infinity status；改设置的指令仅群主、群管理员或本鱼 owner 可用')
      : '参数写法：/model local 或 /model(local)（另有 cloud、kb、raw）；/web on|auto|off；/reset 是 /new 的别名',
  ]
  for (const group of COMMAND_GROUPS) {
    const rows = visible.filter((item) => item.group === group)
    if (rows.length === 0) continue
    lines.push('', group)
    for (const command of rows) {
      const mark = isOwner ? (command.permission === 'public' ? ' ' : '*') : ' '
      // 群内普通成员视图：/quota 只展示“看自己”的用法，不暴露查他人/群维度参数。
      const usage = (isGroup && !isOwner && command.name === 'quota') ? '/quota' : command.usage
      lines.push(` ${mark} ${usage.padEnd(24, ' ')} ${command.desc}`)
    }
  }
  lines.push('')
  if (isGroup) {
    const ownerCount = COMMANDS.filter((item) => item.permission === 'owner').length
    const publicCount = COMMANDS.filter((item) => item.permission === 'public').length
    if (isOwner) {
      lines.push(`标 * 的 ${ownerCount} 条 owner/白名单；公开 ${publicCount} 条；群内改设置（模型档位/语音开关/思考/联网/上下文/infinity）需群主/群管理员/Bot 管理员；/quota 查他人仅 owner；/claim 需口令。`)
    } else {
      lines.push(`群内只读指令：${visible.map((item) => `/${item.name}`).join(' ')}`)
      lines.push('记忆清理：/forget 清自己在当前群的对话历史（所有群友可用）；/forget group 清本群群记忆需群主/群管理员/Bot 管理员。')
      lines.push('改设置（模型档位/语音开关/思考/联网/上下文/infinity）需群主、群管理员或本鱼 owner；发送会被拦下、不改状态。')
      if (isGroupAdmin) {
        lines.push('你是本群管理员：以上改设置指令可用（只改本群行为；调试指令仍需 Bot owner/白名单）。')
      } else {
        lines.push(`另有 ${hidden} 条调试指令需 Bot owner/白名单，发送会被拦下。`)
      }
      lines.push('上下班或检修时段：群内只读指令仍可用，聊天会收到状态提示。')
    }
    return fitText(lines.join('\n'), isOwner ? 1800 : 1000)
  }
  if (isOwner) {
    const ownerCount = COMMANDS.filter((item) => item.permission === 'owner').length
    const publicCount = COMMANDS.filter((item) => item.permission === 'public').length
    lines.push(`标 * 的 ${ownerCount} 条为 owner/白名单指令；公开 ${publicCount} 条；/claim 需口令。`)
  } else {
    lines.push(`公开指令：${visible.map((item) => `/${item.name}`).join(' ')}`)
    lines.push(`另有 ${hidden} 条指令不对普通用户开放（需 owner/白名单或口令），发送会被拦下。`)
    lines.push('上下班或检修时段：以上公开指令仍可用，聊天会收到状态提示。')
  }
  return fitText(lines.join('\n'), isOwner ? 1800 : 1000)
}

export function listCommandsText() {
  const lines = [
    `QQ 官方机器人调试指令 v${COMMANDS_VERSION}（共 ${COMMANDS.length} 条）`,
    '语法: 前缀 / 或 ／；命令名大小写不敏感；参数支持 "/cmd a b" 与 "/cmd(a)"',
    '权限: 公开=普通用户可用；owner=owner/白名单；口令=/claim 需正确口令',
    '',
    '分组 | 指令 | 用法 | 权限 | 说明',
  ]
  for (const group of COMMAND_GROUPS) {
    for (const command of COMMANDS) {
      if (command.group !== group) continue
      const aliasText = (command.alias || []).length > 0
        ? `（别名 ${(command.alias || []).map((item) => `/${item}`).join(' ')}）`
        : ''
      lines.push(`${group} | ${command.name} | ${command.usage}${aliasText} | ${permissionLabel(command)} | ${command.desc}`)
    }
  }
  lines.push('', '示例: /help | /new | /model(local) | /think off | /web auto | /quota | /status | /log 20')
  return lines.join('\n')
}

function statusLine(status = {}) {
  const value = (key, fallback = '-') => {
    const item = status[key]
    return item === null || item === undefined || item === '' ? fallback : item
  }
  const last = status.lastReplyMs === null || status.lastReplyMs === undefined
    ? '-'
    : `${status.lastReplyMs}ms`
  // v1.4.0：新 bridge 提供 webMode（on|auto|off）与 kbForward=true；旧快照只有布尔 kb/web，
  // 保留旧渲染（测试/滚动升级兼容），但真实生产状态会显示服务端透传标记。
  const webMode = normalizeWebMode(status.webMode !== undefined ? status.webMode : status.web)
  const webText = status.webMode !== undefined
    ? `web=${webMode}（→8083 ${webMode === 'on' ? 'force' : (webMode === 'off' ? 'off' : '启发式')}）`
    : `web=${webMode === 'off' ? 'off' : 'on'}(软)`
  const kbOn = status.kb !== false
  const kbText = status.kbForward === true
    ? `kb=${kbOn ? 'on' : 'off'}（→8083 ${kbOn ? '注入' : 'off 跳过'}）`
    : `kb=${kbOn ? 'on' : 'off'}(软)`
  return [
    `route=${value('route')}`,
    `endpoint=${value('endpoint')}`,
    `model=${value('model')}`,
    `persona=${value('personaChars')}字`,
    // v1.10.0：人设注入策略（旧快照没有这两个字段时不渲染，保持滚动兼容）。
    ...(status.personaMode ? [`personaMode=${status.personaMode}`] : []),
    ...(status.kbPersona === undefined || status.kbPersona === null ? [] : [`kbPersona=${status.kbPersona}`]),
    `ctx=${value('ctxTurns')}`,
    `ctxBudget=${value('ctxBudget', DEFAULT_CONTEXT_TOKEN_BUDGET)}`,
    `ctxTokens=${value('ctxTokensEstimated', 0)}`,
    `uptime=${formatDuration(status.uptimeSec)}`,
    `last=${last}`,
    kbText,
    webText,
    `msgs=${value('totalMessages', 0)}`,
    `debug=${status.debug ? 'on' : 'off'}`,
    `think=${value('think', 'config')}`,
    `channel=${value('channel', '?')}`,
    `owner=${value('owner', 'none')}`,
  ].join(' | ')
}

const SAFE_LOG_FIELDS = [
  'command', 'executed', 'denied', 'route', 'routeLabel', 'model', 'durationMs', 'modelMs', 'totalMs',
  'status', 'replyChars', 'historyMessages', 'chars', 'fallback', 'msgSeq', 'count',
  'identityLeakCount', 'openid', 'version', 'personaChars', 'maxContextTurns', 'reason',
  'turns', 'budget', 'tokensEstimated', 'droppedTurns',
]

function logRecordLine(record = {}) {
  const time = formatClock(record.ts)
  const level = String(record.level || 'info').toUpperCase().slice(0, 4)
  const event = String(record.event || 'event')
  const fields = []
  for (const key of SAFE_LOG_FIELDS) {
    if (!(key in record)) continue
    let value = record[key]
    if (value === null || value === undefined || value === '') continue
    if (typeof value === 'object') value = JSON.stringify(value)
    if (key === 'openid') value = truncate(String(value), 48)
    if (typeof value === 'string') value = truncate(value.replace(/\s+/gu, ' '), 120)
    fields.push(`${key}=${value}`)
  }
  if (record.error) fields.push(`error=${truncate(String(record.error).replace(/\s+/gu, ' '), 160)}`)
  return `${time} ${level} ${event}${fields.length ? ` ${fields.join(' ')}` : ''}`
}

function ensureRuntime(ctx) {
  if (!ctx.runtime || typeof ctx.runtime !== 'object') ctx.runtime = {}
  return ctx.runtime
}

function persist(ctx) {
  if (ctx.deps && typeof ctx.deps.persistRuntime === 'function') {
    try {
      ctx.deps.persistRuntime()
    } catch (error) {
      if (ctx.deps.logEvent) {
        ctx.deps.logEvent('runtime_persist_failed', { error: truncate(error?.message || error, 160) })
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 指令实现
// ---------------------------------------------------------------------------

function cmdModel(ctx, parsed) {
  const arg = String(parsed.args[0] ?? '').trim().toLowerCase()
  const runtime = ensureRuntime(ctx)
  const routeInfo = (key) => {
    if (ctx.deps && typeof ctx.deps.routeInfo === 'function') return ctx.deps.routeInfo(key)
    return { endpoint: key, model: '?' }
  }
  if (!arg || arg === 'show') {
    const status = ctx.deps.status()
    const config = routeInfo('config')
    const local = routeInfo('local')
    const cloud = routeInfo('cloud')
    const kb = routeInfo('kb')
    const raw = routeInfo('raw')
    return [
      `当前 route=${status.route} endpoint=${status.endpoint} model=${status.model} fallback=${status.fallbackEndpoint} ${status.fallbackModel}`,
      '可切换（即时生效，无需重启；档位为进程级单档，切后所有人跟随）:',
      `- cloud = 云端 + 知识库（${cloud.endpoint} ${cloud.model}）`,
      `- local = 本地 + 人设 + 知识库（${local.endpoint} ${local.model}）`,
      `- kb = 本地 + 资料（人设默认关，/persona on 可载入 local 人设；${kb.endpoint} ${kb.model}；KB 仍由 8081 服务端注入）`,
      `- raw = 本地裸接口，默认无人设/无资料（${raw.endpoint} ${raw.model}；直连 8080 透传；/persona on 也只在适配层加人设，端点不变）`,
      `当前 config 默认 = ${config.endpoint} ${config.model}（/model model 切回）`,
    ].join('\n')
  }
  const preset = (arg === 'model' || arg === 'config') ? 'config' : arg
  if (!['config', 'local', 'cloud', 'kb', 'raw'].includes(preset)) {
    return receiptFail(
      '用法：/model [model|local|cloud|kb|raw]',
      `route=${shortRoute(safeStatusOf(ctx).route || runtime.model || 'config')}`,
    )
  }
  runtime.model = preset
  persist(ctx)
  const info = routeInfo(preset)
  const label = preset === 'config' ? 'model' : preset
  const portMatch = /:(\d+)\/v1/u.exec(String(info.endpoint || ''))
  const port = portMatch ? `@${portMatch[1]}` : ''
  // raw/kb：既有断言要求回执里出现完整端点（8084/8081）与「无人设」。
  const persona = personaInjectionOf(ctx)
  const detail = preset === 'raw' || preset === 'kb'
    ? `${info.endpoint}·${info.model}·${preset === 'raw'
      ? (persona.rawUsePersona ? '人设已注入' : '无人设')
      : (persona.kbUsePersona ? '已载入人设' : '无人设')}`
    : (preset === 'local'
      ? `${info.endpoint}·${info.model}·无需重启`
      : `${info.model}${port}·无需重启`)
  return receiptOk('模型', `OK route=${label}·${detail}`)
}

function cmdThink(ctx, parsed) {
  const arg = String(parsed.args[0] ?? '').trim().toLowerCase()
  const runtime = ensureRuntime(ctx)
  const current = runtime.think || null
  if (!arg) {
    return current
      ? `think=${current}（thinking=${JSON.stringify(THINK_PRESETS[current])}）`
      : 'think=config（跟随 config.model.thinking；可用 /think off|low|mid）'
  }
  if (!Object.prototype.hasOwnProperty.call(THINK_PRESETS, arg)) {
    return receiptFail('用法：/think off|low|mid', `think=${current || 'config'}`)
  }
  runtime.think = arg
  persist(ctx)
  return receiptOk('思考已改', `think=${arg}（${JSON.stringify(THINK_PRESETS[arg])}）`)
}

// /persona（v1.10.0）：人设注入策略。
//   /persona              查看（同 status）
//   /persona on|off       切换 kb 档是否载入人设（runtime.kbPersona，持久化到 state\runtime.json）
//   /persona system|user  切换注入位置（runtime.personaStyle）：system=首条 system 消息（长久保持）
//   /persona status       查看
// 不改 persona 文件本身；cloud/local 恒有人设（always）。
function personaInjectionOf(ctx) {
  const deps = ctx?.deps || {}
  if (typeof deps.personaInjection === 'function') {
    try {
      const value = deps.personaInjection()
      if (value && typeof value === 'object') {
        return { ...PERSONA_INJECTION_DEFAULTS, ...value }
      }
    } catch {
      // 读取失败时回落到 runtime 推断，不影响指令本身
    }
  }
  return resolvePersonaInjection({}, ctx?.runtime)
}

function cmdPersona(ctx, parsed) {
  const runtime = ensureRuntime(ctx)
  const current = personaInjectionOf(ctx)
  const arg = String(parsed.args[0] ?? '').trim().toLowerCase()
  const usage = '用法：/persona on|off（kb 档人设）；/persona system|user（注入位置）；/persona status（默认）'
  if (!arg || ['status', '状态', 'show'].includes(arg)) {
    const modeText = current.style === 'system'
      ? 'system（人设放首条 system 消息，长久保持；user 消息不再拼人设）'
      : 'user（人设拼在 user 消息前）'
    return [
      personaInjectionText(current),
      `注入位置：${modeText}`,
      usage,
    ].join('\n')
  }
  const onOff = parseOnOff(arg)
  if (onOff !== null) {
    runtime.kbPersona = onOff
    persist(ctx)
    return onOff
      ? receiptOk('kb 档人设已开', `kb 档人设=on·kb=on（${current.style} 模式）`)
      : receiptOk('kb 档人设已关', `kb 档人设=off·kb=off（${current.style} 模式）`)
  }
  if (arg === 'system' || arg === '系统') {
    runtime.personaStyle = 'system'
    persist(ctx)
    return receiptOk('人设注入=system', 'kb=off（system 模式）')
  }
  if (arg === 'user' || arg === '用户') {
    runtime.personaStyle = 'user'
    persist(ctx)
    return receiptOk('人设注入=user', 'kb=off（user 模式）')
  }
  // 既有断言要求以「用法：/persona」开头；❌ 与当前值仍保留。
  return `${usage.split('；')[0]}。❌ 没改成：参数「${truncate(arg, 16)}」看不懂。当前：kb=${current.kbUsePersona ? 'on' : 'off'} · ${current.style} 模式`
}

// /kb：owner 开关，保持布尔存储；off 时由 bridge 在请求上带 x-kb-mode: off。
function cmdKbSwitch(ctx, parsed) {
  const runtime = ensureRuntime(ctx)
  const enabled = runtime.kb !== false
  const arg = String(parsed.args[0] ?? '').trim().toLowerCase()
  if (!arg) {
    return enabled
      ? 'kb=on（默认注入知识库；不发 x-kb-mode 头）'
      : 'kb=off（本请求跳过检索与注入；请求带 x-kb-mode: off）'
  }
  const value = parseOnOff(arg)
  if (value === null) return receiptFail('用法：/kb on|off', `kb=${enabled ? 'on' : 'off'}`)
  runtime.kb = value
  persist(ctx)
  return value
    ? receiptOk('知识库已开', 'kb=on（不发 x-kb-mode 头，默认注入）')
    : receiptOk('知识库已关', 'kb=off（请求带 x-kb-mode: off，旧软开关已由服务端头取代）')
}

// /web：三态联网模式（public）。存储继续兼容旧布尔值：true=on / false=off / 'auto'=auto；
// bridge 读取时用 normalizeWebMode 归一后转成请求头（on→force / off→off / auto→不发头）。
function cmdWebSwitch(ctx, parsed) {
  const runtime = ensureRuntime(ctx)
  const mode = normalizeWebMode(runtime.web)
  const arg = String(parsed.args[0] ?? '').trim().toLowerCase()
  if (!arg) {
    const detail = mode === 'on'
      ? '强制联网，请求头 x-kb-web: force'
      : (mode === 'off' ? '禁止联网，请求头 x-kb-web: off' : '服务端启发式，不发 x-kb-web 头')
    return `web=${mode}（联网模式：${detail}）`
  }
  const allowed = ['on', 'auto', 'off', 'force', 'true', 'false', '1', '0', '开', '关', '启用', '关闭', '自动']
  if (!allowed.includes(arg)) return receiptFail('用法：/web on|auto|off', `web=${mode}`)
  const next = normalizeWebMode(arg)
  if (next === 'auto') runtime.web = 'auto'
  else runtime.web = next === 'on' // 旧值兼容：on 存 true、off 存 false；读取时统一归一
  persist(ctx)
  if (next === 'on') return receiptOk('联网已开', 'web=on（请求带 x-kb-web: force）')
  if (next === 'off') return receiptOk('联网已关', 'web=off（请求带 x-kb-web: off）')
  return receiptOk('联网已设', 'web=auto（服务端启发式，不发头）')
}

// /infinity：infinity 模式开关（v1.9.0 群内群管理级；私聊仍仅 owner）。
//   on   = 上下文不限轮数（仍受 contextTokenBudget 约束）+ 群记忆 + 非 @ 自由发言/向量触发
//   off  = 恢复原轮数上限、停止群记忆与自由发言
//   status（默认）= 当前状态（含平台是否下发全量群消息的如实说明）；群内所有人只读
// v1.12.0 新增前端调参（均仅 bot owner，群内同样只有 owner；群管理也不可改）：
//   cooldown <每群每分钟 0-20> <同成员秒 0-3600>｜threshold <0.3-0.9>｜mode vector|keyword|hybrid
//   anchors list | add <文本> | del <序号>
// 真正的判定/持久化在 bridge 的 deps.infinityStatus / infinitySetEnabled / infinitySetCooldown /
// infinitySetThreshold / infinitySetMode / infinityAnchors*：
//   - 仅联网 API（route=cloud）生效，local/kb/raw 下 on 会被拒；
//   - on/off 私聊仅 owner；群内为群主/群管理员/Bot 管理员（allowedOpenIds 也算）。
const INFINITY_TUNING_WORDS = Object.freeze([
  'cooldown', '冷却', 'threshold', '阈值', 'mode', '模式', 'anchors', '锚点',
  // v1.13.0：活跃态（active state）。
  'active', '活跃',
])

function cmdInfinityTuning(ctx, args) {
  const deps = ctx.deps || {}
  const auth = ctx.auth || {}
  const isGroup = ctx.channel === 'group'
  // v1.12.0：调参只给 bot owner（私聊/群内一致）；群管理只能 on/off，不能改机器人的触发线。
  if (auth.isOwner !== true) return isGroup ? GROUP_DENY_REPLY : DENY_REPLY
  const sub = String(args[0] ?? '').trim().toLowerCase()
  const rest = args.slice(1)

  if (sub === 'cooldown' || sub === '冷却') {
    const current = infinityCurrentText(ctx, 'cooldown')
    const checked = validateInfinityCooldown(rest[0], rest[1])
    if (!checked.ok) return receiptKeepFail('冷却未改', checked.error, current)
    if (typeof deps.infinitySetCooldown !== 'function') {
      return receiptFail('冷却调参未接入（deps.infinitySetCooldown 缺失）', current)
    }
    const result = deps.infinitySetCooldown(checked.perGroupPerMinute, checked.memberCooldownSec) || {}
    if (result.ok !== true) return receiptKeepFail('冷却未改', result.reason || '未知原因', current)
    const where = result.saved === false ? '；dry-run 未写盘' : '；已写 runtime.json'
    return receiptOk(
      '冷却已改',
      `cooldown=${formatInfinityCooldown({ perGroupPerMinute: result.perGroupPerMinute, memberCooldownMs: (result.memberCooldownSec ?? checked.memberCooldownSec) * 1000 })}（下一条消息生效${where}）`,
    )
  }

  if (sub === 'threshold' || sub === '阈值') {
    const current = infinityCurrentText(ctx, 'threshold')
    const checked = validateInfinityThreshold(rest[0])
    if (!checked.ok) return receiptKeepFail('阈值未改', checked.error, current)
    if (typeof deps.infinitySetThreshold !== 'function') {
      return receiptFail('阈值调参未接入（deps.infinitySetThreshold 缺失）', current)
    }
    const result = deps.infinitySetThreshold(checked.threshold) || {}
    if (result.ok !== true) return receiptKeepFail('阈值未改', result.reason || '未知原因', current)
    const where = result.saved === false ? '；dry-run 未写盘' : '；已写 runtime.json'
    return receiptOk(
      '阈值已改',
      `threshold=${result.threshold ?? checked.threshold}（范围 0.3~0.9；下一条消息生效${where}）`,
    )
  }

  if (sub === 'mode' || sub === '模式') {
    const current = infinityCurrentText(ctx, 'mode')
    const checked = validateInfinityMode(rest[0])
    if (!checked.ok) return receiptKeepFail('模式未改', checked.error, current)
    if (typeof deps.infinitySetMode !== 'function') {
      return receiptFail('模式调参未接入（deps.infinitySetMode 缺失）', current)
    }
    const result = deps.infinitySetMode(checked.mode) || {}
    if (result.ok !== true) return receiptKeepFail('模式未改', result.reason || '未知原因', current)
    const mode = result.mode ?? checked.mode
    const hint = mode === 'keyword'
      ? '关键词优先'
      : mode === 'vector'
        ? '只看向量相似度'
        : '关键词优先，未命中再向量'
    const where = result.saved === false ? '；dry-run 未写盘' : '；已写 runtime.json'
    return receiptOk(
      '模式已改',
      `mode=${mode}（${hint}；下一条消息生效${where}）`,
    )
  }

  // v1.13.0：活跃态（active state）——窗口秒 + 活跃阈值，或 off。
  if (sub === 'active' || sub === '活跃') {
    const action = String(rest[0] ?? '').trim().toLowerCase()
    const offWords = ['off', '关', '关闭', '停用', 'false', '0']
    const activeCurrent = infinityCurrentText(ctx, '活跃态')
    if (!action) {
      return receiptBadArg(
        '用法：/infinity active <窗口秒 10-3600> <活跃阈值 0.2-0.9，且 < 基础阈值>｜off',
        activeCurrent,
      )
    }
    const baseThreshold = typeof deps.infinityBaseThreshold === 'function' ? deps.infinityBaseThreshold() : 0.55
    if (offWords.includes(action)) {
      if (typeof deps.infinitySetActiveOff !== 'function') {
        return receiptFail('活跃态未接入（deps.infinitySetActiveOff 缺失）', activeCurrent)
      }
      const result = deps.infinitySetActiveOff() || {}
      if (result.ok !== true) return receiptKeepFail('活跃态未改', result.reason || '未知原因', activeCurrent)
      const where = result.saved === false ? '；dry-run 未写盘' : ''
      return receiptOk(
        '活跃态已关',
        `活跃态=off（基础阈值 ${result.baseThreshold ?? baseThreshold} 照旧；下一条消息生效${where}）`,
      )
    }
    const checkedWindow = validateInfinityActiveWindow(action)
    if (!checkedWindow.ok) {
      return receiptKeepFail('活跃态未改', checkedWindow.error, `基础阈值 ${baseThreshold}`)
    }
    const checkedThreshold = validateInfinityActiveThreshold(rest[1], baseThreshold)
    if (!checkedThreshold.ok) {
      return receiptKeepFail('活跃态未改', checkedThreshold.error, `基础阈值 ${baseThreshold}`)
    }
    if (typeof deps.infinitySetActive !== 'function') {
      return receiptFail('活跃态未接入（deps.infinitySetActive 缺失）', `基础阈值 ${baseThreshold}`)
    }
    const result = deps.infinitySetActive(checkedWindow.windowSec, checkedThreshold.threshold) || {}
    if (result.ok !== true) return receiptKeepFail('活跃态未改', result.reason || '未知原因', activeCurrent)
    const windowSec = result.windowSec ?? checkedWindow.windowSec
    const threshold = result.threshold ?? checkedThreshold.threshold
    return receiptOk(
      '活跃态已开',
      `活跃态=on｜窗口=${windowSec}s｜活跃阈值=${threshold}（基础阈值 ${result.baseThreshold ?? baseThreshold}；下一条消息生效）`,
    )
  }

  // anchors list|add|del
  const action = String(rest[0] ?? 'list').trim().toLowerCase()
  if (!action || action === 'list' || action === '列表' || action === '状态') {
    if (typeof deps.infinityAnchorsList !== 'function') {
      return receiptFail('锚点列表未接入（deps.infinityAnchorsList 缺失）', '锚点未改动')
    }
    return deps.infinityAnchorsList()
  }
  if (action === 'add' || action === '加' || action === '添加') {
    const text = rest.slice(1).join(' ').trim()
    if (!text) return receiptBadArg('用法：/infinity anchors add <文本>', '锚点未添加')
    const checked = addInfinityAnchor([], text)
    if (!checked.ok) return receiptKeepFail('锚点未添加', checked.reason, '见 /infinity anchors list')
    if (typeof deps.infinityAnchorsAdd !== 'function') {
      return receiptFail('锚点添加未接入（deps.infinityAnchorsAdd 缺失）', '见 /infinity anchors list')
    }
    const result = deps.infinityAnchorsAdd(text) || {}
    if (result.ok !== true) {
      return receiptKeepFail('锚点未添加', result.reason || '未知原因', '见 /infinity anchors list')
    }
    return receiptOk(
      `已添加锚点 #${result.index ?? '?'}`,
      `${checked.text}（共 ${result.count ?? '?'} 个；下一条消息生效）`,
    )
  }
  if (action === 'del' || action === '删除' || action === '删') {
    const index = String(rest[1] ?? '').trim()
    if (!index) return receiptBadArg('用法：/infinity anchors del <序号>', '锚点未删除')
    if (typeof deps.infinityAnchorsDel !== 'function') {
      return receiptFail('锚点删除未接入（deps.infinityAnchorsDel 缺失）', '见 /infinity anchors list')
    }
    const result = deps.infinityAnchorsDel(index) || {}
    if (result.ok !== true) {
      return receiptKeepFail('锚点未删除', result.reason || '未知原因', '见 /infinity anchors list')
    }
    return receiptOk(
      `已删除锚点 #${result.index ?? index}`,
      `${result.removed ?? ''}（剩 ${result.count ?? '?'} 个；下一条消息生效）`,
    )
  }
  return receiptBadArg('用法：/infinity anchors list|add <文本>|del <序号>', '锚点未改动')
}

function cmdInfinity(ctx, parsed) {
  const deps = ctx.deps || {}
  const auth = ctx.auth || {}
  const status = typeof deps.infinityStatus === 'function' ? deps.infinityStatus : null
  if (!status) return receiptFail('infinity 未接入（deps.infinityStatus 缺失）', '见 /status')
  const isGroup = ctx.channel === 'group'
  const args = (parsed.args || []).map((item) => String(item ?? '').trim()).filter(Boolean)
  const arg = String(args[0] ?? '').toLowerCase()
  // status 只读：群内所有人可用（不判权限、不改状态）。
  if (!arg || arg === 'status' || arg === '状态' || arg === 'show') return status(ctx)
  // v1.12.0：前端调参（owner）先分流，避免落到 on/off 的用法分支。
  if (INFINITY_TUNING_WORDS.includes(arg)) return cmdInfinityTuning(ctx, args)
  // on/off 改全局运行模式：私聊仍仅 bot owner；群内放宽到群主/群管理员/Bot 管理员。
  const canToggle = auth.isOwner === true
    || (isGroup && canChangeGroupSettings({
      isOwner: auth.isOwner,
      isAllowed: auth.isAllowed,
      isGroupAdmin: auth.isGroupAdmin,
    }))
  if (!canToggle) return isGroup ? GROUP_DENY_REPLY : DENY_REPLY
  const onWords = ['on', '开', '开启', '启用', 'true', '1']
  const offWords = ['off', '关', '关闭', '停用', 'false', '0']
  if (!onWords.includes(arg) && !offWords.includes(arg)) {
    return receiptFail('参数看不懂。用法：/infinity on|off|status', infinityCurrentText(ctx))
  }
  const enabled = onWords.includes(arg)
  if (typeof deps.infinitySetEnabled !== 'function') {
    return receiptFail('infinity 开关未接入（deps.infinitySetEnabled 缺失）', infinityCurrentText(ctx))
  }
  const result = deps.infinitySetEnabled(enabled) || {}
  if (result.ok !== true) {
    return receiptFail(`infinity 未切换：${result.reason || '未知原因'}`, infinityCurrentText(ctx))
  }
  const head = enabled
    ? receiptOk('infinity 已开', 'infinity=on（不限轮数；群记忆开启）')
    : receiptOk('infinity 已关', 'infinity=off（恢复轮数上限）')
  return `${head}\n${status(ctx)}`
}

// /voice：人声合成开关（public，v1.5.0）。
// 指令层只做参数解析与回复文案；真正的合成/配额/音色表由 bridge 的 deps 注入：
//   deps.ttsStatusText()  -> 当前状态（含今日语音条数）
//   deps.ttsVoiceListText() -> 内置音色清单
//   deps.ttsSetEnabled(bool) -> 持久化本人开关，返回 true 成功
// 设计意图：不占用 token 配额、不影响文字回复；失败只记 warn（在 bridge 侧）。
function cmdVoice(ctx, parsed) {
  const deps = ctx.deps || {}
  const status = typeof deps.ttsStatusText === 'function' ? deps.ttsStatusText : null
  if (!status) return receiptFail('人声合成未接入（deps.ttsStatusText 缺失）', '见 /status')
  const isGroup = ctx.channel === 'group'
  const arg = String(parsed.args[0] ?? '').trim().toLowerCase()
  if (!arg) return status()
  if (arg === 'status' || arg === '状态') return status()
  if (arg === 'list' || arg === 'voices' || arg === '音色') {
    return typeof deps.ttsVoiceListText === 'function'
      ? deps.ttsVoiceListText()
      : receiptFail('音色表未接入（deps.ttsVoiceListText 缺失）', voiceCurrentText(ctx))
  }
  const onWords = ['on', '开', '开启', '启用', 'true', '1']
  const offWords = ['off', '关', '关闭', '停用', 'false', '0']
  // v1.15：/voice text on|off —— 语音模式下是否也发文字（默认 off=只发语音）。
  if (arg === 'text' || arg === '文字') {
    if (isGroup && !canChangeGroupSettings({
      isOwner: ctx.auth?.isOwner,
      isAllowed: ctx.auth?.isAllowed,
      isGroupAdmin: ctx.auth?.isGroupAdmin,
    })) return GROUP_DENY_REPLY
    const sub = String(parsed.args[1] ?? '').trim().toLowerCase()
    if (!onWords.includes(sub) && !offWords.includes(sub)) {
      return receiptFail('用法：/voice text on|off', voiceCurrentText(ctx))
    }
    if (typeof deps.ttsSetText !== 'function') {
      return receiptFail('语音文字开关未接入（deps.ttsSetText 缺失）', voiceCurrentText(ctx))
    }
    const sendText = onWords.includes(sub)
    let saved = false
    try {
      saved = deps.ttsSetText(sendText) !== false
    } catch {
      saved = false
    }
    if (!saved) return receiptFail('语音模式保存失败（详见日志）', voiceCurrentText(ctx))
    return receiptOk('语音模式已更新', `text=${sendText ? 'on' : 'off'}（语音模式下${sendText ? '同时发文字' : '只发语音，TTS 全失败才回文字'}）`)
  }
  if (onWords.includes(arg) || offWords.includes(arg)) {
    // on/off 会改设置：私聊仍 public（本人设置）；群内需群主/群管理员/Bot 管理员。
    if (isGroup && !canChangeGroupSettings({
      isOwner: ctx.auth?.isOwner,
      isAllowed: ctx.auth?.isAllowed,
      isGroupAdmin: ctx.auth?.isGroupAdmin,
    })) return GROUP_DENY_REPLY
    if (typeof deps.ttsSetEnabled !== 'function') {
      return receiptFail('语音开关未接入（deps.ttsSetEnabled 缺失）', voiceCurrentText(ctx))
    }
    const enabled = onWords.includes(arg)
    let saved = false
    try {
      saved = deps.ttsSetEnabled(enabled) !== false
    } catch {
      saved = false
    }
    if (!saved) return receiptFail('语音开关保存失败（详见日志）', voiceCurrentText(ctx))
    const where = isGroup ? '群里' : '私聊'
    return enabled
      ? receiptOk('语音已开', `语音=on（之后${where}进入语音模式：默认只发语音，TTS 全失败才回文字；/voice text on 可改回文字+语音）`)
      : receiptOk('语音已关', `语音=off（之后${where}只发文字）`)
  }
  return receiptFail('用法：/voice on|off|list；/voice text on|off', voiceCurrentText(ctx))
}

// /forget（v1.11.0）：分层清理记忆，只动记忆不动账本。
//   /forget           清自己（public；群内清的是自己在当前群的会话历史）
//   /forget group     清当前群群记忆（群内群主/群管理员/Bot 管理员；私聊无群上下文）
//   /forget all --yes 清全部（仅 bot owner；不带 --yes 只提示，不执行）
// 真正的删除由 bridge 的 deps.forgetSelf / deps.forgetGroup / deps.forgetAll 完成：
//   - forgetSelf  → { messages, fileRemoved }
//   - forgetGroup → { ok, cleared, fileRemoved }
//   - forgetAll   → { contexts, historyFiles, groupFiles, groups }
function cmdForget(ctx, parsed) {
  const deps = ctx.deps || {}
  const auth = ctx.auth || {}
  const isGroup = ctx.channel === 'group'
  const args = (parsed.args || []).map((item) => String(item ?? '').trim()).filter(Boolean)
  const first = String(args[0] || '').toLowerCase()
  const confirmed = args.some((item) => {
    const text = item.toLowerCase()
    return text === '--yes' || text === 'yes' || text === '-y' || item === '确认'
  })
  const usage = '用法：/forget（清自己）｜/forget group（清本群群记忆）｜/forget all --yes（清全部，仅 owner）'

  const dryNote = (result) => (result && result.dryRun === true ? '；dry-run 未删' : '')

  if (!first) {
    if (typeof deps.forgetSelf !== 'function') {
      return receiptFail('记忆清理未接入（deps.forgetSelf 缺失）', '见 /status')
    }
    const result = deps.forgetSelf() || {}
    const messages = Math.max(0, Number(result.messages) || 0)
    const fileText = result.fileRemoved ? '持久化文件已删' : '无持久化文件'
    return receiptOk(
      '已清空你自己的对话记忆',
      `${messages} 条消息（${fileText}；配额/TTS 不受影响${dryNote(result)}）`,
    )
  }

  if (first === 'group' || first === '群' || first === '本群') {
    if (!isGroup) return receiptFail('/forget group 只能在群里用（清当前群的群记忆）', '未清理')
    if (!(auth.isOwner === true || auth.isAllowed === true || auth.isGroupAdmin === true)) {
      return GROUP_DENY_REPLY
    }
    if (typeof deps.forgetGroup !== 'function') {
      return receiptFail('群记忆清理未接入（deps.forgetGroup 缺失）', '未清理')
    }
    const result = deps.forgetGroup() || {}
    if (result.ok !== true) return receiptFail(`群记忆未清除：${result.reason || '未知原因'}`, '未清空')
    const cleared = Math.max(0, Number(result.cleared) || 0)
    const fileText = result.fileRemoved ? '持久化文件已删' : '无持久化文件'
    return receiptOk('已清空本群群记忆', `${cleared} 条（${fileText}${dryNote(result)}）`)
  }

  if (first === 'all' || first === '全部') {
    if (auth.isOwner !== true) return DENY_REPLY
    if (!confirmed) {
      return receiptFail('清全部记忆需要二次确认（/forget all --yes）', '未删除任何记忆')
    }
    if (typeof deps.forgetAll !== 'function') {
      return receiptFail('全部记忆清理未接入（deps.forgetAll 缺失）', '未清理')
    }
    const result = deps.forgetAll() || {}
    const contexts = Math.max(0, Number(result.contexts) || 0)
    const historyFiles = Math.max(0, Number(result.historyFiles) || 0)
    const groupFiles = Math.max(0, Number(result.groupFiles) || 0)
    return receiptOk(
      '已清空全部记忆',
      `对话 ${contexts} 条 / 历史文件 ${historyFiles} 个 / 群记忆文件 ${groupFiles} 个（配额未动${dryNote(result)}）`,
    )
  }

  return receiptFail(usage, '未清理')
}

const HANDLERS = {
  forget: (ctx, parsed) => cmdForget(ctx, parsed),
  voice: (ctx, parsed) => cmdVoice(ctx, parsed),
  infinity: (ctx, parsed) => cmdInfinity(ctx, parsed),
  help: (ctx) => {
    const auth = ctx.auth || {}
    const audience = (auth.isOwner || auth.isAllowed) ? 'owner' : 'public'
    return formatHelp({
      audience,
      channel: ctx.channel === 'group' ? 'group' : 'c2c',
      groupAdmin: auth.isGroupAdmin === true,
    })
  },

  // /quota：public 指令，但“查他人 / 清零 / 群维度”在 handler 内再判 owner。
  // 返回的展示串由 bridge 的 deps.quotaInfo() 算好（本模块不 import quota.mjs）。
  quota: (ctx, parsed) => {
    const deps = ctx.deps || {}
    const auth = ctx.auth || {}
    const isOwner = auth.isOwner === true
    const info = typeof deps.quotaInfo === 'function' ? deps.quotaInfo : null
    const reset = typeof deps.quotaReset === 'function' ? deps.quotaReset : null
    const config = typeof deps.quotaConfig === 'function' ? deps.quotaConfig() : null
    if (!info) return '配额模块未接入（deps.quotaInfo 缺失）'

    const args = (parsed.args || [])
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
    const first = String(args[0] || '').toLowerCase()

    // /quota reset <openid> | /quota reset group <group_openid> —— 仅 owner
    if (first === 'reset') {
      if (!isOwner) return DENY_REPLY
      if (!reset) return '配额清零未接入（deps.quotaReset 缺失）'
      const isGroup = String(args[1] || '').toLowerCase() === 'group'
      const scope = isGroup ? 'group' : 'user'
      const key = String(args[isGroup ? 2 : 1] || '').trim()
      if (!key) return '用法：/quota reset <openid> 或 /quota reset group <group_openid>（仅 owner）'
      const result = reset({ scope, key }) || {}
      if (result.ok !== true) return receiptFail(`清零失败：${result.reason || '未知原因'}`, `${scope}=${key} 未清零`)
      return `${RECEIPT_OK} 已清零 ${scope}=${key} 的今日用量：${result.beforeText || '0'} → 0（文件 ${fileNameOf(result.file)}）`
    }

    let scope = 'user'
    let key = ctx.openid
    if (first === 'group') {
      if (!isOwner) return DENY_REPLY
      scope = 'group'
      key = String(args[1] || '').trim()
      if (!key) return '用法：/quota group <group_openid>（仅 owner；群聊 @ 已支持，群维度按 group_openid 计数）'
    } else if (args[0]) {
      // 查他人：仅 owner（白名单用户也只能看自己）
      if (!isOwner) return DENY_REPLY
      key = args[0]
    }

    const result = info({ scope, key }) || {}
    const self = result.scope !== 'group' && String(result.key) === String(ctx.openid)
    const resetLine = `明天 00:00 重置（${result.resetAt || '-'}）`
    // v0.3.9：prompt 缓存命中行（当日累计）。口径 hit/(hit+miss)，只有 hit 时退化为 hit/prompt；
    // 上游压根没回缓存字段时不编数，直接说暂无数据。
    const cacheLine = (() => {
      const hit = Number(result.cacheHitTokens)
      const requests = Number(result.cacheRequests ?? result.requests)
      const hasData = Number.isFinite(hit) && hit >= 0 && Number(requests) > 0
        && (result.cacheSource || Number.isFinite(Number(result.cacheHitRate)))
      if (!hasData) return '缓存命中：暂无数据（上游未返回缓存字段）'
      const rate = Number(result.cacheHitRate)
      const rateText = Number.isFinite(rate) ? `${(rate * 100).toFixed(1)}%` : '—'
      return `缓存命中：${hit} tokens（命中率 ${rateText}）`
    })()

    if (!isOwner) {
      if (!self) return DENY_REPLY
      if (result.enabled === false) {
        return `每日配额未启用；今日用量 ${result.pairText || '0 / 0'}，明天 00:00 清零（${result.resetAt || '-'}）；${cacheLine}`
      }
      return `今日 token 用量：${result.pairText || '0 / 0'}（剩余 ${result.remainingText || '0'}，请求 ${result.requests || 0} 次），${resetLine}；${cacheLine}`
    }

    const lines = [
      `配额（${result.scope === 'group' ? '群' : '用户'} · 今日 ${result.date || '-'}${result.enabled === false ? ' · 未启用' : ''}）`,
      `${result.scope === 'group' ? 'group_openid' : 'openid'}=${result.key}`,
      `用量 ${result.pairText || '0 / 0'}（剩余 ${result.remainingText || '0'}；请求 ${result.requests || 0} 次；最后 ${result.lastAt || '-'}）`,
      cacheLine,
      `重置 ${result.resetAt || '-'}（明天 00:00）`,
      `豁免 ${result.exempt ? '是' : '否'}（owner 豁免=${config?.ownerExempt ? 'on' : 'off'}；额外名单 ${config?.exemptOpenIds ? config.exemptOpenIds.length : 0} 个）`,
      `提示阈值 ${Math.round((Number(result.warnAtRatio) || 0) * 100)}%（${result.warned ? '今日已提示过' : '今日未提示'}）`,
      `限额 每用户 ${result.perUserDailyText || '-'}/日 | 每群 ${result.perGroupDailyText || '-'}/日`,
      `文件 ${fileNameOf(result.file)}`,
    ]
    if (result.scope === 'group') {
      lines.push('说明：群聊 @ 事件已支持（config.allowGroups=true）；群维度与用户维度对同一条请求同时计数。')
    }
    return lines.join('\n')
  },

  status: (ctx) => {
    const status = { ...ctx.deps.status() }
    const availability = availabilityOf(ctx)
    if (availability) status.channel = availability.state
    return statusLine(status)
  },

  whoami: (ctx) => {
    const auth = ctx.auth || {}
    const permission = auth.isOwner ? 'owner' : (auth.isAllowed ? '白名单' : '未授权')
    return `openid=${ctx.openid}\n权限=${permission}${auth.claimEnabled ? '；/claim 可用' : ''}`
  },

  version: (ctx) => {
    const info = ctx.deps.info || {}
    return `bridge=${info.version || '?'} commands=${COMMANDS_VERSION} node=${info.nodeVersion || process.version} pid=${info.pid ?? '?'} 启动=${info.startedAt || '?'} uptime=${formatDuration(ctx.deps.uptimeSec())}`
  },

  time: (ctx) => {
    const info = ctx.deps.timeInfo() || {}
    const availability = availabilityOf(ctx)
    const channel = availability
      ? ` | 通道=${availability.state}${availability.state === 'maintenance' ? '（维护中）' : ''}`
      : ''
    return `${info.active ? '窗口内' : '窗口外'} ${info.window} | 现在=${info.now} | 下次=${info.nextLabel} ${info.nextAt}（${info.remaining} 后） | 来源=${info.source}${channel}`
  },

  model: cmdModel,
  persona: (ctx, parsed) => cmdPersona(ctx, parsed),
  think: cmdThink,

  bench: async (ctx) => {
    const result = await ctx.deps.bench()
    if (!result || !result.ok) {
      return `${RECEIPT_FAIL} bench 失败：${truncate(result?.error || '未知错误', 240)}`
    }
    const tokenText = (value) => (value === null || value === undefined ? '上游未提供' : value)
    return `bench route=${result.route} endpoint=${result.endpoint} model=${result.model} 耗时=${result.durationMs}ms prompt=${tokenText(result.promptTokens)} completion=${tokenText(result.completionTokens)} tok/s=${tokenText(result.tps)} finish=${result.finishReason || '上游未提供'}`
  },

  kb: (ctx, parsed) => cmdKbSwitch(ctx, parsed),
  web: (ctx, parsed) => cmdWebSwitch(ctx, parsed),

  ctx: (ctx, parsed) => {
    const runtime = ensureRuntime(ctx)
    const status = (typeof ctx.deps?.status === 'function' ? ctx.deps.status() : {}) || {}
    const current = Number(status.ctxTurns) || DEFAULT_CONTEXT_TURNS
    const budget = Number(status.ctxBudget) > 0
      ? Math.floor(Number(status.ctxBudget))
      : DEFAULT_CONTEXT_TOKEN_BUDGET
    const storedTurns = Math.max(0, Math.floor(Number(status.ctxTurnsStored) || 0))
    const storedTokens = Math.max(0, Math.floor(Number(status.ctxTokensEstimated) || 0))
    // 实际保留轮数 = 存储轮数与当前设置取小（getHistory 会按当前轮数再切一次）。
    const retainedTurns = Math.min(storedTurns, current)
    const snapshot = `当前 ${current} 轮 / 上限 ${MAX_CONTEXT_TURNS} / 实际保留 ${retainedTurns} 轮 / 估算 ${storedTokens} token / 预算 ${budget}`
    const arg = String(parsed.args[0] ?? '').trim()
    if (!arg) {
      return `ctx=${current}（${snapshot}；历史最多 ${current * 2} 条消息；/new 清空历史）`
    }
    const next = Number(arg)
    if (!Number.isInteger(next) || next < 1 || next > MAX_CONTEXT_TURNS) {
      return receiptFail(`用法：/ctx [1~${MAX_CONTEXT_TURNS}]`, `ctx=${current}`)
    }
    runtime.ctx = next
    persist(ctx)
    const nextRetained = Math.min(storedTurns, next)
    return receiptOk(
      '上下文已改',
      `ctx=${next}（上限 ${MAX_CONTEXT_TURNS}；实际保留 ${nextRetained} 轮；历史最多 ${next * 2} 条消息）`,
    )
  },

  reset: (ctx) => {
    const cleared = Number(ctx.deps.resetContext(ctx.contextKey || ctx.openid)) || 0
    return receiptOk('已重置对话', `清空 ${cleared} 条消息`)
  },

  new: (ctx) => {
    const cleared = Number(ctx.deps.resetContext(ctx.contextKey || ctx.openid)) || 0
    return receiptOk('已新建对话', `清空本人上下文 ${cleared} 条消息`)
  },

  debug: (ctx, parsed) => {
    const runtime = ensureRuntime(ctx)
    const arg = String(parsed.args[0] ?? '').trim().toLowerCase()
    if (!arg) return `debug=${runtime.debug ? 'on' : 'off'}`
    const value = parseOnOff(arg)
    if (value === null) return receiptFail('用法：/debug on|off', `debug=${runtime.debug ? 'on' : 'off'}`)
    runtime.debug = value
    persist(ctx)
    return value
      ? receiptOk('调试已开', 'debug=on（后续回复末尾附诊断块）')
      : receiptOk('调试已关', 'debug=off')
  },

  log: (ctx, parsed) => {
    const arg = String(parsed.args[0] ?? '').trim()
    let count = 10
    if (arg) {
      const parsedCount = Number(arg)
      if (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 50) {
        return receiptBadArg('用法：/log [1~50]', '默认 10 条')
      }
      count = parsedCount
    }
    const recent = ctx.deps.recentLogs(count)
    const records = Array.isArray(recent) ? recent : []
    if (records.length === 0) return `暂无事件日志（最近 ${count} 条）`
    const lines = [`最近 ${records.length} 条事件（已脱敏）`]
    for (const record of records) lines.push(logRecordLine(record))
    return fitText(lines.join('\n'), 1100)
  },

  reload: async (ctx) => {
    const result = await ctx.deps.reload()
    if (!result || !result.ok) {
      return receiptFail(
        `reload 失败：${result?.reason || '未知错误'}（已保留旧配置）`,
        routeCurrentText(ctx),
      )
    }
    // v1.14.0：首行回 route（旧文案的 reload ok 保留，既有断言依赖）；persona 文件名/字数放第二行。
    const route = shortRoute(safeStatusOf(ctx).route || 'config')
    const head = receiptOk('配置已重载', `reload ok · route=${route}`)
    const suffix = result.dryRun
      ? '（dry-run 只读校验，未改写）'
      : '（配置/人设已生效；QQ 凭据变更仍需重启）'
    return `${head}\npersona=${result.persona || '(未命名)'}(${result.personaChars}字)${suffix}`
  },
}

// ---------------------------------------------------------------------------
// 权限 + 分发
// ---------------------------------------------------------------------------

function finish(ctx, text, extra = {}) {
  let reply = String(text ?? '').trim()
  // v1.14.0：空/纯空白回执兜底，绝不静默。
  if (!reply) reply = `${RECEIPT_OK} ${extra.command || '指令'} 已执行`
  if (ctx.deps && typeof ctx.deps.redact === 'function') {
    try {
      reply = ctx.deps.redact(reply)
    } catch {
      // 脱敏失败时退回模块内兜底
      reply = redactText(reply)
    }
  }
  return { handled: true, ...extra, reply }
}

async function handleClaim(ctx, parsed) {
  const deps = ctx.deps || {}
  const token = parsed.args.join(' ').trim()
  if (!deps.claimEnabled) {
    return finish(ctx, receiptFail('claim 未启用（未配置 QQBOT_CLAIM_TOKEN 或 config.claimToken）', ownerCurrentText(ctx)), {
      command: 'claim',
      executed: false,
    })
  }
  if (!token) {
    return finish(ctx, receiptFail('用法：/claim <口令>（口令不会回显）', ownerCurrentText(ctx)), {
      command: 'claim',
      executed: false,
    })
  }
  let verified = false
  try {
    verified = typeof deps.verifyClaim === 'function' && deps.verifyClaim(token) === true
  } catch {
    verified = false
  }
  if (!verified) {
    return finish(ctx, receiptFail('口令不对', ownerCurrentText(ctx)), { command: 'claim', executed: false })
  }
  let claimed = false
  try {
    claimed = typeof deps.claimOwner === 'function'
      && deps.claimOwner(ctx.openid, 'claim') !== false
  } catch (error) {
    if (typeof deps.logEvent === 'function') {
      deps.logEvent('owner_claim_failed', { error: truncate(error?.message || error, 160) })
    }
    claimed = false
  }
  if (!claimed) {
    return finish(ctx, receiptFail('写入 owner.json 失败（详见日志）', ownerCurrentText(ctx)), {
      command: 'claim',
      executed: false,
    })
  }
  return finish(ctx, receiptOk('认领成功', `claim 成功：owner=${ctx.openid}`), {
    command: 'claim',
    executed: true,
    ownerChanged: true,
  })
}

export async function handleCommand(ctx) {
  if (!ctx || typeof ctx !== 'object') return { handled: false, reply: '', command: '' }
  const parsed = ctx.parsed || parseCommand(ctx.text)
  if (!parsed || !parsed.isCommand) return { handled: false, reply: '', command: '' }

  const command = resolveCommand(parsed.name)
  if (!command) {
    const shown = parsed.name ? `/${parsed.name}` : '（空指令）'
    return finish(ctx, `未知指令 ${shown}。发 /help 查看可用指令。`, {
      command: parsed.name || '',
      executed: false,
      unknown: true,
    })
  }

  const auth = ctx.auth || {}
  const isGroup = ctx.channel === 'group'

  // /claim：群内仅 owner（不做首个调用者自动认领）；私聊保持原行为。
  if (command.name === 'claim') {
    if (isGroup && auth.isOwner !== true) {
      return finish(ctx, DENY_REPLY, {
        command: 'claim',
        executed: false,
        denied: true,
        permission: 'token',
        channel: 'group',
      })
    }
    return handleClaim(ctx, parsed)
  }

  // /forget：分层权限在 handler 内部判定（自己=public；本群=群管理级；全部=仅 bot owner）。
  // 与 /claim 一样绕开外层“owner 默认拒绝”，否则普通群成员连清自己的记忆都做不到。
  if (command.name === 'forget') {
    const reply = await runHandler('forget', HANDLERS.forget, ctx, parsed)
    const forgetAlias = parsed.name !== command.name ? parsed.name : ''
    return finish(ctx, reply, {
      command: 'forget',
      executed: true,
      permission: 'public',
      ...(isGroup ? { channel: 'group' } : {}),
      ...(forgetAlias ? { alias: forgetAlias } : {}),
    })
  }

  const privileged = () => Boolean(auth.isOwner || auth.isAllowed)
  const alias = parsed.name !== command.name ? parsed.name : ''
  // v1.9.0：群内权限三档
  //   只读（所有人）：help/quota + voice|infinity 的只读子命令；
  //   改设置（群主/群管理员/Bot 管理员）：GROUP_ADMIN_COMMANDS；
  //   其余 owner 级：bot owner 或 allowedOpenIds（默认拒绝，防漏配）。
  const groupPublic = isGroup && GROUP_PUBLIC_COMMANDS.includes(command.name)
  const groupAdminCommand = isGroup && GROUP_ADMIN_COMMANDS.includes(command.name)
  const groupReadOnly = isGroup && isGroupReadOnlyInvocation(command.name, parsed)
  const groupAdmin = isGroup && auth.isGroupAdmin === true
  const canChange = canChangeGroupSettings({
    isOwner: auth.isOwner,
    isAllowed: auth.isAllowed,
    isGroupAdmin: groupAdmin,
  })
  const roleOk = !isGroup
    ? privileged()
    : (groupPublic || groupReadOnly || (groupAdminCommand ? canChange : privileged()))
  const needsRole = isGroup ? !roleOk : command.permission !== 'public'

  // 权限收敛：只有显式声明 permission:'public' 的指令才对普通用户开放；
  // 其余（owner / token / 将来新增但漏写 permission 的）一律按 owner 级处理 —— 默认拒绝，防漏配。
  // 群聊额外收紧：改设置需群管理级；群内绝不自动登记 owner。
  if (needsRole && !roleOk) {
    let bootstrapped = false
    if (!isGroup && auth.canBootstrapOwner && typeof ctx.deps.claimOwner === 'function') {
      try {
        bootstrapped = ctx.deps.claimOwner(ctx.openid, 'first-caller') !== false
      } catch {
        bootstrapped = false
      }
      if (bootstrapped) {
        auth.isOwner = true
        if (typeof ctx.deps.logEvent === 'function') {
          ctx.deps.logEvent('owner_bootstrap', { openid: ctx.openid, via: 'first-caller' })
        }
      }
    }
    if (isGroup || !privileged()) {
      // 拒绝语是唯一带人设的输出；不执行、不返回任何指令内容。
      // 群内改设置被拒用群专用文案；其它 owner 级调试指令沿用原拒绝语。
      return finish(ctx, isGroup && groupAdminCommand ? GROUP_DENY_REPLY : DENY_REPLY, {
        command: command.name,
        executed: false,
        denied: true,
        permission: command.permission,
        ...(isGroup ? { channel: 'group' } : {}),
        ...(alias ? { alias } : {}),
      })
    }
    if (bootstrapped) {
      const handler = HANDLERS[command.name]
      const reply = await runHandler(command.name, handler, ctx, parsed)
      return finish(ctx, `${reply}\n（首个调用者已登记为 owner）`, {
        command: command.name,
        executed: true,
        admin: true,
        permission: 'owner',
        bootstrap: true,
        ...(alias ? { alias } : {}),
      })
    }
  }

  const handler = HANDLERS[command.name]
  const reply = await runHandler(command.name, handler, ctx, parsed)
  return finish(ctx, reply, {
    command: command.name,
    executed: true,
    admin: command.permission === 'owner',
    permission: command.permission,
    ...(isGroup ? { channel: 'group' } : {}),
    ...(alias ? { alias } : {}),
  })
}

async function runHandler(name, handler, ctx, parsed) {
  if (typeof handler !== 'function') return `指令 ${name} 尚未实现`
  try {
    return await handler(ctx, parsed)
  } catch (error) {
    const reason = String(error?.message || error)
    if (ctx.deps && typeof ctx.deps.logEvent === 'function') {
      ctx.deps.logEvent('command_handler_error', { command: name, error: truncate(reason, 200) })
    }
    return `指令执行失败：${truncate(reason, 200)}`
  }
}
