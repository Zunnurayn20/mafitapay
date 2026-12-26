import { NextResponse } from 'next/server'
import { syncBilalsadasubBill } from '@/lib/server/bilalsadasub-bill-sync'

export const runtime = 'nodejs'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Bilal SadaSub's docs do not describe a webhook signature. Treat the callback only as a cue
 * to perform an authenticated, read-only requery with the API key before settling a wallet. */
export async function POST(request: Request) {
  const payload = await request.json().catch(() => null)
  if (!isRecord(payload)) return NextResponse.json({ received: false }, { status: 400 })
  const reference = typeof payload['request-id'] === 'string'
    ? payload['request-id'].trim()
    : typeof payload.request_id === 'string'
      ? payload.request_id.trim()
      : typeof payload.reference === 'string' ? payload.reference.trim() : ''
  if (!reference || reference.length > 160 || /[/?#]/.test(reference)) {
    return NextResponse.json({ received: false, error: 'Missing valid request reference.' }, { status: 400 })
  }
  try {
    await syncBilalsadasubBill(reference, undefined, { force: true })
    return NextResponse.json({ received: true })
  } catch (error) {
    console.warn('[webhooks/bilalsadasub] status requery failed:', error instanceof Error ? error.message : 'unknown error')
    return NextResponse.json({ received: false }, { status: 502 })
  }
}
