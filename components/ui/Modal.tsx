'use client'
import { useEffect, useRef } from 'react'
import { ArrowLeft } from 'lucide-react'
import { cn } from '@/lib/utils'

interface ModalProps {
  open: boolean
  onClose: () => void
  title?: string
  subtitle?: string
  children: React.ReactNode
  className?: string
  size?: 'sm' | 'md' | 'lg'
  bottomSheet?: boolean
  /** When false, overlay click, Escape, and the close control do nothing. */
  dismissible?: boolean
  /** Render this flow in the dashboard page canvas instead of an overlay. */
  pageMode?: boolean
}

export function Modal({ open, onClose, title, subtitle, children, className, size = 'md', bottomSheet = false, dismissible = true, pageMode = false }: ModalProps) {
  const overlayRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape' && dismissible) onClose() }
    if (open) document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [dismissible, open, onClose])

  if (!open) return null

  if (pageMode) {
    return (
      <section className={cn(
        'relative -mx-4 -mt-6 min-h-[calc(100dvh-var(--app-topbar-height)-var(--app-ticker-height)-var(--app-mobile-nav-height))] bg-[var(--coal)] sm:-mx-6 lg:-mx-8 lg:-mt-6',
        className,
      )}>
        <div className="sticky top-[calc(var(--app-topbar-height)+var(--app-ticker-height))] z-20 flex min-h-16 items-center gap-3 border-b border-[var(--border)] bg-[var(--coal)] px-4 py-3 sm:px-6 lg:px-8">
          <button
            type="button"
            onClick={onClose}
            disabled={!dismissible}
            aria-label="Go back"
            className="flex h-10 w-10 shrink-0 items-center justify-center border border-[var(--border)] bg-[var(--clay2)] text-[var(--text)] disabled:opacity-40"
          >
            <ArrowLeft size={18} />
          </button>
          <div className="min-w-0 flex-1">
            {title && <div className="truncate font-display text-base font-bold text-[var(--text)]">{title}</div>}
            {subtitle && <div className="mt-0.5 truncate text-[10px] text-[var(--muted)]">{subtitle}</div>}
          </div>
        </div>
        <div className="mx-auto w-full max-w-3xl pb-8">{children}</div>
      </section>
    )
  }

  const sizes = { sm: 'max-w-sm', md: 'max-w-md', lg: 'max-w-lg' }

  return (
    <div
      ref={overlayRef}
      className={cn(
        'fixed inset-0 z-[500] flex bg-black/60 backdrop-blur-sm',
        bottomSheet
          ? 'items-end justify-center pb-[max(1.75rem,calc(env(safe-area-inset-bottom)+1.5rem))]'
          : 'items-center justify-center',
      )}
      onClick={(e) => { if (dismissible && e.target === overlayRef.current) onClose() }}
    >
      <div className={cn(
        'w-full bg-[var(--coal)] border border-[var(--border)] overflow-y-auto scrollbar-none',
        sizes[size],
        bottomSheet
          ? 'max-h-[calc(100dvh-env(safe-area-inset-top)-6.5rem)] max-w-xl rounded-3xl animate-[fadeUp_.2s_ease-out]'
          : 'max-h-[90dvh]',
        className,
      )}>
        <div className="ank-strip" />
        {bottomSheet && (
          <div className="relative flex h-8 items-center justify-center">
            <span className="h-1 w-10 rounded-full bg-[var(--border2)]" />
            {dismissible ? <button onClick={onClose} aria-label="Close confirmation" className="absolute right-3 flex h-7 w-7 items-center justify-center rounded-full text-[var(--muted)] hover:bg-[var(--clay2)] hover:text-[var(--red2)]">×</button> : null}
          </div>
        )}
        {title && !bottomSheet && (
          <div className="flex items-start justify-between px-6 py-4 border-b border-[var(--border)] sticky top-0 bg-[var(--coal)] z-10">
            <div>
              <div className="font-display font-bold text-[15px] text-[var(--text)]">{title}</div>
              {subtitle && <div className="text-[10px] text-[var(--muted)] mt-1 font-mono">{subtitle}</div>}
            </div>
            {dismissible ? (
              <button
                onClick={onClose}
                className="w-7 h-7 bg-[var(--clay2)] border border-[var(--border)] flex items-center justify-center text-[12px] text-[var(--muted)] hover:text-[var(--red2)] transition-colors ml-4 flex-shrink-0"
              >✕</button>
            ) : null}
          </div>
        )}
        {children}
      </div>
    </div>
  )
}
