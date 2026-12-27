import { randomBytes } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { NextResponse } from 'next/server'
import { isAdminEmail } from '@/lib/admin-access'
import { sanitizeErrorForLogs } from '@/lib/utils'
import { normalizePhone } from '@/lib/auth/validation'
import { createSession } from '@/lib/server/auth'
import {
  activateUserAccount,
  clearAuthRateLimitAttempts,
  consumeAuthRateLimitAttempt,
  createUser,
  getUserByEmail,
  getSystemUpgradeSettings,
} from '@/lib/server/data'

export const runtime = 'nodejs'

const googleJwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'))
const nonceCookieName = 'mfp_google_auth_nonce'
const nonceCookiePath = '/api/auth/google/native'

function normalizeEmail(value: unknown) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function getRequestIpAddress(req: Request) {
  return (req.headers.get('x-forwarded-for') ?? '').split(',').at(-1)?.trim()
    || req.headers.get('x-real-ip')?.trim()
    || ''
}

function tooManyRequests(retryAfterSeconds: number) {
  return NextResponse.json({ error: 'Too many sign-in or registration attempts. Try again shortly.', success: false }, {
    status: 429,
    headers: { 'Retry-After': String(retryAfterSeconds) },
  })
}

function clearNonceCookie(response: NextResponse) {
  response.cookies.set(nonceCookieName, '', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: nonceCookiePath,
    maxAge: 0,
  })
  return response
}

export async function GET() {
  const clientId = process.env.GOOGLE_OAUTH_WEB_CLIENT_ID?.trim()
  if (!clientId) {
    return NextResponse.json({ error: 'Native Google sign-in is not configured yet.', success: false }, { status: 503 })
  }

  const nonce = randomBytes(32).toString('base64url')
  const response = NextResponse.json({ data: { clientId, nonce }, success: true })
  response.cookies.set(nonceCookieName, nonce, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: nonceCookiePath,
    maxAge: 300,
  })
  return response
}

export async function POST(req: Request) {
  const clientId = process.env.GOOGLE_OAUTH_WEB_CLIENT_ID?.trim()
  if (!clientId) {
    return NextResponse.json({ error: 'Native Google sign-in is not configured yet.', success: false }, { status: 503 })
  }

  try {
    const body = await req.json()
    const intent = body.intent === 'register' ? 'register' : body.intent === 'login' ? 'login' : null
    const idToken = typeof body.idToken === 'string' ? body.idToken.trim() : ''
    const requestedNonce = typeof body.nonce === 'string' ? body.nonce.trim() : ''
    const cookieNonce = (req.headers.get('cookie') ?? '').split(';').map(value => value.trim())
      .find(value => value.startsWith(`${nonceCookieName}=`))?.slice(nonceCookieName.length + 1) ?? ''
    if (!intent || !idToken || idToken.length > 12_000 || !requestedNonce || requestedNonce !== cookieNonce) {
      return clearNonceCookie(NextResponse.json({ error: 'Google sign-in expired. Please try again.', success: false }, { status: 400 }))
    }

    const ipAddress = getRequestIpAddress(req)
    if (ipAddress) {
      const ipLimit = await consumeAuthRateLimitAttempt({
        action: 'privy_auth',
        scopes: [`ip:${ipAddress}`],
        limit: 30,
        windowMinutes: 15,
      })
      if (!ipLimit.allowed) return clearNonceCookie(tooManyRequests(ipLimit.retryAfterSeconds))
    }

    const { payload } = await jwtVerify(idToken, googleJwks, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: clientId,
      algorithms: ['RS256'],
      maxTokenAge: '10 minutes',
    })
    const email = normalizeEmail(payload.email)
    const googleNonce = typeof payload.nonce === 'string' ? payload.nonce : ''
    if (!email || (payload.email_verified !== true && payload.email_verified !== 'true') || googleNonce !== cookieNonce) {
      return clearNonceCookie(NextResponse.json({ error: 'Google could not verify this sign-in. Please try again.', success: false }, { status: 403 }))
    }

    const emailLimit = await consumeAuthRateLimitAttempt({
      action: 'privy_auth',
      scopes: [`email:${email}`],
      limit: 20,
      windowMinutes: 15,
    })
    if (!emailLimit.allowed) return clearNonceCookie(tooManyRequests(emailLimit.retryAfterSeconds))

    let user = await getUserByEmail(email)
    const upgradeSettings = await getSystemUpgradeSettings()
    if (upgradeSettings.enabled && !isAdminEmail(email) && !user?.isAdmin) {
      return clearNonceCookie(NextResponse.json({ error: 'System upgrade in progress. Customer access is temporarily paused.', success: false }, { status: 503 }))
    }

    if (!user && intent === 'register') {
      const profile = body.profile && typeof body.profile === 'object' ? body.profile : {}
      const requestedEmail = normalizeEmail(profile.email)
      const nameFromProfile = typeof profile.name === 'string' ? profile.name.trim() : ''
      const googleName = typeof payload.name === 'string' ? payload.name.trim() : ''
      const name = nameFromProfile || googleName
      const phone = typeof profile.phone === 'string' ? normalizePhone(profile.phone) : ''
      const referralCode = typeof profile.referralCode === 'string' ? profile.referralCode.trim().toUpperCase() : ''
      if (requestedEmail && requestedEmail !== email) {
        return clearNonceCookie(NextResponse.json({ error: 'Use the same email address as your Google account.', success: false }, { status: 400 }))
      }
      if (name.length < 2 || name.length > 120) {
        return clearNonceCookie(NextResponse.json({ error: 'Enter your full name to create your account.', success: false }, { status: 400 }))
      }
      if (!/^\+?[1-9]\d{9,14}$/.test(phone)) {
        return clearNonceCookie(NextResponse.json({ error: 'Enter a valid phone number to create your account.', success: false }, { status: 400 }))
      }

      if (ipAddress) {
        const registrationIpLimit = await consumeAuthRateLimitAttempt({
          action: 'register',
          scopes: [`ip:${ipAddress}`],
          limit: 20,
          windowMinutes: 60,
        })
        if (!registrationIpLimit.allowed) return clearNonceCookie(tooManyRequests(registrationIpLimit.retryAfterSeconds))
      }
      const registrationEmailLimit = await consumeAuthRateLimitAttempt({
        action: 'register',
        scopes: [`email:${email}`],
        limit: 5,
        windowMinutes: 60,
      })
      if (!registrationEmailLimit.allowed) return clearNonceCookie(tooManyRequests(registrationEmailLimit.retryAfterSeconds))

      user = await createUser({
        name,
        email,
        phone,
        password: randomBytes(32).toString('base64url'),
        referralCode: referralCode || undefined,
      })
      user = await activateUserAccount(user.id)
      await clearAuthRateLimitAttempts({ action: 'register', scopes: [`email:${email}`] })
    }

    if (!user) {
      return clearNonceCookie(NextResponse.json({
        error: 'No MafitaPay account exists for this email yet. Create one with Google or email code first.',
        success: false,
      }, { status: 404 }))
    }
    if (user.accountStatus === 'deactivated') {
      return clearNonceCookie(NextResponse.json({ error: 'This MafitaPay account has been deactivated.', success: false }, { status: 403 }))
    }
    if (user.accountStatus === 'pending_verification') user = await activateUserAccount(user.id)
    if (!user) {
      return clearNonceCookie(NextResponse.json({ error: 'Unable to load your MafitaPay account.', success: false }, { status: 500 }))
    }

    await createSession(user.id, {
      userAgent: req.headers.get('user-agent') ?? undefined,
      ipAddress: ipAddress || undefined,
    })
    return clearNonceCookie(NextResponse.json({ data: { user }, success: true }))
  } catch (error) {
    console.error('[auth/google/native] sign-in failed', sanitizeErrorForLogs(error))
    return clearNonceCookie(NextResponse.json({ error: 'Google sign-in could not be completed. Please try again shortly.', success: false }, { status: 401 }))
  }
}
