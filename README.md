# dsh-chat-all

七个 chat 插件集中到一个仓库：**仓库根这个包就是聚合壳 `dsh-chat-all`**，子插件在 `packages/` 下，桌面快捷方式迁移包在 `extras/` 下。

聚合壳本身不注册任何工具，它是一张 `cordis.patch.yml`：把七个子插件逐条 `insert` 进 profile。**一个 bundle 挂七个子插件，每个子插件仍是一条独立配置行**，可以单独 `enabled: false`；子包也都保留了自己的 `dsh.bundle` 声明，所以也可以完全不用壳、只装其中一个。

## 目录

```
package.json             壳的清单：name=dsh-chat-all，dsh.bundle → ./cordis.patch.yml
lib/index.js             壳的代码（空插件，只为能被 import 和 apply）
cordis.patch.yml         壳的 patch（生成，8 条 insert）
aggregate.json           子插件清单（唯一事实源：包名、默认配置、字段注释）
scripts/aggregate.mjs    从 aggregate.json 生成 8 份 cordis.patch.yml
packages/
  dsh-deepseek-chat/     DeepSeek 网页版
  dsh-doubao-chat/       豆包桌面客户端（Electron）
  dsh-ima-chat/          腾讯 ima 网页版
  dsh-minimax-chat/      MiniMax Code
  dsh-qwen-chat/         千问网页版
  dsh-qwen-ai-chat/      Qwen4-Max 体验页
  dsh-stepfun-chat/      Step 5
extras/dsh-chat-shortcuts/   桌面快捷方式迁移包（图标 + 安装脚本）
```

**壳为什么在仓库根**：DSH 的安装器读的是「你给的那个路径下的 `package.json`」，要求里面有 `dsh.bundle`。壳如果在 `packages/dsh-chat-all/`，那么无论是从仓库根装、还是从 GitHub 地址装，都会报 `declares no dsh.bundle`（读到的根 `package.json` 是 monorepo 管理器的）。把壳放到根，仓库根就是可安装的包。

## 七个子插件

| 子插件 | 形态 | 端口 | 壳内默认 |
|---|---|---|---|
| `dsh-doubao-chat` | 豆包桌面客户端（Electron + CDP） | 9225 | 开 |
| `dsh-qwen-chat` | 千问网页版，要登录、有历史会话 | 9333 | 开 |
| `dsh-qwen-ai-chat` | Qwen4-Max 体验页，免登录、单会话 | 9336 | 开 |
| `dsh-ima-chat` | ima 网页版，默认 Hy4 + 深度思考 | 9339 | 开 |
| `dsh-deepseek-chat` | DeepSeek 网页版 | 9337 | **关** |
| `dsh-minimax-chat` | MiniMax Code，任务式 | 9335 | **关** |
| `dsh-stepfun-chat` | Step 5，任务式 | 9338 | **关** |

后三个在整合前本机就没有挂载，所以清单里标了 `"enabledInBundle": false`——它们照样装好、照样能一条配置启用，只是重启后不会突然出现在工具面里。想用哪个，把根目录 `cordis.patch.yml` 里对应行的 `enabled` 改成 `true`（或直接在 `aggregate.json` 里删掉那个 `enabledInBundle` 再重新生成）。

## 清单与生成

`aggregate.json` 是唯一事实源：每行一个子插件，带包名、默认配置和每个字段的中文注释。`scripts/aggregate.mjs` 从它生成两处产物：

1. `cordis.patch.yml`（仓库根）—— 聚合壳，8 条 insert（壳自己 + 七个子插件），行 id 带 `chat-` 前缀；
2. `packages/<子包>/cordis.patch.yml` —— 子包单独安装时用，1 条 insert，id 等于包名。

一份清单两个产物，是为了让「整包挂载」和「只装一个」共用同一套默认配置，不会出现壳里改了端口、子包那份还停在旧值。

```sh
pnpm run aggregate          # 重新生成
pnpm run aggregate:check    # 只校验：产物与清单不一致时退出码 1
pnpm run test               # 七个子包的离线测试（121 项）
pnpm run check              # 上面两件事
```

改完 `aggregate.json` 一定要跑一次 `pnpm run aggregate`，两处产物会一起更新。生成文件带 `AUTO-GENERATED` 头，不要手改。

行 id 用 `chat-` 前缀（`chat-deepseek`、`chat-ima`…）是为了和子包单独安装时的 id（等于包名）区分开：两种挂法可以同时存在而不撞 id。代价是配置里看到的行名不是包名——对照表就是上面那张表。

## 安装到 profile（本地 link，不发 npm）

子包没有外部依赖，全部用本地 `link:`：

```sh
# 1) 克隆/更新本仓库后，先在仓库里装一次 workspace（建 node_modules 下的子包链接）
cd D:/docker_and_big_models/开源仓库-分析区/dsh-chat-all
pnpm install

# 2) 装聚合壳 —— link 到仓库根，不是 packages/ 下面
cd ~/.dsh/profiles/desktop
dsh plugin add "link:D:/docker_and_big_models/开源仓库-分析区/dsh-chat-all"
```

也可以不走命令行：桌面端的「添加插件」对话框里，**本地目录填仓库根**，或者直接填 GitHub 地址 `vbcssc/dsh-chat-all`——两种都指向根包 `dsh-chat-all`。装完再把那七个子包的 `link:` 留在 profile 里（壳的 patch 按包名 insert，解析要从 profile 的 `node_modules` 找得到）；子包本身已经在壳的 `node_modules` 里，profile 那条属于双保险。

然后编辑 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles`：删掉原来那几条 chat 包名，换成一条 `dsh-chat-all`。重启 DSH 生效。

只想要其中一个子插件、不要聚合壳时：`dsh plugin add "link:.../packages/dsh-ima-chat"`，再把 `dsh-ima-chat` 加进 `bundles`——走的是子包自己那份 patch，配置与壳里那一行相同。

**重启 DSH 前先关掉这些 chat 自己的 Chrome 窗口**：Chrome 被强制结束会让未落盘的登录态丢失（profile 会记成 `Crashed`），下次得重新登录。点窗口关闭是正常退出。

## 与七个独立仓库的关系

这七个包原来各是一个仓库（`vbcssc/dsh-deepseek-chat` 等），**那些仓库原样保留、只读归档**，不再接受新改动。本仓库的 `packages/` 是唯一开发源；历史从导入那一笔提交开始，要查更早的提交去老仓库。

`extras/dsh-chat-shortcuts` 同理来自独立的 `dsh-chat-shortcuts` 包。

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

新增子插件时先挑一个没被占用的端口，同时改 `aggregate.json`、子包 `lib/index.js` 的 `DEFAULTS`、README 里的这张表和桌面快捷方式包。

## 测试

```sh
pnpm run test          # 全部
pnpm -C packages/dsh-ima-chat test   # 单个
```

七个子包都是离线测试（不连 CDP）：配置合并、工具注册、schema、参数校验、纯函数解析。真实调用要连 Chrome，不在测试里跑。
