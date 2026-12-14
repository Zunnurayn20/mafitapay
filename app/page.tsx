import { cookies } from 'next/headers'
import { getCurrentUser } from '@/lib/server/auth'
import { SplashScreen } from '@/components/auth/SplashScreen'

/** Branded handoff from the native launch splash into the signed-in or signed-out route. */
export default async function Root() {
  const cookieStore = await cookies()
  const user = await getCurrentUser()
  const nextPath = user || cookieStore.get('mfp_session')?.value ? '/dashboard' : '/login'
  return <SplashScreen nextPath={nextPath} />
}
