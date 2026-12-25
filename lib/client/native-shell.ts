import { Capacitor, registerPlugin } from '@capacitor/core'
import { isNativeApp } from '@/lib/client/native-app'

const MAX_SPLASH_MS = 5000

let initialized = false
let splashHidden = false

const NativeLaunchSplash = registerPlugin<{
  hide: () => Promise<void>
  mark: (options: { stage: string }) => Promise<void>
}>('NativeLaunchSplash')

export function markNativeStartupStage(stage: string) {
  if (!isNativeApp()) return
  void NativeLaunchSplash.mark({ stage }).catch(() => undefined)
}

async function hideNativeSplash() {
  if (splashHidden || !isNativeApp()) return
  splashHidden = true

  try {
    await NativeLaunchSplash.hide()
  } catch {
    // Older installed APKs do not have the native full-screen overlay plugin yet.
    try {
      const { SplashScreen } = await import('@capacitor/splash-screen')
      await SplashScreen.hide({ fadeOutDuration: 180 })
    } catch {
      // ignore
    }
  }
}

export async function initializeNativeShell() {
  if (initialized || !isNativeApp()) return
  initialized = true

  document.documentElement.dataset.nativeApp = Capacitor.getPlatform()

  const [{ App }, { StatusBar, Style }, { Keyboard, KeyboardResize }] = await Promise.all([
    import('@capacitor/app'),
    import('@capacitor/status-bar'),
    import('@capacitor/keyboard'),
  ])

  if (Capacitor.getPlatform() === 'android') {
    await StatusBar.setStyle({ style: Style.Dark }).catch(() => undefined)
    await StatusBar.setBackgroundColor({ color: '#0c0907' }).catch(() => undefined)
  }

  await Keyboard.setResizeMode({ mode: KeyboardResize.Body }).catch(() => undefined)

  App.addListener('backButton', ({ canGoBack }) => {
    if (canGoBack) {
      window.history.back()
      return
    }
    void App.exitApp()
  })

  // Safety: never leave native splash forever if web route hangs
  window.setTimeout(() => {
    void hideNativeSplash()
  }, MAX_SPLASH_MS)
}

export function hideNativeSplashWhenReady() {
  void hideNativeSplash()
}
