import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import Constants from 'expo-constants'
import { router } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { unpair } from '../../companion/session'
import { useCompanion } from '../../state/companion'
import { setSetting, useSettings, type LanguagePref, type ThemePref } from '../../state/settings'
import { Body, Button, Card, Heading } from '../../ui/components'
import { HIT, radius, space, useTheme } from '../../ui/theme'

function Choice<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  const { c } = useTheme()
  return (
    <View accessibilityRole="radiogroup" style={[styles.choice, { borderColor: c.border }]}>
      {options.map((o) => {
        const selected = o.value === value
        return (
          <Pressable
            key={o.value}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            onPress={() => onChange(o.value)}
            style={[styles.option, { backgroundColor: selected ? c.accent : c.surface }]}
          >
            <Text style={{ color: selected ? c.accentText : c.text, fontSize: 16, fontWeight: selected ? '600' : '400' }}>{o.label}</Text>
          </Pressable>
        )
      })}
    </View>
  )
}

export default function SettingsScreen() {
  const { t, i18n } = useTranslation()
  const { c } = useTheme()
  const desktop = useCompanion((s) => s.desktop)
  const host = useCompanion((s) => s.host)
  const language = useSettings((s) => s.language)
  const theme = useSettings((s) => s.theme)

  const confirmUnpair = () => {
    if (!desktop) return
    Alert.alert(t('settings.disconnectTitle', { name: desktop.name }), t('settings.disconnectBody'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('settings.disconnect'),
        style: 'destructive',
        onPress: () =>
          void unpair().then(({ revoked }) => {
            if (!revoked) Alert.alert(t('settings.disconnectOffline', { name: desktop.name }))
          })
      }
    ])
  }

  return (
    <ScrollView style={{ backgroundColor: c.bg }} contentContainerStyle={styles.content} contentInsetAdjustmentBehavior="automatic">
      <Heading>{t('settings.desktop')}</Heading>
      {desktop ? (
        <Card>
          <Text style={{ color: c.text, fontSize: 17, fontWeight: '600' }}>{desktop.name}</Text>
          <Body muted>{t('settings.pairedSince', { date: new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' }).format(desktop.pairedAt) })}</Body>
          {host ? <Body muted>{t('settings.address', { host })}</Body> : null}
          <Body muted>{t('settings.disconnectBody')}</Body>
          <Button kind="danger" title={t('settings.disconnect')} onPress={confirmUnpair} />
        </Card>
      ) : (
        <Button title={t('settings.pair')} onPress={() => router.push('/pair')} />
      )}

      <Heading>{t('settings.language')}</Heading>
      <Choice<LanguagePref>
        value={language}
        onChange={(v) => setSetting('language', v)}
        options={[
          { value: 'system', label: t('settings.system') },
          { value: 'de', label: t('settings.lang.de') },
          { value: 'en', label: t('settings.lang.en') }
        ]}
      />

      <Heading>{t('settings.theme')}</Heading>
      <Choice<ThemePref>
        value={theme}
        onChange={(v) => setSetting('theme', v)}
        options={[
          { value: 'system', label: t('settings.system') },
          { value: 'light', label: t('settings.light') },
          { value: 'dark', label: t('settings.dark') }
        ]}
      />

      <Body muted style={{ marginTop: space.xl }}>
        {t('settings.about', { version: Constants.expoConfig?.version ?? '' })}
      </Body>
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { padding: space.lg, gap: space.sm, paddingBottom: space.xl },
  choice: { flexDirection: 'row', borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, overflow: 'hidden' },
  option: { flex: 1, minHeight: HIT, alignItems: 'center', justifyContent: 'center', paddingHorizontal: space.sm }
})
