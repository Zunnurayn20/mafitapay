import { NextResponse } from 'next/server'
import { createNotification, requireAdminUser, unauthorized } from '@/lib/server/auth'
import { deletePushToken, getPushTokensByUserId, insertAuditLog, insertNotification, listRecentNotifications, listUsers } from '@/lib/server/data'
import { sendNotificationEmail } from '@/lib/server/auth-delivery'
import { isFcmConfigured, sendPushNotification } from '@/lib/server/push-delivery'

export async function GET(req: Request) {
  const user = await requireAdminUser()
  if (!user) return unauthorized()

  const url = new URL(req.url)
  const limitParam = Number(url.searchParams.get('limit') ?? '80')
  const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(200, limitParam)) : 80
  const read = (url.searchParams.get('read') ?? 'ALL').trim().toUpperCase()

  let notifications = await listRecentNotifications(limit)
  if (read === 'READ') notifications = notifications.filter(item => item.read)
  if (read === 'UNREAD') notifications = notifications.filter(item => !item.read)

  return NextResponse.json({ data: notifications, success: true })
}

export async function POST(req: Request) {
  const admin = await requireAdminUser()
  if (!admin) return unauthorized()

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.', success: false }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Enter an announcement title and message.', success: false }, { status: 400 })
  }

  const input = body as Record<string, unknown>
  const title = typeof input.title === 'string' ? input.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : ''
  const message = typeof input.message === 'string' ? input.message.trim() : ''
  if (title.length < 3 || title.length > 80) {
    return NextResponse.json({ error: 'Title must be between 3 and 80 characters.', success: false }, { status: 400 })
  }
  if (message.length < 5 || message.length > 500) {
    return NextResponse.json({ error: 'Message must be between 5 and 500 characters.', success: false }, { status: 400 })
  }

  const users = (await listUsers()).filter(user => user.accountStatus === 'active')
  const pushConfigured = isFcmConfigured()
  const totals = {
    activeUsers: users.length,
    inAppSaved: 0,
    inAppFailed: 0,
    emailDelivered: 0,
    emailFailed: 0,
    pushDelivered: 0,
    pushFailed: 0,
    pushNoDevice: 0,
    pushFailureReasons: {} as Record<string, number>,
  }

  for (let start = 0; start < users.length; start += 8) {
    const batch = users.slice(start, start + 8)
    const results = await Promise.all(batch.map(user => deliverAnnouncement(user, title, message)))
    for (const result of results) {
      if (result.inAppSaved) totals.inAppSaved += 1
      else totals.inAppFailed += 1
      if (result.emailDelivered) totals.emailDelivered += 1
      else totals.emailFailed += 1
      if (result.pushDelivered) totals.pushDelivered += 1
      else if (result.pushFailed) totals.pushFailed += 1
      else totals.pushNoDevice += 1
      for (const code of result.pushFailureCodes) {
        totals.pushFailureReasons[code] = (totals.pushFailureReasons[code] ?? 0) + 1
      }
    }
  }

  console.info('[announcements] delivery summary', JSON.stringify({
    activeUsers: totals.activeUsers,
    emailDelivered: totals.emailDelivered,
    emailFailed: totals.emailFailed,
    pushDelivered: totals.pushDelivered,
    pushFailed: totals.pushFailed,
    pushNoDevice: totals.pushNoDevice,
    pushFailureReasons: totals.pushFailureReasons,
  }))

  try {
    await insertAuditLog({
      actorUserId: admin.id,
      action: 'admin.announcement.sent',
      entityType: 'announcement',
      entityId: `announcement_${Date.now()}`,
      metadata: { title, messageLength: message.length, ...totals, pushConfigured },
    })
  } catch (error) {
    console.warn('[announcements] audit log insert failed:', error instanceof Error ? error.message : error)
  }

  return NextResponse.json({ data: { ...totals, pushConfigured }, success: true }, { headers: { 'Cache-Control': 'no-store' } })
}

async function deliverAnnouncement(user: Awaited<ReturnType<typeof listUsers>>[number], title: string, message: string) {
  const notification = createNotification({ userId: user.id, title, message, type: 'info' })
  let inAppSaved = false
  try {
    await insertNotification(notification)
    inAppSaved = true
  } catch (error) {
    console.warn(`[announcements] in-app insert failed for user=${user.id}:`, error instanceof Error ? error.message : error)
  }

  const [email, tokens] = await Promise.all([
    user.email
      ? sendNotificationEmail({ email: user.email, title, message }).catch(error => ({ delivered: false, error: error instanceof Error ? error.message : 'Email delivery failed.' }))
      : Promise.resolve({ delivered: false, error: 'No email address is available.' }),
    getPushTokensByUserId(user.id).catch(error => {
      console.warn(`[announcements] token lookup failed for user=${user.id}:`, error instanceof Error ? error.message : error)
      return null
    }),
  ])

  if (tokens === null) {
    return { inAppSaved, emailDelivered: email.delivered, pushDelivered: false, pushFailed: true, pushFailureCodes: ['PUSH_TOKEN_LOOKUP_FAILED'] }
  }
  if (tokens.length === 0) return { inAppSaved, emailDelivered: email.delivered, pushDelivered: false, pushFailed: false, pushFailureCodes: [] as string[] }

  const attempts = await Promise.all(tokens.map(token => sendPushNotification({
    token: token.token,
    title,
    message,
    data: { notificationId: notification.id, type: notification.type },
  })))
  await Promise.all(attempts.filter(attempt => attempt.tokenInvalid).map(attempt =>
    deletePushToken(user.id, attempt.token).catch(() => undefined)
  ))

  const pushDelivered = attempts.some(attempt => attempt.delivered)
  const pushFailureCodes = attempts.filter(attempt => !attempt.delivered).map(attempt => attempt.failureCode || 'FCM_UNKNOWN_ERROR')
  return {
    inAppSaved,
    emailDelivered: email.delivered,
    pushDelivered,
    pushFailed: !pushDelivered,
    pushFailureCodes: pushDelivered ? [] : pushFailureCodes,
  }
}
