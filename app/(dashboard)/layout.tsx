import { redirect } from 'next/navigation'
import { DashboardLayout } from '@/components/layout/DashboardLayout'
import { isAdminEmail } from '@/lib/admin-access'
import { getCurrentUser } from '@/lib/server/auth'
import { getSystemUpgradeSettings } from '@/lib/server/data'
import { SystemUpgradeNotice } from '@/components/system/SystemUpgradeNotice'

export default async function Layout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser()

  if (!user) {
    redirect('/login')
  }

  const upgrade = await getSystemUpgradeSettings()
  if (upgrade.enabled && !user.isAdmin && !isAdminEmail(user.email)) {
    return <SystemUpgradeNotice />
  }

  return <DashboardLayout>{children}</DashboardLayout>
}
