import { useEffect } from 'react'
import { Stack } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { I18nextProvider, useTranslation } from 'react-i18next'
import i18n, { applyLanguage } from '../i18n'
import { initSession } from '../companion/session'
import { initNotifications } from '../notifications'
import { refreshLocalModels } from '../inference/models'
import { loadLocalChats } from '../state/localChats'
import { loadSettings, useSettings } from '../state/settings'
import { useTheme } from '../ui/theme'

// Before the first render, so the first frame is already in the right
// language and theme.
const initial = loadSettings()
applyLanguage(initial.language)
loadLocalChats()

let started = false
function startOnce(): void {
  if (started) return
  started = true
  void initSession()
  void initNotifications()
  try {
    refreshLocalModels()
  } catch (e) {
    console.warn('model folder unreadable', e)
  }
}

function Root() {
  const { c, dark } = useTheme()
  const { t } = useTranslation()
  const language = useSettings((s) => s.language)

  useEffect(() => {
    applyLanguage(language)
  }, [language])

  useEffect(startOnce, [])

  return (
    <>
      <StatusBar style={dark ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: c.surface },
          headerTintColor: c.text,
          contentStyle: { backgroundColor: c.bg }
        }}
      >
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="chat/[id]" options={{ title: '' }} />
        <Stack.Screen name="pair" options={{ presentation: 'modal', title: t('pair.title') }} />
      </Stack>
    </>
  )
}

export default function Layout() {
  return (
    <SafeAreaProvider>
      <I18nextProvider i18n={i18n}>
        <Root />
      </I18nextProvider>
    </SafeAreaProvider>
  )
}
