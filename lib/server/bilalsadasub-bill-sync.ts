import { appendNotification, createNotification } from '@/lib/server/auth'
import {
  getTransactionByReference,
  insertAuditLog,
  listPendingBillTransactions,
  markProviderEventProcessed,
  recordProviderEvent,
  resolvePendingTransactionByReference,
  updatePendingTransactionMetadata,
} from '@/lib/server/data'
import { getBilalsadasubTransactionStatus } from '@/lib/server/bilalsadasub-bills'

const inFlight = new Map<string, Promise<BilalsadasubBillSyncResult>>()
const LOOKUP_GAP_MS = 60_000

type BilalsadasubBillSyncResult = {
  reference: string
  checked: boolean
  synced: boolean
  status: string
  providerStatus: string | null
  reason?: string
}

function isDue(lastSyncAt: unknown) {
  if (typeof lastSyncAt !== 'string') return true
  const time = Date.parse(lastSyncAt)
  return !Number.isFinite(time) || Date.now() - time >= LOOKUP_GAP_MS
}

export function syncBilalsadasubBill(reference: string, actorUserId?: string, options?: { force?: boolean }) {
  const current = inFlight.get(reference)
  if (current) return current
  const run = syncOnce(reference, actorUserId, options).finally(() => {
    if (inFlight.get(reference) === run) inFlight.delete(reference)
  })
  inFlight.set(reference, run)
  return run
}

async function syncOnce(reference: string, actorUserId?: string, options?: { force?: boolean }): Promise<BilalsadasubBillSyncResult> {
  const match = await getTransactionByReference(reference)
  if (!match) throw new Error('Bill transaction not found.')
  const transaction = match.transaction
  const metadata = transaction.metadata ?? {}
  if (!['data', 'airtime'].includes(transaction.type)
    || metadata.settlementKind !== 'provider_bill'
    || metadata.providerName !== 'bilalsadasub') {
    throw new Error('This transaction is not a Bilal SadaSub data or airtime purchase.')
  }
  if (transaction.status !== 'pending') return {
    reference, checked: false, synced: false, status: transaction.status,
    providerStatus: typeof metadata.providerStatus === 'string' ? metadata.providerStatus : null,
  }
  const providerReference = typeof metadata.providerReference === 'string' && metadata.providerReference.trim()
    ? metadata.providerReference.trim() : reference
  if (!options?.force && !isDue(metadata.providerLastSyncAt)) return {
    reference, checked: false, synced: false, status: 'pending',
    providerStatus: typeof metadata.providerStatus === 'string' ? metadata.providerStatus : null,
  }

  let lookup: Awaited<ReturnType<typeof getBilalsadasubTransactionStatus>>
  try {
    lookup = await getBilalsadasubTransactionStatus(providerReference)
  } catch (error) {
    await updatePendingTransactionMetadata(match.userId, transaction.id, {
      ...metadata, providerLastSyncAt: new Date().toISOString(), providerLookupError: 'status_lookup_failed',
    })
    throw error
  }
  const checkedAt = new Date().toISOString()
  if (lookup.status === 'unknown' || lookup.status === 'pending') {
    await updatePendingTransactionMetadata(match.userId, transaction.id, {
      ...metadata, providerStatus: lookup.rawStatus ?? 'pending', providerLastSyncAt: checkedAt,
    })
    return { reference, checked: true, synced: false, status: 'pending', providerStatus: lookup.rawStatus }
  }

  await updatePendingTransactionMetadata(match.userId, transaction.id, {
    ...metadata, providerStatus: lookup.rawStatus ?? lookup.status, providerLastSyncAt: checkedAt,
  })
  const eventId = `bilalsadasub-bill-sync:${providerReference}:${lookup.status}`
  const recorded = await recordProviderEvent({
    externalEventId: eventId,
    provider: transaction.type === 'airtime' ? 'bilalsadasub_airtime' : 'bilalsadasub_data',
    reference,
    status: lookup.rawStatus ?? lookup.status,
    failureReason: lookup.status === 'failed' ? lookup.reason : undefined,
    payload: lookup.payload,
  })
  const resolved = await resolvePendingTransactionByReference(reference, lookup.status)
  if (!resolved) return {
    reference, checked: true, synced: false, status: transaction.status, providerStatus: lookup.rawStatus,
    reason: 'The transaction could not be settled from its current state.',
  }
  if (resolved.transaction.status !== lookup.status) return {
    reference, checked: true, synced: false, status: resolved.transaction.status, providerStatus: lookup.rawStatus,
    reason: 'Bilal SadaSub returned a result that conflicts with MafitaPay’s transaction status. No balance change was made.',
  }
  await markProviderEventProcessed(eventId)
  if (recorded.inserted) {
    await insertAuditLog({
      userId: resolved.userId, actorUserId,
      action: `bill_payment.bilalsadasub_sync_${lookup.status}`,
      entityType: 'transaction', entityId: resolved.transaction.id,
      metadata: { reference, providerReference, providerStatus: lookup.rawStatus },
    })
    await appendNotification(resolved.userId, createNotification({
      userId: resolved.userId,
      title: lookup.status === 'success' ? 'Purchase confirmed' : 'Purchase failed',
      message: lookup.status === 'success'
        ? `${resolved.transaction.description} has been confirmed by Bilal SadaSub.`
        : `${resolved.transaction.description} failed and the reserved funds have been released.`,
      type: lookup.status === 'success' ? 'success' : 'error',
    }), { push: true })
  }
  return { reference, checked: true, synced: true, status: lookup.status, providerStatus: lookup.rawStatus }
}

export async function syncPendingBilalsadasubBills(actorUserId?: string, options?: { userId?: string }) {
  const pending = await listPendingBillTransactions(50, options?.userId)
  const targets = pending.filter(item => item.transaction.metadata?.providerName === 'bilalsadasub'
    && ['data', 'airtime'].includes(item.transaction.type)
    && isDue(item.transaction.metadata?.providerLastSyncAt))
  const results = await Promise.allSettled(targets.map(item => syncBilalsadasubBill(item.transaction.reference, actorUserId)))
  return results.reduce((acc, result, index) => {
    if (result.status === 'fulfilled') {
      if (result.value.checked) acc.checked += 1
      if (result.value.synced) acc.synced += 1
      else acc.pending += 1
      acc.results.push(result.value)
    } else {
      acc.failed += 1
      acc.results.push({ reference: targets[index]?.transaction.reference, checked: false, synced: false,
        error: result.reason instanceof Error ? result.reason.message : 'Bilal SadaSub status lookup failed.' })
    }
    return acc
  }, { checked: 0, synced: 0, pending: 0, failed: 0, results: [] as Array<Record<string, unknown>> })
}

let schedulerStarted = false
let syncPromise: Promise<Awaited<ReturnType<typeof syncPendingBilalsadasubBills>>> | null = null

export function ensureBilalsadasubBillSyncScheduler() {
  if (schedulerStarted) return
  schedulerStarted = true
  const run = () => {
    if (syncPromise) return
    syncPromise = syncPendingBilalsadasubBills().catch(error => {
      console.warn('[bilalsadasub-bill-sync] pass failed:', error instanceof Error ? error.message : 'unknown error')
      return { checked: 0, synced: 0, pending: 0, failed: 1, results: [] }
    }).finally(() => { syncPromise = null })
  }
  run()
  setInterval(run, LOOKUP_GAP_MS)
}
