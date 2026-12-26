import Link from 'next/link'
import { notFound } from 'next/navigation'
import { ArrowLeft, ArrowDownLeft, ArrowUpRight, ExternalLink } from 'lucide-react'
import {
  AdminPageCard,
  AdminStatusPill,
  AdminTable,
  AdminThead,
  formatDate,
  formatNaira,
} from '@/components/admin/AdminUi'
import { requireAdminPageUser } from '@/lib/server/admin-queries'
import {
  getAnyTransactionById,
  getCryptoOrderByTransactionId,
  getLedgerEntryBalanceSnapshots,
  getProviderEventsByReference,
  getUserById,
} from '@/lib/server/data'
import { getActualNativeFee, getPlatformCryptoCost, getProviderFeeEstimate } from '@/lib/server/crypto-platform-cost'
import { getCryptoDisplaySymbolFromPairId } from '@/lib/crypto-symbols'
import { AdminBillStatusCheck } from '@/components/admin/AdminBillStatusCheck'
import { AdminManualTransactionResolve } from '@/components/admin/AdminManualTransactionResolve'

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded-lg bg-[var(--clay)] px-3 py-3">
      <div className="text-[10px] font-bold uppercase tracking-wide text-[var(--muted)]">{label}</div>
      <div className="mt-1 break-words text-sm font-semibold text-[var(--text)]">{children}</div>
    </div>
  )
}

function safeMetadata(transaction: NonNullable<Awaited<ReturnType<typeof getAnyTransactionById>>>['transaction']) {
  const metadata = transaction.metadata ?? {}
  const allowed = [
    ['providerName', 'Provider'],
    ['providerReference', 'Provider reference'],
    ['network', 'Network'],
    ['assetSymbol', 'Asset'],
    ['chainName', 'Chain'],
    ['txHash', 'Blockchain reference'],
  ] as const

  return allowed.flatMap(([key, label]) => {
    const value = key === 'network'
      ? metadata.network ?? (['data', 'airtime'].includes(transaction.type) ? metadata.provider : undefined)
      : metadata[key]
    return typeof value === 'string' && value.trim() ? [{ key, label, value: value.trim() }] : []
  })
}

function getTransactionRecipient(transaction: NonNullable<Awaited<ReturnType<typeof getAnyTransactionById>>>['transaction']) {
  if (transaction.recipient?.trim()) return transaction.recipient.trim()

  const metadata = transaction.metadata ?? {}
  const destinationKeys = [
    'account',
    'walletAddress',
    'depositAddress',
    'recipientAddress',
    'destinationAddress',
    'phoneNumber',
    'mobileNumber',
  ]

  for (const key of destinationKeys) {
    const value = metadata[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }

  return '—'
}

export default async function AdminTransactionDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdminPageUser()
  const { id } = await params
  const record = await getAnyTransactionById(id)
  if (!record) notFound()

  const [customer, ledgerSnapshots, cryptoOrder] = await Promise.all([
    getUserById(record.userId),
    getLedgerEntryBalanceSnapshots([{ userId: record.userId, transactionId: record.transaction.id }]),
    record.transaction.type === 'crypto_buy' ? getCryptoOrderByTransactionId(record.transaction.id) : Promise.resolve(null),
  ])
  const metadata = safeMetadata(record.transaction)
  const references = [...new Set([
    record.transaction.reference,
    typeof record.transaction.metadata?.providerReference === 'string' ? record.transaction.metadata.providerReference : '',
    typeof record.transaction.metadata?.txRef === 'string' ? record.transaction.metadata.txRef : '',
  ].map(value => value.trim()).filter(Boolean))]
  const providerEvents = (await Promise.all(references.map(reference => getProviderEventsByReference(reference))))
    .flat()
    .filter((event, index, events) => events.findIndex(candidate => candidate.id === event.id) === index)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  const transaction = record.transaction
  const transactionRecipient = getTransactionRecipient(transaction)
  const ledgerEntries = ledgerSnapshots.map(snapshot => snapshot.entry)
  const availableBalanceSnapshots = ledgerSnapshots.filter(snapshot => snapshot.entry.asset === 'NGN' && snapshot.entry.account === 'available')
  const availableBalanceBefore = availableBalanceSnapshots[0]?.balanceBefore ?? null
  const availableBalanceAfter = availableBalanceSnapshots.at(-1)?.balanceAfter ?? null
  const billProviderName = transaction.metadata?.providerName === 'asbdata' || transaction.metadata?.providerName === 'bardetech' || transaction.metadata?.providerName === 'alrahuzdata' || transaction.metadata?.providerName === 'bilalsadasub'
    ? transaction.metadata.providerName
    : null
  const isPendingProviderBill = transaction.status === 'pending'
    && (transaction.type === 'data' || transaction.type === 'airtime')
    && transaction.metadata?.settlementKind === 'provider_bill'
    && billProviderName !== null
  const canManuallyResolveProviderBill = ['pending', 'processing'].includes(transaction.status)
    && transaction.metadata?.settlementKind === 'provider_bill'
    && transaction.metadata?.settlementFlow === 'release_locked'
  const isCredit = ['deposit', 'transfer_in', 'crypto_sell', 'referral_bonus', 'reward_bonus', 'admin_credit', 'p2p_deposit'].includes(transaction.type)
  const platformCost = cryptoOrder?.side === 'buy' ? getPlatformCryptoCost(cryptoOrder) : null
  const providerFees = cryptoOrder?.side === 'buy' ? getProviderFeeEstimate(cryptoOrder) : []
  const actualNativeFees = cryptoOrder?.side === 'buy' ? getActualNativeFee(cryptoOrder) ?? [] : []
  const costFeeNgn = providerFees.reduce((sum, fee) => sum + (fee.amountNgn ?? 0), 0)
    + actualNativeFees.reduce((sum, fee) => sum + (fee.amountNgnEstimate ?? 0), 0)
  const deliveredPrincipalNgn = cryptoOrder?.status === 'failed' || cryptoOrder?.status === 'expired'
    ? 0
    : platformCost?.principalNgn ?? 0
  const trackedPlatformCostNgn = platformCost ? deliveredPrincipalNgn + costFeeNgn : null
  const cryptoSpreadEstimateNgn = cryptoOrder?.status === 'fulfilled' && trackedPlatformCostNgn !== null
    ? cryptoOrder.amountNgn - trackedPlatformCostNgn
    : null
  const purchaseEconomics = transaction.metadata?.purchaseEconomics && typeof transaction.metadata.purchaseEconomics === 'object'
    ? transaction.metadata.purchaseEconomics as Record<string, unknown>
    : null
  const hasPurchaseEconomics = ['airtime', 'data', 'electric', 'cable', 'education', 'gas', 'insurance', 'water'].includes(transaction.type)
  const isPlanPurchase = typeof transaction.metadata?.providerPlanId === 'string'
    && typeof transaction.metadata.providerBaseAmount === 'number'
  const billSaleNgn = typeof purchaseEconomics?.saleNgn === 'number'
    ? purchaseEconomics.saleNgn
    : typeof transaction.metadata?.amount === 'number' ? transaction.metadata.amount : Math.abs(transaction.amount)
  const billCostNgn = typeof purchaseEconomics?.providerCostNgn === 'number'
    ? purchaseEconomics.providerCostNgn
    : isPlanPurchase ? transaction.metadata?.providerBaseAmount as number : null
  const billSpreadNgn = typeof purchaseEconomics?.spreadNgn === 'number'
    ? purchaseEconomics.spreadNgn
    : billCostNgn !== null ? billSaleNgn - billCostNgn : null

  return (
    <div className="space-y-4">
      <Link href="/admin/transactions" className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--muted)] hover:text-[var(--gold2)]">
        <ArrowLeft size={16} /> Transactions
      </Link>

      <section className="rounded-lg border border-[var(--border)] bg-[var(--coal)] p-4 shadow-[0_10px_30px_-18px_rgba(0,0,0,0.55)] sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-bold text-[var(--text)] sm:text-2xl">{transaction.description || transaction.type}</h2>
              <AdminStatusPill status={transaction.status} />
            </div>
            <p className="mt-1 break-all font-mono text-xs text-[var(--muted)]">{transaction.reference}</p>
          </div>
          <div className={`flex items-center gap-2 font-mono text-2xl font-bold ${isCredit ? 'text-[var(--green2)]' : 'text-[var(--text)]'}`}>
            {isCredit ? <ArrowDownLeft size={20} /> : <ArrowUpRight size={20} />}
            {isCredit ? '+' : '−'}{formatNaira(transaction.amount)}
          </div>
        </div>
        {transaction.status === 'failed' && transaction.metadata?.failureReason && typeof transaction.metadata.failureReason === 'string' ? (
          <div className="mt-4 rounded-lg border border-[rgba(196,52,26,.25)] bg-[rgba(196,52,26,.08)] px-3 py-2 text-sm text-[var(--red2)]">
            {transaction.metadata.failureReason}
          </div>
        ) : null}
      </section>

      {isPendingProviderBill ? (
        <AdminPageCard title="Provider status check" description={`Pending ${billProviderName === 'asbdata' ? 'ASBDATA' : 'Bardetech'} data and airtime purchases are checked automatically. You can also request a fresh lookup now.`}>
          <div className="p-4">
            {typeof transaction.metadata?.providerReference === 'string'
              && transaction.metadata.providerReference.trim()
              && transaction.metadata.providerReference !== transaction.reference
              ? <AdminBillStatusCheck transactionId={transaction.id} providerName={billProviderName} />
              : <p className="text-sm text-[var(--muted)]">{billProviderName === 'asbdata' ? 'ASBDATA' : 'Bardetech'} did not return a provider transaction ID for this request. Automatic lookup is unavailable for this purchase; support may need to confirm it directly with the provider.</p>}
          </div>
        </AdminPageCard>
      ) : null}

      {canManuallyResolveProviderBill ? (
        <AdminPageCard
          title="Manual status fallback"
          description="For a provider outcome that automatic status checks could not confirm. The decision and reason are recorded in the audit log."
        >
          <div className="p-4">
            <AdminManualTransactionResolve transactionId={transaction.id} />
          </div>
        </AdminPageCard>
      ) : null}

      {transaction.type === 'crypto_buy' && (
        <AdminPageCard
          title="Platform delivery cost"
          description="Buy only · crypto value uses the saved market rate. Delivery fees are included only when the provider or chain reports them."
        >
          {!cryptoOrder ? (
            <div className="p-4 text-sm text-[var(--muted)]">No matching crypto buy order was found.</div>
          ) : !platformCost ? (
            <div className="p-4 text-sm text-[var(--muted)]">No cost snapshot was recorded for this order. New buy orders will save one.</div>
          ) : (
            <div className="space-y-3 p-4">
              <div className="grid gap-2 sm:grid-cols-2">
                <Detail label="Crypto replacement value · estimate">{cryptoOrder.status === 'failed' || cryptoOrder.status === 'expired' ? 'Not delivered' : formatNaira(platformCost.principalNgn)}</Detail>
                <Detail label={cryptoOrder.status === 'failed' || cryptoOrder.status === 'expired' ? 'Tracked delivery fees' : 'Total tracked cost · estimate'}>{formatNaira(trackedPlatformCostNgn ?? costFeeNgn)}</Detail>
                <Detail label="Customer price for crypto">{formatNaira(cryptoOrder.amountNgn)}</Detail>
                <Detail label="Estimated spread after tracked delivery costs">{cryptoSpreadEstimateNgn === null ? 'Available after successful delivery and cost sync' : formatNaira(cryptoSpreadEstimateNgn)}</Detail>
              </div>
              <p className="text-xs text-[var(--muted)]">
                Based on {cryptoOrder.cryptoAmount.toLocaleString('en-NG', { maximumFractionDigits: 10 })} {getCryptoDisplaySymbolFromPairId(cryptoOrder.pairId)} at ₦{platformCost.assetMarketRateNgn.toLocaleString('en-NG', { maximumFractionDigits: 4 })} per unit ({platformCost.assetMarketRateSource} market snapshot).
              </p>
              {providerFees.length > 0 || actualNativeFees.length > 0 ? (
                <div className="rounded-lg border border-[var(--border)]">
                  <div className="border-b border-[var(--border)] px-3 py-2 text-xs font-bold uppercase tracking-wide text-[var(--muted)]">Delivery fee data</div>
                  <div className="divide-y divide-[var(--border)]">
                    {providerFees.map(fee => (
                      <div key={fee.id} className="flex flex-wrap justify-between gap-2 px-3 py-2 text-sm">
                        <span className="capitalize text-[var(--text2)]">Li.Fi quote · {fee.type} estimate{fee.count > 1 ? ` (${fee.count} items combined)` : ''}</span>
                        <span className="font-mono text-[var(--text)]">
                          {fee.amountNgn !== null ? formatNaira(fee.amountNgn) : `${fee.amount ?? '—'} ${fee.symbol ?? ''}`}
                        </span>
                      </div>
                    ))}
                    {actualNativeFees.map((fee, index) => (
                      <div key={`${fee.symbol}-${index}`} className="flex flex-wrap justify-between gap-2 px-3 py-2 text-sm">
                        <span className="text-[var(--text2)]">Actual on-chain gas</span>
                        <span className="font-mono text-[var(--text)]">
                          {fee.amount.toLocaleString('en-NG', { maximumFractionDigits: 12 })} {fee.symbol}
                          {fee.amountNgnEstimate !== null ? ` · ${formatNaira(fee.amountNgnEstimate)} est.` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="rounded-lg bg-[var(--clay)] px-3 py-2 text-xs text-[var(--muted)]">
                  Delivery fees are not yet available for this execution rail. The tracked amount currently includes the crypto replacement estimate only.
                </p>
              )}
              <p className="text-[11px] text-[var(--muted)]">The total is an estimate: it combines market replacement value with reported quote fees and actual chain gas where available. Any naira conversion for chain gas uses the saved market rate. Customer network-fee recovery is excluded.</p>
            </div>
          )}
        </AdminPageCard>
      )}

      {hasPurchaseEconomics && (
        <AdminPageCard title="Purchase economics" description="Automatically saved from the vendor plan price used when this purchase was submitted.">
          <div className="grid gap-2 p-4 sm:grid-cols-3">
            <Detail label="Customer price">{formatNaira(billSaleNgn)}</Detail>
            <Detail label={billCostNgn === null ? 'Provider cost' : 'Provider catalog cost'}>{billCostNgn === null ? 'Not reported for this provider' : formatNaira(billCostNgn)}</Detail>
            <Detail label={billSpreadNgn === null ? 'Spread' : 'Spread from provider catalog cost'}>{billSpreadNgn === null ? 'Unavailable until provider cost is reported' : formatNaira(billSpreadNgn)}</Detail>
            {billCostNgn !== null ? <p className="sm:col-span-3 text-xs text-[var(--muted)]">This is the vendor catalog cost and app retail price captured at purchase time. It is a quoted cost, not a confirmed provider settlement debit.</p> : null}
          </div>
        </AdminPageCard>
      )}

      <div className="grid gap-4 xl:grid-cols-[1.1fr_.9fr]">
        <AdminPageCard title="Transaction details">
          <div className="grid gap-2 p-4 sm:grid-cols-2">
            <Detail label="Type">{transaction.type.replaceAll('_', ' ')}</Detail>
            <Detail label="Created">{formatDate(transaction.createdAt)}</Detail>
            <Detail label="Transaction ID"><span className="font-mono text-xs">{transaction.id}</span></Detail>
            <Detail label="Fee">{formatNaira(transaction.fee)}</Detail>
            <Detail label="Available balance before">{availableBalanceBefore === null ? 'Unavailable' : formatNaira(availableBalanceBefore)}</Detail>
            <Detail label="Available balance after">{availableBalanceAfter === null ? 'Unavailable' : formatNaira(availableBalanceAfter)}</Detail>
            <Detail label="Recipient number / address">{transactionRecipient}</Detail>
            <Detail label="Narration">{transaction.narration || '—'}</Detail>
            {metadata.map(item => (
              <Detail key={item.key} label={item.label}>{item.value}</Detail>
            ))}
          </div>
        </AdminPageCard>

        <AdminPageCard title="Customer" actions={customer ? (
          <Link href={`/admin/users?q=${encodeURIComponent(record.userId)}`} className="inline-flex items-center gap-1 text-sm font-semibold text-[var(--gold2)] hover:underline">
            View user <ExternalLink size={14} />
          </Link>
        ) : undefined}>
          {customer ? (
            <div className="grid gap-2 p-4 sm:grid-cols-2">
              <Detail label="Name">{customer.name}</Detail>
              <Detail label="Account status">{customer.accountStatus}</Detail>
              <Detail label="Email">{customer.email || '—'}</Detail>
              <Detail label="Phone">{customer.phone || '—'}</Detail>
              <Detail label="User ID"><span className="font-mono text-xs">{customer.id}</span></Detail>
              <Detail label="Joined">{formatDate(customer.createdAt)}</Detail>
            </div>
          ) : <div className="p-4 text-sm text-[var(--muted)]">Customer record is unavailable.</div>}
        </AdminPageCard>
      </div>

      <AdminPageCard title="Ledger entries" description="Balance postings recorded for this transaction.">
        {ledgerEntries.length === 0 ? (
          <div className="p-4 text-sm text-[var(--muted)]">No ledger entries are linked to this transaction.</div>
        ) : (
          <AdminTable>
            <AdminThead columns={['Asset', 'Account', 'Direction', 'Amount', 'Balance before', 'Balance after', 'Description', 'Date']} />
            <tbody className="divide-y divide-[var(--border)]">
              {ledgerSnapshots.map(({ entry, balanceBefore, balanceAfter }) => (
                <tr key={entry.id} className="hover:bg-[var(--clay)]">
                  <td className="px-4 py-3 text-sm font-semibold text-[var(--text)]">{entry.asset}</td>
                  <td className="px-4 py-3 text-sm capitalize text-[var(--text2)]">{entry.account}</td>
                  <td className={`px-4 py-3 text-sm font-semibold capitalize ${entry.direction === 'credit' ? 'text-[var(--green2)]' : 'text-[var(--red2)]'}`}>{entry.direction}</td>
                  <td className="px-4 py-3 font-mono text-sm text-[var(--text)]">{entry.asset === 'NGN' ? formatNaira(entry.amount) : entry.amount.toLocaleString('en-NG')}</td>
                  <td className="px-4 py-3 whitespace-nowrap font-mono text-xs text-[var(--text2)]">{entry.asset === 'NGN' ? formatNaira(balanceBefore) : balanceBefore.toLocaleString('en-NG')}</td>
                  <td className="px-4 py-3 whitespace-nowrap font-mono text-xs text-[var(--text2)]">{entry.asset === 'NGN' ? formatNaira(balanceAfter) : balanceAfter.toLocaleString('en-NG')}</td>
                  <td className="px-4 py-3 text-sm text-[var(--muted)]">{entry.description || '—'}</td>
                  <td className="px-4 py-3 text-xs text-[var(--muted)]">{formatDate(entry.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        )}
      </AdminPageCard>

      <AdminPageCard title="Provider events" description="Webhook events matched to this transaction reference.">
        {providerEvents.length === 0 ? (
          <div className="p-4 text-sm text-[var(--muted)]">No matching provider events.</div>
        ) : (
          <AdminTable>
            <AdminThead columns={['Provider', 'Reference', 'Event ID', 'Status', 'Retries', 'Failure', 'Date']} />
            <tbody className="divide-y divide-[var(--border)]">
              {providerEvents.map(event => (
                <tr key={event.id} className="hover:bg-[var(--clay)]">
                  <td className="px-4 py-3 text-sm font-semibold text-[var(--text)]">{event.provider}</td>
                  <td className="max-w-48 break-all px-4 py-3 font-mono text-xs text-[var(--text2)]">{event.reference}</td>
                  <td className="max-w-48 break-all px-4 py-3 font-mono text-xs text-[var(--muted)]">{event.externalEventId || '—'}</td>
                  <td className="px-4 py-3"><AdminStatusPill status={event.status} /></td>
                  <td className="px-4 py-3 text-sm text-[var(--text2)]">{event.retryCount ?? 0}</td>
                  <td className="max-w-64 px-4 py-3 text-xs text-[var(--red2)]">{event.failureReason || '—'}</td>
                  <td className="px-4 py-3 text-xs text-[var(--muted)]">{formatDate(event.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        )}
      </AdminPageCard>
    </div>
  )
}
