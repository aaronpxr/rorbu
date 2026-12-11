import type { ReactNode } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native'
import { useTranslation } from 'react-i18next'
import { useCompanion, type LinkState } from '../state/companion'
import { HIT, radius, space, useTheme } from './theme'

export function Body({ children, muted, style }: { children: ReactNode; muted?: boolean; style?: StyleProp<TextStyle> }) {
  const { c } = useTheme()
  return <Text style={[styles.body, { color: muted ? c.textMuted : c.text }, style]}>{children}</Text>
}

export function Heading({ children }: { children: ReactNode }) {
  const { c } = useTheme()
  return (
    <Text accessibilityRole="header" style={[styles.heading, { color: c.textMuted }]}>
      {children}
    </Text>
  )
}

export function Button({
  title,
  onPress,
  kind = 'primary',
  disabled,
  busy,
  accessibilityLabel,
  style
}: {
  title: string
  onPress: () => void
  kind?: 'primary' | 'secondary' | 'danger'
  disabled?: boolean
  busy?: boolean
  accessibilityLabel?: string
  style?: StyleProp<ViewStyle>
}) {
  const { c } = useTheme()
  const bg = kind === 'primary' ? c.accent : kind === 'danger' ? c.danger : c.surfaceAlt
  const fg = kind === 'secondary' ? c.text : c.accentText
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityState={{ disabled: !!disabled || !!busy, busy: !!busy }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => [styles.button, { backgroundColor: bg, opacity: disabled ? 0.5 : pressed ? 0.8 : 1 }, style]}
    >
      {busy ? <ActivityIndicator color={fg} /> : <Text style={[styles.buttonText, { color: fg }]}>{title}</Text>}
    </Pressable>
  )
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const { c } = useTheme()
  return <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.border }, style]}>{children}</View>
}

const LINK_TONE: Record<LinkState, 'ok' | 'busy' | 'warn' | 'bad'> = {
  none: 'warn',
  searching: 'busy',
  open: 'ok',
  reconnecting: 'busy',
  offline: 'warn',
  unauthorized: 'bad',
  pin_mismatch: 'bad'
}

/** One line about the connection, shown on top of the desktop screens. Hidden while all is well. */
export function LinkBanner() {
  const { t } = useTranslation()
  const { c } = useTheme()
  const link = useCompanion((s) => s.link)
  const name = useCompanion((s) => s.desktop?.name ?? '')
  if (link === 'open' || link === 'none') return null
  const tone = LINK_TONE[link]
  const color = tone === 'bad' ? c.danger : tone === 'warn' ? c.warning : c.textMuted
  return (
    <View accessibilityLiveRegion="polite" style={[styles.banner, { borderColor: color }]}>
      {tone === 'busy' ? <ActivityIndicator color={color} /> : null}
      <Text style={[styles.body, { color, flex: 1 }]}>{t(`link.${link}`, { name })}</Text>
    </View>
  )
}

export const styles = StyleSheet.create({
  body: { fontSize: 16, lineHeight: 22 },
  heading: { fontSize: 13, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.5, marginTop: space.lg, marginBottom: space.sm },
  button: {
    minHeight: HIT,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center'
  },
  buttonText: { fontSize: 16, fontWeight: '600', textAlign: 'center' },
  card: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, padding: space.lg, gap: space.sm },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    borderWidth: 1,
    borderRadius: radius.md,
    padding: space.md,
    marginHorizontal: space.lg,
    marginTop: space.sm
  }
})
