import { createHash, randomBytes } from 'node:crypto'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import type { FundingAccountEligibility } from '@/types'
import { isAdminEmail } from '@/lib/admin-access'
import { sendNotificationEmail } from '@/lib/server/auth-delivery'
import { isFcmConfigured, sendPushNotification } from '@/lib/server/push-delivery'
import { resolveMargin } from '@/lib/server/profit-margins'
import {
  NotificationRecord,
  createNotification,
  deletePushToken,
  deleteSessionByToken,
  getNotificationsForUser,
  getLatestKycSubmissionByUserId,
  listCryptoDepositAddressesByUserId,
  getPushTokensByUserId,
  getSessionByToken,
  getSessionsForUser,
  getSecuritySettingsByUserId,
  getSystemUpgradeSettings,
  getTransactionsForUser,
  getUserByEmail,
  getUserById,
  getWalletByUserId as _getWalletByUserId,
  insertNotification,
  insertSession,
  maskDocumentNumber,
  sanitizeUser,
  SessionRecord,
  StoredUser,
  verifyPassword,
} from './data'

export const SESSION_COOKIE = 'mfp_session'
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30

export interface SessionPayload {
  user: ReturnType<typeof sanitizeUser>
  wallet: Awaited<ReturnType<typeof getWalletByUserId>>
  transactions: Awaited<ReturnType<typeof getTransactionsByUserId>>
  notifications: Awaited<ReturnType<typeof getNotificationsByUserId>>
  sessions: Array<Omit<Awaited<ReturnType<typeof getSessionsByUserId>>[number], 'token'> & { id: string }>
  securitySettings: Awaited<ReturnType<typeof getSecuritySettingsByUserId>>
  kycSubmission: Awaited<ReturnType<typeof getLatestKycSubmissionByUserId>>
  fundingAccountEligibility: FundingAccountEligibility
  cryptoDepositAddresses: Awaited<ReturnType<typeof listCryptoDepositAddressesByUserId>>
  currentSessionId: string | null
  /**
   * Transfer fee margin the server will actually charge.
   *
   * Sent to the client so the quote in the modal is computed from the same number the server
   * uses. Without it the client would fall back to the env default and could show a fee lower
   * than the one debited after an admin changes the margin.
   */
  transferFeeMarginNgn: number
}

/** Stable, non-secret identifier for session management UI. Never expose the bearer token. */
export function getPublicSessionId(token: string) {
  return createHash('sha256').update(token).digest('base64url')
}

async function getCookieStore() {
  return cookies()
}

export async function getSessionToken() {
  const cookieStore = await getCookieStore()
  return cookieStore.get(SESSION_COOKIE)?.value ?? null
}

export async function getWalletByUserId(userId: string) {
  return _getWalletByUserId(userId)
}

export async function getTransactionsByUserId(userId: string) {
  return getTransactionsForUser(userId)
}

export async function getNotificationsByUserId(userId: string) {
  return getNotificationsForUser(userId)
}

export async function getSessionsByUserId(userId: string) {
  return getSessionsForUser(userId)
}

export async function findUserByEmail(email: string): Promise<StoredUser | null> {
  return getUserByEmail(email)
}

export async function createSession(userId: string, metadata?: { userAgent?: string; ipAddress?: string }): Promise<SessionRecord> {
  const session: SessionRecord = {
    token: randomBytes(24).toString('hex'),
    userId,
    expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString(),
    createdAt: new Date().toISOString(),
    userAgent: metadata?.userAgent,
    ipAddress: metadata?.ipAddress,
  }
  await insertSession(session)

  const cookieStore = await getCookieStore()
  cookieStore.set(SESSION_COOKIE, session.token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  })

  return session
}

export async function destroySession() {
  const token = await getSessionToken()
  const cookieStore = await getCookieStore()
  cookieStore.delete(SESSION_COOKIE)

  if (!token) return

  await deleteSessionByToken(token)
}

export async function getCurrentUser() {
  const token = await getSessionToken()
  if (!token) return null

  const session = await getSessionByToken(token)
  if (!session) return null

  if (new Date(session.expiresAt).getTime() <= Date.now()) {
    await deleteSessionByToken(token)
    return null
  }

  const user = await getUserById(session.userId)
  if (!user || user.accountStatus !== 'active') {
    await deleteSessionByToken(token)
    return null
  }

  return user
}

export async function requireUser() {
  const user = await getCurrentUser()
  if (!user) {
    return null
  }

  if (!isAdminEmail(user.email) && !user.isAdmin && (await getSystemUpgradeSettings()).enabled) {
    return null
  }

  return user
}

export async function requireAdminUser() {
  const user = await requireUser()
  if (!user) return null

  return isAdminEmail(user.email) ? user : null
}

export async function buildSessionPayload(user: StoredUser): Promise<SessionPayload> {
  const currentSessionToken = await getSessionToken()
  const [wallet, transactions, notifications, sessions, securitySettings, kycSubmission, cryptoDepositAddresses, transferFeeMarginNgn] = await Promise.all([
    getWalletByUserId(user.id),
    getTransactionsByUserId(user.id),
    getNotificationsByUserId(user.id),
    getSessionsByUserId(user.id),
    getSecuritySettingsByUserId(user.id),
    getLatestKycSubmissionByUserId(user.id),
    listCryptoDepositAddressesByUserId(user.id),
    resolveMargin('transfer_out'),
  ])
  const safeKycSubmission = kycSubmission
    ? {
        ...kycSubmission,
        documentNumber: maskDocumentNumber(kycSubmission.documentType, kycSubmission.documentNumber),
      }
    : null
  const hasPermanentAccount = Boolean(wallet?.virtualAccounts.some(item => item.provider === 'flutterwave' && item.isPermanent))
  let fundingAccountEligibility: FundingAccountEligibility

  if (hasPermanentAccount) {
    fundingAccountEligibility = {
      eligible: false,
      reason: 'account_already_assigned',
      hasPermanentAccount: true,
      message: 'A permanent Flutterwave funding account is already assigned to this wallet.',
    }
  } else if (!kycSubmission) {
    fundingAccountEligibility = {
      eligible: false,
      reason: 'identity_required',
      hasPermanentAccount: false,
      message: 'Submit a BVN or NIN before creating a secondary Flutterwave funding account.',
    }
  } else if (kycSubmission.documentType !== 'bvn' && kycSubmission.documentType !== 'nin') {
    fundingAccountEligibility = {
      eligible: false,
      reason: 'unsupported_identity_type',
      hasPermanentAccount: false,
      message: 'Flutterwave funding accounts require a submitted BVN or NIN.',
    }
  } else if (kycSubmission.status !== 'rejected') {
    fundingAccountEligibility = {
      eligible: true,
      reason: 'ready',
      identityType: kycSubmission.documentType,
      hasPermanentAccount: false,
      message: `Your submitted ${kycSubmission.documentType.toUpperCase()} can be used to create a secondary Flutterwave funding account while review continues.`,
    }
  } else {
    fundingAccountEligibility = {
      eligible: false,
      reason: 'identity_rejected',
      identityType: kycSubmission.documentType === 'bvn' || kycSubmission.documentType === 'nin' ? kycSubmission.documentType : undefined,
      hasPermanentAccount: false,
      message: `${kycSubmission.documentType.toUpperCase()} was rejected. Submit a valid BVN or NIN to create a Flutterwave funding account.`,
    }
  }

  return {
    user: sanitizeUser(user),
    wallet,
    transactions,
    notifications,
    sessions: sessions.map(({ token, ...session }) => ({ ...session, id: getPublicSessionId(token) })),
    // 2FA is not implemented in the sign-in flow. Never report legacy preference data as active.
    securitySettings: securitySettings ? { ...securitySettings, twoFactorEnabled: false } : null,
    kycSubmission: safeKycSubmission,
    fundingAccountEligibility,
    cryptoDepositAddresses,
    currentSessionId: currentSessionToken ? getPublicSessionId(currentSessionToken) : null,
    transferFeeMarginNgn,
  }
}

export async function loginUser(email: string, password: string, metadata?: { userAgent?: string; ipAddress?: string }) {
  const user = await findUserByEmail(email)
  if (!user || !verifyPassword(user, password)) {
    throw new Error('Invalid email or password.')
  }

  if (user.accountStatus === 'pending_verification') {
    throw new Error('Verify your email address before signing in.')
  }

  if (user.accountStatus === 'deactivated') {
    throw new Error('This account has been deactivated. Contact support or an administrator to reactivate it.')
  }

  await createSession(user.id, metadata)
  return buildSessionPayload(user)
}

/**
 * Record a notification, and optionally email and/or push it.
 *
 * Pass `{ email: true, push: true }` for events the user needs to learn about without opening the
 * app -- money arriving, chiefly. Delivery is fire-and-forget: a notification is a record of
 * something that already happened, so a failing mail or push provider must never fail or delay the
 * caller that just credited a wallet.
 */
export async function appendNotification(
  userId: string,
  notification: NotificationRecord,
  options?: { email?: boolean; push?: boolean }
) {
  await insertNotification(notification)

  if (options?.email) {
    void (async () => {
      const user = await getUserById(userId)
      if (!user?.email) return
      const attempt = await sendNotificationEmail({
        email: user.email,
        title: notification.title,
        message: notification.message,
      })
      if (!attempt.delivered) {
        console.warn(`[notifications] email delivery failed for user=${userId}: ${attempt.error ?? 'unknown error'}`)
      }
    })().catch(error => {
      console.warn(`[notifications] email delivery threw for user=${userId}:`, error instanceof Error ? error.message : error)
    })
  }

  if (options?.push) {
    void (async () => {
      if (!isFcmConfigured()) return

      const tokens = await getPushTokensByUserId(userId)
      if (tokens.length === 0) return

      const attempts = await Promise.all(tokens.map(record => sendPushNotification({
        token: record.token,
        title: notification.title,
        message: notification.message,
        data: { notificationId: notification.id, type: notification.type },
      })))

      for (const attempt of attempts) {
        if (attempt.delivered) continue

        console.warn(`[notifications] push delivery failed for user=${userId}: ${attempt.error ?? 'unknown error'}`)

        // Prune tokens FCM has permanently rejected so they stop being retried on every event.
        if (attempt.tokenInvalid) {
          await deletePushToken(userId, attempt.token).catch(() => undefined)
        }
      }
    })().catch(error => {
      console.warn(`[notifications] push delivery threw for user=${userId}:`, error instanceof Error ? error.message : error)
    })
  }
}

export { createNotification }

export function unauthorized() {
  return NextResponse.json({ error: 'Unauthorized', success: false }, { status: 401 })
}
