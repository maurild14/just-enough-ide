import type { RpcClient } from '@opencode/client'
import type { Plugin } from '@opencode/plugin/tui'
import { For, Show, batch, createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js'
import type { ActivityLog } from '../../core/activity/log.ts'
import { mentionText } from '../../core/files/mention.ts'
import { KEYS } from '../../core/keys.ts'
import { currentView, type PaneState, type PaneAction } from '../../core/pane.ts'
import { parseQuery, rankFiles } from '../../core/search/quickopen.ts'
import { pendingAskText, reviewDiff, reviewLayout } from '../../core/search/controls.ts'
import type { ReplaceFile, Skipped } from '../../core/search/replace.ts'
import { parseGlobs, type Match, type SearchQuery } from '../../core/search/rg.ts'
import { sendText } from '../../core/search/results.ts'
import { cellWidth, fitEnd, fitPath, printable } from '../../core/shared/fit.ts'
import { nativeRel, toPosix } from '../../core/shared/paths.ts'
import { handToAgent } from './hand-off.ts'
import type { JeiRpc } from './rpc.ts'

type SearchState = { draft?: string; text: string; quickText?: string; globs: string; replacement: string; caseSensitive: boolean; regex: boolean; wholeWord: boolean; matches: Match[]; summary: string; engine: string; planId: string; files: ReplaceFile[]; skipped: Skipped[]; busy: boolean; applying: boolean; serial: number; refreshSearch?: boolean; quickFiles?: string[]; quickRevision?: number; subject?: { match?: Match; quick?: string; replacement?: string } }
const initial = (): SearchState => ({ text: '', globs: '', replacement: '', caseSensitive: false, regex: false, wholeWord: false, matches: [], summary: '', engine: 'rg', planId: '', files: [], skipped: [], busy: false, applying: false, serial: 0 })
const natural = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
function record(v: unknown): Record<string, unknown> { if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid Search reply.'); return v as Record<string, unknown> }
function rel(v: unknown): string { if (typeof v !== 'string' || !v || v.includes('\0') || nativeRel('', v, 'linux') !== v) throw new Error('Invalid Search path.'); return v }
function strings(v: unknown): string[] { if (!Array.isArray(v) || !v.every((x): x is string => typeof x === 'string')) throw new Error('Invalid Search reply.'); return v }
function matches(v: unknown): Match[] {
  if (!Array.isArray(v) || v.length > 200) throw new Error('Invalid Search reply.')
  return v.map(raw => {
    const m = record(raw)
    if (!natural(m.line) || !m.line || typeof m.text !== 'string' || !Array.isArray(m.ranges)) throw new Error('Invalid Search reply.')
    const ranges = m.ranges.map((r): [number, number] => { if (!Array.isArray(r) || r.length !== 2 || !natural(r[0]) || !natural(r[1]) || r[1] < r[0] || r[1] > (m.text as string).length) throw new Error('Invalid Search reply.'); return [r[0], r[1]] })
    return { rel: rel(m.rel), line: m.line, text: m.text, ranges }
  })
}
function skips(v: unknown): Skipped[] {
  if (!Array.isArray(v)) throw new Error('Invalid Search reply.')
  return v.map(raw => { const s = record(raw); if (typeof s.reason !== 'string' || !['binary', 'not-utf8', 'changed', 'case-differs', 'regex-differs', 'outside-root', 'too-large', 'unreadable', 'unsupported-path'].includes(s.reason)) throw new Error('Invalid Search reply.'); return { rel: rel(s.rel), reason: s.reason as Skipped['reason'] } })
}

export function Search(props: {
  ctx: Plugin.Context; api: RpcClient<typeof JeiRpc>; sessionID: string; cwd: string; state: PaneState; dispatch: (a: PaneAction) => void
  activity: ActivityLog; revision: number; quickCacheScopes: Set<string>; refresh: () => Promise<void>; width: number; height: number; header: boolean; focused: boolean
  bind: (run: (action: string) => void, editing: () => boolean, enabled: (action: string) => boolean) => void
}) {
  const [s, update] = props.ctx.storage.memory<SearchState>(`jei.search.${props.sessionID}\0${props.cwd}`, { initial: initial() })
  const scope = `${props.sessionID}\0${props.cwd}`
  if (!props.quickCacheScopes.has(scope)) {
    update(d => { delete d.quickRevision })
    props.quickCacheScopes.add(scope)
  }
  const [editing, setEditing] = createSignal<'query' | 'globs' | 'replacement' | null>(!s.text && currentView(props.state) === 'search' ? 'query' : null)
  const [globDraft, setGlobDraft] = createSignal(s.globs)
  const [quickError, setQuickError] = createSignal('')
  const [quickLoading, setQuickLoading] = createSignal(false)
  const [expanded, setExpanded] = createSignal<string[]>(s.files.map(f => f.rel))
  const [top, setTop] = createSignal(0)
  let stopped = false, epoch = 0, runId = '', listTop = 0
  let timer: ReturnType<typeof setTimeout> | undefined, pending: AbortController | undefined
  const view = createMemo(() => currentView(props.state)), quick = createMemo(() => view() === 'quickopen'), replacing = createMemo(() => view() === 'search.replace')
  const theme = () => props.ctx.theme, inner = () => Math.max(0, props.width - 2)
  const compact = () => props.height <= 3
  const query = (): SearchQuery => ({ text: s.text, caseSensitive: false, regex: false, wholeWord: false, ...parseGlobs(s.globs) })
  const selected = () => props.state.selected[view()]
  function select(id: string) {
    const row = rows().find(row => row.id === id)
    batch(() => {
      if (row && !row.passive && !id.startsWith('command:')) update(d => {
        d.subject ??= {}
        if (row.match) d.subject.match = row.match
        else if (quick() && row.path) d.subject.quick = row.path
        else if (replacing() && d.files.some(file => file.rel === id)) d.subject.replacement = id
      })
      props.dispatch({ type: 'select', view: view(), id })
    })
  }
  function stop() {
    epoch++; clearTimeout(timer); pending?.abort(); pending = undefined
    if (runId) { const id = runId; runId = ''; void props.api.searchCancel({ sessionID: props.sessionID, id }).catch(() => {}) }
    if (!s.applying) update(d => { d.busy = false; if (d.summary === 'Searching…') d.summary = 'Search canceled.' })
  }
  function restart(immediate = false) {
    stop()
    if (quick() || replacing()) return
    const generation = epoch
    update(d => { d.matches = []; d.summary = ''; if (d.subject) delete d.subject.match })
    if (!s.text) return
    timer = setTimeout(() => {
      if (stopped || generation !== epoch) return
      update(d => { d.serial++; d.busy = true; d.summary = 'Searching…' })
      const id = String(s.serial); runId = id
      void props.api.searchStart({ sessionID: props.sessionID, id, query: query() }).catch(error => { if (!stopped && generation === epoch) { runId = ''; update(d => { d.busy = false; d.summary = reason(error) }) } })
    }, immediate ? 1 : 150)
  }
  const reason = (error: unknown) => error && typeof error === 'object' && !Array.isArray(error) && 'message' in error && typeof error.message === 'string' ? error.message.split(/\r?\n/)[0]! : 'Unable to complete Search.'
  function fail(error: unknown) { if (!stopped) props.ctx.ui.toast.show({ message: fitEnd(reason(error), Math.max(1, props.width)), variant: 'error' }) }
  const offMatches = props.api.events.on('searchMatches', event => {
    if (event.location.directory !== props.cwd) return
    try { const e = record(event.data); if (e.sessionID !== props.sessionID || e.id !== runId || !runId || stopped) return; const batch = matches(e.matches), first = s.matches.length === 0; update(d => { d.matches = [...d.matches, ...batch].slice(0, 2000) }); if (first && batch.length) select('match-0') } catch (error) { stop(); update(d => { d.summary = reason(error) }) }
  })
  const offDone = props.api.events.on('searchDone', event => {
    if (event.location.directory !== props.cwd) return
    try {
      const e = record(event.data); if (e.sessionID !== props.sessionID || e.id !== runId || !runId || stopped) return
      if ((e.engine !== 'rg' && e.engine !== 'git grep') || !(e.error === null || typeof e.error === 'string') || typeof e.ms !== 'number' || !Number.isFinite(e.ms) || e.ms < 0 || typeof e.truncated !== 'boolean') throw new Error('Invalid Search reply.')
      runId = ''; update(d => { d.busy = false; d.engine = e.engine as string; d.summary = (e.error as string | null) || (e.truncated ? 'Results truncated.' : d.matches.length ? `${d.matches.length} results in ${new Set(d.matches.map(m => m.rel)).size} files · ${e.ms} ms` : 'No results.') })
    } catch (error) { stop(); update(d => { d.summary = reason(error) }) }
  })
  createEffect(() => {
    const revision = props.revision
    if (quick()) {
      if (untrack(() => s.quickFiles !== undefined && s.quickRevision === revision)) return
      const controller = new AbortController(); setQuickError(''); setQuickLoading(true)
      void props.api.quickOpenFiles({}, { signal: controller.signal }).then(raw => { if (!stopped && !controller.signal.aborted) { const files = strings(record(raw).files).slice(0, 50_000).map(rel); update(d => { d.quickFiles = files; d.quickRevision = revision }) } }).catch(error => { if (!stopped && !controller.signal.aborted) { setQuickError(reason(error)); props.ctx.ui.toast.show({ message: fitEnd(reason(error) + (s.quickFiles?.length ? ' Showing cached files.' : ''), Math.max(1, props.width)), variant: 'error' }) } }).finally(() => { if (!stopped && !controller.signal.aborted) setQuickLoading(false) })
      onCleanup(() => controller.abort())
    }
  })
  createEffect(() => { if (!quick() && !replacing() && s.refreshSearch && !s.applying) { update(d => { delete d.refreshSearch }); untrack(restart) } })
  const ranked = createMemo(() => rankFiles(parseQuery(s.quickText ?? '').name, s.quickFiles ?? [], { touched: new Set(Object.keys(props.activity.toJSON())), recent: props.state.recent }, 200))
  const layout = createMemo(() => reviewLayout(s.text, s.replacement, inner(), props.height - Number(props.header)))
  const review = createMemo(() => {
    if (!replacing() || layout().summary || !expanded().includes(selected() ?? '')) return
    const file = s.files.find(f => f.rel === selected())
    if (file) return reviewDiff(file, inner(), top(), Math.min(6, props.height - Number(props.header) - 2))
  })
  function enabled(action: string) {
    if (action === 'send-all') return s.matches.length > 0
    if (action === 'apply-file' || action === 'apply-all' || action === 'ask') return s.files.length > 0 && !layout().blocked
    return true
  }
  type Row = { id: string; label?: string; match?: Match; path?: string; passive?: boolean; diff?: string }
  const rows = createMemo(() => {
    const all: Row[] = []
    if (replacing()) {
      if (!s.files.length) all.push({ id: 'notice', label: 'No pending replacements.', passive: true })
      if (s.files.length && layout().blocked) return all
      for (const file of s.files) {
        all.push({ id: file.rel, label: `${file.rel} (${file.count})` })
        if (!layout().summary) all.push({ id: `toggle:${file.rel}`, label: `${expanded().includes(file.rel) ? '▾ Collapse' : '▸ Expand'} diff` })
        if (selected() === file.rel && review()) {
          for (const [i, line] of review()!.text.replace(/\n$/, '').split('\n').entries()) all.push({ id: `diff:${i}`, diff: line, passive: true })
        }
      }
      if (s.skipped.length) all.push({ id: 'skipped', label: 'Not replaced', passive: true })
      for (const skip of s.skipped) all.push({ id: `skip:${skip.reason}:${skip.rel}`, label: `${skip.reason}: ${skip.rel}` })
    } else if (quick()) for (const [i, path] of ranked().entries()) all.push({ id: `file-${i}`, path, label: `${props.activity.touched(path) ? '•' : ' '} ${path}` })
    else {
      let previous = ''; const counts = new Map<string, number>(); for (const m of s.matches) counts.set(m.rel, (counts.get(m.rel) ?? 0) + 1)
      for (const [i, m] of s.matches.entries()) { if (!compact() && m.rel !== previous) all.push({ id: `group:${m.rel}`, label: `${m.rel} (${counts.get(m.rel)})`, passive: true }); previous = m.rel; all.push({ id: `match-${i}`, match: m }) }
    }
    if (!all.length) all.push({ id: 'notice', label: quick() ? quickError() || 'Type to find a file.' : s.summary || 'Type to search the project.', passive: true })
    if (quick()) all.push({ id: 'command:edit', label: 'Edit query' })
    for (const key of KEYS[view()]) if ((/^[a-z]$/.test(key.key) || key.action === 'apply-file') && key.action !== 'back' && enabled(key.action)) all.push({ id: `command:${key.action}`, label: `${key.key} ${key.label}` })
    return all
  })
  const selectable = () => rows().filter(r => !r.passive)
  createEffect(() => {
    if (quick() && quickLoading()) return
    const list = selectable(), id = selected()
    if (quick() && id?.startsWith('file-')) {
      const saved = list.find(row => row.path && row.path === s.subject?.quick)
      if (saved && saved.id !== id) { select(saved.id); return }
    }
    if (!list.some(row => row.id === id) && list[0]) select(list[0].id)
  })
  const fieldRows = () => props.height >= 6 ? 3 : 1
  const summary = () => replacing() && s.files.length ? layout().summary : ''
  const pinned = () => Number(props.header) + (replacing() ? Number(!!summary()) : fieldRows() + (!compact() && !quick() && s.globs ? 1 : 0))
  const room = () => Math.max(0, props.height - pinned() - (!compact() && !quick() && !replacing() && s.summary ? 1 : 0))
  const window = createMemo(() => {
    const all = rows(), at = all.findIndex(r => r.id === selected())
    if (at >= 0) listTop = review() ? at : Math.min(Math.max(listTop, at - room() + 1), at)
    listTop = Math.max(0, Math.min(listTop, all.length - room()))
    return all.slice(listTop, listTop + room())
  })
  const preview = (path: string, line?: number, range?: [number, number]) => {
    stop()
    if (quick()) update(d => { d.subject ??= {}; d.subject.quick = path })
    props.dispatch({ type: 'preview', rel: path, ...(line ? { line } : {}), ...(range ? { range } : {}) })
  }
  async function apply(rels: string[]) {
    if (s.busy || !rels.length || layout().blocked) return
    const generation = epoch, files = s.files.filter(f => rels.includes(f.rel)), planId = s.planId
    update(d => { d.busy = true })
    try {
      const count = files.reduce((n, f) => n + f.count, 0)
      if (!await props.ctx.ui.dialog.confirm({ title: 'Replace', message: `Replace ${count} matches in ${files.length === 1 ? files[0]!.rel : `${files.length} files`}?` }) || stopped || generation !== epoch || layout().blocked) return
      update(d => { d.applying = true })
      const raw = record(await props.api.replaceApply({ sessionID: props.sessionID, planId, rels })), written = strings(raw.written).map(rel), skipped = skips(raw.skipped)
      if (written.some(path => !rels.includes(path)) || raw.error !== undefined && typeof raw.error !== 'string') throw new Error('Invalid Search reply.')
      const replaced = files.filter(f => written.includes(f.rel)).reduce((n, f) => n + f.count, 0)
      update(d => { d.skipped = [...d.skipped, ...skipped]; d.files = d.files.filter(f => !written.includes(f.rel) && !skipped.some(s => s.rel === f.rel)); if (written.length) d.refreshSearch = true })
      if (!stopped) props.ctx.ui.toast.show({ message: `Replaced ${replaced} matches in ${written.length} files.${raw.error ? ` ${raw.error}` : ''}`, variant: raw.error ? 'error' : 'info' })
    } finally { try { await props.refresh() } finally { update(d => { d.applying = false; d.busy = false }) } }
  }
  async function submit() {
    if (s.applying) return
    const kind = field()
    if (quick()) { setEditing(null); const path = ranked()[0]; if (path) preview(path, parseQuery(s.quickText ?? '').line ?? undefined); return }
    if (kind !== 'replacement') {
      if (kind === 'query') update(d => { d.text = d.draft ?? d.text; delete d.draft })
      else update(d => { d.globs = globDraft() })
      setEditing(null)
      if (!s.text) { clear(); return }
      restart(true); return
    }
    setEditing(null)
    stop()
    const generation = epoch, replacement = s.replacement
    pending = new AbortController(); update(d => { d.busy = true })
    try {
      const raw = record(await props.api.replacePlan({ sessionID: props.sessionID, query: query(), replacement }, { signal: pending.signal }))
      if (stopped || generation !== epoch || editing() || s.replacement !== replacement) return
      if (typeof raw.planId !== 'string' || !Array.isArray(raw.files)) throw new Error('Invalid Search reply.')
      const files = raw.files.map((raw): ReplaceFile => {
        const f = record(raw)
        if (typeof f.before !== 'string' || typeof f.after !== 'string' || !natural(f.count) || !f.count) throw new Error('Invalid Search reply.')
        if (f.lines !== undefined && (!Array.isArray(f.lines) || !f.lines.length || f.lines.length > f.count || !f.lines.every(n => natural(n) && n > 0))) throw new Error('Invalid Search reply.')
        return { rel: rel(f.rel), before: f.before, after: f.after, count: f.count, ...(f.lines ? { lines: f.lines } : {}) }
      })
      const skipped = skips(raw.skipped)
      batch(() => {
        update(d => { d.planId = raw.planId as string; d.files = files; d.skipped = skipped; if (d.subject) delete d.subject.replacement })
        setExpanded(files.map(f => f.rel)); setTop(0); props.dispatch({ type: 'replace' })
        if (files[0]) select(files[0].rel)
      })
    } finally { if (generation === epoch) update(d => { d.busy = false }) }
  }
  function clear() {
    if (quick()) {
      update(d => { d.quickText = ''; if (d.subject) delete d.subject.quick })
      setEditing('query')
    } else if (field() === 'replacement') {
      update(d => { d.replacement = '' })
      setEditing(null)
    } else if (field() === 'globs') {
      setGlobDraft('')
      setEditing(null)
      if (s.globs) { update(d => { d.globs = '' }); restart(true) }
    } else {
      stop()
      update(d => { delete d.draft; d.text = ''; d.matches = []; d.summary = ''; if (d.subject) delete d.subject.match })
      setEditing('query')
    }
  }
  function cancel() {
    if (!quick() && editing() === 'query') update(d => { delete d.draft })
    setEditing(null)
  }
  async function run(action: string): Promise<void> {
    if (action === 'blur') { setEditing(null); return }
    if (action === 'submit') return submit()
    if (action === 'back') { if (editing()) cancel(); else { stop(); props.dispatch({ type: 'back' }) }; return }
    if (action === 'move-up' || action === 'move-down' || action === 'scroll-up' || action === 'scroll-down') {
      const up = action.endsWith('up'), editor = editing(), all = selectable(), at = all.findIndex(r => r.id === selected())
      if (!replacing() && up) {
        if (editor) return
        if (at <= 0) { setEditing('query'); return }
      }
      setEditing(null)
      const diff = review()
      if (diff) { const next = top() + (up ? -1 : 1); if (next >= 0 && next < diff.total) { setTop(next); return } }
      const next = all[Math.max(0, Math.min(all.length - 1, at + (!replacing() && editor ? 0 : up ? -1 : 1)))]
      if (next) { setTop(0); select(next.id) }; return
    }
    if (s.applying || s.busy && replacing()) return
    const id = selected() ?? '', command = id.startsWith('command:')
    if ((action === 'activate' || action === 'apply-file') && command) action = id.slice(8)
    if (!enabled(action)) return
    if (action === 'edit') { setEditing('query'); return }
    if (action === 'include') { setGlobDraft(s.globs); setEditing('globs'); return }
    if (action === 'replace') { setEditing('replacement'); return }
    if (action === 'quickopen' || action === 'search') { stop(); setEditing('query'); props.dispatch(action === 'quickopen' ? { type: 'quickopen' } : { type: 'back' }); return }
    if (action === 'apply-file') {
      if (id.startsWith('toggle:')) {
        const path = id.slice(7), opening = !expanded().includes(path)
        setExpanded(old => opening ? [...old, path] : old.filter(p => p !== path))
        if (opening) { setTop(0); select(path) }
        return
      }
      const path = command ? s.subject?.replacement : id
      return apply(path && s.files.some(f => f.rel === path) ? [path] : [])
    }
    if (action === 'apply-all') return apply(s.files.map(f => f.rel))
    if (action === 'activate') { if (quick()) { const path = ranked()[Number(id.slice(5))]; if (path) preview(path, parseQuery(s.quickText ?? '').line ?? undefined) } else { const m = s.matches[Number(id.slice(6))]; if (m) preview(m.rel, m.line, m.ranges[0]) }; return }
    if (action === 'mention') { if (quick()) { const path = command ? ranked().find(path => path === s.subject?.quick) : ranked()[Number(id.slice(5))]; if (path) await handToAgent(props.ctx, props.sessionID, mentionText([path])) } else { const target = s.subject?.match, m = command ? s.matches.find(m => m.rel === target?.rel && m.line === target.line && m.text === target.text) : s.matches[Number(id.slice(6))]; if (m) await handToAgent(props.ctx, props.sessionID, sendText(s.text, [m])) }; return }
    if (action === 'send-all') return handToAgent(props.ctx, props.sessionID, sendText(s.text, s.matches))
    if (action === 'ask') return handToAgent(props.ctx, props.sessionID, pendingAskText(query(), s.replacement, s.files))
  }
  const invoke = (action: string) => { void run(action).catch(fail) }
  props.bind(invoke, () => editing() !== null, enabled)
  onCleanup(() => { stopped = true; stop(); offMatches(); offDone(); props.bind(() => {}, () => false, () => true) })
  const field = () => editing() ?? 'query'
  const fieldValue = () => field() === 'query' ? quick() ? s.quickText ?? '' : editing() ? s.draft ?? s.text : s.text : field() === 'globs' ? globDraft() : s.replacement
  const change = (value: string) => {
    // The native input also reports writes to its value prop when switching editors.
    if (value === fieldValue()) return
    if (field() === 'globs') { setGlobDraft(value); return }
    const key = field() === 'query' ? quick() ? 'quickText' : 'draft' : 'replacement'
    if (s[key] !== value) update(d => { d[key] = value })
  }
  function matchSpans(m: Match) {
    const prefix = `${m.line}: `, width = Math.max(0, inner() - cellWidth(prefix)), first = m.ranges[0]?.[0] ?? 0
    let from = Math.max(0, first - Math.floor(width / 3)); if (/[\uDC00-\uDFFF]/.test(m.text[from] ?? '')) from--
    const text = fitEnd(m.text.slice(from), Math.max(0, width - (from ? 1 : 0))), visible = text.endsWith('…') ? text.slice(0, -1) : text
    const pieces: { text: string; hit?: boolean }[] = [{ text: prefix + (from ? '…' : '') }]; let at = 0
    for (const [start, end] of m.ranges) { const a = Math.max(at, start - from), b = Math.min(visible.length, end - from); if (a > visible.length) break; if (b < a) continue; pieces.push({ text: visible.slice(at, a) }, { text: visible.slice(a, b), hit: true }); at = b }
    pieces.push({ text: visible.slice(at) + (visible !== text ? '…' : '') }); return pieces.map(p => ({ ...p, text: printable(p.text) }))
  }
  return <box flexDirection="column" flexGrow={1} flexShrink={0} minHeight={0} overflow="hidden">
    <Show when={!replacing()} fallback={<>
      <Show when={props.header}><text height={1}>{' Replace preview'}</text></Show>
      <Show when={summary()}><text height={1} flexShrink={0}>{' ' + fitEnd(summary(), inner())}</text></Show>
    </>}>
      <box id="search-field" height={fieldRows()} flexShrink={0} flexDirection="row" border={fieldRows() === 3 ? true : ['left', 'right']} borderColor={field() === 'replacement' ? theme().text.feedback.error.base : theme().text.action.primary.base}>
        <input id={`search-${field()}`} width={Math.max(1, props.width - 2 - (editing() ? 16 : 7))} focused={props.focused && editing() !== null} value={fieldValue()} placeholder={field() === 'replacement' ? 'Replace with' : field() === 'globs' ? 'Include/exclude: src/** !**/*.test.ts' : quick() ? 'Go to file' : 'Search · Enter'} onInput={change} onSubmit={() => { void submit().catch(fail) }} onMouseDown={() => setEditing(field())} on:focused={() => setEditing(field())} on:blurred={() => setEditing(null)} />
        <text fg={theme().text.action.primary.base} onMouseDown={clear}> Clear </text>
        <Show when={editing()}><text fg={theme().text.muted}>·</text><text fg={theme().text.action.primary.base} onMouseDown={cancel}> Cancel </text></Show>
      </box>
      <Show when={props.header}><text height={1} flexShrink={0} fg={theme().text.muted}>{' ' + fitEnd(quick() ? 'Quick Open' : toPosix(props.cwd).split('/').pop() || 'Files', inner())}</text></Show>
      <Show when={!compact() && !quick() && s.globs}><text height={1} flexShrink={0} fg={theme().text.muted}>{fitEnd(' ' + s.globs, props.width)}</text></Show>
    </Show>
    <For each={window()}>{row => <text id={`search-row-${row.id}`} height={1} flexShrink={0} bg={row.id === selected() ? theme().background?.action.primary.base : undefined} onMouseDown={() => { if (!row.passive) { setEditing(null); select(row.id); invoke(replacing() ? 'apply-file' : 'activate') } }}>
      {' '}<Show when={row.match} fallback={<span style={{ fg: row.diff ? row.diff.startsWith('+') ? theme().diff?.text.added : row.diff.startsWith('-') ? theme().diff?.text.removed : theme().diff?.text.hunkHeader : row.passive ? theme().text.muted : theme().text.base }}>{row.diff ? fitEnd(row.diff, inner()) : row.label?.includes('/') && !row.id.startsWith('skip:') ? fitPath(row.label, inner()) : fitEnd(row.label ?? '', inner())}</span>}>{(m: () => Match) => <For each={matchSpans(m())}>{p => <span style={{ fg: p.hit ? theme().text.action.primary.base : theme().text.base }}>{p.text}</span>}</For>}</Show>
    </text>}</For>
    <Show when={!compact() && !quick() && !replacing() && s.summary}><text height={1} flexShrink={0} fg={theme().text.muted}>{fitEnd(s.summary + (s.engine === 'git grep' ? ' · git grep' : ''), props.width)}</text></Show>
  </box>
}
