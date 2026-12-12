import { NextResponse } from 'next/server'
import { buildSessionPayload, destroySession, getCurrentUser, loginUser } from '@/lib/server/auth'
import { isAdminEmail } from '@/lib/admin-access'
import {
  clearAuthRateLimitAttempts,
  consumeAuthRateLimitAttempt,
  createEmailVerificationToken,
  createUser,
  getSystemUpgradeSettings,
  getUserByEmail,
} from '@/lib/server/data'
import { deliverEmailVerification, getMafitaPayAppUrl, shouldExposeDevAuthLinks } from '@/lib/server/auth-delivery'
import { EMAIL_RE, normalizePhone, PHONE_RE, isPasswordValid } from '@/lib/auth/validation'

function normalizeEmail(value: unknown) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}



function isValidEmail(email: string) { return EMAIL_RE.test(email) }

function isValidPhone(phone: string) { return PHONE_RE.test(phone) }

function isStrongEnoughPassword(password: string) { return isPasswordValid(password) }

function getRequestIpAddress(req: Request) {
  const forwarded = req.headers.get('x-forwarded-for') ?? ''
  return forwarded.split(',').at(-1)?.trim() || req.headers.get('x-real-ip')?.trim() || ''
}

function tooManyRequests(retryAfterSeconds: number, message: string) {
  return NextResponse.json({ error: message, success: false }, {
    status: 429,
    headers: { 'Retry-After': String(retryAfterSeconds) },
  })
}

function buildEmailVerificationLink(token: string, req: Request) {
  const requestOrigin = new URL(req.url).origin
  const baseUrl = getMafitaPayAppUrl(requestOrigin)
  return `${baseUrl}/verify-email?token=${encodeURIComponent(token)}`
}

export async function GET() {
  const user = await getCurrentUser()
  if (!user) {
    await destroySession()
    return NextResponse.json({ data: null, success: true })
  }

  if (!isAdminEmail(user.email) && !user.isAdmin && (await getSystemUpgradeSettings()).enabled) {
    return NextResponse.json({ data: null, success: true, maintenance: true }, { headers: { 'Cache-Control': 'no-store' } })
  }

  return NextResponse.json({ data: await buildSessionPayload(user), success: true })
}

export async function POST(req: Request) {
  const body = await req.json()
  const email = normalizeEmail(body.email)
  const password = typeof body.password === 'string' ? body.password : ''
  const ipAddress = getRequestIpAddress(req)

  if (!email || !password) {
    return NextResponse.json({ error: 'Missing credentials', success: false }, { status: 400 })
  }
  if (!isValidEmail(email)) {
    return NextResponse.json({ error: 'Enter a valid email address.', success: false }, { status: 400 })
  }

  const rateLimit = await consumeAuthRateLimitAttempt({
    action: 'login',
    scopes: [`email:${email}`, ...(ipAddress ? [`ip:${ipAddress}`] : [])],
    limit: 5,
    windowMinutes: 15,
  })
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: 'Too many sign-in attempts. Try again shortly.',
        success: false,
      },
      {
        status: 429,
        headers: {
          'Retry-After': String(rateLimit.retryAfterSeconds),
        },
      }
    )
  }

  try {
    const upgrade = await getSystemUpgradeSettings()
    const existingUser = await getUserByEmail(email)
    if (upgrade.enabled && !isAdminEmail(email) && !existingUser?.isAdmin) {
      return NextResponse.json({ error: 'System upgrade in progress. Please try again shortly.', success: false }, { status: 503 })
    }
    const data = await loginUser(email, password, {
      userAgent: req.headers.get('user-agent') ?? undefined,
      ipAddress: ipAddress || undefined,
    })
    await clearAuthRateLimitAttempts({
      action: 'login',
      scopes: [`email:${email}`, ...(ipAddress ? [`ip:${ipAddress}`] : [])],
    })
    return NextResponse.json({ data, success: true })
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Unable to sign in.', success: false },
      { status: 401 }
    )
  }
}

export async function PUT(req: Request) {
  if ((await getSystemUpgradeSettings()).enabled) {
    return NextResponse.json({ error: 'System upgrade in progress. New registrations are temporarily paused.', success: false }, { status: 503 })
  }
  const body = await req.json()
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const email = normalizeEmail(body.email)
  const phone = typeof body.phone === 'string' ? normalizePhone(body.phone) : ''
  const password = typeof body.password === 'string' ? body.password : ''
  const referralCode = typeof body.referralCode === 'string' ? body.referralCode.trim().toUpperCase() : ''

  if (!name || !email || !phone || !password) {
    return NextResponse.json({ error: 'Missing registration fields', success: false }, { status: 400 })
  }
  if (name.length < 2) {
    return NextResponse.json({ error: 'Full name must be at least 2 characters.', success: false }, { status: 400 })
  }
  if (!isValidEmail(email)) {
    return NextResponse.json({ error: 'Enter a valid email address.', success: false }, { status: 400 })
  }
  if (!isValidPhone(phone)) {
    return NextResponse.json({ error: 'Enter a valid phone number.', success: false }, { status: 400 })
  }
  if (!isStrongEnoughPassword(password)) {
    return NextResponse.json({ error: 'Password must be at least 8 characters and include both letters and numbers.', success: false }, { status: 400 })
  }

  const ipAddress = getRequestIpAddress(req)
  if (ipAddress) {
    const ipLimit = await consumeAuthRateLimitAttempt({
      action: 'register',
      scopes: [`ip:${ipAddress}`],
      limit: 20,
      windowMinutes: 60,
    })
    if (!ipLimit.allowed) return tooManyRequests(ipLimit.retryAfterSeconds, 'Too many account creation attempts. Try again later.')
  }
  const emailLimit = await consumeAuthRateLimitAttempt({
    action: 'register',
    scopes: [`email:${email}`],
    limit: 5,
    windowMinutes: 60,
  })
  if (!emailLimit.allowed) return tooManyRequests(emailLimit.retryAfterSeconds, 'Too many account creation attempts for this email. Try again later.')

  try {
    const user = await createUser({ name, email, phone, password, referralCode: referralCode || undefined })
    const emailVerification = await createEmailVerificationToken(user.id, {
      userAgent: req.headers.get('user-agent') ?? undefined,
      ipAddress: getRequestIpAddress(req) || undefined,
    })
    const verificationLink = buildEmailVerificationLink(emailVerification.token, req)
    const delivery = await deliverEmailVerification({
      email: user.email,
      verificationLink,
      expiresAt: emailVerification.expiresAt,
    })
    await clearAuthRateLimitAttempts({ action: 'register', scopes: [`email:${email}`] })
    return NextResponse.json({
      data: {
        message: 'Account created. Verify your email address before signing in.',
        requiresEmailVerification: true,
        email: user.email,
        verificationLink: shouldExposeDevAuthLinks() && !delivery.delivered ? verificationLink : undefined,
        delivery: shouldExposeDevAuthLinks() ? delivery : undefined,
      },
      success: true,
    }, { status: 201 })
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Unable to create account.', success: false },
      { status: 400 }
    )
  }
}

export async function DELETE() {
  await destroySession()
  return NextResponse.json({ success: true })
}
