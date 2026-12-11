import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { CompanionAgent } from '@shared/companion'
import { approvalToAnnounce } from './notify'

const agent = (over: Partial<CompanionAgent> = {}): CompanionAgent => ({
  runId: 'r',
  status: 'waiting',
  task: 'Fix tests',
  projectName: 'rorbu',
  progress: 40,
  approval: { id: 'ap1', kind: 'command', summary: 'npm test', detail: 'npm test' },
  ...over
})

test('announces a pending approval once, and only in the background', () => {
  assert.equal(approvalToAnnounce(agent(), false, new Set())?.id, 'ap1')
  assert.equal(approvalToAnnounce(agent(), true, new Set()), null)
  assert.equal(approvalToAnnounce(agent(), false, new Set(['ap1'])), null)
  assert.equal(approvalToAnnounce(agent({ approval: null }), false, new Set()), null)
  assert.equal(approvalToAnnounce(agent({ status: 'done' }), false, new Set()), null)
  assert.equal(approvalToAnnounce(null, false, new Set()), null)
})
