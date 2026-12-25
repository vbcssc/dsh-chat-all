/**
 * 智谱清言 ChatGLM（chatglm.cn 网页版）的 CDP 驱动。
 *
 * 2026-12 实测：
 * - 未登录访客也能直接发文字，但带附件上传会弹出登录框，所以文件内容由插件读成文本注入。
 * - 输入框是 Element Plus 的 textarea，按 JavaScript 字符串 length 最多保留 80000 个 UTF-16 码元。
 * - 对话正文在 .assistant-message-item 内的 .markdown-body；思考、搜索过程另在 .task-process。
 * - 插在正文里的 .search-source-placeholder 是来源标签，不属于回答正文，读出时必须剔除。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { resolveModelChoice, resolveReasoningEffort, canonicalModelName, canonicalEffortName } from './choices.mjs'

export const DEFAULT_PORT = 9340
export const DEFAULT_HOME = 'https://chatglm.cn/'
export const DEFAULT_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

const COMPOSER_SEL = 'textarea.el-textarea__inner, textarea.chat-textarea'
const SEND_SEL = 'button.send-button'
const STOP_SEL = 'button.send-button--stop, button[aria-label="停止生成"]'
const ANSWER_SEL = '.assistant-message-item .markdown-body'
const THINK_BUTTON_SEL = '.think-mode-button'
const THINK_POPOVER_SEL = '.chat-sender-think-popover'
const MODEL_ROW_SEL = '.sender-think-menu__row--model'
const EFFORT_ROW_SEL = '.sender-think-menu__row--has-submenu'
const EFFORT_OPTION_SEL = '.sender-think-sub-menu__row'
const CHAT_STREAM_RE = /\/chatglm\/agent-api\/chat\/stream(?:\?|$)/

/** ChatGLM 输入框的硬上限：按 UTF-16 码元计，80,000 个汉字或 40,000 个基本 Emoji。 */
export const MAX_MESSAGE_CHARS = 80000

function isChatglmPageUrl(url) {
  try {
    const host = new URL(String(url)).hostname.toLowerCase()
    return host === 'chatglm.cn' || host === 'www.chatglm.cn'
  } catch { return false }
}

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

function errorText(value) {
  if (typeof value === 'string') {
    const s = value.trim()
    if (!s) return ''
    if (/^[{[]/.test(s)) { try { return errorText(JSON.parse(s)) } catch { /* 普通文本 */ } }
    return s.slice(0, 1000)
  }
  if (value && typeof value === 'object') {
    for (const k of ['message', 'msg', 'error_message', 'error_msg', 'error', 'detail']) {
      const s = errorText(value[k])
      if (s) return s
    }
    try { const s = JSON.stringify(value); return s === '{}' ? '' : s.slice(0, 500) } catch { return '' }
  }
  return ''
}

function codeText(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (typeof value === 'object') return codeText(value.code ?? value.error_code ?? value.type ?? '')
  return ''
}

/**
 * 从 ChatGLM 的 POST /chatglm/agent-api/chat/stream 响应里识别失败。
 * HTTP 非 2xx 时取 JSON/文本里的业务码与说明；HTTP 200 的 SSE 则检查 last_error。
 * @returns {{code:string,message:string,httpStatus?:number,requestId?:string}|null}
 */
export function parseStreamFailure(body, httpStatus = 200) {
  const status = Number(httpStatus) || 0
  const text = typeof body === 'string' ? body : ''
  if (status >= 400) {
    let parsed = null
    try { parsed = JSON.parse(text) } catch { /* 可能不是 JSON */ }
    if (parsed && typeof parsed === 'object') {
      const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed
      const message = errorText(data.message ?? data.msg ?? data.error) || errorText(parsed.message ?? parsed.msg ?? parsed.error) || text.trim().slice(0, 1000) || `HTTP ${status}`
      const code = codeText(data.code ?? data.error_code ?? data.error?.code ?? data.error?.error_code ?? parsed.code ?? parsed.error_code ?? parsed.error?.code ?? parsed.error?.error_code) || String(status)
      return { code, message, httpStatus: status }
    }
    return { code: String(status), message: text.trim().slice(0, 1000) || `HTTP ${status}`, httpStatus: status }
  }
  let message = ''
  let code = ''
  let requestId = ''
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    let obj
    try { obj = JSON.parse(payload) } catch { continue }
    const candidates = [obj?.last_error, ...(Array.isArray(obj?.parts) ? obj.parts.map((p) => p?.last_error) : [])]
    for (const err of candidates) {
      if (!err || typeof err !== 'object' || Object.keys(err).length === 0) continue
      const m = errorText(err)
      if (!m) continue
      message = m
      code = codeText(err.code ?? err.error_code ?? obj.error_code) || code
      requestId = String(err.request_id ?? err.requestId ?? obj.request_id ?? obj.requestId ?? '') || requestId
    }
  }
  if (!message) return null
  return { code: code || 'STREAM_ERROR', message, ...(requestId ? { requestId } : {}) }
}

export function formatStreamFailure(failure) {
  const bits = []
  if (failure?.code) bits.push(`错误码 ${failure.code}`)
  if (failure?.httpStatus) bits.push(`HTTP ${failure.httpStatus}`)
  if (failure?.requestId) bits.push(`RequestId ${failure.requestId}`)
  return `智谱清言生成失败：${failure?.message || '服务端返回错误'}${bits.length ? `（${bits.join('，')}）` : ''}`
}

function pageFailure(failure, checkpoint) {
  const err = new Error(formatStreamFailure(failure))
  err.pageError = failure
  if (checkpoint && typeof checkpoint.interrupt === 'function') {
    checkpoint.interrupt(err)
    err.checkpoint = checkpoint.info()
  }
  return err
}

function loginRequiredError(checkpoint = null) {
  const err = new Error(
    '智谱清言要求登录：当前访客会话已被平台要求扫码或手机号登录，问题没有提交成功，或回答无法继续生成。' +
    '请在专用的智谱清言窗口手动完成登录后重试；不要发「继续」，新调用会重新提交问题。'
  )
  err.pageError = { code: 'LOGIN_REQUIRED', message: err.message }
  if (checkpoint && typeof checkpoint.interrupt === 'function') {
    checkpoint.interrupt(err)
    err.checkpoint = checkpoint.info()
  }
  return err
}

export class ChatGlmBridge {
  constructor(options = {}) {
    this.port = options.port ?? DEFAULT_PORT
    this.chromeExe = options.chromeExe ?? DEFAULT_CHROME
    this.profileDir = options.profileDir || ChatGlmBridge.defaultProfileDir()
    this.homeUrl = options.homeUrl ?? DEFAULT_HOME
    this.timeoutMs = options.timeoutMs ?? 180000
    this.autoLaunch = options.autoLaunch !== false
    this.appMode = options.appMode !== false
    this.session = null
    this._streamCaptureStarted = false
    this._streamReqIds = new Map()
    this._activeAnswerStreams = new Set()
    this._lastStreamError = null
    this._streamEpoch = 0
  }

  static defaultProfileDir() {
    const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local')
    return path.join(local, 'dsh', 'chrome-profile-chatglm')
  }

  /** 确保有带调试端口的页面并连上；CDP 不通时按配置自动拉起专用 Chrome。 */
  async connect({ launchTimeoutMs = 60000 } = {}) {
    if (!(await isCdpAlive(this.port))) {
      if (!this.autoLaunch) {
        throw new Error(`智谱清言没有以调试模式运行（127.0.0.1:${this.port} 无响应）。\n` +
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
    const page = targets.find((t) => t.type === 'page' && isChatglmPageUrl(t.url))
      || targets.find((t) => t.type === 'page')
    if (!page) throw new Error('连上了 CDP，但没有任何页面可以操作')
    const ws = await openWebSocket(page.webSocketDebuggerUrl)
    this.session = new CdpSession(ws, page)
    await this.session.send('Runtime.enable').catch(() => {})
    await this.session.send('Page.enable').catch(() => {})
    await this.startStreamCapture().catch(() => {})
    return this.session
  }

  /** 订阅 CDP Network 事件：只跟踪 ChatGLM 自己发起的回答 POST 流。 */
  async startStreamCapture() {
    if (!this.session || this._streamCaptureStarted) return
    this._streamCaptureStarted = true
    this.session.onEvent((msg) => { this._onStreamEvent(msg).catch(() => {}) })
    await this.session.send('Network.enable').catch(() => {})
  }

  async _onStreamEvent(msg) {
    if (!msg || !msg.method) return
    const id = msg.params?.requestId
    if (msg.method === 'Network.requestWillBeSent') {
      const url = String(msg.params?.request?.url || '')
      const method = String(msg.params?.request?.method || '').toUpperCase()
      if (!CHAT_STREAM_RE.test(url) || method !== 'POST') return
      this._streamReqIds.set(id, { url, status: null, epoch: this._streamEpoch })
      this._activeAnswerStreams.add(id)
      return
    }
    if (msg.method === 'Network.responseReceived') {
      const rec = this._streamReqIds.get(id)
      if (rec) rec.status = Number(msg.params?.response?.status) || 0
      return
    }
    if (msg.method === 'Network.loadingFinished') {
      const rec = this._streamReqIds.get(id)
      if (!rec) return
      this._streamReqIds.delete(id)
      this._activeAnswerStreams.delete(id)
      let text = ''
      try {
        const r = await this.session.send('Network.getResponseBody', { requestId: id })
        text = r?.body || ''
        if (r?.base64Encoded) text = Buffer.from(text, 'base64').toString('utf8')
      } catch { /* 响应体不可取时仍可用 HTTP 状态识别错误 */ }
      const failure = parseStreamFailure(text, rec.status)
      if (failure && this._streamEpoch === rec.epoch && !this._lastStreamError) this._lastStreamError = failure
      return
    }
    if (msg.method === 'Network.loadingFailed') {
      const rec = this._streamReqIds.get(id)
      if (!rec) return
      this._streamReqIds.delete(id)
      this._activeAnswerStreams.delete(id)
      if (this._streamEpoch === rec.epoch && !this._lastStreamError) {
        this._lastStreamError = { code: 'STREAM_INTERRUPTED', message: `回答流中断：${msg.params?.errorText || '网络错误'}` }
      }
    }
  }

  /** 是否还有本轮的回答 POST 流在途。 */
  isStreamActive() {
    return this._activeAnswerStreams.size > 0
  }

  /** 清掉上一轮可能的错误与在途流标记，并换一个 epoch 防止旧请求回调污染下一轮。 */
  resetStreamState() {
    this._streamEpoch += 1
    this._streamReqIds.clear()
    this._activeAnswerStreams.clear()
    this._lastStreamError = null
  }

  close() {
    this.session?.close()
    this.session = null
  }

  /** 输入框是否已渲染。 */
  async hasComposer() {
    return await this.session.evaluate(`(() => {
      const el = [...document.querySelectorAll('${COMPOSER_SEL}')].find((x) => { const r = x.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
      return !!el
    })()`).catch(() => false)
  }

  /** 现在的页面地址。 */
  async currentUrl() {
    return await this.session.evaluate('location.href').catch(() => '')
  }

  /** 打开一个干净对话：每次导航回 chatglm.cn 首页，页面会留在新提问状态。 */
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

  /** 清空 textarea：聚焦后 Ctrl+A、Backspace；返回 value.length，空框为 0。 */
  async clearComposer() {
    await this.session.evaluate(`(() => {
      const el = [...document.querySelectorAll('${COMPOSER_SEL}')].find((x) => x.getBoundingClientRect().width > 0)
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

  /** 输入框当前值的 UTF-16 长度；找不到输入框返回 -1。 */
  async composerLength() {
    return await this.session.evaluate(`(() => {
      const el = [...document.querySelectorAll('${COMPOSER_SEL}')].find((x) => x.getBoundingClientRect().width > 0)
      return el && typeof el.value === 'string' ? el.value.length : -1
    })()`).catch(() => -1)
  }

  /** 往 textarea 输入可信文本（包括多行和大段文件内容）。 */
  async type(text) {
    await this.session.evaluate(`(() => {
      const el = [...document.querySelectorAll('${COMPOSER_SEL}')].find((x) => x.getBoundingClientRect().width > 0)
      if (el) el.focus()
      return true
    })()`).catch(() => {})
    await sleep(200)
    await this.session.send('Input.insertText', { text }, 60000)
    await sleep(500)
  }

  /** 点发送。先用 DOM click；只有按钮位置、输入框清空、路由、生成状态都没变化才退回真实鼠标事件。 */
  async submit() {
    const btn = await this.session.evaluate(`(() => {
      const el = document.querySelector('${SEND_SEL}')
      if (!el) return null
      const r = el.getBoundingClientRect()
      if (!(r.width > 0 && r.height > 0)) return null
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        disabled: el.disabled || el.getAttribute('aria-disabled') === 'true' || String(el.className).includes('send-button--disabled'),
      }
    })()`).catch(() => null)
    if (!btn) throw new Error('找不到发送按钮（页面结构可能变了）')
    if (btn.disabled) throw new Error('发送按钮是禁用的：输入框可能是空的，或附件还在解析')

    const before = await this.readAnswer()
    const beforeUrl = await this.currentUrl()
    await this.session.evaluate(`(() => {
      const b = document.querySelector('${SEND_SEL}')
      if (b) b.click()
      return true
    })()`)
    await sleep(1500)
    const after = await this.readAnswer()
    const cleared = (await this.composerLength()) === 0
    const moved = (await this.currentUrl()) !== beforeUrl
    const busy = await this.isGenerating()
    if (after.count <= before.count && !cleared && !moved && !busy) {
      // 登录层挡住了发送：再发真实鼠标只会点中遮罩，直接交给 waitAnswer 报 LOGIN_REQUIRED。
      if (await this.isLoginPromptVisible()) return true
      for (const type of ['mousePressed', 'mouseReleased']) {
        await this.session.send('Input.dispatchMouseEvent', { type, x: btn.x, y: btn.y, button: 'left', clickCount: 1 })
      }
      await sleep(1200)
    }
    return true
  }

  /** 显式取消：点页面可见的「停止生成」，并确认按钮确实退出生成态。 */
  async stopGenerating() {
    const btn = await this.session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' }
      const el = [...document.querySelectorAll('${STOP_SEL}')].find(vis)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`).catch(() => null)
    if (!btn) return { wasGenerating: false, clicked: false, stopped: true }
    await this.session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' }
      const el = [...document.querySelectorAll('${STOP_SEL}')].find(vis)
      if (el) el.click()
      return !!el
    })()`).catch(() => false)
    await sleep(800)
    let stopped = !(await this.isGenerating())
    if (!stopped) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await this.session.send('Input.dispatchMouseEvent', { type, x: btn.x, y: btn.y, button: 'left', clickCount: 1 }).catch(() => {})
      }
      await sleep(1000)
      stopped = !(await this.isGenerating())
    }
    return { wasGenerating: true, clicked: true, stopped }
  }

  /** 读页面模型按钮上显示的模型与思考强度，并映射回接口使用的值。 */
  async readSelection(session = this.session) {
    const empty = { model: '', modelName: '', reasoningEffort: '', reasoningEffortName: '' }
    if (!session) return empty
    const raw = await session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' }
      const btn = [...document.querySelectorAll('${THINK_BUTTON_SEL}')].find(vis)
      if (!btn) return JSON.stringify({ modelName: '', effortName: '' })
      const spans = [...btn.querySelectorAll(':scope > span')]
      return JSON.stringify({ modelName: (spans[0]?.innerText || '').trim(), effortName: (spans[1]?.innerText || '').trim() })
    })()`).catch(() => '')
    let shown
    try { shown = JSON.parse(raw) } catch { return empty }
    const modelName = String(shown?.modelName || '').trim()
    const reasoningEffortName = String(shown?.effortName || '').trim()
    return {
      model: canonicalModelName(modelName),
      modelName,
      reasoningEffort: canonicalEffortName(reasoningEffortName),
      reasoningEffortName,
    }
  }

  /** 访客额度用完或平台要求登录时，发送会弹出扫码/手机号登录层而不是发起回答。 */
  async isLoginPromptVisible(session = this.session) {
    if (!session) return false
    return await session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' }
      const boxes = [...document.querySelectorAll('.login-container, .login-box')].filter(vis)
      return boxes.some((el) => /微信扫码登录|手机号登录/.test(el.innerText || ''))
    })()`).catch(() => false)
  }

  async _thinkMenuOpen(session = this.session) {
    if (!session) return false
    // Element Plus 的 popper 淡入淡出依赖 CSS transition；窗口失焦时 display 可能停在 block/opacity:0。
    // 按钮的 --active 类由同一个 visible 状态驱动，用它判断语义上的开合，避免把已关闭的过渡节点当打开。
    return await session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' }
      const btn = [...document.querySelectorAll('${THINK_BUTTON_SEL}')].find(vis)
      return Boolean(btn && btn.classList.contains('think-mode-button--active'))
    })()`).catch(() => false)
  }

  /** 打开思考模式弹层（若已打开则复用），等它真正可见后才返回。 */
  async _openThinkMenu() {
    const action = await this.session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' }
      const btn = [...document.querySelectorAll('${THINK_BUTTON_SEL}')].find(vis)
      if (!btn) return 'no-button'
      if (btn.classList.contains('think-mode-button--active')) return 'already'
      btn.click()
      return 'opened'
    })()`).catch(() => 'error')
    if (action === 'no-button') throw new Error('找不到智谱清言的模型/思考强度选择按钮（页面结构可能变了，或当前不是对话页）')
    if (action === 'error') throw new Error('读取智谱清言模型选择按钮失败')
    if (action === 'already') return
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      if (await this._thinkMenuOpen()) return
      await sleep(100)
    }
    throw new Error('点击后智谱清言的模型菜单没有展开，未发送问题')
  }

  /** 收起弹层，避免它遮住发送按钮或影响后续真实鼠标事件。 */
  async _closeThinkMenu() {
    if (!(await this._thinkMenuOpen())) return
    await this.session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' }
      const btn = [...document.querySelectorAll('${THINK_BUTTON_SEL}')].find(vis)
      if (btn) btn.click()
      return !!btn
    })()`).catch(() => false)
    const deadline = Date.now() + 1500
    while (Date.now() < deadline) {
      if (!(await this._thinkMenuOpen())) return
      await sleep(100)
    }
    throw new Error('模型菜单没有收起，未发送问题')
  }

  async _waitForSelection(check, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs
    let last = await this.readSelection()
    while (!check(last) && Date.now() < deadline) {
      await sleep(100)
      last = await this.readSelection()
    }
    return last
  }

  /** 在真实页面的模型菜单中选择一项，并核对按钮确实变成目标模型。 */
  async setModel(modelInput) {
    const choice = resolveModelChoice(modelInput)
    const before = await this.readSelection()
    if (!choice) return before
    if (before.modelName === choice.name) return before
    await this._openThinkMenu()
    const wanted = JSON.stringify(choice.name)
    const action = await this.session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' }
      const rows = [...document.querySelectorAll('${MODEL_ROW_SEL}')].filter(vis)
      const row = rows.find((el) => el.querySelector('strong')?.innerText.trim() === ${wanted})
      if (!row) return 'missing'
      row.click()
      return 'clicked'
    })()`).catch(() => 'error')
    if (action !== 'clicked') throw new Error(`智谱清言的模型菜单里找不到「${choice.name}」；页面可能改了可用模型，未发送问题`)
    const after = await this._waitForSelection((s) => s.modelName === choice.name)
    if (after.modelName !== choice.name) throw new Error(`切换模型失败：想要「${choice.name}」，页面当前显示「${after.modelName || '未知'}」，未发送问题`)
    return after
  }

  /** 打开思考强度子菜单并选择快速/深度/极致，核对按钮的对应显示名。 */
  async setReasoningEffort(effortInput) {
    const choice = resolveReasoningEffort(effortInput)
    const before = await this.readSelection()
    if (!choice) return before
    if (before.reasoningEffortName === choice.name) return before
    await this._openThinkMenu()
    const hovered = await this.session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' }
      const row = [...document.querySelectorAll('${EFFORT_ROW_SEL}')].find((el) => !el.closest('${EFFORT_OPTION_SEL}') && vis(el))
      if (!row) return JSON.stringify({ ok: false })
      row.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }))
      const r = row.getBoundingClientRect()
      return JSON.stringify({ ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2 })
    })()`).catch(() => '')
    let hover
    try { hover = JSON.parse(hovered) } catch { hover = { ok: false } }
    if (!hover.ok) throw new Error('模型菜单里找不到「思考强度」选项（页面结构可能变了），未发送问题')
    const wanted = JSON.stringify(choice.name)
    const visible = async () => await this.session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' }
      return [...document.querySelectorAll('${EFFORT_OPTION_SEL}')].some((el) => vis(el) && el.querySelector('strong')?.innerText.trim() === ${wanted})
    })()`).catch(() => false)
    let shown = await visible()
    if (!shown) {
      await this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hover.x, y: hover.y }).catch(() => {})
      const deadline = Date.now() + 1200
      while (!shown && Date.now() < deadline) {
        await sleep(100)
        shown = await visible()
      }
    }
    if (!shown) throw new Error(`「思考强度」子菜单没有显示「${choice.name}」，未发送问题`)
    const clicked = await this.session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' }
      const row = [...document.querySelectorAll('${EFFORT_OPTION_SEL}')].find((el) => vis(el) && el.querySelector('strong')?.innerText.trim() === ${wanted})
      if (!row) return false
      row.click()
      return true
    })()`).catch(() => false)
    if (!clicked) throw new Error(`无法点击思考强度「${choice.name}」，未发送问题`)
    const after = await this._waitForSelection((s) => s.reasoningEffortName === choice.name)
    if (after.reasoningEffortName !== choice.name) throw new Error(`切换思考强度失败：想要「${choice.name}」，页面当前显示「${after.reasoningEffortName || '未知'}」，未发送问题`)
    return after
  }

  /**
   * 应用本次显式指定的模型/思考强度；未指定的维度保持页面当前值。
   * 每次都在提交前读回按钮实际值，返回规范化的模型 id 与 effort 值。
   */
  async applyModelSettings({ model, reasoningEffort } = {}) {
    const wantedModel = resolveModelChoice(model)
    const wantedEffort = resolveReasoningEffort(reasoningEffort)
    let state = await this.readSelection()
    if (!state.modelName) throw new Error('找不到智谱清言的模型/思考强度按钮，无法确认本次使用哪个模型，未发送问题')
    if (wantedModel && state.modelName !== wantedModel.name) state = await this.setModel(wantedModel.id)
    if (wantedEffort && state.reasoningEffortName !== wantedEffort.name) state = await this.setReasoningEffort(wantedEffort.value)
    await this._closeThinkMenu()
    state = await this.readSelection()
    if (wantedModel && state.modelName !== wantedModel.name) throw new Error(`模型没有切到「${wantedModel.name}」（当前「${state.modelName || '未知'}」），未发送问题`)
    if (wantedEffort && state.reasoningEffortName !== wantedEffort.name) throw new Error(`思考强度没有切到「${wantedEffort.name}」（当前「${state.reasoningEffortName || '未知'}」），未发送问题`)
    return state
  }

  /**
   * 读最后一条回答的正文。
   *
   * ChatGLM 的思考和网页搜索过程在 .task-process 内，最终回答单独渲染成 .markdown-body；
   * 正文夹带的 .search-source-placeholder 是来源标签，不是模型正文，这里从离屏克隆中剔除。
   * 只读已可见正文；生成过程中的空节点不算有内容。
   */
  async readAnswer() {
    const raw = await this.session.evaluate(`(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' }
      const all = [...document.querySelectorAll('.assistant-message-item')].filter(vis)
      if (!all.length) return JSON.stringify({ count: 0, text: '' })
      const last = all[all.length - 1]
      const mds = [...last.querySelectorAll('.markdown-body')].filter((el) => !el.closest('.task-process') && vis(el))
      for (let i = mds.length - 1; i >= 0; i--) {
        const clone = mds[i].cloneNode(true)
        clone.querySelectorAll('.search-source-placeholder, .markdown-table-copy-icon-source, script, style').forEach((el) => el.remove())
        clone.style.position = 'fixed'; clone.style.left = '-100000px'; clone.style.top = '0'; clone.style.width = '800px'
        document.body.appendChild(clone)
        let text = ''
        try { text = (clone.innerText || '').trim() } finally { clone.remove() }
        if (text && !/^[.…·\s]*$/.test(text)) return JSON.stringify({ count: all.length, text })
      }
      return JSON.stringify({ count: all.length, text: '' })
    })()`).catch(() => null)
    if (!raw) return { count: 0, text: '' }
    let snapshot
    try { snapshot = JSON.parse(raw) } catch { return { count: 0, text: '' } }
    return { count: Number(snapshot.count) || 0, text: String(snapshot.text || '') }
  }

  /** 是否仍在生成：发送按钮会变成 send-button--stop（aria-label=停止生成）。探测失败时保守地按生成中处理。 */
  async isGenerating() {
    const r = await this.session.evaluate(`(() => {
      const vis = (el) => { const rect = el.getBoundingClientRect(); const style = getComputedStyle(el); return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' }
      return [...document.querySelectorAll('${STOP_SEL}')].some((el) => vis(el) && (String(el.className).includes('send-button--stop') || el.getAttribute('aria-label') === '停止生成'))
    })()`).catch(() => true)
    return r !== false
  }

  /**
   * 等回答写完。timeoutMs 只是本次等待预算，不是生成上限。
   * completed 需同时满足：有可见正文、仍稳定 (settleMs)、不在生成态且回答流已加载完。
   * 预算到期时仍在生成则返回 status=generating 让调用方续取，不把半截正文标成 truncated。
   */
  async waitAnswer({ baselineCount = 0, timeoutMs = 180000, settleMs = 2500, pollMs = 700, checkpoint = null } = {}) {
    const started = Date.now()
    const budget = Number.isFinite(timeoutMs) ? timeoutMs : Number.POSITIVE_INFINITY
    let lastText = ''
    let stableSince = 0
    while (Date.now() - started < budget) {
      await sleep(pollMs)
      if (this._lastStreamError) {
        const snap = await this.readAnswer()
        if (checkpoint && snap.count > baselineCount && snap.text) checkpoint.update(snap.text)
        throw pageFailure(this._lastStreamError, checkpoint)
      }
      if (await this.isLoginPromptVisible()) throw loginRequiredError(checkpoint)
      const { count, text } = await this.readAnswer()
      if (checkpoint && count > baselineCount && text) checkpoint.update(text)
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

    if (this._lastStreamError) {
      const snap = await this.readAnswer()
      if (checkpoint && snap.count > baselineCount && snap.text) checkpoint.update(snap.text)
      throw pageFailure(this._lastStreamError, checkpoint)
    }
    if (await this.isLoginPromptVisible()) throw loginRequiredError(checkpoint)
    const final = await this.readAnswer()
    if (checkpoint && final.count > baselineCount && final.text) checkpoint.update(final.text)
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
      `智谱清言没有给出回答（等了 ${Math.round((Date.now() - started) / 1000)}s）。\n` +
      '常见原因：访客额度或频率受限、登录状态变化、页面停在错误状态，或输入未被接受。'
    )
    if (checkpoint && typeof checkpoint.interrupt === 'function') {
      checkpoint.interrupt(err)
      err.checkpoint = checkpoint.info()
    }
    throw err
  }

  /**
   * 提问并拿回答。files 会读成文本与 prompt 一起注入输入框，不走平台附件上传。
   * 总文本不得超过 MAX_MESSAGE_CHARS；超限在本地拒绝，避免输入框静默截断文件尾部。
   */
  async ask({ prompt, files = [], timeoutMs = this.timeoutMs, newChat = true, onGenerating = null, pollMs = 700, settleMs = 2500, checkpoint = null, model = null, reasoningEffort = null } = {}) {
    const t0 = Date.now()
    if (!prompt || !String(prompt).trim()) throw new Error('prompt 不能为空')
    // 选项目标在导航/读文件前校验；拼错模型或档位绝不悄悄换成默认值，也不先打开新对话。
    const wantedModel = resolveModelChoice(model)
    const wantedEffort = resolveReasoningEffort(reasoningEffort)

    const block = buildFileBlock(files)
    let message = String(prompt).trim().replace(/\r\n?/g, '\n')
    if (block.text) {
      message = `${message}\n\n以下是随附文件的完整内容，请直接阅读：\n\n${block.text.replace(/\r\n?/g, '\n')}`
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      throw new Error(
        `注入内容太长：${message.length} 个 UTF-16 码元，超过 ChatGLM 输入框上限 ${MAX_MESSAGE_CHARS}。` +
        '发送会被截断，插件不会替上游静默裁掉后文。请减少文件数量、拆分大文件，或直接提出更短的问题。'
      )
    }

    if (newChat) {
      if (await this.isGenerating()) {
        throw new Error('智谱清言页面上已有一轮回答仍在生成，且不属于当前可续取的任务。请不要发「继续」或重复提问；等它完成或手动停止后再开始新问题。')
      }
      const ok = await this.newChat()
      if (!ok) throw new Error('没能打开智谱清言对话页（页面可能卡住、访客被重定向或加载失败）')
    } else if (!(await this.hasComposer())) {
      throw new Error('当前页面没有输入框，可能不在对话页')
    }
    if (await this.isLoginPromptVisible()) throw loginRequiredError(checkpoint)
    const selection = await this.applyModelSettings({ model: wantedModel?.id, reasoningEffort: wantedEffort?.value })

    const before = await this.readAnswer()
    const remaining = await this.clearComposer()
    if (remaining !== 0) throw new Error(`输入框没有清空（残留 ${remaining} 个 UTF-16 码元），已停止发送以免与旧内容混在一起`)

    await this.type(message)
    const typed = await this.composerLength()
    if (typed !== message.length) {
      throw new Error(`输入框实际只接收到 ${typed} / ${message.length} 个 UTF-16 码元，内容可能被截断或页面已切换；已停止发送`)
    }
    this.resetStreamState()
    await this.submit()

    let waited
    try {
      waited = await this.waitAnswer({ baselineCount: before.count, timeoutMs, pollMs, settleMs, checkpoint })
    } catch (e) {
      if (e && typeof e === 'object' && selection) e.selection = selection
      throw e
    }
    if (waited.status === 'generating') {
      const partialChars = waited.partialChars ?? waited.text.length
      if (typeof onGenerating === 'function') {
        await onGenerating({ partialChars, seconds: (Date.now() - t0) / 1000, checkpoint: checkpoint?.info?.(), selection })
        waited = await this.waitAnswer({
          baselineCount: before.count,
          timeoutMs: Number.POSITIVE_INFINITY,
          pollMs,
          settleMs,
          checkpoint,
        })
      } else {
        return {
          status: 'generating',
          partialChars,
          seconds: (Date.now() - t0) / 1000,
          injectedBytes: block.bytes,
          files: block.names,
          messageChars: message.length,
          ...selection,
          ...(checkpoint ? { checkpoint: checkpoint.info() } : {}),
        }
      }
    }
    return {
      status: 'completed',
      answer: waited.text,
      truncated: Boolean(waited.truncated),
      seconds: (Date.now() - t0) / 1000,
      injectedBytes: block.bytes,
      files: block.names,
      messageChars: message.length,
      ...selection,
    }
  }

  /**
   * 续取一个仍在页面上的回答：只读 DOM，不导航、不输入、不提交。
   * 原收集进程存活时由它继续在同一条 CDP 连接上收集；父进程重启后这里只读页面恢复。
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
      if (this._lastStreamError) {
        const snap = await this.readAnswer().catch(() => null)
        if (checkpoint && snap?.text) checkpoint.update(snap.text)
        throw pageFailure(this._lastStreamError, checkpoint)
      }
      const now = await this.readAnswer().catch(() => null)
      if (checkpoint && now?.text) checkpoint.update(now.text)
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
        const whole = await this.readAnswer().catch(() => null)
        if (whole && (whole.count <= 1 || whole.text === ready)) ready = whole.text || ''
        else ready = ''
        if (ready && Date.now() - lastActivity >= settleMs) {
          checkpoint?.complete?.(ready)
          return { status: 'completed', answer: ready, truncated: false, seconds: (Date.now() - started) / 1000 }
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
      const page = targets.find((t) => t.type === 'page' && isChatglmPageUrl(t.url))
      out.pageFound = Boolean(page)
      if (page) {
        out.url = page.url
        let probe = null
        try {
          probe = new CdpSession(await openWebSocket(page.webSocketDebuggerUrl, 5000), page)
          const now = await this.readSelection(probe)
          if (now.model) out.model = now.model
          if (now.modelName) out.model_name = now.modelName
          if (now.reasoningEffort) out.reasoning_effort = now.reasoningEffort
          if (now.reasoningEffortName) out.reasoning_effort_name = now.reasoningEffortName
        } catch { /* 只读可选项探测失败不影响 CDP/page 状态 */ }
        finally { try { probe?.close() } catch { /* ignore */ } }
      }
    } catch (e) {
      out.error = e?.message || String(e)
    }
    return out
  }
}
