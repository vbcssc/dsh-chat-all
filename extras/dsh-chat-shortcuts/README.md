# dsh-chat-shortcuts

把桌面上那几个 chat 快捷方式搬到另一台 Windows 电脑。

## 为什么不能直接拷 .lnk

本机桌面上八个 chat 快捷方式分两类：六个自建 Chrome 包装、两个客户端安装器建的。

| 快捷方式 | 类型 | 指向 |
|---|---|---|
| 千问 | 自建 Chrome `--app` 包装 | `chrome.exe`，端口 9333，`chrome-profile` |
| DeepSeek Chat | 同上 | 端口 9337，`chrome-profile-deepseek` |
| MiniMax Code | 同上 | 端口 9335，`chrome-profile-minimax` |
| Qwen4-Max | 同上 | 端口 9336，`chrome-profile-qwplatform` |
| ima 网页版 | 自建 Chrome `--app` 包装 | `chrome.exe`，端口 9339，`chrome-profile-ima` |
| 智谱清言 | 自建 Chrome `--app` 包装 | `chrome.exe`，端口 9340，`chrome-profile-chatglm` |
| 豆包 | 客户端安装器建的 | `E:\software\Doubao\Doubao.exe` |
| ima（官方客户端） | 客户端安装器建的 | `E:\software\ima.copilot\ima.copilot.exe` |

前六个自建 `.lnk` 里写死了三样本机路径：

- `--user-data-dir="C:\Users\Administrator\AppData\Local\dsh\chrome-profile-xxx"`（带用户名）
- 目标 `C:\Program Files\Google\Chrome\Application\chrome.exe`
- 图标 `C:\Users\Administrator\AppData\Local\dsh\*.ico`（图标是单独的文件，不在 `.lnk` 里）

换到一台用户名不同、Chrome 装在别处、或者没有 E 盘的电脑，拷过去的 `.lnk` 会指到不存在的路径。所以在新机上**重建**，而不是拷 `.lnk`。

## 用法

前提：新电脑装了 Google Chrome。

1. 把整个 `dsh-chat-shortcuts` 文件夹拷到新电脑任意位置（不要只拷 `.lnk`）。
2. 双击 `install.cmd`。它用 Windows 自带的 PowerShell 5.1，不需要装 pwsh 7。
   也可以在终端里跑：

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\Install-ChatShortcuts.ps1
   ```

3. 脚本会：
   - 自动找 `chrome.exe`：标准安装路径 → 32 位路径 → 当前用户目录安装 → 注册表 App Paths；找不到会报错，此时用 `-ChromeExe <完整路径>` 显式指定。
   - 把 `icons\*.ico` 复制到 `%LOCALAPPDATA%\dsh\`。
   - 在桌面生成 6 个快捷方式。`--user-data-dir` 和图标路径都取**当前用户**的 `%LOCALAPPDATA%`，不写死用户名。

可选参数：

| 参数 | 作用 |
|---|---|
| `-WhatIf` | 只打印将创建什么，不写任何文件、不建目录 |
| `-Desktop <目录>` | 生成到哪个目录（默认真实桌面，测试时可指到临时目录） |
| `-ChromeExe <路径>` | Chrome 不在标准位置时显式指定 |

## 生成的六个快捷方式

参数格式统一是：

```
chrome.exe --app=<url> --user-data-dir="<当前用户的 LOCALAPPDATA>\dsh\<profile>" --no-first-run --no-default-browser-check --remote-debugging-port=<port>
```

| 快捷方式 | URL | 配置目录（`%LOCALAPPDATA%\dsh\` 下） | 调试端口 | 图标 |
|---|---|---|---|---|
| 千问 | `https://www.qianwen.com/chat` | `chrome-profile` | 9333 | `qwen.ico` |
| DeepSeek Chat | `https://chat.deepseek.com/` | `chrome-profile-deepseek` | 9337 | `deepseek.ico` |
| MiniMax Code | `https://agent.minimax.cn/` | `chrome-profile-minimax` | 9335 | `minimax.ico` |
| Qwen4-Max | `https://platform.qianwenai.com/try-ai/chat?models=qwen4-max&entry=chat&scene=chat` | `chrome-profile-qwplatform` | 9336 | `qwplatform.ico` |
| ima 网页版 | `https://ima.qq.com/` | `chrome-profile-ima` | 9339 | `ima.ico` |
| 智谱清言 | `https://chatglm.cn/` | `chrome-profile-chatglm` | 9340 | `chatglm.ico` |

**千问的地址与原机桌面那个不同**：原机是 `https://www.qianwen.com/`，脚本里写的是 `/chat`。根路径会 302 到「千问Go!」的个人助理工作台（placeholder「今天一起做点什么？」，没有「添加附件」按钮）；`/chat` 才是带附件的问答界面，也是插件 `dsh-qwen-chat` 配置的 `homeUrl`。想保持原来的地址，改脚本里 `$apps` 第一条的 `Url` 即可。

端口号和配置目录名与 `dsh-*-chat` 插件 `cordis.patch.yml` 里写的一致，所以从桌面打开的那个窗口插件能直接接管，不会另起一个 Chrome。

智谱清言（`dsh-chatglm-chat`）默认访客就能文字对话；桌面窗口与插件共用 `chrome-profile-chatglm`。附件上传会要求登录，插件本身走文本注入，不依赖附件上传。`chatglm.ico` 取自官网 `https://chatglm.cn/favicon.ico` 并封装成含 16/24/32/48px 的 Windows ICO。

## 豆包和 ima 官方客户端

这两个是客户端软件，不是 Chrome 包装。在新电脑上装好客户端后，安装器会自己建桌面快捷方式，本包不处理。

注意 ima 有两个不同的东西，别混：

- **`ima 网页版`**（本包生成）—— Chrome `--app` 打开 `ima.qq.com`，端口 9339。插件 `ima_chat` 驱动的就是这个，两者共用 `chrome-profile-ima` 这一份登录态，所以登录一次两边都通。
- **`ima`**（官方客户端，`E:\software\ima.copilot\ima.copilot.exe`）—— 独立桌面程序。它的远程调试在编译时被禁掉了（带 `--remote-debugging-port` 启动会直接报「DevTools remote debugging is disallowed by the system admin.」），插件驱动不了，所以才走网页版。两者可以同时存在，互不影响。

要让 `dsh-doubao-chat` 插件能接管，豆包得带 `--remote-debugging-port=9225` 启动，且 Target 要指向 `app\Doubao.exe` 主程序而不是 launcher（见该插件 README 的「让豆包常驻调试端口」）。

## 登录态不会跟着走

快捷方式只是打开窗口。每个窗口的登录态存在各自的 `chrome-profile-*` 目录里，Chrome 用 Windows DPAPI 加密、绑定当前用户，拷到另一台电脑解不开。需要登录的功能在新机首次打开相应 chat 后登录一次，之后长期复用；智谱清言与千问 AI 平台体验页的访客文字对话可直接使用，但仍建议登录一次以获得自己的历史与可用额度。脚本会建空的配置目录，Chrome 首次启动在里面初始化。

## 如果还要在新电脑上用 DSH 的 chat 工具

这只是桌面快捷方式。要在 DSH 里用 `chatglm_chat` / `ima_chat` / `deepseek_chat` / `qwen_chat` 等工具，还得在新电脑装 DSH 和 `dsh-chat-all` 聚合插件（`github.com/vbcssc/dsh-chat-all`，内含八个 `dsh-*-chat` 子包）。注意两件事：

- profile 的 `package.json` 里插件 `link:` 路径是 `D:/docker_and_big_models/...`，换机器要改成新位置，或者 `dsh plugin add` 重新装。
- 插件的 `chromeExe` 默认是 `C:\Program Files\Google\Chrome\Application\chrome.exe`。新机 Chrome 装在别处的话要改插件配置——脚本找 Chrome 是自动的，插件不是。

另外：stepfun（9338）没有桌面快捷方式，它的 Chrome 由插件自动拉起，不需要迁移。
