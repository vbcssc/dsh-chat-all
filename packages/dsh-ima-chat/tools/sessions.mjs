#!/usr/bin/env node
/**
 * 查 ima 网页版的历史会话：列出最近的，或按标题关键词 / 会话 id 前缀查找。
 *
 *   node tools/sessions.mjs [--query "TCP"] [--limit 20] [--json]
 *   echo '{"query":"TCP","limit":20}' | node tools/sessions.mjs --stdin-json --json
 */

import { ImaBridge, DEFAULT_PORT, DEFAULT_HOME, DEFAULT_CHROME } from '../lib/bridge.mjs'

const HELP = `用法:
  node tools/sessions.mjs [选项]

选项:
  --query <文本>         标题关键词（不区分大小写的子串）或会话 id 前缀；不给就列出最近会话
  --limit <条数>         最多返回多少条（默认 20，上限 200）
  --cdp <端口>           CDP 调试端口（默认 ${DEFAULT_PORT}）
  --exe <路径>           Chrome 主程序
  --site <url>           站点地址
  --stdin-json           从 stdin 读 JSON 请求
  --json                 输出 JSON
  -h, --help             显示本帮助
`

const opts = {
  query: '',
  limit: 20,
  cdp: DEFAULT_PORT,
  exe: DEFAULT_CHROME,
  site: DEFAULT_HOME,
  stdinJson: false,
  json: false,
}

const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  switch (a) {
    case '--query': case '--q': opts.query = argv[++i] ?? ''; break
    case '--limit': opts.limit = Number(argv[++i]) || opts.limit; break
    case '--cdp': case '--cdp-port': opts.cdp = Number(argv[++i]) || DEFAULT_PORT; break
    case '--exe': opts.exe = argv[++i]; break
    case '--site': opts.site = argv[++i]; break
    case '--stdin-json': opts.stdinJson = true; break
    case '--json': opts.json = true; break
    case '-h': case '--help': console.log(HELP); process.exit(0); break
    default:
      if (a.startsWith('-')) { console.error(`未知参数: ${a}\n${HELP}`); process.exit(2) }
  }
}

const out = (obj) => {
  if (opts.json || opts.stdinJson) { console.log(JSON.stringify(obj)); return }
  if (!obj.ok) { console.error(`失败: ${obj.error}`); return }
  for (const s of obj.sessions || []) {
    const when = s.updated_at ? s.updated_at.replace('T', ' ').slice(0, 19) : ''
    console.log(`${s.id}  ${when}  ${s.title}`)
  }
  console.error(`— ${obj.matched} 条` + (obj.total ? `（账号下共 ${obj.total} 条）` : ''))
}

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

/** 毫秒时间戳转 ISO；无效返回 undefined（不写这个字段）。 */
function iso(ms) {
  return Number.isFinite(Number(ms)) && Number(ms) > 0 ? new Date(Number(ms)).toISOString() : undefined
}

/** 只保留工具输出 schema 里声明的字段。 */
function shape(s) {
  const at = iso(s.updatedAt)
  return {
    id: s.id,
    title: s.title,
    ...(at ? { updated_at: at } : {}),
    ...(s.attachments ? { attachments: s.attachments } : {}),
  }
}

// bridge 要等 stdin 解析完再建：cdpPort 可能来自 stdin
let bridge = null

try {
  if (opts.stdinJson) {
    const raw = await readStdin()
    const j = raw.trim() ? JSON.parse(raw) : {}
    if (typeof j.query === 'string') opts.query = j.query
    if (Number(j.limit) > 0) opts.limit = Number(j.limit)
    if (Number(j.cdpPort) > 0) opts.cdp = Number(j.cdpPort)
    if (typeof j.chromeExe === 'string' && j.chromeExe) opts.exe = j.chromeExe
    if (typeof j.homeUrl === 'string' && j.homeUrl) opts.site = j.homeUrl
  }

  bridge = new ImaBridge({
    port: opts.cdp,
    chromeExe: opts.exe,
    homeUrl: opts.site,
  })
  await bridge.connect()

  const limit = Math.max(1, Math.min(200, Number(opts.limit) || 20))
  const query = String(opts.query || '').trim()
  if (query) {
    const r = await bridge.findSessions(query, { maxScan: 200 })
    out({
      ok: true,
      total: r.totalSize,
      matched: r.sessions.length,
      scanned: r.scanned,
      ...(r.isEnd ? {} : { partial: true }),
      sessions: r.sessions.slice(0, limit).map(shape),
    })
  } else {
    const r = await bridge.listSessions({ limit })
    out({
      ok: true,
      total: r.totalSize,
      matched: r.sessions.length,
      ...(r.hasMore ? { partial: true } : {}),
      sessions: r.sessions.map(shape),
    })
  }
} catch (e) {
  out({ ok: false, error: e?.message || String(e) })
  process.exitCode = 1
} finally {
  bridge?.close()
}
