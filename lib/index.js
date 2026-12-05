// DSH ⇄ Operit2 双向聊天转换插件 v1.0.2
// 正向：DSH 会话 -> operit_chat_archive v5 JSON（Operit2 可导入）
// 反向：Operit2 归档 JSON -> DSH session.v4.jsonl.zstd 会话
// 作者：鹙鸟
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import crypto from 'node:crypto'

export const name = 'local-chat-to-operit2'
const VERSION = '1.0.2'
const AUTHOR = '鹙鸟'

const SESSIONS_ROOT = path.join(os.homedir(), '.dsh', 'sessions')
const DOWNLOAD_DIR = '/sdcard/Download/DSH-Go'
const IMPORT_DIRS = ['/sdcard/Download/DSH-Go', '/sdcard/Download']
// 导入会话的固定存放根目录（保持稳定，避免每次换地方）
const IMPORT_SESSION_ROOT = path.join(SESSIONS_ROOT, '--root-workspace--')

const zh = (e) => !String(e?.locale || '').startsWith('en')

// 稳定哈希：同一会话永远得到同一 ID，不再每往返套一层前缀
function stableId(raw, prefix) {
  const h = crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 16)
  return prefix + h
}

// ---------- 正向读会话 ----------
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
          id: e.name, root, file,
          title: parsed.title || e.name.replace(/^session-/, '').slice(0, 12),
          count: parsed.messages.length, mtime: fs.statSync(file).mtimeMs, parsed,
          origin: parsed.origin || 'dsh',
        })
      } catch { /* 跳过坏会话 */ }
    }
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

function decompress(file) {
  return zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('')
}

function parseSession(file) {
  const records = []
  for (const line of decompress(file).split('\n').filter(Boolean)) {
    try { records.push(JSON.parse(line)) } catch { /* 忽略坏行 */ }
  }
  const meta = records.find((r) => r.type === 'session') || {}
  const titleRecs = records.filter((r) => r.type === 'session/title')
  const titleRec = titleRecs[titleRecs.length - 1]
  const title = titleRec?.data?.title || meta.id || path.basename(path.dirname(file))
  const messages = []
  for (const r of records) {
    if (r.type === 'user/message') {
      const text = textOfContent(r.data?.content)
      if (!text) continue
      if (/^<system-reminder>/.test(text) || /^Current runtime context\./.test(text) || /^Time sampled while/.test(text)) continue
      messages.push({ sender: 'user', text, time: r.time || Date.now() })
    } else if (r.type === 'assistant/message') {
      const content = r.data?.message?.content || []
      const output = content.map((c) => (c && c.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('')
      if (output.trim()) {
        const src = r.data?.message?.source || {}
        messages.push({ sender: 'assistant', text: output.trim(), time: r.time || Date.now(), model: src.model || '', provider: src.provider || '' })
      }
    }
  }
  // 识别我们导入的会话（session id 以 imp- 开头），用于稳定 ID 映射
  const origin = String(meta.id || '').startsWith('imp-') ? 'operit2' : 'dsh'
  return { meta, title, messages, origin }
}

// ---------- 正向：生成 Operit2 v5 归档 ----------
function millisToLocal(millis) {
  const d = new Date(millis)
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

function makeArchiveMessage(m, timestamp, modelName) {
  const role = m.sender === 'user' ? 'user' : m.sender === 'system' ? 'system' : 'assistant'
  const model = m.model || modelName || ''
  const parts = [{ partId: 'part-0', sequence: 0, kind: 'markdown', content: m.text, toolCallId: null, toolName: null, attributes: {} }]
  return {
    baseMessage: {
      sender: role, parts, timestamp,
      roleName: '', pluginExtensions: {}, provider: m.provider || '', modelName: model,
      inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
      sentAt: timestamp, outputDurationMs: 0, waitDurationMs: 0, completedAt: timestamp,
      selectedVariantIndex: 0, variantCount: 1, displayMode: 'NORMAL', isFavorite: false,
    },
    variants: [], // base message 即 variant 0，不能重复（否则导入报 invalid owning message）
  }
}

function buildArchive(sessions, modelName) {
  const chats = []
  let ts = Date.now()
  sessions.forEach((s, idx) => {
    const parsed = s.parsed || parseSession(s.file)
    if (!parsed.messages.length) return
    // 稳定 chat id：从会话原始来源 id 派生，不再套 batch 前缀
    const seed = parsed.meta?.operitSourceId || (parsed.origin === 'operit2' ? parsed.meta?.id : s.id)
    const chatId = parsed.origin === 'operit2' ? String(seed) : stableId(seed, 'dsh-')
    const messages = parsed.messages.map((m) => makeArchiveMessage(m, ++ts, modelName))
    const created = parsed.meta?.createdAt || s.mtime || Date.now()
    chats.push({
      id: chatId,
      title: parsed.title || s.title || 'DSH 会话',
      group: parsed.origin === 'operit2' ? 'Operit2 回迁' : 'DSH 导入',
      pluginExtensions: {}, messages,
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
  const seen = new Set()
  for (const dir of IMPORT_DIRS) {
    let files = []
    try { files = fs.readdirSync(dir) } catch { continue }
    for (const f of files) {
      if (!/^operit-chat-.*\.json$/.test(f) && !/archive.*\.json$/i.test(f)) continue
      const full = path.join(dir, f)
      if (seen.has(full)) continue
      try {
        const j = JSON.parse(fs.readFileSync(full, 'utf8'))
        if (j.archiveType !== 'operit_chat_archive') continue
        seen.add(full)
        out.push({
          file: full, name: f, mtime: fs.statSync(full).mtimeMs,
          chats: (j.chats || []).length,
          messages: (j.chats || []).reduce((a, c) => a + (c.messages || []).length, 0),
          archive: j,
        })
      } catch { /* 跳过无效 json */ }
    }
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

function archivePartsText(m) {
  const bm = m.baseMessage || {}
  const parts = bm.parts || []
  let text = parts.map((p) => (p && typeof p.content === 'string' ? p.content : '')).join('')
  if (!text && typeof bm.content === 'string') text = bm.content
  return text
}

function archiveToDshSession(chat) {
  const records = []
  let seq = 0
  const baseTime = Date.now()
  // 稳定 session id：从 chat.id 派生，固定 imp- 前缀；同一 chat 永远同一 id
  const sourceId = String(chat.id || ('unknown-' + chat.title)).replace(/[^A-Za-z0-9_-]/g, '-')
  const sessionId = 'imp-' + stableId(sourceId, '')
  const sequence = () => ++seq

  records.push({
    type: 'session', version: 4, id: sessionId,
    createdAt: baseTime, cwd: os.homedir(), isSeeded: false, delegationDepth: 0, agentPreset: 'standard',
    operitSourceId: sourceId,
  })
  for (const m of (chat.messages || [])) {
    const bm = m.baseMessage || {}
    const sender = bm.sender || 'user'
    const text = archivePartsText(m)
    if (!text) continue
    const t = Number(bm.timestamp) || baseTime
    if (sender === 'user') {
      records.push({
        type: 'user/message', seq: sequence(), time: t,
        data: { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: 'imp-u-' + seq },
        surfaceOp: 'append',
      })
    } else {
      const src = { kind: 'model', model: bm.modelName || '' }
      if (bm.provider) src.provider = bm.provider
      records.push({
        type: 'assistant/message', seq: sequence(), time: t,
        data: { message: { role: 'assistant', content: [{ type: 'text', text }], source: src } },
        surfaceOp: 'append',
      })
    }
  }
  records.push({
    type: 'session/title', seq: sequence(), time: baseTime,
    data: { title: chat.title || 'Operit2 导入', messageSeqs: [], source: { kind: 'fallback' } },
  })
  return {
    id: sessionId,
    lines: records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    count: records.filter((r) => r.type === 'user/message' || r.type === 'assistant/message').length,
  }
}

function writeDshSession(session) {
  const dir = path.join(IMPORT_SESSION_ROOT, session.id)
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  // 已存在则覆盖为最新内容（稳定 ID，不会新建重复目录）
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.lock'), '', 'utf8')
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(session.lines, 'utf8')))
  return dir
}

// ---------- 中文预览 ----------
function previewOf(item, toOp, limit = 640) {
  if (!item) return toOp ? '点上方会话名查看中文对话预览' : '点上方归档名查看会话列表'
  let lines = []
  if (toOp) {
    const msgs = item.parsed?.messages || []
    lines = msgs.slice(0, 8).map((m) => `【${m.sender === 'user' ? '我' : '助手'}】${m.text.replace(/\r/g, '').trim()}`)
  } else {
    const chats = item.archive?.chats || []
    lines = chats.slice(0, 8).map((c, i) => `${i + 1}. ${c.title || '未命名'}（${(c.messages || []).length}条）`)
  }
  const out = lines.join('\n')
  return (out.length > limit ? out.slice(0, limit) + '\n…（已截断）' : out) || '（没有可预览的内容）'
}

// ---------- UI ----------
function buildView(scope, caps, state) {
  const L = zh(caps)
  const toOp = state.direction === 'toOperit2'
  const t = (zhText, enText) => (L ? zhText : enText)

  const head = [
    { type: 'text', text: t('聊天转换 · DSH ⇄ Operit2', 'Chat Converter · DSH ⇄ Operit2'), style: { size: 'title', weight: 'bold' } },
    { type: 'text', text: t(`v${VERSION} · 作者 ${AUTHOR} · 双向无损迁移`, `v${VERSION} · by ${AUTHOR}`), style: { size: 'caption' }, tone: 'muted' },
    { type: 'actions', items: [
      { label: toOp ? '◉ DSH → Operit2' : '○ DSH → Operit2', action: { id: 'set-dir', args: { dir: 'toOperit2' } } },
      { label: toOp ? '○ Operit2 → DSH' : '◉ Operit2 → DSH', action: { id: 'set-dir', args: { dir: 'toDsh' } } },
    ] },
  ]

  const stepItems = [
    { label: t('读取数据源', 'Read source'), status: { $: 'data.step0' } },
    { label: t('解析消息', 'Parse messages'), status: { $: 'data.step1' } },
    { label: toOp ? t('生成归档', 'Build archive') : t('生成会话', 'Build session'), status: { $: 'data.step2' } },
    { label: t('写入输出', 'Write output'), status: { $: 'data.step3' } },
  ]

  let body
  if (toOp) {
    const list = state.cache || []
    const totalMsg = list.reduce((a, s) => a + s.count, 0)
    const previewItem = list.find((s) => s.id === state.previewId) || list[0]
    body = [
      { type: 'text', text: t('① 数据概览', '① Overview'), style: { weight: 'bold' } },
      { type: 'row', children: [
        { type: 'metric', label: t('会话', 'Sessions'), value: String(list.length), tone: 'info' },
        { type: 'metric', label: t('消息', 'Messages'), value: String(totalMsg), tone: 'info' },
        { type: 'metric', label: t('已选', 'Selected'), value: String(state.selected.size), tone: 'good' },
      ] },
      { type: 'text', text: t('② 勾选会话（点名称预览中文）', '② Select sessions'), style: { weight: 'bold' } },
      ...(list.length ? list.slice(0, 4).map((s, i) => ({
        type: 'text', text: `${state.selected.has(s.id) ? '✓' : '○'} ${i + 1}. ${s.title}（${s.count}条）`,
        style: { weight: state.previewId === s.id ? 'bold' : undefined },
        action: { id: 'toggle', args: { id: s.id } },
      })) : [{ type: 'callout', text: t('没有可转换的会话', 'No sessions'), tone: 'warn' }]),
      { type: 'text', text: t('③ 中文预览', '③ Chinese preview'), style: { weight: 'bold' } },
      { type: 'codeBlock', code: previewOf(previewItem, true), language: 'text' },
      { type: 'form', submit: 'do-export', submitLabel: t('转换成 Operit2 JSON', 'Convert to Operit2'), children: [
        { type: 'textField', label: t('模型名（可选）', 'Model (optional)'), bind: 'data.model', placeholder: 'DeepSeek-V3' },
      ] },
      { type: 'callout', text: t('输出到 /sdcard/Download/DSH-Go/ → Operit2「导入聊天 JSON」', 'Output to /sdcard/Download/DSH-Go/'), tone: 'info' },
    ]
  } else {
    const list = state.archives || []
    const previewItem = list.find((a) => a.file === state.selectedArchive) || list[0]
    body = [
      { type: 'callout', text: t('把 Operit2 导出的归档 JSON 放到 /sdcard/Download/DSH-Go/ 或 Download/', 'Put Operit2 archive JSON in /sdcard/Download/DSH-Go/'), tone: 'info' },
      { type: 'text', text: t(`① 找到 ${list.length} 个归档，已选 ${previewItem ? 1 : 0} 个`, `① ${list.length} archives found`), style: { weight: 'bold' } },
      ...(list.length ? list.slice(0, 4).map((a, i) => ({
        type: 'text', text: `${state.selectedArchive === a.file ? '✓' : '○'} ${i + 1}. ${a.name}（${a.chats}会话/${a.messages}条）`,
        style: { weight: state.previewId === a.file ? 'bold' : undefined },
        action: { id: 'pick-archive', args: { file: a.file } },
      })) : [{ type: 'callout', text: t('没找到 Operit2 归档 JSON', 'No archive found'), tone: 'warn' }]),
      { type: 'text', text: t('② 会话预览', '② Chat preview'), style: { weight: 'bold' } },
      { type: 'codeBlock', code: previewOf(previewItem, false), language: 'text' },
      { type: 'form', submit: 'do-import', submitLabel: t('导入为 DSH 会话', 'Import to DSH'), children: [
        { type: 'textField', label: t('标题前缀（可选）', 'Title prefix (optional)'), bind: 'data.prefix', placeholder: '' },
      ] },
      { type: 'callout', text: t('稳定 ID 映射，重复导入不会堆积；导入后重启引擎可见', 'Stable IDs; restart engine after import'), tone: 'info' },
    ]
  }

  return {
    v: 2, type: 'stack', title: t('双向转换', 'Two-way converter'), accent: 'teal',
    children: [
      ...head,
      { type: 'divider' },
      ...body,
      { type: 'divider' },
      { type: 'text', text: t('执行进度', 'Progress'), style: { weight: 'bold' } },
      { type: 'steps', items: stepItems },
      { type: 'text', text: { $: 'data.termLog' }, tone: 'muted' },
    ],
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    const state = {
      direction: 'toOperit2',
      cache: [], archives: [], selected: new Set(), previewId: null, selectedArchive: null,
    }
    let emitData = null

    const refresh = () => ({ refresh: true })

    ctx.dshGo.panel('export', {
      view: (scope, caps) => buildView(scope, caps, state),
      data: (scope, emit) => {
        state.cache = listSessions()
        state.archives = listArchives()
        state.selected.clear()
        state.cache.slice(0, 2).forEach((s) => state.selected.add(s.id))
        if (!state.previewId && state.cache.length) state.previewId = state.cache[0].id
        if (!state.selectedArchive && state.archives.length) state.selectedArchive = state.archives[0].file
        emitData = emit
        emit({ model: '', prefix: '', step0: 'todo', step1: 'todo', step2: 'todo', step3: 'todo', termLog: '' })
        return () => { emitData = null }
      },
      actions: {
        'set-dir': (scope, event) => {
          state.direction = event?.value?.dir === 'toDsh' ? 'toDsh' : 'toOperit2'
          return refresh()
        },
        toggle: (scope, event) => {
          const id = event?.value?.id
          if (!id) return {}
          if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id)
          state.previewId = id
          return refresh()
        },
        'pick-archive': (scope, event) => {
          const f = event?.value?.file
          if (!f) return {}
          state.selectedArchive = f
          state.previewId = f
          return refresh()
        },
        'do-export': (scope, event) => ({
          pending: { label: zh(event) ? '正在转换…' : 'Converting…', timeoutMs: 60_000 },
          result: async (signal) => {
            const model = String(event?.value?.model || '').trim()
            const picks = state.cache.filter((s) => state.selected.has(s.id))
            const data = { model, prefix: '', step0: 'todo', step1: 'todo', step2: 'todo', step3: 'todo', termLog: '' }
            const push = () => { if (emitData && !signal?.aborted) emitData({ ...data }) }
            const wait = (ms) => new Promise((r) => setTimeout(r, ms))
            const log = (line) => { data.termLog += (data.termLog ? '\n' : '') + line; push() }
            if (!picks.length) return { toast: zh(event) ? '请先勾选会话' : 'Select sessions first' }
            data.step0 = 'current'; push(); log('$ dsh export --to operit2 --chats ' + picks.length)
            await wait(220); if (signal?.aborted) return {}
            data.step0 = 'done'; data.step1 = 'current'; push(); log('[1/4] 扫描会话 OK')
            try {
              fs.mkdirSync(DOWNLOAD_DIR, { recursive: true })
              const archive = buildArchive(picks, model)
              await wait(220); if (signal?.aborted) return {}
              data.step1 = 'done'; data.step2 = 'current'; push(); log('[2/4] 解析并转换 OK')
              await wait(220); if (signal?.aborted) return {}
              const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
              const file = path.join(DOWNLOAD_DIR, `operit-chat-${stamp}.json`)
              data.step2 = 'done'; data.step3 = 'current'; push(); log('[3/4] 生成 operit_chat_archive v5 OK')
              fs.writeFileSync(file, JSON.stringify(archive), 'utf8')
              data.step3 = 'done'; push()
              const n = archive.chats.reduce((a, c) => a + c.messages.length, 0)
              log(`[4/4] 写入 ${path.basename(file)} OK`)
              log(`✓ 完成：${archive.chats.length} 会话 / ${n} 条`)
              return { toast: zh(event) ? `已导出 ${archive.chats.length} 会话/${n} 条` : `Exported ${archive.chats.length} chats/${n} msgs` }
            } catch (e) {
              ;['step0','step1','step2','step3'].forEach((k) => { data[k] = 'failed' }); push()
              log('✗ 失败：' + String(e.message || e).slice(0, 40))
              return { toast: zh(event) ? '导出失败' : 'Export failed' }
            }
          },
        }),
        'do-import': (scope, event) => ({
          pending: { label: zh(event) ? '正在导入…' : 'Importing…', timeoutMs: 60_000 },
          result: async (signal) => {
            const prefix = String(event?.value?.prefix || '').trim()
            const data = { model: '', prefix, step0: 'todo', step1: 'todo', step2: 'todo', step3: 'todo', termLog: '' }
            const push = () => { if (emitData && !signal?.aborted) emitData({ ...data }) }
            const wait = (ms) => new Promise((r) => setTimeout(r, ms))
            const log = (line) => { data.termLog += (data.termLog ? '\n' : '') + line; push() }
            if (!state.selectedArchive) return { toast: zh(event) ? '请先选择归档' : 'Select an archive first' }
            data.step0 = 'current'; push(); log('$ dsh import --from operit2')
            await wait(220); if (signal?.aborted) return {}
            try {
              const j = JSON.parse(fs.readFileSync(state.selectedArchive, 'utf8'))
              data.step0 = 'done'; data.step1 = 'current'; push(); log('[1/4] 读取归档 OK')
              await wait(220); if (signal?.aborted) return {}
              const chats = j.chats || []
              data.step1 = 'done'; data.step2 = 'current'; push(); log(`[2/4] 解析 ${chats.length} 个会话 OK`)
              let total = 0, created = 0
              for (const chat of chats) {
                const session = archiveToDshSession(chat)
                if (prefix) session.title = prefix + (chat.title || '')
                total += session.count
                writeDshSession(session)
                created++
              }
              await wait(220); if (signal?.aborted) return {}
              data.step2 = 'done'; data.step3 = 'current'; push(); log('[3/4] 生成 DSH 会话 OK')
              data.step3 = 'done'; push(); log(`[4/4] 写入完成：${created} 个会话`)
              log(`✓ 完成：${created} 会话 / ${total} 条（重启引擎后可见）`)
              return { toast: zh(event) ? `已导入 ${created} 会话/${total} 条，请重启引擎` : `Imported ${created} chats, restart engine` }
            } catch (e) {
              ;['step0','step1','step2','step3'].forEach((k) => { data[k] = 'failed' }); push()
              log('✗ 失败：' + String(e.message || e).slice(0, 40))
              return { toast: zh(event) ? '导入失败' : 'Import failed' }
            }
          },
        }),
      },
    })
  })
}
