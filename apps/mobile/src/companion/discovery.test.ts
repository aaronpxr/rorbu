import { test } from 'node:test'
import assert from 'node:assert/strict'
import { COMPANION_API_VERSION } from '@shared/companion'
import { isOurDesktop, mergeDiscovered, type DiscoveredService } from './discovery'
import { reachDesktop } from './reach'
import { TransportError } from './transport'
import { FP, FakeTransport, json } from '../test/fakes'

const desktop = { fingerprint: FP, hosts: ['192.168.1.20'], port: 47800 }
const service = (over: Partial<DiscoveredService> = {}): DiscoveredService => ({
  name: 'Studio',
  port: 47800,
  ipv4: ['192.168.178.33'],
  ipv6: ['fe80::1', 'fd00::33'],
  txt: { fp: FP.slice(0, 16), v: String(COMPANION_API_VERSION) },
  ...over
})

test('the desktop is recognised by its fingerprint prefix and API version', () => {
  assert.ok(isOurDesktop(service(), desktop))
  assert.ok(!isOurDesktop(service({ txt: { fp: 'cd'.repeat(8) } }), desktop))
  assert.ok(!isOurDesktop(service({ txt: { fp: FP.slice(0, 8) } }), desktop), 'a short prefix is not enough')
  assert.ok(!isOurDesktop(service({ txt: { fp: FP.slice(0, 16), v: '99' } }), desktop))
})

test('a new address goes first, link-local ones are dropped, old ones stay as fallback', () => {
  const next = mergeDiscovered(service(), desktop)
  assert.deepEqual(next?.hosts, ['192.168.178.33', 'fd00::33', '192.168.1.20'])
  assert.equal(mergeDiscovered(service({ ipv4: ['192.168.1.20'], ipv6: [] }), desktop), null, 'nothing changed')
  assert.equal(mergeDiscovered(service({ txt: { fp: '00'.repeat(8) } }), desktop), null)
})

test('reachDesktop tries the last good host first and stops at a 401', async () => {
  const info = { name: 'Studio', appVersion: '1', apiVersion: COMPANION_API_VERSION, platform: 'linux', engine: { status: 'idle', modelId: null, modelName: null, contextLength: 0 } }
  const t = new FakeTransport((req) => {
    if (req.url.startsWith('https://10.0.0.9')) return json(200, info)
    throw new TransportError('timeout', 'x')
  })
  const r = await reachDesktop(t, { hosts: ['192.168.1.20', '10.0.0.9'], port: 1, fingerprint: FP, token: 't' }, '10.0.0.9')
  assert.ok(r.ok && r.host === '10.0.0.9')
  assert.equal(t.requests.length, 1)

  const revoked = new FakeTransport(() => json(401, { error: { code: 'unauthorized', message: 'revoked' } }))
  const r2 = await reachDesktop(revoked, { hosts: ['a', 'b'], port: 1, fingerprint: FP, token: 't' }, null)
  assert.deepEqual(r2, { ok: false, reason: 'unauthorized' })
  assert.equal(revoked.requests.length, 1)
})
