'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { BuyModal } from '@/components/modals/BuyModal'

export default function CryptoBuyPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const from = searchParams.get('from') === '/dashboard' ? '/dashboard' : '/crypto'
  const pairId = searchParams.get('pair') || undefined

  return <BuyModal open pageMode initialPairId={pairId} onClose={() => router.push(from)} />
}
