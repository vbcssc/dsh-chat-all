/** 单测用假收集子进程：实现 tools/chat.mjs 的 --stdin-stream-json 事件形状。 */
const chunks = []
for await (const c of process.stdin) chunks.push(c)
const p = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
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
  thinking: 'clicked',
  usage: { inputTokens: 73, outputTokens: 14, totalTokens: 87, contextWindow: 1000000, percent: 0.0087, progress: 0.000087 },
}
const disk = {
  saved_path: p.savedPath || 'C:/snapshots/qwen-fixture.md',
  saved_chars: p.savedChars ?? 42,
  ...(p.saveError ? { save_error: p.saveError } : {}),
}
const failed = {
  type: 'result',
  jobId: p.jobId || null,
  ok: false,
  status: 'failed',
  error: '千问 AI 平台生成失败：网络连接中断，请检查网络后重试。（错误码：SSE_TRANSPORT，RequestId：req-fixture）',
  ...disk,
  ...(p.partialOutput ? { partial_output: p.partialOutput } : {}),
  error_code: 'SSE_TRANSPORT',
  request_id: 'req-fixture',
}
if (p.errorDetail) {
  failed.error = `${failed.error}\n错误详情：${p.errorDetail}`
  failed.error_detail = p.errorDetail
}
if (p.mode === 'result') {
  console.log(JSON.stringify(result))
} else if (p.mode === 'failed-immediate') {
  console.log(JSON.stringify(failed))
} else if (p.mode === 'handoff-failed-saved') {
  console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: disk.saved_chars, seconds: 300, ...disk }))
  await wait(p.delayMs ?? 25)
  console.log(JSON.stringify(failed))
} else if (p.mode === 'handoff-progress') {
  console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: 42, seconds: 300 }))
  await wait(p.progressDelayMs ?? 20)
  console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: p.progressChars ?? 155, seconds: 303, saved_path: p.savedPath, saved_chars: p.progressSavedChars ?? 155, ...(p.progressError ? { save_error: p.progressError } : {}) }))
  if (p.progress2Chars) {
    await wait(p.progress2DelayMs ?? 40)
    console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: p.progress2Chars, seconds: 306, saved_path: p.savedPath, saved_chars: p.progress2SavedChars ?? p.progress2Chars }))
  }
  await wait(p.delayMs ?? 80)
  console.log(JSON.stringify(result))
} else if (p.mode === 'crash') {
  const crashDisk = p.savedPath
    ? { saved_path: p.savedPath, saved_chars: p.savedChars ?? 42, ...(p.saveError ? { save_error: p.saveError } : {}) }
    : {}
  console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: crashDisk.saved_chars ?? 42, seconds: 300, ...crashDisk }))
  await wait(25)
  console.error('collector failed: SSE_TRANSPORT')
  process.exitCode = 2
} else {
  console.log(JSON.stringify({ type: 'generating', jobId: p.jobId, partialChars: 42, seconds: 300 }))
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
