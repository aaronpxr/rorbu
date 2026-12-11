import * as Notifications from 'expo-notifications'
import { AndroidImportance } from 'expo-notifications'
import { AppState, Platform } from 'react-native'
import { router } from 'expo-router'
import i18n from './i18n'
import { bus } from './companion/session'
import { approvalToAnnounce } from './companion/notify'

/**
 * Local notifications for agent approvals.
 *
 * There is no push server (Rorbu has no cloud by design), so this only works
 * while the app still holds the event stream: on Android for as long as the
 * process lives in the background; on iOS for the short time before the app
 * is suspended (seconds to a few minutes). See README "Benachrichtigungen".
 *
 * The notification opens the Agent tab; it has no "Approve" action on
 * purpose. Approving lets the agent run a command on the computer, and that
 * should happen with the full command on screen, not from a lock-screen
 * button.
 */

const announced = new Set<string>()
const CHANNEL = 'agent-approvals'

export async function initNotifications(): Promise<void> {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false
    })
  })
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(CHANNEL, {
      name: i18n.t('notify.channel'),
      importance: AndroidImportance.HIGH
    })
  }
  Notifications.addNotificationResponseReceivedListener(() => {
    router.push('/agent')
  })
  bus.subscribe((event) => {
    if (event.type !== 'agent' && event.type !== 'hello') return
    const approval = approvalToAnnounce(event.agent, AppState.currentState === 'active', announced)
    if (!approval) return
    announced.add(approval.id)
    void Notifications.scheduleNotificationAsync({
      content: {
        title: i18n.t('notify.approvalTitle'),
        body: approval.summary,
        data: { approvalId: approval.id }
      },
      trigger: Platform.OS === 'android' ? { channelId: CHANNEL } : null
    })
  })
}

/** Asked when the user pairs, not at first launch: the reason is obvious then. */
export async function askForNotificationPermission(): Promise<void> {
  const current = await Notifications.getPermissionsAsync()
  if (current.granted || !current.canAskAgain) return
  await Notifications.requestPermissionsAsync()
}
