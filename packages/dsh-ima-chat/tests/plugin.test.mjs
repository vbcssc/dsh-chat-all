import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply, resolveConfig, name, inject } from '../lib/index.js'
import { ImaBridge, checkFiles, isCdpAlive, parseHistoryResponse, sessionMatches, DEFAULT_PORT, DEFAULT_HOME } from '../lib/bridge.mjs'

/** 记录注册了哪些工具的假 ctx。 */
function fakeCtx() {
  const tools = []
  return {
    tools: { register: (t) => { tools.push(t); return () => {} } },
    registered: tools,
  }
}

test('插件元信息', () => {
  assert.equal(name, 'dsh-ima-chat')
  assert.deepEqual(inject, ['tools'])
})

test('resolveConfig 给出可用默认值', () => {
  const c = resolveConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.cdpPort, DEFAULT_PORT)
  assert.equal(c.cdpPort, 9339)
  assert.ok(c.chromeExe.toLowerCase().endsWith('chrome.exe'))
  assert.equal(c.homeUrl, DEFAULT_HOME)
  assert.equal(c.homeUrl, 'https://ima.qq.com/')
  assert.equal(c.timeoutMs, 180000)
  assert.equal(c.autoLaunch, true)
  assert.equal(c.appMode, true)
  assert.equal(c.model, 'Hy4')
  assert.equal(c.thinking, 'deep')
})

test('resolveConfig 接受覆盖，并拒绝无效数值', () => {
  const c = resolveConfig({
    cdpPort: 9447,
    timeoutMs: 90000,
    autoLaunch: false,
    appMode: false,
    profileDir: '  D:\\tmp\\ima  ',
  })
  assert.equal(c.cdpPort, 9447)
  assert.equal(c.timeoutMs, 90000)
  assert.equal(c.autoLaunch, false)
  assert.equal(c.appMode, false)
  assert.equal(c.profileDir, 'D:\\tmp\\ima')

  const bad = resolveConfig({ cdpPort: -5, timeoutMs: 'x' })
  assert.equal(bad.cdpPort, DEFAULT_PORT)
  assert.equal(bad.timeoutMs, 180000)
})

test('enabled:false 时一个工具都不注册', () => {
  const ctx = fakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(ctx.registered.length, 0)
})

test('注册 ima_chat / ima_sessions / ima_status', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  assert.deepEqual(ctx.registered.map((t) => t.name).sort(), ['ima_chat', 'ima_sessions', 'ima_status'])
})

test('ima_chat 的 schema 声明 prompt / files / session / read / timeout_ms', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  const props = chat.parameters.properties
  assert.ok(props.prompt, '缺 prompt')
  assert.ok(props.files, '缺 files')
  assert.ok(props.session, '缺 session')
  assert.ok(props.timeout_ms, '缺 timeout_ms')
  // ima 是同步问答，没有异步取结果的 wait；read 是只读上一轮问答，不是异步取结果
  assert.equal(props.wait, undefined)
  assert.ok(props.read, '缺 read')
  assert.equal(props.read.type, 'boolean')
  assert.match(props.read.description, /只读/)
  assert.match(props.read.description, /session/)
  assert.ok(props.model, '缺 model')
  assert.ok(props.thinking, '缺 thinking')
  assert.deepEqual(props.thinking.enum, ['deep', 'fast'])
})

test('参数描述写清 1 万字符上限与附件走全文', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  const props = chat.parameters.properties
  assert.match(props.prompt.description, /9000|1 万/)
  assert.match(props.files.description, /全文/)
  assert.match(props.files.description, /附件上传/)
})

test('工具描述说明为什么走网页版而不是客户端', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  assert.match(chat.description, /ima 网页版/)
  assert.match(chat.description, /1 万字符|9000/)
})

test('resolveConfig 只接受 deep / fast，其余回落到默认', () => {
  assert.equal(resolveConfig({ thinking: 'fast' }).thinking, 'fast')
  assert.equal(resolveConfig({ thinking: 'deep' }).thinking, 'deep')
  assert.equal(resolveConfig({ thinking: 'slow' }).thinking, 'deep')
  assert.equal(resolveConfig({ model: '  GLM-5.3-Flash  ' }).model, 'GLM-5.3-Flash')
  // model 空串是「不动」，保留页面上当前选中的模型
  assert.equal(resolveConfig({ model: '' }).model, '')
  assert.equal(resolveConfig({}).model, 'Hy4')
})

test('参数描述写清默认模型与思考模式', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  const props = chat.parameters.properties
  assert.match(props.model.description, /Hy4/)
  assert.match(props.thinking.description, /深度|deep/)
})

test('checkFiles 校验绝对路径、存在性与目录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ima-test-'))
  const ok = path.join(dir, 'a.txt')
  fs.writeFileSync(ok, 'hello')

  assert.deepEqual(checkFiles([]), [])
  assert.deepEqual(checkFiles([ok]), [ok])
  assert.throws(() => checkFiles(['relative.txt']), /绝对路径/)
  assert.throws(() => checkFiles([path.join(dir, 'missing.txt')]), /文件不存在/)
  assert.throws(() => checkFiles([dir]), /不接受目录/)
  assert.throws(() => checkFiles(['']), /空值/)
})

test('ask 在本地挡住超过上限的 prompt（不碰页面）', async () => {
  const b = new ImaBridge({ port: 65531 })
  await assert.rejects(
    () => b.ask({ prompt: 'A'.repeat(12000) }),
    /文本太长/,
  )
})

test('ask 拒绝空 prompt', async () => {
  const b = new ImaBridge({ port: 65530 })
  await assert.rejects(() => b.ask({ prompt: '   ' }), /prompt 不能为空/)
})

test('isCdpAlive 对没开的端口返回 false', async () => {
  assert.equal(await isCdpAlive(65529), false)
})

test('currentSessionId 从 /chat/<hex> 里取 id', async () => {
  const b = new ImaBridge({ port: 65528 })
  b.session = { evaluate: async () => 'https://ima.qq.com/chat/6b1ff19a0bcb9017c260a80a2f733c45db69' }
  assert.equal(await b.currentSessionId(), '6b1ff19a0bcb9017c260a80a2f733c45db69')

  b.session = { evaluate: async () => 'https://ima.qq.com/' }
  assert.equal(await b.currentSessionId(), null)
})

test('defaultProfileDir 按机器推导，不写死用户名', () => {
  const p = ImaBridge.defaultProfileDir()
  assert.match(p, /chrome-profile-ima$/)
  // 结果由 LOCALAPPDATA 推出来，所以换台机器自然跟着变；
  // 断言「等于当前机器推出来的值」，而不是「里面不含用户名」——
  // 这台机器用户名就叫 Administrator，含它是正常的。
  const expected = path.join(
    process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local'),
    'dsh',
    'chrome-profile-ima',
  )
  assert.equal(p, expected)
})

test('ima_chat 的 session 参数既能给 id 也能给标题，不再是悬空的 read: true 描述', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  const d = chat.parameters.properties.session.description
  assert.match(d, /会话 id/)
  assert.match(d, /标题/)
  assert.doesNotMatch(d, /给 read: true 时用它定位/)
  // 工具级描述也要讲清续聊和只读两条路
  assert.match(chat.description, /read: true/)
  assert.match(chat.description, /ima_sessions/)
  assert.match(chat.description, /question/)
})

test('ima_chat 的输出 schema 多了 question / title', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  const props = chat.output.schema.properties
  assert.ok(props.question, '缺 question')
  assert.ok(props.title, '缺 title')
})

test('ima_sessions 的 schema 与输出结构', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const t = ctx.registered.find((x) => x.name === 'ima_sessions')
  assert.deepEqual(Object.keys(t.parameters.properties).sort(), ['limit', 'query'])
  assert.match(t.parameters.properties.query.description, /标题/)
  assert.match(t.parameters.properties.query.description, /id/)
  const out = t.output.schema.properties
  assert.equal(out.sessions.type, 'array')
  const item = out.sessions.items
  assert.equal(item.additionalProperties, false)
  assert.deepEqual(Object.keys(item.properties).sort(), ['attachments', 'id', 'title', 'updated_at'])
  assert.deepEqual(item.required, ['id', 'title'])
  assert.equal(t.output.schema.additionalProperties, false)
})

test('ima_sessions 的 render 列出标题与 id，没命中时说没有', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const t = ctx.registered.find((x) => x.name === 'ima_sessions')
  const ok = t.output.render({}, { ok: true, matched: 1, sessions: [{ id: '6b20dabc5ac9ed2193a04a5ef0fad46e0c37', title: '简述 TCP 三次握手', updated_at: '2026-12-15T06:14:24.851Z' }] })
  assert.match(ok[0].text, /6b20dabc5ac9ed2193a04a5ef0fad46e0c37/)
  assert.match(ok[0].text, /三次握手/)
  const none = t.output.render({}, { ok: true, matched: 0, sessions: [] })
  assert.match(none[0].text, /没有匹配/)
  const bad = t.output.render({}, { ok: false, error: '页面没登录' })
  assert.match(bad[0].text, /页面没登录/)
})

const HIST_RESP = JSON.stringify({
  code: 0, msg: 'ok', is_end: false, next_cursor: 'CUR1', total_size: '3',
  histories: [
    { type: 2, ai_session: { id: '6b20db16ef934af3ebbcc1b407122f3c4d04', title: '简述 TCP 三次握手', update_ts: '1797315264851', attachments: [{ name: 'a.txt' }] } },
    { type: 2, ai_session: { id: '6b20dabc5ac9ed2193a04a5ef0fad46e0c37', title: '只回复 OK 两个字母。', update_ts: '1797318069618', attachments: [] } },
    { type: 1, web_history: { id: 'x' }, ai_session: null },
  ],
})

test('parseHistoryResponse 解析 histories[].ai_session，跳过没有 ai_session 的条目', () => {
  const r = parseHistoryResponse(HIST_RESP)
  assert.equal(r.ok, true)
  assert.equal(r.sessions.length, 2)
  assert.equal(r.totalSize, 3)
  assert.equal(r.isEnd, false)
  assert.equal(r.nextCursor, 'CUR1')
  assert.equal(r.sessions[0].id, '6b20db16ef934af3ebbcc1b407122f3c4d04')
  assert.equal(r.sessions[0].title, '简述 TCP 三次握手')
  assert.equal(r.sessions[0].updatedAt, 1797315264851)
  assert.equal(r.sessions[0].attachments, 1)
  assert.equal(r.sessions[1].attachments, 0)
})

test('parseHistoryResponse 对 code!=0 与非 JSON 返回 ok:false，不冒充空列表', () => {
  const busy = parseHistoryResponse('{"code":41, "msg":"服务繁忙，请稍后重试"}')
  assert.equal(busy.ok, false)
  assert.match(busy.error, /code 41/)
  const junk = parseHistoryResponse('<html>oops</html>')
  assert.equal(junk.ok, false)
  assert.match(junk.error, /不是 JSON/)
})

test('sessionMatches：十六进制按 id 前缀，其余按标题不区分大小写', () => {
  const s = { id: '6b20db16ef934af3ebbcc1b407122f3c4d04', title: '简述 TCP 三次握手' }
  assert.equal(sessionMatches(s, 'TCP'), true)
  assert.equal(sessionMatches(s, 'tcp'), true)
  assert.equal(sessionMatches(s, '握手'), true)
  assert.equal(sessionMatches(s, '6b20db16'), true)
  assert.equal(sessionMatches(s, '6B20'), true)
  assert.equal(sessionMatches(s, 'zz终端'), false)
  assert.equal(sessionMatches(s, ''), true)
  // 标题里恰好是十六进制串的，仍然能按标题命中
  assert.equal(sessionMatches({ id: 'ffff0000ffff0000ffff0000ffff0000', title: 'debounce 怎么写' }, 'deb0'), false)
  assert.equal(sessionMatches({ id: 'ffff0000ffff0000ffff0000ffff0000', title: 'abcdef 是什么' }, 'abcdef'), true)
})

test('resolveSession：完整 id 直接采信；唯一标题命中；多条重名报错并列候选', async () => {
  const b = new ImaBridge({ port: 65527 })
  let calls = 0
  b.findSessions = async () => {
    calls++
    return {
      totalSize: 3, scanned: 3, isEnd: true,
      sessions: [
        { id: '6b20e5193c23af113d43bb5fe084e90e28eb', title: '只回复 OK 两个字母。' },
        { id: '6b20e4e480970b38a06382b3de4310a5a45f', title: '只回复 OK 两个字母。' },
      ],
    }
  }
  const byId = await b.resolveSession('6b20db16ef934af3ebbcc1b407122f3c4d04')
  assert.deepEqual(byId, { id: '6b20db16ef934af3ebbcc1b407122f3c4d04', title: '', via: 'id' })
  assert.equal(calls, 0, '完整 id 不该去翻列表')

  await assert.rejects(() => b.resolveSession('只回复 OK'), /有 2 个 ima 会话都匹配/)
  await assert.rejects(() => b.resolveSession('只回复 OK'), /6b20e5193c23af113d43bb5fe084e90e28eb/)

  b.findSessions = async () => ({ totalSize: 3, scanned: 3, isEnd: true, sessions: [{ id: '6b20dabc5ac9ed2193a04a5ef0fad46e0c37', title: '简述 TCP 三次握手' }] })
  const r = await b.resolveSession('三次握手')
  assert.equal(r.via, 'title')
  assert.equal(r.id, '6b20dabc5ac9ed2193a04a5ef0fad46e0c37')
  assert.equal(r.title, '简述 TCP 三次握手')

  b.findSessions = async () => ({ totalSize: 3, scanned: 3, isEnd: true, sessions: [] })
  await assert.rejects(() => b.resolveSession('没有这条'), /没有找到 ima 会话/)
})

test('resolveSession 拒绝空串', async () => {
  const b = new ImaBridge({ port: 65526 })
  await assert.rejects(() => b.resolveSession('   '), /session 不能为空/)
})

test('ima_chat 的 render 在只读结果里同时显示提问与回答', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const chat = ctx.registered.find((t) => t.name === 'ima_chat')
  const r = chat.output.render({}, { ok: true, answer: '三次握手是为了同步初始序列号', question: '为什么 TCP 要三次握手？', seconds: 3.1 })
  assert.match(r[0].text, /提问：为什么 TCP 要三次握手？/)
  assert.match(r[0].text, /三次握手是为了同步初始序列号/)
  // 普通回答（没有 question）时不出现「提问：」
  const normal = chat.output.render({}, { ok: true, answer: 'OK', seconds: 8 })
  assert.doesNotMatch(normal[0].text, /提问：/)
})
