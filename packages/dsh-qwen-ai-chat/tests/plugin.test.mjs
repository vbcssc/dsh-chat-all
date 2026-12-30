import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

import { apply, resolveConfig, mapUsage, estimateSavedTokens, mapSavedFields, runScript, name, inject } from '../lib/index.js'
import { AnswerCheckpoint, DEFAULT_CHECKPOINT_DIR, checkpointKey, discardCheckpoint, normalizeCheckpointError, readSavedText } from '../lib/checkpoint.mjs'
import { QwenAiBridge, selectChatMode, parseUsageFromSse, parsePageError, formatPageError, buildFileBlock, DEFAULT_PORT, DEFAULT_HOME, QWEN_AI_CONTEXT_WINDOW } from '../lib/bridge.mjs'

/** 记录注册了哪些工具的假 ctx。 */
function fakeCtx() {
  const tools = []
  return {
    tools: { register: (t) => { tools.push(t); return () => {} } },
    registered: tools,
  }
}

test('插件元信息', () => {
  assert.equal(name, 'dsh-qwen-ai-chat')
  assert.deepEqual(inject, ['tools'])
})

test('resolveConfig 给出可用默认值', () => {
  const c = resolveConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.cdpPort, DEFAULT_PORT)
  assert.ok(c.chromeExe.toLowerCase().endsWith('chrome.exe'))
  assert.equal(c.homeUrl, DEFAULT_HOME)
  assert.equal(c.timeoutMs, 180000)
  assert.equal(c.autoLaunch, true)
  assert.equal(c.appMode, true)
  assert.equal('autoThinking' in c, false, '不再暴露可关闭深度思考的配置项')
  assert.equal(c.saveDir, DEFAULT_CHECKPOINT_DIR)
  assert.match(c.saveDir, /qwen-ai-chat[\\/]checkpoints$/)
})

test('resolveConfig 不再提供 autoThinking 开关：旧配置传 true/false 都被忽略，深度思考始终强制开启', () => {
  assert.equal(resolveConfig({}).autoThinking, undefined)
  assert.equal(resolveConfig({ autoThinking: true }).autoThinking, undefined)
  assert.equal(resolveConfig({ autoThinking: false }).autoThinking, undefined)
})

test('resolveConfig 接受覆盖，并拒绝无效数值', () => {
  const c = resolveConfig({
    cdpPort: 9444,
    timeoutMs: 90000,
    autoLaunch: false,
    appMode: false,
    profileDir: '  D:\\tmp\\profile  ',
    saveDir: '  C:\\temp\\qwen-saved  ',
  })
  assert.equal(c.cdpPort, 9444)
  assert.equal(c.timeoutMs, 90000)
  assert.equal(c.autoLaunch, false)
  assert.equal(c.appMode, false)
  assert.equal(c.profileDir, 'D:\\tmp\\profile')
  assert.equal(c.saveDir, path.resolve('C:\\temp\\qwen-saved'))

  const bad = resolveConfig({ cdpPort: -1, timeoutMs: 'x' })
  assert.equal(bad.cdpPort, DEFAULT_PORT)
  assert.equal(bad.timeoutMs, 180000)
})

test('enabled:false 时一个工具都不注册', () => {
  const ctx = fakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(ctx.registered.length, 0)
})

test('注册 qwen_ai_chat 与 qwen_ai_status', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  assert.deepEqual(ctx.registered.map((t) => t.name).sort(), ['qwen_ai_chat', 'qwen_ai_status'])
})

test('qwen_ai_chat 的 schema 声明新提问、续取与取消参数', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  // prompt 和 job_id/cancel_job_id 互斥，由 execute 校验；schema 不能强制必填 prompt。
  assert.deepEqual(chat.parameters.required, [])
  assert.equal(chat.parameters.properties.prompt.type, 'string')
  assert.equal(chat.parameters.properties.job_id.type, 'string')
  assert.equal(chat.parameters.properties.cancel_job_id.type, 'string')
  assert.equal(chat.parameters.properties.interrupt_job_id.type, 'string')
  assert.match(chat.parameters.properties.interrupt_job_id.description, /停止生成/)
  assert.match(chat.parameters.properties.interrupt_job_id.description, /不是 cancel_job_id/)
  assert.equal(chat.parameters.properties.files.type, 'array')
  assert.equal(chat.parameters.properties.files.items.type, 'string')
  assert.equal(chat.parameters.properties.timeout_ms.type, 'number')
  assert.equal(chat.parameters.additionalProperties, false)
})

test('描述里写清「读成文本注入」而不是上传', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  assert.match(chat.description, /读取成文本拼进消息/)
  // 必须提醒上传只给摘要，否则模型会以为附件走平台上传也能看到全文
  assert.match(chat.description, /摘要/)
})

test('描述提到平台的单次上传额度', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  assert.match(chat.description, /图片 5 个/)
  assert.match(chat.description, /文档 1 个/)
})

test('buildFileBlock 拼出带路径标记的文件块', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwai-test-'))
  const a = path.join(dir, 'a.c')
  const b = path.join(dir, 'b.h')
  fs.writeFileSync(a, 'int main() { return 0; }')
  fs.writeFileSync(b, '#define X 1')
  try {
    const block = buildFileBlock([a, b])
    assert.match(block.text, /===== 文件：.*a\.c =====/)
    assert.match(block.text, /int main\(\)/)
    assert.match(block.text, /===== 文件结束：a\.c =====/)
    assert.match(block.text, /#define X 1/)
    assert.equal(block.names.length, 2)
    assert.ok(block.bytes > 20)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('buildFileBlock 对空输入返回空块', () => {
  assert.deepEqual(buildFileBlock([]), { text: '', bytes: 0, names: [] })
  assert.deepEqual(buildFileBlock(undefined), { text: '', bytes: 0, names: [] })
})

test('buildFileBlock 拒绝相对路径、不存在的文件、目录', () => {
  assert.throws(() => buildFileBlock(['relative.c']), /绝对路径/)
  assert.throws(() => buildFileBlock([path.join(os.tmpdir(), 'definitely-not-here-12345.c')]), /不存在/)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwai-dir-'))
  try {
    assert.throws(() => buildFileBlock([dir]), /目录/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('ask 拒绝空 prompt', async () => {
  const b = new QwenAiBridge({ port: 65530 })
  await assert.rejects(() => b.ask({ prompt: '   ' }), /prompt 不能为空/)
})

test('status 在端口不通时如实报告', async () => {
  const b = new QwenAiBridge({ port: 65529, autoLaunch: false })
  const s = await b.status()
  assert.equal(s.cdpAlive, false)
  assert.equal(s.port, 65529)
  assert.equal(s.pageFound, false)
  assert.equal(typeof s.chromeExeExists, 'boolean')
})

const SSE_SAMPLE = [
  'data: {"d":"{\\"messages\\":[{\\"role\\":\\"assistant\\",\\"status\\":\\"RUNNING\\",\\"usage\\":{\\"input_tokens\\":73,\\"output_tokens\\":1,\\"total_tokens\\":74}}]}"}',
  'data: {"d":"{\\"messages\\":[{\\"role\\":\\"assistant\\",\\"status\\":\\"FINISHED\\",\\"usage\\":{\\"input_tokens\\":73,\\"output_tokens\\":14,\\"total_tokens\\":87}}]}"}',
].join('\n')

test('parseUsageFromSse 从转义的 SSE 里取最后一个 usage', () => {
  const u = parseUsageFromSse(SSE_SAMPLE)
  assert.deepEqual(u, { input_tokens: 73, output_tokens: 14, total_tokens: 87 })
  // 未转义的普通 JSON 也能解析
  assert.deepEqual(parseUsageFromSse('{"usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7}}'), { input_tokens: 5, output_tokens: 2, total_tokens: 7 })
  // 没有 usage 的文本返回 null
  assert.equal(parseUsageFromSse('data: hello'), null)
  assert.equal(parseUsageFromSse(''), null)
  assert.equal(parseUsageFromSse(null), null)
})

test('mapUsage 把 bridge 的 usage 转成 snake_case，缺的字段不写', () => {
  const u = mapUsage({ inputTokens: 73, outputTokens: 14, totalTokens: 87, contextWindow: 1000000, progress: 0.000087, percent: 0.0087, capturedAt: 1797319902480 })
  assert.equal(u.input_tokens, 73)
  assert.equal(u.output_tokens, 14)
  assert.equal(u.total_tokens, 87)
  assert.equal(u.context_window, 1000000)
  assert.equal(u.percent, 0.0087)
  assert.equal(u.progress, 0.000087)
  assert.equal(u.capturedAt, undefined)
  assert.equal(mapUsage(null), undefined)
  assert.equal(mapUsage({ inputTokens: null, percent: undefined }), undefined)
})

test('estimateSavedTokens 优先平台 total_tokens，缺失时用 input+output；无有效用量或字段不全不报数', () => {
  assert.equal(estimateSavedTokens({ input_tokens: 73, output_tokens: 14, total_tokens: 87 }), 87)
  assert.equal(estimateSavedTokens({ input_tokens: 120, output_tokens: 30 }), 150, 'total_tokens 缺失时才相加')
  assert.equal(estimateSavedTokens({ input_tokens: 120, output_tokens: 30, total_tokens: null }), 150)
  assert.equal(estimateSavedTokens({ input_tokens: '120', output_tokens: '30', total_tokens: '' }), 150)
  assert.equal(estimateSavedTokens({ input_tokens: 73, output_tokens: 14, total_tokens: 60 }), 60, '平台给的 total 与分项不一致也以平台 total 为准，不自行改算')
  assert.equal(estimateSavedTokens({ total_tokens: 0 }), 0, '真实 0 是有效用量')
  for (const bad of [null, undefined, {}, { total_tokens: null }, { output_tokens: 14 }, { input_tokens: 73 }, { input_tokens: -1, output_tokens: 14 }, { input_tokens: 73, output_tokens: NaN }, { total_tokens: -1 }, { total_tokens: 'unknown' }, { total_tokens: '  ' }]) assert.equal(estimateSavedTokens(bad), undefined, '无效或不足的用量不可伪造为 0: ' + JSON.stringify(bad))
})

test('qwen_ai_chat 的输出 schema 声明 usage 对象', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const u = chat.output.schema.properties.usage
  assert.equal(u.type, 'object')
  assert.equal(u.additionalProperties, false)
  assert.deepEqual(Object.keys(u.properties).sort(), ['context_window', 'input_tokens', 'output_tokens', 'percent', 'progress', 'total_tokens'])
  const est = chat.output.schema.properties.estimated_saved_tokens
  assert.equal(est.type, 'number')
  assert.match(est.description, /仅 completed 且拿到真实 usage.*优先等于 usage\.total_tokens.*缺失时等于 usage\.input_tokens \+ usage\.output_tokens.*未扣主模型调用与阅读回答的开销.*不是主模型账单的实测净节省.*无 usage 时省略，不伪造 0/s)
  assert.equal('estimatedSavedTokens' in u.properties, false, '估算在顶层，不混入平台原始 usage')
})

test('描述里说明 usage 各字段的含义', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  assert.match(chat.description, /usage\.percent/)
  assert.match(chat.description, /input_tokens/)
  assert.match(chat.description, /ContextWindow/)
  assert.match(chat.description, /estimated_saved_tokens.*优先取 usage\.total_tokens，缺失时取 usage\.input_tokens \+ usage\.output_tokens.*毛工作量.*未扣主模型写工具调用、阅读回答和核对结果的 token.*真实基线.*毛估算，不是主模型账单的精确净节省.*没有真实 usage 时不出现，不报 0/s)
})

test('render 在拿到 usage 时显示上下文百分比，没拿到时不显示', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const withUsage = chat.output.render({}, { ok: true, answer: 'OK', seconds: 10.7, usage: { percent: 0.0087 } })
  assert.match(withUsage[0].text, /上下文已用 0\.01%/)
  assert.doesNotMatch(withUsage[0].text, /预计节省/, '没有估算字段时不显示 0 或猜测')
  const withSaving = chat.output.render({}, { ok: true, status: 'completed', answer: 'OK', seconds: 10.7, usage: { percent: 0.0087 }, estimated_saved_tokens: 14850 })
  assert.match(withSaving[0].text, /上下文已用 0\.01% · 预计节省 14850 tokens（按千问用量毛估）/)
  const zero = chat.output.render({}, { ok: true, status: 'completed', answer: 'OK', estimated_saved_tokens: 0 })
  assert.match(zero[0].text, /预计节省 0 tokens（按千问用量毛估）/, '平台明确报告的 0 是已知值')
  const negative = chat.output.render({}, { ok: true, status: 'completed', answer: 'OK', estimated_saved_tokens: -5 })
  assert.doesNotMatch(negative[0].text, /预计节省/)
  const without = chat.output.render({}, { ok: true, answer: 'OK', seconds: 10.7 })
  assert.doesNotMatch(without[0].text, /上下文已用|预计节省/)
})

test('readUsage 从捕获到的 usage 计算百分比', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b._usageLast = { input_tokens: 73, output_tokens: 14, total_tokens: 87, capturedAt: 123 }
  const u = await b.readUsage()
  assert.equal(u.inputTokens, 73)
  assert.equal(u.outputTokens, 14)
  assert.equal(u.totalTokens, 87)
  assert.equal(u.contextWindow, QWEN_AI_CONTEXT_WINDOW)
  assert.ok(Math.abs(u.percent - 87 / 10000) < 1e-12)
  b._usageLast = null
  assert.equal(await b.readUsage(), null)
})

test('_onUsageEvent 只跟踪 console4Json，在 loadingFinished 后取响应体解析', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  const calls = []
  b.session = { send: async (method) => { calls.push(method); if (method === 'Network.getResponseBody') return { body: SSE_SAMPLE }; return {} } }
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'other', request: { url: 'https://example.com/foo.js' } } })
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'r1', request: { url: 'https://cs-stream.qianwenai.com/sse/console4Json/abc' } } })
  // 不相关请求的 loadingFinished 不触发取响应体
  await b._onUsageEvent({ method: 'Network.loadingFinished', params: { requestId: 'other' } })
  assert.deepEqual(calls, [])
  await b._onUsageEvent({ method: 'Network.loadingFinished', params: { requestId: 'r1' } })
  assert.deepEqual(calls, ['Network.getResponseBody'])
  assert.equal(b._usageLast.total_tokens, 87)
  assert.equal(b._usageLast.output_tokens, 14)
})

test('_onUsageEvent 只把真正的回答 POST 计入在途流，失败或完成会清理', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.session = { send: async (method) => { if (method === 'Network.getResponseBody') return { body: SSE_SAMPLE }; return {} } }
  const stream = 'https://cs-stream.qianwenai.com/sse/console4Json/abc'
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'preflight', request: { url: stream, method: 'OPTIONS' } } })
  assert.equal(b.isStreamActive(), false)
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'post1', request: { url: stream, method: 'POST' } } })
  assert.equal(b.isStreamActive(), true)
  await b._onUsageEvent({ method: 'Network.loadingFailed', params: { requestId: 'post1', errorText: 'net::ERR_ABORTED' } })
  assert.equal(b.isStreamActive(), false)
  assert.equal(b._usageReqIds.has('post1'), false)
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'post2', request: { url: stream, method: 'POST' } } })
  assert.equal(b.isStreamActive(), true)
  await b._onUsageEvent({ method: 'Network.loadingFinished', params: { requestId: 'post2' } })
  assert.equal(b.isStreamActive(), false)
  assert.equal(b._usageLast.total_tokens, 87)
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'post3', request: { url: stream, method: 'POST' } } })
  await b.resetUsage()
  assert.equal(b.isStreamActive(), false)
  assert.equal(await b.readUsage(), null)
})

test('isGenerating 看可见的停止按钮；找不到或探测失败时保守地当作仍在生成', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.session = { evaluate: async () => true }
  assert.equal(await b.isGenerating(), true)
  b.session = { evaluate: async () => false }
  assert.equal(await b.isGenerating(), false)
  b.session = { evaluate: async () => { throw new Error('CDP closed') } }
  assert.equal(await b.isGenerating(), true)
})

test('waitAnswer 正文停住但还在生成时不能提前返回，续写后拿到全文', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  const t0 = Date.now()
  const phase = () => {
    const dt = Date.now() - t0
    if (dt < 120) return { text: '第一段（思考后先输出到这里）', generating: true, stream: false }
    if (dt < 220) return { text: '第一段（思考后先输出到这里）第二段', generating: true, stream: true }
    return { text: '第一段（思考后先输出到这里）第二段，最终结论。', generating: false, stream: false }
  }
  b.readAnswer = async () => ({ count: 1, text: phase().text })
  b.isGenerating = async () => phase().generating
  b.isStreamActive = () => phase().stream
  // 旧逻辑: 正文在 ~50ms 时已经稳定 settleMs=50，会返回只有第一段的草稿。
  // 新逻辑: 生成期间持续清零稳定计时，必须等全文稳定后才返回。
  const r = await b.waitAnswer({ baselineCount: 0, timeoutMs: 1500, settleMs: 50, pollMs: 10 })
  assert.equal(r.truncated, false)
  assert.equal(r.text, '第一段（思考后先输出到这里）第二段，最终结论。')
  assert.ok(r.seconds >= 0.27, '应等到最后一段写完并稳定，而不是第一次停顿时就返回')
})

test('waitAnswer 在按钮判据没命中时由在途 SSE 流兜底，流结束后才返回', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  const t0 = Date.now()
  const phase = () => {
    const dt = Date.now() - t0
    if (dt < 150) return { text: '已有正文但 SSE 流还没结束', stream: true }
    return { text: '已有正文但 SSE 流还没结束，后面还有内容。', stream: false }
  }
  b.readAnswer = async () => ({ count: 1, text: phase().text })
  b.isGenerating = async () => false
  b.isStreamActive = () => phase().stream
  const r = await b.waitAnswer({ baselineCount: 0, timeoutMs: 1500, settleMs: 40, pollMs: 10 })
  assert.equal(r.truncated, false)
  assert.match(r.text, /后面还有内容/)
})

test('waitAnswer 到等待上限仍在生成时返回 generating，不标 truncated 也不谎报完整', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.readAnswer = async () => ({ count: 1, text: '只输出到一半' })
  b.isGenerating = async () => true
  b.isStreamActive = () => false
  const t0 = Date.now()
  const r = await b.waitAnswer({ baselineCount: 0, timeoutMs: 120, settleMs: 30, pollMs: 10 })
  assert.equal(r.status, 'generating')
  assert.equal(r.partialChars, 6)
  assert.equal(r.truncated, undefined)
  assert.equal(r.text, '只输出到一半')
  assert.ok(Date.now() - t0 < 800)
})

test('QwenAiBridge 带有用量捕获方法', () => {
  assert.equal(typeof QwenAiBridge.prototype.startUsageCapture, 'function')
  assert.equal(typeof QwenAiBridge.prototype.resetUsage, 'function')
  assert.equal(typeof QwenAiBridge.prototype.readUsage, 'function')
  assert.equal(QWEN_AI_CONTEXT_WINDOW, 1000000)
})

test('parsePageError 从页面错误 bubble 提取错误码、说明和 RequestId', () => {
  const raw = [
    'Qwen4-Max',
    '网络连接中断，请检查网络后重试。',
    '错误码：SSE_TRANSPORT',
    'RequestId：aa2eeb17-82ad-4ccf-bf2c-dbc0753492c6',
  ].join('\n')
  const parsed = parsePageError(raw)
  assert.deepEqual(parsed, {
    code: 'SSE_TRANSPORT',
    requestId: 'aa2eeb17-82ad-4ccf-bf2c-dbc0753492c6',
    message: '网络连接中断，请检查网络后重试。',
  })
  assert.equal(
    formatPageError(parsed),
    '千问 AI 平台生成失败：网络连接中断，请检查网络后重试。（错误码：SSE_TRANSPORT，RequestId：aa2eeb17-82ad-4ccf-bf2c-dbc0753492c6）'
  )
  // 英文冒号 / 小写 error code 也能解析
  assert.deepEqual(
    parsePageError('请求失败\nerror code: RATE_LIMITED\nRequestId: req-42'),
    { code: 'RATE_LIMITED', requestId: 'req-42', message: '请求失败' }
  )
  // 正常正文、空值不当作错误
  assert.equal(parsePageError('这是一篇讲错误码如何设计的文章'), null)
  assert.equal(parsePageError(''), null)
  assert.equal(parsePageError(null), null)
})

const PAGE_ERROR_DETAIL = '{"code":"DataInspectionFailed","message":"<400> InternalError.Algo.DataInspectionFailed: Output data may contain inappropriate content.","request_id":"7794b876-74f6-40f8-929a-1b8dd224fff2"}'
const PAGE_ERROR_OUTER_RID = '15d2f9d0-68ca-478f-bdb4-7de8645496b5'

test('parsePageError 保留页面「错误详情」原文：实际文本节点换行、外层错误码/RequestId 与内层 JSON 各自独立', () => {
  // 形状取自真实错误气泡：TreeWalker 按文本节点收集时，「错误码：」和值、RequestId 标签和值分别在不同行。
  const raw = ['Qwen4-Max', '抱歉，我无法回答这个问题', '错误码：', '10042000', 'RequestId：', PAGE_ERROR_OUTER_RID, '收起错误详情', PAGE_ERROR_DETAIL].join('\n')
  const parsed = parsePageError(raw)
  assert.deepEqual(parsed, { code: '10042000', requestId: PAGE_ERROR_OUTER_RID, message: '抱歉，我无法回答这个问题', errorDetail: PAGE_ERROR_DETAIL })
  assert.notEqual(parsed.requestId, JSON.parse(PAGE_ERROR_DETAIL).request_id, '外层 RequestId 不能用内层的覆盖')
  const formatted = formatPageError(parsed)
  assert.equal(formatted, '千问 AI 平台生成失败：抱歉，我无法回答这个问题（错误码：10042000，RequestId：' + PAGE_ERROR_OUTER_RID + '）\n错误详情：' + PAGE_ERROR_DETAIL)
  assert.match(formatted, /DataInspectionFailed/)
  assert.match(formatted, /Output data may contain inappropriate content\./)
  assert.ok(formatted.endsWith(PAGE_ERROR_DETAIL), '错误详情必须完整保留，不能被压缩成泛化文案')
  for (const label of ['错误详情', '展开错误详情', '显示错误详情']) {
    const p = parsePageError(['请求失败', 'error code: E_BACKEND', 'RequestId: outer-1', label, PAGE_ERROR_DETAIL].join('\n'))
    assert.equal(p.errorDetail, PAGE_ERROR_DETAIL, label + ' 状态的面板原文都应可读')
  }
})

test('错误详情解析：无按钮文字时识别结构化 JSON，支持多行 JSON，且超长截断有明确标记；普通错误不伪造详情', () => {
  assert.deepEqual(parsePageError(['请求失败', 'error code: E_BACKEND', 'RequestId: outer-1'].join('\n')), { code: 'E_BACKEND', requestId: 'outer-1', message: '请求失败' })
  const structured = JSON.stringify({ code: 'E_DETAIL', message: 'server detail', request_id: 'inner-1' })
  assert.equal(parsePageError(['请求失败', '错误码：E_BACKEND', 'RequestId：outer-1', structured].join('\n')).errorDetail, structured)
  const pretty = JSON.stringify({ code: 'E_MULTI', message: '多行详情', limit: 3 }, null, 2)
  const pPretty = parsePageError(['失败', '错误码：E_OUTER', '错误详情'].concat(pretty.split('\n')).join('\n'))
  assert.deepEqual(JSON.parse(pPretty.errorDetail), { code: 'E_MULTI', message: '多行详情', limit: 3 })
  const huge = JSON.stringify({ code: 'E_HUGE', message: 'x'.repeat(9000) })
  const pLong = parsePageError(['失败', '错误码：E_OUTER', '收起错误详情', huge].join('\n'))
  assert.ok(pLong.errorDetail.length < 8100)
  assert.match(pLong.errorDetail, /…（错误详情超过 8000 字符，已截断）$/)
  assert.equal(parsePageError('这篇文章介绍错误的详情如何展示'), null)
})

test('readAnswer 把错误详情从页面诊断带到 error；waitAnswer 立即抛出的错误与 pageError 都完整保留它', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  const diagnostic = ['Qwen4-Max', '抱歉，我无法回答这个问题', '错误码：', '10042000', 'RequestId：', PAGE_ERROR_OUTER_RID, '收起错误详情', PAGE_ERROR_DETAIL].join('\n')
  b.session = { evaluate: async () => JSON.stringify({ count: 1, text: '', diagnostic }) }
  const broken = await b.readAnswer()
  assert.equal(broken.text, '')
  assert.equal(broken.error.code, '10042000')
  assert.equal(broken.error.requestId, PAGE_ERROR_OUTER_RID)
  assert.equal(broken.error.errorDetail, PAGE_ERROR_DETAIL)
  b.readAnswer = async () => broken
  b.isGenerating = async () => false
  b.isStreamActive = () => false
  await assert.rejects(() => b.waitAnswer({ timeoutMs: 5000, pollMs: 5 }), (err) => {
    assert.match(err.message, /^千问 AI 平台生成失败：抱歉/)
    assert.match(err.message, new RegExp('错误码：10042000.*RequestId：' + PAGE_ERROR_OUTER_RID))
    assert.ok(err.message.endsWith('\n错误详情：' + PAGE_ERROR_DETAIL))
    assert.equal(err.pageError.errorDetail, PAGE_ERROR_DETAIL)
    return true
  })
})

test('normalizeCheckpointError 保留 errorDetail；无详情时元数据形状保持兼容', () => {
  const full = { code: '10042000', requestId: PAGE_ERROR_OUTER_RID, message: '抱歉，我无法回答这个问题', errorDetail: PAGE_ERROR_DETAIL }
  const err = new Error(formatPageError(full))
  err.pageError = full
  assert.deepEqual(normalizeCheckpointError(err), { ...full, detail: err.message })
  const plain = { code: 'SSE_TRANSPORT', requestId: 'req-plain', message: '网络连接中断' }
  const e2 = new Error(formatPageError(plain)); e2.pageError = plain
  assert.deepEqual(normalizeCheckpointError(e2), { ...plain, detail: e2.message })
  assert.equal('errorDetail' in normalizeCheckpointError(e2), false)
})
test('readAnswer 把 markdown 外的纯文本诊断解析为 error，正常正文不带 error', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.session = { evaluate: async () => JSON.stringify({ count: 1, text: '', diagnostic: 'Qwen4-Max\n网络连接中断，请检查网络后重试。\n错误码：SSE_TRANSPORT\nRequestId：req-abc' }) }
  const broken = await b.readAnswer()
  assert.equal(broken.count, 1)
  assert.equal(broken.text, '')
  assert.deepEqual(broken.error, { code: 'SSE_TRANSPORT', requestId: 'req-abc', message: '网络连接中断，请检查网络后重试。' })
  b.session = { evaluate: async () => JSON.stringify({ count: 1, text: '完整回答', diagnostic: 'Qwen4-Max' }) }
  const ok = await b.readAnswer()
  assert.equal(ok.text, '完整回答')
  assert.equal('error' in ok, false)
})

test('waitAnswer 遇到 SSE_TRANSPORT 立即抛真实错误，不等总超时', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.readAnswer = async () => ({ count: 1, text: '', error: { code: 'SSE_TRANSPORT', requestId: 'req-abc', message: '网络连接中断，请检查网络后重试。' } })
  b.isGenerating = async () => false
  b.isStreamActive = () => false
  const t0 = Date.now()
  await assert.rejects(
    () => b.waitAnswer({ baselineCount: 0, timeoutMs: 10000, settleMs: 200, pollMs: 10 }),
    (err) => {
      assert.match(err.message, /^千问 AI 平台生成失败：/)
      assert.match(err.message, /网络连接中断/)
      assert.match(err.message, /错误码：SSE_TRANSPORT/)
      assert.match(err.message, /RequestId：req-abc/)
      return true
    }
  )
  assert.ok(Date.now() - t0 < 1000, '应在第一次轮询就报错，不能等 10 秒超时')
})

test('waitAnswer 遇到错误时即使已有半截正文也立即上报，不把半截当完整答案', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.readAnswer = async () => ({ count: 1, text: '已经生成的半截正文', error: { code: 'SSE_TRANSPORT', requestId: 'req-partial', message: '网络连接中断，请检查网络后重试。' } })
  b.isGenerating = async () => false
  b.isStreamActive = () => false
  await assert.rejects(
    () => b.waitAnswer({ baselineCount: 0, timeoutMs: 5000, settleMs: 20, pollMs: 10 }),
    /错误码：SSE_TRANSPORT.*RequestId：req-partial/
  )
})

const COLLECTOR_FIXTURE = fileURLToPath(new URL('./fixtures/fake-collector.mjs', import.meta.url))

test('waitAnswer 到期时按钮没命中但有 SSE 流在途：仍算 generating，不算截断', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.readAnswer = async () => ({ count: 1, text: '' })
  b.isGenerating = async () => false
  b.isStreamActive = () => true
  const r = await b.waitAnswer({ baselineCount: 0, timeoutMs: 60, settleMs: 20, pollMs: 10 })
  assert.equal(r.status, 'generating')
  assert.equal(r.partialChars, 0)
  assert.equal(r.truncated, undefined)
})

test('waitAnswer 到期时页面空闲且没有正文：如实报没有回答，不无限当生成中', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.readAnswer = async () => ({ count: 0, text: '' })
  b.isGenerating = async () => false
  b.isStreamActive = () => false
  const t0 = Date.now()
  await assert.rejects(
    () => b.waitAnswer({ baselineCount: 0, timeoutMs: 80, settleMs: 20, pollMs: 10 }),
    /没有给出回答/
  )
  assert.ok(Date.now() - t0 < 800)
})

test('ask 带 onGenerating：预算到期只回调仍在生成，同一轮继续到完整正文且保留 usage', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  let state = 'idle'
  let submittedAt = 0
  b.newChat = async () => true
  b.isGenerating = async () => state === 'generating'
  b.isStreamActive = () => false
  b.readAnswer = async () => {
    if (state === 'idle') return { count: 0, text: '' }
    if (state === 'generating') return { count: 1, text: '正在输出的半截正文' }
    return { count: 1, text: '正在输出的半截正文，以及后面的完整 END' }
  }
  b.clearComposer = async () => {}
  b.setThinkingBudget = async (v) => ({ value: v, title: `0.8 · 0.7 · ${v}` })
  b.setThinking = async () => 'already-on'
  b.type = async () => {}
  b.resetUsage = async () => {}
  b.readUsage = async () => (state === 'done' ? { inputTokens: 73, outputTokens: 14, totalTokens: 87, percent: 0.0087 } : null)
  b.submit = async () => {
    state = 'generating'
    submittedAt = Date.now()
    setTimeout(() => { state = 'done' }, 180)
  }
  const reports = []
  const r = await b.ask({
    prompt: '请写一个较长的回答',
    timeoutMs: 70,
    pollMs: 5,
    settleMs: 15,
    onGenerating: async ({ partialChars, seconds }) => { reports.push({ partialChars, seconds, at: Date.now() }) },
  })
  assert.equal(r.status, 'completed')
  assert.match(r.answer, /完整 END$/)
  assert.equal(r.truncated, false)
  assert.equal(r.usage.totalTokens, 87)
  assert.equal(reports.length, 1, '预算只到期一次，不能反复重发')
  assert.equal(reports[0].partialChars, 9)
  assert.ok(reports[0].at - submittedAt >= 50, '到期时确实还在生成')
  assert.ok(reports[0].seconds >= 0.04, 'seconds 应是本次已等待秒数')
  assert.ok(r.seconds >= 0.17, '最终 seconds 应覆盖从发送到完成的全部时长')
})

test('ask 不带 onGenerating：到期直接返回 generating，不带半截 answer 或 truncated', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  let state = 'idle'
  b.newChat = async () => true
  b.isGenerating = async () => state === 'generating'
  b.isStreamActive = () => false
  b.readAnswer = async () => (state === 'idle' ? { count: 0, text: '' } : { count: 1, text: '半截正文' })
  b.clearComposer = async () => {}
  b.setThinkingBudget = async (v) => ({ value: v, title: `0.8 · 0.7 · ${v}` })
  b.setThinking = async () => 'already-on'
  b.type = async () => {}
  b.resetUsage = async () => {}
  b.readUsage = async () => null
  b.submit = async () => { state = 'generating' }
  const r = await b.ask({ prompt: '长回答', timeoutMs: 60, pollMs: 5, settleMs: 15 })
  assert.equal(r.status, 'generating')
  assert.equal(r.partialChars, 4)
  assert.equal('answer' in r, false)
  assert.equal('truncated' in r, false)
  assert.equal(r.thinking, 'already-on')
})

test('ask 发现页面上有本进程不知道的生成时拒绝 newChat，避免覆盖原回答', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  let navigated = 0
  b.isGenerating = async () => true
  b.newChat = async () => { navigated++; return true }
  await assert.rejects(() => b.ask({ prompt: '继续' }), /不属于当前可续取的任务.*不要发「继续」/)
  assert.equal(navigated, 0)
})

test('poll 遇到页面 SSE_TRANSPORT 立即抛真实错误码和 RequestId', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.readAnswer = async () => ({ count: 1, text: '', error: { code: 'SSE_TRANSPORT', requestId: 'req-poll-1', message: '网络连接中断，请检查网络后重试。' } })
  b.isGenerating = async () => false
  b.isStreamActive = () => false
  await assert.rejects(() => b.poll({ jobId: 'job-1', timeoutMs: 200, pollMs: 5, settleMs: 10 }), /错误码：SSE_TRANSPORT.*RequestId：req-poll-1/)
})

test('poll 在按钮消失、流结束后返回稳定全文与 usage', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.readAnswer = async () => ({ count: 1, text: '完整正文 END' })
  b.isGenerating = async () => false
  b.isStreamActive = () => false
  b.readUsage = async () => ({ inputTokens: 73, outputTokens: 14, totalTokens: 87, percent: 0.0087 })
  const r = await b.poll({ jobId: 'job-1', timeoutMs: 500, pollMs: 5, settleMs: 12 })
  assert.equal(r.status, 'completed')
  assert.equal(r.answer, '完整正文 END')
  assert.equal(r.truncated, false)
  assert.equal(r.usage.totalTokens, 87)
})

test('runScript 收到 generating 后保留同一个子进程继续收集完整结果与 usage', async () => {
  const payload = { jobId: 'job-测试-1', prompt: '长问题', mode: 'handoff', splitUtf8: true, delayMs: 90 }
  const stage = await runScript({ file: process.execPath, env: process.env }, payload, { timeoutMs: 2000 }, COLLECTOR_FIXTURE)
  assert.equal(stage.stage, 'generating')
  assert.equal(stage.jobId, 'job-测试-1')
  assert.equal(stage.partialChars, 42)
  assert.ok(Math.abs(stage.seconds - 300) < 1e-9)
  assert.ok(stage.child && typeof stage.child.kill === 'function')
  assert.equal(stage.child.killed, false, '交出 pending 时不能杀收集进程')
  const final = await stage.done
  assert.equal(final.ok, true)
  assert.equal(final.status, 'completed')
  assert.equal(final.jobId, 'job-测试-1')
  assert.match(final.answer, /收尾标记 END。$/)
  assert.equal(final.usage.totalTokens, 87)
  await new Promise((r) => setTimeout(r, 50))
})

test('runScript 普通完成直接返回 result，不产生 generating 阶段', async () => {
  const payload = { jobId: 'job-short', prompt: '短问题', mode: 'result' }
  const r = await runScript({ file: process.execPath, env: process.env }, payload, { timeoutMs: 2000 }, COLLECTOR_FIXTURE)
  assert.equal(r.stage, 'result')
  assert.equal(r.result.ok, true)
  assert.equal(r.result.status, 'completed')
  assert.match(r.result.answer, /END/)
})

test('runScript 交出 generating 后即使首次调用 abort 也不杀后台收集进程', async () => {
  const ac = new AbortController()
  const payload = { jobId: 'job-abort-after', prompt: '长问题', mode: 'handoff', delayMs: 100 }
  const stage = await runScript({ file: process.execPath, env: process.env }, payload, { timeoutMs: 2000, signal: ac.signal }, COLLECTOR_FIXTURE)
  assert.equal(stage.stage, 'generating')
  ac.abort()
  assert.equal(stage.child.killed, false)
  const final = await stage.done
  assert.equal(final.ok, true)
  assert.match(final.answer, /END/)
})

test('runScript 在 generating 后收集进程崩溃：done 变成可上报的失败', async () => {
  const payload = { jobId: 'job-crash', prompt: '长问题', mode: 'crash' }
  const stage = await runScript({ file: process.execPath, env: process.env }, payload, { timeoutMs: 2000 }, COLLECTOR_FIXTURE)
  assert.equal(stage.stage, 'generating')
  const final = await stage.done
  assert.equal(final.ok, false)
  assert.match(final.error, /collector failed: SSE_TRANSPORT/)
})

test('runScript 在 generating 后崩溃：保留已上报快照，插件失败结果从磁盘内联 partial_output', async (t) => {
  const dir = checkpointDir(t)
  const jobId = 'job-crash-saved'
  const partial = '崩溃前已落盘的半截正文，停在代码块中间：int x = 1;'
  const cp = new AnswerCheckpoint({ dir, jobId })
  cp.update(partial)
  cp.interrupt(new Error('collector crashed'))
  const payload = { jobId, prompt: '长问题', mode: 'crash', savedPath: cp.path, savedChars: partial.length }
  const stage = await runScript({ file: process.execPath, env: process.env }, payload, { timeoutMs: 2000 }, COLLECTOR_FIXTURE)
  assert.equal(stage.stage, 'generating')
  const final = await stage.done
  assert.equal(final.ok, false)
  assert.match(final.error, /collector failed: SSE_TRANSPORT/)
  assert.equal(final.saved_path, cp.path, '子进程崩溃不能丢掉已上报的 saved_path')
  assert.equal(final.saved_chars, partial.length)
  let resolveDone
  const ctx = fakeCtx()
  apply(ctx, { timeoutMs: 5000 }, {
    getRuntime: () => ({ file: 'fake-node-not-spawned', env: {} }),
    runScript: async () => ({
      stage: 'generating', jobId, partialChars: partial.length, savedPath: cp.path, savedChars: partial.length,
      child: { kill() {} }, done: new Promise((r) => { resolveDone = r }),
    }),
  })
  const chat = ctx.registered.find((x) => x.name === 'qwen_ai_chat')
  const first = await chat.execute({ prompt: '长问题' }, {})
  assert.equal(first.status, 'generating')
  resolveDone(final)
  const failed = await chat.execute({ job_id: first.job_id }, {})
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.saved_path, cp.path)
  assert.equal(failed.saved_chars, partial.length)
  assert.equal(failed.partial_output, partial)
  const rendered = chat.output.render({}, failed)[0].text
  assert.ok(rendered.includes('----- 已落盘部分正文开始 -----\n' + partial + '\n----- 已落盘部分正文结束 -----'))
})

function makeDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 模拟父进程 spawn 出来的收集子进程：第一次返回 generating 句柄，之后由测试决定何时交最终结果。 */
function makeFakeCollector() {
  const c = { calls: [], deferreds: [], kills: [], mode: 'pending' }
  c.runScript = async (runtime, payload, opts) => {
    c.calls.push({ runtime, payload, opts })
    if (c.mode === 'complete') return { stage: 'result', result: rawCompleted(payload.jobId, 'TELEMETRYJOB') }
    const d = makeDeferred()
    c.deferreds.push(d)
    const extra = typeof c.stageExtra === 'function' ? c.stageExtra(payload) : (c.stageExtra || {})
    return {
      stage: 'generating',
      jobId: payload.jobId,
      partialChars: 321,
      seconds: 300.004,
      ...extra,
      child: { kill: () => { c.kills.push(payload.jobId) } },
      done: d.promise,
    }
  }
  c.finish = (i, raw) => c.deferreds[i].resolve(raw)
  return c
}

/** 原收集子进程最终从 tools/chat.mjs 打出来的 result 事件（usage 是内部 camelCase）。 */
function rawCompleted(jobId, answer = '最终完整回答，收尾 END。') {
  return {
    type: 'result',
    ok: true,
    status: 'completed',
    jobId,
    answer,
    seconds: 312.8,
    truncated: false,
    files: ['/abs/a.c'],
    injected_bytes: 12,
    message_chars: 34,
    thinking: 'already-on',
    thinking_requested: true,
    usage: { inputTokens: 73, outputTokens: 14, totalTokens: 87, contextWindow: 1000000, percent: 0.0087, progress: 0.000087 },
  }
}

function makeChatHost(collector, extraHooks = {}, configOverride = {}) {
  const ctx = fakeCtx()
  const stopped = []
  apply(ctx, { timeoutMs: 180000, ...configOverride }, {
    runScript: collector.runScript,
    getRuntime: () => ({ file: 'fake-node-not-spawned', env: {} }),
    stopGenerating: async (job) => { stopped.push(job.id); if (extraHooks.onStop) await extraHooks.onStop(job) },
    ...extraHooks,
  })
  return { chat: ctx.registered.find((t) => t.name === 'qwen_ai_chat'), stopped }
}

const sleepTick = () => new Promise((r) => setImmediate(r))

test('qwen_ai_chat 输出 schema 与 render 明确区分 generating / completed / cancelled / interrupted', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const props = chat.output.schema.properties
  assert.deepEqual(props.status.enum, ['completed', 'generating', 'cancelled', 'interrupted', 'failed'])
  for (const k of ['job_id', 'waited_ms', 'partial_chars', 'partial_output', 'continuation', 'answer', 'truncated', 'error']) assert.ok(props[k], '缺少字段 ' + k)
  assert.deepEqual(props.continuation.enum, ['session_continue', 'session_continue_no_visible', 'fresh_with_partial'])
  assert.match(props.continuation.description, /session_continue_no_visible=普通常驻会话但停止时没有任何可见正文.*有损唤醒尝试.*不能声称恢复全部思考/s)
  assert.match(chat.description, /session_continue_no_visible.*正对应上文 thinking_bytes 长期不增长后先中断止损.*有损唤醒尝试.*不能声称已恢复被中断的全部思考.*更不能冒充完整原回答/s)
  assert.match(chat.description, /thinking_bytes 持续增大.*思考文本仍在产出.*不要发「继续」也不要中断/s)
  assert.match(chat.description, /sse_bytes、idle_ms 只表示整条回答流的传输活动.*传输在动不等于思路在前进/s)
  assert.match(chat.description, /thinking_bytes 长时间没有增长、thinking_idle_ms 随实际经过时间不断增大.*停滞/s)
  assert.match(props.continuation.description, /new_visitor:true.*一次性隔离访客上下文已随停止释放.*不能 session:"continue"/)
  assert.match(chat.description, /interrupted.continuation="session_continue".*可再调用/s)
  assert.match(chat.description, /interrupted.continuation="fresh_with_partial".*不能用 session:"continue".*partial_output/s)
  assert.match(chat.description, /实机验证出现过.*页面可见正文停在前面.*不能假定『继续』一定从可见正文末尾开始/s)
  assert.match(chat.description, /可在同一会话再发一条具体纠正指令.*只补缺失区间并再次核对.*或改用 fresh 带原要求与已保留前缀重写/s)
  assert.match(props.continuation.description, /实机曾出现 session_continue 的「继续」越过可见断点.*不能假设一定紧接可见末尾/)
  assert.match(chat.parameters.properties.interrupt_job_id.description, /实机曾出现「继续」越过可见断点.*显式纠正或 fresh 重写/)
  assert.match(props.status.description, /interrupted=.*主动停止.*不是完整 answer 也不是失败/)
  assert.match(props.partial_output.description, /failed 或 interrupted/)

  const pendingText = chat.output.render({}, { ok: true, status: 'generating', job_id: 'qwen-abc', waited_ms: 300040, partial_chars: 18432 })[0].text
  assert.match(pendingText, /仍在生成/)
  assert.match(pendingText, /不是输出截断/)
  assert.match(pendingText, /不要发「继续」/)
  assert.match(pendingText, /qwen-abc/)
  assert.match(pendingText, /qwen_ai_chat\(\{ job_id: qwen-abc, timeout_ms: 60000 \}\)/)
  assert.match(pendingText, /interrupt_job_id: "qwen-abc"/)
  assert.match(pendingText, /判断思考是否还在输出看 heartbeat.thinking_bytes：续取时它持续增大＝思考仍在产出，继续等待即可；sse_bytes 只是整条流传输量，增长不等于思路在前进/)
  assert.match(pendingText, /仍在 awaiting-output、可见正文为 0，且反复续取 thinking_bytes 长时间不增长、thinking_idle_ms 持续增大，说明思考输出已停滞/)
  assert.match(pendingText, /interrupt_job_id: "qwen-abc" \}\) 停止僵住的当前轮；返回 interrupted 后再按其 continuation 指引发一次「继续」/)
  assert.match(pendingText, /若回答已进入 writing、partial_chars 在增长，也不要因思考字节冻结而中断。字段缺失表示尚未采样到，不可当成长时间不增长/)
  const hbSchema = chat.output.schema.properties.heartbeat.properties
  for (const k of ['thinking_bytes', 'thinking_idle_ms']) assert.equal(hbSchema[k].type, 'number', '心跳缺少 ' + k)
  assert.match(hbSchema.thinking_bytes.description, /只读观测到的最大 UTF-8 字节数.*仅计数.*长时间不增长.*发一次「继续」/s)
  assert.match(hbSchema.thinking_idle_ms.description, /距 thinking_bytes 上次增长.*长时间不增长.*思考停滞/s)
  const hbRender = chat.output.render({}, { ok: true, status: 'generating', job_id: 'qwen-hb', waited_ms: 60000, partial_chars: 0, heartbeat: { phase: 'awaiting-output', stream_active: true, sse_bytes: 900000, idle_ms: 25, thinking_bytes: 4096, thinking_idle_ms: 185000 } })[0].text
  assert.match(hbRender, /心跳：等待首段正文（可能正在深度思考或服务端缓冲） · 回答流在途 · SSE 已收 900000 字节 · 距最近网络活动 25 ms · 已观测思考区 4096 字节 · 思考字节已 185000 ms 未增长/)
  const hbGrowing = chat.output.render({}, { ok: true, status: 'generating', job_id: 'qwen-hb', partial_chars: 0, heartbeat: { phase: 'awaiting-output', stream_active: true, sse_bytes: 500, idle_ms: 10, thinking_bytes: 8192, thinking_idle_ms: 0 } })[0].text
  assert.match(hbGrowing, /已观测思考区 8192 字节 · 思考字节已 0 ms 未增长/)
  const noMetrics = chat.output.render({}, { ok: true, status: 'generating', job_id: 'qwen-hb', partial_chars: 0, heartbeat: { phase: 'awaiting-output', stream_active: true, sse_bytes: 999999, idle_ms: 1 } })[0].text
  assert.doesNotMatch(noMetrics, /已观测思考区 \d+ 字节/)

  const partial = '前半段可见正文，停在代码块中间：\n```cpp\nint x = 1;'
  const interrupted = { ok: true, status: 'interrupted', job_id: 'qwen-abc', partial_chars: partial.length, partial_output: partial, saved_path: 'C:/tmp/job.md', saved_chars: partial.length }
  const interruptedText = chat.output.render({}, interrupted)[0].text
  assert.match(interruptedText, /千问输出已被主动中止（qwen-abc）.*点击页面「停止生成」并确认停止/)
  assert.match(interruptedText, /不是正常完成，不是平台失败，也不是上游确认截断/)
  assert.ok(interruptedText.includes('----- 已落盘部分正文开始 -----\n' + partial + '\n----- 已落盘部分正文结束 -----'))
  assert.match(interruptedText, /prompt: "继续", session: "continue", timeout_ms: 300000/)
  assert.match(interruptedText, /续写是新一轮生成：completed 的 answer 只是新写出来的文本，不包含上面这段前缀/)
  assert.match(interruptedText, /隐藏的思考过程已被中止且不会恢复/)
  assert.match(interruptedText, /实机验证曾出现可见正文只显示到一项，平台却按未显示的内部进度续写、跳过中间一段/)
  assert.match(interruptedText, /不能假定『继续』一定紧接可见末尾.*同一会话再发明确纠正指令.*只补缺失区间并再次核对/s)
  assert.equal('answer' in interrupted, false)
  const isolatedInterrupted = chat.output.render({}, { ...interrupted, continuation: 'fresh_with_partial' })[0].text
  assert.match(isolatedInterrupted, /用了 new_visitor:true，是一次性隔离访客上下文，已随主动停止释放/)
  assert.match(isolatedInterrupted, /不能用 session:"continue" 发「继续」/)
  assert.match(isolatedInterrupted, /改用 session:"fresh".*new_visitor:true.*partial_output/s)
  assert.doesNotMatch(isolatedInterrupted, /下一步调用 qwen_ai_chat\(\{ prompt: "继续"/)
  assert.ok(isolatedInterrupted.includes(partial), '隔离访客也保留前缀全文供新上下文续写')
  const hiddenInterrupted = chat.output.render({}, { ok: true, status: 'interrupted', job_id: 'qwen-empty', partial_chars: 0, continuation: 'session_continue_no_visible' })[0].text
  assert.match(hiddenInterrupted, /停止时页面没有任何可见正文/)
  assert.match(hiddenInterrupted, /没有拿到可保留的隐藏推理或草稿/)
  assert.match(hiddenInterrupted, /长时间停在隐藏思考.*有损的唤醒尝试.*prompt: "继续", session: "continue", timeout_ms: 300000/s)
  assert.match(hiddenInterrupted, /可能仍为空、重复、从半句中间开始或跳过推理/)
  assert.match(hiddenInterrupted, /不能声称找回了原思考全过程，更不能当成完整原回答交付/)
  assert.match(hiddenInterrupted, /优先用 session:"fresh".*自己接手/s)
  assert.match(hiddenInterrupted, /不要在空正文上反复 interrupt\+继续/)
  assert.doesNotMatch(hiddenInterrupted, /partial_output 前缀全文如下/)
  const isolatedEmpty = chat.output.render({}, { ok: true, status: 'interrupted', job_id: 'qwen-empty', partial_chars: 0 })[0].text
  assert.match(isolatedEmpty, /没有可用的同会话续写路径.*一次性隔离访客上下文已随停止释放/)
  assert.match(isolatedEmpty, /不要在空正文上反复 interrupt\+继续/)
  assert.doesNotMatch(isolatedEmpty, /prompt: "继续"/)
  const cancelledText = chat.output.render({}, { ok: true, status: 'cancelled', job_id: 'qwen-abc' })[0].text
  assert.match(cancelledText, /已显式取消/)
  const doneText = chat.output.render({}, { ok: true, status: 'completed', answer: '完整正文 END', seconds: 312.8 })[0].text
  assert.match(doneText, /完整正文 END/)
  assert.doesNotMatch(doneText, /被截断|仍在生成/)
})

test('首次调用预算到期：返回 ok+generating+job_id，不带半截 answer 或 truncated', async () => {
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  const r = await chat.execute({ prompt: '请写很长的回答', files: ['/abs/a.c'], timeout_ms: 300000 }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'generating')
  assert.match(r.job_id, /^qwen-[0-9a-f-]+$/)
  assert.equal(r.waited_ms, 300004)
  assert.equal(r.partial_chars, 321)
  assert.equal('answer' in r, false)
  assert.equal('truncated' in r, false)
  assert.equal(c.calls.length, 1)
  assert.equal(c.calls[0].payload.prompt, '请写很长的回答')
  assert.deepEqual(c.calls[0].payload.files, ['/abs/a.c'])
  assert.equal(c.calls[0].payload.jobId, r.job_id)
  assert.equal(c.calls[0].payload.timeoutMs, 300000)
  assert.equal(c.calls[0].opts.timeoutMs, 300000)
  assert.equal(c.kills.length, 0)
})

test('job_id 续取：未完成重复返回同一句柄；完成后给全文和真实 usage，重复领取走缓存不再 spawn', async () => {
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  const first = await chat.execute({ prompt: '长问题' }, {})
  const id = first.job_id
  const t0 = Date.now()
  const again = await chat.execute({ job_id: id, timeout_ms: 45 }, {})
  const elapsed = Date.now() - t0
  assert.equal(again.ok, true)
  assert.equal(again.status, 'generating')
  assert.equal(again.job_id, id)
  assert.equal(again.partial_chars, 321)
  assert.ok(again.waited_ms >= 35 && again.waited_ms < 1000, 'waited_ms 应是本次续取预算内实际等了多久')
  assert.ok(elapsed >= 35 && elapsed < 1000)
  assert.equal(c.calls.length, 1, '续取不能重新提交')
  assert.equal(c.kills.length, 0)

  c.finish(0, rawCompleted(id))
  const final = await chat.execute({ job_id: id, timeout_ms: 1000 }, {})
  assert.equal(final.ok, true)
  assert.equal(final.status, 'completed')
  assert.equal(final.answer, '最终完整回答，收尾 END。')
  assert.equal(final.seconds, 312.8)
  assert.equal(final.truncated, false)
  assert.equal(final.thinking, 'already-on')
  assert.deepEqual(final.files, ['/abs/a.c'])
  assert.equal(final.injected_bytes, 12)
  assert.equal(final.message_chars, 34)
  assert.equal(final.usage.input_tokens, 73)
  assert.equal(final.usage.output_tokens, 14)
  assert.equal(final.usage.total_tokens, 87)
  assert.equal(final.usage.context_window, 1000000)
  assert.equal(final.usage.percent, 0.0087)
  assert.equal(final.usage.progress, 0.000087)
  assert.equal(final.estimated_saved_tokens, 87, '后台完成折算的毛节省来自真实 usage.total_tokens')
  assert.equal('job_id' in final, false, 'completed 是最终答案，不再需要句柄')
  assert.equal(c.calls.length, 1)
  assert.equal(c.kills.length, 0)

  const t1 = Date.now()
  const cached = await chat.execute({ job_id: id, timeout_ms: 5000 }, {})
  assert.ok(Date.now() - t1 < 200, '已完成结果应立刻缓存返回')
  assert.deepEqual(cached, final)
  assert.equal(c.calls.length, 1)
})

test('同一 job 最终失败：任务状态 failed，错误原文可续取也可缓存，不再标 generating', async () => {
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  const first = await chat.execute({ prompt: '长问题' }, {})
  c.finish(0, { ok: false, error: '千问 AI 平台生成失败：网络连接中断（错误码：SSE_TRANSPORT，RequestId：req-final）' })
  const failed = await chat.execute({ job_id: first.job_id, timeout_ms: 1000 }, {})
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /错误码：SSE_TRANSPORT.*RequestId：req-final/)
  const cached = await chat.execute({ job_id: first.job_id }, {})
  assert.deepEqual(cached, failed)
  assert.equal(c.calls.length, 1)
})

test('未完成期间模型误发「继续」/新 prompt：拒绝新开一轮并返回原 job_id，不调用 newChat 路径', async () => {
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  const first = await chat.execute({ prompt: '原始长问题', timeout_ms: 300000 }, {})
  const id = first.job_id
  for (const wrong of [{ prompt: '继续' }, { prompt: '继续', files: [] }, { prompt: '请接着写' }]) {
    const r = await chat.execute(wrong, {})
    assert.equal(r.ok, true, '返回原任务进度，不是把「继续」发出去')
    assert.equal(r.status, 'generating')
    assert.equal(r.job_id, id)
    assert.equal('answer' in r, false)
  }
  assert.equal(c.calls.length, 1, '原任务还在，绝不能启动第二次收集或导航页面')
  assert.equal(c.kills.length, 0)

  await assert.rejects(() => chat.execute({ job_id: id, prompt: '重复' }, {}), /不能同时传 prompt 或 files/)
  await assert.rejects(() => chat.execute({ job_id: id, files: ['/abs/x'] }, {}), /不能同时传 prompt 或 files/)
  await assert.rejects(() => chat.execute({ cancel_job_id: id, prompt: '重复' }, {}), /不能和 prompt 或 job_id 同时使用/)

  c.finish(0, rawCompleted(id))
  assert.equal((await chat.execute({ job_id: id }, {})).status, 'completed')
  c.mode = 'complete'
  const next = await chat.execute({ prompt: '现在才问新问题' }, {})
  assert.equal(next.status, 'completed')
  assert.match(next.answer, /TELEMETRYJOB/)
  assert.equal(c.calls.length, 2)
})

test('未知 job_id / cancel_job_id：明确失败，不偷偷重新提交或新建对话', async () => {
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  const a = await chat.execute({ job_id: 'qwen-does-not-exist' }, {})
  assert.equal(a.ok, false)
  assert.equal(a.status, 'failed')
  assert.match(a.error, /找不到任务 qwen-does-not-exist/)
  assert.match(a.error, /不要发「继续」|不要.*重复提问/)
  const b = await chat.execute({ cancel_job_id: 'qwen-expired' }, {})
  assert.equal(b.ok, false)
  assert.match(b.error, /找不到任务 qwen-expired/)
  const d = await chat.execute({ interrupt_job_id: 'qwen-expired' }, {})
  assert.equal(d.ok, false)
  assert.equal(d.status, 'failed')
  assert.match(d.error, /找不到任务 qwen-expired.*没有可中止的任务/)
  assert.equal(c.calls.length, 0)
})

test('首次子进程尚未交出 generating 时并发新 prompt 被拒；原调用正常完成', async () => {
  const ctx = fakeCtx()
  let release
  let calls = 0
  apply(ctx, { timeoutMs: 180000 }, {
    getRuntime: () => ({ file: 'fake-node-not-spawned', env: {} }),
    runScript: async () => { calls++; return await new Promise((r) => { release = r }) },
  })
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const first = chat.execute({ prompt: '原始问题' }, {})
  await sleepTick()
  const blocked = await chat.execute({ prompt: '继续' }, {})
  assert.equal(blocked.ok, false)
  assert.equal(blocked.status, 'failed')
  assert.match(blocked.error, /尚不能开始新问题.*不要.*继续/)
  assert.equal(calls, 1)
  release({ stage: 'result', result: rawCompleted('job-inflight') })
  const done = await first
  assert.equal(done.ok, true)
  assert.equal(done.status, 'completed')
  assert.match(done.answer, /END/)
})

test('cancel_job_id 显式取消：点停止、杀原收集进程、唤醒续取等待者；之后才可自由新提问', async () => {
  let stoppedJobStatusDuringHook = null
  const c = makeFakeCollector()
  const { chat, stopped } = makeChatHost(c, { onStop: async (job) => { stoppedJobStatusDuringHook = job.status } })
  const first = await chat.execute({ prompt: '不想要的长回答' }, {})
  const id = first.job_id
  const polling = chat.execute({ job_id: id, timeout_ms: 5000 }, {})
  await sleepTick()
  const t0 = Date.now()
  const cancelled = await chat.execute({ cancel_job_id: id, timeout_ms: 1 }, {})
  assert.ok(Date.now() - t0 < 1000)
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.job_id, id)
  assert.deepEqual(stopped, [id])
  assert.equal(stoppedJobStatusDuringHook, 'cancelled')
  assert.deepEqual(c.kills, [id])
  const woken = await polling
  assert.equal(woken.ok, true)
  assert.equal(woken.status, 'cancelled')

  // 迟到的 final 不能把已取消任务改回 completed。
  c.finish(0, rawCompleted(id))
  await sleepTick()
  assert.equal((await chat.execute({ job_id: id }, {})).status, 'cancelled')
  assert.equal((await chat.execute({ cancel_job_id: id }, {})).status, 'cancelled')
  assert.equal(stopped.length, 1, '重复取消是幂等的，不再点一次停止')
  assert.equal(c.kills.length, 1)
  assert.equal(c.calls.length, 1)

  c.mode = 'complete'
  const next = await chat.execute({ prompt: '取消后开始新问题' }, {})
  assert.equal(next.status, 'completed')
  assert.equal(c.calls.length, 2)
})

test('interrupt_job_id 主动中止：点停止、保留可见正文并标 interrupted，竞态 completed 不冒充完整', async (t) => {
  const dir = checkpointDir(t)
  const c = makeFakeCollector()
  const partial = '前半段可见正文，停在句子中间。\nint x = 1;'
  let seen = null
  const { chat } = makeChatHost(c, {
    stopGenerating: async (job) => {
      seen = { status: job.status, interrupting: job.interrupting }
      // 模拟最坏竞态：原收集器已经把停止后的可见正文当成 completed 写进快照并交付。
      const cp = new AnswerCheckpoint({ dir, jobId: job.id })
      cp.update(partial)
      cp.complete(partial)
      c.finish(0, rawCompleted(job.id, partial))
      await sleepTick()
      return { wasGenerating: true, clicked: true, stopped: true, text: partial }
    },
  }, { saveDir: dir })
  const first = await chat.execute({ prompt: '长任务' }, {})
  const id = first.job_id
  const r = await chat.execute({ interrupt_job_id: id }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'interrupted')
  assert.equal(r.job_id, id)
  assert.equal(r.partial_chars, partial.length)
  assert.equal(r.partial_output, partial)
  assert.equal(r.saved_chars, partial.length)
  assert.equal(r.saved_path, path.join(dir, 'job-' + id + '.md'))
  assert.equal('answer' in r, false)
  assert.equal('truncated' in r, false)
  assert.equal(r.continuation, 'session_continue', '普通常驻任务可在同会话继续')
  assert.deepEqual(seen, { status: 'running', interrupting: true }, '停止钩子运行时任务仍 running，但已标记正在中断')
  assert.deepEqual(c.kills, [id], '确认停止后终止原收集子进程')
  assert.equal(fs.readFileSync(r.saved_path, 'utf8'), partial)
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'job-' + id + '.json'), 'utf8'))
  assert.equal(meta.status, 'interrupted')
  assert.equal(meta.complete, false, '半截正文不能标为 completed')
  assert.equal(meta.chars, partial.length)
  const rendered = chat.output.render({}, r)[0].text
  assert.ok(rendered.includes('----- 已落盘部分正文开始 -----\n' + partial + '\n----- 已落盘部分正文结束 -----'))
  assert.match(rendered, /prompt: "继续", session: "continue", timeout_ms: 300000/)
  assert.match(rendered, /不是正常完成，不是平台失败/)
  const again = await chat.execute({ job_id: id }, {})
  assert.deepEqual(again, r, '迟到的 completed 不能覆盖 interrupted 结果')
  c.mode = 'complete'
  const next = await chat.execute({ prompt: '继续', session: 'continue', timeout_ms: 5000 }, {})
  assert.equal(next.ok, true)
  assert.equal(next.status, 'completed')
  assert.equal(c.calls.length, 2, '中断后允许新的一轮「继续」')
  assert.equal(c.calls[1].payload.prompt, '继续')
  assert.equal(c.calls[1].payload.session, 'continue')
})

test('interrupt_job_id 遇零可见正文（隐藏思考停滞）：常驻会话保留有损唤醒路径，明确没有前缀或恢复保证', async (t) => {
  const dir = checkpointDir(t)
  const c = makeFakeCollector()
  let stopCalls = 0
  const { chat } = makeChatHost(c, {
    stopGenerating: async () => { stopCalls++; return { wasGenerating: true, clicked: true, stopped: true, text: '' } },
  }, { saveDir: dir })
  const first = await chat.execute({ prompt: '长任务' }, {})
  const id = first.job_id
  const r = await chat.execute({ interrupt_job_id: id }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'interrupted')
  assert.equal(r.job_id, id)
  assert.equal(r.partial_chars, 0)
  assert.equal('partial_output' in r, false)
  assert.equal('saved_chars' in r, false)
  assert.equal('saved_path' in r, false)
  assert.equal('answer' in r, false)
  assert.equal(r.continuation, 'session_continue_no_visible', '普通常驻会话可做一次有损唤醒，不表示已取得正文')
  assert.equal(stopCalls, 1)
  assert.deepEqual(c.kills, [id])
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'job-' + id + '.json'), 'utf8'))
  assert.equal(meta.status, 'interrupted')
  assert.equal(meta.complete, false)
  assert.equal(meta.chars, 0)
  const text = chat.output.render({}, r)[0].text
  assert.match(text, /长时间停在隐藏思考.*有损的唤醒尝试/s)
  assert.match(text, /prompt: "继续", session: "continue", timeout_ms: 300000/)
  assert.match(text, /不能声称找回了原思考全过程，更不能当成完整原回答交付/)
  assert.match(text, /优先用 session:"fresh"/)
  assert.match(text, /不要在空正文上反复 interrupt\+继续/)
  c.mode = 'complete'
  const next = await chat.execute({ prompt: '继续', session: 'continue', timeout_ms: 5000 }, {})
  assert.equal(next.status, 'completed', '零正文中断后允许一次显式同会话继续尝试')
  assert.equal(c.calls.length, 2)
  assert.equal(c.calls[1].payload.prompt, '继续')
  assert.equal(c.calls[1].payload.session, 'continue')
})

test('new_visitor:true 且零可见正文：隔离上下文释放后不提供同会话「继续」，只建议 fresh 或接手', async (t) => {
  const dir = checkpointDir(t)
  const c = makeFakeCollector()
  c.stageExtra = { targetId: 'TARGET-ISO-EMPTY' }
  const { chat } = makeChatHost(c, {
    stopGenerating: async () => ({ wasGenerating: true, clicked: true, stopped: true, text: '' }),
  }, { saveDir: dir })
  const first = await chat.execute({ prompt: '隔离访客仍在思考', new_visitor: true }, {})
  const r = await chat.execute({ interrupt_job_id: first.job_id }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'interrupted')
  assert.equal(r.partial_chars, 0)
  assert.equal('partial_output' in r, false)
  assert.equal('continuation' in r, false, '一次性上下文已释放，不存在可唤醒的同会话语境')
  const text = chat.output.render({}, r)[0].text
  assert.match(text, /一次性隔离访客上下文已随停止释放/)
  assert.match(text, /session:"fresh"/)
  assert.doesNotMatch(text, /prompt: "继续"/)
  assert.deepEqual(c.kills, [first.job_id])
})

test('new_visitor:true 的一次性隔离任务：中断保留真实 target 和正文，但 continuation=fresh_with_partial 指向新上下文', async (t) => {
  const dir = checkpointDir(t)
  const c = makeFakeCollector()
  const partial = '隔离访客已显示的正文前半，继续写到一半。'
  c.stageExtra = { targetId: 'TARGET-ISOLATED-7' }
  let seenJob = null
  const { chat } = makeChatHost(c, {
    stopGenerating: async (job) => { seenJob = job; return { wasGenerating: true, clicked: true, stopped: true, text: partial } },
  }, { saveDir: dir })
  const first = await chat.execute({ prompt: '隔离访客长任务', new_visitor: true }, {})
  const id = first.job_id
  const r = await chat.execute({ interrupt_job_id: id }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'interrupted')
  assert.equal(r.partial_output, partial)
  assert.equal(r.continuation, 'fresh_with_partial')
  assert.equal(seenJob.targetId, 'TARGET-ISOLATED-7')
  assert.equal(seenJob.newVisitor, true)
  assert.deepEqual(c.kills, [id])
  const text = chat.output.render({}, r)[0].text
  assert.match(text, /一次性隔离访客上下文，已随主动停止释放/)
  assert.doesNotMatch(text, /下一步调用 qwen_ai_chat\(\{ prompt: "继续", session: "continue"/)
  c.mode = 'complete'
  const next = await chat.execute({ prompt: '原任务要求加已写前缀，从断点续写，不重复已有部分', session: 'fresh', new_visitor: true, timeout_ms: 5000 }, {})
  assert.equal(next.status, 'completed')
  assert.equal(c.calls.length, 2)
  assert.equal(c.calls[1].payload.newVisitor, true)
  assert.equal(c.calls[1].payload.session, 'fresh')
  await assert.rejects(() => chat.execute({ prompt: '继续', session: 'continue', new_visitor: true }, {}), /不能与 session=continue 同用/)
})

test('interrupt_job_id 点不停时原任务继续运行；对已完成任务不误报 interrupted、不重复点停止', async (t) => {
  const dir = checkpointDir(t)
  const c = makeFakeCollector()
  let stopCalls = 0
  const { chat } = makeChatHost(c, {
    stopGenerating: async () => {
      stopCalls++
      return { wasGenerating: true, clicked: true, stopped: false }
    },
  }, { saveDir: dir })
  const first = await chat.execute({ prompt: '长任务' }, {})
  const id = first.job_id
  const r = await chat.execute({ interrupt_job_id: id }, {})
  assert.equal(r.ok, false)
  assert.equal(r.status, 'failed')
  assert.equal(r.error_code, 'INTERRUPT_FAILED')
  assert.equal(r.job_id, id)
  assert.match(r.error, /原任务没有被中止.*仍可用 job_id 续取/)
  assert.equal(stopCalls, 1)
  assert.equal(c.kills.length, 0, '没有确认停止时不能杀原收集器')
  const failedText = chat.output.render({}, r)[0].text
  assert.match(failedText, /尝试停止/)
  assert.match(failedText, /原任务没有被中止/)
  assert.doesNotMatch(failedText, /千问 AI 平台调用失败/)
  const pending = await chat.execute({ job_id: id, timeout_ms: 20 }, {})
  assert.equal(pending.ok, true)
  assert.equal(pending.status, 'generating')
  c.finish(0, rawCompleted(id))
  const done = await chat.execute({ job_id: id }, {})
  assert.equal(done.status, 'completed')
  assert.equal(c.calls.length, 1, '点不停不能重发或另开任务')
  const after = await chat.execute({ interrupt_job_id: id }, {})
  assert.equal(after.status, 'completed', '对已完成任务请求中断应返回自然完成结果')
  assert.equal(after.answer, '最终完整回答，收尾 END。')
  assert.equal(stopCalls, 1, '对已完成任务不得再点停止')
  assert.equal(c.kills.length, 0)
})

test('interrupt_job_id 遇自然完成竞态：返回 completed，不伪造 interrupted', async (t) => {
  const dir = checkpointDir(t)
  const c = makeFakeCollector()
  let stopCalls = 0
  const { chat } = makeChatHost(c, {
    stopGenerating: async (job) => {
      stopCalls++
      c.finish(0, rawCompleted(job.id))
      await sleepTick()
      return { wasGenerating: false, clicked: false, stopped: true }
    },
  }, { saveDir: dir })
  const first = await chat.execute({ prompt: '刚好写完的长任务' }, {})
  const id = first.job_id
  const r = await chat.execute({ interrupt_job_id: id }, {})
  assert.equal(stopCalls, 1)
  assert.equal(r.ok, true)
  assert.equal(r.status, 'completed')
  assert.equal(r.answer, '最终完整回答，收尾 END。')
  assert.equal('partial_output' in r, false)
  assert.equal('job_id' in r, false)
  assert.equal(c.kills.length, 0)
  assert.equal((await chat.execute({ job_id: id }, {})).status, 'completed')
})

test('interrupt_job_id 停止后从最新 progress.savedPath 取回已落盘正文，即使初始 savedPath 为空且 DOM 读不到', async (t) => {
  const dir = checkpointDir(t)
  const c = makeFakeCollector()
  const partial = '边生成边落盘的前半段，尚未完整。'
  const { chat } = makeChatHost(c, {
    stopGenerating: async (job) => {
      assert.equal(job.savedPath, '', '注册时还没有保存路径')
      const info = new AnswerCheckpoint({ dir, jobId: job.id }).update(partial)
      assert.equal(info.saved, true)
      job.progress.savedPath = info.path
      job.progress.savedChars = info.chars
      job.progress.partialChars = info.chars
      // 模拟停止后页面正文暂时读不到，且收集器被终止前没交出最终事件。
      return { wasGenerating: true, clicked: true, stopped: true }
    },
  }, { saveDir: dir })
  const first = await chat.execute({ prompt: '长任务' }, {})
  const id = first.job_id
  const r = await chat.execute({ interrupt_job_id: id }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'interrupted')
  assert.equal(r.partial_chars, partial.length)
  assert.equal(r.partial_output, partial, '必须读最新已写盘的快照，不能因为 job.savedPath 初始为空而丢掉前半段')
  assert.equal(r.saved_path, path.join(dir, 'job-' + id + '.md'))
  assert.equal(r.saved_chars, partial.length)
  assert.deepEqual(c.kills, [id])
  assert.equal(fs.readFileSync(r.saved_path, 'utf8'), partial)
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'job-' + id + '.json'), 'utf8'))
  assert.equal(meta.status, 'interrupted')
  assert.equal(meta.complete, false)
  assert.equal(meta.chars, partial.length)
})

test('interrupt_job_id 停止钩子抛错：如实返回 INTERRUPT_FAILED，原任务仍 running 并可自然完成', async (t) => {
  const dir = checkpointDir(t)
  const c = makeFakeCollector()
  let stopCalls = 0
  const { chat } = makeChatHost(c, {
    stopGenerating: async () => { stopCalls++; throw new Error('CDP 连接已断开') },
  }, { saveDir: dir })
  const first = await chat.execute({ prompt: '长任务' }, {})
  const id = first.job_id
  const r = await chat.execute({ interrupt_job_id: id }, {})
  assert.equal(r.ok, false)
  assert.equal(r.status, 'failed')
  assert.equal(r.error_code, 'INTERRUPT_FAILED')
  assert.match(r.error, /CDP 连接已断开/)
  assert.match(r.error, /没有确认中止，也没有发「继续」/)
  assert.match(r.error, /原任务可能仍在运行.*job_id 续取/)
  assert.equal(stopCalls, 1)
  assert.equal(c.kills.length, 0, '未确认停止不得杀收集器')
  assert.equal(c.calls.length, 1, '不得重发或另开任务')
  c.finish(0, rawCompleted(id))
  const done = await chat.execute({ job_id: id }, {})
  assert.equal(done.status, 'completed')
  assert.equal(c.calls.length, 1)
})

test('interrupt_job_id 处理中再次请求返回 INTERRUPT_IN_PROGRESS，不重复点击停止或杀两次', async (t) => {
  const dir = checkpointDir(t)
  const c = makeFakeCollector()
  const partial = '已经显示出来、值得保留的半段。'
  let stopCalls = 0
  let releaseHook
  let markEntered
  const hookGate = new Promise((resolve) => { releaseHook = resolve })
  const entered = new Promise((resolve) => { markEntered = resolve })
  const { chat } = makeChatHost(c, {
    stopGenerating: async () => {
      stopCalls++
      markEntered()
      await hookGate
      return { wasGenerating: true, clicked: true, stopped: true, text: partial }
    },
  }, { saveDir: dir })
  const first = await chat.execute({ prompt: '长任务' }, {})
  const id = first.job_id
  const pendingInterrupt = chat.execute({ interrupt_job_id: id }, {})
  await entered
  const during = await chat.execute({ interrupt_job_id: id }, {})
  assert.equal(during.ok, false)
  assert.equal(during.status, 'failed')
  assert.equal(during.error_code, 'INTERRUPT_IN_PROGRESS')
  assert.equal(during.job_id, id)
  assert.match(during.error, /正在中断处理中.*没有重复点击停止或发送「继续」/)
  assert.equal(stopCalls, 1)
  assert.equal(c.kills.length, 0)
  releaseHook()
  const r = await pendingInterrupt
  assert.equal(r.ok, true)
  assert.equal(r.status, 'interrupted')
  assert.equal(r.partial_output, partial)
  assert.equal(stopCalls, 1)
  assert.deepEqual(c.kills, [id])
})

test('interrupt_job_id 只能单独使用：不能夹带 prompt、files、job_id、cancel_job_id、session 或 new_visitor', async () => {
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  for (const args of [
    { interrupt_job_id: 'qwen-x', prompt: '继续' },
    { interrupt_job_id: 'qwen-x', files: ['/abs/a.c'] },
    { interrupt_job_id: 'qwen-x', job_id: 'qwen-x' },
    { interrupt_job_id: 'qwen-x', cancel_job_id: 'qwen-x' },
    { interrupt_job_id: 'qwen-x', session: 'continue' },
    { interrupt_job_id: 'qwen-x', new_visitor: true },
  ]) {
    await assert.rejects(() => chat.execute(args, {}), /interrupt_job_id 只能单独使用|只用于带 prompt|不能同时使用/)
  }
  assert.equal(c.calls.length, 0)
  assert.equal(c.kills.length, 0)
})

test('取消过程不支持时仍丢弃本地任务并杀收集进程，新提问不再被旧任务挡住', async () => {
  const c = makeFakeCollector()
  const ctx = fakeCtx()
  apply(ctx, {}, {
    runScript: c.runScript,
    getRuntime: () => ({ file: 'fake-node', env: {} }),
    stopGenerating: async () => { throw new Error('page gone') },
  })
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const first = await chat.execute({ prompt: '长问题' }, {})
  const r = await chat.execute({ cancel_job_id: first.job_id }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'cancelled')
  assert.deepEqual(c.kills, [first.job_id])
})

test('tools/chat.mjs 在读完 stdin 最终配置之后才构造桥接，自定义端口、profileDir 和开关不被默认值覆盖', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../tools/chat.mjs', import.meta.url)), 'utf8')
  const parseStdin = src.indexOf('if (opts.stdinJson)')
  const construct = src.indexOf('bridge = new QwenAiBridge({')
  assert.ok(parseStdin > 0 && construct > parseStdin)
  for (const field of ['j.jobId', 'j.prompt', 'j.files', 'j.timeoutMs', 'j.cdpPort', 'j.profileDir', 'j.session', 'j.newVisitor', 'j.autoLaunch', 'j.appMode', 'j.homeUrl']) {
    const assign = src.indexOf(field, parseStdin)
    assert.ok(assign > parseStdin && assign < construct, `${field} 必须在构造桥接前写入最终 opts`)
  }
  assert.match(src, /\n\s*let bridge = null/)
  assert.match(src, /if \(bridge\) bridge\.close\(\)/)
})

test('新任务同时带 prompt 和 jobId 仍走 ask 提交，只有不带 prompt 的 jobId 才走只读 poll', () => {
  // 插件父进程给新任务也带 jobId 关联事件和快照；若按 jobId 真假分流，会静默变成只读轮询，
  // 页面根本不提交文本，工具却一直说仍在生成。这是真实实例抓到的回归。
  assert.equal(selectChatMode({ prompt: '长问题', jobId: 'qwen-new-1' }), 'ask')
  assert.equal(selectChatMode({ prompt: '  长问题  ', jobId: 'qwen-new-2' }), 'ask')
  assert.equal(selectChatMode({ prompt: '', jobId: 'qwen-old' }), 'poll')
  assert.equal(selectChatMode({ jobId: 'qwen-old' }), 'poll')
  assert.equal(selectChatMode({ prompt: '   ' }), 'invalid')
  assert.equal(selectChatMode({ prompt: '\n\t' }), 'invalid')
  assert.equal(selectChatMode({}), 'invalid')
  assert.equal(selectChatMode(null), 'invalid')
  const src = fs.readFileSync(fileURLToPath(new URL('../tools/chat.mjs', import.meta.url)), 'utf8')
  assert.match(src, /const mode = selectChatMode\(opts\)/)
  const askAt = src.indexOf('r = await bridge.ask({')
  const pollAt = src.indexOf('r = await bridge.poll({ jobId: opts.jobId')
  assert.ok(askAt > src.indexOf("if (mode === 'ask')"), '带 prompt 的 ask 分支必须存在并提交')
  assert.ok(pollAt > src.indexOf("else if (mode === 'poll')"), 'poll 只能位于无 prompt 的只读分支')
  assert.ok(askAt > 0 && pollAt > askAt)
  assert.ok(!/if \(opts\.jobId\)\s*\{\s*await bridge\.connect\(\)\s*r = await bridge\.poll/.test(src), '不得再用 opts.jobId 单独决定走 poll')
})


function checkpointDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwai-cp-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function checkpointMeta(cp) {
  return JSON.parse(fs.readFileSync(cp.statePath, 'utf8'))
}

test('checkpointKey 把任意 jobId 变成安全、长度受控且不碰撞的文件名', () => {
  assert.equal(checkpointKey('qwen-abc_123'), 'job-qwen-abc_123')
  assert.equal(checkpointKey(''), 'job-manual')
  for (const raw of ['job-测试-1', '任务/A', '任务_A', '../../evil', 'x'.repeat(200), 'a'.repeat(81)]) {
    const key = checkpointKey(raw)
    assert.match(key, /^job-[A-Za-z0-9._-]+$/)
    assert.ok(key.length <= 84, '安全文件名不能无限长: ' + raw.length)
    assert.equal(path.basename(key), key)
  }
  assert.notEqual(checkpointKey('任务/A'), checkpointKey('任务_A'), '被替换成同形下划线的不同任务不能共用一个快照')
  assert.notEqual(checkpointKey('a'.repeat(81)), checkpointKey('a'.repeat(82)))
  assert.equal(checkpointKey('job-测试-1'), checkpointKey('job-测试-1'))
})

test('normalizeCheckpointError 保留平台错误码、RequestId 与完整说明；普通错误给可读消息', () => {
  assert.deepEqual(normalizeCheckpointError(new Error('CDP socket closed')), { message: 'CDP socket closed', detail: 'CDP socket closed' })
  assert.deepEqual(normalizeCheckpointError('boom'), { message: 'boom', detail: 'boom' })
  assert.deepEqual(normalizeCheckpointError(null), { message: '未知错误', detail: '未知错误' })
  const pageError = { code: 'SSE_TRANSPORT', requestId: 'aa2eeb17-82ad-4ccf-bf2c-dbc0753492c6', message: '网络连接中断，请检查网络后重试。' }
  const err = new Error(formatPageError(pageError))
  err.pageError = pageError
  assert.deepEqual(normalizeCheckpointError(err), { ...pageError, detail: err.message })
})

test('AnswerCheckpoint 生成中逐次原子落盘，空或更短的瞬时快照不会覆盖更多正文', (t) => {
  const dir = checkpointDir(t)
  let now = 1700000000000
  const cp = new AnswerCheckpoint({ dir, jobId: 'job-progress-1', now: () => now })
  assert.equal(cp.info().status, 'idle')
  assert.equal(cp.info().saved, false)
  assert.equal(cp.info().savedChars, 0)
  assert.equal(path.dirname(cp.path), dir)
  assert.equal(path.dirname(cp.statePath), dir)
  assert.match(cp.path, /\.md$/)
  assert.match(cp.statePath, /\.json$/)

  assert.equal(cp.update('').saved, false)
  assert.equal(fs.existsSync(cp.path), false, '没有正文不创建空进度快照')
  assert.equal(fs.existsSync(cp.statePath), false)

  const first = '第一段：嵌入式 Qt 的 QtBase 可以只保留 linuxfb。'
  const p1 = cp.update(first)
  assert.equal(p1.status, 'generating')
  assert.equal(p1.saved, true)
  assert.equal(p1.chars, first.length)
  assert.equal(p1.savedChars, first.length)
  assert.equal(p1.updatedAt, now)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), first)
  let meta = checkpointMeta(cp)
  assert.equal(meta.version, 1)
  assert.equal(meta.job_id, 'job-progress-1')
  assert.equal(meta.status, 'generating')
  assert.equal(meta.complete, false)
  assert.equal(meta.chars, first.length)
  assert.equal(meta.text_file, path.basename(cp.path))
  assert.equal(meta.updated_at, new Date(now).toISOString())
  assert.equal('error' in meta, false)

  now += 5000
  const same = cp.update(first)
  assert.equal(same.updatedAt, p1.updatedAt, '正文没变不重复写盘')
  assert.equal(checkpointMeta(cp).updated_at, new Date(p1.updatedAt).toISOString())

  const longer = first + ' 第二段：以后台收集的最终全文为准，收尾 END。'
  now += 5000
  const p2 = cp.update(longer)
  assert.equal(p2.savedChars, longer.length)
  assert.equal(p2.updatedAt, now)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), longer)
  meta = checkpointMeta(cp)
  assert.equal(meta.chars, longer.length)
  assert.equal(meta.updated_at, new Date(now).toISOString())

  now += 5000
  cp.update(first)
  cp.update('')
  assert.equal(cp.info().savedChars, longer.length, '更短/空的 DOM 瞬时快照不能回退磁盘进度')
  assert.equal(fs.readFileSync(cp.path, 'utf8'), longer)
  assert.equal(cp.info().updatedAt, p2.updatedAt)
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(cp.path), path.basename(cp.statePath)].sort(), '原子写入不留下临时文件')
})

test('AnswerCheckpoint complete 是最终全文的权威版本；迟到错误或旧草稿不能把 completed 降级', (t) => {
  const dir = checkpointDir(t)
  const cp = new AnswerCheckpoint({ dir, jobId: 'job-completed-1', now: () => 1700000001000 })
  const longerDraft = '这是中途较长的草稿，包含随后可能被平台重排或收敛掉的文字，未必是最终版本。'
  cp.update(longerDraft)
  const final = '最终完整正文 END。'
  assert.ok(final.length < longerDraft.length)
  const done = cp.complete(final)
  assert.equal(done.status, 'completed')
  assert.equal(done.saved, true)
  assert.equal(done.chars, final.length)
  assert.equal(done.savedChars, final.length)
  assert.equal(done.saveError, undefined)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), final)
  let meta = checkpointMeta(cp)
  assert.equal(meta.status, 'completed')
  assert.equal(meta.complete, true)
  assert.equal(meta.chars, final.length)
  assert.equal('error' in meta, false)

  const late = cp.interrupt(new Error('late cleanup error'))
  assert.equal(late.status, 'completed')
  assert.equal(late.error, undefined)
  assert.deepEqual(cp.update('迟到的旧草稿，哪怕更长也不应覆盖'), done)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), final)
  meta = checkpointMeta(cp)
  assert.equal(meta.status, 'completed')
  assert.equal(meta.complete, true)
})

test('AnswerCheckpoint interrupt 保留最后落盘正文并记录真实错误；重复报错幂等且不丢字', (t) => {
  const dir = checkpointDir(t)
  let now = 1700000002000
  const cp = new AnswerCheckpoint({ dir, jobId: 'job-interrupted-1', now: () => now })
  const partial = '已经输出的第一段。第二段写到一半……保存到这里。'
  cp.update(partial)
  const pageError = { code: 'SSE_TRANSPORT', requestId: 'req-checkpoint-1', message: '网络连接中断，请检查网络后重试。' }
  const err = new Error(formatPageError(pageError))
  err.pageError = pageError
  const stopped = cp.interrupt(err)
  assert.equal(stopped.status, 'interrupted')
  assert.equal(stopped.saved, true)
  assert.equal(stopped.chars, partial.length)
  assert.equal(stopped.savedChars, partial.length)
  assert.equal(stopped.saveError, undefined)
  assert.equal(stopped.error.code, 'SSE_TRANSPORT')
  assert.equal(stopped.error.requestId, 'req-checkpoint-1')
  assert.equal(stopped.error.message, '网络连接中断，请检查网络后重试。')
  assert.equal(stopped.error.detail, err.message)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), partial, '错误提示不能覆盖已保存正文')
  const meta = checkpointMeta(cp)
  assert.equal(meta.status, 'interrupted')
  assert.equal(meta.complete, false)
  assert.equal(meta.chars, partial.length)
  assert.deepEqual(meta.error, stopped.error)

  now += 5000
  const again = cp.interrupt(new Error('第二次上报不应覆盖首次真实错误'))
  assert.equal(again.updatedAt, stopped.updatedAt)
  assert.deepEqual(again.error, stopped.error)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), partial)
})

test('AnswerCheckpoint 写盘失败如实报告，不能假报 completed；磁盘恢复后可重试并留下最终全文', (t) => {
  const root = checkpointDir(t)
  const blocked = path.join(root, 'blocked-as-file')
  fs.writeFileSync(blocked, 'not a directory')
  const cp = new AnswerCheckpoint({ dir: blocked, jobId: 'job-disk-fail' })
  const partial = '已经生成的第一段正文，网络随后中断。'
  const bad = cp.update(partial)
  assert.equal(bad.saved, false)
  assert.equal(bad.savedChars, 0)
  assert.equal(bad.status, 'idle', '没写成功就不能前进成已保存进度')
  assert.ok(bad.saveError && bad.saveError.length > 0)
  const attemptedFinal = cp.complete('最终完整正文 END')
  assert.notEqual(attemptedFinal.status, 'completed')
  assert.equal(attemptedFinal.saved, false)
  assert.equal(attemptedFinal.savedChars, 0)
  assert.ok(attemptedFinal.saveError)

  fs.rmSync(blocked, { force: true })
  const recovered = cp.update(partial)
  assert.equal(recovered.status, 'generating')
  assert.equal(recovered.saved, true)
  assert.equal(recovered.savedChars, partial.length)
  assert.equal(recovered.saveError, undefined)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), partial)
  const final = '最终完整正文 END'
  const done = cp.complete(final)
  assert.equal(done.status, 'completed')
  assert.equal(done.saved, true)
  assert.equal(done.savedChars, final.length)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), final)
  assert.equal(checkpointMeta(cp).complete, true)
})

test('AnswerCheckpoint 正文已写但状态元数据失败时保留保存警告，重试可修复且不把旧元数据当完成', (t) => {
  const dir = checkpointDir(t)
  let now = 1700000003000
  const cp = new AnswerCheckpoint({ dir, jobId: 'job-meta-fail', now: () => now })
  fs.mkdirSync(cp.statePath)
  const partial = '第一段正文已经安全写入 Markdown。'
  const warned = cp.update(partial)
  assert.equal(warned.status, 'generating')
  assert.equal(warned.saved, true)
  assert.equal(warned.savedChars, partial.length)
  assert.ok(warned.saveError)
  assert.equal(warned.updatedAt, undefined)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), partial)
  assert.equal(fs.existsSync(cp.statePath + '.missing'), false)

  fs.rmSync(cp.statePath, { recursive: true, force: true })
  now += 1000
  const repaired = cp.update(partial)
  assert.equal(repaired.saveError, undefined)
  assert.equal(repaired.updatedAt, now)
  assert.equal(checkpointMeta(cp).chars, partial.length)
  assert.equal(checkpointMeta(cp).status, 'generating')

  fs.rmSync(cp.statePath, { force: true })
  fs.mkdirSync(cp.statePath)
  const final = '第一段正文已经安全写入 Markdown，最终收尾 END。'
  now += 1000
  const warnedComplete = cp.complete(final)
  assert.equal(warnedComplete.status, 'completed')
  assert.equal(warnedComplete.saved, true)
  assert.equal(warnedComplete.savedChars, final.length)
  assert.ok(warnedComplete.saveError, '元数据还是旧的，必须返回警告')
  assert.equal(fs.readFileSync(cp.path, 'utf8'), final)
  assert.equal(fs.statSync(cp.statePath).isDirectory(), true, '状态文件写入失败，磁盘上不能出现 completed 元数据')

  fs.rmSync(cp.statePath, { recursive: true, force: true })
  now += 1000
  const fixed = cp.complete(final)
  assert.equal(fixed.status, 'completed')
  assert.equal(fixed.saveError, undefined)
  assert.equal(fixed.savedChars, final.length)
  assert.equal(fixed.updatedAt, now)
  const meta = checkpointMeta(cp)
  assert.equal(meta.status, 'completed')
  assert.equal(meta.complete, true)
  assert.equal(meta.chars, final.length)
  assert.equal(fs.readdirSync(dir).sort().join(','), [path.basename(cp.path), path.basename(cp.statePath)].sort().join(','))
})

test('discardCheckpoint 只清该任务自己的 md/json/临时文件，保留其他任务与无关文件', (t) => {
  const dir = checkpointDir(t)
  const cp = new AnswerCheckpoint({ dir, jobId: 'job-to-drop' })
  const other = new AnswerCheckpoint({ dir, jobId: 'job-to-keep' })
  cp.update('这个任务已显式取消，正文应被清掉')
  other.update('另一个任务的正文必须保留')
  const tmp = path.join(dir, cp.key + '.999.tmp')
  const unrelated = path.join(dir, cp.key + '.notes.txt')
  fs.writeFileSync(tmp, 'tmp')
  fs.writeFileSync(unrelated, 'not ours')
  const removed = discardCheckpoint(dir, 'job-to-drop')
  assert.deepEqual(removed.sort(), [path.basename(cp.path), path.basename(cp.statePath), path.basename(tmp)].sort())
  assert.equal(fs.existsSync(cp.path), false)
  assert.equal(fs.existsSync(cp.statePath), false)
  assert.equal(fs.existsSync(tmp), false)
  assert.equal(fs.existsSync(unrelated), true)
  assert.equal(fs.readFileSync(other.path, 'utf8'), '另一个任务的正文必须保留')
  assert.equal(checkpointMeta(other).status, 'generating')
  assert.deepEqual(discardCheckpoint(dir, 'job-to-drop'), [])
  assert.deepEqual(discardCheckpoint(path.join(dir, 'missing-dir'), 'x'), [])
})

test('waitAnswer 生成中把每次增长写入快照；SSE_TRANSPORT 时立即抛错并保留最后的正文', async (t) => {
  const dir = checkpointDir(t)
  const cp = new AnswerCheckpoint({ dir, jobId: 'job-wait-error' })
  const b = new QwenAiBridge({ port: 65533 })
  const texts = ['第一段草稿', '第一段草稿，第二段追加中', '第一段草稿，第二段追加中，第三段 END。']
  const pageError = { code: 'SSE_TRANSPORT', requestId: 'req-checkpoint-error', message: '网络连接中断，请检查网络后重试。' }
  let calls = 0
  b.readAnswer = async () => {
    calls++
    if (calls <= texts.length) return { count: 1, text: texts[calls - 1] }
    return { count: 1, text: '', error: pageError }
  }
  b.isGenerating = async () => true
  b.isStreamActive = () => false
  let caught = null
  const t0 = Date.now()
  await assert.rejects(
    () => b.waitAnswer({ baselineCount: 0, timeoutMs: 5000, settleMs: 100, pollMs: 3, checkpoint: cp }),
    (e) => { caught = e; return /错误码：SSE_TRANSPORT.*RequestId：req-checkpoint-error/.test(e.message) }
  )
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 1500, '应在看到错误后马上失败，而不是等预算耗尽: ' + elapsed)
  assert.equal(calls, 4)
  assert.ok(caught instanceof Error)
  assert.deepEqual(caught.pageError, pageError)
  assert.equal(caught.checkpoint.path, cp.path)
  assert.equal(caught.checkpoint.saved, true)
  assert.equal(caught.checkpoint.savedChars, texts[2].length)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), texts[2])
  assert.doesNotMatch(fs.readFileSync(cp.path, 'utf8'), /SSE_TRANSPORT|网络连接中断/)
  const info = cp.info()
  assert.equal(info.status, 'interrupted')
  assert.equal(info.saved, true)
  assert.equal(info.savedChars, texts[2].length)
  assert.equal(info.saveError, undefined)
  assert.equal(info.error.code, 'SSE_TRANSPORT')
  assert.equal(info.error.requestId, 'req-checkpoint-error')
  assert.deepEqual(caught.checkpoint, info)
  const meta = checkpointMeta(cp)
  assert.equal(meta.status, 'interrupted')
  assert.equal(meta.complete, false)
  assert.equal(meta.chars, texts[2].length)
  assert.equal(meta.error.code, 'SSE_TRANSPORT')
  assert.equal(meta.error.requestId, 'req-checkpoint-error')
  assert.equal(meta.error.detail, caught.message)
})

test('waitAnswer 的错误帧若仍带可见正文，先更新快照再抛出错误', async (t) => {
  const cp = new AnswerCheckpoint({ dir: checkpointDir(t), jobId: 'job-last-visible' })
  const b = new QwenAiBridge({ port: 65533 })
  const lastVisible = '断网前最后一帧仍然可见的正文 END2'
  b.readAnswer = async () => ({ count: 1, text: lastVisible, error: { code: 'SSE_TRANSPORT', requestId: 'req-last-visible', message: '网络连接中断，请检查网络后重试。' } })
  await assert.rejects(
    () => b.waitAnswer({ baselineCount: 0, timeoutMs: 5000, settleMs: 30, pollMs: 3, checkpoint: cp }),
    /错误码：SSE_TRANSPORT.*RequestId：req-last-visible/
  )
  assert.equal(fs.readFileSync(cp.path, 'utf8'), lastVisible)
  assert.equal(cp.info().status, 'interrupted')
  assert.equal(cp.info().savedChars, lastVisible.length)
})

test('waitAnswer 确认稳定完成后，把完整最终正文写成 completed 快照而不是较早的草稿', async (t) => {
  const cp = new AnswerCheckpoint({ dir: checkpointDir(t), jobId: 'job-wait-complete' })
  const b = new QwenAiBridge({ port: 65533 })
  const draft = '尚未收尾的草稿，后面还会继续渲染。'
  const final = '尚未收尾的草稿，后面还会继续渲染。最后一段正文也到齐了，完整 END。'
  let calls = 0
  b.readAnswer = async () => { calls++; return { count: 1, text: calls < 4 ? draft : final } }
  b.isGenerating = async () => false
  b.isStreamActive = () => false
  const r = await b.waitAnswer({ baselineCount: 0, timeoutMs: 1500, settleMs: 30, pollMs: 5, checkpoint: cp })
  assert.equal(r.status, 'completed')
  assert.equal(r.truncated, false)
  assert.equal(r.text, final)
  assert.ok(calls >= 4)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), final)
  const info = cp.info()
  assert.equal(info.status, 'completed')
  assert.equal(info.savedChars, final.length)
  assert.equal(info.saveError, undefined)
  const meta = checkpointMeta(cp)
  assert.equal(meta.status, 'completed')
  assert.equal(meta.complete, true)
  assert.equal(meta.chars, final.length)
})

test('ask 带快照：预算到期回调含实时落盘信息，同一进程继续收集后磁盘写入完整终稿', async (t) => {
  const cp = new AnswerCheckpoint({ dir: checkpointDir(t), jobId: 'job-ask-live-save' })
  const b = new QwenAiBridge({ port: 65533 })
  let state = 'idle'
  b.newChat = async () => true
  b.isGenerating = async () => state === 'generating'
  b.isStreamActive = () => false
  const partial = '正在输出的半截正文'
  const final = '正在输出的半截正文，以及后面的完整 END'
  b.readAnswer = async () => {
    if (state === 'idle') return { count: 0, text: '' }
    if (state === 'generating') return { count: 1, text: partial }
    return { count: 1, text: final }
  }
  b.clearComposer = async () => {}
  b.setThinkingBudget = async (v) => ({ value: v, title: `0.8 · 0.7 · ${v}` })
  b.setThinking = async () => 'already-on'
  b.type = async () => {}
  b.resetUsage = async () => {}
  b.readUsage = async () => (state === 'done' ? { inputTokens: 73, outputTokens: 14, totalTokens: 87, percent: 0.0087 } : null)
  b.submit = async () => {
    state = 'generating'
    setTimeout(() => { state = 'done' }, 170)
  }
  const seen = []
  const r = await b.ask({
    prompt: '请写一个较长的回答',
    timeoutMs: 60,
    pollMs: 5,
    settleMs: 15,
    checkpoint: cp,
    onGenerating: async ({ checkpoint: live }) => {
      seen.push({ live, disk: fs.readFileSync(cp.path, 'utf8'), meta: checkpointMeta(cp) })
    },
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].live.jobId, 'job-ask-live-save')
  assert.equal(seen[0].live.path, cp.path)
  assert.equal(seen[0].live.saved, true)
  assert.equal(seen[0].live.savedChars, partial.length)
  assert.equal(seen[0].live.status, 'generating')
  assert.equal(seen[0].disk, partial, '预算到期回调时磁盘已有生成中的部分正文')
  assert.equal(seen[0].meta.complete, false)
  assert.equal(r.status, 'completed')
  assert.equal(r.answer, final)
  assert.equal(r.usage.totalTokens, 87)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), final)
  assert.equal(cp.info().status, 'completed')
  assert.equal(checkpointMeta(cp).complete, true)
})

test('poll 续取时每轮落盘；遇到页面错误抛真实错误并留下 interrupted 快照', async (t) => {
  const cp = new AnswerCheckpoint({ dir: checkpointDir(t), jobId: 'job-poll-save' })
  const b = new QwenAiBridge({ port: 65533 })
  const grown = ['第一段草稿', '第一段草稿，第二段在增长中 END2']
  const pageError = { code: 'SSE_TRANSPORT', requestId: 'req-poll-save', message: '网络连接中断，请检查网络后重试。' }
  let calls = 0
  b.readAnswer = async () => {
    calls++
    if (calls <= grown.length) return { count: 1, text: grown[calls - 1] }
    return { count: 1, text: '', error: pageError }
  }
  b.isGenerating = async () => true
  b.isStreamActive = () => false
  const t0 = Date.now()
  let caught = null
  await assert.rejects(
    () => b.poll({ jobId: cp.jobId, timeoutMs: 5000, pollMs: 3, settleMs: 80, checkpoint: cp }),
    (e) => { caught = e; return /错误码：SSE_TRANSPORT.*RequestId：req-poll-save/.test(e.message) }
  )
  assert.ok(Date.now() - t0 < 1500)
  assert.equal(calls, 3)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), grown[1])
  assert.equal(caught.checkpoint.savedChars, grown[1].length)
  assert.equal(cp.info().status, 'interrupted')
  assert.equal(cp.info().savedChars, grown[1].length)
  const meta = checkpointMeta(cp)
  assert.equal(meta.status, 'interrupted')
  assert.equal(meta.error.code, 'SSE_TRANSPORT')
  assert.equal(meta.error.requestId, 'req-poll-save')
  assert.equal(meta.chars, grown[1].length)
})

test('poll 等到页面空闲且全文稳定后把最终版本写为 completed 并保留 usage', async (t) => {
  const cp = new AnswerCheckpoint({ dir: checkpointDir(t), jobId: 'job-poll-complete' })
  const b = new QwenAiBridge({ port: 65533 })
  const final = '完整的最终答案 END。'
  b.readAnswer = async () => ({ count: 1, text: final })
  b.isGenerating = async () => false
  b.isStreamActive = () => false
  b.readUsage = async () => ({ inputTokens: 73, outputTokens: 14, totalTokens: 87, percent: 0.0087 })
  const r = await b.poll({ jobId: cp.jobId, timeoutMs: 1000, pollMs: 5, settleMs: 25, checkpoint: cp })
  assert.equal(r.status, 'completed')
  assert.equal(r.answer, final)
  assert.equal(r.truncated, false)
  assert.equal(r.usage.totalTokens, 87)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), final)
  const meta = checkpointMeta(cp)
  assert.equal(meta.status, 'completed')
  assert.equal(meta.complete, true)
  assert.equal(meta.chars, final.length)
  assert.equal(cp.info().savedChars, final.length)
})

test('readSavedText 读取真实落盘正文，缺失、不可读或只有空白时返回空串供 saved_path 回退', (t) => {
  const dir = checkpointDir(t)
  const cp = new AnswerCheckpoint({ dir, jobId: 'job-read-inline' })
  assert.equal(readSavedText(cp.path), '', '未落盘时没有可内联正文')
  cp.update('已写入正文\n第二行 END')
  assert.equal(readSavedText(cp.path), '已写入正文\n第二行 END')
  assert.equal(readSavedText(path.join(dir, 'missing.md')), '')
  const blank = path.join(dir, 'blank.md')
  fs.writeFileSync(blank, ' \n\t\n')
  assert.equal(readSavedText(blank), '')
  assert.equal(readSavedText(''), '')
  assert.equal(readSavedText(null), '')
})

test('快照输出字段只映射真实保存的进度，空路径不产生 saved_path', () => {
  assert.deepEqual(mapSavedFields(null), {})
  assert.deepEqual(mapSavedFields(undefined), {})
  assert.deepEqual(mapSavedFields({ saved_path: '', saved_chars: 12 }), {})
  assert.deepEqual(mapSavedFields({ saved_path: 'C:/snapshots/a.md', saved_chars: 12 }), { saved_path: 'C:/snapshots/a.md', saved_chars: 12 })
  assert.deepEqual(mapSavedFields({ saved_path: 'C:/snapshots/a.md', saved_chars: '42', save_error: 'ENOSPC' }), { saved_path: 'C:/snapshots/a.md', saved_chars: 42, save_error: 'ENOSPC' })
  assert.deepEqual(mapSavedFields({ save_error: 'EACCES' }), { save_error: 'EACCES' })
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  for (const key of ['saved_path', 'saved_chars', 'partial_output', 'save_error', 'error_code', 'request_id']) assert.ok(chat.output.schema.properties[key], '缺少输出字段 ' + key)
  assert.equal(chat.output.schema.properties.partial_output.type, 'string')
  assert.match(chat.description, /边生成边保存/)
  assert.match(chat.description, /原子更新任务自己的 Markdown 快照/)
  assert.match(chat.description, /SSE_TRANSPORT.*saved_path.*saved_chars/s)
  assert.match(chat.description, /快照全文内联在 partial_output 里/)
  assert.match(chat.description, /不要因为结果是 failed 就当成没有拿到任何正文/)
  assert.match(chat.description, /不要只发「继续」或原问题/)
})

test('渲染区分可恢复的部分快照、完整备份与写盘警告，不把警告说成已完整落盘', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const err = '千问 AI 平台生成失败：网络连接中断，请检查网络后重试。（错误码：SSE_TRANSPORT，RequestId：req-render）'
  const failed = chat.output.render({}, { ok: false, status: 'failed', error: err, saved_path: 'C:\\snapshots\\part.md', saved_chars: 1234, error_code: 'SSE_TRANSPORT', request_id: 'req-render' })[0].text
  assert.match(failed, /调用失败：.*SSE_TRANSPORT.*req-render/)
  assert.match(failed, /已保留部分输出：1234 字符，磁盘快照：C:\\snapshots\\part\.md/)
  assert.match(failed, /不是完整 answer，也不是上游确认截断/)
  assert.match(failed, /先读取 saved_path/)
  assert.match(failed, /不要只发「继续」/)
  assert.doesNotMatch(failed, /写入有警告/)
  assert.doesNotMatch(failed, /已落盘部分正文开始/, '没有内联正文时不能伪造内容块')

  const inlineBody = '- 布局：先顶栏后九宫格\n- 代码示例（故意停在代码块中间）：\n```cpp\nint x = 1;'
  const failedInline = chat.output.render({}, {
    ok: false, status: 'failed', error: err, saved_path: 'C:\\snapshots\\part.md', saved_chars: inlineBody.length,
    partial_output: inlineBody, partial_chars: inlineBody.length, error_code: 'SSE_TRANSPORT', request_id: 'req-render',
  })[0].text
  assert.match(failedInline, /调用失败：.*SSE_TRANSPORT.*req-render/)
  assert.match(failedInline, new RegExp('已保留部分输出：' + inlineBody.length + ' 字符'))
  assert.match(failedInline, /已落盘部分正文全文直接内联在下方/)
  assert.ok(failedInline.includes('----- 已落盘部分正文开始 -----\n' + inlineBody + '\n----- 已落盘部分正文结束 -----'), '内联正文必须原样、无省略地放在边界标记之间')
  assert.match(failedInline, /不是完整 answer，也不是上游确认截断/)
  assert.match(failedInline, /直接用上面内联的部分正文作为上下文/)
  assert.match(failedInline, /需要核对原文时才读取 saved_path/)
  assert.doesNotMatch(failedInline, /先读取 saved_path/, '已有内联正文时不再先要求读文件')
  assert.doesNotMatch(failedInline, /已保存为完整|完整 answer 已/)

  const failedWarn = chat.output.render({}, { ok: false, status: 'failed', error: err, saved_path: 'C:\\snapshots\\part.md', saved_chars: 1200, save_error: 'EPERM: state.json locked' })[0].text
  assert.match(failedWarn, /已保留部分输出：1200 字符/)
  assert.match(failedWarn, /写入有警告：EPERM: state\.json locked/)
  assert.match(failedWarn, /核对实际内容/)
  const failedNoDisk = chat.output.render({}, { ok: false, status: 'failed', error: err, save_error: 'EACCES: denied' })[0].text
  assert.match(failedNoDisk, /调用失败/)
  assert.match(failedNoDisk, /写入有警告：EACCES: denied/)
  assert.doesNotMatch(failedNoDisk, /已保留部分输出/)

  const gen = chat.output.render({}, { ok: true, status: 'generating', job_id: 'qwen-g', waited_ms: 300000, partial_chars: 2000, saved_path: 'C:\\snapshots\\live.md', saved_chars: 1800 })[0].text
  assert.match(gen, /仍在生成/)
  assert.match(gen, /已边输出边落盘：1800 字符 · C:\\snapshots\\live\.md/)
  assert.match(gen, /实时快照/)
  assert.doesNotMatch(gen, /写入有警告/)
  const genWarn = chat.output.render({}, { ok: true, status: 'generating', job_id: 'qwen-g', waited_ms: 300000, partial_chars: 2000, saved_path: 'C:\\snapshots\\live.md', saved_chars: 1800, save_error: 'EPERM: busy' })[0].text
  assert.match(genWarn, /已边输出边落盘：1800 字符/)
  assert.match(genWarn, /写入有警告：EPERM: busy/)
  assert.match(genWarn, /可能落后于当前正文/)

  const done = chat.output.render({}, { ok: true, status: 'completed', answer: '完整最终正文 END', seconds: 305, saved_path: 'C:\\snapshots\\full.md', saved_chars: 8 })[0].text
  assert.match(done, /完整最终正文 END/)
  assert.match(done, /完整回答已另存：C:\\snapshots\\full\.md（8 字符）/)
  assert.doesNotMatch(done, /未完整写入|写入失败/)
  const doneWarn = chat.output.render({}, { ok: true, status: 'completed', answer: '完整最终正文 END', seconds: 305, saved_path: 'C:\\snapshots\\partial.md', saved_chars: 5, save_error: 'EPERM: state.json locked' })[0].text
  assert.match(doneWarn, /完整最终正文 END/)
  assert.match(doneWarn, /磁盘快照未完整写入（EPERM: state\.json locked）/)
  assert.match(doneWarn, /本次返回的完整 answer 不受影响/)
  assert.doesNotMatch(doneWarn, /完整回答已另存/)
  const doneNoDisk = chat.output.render({}, { ok: true, status: 'completed', answer: '完整最终正文 END', seconds: 305, save_error: 'EACCES: denied' })[0].text
  assert.match(doneNoDisk, /磁盘快照写入失败：EACCES: denied/)
  assert.match(doneNoDisk, /完整最终正文 END/)
  assert.doesNotMatch(doneNoDisk, /完整回答已另存/)
})

test('generating 输出带出实时落盘路径与警告；写盘失败不当成已保存进度', async () => {
  const c = makeFakeCollector()
  c.stageExtra = { savedPath: 'C:/snapshots/qwen-progress.md', savedChars: 300, saveError: 'EPERM: metadata locked' }
  const { chat } = makeChatHost(c)
  const first = await chat.execute({ prompt: '请写很长的回答' }, {})
  assert.equal(first.ok, true)
  assert.equal(first.status, 'generating')
  assert.equal(first.partial_chars, 321)
  assert.equal(first.saved_path, 'C:/snapshots/qwen-progress.md')
  assert.equal(first.saved_chars, 300)
  assert.equal(first.save_error, 'EPERM: metadata locked')
  assert.equal('answer' in first, false)
  assert.equal('truncated' in first, false)
  const text = chat.output.render({}, first)[0].text
  assert.match(text, /已边输出边落盘：300 字符/)
  assert.match(text, /写入有警告：EPERM: metadata locked/)
  assert.match(text, /原任务仍以后台收集的最终完整 result 为准/)
})

test('generating 后的真实失败：返回错误码、RequestId、部分正文路径和最终落盘数，内联 partial_output，保留磁盘且可缓存', async (t) => {
  const dir = checkpointDir(t)
  const partial = '已经边生成边落盘的半截正文，含第一段和第二段。'
  const c = makeFakeCollector()
  c.stageExtra = (payload) => {
    const cp = new AnswerCheckpoint({ dir, jobId: payload.jobId })
    return { savedPath: cp.path, savedChars: partial.length }
  }
  const { chat } = makeChatHost(c, {}, { saveDir: dir })
  const first = await chat.execute({ prompt: '会断网的长回答' }, {})
  assert.equal(first.ok, true)
  assert.equal(first.status, 'generating')
  const id = first.job_id
  const cp = new AnswerCheckpoint({ dir, jobId: id })
  assert.equal(first.saved_path, cp.path)
  assert.equal(first.saved_chars, partial.length)
  assert.equal(cp.info().saved, false, '这里模拟冒烟替身：父进程的字段来自子进程上报，实际磁盘由下面的真实快照对象写入')
  cp.update(partial)
  const pageError = { code: 'SSE_TRANSPORT', requestId: 'req-host-final-failure', message: '网络连接中断，请检查网络后重试。' }
  const err = new Error(formatPageError(pageError))
  err.pageError = pageError
  cp.interrupt(err)
  c.finish(0, {
    type: 'result', jobId: id, ok: false, status: 'failed', error: err.message,
    saved_path: cp.path, saved_chars: partial.length,
    error_code: pageError.code, request_id: pageError.requestId,
  })
  const failed = await chat.execute({ job_id: id, timeout_ms: 1000 }, {})
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.job_id, id)
  assert.match(failed.error, /错误码：SSE_TRANSPORT.*RequestId：req-host-final-failure/)
  assert.equal(failed.error_code, 'SSE_TRANSPORT')
  assert.equal(failed.request_id, 'req-host-final-failure')
  assert.equal(failed.saved_path, cp.path)
  assert.equal(failed.saved_chars, partial.length)
  assert.equal(failed.partial_chars, partial.length)
  assert.equal(failed.partial_output, partial, '收集器失败事件没带内联正文时，父进程从 saved_path 读回已落盘原文')
  assert.equal('answer' in failed, false)
  assert.equal('truncated' in failed, false)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), partial, '失败不能删快照或覆盖正文')
  assert.equal(cp.info().status, 'interrupted')
  assert.equal(checkpointMeta(cp).error.requestId, 'req-host-final-failure')
  const rendered = chat.output.render({}, failed)[0].text
  assert.match(rendered, /调用失败：.*SSE_TRANSPORT/)
  assert.match(rendered, new RegExp('已保留部分输出：' + partial.length + ' 字符'))
  assert.ok(rendered.includes('----- 已落盘部分正文开始 -----\n' + partial + '\n----- 已落盘部分正文结束 -----'))
  assert.doesNotMatch(rendered, /先读取 saved_path/)
  const cached = await chat.execute({ job_id: id }, {})
  assert.deepEqual(cached, failed)
  assert.equal(c.calls.length, 1)
  assert.equal(c.kills.length, 0)
})

test('首次事件就是失败也保留 saved_path、错误码与 RequestId，并确实使用配置的快照目录', async (t) => {
  const dir = checkpointDir(t)
  const partial = '网络出错前只收到这一小段正文。'
  const ctx = fakeCtx()
  let seenPayload = null
  apply(ctx, { timeoutMs: 180000, saveDir: dir }, {
    getRuntime: () => ({ file: 'fake-node-not-spawned', env: {} }),
    runScript: async (_runtime, payload) => {
      seenPayload = payload
      const cp = new AnswerCheckpoint({ dir: payload.saveDir, jobId: payload.jobId })
      cp.update(partial)
      const pageError = { code: 'SSE_TRANSPORT', requestId: 'req-immediate-failed', message: '网络连接中断，请检查网络后重试。' }
      const err = new Error(formatPageError(pageError))
      err.pageError = pageError
      cp.interrupt(err)
      return {
        stage: 'result',
        result: {
          type: 'result', jobId: payload.jobId, ok: false, status: 'failed', error: err.message,
          saved_path: cp.path, saved_chars: partial.length, error_code: pageError.code, request_id: pageError.requestId,
        },
      }
    },
  })
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const r = await chat.execute({ prompt: '会立刻失败的问题' }, {})
  assert.equal(seenPayload.saveDir, dir, '子进程必须收到宿主最终配置的 saveDir')
  const cp = new AnswerCheckpoint({ dir, jobId: seenPayload.jobId })
  assert.equal(r.ok, false)
  assert.equal(r.status, 'failed')
  assert.equal(r.job_id, seenPayload.jobId)
  assert.match(r.error, /错误码：SSE_TRANSPORT.*RequestId：req-immediate-failed/)
  assert.equal(r.error_code, 'SSE_TRANSPORT')
  assert.equal(r.request_id, 'req-immediate-failed')
  assert.equal(r.saved_path, cp.path)
  assert.equal(r.saved_chars, partial.length)
  assert.equal(r.partial_chars, partial.length)
  assert.equal(r.partial_output, partial, '首次事件就是失败也同样内联已落盘的部分正文')
  assert.equal('answer' in r, false)
  assert.equal(fs.readFileSync(cp.path, 'utf8'), partial)
  assert.equal(checkpointMeta(cp).status, 'interrupted')
  assert.equal(checkpointMeta(cp).error.requestId, 'req-immediate-failed')
})

test('失败结果指向的快照不可读时省略 partial_output，保留 saved_path 并回退提示读盘', async (t) => {
  const dir = checkpointDir(t)
  const missing = path.join(dir, 'deleted-or-unreadable.md')
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  const first = await chat.execute({ prompt: '失败后快照不可读' }, {})
  const id = first.job_id
  c.finish(0, {
    type: 'result', jobId: id, ok: false, status: 'failed',
    error: '千问 AI 平台生成失败：网络连接中断（错误码：SSE_TRANSPORT，RequestId：req-unreadable）',
    saved_path: missing, saved_chars: 80, error_code: 'SSE_TRANSPORT', request_id: 'req-unreadable',
  })
  const failed = await chat.execute({ job_id: id }, {})
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.saved_path, missing)
  assert.equal(failed.saved_chars, 80)
  assert.equal(failed.partial_chars, 80)
  assert.equal('partial_output' in failed, false, '读不到磁盘文件时不能编造内联正文')
  assert.equal('answer' in failed, false)
  const rendered = chat.output.render({}, failed)[0].text
  assert.match(rendered, /调用失败：.*SSE_TRANSPORT.*req-unreadable/)
  assert.match(rendered, /已保留部分输出：80 字符/)
  assert.match(rendered, /先读取 saved_path/)
  assert.doesNotMatch(rendered, /已落盘部分正文开始/)
})

test('completed 输出保留最终快照备份路径并提示已另存，不混入 generating 或 truncated', async () => {
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  const first = await chat.execute({ prompt: '长问题' }, {})
  const id = first.job_id
  c.finish(0, { ...rawCompleted(id), saved_path: 'C:/snapshots/qwen-full.md', saved_chars: 19 })
  const done = await chat.execute({ job_id: id, timeout_ms: 1000 }, {})
  assert.equal(done.ok, true)
  assert.equal(done.status, 'completed')
  assert.equal(done.answer, '最终完整回答，收尾 END。')
  assert.equal(done.saved_path, 'C:/snapshots/qwen-full.md')
  assert.equal(done.saved_chars, 19)
  assert.equal('save_error' in done, false)
  assert.equal('truncated' in done, true)
  assert.equal(done.truncated, false)
  const rendered = chat.output.render({}, done)[0].text
  assert.match(rendered, /完整回答已另存：C:\/snapshots\/qwen-full\.md（19 字符）/)
  assert.match(rendered, /最终完整回答，收尾 END。/)
})

test('显式取消才删除该任务的磁盘快照；失败保留已在上一用例验证', async (t) => {
  const dir = checkpointDir(t)
  const c = makeFakeCollector()
  const { chat, stopped } = makeChatHost(c, {}, { saveDir: dir })
  const first = await chat.execute({ prompt: '写到一半将被取消' }, {})
  const id = first.job_id
  const cp = new AnswerCheckpoint({ dir, jobId: id })
  cp.update('已保存但用户明确不要的半截正文')
  assert.equal(fs.existsSync(cp.path), true)
  assert.equal(fs.existsSync(cp.statePath), true)
  const r = await chat.execute({ cancel_job_id: id }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'cancelled')
  assert.deepEqual(stopped, [id])
  assert.deepEqual(c.kills, [id])
  assert.equal(fs.existsSync(cp.path), false, '显式取消后正文快照应被删除')
  assert.equal(fs.existsSync(cp.statePath), false, '显式取消后状态元数据应被删除')
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('runScript 从真实子进程事件解析 saved_path/saved_chars/save_error，并继续收到保留快照的失败结果', async () => {
  const savedPath = 'C:/snapshots/job-saved-progress.md'
  const savedText = '失败前最后落盘的部分正文\n停在代码块中间'
  const payload = { jobId: 'job-saved-progress', prompt: '长问题', mode: 'handoff-failed-saved', savedPath, savedChars: 12345, saveError: 'EPERM: metadata locked', partialOutput: savedText, delayMs: 40 }
  const stage = await runScript({ file: process.execPath, env: process.env }, payload, { timeoutMs: 2000 }, COLLECTOR_FIXTURE)
  assert.equal(stage.stage, 'generating')
  assert.equal(stage.jobId, 'job-saved-progress')
  assert.equal(stage.savedPath, savedPath)
  assert.equal(stage.savedChars, 12345)
  assert.equal(stage.saveError, 'EPERM: metadata locked')
  assert.equal(stage.partialChars, 12345)
  assert.ok(stage.child && stage.child.killed === false)
  const final = await stage.done
  assert.equal(final.ok, false)
  assert.equal(final.status, 'failed')
  assert.equal(final.jobId, 'job-saved-progress')
  assert.match(final.error, /SSE_TRANSPORT.*RequestId：req-fixture/)
  assert.equal(final.saved_path, savedPath)
  assert.equal(final.saved_chars, 12345)
  assert.equal(final.partial_output, savedText, '子进程失败事件里的内联正文原样到达父进程')
  assert.equal(final.save_error, 'EPERM: metadata locked')
  assert.equal(final.error_code, 'SSE_TRANSPORT')
  assert.equal(final.request_id, 'req-fixture')
  assert.equal(final.type, undefined, 'result 的类型字段被剥离，字段内容不改')
})

test('runScript 把同一后台子进程后续 generating 进度写回已交出的 stage，并反映保存错误的恢复', async () => {
  const savedPath = 'C:/snapshots/job-live-progress.md'
  const payload = { jobId: 'job-live-progress', prompt: '长问题', mode: 'handoff-progress', savedPath, progressSavedChars: 155, progressError: 'EPERM: metadata busy', progress2Chars: 233, progress2DelayMs: 70, delayMs: 200 }
  const stage = await runScript({ file: process.execPath, env: process.env }, payload, { timeoutMs: 3000 }, COLLECTOR_FIXTURE)
  const waitFor = async (pred) => { const end = Date.now() + 2000; while (!pred()) { if (Date.now() > end) throw new Error('等待子进程后续进度超时'); await new Promise((r) => setTimeout(r, 2)) } }
  assert.equal(stage.stage, 'generating')
  assert.equal(stage.partialChars, 42)
  assert.equal(stage.savedPath, undefined)
  assert.equal(stage.saveError, undefined)
  await waitFor(() => stage.partialChars === 155)
  assert.equal(stage.savedPath, savedPath)
  assert.equal(stage.savedChars, 155)
  assert.equal(stage.saveError, 'EPERM: metadata busy')
  assert.equal(stage.child.killed, false, '更新进度不能杀仍在收集的子进程')
  await waitFor(() => stage.partialChars === 233)
  assert.equal(stage.savedChars, 233)
  assert.equal(stage.saveError, '', '后续落盘恢复后不能继续报旧的 save_error')
  assert.equal(stage.seconds, 306, '后续事件仍按时推进等待秒数')
  const final = await stage.done
  assert.equal(final.ok, true)
  assert.equal(final.jobId, 'job-live-progress')
  assert.match(final.answer, /END/)
  await new Promise((r) => setTimeout(r, 30))
})

test('续取未有终稿时返回实时 partial_chars 与 saved_chars；未完成时误发新 prompt 也返回最新进度', async () => {
  const savedPath = 'C:/snapshots/job-host-live-progress.md'
  let stageRef = null
  let spawns = 0
  const ctx = fakeCtx()
  apply(ctx, { timeoutMs: 180000 }, {
    getRuntime: () => ({ file: process.execPath, env: process.env }),
    runScript: async (runtime, payload, opts) => {
      spawns++
      const stage = await runScript(runtime, { ...payload, mode: 'handoff-progress', savedPath, progressDelayMs: 20, progressChars: 155, progressSavedChars: 144, delayMs: 800 }, opts, COLLECTOR_FIXTURE)
      stageRef = stage
      return stage
    },
    stopGenerating: async () => {},
  })
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const first = await chat.execute({ prompt: '会逐步增长的长回答' }, {})
  assert.equal(first.status, 'generating')
  assert.equal(first.partial_chars, 42)
  assert.equal('saved_path' in first, false)
  const waitFor = async (pred) => { const end = Date.now() + 2000; while (!pred()) { if (Date.now() > end) throw new Error('等待实时进度写回任务超时'); await new Promise((r) => setTimeout(r, 2)) } }
  await waitFor(() => stageRef?.partialChars === 155)
  const pending = await chat.execute({ job_id: first.job_id, timeout_ms: 180 }, {})
  assert.equal(pending.ok, true)
  assert.equal(pending.status, 'generating')
  assert.equal(pending.job_id, first.job_id)
  assert.equal(pending.partial_chars, 155, '续取不能停在首次 generating 的 42 字符')
  assert.equal(pending.saved_path, savedPath)
  assert.equal(pending.saved_chars, 144, '上报的是实际落盘字符数，不一定是可见字符数')
  assert.equal('answer' in pending, false)
  assert.equal('truncated' in pending, false)
  assert.ok(pending.waited_ms >= 100)
  const guarded = await chat.execute({ prompt: '继续' }, {})
  assert.equal(guarded.ok, true)
  assert.equal(guarded.status, 'generating')
  assert.equal(guarded.job_id, first.job_id, '仍在生成时新 prompt 不能另开任务')
  assert.equal(guarded.partial_chars, 155, '覆盖保护同样返回最新进度')
  assert.equal(guarded.saved_chars, 144)
  assert.equal(spawns, 1)
  const final = await stageRef.done
  assert.equal(final.ok, true)
  const done = await chat.execute({ job_id: first.job_id, timeout_ms: 1000 }, {})
  assert.equal(done.ok, true)
  assert.equal(done.status, 'completed')
  assert.match(done.answer, /END/)
})

test('tools/chat.mjs 首次预算到期后周期上报快照进度，并在 finally 清理定时器', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../tools/chat.mjs', import.meta.url)), 'utf8')
  assert.match(src, /let progressTimer = null\nlet progressSince = 0/)
  assert.match(src, /progressTimer = setInterval\(\(\) => \{/)
  assert.match(src, /partialChars: info\.chars/)
  assert.match(src, /savedFields\(info\)/)
  assert.match(src, /\}, 1000\)/)
  assert.match(src, /progressTimer\.unref\?\.\(\)/)
  assert.match(src, /if \(progressTimer\) \{ clearInterval\(progressTimer\); progressTimer = null \}/)
  assert.ok(src.indexOf('progressTimer = setInterval') < src.lastIndexOf('} finally {'))
})

test('真实 tools/chat.mjs 失败分支能上报 checkpoint 字段：savedFields 在 try 外定义，不抛 ReferenceError', (t) => {
  // 真实 SSE_TRANSPORT 验证发现了假收集器覆盖不到的崩溃：savedFields 曾定义在 try 内，catch 引用它直接抛 ReferenceError，
  // 宿主只能拿到 Node 堆栈，真实的错误码、RequestId、已保存正文路径全都丢了。这里必须执行真正 CLI，而不是夹具。
  const dir = checkpointDir(t)
  const script = fileURLToPath(new URL('../tools/chat.mjs', import.meta.url))
  const payload = { jobId: 'job-real-cli-failure', prompt: '测试真实失败分支', cdpPort: 1, profileDir: path.join(dir, 'profile'), saveDir: dir, autoLaunch: false, appMode: false, timeoutMs: 500 }
  const run = spawnSync(process.execPath, [script, '--stdin-stream-json'], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 8000, windowsHide: true })
  assert.equal(run.status, 1, '收集进程应以失败退出码结束，而不是异常崩溃')
  assert.equal(run.signal, null)
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean)
  assert.equal(lines.length, 1, '应输出一条结构化 result，而不是让异常堆栈落到 stderr')
  const r = JSON.parse(lines[0])
  assert.equal(r.type, 'result')
  assert.equal(r.jobId, payload.jobId)
  assert.equal(r.ok, false)
  assert.equal(r.status, 'failed')
  assert.match(r.error, /千问 AI 平台没有以调试模式运行（127\.0\.0\.1:1 无响应）/)
  assert.doesNotMatch(r.error + run.stderr, /ReferenceError|savedFields is not defined/)
  const src = fs.readFileSync(script, 'utf8')
  const def = src.indexOf('function savedFields(info)')
  const tryAt = src.indexOf('\ntry {')
  const catchAt = src.indexOf('\n} catch (e) {')
  assert.ok(def > 0 && def < tryAt && tryAt < catchAt, 'savedFields 必须定义在 try 外，成功和 catch 共用同一函数')
})


test('runScript 在没有 generating 阶段时直接收到带快照的失败结果也不丢字段', async () => {
  const savedPath = 'C:/snapshots/qwen-immediate.md'
  const payload = { jobId: 'job-fail-immediate', prompt: '短问题', mode: 'failed-immediate', savedPath, savedChars: 512 }
  const r = await runScript({ file: process.execPath, env: process.env }, payload, { timeoutMs: 2000 }, COLLECTOR_FIXTURE)
  assert.equal(r.stage, 'result')
  assert.equal(r.result.ok, false)
  assert.equal(r.result.status, 'failed')
  assert.equal(r.result.jobId, 'job-fail-immediate')
  assert.match(r.result.error, /SSE_TRANSPORT.*req-fixture/)
  assert.equal(r.result.saved_path, savedPath)
  assert.equal(r.result.saved_chars, 512)
  assert.equal(r.result.error_code, 'SSE_TRANSPORT')
  assert.equal(r.result.request_id, 'req-fixture')
})
