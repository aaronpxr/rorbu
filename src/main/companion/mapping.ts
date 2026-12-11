import { basename } from 'node:path'
import type {
  CompanionAgent,
  CompanionAttachment,
  CompanionChat,
  CompanionChatSummary,
  CompanionEngine,
  CompanionMessage,
  CompanionModel
} from '@shared/companion'
import type { AgentRun, Attachment, ChatMessage, Conversation, ConversationMeta, EngineState, InstalledModel } from '@shared/types'

/**
 * The desktop's own types cut down to the companion contract. Nothing that
 * only makes sense on this machine crosses: no file paths, no data URLs, no
 * staged file contents.
 */

/** An approval's detail can be a whole diff; a phone shows the start of it. */
const MAX_APPROVAL_DETAIL = 4000

export function toCompanionAttachment(a: Attachment): CompanionAttachment {
  return {
    id: a.id,
    name: a.name,
    kind: a.mime.startsWith('image/') ? 'image' : a.mime === 'application/pdf' ? 'pdf' : 'text',
    sizeBytes: a.sizeBytes
  }
}

/** Null for system and tool turns, which the phone does not show. */
export function toCompanionMessage(m: ChatMessage): CompanionMessage | null {
  if (m.role !== 'user' && m.role !== 'assistant') return null
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    createdAt: m.createdAt,
    ...(m.reasoning ? { reasoning: m.reasoning } : {}),
    ...(m.attachments?.length ? { attachments: m.attachments.map(toCompanionAttachment) } : {}),
    ...(m.modelId ? { modelId: m.modelId } : {}),
    ...(m.error ? { error: m.error } : {}),
    ...(m.finishReason ? { finishReason: m.finishReason } : {})
  }
}

export function toChatSummary(c: ConversationMeta): CompanionChatSummary {
  return {
    id: c.id,
    title: c.title,
    modelName: c.modelName,
    updatedAt: c.updatedAt,
    messageCount: c.messageCount,
    pinned: c.pinned
  }
}

export function toCompanionChat(c: Conversation): CompanionChat {
  return {
    ...toChatSummary(c),
    messages: c.messages.map(toCompanionMessage).filter((m): m is CompanionMessage => m !== null)
  }
}

export function toCompanionEngine(s: EngineState): CompanionEngine {
  const status: CompanionEngine['status'] =
    s.status === 'loading' || s.status === 'starting'
      ? 'starting'
      : s.status === 'stopping'
        ? 'idle'
        : s.status
  return { status, modelId: s.modelId, modelName: s.modelName, contextLength: s.contextLength }
}

export function toCompanionModel(m: InstalledModel): CompanionModel {
  return {
    id: m.id,
    name: m.name,
    sizeBytes: m.sizeBytes,
    quant: m.quant || null,
    contextLength: m.maxContextLength,
    vision: m.capabilities.includes('vision')
  }
}

export function toCompanionAgent(run: AgentRun | null): CompanionAgent {
  if (!run) return { runId: null, status: 'idle', task: null, projectName: null, progress: 0, approval: null }
  return {
    runId: run.id,
    status: run.status,
    task: run.turns.at(-1) || run.task || null,
    projectName: basename(run.projectPath) || null,
    progress: run.progress,
    approval: run.approval
      ? {
          id: run.approval.id,
          kind: run.approval.kind,
          summary: run.approval.summary,
          detail:
            run.approval.detail.length > MAX_APPROVAL_DETAIL
              ? `${run.approval.detail.slice(0, MAX_APPROVAL_DETAIL)}\n…`
              : run.approval.detail
        }
      : null
  }
}
