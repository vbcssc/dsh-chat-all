# dsh-chat-all

八个 chat 插件集中到一个仓库：**仓库根这个包就是聚合壳 `dsh-chat-all`**，子插件在 `packages/` 下，桌面快捷方式迁移包在 `extras/` 下。

聚合壳本身不注册任何工具。它的 `cordis.patch.yml` 先插入壳自身，再把八个子插件逐条 `insert` 进 profile。**一个 bundle 挂八个子插件，每个子插件仍是一条独立配置行**，可以单独 `enabled: false`；子包也都保留了自己的 `dsh.bundle` 声明，所以也可以完全不用壳、只装其中一个。

## 目录

```
package.json             壳的清单：name=dsh-chat-all，dsh.bundle → ./cordis.patch.yml
lib/index.js             壳的代码（空插件，只为能被 import 和 apply）
cordis.patch.yml         壳的 patch（生成：壳自身 1 条 + 八个子插件各 1 条，共 9 条 insert）
aggregate.json           子插件清单（唯一事实源：包名、默认配置、字段注释）
scripts/aggregate.mjs    从 aggregate.json 生成聚合壳和八个子包的 cordis.patch.yml
packages/
  dsh-chatglm-chat/      智谱清言 ChatGLM 网页版（chatglm.cn，可选 GLM-5.3 / GLM-5.3-Flash 与三档思考强度、访客文字对话、文件正文注入）
  dsh-deepseek-chat/     DeepSeek 网页版
  dsh-doubao-chat/       豆包桌面客户端（Electron）
  dsh-ima-chat/          腾讯 ima 网页版
  dsh-minimax-chat/      MiniMax Code
  dsh-qwen-chat/         千问网页版
  dsh-qwen-ai-chat/      Qwen4-Max 体验页
  dsh-stepfun-chat/      Step 5
extras/dsh-chat-shortcuts/   桌面快捷方式迁移包（六个 Chrome 自建项 + 官方客户端说明，含图标与安装脚本）
```

**壳为什么在仓库根**：DSH 的安装器读的是「你给的那个路径下的 `package.json`」，要求里面有 `dsh.bundle`。壳如果在 `packages/dsh-chat-all/`，那么无论是从仓库根装、还是从 GitHub 地址装，都会报 `declares no dsh.bundle`（读到的根 `package.json` 是 monorepo 管理器的）。把壳放到根，仓库根就是可安装的包。

## 八个子插件

| 子插件 | 形态 | 端口 | 壳内默认 |
|---|---|---|---|
| `dsh-doubao-chat` | 豆包桌面客户端（Electron + CDP） | 9225 | 开 |
| `dsh-qwen-chat` | 千问网页版，要登录、有历史会话 | 9333 | 开 |
| `dsh-qwen-ai-chat` | Qwen4-Max 体验页，免登录、单会话 | 9336 | 开 |
| `dsh-ima-chat` | ima 网页版，默认 Hy4 + 深度思考 | 9339 | 开 |
| `dsh-chatglm-chat` | 智谱清言 ChatGLM 网页版；可选 `GLM-5.3-Flash` / `GLM-5.3` 与 `low` 快速 / `high` 深度 / `max` 极致思考强度，访客文字对话、纯文本文件正文注入 | 9340 | 开 |
| `dsh-deepseek-chat` | DeepSeek 网页版 | 9337 | **关** |
| `dsh-minimax-chat` | MiniMax Code，任务式 | 9335 | **关** |
| `dsh-stepfun-chat` | Step 5，任务式 | 9338 | **关** |

后三个在整合前本机就没有挂载，所以清单里标了 `"enabledInBundle": false`——它们照样装好、照样能一条配置启用，只是重启后不会突然出现在工具面里。想用哪个，把根目录 `cordis.patch.yml` 里对应行的 `enabled` 改成 `true`（或直接在 `aggregate.json` 里删掉那个 `enabledInBundle` 再重新生成）。新增的智谱清言默认 `enabled: true`，聚合壳、子包单独安装和桌面快捷方式都使用 `9340` 端口与 `chrome-profile-chatglm` 专用 profile。它的 `model` 与 `reasoningEffort` 默认留空，沿用共享专用窗口页面当前选择；可按配置固定，或用 `chatglm_chat` 单次的 `model`、`reasoning_effort` 覆盖。

`dsh-chatglm-chat` 的工具、配置、输入上限、错误与快照恢复细节见 [子包 README](packages/dsh-chatglm-chat/README.md)。

## 清单与生成

`aggregate.json` 是唯一事实源：每行一个子插件，带包名、默认配置和每个字段的中文注释。`scripts/aggregate.mjs` 从它生成两类 `cordis.patch.yml`：

1. `cordis.patch.yml`（仓库根）—— 聚合壳：先为壳自身出一条 insert（`id: dsh-chat-all`），再为八个子插件各出一条，共 9 条；子插件行 id 带 `chat-` 前缀。
2. `packages/<子包>/cordis.patch.yml` —— 八个子包各自单独安装时用，每份 1 条 insert，id 等于包名，默认 `enabled: true`；壳内默认关闭的包，单独安装时也不自动关。

一份清单写出这些产物，是为了让「整包挂载」和「只装一个」共用同一套默认配置，不会出现壳里改了端口、子包那份还停在旧值。

```sh
pnpm run aggregate          # 重新生成根壳和八份子包 patch
pnpm run aggregate:check    # 只校验：产物与清单不一致时退出码 1
pnpm run test               # 八个子包的离线测试（当前实测 276 项通过）
pnpm run check              # aggregate:check + 全部离线测试
```

改完 `aggregate.json` 一定要跑一次 `pnpm run aggregate`，产物会一起更新。生成文件带 `AUTO-GENERATED` 头，不要手改。2026-12-25 在本机实跑 `pnpm run aggregate:check`（9 份补丁与清单同步）与 `pnpm test`，两者退出码均为 0：八个包共 303 项，通过 303，失败 0；其中 `dsh-chatglm-chat` 97 项（49 项通用插件与全链路行为 + 48 项 ChatGLM 专属，包含新增的模型/思考强度选择与登录要求）。

行 id 用 `chat-` 前缀（`chat-chatglm`、`chat-deepseek`、`chat-ima`…）是为了和子包单独安装时的 id（等于包名）区分开：两种挂法用不同 id，配置上不会撞行名。代价是配置里看到的行名不是包名——对照表就是上面那张表。不要在同一 profile 同时启用聚合的 `chat-chatglm` 行和单独挂载的 `dsh-chatglm-chat` 行，否则同名工具会被重复注册。

## 安装到 profile（本地 link，不发 npm）

子包没有外部 npm 依赖，全部用本地 `link:`：

```sh
# 1) 克隆/更新本仓库后，先在仓库里装一次 workspace（建 node_modules 下的子包链接）
cd D:/docker_and_big_models/开源仓库-分析区/dsh-chat-all
pnpm install

# 2) 装聚合壳 —— link 到仓库根，不是 packages/ 下面
cd ~/.dsh/profiles/desktop
dsh plugin add "link:D:/docker_and_big_models/开源仓库-分析区/dsh-chat-all"
```

也可以不走命令行：桌面端的「添加插件」对话框里，**本地目录填仓库根**，或者直接填 GitHub 地址 `vbcssc/dsh-chat-all`——两种都指向根包 `dsh-chat-all`。装完把各个子包的 `link:` 留在 profile 里（壳的 patch 按包名 insert，解析要从 profile 或聚合壳自己的 `node_modules` 找得到）；`pnpm install` 后聚合壳自己的 `node_modules` 已有全部八个 workspace 链接，profile 里每条直接 link 属于双保险。

本机 `C:/Users/Administrator/.dsh/profiles/desktop` 已做接线：`dsh-chat-all` 和 `dsh-chatglm-chat` 都在 `dependencies`，`dsh.profile.bundles` 包含聚合壳 `dsh-chat-all`，壳自己的 `node_modules/dsh-chatglm-chat` 与 profile 的直接 junction 都已建立。profile 里原来对 `chat-qwen` 等旧行的显式设置保持不动；新增的 `chat-chatglm` 在生成的根壳中默认 enabled，没有显式停用它。

编辑 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` 时，不要同时列同一个包的多个挂法，按聚合壳或独立子包二选一。重启 DSH 后才会重新装配工具表；离线测试与真实 CLI 成功不等于当前宿主进程内已经热更新。只想要其中一个子插件、不要聚合壳时：走子包 `link:.../packages/dsh-ima-chat`（或 `dsh-chatglm-chat`），再把包名加进 `bundles`，使用子包自己那份 patch。

**重启 DSH 前先关掉要重启的 chat 自己的 Chrome 窗口（如果重启流程会结束它）**：Chrome 被强制结束会让未落盘的登录态丢失，下次得重新登录。点窗口关闭是正常退出。智谱清言真实联调用的专用 Chrome 可以保留运行，后续 `chatglm_chat` 会在 9340 端口接上；窗口正常关闭后，下次工具调用可按 `autoLaunch: true` 自动重新拉起。该窗口的访客会话在连续探测后已被平台要求扫码或手机号登录；新插件会快速报告 `LOGIN_REQUIRED`，请在共享的专用窗口自行完成登录后再发新提问，不要绕过登录层。

## 与旧独立仓库的关系

原来的七个包（DeepSeek、豆包、ima、MiniMax、千问网页版、Qwen4-Max、Step）此前各是一个仓库（`vbcssc/dsh-deepseek-chat` 等），**那些仓库原样保留、只读归档**，不再接受新改动。本仓库的 `packages/` 是它们当前唯一开发源；历史从导入那一笔提交开始，要查更早的提交去老仓库。

`dsh-chatglm-chat` 是直接在本仓库新增的第八个子包，没有对应的旧独立仓库。它基于同目录 Qwen 网页插件同类架构，但使用 ChatGLM 自己的选择器、CDP 端口、流协议解析、错误处理和测试，不包含 Qwen 专有的思考开关、usage 或 `autoThinking` 字段；它有自己的 `model`、`reasoning_effort` 参数与 `model_name`、`reasoning_effort_name` 实际读回字段，思考强度取页面真实的 `low/high/max` 三档。

`extras/dsh-chat-shortcuts` 同样来自独立的 `dsh-chat-shortcuts` 包，以本仓库内这份为当前开发源。安装器新增「智谱清言」桌面项，图标 `icons/chatglm.ico` 取自 chatglm.cn 官方 favicon 并转换为 Windows 多尺寸 ICO；本机实际桌面已生成并回读 `智谱清言.lnk`，六个自建 Chrome 快捷方式的参数与各自插件默认配置相符。

## 端口分配

| 端口 | 插件 |
|---|---|
| 9225 | 豆包（桌面客户端） |
| 9333 | 千问网页版 |
| 9335 | MiniMax |
| 9336 | Qwen4-Max |
| 9337 | DeepSeek |
| 9338 | Step |
| 9339 | ima |
| 9340 | 智谱清言 ChatGLM |

新增子插件时先挑一个没被占用的端口，同时改 `aggregate.json`、子包 `lib/index.js` 的 `DEFAULTS`、README 里的这张表、`../dsh-chat-limits.md` 的实测记录（如适用）和桌面快捷方式包。

## 测试与真实联调

```sh
pnpm run test                        # 全部八个子包
pnpm -C packages/dsh-chatglm-chat test   # 只跑新子包，97 项
node packages/dsh-chatglm-chat/tools/chat.mjs --help   # 手动 CLI
```

八个子包都是离线测试（不连真实 CDP、不访问网页）：配置合并、工具注册、schema、参数校验、纯函数解析、后台续取/取消、快照原子性与写盘失败等。`dsh-chatglm-chat` 另外用真实 Node 启动 `tools/chat.mjs` 验证离线失败分支和模拟流事件，不向真实站点发送内容。当前实测各包：doubao 17、minimax 18、ima 26、deepseek 18、stepfun 8、chatglm 97、qwen 12、qwen-ai 107，合计 303 通过。

新 ChatGLM 插件的真实联调另记在子包 README：专用访客 Chrome、直接 `ChatGlmBridge` 问答和 CRLF 文件注入、真实插件 CLI 的流式协议发送恰好 80,000 码元输入并最终 completed；这些基础问答发生在访客被要求登录之前。新增模型/思考强度后，真实页面切换与 `chatglm_status` 读回已覆盖两个模型与三档，真实新版 bridge/CLI 触发了 `LOGIN_REQUIRED`；登录后的新组合回答尚未端到端实测。80,000 是单轮输入上限的实测，不是 token 窗口测试；HTTP 429、断流、登录后附件上传和网页端长文摘要策略没有作为已完成项宣称。
