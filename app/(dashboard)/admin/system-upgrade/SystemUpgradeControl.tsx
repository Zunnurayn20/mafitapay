'use client'

import { useEffect, useState } from 'react'

type Setting = { enabled: boolean; updatedAt: string; updatedBy?: string }

export function SystemUpgradeControl() {
  const [setting, setSetting] = useState<Setting | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch('/api/admin/system-upgrade', { credentials: 'include', cache: 'no-store', signal: controller.signal })
        const payload = await response.json()
        if (!response.ok || !payload.success || !payload.data) throw new Error(payload.error || 'Could not load system upgrade settings.')
        setSetting(payload.data)
      } catch (caught) {
        if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : 'Could not load system upgrade settings.')
      }
    })()
    return () => controller.abort()
  }, [])

  async function setEnabled(enabled: boolean) {
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/admin/system-upgrade', {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      })
      const payload = await response.json()
      if (!response.ok || !payload.success || !payload.data) throw new Error(payload.error || 'Could not update system upgrade mode.')
      setSetting(payload.data)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not update system upgrade mode.')
    } finally {
      setBusy(false)
    }
  }

  const enabled = setting?.enabled ?? false
  return (
    <div>
      <div className="flex items-center justify-between gap-5 rounded-xl border border-[var(--border)] bg-[var(--clay)] p-4">
        <div>
          <p className="font-semibold text-[var(--text)]">System upgrade mode</p>
          <p className="mt-1 text-sm text-[var(--muted)]">
            {enabled ? 'Customer access is paused. Admins still have full access.' : 'Customer access is open.'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-label="System upgrade mode"
          aria-checked={enabled}
          disabled={!setting || busy}
          onClick={() => void setEnabled(!enabled)}
          className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border transition-colors disabled:cursor-wait disabled:opacity-50 ${enabled ? 'border-[var(--gold)] bg-[var(--gold)]' : 'border-[var(--border2)] bg-[var(--coal)]'}`}
        >
          <span className={`h-5 w-5 rounded-full bg-white shadow transition-transform ${enabled ? 'translate-x-6' : 'translate-x-1'}`} />
          <span className="sr-only">{busy ? 'Saving' : enabled ? 'On' : 'Off'}</span>
        </button>
      </div>
      {enabled && <p className="mt-3 rounded-lg border border-[#55402d] bg-[#1e1710] px-4 py-3 text-sm text-[#dfbd91]">Customers see “System upgrade in progress” when they open the app. Their accounts and balances remain unchanged.</p>}
      {error && <p role="alert" className="mt-3 text-sm text-[var(--red2)]">{error}</p>}
    </div>
  )
}
