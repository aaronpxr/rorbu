import type { CompanionAgent, CompanionApproval } from '@shared/companion'

/**
 * Which agent approval deserves a local notification. Only while the app is
 * not in front (in front, the Agent tab and its badge say it already), and
 * only once per approval: the desktop re-sends the agent state on every
 * progress tick, and a phone that buzzes on each one gets muted.
 */
export function approvalToAnnounce(agent: CompanionAgent | null, appActive: boolean, announced: ReadonlySet<string>): CompanionApproval | null {
  const approval = agent?.approval
  if (!approval || appActive || announced.has(approval.id)) return null
  // A finished run that still carries its last approval has nothing to ask.
  if (agent.status === 'done' || agent.status === 'error' || agent.status === 'cancelled' || agent.status === 'idle') return null
  return approval
}
