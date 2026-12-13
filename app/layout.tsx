import type { Metadata, Viewport } from 'next'
import { AppBootstrap } from '@/components/app/AppBootstrap'
import { AppProviders } from '@/components/app/AppProviders'
import { SystemUpgradeNotice } from '@/components/system/SystemUpgradeNotice'
import { isAdminEmail } from '@/lib/admin-access'
import { getCurrentUser } from '@/lib/server/auth'
import { getSystemUpgradeSettings } from '@/lib/server/data'
import './globals.css'

export const dynamic = 'force-dynamic'

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  viewportFit: 'cover',
  themeColor: '#0c0907',
}

export const metadata: Metadata = {
  title: 'MafitaPay | Digital Finance',
  description: 'Secure NGN wallet, NGX stocks watchlist, crypto, and bills — built for Nigerians.',
  manifest: '/manifest.webmanifest',
  icons: {
    icon: [
      { url: '/mafitapay-tab-icon.svg?brand=mafitapay-20261127', type: 'image/svg+xml', sizes: 'any' },
      { url: '/favicon.ico?brand=mafitapay-20261127', type: 'image/x-icon' },
    ],
    apple: '/mafitapay-logo.png',
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'MafitaPay',
  },
  other: {
    'base:app_id': '6a10ca5b2f5dad1ef72e65a5',
    'mobile-web-app-capable': 'yes',
  },
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const upgrade = await getSystemUpgradeSettings()
  let showUpgradeNotice = false

  if (upgrade.enabled) {
    const user = await getCurrentUser()
    showUpgradeNotice = !user || (!user.isAdmin && !isAdminEmail(user.email))
  }

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="preload" as="image" href="/mafitapay-logo.webp" fetchPriority="high" />
      </head>
      <body>
        <AppProviders>
          <AppBootstrap />
          <div id="app-root">{showUpgradeNotice ? <SystemUpgradeNotice /> : children}</div>
        </AppProviders>
      </body>
    </html>
  )
}

