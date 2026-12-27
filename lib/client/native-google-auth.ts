import { Capacitor, registerPlugin } from '@capacitor/core'

type NativeGoogleAuthPlugin = {
  signIn(options: { clientId: string; nonce: string }): Promise<{ idToken: string; email?: string; name?: string | null }>
}

const NativeGoogleAuth = registerPlugin<NativeGoogleAuthPlugin>('NativeGoogleAuth')

export function isNativeGoogleAuthAvailable() {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
}

export function signInWithNativeGoogle(options: { clientId: string; nonce: string }) {
  return NativeGoogleAuth.signIn(options)
}
