import { useRef, useState } from 'react'
import { ScrollView, StyleSheet, TextInput, View } from 'react-native'
import { CameraView, useCameraPermissions } from 'expo-camera'
import { router } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { PairingError, parseOffer } from '../companion/pairing'
import { pair } from '../companion/session'
import { askForNotificationPermission } from '../notifications'
import { Body, Button, Heading } from '../ui/components'
import { INPUT_FONT, HIT, radius, space, useTheme } from '../ui/theme'

export default function PairScreen() {
  const { t } = useTranslation()
  const { c } = useTheme()
  const [permission, requestPermission] = useCameraPermissions()
  const [pasted, setPasted] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [busyName, setBusyName] = useState<string | null>(null)
  // The scanner reports the same code many times a second; one attempt at a time.
  const inFlight = useRef(false)
  const lastRejected = useRef<string | null>(null)

  const tryCode = async (raw: string) => {
    if (inFlight.current || raw === lastRejected.current) return
    const parsed = parseOffer(raw, Date.now())
    if (!parsed.ok) {
      lastRejected.current = raw
      setMessage(t(`pair.problem.${parsed.problem}`))
      return
    }
    inFlight.current = true
    setMessage(null)
    setBusyName(parsed.offer.name)
    try {
      await pair(parsed.offer)
      await askForNotificationPermission().catch(() => undefined)
      router.dismissTo('/')
    } catch (e) {
      lastRejected.current = raw
      if (e instanceof PairingError) {
        setMessage(
          e.failure.kind === 'refused' ? t('pair.failure.refused', { message: e.failure.error.message }) : t(`pair.failure.${e.failure.kind}`)
        )
      } else {
        setMessage(t('common.error', { message: e instanceof Error ? e.message : String(e) }))
      }
    } finally {
      inFlight.current = false
      setBusyName(null)
    }
  }

  return (
    <ScrollView style={{ backgroundColor: c.bg }} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Body>{t('pair.intro')}</Body>

      <View style={[styles.camera, { borderColor: c.border, backgroundColor: c.surfaceAlt }]}>
        {permission?.granted ? (
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={busyName ? undefined : ({ data }) => void tryCode(data)}
          />
        ) : (
          <View style={styles.permission}>
            <Body muted>{t('pair.permissionNeeded')}</Body>
            <Button title={t('pair.grantCamera')} onPress={() => void requestPermission()} />
          </View>
        )}
      </View>

      {busyName ? <Body>{t('pair.pairing', { name: busyName })}</Body> : null}
      {message ? (
        <Body style={{ color: c.danger }} muted={false}>
          {message}
        </Body>
      ) : null}

      <Heading>{t('pair.pasteLabel')}</Heading>
      <TextInput
        value={pasted}
        onChangeText={setPasted}
        placeholder={t('pair.pastePlaceholder')}
        placeholderTextColor={c.textMuted}
        autoCapitalize="none"
        autoCorrect={false}
        multiline
        accessibilityLabel={t('pair.pasteLabel')}
        style={[styles.input, { color: c.text, backgroundColor: c.surface, borderColor: c.border }]}
      />
      <Button title={t('pair.pasteSubmit')} onPress={() => void tryCode(pasted)} disabled={!pasted.trim()} busy={!!busyName} />
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { padding: space.lg, gap: space.md },
  camera: { aspectRatio: 1, borderRadius: radius.lg, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth },
  permission: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: space.lg, gap: space.md },
  input: { fontSize: INPUT_FONT, minHeight: HIT * 2, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, padding: space.md }
})
