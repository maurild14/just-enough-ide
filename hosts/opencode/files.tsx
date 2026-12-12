import type { RpcClient } from '@opencode/client'
import type { Plugin } from '@opencode/plugin/tui'
import { SyntaxStyle, parseColor, RGBA, type CodeRenderable } from '@opentui/core'
import { For, Show, batch, createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js'
import type { ActivityLog } from '../../core/activity/log.ts'
import { shimmerRuns } from '../../core/activity/shimmer.ts'
import type { FsOp } from '../../core/fsops.ts'
import { fitTable } from '../../core/files/csv.ts'
import { iconFor } from '../../core/files/icons.ts'
import { mentionText } from '../../core/files/mention.ts'
import { previewLine, sourceLines } from '../../core/files/preview.ts'
import type { loadPreview } from '../../core/files/service.ts'
import { filterRows, moreLabel, reveal, treeRows, visibleTreePath } from '../../core/files/tree.ts'
import { folderStatus, type FileStatus, type StatusEntry } from '../../core/git/status.ts'
import type { DirEntry } from '../../core/host.ts'
import { latest } from '../../core/latest.ts'
import type { Options } from '../../core/options.ts'
import { currentView, type PaneAction, type PaneState } from '../../core/pane.ts'
import { cellWidth, fitEnd, fitPath, fitRange, padEnd } from '../../core/shared/fit.ts'
import { insideRel, nativeRel, joinPath, toPosix } from '../../core/shared/paths.ts'
import { activityColor } from './colors.ts'
import { handToAgent } from './hand-off.ts'
import type { JeiRpc } from './rpc.ts'

type Preview = Awaited<ReturnType<typeof loadPreview>>
type Listing = { entries: DirEntry[]; ignored: string[]; failed?: boolean }
type FilesEdit = { planId: string; root: string; kind: FsOp; source: string; sourceKind: 'file' | 'dir' | null; parent: string; value: string; working: boolean }
const STATUS: Record<FileStatus, string> = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', untracked: 'U', conflicted: 'C', ignored: '' }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Files reply.')
  return value as Record<string, unknown>
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((s): s is string => typeof s === 'string')) throw new Error('Invalid Files reply.')
  return value
}

function readListing(value: unknown): Listing {
  const data = record(value)
  if (!Array.isArray(data.entries)) throw new Error('Invalid Files reply.')
  const entries = data.entries.map((raw): DirEntry => {
    const e = record(raw)
    if (typeof e.name !== 'string' || !e.name || /[/\\\x00-\x1f]/.test(e.name) || e.name === '.' || e.name === '..' ||
      (e.kind !== 'file' && e.kind !== 'dir' && e.kind !== 'other') || typeof e.size !== 'number' || !Number.isFinite(e.size) || e.size < 0) throw new Error('Invalid Files reply.')
    return { name: e.name, kind: e.kind, size: e.size }
  })
  return { entries, ignored: strings(data.ignored) }
}

function readPreview(value: unknown): Preview {
  const data = record(value)
  switch (data.kind) {
    case 'code': case 'markdown':
      if (typeof data.text !== 'string' || (data.language !== undefined && typeof data.language !== 'string')) throw new Error('Invalid Files reply.')
      return { kind: data.kind, text: data.text, language: data.language as string | undefined }
    case 'csv': case 'tsv':
      if (!Array.isArray(data.rows)) throw new Error('Invalid Files reply.')
      if (data.text !== undefined && typeof data.text !== 'string') throw new Error('Invalid Files reply.')
      return { kind: data.kind, rows: data.rows.slice(0, 200).map(strings), text: data.text as string | undefined }
    case 'image': case 'binary': case 'too-large': case 'empty': case 'error': return { kind: data.kind }
    default: throw new Error('Invalid Files reply.')
  }
}

/** A slash command can arrive while Files is unmounted or its filter owns the keyboard. */
export function filesRequest(ctx: Plugin.Context, sessionID: string) {
  return ctx.storage.memory<{ path?: string }>(`jei.files.request.${sessionID}`, { initial: {} })
}

export function Files(props: {
  ctx: Plugin.Context; api: RpcClient<typeof JeiRpc>; sessionID: string; cwd: string; options: Options; git: Record<string, unknown>
  state: PaneState; dispatch: (action: PaneAction) => void; activity: ActivityLog; now: number; revision: number
  width: number; height: number; header: boolean; focused: boolean; bind: (run: (action: string) => void, editing: () => boolean, enabled: (action: string) => boolean) => void
  refresh: () => Promise<void>
}) {
  const [saved, save] = props.ctx.storage.memory<{ expanded: string[]; hidden: boolean; query: string; origin?: string; top: number; originTop: number; operation?: FilesEdit; operationBusy?: boolean; revealed?: string }>(`jei.files.${props.sessionID}\0${props.cwd}`, { initial: { expanded: [], hidden: false, query: '', top: 0, originTop: 0 } })
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set(saved.expanded))
  const [hidden, setHidden] = createSignal(saved.hidden)
  const [revealed, setRevealed] = createSignal(saved.revealed)
  const [editing, setEditing] = createSignal(false)
  let origin: string | undefined = saved.origin
  let originTop = saved.originTop
  const [query, setQuery] = createSignal(saved.query)
  const filtering = createMemo(() => query() !== '')
  const [requested, request] = filesRequest(props.ctx, props.sessionID)
  const [listings, setListings] = createSignal(new Map<string, Listing>())
  const [files, setFiles] = createSignal<string[]>([])
  const [filesError, setFilesError] = createSignal(false)
  const [filesLoaded, setFilesLoaded] = createSignal(false)
  const [loaded, setLoaded] = createSignal(false)
  const [operation, setOperation] = createSignal<FilesEdit | undefined>(saved.operation)
  const [operationRevision, setOperationRevision] = createSignal(0)
  let operationController: AbortController | undefined
  const [preview, setPreview] = createSignal<Preview>()
  const [markdownSource, setMarkdownSource] = createSignal(false)
  const [previewRel, setPreviewRel] = createSignal('')
  const [top, setTop] = createSignal(0)
  let treeTop = saved.top
  let previewTarget: { rel: string; line: number } | undefined
  let stopped = false
  let code: CodeRenderable | undefined
  const cache = new Map<string, Promise<Listing>>()
  const cwd = createMemo(() => props.cwd)
  const selected = () => props.state.selected.files
  const isPreview = () => currentView(props.state) === 'files.preview'
  const relOf = (path: string) => insideRel(cwd(), path)
  const searchRows = () => isPreview() || operation() ? 0 : props.height >= 6 ? 3 : Math.min(1, Math.max(0, props.height - 1))
  const inner = () => Math.max(0, props.width - 2)
  const room = () => Math.max(0, props.height - searchRows() - (props.header ? 1 : 0))
  const theme = () => props.ctx.theme
  const syntax = createMemo(() => SyntaxStyle.fromStyles(Object.fromEntries(Object.entries(theme().syntax ?? {}).map(([name, fg]) => [name, { fg: fg as RGBA }]))))
  createEffect(() => { const style = syntax(); onCleanup(() => style.destroy()) })
  onCleanup(() => { stopped = true; operationController?.abort(); save(d => { d.expanded = [...expanded()]; d.hidden = hidden(); d.revealed = revealed(); d.query = query(); d.origin = origin; d.top = treeTop; d.originTop = originTop; d.operation = operation()?.working ? undefined : operation() }); props.bind(() => {}, () => false, () => false) })

  createEffect(() => {
    const path = requested.path
    if (path === undefined) return
    untrack(() => {
      request(d => { delete d.path })
      const rel = relOf(path)
      if (rel === null || visibleTreePath(rel) !== rel) {
        props.ctx.ui.toast.show({ message: 'That path is outside the visible project.', variant: 'warning' })
        return
      }
      origin = undefined; originTop = 0
      setEditing(false); setQuery('')
      setRevealed(rel || undefined)
      setExpanded(reveal(expanded(), rel))
      props.dispatch({ type: 'select', view: 'files', id: rel })
    })
  })
  createEffect(() => {
    const rel = selected()
    if (rel !== undefined) untrack(() => {
      const safe = relOf(rel)
      if (safe === null || !safe) return
      if (safe !== rel) props.dispatch({ type: 'select', view: 'files', id: safe })
      if (filtering() || isPreview()) return
      const next = reveal(expanded(), safe)
      if (next.size !== expanded().size) setExpanded(next)
    })
  })
  createEffect(() => { cwd(); props.revision; operationRevision(); cache.clear() })
  const loadTree = latest(async (dirs: readonly string[]) => new Map(await Promise.all(dirs.map(async (rel) => {
    let promise = cache.get(rel)
    if (!promise) {
      promise = props.api.listDir({ rel }).then(readListing).catch((): Listing => ({ entries: [], ignored: [], failed: true }))
      cache.set(rel, promise)
    }
    return [rel, await promise] as const
  }))))
  createEffect(() => {
    cwd(); props.revision; operationRevision()
    const dirs = ['', ...expanded()]
    setLoaded(false)
    void loadTree(dirs).then((r) => { if (!stopped && !r.stale) { setListings(r.value); setLoaded(true) } })
  })
  const loadFiles = latest(async () => strings(record(await props.api.allFiles({})).files).map(relOf).filter((p): p is string => p !== null && p !== ''))
  createEffect(() => {
    cwd(); props.revision; operationRevision()
    setFilesLoaded(false)
    if (!filtering() && !editing()) return
    setFilesError(false)
    void loadFiles().then((r) => { if (!stopped && !r.stale) { setFiles(r.value); setFilesLoaded(true) } }).catch(() => {
      if (!stopped) { setFiles([]); setFilesError(true) }
    })
  })
  const load = latest(async (rel: string | undefined) => rel === undefined ? undefined : readPreview(await props.api.preview({ rel })))
  const previewPath = createMemo(() => isPreview() ? props.state.preview?.rel || previewRel() || selected() : undefined)
  const targetLine = createMemo(() => isPreview() ? props.state.preview?.line : undefined)
  const source = createMemo(() => {
    const text = targetLine() === undefined ? undefined : preview()?.text
    return text === undefined ? [] : sourceLines(text)
  })
  const markedLine = () => previewLine(targetLine(), source().length)
  const sourceWidth = () => Math.max(0, inner() - 1)
  const header = () => {
    if (!isPreview()) return fitPath(toPosix(props.cwd).split('/').pop() || 'Files', inner())
    const mode = preview()?.kind === 'markdown' && markdownSource() ? 'Source · ' : ''
    return fitEnd(mode, inner()) + fitPath(previewPath() ?? '', inner() - cellWidth(mode))
  }
  const sourceWindow = createMemo(() => source().slice(top(), top() + room()).map((text, i) =>
    top() + i + 1 === markedLine() ? fitRange(text, sourceWidth(), props.state.preview?.range) : text))
  createEffect(() => { previewPath(); setMarkdownSource(false) })
  createEffect(() => {
    const rel = previewPath(), line = targetLine()
    if (!rel || line === undefined) { previewTarget = undefined; return }
    const marked = markedLine()
    if (marked !== undefined && (previewTarget?.rel !== rel || previewTarget.line !== marked)) { previewTarget = { rel, line: marked }; setTop(marked - 1) }
  })
  createEffect(() => {
    cwd(); props.revision; operationRevision()
    const rel = previewPath()
    setPreview(undefined)
    void load(rel).then((r) => { if (!stopped && !r.stale) setPreview(r.value) }).catch(() => { if (!stopped) setPreview({ kind: 'error' }) })
  })
  const status = createMemo(() => {
    const result = new Map<string, FileStatus>()
    if (typeof props.git.root !== 'string') return result
    const rawStatus = props.git.status
    if (!rawStatus || typeof rawStatus !== 'object' || Array.isArray(rawStatus)) return result
    const raw = (rawStatus as Record<string, unknown>).entries
    if (!Array.isArray(raw)) return result
    const entries: StatusEntry[] = []
    for (const value of raw) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const e = record(value)
      if (typeof e.path !== 'string') continue
      const path = relOf(joinPath(props.git.root, e.path))
      const valid = (s: unknown): s is FileStatus => typeof s === 'string' && Object.hasOwn(STATUS, s)
      if (path === null || !path) continue
      const index = valid(e.index) ? e.index : null
      const worktree = valid(e.worktree) ? e.worktree : null
      entries.push({ path, index, worktree })
      const s = worktree && worktree !== 'ignored' ? worktree : index
      if (s) result.set(path, s)
    }
    for (const [dir, s] of folderStatus(entries)) result.set(dir, s)
    return result
  })
  const rows = createMemo(() => {
    if (filtering()) return filterRows(files(), query(), 200, hidden()).map((rel) => ({ rel, name: rel, depth: 0, isDir: false, isExpanded: false, status: status().get(rel) ?? null, glow: props.activity.glow(rel, props.now), touched: props.activity.touched(rel) }))
    return treeRows({ root: props.cwd, expanded: expanded(), listings: new Map([...listings()].map(([rel, l]) => [rel, l.entries])), ignored: new Set([...listings().values()].flatMap((l) => l.ignored)), showHidden: hidden(), status: status(), glow: (rel) => props.activity.glow(rel, props.now), touched: (rel) => props.activity.touched(rel), limit: 500, revealed: revealed() === selected() ? revealed() : undefined })
  })
  const ready = () => filtering() ? filesLoaded() && !filesError() : loaded() && [...expanded()].every(dir => listings().has(dir))
  const available = createMemo(() => ready() ? rows().filter(row => !('more' in row)) : [])
  const items = createMemo(() => {
    const result: { rel: string; label: string; row?: ReturnType<typeof treeRows>[number] }[] = []
    if (filtering() && filesError()) return [{ rel: '', label: "Can't list project files." }]
    if (!ready()) return [{ rel: '', label: 'Loading…' }]
    const flattened = rows()
    for (const [index, row] of flattened.entries()) {
      result.push({ rel: row.rel, label: 'more' in row ? moreLabel(row.more) : row.name, row })
      if ('isDir' in row && row.isDir && row.isExpanded && (flattened[index + 1]?.depth ?? -1) <= row.depth) {
        result.push({ rel: row.rel + '/', label: listings().get(row.rel)?.failed ? "Can't read this folder." : 'This folder is empty.' })
      }
    }
    if (!result.length) result.push({ rel: '', label: filtering() ? `No files match "${query()}".` : listings().get('')?.failed ? "Can't read this folder." : 'This folder is empty.' })
    return result
  })
  createEffect(() => {
    if (isPreview() || operation() || !ready()) return
    const id = selected()
    if (available().some(row => row.rel === id)) return
    const first = available()[0]?.rel ?? ''
    if ((id ?? '') !== first) props.dispatch({ type: 'select', view: 'files', id: first })
  })
  const isSelected = (item: ReturnType<typeof items>[number]) => !!item.row && !('more' in item.row) && item.rel === selected()
  const window = createMemo(() => {
    const all = items(); const index = all.findIndex(isSelected); const context = room() >= 5 ? 1 : 0
    if (index >= 0) treeTop = Math.min(Math.max(treeTop, index - room() + 1 + context), index - context)
    treeTop = Math.max(0, Math.min(treeTop, all.length - room()))
    return all.slice(treeTop, treeTop + room())
  })
  const activeRow = createMemo(() => {
    const row = window().find(isSelected)?.row
    return row && !('more' in row) && relOf(row.rel) === row.rel ? row : undefined
  })
  function begin() {
    if (!filtering()) { origin = selected(); originTop = treeTop }
    setEditing(true)
  }
  function clear() {
    batch(() => {
      if (origin) props.dispatch({ type: 'select', view: 'files', id: origin })
      setQuery(''); setEditing(false); treeTop = originTop
      origin = undefined
    })
  }
  function change(value: string) {
    batch(() => {
      if (!filtering()) { origin = selected(); originTop = treeTop }
      setQuery(value)
      if (!value) treeTop = originTop
      const id = value ? available()[0]?.rel : origin
      props.dispatch({ type: 'select', view: 'files', id: id ?? '' })
    })
  }
  function cancelOperation() {
    operationController?.abort()
    if (!operation()?.working) save(d => { d.operationBusy = false })
    setOperation(undefined); save(d => { d.operation = undefined })
  }
  function operationSource(kind: FsOp) {
    if (isPreview()) return
    if (kind === 'new' && ready() && !filtering() && !available().length && !listings().get('')?.failed) return ''
    return activeRow()?.rel
  }
  async function beginOperation(kind: FsOp) {
    if (saved.operationBusy) { props.ctx.ui.toast.show({ message: 'A Files operation is already running.', variant: 'warning' }); return }
    const root = cwd(), source = operationSource(kind)
    if (source === undefined) return
    save(d => { d.operationBusy = true })
    operationController = new AbortController()
    try {
      const data = record(await props.api.fsPrepare({ sessionID: props.sessionID, kind, source }, { signal: operationController.signal }))
      if (stopped || operationController.signal.aborted || cwd() !== root || operationSource(kind) !== source) return
      if (data.root !== root || data.kind !== kind || data.source !== source || typeof data.planId !== 'string' || typeof data.parent !== 'string' || !['file', 'dir', null].includes(data.sourceKind as string | null)) throw new Error('Invalid Files operation reply.')
      const next: FilesEdit = { planId: data.planId, root, kind, source, sourceKind: data.sourceKind as FilesEdit['sourceKind'], parent: data.parent, value: kind === 'rename' ? source.slice(source.lastIndexOf('/') + 1) : kind === 'move' ? source : '', working: false }
      setEditing(false); setOperation(next); save(d => { d.operation = next })
    } catch (error) {
      props.ctx.ui.toast.show({ message: error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string' ? (error as { message: string }).message.split(/\r?\n/)[0]! : 'Unable to prepare Files operation.', variant: 'error' })
    } finally { if (!operation()) save(d => { d.operationBusy = false }) }
  }
  async function applyOperation() {
    const held = operation()
    if (!held || held.working || stopped || cwd() !== held.root) return
    setOperation({ ...held, working: true })
    let attempted = false, completed = false, failure = '', notice = ''
    try {
      attempted = true // A rejected remote reply may follow a completed effect.
      const data = record(await props.api.fsApply({ sessionID: props.sessionID, planId: held.planId, ...(held.kind === 'delete' ? {} : { value: held.value }), confirmed: held.kind === 'delete' }))
      if (typeof data.ok !== 'boolean' || typeof data.attempted !== 'boolean' || typeof data.rel !== 'string') throw new Error('Invalid Files operation reply.')
      attempted = data.attempted; completed = data.ok
      if (typeof data.error === 'string') failure = data.error
      if (typeof data.refreshError === 'string') failure = `${completed ? 'Operation completed.' : failure} Refresh failed: ${data.refreshError}`
      if (!stopped && operation()?.planId === held.planId && cwd() === held.root && completed) {
        const selected = visibleTreePath(data.rel)
        if (selected !== data.rel) notice = `Operation completed: ${held.kind === 'delete' ? held.source : data.rel}. .git is hidden; showing its parent.`
        setQuery(''); setEditing(false); origin = undefined
        setRevealed(selected || undefined)
        setExpanded(reveal(held.kind === 'new' ? expanded() : new Set([...expanded()].filter(rel => rel !== held.source && !rel.startsWith(held.source + '/'))), selected))
        props.dispatch({ type: 'select', view: 'files', id: selected })
      }
    } catch (error) { failure = error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string' ? (error as { message: string }).message.split(/\r?\n/)[0]! : 'Unable to complete Files operation.' }
    finally {
      if (attempted) {
        cache.clear(); setPreview(undefined); setFiles([]); setOperationRevision(n => n + 1)
        try { await props.refresh() } catch { failure = `${failure || (completed ? 'Operation completed.' : 'Operation attempted.')} Refresh failed; reopen the pane.` }
      }
      setOperation(undefined); save(d => { d.operation = undefined; d.operationBusy = false })
      if (failure) props.ctx.ui.toast.show({ message: failure, variant: 'error' })
      else if (notice) props.ctx.ui.toast.show({ message: notice, variant: 'info' })
    }
  }
  async function run(action: string) {
    if (operation()) { if (action === 'back') cancelOperation(); else if (action === 'activate' && props.height >= 3) await applyOperation(); return }
    if (!enabled(action)) return
    const path = previewPath() || ''
    const rel = isPreview() ? path && !path.includes('\0') && nativeRel('', path, 'linux') === path ? path : null : activeRow()?.rel
    switch (action) {
      case 'back':
        if (isPreview()) props.dispatch({ type: 'back' })
        else if (filtering() || editing()) clear()
        return
      case 'move-up': case 'move-down': {
        const editor = editing()
        setEditing(false)
        const all = available(); const from = all.findIndex((r) => r.rel === selected())
        const next = all[Math.max(0, Math.min(all.length - 1, from + (editor ? 0 : action === 'move-up' ? -1 : 1)))]
        if (next) props.dispatch({ type: 'select', view: 'files', id: next.rel })
        return
      }
      case 'activate': {
        setEditing(false)
        if (!rel) return
        if (activeRow()?.isDir) {
          const next = new Set(expanded())
          if (next.has(rel)) next.delete(rel)
          else { next.add(rel); if (listings().get(rel)?.failed) cache.delete(rel) }
          setExpanded(next)
        } else { setPreviewRel(rel); setTop(0); props.dispatch({ type: 'preview', rel }) }
        return
      }
      case 'filter': begin(); return
      case 'new': case 'rename': case 'move': case 'delete': await beginOperation(action); return
      case 'toggle-hidden': setRevealed(undefined); setHidden(!hidden()); return
      case 'scroll-up': case 'scroll-down': {
        const by = action === 'scroll-up' ? -1 : 1
        if (targetLine() !== undefined) setTop(n => Math.max(0, Math.min(Math.max(0, source().length - 1), n + by)))
        else if (code && !code.isDestroyed && (preview()?.kind === 'code' || preview()?.kind === 'markdown')) { code.scrollY += by; setTop(code.scrollY) }
        else setTop((n) => Math.max(0, Math.min(Math.max(0, table().length - room()), n + by)))
        return
      }
      case 'mention': if (rel) await handToAgent(props.ctx, props.sessionID, mentionText([rel])); return
      case 'open-editor': {
        if (!rel) return
        const line = markedLine()
        const reply = await props.api.open({ rel, ...(line ? { line } : {}) }) as { refused?: unknown }
        if (typeof reply?.refused === 'string' && !stopped) props.ctx.ui.toast.show({ message: reply.refused, variant: 'warning' })
        return
      }
      case 'toggle-markdown-source': setMarkdownSource(value => !value); return
    }
  }
  const invoke = (action: string) => {
    void run(action).catch(() => props.ctx.ui.toast.show({ message: 'Unable to complete Files action.', variant: 'error' }))
  }
  function enabled(action: string) {
    if (operation()) return action === 'activate' || action === 'back'
    if (action === 'toggle-markdown-source') return preview()?.kind === 'markdown' && targetLine() === undefined
    if (isPreview()) return action !== 'open-editor' || targetLine() === undefined || !!preview()
    if (action === 'new') return operationSource('new') !== undefined
    if (['activate', 'mention', 'open-editor', 'rename', 'move', 'delete'].includes(action)) return !!activeRow()
    return true
  }
  props.bind(invoke, () => !!operation() || !isPreview() && editing(), enabled)
  const table = createMemo(() => fitTable(preview()?.rows ?? [], inner()))
  const notice = () => {
    switch (preview()?.kind) {
      case undefined: return 'Loading…'
      case 'image': return 'Image preview is not available in OpenCode.'
      case 'binary': return 'Binary file — no preview.'
      case 'too-large': return 'Too large to preview.'
      case 'empty': return 'This file is empty.'
      case 'error': return "Can't read this file."
      default: return ''
    }
  }
  const statusSuffix = (item: ReturnType<typeof items>[number]) => item.row && 'status' in item.row && item.row.status ? ` ${STATUS[item.row.status]}` : ''
  function statusColor(item: ReturnType<typeof items>[number]) {
    const status = item.row && 'status' in item.row ? item.row.status : null
    const kind = status === 'added' || status === 'untracked' ? 'success' : status === 'deleted' ? 'error' : status === 'conflicted' ? 'info' : 'warning'
    return theme().text.feedback[kind].base
  }
  function rowText(item: ReturnType<typeof items>[number]) {
    const row = item.row
    if (!row || 'more' in row) return fitEnd(item.label, inner())
    const indent = ' '.repeat(Math.min(row.depth * (props.width < 32 ? 1 : 2), Math.floor(props.width / 4)))
    const icon = iconFor(row.name, row.isDir, row.isExpanded, props.width >= 60 ? props.options.glyphs : 'plain')
    const tail = statusSuffix(item)
    const left = `${indent}${icon} ${fitPath(item.label, inner() - cellWidth(indent) - 2 - cellWidth(tail))}`
    return padEnd(fitEnd(left, inner() - cellWidth(tail)), inner() - cellWidth(tail))
  }
  const rowActivity = (item: ReturnType<typeof items>[number]) => props.activity.forRow(item.rel, !!(item.row && 'isDir' in item.row && item.row.isDir), props.now, props.options.activity)
  const color = (item: ReturnType<typeof items>[number], marker = false, strength = 0) => {
    const directory = !!(item.row && 'isDir' in item.row && item.row.isDir)
    const activity = rowActivity(item)
    if (!activity || !marker && !activity.glow) return theme().text.base
    const accent = parseColor(activityColor(props.ctx, activity.kind, strength)); const fg = parseColor(theme().text.base)
    const glow = activity.glow
    const weight = (marker && !glow ? 1 : glow) * (directory ? 0.45 : 1)
    return RGBA.fromValues(fg.r + (accent.r - fg.r) * weight, fg.g + (accent.g - fg.g) * weight, fg.b + (accent.b - fg.b) * weight)
  }
  return <box flexDirection="column" flexGrow={1} minHeight={0}>
    <Show when={operation()}>
      <Show when={props.height >= 3} fallback={<box flexDirection="column"><Show when={props.height >= 2}><text height={1} fg={theme().text.muted}>Enlarge the pane.</text></Show><text id="files-operation-cancel" height={1} fg={theme().text.action.primary.base} onMouseDown={cancelOperation}>{props.height < 2 ? 'Enlarge · Cancel' : 'Cancel'}</text></box>}>
        <text id="files-operation-title" height={1} flexShrink={0} fg={operation()?.kind === 'delete' ? theme().text.feedback.warning.base : theme().text.base}>{fitEnd(operation()?.kind === 'delete' ? operation()?.sourceKind === 'dir' ? 'Delete recursively?' : 'Delete file?' : operation()?.kind === 'new' ? 'New file or folder' : operation()?.kind === 'rename' ? 'Rename' : 'Move to project path', props.width)}</text>
        <Show when={operation()?.kind !== 'delete'} fallback={<text height={1} flexShrink={0}>{fitPath(operation()?.source ?? '', props.width)}</text>}>
          <input id="files-operation-input" width={props.width} focused={props.focused} value={operation()?.value ?? ''} onInput={value => setOperation(held => held ? { ...held, value } : held)} onSubmit={() => invoke('activate')} />
        </Show>
        <box height={1} flexShrink={0} flexDirection="row"><Show when={!operation()?.working} fallback={<text fg={theme().text.muted}>Working… · </text>}><text id={operation()?.kind === 'delete' ? 'files-operation-confirm' : 'files-operation-submit'} fg={theme().text.action.primary.base} onMouseDown={() => { void applyOperation() }}>{operation()?.kind === 'delete' ? 'Delete' : operation()?.kind === 'new' ? 'Create' : operation()?.kind === 'rename' ? 'Rename' : 'Move'}</text><text fg={theme().text.muted}> · </text></Show><text id="files-operation-cancel" fg={theme().text.action.primary.base} onMouseDown={cancelOperation}>Cancel</text></box>
      </Show>
    </Show>
    <Show when={!operation()}>
    <Show when={!isPreview() && searchRows() > 0}>
      <box id="files-search-field" height={searchRows()} flexShrink={0} flexDirection="row" border={searchRows() === 3 ? true : ['left', 'right']} borderColor={theme().text.action.primary.base}>
        <input id="files-query" width={Math.max(1, props.width - 2 - (editing() ? 16 : 7))} focused={props.focused && editing()} value={query()} placeholder="Find files by name" onInput={change} onSubmit={() => invoke('activate')} onMouseDown={begin} on:focused={begin} on:blurred={() => setEditing(false)} />
        <Show when={editing()}><text fg={theme().text.action.primary.base} onMouseDown={() => setEditing(false)}> Cancel </text><text fg={theme().text.muted}>·</text></Show>
        <text fg={theme().text.action.primary.base} onMouseDown={clear}> Clear </text>
      </box>
    </Show>
    <Show when={props.header}><text height={1} flexShrink={0} fg={theme().text.muted}>{' ' + header()}</text></Show>
    <box flexGrow={1} minHeight={1} overflow="hidden" flexDirection="column">
      <Show when={isPreview()} fallback={<For each={window()}>{(item) => <text height={1} flexShrink={0} width={props.width} bg={isSelected(item) ? rowActivity(item)?.glow ? theme().background?.base : theme().background?.action.primary.base : undefined}
        onMouseDown={() => { if (!item.row) return; if ('more' in item.row) return begin(); props.dispatch({ type: 'select', view: 'files', id: item.rel }); invoke('activate') }}>
        <span style={{ fg: color(item, true), dim: !!rowActivity(item) && !rowActivity(item)?.glow }}>{rowActivity(item) ? '•' : ' '}</span><Show when={rowActivity(item)?.glow && !(item.row && 'isDir' in item.row && item.row.isDir)} fallback={<span style={{ fg: filtering() && filesError() ? theme().text.feedback.error.base : color(item) }}>{rowText(item)}</span>}>
          <For each={shimmerRuns(rowText(item), props.now)}>{run => <span style={{ fg: color(item, false, run.strength), bold: item.rel === selected() || run.strength >= 0.5 }}>{run.text}</span>}</For>
        </Show><span style={{ fg: statusColor(item) }}>{statusSuffix(item)}</span>
      </text>}</For>}>
        <Show when={targetLine() !== undefined && preview()?.text !== undefined} fallback={<Show when={preview()?.kind === 'code' || preview()?.kind === 'markdown'} fallback={<For each={notice() ? [notice()] : table().slice(top(), top() + room())}>{(line) => <text height={1} flexShrink={0} fg={preview()?.kind === 'error' ? theme().text.feedback.error.base : theme().text.muted}>{' ' + fitEnd(line, inner())}</text>}</For>}>
          <Show keyed when={preview()?.kind === 'markdown' && !markdownSource() ? 'rendered' : 'source'}>{(mode: string) =>
            <code id="files-code" ref={(el) => { code = el; el.scrollY = top() }} width={inner()} height={room()} marginLeft={1} content={preview()?.text ?? ''} filetype={preview()?.language ?? (preview()?.kind === 'markdown' ? 'markdown' : undefined)} syntaxStyle={syntax()} wrapMode="char" fg={theme().text.base} conceal={mode === 'rendered'} />
          }</Show>
        </Show>}><box flexDirection="row" height={room()} overflow="hidden"><text width={2} fg={theme().text.action.primary.base}>{sourceWindow().map((_, i) => top() + i + 1 === markedLine() ? '> ' : '  ').join('\n')}</text><code id="files-target-code" width={sourceWidth()} height={room()} content={sourceWindow().join('\n')} filetype={preview()?.language} syntaxStyle={syntax()} wrapMode="none" fg={theme().text.base} conceal={false} /></box></Show>
      </Show>
    </box>
    </Show>
  </box>
}
