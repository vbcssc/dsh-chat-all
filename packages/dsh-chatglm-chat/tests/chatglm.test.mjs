import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { apply, resolveConfig, mapChoiceFields } from '../lib/index.js'
import { MODEL_CHOICES, REASONING_EFFORT_CHOICES, resolveModelChoice, resolveReasoningEffort, canonicalModelName, canonicalEffortName } from '../lib/choices.mjs'
import { AnswerCheckpoint, normalizeCheckpointError } from '../lib/checkpoint.mjs'
import { ChatGlmBridge, parseStreamFailure, formatStreamFailure, DEFAULT_PORT, DEFAULT_HOME, DEFAULT_CHROME, MAX_MESSAGE_CHARS } from '../lib/bridge.mjs'

function fakeCtx() {
  const tools = []
  return { tools: { register: (t) => { tools.push(t); return () => {} } }, registered: tools }
}

function chatTool() {
  const ctx = fakeCtx()
  apply(ctx, {})
  return ctx.registered.find((t) => t.name === 'chatglm_chat')
}

test('ChatGLM 默认配置：端口、地址、超时、快照目录与专用 profile', () => {
  const c = resolveConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.cdpPort, 9340)
  assert.equal(c.cdpPort, DEFAULT_PORT)
  assert.equal(c.homeUrl, 'https://chatglm.cn/')
  assert.equal(c.homeUrl, DEFAULT_HOME)
  assert.equal(c.chromeExe, DEFAULT_CHROME)
  assert.equal(c.timeoutMs, 180000)
  assert.equal(c.autoLaunch, true)
  assert.equal(c.appMode, true)
  assert.equal(c.saveDir, path.join(os.homedir(), '.dsh', 'chatglm-chat', 'checkpoints'))
  assert.equal('autoThinking' in c, false, '不应保留 Qwen 专属开关')
  assert.match(ChatGlmBridge.defaultProfileDir(), /dsh[\\/]chrome-profile-chatglm$/)
})

test('80000 UTF-16 码元常量的边界含义', () => {
  assert.equal(MAX_MESSAGE_CHARS, 80000)
  assert.equal('汉'.repeat(80000).length, MAX_MESSAGE_CHARS)
  assert.equal('😀'.repeat(40000).length, MAX_MESSAGE_CHARS)
  assert.equal('😀'.repeat(40001).length > MAX_MESSAGE_CHARS, true)
})

test('描述说明 ChatGLM 的注入方式、访客限制、输入硬上限和思考过滤', () => {
  const d = chatTool().description
  assert.match(d, /智谱清言 ChatGLM/)
  assert.match(d, /chatglm\.cn/)
  assert.match(d, /读取成文本/)
  assert.match(d, /不走上传/)
  assert.match(d, /附件上传要求登录/)
  assert.match(d, /80000 个 UTF-16 码元/)
  assert.match(d, /不会悄悄截掉/)
  assert.match(d, /思考过程和网页搜索过程/)
  assert.match(d, /来源标签/)
  assert.match(d, /HTTP 429/)
  assert.doesNotMatch(d, /30 万|usage|input_tokens|console4Json|深度思考.*clicked|Qwen/i)
})

test('ChatGLM 输出 schema 不含已移除的 thinking/usage，但保留错误码与快照字段', () => {
  const p = chatTool().output.schema.properties
  assert.equal('thinking' in p, false)
  assert.equal('usage' in p, false)
  for (const k of ['ok', 'status', 'job_id', 'partial_chars', 'saved_path', 'saved_chars', 'error_code', 'request_id', 'answer', 'files', 'injected_bytes', 'message_chars', 'truncated', 'error']) assert.ok(p[k], '缺少 ' + k)
  assert.match(p.error_code.description, /10061/)
})

test('文件参数与 skill 描述一致：注入而非上传，给出 80000 上限', () => {
  const params = chatTool().parameters.properties
  assert.match(params.files.description, /注入/)
  assert.match(params.files.description, /不是平台附件上传/)
  assert.match(params.files.description, /80000/)
  assert.match(params.prompt.description, /80000/)
})

test('聊天描述写清 timeout_ms 是等待预算、job_id 续取、cancelled 与快照恢复', () => {
  const d = chatTool().description
  assert.match(d, /不是生成上限/)
  assert.match(d, /status=generating/)
  assert.match(d, /调用 chatglm_chat.*job_id/)
  assert.match(d, /cancel_job_id/)
  assert.match(d, /chatglm-chat\/checkpoints/)
  assert.match(d, /不会悄悄截掉|不继承上一轮/)
  assert.match(d, /不继承上一轮网页上下文/)
})

test('429 业务 JSON：保留 HTTP 状态、原始业务码和中文限流说明', () => {
  const r = parseStreamFailure(JSON.stringify({ code: 10061, message: '请求过于频繁，请稍后再试', request_id: 'rid-429' }), 429)
  assert.equal(r.code, '10061')
  assert.equal(r.httpStatus, 429)
  assert.equal(r.message, '请求过于频繁，请稍后再试')
  const f = formatStreamFailure(r)
  assert.match(f, /^智谱清言生成失败：/)
  assert.match(f, /10061/)
  assert.match(f, /HTTP 429/)
})

test('HTTP 错误无 JSON 时退回状态码与文本；HTML 不乱当成功', () => {
  const plain = parseStreamFailure('Bad Gateway from upstream', 502)
  assert.equal(plain.code, '502')
  assert.equal(plain.message, 'Bad Gateway from upstream')
  assert.equal(plain.httpStatus, 502)
  const html = parseStreamFailure('<html><body>rate limited</body></html>', 429)
  assert.equal(html.code, '429')
  assert.match(html.message, /rate limited/)
})

test('SSE last_error 非空才报错，正常 init/finish 的空对象不误报', () => {
  const ok = ['data: {"status":"init","last_error":{},"parts":[{"content":[{"type":"think","think":"x"}]}]}', 'data: {"status":"finish","last_error":{},"parts":[{"content":[{"type":"text","text":"成功"}]}]}'].join('\n')
  assert.equal(parseStreamFailure(ok, 200), null)
  const bad = ['data: {"status":"init","last_error":{}}', 'data: {"status":"finish","last_error":{"code":10061,"message":"请求过于频繁，请稍后再试","request_id":"r-sse"}}'].join('\n')
  const r = parseStreamFailure(bad, 200)
  assert.equal(r.code, '10061')
  assert.equal(r.message, '请求过于频繁，请稍后再试')
  assert.equal(r.requestId, 'r-sse')
})

test('回答正文中出现 last_error 字样不被当作协议错误', () => {
  const body = 'data: {"status":"finish","last_error":{},"parts":[{"content":[{"type":"text","text":"字段 last_error: {} 不是错误"}]}]}'
  assert.equal(parseStreamFailure(body, 200), null)
})

test('parts[].last_error 与嵌套 HTTP error 的业务错误可解析', () => {
  const nested = 'data: {"parts":[{"last_error":{"code":"RATE_LIMITED","message":"稍后再试"}}]}'
  const r = parseStreamFailure(nested, 200)
  assert.equal(r.code, 'RATE_LIMITED')
  assert.equal(r.message, '稍后再试')
  const http = parseStreamFailure(JSON.stringify({ error: { code: 10061, message: '流量超限' } }), 429)
  assert.equal(http.code, '10061')
  assert.equal(http.message, '流量超限')
})

test('formatStreamFailure 可带 RequestId；无错误详情仍有兜底文案', () => {
  const s = formatStreamFailure({ code: 'X1', requestId: 'rid-9', message: '坏了' })
  assert.match(s, /坏了/)
  assert.match(s, /错误码 X1/)
  assert.match(s, /RequestId rid-9/)
  assert.match(formatStreamFailure(null), /服务端返回错误/)
})

test('桥接构造只带 ChatGLM 所需状态，resetStreamState 清流和错误并推进 epoch', () => {
  const b = new ChatGlmBridge({ timeoutMs: 12345 })
  assert.equal(b.port, 9340)
  assert.equal(b.homeUrl, 'https://chatglm.cn/')
  assert.equal(b.timeoutMs, 12345)
  assert.equal(b.autoLaunch, true)
  assert.equal(b.appMode, true)
  assert.equal('autoThinking' in b, false)
  const epoch = b._streamEpoch
  b._activeAnswerStreams.add('old')
  b._lastStreamError = { code: 'X', message: '旧错误' }
  b.resetStreamState()
  assert.equal(b._streamEpoch, epoch + 1)
  assert.equal(b.isStreamActive(), false)
  assert.equal(b._lastStreamError, null)
})

test('CDP Network 只把 ChatGLM 回答 POST 计入在途流并在 loadingFinished 清理', async () => {
  const b = new ChatGlmBridge()
  const sent = []
  b.session = { send: async (method, params) => { sent.push({ method, params }); return { body: 'data: {"status":"finish","last_error":{}}', base64Encoded: false } } }
  const ev = (method, requestId, extra = {}) => ({ method, params: { requestId, ...extra } })
  const url = 'https://chatglm.cn/chatglm/agent-api/chat/stream'
  for (const other of [
    { method: 'Network.requestWillBeSent', params: { requestId: 'get', request: { url, method: 'GET' } } },
    { method: 'Network.requestWillBeSent', params: { requestId: 'opt', request: { url, method: 'OPTIONS' } } },
    { method: 'Network.requestWillBeSent', params: { requestId: 'track', request: { url: 'https://sdata.chatglm.cn/frontend/chatglm/track', method: 'POST' } } },
    { method: 'Network.requestWillBeSent', params: { requestId: 'old', request: { url: 'https://cs-stream.qianwenai.com/sse/console4Json/1', method: 'POST' } } },
  ]) await b._onStreamEvent(other)
  assert.equal(b.isStreamActive(), false)
  await b._onStreamEvent(ev('Network.requestWillBeSent', 'r1', { request: { url: url + '?x=1', method: 'POST' } }))
  assert.equal(b.isStreamActive(), true)
  await b._onStreamEvent(ev('Network.responseReceived', 'r1', { response: { status: 200, mimeType: 'text/event-stream' } }))
  assert.equal(b._streamReqIds.get('r1').status, 200)
  await b._onStreamEvent(ev('Network.loadingFinished', 'r1'))
  assert.equal(b.isStreamActive(), false)
  assert.equal(b._streamReqIds.size, 0)
  assert.equal(b._lastStreamError, null)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].method, 'Network.getResponseBody')
})

test('HTTP 429 回答流的响应体业务码被保留；base64 也能解', async () => {
  const b = new ChatGlmBridge()
  const body = JSON.stringify({ code: 10061, message: '请求过于频繁，请稍后再试' })
  b.session = { send: async () => ({ body: Buffer.from(body, 'utf8').toString('base64'), base64Encoded: true }) }
  const req = { method: 'Network.requestWillBeSent', params: { requestId: 'r429', request: { url: 'https://chatglm.cn/chatglm/agent-api/chat/stream', method: 'POST' } } }
  await b._onStreamEvent(req)
  await b._onStreamEvent({ method: 'Network.responseReceived', params: { requestId: 'r429', response: { status: 429 } } })
  await b._onStreamEvent({ method: 'Network.loadingFinished', params: { requestId: 'r429' } })
  assert.equal(b.isStreamActive(), false)
  assert.equal(b._lastStreamError.code, '10061')
  assert.equal(b._lastStreamError.httpStatus, 429)
  assert.match(formatStreamFailure(b._lastStreamError), /请求过于频繁，请稍后再试.*10061.*HTTP 429/)
})

test('回答流 loadingFailed 记 STREAM_INTERRUPTED；reset 后的迟到响应不污染新轮次', async () => {
  const b = new ChatGlmBridge()
  b.session = { send: async () => ({ body: JSON.stringify({ code: 10061, message: '旧请求报错' }), base64Encoded: false }) }
  const start = (id) => ({ method: 'Network.requestWillBeSent', params: { requestId: id, request: { url: 'https://chatglm.cn/chatglm/agent-api/chat/stream', method: 'POST' } } })
  await b._onStreamEvent(start('r-old'))
  b.resetStreamState()
  await b._onStreamEvent({ method: 'Network.loadingFinished', params: { requestId: 'r-old' } })
  assert.equal(b._lastStreamError, null, 'reset 清掉的旧流不能写入新轮次')
  await b._onStreamEvent(start('r-new'))
  await b._onStreamEvent({ method: 'Network.loadingFailed', params: { requestId: 'r-new', errorText: 'net::ERR_CONNECTION_RESET' } })
  assert.equal(b.isStreamActive(), false)
  assert.equal(b._lastStreamError.code, 'STREAM_INTERRUPTED')
  assert.match(b._lastStreamError.message, /回答流中断：net::ERR_CONNECTION_RESET/)
})

test('isGenerating 的页面探针同时识别 send-button--stop 和「停止生成」标签', async () => {
  const b = new ChatGlmBridge()
  let expr = ''
  b.session = { evaluate: async (x) => { expr = x; return false } }
  assert.equal(await b.isGenerating(), false)
  assert.match(expr, /send-button--stop/)
  assert.match(expr, /停止生成/)
})

test('readAnswer 解析页面返回的正文快照；探测异常时按空回答处理，不抛裸异常', async () => {
  const b = new ChatGlmBridge()
  let expr = ''
  b.session = { evaluate: async (x) => { expr = x; return JSON.stringify({ count: 1, text: '第一段\n\n第二段 END' }) } }
  assert.deepEqual(await b.readAnswer(), { count: 1, text: '第一段\n\n第二段 END' })
  assert.match(expr, /assistant-message-item/)
  assert.match(expr, /\.task-process/)
  assert.match(expr, /\.search-source-placeholder/)
  assert.match(expr, /cloneNode\(true\)/)
  b.session = { evaluate: async () => { throw new Error('CDP closed') } }
  assert.deepEqual(await b.readAnswer(), { count: 0, text: '' })
})

test('stopGenerating：找不到按钮即未在生成；找到后用 DOM click 并确认退出生成态', async () => {
  const b = new ChatGlmBridge()
  let calls = 0
  const dispatched = []
  b.session = { evaluate: async () => { calls += 1; return calls === 1 ? null : true }, send: async (m) => { dispatched.push(m) } }
  assert.deepEqual(await b.stopGenerating(), { wasGenerating: false, clicked: false, stopped: true })
  calls = 0; dispatched.length = 0
  b.session.evaluate = async () => { calls += 1; return calls === 1 ? { x: 11, y: 22 } : true }
  b.isGenerating = async () => false
  assert.deepEqual(await b.stopGenerating(), { wasGenerating: true, clicked: true, stopped: true })
  assert.deepEqual(dispatched, [], 'DOM click 已生效，不应再发鼠标事件')
})

test('stopGenerating：DOM click 没停下时退回真实鼠标事件并复查', async () => {
  const b = new ChatGlmBridge()
  let calls = 0, checks = 0
  const dispatched = []
  b.session = { evaluate: async () => { calls += 1; return calls === 1 ? { x: 31, y: 47 } : true }, send: async (m, p) => { dispatched.push([m, p.type, p.x, p.y]) } }
  b.isGenerating = async () => { checks += 1; return checks === 1 }
  const r = await b.stopGenerating()
  assert.deepEqual(r, { wasGenerating: true, clicked: true, stopped: true })
  assert.deepEqual(dispatched, [['Input.dispatchMouseEvent', 'mousePressed', 31, 47], ['Input.dispatchMouseEvent', 'mouseReleased', 31, 47]])
})

function makeStubBridge() {
  const b = new ChatGlmBridge({ timeoutMs: 5000 })
  let typed = ''
  const calls = []
  const selections = []
  const shown = { model: 'glm-5.3-flash', modelName: 'GLM-5.3-Flash', reasoningEffort: 'low', reasoningEffortName: '快速' }
  b.applyModelSettings = async (opts = {}) => {
    calls.push('select'); selections.push(opts || {})
    const out = { ...shown }
    if (opts?.model) { out.model = opts.model; out.modelName = opts.model === 'glm-5.3' ? 'GLM-5.3' : 'GLM-5.3-Flash' }
    if (opts?.reasoningEffort) { out.reasoningEffort = opts.reasoningEffort; out.reasoningEffortName = { low: '快速', high: '深度', max: '极致' }[opts.reasoningEffort] || opts.reasoningEffort }
    return out
  }
  b.isGenerating = async () => false
  b.newChat = async () => { calls.push('newChat'); return true }
  b.readAnswer = async () => ({ count: 0, text: '' })
  b.clearComposer = async () => { calls.push('clear'); return 0 }
  b.type = async (text) => { calls.push('type'); typed = text }
  b.composerLength = async () => typed.length
  b.submit = async () => { calls.push('submit') }
  b.waitAnswer = async () => { calls.push('wait'); return { status: 'completed', text: '最终回答', truncated: false } }
  return { b, calls, selections, getTyped: () => typed, setTyped: (v) => { typed = v } }
}

test('ask 成功提交：新开对话、清空、输入全文、重置流状态再提交，结果无 usage/thinking', async () => {
  const { b, calls, getTyped } = makeStubBridge()
  b._lastStreamError = { code: 'OLD', message: '上一轮旧错误' }
  b._activeAnswerStreams.add('old')
  const r = await b.ask({ prompt: '  只回复收到  ' })
  assert.equal(getTyped(), '只回复收到')
  assert.deepEqual(calls, ['newChat', 'select', 'clear', 'type', 'submit', 'wait'])
  assert.equal(b._lastStreamError, null)
  assert.equal(b.isStreamActive(), false)
  assert.equal(r.status, 'completed')
  assert.equal(r.answer, '最终回答')
  assert.equal(r.messageChars, '只回复收到'.length)
  assert.equal(r.truncated, false)
  assert.equal('thinking' in r, false)
  assert.equal('usage' in r, false)
})

test('输入上限按 UTF-16 码元：80000 个 ASCII 正好通过，80001 在本地拒绝且不导航', async () => {
  const ok = makeStubBridge()
  const r = await ok.b.ask({ prompt: 'a'.repeat(80000) })
  assert.equal(r.status, 'completed')
  assert.equal(ok.getTyped().length, 80000)
  assert.equal(r.messageChars, 80000)
  const too = makeStubBridge()
  await assert.rejects(() => too.b.ask({ prompt: 'a'.repeat(80001) }), /80001.*80000/)
  assert.deepEqual(too.calls, [], '超限必须在浏览器动作之前拒绝')
})

test('80000 码元也接受 80000 个汉字或 40000 个基本 Emoji；40001 个 Emoji 超限', async () => {
  const zh = makeStubBridge()
  const rz = await zh.b.ask({ prompt: '汉'.repeat(80000) })
  assert.equal(rz.status, 'completed')
  assert.equal(zh.getTyped().length, 80000)
  const emoji = makeStubBridge()
  const re = await emoji.b.ask({ prompt: '😀'.repeat(40000) })
  assert.equal(re.status, 'completed')
  assert.equal(emoji.getTyped().length, 80000)
  const over = makeStubBridge()
  await assert.rejects(() => over.b.ask({ prompt: '😀'.repeat(40001) }), /80002.*80000/)
  assert.deepEqual(over.calls, [])
})

test('文件注入计入同一 80000 上限：小文件能读全文，prompt 加文件块超限时本地拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatglm-inject-'))
  const small = path.join(dir, 'small.txt')
  const huge = path.join(dir, 'huge.txt')
  fs.writeFileSync(small, '开头普通文字\r\n末尾标记 GLM-INJECT-7Q2Z\r\n', 'utf8')
  fs.writeFileSync(huge, 'x'.repeat(79960), 'utf8')
  try {
    const good = makeStubBridge()
    const r = await good.b.ask({ prompt: '读文件回答标记', files: [small] })
    const typed = good.getTyped()
    assert.match(typed, /以下是随附文件的完整内容/)
    assert.match(typed, /GLM-INJECT-7Q2Z/)
    assert.equal(typed.includes('\r'), false, 'CRLF 统一为 LF，避免输入框归一化导致长度误判')
    assert.equal(r.files[0], 'small.txt')
    assert.equal(r.injectedBytes, fs.statSync(small).size)
    assert.equal(r.messageChars, typed.length)
    assert.ok(r.messageChars <= 80000)
    const bad = makeStubBridge()
    await assert.rejects(() => bad.b.ask({ prompt: '读长文件', files: [huge] }), /超过 ChatGLM 输入框上限 80000/)
    assert.deepEqual(bad.calls, [])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('prompt 的 CRLF 被规范为 LF，实际 messageChars 与输入框一致', async () => {
  const { b, getTyped } = makeStubBridge()
  const r = await b.ask({ prompt: '第一行\r\n第二行\r第三行\n' })
  assert.equal(getTyped(), '第一行\n第二行\n第三行')
  assert.equal(r.messageChars, '第一行\n第二行\n第三行'.length)
})

test('输入框实际接收长度与文本不一致时停止提交，不把截断的输入发出去', async () => {
  const { b, calls } = makeStubBridge()
  b.type = async () => { calls.push('type') }
  b.composerLength = async () => 7
  await assert.rejects(() => b.ask({ prompt: '123456789' }), /实际只接收到 7 \/ 9 个 UTF-16 码元/)
  assert.deepEqual(calls, ['newChat', 'select', 'clear', 'type'])
  assert.equal(calls.includes('submit'), false)
})

test('输入框清空失败或页面有未知生成中回答时不提交新问题', async () => {
  const dirty = makeStubBridge()
  dirty.b.clearComposer = async () => 5
  await assert.rejects(() => dirty.b.ask({ prompt: '新问题' }), /输入框没有清空（残留 5 个 UTF-16 码元）/)
  assert.equal(dirty.calls.includes('submit'), false)
  const busy = makeStubBridge()
  busy.b.isGenerating = async () => true
  await assert.rejects(() => busy.b.ask({ prompt: '继续' }), /已有一轮回答仍在生成.*不要发「继续」/)
  assert.deepEqual(busy.calls, [])
  const notChat = makeStubBridge()
  notChat.b.hasComposer = async () => false
  await assert.rejects(() => notChat.b.ask({ prompt: '新问题', newChat: false }), /当前页面没有输入框/)
  assert.deepEqual(notChat.calls, [])
})

test('ask 带 onGenerating：预算到期回调并继续同一轮，最终 completed 不含半截草稿字段', async () => {
  const { b, calls } = makeStubBridge()
  let waits = 0
  b.waitAnswer = async () => {
    calls.push('wait' + ++waits)
    return waits === 1
      ? { status: 'generating', text: '仅内部草稿', partialChars: 5, seconds: 1 }
      : { status: 'completed', text: '最终完整终稿', truncated: false, seconds: 2 }
  }
  const seen = []
  const r = await b.ask({ prompt: '长回答', onGenerating: async (info) => { seen.push(info) } })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].partialChars, 5)
  assert.equal(waits, 2)
  assert.deepEqual(calls, ['newChat', 'select', 'clear', 'type', 'submit', 'wait1', 'wait2'])
  assert.equal(r.status, 'completed')
  assert.equal(r.answer, '最终完整终稿')
  assert.equal('partialChars' in r, false)
  assert.equal('usage' in r, false)
})

test('ask 不带 onGenerating：预算到期返回 generating 与进度，不带 answer、不标 truncated', async () => {
  const { b, calls } = makeStubBridge()
  b.waitAnswer = async () => { calls.push('wait'); return { status: 'generating', text: '内部半截不要外泄', partialChars: 8, seconds: 3 } }
  const r = await b.ask({ prompt: '长回答' })
  assert.equal(r.status, 'generating')
  assert.equal(r.partialChars, 8)
  assert.equal('answer' in r, false)
  assert.equal('truncated' in r, false)
  assert.equal(r.messageChars, 3)
  assert.ok(Number.isFinite(r.seconds) && r.seconds >= 0)
  assert.deepEqual(calls, ['newChat', 'select', 'clear', 'type', 'submit', 'wait'])
})

test('ChatGLM 限流失败时快照保留最后正文，错误元数据保留业务码与说明', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatglm-cp-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cp = new AnswerCheckpoint({ dir, jobId: 'chatglm-rate-limit' })
  cp.update('已写出的第一段。')
  const failure = parseStreamFailure(JSON.stringify({ code: 10061, message: '请求过于频繁，请稍后再试' }), 429)
  const err = new Error(formatStreamFailure(failure))
  err.pageError = failure
  const info = cp.interrupt(err)
  assert.equal(info.status, 'interrupted')
  assert.equal(info.saved, true)
  assert.equal(info.savedChars, '已写出的第一段。'.length)
  assert.equal(fs.readFileSync(info.path, 'utf8'), '已写出的第一段。')
  assert.equal(info.error.code, '10061')
  assert.equal(info.error.message, '请求过于频繁，请稍后再试')
  assert.match(info.error.detail, /^智谱清言生成失败：请求过于频繁，请稍后再试/)
  const meta = JSON.parse(fs.readFileSync(info.statePath, 'utf8'))
  assert.equal(meta.status, 'interrupted')
  assert.equal(meta.error.code, '10061')
  const again = cp.interrupt(new Error('迟到错误'))
  assert.equal(again.error.code, '10061', '重复报错幂等，不覆盖第一次真实错误')
})

test('真实 tools/chat.mjs 的失败分支输出结构化 JSON，使用 stdin 指定的 65528 端口而非默认值', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatglm-cli-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../tools/chat.mjs', import.meta.url))
  const payload = { jobId: 'chatglm-cli-fail', prompt: '不应发送', cdpPort: 65528, autoLaunch: false, timeoutMs: 1000, saveDir: dir }
  const r = spawnSync(process.execPath, [cli, '--stdin-stream-json'], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 20000 })
  assert.equal(r.status, 1)
  assert.equal(r.stderr, '')
  const lines = r.stdout.trim().split(/\r?\n/).map((x) => JSON.parse(x))
  const failed = lines.findLast((x) => x.type === 'result')
  assert.ok(failed)
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.jobId, 'chatglm-cli-fail')
  assert.match(failed.error, /智谱清言没有以调试模式运行（127\.0\.0\.1:65528 无响应）/)
  assert.match(failed.error, /--remote-debugging-port=65528/)
})

test('chatglm_chat 执行器对 completed 结果不夹带旧平台字段；未知 job_id 明确失败', async () => {
  const ctx = fakeCtx()
  const spawned = []
  apply(ctx, {}, {
    getRuntime: () => ({ file: 'fake-node', env: {} }),
    runScript: async (runtime, payload) => { spawned.push(payload); return { stage: 'result', result: { ok: true, status: 'completed', answer: '收到', seconds: 1.5, files: [], injected_bytes: 0, message_chars: 2, truncated: false, usage: { totalTokens: 9 }, thinking: 'already' } } },
  })
  const chat = ctx.registered.find((t) => t.name === 'chatglm_chat')
  const r = await chat.execute({ prompt: '只回复收到', files: [], timeout_ms: 5000 }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'completed')
  assert.equal(r.answer, '收到')
  assert.equal('usage' in r, false)
  assert.equal('thinking' in r, false)
  assert.match(spawned[0].jobId, /^chatglm-/)
  assert.equal('autoThinking' in spawned[0], false)
  const missing = await chat.execute({ job_id: 'chatglm-not-found' }, {})
  assert.equal(missing.ok, false)
  assert.match(missing.error, /找不到任务 chatglm-not-found/)
})


test('模型选项与页面接口值一致：两个模型、三档思考强度及界面别名', () => {
  assert.deepEqual(MODEL_CHOICES.map((m) => [m.id, m.name]), [['glm-5.3-flash', 'GLM-5.3-Flash'], ['glm-5.3', 'GLM-5.3']])
  assert.deepEqual(REASONING_EFFORT_CHOICES.map((e) => [e.value, e.name]), [['low', '快速'], ['high', '深度'], ['max', '极致']])
  for (const input of ['glm-5.3', 'GLM-5.3', ' GLM-5.3 ', 'glm 5.3', 'glm_5.3']) assert.equal(resolveModelChoice(input).id, 'glm-5.3')
  for (const input of ['glm-5.3-flash', 'GLM-5.3-Flash', 'GLM-5.3 Flash', 'glm_5.3_flash', 'flash', 'FLASH']) assert.equal(resolveModelChoice(input).id, 'glm-5.3-flash')
  for (const value of [undefined, null, '', '   ']) {
    assert.equal(resolveModelChoice(value), null)
    assert.equal(resolveReasoningEffort(value), null)
  }
  for (const input of ['low', 'LOW', '快速']) assert.equal(resolveReasoningEffort(input).value, 'low')
  for (const input of ['high', 'HIGH', '深度']) assert.equal(resolveReasoningEffort(input).value, 'high')
  for (const input of ['max', 'Max', '极致']) assert.equal(resolveReasoningEffort(input).value, 'max')
  assert.throws(() => resolveModelChoice('GLM-5.4'), /不支持的 ChatGLM 模型.*GLM-5\.3-Flash.*GLM-5\.3/)
  assert.throws(() => resolveModelChoice('gpt-4'), /可选.*glm-5\.3-flash.*glm-5\.3/)
  assert.throws(() => resolveReasoningEffort('medium'), /不支持的 ChatGLM 思考强度.*low.*high.*max/)
  assert.throws(() => resolveReasoningEffort('极速'), /快速.*深度.*极致/)
  assert.equal(canonicalModelName('GLM-5.3-Flash'), 'glm-5.3-flash')
  assert.equal(canonicalModelName('GLM-5.3'), 'glm-5.3')
  assert.equal(canonicalModelName('未来模型'), '未来模型', '未知页面标签如实保留，不冒充已知模型 id')
  assert.equal(canonicalEffortName('快速'), 'low')
  assert.equal(canonicalEffortName('深度'), 'high')
  assert.equal(canonicalEffortName('极致'), 'max')
  assert.equal(canonicalEffortName(''), '')
})

test('配置默认值与别名：model 与 reasoningEffort 规范化为接口值，非法配置在加载时抛错', () => {
  const empty = resolveConfig({})
  assert.equal(empty.model, '')
  assert.equal(empty.reasoningEffort, '')
  const c = resolveConfig({ model: ' GLM-5.3 ', reasoningEffort: '极致' })
  assert.equal(c.model, 'glm-5.3')
  assert.equal(c.reasoningEffort, 'max')
  const d = resolveConfig({ model: 'flash', reasoningEffort: 'HIGH' })
  assert.equal(d.model, 'glm-5.3-flash')
  assert.equal(d.reasoningEffort, 'high')
  assert.equal(resolveConfig({ model: '', reasoningEffort: '  ' }).model, '')
  assert.throws(() => resolveConfig({ model: 'GLM-5.4' }), /不支持的 ChatGLM 模型/)
  assert.throws(() => resolveConfig({ reasoningEffort: 'medium' }), /不支持的 ChatGLM 思考强度/)
})

test('工具参数与输出 schema 暴露模型和思考强度；渲染展示实际生效值', () => {
  const tool = chatTool()
  const params = tool.parameters.properties
  assert.equal(params.model.type, 'string')
  assert.match(params.model.description, /glm-5\.3-flash/)
  assert.match(params.model.description, /glm-5\.3（/)
  assert.match(params.model.description, /沿用页面当前/)
  assert.match(params.model.description, /不能用于 job_id/)
  assert.equal(params.reasoning_effort.type, 'string')
  for (const token of ['low（快速）', 'high（深度', 'max（极致', '中文显示名', '续取不重选']) assert.match(params.reasoning_effort.description, new RegExp(token))
  assert.equal('enum' in params.reasoning_effort, false, 'schema 不锁死 enum，才可接受中文显示名')
  assert.equal(tool.parameters.additionalProperties, false)
  const desc = tool.description
  for (const token of ['模型与思考强度', 'glm-5.3-flash', 'glm-5.3', 'low（快速）', 'high（深度', 'max（极致', '沿用页面当前', '可能继续沿用', 'LOGIN_REQUIRED', 'model_name', 'reasoning_effort_name', '读回的实际值']) assert.ok(desc.includes(token), '描述缺少 ' + token)
  assert.match(desc, /不会降级成别的模型或档位/)
  assert.doesNotMatch(desc, /autoThinking/)
  const out = tool.output.schema.properties
  for (const k of ['model', 'model_name', 'reasoning_effort', 'reasoning_effort_name']) assert.equal(out[k].type, 'string', '缺少输出 ' + k)
  assert.match(out.error_code.description, /LOGIN_REQUIRED/)
  const actual = { model: 'glm-5.3', model_name: 'GLM-5.3', reasoning_effort: 'max', reasoning_effort_name: '极致' }
  const done = tool.output.render({}, { ok: true, status: 'completed', answer: '收到。', seconds: 12.3, ...actual })[0].text
  assert.match(done, /^智谱清言 ChatGLM · GLM-5\.3 · 思考强度 极致 · 12\.3s/m)
  assert.ok(done.endsWith('收到。'))
  const pending = tool.output.render({}, { ok: true, status: 'generating', job_id: 'chatglm-g', waited_ms: 60000, partial_chars: 12, ...actual })[0].text
  assert.match(pending, /仍在生成.*GLM-5\.3 · 思考强度 极致/)
  const failed = tool.output.render({}, { ok: false, status: 'failed', error: '生成失败：测试', ...actual })[0].text
  assert.match(failed, /本次选择：GLM-5\.3 · 思考强度 极致/)
  assert.deepEqual(mapChoiceFields(actual), actual)
  assert.deepEqual(mapChoiceFields({ model: '', model_name: 'GLM-5.3', reasoning_effort: 1 }), { model_name: 'GLM-5.3' })
})

test('chatglm_status 只读探针的输出 schema 与 render 展示页面当前选择', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const status = ctx.registered.find((t) => t.name === 'chatglm_status')
  for (const k of ['model', 'model_name', 'reasoning_effort', 'reasoning_effort_name']) assert.equal(status.output.schema.properties[k].type, 'string')
  assert.match(status.description, /只读.*不切换选项、不发送消息/)
  const current = { cdpAlive: true, port: 9340, pageFound: true, model: 'glm-5.3-flash', model_name: 'GLM-5.3-Flash', reasoning_effort: 'high', reasoning_effort_name: '深度' }
  const text = status.output.render({}, current)[0].text
  assert.match(text, /页面已就绪；当前选择 GLM-5\.3-Flash · 思考强度 深度/)
  const dead = status.output.render({}, { cdpAlive: false, port: 9340, pageFound: false, model: 'glm-5.3', reasoning_effort: 'max' })[0].text
  assert.doesNotMatch(dead, /当前选择|GLM-5\.3/)
})

test('ask 在任何浏览器动作前拒绝不支持的模型或思考强度，不降级到默认', async () => {
  for (const opts of [{ model: 'GLM-5.4' }, { model: 'gpt-5' }, { reasoningEffort: 'medium' }, { reasoningEffort: '极速' }]) {
    const stub = makeStubBridge()
    await assert.rejects(() => stub.b.ask({ prompt: '不该发出', ...opts }), /不支持的 ChatGLM/)
    assert.deepEqual(stub.calls, [], '非法选择不得导航、选择、清空或提交')
    assert.equal(stub.selections.length, 0)
  }
})

test('ask 显式模型与思考强度规范化后应用，completed 返回页面读回的实际值', async () => {
  const { b, selections, calls } = makeStubBridge()
  const r = await b.ask({ prompt: '回答', model: ' GLM-5.3 ', reasoningEffort: '极致' })
  assert.deepEqual(selections, [{ model: 'glm-5.3', reasoningEffort: 'max' }])
  assert.equal(r.status, 'completed')
  assert.equal(r.model, 'glm-5.3')
  assert.equal(r.modelName, 'GLM-5.3')
  assert.equal(r.reasoningEffort, 'max')
  assert.equal(r.reasoningEffortName, '极致')
  assert.deepEqual(calls, ['newChat', 'select', 'clear', 'type', 'submit', 'wait'])
})

test('ask 只指定一个维度时另一个沿用页面现值，最终以 apply 读回的状态为准', async () => {
  const a = makeStubBridge()
  const r1 = await a.b.ask({ prompt: '一', model: 'GLM-5.3-Flash' })
  assert.deepEqual(a.selections, [{ model: 'glm-5.3-flash', reasoningEffort: undefined }])
  assert.equal(r1.model, 'glm-5.3-flash')
  assert.equal(r1.reasoningEffort, 'low', '未指定 effort，保留桩页面当前 low')
  const c = makeStubBridge()
  const r2 = await c.b.ask({ prompt: '二', model: 'flash', reasoningEffort: '深度' })
  assert.deepEqual(c.selections, [{ model: 'glm-5.3-flash', reasoningEffort: 'high' }])
  assert.equal(r2.reasoningEffort, 'high')
  assert.equal(r2.reasoningEffortName, '深度')
})

test('ask 预算到期 generating 与回调都携带已应用选择；最终 completed 保留实际值', async () => {
  const { b, calls } = makeStubBridge()
  let waits = 0
  b.waitAnswer = async () => {
    calls.push('wait' + ++waits)
    return waits === 1 ? { status: 'generating', text: '内部草稿', partialChars: 4, seconds: 1 } : { status: 'completed', text: '终稿', truncated: false, seconds: 2 }
  }
  const seen = []
  const r = await b.ask({ prompt: '长回答', model: 'GLM-5.3', reasoningEffort: 'high', onGenerating: async ({ selection }) => { seen.push(selection) } })
  assert.deepEqual(seen, [{ model: 'glm-5.3', modelName: 'GLM-5.3', reasoningEffort: 'high', reasoningEffortName: '深度' }])
  assert.equal(r.model, 'glm-5.3')
  assert.equal(r.reasoningEffortName, '深度')
  const plain = makeStubBridge()
  plain.b.waitAnswer = async () => { plain.calls.push('wait'); return { status: 'generating', text: '内部草稿', partialChars: 4, seconds: 1 } }
  const g = await plain.b.ask({ prompt: '长回答', model: 'GLM-5.3-Flash', reasoningEffort: '快速' })
  assert.equal(g.status, 'generating')
  assert.equal(g.model, 'glm-5.3-flash')
  assert.equal(g.modelName, 'GLM-5.3-Flash')
  assert.equal(g.reasoningEffort, 'low')
  assert.equal(g.reasoningEffortName, '快速')
  assert.equal('answer' in g, false)
})

test('未指定模型或档位时读取页面现值用于回报，不擅自切换', async () => {
  const { b, selections } = makeStubBridge()
  const r = await b.ask({ prompt: '沿用当前设置' })
  assert.deepEqual(selections, [{ model: undefined, reasoningEffort: undefined }])
  assert.equal(r.model, 'glm-5.3-flash')
  assert.equal(r.reasoningEffort, 'low')
})

function makeThinkSession({ modelName = 'GLM-5.3-Flash', effortName = '快速', open = false, login = false, models = ['GLM-5.3', 'GLM-5.3-Flash'], efforts = ['快速', '深度', '极致'], hoverNeedsMouse = false } = {}) {
  const state = { modelName, effortName, open, login, submenu: false, hoverNeedsMouse, models: [...models], efforts: [...efforts], mouseMoved: [] }
  const parseWanted = (expr, candidates) => candidates.find((name) => expr.includes('=== ' + JSON.stringify(name)))
  const session = {
    state,
    async evaluate(expr) {
      if (expr.includes('spans[0]?.innerText')) return JSON.stringify({ modelName: state.modelName, effortName: state.effortName })
      if (expr.includes('.login-container, .login-box')) return state.login
      if (expr.includes("return 'no-button'")) {
        if (state.open) return 'already'
        state.open = true
        return 'opened'
      }
      if (expr.includes('btn.classList.contains(\'think-mode-button--active\')')) return state.open
      if (expr.includes('if (btn) btn.click()')) { state.open = false; state.submenu = false; return true }
      if (expr.includes('sender-think-menu__row--model')) {
        const wanted = parseWanted(expr, state.models)
        if (!wanted) return 'missing'
        state.modelName = wanted
        state.open = false
        state.submenu = false
        return 'clicked'
      }
      if (expr.includes("new MouseEvent('mouseenter'")) {
        if (!state.open) return JSON.stringify({ ok: false })
        if (!state.hoverNeedsMouse) state.submenu = true
        return JSON.stringify({ ok: true, x: 111, y: 222 })
      }
      if (expr.includes('return [...document.querySelectorAll(\'.sender-think-sub-menu__row\')].some')) {
        const wanted = parseWanted(expr, state.efforts)
        return state.open && state.submenu && Boolean(wanted)
      }
      if (expr.includes('sender-think-sub-menu__row') && expr.includes('row.click()')) {
        const wanted = parseWanted(expr, state.efforts)
        if (!(state.open && state.submenu && wanted)) return false
        state.effortName = wanted
        state.open = false
        state.submenu = false
        return true
      }
      throw new Error('fakeThink 未处理表达式: ' + expr.slice(0, 100))
    },
    async send(method, params) {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') { state.mouseMoved.push(params); state.submenu = true }
      return {}
    },
  }
  return session
}

test('readSelection 从真实按钮的两个 span 读回型号和档位并映射为接口值', async () => {
  const b = new ChatGlmBridge({ timeoutMs: 5000 })
  b.session = makeThinkSession({ modelName: 'GLM-5.3', effortName: '极致' })
  assert.deepEqual(await b.readSelection(), { model: 'glm-5.3', modelName: 'GLM-5.3', reasoningEffort: 'max', reasoningEffortName: '极致' })
  b.session = makeThinkSession({ modelName: 'GLM-5.3-Flash', effortName: '深度' })
  assert.deepEqual(await b.readSelection(), { model: 'glm-5.3-flash', modelName: 'GLM-5.3-Flash', reasoningEffort: 'high', reasoningEffortName: '深度' })
  assert.deepEqual(await b.readSelection(null), { model: '', modelName: '', reasoningEffort: '', reasoningEffortName: '' })
})

test('isLoginPromptVisible 识别可见扫码/手机号登录层，探测异常不误报', async () => {
  const b = new ChatGlmBridge({ timeoutMs: 5000 })
  b.session = makeThinkSession({ login: true })
  assert.equal(await b.isLoginPromptVisible(), true)
  b.session = makeThinkSession({ login: false })
  assert.equal(await b.isLoginPromptVisible(), false)
  b.session = { evaluate: async () => { throw new Error('CDP closed') } }
  assert.equal(await b.isLoginPromptVisible(), false)
})

test('applyModelSettings 已匹配时不点菜单；模型与档位分别切换并读回真实终态', async () => {
  const b = new ChatGlmBridge({ timeoutMs: 5000 })
  const session = makeThinkSession()
  b.session = session
  const same = await b.applyModelSettings({ model: 'flash', reasoningEffort: '快速' })
  assert.equal(same.model, 'glm-5.3-flash')
  assert.equal(same.reasoningEffort, 'low')
  assert.equal(session.state.open, false, '无需切换就不打开菜单')
  let r = await b.applyModelSettings({ model: 'GLM-5.3' })
  assert.deepEqual(r, { model: 'glm-5.3', modelName: 'GLM-5.3', reasoningEffort: 'low', reasoningEffortName: '快速' })
  assert.equal(session.state.open, false)
  r = await b.applyModelSettings({ reasoningEffort: '极致' })
  assert.deepEqual(r, { model: 'glm-5.3', modelName: 'GLM-5.3', reasoningEffort: 'max', reasoningEffortName: '极致' })
  assert.equal(session.state.open, false)
  r = await b.applyModelSettings({})
  assert.deepEqual(r, { model: 'glm-5.3', modelName: 'GLM-5.3', reasoningEffort: 'max', reasoningEffortName: '极致' }, '不传时只读页面现值')
  assert.equal(session.state.open, false)
})

test('applyModelSettings 同时切换两个维度；合成 hover 未展开时退回 CDP 真实鼠标悬停', async () => {
  const b = new ChatGlmBridge({ timeoutMs: 5000 })
  const session = makeThinkSession({ modelName: 'GLM-5.3', effortName: '极致', hoverNeedsMouse: true })
  b.session = session
  const r = await b.applyModelSettings({ model: 'glm-5.3-flash', reasoningEffort: '深度' })
  assert.deepEqual(r, { model: 'glm-5.3-flash', modelName: 'GLM-5.3-Flash', reasoningEffort: 'high', reasoningEffortName: '深度' })
  assert.deepEqual(session.state.mouseMoved, [{ type: 'mouseMoved', x: 111, y: 222 }])
  assert.equal(session.state.open, false)
})

test('模型菜单缺少所选项或切换后按钮没变时拒绝发送，不拿旧模型冒充', async () => {
  const b = new ChatGlmBridge({ timeoutMs: 5000 })
  b.session = makeThinkSession({ modelName: 'GLM-5.3-Flash', models: ['GLM-5.3-Flash'] })
  await assert.rejects(() => b.applyModelSettings({ model: 'GLM-5.3' }), /找不到「GLM-5\.3」.*未发送/)
  const c = new ChatGlmBridge({ timeoutMs: 5000 })
  c.session = makeThinkSession({ modelName: 'GLM-5.3-Flash', effortName: '快速', efforts: ['快速', '深度'] })
  await assert.rejects(() => c.applyModelSettings({ reasoningEffort: '极致' }), /子菜单没有显示「极致」.*未发送/)
  const d = new ChatGlmBridge({ timeoutMs: 5000 })
  d.session = makeThinkSession({ modelName: 'GLM-5.3-Flash', effortName: '快速' })
  d._waitForSelection = async () => ({ model: 'glm-5.3-flash', modelName: 'GLM-5.3-Flash', reasoningEffort: 'low', reasoningEffortName: '快速' })
  await assert.rejects(() => d.applyModelSettings({ reasoningEffort: 'max' }), /切换思考强度失败：想要「极致」.*未发送/)
})

test('页面要求登录时 ask 预检快速返回 LOGIN_REQUIRED，不切换、不输入、不提交', async () => {
  const { b, calls, selections } = makeStubBridge()
  b.isLoginPromptVisible = async () => true
  let err
  try { await b.ask({ prompt: '不会提交', model: 'GLM-5.3', reasoningEffort: 'max' }) } catch (e) { err = e }
  assert.equal(err?.pageError?.code, 'LOGIN_REQUIRED')
  assert.match(err.message, /要求登录.*手动完成登录.*不要发「继续」/)
  assert.deepEqual(calls, ['newChat'])
  assert.equal(selections.length, 0)
})

test('waitAnswer 检测到登录层立即中断快照并报 LOGIN_REQUIRED，不空等预算也不误记为流错误', async () => {
  const b = new ChatGlmBridge({ timeoutMs: 60000 })
  b.isLoginPromptVisible = async () => true
  b.readAnswer = async () => ({ count: 0, text: '' })
  b.isGenerating = async () => false
  const interrupted = []
  const checkpoint = { interrupt: (e) => { interrupted.push(e) }, info: () => ({ status: 'interrupted' }) }
  const t0 = Date.now()
  let err
  try { await b.waitAnswer({ timeoutMs: 30000, pollMs: 5, settleMs: 10, checkpoint }) } catch (e) { err = e }
  assert.equal(err?.pageError?.code, 'LOGIN_REQUIRED')
  assert.match(err.message, /要求登录.*没有提交成功/)
  assert.equal(interrupted.length, 1, '保留已落盘的快照并标记中断')
  assert.equal(err.checkpoint?.status, 'interrupted')
  assert.ok(Date.now() - t0 < 2500, '应在一次轮询内失败，而不是等 30s 预算')
})
