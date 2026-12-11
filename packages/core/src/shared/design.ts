/**
 * The version rules the service and the renderer both have to agree on.
 */
/**
 * Which version a project is actually showing, and what to number the next one.
 *
 * Reverting sets `currentVersion` back without removing anything, so the next
 * revision used to be numbered `currentVersion + 1` — a number the history
 * already contained. That produced two versions called v3, and every lookup in
 * the app is a `.find`, which returns the first one: the preview, the code tab
 * and the version chip all went on showing the *old* v3 while the new one sat
 * in the file, unreachable. Revert twice and the design was effectively frozen.
 *
 * `nextVersion` counts from the highest number present, not from the selected
 * one, so a revision after a revert branches forward instead of colliding.
 * `resolveVersion` takes the last match rather than the first, which is also
 * what rescues a project already written with duplicates in it.
 */
export function nextVersion(versions: { version: number }[]): number {
  return versions.reduce((highest, v) => Math.max(highest, v.version), 0) + 1
}

export function resolveVersion<T extends { version: number }>(versions: T[], current: number): T | undefined {
  for (let i = versions.length - 1; i >= 0; i--) {
    if (versions[i].version === current) return versions[i]
  }
  return versions[versions.length - 1]
}
