import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { getCurrentUser } from '@/lib/server/auth'

/** Route directly to the user's destination; the app splash covers session resolution. */
export default async function Root() {
  const cookieStore = await cookies()
  const user = await getCurrentUser()
  const nextPath = user || cookieStore.get('mfp_session')?.value ? '/dashboard' : '/login'
  redirect(nextPath)
}
