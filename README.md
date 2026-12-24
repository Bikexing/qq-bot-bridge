# QQ Bot Bridge

一个跑在 Windows 上的 QQ 聊天机器人桥接工程：把 QQ（腾讯官方 Bot API v2 或 NapCat OneBot 11）接到 OpenAI 兼容的大模型接口，并在收发两端做一整套聊天增强：多档模型路由、联网检索、上下文与记忆、群聊权限、配额限流、语音/视觉/表情包/视频理解等。

代码为 **Node.js ESM，核心零 npm 依赖**（`node:sqlite`、`fetch`、`WebSocket` 均为 Node 内置）。

> 本仓库用于参考与学习，不保证继续跟进腾讯 Bot API、NapCat 或第三方接口的变化；请自行评估后再用于生产。

---

## 目录结构

```text
qq-bot-bridge/
├── official/                    主程序：QQ 官方 Bot 桥（也支持 OneBot 传输）
│   ├── bridge.mjs               入口（11400+ 行，含全部路由与收发逻辑）
│   ├── commands.mjs             指令系统（21 条调试/管理指令，权限分级）
│   ├── auth.mjs / api.mjs / ws.mjs   官方 Bot API v2 客户端（鉴权、REST、WebSocket）
│   ├── chatstyle.mjs            拟人化断句、延迟、打字节奏
│   ├── infinity.mjs / proactive.mjs / observe.mjs / reply-decision.mjs / silence-debt.mjs
│   │                            群聊自由接话：关键词/向量触发、活跃态、沉默负债、观察式接话
│   ├── memory 相关               c2.mjs / memextract.mjs / sharedstore.mjs
│   ├── webfetch.mjs             联网检索与网页抓取（含 SSRF 防护）
│   ├── vision.mjs / emoji.mjs / tts.mjs / voicemsg.mjs / video.mjs / sticker*.mjs
│   │                            图片理解、表情、语音、视频、表情包存库与复用
│   ├── baishi.mjs / bili.mjs    内容抓取与知识/表情素材入库（SQLite）
│   ├── notify.mjs / availability.mjs / quota.mjs / recall.mjs / ... 运维与聊天辅助
│   ├── config.official.json     官方模式主配置（凭据请自行填写）
│   ├── config.onebot.json       OneBot 传输配置
│   ├── render/render.mjs        Playwright 渲染回退（可选依赖）
│   ├── test-*.mjs               离线自测（每个模块一组）
│   └── state/ logs/             运行时生成，已 .gitignore（不随仓库分发）
├── napcat-bridge/               NapCat OneBot 桥（独立单文件实现）
│   ├── server.mjs
│   ├── config.json              示例配置
│   └── test-offline.mjs         全 mock 离线自测
├── persona/                     人设提示词、角色设定与身份注入模块
├── docs/architecture.md         架构与模块说明
├── scripts/run-tests.mjs        统一测试入口
├── package.json
├── LICENSE                      MIT
└── .gitignore
```

---

## 能力一览

### 双传输

| 模式 | 说明 | 配置 |
|---|---|---|
| `official-c2c` | 腾讯官方 QQ 机器人（`bot.q.qq.com` API v2）。桥接进程主动连出 WebSocket 收事件，经 REST 发回复；支持私聊 C2C 与群聊 @ | `official/config.official.json` |
| `onebot` | NapCat / OneBot 11。通过 WebSocket 收发事件、HTTP 发消息 | `mode: "onebot"` + `official/config.onebot.json` |

`napcat-bridge/` 是独立的 NapCat OneBot 桥（`server.mjs`），只做私聊/群 @ 对话、`/help` `/reset` `/status`、本地/云端双路由与失败回退，适合当作最小可读实现。

### 模型与对话

- 多档模型路由：`local` / `cloud` / `kb` / `raw`，运行中可用 `/model` 切换；本地失败自动回退云端（`raw` 不回退）。
- 峰谷时段路由（`peakValleyRouting`）：按北京时间在多个上游之间切换。
- 上下文控制：轮数上限（默认 20，可用 `/ctx 1-50` 调整）与 token 预算（默认 65536）双约束；超限按最旧轮裁剪。
- 人设注入：`personaInjection.style` 支持 `user`（拼接在最后一条 user 消息）或 `system`（独立 system 消息，利于前缀缓存）。
- 结构化记忆：历史落盘、记忆抽取/召回（向量 + 关键词）、群记忆环形缓冲、跨群共享会话、`/forget` 清理。
- 拟人化输出：`<句1><句2>` 标记分句、按句延迟、按字数模拟打字节奏、句尾去句号。
- 拟人化群聊：关键词/向量触发、活跃态阈值、模型自决接话（`[[PASS]]`）、沉默负债、观察式接话队列、主动发言采样（NHPP）。

### 检索与多媒体

- 联网模式 `/web on|auto|off`：调用 DeepSeek 原生 Search API（`nativeWeb`），检索结果注入本轮上下文；含 `exclude`、字符预算与超时控制。
- 网页抓取 `webfetch.mjs`：提取 URL → 内网地址（SSRF）黑名单逐跳校验（含 DNS 解析与重定向）→ 抓取转文本；可选 Playwright 渲染动态页（`QQBOT_WEB_RENDER=1`，需 `npm install`）。
- 图片理解（`vision`）、表情理解（`emoji`）、表情包存档与复用（`sticker*`，SQLite 存储 + 向量检索）。
- 语音合成（`tts`：MiMo / 本地 CosyVoice / Windows SAPI 链式降级）、语音消息转写（`voicemsg`：ffmpeg + whisper）。
- 视频理解（`video`）：B 站视频、直链视频、GIF 抽帧分析；需要外部 `video-read` 模块（`QQBOT_VIDEO_MODULE`）与 `ffmpeg`。
- B 站抓取（`bili`）与内容入库/查询（`baishi`、`querydb`）。

### 群聊、权限与运维

- 群聊 @ 触发 / 全量消息两种事件；「@ 的是别人」会跳过；@ 普通聊天先入观察队列延迟派发。
- 群内改设置有权限门槛：群主/群管理员/Bot 管理员（owner 或 `allowedOpenIds`）；普通成员只读。
- 限流、冷却、每日 token 配额（用户/群双维度）、owner 豁免。
- 指令优先级高于限流/冷却/配额；`/claim <口令>` 可认领 owner。
- 可用性门（open/closed/maintenance）、公告、通知（QQ 主动消息 / Windows 弹窗 / 失败账本）。
- 日志按天落盘，事件名稳定；敏感值（appSecret/token）在输出前统一 redact。

---

## 环境要求

- Windows（官方与 NapCat 模式主要面向 Windows；纯 Node 部分在 Linux/macOS 也可跑）
- **Node.js ≥ 22.5**（使用内置 `node:sqlite`；本仓库在 Node 24.19 上验证）
- 可选：`ffmpeg`（视频/语音处理）、Playwright（JS 渲染回退）、NapCat（OneBot 模式）、外部 `video-read` 模块

## 快速开始

### 1. 安装

```powershell
# 仓库根目录
npm install --omit=optional   # 可选：不装 playwright 也能运行核心功能
```

核心桥接零 npm 依赖，不执行 `npm install` 也可以直接运行。

### 2. 配置

`official/config.official.json` 是示例配置，凭据字段默认留空。至少需要填写：

```jsonc
{
  "appId": "你的机器人 AppID",
  "appSecret": "你的机器人 AppSecret",
  "botOpenid": "机器人自己的 openid（用 /whoami 或平台后台确认）"
}
```

模型与密钥：

| 项 | 说明 |
|---|---|
| `model.baseURL` / `model.model` | 主模型端点与模型名，默认指向本地 `http://127.0.0.1:8085/v1` 的 `deepseek-flash-kb` |
| `fallbackModel.baseURL` / `fallbackModel.model` | 回退云端（默认 DeepSeek） |
| `DEEPSEEK_API_KEY` 环境变量，或 `fallbackModel.apiKeyFile` | 云端模型密钥。两种都给时环境变量优先 |
| `MIMO_API_KEY` 环境变量，或 `tts.apiKeyFile` | MiMo TTS 密钥 |
| `personaFile` / `personaByRoute` | 人设文件路径（相对 `config.official.json` 所在目录） |

> 建议：把真实凭据放进环境变量或仓库外的配置文件，用 `QQBOT_OFFICIAL_CONFIG=/path/to/config.json` 指定；不要把自己的真实配置提交回仓库。

### 3. 离线自检

```powershell
cd official
node bridge.mjs --check-config      # 只校验配置与人设，不联网、不连接、不发消息
node bridge.mjs --list-commands     # 列出 21 条指令与权限
node bridge.mjs --dry-run --text "/status" --as-owner
```

### 4. 启动

```powershell
cd official
node bridge.mjs
```

- 官方模式：启动后连接腾讯 WebSocket；需要 `appId/appSecret/botOpenid`。
- OneBot 模式：把 `config.official.json` 的 `mode` 改为 `"onebot"`，填好 `config.onebot.json`（`selfId`、`token`、`wsBaseURL`/`httpBaseURL`），并确保 NapCat 已监听对应 OneBot 端口。

### 5. NapCat OneBot 桥（可选）

```powershell
cd napcat-bridge
node server.mjs --check-config
node server.mjs
```

`napcat-bridge/config.json` 默认走本地 `127.0.0.1:8081`，可在 `cloud.apiKey` / `cloud.apiKeyFile` 或 `DEEPSEEK_API_KEY` 提供云端密钥。

---

## 指令速览

指令语法：前缀 `/` 或 `／`，命令名大小写不敏感；支持 `/cmd a b` 与 `/cmd(a)`。

| 分组 | 指令 |
|---|---|
| 信息 | `/help` `/quota` `/status` `/whoami` `/version` `/time` |
| 模型 | `/model [local\|cloud\|kb\|raw]` `/persona [on\|off\|system\|user]` `/bench` `/think [off\|low\|mid]` |
| 开关 | `/kb on\|off` `/web on\|auto\|off` `/voice on\|off\|text on\|off\|list` `/infinity on\|off\|status\|cooldown\|active` `/ctx [n]` `/new` `/reset` `/forget` |
| 调试 | `/debug on\|off` `/log [n]` |
| 管理 | `/reload` `/claim <口令>` |

权限：公开 / owner（owner 或 `allowedOpenIds`）/ 群管理（群主、群管理员、Bot 管理员）/ 口令认领。完整说明运行 `node bridge.mjs --list-commands`。

---

## 测试

```powershell
# 仓库根目录：运行全部离线自测（official/test-*.mjs + napcat-bridge/test-offline.mjs）
npm test

# 只跑部分
npm test -- sticker
node official/test-commands.mjs
```

特性：

- 绝大多数用例全 mock：本地 mock HTTP/WS 模型与 QQ API，不连接腾讯、不消耗 API 额度、不写生产 state。
- 需要可选依赖/外部资源的用例会自动跳过或使用 mock：`test-webtrigger.mjs` 未安装 playwright 时跳过渲染用例；`test-video.mjs`、`test-webcompress.mjs` 依赖外部 `video-read` / 本地知识库服务，未纳入本仓库。
- `napcat-bridge/test-offline.mjs` 使用本地 mock 模型与模拟 NapCat，全程零外发。

测试结果与已知限制见「已知限制」。

---

## 安全建议

- **凭据**：`config.*.json` 中的 `appId`、`appSecret`、`botOpenid`、NapCat `token`、API key 等默认留空，请通过环境变量或仓库外的配置文件提供（`QQBOT_OFFICIAL_CONFIG`、`DEEPSEEK_API_KEY`、`MIMO_API_KEY` 等）；不要把填有真实凭据的配置提交回仓库。
- **运行数据**：`official/state/`、`logs/`、SQLite 数据库、历史与缓存均在 `.gitignore` 中，首次运行自动创建；请勿提交。
- **访问控制**：上线前按需配置 `allowedOpenIds` / `allowedGroupIds`；不需要的联网、抓取与媒体能力可在配置中关闭。
- **代码内防护**：SSRF 内网黑名单（直连与重定向逐跳校验）；日志与 `/status` 不输出密钥；`querydb` 只接受白名单查询并只读打开 SQLite；出站文本清洗会剥离模型泄漏的思考过程与内部标记。
- **人设**：`persona/` 内为机器人角色设定，可按需修改或替换。

## 已知限制

- 部分模块依赖外部组件（本地模型服务、向量服务、`video-read`、`kb-server`、NapCat 等），单独运行只能覆盖不依赖这些组件的功能。
- 仓库内配置为示例值，模型端点、知识库与向量检索能力需要按 `docs/architecture.md` 自行准备服务。
- `official/test-video.mjs`、`official/test-webcompress.mjs` 依赖外部组件，未包含在仓库中；其余测试已使用示例配置与 mock，可直接离线运行。

## 许可

[MIT](LICENSE)
