import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Utf8Stream, decodeBase64, decodeUtf8, encodeBase64 } from './utf8'

const enc = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'))

test('base64 round trip matches Node', () => {
  for (const s of ['', 'a', 'ab', 'abc', 'Grüße 👋 世界', 'x'.repeat(1000)]) {
    const bytes = enc(s)
    assert.equal(encodeBase64(bytes), Buffer.from(bytes).toString('base64'))
    assert.deepEqual(decodeBase64(Buffer.from(bytes).toString('base64')), bytes)
  }
})

test('base64 rejects garbage instead of decoding nonsense', () => {
  assert.throws(() => decodeBase64('ab$c'))
})

test('decodeUtf8 matches Node on valid text and replaces malformed bytes', () => {
  const s = 'Grüße 👋 世界 — ok'
  assert.equal(decodeUtf8(enc(s)), s)
  assert.equal(decodeUtf8(new Uint8Array([0x61, 0xff, 0x62])), 'a�b')
  // Overlong encoding of "/" is malformed, not a slash.
  assert.equal(decodeUtf8(new Uint8Array([0xc0, 0xaf])), '��')
})

test('Utf8Stream reassembles characters split across chunks at every position', () => {
  const s = 'ä€👋z'
  const bytes = enc(s)
  for (let cut = 0; cut <= bytes.length; cut++) {
    for (let cut2 = cut; cut2 <= bytes.length; cut2++) {
      const stream = new Utf8Stream()
      const out = stream.push(bytes.slice(0, cut)) + stream.push(bytes.slice(cut, cut2)) + stream.push(bytes.slice(cut2)) + stream.flush()
      assert.equal(out, s, `cuts at ${cut}/${cut2}`)
    }
  }
})

test('Utf8Stream: decoding each chunk alone would have broken the text', () => {
  const bytes = enc('👋')
  assert.notEqual(decodeUtf8(bytes.slice(0, 2)) + decodeUtf8(bytes.slice(2)), '👋')
  const stream = new Utf8Stream()
  assert.equal(stream.push(bytes.slice(0, 2)), '')
  assert.equal(stream.push(bytes.slice(2)), '👋')
})

test('Utf8Stream.flush turns a truncated tail into U+FFFD', () => {
  const stream = new Utf8Stream()
  assert.equal(stream.push(enc('a€').slice(0, 3)), 'a')
  assert.equal(stream.flush(), '��')
})
