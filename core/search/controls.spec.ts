import { expect, test } from 'bun:test'
import { cellWidth } from '../shared/fit.ts'
import { pendingAskText, reviewDiff, reviewLayout } from './controls.ts'

test('a compact review fits both literal values without clipping or refuses application', () => {
  expect(reviewLayout('load', '', 22, 2)).toEqual({ blocked: false, summary: '"load" → ""' })
  expect(reviewLayout('load', '界'.repeat(7), 22, 2).blocked).toBe(true)
  expect(reviewLayout('load', 'save', 80, 1).blocked).toBe(true)
  expect(reviewLayout('load', '界'.repeat(7), 22, 5)).toEqual({ blocked: false, summary: '' })
})

test('review windows align additions and deletions after long wide prefixes and adjacent edits', () => {
  const prefix = '界'.repeat(100)
  const file = { rel: 'app.ts', before: `${prefix}user\n${prefix}user!\n`, after: `${prefix}person\n${prefix}person!\n`, count: 2 }
  const diff = reviewDiff(file, 22, 0, 6)
  expect(diff.text).toContain('user!')
  expect(diff.text).toContain('person!')
  for (const row of diff.text.split('\n')) expect(cellWidth(row)).toBeLessThanOrEqual(22)
  const wide = reviewDiff({ ...file, before: prefix + '🙂' + prefix, after: prefix + '🙃' + prefix }, 12, 0, 6)
  expect(wide.text).toContain('🙂')
  expect(wide.text).toContain('🙃')
})

test('replacement Ask uses only pending line numbers and handles earlier retained plans', () => {
  const query = { text: 'user', caseSensitive: false, regex: false, wholeWord: false, include: [], exclude: [] }
  const files = [
    { rel: 'a.ts', before: 'User\nuser\n', after: 'User\nperson\n', count: 1, lines: [2] },
    { rel: 'b.ts', before: 'user\nUser\n', after: 'person\nUser\n', count: 1 },
  ]
  expect(pendingAskText(query, 'person', files)).toBe('Replace "user" with "person" in: a.ts:2, b.ts:1')
  expect(pendingAskText(query, 'person', files.slice(1))).toBe('Replace "user" with "person" in: b.ts:1')
})
