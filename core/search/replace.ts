import type { Match, SearchQuery } from './rg.ts'

export type ReplaceFile = { rel: string; before: string; after: string; count: number; lines?: number[] }
export type Skipped = { rel: string; reason: 'binary' | 'not-utf8' | 'changed' | 'case-differs' | 'regex-differs' | 'outside-root' | 'too-large' | 'unreadable' | 'unsupported-path' }

export function planReplace(q: SearchQuery, replacement: string, files: { rel: string; text: string; matches: Match[] }[], allOccurrences = false): { files: ReplaceFile[]; skipped: Skipped[] } {
  const planned: ReplaceFile[] = []
  const skipped: Skipped[] = []
  let regex: RegExp | null = null
  if (q.regex) {
    try { regex = new RegExp(`^(?:${q.text})$`, q.caseSensitive ? 'u' : 'iu') } catch {}
  }
  for (const file of files) {
    let reason: Skipped['reason'] | null = file.text.includes('\0') ? 'binary' : q.regex && !regex ? 'regex-differs' : null
    const lines = file.text.split('\n')
    const starts: number[] = []
    let offset = 0
    for (const line of lines) { starts.push(offset); offset += line.length + 1 }
    let edits: { start: number; end: number; line: number; text: string; skip: boolean }[] = []
    const realign = new Map<number, { base: number; text: string }>()
    for (const match of file.matches) {
      if (reason) break
      const raw = lines[match.line - 1]
      const line = match.text
      if (match.rel !== file.rel || raw === undefined) { reason = 'changed'; break }
      // rg may omit the leading UTF-8 BOM. The engines also differ on a final CR.
      // Align offsets to the original bytes without normalizing the file being reviewed.
      const sameLine = (source: string) => source === line || source === line + '\r'
      const bom = match.line === 1 && raw.startsWith('\ufeff') && !sameLine(raw) ? 1 : 0
      if (!sameLine(raw.slice(bom))) { reason = 'changed'; break }
      const base = starts[match.line - 1]! + bom
      for (const [start, end] of match.ranges) {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > line.length) { reason = 'changed'; break }
        const text = line.slice(start, end)
        if (q.wholeWord && (/[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]$/u.test(line.slice(Math.max(0, start - 2), start)) || /^[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]/u.test(line.slice(end, end + 2)))) { reason = 'regex-differs'; break }
        if (regex && regex.exec(text)?.[0] !== text) { reason = 'regex-differs'; break }
        const skip = !q.regex && text !== q.text
        if (skip && allOccurrences && !q.caseSensitive && !q.wholeWord && q.text.length > 1) realign.set(match.line, { base, text: line })
        edits.push({ start: base + start, end: base + end, line: match.line, text: regex ? text.replace(regex, replacement) : replacement, skip })
      }
    }
    edits.sort((a, b) => a.start - b.start || a.end - b.end)
    for (let i = 1; i < edits.length; i++) {
      if (edits[i]!.start < edits[i - 1]!.end || edits[i]!.start === edits[i - 1]!.start) reason ??= 'changed'
    }
    if (reason) { skipped.push({ rel: file.rel, reason }); continue }
    if (edits.some(edit => edit.skip)) skipped.push({ rel: file.rel, reason: 'case-differs' })
    // A case variant can consume an exact hit in rg's non-overlapping ranges
    // ("Aa" hides "aa" in "Aaa"). Only rescan complete, verified literal lines.
    if (realign.size) {
      edits = edits.filter(edit => !realign.has(edit.line))
      for (const [line, { base, text }] of realign) {
        for (let at = text.indexOf(q.text); at !== -1; at = text.indexOf(q.text, at + q.text.length)) {
          edits.push({ start: base + at, end: base + at + q.text.length, line, text: replacement, skip: false })
        }
      }
      edits.sort((a, b) => a.start - b.start)
    }
    edits = edits.filter(edit => !edit.skip && file.text.slice(edit.start, edit.end) !== edit.text)
    if (!edits.length) continue
    let after = ''
    let at = 0
    for (const edit of edits) { after += file.text.slice(at, edit.start) + edit.text; at = edit.end }
    after += file.text.slice(at)
    if (after !== file.text) planned.push({ rel: file.rel, before: file.text, after, count: edits.length, lines: [...new Set(edits.map(edit => edit.line))] })
  }
  return { files: planned, skipped }
}

export function previewText(file: ReplaceFile): string {
  const lines = (text: string) => text === '' ? [] : text.replace(/\n$/, '').split('\n')
  const before = lines(file.before)
  const after = lines(file.after)
  const rows = [`diff --git ${JSON.stringify(`a/${file.rel}`)} ${JSON.stringify(`b/${file.rel}`)}`,
    `--- ${JSON.stringify(`a/${file.rel}`)}`, `+++ ${JSON.stringify(`b/${file.rel}`)}`]
  const same = (old: number, next: number) => before[old] === after[next] &&
    (old < before.length - 1 || file.before.endsWith('\n')) === (next < after.length - 1 || file.after.endsWith('\n'))
  const row = (side: string, index: number, text: string[], original: string) => {
    rows.push(side + text[index])
    if (index === text.length - 1 && !original.endsWith('\n')) rows.push('\\ No newline at end of file')
  }
  const header = (start: number, oldEnd: number, newEnd: number) => rows.push(`@@ -${oldEnd > start ? start + 1 : start},${oldEnd - start} +${newEnd > start ? start + 1 : start},${newEnd - start} @@`)
  if (before.length === after.length) {
    const hunks: { start: number; end: number }[] = []
    for (let i = 0; i < before.length; i++) {
      if (same(i, i)) continue
      const start = Math.max(0, i - 3), end = Math.min(before.length, i + 4)
      const last = hunks.at(-1)
      if (last && start <= last.end) last.end = end
      else hunks.push({ start, end })
    }
    for (const { start, end } of hunks) {
      header(start, end, end)
      for (let i = start; i < end;) {
        if (same(i, i)) { row(' ', i++, before, file.before); continue }
        let next = i + 1
        while (next < end && !same(next, next)) next++
        for (let at = i; at < next; at++) row('-', at, before, file.before)
        for (let at = i; at < next; at++) row('+', at, after, file.after)
        i = next
      }
    }
  } else {
    let prefix = 0, suffix = 0
    while (prefix < Math.min(before.length, after.length) && same(prefix, prefix)) prefix++
    while (suffix < Math.min(before.length, after.length) - prefix && same(before.length - suffix - 1, after.length - suffix - 1)) suffix++
    const start = Math.max(0, prefix - 3), context = Math.min(3, suffix)
    const oldEnd = before.length - suffix + context, newEnd = after.length - suffix + context
    header(start, oldEnd, newEnd)
    for (let i = start; i < prefix; i++) row(' ', i, before, file.before)
    for (let i = prefix; i < before.length - suffix; i++) row('-', i, before, file.before)
    for (let i = prefix; i < after.length - suffix; i++) row('+', i, after, file.after)
    for (let i = before.length - suffix; i < oldEnd; i++) row(' ', i, before, file.before)
  }
  return rows.join('\n') + '\n'
}
