import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'

/** Send app launches straight to the dashboard or sign-in; native Android owns the splash. */
export default async function Root() {
  const cookieStore = await cookies()
  redirect(cookieStore.get('mfp_session')?.value ? '/dashboard' : '/login')
}
