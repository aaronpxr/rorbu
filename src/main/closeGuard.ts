/**
 * What closing the last window would stop, in words for the question asked
 * before it does.
 *
 * On Windows and Linux closing the window quits the app — and with it, without
 * a word, the local API server an editor plugin was talking to, the downloads
 * and a running agent. Nothing has to be asked when nothing is running.
 */
export interface ActiveWork {
  serverRunning: boolean
  /** Downloads that are moving: queued, downloading or verifying. */
  downloads: number
  agentBusy: boolean
  generating: boolean
  installingRuntime: boolean
}

export function describeActiveWork(w: ActiveWork): string[] {
  const out: string[] = []
  if (w.serverRunning) out.push('the local API server (apps using it lose their connection)')
  if (w.downloads) out.push(`${w.downloads === 1 ? 'a download' : `${w.downloads} downloads`} (paused, and resumable later)`)
  if (w.agentBusy) out.push('the running agent task')
  if (w.generating) out.push('the answer being written')
  if (w.installingRuntime) out.push('the runtime installation')
  return out
}
