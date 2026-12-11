import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseMarkdown, safeHref } from './blocks'

test('headings, paragraphs with inline styles, code', () => {
  const b = parseMarkdown('# Titel\n\nEin **fetter** und *kursiver* Text mit `code`.\n\n```ts\nlet a = 1\n```')
  assert.deepEqual(b[0], { type: 'heading', level: 1, inlines: [{ type: 'text', text: 'Titel' }] })
  assert.deepEqual(b[1], {
    type: 'paragraph',
    inlines: [
      { type: 'text', text: 'Ein ' },
      { type: 'strong', children: [{ type: 'text', text: 'fetter' }] },
      { type: 'text', text: ' und ' },
      { type: 'em', children: [{ type: 'text', text: 'kursiver' }] },
      { type: 'text', text: ' Text mit ' },
      { type: 'code', text: 'code' },
      { type: 'text', text: '.' }
    ]
  })
  assert.deepEqual(b[2], { type: 'code', lang: 'ts', text: 'let a = 1' })
})

test('lists, ordered start, quotes and tables', () => {
  const b = parseMarkdown('3. drei\n4. vier\n\n- a\n- b\n\n> zitat\n\n| x | y |\n|---|---|\n| 1 | 2 |')
  assert.equal(b[0].type, 'list')
  if (b[0].type === 'list') {
    assert.equal(b[0].ordered, true)
    assert.equal(b[0].start, 3)
    assert.equal(b[0].items.length, 2)
  }
  assert.equal(b[1].type, 'list')
  assert.equal(b[2].type, 'quote')
  assert.equal(b[3].type, 'table')
  if (b[3].type === 'table') assert.deepEqual(b[3].rows[0][1], [{ type: 'text', text: '2' }])
})

test('unsafe links lose their target; images become links; HTML stays text', () => {
  const b = parseMarkdown('[a](javascript:alert(1)) [b](https://x.org) ![pic](https://x.org/p.png) <img src=x onerror=y>')
  assert.equal(b[0].type, 'paragraph')
  if (b[0].type !== 'paragraph') return
  const kinds = b[0].inlines.map((i) => i.type)
  assert.ok(!b[0].inlines.some((i) => i.type === 'link' && i.href.startsWith('javascript')))
  assert.equal(kinds.filter((k) => k === 'link').length, 2)
  assert.ok(b[0].inlines.some((i) => i.type === 'text' && i.text.includes('<img')))
  assert.equal(safeHref(' mailto:a@b.c'), 'mailto:a@b.c')
  assert.equal(safeHref('file:///etc/passwd'), null)
})

test('half-streamed markdown still renders its text', () => {
  const b = parseMarkdown('Hier kommt Code:\n\n```py\nprint(1')
  assert.equal(b[1].type, 'code')
  if (b[1].type === 'code') assert.equal(b[1].text, 'print(1')
})
