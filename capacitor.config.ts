import type { CapacitorConfig } from '@capacitor/cli'

// Starting on /dashboard skips the root redirect on a cold native launch. The dashboard
// server layout still sends signed-out users to /login and shows upgrade mode when enabled.
const productionServerUrl = 'https://www.mafitapay.com/dashboard'
const serverUrl = process.env.MAFITAPAY_MOBILE_SERVER_URL?.trim() || productionServerUrl
const serverHost = new URL(serverUrl).hostname

const config: CapacitorConfig = {
  appId: 'ng.mafitapay.app',
  appName: 'MafitaPay',
  webDir: 'www',
  server: {
    url: serverUrl,
    cleartext: serverUrl.startsWith('http://'),
    androidScheme: 'https',
    // Branded offline screen instead of the WebView's default error page. Bundled in webDir, so
    // it loads with no network; it gets no Capacitor plugins, hence plain HTML/CSS/JS.
    errorPath: 'offline.html',
    // Keep reconnect navigation to the MafitaPay origin inside the Capacitor WebView.
    allowNavigation: [serverHost, 'mafitapay.com', '*.mafitapay.com'],
  },
  android: {
    allowMixedContent: false,
    // Let Android WebView provide the IME connection so inputMode/type hints
    // select the right keyboard (numeric, email, etc.) inside the APK.
    captureInput: false,
    webContentsDebuggingEnabled: process.env.NODE_ENV !== 'production',
  },
  plugins: {
    SplashScreen: {
      // MainActivity owns the full-screen native branded overlay. Disable Capacitor's second
      // overlay so startup has one continuous native splash until session bootstrap completes.
      launchShowDuration: 0,
      launchAutoHide: true,
      launchFadeOutDuration: 0,
      backgroundColor: '#0c0907',
      showSpinner: false,
      androidScaleType: 'CENTER_CROP',
      androidSplashResourceName: 'splash_anim',
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#0c0907',
    },
  },
}

export default config
