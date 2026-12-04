// DSH ⇄ Operit2 双向聊天转换插件。
// 正向：DSH 会话 -> operit_chat_archive v5 JSON（Operit2 可导入）
// 反向：Operit2 归档 JSON -> DSH session.v4.jsonl.zstd 会话
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

export const name = 'local-chat-to-operit2'

const SESSIONS_ROOT = path.join(os.homedir(), '.dsh', 'sessions')
const DOWNLOAD_DIR = '/sdcard/Download/DSH-Go'
// 反向导入：从下载目录读取 Operit2 归档 JSON
const IMPORT_DIRS = ['/sdcard/Download/DSH-Go', '/sdcard/Download']

function zh(event) {
  return !String(event?.locale || '').startsWith('en')
}

// ---------- DSH 会话读取 ----------
function listSessions() {
  const out = []
  let roots = []
  try { roots = fs.readdirSync(SESSIONS_ROOT) } catch { return out }
  for (const root of roots) {
    const rootDir = path.join(SESSIONS_ROOT, root)
    let entries = []
    try { entries = fs.readdirSync(rootDir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const file = path.join(rootDir, e.name, 'session.v4.jsonl.zstd')
      if (!fs.existsSync(file)) continue
      try {
        const parsed = parseSession(file)
        if (!parsed.messages.length) continue
        out.push({
          id: e.name, file,
          title: parsed.title || e.name.replace(/^session-/, '').slice(0, 12),
          count: parsed.messages.length, mtime: fs.statSync(file).mtimeMs, parsed,
        })
      } catch { /* 跳过 */ }
    }
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

function decompress(file) {
  return zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
}

function parseSession(file) {
  const records = []
  for (const line of decompress(file).split('\n').filter(Boolean)) {
    try { records.push(JSON.parse(line)) } catch { /* 忽略坏行 */ }
  }
  const meta = records.find((r) => r.type === 'session') || {}
  const titleRec = records.find((r) => r.type === 'session/title')
  const title = titleRec?.data?.title || meta.id || path.basename(path.dirname(file))
  const textOf = (content) => {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.map((c) => (c && c.type === 'text' ? (c.text || '') : '')).join('')
  }
  const messages = []
  for (const r of records) {
    if (r.type === 'user/message') {
      const text = textOf(r.data?.content)
      if (!text) continue
      if (/^<system-reminder>/.test(text) || /^Current runtime context\./.test(text) || /^Time sampled while/.test(text)) continue
      messages.push({ sender: 'user', text, time: r.time || Date.now() })
    } else if (r.type === 'assistant/message') {
      const content = r.data?.message?.content || []
      let output = ''
      for (const c of content) {
        if (c && c.type === 'text' && typeof c.text === 'string') output += c.text
      }
      if (output.trim()) {
        const src = r.data?.message?.source || {}
        messages.push({ sender: 'assistant', text: output.trim(), time: r.time || Date.now(), model: src.model || '', provider: src.provider || '' })
      }
    }
  }
  return { meta, title, messages }
}

// ---------- 正向：生成 Operit2 v5 归档 ----------
function millisToLocal(millis) {
  const d = new Date(millis)
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

function makeArchiveMessage(sender, text, timestamp, modelName, msg) {
  const role = sender === 'user' ? 'user' : sender === 'system' ? 'system' : 'assistant'
  const model = (msg && msg.model) || modelName || ''
  const provider = (msg && msg.provider) || ''
  const parts = [{ partId: 'part-0', sequence: 0, kind: 'markdown', content: text, toolCallId: null, toolName: null, attributes: {} }]
  const common = {
    roleName: '', pluginExtensions: {}, provider, modelName: model,
    inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
    sentAt: timestamp, outputDurationMs: 0, waitDurationMs: 0, completedAt: timestamp,
  }
  return {
    baseMessage: {
      sender: role, parts, timestamp, ...common,
      selectedVariantIndex: 0, variantCount: 1, displayMode: 'NORMAL', isFavorite: false,
    },
    variants: [],  // base message 即 variant 0，不能重复
  }
}

function buildArchive(sessions, modelName) {
  const chats = []
  let ts = Date.now()
  const batch = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  sessions.forEach((s, idx) => {
    const parsed = s.parsed || parseSession(s.file)
    if (!parsed.messages.length) return
    const messages = parsed.messages.map((m) => makeArchiveMessage(m.sender, m.text, ++ts, modelName, m))
    const created = parsed.meta?.createdAt || s.mtime || Date.now()
    chats.push({
      id: 'dsh-' + batch + '-' + s.id,
      title: parsed.title || s.title || 'DSH 会话',
      group: 'DSH 导入', pluginExtensions: {}, messages,
      createdAt: millisToLocal(created), updatedAt: millisToLocal(s.mtime || created),
      inputTokens: 0, outputTokens: 0, currentWindowSize: 0,
      displayOrder: idx, workspaceId: null, parentChatId: null, locked: false, pinned: false,
    })
  })
  return { archiveType: 'operit_chat_archive', formatVersion: 5, exportedAt: Date.now(), workspaces: [], chats }
}

// ---------- 反向：读取 Operit2 归档 ----------
function listArchives() {
  const out = []
  for (const dir of IMPORT_DIRS) {
    let files = []
    try { files = fs.readdirSync(dir) } catch { continue }
    for (const f of files) {
      if (!/^operit-chat-.*\.json$/.test(f) && !/archive.*\.json$/i.test(f)) continue
      const full = path.join(dir, f)
      try {
        const j = JSON.parse(fs.readFileSync(full, 'utf8'))
        if (j.archiveType !== 'operit_chat_archive') continue
        out.push({
          file: full, name: f, mtime: fs.statSync(full).mtimeMs,
          chats: (j.chats || []).length,
          messages: (j.chats || []).reduce((a, c) => a + (c.messages || []).length, 0),
          archive: j,
        })
      } catch { /* 跳过无效 json */ }
    }
  }
  // 去重（同文件），按时间倒序
  const seen = new Set()
  const uniq = out.filter((a) => { if (seen.has(a.file)) return false; seen.add(a.file); return true })
  uniq.sort((a, b) => b.mtime - a.mtime)
  return uniq
}

function archiveToDshSession(archive, chat) {
  const msgRecords = []
  let seq = 1
  const baseTime = Date.now()
  // session 头
  const sessionId = 'session-' + (chat.id || ('imported-' + Date.now())).replace(/[^A-Za-z0-9_-]/g, '-')
  msgRecords.push({
    type: 'session', version: 4, id: sessionId,
    createdAt: baseTime, cwd: os.homedir(), isSeeded: false, delegationDepth: 0, agentPreset: 'standard',
  })
  const partsText = (m) => {
    const bm = m.baseMessage || {}
    const parts = bm.parts || []
    let text = parts.map((p) => (p && typeof p.content === 'string' ? p.content : '')).join('')
    if (!text && typeof bm.content === 'string') text = bm.content
    return text
  }
  for (const m of (chat.messages || [])) {
    const sender = (m.baseMessage || {}).sender || 'user'
    const text = partsText(m)
    if (!text) continue
    const role = sender === 'user' ? 'user' : 'assistant'
    const time = (m.baseMessage || {}).timestamp || baseTime
    msgRecords.push({
      type: role === 'user' ? 'user/message' : 'assistant/message',
      seq: seq++, time,
      data: role === 'user'
        ? { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: 'import-' + seq }
        : { message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', model: (m.baseMessage || {}).modelName || '' } } },
      surfaceOp: 'append',
    })
  }
  // 标题
  msgRecords.push({
    type: 'session/title', seq: seq++, time: baseTime,
    data: { title: chat.title || 'Operit2 导入', messageSeqs: [], source: { kind: 'fallback' } },
  })
  return {
    id: sessionId,
    lines: msgRecords.map((r) => JSON.stringify(r)).join('\n') + '\n',
    count: msgRecords.filter((r) => r.type === 'user/message' || r.type === 'assistant/message').length,
  }
}

function writeDshSession(session) {
  // 放到与当前工作区对应的 sessions 目录
  const rootDir = path.join(SESSIONS_ROOT, '--root-workspace--')
  const dir = path.join(rootDir, session.id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.lock'), '', 'utf8')
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(session.lines, 'utf8')))
  return dir
}

// ---------- UI ----------
function chinesePreview(session, limit = 700) {
  if (!session) return '点上方会话名查看中文对话预览'
  const msgs = session.parsed ? session.parsed.messages : (session.archive ? [] : [])
  const lines = msgs.slice(0, 8).map((m) => `【${m.sender === 'user' ? '我' : '助手'}】${m.text.replace(/\r/g, '').trim()}`)
  let out = lines.join('\n\n')
  if (out.length > limit) out = out.slice(0, limit) + '\n…（已截断）'
  return out || '（没有可预览的中文消息）'
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    let cache = null
    let archives = null
    const selected = new Set()
    let previewId = null
    let emitData = null
    let direction = 'toOperit2'   // 'toOperit2' | 'toDsh'
    let selectedArchive = null

    ctx.dshGo.panel('export', {
      view: (scope, caps) => {
        const zhUI = zh(caps)
        const toOp = direction === 'toOperit2'
        const header = [
          { type: 'text', text: zhUI ? 'DSH ⇄ Operit2 双向聊天转换' : 'DSH ⇄ Operit2 two-way chat converter', style: { size: 'subtitle' } },
          {
            type: 'actions', items: [
              { label: toOp ? '◉ DSH→Operit2' : '○ DSH→Operit2', value: 'dir-to', action: { id: 'set-dir', args: { dir: 'toOperit2' } } },
              { label: toOp ? '○ Operit2→DSH' : '◉ Operit2→DSH', value: 'dir-back', action: { id: 'set-dir', args: { dir: 'toDsh' } } },
            ],
          },
        ]
        const steps = [
          { label: zhUI ? '读取数据源' : 'Read source', status: { $: 'data.step0' } },
          { label: zhUI ? '解压 / 解析' : 'Parse', status: { $: 'data.step1' } },
          { label: toOp ? (zhUI ? '生成 Operit2 归档' : 'Build archive') : (zhUI ? '生成 DSH 会话' : 'Build DSH session'), status: { $: 'data.step2' } },
          { label: zhUI ? '写入输出目录' : 'Write output', status: { $: 'data.step3' } },
        ]

        let body
        if (toOp) {
          const list = cache || listSessions()
          const preview = previewId ? list.find((s) => s.id === previewId) : list[0]
          const totalMsg = list.reduce((a, s) => a + s.count, 0)
          const items = list.slice(0, 4).map((s, i) => ({
            label: `${selected.has(s.id) ? '✓' : '○'} ${i + 1}. ${s.title}（${s.count}条）`.slice(0, 60),
            value: s.id, action: { id: 'toggle', args: { id: s.id } },
          }))
          body = [
            { type: 'row', children: [
              { type: 'metric', label: zhUI ? '会话数' : 'Sessions', value: String(list.length), tone: 'info' },
              { type: 'metric', label: zhUI ? '消息数' : 'Messages', value: String(totalMsg), tone: 'info' },
              { type: 'metric', label: zhUI ? '已勾选' : 'Selected', value: String(selected.size), tone: 'good' },
            ] },
            { type: 'text', text: zhUI ? '① 勾选会话（点一下预览中文）' : '① Select sessions', style: { weight: 'bold' } },
            ...(list.length ? [{ type: 'actions', items }] : [{ type: 'callout', text: zhUI ? '没有聊天记录' : 'No sessions', tone: 'warn' }]),
            { type: 'text', text: zhUI ? '② 中文预览' : '② Preview', style: { weight: 'bold' } },
            { type: 'codeBlock', code: chinesePreview(preview), language: 'text' },
            { type: 'divider' },
            { type: 'form', submit: 'do-export', submitLabel: zhUI ? '转换成 Operit2' : 'Convert to Operit2', children: [
              { type: 'textField', label: zhUI ? '模型名（可选）' : 'Model (optional)', bind: 'data.model', placeholder: 'DeepSeek-V3' },
            ] },
            { type: 'callout', text: zhUI ? '输出到 /sdcard/Download/DSH-Go/ → Operit2「导入聊天 JSON」' : 'Output to /sdcard/Download/DSH-Go/', tone: 'info' },
          ]
        } else {
          const list = archives || listArchives()
          if (!selectedArchive && list.length) selectedArchive = list[0].file
          const items = list.slice(0, 4).map((a, i) => ({
            label: `${selectedArchive === a.file ? '✓' : '○'} ${i + 1}. ${a.name}（${a.chats}会话/${a.messages}条）`.slice(0, 60),
            value: a.file, action: { id: 'pick-archive', args: { file: a.file } },
          }))
          body = [
            { type: 'callout', text: zhUI ? '把 Operit2 导出的聊天归档 JSON 放到 /sdcard/Download/DSH-Go/ 或 Download/，这里会列出' : 'Put Operit2 JSON archives in /sdcard/Download/DSH-Go/ or Download/', tone: 'info' },
            { type: 'text', text: zhUI ? `找到 ${list.length} 个归档，已选 ${selectedArchive ? 1 : 0} 个` : `${list.length} archives found`, style: { weight: 'bold' } },
            ...(list.length ? [{ type: 'actions', items }] : [{ type: 'callout', text: zhUI ? '没找到 Operit2 归档 JSON' : 'No archive found', tone: 'warn' }]),
            { type: 'divider' },
            { type: 'form', submit: 'do-import', submitLabel: zhUI ? '导入为 DSH 会话' : 'Import to DSH', children: [
              { type: 'textField', label: zhUI ? '会话标题前缀（可选）' : 'Title prefix (optional)', bind: 'data.prefix', placeholder: '' },
            ] },
            { type: 'callout', text: zhUI ? '导入后需重启引擎，会话才会出现在对话列表' : 'Restart the engine after import', tone: 'info' },
          ]
        }

        return {
          v: 2, type: 'stack', title: zhUI ? '双向转换' : 'Two-way converter', accent: 'teal',
          children: [...header, { type: 'divider' }, ...body, { type: 'divider' },
            { type: 'text', text: zhUI ? '执行进度' : 'Progress', style: { weight: 'bold' } },
            { type: 'steps', items: steps },
            { type: 'text', text: { $: 'data.termLog' }, tone: 'muted' },
          ],
        }
      },
      data: (scope, emit) => {
        cache = listSessions()
        archives = listArchives()
        selected.clear()
        cache.slice(0, 2).forEach((s) => selected.add(s.id))
        if (!previewId && cache.length) previewId = cache[0].id
        if (!selectedArchive && archives.length) selectedArchive = archives[0].file
        emitData = emit
        emit({ model: '', prefix: '', step0: 'todo', step1: 'todo', step2: 'todo', step3: 'todo', termLog: '' })
        return () => { emitData = null }
      },
      actions: {
        'set-dir': (scope, event) => {
          direction = event?.value?.dir === 'toDsh' ? 'toDsh' : 'toOperit2'
          return { refresh: true }
        },
        toggle: (scope, event) => {
          const id = event?.value?.id
          if (!id) return {}
          if (selected.has(id)) selected.delete(id); else selected.add(id)
          previewId = id
          return { refresh: true }
        },
        'pick-archive': (scope, event) => {
          const f = event?.value?.file
          if (!f) return {}
          selectedArchive = f
          return { refresh: true }
        },
        'do-export': (scope, event) => ({
          pending: { label: zh(event) ? '正在转换…' : 'Converting…', timeoutMs: 60_000 },
          result: async (signal) => {
            const model = String(event?.value?.model || '').trim()
            const picks = (cache || []).filter((s) => selected.has(s.id))
            const state = { model, prefix: '', step0: 'todo', step1: 'todo', step2: 'todo', step3: 'todo', termLog: '' }
            const push = () => { if (emitData && !signal?.aborted) emitData({ ...state }) }
            const wait = (ms) => new Promise((r) => setTimeout(r, ms))
            const log = (line) => { state.termLog += (state.termLog ? '\n' : '') + line; push() }
            if (!picks.length) return { toast: zh(event) ? '请先勾选会话' : 'Select sessions first' }
            state.step0 = 'current'; push(); log('$ dsh export --to operit2 --chats ' + picks.length)
            await wait(250); if (signal?.aborted) return {}
            state.step0 = 'done'; state.step1 = 'current'; push(); log('[1/4] 扫描会话文件 OK')
            try {
              fs.mkdirSync(DOWNLOAD_DIR, { recursive: true })
              const archive = buildArchive(picks, model)
              await wait(250); if (signal?.aborted) return {}
              state.step1 = 'done'; state.step2 = 'current'; push(); log('[2/4] 解析并转换 OK')
              await wait(250); if (signal?.aborted) return {}
              const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
              const file = path.join(DOWNLOAD_DIR, `operit-chat-${stamp}.json`)
              state.step2 = 'done'; state.step3 = 'current'; push(); log('[3/4] 生成 operit_chat_archive v5 OK')
              fs.writeFileSync(file, JSON.stringify(archive), 'utf8')
              state.step3 = 'done'; push()
              const n = archive.chats.reduce((a, c) => a + c.messages.length, 0)
              log(`[4/4] 写入 ${path.basename(file)} OK`)
              log(`✓ 完成：${archive.chats.length} 会话 / ${n} 条`)
              return { toast: zh(event) ? `已导出 ${archive.chats.length} 会话/${n} 条` : `Exported ${archive.chats.length} chats/${n} msgs` }
            } catch (e) {
              ;['step0','step1','step2','step3'].forEach(k => { state[k] = 'failed' }); push()
              log('✗ 失败：' + String(e.message || e).slice(0, 40))
              return { toast: zh(event) ? '导出失败' : 'Export failed' }
            }
          },
        }),
        'do-import': (scope, event) => ({
          pending: { label: zh(event) ? '正在导入…' : 'Importing…', timeoutMs: 60_000 },
          result: async (signal) => {
            const prefix = String(event?.value?.prefix || '').trim()
            const state = { model: '', prefix, step0: 'todo', step1: 'todo', step2: 'todo', step3: 'todo', termLog: '' }
            const push = () => { if (emitData && !signal?.aborted) emitData({ ...state }) }
            const wait = (ms) => new Promise((r) => setTimeout(r, ms))
            const log = (line) => { state.termLog += (state.termLog ? '\n' : '') + line; push() }
            if (!selectedArchive) return { toast: zh(event) ? '请先选择归档' : 'Select an archive first' }
            state.step0 = 'current'; push(); log('$ dsh import --from operit2')
            await wait(250); if (signal?.aborted) return {}
            try {
              const j = JSON.parse(fs.readFileSync(selectedArchive, 'utf8'))
              state.step0 = 'done'; state.step1 = 'current'; push(); log('[1/4] 读取归档 OK')
              await wait(250); if (signal?.aborted) return {}
              const chats = j.chats || []
              state.step1 = 'done'; state.step2 = 'current'; push(); log(`[2/4] 解析 ${chats.length} 个会话 OK`)
              let total = 0
              const dirs = []
              for (const chat of chats) {
                const session = archiveToDshSession(j, chat)
                if (prefix) session.title = prefix + (chat.title || '')
                total += session.count
                dirs.push(writeDshSession(session))
              }
              await wait(250); if (signal?.aborted) return {}
              state.step2 = 'done'; state.step3 = 'current'; push(); log('[3/4] 生成 DSH session.v4.jsonl.zstd OK')
              state.step3 = 'done'; push(); log(`[4/4] 写入 ${dirs.length} 个会话目录 OK`)
              log(`✓ 完成：${dirs.length} 会话 / ${total} 条（重启引擎后可见）`)
              return { toast: zh(event) ? `已导入 ${dirs.length} 会话/${total} 条，请重启引擎` : `Imported ${dirs.length} chats, restart engine` }
            } catch (e) {
              ;['step0','step1','step2','step3'].forEach(k => { state[k] = 'failed' }); push()
              log('✗ 失败：' + String(e.message || e).slice(0, 40))
              return { toast: zh(event) ? '导入失败' : 'Import failed' }
            }
          },
        }),
      },
    })
  })
}
