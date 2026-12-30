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
const COLLECTOR_FIXTURE = path.join(HERE, 'fixtures', 'fake-collector.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fakeCtx() {
  const tools = []
  return { tools: { register: (t) => { tools.push(t); return () => {} } }, registered: tools }
}

function completedRaw(payload, extra = {}) {
  return {
    type: 'result', jobId: payload.jobId, ok: true, status: 'completed', answer: '完整回答 END。', seconds: 12.5, truncated: false,
    injected_bytes: 17, message_chars: 22, files: [],
    thinking: 'clicked-on', thinking_requested: true, thinking_budget: 16384,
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

test('工具 schema 声明 session/new_visitor、heartbeat/quota；thinking 不再是输入参数，status 声明 quota 与页面健康字段', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'qwen_ai_chat')
  const status = ctx.registered.find((t) => t.name === 'qwen_ai_status')
  const p = chat.output.schema.properties
  assert.equal(p.thinking.type, 'string', '输出 thinking 是实际状态字符串')
  assert.equal(p.thinking_requested.type, 'boolean')
  assert.equal(p.thinking_budget.type, 'number')
  assert.equal(p.estimated_saved_tokens.type, 'number')
  assert.match(p.estimated_saved_tokens.description, /估算千问本轮替主模型分担的 token 毛量.*usage\.total_tokens.*usage\.input_tokens \+ usage\.output_tokens.*不是主模型账单的实测净节省.*无 usage 时省略，不伪造 0/s)
  assert.equal(p.heartbeat.type, 'object')
  assert.ok(p.heartbeat.properties.phase.enum.includes('awaiting-output'))
  assert.equal(p.heartbeat.properties.thinking_bytes.type, 'number')
  assert.equal(p.heartbeat.properties.thinking_idle_ms.type, 'number')
  assert.match(p.heartbeat.properties.thinking_bytes.description, /最大 UTF-8 字节数.*单调不回退.*长时间不增长.*发一次「继续」/s)
  assert.match(p.heartbeat.properties.thinking_idle_ms.description, /距 thinking_bytes 上次增长.*长时间不增长.*思考停滞/s)
  assert.equal(p.quota.type, 'object')
  for (const k of ['used', 'limit', 'remaining', 'exhausted', 'source']) assert.ok(p.quota.properties[k], 'quota缺字段 ' + k)
  assert.equal(chat.parameters.properties.thinking, undefined, '模型不能再选择思考模式')
  assert.equal(chat.parameters.properties.autoThinking, undefined)
  assert.equal(chat.parameters.properties.thinking_budget, undefined, '预算不是模型可调参数')
  assert.equal(chat.parameters.properties.new_visitor.type, 'boolean')
  assert.deepEqual(chat.parameters.properties.session.enum, ['fresh', 'continue'])
  assert.equal(typeof chat.output.render, 'function')
  const s = status.output.schema.properties
  for (const k of ['quota', 'pageReady', 'composerEditable', 'generating', 'pageNotice']) assert.ok(s[k], 'status缺字段 ' + k)
})

test('completed 的节省估算由真实 usage 派生：同步完成/前景都显示，total 优先、缺失才相加，未知字段省略不报0', async () => {
  const c = makeCollector()
  const chat = makeHost(c)
  const r = await chat.execute({ prompt: '替我分析这些资料' }, {})
  assert.equal(r.usage.total_tokens, 87)
  assert.equal(r.estimated_saved_tokens, 87)
  assert.equal(r.usage.estimated_saved_tokens, undefined, '不改写千问平台原始 usage 口径')
  let text = chat.output.render({}, r)[0].text
  assert.match(text, /上下文已用 0\.01% · 预计节省 87 tokens（按千问用量毛估）/)

  c.raw = (payload) => completedRaw(payload, { usage: { inputTokens: 120, outputTokens: 30, contextWindow: 1000000 } })
  const fallback = await chat.execute({ prompt: '只报告输入输出' }, {})
  assert.equal(fallback.estimated_saved_tokens, 150, 'total 缺失时用输入加输出')
  assert.equal('total_tokens' in fallback.usage, false, '不把估算写回原始 usage')
  assert.match(chat.output.render({}, fallback)[0].text, /预计节省 150 tokens（按千问用量毛估）/)

  c.raw = (payload) => completedRaw(payload, { usage: { inputTokens: 120, outputTokens: 30, totalTokens: 123, contextWindow: 1000000 } })
  const totalWins = await chat.execute({ prompt: '平台 total 与分项不一致' }, {})
  assert.equal(totalWins.estimated_saved_tokens, 123, '有 total 时直接用平台值')

  c.raw = (payload) => { const v = completedRaw(payload); delete v.usage; return v }
  const noUsage = await chat.execute({ prompt: '没抓到用量' }, {})
  assert.equal(noUsage.ok, true)
  assert.equal('usage' in noUsage, false)
  assert.equal('estimated_saved_tokens' in noUsage, false, '无真实用量时不伪造 0')
  assert.doesNotMatch(chat.output.render({}, noUsage)[0].text, /预计节省/)

  c.raw = (payload) => completedRaw(payload, { usage: { outputTokens: 14 } })
  const incomplete = await chat.execute({ prompt: '用量字段不全' }, {})
  assert.equal(incomplete.usage.output_tokens, 14)
  assert.equal('estimated_saved_tokens' in incomplete, false, '缺 total 且缺 input 时信息不足，不用输出单项冒充总节省')
  assert.doesNotMatch(chat.output.render({}, incomplete)[0].text, /预计节省/)

  const failedCollector = makeCollector('failed')
  failedCollector.raw = (payload) => ({ type: 'result', jobId: payload.jobId, ok: false, status: 'failed', error: '平台失败', usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } })
  const failed = await makeHost(failedCollector).execute({ prompt: '会失败' }, {})
  assert.equal(failed.ok, false)
  assert.equal('estimated_saved_tokens' in failed, false, '失败不算节省')
})

test('工具说明讲清默认 fresh、显式 continue、每次强制深度思考且无关闭参数、旧访客耗尽不重试和心跳含义', () => {
  const desc = makeHost(makeCollector()).description
  assert.match(desc, /默认 session=fresh/)
  assert.match(desc, /session=continue/)
  assert.match(desc, /每次新提问都强制开启页面的「深度思考」，不提供关闭开关，也不由模型按任务选择/)
  assert.match(desc, /thinking 已不是参数，不要传/)
  assert.match(desc, /只有确认 already-on 或 clicked-on 才会输入和发送/)
  assert.match(desc, /THINKING_NOT_ENABLED/)
  assert.match(desc, /thinking_requested 恒为 true.*thinking 是实际复核状态/s)
  assert.match(desc, /thinking_budget 设为配置值（默认 16384，范围 1\.\.32768）并回读确认/)
  assert.match(desc, /其余 system、top_p、temperature、stop 不修改，保持页面默认/)
  assert.match(desc, /导航会把预算重置回 4000/)
  assert.match(desc, /THINKING_BUDGET_NOT_SET/)
  assert.match(desc, /VISITOR_QUOTA_EXHAUSTED/)
  assert.match(desc, /不要在这个已耗尽的访客上下文里继续重试/)
  assert.match(desc, /awaiting-output.*深度思考/s)
  assert.match(desc, /不含思考正文/)
  assert.match(desc, /thinking_bytes 是本轮在页面思考区只读采样到的最大 UTF-8 字节数.*只有计数.*thinking_idle_ms 是该计数距上次增长/s)
  assert.match(desc, /thinking_bytes 持续增大，说明思考文本仍在产出，应继续等待，不要发「继续」也不要中断/s)
  assert.match(desc, /sse_bytes、idle_ms 只表示整条回答流的传输活动.*传输在动不等于思路在前进/s)
  assert.match(desc, /thinking_bytes 长时间没有增长、thinking_idle_ms 随实际经过时间不断增大.*停滞.*先用 qwen_ai_chat\(\{ interrupt_job_id: "<job_id>" \}\).*停止僵住的当前轮.*发.*继续/s)
  assert.match(desc, /两者无法采样时都不出现，不能把缺失当成 0 或停滞/)
})

test('额度耗尽描述写明下一步：用 new_visitor:true 新开隔离访客上下文继续，不重试旧上下文、不把它说成旧访客恢复', () => {
  const desc = makeHost(makeCollector()).description
  const start = desc.indexOf('遇到额度耗尽时')
  assert.ok(start > 0, '描述必须有独立的额度耗尽行动指引')
  const tail = desc.slice(start)
  const end = tail.indexOf('\n\n')
  const section = end >= 0 ? tail.slice(0, end) : tail
  assert.match(section, /quota\.exhausted=true.*VISITOR_QUOTA_EXHAUSTED/s)
  assert.match(section, /不要在这个已耗尽的访客上下文里继续重试/)
  assert.match(section, /同一个 cna 的额度不会因换措辞、普通刷新、只切出口节点或地区/)
  for (const variant of ['session', 'timeout_ms', 'files']) assert.match(section, new RegExp(variant), '要说明改 ' + variant + ' 也不会重置额度')
  assert.match(section, /不要清原持久配置的 Cookie 或修改 profileDir/)
  assert.match(section, /下一步显式传 new_visitor:true 新开一个隔离访客上下文，再重新提交原问题/)
  assert.match(section, /同一个 Chrome 进程里只隔离浏览器存储/)
  assert.match(section, /新的 cna 和辅助标识/)
  assert.match(section, /used=0、limit=20、remaining=20/)
  assert.match(section, /原持久配置仍保留自己的 cna 和已用次数/)
  assert.match(section, /空白会话且只属于本轮/)
  assert.match(section, /必须用默认 session=fresh.*不能同时传 session=continue、job_id、cancel_job_id 或 interrupt_job_id/s)
  assert.match(section, /本次在该上下文里提交前被拦截，没有发出、没有被千问回答，也没有新增消耗/)
  assert.match(section, /若用户仍要你完成这个问题，就直接用 new_visitor:true 重提原问题/)
  assert.match(section, /新的隔离访客上下文、不是原访客额度恢复/)
  assert.match(section, /无需等原访客额度回来，也不必先登录/)
  assert.match(section, /只报告工具实际给出的 error 和 quota/)
  assert.match(section, /缺的字段说未知，不猜额度或恢复时间/)
  assert.match(section, /每次 new_visitor:true 都新建另一份访客身份和独立额度，新上下文也不是把原访客重置或把它的旧对话搬过去/)
  assert.match(section, /不要无休止循环创建上下文刷次数/)
  assert.match(section, /不要反复调用 status 轮询等原访客恢复/)
  assert.match(section, /completed 的 answer 是已拿到的完整回答，正常交付/)
  assert.match(section, /generating 只用同一 job_id 续取完这一轮（不传 new_visitor，不另发新问题）/)
  assert.match(section, /其他 error_code 的失败仍按真实错误处理并保留 saved_path（它只是部分正文，不是完整 answer）/)
  assert.match(section, /若同时额度耗尽而要续写，下一步用 new_visitor:true 开新访客上下文并把原要求及已保存正文一并作为上下文/)
})

test('工具层按次透传 new_visitor：默认 false，true 随同 prompt/session=fresh 发给子进程，不携带任何思考开关；非法值或混用被拒绝且不启动', async () => {
  const c = makeCollector()
  const chat = makeHost(c)
  const r0 = await chat.execute({ prompt: '原访客先问' }, {})
  assert.equal(c.calls[0].payload.newVisitor, false)
  assert.equal(c.calls[0].payload.thinkingBudget, 16384)
  assert.equal(r0.ok, true)
  assert.equal('autoThinking' in c.calls[0].payload, false, '子进程协议不再携带思考开关')
  const r1 = await chat.execute({ prompt: '换新访客继续原问题', new_visitor: true }, {})
  assert.equal(c.calls[1].payload.newVisitor, true)
  assert.equal(c.calls[1].payload.session, 'fresh')
  assert.equal('autoThinking' in c.calls[1].payload, false)
  assert.equal(c.calls[1].payload.thinkingBudget, 16384)
  assert.equal(r1.ok, true)
  assert.equal(r1.thinking_requested, true)
  assert.equal(r1.thinking, 'clicked-on')
  const before = c.calls.length
  await assert.rejects(() => chat.execute({ prompt: 'x', new_visitor: 'true' }), /new_visitor 必须是布尔值/)
  await assert.rejects(() => chat.execute({ prompt: 'x', new_visitor: true, session: 'continue' }), /new_visitor 创建的是全新空白访客上下文，不能与 session=continue 同用/)
  await assert.rejects(() => chat.execute({ job_id: 'qwen-old', new_visitor: true }), /只用于带 prompt/)
  await assert.rejects(() => chat.execute({ cancel_job_id: 'qwen-old', new_visitor: false }), /只用于带 prompt/)
  assert.equal(c.calls.length, before)
  assert.equal(chat.parameters.properties.new_visitor.type, 'boolean')
  assert.match(chat.parameters.properties.new_visitor.description, /used=0、limit=20、remaining=20/)
})

test('工具层强制深度思考且 session 逐次：旧配置 autoThinking:false 被忽略，不向子进程传开关，结果 requested 恒 true 并展示实际复核状态', async () => {
  const c = makeCollector()
  c.raw = (payload) => completedRaw(payload, { thinking_budget: payload.thinkingBudget, quota: { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' } })
  const chat = makeHost(c, { autoThinking: false, thinkingBudget: 20000 })
  const r1 = await chat.execute({ prompt: '复杂推理', session: 'continue' }, {})
  assert.equal(c.calls[0].payload.session, 'continue')
  assert.equal('autoThinking' in c.calls[0].payload, false)
  assert.equal(c.calls[0].payload.thinkingBudget, 20000, '配置覆盖预算只走内部配置，不暴露给模型')
  assert.equal(r1.ok, true)
  assert.equal(r1.thinking_requested, true)
  assert.equal(r1.thinking_budget, 20000)
  assert.equal(r1.thinking, 'clicked-on')
  assert.deepEqual(r1.quota, { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' })
  const r2 = await chat.execute({ prompt: '普通改写' }, {})
  assert.equal(c.calls[1].payload.session, 'fresh')
  assert.equal('autoThinking' in c.calls[1].payload, false)
  assert.equal(r2.thinking_requested, true)
  assert.equal(r2.thinking, 'clicked-on')
  assert.equal(r2.thinking_budget, 20000)
  const text2 = chat.output.render({}, r2)[0].text
  assert.match(text2, /深度思考 强制开启 → clicked-on · thinking_budget 20000/)
  assert.match(text2, /访客额度剩 4 次（已用 16 \/ 20）.*避免无谓重试/)
  assert.match(text2, /完整回答 END/)

  const c2 = makeCollector()
  c2.raw = (payload) => completedRaw(payload, { thinking: 'already-on' })
  const chat2 = makeHost(c2, { autoThinking: false })
  assert.equal(resolveConfig({}).thinkingBudget, 16384)
  assert.equal(resolveConfig({ thinkingBudget: 12345 }).thinkingBudget, 12345)
  assert.equal(resolveConfig({ thinkingBudget: 0 }).thinkingBudget, 16384)
  assert.equal(resolveConfig({ thinkingBudget: 32769 }).thinkingBudget, 16384)
  assert.equal(resolveConfig({ thinkingBudget: 1.5 }).thinkingBudget, 16384)
  const r3 = await chat2.execute({ prompt: '页面本来就开着' }, {})
  assert.equal(c2.calls[0].payload.session, 'fresh')
  assert.equal('autoThinking' in c2.calls[0].payload, false)
  assert.equal(r3.thinking_requested, true)
  assert.equal(r3.thinking, 'already-on')
  assert.equal(r3.thinking_budget, 16384)
  assert.match(chat2.output.render({}, r3)[0].text, /深度思考 强制开启 → already-on · thinking_budget 16384/)
})

test('工具层保留 THINKING_NOT_ENABLED 失败与未确认状态：不把 unverified-on 渲染成已开启，也不降级成普通回答', async () => {
  const c = makeCollector('failed')
  c.raw = (payload) => ({ type: 'result', jobId: payload.jobId, ok: false, status: 'failed', error: '未能确认千问页面已开启「深度思考」（复核状态：unverified-on）；本次没有输入或提交问题。', error_code: 'THINKING_NOT_ENABLED', thinking: 'unverified-on', quota: { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' } })
  const chat = makeHost(c)
  const r = await chat.execute({ prompt: '需要深度思考的问题' }, {})
  assert.equal(r.ok, false)
  assert.equal(r.status, 'failed')
  assert.equal(r.error_code, 'THINKING_NOT_ENABLED')
  assert.equal(r.thinking, 'unverified-on')
  assert.equal(r.thinking_requested, undefined, '未提交的失败不伪造 requested=true 的完成结果')
  assert.equal('autoThinking' in c.calls[0].payload, false)
  const txt = chat.output.render({}, r)[0].text
  assert.match(txt, /错误码：THINKING_NOT_ENABLED/)
  assert.match(txt, /没有输入或提交问题/)
  assert.doesNotMatch(txt, /强制开启 →/)
})

test('工具层拒绝已移除的 thinking 参数、非法 session 及与 job_id 混用，不启动子进程', async () => {
  const c = makeCollector()
  const chat = makeHost(c)
  for (const val of [16384, 20000, 4000]) await assert.rejects(() => chat.execute({ prompt: 'x', thinking_budget: val }), /thinking_budget 不是模型参数.*不接受调用方选择或关闭/)
  for (const val of [true, false, 'yes', null]) {
    await assert.rejects(() => chat.execute({ prompt: 'x', thinking: val }), /thinking 已移除：qwen_ai_chat 每次提问都强制开启深度思考，不接受调用方选择或关闭/)
  }
  await assert.rejects(() => chat.execute({ prompt: 'x', session: 'same' }), /session 只能是 fresh 或 continue/)
  await assert.rejects(() => chat.execute({ job_id: 'qwen-old', session: 'fresh' }), /只用于带 prompt/)
  await assert.rejects(() => chat.execute({ cancel_job_id: 'qwen-old', session: 'fresh' }), /只用于带 prompt/)
  assert.equal(c.calls.length, 0)
})

test('generating 输出与渲染带心跳/额度：等待首段正文不被误称为已产出，剩余<=5提示省用', async () => {
  const c = makeCollector('generating')
  c.extra = {
    heartbeat: { phase: 'awaiting-output', streamActive: true, sseBytes: 512, idleMs: 120, thinkingBytes: 1024, thinkingIdleMs: 68000, hiddenThinking: 'must not leak', thoughtText: '绝不能泄漏的思考正文' },
    quota: { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network', capturedAt: 123 },
  }
  const chat = makeHost(c)
  const r = await chat.execute({ prompt: '一个很长的代码任务' }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'generating')
  assert.deepEqual(r.heartbeat, { phase: 'awaiting-output', stream_active: true, sse_bytes: 512, idle_ms: 120, thinking_bytes: 1024, thinking_idle_ms: 68000 })
  assert.doesNotMatch(JSON.stringify(r), /must not leak|绝不能泄漏/)
  assert.deepEqual(r.quota, { used: 16, limit: 20, remaining: 4, exhausted: false, source: 'page_network' })
  assert.equal('answer' in r, false)
  const txt = chat.output.render({}, r)[0].text
  assert.match(txt, /心跳：等待首段正文（可能正在深度思考或服务端缓冲） · 回答流在途 · SSE 已收 512 字节 · 距最近网络活动 120 ms · 已观测思考区 1024 字节 · 思考字节已 68000 ms 未增长/)
  assert.match(txt, /thinking_bytes：续取时它持续增大＝思考仍在产出，继续等待即可/)
  assert.match(txt, /thinking_bytes 长时间不增长、thinking_idle_ms 持续增大，说明思考输出已停滞.*interrupt_job_id: "qwen-/s)
  assert.match(txt, /访客额度剩 4 次（已用 16 \/ 20）——次数已不多，避免无谓重试/)
  assert.match(txt, /这不是输出截断，也不是失败/)
  assert.doesNotMatch(txt, /must not leak/)
})

test('失败输出保留插件专属 error_code、真实额度和建议；额度耗尽说明本次未发出并指向 new_visitor 新访客', async () => {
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
  assert.match(txt, /本次在当前访客上下文提交前被拦截：问题没有发出、没有被回答，也没有新增消耗/)
  assert.match(txt, /不要在原上下文反复重试/)
  assert.match(txt, /要继续可显式使用 new_visitor:true 新开隔离访客上下文重提原问题（新访客从 0 计次）/)
  assert.match(txt, /原访客额度不会恢复；也可由用户登录/)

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


test('失败输出映射页面 error_detail 原文：error 附带详情、外层错误码/RequestId 不覆盖，渲染两种分支都显示且不重复', async () => {
  const detail = '{"code":"DataInspectionFailed","message":"<400> InternalError.Algo.DataInspectionFailed: Output data may contain inappropriate content.","request_id":"7794b876-74f6-40f8-929a-1b8dd224fff2"}'
  const outer = '15d2f9d0-68ca-478f-bdb4-7de8645496b5'
  const formatted = '千问 AI 平台生成失败：抱歉，我无法回答这个问题（错误码：10042000，RequestId：' + outer + '）\n错误详情：' + detail
  const c = makeCollector('failed')
  c.raw = (payload) => ({ type: 'result', jobId: payload.jobId, ok: false, status: 'failed', error: formatted, error_code: '10042000', request_id: outer, error_detail: detail, ignored_error_detail: 'drop me' })
  const chat = makeHost(c)
  const r = await chat.execute({ prompt: '请评审附件' }, {})
  assert.equal(r.ok, false)
  assert.equal(r.error, formatted)
  assert.equal(r.error_code, '10042000', '外层错误码不能被内层 DataInspectionFailed 取代')
  assert.equal(r.request_id, outer, 'request_id 仍保留页面外层值')
  assert.equal(r.error_detail, detail, 'error_detail 保留面板 JSON 原文及内层 request_id')
  assert.deepEqual(JSON.parse(r.error_detail), { code: 'DataInspectionFailed', message: '<400> InternalError.Algo.DataInspectionFailed: Output data may contain inappropriate content.', request_id: '7794b876-74f6-40f8-929a-1b8dd224fff2' })
  assert.equal('ignored_error_detail' in r, false)
  const schema = chat.output.schema.properties.error_detail
  assert.equal(schema.type, 'string')
  assert.match(schema.description, /页面「错误详情」面板有内容时出现.*通常是后端返回的 JSON.*DataInspectionFailed.*外层.*仍是页面外层错误码与外层 RequestId.*不会从正常回答正文或隐藏思考里提取.*8000 字符.*截断/s)
  assert.match(chat.description, /页面「错误详情」面板有内容时还会返回 error_detail.*通常是后端 JSON.*内层 code\/request_id.*分别保留/s)
  const plainRendered = chat.output.render({}, r)[0].text
  assert.ok(plainRendered.includes('错误详情：' + detail), '无部分正文的失败渲染必须带出错误详情原文')
  assert.equal(plainRendered.split(detail).length - 1, 1, 'error 已带详情时渲染不得重复粘贴')
  assert.match(plainRendered, /DataInspectionFailed.*Output data may contain inappropriate content/s)
  assert.doesNotMatch(plainRendered, /已保留部分输出/)
  const savedRendered = chat.output.render({}, { ...r, saved_path: 'C:/snapshots/part.md', saved_chars: 9, partial_output: '部分正文', partial_chars: 4 })[0].text
  assert.ok(savedRendered.includes('错误详情：' + detail))
  assert.equal(savedRendered.split(detail).length - 1, 1)
  assert.match(savedRendered, /已保留部分输出：9 字符.*部分正文/s)
  const mappedOnly = chat.output.render({}, { ok: false, status: 'failed', error: '外层残留的泛化失败说明', error_code: '10042000', request_id: outer, error_detail: detail })[0].text
  assert.ok(mappedOnly.includes('错误详情：' + detail), 'error_detail 映射存在时即使 error 文案没附带原文，渲染也要补出')
  const noDetail = chat.output.render({}, { ok: false, status: 'failed', error: '只有外层错误（错误码：E_OUTER，RequestId：req-1）', error_code: 'E_OUTER', request_id: 'req-1' })[0].text
  assert.doesNotMatch(noDetail, /错误详情：/)
})

test('真实收集子进程的事件把 error_detail 原样送到 runScript；非页面错误不带该字段', async () => {
  const detail = '{"code":"DataInspectionFailed","message":"<400> InternalError.Algo.DataInspectionFailed: Output data may contain inappropriate content.","request_id":"7794b876-74f6-40f8-929a-1b8dd224fff2"}'
  const payload = { jobId: 'job-page-error-detail', prompt: '会触发平台错误的问题', mode: 'failed-immediate', errorDetail: detail }
  const r = await runScript({ file: process.execPath, env: process.env }, payload, { timeoutMs: 2000 }, COLLECTOR_FIXTURE)
  assert.equal(r.stage, 'result')
  assert.equal(r.result.ok, false)
  assert.equal(r.result.error_code, 'SSE_TRANSPORT')
  assert.equal(r.result.error_detail, detail)
  assert.ok(r.result.error.endsWith('\n错误详情：' + detail))
  const payloadNoDetail = { jobId: 'job-page-error-plain', mode: 'failed-immediate' }
  const plain = await runScript({ file: process.execPath, env: process.env }, payloadNoDetail, { timeoutMs: 2000 }, COLLECTOR_FIXTURE)
  assert.equal(plain.result.ok, false)
  assert.equal('error_detail' in plain.result, false)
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
    "setTimeout(() => emit({type:'result',jobId:p.jobId,ok:true,status:'completed',answer:'done',thinking:'clicked-on',thinking_requested:true,quota:{used:15,limit:20,remaining:5,exhausted:false,source:'page_network'},usage:{inputTokens:1,outputTokens:1,totalTokens:2}}), 65)",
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
  assert.equal(raw.thinking_requested, true)
  assert.equal(raw.thinking, 'clicked-on')
  assert.equal(raw.quota.remaining, 5)
})

test('tools/chat.mjs 不再提供 --thinking，新增 --thinking-budget 默认配置；旧开关、越界预算与非法枚举在连接 Chrome 之前被拒绝', () => {
  const help = spawnSync(process.execPath, [CHAT, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.doesNotMatch(help.stdout, /--thinking\s/)
  assert.match(help.stdout, /--thinking-budget <整数>.*默认 16384，范围 1\.\.32768/)
  assert.match(help.stdout, /--session <模式>/)
  assert.match(help.stdout, /--new-visitor/)
  const removedThink = spawnSync(process.execPath, [CHAT, '--thinking', 'off'], { encoding: 'utf8' })
  assert.equal(removedThink.status, 2)
  assert.match(removedThink.stderr, /未知参数/)
  const badBudget = spawnSync(process.execPath, [CHAT, '--thinking-budget', '40000'], { encoding: 'utf8' })
  assert.equal(badBudget.status, 2)
  assert.match(badBudget.stderr, /只接受 1\.\.32768 的整数/)
  const badSess = spawnSync(process.execPath, [CHAT, '--session', 'same'], { encoding: 'utf8' })
  assert.equal(badSess.status, 2)
  assert.match(badSess.stderr, /只接受 fresh 或 continue/)
  const badVisitor = spawnSync(process.execPath, [CHAT, '--stdin-json'], { input: JSON.stringify({ prompt: 'x', newVisitor: 'yes', autoLaunch: false, cdpPort: 65533 }), encoding: 'utf8' })
  assert.equal(badVisitor.status, 1)
  assert.match(badVisitor.stdout + badVisitor.stderr, /newVisitor 必须是布尔值/)
  const badBudgetIn = spawnSync(process.execPath, [CHAT, '--stdin-json'], { input: JSON.stringify({ prompt: 'x', thinkingBudget: 1.5, autoLaunch: false, cdpPort: 65533 }), encoding: 'utf8' })
  assert.equal(badBudgetIn.status, 1)
  assert.match(badBudgetIn.stdout + badBudgetIn.stderr, /thinkingBudget 只接受 1\.\.32768 的整数/)
  const mixed = spawnSync(process.execPath, [CHAT, '--prompt', 'x', '--new-visitor', '--session', 'continue', '--cdp', '65533'], { encoding: 'utf8' })
  assert.equal(mixed.status, 1)
  assert.match(mixed.stdout + mixed.stderr, /不能与 session=continue 同用/)
  const src = fs.readFileSync(CHAT, 'utf8')
  assert.doesNotMatch(src, /autoThinking|case '--thinking'/, 'CLI 与 stdin 都不再接受思考模式开关')
  assert.match(src, /thinkingBudget: DEFAULT_THINKING_BUDGET/)
  assert.match(src, /thinkingBudget: opts\.thinkingBudget/)
  assert.match(src, /thinking_budget: Number\(r\.thinkingBudget\)/)
  const timerAt = src.indexOf('progressTimer = setInterval')
  const refreshAt = src.indexOf('await bridge.refreshQuota().catch', timerAt)
  const guardAt = src.indexOf('if (!progressTimer) return', refreshAt)
  const quotaAt = src.indexOf('const liveQuota = bridge.readQuota()', guardAt)
  const beatAt = src.indexOf('heartbeat: bridge.readHeartbeat', quotaAt)
  assert.ok(timerAt > 0 && refreshAt > timerAt && guardAt > refreshAt && quotaAt > guardAt && beatAt > quotaAt, '周期上报必须先读页面、确认任务仍在收集，再采样额度与心跳')
  const catchAt = src.lastIndexOf("catch (e)")
  assert.ok(src.indexOf('const failureHeartbeat = bridge?.readHeartbeat', catchAt) > catchAt)
  assert.ok(src.indexOf('heartbeat: failureHeartbeat', catchAt) > catchAt, '失败结果必须保留最后的只读心跳')
  assert.match(src.slice(catchAt), /page\?\.errorDetail \? \{ error_detail: String\(page\.errorDetail\) \}/, '失败事件必须把页面错误详情原文一并交给父进程')
})


test('真实收集子进程上报的页面 error_detail 经 runScript 和 qwen_ai_chat 到达工具返回，无需第二次读取页面或快照', async () => {
  const detail = '{"code":"DataInspectionFailed","message":"<400> InternalError.Algo.DataInspectionFailed: Output data may contain inappropriate content.","request_id":"7794b876-74f6-40f8-929a-1b8dd224fff2"}'
  const c = { calls: [], runScript: (runtime, payload, opts) => { c.calls.push(payload); return runScript({ file: process.execPath, env: process.env }, { ...payload, mode: 'failed-immediate', errorDetail: detail }, opts, path.join(HERE, 'fixtures', 'fake-collector.mjs')) } }
  const chat = makeHost(c)
  const r = await chat.execute({ prompt: '触发页面错误详情' }, {})
  assert.equal(c.calls.length, 1)
  assert.equal(r.ok, false)
  assert.equal(r.status, 'failed')
  assert.equal(r.error_code, 'SSE_TRANSPORT')
  assert.equal(r.request_id, 'req-fixture')
  assert.equal(r.error_detail, detail)
  assert.ok(r.error.includes('错误详情：' + detail))
  const txt = chat.output.render({}, r)[0].text
  assert.ok(txt.includes('错误详情：' + detail))
  assert.equal(txt.split(detail).length - 1, 1)
})
test('随包发布的 cordis.patch.yml 不再关闭深度思考，并注明强制开启、旧 autoThinking 键被忽略', () => {
  const yml = fs.readFileSync(path.join(HERE, '..', 'cordis.patch.yml'), 'utf8')
  assert.doesNotMatch(yml, /autoThinking:\s*false/)
  assert.match(yml, /深度思考已强制开启/)
  assert.match(yml, /忽略.*autoThinking|autoThinking.*忽略/s)
  assert.match(yml, /实际状态以结果中的 thinking 为准/)
})
