import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { CompanionChat, CompanionChatSummary, CompanionEvent } from '@shared/companion'
import type { EventInput } from '../test/fakes'
import { addOwnMessage, applyEvent, emptyData, setOpenChat, type CompanionData } from './reducer'

const summary = (id: string, updatedAt: number, pinned = false): CompanionChatSummary => ({
  id,
  title: id,
  modelName: null,
  updatedAt,
  messageCount: 0,
  pinned
})

const chat = (id: string): CompanionChat => ({ ...summary(id, 1), messages: [] })

function run(data: CompanionData, events: EventInput[]): CompanionData {
  return events.reduce((d, e, i) => applyEvent(d, { ...e, seq: i + 1 } as CompanionEvent), data)
}

test('chat list keeps pinned first, then newest', () => {
  const d = run(emptyData, [
    { type: 'chat.updated', chat: summary('a', 1) },
    { type: 'chat.updated', chat: summary('b', 3) },
    { type: 'chat.updated', chat: summary('c', 2, true) },
    { type: 'chat.updated', chat: summary('a', 4) }
  ] as EventInput[])
  assert.deepEqual(
    d.chats.map((c) => c.id),
    ['c', 'a', 'b']
  )
})

test('a streamed answer builds up and the final message replaces it', () => {
  let d = setOpenChat(emptyData, chat('c1'))
  d = addOwnMessage(d, 'c1', { id: 'u1', role: 'user', content: 'Hi', createdAt: 1 })
  d = run(d, [
    { type: 'message.start', chatId: 'c1', messageId: 'a1' },
    { type: 'message.reasoning', chatId: 'c1', messageId: 'a1', delta: 'hm' },
    { type: 'message.delta', chatId: 'c1', messageId: 'a1', delta: 'Hal' },
    { type: 'message.delta', chatId: 'c1', messageId: 'a1', delta: 'lo' }
  ] as EventInput[])
  assert.equal(d.streaming.c1, 'a1')
  const a1 = d.open.c1.messages.find((m) => m.id === 'a1')
  assert.equal(a1?.content, 'Hallo')
  assert.equal(a1?.reasoning, 'hm')

  d = applyEvent(d, { seq: 9, type: 'message.done', chatId: 'c1', message: { id: 'a1', role: 'assistant', content: 'Hallo!', createdAt: 2, finishReason: 'stop' } })
  assert.equal(d.streaming.c1, undefined)
  assert.deepEqual(
    d.open.c1.messages.map((m) => m.content),
    ['Hi', 'Hallo!']
  )
})

test('a delta whose start was missed (resumed mid-answer) starts the message', () => {
  const d = applyEvent(setOpenChat(emptyData, chat('c1')), { seq: 1, type: 'message.delta', chatId: 'c1', messageId: 'a9', delta: 'x' })
  assert.equal(d.open.c1.messages[0].content, 'x')
})

test('errors land on the message; deletion drops the chat everywhere', () => {
  let d = setOpenChat(emptyData, chat('c1'))
  d = run(d, [
    { type: 'message.start', chatId: 'c1', messageId: 'a1' },
    { type: 'message.error', chatId: 'c1', messageId: 'a1', error: 'no_model' }
  ] as EventInput[])
  assert.equal(d.open.c1.messages[0].error, 'no_model')
  d = applyEvent(d, { seq: 5, type: 'chat.deleted', chatId: 'c1' })
  assert.equal(d.open.c1, undefined)
  assert.equal(d.chats.length, 0)
})

test('events for chats not opened only touch the summary; reset marks stale', () => {
  const d = run(emptyData, [
    { type: 'message.delta', chatId: 'zz', messageId: 'm', delta: 'x' },
    { type: 'reset' }
  ] as EventInput[])
  assert.deepEqual(d.open, {})
  assert.equal(d.stale, true)
})

test('opening a chat does not put its messages into the list', () => {
  const d = setOpenChat(emptyData, { ...chat('c1'), messages: [{ id: 'u', role: 'user', content: 'x', createdAt: 1 }] })
  assert.equal('messages' in d.chats[0], false)
})

test('a user turn from another device or the desktop shows up without reloading', () => {
  let d = setOpenChat(emptyData, chat('c1'))
  d = applyEvent(d, { seq: 1, type: 'message.user', chatId: 'c1', message: { id: 'u1', role: 'user', content: 'from the desktop', createdAt: 1 } })
  assert.deepEqual(
    d.open.c1.messages.map((m) => m.content),
    ['from the desktop']
  )
  // Our own message, already added when the desktop accepted it, is not doubled.
  d = addOwnMessage(d, 'c1', { id: 'u2', role: 'user', content: 'mine', createdAt: 2 })
  d = applyEvent(d, { seq: 2, type: 'message.user', chatId: 'c1', message: { id: 'u2', role: 'user', content: 'mine', createdAt: 2 } })
  assert.equal(d.open.c1.messages.length, 2)
})

test('a turn edited on the desktop replaces it and drops what followed', () => {
  let d = setOpenChat(emptyData, {
    ...chat('c1'),
    messages: [
      { id: 'u1', role: 'user', content: 'old', createdAt: 1 },
      { id: 'a1', role: 'assistant', content: 'answer to old', createdAt: 2 }
    ]
  })
  d = applyEvent(d, { seq: 3, type: 'message.user', chatId: 'c1', message: { id: 'u1', role: 'user', content: 'new', createdAt: 1 } })
  assert.deepEqual(
    d.open.c1.messages.map((m) => m.content),
    ['new']
  )
})

test('a chat opened mid-answer shows the text so far and skips the deltas it already holds', () => {
  let d = setOpenChat(emptyData, { ...chat('c1'), streaming: { messageId: 'a1', content: 'Hal', reasoning: 'hm', seq: 10 } })
  assert.equal(d.streaming.c1, 'a1')
  assert.equal(d.open.c1.messages[0].content, 'Hal')
  assert.equal(d.open.c1.messages[0].reasoning, 'hm')
  assert.equal('streaming' in d.chats[0], false)
  d = applyEvent(d, { seq: 9, type: 'message.delta', chatId: 'c1', messageId: 'a1', delta: 'Ha' })
  d = applyEvent(d, { seq: 10, type: 'message.delta', chatId: 'c1', messageId: 'a1', delta: 'l' })
  d = applyEvent(d, { seq: 10, type: 'message.reasoning', chatId: 'c1', messageId: 'a1', delta: 'hm' })
  d = applyEvent(d, { seq: 11, type: 'message.delta', chatId: 'c1', messageId: 'a1', delta: 'lo' })
  assert.equal(d.open.c1.messages[0].content, 'Hallo')
  assert.equal(d.open.c1.messages[0].reasoning, 'hm')
  d = applyEvent(d, { seq: 12, type: 'message.done', chatId: 'c1', message: { id: 'a1', role: 'assistant', content: 'Hallo!', createdAt: 3 } })
  assert.equal(d.open.c1.streaming, undefined)
  assert.equal(d.streaming.c1, undefined)
  assert.equal(d.open.c1.messages[0].content, 'Hallo!')
})

test('a snapshot whose answer is already saved adds nothing', () => {
  const d = setOpenChat(emptyData, {
    ...chat('c1'),
    messages: [{ id: 'a1', role: 'assistant', content: 'done', createdAt: 1 }],
    streaming: { messageId: 'a1', content: 'do', seq: 4 }
  })
  assert.equal(d.open.c1.messages.length, 1)
  assert.equal(d.open.c1.streaming, undefined)
  assert.equal(d.streaming.c1, undefined)
})
