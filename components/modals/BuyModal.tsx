'use client'
import { useEffect, useRef, useState } from 'react'
import { Modal } from '@/components/ui/Modal'
import { Input } from '@/components/ui/Input'
import { Button } from '@/components/ui/Button'
import { AssetLogo } from '@/components/ui/AssetLogo'
import { PinPad, type PinPadStatus } from '@/components/ui/PinPad'
import { createBiometricApproval, isBiometricApprovalEnabled } from '@/lib/client/biometric'
import { getWalletAddressHint, getWalletAddressPlaceholder, validateWalletAddressForPair } from '@/lib/crypto-addresses'
import { readClipboardText } from '@/lib/clipboard'
import { useCryptoAssets } from '@/lib/client/catalogs'
import { getCryptoNetworkFeeNgn, getMinimumBuyNgnForAsset } from '@/lib/crypto-rules'
import { useAppStore } from '@/store'
import { formatCrypto, formatNGN, formatUSD } from '@/lib/utils'
import { CryptoAsset, CryptoPairId, CryptoQuote } from '@/types'

type Step = 'form' | 'pin'
type AmountMode = 'ngn' | 'usd' | 'asset'
const QUICK_NGN_AMOUNTS = [1000, 2000, 5000, 10000]
const LAST_USED_BUY_ADDRESS_KEY = 'mafitapay:last-buy-addresses'
const BUY_PROCESSING_MESSAGES = [
  'Your purchase request is processing securely.',
  'We’re waiting for the crypto provider to respond.',
  'We’ll show the order outcome as soon as it’s confirmed.',
]

function getCustomerUsdNgnRate(asset?: CryptoAsset) {
  if (!asset) return 0
  if (asset.marketPriceUsd && asset.marketPriceUsd > 0 && asset.marketRate > 0) {
    // The USD selector means the dollar value of crypto the customer wants to buy.
    // Convert it at the customer buy rate (which includes MafitaPay's margin), so
    // the NGN charge buys the full requested USD value after pricing the asset.
    return asset.buyRate / asset.marketPriceUsd
  }
  return 0
}

function truncateAddress(value: string) {
  if (value.length <= 18) return value
  return `${value.slice(0, 8)}...${value.slice(-8)}`
}

function readLastUsedBuyAddresses(): Partial<Record<CryptoPairId, string>> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(LAST_USED_BUY_ADDRESS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as Partial<Record<CryptoPairId, string>> : {}
  } catch {
    return {}
  }
}

function writeLastUsedBuyAddress(pairId: CryptoPairId, address: string) {
  if (typeof window === 'undefined') return
  try {
    const existing = readLastUsedBuyAddresses()
    window.localStorage.setItem(
      LAST_USED_BUY_ADDRESS_KEY,
      JSON.stringify({
        ...existing,
        [pairId]: address,
      }),
    )
  } catch {
    // Ignore local persistence failures.
  }
}

export function BuyModal({ open, onClose, pageMode = false, initialPairId }: { open: boolean; onClose: () => void; pageMode?: boolean; initialPairId?: string }) {
  const { refreshSession, showToast, modalData, securitySettings } = useAppStore()
  const assets = useCryptoAssets()
  const buyableAssets = assets.filter(item => item.buyEnabled !== false)
  const [step, setStep]       = useState<Step>('form')
  const [pairId, setPairId]   = useState<CryptoPairId>('USDT_BSC')
  const [showAssetPicker, setShowAssetPicker] = useState(false)
  const [amount, setAmount]   = useState('')
  const [amountMode, setAmountMode] = useState<AmountMode>('ngn')
  const [address, setAddress] = useState('')
  const [ref, setRef]         = useState('')
  const [quote, setQuote] = useState<CryptoQuote | null>(null)
  const [pinVersion, setPinVersion] = useState(0)
  const [quoteTimeLeft, setQuoteTimeLeft] = useState(0)
  const [availabilityError, setAvailabilityError] = useState<string | null>(null)
  const [lockingQuote, setLockingQuote] = useState(false)
  const [submittingOrder, setSubmittingOrder] = useState(false)
  const [confirmStatus, setConfirmStatus] = useState<PinPadStatus>('pin')
  const [processingElapsedMs, setProcessingElapsedMs] = useState(0)
  const [biometricBusy, setBiometricBusy] = useState(false)
  const [confirmError, setConfirmError] = useState('')
  const [lastUsedAddress, setLastUsedAddress] = useState('')
  const addressInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (confirmStatus !== 'processing') {
      setProcessingElapsedMs(0)
      return
    }

    const timer = window.setInterval(() => {
      setProcessingElapsedMs(elapsed => elapsed + 250)
    }, 250)
    return () => window.clearInterval(timer)
  }, [confirmStatus])

  const processingMessage = BUY_PROCESSING_MESSAGES[Math.floor(processingElapsedMs / 2400) % BUY_PROCESSING_MESSAGES.length]
  const processingProgress = Math.min(92, 8 + Math.floor(processingElapsedMs / 250))

  const modalAsset = modalData.cryptoAsset as CryptoAsset | undefined
  const asset = buyableAssets.find(a => a.id === pairId)
    ?? (modalAsset?.id === pairId && modalAsset.buyEnabled !== false ? modalAsset : undefined)
    ?? buyableAssets[0]
  const baseUsdcBuyRate = assets.find(item => item.id === 'USDC_BASE')?.buyRate
  const rawAmount = parseFloat(amount) || 0
  const usdNgnRate = getCustomerUsdNgnRate(asset)
  const amt = !asset ? 0 : amountMode === 'asset'
    ? rawAmount * asset.buyRate
    : amountMode === 'usd'
      ? rawAmount * usdNgnRate
      : rawAmount
  const crypto = quote?.cryptoAmount ?? (asset ? (amountMode === 'asset' ? rawAmount : amt / asset.buyRate) : 0)
  const orderNgn = quote?.amountNgn ?? amt
  // Prefer the fee locked into the quote; fall back to live asset/network default for the form.
  const fee = quote?.networkFeeNgn != null && Number.isFinite(quote.networkFeeNgn)
    ? Math.max(0, quote.networkFeeNgn)
    : asset
      ? getCryptoNetworkFeeNgn(asset, 'buy')
      : 0
  const totalDebit = orderNgn + fee
  const minimumBuyNgn = asset ? getMinimumBuyNgnForAsset(asset, baseUsdcBuyRate) : 1000
  const belowMinimum = amt > 0 && amt < minimumBuyNgn
  const addressValidation = asset ? validateWalletAddressForPair(asset.id, address) : { valid: false, error: 'Destination wallet address is required.' }
  const addressError = address.trim().length > 0 && !addressValidation.valid ? addressValidation.error : null

  useEffect(() => {
    if (!open) return
    const presetPairId = pageMode
      ? initialPairId || ''
      : initialPairId || (typeof modalData.cryptoPairId === 'string' ? modalData.cryptoPairId : '')
    if (presetPairId) {
      setPairId(presetPairId as CryptoPairId)
      return
    }

    if (pageMode) {
      if (buyableAssets[0]?.id) setPairId(buyableAssets[0].id)
      return
    }

    if (modalAsset?.id) {
      setPairId(modalAsset.id)
      return
    }

    if (buyableAssets[0]?.id) {
      setPairId(buyableAssets[0].id)
    }
  }, [buyableAssets, initialPairId, modalAsset, modalData, open, pageMode])

  useEffect(() => {
    if (!open || !pairId) return
    const savedAddress = readLastUsedBuyAddresses()[pairId] ?? ''
    setLastUsedAddress(savedAddress)
  }, [open, pairId])

  useEffect(() => {
    if (!quote || step !== 'pin' || confirmStatus !== 'pin') return
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((new Date(quote.expiresAt).getTime() - Date.now()) / 1000))
      setQuoteTimeLeft(remaining)
      if (remaining === 0) {
        setQuote(null)
        setConfirmError('Quote expired. Lock a new quote to continue.')
        setConfirmStatus('error')
      }
    }

    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [confirmStatus, quote, step])

  function handleClose() {
    if (confirmStatus === 'processing' || lockingQuote) return
    onClose()
    setTimeout(() => {
      setStep('form')
      setAmount('')
      setAmountMode('ngn')
      setAddress('')
      setQuote(null)
      setPinVersion(0)
      setAvailabilityError(null)
      setShowAssetPicker(false)
      setConfirmStatus('pin')
      setConfirmError('')
      setRef('')
    }, 400)
  }

  useEffect(() => {
    if (step !== 'form') return
    setAvailabilityError(null)
  }, [amount, address, pairId, step])

  async function pasteAddress() {
    const result = await readClipboardText()
    if (result.ok) {
      setAddress(result.text)
      return
    }
    if (result.reason === 'empty') {
      showToast('Clipboard is empty.', 'error')
      return
    }
    addressInputRef.current?.focus()
    showToast('Press and hold the address field to paste.', 'error')
  }

  async function runBuyPreflight(amountNgn: number) {
    if (!asset) {
      throw new Error('Asset is unavailable right now.')
    }

    const response = await fetch('/api/crypto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        intent: 'preflight',
        action: 'buy',
        pairId: asset.id,
        amount: amountNgn,
        walletAddress: address,
      }),
    })
    const payload = await response.json()
    if (!response.ok || payload.success === false) {
      throw new Error(payload.error || 'This buy is temporarily unavailable.')
    }
  }

  async function requestQuote() {
    if (!amt || !address || !asset) {
      setAvailabilityError('Fill in all fields')
      return
    }
    if (!addressValidation.valid) {
      throw new Error(addressValidation.error || 'Destination wallet address is invalid.')
    }
    if (lockingQuote) return

    setLockingQuote(true)
    try {
      const quoteResponse = await fetch('/api/crypto', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            intent: 'quote',
            action: 'buy',
            pairId: asset.id,
            amount: amt,
            ...(amountMode === 'asset' ? { desiredCryptoAmount: rawAmount } : {}),
            walletAddress: address,
          }),
        })
      const quotePayload = await quoteResponse.json()
      if (!quoteResponse.ok || quotePayload.success === false) {
        throw new Error(quotePayload.error || 'Quote request failed.')
      }
      const lockedQuote = quotePayload.data.quote as CryptoQuote
      await runBuyPreflight(lockedQuote.amountNgn)
      setAvailabilityError(null)
      setQuote(lockedQuote)
      setPinVersion(current => current + 1)
      setConfirmStatus('pin')
      setConfirmError('')
      setStep('pin')
    } finally {
      setLockingQuote(false)
    }
  }

  async function submitBuyOrder(input: {
    transactionPin?: string
    biometricApprovalToken?: string
  }) {
    if (submittingOrder) return
    setSubmittingOrder(true)
    setConfirmError('')
    setConfirmStatus('processing')

    try {
      if (!asset || !quote) {
        throw new Error('Quote is missing. Refresh and try again.')
      }
      const response = await fetch('/api/crypto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          intent: 'execute',
          action: 'buy',
          pairId: asset.id,
          amount: amt,
          quoteId: quote.id,
          walletAddress: address,
          ...input,
        }),
      })
      const payload = await response.json()

      if (!response.ok || payload.success === false) {
        throw new Error(payload.error || 'Buy order failed.')
      }

      const trimmedAddress = address.trim()
      writeLastUsedBuyAddress(asset.id, trimmedAddress)
      setLastUsedAddress(trimmedAddress)
      setRef(payload.data.transaction.reference)
      await refreshSession()
      setConfirmStatus('success')
    } catch (error) {
      setConfirmError(error instanceof Error ? error.message : 'Buy order failed.')
      setConfirmStatus('error')
    } finally {
      setSubmittingOrder(false)
    }
  }

  async function handlePin(pin: string) {
    await submitBuyOrder({ transactionPin: pin })
  }

  async function handleBiometricApproval() {
    if (biometricBusy) return
    setBiometricBusy(true)
    try {
      const approval = await createBiometricApproval()
      await submitBuyOrder({ biometricApprovalToken: approval.token })
    } catch (error) {
      setConfirmError(error instanceof Error ? error.message : 'Biometric approval failed.')
      setConfirmStatus('error')
    } finally {
      setBiometricBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={confirmStatus === 'processing' ? 'Processing…' : confirmStatus === 'success' ? 'Order Placed!' : confirmStatus === 'error' ? 'Transaction failed' : 'Buy Crypto'}
      bottomSheet={step === 'pin'}
      dismissible={confirmStatus !== 'processing' && !lockingQuote}
      pageMode={pageMode}
    >
      {!asset && (
        <div className="p-8 text-center">
          {assets.length === 0 && <div className="spinner mx-auto mb-4" />}
          <div className="text-[12px] text-[var(--text)]">{assets.length > 0 ? 'Crypto buys are temporarily unavailable.' : 'Loading asset data…'}</div>
        </div>
      )}

      {asset && step === 'form' && (
        <div className="p-6 flex flex-col gap-4">
          <div className="relative flex items-center justify-between gap-3 bg-[var(--clay)] border border-[rgba(202,165,96,.28)] p-3">
            <div>
              <div className="text-[7px] text-[var(--text2)] uppercase tracking-[1px]">Buy Rate</div>
              <div className="text-[15px] font-bold font-mono text-[var(--gold)]">
                {asset.marketPriceUsd && asset.marketPriceUsd > 0
                  ? `${formatUSD(asset.marketPriceUsd)} / ${asset.symbol} = ${formatNGN(asset.buyRate)}`
                  : formatNGN(asset.buyRate)}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowAssetPicker(current => !current)}
                className="flex h-10 w-10 items-center justify-center border border-[var(--border)] bg-[var(--clay2)]"
              >
                <AssetLogo
                  src={asset.icon}
                  alt={`${asset.symbol} logo`}
                  fallback={asset.symbol.slice(0, 1)}
                  className="flex h-8 w-8 items-center justify-center overflow-hidden"
                  imgClassName="h-7 w-7 object-contain"
                  textClassName="text-lg"
                />
              </button>
            </div>
            {showAssetPicker && (
              <div className="absolute right-3 top-[calc(100%+0.5rem)] z-20 grid grid-cols-4 gap-2 border border-[var(--border)] bg-[var(--coal)] p-3 shadow-[0_14px_30px_rgba(0,0,0,.35)]">
                {buyableAssets.map(a => (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => {
                      setPairId(a.id)
                      setShowAssetPicker(false)
                    }}
                    className={`flex h-12 w-12 items-center justify-center border ${pairId === a.id ? 'border-[var(--gold)] bg-[rgba(79,70,229,.1)]' : 'border-[var(--border)] bg-[var(--clay2)]'}`}
                  >
                    <AssetLogo
                      src={a.icon}
                      alt={`${a.symbol} logo`}
                      fallback={a.symbol.slice(0, 1)}
                      className="flex h-8 w-8 items-center justify-center overflow-hidden"
                      imgClassName="h-7 w-7 object-contain"
                      textClassName="text-lg"
                    />
                  </button>
                ))}
              </div>
            )}
          </div>
          <div>
            <div className="text-[9px] font-bold uppercase tracking-[1px] text-[var(--muted)] mb-1.5">Amount</div>
            <div className="mb-2 grid grid-cols-4 gap-1.5">
              {QUICK_NGN_AMOUNTS.map(value => (
                <button
                  key={value}
                  type="button"
                  onClick={() => {
                    setAmountMode('ngn')
                    setAmount(String(value))
                  }}
                  className="border border-[var(--border)] bg-[var(--clay2)] py-2 text-[10px] font-bold text-[var(--text2)] transition-all hover:border-[var(--gold2)] hover:text-[var(--text)]"
                >
                  ₦{value >= 1000 ? `${value / 1000}k` : value}
                </button>
              ))}
            </div>
            <div className="flex border border-[rgba(202,165,96,.22)] bg-[var(--clay2)] focus-within:border-[var(--gold)] transition-colors">
              <div className="flex items-center bg-[var(--clay2)] px-3 text-[var(--ngn)] font-display font-black text-lg flex-shrink-0">
                {amountMode === 'ngn' ? '₦' : amountMode === 'usd' ? '$' : asset.symbol}
              </div>
              <input
                type={amountMode === 'ngn' ? 'tel' : 'number'}
                step={amountMode === 'ngn' ? undefined : 'any'}
                inputMode={amountMode === 'ngn' ? 'numeric' : 'decimal'}
                pattern={amountMode === 'ngn' ? '[0-9]*' : undefined}
                placeholder={`Min ${amountMode === 'asset'
                  ? formatCrypto(minimumBuyNgn / asset.buyRate, asset.symbol)
                  : amountMode === 'usd' && usdNgnRate > 0
                    ? (minimumBuyNgn / usdNgnRate).toFixed(2)
                    : '0.00'}`}
                value={amount}
                onChange={e => {
                  const value = e.target.value
                  setAmount(amountMode === 'ngn'
                    ? value.replace(/\D/g, '')
                    : value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1'))
                }}
                className="flex-1 bg-[var(--clay2)] text-[var(--text)] text-lg font-bold font-display px-3.5 py-3 border-none outline-none placeholder:text-[var(--muted)] min-w-0"
              />
              <select
                value={amountMode}
                onChange={event => setAmountMode(event.target.value as AmountMode)}
                className="border-l border-[var(--border)] bg-[var(--clay)] px-3 py-3 text-[10px] font-bold tracking-[.8px] text-[var(--gold)] outline-none flex-shrink-0"
              >
                <option value="ngn">NGN</option>
                <option value="usd">USD</option>
                <option value="asset">{asset.symbol}</option>
              </select>
            </div>
            <div className="flex items-center justify-between bg-[var(--clay)] border border-[rgba(202,165,96,.22)] px-3.5 py-2.5 mt-2">
              <span className="text-[9px] text-[var(--text2)]">{quote ? 'Quoted minimum receive' : amountMode === 'asset' ? 'Requested receive' : 'Estimated receive'}</span>
              <span className="text-[14px] font-bold font-display text-[var(--gold)]">{formatCrypto(crypto, asset.symbol)}</span>
            </div>
            <div className="mt-1.5 text-[9px] text-[var(--muted)]">
              {amountMode === 'asset'
                ? `NGN required for requested amount: ${formatNGN(orderNgn)}`
                : amountMode === 'usd'
                  ? `NGN charge at customer buy rate: ${formatNGN(amt)}`
                  : `Rate includes platform margin. Network fee covers on-chain gas.`}
            </div>
            {belowMinimum && (
              <div className="mt-1 text-[9px] text-[var(--red2)]">
                Minimum buy is {formatNGN(minimumBuyNgn)}.
              </div>
            )}
          </div>
          <div>
            <Input label="Destination Wallet Address"
              ref={addressInputRef}
              placeholder={asset ? getWalletAddressPlaceholder(asset.id) : 'Paste wallet address…'}
              value={address} onChange={e => setAddress(e.target.value)}
              className="text-[12px] font-mono" suffix="PASTE" onSuffixClick={() => void pasteAddress()} />
            {lastUsedAddress && lastUsedAddress !== address.trim() && (
              <button
                type="button"
                onClick={() => setAddress(lastUsedAddress)}
                className="mt-2 inline-flex items-center gap-2 border border-[rgba(202,165,96,.24)] bg-[var(--clay)] px-2.5 py-1.5 text-left text-[9px] font-semibold text-[var(--text)] transition-colors hover:border-[var(--gold2)]"
              >
                <span className="text-[var(--muted)]">Last used</span>
                <span className="font-mono text-[var(--gold2)]">{truncateAddress(lastUsedAddress)}</span>
              </button>
            )}
            <div className={`text-[9px] mt-1.5 ${addressError ? 'text-[var(--red2)]' : 'text-[var(--muted)]'}`}>
              {addressError ?? getWalletAddressHint(asset.id)}
            </div>
          </div>
          <div className="bg-[var(--clay)] border border-[rgba(202,165,96,.24)] p-3 text-[11px] space-y-1">
            <div className="flex justify-between py-0.5"><span className="text-[var(--muted)]">Order</span><span className="font-mono text-[var(--text)]">{formatNGN(orderNgn)}</span></div>
            <div className="flex justify-between py-0.5"><span className="text-[var(--muted)]">Network fee (gas)</span><span className="font-mono text-[var(--text)]">{formatNGN(fee)}</span></div>
            <div className="flex justify-between py-1 font-bold border-t border-[var(--border)] mt-1 pt-1.5"><span className="text-[var(--text)]">Total NGN debit</span><span className="text-[var(--gold)] font-mono">{formatNGN(totalDebit)}</span></div>
          </div>
          {availabilityError && (
            <div className="border border-[rgba(220,38,38,.25)] bg-[rgba(220,38,38,.08)] px-3.5 py-3 text-[10px] text-[var(--text)]">
              {availabilityError}
            </div>
          )}
          <Button
            onClick={() => void requestQuote().catch(error => {
              setAvailabilityError(error instanceof Error ? error.message : 'Quote request failed.')
            })}
            className="w-full py-3.5"
            disabled={lockingQuote || asset.baseExecutionEnabled !== true || belowMinimum || (address.trim().length > 0 && !addressValidation.valid)}
          >
            {asset.baseExecutionEnabled === true ? (lockingQuote ? 'Locking Quote…' : 'Buy') : 'In-App Execution Coming Later'}
          </Button>
          <div className="text-[9px] text-[var(--muted)]">
            Wallet-funded execution is live only for supported in-app treasury pairs in this phase.
          </div>
        </div>
      )}

      {asset && step === 'pin' && (
        <PinPad
          key={pinVersion}
          onComplete={handlePin}
          title={`Buy ${asset.symbol}`}
          subtitle="Enter your PIN to confirm your order."
          details={[
            { label: 'Asset', value: `${asset.symbol} · ${asset.network}` },
            { label: 'Receive', value: formatCrypto(crypto, asset.symbol) },
            { label: 'Total debit', value: formatNGN(totalDebit), emphasis: true },
            ...(fee > 0 ? [{ label: 'Network fee', value: formatNGN(fee) }] : []),
          ]}
          onBiometric={isBiometricApprovalEnabled(securitySettings) ? () => void handleBiometricApproval() : undefined}
          biometricBusy={biometricBusy}
          status={confirmStatus}
          statusTitle={confirmStatus === 'processing' ? 'Processing payment' : confirmStatus === 'success' ? 'Order placed!' : undefined}
          statusMessage={confirmStatus === 'processing'
            ? processingMessage
            : confirmStatus === 'success'
              ? `${formatCrypto(crypto, asset.symbol)} on ${asset.network} has been booked. NGN funds are locked until fulfillment or failure.`
              : confirmError}
          statusProgress={confirmStatus === 'processing' ? processingProgress : undefined}
          statusReference={ref}
          onRetry={() => {
            if (!quote) {
              setConfirmError('')
              setConfirmStatus('pin')
              setAvailabilityError('Quote expired. Lock a new quote to continue.')
              setStep('form')
              return
            }
            setConfirmError('')
            setConfirmStatus('pin')
            setPinVersion(current => current + 1)
          }}
          onDone={handleClose}
        />
      )}

      {lockingQuote && (
        <div className="fixed inset-0 z-[600] flex items-center justify-center bg-black/75 px-6 backdrop-blur-md" role="status" aria-live="polite" aria-label="Locking crypto quote">
          <div className="flex w-full max-w-xs flex-col items-center rounded-3xl border border-[var(--border)] bg-[var(--coal)] px-7 py-8 text-center shadow-[0_24px_80px_rgba(0,0,0,.55)]">
            <div className="relative mb-5 flex h-24 w-24 items-center justify-center">
              <div className="absolute inset-0 animate-ping rounded-full border border-[var(--gold)]/30 opacity-40" />
              <div className="absolute inset-2 animate-spin rounded-full border-2 border-transparent border-t-[var(--gold)] border-r-[var(--gold)]/40" />
              <img src="/mafitapay-logo.webp" alt="" className="relative h-14 w-14 animate-pulse object-contain" />
            </div>
            <div className="font-display text-base font-bold text-[var(--text)]">Locking your quote</div>
            <p className="mt-2 text-xs leading-relaxed text-[var(--muted)]">We’re checking availability and securing your crypto price. Please wait.</p>
          </div>
        </div>
      )}
    </Modal>
  )
}
