import { NextResponse } from 'next/server'
import { appendNotification, createNotification, requireAdminUser, unauthorized } from '@/lib/server/auth'
import {
  getAnyTransactionById,
  resolvePendingTransaction,
} from '@/lib/server/data'

export async function PATCH(req: Request, ctx: RouteContext<'/api/admin/transactions/[id]/resolve'>) {
  const admin = await requireAdminUser()
  if (!admin) return unauthorized()

  const { id } = await ctx.params
  const body = await req.json().catch(() => null) as {
    status?: unknown
    reason?: unknown
    providerReference?: unknown
  } | null
  const status = body?.status === 'success' || body?.status === 'failed' ? body.status : null
  const reason = typeof body?.reason === 'string' ? body.reason.trim() : ''
  const providerReference = typeof body?.providerReference === 'string' ? body.providerReference.trim() : ''

  if (!status || reason.length < 10 || reason.length > 500 || providerReference.length > 160) {
    return NextResponse.json({
      error: 'Choose a valid status, enter a reason of 10–500 characters, and keep the provider reference under 160 characters.',
      success: false,
    }, { status: 400 })
  }

  const record = await getAnyTransactionById(id)
  if (!record) return NextResponse.json({ error: 'Transaction not found.', success: false }, { status: 404 })
  const transaction = record.transaction
  if (!['pending', 'processing'].includes(transaction.status)) {
    return NextResponse.json({ error: `Only pending or processing transactions can be manually resolved. This transaction is ${transaction.status}.`, success: false }, { status: 409 })
  }
  if (!['data', 'airtime', 'electric', 'cable', 'education', 'gas', 'insurance', 'water'].includes(transaction.type)
    || transaction.metadata?.settlementKind !== 'provider_bill'
    || transaction.metadata?.settlementFlow !== 'release_locked') {
    return NextResponse.json({ error: 'Manual status resolution is only available for unsettled provider bill purchases.', success: false }, { status: 400 })
  }

  try {
    const resolved = await resolvePendingTransaction(record.userId, transaction.id, status, {
      allowProcessing: true,
      audit: {
        actorUserId: admin.id,
        action: `transaction.${status}_manual`,
        entityType: 'transaction',
        entityId: transaction.id,
        metadata: {
          reference: transaction.reference,
          previousStatus: transaction.status,
          status,
          reason,
          providerReference: providerReference || null,
        },
      },
    })
    if (!resolved) return NextResponse.json({ error: 'The transaction could not be resolved.', success: false }, { status: 404 })
    if (resolved.transaction.status !== status) {
      return NextResponse.json({ error: `The transaction was already updated to ${resolved.transaction.status}. Refresh and review its latest status.`, success: false }, { status: 409 })
    }

    try {
      await appendNotification(record.userId, createNotification({
        userId: record.userId,
        title: status === 'success' ? 'Purchase manually confirmed' : 'Purchase manually failed',
        message: status === 'success'
          ? `${transaction.description} was confirmed by MafitaPay support.`
          : `${transaction.description} was marked failed by MafitaPay support. The reserved funds have been returned to your available balance.`,
        type: status === 'success' ? 'success' : 'error',
      }), { push: true })
    } catch (notificationError) {
      console.error('[admin-transaction-resolution] notification failed', notificationError)
    }

    return NextResponse.json({
      data: { transaction: resolved.transaction, wallet: resolved.wallet },
      success: true,
    })
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : 'Unable to resolve this transaction manually.',
      success: false,
    }, { status: 409 })
  }
}
