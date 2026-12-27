import type { BillDataBundle, NetworkProvider } from '@/types'
import { getDisabledDataPlanCategories, getDisabledDataPlans } from '@/lib/server/data'
import { isDataPlanCategoryDisabled } from '@/lib/data-plan-categories'
import { findBalanceInPayload, type ProviderBalance } from '@/lib/server/provider-balance'
import { loadPricingRules, normalizePlanType, pricePlanNgn, type PricingRuleRecord, type PricingVendor } from '@/lib/server/data-pricing'

export type BilalsadasubPaymentResult = {
  provider: 'bilalsadasub'
  reference: string
  status: 'success' | 'failed'
  rawStatus?: string
  reason?: string
  providerReference?: string
  payload?: Record<string, unknown>
  networkId?: number
  planId?: number
  /** Unknown or pending responses must stay reserved and must not trigger another provider. */
  indeterminate?: boolean
}

export type BilalsadasubTransactionLookup = {
  status: 'success' | 'failed' | 'pending' | 'unknown'
  rawStatus: string | null
  providerReference: string
  reason?: string
  payload?: Record<string, unknown>
}

type BilalsadasubPlan = {
  networkId: number
  network: string
  planId: number
  size: string
  validity: string
  wholesaleNgn: number
  planType: string
}

export type PricedBilalsadasubPlan = BilalsadasubPlan & {
  planTypeNormalized: string
  costNgn: number
  marginNgn: number
  retailNgn: number
  manualRetailNgn: number | null
  ruleId: string | null
}

type ApiResult = { status: number; json: unknown; text: string }
type CatalogCache = { expiresAt: number; plans: BilalsadasubPlan[] }

const VENDOR: PricingVendor = 'bilalsadasub'
const CATALOG_TTL_MS = 5 * 60 * 1000
const MAX_GET_ATTEMPTS = 3
const NETWORKS: Record<number, string> = { 1: 'MTN', 2: 'Airtel', 3: 'Glo', 4: '9mobile' }
const NETWORK_IDS: Record<string, number> = { mtn: 1, airtel: 2, glo: 3, '9mobile': 4, etisalat: 4 }

let catalogCache: CatalogCache | null = null
let catalogPromise: Promise<BilalsadasubPlan[]> | null = null
let lastPricedProviders: NetworkProvider[] | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Number(value.replace(/,/g, '').replace(/[^\d.-]/g, ''))
  return Number.isFinite(parsed) ? parsed : null
}

function getConfig() {
  return {
    baseUrl: (process.env.MAFITAPAY_BILALSADASUB_BASE_URL?.trim() || 'https://bilalsadasub.com').replace(/\/+$/, ''),
    apiKey: process.env.MAFITAPAY_BILALSADASUB_API_KEY?.trim() || '',
  }
}

export function isBilalsadasubBillsEnabled() {
  return Boolean(getConfig().apiKey)
}

export function clearBilalsadasubCatalogCache() {
  catalogCache = null
  catalogPromise = null
}

function normalizeNetwork(value: string) {
  const key = value.trim().toLowerCase().replace(/[^a-z0-9]/g, '')
  if (key.includes('mtn')) return 'mtn'
  if (key.includes('airtel')) return 'airtel'
  if (key.includes('glo')) return 'glo'
  if (key.includes('9mobile') || key.includes('etisalat')) return '9mobile'
  return key
}

function normalizeSize(value: string) {
  const input = value.trim().replace(/,/g, '')
  const match = input.match(/(\d+(?:\.\d+)?)\s*(GB|G|MB|M)\b/i)
  if (!match) return input || 'Data'
  const amount = Number(match[1])
  if (!Number.isFinite(amount)) return input || 'Data'
  const unit = match[2].toUpperCase()
  if (unit === 'G' || unit === 'GB') return `${Number(amount.toFixed(4))}GB`
  if (amount >= 1000) return `${Number((amount / 1000).toFixed(4))}GB`
  return `${Number(amount.toFixed(4))}MB`
}

function normalizeValidity(value: string) {
  const text = value.trim().toLowerCase()
  const days = text.match(/(\d+(?:\.\d+)?)\s*(?:day|days|d)\b/)
  if (days) return `days:${Number(days[1])}`
  if (/monthly|month/.test(text)) return 'days:30'
  if (/weekly|week/.test(text)) return 'days:7'
  if (/daily|day/.test(text)) return 'days:1'
  return text.replace(/\s+/g, '')
}

function parsePlan(row: Record<string, unknown>): BilalsadasubPlan | null {
  const network = readString(row.network || row.network_name || row.networkName)
  const networkId = NETWORK_IDS[normalizeNetwork(network)]
  const planId = readNumber(row.plan_id ?? row.id)
  const name = readString(row.plan_name || row.name || row.plan)
  const wholesaleNgn = readNumber(row.amount ?? row.price ?? row.plan_amount)
  if (!networkId || planId == null || !name || wholesaleNgn == null || wholesaleNgn < 0) return null
  const sizeSource = readString(row.plan_size || row.size || row.data_size || name)
  const validity = readString(row.plan_day || row.validity || row.duration)
  return {
    networkId,
    network: NETWORKS[networkId],
    planId,
    size: normalizeSize(sizeSource),
    validity: validity || 'Unspecified',
    wholesaleNgn,
    planType: readString(row.plan_type || row.type || row.category) || 'STANDARD',
  }
}

async function request(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<ApiResult> {
  const { baseUrl, apiKey } = getConfig()
  if (!apiKey) throw new Error('Bilal SadaSub API key is not configured.')
  const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`
  let lastError: unknown
  for (let attempt = 1; attempt <= MAX_GET_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: `Token ${apiKey}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      })
      const text = await response.text()
      let json: unknown = null
      try { json = text ? JSON.parse(text) : null } catch { json = null }
      return { status: response.status, json, text }
    } catch (error) {
      lastError = error
      // Purchases carry a stable idempotency key, but avoid blind retries on a timeout: the first
      // request may already have reached the provider. Only catalog/status GETs retry here.
      if (method !== 'GET' || attempt === MAX_GET_ATTEMPTS) throw error
      await new Promise(resolve => setTimeout(resolve, 350 * attempt))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Bilal SadaSub request failed.')
}

async function fetchCatalog(): Promise<BilalsadasubPlan[]> {
  const response = await request('GET', '/api/v1/plans/data')
  const body = isRecord(response.json) ? response.json : {}
  if (response.status >= 400 || readString(body.status).toLowerCase() !== 'success') {
    throw new Error(`Bilal SadaSub data catalog failed (${response.status}).`)
  }
  const rows = Array.isArray(body.data) ? body.data : []
  const plans = rows.filter(isRecord).map(parsePlan).filter((plan): plan is BilalsadasubPlan => plan !== null)
  if (rows.length > 0 && plans.length === 0) throw new Error('Bilal SadaSub returned no recognizable data plans.')
  return plans
}

async function getCachedCatalog(forceRefresh = false) {
  const now = Date.now()
  if (!forceRefresh && catalogCache && catalogCache.expiresAt > now) return catalogCache.plans
  if (catalogPromise) return catalogPromise
  catalogPromise = fetchCatalog().then(plans => {
    catalogCache = { plans, expiresAt: Date.now() + CATALOG_TTL_MS }
    return plans
  }).finally(() => { catalogPromise = null })
  return catalogPromise
}

function applyPricing(plans: BilalsadasubPlan[], rules: PricingRuleRecord[]): PricedBilalsadasubPlan[] {
  return plans.map(plan => {
    const planTypeNormalized = normalizePlanType(plan.planType)
    const priced = pricePlanNgn(rules, {
      vendor: VENDOR,
      network: plan.network,
      planType: planTypeNormalized,
      variationCode: String(plan.planId),
    }, plan.wholesaleNgn)
    return { ...plan, planTypeNormalized, costNgn: priced.costNgn, marginNgn: priced.marginNgn,
      retailNgn: priced.retailNgn, manualRetailNgn: priced.manualRetailNgn, ruleId: priced.ruleId }
  })
}

export async function getPricedBilalsadasubPlans(options?: { forceRefresh?: boolean; includeDisabled?: boolean }): Promise<PricedBilalsadasubPlan[]> {
  if (!isBilalsadasubBillsEnabled()) return []
  const [plans, rules, disabled, disabledCategories] = await Promise.all([
    getCachedCatalog(options?.forceRefresh), loadPricingRules(), getDisabledDataPlans(), getDisabledDataPlanCategories(),
  ])
  const priced = applyPricing(plans, rules)
  if (options?.includeDisabled) return priced
  const disabledKeys = new Set(disabled.filter(item => item.vendor === 'bilalsadasub').map(item => `${item.networkId}:${item.planId}`))
  return priced.filter(plan => !disabledKeys.has(`${plan.networkId}:${plan.planId}`)
    && !isDataPlanCategoryDisabled(disabledCategories, 'network', plan.network)
    && !isDataPlanCategoryDisabled(disabledCategories, 'plan_type', plan.planTypeNormalized))
}

export async function getBilalsadasubPlanForPurchase(networkId: number, planId: string) {
  const plans = await getPricedBilalsadasubPlans()
  return plans.find(plan => plan.networkId === networkId && String(plan.planId) === planId) ?? null
}

export async function listBilalsadasubPlanTypes() {
  if (!isBilalsadasubBillsEnabled()) return []
  try {
    const plans = await getCachedCatalog()
    return Array.from(new Set(plans.map(plan => normalizePlanType(plan.planType)))).sort()
  } catch { return [] }
}

function toBundles(plans: PricedBilalsadasubPlan[]): BillDataBundle[] {
  return plans.map(plan => ({
    label: plan.size,
    amount: plan.retailNgn,
    itemCode: String(plan.planId),
    billerCode: String(plan.networkId),
    itemName: `${plan.size} · ${plan.planTypeNormalized}`,
    validity: plan.validity,
    provider: 'bilalsadasub',
    providerPlanId: String(plan.planId),
    providerNetworkId: plan.networkId,
    planType: plan.planTypeNormalized,
  }))
}

export async function listBilalsadasubDataBundleNetworkProviders(networkProviders: NetworkProvider[], options?: { forceRefresh?: boolean }) {
  if (!isBilalsadasubBillsEnabled()) return networkProviders
  const plans = await getPricedBilalsadasubPlans(options)
  const byNetwork = new Map<number, BillDataBundle[]>()
  for (const bundle of toBundles(plans)) {
    const id = bundle.providerNetworkId!
    byNetwork.set(id, [...(byNetwork.get(id) ?? []), bundle])
  }
  const merged = networkProviders.map(provider => {
    const bundles = byNetwork.get(NETWORK_IDS[normalizeNetwork(provider.name)])
    if (!bundles?.length) return provider
    const seen = new Set<string>()
    const dataBundles = [...(provider.dataBundles ?? []), ...bundles].filter(bundle => {
      const key = `${bundle.provider || 'flutterwave'}:${bundle.itemCode}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }).sort((a, b) => a.amount - b.amount)
    return { ...provider, dataBundles }
  })
  lastPricedProviders = merged
  return merged
}

export async function listBilalsadasubDataBundleNetworkProvidersSafe(networkProviders: NetworkProvider[], options?: { forceRefresh?: boolean }) {
  try { return await listBilalsadasubDataBundleNetworkProviders(networkProviders, options) }
  catch (error) {
    console.warn('[bilalsadasub-bills] catalog failed', error instanceof Error ? error.message : 'unknown error')
    return lastPricedProviders ?? networkProviders
  }
}

export async function getBilalsadasubBalance(): Promise<ProviderBalance> {
  const label = 'Bilal SadaSub float'
  if (!isBilalsadasubBillsEnabled()) return { provider: 'bilalsadasub', label, configured: false, balance: null }
  // The public docs do not describe a balance endpoint authenticated with the stored API key.
  // Do not call the Basic-auth token-generation route or keep account passwords just for a card.
  return { provider: 'bilalsadasub', label, configured: true, balance: null,
    balanceSupported: false,
    message: 'Bilal SadaSub does not document an API-key wallet balance lookup.' }
}

function mapStatus(value: string): 'success' | 'failed' | 'pending' | 'unknown' {
  const status = value.trim().toLowerCase()
  if (status === 'success' || status === 'successful' || status === 'delivered') return 'success'
  if (status === 'fail' || status === 'failed' || status === 'error') return 'failed'
  if (status === 'pending' || status === 'processing' || status === 'new') return 'pending'
  return 'unknown'
}

function readProviderMessage(body: Record<string, unknown>, text: string) {
  return readString(body.message) || readString(body.error) || (text.length < 200 ? text.trim() : '')
}

function mapPurchase(response: ApiResult, reference: string, networkId: number, planId?: number): BilalsadasubPaymentResult {
  const body = isRecord(response.json) ? response.json : {}
  const rawStatus = readString(body.status) || readString(body.transaction_status)
  const status = mapStatus(rawStatus)
  const providerReference = readString(body['request-id']) || readString(body.request_id) || readString(body.transid) || reference
  const message = readProviderMessage(body, response.text)
  if (status === 'success') return { provider: 'bilalsadasub', reference, status: 'success', rawStatus,
    providerReference, payload: body, networkId, planId }
  if (status === 'failed' || (response.status >= 400 && response.status < 500)) {
    return { provider: 'bilalsadasub', reference, status: 'failed', rawStatus: rawStatus || String(response.status),
      providerReference, reason: message || 'Bilal SadaSub rejected the purchase.', payload: body, networkId, planId }
  }
  return { provider: 'bilalsadasub', reference, status: 'failed', rawStatus: rawStatus || 'INDETERMINATE',
    providerReference, reason: message || 'Bilal SadaSub is still processing the purchase.', payload: body,
    networkId, planId, indeterminate: true }
}

function localNigerianPhone(phone: string) {
  const digits = phone.replace(/\D/g, '')
  if (digits.startsWith('234') && digits.length === 13) return `0${digits.slice(3)}`
  if (digits.length === 10) return `0${digits}`
  return digits
}

function isTransportError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  const code = isRecord(error) && 'code' in error ? String(error.code) : ''
  return /fetch failed|ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|socket|timeout|aborted/i.test(`${message} ${code}`)
}

function failure(reference: string, error: unknown, context: { networkId: number; planId?: number }): BilalsadasubPaymentResult {
  const indeterminate = isTransportError(error)
  return { provider: 'bilalsadasub', reference, status: 'failed', rawStatus: indeterminate ? 'TRANSPORT_ERROR' : 'REQUEST_ERROR',
    reason: indeterminate ? 'Could not confirm the Bilal SadaSub response. The purchase may have completed.'
      : error instanceof Error ? error.message : 'Bilal SadaSub purchase failed.', ...context, indeterminate }
}

export async function createBilalsadasubDataPayment(input: { networkId: number; mobileNumber: string; planId: string; reference: string }): Promise<BilalsadasubPaymentResult> {
  const planId = Number(input.planId)
  if (!NETWORKS[input.networkId] || !Number.isInteger(planId)) return { provider: 'bilalsadasub', reference: input.reference, status: 'failed', rawStatus: 'INVALID_PLAN', reason: 'Invalid Bilal SadaSub plan.', networkId: input.networkId }
  try {
    const response = await request('POST', '/api/data', { network: input.networkId, phone: localNigerianPhone(input.mobileNumber), data_plan: planId, 'request-id': input.reference, bypass: false })
    return mapPurchase(response, input.reference, input.networkId, planId)
  } catch (error) { return failure(input.reference, error, { networkId: input.networkId, planId }) }
}

export async function createBilalsadasubAirtimePayment(input: { networkId: number; mobileNumber: string; amount: number; reference: string }): Promise<BilalsadasubPaymentResult> {
  if (!NETWORKS[input.networkId] || !Number.isFinite(input.amount) || input.amount <= 0) return { provider: 'bilalsadasub', reference: input.reference, status: 'failed', rawStatus: 'INVALID_REQUEST', reason: 'Invalid Bilal SadaSub airtime request.', networkId: input.networkId }
  try {
    const response = await request('POST', '/api/topup', { network: input.networkId, phone: localNigerianPhone(input.mobileNumber), plan_type: 'VTU', amount: Math.round(input.amount), 'request-id': input.reference, bypass: false })
    return mapPurchase(response, input.reference, input.networkId)
  } catch (error) { return failure(input.reference, error, { networkId: input.networkId }) }
}

export function getBilalsadasubNetworkId(networkName: string) {
  return NETWORK_IDS[normalizeNetwork(networkName)]
}

export async function getBilalsadasubTransactionStatus(reference: string): Promise<BilalsadasubTransactionLookup> {
  const safeReference = reference.trim()
  if (!safeReference || safeReference.length > 160 || /[/?#]/.test(safeReference)) throw new Error('A valid Bilal SadaSub request reference is required.')
  const response = await request('GET', `/api/requery/${encodeURIComponent(safeReference)}`)
  const body = isRecord(response.json) ? response.json : {}
  const data = isRecord(body.data) ? body.data : {}
  if (response.status >= 400) throw new Error(`Bilal SadaSub status lookup failed (${response.status}).`)
  const rawStatus = readString(data.transaction_status) || readString(data.status) || readString(body.transaction_status)
  const outcome = mapStatus(rawStatus)
  return { status: outcome, rawStatus: rawStatus || null,
    providerReference: readString(data['request-id']) || readString(data.request_id) || safeReference,
    reason: outcome === 'failed' ? readProviderMessage(data, response.text) || readProviderMessage(body, response.text) : undefined,
    payload: body }
}
