import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SseParser } from './sse'

test('parses id, event and multi-line data', () => {
  const p = new SseParser()
  const out = p.push('id: 7\nevent: message.delta\ndata: {"a":\ndata: 1}\n\n')
  assert.deepEqual(out, [{ id: '7', event: 'message.delta', data: '{"a":\n1}' }])
  assert.equal(p.lastEventId, '7')
})

test('handles any chunking, including a CRLF split in two', () => {
  const text = 'id: 1\r\nevent: a\r\ndata: x\r\n\r\n: heartbeat\r\n\r\nid: 2\rdata: y\r\r'
  const whole = new SseParser().push(text)
  for (let i = 0; i <= text.length; i++) {
    const p = new SseParser()
    const out = [...p.push(text.slice(0, i)), ...p.push(text.slice(i))]
    assert.deepEqual(out, whole, `split at ${i}`)
  }
  assert.deepEqual(whole, [
    { id: '1', event: 'a', data: 'x' },
    { id: '2', event: 'message', data: 'y' }
  ])
})

test('comments are heartbeats and dispatch nothing', () => {
  const p = new SseParser()
  assert.deepEqual(p.push(':\n\n: ping\n\n'), [])
})

test('the last event id carries over and seeds from a resume point', () => {
  const p = new SseParser('41')
  assert.deepEqual(p.push('data: a\n\n'), [{ id: '41', event: 'message', data: 'a' }])
})

test('retry is read; malformed retry is ignored', () => {
  const p = new SseParser()
  p.push('retry: 2500\n\nretry: soon\n\n')
  assert.equal(p.retryMs, 2500)
})

test('a data field without a colon is an empty line of data', () => {
  assert.deepEqual(new SseParser().push('data\ndata\n\n'), [{ id: null, event: 'message', data: '\n' }])
})
