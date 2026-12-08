# pi-connect-workbuddy

把 [operit-connect-workbuddy](https://github.com/gukangran2026-source/operit-connect-workbuddy) 移植到 **Pi**：把 WorkBuddy 模型接进 Pi，并把原插件的 15 个工具、面板与保活机制一一搬到 Pi 的扩展体系里。

国内版（`cn`）与国际版（`global`）两个区域并行可用。

> 本项目是移植，不是原创。上游协议、鉴权头约定、token 刷新与限流语义来自
> dingminhua/dsh-connect-workbuddy（MIT, Copyright (c) 2026 LaoDing），
> Operit 适配来自 gukangran2026-source/operit-connect-workbuddy（MIT, Copyright (c) 2026 gukangran2026-source）。
> 见 [LICENSE](LICENSE)。

## 移植分两类

原项目两部分，移植策略不同：

| 部分 | 处理 | 原因 |
| --- | --- | --- |
| 本机反代服务 `server.mjs` | **原样保留，一行未改**（`bridge/`，部署到 `/root/workbuddy-bridge`） | 它本身就是零依赖 Node 的 OpenAI 兼容网关，和宿主无关。Pi 与它同在容器内，走 `127.0.0.1` 即可 |
| Operit ToolPkg（Compose 面板 + 15 工具 + 发消息前钩子） | **重写为 Pi 扩展**（`extensions/workbuddy/`） | Compose DSL、`Tools.Net.http`、`Tools.System.terminal`、`getEnv` 都是 Operit 宿主 API，Pi 里没有 |

## 架构

```
Pi  ──(workbuddy-cn / workbuddy-global provider, OpenAI 兼容)──┐
 │                                                            │
 ├──(wb_* 工具, 15 个)────────────────────────────────────────┤
 │                                                            ▼
 └──(/wb 命令 + 面板)──────────────────────────────►  http://127.0.0.1:8787
                                                     /cn|global/v1/*
                                                     /admin/*
                                                           │
                                                     server.mjs（原样）
                                                           │
                                                     WorkBuddy 上游
```

Pi 侧三件事：

**1. provider（替代原项目的「同步模型配置」）**

两层，运行时一层管「马上能用」，磁盘一层管「以后一直在」：

| 层 | 位置 | 生效范围 |
| --- | --- | --- |
| 运行时注册 | `pi.registerProvider()` | 当前这次 Pi 运行（登录/换号/`/wb sync` 后立即刷新） |
| 磁盘配置 | `<agent-dir>/models.json`（默认 `~/.pi/agent/models.json`） | 所有新会话，不依赖扩展是否加载 |

两个 provider：

| provider | baseUrl | 说明 |
| --- | --- | --- |
| `workbuddy-cn` | `http://127.0.0.1:8787/cn/v1` | 国内版 |
| `workbuddy-global` | `http://127.0.0.1:8787/global/v1` | 国际版 |

写 `models.json` 的规则（`extensions/workbuddy/pi-config.ts`）：

- 只增改 `workbuddy-cn` / `workbuddy-global` 两个键，**其它 provider 原样保留**；
- 覆盖前备份成 `models.json.bak.<时间戳>`；
- 文件被改坏（JSON 解析失败）就报错并放弃写入，绝不重建整份配置；
- 走 `withFileMutationQueue`，与内置 `edit`/`write` 共用同一把文件锁。

启动顺序：`models.json` 里已有该 provider 就以它为准（不再动态注册）；没有就用服务端磁盘缓存建一份并落盘，做到**装完即用、重启仍在**。

在 `/model` 里选 `WorkBuddy 国内版 / 国际版` 下的模型即可对话——工具调用（`tools` 字段）由反代服务原样转发给上游，实测可用。

**2. 15 个 `wb_*` 工具**（名字与 Operit 版完全一致，见下表）

**3. `/wb` 命令与面板**（替代原项目的侧边栏 Compose 面板）

面板是 Pi 的 `EntryRenderer`：常驻在会话里、可回看，**不进 LLM 上下文**（等价于原项目面板「只给人看」的定位）。

## 安装

```bash
cd /root/projects/default/pi-connect-workbuddy
bash install.sh                # 或 bash install.sh --no-start
```

脚本做三件事，全部幂等：

1. 把 `bridge/` 下的服务文件同步到 `$WORKBUDDY_BRIDGE_DIR`（默认 `/root/workbuddy-bridge`）。**只覆盖服务文件**，`config.json`、`creds/`、日志一律不动；旧文件不同名备份。
2. 软链扩展：`~/.pi/agent/extensions/workbuddy → extensions/workbuddy`。
3. 调 `start_all.sh` 拉起接入服务与守护进程，再打印状态。

也可以作为 Pi 包安装：

```bash
pi install /root/projects/default/pi-connect-workbuddy
```

装完重启 Pi（或 `/reload`），然后：

```
/wb              面板：服务状态、双区域账号 / 积分 / 活动 / 模型数
/wb login cn     发起登录：链接自动进剪贴板并唤起浏览器，最多等 3 分钟
/model           选 WorkBuddy 国内版 / 国际版 下的模型
```

## 工具对照（Operit 15 个 → Pi 15 个）

| 工具 | 作用 | 移植差异 |
| --- | --- | --- |
| `wb_status` | 服务状态 + 双区域登录态 | — |
| `wb_accounts` | 列出已保存账号（不含令牌） | — |
| `wb_account_use` | 切换当前账号 | 切换后自动重注册 provider |
| `wb_account_remove` | 删除账号 | 先弹确认框（`ctx.ui.confirm`） |
| `wb_login` | 发起登录，返回授权链接 | 链接写入**手机**剪贴板（走设备桥） |
| `wb_login_poll` | 查询登录会话 | 成功后自动重注册 provider |
| `wb_models` | 模型清单（上下文 / 倍率 / 活动） | — |
| `wb_chat` | 直接调模型完成一次对话 | — |
| `wb_credits` | 剩余积分（只读） | — |
| `wb_activity` | 限时活动：赛季、剩余天数、奖励 | 额外输出介绍 / 规则 / 领取入口 |
| `wb_checkin` | 手动领取每日奖励，`all` 批量 | — |
| `wb_service` | status / start / stop / restart | stop、restart 先弹确认框 |
| `wb_copy` | 写系统剪贴板 | 走设备桥 `POST /app/clipboard`；**桥 v3 已无此端点**，此机返回「剪贴板不可用」（见「已知限制」） |
| `wb_open` | 用系统浏览器开链接 | 三级降级：`/app/open`（v2）→ `/app/browser/open`（v3）→ shizuku（uid=0）`am start -a VIEW`。实测本机由第三条打通 |
| `wb_sync_config` | 把模型清单同步成宿主模型配置 | **语义改为**拉上游目录 → 运行时注册 + 写入 `models.json`（同时替换 `workbuddy-cn/global` 两个键，其它 provider 不动） |

## 命令

| 命令 | 作用 |
|---|---|
| `/wb` / `/wb status` | 面板（服务 + 双区域账号 / 积分 / 活动 / 模型数） |
| `/wb models [cn\|global]` | 模型清单 |
| `/wb accounts` · `/wb credits` · `/wb activity` | 账号 / 积分 / 活动 |
| `/wb login [cn\|global]` | 发起登录并等待授权（3 分钟） |
| `/wb checkin [cn\|global] [all]` | 领取当日奖励 |
| `/wb service status\|start\|stop\|restart` | 服务与守护进程（stop/restart 需确认） |
| `/wb sync [cn\|global]` | 拉上游目录并重注册 provider |
| `/wb use <cn\|global> <账号ID>` · `/wb rm <region> <ID>` | 切换 / 删除账号 |
| `/wb open [url]` | 用手机浏览器打开（默认打开上游项目主页） |

## 保活

原项目四层保护，Pi 侧一一对应：

| 层 | 原实现 | Pi 实现 |
| --- | --- | --- |
| 发消息前检查 | `before_send_to_model` 钩子探测 `/admin/hook-ping` | `before_provider_request` 钩子探测 `/healthz`（缓存 10 秒，拉起尝试 30 秒最多一次） |
| 每分钟巡检 | `watchdog.sh` | 原样沿用，同一份脚本 |
| 面板手动控制 | 面板按钮 | `/wb service start\|stop\|restart`、`wb_service` 工具 |
| 进面板自检 | 面板打开时检测 | `session_start` 时检测并拉起，同时重同步 provider |

进程管理规则照抄原项目（这套规则是被真实误杀事故换来的）：

- 每个服务只用自己 pidfile 里的 PID（`bridge.pid` / `watchdog.pid`）；
- 发信号前做归属校验：PID 存在且 `/proc/<pid>/cmdline` 含本服务目录下的绝对路径；
- 校验不过只清 pidfile，不发任何信号；
- **绝不用 `pkill` / `pgrep` 按进程名批量匹配**——那会命中其他目录的同名进程。

## 配置

服务端 `config.json`（`/root/workbuddy-bridge/config.json`，首次启动自动生成）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `port` | `8787` | 监听端口，扩展按它推导 baseUrl |
| `apiKey` | 随机 | 扩展自动读取；`/{region}/v1/*` 需要 `Authorization: Bearer` |
| `region` | `cn` | 默认区域 |
| `autoFallbackOnRateLimit` | `false` | 命中限流是否自动换付费变体重试（见「已知限制」） |
| `piMaxTokens` | `8192` | **移植新增**：写进 Pi 模型定义的输出上限（上游对 `max_tokens` 挑剔，给保守值） |
| `piReasoningModels` | `[]` | **移植新增**：强制标记为推理模型的 id 列表。默认只认名字里带 `think` / `reason` / `-r1` 的 |

扩展认得的环境变量：

| 变量 | 作用 |
|---|---|
| `WORKBUDDY_BRIDGE_URL` | 覆盖 baseUrl（默认由 `config.json` 的 port 推导） |
| `WORKBUDDY_BRIDGE_DIR` | 覆盖服务目录（默认 `/root/workbuddy-bridge`） |
| `WORKBUDDY_BRIDGE_KEY` | 覆盖 apiKey（默认读 `config.json`） |
| `WORKBUDDY_MAX_TOKENS` | 覆盖模型输出上限 |

## 测试

不需要 WorkBuddy 账号即可验证整条链路：

```bash
# 1. 假 bridge（无上游、无密钥），监听 8899
node tests/stub.mjs &

# 2. 接线冒烟：工具、命令、provider 注册、refreshModels
WORKBUDDY_BRIDGE_URL=http://127.0.0.1:8899 WORKBUDDY_BRIDGE_KEY=stub-key-123456 \
  node tests/harness.mjs

# 3. 真 Pi 端到端：provider 注册 + 流式对话 + 工具调用回环
WORKBUDDY_BRIDGE_URL=http://127.0.0.1:8899 WORKBUDDY_BRIDGE_KEY=stub-key-123456 \
  pi --list-models workbuddy
WORKBUDDY_BRIDGE_URL=http://127.0.0.1:8899 WORKBUDDY_BRIDGE_KEY=stub-key-123456 \
  pi -p --no-session --provider workbuddy-cn --model deepseek-v4.1-flash --tools wb_status "CALL:wb_status"
```

`CALL:<工具名>` 是 stub 的工具调用演练约定：它回一个同名 `tool_call`，用来确认 Pi 的工具声明穿过 provider 没丢。

## 与原项目的差异 / 未移植

| 原项目 | 移植后 | 原因 |
| --- | --- | --- |
| 侧边栏 Compose DSL 面板（PrimaryTabRow、卡片、折叠、进度条） | `/wb` 命令 + `EntryRenderer` 文本面板 | Pi 没有 Compose DSL；`ctx.ui.custom()` 自绘能做同等形态，但优先保证工具与 provider 可用（见「后续可做」） |
| 「同步到配置」写入 Operit 的 `list_model_configs` / `create_model_config` | 注册 Pi provider | Pi 里不存在 Operit 模型配置概念 |
| 「全部领取」按钮二次确认 | `wb_checkin(all)` + 命令确认 | 工具内不再叠加确认，避免 Agent 调用时被阻断（`ctx.ui.confirm` 在无 UI 模式会被跳过） |
| Android Java 直调（ClipData / Intent） | pi-android 设备桥 | Pi 跑在容器 Linux，无 App Java 运行时 |
| `hook.log` 里记录钩子探测 | 不记录 | Pi 侧钩子走的是 `before_provider_request`，探测开销约 1 ms，不落日志以免污染会话目录 |


## 通知通道（notify-wxpusher）

**为什么不用 ntfy**：这台 OPPO(ColorOS) 上 ntfy App 建立不了长连接 —— 实测
`/proc/net/tcp6` 里没有任何属于 `io.heckel.ntfy`(uid 10019) 的 443 连接，
订阅的 `instant=0`（轮询模式，PollWorker 间隔 1 小时），消息只在打开 App 时补拉。
Doze 白名单、`RUN_ANY_IN_BACKGROUND=allow`、`am set-standby-bucket` 全试过，无效。
系统直发 `cmd notification post` 也被 ROM 吞掉（`warning: could not find notification after enqueueing`）。

**WxPusher 方案**（配置文件 `~/.pi/agent/wxpusher.json`）：

```json
{ "appToken": "AT_xxx", "uids": ["UID_xxx"], "enabled": true }
```

- `agent_end` 事件 → 每轮跑完推一条（带最后回复摘要，截 300 字）
- `/notify-wx [文字]` 手动测试，同时报订阅人数
- **关键坑**：WxPusher 返回 `code:1000` 只代表「接口处理成功」，真实投递看 `data[].code`。
  `1001` = 该 UID 未订阅应用。实现里逐条校验，不复用外层码。

## 索引（pi-context-engine）

**`indexer.ignore` 不是 glob，是按段名精确匹配**（`pipeline.ts:176` 的 `ignoreSet.has(seg)`）。
写 `account_pool_pi/**` 这种完全无效。`.cceignore` 支持 pattern，但 `pi -p` 下
`ctx.cwd` 与 `process.cwd()` 不一致，实测也排除不干净。

**唯一可靠做法**：把噪音目录物理移出项目树再建索引。
`scripts/reindex-clean.sh` 一条命令完成（移走 → 建 → 移回）。

embedding 模型必须手工灌（HF 在本机不可达）：`scripts/install-embedding-model.sh`。


## 灵活工具（pi-cache-stack）

这台 Pi 装了 20+ 个包、3 个 MCP 服务器共 173 个工具。全塞进 system prompt 是 152.8KB/请求。
用 `pi-cache-stack` 把工具变成按需激活：实测 active 18 个、**请求体 10.4KB（7%）**。

配置 `~/.pi/agent/cache-stack.json`：

- `lazyTools.alwaysActive`：常驻工具（基础 7 个 + `wb_*` 常用 + `context_search` + `memory_*` + `lazy`）
- 其余 251 个工具（含全部 `mcp__*`）进 inactive，靠 `lazy({search:"..."})` 检索、`lazy({activate:[...]})` 激活
- `toolOutput`：bash/read/grep/find/ls/android_shizuku 超 24KB 自动截断，完整输出留文件

**副作用**：激活/移除工具会走官方 fallback，可能重建 system prompt、掉 provider prefix-cache。
省的是请求体，不是保证缓存命中。MCP 工具被踢出 active 后，用前需先 `lazy` 激活。

## pi-compound 补丁（`scripts/patch-compound.sh`）

`pi update` 会覆盖 `node_modules` 里的源码，下面 5 处补丁全部丢失。跑一次脚本恢复（幂等）：

```bash
bash scripts/patch-compound.sh --check   # 只看状态
bash scripts/patch-compound.sh           # 重放
```

| # | 补丁 | 解决什么 |
| --- | --- | --- |
| 1 | `parseJsonLoose` + `salvageTruncatedJson` | 上游只去 ` ```json ` 围栏就 `JSON.parse`；模型带前言或被输出上限截断时报 `Unexpected end of JSON input` |
| 2 | 两处 `complete()` 加 `maxTokens: 8192` | 不设上限时输出被静默截断，JSON 不完整 |
| 3 | `MAX_TRANSCRIPT_CHARS` 400k → 120k | 40 万字符≈10 万 token，对 16k 输出模型是纯浪费 |
| 4 | `resolveGateModel` 跟随 stage1 模型 | 上游硬编码 `anthropic/claude-opus-4-5`；本机无该凭据，`find()` 仍能找到模型 → 实际调用返回 `stopReason=error`、`blocks=[]`、`usage=0` → 空响应 → 同一句 JSON 解析错 |
| 5 | stage2 失败时落盘 `.log/stage2-raw-*.txt` | 诊断：记录 `stopReason` / `blocks` / `usage` / 完整 `responseText`。**这条是定位第 4 条的关键** |

补丁 4 的诊断结论（实测）：

```
stopReason=error
blocks=[]
usage={input:0, output:0, totalTokens:0}
```

0 token 说明请求根本没成功，不是解析问题。修完后 stage2 正常工作：stage1 5 条候选 → gate 批准 2 条、驳回 3 条。

同样机制的补丁还有一个：`contrarian` 的 `getPiInvocation`（SDK host 下会 spawn 错入口，导致工具静默返回空）。

## 本机插件盘点（2026-12-08）

17 个包，925MB（2026-12-08 卸载 pi-superagent 与 pi-smart-compact 后）（其中 onnxruntime 288M + transformers 144M 是本地 embedding 模型）。
每次请求的工具声明：**10.4KB / 152.8KB（7%）**，靠 `pi-cache-stack` 做按需激活。

### 基础设施

| 插件 | 版本 | 体积 | 作用 |
|---|---|---|---|
| `pi-kit-permissions` (vendor) | 0.5.0 | 128K | 工具护栏；只剩 24 条删除类规则 |
| `pi-farm` (vendor) | 0.86.13 | — | `pp` 多会话 + tmux 常驻 |
| `pi-mcp-adapter` | 7.0.1 | 5.4M | 3 个 MCP 服务器（frida/jshook/devtools，173 工具） |
| `rpiv-i18n` | 2.16.0 | 75K | 中文化 |
| `rpiv-ask-user-question` | 2.16.0 | 504K | `ask_user_question` |

### 代码与上下文

| 插件 | 版本 | 体积 | 作用 | 实测状态 |
|---|---|---|---|---|
| `pi-lens` | 4.5.3 | 31M | LSP / ast-grep / 诊断 | ✅ 30天 36 次 |
| `pi-context-engine` | 0.15.0 | 18M+148M | 语义索引（1524 chunks） | ✅ 98% token 节省 |
| `pi-context-view` | 0.9.1 | 770K | `/context usage` | ✅ |
| ~~`pi-smart-compact`~~ | ~~10.9.0~~ | ~~3.1M~~ | 可回滚压缩 | ❌ 已卸载（2026-12-08，未验证效果且与 context-engine 重叠） |
| `pi-compound` | 0.1.0 | 143K | 历史会话 → 偏好文档 | ✅ 5 处补丁 |
| `pi-memory` | 0.4.2 | 127K | 长期记忆 + qmd | ✅ 23 次 |

### 执行与并行

| 插件 | 版本 | 体积 | 作用 | 实测状态 |
|---|---|---|---|---|
| `pi-background-tasks` | 2.6.10 | 6.5M | `bg_run` + **`fusion_*` 五模型融合推理** | ✅ bg_run 50 次；fusion 历来 0 次 |
| `pi-btw` | 0.9.0 | 434K | `/btw` 旁支对话 | ⚠️ 未用过 |
| ~~`pi-superagent`~~ (vendor) | ~~0.1.0~~ | ~~1.6M~~ | GitHub issue → PR | ❌ 已卸载（从未使用；源码保留在 vendor/） |
| `pi-agent-browser-native` | 0.9.62 | 601K | 浏览器自动化 | ✅ 52 次 |

### 自我改进

| 插件 | 版本 | 体积 | 作用 | 实测状态 |
|---|---|---|---|---|
| `pi-cache-stack` | 0.5.2 | 88K | 按需工具（18 常驻 / 249 懒加载） | ✅ 请求体 152.8→10.4KB |
| `pi-contrarian` | 0.1.26 | 172K | 第二意见 | ✅ 已打补丁 |
| `pi-stuck-helper` | 1.0.0 | 42K | 死循环自检（纯技能） | ✅ 被动 |
| `pi-selfskills` | 0.3.6 | 130K | `skill_manage` | ✅ 5 次 |

### 装了但零调用（30 天）

`fusion_reason` / `fusion_investigate` / `fusion_validate` / `bg_delegate` / `subagent_spawn` / `todo` / `schedule`

`fusion_*` 是这套里最被浪费的能力：五模型并行推理 + evaluator 评审 + merger 合成，
不是换模型，是把同一问题的多个答案交叉验证。难问题（架构决策、疑难 bug、要交叉验证的结论）应该用它。

### 两处补丁（升级即失效）

| 包 | 补丁 | 症状 | 恢复 |
|---|---|---|---|
| `pi-compound` | 5 处 | `Unexpected end of JSON input` | `bash scripts/patch-compound.sh` |
| `pi-contrarian` | `getPiInvocation` | 工具静默返回空 | 手动改（未脚本化） |
## 已知限制

- **积分与免费档**：`x0.00` 的模型（如 `hy4flash-free`）不扣积分、额度用完前可一直用；付费模型在积分为 0 时直接失败。所以记得至少保留一个 `x0.00` 模型当兜底。
- **依赖 WorkBuddy 客户端接口，非官方开放 API**。上游一改就可能失效；`bridge/` 里保留的是上游仓库 `90739a4` 版本（4.9.4）。
- **登录授权链接是人工的**：`/wb login` 会等 3 分钟，超时需重试。WorkBuddy 没有非交互授权。
- **上游限流按「线路」算，不按模型 ID**（`code 6004`）：免费档 `x0.00` 指不扣积分，不等于不限量；付费变体与免费档共享额度，换变体绕不过去，只能换线路。命中后服务会在错误里附重置时间与同区域免费替代模型。
- 一个 provider 内的模型共享同一套定义；上下文长度按各模型自己的 `contextWindow` 写入，换到窗口小的模型时不会自动降。
- 图片输入：模型定义统一声明 `input: ["text"]`。上游是否吃图片未验证，故不声明，避免 Pi 发出上游不认的内容。
- 推理模型识别是启发式（`think` / `reason` / `-r1`），可用 `piReasoningModels` 覆盖。
- 令牌以明文存在 `/root/workbuddy-bridge/creds/`：容器里任何能读该目录的进程都能拿走它。
- 签到守护 `checkin_daily.sh` 未随本项目分发（上游仓库里也没有），`start_all.sh` 会跳过它；需要每日自动签到时用 `wb_checkin(all)` 加系统定时任务。

## 后续可做

1. `ctx.ui.custom()` 全屏面板，还原原项目的双区域 Tab + 卡片 + 折叠模型列表 + 领取按钮（参考 `~/.pi/agent/extensions/account-pool/ui.ts` 的写法）。
2. `--login` 命令行模式：`node server.mjs --login cn` 已在服务端支持，可在 Pi 侧做成 `/wb login --cli` 免浏览器流程。
3. 把 `activities.json` / `promotions.json` 的维护做成 `/wb activity --edit`。

## 许可证

MIT。原始版权 Copyright (c) 2026 LaoDing（dingminhua/dsh-connect-workbuddy），Operit 移植版权 Copyright (c) 2026 gukangran2026-source，本 Pi 移植沿用同一许可。完整声明见 [LICENSE](LICENSE)。

另请阅读原项目的免责声明：本项目只是把使用者**本人合法持有的 WorkBuddy 账号**在本机接入 Pi，不提供、不代理、不转售任何账号或额度，不修改也不绕过上游鉴权与计费逻辑。
