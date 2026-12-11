import * as electron from 'electron'

/**
 * Requests to hosts outside this machine — Hugging Face's API and its file
 * CDN.
 *
 * Node's `fetch` knows nothing about the system's network settings: no system
 * proxy, no PAC file, no `HTTPS_PROXY`, and only Node's bundled certificate
 * list, not the one the OS trusts. Behind a company proxy or a TLS-inspecting
 * firewall the catalogue and every download failed, while the browser on the
 * same machine worked. Electron's `net.fetch` goes through Chromium's network
 * stack, which uses all of those.
 *
 * Only for the outside world. Calls to 127.0.0.1 — llama-server, Ollama, the
 * local server — stay on Node's `fetch`: a proxy has no business seeing them,
 * and a PAC file that sends everything through one would break them.
 *
 * Outside Electron (the self-test bundles this module against a stub) there is
 * no `net`, and Node's `fetch` is used instead.
 */
export function externalFetch(url: string, init: RequestInit = {}): Promise<Response> {
  // Looked up rather than imported by name: the self-test's stub has no `net`,
  // and a named import of it is a bundler warning on every run.
  const net = Reflect.get(electron, 'net') as { fetch?: typeof fetch } | undefined
  if (net?.fetch && electron.app?.isReady?.()) return net.fetch(url, init)
  return fetch(url, init)
}
