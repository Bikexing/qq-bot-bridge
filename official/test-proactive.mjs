#!/usr/bin/env node
// test-proactive.mjs — t18 三项改造测试（离线：不联网、不发 QQ 消息、不启停进程、不写 state）。
// 运行：node official\test-proactive.mjs
// 退出码：0 = 全部通过；1 = 有失败。
//
// 覆盖：
//   ① 称谓：live persona/注入模板里「自称」只剩 咱/我/本鱼 三种形式（黑名单 grep，排除 *.bak*）；
//   ② 服务时段 08:00-01:00：07:59 不回 / 08:00 起回 / 00:59 回 / 01:00 后不回（本地时区构造时间）；
//   ③ NHPP：λ 随成员数/活跃度单调变大、rand 注入确定性、采样间隔随机非固定、窗口外零触发、越界顺延落窗内；
//   ④ 主动发言走正常生成链：源码顺序断言 proactive分支 < 限流 < 可用性门 < 配额 < reply-decision（isAt 排除 proactive）。
//   ⑤ 主动消息 body（40034024 修复）：buildGroupActiveMessageBody 只含 content+msg_type；
//      合成 PROACTIVE_ id 经 mock selftest 发出的群请求 body 不含 msg_id/msg_seq，真实 id 仍带 msg_id。

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_WINDOW,
  evaluateAvailability,
  shouldBlockChat,
  windowInstants,
  parseWindowSpec,
} from './availability.mjs'
import {
  PROACTIVE_DEFAULTS,
  groupActivityStats,
  proactiveIntensity,
  resolveProactiveConfig,
  sampleNextProactiveMs,
  shouldFireProactive,
} from './proactive.mjs'
import {
  buildGroupActiveMessageBody,
  buildGroupMessageBody,
  createGroupMemoryPersistence,
  createProactiveSuppressor,
  hydrateGroupMemoryFromDisk,
  isSyntheticProactiveMsgId,
  listPersistedGroupKeys,
  PROACTIVE_SUPPRESS_CODES,
  safeMemoryId,
} from './bridge.mjs'

const OFFICIAL = path.dirname(fileURLToPath(import.meta.url))
const PERSONA_DIR = path.resolve(OFFICIAL, '..', 'persona')

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}`)
    console.log(`  ${String(error?.stack || error).split('\n').slice(0, 4).join('\n  ')}`)
  }
}

const read = (file) => fs.readFileSync(file, 'utf8')
// 上海时间构造（availability 固定 +08:00，不依赖系统时区）：2026-11-05/06 本地钟点。
const shMs = (hour, minute, day = 5) => Date.UTC(2026, 10, day, hour, minute) - 8 * 3600 * 1000

// ---------------------------------------------------------------------------
// ① 称谓：自称只剩 咱 / 我 / 本鱼
// ---------------------------------------------------------------------------

const LIVE_PERSONA_FILES = [
  path.join(PERSONA_DIR, 'system-prompt-official.txt'),
  path.join(PERSONA_DIR, 'system-prompt.txt'),
  path.join(PERSONA_DIR, 'system-prompt-local.txt'),
  path.join(PERSONA_DIR, 'identity-guard.mjs'),
]
const LIVE_OFFICIAL_FILES = ['bridge.mjs', 'commands.mjs', 'emoji.mjs', 'video.mjs', 'reply-decision.mjs']
  .map((name) => path.join(OFFICIAL, name))
// 黑名单：其他自称代词/自称句式（live 文件零命中；*.bak* 与 logs/state 不在扫描面）。
const FORBIDDEN_CLAIMS = ['自称鲸鱼娘', '自称「大肥鱼」', '自称大肥鱼', '鄙人', '洒家', '本宫', '本座', '鱼爷', '本汪', '人家是']

await test('① 称谓黑名单：live persona + 注入模板零命中（咱/我/本鱼之外的自称）', () => {
  const files = [...LIVE_PERSONA_FILES, ...LIVE_OFFICIAL_FILES]
  const hits = []
  for (const file of files) {
    const text = read(file)
    for (const term of FORBIDDEN_CLAIMS) {
      if (text.includes(term)) hits.push(`${path.basename(file)}:${term}`)
    }
  }
  assert.deepEqual(hits, [], `禁止自称词命中：${hits.join('、')}`)
  console.log(`  扫描 ${files.length} 个 live 文件，黑名单 ${FORBIDDEN_CLAIMS.length} 词零命中`)
})

await test('①b 称谓白名单：persona 的「自称」只允许接 只用「咱/我/本鱼」或 AI（不自称 AI）', () => {
  for (const file of LIVE_PERSONA_FILES) {
    const text = read(file)
    for (const match of text.matchAll(/自称(?!词)(.{0,16})/gu)) {
      const tail = match[1].trim()
      const ok = tail.startsWith('只用「咱') || tail.startsWith('AI') || tail.startsWith('「咱')
      assert.ok(ok, `${path.basename(file)} 出现非允许自称：自称${tail}`)
    }
  }
  const official = read(path.join(PERSONA_DIR, 'system-prompt-official.txt'))
  assert.ok(official.includes('自称只用「咱 / 我 / 本鱼」'), '官方人设须写明三种自称形式')
  const local = read(path.join(PERSONA_DIR, 'system-prompt-local.txt'))
  assert.ok(local.includes('自称只用「咱 / 我 / 本鱼」'), 'local 人设须写明三种自称形式')
  console.log('  三种形式（咱/我/本鱼）已在 official+local 人设中显式写明')
})

// ---------------------------------------------------------------------------
// ② 服务时段 8:00 至次日 1:00 边界
// ---------------------------------------------------------------------------

const WINDOW = '08:00-01:00'
const snapAt = (hour, minute, day) => evaluateAvailability({ nowMs: shMs(hour, minute, day), window: WINDOW })

await test('② 时段边界：07:59 不回、08:00 起回、00:59 回、01:00 后不回（本地时区）', () => {
  const before = snapAt(7, 59, 5)
  assert.equal(before.state, 'closed', '07:59 应 closed')
  assert.equal(shouldBlockChat(before, {}), true, '07:59 应被门禁拦下（不回）')

  const open = snapAt(8, 0, 5)
  assert.equal(open.state, 'open', '08:00 应 open')
  assert.equal(shouldBlockChat(open, {}), false, '08:00 起应放行（回）')

  const night = snapAt(0, 59, 6)
  assert.equal(night.state, 'open', '次日 00:59 应 open（跨午夜窗口）')
  assert.equal(shouldBlockChat(night, {}), false, '00:59 应放行（回）')

  const after = snapAt(1, 0, 6)
  assert.equal(after.state, 'closed', '01:00 应 closed')
  assert.equal(shouldBlockChat(after, {}), true, '01:00 后应被拦下（不回）')
  console.log(`  边界实测：07:59=${before.state} 08:00=${open.state} 00:59=${night.state} 01:00=${after.state}`)
})

await test('②b 默认窗口与回退字面量已全部指向 08:00-01:00（in-scope 侧）', () => {
  assert.equal(DEFAULT_WINDOW, '08:00-01:00', 'availability 默认窗口')
  assert.equal(PROACTIVE_DEFAULTS.window, '08:00-01:00', 'proactive 默认窗口跟随')
  const bridgeSrc = read(path.join(OFFICIAL, 'bridge.mjs'))
  const fallbackCount = bridgeSrc.split("spec: '08:00-01:00'").length - 1
  assert.ok(fallbackCount >= 2, `readGatekeeperWindow 两处回退应为 08:00-01:00，实际 ${fallbackCount}`)
  const notifySrc = read(path.join(OFFICIAL, 'notify.mjs'))
  assert.ok(notifySrc.includes('--window <08:00-01:00>'), 'notify --window 帮助文案应同步')
  // 跨午夜窗口原生支持（机制复用，不重造）
  const w = parseWindowSpec(WINDOW)
  assert.equal(w.crossMidnight, true, '08:00-01:00 应识别为跨午夜窗口')
  assert.equal(windowInstants(shMs(0, 59, 6), w).inWindow, true)
  assert.equal(windowInstants(shMs(1, 0, 6), w).inWindow, false)
})

// ---------------------------------------------------------------------------
// ③ NHPP：λ 参量 + 逆变换采样（rand 注入）
// ---------------------------------------------------------------------------

await test('③ λ 随群成员增多 / 活跃度升高单调变大（两组方向断言 + 公式取值）', () => {
  const small = { memberCount: 3, activityPerMin: 0.1 }
  const moreMembers = proactiveIntensity({ ...small, memberCount: 30 })
  const moreActive = proactiveIntensity({ ...small, activityPerMin: 3 })
  const base = proactiveIntensity(small)
  assert.ok(moreMembers > base, `成员 3→30 应使 λ 变大：${base} → ${moreMembers}`)
  assert.ok(moreActive > base, `活跃度 0.1→3 应使 λ 变大：${base} → ${moreActive}`)
  // 公式：λ = 0.001 + 0.0002×成员 + 0.002×活跃度
  assert.ok(Math.abs(proactiveIntensity({ memberCount: 0, activityPerMin: 0 }) - 0.001) < 1e-12, 'λ(0,0)=base 0.001')
  assert.ok(Math.abs(proactiveIntensity({ memberCount: 30, activityPerMin: 3 }) - 0.013) < 1e-12, 'λ(30,3)=0.001+0.006+0.006=0.013')
  console.log(`  λ 实测：(3,0.1)=${proactiveIntensity(small)} (30,0.1)=${moreMembers} (3,3)=${moreActive}`)
})

await test('③b 采样确定性：固定 rand → 精确 -ln(1-U)/λ；U 越大间隔越长（随机非固定间隔）', () => {
  const now = shMs(10, 0)
  const lambda = 0.01
  const fixed = sampleNextProactiveMs({ nowMs: now, lambdaPerMin: lambda, rand: () => 0.5, window: WINDOW })
  const expected = now + Math.log(2) / lambda * 60000
  assert.equal(fixed, expected, 'U=0.5 应精确落在 ln2/λ 分钟后')
  const u01 = sampleNextProactiveMs({ nowMs: now, lambdaPerMin: lambda, rand: () => 0.1, window: WINDOW })
  const u05 = sampleNextProactiveMs({ nowMs: now, lambdaPerMin: lambda, rand: () => 0.5, window: WINDOW })
  const u09 = sampleNextProactiveMs({ nowMs: now, lambdaPerMin: lambda, rand: () => 0.9, window: WINDOW })
  assert.ok(u01 < u05 && u05 < u09, `间隔应随 U 单调：${u01 - now} < ${u05 - now} < ${u09 - now}`)
  assert.notEqual(u01 - now, u09 - now, '不同 rand 必须给出不同间隔（非固定周期）')
  // 群记忆参量 → 采样链
  const stats = groupActivityStats(
    [{ openid: 'A', ts: now - 60000 }, { openid: 'B', ts: now - 120000 }, { openid: 'A', ts: now - 180000 }],
    { nowMs: now },
  )
  assert.equal(stats.memberCount, 2, '成员数去重')
  assert.ok(stats.activityPerMin > 0, '近 30 分钟活跃度应 >0')
})

await test('③c 窗口外零触发：07:59/01:00 即使到点也不触发；通道关闭不触发', () => {
  const w = WINDOW
  assert.equal(shouldFireProactive({ nowMs: shMs(7, 59), nextAtMs: shMs(7, 0), window: w, channelOpen: true }), false, '窗口外到点不触发')
  assert.equal(shouldFireProactive({ nowMs: shMs(1, 0), nextAtMs: shMs(0, 30), window: w, channelOpen: true }), false, '01:00 后到点不触发')
  assert.equal(shouldFireProactive({ nowMs: shMs(10, 0), nextAtMs: shMs(9, 0), window: w, channelOpen: false }), false, '通道关闭不触发')
  assert.equal(shouldFireProactive({ nowMs: shMs(10, 0), nextAtMs: shMs(11, 0), window: w, channelOpen: true }), false, '未到点不触发')
  assert.equal(shouldFireProactive({ nowMs: shMs(10, 0), nextAtMs: shMs(9, 0), window: w, channelOpen: true }), true, '窗口内到点应触发')
  assert.equal(shouldFireProactive({ nowMs: shMs(10, 0), nextAtMs: null, window: w, channelOpen: true }), false, '无排程不触发')
  // 采样越界顺延：07:00 采样落窗口外 → 顺延到当天 08:00 开窗点
  const rolled = sampleNextProactiveMs({ nowMs: shMs(7, 0), lambdaPerMin: 0.1, rand: () => 0.001, window: w })
  assert.equal(rolled, shMs(8, 0, 5), `窗口外采样应顺延到下个开窗点，实际 ${new Date(rolled + 8 * 3600000).toISOString()}`)
  assert.equal(windowInstants(rolled, parseWindowSpec(w)).inWindow, true, '顺延结果必须落在窗口内')
})

await test('③d resolveProactiveConfig：enabled 覆盖、非法窗口回落、参数合并', () => {
  const off = resolveProactiveConfig({ proactive: { enabled: false } })
  assert.equal(off.enabled, false)
  const bad = resolveProactiveConfig({ proactive: { window: '99:99-99:99', baseLambdaPerMin: 0.005 } })
  assert.equal(bad.window, '08:00-01:00', '非法窗口回落默认')
  assert.equal(bad.baseLambdaPerMin, 0.005, 'λ 参数可配')
  const empty = resolveProactiveConfig({})
  assert.equal(empty.enabled, true)
  assert.equal(empty.window, '08:00-01:00')
})

// ---------------------------------------------------------------------------
// ④ 主动发言走正常生成链（源码顺序 + 接线断言）
// ---------------------------------------------------------------------------

await test('④ 链路顺序：proactive 分支 < 限流 < 可用性门 < 配额 < reply-decision（isAt 排除 proactive）', () => {
  const full = read(path.join(OFFICIAL, 'bridge.mjs'))
  // 只在 handleGroupMessage 函数体内断言顺序（c2c 侧有同名门禁调用，不能全局 indexOf）。
  const bodyStart = full.indexOf('async function handleGroupMessage')
  assert.ok(bodyStart > 0, '找不到 handleGroupMessage')
  const src = full.slice(bodyStart, bodyStart + 160_000)
  const markers = [
    ["log('info', 'proactive_dispatch'", 'proactive 分支（合成事件入口）'],
    ['if (isGroupRateLimited(groupOpenid, memberOpenid, settings))', '双档限流'],
    ['shouldBlockChat(availability, { isOwner: isOwnerUser, isAllowed: isAllowedUser })', '可用性门禁（窗口外静默）'],
    ['groupQuotaSubjects(data)', '配额闸门'],
    ['isAt: freeReply !== true && !missHit && options.proactive !== true', 'reply-decision（模型仍可 [[PASS]]）'],
  ]
  let previous = -1
  for (const [needle, label] of markers) {
    const index = src.indexOf(needle)
    assert.ok(index > 0, `缺少接线：${label}（${needle}）`)
    assert.ok(index > previous, `顺序错误：${label} 应在其前一环节之后`)
    previous = index
  }
  // 调度器（函数体外，全局断言）：窗口+availability 过滤后合成事件，走 handleGroupMessage 正常链
  assert.ok(full.includes('handleGroupMessage(event, { proactive: true, fullMessage: true })'), '调度器必须合成事件走正常生成链')
  assert.ok(full.includes("log('info', 'proactive_fired'"), '触发必须记 proactive_fired 日志（含 λ 参量）')
  assert.ok(full.includes('groupMemory.groups.keys()'), '调度器按群记忆枚举群')
  assert.ok(full.includes('resolveProactiveConfig(currentSource)'), '配置每 tick 现取（/reload 生效）')
  // proactive 不伪造用户消息：不写群记忆、不计消息统计、不被 infinity-off 整条忽略
  assert.ok(src.includes('if (options.proactive !== true) stats.totalMessages += 1'), '主动发言不计消息统计')
  assert.ok(src.includes('if (options.proactive !== true && (infinityOn || rememberDespiteOff)'), '主动发言不写群记忆')
  assert.ok(src.includes('&& options.proactive !== true) {') || src.includes('ignoreFullMessagesWhenOff !== false && options.proactive !== true'), '主动发言不受 infinity-off 忽略分支影响')
  // 限流命中与通道关闭时主动发言静默（不往群里发提示文案）
  assert.ok(src.includes("options.proactive === true ? 'proactive_skip' : 'infinity_skip'"), '限流/门禁命中时主动发言应静默')
  console.log('  接线断言：proactive分支→限流→门禁→配额→reply-decision 顺序正确，isAt 已排除 proactive')
})

// ---------------------------------------------------------------------------
// ⑤ 主动消息 body（40034024 修复）
//    - 纯函数：buildGroupActiveMessageBody 只给 content + msg_type；合成 id 走主动 body
//    - 端到端：QQBOT_SELFTEST_EVENTS 喂两条群 @ 事件（一条合成 PROACTIVE_ id、一条真实 id），
//      用本地 mock 服务抓发送体，断言主动无 msg_id/msg_seq、被动仍带真实 msg_id。
// ---------------------------------------------------------------------------

const PERSONA_FILE = path.join(PERSONA_DIR, 'system-prompt-official.txt')
const MOCK_REPLY = '咱在群里也说一句。'
const TEST_TOKEN = 'TEST_ACCESS_TOKEN_NOT_REAL'

await test('⑤ 主动 body 纯函数：只有 content/msg_type，空内容抛错；被动版语义不变', () => {
  const body = buildGroupActiveMessageBody(' 你好 ')
  assert.deepEqual(body, { content: '你好', msg_type: 0 }, '主动 body 只允许 content + msg_type')
  assert.equal('msg_id' in body, false, '主动 body 不得有 msg_id（40034024）')
  assert.equal('msg_seq' in body, false, '主动 body 不得有 msg_seq（40034024）')
  assert.throws(() => buildGroupActiveMessageBody(''), /群消息内容为空/, '空内容必须抛错')
  assert.throws(() => buildGroupActiveMessageBody('   '), /群消息内容为空/, '空白内容必须抛错')
  assert.throws(() => buildGroupActiveMessageBody(null), /群消息内容为空/, 'null 内容必须抛错')
  // 合成 id 判定：trim 后以 PROACTIVE_ 开头
  assert.equal(isSyntheticProactiveMsgId('PROACTIVE_G1_1'), true)
  assert.equal(isSyntheticProactiveMsgId('  PROACTIVE_G1_1  '), true, '应 trim 后再判前缀')
  assert.equal(isSyntheticProactiveMsgId('GROUP_MSG_0001'), false, '真实 id 不是合成 id')
  assert.equal(isSyntheticProactiveMsgId(''), false)
  assert.equal(isSyntheticProactiveMsgId(undefined), false)
  // 被动语义不变：真 id 仍带 msg_id；缺 id 仍抛错（不允许「删校验」的偷懒法）
  assert.deepEqual(buildGroupMessageBody(' 你好 ', 'MSG_1'), { content: '你好', msg_type: 0, msg_id: 'MSG_1' })
  assert.throws(() => buildGroupMessageBody('你好', ''), /群被动回复需要 msg_id/)
  assert.throws(() => buildGroupMessageBody('你好'), /群被动回复需要 msg_id/)
  assert.throws(() => buildGroupMessageBody('', 'MSG_1'), /群消息内容为空/)
  console.log('  主动 body={content,msg_type:0} 无 msg_id/msg_seq；合成 id 按 PROACTIVE_ 前缀；被动缺 id 仍抛错')
})

function selftestGroupEvent({ group = 'GROUP_TEST_0001', member = 'MEMBER_TEST_0001', text, msgId }) {
  return {
    event: 'GROUP_AT_MESSAGE_CREATE',
    data: {
      id: msgId,
      group_openid: group,
      content: text,
      timestamp: '2026-11-07T09:30:00+08:00',
      author: { member_openid: member },
      attachments: [],
    },
  }
}

function startProactiveMock(state) {
  const server = http.createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      let body = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        body = null
      }
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      if (url.pathname.endsWith('/chat/completions')) {
        state.modelRequests.push({ path: url.pathname, body })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
          id: 'mock-chat',
          model: 'mock-model',
          choices: [{ index: 0, message: { role: 'assistant', content: MOCK_REPLY }, finish_reason: 'stop' }],
          usage: { total_tokens: 300, prompt_tokens: 200, completion_tokens: 100 },
        }))
        return
      }
      state.apiRequests.push({ method: request.method, path: url.pathname, body })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: 'MOCK_API_REPLY_ID' }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

function spawnBridgeSelftest({ configPath, eventsPath, gatekeeperPath, stateDir, port }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(OFFICIAL, 'bridge.mjs')], {
      cwd: OFFICIAL,
      windowsHide: true,
      env: {
        ...process.env,
        QQBOT_OFFICIAL_CONFIG: configPath,
        QQBOT_STATE_DIR: stateDir,
        QQBOT_GATEKEEPER_LOG: gatekeeperPath,
        QQBOT_API_BASE: `http://127.0.0.1:${port}`,
        QQBOT_TEST_ACCESS_TOKEN: TEST_TOKEN,
        QQBOT_SELFTEST_EVENTS: eventsPath,
        // 测试不碰线上 KB 护栏/命令/可用性开关
        QQBOT_KB_GUARD: '0',
        QQBOT_COMMANDS: '',
        QQBOT_AVAILABILITY: '',
        QQBOT_CLAIM_TOKEN: '',
      },
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
    }, 30_000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

await test('⑤b E2E mock：PROACTIVE_ 合成 id 的群请求 body 无 msg_id/msg_seq；真实 id 仍带 msg_id', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qqbot-proactive-'))
  const state = { modelRequests: [], apiRequests: [] }
  const { server, port } = await startProactiveMock(state)
  try {
    const stateDir = path.join(dir, 'state')
    mkdirSync(stateDir, { recursive: true })
    const configPath = path.join(dir, 'config.json')
    const eventsPath = path.join(dir, 'events.json')
    const gatekeeperPath = path.join(dir, 'gatekeeper.log')
    writeFileSync(gatekeeperPath, '[窗口内 00:00-24:00]\n', 'utf8')
    writeFileSync(configPath, `${JSON.stringify({
      mode: 'official-c2c',
      appId: 'TEST_APP_ID',
      appSecret: 'TEST_APP_SECRET',
      intents: ['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'],
      allowGroups: true,
      allowedOpenIds: [],
      allowedGroupIds: [],
      groupMaxContextTurns: 4,
      groupRateLimitMsPerMember: 0,
      groupRateLimitMsPerGroup: 0,
      emoji: { enabled: false, scope: 'off' },
      vision: { enabled: false, scope: 'off' },
      nativeWeb: { enabled: false },
      quota: { enabled: true, perUserDaily: 100000, perGroupDaily: 1000000, warnAtRatio: 0.9, ownerExempt: true, exemptOpenIds: [] },
      model: {
        baseURL: `http://127.0.0.1:${port}/v1`,
        model: 'mock-model',
        apiKey: 'sk-local',
        maxTokens: 1000,
        timeoutMs: 20000,
        temperature: 0.7,
      },
      fallbackModel: {
        baseURL: `http://127.0.0.1:${port}/v1/fallback`,
        model: 'mock-fallback',
        apiKey: 'sk-local',
        maxTokens: 1000,
        timeoutMs: 20000,
      },
      personaFile: PERSONA_FILE,
      personaLimitChars: 6000,
      sandbox: false,
      logDir: path.join(dir, 'logs'),
      rateLimitMsPerUser: 0,
      maxContextTurns: 6,
    }, null, 2)}\n`, 'utf8')
    writeFileSync(eventsPath, `${JSON.stringify([
      selftestGroupEvent({ msgId: 'PROACTIVE_GROUP_TEST_0001_1', text: '@大肥鱼 早上好' }),
      selftestGroupEvent({ msgId: 'GROUP_MSG_REAL_0001', text: '@大肥鱼 再说一句' }),
    ], null, 2)}\n`, 'utf8')

    const run = await spawnBridgeSelftest({ configPath, eventsPath, gatekeeperPath, stateDir, port })
    assert.equal(run.status, 0, `bridge selftest 退出码应 0，实际 ${run.status}；stderr=${String(run.stderr).slice(0, 400)}`)

    const groupSends = state.apiRequests.filter((item) => /^\/v2\/groups\/[^/]+\/messages$/u.test(item.path))
    assert.equal(
      groupSends.length,
      2,
      `应有 2 次群发送（主动 1 + 被动 1），实际 ${groupSends.length}；stdout 尾部=${String(run.stdout).slice(-400)}`,
    )

    const activeBody = groupSends[0].body
    assert.equal('msg_id' in activeBody, false, `主动推送不得带 msg_id（40034024），实际 ${JSON.stringify(activeBody)}`)
    assert.equal('msg_seq' in activeBody, false, `主动推送不得带 msg_seq（40034024），实际 ${JSON.stringify(activeBody)}`)
    assert.equal(activeBody.msg_type, 0, '主动推送 msg_type 必须 0')
    assert.ok(String(activeBody.content).length > 0, '主动推送必须有 content')
    assert.deepEqual(Object.keys(activeBody).sort(), ['content', 'msg_type'], '主动 body 只允许 content + msg_type')

    const passiveBody = groupSends[1].body
    assert.equal(passiveBody.msg_id, 'GROUP_MSG_REAL_0001', '被动回复必须带收到的真实 msg_id（方向正确性）')
    assert.equal(passiveBody.msg_type, 0)
    assert.ok(String(passiveBody.content).length > 0, '被动回复必须有 content')

    console.log(`  E2E 证据：群发送 ${groupSends.length} 次；主动 body keys=${Object.keys(activeBody).sort().join(',')}；被动 msg_id=${passiveBody.msg_id}；模型请求 ${state.modelRequests.length} 次`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// ⑥ t9 遗留 L1–L3：接线断言 + 主动回落守卫 + 平台权限/频控抑制
// ---------------------------------------------------------------------------

await test('⑥ L1 接线：合成事件模板与 isSyntheticProactiveMsgId 前缀绑定（防模板失配后 40034024 静默复发）', () => {
  const src = read(path.join(OFFICIAL, 'bridge.mjs'))
  const template = 'id: `PROACTIVE_${groupOpenid}_${now}`'
  assert.ok(src.includes(template), `bridge 必须保留合成事件 id 模板：${template}`)
  assert.ok(src.includes("startsWith('PROACTIVE_')"), '谓词必须按 PROACTIVE_ 前缀判定')
  // 模板渲染出来的 id 必须被谓词识别；模板一改而谓词不变 → 失配 → 40034024 复发且测试全绿
  const rendered = `PROACTIVE_${'GROUP_TEST_0001'}_${Date.now()}`
  assert.equal(isSyntheticProactiveMsgId(rendered), true, '模板渲染结果必须判为合成主动 id')
  assert.equal(isSyntheticProactiveMsgId('GROUP_MSG_REAL_0001'), false, '真实被动 id 不得误判')
})

await test('⑥b L3 抑制器：同群同码只记一次、到期自动解除、换码再记、别的群不受影响', () => {
  const events = []
  const suppressor = createProactiveSuppressor({
    log: (level, event, fields) => events.push({ level, event, fields }),
    ttlMs: 60_000,
  })
  const t0 = 1_700_000_000_000
  assert.equal(suppressor.isSuppressed('G1', t0), false, '初始不抑制')
  assert.equal(suppressor.note('G1', 40034105, t0), true, '首次命中无权限应记一条 proactive_suppressed')
  assert.equal(suppressor.note('G1', 40034105, t0 + 1_000), false, '同群同码不重复刷日志')
  assert.equal(suppressor.isSuppressed('G1', t0 + 1_000), true, '抑制期内该群不再主动推送')
  assert.equal(suppressor.isSuppressed('G2', t0 + 1_000), false, '别的群不受影响')
  assert.equal(suppressor.note('G1', 40034100, t0 + 2_000), true, '换码（无权限→频控）再记一次')

  const logs = events.filter((item) => item.event === 'proactive_suppressed')
  assert.equal(logs.length, 2, '只有两次真实告警')
  assert.equal(logs[0].fields.code, 40034105)
  assert.equal(logs[0].fields.reason, 'no_permission')
  assert.equal(logs[1].fields.reason, 'rate_limited')
  assert.ok(String(logs[0].fields.until).includes('T'), '必须记到期时间（ISO）')
  assert.ok(String(logs[0].fields.groupOpenid).includes('G1'), '必须记群')

  assert.equal(suppressor.isSuppressed('G1', t0 + 60_500), true, '第二次 note 把到期推到 t0+62s')
  assert.equal(suppressor.isSuppressed('G1', t0 + 62_500), false, '到期自动解除')
  assert.equal(suppressor.snapshot().length, 0, '解除后不残留条目')
  assert.deepEqual([...PROACTIVE_SUPPRESS_CODES], [40034105, 40034100], '只处理这两个平台码')
})

await test('⑥c L2/L3 接线：整段单发回落带合成 id 守卫；发送失败记抑制、调度器跳过被抑制群', () => {
  const src = read(path.join(OFFICIAL, 'bridge.mjs'))
  // L2：两处回落点（语音降级分支 + 普通分支）都不得对主动消息再发一次
  assert.ok(
    src.includes('if (i === 0 && !isSyntheticProactiveMsgId(msgId))'),
    '语音降级分支的首条回落必须带合成 id 守卫',
  )
  assert.ok(
    src.includes('if (i === 0 && parts.length > 1 && !isSyntheticProactiveMsgId(msgId))'),
    '「整段单发」回落必须带合成 id 守卫',
  )
  // L3：发送失败按码记抑制；调度器跳过；日志事件名固定
  assert.ok(src.includes('proactiveSuppressor.note(groupOpenid, code)'), 'sendGroupMessage 失败要按平台码记抑制')
  assert.ok(src.includes('proactiveSuppressor.isSuppressed(groupOpenid, now)'), '调度器要跳过被抑制的群')
  assert.ok(src.includes("log('warn', 'proactive_suppressed'"), '抑制必须记 proactive_suppressed 日志')
  assert.ok(src.includes('createProactiveSuppressor({ log })'), '每个服务实例持有自己的抑制器')
})

// ---------------------------------------------------------------------------
// ⑦ t17 B0：启动水合群记忆（否则重启后无人 @ → proactiveTick 零次循环、主动发言停摆）
// ---------------------------------------------------------------------------

await test('⑦ B0 启动水合：空 store + 1 个 groupmem 文件 → 水合后 groups 非空，proactiveTick 可遍历', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'qqbot-hydrate-'))
  try {
    const t0 = 1_760_000_000_000
    const groupKey = '50FF44CECBBF0A02F7A5B10DA4CC6353'
    const entries = [
      { openid: 'MEMBER_A', nickname: 'a', ts: t0 - 60_000, text: '在吗' },
      { openid: 'MEMBER_B', nickname: 'b', ts: t0 - 30_000, text: '在' },
    ]
    writeFileSync(path.join(dir, `${safeMemoryId(groupKey)}.json`), JSON.stringify({
      groupOpenid: groupKey,
      updatedAt: new Date(t0).toISOString(),
      messages: entries,
    }), 'utf8')
    writeFileSync(path.join(dir, 'broken.json'), '{not json', 'utf8') // 损坏：只 warn
    writeFileSync(path.join(dir, 'bad name!.json'), '{}', 'utf8') // 非法名：跳过
    writeFileSync(path.join(dir, 'README.txt'), 'x', 'utf8') // 非 json：跳过

    const events = []
    const log = (level, event, fields) => events.push({ level, event, fields })
    const persistence = createGroupMemoryPersistence({
      dir, limit: 200, flushDebounceMs: 0, now: () => t0, log,
    })
    // 空 store（模拟 createGroupMemoryStore 冷启动），只实现本用例用到的表面
    const store = {
      groups: new Map(),
      replace(key, messages) {
        if (!messages.length) return 0
        this.groups.set(key, messages)
        return messages.length
      },
    }
    const ensureLoaded = (key) => {
      const record = persistence.loadRecord(key)
      return record.messages.length ? store.replace(key, record.messages) : 0
    }

    // 冷启动：groups 为空 → 旧代码 proactiveTick 的 for 循环 0 次
    assert.equal(store.groups.size, 0, '冷启动时内存 store 应为空')

    // 枚举面只认安全 openid 形态的 .json（坏内容也枚举，交给 loadRecord 记 groupmem_load_failed）
    const listed = listPersistedGroupKeys(dir).sort()
    assert.deepEqual(listed, [safeMemoryId(groupKey), 'broken'].sort(), `枚举结果应只有两个合法 key，实际 ${listed.join(',')}`)

    let clockStep = 0
    const clock = () => t0 + (clockStep++ * 7) // 每次读时钟前进 7ms，便于断言耗时
    const result = hydrateGroupMemoryFromDisk({ dir, ensureLoaded, log, now: clock })
    assert.equal(result.files, 2, '扫描到 2 个候选文件')
    assert.equal(result.groups, 1, '只有真实群记忆被加载')
    assert.equal(result.skipped, 1, '损坏文件跳过（不崩）')
    assert.equal(result.ms, 7, '扫描耗时按注入时钟计算')

    // 核心断言：proactiveTick 的遍历面 `groupMemory.groups.keys()` 现在包含该群
    const tickKeys = [...store.groups.keys()]
    assert.deepEqual(tickKeys, [groupKey], `proactiveTick 应能遍历到该群，实际 ${tickKeys.join(',')}`)
    assert.equal(store.groups.get(groupKey).length, 2, '群记忆条目已回内存')

    // 该群能进入 tick 的 λ 计算（成员/活跃度来自水合后的 entries）
    const stats = groupActivityStats(store.groups.get(groupKey), { nowMs: t0, windowMs: 30 * 60 * 1000 })
    assert.equal(stats.memberCount, 2, '水合后成员数可算')
    assert.ok(stats.activityPerMin > 0, '水合后活跃度可算')

    const hydrated = events.find((item) => item.event === 'groupmem_hydrated')
    assert.ok(hydrated, '必须记 groupmem_hydrated')
    assert.deepEqual(
      { files: hydrated.fields.files, groups: hydrated.fields.groups, skipped: hydrated.fields.skipped },
      { files: 2, groups: 1, skipped: 1 },
    )
    assert.ok(events.some((item) => item.event === 'groupmem_load_failed'), '损坏文件走既有 groupmem_load_failed 警告')
    console.log(`  水合证据：files=${result.files} groups=${result.groups} skipped=${result.skipped} ms=${result.ms} tickKeys=${tickKeys.join(',')}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log('')
console.log(`合计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
if (failed > 0) {
  console.log('结果：FAIL')
  process.exitCode = 1
} else {
  console.log('结果：PASS')
}
