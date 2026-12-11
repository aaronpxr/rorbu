/**
 * Whether Rorbu's own OpenAI-compatible server is listening, and on what.
 *
 * The engine probes 127.0.0.1 for other people's servers and has to skip its
 * own, or it discovers itself and offers the loaded model back as an "external
 * provider". It cannot import the server module to ask — the server imports the
 * engine — so the server reports here instead.
 *
 * Going by the setting alone was not enough: `server.enabled` can name port
 * 1234 while nothing is listening, and that hid a real LM Studio on the same
 * port behind a server that was not running.
 */
let listeningOn: number | null = null

export function setOwnServerPort(port: number | null): void {
  listeningOn = port
}

export function isOwnServerEndpoint(endpoint: string): boolean {
  if (listeningOn === null) return false
  try {
    return new URL(endpoint).port === String(listeningOn)
  } catch {
    return false
  }
}
