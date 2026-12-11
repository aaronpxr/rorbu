import type { Attachment } from '../shared/types'

/** Renders an attachment into the prompt body the model actually sees. */
export function toPromptBlock(a: Attachment): string {
  // Images reach the model as images, never as a file block — also when the
  // copy is gone and there is nothing left to send.
  if (a.dataUrl || a.mime.startsWith('image/')) return ''
  const header = a.pages ? `${a.name} — ${a.pages} pages` : a.name
  return `<file name="${header}">\n${a.text ?? ''}\n</file>`
}
