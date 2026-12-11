import { useEffect, useState } from 'react'
import { Alert, Platform, ScrollView, StyleSheet, Text, View } from 'react-native'
import * as Device from 'expo-device'
import { useTranslation } from 'react-i18next'
import type { CompanionModel } from '@shared/companion'
import { client, refreshModels } from '../../companion/session'
import { MOBILE_CATALOG, type MobileModel } from '../../inference/catalog'
import { formatBytes } from '../../inference/downloadPlan'
import { estimateBytes, fitOnDevice, maxContextFor, memoryBudget } from '../../inference/fit'
import { llamaBackend } from '../../inference/llama'
import { download, modelFile, pause, remove, useLocalModels } from '../../inference/models'
import { useCompanion } from '../../state/companion'
import { setSetting } from '../../state/settings'
import { Body, Button, Card, Heading, LinkBanner } from '../../ui/components'
import { space, useTheme } from '../../ui/theme'

/** The llama.rn config plugin adds the increased-memory entitlement for production builds. */
const INCREASED_LIMIT = !__DEV__

export default function ModelsScreen() {
  const { t, i18n } = useTranslation()
  const { c } = useTheme()
  const desktop = useCompanion((s) => s.desktop)
  const models = useCompanion((s) => s.models)
  const link = useCompanion((s) => s.link)
  const [loadingId, setLoadingId] = useState<string | null>(null)
  const canManage = desktop?.scopes.includes('models') ?? false

  useEffect(() => {
    if (canManage && link === 'open') refreshModels().catch(() => undefined)
  }, [canManage, link])

  const loadRemote = async (model: CompanionModel) => {
    setLoadingId(model.id)
    try {
      await client.loadModel(model.id)
      await refreshModels()
    } catch (e) {
      Alert.alert(t('common.error', { message: e instanceof Error ? e.message : String(e) }))
    } finally {
      setLoadingId(null)
    }
  }

  const total = Device.totalMemory ?? 0
  const budget = memoryBudget(total, Platform.OS === 'ios' ? 'ios' : 'android', INCREASED_LIMIT)

  return (
    <ScrollView style={{ backgroundColor: c.bg }} contentContainerStyle={styles.content} contentInsetAdjustmentBehavior="automatic">
      <LinkBanner />
      {desktop ? (
        <>
          <Heading>{t('models.desktopTitle', { name: desktop.name })}</Heading>
          {!canManage ? <Body muted>{t('models.noScope')}</Body> : null}
          {models?.models.map((m) => {
            const loaded = models.loadedId === m.id
            return (
              <Card key={m.id}>
                <Text style={[styles.name, { color: c.text }]}>{m.name}</Text>
                <Body muted>
                  {[formatBytes(m.sizeBytes, i18n.language), m.quant, t('models.context', { tokens: m.contextLength.toLocaleString(i18n.language) }), m.vision ? t('models.vision') : null]
                    .filter(Boolean)
                    .join(' · ')}
                </Body>
                {loaded ? (
                  <Body style={{ color: c.success }}>{t('models.loaded')}</Body>
                ) : (
                  <Button
                    kind="secondary"
                    title={t('models.load')}
                    busy={loadingId === m.id}
                    disabled={link !== 'open' || loadingId !== null}
                    onPress={() => void loadRemote(m)}
                  />
                )}
              </Card>
            )
          })}
        </>
      ) : null}

      <Heading>{t('models.deviceTitle')}</Heading>
      <Body muted>{t('models.deviceIntro', { budget: formatBytes(budget, i18n.language) })}</Body>
      {MOBILE_CATALOG.length === 0 ? <Body muted>{t('models.catalogEmpty')}</Body> : null}
      {MOBILE_CATALOG.map((m) => (
        <DeviceModel key={m.id} model={m} budget={budget} />
      ))}
    </ScrollView>
  )
}

function DeviceModel({ model, budget }: { model: MobileModel; budget: number }) {
  const { t, i18n } = useTranslation()
  const { c } = useTheme()
  const installed = useLocalModels((s) => s.installed[model.id] ?? false)
  const state = useLocalModels((s) => s.downloads[model.id])
  const loadedId = useLocalModels((s) => s.loadedId)
  const [busy, setBusy] = useState(false)
  const fit = fitOnDevice(estimateBytes(model.sizeBytes, model.parameterCount, model.contextLength), budget)
  const size = formatBytes(model.sizeBytes, i18n.language)

  const start = async () => {
    const plan = await download(model)
    if (plan.action === 'no_space') {
      Alert.alert(t('models.noSpace', { need: formatBytes(plan.needBytes, i18n.language), free: formatBytes(plan.freeBytes, i18n.language) }))
    }
  }

  const use = async () => {
    setBusy(true)
    try {
      const ctx = maxContextFor(model.sizeBytes, model.parameterCount, budget, model.contextLength)
      await llamaBackend.load(modelFile(model).uri, Math.max(512, ctx))
      useLocalModels.setState({ loadedId: model.id })
      setSetting('localModelId', model.id)
    } catch (e) {
      Alert.alert(t('common.error', { message: e instanceof Error ? e.message : String(e) }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <Text style={[styles.name, { color: c.text }]}>{model.name}</Text>
      <Body muted>{[size, model.quant, model.license].join(' · ')}</Body>
      <Body style={{ color: fit === 'fits' ? c.success : fit === 'tight' ? c.warning : c.danger }}>{t(`models.fit.${fit}`)}</Body>
      {state ? (
        <Body muted>
          {formatBytes(state.bytes, i18n.language)} / {size}
          {state.error ? ` · ${state.error}` : ''}
        </Body>
      ) : null}
      <View style={styles.buttons}>
        {installed ? (
          loadedId === model.id ? (
            <Body style={{ color: c.success }}>{t('models.inUse')}</Body>
          ) : (
            <Button title={t('models.use')} onPress={() => void use()} busy={busy} disabled={fit === 'too_big'} />
          )
        ) : state?.status === 'downloading' ? (
          <Button kind="secondary" title={t('models.pause')} onPress={() => void pause(model)} />
        ) : state?.status === 'paused' ? (
          <Button title={t('models.resume')} onPress={() => void start()} />
        ) : (
          <Button title={t('models.download', { size })} onPress={() => void start()} disabled={fit === 'too_big'} />
        )}
        {installed || state ? <Button kind="danger" title={t('models.deleteModel')} onPress={() => void remove(model)} /> : null}
      </View>
    </Card>
  )
}

const styles = StyleSheet.create({
  content: { padding: space.lg, gap: space.md, paddingBottom: space.xl },
  name: { fontSize: 17, fontWeight: '600' },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, alignItems: 'center' }
})
