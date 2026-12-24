# dsh-qwen-ai-chat

把千问 AI 平台的 Qwen4-Max 体验对话接进 DeepSeek Harness。模型调用 `qwen_ai_chat` 提问，拿回纯文本回答——用的是平台免费额度，不消耗主模型的上下文。

## 和 dsh-qwen-chat 的区别

| | `dsh-qwen-chat` | `dsh-qwen-ai-chat`（本插件） |
|---|---|---|
| 站点 | www.qianwen.com（消费端网页版） | platform.qianwenai.com（模型体验中心） |
| 登录 | 需要 | 不需要，未登录可用 |
| 会话 | 有历史列表，可续聊 | 单会话，刷新即新对话 |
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
chrome.exe --app=https://platform.qianwenai.com/try-ai/chat?models=qwen4-max&entry=chat&scene=chat \
  --user-data-dir="C:\Users\<user>\AppData\Local\dsh\chrome-profile-qwplatform" \
  --no-first-run --no-default-browser-check --remote-debugging-port=9336
```

`--app=` 起成无地址栏的独立窗口。和插件共用同一个配置目录，所以你双击打开的窗口插件能直接接管。

## 工具

### `qwen_ai_chat`

| 参数 | 类型 | 说明 |
|---|---|---|
| `prompt` | string | 新问题或指令；普通提问时必填。和 `job_id` / `cancel_job_id` 互斥 |
| `files` | string[] | 文件绝对路径；内容读成文本注入，模型能看到全文；只能随新 `prompt` 传 |
| `timeout_ms` | number | **单次等待预算**，默认 180000；不是生成上限，到期仍在生成会返回 `generating`，不会截断原回答 |
| `job_id` | string | 续取之前返回 `status: "generating"` 的原回答；只等待/领取，不重发 prompt、不刷新页面 |
| `cancel_job_id` | string | 显式停止并放弃某个未完成任务；只有确认不再需要原回答时才用；会删除该任务的磁盘快照 |

返回里与落盘有关的字段：`saved_path` 是任务 Markdown 快照的绝对路径；`saved_chars` 是最近一次上报时已写入该文件的字符数；`save_error` 仅在写盘失败时出现；平台页面错误还会带 `error_code`、`request_id`。`generating` 时快照仍在增长，不是完整 `answer`；`failed` 时是错误前最后保存的正文；只有 `completed` 的 `answer` 才是最终全文。

### `qwen_ai_status`

报告 CDP 端口是否在监听、页面是否就绪、Chrome 与配置目录是否存在。

## 配置

`cordis.patch.yml` 里可改：

| 键 | 默认 | 说明 |
|---|---|---|
| `cdpPort` | `9336` | 调试端口 |
| `chromeExe` | Chrome 安装路径 | 主程序位置 |
| `profileDir` | `''` | 空串 = `%LOCALAPPDATA%\dsh\chrome-profile-qwplatform` |
| `homeUrl` | 体验页地址 | 每次提问都导航到这里，等于开新对话 |
| `timeoutMs` | `180000` | 单次等待预算；长任务可按需传 300000，但超时不再代表截断 |
| `autoLaunch` | `true` | 端口不通时自动拉起 Chrome |
| `appMode` | `true` | 用 `--app=` 起独立窗口 |
| `autoThinking` | `true` | 每次发送前点亮「深度思考」。关掉更快，但复杂逻辑题容易答错 |
| `saveDir` | `~/.dsh/qwen-ai-chat/checkpoints` | 逐任务的正文快照目录；相对路径按工作目录解析，空串回到默认值。每个 DSH 任务用 `job-qwen-<uuid>` 命名，直接运行 CLI 时用 `manual-…` 或传入的 `jobId` |

插件子进程 `tools/chat.mjs` 会先读完 stdin 的覆盖项（`cdpPort`、`profileDir`、`chromeExe`、`homeUrl`、`saveDir` 和三个开关），再按最终配置构造桥接和快照；所以手动验收也可以用独立端口和临时 profile、临时保存目录，不必占用共享的 9336 对话。`tools/chat.mjs` 也支持 `--save-dir <目录>` 直接指定快照目录。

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
——生成期间它已按周期保存在磁盘快照里，失败结果会带 `saved_path` / `saved_chars`，见下节。当前只上报和保留，不自动重试，也不自动把半截丢给平台续写。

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
  "partial_chars": 27345
}
```

`saved_chars` / `partial_chars` 是错误发生前**最后成功落盘**的部分正文长度。若正文已写但元数据更新失败，还会带 `save_error`，恢复前应先核对磁盘文件实际内容；若一个字都没保存下来，则不返回 `saved_path` / `saved_chars`，仍返回真实错误。失败不会删除快照，也不会把网络错误提示写进正文文件。收集器无论因页面错误、连接异常还是其他调用异常退出，都从同一个 `try` 外的 `savedFields` 读取这组字段，不会因上报代码自身出错而退回 Node 堆栈。

**写盘失败不打断原收集。** 目录不可写等问题只让该次落盘返回 `save_error` 并在生成/完成提示中警告，原回答仍继续收集；此时不能把旧的 `saved_chars` 当成最新进度。

### 断网后怎样继续写

1. 先看状态。`status:"generating"` 只能 `qwen_ai_chat({ job_id, timeout_ms })` 续取原回答；此时另发 prompt 会被拒绝或拿不到后台终稿。
2. 只有 `status:"failed"` 且确有 `saved_path` 才是“部分正文 + 原生成已失败”。失败任务不能靠再等 `job_id` 复活；一次失败与一次正常截断也不同，它没有权威的完整 `answer`。
3. 用文件读取工具读 `saved_path`，把它当作**不完整的续写素材**：可能停在句子、代码块或公式中间。若要平台接着写，必须在新问题里带足上下文（原任务要求、相关原始文件、已保存的前文，或前文最后一段及明确的衔接约定），并要求只输出后续、不要重复已有部分、补齐未闭合的结构。不要只发「继续」或原 prompt——那是一次没有失败轮次上下文的新对话，可能从零开始。
4. 快照太大、连同原始资料超过单次约 30 万字符的注入上限时，不要硬塞。可以让主模型读快照后直接在本地续写/整理，或把任务拆成更小的续写段落。任何情况下都先人工或由主模型核对续写与已保存部分的衔接，再当作完整成果。
5. 完成后的 Markdown 备份和失败后的恢复快照都留在磁盘，跨 DSH 重启仍可手动读取（但内存里的 `job_id` 不跨重启）。只有用户明确要求放弃的 `cancel_job_id` 才会在停掉原收集进程后删除该任务的 `.md` / `.json` 及残留临时文件；其他任务与无关文件不受影响。

对应实现：`lib/checkpoint.mjs` 的 `AnswerCheckpoint` / `discardCheckpoint`，`lib/bridge.mjs` 在 `waitAnswer()` 每轮正文与错误判定前及 `poll()` 每轮落盘、完成时收尾；`tools/chat.mjs` 发 `generating` / `failed` / `completed` 事件与最终结果都带保存信息；`lib/index.js` 把它映射进工具结果与 render，并在取消时清理。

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
node --test tests/plugin.test.mjs
```

80 项，全部离线（不连 CDP）：配置合并、工具注册、输入/输出 schema、文件块拼装、路径校验、端口状态、SSE 在途跟踪、停止按钮探针、正文停顿不提前返回、等待到期返回 `generating`、原收集子进程后台续收、`job_id` 续取与结果缓存、usage 保留、误发「继续」/新 prompt 的覆盖保护、并发启动保护、显式取消、子进程崩溃/中止/UTF-8 跨块、SSE_TRANSPORT 页面错误解析和立即上报，以及 CLI 读完 stdin 最终配置后才构造桥接的时序回归、新任务同时携带 `prompt` 和 `jobId` 时必须提交而不是误走只读恢复的分流回归。快照新增覆盖：任务键清洗与防碰撞、逐次增长原子写入与单调不回退、最终全文权威覆盖及迟到错误不降级、interrupt 幂等并保留原文和真实错误元数据、Markdown/元数据写盘失败的 `save_error` 与恢复重试、只清本任务快照；`waitAnswer` / `poll` 在错误帧前保留最后正文、完成时写 `completed`，`ask` 回调带实时落盘信息；工具结果的保存字段映射与警告渲染、首次事件即失败仍带路径和错误码、后台失败保留快照并可缓存、完成备份另存、显式取消删快照；真实子进程夹具覆盖 `generating` 与立即/后续 `failed` 事件的保存字段与失败明细；`runScript` 收到同一后台任务的后续 `generating` 进度时会更新已交出的 stage，续取超时和未完成时的误发新 prompt 都返回最新的 `partial_chars` / `saved_chars`（不是首次的旧值），保存错误的出现与恢复也会同步反映；另检查 CLI 周期上报进度并在结束时清理定时器。真实失败路径回归会直接启动 `tools/chat.mjs`（不连接 CDP，`autoLaunch:false`），要求输出带 `status:"failed"` 的结构化 `result` 和真实错误，而不是让 `ReferenceError` 堆栈落到 stderr；这防止 `savedFields` 等失败上报代码被错误地限制在 `try` 作用域内，导致已经保存的正文和真实错误码都在失败时丢失。
