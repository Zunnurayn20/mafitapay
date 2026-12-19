'use client'
import { useAppStore } from '@/store'
import { Card, CardHeader, CardTitle } from '@/components/ui/Card'
import { useBillProviders } from '@/lib/client/catalogs'
import { useRouter } from 'next/navigation'
import { getDedicatedBillPurchasePath } from '@/lib/bill-config'

export function ServicesGrid() {
  const { openModal, setModalData } = useAppStore()
  const router = useRouter()
  const providers = useBillProviders().filter(item => item.isActive !== false)
  return (
    <Card pattern="soft">
      <CardHeader><CardTitle>Services</CardTitle></CardHeader>
      <div className="grid grid-cols-2 gap-px bg-[var(--border)] sm:grid-cols-4">
        {providers.map(p => (
          <div
            key={p.id}
            onClick={() => {
              const dedicatedPath = getDedicatedBillPurchasePath(p)
              if (dedicatedPath) router.push(`${dedicatedPath}?from=%2Fdashboard`)
              else { setModalData({ service: p.name }); openModal('bills') }
            }}
            className="bg-[var(--coal)] p-5 text-center cursor-pointer hover:bg-[var(--clay)] transition-colors"
          >
            <div className="text-[24px] mb-2">{p.icon}</div>
            <div className="text-[8px] font-bold uppercase tracking-[.6px] text-[var(--text2)]">{p.name}</div>
          </div>
        ))}
      </div>
    </Card>
  )
}
