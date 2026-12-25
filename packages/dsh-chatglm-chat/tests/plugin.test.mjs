import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

import { apply, resolveConfig, mapSavedFields, runScript, name, inject } from '../lib/index.js'
import { AnswerCheckpoint, DEFAULT_CHECKPOINT_DIR, checkpointKey, discardCheckpoint, normalizeCheckpointError } from '../lib/checkpoint.mjs'

const COLLECTOR_FIXTURE = fileURLToPath(new URL('./fixtures/fake-collector.mjs', import.meta.url))
import { ChatGlmBridge, selectChatMode, parseStreamFailure, formatStreamFailure, buildFileBlock, DEFAULT_PORT, DEFAULT_HOME, MAX_MESSAGE_CHARS, isCdpAlive } from '../lib/bridge.mjs'

/** 记录注册了哪些工具的假 ctx。 */
function fakeCtx() {
  const tools = []
  return {
    tools: { register: (t) => { tools.push(t); return () => {} } },
    registered: tools,
  }
}

test('插件元信息', () => {
  assert.equal(name, 'dsh-chatglm-chat')
  assert.deepEqual(inject, ['tools'])
})

test('resolveConfig 接受覆盖，并拒绝无效数值', () => {
  const c = resolveConfig({
    cdpPort: 9444,
    timeoutMs: 90000,
    autoLaunch: false,
    appMode: false,
    profileDir: '  D:\\tmp\\profile  ',
    saveDir: '  C:\\temp\\chatglm-saved  ',
  })
  assert.equal(c.cdpPort, 9444)
  assert.equal(c.timeoutMs, 90000)
  assert.equal(c.autoLaunch, false)
  assert.equal(c.appMode, false)
  assert.equal(c.profileDir, 'D:\\tmp\\profile')
  assert.equal(c.saveDir, path.resolve('C:\\temp\\chatglm-saved'))

  const bad = resolveConfig({ cdpPort: -1, timeoutMs: 'x' })
  assert.equal(bad.cdpPort, DEFAULT_PORT)
  assert.equal(bad.timeoutMs, 180000)
})

test('enabled:false 时一个工具都不注册', () => {
  const ctx = fakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(ctx.registered.length, 0)
})

test('注册 chatglm_chat 与 chatglm_status', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  assert.deepEqual(ctx.registered.map((t) => t.name).sort(), ['chatglm_chat', 'chatglm_status'])
})

test('chatglm_chat 的 schema 声明新提问、续取与取消参数', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'chatglm_chat')
  // prompt 和 job_id/cancel_job_id 互斥，由 execute 校验；schema 不能强制必填 prompt。
  assert.deepEqual(chat.parameters.required, [])
  assert.equal(chat.parameters.properties.prompt.type, 'string')
  assert.equal(chat.parameters.properties.job_id.type, 'string')
  assert.equal(chat.parameters.properties.cancel_job_id.type, 'string')
  assert.equal(chat.parameters.properties.files.type, 'array')
  assert.equal(chat.parameters.properties.files.items.type, 'string')
  assert.equal(chat.parameters.properties.timeout_ms.type, 'number')
  assert.equal(chat.parameters.additionalProperties, false)
})

test('buildFileBlock 拼出带路径标记的文件块', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatglm-test-'))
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

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatglm-dir-'))
  try {
    assert.throws(() => buildFileBlock([dir]), /目录/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('ask 拒绝空 prompt', async () => {
  const b = new ChatGlmBridge({ port: 65530 })
  await assert.rejects(() => b.ask({ prompt: '   ' }), /prompt 不能为空/)
})

test('status 在端口不通时如实报告', async () => {
  const b = new ChatGlmBridge({ port: 65529, autoLaunch: false })
  const s = await b.status()
  assert.equal(s.cdpAlive, false)
  assert.equal(s.port, 65529)
  assert.equal(s.pageFound, false)
  assert.equal(typeof s.chromeExeExists, 'boolean')
})

test('isGenerating 看可见的停止按钮；找不到或探测失败时保守地当作仍在生成', async () => {
  const b = new ChatGlmBridge({ port: 65533 })
  b.session = { evaluate: async () => true }
  assert.equal(await b.isGenerating(), true)
  b.session = { evaluate: async () => false }
  assert.equal(await b.isGenerating(), false)
  b.session = { evaluate: async () => { throw new Error('CDP closed') } }
  assert.equal(await b.isGenerating(), true)
})

test('waitAnswer 正文停住但还在生成时不能提前返回，续写后拿到全文', async () => {
  const b = new ChatGlmBridge({ port: 65533 })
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

test('waitAnswer 在按钮判据没命中时由在途 回答流兜底，流结束后才返回', async () => {
  const b = new ChatGlmBridge({ port: 65533 })
  const t0 = Date.now()
  const phase = () => {
    const dt = Date.now() - t0
    if (dt < 150) return { text: '已有正文但 回答流还没结束', stream: true }
    return { text: '已有正文但 回答流还没结束，后面还有内容。', stream: false }
  }
  b.readAnswer = async () => ({ count: 1, text: phase().text })
  b.isGenerating = async () => false
  b.isStreamActive = () => phase().stream
  const r = await b.waitAnswer({ baselineCount: 0, timeoutMs: 1500, settleMs: 40, pollMs: 10 })
  assert.equal(r.truncated, false)
  assert.match(r.text, /后面还有内容/)
})

test('waitAnswer 到等待上限仍在生成时返回 generating，不标 truncated 也不谎报完整', async () => {
  const b = new ChatGlmBridge({ port: 65533 })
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

test('waitAnswer 到期时按钮没命中但有 回答流在途：仍算 generating，不算截断', async () => {
  const b = new ChatGlmBridge({ port: 65533 })
  b.readAnswer = async () => ({ count: 1, text: '' })
  b.isGenerating = async () => false
  b.isStreamActive = () => true
  const r = await b.waitAnswer({ baselineCount: 0, timeoutMs: 60, settleMs: 20, pollMs: 10 })
  assert.equal(r.status, 'generating')
  assert.equal(r.partialChars, 0)
  assert.equal(r.truncated, undefined)
})

test('waitAnswer 到期时页面空闲且没有正文：如实报没有回答，不无限当生成中', async () => {
  const b = new ChatGlmBridge({ port: 65533 })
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

test('ask 发现页面上有本进程不知道的生成时拒绝 newChat，避免覆盖原回答', async () => {
  const b = new ChatGlmBridge({ port: 65533 })
  let navigated = 0
  b.isGenerating = async () => true
  b.newChat = async () => { navigated++; return true }
  await assert.rejects(() => b.ask({ prompt: '继续' }), /不属于当前可续取的任务.*不要发「继续」/)
  assert.equal(navigated, 0)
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
  assert.match(final.error, /collector failed: STREAM_INTERRUPTED/)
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

/** 模拟收集子进程从 tools/chat.mjs 打出来的 completed result 事件。 */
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
  return { chat: ctx.registered.find((t) => t.name === 'chatglm_chat'), stopped }
}

const sleepTick = () => new Promise((r) => setImmediate(r))

test('chatglm_chat 输出 schema 与 render 明确区分 generating / completed / cancelled', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'chatglm_chat')
  const props = chat.output.schema.properties
  assert.deepEqual(props.status.enum, ['completed', 'generating', 'cancelled', 'failed'])
  for (const k of ['job_id', 'waited_ms', 'partial_chars', 'answer', 'truncated', 'error']) assert.ok(props[k], '缺少字段 ' + k)

  const pendingText = chat.output.render({}, { ok: true, status: 'generating', job_id: 'chatglm-abc', waited_ms: 300040, partial_chars: 18432 })[0].text
  assert.match(pendingText, /仍在生成/)
  assert.match(pendingText, /不是输出截断/)
  assert.match(pendingText, /不要发「继续」/)
  assert.match(pendingText, /chatglm-abc/)
  assert.match(pendingText, /chatglm_chat\(\{ job_id: chatglm-abc, timeout_ms: 60000 \}\)/)

  const cancelledText = chat.output.render({}, { ok: true, status: 'cancelled', job_id: 'chatglm-abc' })[0].text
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
  assert.match(r.job_id, /^chatglm-[0-9a-f-]+$/)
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

test('同一 job 最终失败：任务状态 failed，错误原文可续取也可缓存，不再标 generating', async () => {
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  const first = await chat.execute({ prompt: '长问题' }, {})
  c.finish(0, { ok: false, error: '智谱清言生成失败：网络连接中断（错误码：STREAM_INTERRUPTED，RequestId：req-final）' })
  const failed = await chat.execute({ job_id: first.job_id, timeout_ms: 1000 }, {})
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /错误码：STREAM_INTERRUPTED.*RequestId：req-final/)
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

  await assert.rejects(() => chat.execute({ job_id: id, prompt: '重复' }, {}), /不能同时传 prompt、files/)
  await assert.rejects(() => chat.execute({ job_id: id, files: ['/abs/x'] }, {}), /不能同时传 prompt、files/)
  await assert.rejects(() => chat.execute({ cancel_job_id: id, prompt: '重复' }, {}), /不能和 prompt、job_id、model 或 reasoning_effort 同时使用/)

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
  const a = await chat.execute({ job_id: 'chatglm-does-not-exist' }, {})
  assert.equal(a.ok, false)
  assert.equal(a.status, 'failed')
  assert.match(a.error, /找不到任务 chatglm-does-not-exist/)
  assert.match(a.error, /不要发「继续」|不要.*重复提问/)
  const b = await chat.execute({ cancel_job_id: 'chatglm-expired' }, {})
  assert.equal(b.ok, false)
  assert.match(b.error, /找不到任务 chatglm-expired/)
  assert.equal(c.calls.length, 0)
})

test('首次子进程尚未交出 generating 时并发新 prompt 被拒；原调用正常完成', async () => {
  const ctx = fakeCtx()
  let release
  let calls = 0
  apply(ctx, { timeoutMs: 180000,  }, {
    getRuntime: () => ({ file: 'fake-node-not-spawned', env: {} }),
    runScript: async () => { calls++; return await new Promise((r) => { release = r }) },
  })
  const chat = ctx.registered.find((t) => t.name === 'chatglm_chat')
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

test('取消过程不支持时仍丢弃本地任务并杀收集进程，新提问不再被旧任务挡住', async () => {
  const c = makeFakeCollector()
  const ctx = fakeCtx()
  apply(ctx, {}, {
    runScript: c.runScript,
    getRuntime: () => ({ file: 'fake-node', env: {} }),
    stopGenerating: async () => { throw new Error('page gone') },
  })
  const chat = ctx.registered.find((t) => t.name === 'chatglm_chat')
  const first = await chat.execute({ prompt: '长问题' }, {})
  const r = await chat.execute({ cancel_job_id: first.job_id }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'cancelled')
  assert.deepEqual(c.kills, [first.job_id])
})

test('新任务同时带 prompt 和 jobId 仍走 ask 提交，只有不带 prompt 的 jobId 才走只读 poll', () => {
  // 插件父进程给新任务也带 jobId 关联事件和快照；若按 jobId 真假分流，会静默变成只读轮询，
  // 页面根本不提交文本，工具却一直说仍在生成。这是真实实例抓到的回归。
  assert.equal(selectChatMode({ prompt: '长问题', jobId: 'chatglm-new-1' }), 'ask')
  assert.equal(selectChatMode({ prompt: '  长问题  ', jobId: 'chatglm-new-2' }), 'ask')
  assert.equal(selectChatMode({ prompt: '', jobId: 'chatglm-old' }), 'poll')
  assert.equal(selectChatMode({ jobId: 'chatglm-old' }), 'poll')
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
  assert.equal(checkpointKey('chatglm-abc_123'), 'job-chatglm-abc_123')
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

test('waitAnswer 确认稳定完成后，把完整最终正文写成 completed 快照而不是较早的草稿', async (t) => {
  const cp = new AnswerCheckpoint({ dir: checkpointDir(t), jobId: 'job-wait-complete' })
  const b = new ChatGlmBridge({ port: 65533 })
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

test('渲染区分可恢复的部分快照、完整备份与写盘警告，不把警告说成已完整落盘', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'chatglm_chat')
  const err = '智谱清言生成失败：网络连接中断，请检查网络后重试。（错误码：STREAM_INTERRUPTED，RequestId：req-render）'
  const failed = chat.output.render({}, { ok: false, status: 'failed', error: err, saved_path: 'C:\\snapshots\\part.md', saved_chars: 1234, error_code: 'STREAM_INTERRUPTED', request_id: 'req-render' })[0].text
  assert.match(failed, /调用失败：.*STREAM_INTERRUPTED.*req-render/)
  assert.match(failed, /已保留部分输出：1234 字符，磁盘快照：C:\\snapshots\\part\.md/)
  assert.match(failed, /不是完整 answer，也不是上游确认截断/)
  assert.match(failed, /先读取 saved_path/)
  assert.match(failed, /不要只发「继续」/)
  assert.doesNotMatch(failed, /写入有警告/)

  const failedWarn = chat.output.render({}, { ok: false, status: 'failed', error: err, saved_path: 'C:\\snapshots\\part.md', saved_chars: 1200, save_error: 'EPERM: state.json locked' })[0].text
  assert.match(failedWarn, /已保留部分输出：1200 字符/)
  assert.match(failedWarn, /写入有警告：EPERM: state\.json locked/)
  assert.match(failedWarn, /核对实际内容/)
  const failedNoDisk = chat.output.render({}, { ok: false, status: 'failed', error: err, save_error: 'EACCES: denied' })[0].text
  assert.match(failedNoDisk, /调用失败/)
  assert.match(failedNoDisk, /写入有警告：EACCES: denied/)
  assert.doesNotMatch(failedNoDisk, /已保留部分输出/)

  const gen = chat.output.render({}, { ok: true, status: 'generating', job_id: 'chatglm-g', waited_ms: 300000, partial_chars: 2000, saved_path: 'C:\\snapshots\\live.md', saved_chars: 1800 })[0].text
  assert.match(gen, /仍在生成/)
  assert.match(gen, /已边输出边落盘：1800 字符 · C:\\snapshots\\live\.md/)
  assert.match(gen, /实时快照/)
  assert.doesNotMatch(gen, /写入有警告/)
  const genWarn = chat.output.render({}, { ok: true, status: 'generating', job_id: 'chatglm-g', waited_ms: 300000, partial_chars: 2000, saved_path: 'C:\\snapshots\\live.md', saved_chars: 1800, save_error: 'EPERM: busy' })[0].text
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
  c.stageExtra = { savedPath: 'C:/snapshots/chatglm-progress.md', savedChars: 300, saveError: 'EPERM: metadata locked' }
  const { chat } = makeChatHost(c)
  const first = await chat.execute({ prompt: '请写很长的回答' }, {})
  assert.equal(first.ok, true)
  assert.equal(first.status, 'generating')
  assert.equal(first.partial_chars, 321)
  assert.equal(first.saved_path, 'C:/snapshots/chatglm-progress.md')
  assert.equal(first.saved_chars, 300)
  assert.equal(first.save_error, 'EPERM: metadata locked')
  assert.equal('answer' in first, false)
  assert.equal('truncated' in first, false)
  const text = chat.output.render({}, first)[0].text
  assert.match(text, /已边输出边落盘：300 字符/)
  assert.match(text, /写入有警告：EPERM: metadata locked/)
  assert.match(text, /原任务仍以后台收集的最终完整 result 为准/)
})

test('completed 输出保留最终快照备份路径并提示已另存，不混入 generating 或 truncated', async () => {
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  const first = await chat.execute({ prompt: '长问题' }, {})
  const id = first.job_id
  c.finish(0, { ...rawCompleted(id), saved_path: 'C:/snapshots/chatglm-full.md', saved_chars: 19 })
  const done = await chat.execute({ job_id: id, timeout_ms: 1000 }, {})
  assert.equal(done.ok, true)
  assert.equal(done.status, 'completed')
  assert.equal(done.answer, '最终完整回答，收尾 END。')
  assert.equal(done.saved_path, 'C:/snapshots/chatglm-full.md')
  assert.equal(done.saved_chars, 19)
  assert.equal('save_error' in done, false)
  assert.equal('truncated' in done, true)
  assert.equal(done.truncated, false)
  const rendered = chat.output.render({}, done)[0].text
  assert.match(rendered, /完整回答已另存：C:\/snapshots\/chatglm-full\.md（19 字符）/)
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
  const payload = { jobId: 'job-saved-progress', prompt: '长问题', mode: 'handoff-failed-saved', savedPath, savedChars: 12345, saveError: 'EPERM: metadata locked', delayMs: 40 }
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
  assert.match(final.error, /STREAM_INTERRUPTED.*RequestId：req-fixture/)
  assert.equal(final.saved_path, savedPath)
  assert.equal(final.saved_chars, 12345)
  assert.equal(final.save_error, 'EPERM: metadata locked')
  assert.equal(final.error_code, 'STREAM_INTERRUPTED')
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
  apply(ctx, { timeoutMs: 180000,  }, {
    getRuntime: () => ({ file: process.execPath, env: process.env }),
    runScript: async (runtime, payload, opts) => {
      spawns++
      const stage = await runScript(runtime, { ...payload, mode: 'handoff-progress', savedPath, progressDelayMs: 20, progressChars: 155, progressSavedChars: 144, delayMs: 800 }, opts, COLLECTOR_FIXTURE)
      stageRef = stage
      return stage
    },
    stopGenerating: async () => {},
  })
  const chat = ctx.registered.find((t) => t.name === 'chatglm_chat')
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

test('runScript 在没有 generating 阶段时直接收到带快照的失败结果也不丢字段', async () => {
  const savedPath = 'C:/snapshots/chatglm-immediate.md'
  const payload = { jobId: 'job-fail-immediate', prompt: '短问题', mode: 'failed-immediate', savedPath, savedChars: 512 }
  const r = await runScript({ file: process.execPath, env: process.env }, payload, { timeoutMs: 2000 }, COLLECTOR_FIXTURE)
  assert.equal(r.stage, 'result')
  assert.equal(r.result.ok, false)
  assert.equal(r.result.status, 'failed')
  assert.equal(r.result.jobId, 'job-fail-immediate')
  assert.match(r.result.error, /STREAM_INTERRUPTED.*req-fixture/)
  assert.equal(r.result.saved_path, savedPath)
  assert.equal(r.result.saved_chars, 512)
  assert.equal(r.result.error_code, 'STREAM_INTERRUPTED')
  assert.equal(r.result.request_id, 'req-fixture')
})

test('模型/思考强度全链路：显式参数规范化后下发，generating 与 completed 都带出实际应用值', async () => {
  const c = makeFakeCollector()
  c.stageExtra = { model: 'glm-5.3', model_name: 'GLM-5.3', reasoning_effort: 'max', reasoning_effort_name: '极致' }
  const { chat } = makeChatHost(c)
  const r = await chat.execute({ prompt: '用旗舰模型认真回答', model: ' GLM-5.3 ', reasoning_effort: '极致' }, {})
  assert.equal(r.ok, true)
  assert.equal(r.status, 'generating')
  assert.equal(r.model, 'glm-5.3')
  assert.equal(r.model_name, 'GLM-5.3')
  assert.equal(r.reasoning_effort, 'max')
  assert.equal(r.reasoning_effort_name, '极致')
  assert.equal(r.answer, undefined, 'generating 仍不能带半截 answer')
  assert.equal(c.calls.length, 1)
  assert.equal(c.calls[0].payload.model, 'glm-5.3')
  assert.equal(c.calls[0].payload.reasoningEffort, 'max')
  const raw = { ...rawCompleted(r.job_id), model: 'glm-5.3', model_name: 'GLM-5.3', reasoning_effort: 'max', reasoning_effort_name: '极致' }
  c.finish(0, raw)
  await sleepTick(); await sleepTick()
  const done = await chat.execute({ job_id: r.job_id, timeout_ms: 60000 }, {})
  assert.equal(done.ok, true)
  assert.equal(done.status, 'completed')
  assert.equal(done.model, 'glm-5.3')
  assert.equal(done.reasoning_effort_name, '极致')
  assert.match(done.answer, /END/)
  const text = chat.output.render({}, done)[0].text
  assert.match(text, /GLM-5\.3 · 思考强度 极致/)
})

test('插件配置可固定默认模型与档位，单次工具参数优先覆盖；未指定且配置为空时留空沿用页面', async () => {
  const c = makeFakeCollector()
  const configured = makeChatHost(c, {}, { model: 'GLM-5.3', reasoningEffort: '极致' }).chat
  await configured.execute({ prompt: '用插件默认值' }, {})
  assert.equal(c.calls[0].payload.model, 'glm-5.3')
  assert.equal(c.calls[0].payload.reasoningEffort, 'max')
  const c2 = makeFakeCollector()
  const configured2 = makeChatHost(c2, {}, { model: 'GLM-5.3', reasoningEffort: '极致' }).chat
  await configured2.execute({ prompt: '本次覆盖', model: 'flash', reasoning_effort: '快速' }, {})
  assert.equal(c2.calls[0].payload.model, 'glm-5.3-flash')
  assert.equal(c2.calls[0].payload.reasoningEffort, 'low')
  const c3 = makeFakeCollector()
  const plain = makeChatHost(c3).chat
  await plain.execute({ prompt: '沿用页面现值' }, {})
  assert.equal(c3.calls[0].payload.model, '')
  assert.equal(c3.calls[0].payload.reasoningEffort, '')
})

test('续取或取消时拒绝换模型/改档位；活动任务继续保持原选择，不启动新收集', async () => {
  const c = makeFakeCollector()
  const { chat } = makeChatHost(c)
  const r = await chat.execute({ prompt: '长回答', model: 'GLM-5.3-Flash', reasoning_effort: 'low' }, {})
  assert.equal(r.status, 'generating')
  await assert.rejects(() => chat.execute({ job_id: r.job_id, model: 'GLM-5.3' }, {}), /不能同时传.*model/)
  await assert.rejects(() => chat.execute({ job_id: r.job_id, reasoning_effort: 'max' }, {}), /只在提问时选定/)
  await assert.rejects(() => chat.execute({ cancel_job_id: r.job_id, model: 'flash' }, {}), /cancel_job_id 不能和.*model/)
  await assert.rejects(() => chat.execute({ cancel_job_id: r.job_id, reasoning_effort: 'high' }, {}), /cancel_job_id 不能和.*reasoning_effort/)
  assert.equal(c.calls.length, 1, '不得为改选模型另起收集子进程')
  assert.equal(c.kills.length, 0)
  c.finish(0, rawCompleted(r.job_id))
  await sleepTick(); await sleepTick()
})

test('失败结果也保留已实际应用的模型与档位，并带 LOGIN_REQUIRED 错误码与恢复快照', async () => {
  const c = makeFakeCollector()
  c.stageExtra = { model: 'glm-5.3', model_name: 'GLM-5.3', reasoning_effort: 'max', reasoning_effort_name: '极致' }
  const { chat } = makeChatHost(c)
  const r = await chat.execute({ prompt: '平台要求登录', model: 'GLM-5.3', reasoning_effort: 'max' }, {})
  assert.equal(r.status, 'generating')
  c.finish(0, {
    type: 'result', jobId: r.job_id, ok: false, status: 'failed',
    error: '智谱清言要求登录：请在专用窗口手动完成登录后重试。',
    error_code: 'LOGIN_REQUIRED', saved_path: 'C:/snapshots/chatglm-login.md', saved_chars: 12,
    model: 'glm-5.3', model_name: 'GLM-5.3', reasoning_effort: 'max', reasoning_effort_name: '极致',
  })
  await sleepTick(); await sleepTick()
  const done = await chat.execute({ job_id: r.job_id }, {})
  assert.equal(done.ok, false)
  assert.equal(done.status, 'failed')
  assert.equal(done.error_code, 'LOGIN_REQUIRED')
  assert.equal(done.model, 'glm-5.3')
  assert.equal(done.reasoning_effort, 'max')
  assert.equal(done.saved_path, 'C:/snapshots/chatglm-login.md')
  const text = chat.output.render({}, done)[0].text
  assert.match(text, /LOGIN_REQUIRED|要求登录/)
  assert.match(text, /本次选择：GLM-5\.3 · 思考强度 极致/)
})
