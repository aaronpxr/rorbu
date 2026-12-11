import type { DiffHunk } from '../shared/types'

type Op = { type: 'ctx' | 'add' | 'del'; text: string }

/**
 * Line diff via a longest-common-subsequence table. Files the agent edits are
 * small enough that the O(n·m) table is cheaper than pulling in a dependency.
 */
function lcsOps(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length

  // Trim the common prefix and suffix first — most edits touch a few lines.
  let start = 0
  while (start < n && start < m && a[start] === b[start]) start++
  let endA = n
  let endB = m
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }

  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const ops: Op[] = a.slice(0, start).map((text) => ({ type: 'ctx' as const, text }))

  if (midA.length * midB.length > 4_000_000) {
    // Pathologically large rewrite: report it as a wholesale replacement.
    ops.push(...midA.map((text) => ({ type: 'del' as const, text })))
    ops.push(...midB.map((text) => ({ type: 'add' as const, text })))
  } else {
    const rows = midA.length + 1
    const cols = midB.length + 1
    const table = new Uint32Array(rows * cols)
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        table[i * cols + j] =
          midA[i] === midB[j]
            ? table[(i + 1) * cols + (j + 1)] + 1
            : Math.max(table[(i + 1) * cols + j], table[i * cols + (j + 1)])
      }
    }
    let i = 0
    let j = 0
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'ctx', text: midA[i] })
        i++
        j++
      } else if (table[(i + 1) * cols + j] >= table[i * cols + (j + 1)]) {
        ops.push({ type: 'del', text: midA[i] })
        i++
      } else {
        ops.push({ type: 'add', text: midB[j] })
        j++
      }
    }
    while (i < midA.length) ops.push({ type: 'del', text: midA[i++] })
    while (j < midB.length) ops.push({ type: 'add', text: midB[j++] })
  }

  ops.push(...a.slice(endA).map((text) => ({ type: 'ctx' as const, text })))
  return ops
}

export interface DiffResult {
  hunks: DiffHunk[]
  added: number
  removed: number
}

export function diffText(oldText: string, newText: string, context = 3): DiffResult {
  const a = oldText.length ? oldText.split('\n') : []
  const b = newText.length ? newText.split('\n') : []
  const ops = lcsOps(a, b)

  let oldNo = 0
  let newNo = 0
  const numbered = ops.map((op) => {
    if (op.type === 'ctx') return { ...op, oldNo: ++oldNo, newNo: ++newNo }
    if (op.type === 'del') return { ...op, oldNo: ++oldNo, newNo: null }
    return { ...op, oldNo: null, newNo: ++newNo }
  })

  const added = numbered.filter((o) => o.type === 'add').length
  const removed = numbered.filter((o) => o.type === 'del').length
  if (added === 0 && removed === 0) return { hunks: [], added: 0, removed: 0 }

  // Group changed lines into hunks with `context` lines either side.
  const keep = new Set<number>()
  numbered.forEach((op, idx) => {
    if (op.type === 'ctx') return
    for (let k = Math.max(0, idx - context); k <= Math.min(numbered.length - 1, idx + context); k++) keep.add(k)
  })

  const hunks: DiffHunk[] = []
  let current: DiffHunk | null = null
  let previousIdx = -2
  numbered.forEach((op, idx) => {
    if (!keep.has(idx)) return
    if (idx !== previousIdx + 1) {
      current = {
        header: `@@ -${op.oldNo ?? op.newNo ?? 1} +${op.newNo ?? op.oldNo ?? 1} @@`,
        lines: []
      }
      hunks.push(current)
    }
    current!.lines.push({ type: op.type, oldNo: op.oldNo, newNo: op.newNo, text: op.text })
    previousIdx = idx
  })

  return { hunks, added, removed }
}


/**
 * Rebuilds a file with only some of a diff's hunks applied.
 *
 * The review row counted hunks and offered Accept and Reject on whole files, so
 * a file with one good change and one bad one was all-or-nothing. A hunk holds
 * the changed lines plus context, keyed by their line numbers in the old file,
 * which is enough to replay a subset onto the original.
 *
 * Unselected hunks are dropped, not deferred: the result is the file the user
 * ticked, and anything they left unticked was a change they did not want.
 */
export function applyHunks(oldText: string, hunks: DiffHunk[], accepted: Set<number>): string {
  const oldLines = oldText.length ? oldText.split('\n') : []
  const deleted = new Set<number>()
  /** Lines to emit *after* a given old line number; 0 means "before line 1". */
  const inserted = new Map<number, string[]>()

  hunks.forEach((hunk, index) => {
    if (!accepted.has(index)) return

    // Additions before the first context or deletion in a hunk belong above it.
    const firstOld = hunk.lines.find((l) => l.oldNo !== null)?.oldNo ?? 1
    let anchor = firstOld - 1

    for (const line of hunk.lines) {
      if (line.type === 'ctx') {
        anchor = line.oldNo ?? anchor
      } else if (line.type === 'del') {
        if (line.oldNo !== null) {
          deleted.add(line.oldNo)
          anchor = line.oldNo
        }
      } else {
        const at = inserted.get(anchor) ?? []
        at.push(line.text)
        inserted.set(anchor, at)
      }
    }
  })

  const out: string[] = [...(inserted.get(0) ?? [])]
  for (let n = 1; n <= oldLines.length; n++) {
    if (!deleted.has(n)) out.push(oldLines[n - 1])
    const after = inserted.get(n)
    if (after) out.push(...after)
  }
  return out.join('\n')
}
