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
/**
 * 从模型 bubble 的纯文本诊断里解析平台错误（例如 SSE_TRANSPORT）。
 * 页面把这类错误渲染成圆角 bubble 里的普通文字，不出现在 .x-markdown 中。
 * 返回 { code, requestId, message } 或 null。
 */
export function parsePageError(text) {
  if (!text || typeof text !== 'string') return null
  const code = text.match(/(?:错误码|error\s*code)\s*[:：]\s*([A-Za-z0-9_.-]+)/i)
  if (!code) return null
  const rid = text.match(/RequestId\s*[:：]\s*([A-Za-z0-9-]+)/i)
  const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
  const codeLine = lines.findIndex((x) => /错误码|error\s*code/i.test(x))
  const before = lines.slice(0, Math.max(0, codeLine)).filter((x) => !/^Qwen4-Max$/i.test(x))
  return { code: code[1], requestId: rid ? rid[1] : '', message: before[before.length - 1] || '' }
}

/** 把页面错误拼成一条能直接给调用方定位问题的错误信息。 */
export function formatPageError(pageError) {
  const message = pageError?.message || '页面报告生成失败'
  const bits = [`错误码：${pageError.code}`]
  if (pageError.requestId) bits.push(`RequestId：${pageError.requestId}`)
  return `千问 AI 平台生成失败：${message}（${bits.join('，')}）`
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
    /** true = 每次发送前点亮输入框下方的「深度思考」。默认开：读代码要它想清楚。 */
    this.autoThinking = options.autoThinking !== false
    this.session = null
    /** 是否已经订阅了 Network 事件（用量从 completion 响应体里读） */
    this._usageCaptureStarted = false
    /** requestId → 正在跟踪的 console4Json 请求 */
    this._usageReqIds = new Map()
    /** 在途的 console4Json 回答流（不含 OPTIONS 预检）：流没下载完，回答就不算结束 */
    this._activeAnswerStreams = new Set()
    /** 最近一次从响应体里解析出的 usage */
    this._usageLast = null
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
          `请手动启动：\n  "${this.chromeExe}" --user-data-dir="${this.profileDir}" --remote-debugging-port=${this.port} --app=${this.homeUrl}`)
      }
      if (!this.chromeExe || !fs.existsSync(this.chromeExe)) {
        throw new Error(`找不到 Chrome 主程序：${this.chromeExe || '(未配置 chromeExe)'}`)
      }
      fs.mkdirSync(this.profileDir, { recursive: true })
      const args = [
        `--remote-debugging-port=${this.port}`,
        `--user-data-dir=${this.profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        this.appMode ? `--app=${this.homeUrl}` : this.homeUrl,
      ]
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

    const targets = await listTargets(this.port)
    const page = targets.find((t) => t.type === 'page' && /qianwenai\.com/.test(t.url || ''))
      || targets.find((t) => t.type === 'page')
    if (!page) throw new Error('连上了 CDP，但没有任何页面可以操作')
    const ws = await openWebSocket(page.webSocketDebuggerUrl)
    this.session = new CdpSession(ws, page)
    await this.session.send('Runtime.enable').catch(() => {})
    await this.session.send('Page.enable').catch(() => {})
    // 开 Network 事件：completion 的 SSE 响应体里有 usage，等 loadingFinished 后取
    await this.startUsageCapture().catch(() => {})
    return this.session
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
    if (msg.method === 'Network.requestWillBeSent') {
      const url = String(msg.params?.request?.url || '')
      const method = String(msg.params?.request?.method || '').toUpperCase()
      if (!/console4Json/.test(url) || method === 'OPTIONS') return
      this._usageReqIds.set(id, url)
      this._activeAnswerStreams.add(id)
      return
    }
    if (msg.method === 'Network.loadingFinished') {
      if (!this._usageReqIds.has(id)) return
      this._usageReqIds.delete(id)
      this._activeAnswerStreams.delete(id)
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
      if (!this._usageReqIds.has(id)) return
      this._usageReqIds.delete(id)
      this._activeAnswerStreams.delete(id)
    }
  }

  /** 是否还有本轮回答的 SSE 流在途。 */
  isStreamActive() {
    return this._activeAnswerStreams.size > 0
  }

  /** 清掉上一轮留下的用量，以及上一次提交可能残留的在途流标记。 */
  async resetUsage() {
    this._usageLast = null
    this._activeAnswerStreams.clear()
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
  }

  /** 输入框是否已渲染。 */
  async hasComposer() {
    return await this.session.evaluate(`(() => {
      const el = document.querySelector('${COMPOSER_SEL}')
      return !!(el && el.getBoundingClientRect().width > 0)
    })()`).catch(() => false)
  }

  /** 现在的页面地址。 */
  async currentUrl() {
    return await this.session.evaluate('location.href').catch(() => '')
  }

  /**
   * 开一个干净对话。
   *
   * 这个体验页是单会话：没有历史列表，也没有「新建」按钮，刷新就是新对话。
   *
   * 导航偶尔会落到 Chrome 的错误页（`chrome-error://chromewebdata/`，实测过一次，
   * 重试就恢复了），所以这里认那个 URL 并立刻重来一轮，而不是干等到超时。
   */
  async newChat({ timeoutMs = 45000 } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.session.send('Page.navigate', { url: this.homeUrl }).catch(() => {})
      const deadline = Date.now() + Math.floor(timeoutMs / 2)
      while (Date.now() < deadline) {
        await sleep(500)
        if (/^chrome-error:/.test(await this.currentUrl())) break
        if (await this.hasComposer()) {
          await sleep(800)
          return true
        }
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
   *
   * 按钮没有 aria-pressed / aria-checked，只能看 class：开着时带
   * `bg-neutral-100 text-primary-550`，关着时是 `text-neutral-550`。
   * @returns {Promise<boolean|null>} null = 页面上找不到这个按钮
   */
  async thinkingOn() {
    const r = await this.session.evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '深度思考')
      if (!b) return null
      return (b.className || '').toString().includes('bg-neutral-100')
    })()`).catch(() => null)
    return r === null || r === undefined ? null : Boolean(r)
  }

  /**
   * 摆正「深度思考」开关。
   * @param {boolean} on
   * @returns {Promise<'already'|'clicked'|'no-button'>}
   */
  async setThinking(on) {
    for (let i = 0; i < 20; i++) {
      if ((await this.thinkingOn()) !== null) break
      await sleep(400)
    }
    const cur = await this.thinkingOn()
    if (cur === null) return 'no-button'
    if (cur === Boolean(on)) return 'already'
    await this.session.evaluate(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '深度思考')
      if (b) b.click()
      return true
    })()`).catch(() => {})
    await sleep(600)
    return 'clicked'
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
    if (btn.disabled) throw new Error('发送按钮是禁用的：输入框可能是空的，或附件还在解析')

    const before = await this.readAnswer()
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
        return parts.join('\\n').slice(0, 2000)
      }
      const last = bs[bs.length - 1]
      return JSON.stringify({ count: bs.length, text: body(last), diagnostic: diagnostic(last) })
    })()`).catch(() => null)
    if (!raw) return { count: 0, text: '' }
    let snapshot
    try { snapshot = JSON.parse(raw) } catch { return { count: 0, text: '' } }
    const pageError = parsePageError(snapshot.diagnostic)
    return {
      count: snapshot.count,
      text: snapshot.text || '',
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
      const { count, text, error: pageError } = await this.readAnswer()
      // 先落盘这一轮看到的正文，再处理错误：即使页面随后把正文替换成错误提示，快照也已在磁盘。
      if (checkpoint && count > baselineCount && text) checkpoint.update(text)
      if (pageError && count > baselineCount) throw pageFailure(pageError, checkpoint)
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
    if (checkpoint && final.count > baselineCount && final.text) checkpoint.update(final.text)
    if (final.error && final.count > baselineCount) throw pageFailure(final.error, checkpoint)
    const partialText = final.count > baselineCount && final.text ? final.text : lastText
    const busy = this.isStreamActive() || (await this.isGenerating())
    if (busy || partialText) {
      return {
        status: 'generating',
        text: partialText || '',
        partialChars: (partialText || '').length,
        seconds: (Date.now() - started) / 1000,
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
    } else if (!(await this.hasComposer())) {
      throw new Error('当前页面没有输入框，可能不在对话页')
    }

    const before = await this.readAnswer()
    await this.clearComposer()

    // newChat() 会重新导航整页，开关状态跟着页面一起重置，所以每次都要摆一次。
    let thinking = 'skipped'
    if (this.autoThinking) {
      thinking = await this.setThinking(true).catch(() => 'error')
    } else {
      await this.setThinking(false).catch(() => {})
    }

    await this.type(message)
    await this.resetUsage()
    await this.submit()

    let waited = await this.waitAnswer({ baselineCount: before.count, timeoutMs, pollMs, settleMs, checkpoint })
    if (waited.status === 'generating') {
      const partialChars = waited.partialChars ?? waited.text.length
      if (typeof onGenerating === 'function') {
        // 收集进程：只报告“还在生成”，随后在同一连接上继续等，不能退出或重发。
        await onGenerating({ partialChars, seconds: (Date.now() - t0) / 1000, checkpoint: checkpoint?.info?.() })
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
          thinking,
          ...(checkpoint ? { checkpoint: checkpoint.info() } : {}),
        }
      }
    }
    // 本轮 SSE 响应里的 token 统计（页面 hook 抄下来的）
    const usage = await this.readUsage().catch(() => null)
    return {
      status: 'completed',
      answer: waited.text,
      truncated: Boolean(waited.truncated),
      seconds: (Date.now() - t0) / 1000,
      injectedBytes: block.bytes,
      files: block.names,
      messageChars: message.length,
      thinking,
      ...(usage ? { usage } : {}),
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
          }
        }
      }
      const at = Date.now()
      if (at >= reportAt) {
        if (typeof onGenerating === 'function') {
          await onGenerating({ partialChars: latest.length, seconds: (at - started) / 1000, checkpoint: checkpoint?.info?.() })
          reportAt = Date.now() + reportEvery
          continue
        }
        return {
          status: 'generating',
          partialChars: latest.length,
          seconds: (at - started) / 1000,
          text: latest,
          ...(checkpoint ? { checkpoint: checkpoint.info() } : {}),
        }
      }
      await sleep(Math.min(pollMs, Math.max(1, reportAt - at)))
    }
  }

  /** 状态快照。 */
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
    } catch (e) {
      out.error = e?.message || String(e)
    }
    return out
  }
}
