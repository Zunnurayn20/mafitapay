import type { BillDataBundle, NetworkProvider } from '@/types'
import { getDisabledDataPlanCategories, getDisabledDataPlans } from '@/lib/server/data'
import { isDataPlanCategoryDisabled } from '@/lib/data-plan-categories'
import { findBalanceInPayload, type ProviderBalance } from '@/lib/server/provider-balance'
import {
  loadPricingRules,
  normalizePlanType,
  pricePlanNgn,
  type PricingRuleRecord,
  type PricingVendor,
} from '@/lib/server/data-pricing'

/**
 * ALRAHUZDATA VTU API — data bundles and airtime.
 *
 * Docs: https://www.alrahuzdata.com.ng/api-docs/
 * Auth: Authorization: Token <token>
 *
 *   GET  /api/network/      network ids and names
 *   GET  /api/get/network/  plan catalog
 *   POST /api/data/     buy data
 *   POST /api/topup/    buy airtime
 *
 * Ported from the online-data-sub repo, with two deliberate departures: that version works in
 * kobo and simulates a successful purchase when no token is configured. Here everything is whole
 * naira, and an unconfigured provider reports failure -- a fake success would debit a real wallet.
 *
 * Note the network ids are NOT the same as Amigo's: 9mobile is 3 here and 9 there. A plan id is
 * only ever meaningful to the provider that issued it, which is why bundles carry both
 * providerPlanId and providerNetworkId.
 */

export type AlrahuzdataPaymentResult = {
  provider: 'alrahuzdata'
  reference: string
  status: 'success' | 'failed'
  rawStatus?: string
  reason?: string
  providerReference?: string
  payload?: Record<string, unknown>
  networkId?: number
  planId?: number
  /** True when we could not establish whether the provider acted. Never retry these. */
  indeterminate?: boolean
}

export type AlrahuzdataTransactionLookup = {
  status: 'success' | 'failed' | 'pending' | 'unknown'
  rawStatus: string | null
  providerReference: string
  reason?: string
  payload?: Record<string, unknown>
}

type AlrahuzdataPlan = {
  networkId: number
  planId: number
  size: string
  validity: string
  wholesaleNgn: number
  planType: string
}

type AlrahuzdataPlanCache = {
  expiresAt: number
  plans: AlrahuzdataPlan[]
}

const ALRAHUZDATA_CATALOG_TTL_MS = 5 * 60 * 1000
const ALRAHUZDATA_MAX_ATTEMPTS = 3
const ALRAHUZDATA_MIN_AIRTIME_NGN = 50
const BILLS_LOGGING_ENABLED = process.env.MAFITAPAY_DEBUG_BILLS === '1'
const ALRAHUZDATA_VENDOR: PricingVendor = 'alrahuzdata'

let alrahuzdataNetworkNamesById: Record<number, string> = {}
let alrahuzdataNetworkIdsByName: Record<string, number> = {}
let alrahuzdataNetworkMapPromise: Promise<void> | null = null

/** Vendor wholesale catalog only — operator margins are applied per request. */
let alrahuzdataPlanCache: AlrahuzdataPlanCache | null = null
let alrahuzdataPlanPromise: Promise<AlrahuzdataPlan[]> | null = null
/** Last successfully priced provider list, used only as a fallback on catalog errors. */
let alrahuzdataLastPricedProviders: NetworkProvider[] | null = null

/**
 * Drop the cached vendor catalog. Pricing rules are not cached with the catalog, so a margin
 * change does not require this — call it when the wholesale plan list itself must be refreshed.
 */
export function clearAlrahuzdataCatalogCache() {
  alrahuzdataPlanCache = null
  alrahuzdataPlanPromise = null
}

export type PricedAlrahuzdataPlan = AlrahuzdataPlan & {
  network: string
  planTypeNormalized: string
  costNgn: number
  marginNgn: number
  retailNgn: number
  manualRetailNgn: number | null
  ruleId: string | null
}

function logAlrahuzdataBills(event: string, details?: Record<string, unknown>) {
  if (!BILLS_LOGGING_ENABLED) return
  const payload = details ? ` ${JSON.stringify(details)}` : ''
  console.log(`[alrahuzdata-bills] ${event}${payload}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.replace(/,/g, ''))
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function getAlrahuzdataConfig() {
  return {
    baseUrl: (process.env.MAFITAPAY_ALRAHUZDATA_BASE_URL?.trim() || 'https://www.alrahuzdata.com.ng').replace(/\/+$/, ''),
    token: process.env.MAFITAPAY_ALRAHUZDATA_TOKEN?.trim() || '',
    airtimeType: process.env.MAFITAPAY_ALRAHUZDATA_AIRTIME_TYPE?.trim() || 'VTU',
  }
}

export function isAlrahuzdataBillsEnabled() {
  return Boolean(getAlrahuzdataConfig().token)
}

function normalizeTransactionStatus(value: unknown): AlrahuzdataTransactionLookup['status'] {
  const status = readString(value).toLowerCase().trim()
  if (['success', 'successful', 'completed', 'complete', 'delivered', 'done'].includes(status)) return 'success'
  if (['failed', 'failure', 'fail', 'rejected', 'cancelled', 'canceled', 'error'].includes(status)) return 'failed'
  if (['pending', 'processing', 'queued', 'initiated', 'in progress', 'in_progress', 'new'].includes(status)) return 'pending'
  return 'unknown'
}

/**
 * Retrieve an existing ALRAHUZDATA data or airtime transaction using its numeric order ID.
 * This never submits a vend.
 */
export async function getAlrahuzdataTransactionStatus(
  providerReference: string,
  type: 'data' | 'airtime' = 'data',
): Promise<AlrahuzdataTransactionLookup> {
  let id = providerReference.trim()
  if (!id || id.length > 160 || /[/?#]/.test(id)) throw new Error('A valid ALRAHUZDATA transaction ID is required.')

  // A vend timeout can happen before the purchase response returns its numeric ID. The docs expose
  // a paginated order list, so look up by our customer_ref first instead of guessing or retrying.
  if (/^MFP-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(id)) {
    const listPath = type === 'airtime' ? '/api/topup/' : '/api/data/'
    const list = await alrahuzdataRequest('GET', listPath)
    if (list.status >= 400) throw new Error(`ALRAHUZDATA order list failed (${list.status}).`)
    const rows: Record<string, unknown>[] = []
    const collect = (value: unknown) => {
      if (Array.isArray(value)) { for (const item of value) collect(item); return }
      if (!isRecord(value)) return
      const rowId = readString(value.id)
      if (rowId && (value.customer_ref || value.customerRef || value.reference)) rows.push(value)
      for (const [key, child] of Object.entries(value)) {
        if (['data', 'results', 'transactions', 'orders'].includes(key.toLowerCase())) collect(child)
      }
    }
    collect(list.json)
    const found = rows.find(row => [row.customer_ref, row.customerRef, row.reference].some(value => readString(value) === id))
    if (!found) return { status: 'unknown', rawStatus: 'NOT_FOUND_IN_RECENT_ORDERS', providerReference: id }
    id = readString(found.id)
  }

  const path = type === 'airtime' ? `/api/topup/${encodeURIComponent(id)}` : `/api/data/${encodeURIComponent(id)}`
  const { status, json } = await alrahuzdataRequest('GET', path)
  const envelope = isRecord(json) ? json : {}
  const data = isRecord(envelope.data) ? envelope.data : {}
  const transaction = isRecord(data.transaction) ? data.transaction : isRecord(envelope.transaction) ? envelope.transaction : data
  const rawStatus = [
    transaction.Status, transaction.status, transaction.status_code,
    data.Status, data.status, data.status_code,
    envelope.Status, envelope.status_code,
  ].map(readString).find(Boolean) ?? ''
  const normalized = normalizeTransactionStatus(rawStatus)
  const message = readString(transaction.api_response)
    || readString(transaction.response)
    || readString(transaction.message)
    || readString(data.api_response)
    || readString(data.response)
    || readString(data.message)
    || readString(envelope.api_response)
    || readString(envelope.message)

  if (status >= 400) throw new Error(`ALRAHUZDATA status lookup failed (${status}).`)

  return {
    status: normalized,
    rawStatus: rawStatus || null,
    providerReference: id,
    reason: normalized === 'failed' ? message || undefined : undefined,
    payload: isRecord(json) ? json : undefined,
  }
}

/**
 * Prepaid float ALRAHUZDATA holds for us — the wallet bills and airtime are vended against.
 *
 * The account endpoint has moved between deployments, so the path is overridable and the balance
 * field is located by search rather than a fixed key. Fails soft: this backs an admin display, so
 * an unreachable provider should read "unavailable" beside the other figures, not blank the page.
 */
export async function getAlrahuzdataBalance(): Promise<ProviderBalance> {
  const config = getAlrahuzdataConfig()
  const label = 'ALRAHUZDATA float'

  if (!config.token) {
    return {
      provider: 'alrahuzdata',
      label,
      configured: false,
      balance: null,
      message: 'ALRAHUZDATA token is not configured.',
    }
  }

  const path = process.env.MAFITAPAY_ALRAHUZDATA_BALANCE_PATH?.trim() || '/api/v1/wallet-balance/'

  try {
    const { status, json } = await alrahuzdataRequest('GET', path)

    if (status >= 400) {
      logAlrahuzdataBills('balance.error', { status })
      return {
        provider: 'alrahuzdata',
        label,
        configured: true,
        balance: null,
        message: `ALRAHUZDATA balance request failed (${status}).`,
      }
    }

    const balance = findBalanceInPayload(json)
    if (balance == null) {
      logAlrahuzdataBills('balance.unrecognized')
      return {
        provider: 'alrahuzdata',
        label,
        configured: true,
        balance: null,
        message: 'ALRAHUZDATA balance response did not include a recognizable balance field.',
      }
    }

    logAlrahuzdataBills('balance.ok', { balance })
    return { provider: 'alrahuzdata', label, configured: true, balance }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'ALRAHUZDATA balance request failed.'
    logAlrahuzdataBills('balance.threw', { message })
    return { provider: 'alrahuzdata', label, configured: true, balance: null, message }
  }
}

function normalizeNetworkProviderName(value: string) {
  const normalized = value.trim().toLowerCase()
  if (normalized.includes('mtn')) return 'mtn'
  if (normalized.includes('glo')) return 'glo'
  if (normalized.includes('airtel')) return 'airtel'
  if (normalized.includes('9mobile') || normalized.includes('etisalat')) return '9mobile'
  return normalized
}

function readNetworkRows(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(isRecord)
  if (!isRecord(value)) return []
  for (const key of ['data', 'networks', 'results', 'network']) {
    const nested = value[key]
    const rows = readNetworkRows(nested)
    if (rows.length) return rows
  }
  return Object.entries(value).flatMap(([name, item]) => {
    if (isRecord(item)) return [{ ...item, name: readString(item.name || item.network_name) || name }]
    if (typeof item === 'number') return [{ name, id: item }]
    return []
  })
}

async function loadAlrahuzdataNetworkMap(force = false) {
  if (!force && Object.keys(alrahuzdataNetworkNamesById).length) return
  if (alrahuzdataNetworkMapPromise) return alrahuzdataNetworkMapPromise
  alrahuzdataNetworkMapPromise = (async () => {
    const { status, json } = await alrahuzdataRequest('GET', '/api/network/')
    if (status >= 400) throw new Error(`ALRAHUZDATA network list failed (${status}).`)
    const byId: Record<number, string> = {}
    const byName: Record<string, number> = {}
    for (const row of readNetworkRows(json)) {
      const id = readNumber(row.id) ?? readNumber(row.network_id) ?? readNumber(row.network)
      const name = readString(row.name || row.network_name || row.network || row.networkName)
      if (id == null || !name) continue
      byId[id] = name
      byName[normalizeNetworkProviderName(name)] = id
    }
    if (!Object.keys(byId).length) throw new Error('ALRAHUZDATA network list returned no recognizable network IDs.')
    alrahuzdataNetworkNamesById = byId
    alrahuzdataNetworkIdsByName = byName
  })().finally(() => { alrahuzdataNetworkMapPromise = null })
  return alrahuzdataNetworkMapPromise
}

export async function resolveAlrahuzdataNetworkId(networkName: string): Promise<number | undefined> {
  await loadAlrahuzdataNetworkMap()
  return alrahuzdataNetworkIdsByName[normalizeNetworkProviderName(networkName)]
}

export function getAlrahuzdataNetworkId(networkName: string): number | undefined {
  return alrahuzdataNetworkIdsByName[normalizeNetworkProviderName(networkName)]
}

function digitsOnly(phone: string) {
  const digits = phone.replace(/\D/g, '')
  if (digits.length === 13 && digits.startsWith('234')) return `0${digits.slice(3)}`
  return digits
}

/**
 * Transport-level failures leave the request in an unknown state -- the provider may have acted.
 * Callers must treat these as final rather than retrying against another provider.
 */
function isTransportError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  const code = isRecord(error) && 'code' in error ? String(error.code) : ''
  return /fetch failed|ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|socket|timeout|aborted/i.test(`${message} ${code}`)
}

function transportMessage(error: unknown) {
  if (isTransportError(error)) {
    return 'Could not reach ALRAHUZDATA. The purchase may or may not have gone through.'
  }
  return error instanceof Error ? error.message : 'ALRAHUZDATA request failed.'
}

async function alrahuzdataRequest(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: unknown; text: string }> {
  const config = getAlrahuzdataConfig()
  if (!config.token) {
    throw new Error('ALRAHUZDATA is not configured.')
  }

  const url = `${config.baseUrl}${path.startsWith('/') ? path : `/${path}`}`
  let lastError: unknown

  for (let attempt = 1; attempt <= ALRAHUZDATA_MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: `Token ${config.token}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      })

      const text = await response.text()
      let json: unknown = null
      try {
        json = text ? JSON.parse(text) : null
      } catch {
        json = { raw: text }
      }

      return { status: response.status, json, text }
    } catch (error) {
      lastError = error
      // Only catalog GETs are safe to retry. A timed-out purchase POST may still have been fulfilled.
      if (method !== 'GET' || !isTransportError(error) || attempt === ALRAHUZDATA_MAX_ATTEMPTS) throw error
      await new Promise(resolve => setTimeout(resolve, 400 * attempt))
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/**
 * ALRAHUZDATA answers the catalog with network-keyed arrays (MTN_PLAN, GLO_PLAN, ...) but the shape
 * has moved around, so fall back through the other layouts seen in the wild.
 */
function extractPlanRows(json: unknown): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  const visit = (value: unknown, networkHint = '') => {
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, networkHint)
      return
    }
    if (!isRecord(value)) return
    const rowNetworkName = readString(value.network_name || value.networkName || value.plan_network)
      || (typeof value.network === 'string' && readNumber(value.network) == null ? readString(value.network) : '')
    const currentNetworkHint = networkHint || rowNetworkName
    const hasId = ['id', 'dataplan_id', 'plan_id', 'data_id'].some(key => readNumber(value[key]) != null)
    const hasPrice = ['plan_amount', 'amount', 'price'].some(key => readNumber(value[key]) != null)
    const hasPlan = ['plan', 'size', 'plan_size', 'data_size', 'plan_name', 'name'].some(key => readString(value[key]))
    if (hasId && hasPrice && hasPlan) {
      rows.push({ ...value, __networkName: currentNetworkHint || readString(value.networkname) })
      return
    }
    for (const [key, child] of Object.entries(value)) {
      const normalizedKey = key.replace(/_PLAN$/i, '').replace(/_/g, ' ')
      const childName = isRecord(child) ? readString(child.name || child.network_name) : ''
      const normalizedNetworkKey = normalizeNetworkProviderName(normalizedKey)
      const hint = currentNetworkHint || (alrahuzdataNetworkIdsByName[normalizedNetworkKey] !== undefined
        ? normalizedKey
        : childName && /network/i.test(key) ? childName : '')
      visit(child, hint)
    }
  }
  visit(json)
  return rows
}

function networkIdFromName(name: string): number | null {
  return getAlrahuzdataNetworkId(name) ?? null
}

function normalizeSize(size: string) {
  const trimmed = size.trim()
  if (!trimmed) return 'Data'

  const unitMatch = trimmed.match(/^([\d,.]+)\s*(GB|MB)$/i)
  if (unitMatch) {
    const value = Number(unitMatch[1].replace(/,/g, ''))
    if (Number.isFinite(value)) {
      const unit = unitMatch[2].toUpperCase()
      const normalizedValue = (amount: number) => String(Number(amount.toFixed(3)))
      if (unit === 'MB' && value >= 1000) return `${normalizedValue(value / 1000)}GB`
      return `${normalizedValue(value)}${unit}`
    }
  }

  const numeric = Number(trimmed)
  if (Number.isFinite(numeric)) {
    return numeric >= 1 ? `${numeric}GB` : `${Math.round(numeric * 1000)}MB`
  }
  return trimmed
}

function normalizePlanSizeForMatching(size: string) {
  return normalizeSize(size).toLowerCase().replace(/\s+/g, '')
}

function normalizeValidityForMatching(validity: string) {
  return validity
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/days?/g, 'day')
    .replace(/hours?/g, 'hour')
}

function parsePlanRow(row: Record<string, unknown>): AlrahuzdataPlan | null {
  const planId =
    readNumber(row.id)
    ?? readNumber(row.dataplan_id)
    ?? readNumber(row.plan_id)
    ?? readNumber(row.data_id)
  const networkId =
    readNumber(row.network)
    ?? readNumber(row.network_id)
    ?? networkIdFromName(readString(row.plan_network || row.network_name || row.networkname || row.networkName || row.__networkName || (typeof row.network === 'string' ? row.network : '')))
  const wholesaleNgn =
    readNumber(row.plan_amount)
    ?? readNumber(row.amount)
    ?? readNumber(row.price)

  if (planId == null || networkId == null || wholesaleNgn == null) return null
  if (!alrahuzdataNetworkNamesById[networkId]) return null

  const planLabel = readString(row.plan)
  const listedSizeValue = readString(row.size || row.plan_size || row.data_size || row.plan_name || row.name)
  const listedSizeUnit = readString(row.plan_Volume || row.plan_volume || row.size_unit || row.unit)
  const listedSize = listedSizeValue && /^(?:\d+(?:[.,]\d+)?)$/.test(listedSizeValue) && /^(?:GB|MB)$/i.test(listedSizeUnit)
    ? `${listedSizeValue}${listedSizeUnit}`
    : listedSizeValue
  // Classic catalog rows can use `plan` for a numeric plan ID while `size` holds the bundle name.
  const rawSize = /^\d+$/.test(planLabel) && planLabel === String(planId) ? listedSize : (planLabel || listedSize)
  const size = normalizeSize(rawSize || 'Data')
  const validity = readString(row.month_validate || row.validity || row.plan_validity || row.day) || '—'
  const planType = readString(row.plan_type || row.type || row.category)

  return { networkId, planId, size, validity, wholesaleNgn, planType }
}

function toAlrahuzdataBundles(plans: PricedAlrahuzdataPlan[]): BillDataBundle[] {
  return plans.map(plan => ({
    label: plan.size,
    amount: plan.retailNgn,
    itemCode: `ALRAHUZDATA_PLAN_${plan.planId}`,
    billerCode: `ALRAHUZDATA_NETWORK_${plan.networkId}`,
    itemName: plan.size,
    validity: plan.validity,
    provider: 'alrahuzdata' as const,
    providerPlanId: String(plan.planId),
    providerNetworkId: plan.networkId,
    planType: plan.planTypeNormalized,
    efficiencyLabel: plan.planTypeNormalized !== 'STANDARD' ? plan.planTypeNormalized : (plan.planType || undefined),
  }))
}

function applyAlrahuzdataPricing(plans: AlrahuzdataPlan[], rules: PricingRuleRecord[]): PricedAlrahuzdataPlan[] {
  return plans.map(plan => {
    const network = alrahuzdataNetworkNamesById[plan.networkId] || 'Unknown'
    const planTypeNormalized = normalizePlanType(plan.planType)
    const priced = pricePlanNgn(
      rules,
      {
        network,
        planType: planTypeNormalized,
        variationCode: String(plan.planId),
        vendor: ALRAHUZDATA_VENDOR,
      },
      plan.wholesaleNgn,
    )
    return {
      ...plan,
      network,
      planTypeNormalized,
      costNgn: priced.costNgn,
      marginNgn: priced.marginNgn,
      retailNgn: priced.retailNgn,
      manualRetailNgn: priced.manualRetailNgn,
      ruleId: priced.ruleId,
    }
  })
}

function mergeAlrahuzdataBundles(existing: BillDataBundle[] | undefined, incoming: BillDataBundle[]) {
  const merged = [...(existing ?? []), ...incoming]
  const seen = new Set<string>()

  return merged
    .filter(bundle => {
      const key = `${bundle.provider || 'flutterwave'}:${bundle.itemCode}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => a.amount - b.amount)
}

async function fetchAlrahuzdataPlans(): Promise<AlrahuzdataPlan[]> {
  await loadAlrahuzdataNetworkMap()
  const { status, json } = await alrahuzdataRequest('GET', '/api/get/network/')
  if (status >= 400) {
    throw new Error(`ALRAHUZDATA plan catalog failed (${status}).`)
  }

  const rows = extractPlanRows(json)
  const plans = rows.map(parsePlanRow).filter((plan): plan is AlrahuzdataPlan => plan !== null)

  logAlrahuzdataBills('catalog.response', { rows: rows.length, plans: plans.length })

  if (rows.length > 0 && plans.length === 0) {
    // The endpoint answered but nothing matched the shapes we know about. Surface it rather than
    // quietly serving an empty catalog.
    throw new Error('ALRAHUZDATA plan catalog returned no recognizable plans.')
  }

  return plans
}

/** Wholesale plans with a short TTL. Margins are never stored here. */
export async function getCachedAlrahuzdataPlans(options?: { forceRefresh?: boolean }): Promise<AlrahuzdataPlan[]> {
  const now = Date.now()
  if (!options?.forceRefresh && alrahuzdataPlanCache && alrahuzdataPlanCache.expiresAt > now) {
    logAlrahuzdataBills('catalog.cache-hit', { expiresInMs: alrahuzdataPlanCache.expiresAt - now, plans: alrahuzdataPlanCache.plans.length })
    return alrahuzdataPlanCache.plans
  }

  if (alrahuzdataPlanPromise) {
    logAlrahuzdataBills('catalog.join')
    return alrahuzdataPlanPromise
  }

  logAlrahuzdataBills('catalog.request')
  alrahuzdataPlanPromise = fetchAlrahuzdataPlans()
    .then(plans => {
      alrahuzdataPlanCache = {
        expiresAt: Date.now() + ALRAHUZDATA_CATALOG_TTL_MS,
        plans,
      }
      return plans
    })
    .catch(error => {
      logAlrahuzdataBills('catalog.error', {
        message: error instanceof Error ? error.message : 'Unknown ALRAHUZDATA catalog error.',
      })
      throw error
    })
    .finally(() => {
      alrahuzdataPlanPromise = null
    })

  return alrahuzdataPlanPromise
}

/** Vendor catalog (cached) with current pricing rules (uncached) applied. */
export async function getPricedAlrahuzdataPlans(options?: { forceRefresh?: boolean; includeDisabled?: boolean }): Promise<PricedAlrahuzdataPlan[]> {
  const [plans, rules, disabled, disabledCategories] = await Promise.all([
    getCachedAlrahuzdataPlans(options),
    loadPricingRules(),
    getDisabledDataPlans(),
    getDisabledDataPlanCategories(),
  ])
  if (options?.includeDisabled) return applyAlrahuzdataPricing(plans, rules)
  const disabledKeys = new Set(disabled.filter(plan => plan.vendor === 'alrahuzdata').map(plan => `${plan.networkId}:${plan.planId}`))
  return applyAlrahuzdataPricing(plans, rules).filter(plan => (
    !disabledKeys.has(`${plan.networkId}:${plan.planId}`)
    && !isDataPlanCategoryDisabled(disabledCategories, 'network', plan.network)
    && !isDataPlanCategoryDisabled(disabledCategories, 'plan_type', plan.planTypeNormalized)
  ))
}

/**
 * Authoritative price for one ALRAHUZDATA plan. The purchase path must use this rather than a price
 * supplied by the client.
 */
export async function getAlrahuzdataPlanForPurchase(
  networkId: number,
  planId: string,
): Promise<PricedAlrahuzdataPlan | null> {
  const priced = await getPricedAlrahuzdataPlans()
  return priced.find(plan => plan.networkId === networkId && String(plan.planId) === String(planId)) ?? null
}

/**
 * Find available ALRAHUZDATA SME alternatives that vend the same network, data size, and validity.
 * Only the SME 1/SME 2 categories are interchangeable; other plan types are never substituted.
 * Candidates that would cost the customer more than their selected plan are excluded.
 */
export async function getEquivalentAlrahuzdataSmePlans(
  selectedPlan: PricedAlrahuzdataPlan,
  maxRetailNgn: number,
): Promise<PricedAlrahuzdataPlan[]> {
  const alternateType = selectedPlan.planTypeNormalized === 'SME'
    ? 'SME2'
    : selectedPlan.planTypeNormalized === 'SME2'
      ? 'SME'
      : null
  if (!alternateType) return []

  const plans = await getPricedAlrahuzdataPlans()
  return plans
    .filter(plan => (
      plan.networkId === selectedPlan.networkId
      && plan.planTypeNormalized === alternateType
      && normalizePlanSizeForMatching(plan.size) === normalizePlanSizeForMatching(selectedPlan.size)
      && normalizeValidityForMatching(plan.validity) === normalizeValidityForMatching(selectedPlan.validity)
      && plan.retailNgn <= maxRetailNgn
      && plan.planId !== selectedPlan.planId
    ))
    .sort((left, right) => left.retailNgn - right.retailNgn || left.costNgn - right.costNgn)
}

export async function listAlrahuzdataDataBundleNetworkProviders(
  networkProviders: NetworkProvider[],
  options?: { forceRefresh?: boolean },
): Promise<NetworkProvider[]> {
  if (!isAlrahuzdataBillsEnabled()) return networkProviders

  const priced = await getPricedAlrahuzdataPlans(options)
  const bundlesByNetworkId = new Map<number, BillDataBundle[]>()
  for (const bundle of toAlrahuzdataBundles(priced)) {
    const networkId = bundle.providerNetworkId
    if (networkId === undefined) continue
    const current = bundlesByNetworkId.get(networkId) ?? []
    current.push(bundle)
    bundlesByNetworkId.set(networkId, current)
  }

  const mergedProviders = networkProviders.map(provider => {
    const networkKey = normalizeNetworkProviderName(provider.name)
    const networkId = alrahuzdataNetworkIdsByName[networkKey]
    const bundles = networkId ? bundlesByNetworkId.get(networkId) : undefined
    return bundles && bundles.length > 0
      ? { ...provider, dataBundles: mergeAlrahuzdataBundles(provider.dataBundles, bundles) }
      : provider
  })

  alrahuzdataLastPricedProviders = mergedProviders
  return mergedProviders
}

export async function listAlrahuzdataDataBundleNetworkProvidersSafe(
  networkProviders: NetworkProvider[],
  options?: { forceRefresh?: boolean },
): Promise<NetworkProvider[]> {
  try {
    return await listAlrahuzdataDataBundleNetworkProviders(networkProviders, options)
  } catch (error) {
    logAlrahuzdataBills('catalog.fallback', {
      message: error instanceof Error ? error.message : 'Unknown ALRAHUZDATA catalog fallback error.',
    })
    return alrahuzdataLastPricedProviders ?? networkProviders
  }
}

/** Distinct plan types currently in the ALRAHUZDATA catalog (for the admin form). */
export async function listAlrahuzdataPlanTypes(): Promise<string[]> {
  try {
    const plans = await getCachedAlrahuzdataPlans()
    return Array.from(new Set(plans.map(plan => normalizePlanType(plan.planType)))).sort()
  } catch {
    return []
  }
}

/**
 * ALRAHUZDATA reports failures with HTTP 200 and a status field, so the body decides the outcome.
 * Anything we cannot read as an explicit success is treated as a failure.
 */
function mapPurchaseResult(
  status: number,
  json: unknown,
  text: string,
  reference: string,
  context: { networkId: number; planId?: number },
): AlrahuzdataPaymentResult {
  const record = isRecord(json) ? json : {}
  const dataRecord = isRecord(record.data) ? record.data : {}
  const statusText = (readString(record.Status) || readString(record.status) || readString(record.status_code)
    || readString(dataRecord.Status) || readString(dataRecord.status) || readString(dataRecord.status_code)).toLowerCase()
  const apiCode = readNumber(record.status) ?? readNumber(record.Status) ?? readNumber(record.code)
    ?? readNumber(dataRecord.status) ?? readNumber(dataRecord.Status) ?? readNumber(dataRecord.code)

  const message =
    readString(record.api_response)
    || readString(record.message)
    || readString(record.msg)
    || readString(record.error)
    || readString(dataRecord.api_response)
    || readString(dataRecord.message)
    || readString(dataRecord.msg)
    || readString(dataRecord.error)
    || (text && text.length < 200 ? text : '')
    || (status >= 400 ? `ALRAHUZDATA HTTP ${status}` : '')

  const providerReference =
    readString(record.id)
    || readString(dataRecord.id)
    || readString(record.ident)
    || readString(record.reference)
    || readString(record.transid)
    || readString(record.transaction_id)
    || readString(record['request-id'])
    || readString(record.request_id)
    || readString(dataRecord.ident)
    || readString(dataRecord['request-id'])
    || readString(dataRecord.request_id)
    || undefined

  const looksSuccessful =
    statusText.includes('success')
    || statusText === 'ok'
    || statusText === 'delivered'
    || apiCode === 1
    || apiCode === 200
    || record.success === true
    || record.Status === true
    || dataRecord.success === true
    || dataRecord.Status === true
    || readString(record.api_response || dataRecord.api_response).toLowerCase().includes('success')

  const looksFailed =
    (status >= 400 && status < 500)
    || statusText.includes('fail')
    || statusText.includes('error')
    || statusText.includes('insufficient')
    || record.success === false
    || record.Status === false
    || dataRecord.success === false
    || dataRecord.Status === false

  const success = !looksFailed && looksSuccessful

  return {
    provider: 'alrahuzdata',
    reference,
    status: success ? 'success' : 'failed',
    rawStatus: statusText || String(status),
    reason: success ? undefined : (message || 'ALRAHUZDATA purchase failed.'),
    providerReference: providerReference || undefined,
    payload: isRecord(json) ? json : undefined,
    networkId: context.networkId,
    planId: context.planId,
    // A 2xx with no readable status means we cannot prove either outcome.
    // A server error may happen after a vendor has accepted the order. Do not let the
    // caller retry with another plan unless ALRAHUZDATA gave an explicit rejection.
    indeterminate: status >= 500 || (!looksFailed && !looksSuccessful && status < 400),
  }
}

export async function createAlrahuzdataDataPayment(input: {
  networkId: number
  mobileNumber: string
  planId: string
  reference: string
}): Promise<AlrahuzdataPaymentResult> {
  const planId = Number(input.planId)
  if (!Number.isFinite(planId)) {
    return {
      provider: 'alrahuzdata',
      reference: input.reference,
      status: 'failed',
      rawStatus: 'INVALID_PLAN',
      reason: 'Invalid ALRAHUZDATA plan id.',
      networkId: input.networkId,
    }
  }

  if (!alrahuzdataNetworkNamesById[input.networkId]) {
    return {
      provider: 'alrahuzdata',
      reference: input.reference,
      status: 'failed',
      rawStatus: 'UNSUPPORTED_NETWORK',
      reason: 'Selected network is not supported by ALRAHUZDATA.',
      networkId: input.networkId,
      planId,
    }
  }

  logAlrahuzdataBills('purchase.request', { kind: 'data', networkId: input.networkId, planId, reference: input.reference })

  try {
    const requestBody = {
      network: input.networkId,
      mobile_number: digitsOnly(input.mobileNumber),
      plan: planId,
      customer_ref: input.reference,
    }
    let response = await alrahuzdataRequest('POST', '/api/data/', { ...requestBody, Ported_number: false })
    let result = mapPurchaseResult(response.status, response.json, response.text, input.reference, { networkId: input.networkId, planId })

    // A ported line can be identified by its original prefix even though it now belongs
    // to the requested network. ALRAHUZDATA requires Ported_number=true for that case.
    // Retry only after their explicit 4xx network mismatch, never after a timeout or
    // ambiguous response that could have completed the purchase.
    const explicitNetworkMismatch = response.status >= 400 && response.status < 500
      && /not\s+(?:an?\s+)?(?:mtn|airtel|glo|9mobile)\s+(?:user|number)|(?:number|phone).{0,40}(?:wrong\s+network|not\s+on\s+the\s+selected\s+network)/i.test(response.text)
    if (result.status === 'failed' && explicitNetworkMismatch) {
      logAlrahuzdataBills('purchase.retry_ported_number', { networkId: input.networkId, planId, reference: input.reference })
      response = await alrahuzdataRequest('POST', '/api/data/', { ...requestBody, Ported_number: true })
      result = mapPurchaseResult(response.status, response.json, response.text, input.reference, { networkId: input.networkId, planId })
    }

    logAlrahuzdataBills('purchase.response', { kind: 'data', status: result.status, rawStatus: result.rawStatus })
    return result
  } catch (error) {
    const indeterminate = isTransportError(error)
    logAlrahuzdataBills('purchase.error', { kind: 'data', message: transportMessage(error), indeterminate })
    return {
      provider: 'alrahuzdata',
      reference: input.reference,
      status: 'failed',
      rawStatus: indeterminate ? 'TRANSPORT_ERROR' : 'REQUEST_ERROR',
      reason: transportMessage(error),
      networkId: input.networkId,
      planId,
      indeterminate,
    }
  }
}

export async function createAlrahuzdataAirtimePayment(input: {
  networkId: number
  mobileNumber: string
  amount: number
  reference: string
}): Promise<AlrahuzdataPaymentResult> {
  if (!alrahuzdataNetworkNamesById[input.networkId]) {
    return {
      provider: 'alrahuzdata',
      reference: input.reference,
      status: 'failed',
      rawStatus: 'UNSUPPORTED_NETWORK',
      reason: 'Selected network is not supported by ALRAHUZDATA.',
      networkId: input.networkId,
    }
  }

  const amountNgn = Math.round(input.amount)
  if (amountNgn < ALRAHUZDATA_MIN_AIRTIME_NGN) {
    return {
      provider: 'alrahuzdata',
      reference: input.reference,
      status: 'failed',
      rawStatus: 'AMOUNT_TOO_LOW',
      reason: `Minimum ALRAHUZDATA airtime is ₦${ALRAHUZDATA_MIN_AIRTIME_NGN}.`,
      networkId: input.networkId,
    }
  }

  const config = getAlrahuzdataConfig()
  logAlrahuzdataBills('purchase.request', { kind: 'airtime', networkId: input.networkId, amount: amountNgn, reference: input.reference })

  try {
    const { status, json, text } = await alrahuzdataRequest('POST', '/api/topup/', {
      network: input.networkId,
      amount: amountNgn,
      mobile_number: digitsOnly(input.mobileNumber),
      Ported_number: false,
      airtime_type: config.airtimeType,
      customer_ref: input.reference,
    })

    const result = mapPurchaseResult(status, json, text, input.reference, { networkId: input.networkId })
    logAlrahuzdataBills('purchase.response', { kind: 'airtime', status: result.status, rawStatus: result.rawStatus })
    return result
  } catch (error) {
    const indeterminate = isTransportError(error)
    logAlrahuzdataBills('purchase.error', { kind: 'airtime', message: transportMessage(error), indeterminate })
    return {
      provider: 'alrahuzdata',
      reference: input.reference,
      status: 'failed',
      rawStatus: indeterminate ? 'TRANSPORT_ERROR' : 'REQUEST_ERROR',
      reason: transportMessage(error),
      networkId: input.networkId,
      indeterminate,
    }
  }
}
