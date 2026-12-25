import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { apply, resolveConfig, mapQuota, mapHeartbeat, runScript } from '../lib/index.js'
import { QwenAiBridge, parseQuotaFromResponse, parseQuotaNotice, bridgeError } from '../lib/bridge.mjs'

function fakeCtx() {
  const tools = []
  return { tools: { register: (t) => { tools.push(t); return () => {} } }, registered: tools }
}
const sleepTick = () => new Promise((r) => setImmediate(r))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- 访客额度解析与只读捕获 ----------

const QUOTA_JSON = JSON.stringify({ code: '200', data: { DataV2: { data: { data: { xUmidNumber: 16, limit: 20, other: 'ignored' } } } } })

test('parseQuotaFromResponse：从真实层级取 used/limit/remaining，已用0是新访客满额，达到limit才是耗尽', () => {
  assert.deepEqual(parseQuotaFromResponse(QUOTA_JSON), { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' })
  assert.deepEqual(parseQuotaFromResponse(QUOTA_JSON.replace('"xUmidNumber":16', '"xUmidNumber":0')), { used: 0, limit: 20, remaining: 20, exhausted: false, source: 'page_network' })
  assert.deepEqual(parseQuotaFromResponse(QUOTA_JSON.replace('"xUmidNumber":16', '"xUmidNumber":20')), { used: 20, limit: 20, remaining: 0, exhausted: true, source: 'page_network' })
  assert.equal(parseQuotaFromResponse('{"data":{"used":3}}'), null)
  assert.equal(parseQuotaFromResponse('not json'), null)
  assert.equal(parseQuotaFromResponse('{"code":401}'), null)
  // 不把别的接口的 token 用量错当访客次数
  assert.equal(parseQuotaFromResponse('{"usage":{"total_tokens":100,"limit":20}}'), null)
})

test('parseQuotaNotice：低额度提示给出 remaining，耗尽提示优先判 exhausted；无关文字不误报', () => {
  assert.deepEqual(parseQuotaNotice('您的访客体验次数仅剩 4 次。为避免影响使用，请登录后继续体验。\n前往登录'), { remaining: 4, exhausted: false, source: 'page_notice' })
  assert.deepEqual(parseQuotaNotice('您的访客体验次数已用完，请登录后继续'), { remaining: 0, exhausted: true, source: 'page_notice' })
  assert.deepEqual(parseQuotaNotice('访客体验次数已用完，登录即可继续'), { remaining: 0, exhausted: true, source: 'page_notice' })
  assert.equal(parseQuotaNotice('登录可领取 100 万 tokens 免费推理额度'), null)
  assert.equal(parseQuotaNotice(''), null)
})

test('mapQuota / mapHeartbeat：输出只保留已知白名单字段，未知不当0，heartbeat不含隐藏思考', () => {
  assert.deepEqual(mapQuota({ used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network', capturedAt: 123, secret: 'drop' }), { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' })
  assert.deepEqual(mapQuota({ used: 1, limit: 20 }), { used: 1, limit: 20, remaining: 19, exhausted: false })
  assert.deepEqual(mapQuota({ remaining: 4, source: 'page_notice' }), { remaining: 4, exhausted: false, source: 'page_notice' })
  assert.equal(mapQuota(null), undefined)
  assert.equal(mapQuota({ remaining: 'unknown' }), undefined)
  assert.deepEqual(mapHeartbeat({ phase: 'awaiting-output', streamActive: true, sseBytes: 512.4, idleMs: 17.8, hiddenText: '绝不能泄漏' }), { phase: 'awaiting-output', stream_active: true, sse_bytes: 512, idle_ms: 18 })
  assert.deepEqual(mapHeartbeat({ phase: 'evil', idleMs: null }), { phase: 'unknown' })
  assert.equal(mapHeartbeat(null), undefined)
})

test('_onUsageEvent 只从页面 getXUmidNumber 的真实业务响应捕获额度；非配额接口/预检/失败不产生假额度', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  const calls = []
  b.session = { send: async (method, params) => { calls.push([method, params]); if (method === 'Network.getResponseBody') return { body: QUOTA_JSON }; return {} } }
  const url = 'https://cn-beijing-cs-data.qianwenai.com/data/api.json'
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'notQuota', request: { url, method: 'POST', postData: 'product=sfm_bailian&action=BroadScopeAspnGateway&params=%7B%22Api%22%3A%22someOtherApi%22%7D' } } })
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'preflightQuota', request: { url, method: 'GET', postData: 'getXUmidNumber' } } })
  await b._onUsageEvent({ method: 'Network.loadingFinished', params: { requestId: 'notQuota' } })
  assert.deepEqual(calls, [])
  assert.equal(b.readQuota(), null)

  const postData = 'product=sfm_bailian&action=BroadScopeAspnGateway&params=%7B%22Api%22%3A%22zeldaEasy.cornerstoneStreamGateway.streamGatewayConsoleService.getXUmidNumber%22%7D'
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'q1', request: { url, method: 'POST', postData } } })
  assert.equal(b._quotaReqIds.has('q1'), true)
  await b._onUsageEvent({ method: 'Network.loadingFinished', params: { requestId: 'q1' } })
  assert.deepEqual(calls, [['Network.getResponseBody', { requestId: 'q1' }]])
  assert.deepEqual(mapQuota(b.readQuota()), { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' })
  assert.equal(b.isQuotaExhausted(), false)

  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'q2', request: { url, method: 'POST', postData } } })
  await b._onUsageEvent({ method: 'Network.loadingFailed', params: { requestId: 'q2', errorText: 'net::ERR_CONNECTION_RESET' } })
  assert.equal(b._quotaReqIds.has('q2'), false)
  assert.equal(b.readQuota().used, 16, '失败的新请求不能清空上一次成功捕获的已知额度')
})

function quotaServer(state, maxAgeMs = 0) {
  const b = new QwenAiBridge({ port: 65533, autoThinking: false })
  b.readPageState = async () => {
    if (state.notice) { b._quotaNotice = { ...parseQuotaNotice(state.notice), observedAt: Date.now() - maxAgeMs } }
    else b._quotaNotice = null
    return { available: true, composerVisible: true, editable: state.editable !== false, body: state.busy ? 'busy' : 'ok' }
  }
  return b
}

test('readQuota：网络 used/limit 与页面实时剩余可校正；新提示更新时覆盖旧响应但不改公共字段形状', async () => {
  const b = quotaServer({ notice: '您的访客体验次数仅剩 4 次。' })
  b._quotaLast = { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network', capturedAt: Date.now() - 1000 }
  assert.deepEqual(mapQuota(await b.refreshQuota()), { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network+page_notice' })
  b.readPageState = async () => { b._quotaNotice = { ...parseQuotaNotice('您的访客体验次数仅剩 3 次。'), observedAt: Date.now() + 200000 }; return { available: true } }
  const q = await b.refreshQuota()
  assert.equal(q.source, 'page_network+page_notice')
  assert.deepEqual(mapQuota(q), { used: 17, limit: 20, remaining: 3, exhausted: false, source: 'page_network+page_notice' })
})

// ---------- 网络心跳与传输失败 ----------

test('_onUsageEvent 记录回答流字节/静默时间；resetUsage 清本轮心跳但保留访客额度', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.session = { send: async (method) => { if (method === 'Network.getResponseBody') return { body: 'data: {"usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7}}' }; return {} } }
  b._quotaLast = { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network', capturedAt: 123 }
  const url = 'https://cs-stream.qianwenai.com/sse/console4Json/abc'
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'r1', request: { url, method: 'POST' } } })
  let hb = b.readHeartbeat({ visibleChars: 0 })
  assert.equal(hb.phase, 'awaiting-output')
  assert.equal(hb.streamActive, true)
  assert.equal(hb.sseBytes, 0)
  assert.ok(Number.isFinite(hb.idleMs))
  await b._onUsageEvent({ method: 'Network.dataReceived', params: { requestId: 'r1', dataLength: 700 } })
  await b._onUsageEvent({ method: 'Network.dataReceived', params: { requestId: 'other', dataLength: 9999 } })
  const writing = mapHeartbeat(b.readHeartbeat({ visibleChars: 12 }))
  assert.equal(writing.phase, 'writing')
  assert.equal(writing.stream_active, true)
  assert.equal(writing.sse_bytes, 700)
  assert.ok(writing.idle_ms >= 0 && writing.idle_ms < 500, 'idle_ms应是最近活动到现在的非负毫秒数')
  await b._onUsageEvent({ method: 'Network.responseReceived', params: { requestId: 'r1', response: { status: 200 } } })
  await b._onUsageEvent({ method: 'Network.loadingFinished', params: { requestId: 'r1' } })
  const finishing = mapHeartbeat(b.readHeartbeat({ visibleChars: 12 }))
  assert.equal(finishing.phase, 'finalizing')
  assert.equal(finishing.stream_active, false)
  assert.equal(finishing.sse_bytes, 700)
  assert.ok(finishing.idle_ms >= 0 && finishing.idle_ms < 500)
  await b.resetUsage()
  assert.equal(await b.readUsage(), null)
  const reset = b.readHeartbeat({ visibleChars: 0 })
  assert.equal(reset.phase, 'unknown')
  assert.equal(reset.sseBytes, 0)
  assert.deepEqual(mapQuota(b.readQuota()), { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' })
})

test('_onUsageEvent 非主动取消的流失败可立即生成代码化错误；ERR_ABORTED 取消不算平台故障', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.session = { send: async () => ({}) }
  const url = 'https://cs-stream.qianwenai.com/sse/console4Json/abc'
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'r1', request: { url, method: 'POST' } } })
  await b._onUsageEvent({ method: 'Network.loadingFailed', params: { requestId: 'r1', errorText: 'net::ERR_ABORTED', canceled: true } })
  assert.equal(b._lastStreamFailure, null)
  assert.equal(b.isStreamActive(), false)
  await b._onUsageEvent({ method: 'Network.requestWillBeSent', params: { requestId: 'r2', request: { url, method: 'POST' } } })
  await b._onUsageEvent({ method: 'Network.dataReceived', params: { requestId: 'r2', dataLength: 64 } })
  b._lastStreamFailure = null // 新流已清掉旧失败
  await b._onUsageEvent({ method: 'Network.loadingFailed', params: { requestId: 'r2', errorText: 'net::ERR_CONNECTION_RESET' } })
  assert.equal(b.isStreamActive(), false)
  assert.equal(b._lastStreamFailure.errorText, 'net::ERR_CONNECTION_RESET')
  const failed = mapHeartbeat(b.readHeartbeat({ visibleChars: 0 }))
  assert.equal(failed.phase, 'network-error')
  assert.equal(failed.stream_active, false)
  assert.equal(failed.sse_bytes, 64)
  assert.ok(failed.idle_ms >= 0 && failed.idle_ms < 500)
  const e = b.streamFailureError()
  assert.equal(e.code, 'CDP_STREAM_FAILED')
  assert.match(e.message, /net::ERR_CONNECTION_RESET/)
})

test('waitAnswer：页面已报 SSE_TRANSPORT 仍优先给真实页面错误；只有CDP失败无气泡时宽限后抛 CDP_STREAM_FAILED，不干等预算', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  b.readAnswer = async () => ({ count: 1, text: '', error: { code: 'SSE_TRANSPORT', requestId: 'rid-1', message: '网络连接中断' } })
  b.isGenerating = async () => false
  b.isStreamActive = () => false
  b._lastStreamFailure = { errorText: 'net::ERR_CONNECTION_RESET', requestId: 'r1', detectedAt: Date.now() - 5000 }
  await assert.rejects(() => b.waitAnswer({ timeoutMs: 5000, pollMs: 5 }), (e) => e.code === undefined && /错误码：SSE_TRANSPORT.*rid-1/.test(e.message))

  b.readAnswer = async () => ({ count: 0, text: '' })
  b.isGenerating = async () => true
  b._lastStreamFailure = { errorText: 'net::ERR_CONNECTION_RESET', requestId: 'r2', detectedAt: Date.now() - 5000 }
  const t0 = Date.now()
  await assert.rejects(() => b.waitAnswer({ timeoutMs: 10000, pollMs: 5 }), (e) => e.code === 'CDP_STREAM_FAILED' && /传输层失败/.test(e.message))
  assert.ok(Date.now() - t0 < 1000, '应远早于 10s 等待预算失败')
})

// ---------- 深度思考逐次控制 ----------

test('setThinking 复读：已是目标状态不点击；点击后变为目标才报 clicked-on/off；没变则 unverified，不再假称成功', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  let cur = true
  let clicks = 0
  b.thinkingOn = async () => cur
  b.session = { evaluate: async () => { clicks++; cur = !cur; return true } }
  assert.equal(await b.setThinking(true), 'already-on')
  assert.equal(clicks, 0)
  assert.equal(await b.setThinking(false), 'clicked-off')
  assert.equal(cur, false)
  assert.equal(clicks, 1)
  assert.equal(await b.setThinking(false), 'already-off')
  b.thinkingOn = async () => null
  assert.equal(await b.setThinking(true), 'no-button')

  const stuck = new QwenAiBridge({ port: 65533 })
  stuck.thinkingOn = async () => false
  stuck.session = { evaluate: async () => true }
  const t0 = Date.now()
  assert.equal(await stuck.setThinking(true), 'unverified-on')
  assert.ok(Date.now() - t0 >= 1300, '至少经过两次延迟复读才判未确认')
})

test('ask 按调用 thinking：显式 true/false 覆盖实例默认配置，完成结果保留 requested 与实际复核状态', async () => {
  for (const [baseDefault, requested, expectedStart] of [[false, true, 'already-on'], [true, false, 'already-off'], [false, false, 'already-off'], [true, true, 'already-on']]) {
    const b = new QwenAiBridge({ port: 65533, autoThinking: baseDefault })
    const seen = []
    b.newChat = async () => true
    b.clearComposer = async () => { seen.push('clear') }
    b.setThinking = async (on) => { seen.push(['thinking', on]); return on ? expectedStart : expectedStart }
    b.type = async () => { seen.push('type') }
    b.resetUsage = async () => {}
    b.submit = async () => { seen.push('submit') }
    b.waitAnswer = async () => ({ status: 'completed', text: 'OK', truncated: false })
    b.readUsage = async () => null
    b.refreshQuota = async () => ({ used: 3, limit: 20, remaining: 17, exhausted: false, source: 'page_network' })
    b.isGenerating = async () => false
    b.readAnswer = async () => ({ count: 0, text: '' })
    const r = await b.ask({ prompt: 'test', thinking: requested })
    assert.ok(seen.some((x) => Array.isArray(x) && x[0] === 'thinking' && x[1] === requested), '应按本次请求设置思考开关')
    assert.equal(r.thinkingRequested, requested)
    assert.equal(r.thinking, expectedStart)
    assert.equal(r.quota.remaining, 17)
    assert.equal(r.status, 'completed')
  }
})

// ---------- 显式会话与就绪门禁 ----------

function stubSendable(b) {
  const seen = { clear: 0, type: 0, submit: 0, think: [] }
  b.newChat = async () => { throw new Error('不该导航') }
  b.clearComposer = async () => { seen.clear++ }
  b.setThinking = async (on) => { seen.think.push(on); return on ? 'clicked-on' : 'clicked-off' }
  b.type = async () => { seen.type++ }
  b.resetUsage = async () => {}
  b.submit = async () => { seen.submit++ }
  b.readUsage = async () => null
  b.waitAnswer = async () => ({ status: 'completed', text: '同一会话的新回答', truncated: false })
  b.refreshQuota = async () => null
  return seen
}

test('ask session=continue（newChat=false）：健康且有上一轮回答时原地提交，不导航不清页面历史', async () => {
  const b = new QwenAiBridge({ port: 65533, autoThinking: false })
  const seen = stubSendable(b)
  let nav = 0
  b.newChat = async () => { nav++; return true }
  let ready = 0
  b.assertReadyForInput = async () => { ready++; return { editable: true, busy: false } }
  b.isStreamActive = () => false
  b.readAnswer = async () => ({ count: 1, text: '上一轮已完成的回答' })
  b.refreshQuota = async () => ({ remaining: 4, exhausted: false, source: 'page_notice' })
  const r = await b.ask({ prompt: '沿用刚才讨论，只把结论再压缩', newChat: false, thinking: false })
  assert.equal(r.status, 'completed')
  assert.equal(r.answer, '同一会话的新回答')
  assert.equal(nav, 0)
  assert.equal(ready, 1)
  assert.equal(seen.clear, 1)
  assert.equal(seen.type, 1)
  assert.equal(seen.submit, 1)
  assert.deepEqual(seen.think, [false])
  assert.equal(r.thinking, 'clicked-off')
  assert.equal(r.quota.remaining, 4)
})

test('ask session=continue：空会话会拒绝且不刷新，不偷偷假装有上下文', async () => {
  const b = new QwenAiBridge({ port: 65533, autoThinking: false })
  const seen = stubSendable(b)
  let ready = 0
  b.assertReadyForInput = async () => { ready++; return { editable: true, busy: false } }
  b.isStreamActive = () => false
  b.readAnswer = async () => ({ count: 0, text: '' })
  await assert.rejects(() => b.ask({ prompt: '继续刚才的', newChat: false }), (e) => e.code === 'NO_ACTIVE_CONVERSATION' && /session=fresh/.test(e.message))
  assert.equal(ready, 1)
  assert.deepEqual(seen, { clear: 0, type: 0, submit: 0, think: [] })
})

test('ask session=continue：上轮页面仍是错误气泡/生成在途时拒绝，提示用 fresh 带已保存片段；不点击发送', async () => {
  const b = new QwenAiBridge({ port: 65533, autoThinking: false })
  const seen = stubSendable(b)
  b.assertReadyForInput = async () => ({ editable: true, busy: false })
  b.isStreamActive = () => false
  let errAnswer = { count: 1, text: '', error: { code: 'SSE_TRANSPORT', requestId: 'rid-fail', message: '网络连接中断' } }
  b.readAnswer = async () => errAnswer
  await assert.rejects(() => b.ask({ prompt: '接着写', newChat: false }), (e) => e.code === 'PAGE_ERROR_STATE' && e.pageError?.code === 'SSE_TRANSPORT' && /session=fresh/.test(e.message))
  assert.deepEqual(seen, { clear: 0, type: 0, submit: 0, think: [] })

  const c = new QwenAiBridge({ port: 65533, autoThinking: false })
  const seenC = stubSendable(c)
  c.assertReadyForInput = async () => ({ editable: true, busy: true })
  c.isStreamActive = () => true
  c.readAnswer = async () => ({ count: 0, text: '' })
  await assert.rejects(() => c.ask({ prompt: '再补一段', newChat: false }), (e) => e instanceof Error)
  assert.deepEqual(seenC, { clear: 0, type: 0, submit: 0, think: [] })
})

test('assertReadyForInput：健康可编辑返回状态；额度耗尽专属错误、只读、初始化未完、生成中分别可判定', async () => {
  const base = { available: true, composerVisible: true, editable: true, loading: false, modelReady: true, thinkingAvailable: true, sendVisible: true, busy: false, contentEditable: 'true', ariaReadonly: 'false', inputChars: 0 }
  const b = new QwenAiBridge({ port: 65533 })
  b.readPageState = async () => ({ ...base })
  assert.equal((await b.assertReadyForInput()).editable, true)

  const ro = new QwenAiBridge({ port: 65533 })
  ro._quotaNotice = { remaining: 0, exhausted: true, source: 'page_notice' }
  ro._quotaLast = { used: 20, limit: 20, remaining: 0, exhausted: true, source: 'page_network' }
  ro.readPageState = async () => ({ ...base, editable: false, contentEditable: 'false', ariaReadonly: 'true', quotaNotice: { remaining: 0, exhausted: true } })
  await assert.rejects(() => ro.assertReadyForInput(), (e) => e.code === 'VISITOR_QUOTA_EXHAUSTED' && /已用 20 \/ 20/.test(e.message) && e.quota.remaining === 0)

  const plain = new QwenAiBridge({ port: 65533 })
  plain.readPageState = async () => ({ ...base, editable: false, contentEditable: 'false', ariaReadonly: 'true' })
  await assert.rejects(() => plain.assertReadyForInput(), (e) => e.code === 'COMPOSER_READONLY' && /contenteditable=false/.test(e.message))

  for (const patch of [{ available: false, composerVisible: false }, { loading: true }, { modelReady: false }, { thinkingAvailable: false }, { sendAvailable: false, sendVisible: false }]) {
    const x = new QwenAiBridge({ port: 65533 })
    x.readPageState = async () => ({ ...base, ...patch })
    await assert.rejects(() => x.assertReadyForInput(), (e) => e.code === 'PAGE_NOT_READY')
  }
  const busy = new QwenAiBridge({ port: 65533 })
  busy.readPageState = async () => ({ ...base, busy: true })
  await assert.rejects(() => busy.assertReadyForInput(), (e) => e.code === 'PAGE_BUSY')
})

test('ask fresh：只读页面在导航完成后由 newChat 直接抛 COMPOSER_READONLY，不进入清空/注入/提交', async () => {
  const b = new QwenAiBridge({ port: 65533, autoThinking: false })
  let touched = 0
  b.isGenerating = async () => false
  b.newChat = async () => { throw bridgeError('COMPOSER_READONLY', '输入框不可编辑') }
  b.clearComposer = async () => { touched++ }
  b.type = async () => { touched++ }
  b.submit = async () => { touched++ }
  await assert.rejects(() => b.ask({ prompt: 'hello' }), (e) => e.code === 'COMPOSER_READONLY')
  assert.equal(touched, 0)
})

test('newChat 增强就绪：先 bringToFront 再导航；等模型/思考/发送按钮齐全且非初始化中才 true；只读或额度耗尽立即给出代码', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  const calls = []
  b.session = { send: async (method) => { calls.push(method); return {} } }
  b.currentUrl = async () => 'https://platform.qianwenai.com/try-ai/chat?models=qwen4-max'
  let polls = 0
  const ready = { available: true, composerVisible: true, editable: true, loading: false, modelReady: true, thinkingAvailable: true, sendVisible: true, busy: false, contentEditable: 'true', ariaReadonly: 'false' }
  b.readPageState = async () => { polls++; return polls === 1 ? { ...ready, loading: true } : ready }
  const t0 = Date.now()
  assert.equal(await b.newChat({ timeoutMs: 6000 }), true)
  assert.ok(polls >= 2, '第一次仍在初始化必须继续等，不能看见输入框就返回')
  assert.ok(calls.length >= 2)
  assert.equal(calls[0], 'Page.bringToFront')
  assert.equal(calls[1], 'Page.navigate')
  assert.ok(Date.now() - t0 >= 800)

  const ro = new QwenAiBridge({ port: 65533 })
  ro.session = { send: async () => ({}) }
  ro.currentUrl = async () => 'https://platform.qianwenai.com/try-ai/chat'
  ro.readPageState = async () => ({ ...ready, editable: false, contentEditable: 'false', ariaReadonly: 'true' })
  await assert.rejects(() => ro.newChat({ timeoutMs: 6000 }), (e) => e.code === 'COMPOSER_READONLY')

  const ex = new QwenAiBridge({ port: 65533 })
  ex.session = { send: async () => ({}) }
  ex.currentUrl = async () => 'https://platform.qianwenai.com/try-ai/chat'
  ex.readPageState = async () => ({ ...ready, editable: false, quotaNotice: { remaining: 0, exhausted: true, source: 'page_notice' } })
  await assert.rejects(() => ex.newChat({ timeoutMs: 6000 }), (e) => e.code === 'VISITOR_QUOTA_EXHAUSTED' && /体验次数已用完/.test(e.message))
})

test('submit 预检：耗尽、只读、空输入、生成中、禁用按钮各有专属错误码，全部在点击前拒绝', async () => {
  const base = { available: true, composerVisible: true, editable: true, loading: false, modelReady: true, thinkingAvailable: true, sendVisible: true, busy: false, inputChars: 5, contentEditable: 'true', ariaReadonly: 'false' }
  async function attempt(patch, fn, options = {}) {
    const b = new QwenAiBridge({ port: 65533 })
    b._quotaNotice = options.notice || null
    b._quotaLast = options.last || null
    let clicked = 0
    b.readPageState = async () => ({ ...base, ...patch })
    b.session = { evaluate: async () => { clicked++; return options.btn ?? { x: 1, y: 2, disabled: true } }, send: async () => { clicked++; return {} } }
    await assert.rejects(() => b.submit(), fn)
    return clicked
  }
  assert.equal(await attempt({ quotaNotice: { remaining: 0, exhausted: true } }, (e) => e.code === 'VISITOR_QUOTA_EXHAUSTED'), 0)
  assert.equal(await attempt({ editable: false, contentEditable: 'false', ariaReadonly: 'true' }, (e) => e.code === 'COMPOSER_READONLY' && /没有点击发送/.test(e.message)), 0)
  assert.equal(await attempt({ inputChars: 0 }, (e) => e.code === 'COMPOSER_EMPTY'), 0)
  assert.equal(await attempt({ busy: true }, (e) => e.code === 'PAGE_BUSY'), 0)
  assert.equal(await attempt({ loading: true }, (e) => e.code === 'PAGE_NOT_READY'), 0)
  assert.equal(await attempt({}, (e) => e.code === 'SEND_DISABLED' && /输入框已有文字/.test(e.message), { btn: { x: 1, y: 2, disabled: true } }), 1, '只会做读取按钮的那次 evaluate，不会 click')
  assert.equal(await attempt({}, (e) => e.code === 'SEND_DISABLED', { btn: { x: 1, y: 2, disabled: true }, last: { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' } }), 1)
})
