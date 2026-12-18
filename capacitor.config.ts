import type { CapacitorConfig } from '@capacitor/cli'

const productionServerUrl = 'https://www.mafitapay.com'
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
      // A zero duration makes Capacitor skip its overlay entirely, exposing the blank WebView
      // while the remote app starts. Keep the native artwork over the first WebView frame until
      // AppBootstrap hides it after session restoration.
      launchShowDuration: 500,
      launchAutoHide: false,
      launchFadeOutDuration: 320,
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
