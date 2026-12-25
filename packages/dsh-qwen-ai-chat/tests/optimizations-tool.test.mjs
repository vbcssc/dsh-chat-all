import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { apply, resolveConfig, runScript } from '../lib/index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHAT = path.join(HERE, '..', 'tools', 'chat.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fakeCtx() {
  const tools = []
  return { tools: { register: (t) => { tools.push(t); return () => {} } }, registered: tools }
}

function completedRaw(payload, extra = {}) {
  return {
    type: 'result', jobId: payload.jobId, ok: true, status: 'completed', answer: '完整回答 END。', seconds: 12.5, truncated: false,
    injected_bytes: 17, message_chars: 22, files: [],
    thinking: payload.autoThinking ? 'clicked-on' : 'already-off', thinking_requested: payload.autoThinking,
    usage: { inputTokens: 73, outputTokens: 14, totalTokens: 87, contextWindow: 1000000, percent: 0.0087, progress: 0.000087 },
    ...extra,
  }
}

function makeCollector(mode = 'completed') {
  const c = { mode, calls: [], extra: {}, raw: null }
  c.runScript = async (runtime, payload, opts) => {
    c.calls.push({ runtime, payload, opts })
    if (mode === 'failed') return { stage: 'result', result: c.raw(payload) }
    if (mode === 'generating') {
      return {
        stage: 'generating', jobId: payload.jobId, partialChars: 0, seconds: 300, ...c.extra,
        child: { kill() {} }, done: new Promise(() => {}),
      }
    }
    return { stage: 'result', result: c.raw ? c.raw(payload) : completedRaw(payload) }
  }
  return c
}

function makeHost(collector, config = {}) {
  const ctx = fakeCtx()
  apply(ctx, { timeoutMs: 180000, ...config }, {
    runScript: collector.runScript,
    getRuntime: () => ({ file: 'fake-node', env: {} }),
    stopGenerating: async () => {},
  })
  return ctx.registered.find((t) => t.name === 'qwen_ai_chat')
}

test('工具 schema 声明 session/thinking、heartbeat/quota；status 也声明 quota 与页面健康字段', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const status = ctx.registered.find((t) => t.name === 'qwen_ai_status')
  const p = chat.output.schema.properties
  assert.equal(p.thinking.type, 'string', '输出 thinking 是实际状态字符串')
  assert.equal(p.thinking_requested.type, 'boolean')
  assert.equal(p.heartbeat.type, 'object')
  assert.ok(p.heartbeat.properties.phase.enum.includes('awaiting-output'))
  assert.equal(p.quota.type, 'object')
  for (const k of ['used', 'limit', 'remaining', 'exhausted', 'source']) assert.ok(p.quota.properties[k], 'quota缺字段 ' + k)
  assert.equal(chat.parameters.properties.thinking.type, 'boolean')
  assert.deepEqual(chat.parameters.properties.session.enum, ['fresh', 'continue'])
  assert.equal(typeof chat.output.render, 'function')
  const s = status.output.schema.properties
  for (const k of ['quota', 'pageReady', 'composerEditable', 'generating', 'pageNotice']) assert.ok(s[k], 'status缺字段 ' + k)
})

test('工具说明讲清默认 fresh、显式 continue、默认关闭深度思考、额度不自动重试和心跳含义', () => {
  const desc = makeHost(makeCollector()).description
  assert.match(desc, /默认 session=fresh/)
  assert.match(desc, /session=continue/)
  assert.match(desc, /当前默认 false/)
  assert.match(desc, /thinking_requested.*复核状态/s)
  assert.match(desc, /VISITOR_QUOTA_EXHAUSTED/)
  assert.match(desc, /不要自动重试/)
  assert.match(desc, /awaiting-output.*深度思考/s)
  assert.match(desc, /不含隐藏思考文本/)
})

test('工具层逐次 thinking 与 session：默认 off/fresh，显式覆盖，配置 true 也可被单次 false 覆盖；结果报告 requested+实际状态', async () => {
  const c = makeCollector()
  c.extra = { quota: { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' } }
  c.raw = (payload) => completedRaw(payload, { quota: { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' } })
  const chat = makeHost(c)
  const r1 = await chat.execute({ prompt: '复杂推理', thinking: true, session: 'continue' }, {})
  assert.equal(c.calls[0].payload.autoThinking, true)
  assert.equal(c.calls[0].payload.session, 'continue')
  assert.equal(r1.ok, true)
  assert.equal(r1.thinking_requested, true)
  assert.equal(r1.thinking, 'clicked-on')
  assert.deepEqual(r1.quota, { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' })
  const r2 = await chat.execute({ prompt: '普通改写' }, {})
  assert.equal(c.calls[1].payload.autoThinking, false)
  assert.equal(c.calls[1].payload.session, 'fresh')
  assert.equal(r2.thinking_requested, false)
  assert.equal(r2.thinking, 'already-off')
  const text2 = chat.output.render({}, r2)[0].text
  assert.match(text2, /深度思考 请求关 → already-off/)
  assert.match(text2, /访客额度剩 4 次（已用 16 \/ 20）.*避免无谓重试/)
  assert.match(text2, /完整回答 END/)

  const c2 = makeCollector()
  const chat2 = makeHost(c2, { autoThinking: true })
  const r3 = await chat2.execute({ prompt: '省略取配置' }, {})
  assert.equal(c2.calls[0].payload.autoThinking, true)
  assert.equal(c2.calls[0].payload.session, 'fresh')
  assert.equal(r3.thinking_requested, true)
  const r4 = await chat2.execute({ prompt: '单次关掉', thinking: false }, {})
  assert.equal(c2.calls[1].payload.autoThinking, false)
  assert.equal(r4.thinking_requested, false)
})

test('工具层拒绝非法 thinking/session 及与 job_id 混用，不启动子进程', async () => {
  const c = makeCollector()
  const chat = makeHost(c)
  await assert.rejects(() => chat.execute({ prompt: 'x', thinking: 'yes' }), /thinking 必须是布尔值/)
  await assert.rejects(() => chat.execute({ prompt: 'x', session: 'same' }), /session 只能是 fresh 或 continue/)
  await assert.rejects(() => chat.execute({ job_id: 'qwen-old', session: 'fresh' }), /只用于带 prompt/)
  await assert.rejects(() => chat.execute({ cancel_job_id: 'qwen-old', thinking: true }), /只用于带 prompt/)
  assert.equal(c.calls.length, 0)
})

test('generating 输出与渲染带心跳/额度：等待首段正文不被误称为已产出，剩余<=5提示省用', async () => {
  const c = makeCollector('generating')
  c.extra = {
    heartbeat: { phase: 'awaiting-output', streamActive: true, sseBytes: 512, idleMs: 120, hiddenThinking: 'must not leak' },
    quota: { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network', capturedAt: 123 },
  }
  const chat = makeHost(c)
  const r = await chat.execute({ prompt: '一个很长的代码任务' }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'generating')
  assert.deepEqual(r.heartbeat, { phase: 'awaiting-output', stream_active: true, sse_bytes: 512, idle_ms: 120 })
  assert.deepEqual(r.quota, { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' })
  assert.equal('answer' in r, false)
  const txt = chat.output.render({}, r)[0].text
  assert.match(txt, /心跳：等待首段正文（可能正在深度思考或服务端缓冲） · 回答流在途 · SSE 已收 512 字节 · 距最近网络活动 120 ms/)
  assert.match(txt, /访客额度剩 4 次（已用 16 \/ 20）——次数已不多，避免无谓重试/)
  assert.match(txt, /这不是输出截断，也不是失败/)
  assert.doesNotMatch(txt, /must not leak/)
})

test('失败输出保留插件专属 error_code、真实额度和建议；额度耗尽明确本次未提交、不自动重试或绕额度', async () => {
  const c = makeCollector('failed')
  c.raw = (payload) => ({
    type: 'result', jobId: payload.jobId, ok: false, status: 'failed', error: '千问访客体验次数已用完（已用 20 / 20）。',
    error_code: 'VISITOR_QUOTA_EXHAUSTED', quota: { used: 20, limit: 20, remaining: 0, exhausted: true, source: 'page_network' },
  })
  const chat = makeHost(c)
  const r = await chat.execute({ prompt: '不该发出的一问' }, {})
  assert.equal(r.ok, false)
  assert.equal(r.status, 'failed')
  assert.equal(r.error_code, 'VISITOR_QUOTA_EXHAUSTED')
  assert.equal(r.job_id, c.calls[0].payload.jobId)
  assert.deepEqual(r.quota, { used: 20, limit: 20, remaining: 0, exhausted: true, source: 'page_network' })
  const txt = chat.output.render({}, r)[0].text
  assert.match(txt, /错误码：VISITOR_QUOTA_EXHAUSTED/)
  assert.match(txt, /访客额度已用完（已用 20 \/ 20）/)
  assert.match(txt, /本次未提交问题，未消耗新的体验次数/)
  assert.match(txt, /不要自动重试、换节点或更换访客身份来绕过额度/)

  const c2 = makeCollector('failed')
  c2.raw = (payload) => ({ type: 'result', jobId: payload.jobId, ok: false, status: 'failed', error: '输入框当前不可编辑', error_code: 'COMPOSER_READONLY', quota: { remaining: 4, source: 'page_notice' }, heartbeat: { phase: 'awaiting-submit', streamActive: false, sseBytes: 0, idleMs: 12 } })
  const chat2 = makeHost(c2)
  const r2 = await chat2.execute({ prompt: 'x' }, {})
  assert.equal(r2.error_code, 'COMPOSER_READONLY')
  assert.deepEqual(r2.heartbeat, { phase: 'awaiting-submit', stream_active: false, sse_bytes: 0, idle_ms: 12 })
  const txt2 = chat2.output.render({}, r2)[0].text
  assert.match(txt2, /心跳：等待提交 · 回答流不在途 · SSE 已收 0 字节 · 距最近网络活动 12 ms/)
  assert.match(txt2, /错误码：COMPOSER_READONLY/)
  assert.doesNotMatch(txt2, /本次未提交问题/)
})

test('qwen_ai_status 渲染：已知额度显示 used/limit/remaining；耗尽/只读/生成态各自明确；未知不当成充足', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const status = ctx.registered.find((t) => t.name === 'qwen_ai_status')
  const render = (v) => status.output.render({}, v)[0].text
  const t1 = render({ cdpAlive: true, port: 9336, pageFound: true, pageReady: true, composerEditable: true, generating: false, quota: { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network+page_notice' } })
  assert.match(t1, /页面已就绪/)
  assert.match(t1, /访客额度剩 4 次（已用 16 \/ 20）——次数已不多/)
  const t2 = render({ cdpAlive: true, port: 9336, pageFound: true, pageReady: false, composerEditable: false, generating: false, quota: { used: 20, limit: 20, remaining: 0, exhausted: true, source: 'page_network' } })
  assert.match(t2, /交互尚未就绪/)
  assert.match(t2, /访客额度已用完（已用 20 \/ 20）/)
  assert.match(t2, /输入框当前不可编辑/)
  const t3 = render({ cdpAlive: true, port: 9336, pageFound: true, pageReady: true, generating: true, composerEditable: true })
  assert.match(t3, /访客额度：暂未取得/) // 注意不要写成“额度充足”
  assert.match(t3, /当前有一轮回答正在生成/)
})

test('runScript 把同一后台任务的后续 generating 心跳/额度写回已交出的 stage，最终 result 保留新字段', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-opt-heart-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })
  const fixture = path.join(dir, 'fixture.mjs')
  const lines = [
    "import fs from 'node:fs'",
    "const p = JSON.parse(fs.readFileSync(0, 'utf8'))",
    "const emit = (o) => console.log(JSON.stringify(o))",
    "emit({type:'generating',jobId:p.jobId,partialChars:0,seconds:1,saved_path:'/virtual/job.md',saved_chars:0,heartbeat:{phase:'awaiting-output',streamActive:true,sseBytes:512,idleMs:800},quota:{used:16,limit:20,remaining:4,exhausted:false,source:'page_network'}})",
    "setTimeout(() => emit({type:'generating',jobId:p.jobId,partialChars:12,seconds:2,saved_path:'/virtual/job.md',saved_chars:12,heartbeat:{phase:'writing',streamActive:true,sseBytes:2048,idleMs:5},quota:{used:14,limit:20,remaining:6,exhausted:false,source:'page_network'}}), 30)",
    "setTimeout(() => emit({type:'result',jobId:p.jobId,ok:true,status:'completed',answer:'done',thinking:'clicked-off',thinking_requested:false,quota:{used:15,limit:20,remaining:5,exhausted:false,source:'page_network'},usage:{inputTokens:1,outputTokens:1,totalTokens:2}}), 65)",
  ]
  fs.writeFileSync(fixture, lines.join('\n'))
  const stage = await runScript({ file: process.execPath, env: process.env }, { jobId: 'opt-heart-1', prompt: 'x' }, { timeoutMs: 1000 }, fixture)
  assert.equal(stage.stage, 'generating')
  assert.equal(stage.jobId, 'opt-heart-1')
  assert.deepEqual(stage.heartbeat, { phase: 'awaiting-output', streamActive: true, sseBytes: 512, idleMs: 800 })
  assert.equal(stage.quota.remaining, 4)
  await sleep(110)
  assert.equal(stage.partialChars, 12, '同一 stage 应收到后续进度')
  assert.deepEqual(stage.heartbeat, { phase: 'writing', streamActive: true, sseBytes: 2048, idleMs: 5 })
  assert.equal(stage.quota.remaining, 6)
  const raw = await stage.done
  assert.equal(raw.ok, true)
  assert.equal(raw.answer, 'done')
  assert.equal(raw.thinking_requested, false)
  assert.equal(raw.thinking, 'clicked-off')
  assert.equal(raw.quota.remaining, 5)
})

test('tools/chat.mjs 的帮助列出 --thinking/--session；非法枚举在连接 Chrome 之前以用法错误退出', () => {
  const help = spawnSync(process.execPath, [CHAT, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--thinking <on\|off>/)
  assert.match(help.stdout, /--session <模式>/)
  const badThink = spawnSync(process.execPath, [CHAT, '--thinking', 'maybe'], { encoding: 'utf8' })
  assert.equal(badThink.status, 2)
  assert.match(badThink.stderr, /只接受 on\/off/)
  const badSess = spawnSync(process.execPath, [CHAT, '--session', 'same'], { encoding: 'utf8' })
  assert.equal(badSess.status, 2)
  assert.match(badSess.stderr, /只接受 fresh 或 continue/)
  const src = fs.readFileSync(CHAT, 'utf8')
  const timerAt = src.indexOf('progressTimer = setInterval')
  const refreshAt = src.indexOf('await bridge.refreshQuota().catch', timerAt)
  const guardAt = src.indexOf('if (!progressTimer) return', refreshAt)
  const quotaAt = src.indexOf('const liveQuota = bridge.readQuota()', guardAt)
  const beatAt = src.indexOf('heartbeat: bridge.readHeartbeat', quotaAt)
  assert.ok(timerAt > 0 && refreshAt > timerAt && guardAt > refreshAt && quotaAt > guardAt && beatAt > quotaAt, '周期上报必须先读页面、确认任务仍在收集，再采样额度与心跳')
  const catchAt = src.lastIndexOf("catch (e)")
  assert.ok(src.indexOf('const failureHeartbeat = bridge?.readHeartbeat', catchAt) > catchAt)
  assert.ok(src.indexOf('heartbeat: failureHeartbeat', catchAt) > catchAt, '失败结果必须保留最后的只读心跳')
})

test('随包发布的 cordis.patch.yml 也默认关闭深度思考，避免装配层把代码默认值覆盖回开', () => {
  const yml = fs.readFileSync(path.join(HERE, '..', 'cordis.patch.yml'), 'utf8')
  assert.match(yml, /\n\s+autoThinking: false(?:\s|$)/)
  assert.doesNotMatch(yml, /\n\s+autoThinking: true(?:\s|$)/)
  assert.match(yml, /thinking: true.*实际状态以结果中的 thinking 为准/)
})
