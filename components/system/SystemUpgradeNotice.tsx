import { Wrench } from 'lucide-react'

export function SystemUpgradeNotice() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-black px-5 py-12 text-white">
      <section className="w-full max-w-lg rounded-2xl border border-[#3c3026] bg-[#120f0c] p-7 text-center shadow-2xl sm:p-10">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full border border-[#574432] bg-[#21180f] text-[#d1a66d]">
          <Wrench size={23} aria-hidden="true" />
        </div>
        <p className="mt-6 text-xs font-semibold uppercase tracking-[0.24em] text-[#c49b68]">MafitaPay</p>
        <h1 className="mt-3 text-2xl font-bold sm:text-3xl">System upgrade in progress</h1>
        <p className="mx-auto mt-3 max-w-sm text-sm leading-6 text-white/65">
          We’re improving MafitaPay right now. Customer services will be available again shortly.
        </p>
        <p className="mt-7 text-xs text-white/40">Your account and balance are safe. Please check back soon.</p>
      </section>
    </main>
  )
}
