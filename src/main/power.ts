/**
 * Keeps the machine from sleeping while Rorbu is doing something long.
 *
 * There was no power-save blocker at all: idle sleep and App Nap cut off 40 GB
 * downloads, runtime installs and agent runs half way, with nothing to say so.
 * Every piece of long work takes a hold with `keepAwake(reason)` and lets go
 * with the function it gets back; the blocker is on while any hold is.
 *
 * Electron's `powerSaveBlocker` is handed in by index.ts (`setPowerBlocker`)
 * rather than imported here, so the engine and the downloader can take holds
 * in the self-test, which runs without Electron.
 */

export interface PowerBlocker {
  start(): number
  stop(id: number): void
}

let blocker: PowerBlocker | null = null
let blockerId: number | null = null
const holds = new Map<number, string>()
let nextHold = 1

function sync(): void {
  if (!blocker) return
  if (holds.size && blockerId === null) {
    blockerId = blocker.start()
  } else if (!holds.size && blockerId !== null) {
    blocker.stop(blockerId)
    blockerId = null
  }
}

/** Installs the real blocker; holds taken before it arrived take effect now. */
export function setPowerBlocker(next: PowerBlocker | null): void {
  if (blocker && blockerId !== null) blocker.stop(blockerId)
  blockerId = null
  blocker = next
  sync()
}

/**
 * Takes a hold until the returned function is called. Calling it twice is
 * harmless, so it can sit in a `finally` and an error path both.
 */
export function keepAwake(reason: string): () => void {
  const id = nextHold++
  holds.set(id, reason)
  sync()
  let released = false
  return () => {
    if (released) return
    released = true
    holds.delete(id)
    sync()
  }
}

/** What is holding the machine awake right now, for the logs. */
export function awakeReasons(): string[] {
  return [...holds.values()]
}
