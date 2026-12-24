# 架构与模块说明

## 1. 总体链路

```text
                 ┌──────────────── 官方 Bot API v2 ───────────────┐
手机 QQ ──► 腾讯官方机器人 ──WebSocket(出站)──► official/bridge.mjs
                 │                                    │
                 │                          ┌─────────┴─────────┐
                 │                          │ 指令 / 限流 / 配额 │
                 │                          │ 人设 / 记忆 / 检索 │
                 │                          └─────────┬─────────┘
                 │                                    ▼
                 │                      OpenAI 兼容端点（model / fallbackModel）
                 ◄── REST 发送 ◄────────── 回复文本 / 语音 / 图片 / 表情包
```

OneBot 模式换传输层：

```text
NapCat(OneBot 11) ◄──WebSocket/HTTP──► official/bridge.mjs（onebot-transport.mjs）
```

`napcat-bridge/server.mjs` 是独立的 NapCat OneBot 桥：WebSocket 收 OneBot 事件、HTTP 调模型、HTTP 调 OneBot 发消息，仅支持基础对话与三条指令。

## 2. 一次私聊消息的处理顺序（`handleC2C`）

1. 解析事件与附件、去重（msg_id）。
2. **指令优先**：识别到 `/` 开头的命令（含未知指令）→ 执行并回执，直接返回；不进入限流、配额与模型调用。
3. 白名单（`allowedOpenIds`）→ 限流（`rateLimitMsPerUser`）→ 可用性门 → 配额检查。
4. 组装上下文：历史（轮数 + token 预算裁剪）→ 人设/硬性要求（按 `personaInjection` 放置）→ 表情/联网/视频线索。
5. 调用模型（失败回退云端）；记录用量与 `llm_response`。
6. 回复清洗（剥离内部标记/思考过程）→ 分句 → 按句发送（被动回复遵守平台 `msg_seq`/条数限制）→ 语音/表情包等附发送。

群聊（`handleGroupMessage`）额外处理：群记忆、`@` 判定（`mentions` 数组与 `<@id>` 标记）、群权限映射、每成员/每群限流、@ 消息入观察队列延迟派发。

## 3. 模块地图

### 传输与官方 API

| 文件 | 作用 |
|---|---|
| `official/bridge.mjs` | 主入口：事件处理、路由、人设组装、记忆/配额/限流接线、CLI（`--check-config`/`--dry-run`/`--list-commands` 等） |
| `official/ws.mjs` | 腾讯官方 Bot WebSocket 客户端（心跳/重连/identify/resume） |
| `official/auth.mjs` | `access_token` 获取与刷新（内存缓存，提前刷新） |
| `official/api.mjs` | 官方 API v2 REST 请求（C2C/群消息、富媒体等） |
| `official/onebot-transport.mjs` | OneBot 传输适配（消息段构建/解析、WS 连接） |
| `official/bridge-onebot.mjs` | 独立的 NapCat MVP 桥（只做基础对话，便于单文件参考） |

### 指令与对话控制

| 文件 | 作用 |
|---|---|
| `official/commands.mjs` | 21 条指令、参数解析、权限矩阵、回执文案、状态格式化 |
| `official/chatstyle.mjs` | `<...>` 标记断句、句尾处理、分段延迟 |
| `official/typing.mjs` | 按字数模拟打字间隔 |
| `official/infinity.mjs` | infinity 模式：群记忆、自由发言门控、向量/关键词触发、活跃态 |
| `official/proactive.mjs` | 主动发言采样（NHPP 纯函数） |
| `official/observe.mjs` | 观察式接话队列与判定 |
| `official/reply-decision.mjs` | 模型自决接话（`[[PASS]]` 哨兵、force 规则） |
| `official/silence-debt.mjs` | 沉默负债累计/衰减/惩罚阈值 |
| `official/sanitize.mjs` | 出站文本清洗 |
| `official/timehint.mjs` | 在 user 消息前注入当前时间提示 |

### 记忆与检索

| 文件 | 作用 |
|---|---|
| `official/c2.mjs` | C2：上下文预算、真共享会话、结构化记忆（embedding 召回） |
| `official/memextract.mjs` | 记忆抽取（调用模型）与落盘 |
| `official/sharedstore.mjs` | 跨群共享会话存储与注入块 |
| `official/kbtrigger.mjs` | 知识库两段式触发（模型先输出 `[KB]` 指令，第二段带资料） |
| `official/kbguard.mjs` | KB 相关性自判护栏 |
| `official/webfetch.mjs` | URL 提取、SSRF 黑名单、抓取与 HTML→文本、可选 Playwright 渲染 |
| `official/bili.mjs` | B 站抓取适配 |
| `official/baishi.mjs` | 内容抓取/过滤/入库（SQLite `digest.db`） |
| `official/querydb.mjs` | 只读、白名单查询执行器（`digest`/`sticker` 计数与样例） |
| `official/recall.mjs` | 群消息撤回 |
| `official/forwardmsg.mjs` | 合并转发消息解析 |

### 多媒体与人设

| 文件 | 作用 |
|---|---|
| `official/vision.mjs` | 图片理解（OpenAI 兼容视觉接口；大小/数量/下载/降级） |
| `official/emoji.mjs` | 表情/附件理解（`[表情]` 提示、QQ 内联标记清理） |
| `official/tts.mjs` | 人声合成（MiMo / 本地 CosyVoice / SAPI 链路） |
| `official/voicemsg.mjs` | 语音消息转写（ffmpeg → wav → whisper） |
| `official/video.mjs` | 视频理解（B 站/直链/GIF；需外部 `video-read` 模块） |
| `official/sticker.mjs` | 表情包存档、标签、向量检索、随机取样 |
| `official/stickerpick.mjs` / `stickertag.mjs` / `stickerMarker.mjs` | 表情包反强化取样、标签检索、模型自决标记解析 |
| `official/announce.mjs` | 版本更新公告 |
| `persona/identity-guard.mjs` | 人设注入器：剥离维护注释、拼装 `【身份设定（必须遵守）】/【硬性要求】/【工具调用】`，泄漏检测 |

### 运维

| 文件 | 作用 |
|---|---|
| `official/availability.mjs` | 可用性状态机（open/closed/maintenance，含时段计算） |
| `official/quota.mjs` | 每日 token 配额（用户/群），JSON 状态文件 |
| `official/notify.mjs` / `notify-cli.mjs` | 通道转型通知、失败重试账本、QQ C2C/Windows 弹窗投递 |
| `official/breaker.mjs` | 上游风控拦截时的「断片」二次生成 |
| `official/dbg` 相关（`debugsim.mjs`/`probe-identity.mjs`） | 本地会话模拟与身份注入探针 |

## 4. 运行时状态文件

全部位于 `official/state/`（可用 `QQBOT_STATE_DIR` 覆盖），首次运行自动创建，**不随仓库分发**：

| 文件/目录 | 内容 |
|---|---|
| `runtime.json` | 运行期覆盖项（模型档位、人设开关、infinity 调参等） |
| `owner.json` | `/claim` 认领的 owner openid |
| `history/` | 每用户/每会话的历史对话 JSON |
| `groupmem/` | 每群群记忆环形缓冲 JSON |
| `stickers/stickers.db` | 表情包元数据与标签（SQLite） |
| `digest/digest.db` | 内容抓取入库（SQLite） |
| `quota-<date>.json` / `tts-quota-<date>.json` | 每日 token / 语音条数配额 |
| `tts-settings.json` | 每人语音开关 |
| `silence-debt.json` / `infinity-anchors.json` | 自由接话相关状态 |
| `channel.json` / `maintenance.json` / `notify*.json` | 可用性门、维护状态、通知账本 |
| `kb-ref-<date>.json` | 联网资料 token 估算累计 |

日志位于 `official/logs/official-<date>.log`（按天滚动，JSONL）。

## 5. 外部依赖（不在仓库内）

| 依赖 | 用途 | 配置方式 |
|---|---|---|
| 本地模型服务（OpenAI 兼容） | `local`/`kb`/`raw` 档 | `model.baseURL` / `model.model`（默认 `127.0.0.1:8085`） |
| DeepSeek 云端 | `cloud` 档 + 回退 | `fallbackModel.baseURL` + `DEEPSEEK_API_KEY` / `apiKeyFile` |
| MiMo TTS | 人声合成 | `tts.*` + `MIMO_API_KEY` / `tts.apiKeyFile` |
| 向量服务 | 记忆/表情包/infinity 向量 | `infinity.vector.baseURL` 等 |
| `video-read` | 视频抽帧与理解 | `QQBOT_VIDEO_MODULE=file:///...` |
| `bili-dl` | B 站视频下载 | `QQBOT_BILI_DL` |
| `ffmpeg` | 视频/语音处理 | `ffmpeg` 在 PATH 或 `FFMPEG_PATH` |
| NapCat | OneBot 模式 | `config.onebot.json` |
| 本地知识库代理 | 检索/资料注入 | `model.baseURL`（需自行实现或移除） |

## 6. 自测

`official/test-*.mjs` 每个模块一组，自带轻量断言框架；`scripts/run-tests.mjs` 统一运行。测试大量使用本地 mock HTTP/WS 模拟模型与 QQ API，可在无网络环境运行。`napcat-bridge/test-offline.mjs` 同样为全 mock。
