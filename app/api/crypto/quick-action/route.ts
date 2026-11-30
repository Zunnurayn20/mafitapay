import { NextResponse } from 'next/server'
import { getCryptoTradingSettings } from '@/lib/server/data'

export async function GET() {
  const settings = await getCryptoTradingSettings()
  return NextResponse.json(
    { data: { enabled: settings.quickActionEnabled }, success: true },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } },
  )
}
