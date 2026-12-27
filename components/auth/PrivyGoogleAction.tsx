'use client'

import { getIdentityToken, useLoginWithOAuth, usePrivy, type User } from '@privy-io/react-auth'
import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useAppStore, type SessionData } from '@/store'
import { Button } from '@/components/ui/Button'
import { phoneFromChipInput } from '@/lib/auth/validation'
import { DEVICE_LOGIN_ENROLL_EVENT } from '@/lib/client/device-login'
import { isNativeGoogleAuthAvailable, signInWithNativeGoogle } from '@/lib/client/native-google-auth'

type GoogleActionProps = {
  intent: 'login' | 'register'
  profile?: { name: string; email: string; phone: string; referralCode?: string }
}

export function PrivyGoogleAction({ intent, profile }: GoogleActionProps) {
  const router = useRouter()
  const acceptAuthenticatedUser = useAppStore(state => state.acceptAuthenticatedUser)
  const refreshSession = useAppStore(state => state.refreshSession)
  const { authenticated, logout } = usePrivy()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const { initOAuth } = useLoginWithOAuth({
    onComplete: ({ user }) => { void finishSignIn(user) },
    onError: () => {
      setBusy(false)
      setError('Google sign-in could not be completed. Please try again.')
    },
  })

  async function finishSignIn(privyUser: User) {
    setBusy(true)
    setError('')
    try {
      const email = privyUser.google?.email?.trim().toLowerCase()
      if (!email) throw new Error('Google did not return an email address. Try another Google account.')

      let accountProfile: GoogleActionProps['profile']
      if (intent === 'register') {
        const name = profile?.name.trim() || privyUser.google?.name?.trim() || ''
        const phone = phoneFromChipInput(profile?.phone ?? '')
        const typedEmail = profile?.email.trim().toLowerCase() ?? ''
        if (typedEmail && typedEmail !== email) {
          throw new Error('Use the same email address in the form and your Google account.')
        }
        if (name.length < 2) throw new Error('Enter your full name before continuing with Google.')
        if (!/^\+?[1-9]\d{9,14}$/.test(phone)) throw new Error('Enter a valid phone number before continuing with Google.')
        accountProfile = { name, email, phone, referralCode: profile?.referralCode?.trim().toUpperCase() || undefined }
      }

      const identityToken = await getIdentityToken()
      if (!identityToken) throw new Error('Privy did not return a sign-in token. Please try again.')
      const response = await fetch('/api/auth/privy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ intent, email, identityToken, profile: accountProfile }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) throw new Error(typeof payload?.error === 'string' ? payload.error : 'Unable to sign in with Google.')
      if (!payload?.data?.user) throw new Error('MafitaPay could not load your account. Please try again.')

      acceptAuthenticatedUser(payload.data.user as SessionData['user'])
      if (intent === 'login') window.dispatchEvent(new Event(DEVICE_LOGIN_ENROLL_EVENT))
      router.replace('/dashboard')
      void refreshSession()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to sign in with Google.')
    } finally {
      setBusy(false)
    }
  }

  async function startGoogleSignIn() {
    setError('')
    if (intent === 'register') {
      const phone = phoneFromChipInput(profile?.phone ?? '')
      if (!/^\+?[1-9]\d{9,14}$/.test(phone)) {
        setError('Enter your phone number before continuing with Google.')
        return
      }
    }

    setBusy(true)
    try {
      if (isNativeGoogleAuthAvailable()) {
        const challengeResponse = await fetch('/api/auth/google/native', { credentials: 'include', cache: 'no-store' })
        const challenge = await challengeResponse.json().catch(() => null)
        if (!challengeResponse.ok || typeof challenge?.data?.clientId !== 'string' || typeof challenge?.data?.nonce !== 'string') {
          throw new Error(typeof challenge?.error === 'string' ? challenge.error : 'Google sign-in is not configured yet.')
        }
        const nativeResult = await signInWithNativeGoogle({ clientId: challenge.data.clientId, nonce: challenge.data.nonce })
        const response = await fetch('/api/auth/google/native', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ intent, idToken: nativeResult.idToken, nonce: challenge.data.nonce, profile }),
        })
        const payload = await response.json().catch(() => null)
        if (!response.ok) throw new Error(typeof payload?.error === 'string' ? payload.error : 'Unable to sign in with Google.')
        if (!payload?.data?.user) throw new Error('MafitaPay could not load your account. Please try again.')
        acceptAuthenticatedUser(payload.data.user as SessionData['user'])
        if (intent === 'login') window.dispatchEvent(new Event(DEVICE_LOGIN_ENROLL_EVENT))
        router.replace('/dashboard')
        void refreshSession()
        return
      }

      if (authenticated) await logout()
      await initOAuth({ provider: 'google', disableSignup: intent === 'login' })
    } catch (caught) {
      setBusy(false)
      setError(caught instanceof Error ? caught.message : 'Google sign-in could not be started. Please try again.')
    }
  }

  return <div className="flex flex-col gap-3">
    <div className="flex items-center gap-3 text-xs text-[var(--muted)]">
      <span className="h-px flex-1 bg-[var(--border)]" />
      <span>or</span>
      <span className="h-px flex-1 bg-[var(--border)]" />
    </div>
    <Button type="button" variant="outline" size="xl" className="w-full" loading={busy} onClick={() => void startGoogleSignIn()}>
      <svg aria-hidden="true" viewBox="0 0 48 48" className="h-5 w-5">
        <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 3.02 13.22l7.98 6.19C12.89 13.72 18 9.5 24 9.5Z" />
        <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.72 7.18l7.25 5.63c4.23-3.91 6.51-9.67 6.51-17.28Z" />
        <path fill="#FBBC05" d="M10.99 28.41a14.4 14.4 0 0 1 0-8.82l-7.98-6.2a24 24 0 0 0 0 21.22l7.98-6.2Z" />
        <path fill="#34A853" d="M24 48c6.47 0 11.9-2.13 15.87-5.8l-7.25-5.63c-2.01 1.35-4.59 2.15-8.62 2.15-6 0-11.11-4.22-12.99-9.91l-7.98 6.2C6.51 42.62 14.62 48 24 48Z" />
      </svg>
      Continue with Google
    </Button>
    {error ? <div role="alert" className="text-[13.5px] text-[var(--danger-text)]">{error}</div> : null}
  </div>
}
