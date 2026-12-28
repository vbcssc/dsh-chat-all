#!/usr/bin/env node
/**
 * 问千问 AI 平台（Qwen4-Max 体验页）并拿回回答。
 *
 *   node tools/chat.mjs --prompt "..." [--file a.c] [--file b.h]
 *   echo '{"prompt":"...","files":["/abs/path.c"]}' | node tools/chat.mjs --stdin-json --json
 *
 * 插件走子进程调它（--stdin-stream-json）。该模式输出一行或多行 JSON 事件：
 *   {"type":"generating","jobId":"...","partialChars":123,"seconds":300,"saved_path":"...","saved_chars":123}
 *   生成期间每次看到新的正文就原子保存到 saved_path；最终 result 同样带 saved_path / saved_chars。
 *   {"type":"result","jobId":"...","ok":true,"status":"completed",...}     // 最终可交付答案
 *   {"type":"result","jobId":"...","ok":false,"error":"...","partial_output":"..."}  // 失败前已落盘的部分正文内联在 partial_output
 * 发出 generating 后进程不退出、不重发，继续在同一个 CDP 连接上收集直到 result。
 * 手动直接运行则一直等到最终完成（等待预算到了会先报进度，不会把半截当答案）。
 */

import { QwenAiBridge, selectChatMode, DEFAULT_PORT, DEFAULT_HOME, DEFAULT_CHROME, DEFAULT_THINKING_BUDGET, MIN_THINKING_BUDGET, MAX_THINKING_BUDGET } from '../lib/bridge.mjs'
import { AnswerCheckpoint, DEFAULT_CHECKPOINT_DIR, readSavedText } from '../lib/checkpoint.mjs'

const HELP = `用法:
  node tools/chat.mjs --prompt "..." [选项]

选项:
  --prompt <文本>        要问的内容
  --file <绝对路径>      随附文件，可重复；文件内容会被读进消息（不是上传）
  --timeout <毫秒>       单次等待预算（默认 180000）；到期仍在生成会继续等，不会丢答案
  --new-visitor        新 prompt 改用全新隔离的访客上下文（不沿用原访客 cna/额度）
  --session <模式>       新 prompt：fresh（默认，刷新成新会话）或 continue（沿用当前健康会话）
  --thinking-budget <整数> 每轮提交前设置的 thinking_budget（默认 16384，范围 1..32768）
  --cdp <端口>           CDP 调试端口（默认 ${DEFAULT_PORT}）
  --cdp-port <端口>      同 --cdp
  --exe <路径>           Chrome 主程序
  --site <url>           站点地址
  --save-dir <目录>      正文快照落盘目录（默认 ~/.dsh/qwen-ai-chat/checkpoints）
  --stdin-json           从 stdin 读 JSON 请求
  --json                 输出 JSON
  -h, --help             显示本帮助
`

const opts = {
  prompt: '',
  files: [],
  timeoutMs: 180000,
  session: 'fresh',
  cdp: DEFAULT_PORT,
  exe: DEFAULT_CHROME,
  site: DEFAULT_HOME,
  newVisitor: false,
  thinkingBudget: DEFAULT_THINKING_BUDGET,
  autoLaunch: true,
  appMode: true,
  profileDir: '',
  saveDir: '',
  streaming: false,
  stdinJson: false,
  json: false,
  jobId: '',
}

const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--prompt': opts.prompt = argv[++i] ?? ''; break
    case '--file': opts.files.push(argv[++i]); break
    case '--timeout': opts.timeoutMs = Number(argv[++i]) || opts.timeoutMs; break
    case '--new-visitor': opts.newVisitor = true; break
    case '--thinking-budget': { const v = Number(argv[++i]); if (!Number.isInteger(v) || v < MIN_THINKING_BUDGET || v > MAX_THINKING_BUDGET) { console.error(`--thinking-budget 只接受 ${MIN_THINKING_BUDGET}..${MAX_THINKING_BUDGET} 的整数`); process.exit(2) } opts.thinkingBudget = v; break }
    case '--session': { const v = String(argv[++i] ?? ''); if (!['fresh', 'continue'].includes(v)) { console.error('--session 只接受 fresh 或 continue'); process.exit(2) } opts.session = v; break }
    case '--cdp': case '--cdp-port': opts.cdp = Number(argv[++i]) || DEFAULT_PORT; break
    case '--exe': opts.exe = argv[++i]; break
    case '--site': opts.site = argv[++i]; break
    case '--save-dir': opts.saveDir = argv[++i] || ''; break
    case '--stdin-json': opts.stdinJson = true; break
    case '--stdin-stream-json': opts.stdinJson = true; opts.streaming = true; break
    case '--json': opts.json = true; break
    case '-h': case '--help': console.log(HELP); process.exit(0); break
    default:
      if (a.startsWith('-')) { console.error(`未知参数: ${a}\n${HELP}`); process.exit(2) }
  }
}

const out = (obj) => {
  if (opts.json || opts.stdinJson) { console.log(JSON.stringify(obj)); return }
  if (!obj.ok) {
    console.error(`失败: ${obj.error}`)
    if (obj.saved_path) console.error(`已保留部分输出 ${obj.saved_chars} 字符：${obj.saved_path}`)
    return
  }
  console.log(obj.answer)
  console.error(`— ${obj.seconds.toFixed(1)}s  ${obj.message_chars} 字符` +
    (obj.files?.length ? `  文件：${obj.files.join(', ')}` : '') +
    (obj.saved_path ? `  已保存：${obj.saved_path}` : ''))
}

// stdin 里的端口、profileDir 和开关会覆盖默认 opts，桥接必须在这之后构造。
let bridge = null
let checkpoint = null
let progressTimer = null
let progressSince = 0

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

const stage = (obj) => {
  // 插件父进程按行读 stdout；generating 之后同一通道还会送来最终 result。
  process.stdout.write(JSON.stringify(obj) + '\n')
}

// 成功和失败分支都要上报快照字段；必须定义在 try 外，catch 才能访问。
function savedFields(info) {
  const fields = {}
  if (info?.saved && info.savedChars > 0) {
    fields.saved_path = info.path
    fields.saved_chars = info.savedChars
  }
  if (info?.saveError) fields.save_error = info.saveError
  return fields
}

try {
  if (opts.stdinJson) {
    const raw = await readStdin()
    const j = raw.trim() ? JSON.parse(raw) : {}
    // 两个任务的输入互斥；子进程不读磁盘里的父进程任务表，只接收明确下发的 jobId。
    if (j.jobId !== undefined) opts.jobId = String(j.jobId)
    if (j.prompt !== undefined) opts.prompt = String(j.prompt)
    if (Array.isArray(j.files)) opts.files = j.files.map((x) => String(x ?? '')).filter(Boolean)
    if (Number(j.timeoutMs) > 0) opts.timeoutMs = Number(j.timeoutMs)
    if (Number(j.cdpPort) > 0) opts.cdp = Number(j.cdpPort)
    if (typeof j.chromeExe === 'string' && j.chromeExe) opts.exe = j.chromeExe
    if (typeof j.homeUrl === 'string' && j.homeUrl) opts.site = j.homeUrl
    if (typeof j.profileDir === 'string' && j.profileDir.trim()) opts.profileDir = j.profileDir.trim()
    if (typeof j.saveDir === 'string' && j.saveDir.trim()) opts.saveDir = j.saveDir.trim()
    if (j.newVisitor !== undefined) { if (typeof j.newVisitor !== 'boolean') throw new Error('newVisitor 必须是布尔值'); opts.newVisitor = j.newVisitor }
    if (j.thinkingBudget !== undefined) { const v = Number(j.thinkingBudget); if (!Number.isInteger(v) || v < MIN_THINKING_BUDGET || v > MAX_THINKING_BUDGET) throw new Error(`thinkingBudget 只接受 ${MIN_THINKING_BUDGET}..${MAX_THINKING_BUDGET} 的整数`); opts.thinkingBudget = v }
    if (j.session !== undefined) { if (!['fresh', 'continue'].includes(j.session)) throw new Error('session 只能是 fresh 或 continue'); opts.session = j.session }
    if (j.autoLaunch !== undefined) opts.autoLaunch = Boolean(j.autoLaunch)
    if (j.appMode !== undefined) opts.appMode = Boolean(j.appMode)
  }
  if (opts.newVisitor && opts.session === 'continue') throw new Error('new_visitor 创建的是全新空白访客上下文，不能与 session=continue 同用；原问题请用 session=fresh 并带齐上下文')

  bridge = new QwenAiBridge({
    port: opts.cdp,
    chromeExe: opts.exe,
    homeUrl: opts.site,
    timeoutMs: opts.timeoutMs,
    newVisitor: opts.newVisitor === true,
    thinkingBudget: opts.thinkingBudget,
    autoLaunch: opts.autoLaunch,
    appMode: opts.appMode,
    ...(opts.profileDir ? { profileDir: opts.profileDir } : {}),
  })

  checkpoint = new AnswerCheckpoint({
    dir: opts.saveDir || DEFAULT_CHECKPOINT_DIR,
    jobId: opts.jobId || `manual-${process.pid}-${Date.now()}`,
  })
  const onGenerating = async ({ partialChars, seconds, checkpoint: cp, heartbeat }) => {
    const disk = savedFields(cp || checkpoint.info())
    const hb = heartbeat || bridge.readHeartbeat({ visibleChars: partialChars })
    const quota = bridge.readQuota()
    const targetId = bridge.targetId || bridge.session?.target?.id || ''
    const telemetry = { ...(hb ? { heartbeat: hb } : {}), ...(quota ? { quota } : {}), ...(targetId ? { targetId } : {}) }
    if (opts.streaming) {
      stage({ type: 'generating', jobId: opts.jobId, partialChars, seconds, ...disk, ...telemetry })
      // 首次预算到期后本进程仍在原连接上收集；周期性把快照进度报给父进程，
      // 否则模型用 job_id 续取时只能看到第一次 generating 的旧进度。
      if (!progressTimer) {
        progressSince = Date.now() - seconds * 1000
        progressTimer = setInterval(() => {
          const tick = async () => {
            await bridge.refreshQuota().catch(() => {})
            if (!progressTimer) return
            const info = checkpoint.info()
            const liveQuota = bridge.readQuota()
            stage({ type: 'generating', jobId: opts.jobId, partialChars: info.chars, seconds: (Date.now() - progressSince) / 1000, ...savedFields(info), heartbeat: bridge.readHeartbeat({ visibleChars: info.chars }), ...(liveQuota ? { quota: liveQuota } : {}), ...(bridge.targetId ? { targetId: bridge.targetId } : {}) })
          }
          tick().catch(() => {})
        }, 1000)
        progressTimer.unref?.()
      }
    } else {
      process.stderr.write(`…已等待 ${seconds.toFixed(1)}s，千问仍在生成（可见 ${partialChars} 字符，阶段 ${hb.phase}，SSE ${hb.sseBytes} 字节）；继续等待同一回答，不重发。` +
        (disk.saved_path ? ` 已落盘 ${disk.saved_chars} 字符：${disk.saved_path}` : '') + (quota?.remaining !== undefined ? ` 访客额度剩 ${quota.remaining} 次。` : '') + '\n')
    }
  }

  let r
  // 新任务同样带 jobId（只用于关联快照/事件），但只要给了 prompt 就必须走 ask 提交；
  // 只有不带 prompt 的 jobId 才是父收集进程已丢失时的只读 DOM 恢复。不能用 jobId 是否存在来分流。
  const mode = selectChatMode(opts)
  if (mode === 'ask') {
    await bridge.connect()
    r = await bridge.ask({
      prompt: opts.prompt,
      files: opts.files,
      timeoutMs: opts.timeoutMs,
      onGenerating,
      checkpoint,
      newChat: opts.session !== 'continue',
    })
  } else if (mode === 'poll') {
    await bridge.connect()
    r = await bridge.poll({ jobId: opts.jobId, timeoutMs: opts.timeoutMs, onGenerating, checkpoint })
  } else {
    throw new Error('prompt 不能为空')
  }

  // 带 onGenerating 时 ask/poll 只会在最终完成或抛错时返回；仍做一次状态判定防止误报完整。
  if (r.status !== 'completed') throw new Error('回答尚未完成，不能当作最终答案交付')
  checkpoint.complete(r.answer)
  const disk = savedFields(checkpoint.info())
  const result = {
    type: 'result',
    jobId: opts.jobId || null,
    ok: true,
    status: 'completed',
    answer: r.answer,
    seconds: r.seconds,
    truncated: Boolean(r.truncated),
    files: r.files,
    injected_bytes: r.injectedBytes,
    message_chars: r.messageChars,
    thinking: r.thinking,
    thinking_requested: r.thinkingRequested,
    ...(Number.isFinite(Number(r.thinkingBudget)) ? { thinking_budget: Number(r.thinkingBudget) } : {}),
    ...(r.heartbeat ? { heartbeat: r.heartbeat } : {}),
    ...(r.quota ? { quota: r.quota } : {}),
    usage: r.usage,
    ...disk,
  }
  if (opts.streaming) stage(result)
  else out(result)
} catch (e) {
  const error = e?.message || String(e)
  checkpoint?.interrupt(e)
  const disk = savedFields(checkpoint?.info())
  const partialOutput = disk.saved_path && disk.saved_chars > 0 ? readSavedText(disk.saved_path) : ''
  const page = e?.pageError
  const failureQuota = e?.quota || bridge?.readQuota?.()
  const failureHeartbeat = bridge?.readHeartbeat ? bridge.readHeartbeat({ visibleChars: checkpoint?.info?.().savedChars || 0 }) : null
  const failed = {
    type: 'result',
    jobId: opts.jobId || null,
    ok: false,
    status: 'failed',
    error,
    ...disk,
    ...(partialOutput ? { partial_output: partialOutput } : {}),
    ...(page?.code || e?.code ? { error_code: String(page?.code || e.code) } : {}),
    ...(page?.requestId || e?.requestId ? { request_id: String(page?.requestId || e.requestId) } : {}),
    ...(page?.errorDetail ? { error_detail: String(page.errorDetail) } : {}),
    ...(failureQuota ? { quota: failureQuota } : {}),
    ...(failureHeartbeat ? { heartbeat: failureHeartbeat } : {}),
    ...(e?.thinkingStatus ? { thinking: String(e.thinkingStatus) } : {}),
  }
  if (opts.streaming) stage(failed)
  else { const { type: _type, ...plain } = failed; out(plain) }
  process.exitCode = 1
} finally {
  if (progressTimer) { clearInterval(progressTimer); progressTimer = null }
  if (bridge) bridge.close()
}
