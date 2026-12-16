/**
 * dsh-ima-chat —— 让 DSH 里的 agent 用上 ima 网页版（ima.qq.com）。
 *
 * 和 API 的区别：走网页版不消耗 API 额度，用的是账号在网页端的会话。适合把整份
 * 代码文件丢过去做分析——文件内容由插件子进程读出来注入消息，主模型的上下文
 * 一点不涨。
 *
 * 需要登录一次：这个站没有游客模式。登录态存在专用 Chrome 配置目录里。
 *
 * @module dsh-ima-chat
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveRuntime } from './resolve-node.mjs'

export const name = 'dsh-ima-chat'

/** 需要 DSH 的工具注册表。 */
export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHAT_MJS = path.join(HERE, '..', 'tools', 'chat.mjs')
const SESSIONS_MJS = path.join(HERE, '..', 'tools', 'sessions.mjs')

const DEFAULTS = {
  enabled: true,
  cdpPort: 9339,
  chromeExe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  profileDir: '',
  homeUrl: 'https://ima.qq.com/',
  timeoutMs: 180000,
  autoLaunch: true,
  appMode: true,
  model: 'Hy4',
  thinking: 'deep',
}

/** 合并配置。 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  const str = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d)
  const bool = (v, d) => (v === undefined ? d : Boolean(v))
  return {
    enabled: bool(c.enabled, DEFAULTS.enabled),
    cdpPort: num(c.cdpPort, DEFAULTS.cdpPort),
    chromeExe: str(c.chromeExe, DEFAULTS.chromeExe),
    profileDir: typeof c.profileDir === 'string' ? c.profileDir.trim() : DEFAULTS.profileDir,
    homeUrl: str(c.homeUrl, DEFAULTS.homeUrl),
    timeoutMs: num(c.timeoutMs, DEFAULTS.timeoutMs),
    autoLaunch: bool(c.autoLaunch, DEFAULTS.autoLaunch),
    appMode: bool(c.appMode, DEFAULTS.appMode),
    model: typeof c.model === 'string' ? c.model.trim() : DEFAULTS.model,
    thinking: c.thinking === 'fast' || c.thinking === 'deep' ? c.thinking : DEFAULTS.thinking,
  }
}

/**
 * 跑一次 tools/chat.mjs，返回它打印的 JSON。
 * @param {{file: string, env: object}} runtime
 * @param {object} payload 传给脚本的 JSON（从 stdin 进）
 * @param {{signal?: AbortSignal, timeoutMs: number, script?: string}} opts script 默认 tools/chat.mjs
 */
function runScript(runtime, payload, opts) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let child
    try {
      const script = opts.script || CHAT_MJS
      child = spawn(runtime.file, [script, '--stdin-json', '--json'], {
        env: runtime.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      finish({ ok: false, error: '启动 node 子进程失败: ' + (e?.message || e) })
      return
    }

    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: `子进程超时（>${Math.round((opts.timeoutMs + 30000) / 1000)}s）` })
    }, opts.timeoutMs + 30000)

    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      finish({ ok: false, error: '调用被取消' })
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: 'node 子进程错误: ' + (e?.message || e) }) })
    child.on('close', () => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString('utf8').trim()
      const stderr = Buffer.concat(err).toString('utf8').trim()
      const jsonText = stdout.startsWith('{') ? stdout : (stdout.slice(stdout.indexOf('{')) || '')
      try {
        finish(JSON.parse(jsonText))
      } catch {
        finish({ ok: false, error: (stderr || stdout || '执行失败（无输出）').slice(0, 1200) })
      }
    })

    try {
      child.stdin.write(JSON.stringify(payload))
      child.stdin.end()
    } catch (e) {
      clearTimeout(timer)
      finish({ ok: false, error: '写入子进程失败: ' + (e?.message || e) })
    }
  })
}

/** 生成 ima_chat 的描述。 */
function buildChatDescription() {
  return [
    '把问题发给 ima 网页版（ima.qq.com），拿回它生成的纯文本回答。',
    '走的是网页版账号，不消耗 API 额度。适合让 ima 读整份代码文件做分析、当第二意见。',
    '',
    '传文件：用 `files` 传绝对路径，插件走 ima 的附件上传，模型读的是全文（不是摘要）。',
    '文件不经过你的上下文——`prompt` 里只写要它做什么，不要把文件内容读出来贴进去：',
    '这个编辑器的单条上限只有约 1 万字符，贴长内容会被整段丢掉，而附件不受这个限制。',
    '',
    '需要登录：首次使用前要在那个专用 Chrome 窗口里登录一次 ima 账号，',
    '之后长期复用。没登录时会明确报错，不会静默失败。',
    '',
    '会话：默认每次新开一个对话，返回值里的 session_id 就是它的 id。',
    '给 session（会话 id，或能唯一命中一个会话的标题关键词）就打开那个已有会话：',
    '配 prompt 是接着问（在旧会话里追加一轮）；配 read: true 是只读——不发送任何消息，',
    '直接返回该会话最后一轮的用户提问（question）与 AI 回答（answer），这时不用给 prompt。',
    '想先看看有哪些会话、按标题或 id 找会话，用 ima_sessions 工具；',
    '它返回的 id 可以直接传给这里的 session。',
  ].join('\n')
}

const CHAT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      answer: { type: 'string', description: '回答正文；read: true 时是该会话最后一轮的 AI 回答' },
      question: { type: 'string', description: 'read: true 时返回：该会话最后一轮的用户提问' },
      title: { type: 'string', description: '按标题找到会话时返回它的完整标题' },
      files: { type: 'array', items: { type: 'string' } },
      attached: { type: 'number', description: '实际挂上的附件数' },
      prompt_chars: { type: 'number', description: 'prompt 的字符数' },
      model: { type: 'string', description: '模型的处理结果：already / clicked / skipped' },
      thinking: { type: 'string', description: '思考模式的处理结果：already / clicked / skipped' },
      truncated: { type: 'boolean' },
      seconds: { type: 'number' },
      session_id: { type: 'string', description: '会话 id，异步取结果时用它' },
      error: { type: 'string' },
    },
    required: ['ok'],
  },
  render: (_args, value) => {
    if (!value.ok) return [{ type: 'text', text: `ima 调用失败：${value.error || '未知错误'}` }]
    const bits = []
    if (value.seconds) bits.push(`${value.seconds.toFixed(1)}s`)
    if (value.attached) bits.push(`${value.attached} 个附件`)
    if (value.prompt_chars) bits.push(`prompt ${value.prompt_chars} 字符`)
    if (value.model && value.model !== 'skipped') bits.push(`模型 ${value.model}`)
    if (value.thinking && value.thinking !== 'skipped') bits.push(`思考 ${value.thinking}`)
    if (value.truncated) bits.push('被截断')
    const ask = value.question ? `提问：${value.question}\n\n` : ''
    return [{ type: 'text', text: `ima 网页版 · ${bits.join(' · ')}\n\n${ask}${value.answer || ''}` }]
  },
}

/** ima_sessions 的输出结构。 */
const SESSIONS_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      total: { type: 'number', description: '账号下的会话总数' },
      matched: { type: 'number', description: '命中（或列出）的条数' },
      scanned: { type: 'number', description: '带 query 查找时实际翻了多少条' },
      partial: { type: 'boolean', description: 'true 表示还有更多没拿完（列表超出 limit，或查找没翻到底）' },
      sessions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: '会话 id，可直接传给 ima_chat 的 session' },
            title: { type: 'string', description: '会话标题（通常就是第一句提问，可能被截断）' },
            updated_at: { type: 'string', description: '最后更新时间，ISO 8601（UTC）' },
            attachments: { type: 'number', description: '该会话的附件数（有时才出现）' },
          },
          required: ['id', 'title'],
        },
      },
      error: { type: 'string' },
    },
    required: ['ok'],
  },
  render: (_a, v) => {
    if (!v.ok) return [{ type: 'text', text: `ima 会话查询失败：${v.error || '未知错误'}` }]
    const list = Array.isArray(v.sessions) ? v.sessions : []
    if (!list.length) return [{ type: 'text', text: 'ima 会话：没有匹配的会话。' }]
    const lines = list.map((s) => `- ${s.title}\n  id: ${s.id}` + (s.updated_at ? `  更新于 ${s.updated_at}` : ''))
    const more = v.partial ? '\n\n（还有更多没列完）' : ''
    return [{ type: 'text', text: `ima 会话 · ${v.matched ?? list.length} 条\n\n${lines.join('\n')}${more}` }]
  },
}

/** 生成 ima_sessions 的描述。 */
function buildSessionsDescription() {
  return [
    '列出 ima 网页版的历史会话，或按标题 / 会话 id 查找。',
    '返回每条会话的 id、标题 title、最后更新时间 updated_at（UTC），最近更新的在前。',
    '',
    '不传 query：列出最近的会话（默认 20 条，最多 200 条）。',
    '传 query：按标题做不区分大小写的子串匹配；query 若是全十六进制（至少 4 位）也同时按会话 id 前缀匹配。',
    '标题可能重复（同一句话问两次就是两个会话），命中多条时全部列出，自己挑 id。',
    '',
    '拿到的 id 可以直接传给 ima_chat 的 session：配 prompt 在那个会话里接着问；配 read: true 读它最后一轮问答。',
    'ima_chat 的 session 也接受标题关键词，但要求只命中一个会话。',
    '数据来自 ima 页面自己的 /cgi-bin/history/get_history_list 接口（需要 ima 的 Chrome 已登录）。',
  ].join('\n')
}

const STATUS_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cdpAlive: { type: 'boolean' },
      port: { type: 'number' },
      pageFound: { type: 'boolean' },
      signedOut: { type: 'boolean' },
      url: { type: 'string' },
      chromeExeExists: { type: 'boolean' },
      profileDirExists: { type: 'boolean' },
      hint: { type: 'string' },
    },
    required: ['cdpAlive', 'port', 'pageFound'],
  },
  render: (_a, v) => [{
    type: 'text',
    text: v.cdpAlive
      ? `ima：端口 ${v.port} 在线${v.pageFound ? '，页面已就绪' : '，但没有找到聊天页'}${v.signedOut ? '，当前未登录' : ''}`
      : `ima：端口 ${v.port} 没有响应（下次调用会自动拉起 Chrome）`,
  }],
}

/**
 * 注册工具。
 * @param {object} ctx DSH 上下文
 * @param {object} rawConfig 插件配置
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  let runtimePromise = null
  const getRuntime = () => {
    if (!runtimePromise) runtimePromise = resolveRuntime()
    return runtimePromise
  }

  ctx.tools.register({
    name: 'ima_chat',
    description: buildChatDescription(config),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          description: '要问 ima 的问题或指令。上限 9000 字符——实测这个编辑器一次只能吃下约 1 万字符，'
            + '1.5 万起整段丢弃且不报错。要让它读长内容就用 files 传路径，不要贴进这里。',
        },
        session: {
          type: 'string',
          description: '会话 id（32 位十六进制，如 ima_chat 返回的 session_id 或 ima_sessions 查到的），或能唯一命中一个会话的标题关键词。'
            + '给了就打开这个已有会话：配 prompt 接着问；配 read: true 只读最后一轮。不传就新开一个对话。',
        },
        model: {
          type: 'string',
          description: '用哪个模型。可选：Hy4（默认）、Hy4 flash、DeepSeek-V4.1-Flash、GLM-5.3-Flash。'
            + '每次发送前摆正，不传就用配置里的默认值。',
        },
        thinking: {
          type: 'string',
          enum: ['deep', 'fast'],
          description: '思考模式：deep（深度思考，默认）/ fast（快速）。'
            + '深度模式会先想再答，读代码、做分析更准，但慢一些。',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '随任务上传的本地文件绝对路径。走的是附件上传而不是把内容拼进消息，所以不受 '
            + 'prompt 的字符上限约束。ima 读的是全文而不是摘要（实测 17KB 文档里中间和末尾的标记'
            + '都能答对）。支持 PDF/Word/Excel/PPT/MD/TXT/CSV/图片/音视频等；'
            + '传文件时 prompt 里只写要它做什么。',
        },
        timeout_ms: {
          type: 'number',
          description: `等待上限（毫秒），默认 ${config.timeoutMs}。带附件时会先等它解析完再发送，`
            + '17KB 文档实测约 20 秒，大文件建议给 300000。',
        },
        read: {
          type: 'boolean',
          description: '只读，不发送：true 时必须同时给 session。打开那个会话并返回最后一轮的用户提问（question）'
            + '与 AI 回答（answer），不消耗额度、不改动会话。prompt 不用给。',
        },
      },
      required: [],
    },
    output: CHAT_OUTPUT,
    async execute(args, exec) {
      const sessionArg = typeof args?.session === 'string' ? args.session.trim() : ''
      const timeoutMs = Number(args?.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs
      const runtime = await getRuntime()

      // 只读模式：打开会话读最后一轮，不发送任何消息
      if (args?.read === true) {
        if (!sessionArg) throw new Error('read: true 需要同时给 session（会话 id 或标题关键词）')
        const rr = await runScript(runtime, {
          read: true,
          session: sessionArg,
          timeoutMs,
          cdpPort: config.cdpPort,
          chromeExe: config.chromeExe,
          homeUrl: config.homeUrl,
        }, { signal: exec?.signal, timeoutMs })
        if (!rr.ok) {
          return { ok: false, ...(rr.error ? { error: String(rr.error) } : {}) }
        }
        return {
          ok: true,
          answer: String(rr.answer ?? ''),
          ...(rr.question ? { question: String(rr.question) } : {}),
          ...(rr.title ? { title: String(rr.title) } : {}),
          ...(Number.isFinite(Number(rr.seconds)) ? { seconds: Number(rr.seconds) } : {}),
          ...(rr.sessionId ? { session_id: String(rr.sessionId) } : {}),
        }
      }

      const prompt = typeof args?.prompt === 'string' ? args.prompt : ''
      if (!prompt.trim()) throw new Error('prompt 不能为空')
      const files = Array.isArray(args?.files) ? args.files.map((f) => String(f ?? '')).filter(Boolean) : []

      const r = await runScript(runtime, {
        prompt,
        files,
        timeoutMs,
        session: sessionArg,
        model: typeof args?.model === 'string' ? args.model : config.model,
        thinking: typeof args?.thinking === 'string' ? args.thinking : config.thinking,
        cdpPort: config.cdpPort,
        chromeExe: config.chromeExe,
        homeUrl: config.homeUrl,
      }, { signal: exec?.signal, timeoutMs })

      if (!r.ok) {
        return { ok: false, ...(r.error ? { error: String(r.error) } : {}) }
      }
      return {
        ok: true,
        answer: String(r.answer ?? ''),
        ...(Array.isArray(r.files) && r.files.length ? { files: r.files.map(String) } : {}),
        ...(Number.isFinite(Number(r.attached)) ? { attached: Number(r.attached) } : {}),
        ...(Number.isFinite(Number(r.promptChars)) ? { prompt_chars: Number(r.promptChars) } : {}),
        ...(r.model ? { model: String(r.model) } : {}),
        ...(r.thinking ? { thinking: String(r.thinking) } : {}),
        ...(r.truncated === undefined ? {} : { truncated: Boolean(r.truncated) }),
        ...(Number.isFinite(Number(r.seconds)) ? { seconds: Number(r.seconds) } : {}),
        ...(r.sessionId ? { session_id: String(r.sessionId) } : {}),
      }
    },
  })

  ctx.tools.register({
    name: 'ima_sessions',
    description: buildSessionsDescription(),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: '可选。按标题查（不区分大小写的子串，例如 "TCP"）；也接受会话 id 或它的前几位（全十六进制、至少 4 位）。不传就列出最近的会话。',
        },
        limit: {
          type: 'number',
          description: '最多返回多少条。默认 20，上限 200。',
        },
      },
    },
    output: SESSIONS_OUTPUT,
    async execute(args, exec) {
      const timeoutMs = config.timeoutMs
      const runtime = await getRuntime()
      const query = typeof args?.query === 'string' ? args.query.trim() : ''
      const limit = Number(args?.limit) > 0 ? Math.min(200, Math.floor(Number(args.limit))) : 20
      const r = await runScript(runtime, {
        ...(query ? { query } : {}),
        limit,
        cdpPort: config.cdpPort,
        chromeExe: config.chromeExe,
        homeUrl: config.homeUrl,
      }, { script: SESSIONS_MJS, signal: exec?.signal, timeoutMs })
      if (!r.ok) {
        return { ok: false, ...(r.error ? { error: String(r.error) } : {}) }
      }
      const sessions = (Array.isArray(r.sessions) ? r.sessions : []).map((x) => ({
        id: String(x.id),
        title: String(x.title ?? ''),
        ...(x.updated_at ? { updated_at: String(x.updated_at) } : {}),
        ...(Number(x.attachments) > 0 ? { attachments: Number(x.attachments) } : {}),
      }))
      return {
        ok: true,
        ...(Number.isFinite(Number(r.total)) ? { total: Number(r.total) } : {}),
        ...(Number.isFinite(Number(r.matched)) ? { matched: Number(r.matched) } : {}),
        ...(Number.isFinite(Number(r.scanned)) ? { scanned: Number(r.scanned) } : {}),
        ...(r.partial === true ? { partial: true } : {}),
        sessions,
      }
    },
  })

  ctx.tools.register({
    name: 'ima_status',
    description: '检查 ima 网页版的 CDP 连接状态：端口是否在监听、页面是否就绪、是否停在登录页。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: STATUS_OUTPUT,
    async execute() {
      const { ImaBridge } = await import('./bridge.mjs')
      const bridge = new ImaBridge({
        port: config.cdpPort,
        chromeExe: config.chromeExe,
        profileDir: config.profileDir,
        homeUrl: config.homeUrl,
        autoLaunch: false,
      })
      const r = await bridge.status()
      const hint = !r.cdpAlive
        ? '端口没有响应；下次 ima_chat 会自动拉起 Chrome。'
        : (r.signedOut ? '当前停在登录页，需要在这个窗口里登录一次。' : '')
      return {
        cdpAlive: Boolean(r.cdpAlive),
        port: Number(r.port) || config.cdpPort,
        pageFound: Boolean(r.pageFound),
        ...(r.signedOut === undefined ? {} : { signedOut: Boolean(r.signedOut) }),
        ...(r.url ? { url: String(r.url) } : {}),
        ...(r.chromeExeExists === undefined ? {} : { chromeExeExists: Boolean(r.chromeExeExists) }),
        ...(r.profileDirExists === undefined ? {} : { profileDirExists: Boolean(r.profileDirExists) }),
        ...(hint ? { hint } : {}),
      }
    },
  })
}
