/**
 * 千问 AI 平台（platform.qianwenai.com）的 CDP 驱动。
 *
 * 这个体验页和 www.qianwen.com 是两个不同的站点：域名、DOM、账号体系都不同，
 * 而且是单会话——没有历史列表，刷新页面就是一个新对话。
 *
 * 关键事实（2026-12 实测）：
 * - 未登录就能对话，页面提示「登录可领取 100 万 tokens 免费推理额度」是优惠不是门槛。
 * - 上传附件只给模型摘要（实测 README.md 传上去后模型说「只收到摘要片段」），
 *   所以想让模型看到完整内容，只能把文件内容注入发送框。
 * - 输入框是 ProseMirror，能接受 14 万+ 字符，insertText 30k 只要 36ms。
 *   清空不能用 execCommand，必须 Ctrl+A + Backspace。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const DEFAULT_PORT = 9336
export const DEFAULT_HOME = 'https://platform.qianwenai.com/try-ai/chat?models=qwen4-max&entry=chat&scene=chat'
export const DEFAULT_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
export const DEFAULT_THINKING_BUDGET = 16384
export const MIN_THINKING_BUDGET = 1
export const MAX_THINKING_BUDGET = 32768

const COMPOSER_SEL = '.composer-editable, [contenteditable="true"]'
const SEND_SEL = 'button[aria-label="发送消息"]'
const ANSWER_SEL = '.ant-bubble-start .x-markdown, .ant-bubble-start .ant-markdown'

/** 注入的文件内容上限。实测 14 万字符能正常插入并发送，留一倍余量。 */
const MAX_INJECT_CHARS = 300000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * tools/chat.mjs 本次是提交新问题，还是只恢复页面上已有的回答。
 * 父进程给每个新任务都分配 jobId 用于事件关联，所以必须看 prompt，不能看有没有 jobId：
 * 带 prompt 的新任务始终走 ask；只有单独带 jobId、没有 prompt 才是只读 poll。
 */
export function selectChatMode(options = {}) {
  const { prompt = '', jobId = '' } = options || {}
  if (typeof prompt === 'string' && prompt.trim()) return 'ask'
  if (typeof jobId === 'string' && jobId.trim()) return 'poll'
  return 'invalid'
}

/** 一条 CDP 连接。 */
export class CdpSession {
  constructor(ws, target) {
    this.ws = ws
    this.target = target
    this._id = 0
    this._pending = new Map()
    this._closed = false
    this._listeners = new Set()
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '') } catch { return }
      if (msg.id === undefined) {
        // 事件（没有 id）：分发给订阅者；订阅者抛错不影响命令通道
        for (const fn of this._listeners) { try { fn(msg) } catch { /* 订阅者自己的异常 */ } }
        return
      }
      const p = this._pending.get(msg.id)
      if (!p) return
      this._pending.delete(msg.id)
      msg.error
        ? p.reject(new Error(`CDP ${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`))
        : p.resolve(msg.result)
    })
    ws.addEventListener('close', () => {
      this._closed = true
      for (const [, p] of this._pending) p.reject(new Error('CDP socket closed'))
      this._pending.clear()
    })
    ws.addEventListener('error', () => { /* close 事件兜底 */ })
  }

  /** 发一条 CDP 命令。 */
  send(method, params = {}, timeoutMs = 20000) {
    if (this._closed) return Promise.reject(new Error('CDP socket closed'))
    const id = ++this._id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this._pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
        method,
      })
      try { this.ws.send(JSON.stringify({ id, method, params })) }
      catch (e) { clearTimeout(timer); this._pending.delete(id); reject(e) }
    })
  }

  /** 订阅 CDP 事件（带 msg.method 的消息）。返回取消订阅的函数。 */
  onEvent(fn) {
    this._listeners.add(fn)
    return () => { this._listeners.delete(fn) }
  }

  /** 在页面里求值。 */
  async evaluate(expression, timeoutMs = 30000) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, timeoutMs)
    if (r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error('页面脚本异常: ' + (d.exception?.description || d.text || JSON.stringify(d)).slice(0, 400))
    }
    return r.result?.value
  }

  close() {
    try { this.ws.close() } catch { /* 已关闭 */ }
  }
}

/** 插件自动拉起 Chrome 的参数；与桌面 Qwen4-Max 快捷方式一致，始终以无痕模式启动。 */
export function chromeLaunchArgs({ port = DEFAULT_PORT, profileDir, appMode = true, homeUrl = DEFAULT_HOME } = {}) {
  return [
    '--incognito',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    appMode ? `--app=${homeUrl}` : homeUrl,
  ]
}

/** CDP 端口是否在监听。 */
export async function isCdpAlive(port, timeoutMs = 1500) {
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), timeoutMs)
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal })
    clearTimeout(t)
    return r.ok
  } catch {
    return false
  }
}

/** 列出 CDP 页面。 */
export async function listTargets(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json`)
  if (!r.ok) throw new Error(`读取 CDP 页面列表失败（HTTP ${r.status}）`)
  return await r.json()
}

/** 打开一条 WebSocket。 */
function openWebSocket(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const t = setTimeout(() => { try { ws.close() } catch { /* ignore */ } reject(new Error('连接 CDP 超时')) }, timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(t); resolve(ws) }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('连接 CDP 失败')) }, { once: true })
  })
}

/**
 * 把本地文件拼成一段可注入的消息。
 *
 * 平台的附件上传只把摘要给模型（实测模型明确说「只收到摘要片段」），
 * 所以分析代码这类需要读全文的场景必须走注入。
 *
 * @param {string[]} files 绝对路径
 * @returns {{ text: string, bytes: number, names: string[] }}
 */
export function buildFileBlock(files) {
  if (!Array.isArray(files) || !files.length) return { text: '', bytes: 0, names: [] }
  const parts = []
  const names = []
  let bytes = 0
  for (const p of files) {
    if (!path.isAbsolute(p)) throw new Error(`files 必须是绝对路径：${p}`)
    if (!fs.existsSync(p)) throw new Error(`文件不存在：${p}`)
    const st = fs.statSync(p)
    if (st.isDirectory()) throw new Error(`files 只接受文件，不接受目录：${p}`)
    const content = fs.readFileSync(p, 'utf8')
    bytes += Buffer.byteLength(content, 'utf8')
    names.push(path.basename(p))
    parts.push(`===== 文件：${p} =====\n${content}\n===== 文件结束：${path.basename(p)} =====`)
  }
  return { text: parts.join('\n\n'), bytes, names }
}

/** 千问 AI 平台（Qwen4-Max 体验页）的驱动。 */
/**
 * Qwen4-Max 的上下文窗口：来自页面模型信息接口响应里的
 * `"ModelInfo":{"ContextWindow":1000000,...}`（同一个响应里还有 contextWindow: 1000000）。
 */
export const QWEN_AI_CONTEXT_WINDOW = 1000000

/**
 * 从 console4Json 的 SSE 文本里找出最后一个 usage 对象。
 * 文本里的 JSON 可能被转义过（\"usage\":{...}），先还原再匹配。
 * 返回 { input_tokens, output_tokens, total_tokens } 或 null。
 */
export function parseUsageFromSse(text) {
  if (!text || typeof text !== 'string') return null
  if (text.indexOf('usage') < 0 || text.indexOf('total_tokens') < 0) return null
  let last = null
  try {
    const cleaned = text.indexOf('\\"usage\\"') >= 0 ? text.replace(/\\"/g, '"') : text
    const re = /"usage"\s*:\s*(\{[^{}]*\})/g
    let m
    while ((m = re.exec(cleaned))) {
      try {
        const u = JSON.parse(m[1])
        if (u && typeof u.total_tokens === 'number') last = u
      } catch { /* 跳过坏的片段 */ }
    }
  } catch { return null }
  return last
}
const MAX_ERROR_DETAIL_CHARS = 8000
const ERROR_DETAIL_LABEL = /^(?:(?:收起|展开|查看|隐藏|显示)\s*)?错误详情$/i
const ERROR_DETAIL_LABEL_EN = /^(?:(?:hide|show|view)\s+)?error\s+details?$/i

/**
 * 从错误 bubble 的诊断文本里取展开区的「错误详情」原文。
 * 页面把后端 JSON（如 DataInspectionFailed）单独显示在按钮面板中；它和错误码
 * 一样不在最终回答 markdown 里，但旧解析只取错误码/RequestId，把这段丢掉了。
 */
function extractErrorDetail(lines) {
  const labelAt = lines.findIndex((x) => ERROR_DETAIL_LABEL.test(x) || ERROR_DETAIL_LABEL_EN.test(x))
  let detail = ''
  if (labelAt >= 0) detail = lines.slice(labelAt + 1).join('\n').trim()
  if (!detail) {
    // 兼容没有按钮文字、只输出结构化详情的旧页面/测试夹具。
    for (let i = 0; i < lines.length; i++) {
      if (!/^[\[{]/.test(lines[i])) continue
      for (let j = i; j < Math.min(lines.length, i + 80); j++) {
        const candidate = lines.slice(i, j + 1).join('\n').trim()
        if (candidate.length > MAX_ERROR_DETAIL_CHARS) break
        try {
          const parsed = JSON.parse(candidate)
          if (parsed && typeof parsed === 'object') return candidate
        } catch { /* 可能还没到 JSON 末尾，继续拼下一行 */ }
      }
    }
  }
  if (!detail) return ''
  return detail.length > MAX_ERROR_DETAIL_CHARS
    ? `${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}\n…（错误详情超过 ${MAX_ERROR_DETAIL_CHARS} 字符，已截断）`
    : detail
}

/**
 * 从模型 bubble 的纯文本诊断里解析平台错误（例如 SSE_TRANSPORT、10042000）。
 * 页面把这类错误渲染成圆角 bubble 里的普通文字，不出现在 .x-markdown 中。
 * 返回 { code, requestId, message, errorDetail? } 或 null；errorDetail 是页面
 *「错误详情」面板原文，通常是后端返回的 JSON，与外层错误码/RequestId 可能不同。
 */
export function parsePageError(text) {
  if (!text || typeof text !== 'string') return null
  const code = text.match(/(?:错误码|error\s*code)\s*[:：]\s*([A-Za-z0-9_.-]+)/i)
  if (!code) return null
  const rid = text.match(/RequestId\s*[:：]\s*([A-Za-z0-9-]+)/i)
  const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
  const codeLine = lines.findIndex((x) => /错误码|error\s*code/i.test(x))
  const before = lines.slice(0, Math.max(0, codeLine)).filter((x) => !/^Qwen4-Max$/i.test(x))
  const detail = extractErrorDetail(lines)
  return { code: code[1], requestId: rid ? rid[1] : '', message: before[before.length - 1] || '', ...(detail ? { errorDetail: detail } : {}) }
}

/** 把页面错误拼成一条能直接给调用方定位问题的错误信息；有详情时原样附在下一行。 */
export function formatPageError(pageError) {
  const message = pageError?.message || '页面报告生成失败'
  const bits = [`错误码：${pageError.code}`]
  if (pageError.requestId) bits.push(`RequestId：${pageError.requestId}`)
  const detail = typeof pageError?.errorDetail === 'string' ? pageError.errorDetail.trim() : ''
  return `千问 AI 平台生成失败：${message}（${bits.join('，')}）${detail ? `\n错误详情：${detail}` : ''}`
}

/** 代码化错误：让子进程→父进程→工具输出都能保留可判定的原因，而不是只能匹配中文文案。 */
export function bridgeError(code, message, extra = {}) {
  const err = new Error(message)
  err.code = code
  Object.assign(err, extra)
  return err
}

/** 解析访客配额响应；不依赖某个固定层级，只找同时带 xUmidNumber 与 limit 的对象。 */
export function parseQuotaFromResponse(text) {
  let root = text
  if (typeof text === 'string') {
    const raw = text.trim()
    if (!raw || !raw.includes('xUmidNumber')) return null
    try { root = JSON.parse(raw) } catch { return null }
  }
  if (!root || typeof root !== 'object') return null
  const num = (v) => {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  let found = null
  const seen = new Set()
  const walk = (x) => {
    if (!x || typeof x !== 'object' || seen.has(x)) return
    seen.add(x)
    if (!Array.isArray(x) && Object.prototype.hasOwnProperty.call(x, 'xUmidNumber')) {
      const used = num(x.xUmidNumber)
      const limit = num(x.limit ?? x.total ?? x.totalCount)
      if (used !== null && limit !== null && limit > 0) {
        found = { used, limit, remaining: Math.max(0, limit - used), exhausted: used >= limit, source: 'page_network' }
      }
    }
    for (const v of Array.isArray(x) ? x : Object.values(x)) walk(v)
  }
  walk(root)
  return found
}

/** 页面自己的额度提示（网络响应没抓到时的降级证据）。 */
export function parseQuotaNotice(text) {
  if (!text || typeof text !== 'string') return null
  if (/访客(?:体验)?次数已用完|体验次数已用完|次数已用完|访客额度已用完|次数已达上限/.test(text)) {
    return { remaining: 0, exhausted: true, source: 'page_notice' }
  }
  const m = text.match(/(?:仅剩|剩余|还剩)\s*(\d+)\s*次/)
  return m ? { remaining: Number(m[1]), exhausted: Number(m[1]) === 0, source: 'page_notice' } : null
}

function pageFailure(pageError, checkpoint) {
  const err = new Error(formatPageError(pageError))
  err.pageError = pageError
  if (checkpoint && typeof checkpoint.interrupt === 'function') {
    checkpoint.interrupt(err)
    err.checkpoint = checkpoint.info()
  }
  return err
}

export class QwenAiBridge {
  constructor(options = {}) {
    this.port = options.port ?? DEFAULT_PORT
    this.chromeExe = options.chromeExe ?? DEFAULT_CHROME
    this.profileDir = options.profileDir || QwenAiBridge.defaultProfileDir()
    this.homeUrl = options.homeUrl ?? DEFAULT_HOME
    this.timeoutMs = options.timeoutMs ?? 180000
    this.autoLaunch = options.autoLaunch !== false
    this.appMode = options.appMode !== false
    /** true 时在现有 Chrome 进程里新建一次性隔离访客上下文，不动原持久配置。 */
    this.newVisitor = options.newVisitor === true
    /** 指定要连接的 CDP page target；中断/取消已提交的隔离访客任务时避免点到别的标签页。 */
    this.targetId = typeof options.targetId === 'string' && options.targetId.trim() ? options.targetId.trim() : ''
    const budget = Number(options.thinkingBudget)
    this.thinkingBudget = Number.isInteger(budget) && budget >= MIN_THINKING_BUDGET && budget <= MAX_THINKING_BUDGET ? budget : DEFAULT_THINKING_BUDGET
    this.visitorContext = null
    this._browserSession = null
    this._browserContextId = null
    this.session = null
    /** 是否已经订阅了 Network 事件（用量、额度与网络活动都从这里只读观察） */
    this._usageCaptureStarted = false
    /** requestId → 正在跟踪的 console4Json 请求 */
    this._usageReqIds = new Map()
    /** requestId → 已确认属于 getXUmidNumber 的请求 */
    this._quotaReqIds = new Set()
    /** 页面 getXUmidNumber 的最近一次响应，以及从 DOM 提示取得的降级证据 */
    this._quotaLast = null
    this._quotaNotice = null
    /** 在途的 console4Json 回答流（不含 OPTIONS 预检）：流没下载完，回答就不算结束 */
    this._activeAnswerStreams = new Set()
    /** 最近一次从响应体里解析出的 usage */
    this._usageLast = null
    /** 本轮网络心跳：只记录字节数/时间，不读取、不落盘任何思考内容 */
    this._answerBytes = 0
    this._lastNetActivityAt = 0
    this._answerStartedAt = 0
    this._lastStreamFailure = null
    this._submittedAt = 0
    /** 本轮思考区只取 UTF-8 字节计数：最大观测值、最近一次增长时刻；不保存任何思考正文。 */
    this._thinkingPeakBytes = 0
    this._thinkingChangedAt = 0
    this._thinkingObserved = false
  }

  static defaultProfileDir() {
    const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local')
    return path.join(local, 'dsh', 'chrome-profile-qwplatform')
  }

  /** 确保有带调试端口的页面并连上。 */
  async connect({ launchTimeoutMs = 60000 } = {}) {
    if (!(await isCdpAlive(this.port))) {
      if (!this.autoLaunch) {
        throw new Error(`千问 AI 平台没有以调试模式运行（127.0.0.1:${this.port} 无响应）。\n` +
          `请手动启动（无痕模式）：\n  "${this.chromeExe}" --incognito --user-data-dir="${this.profileDir}" --remote-debugging-port=${this.port} --app=${this.homeUrl}`)
      }
      if (!this.chromeExe || !fs.existsSync(this.chromeExe)) {
        throw new Error(`找不到 Chrome 主程序：${this.chromeExe || '(未配置 chromeExe)'}`)
      }
      fs.mkdirSync(this.profileDir, { recursive: true })
      const args = chromeLaunchArgs({
        port: this.port,
        profileDir: this.profileDir,
        appMode: this.appMode,
        homeUrl: this.homeUrl,
      })
      const child = spawn(this.chromeExe, args, { detached: true, stdio: 'ignore' })
      child.unref()
      const deadline = Date.now() + launchTimeoutMs
      while (Date.now() < deadline) {
        if (await isCdpAlive(this.port)) break
        await sleep(600)
      }
      if (!(await isCdpAlive(this.port))) {
        throw new Error(`启动 Chrome 后 ${launchTimeoutMs / 1000}s 内 CDP 仍不可用（端口 ${this.port}）`)
      }
    }

    if (this.newVisitor) {
      if (this.session && this._browserContextId) return this.session
      return await this._connectIsolated()
    }

    const targets = await listTargets(this.port)
    const page = this.targetId
      ? targets.find((t) => t.type === 'page' && t.id === this.targetId)
      : targets.find((t) => t.type === 'page' && /qianwenai\.com/.test(t.url || '')) || targets.find((t) => t.type === 'page')
    if (!page) throw new Error(this.targetId ? `连上了 CDP，但找不到任务绑定的页面 ${this.targetId}` : '连上了 CDP，但没有任何页面可以操作')
    this.targetId = page.id
    const ws = await openWebSocket(page.webSocketDebuggerUrl)
    this.session = new CdpSession(ws, page)
    this.visitorContext = 'persistent'
    await this.session.send('Runtime.enable').catch(() => {})
    await this.session.send('Page.enable').catch(() => {})
    // 开 Network 事件：completion 的 SSE 响应体里有 usage，等 loadingFinished 后取
    await this.startUsageCapture().catch(() => {})
    return this.session
  }

  /**
   * 在同一 Chrome 进程里新建临时浏览器上下文并打开体验页。
   * 隔离上下文有自己的 Cookie/localStorage 等存储，实测会生成新的 cna，页面额度查询从 0 开始；
   * disposeOnDetach 让失去所有者的上下文自动丢弃，不留下访客身份或临时页面。
   */
  async _connectIsolated() {
    try {
      const ver = await (await fetch(`http://127.0.0.1:${this.port}/json/version`)).json()
      if (!ver.webSocketDebuggerUrl) throw new Error('CDP 没有暴露浏览器级 WebSocket')
      const bws = await openWebSocket(ver.webSocketDebuggerUrl)
      const browser = new CdpSession(bws, { type: 'browser' })
      this._browserSession = browser
      const created = await browser.send('Target.createBrowserContext', { disposeOnDetach: true })
      if (!created?.browserContextId) throw new Error('Target.createBrowserContext 未返回 browserContextId')
      this._browserContextId = created.browserContextId
      const made = await browser.send('Target.createTarget', {
        url: this.homeUrl,
        browserContextId: this._browserContextId,
        background: true,
      })
      if (!made?.targetId) throw new Error('Target.createTarget 未返回 targetId')
      let page = null
      for (let i = 0; i < 50 && !page; i++) {
        try { page = (await listTargets(this.port)).find((t) => t.id === made.targetId) || null } catch { /* Chrome 正在建立临时目标，稍后重试 */ }
        if (!page) await sleep(200)
      }
      if (!page?.webSocketDebuggerUrl) throw new Error('隔离访客页面未出现在 CDP 页面列表中')
      const ws = await openWebSocket(page.webSocketDebuggerUrl)
      this.session = new CdpSession(ws, page)
      this.targetId = page.id
      this.visitorContext = 'isolated'
      await this.session.send('Runtime.enable').catch(() => {})
      await this.session.send('Page.enable').catch(() => {})
      await this.startUsageCapture().catch(() => {})
      return this.session
    } catch (e) {
      this.close()
      throw new Error(`创建全新隔离访客上下文失败：${e?.message || e}`)
    }
  }

  /**
   * 开始捕获用量：订阅 CDP 的 Network 事件。
   *
   * Qwen4-Max 的回答走 fetch + SSE（cs-stream.qianwenai.com/sse/console4Json/<id>）。
   * 在页面里 clone 响应流会被 app 的 AbortController 打断（AbortError），拿不到正文；
   * 但 CDP 的 Network.getResponseBody 能在 loadingFinished 后拿到完整 SSE 文本。
   * 响应体里每个助手消息带 usage: { input_tokens, output_tokens, total_tokens }。
   */
  async startUsageCapture() {
    if (!this.session || this._usageCaptureStarted) return
    this._usageCaptureStarted = true
    this.session.onEvent((msg) => { this._onUsageEvent(msg).catch(() => {}) })
    await this.session.send('Network.enable').catch(() => {})
  }

  /** 事件处理：记住 console4Json 的 requestId，等它加载完再取响应体；同时在途状态用于判断回答是否真的结束。 */
  async _onUsageEvent(msg) {
    if (!msg || !msg.method) return
    const id = msg.params?.requestId
    const now = Date.now()
    if (msg.method === 'Network.requestWillBeSent') {
      const req = msg.params?.request || {}
      const url = String(req.url || '')
      const method = String(req.method || '').toUpperCase()
      if (method === 'OPTIONS') return
      // 访客配额查询：只关注页面自己发出的同源业务 API，并以其请求体里的方法名预筛。
      if (/\/data\/api\.json(?:$|[?#])/.test(url) && String(req.postData || '').includes('getXUmidNumber')) {
        this._quotaReqIds.add(id)
        return
      }
      if (!/console4Json/.test(url)) return
      if (this._activeAnswerStreams.size === 0) {
        this._answerBytes = 0
        this._answerStartedAt = now
        this._lastStreamFailure = null
      }
      this._usageReqIds.set(id, url)
      this._activeAnswerStreams.add(id)
      this._lastNetActivityAt = now
      return
    }
    if (msg.method === 'Network.responseReceived') {
      if (this._activeAnswerStreams.has(id)) this._lastNetActivityAt = now
      return
    }
    if (msg.method === 'Network.dataReceived') {
      if (this._usageReqIds.has(id) || this._activeAnswerStreams.has(id)) {
        const n = Number(msg.params?.dataLength ?? msg.params?.encodedDataLength ?? 0)
        if (Number.isFinite(n) && n > 0) this._answerBytes += n
        this._lastNetActivityAt = now
      }
      return
    }
    if (msg.method === 'Network.loadingFinished') {
      if (this._quotaReqIds.has(id)) {
        this._quotaReqIds.delete(id)
        try {
          const r = await this.session.send('Network.getResponseBody', { requestId: id })
          let text = r?.body || ''
          if (r?.base64Encoded) text = Buffer.from(text, 'base64').toString('utf8')
          const quota = parseQuotaFromResponse(text)
          if (quota) this._quotaLast = { ...quota, capturedAt: Date.now() }
        } catch { /* 响应体可能已回收；DOM 提示/后续刷新仍可兜底 */ }
        return
      }
      if (!this._usageReqIds.has(id)) return
      this._usageReqIds.delete(id)
      this._activeAnswerStreams.delete(id)
      this._lastNetActivityAt = now
      let text = ''
      try {
        const r = await this.session.send('Network.getResponseBody', { requestId: id })
        text = r?.body || ''
        if (r?.base64Encoded) text = Buffer.from(text, 'base64').toString('utf8')
      } catch { return }
      const u = parseUsageFromSse(text)
      if (u) this._usageLast = { ...u, capturedAt: Date.now() }
      return
    }
    if (msg.method === 'Network.loadingFailed') {
      if (this._quotaReqIds.delete(id)) return
      if (!this._usageReqIds.has(id)) return
      this._usageReqIds.delete(id)
      this._activeAnswerStreams.delete(id)
      this._lastNetActivityAt = now
      const errorText = String(msg.params?.errorText || 'network error')
      const canceled = Boolean(msg.params?.canceled) || /ERR_ABORTED/i.test(errorText)
      if (!canceled) {
        this._lastStreamFailure = { errorText, requestId: String(id || ''), detectedAt: now }
      }
    }
  }

  /** 当前已知访客额度：Network 原始响应优先，DOM 低额度提示仅作降级。 */
  readQuota() {
    const notice = this._quotaNotice
    const q = this._quotaLast ? { ...this._quotaLast } : null
    if (notice && notice.exhausted) return { ...(q || {}), remaining: 0, exhausted: true, source: (q ? q.source + '+' : '') + 'page_notice' }
    if (q && notice && Number.isFinite(Number(notice.remaining))) {
      // 页面低额度数字会随每次消耗更新；若它比捕获响应更新，就以页面提示校正 used/remaining。
      if (!q.capturedAt || !notice.observedAt || notice.observedAt >= q.capturedAt) {
        const remaining = Math.max(0, Number(notice.remaining))
        q.remaining = remaining
        q.exhausted = remaining === 0
        if (Number.isFinite(Number(q.limit))) q.used = Math.max(0, Number(q.limit) - remaining)
        q.source = q.source + '+page_notice'
      }
      return q
    }
    if (q) return q
    return notice ? { remaining: notice.remaining, exhausted: notice.exhausted, source: notice.source, capturedAt: notice.observedAt } : null
  }

  /** 重新只读页面提示再返回额度；用于一轮回答前后校正。 */
  async refreshQuota() {
    await this.readPageState()
    return this.readQuota()
  }

  /** 是否已经确定额度耗尽（不能把“未知”当作耗尽）。 */
  isQuotaExhausted() {
    const rem = this.readQuota()?.remaining
    return Number.isFinite(Number(rem)) && Number(rem) <= 0
  }

  /** 记录页面内算好的思考区字节计数；sample 只有整数，没有思考文本。 */
  _observeThinking(sample, now = Date.now()) {
    if (!sample || sample.thinkingObserved !== true) return
    const raw = Number(sample.thinkingBytes)
    if (!Number.isFinite(raw) || raw < 0) return
    const bytes = Math.floor(raw)
    this._thinkingObserved = true
    if (!this._thinkingChangedAt) this._thinkingChangedAt = now
    if (bytes > this._thinkingPeakBytes) {
      this._thinkingPeakBytes = bytes
      this._thinkingChangedAt = now
    }
  }

  /** 轻量心跳：阶段、传输字节/静默时长，以及思考区观测字节/停滞时长；不包含或保存思考正文。 */
  readHeartbeat({ visibleChars = 0, now = Date.now() } = {}) {
    const active = this.isStreamActive()
    const idleMs = this._lastNetActivityAt ? Math.max(0, now - this._lastNetActivityAt) : null
    const thinkingIdleMs = this._thinkingObserved && this._thinkingChangedAt ? Math.max(0, now - this._thinkingChangedAt) : null
    let phase = 'unknown'
    if (this._lastStreamFailure && !active) phase = 'network-error'
    else if (active) phase = visibleChars > 0 ? 'writing' : 'awaiting-output'
    else if (this._submittedAt && !this._answerStartedAt) phase = 'awaiting-submit'
    else if (this._answerStartedAt || this._submittedAt) phase = 'finalizing'
    else if (visibleChars > 0) phase = 'writing'
    return {
      phase,
      streamActive: active,
      sseBytes: Math.max(0, this._answerBytes || 0),
      ...(idleMs === null ? {} : { idleMs }),
      ...(thinkingIdleMs === null ? {} : { thinkingBytes: Math.max(0, this._thinkingPeakBytes || 0), thinkingIdleMs }),
      ...(this._lastNetActivityAt ? { lastActivityAt: this._lastNetActivityAt } : {}),
    }
  }

  /** 回答流在 CDP 层被重置时的格式化错误；页面若有错误码气泡，优先由 waitAnswer 抛出更精确的 pageError。 */
  streamFailureError() {
    const f = this._lastStreamFailure
    if (!f) return null
    return bridgeError('CDP_STREAM_FAILED', `千问回答流在传输层失败（${f.errorText || 'network error'}，CDP requestId=${f.requestId || '未知'}）；页面若随后显示错误码，以页面错误为准。`, { networkError: f.errorText })
  }

  /** 是否还有本轮回答的 SSE 流在途。 */
  isStreamActive() {
    return this._activeAnswerStreams.size > 0
  }

  /** 清掉上一轮留下的用量，以及上一次提交可能残留的在途流标记。 */
  async resetUsage() {
    this._usageLast = null
    this._usageReqIds.clear()
    this._activeAnswerStreams.clear()
    this._answerBytes = 0
    this._lastNetActivityAt = 0
    this._answerStartedAt = 0
    this._lastStreamFailure = null
    this._submittedAt = 0
    this._thinkingPeakBytes = 0
    this._thinkingChangedAt = Date.now()
    this._thinkingObserved = false
    // 访客额度不随单轮 usage 清零：它属于整个访客身份，且可能在提交前就已捕获。
  }

  /**
   * 最近一次回答的上下文用量。
   * input_tokens 是本轮输入（含历史上下文），output_tokens / total_tokens 来自同一份响应。
   * 窗口取 QWEN_AI_CONTEXT_WINDOW（页面模型信息里的 ContextWindow）。
   * 还没抓到（刚导航、还没提问）时返回 null。
   */
  async readUsage() {
    const u = this._usageLast
    if (!u) return null
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)
    const input = num(u.input_tokens)
    const output = num(u.output_tokens)
    const total = num(u.total_tokens) ?? ((input || 0) + (output || 0))
    const win = QWEN_AI_CONTEXT_WINDOW
    return {
      inputTokens: input,
      outputTokens: output,
      totalTokens: Number.isFinite(total) ? total : null,
      contextWindow: win,
      progress: Number.isFinite(total) && win > 0 ? total / win : null,
      percent: Number.isFinite(total) && win > 0 ? (total / win) * 100 : null,
      capturedAt: u.capturedAt || null,
    }
  }

  close() {
    this.session?.close()
    this.session = null
    const browser = this._browserSession
    const contextId = this._browserContextId
    this._browserSession = null
    this._browserContextId = null
    if (!browser) return
    if (contextId) {
      // browser ws 的 disposeOnDetach 是兜底；能发命令时先显式释放并等应答再关连接。
      browser.send('Target.disposeBrowserContext', { browserContextId: contextId }).catch(() => {}).finally(() => browser.close())
    } else {
      browser.close()
    }
  }

  /** 输入框是否已渲染。 */
  async hasComposer() {
    return Boolean((await this.readPageState()).composerVisible)
  }

  /** 现在的页面地址。 */
  async currentUrl() {
    return await this.session.evaluate('location.href').catch(() => '')
  }

  /**
   * 只读盘点页面是否真的可交互。
   * 单看输入框可见不够：额度耗尽时它仍在，但 contenteditable=false / aria-readonly=true。
   * 返回可编辑性、发送按钮、正在生成、初始化是否结束、低额度提示等，全部来自页面实时状态。
   */
  async readPageState() {
    const raw = await this.session.evaluate(`(() => {
      const vis = (el) => {
        if (!el || typeof el.getBoundingClientRect !== 'function') return false
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'
      }
      const buttons = [...document.querySelectorAll('button, [role=\"button\"]')].filter(vis)
      const comp = document.querySelector('.composer-editable') || [...document.querySelectorAll('[contenteditable]')].find(vis)
      const composerVisible = vis(comp)
      const editable = composerVisible && comp.getAttribute('contenteditable') === 'true' && comp.getAttribute('aria-readonly') !== 'true' && !comp.disabled
      const send = buttons.find((el) => (el.getAttribute('aria-label') || '') === '发送消息') || [...document.querySelectorAll('button[aria-label=\"发送消息\"]')].find(vis)
      let notices = [...document.querySelectorAll('.composer-notice')].filter(vis).map((el) => (el.innerText || '').trim()).filter(Boolean)
      if (!notices.length) {
        notices = (document.body.innerText || '').split('\\n').map((x) => x.trim()).filter((x) => /访客.{0,10}(次数|额度)|仅剩\\s*\\d+\\s*次|次数已用完/.test(x))
      }
      const notice = notices.join('\\n')
      const busy = buttons.some((el) => /停止(生成|回答|输出|回复)/.test([el.getAttribute('title') || '', el.getAttribute('aria-label') || '', (el.innerText || '').trim().slice(0, 20)].join(' ')))
      const bodyText = document.body.innerText || ''
      return JSON.stringify({
        available: true,
        composerVisible,
        editable,
        contentEditable: comp ? String(comp.getAttribute('contenteditable')) : '',
        ariaReadonly: comp ? String(comp.getAttribute('aria-readonly')) : '',
        inputChars: (comp?.innerText || '').trim().length,
        sendVisible: Boolean(send && vis(send)),
        sendDisabled: send ? Boolean(send.disabled || send.getAttribute('aria-disabled') === 'true') : true,
        busy,
        loading: bodyText.includes('模型配置加载中'),
        modelReady: buttons.some((el) => /Qwen4-Max/.test(el.innerText || '')),
        thinkingAvailable: buttons.some((el) => (el.textContent || '').trim() === '深度思考'),
        notice,
      })
    })()`).catch(() => null)
    if (!raw) return { available: false, composerVisible: false, editable: false }
    try {
      const state = JSON.parse(raw)
      const noticeQuota = parseQuotaNotice(state.notice || '')
      this._quotaNotice = noticeQuota ? { ...noticeQuota, observedAt: Date.now() } : null
      return { ...state, ...(noticeQuota ? { quotaNotice: noticeQuota } : {}) }
    } catch { return { available: false, composerVisible: false, editable: false } }
  }

  quotaError(quota = this.readQuota()) {
    const q = { ...(quota || {}), remaining: 0, exhausted: true }
    const amount = Number.isFinite(Number(q.used)) && Number.isFinite(Number(q.limit)) ? `（已用 ${q.used} / ${q.limit}）` : ''
    return bridgeError('VISITOR_QUOTA_EXHAUSTED', `千问访客体验次数已用完${amount}。本次没有提交；不要在这个已耗尽的访客上下文里重试。要继续可显式使用 new_visitor:true 开一个全新隔离访客上下文（相当于无痕窗口，新访客从 0 计次），也可由用户登录。原上下文的访客身份和次数不会被重置。`, { quota: q })
  }

  /** 提交前/续问前的统一只读门禁；不注入文字、不点击、不消耗额度。 */
  async assertReadyForInput({ allowBusy = false } = {}) {
    const state = await this.readPageState()
    if (!state.available || !state.composerVisible) {
      throw bridgeError('PAGE_NOT_READY', '千问页面还没有可用的输入框：页面可能未初始化完成或已离开对话页，请稍后重试 fresh 会话。')
    }
    const quota = this.readQuota()
    if (state.quotaNotice?.exhausted || this.isQuotaExhausted()) throw this.quotaError(quota)
    if (!state.editable) {
      throw bridgeError('COMPOSER_READONLY', `千问输入框当前不可编辑（contenteditable=${state.contentEditable || '未知'}，aria-readonly=${state.ariaReadonly || '未知'}）；常见原因是访客额度耗尽或尚未初始化完成，本次没有发送任何内容。`, { pageState: state })
    }
    if (state.loading || !state.modelReady || !state.thinkingAvailable || !state.sendVisible) {
      throw bridgeError('PAGE_NOT_READY', '千问页面尚未完成交互初始化（模型配置/思考按钮/发送按钮还未齐），本次没有发送任何内容。')
    }
    if (state.busy && !allowBusy) {
      throw bridgeError('PAGE_BUSY', '千问页面正在生成一轮不属于本次续问的回答；session=continue 不会打断或覆盖它，请等待完成或改用 fresh。')
    }
    return state
  }

  /**
   * 开一个干净对话。
   * 这个体验页是单会话：没有历史列表，也没有「新建」按钮，刷新就是新对话。
   * 导航偶尔会落到 Chrome 的错误页（chrome-error://chromewebdata/），认那个 URL 并重来一轮。
   * 后台标签可能被浏览器节流：先 bringToFront；只有真正可输入的界面才算就绪，绝不在只读时继续灌字。
   */
  async newChat({ timeoutMs = 45000 } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.session.send('Page.bringToFront').catch(() => {})
      await this.session.send('Page.navigate', { url: this.homeUrl }).catch(() => {})
      const deadline = Date.now() + Math.floor(timeoutMs / 2)
      while (Date.now() < deadline) {
        await sleep(400)
        if (/^chrome-error:/.test(await this.currentUrl())) break
        const state = await this.readPageState()
        if (!state.available || !state.composerVisible || state.loading || !state.modelReady || !state.thinkingAvailable || !state.sendVisible) continue
        // 页面已画出交互骨架；此时若是只读或明确耗尽，立即给出可判定的原因，不干等到超时。
        if (state.quotaNotice?.exhausted || this.isQuotaExhausted()) throw this.quotaError(this.readQuota())
        if (!state.editable) {
          throw bridgeError('COMPOSER_READONLY', `千问输入框加载完成后仍不可编辑（contenteditable=${state.contentEditable || '未知'}，aria-readonly=${state.ariaReadonly || '未知'}）；请检查页面提示或把浏览器切到前台后重试。`, { pageState: state })
        }
        await sleep(300)
        return true
      }
    }
    return false
  }

  /** 清空输入框：ProseMirror 不认 execCommand，只能 Ctrl+A 后 Backspace。 */
  async clearComposer() {
    await this.session.evaluate(`(() => {
      const el = document.querySelector('${COMPOSER_SEL}')
      if (el) el.focus()
      return true
    })()`).catch(() => {})
    await sleep(150)
    for (const type of ['keyDown', 'keyUp']) {
      await this.session.send('Input.dispatchKeyEvent', {
        type, modifiers: 2, key: 'a', code: 'KeyA',
        windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65,
      })
    }
    await sleep(150)
    for (const type of ['rawKeyDown', 'keyUp']) {
      await this.session.send('Input.dispatchKeyEvent', {
        type, key: 'Backspace', code: 'Backspace',
        windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8,
      })
    }
    await sleep(300)
    return await this.composerLength()
  }

  /** 输入框当前文本长度（空状态是 1，因为 ProseMirror 留一个换行）。 */
  async composerLength() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('${COMPOSER_SEL}')
      return el ? el.innerText.length : -1
    })()`).catch(() => -1)
  }

  /** 往输入框里打字。 */
  async type(text) {
    await this.session.evaluate(`(() => {
      const el = document.querySelector('${COMPOSER_SEL}')
      if (el) el.focus()
      return true
    })()`).catch(() => {})
    await sleep(200)
    await this.session.send('Input.insertText', { text }, 60000)
    await sleep(500)
  }

  /**
   * 读「深度思考」当前是否开着。
   * 按钮没有 aria-pressed / aria-checked，只能看可见按钮的 class：
   * 开着时带 bg-neutral-100，关着时不是。
   * @returns {Promise<boolean|null>} null = 页面上找不到可见按钮或探测失败
   */
  async thinkingOn() {
    const r = await this.session.evaluate(`(() => {
      const vis = (el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'
      }
      const b = [...document.querySelectorAll('button')].find((x) => vis(x) && (x.textContent || '').trim() === '深度思考')
      if (!b) return null
      return (b.className || '').toString().includes('bg-neutral-100')
    })()`).catch(() => null)
    return r === null || r === undefined ? null : Boolean(r)
  }

  /**
   * 摆正「深度思考」开关，并复读确认点击是否真的生效。
   * @param {boolean} on
   * @returns {Promise<'already-on'|'already-off'|'clicked-on'|'clicked-off'|'unverified-on'|'unverified-off'|'no-button'>}
   */
  async setThinking(on) {
    const target = Boolean(on)
    for (let i = 0; i < 20; i++) {
      if ((await this.thinkingOn()) !== null) break
      await sleep(400)
    }
    const cur = await this.thinkingOn()
    if (cur === null) return 'no-button'
    if (cur === target) return target ? 'already-on' : 'already-off'
    await this.session.evaluate(`(() => {
      const vis = (el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'
      }
      const b = [...document.querySelectorAll('button')].find((x) => vis(x) && (x.textContent || '').trim() === '深度思考')
      if (b) b.click()
      return true
    })()`).catch(() => {})
    await sleep(600)
    let after = await this.thinkingOn()
    if (after !== target) { await sleep(800); after = await this.thinkingOn() }
    if (after === target) return target ? 'clicked-on' : 'clicked-off'
    return target ? 'unverified-on' : 'unverified-off'
  }

  /**
   * 把参数设置里的 thinking_budget 数值输入设为指定整数并回读确认；不修改 system/top_p/temperature/stop。
   * 页面每次导航会重置为 4000，所以每轮提交前都要设置。
   */
  async setThinkingBudget(budget = this.thinkingBudget) {
    const target = Number(budget)
    if (!Number.isInteger(target) || target < MIN_THINKING_BUDGET || target > MAX_THINKING_BUDGET) {
      throw bridgeError('THINKING_BUDGET_NOT_SET', `thinking_budget 必须是 ${MIN_THINKING_BUDGET}..${MAX_THINKING_BUDGET} 的整数，收到 ${budget}；本次没有输入或提交问题。`)
    }
    const findDialog = `(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none' }
      const dlg = [...document.querySelectorAll('[role="dialog"]')].find((d) => vis(d) && (d.innerText || '').includes('thinking_budget'))
      return dlg || null
    })()`
    const read = async () => JSON.parse(await this.session.evaluate(`(() => {
      const dlg = ${findDialog};
      const btn = document.querySelector('button[aria-label="参数设置"]');
      if (!dlg) return JSON.stringify({ open: false, title: btn?.title || null });
      const inputs = [...dlg.querySelectorAll('input[type=number]')];
      const el = inputs.find((x) => { let p = x.parentElement; for (let i = 0; i < 5 && p; i++, p = p.parentElement) { if ((p.innerText || '').trim().startsWith('thinking_budget')) return true } return false });
      return JSON.stringify({ open: true, title: btn?.title || null, value: el ? el.value : null, values: inputs.map((x) => x.value) });
    })()`))
    try {
      let state = await read()
      if (!state.open) {
        const clicked = await this.session.evaluate(`(() => { const b = document.querySelector('button[aria-label="参数设置"]'); if (!b) return false; b.click(); return true })()`)
        if (!clicked) throw new Error('找不到可见的参数设置按钮')
        for (let i = 0; i < 20; i++) { await sleep(100); state = await read(); if (state.open) break }
      }
      if (!state.open) throw new Error('参数设置面板没有打开')
      if (state.value === null) throw new Error('面板里找不到 thinking_budget 数值输入')
      const setResult = await this.session.evaluate(`(() => {
        const dlg = ${findDialog}; if (!dlg) return 'no-dialog';
        const inputs = [...dlg.querySelectorAll('input[type=number]')];
        const el = inputs.find((x) => { let p = x.parentElement; for (let i = 0; i < 5 && p; i++, p = p.parentElement) { if ((p.innerText || '').trim().startsWith('thinking_budget')) return true } return false });
        if (!el) return 'no-input';
        el.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, '${target}');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.blur();
        return 'set';
      })()`)
      if (setResult !== 'set') throw new Error('写入 thinking_budget 失败：' + setResult)
      let after = null
      for (let i = 0; i < 20; i++) { await sleep(100); after = await read(); if (after.value === String(target) && String(after.title || '').split('·').at(-1).trim() === String(target)) break }
      const titleValue = String(after?.title || '').split('·').at(-1).trim()
      if (after?.value !== String(target) || titleValue !== String(target)) throw new Error(`回读 thinking_budget 不一致：输入 ${after?.value ?? '未知'}，按钮标题 ${after?.title ?? '未知'}，期望 ${target}`)
      return { value: target, title: after.title }
    } catch (e) {
      if (e?.code === 'THINKING_BUDGET_NOT_SET') throw e
      throw bridgeError('THINKING_BUDGET_NOT_SET', `未能把 thinking_budget 设为 ${target}（${e?.message || e}）；本次没有输入或提交问题。`, { thinkingBudget: target })
    } finally {
      try {
        const stillOpen = await read()
        if (stillOpen.open) { await this.session.evaluate(`document.querySelector('button[aria-label="参数设置"]')?.click()`); await sleep(150) }
      } catch { /* 页面已不可达时保留原始错误 */ }
    }
  }

  /**
   * 点发送。
   *
   * 这个按钮是 Ant Design 的，只认 DOM `el.click()`——CDP 的
   * `Input.dispatchMouseEvent` 打过去毫无反应（实测点了三次，bubble 仍是 0）。
   * 和千问网页版正好相反，那边必须用真实鼠标事件、el.click() 会被吞。
   * 所以这里先 el.click()，没效果再退回鼠标事件兜底。
   */
  async submit() {
    // 注入/清空之后、点击之前再验一次真实状态。特别是输入框不可编辑时，
    // clearComposer/type 会“操作成功但没有字进去”，最后只剩模糊的发送按钮禁用报错。
    const state = await this.readPageState()
    if (!state.available || !state.composerVisible) {
      throw bridgeError('PAGE_NOT_READY', '提交前发现千问页面没有可用输入框；本次没有点击发送。')
    }
    if (state.quotaNotice?.exhausted || this.isQuotaExhausted()) throw this.quotaError(this.readQuota())
    if (!state.editable) {
      throw bridgeError('COMPOSER_READONLY', `千问输入框当前不可编辑（contenteditable=${state.contentEditable || '未知'}，aria-readonly=${state.ariaReadonly || '未知'}）；文字没有真正进入输入框，本次没有点击发送。常见原因是访客额度耗尽或页面仍在初始化。`, { pageState: state })
    }
    if (state.busy) throw bridgeError('PAGE_BUSY', '千问正在生成回答，提交前发现页面忙；本次没有再次点击发送。')
    if (state.loading || !state.sendVisible) throw bridgeError('PAGE_NOT_READY', '千问页面还没准备好提交（初始化中或发送按钮不可见）。')
    if (!state.inputChars) throw bridgeError('COMPOSER_EMPTY', '输入框在注入后仍为空：页面可能忽略了这次输入（只读、仍在初始化或被页面重置）；本次没有点击发送。', { pageState: state })
    const btn = await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEND_SEL}')
      if (!el) return null
      const r = el.getBoundingClientRect()
      if (!(r.width > 0 && r.height > 0)) return null
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        disabled: el.disabled || el.getAttribute('aria-disabled') === 'true',
      }
    })()`).catch(() => null)
    if (!btn) throw new Error('找不到发送按钮（页面结构可能变了）')
    if (btn.disabled) throw bridgeError('SEND_DISABLED', '发送按钮是禁用的：输入框已有文字，但可能附件还在解析、内容不满足校验或页面策略禁止发送；本次没有点击发送。', { pageState: state })

    const before = await this.readAnswer()
    this._submittedAt = Date.now()
    await this.session.evaluate(`(() => {
      const b = document.querySelector('${SEND_SEL}')
      if (b) b.click()
      return true
    })()`)
    await sleep(1500)

    // 没发出去时（按钮 DOM 逻辑变了），退回真实鼠标事件
    const after = await this.readAnswer()
    const cleared = (await this.composerLength()) <= 1
    if (after.count <= before.count && !cleared) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await this.session.send('Input.dispatchMouseEvent', { type, x: btn.x, y: btn.y, button: 'left', clickCount: 1 })
      }
      await sleep(1200)
    }
    return true
  }

  /**
   * 显式取消：点击页面上可见的「停止生成」按钮，让平台真正停下这一轮。
   * 只断开 CDP 不会停止页面里的 fetch/SSE，所以取消任务时必须调用这里。
   * @returns {Promise<{wasGenerating:boolean,clicked:boolean,stopped:boolean}>}
   */
  async stopGenerating() {
    const locate = `(() => {
      const vis = (el) => {
        const rect = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      }
      const el = [...document.querySelectorAll('button, [role="button"]')].find((x) => {
        if (!vis(x)) return false
        const label = [x.getAttribute('title') || '', x.getAttribute('aria-label') || '', (x.innerText || '').trim().slice(0, 20)].join(' ')
        return /停止(生成|回答|输出|回复)/.test(label)
      })
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`
    const btn = await this.session.evaluate(locate).catch(() => null)
    if (!btn) return { wasGenerating: false, clicked: false, stopped: true }
    await this.session.evaluate(`(() => {
      const vis = (el) => {
        const rect = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      }
      const el = [...document.querySelectorAll('button, [role="button"]')].find((x) => {
        if (!vis(x)) return false
        const label = [x.getAttribute('title') || '', x.getAttribute('aria-label') || '', (x.innerText || '').trim().slice(0, 20)].join(' ')
        return /停止(生成|回答|输出|回复)/.test(label)
      })
      if (el) el.click()
      return !!el
    })()`).catch(() => false)
    await sleep(800)
    let stopped = !(await this.isGenerating())
    if (!stopped) {
      // Ant Design 按钮偶尔不响应 DOM click，再退回真实鼠标事件。
      for (const type of ['mousePressed', 'mouseReleased']) {
        await this.session.send('Input.dispatchMouseEvent', { type, x: btn.x, y: btn.y, button: 'left', clickCount: 1 }).catch(() => {})
      }
      await sleep(1000)
      stopped = !(await this.isGenerating())
    }
    return { wasGenerating: true, clicked: true, stopped }
  }

  /**
   * 读最后一条回答的正文。
   *
   * 开着「深度思考」时，一个 bubble 里会出现两个 .x-markdown：折叠的思考过程
   * （在 .ant-accordion-group 里）和正文。只取折叠区之外的那个，否则拿到的是
   * 思考内容、或者生成中那几个点。
   *
   * 平台错误（如错误码 SSE_TRANSPORT）是 bubble 里的普通文字、不在 markdown 里；
   * 此时 text 为空，但会带 error: { code, requestId, message }，由 waitAnswer 立即抛出。
   */
  async readAnswer() {
    const raw = await this.session.evaluate(`(() => {
      const bs = [...document.querySelectorAll('.ant-bubble-start')]
      if (!bs.length) return JSON.stringify({ count: 0, text: '', diagnostic: '' })
      const body = (b) => {
        const all = [...b.querySelectorAll('.x-markdown, .ant-markdown')]
        const md = all.find((el) => !el.closest('.ant-accordion-group'))
        if (!md) return ''
        const t = (md.innerText || '').trim()
        // 生成过程中的占位符，不算有内容
        return /^[.…·\\s]*$/.test(t) ? '' : t
      }
      // 错误信息不在 markdown 里：只收集 bubble 中 markdown 之外的文字，避免把正常回答里的“错误码”误判。
      const diagnostic = (b) => {
        const whole = (b.innerText || '').trim()
        if (!/(错误码|error\\s*code|RequestId)\\s*[:：]/i.test(whole)) return ''
        const parts = []
        const walker = document.createTreeWalker(b, NodeFilter.SHOW_TEXT)
        let node
        while ((node = walker.nextNode())) {
          const el = node.parentElement
          if (!el || el.closest('.x-markdown, .ant-markdown, script, style')) continue
          const piece = (node.nodeValue || '').trim()
          if (piece) parts.push(piece)
        }
        return parts.join('\\n').slice(0, 12000)
      }
      const last = bs[bs.length - 1]
      // 思考区只在页面内量 UTF-8 长度，返回给 Node 的只有整数，不把正文传出或写入任何日志。
      const thinkingGroups = last.querySelectorAll('.ant-accordion-group')
      let thinkingBytes = 0
      if (thinkingGroups.length) {
        const encoder = new TextEncoder()
        for (const el of last.querySelectorAll('.ant-accordion-group .x-markdown, .ant-accordion-group .ant-markdown')) {
          thinkingBytes += encoder.encode(el.innerText || '').length
        }
      }
      return JSON.stringify({ count: bs.length, text: body(last), diagnostic: diagnostic(last), thinkingObserved: thinkingGroups.length > 0, thinkingBytes })
    })()`).catch(() => null)
    if (!raw) return { count: 0, text: '' }
    let snapshot
    try { snapshot = JSON.parse(raw) } catch { return { count: 0, text: '' } }
    const pageError = parsePageError(snapshot.diagnostic)
    return {
      count: snapshot.count,
      text: snapshot.text || '',
      ...(snapshot.thinkingObserved === true && Number.isFinite(Number(snapshot.thinkingBytes)) ? { thinkingObserved: true, thinkingBytes: Math.max(0, Math.floor(Number(snapshot.thinkingBytes))) } : {}),
      ...(pageError ? { error: pageError } : {}),
    }
  }

  /**
   * 是否还在生成。
   *
   * 生成期间页面把发送按钮换成可见的「停止生成」按钮，回答结束（或失败）才换回发送按钮。
   * 深度思考时正文区可能只有折叠区里的 Thinking... 占位符，正文长时间为空，
   * 所以不能靠正文长度判断是否结束。探针失败时按仍在生成处理，宁可等超时也不提前交卷。
   */
  async isGenerating() {
    const r = await this.session.evaluate(`(() => {
      const vis = (el) => {
        const rect = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      }
      return [...document.querySelectorAll('button, [role="button"]')].some((el) => {
        if (!vis(el)) return false
        const label = [
          el.getAttribute('title') || '',
          el.getAttribute('aria-label') || '',
          (el.innerText || '').trim().slice(0, 20),
        ].join(' ')
        return /停止(生成|回答|输出|回复)/.test(label)
      })
    })()`).catch(() => true)
    return r !== false
  }

  /**
   * 等回答写完。timeoutMs 只是这一次等待的预算，不是生成上限。
   *
   * status=completed 的判据：正文非空，并且同时满足三件事才收尾：
   * 1. 正文稳定不变（markdown 分段渲染时会有超过 2.5 秒的停顿）；
   * 2. 页面已不再显示「停止生成」（DOM 状态）；
   * 3. console4Json 的 SSE 流已经 loadingFinished（网络层兜底，防止按钮判据失效）。
   *
   * 预算用完时，只要还在生成（包括只有 Thinking... 占位、正文为空），就返回
   * { status: 'generating', partialChars, seconds } 让调用方续取（text 只供内部/直调方看进度，
   * 不会进入工具返回值）；绝不能把这种情况标成 truncated，否则模型会误以为回答被截断而发送
   * “继续”打断原生成。若页面已空闲且没有任何正文，才属于真的没有给出回答。
   */
  async waitAnswer({ baselineCount = 0, timeoutMs = 180000, settleMs = 2500, pollMs = 700, checkpoint = null } = {}) {
    const started = Date.now()
    const budget = Number.isFinite(timeoutMs) ? timeoutMs : Number.POSITIVE_INFINITY
    let lastText = ''
    let stableSince = 0
    while (Date.now() - started < budget) {
      await sleep(pollMs)
      const answerSnapshot = await this.readAnswer()
      this._observeThinking(answerSnapshot)
      const { count, text, error: pageError } = answerSnapshot
      // 先落盘这一轮看到的正文，再处理错误：即使页面随后把正文替换成错误提示，快照也已在磁盘。
      if (checkpoint && count > baselineCount && text) checkpoint.update(text)
      if (pageError && count > baselineCount) throw pageFailure(pageError, checkpoint)
      // CDP 已看到非主动取消的传输失败：给页面一点时间画出带错误码的气泡（上面优先取更精确的 pageError）；
      // 若它没有画出来，也不干等到总预算耗尽。
      if (this._lastStreamFailure && !this.isStreamActive() && Date.now() - this._lastStreamFailure.detectedAt >= 1200) {
        const err = this.streamFailureError()
        if (checkpoint && typeof checkpoint.interrupt === 'function') { checkpoint.interrupt(err); err.checkpoint = checkpoint.info() }
        throw err
      }
      if (count <= baselineCount || !text) {
        lastText = text
        stableSince = 0
        continue
      }
      if (text !== lastText) {
        lastText = text
        stableSince = Date.now()
        continue
      }
      // 只要仍在生成，就不累计稳定时间：正文一段渲染完后可能停顿数秒才出下一段。
      if (this.isStreamActive() || (await this.isGenerating())) {
        stableSince = 0
        continue
      }
      if (!stableSince) stableSince = Date.now()
      if (Date.now() - stableSince >= settleMs) {
        checkpoint?.complete?.(text)
        return { status: 'completed', text, truncated: false, seconds: (Date.now() - started) / 1000 }
      }
    }

    // 预算到期：再取一次快照，不能把“仍在生成”当成失败或截断。
    const final = await this.readAnswer()
    this._observeThinking(final)
    if (checkpoint && final.count > baselineCount && final.text) checkpoint.update(final.text)
    if (final.error && final.count > baselineCount) throw pageFailure(final.error, checkpoint)
    const partialText = final.count > baselineCount && final.text ? final.text : lastText
    if (this._lastStreamFailure && !this.isStreamActive()) {
      const err = this.streamFailureError()
      if (checkpoint && typeof checkpoint.interrupt === 'function') { checkpoint.interrupt(err); err.checkpoint = checkpoint.info() }
      throw err
    }
    const busy = this.isStreamActive() || (await this.isGenerating())
    if (busy || partialText) {
      return {
        status: 'generating',
        text: partialText || '',
        partialChars: (partialText || '').length,
        seconds: (Date.now() - started) / 1000,
        heartbeat: this.readHeartbeat({ visibleChars: (partialText || '').length }),
      }
    }
    const err = new Error(
      `千问 AI 平台没有给出回答（等了 ${Math.round((Date.now() - started) / 1000)}s）。\n` +
      '常见原因：额度用完、页面停在错误状态，或输入内容超长没有被接受。'
    )
    if (checkpoint && typeof checkpoint.interrupt === 'function') {
      checkpoint.interrupt(err)
      err.checkpoint = checkpoint.info()
    }
    throw err
  }

  /**
   * 提问并拿回答。
   *
   * files 里的文件会被**读成文本注入消息**，而不是走平台的附件上传——
   * 因为上传只把摘要给模型，看不到全文。
   */
  async ask({ prompt, files = [], timeoutMs = this.timeoutMs, newChat = true, onGenerating = null, pollMs = 700, settleMs = 2500, checkpoint = null } = {}) {
    const t0 = Date.now()
    // 深度思考是产品硬约束：不读取调用方选项，也不允许配置关闭。
    const wantThinking = true
    if (!prompt || !String(prompt).trim()) throw new Error('prompt 不能为空')

    const block = buildFileBlock(files)
    let message = String(prompt).trim()
    if (block.text) {
      message = `${message}\n\n以下是随附文件的完整内容，请直接阅读：\n\n${block.text}`
    }
    if (message.length > MAX_INJECT_CHARS) {
      throw new Error(
        `注入内容太长：${message.length} 字符，超过上限 ${MAX_INJECT_CHARS}。\n` +
        '减少文件数量，或先让上游把大文件拆开再分多次调用。'
      )
    }

    if (newChat) {
      // 页面可能还留着本进程不知道的生成（DSH 重启后旧收集进程丢失，或用户刚手动提问）。
      // 这时刷新等于丢弃原回答；宁可拒绝新提问，也不能把「继续」当新问题覆盖它。
      if (await this.isGenerating()) {
        throw new Error('千问页面上已有一轮回答仍在生成，且不属于当前可续取的任务。请不要发「继续」或重复提问；等它完成或手动停止后再开始新问题。')
      }
      const ok = await this.newChat()
      if (!ok) throw new Error('没能打开对话页（页面可能卡住或加载失败）')
    } else {
      // continue 不清页面、不导航，只读确认这一页确实有可续的上一轮；任何异常都不假装记得。
      await this.assertReadyForInput()
      if (this.isStreamActive()) throw bridgeError('PAGE_BUSY', '千问仍有一条回答流在接收；session=continue 不会打断或覆盖它，请等待完成或改用 fresh。')
      const prior = await this.readAnswer()
      if (prior.error) {
        throw bridgeError('PAGE_ERROR_STATE', `上一轮页面仍停在错误状态（${formatPageError(prior.error)}）；session=continue 无法保证保留失败轮次的上下文。请改用 session=fresh，并把原要求和已保存片段一并重发。`, { pageError: prior.error })
      }
      if (!prior.count) throw bridgeError('NO_ACTIVE_CONVERSATION', '当前页面没有上一轮对话可续（可能刚刷新或导航过）。请改用 session=fresh；session=continue 不会偷偷新建会话。')
    }

    const before = await this.readAnswer()
    await this.clearComposer()

    // 导航会把参数设置重置为页面默认值（thinking_budget=4000），每轮提交前先写入并回读确认。
    let budgetStatus
    try { budgetStatus = await this.setThinkingBudget(this.thinkingBudget) } catch (e) {
      if (e?.code === 'THINKING_BUDGET_NOT_SET') throw e
      throw bridgeError('THINKING_BUDGET_NOT_SET', `未能把 thinking_budget 设为 ${this.thinkingBudget}（${e?.message || e}）；本次没有输入或提交问题。`, { thinkingBudget: this.thinkingBudget })
    }

    // newChat() 会重新导航整页，开关状态跟着页面一起重置；每轮都强制摆到开启并复读。
    // 只有确认已开启才允许输入/提交：unverified、no-button、error 等一律失败关闭，不能悄悄降级成普通回答。
    let thinkingStatus = 'error'
    try { thinkingStatus = await this.setThinking(true) } catch { thinkingStatus = 'error' }
    if (thinkingStatus !== 'already-on' && thinkingStatus !== 'clicked-on') {
      throw bridgeError('THINKING_NOT_ENABLED', `未能确认千问页面已开启「深度思考」（复核状态：${thinkingStatus}）；本次没有输入或提交问题。请检查页面思考按钮是否可用后重试。`, { thinkingStatus })
    }

    await this.type(message)
    await this.resetUsage()
    await this.submit()

    let waited = await this.waitAnswer({ baselineCount: before.count, timeoutMs, pollMs, settleMs, checkpoint })
    if (waited.status === 'generating') {
      const partialChars = waited.partialChars ?? waited.text.length
      const quotaDuring = await this.refreshQuota().catch(() => this.readQuota())
      if (typeof onGenerating === 'function') {
        // 收集进程：只报告“还在生成”，随后在同一连接上继续等，不能退出或重发。
        const hb = waited.heartbeat || this.readHeartbeat({ visibleChars: partialChars })
        await onGenerating({ partialChars, seconds: (Date.now() - t0) / 1000, checkpoint: checkpoint?.info?.(), heartbeat: hb, quota: quotaDuring })
        waited = await this.waitAnswer({
          baselineCount: before.count,
          timeoutMs: Number.POSITIVE_INFINITY,
          pollMs,
          settleMs,
          checkpoint,
        })
      } else {
        // 单次调用：返回可续取的 pending，不把半截正文塞进 answer，也不标 truncated。
        return {
          status: 'generating',
          partialChars,
          seconds: (Date.now() - t0) / 1000,
          injectedBytes: block.bytes,
          files: block.names,
          messageChars: message.length,
          thinking: thinkingStatus,
          thinkingRequested: wantThinking,
      thinkingBudget: budgetStatus.value,
          heartbeat: waited.heartbeat || this.readHeartbeat({ visibleChars: partialChars }),
          ...(quotaDuring ? { quota: quotaDuring } : {}),
          ...(checkpoint ? { checkpoint: checkpoint.info() } : {}),
        }
      }
    }
    // 本轮 SSE 响应里的 token 统计（页面 hook 抄下来的）
    const usage = await this.readUsage().catch(() => null)
    const quotaFinal = await this.refreshQuota().catch(() => this.readQuota())
    return {
      status: 'completed',
      answer: waited.text,
      truncated: Boolean(waited.truncated),
      seconds: (Date.now() - t0) / 1000,
      injectedBytes: block.bytes,
      files: block.names,
      messageChars: message.length,
      thinking: thinkingStatus,
      thinkingRequested: wantThinking,
      thinkingBudget: budgetStatus.value,
      ...(usage ? { usage } : {}),
      ...(quotaFinal ? { quota: quotaFinal } : {}),
    }
  }

  /**
   * 续取一个仍在页面上的回答：只读 DOM，不导航、不输入、不提交。
   * 给原收集进程与新的只读轮询脚本共用；父进程续取时通常直接向原收集进程要最终结果，
   * 只有父进程重启后才用这里的 DOM 模式，此时原 SSE 的 usage 抓不到是正常的。
   */
  async poll({ jobId = '', timeoutMs = this.timeoutMs, settleMs = 2500, pollMs = 700, onGenerating = null, signal = null, checkpoint = null } = {}) {
    if (!jobId || !String(jobId).trim()) throw new Error('jobId 不能为空')
    const started = Date.now()
    const reportEvery = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : Number.POSITIVE_INFINITY
    let reportAt = started + reportEvery
    let lastText = ''
    let lastActivity = started
    for (;;) {
      if (signal?.aborted) throw new Error('调用被取消')
      const now = await this.readAnswer().catch(() => null)
      this._observeThinking(now)
      // poll 是页面还在、但原收集进程已经丢失时的只读恢复；同样先落盘再处理错误。
      if (checkpoint && now?.text) checkpoint.update(now.text)
      if (now?.error) throw pageFailure(now.error, checkpoint)
      const txt = now?.text || ''
      if (txt && txt !== lastText) {
        lastText = txt
        lastActivity = Date.now()
      }
      const latest = txt || lastText
      const generating = await this.isGenerating()
      const active = this.isStreamActive()
      if (!generating && !active) {
        let ready = lastText
        // 正常情况下只会累积出一条回答。万一期间页面被外部推进到下一轮、出现了多个
        // 文本 bubble，就不能把旧 lastText 当成这一轮的完整结果，只能报仍在继续。
        const whole = await this.readAnswer().catch(() => null)
        this._observeThinking(whole)
        if (whole && (whole.count <= 1 || whole.text === ready)) ready = whole.text || ''
        else ready = ''
        if (ready && Date.now() - lastActivity >= settleMs) {
          checkpoint?.complete?.(ready)
          const usage = await this.readUsage().catch(() => null)
          return {
            status: 'completed',
            answer: ready,
            truncated: false,
            seconds: (Date.now() - started) / 1000,
            usage,
            ...(this.readQuota() ? { quota: this.readQuota() } : {}),
          }
        }
      }
      const at = Date.now()
      if (at >= reportAt) {
        const quotaNow = await this.refreshQuota().catch(() => this.readQuota())
        if (typeof onGenerating === 'function') {
          await onGenerating({ partialChars: latest.length, seconds: (Date.now() - started) / 1000, checkpoint: checkpoint?.info?.(), heartbeat: this.readHeartbeat({ visibleChars: latest.length, now: Date.now() }), quota: quotaNow })
          reportAt = Date.now() + reportEvery
          continue
        }
        return {
          status: 'generating',
          partialChars: latest.length,
          seconds: (at - started) / 1000,
          text: latest,
          heartbeat: this.readHeartbeat({ visibleChars: latest.length, now: Date.now() }),
          ...(quotaNow ? { quota: quotaNow } : {}),
          ...(checkpoint ? { checkpoint: checkpoint.info() } : {}),
        }
      }
      await sleep(Math.min(pollMs, Math.max(1, reportAt - at)))
    }
  }

  /** 状态快照：CDP/页面存在性，外加只读的页面健康与已知访客额度。 */
  async status() {
    const alive = await isCdpAlive(this.port)
    const out = {
      cdpAlive: alive,
      port: this.port,
      chromeExeExists: Boolean(this.chromeExe && fs.existsSync(this.chromeExe)),
      profileDirExists: Boolean(this.profileDir && fs.existsSync(this.profileDir)),
      pageFound: false,
    }
    if (!alive) return out
    try {
      const targets = await listTargets(this.port)
      const page = targets.find((t) => t.type === 'page' && /qianwenai\.com/.test(t.url || ''))
      out.pageFound = Boolean(page)
      if (page) out.url = page.url
      if (page) {
        // 只 attach 并读取 DOM/已发生的 Network 事件，不导航、不提问、不切按钮。
        await this.connect()
        const state = await this.readPageState()
        const quota = this.readQuota()
        if (quota) out.quota = quota
        if (state.available) {
          out.composerVisible = Boolean(state.composerVisible)
          out.composerEditable = Boolean(state.editable)
          out.generating = Boolean(state.busy)
          out.thinkingAvailable = Boolean(state.thinkingAvailable)
          out.pageReady = Boolean(state.composerVisible && state.editable && !state.loading && state.modelReady && state.thinkingAvailable && state.sendVisible)
          if (state.notice) out.pageNotice = String(state.notice).slice(0, 500)
        }
      }
    } catch (e) {
      out.error = e?.message || String(e)
    } finally { this.close() }
    return out
  }
}
