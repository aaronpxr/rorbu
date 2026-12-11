import { test } from 'node:test'
import assert from 'node:assert/strict'
import { COMPANION_ERROR_STATUS, COMPANION_MAX_BODY_BYTES, COMPANION_PREFIX } from '@shared/companion'
import { CompanionApiError, CompanionClient, isApiError, originFor, parseError, routePath } from './client'
import { FP, FakeTransport, json } from '../test/fakes'

test('origins bracket IPv6 and escape a zone index', () => {
  assert.equal(originFor('192.168.1.2', 443), 'https://192.168.1.2:443')
  assert.equal(originFor('fd00::1', 8443), 'https://[fd00::1]:8443')
  assert.equal(originFor('fe80::1%en0', 8443), 'https://[fe80::1%25en0]:8443')
  assert.equal(originFor('studio.local', 1), 'https://studio.local:1')
})

test('route paths fill in and escape the id', () => {
  assert.equal(routePath('GET /chats/:id', { id: 'a/b' }), `${COMPANION_PREFIX}/chats/a%2Fb`)
  assert.equal(routePath('GET /models', undefined), `${COMPANION_PREFIX}/models`)
  assert.throws(() => routePath('GET /chats/:id', { id: '' }))
})

test('error bodies from the contract are read; bare ones get a code from the status', () => {
  const e = parseError(429, JSON.stringify({ error: { code: 'rate_limited', message: 'Slow down' } }))
  assert.equal(e.code, 'rate_limited')
  assert.equal(e.message, 'Slow down')
  assert.equal(parseError(401, '<html>').code, 'unauthorized')
  assert.equal(parseError(502, '').code, 'internal')
  // The contract's table, read backwards.
  assert.equal(parseError(409, '').code, 'busy')
  assert.equal(parseError(410, '').code, 'pairing_expired')
  assert.equal(parseError(COMPANION_ERROR_STATUS.too_large, '').code, 'too_large')
})

test('unpairing revokes this device on the desktop with DELETE /pair', async () => {
  const t = new FakeTransport(() => json(200, { ok: true }))
  assert.deepEqual(await client(t).unpair(), { ok: true })
  const req = t.requests[0]
  assert.equal(req.method, 'DELETE')
  assert.equal(req.url, `https://10.0.0.2:4000${COMPANION_PREFIX}/pair`)
  assert.equal(req.headers.Authorization, 'Bearer secret')
  assert.equal(req.body, undefined)
})

function client(t: FakeTransport) {
  return new CompanionClient(t, () => ({ origin: 'https://10.0.0.2:4000', fingerprint: FP, token: 'secret' }))
}

test('calls carry method, path, bearer token, pin and JSON body', async () => {
  const t = new FakeTransport(() => json(202, { userMessageId: 'u1', assistantMessageId: 'a1' }))
  const res = await client(t).sendMessage('c1', { text: 'Hallo' })
  assert.deepEqual(res, { userMessageId: 'u1', assistantMessageId: 'a1' })
  const req = t.requests[0]
  assert.equal(req.method, 'POST')
  assert.equal(req.url, `https://10.0.0.2:4000${COMPANION_PREFIX}/chats/c1/messages`)
  assert.equal(req.headers.Authorization, 'Bearer secret')
  assert.equal(req.headers['Content-Type'], 'application/json')
  assert.equal(req.pin, FP)
  assert.deepEqual(JSON.parse(req.body!), { text: 'Hallo' })
})

test('bodiless calls send no body and no content type', async () => {
  const t = new FakeTransport(() => json(200, { ok: true }))
  await client(t).stop('c1')
  assert.equal(t.requests[0].body, undefined)
  assert.equal(t.requests[0].headers['Content-Type'], undefined)
})

test('non-2xx answers throw CompanionApiError', async () => {
  const t = new FakeTransport(() => json(503, { error: { code: 'busy', message: 'Engine busy' } }))
  await assert.rejects(client(t).loadModel('m'), (e: unknown) => isApiError(e, 'busy'))
})

test('uploads send the file, its type and an ASCII-safe name, and refuse oversize files up front', async () => {
  const t = new FakeTransport(() => json(200, { attachment: { id: 'att1', name: 'Bild ü.jpg', kind: 'image', sizeBytes: 10 } }))
  const out = await client(t).upload({ uri: 'file:///tmp/x.jpg', name: 'Bild ü.jpg', mimeType: 'image/jpeg', sizeBytes: 10 })
  assert.equal(out.attachment.id, 'att1')
  const req = t.requests[0]
  assert.equal(req.bodyFile, 'file:///tmp/x.jpg')
  assert.equal(req.headers['X-Filename'], 'Bild%20%C3%BC.jpg')
  assert.equal(req.headers['Content-Type'], 'image/jpeg')

  await assert.rejects(
    client(t).upload({ uri: 'file:///big', name: 'big.png', mimeType: 'image/png', sizeBytes: COMPANION_MAX_BODY_BYTES + 1 }),
    (e: unknown) => e instanceof CompanionApiError && e.code === 'too_large'
  )
  assert.equal(t.requests.length, 1)
})
