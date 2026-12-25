# dsh-chatglm-chat

把智谱清言 ChatGLM 网页版（<https://chatglm.cn/>）接进 DeepSeek Harness。它在 DSH 里注册两个工具：`chatglm_chat` 用来提问、读文件结构和取回正文，`chatglm_status` 用来检查专用 Chrome 的 CDP 连接并只读回当前模型与思考强度。

它和本仓库里的 `dsh-qwen-ai-chat` 同属网页版驱动：不调用开放平台 API、不需要 API Key、没有 npm 外部依赖。插件通过 Chrome DevTools Protocol 操作自己的一份专用 Chrome 配置目录，不是读取日常浏览器的 Cookie，也不是官方 API SDK。

## 能力与边界

- **访客文字对话与登录要求**：访客身份已真实完成过普通问答、文件注入和 80,000 码元边界输入。访客额度、登录状态、所选模型/档位是否可用由平台控制；平台可弹出扫码或手机号登录层，此时插件快速返回 `error_code: LOGIN_REQUIRED`，不改用其他模型、不绕过登录。需要继续使用时可在共享的专用窗口手动登录。
- **可选模型与思考强度**：通过和网页菜单相同的点击路径选择 `GLM-5.3-Flash`（`glm-5.3-flash`）或 `GLM-5.3`（`glm-5.3`），思考强度可选 `low`（快速）、`high`（深度，处理复杂任务）、`max`（极致，全力推理、耗时更长）。选择只影响新提问并在提交前从按钮读回实际值；不是开放 API 的参数透传，也没有保证不同档位的速度、额度或答案风格。
- **文件正文注入，不是上传附件**：`files` 里的文件由插件在本地读成 UTF-8 纯文本，按文件路径加分隔块后拼进同一条消息。实测网页访客点击上传会要求登录，所以没有走平台附件接口。
- **整条消息上限 80,000 个 UTF-16 码元**：prompt、插件加的文件说明、文件正文和包装标记全部计入，按 JavaScript 字符串 `.length` 计算。超出在本地报错且不提交，不截断。汉字通常占 1 个码元，基本平面 Emoji 占 2 个；大量 Emoji 或组合字符时能装的字符数更少。文件按原始文本长度计入，而不是按磁盘 UTF-8 字节数。
- **只给正文**：只读最后一条可见的 assistant 回答；无论思考强度选哪档，思考过程、网页搜索过程、搜索来源域名标签和复制按钮都不写进 `answer`，也不写进正文快照。
- **新提问不继承上下文**：每次不带 `job_id` 的新提问都导航到首页开新对话，上一轮网页上下文不会带过来。需要多轮信息时把必要上文写进本次 `prompt`，或续取同一个后台任务。
- **后台续取与正文快照**：单次等待预算耗尽时返回 `status: generating` 与 `job_id`，原收集进程留在后台继续等待同一条回答；可见正文边生成边原子保存到磁盘。`generating` 不是失败，也不是上游截断。详细规则见下文。
- **没有 token usage**：实际观察到的 ChatGLM 网页流结束帧只有正文元数据，没有输入/输出 token 统计，因此工具不提供 `usage`，也不把网页的思考文字当作独立输出。`reasoning_effort` 只是界面档位，不是 token 预算或用量。

### 实测范围和未验证项

真实联调覆盖了访客普通问答、CRLF 纯文本文件注入并读到末行唯一标记、以及经插件子进程协议发送恰好 80,000 码元的单轮消息。80,000 是**插件本地输入上限**，不是宣称的模型上下文窗口，也不是 token 数。

2026-12-24 增加模型/思考强度选项时的真实验证：页面加载的 `GET /chatglm/agent-api/operation/detail?tag=available_models_v2` 返回 `agent_model` 两个模型和各三档思考强度；对真实 ChatGLM 页面用新 bridge 反复切换，模型按钮、本地持久状态和 `chatglm_status` 均正确读回两个模型与 `low/high/max` 三个档位，并验证了单改模型、单改档位、两者同改、菜单收合及未指定时保持现值。随后该专用访客窗口在继续发送时弹出扫码/手机号登录层（此前已进行多轮测试请求），因此**没有完成带新组合答案的真机端到端请求**；真实 Node CLI 用 `GLM-5.3` + `极致` 提交时实际读回并返回 `model=glm-5.3, reasoning_effort=max`，约 5 秒内收到 `LOGIN_REQUIRED` 而没有空等预算。请求体字段 `selected_model` / `reasoning_effort` 的取值来自官方页面配置与实际前端发送代码；不把界面切换成功或登录失败改写成已回答。离线测试覆盖真实选项到 `generating`/`completed`/`failed` 的字段透传。

智谱官方开放平台文档标称 GLM-5.3-Flash 有 1M token 上下文、最高 128K 输出；那是开放平台模型规格，不等于本网页端插件的实测能力。这里没有验证百万 token 上下文、长文摘要策略、长对话继承或网页端截断策略。没有实测登录后的附件上传，也没有声称超过 80,000 码元的输入可以经本插件提交。

## 安装与启用

本包是 `dsh-chat-all` 仓的子包，已经由聚合壳的 `chat-chatglm` 行接线。需要 Node.js 22 或更新版本，以及本机 Chrome。

```sh
# 在 dsh-chat-all 根目录：建 workspace 链接（新机器或别的机器上首次安装时执行）
pnpm install
```

整包方式（推荐，本机 desktop profile 已是这种）：profile 的 `dependencies` 有 `dsh-chat-all`，`dsh.profile.bundles` 含 `dsh-chat-all`。聚合壳的 `cordis.patch.yml` 含一行 `id: chat-chatglm`、`name: dsh-chatglm-chat`，默认 `enabled: true`；在对应 profile 的 `cordis.patch.yml` 里写同 id 的覆盖项可以调整或停用。修改 `aggregate.json` 后要在仓库根跑 `pnpm run aggregate`，不要手改生成的 patch。

只装这一包时，在仓库根先 `pnpm install`，然后按 DSH 的常规插件方式把 `packages/dsh-chatglm-chat` link 进 profile，并在 `dsh.profile.bundles` 加入 `dsh-chatglm-chat`。单独挂载的 id 是包名 `dsh-chatglm-chat`，与聚合壳的 `chat-chatglm` 区分。不要在同一个 profile 同时启用整包聚合行和单独挂载行，否则会在同一工具注册表里重复注册。

本机已在 `C:/Users/Administrator/.dsh/profiles/desktop/package.json` 的 dependencies 加入 `dsh-chatglm-chat` 的本地 link，并在该 profile 的 `node_modules` 下链接子包。DSH 当前正在运行的进程只在启动时装配插件，**需要重启 DSH** 后新工具才会进入工具表；插件文件、聚合配置和 profile 接线本身已经写入。

### 桌面快捷方式

`extras/dsh-chat-shortcuts/Install-ChatShortcuts.ps1` 已包含「智谱清言」项，和插件共用：

- 目标 Chrome：`C:/Program Files/Google/Chrome/Application/chrome.exe`（脚本通常自动探测，可用 `-ChromeExe` 指定）
- 专用配置目录：`%LOCALAPPDATA%/dsh/chrome-profile-chatglm`
- 远程调试端口：`9340`
- 官网图标：`icons/chatglm.ico`，源为 `https://chatglm.cn/favicon.ico`，并转换成含 16/24/32/48px 的 Windows ICO。

该脚本已在本机运行并生成桌面 `智谱清言.lnk`。双击打开的是 `--app=https://chatglm.cn/` 独立窗口；若该专用 Chrome 已经带着同一个调试端口运行，快捷方式不会再拉起第二个实例。插件只连接这一个专用 profile，不接管用户日常 Chrome。需要在网页里登录历史、附件等功能时，可在这个独立窗口自行登录；插件的访客文字对话不依赖登录。

## 配置

默认值定义在 `lib/index.js` 的 `DEFAULTS`，聚合仓的默认值在 `aggregate.json`；两边由生成器保持同步。

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 为 `false` 时 `apply` 直接返回，两个工具都不注册。 |
| `cdpPort` | `9340` | 专用 Chrome 的 CDP 端口；与桌面快捷方式一致，避开其余 chat 的 9225、9333、9335–9339。 |
| `chromeExe` | `C:/Program Files/Google/Chrome/Application/chrome.exe` | 专用 Chrome 主程序路径，装在别处要改。 |
| `profileDir` | 空串 | 空串表示 `%LOCALAPPDATA%/dsh/chrome-profile-chatglm`；也可配一个独立目录。 |
| `homeUrl` | `https://chatglm.cn/` | 新提问导航的首页；也是 `--app` 打开的地址。 |
| `timeoutMs` | `180000` | 一次调用的单次等待预算（毫秒），不是模型最大生成时间；长回答可按需给 `300000`。 |
| `model` | 空串 | 新提问默认模型。可填接口值 `glm-5.3-flash`、`glm-5.3`，也接受显示名与 `flash` 简写；`resolveConfig` 规范化为接口值。空串表示沿用专用窗口页面当前选择。 |
| `reasoningEffort` | 空串 | 新提问默认思考强度。`low`（快速）、`high`（深度）、`max`（极致），也接受中文显示名，规范化为接口值。空串表示沿用页面当前选择。 |
| `autoLaunch` | `true` | CDP 不通时是否由插件拉起专用 Chrome。`chatglm_status` 本身不会拉起。 |
| `appMode` | `true` | 自动启动时使用 `--app=<homeUrl>` 无地址栏独立窗口。 |
| `saveDir` | `~/.dsh/chatglm-chat/checkpoints` | 正文快照目录；聚合清单没有列出它，需要改时写成显式配置。 |

变量不要写进源码；端口、Chrome 路径、profile、新提问首页及默认模型/档位都走配置。无效或非正数的数值字段回落到默认值，字符串去首尾空白；不认识的模型或思考强度在配置解析时直接抛错，不悄悄改成默认模型。专用窗口的页面选择保存在其 `localStorage`（实际观察到 `selected_model` 与 `general_think_mode`），所以显式切换会像手动操作一样影响之后未指定该维度的调用；要让每次调用稳定使用一个组合，就在配置或每次参数里显式指定。

## 工具 `chatglm_chat`

参数对象 `additionalProperties: false`，所有字段都可省略，但实际必须提供要执行的动作之一。

| 参数 | 类型 | 说明 |
|---|---|---|
| `prompt` | string | 新问题或指令。不能为空或纯空白；与 `files` 一起提交新问题。 |
| `files` | string[] | 可选的绝对文件路径列表。每项必须是存在的普通文件并可按 UTF-8 读成文本；相对路径、不存在路径、目录会被拒绝。 |
| `model` | string | 可选。`glm-5.3-flash`（或 `GLM-5.3-Flash`、`flash`）／`glm-5.3`（或 `GLM-5.3`）。不传用配置 `model`；配置空则沿用页面当前。只对本次新提问有效，显式切换保留在专用窗口。 |
| `reasoning_effort` | string | 可选。`low`／`high`／`max`，也接受 `快速`／`深度`／`极致`。不传用配置 `reasoningEffort`；配置空则沿用页面当前。不是 OpenAI 兼容接口字段，也不影响已完成或后台收集中的任务。 |
| `timeout_ms` | number | 本次调用愿意等多久，默认 `timeoutMs`。不是生成上限；续取时同样生效，例如 `60000`。 |
| `job_id` | string | 只续取或领取原任务，不提交新问题；不能与 `prompt`、`files`、`model` 或 `reasoning_effort` 同时用。模型/档位只在提问时选定，续取期间不能中途更换后台任务。 |
| `cancel_job_id` | string | 显式取消一个后台任务并停止原生成；不能与 `prompt`、`job_id`、`model` 或 `reasoning_effort` 同时用。仅在用户明确不需要该回答时使用，不用来把超时当重试。 |

一次只能有一个在途任务。后台任务未取走结果时再发新 `prompt` 会被拒绝，并返回原任务的 `job_id` 和最新进度，不会覆盖原回答。不要在失败后只发「继续」：新的不带 `job_id` 的调用是新对话，没有原上下文。

### 输出状态

`ok: true` 且 `status` 为以下之一：

- **`completed`**：只有这时才有完整 `answer`。另带 `seconds`、`truncated`（只表示上游确认截断；正常完整结果或等待预算到期都不是截断）、以及有文件时的 `files`、`injected_bytes`、`message_chars`，还有提交前从页面按钮读回的 `model`、`model_name`、`reasoning_effort`、`reasoning_effort_name`。有快照时带 `saved_path`、`saved_chars`，此时 Markdown 是最终全文备份。
- **`generating`**：原任务仍在后台生成。带 `job_id`、`waited_ms`、`partial_chars` 与本任务已应用的 `model`、`model_name`、`reasoning_effort`、`reasoning_effort_name`；看到可见正文时带 `saved_path`、`saved_chars`，写盘出错可能带 `save_error`。不带 `answer` 字段，因为半截文字不是最终答案。下次用 `{ job_id, timeout_ms }` 领取；已完成会立即返回完整结果，未完成则继续等待这次预算，可重复到完成。
- **`cancelled`**：只有显式 `cancel_job_id` 才得到，原收集进程被停止，该任务的内存进度与磁盘快照被丢弃。

`ok: false`、`status: failed` 时带 `error`，并按可得字段带 `job_id`、`error_code`、`request_id`、`saved_path`、`saved_chars`、`partial_chars`；若失败发生在模型/档位已选定并提交之后，也带实际那四个模型/档位字段（提交前校验失败则没有实际应用值）。返回的模型/档位是页面读回值，不是把请求参数原样抄回；未知页面标签如实保留，不冒充其他模型。失败保留最后一个成功落盘的快照；它不是完整回答，也不是上游确认截断。错误元数据不会把已有的完整 Markdown 备份覆盖成更短草稿。

稳定判定不是「页面出现第一段文字就返回」：正文必须在 `settleMs` 内稳定，且生成按钮不再显示、没有已知在途回答流；只要按钮说仍在生成或 CDP 网络流仍在途，稳定计时清零。按钮判据不可用时由对 `POST /chatglm/agent-api/chat/stream` 的在途跟踪兜底。这样思考阶段、搜索阶段、分段输出或刚停顿就被误判为完整的风险由测试覆盖。

### 文件注入的实际格式

每个文件读为 UTF-8 文本，CRLF 规范为 LF，再包装成以 `===== 文件：<路径> =====` 标出的块，块之间有换行分隔。整个消息去除或规范化换行后按 UTF-16 `.length` 计算；`injected_bytes` 是原始读取文本的 UTF-8 字节数，`message_chars` 是规范化后实际发送整条消息的码元数。输入框接收后还核对 `textarea.value.length === message.length`，不一致就报错不提交，防止网页输入被静默截断。

`files` 只读纯文本。图片、扫描件、PDF、Word、表格或压缩包需要先由其他工具提取成 UTF-8 文本；插件不做 OCR、二进制解析、编码猜测或服务器摘要。读入的是整份文件内容，受总长 80,000 码元硬限；文件太大时请在调用前自己节选或转换。真实联调只证明一个 CRLF 小文件注入后模型读到了末行唯一标记，不代表任意大文件都会得到完整理解。

### 流失败、限流与登录要求

错误分层处理，都会尽量给出站点或页面给出的原因：

1. HTTP 状态码 `>= 400`：解析 JSON、嵌套 `error` 对象、纯文本或 HTML 错误页，保留业务码、说明、HTTP 状态和 RequestId。例：HTTP 429 的 `{ code: 10061, message: 请求过于频繁，请稍后再试 }` 会呈报为可读失败，带 `error_code: "10061"`。
2. HTTP 200 的 SSE 流里带非空 `last_error`：按失败报告业务码或说明；空对象 `{}` 不算错误，回答正文偶然出现 `last_error` 字样也不会误判。
3. CDP 网络流中断：`Network.loadingFailed` 被记录为 `STREAM_INTERRUPTED`，等待循环立刻把最后可见正文落盘并失败，不会把网络断流伪装成 completed。

4. 页面要求登录：当已有或提交后出现可见的扫码/手机号登录层（`.login-container` / `.login-box`，含「微信扫码登录」或「手机号登录」），`ask` 在预检或等待循环中快速失败为 `error_code: "LOGIN_REQUIRED"`，提示在专用窗口手动登录后重试。已选模型后发生的登录失败保留实际模型/档位字段，中断快照并保留已落盘正文，不把它当网络断流或限流；尚未提交成功，不要发「继续」当原任务续写。

带 `error_code` 的输出不自动重试。HTTP 429 或业务码 `10061` 是上游给出的限流/拒绝信号，不是插件因 80,000 上限拒收或模型档位失败；本地超限错误与非法模型/档位错误都没有 HTTP 状态，也不会提交到网页。已有真实联调多次成功，没有实际触发 429，HTTP、SSE、断流分支由离线测试覆盖；`LOGIN_REQUIRED` 已由真实新版 bridge 与真实 CLI 子进程触发，并由离线测试固定。网页以后改写错误格式时仍保留通用错误路径。

## 后台任务与断点快照

`chatglm_chat` 的工具进程只负责一次等待。若首次 `timeout_ms` 到期：

1. 原 CLI 子进程不退出、不重发，继续挂在同一 CDP 回答流上；插件把它登记为 `chatglm-<uuid>` 后台任务，立即返回 `generating` 事件及 `job_id`。
2. 子进程随后周期性上报新进度，同任务的后续 `generating` 上报会写回任务最新进度，不会把第一次的旧 `partial_chars` 当现状。`job_id` 的续取只等待/领取原结果，不产生新的用户消息。
3. 完成或失败成为终态后结果缓存供重复领取；后台任务仍在途时不会并行注入第二轮。
4. `cancel_job_id` 尝试点页面停止，杀掉原收集进程，唤醒正在等待的续取者，并调用 `discardCheckpoint` 只删除该任务自己的 `.md`、`.json` 和临时文件，不动其他任务或目录里的无关文件。

### 磁盘文件

默认目录 `~/.dsh/chatglm-chat/checkpoints`。任务 id 会被清洗成安全文件名 `job-<safe id>`；发生字符替换或截断时附原 id 的短哈希防碰撞。

- `job-<...>.md`：纯正文快照，UTF-8。生成中是当前可见回答的预览，正在增长；完成时是最终全文本地备份；失败时保留失败前最后成功保存的正文。
- `job-<...>.json`：状态、字符数、任务信息、错误等元数据；`generating` 结果里的 `saved_path` 指向 Markdown。

快照用同目录临时文件写完再原子 `rename` 替换；空或更短的瞬时草稿不会覆盖已有更多正文，终稿完整替换草稿。写盘失败会保留 `save_error` 告警，不虚报已落盘字符；若 `.md` 已写而状态元数据失败，后续重试可以修复，但告警前不要据旧元数据宣称已完成。

**重启语义**：磁盘快照用于人工/模型从已保存正文恢复，不等于 DSH 重启后能自动续接原 CDP 流。后台 `job_id` 表在插件进程内存里，DSH 或插件重启后旧 `job_id` 会查不到，工具返回失败并提示不要重发「继续」；此时从之前输出记录的 `saved_path`（或默认快照目录）读取已保存正文，再用新 `prompt` 把已有内容作为上文，明确要求从末尾接着写且不重复。只有 `status: generating` 的原任务才用 `job_id` 续取；一旦 `failed`，原生成已终止。

## 工具 `chatglm_status`

无参数（schema 禁止额外字段），只读检查，不自动拉起 Chrome。返回：`cdpAlive`、`port`、`pageFound`；CDP 可达时尽量带 `url`，并带 `chromeExeExists`、`profileDirExists` 和可选的 `hint`。页面就绪时用短连接打开只读 `Runtime.evaluate` 读模型按钮，带 `model`、`model_name`、`reasoning_effort`、`reasoning_effort_name`；不点菜单、不改 `localStorage`、不发送消息，读不到时省略这些字段。`pageFound` 只认调试目标里主机名为 `chatglm.cn` 或 `www.chatglm.cn` 的页面，避免误把专用 Chrome 上的支付页、扩展页或其他网站当对话页。端口在线但没有对话页时提示下次调用会导航；端口不响应时提示下次调用自动启动。

## 命令行

插件内部用真实 Node 执行 `tools/chat.mjs`。也可以手动直接跑：

```sh
node tools/chat.mjs --prompt "只回复两个字：收到"
node tools/chat.mjs --prompt "只读附件的末行唯一标记" --file "C:/绝对路径/inject.txt" --timeout 300000
node tools/chat.mjs --prompt "只回复：好" --cdp 9340 --json
node tools/chat.mjs --prompt "只回复：好" --model GLM-5.3 --effort 深度 --json
```

手动选项见 `node tools/chat.mjs --help`：`--prompt`、可重复 `--file`、`--timeout`、`--model`、`--effort`/`--reasoning-effort`、`--cdp`/`--cdp-port`、`--exe`、`--site`、`--save-dir`、`--json`、`--stdin-json`。`--model` 与 `--effort` 不传也沿用页面当前。插件实际使用的是 `--stdin-stream-json`：从 stdin 读一个任务对象（其中字段为 `model`、`reasoningEffort`，调用方也可给 snake_case `reasoning_effort`），stdout 逐行输出 `{"type":"generating",...}` 进度事件与最终 `{"type":"result",...}`；进度和结果事件都带实际生效的模型与档位字段，发出 generating 后同进程继续收集不重发。手动模式不交后台任务，一直等到最终结果。

## 源码与测试

```
lib/index.js        插件注册、配置合并、后台 job 表、续取/取消、模型字段透传、输出 schema 与 render
lib/bridge.mjs      ChatGlmBridge：CDP 连接、专用 Chrome 启动、首页导航、模型/思考强度菜单切换与读回、登录层识别、输入/提交/停止、流错误解析、回答稳定等待
lib/choices.mjs     模型与思考强度选项、显示名别名规范化、未知值报错
lib/checkpoint.mjs  原子正文/元数据快照、终稿保护、失败恢复与单任务清理
lib/resolve-node.mjs 找真实 Node 可执行文件运行 CLI
tools/chat.mjs      命令行与插件流式子进程入口
tests/plugin.test.mjs   通用插件生命周期、job 续取/取消、快照、模型字段全链路、真实失败 CLI 子进程等 49 项
tests/chatglm.test.mjs  ChatGLM 专属协议、输入上限、错误解析、流探针、等待语义、模型/档位菜单状态机与登录要求等 48 项
tests/fixtures/fake-collector.mjs  离线模拟流事件
```

```sh
pnpm --filter dsh-chatglm-chat test   # 或在本目录 pnpm test；97 项，offline
pnpm run aggregate:check             # 在聚合仓根检查默认配置生成一致
pnpm test                            # 在聚合仓根跑八个子包；当前共 256 项
```

测试不连真实 CDP、不访问站点：配置默认与无效输入、模型/档位规范化与非法值拒绝、配置默认与单次覆盖优先级、菜单状态机的读回/单双维度切换/悬停鼠标兜底/失败不提交、`LOGIN_REQUIRED` 预检和等待循环快速失败、父进程对 generating/completed/failed 的模型字段透传、续取拒绝改选、80000 码元边界（ASCII、汉字、基本 Emoji、CRLF 与文件计入）、空输入/输入长度不符拒绝、文件路径与块格式、DOM 与网络流兜底、停止生成、HTTP 错误与 SSE `last_error`、断流、后台事件、快照原子性/终稿保护/写盘失败、取消清理、schema/render 和真实 `tools/chat.mjs` 的离线失败分支均在测试内。测试使用内存假 DOM/CDP 和假收集子进程，不依赖真实浏览器或站点；真实联调用独立的专用 Chrome profile，与离线测试分开。

### 已知限制

- 它是网页驱动，页面改版可能改变选择器、模型菜单、SSE 或错误字段。2026-12-24 的官方配置与页面只确认 `GLM-5.3`、`GLM-5.3-Flash` 与 `low/high/max` 三档；模型名和档位列表由 chatglm.cn 动态下发，权限、积分消耗与是否自动网页搜索由平台决定，不由插件保证。插件不把旧值缓存成永久枚举：真实页面找不到指定项就拒绝提交；未来页面若新增模型，需要更新 `lib/choices.mjs` 才能作为工具参数，未知页面现值仍会如实回报。生成可能先思考或搜索较久，`high/max` 并不保证更快或更多 token；工具按等待预算工作，不把思考/搜索过程交付成答案。
- 模型与思考强度只在新的 `chatglm_chat` 提交前选定，不会在后台生成中途切换；未指定维度的值由共享的专用窗口页面状态决定，显式选择也会更新该状态。`timeoutMs` 是单次等待预算；生成仍在继续时后台任务不终止。只有显式取消/关闭进程才停。没有设置最大 token、stream 中途换模型、附件上传、OCR、对话历史管理或重命名等接口。
- 真实网页的访客额度会变化，本次在反复探针后出现登录要求；`LOGIN_REQUIRED` 是平台权限/额度信号，不是模型/档位拼写错误，也不是 429。插件没有代填登录、扫码或管理 Cookie 的功能，需用户在共享专用窗口自行完成验证。登录后的新模型/高档位回答质量与耗时本扩展未端到端实测。
- 插件按 UTF-8 读完整纯文本；非文本文件、编码错误、超长文件应由调用方先处理。没有证据表明提交超长文本后服务端会怎样截断或摘要，因此本地严格在 80,000 码元前拒绝。
- 这是本机 DSH 插件和桌面包装，不是智谱官方发布的客户端；对外发送的内容仍受 chatglm.cn 的服务条款与数据策略约束，勿把密钥或未经授权的敏感内容发进公共网页。
