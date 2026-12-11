import { test } from 'node:test'
import assert from 'node:assert/strict'
import { COMPANION_API_VERSION, COMPANION_PREFIX, type PairResponse, type PairingOffer } from '@shared/companion'
import { PairingError, pairWithOffer, parseOffer } from './pairing'
import { TransportError } from './transport'
import { FP, FakeTransport, json } from '../test/fakes'

const NOW = 1_800_000_000_000

function offer(over: Partial<Record<keyof PairingOffer, unknown>> = {}): string {
  return JSON.stringify({ v: COMPANION_API_VERSION, name: 'Studio', hosts: ['192.168.1.20', '10.0.0.5'], port: 47_800, fp: FP, code: 'K7Q2', expires: NOW + 120_000, ...over })
}

test('a valid offer is accepted and normalised', () => {
  const r = parseOffer(offer({ fp: FP.toUpperCase().match(/../g)!.join(':') }), NOW)
  assert.ok(r.ok)
  assert.equal(r.offer.fp, FP)
  assert.deepEqual(r.offer.hosts, ['192.168.1.20', '10.0.0.5'])
})

test('foreign QR codes, other versions, expired and malformed offers are told apart', () => {
  assert.deepEqual(parseOffer('https://example.com', NOW), { ok: false, problem: 'not_rorbu' })
  assert.deepEqual(parseOffer('{"hello":1}', NOW), { ok: false, problem: 'not_rorbu' })
  assert.deepEqual(parseOffer(offer({ v: 2 }), NOW), { ok: false, problem: 'version' })
  assert.deepEqual(parseOffer(offer({ expires: NOW - 31_000 }), NOW), { ok: false, problem: 'expired' })
  assert.deepEqual(parseOffer(offer({ fp: 'abc' }), NOW), { ok: false, problem: 'invalid' })
  assert.deepEqual(parseOffer(offer({ hosts: [] }), NOW), { ok: false, problem: 'invalid' })
  assert.deepEqual(parseOffer(offer({ port: 70_000 }), NOW), { ok: false, problem: 'invalid' })
  assert.deepEqual(parseOffer(offer({ code: '' }), NOW), { ok: false, problem: 'invalid' })
})

test('a phone clock a little ahead of the desktop does not reject a fresh code', () => {
  assert.ok(parseOffer(offer({ expires: NOW - 10_000 }), NOW).ok)
})

const pairResponse: PairResponse = {
  deviceId: 'd1',
  token: 'tok',
  scopes: ['chat', 'agent', 'models'],
  desktop: { name: 'Studio', appVersion: '0.9.3', apiVersion: COMPANION_API_VERSION, platform: 'darwin' }
}

test('hosts are tried in order; unreachable and wrong-certificate hosts are skipped', async () => {
  const parsed = parseOffer(offer({ hosts: ['10.9.9.9', '172.17.0.1', '192.168.1.20'] }), NOW)
  assert.ok(parsed.ok)
  const t = new FakeTransport((req) => {
    if (req.url.startsWith('https://10.9.9.9')) throw new TransportError('timeout', 'timed out')
    if (req.url.startsWith('https://172.17.0.1')) throw new TransportError('pin_mismatch', 'other cert')
    return json(200, pairResponse)
  })
  const out = await pairWithOffer(t, parsed.offer, { deviceName: 'Phone', platform: 'ios' })
  assert.equal(out.host, '192.168.1.20')
  assert.equal(out.response.token, 'tok')
  const last = t.requests[2]
  assert.equal(last.url, `https://192.168.1.20:47800${COMPANION_PREFIX}/pair`)
  assert.equal(last.pin, FP)
  assert.equal(last.headers.Authorization, undefined)
  assert.deepEqual(JSON.parse(last.body!), { deviceName: 'Phone', platform: 'ios', code: 'K7Q2' })
})

test('a desktop that refuses ends the search: the one-time code is not burnt on other addresses', async () => {
  const parsed = parseOffer(offer(), NOW)
  assert.ok(parsed.ok)
  const t = new FakeTransport(() => json(410, { error: { code: 'pairing_expired', message: 'Code expired' } }))
  await assert.rejects(pairWithOffer(t, parsed.offer, { deviceName: 'P', platform: 'android' }), (e: unknown) => {
    assert.ok(e instanceof PairingError)
    assert.equal(e.failure.kind, 'refused')
    return true
  })
  assert.equal(t.requests.length, 1)
})

test('only certificate mismatches is reported as such, not as unreachable', async () => {
  const parsed = parseOffer(offer(), NOW)
  assert.ok(parsed.ok)
  const t = new FakeTransport(() => {
    throw new TransportError('pin_mismatch', 'x')
  })
  await assert.rejects(pairWithOffer(t, parsed.offer, { deviceName: 'P', platform: 'ios' }), (e: unknown) => e instanceof PairingError && e.failure.kind === 'pin_mismatch')
})
