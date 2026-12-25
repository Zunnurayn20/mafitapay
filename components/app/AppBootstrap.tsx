'use client'

import { useEffect } from 'react'
import { hideNativeSplashWhenReady, initializeNativeShell, markNativeStartupStage } from '@/lib/client/native-shell'
import { initializePushNotifications } from '@/lib/client/native-push'
import { isNativeApp } from '@/lib/client/native-app'
import { useAppStore } from '@/store'

export function AppBootstrap() {
  const bootstrap = useAppStore(state => state.bootstrap)
  const authResolved = useAppStore(state => state.authResolved)
  const isAuthenticated = useAppStore(state => state.isAuthenticated)

  useEffect(() => {
    void initializeNativeShell()
    markNativeStartupStage('session-bootstrap-start')
    void bootstrap().then(() => markNativeStartupStage('session-bootstrap-resolved'))
  }, [bootstrap])

  useEffect(() => {
    // The FCM token is stored against the signed-in user, so wait for the session rather than
    // registering during bootstrap and getting a 401.
    if (!isAuthenticated) return
    void initializePushNotifications()
  }, [isAuthenticated])

  useEffect(() => {
    if (!isNativeApp() || !authResolved) return
    hideNativeSplashWhenReady()
  }, [authResolved])

  return null
}
