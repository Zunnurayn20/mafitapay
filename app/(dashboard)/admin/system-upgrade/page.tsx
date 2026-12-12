import { AdminPageCard } from '@/components/admin/AdminUi'
import { SystemUpgradeControl } from './SystemUpgradeControl'

export default function SystemUpgradePage() {
  return (
    <div className="space-y-5">
      <header>
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[var(--gold2)]">System</p>
        <h1 className="mt-1 text-2xl font-bold text-[var(--text)]">System upgrade</h1>
        <p className="mt-1 max-w-2xl text-sm text-[var(--muted)]">
          Temporarily pause customer access while you perform maintenance or deploy an upgrade.
        </p>
      </header>
      <AdminPageCard title="Customer access" description="Admins can continue using the app and this control while the upgrade is active.">
        <div className="p-4 sm:p-6">
          <SystemUpgradeControl />
        </div>
      </AdminPageCard>
    </div>
  )
}
