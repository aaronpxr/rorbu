import { useMemo, useState } from 'react'
import { Alert, Pressable, RefreshControl, SectionList, StyleSheet, Text, View } from 'react-native'
import { router } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { client, resync } from '../../companion/session'
import { useCompanion } from '../../state/companion'
import { deleteLocalChat, newLocalChat, useLocalChats } from '../../state/localChats'
import { Body, Button, LinkBanner } from '../../ui/components'
import { HIT, space, useTheme } from '../../ui/theme'

interface Row {
  id: string
  title: string
  subtitle: string
  updatedAt: number
  local: boolean
}

export default function ChatList() {
  const { t, i18n } = useTranslation()
  const { c } = useTheme()
  const desktop = useCompanion((s) => s.desktop)
  const link = useCompanion((s) => s.link)
  const remote = useCompanion((s) => s.data.chats)
  const local = useLocalChats((s) => s.chats)
  const [refreshing, setRefreshing] = useState(false)
  const [creating, setCreating] = useState(false)

  const sections = useMemo(() => {
    const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'short', timeStyle: 'short' })
    const out: { title: string; data: Row[] }[] = []
    if (desktop) {
      out.push({
        title: t('chats.desktopSection', { name: desktop.name }),
        data: remote.map((chat) => ({
          id: chat.id,
          title: chat.title || t('chats.untitled'),
          subtitle: `${date.format(chat.updatedAt)} · ${t('chats.messages', { count: chat.messageCount })}`,
          updatedAt: chat.updatedAt,
          local: false
        }))
      })
    }
    const localRows = Object.values(local)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((chat) => ({
        id: chat.id,
        title: chat.title || t('chats.untitled'),
        subtitle: `${date.format(chat.updatedAt)} · ${t('chats.messages', { count: chat.messages.length })}`,
        updatedAt: chat.updatedAt,
        local: true
      }))
    if (localRows.length > 0 || !desktop) out.push({ title: t('chats.deviceSection'), data: localRows })
    return out
  }, [desktop, remote, local, t, i18n.language])

  const newDesktopChat = async () => {
    setCreating(true)
    try {
      const chat = await client.createChat({})
      router.push({ pathname: '/chat/[id]', params: { id: chat.id } })
    } catch (e) {
      Alert.alert(t('common.error', { message: e instanceof Error ? e.message : String(e) }))
    } finally {
      setCreating(false)
    }
  }

  const confirmDelete = (row: Row) => {
    Alert.alert(t('chats.deleteTitle'), row.local ? undefined : t('chats.deleteBody'), [
      { text: t('common.cancel'), style: 'cancel' },
      {
        text: t('common.delete'),
        style: 'destructive',
        onPress: () => {
          if (row.local) deleteLocalChat(row.id)
          else client.deleteChat(row.id).catch((e: unknown) => Alert.alert(t('common.error', { message: String(e) })))
        }
      }
    ])
  }

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <LinkBanner />
      <SectionList
        sections={sections}
        keyExtractor={(row) => row.id}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: space.xl }}
        refreshControl={
          desktop ? (
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true)
                void resync().finally(() => setRefreshing(false))
              }}
            />
          ) : undefined
        }
        ListHeaderComponent={
          <View style={styles.actions}>
            {!desktop ? <Body muted>{t('chats.notPaired')}</Body> : null}
            {!desktop ? <Button title={t('chats.connect')} onPress={() => router.push('/pair')} /> : null}
            {desktop ? (
              <Button title={t('chats.newDesktop')} onPress={() => void newDesktopChat()} busy={creating} disabled={link !== 'open'} />
            ) : null}
            <Button
              kind="secondary"
              title={t('chats.newDevice')}
              onPress={() => router.push({ pathname: '/chat/[id]', params: { id: newLocalChat() } })}
            />
          </View>
        }
        renderSectionHeader={({ section }) => (
          <Text accessibilityRole="header" style={[styles.section, { color: c.textMuted, backgroundColor: c.bg }]}>
            {section.title}
          </Text>
        )}
        renderSectionFooter={({ section }) =>
          section.data.length === 0 ? (
            <View style={{ paddingHorizontal: space.lg }}>
              <Body muted>{t('chats.empty')}</Body>
            </View>
          ) : null
        }
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityHint={item.subtitle}
            onPress={() => router.push({ pathname: '/chat/[id]', params: { id: item.id } })}
            onLongPress={() => confirmDelete(item)}
            // Long press is invisible to VoiceOver/TalkBack users; the same
            // action is offered in the rotor / actions menu.
            accessibilityActions={[{ name: 'delete', label: t('common.delete') }]}
            onAccessibilityAction={(e) => {
              if (e.nativeEvent.actionName === 'delete') confirmDelete(item)
            }}
            style={({ pressed }) => [styles.row, { backgroundColor: pressed ? c.surfaceAlt : c.surface, borderColor: c.border }]}
          >
            <Text numberOfLines={2} style={[styles.title, { color: c.text }]}>
              {item.title}
            </Text>
            <Text style={[styles.subtitle, { color: c.textMuted }]}>{item.subtitle}</Text>
          </Pressable>
        )}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  actions: { padding: space.lg, gap: space.sm },
  section: { fontSize: 13, fontWeight: '600', textTransform: 'uppercase', paddingHorizontal: space.lg, paddingVertical: space.sm },
  row: { minHeight: HIT + 16, paddingHorizontal: space.lg, paddingVertical: space.md, borderBottomWidth: StyleSheet.hairlineWidth, justifyContent: 'center' },
  title: { fontSize: 17, fontWeight: '500' },
  subtitle: { fontSize: 14, marginTop: 2 }
})
