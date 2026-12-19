'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { SellModal } from '@/components/modals/SellModal'
import type { CexExchange } from '@/types'

const CEX_EXCHANGES = new Set<CexExchange>(['bybit', 'bitget', 'okx', 'mexc', 'gateio'])

export default function CryptoSellPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const from = searchParams.get('from') === '/dashboard' ? '/dashboard' : '/crypto'
  const pairId = searchParams.get('pair') || undefined
  const requestedExchange = searchParams.get('exchange') as CexExchange | null
  const exchange = requestedExchange && CEX_EXCHANGES.has(requestedExchange) ? requestedExchange : undefined
  const depositMethod = searchParams.get('method') === 'exchange' ? 'exchange' : 'wallet'

  return (
    <SellModal
      open
      pageMode
      initialPairId={pairId}
      initialDepositMethod={depositMethod}
      initialExchange={exchange}
      onClose={() => router.push(from)}
    />
  )
}
