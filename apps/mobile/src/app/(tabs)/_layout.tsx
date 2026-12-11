import type { ColorValue } from 'react-native'
import { Tabs } from 'expo-router'
import { Ionicons } from '@expo/vector-icons'
import { useTranslation } from 'react-i18next'
import { useCompanion } from '../../state/companion'
import { useTheme } from '../../ui/theme'

type IconName = keyof typeof Ionicons.glyphMap

function icon(name: IconName) {
  return function TabIcon({ color, size }: { color: ColorValue; size: number }) {
    return <Ionicons name={name} color={typeof color === 'string' ? color : undefined} size={size} />
  }
}

export default function TabsLayout() {
  const { t } = useTranslation()
  const { c } = useTheme()
  // A waiting approval is the one thing on the phone that cannot wait.
  const approval = useCompanion((s) => s.data.agent?.approval ?? null)

  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: c.surface },
        headerTintColor: c.text,
        tabBarStyle: { backgroundColor: c.surface, borderTopColor: c.border },
        tabBarActiveTintColor: c.accent,
        tabBarInactiveTintColor: c.textMuted,
        // Labels may scale with Dynamic Type, but not so far that four tabs
        // stop fitting next to each other.
        tabBarLabelStyle: { fontSize: 12 },
        tabBarAllowFontScaling: true
      }}
    >
      <Tabs.Screen name="index" options={{ title: t('tabs.chats'), tabBarIcon: icon('chatbubbles-outline') }} />
      <Tabs.Screen name="models" options={{ title: t('tabs.models'), tabBarIcon: icon('hardware-chip-outline') }} />
      <Tabs.Screen
        name="agent"
        options={{ title: t('tabs.agent'), tabBarIcon: icon('construct-outline'), tabBarBadge: approval ? '!' : undefined }}
      />
      <Tabs.Screen name="settings" options={{ title: t('tabs.settings'), tabBarIcon: icon('settings-outline') }} />
    </Tabs>
  )
}
