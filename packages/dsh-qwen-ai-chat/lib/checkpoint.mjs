import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'

/** 跨进程重启保留的正文快照目录；可用插件配置 saveDir 覆盖。 */
export const DEFAULT_CHECKPOINT_DIR = path.join(os.homedir(), '.dsh', 'qwen-ai-chat', 'checkpoints')
export const CHECKPOINT_VERSION = 1

let tmpSeq = 0

/** 把不可信 jobId 变成单个安全文件名；发生替换或截断时加原值哈希防碰撞。 */
export function checkpointKey(jobId) {
  const raw = String(jobId ?? '').trim() || 'manual'
  let safe = raw.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'manual'
  if (safe !== raw || raw.length > 80) {
    safe = `${safe.slice(0, 64)}-${createHash('sha256').update(raw).digest('hex').slice(0, 8)}`
  }
  return `job-${safe}`
}

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}-${++tmpSeq}.tmp`
  try {
    fs.writeFileSync(tmp, data, 'utf8')
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw e
  }
}

export function normalizeCheckpointError(error) {
  const page = error?.pageError && typeof error.pageError === 'object' ? error.pageError : null
  if (page) {
    return {
      code: String(page.code || ''),
      requestId: String(page.requestId || ''),
      message: String(page.message || ''),
      ...(page.errorDetail ? { errorDetail: String(page.errorDetail) } : {}),
      detail: String(error?.message || page.message || ''),
    }
  }
  const detail = typeof error === 'string' ? error : String(error?.message || error || '未知错误')
  return { message: detail, detail }
}

/** 一个回答的磁盘快照：<safe job>.md 是原文，<safe job>.json 是状态/错误元数据。 */
export class AnswerCheckpoint {
  constructor({ dir = DEFAULT_CHECKPOINT_DIR, jobId = 'manual', now = Date.now } = {}) {
    this.dir = path.resolve(String(dir || DEFAULT_CHECKPOINT_DIR))
    this.jobId = String(jobId || 'manual')
    this.key = checkpointKey(this.jobId)
    this.path = path.join(this.dir, this.key + '.md')
    this.statePath = path.join(this.dir, this.key + '.json')
    this.text = ''
    this.status = 'idle'
    this.saved = false
    this.savedChars = 0
    this.updatedAt = 0
    this.error = null
    this.saveError = ''
    this._now = typeof now === 'function' ? now : Date.now
  }

  info() {
    const out = {
      jobId: this.jobId,
      path: this.path,
      statePath: this.statePath,
      chars: this.text.length,
      status: this.status,
      saved: this.saved,
      savedChars: this.savedChars,
    }
    if (this.updatedAt) out.updatedAt = this.updatedAt
    if (this.error) out.error = this.error
    if (this.saveError) out.saveError = this.saveError
    return out
  }

  /** 生成中只前进不后退：空正文/更短的瞬时 DOM 快照不能覆盖已保存的更多内容。 */
  update(text) {
    if (this.status !== 'idle' && this.status !== 'generating') return this.info()
    const next = typeof text === 'string' ? text : ''
    if (!next.trim()) return this.info()
    if (this.text && next.length < this.text.length) return this.info()
    if (next === this.text && this.status === 'generating' && this.saved && !this.saveError) return this.info()
    this._persist(next, 'generating', null)
    return this.info()
  }

  /** 只有确认完整收尾才调用；最终全文是权威版本。 */
  complete(text) {
    const next = typeof text === 'string' ? text : ''
    if (!next.trim()) {
      if (this.status !== 'completed') this.interrupt(new Error('回答完成时正文为空，未写入有效快照'))
      return this.info()
    }
    if (this.status === 'completed' && next === this.text && this.saved && !this.saveError) return this.info()
    this._persist(next, 'completed', null)
    return this.info()
  }

  /** 失败/中断只更新元数据，保留已落盘正文；一旦 complete 成功，迟到错误不降级。 */
  interrupt(error) {
    if (this.status === 'completed') return this.info()
    if (this.status === 'interrupted' && this.saved && !this.saveError) return this.info()
    const normalized = normalizeCheckpointError(error)
    this._persist(this.text, 'interrupted', normalized)
    return this.info()
  }

  _persist(next, status, error) {
    const prev = { text: this.text, status: this.status, error: this.error, updatedAt: this.updatedAt }
    this.text = next
    this.status = status
    this.error = error
    let wroteText = false
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      writeAtomic(this.path, next)
      wroteText = true
      this.saved = true
      this.savedChars = next.length
      const metadata = {
        version: CHECKPOINT_VERSION,
        job_id: this.jobId,
        status,
        complete: status === 'completed',
        chars: next.length,
        updated_at: new Date(this._now()).toISOString(),
        text_file: path.basename(this.path),
      }
      if (error) metadata.error = error
      writeAtomic(this.statePath, JSON.stringify(metadata, null, 2) + '\n')
      this.updatedAt = this._now()
      this.saveError = ''
      return true
    } catch (e) {
      this.saveError = e?.message || String(e)
      if (!wroteText) {
        // 正文没换成磁盘版本时，内存状态不能假装已完成；保留上一次成功落盘的状态供下次重试。
        this.text = prev.text
        this.status = prev.status
        this.error = prev.error
        this.updatedAt = prev.updatedAt
      }
      return false
    }
  }
}

/** 读取已落盘快照原文；文件缺失、不可读或只有空白时返回空串，调用方保留 saved_path 回退。 */
export function readSavedText(filePath) {
  if (typeof filePath !== 'string' || !filePath) return ''
  try {
    const text = fs.readFileSync(filePath, 'utf8')
    return text.trim() ? text : ''
  } catch {
    return ''
  }
}

/** 显式取消时清掉该任务自己的快照与残留临时文件。 */
export function discardCheckpoint(dir, jobId) {
  const key = checkpointKey(jobId)
  const removed = []
  let names = []
  try { names = fs.readdirSync(path.resolve(String(dir || DEFAULT_CHECKPOINT_DIR))) } catch { return removed }
  for (const name of names) {
    const own = name === key + '.md' || name === key + '.json' || (name.startsWith(key + '.') && name.endsWith('.tmp'))
    if (!own) continue
    try { fs.rmSync(path.join(dir, name), { force: true }); removed.push(name) } catch { /* best effort */ }
  }
  return removed
}
