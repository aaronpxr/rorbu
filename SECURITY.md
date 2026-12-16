# Security

Rorbu runs a code agent that executes commands on your machine, a local server other
programs can reach and, if you turn it on, a companion service that phones on your network
can reach, so its security bugs matter. Thank you for reporting them privately.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private reporting instead:
**Security → Report a vulnerability** on <https://github.com/aaronpxr/rorbu-local-ai>. If that is
not available to you, open an issue that asks for a private contact, without any details.

Helpful to include:

- the version (Help menu, or `package.json`) and the operating system,
- what an attacker controls (a project's files, a model's output, a web page, a local
  process) and what they get,
- the smallest steps or project that reproduce it.

The aim is to answer within a week. A fix for a confirmed issue ships as soon as it is
ready, with credit in the changelog unless you prefer otherwise.

## Supported versions

Only the newest release gets security fixes. Rorbu is before 1.0; there are no
maintained older branches.

## In scope

Things Rorbu promises and should be held to:

- The code agent's command checks: the hard deny list, the allow list, "stay inside the
  project", the secrets-path rule and the review step for file writes
  (`src/main/agent/permissions.ts`). A command that gets past them without the
  approval the settings ask for is a vulnerability — including through prompt injection
  from a project's files, which the agent reads.
- The macOS network sandbox for agent commands when network access is off.
- The local OpenAI-compatible server: its Host-header check, the API key, CORS.
- The companion API for the phone app (`src/main/companion/`): that it answers only on
  the local network, the pairing code, per-device tokens and their scopes, the pinned TLS
  certificate, and the throttling of failed attempts. Anything a device on your network
  can do without pairing, or a paired phone can do beyond its scopes, is a vulnerability.
- The renderer: sanitising model output (Markdown, the design preview), the content
  security policy, navigation, and what the preload API exposes.
- The packaged app: Electron fuses, asar integrity, the macOS entitlements, the runtime
  installer's download and archive checks.

## Known limits, not vulnerabilities

- On Windows and Linux, "network access off" for agent commands is advisory: proxies
  point at a dead port and package managers are told to stay offline, but a program that
  ignores both can still connect. Only macOS enforces it with a sandbox.
- With "run commands: always", the agent runs what it decides to run, within the deny
  list. That setting exists for people who accept this.
- Models you download can be wrong, biased or adversarial. Their text is never executed
  without passing the agent's checks, but Rorbu cannot make a model trustworthy.
