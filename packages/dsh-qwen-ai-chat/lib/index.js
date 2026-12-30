/**
 * dsh-qwen-ai-chat —— 让 DSH 里的 agent 用上千问 AI 平台的 Qwen4-Max 体验对话。
 *
 * 驱动 platform.qianwenai.com 体验页（免登录、单会话、刷新即新对话）。
 *
 * 关键取舍：文件读成文本注入，不走平台上传（平台上传只给模型摘要）。
 *
 * 长回答：timeout_ms 只是单次等待预算。到期仍在生成时返回 status:generating
 * 和 job_id；原收集子进程保持 CDP/SSE 连接在后台继续等，模型用 job_id 回来取。
 * 未取走前不允许新 prompt 覆盖页面；显式 cancel_job_id 才会停止并删除该任务的磁盘快照。
 * interrupt_job_id 是中止而非取消：点页面「停止生成」，保留已显示正文与快照，之后可显式发「继续」。
 * 生成中按可见正文持续原子落盘；平台网络错误/崩溃后，最后一份部分正文仍在 saved_path。
 *
 * @module dsh-qwen-ai-chat
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { resolveRuntime } from './resolve-node.mjs'
import { AnswerCheckpoint, DEFAULT_CHECKPOINT_DIR, discardCheckpoint, readSavedText } from './checkpoint.mjs'

export const name = 'dsh-qwen-ai-chat'

/** 需要 DSH 的工具注册表。 */
export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CHAT_MJS = path.join(HERE, '..', 'tools', 'chat.mjs')

const DEFAULTS = {
  enabled: true,
  cdpPort: 9336,
  chromeExe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  profileDir: '',
  homeUrl: 'https://platform.qianwenai.com/try-ai/chat?models=qwen4-max&entry=chat&scene=chat',
  timeoutMs: 180000,
  autoLaunch: true,
  appMode: true,
  thinkingBudget: 16384,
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
    autoLaunch: c.autoLaunch === undefined ? DEFAULTS.autoLaunch : Boolean(c.autoLaunch),
    appMode: c.appMode === undefined ? DEFAULTS.appMode : Boolean(c.appMode),
    thinkingBudget: Number.isInteger(Number(c.thinkingBudget)) && Number(c.thinkingBudget) >= 1 && Number(c.thinkingBudget) <= 32768 ? Number(c.thinkingBudget) : DEFAULTS.thinkingBudget,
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
    // 收集进程没来得及发失败结果就退出时，仍保留它已上报落盘的快照；父进程随后可从该文件内联正文。
    const handedSavedFields = () => {
      if (!handedStage || !handedStage.savedPath || !(handedStage.savedChars > 0)) return {}
      return {
        saved_path: handedStage.savedPath,
        saved_chars: handedStage.savedChars,
        ...(handedStage.saveError ? { save_error: handedStage.saveError } : {}),
      }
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
            if (ev.heartbeat && typeof ev.heartbeat === 'object') handedStage.heartbeat = { ...ev.heartbeat }
            if (ev.quota && typeof ev.quota === 'object') handedStage.quota = { ...ev.quota }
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
          targetId: typeof ev.targetId === 'string' ? ev.targetId : '',
          partialChars: Math.max(0, Number(ev.partialChars) || 0),
          seconds: Math.max(0, Number(ev.seconds) || 0),
          ...(typeof ev.saved_path === 'string' && ev.saved_path ? { savedPath: ev.saved_path, savedChars: Math.max(0, Number(ev.saved_chars) || 0) } : {}),
          ...(typeof ev.save_error === 'string' && ev.save_error ? { saveError: ev.save_error } : {}),
          ...(ev.heartbeat && typeof ev.heartbeat === 'object' ? { heartbeat: { ...ev.heartbeat } } : {}),
          ...(ev.quota && typeof ev.quota === 'object' ? { quota: { ...ev.quota } } : {}),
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

    child.on('error', (e) => { deliver({ ok: false, error: 'node 子进程错误: ' + (e?.message || e), ...handedSavedFields() }) })
    child.on('close', () => {
      outText += decodeOut.end()
      if (outText.trim()) handleLine(outText)
      if (!finalized) {
        const stdout = Buffer.concat(out).toString('utf8').trim()
        const stderr = Buffer.concat(err).toString('utf8').trim()
        deliver({ ok: false, error: (stderr || stdout || '执行失败（无输出）').slice(0, 1200), ...handedSavedFields() })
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
 * 生成 qwen_ai_chat 的描述。必须同时讲清文件是内容注入，以及 timeout_ms 到期
 * 只代表本次等待预算用完，不代表回答被截断，也不能发「继续」重新提问。
 */
function buildChatDescription(config) {
  return [
    '把问题发给千问 AI 平台的 Qwen4-Max 体验对话（platform.qianwenai.com），拿回纯文本回答。',
    '免登录可用，适合当第二意见、让免费模型读整份代码文件、或做中文写作。',
    '',
    'files 参数：传本地文件的绝对路径，插件会把文件内容读取成文本拼进消息，所以模型能看到全文。',
    '该平台自带的附件上传只会把摘要交给模型（实测只收到摘要片段），所以这里不走上传；单次注入上限约 30 万字符。',
    '平台自身的上传额度（仅在你想让人手动上传时相关）：图片 5 个、视频 1 个、文档 1 个、音频 1 个。',
    '',
    '会话：每次带 prompt 的新调用默认 session=fresh，会导航成干净会话，旧聊天不会自动保留；互不相关的第二意见用默认值。',
    '- 迭代修改刚才的回答时显式传 session=continue：不刷新，在当前健康且已有一轮完成回答的页面继续提交新指令（仍需把这次改动说完整）。若页面正在生成、停在错误气泡、刚刷新为空、只读或不可编辑，continue 明确失败，不会偷偷新建会话或假装记得；这时改用 fresh 并把原要求/必要片段带全。',
    '深度思考：每次新提问都强制开启页面的「深度思考」，不提供关闭开关，也不由模型按任务选择；thinking 已不是参数，不要传。提交前会点击并复读，只有确认 already-on 或 clicked-on 才会输入和发送；若无法确认则返回 error_code=THINKING_NOT_ENABLED，本次不输入、不提交、不降级成普通回答。结果里 thinking_requested 恒为 true，thinking 是实际复核状态（unverified-on、no-button、error 等都不代表已生效）。session 只能和 prompt 一起用，不能和 job_id、cancel_job_id 或 interrupt_job_id 同传。',
    '思考预算：每轮提交前还会把「参数设置」里的 thinking_budget 设为配置值（默认 16384，范围 1..32768）并回读确认；这是插件固定设置，不接受模型传参。其余 system、top_p、temperature、stop 不修改，保持页面默认（实测为 system 空、top_p 0.8、temperature 0.7、stop 空）。页面每次导航会把预算重置回 4000，所以每轮都会重设；若无法确认预算写入，返回 error_code=THINKING_BUDGET_NOT_SET，本次不输入、不提交。结果里的 thinking_budget 是实际写入回读值。',
    '访客额度与心跳：页面自己的 getXUmidNumber 响应只读映射为 quota={used,limit,remaining,exhausted,source}；结果里没带 quota 表示未知，不是无限额度。剩余 <=5 只会提醒次数已不多，可在确有价值时用掉剩余次数，但别试探；失败的尝试也可能计次。',
    '遇到额度耗尽时，模型下一步这样做（quota.exhausted=true、quota.remaining=0 或返回 error_code=VISITOR_QUOTA_EXHAUSTED）：',
    '1. 不要在这个已耗尽的访客上下文里继续重试。同一个 cna 的额度不会因换措辞、普通刷新、只切出口节点或地区，或改 session、timeout_ms、files 而重置；不要清原持久配置的 Cookie 或修改 profileDir。普通调用不会自动切换访客身份。',
    '2. 要继续完成原问题，下一步显式传 new_visitor:true 新开一个隔离访客上下文，再重新提交原问题。它就是实测有效的无痕方式：在同一个 Chrome 进程里只隔离浏览器存储，就会生成新的 cna 和辅助标识，页面自己发出的 getXUmidNumber 返回 used=0、limit=20、remaining=20；原持久配置仍保留自己的 cna 和已用次数。新上下文是空白会话且只属于本轮，必须用默认 session=fresh 并把原要求、files、必要上下文带全；不能同时传 session=continue、job_id、cancel_job_id 或 interrupt_job_id。',
    '3. 明确是提交前耗尽（ok=false、status=failed、error_code=VISITOR_QUOTA_EXHAUSTED）时，先向用户如实说明：当前访客上下文次数已用完，本次在该上下文里提交前被拦截，没有发出、没有被千问回答，也没有新增消耗。若用户仍要你完成这个问题，就直接用 new_visitor:true 重提原问题，并说明这是新的隔离访客上下文、不是原访客额度恢复；无需等原访客额度回来，也不必先登录。只报告工具实际给出的 error 和 quota（如 remaining=0、used/limit），缺的字段说未知，不猜额度或恢复时间。',
    '4. 每次 new_visitor:true 都新建另一份访客身份和独立额度，新上下文也不是把原访客重置或把它的旧对话搬过去。每份额度都会用完：不要无休止循环创建上下文刷次数；新上下文若仍返回 VISITOR_QUOTA_EXHAUSTED 或创建失败，如实报告实际错误与额度，由用户决定是否再开新访客或自行登录。不要反复调用 status 轮询等原访客恢复，也不要声称原访客已重置或用户已登录。',
    '5. 已经提交的本轮不要因 quota.exhausted=true 一起丢掉：ok=true、status=completed 的 answer 是已拿到的完整回答，正常交付并说明该上下文次数已用完；ok=true、status=generating 只用同一 job_id 续取完这一轮（不传 new_visitor，不另发新问题）。其他 error_code 的失败仍按真实错误处理并保留 saved_path（它只是部分正文，不是完整 answer）；若同时额度耗尽而要续写，下一步用 new_visitor:true 开新访客上下文并把原要求及已保存正文一并作为上下文，不要声称旧上下文还能继续。',
    '生成中的 heartbeat 包含 phase、stream_active、sse_bytes、idle_ms，以及可采样时的 thinking_bytes、thinking_idle_ms：awaiting-output 表示已提交但还没看到最终正文，可能正在深度思考或服务端缓冲；writing 表示已见正文且流仍在；finalizing 表示流收完等页面稳定；network-error 表示观测到非主动取消的传输失败。thinking_bytes 是本轮在页面思考区只读采样到的最大 UTF-8 字节数（单调累计，只有计数，不含思考正文，也不是原始隐藏推理字节或 token 数）；thinking_idle_ms 是该计数距上次增长经过的毫秒数。两者无法采样时都不出现，不能把缺失当成 0 或停滞。它是只读遥测，不保证回答质量。',
    '',
    '长思考、卡住与主动中断（interrupt_job_id）：',
    '- 强制深度思考加 thinking_budget=16384 时，awaiting-output、partial_chars=0 可以持续很久。判断思考是否还在输出，首选 heartbeat.thinking_bytes：反复用同一 job_id 续取时，如果 thinking_bytes 持续增大，说明思考文本仍在产出，应继续等待，不要发「继续」也不要中断。sse_bytes、idle_ms 只表示整条回答流的传输活动，可能有保活或内部数据，传输在动不等于思路在前进；partial_chars 只算可见最终正文，纯思考阶段本来就是 0。',
    '- 需要发「继续」的信号：仍处于 awaiting-output、partial_chars=0，并且连续多次续取看到 thinking_bytes 长时间没有增长、thinking_idle_ms 随实际经过时间不断增大，说明页面上的思考输出很可能已停滞（不是刚提交后的短暂停顿；仍是观测性判据，不是平台内部推理已停止的证明）。这时若要唤醒，先用 qwen_ai_chat({ interrupt_job_id: "<job_id>" }) 主动停止僵住的当前轮；它只对仍在运行的任务有效，会点击页面「停止生成」并确认，保留截至中止的可见正文为 partial_output，任务以 ok=true、status=interrupted 结束。若正文还在隐藏思考里、一个字也没显示，则拿不到隐藏内容可保存，但普通常驻会话仍可按下文发一次「继续」尝试唤醒。若最终正文已经开始输出且 partial_chars 在增长，则不要仅因 thinking_bytes 冻结就中断。它不是 cancel_job_id：不删除快照，但也不是正常完成、平台失败或上游确认截断。已经自然 completed/failed/cancelled 的任务不会因此改写为 interrupted；若停止没生效，返回 failed（error_code=INTERRUPT_FAILED 或 INTERRUPT_NOT_ACTIVE），原任务仍可用 job_id 续取，此时不要发「继续」。',
    '- 中止后若要千问顺着已显示的部分继续：当 interrupted.continuation="session_continue"（普通常驻会话且有可见正文）时，可再调用 qwen_ai_chat({ prompt: "继续", session: "continue", timeout_ms: 300000 })，即在同一个健康会话里发出新消息「继续」。不要用 job_id 去等 interrupted 任务变成完成，此时也不要用 session=fresh（那会另起无原回答的会话）。',
    '- 若 interrupted.continuation="session_continue_no_visible"：这是普通常驻会话，但停止时页面一个可见正文都没有，插件手里没有 partial_output 可作前缀——正对应上文 thinking_bytes 长期不增长后先中断止损的情形。现在发一次「继续」做有损唤醒尝试：调用 qwen_ai_chat({ prompt: "继续", session: "continue", timeout_ms: 300000 })，让平台基于它自己可能保留的隐藏进度往下写。插件不能保证平台保留了进度或一定成功；结果可能仍为空、重复、从半句开始或跳过推理，而且你没有本地前缀可核对。即使返回非空，也只能说这是停止后重新提示拿到的内容，不能声称已恢复被中断的全部思考，更不能冒充完整原回答。若你需要完整交付，优先用 session:"fresh" 带原要求、文件与已知上下文重提或自己接手；不要在空正文上反复 interrupt+继续。',
    '- 特例：若 interrupted.continuation="fresh_with_partial"，或原任务用了 new_visitor:true，则它运行在一次性隔离访客上下文里，停止后上下文已释放；不能用 session:"continue" 发「继续」（它接不到原隔离对话）。改用 qwen_ai_chat({ prompt: 含原任务要求、必要资料与 partial_output 已写前缀的续写指令, session:"fresh", new_visitor:true 按需可选, timeout_ms:300000 }) 在新的访客上下文从断点接着写，并要求不要重复已有前缀；同样把返回的续写段接回 partial_output 并核对。',
    '- 「继续」是同一对话的新一轮：它的 completed answer 只包含续写出来的新文本，不含中断前的正文。必须把 interrupted 返回的 partial_output 当作前半，把续写 answer 接在后面并检查衔接、重复和未闭合代码块；不能把续写段单独冒充完整回答，也不能未经核对声称拼出的代码可编译。实机验证出现过「页面可见正文停在前面、发『继续』却从更靠后的编号开始」，中间一段没有显示：平台可能按它内部已推进但未显示给页面的进度接着写，不能假定『继续』一定从可见正文末尾开始。必须检查续写的首尾与可见末尾是否连续；有缺口/重复时不要把两段拼接冒充连续答案，可在同一会话再发一条具体纠正指令，明确写出可见正文停在哪里、缺少哪些编号/段落、不要重复已有部分也不要越过缺口，只补缺失区间并再次核对；或改用 fresh 带原要求与已保留前缀重写。不要用 interrupt+继续 定期刷进度或重复试探。',
    '',
    '长回答与 timeout_ms（只表示单次等待预算，不是生成上限，也不是输出截断）：',
    `- 正常完成：ok=true、status=completed，answer 是完整正文并带 usage；默认 timeout_ms=${config.timeoutMs}，大文件或长任务可按需给 300000。`,
    '- 预算到期但千问仍在生成：返回 ok=true、status=generating、job_id、partial_chars（到期时的字符数快照，仅进度，不是正文）。这不是失败，也不是截断；原回答在后台继续生成。',
    '- 此时绝对不要发「继续」「请接着写」或重复原问题，也不要用新 prompt 重试：那会另起一轮甚至刷新页面。',
    '- 续取：调用 qwen_ai_chat，参数只传 job_id 和可选 timeout_ms（如 60000）。已完成会立刻返回完整 answer 和 usage；还在生成则等这次预算，再次返回同一 job_id。可重复轮询到 completed。',
    '- 在未完成任务取走或取消前，不带 job_id 的新 prompt 会被拒绝并返回该 job_id，不会覆盖原对话。确需放弃原任务才用 cancel_job_id；取消会删除该任务的快照且不可续写。仅想中止当前输出并保留可见正文以便续写时用 interrupt_job_id。',
    '',
    '边生成边保存（网络错误丢失页面前正文的保险）：',
    '- 收集期间每次看到新增正文，就原子更新任务自己的 Markdown 快照，默认在 ~/.dsh/qwen-ai-chat/checkpoints（可由 saveDir 配置）。generating 结果会带 saved_path 和 saved_chars；这时它只是仍在增长的预览，不是完整 answer。',
    '- 若平台报 SSE_TRANSPORT 等网络错误：快速返回 ok=false、status=failed，error 带真实错误码与 RequestId；页面「错误详情」面板有内容时还会返回 error_detail（原文，通常是后端 JSON，可能含独立的 code、message、request_id），并附在 error 的「错误详情：」之后。向用户报告或决定下一步时要读这份详情，不能只说泛泛的「无法回答」；外层 error_code/request_id 与 error_detail 里的内层 code/request_id 可能不同，分别保留，不要拿内层的 code 覆盖外层 error_code。磁盘保留最后一个成功落盘的快照，并返回 saved_path、saved_chars、partial_chars、job_id。只要错误前有正文成功落盘，失败结果还会把快照全文内联在 partial_output 里（就是 saved_path 的内容，无需再调文件读取工具）——不要因为结果是 failed 就当成没有拿到任何正文；它是错误发生前可见的部分正文，不是完整 answer，不能当作完整回答或“上游确认截断”。若没有 partial_output 但有 saved_path，再用文件读取工具读该路径。',
    '- 网络错误后原生成已经终止，不要只发「继续」或原问题：那可能是全新的无上下文提问。若要续写，直接用返回里的 partial_output（缺失时再读 saved_path），把已有内容作为上下文明确要求从保存的末尾继续、不要重复已有部分；也可以由你自己接着整理/续写。只有 status=generating 才用 job_id 续取原任务。',
    '- 快照按可见最终正文轮询保存，可能落后最后不到一个轮询周期的内容；灰色思考过程不写入；磁盘写失败会在 save_error 如实报告，不中断原收集。',
    '',
    '上下文用量：completed 结果的 usage 是本轮 console4Json 响应里的真实统计——input_tokens 是输入（含历史上下文），',
    'output_tokens 是回答消耗，context_window 是页面模型信息里的 ContextWindow（1000000），usage.percent = total_tokens / context_window × 100。',
    '节省 token 估算：completed 结果顶层的 estimated_saved_tokens 是本插件给主模型的粗略节省值，优先取 usage.total_tokens，缺失时取 usage.input_tokens + usage.output_tokens。它把千问本轮处理的输入和输出都当作替主模型完成的毛工作量，未扣主模型写工具调用、阅读回答和核对结果的 token，也没有主模型不调用千问时的真实基线，因此是毛估算，不是主模型账单的精确净节省；没有真实 usage 时不出现，不报 0。',
  ].join('\n')
}

/**
 * 估算千问替主模型分担的 token 毛量：优先平台 total_tokens，缺失时用 input_tokens + output_tokens。
 * 参数是已映射的 usage；无效或信息不足返回 undefined，不把未知当成 0。
 */
export function estimateSavedTokens(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const num = (v) => {
    if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) return undefined
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : undefined
  }
  const total = num(usage.total_tokens)
  if (total !== undefined) return total
  const input = num(usage.input_tokens)
  const output = num(usage.output_tokens)
  return input !== undefined && output !== undefined ? input + output : undefined
}

/**
 * 把 bridge 的 usage 转成工具输出的 snake_case 字段。
 * 只带上确实拿到的数字（null / undefined 不写，免得 schema 校验失败）。
 */
export function mapUsage(u) {
  if (!u || typeof u !== 'object') return undefined
  const num = (v) => (v === null || v === undefined || v === '' ? undefined : (Number.isFinite(Number(v)) ? Number(v) : undefined))
  const out = {}
  for (const [from, to] of [
    ['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'], ['totalTokens', 'total_tokens'],
    ['contextWindow', 'context_window'], ['percent', 'percent'], ['progress', 'progress'],
  ]) {
    const v = num(u[from])
    if (v !== undefined) out[to] = v
  }
  return Object.keys(out).length ? out : undefined
}

/** 访客额度的公开输出：只保留已知的非负数字，不把未知当成 0。 */
export function mapQuota(q) {
  if (!q || typeof q !== 'object') return undefined
  const out = {}
  for (const k of ['used', 'limit', 'remaining']) {
    if (q[k] === null || q[k] === undefined || q[k] === '') continue
    const n = Number(q[k])
    if (Number.isFinite(n) && n >= 0) out[k] = n
  }
  if (out.remaining === undefined && out.used !== undefined && out.limit !== undefined) out.remaining = Math.max(0, out.limit - out.used)
  if (out.remaining !== undefined) out.exhausted = out.remaining <= 0
  if (typeof q.source === 'string' && q.source) out.source = q.source
  return Object.keys(out).length ? out : undefined
}

/** 把 bridge/子进程的实时心跳转成工具输出；不包含思考文本，只含阶段、流量与静默/停滞时长。 */
export function mapHeartbeat(h) {
  if (!h || typeof h !== 'object') return undefined
  const phases = new Set(['awaiting-submit', 'awaiting-output', 'writing', 'finalizing', 'network-error', 'unknown'])
  const out = { phase: phases.has(h.phase) ? h.phase : 'unknown' }
  if (typeof h.streamActive === 'boolean') out.stream_active = h.streamActive
  for (const [from, to] of [['sseBytes', 'sse_bytes'], ['idleMs', 'idle_ms'], ['thinkingBytes', 'thinking_bytes'], ['thinkingIdleMs', 'thinking_idle_ms']]) {
    if (h[from] === null || h[from] === undefined) continue
    const n = Number(h[from])
    if (Number.isFinite(n) && n >= 0) out[to] = Math.round(n)
  }
  return out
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

/** 把子进程/桥接的 completed 结果转成工具输出。 */
function toCompletedOutput(r) {
  const usage = mapUsage(r.usage)
  const estimatedSavedTokens = estimateSavedTokens(usage)
  return {
    ok: true,
    status: 'completed',
    answer: String(r.answer ?? ''),
    ...(Array.isArray(r.files) && r.files.length ? { files: r.files.map(String) } : {}),
    ...(Number.isFinite(Number(r.injected_bytes)) ? { injected_bytes: Number(r.injected_bytes) } : {}),
    ...(Number.isFinite(Number(r.message_chars)) ? { message_chars: Number(r.message_chars) } : {}),
    ...(r.truncated === undefined ? {} : { truncated: Boolean(r.truncated) }),
    ...(Number.isFinite(Number(r.seconds)) ? { seconds: Number(r.seconds) } : {}),
    ...(r.thinking ? { thinking: String(r.thinking) } : {}),
    ...(typeof r.thinking_requested === 'boolean' ? { thinking_requested: r.thinking_requested } : {}),
    ...(Number.isFinite(Number(r.thinking_budget)) ? { thinking_budget: Number(r.thinking_budget) } : {}),
    ...(usage ? { usage } : {}),
    ...(estimatedSavedTokens !== undefined ? { estimated_saved_tokens: estimatedSavedTokens } : {}),
    ...(mapQuota(r.quota) ? { quota: mapQuota(r.quota) } : {}),
    ...mapSavedFields(r),
  }
}

function toFailedOutput(error, raw = null) {
  const out = { ok: false, status: 'failed', error: String(error || '千问 AI 平台调用失败') }
  if (!raw || typeof raw !== 'object') return out
  if (typeof raw.jobId === 'string' && raw.jobId) out.job_id = raw.jobId
  Object.assign(out, mapSavedFields(raw))
  const chars = Number(raw.saved_chars)
  if (Number.isFinite(chars) && chars > 0) out.partial_chars = chars
  if (out.saved_path && out.saved_chars > 0) {
    // 收集器已经内联时直接沿用；旧收集器或替身只报路径时，父进程读取同一份已落盘快照兜底。
    const inline = (typeof raw.partial_output === 'string' && raw.partial_output.trim() ? raw.partial_output : '') || readSavedText(out.saved_path)
    if (inline) out.partial_output = inline
  }
  if (raw.error_code) out.error_code = String(raw.error_code)
  if (raw.request_id) out.request_id = String(raw.request_id)
  if (raw.error_detail) out.error_detail = String(raw.error_detail)
  if (raw.thinking) out.thinking = String(raw.thinking)
  const quota = mapQuota(raw.quota)
  if (quota) out.quota = quota
  const heartbeat = mapHeartbeat(raw.heartbeat)
  if (heartbeat) out.heartbeat = heartbeat
  return out
}

const QUOTA_SCHEMA = {
  type: 'object',
  description: '页面自己发出的 getXUmidNumber 响应中的访客额度（只读观察）；网络响应没抓到时可来自页面低额度提示，此时可能只有 remaining。未知就不出现，不把未知当作 0。',
  properties: {
    used: { type: 'number', description: '已使用的访客体验次数（网络响应里的 xUmidNumber）。' },
    limit: { type: 'number', description: '当前访客身份的总体验次数，实测为 20。' },
    remaining: { type: 'number', description: '剩余次数 = max(0, limit-used)，或页面提示里读到的剩余次数。' },
    exhausted: { type: 'boolean', description: '是否已经确定用完。' },
    source: { type: 'string', description: '证据来源：page_network=页面真实配额响应；page_notice=页面低额度/耗尽提示。' },
  },
  additionalProperties: false,
}

const HEARTBEAT_SCHEMA = {
  type: 'object',
  description: '回答期间的只读心跳：阶段、SSE 收到字节数与网络静默时长，以及本插件只读采样得到的思考区 UTF-8 字节数与停滞时长。只返回计数，不包含也不落盘思考正文。状态是最近一次上报时的快照。',
  properties: {
    phase: { type: 'string', enum: ['awaiting-submit', 'awaiting-output', 'writing', 'finalizing', 'network-error', 'unknown'], description: 'awaiting-submit=已准备提交；awaiting-output=回答流已有网络活动但尚未见可见正文（可能在深度思考或服务端缓冲）；writing=已见正文且仍在流式接收；finalizing=SSE 已收完但页面尚未确认稳定；network-error=回答流非主动取消的传输失败；unknown=暂无可判定信号。' },
    stream_active: { type: 'boolean', description: '是否仍有 console4Json 回答流在 CDP 中在途。' },
    sse_bytes: { type: 'number', description: '本轮 console4Json 回答流经 Network.dataReceived 观测到的累计原始传输字节（含协议/编码开销，不是可见正文字符数）。' },
    idle_ms: { type: 'number', description: '距最近一次观测到该回答流网络活动（响应、数据块或结束事件）的毫秒数；还没观测到活动时不出现。它是整条流的传输活动，不等于模型思考仍在前进。' },
    thinking_bytes: { type: 'number', description: '本轮思考阶段在页面思考区只读观测到的最大 UTF-8 字节数（仅计数，不含思考正文；单调不回退，不是原始隐藏推理或 token 数）；只在采样到时出现。持续增长说明思考文本还在输出，应继续等待；awaiting-output 且 thinking_bytes 长时间不增长、thinking_idle_ms 持续增大说明输出可能停滞，可先按指引用 interrupt_job_id 停止僵住的当前轮，再发一次「继续」尝试唤醒。' },
    thinking_idle_ms: { type: 'number', description: '距 thinking_bytes 上次增长的毫秒数；本插件开始采样时尚未增长就从本轮计时起点算起。与 thinking_bytes 同时出现。该值随续取不断变大且思考字节长时间不增长时，才是思考停滞的信号；回答已进入 writing 且 partial_chars 在增长时不要因思考区停滞而中断。' },
  },
  additionalProperties: false,
}

function describeQuota(q) {
  if (!q) return ''
  if (q.remaining === 0 || q.exhausted) {
    return Number.isFinite(Number(q.limit)) ? `访客额度已用完（已用 ${q.used ?? '未知'} / ${q.limit}）` : '访客提示：访客体验次数已用完'
  }
  if (Number.isFinite(Number(q.remaining))) {
    const detail = Number.isFinite(Number(q.limit)) ? `已用 ${q.used} / ${q.limit}` : '来自页面提示'
    return `访客额度剩 ${q.remaining} 次（${detail}）` + (Number(q.remaining) <= 5 ? '——次数已不多，避免无谓重试' : '')
  }
  return ''
}

function describeHeartbeat(h) {
  if (!h || typeof h !== 'object') return ''
  const labels = {
    'awaiting-submit': '等待提交',
    'awaiting-output': '等待首段正文（可能正在深度思考或服务端缓冲）',
    'writing': '正文输出中',
    'finalizing': 'SSE 已收完，等待页面稳定收尾',
    'network-error': '回答流传输失败',
    'unknown': '暂无可判定信号',
  }
  const bits = [labels[h.phase] || labels.unknown]
  if (typeof h.stream_active === 'boolean') bits.push(h.stream_active ? '回答流在途' : '回答流不在途')
  if (Number.isFinite(Number(h.sse_bytes))) bits.push(`SSE 已收 ${h.sse_bytes} 字节`)
  if (Number.isFinite(Number(h.idle_ms))) bits.push(`距最近网络活动 ${h.idle_ms} ms`)
  if (Number.isFinite(Number(h.thinking_bytes))) {
    bits.push(`已观测思考区 ${h.thinking_bytes} 字节`)
    if (Number.isFinite(Number(h.thinking_idle_ms))) bits.push(`思考字节已 ${h.thinking_idle_ms} ms 未增长`)
  }
  return `心跳：${bits.join(' · ')}`
}

/** qwen_ai_chat 的输出结构。 */
const CHAT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      status: {
        type: 'string',
        enum: ['completed', 'generating', 'cancelled', 'interrupted', 'failed'],
        description: '任务状态：completed=有完整回答；generating=仍在后台生成，用 job_id 续取，不是截断；cancelled=已显式取消并删除快照；interrupted=调用方主动停止当前输出，有可见正文时保留在 partial_output（隐藏思考阶段停止时可为 0 字符），不是完整 answer 也不是失败，不能直接交付；failed=失败。',
      },
      job_id: { type: 'string', description: '任务标识与句柄。generating 时用同名字段 qwen_ai_chat({job_id}) 续取原任务；completed/failed/cancelled/interrupted 后也可重复领取缓存结果；不要拿 prompt 当 job_id 传。' },
      waited_ms: { type: 'number', description: '这一次调用已等待的毫秒数（status=generating 时有效）。' },
      partial_chars: { type: 'number', description: 'generating/failed/interrupted 时已确认可见或已保留到磁盘的字符数，仅供进度或恢复判断；interrupted 时是保留的可见部分正文长度（可能为 0）；不是完整 answer，不要当作最终结果交付。' },
      saved_path: { type: 'string', description: '任务 Markdown 快照的绝对路径。generating 时是后台边生成边写入的部分正文（文件仍可能继续增长，不是完整答案，也不是最终 result）；failed 时是错误前最后成功保存的部分正文；interrupted 时是主动停止后保留的可见正文快照（状态标记为 interrupted，不是完成）；completed 时是完整回答的备份。' },
      saved_chars: { type: 'number', description: '最近一次上报时 saved_path 对应文件已持久化的字符数。原收集进程在后台可能已继续写入更多，磁盘实际内容以文件为准；failed 的 saved_chars 是错误前最终成功落盘值；interrupted 的 saved_chars 是父进程纠偏后写入的中断快照字符数，应与保留的 partial_output 一致，写盘失败时看 save_error。' },
      continuation: { type: 'string', enum: ['session_continue', 'session_continue_no_visible', 'fresh_with_partial'], description: 'interrupted 时说明可用的恢复方式（没有可行路径时省略）：session_continue=普通常驻会话且有可见正文 partial_output，可用 prompt:"继续"、session:"continue" 在同一会话发出新一轮；session_continue_no_visible=普通常驻会话但停止时没有任何可见正文（典型为仍卡在隐藏思考/缓冲），插件没有可内联或保存的前缀，可以把同会话「继续」当作有损唤醒尝试，平台可能保留也可能已丢失内部进度，结果未保证，不能声称恢复全部思考或把返回内容单独当完整原回答；fresh_with_partial=该任务用了 new_visitor:true 的一次性隔离访客上下文且保留了可见正文，停止后一次性隔离访客上下文已随停止释放，不能 session:"continue"，须用 session:"fresh"（如需新隔离访客可带 new_visitor:true）在 prompt 里附原要求与 partial_output 已写前缀，要求从断点续写不重复已有部分。任何续写返回的都只是新文本：有可见前缀时必须接回 partial_output 并核对，实机曾出现 session_continue 的「继续」越过可见断点、跳过未显示区间，不能假设一定紧接可见末尾，发现缺口应按 render 的警告纠正或改用 fresh 重写。' },
      partial_output: { type: 'string', description: '仅 failed 或 interrupted 且能保留正文时出现：已保留的部分正文原文内联在返回里，可直接评审或作为续写素材，不必再读文件。failed 时是错误前最后落盘的快照；interrupted 时是点击「停止生成」后保留的可见正文（可能来自停止页面、收集器已交出的成功正文或最新磁盘快照中较长者）；写盘成功时同时给出 saved_path/saved_chars，写盘失败时看 save_error 并以返回的 partial_output 为准。它不是完整 answer，也不是上游确认截断，可能停在句子/代码中间；只有 failed 且 partial_output 缺失但仍有 saved_path 时才读取该文件核对；interrupted 完全没有该字段表示没有可见正文可保留（不等于平台内部一定没有隐藏进度，见 continuation）。' },
      save_error: { type: 'string', description: '磁盘快照写入失败的原始错误；仅写入失败时出现，此时不能把旧的 saved_chars 当成最新进度。' },
      error_code: { type: 'string', description: 'failed 时的外层错误码：页面错误如 SSE_TRANSPORT、10042000；插件自己的可判定原因如 VISITOR_QUOTA_EXHAUSTED、COMPOSER_READONLY、PAGE_NOT_READY、NO_ACTIVE_CONVERSATION、THINKING_NOT_ENABLED、THINKING_BUDGET_NOT_SET、CDP_STREAM_FAILED。interrupt_job_id 未能完成动作时返回 INTERRUPT_FAILED、INTERRUPT_NOT_ACTIVE 或 INTERRUPT_IN_PROGRESS；它们只说明中断动作没做成，不是原回答的平台失败，原任务仍按原 job_id 管理、可继续续取。' },
      request_id: { type: 'string', description: 'failed 时页面外层显示的 RequestId，便于定位；与 error_detail 内层 JSON 的 request_id 可能不同，不能混用或互相覆盖。' },
      error_detail: { type: 'string', description: 'failed 且页面「错误详情」面板有内容时出现：面板原文（通常是后端返回的 JSON，含独立的 code、message、request_id，例如 DataInspectionFailed）。外层 error 也会附上同一份详情；error_code/request_id 仍是页面外层错误码与外层 RequestId。仅来自页面错误气泡，不会从正常回答正文或隐藏思考里提取；最多保留 8000 字符，超出会截断并明确标注。' },
      answer: { type: 'string', description: '仅 status=completed 时为完整最终回答。generating 不会带半截 answer；interrupted 只带 partial_output，不带 answer。' },
      files: { type: 'array', items: { type: 'string' } },
      injected_bytes: { type: 'number' },
      message_chars: { type: 'number' },
      truncated: { type: 'boolean', description: '仅指上游已确认截断；等待预算到期不再标为 truncated。' },
      seconds: { type: 'number' },
      thinking: { type: 'string', description: '「深度思考」强制开启后的实际复核结果：already-on、clicked-on 表示已确认开启；unverified-on、no-button、error 表示未确认，工具会以 THINKING_NOT_ENABLED 拒绝提交，不能当作已开启。' },
      thinking_requested: { type: 'boolean', description: '恒为 true：每次提问都强制请求开启深度思考，不提供关闭参数或配置开关。' },
      thinking_budget: { type: 'number', description: '每轮提交前写入并回读确认的页面参数 thinking_budget（整数，配置默认 16384，范围 1..32768）；不是模型可调参数。' },
      heartbeat: HEARTBEAT_SCHEMA,
      quota: QUOTA_SCHEMA,
      usage: {
        type: 'object',
        description: '本轮回答的上下文用量，来自 console4Json 的 SSE 响应：input_tokens 是本轮输入 tokens（含历史上下文），output_tokens 是回答消耗，context_window 是 ContextWindow（1000000），percent = total_tokens / context_window × 100。只反映最近一次回答时的状态；没抓到响应时不出现。',
        properties: {
          input_tokens: { type: 'number', description: '本轮输入 tokens（含历史上下文）' },
          output_tokens: { type: 'number', description: '本轮回答输出 tokens' },
          total_tokens: { type: 'number', description: '输入 + 输出' },
          context_window: { type: 'number', description: '模型上下文窗口大小（页面模型信息里的 ContextWindow）' },
          percent: { type: 'number', description: '已用百分比，0~100' },
          progress: { type: 'number', description: '已用比例，0~1，等于 percent/100' },
        },
        additionalProperties: false,
      },
      estimated_saved_tokens: {
        type: 'number',
        description: '仅 completed 且拿到真实 usage 时出现：估算千问本轮替主模型分担的 token 毛量，优先等于 usage.total_tokens，缺失时等于 usage.input_tokens + usage.output_tokens。它把千问的输入与输出都计入外部工作量，未扣主模型调用与阅读回答的开销，不是主模型账单的实测净节省，只用于量级参考；无 usage 时省略，不伪造 0。',
      },
      error: { type: 'string', description: 'failed 时的具体错误说明；平台页面有错误详情时会另起一行附上「错误详情：」原文，同时映射到 error_detail。' },
    },
    required: ['ok'],
  },
  render: (_args, value) => {
    if (!value.ok) {
      const interruptIssue = typeof value.error_code === 'string' && value.error_code.startsWith('INTERRUPT_')
      const head = interruptIssue ? `${value.error || '中断操作未完成'}` : `千问 AI 平台调用失败：${value.error || '未知错误'}`
      const codeLine = value.error_code ? `错误码：${value.error_code}${value.request_id ? ` · RequestId：${value.request_id}` : ''}` : ''
      const errorDetail = typeof value.error_detail === 'string' ? value.error_detail.trim() : ''
      const detailLine = errorDetail && !String(value.error || '').includes(errorDetail) ? `错误详情：${errorDetail}` : ''
      const quotaLine = describeQuota(value.quota)
      const heartbeatLine = describeHeartbeat(value.heartbeat)
      const quotaAdvice = value.error_code === 'VISITOR_QUOTA_EXHAUSTED'
        ? '本次在当前访客上下文提交前被拦截：问题没有发出、没有被回答，也没有新增消耗。不要在原上下文反复重试；要继续可显式使用 new_visitor:true 新开隔离访客上下文重提原问题（新访客从 0 计次），原访客额度不会恢复；也可由用户登录。'
        : ''
      const warn = value.save_error ? `磁盘快照写入有警告：${value.save_error}。恢复前先读取快照核对实际内容，不要把内存进度当作已保存字符。` : ''
      if (!(value.saved_chars > 0 && value.saved_path)) {
        return [{ type: 'text', text: [head, codeLine, detailLine, quotaLine, heartbeatLine, quotaAdvice, warn].filter(Boolean).join('\n') }]
      }
      const inline = typeof value.partial_output === 'string' && value.partial_output.trim() ? value.partial_output : ''
      return [{
        type: 'text',
        text: [
          head,
          codeLine,
          detailLine,
          quotaLine,
          heartbeatLine,
          `已保留部分输出：${value.saved_chars} 字符，磁盘快照：${value.saved_path}`,
          ...(warn ? [warn] : []),
          '这只是失败前已落盘的部分正文，不是完整 answer，也不是上游确认截断。',
          ...(inline ? [
            '已落盘部分正文全文直接内联在下方（就是 saved_path 的内容，无需再读取文件）：',
            '----- 已落盘部分正文开始 -----',
            inline,
            '----- 已落盘部分正文结束 -----',
            '若要续写：直接用上面内联的部分正文作为上下文，明确要求从保存的末尾继续、不要重复已有部分；需要核对原文时才读取 saved_path。不要只发「继续」——原生成已失败，那会变成无上下文的新提问。',
          ] : [
            '若要续写：先读取 saved_path，把已有内容一并作为上下文明确要求从末尾继续、不要重复已有部分；不要只发「继续」——原生成已失败，那会变成无上下文的新提问。',
          ]),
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
          `千问仍在生成 · 本次已等待 ${waited} · 预算到期时可见 ${Number(value.partial_chars) || 0} 字符`,
          '这不是输出截断，也不是失败。原回答仍在后台继续生成，请不要发「继续」或重新提问。',
          ...saved,
          ...[describeHeartbeat(value.heartbeat), describeQuota(value.quota)].filter(Boolean),
          `任务 job_id：${value.job_id}`,
          `下一步：调用 qwen_ai_chat({ job_id: ${value.job_id}, timeout_ms: 60000 })。若仍未完成会继续返回同一 job_id；完成后返回完整 answer。`,
          '判断思考是否还在输出看 heartbeat.thinking_bytes：续取时它持续增大＝思考仍在产出，继续等待即可；sse_bytes 只是整条流传输量，增长不等于思路在前进。',
          '若仍在 awaiting-output、可见正文为 0，且反复续取 thinking_bytes 长时间不增长、thinking_idle_ms 持续增大，说明思考输出已停滞：可先用 qwen_ai_chat({ interrupt_job_id: "' + value.job_id + '" }) 停止僵住的当前轮；返回 interrupted 后再按其 continuation 指引发一次「继续」尝试唤醒。不要只因为等得久或网络还在传输就中断；若回答已进入 writing、partial_chars 在增长，也不要因思考字节冻结而中断。字段缺失表示尚未采样到，不可当成长时间不增长。',
        ].join('\n'),
      }]
    }
    if (value.status === 'interrupted') {
      const kept = typeof value.partial_output === 'string' && value.partial_output.length > 0 ? value.partial_output : ''
      const lines = [
        `千问输出已被主动中止（${value.job_id || '未知任务'}）：已点击页面「停止生成」并确认停止，保留截至中止的可见正文。`,
        '这是调用方主动打断当前一轮，不是正常完成，不是平台失败，也不是上游确认截断；不能当作完整回答交付。',
      ]
      if (value.save_error) lines.push(`磁盘快照写入有警告：${value.save_error}。以上保留内容以返回或内存中已捕获的可见正文为准，不要把磁盘旧内容当最新。`)
      if (kept) {
        lines.push(
          `已保留部分输出：${kept.length} 字符${value.saved_path ? ` · 磁盘快照：${value.saved_path}` : ''}`,
          '已保留的部分正文全文直接内联在下方，不需要再读取文件：',
          '----- 已落盘部分正文开始 -----',
          kept,
          '----- 已落盘部分正文结束 -----',
        )
        if (value.continuation === 'fresh_with_partial') {
          lines.push(
            '这次任务用了 new_visitor:true，是一次性隔离访客上下文，已随主动停止释放；不能用 session:"continue" 发「继续」，那接不到原隔离对话。',
            '若要续写：改用 session:"fresh"（如原常驻访客额度已耗尽或仍需隔离，再加 new_visitor:true 新开一份隔离上下文），在 prompt 里带原任务要求、必要资料，并把上面 partial_output 明确作为已写好的前缀，要求只从断点往下写、不要重复已有部分。',
          )
        } else {
          lines.push('若要让千问顺着这段已显示的正文继续：下一步调用 qwen_ai_chat({ prompt: "继续", session: "continue", timeout_ms: 300000 })，在同一会话发出新消息「继续」。')
        }
        lines.push('续写是新一轮生成：completed 的 answer 只是新写出来的文本，不包含上面这段前缀。必须把它接在 partial_output 之后并检查衔接、重复与未闭合代码块；不要把续写段单独当原答案，也不要未经核对声称拼出的代码可编译。隐藏的思考过程已被中止且不会恢复，只能从可见正文往下续。实机验证曾出现可见正文只显示到一项，平台却按未显示的内部进度续写、跳过中间一段的情况；不能假定『继续』一定紧接可见末尾。若结果有缺口或重复，不要把两段拼接冒充连续答案：可在同一会话再发明确纠正指令，指出可见正文停在哪里、缺少哪些编号/段落、不要重复或越过缺口，只补缺失区间并再次核对；或改用 fresh 带原要求与已保留前缀重写。')
      } else {
        lines.push(
          '停止时页面没有任何可见正文：等待发生在隐藏思考或服务端缓冲里，未写入正文快照。插件没有拿到可保留的隐藏推理或草稿，不能提供 partial_output 前缀，也无法确认平台内部进度是否丢失。',
        )
        if (value.continuation === 'session_continue_no_visible') {
          lines.push(
            '如果这是它长时间停在隐藏思考、看起来不再前进而做的止损：可以再做一次有损的唤醒尝试，调用 qwen_ai_chat({ prompt: "继续", session: "continue", timeout_ms: 300000 })。它只是重新提示平台继续，不是恢复已保存的前缀。',
            '平台可能保留了内部进度而接着写，也可能已经丢掉，结果可能仍为空、重复、从半句中间开始或跳过推理；即使返回非空，也只能说明重新提示拿到了这段文字，不能声称找回了原思考全过程，更不能当成完整原回答交付。若需要完整结果，优先用 session:"fresh" 带原要求、必要文件与已知上下文重提，或由你自己接手。',
            '不要在空正文上反复 interrupt+继续 刷进度；连续尝试仍无有效内容时改用 fresh 或换人接手。',
          )
        } else {
          lines.push('这个任务没有可用的同会话续写路径（例如一次性隔离访客上下文已随停止释放）。若要重做，用 session:"fresh" 并把原要求、必要文件和相关上下文带全重新提问，或由你自己接手；不要在空正文上反复 interrupt+继续。')
        }
      }
      return [{ type: 'text', text: lines.join('\n') }]
    }
    if (value.status === 'cancelled') {
      return [{ type: 'text', text: `千问任务已显式取消（${value.job_id || ''}）；原回答与该任务的磁盘快照已丢弃，不要向它发「继续」。` }]
    }
    if (value.status === 'failed') return [{ type: 'text', text: `千问 AI 平台调用失败：${value.error || '未知错误'}` }]
    const bits = []
    if (value.seconds) bits.push(`${value.seconds.toFixed(1)}s`)
    if (value.files?.length) bits.push(`${value.files.length} 个文件`)
    if (value.message_chars) bits.push(`${value.message_chars} 字符`)
    if (value.truncated) bits.push('上游确认截断')
    if (value.usage && Number.isFinite(Number(value.usage.percent))) bits.push(`上下文已用 ${Number(value.usage.percent).toFixed(2)}%`)
    if (Number.isFinite(Number(value.estimated_saved_tokens)) && Number(value.estimated_saved_tokens) >= 0) bits.push('预计节省 ' + Number(value.estimated_saved_tokens) + ' tokens（按千问用量毛估）')
    if (value.thinking) bits.push(`深度思考 强制开启 → ${value.thinking}`)
    if (Number.isFinite(Number(value.thinking_budget))) bits.push(`thinking_budget ${value.thinking_budget}`)
    if (describeQuota(value.quota)) bits.push(describeQuota(value.quota))
    const savedLine = value.saved_path && value.saved_chars >= 0
      ? value.save_error
        ? `\n磁盘快照未完整写入（${value.save_error}）；磁盘上保存到 ${value.saved_chars} 字符：${value.saved_path}。本次返回的完整 answer 不受影响，请勿只依赖磁盘快照续写。`
        : `\n完整回答已另存：${value.saved_path}（${value.saved_chars} 字符）`
      : value.save_error
        ? `\n磁盘快照写入失败：${value.save_error}。本次返回的完整 answer 不受影响，不要依赖磁盘快照恢复。`
        : ''
    return [{ type: 'text', text: `千问 AI 平台 · ${bits.join(' · ')}${savedLine}\n\n${value.answer || ''}` }]
  }
}

/** qwen_ai_status 的输出结构。 */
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
      pageReady: { type: 'boolean', description: '输入框、模型配置、思考按钮和发送按钮是否都已可交互；不代表额度一定充足。' },
      composerVisible: { type: 'boolean' },
      composerEditable: { type: 'boolean', description: '输入框是否真的可编辑；额度耗尽时通常可见但不可编辑。' },
      generating: { type: 'boolean', description: '页面是否正显示「停止生成」，即有一轮回答未结束（可能是别处发起的）。' },
      thinkingAvailable: { type: 'boolean', description: '页面上是否找到可见的「深度思考」按钮。' },
      pageNotice: { type: 'string', description: '页面访客额度/只读等提示的只读文本片段。' },
      quota: QUOTA_SCHEMA,
      error: { type: 'string', description: '只读探测页面状态时的错误（若有）。' },
      hint: { type: 'string' },
    },
    required: ['cdpAlive', 'port', 'pageFound'],
  },
  render: (_args, value) => {
    const base = value.cdpAlive
      ? `千问 AI 平台：调试端口 ${value.port} 在线${value.pageFound ? (value.pageReady === false ? '，页面已找到但交互尚未就绪' : '，页面已就绪') : '，但没有找到对话页'}`
      : `千问 AI 平台：调试端口 ${value.port} 没有响应（插件会在下次调用时自动拉起 Chrome）`
    const lines = [base]
    if (value.quota && describeQuota(value.quota)) lines.push(describeQuota(value.quota))
    else if (value.pageFound) lines.push('访客额度：暂未取得（不影响尝试；若页面提示只读或耗尽，插件会在发送前拒绝）')
    if (value.generating) lines.push('页面当前有一轮回答正在生成。')
    if (value.composerEditable === false) lines.push('输入框当前不可编辑：常见原因是访客额度耗尽或页面尚未初始化完成。')
    if (value.pageNotice) lines.push(`页面提示：${value.pageNotice}`)
    if (value.error) lines.push(`状态探测错误：${value.error}`)
    return [{ type: 'text', text: lines.join('\n') }]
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
    // 中断流程正点击停止时，原收集器可能先看到“正文稳定、流结束”并把半截当 completed；先扣住，由 interruptJob 定性。
    if (job.interrupting) { job.deferredRaw = raw; return }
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
    const heartbeat = mapHeartbeat(latest.heartbeat)
    const quota = mapQuota(latest.quota || job.quota)
    return {
      ok: true,
      status: 'generating',
      job_id: job.id,
      waited_ms: Math.max(0, Math.round(Number.isFinite(waitedMs) ? waitedMs : 0)),
      partial_chars: latest.partialChars,
      ...(latest.savedPath ? { saved_path: latest.savedPath, saved_chars: latest.savedChars } : {}),
      ...(latest.saveError ? { save_error: latest.saveError } : {}),
      ...(heartbeat ? { heartbeat } : {}),
      ...(quota ? { quota } : {}),
      ...(Number.isFinite(Number(latest.thinkingBudget)) ? { thinking_budget: Number(latest.thinkingBudget) } : {}),
    }
  }

  function registerGeneratingJob(stage, jobId, { newVisitor = false } = {}) {
    const job = {
      id: jobId,
      status: 'running',
      targetId: typeof stage.targetId === 'string' ? stage.targetId : '',
      newVisitor: newVisitor === true,
      child: stage.child,
      done: stage.done,
      createdAt: Date.now(),
      stageAt: Date.now(),
      stageSeconds: stage.seconds || 0,
      partialChars: stage.partialChars || 0,
      savedPath: stage.savedPath || '',
      savedChars: stage.savedChars || 0,
      saveError: stage.saveError || '',
      heartbeat: stage.heartbeat || null,
      quota: stage.quota || null,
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
        const { QwenAiBridge } = await import('./bridge.mjs')
        bridge = new QwenAiBridge({
          port: config.cdpPort,
          chromeExe: config.chromeExe,
          profileDir: config.profileDir,
          homeUrl: config.homeUrl,
          autoLaunch: false,
          ...(job.targetId ? { targetId: job.targetId } : {}),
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

  /**
   * 主动中止一轮（不是取消）：点页面「停止生成」并确认停下，保留此刻可见正文为 interrupted。
   * 不自动发送「继续」：新开一轮要有独立的等待预算和可审阅的返回值，由调用方在看清保留正文后显式发起。
   */
  async function interruptJob(job) {
    if (job.status !== 'running') return job.result
    if (job.interrupting) return { ok: false, status: 'failed', job_id: job.id, error_code: 'INTERRUPT_IN_PROGRESS', error: `任务 ${job.id} 正在中断处理中；没有重复点击停止或发送「继续」，请稍后用 job_id 领取结果。` }
    job.interrupting = true
    job.deferredRaw = null
    let bridge = null
    try {
      let stoppedInfo
      if (typeof hooks.stopGenerating === 'function') {
        const hookResult = await hooks.stopGenerating(job)
        stoppedInfo = hookResult && typeof hookResult === 'object' ? hookResult : { wasGenerating: true, clicked: true, stopped: true }
      } else {
        const { QwenAiBridge } = await import('./bridge.mjs')
        bridge = new QwenAiBridge({ port: config.cdpPort, chromeExe: config.chromeExe, profileDir: config.profileDir, homeUrl: config.homeUrl, autoLaunch: false, ...(job.targetId ? { targetId: job.targetId } : {}) })
        await bridge.connect()
        stoppedInfo = await bridge.stopGenerating()
      }
      if (!stoppedInfo || !stoppedInfo.wasGenerating) {
        // 页面已不在生成：多半是自然完成与中断同时发生。只归位为自然结果，绝不把自然完成伪造成 interrupted。
        job.interrupting = false
        const raw = job.deferredRaw; job.deferredRaw = null
        if (raw) finishJob(job, raw)
        if (job.status !== 'running') return job.result
        await waitForJob(job, 5000)
        if (job.status !== 'running') return job.result
        return { ok: false, status: 'failed', job_id: job.id, error_code: 'INTERRUPT_NOT_ACTIVE', error: `没有中止 ${job.id}：页面已不再显示「停止生成」，任务可能正在自然收尾，本次没有点击停止也没有发「继续」。请继续用 job_id 领取原结果。` }
      }
      if (!stoppedInfo.stopped) {
        job.interrupting = false
        const raw = job.deferredRaw; job.deferredRaw = null
        if (raw) finishJob(job, raw)
        if (job.status !== 'running') return job.result
        return { ok: false, status: 'failed', job_id: job.id, error_code: 'INTERRUPT_FAILED', error: `尝试停止 ${job.id} 失败：点击「停止生成」后页面仍在生成。原任务没有被中止，仍可用 job_id 续取；本次没有发「继续」，不要重复提问。` }
      }
      // 已确认页面停止生成。先取停止后的 DOM 可见正文，再终止收集子进程，最后由父进程把快照定为 interrupted。
      let kept = typeof stoppedInfo.text === 'string' ? stoppedInfo.text : ''
      if (!kept && bridge) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        const page = await bridge.readAnswer().catch(() => null)
        if (page && typeof page.text === 'string') kept = page.text
      }
      const rawBeforeKill = job.deferredRaw; job.deferredRaw = null
      await retireCollector(job.child)
      // 杀收集器可能让它发出 「进程已退出」之类失败事件；那不是自然结果，只接纳迟到的成功正文。
      const lateRaw = job.deferredRaw; job.deferredRaw = null
      for (const raw of [rawBeforeKill, lateRaw]) {
        if (raw && raw.ok && typeof raw.answer === 'string' && raw.answer.length > kept.length) kept = raw.answer
      }
      const latest = job.progress || job
      const savedBefore = latest.savedPath ? readSavedText(latest.savedPath) : ''
      if (savedBefore.length > kept.length) kept = savedBefore
      let info = null
      try {
        const cp = new AnswerCheckpoint({ dir: config.saveDir, jobId: job.id })
        if (kept) cp.update(kept)
        info = cp.interrupt(new Error('调用方通过 interrupt_job_id 主动中止：已点击页面停止生成；以下是截至中止的可见正文，不是完整回答。'))
      } catch (e) { info = { saveError: e?.message || String(e) } }
      const heartbeat = mapHeartbeat(latest.heartbeat)
      const quota = mapQuota(latest.quota || job.quota)
      job.interrupting = false
      job.status = 'interrupted'
      job.finishedAt = Date.now()
      job.result = {
        ok: true,
        status: 'interrupted',
        job_id: job.id,
        partial_chars: kept.length,
        ...(kept ? { partial_output: kept, continuation: job.newVisitor ? 'fresh_with_partial' : 'session_continue' } : job.newVisitor ? {} : { continuation: 'session_continue_no_visible' }),
        ...(info?.saved && info.savedChars > 0 ? { saved_path: info.path, saved_chars: info.savedChars } : {}),
        ...(info?.saveError ? { save_error: info.saveError } : {}),
        ...(heartbeat ? { heartbeat } : {}),
        ...(quota ? { quota } : {}),
        ...(Number.isFinite(Number(latest.thinkingBudget)) ? { thinking_budget: Number(latest.thinkingBudget) } : {}),
      }
      notify(job)
      return job.result
    } catch (e) {
      job.interrupting = false
      const raw = job.deferredRaw; job.deferredRaw = null
      if (raw) finishJob(job, raw)
      if (job.status !== 'running') return job.result
      return { ok: false, status: 'failed', job_id: job.id, error_code: 'INTERRUPT_FAILED', error: `尝试停止 ${job.id} 时出错（${e?.message || e}）；没有确认中止，也没有发「继续」。原任务可能仍在运行，请用 job_id 续取原结果。` }
    } finally {
      job.deferredRaw = null
      try { bridge?.close() } catch { /* ignore */ }
    }
  }

  ctx.tools.register({
    name: 'qwen_ai_chat',
    description: buildChatDescription(config),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          description: '要问千问 AI 平台的新问题或指令。文本加文件内容合计不超过 30 万字符。续取未完成任务时不要传 prompt，改传 job_id。',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '随附文件的绝对路径。这里走内容注入而不是平台上传：平台附件只把摘要交给模型（实测只收到摘要片段）。注入内容计入 30 万字符上限；传文件时 prompt 只写要它做什么。',
        },
        timeout_ms: {
          type: 'number',
          description: `单次等待预算（毫秒），默认 ${config.timeoutMs}。不是生成上限：到期仍在生成会返回 status=generating 和 job_id，原回答继续生成。续取时同样表示本次愿意等多久，可按需设 60000；大文件首次调用可给 300000。`,
        },
        session: {
          type: 'string',
          enum: ['fresh', 'continue'],
          description: '新 prompt 使用哪个页面会话，默认 fresh。fresh=先导航到干净会话（不延续任何旧上下文）；continue=不刷新，沿用当前页面上已完成的对话。continue 遇到生成中、只读、错误气泡、空会话或不可交互页面会明确失败，不会偷偷刷新或假装记得。仅跟 prompt 一起用，不能和 job_id/cancel_job_id/interrupt_job_id 同传。',
        },
        new_visitor: {
          type: 'boolean',
          description: '新提问是否改用全新的隔离访客上下文（相当于在同一 Chrome 进程新开无痕存储），默认 false。true 时新建临时浏览器上下文，不读取原持久配置的 cna/额度，也不改原访客已用次数；实测新访客的 getXUmidNumber 返回 used=0、limit=20、remaining=20。原持久会话与这个新上下文互相隔离，临时上下文在本轮收集结束后释放。只能和 prompt 同用，且必须 session=fresh；不能和 session=continue、job_id、cancel_job_id、interrupt_job_id 同用。',
        },
        job_id: {
          type: 'string',
          description: '续取上一次返回 status=generating 时给的任务句柄。只等待或领取原回答，不发送新消息；不要和 prompt 同时传。',
        },
        cancel_job_id: {
          type: 'string',
          description: '显式放弃并停止这个仍在生成的任务。只有用户明确要求不要该回答时才用；不要拿它当超时重试手段。',
        },
        interrupt_job_id: {
          type: 'string',
          description: '主动中止仍在生成的指定任务并保留已显示正文：点击页面「停止生成」，确认停止后任务以 ok=true、status=interrupted 返回，并把可见正文内联在 partial_output。它不是 cancel_job_id（取消会删快照且不可续写）。仅在同一任务反复续取仍长期无可见进展、你判断不值得再等或不需要这轮输出时使用；awaiting-output 且网络活动仍在持续通常说明还在深度思考/传输，不要仅凭几分钟没正文就停；但传输活动不等于思路在前进，若反复续取仍实质停滞、你判断再等无价值可以止损。普通常驻任务有可见正文返回 continuation=session_continue，可再调用 prompt:"继续"、session:"continue" 顺着写；若停止时一个字都没显示则返回 session_continue_no_visible，插件没拿到隐藏前缀，可把同会话「继续」当作有损唤醒尝试，可能仍为空/重复/跳段，不能声称恢复全部思考或当完整答案。用了 new_visitor:true 的一次性隔离任务有正文时返回 fresh_with_partial，上下文已释放，不能 session:continue，须用 session:"fresh"（可配 new_visitor:true）带原要求和 partial_output 已写前缀重发。任何续写结果都只是新一段，有前缀时要接在 partial_output 后并核对；实机曾出现「继续」越过可见断点、跳过未显示区间，必须检查首尾与缺口，不能假定紧接可见末尾，有缺口时按 render 指引显式纠正或 fresh 重写。不能与 prompt、files、job_id、cancel_job_id、session 或 new_visitor 同时使用。',
        },
      },
      required: [],
    },
    output: CHAT_OUTPUT,
    async execute(args, exec) {
      const jobIdArg = typeof args?.job_id === 'string' ? args.job_id.trim() : ''
      const cancelIdArg = typeof args?.cancel_job_id === 'string' ? args.cancel_job_id.trim() : ''
      const interruptIdArg = typeof args?.interrupt_job_id === 'string' ? args.interrupt_job_id.trim() : ''
      const prompt = typeof args?.prompt === 'string' ? args.prompt : ''
      const timeoutMs = Number(args?.timeout_ms) > 0 ? Number(args.timeout_ms) : config.timeoutMs
      if (args?.thinking !== undefined) throw new Error('thinking 已移除：qwen_ai_chat 每次提问都强制开启深度思考，不接受调用方选择或关闭')
      if (args?.new_visitor !== undefined && typeof args.new_visitor !== 'boolean') throw new Error('new_visitor 必须是布尔值 true 或 false')
      const session = args?.session === undefined ? 'fresh' : args.session
      if (session !== 'fresh' && session !== 'continue') throw new Error('session 只能是 fresh 或 continue')
      if ((jobIdArg || cancelIdArg || interruptIdArg) && (args?.session !== undefined || args?.new_visitor !== undefined)) throw new Error('session/new_visitor 只用于带 prompt 的新提问，不能和 job_id、cancel_job_id 或 interrupt_job_id 同时使用')
      if (interruptIdArg && (jobIdArg || cancelIdArg || prompt.trim() || (Array.isArray(args?.files) && args.files.length))) throw new Error('interrupt_job_id 只能单独使用，不能和 prompt、files、job_id 或 cancel_job_id 同时使用')
      const newVisitor = args?.new_visitor === true
      if (args?.thinking_budget !== undefined) throw new Error('thinking_budget 不是模型参数：每轮自动使用配置默认值（当前 ' + config.thinkingBudget + '），不接受调用方选择或关闭')
      if (newVisitor && session === 'continue') throw new Error('new_visitor 创建的是全新空白访客上下文，不能与 session=continue 同用；请用 session=fresh 并带齐原问题和上下文')

      if (cancelIdArg) {
        if (jobIdArg || prompt.trim()) throw new Error('cancel_job_id 不能和 prompt 或 job_id 同时使用')
        const job = jobs.get(cancelIdArg)
        if (!job) return toFailedOutput(`找不到任务 ${cancelIdArg}（可能已过期或 DSH 已重启）；不要再向旧任务发「继续」。`)
        return await cancelJob(job)
      }

      if (interruptIdArg) {
        const job = jobs.get(interruptIdArg)
        if (!job) return toFailedOutput(`找不到任务 ${interruptIdArg}（可能已过期或 DSH 已重启）；没有可中止的任务，也不会发送「继续」。`)
        return await interruptJob(job)
      }

      if (jobIdArg) {
        if (prompt.trim() || (Array.isArray(args?.files) && args.files.length)) {
          throw new Error('job_id 用于续取原回答，不能同时传 prompt 或 files；要问新问题请等原任务完成')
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
        return toFailedOutput('千问正在提交上一轮，尚不能开始新问题；也不要在原任务未完成时发「继续」。请稍后用同一工具领取原回答。')
      }

      const files = Array.isArray(args?.files) ? args.files.map((f) => String(f ?? '')).filter(Boolean) : []
      const jobId = `qwen-${randomUUID()}`
      startingJob = { id: jobId, at: Date.now() }
      try {
        const runtime = await getRuntime()
        const r = await spawnChat(runtime, {
          jobId,
          prompt,
          files,
          timeoutMs,
          cdpPort: config.cdpPort,
          chromeExe: config.chromeExe,
          profileDir: config.profileDir,
          homeUrl: config.homeUrl,
          saveDir: config.saveDir,
          session,
          newVisitor,
          thinkingBudget: config.thinkingBudget,
          autoLaunch: config.autoLaunch,
          appMode: config.appMode,
        }, { signal: exec?.signal, timeoutMs })
        if (r.stage === 'generating') {
          const job = registerGeneratingJob(r, jobId, { newVisitor })
          return pendingOutput(job, job.stageSeconds * 1000)
        }
        return r.result?.ok ? toCompletedOutput(r.result) : toFailedOutput(r.result?.error, r.result)
      } finally {
        if (startingJob?.id === jobId) startingJob = null
      }
    },
  })

  ctx.tools.register({
    name: 'qwen_ai_status',
    description: '检查千问 AI 平台（Qwen4-Max 体验页）的 CDP 连接状态：端口是否在监听、页面是否就绪、Chrome 与配置目录是否存在。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: STATUS_OUTPUT,
    async execute() {
      const { QwenAiBridge } = await import('./bridge.mjs')
      const bridge = new QwenAiBridge({
        port: config.cdpPort,
        chromeExe: config.chromeExe,
        profileDir: config.profileDir,
        homeUrl: config.homeUrl,
        autoLaunch: false,
      })
      const r = await bridge.status()
      const hint = r.cdpAlive
        ? (r.pageFound ? '' : '端口在线但没有对话页，下次调用会导航过去。')
        : '端口没有响应；下次 qwen_ai_chat 会自动拉起 Chrome。'
      return {
        cdpAlive: Boolean(r.cdpAlive),
        port: Number(r.port) || config.cdpPort,
        pageFound: Boolean(r.pageFound),
        ...(r.url ? { url: String(r.url) } : {}),
        ...(r.chromeExeExists === undefined ? {} : { chromeExeExists: Boolean(r.chromeExeExists) }),
        ...(r.profileDirExists === undefined ? {} : { profileDirExists: Boolean(r.profileDirExists) }),
        ...(typeof r.pageReady === 'boolean' ? { pageReady: r.pageReady } : {}),
        ...(typeof r.composerVisible === 'boolean' ? { composerVisible: r.composerVisible } : {}),
        ...(typeof r.composerEditable === 'boolean' ? { composerEditable: r.composerEditable } : {}),
        ...(typeof r.generating === 'boolean' ? { generating: r.generating } : {}),
        ...(typeof r.thinkingAvailable === 'boolean' ? { thinkingAvailable: r.thinkingAvailable } : {}),
        ...(r.pageNotice ? { pageNotice: String(r.pageNotice) } : {}),
        ...(mapQuota(r.quota) ? { quota: mapQuota(r.quota) } : {}),
        ...(r.error ? { error: String(r.error) } : {}),
        ...(hint ? { hint } : {}),
      }
    },
  })
}
