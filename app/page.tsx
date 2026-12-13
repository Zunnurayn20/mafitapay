import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'

/** Route directly to the app; native Android owns the branded launch screen. */
export default async function Root() {
  const cookieStore = await cookies()
  redirect(cookieStore.get('mfp_session')?.value ? '/dashboard' : '/login')
}
