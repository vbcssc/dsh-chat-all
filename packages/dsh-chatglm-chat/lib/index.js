/**
 * dsh-chatglm-chat —— 让 DSH 里的 agent 用上智谱清言 ChatGLM 网页版（chatglm.cn）。
 *
 * 访客无需 API Key 即可文字对话；文件读成文本注入，不走需要登录的附件上传。
 * 长回答：timeout_ms 只是单次等待预算；到期仍在生成时返回 status:generating 与 job_id，
 * 原收集子进程保持 CDP 连接继续等，模型用 job_id 续取。生成中按可见正文原子落盘快照。
 *
 * @module dsh-chatglm-chat
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { resolveRuntime } from './resolve-node.mjs'
import { DEFAULT_CHECKPOINT_DIR, discardCheckpoint } from './checkpoint.mjs'
import { resolveModelChoice, resolveReasoningEffort } from './choices.mjs'

export const name = 'dsh-chatglm-chat'

/** 需要 DSH 的工具注册表。 */
export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHAT_MJS = path.join(HERE, '..', 'tools', 'chat.mjs')

const DEFAULTS = {
  enabled: true,
  cdpPort: 9340,
  chromeExe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  profileDir: '',
  homeUrl: 'https://chatglm.cn/',
  timeoutMs: 180000,
  model: '',
  reasoningEffort: '',
  autoLaunch: true,
  appMode: true,
  saveDir: DEFAULT_CHECKPOINT_DIR,
}
/** 合并配置。 */
export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d)
  const str = (v, d) => (typeof v === 'string' && v.trim() ? v.trim() : d)
  return {
    enabled: c.enabled === undefined ? DEFAULTS.enabled : Boolean(c.enabled),
    cdpPort: num(c.cdpPort, DEFAULTS.cdpPort),
    chromeExe: str(c.chromeExe, DEFAULTS.chromeExe),
    profileDir: typeof c.profileDir === 'string' ? c.profileDir.trim() : DEFAULTS.profileDir,
    homeUrl: str(c.homeUrl, DEFAULTS.homeUrl),
    timeoutMs: num(c.timeoutMs, DEFAULTS.timeoutMs),
    model: resolveModelChoice(c.model ?? DEFAULTS.model)?.id ?? '',
    reasoningEffort: resolveReasoningEffort(c.reasoningEffort ?? DEFAULTS.reasoningEffort)?.value ?? '',
    autoLaunch: c.autoLaunch === undefined ? DEFAULTS.autoLaunch : Boolean(c.autoLaunch),
    appMode: c.appMode === undefined ? DEFAULTS.appMode : Boolean(c.appMode),
    saveDir: typeof c.saveDir === 'string' && c.saveDir.trim() ? path.resolve(c.saveDir.trim()) : DEFAULTS.saveDir,
  }
}

/**
 * 跑 tools/chat.mjs。普通完成直接返回 { stage: result, result }；
 * 若子进程先报 generating，则返回 { stage: generating, child, done, ... }：
 * done 是后续最终结果（仍由同一个子进程、同一条 CDP 连接收集），父进程此时不要杀 child。
 * @param {{file: string, env: object}} runtime
 * @param {object} payload 传给脚本的 JSON（从 stdin 进）
 * @param {{signal?: AbortSignal, timeoutMs: number}} opts
 * @param {string} [scriptPath] 默认 tools/chat.mjs；单测可注入假收集脚本
 */
export function runScript(runtime, payload, opts, scriptPath = CHAT_MJS) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(runtime.file, [scriptPath, '--stdin-stream-json'], {
        env: runtime.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (e) {
      resolve({ stage: 'result', result: { ok: false, error: '启动 node 子进程失败: ' + (e?.message || e) } })
      return
    }

    const out = []
    const err = []
    const decodeOut = new StringDecoder('utf8')
    let outText = ''
    let outerSettled = false
    let finalized = false
    let handed = false
    let handedStage = null
    let timer = null
    let resolveFinal
    const finalPromise = new Promise((r) => { resolveFinal = r })

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null }
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
    }
    const settleOuter = (value) => {
      if (outerSettled) return
      outerSettled = true
      cleanup()
      resolve(value)
    }
    const deliver = (result) => {
      if (finalized) return
      finalized = true
      if (handed) { resolveFinal(result); return }
      settleOuter({ stage: 'result', result })
    }

    function onAbort() {
      if (handed) return
      try { child.kill() } catch { /* ignore */ }
      deliver({ ok: false, error: '调用被取消' })
    }

    const handleLine = (line) => {
      const t = line.trim()
      if (!t || !t.startsWith('{')) return
      let ev
      try { ev = JSON.parse(t) } catch { return }
      if (!ev || typeof ev !== 'object') return
      if (ev.type === 'generating') {
        if (handed) {
          // 同一子进程在后台继续收集时还会周期性报进度；更新交出去的同一个 stage，
          // 父进程的续取结果才能读到最新进度，而不是永远停在第一次 generating。
          if (handedStage) {
            handedStage.partialChars = Math.max(0, Number(ev.partialChars) || 0)
            handedStage.seconds = Math.max(0, Number(ev.seconds) || 0)
            if (typeof ev.saved_path === 'string' && ev.saved_path) {
              handedStage.savedPath = ev.saved_path
              handedStage.savedChars = Math.max(0, Number(ev.saved_chars) || 0)
            }
            handedStage.saveError = typeof ev.save_error === 'string' && ev.save_error ? ev.save_error : ''
            Object.assign(handedStage, mapChoiceFields(ev))
          }
          return
        }
        if (outerSettled) return
        handed = true
        handedStage = {
          stage: 'generating',
          child,
          done: finalPromise,
          jobId: String(ev.jobId || payload.jobId || ''),
          partialChars: Math.max(0, Number(ev.partialChars) || 0),
          seconds: Math.max(0, Number(ev.seconds) || 0),
          ...(typeof ev.saved_path === 'string' && ev.saved_path ? { savedPath: ev.saved_path, savedChars: Math.max(0, Number(ev.saved_chars) || 0) } : {}),
          ...(typeof ev.save_error === 'string' && ev.save_error ? { saveError: ev.save_error } : {}),
          ...mapChoiceFields(ev),
        }
        settleOuter(handedStage)
        return
      }
      if (ev.type === 'result' || typeof ev.ok === 'boolean') {
        const { type: _type, ...rest } = ev
        deliver({ ...rest, ...(rest.jobId === undefined && payload.jobId ? { jobId: payload.jobId } : {}) })
      }
    }

    child.stdout.on('data', (d) => {
      out.push(d)
      outText += decodeOut.write(d)
      let i
      while ((i = outText.indexOf('\n')) >= 0) {
        const line = outText.slice(0, i).replace(/\r$/, '')
        outText = outText.slice(i + 1)
        handleLine(line)
      }
    })
    child.stderr.on('data', (d) => err.push(d))

    timer = setTimeout(() => {
      if (handed) return
      try { child.kill() } catch { /* ignore */ }
      deliver({ ok: false, error: `子进程超时（>${Math.round((opts.timeoutMs + 30000) / 1000)}s）` })
    }, opts.timeoutMs + 30000)

    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (e) => { deliver({ ok: false, error: 'node 子进程错误: ' + (e?.message || e) }) })
    child.on('close', () => {
      outText += decodeOut.end()
      if (outText.trim()) handleLine(outText)
      if (!finalized) {
        const stdout = Buffer.concat(out).toString('utf8').trim()
        const stderr = Buffer.concat(err).toString('utf8').trim()
        deliver({ ok: false, error: (stderr || stdout || '执行失败（无输出）').slice(0, 1200) })
      }
    })

    try {
      child.stdin.write(JSON.stringify(payload))
      child.stdin.end()
    } catch (e) {
      deliver({ ok: false, error: '写入子进程失败: ' + (e?.message || e) })
    }
  })
}

/**
 * 生成 chatglm_chat 的描述。必须同时讲清文件是内容注入，以及 timeout_ms 到期
 * 只代表本次等待预算用完，不代表回答被截断，也不能发「继续」重新提问。
 */
function buildChatDescription(config) {
  return [
    '把问题发给智谱清言 ChatGLM 网页版（chatglm.cn），拿回纯文本回答。',
    '访客通常无需登录即可文字对话，适合当第二意见、中文写作、让其他模型读小文件或做交叉验证。它是消费端网页而非开放 API，访客额度与频率限制由平台控制；遇到限流会如实报错。',
    '',
    'files 参数：传本地文件的绝对路径，插件会把文件内容读取成文本，和 prompt 一起注入 ChatGLM 输入框，让模型看到全文。',
    'ChatGLM 的附件上传要求登录，且平台上传如何处理长文档未保证；所以本工具不走上传，也不承诺能上传附件。',
    '输入框硬上限是 80000 个 UTF-16 码元（约 8 万个汉字或 4 万个基本 Emoji），prompt、文件标题说明和文件正文合计不得超过。超限会在本地拒绝，不会悄悄截掉。',
    '回答正文只取最终渲染的正文区，自动排除思考过程和网页搜索过程；正文里的来源标签也会剔除。',
    '',
    '模型与思考强度（只对不带 job_id 的新提问生效；续取和取消不重选，也不会中途换模型）：',
    '- model 可选 glm-5.3-flash（GLM-5.3-Flash，积分消耗更低）或 glm-5.3（GLM-5.3）；也接受这两种显示名与 flash 简写。',
    '- reasoning_effort 可选 low（快速）、high（深度，处理复杂任务）或 max（极致，全力推理、耗时更长）；也接受中文显示名。',
    '- 不传就沿用默认配置；配置也没固定时沿用专用 Chrome 页面当前选择。显式指定会像手动点页面菜单一样保留在专用配置里，后续调用不传也可能继续沿用；要每次稳定使用某个组合就每次显式传。',
    `- 本插件配置的默认值：model=${config.model || '沿用页面当前'}，reasoningEffort=${config.reasoningEffort || '沿用页面当前'}。模型与模型菜单由平台动态提供，可选列表或权限可能变化；不支持的值在本地直接报错，不偷偷替换。`,
    '- 访客/账号权限或额度由平台决定：若发送被要求登录，快速返回 error_code=LOGIN_REQUIRED；若平台限制频率会报 429/10061；不会降级成别的模型或档位。',
    '- 结果里的 model / model_name / reasoning_effort / reasoning_effort_name 是提交前从页面按钮读回的实际值；generating 也带这四个字段。',
    '',
    '注意：reasoning_effort=high/max 只表示网页界面选择的思考强度，思考过程仍不写入 answer；它不是 token 用量或无限额度的保证。',
    '',
    '长回答与 timeout_ms（只表示单次等待预算，不是生成上限，也不是输出截断）：',
    `- 正常完成：ok=true、status=completed，answer 是完整正文；默认 timeout_ms=${config.timeoutMs}，长任务可按需给 300000。`,
    '- 预算到期但仍在生成：返回 ok=true、status=generating、job_id、partial_chars（到期时的可见字符数，仅进度，不是正文）。这不是失败，也不是截断；原回答仍在后台继续生成。',
    '- 此时绝对不要发「继续」「请接着写」或重复原问题，也不要用新 prompt 重试：那会另起一轮并导航到新对话。',
    '- 续取：调用 chatglm_chat，参数只传 job_id 和可选 timeout_ms（如 60000）。已完成会立刻返回完整 answer；还在生成则等这次预算，再次返回同一 job_id。可重复轮询到 completed。',
    '- 在未完成任务取走或取消前，不带 job_id 的新 prompt 会被拒绝并返回该 job_id，不会覆盖原对话。确需放弃原任务才用 cancel_job_id；取消会删除该任务的快照。',
    '',
    '边生成边保存（网络错误丢失页面前正文的保险）：',
    '- 收集期间每次看到新增正文，就原子更新任务自己的 Markdown 快照，默认在 ~/.dsh/chatglm-chat/checkpoints（可由 saveDir 配置）。generating 结果会带 saved_path 和 saved_chars；这时它只是仍在增长的预览，不是完整 answer。',
    '- 若回答流报 HTTP 429 等错误：快速返回 ok=false、status=failed，error 带页面或接口给出的说明；有业务码时带 error_code。磁盘保留最后一个成功落盘的快照，并返回 saved_path、saved_chars、partial_chars、job_id。它是错误发生前可见的部分正文，不能当作完整回答或上游确认截断。',
    '- 网络错误后原生成已经终止，不要只发「继续」或原问题：那会变成全新的无上下文提问。若要续写，先用文件读取工具读 saved_path，把已有内容作为上下文明确要求从保存的末尾继续、不要重复已有部分；也可以由你自己接着整理或续写。只有 status=generating 才用 job_id 续取原任务。',
    '- 快照按可见最终正文轮询保存，可能落后最后不到一个轮询周期的内容；思考和搜索过程不写入；磁盘写失败会在 save_error 如实报告，不中断原收集。',
    '',
    '每次不带 job_id 的新提问都会导航到 ChatGLM 首页开一个新对话，不继承上一轮网页上下文；要追问同一任务请用未完成任务的 job_id，或把必要上文放在本次 prompt 中。',
  ].join('\n')
}

/** 把子进程磁盘快照元数据转成工具输出字段。 */
export function mapSavedFields(r) {
  if (!r || typeof r !== 'object') return {}
  const out = {}
  if (typeof r.saved_path === 'string' && r.saved_path) {
    out.saved_path = r.saved_path
    const chars = Number(r.saved_chars)
    if (Number.isFinite(chars) && chars >= 0) out.saved_chars = chars
  }
  if (typeof r.save_error === 'string' && r.save_error) out.save_error = r.save_error
  return out
}

/** 复制工具输出里的模型与思考强度字段（空值不冒充已确认）。 */
export function mapChoiceFields(r) {
  const out = {}
  if (!r || typeof r !== 'object') return out
  for (const k of ['model', 'model_name', 'reasoning_effort', 'reasoning_effort_name']) {
    if (typeof r[k] === 'string' && r[k]) out[k] = r[k]
  }
  return out
}

/** 把子进程/桥接的 completed 结果转成工具输出。 */
function toCompletedOutput(r) {
  return {
    ok: true,
    status: 'completed',
    answer: String(r.answer ?? ''),
    ...mapChoiceFields(r),
    ...(Array.isArray(r.files) && r.files.length ? { files: r.files.map(String) } : {}),
    ...(Number.isFinite(Number(r.injected_bytes)) ? { injected_bytes: Number(r.injected_bytes) } : {}),
    ...(Number.isFinite(Number(r.message_chars)) ? { message_chars: Number(r.message_chars) } : {}),
    ...(r.truncated === undefined ? {} : { truncated: Boolean(r.truncated) }),
    ...(Number.isFinite(Number(r.seconds)) ? { seconds: Number(r.seconds) } : {}),
    ...mapSavedFields(r),
  }
}

function toFailedOutput(error, raw = null) {
  const out = { ok: false, status: 'failed', error: String(error || '智谱清言 ChatGLM 调用失败') }
  if (!raw || typeof raw !== 'object') return out
  if (typeof raw.jobId === 'string' && raw.jobId) out.job_id = raw.jobId
  Object.assign(out, mapChoiceFields(raw), mapSavedFields(raw))
  const chars = Number(raw.saved_chars)
  if (Number.isFinite(chars) && chars > 0) out.partial_chars = chars
  if (raw.error_code) out.error_code = String(raw.error_code)
  if (raw.request_id) out.request_id = String(raw.request_id)
  return out
}

/** chatglm_chat 的输出结构。 */
const CHAT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      status: {
        type: 'string',
        enum: ['completed', 'generating', 'cancelled', 'failed'],
        description: '任务状态：completed=有完整回答；generating=仍在后台生成，用 job_id 续取，不是截断；cancelled=已显式取消；failed=失败。',
      },
      job_id: { type: 'string', description: '未完成任务的后台句柄；后续用同名字段 chatglm_chat({job_id}) 续取，不要重发 prompt。' },
      waited_ms: { type: 'number', description: '这一次调用已等待的毫秒数（status=generating 时有效）。' },
      model: { type: 'string', description: '本次实际使用的模型接口值：glm-5.3-flash 或 glm-5.3；从页面按钮读回，不是只回显请求参数。' },
      model_name: { type: 'string', description: '模型在智谱清言界面上的显示名，例如 GLM-5.3-Flash。' },
      reasoning_effort: { type: 'string', description: '本次实际生效的思考强度接口值：low（快速）、high（深度）或 max（极致）。' },
      reasoning_effort_name: { type: 'string', description: '思考强度界面显示名：快速、深度或极致。' },
      partial_chars: { type: 'number', description: 'generating/failed 时已确认可见或已保留到磁盘的字符数，仅供进度或恢复判断，不是完整 answer，不要当作最终结果交付。' },
      saved_path: { type: 'string', description: '任务 Markdown 快照的绝对路径。generating 时是后台边生成边写入的部分正文（文件仍可能继续增长，不是完整答案，也不是最终 result）；failed 时是错误前最后成功保存的部分正文，可用文件读取工具读回继续；completed 时是完整回答的备份。' },
      saved_chars: { type: 'number', description: '最近一次上报时 saved_path 对应文件已持久化的字符数。原收集进程在后台可能已继续写入更多，磁盘实际内容以文件为准；failed 的 saved_chars 是错误前最终成功落盘值。' },
      save_error: { type: 'string', description: '磁盘快照写入失败的原始错误；仅写入失败时出现，此时不能把旧的 saved_chars 当成最新进度。' },
      error_code: { type: 'string', description: 'failed 时接口报告的业务码或传输错误码，例如限流码 10061、HTTP 429、STREAM_INTERRUPTED，或页面要求登录时的 LOGIN_REQUIRED。' },
      request_id: { type: 'string', description: 'failed 时接口若附带 RequestId，则带出便于定位。' },
      answer: { type: 'string', description: '仅 status=completed 时为完整最终回答。generating 不会带半截 answer。' },
      files: { type: 'array', items: { type: 'string' } },
      injected_bytes: { type: 'number' },
      message_chars: { type: 'number' },
      truncated: { type: 'boolean', description: '仅指上游已确认截断；等待预算到期不再标为 truncated。' },
      seconds: { type: 'number' },
      error: { type: 'string', description: 'failed 时的具体错误说明。' },
    },
    required: ['ok'],
  },
  render: (_args, value) => {
    if (!value.ok) {
      const head = `智谱清言 ChatGLM 调用失败：${value.error || '未知错误'}` +
        (value.model ? `\n本次选择：${value.model_name || value.model} · 思考强度 ${value.reasoning_effort_name || value.reasoning_effort || '未知'}` : '')
      const warn = value.save_error ? `磁盘快照写入有警告：${value.save_error}。恢复前先读取快照核对实际内容，不要把内存进度当作已保存字符。` : ''
      if (!(value.saved_chars > 0 && value.saved_path)) {
        return [{ type: 'text', text: [head, warn].filter(Boolean).join('\n') }]
      }
      return [{
        type: 'text',
        text: [
          head,
          `已保留部分输出：${value.saved_chars} 字符，磁盘快照：${value.saved_path}`,
          ...(warn ? [warn] : []),
          '这只是失败前已落盘的部分正文，不是完整 answer，也不是上游确认截断。',
          '若要续写：先读取 saved_path，把已有内容一并作为上下文明确要求从末尾继续、不要重复已有部分；不要只发「继续」——原生成已失败，那会变成无上下文的新提问。',
        ].join('\n'),
      }]
    }
    if (value.status === 'generating') {
      const waited = Number.isFinite(Number(value.waited_ms)) ? `${(Number(value.waited_ms) / 1000).toFixed(1)}s` : '未知时长'
      const saveWarning = value.save_error
        ? `磁盘快照写入有警告：${value.save_error}。最后成功落盘的字符数可能落后于当前正文；原收集仍继续，恢复时以磁盘实际内容为准。`
        : ''
      const saved = value.saved_path && value.saved_chars > 0 ? [
        `已边输出边落盘：${value.saved_chars} 字符 · ${value.saved_path}`,
        `（${value.saved_chars} 字符是最近一次上报值；文件在后台可能仍在增长，最终以 completed 的 answer 为准。）`,
        ...(saveWarning ? [saveWarning] : []),
        '该文件只是当前可见正文的实时快照；原任务仍以后台收集的最终完整 result 为准。',
      ] : saveWarning ? [saveWarning] : []
      return [{
        type: 'text',
        text: [
          `智谱清言仍在生成 · 本次已等待 ${waited} · 预算到期时可见 ${Number(value.partial_chars) || 0} 字符` +
            (value.model ? ` · ${value.model_name || value.model} · 思考强度 ${value.reasoning_effort_name || value.reasoning_effort || '未知'}` : ''),
          '这不是输出截断，也不是失败。原回答仍在后台继续生成，请不要发「继续」或重新提问。',
          ...saved,
          `任务 job_id：${value.job_id}`,
          `下一步：调用 chatglm_chat({ job_id: ${value.job_id}, timeout_ms: 60000 })。若仍未完成会继续返回同一 job_id；完成后返回完整 answer。`,
        ].join('\n'),
      }]
    }
    if (value.status === 'cancelled') {
      return [{ type: 'text', text: `智谱清言任务已显式取消（${value.job_id || ''}）；原回答与该任务的磁盘快照已丢弃，不要向它发「继续」。` }]
    }
    if (value.status === 'failed') return [{ type: 'text', text: `智谱清言 ChatGLM 调用失败：${value.error || '未知错误'}` }]
    const bits = []
    if (value.model) bits.push(`${value.model_name || value.model} · 思考强度 ${value.reasoning_effort_name || value.reasoning_effort || '未知'}`)
    if (value.seconds) bits.push(`${value.seconds.toFixed(1)}s`)
    if (value.files?.length) bits.push(`${value.files.length} 个文件`)
    if (value.message_chars) bits.push(`${value.message_chars} 字符`)
    if (value.truncated) bits.push('上游确认截断')
    const savedLine = value.saved_path && value.saved_chars >= 0
      ? value.save_error
        ? `\n磁盘快照未完整写入（${value.save_error}）；磁盘上保存到 ${value.saved_chars} 字符：${value.saved_path}。本次返回的完整 answer 不受影响，请勿只依赖磁盘快照续写。`
        : `\n完整回答已另存：${value.saved_path}（${value.saved_chars} 字符）`
      : value.save_error
        ? `\n磁盘快照写入失败：${value.save_error}。本次返回的完整 answer 不受影响，不要依赖磁盘快照恢复。`
        : ''
    return [{ type: 'text', text: `智谱清言 ChatGLM · ${bits.join(' · ')}${savedLine}\n\n${value.answer || ''}` }]
  }
}

/** chatglm_status 的输出结构。 */
const STATUS_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cdpAlive: { type: 'boolean' },
      port: { type: 'number' },
      pageFound: { type: 'boolean' },
      url: { type: 'string' },
      chromeExeExists: { type: 'boolean' },
      profileDirExists: { type: 'boolean' },
      model: { type: 'string', description: '页面模型按钮当前显示的模型接口值（glm-5.3-flash 或 glm-5.3）；读不到时省略。' },
      model_name: { type: 'string', description: '页面按钮显示的模型名，例如 GLM-5.3-Flash。' },
      reasoning_effort: { type: 'string', description: '页面当前选择的思考强度接口值 low/high/max；读不到时省略。' },
      reasoning_effort_name: { type: 'string', description: '页面当前选择的思考强度显示名：快速/深度/极致。' },
      hint: { type: 'string' },
    },
    required: ['cdpAlive', 'port', 'pageFound'],
  },
  render: (_args, value) => {
    const current = value.model
      ? `；当前选择 ${value.model_name || value.model} · 思考强度 ${value.reasoning_effort_name || value.reasoning_effort || '未知'}`
      : ''
    return [{
      type: 'text',
      text: value.cdpAlive
        ? `智谱清言 ChatGLM：调试端口 ${value.port} 在线${value.pageFound ? '，页面已就绪' : '，但没有找到对话页'}${current}`
        : `智谱清言 ChatGLM：调试端口 ${value.port} 没有响应（插件会在下次调用时自动拉起 Chrome）`,
    }]
  },
}

/**
 * 注册工具。
 * @param {object} ctx DSH 上下文
 * @param {object} rawConfig 插件配置
 */
export function apply(ctx, rawConfig, hooks = {}) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return
  const spawnChat = typeof hooks.runScript === 'function' ? hooks.runScript : runScript

  let runtimePromise = null
  const getRuntime = () => {
    if (!runtimePromise) runtimePromise = typeof hooks.getRuntime === 'function' ? Promise.resolve(hooks.getRuntime()) : resolveRuntime()
    return runtimePromise
  }

  /** job_id → 任务。running 的任务持有原收集 child；完成的结果保留供重复轮询。 */
  const jobs = new Map()
  /** 第一次调用已发出但还没进入 generating/result 的短暂窗口，防止并发新提问导航页面。 */
  let startingJob = null

  const activeJob = () => {
    for (const job of jobs.values()) if (job.status === 'running') return job
    return null
  }
  const notify = (job) => {
    const waiters = [...job.waiters]
    job.waiters.clear()
    for (const w of waiters) {
      try { w(job.result) } catch { /* ignore */ }
    }
  }
  const finishJob = (job, raw) => {
    if (job.status !== 'running') return
    const result = raw?.ok ? toCompletedOutput(raw) : toFailedOutput(raw?.error, raw)
    job.result = result
    job.status = result.ok ? 'completed' : 'failed'
    job.finishedAt = Date.now()
    notify(job)
  }
  const pruneJobs = () => {
    if (jobs.size <= 40) return
    const finished = [...jobs.values()].filter((j) => j.status !== 'running').sort((a, b) => a.finishedAt - b.finishedAt)
    while (jobs.size > 24 && finished.length) jobs.delete(finished.shift().id)
  }
  const pendingOutput = (job, waitedMs) => {
    // runScript 会把同一收集子进程后续上报的进度写回 job.progress；
    // 不能用注册时拷贝的初值，否则续取一直显示第一次 generating 的旧进度。
    const latest = job.progress || job
    return {
      ok: true,
      status: 'generating',
      job_id: job.id,
      waited_ms: Math.max(0, Math.round(Number.isFinite(waitedMs) ? waitedMs : 0)),
      partial_chars: latest.partialChars,
      ...mapChoiceFields(latest),
      ...(latest.savedPath ? { saved_path: latest.savedPath, saved_chars: latest.savedChars } : {}),
      ...(latest.saveError ? { save_error: latest.saveError } : {}),
    }
  }

  function registerGeneratingJob(stage, jobId) {
    const job = {
      id: jobId,
      status: 'running',
      child: stage.child,
      done: stage.done,
      createdAt: Date.now(),
      stageAt: Date.now(),
      stageSeconds: stage.seconds || 0,
      partialChars: stage.partialChars || 0,
      savedPath: stage.savedPath || '',
      savedChars: stage.savedChars || 0,
      saveError: stage.saveError || '',
      ...mapChoiceFields(stage),
      progress: stage,
      finishedAt: 0,
      waiters: new Set(),
      result: null,
    }
    jobs.set(job.id, job)
    pruneJobs()
    Promise.resolve(stage.done).then((raw) => finishJob(job, raw), (e) => finishJob(job, { ok: false, error: e?.message || String(e) }))
    return job
  }

  async function waitForJob(job, timeoutMs, signal) {
    if (job.status !== 'running' || job.result) return job.result
    return await new Promise((resolve) => {
      let done = false
      const finish = (value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        job.waiters.delete(onDone)
        resolve(value)
      }
      const onDone = (result) => finish(result)
      const onAbort = () => finish({ __aborted: true })
      const timer = setTimeout(() => finish(null), Math.min(timeoutMs, 2147483647))
      if (signal) {
        if (signal.aborted) { finish({ __aborted: true }); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      job.waiters.add(onDone)
    })
  }

  async function resumeJob(job, timeoutMs, exec) {
    const started = Date.now()
    const result = await waitForJob(job, timeoutMs, exec?.signal)
    if (result && !result.__aborted) return result
    if (result?.__aborted) {
      return {
        ok: false,
        status: 'failed',
        error: `等待续取被取消；原任务仍在后台运行。请继续用 job_id=${job.id} 取回，不要重发 prompt。`,
      }
    }
    return pendingOutput(job, Date.now() - started)
  }

  async function retireCollector(child) {
    if (!child || typeof child.kill !== 'function') return
    let exited = Promise.resolve()
    if (typeof child.once === 'function' && child.exitCode === null) {
      exited = new Promise((resolve) => {
        let done = false
        const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve() }
        const timer = setTimeout(finish, 1500)
        child.once('exit', finish)
      })
    }
    try { child.kill() } catch { /* ignore */ }
    await exited
  }

  async function cancelJob(job) {
    if (job.status !== 'running') return job.result
    job.status = 'cancelled'
    job.finishedAt = Date.now()
    job.result = { ok: true, status: 'cancelled', job_id: job.id }
    notify(job)
    let bridge = null
    try {
      if (typeof hooks.stopGenerating === 'function') {
        await hooks.stopGenerating(job)
      } else {
        // 显式放弃：先点页面的停止生成，再断开专属收集子进程。只 kill 子进程不会停浏览器里的 SSE。
        const { ChatGlmBridge } = await import('./bridge.mjs')
        bridge = new ChatGlmBridge({
          port: config.cdpPort,
          chromeExe: config.chromeExe,
          profileDir: config.profileDir,
          homeUrl: config.homeUrl,
          autoLaunch: false,
        })
        await bridge.connect()
        await bridge.stopGenerating()
      }
    } catch { /* 页面已不可达时仍可丢弃任务；后续新提问会重新导航 */ }
    finally {
      try { bridge?.close() } catch { /* ignore */ }
      await retireCollector(job.child)
      // 显式取消代表放弃并丢弃；网络失败不走这里，会保留快照供恢复。
      discardCheckpoint(config.saveDir, job.id)
    }
    return job.result
  }

  ctx.tools.register({
    name: 'chatglm_chat',
    description: buildChatDescription(config),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          description: '要问智谱清言 ChatGLM 的新问题或指令。prompt、文件说明和注入内容合计不超过 80000 个 UTF-16 码元。续取未完成任务时不要传 prompt，改传 job_id。',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '随附文件的绝对路径。文件内容读成文本注入，不是平台附件上传（访客上传要求登录）。提示、文件说明和文件正文合计计入 80000 个 UTF-16 码元上限；传文件时 prompt 只写要它做什么。',
        },
        model: {
          type: 'string',
          description: '本次新提问使用的模型：glm-5.3-flash（GLM-5.3-Flash，积分消耗更低）或 glm-5.3（GLM-5.3）；也接受界面显示名与 flash 简写。不传按插件配置，配置未固定则沿用页面当前。选择会保留在专用窗口；只对新增提问有效，不能用于 job_id 续取或 cancel_job_id。',
        },
        reasoning_effort: {
          type: 'string',
          description: '本次新提问的思考强度：low（快速）、high（深度，处理复杂任务）或 max（极致，全力推理、耗时更长）；也接受中文显示名。不传按插件配置，配置未固定则沿用页面当前。只对新增提问有效，续取不重选；实际生效值见结果字段。',
        },
        timeout_ms: {
          type: 'number',
          description: `单次等待预算（毫秒），默认 ${config.timeoutMs}。不是生成上限：到期仍在生成会返回 status=generating 和 job_id，原回答继续生成。续取时同样表示本次愿意等多久，可按需设 60000；长回答首次调用可给 300000。`,
        },
        job_id: {
          type: 'string',
          description: '续取上一次返回 status=generating 时给的任务句柄。只等待或领取原回答，不发送新消息；不要和 prompt 同时传。',
        },
        cancel_job_id: {
          type: 'string',
          description: '显式放弃并停止这个仍在生成的任务。只有用户明确要求不要该回答时才用；不要拿它当超时重试手段。',
        },
      },
      required: [],
    },
    output: CHAT_OUTPUT,
    async execute(args, exec) {
      const jobIdArg = typeof args?.job_id === 'string' ? args.job_id.trim() : ''
      const cancelIdArg = typeof args?.cancel_job_id === 'string' ? args.cancel_job_id.trim() : ''
      const prompt = typeof args?.prompt === 'string' ? args.prompt : ''
      const hasModelArg = args?.model !== undefined && args?.model !== null && String(args.model).trim() !== ''
      const hasEffortArg = args?.reasoning_effort !== undefined && args?.reasoning_effort !== null && String(args.reasoning_effort).trim() !== ''
      const timeoutMs = Number(args?.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs

      if (cancelIdArg) {
        if (jobIdArg || prompt.trim() || hasModelArg || hasEffortArg) throw new Error('cancel_job_id 不能和 prompt、job_id、model 或 reasoning_effort 同时使用')
        const job = jobs.get(cancelIdArg)
        if (!job) return toFailedOutput(`找不到任务 ${cancelIdArg}（可能已过期或 DSH 已重启）；不要再向旧任务发「继续」。`)
        return await cancelJob(job)
      }

      if (jobIdArg) {
        if (prompt.trim() || (Array.isArray(args?.files) && args.files.length) || hasModelArg || hasEffortArg) {
          throw new Error('job_id 用于续取原回答，不能同时传 prompt、files、model 或 reasoning_effort；模型和思考强度只在提问时选定，要更换请等原任务完成')
        }
        const job = jobs.get(jobIdArg)
        if (!job) return toFailedOutput(`找不到任务 ${jobIdArg}（可能已过期或 DSH 已重启）；不要发「继续」或重复提问。`)
        return await resumeJob(job, timeoutMs, exec)
      }

      if (!prompt.trim()) throw new Error('prompt 不能为空')

      // 关键保护：有未完成任务时，哪怕模型不按说明发了新 prompt /「继续」，也绝不 newChat 覆盖。
      const active = activeJob()
      if (active) return pendingOutput(active, active.stageSeconds * 1000 + (Date.now() - active.stageAt))
      if (startingJob) {
        return toFailedOutput('智谱清言正在提交上一轮，尚不能开始新问题；也不要在原任务未完成时发「继续」。请稍后用同一工具领取原回答。')
      }

      const modelArg = resolveModelChoice(args?.model)
      const effortArg = resolveReasoningEffort(args?.reasoning_effort)
      const model = modelArg?.id ?? config.model
      const reasoningEffort = effortArg?.value ?? config.reasoningEffort
      const files = Array.isArray(args?.files) ? args.files.map((f) => String(f ?? '')).filter(Boolean) : []
      const jobId = `chatglm-${randomUUID()}`
      startingJob = { id: jobId, at: Date.now() }
      try {
        const runtime = await getRuntime()
        const r = await spawnChat(runtime, {
          jobId,
          prompt,
          files,
          timeoutMs,
          model,
          reasoningEffort,
          cdpPort: config.cdpPort,
          chromeExe: config.chromeExe,
          profileDir: config.profileDir,
          homeUrl: config.homeUrl,
          saveDir: config.saveDir,
          autoLaunch: config.autoLaunch,
          appMode: config.appMode,
        }, { signal: exec?.signal, timeoutMs })
        if (r.stage === 'generating') {
          const job = registerGeneratingJob(r, jobId)
          return pendingOutput(job, job.stageSeconds * 1000)
        }
        return r.result?.ok ? toCompletedOutput(r.result) : toFailedOutput(r.result?.error, r.result)
      } finally {
        if (startingJob?.id === jobId) startingJob = null
      }
    },
  })

  ctx.tools.register({
    name: 'chatglm_status',
    description: '检查智谱清言 ChatGLM（chatglm.cn）的 CDP 连接状态：端口是否在监听、页面是否就绪、Chrome 与配置目录是否存在，并在页面就绪时读回当前选择的模型与思考强度。只读，不切换选项、不发送消息。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: STATUS_OUTPUT,
    async execute() {
      const { ChatGlmBridge } = await import('./bridge.mjs')
      const bridge = new ChatGlmBridge({
        port: config.cdpPort,
        chromeExe: config.chromeExe,
        profileDir: config.profileDir,
        homeUrl: config.homeUrl,
        autoLaunch: false,
      })
      const r = await bridge.status()
      const hint = r.cdpAlive
        ? (r.pageFound ? '' : '端口在线但没有对话页，下次调用会导航过去。')
        : '端口没有响应；下次 chatglm_chat 会自动拉起 Chrome。'
      return {
        cdpAlive: Boolean(r.cdpAlive),
        port: Number(r.port) || config.cdpPort,
        pageFound: Boolean(r.pageFound),
        ...(r.url ? { url: String(r.url) } : {}),
        ...(r.chromeExeExists === undefined ? {} : { chromeExeExists: Boolean(r.chromeExeExists) }),
        ...(r.profileDirExists === undefined ? {} : { profileDirExists: Boolean(r.profileDirExists) }),
        ...mapChoiceFields(r),
        ...(hint ? { hint } : {}),
      }
    },
  })
}
