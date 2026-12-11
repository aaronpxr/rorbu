import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, FlatList, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { Stack, useLocalSearchParams } from 'expo-router'
import * as ImagePicker from 'expo-image-picker'
import { Ionicons } from '@expo/vector-icons'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { useTranslation } from 'react-i18next'
import { COMPANION_MAX_BODY_BYTES, type CompanionMessage } from '@shared/companion'
import { bus, client, openChat } from '../../companion/session'
import { addOwnMessage } from '../../companion/reducer'
import { llamaBackend } from '../../inference/llama'
import { RemoteRorbuBackend } from '../../inference/remote'
import type { ChatEvent, InferenceBackend, LocalAttachment } from '../../inference/types'
import { updateData, useCompanion } from '../../state/companion'
import { LOCAL_PREFIX, updateLocalChat, useLocalChats } from '../../state/localChats'
import { useLocalModels } from '../../inference/models'
import { Body, LinkBanner } from '../../ui/components'
import { Markdown } from '../../ui/Markdown'
import { HIT, INPUT_FONT, radius, space, useTheme } from '../../ui/theme'

const EMPTY: CompanionMessage[] = []

const remoteBackend = new RemoteRorbuBackend(client, bus, () => {
  const { models } = useCompanion.getState()
  const loaded = models?.models.find((m) => m.id === models.loadedId)
  return { vision: loaded?.vision ?? false, persistentChats: true }
})

export default function ChatScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const isLocal = id.startsWith(LOCAL_PREFIX)
  const { t } = useTranslation()
  const { c } = useTheme()
  const insets = useSafeAreaInsets()

  const remoteChat = useCompanion((s) => (isLocal ? undefined : s.data.open[id]))
  const remoteSummary = useCompanion((s) => (isLocal ? undefined : s.data.chats.find((x) => x.id === id)))
  const remoteStreaming = useCompanion((s) => (isLocal ? undefined : s.data.streaming[id]))
  const link = useCompanion((s) => s.link)
  const localChat = useLocalChats((s) => (isLocal ? s.chats[id] : undefined))
  const localModelLoaded = useLocalModels((s) => s.loadedId !== null)

  const messages = (isLocal ? localChat?.messages : remoteChat?.messages) ?? EMPTY
  const title = (isLocal ? localChat?.title : remoteSummary?.title) || t('chats.untitled')

  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<LocalAttachment[]>([])
  const [running, setRunning] = useState(false)
  const abort = useRef<AbortController | null>(null)

  const backend: InferenceBackend = isLocal ? llamaBackend : remoteBackend
  const busy = running || (!isLocal && remoteStreaming !== undefined) || (isLocal && localChat?.streamingId != null)
  const canSend = !busy && text.trim() !== '' && (isLocal ? localModelLoaded : link === 'open')

  useEffect(() => {
    if (!isLocal) openChat(id).catch((e: unknown) => console.warn('chat not loaded', e))
  }, [id, isLocal])

  // The list is inverted (newest at the bottom, keyboard-friendly), so the data is reversed.
  const data = useMemo(() => [...messages].reverse(), [messages])

  const pickImage = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.85, allowsMultipleSelection: false })
    if (result.canceled) return
    const asset = result.assets[0]
    const file: LocalAttachment = {
      uri: asset.uri,
      name: asset.fileName ?? `image-${Date.now()}.jpg`,
      mimeType: asset.mimeType ?? 'image/jpeg',
      sizeBytes: asset.fileSize ?? 0
    }
    if (file.sizeBytes > COMPANION_MAX_BODY_BYTES) {
      Alert.alert(t('chat.tooLarge', { name: file.name }))
      return
    }
    setAttachments((list) => [...list, file])
  }

  const applyLocal = useCallback(
    (event: ChatEvent, state: { messageId: string | null }) => {
      switch (event.type) {
        case 'start':
          state.messageId = event.messageId
          updateLocalChat(id, (chat) => ({
            ...chat,
            streamingId: event.messageId,
            messages: [...chat.messages, { id: event.messageId, role: 'assistant', content: '', createdAt: Date.now() }]
          }))
          break
        case 'content':
        case 'reasoning': {
          const target = state.messageId
          updateLocalChat(id, (chat) => ({
            ...chat,
            messages: chat.messages.map((m) =>
              m.id !== target ? m : event.type === 'content' ? { ...m, content: m.content + event.delta } : { ...m, reasoning: (m.reasoning ?? '') + event.delta }
            )
          }))
          break
        }
        case 'done':
        case 'error': {
          const target = state.messageId
          updateLocalChat(
            id,
            (chat) => ({
              ...chat,
              streamingId: null,
              updatedAt: Date.now(),
              messages: chat.messages.map((m) =>
                m.id !== target ? m : event.type === 'error' ? { ...m, error: event.message } : { ...m, finishReason: event.finishReason }
              )
            }),
            true
          )
          break
        }
      }
    },
    [id]
  )

  const send = async () => {
    const body = text.trim()
    if (!body) return
    const files = attachments
    setText('')
    setAttachments([])
    setRunning(true)
    const controller = new AbortController()
    abort.current = controller

    const history = messages
      .filter((m) => !m.error && m.content !== '')
      .map((m) => ({ role: m.role, content: m.content }))
    if (isLocal) {
      updateLocalChat(id, (chat) => ({
        ...chat,
        title: chat.title || body.slice(0, 60),
        updatedAt: Date.now(),
        messages: [...chat.messages, { id: `u-${Date.now().toString(36)}`, role: 'user', content: body, createdAt: Date.now() }]
      }))
    }

    const state = { messageId: null as string | null }
    try {
      for await (const event of backend.chat({ chatId: id, text: body, history, attachments: files }, controller.signal)) {
        if (isLocal) {
          applyLocal(event, state)
          continue
        }
        // Remote: the text itself reaches the store through the event
        // stream; here only the user's own message needs adding, since the
        // contract announces assistant messages but not user messages.
        if (event.type === 'start' && event.userMessageId) {
          const userId = event.userMessageId
          updateData((data) =>
            addOwnMessage(data, id, {
              id: userId,
              role: 'user',
              content: body,
              createdAt: Date.now(),
              attachments: files.length ? files.map((f, i) => ({ id: `${userId}-${i}`, name: f.name, kind: 'image', sizeBytes: f.sizeBytes })) : undefined
            })
          )
        }
        if (event.type === 'error') Alert.alert(t('common.error', { message: event.message }))
      }
    } finally {
      abort.current = null
      setRunning(false)
    }
  }

  const stop = () => {
    if (abort.current) abort.current.abort()
    // A generation started elsewhere (on the desktop, or before the app was
    // reopened) has no local controller; ask the desktop directly.
    else if (!isLocal) client.stop(id).catch(() => undefined)
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: c.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={90}>
      <Stack.Screen options={{ title }} />
      {!isLocal ? <LinkBanner /> : null}
      {isLocal && !localModelLoaded ? (
        <View style={{ padding: space.lg }}>
          <Body muted>{t('chat.noLocalModel')}</Body>
        </View>
      ) : null}
      <FlatList
        inverted
        data={data}
        keyExtractor={(m) => m.id}
        contentContainerStyle={{ padding: space.lg, gap: space.md }}
        keyboardDismissMode="interactive"
        renderItem={({ item }) => <MessageView message={item} />}
      />
      <View style={[styles.composer, { borderColor: c.border, backgroundColor: c.surface, paddingBottom: Math.max(insets.bottom, space.sm) }]}>
        {attachments.length > 0 ? (
          <View style={styles.chips}>
            {attachments.map((a, i) => (
              <Pressable
                key={a.uri}
                accessibilityRole="button"
                accessibilityLabel={t('chat.removeAttachment', { name: a.name })}
                onPress={() => setAttachments((list) => list.filter((_, j) => j !== i))}
                style={[styles.chip, { backgroundColor: c.surfaceAlt }]}
              >
                <Ionicons name="image-outline" size={16} color={c.text} />
                <Text numberOfLines={1} style={{ color: c.text, maxWidth: 160 }}>
                  {a.name}
                </Text>
                <Ionicons name="close" size={16} color={c.textMuted} />
              </Pressable>
            ))}
          </View>
        ) : null}
        <View style={styles.inputRow}>
          {!isLocal && backend.capabilities().vision ? (
            <IconButton icon="image-outline" label={t('chat.attach')} onPress={() => void pickImage()} disabled={busy} />
          ) : null}
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder={t('chat.placeholder')}
            placeholderTextColor={c.textMuted}
            multiline
            accessibilityLabel={t('chat.placeholder')}
            style={[styles.input, { color: c.text, backgroundColor: c.surfaceAlt }]}
          />
          {busy ? (
            <IconButton icon="stop-circle" label={t('chat.stop')} onPress={stop} />
          ) : (
            <IconButton icon="arrow-up-circle" label={t('chat.send')} onPress={() => void send()} disabled={!canSend} />
          )}
        </View>
      </View>
    </KeyboardAvoidingView>
  )
}

function IconButton({ icon, label, onPress, disabled }: { icon: keyof typeof Ionicons.glyphMap; label: string; onPress: () => void; disabled?: boolean }) {
  const { c } = useTheme()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={styles.iconButton}
    >
      <Ionicons name={icon} size={32} color={disabled ? c.border : c.accent} />
    </Pressable>
  )
}

function MessageView({ message }: { message: CompanionMessage }) {
  const { t } = useTranslation()
  const { c } = useTheme()
  const [showReasoning, setShowReasoning] = useState(false)
  const mine = message.role === 'user'
  return (
    <View
      accessibilityLabel={mine ? t('chat.you') : t('chat.assistant')}
      style={[styles.message, mine ? { alignSelf: 'flex-end', backgroundColor: c.userBubble } : { alignSelf: 'stretch' }]}
    >
      {message.reasoning ? (
        <Pressable accessibilityRole="button" onPress={() => setShowReasoning((v) => !v)} style={{ minHeight: HIT, justifyContent: 'center' }}>
          <Text style={{ color: c.textMuted, fontSize: 15 }}>
            {showReasoning ? '▾' : '▸'} {t('chat.reasoning')}
          </Text>
          {showReasoning ? <Text style={{ color: c.textMuted, fontSize: 15, lineHeight: 21 }}>{message.reasoning}</Text> : null}
        </Pressable>
      ) : null}
      {mine ? <Text style={{ color: c.text, fontSize: 16, lineHeight: 23 }}>{message.content}</Text> : <Markdown source={message.content} />}
      {message.attachments?.map((a) => (
        <Text key={a.id} style={{ color: c.textMuted, fontSize: 14 }}>
          📎 {a.name}
        </Text>
      ))}
      {message.error ? <Text style={{ color: c.danger, fontSize: 15 }}>{message.error}</Text> : null}
    </View>
  )
}

const styles = StyleSheet.create({
  composer: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: space.sm, paddingTop: space.sm, gap: space.sm },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: space.xs },
  input: {
    flex: 1,
    fontSize: INPUT_FONT,
    minHeight: HIT,
    maxHeight: 160,
    borderRadius: radius.lg,
    paddingHorizontal: space.md,
    paddingTop: 12,
    paddingBottom: 12
  },
  iconButton: { width: HIT, height: HIT, alignItems: 'center', justifyContent: 'center' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  chip: { flexDirection: 'row', alignItems: 'center', gap: space.xs, minHeight: HIT, paddingHorizontal: space.md, borderRadius: radius.lg },
  message: { maxWidth: '100%', borderRadius: radius.lg, padding: space.md, gap: space.sm }
})
