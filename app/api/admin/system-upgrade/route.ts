import { NextResponse } from 'next/server'
import { requireAdminUser, unauthorized } from '@/lib/server/auth'
import { getSystemUpgradeSettings, insertAuditLog, updateSystemUpgradeSettings } from '@/lib/server/data'

export async function GET() {
  const admin = await requireAdminUser()
  if (!admin) return unauthorized()
  return NextResponse.json({ data: await getSystemUpgradeSettings(), success: true }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function PATCH(req: Request) {
  const admin = await requireAdminUser()
  if (!admin) return unauthorized()

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.', success: false }, { status: 400 })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as Record<string, unknown>).enabled !== 'boolean') {
    return NextResponse.json({ error: 'Provide an enabled status.', success: false }, { status: 400 })
  }

  const enabled = (body as { enabled: boolean }).enabled
  const setting = await updateSystemUpgradeSettings({ enabled, updatedBy: admin.id })
  await insertAuditLog({
    actorUserId: admin.id,
    action: enabled ? 'system_upgrade.enabled' : 'system_upgrade.disabled',
    entityType: 'system_upgrade',
    entityId: 'global',
    metadata: { enabled },
  })
  return NextResponse.json({ data: setting, success: true }, { headers: { 'Cache-Control': 'no-store' } })
}
