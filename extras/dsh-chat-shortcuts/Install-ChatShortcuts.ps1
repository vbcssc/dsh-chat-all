#Requires -Version 5.1
<#
.SYNOPSIS
  在任意 Windows 电脑上重建六个 chat 的桌面快捷方式（Chrome --app 包装）。

.DESCRIPTION
  快捷方式 .lnk 里写死了用户名、盘符和 Chrome 安装路径，直接拷到另一台电脑常会失效。
  这个脚本在新机上用本机路径重新生成六个快捷方式，并把同目录 icons\ 下的图标
  复制到 %LOCALAPPDATA%\dsh\（图标不能留在包目录里，包被挪走图标就丢了）。

  六个快捷方式：
    千问 / DeepSeek Chat / MiniMax Code / Qwen4-Max / ima 网页版 / 智谱清言

  豆包、ima 是客户端软件，安装时自己会建桌面快捷方式，本脚本不管。

.PARAMETER Desktop
  生成到哪个目录。默认当前用户的桌面（支持 OneDrive 重定向后的桌面）。
  测试时可以指到一个临时目录，不影响真实桌面。

.PARAMETER ChromeExe
  Chrome 主程序路径。不传会自动探测：标准安装路径、当前用户安装、注册表 App Paths。

.PARAMETER WhatIf
  只打印将创建的快捷方式，不写任何文件。
#>
[CmdletBinding()]
param(
  [string]$Desktop = '',
  [string]$ChromeExe = '',
  [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'
if (-not $Desktop) { $Desktop = [Environment]::GetFolderPath('Desktop') }
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$iconsSource = Join-Path $scriptDir 'icons'

function Find-ChromeExe {
  param([string]$Explicit)
  if ($Explicit) {
    if (Test-Path -LiteralPath $Explicit) { return $Explicit }
    throw "指定的 Chrome 不存在：$Explicit"
  }
  $pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe')
  )
  if ($pf86) { $candidates += (Join-Path $pf86 'Google\Chrome\Application\chrome.exe') }
  $candidates += (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  $keys = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe'
  )
  foreach ($k in $keys) {
    $item = Get-Item -LiteralPath $k -ErrorAction SilentlyContinue
    if ($item) {
      $v = $item.GetValue('')
      if ($v -and (Test-Path -LiteralPath $v)) { return $v }
    }
  }
  throw '没有找到 Chrome。请先安装 Chrome，或用 -ChromeExe 指定 chrome.exe 的完整路径。'
}

# 六个快捷方式的定义。改端口时要和插件 cordis.patch.yml 里的 cdpPort 保持一致，
# 这样桌面打开的那个窗口插件能直接接管（同一个调试端口 + 同一个配置目录）。
$apps = @(
  [pscustomobject]@{ Name = '千问';          Url = 'https://www.qianwen.com/chat'; Profile = 'chrome-profile';           Port = 9333; Icon = 'qwen.ico';       Desc = '千问网页版（对话界面）' }
  [pscustomobject]@{ Name = 'DeepSeek Chat'; Url = 'https://chat.deepseek.com/';  Profile = 'chrome-profile-deepseek';  Port = 9337; Icon = 'deepseek.ico';   Desc = 'DeepSeek 网页版' }
  [pscustomobject]@{ Name = 'MiniMax Code';  Url = 'https://agent.minimax.cn/';    Profile = 'chrome-profile-minimax';   Port = 9335; Icon = 'minimax.ico';    Desc = 'MiniMax Code 网页版' }
  [pscustomobject]@{ Name = 'Qwen4-Max';     Url = 'https://platform.qianwenai.com/try-ai/chat?models=qwen4-max&entry=chat&scene=chat'; Profile = 'chrome-profile-qwplatform'; Port = 9336; Icon = 'qwplatform.ico'; Desc = '千问 AI 平台体验页' }
  [pscustomobject]@{ Name = 'ima 网页版';    Url = 'https://ima.qq.com/';           Profile = 'chrome-profile-ima';       Port = 9339; Icon = 'ima.ico';        Desc = 'ima 网页版（Chrome 独立窗口）' }
  [pscustomobject]@{ Name = '智谱清言';      Url = 'https://chatglm.cn/';           Profile = 'chrome-profile-chatglm';    Port = 9340; Icon = 'chatglm.ico';    Desc = '智谱清言 ChatGLM 网页版（访客可对话）' }
)

$chrome = Find-ChromeExe -Explicit $ChromeExe
$iconDir = Join-Path $env:LOCALAPPDATA 'dsh'

if (-not $WhatIf) {
  if (-not (Test-Path -LiteralPath $Desktop)) { New-Item -ItemType Directory -Path $Desktop -Force | Out-Null }
  if (-not (Test-Path -LiteralPath $iconDir)) { New-Item -ItemType Directory -Path $iconDir -Force | Out-Null }
  if (Test-Path -LiteralPath $iconsSource) {
    Get-ChildItem -LiteralPath $iconsSource -Filter *.ico | ForEach-Object {
      Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $iconDir $_.Name) -Force
    }
  } else {
    Write-Warning "没有找到图标目录 $iconsSource，快捷方式会用 Chrome 默认图标。"
  }
}

$shell = New-Object -ComObject WScript.Shell
foreach ($a in $apps) {
  $linkPath = Join-Path $Desktop ($a.Name + '.lnk')
  $profileDir = Join-Path $iconDir $a.Profile
  $arguments = '--app={0} --user-data-dir="{1}" --no-first-run --no-default-browser-check --remote-debugging-port={2}' -f $a.Url, $profileDir, $a.Port
  if ($WhatIf) {
    Write-Host "[WhatIf] $linkPath"
    Write-Host "         $arguments"
    continue
  }
  if (-not (Test-Path -LiteralPath $profileDir)) { New-Item -ItemType Directory -Path $profileDir -Force | Out-Null }
  $sc = $shell.CreateShortcut($linkPath)
  $sc.TargetPath = $chrome
  $sc.Arguments = $arguments
  $sc.WorkingDirectory = Split-Path -Parent $chrome
  $iconFile = Join-Path $iconDir $a.Icon
  if (Test-Path -LiteralPath $iconFile) { $sc.IconLocation = "${iconFile},0" }
  $sc.Description = $a.Desc
  $sc.Save()
  Write-Host "已创建：$linkPath"
}

Write-Host ''
Write-Host "Chrome：$chrome"
Write-Host "图标目录：$iconDir"
if (-not $WhatIf) {
  Write-Host '访客可直接对话的窗口无需登录；需要历史、附件等功能时请在各窗口自行登录一次（登录态存在各自的 chrome-profile-* 目录里）。'
  Write-Host '豆包和 ima 官方客户端是客户端软件，装上后会自己建桌面快捷方式，本脚本不管。'
}
