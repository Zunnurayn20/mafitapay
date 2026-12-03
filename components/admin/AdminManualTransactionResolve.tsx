'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'

export function AdminManualTransactionResolve({ transactionId }: { transactionId: string }) {
  const router = useRouter()
  const [reason, setReason] = useState('')
  const [providerReference, setProviderReference] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState(false)

  async function resolve(status: 'success' | 'failed') {
    if (busy || reason.trim().length < 10) return
    const action = status === 'failed'
      ? 'mark this purchase failed and return its reserved funds to the customer'
      : 'mark this purchase successful and settle its reserved funds'
    if (!window.confirm(`Confirm you checked the provider records and want to ${action}?`)) return

    setBusy(true)
    setMessage('')
    setError(false)
    try {
      const response = await fetch(`/api/admin/transactions/${encodeURIComponent(transactionId)}/resolve`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, reason: reason.trim(), providerReference: providerReference.trim() || undefined }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.success === false) throw new Error(payload?.error || 'Manual transaction resolution failed.')
      setMessage(status === 'failed'
        ? 'Marked failed. The reserved funds have been returned to the customer.'
        : 'Marked successful. The reserved funds have been settled.')
      router.refresh()
    } catch (cause) {
      setError(true)
      setMessage(cause instanceof Error ? cause.message : 'Manual transaction resolution failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-[rgba(202,165,96,.3)] bg-[var(--clay)] p-4">
      <div>
        <div className="text-sm font-semibold text-[var(--text)]">Manual provider resolution</div>
        <p className="mt-1 text-xs leading-5 text-[var(--muted)]">
          Use only after confirming the outcome with the provider. Marking failed refunds the customer’s reserved amount; marking successful settles it.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-xs font-semibold text-[var(--text2)]">
          Resolution reason <span className="text-[var(--red2)]">Required</span>
          <textarea
            value={reason}
            onChange={event => setReason(event.target.value)}
            maxLength={500}
            rows={3}
            placeholder="For example: Provider dashboard confirms failed and wallet refund is completed."
            className="mt-1 w-full rounded-md border border-[var(--border)] bg-[var(--coal)] px-3 py-2 text-sm font-normal text-[var(--text)] outline-none focus:border-[var(--gold2)]"
          />
          <span className="mt-1 block text-[10px] font-normal text-[var(--muted)]">At least 10 characters. Saved in the audit log.</span>
        </label>
        <label className="block text-xs font-semibold text-[var(--text2)]">
          Provider reference <span className="font-normal text-[var(--muted)]">Optional</span>
          <input
            value={providerReference}
            onChange={event => setProviderReference(event.target.value)}
            maxLength={160}
            placeholder="Provider transaction or support reference"
            className="mt-1 w-full rounded-md border border-[var(--border)] bg-[var(--coal)] px-3 py-2 text-sm font-normal text-[var(--text)] outline-none focus:border-[var(--gold2)]"
          />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void resolve('success')}
          disabled={busy || reason.trim().length < 10}
          className="rounded-md border border-[rgba(51,168,95,.45)] bg-[rgba(51,168,95,.12)] px-3 py-2 text-xs font-semibold text-[var(--green2)] hover:bg-[rgba(51,168,95,.2)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? 'Saving…' : 'Mark successful'}
        </button>
        <button
          type="button"
          onClick={() => void resolve('failed')}
          disabled={busy || reason.trim().length < 10}
          className="rounded-md border border-[rgba(196,52,26,.4)] bg-[rgba(196,52,26,.1)] px-3 py-2 text-xs font-semibold text-[var(--red2)] hover:bg-[rgba(196,52,26,.17)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? 'Saving…' : 'Mark failed and refund'}
        </button>
      </div>
      {message ? <p role="status" className={`text-xs ${error ? 'text-[var(--red2)]' : 'text-[var(--green2)]'}`}>{message}</p> : null}
    </div>
  )
}
