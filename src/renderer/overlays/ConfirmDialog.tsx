import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { useStore } from '../state/store'
import { Icon, Modal } from '../components/ui'

/**
 * The one place the app asks "are you sure".
 *
 * Deleting a model threw away twenty gigabytes, deleting a chat took its
 * attachments with it, and "Reset all settings" wiped the system prompt, the
 * allow and deny lists and the Hugging Face token — all on a single click, none
 * of it undoable. `window.confirm` would have done the job, but it cannot say
 * *what* is about to be lost, and it renders as an OS alert in the middle of an
 * app that is otherwise entirely its own.
 *
 * An `alertdialog` whose description is the body, so a screen reader reads
 * the question and what is at stake together. The destructive button is the
 * one being reached for, but it must not be the one Enter lands on by
 * accident: focus starts on the dialog itself, not on the button.
 */
export function ConfirmDialog() {
  const { t } = useTranslation()
  const request = useStore((s) => s.confirm)
  const answer = useStore((s) => s.resolveConfirm)
  const bodyId = useId()

  if (!request) return null

  return (
    <Modal
      title={request.title}
      icon={request.danger ? 'warning' : 'question'}
      width={460}
      role="alertdialog"
      describedBy={bodyId}
      onClose={() => answer(false)}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={() => answer(false)}>
            {request.cancelLabel ?? t('confirm.cancel')}
          </button>
          <button className={`btn ${request.danger ? 'btn--danger' : 'btn--accent'}`} onClick={() => answer(true)}>
            {request.danger ? <Icon name="trash" /> : <Icon name="check" />}
            <span>{request.confirmLabel}</span>
          </button>
        </>
      }
    >
      <div id={bodyId}>
        <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.65, color: 'var(--text-2)', whiteSpace: 'pre-line' }}>
          {request.body}
        </p>
        {request.detail?.length ? (
          <ul
            style={{
              margin: 'var(--s4) 0 0',
              padding: '0 0 0 18px',
              fontSize: 12.5,
              lineHeight: 1.8,
              color: 'var(--muted-2)'
            }}
          >
            {request.detail.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : null}
      </div>
    </Modal>
  )
}
