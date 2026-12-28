import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { apply, resolveConfig, mapQuota, mapHeartbeat, runScript } from '../lib/index.js'
import { QwenAiBridge, parseQuotaFromResponse, parseQuotaNotice, bridgeError, chromeLaunchArgs } from '../lib/bridge.mjs'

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
  assert.deepEqual(mapHeartbeat({ phase: 'awaiting-output', streamActive: true, sseBytes: 512, idleMs: 17, thinkingBytes: 4096, thinkingIdleMs: 73124, thoughtText: '绝不能泄漏' }), { phase: 'awaiting-output', stream_active: true, sse_bytes: 512, idle_ms: 17, thinking_bytes: 4096, thinking_idle_ms: 73124 })
  assert.deepEqual(mapHeartbeat({ phase: 'evil', idleMs: null }), { phase: 'unknown' })
  assert.equal(mapHeartbeat(null), undefined)
})

test('readAnswer 只把思考区 UTF-8 字节计数带出页面，不返回任何思考正文或未知字段', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  let expression = ''
  b.session = { evaluate: async (code) => { expression = code; return JSON.stringify({ count: 1, text: '最终正文', diagnostic: '', thinkingObserved: true, thinkingBytes: 12345, thinkingText: '绝不能带出的思考正文', thought: 'secret' }) } }
  const snap = await b.readAnswer()
  assert.deepEqual(Object.keys(snap).sort(), ['count', 'text', 'thinkingBytes', 'thinkingObserved'])
  assert.equal(snap.thinkingBytes, 12345)
  assert.equal(snap.thinkingObserved, true)
  assert.equal(snap.text, '最终正文')
  assert.doesNotMatch(JSON.stringify(snap), /绝不能带出|secret/)
  assert.match(expression, /\.ant-accordion-group \.x-markdown, \.ant-accordion-group \.ant-markdown/)
  assert.match(expression, /const encoder = new TextEncoder\(\)/, '字节数必须在页面内计算')
  assert.match(expression, /encoder\.encode\(el\.innerText \|\| ''\)\.length/, '只把编码后的长度相加为整数')
  assert.doesNotMatch(expression.slice(expression.lastIndexOf('return JSON.stringify')), /innerText:.*thinking|thinkingText:/, '返回 JSON 不包含思考文本字段')
  b.session = { evaluate: async () => JSON.stringify({ count: 2, text: '仅正文', diagnostic: '', thinkingObserved: false, thinkingBytes: 999 }) }
  const plain = await b.readAnswer()
  assert.equal('thinkingObserved' in plain, false)
  assert.equal('thinkingBytes' in plain, false, '未观测到思考区时不能伪造 0 或沿用旧数')
})

test('思考字节遥测：只增不减，idle 仅随峰值增长重置；正文被折叠/缩短不算新进展，reset 清零', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  assert.equal('thinkingBytes' in b.readHeartbeat({ now: 1000 }), false)
  b._observeThinking({ thinkingObserved: false, thinkingBytes: 999, thinkingText: 'secret' }, 1000)
  assert.equal('thinkingBytes' in b.readHeartbeat({ now: 2000 }), false)
  b._observeThinking({ thinkingObserved: true, thinkingBytes: 0, thinkingText: 'secret' }, 1000)
  assert.deepEqual(mapHeartbeat(b.readHeartbeat({ now: 4000 })), { phase: 'unknown', stream_active: false, sse_bytes: 0, thinking_bytes: 0, thinking_idle_ms: 3000 })
  b._observeThinking({ thinkingObserved: true, thinkingBytes: 128 }, 5000)
  let hb = b.readHeartbeat({ now: 5200 })
  assert.equal(hb.thinkingBytes, 128)
  assert.equal(hb.thinkingIdleMs, 200)
  assert.doesNotMatch(JSON.stringify(hb), /secret/)
  b._observeThinking({ thinkingObserved: true, thinkingBytes: 128.9 }, 8000)
  assert.equal(b.readHeartbeat({ now: 8500 }).thinkingIdleMs, 3500, '向下取整后计数未变不能刷新 idle，不能因浮点余量误报增长')
  assert.equal(b.readHeartbeat({ now: 8500 }).thinkingBytes, 128)
  b._observeThinking({ thinkingObserved: true, thinkingBytes: 64 }, 9000)
  hb = b.readHeartbeat({ now: 9100 })
  assert.equal(hb.thinkingBytes, 128, '页面折叠/重排导致缩短不能回退峰值')
  assert.equal(hb.thinkingIdleMs, 4100)
  b._observeThinking({ thinkingObserved: true, thinkingBytes: 200 }, 10000)
  hb = b.readHeartbeat({ now: 10250 })
  assert.equal(hb.thinkingBytes, 200)
  assert.equal(hb.thinkingIdleMs, 250)
  assert.deepEqual(mapHeartbeat(hb), { phase: 'unknown', stream_active: false, sse_bytes: 0, thinking_bytes: 200, thinking_idle_ms: 250 })
  b._observeThinking({ thinkingObserved: false, thinkingBytes: 9999 }, 11000)
  assert.equal(b.readHeartbeat({ now: 12000 }).thinkingIdleMs, 2000, '采样失败不能当增长或清零')
  await b.resetUsage()
  const reset = b.readHeartbeat({ now: Date.now() + 500 })
  assert.equal('thinkingBytes' in reset, false)
  assert.equal(reset.sseBytes, 0)
})

test('waitAnswer 每轮真实采样思考字节到 heartbeat，停滞时可从续取结果看到 bytes 不变而 idle 增大', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  let bytes = 0
  b.readAnswer = async () => ({ count: 1, text: '', thinkingObserved: true, thinkingBytes: (bytes += 50) })
  b._answerStartedAt = Date.now()
  b._activeAnswerStreams.add('stream-thinking-test')
  const r = await b.waitAnswer({ timeoutMs: 28, pollMs: 5 })
  assert.equal(r.status, 'generating')
  assert.equal(r.heartbeat.thinkingBytes, bytes)
  assert.ok(bytes >= 250 && bytes <= 500 && bytes % 50 === 0, '循环采样与预算到期快照都应计入，实际 ' + bytes)
  assert.ok(Number.isFinite(r.heartbeat.thinkingIdleMs) && r.heartbeat.thinkingIdleMs >= 0)
  assert.equal(mapHeartbeat(r.heartbeat).thinking_bytes, bytes)

  const stalled = new QwenAiBridge({ port: 65533 })
  stalled.readAnswer = async () => ({ count: 1, text: '', thinkingObserved: true, thinkingBytes: 300 })
  stalled._answerStartedAt = Date.now()
  stalled._activeAnswerStreams.add('stream-stalled-test')
  const a = await stalled.waitAnswer({ timeoutMs: 18, pollMs: 5 })
  const firstIdle = a.heartbeat.thinkingIdleMs
  await sleep(22)
  stalled._activeAnswerStreams.add('stream-stalled-test')
  const again = await stalled.waitAnswer({ timeoutMs: 12, pollMs: 5 })
  assert.equal(again.heartbeat.thinkingBytes, 300, '没有新增字节时计数不动')
  assert.ok(again.heartbeat.thinkingIdleMs > firstIdle, '同一轮再次续取 idle_ms 应随时间增大')
  stalled._activeAnswerStreams.clear()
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
  const b = new QwenAiBridge({ port: 65533 })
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

test('ask 强制深度思考：旧配置 autoThinking:false 或调用方传 thinking:false 都被忽略，一律请求 true 并报告 requested=true', async () => {
  for (const [legacy, passed] of [[false, false], [true, false], [false, true], [undefined, undefined]]) {
    const b = new QwenAiBridge({ port: 65533, ...(legacy === undefined ? {} : { autoThinking: legacy }) })
    const seen = []
    b.newChat = async () => true
    b.clearComposer = async () => { seen.push('clear') }
    b.setThinkingBudget = async (v) => { seen.push(['budget', v]); return { value: v, title: `0.8 · 0.7 · ${v}` } }
    b.setThinking = async (on) => { seen.push(['thinking', on]); return 'clicked-on' }
    b.type = async () => { seen.push('type') }
    b.resetUsage = async () => {}
    b.submit = async () => { seen.push('submit') }
    b.waitAnswer = async () => ({ status: 'completed', text: 'OK', truncated: false })
    b.readUsage = async () => null
    b.refreshQuota = async () => ({ used: 3, limit: 20, remaining: 17, exhausted: false, source: 'page_network' })
    b.isGenerating = async () => false
    b.readAnswer = async () => ({ count: 0, text: '' })
    const r = await b.ask({ prompt: 'test', ...(passed === undefined ? {} : { thinking: passed }) })
    assert.deepEqual(seen.filter((x) => Array.isArray(x) && x[0] === 'thinking'), [['thinking', true]], '无论旧配置或调用方传什么，都只能请求开启')
    assert.deepEqual(seen.filter((x) => Array.isArray(x) && x[0] === 'budget'), [['budget', 16384]], '每轮先写入默认 thinking_budget=16384')
    assert.ok(seen.indexOf('type') > seen.findIndex((x) => Array.isArray(x) && x[0] === 'budget'), '先设置预算再输入')
    assert.ok(seen.indexOf('type') > seen.findIndex((x) => Array.isArray(x) && x[0] === 'thinking' && x[1] === true), '先确认开启再输入')
    assert.equal(r.thinkingRequested, true)
    assert.equal(r.thinking, 'clicked-on')
    assert.equal(r.thinkingBudget, 16384)
    assert.equal(r.quota.remaining, 17)
    assert.equal(r.status, 'completed')
  }
})

test('ask 深度思考无法确认开启时失败关闭：unverified/no-button/error 等都不输入、不提交，返回 THINKING_NOT_ENABLED', async () => {
  for (const status of ['unverified-on', 'no-button', 'error', 'already-off', 'clicked-off', 'unverified-off', 'skipped', '__throw__']) {
    const b = new QwenAiBridge({ port: 65533 })
    let typed = 0, submitted = 0, reset = 0
    b.isGenerating = async () => false
    b.newChat = async () => true
    b.readAnswer = async () => ({ count: 0, text: '' })
    b.clearComposer = async () => {}
    b.setThinkingBudget = async (v) => ({ value: v, title: `0.8 · 0.7 · ${v}` })
    b.setThinking = async () => { if (status === '__throw__') throw new Error('probe failed'); return status }
    b.type = async () => { typed++ }
    b.resetUsage = async () => { reset++ }
    b.submit = async () => { submitted++ }
    await assert.rejects(() => b.ask({ prompt: '必须开思考才提交' }), (e) => {
      assert.equal(e.code, 'THINKING_NOT_ENABLED')
      assert.equal(e.thinkingStatus, status === '__throw__' ? 'error' : status)
      assert.match(e.message, /没有输入或提交问题/)
      return true
    })
    assert.equal(typed, 0, status + ' 不得输入正文')
    assert.equal(submitted, 0, status + ' 不得点击发送')
    assert.equal(reset, 0, status + ' 不得重置本轮用量后假装开始')
  }
})

test('thinkingBudget 配置：默认 16384，支持合法整数覆盖，非法值回退默认；非法预算或写入失败时不输入不提交', async () => {
  assert.equal(new QwenAiBridge().thinkingBudget, 16384)
  assert.equal(new QwenAiBridge({ thinkingBudget: 20000 }).thinkingBudget, 20000)
  for (const bad of [0, -1, 32769, 1.5, 'abc', null]) assert.equal(new QwenAiBridge({ thinkingBudget: bad }).thinkingBudget, 16384)
  const b = new QwenAiBridge({ port: 65533 })
  await assert.rejects(() => b.setThinkingBudget(50000), (e) => e.code === 'THINKING_BUDGET_NOT_SET' && /1\.\.32768/.test(e.message))

  let typed = 0, submitted = 0
  const c = new QwenAiBridge({ port: 65533 })
  c.isGenerating = async () => false
  c.newChat = async () => true
  c.readAnswer = async () => ({ count: 0, text: '' })
  c.clearComposer = async () => {}
  c.setThinking = async () => { throw new Error('预算失败后不该继续操作思考开关') }
  c.type = async () => { typed++ }
  c.submit = async () => { submitted++ }
  c.setThinkingBudget = async () => { throw bridgeError('THINKING_BUDGET_NOT_SET', '未能把 thinking_budget 设为 16384（回读仍为 4000）', { thinkingBudget: 16384 }) }
  await assert.rejects(() => c.ask({ prompt: '预算写不进去就别发' }), (e) => e.code === 'THINKING_BUDGET_NOT_SET' && e.thinkingBudget === 16384)
  assert.equal(typed, 0)
  assert.equal(submitted, 0)
})

// ---------- 显式会话与就绪门禁 ----------

function stubSendable(b) {
  const seen = { clear: 0, type: 0, submit: 0, think: [], budgets: [] }
  b.newChat = async () => { throw new Error('不该导航') }
  b.clearComposer = async () => { seen.clear++ }
  b.setThinkingBudget = async (v) => { seen.budgets.push(v); return { value: v, title: `0.8 · 0.7 · ${v}` } }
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
  const b = new QwenAiBridge({ port: 65533 })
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
  assert.deepEqual(seen.think, [true], '即使旧调用方传 thinking:false，continue 也必须开启深度思考')
  assert.deepEqual(seen.budgets, [16384], 'continue 也每轮确认并设置预算')
  assert.equal(r.thinking, 'clicked-on')
  assert.equal(r.thinkingRequested, true)
  assert.equal(r.thinkingBudget, 16384)
  assert.equal(r.quota.remaining, 4)
})

test('ask session=continue：空会话会拒绝且不刷新，不偷偷假装有上下文', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  const seen = stubSendable(b)
  let ready = 0
  b.assertReadyForInput = async () => { ready++; return { editable: true, busy: false } }
  b.isStreamActive = () => false
  b.readAnswer = async () => ({ count: 0, text: '' })
  await assert.rejects(() => b.ask({ prompt: '继续刚才的', newChat: false }), (e) => e.code === 'NO_ACTIVE_CONVERSATION' && /session=fresh/.test(e.message))
  assert.equal(ready, 1)
  assert.deepEqual(seen, { clear: 0, type: 0, submit: 0, think: [], budgets: [] })
})

test('ask session=continue：上轮页面仍是错误气泡/生成在途时拒绝，提示用 fresh 带已保存片段；不点击发送', async () => {
  const b = new QwenAiBridge({ port: 65533 })
  const seen = stubSendable(b)
  b.assertReadyForInput = async () => ({ editable: true, busy: false })
  b.isStreamActive = () => false
  let errAnswer = { count: 1, text: '', error: { code: 'SSE_TRANSPORT', requestId: 'rid-fail', message: '网络连接中断' } }
  b.readAnswer = async () => errAnswer
  await assert.rejects(() => b.ask({ prompt: '接着写', newChat: false }), (e) => e.code === 'PAGE_ERROR_STATE' && e.pageError?.code === 'SSE_TRANSPORT' && /session=fresh/.test(e.message))
  assert.deepEqual(seen, { clear: 0, type: 0, submit: 0, think: [], budgets: [] })

  const c = new QwenAiBridge({ port: 65533 })
  const seenC = stubSendable(c)
  c.assertReadyForInput = async () => ({ editable: true, busy: true })
  c.isStreamActive = () => true
  c.readAnswer = async () => ({ count: 0, text: '' })
  await assert.rejects(() => c.ask({ prompt: '再补一段', newChat: false }), (e) => e instanceof Error)
  assert.deepEqual(seenC, { clear: 0, type: 0, submit: 0, think: [], budgets: [] })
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
  const b = new QwenAiBridge({ port: 65533 })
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

// ---------- 新访客上下文选项与释放 ----------
test('自动拉起 Chrome 与桌面快捷方式一致使用 --incognito --app=<url>，仍共用专用端口与 profile 目录', () => {
  const args = chromeLaunchArgs({ port: 9336, profileDir: 'C:\\temp\\qw-profile', appMode: true, homeUrl: 'https://example.test/chat' })
  assert.equal(args.filter((x) => x === '--incognito').length, 1, '--incognito 只能有一个且必须存在')
  assert.ok(args.includes('--remote-debugging-port=9336'))
  assert.ok(args.includes('--user-data-dir=C:\\temp\\qw-profile'))
  assert.ok(args.includes('--app=https://example.test/chat'))
  assert.equal(args.at(-1), '--app=https://example.test/chat')
  for (const flag of ['--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling']) assert.ok(args.includes(flag))
  const plain = chromeLaunchArgs({ port: 9337, profileDir: 'D:\\x', appMode: false, homeUrl: 'https://example.test/plain' })
  assert.equal(plain.filter((x) => x === '--incognito').length, 1)
  assert.equal(plain.at(-1), 'https://example.test/plain', '非 app 模式保留普通网址参数且仍为无痕')
  const src = fs.readFileSync(new URL('../lib/bridge.mjs', import.meta.url), 'utf8')
  assert.match(src, /const args = chromeLaunchArgs\(\{/)
  assert.match(src, /请手动启动（无痕模式）[\s\S]*?--incognito --user-data-dir=/)
})

test('newVisitor 默认关闭；隔离模式关闭时显式释放临时浏览器上下文，并关闭页面/浏览器两条连接', async () => {
  const normal = new QwenAiBridge()
  assert.equal(normal.newVisitor, false)
  assert.equal(normal.targetId, '')
  assert.equal(new QwenAiBridge({ targetId: '  PAGE-123  ' }).targetId, 'PAGE-123')
  assert.equal(normal.visitorContext, null)
  assert.equal(normal._browserSession, null)
  const iso = new QwenAiBridge({ newVisitor: true })
  assert.equal(iso.newVisitor, true)
  let pageClosed = 0
  iso.session = { close() { pageClosed++ } }
  iso.visitorContext = 'isolated'
  let disposed = null
  let browserClosed = 0
  iso._browserContextId = 'ctx-fresh-test'
  iso._browserSession = {
    send(method, params) { assert.equal(method, 'Target.disposeBrowserContext'); disposed = params.browserContextId; return Promise.resolve({}) },
    close() { browserClosed++ },
  }
  iso.close()
  await sleep(0)
  assert.equal(pageClosed, 1)
  assert.equal(disposed, 'ctx-fresh-test')
  assert.equal(browserClosed, 1)
  assert.equal(iso._browserContextId, null)
  assert.equal(iso._browserSession, null)
  assert.equal(iso.session, null)
  iso.close()
  await sleep(0)
  assert.equal(browserClosed, 1, '重复 close 不得重复释放')

  const failing = new QwenAiBridge({ newVisitor: true })
  let rescuedClose = 0
  failing._browserContextId = 'ctx-already-gone'
  failing._browserSession = { send() { return Promise.reject(new Error('context gone')) }, close() { rescuedClose++ } }
  failing.close()
  await sleep(0)
  assert.equal(rescuedClose, 1, '释放命令失败时仍要关闭浏览器连接触发 disposeOnDetach')
})

test('额度耗尽错误明确本次未提交，并指向 new_visitor:true 而不是让用户只等待或反复重试原访客', () => {
  const b = new QwenAiBridge()
  const e = b.quotaError({ used: 20, limit: 20, remaining: 0, exhausted: true, source: 'page_network' })
  assert.equal(e.code, 'VISITOR_QUOTA_EXHAUSTED')
  assert.match(e.message, /本次没有提交；不要在这个已耗尽的访客上下文里重试/)
  assert.match(e.message, /显式使用 new_visitor:true 开一个全新隔离访客上下文/)
  assert.match(e.message, /新访客从 0 计次/)
  assert.match(e.message, /也可由用户登录/)
  assert.doesNotMatch(e.message, /绕过额度/)
})
