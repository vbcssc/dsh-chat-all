/** 单测用假收集子进程：实现 tools/chat.mjs 的 --stdin-stream-json 事件形状。 */
const chunks = []
for await (const c of process.stdin) chunks.push(c)
const p = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const shown = {}
if (typeof p.model === 'string' && p.model) Object.assign(shown, { model: p.model, model_name: { 'glm-5.3-flash': 'GLM-5.3-Flash', 'glm-5.3': 'GLM-5.3' }[p.model] || p.model })
if (typeof p.reasoningEffort === 'string' && p.reasoningEffort) Object.assign(shown, { reasoning_effort: p.reasoningEffort, reasoning_effort_name: { low: '快速', high: '深度', max: '极致' }[p.reasoningEffort] || p.reasoningEffort })
const result = {
  type: 'result',
  jobId: p.jobId || null,
  ok: true,
  status: 'completed',
  answer: '最终回答：已经完整输出，收尾标记 END。',
  seconds: 307.5,
  truncated: false,
  files: [],
  injected_bytes: 0,
  message_chars: 10,
  ...shown,
}
const disk = {
  saved_path: p.savedPath || 'C:/snapshots/chatglm-fixture.md',
  saved_chars: p.savedChars ?? 42,
  ...(p.saveError ? { save_error: p.saveError } : {}),
}
const failed = {
  type: 'result',
  jobId: p.jobId || null,
  ok: false,
  status: 'failed',
  error: '智谱清言生成失败：回答流中断：net::ERR_CONNECTION_RESET（错误码 STREAM_INTERRUPTED，RequestId：req-fixture）',
  ...disk,
  error_code: 'STREAM_INTERRUPTED',
  request_id: 'req-fixture',
}
if (p.mode === 'result') {
  console.log(JSON.stringify(result))
} else if (p.mode === 'failed-immediate') {
  console.log(JSON.stringify(failed))
} else if (p.mode === 'handoff-failed-saved') {
  console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: disk.saved_chars, seconds: 300, ...disk, ...shown }))
  await wait(p.delayMs ?? 25)
  console.log(JSON.stringify(failed))
} else if (p.mode === 'handoff-progress') {
  console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: 42, seconds: 300, ...shown }))
  await wait(p.progressDelayMs ?? 20)
  console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: p.progressChars ?? 155, seconds: 303, saved_path: p.savedPath, saved_chars: p.progressSavedChars ?? 155, ...(p.progressError ? { save_error: p.progressError } : {}), ...shown }))
  if (p.progress2Chars) {
    await wait(p.progress2DelayMs ?? 40)
    console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: p.progress2Chars, seconds: 306, saved_path: p.savedPath, saved_chars: p.progress2SavedChars ?? p.progress2Chars }))
  }
  await wait(p.delayMs ?? 80)
  console.log(JSON.stringify(result))
} else if (p.mode === 'crash') {
  console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: 42, seconds: 300 }))
  await wait(25)
  console.error('collector failed: STREAM_INTERRUPTED')
  process.exitCode = 2
} else {
  console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: 42, seconds: 300, ...shown }))
  await wait(p.delayMs ?? 80)
  if (p.splitUtf8) {
    const bytes = Buffer.from(JSON.stringify(result) + '\n', 'utf8')
    const at = bytes.indexOf(Buffer.from('完整', 'utf8')) + 2
    process.stdout.write(bytes.subarray(0, at))
    await wait(15)
    process.stdout.write(bytes.subarray(at))
  } else {
    console.log(JSON.stringify(result))
  }
}
