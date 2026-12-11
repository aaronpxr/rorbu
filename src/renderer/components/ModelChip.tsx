import { useTranslation } from 'react-i18next'
import { useStore } from '../state/store'
import { Icon } from './ui'

/** The model button that sits in every workspace header. */
export function ModelChip({ compact }: { compact?: boolean }) {
  const { t } = useTranslation()
  const engine = useStore((s) => s.engine)
  const models = useStore((s) => s.models)

  const loading = engine?.status === 'starting' || engine?.status === 'loading'
  const name = engine?.modelName ?? (models.length ? t('modelChip.choose') : t('modelChip.none'))

  return (
    <button
      className="btn"
      onClick={() => useStore.setState({ modelPickerOpen: true })}
      title={t('modelChip.switch')}
      aria-haspopup="dialog"
    >
      {loading ? (
        <Icon name="spinner-gap" className="spin" style={{ color: 'var(--accent-text)', fontSize: 13 }} />
      ) : (
        <Icon name="brain" style={{ color: 'var(--accent-text)', fontSize: 13 }} />
      )}
      <span className="model-chip__name">{name}</span>
      {!compact && engine?.quant ? (
        <span style={{ color: 'var(--dim)', fontFamily: 'var(--mono)', fontSize: 10 }}>{engine.quant}</span>
      ) : null}
      <Icon name="caret-down" style={{ color: 'var(--muted-2)', fontSize: 10 }} />
    </button>
  )
}
