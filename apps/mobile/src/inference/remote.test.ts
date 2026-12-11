import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { CompanionEvent } from '@shared/companion'
import { EventBus } from '../companion/bus'
import { RemoteRorbuBackend, type RemoteClient } from './remote'
import type { ChatEvent, ChatInput } from './types'
import { flush, type EventInput } from '../test/fakes'

const input: ChatInput = { chatId: 'c1', text: 'Hallo', history: [], attachments: [] }

function fakeClient(over: Partial<RemoteClient> = {}) {
  const calls: string[] = []
  const client: RemoteClient = {
    sendMessage: async (id, body) => {
      calls.push(`send ${id} ${body.text} ${(body.attachmentIds ?? []).join(',')}`)
      return { userMessageId: 'u1', assistantMessageId: 'a1' }
    },
    stop: async (id) => {
      calls.push(`stop ${id}`)
      return { ok: true }
    },
    upload: async (file) => {
      calls.push(`upload ${file.name}`)
      return { attachment: { id: `att-${file.name}`, name: file.name, kind: 'image', sizeBytes: file.sizeBytes } }
    },
    ...over
  }
  return { client, calls }
}

async function collect(it: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = []
  for await (const e of it) out.push(e)
  return out
}

let seq = 0
const ev = (e: EventInput) => ({ ...e, seq: ++seq }) as CompanionEvent

test('turns the shared event stream back into one answer, ignoring other chats and messages', async () => {
  const bus = new EventBus()
  const { client } = fakeClient()
  const backend = new RemoteRorbuBackend(client, bus)
  const done = collect(backend.chat(input, new AbortController().signal))
  await flush()
  bus.emit(ev({ type: 'message.delta', chatId: 'other', messageId: 'x', delta: 'NO' } as EventInput))
  bus.emit(ev({ type: 'message.delta', chatId: 'c1', messageId: 'a1', delta: 'Hal' } as EventInput))
  bus.emit(ev({ type: 'message.delta', chatId: 'c1', messageId: 'zz', delta: 'NO' } as EventInput))
  bus.emit(ev({ type: 'message.delta', chatId: 'c1', messageId: 'a1', delta: 'lo' } as EventInput))
  bus.emit(ev({ type: 'message.done', chatId: 'c1', message: { id: 'a1', role: 'assistant', content: 'Hallo', createdAt: 1, finishReason: 'stop' } } as EventInput))
  assert.deepEqual(await done, [
    { type: 'start', messageId: 'a1', userMessageId: 'u1' },
    { type: 'content', delta: 'Hal' },
    { type: 'content', delta: 'lo' },
    { type: 'done', finishReason: 'stop' }
  ])
})

test('events that overtake the 202 are held, not lost', async () => {
  const bus = new EventBus()
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const { client } = fakeClient({
    sendMessage: async () => {
      await gate
      return { userMessageId: 'u1', assistantMessageId: 'a1' }
    }
  })
  const done = collect(new RemoteRorbuBackend(client, bus).chat(input, new AbortController().signal))
  await flush()
  bus.emit(ev({ type: 'message.start', chatId: 'c1', messageId: 'a1' } as EventInput))
  bus.emit(ev({ type: 'message.delta', chatId: 'c1', messageId: 'a1', delta: 'früh' } as EventInput))
  release()
  await flush()
  bus.emit(ev({ type: 'message.error', chatId: 'c1', messageId: 'a1', error: 'boom' } as EventInput))
  assert.deepEqual(
    (await done).map((e) => e.type),
    ['start', 'content', 'error']
  )
})

test('attachments are uploaded first and their ids sent with the message', async () => {
  const bus = new EventBus()
  const { client, calls } = fakeClient()
  const it = new RemoteRorbuBackend(client, bus).chat({ ...input, attachments: [{ uri: 'file:///a.jpg', name: 'a.jpg', mimeType: 'image/jpeg', sizeBytes: 3 }] }, new AbortController().signal)
  const done = collect(it)
  await flush()
  bus.emit(ev({ type: 'message.done', chatId: 'c1', message: { id: 'a1', role: 'assistant', content: '', createdAt: 1 } } as EventInput))
  await done
  assert.deepEqual(calls, ['upload a.jpg', 'send c1 Hallo att-a.jpg'])
})

test('aborting asks the desktop to stop and ends the iteration', async () => {
  const bus = new EventBus()
  const { client, calls } = fakeClient()
  const ac = new AbortController()
  const done = collect(new RemoteRorbuBackend(client, bus).chat(input, ac.signal))
  await flush()
  ac.abort()
  const out = await done
  assert.deepEqual(out[out.length - 1], { type: 'done', finishReason: 'aborted' })
  assert.ok(calls.includes('stop c1'))
})

test('a failed send becomes an error event, not a hanging iterator', async () => {
  const bus = new EventBus()
  const { client } = fakeClient({
    sendMessage: async () => {
      throw new Error('no_model')
    }
  })
  const out = await collect(new RemoteRorbuBackend(client, bus).chat(input, new AbortController().signal))
  assert.deepEqual(out, [{ type: 'error', message: 'no_model' }])
})
