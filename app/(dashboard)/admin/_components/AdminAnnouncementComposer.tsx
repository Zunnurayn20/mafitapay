'use client'

import { useState, type FormEvent } from 'react'
import { Bell, Mail, Send } from 'lucide-react'

type AnnouncementResult = {
  activeUsers: number
  inAppSaved: number
  inAppFailed: number
  emailDelivered: number
  emailFailed: number
  pushDelivered: number
  pushFailed: number
  pushNoDevice: number
  pushFailureReasons: Record<string, number>
  pushConfigured: boolean
}

export function AdminAnnouncementComposer() {
  const [title, setTitle] = useState('')
  const [message, setMessage] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<AnnouncementResult | null>(null)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!window.confirm('Send this announcement to every active user by email, push notification, and in-app notification?')) return

    setSending(true)
    setError('')
    setResult(null)
    try {
      const response = await fetch('/api/admin/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, message }),
      })
      const payload = await response.json()
      if (!response.ok || payload.success === false) throw new Error(payload.error || 'Announcement could not be sent.')
      setResult(payload.data as AnnouncementResult)
      setTitle('')
      setMessage('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Announcement could not be sent.')
    } finally {
      setSending(false)
    }
  }

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex items-start gap-3">
        <div className="rounded-xl bg-amber-50 p-2 text-amber-700"><Send size={18} /></div>
        <div>
          <h2 className="font-semibold text-slate-900">Send an announcement</h2>
          <p className="mt-1 text-sm text-slate-500">Reach all active users by email, push notification, and in-app notification.</p>
        </div>
      </div>

      <form className="mt-5 space-y-4" onSubmit={event => void submit(event)}>
        <label className="block text-sm font-medium text-slate-700">
          Announcement title
          <input
            className="mt-1.5 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-slate-900 outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-100"
            value={title}
            onChange={event => setTitle(event.target.value)}
            maxLength={80}
            minLength={3}
            required
            placeholder="Service update"
          />
          <span className="mt-1 block text-right text-xs font-normal text-slate-400">{title.length}/80</span>
        </label>
        <label className="block text-sm font-medium text-slate-700">
          Message
          <textarea
            className="mt-1.5 min-h-28 w-full resize-y rounded-xl border border-slate-300 bg-white p-3 text-slate-900 outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-100"
            value={message}
            onChange={event => setMessage(event.target.value)}
            maxLength={500}
            minLength={5}
            required
            placeholder="Write a clear message for your users."
          />
          <span className="mt-1 block text-right text-xs font-normal text-slate-400">{message.length}/500</span>
        </label>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-500">
          <span className="inline-flex items-center gap-1.5"><Mail size={14} /> Email</span>
          <span className="inline-flex items-center gap-1.5"><Bell size={14} /> Push and in-app</span>
        </div>

        {error ? <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</p> : null}
        {result ? (
          <div role="status" className="rounded-xl bg-slate-50 p-4 text-sm text-slate-700">
            <p className="font-semibold text-slate-900">Announcement processed for {result.activeUsers} active users.</p>
            <p className="mt-2">In-app: {result.inAppSaved} saved{result.inAppFailed ? ` · ${result.inAppFailed} failed` : ''}</p>
            <p>Email: {result.emailDelivered} sent · {result.emailFailed} failed</p>
            <p>Push: {result.pushDelivered} delivered · {result.pushNoDevice} without a registered device · {result.pushFailed} failed</p>
            {Object.keys(result.pushFailureReasons || {}).length > 0 ? (
              <p className="mt-2 text-xs text-slate-500">Push error codes (failed device attempts): {Object.entries(result.pushFailureReasons).map(([code, count]) => `${code}: ${count}`).join(' · ')}</p>
            ) : null}
            {!result.pushConfigured ? <p className="mt-2 text-amber-800">Push delivery is not configured on the server.</p> : null}
          </div>
        ) : null}

        <button
          type="submit"
          disabled={sending || title.trim().length < 3 || message.trim().length < 5}
          className="inline-flex min-h-11 items-center justify-center rounded-xl bg-slate-900 px-5 text-sm font-semibold text-white transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {sending ? 'Sending to active users…' : 'Send announcement'}
        </button>
      </form>
    </section>
  )
}
