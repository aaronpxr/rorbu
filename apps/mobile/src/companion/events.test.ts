import { test } from 'node:test'
import assert from 'node:assert/strict'
import { COMPANION_PREFIX, type CompanionEvent } from '@shared/companion'
import { EventStream, parseEvent, type StreamStatus } from './events'
import { TransportError } from './transport'
import { FP, FakeTimers, FakeTransport, flush } from '../test/fakes'

function sse(event: Partial<CompanionEvent> & { seq: number; type: string }): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

function setup(onStream?: ConstructorParameters<typeof FakeTransport>[1]) {
  const transport = new FakeTransport(undefined, onStream)
  const timers = new FakeTimers()
  const events: CompanionEvent[] = []
  const statuses: StreamStatus[] = []
  let resets = 0
  const stream = new EventStream({
    transport,
    endpoint: () => ({ origin: 'https://10.0.0.2:4000', fingerprint: FP, token: 'tok' }),
    onEvent: (e) => events.push(e),
    onReset: () => resets++,
    onStatus: (s) => statuses.push(s),
    timers,
    backoff: { baseMs: 1000, maxMs: 8000, random: () => 0.999 }
  })
  return { transport, timers, events, statuses, stream, resets: () => resets }
}

test('parseEvent skips malformed and unknown events', () => {
  assert.equal(parseEvent('nope'), null)
  assert.equal(parseEvent('{"type":"engine"}'), null)
  assert.equal(parseEvent('{"seq":1,"type":"telemetry"}'), null)
  assert.equal(parseEvent('{"seq":1,"type":"reset"}')?.type, 'reset')
})

test('connects with token, pin and SSE headers; no Last-Event-ID the first time', async () => {
  const s = setup()
  s.stream.start()
  await flush()
  const req = s.transport.last.req
  assert.equal(req.url, `https://10.0.0.2:4000${COMPANION_PREFIX}/events`)
  assert.equal(req.headers.Authorization, 'Bearer tok')
  assert.equal(req.headers.Accept, 'text/event-stream')
  assert.equal(req.headers['Last-Event-ID'], undefined)
  assert.equal(req.pin, FP)
  assert.equal(s.stream.state.state, 'open')
})

test('after a drop it resumes with Last-Event-ID and drops replayed duplicates', async () => {
  const s = setup()
  s.stream.start()
  await flush()
  s.transport.last.onText(sse({ seq: 1, type: 'engine' }) + sse({ seq: 2, type: 'chat.deleted', chatId: 'c' } as CompanionEvent))
  s.transport.last.control.fail(new TransportError('network', 'wifi gone'))
  await flush()
  assert.equal(s.stream.state.state, 'waiting')

  s.timers.advance(10_000)
  await flush()
  assert.equal(s.transport.streams.length, 2)
  assert.equal(s.transport.last.req.headers['Last-Event-ID'], '2')

  // The desktop replays from 2 (inclusive, say): 2 must not be applied twice.
  s.transport.last.onText(sse({ seq: 2, type: 'chat.deleted', chatId: 'c' } as CompanionEvent) + sse({ seq: 3, type: 'engine' }))
  assert.deepEqual(
    s.events.map((e) => e.seq),
    [1, 2, 3]
  )
})

test('text split mid-event across chunks still yields whole events', async () => {
  const s = setup()
  s.stream.start()
  await flush()
  const text = sse({ seq: 5, type: 'message.delta', chatId: 'c', messageId: 'm', delta: 'Grüße' } as CompanionEvent)
  for (const ch of text) s.transport.last.onText(ch)
  assert.equal(s.events.length, 1)
  assert.equal((s.events[0] as { delta: string }).delta, 'Grüße')
})

test('reset reaches onReset and becomes the new baseline, even if lower', async () => {
  const s = setup()
  s.stream.start()
  await flush()
  s.transport.last.onText(sse({ seq: 90, type: 'engine' }))
  s.transport.last.control.end()
  await flush()
  s.timers.advance(10_000)
  await flush()
  s.transport.last.onText(sse({ seq: 1, type: 'reset' }) + sse({ seq: 2, type: 'engine' }))
  assert.equal(s.resets(), 1)
  assert.deepEqual(
    s.events.map((e) => `${e.seq}:${e.type}`),
    ['90:engine', '1:reset', '2:engine']
  )
  assert.equal(s.stream.lastEventId, '2')
})

test('backoff grows while nothing arrives and starts over once data flows', async () => {
  const s = setup(() => ({ status: 503 }))
  s.stream.start()
  await flush()
  const waits: number[] = []
  for (let i = 0; i < 4; i++) {
    const st = s.stream.state
    assert.equal(st.state, 'waiting')
    waits.push((st as { retryInMs: number }).retryInMs)
    s.timers.advance(st.state === 'waiting' ? st.retryInMs : 0)
    await flush()
  }
  assert.deepEqual(waits, [1998, 3996, 7992, 7992])

  s.transport.onStream = () => ({ status: 200 })
  s.timers.advance(8000)
  await flush()
  s.transport.last.onText(sse({ seq: 1, type: 'engine' }))
  s.transport.last.control.end()
  await flush()
  assert.equal((s.stream.state as { retryInMs: number }).retryInMs, 1998)
})

test('a revoked token stops the loop instead of retrying forever', async () => {
  const s = setup(() => ({ status: 401 }))
  s.stream.start()
  await flush()
  assert.deepEqual(s.stream.state, { state: 'stopped', reason: 'unauthorized' })
  assert.deepEqual(s.timers.pending, [])
})

test('a changed certificate stops the loop', async () => {
  const s = setup(() => {
    throw new TransportError('pin_mismatch', 'different cert')
  })
  s.stream.start()
  await flush()
  assert.deepEqual(s.stream.state, { state: 'stopped', reason: 'pin_mismatch' })
})

test('reconnectNow skips the backoff wait; stop cancels the open stream', async () => {
  const s = setup()
  s.stream.start()
  await flush()
  s.transport.last.control.fail(new TransportError('network', 'x'))
  await flush()
  assert.equal(s.stream.state.state, 'waiting')
  s.stream.reconnectNow()
  await flush()
  assert.equal(s.transport.streams.length, 2)
  assert.equal(s.stream.state.state, 'open')
  assert.deepEqual(s.timers.pending, [])

  s.stream.stop()
  assert.ok(s.transport.last.control.cancelled)
  // Late text from the cancelled stream is ignored.
  s.transport.last.onText(sse({ seq: 1, type: 'engine' }))
  assert.equal(s.events.length, 0)
})
