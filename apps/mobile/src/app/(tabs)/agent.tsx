import { useState } from 'react'
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { client } from '../../companion/session'
import { useCompanion } from '../../state/companion'
import { Body, Button, Card, Heading, LinkBanner } from '../../ui/components'
import { radius, space, useTheme } from '../../ui/theme'

export default function AgentScreen() {
  const { t, i18n } = useTranslation()
  const { c } = useTheme()
  const desktop = useCompanion((s) => s.desktop)
  const agent = useCompanion((s) => s.data.agent)
  const link = useCompanion((s) => s.link)
  const [answering, setAnswering] = useState<'approve' | 'reject' | null>(null)

  if (!desktop || !desktop.scopes.includes('agent')) {
    return (
      <View style={[styles.content, { flex: 1, backgroundColor: c.bg }]}>
        <Body muted>{desktop ? t('agent.noScope') : t('chats.notPaired')}</Body>
      </View>
    )
  }

  const answer = async (approve: boolean) => {
    const approval = agent?.approval
    if (!approval) return
    setAnswering(approve ? 'approve' : 'reject')
    try {
      await client.answerApproval({ id: approval.id, approve })
    } catch (e) {
      Alert.alert(t('common.error', { message: e instanceof Error ? e.message : String(e) }))
    } finally {
      setAnswering(null)
    }
  }

  // `progress` is 0–100 (see the contract), clamped in case a run overshoots.
  const progress = Math.min(100, Math.max(0, agent?.progress ?? 0))
  const percent = new Intl.NumberFormat(i18n.language, { style: 'percent' }).format(progress / 100)

  return (
    <ScrollView style={{ backgroundColor: c.bg }} contentContainerStyle={styles.content} contentInsetAdjustmentBehavior="automatic">
      <LinkBanner />
      {!agent || agent.status === 'idle' ? (
        <Body muted>{t('agent.idle')}</Body>
      ) : (
        <Card>
          <Text accessibilityRole="header" style={[styles.status, { color: c.text }]}>
            {t(`agent.status.${agent.status}`)}
          </Text>
          {agent.task ? <Body>{agent.task}</Body> : null}
          {agent.projectName ? <Body muted>{t('agent.project', { name: agent.projectName })}</Body> : null}
          <View
            accessibilityRole="progressbar"
            accessibilityValue={{ min: 0, max: 100, now: Math.round(progress) }}
            style={[styles.track, { backgroundColor: c.surfaceAlt }]}
          >
            <View style={[styles.bar, { backgroundColor: c.accent, width: `${progress}%` }]} />
          </View>
          <Body muted>{t('agent.progress', { percent })}</Body>
        </Card>
      )}

      {agent?.approval ? (
        <>
          <Heading>{t('agent.approvalTitle')}</Heading>
          <Card style={{ borderColor: c.warning, borderWidth: 1 }}>
            <Text style={[styles.kind, { color: c.warning }]}>{t(`agent.kind.${agent.approval.kind}`)}</Text>
            <Body>{agent.approval.summary}</Body>
            {/* The full command or diff, so the decision is made on what will actually run. */}
            <ScrollView horizontal style={[styles.detail, { backgroundColor: c.codeBg }]} contentContainerStyle={{ padding: space.md }}>
              <Text selectable style={{ color: c.text, fontFamily: 'Menlo', fontSize: 14, lineHeight: 20 }}>
                {agent.approval.detail}
              </Text>
            </ScrollView>
            <View style={styles.buttons}>
              <Button
                kind="danger"
                title={t('agent.reject')}
                onPress={() => void answer(false)}
                busy={answering === 'reject'}
                disabled={answering !== null || link !== 'open'}
                style={{ flex: 1 }}
              />
              <Button
                title={t('agent.approve')}
                onPress={() => void answer(true)}
                busy={answering === 'approve'}
                disabled={answering !== null || link !== 'open'}
                style={{ flex: 1 }}
              />
            </View>
          </Card>
        </>
      ) : null}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  content: { padding: space.lg, gap: space.md },
  status: { fontSize: 20, fontWeight: '700' },
  kind: { fontSize: 15, fontWeight: '600' },
  track: { height: 8, borderRadius: 4, overflow: 'hidden' },
  bar: { height: 8 },
  detail: { borderRadius: radius.sm, maxHeight: 320 },
  buttons: { flexDirection: 'row', gap: space.sm, marginTop: space.sm }
})
