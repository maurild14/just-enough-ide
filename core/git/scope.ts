import { insideRel } from '../shared/paths.ts'
import type { BranchInfo, StatusEntry } from './status.ts'

/** Nested projects can see the whole index, but a commit can include paths outside the open folder. */
export type CommitScope = { root: string; prefix: string; head: string | null; oid: string | null; smart: boolean; paths: string[] }

export function commitPaths(entries: readonly StatusEntry[]): string[] {
  return [...new Set(entries.flatMap(e => e.index === 'renamed' && e.origPath ? [e.origPath, e.path] : [e.path]))]
}

export function commitScope(root: string, cwd: string, branch: BranchInfo, smart: boolean, paths: string[]): CommitScope | undefined {
  const prefix = insideRel(root, cwd)
  if (prefix === null) throw new Error('The project is outside the repository.')
  if (!prefix) return undefined
  return { root, prefix, head: branch.head, oid: branch.oid, smart, paths: [...paths].sort() }
}

export function outsidePaths(scope: CommitScope): string[] {
  return scope.paths.filter(p => !p.startsWith(scope.prefix + '/'))
}

/** Compare literal paths and commit strategy, including a change from staged-only to stage-all. */
export function sameScope(a: CommitScope | undefined, b: CommitScope | undefined): boolean {
  if (!a || !b) return a === b
  return a.root === b.root && a.prefix === b.prefix && a.head === b.head && a.oid === b.oid && a.smart === b.smart
    && a.paths.length === b.paths.length && a.paths.every((path, i) => b.paths[i] === path)
}

export const SCOPE_CHANGED = 'The commit scope changed. Review the changes and try again.'

export function readScope(value: unknown): CommitScope | undefined {
  if (value === undefined) return undefined
  const scope = value as Partial<CommitScope>
  if (!scope || typeof scope.root !== 'string' || !scope.root || typeof scope.prefix !== 'string' || !scope.prefix ||
      !(scope.head === null || typeof scope.head === 'string') || !(scope.oid === null || typeof scope.oid === 'string') ||
      typeof scope.smart !== 'boolean' || !Array.isArray(scope.paths) || !scope.paths.every(p => typeof p === 'string' && p) ||
      Object.keys(scope).length !== 6) throw new Error('Invalid commit scope.')
  return scope as CommitScope
}
