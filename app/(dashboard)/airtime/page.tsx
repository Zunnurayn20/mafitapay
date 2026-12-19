'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { BillsModal } from '@/components/modals/BillsModal'

export default function AirtimePurchasePage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const fromBills = searchParams.get('from') === '/bills'

  return (
    <BillsModal
      open
      pageMode
      serviceType="airtime"
      onClose={() => router.push(fromBills ? '/bills' : '/dashboard')}
    />
  )
}
