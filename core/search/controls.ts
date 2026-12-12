import { diffWindow, parseUnifiedDiff } from '../git/diff.ts'
import { cellWidth, fitEnd, fitRange } from '../shared/fit.ts'
import { previewText, type ReplaceFile } from './replace.ts'
import { replaceAskText } from './results.ts'
import type { SearchQuery } from './rg.ts'

/** Short panes keep the exact literal edit pinned above the file list, even on command rows. */
export function reviewLayout(text: string, replacement: string, width: number, rows: number) {
  if (rows >= 5) return { blocked: false, summary: '' }
  const summary = `${JSON.stringify(text)} → ${JSON.stringify(replacement)}`
  if (rows >= 2 && cellWidth(summary) <= width) return { blocked: false, summary }
  return { blocked: true, summary: 'Enlarge to review.' }
}

/** Locate the first changed column independently of how much unchanged context precedes it. */
export function reviewDiff(file: ReplaceFile, width: number, top: number, height: number) {
  const diff = parseUnifiedDiff(previewText(file))[0]!
  const room = Math.max(0, width - 1)
  for (const hunk of diff.hunks) {
    const added = new Map(hunk.lines.flatMap(line => line.kind === 'add' ? [[line.newNo, line] as const] : []))
    for (const line of hunk.lines) {
      if (line.kind === 'ctx') line.text = fitEnd(line.text, room)
      if (line.kind !== 'del') continue
      const other = added.get(line.oldNo)
      if (!other) { line.text = fitEnd(line.text, room); continue }
      let at = 0
      while (at < line.text.length && line.text[at] === other.text[at]) at++
      if (at && /[\uDC00-\uDFFF]/.test(line.text[at] ?? '')) at--
      let suffix = 0
      while (suffix < Math.min(line.text.length, other.text.length) - at && line.text.at(-suffix - 1) === other.text.at(-suffix - 1)) suffix++
      for (const side of [line, other]) side.text = fitRange(side.text, room, [at, side.text.length - suffix])
    }
  }
  return diffWindow(diff, top, height)
}

/** Ask uses the reviewed snapshots, including fresh line numbers after a new plan. */
export function pendingAskText(query: SearchQuery, replacement: string, files: readonly ReplaceFile[]): string {
  const locations = files.flatMap(file => {
    // Reviews retained by older hosts have no line index.
    const lines = file.lines ?? parseUnifiedDiff(previewText(file)).flatMap(diff =>
      diff.hunks.flatMap(hunk => hunk.lines.flatMap(line => line.kind === 'del' ? [line.oldNo!] : [])))
    return lines.map(line => ({ rel: file.rel, line }))
  })
  return replaceAskText(query, replacement, locations)
}
