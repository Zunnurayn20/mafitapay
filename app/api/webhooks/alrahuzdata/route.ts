import { NextResponse } from 'next/server'
import { syncAlrahuzdataBill } from '@/lib/server/alrahuzdata-bill-sync'

export const runtime = 'nodejs'

/**
 * ALRAHUZDATA does not document a webhook signature. Treat notifications only as a prompt to
 * query the authenticated provider status endpoint; never settle from the posted status alone.
 */
export async function POST(request: Request) {
  const payload = await request.json().catch(() => null) as Record<string, unknown> | null
  const data = payload && typeof payload.data === 'object' && payload.data !== null
    ? payload.data as Record<string, unknown>
    : payload
  const reference = typeof data?.customer_ref === 'string'
    ? data.customer_ref.trim()
    : typeof data?.customerRef === 'string'
      ? data.customerRef.trim()
      : ''

  if (!/^MFP-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(reference)) {
    return NextResponse.json({ received: true, ignored: true }, { status: 200 })
  }

  try {
    await syncAlrahuzdataBill(reference, undefined, { force: true })
  } catch (error) {
    // A webhook is a hint; the scheduled/user-triggered sync remains the fallback.
    console.warn('[webhooks/alrahuzdata] status refresh failed:', error instanceof Error ? error.message : 'unknown error')
  }

  return NextResponse.json({ received: true }, { status: 200 })
}
