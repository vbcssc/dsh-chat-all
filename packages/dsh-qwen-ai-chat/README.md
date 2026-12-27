# dsh-qwen-ai-chat

把千问 AI 平台的 Qwen4-Max 体验对话接进 DeepSeek Harness。模型调用 `qwen_ai_chat` 提问，拿回纯文本回答——用的是平台免费额度，不消耗主模型的上下文。

## 和 dsh-qwen-chat 的区别

| | `dsh-qwen-chat` | `dsh-qwen-ai-chat`（本插件） |
|---|---|---|
| 站点 | www.qianwen.com（消费端网页版） | platform.qianwenai.com（模型体验中心） |
| 登录 | 需要 | 不需要，未登录可用 |
| 会话 | 历史列表，可续聊 | 默认每轮新会话；可用 `session: "continue"` 在当前页面上接着问 |
| 模型 | Qwen-快速 / Qwen3.7-Max | Qwen4-Max |
| CDP 端口 | 9333 | 9336 |

## 关键设计：文件内容注入，不走上传

平台的附件上传**只把摘要交给模型**。实测上传 `README.md` 后，模型的回答是：

> 不能。我目前收到的只是你粘贴过来的**摘要片段**，并非完整的 README.md 原文。

所以 `files` 参数的做法是：把文件读成文本，拼进发送框的消息里。实测把 17 KB 的 `bridge.mjs` 传进去，模型能准确引用文件里的具体代码行和注释原文。

代价是文件内容会算进 tokens（平台未登录也有额度，实测足够用）。单次注入上限 30 万字符，超过会直接报错而不是静默截断。

## 安装

```sh
dsh plugin --profile desktop add "link:D:\docker_and_big_models\开源仓库-分析区\dsh-chat-all\packages\dsh-qwen-ai-chat"
```

然后在 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 里加上 `"dsh-qwen-ai-chat"`，重启 DSH。

## 桌面快捷方式

```sh
chrome.exe --incognito \
  --app=https://platform.qianwenai.com/try-ai/chat?models=qwen4-max&entry=chat&scene=chat \
  --user-data-dir="C:\Users\<user>\AppData\Local\dsh\chrome-profile-qwplatform" \
  --no-first-run --no-default-browser-check --remote-debugging-port=9336
```

`--app=` 起成无地址栏的独立窗口，`--incognito` 让访客凭证、Cookie、localStorage 等只存在这个无痕进程的内存里。`--user-data-dir` 仍指向专用 Chrome 进程配置目录，端口仍是 9336，所以双击打开的窗口插件可直接接管。桌面 `Qwen4-Max.lnk` 已使用上面这组参数；插件端口不通时自动拉起的 Chrome 也调用同一组 `chromeLaunchArgs`，同样带 `--incognito`（手动实例见 `tools/chat.mjs` 自动复用该路径）。

无痕访客的生命周期是**进程级**的：同一 Chrome 进程里的无痕窗口/调用共享同一个临时 `cna`，额度连续累计；关闭这个 Qwen 无痕 Chrome 进程（退出所有相关无痕窗口）后再次从快捷方式启动，临时存储被丢弃，会成为服务端新的匿名访客，额度从 `used=0 / limit=20` 开始。这不需要也不应该去清原持久 `profileDir` 的 Cookie。已经以普通非无痕模式运行的旧 Qwen Chrome 不会热切换；要让新快捷方式生效，先关闭那个旧窗口/进程，再从快捷方式或下次插件自动拉起。运行中的无痕基线用完后还不想关浏览器时，用 `new_visitor:true` 在同一进程内另开一份临时隔离上下文继续；实测这种无痕基线 + 嵌套 `new_visitor:true` 同样返回 `ready:true`、`used=0 / limit=20 / remaining=20`，关闭临时上下文后原无痕页仍在。

## 工具

### `qwen_ai_chat`

| 参数 | 类型 | 说明 |
|---|---|---|
| `prompt` | string | 新问题或指令；普通提问时必填。和 `job_id` / `cancel_job_id` 互斥 |
| `files` | string[] | 文件绝对路径；内容读成文本注入，模型能看到全文；只能随新 `prompt` 传 |
| `timeout_ms` | number | **单次等待预算**，默认 180000；不是生成上限，到期仍在生成会返回 `generating`，不会截断原回答 |
| `session` | string | 可选，`fresh`（默认）或 `continue`。`fresh` 每轮先到首页重新开始，不延续旧对话；`continue` 在当前页面的已完成会话里接着问。只能随新 `prompt` 使用，不能和 `job_id` / `cancel_job_id` 同传 |
| `new_visitor` | boolean | 可选，默认 `false`。仅随新 `prompt` 且 `session:"fresh"` 使用；`true` 时在同一 Chrome 进程新建一次性隔离访客上下文（相当于无痕存储），不读取原持久 `profileDir` 的 cna/额度，也不改原页面。实测新访客页面自己的额度响应是 `used=0 / limit=20 / remaining=20`。上下文在后台收集结束或取消后释放；不能和 `session:"continue"`、`job_id`、`cancel_job_id` 同用 |
| `job_id` | string | 续取之前返回 `status: "generating"` 的原回答；只等待/领取，不重发 prompt、不刷新页面 |
| `cancel_job_id` | string | 显式停止并放弃某个未完成任务；只有确认不再需要原回答时才用；会删除该任务的磁盘快照 |

`thinking` 已从输入参数中移除，也没有 `autoThinking` 配置开关：每次新提问都强制开启「深度思考」，不交给模型按任务判断。输出里的 `thinking_requested` 恒为 `true`，`thinking` 是实际复核状态；`already-on` / `clicked-on` 才表示确认开启，`unverified-on` / `no-button` / `error` 会以 `THINKING_NOT_ENABLED` 失败关闭，不输入、不提交、不降级成普通回答。

每轮提交前还会把参数设置里的 `thinking_budget` 设为配置 `thinkingBudget`（默认 `16384`，整数范围 `1..32768`）并回读确认；它不是模型参数，硬传 `thinking_budget` 会被拒绝。页面每次导航会把预算重置回 `4000`，所以 `fresh`、`continue` 和恢复任务每轮都要重新设置；写入或回读失败返回 `THINKING_BUDGET_NOT_SET`，本次不输入、不提交。成功结果带 `thinking_budget` 实际回读值。其他参数不修改，保持页面默认：`system` 空、`top_p` 0.8、`temperature` 0.7、`stop` 空。

返回里与落盘有关的字段：`saved_path` 是任务 Markdown 快照的绝对路径；`saved_chars` 是最近一次上报时已写入该文件的字符数；`save_error` 仅在写盘失败时出现；平台页面错误还会带 `error_code`、`request_id`。`failed` 且错误前有正文成功落盘时还会带 `partial_output`：它是从 `saved_path` 文件读取并直接内联在返回里的已落盘部分正文全文，不是完整 `answer`，可直接评审或作为续写素材，无需再调用文件读取工具；若快照缺失/不可读/只有空白则省略该字段并保留 `saved_path` 供重读。`generating` 时快照仍在增长，不带这份内联正文，也不是完整 `answer`；只有 `completed` 的 `answer` 才是最终全文。

### `qwen_ai_status`

报告 CDP 端口是否在监听、页面是否就绪、Chrome 与配置目录是否存在；在线时还只读查看页面是否可交互（`pageReady`、`composerVisible`、`composerEditable`、`generating`、`thinkingAvailable`、`pageNotice` 等）以及最近已知的访客 `quota`。它是状态快照，不提交问题、不切换会话，也不消耗次数。

## 配置

`cordis.patch.yml` 里可改：

| 键 | 默认 | 说明 |
|---|---|---|
| `cdpPort` | `9336` | 调试端口 |
| `chromeExe` | Chrome 安装路径 | 主程序位置 |
| `profileDir` | `''` | 空串 = `%LOCALAPPDATA%\dsh\chrome-profile-qwplatform` |
| `homeUrl` | 体验页地址 | `session: "fresh"` 时每轮提问前导航到这里，等于开新对话；`continue` 不刷新 |
| `timeoutMs` | `180000` | 单次等待预算；长任务可按需传 300000，但超时不再代表截断 |
| `autoLaunch` | `true` | 端口不通时自动以 `--incognito` 拉起 Chrome；参数与 `Qwen4-Max.lnk` 一致 |
| `appMode` | `true` | 用 `--app=` 起独立窗口 |
| `thinkingBudget` | `16384` | 每轮提交前写入页面参数设置 `thinking_budget` 并回读确认；整数 `1..32768`，非法值回退默认。模型参数 `thinking_budget` 不暴露，其他采样参数不修改 |
| `saveDir` | `~/.dsh/qwen-ai-chat/checkpoints` | 逐任务的正文快照目录；相对路径按工作目录解析，空串回到默认值。每个 DSH 任务用 `job-qwen-<uuid>` 命名，直接运行 CLI 时用 `manual-…` 或传入的 `jobId` |

深度思考已强制开启，不再有可关闭它的配置项；旧配置里残留的 `autoThinking` 键会被忽略（随包 `cordis.patch.yml` 保留 `autoThinking: true` 仅作兼容，注释已说明）。

插件子进程 `tools/chat.mjs` 会先读完 stdin 的覆盖项（`cdpPort`、`profileDir`、`chromeExe`、`homeUrl`、`saveDir`、`session`、`newVisitor`、`thinkingBudget` 和启动开关），再按最终配置构造桥接和快照；所以手动验收也可以用独立端口和临时 profile、临时保存目录，不必占用共享的 9336 对话。`tools/chat.mjs` 也支持 `--save-dir <目录>` 指定快照目录；手动提问时 `--session fresh|continue`（默认 `fresh`）、`--new-visitor`（默认关闭）和 `--thinking-budget <整数>`（默认 `16384`，范围 `1..32768`）分别对应上述逐轮/预算选项；`--new-visitor` 与 `--session continue` 互斥。`--thinking` 与 stdin 的 `autoThinking` 已移除/忽略，CLI 不再能关闭深度思考；stdin 的 `thinkingBudget` 非法时在连接 Chrome 之前拒绝。

## 每轮会话与强制深度思考

`session` 是逐轮选项，不是会粘到下一轮的隐藏状态；深度思考则不是选项，每次提问都强制开启。

- **`session:"fresh"`（默认）**：每轮新 `prompt` 都先导航到体验页首页，等待输入框真正可见、可编辑、页面初始化完成，再强制开启深度思考并提交。默认不复用任何旧上下文；需要模型接着上一轮聊，要显式选择下面的 `continue`。
- **`session:"continue"`**：不导航、不刷新，直接在当前页面的已完成会话里追加这次新提问。提交前会实时要求输入框可见可编辑、页面不忙、没有仍在途的回答流，并且上一轮读取到非空正常回答而非错误气泡；任一条件不满足就返回明确的代码化错误，**不偷偷刷新、不提交、不自动退回 fresh**。所以刚启动浏览器、刚刷新、刚失败、上一轮没产生可见回答或仍在生成时，`continue` 会失败；需要提供上下文时改用 `fresh` 并把原要求与已有原文/快照一并放入 `prompt`。`continue` 也不负责复活 `failed` 的任务、不读取磁盘快照来凭空补上下文，跨进程或浏览器重启后当前页没有会话就没有可续内容。
- **强制深度思考**：`qwen_ai_chat` 的输入 schema 没有 `thinking`，`resolveConfig` 不再返回 `autoThinking`，旧配置或直接调用方硬传 `thinking:false` 都会被拒绝/忽略；`tools/chat.mjs` 没有 `--thinking`，stdin 的 `autoThinking` 也不再读取。桥接层 `ask()` 无条件请求开启：每轮先找可见的「深度思考」按钮，已是开启则 `already-on`，点击后复读确认开启则 `clicked-on`；只有这两种状态才继续输入并提交。`unverified-on`、`no-button`、`error` 等一律抛 `THINKING_NOT_ENABLED`，不输入、不提交、不降级成普通回答。结果里 `thinking_requested` 恒为 `true`，`thinking` 报告实际复核状态。这个强制开关不改变访客身份或重置体验次数；要换新访客身份仍需显式 `new_visitor:true`。
- **CLI**：手动运行时用 `--session fresh|continue`、`--new-visitor`、`--thinking-budget <整数>`，默认开新会话、沿用当前访客、预算 16384；stdin JSON 对应 `session`（`fresh` 或 `continue`）、`newVisitor`（布尔）与 `thinkingBudget`（1..32768 整数）。非法值会在连接 Chrome 之前作为用法/参数错误拒绝；旧 `--thinking` 会作为未知参数退出，不能用来关闭思考。
强制深度思考会让首段可见正文等得更久，但不代表插件卡死或输出被截断：下面心跳中的「等待首段正文」正是用于区分这种状态与失败。原收集进程仍用同一条 CDP 连接，预算到期返回 `generating` 后继续收集，最终 `completed` 才给出稳定全文。

## 只读心跳与访客额度

`generating` 结果会附 `heartbeat` 与 `quota`；正常 `completed` 也附结束时重新核对的 `quota` 和原有 `usage`；`failed` 若桥接仍在则保留最后的 `heartbeat` 与 `quota`（例如 `CDP_STREAM_FAILED`、额度或只读预检失败）。从未连上或根本没有可用观测时不虚构这些字段，未知不等于额度充足或回答正常。

**`heartbeat` 是回答进度的网络侧快照，不是思考正文。** 字段为 `phase`、`stream_active`、`sse_bytes`，观测到活动后才有 `idle_ms`：

| `phase` | 含义 |
|---|---|
| `awaiting-submit` | 已登记提交意图，还没开始本轮回答流或看到正文 |
| `awaiting-output` | `console4Json` 回答流在途但还没见可见正文；可能在深度思考，也可能只是服务端/页面缓冲，单靠心跳不能断言哪一种 |
| `writing` | 已出现可见正文且回答流仍在接收 |
| `finalizing` | 回答流已不在途，但页面还没确认稳定收尾；插件继续等待页面条件，不会仅凭心跳提前返回全文 |
| `network-error` | 本轮回答流出现非主动取消的传输失败；之后仍给页面短暂宽限读取正式错误气泡，页面错误码优先 |
| `unknown` | 当前没有足够信号判定 |

`stream_active` 表示是否仍有本轮的 `console4Json` 回答流在 CDP 中在途；`sse_bytes` 只累计该回答流经 `Network.dataReceived` 观测到的字节（含协议/编码开销，不是可见正文字符数，也不是 token 数）；`idle_ms` 是距最近一次该流响应/数据/结束事件的毫秒数。它只读网络事件与已有可见正文长度，不读取、返回或写入折叠区里的灰色思考文本。后台收集期间约每秒刷新一次进度与额度，值都是最近一次上报的 snapshot，存在采样间隔和 CDP 事件延迟。

示例（仅示意字段形状，不是实测数值）：

```json
{ "ok": true, "status": "generating", "job_id": "qwen-…",
  "heartbeat": { "phase": "awaiting-output", "stream_active": true, "sse_bytes": 512, "idle_ms": 35 },
  "quota": { "used": 7, "limit": 10, "remaining": 3, "exhausted": false, "source": "page_network" } }
```

**`quota` 是只读的访客体验次数估计。** 不额外用访客身份探测，只被动读取页面自己发出的额度查询响应（`/data/api.json` 中同时含 `xUmidNumber` 与 `limit` 的结果，得到 `used` / `limit` / `remaining`，来源含 `page_network`），并与页面可见的低额度/耗尽提示合并校正（来源加 `page_notice`）。若只有页面提示，字段可能不全，但不会把未知当成剩余充足。每次新提问前后都会只读页面核对；后台收集期间约每秒上报一次，也会先重新读取页面再发。它不是账户账单，页面改接口时可能只剩提示兜底。

返回 schema 只开放 `used`、`limit`、`remaining`、`exhausted`、`source`；内部观察时间不暴露。渲染会显示剩余和已用次数，已知剩余不超过 5 时提醒次数已不多、避免无谓重试；耗尽时明确写已用完。收到额度信号时先看真实剩余，不要靠重复提交试探。

工具注册描述还写明了模型在额度耗尽后的下一步：不要在已经耗尽的旧访客上下文里反复重试；用户仍要完成原问题时，直接显式传 `new_visitor:true` 与默认 `session:"fresh"`，新开隔离访客上下文重提原问题，不改旧访客额度，也不需要等旧访客恢复或先登录。对提交前拦截要如实告诉用户「旧上下文没有发出、没有被千问回答、也没有新增消耗」，并说明新上下文是另一份访客身份，不是原访客恢复。已经提交的 `completed`/`generating` 仍正常交付或用同一 `job_id` 收完本轮，不因 `quota.exhausted=true` 丢弃。

### 额度耗尽后：切到全新访客上下文

真机对照实验确认了计数机制：原持久配置的 `cna` 指纹前 12 位是 `73b1882ca76f`，换代理节点或普通刷新后仍是同一个 `cna`、服务端仍返回已用 16 / 20；同一网络、同一 Chrome 进程下，另开全新无痕上下文后生成了全新的 24 字符 `cna`（`f3c481808de2`），该页面自己发出的 `getXUmidNumber` 返回 `data.DataV2.data.data.xUmidNumber = 0`，总名额 `limit = 20`，请求里的 `Data.cornerstoneParam.X-Anonymous-Id` 正好等于新 `cna`；`atpsida`、`sca`、`isg`、`tfstk` 等辅助标识也一起更新，localStorage、sessionStorage、IndexedDB、Service Worker 是独立的新存储状态。可观察结果是：服务端按浏览器持久存储里的匿名访客凭证计次，不是按出口 IP 或整台电脑的硬件指纹共享余额；后端是否再对 `cna` 做哈希或与风控字段组合属于黑盒内部，不能从这些观测断言。

本插件的 `new_visitor:true` 就是把这套已验证的隔离方式做成按次能力：在当前已经运行的 Chrome 上通过浏览器级 CDP `Target.createBrowserContext({disposeOnDetach:true})` 新建临时浏览器上下文，再用 `Target.createTarget` 打开体验页；不启动新 Chrome、不改端口、不清原持久配置的 Cookie、不改 `profileDir`。实现后的真机只读探针（没有提交问题）得到新 `cna` 的 SHA-256 前 12 位 `f7cd675328c9`，页面自己的额度响应为 `used:0, limit:20, remaining:20, source:'page_network'`，输入框可见可编辑且无低额度提示；桥接 `newVisitor:true` + `newChat()` 也返回就绪和同一满额结果。临时页面与原页面同时存在时能明确区分，释放后页面列表只剩原来的持久目标，其已用次数和访客身份未被改写。

使用边界：

- `new_visitor:true` 是**显式选择新的访客身份**，不是重试旧访客、不是把旧访客重置成 0，也不会把旧页面的对话带过去。它只用于 `prompt` 新提问且 `session:"fresh"`；和 `session:"continue"`、`job_id`、`cancel_job_id` 同用会被拒绝。
- 每次 `new_visitor:true` 都新建一份独立上下文和一份完整访客额度；这份新额度同样会用完。工具不会自动轮换访客；是否再开一个上下文由调用方决定，不应无休止自动循环刷次数。
- 隔离上下文是临时存储，只属于本轮收集进程。预算到期返回 `generating` 时原进程仍在同一上下文里续收，用同一 `job_id` 领取即可；不要给续取请求传 `new_visitor`。完成后上下文被释放；需要再问新问题或从已保存的部分正文续写，应显式再开新访客上下文，并把原要求、文件与已保存正文带全。
- `quota` 仍只读而准确：新上下文显示 `used=0、remaining=20` 只说明这份新访客身份尚未使用，不代表旧访客的 `used=20、remaining=0、exhausted=true` 被恢复。缺字段仍是未知，不猜。

## 代码化失败与不自动重试

`error_code` 既可能是平台页面 bubble 的正式错误（如 `SSE_TRANSPORT`，并带 `request_id`），也可能是插件在提交前检查或网络层确认的专属代码。插件专属代码不会伪装成平台错误；`error_code` 会原样映射到工具结果和 `raw`，渲染包含错误码、真实额度和相应建议。

| `error_code` | 含义与边界 |
|---|---|
| `VISITOR_QUOTA_EXHAUSTED` | 当前访客上下文在提交前或提交时额度/只读预检已确定次数用完。本次没有提交问题、没有消耗该上下文的新次数；错误与渲染会说明不要在这个旧上下文反复重试，并指向 `new_visitor:true` 新开隔离访客上下文重提原问题（新访客从 0 计次，原访客不会被重置），也可由用户自行登录 |
| `THINKING_BUDGET_NOT_SET` | 每轮提交前无法把 `thinking_budget` 写成配置值（默认 16384）或回读不一致、面板/控件不可用。本次未输入、未提交；不会退回页面默认 4000 硬发 |
| `THINKING_NOT_ENABLED` | 每轮强制开启深度思考时，页面按钮不可用、点击后复读仍未开启或探测异常（`thinking` 为 `unverified-on` / `no-button` / `error` 等）。本次没有输入、没有提交，不会降级成普通回答；检查页面就绪后重试，不要绕过或声称已开启 |
| `COMPOSER_READONLY` | 输入框不可编辑（`contenteditable=false` 或 `aria-readonly=true`），常见于访客额度耗尽尚未恢复或页面仍在初始化；不会点击发送。先看页面提示和 `quota`，恢复后由调用方决定重试 |
| `PAGE_NOT_READY` | 输入框、模型配置/思考或发送按钮、页面初始化尚未就绪；可稍后改用 `fresh`，本次没有提交 |
| `PAGE_BUSY` | 页面仍忙或仍有回答流在途；尤其 `continue` 不打断、不覆盖另一轮生成。可等其完成后续取/重试，或显式 `fresh` |
| `PAGE_ERROR_STATE` | `continue` 发现上一轮仍是错误气泡，失败轮次上下文不能可靠续接；改用 `fresh` 并重发必要上下文和已保存片段 |
| `NO_ACTIVE_CONVERSATION` | `continue` 发现当前页没有一轮正常可见回答可续；不偷偷导航或新建，改用 `fresh` |
| `SEND_DISABLED` | 文字已进输入框但发送按钮被禁用，可能附件仍在解析或页面策略限制；没有点击发送，也不把原因误报成文件解析异常 |
| `COMPOSER_EMPTY` | 注入后输入框仍空，可能只读、页面重置或仍在初始化；没有点击发送 |
| `CDP_STREAM_FAILED` | 回答流在 CDP 传输层失败且宽限后仍无正式页面错误 bubble；包含底层网络错误说明，页面已有正式错误码时以后者为准 |

以上失败不做自动重试，也不自动切换访客身份或重置额度；额度耗尽后的下一步要由调用方显式传 `new_visitor:true` 另开新访客上下文。网络失败轮次也不会自动交给模型「续写」。原任务若是后台失败仍按下面的规则保留已写快照；一次性调用方根据错误码决定用 `new_visitor:true` 重提、用户登录、改用 `fresh` 或补齐上下文，而不是在旧访客上下文里盲目重发。

## 怎样判定回答真的写完

**不能只看正文长度稳定。** 深度思考阶段正文区可能只有折叠区里的 `Thinking...` 占位符；正文流式输出时 markdown 分段渲染，正文可能停顿超过 `settleMs`（2.5 秒）才更新下一段。旧实现只要看见正文非空且 2.5 秒不变，就返回 `truncated: false`，会把中途草稿当成完整答案——2026-12-23 实测一次 274 KB 文件注入的调用在 142 秒只拿到开头约 1,484 字符，没有 `usage`，而 Qwen 仍在继续生成。

现在 `waitAnswer()` 必须同时满足三个条件才收尾：

1. 正文非空且内容稳定不变；
2. 页面上不再有可见的「停止生成」按钮（`isGenerating()`，看 `title` / `aria-label` / 按钮文字）；
3. `console4Json` 的 SSE POST 流已经收到 `Network.loadingFinished`（`isStreamActive()`，网络层兜底，防止页面按钮改版导致判据失效）。

生成期间每次探测都会清零稳定计时，只有离开生成态后才重新累计 `settleMs`，确保最后一次渲染落盘。探针本身失败按「仍在生成」处理；`OPTIONS` 预检和 `loadingFailed` 都会正确清理在途标记。等待预算到期时仍按上面三个条件判定：仍在生成就返回 `status: "generating"` 并交给后台继续收集，绝不把半截正文放进最终 `answer`、也绝不标 `truncated: true`。只有页面已经空闲且没有任何正文时，才报“没有给出回答”。


### 单次等待到期 ≠ 截断：`generating` + `job_id`

模型习惯把 `timeout_ms` 写成 300000。Qwen 的深度思考或长回答可能超过这个时间，但这只表示**这一次工具调用愿意等多久**，不表示回答已经结束，更不表示输出被截断。

现在的调用协议：

1. **在预算内正常写完**：`waitAnswer()` 确认正文稳定、停止生成按钮消失、SSE 已结束，返回：

   ```json
   { "ok": true, "status": "completed", "answer": "完整正文…", "truncated": false, "usage": { "total_tokens": 1545 }, "saved_path": "…\\job-qwen-….md", "saved_chars": 24560 }
   ```

2. **预算到期，Qwen 仍在生成**：即使正文只有半截或一个字都还没出，也返回：

   ```json
   { "ok": true, "status": "generating", "job_id": "qwen-…", "waited_ms": 300004, "partial_chars": 18432, "saved_path": "…\\job-qwen-….md", "saved_chars": 18200 }
   ```

   `partial_chars` 是预算到期时的进度快照；已经写出正文时还会带 `saved_path` / `saved_chars`（最近一次上报时磁盘快照里的字符数）。原收集进程在后台继续生成期间会周期性上报最新进度，随后用 `job_id` 续取若仍未完成，会返回更新后的 `partial_chars` / `saved_chars`（以及恢复后的 `save_error` 状态），不会一直停在首次 `generating` 的旧值；两次上报之间文件仍可能已继续增长。**不返回半截 `answer`，不带 `truncated` 字段**。模型的 render 文本会明确说“仍在生成、不是输出截断、不要发继续”，并给出下一步用同一个 `job_id` 调用 `qwen_ai_chat`（建议 `timeout_ms: 60000`）。

3. **用 `job_id` 续取**：`qwen_ai_chat({ "job_id": "qwen-…", "timeout_ms": 60000 })` 只等待或领取**同一个回答**，不导航、不输入、不提交、不重发。若 60 秒后还在生成，再返回同一个 `job_id`；完成后返回完整 `answer` 和最终 `usage`，之后重复领取走缓存。若平台出错，则返回 `ok:false` 和真实错误码 / RequestId。

4. **模型不守规矩时的保护**：只要有未完成任务，不带 `job_id` 的新 `prompt`（尤其“继续”“请接着写”）**不会启动新一轮**，而是返回原任务进度和同一个 `job_id`。`job_id` 不能与 `prompt` / `files` 同传。若 DSH 重启或任务已过期，未知 `job_id` 明确失败；桥接的 `ask()` 在刷新页面之前还会查页面是否仍在生成，发现一段不属于本进程的生成时拒绝 newChat，避免把原回答冲掉。

5. **只有显式取消才会丢原回答**：`cancel_job_id` 会点页面上的停止生成、杀掉原收集进程，并唤醒正在等待的续取方，返回 `status: "cancelled"`。取消后新提问才重新开始；重复取消幂等，已取消任务的迟到结果不会把它改回 `completed`。取消后如果 Qwen 页面仍拒绝停止，下一次 `ask()` 的未跟踪生成检查仍会拒绝覆盖。

实现上没有把半截文本交给模型续写：插件入口进程的 Job 表保留发出 `generating` 的**原 `tools/chat.mjs` 子进程**，它不退出、不重发，继续用同一条 CDP / SSE 连接收集；只有最终 `result` 或错误才标记完成。`runScript` 交出 pending 后会清掉自己的超时/中止监听，不再杀掉后台子进程。任务表与已完成结果目前保存在当前 DSH 插件进程内存里，不支持跨 DSH 进程重启续取（会明确报找不到任务，不会假装完成或自动重发）。


### 页面错误立即上报（SSE_TRANSPORT 等）

Qwen 在 SSE 传输中断时会在回答 bubble 里显示普通文字（没有 `.x-markdown` 正文），例如：

    网络连接中断，请检查网络后重试。
    错误码：SSE_TRANSPORT
    RequestId：aa2eeb17-82ad-4ccf-bf2c-dbc0753492c6

旧实现只找 markdown 正文，读不到任何文字，会一直等到总超时再抛通用的“没有给出回答”。现在 `readAnswer()` 会额外收集 bubble 中 markdown 之外的纯文本诊断（只在不含 markdown 的文本节点里找，避免把正常回答里讨论的“错误码”误判），`parsePageError()` 提取 `code` / `requestId` / `message`。`waitAnswer()` 一发现这种错误 bubble 就立即抛出：

    Error: 千问 AI 平台生成失败：网络连接中断，请检查网络后重试。（错误码：SSE_TRANSPORT，RequestId：aa2eeb17-...）

即使已经流出了一部分正文也按失败上报，不把半截内容当完整答案；`qwen_ai_chat` 返回 `ok:false` 和这条真实错误，定位时可以直接拿 RequestId 查平台侧日志。错误前已经写出的正文不会被这条错误提示覆盖
——生成期间它已按周期保存在磁盘快照里，失败结果会带 `saved_path` / `saved_chars`，并把已落盘正文全文直接内联在 `partial_output` 里，见下节。当前不自动重试，也不自动把半截丢给平台续写。

## 边生成边保存：网络异常后还能取回部分输出

Qwen 在长回答过程中可能突然报 `SSE_TRANSPORT`（网络连接中断）。页面随后只剩一个错误提示，已经显示过的正文会从 DOM 消失；事后在那个页面发「继续」，平台也未必还保留失败轮次的上下文，可能得到一句“没有看见以前的对话内容”。现在不依赖截图或另一个模型保存：**原收集进程在回答仍处于 generating 时就持续把可见正文原子写入磁盘，不等回答完成，也不等 `timeout_ms`。**

### 落盘位置与写入规则

- 每个任务在自己的目录里有两个文件，默认目录 `~/.dsh/qwen-ai-chat/checkpoints`（可用配置 `saveDir` 或 CLI 的 `--save-dir` 修改）。任务键形如 `job-qwen-<uuid>`；直接运行 CLI 时是 `job-manual-<pid>-<时间>`。
  - `job-….md`：最后成功保存的正文原文，UTF-8，可直接交给文件读取工具或用于续写。
  - `job-….json`：状态元数据，含 `version`、`job_id`、`status`、`complete`、`chars`、`updated_at`、`text_file`，以及失败时的 `error`（`code` / `requestId` / `message` / `detail`）。它是辅助判据，**只有 `status: "completed"` 且 `complete: true` 才代表收尾全文**。
- 写入顺序是先 Markdown、后 JSON，均为同目录临时文件写完再 rename 的原子替换。Markdown 写成功即算该帧已落盘；JSON 写失败会保留警告 `save_error`，不把未写成功的帧算作已保存。
- 正文只取最新回答 bubble 中折叠思考区之外的可见最终正文；灰色思考过程不写入。默认约每 700ms 探一次，看到非空且增长的正文就更新一次（内容没变不重复写）；极端短暂的中断可能少最后不到约一个轮询周期的尾部，快照不是逐 token 的网络抓包。
- 生成中进度只前进不后退：更短或暂空的 DOM 瞬时快照不会抹掉已保存的更多内容。最后确认完整时，以最终全文权威覆盖为 `completed`，即使它比某个中途草稿短也会正确保存最终版本；之后的迟到错误或旧草稿不能把它降级。
- 正文已经写入但状态元数据失败时，`save_error` 会如实上报，旧状态文件不会假装已完成；磁盘权限或空间恢复后下一次写入自动重试。

### 不同返回该怎么读

**仍在生成（`ok:true, status:"generating"`）。** 原收集进程还在后台跑，`saved_path` 指向的文件也在继续增长。`saved_chars` 是最近一次上报时的已落盘字符数，可能落后于磁盘此刻的实际值；`partial_chars` 和 `saved_chars` 是最近一次上报时的进度；后台收集期间约每秒报一次，续取超时返回的是当前最新已知值。这时的快照只是实时预览，**不是 `answer`，不是最终交付，也不表示截断**。继续用同一个 `job_id` 等原任务，不要拿预览另起一轮。

**正常完成（`ok:true, status:"completed"`）。** `answer` 是稳定后的最终全文，快照同时以 `completed` 收尾；会带完整备份的 `saved_path` / `saved_chars`。若此时有 `save_error`，工具会明确说明快照未完整写入，以本次返回的内联 `answer` 为准，不会谎称已备份。

**平台失败（`ok:false, status:"failed"`）。** 错误发生在首次预算到期前或后台续取期间都一样，会带真实错误码与 RequestId。错误前只要写过正文，失败事件也会原样返回快照信息，例如：

```json
{
  "ok": false,
  "status": "failed",
  "job_id": "qwen-ddff76e5-…",
  "error": "千问 AI 平台生成失败：网络连接中断，请检查网络后重试。（错误码：SSE_TRANSPORT，RequestId：…）",
  "error_code": "SSE_TRANSPORT",
  "request_id": "…",
  "saved_path": "C:/Users/Administrator/.dsh/qwen-ai-chat/checkpoints/job-qwen-ddff76e5-….md",
  "saved_chars": 27345,
  "partial_chars": 27345,
  "partial_output": "错误发生前已成功落盘的 27345 字符部分正文原文（完整内联，不省略）"
}
```

`saved_chars` / `partial_chars` 是错误发生前**最后成功落盘**的部分正文长度。`partial_output` 是失败结果里直接内联的已落盘正文全文：收集器失败时从快照文件读取；若失败事件只带了 `saved_path` / `saved_chars`，父进程在映射失败结果时也会从同一路径读出再内联。所以只要文件正常可读，返回对象和 render 文本都直接包含全部部分正文，不需要额外文件读取就能评审或续写；它可能停在句子、代码块或公式中间，**不是完整 `answer`，也不是上游确认截断**。若正文已写但元数据更新失败，还会带 `save_error`；此时若 Markdown 文件可读，`partial_output` 仍是磁盘上的实际正文，但仍应先核对文件；若快照缺失、不可读或只有空白，则省略 `partial_output` 而保留 `saved_path` 供回退读取；若一个字都没保存下来，则不返回 `saved_path` / `saved_chars`，仍返回真实错误。失败不会删除快照，也不会把网络错误提示写进正文文件。收集器无论因页面错误、连接异常还是其他调用异常退出，都从同一个 `try` 外的 `savedFields` 读取这组字段，不会因上报代码自身出错而退回 Node 堆栈；若收集进程在 generating 后直接崩溃、来不及发失败结果，父进程仍保留已上报的 `saved_path` / `saved_chars`（及 `save_error`），并从该文件内联 `partial_output`。

**写盘失败不打断原收集。** 目录不可写等问题只让该次落盘返回 `save_error` 并在生成/完成提示中警告，原回答仍继续收集；此时不能把旧的 `saved_chars` 当成最新进度。

### 断网后怎样继续写

1. 先看状态。`status:"generating"` 只能 `qwen_ai_chat({ job_id, timeout_ms })` 续取原回答；此时另发 prompt 会被拒绝或拿不到后台终稿。
2. 只有 `status:"failed"` 且确有 `saved_path` 才是“部分正文 + 原生成已失败”。失败任务不能靠再等 `job_id` 复活；一次失败与一次正常截断也不同，它没有权威的完整 `answer`。
3. 直接使用失败结果里的 `partial_output` 全文作为**不完整的续写素材**：它已内联，不需要先读文件；仅在 `partial_output` 缺失而 `saved_path` 存在（快照不可读/空白）时才用文件读取工具重读。它可能停在句子、代码块或公式中间。若要平台接着写，必须在新问题里带足上下文（原任务要求、相关原始文件、已保存的前文，或前文最后一段及明确的衔接约定），并要求只输出后续、不要重复已有部分、补齐未闭合的结构。不要只发「继续」或原 prompt——那是一次没有失败轮次上下文的新对话，可能从零开始。
4. 快照太大、连同原始资料超过单次约 30 万字符的注入上限时，不要硬塞。可以让主模型读快照后直接在本地续写/整理，或把任务拆成更小的续写段落。任何情况下都先人工或由主模型核对续写与已保存部分的衔接，再当作完整成果。
5. 完成后的 Markdown 备份和失败后的恢复快照都留在磁盘，跨 DSH 重启仍可手动读取（但内存里的 `job_id` 不跨重启）。只有用户明确要求放弃的 `cancel_job_id` 才会在停掉原收集进程后删除该任务的 `.md` / `.json` 及残留临时文件；其他任务与无关文件不受影响。

对应实现：`lib/checkpoint.mjs` 的 `AnswerCheckpoint` / `discardCheckpoint` / `readSavedText`，`lib/bridge.mjs` 在 `waitAnswer()` 每轮正文与错误判定前及 `poll()` 每轮落盘、完成时收尾；`tools/chat.mjs` 发 `generating` / `failed` / `completed` 事件与最终结果都带保存信息，失败时把已落盘正文读进 `partial_output`；`lib/index.js` 把它映射进工具结果（包括 `failed` 时读取 `saved_path` 兜底内联）与 render，并在取消时清理。

入口分流也按「有没有新问题」而不是「有没有 `jobId`」：`lib/index.js` 给收集器的新任务载荷同时带 `jobId`（用于关联快照和事件）与 `prompt`，所以 `tools/chat.mjs` 用 `selectChatMode(opts)` 判定；`prompt` 非空一律走 `ask` 提交，只有单独传 `jobId` 而没有 `prompt` 才走 `poll` 等待或只读恢复。这个接线有专门回归测试，避免出现“只挂了快照事件却没有真正提交”的假 `generating`。

## 上下文用量（usage）

Qwen4-Max 把每次回答的用量放在 SSE 流里：`cs-stream.qianwenai.com/sse/console4Json/<id>` 的响应文本中，每个助手消息带

```json
"usage":{"input_tokens":73,"output_tokens":14,"total_tokens":87}
```

（嵌在被转义的 JSON 字符串里，原文是 `\"usage\":{...}`。）

页面里 clone 这个响应流会被 app 的 AbortController 打断（`AbortError: signal is aborted without reason`），所以插件不走页面 hook，而是用 CDP 的 `Network` 事件：`Network.enable` 之后盯 `console4Json` 的 requestId，`Network.loadingFinished` 时 `Network.getResponseBody` 取完整 SSE 文本，解析最后一个 usage（流式过程中 output_tokens 会从 1 涨到最终值，取最后一个是最终数字）。

随 `qwen_ai_chat` 返回值给出：

```json
"usage": {"input_tokens":73,"output_tokens":14,"total_tokens":87,"context_window":1000000,"percent":0.0087,"progress":0.000087}
```

- `input_tokens` 是本轮输入（含历史上下文），约等于发言当时的上下文长度。
- `context_window` = 1000000：页面模型信息接口响应里的 `"ModelInfo":{"ContextWindow":1000000,...}`（同一个响应里还有 `contextWindow: 1000000`）。它是导出常量 `QWEN_AI_CONTEXT_WINDOW`，模型换了要改。
- `percent = total_tokens / context_window × 100`。
- 每次 `ask()` 发送前清空（`resetUsage()`）；原收集进程保持同一条 CDP 连接，所以从 `generating` 续取到 `completed` 时仍能拿到本轮最终 `usage`；pending 阶段不带 `usage` 字段。
- render 首行显示「上下文已用 x.xx%」。

## 平台自身的上传额度

如果手动在窗口里上传（不是用 `files` 参数）：图片 5 个、视频 1 个、文档 1 个、音频 1 个。文档单次限 1 个，要传多个得一轮一轮来。

## 踩过的坑

**发送按钮只认 DOM `el.click()`。** 这个平台是 Ant Design，`Input.dispatchMouseEvent` 打过去毫无反应——实测点了三次 bubble 仍是 0。而千问网页版正好相反：那边必须用真实鼠标事件，`el.click()` 会被吞。代码里优先 `el.click()`、失败再退回鼠标事件。

**输入框清空不能用 `execCommand`。** ProseMirror 不认，得走 Ctrl+A 再 Backspace。

**输入框能接受 14 万字符。** 实测插入 30k 字符只要 36ms，所以注入大文件不是瓶颈。

**「深度思考」的开关状态只能看 class。** 那个按钮没有 `aria-pressed` / `aria-checked`，
开着是 `bg-neutral-100 text-primary-550`，关着是 `text-neutral-550`。所以判据是
className 里有没有 `bg-neutral-100`。代价是页面换肤或改 Tailwind 类名时会失效。

**开着深度思考时一个 bubble 里有两个 `.x-markdown`。** 折叠的思考过程在
`.ant-accordion-group` 里，正文在外面。只取折叠区之外的那个，否则拿到的是思考内容，
或者生成中那几个点（`...`）。

**导航偶尔会落到 `chrome-error://chromewebdata/`。** 实测遇到过一次，重试就恢复。
`newChat()` 认这个 URL 并立刻重来一轮，而不是干等到超时。

**用量只能从 CDP 取，不能从页面 clone。** 该站回答走 fetch + SSE，`resp.clone().text()` 等流结束时抛 `AbortError: signal is aborted without reason`（app 自己的 AbortController 干的），在页面里 hook fetch/XHR 拿不到正文。CDP 的 `Network.getResponseBody` 在 `loadingFinished` 后能拿到完整 SSE 文本——`CdpSession` 为此加了 `onEvent()` 事件订阅。

## 测试

```sh
npm test
```

118 项自动测试，全部离线（不连 CDP、不向平台提交问题）：三组分别覆盖原插件契约与回归、桥接/页面优化、以及工具宿主层。原套件保留配置合并、工具注册、输入/输出 schema、文件块拼装、路径校验、端口状态、SSE 在途跟踪、停止按钮探针、正文稳定判定与等待到期返回 `generating`、原收集子进程后台续收、`job_id` 续取与结果缓存、usage 保留、误发「继续」/新 prompt 的覆盖保护、并发启动保护、显式取消、子进程崩溃/中止/UTF-8 跨块、SSE_TRANSPORT 页面错误解析，以及快照单调写入/原子替换/失败恢复/取消清理、真实子进程事件与最终失败路径、CLI 读 stdin 时序和新任务分流；还覆盖 `partial_output` 把已落盘失败正文原样内联进返回与 render（含边界标记、文件不可读/空白时省略并保留 `saved_path` 回退、父进程从 `saved_path` 读盘兜底、子进程事件透传，以及 generating 后收集进程崩溃仍保留已上报快照并内联正文）。新增覆盖：强制深度思考（旧 `autoThinking:false` 与调用方 `thinking:false` 被忽略、只有 already-on/clicked-on 才提交、unverified/no-button/error 以 `THINKING_NOT_ENABLED` 失败关闭、工具 schema/CLI 不再暴露开关）、默认 `fresh` 与显式 `continue` 的健康会话/空会话/错误气泡/忙拒绝、`newChat` 就绪判据和只读/耗尽预检、提交前再次校验空框/禁用按钮/只读/忙且不点发送、额度响应解析与页面提示校正、心跳字节/阶段/失败与主动取消区别、`CDP_STREAM_FAILED` 宽限后及时失败和页面错误优先、深度思考按钮精确复读状态、`thinkingBudget` 默认 16384/合法覆盖/非法回退、非法或写入失败不提交、工具层拒绝模型传 `thinking_budget`、CLI/stdin 范围校验、结果 `thinking_budget` 映射与渲染、结果白名单映射与渲染、`runScript` 对已交出 stage 的后续心跳/额度和最终结果更新，以及 `qwen_ai_status` 的页面健康/额度输出；还覆盖 `new_visitor` 默认关闭与工具层按次透传、只能配 `session:fresh` 且不能和续取/取消混用、提交前额度耗尽错误指向新访客上下文，以及隔离桥接关闭时释放临时浏览器上下文并关闭页面/浏览器两条连接。还覆盖自动拉起 Chrome 与 `Qwen4-Max.lnk` 一致的 `--incognito` 参数契约（含 `--app` 与普通 URL 模式）。以上自动测试全部离线，不连 CDP、不向平台发送真实提问；实机提交验收是另外单独执行的手工验收，见下。

### 实机提交验收（2026-12-25）

> 下面是**强制深度思考改动之前**的真机记录，保留当时的请求参数与结果（当时 `thinking` 仍可逐轮开关）。现行版本已移除该参数，每次提交都强制开启；这组历史记录不构成强制开启版本的真机提交验收。

在专用 Chrome 的 CDP 9336 上通过真实插件工具提交四轮问题，起点为访客提示仅剩 4 次。四轮合计消耗 4 次，额度按 `17 → 18 → 19 → 20` 变化；没有登录、切换访客身份或更换浏览器配置。

| 轮次 | 请求参数 | 实测结果 |
| --- | --- | --- |
| 1 | `fresh`、`thinking:false`、等待预算 4500 ms | 返回 `generating`：`finalizing`、流已收完不在途、SSE 已收 50992 字节、静默 808 ms、可见 291 字符，快照已落盘；额度 `used=17, limit=20, remaining=3`。用同一 `job_id` 续取得到完整 `1,2,…,100`，`truncated:false`，`thinking_requested:false`、实际 `already-off`；`usage` 为输入 100、输出 292、总计 392。完成后磁盘快照与最终正文一致。 |
| 2 | `continue`、`thinking:false`、等待预算 1800 ms | `continue` 没有刷新页面，真实继续第一轮，返回 `generating`：`writing`、`stream_active:true`、SSE 已收 48862 字节、静默 111 ms、可见 235 字符。续取完成得到以 `98,99,100` 开头、随后从 `101` 一直到 `250` 的回答，证明沿用了上一轮上下文；`thinking_requested:false`、实际 `already-off`，额度 `used=18, remaining=2`，`usage` 输入 463、输出 610、总计 1073。 |
| 3 | `continue`、`thinking:true`、等待预算 120000 ms | 在同一会话内当轮开启深度思考并完成：请求 `true`、实际复读 `clicked-on`，回答仅“好”，未混入隐藏思考；额度 `used=19, remaining=1`，`usage` 输入 1097、输出 13、总计 1110。 |
| 4 | `continue`、`thinking:false`、等待预算 30000 ms | 同一页面上一轮开着深度思考，这一轮按参数关闭并提交：请求 `false`、实际复读 `clicked-off`，回答“1到100”，再次引用首轮范围；额度 `used=20, limit=20, remaining=0, exhausted:true`，`usage` 输入 1149、输出 6、总计 1155。 |

四轮完成后的只读状态为额度耗尽、输入框当前不可编辑、页面交互不就绪。再以 `fresh`/`thinking:false` 发起一次额度负向预检：工具在输入或点击发送前返回 `ok:false, status:"failed", error_code:"VISITOR_QUOTA_EXHAUSTED"`，额度仍为 `used=20, remaining=0, exhausted:true`，没有自动重试或换身份。

这次实测覆盖了真实 fresh 提交与完成、同页连续三轮 `continue`、逐轮开关真实点击与复读、`generating` 的 `writing` 与 `finalizing` 心跳、真实 SSE 字节计数、额度从网络响应更新、完成用量、快照与终稿一致性以及额度耗尽的提交前拦截。没有触发真实 `awaiting-output`/`network-error` 阶段，也没有在生成中、错误气泡、空会话或只读但未耗尽时实测 `continue` 的拒绝分支；这些仍由离线测试和夹具覆盖。
