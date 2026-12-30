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
| `prompt` | string | 新问题或指令；普通提问时必填。和 `job_id` / `cancel_job_id` / `interrupt_job_id` 互斥 |
| `files` | string[] | 文件绝对路径；内容读成文本注入，模型能看到全文；只能随新 `prompt` 传 |
| `timeout_ms` | number | **单次等待预算**，默认 180000；不是生成上限，到期仍在生成会返回 `generating`，不会截断原回答 |
| `session` | string | 可选，`fresh`（默认）或 `continue`。`fresh` 每轮先到首页重新开始，不延续旧对话；`continue` 在当前页面的已完成会话里接着问。只能随新 `prompt` 使用，不能和 `job_id` / `cancel_job_id` / `interrupt_job_id` 同传 |
| `new_visitor` | boolean | 可选，默认 `false`。仅随新 `prompt` 且 `session:"fresh"` 使用；`true` 时在同一 Chrome 进程新建一次性隔离访客上下文（相当于无痕存储），不读取原持久 `profileDir` 的 cna/额度，也不改原页面。实测新访客页面自己的额度响应是 `used=0 / limit=20 / remaining=20`。上下文在后台收集结束或取消后释放；不能和 `session:"continue"`、`job_id`、`cancel_job_id`、`interrupt_job_id` 同用 |
| `job_id` | string | 续取之前返回 `status: "generating"` 的原回答；只等待/领取，不重发 prompt、不刷新页面 |
| `cancel_job_id` | string | 显式停止并放弃某个未完成任务；只有确认不再需要原回答时才用；会删除该任务的磁盘快照 |
| `interrupt_job_id` | string | 主动中止仍在生成的指定任务：点页面「停止生成」并确认停止，以 `ok:true, status:"interrupted"` 保留可见正文（`partial_output`）和快照；之后才可显式发「继续」。只用于判断不值得再等或不需要剩余输出时，不是超时自动行为；不能与 `prompt`、`files`、`job_id`、`cancel_job_id`、`session`、`new_visitor` 同用，详见下文 |

`thinking` 已从输入参数中移除，也没有 `autoThinking` 配置开关：每次新提问都强制开启「深度思考」，不交给模型按任务判断。输出里的 `thinking_requested` 恒为 `true`，`thinking` 是实际复核状态；`already-on` / `clicked-on` 才表示确认开启，`unverified-on` / `no-button` / `error` 会以 `THINKING_NOT_ENABLED` 失败关闭，不输入、不提交、不降级成普通回答。

每轮提交前还会把参数设置里的 `thinking_budget` 设为配置 `thinkingBudget`（默认 `16384`，整数范围 `1..32768`）并回读确认；它不是模型参数，硬传 `thinking_budget` 会被拒绝。页面每次导航会把预算重置回 `4000`，所以 `fresh`、`continue` 和恢复任务每轮都要重新设置；写入或回读失败返回 `THINKING_BUDGET_NOT_SET`，本次不输入、不提交。成功结果带 `thinking_budget` 实际回读值。其他参数不修改，保持页面默认：`system` 空、`top_p` 0.8、`temperature` 0.7、`stop` 空。

返回里与落盘有关的字段：`saved_path` 是任务 Markdown 快照的绝对路径；`saved_chars` 是最近一次上报时已写入该文件的字符数；`save_error` 仅在写盘失败时出现；平台页面错误还会带 `error_code`、`request_id`；页面「错误详情」面板有内容时还带 `error_detail`（原文，通常是后端 JSON），并把同一份详情附在错误说明 `error` 的「错误详情：」之后。`failed` 且错误前有正文成功落盘时还会带 `partial_output`：它是从 `saved_path` 文件读取并直接内联在返回里的已落盘部分正文全文，不是完整 `answer`，可直接评审或作为续写素材，无需再调用文件读取工具；若快照缺失/不可读/只有空白则省略该字段并保留 `saved_path` 供重读。`generating` 时快照仍在增长，不带这份内联正文，也不是完整 `answer`；只有 `completed` 的 `answer` 才是最终全文。`interrupted` 时没有 `answer`，`partial_output` 是截至主动中止的可见正文（不是完整回答，也不是平台失败）；其含义、快照状态和续写方式见下文「长思考、主动停止与『继续』」。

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

`generating` 结果会附 `heartbeat` 与 `quota`；正常 `completed` 也附结束时重新核对的 `quota`、原有 `usage` 和派生的 `estimated_saved_tokens`；`failed` 若桥接仍在则保留最后的 `heartbeat` 与 `quota`（例如 `CDP_STREAM_FAILED`、额度或只读预检失败）。从未连上或根本没有可用观测时不虚构这些字段，未知不等于额度充足或回答正常。

**`heartbeat` 是只读进度快照，不是思考正文。** 网络侧字段为 `phase`、`stream_active`、`sse_bytes`，观测到活动后才有 `idle_ms`；另有可选的思考区计数 `thinking_bytes`、`thinking_idle_ms`，只有本轮真的采样到思考区时才出现：

| `phase` | 含义 |
|---|---|
| `awaiting-submit` | 已登记提交意图，还没开始本轮回答流或看到正文 |
| `awaiting-output` | `console4Json` 回答流在途但还没见可见正文；可能在深度思考，也可能只是服务端/页面缓冲，单靠心跳不能断言哪一种 |
| `writing` | 已出现可见正文且回答流仍在接收 |
| `finalizing` | 回答流已不在途，但页面还没确认稳定收尾；插件继续等待页面条件，不会仅凭心跳提前返回全文 |
| `network-error` | 本轮回答流出现非主动取消的传输失败；之后仍给页面短暂宽限读取正式错误气泡，页面错误码优先 |
| `unknown` | 当前没有足够信号判定 |

`stream_active` 表示是否仍有本轮的 `console4Json` 回答流在 CDP 中在途；`sse_bytes` 只累计该回答流经 `Network.dataReceived` 观测到的字节（含协议/编码开销，不是可见正文字符数，也不是 token 数）；`idle_ms` 是距最近一次该流响应/数据/结束事件的毫秒数。这些网络字段只是传输遥测，**不能证明模型思考在前进**。只有 `network-error` 表示观测到非主动取消的传输失败。

**思考区字节数（`thinking_bytes` / `thinking_idle_ms`）。** 强制深度思考时，页面在最终正文出现前会先在折叠的思考区逐步渲染文字，而网络层可能只剩保活或其它数据。为了区分“还在产出思考”与“网络在动但思考已停”，`readAnswer()` 在最后一个回答气泡的 `.ant-accordion-group` 内只读量取思考区文本的 UTF-8 字节数（页面内用 `TextEncoder` 计算，一个中文字符通常算 3 字节，空串为 0）；页内就把它收敛成整数，只把 `thinkingObserved`、`thinkingBytes` 交回 Node。桥接不保存、不输出思考正文，不把它发给模型或写入快照、日志；工具输出只有下面两个数字：

- `thinking_bytes`：**本轮截至最近一次采样观测到的最大字节数**，单调不回退。之后页面折叠、重排或折叠区缩短不会降低已上报值。只在采样到思考区时出现；它不是 token 数、原始隐藏推理字节数、用量或计费口径，也可能包含思考区里的占位渲染，且受约 0.7 秒 DOM 轮询、页面渲染批次和后台约 1 秒上报频率影响。持续出现更大的值，才表示页面上仍有新的思考字节产出。
- `thinking_idle_ms`：距 `thinking_bytes` 上次增长经过的毫秒数。首次采样到 0 或非零计数后，只有出现新峰值才把计时归零；同一个值反复被采样不算增长。它只与 `thinking_bytes` 成对出现；没有该字段表示尚未采样到，**不能当成 0 字节，也不能当成已停滞**。它只量页面思考区的观测静默，不等于平台内部推理已停止：可能有尚未渲染的缓冲、工具等待或内部工作。

后台收集期间约每秒刷新一次进度与额度，值都是最近一次上报的 snapshot，存在采样间隔和 CDP 事件延迟。

示例（仅示意字段形状，含可选的思考计数）：

```json
{ "ok": true, "status": "generating", "job_id": "qwen-…",
  "heartbeat": { "phase": "awaiting-output", "stream_active": true, "sse_bytes": 95789, "idle_ms": 25,
                 "thinking_bytes": 310, "thinking_idle_ms": 497 },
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

`error_code` 既可能是平台页面 bubble 的外层错误码（如 `SSE_TRANSPORT` 或 `10042000`，并带外层 `request_id`），也可能是插件在提交前检查或网络层确认的专属代码。插件专属代码不会伪装成平台错误；`error_code` 会原样映射到工具结果和 `raw`，渲染包含错误码、真实额度和相应建议。

平台错误页面的「错误详情」是另一层信息：`error_detail` 保留面板原文（常见为 `{"code":"DataInspectionFailed","message":...,"request_id":...}` 这样的内层 JSON）。它只来自错误气泡，不从正常回答或隐藏思考中提取。外层 `error_code` / `request_id` 与内层 `code` / `request_id` 可能不同（例如外层是 `10042000` 与外层 RequestId，内层是 `DataInspectionFailed` 与内层 request_id），工具分别原样保留，不用内层覆盖外层；`error` 文本另起一行附上详情，方便直接看到根因。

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
| `INTERRUPT_FAILED` | `interrupt_job_id` 未能确认停止：桥接/停止钩子抛错，或点击「停止生成」及鼠标回退后页面仍在生成。返回 `ok:false, status:"failed", error_code:"INTERRUPT_FAILED", job_id`；这只是中止动作失败，原任务没有被标成中止或失败，通常仍可继续用 `job_id` 续取，也没有自动发送「继续」 |
| `INTERRUPT_NOT_ACTIVE` | 准备中断时页面已不再显示「停止生成」，没有可点击的停止动作；插件会先宽限等待原收集器交出自然结果，等到就直接返回那个 `completed`/`failed`，等不到才返回本错误。没有点击停止、没有把自然完成伪造成 `interrupted`，仍用原 `job_id` 领取结果 |
| `INTERRUPT_IN_PROGRESS` | 同一任务已有一个中断动作在处理中，重复请求被拒绝；不会第二次点击停止或杀收集器。稍后用原 `job_id` 看最终状态（第一次中断若确认成功会得到 `interrupted`） |

以上失败不做自动重试，也不自动切换访客身份或重置额度；额度耗尽后的下一步要由调用方显式传 `new_visitor:true` 另开新访客上下文。网络失败轮次也不会自动交给模型「续写」。原任务若是后台失败仍按下面的规则保留已写快照；一次性调用方根据错误码决定用 `new_visitor:true` 重提、用户登录、改用 `fresh` 或补齐上下文，而不是在旧访客上下文里盲目重发。

注意：`INTERRUPT_FAILED` / `INTERRUPT_NOT_ACTIVE` / `INTERRUPT_IN_PROGRESS` 是 `interrupt_job_id` 这个动作自身的失败，不是原回答的平台失败，也不会把原任务标成 `failed`。看到它们时原任务仍按原 `job_id` 管理；不要误把动作失败当成生成失败而重发原问题。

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
   { "ok": true, "status": "completed", "answer": "完整正文…", "truncated": false, "usage": { "total_tokens": 1545 }, "estimated_saved_tokens": 1545, "saved_path": "…\\job-qwen-….md", "saved_chars": 24560 }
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

### 长思考、主动停止与「继续」

> 给调用模型的指导：`interrupt_job_id` 是一次**显式的最后手段**，不是自动 watchdog。插件不会因为等了几分钟就自行点停止。

**先分清深度思考与卡死。** 每轮都强制开启深度思考，`thinking_budget` 默认 16384。模型可能在隐藏思考里工作很久，页面上一个字都没有最终正文：`partial_chars=0`、`phase="awaiting-output"` 本身不等于卡死。`generating` 结果里的只读心跳现在同时给出传输遥测和思考区计数，判断进展以下面的观测为准：

- **首选 `thinking_bytes` 的增长。** 对同一个 `job_id` 反复续取，若 `thinking_bytes` 持续增大，说明页面的思考区还在产出新文本；应继续等原任务，不要发「继续」覆盖它，也不要仅因等待久或网络静默就中断。若心跳里没有 `thinking_bytes` / `thinking_idle_ms`（内部采样标记也不对外暴露），只能说明本插件尚未测到，不能当作 0 或停滞。
- **`sse_bytes`、`idle_ms` 只描述整条传输，不能单独当思路进展。** SSE 可能继续收到保活、协议数据或尚未渲染成思考文字的内部数据；实测出现过思考字节冻结数秒而 SSE 继续增长（见下文真机短测）。`stream_active=true`、网络活动密集或 `idle_ms` 很小，既不能证明在思考，也不能证明卡死。只有 `network-error` 明确表示观测到非主动取消的传输失败；它也不等于可以用「继续」无缝接上。
- **`partial_chars` 只数最终可见正文。** `awaiting-output` 或 `finalizing` 时它仍可能是 0，而思考字节已经在增长；反过来，进入 `writing` 后最终正文开始流出、`partial_chars` 持续增大时，思考区可能已停止增长。后者是正常阶段切换，**不要仅因 `thinking_bytes` 冻结而中断仍在输出正文的任务**。

**何时先停止、何时才发「继续」。** 纯思考阶段可能持续很久，几十秒甚至数分钟都未必异常；几秒内计数不变也可能只是思考文本按批渲染的短暂间歇。可操作的停滞信号是：任务仍在运行，仍处 `awaiting-output`、没有可见最终正文（`partial_chars=0`），并且用同一个 `job_id` 连续多次续取后，`thinking_bytes` **长时间没有出现新峰值**，同时 `thinking_idle_ms` 随实际经过的秒数持续增大。此时说明页面上的思考输出很可能已僵住，而不是刚刚停顿。插件没有硬编码分钟阈值或自动 watchdog；由调用方结合该任务的耗时、剩余预算和继续等待的价值判断“长时间”是否已到（例如超出可接受范围，或需要止损重来）。确认要放弃这一轮时才调用：

```json
{ "interrupt_job_id": "qwen-…" }
```

**先停止僵住的当前轮，再考虑继续。** 原任务还在运行时不要直接发 `prompt:"继续"`；那会另起新消息而不是唤醒同一轮，工具也会用未完成任务保护挡回。中断成功后读返回的 `continuation`：普通常驻会话且停止时零可见正文会得到 `session_continue_no_visible`，这时才可按下文对它发**一次**有损的 `qwen_ai_chat({ prompt: "继续", session: "continue", timeout_ms: 300000 })` 尝试唤醒；它不保证续上隐藏推理或成功，不能把返回内容冒充完整原回答。若中断返回 `INTERRUPT_FAILED` / `INTERRUPT_NOT_ACTIVE`，原任务没有被标成停止，仍用原 `job_id` 续取，不要发「继续」；若停止途中它自然完成，则保留 `completed` 结果。隔离访客零正文不能同会话续写，改用 `fresh` 带原要求重提或接手。正文已开始输出且 `partial_chars` 在增长时，不在此列，不要中断。

```json
{ "interrupt_job_id": "qwen-…" }
```

它只能单独使用，不能夹带 `prompt`、`files`、`job_id`、`cancel_job_id`、`session` 或 `new_visitor`。仍处于有价值的隐藏思考时主动停止，可能丢掉尚未显示出来的进度；若只是想看进度，用 `job_id` 续取和磁盘快照，不要靠反复中断刷进度。真的停在隐藏思考阶段时，插件拿不到隐藏内容，只能明确走下文的有损唤醒路径，不能保证无损复活。

**这个调用实际做什么。** 插件经 CDP 找到并点击页面可见的「停止生成」按钮（正则匹配停止生成/回答/输出/回复，DOM `click()` 后等待约 800ms 确认；不生效再退回真实鼠标事件），以 `isGenerating()` 看停止按钮消失作为停止确认。它不会输入或提交「继续」，也不会修改原 prompt、导航或新开会话。

- **确认成功**：原收集子进程被终止，父进程把此刻可见正文定为 `interrupted`，返回 `ok:true`、`status:"interrupted"`、`job_id`、`partial_chars`、`partial_output`（有可见正文时；全文直接内联，不省略）。已成功写盘时另带 `saved_path`/`saved_chars`；若此前拿到 `heartbeat`/`quota`/`thinking_budget` 也可能原样带出。写入失败会带 `save_error`，此时以返回内联的 `partial_output` 为准。

  ```json
  {
    "ok": true,
    "status": "interrupted",
    "job_id": "qwen-…",
    "partial_chars": 5,
    "partial_output": "已显示的半段…",
    "saved_path": "C:/Users/…/.dsh/qwen-ai-chat/checkpoints/job-qwen-….md",
    "saved_chars": 5,
    "continuation": "session_continue"
  }
  ```

  这里没有 `answer`，也没有 `truncated`：它不是正常完成，不是平台失败，更不是上游确认截断，不能当完整交付。`partial_output` 可能停在句子、代码块或公式中间。它只含截止停止时页面上的可见最终正文；不包含灰色思考过程，也不保证是逐 token 的精确截点。停止后的正文取停止页面的 DOM 可见文本、原收集器已交出的成功正文、以及最新已落盘快照三者中最长的可见版本。`continuation` 说明可用的恢复路径（没有可行路径时省略）：有可见正文的常驻会话为 `session_continue`，有可见正文的一次性隔离访客为 `fresh_with_partial`，常驻会话但零可见正文为 `session_continue_no_visible`。

- **快照会被纠正为中断态**：停止时原收集子进程可能把“按钮消失、正文稳定”误当成自然收尾并写出 `completed`。中断流程在点停止前先扣住原收集器的完成事件，确认停止后终止它，再由父进程重新写入 `.md` 和 `.json`：正文是保留的可见部分，元数据为 `status:"interrupted"`、`complete:false`、`chars` 为保留字符数，并带说明是调用方主动中止的 `error`。它不是已完成备份，也不能因为原收集器迟到地报过 `completed` 就被覆盖成完整答案。即使 `job.savedPath` 初始为空，也会读取后台后续上报的最新已落盘路径。
- **零可见正文（典型：还卡在隐藏思考）也能止损，但没有可保留的前缀**：返回 `partial_chars:0`，不带 `partial_output`、`saved_path`、`saved_chars`（磁盘仍有 `status:"interrupted", complete:false, chars:0` 的元数据）。插件只读得到页面可见正文，灰色思考与平台内部已生成但还没渲染的草稿都拿不到，因此不能保存或内联它们。常驻会话仍返回 `continuation:"session_continue_no_visible"`：允许把随后同会话的「继续」当作一次**有损唤醒尝试**，平台可能保留了内部进度，也可能已经丢掉；这不是已取得前缀，也不能保证成功。`new_visitor:true` 的一次性隔离上下文已经释放，零正文时不提供 `continuation`，直接改用 `fresh` 重提或自己接手。
- **只有确认正在生成且确实停下才算成功**：已经在 `completed`/`failed`/`cancelled`/`interrupted` 的任务直接返回原缓存结果，不伪装成 `interrupted`，不重复点击。若点停止时页面已不再生成（常见于自然完成同一瞬间），先交出自然结果；原任务仍未收尾则返回 `ok:false, status:"failed", error_code:"INTERRUPT_NOT_ACTIVE"`，没有点击停止、没有发「继续」。若点击及鼠标回退后页面仍在生成，或停止调用抛错，返回 `INTERRUPT_FAILED`，原任务**没有**被标成中止，继续用原 `job_id` 续取；同一任务中断处理中重复请求返回 `INTERRUPT_IN_PROGRESS`，不重复操作。这三种 `failed` 只描述中断动作失败，不是原回答失败。

**中断后怎样让千问续写。** 这些步骤由调用方在看清 `interrupted` 返回之后显式执行，插件不会自动提交下一轮：

1. 先保留 `partial_output` 作为**前半段**，确认 `status:"interrupted"`。不要用旧 `job_id` 反复等待它变成 `completed`：它已是终态，续取只会返回同一份 `interrupted` 缓存。
2. 先看 `continuation`：只有 `"session_continue"`（普通常驻会话、确有可见正文）才是原会话续写的适用情形。若要 Qwen 顺着已显示的部分写，另发一次新调用：`qwen_ai_chat({ prompt: "继续", session: "continue", timeout_ms: 300000 })`。原来的运行中任务已经结束，所以这次新 `prompt` 不再被挡住；`session:"continue"` 让插件沿用同一个健康页面会话，不刷新也不切到新会话。这种情形不要用 `session:"fresh"` 或 `new_visitor:true`，那会另起没有这段前文的会话。中止失败（`INTERRUPT_FAILED` 等）时原任务仍占用执行位，此时不能发「继续」，要继续续取原任务。
3. 这次新调用是一次**全新的生成轮次**，有自己的 `timeout_ms` 预算和新的 `job_id`；它也可能先返回 `generating`，继续轮询这个新 `job_id` 即可。深思考仍被强制开启，新轮次可能再次先思考很久；中断并不改变思考预算或页面设置。新轮次自己的 `thinking_bytes`、`thinking_idle_ms` 从本轮重新采样，不能把上一轮峰值或静默时长当作它的进展。
4. 新轮次 `completed` 的 `answer` **只是续写出来的尾巴**，不是原回答全文，里面不会自动包含前文。插件也不会自动拼接两份文本。必须自己把 `interrupted.partial_output` 当前缀，把续写 `answer` 接在后面，并核对：接缝是否重复或漏字、是否重述已写内容、代码块/列表/公式是否闭合、语气与结论是否连贯。若接不上，不要把两段硬拼或把续写段单独冒充原答案。**2026-12-27 实机发现「继续」可能越过可见断点**：页面可见正文只到第 9 项，同会话发「继续」却从第 201 项写到第 300 项，第 10–200 项从未显示；平台似乎按其内部已推进但未显示给页面的进度续写，不能假定一定紧接 `partial_output` 的末尾。发现缺口时，可先在同一会话再发一条具体纠正指令，明确写出可见正文停在何处、缺少哪些编号/段落、不要重复已有部分也不要越过缺口，只补缺失区间，再把结果与可见前缀核对；也可带原要求、已保留前缀和明确续写指令用 `fresh` 重来，或由主模型接手。未经实际编译、运行或核对，不能声称拼出的代码可编译或结果完整。
5. **隐藏思考阶段停止后的有损唤醒（`session_continue_no_visible`）**：通常在上文信号出现时使用——反复续取可见正文仍为 0、`thinking_bytes` 长期无新峰值且 `thinking_idle_ms` 持续增大，先 `interrupt_job_id` 止损。此时是普通常驻会话、`partial_chars:0`、没有 `partial_output`，但仍可调用一次 `qwen_ai_chat({ prompt: "继续", session: "continue", timeout_ms: 300000 })`，让平台基于它自己可能保留的内部进度继续。它可能接着写出内容，也可能仍为空、重复、从半句中间开始或跳过看不见的推理；即使非空也不能验证它是否紧接被停下的思路，不能声称“恢复了全部思考”，更不能单独当完整原回答。优先把它当有损补救；需要可靠交付时用 `fresh` 带原要求、文件和已知上下文重提，或由主模型接手。连续无有效内容时不要反复 interrupt+继续。
6. 「继续」依赖同页面会话里被中断的那轮上下文。有可见正文时它也可能收到客套确认、重述或另起思路，所以续写结果必须审阅。中断和续写都是新的平台交互，可能已经消耗原轮次和续写轮次的访客额度，插件不保证退回额度。
7. **`new_visitor:true` 的一次性隔离任务不同**：它运行在临时隔离访客上下文里，停止并回收收集进程后该上下文被释放，返回 `continuation:"fresh_with_partial"`，不提供 `session_continue`。不能紧接着发 `session:"continue"` 的「继续」——它接不到已经释放的原隔离对话。改用 `session:"fresh"`（需要新的无痕额度隔离时再带 `new_visitor:true`）重新提问：prompt 带原任务要求、必要资料，并把 `interrupted.partial_output` 作为已写前缀交给它，明确要求只从断点往下写、不重复已有部分。返回的仍是新上下文里的一段续写，必须与 `partial_output` 拼接并核对。

**不是 `cancel_job_id`。** `cancel_job_id` 是放弃原回答：点停止、杀收集器、删除快照，返回 `cancelled`，不可续写；`interrupt_job_id` 是为保留已显示正文而停止，返回 `interrupted` 并保留/重写快照，之后可以显式「继续」。二者都不应作为定时进度刷新器。对已经 `interrupted` 的任务再传 `cancel_job_id` 只返回原 `interrupted` 缓存，不会删除快照。

> **实机验收（2026-12-27，强制深度思考默认 `thinking_budget=16384`）**
>
> 在独立 Chrome、独立临时 profile 和端口 9447/9448 上通过真实插件入口（`apply` 后直接调用注册的 `qwen_ai_chat`，不注入任何停止钩子）操作真实千问页面；共享的 9336 页面和其他会话未参与。测试提示故意要求逐项写 1–200 的联想列表，只为获得足够长的可见正文来中断；它的等待时间不代表普通任务。
>
> | 场景 | 实测过程与结果 |
> |---|---|
> | 普通常驻会话 `new_visitor` 未开 | 提交后等待约 106 秒仍只有深度思考、可见正文为 0，但心跳一直在 `awaiting-output` 且 `sse_bytes` 增长；随后进入 `writing`，可见 114 字符时仍为 `generating`。点真实 `interrupt_job_id` 后返回 `ok:true,status:"interrupted",partial_chars:147,continuation:"session_continue"`，无 `answer`；正文是页面可见的第 1–9 项，`.md` 与之逐字符一致，`.json` 为 `status:"interrupted",complete:false,chars:147`。停止后按钮由方块停止键变回发送键、输入框可编辑、DOM 残留正文恰为 147 字符；等 1.8 秒再用旧 `job_id` 仍取回同一 `interrupted`。 |
> | 普通会话随后发 `prompt:"继续",session:"continue",timeout_ms:300000` | 插件确实在原对话发起新一轮，约 88.7 秒后 `completed`，新 `answer` 仅 1928 字符，开头自称“接上，继续 201 到 300”，实际从第 201 项连续写到第 300 项，并主动询问要不要接着写 301–400。**它与可见正文末尾第 9 项并不衔接：第 10–200 项缺失。** 这证明「继续」可用但不是可靠断点续写；插件没有自动把这段尾巴接成原答案，模型必须核对接缝并拒绝硬拼。 |
> | `new_visitor:true` 一次性隔离访客 | 提交约 72.8 秒后可见 111 字符仍在生成，停止前 DOM 144 字符（第 1–8 项）。真实中断返回 `status:"interrupted",partial_chars:144,continuation:"fresh_with_partial"`，快照同样逐字符一致并标 `interrupted,complete:false`。临时 target 已从 CDP 列表释放，原持久基线页仍是 0 个回答气泡、未受触碰；这同时验证了中断/取消按作业真实 `targetId` 定向，而不是点默认页。 |
> | 隔离访客的恢复指导 | 因隔离上下文已释放，没有发无效的 `session:"continue"`。改用 `session:"fresh",new_visitor:true`，prompt 带原任务要求、已显示的 144 字符前缀及“只从断点续写、不重复前缀”的要求；约 202.2 秒后 `completed`，返回 3636 字符，从第 9 项连续写到第 200 项，共 192 项，与可见前缀零重复，格式和内容衔接。这是新上下文的一次完整续写，不是原任务复活。 |
>
> 另一次常驻会话复跑在「继续」阶段约 85 秒后收到平台自己的 `SSE_TRANSPORT`，工具如实返回 `failed` 及 RequestId，没有取得第二份可评估续写，也没有继续重试。实机只验证了上述行为样本：它证明按钮停止、可见正文/快照保留、旧任务不回头覆盖、隔离任务被精准停止与释放、常驻同会话能出新续写以及隔离访客按前缀恢复可行；**不等于「继续」总能无缝衔接**。同会话发现错位后再发显式纠正指令是建议的补救路径，本次未完成该项实机验证；离线自动测试覆盖状态机、竞态与输出契约，不能替代真实平台质量评估。
>
> **零可见正文的隐藏思考停滞场景尚未单独做实机验收。** 上述两次实测都是在可见正文已经出现后才停止；`session_continue_no_visible` 的有损唤醒路径是根据实机观察到的“平台内部进度可能领先于可见 DOM”设计的应急出口，自动测试验证了字段、提示、任务放行与恢复分流，但不能证明平台在零可见输出停止后一定保留隐藏进度。

>
> **思考字节遥测的真机短测（2026-12-27，只读计数）。** 为验证折叠的思考区在真实页面确实可计数，在独立临时 `profileDir`/`saveDir` 与独立端口 9457 上，经真实 `tools/chat.mjs --stdin-stream-json` 子进程（`newVisitor:true`、`thinkingBudget:16384`、`timeoutMs:1500`）提交一道普通算术题：“请计算 987654321 × 123456789 的精确乘积，并用另一种方法验算。只给最终数值和简短验算步骤。”共享的 9336 页面未参与。验证脚本只输出白名单数值字段，不打印、不另行落盘任何思考正文；测试结束专用 Chrome 已退出，包含最终可见答案快照在内的临时目录已清理。
>
> | 读数位置（任务自身 `seconds`） | 真实观测 |
> |---|---|
> | 16.52s 第一条 `generating` | 页面准备等耗时在该计时内；`phase:"awaiting-output"`、`partialChars:0`、`thinkingBytes:3`、`thinkingIdleMs:1405`、`sseBytes:12`。最终正文仍未出现时，思考区已可观测。 |
> | 16.52–48.54s，`awaiting-output` 且可见正文始终为 0 | `thinkingBytes` 从 3 → 250（19.52s）→ 310 → 612 → … → 1787 → 1984 → … → 3100（37.53s）→ 3746（42.54s）→ 4786（48.54s），总体随真实时间阶梯式增长；全部 40 条进度快照都带计数，且从未下降。 |
> | 38.53–41.54s 的短暂平台 | `thinkingBytes` 四次保持 3100，`thinkingIdleMs` 从 1659 增到 4662；同期 `sseBytes` 却从 1,452,918 增到 1,746,831（`streamActive:true`，网络 `idleMs` 仅个位数到百余毫秒）。到 42.54s 计数升到 3746、`thinkingIdleMs` 重置为 44ms。**传输一直活跃，但这 4 秒内思考区没有新字节。** |
> | 48.54s 之后到最后一条进度快照 | 计数到达 4786 后保持；49.54→52.54s，`thinkingIdleMs` 从 1432 增到 4433，SSE 仍从 2,661,599 增到 2,971,634。53.56s 转为 `phase:"finalizing"`、`streamActive:false`、可见正文仍 0；54.55s 起 `partialChars:467` 而 `thinkingBytes` 仍 4786，显示最终正文不会混入这项计数。任务随后正常完成：`ok:true`、`status:"completed"`、`seconds:56.55`、`saved_chars:467`。 |
>
> 这次短测确认了真实页面上的思考区计数、页面内 UTF-8 编码取整、峰值单调累计及 `thinking_idle_ms` 随停滞增长/随新峰值归零都实际工作，也直接证明 `sse_bytes` 增长不能代替思考进展。它没有制造一次真正的长时间停滞：上面约 4 秒的平台随后自行恢复，不能据此把短暂不增长当卡死；本次也没有用思考字节判据实机执行 `interrupt_job_id` 后的「继续」，该路径的字段、分流与指导仍由离线测试覆盖，真实平台是否保留隐藏进度仍是下文的未验证项。



### 页面错误立即上报（SSE_TRANSPORT、10042000 等）：外层错误码 + 完整错误详情

Qwen 在回答 bubble 里用普通文字显示错误，而不是正常回答的 `.x-markdown` 正文。例如：

    网络连接中断，请检查网络后重试。
    错误码：SSE_TRANSPORT
    RequestId：aa2eeb17-82ad-4ccf-bf2c-dbc0753492c6

有的平台错误还带一个可展开/收起的「错误详情」面板。实际观察到（2026-12-27，只读检查共享页面当时已经显示的错误气泡，没有提交问题）的后端内容：

    抱歉，我无法回答这个问题
    错误码：10042000
    RequestId：15d2f9d0-68ca-478f-bdb4-7de8645496b5
    收起错误详情
    {"code":"DataInspectionFailed","message":"<400> InternalError.Algo.DataInspectionFailed: Output data may contain inappropriate content.","request_id":"7794b876-74f6-40f8-929a-1b8dd224fff2"}

这里有两层标识：外层页面错误码是 `10042000`、外层 RequestId 是 `15d2f9d0-68ca-478f-bdb4-7de8645496b5`；红色详情框里的 JSON 则是 `code:"DataInspectionFailed"`、`request_id:"7794b876-74f6-40f8-929a-1b8dd224fff2"` 和具体后端说明。它们不是同一个值，不能互相替代。

`readAnswer()` 会在不进入 `.ant-accordion-group` 思考区的情况下，用 `TreeWalker` 收集 bubble 中 markdown 之外的诊断文本节点（避免把正常回答里讨论的“错误码”误判）。这次只读检查时详情框是展开状态：它是独立的普通文本节点，不在 `.x-markdown` 或思考区内，所以原有 `TreeWalker` 已能把原文带出气泡，只是 `parsePageError()` 没有保留它。展开时按钮文字是「收起错误详情」，其节点布局使用 CSS grid 行高/透明度折叠；插件不点击展开按钮，也不猜测收起态一定保留节点：如果 React 页面仍挂载折叠内容（常见实现）即可读到，若页面真的不渲染或清空节点，就没有不存在的文本可返回。解析器从「收起/展开/查看/隐藏/显示错误详情」等标签之后取出面板原文，作为 `errorDetail` 保留；也兼容没有按钮文字的结构化 JSON、多行格式化 JSON 与英文标签。旧解析只取 `code` / `requestId` / `message`，把后面的 JSON 丢掉了，所以工具返回只剩泛化的“抱歉，我无法回答这个问题”。现在完整保留详情，最多 8000 字符，超出会明确追加“已截断”标记而不是静默截断；没有详情的普通错误不新增空字段。

`formatPageError()` 把详情原样另起一行附在错误说明后，`waitAnswer()` 一发现这种错误 bubble 就立即抛出，不等总超时、不自动重试：

    Error: 千问 AI 平台生成失败：抱歉，我无法回答这个问题（错误码：10042000，RequestId：15d2f9d0-68ca-478f-bdb4-7de8645496b5）
    错误详情：{"code":"DataInspectionFailed","message":"<400> InternalError.Algo.DataInspectionFailed: Output data may contain inappropriate content.","request_id":"7794b876-74f6-40f8-929a-1b8dd224fff2"}

`tools/chat.mjs` 在失败事件里传出 `error_detail`，父进程白名单映射到 `qwen_ai_chat` 工具返回的同名字段，并随失败结果缓存、随 `job_id` 续取保留。还原上面的截图场景时，返回的核心字段是（`error` 在真实 JSON 里是包含换行的字符串）：

```json
{
  "ok": false,
  "status": "failed",
  "error": "千问 AI 平台生成失败：抱歉，我无法回答这个问题（错误码：10042000，RequestId：15d2f9d0-68ca-478f-bdb4-7de8645496b5）\n错误详情：{\"code\":\"DataInspectionFailed\",\"message\":\"<400> InternalError.Algo.DataInspectionFailed: Output data may contain inappropriate content.\",\"request_id\":\"7794b876-74f6-40f8-929a-1b8dd224fff2\"}",
  "error_code": "10042000",
  "request_id": "15d2f9d0-68ca-478f-bdb4-7de8645496b5",
  "error_detail": "{\"code\":\"DataInspectionFailed\",\"message\":\"<400> InternalError.Algo.DataInspectionFailed: Output data may contain inappropriate content.\",\"request_id\":\"7794b876-74f6-40f8-929a-1b8dd224fff2\"}"
}
```

模型和调用方既能读结构化的 `error_detail`，也能直接读 `error` / render 文本里的详情；`error_code`、`request_id` 仍是页面外层值。失败渲染不论有没有保留部分正文都会显示详情，并避免在 `error` 已包含原文时重复打印。只有页面错误气泡会提供 `error_detail`：正常回答正文、隐藏思考、插件提交前拦截或普通 CDP/进程异常不会伪造该字段。

即使已经流出了一部分正文也按失败上报，不把半截内容当完整答案；错误前已经写出的正文不会被这条错误提示覆盖——生成期间它已按周期保存在磁盘快照里，失败结果会带 `saved_path` / `saved_chars`，并把已落盘正文全文直接内联在 `partial_output` 里，见下节。当前不自动重试，也不自动把半截丢给平台续写。


## 边生成边保存：网络异常后还能取回部分输出

Qwen 在长回答过程中可能突然报 `SSE_TRANSPORT`（网络连接中断）。页面随后只剩一个错误提示，已经显示过的正文会从 DOM 消失；事后在那个页面发「继续」，平台也未必还保留失败轮次的上下文，可能得到一句“没有看见以前的对话内容”。现在不依赖截图或另一个模型保存：**原收集进程在回答仍处于 generating 时就持续把可见正文原子写入磁盘，不等回答完成，也不等 `timeout_ms`。**

### 落盘位置与写入规则

- 每个任务在自己的目录里有两个文件，默认目录 `~/.dsh/qwen-ai-chat/checkpoints`（可用配置 `saveDir` 或 CLI 的 `--save-dir` 修改）。任务键形如 `job-qwen-<uuid>`；直接运行 CLI 时是 `job-manual-<pid>-<时间>`。
  - `job-….md`：最后成功保存的正文原文，UTF-8，可直接交给文件读取工具或用于续写。
  - `job-….json`：状态元数据，含 `version`、`job_id`、`status`、`complete`、`chars`、`updated_at`、`text_file`，以及失败或主动中止时的 `error`（失败的平台错误为 `code` / `requestId` / `message` / `detail`，页面有错误详情时还保留 `errorDetail`；主动中止为说明性 `message`）。它是辅助判据，**只有 `status: "completed"` 且 `complete: true` 才代表收尾全文**。`status:"interrupted"`、`complete:false` 表示调用方主动停止，快照里只是截至停止的可见部分正文，不是完整回答；`status:"generating"` 则仍在增长。
- 写入顺序是先 Markdown、后 JSON，均为同目录临时文件写完再 rename 的原子替换。Markdown 写成功即算该帧已落盘；JSON 写失败会保留警告 `save_error`，不把未写成功的帧算作已保存。
- 正文只取最新回答 bubble 中折叠思考区之外的可见最终正文；灰色思考过程不写入。默认约每 700ms 探一次，看到非空且增长的正文就更新一次（内容没变不重复写）；极端短暂的中断可能少最后不到约一个轮询周期的尾部，快照不是逐 token 的网络抓包。
- 生成中进度只前进不后退：更短或暂空的 DOM 瞬时快照不会抹掉已保存的更多内容。最后确认完整时，以最终全文权威覆盖为 `completed`，即使它比某个中途草稿短也会正确保存最终版本；之后的迟到错误或旧草稿不能把它降级。
- 正文已经写入但状态元数据失败时，`save_error` 会如实上报，旧状态文件不会假装已完成；磁盘权限或空间恢复后下一次写入自动重试。
- 主动中止确认成功后，父进程以当前可见正文（或已落盘的最新正文）为准，把 `.md` 写为保留的部分正文、`.json` 写为 `status:"interrupted", complete:false`，并记录真实的中止说明。这一步是对“用户停止被原收集器误判为自然完成”的显式纠正，不是迟到错误把正常完整回答降级；若写盘失败则返回 `save_error`，以 `partial_output` 为准。

### 不同返回该怎么读

**仍在生成（`ok:true, status:"generating"`）。** 原收集进程还在后台跑，`saved_path` 指向的文件也在继续增长。`saved_chars` 是最近一次上报时的已落盘字符数，可能落后于磁盘此刻的实际值；`partial_chars` 和 `saved_chars` 是最近一次上报时的进度；后台收集期间约每秒报一次，续取超时返回的是当前最新已知值。这时的快照只是实时预览，**不是 `answer`，不是最终交付，也不表示截断**。继续用同一个 `job_id` 等原任务，不要拿预览另起一轮。

**主动中止（`ok:true, status:"interrupted"`）。** 调用方显式点停止后得到的新终态：原任务不再生成，但保留的可见正文是尚未写完的部分，不是失败、不是正常完成、不是上游确认截断。`partial_output` 是截至停止时保留的可见正文全文（有可见正文时内联，可能停在句子或代码块中间）；`saved_path` 指向被标记为 `interrupted` 的部分快照，不是完整备份。若停止时一个字都没显示，则 `partial_chars:0` 且没有 `partial_output`/`saved_path`，隐藏思考无法恢复。只有这份返回有可见前缀时才适合再发「继续」，且续写回来的是独立新一轮，只含尾巴，必须自己接在前缀后面并检查，详见「长思考、主动停止与『继续』」。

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

若这次页面错误还显示了「错误详情」，同一个失败对象会再带一个 `error_detail` 字符串（面板原文，例如后端 JSON），并且 `error` 末尾也会另起一行附上 `错误详情：…`；它不是 `partial_output` 的一部分，不写入 Markdown 正文快照，只作为错误说明/元数据供定位。

`saved_chars` / `partial_chars` 是错误发生前**最后成功落盘**的部分正文长度。`partial_output` 是失败结果里直接内联的已落盘正文全文：收集器失败时从快照文件读取；若失败事件只带了 `saved_path` / `saved_chars`，父进程在映射失败结果时也会从同一路径读出再内联。所以只要文件正常可读，返回对象和 render 文本都直接包含全部部分正文，不需要额外文件读取就能评审或续写；它可能停在句子、代码块或公式中间，**不是完整 `answer`，也不是上游确认截断**。若正文已写但元数据更新失败，还会带 `save_error`；此时若 Markdown 文件可读，`partial_output` 仍是磁盘上的实际正文，但仍应先核对文件；若快照缺失、不可读或只有空白，则省略 `partial_output` 而保留 `saved_path` 供回退读取；若一个字都没保存下来，则不返回 `saved_path` / `saved_chars`，仍返回真实错误。失败不会删除快照，也不会把网络错误提示写进正文文件。收集器无论因页面错误、连接异常还是其他调用异常退出，都从同一个 `try` 外的 `savedFields` 读取这组字段，不会因上报代码自身出错而退回 Node 堆栈；若收集进程在 generating 后直接崩溃、来不及发失败结果，父进程仍保留已上报的 `saved_path` / `saved_chars`（及 `save_error`），并从该文件内联 `partial_output`。

**写盘失败不打断原收集。** 目录不可写等问题只让该次落盘返回 `save_error` 并在生成/完成提示中警告，原回答仍继续收集；此时不能把旧的 `saved_chars` 当成最新进度。

### 断网后怎样继续写

1. 先看状态。`status:"generating"` 只能 `qwen_ai_chat({ job_id, timeout_ms })` 续取原回答；此时另发 prompt 会被拒绝或拿不到后台终稿。
2. 只有 `status:"failed"` 且确有 `saved_path` 才是“部分正文 + 原生成已失败”。失败任务不能靠再等 `job_id` 复活；一次失败与一次正常截断也不同，它没有权威的完整 `answer`。
3. 直接使用失败结果里的 `partial_output` 全文作为**不完整的续写素材**：它已内联，不需要先读文件；仅在 `partial_output` 缺失而 `saved_path` 存在（快照不可读/空白）时才用文件读取工具重读。它可能停在句子、代码块或公式中间。若要平台接着写，必须在新问题里带足上下文（原任务要求、相关原始文件、已保存的前文，或前文最后一段及明确的衔接约定），并要求只输出后续、不要重复已有部分、补齐未闭合的结构。不要只发「继续」或原 prompt——那是一次没有失败轮次上下文的新对话，可能从零开始。
4. 快照太大、连同原始资料超过单次约 30 万字符的注入上限时，不要硬塞。可以让主模型读快照后直接在本地续写/整理，或把任务拆成更小的续写段落。任何情况下都先人工或由主模型核对续写与已保存部分的衔接，再当作完整成果。
5. 完成后的 Markdown 备份、失败后的恢复快照和主动中止保留的部分快照都留在磁盘，跨 DSH 重启仍可手动读取（但内存里的 `job_id` 不跨重启）。只有对仍在运行的任务显式使用 `cancel_job_id` 才会在停掉原收集进程后删除该任务的 `.md` / `.json` 及残留临时文件；`interrupt_job_id` 不删，已经 `interrupted` 的任务再传 `cancel_job_id` 只返回原缓存、不删快照；其他任务与无关文件不受影响。

对应实现：`lib/checkpoint.mjs` 的 `AnswerCheckpoint` / `discardCheckpoint` / `readSavedText`，`lib/bridge.mjs` 在 `waitAnswer()` 每轮正文与错误判定前及 `poll()` 每轮落盘、完成时收尾；`tools/chat.mjs` 发 `generating` / `failed` / `completed` 事件与最终结果都带保存信息，失败时把已落盘正文读进 `partial_output`；`lib/index.js` 把它映射进工具结果（包括 `failed` 时读取 `saved_path` 兜底内联）与 render，并在取消时清理；`interruptJob` 在确认停止后取回最新可见正文、终止原收集器并重写 `interrupted` 快照，`finishJob` 在中断处理中扣住原收集器可能误报的完成事件。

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
"usage": {"input_tokens":73,"output_tokens":14,"total_tokens":87,"context_window":1000000,"percent":0.0087,"progress":0.000087},
"estimated_saved_tokens": 87
```

- `input_tokens` 是本轮输入（含历史上下文），约等于发言当时的上下文长度。
- `context_window` = 1000000：页面模型信息接口响应里的 `"ModelInfo":{"ContextWindow":1000000,...}`（同一个响应里还有 `contextWindow: 1000000`）。它是导出常量 `QWEN_AI_CONTEXT_WINDOW`，模型换了要改。
- `percent = total_tokens / context_window × 100`。
- 每次 `ask()` 发送前清空（`resetUsage()`）；原收集进程保持同一条 CDP 连接，所以从 `generating` 续取到 `completed` 时仍能拿到本轮最终 `usage`；pending 阶段不带 `usage` 字段。
- render 首行显示「上下文已用 x.xx%」，有估算时再显示「预计节省 N tokens（按千问用量毛估）」。

### 估算帮你节省的 token

`completed` 结果顶层的 `estimated_saved_tokens` 是每一次成功回答的**毛节省估算**，工具调用结果和上面的首行摘要都会给出。它只由千问平台真实报告的 `usage` 派生，不改变原始 `usage`，不进入磁盘快照：

- 有有效的 `usage.total_tokens` 时直接取它。
- `total_tokens` 缺失或无效时，只有 `input_tokens` 与 `output_tokens` 均为有效非负数才取两者之和。
- 没有真实 `usage`，或回退所需的两项不全时省略该字段；渲染也不显示估算。平台明确报告的 `0` 是有效值，不会被当成缺失。
- 只对 `completed` 计算。`generating`、`failed`、`cancelled`、`interrupted` 不报节省；同一任务被 `job_id` 重复领取时返回缓存的同一个估算值，不会按领取次数重复计算。

**口径与边界。** 例如 `input_tokens=73, output_tokens=14, total_tokens=87` 时显示「预计节省 87 tokens」。这个数把千问本轮处理的输入（含资料、原要求、历史上下文、思考预算带来的消耗）和输出都当作外部替你完成的毛工作量；它**不是**主模型账单实测的净节省。实际主模型仍要花 token 写工具调用、读回最终回答并可能复核或修改；未调用千问时主模型也不一定用完全相同的方式、同样的 tokenizer 或同样的 token 数完成任务；隐藏思考是否全计入取决于平台自己的 `output_tokens` 口径。这里的 87 与 `thinking_bytes` 的 UTF-8 字节数无关，也不表示你获得了 87 个主模型计费 token 的返还。适合看量级；要比较收益请以同一任务、同一主模型和工具调用前后实际用量做对照。每个完成结果只有一个估算，没有自动累加跨任务或跨重启的历史总数；要汇总请按不同 `job_id` 的最终结果求和。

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

140 项自动测试，全部离线（不连 CDP、不向平台提交问题）：三组分别覆盖原插件契约与回归、桥接/页面优化、以及工具宿主层。原套件保留配置合并、工具注册、输入/输出 schema、文件块拼装、路径校验、端口状态、SSE 在途跟踪、停止按钮探针、正文稳定判定与等待到期返回 `generating`、原收集子进程后台续收、`job_id` 续取与结果缓存、usage 保留、误发「继续」/新 prompt 的覆盖保护、并发启动保护、显式取消、子进程崩溃/中止/UTF-8 跨块、SSE_TRANSPORT 页面错误解析，以及快照单调写入/原子替换/失败恢复/取消清理、真实子进程事件与最终失败路径、CLI 读 stdin 时序和新任务分流；还覆盖 `partial_output` 把已落盘失败正文原样内联进返回与 render（含边界标记、文件不可读/空白时省略并保留 `saved_path` 回退、父进程从 `saved_path` 读盘兜底、子进程事件透传，以及 generating 后收集进程崩溃仍保留已上报快照并内联正文）。新增覆盖：强制深度思考（旧 `autoThinking:false` 与调用方 `thinking:false` 被忽略、只有 already-on/clicked-on 才提交、unverified/no-button/error 以 `THINKING_NOT_ENABLED` 失败关闭、工具 schema/CLI 不再暴露开关）、默认 `fresh` 与显式 `continue` 的健康会话/空会话/错误气泡/忙拒绝、`newChat` 就绪判据和只读/耗尽预检、提交前再次校验空框/禁用按钮/只读/忙且不点发送、额度响应解析与页面提示校正、心跳字节/阶段/失败与主动取消区别、`CDP_STREAM_FAILED` 宽限后及时失败和页面错误优先、深度思考按钮精确复读状态、`thinkingBudget` 默认 16384/合法覆盖/非法回退、非法或写入失败不提交、工具层拒绝模型传 `thinking_budget`、CLI/stdin 范围校验、结果 `thinking_budget` 映射与渲染、结果白名单映射与渲染、`runScript` 对已交出 stage 的后续心跳/额度和最终结果更新，以及 `qwen_ai_status` 的页面健康/额度输出；还覆盖 `new_visitor` 默认关闭与工具层按次透传、只能配 `session:fresh` 且不能和续取/取消混用、提交前额度耗尽错误指向新访客上下文，以及隔离桥接关闭时释放临时浏览器上下文并关闭页面/浏览器两条连接。还覆盖自动拉起 Chrome 与 `Qwen4-Max.lnk` 一致的 `--incognito` 参数契约（含 `--app` 与普通 URL 模式）。本次新增覆盖：`interrupt_job_id` 的输入/输出 schema 与模型指导（含实测「继续」越过可见断点的警告）、成功停止后的可见正文内联与中断快照、零可见正文时普通常驻会话返回 `session_continue_no_visible` 并允许一次有损同会话唤醒、中断渲染明确没有隐藏前缀或恢复保证、隔离零正文不提供同会话路径、原收集器迟到 `completed` 被扣住且父进程纠正快照、`job.savedPath` 初始为空时从最新 `progress.savedPath` 读盘兜底、停止失败/钩子抛错/并发重复中断仍保留原任务、自然完成竞态返回 `completed` 不伪造 `interrupted`、已完成后重复请求幂等不重点击，以及中断后允许显式新发「继续」且只返回新轮次结果、互斥参数与未知任务校验；后续补充桥接 `targetId` 选项、一次性隔离访客任务保留真实 target、`continuation="fresh_with_partial"` 分流与面向 `fresh` 带前缀的渲染，以及 output schema 中 `continuation` 的三种取值与实测接缝警告。本次新增思考字节遥测覆盖：`readAnswer` 仅在页面内用 `TextEncoder` 计算 UTF-8 长度，只带出取整计数并丢弃夹具中的思考正文、未知字段和未观测样本；`_observeThinking`/`readHeartbeat` 的峰值单调、同值不刷新、折叠缩短不回退、采样失败不清零、`resetUsage` 新轮清空，以及 `waitAnswer` 每轮与预算到期的真实采样、停滞时 `thinkingIdleMs` 随实际时间增长；`mapHeartbeat` 白名单映射 `thinking_bytes`/`thinking_idle_ms` 并丢弃注入的思考文本，工具层 `generating` 原样保留计数、render 输出已观测字节数与未增长毫秒，以及 schema/说明明确“增长则等待、长期不增且 idle 增大则先中断再发一次继续、正文增长时不中断、字段缺失不可当停滞”。本次新增错误详情覆盖：用实际错误气泡的文本节点换行形状验证 `parsePageError` 保留 `DataInspectionFailed` 原文、外层 `error_code`/`request_id` 与内层 JSON 的 `code`/`request_id` 相互独立；无按钮、多行 JSON、超长 8000 字符显式截断与普通错误不伪造；`readAnswer`/`waitAnswer`/`formatPageError`/`normalizeCheckpointError` 在各层保留详情；`qwen_ai_chat` 失败对象及渲染（含无部分正文、有部分正文、仅映射详情三种形态）都显示原文且不重复，真实子进程事件经 `runScript` 到工具返回的端到端离线链路保留 `error_detail`。本次新增节省估算覆盖：`estimateSavedTokens` 的 total 优先、缺失或空值/字符串合法回退、分项不全/负数/NaN/空串不产假 0、显式 0 有效；输出 schema、模型描述和 render 首行对毛估算与边界的说明；工具层同步 completed 的 `estimated_saved_tokens`、原始 `usage` 不被改写、total 优先、缺失时 input+output 回退、无 usage 或只有输出单项时省略、失败不计节省；后台任务完成后经 `job_id` 续取得到同一估算，重复领取仍走缓存。以上自动测试全部离线，不连 CDP、不向平台发送真实提问；主动中断的真实页面验收另见上文「实机验收（2026-12-27）」，下方保留历史提交记录。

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
