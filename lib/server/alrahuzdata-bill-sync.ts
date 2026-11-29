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
import { getAlrahuzdataTransactionStatus } from '@/lib/server/alrahuzdata-bills'

const inFlightBillLookups = new Map<string, Promise<AlrahuzdataBillSyncResult>>()
const BILL_LOOKUP_MIN_GAP_MS = 60_000

type AlrahuzdataBillSyncResult = {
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
  return !Number.isFinite(time) || Date.now() - time >= BILL_LOOKUP_MIN_GAP_MS
}

export function syncAlrahuzdataBill(reference: string, actorUserId?: string, options?: { force?: boolean }) {
  const existing = inFlightBillLookups.get(reference)
  if (existing) return existing

  const run = syncAlrahuzdataBillOnce(reference, actorUserId, options).finally(() => {
    if (inFlightBillLookups.get(reference) === run) inFlightBillLookups.delete(reference)
  })
  inFlightBillLookups.set(reference, run)
  return run
}

async function syncAlrahuzdataBillOnce(reference: string, actorUserId?: string, options?: { force?: boolean }): Promise<AlrahuzdataBillSyncResult> {
  const match = await getTransactionByReference(reference)
  if (!match) throw new Error('Bill transaction not found.')

  const transaction = match.transaction
  const metadata = transaction.metadata ?? {}
  if (!['data', 'airtime'].includes(transaction.type)
    || metadata.settlementKind !== 'provider_bill'
    || metadata.providerName !== 'alrahuzdata') {
    throw new Error('This transaction is not an ALRAHUZDATA data or airtime purchase.')
  }
  if (transaction.status !== 'pending') {
    return {
      reference,
      checked: false,
      synced: false,
      status: transaction.status,
      providerStatus: typeof metadata.providerStatus === 'string' ? metadata.providerStatus : null,
    }
  }

  let providerReference = typeof metadata.providerReference === 'string' ? metadata.providerReference.trim() : ''
  // ALRAHUZDATA's vend request does not include MafitaPay's reference. A local reference cannot be
  // queried as if it were a provider ID when the API response did not return an ID.
  if (!providerReference) {
    return {
      reference,
      checked: false,
      synced: false,
      status: 'pending',
      providerStatus: typeof metadata.providerStatus === 'string' ? metadata.providerStatus : null,
      reason: 'ALRAHUZDATA did not return a transaction reference, so this purchase cannot be queried automatically.',
    }
  }

  if (!options?.force && !isDue(metadata.providerLastSyncAt)) {
    return {
      reference,
      checked: false,
      synced: false,
      status: 'pending',
      providerStatus: typeof metadata.providerStatus === 'string' ? metadata.providerStatus : null,
    }
  }

  let lookup: Awaited<ReturnType<typeof getAlrahuzdataTransactionStatus>>
  try {
    lookup = await getAlrahuzdataTransactionStatus(providerReference, transaction.type === 'airtime' ? 'airtime' : 'data')
    if (lookup.providerReference) providerReference = lookup.providerReference
  } catch (error) {
    await updatePendingTransactionMetadata(match.userId, transaction.id, {
      ...metadata,
      providerLastSyncAt: new Date().toISOString(),
      providerLookupError: 'status_lookup_failed',
    })
    throw error
  }

  const providerStatus = lookup.rawStatus
  const checkedAt = new Date().toISOString()
  if (lookup.status === 'unknown' || lookup.status === 'pending') {
    await updatePendingTransactionMetadata(match.userId, transaction.id, {
      ...metadata,
      providerStatus: providerStatus ?? 'PENDING',
      providerLastSyncAt: checkedAt,
    })
    return { reference, checked: true, synced: false, status: 'pending', providerStatus }
  }

  const outcome = lookup.status
  await updatePendingTransactionMetadata(match.userId, transaction.id, {
    ...metadata,
    providerStatus: providerStatus ?? outcome.toUpperCase(),
    providerLastSyncAt: checkedAt,
  })
  const eventId = `alrahuzdata-bill-sync:${providerReference}:${outcome}`
  const recorded = await recordProviderEvent({
    externalEventId: eventId,
    provider: transaction.type === 'airtime' ? 'alrahuzdata_airtime' : 'alrahuzdata_data',
    reference,
    status: providerStatus ?? outcome,
    failureReason: outcome === 'failed' ? lookup.reason : undefined,
    payload: lookup.payload,
  })
  const resolved = await resolvePendingTransactionByReference(reference, outcome)
  if (!resolved) {
    return {
      reference,
      checked: true,
      synced: false,
      status: transaction.status,
      providerStatus,
      reason: 'The transaction could not be settled from its current state.',
    }
  }

  if (resolved.transaction.status !== outcome) {
    return {
      reference,
      checked: true,
      synced: false,
      status: resolved.transaction.status,
      providerStatus,
      reason: 'ALRAHUZDATA reported a result that conflicts with MafitaPay’s recorded transaction status. No balance change was made.',
    }
  }

  await markProviderEventProcessed(eventId)
  if (recorded.inserted) {
    await insertAuditLog({
      userId: resolved.userId,
      actorUserId,
      action: `bill_payment.alrahuzdata_sync_${outcome}`,
      entityType: 'transaction',
      entityId: resolved.transaction.id,
      metadata: { reference, providerReference, providerStatus },
    })
    await appendNotification(resolved.userId, createNotification({
      userId: resolved.userId,
      title: outcome === 'success' ? 'Purchase confirmed' : 'Purchase failed',
      message: outcome === 'success'
        ? `${resolved.transaction.description} has been confirmed by ALRAHUZDATA.`
        : `${resolved.transaction.description} failed and the reserved funds have been released.`,
      type: outcome === 'success' ? 'success' : 'error',
    }), { push: true })
  }

  return {
    reference,
    checked: true,
    synced: true,
    status: outcome,
    providerStatus,
    reason: recorded.inserted ? undefined : 'Provider confirmation was already recorded.',
  }
}

export async function syncPendingAlrahuzdataBills(actorUserId?: string, options?: { userId?: string }) {
  const pending = await listPendingBillTransactions(50, options?.userId)
  const targets = pending.filter(item => (
    item.transaction.metadata?.providerName === 'alrahuzdata'
    && (item.transaction.type === 'data' || item.transaction.type === 'airtime')
    && isDue(item.transaction.metadata?.providerLastSyncAt)
  ))
  const results = await Promise.allSettled(targets.map(item => syncAlrahuzdataBill(item.transaction.reference, actorUserId)))

  return results.reduce((acc, result, index) => {
    if (result.status === 'fulfilled') {
      if (result.value.checked) acc.checked += 1
      if (result.value.synced) acc.synced += 1
      else acc.pending += 1
      acc.results.push({ ...result.value })
    } else {
      acc.failed += 1
      acc.results.push({
        reference: targets[index]?.transaction.reference,
        checked: false,
        synced: false,
        error: result.reason instanceof Error ? result.reason.message : 'ALRAHUZDATA status lookup failed.',
      })
    }
    return acc
  }, {
    checked: 0,
    synced: 0,
    pending: 0,
    failed: 0,
    results: [] as Array<Record<string, unknown>>,
  })
}

let syncTimerStarted = false
let syncPromise: Promise<Awaited<ReturnType<typeof syncPendingAlrahuzdataBills>>> | null = null

export function ensureAlrahuzdataBillSyncScheduler() {
  if (syncTimerStarted) return
  syncTimerStarted = true
  const run = () => {
    if (syncPromise) return
    syncPromise = syncPendingAlrahuzdataBills()
      .catch(error => {
        console.warn('[alrahuzdata-bill-sync] pass failed:', error instanceof Error ? error.message : 'unknown error')
        return { checked: 0, synced: 0, pending: 0, failed: 1, results: [] }
      })
      .finally(() => { syncPromise = null })
  }
  run()
  setInterval(run, BILL_LOOKUP_MIN_GAP_MS)
}
