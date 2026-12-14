'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'

const SPLASH_MS = 1900

/** Branded in-app screen shown during launch and silent session restoration. */
export function BrandSplash() {
  return (
    <div className="splash-screen" aria-busy="true" aria-label="Loading MafitaPay">
      <div className="splash-logo-wrap">
        <div className="splash-ring" />
        <div className="splash-ring" />
        <div className="splash-mark" aria-hidden="true">
          <img src="/mafitapay-logo.webp" alt="" />
        </div>
      </div>

      <div className="splash-title" aria-hidden="true">
        <span className="text-[var(--gold2)]">Mafita</span>
        <span className="text-[var(--green2)]">Pay</span>
      </div>
      <p className="splash-tagline">Wallet · Bills · Crypto · Stocks</p>
    </div>
  )
}

/** Short branded handoff after the native splash; session routing stays server-resolved. */
export function SplashScreen({ nextPath }: { nextPath: string }) {
  const router = useRouter()

  useEffect(() => {
    const timer = window.setTimeout(() => router.replace(nextPath), SPLASH_MS)
    return () => window.clearTimeout(timer)
  }, [nextPath, router])

  return <BrandSplash />
}
