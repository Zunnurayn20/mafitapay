'use client'
import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Card, CardHeader, CardTitle } from '@/components/ui/Card'
import { Button } from '@/components/ui/Button'
import { AssetLogo } from '@/components/ui/AssetLogo'
import { Skeleton } from '@/components/ui/Skeleton'
import { Modal } from '@/components/ui/Modal'
import { TransactionReceiptSheet } from '@/components/transactions/TransactionReceiptSheet'
import { useCryptoAssets, useCryptoAssetsRefreshing } from '@/lib/client/catalogs'
import { useAppStore } from '@/store'
import { formatNGN, formatPercentChange, formatUSDAdaptive, fmtDate } from '@/lib/utils'
import { formatCryptoQuantity, formatTransactionTitle } from '@/lib/transaction-title'
import { getNetworkFallbackLabel, getNetworkIconUrl } from '@/lib/crypto-networks'
import { getCryptoDisplaySymbolFromPairId } from '@/lib/crypto-symbols'
import type { CryptoAsset, CryptoOrder, DepositIntent, PayoutRequest, Transaction } from '@/types'

function isStablecoin(symbol: string) {
  return new Set(['USDT', 'USDC', 'DAI', 'FDUSD', 'TUSD', 'BUSD', 'USDE']).has(symbol.toUpperCase())
}

type AssetGroup = {
  symbol: string
  name: string
  icon: string
  options: CryptoAsset[]
  representative: CryptoAsset
}

function pickRepresentative(options: CryptoAsset[]) {
  /** Prefer mainnet for display (e.g. ETH Ethereum over ETH Arbitrum/Base). */
  function rank(item: CryptoAsset) {
    const network = item.network.trim().toLowerCase()
    const isMainnet =
      item.id === 'ETH_ETHEREUM'
      || network === 'ethereum'
      || network === 'mainnet'
    const pricing =
      item.pricingSource === 'live' ? 3
      : item.pricingSource === 'backup' ? 2
      : 1
    // Mainnet first, then live pricing, then Base before other L2s
    const networkTier =
      isMainnet ? 100
      : network === 'base' ? 40
      : network === 'bsc' ? 35
      : network === 'solana' ? 30
      : network === 'robinhood' ? 38
      : network === 'arbitrum' || network === 'optimism' || network === 'linea' ? 36
      : 10
    return networkTier * 10 + pricing
  }

  return options.reduce((best, asset) => (rank(asset) > rank(best) ? asset : best), options[0])
}

export default function CryptoPage() {
  const { transactions } = useAppStore()
  const router = useRouter()
  const assets = useCryptoAssets()
  const refreshingAssets = useCryptoAssetsRefreshing()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [networkPickerSymbol, setNetworkPickerSymbol] = useState<string | null>(null)
  const [networkPickerMode, setNetworkPickerMode] = useState<'buy' | 'sell'>('buy')
  const [detail, setDetail] = useState<{
    transaction: Transaction
    cryptoOrder: CryptoOrder | null
    depositIntent: DepositIntent | null
    payoutRequest: PayoutRequest | null
    timeline: Array<{ label: string; at: string; tone: string }>
  } | null>(null)
  const cryptoTxs = transactions.filter(tx => tx.type.startsWith('crypto'))
  const shouldMaskStaleSnapshot = refreshingAssets && assets.some(asset => asset.pricingSource !== 'live')

  const assetGroups = useMemo<AssetGroup[]>(() => {
    const groups = new Map<string, CryptoAsset[]>()
    for (const asset of assets.filter(item => item.buyEnabled !== false)) {
      const key = asset.symbol.toUpperCase()
      const current = groups.get(key) ?? []
      current.push(asset)
      groups.set(key, current)
    }
    return Array.from(groups.entries())
      .map(([symbol, options]) => {
        const sorted = [...options].sort((a, b) => a.network.localeCompare(b.network))
        const representative = pickRepresentative(sorted)
        return {
          symbol,
          name: representative.name,
          icon: representative.icon,
          options: sorted,
          representative,
        }
      })
      .sort((a, b) => a.symbol.localeCompare(b.symbol))
  }, [assets])

  const marketStripAssets = useMemo(
    () => assetGroups
      .filter(group => isStablecoin(group.symbol))
      .map(group => group.representative),
    [assetGroups],
  )

  const recentlyPurchasedAssets = useMemo(() => {
    const buyableById = new Map(assets
      .filter(asset => asset.buyEnabled !== false)
      .map(asset => [asset.id, asset]))
    const seen = new Set<string>()
    const recent: CryptoAsset[] = []

    for (const transaction of cryptoTxs) {
      if (transaction.type !== 'crypto_buy' || transaction.status === 'failed') continue
      const pairId = transaction.metadata?.pairId
      if (typeof pairId !== 'string' || seen.has(pairId)) continue
      const asset = buyableById.get(pairId)
      if (!asset) continue
      seen.add(pairId)
      recent.push(asset)
      if (recent.length === 6) break
    }

    return recent
  }, [assets, cryptoTxs])

  const networkPickerGroup = assetGroups.find(group => group.symbol === networkPickerSymbol) ?? null

  function openTradeForAsset(asset: CryptoAsset, mode: 'buy' | 'sell') {
    setNetworkPickerSymbol(null)
    router.push(`/crypto/${mode}?pair=${encodeURIComponent(asset.id)}&from=%2Fcrypto`)
  }

  function handleAssetGroupClick(group: AssetGroup, mode: 'buy' | 'sell' = 'buy') {
    if (group.options.length === 1) {
      openTradeForAsset(group.options[0], mode)
      return
    }
    setNetworkPickerMode(mode)
    setNetworkPickerSymbol(group.symbol)
  }
  const formatMarketUsd = (symbol: string, marketPriceUsd: number | undefined, pricingSource?: 'live' | 'backup' | 'safe') => {
    if (isStablecoin(symbol)) return '$1'
    if (shouldMaskStaleSnapshot && pricingSource !== 'live') return 'Refreshing…'
    if ((!marketPriceUsd || marketPriceUsd <= 0) || pricingSource === 'safe') return 'Live unavailable'
    return formatUSDAdaptive(marketPriceUsd)
  }
  const getDetailNetwork = () => {
    const network = detail?.transaction.metadata?.network
    return typeof network === 'string' && network.trim() ? network : 'Unknown'
  }

  async function openTradeDetail(id: string) {
    setSelectedId(id)
    setLoadingDetail(true)
    try {
      const response = await fetch(`/api/transactions/${encodeURIComponent(id)}`, {
        credentials: 'include',
      })
      const payload = await response.json()
      if (!response.ok || payload.success === false) {
        throw new Error(payload.error || 'Failed to load transaction detail.')
      }
      setDetail(payload.data)
    } catch {
      setDetail(null)
      setSelectedId(null)
    } finally {
      setLoadingDetail(false)
    }
  }

  function closeTradeDetail() {
    setSelectedId(null)
    setDetail(null)
    setLoadingDetail(false)
  }

  const showMarketSkeleton = assets.length === 0 && refreshingAssets
  return (
    <>
    <div className="space-y-6">
      {/* Fixed dark strip in both themes (does not follow light-mode coal/clay tokens). */}
      <div
        className="flex items-start justify-between gap-4 rounded-xl border border-[#3f3428] px-4 py-4 sm:px-5 lg:px-6"
        style={{
          background:
            'linear-gradient(135deg, #0c0907 0%, #18130f 42%, #2a1f14 72%, #18130f 100%)',
        }}
      >
        <div className="min-w-0 flex-1">
          <div className="mb-2 flex items-center gap-2">
            <div className="text-[8px] font-bold uppercase tracking-[1.2px] text-[#8d7b66]">Stablecoin rates</div>
            {refreshingAssets && (
              <div className="border border-[rgba(46,170,92,.2)] bg-[rgba(46,170,92,.08)] px-2 py-0.5 text-[8px] font-bold uppercase tracking-[.8px] text-[#48cc78]">
                Refreshing Market…
              </div>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {showMarketSkeleton ? Array.from({ length: 4 }).map((_, index) => (
              <div key={`market-skeleton-${index}`} className="space-y-1.5">
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-3 w-4/5" />
              </div>
            )) : marketStripAssets.map(a => (
              <div key={a.id}>
                <div className="flex items-center gap-1.5">
                  <AssetLogo
                    src={a.icon}
                    alt={`${a.symbol} logo`}
                    fallback={a.symbol.slice(0, 1)}
                    className="flex h-5 w-5 flex-shrink-0 items-center justify-center overflow-hidden rounded-full border border-[#3f3428] bg-[rgba(255,255,255,.03)]"
                    imgClassName="h-4 w-4 object-contain"
                    textClassName="font-display text-[10px] font-bold text-[#e0c48a]"
                  />
                  <div className="truncate text-[11px] font-bold text-[#e0c48a]">{a.symbol}</div>
                </div>
                <div className="mt-1 truncate font-mono text-[12px] font-bold text-[#f0e8dd]">
                  {formatMarketUsd(a.symbol, a.marketPriceUsd, a.pricingSource)}
                  {' = '}
                  <span className="text-[#48cc78]">
                    {shouldMaskStaleSnapshot && a.pricingSource !== 'live'
                      ? 'Refreshing…'
                      : a.pricingSource === 'safe' || !a.buyRate || a.buyRate <= 0
                        ? 'Rate unavailable'
                        : formatNGN(a.buyRate)}
                  </span>
                </div>
                <div className="mt-1 flex items-center gap-1">
                  <div className={`text-[7px] font-bold uppercase ${a.pricingSource === 'live' ? 'text-[#48cc78]' : a.pricingSource === 'backup' ? 'text-[#d9a441]' : 'text-[#e05030]'}`}>
                    {a.pricingSource === 'live' ? 'Live buy rate' : a.pricingSource === 'backup' ? 'Cached buy rate' : 'Unavailable'}
                  </div>
                  <div className={`truncate text-[8px] ${a.change24h >= 0 ? 'text-[#48cc78]' : 'text-[#e05030]'}`}>
                    {a.change24h >= 0 ? '▲' : '▼'} {formatPercentChange(a.change24h)}
                  </div>
                  <div className={`text-[7px] ${a.refreshDirection === 'up' ? 'text-[#48cc78]' : a.refreshDirection === 'down' ? 'text-[#e05030]' : 'text-[#8d7b66]'}`}>
                    {a.refreshDirection === 'up' ? '↗' : a.refreshDirection === 'down' ? '↘' : '•'}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
        <div className="flex shrink-0">
          <Button variant="secondary" className="rounded-lg" onClick={() => router.push('/crypto/sell?from=%2Fcrypto')} size="sm">Sell Crypto</Button>
        </div>
      </div>

      {recentlyPurchasedAssets.length > 0 && (
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-3 px-1">
            <CardTitle>Recently purchased</CardTitle>
            <div className="text-[8px] font-medium text-[var(--muted)]">Tap to buy again</div>
          </div>
          <div className="crypto-recent-assets flex gap-2 overflow-x-auto">
            {recentlyPurchasedAssets.map(asset => (
              <button
                key={asset.id}
                type="button"
                onClick={() => openTradeForAsset(asset, 'buy')}
                className="flex min-w-[150px] items-center gap-2.5 rounded-lg border border-[var(--border)] bg-[var(--coal)] px-3 py-2.5 text-left transition-colors hover:border-[var(--gold2)]"
              >
                <AssetLogo
                  src={asset.icon}
                  alt={`${asset.symbol} logo`}
                  fallback={asset.symbol.slice(0, 1)}
                  className="flex h-9 w-9 flex-shrink-0 items-center justify-center overflow-hidden"
                  imgClassName="h-8 w-8 object-contain"
                  textClassName="font-display text-sm font-bold text-[var(--gold2)]"
                />
                <span className="min-w-0">
                  <span className="block truncate text-[11px] font-bold text-[var(--text)]">{asset.symbol}</span>
                  <span className="mt-0.5 block truncate text-[9px] text-[var(--muted)]">{asset.network}</span>
                </span>
                <span
                  aria-label={`24-hour price ${asset.change24h >= 0 ? 'up' : 'down'} ${formatPercentChange(asset.change24h)}`}
                  className={`ml-auto flex flex-shrink-0 items-center gap-1 text-[9px] font-semibold ${asset.change24h >= 0 ? 'text-[var(--green2)]' : 'text-[var(--red2)]'}`}
                >
                  <span aria-hidden="true">{asset.change24h >= 0 ? '↗' : '↘'}</span>
                  {formatPercentChange(asset.change24h)}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      <div className="grid gap-6 xl:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Assets</CardTitle>
            <div className="text-[8px] font-bold text-[var(--muted)] bg-[var(--clay)] border border-[var(--border)] px-2 py-1">Live when available</div>
          </CardHeader>
          {showMarketSkeleton ? Array.from({ length: 6 }).map((_, index) => (
            <div key={`asset-skeleton-${index}`} className="flex items-center gap-3 border-b border-[var(--border)] px-5 py-4 last:border-0">
              <Skeleton className="h-14 w-14 flex-shrink-0" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-3 w-24" />
              </div>
              <div className="mr-4 space-y-2 text-right">
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-3 w-20" />
              </div>
              <Skeleton className="h-8 w-16" />
            </div>
          )) : assetGroups.map(group => {
            const a = group.representative
            const multiNetwork = group.options.length > 1
            return (
              <div
                key={group.symbol}
                className="flex cursor-pointer items-center gap-2.5 border-b border-[var(--border)] px-3 py-3 transition-colors last:border-0 hover:bg-[var(--clay)] sm:gap-3 sm:px-5 sm:py-4"
                onClick={() => handleAssetGroupClick(group, 'buy')}
              >
                <AssetLogo
                  src={a.icon}
                  alt={`${a.symbol} logo`}
                  fallback={a.symbol.slice(0, 1)}
                  className="flex h-11 w-11 flex-shrink-0 items-center justify-center overflow-hidden sm:h-14 sm:w-14"
                  imgClassName="h-9 w-9 object-contain sm:h-12 sm:w-12"
                  textClassName="font-display text-xl font-bold text-[var(--gold2)] sm:text-2xl"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12px] font-bold text-[var(--gold2)] sm:text-[14px]">
                    {group.name} ({group.symbol})
                  </div>
                  <div className="mt-0.5 truncate text-[8px] font-medium text-[var(--text2)] sm:mt-1 sm:text-[9px]">
                    {multiNetwork ? `${group.options.length} networks` : a.network}
                  </div>
                </div>
                <div className="min-w-0 text-right">
                  <div className="truncate font-mono text-[11px] font-bold text-[var(--text)] sm:text-[13px]">
                    {formatMarketUsd(a.symbol, a.marketPriceUsd, a.pricingSource)}
                  </div>
                  <div className="mt-0.5 font-mono text-[8px] text-[var(--muted)] sm:mt-1">
                    {formatNGN(a.buyRate)}
                  </div>
                </div>
                <div className="w-[3.2rem] flex-shrink-0 text-right sm:w-[3.75rem]">
                  <div className={`text-[8px] sm:text-[9px] ${a.change24h >= 0 ? 'text-[var(--green2)]' : 'text-[var(--red2)]'}`}>
                    {a.change24h >= 0 ? '▲' : '▼'} {formatPercentChange(a.change24h)}
                  </div>
                  <div className={`mt-0.5 text-[7px] sm:mt-1 sm:text-[8px] ${a.refreshDirection === 'up' ? 'text-[var(--green2)]' : a.refreshDirection === 'down' ? 'text-[var(--red2)]' : 'text-[var(--muted)]'}`}>
                    {a.refreshDirection === 'up' ? '↗' : a.refreshDirection === 'down' ? '↘' : '•'}
                  </div>
                </div>
              </div>
            )
          })}
        </Card>

        <Card>
          <CardHeader><CardTitle>Trade History</CardTitle></CardHeader>
        {cryptoTxs.length === 0 ? (
          <div className="py-14 text-center text-[var(--muted)] text-[12px]">
            <div className="text-[28px] mb-3">₿</div>
            No crypto trades yet. Buy or deposit to get started.
          </div>
        ) : cryptoTxs.map(tx => (
            <button key={tx.id} type="button" onClick={() => void openTradeDetail(tx.id)} className="flex w-full items-center gap-3 px-5 py-4 border-b border-[var(--border)] last:border-0 text-left transition-colors hover:bg-[var(--clay)]">
              {(() => {
                const pairId = typeof tx.metadata?.pairId === 'string' ? tx.metadata.pairId : ''
                const asset = pairId ? assets.find(item => item.id === pairId) : undefined
                return asset ? (
                  <AssetLogo
                    src={asset.icon}
                    alt={`${asset.symbol} logo`}
                    fallback={asset.symbol.slice(0, 1)}
                    className="w-10 h-10 bg-[rgba(79,70,229,.1)] border border-[var(--border)] flex items-center justify-center flex-shrink-0 overflow-hidden"
                    imgClassName="h-7 w-7 object-contain"
                    textClassName="font-display font-bold text-lg text-[var(--gold2)]"
                  />
                ) : (
                  <div className="w-10 h-10 bg-[rgba(79,70,229,.1)] border border-[var(--border)] flex items-center justify-center font-display font-bold text-lg text-[var(--gold2)] flex-shrink-0">₿</div>
                )
              })()}
              <div className="flex-1">
                <div className="text-[13px] font-semibold text-[var(--text)]">{formatTransactionTitle(tx)}</div>
                <div className="text-[9px] text-[var(--muted)] font-mono">{fmtDate(tx.createdAt)}</div>
              </div>
              <div className={`text-[13px] font-bold font-mono ${tx.amount > 0 ? 'text-[var(--green2)]' : 'text-[var(--text2)]'}`}>
                {tx.amount > 0 ? '+' : ''}{formatNGN(tx.amount)}
              </div>
            </button>
          ))}
        </Card>
      </div>

      <Modal
        open={Boolean(selectedId)}
        onClose={closeTradeDetail}
        title={detail ? formatTransactionTitle(detail.transaction) : 'Trade Detail'}
        subtitle={detail ? detail.transaction.reference : undefined}
        size="lg"
        className="max-w-3xl"
      >
        {loadingDetail && (
          <div className="p-8 text-center">
            <div className="spinner mx-auto mb-4" />
            <div className="text-[12px] text-[var(--text)]">Loading trade detail…</div>
          </div>
        )}

        {!loadingDetail && detail && (
          <div className="p-6 space-y-4">
            <TransactionReceiptSheet
              id="crypto-trade-receipt"
              transaction={detail.transaction}
              title={formatTransactionTitle(detail.transaction)}
              details={[
                { label: 'Wallet address', value: detail.cryptoOrder?.walletAddress || 'Not available', mono: true },
                ...(detail.cryptoOrder ? [
                  { label: 'Asset', value: `${formatCryptoQuantity(detail.cryptoOrder.cryptoAmount)} ${getCryptoDisplaySymbolFromPairId(detail.cryptoOrder.pairId)}` },
                  { label: 'Rate', value: formatNGN(detail.cryptoOrder.unitRate) },
                  { label: 'Network', value: getDetailNetwork() },
                  { label: 'Execution', value: detail.cryptoOrder.executionStatus || 'Pending' },
                  ...(detail.cryptoOrder.destinationTxHash ? [{ label: 'Destination transaction', value: detail.cryptoOrder.destinationTxHash, mono: true }] : []),
                ] : []),
              ]}
            />
          </div>
        )}
      </Modal>
    </div>

    <Modal
      open={Boolean(networkPickerGroup)}
      onClose={() => setNetworkPickerSymbol(null)}
      title={`Select ${networkPickerGroup?.symbol ?? ''} network`}
      subtitle={
        networkPickerMode === 'sell'
          ? 'Choose the network for this deposit'
          : 'Choose the network for this buy'
      }
      size="sm"
    >
      <div className="flex flex-col gap-2 p-5">
        {networkPickerGroup?.options.map(asset => (
          <button
            key={asset.id}
            type="button"
            onClick={() => openTradeForAsset(asset, networkPickerMode)}
            className="flex items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--clay)] px-3.5 py-3 text-left transition-colors hover:border-[var(--gold)] hover:bg-[var(--clay2)] active:scale-[0.99]"
          >
            <AssetLogo
              src={getNetworkIconUrl(asset.network)}
              alt={`${asset.network} network logo`}
              fallback={getNetworkFallbackLabel(asset.network)}
              className="flex h-9 w-9 flex-shrink-0 items-center justify-center overflow-hidden rounded-lg"
              imgClassName="h-6 w-6 object-contain"
              textClassName="text-sm font-bold text-[var(--text2)]"
            />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-bold text-[var(--text)]">{asset.network}</div>
              <div className="mt-0.5 truncate text-[11px] text-[var(--text2)]">
                {asset.name} · {asset.symbol}
              </div>
            </div>
            <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--gold2)]">
              Select
            </span>
          </button>
        ))}
      </div>
    </Modal>
    </>
  )
}
