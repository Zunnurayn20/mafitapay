import { existsSync } from 'node:fs'
import { access, mkdir, readFile } from 'node:fs/promises'
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto'
import path from 'node:path'
import type { PoolClient } from 'pg'
import {
  BILL_PROVIDERS,
  CRYPTO_ASSETS,
  MOCK_TRANSACTIONS,
  MOCK_USER,
  MOCK_WALLET,
  NETWORK_PROVIDERS,
} from '../constants'
import { getCryptoNetworkFeeNgn, getDefaultNetworkFeeNgn, getEffectiveQuoteTtlSeconds } from '../crypto-rules'
import { getExecutionRailForAsset } from '../crypto-execution'
import { computeBuyRate, computeSellRate, DEFAULT_USD_MARGIN_NGN, getDefaultCryptoMarketSourceId, normalizeSellAdjustmentNgn } from '../crypto-market'
import { getRoutedTreasuryPairConfigForAsset, isRoutedTreasuryPairId } from '../routed-assets'
import { generateRef } from '../utils'
import { isAdminEmail } from '../admin-access'
import { BILL_SERVICE_TYPES } from '../bill-config'
import { DATA_PLAN_CATEGORY_TYPES, getDataPlanCategoryKey, type DataPlanCategoryType } from '../data-plan-categories'
import { hydrateCryptoAssetPricing, isCryptoMarketSnapshotFresh } from './crypto-market'
import { isPostgresEnabled, queryPostgres, queryPostgresClient, withPostgresTransaction } from './postgres'
import type { AuditLog, BankDirectoryEntry, Beneficiary, BeneficiaryVerification, BillProvider, CryptoAsset, CryptoDepositAddress, CryptoDepositEvent, CexDepositAccount, CexDepositAccountStatus, CexDepositIntent, CexExchange, CexInboundTransfer, CexInboundTransferStatus, CryptoOrder, CryptoPairId, CryptoQuote, DepositIntent, KycSubmission, LedgerEntry, NetworkProvider, PayoutRequest, ProviderDiagnosticsReport, ProviderEvent, ProviderHealthSummary, ReferralEntry, ReferralOverview, RewardAwardRecord, RewardAwardRequest, RewardRule, RewardRuleReport, RewardRuleSummary, Transaction, User, Wallet } from '../../types'
import {
  settleDirectCryptoDeposit,
  settleCryptoSellDeposit,
} from './crypto-deposit-scanner'
import crypto from 'node:crypto'

type SqliteStatement = {
  run: (...args: unknown[]) => { changes?: number }
  get: (...args: unknown[]) => unknown
  all: (...args: unknown[]) => unknown[]
}

type DatabaseSync = {
  exec: (sql: string) => void
  prepare: (sql: string) => SqliteStatement
}

type DatabaseSyncConstructor = new (path: string) => DatabaseSync

export interface StoredUser extends User {
  passwordHash: string
  passwordSalt: string
}

export interface SessionRecord {
  token: string
  userId: string
  expiresAt: string
  createdAt: string
  userAgent?: string
  ipAddress?: string
}

export interface PasswordResetTokenRecord {
  id: string
  userId: string
  tokenHash: string
  expiresAt: string
  createdAt: string
  usedAt?: string
  userAgent?: string
  ipAddress?: string
}

export interface EmailVerificationTokenRecord {
  id: string
  userId: string
  tokenHash: string
  expiresAt: string
  createdAt: string
  usedAt?: string
  userAgent?: string
  ipAddress?: string
}

export interface DeviceLoginTokenRecord {
  id: string
  userId: string
  tokenHash: string
  previousTokenHash?: string | null
  deviceLabel: string
  platform: 'android'
  createdAt: string
  lastUsedAt?: string | null
  expiresAt: string
  revokedAt?: string | null
  userAgent?: string | null
  ipAddress?: string | null
}

interface AuthRateLimitRecord {
  id: string
  action: string
  scope: string
  createdAt: string
}

export interface NotificationRecord {
  id: string
  userId: string
  title: string
  message: string
  type: 'success' | 'error' | 'info'
  read: boolean
  createdAt: string
}

export interface PushTokenRecord {
  id: string
  userId: string
  token: string
  platform: 'android' | 'ios' | 'web'
  createdAt: string
  lastSeenAt: string
}

export interface SecuritySettingsRecord {
  userId: string
  transactionPinEnabled: boolean
  hasTransactionPin: boolean
  transactionPinLockedUntil?: string
  twoFactorEnabled: boolean
  biometricEnabled: boolean
  nativeBiometricEnabled: boolean
  hasBiometricCredential: boolean
  biometricCredentialCount: number
  hasWebBiometricCredential: boolean
  webBiometricCredentialCount: number
  hasNativeBiometricCredential: boolean
  nativeBiometricCredentialCount: number
  biometricCredentialLabel?: string
  biometricLastVerifiedAt?: string
  createdAt: string
  updatedAt: string
}

export interface BiometricCredentialRecord {
  id: string
  userId: string
  credentialId: string
  publicKey: string
  counter: number
  transports: string[]
  deviceType?: string
  backedUp: boolean
  label?: string
  createdAt: string
  lastUsedAt?: string
}

interface WalletMutationInput {
  userId: string
  asset?: 'NGN' | 'RESERVE'
  balanceDelta?: number
  lockedBalanceDelta?: number
  minimumAvailableBalance?: number
  transaction: Transaction
}

type CryptoAssetRefreshState = {
  promise?: Promise<CryptoAsset[]>
  liveOnly?: boolean
}

type CryptoMarketSchedulerState = {
  interval?: NodeJS.Timeout
  kickPromise?: Promise<CryptoAsset[]>
}

const CRYPTO_MARKET_LOGGING_ENABLED = process.env.MAFITAPAY_DEBUG_CRYPTO_MARKET === '1'
const MAX_SESSIONS_PER_USER = 5
const PASSWORD_RESET_TTL_MINUTES = 30
const EMAIL_VERIFICATION_TTL_HOURS = 24
const AUTH_RATE_LIMIT_RETENTION_HOURS = 48
const TRANSACTION_PIN_LENGTH = 4
const TRANSACTION_PIN_MAX_FAILED_ATTEMPTS = 5
const TRANSACTION_PIN_LOCK_MINUTES = 15
const WEBAUTHN_CHALLENGE_TTL_MINUTES = 10
const BIOMETRIC_APPROVAL_TTL_MINUTES = 5
const MIN_REWARD_QUALIFYING_SPEND_NGN = 5_000
const REWARD_QUALIFYING_TRANSACTION_TYPES = new Set<Transaction['type']>([
  'airtime', 'data', 'electric', 'cable', 'education', 'gas', 'insurance', 'water', 'crypto_buy',
])
const DEFAULT_REWARD_RULES: RewardRule[] = [
  {
    id: 'reward_referral_inviter_first_success',
    name: 'Referral Reward',
    description: 'Pays the inviter when a referred user completes their first qualifying in-app purchase.',
    kind: 'referral',
    triggerEvent: 'first_successful_transaction',
    audience: 'inviter',
    amountNgn: 200,
    requiresReferral: true,
    excludedTransactionTypes: ['referral_bonus', 'reward_bonus'],
    isActive: true,
    createdAt: '2026-05-09T00:00:00.000Z',
    updatedAt: '2026-05-09T00:00:00.000Z',
  },
]

function isReferralRewardEligibleTransaction(transaction: Pick<Transaction, 'id' | 'type' | 'status' | 'amount'>) {
  return transaction.status === 'success'
    && REWARD_QUALIFYING_TRANSACTION_TYPES.has(transaction.type)
    && Number.isFinite(transaction.amount)
    && transaction.amount >= MIN_REWARD_QUALIFYING_SPEND_NGN
}

function readReferralBonusMetadata(metadata: Record<string, unknown> | undefined) {
  return {
    referredUserId: typeof metadata?.referredUserId === 'string' ? metadata.referredUserId : '',
    triggerTransactionId: typeof metadata?.triggerTransactionId === 'string' ? metadata.triggerTransactionId : '',
    role: typeof metadata?.role === 'string' ? metadata.role : '',
  }
}

function normalizeRewardTransactionTypes(value: unknown): Transaction['type'][] | undefined {
  if (!Array.isArray(value)) return undefined
  const filtered = value.filter((item): item is Transaction['type'] => typeof item === 'string' && item.trim().length > 0)
  return filtered.length > 0 ? filtered : undefined
}

function getConfigurableAssetExecutionRail(asset: Pick<CryptoAsset, 'id' | 'executionRail'>): CryptoAsset['executionRail'] | undefined {
  const executionRail = getExecutionRailForAsset(asset)
  if (
    executionRail === 'base_treasury'
    || executionRail === 'routed_treasury'
    || executionRail === 'sui_treasury'
    || executionRail === 'ton_treasury'
    || executionRail === 'near_intents'
  ) {
    return executionRail
  }
  return undefined
}

function assertSupportedAssetExecutionRail(asset: CryptoAsset, executionRail: CryptoAsset['executionRail'] | undefined) {
  if (!executionRail) return

  if (executionRail === 'base_treasury' && asset.id !== 'USDC_BASE' && asset.id !== 'ETH_BASE') {
    throw new Error(`${asset.id} cannot use the base treasury rail.`)
  }
  if (executionRail === 'sui_treasury' && asset.id !== 'SUI_SUI') {
    throw new Error(`${asset.id} cannot use the SUI treasury rail.`)
  }
  if (executionRail === 'ton_treasury' && asset.id !== 'TON_TON' && asset.id !== 'USDT_TON') {
    throw new Error(`${asset.id} cannot use the TON treasury rail.`)
  }
  if (executionRail === 'near_intents' && asset.id !== 'NEAR_NEAR') {
    throw new Error(`${asset.id} cannot use the NEAR Intents rail.`)
  }
  if (executionRail === 'routed_treasury') {
    void getRoutedTreasuryPairConfigForAsset(asset)
  }
}

export interface AppDatabase {
  users: StoredUser[]
  wallets: Record<string, Wallet>
  transactions: Record<string, Transaction[]>
  sessions: SessionRecord[]
  notifications: Record<string, NotificationRecord[]>
}

interface LegacySessionRecord {
  token?: string
  userId?: string
  expiresAt?: string
  createdAt?: string
  userAgent?: string
  ipAddress?: string
}

interface PartialAppDatabase {
  users?: StoredUser[]
  wallets?: Record<string, Wallet>
  transactions?: Record<string, Transaction[]>
  sessions?: LegacySessionRecord[]
  notifications?: Record<string, NotificationRecord[]>
}

type UserRow = StoredUser

type WalletRow = {
  user_id: string
  balance: number
  locked_balance: number
  currency: Wallet['currency']
  virtual_accounts: string
}

type StaticVirtualAccountProvisioningStatus = 'creating' | 'ready' | 'failed' | 'uncertain'

type StaticVirtualAccountProvisioningRow = {
  user_id: string
  provider: 'palmpay' | 'flutterwave' | 'billstack'
  reference: string
  status: StaticVirtualAccountProvisioningStatus
  virtual_account: string | null
  failure_reason: string | null
  created_at: string
  updated_at: string
}

function isDefinitiveBillStackProvisioningRejection(reason: string | null | undefined) {
  const normalized = reason?.toLowerCase() ?? ''
  return normalized.includes('merchant keys disabled')
    || normalized.includes('phone should be 11 digit long')
    || normalized.includes('invalid phone')
    || normalized.includes('phone number is invalid')
}

type CryptoDepositAddressRow = {
  id: string
  user_id: string
  address_family: CryptoDepositAddress['addressFamily']
  network_label: string
  address: string
  encrypted_secret: string
  key_version: string
  derivation_path: string | null
  is_active: number | null
  created_at: string
  updated_at: string
}

type CryptoDepositEventRow = {
  id: string
  external_event_id: string
  user_id: string
  address_id: string | null
  address_family: string | null
  pair_id: string
  network: string | null
  asset_symbol: string
  amount_crypto: number
  amount_units: string
  tx_hash: string | null
  block_number: string | null
  log_index: number | null
  status: string
  sweep_status: string | null
  sweep_tx_hash: string | null
  sweep_error: string | null
  swept_at: string | null
  crypto_order_id: string | null
  transaction_id: string | null
  payload: string | null
  created_at: string
  updated_at: string
  source?: string | null
  cex_exchange?: string | null
  cex_uid?: string | null
  cex_tx_id?: string | null
  memo?: string | null
}

type TransactionRow = {
  id: string
  user_id: string
  type: Transaction['type']
  status: Transaction['status']
  amount: number
  fee: number
  description: string
  reference: string
  recipient: string | null
  narration: string | null
  created_at: string
  icon: string | null
  metadata: string | null
}

type SessionRow = {
  token: string
  user_id: string
  expires_at: string
  created_at: string
  user_agent: string | null
  ip_address: string | null
}

type NotificationRow = {
  id: string
  user_id: string
  title: string
  message: string
  type: NotificationRecord['type']
  read: number
  created_at: string
}

type PushTokenRow = {
  id: string
  user_id: string
  token: string
  platform: PushTokenRecord['platform']
  created_at: string
  last_seen_at: string
}

type RewardRuleRow = {
  id: string
  name: string
  description: string | null
  kind: RewardRule['kind']
  trigger_event: RewardRule['triggerEvent']
  audience: RewardRule['audience']
  amount_ngn: number
  requires_referral: number
  allowed_transaction_types: string | null
  excluded_transaction_types: string | null
  daily_payout_cap_ngn: number | null
  manual_approval_required: number
  is_active: number
  created_at: string
  updated_at: string
}

type RewardAwardRequestRow = {
  id: string
  reward_rule_id: string
  reward_rule_name: string
  reward_kind: RewardRule['kind']
  reward_type: RewardAwardRecord['rewardType']
  trigger_event: RewardRule['triggerEvent']
  audience: RewardRule['audience']
  beneficiary_user_id: string
  source_user_id: string
  trigger_transaction_id: string | null
  amount_ngn: number
  status: RewardAwardRequest['status']
  status_reason: string | null
  reviewed_at: string | null
  reviewed_by_user_id: string | null
  created_at: string
  updated_at: string
}

type RewardAwardClaimRow = {
  id: string
  reward_rule_id: string
  source_user_id: string
  beneficiary_user_id: string
  trigger_event: RewardRule['triggerEvent']
  trigger_transaction_id: string | null
  reward_type: RewardAwardRecord['rewardType']
  amount_ngn: number
  status: 'pending' | 'paid' | 'rejected' | 'capped'
  reward_request_id: string | null
  reward_transaction_id: string | null
  status_reason: string | null
  paid_at: string | null
  reviewed_at: string | null
  reviewed_by_user_id: string | null
  created_at: string
  updated_at: string
}

type SecuritySettingsRow = {
  user_id: string
  transaction_pin_enabled: number
  transaction_pin_hash: string | null
  transaction_pin_salt: string | null
  transaction_pin_failed_attempts: number
  transaction_pin_locked_until: string | null
  two_factor_enabled: number
  biometric_enabled: number
  native_biometric_enabled: number
  created_at: string
  updated_at: string
}

type BiometricCredentialRow = {
  id: string
  user_id: string
  credential_id: string
  public_key: string
  counter: number
  transports: string | null
  device_type: string | null
  backed_up: number
  label: string | null
  created_at: string
  last_used_at: string | null
}

type WebAuthnChallengeRow = {
  id: string
  user_id: string
  purpose: string
  challenge: string
  rp_id: string
  origin: string
  expires_at: string
  created_at: string
  used_at: string | null
}

type BiometricApprovalRow = {
  token: string
  user_id: string
  expires_at: string
  created_at: string
  used_at: string | null
  method: string
}

type NativeBiometricDeviceRow = {
  id: string
  user_id: string
  public_key: string
  label: string
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

type NativeBiometricChallengeRow = {
  id: string
  user_id: string
  purpose: 'registration' | 'approval'
  challenge: string
  expires_at: string
  created_at: string
  used_at: string | null
}

type CryptoPairRow = {
  id: string
  symbol: string
  name: string
  network: string
  icon: string
  market_source_id: string | null
  market_price_source: string | null
  market_price_usd: number | null
  market_price_updated_at: string | null
  market_rate: number
  buy_rate: number
  sell_rate: number
  buy_spread_bps: number
  sell_spread_bps: number
  buy_margin_ngn_per_usd: number | null
  sell_margin_ngn_per_usd: number | null
  buy_network_fee_ngn: number | null
  sell_network_fee_ngn: number | null
  quote_ttl_seconds: number
  is_active: number
  buy_enabled: number
  sell_enabled: number
  base_execution_enabled: number
  execution_rail: string | null
  routed_to_chain: string | null
  routed_to_token: string | null
  routed_decimals: number | null
  routed_address_family: string | null
  minimum_buy_ngn: number | null
  max_quote_drift_percent: number | null
  change_24h: number
  created_at: string
  updated_at: string
}

type CryptoQuoteRow = {
  id: string
  user_id: string
  pair_id: string
  side: 'buy' | 'sell'
  amount_ngn: number
  crypto_amount: number
  unit_rate: number
  network_fee_ngn: number | null
  provider_payload: string | null
  expires_at: string
  used_at: string | null
  created_at: string
}

type CryptoOrderRow = {
  id: string
  user_id: string
  transaction_id: string
  quote_id: string
  pair_id: string
  side: 'buy' | 'sell'
  amount_ngn: number
  crypto_amount: number
  unit_rate: number
  destination_type: 'wallet' | 'exchange'
  destination_label: string | null
  wallet_address: string | null
  exchange: string | null
  provider: string | null
  provider_order_id: string | null
  provider_status: string | null
  provider_reference: string | null
  provider_payload: string | null
  execution_rail: 'base_legacy' | 'base_treasury' | 'bsc_treasury' | 'routed_treasury' | 'sui_treasury' | 'ton_treasury' | 'near_intents' | null
  execution_status: 'awaiting_swap' | 'broadcasted' | 'settled' | 'failed' | null
  execution_reference: string | null
  destination_tx_hash: string | null
  expires_at: string | null
  fulfilled_at: string | null
  webhook_received_at: string | null
  status: 'pending' | 'fulfilled' | 'failed' | 'expired'
  created_at: string
  updated_at: string
}

type BillProviderRow = {
  id: string
  name: string
  icon: string
  type: string
  account_label: string | null
  account_placeholder: string | null
  helper_text: string | null
  min_amount: number | null
  max_amount: number | null
  requires_network: number | null
  requires_account: number | null
  is_active: number | null
  created_at: string
  updated_at: string
}

type NetworkProviderRow = {
  name: string
  icon: string
  created_at: string
  updated_at: string
}

type BankDirectoryRow = {
  code: string
  name: string
  country: string
  provider: string
  is_active: number | null
  payload: string | null
  created_at: string
  updated_at: string
}

type KycSubmissionRow = {
  id: string
  user_id: string
  document_type: string
  document_number: string
  document_url: string
  document_name: string | null
  mime_type: string | null
  file_size: number | null
  status: string
  notes: string | null
  reviewed_by: string | null
  reviewed_at: string | null
  created_at: string
  updated_at: string
}

type KycSensitiveIdentityRow = {
  submission_id: string
  user_id: string
  document_type: 'nin' | 'bvn'
  encrypted_document_number: string
  key_version: string
  created_at: string
  updated_at: string
}

type AuditLogRow = {
  id: string
  user_id: string | null
  actor_user_id: string | null
  action: string
  entity_type: string
  entity_id: string
  metadata: string | null
  created_at: string
}

type LedgerEntryRow = {
  id: string
  user_id: string
  transaction_id: string | null
  asset: 'NGN' | 'RESERVE'
  account: 'available' | 'locked'
  direction: 'credit' | 'debit'
  amount: number
  description: string | null
  created_at: string
}

type AssetBalanceKey = 'NGN' | 'RESERVE'
type AssetBalanceSummary = Record<AssetBalanceKey, { available: number; locked: number }>

type ProviderEventRow = {
  id: string
  external_event_id: string
  provider: string
  reference: string
  status: string
  payload: string | null
  processed_at: string | null
  retry_count: number | null
  failure_reason: string | null
  created_at: string
}

type DepositIntentRow = {
  id: string
  user_id: string
  transaction_id: string
  reference: string
  gross_amount: number
  net_amount: number
  fee: number
  funding_method: string
  provider: string
  provider_reference: string | null
  provider_status: string | null
  account_number: string | null
  bank_name: string | null
  account_name: string | null
  expires_at: string | null
  note: string | null
  status: 'pending' | 'success' | 'failed'
  retry_count: number | null
  failure_reason: string | null
  created_at: string
  updated_at: string
}

type PayoutRequestRow = {
  id: string
  user_id: string
  transaction_id: string
  reference: string
  amount: number
  provider: string
  merchant_id: string | null
  beneficiary: string | null
  provider_reference: string | null
  provider_status: string | null
  last_sync_at: string | null
  last_sync_status: string | null
  status: 'pending' | 'success' | 'failed'
  retry_count: number | null
  failure_reason: string | null
  created_at: string
  updated_at: string
}

type BeneficiaryRow = {
  id: string
  user_id: string
  kind: 'bank' | 'internal'
  label: string
  bank_code: string | null
  bank_name: string | null
  account_number: string | null
  account_name: string | null
  internal_user_id: string | null
  handle: string | null
  verified_at: string | null
  is_default: number | null
  verification_provider: string | null
  verification_status: 'pending' | 'verified' | 'rejected' | null
  verification_reference: string | null
  verification_checked_at: string | null
  verification_reason: string | null
  last_used_at: string | null
  archived_at: string | null
  created_at: string
  updated_at: string
}

type BeneficiaryVerificationRow = {
  id: string
  beneficiary_id: string
  user_id: string
  kind: 'bank' | 'internal'
  provider: string
  status: 'pending' | 'verified' | 'rejected'
  reference: string | null
  bank_code: string | null
  account_number: string | null
  account_name: string | null
  bank_name: string | null
  handle: string | null
  error_code: string | null
  payload: string | null
  reason: string | null
  checked_at: string
  created_at: string
}

const DATA_DIR = path.join(process.cwd(), 'data')
const SQLITE_FILE = path.join(DATA_DIR, 'app.db')
const LEGACY_JSON_FILE = path.join(DATA_DIR, 'app.json')

let dbReady: Promise<void> | null = null
let databaseConstructor: DatabaseSyncConstructor | null = null

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 64).toString('hex')
}

function hashTransactionPin(pin: string, salt: string): string {
  return scryptSync(pin, salt, 64).toString('hex')
}

function hashPasswordResetToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

function hashEmailVerificationToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

function createPasswordRecord(password: string) {
  const passwordSalt = randomBytes(16).toString('hex')
  return {
    passwordSalt,
    passwordHash: hashPassword(password, passwordSalt),
  }
}

function assertValidTransactionPin(pin: string) {
  if (!/^\d{4}$/.test(pin)) {
    throw new Error(`Transaction PIN must be exactly ${TRANSACTION_PIN_LENGTH} digits.`)
  }
}

function createTransactionPinRecord(pin: string) {
  assertValidTransactionPin(pin)
  const transactionPinSalt = randomBytes(16).toString('hex')
  return {
    transactionPinSalt,
    transactionPinHash: hashTransactionPin(pin, transactionPinSalt),
  }
}

function defaultDb(): AppDatabase {
  const { passwordHash, passwordSalt } = createPasswordRecord('password')

  return {
    users: [
      {
        ...MOCK_USER,
        passwordHash,
        passwordSalt,
      },
    ],
    wallets: {
      [MOCK_USER.id]: MOCK_WALLET,
    },
    transactions: {
      [MOCK_USER.id]: MOCK_TRANSACTIONS as Transaction[],
    },
    sessions: [],
    notifications: {
      [MOCK_USER.id]: [
        {
          id: `n_${randomBytes(6).toString('hex')}`,
          userId: MOCK_USER.id,
          title: 'Deposit received',
          message: 'Deposit of ₦25,000 received',
          type: 'success',
          read: false,
          createdAt: '2025-06-11T10:23:00Z',
        },
        {
          id: `n_${randomBytes(6).toString('hex')}`,
          userId: MOCK_USER.id,
          title: 'Crypto order placed',
          message: 'USDT buy order placed — 15.43 USDT',
          type: 'info',
          read: false,
          createdAt: '2025-06-11T08:00:00Z',
        },
      ],
    },
  }
}

function normalizeSession(session: LegacySessionRecord): SessionRecord | null {
  if (!session.token || !session.userId || !session.expiresAt) {
    return null
  }

  return {
    token: session.token,
    userId: session.userId,
    expiresAt: session.expiresAt,
    createdAt: session.createdAt ?? new Date().toISOString(),
    userAgent: session.userAgent,
    ipAddress: session.ipAddress,
  }
}

function normalizeDb(raw: string): AppDatabase {
  const parsed = JSON.parse(raw) as PartialAppDatabase
  const fallback = defaultDb()

  const users = (Array.isArray(parsed.users) ? parsed.users : fallback.users).map(user => ({
    ...user,
    accountStatus: user.accountStatus ?? 'active',
  }))
  const wallets =
    parsed.wallets && typeof parsed.wallets === 'object' ? { ...parsed.wallets } : { ...fallback.wallets }
  const transactions =
    parsed.transactions && typeof parsed.transactions === 'object'
      ? { ...parsed.transactions }
      : { ...fallback.transactions }
  const notifications =
    parsed.notifications && typeof parsed.notifications === 'object'
      ? { ...parsed.notifications }
      : { ...fallback.notifications }
  const sessions = Array.isArray(parsed.sessions)
    ? parsed.sessions.map(normalizeSession).filter((item): item is SessionRecord => item !== null)
    : []

  for (const [index, user] of users.entries()) {
    if (!wallets[user.id]) {
      wallets[user.id] = fallback.wallets[user.id] ?? {
        balance: 0,
        lockedBalance: 0,
        reserveBalance: 0,
        reserveLockedBalance: 0,
        currency: 'NGN',
        virtualAccounts: [buildVirtualAccount(user.name, index + 1)],
      }
    }

    if (!transactions[user.id]) {
      transactions[user.id] = fallback.transactions[user.id] ?? []
    }

    if (!notifications[user.id]) {
      notifications[user.id] = fallback.notifications[user.id] ?? []
    }
  }

  return {
    users,
    wallets,
    transactions,
    sessions,
    notifications,
  }
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback

  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    token: row.token,
    userId: row.user_id,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    userAgent: row.user_agent ?? undefined,
    ipAddress: row.ip_address ?? undefined,
  }
}

function mapTransactionRow(row: TransactionRow): Transaction {
  return {
    id: row.id,
    type: row.type as Transaction['type'],
    status: row.status as Transaction['status'],
    amount: Number(row.amount),
    fee: Number(row.fee),
    description: row.description,
    reference: row.reference,
    recipient: row.recipient ?? undefined,
    narration: row.narration ?? undefined,
    createdAt: row.created_at,
    icon: row.icon ?? undefined,
    metadata: parseJson(row.metadata, undefined as Transaction['metadata']),
  }
}

function mapNotificationRow(row: NotificationRow): NotificationRecord {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    message: row.message,
    type: row.type,
    read: Boolean(row.read),
    createdAt: row.created_at,
  }
}

function mapPushTokenRow(row: PushTokenRow): PushTokenRecord {
  return {
    id: row.id,
    userId: row.user_id,
    token: row.token,
    platform: row.platform,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
  }
}

function mapRewardRuleRow(row: RewardRuleRow): RewardRule {
  // PostgreSQL exposes legacy SQLite INTEGER flags stored as BIGINT as strings
  // ("0"/"1"). Boolean("0") is true, so normalize the numeric value explicitly.
  const isEnabled = (value: unknown) => value === true || Number(value) === 1

  return {
    id: row.id,
    name: row.name,
    description: row.description ?? undefined,
    kind: row.kind,
    triggerEvent: row.trigger_event,
    audience: row.audience,
    amountNgn: Number(row.amount_ngn),
    requiresReferral: isEnabled(row.requires_referral),
    allowedTransactionTypes: normalizeRewardTransactionTypes(parseJson(row.allowed_transaction_types, undefined as unknown)),
    excludedTransactionTypes: normalizeRewardTransactionTypes(parseJson(row.excluded_transaction_types, undefined as unknown)),
    dailyPayoutCapNgn: row.daily_payout_cap_ngn == null ? undefined : Number(row.daily_payout_cap_ngn),
    manualApprovalRequired: isEnabled(row.manual_approval_required),
    isActive: isEnabled(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapRewardAwardRequestRow(
  row: RewardAwardRequestRow,
  userNameById: Map<string, string>
): RewardAwardRequest {
  return {
    id: row.id,
    rewardRuleId: row.reward_rule_id,
    rewardRuleName: row.reward_rule_name,
    rewardType: row.reward_type,
    rewardKind: row.reward_kind,
    triggerEvent: row.trigger_event,
    audience: row.audience,
    beneficiaryUserId: row.beneficiary_user_id,
    beneficiaryName: userNameById.get(row.beneficiary_user_id) ?? row.beneficiary_user_id,
    sourceUserId: row.source_user_id,
    sourceUserName: userNameById.get(row.source_user_id) ?? row.source_user_id,
    triggerTransactionId: row.trigger_transaction_id ?? undefined,
    amountNgn: Number(row.amount_ngn),
    status: row.status,
    statusReason: row.status_reason ?? undefined,
    reviewedAt: row.reviewed_at ?? undefined,
    reviewedByUserId: row.reviewed_by_user_id ?? undefined,
    reviewedByName: row.reviewed_by_user_id ? (userNameById.get(row.reviewed_by_user_id) ?? row.reviewed_by_user_id) : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapSecuritySettingsRow(row: SecuritySettingsRow): SecuritySettingsRecord {
  const hasTransactionPin = Boolean(row.transaction_pin_hash && row.transaction_pin_salt)
  return {
    userId: row.user_id,
    transactionPinEnabled: Boolean(row.transaction_pin_enabled) && hasTransactionPin,
    hasTransactionPin,
    transactionPinLockedUntil: row.transaction_pin_locked_until ?? undefined,
    twoFactorEnabled: Boolean(row.two_factor_enabled),
    biometricEnabled: Boolean(row.biometric_enabled),
    nativeBiometricEnabled: Boolean(row.native_biometric_enabled),
    hasBiometricCredential: false,
    biometricCredentialCount: 0,
    hasWebBiometricCredential: false,
    webBiometricCredentialCount: 0,
    hasNativeBiometricCredential: false,
    nativeBiometricCredentialCount: 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapBiometricCredentialRow(row: BiometricCredentialRow): BiometricCredentialRecord {
  return {
    id: row.id,
    userId: row.user_id,
    credentialId: row.credential_id,
    publicKey: row.public_key,
    counter: Number(row.counter ?? 0),
    transports: row.transports ? JSON.parse(row.transports) as string[] : [],
    deviceType: row.device_type ?? undefined,
    backedUp: Boolean(row.backed_up),
    label: row.label ?? undefined,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? undefined,
  }
}

function mapCryptoPairRow(row: CryptoPairRow): CryptoAsset {
  return {
    id: row.id as CryptoAsset['id'],
    symbol: row.symbol as CryptoAsset['symbol'],
    name: row.name,
    network: row.network as CryptoAsset['network'],
    icon: resolveCryptoAssetIcon(row.icon),
    marketSourceId: row.market_source_id ?? getDefaultCryptoMarketSourceId(row.symbol),
    marketSnapshotSource: (row.market_price_source as CryptoAsset['marketSnapshotSource'] | null) ?? 'seed',
    marketPriceUsd: row.market_price_usd == null ? undefined : Number(row.market_price_usd),
    marketPriceUpdatedAt: row.market_price_updated_at ?? undefined,
    marketRate: Number(row.market_rate),
    buyRate: Number(row.buy_rate),
    sellRate: Number(row.sell_rate),
    // Prefer ₦-per-USD margin. Legacy bps rows without the new columns fall back to default (50).
    buyMarginNgnPerUsd: row.buy_margin_ngn_per_usd != null && Number.isFinite(Number(row.buy_margin_ngn_per_usd))
      ? Math.max(0, Number(row.buy_margin_ngn_per_usd))
      : DEFAULT_USD_MARGIN_NGN,
    sellMarginNgnPerUsd: row.sell_margin_ngn_per_usd != null && Number.isFinite(Number(row.sell_margin_ngn_per_usd))
      ? normalizeSellAdjustmentNgn(Number(row.sell_margin_ngn_per_usd))
      : DEFAULT_USD_MARGIN_NGN,
    buyNetworkFeeNgn: row.buy_network_fee_ngn == null ? undefined : Number(row.buy_network_fee_ngn),
    sellNetworkFeeNgn: row.sell_network_fee_ngn == null ? undefined : Number(row.sell_network_fee_ngn),
    quoteTtlSeconds: Number(row.quote_ttl_seconds),
    isActive: Boolean(row.is_active),
    buyEnabled: row.buy_enabled == null ? Boolean(row.is_active) : Boolean(row.buy_enabled),
    sellEnabled: row.sell_enabled == null ? Boolean(row.is_active) : Boolean(row.sell_enabled),
    baseExecutionEnabled: Boolean(row.base_execution_enabled),
    executionRail:
      row.execution_rail === 'base_treasury'
        ? 'base_treasury'
        : row.execution_rail === 'routed_treasury'
          ? 'routed_treasury'
          : row.execution_rail === 'sui_treasury'
            ? 'sui_treasury'
            : row.execution_rail === 'ton_treasury'
              ? 'ton_treasury'
              : row.execution_rail === 'near_intents'
                ? 'near_intents'
                : undefined,
    routedToChain: row.routed_to_chain ?? undefined,
    routedToToken: row.routed_to_token ?? undefined,
    routedDecimals: row.routed_decimals == null ? undefined : Number(row.routed_decimals),
    routedAddressFamily:
      row.routed_address_family === 'evm'
        ? 'evm'
        : row.routed_address_family === 'solana'
          ? 'solana'
          : undefined,
    minimumBuyNgn: row.minimum_buy_ngn == null ? undefined : Number(row.minimum_buy_ngn),
    maxQuoteDriftPercent: row.max_quote_drift_percent == null ? undefined : Number(row.max_quote_drift_percent),
    change24h: Number(row.change_24h),
  }
}

function resolveCryptoAssetIcon(icon: string) {
  // ETH token uses eth.png everywhere; Base chain mark is base.png (network picker only).
  const explicitReplacements: Record<string, string> = {
    '/crypto-assets/eth-base.png': '/crypto-assets/eth.png',
    '/crypto-assets/ton.svg': '/crypto-assets/ton.png',
    '/crypto-assets/sui.svg': '/crypto-assets/sui.png',
    '/crypto-assets/near.svg': '/crypto-assets/near.png',
    // Admin uploads that were byte-identical to the named chain marks, kept so a database
    // still holding the uploaded path resolves after the duplicate files were removed.
    '/crypto-assets/eth-d9a54208.png': '/crypto-assets/eth-arb.png',
    '/crypto-assets/eth-5cfef420.png': '/crypto-assets/eth-op.png',
  }

  const explicit = explicitReplacements[icon]
  if (explicit) {
    const explicitPublicPath = path.join(process.cwd(), 'public', explicit.replace(/^\/+/, ''))
    if (existsSync(explicitPublicPath)) return explicit
  }

  if (!icon.startsWith('/crypto-assets/')) return icon
  if (!icon.endsWith('.svg')) return icon

  const parsed = path.parse(icon)
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
    const candidatePublicPath = path.join(process.cwd(), 'public', parsed.dir.replace(/^\/+/, ''), `${parsed.name}${ext}`)
    if (existsSync(candidatePublicPath)) {
      return `${parsed.dir}/${parsed.name}${ext}`
    }
  }

  return icon
}

function mapCryptoQuoteRow(row: CryptoQuoteRow): CryptoQuote {
  return {
    id: row.id,
    userId: row.user_id,
    pairId: row.pair_id as CryptoQuote['pairId'],
    side: row.side,
    amountNgn: Number(row.amount_ngn),
    cryptoAmount: Number(row.crypto_amount),
    unitRate: Number(row.unit_rate),
    networkFeeNgn: row.network_fee_ngn == null ? 0 : Number(row.network_fee_ngn),
    providerPayload: parseJson(row.provider_payload, undefined),
    expiresAt: row.expires_at,
    usedAt: row.used_at ?? undefined,
    createdAt: row.created_at,
  }
}

function mapCryptoOrderRow(row: CryptoOrderRow): CryptoOrder {
  return {
    id: row.id,
    userId: row.user_id,
    transactionId: row.transaction_id,
    quoteId: row.quote_id,
    pairId: row.pair_id as CryptoOrder['pairId'],
    side: row.side,
    amountNgn: Number(row.amount_ngn),
    cryptoAmount: Number(row.crypto_amount),
    unitRate: Number(row.unit_rate),
    destinationType: row.destination_type,
    destinationLabel: row.destination_label ?? undefined,
    walletAddress: row.wallet_address ?? undefined,
    exchange: row.exchange ?? undefined,
    provider:
      row.provider === '0x'
        ? '0x'
        : row.provider === 'lifi'
            ? 'lifi'
            : row.provider === 'ston'
              ? 'ston'
              : row.provider === 'near_intents'
                ? 'near_intents'
                : row.provider === 'sui'
                  ? 'sui'
                : undefined,
    providerOrderId: row.provider_order_id ?? undefined,
    providerStatus: row.provider_status ?? undefined,
    providerReference: row.provider_reference ?? undefined,
    providerPayload: parseJson(row.provider_payload, undefined),
    executionRail:
      row.execution_rail === 'base_legacy'
        ? 'base_legacy'
        : row.execution_rail === 'base_treasury'
          ? 'base_treasury'
          : row.execution_rail === 'bsc_treasury'
            ? 'bsc_treasury'
            : row.execution_rail === 'routed_treasury'
              ? 'routed_treasury'
              : row.execution_rail === 'sui_treasury'
                ? 'sui_treasury'
                : row.execution_rail === 'ton_treasury'
                  ? 'ton_treasury'
                  : row.execution_rail === 'near_intents'
                    ? 'near_intents'
                    : undefined,
    executionStatus: row.execution_status ?? undefined,
    executionReference: row.execution_reference ?? undefined,
    destinationTxHash: row.destination_tx_hash ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    fulfilledAt: row.fulfilled_at ?? undefined,
    webhookReceivedAt: row.webhook_received_at ?? undefined,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

async function persistCryptoMarketSnapshots(assets: CryptoAsset[]) {
  if (assets.length === 0) return

  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    await withPostgresTransaction(async client => {
      for (const asset of assets) {
        const marketPriceUsd = Number(asset.marketPriceUsd)
        const marketRate = Number(asset.marketRate)
        const buyRate = Number(asset.buyRate)
        const sellRate = Number(asset.sellRate)
        const change24h = Number(asset.change24h)

        if (!Number.isFinite(marketPriceUsd) || marketPriceUsd <= 0) continue
        if (!Number.isFinite(marketRate) || marketRate <= 0) continue
        if (!Number.isFinite(buyRate) || !Number.isFinite(sellRate)) continue

        await queryPostgresClient(client, `
          UPDATE crypto_pairs
          SET market_price_source = ?, market_price_usd = ?, market_price_updated_at = ?,
              market_rate = ?, buy_rate = ?, sell_rate = ?, change_24h = ?, updated_at = ?
          WHERE id = ?
        `, [
          asset.marketSnapshotSource ?? asset.pricingSource ?? 'seed', marketPriceUsd,
          asset.marketPriceUpdatedAt ?? null, marketRate, buyRate, sellRate,
          Number.isFinite(change24h) ? change24h : 0, now, asset.id,
        ])
      }
    })
    return
  }
  const db = getDb()
  const now = new Date().toISOString()
  const statement = db.prepare(`
    UPDATE crypto_pairs
    SET
      market_price_source = ?,
      market_price_usd = ?,
      market_price_updated_at = ?,
      market_rate = ?,
      buy_rate = ?,
      sell_rate = ?,
      change_24h = ?,
      updated_at = ?
    WHERE id = ?
  `)

  db.exec('BEGIN')
  try {
    for (const asset of assets) {
      const marketPriceUsd = Number(asset.marketPriceUsd)
      const marketRate = Number(asset.marketRate)
      const buyRate = Number(asset.buyRate)
      const sellRate = Number(asset.sellRate)
      const change24h = Number(asset.change24h)

      if (!Number.isFinite(marketPriceUsd) || marketPriceUsd <= 0) continue
      if (!Number.isFinite(marketRate) || marketRate <= 0) continue
      if (!Number.isFinite(buyRate) || !Number.isFinite(sellRate)) continue

      statement.run(
        asset.marketSnapshotSource ?? asset.pricingSource ?? 'seed',
        marketPriceUsd,
        asset.marketPriceUpdatedAt ?? null,
        marketRate,
        buyRate,
        sellRate,
        Number.isFinite(change24h) ? change24h : 0,
        now,
        asset.id
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function getCryptoAssetRefreshState() {
  const globalState = globalThis as typeof globalThis & {
    __mafitapayCryptoAssetRefreshState?: CryptoAssetRefreshState
  }

  if (!globalState.__mafitapayCryptoAssetRefreshState) {
    globalState.__mafitapayCryptoAssetRefreshState = {}
  }

  return globalState.__mafitapayCryptoAssetRefreshState
}

function getCryptoMarketSchedulerState() {
  const globalState = globalThis as typeof globalThis & {
    __mafitapayCryptoMarketSchedulerState?: CryptoMarketSchedulerState
  }

  if (!globalState.__mafitapayCryptoMarketSchedulerState) {
    globalState.__mafitapayCryptoMarketSchedulerState = {}
  }

  return globalState.__mafitapayCryptoMarketSchedulerState
}

async function refreshCryptoAssetsSingleFlight(persistedAssets: CryptoAsset[], options?: { liveOnly?: boolean }) {
  const state = getCryptoAssetRefreshState()
  const liveOnly = options?.liveOnly === true

  if (state.promise) {
    if (!liveOnly || Boolean(state.liveOnly)) {
      if (CRYPTO_MARKET_LOGGING_ENABLED) {
        console.log('[crypto-assets] refresh.join', JSON.stringify({ liveOnly, inFlightLiveOnly: Boolean(state.liveOnly) }))
      }
      return await state.promise
    }

    if (CRYPTO_MARKET_LOGGING_ENABLED) {
      console.log('[crypto-assets] refresh.escalate', JSON.stringify({ liveOnly: true, inFlightLiveOnly: Boolean(state.liveOnly) }))
    }
    try {
      await state.promise
    } catch {}
  }

  const promise = (async () => {
    const assets = await hydrateCryptoAssetPricing(persistedAssets, { liveOnly })
    await persistCryptoMarketSnapshots(assets)
    return assets.sort((a, b) => a.marketRate - b.marketRate)
  })()

  state.promise = promise
  state.liveOnly = liveOnly

  try {
    return await promise
  } finally {
    if (state.promise === promise) {
      state.promise = undefined
      state.liveOnly = undefined
    }
  }
}

function mapPersistedCryptoSnapshot(asset: CryptoAsset): CryptoAsset {
  const snapshotIsFresh = isCryptoMarketSnapshotFresh(asset.marketPriceUpdatedAt)
  const source = asset.marketSnapshotSource ?? 'seed'

  return {
    ...asset,
    pricingSource: source === 'live'
      ? (snapshotIsFresh ? 'live' : 'backup')
      : source === 'backup'
        ? 'backup'
        : 'safe',
  }
}

function mapCryptoDepositAddressRow(row: CryptoDepositAddressRow): CryptoDepositAddress {
  return {
    id: row.id,
    userId: row.user_id,
    addressFamily: row.address_family,
    networkLabel: row.network_label,
    address: row.address,
    derivationPath: row.derivation_path ?? undefined,
    isActive: row.is_active !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapCryptoDepositEventRow(row: CryptoDepositEventRow): CryptoDepositEvent {
  return {
    id: row.id,
    externalEventId: row.external_event_id,
    userId: row.user_id,
    addressId: row.address_id ?? undefined,
    addressFamily: (row.address_family as CryptoDepositEvent['addressFamily']) ?? undefined,
    pairId: row.pair_id as CryptoDepositEvent['pairId'],
    network: row.network ?? undefined,
    assetSymbol: row.asset_symbol,
    amountCrypto: Number(row.amount_crypto),
    amountUnits: row.amount_units,
    txHash: row.tx_hash ?? undefined,
    blockNumber: row.block_number ?? undefined,
    logIndex: row.log_index ?? undefined,
    status: row.status === 'matched' || row.status === 'ignored' ? row.status : 'unmatched',
    sweepStatus: row.sweep_status === 'sweeping' || row.sweep_status === 'swept' || row.sweep_status === 'failed' || row.sweep_status === 'skipped'
      ? row.sweep_status
      : 'pending',
    sweepTxHash: row.sweep_tx_hash ?? undefined,
    sweepError: row.sweep_error ?? undefined,
    sweptAt: row.swept_at ?? undefined,
    cryptoOrderId: row.crypto_order_id ?? undefined,
    transactionId: row.transaction_id ?? undefined,
    payload: parseJson(row.payload, undefined),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    source: (row.source as CryptoDepositEvent['source']) ?? 'onchain',
    cexExchange: row.cex_exchange ?? undefined,
    cexUid: row.cex_uid ?? undefined,
    cexTxId: row.cex_tx_id ?? undefined,
    memo: row.memo ?? undefined,
  }
}

type CexDepositIntentRow = {
  id: string
  user_id: string
  reference: string
  exchange: string
  pair_id: string
  expected_amount_crypto: number
  cex_uid: string
  memo?: string | null
  status: string
  matched_event_id?: string | null
  expires_at?: string | null
  note?: string | null
  created_at: string
  updated_at: string
}

type CexDepositAccountRow = {
  id: string
  user_id: string
  exchange: string
  external_uid: string
  status: string
  challenge_amount: number | string
  challenge_asset: string
  challenge_expires_at: string
  verified_at?: string | null
  created_at: string
  updated_at: string
}

type CexInboundTransferRow = {
  id: string
  exchange: string
  external_transfer_id: string
  sender_uid: string
  receiver_uid: string
  asset_symbol: string
  amount: number | string
  provider_status: string
  attribution_status: string
  credited_user_id?: string | null
  crypto_event_id?: string | null
  transaction_id?: string | null
  received_at: string
  provider_payload?: string | Record<string, unknown> | null
  created_at: string
  updated_at: string
}

export type CexDepositSyncState = {
  exchange: CexExchange
  windowStartMs: number
  windowEndMs: number
  nextCursor?: string
}

function mapCexDepositAccountRow(row: CexDepositAccountRow): CexDepositAccount {
  return {
    id: row.id,
    userId: row.user_id,
    exchange: row.exchange as CexExchange,
    externalUid: row.external_uid,
    status: row.status as CexDepositAccountStatus,
    challengeAmount: Number(row.challenge_amount),
    challengeAsset: 'USDT',
    challengeExpiresAt: row.challenge_expires_at,
    verifiedAt: row.verified_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapCexInboundTransferRow(row: CexInboundTransferRow): CexInboundTransfer {
  return {
    id: row.id,
    exchange: row.exchange as CexExchange,
    externalTransferId: row.external_transfer_id,
    senderUid: row.sender_uid,
    receiverUid: row.receiver_uid,
    assetSymbol: row.asset_symbol,
    amount: Number(row.amount),
    providerStatus: row.provider_status,
    attributionStatus: row.attribution_status as CexInboundTransferStatus,
    creditedUserId: row.credited_user_id ?? undefined,
    cryptoEventId: row.crypto_event_id ?? undefined,
    transactionId: row.transaction_id ?? undefined,
    receivedAt: row.received_at,
    providerPayload: typeof row.provider_payload === 'string'
      ? parseJson(row.provider_payload, undefined)
      : row.provider_payload ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapCexDepositIntentRow(row: CexDepositIntentRow): CexDepositIntent {
  return {
    id: row.id,
    userId: row.user_id,
    reference: row.reference,
    exchange: row.exchange as CexDepositIntent['exchange'],
    pairId: row.pair_id as CexDepositIntent['pairId'],
    expectedAmountCrypto: Number(row.expected_amount_crypto),
    cexUid: row.cex_uid,
    memo: row.memo ?? undefined,
    status: (row.status as CexDepositIntent['status']) || 'pending',
    matchedEventId: row.matched_event_id ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    note: row.note ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapBillProviderRow(row: BillProviderRow): BillProvider {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon,
    type: row.type as BillProvider['type'],
    accountLabel: row.account_label ?? undefined,
    accountPlaceholder: row.account_placeholder ?? undefined,
    helperText: row.helper_text ?? undefined,
    minAmount: row.min_amount != null ? Number(row.min_amount) : undefined,
    maxAmount: row.max_amount != null ? Number(row.max_amount) : undefined,
    requiresNetwork: row.requires_network != null ? Boolean(row.requires_network) : undefined,
    requiresAccount: row.requires_account != null ? Boolean(row.requires_account) : undefined,
    isActive: row.is_active != null ? Boolean(row.is_active) : undefined,
  }
}

function mapNetworkProviderRow(row: NetworkProviderRow): NetworkProvider {
  return {
    name: row.name,
    icon: row.icon,
  }
}

function resolveNetworkProviderIcon(name: string, icon: string) {
  const normalized = name.trim().toLowerCase()
  if (normalized.includes('mtn')) return '/network-providers/mtn.svg'
  if (normalized.includes('airtel')) return '/network-providers/airtel.svg'
  if (normalized.includes('glo')) return '/network-providers/glo.svg'
  if (normalized.includes('9mobile') || normalized.includes('etisalat')) return '/network-providers/9mobile.svg'
  return icon
}

function mapBankDirectoryRow(row: BankDirectoryRow): BankDirectoryEntry {
  return {
    code: row.code,
    name: row.name,
    country: row.country,
    provider: row.provider,
    isActive: row.is_active !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapKycSubmissionRow(row: KycSubmissionRow): KycSubmission {
  return {
    id: row.id,
    userId: row.user_id,
    documentType: row.document_type as KycSubmission['documentType'],
    documentNumber: row.document_number,
    documentUrl: row.document_url,
    documentName: row.document_name ?? undefined,
    mimeType: row.mime_type ?? undefined,
    fileSize: row.file_size != null ? Number(row.file_size) : undefined,
    status: row.status as KycSubmission['status'],
    notes: row.notes ?? undefined,
    reviewedBy: row.reviewed_by ?? undefined,
    reviewedAt: row.reviewed_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapAuditLogRow(row: AuditLogRow): AuditLog {
  return {
    id: row.id,
    userId: row.user_id ?? undefined,
    actorUserId: row.actor_user_id ?? undefined,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    metadata: parseJson(row.metadata, {} as Record<string, unknown>),
    createdAt: row.created_at,
  }
}

function mapLedgerEntryRow(row: LedgerEntryRow): LedgerEntry {
  return {
    id: row.id,
    userId: row.user_id,
    transactionId: row.transaction_id ?? undefined,
    asset: row.asset,
    account: row.account,
    direction: row.direction,
    amount: Number(row.amount),
    description: row.description ?? undefined,
    createdAt: row.created_at,
  }
}

function mapProviderEventRow(row: ProviderEventRow): ProviderEvent {
  return {
    id: row.id,
    externalEventId: row.external_event_id,
    provider: row.provider,
    reference: row.reference,
    status: row.status,
    payload: parseJson(row.payload, undefined as ProviderEvent['payload']),
    processedAt: row.processed_at ?? undefined,
    retryCount: row.retry_count != null ? Number(row.retry_count) : undefined,
    failureReason: row.failure_reason ?? undefined,
    createdAt: row.created_at,
  }
}

function mapDepositIntentRow(row: DepositIntentRow): DepositIntent {
  return {
    id: row.id,
    userId: row.user_id,
    transactionId: row.transaction_id,
    reference: row.reference,
    grossAmount: Number(row.gross_amount),
    netAmount: Number(row.net_amount),
    fee: Number(row.fee),
    fundingMethod: row.funding_method,
    provider: row.provider,
    providerReference: row.provider_reference ?? undefined,
    providerStatus: row.provider_status ?? undefined,
    accountNumber: row.account_number ?? undefined,
    bankName: row.bank_name ?? undefined,
    accountName: row.account_name ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    note: row.note ?? undefined,
    status: row.status,
    retryCount: row.retry_count != null ? Number(row.retry_count) : undefined,
    failureReason: row.failure_reason ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapPayoutRequestRow(row: PayoutRequestRow): PayoutRequest {
  return {
    id: row.id,
    userId: row.user_id,
    transactionId: row.transaction_id,
    reference: row.reference,
    amount: Number(row.amount),
    provider: row.provider,
    merchantId: row.merchant_id ?? undefined,
    beneficiary: row.beneficiary ?? undefined,
    providerReference: row.provider_reference ?? undefined,
    providerStatus: row.provider_status ?? undefined,
    lastSyncAt: row.last_sync_at ?? undefined,
    lastSyncStatus: row.last_sync_status ?? undefined,
    status: row.status,
    retryCount: row.retry_count != null ? Number(row.retry_count) : undefined,
    failureReason: row.failure_reason ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapBeneficiaryRow(row: BeneficiaryRow): Beneficiary {
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    label: row.label,
    bankCode: row.bank_code ?? undefined,
    bankName: row.bank_name ?? undefined,
    accountNumber: row.account_number ?? undefined,
    accountName: row.account_name ?? undefined,
    internalUserId: row.internal_user_id ?? undefined,
    handle: row.handle ?? undefined,
    verifiedAt: row.verified_at ?? undefined,
    isDefault: row.is_default === 1,
    verificationProvider: row.verification_provider ?? undefined,
    verificationStatus: row.verification_status ?? undefined,
    verificationReference: row.verification_reference ?? undefined,
    verificationCheckedAt: row.verification_checked_at ?? undefined,
    verificationReason: row.verification_reason ?? undefined,
    lastUsedAt: row.last_used_at ?? undefined,
    archivedAt: row.archived_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapBeneficiaryVerificationRow(row: BeneficiaryVerificationRow): BeneficiaryVerification {
  return {
    id: row.id,
    beneficiaryId: row.beneficiary_id,
    userId: row.user_id,
    kind: row.kind,
    provider: row.provider,
    status: row.status,
    reference: row.reference ?? undefined,
    bankCode: row.bank_code ?? undefined,
    accountNumber: row.account_number ?? undefined,
    accountName: row.account_name ?? undefined,
    bankName: row.bank_name ?? undefined,
    handle: row.handle ?? undefined,
    errorCode: row.error_code ?? undefined,
    payload: parseJson(row.payload, undefined),
    reason: row.reason ?? undefined,
    checkedAt: row.checked_at,
    createdAt: row.created_at,
  }
}

function emptyAssetBalances(): AssetBalanceSummary {
  return {
    NGN: { available: 0, locked: 0 },
    RESERVE: { available: 0, locked: 0 },
  }
}

function buildWalletFromRow(row: WalletRow, balances?: AssetBalanceSummary): Wallet {
  return {
    balance: balances ? balances.NGN.available : Number(row.balance),
    lockedBalance: balances ? balances.NGN.locked : Number(row.locked_balance),
    reserveBalance: balances ? balances.RESERVE.available : 0,
    reserveLockedBalance: balances ? balances.RESERVE.locked : 0,
    currency: row.currency,
    virtualAccounts: parseJson(row.virtual_accounts, [] as Wallet['virtualAccounts']),
  }
}

function calculateWalletBalances(db: DatabaseSync, userId: string) {
  const rows = db.prepare(`
    SELECT COALESCE(asset, 'NGN') AS asset,
      account,
      COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS balance
    FROM ledger_entries
    WHERE user_id = ?
    GROUP BY asset, account
  `).all(userId) as Array<{ asset: string; account: 'available' | 'locked'; balance: number }>

  const balances = emptyAssetBalances()

  for (const row of rows) {
    const asset: AssetBalanceKey = row.asset === 'RESERVE' ? 'RESERVE' : 'NGN'
    if (row.account === 'available') balances[asset].available = Number(row.balance)
    if (row.account === 'locked') balances[asset].locked = Number(row.balance)
  }

  return balances
}

function syncWalletSnapshot(db: DatabaseSync, userId: string, balances: AssetBalanceSummary) {
  db.prepare('UPDATE wallets SET balance = ?, locked_balance = ? WHERE user_id = ?')
    .run(balances.NGN.available, balances.NGN.locked, userId)
}

function getDb(): DatabaseSync {
  const globalDb = globalThis as typeof globalThis & { __mafitapayDb?: DatabaseSync }

  if (!databaseConstructor) {
    const sqliteModule = process.getBuiltinModule?.('node:sqlite') as
      | { DatabaseSync: DatabaseSyncConstructor }
      | undefined

    if (!sqliteModule?.DatabaseSync) {
      throw new Error('node:sqlite is unavailable in this runtime.')
    }

    databaseConstructor = sqliteModule.DatabaseSync
  }

  if (!globalDb.__mafitapayDb) {
    globalDb.__mafitapayDb = new databaseConstructor(SQLITE_FILE)
    globalDb.__mafitapayDb.exec('PRAGMA journal_mode = WAL;')
    globalDb.__mafitapayDb.exec('PRAGMA foreign_keys = ON;')
  }

  return globalDb.__mafitapayDb
}

function initSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      handle TEXT NOT NULL,
      referralCode TEXT NOT NULL,
      referredByUserId TEXT,
      referredByReferralCode TEXT,
      referredAt TEXT,
      accountStatus TEXT NOT NULL DEFAULT 'active',
      kycStatus TEXT NOT NULL,
      tier TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      passwordHash TEXT NOT NULL,
      passwordSalt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wallets (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      balance REAL NOT NULL,
      locked_balance REAL NOT NULL,
      currency TEXT NOT NULL,
      virtual_accounts TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS static_virtual_account_provisioning (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('palmpay', 'flutterwave', 'billstack')),
      reference TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'failed', 'uncertain')),
      virtual_account TEXT,
      failure_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, provider),
      CHECK ((status = 'ready') = (virtual_account IS NOT NULL))
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      amount REAL NOT NULL,
      fee REAL NOT NULL,
      description TEXT NOT NULL,
      reference TEXT NOT NULL,
      recipient TEXT,
      narration TEXT,
      created_at TEXT NOT NULL,
      icon TEXT,
      metadata TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_transactions_user_created_at
      ON transactions(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      user_agent TEXT,
      ip_address TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user_created_at
      ON sessions(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      used_at TEXT,
      user_agent TEXT,
      ip_address TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_created_at
      ON password_reset_tokens(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS email_verification_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      used_at TEXT,
      user_agent TEXT,
      ip_address TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_user_created_at
      ON email_verification_tokens(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS device_login_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      previous_token_hash TEXT,
      device_label TEXT NOT NULL,
      platform TEXT NOT NULL CHECK (platform = 'android'),
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      user_agent TEXT,
      ip_address TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_device_login_tokens_user_created_at
      ON device_login_tokens(user_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_device_login_tokens_active_user
      ON device_login_tokens(user_id, expires_at)
      WHERE revoked_at IS NULL;

    CREATE TABLE IF NOT EXISTS auth_rate_limit_attempts (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      scope TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_auth_rate_limit_attempts_action_scope_created_at
      ON auth_rate_limit_attempts(action, scope, created_at DESC);

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      type TEXT NOT NULL,
      read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_user_created_at
      ON notifications(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS push_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token TEXT NOT NULL,
      platform TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      UNIQUE(user_id, token)
    );

    CREATE INDEX IF NOT EXISTS idx_push_tokens_user_id
      ON push_tokens(user_id);

    CREATE TABLE IF NOT EXISTS reward_rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      kind TEXT NOT NULL,
      trigger_event TEXT NOT NULL,
      audience TEXT NOT NULL,
      amount_ngn REAL NOT NULL,
      requires_referral INTEGER NOT NULL DEFAULT 0,
      allowed_transaction_types TEXT,
      excluded_transaction_types TEXT,
      daily_payout_cap_ngn REAL,
      manual_approval_required INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reward_award_requests (
      id TEXT PRIMARY KEY,
      reward_rule_id TEXT NOT NULL,
      reward_rule_name TEXT NOT NULL,
      reward_kind TEXT NOT NULL,
      reward_type TEXT NOT NULL,
      trigger_event TEXT NOT NULL,
      audience TEXT NOT NULL,
      beneficiary_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      source_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      trigger_transaction_id TEXT REFERENCES transactions(id) ON DELETE SET NULL,
      amount_ngn REAL NOT NULL,
      status TEXT NOT NULL,
      status_reason TEXT,
      reviewed_at TEXT,
      reviewed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_reward_award_requests_status_created_at
      ON reward_award_requests(status, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_reward_award_requests_rule_source
      ON reward_award_requests(reward_rule_id, source_user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS reward_award_claims (
      id TEXT PRIMARY KEY,
      reward_rule_id TEXT NOT NULL,
      source_user_id TEXT NOT NULL,
      beneficiary_user_id TEXT NOT NULL,
      trigger_event TEXT NOT NULL,
      trigger_transaction_id TEXT,
      reward_type TEXT NOT NULL,
      amount_ngn REAL NOT NULL CHECK (amount_ngn > 0),
      status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'rejected', 'capped')),
      reward_request_id TEXT,
      reward_transaction_id TEXT UNIQUE,
      status_reason TEXT,
      paid_at TEXT,
      reviewed_at TEXT,
      reviewed_by_user_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (reward_rule_id, source_user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_reward_award_claims_status_paid_at
      ON reward_award_claims(status, paid_at DESC);

    CREATE TABLE IF NOT EXISTS security_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      transaction_pin_enabled INTEGER NOT NULL DEFAULT 0,
      transaction_pin_hash TEXT,
      transaction_pin_salt TEXT,
      transaction_pin_failed_attempts INTEGER NOT NULL DEFAULT 0,
      transaction_pin_locked_until TEXT,
      two_factor_enabled INTEGER NOT NULL DEFAULT 0,
      biometric_enabled INTEGER NOT NULL DEFAULT 1,
      native_biometric_enabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS biometric_credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      credential_id TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      device_type TEXT,
      backed_up INTEGER NOT NULL DEFAULT 0,
      label TEXT,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_biometric_credentials_user_created_at
      ON biometric_credentials(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS webauthn_challenges (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL,
      challenge TEXT NOT NULL,
      rp_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      used_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_user_purpose_created_at
      ON webauthn_challenges(user_id, purpose, created_at DESC);

    CREATE TABLE IF NOT EXISTS biometric_approvals (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      used_at TEXT,
      method TEXT NOT NULL DEFAULT 'webauthn'
    );

    CREATE INDEX IF NOT EXISTS idx_biometric_approvals_user_created_at
      ON biometric_approvals(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS native_biometric_devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      public_key TEXT NOT NULL,
      label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_native_biometric_devices_user_created_at
      ON native_biometric_devices(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS native_biometric_challenges (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL CHECK (purpose IN ('registration', 'approval')),
      challenge TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      used_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_native_biometric_challenges_user_purpose_created_at
      ON native_biometric_challenges(user_id, purpose, created_at DESC);

    CREATE TABLE IF NOT EXISTS p2p_merchants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      initial TEXT NOT NULL,
      bank TEXT NOT NULL,
      account_number TEXT NOT NULL,
      account_name TEXT NOT NULL,
      completion_rate REAL NOT NULL,
      total_trades INTEGER NOT NULL,
      min_amount REAL NOT NULL,
      max_amount REAL NOT NULL,
      available_balance REAL NOT NULL,
      is_online INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS crypto_pairs (
      id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      name TEXT NOT NULL,
      network TEXT NOT NULL,
      icon TEXT NOT NULL,
      market_source_id TEXT,
      market_price_source TEXT,
      market_price_usd REAL,
      market_price_updated_at TEXT,
      market_rate REAL NOT NULL,
      buy_rate REAL NOT NULL,
      sell_rate REAL NOT NULL,
      buy_spread_bps INTEGER NOT NULL DEFAULT 0,
      sell_spread_bps INTEGER NOT NULL DEFAULT 0,
      buy_margin_ngn_per_usd REAL,
      sell_margin_ngn_per_usd REAL,
      buy_network_fee_ngn REAL,
      sell_network_fee_ngn REAL,
      quote_ttl_seconds INTEGER NOT NULL DEFAULT 90,
      is_active INTEGER NOT NULL DEFAULT 1,
      buy_enabled INTEGER NOT NULL DEFAULT 1,
      sell_enabled INTEGER NOT NULL DEFAULT 1,
      base_execution_enabled INTEGER NOT NULL DEFAULT 0,
      execution_rail TEXT,
      routed_to_chain TEXT,
      routed_to_token TEXT,
      routed_decimals INTEGER,
      routed_address_family TEXT,
      minimum_buy_ngn REAL,
      max_quote_drift_percent REAL,
      change_24h REAL NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS crypto_quotes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      pair_id TEXT NOT NULL REFERENCES crypto_pairs(id) ON DELETE CASCADE,
      side TEXT NOT NULL,
      amount_ngn REAL NOT NULL,
      crypto_amount REAL NOT NULL,
      unit_rate REAL NOT NULL,
      network_fee_ngn REAL NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS crypto_trading_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      buys_enabled INTEGER NOT NULL DEFAULT 1,
      sells_enabled INTEGER NOT NULL DEFAULT 1,
      quick_action_enabled INTEGER NOT NULL DEFAULT 1,
      flutterwave_accounts_visible INTEGER NOT NULL DEFAULT 0,
      minimum_sweep_usd REAL NOT NULL DEFAULT 5,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_crypto_quotes_user_created_at
      ON crypto_quotes(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS crypto_orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      quote_id TEXT NOT NULL REFERENCES crypto_quotes(id) ON DELETE CASCADE,
      pair_id TEXT NOT NULL REFERENCES crypto_pairs(id) ON DELETE CASCADE,
      side TEXT NOT NULL,
      amount_ngn REAL NOT NULL,
      crypto_amount REAL NOT NULL,
      unit_rate REAL NOT NULL,
      destination_type TEXT NOT NULL,
      destination_label TEXT,
      wallet_address TEXT,
      exchange TEXT,
      provider TEXT,
      provider_order_id TEXT,
      provider_status TEXT,
      provider_reference TEXT,
      provider_payload TEXT,
      execution_rail TEXT,
      execution_status TEXT,
      execution_reference TEXT,
      destination_tx_hash TEXT,
      expires_at TEXT,
      fulfilled_at TEXT,
      webhook_received_at TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_crypto_orders_user_created_at
      ON crypto_orders(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS crypto_deposit_addresses (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      address_family TEXT NOT NULL,
      network_label TEXT NOT NULL,
      address TEXT NOT NULL,
      encrypted_secret TEXT NOT NULL,
      key_version TEXT NOT NULL,
      derivation_path TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, address_family)
    );

    CREATE INDEX IF NOT EXISTS idx_crypto_deposit_addresses_address
      ON crypto_deposit_addresses(address_family, address);

    CREATE TABLE IF NOT EXISTS crypto_deposit_events (
      id TEXT PRIMARY KEY,
      external_event_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      -- address_id is only for on-chain (wallet) deposits. For CEX internal transfers (e.g. Binance)
      -- this will be NULL. We use source + cex_* fields instead.
      address_id TEXT REFERENCES crypto_deposit_addresses(id) ON DELETE CASCADE,
      address_family TEXT,
      pair_id TEXT NOT NULL,
      network TEXT,
      asset_symbol TEXT NOT NULL,
      amount_crypto REAL NOT NULL,
      amount_units TEXT NOT NULL,
      tx_hash TEXT,
      block_number TEXT,
      log_index INTEGER,
      status TEXT NOT NULL,
      -- For CEX deposits we keep sweep_* fields for future manual sweep tracking, but they are not auto-managed.
      sweep_status TEXT NOT NULL DEFAULT 'pending',
      sweep_tx_hash TEXT,
      sweep_error TEXT,
      swept_at TEXT,
      crypto_order_id TEXT,
      transaction_id TEXT,
      -- New for CEX support (starting with Binance)
      source TEXT NOT NULL DEFAULT 'onchain',           -- 'onchain' | 'binance_internal'
      cex_exchange TEXT,                                -- 'binance'
      cex_uid TEXT,                                     -- our platform UID on the exchange
      cex_tx_id TEXT,                                   -- Binance tranId / internal transfer id
      memo TEXT,                                        -- the reference/memo the user was instructed to include
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_crypto_deposit_events_user_created_at
      ON crypto_deposit_events(user_id, created_at DESC);

    -- CEX deposit intents (for Binance internal transfers etc.). Users initiate these
    -- to get a reference/memo to include when sending from the exchange.
    CREATE TABLE IF NOT EXISTS cex_deposit_intents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reference TEXT NOT NULL UNIQUE,               -- code the user puts in Binance "Remark/Memo"
      exchange TEXT NOT NULL,                       -- 'binance'
      pair_id TEXT NOT NULL,
      expected_amount_crypto REAL NOT NULL,
      cex_uid TEXT NOT NULL,                        -- our platform's UID on the exchange
      memo TEXT,
      status TEXT NOT NULL,                         -- 'pending' | 'matched' | 'expired' | 'cancelled'
      matched_event_id TEXT REFERENCES crypto_deposit_events(id),
      expires_at TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_cex_deposit_intents_user_created_at
      ON cex_deposit_intents(user_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_cex_deposit_intents_reference
      ON cex_deposit_intents(reference);

    CREATE TABLE IF NOT EXISTS cex_deposit_accounts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      exchange TEXT NOT NULL,
      external_uid TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending_verification', 'verified', 'disabled')),
      challenge_amount NUMERIC NOT NULL,
      challenge_asset TEXT NOT NULL DEFAULT 'USDT' CHECK (challenge_asset = 'USDT'),
      challenge_expires_at TEXT NOT NULL,
      verified_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (user_id, exchange),
      UNIQUE (exchange, external_uid)
    );
    CREATE INDEX IF NOT EXISTS idx_cex_deposit_accounts_user_status
      ON cex_deposit_accounts(user_id, status);
    CREATE TABLE IF NOT EXISTS cex_deposit_account_identifiers (
      exchange TEXT NOT NULL,
      external_identifier TEXT NOT NULL,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (exchange, external_identifier)
    );
    CREATE TABLE IF NOT EXISTS cex_deposit_account_active_identifiers (
      exchange TEXT NOT NULL,
      external_identifier TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (exchange, external_identifier)
    );

    CREATE TABLE IF NOT EXISTS cex_inbound_transfers (
      id TEXT PRIMARY KEY,
      exchange TEXT NOT NULL,
      external_transfer_id TEXT NOT NULL,
      sender_uid TEXT NOT NULL,
      receiver_uid TEXT NOT NULL,
      asset_symbol TEXT NOT NULL,
      amount NUMERIC NOT NULL CHECK (amount > 0),
      provider_status TEXT NOT NULL,
      attribution_status TEXT NOT NULL CHECK (attribution_status IN ('unmatched', 'pending_verification', 'processing', 'credited', 'ignored')),
      credited_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      crypto_event_id TEXT REFERENCES crypto_deposit_events(id) ON DELETE SET NULL,
      transaction_id TEXT,
      received_at TEXT NOT NULL,
      provider_payload TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (exchange, external_transfer_id)
    );
    CREATE INDEX IF NOT EXISTS idx_cex_inbound_transfers_status_received
      ON cex_inbound_transfers(attribution_status, received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_cex_inbound_transfers_sender
      ON cex_inbound_transfers(exchange, sender_uid, received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_cex_inbound_transfers_user
      ON cex_inbound_transfers(credited_user_id, received_at DESC);

    CREATE TABLE IF NOT EXISTS cex_deposit_sync_state (
      exchange TEXT PRIMARY KEY,
      window_start_ms INTEGER NOT NULL,
      window_end_ms INTEGER NOT NULL,
      next_cursor TEXT,
      updated_at TEXT NOT NULL
    );

    -- Persisted incremental scan state for the on-chain deposit scanner (so restarts don't cause
    -- large historical re-scans or delays in picking up recent deposits).
    CREATE TABLE IF NOT EXISTS scanner_state (
      key TEXT PRIMARY KEY,
      block_number TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bill_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      icon TEXT NOT NULL,
      type TEXT NOT NULL,
      account_label TEXT,
      account_placeholder TEXT,
      helper_text TEXT,
      min_amount REAL,
      max_amount REAL,
      requires_network INTEGER NOT NULL DEFAULT 0,
      requires_account INTEGER NOT NULL DEFAULT 1,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bill_type_settings (
      service_type TEXT PRIMARY KEY,
      is_enabled INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS profit_margins (
      key TEXT PRIMARY KEY,
      value_ngn REAL NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT
    );

    -- Data-plan pricing rules (online-data-sub model). Empty strings stand in for
    -- NULL so the unique index is reliable on SQLite (NULLs are not unique there).
    CREATE TABLE IF NOT EXISTS pricing_rules (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      vendor TEXT NOT NULL DEFAULT '',
      network TEXT NOT NULL DEFAULT '',
      plan_type TEXT NOT NULL DEFAULT '',
      variation_code TEXT NOT NULL DEFAULT '',
      margin_bps INTEGER NOT NULL DEFAULT 0,
      margin_kobo INTEGER NOT NULL DEFAULT 0,
      min_margin_kobo INTEGER NOT NULL DEFAULT 0,
      max_margin_kobo INTEGER,
      round_to_kobo INTEGER NOT NULL DEFAULT 0,
      retail_price_kobo INTEGER,
      active INTEGER NOT NULL DEFAULT 1,
      note TEXT,
      created_by TEXT,
      updated_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_pricing_rules_target
      ON pricing_rules(scope, vendor, network, plan_type, variation_code);

    CREATE INDEX IF NOT EXISTS idx_pricing_rules_active_scope
      ON pricing_rules(active, scope);

    CREATE TABLE IF NOT EXISTS network_providers (
      name TEXT PRIMARY KEY,
      icon TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bank_directory (
      code TEXT NOT NULL,
      country TEXT NOT NULL,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      payload TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (code, country, provider)
    );

    CREATE INDEX IF NOT EXISTS idx_bank_directory_country_name
      ON bank_directory(country, name ASC);

    CREATE TABLE IF NOT EXISTS kyc_submissions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      document_type TEXT NOT NULL,
      document_number TEXT NOT NULL,
      document_url TEXT NOT NULL,
      document_name TEXT,
      mime_type TEXT,
      file_size INTEGER,
      status TEXT NOT NULL,
      notes TEXT,
      reviewed_by TEXT,
      reviewed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_kyc_submissions_user_created_at
      ON kyc_submissions(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS kyc_sensitive_identities (
      submission_id TEXT PRIMARY KEY REFERENCES kyc_submissions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      document_type TEXT NOT NULL,
      encrypted_document_number TEXT NOT NULL,
      key_version TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_kyc_sensitive_identities_user_created_at
      ON kyc_sensitive_identities(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      metadata TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS owner_finance_entries (
      id TEXT PRIMARY KEY,
      direction TEXT NOT NULL CHECK (direction IN ('income', 'expense')),
      category TEXT NOT NULL,
      amount_ngn NUMERIC NOT NULL CHECK (amount_ngn > 0),
      description TEXT NOT NULL,
      counterparty TEXT,
      reference TEXT,
      occurred_at TEXT NOT NULL,
      recorded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      voided_at TEXT,
      voided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      void_reason TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_owner_finance_entries_occurred_at
      ON owner_finance_entries(occurred_at DESC) WHERE voided_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
      ON audit_logs(created_at DESC);

    CREATE TABLE IF NOT EXISTS ledger_entries (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      transaction_id TEXT REFERENCES transactions(id) ON DELETE SET NULL,
      asset TEXT NOT NULL DEFAULT 'NGN',
      account TEXT NOT NULL,
      direction TEXT NOT NULL,
      amount REAL NOT NULL,
      description TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ledger_entries_user_created_at
      ON ledger_entries(user_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_ledger_entries_transaction
      ON ledger_entries(transaction_id);

    CREATE TABLE IF NOT EXISTS provider_events (
      id TEXT PRIMARY KEY,
      external_event_id TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL,
      reference TEXT NOT NULL,
      status TEXT NOT NULL,
      payload TEXT,
      processed_at TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      failure_reason TEXT,
      processing_started_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_provider_events_created_at
      ON provider_events(created_at DESC);

    CREATE TABLE IF NOT EXISTS deposit_intents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      reference TEXT NOT NULL UNIQUE,
      gross_amount REAL NOT NULL,
      net_amount REAL NOT NULL,
      fee REAL NOT NULL,
      funding_method TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_reference TEXT,
      provider_status TEXT,
      account_number TEXT,
      bank_name TEXT,
      account_name TEXT,
      expires_at TEXT,
      note TEXT,
      status TEXT NOT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0,
      failure_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_deposit_intents_user_created_at
      ON deposit_intents(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS payout_requests (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      reference TEXT NOT NULL UNIQUE,
      amount REAL NOT NULL,
      provider TEXT NOT NULL,
      merchant_id TEXT,
      beneficiary TEXT,
      provider_reference TEXT,
      provider_status TEXT,
      last_sync_at TEXT,
      last_sync_status TEXT,
      status TEXT NOT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0,
      failure_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_payout_requests_user_created_at
      ON payout_requests(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS beneficiaries (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      bank_code TEXT,
      bank_name TEXT,
      account_number TEXT,
      account_name TEXT,
      internal_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      handle TEXT,
      verified_at TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      verification_provider TEXT,
      verification_status TEXT,
      verification_reference TEXT,
      verification_checked_at TEXT,
      verification_reason TEXT,
      last_used_at TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_beneficiaries_user_updated_at
      ON beneficiaries(user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS beneficiary_verifications (
      id TEXT PRIMARY KEY,
      beneficiary_id TEXT NOT NULL REFERENCES beneficiaries(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      reference TEXT,
      bank_code TEXT,
      account_number TEXT,
      account_name TEXT,
      bank_name TEXT,
      handle TEXT,
      error_code TEXT,
      payload TEXT,
      reason TEXT,
      checked_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_beneficiary_verifications_beneficiary_created_at
      ON beneficiary_verifications(beneficiary_id, created_at DESC);
  `)
}

function hasColumn(db: DatabaseSync, table: string, column: string) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return rows.some(row => row.name === column)
}

function getSensitiveDataKey() {
  const raw = process.env.MAFITAPAY_SENSITIVE_DATA_KEY?.trim() || ''
  if (!raw) return null

  const base64Candidate = raw.replace(/\s+/g, '')
  try {
    const asBase64 = Buffer.from(base64Candidate, 'base64')
    if (asBase64.length === 32 && asBase64.toString('base64').replace(/=+$/, '') === base64Candidate.replace(/=+$/, '')) {
      return asBase64
    }
  } catch {}

  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex')
  }

  const utf8 = Buffer.from(raw, 'utf8')
  if (utf8.length === 32) return utf8
  return null
}

export function getSensitiveIdentityConfigState() {
  const key = getSensitiveDataKey()
  return {
    configured: Boolean(key),
    algorithm: 'aes-256-gcm',
    keyVersion: 'v1',
  }
}

function encryptSensitiveValue(value: string) {
  const key = getSensitiveDataKey()
  if (!key) throw new Error('MAFITAPAY_SENSITIVE_DATA_KEY must be configured to store BVN/NIN securely.')

  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()

  return {
    payload: Buffer.concat([iv, authTag, ciphertext]).toString('base64'),
    keyVersion: 'v1',
  }
}

function decryptSensitiveValue(payload: string) {
  const key = getSensitiveDataKey()
  if (!key) throw new Error('MAFITAPAY_SENSITIVE_DATA_KEY must be configured to read BVN/NIN securely.')

  const decoded = Buffer.from(payload, 'base64')
  const iv = decoded.subarray(0, 12)
  const authTag = decoded.subarray(12, 28)
  const ciphertext = decoded.subarray(28)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(authTag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string) {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    return true
  }
  return false
}

function migrateSchema(db: DatabaseSync) {
  // SQLite cannot alter a CHECK constraint in place. Rebuild the local-only
  // provisioning table once so newly supported account providers are accepted.
  const provisioningSql = String((db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'static_virtual_account_provisioning'").get() as { sql?: string } | undefined)?.sql ?? '')
  if (provisioningSql && !provisioningSql.includes("'billstack'")) {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE static_virtual_account_provisioning_new (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK (provider IN ('palmpay', 'flutterwave', 'billstack')),
        reference TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'failed', 'uncertain')),
        virtual_account TEXT,
        failure_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, provider),
        CHECK ((status = 'ready') = (virtual_account IS NOT NULL))
      );
      INSERT INTO static_virtual_account_provisioning_new
        (user_id, provider, reference, status, virtual_account, failure_reason, created_at, updated_at)
      SELECT user_id, provider, reference, status, virtual_account, failure_reason, created_at, updated_at
      FROM static_virtual_account_provisioning;
      DROP TABLE static_virtual_account_provisioning;
      ALTER TABLE static_virtual_account_provisioning_new RENAME TO static_virtual_account_provisioning;
      COMMIT;
    `)
  }
  const addedBuyEnabled = ensureColumn(db, 'crypto_pairs', 'buy_enabled', 'INTEGER NOT NULL DEFAULT 1')
  const addedSellEnabled = ensureColumn(db, 'crypto_pairs', 'sell_enabled', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'pricing_rules', 'retail_price_kobo', 'INTEGER')
  if (addedBuyEnabled || addedSellEnabled) {
    db.exec('UPDATE crypto_pairs SET buy_enabled = is_active, sell_enabled = is_active')
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS crypto_trading_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      buys_enabled INTEGER NOT NULL DEFAULT 1,
      sells_enabled INTEGER NOT NULL DEFAULT 1,
      quick_action_enabled INTEGER NOT NULL DEFAULT 1,
      flutterwave_accounts_visible INTEGER NOT NULL DEFAULT 0,
      minimum_sweep_usd REAL NOT NULL DEFAULT 5,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_upgrade_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );
    INSERT INTO system_upgrade_settings (id, enabled, updated_at)
    VALUES (1, 0, '${new Date().toISOString()}')
    ON CONFLICT(id) DO NOTHING;
  `)
  ensureColumn(db, 'crypto_trading_settings', 'minimum_sweep_usd', 'REAL NOT NULL DEFAULT 5')
  ensureColumn(db, 'crypto_trading_settings', 'quick_action_enabled', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'crypto_trading_settings', 'flutterwave_accounts_visible', 'INTEGER NOT NULL DEFAULT 0')
  db.exec(`
    INSERT INTO crypto_trading_settings (id, buys_enabled, sells_enabled, minimum_sweep_usd, updated_at)
    VALUES (1, 1, 1, 5, '${new Date().toISOString()}')
    ON CONFLICT(id) DO NOTHING;
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bill_type_settings (
      service_type TEXT PRIMARY KEY,
      is_enabled INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    )
  `)
  const seedBillTypeSetting = db.prepare(`
    INSERT INTO bill_type_settings (service_type, is_enabled, updated_at)
    VALUES (?, 1, ?)
    ON CONFLICT(service_type) DO NOTHING
  `)
  const billTypeSettingsCreatedAt = new Date().toISOString()
  for (const serviceType of BILL_SERVICE_TYPES) {
    seedBillTypeSetting.run(serviceType, billTypeSettingsCreatedAt)
  }
  ensureColumn(db, 'users', 'accountStatus', "TEXT NOT NULL DEFAULT 'active'")
  ensureColumn(db, 'users', 'referredByUserId', 'TEXT')
  ensureColumn(db, 'users', 'referredByReferralCode', 'TEXT')
  ensureColumn(db, 'users', 'referredAt', 'TEXT')
  ensureColumn(db, 'kyc_submissions', 'document_name', 'TEXT')
  ensureColumn(db, 'kyc_submissions', 'mime_type', 'TEXT')
  ensureColumn(db, 'kyc_submissions', 'file_size', 'INTEGER')
  ensureColumn(db, 'provider_events', 'retry_count', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'provider_events', 'failure_reason', 'TEXT')
  ensureColumn(db, 'provider_events', 'processing_started_at', 'TEXT')
  ensureColumn(db, 'deposit_intents', 'retry_count', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'deposit_intents', 'failure_reason', 'TEXT')
  ensureColumn(db, 'deposit_intents', 'provider_status', 'TEXT')
  ensureColumn(db, 'deposit_intents', 'account_number', 'TEXT')
  ensureColumn(db, 'deposit_intents', 'bank_name', 'TEXT')
  ensureColumn(db, 'deposit_intents', 'account_name', 'TEXT')
  ensureColumn(db, 'deposit_intents', 'expires_at', 'TEXT')
  ensureColumn(db, 'deposit_intents', 'note', 'TEXT')
  ensureColumn(db, 'payout_requests', 'retry_count', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'payout_requests', 'failure_reason', 'TEXT')
  ensureColumn(db, 'payout_requests', 'provider_status', 'TEXT')
  ensureColumn(db, 'payout_requests', 'last_sync_at', 'TEXT')
  ensureColumn(db, 'payout_requests', 'last_sync_status', 'TEXT')
  ensureColumn(db, 'beneficiaries', 'is_default', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'beneficiaries', 'bank_code', 'TEXT')
  ensureColumn(db, 'beneficiaries', 'verification_provider', 'TEXT')
  ensureColumn(db, 'beneficiaries', 'verification_status', 'TEXT')
  ensureColumn(db, 'beneficiaries', 'verification_reference', 'TEXT')
  ensureColumn(db, 'beneficiaries', 'verification_checked_at', 'TEXT')
  ensureColumn(db, 'beneficiaries', 'verification_reason', 'TEXT')
  ensureColumn(db, 'beneficiaries', 'archived_at', 'TEXT')
  ensureColumn(db, 'beneficiary_verifications', 'bank_code', 'TEXT')
  ensureColumn(db, 'beneficiary_verifications', 'error_code', 'TEXT')
  ensureColumn(db, 'beneficiary_verifications', 'payload', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'provider', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'provider_order_id', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'provider_status', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'provider_reference', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'provider_payload', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'expires_at', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'fulfilled_at', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'webhook_received_at', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'execution_rail', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'execution_status', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'execution_reference', 'TEXT')
  ensureColumn(db, 'crypto_orders', 'destination_tx_hash', 'TEXT')
  // Null means "use pair/network default" so existing rows pick up gas recovery without a manual admin pass.
  ensureColumn(db, 'crypto_pairs', 'buy_network_fee_ngn', 'REAL')
  ensureColumn(db, 'crypto_pairs', 'sell_network_fee_ngn', 'REAL')
  // ₦ profit per $1 of asset value (replaces bps spread as the live pricing model).
  ensureColumn(db, 'crypto_pairs', 'buy_margin_ngn_per_usd', 'REAL')
  ensureColumn(db, 'crypto_pairs', 'sell_margin_ngn_per_usd', 'REAL')
  ensureColumn(db, 'crypto_quotes', 'network_fee_ngn', 'REAL NOT NULL DEFAULT 0')

  // Seed pair-specific fees only where never configured (NULL). Explicit 0 stays free.
  for (const asset of CRYPTO_ASSETS) {
    const buyFee = getDefaultNetworkFeeNgn(asset.network, 'buy', asset.id)
    const sellFee = getDefaultNetworkFeeNgn(asset.network, 'sell', asset.id)
    const buyMargin = asset.buyMarginNgnPerUsd ?? DEFAULT_USD_MARGIN_NGN
    const sellMargin = asset.sellMarginNgnPerUsd ?? DEFAULT_USD_MARGIN_NGN
    db.prepare(`
      UPDATE crypto_pairs
      SET buy_network_fee_ngn = COALESCE(buy_network_fee_ngn, ?),
          sell_network_fee_ngn = COALESCE(sell_network_fee_ngn, ?),
          buy_margin_ngn_per_usd = COALESCE(buy_margin_ngn_per_usd, ?),
          sell_margin_ngn_per_usd = COALESCE(sell_margin_ngn_per_usd, ?)
      WHERE id = ?
    `).run(buyFee, sellFee, buyMargin, sellMargin, asset.id)
  }
  ensureColumn(db, 'crypto_deposit_events', 'sweep_status', "TEXT NOT NULL DEFAULT 'pending'")
  ensureColumn(db, 'crypto_deposit_events', 'sweep_tx_hash', 'TEXT')
  ensureColumn(db, 'crypto_deposit_events', 'sweep_error', 'TEXT')
  ensureColumn(db, 'crypto_deposit_events', 'swept_at', 'TEXT')
  ensureColumn(db, 'crypto_deposit_events', 'source', "TEXT NOT NULL DEFAULT 'onchain'")
  ensureColumn(db, 'crypto_deposit_events', 'cex_exchange', 'TEXT')
  ensureColumn(db, 'crypto_deposit_events', 'cex_uid', 'TEXT')
  ensureColumn(db, 'crypto_deposit_events', 'cex_tx_id', 'TEXT')
  ensureColumn(db, 'crypto_deposit_events', 'memo', 'TEXT')

  ensureColumn(db, 'cex_deposit_intents', 'memo', 'TEXT')
  ensureColumn(db, 'cex_deposit_intents', 'matched_event_id', 'TEXT')
  ensureColumn(db, 'cex_deposit_intents', 'expires_at', 'TEXT')
  ensureColumn(db, 'cex_deposit_intents', 'note', 'TEXT')

  // Migration: make address_id nullable for cex/binance_internal deposits (existing DBs had NOT NULL)
  // This must succeed without leaving open transactions, otherwise market snapshots and other DB ops will fail with "cannot start a transaction within a transaction".
  try {
    const colInfo = db.prepare(`PRAGMA table_info(crypto_deposit_events)`).all() as any[];
    const addrCol = colInfo.find((c: any) => c.name === 'address_id');
    if (addrCol && addrCol.notnull === 1) {
      console.log('[db migration] Making address_id nullable in crypto_deposit_events for CEX support...');
      // Backfill legacy NULLs first (sweep_status etc were added via ensureColumn and old rows may have NULLs)
      db.prepare(`UPDATE crypto_deposit_events SET sweep_status = COALESCE(sweep_status, 'pending') WHERE sweep_status IS NULL`).run();
      db.prepare(`UPDATE crypto_deposit_events SET source = COALESCE(source, 'onchain') WHERE source IS NULL`).run();
      // Drop any leftover from previous partial migration
      db.exec(`DROP TABLE IF EXISTS crypto_deposit_events_new;`);
      db.exec(`
        PRAGMA foreign_keys = OFF;
        BEGIN TRANSACTION;
        CREATE TABLE crypto_deposit_events_new AS SELECT * FROM crypto_deposit_events;
        DROP TABLE crypto_deposit_events;
        CREATE TABLE crypto_deposit_events (
          id TEXT PRIMARY KEY,
          external_event_id TEXT NOT NULL UNIQUE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          address_id TEXT REFERENCES crypto_deposit_addresses(id) ON DELETE CASCADE,
          address_family TEXT,
          pair_id TEXT NOT NULL,
          network TEXT,
          asset_symbol TEXT NOT NULL,
          amount_crypto REAL NOT NULL,
          amount_units TEXT NOT NULL,
          tx_hash TEXT,
          block_number TEXT,
          log_index INTEGER,
          status TEXT NOT NULL,
          sweep_status TEXT NOT NULL DEFAULT 'pending',
          sweep_tx_hash TEXT,
          sweep_error TEXT,
          swept_at TEXT,
          crypto_order_id TEXT,
          transaction_id TEXT,
          payload TEXT,
          source TEXT NOT NULL DEFAULT 'onchain',
          cex_exchange TEXT,
          cex_uid TEXT,
          cex_tx_id TEXT,
          memo TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO crypto_deposit_events (
          id, external_event_id, user_id, address_id, address_family, pair_id, network, asset_symbol,
          amount_crypto, amount_units, tx_hash, block_number, log_index, status,
          sweep_status, sweep_tx_hash, sweep_error, swept_at, crypto_order_id, transaction_id, payload,
          source, cex_exchange, cex_uid, cex_tx_id, memo, created_at, updated_at
        ) SELECT 
          id, external_event_id, user_id, address_id, address_family, pair_id, network, asset_symbol,
          amount_crypto, amount_units, tx_hash, block_number, log_index, status,
          COALESCE(sweep_status, 'pending'), sweep_tx_hash, sweep_error, swept_at, crypto_order_id, transaction_id, payload,
          COALESCE(source, 'onchain'), cex_exchange, cex_uid, cex_tx_id, memo, created_at, updated_at
        FROM crypto_deposit_events_new;
        DROP TABLE crypto_deposit_events_new;
        COMMIT;
        PRAGMA foreign_keys = ON;
      `);
      // Recreate index
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_crypto_deposit_events_user_created_at
          ON crypto_deposit_events(user_id, created_at DESC);
      `);
      console.log('[db migration] address_id is now nullable.');
    }
  } catch (e) {
    try { db.exec('ROLLBACK; PRAGMA foreign_keys = ON;'); } catch {}
    console.error('[db migration] Failed to make address_id nullable (cex support may fail on insert):', e);
  }
  ensureColumn(db, 'crypto_quotes', 'provider_payload', 'TEXT')
  ensureColumn(db, 'security_settings', 'transaction_pin_hash', 'TEXT')
  ensureColumn(db, 'security_settings', 'transaction_pin_salt', 'TEXT')
  ensureColumn(db, 'security_settings', 'transaction_pin_failed_attempts', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'security_settings', 'transaction_pin_locked_until', 'TEXT')
  ensureColumn(db, 'security_settings', 'native_biometric_enabled', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'biometric_approvals', 'method', "TEXT NOT NULL DEFAULT 'webauthn'")
  ensureColumn(db, 'reward_rules', 'daily_payout_cap_ngn', 'REAL')
  ensureColumn(db, 'reward_rules', 'manual_approval_required', 'INTEGER NOT NULL DEFAULT 0')
  const rewardClaimsNow = new Date().toISOString()
  db.prepare(`
    UPDATE reward_award_requests AS request
    SET status = 'pending', status_reason = 'Recovered for review: approval was recorded without a reward credit.',
        reviewed_at = NULL, reviewed_by_user_id = NULL, updated_at = ?
    WHERE request.status = 'approved'
      AND NOT EXISTS (
        SELECT 1 FROM transactions AS transaction
        WHERE transaction.user_id = request.beneficiary_user_id
          AND transaction.type = request.reward_type
          AND transaction.status = 'success'
          AND json_valid(transaction.metadata)
          AND json_extract(transaction.metadata, '$.rewardRuleId') = request.reward_rule_id
          AND json_extract(transaction.metadata, '$.sourceUserId') = request.source_user_id
      )
  `).run(rewardClaimsNow)
  db.prepare(`
    UPDATE reward_award_requests AS request
    SET status = 'approved', status_reason = COALESCE(request.status_reason, 'Credit was already recorded.'),
        reviewed_at = COALESCE(request.reviewed_at, request.updated_at), updated_at = ?
    WHERE request.status = 'pending'
      AND EXISTS (
        SELECT 1 FROM transactions AS transaction
        WHERE transaction.user_id = request.beneficiary_user_id
          AND transaction.type = request.reward_type
          AND transaction.status = 'success'
          AND json_valid(transaction.metadata)
          AND json_extract(transaction.metadata, '$.rewardRuleId') = request.reward_rule_id
          AND json_extract(transaction.metadata, '$.sourceUserId') = request.source_user_id
      )
  `).run(rewardClaimsNow)
  db.prepare(`
    INSERT OR IGNORE INTO reward_award_claims (
      id, reward_rule_id, source_user_id, beneficiary_user_id, trigger_event,
      trigger_transaction_id, reward_type, amount_ngn, status,
      reward_transaction_id, paid_at, created_at, updated_at
    )
    SELECT 'reward_claim_legacy_' || transaction.rowid,
      json_extract(transaction.metadata, '$.rewardRuleId'),
      json_extract(transaction.metadata, '$.sourceUserId'), transaction.user_id,
      COALESCE(json_extract(transaction.metadata, '$.rewardEvent'), 'first_successful_transaction'),
      json_extract(transaction.metadata, '$.triggerTransactionId'), transaction.type,
      transaction.amount, 'paid', transaction.id, transaction.created_at, transaction.created_at, ?
    FROM transactions AS transaction
    WHERE transaction.type IN ('referral_bonus', 'reward_bonus')
      AND transaction.status = 'success'
      AND json_valid(transaction.metadata)
      AND COALESCE(json_extract(transaction.metadata, '$.rewardRuleId'), '') <> ''
      AND COALESCE(json_extract(transaction.metadata, '$.sourceUserId'), '') <> ''
    ORDER BY transaction.created_at ASC, transaction.rowid ASC
  `).run(rewardClaimsNow)
  db.prepare(`
    INSERT OR IGNORE INTO reward_award_claims (
      id, reward_rule_id, source_user_id, beneficiary_user_id, trigger_event,
      trigger_transaction_id, reward_type, amount_ngn, status,
      reward_request_id, status_reason, reviewed_at, reviewed_by_user_id,
      paid_at, created_at, updated_at
    )
    SELECT 'reward_claim_request_' || request.id, request.reward_rule_id,
      request.source_user_id, request.beneficiary_user_id, request.trigger_event,
      request.trigger_transaction_id, request.reward_type, request.amount_ngn,
      CASE WHEN request.status = 'rejected' AND request.status_reason LIKE '%cap reached%' THEN 'capped'
           WHEN request.status = 'approved' THEN 'paid' ELSE request.status END,
      request.id, request.status_reason, request.reviewed_at, request.reviewed_by_user_id,
      CASE WHEN request.status = 'approved' THEN COALESCE(request.reviewed_at, request.updated_at) ELSE NULL END,
      request.created_at, request.updated_at
    FROM reward_award_requests AS request
    ORDER BY request.created_at ASC, request.rowid ASC
  `).run()
  ensureColumn(db, 'crypto_pairs', 'base_execution_enabled', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'crypto_pairs', 'execution_rail', 'TEXT')
  ensureColumn(db, 'crypto_pairs', 'routed_to_chain', 'TEXT')
  ensureColumn(db, 'crypto_pairs', 'routed_to_token', 'TEXT')
  ensureColumn(db, 'crypto_pairs', 'routed_decimals', 'INTEGER')
  ensureColumn(db, 'crypto_pairs', 'routed_address_family', 'TEXT')
  ensureColumn(db, 'crypto_pairs', 'minimum_buy_ngn', 'REAL')
  ensureColumn(db, 'crypto_pairs', 'max_quote_drift_percent', 'REAL')
  ensureColumn(db, 'crypto_pairs', 'market_source_id', 'TEXT')
  ensureColumn(db, 'crypto_pairs', 'market_price_source', 'TEXT')
  ensureColumn(db, 'crypto_pairs', 'market_price_usd', 'REAL')
  ensureColumn(db, 'crypto_pairs', 'market_price_updated_at', 'TEXT')
  db.prepare(`
    UPDATE crypto_pairs
    SET market_price_source = COALESCE(market_price_source, 'seed')
  `).run()
  db.prepare(`
    UPDATE crypto_pairs
    SET quote_ttl_seconds = 30
    WHERE quote_ttl_seconds IS NULL OR quote_ttl_seconds > 30 OR quote_ttl_seconds < 10
  `).run()
  ensureColumn(db, 'bill_providers', 'account_label', 'TEXT')
  ensureColumn(db, 'bill_providers', 'account_placeholder', 'TEXT')
  ensureColumn(db, 'bill_providers', 'helper_text', 'TEXT')
  ensureColumn(db, 'bill_providers', 'min_amount', 'REAL')
  ensureColumn(db, 'bill_providers', 'max_amount', 'REAL')
  ensureColumn(db, 'bill_providers', 'requires_network', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'bill_providers', 'requires_account', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'bill_providers', 'is_active', 'INTEGER NOT NULL DEFAULT 1')
  ensureColumn(db, 'ledger_entries', 'asset', "TEXT NOT NULL DEFAULT 'NGN'")
  backfillCryptoCatalogExpansions(db)
  backfillBillProviderCatalog(db)
  backfillSensitiveKycIdentities(db)
  seedRewardRules(db)
}

function seedRewardRules(db: DatabaseSync) {
  const row = db.prepare('SELECT COUNT(*) AS count FROM reward_rules').get() as { count?: number } | undefined
  if (Number(row?.count ?? 0) > 0) return

  const statement = db.prepare(`
    INSERT INTO reward_rules (
      id, name, description, kind, trigger_event, audience, amount_ngn, requires_referral,
      allowed_transaction_types, excluded_transaction_types, daily_payout_cap_ngn, manual_approval_required,
      is_active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  for (const rule of DEFAULT_REWARD_RULES) {
    statement.run(
      rule.id,
      rule.name,
      rule.description ?? null,
      rule.kind,
      rule.triggerEvent,
      rule.audience,
      rule.amountNgn,
      rule.requiresReferral === true ? 1 : 0,
      rule.allowedTransactionTypes ? JSON.stringify(rule.allowedTransactionTypes) : null,
      rule.excludedTransactionTypes ? JSON.stringify(rule.excludedTransactionTypes) : null,
      rule.dailyPayoutCapNgn ?? null,
      rule.manualApprovalRequired === true ? 1 : 0,
      rule.isActive === false ? 0 : 1,
      rule.createdAt,
      rule.updatedAt
    )
  }
}

function backfillCryptoCatalogExpansions(db: DatabaseSync) {
  const now = new Date().toISOString()
  const upsertAsset = db.prepare(`
    INSERT INTO crypto_pairs (
      id, symbol, name, network, icon, market_source_id, market_price_source, market_price_usd, market_price_updated_at, market_rate, buy_rate, sell_rate, buy_spread_bps, sell_spread_bps, buy_margin_ngn_per_usd, sell_margin_ngn_per_usd, buy_network_fee_ngn, sell_network_fee_ngn, quote_ttl_seconds,
      is_active, buy_enabled, sell_enabled, base_execution_enabled, execution_rail, routed_to_chain, routed_to_token, routed_decimals, routed_address_family, minimum_buy_ngn, max_quote_drift_percent, change_24h, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      symbol = excluded.symbol,
      name = excluded.name,
      network = excluded.network,
      icon = excluded.icon,
      market_source_id = excluded.market_source_id,
      market_rate = excluded.market_rate,
      buy_rate = excluded.buy_rate,
      sell_rate = excluded.sell_rate,
      buy_margin_ngn_per_usd = COALESCE(crypto_pairs.buy_margin_ngn_per_usd, excluded.buy_margin_ngn_per_usd),
      sell_margin_ngn_per_usd = COALESCE(crypto_pairs.sell_margin_ngn_per_usd, excluded.sell_margin_ngn_per_usd),
      buy_network_fee_ngn = COALESCE(crypto_pairs.buy_network_fee_ngn, excluded.buy_network_fee_ngn),
      sell_network_fee_ngn = COALESCE(crypto_pairs.sell_network_fee_ngn, excluded.sell_network_fee_ngn),
      quote_ttl_seconds = excluded.quote_ttl_seconds,
      -- is_active and base_execution_enabled are deliberately NOT reset from the seed. This backfill
      -- runs on every startup, so taking excluded.* here re-activated any pair an operator had
      -- archived (every entry in CRYPTO_ASSETS is isActive: true) and re-enabled treasury execution
      -- they had switched off, meaning archiving a seeded pair silently undid itself on the next
      -- deploy. A new row still takes the seed value from the INSERT; an existing row keeps whatever
      -- the operator chose.
      base_execution_enabled = crypto_pairs.base_execution_enabled,
      execution_rail = COALESCE(crypto_pairs.execution_rail, excluded.execution_rail),
      routed_to_chain = COALESCE(crypto_pairs.routed_to_chain, excluded.routed_to_chain),
      routed_to_token = COALESCE(crypto_pairs.routed_to_token, excluded.routed_to_token),
      routed_decimals = COALESCE(crypto_pairs.routed_decimals, excluded.routed_decimals),
      routed_address_family = COALESCE(crypto_pairs.routed_address_family, excluded.routed_address_family),
      minimum_buy_ngn = COALESCE(crypto_pairs.minimum_buy_ngn, excluded.minimum_buy_ngn),
      max_quote_drift_percent = COALESCE(crypto_pairs.max_quote_drift_percent, excluded.max_quote_drift_percent),
      change_24h = excluded.change_24h,
      updated_at = excluded.updated_at
  `)

  for (const asset of CRYPTO_ASSETS) {
    const executionRail = getConfigurableAssetExecutionRail(asset)
    const routedConfig = isRoutedTreasuryPairId(asset.id) ? getRoutedTreasuryPairConfigForAsset({
      ...asset,
      executionRail,
    }) : null
    const buyMargin = asset.buyMarginNgnPerUsd ?? DEFAULT_USD_MARGIN_NGN
    const sellMargin = asset.sellMarginNgnPerUsd ?? DEFAULT_USD_MARGIN_NGN
    const marketPriceUsd = asset.marketPriceUsd ?? 0
    const buyRate = computeBuyRate(marketPriceUsd, asset.marketRate, buyMargin)
    const sellRate = computeSellRate(marketPriceUsd, asset.marketRate, sellMargin)
    upsertAsset.run(
      asset.id,
      asset.symbol,
      asset.name,
      asset.network,
      asset.icon,
      asset.marketSourceId,
      'seed',
      asset.marketPriceUsd ?? null,
      null,
      asset.marketRate,
      buyRate,
      sellRate,
      buyMargin,
      sellMargin,
      asset.buyNetworkFeeNgn ?? getDefaultNetworkFeeNgn(asset.network, 'buy', asset.id),
      asset.sellNetworkFeeNgn ?? getDefaultNetworkFeeNgn(asset.network, 'sell', asset.id),
      asset.quoteTtlSeconds,
      asset.isActive === false ? 0 : 1,
      (asset.buyEnabled ?? asset.isActive !== false) ? 1 : 0,
      (asset.sellEnabled ?? asset.isActive !== false) ? 1 : 0,
      asset.baseExecutionEnabled === true ? 1 : 0,
      executionRail ?? null,
      routedConfig?.toChain ?? null,
      routedConfig?.toToken ?? null,
      routedConfig?.decimals ?? null,
      routedConfig?.addressFamily ?? null,
      routedConfig?.minimumBuyNgn ?? null,
      routedConfig?.maxQuoteDriftPercent ?? null,
      asset.change24h,
      now,
      now
    )
  }

  for (const asset of CRYPTO_ASSETS) {
    db.prepare(`
      UPDATE crypto_pairs
      SET market_source_id = COALESCE(market_source_id, ?), market_price_source = COALESCE(market_price_source, 'seed'), market_price_usd = COALESCE(market_price_usd, ?), updated_at = ?
      WHERE id = ?
    `).run(asset.marketSourceId, asset.marketPriceUsd ?? null, now, asset.id)
  }

  // ETH token logo is eth.png for every network. Base chain logo is base.png (see crypto-networks).
  db.prepare(`
    UPDATE crypto_pairs
    SET icon = '/crypto-assets/eth.png', updated_at = ?
    WHERE id IN ('ETH_BASE', 'ETH_ETHEREUM')
       OR (symbol = 'ETH' AND (icon IS NULL OR icon = '' OR icon LIKE '%eth-base%' OR icon LIKE '%eth_base%'))
  `).run(now)
}

function backfillBillProviderCatalog(db: DatabaseSync) {
  const update = db.prepare(`
    UPDATE bill_providers
    SET
      name = COALESCE(name, ?),
      icon = COALESCE(icon, ?),
      account_label = COALESCE(account_label, ?),
      account_placeholder = COALESCE(account_placeholder, ?),
      helper_text = COALESCE(helper_text, ?),
      min_amount = COALESCE(min_amount, ?),
      max_amount = COALESCE(max_amount, ?),
      requires_network = CASE
        WHEN account_label IS NULL
          AND account_placeholder IS NULL
          AND helper_text IS NULL
          AND min_amount IS NULL
          AND max_amount IS NULL
        THEN ?
        ELSE requires_network
      END,
      requires_account = CASE
        WHEN account_label IS NULL
          AND account_placeholder IS NULL
          AND helper_text IS NULL
          AND min_amount IS NULL
          AND max_amount IS NULL
        THEN ?
        ELSE requires_account
      END,
      is_active = COALESCE(is_active, ?)
    WHERE id = ?
  `)

  for (const provider of BILL_PROVIDERS) {
    update.run(
      provider.name,
      provider.icon,
      provider.accountLabel ?? null,
      provider.accountPlaceholder ?? null,
      provider.helperText ?? null,
      provider.minAmount ?? null,
      provider.maxAmount ?? null,
      provider.requiresNetwork === true ? 1 : 0,
      provider.requiresAccount === false ? 0 : 1,
      provider.isActive === false ? 0 : 1,
      provider.id
    )
  }
}

function backfillSensitiveKycIdentities(db: DatabaseSync) {
  const key = getSensitiveDataKey()
  if (!key) return

  const rows = db.prepare(`
    SELECT id, user_id, document_type, document_number, created_at, updated_at
    FROM kyc_submissions
    WHERE document_type IN ('bvn', 'nin')
  `).all() as Array<{
    id: string
    user_id: string
    document_type: 'bvn' | 'nin'
    document_number: string
    created_at: string
    updated_at: string
  }>

  for (const row of rows) {
    const existing = db.prepare('SELECT submission_id FROM kyc_sensitive_identities WHERE submission_id = ? LIMIT 1')
      .get(row.id) as { submission_id: string } | undefined

    const digits = row.document_number.trim().replace(/\D/g, '')
    if (!existing && digits) {
      const encrypted = encryptSensitiveValue(digits)
      db.prepare(`
        INSERT INTO kyc_sensitive_identities (
          submission_id, user_id, document_type, encrypted_document_number, key_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        row.id,
        row.user_id,
        row.document_type,
        encrypted.payload,
        encrypted.keyVersion,
        row.created_at,
        row.updated_at
      )
    }

    const masked = maskDocumentNumber(row.document_type, digits || row.document_number)
    if (row.document_number !== masked) {
      db.prepare('UPDATE kyc_submissions SET document_number = ?, updated_at = ? WHERE id = ?')
        .run(masked, row.updated_at, row.id)
    }
  }
}

function hasAnyLedgerEntries(db: DatabaseSync) {
  const row = db.prepare('SELECT COUNT(*) AS count FROM ledger_entries').get() as { count: number }
  return row.count > 0
}

function seedLedgerFromWalletSnapshots(db: DatabaseSync) {
  if (hasAnyLedgerEntries(db)) return

  const rows = db.prepare('SELECT * FROM wallets').all() as WalletRow[]
  const statement = db.prepare(`
    INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  for (const row of rows) {
    const createdAt = new Date().toISOString()
    if (Number(row.balance) > 0) {
      statement.run(
        `ledger_${randomBytes(6).toString('hex')}`,
        row.user_id,
        null,
        'NGN',
        'available',
        'credit',
        Number(row.balance),
        'Opening available balance',
        createdAt
      )
    }

    if (Number(row.locked_balance) > 0) {
      statement.run(
        `ledger_${randomBytes(6).toString('hex')}`,
        row.user_id,
        null,
        'NGN',
        'locked',
        'credit',
        Number(row.locked_balance),
        'Opening locked balance',
        createdAt
      )
    }
  }
}

function hasAnyUsers(db: DatabaseSync) {
  const row = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
  return row.count > 0
}

function hasCatalogRows(
  db: DatabaseSync,
  table: 'crypto_pairs' | 'bill_providers' | 'network_providers'
) {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }
  return row.count > 0
}

function seedCatalogTables(db: DatabaseSync) {
  const now = new Date().toISOString()

  if (!hasCatalogRows(db, 'crypto_pairs')) {
    const insertAsset = db.prepare(`
      INSERT INTO crypto_pairs (
        id, symbol, name, network, icon, market_source_id, market_price_source, market_price_usd, market_price_updated_at, market_rate, buy_rate, sell_rate, buy_spread_bps, sell_spread_bps, buy_margin_ngn_per_usd, sell_margin_ngn_per_usd, buy_network_fee_ngn, sell_network_fee_ngn, quote_ttl_seconds, is_active, buy_enabled, sell_enabled, base_execution_enabled, execution_rail, routed_to_chain, routed_to_token, routed_decimals, routed_address_family, minimum_buy_ngn, max_quote_drift_percent, change_24h, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    for (const asset of CRYPTO_ASSETS) {
      const executionRail = getConfigurableAssetExecutionRail(asset)
      const routedConfig = isRoutedTreasuryPairId(asset.id) ? getRoutedTreasuryPairConfigForAsset({
        ...asset,
        executionRail,
      }) : null
      const buyMargin = asset.buyMarginNgnPerUsd ?? DEFAULT_USD_MARGIN_NGN
      const sellMargin = asset.sellMarginNgnPerUsd ?? DEFAULT_USD_MARGIN_NGN
      const marketPriceUsd = asset.marketPriceUsd ?? 0
      insertAsset.run(
        asset.id,
        asset.symbol,
        asset.name,
        asset.network,
        asset.icon,
        asset.marketSourceId,
        'seed',
        asset.marketPriceUsd ?? null,
        null,
        asset.marketRate,
        computeBuyRate(marketPriceUsd, asset.marketRate, buyMargin),
        computeSellRate(marketPriceUsd, asset.marketRate, sellMargin),
        buyMargin,
        sellMargin,
        asset.buyNetworkFeeNgn ?? getDefaultNetworkFeeNgn(asset.network, 'buy', asset.id),
        asset.sellNetworkFeeNgn ?? getDefaultNetworkFeeNgn(asset.network, 'sell', asset.id),
        asset.quoteTtlSeconds,
        asset.isActive === false ? 0 : 1,
        (asset.buyEnabled ?? asset.isActive !== false) ? 1 : 0,
        (asset.sellEnabled ?? asset.isActive !== false) ? 1 : 0,
        asset.baseExecutionEnabled === true ? 1 : 0,
        executionRail ?? null,
        routedConfig?.toChain ?? null,
        routedConfig?.toToken ?? null,
        routedConfig?.decimals ?? null,
        routedConfig?.addressFamily ?? null,
        routedConfig?.minimumBuyNgn ?? null,
        routedConfig?.maxQuoteDriftPercent ?? null,
        asset.change24h,
        now,
        now
      )
    }
  }

  if (!hasCatalogRows(db, 'bill_providers')) {
    const insertProvider = db.prepare(`
      INSERT INTO bill_providers (
        id, name, icon, type, account_label, account_placeholder, helper_text,
        min_amount, max_amount, requires_network, requires_account, is_active, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    for (const provider of BILL_PROVIDERS) {
      insertProvider.run(
        provider.id,
        provider.name,
        provider.icon,
        provider.type,
        provider.accountLabel ?? null,
        provider.accountPlaceholder ?? null,
        provider.helperText ?? null,
        provider.minAmount ?? null,
        provider.maxAmount ?? null,
        provider.requiresNetwork === true ? 1 : 0,
        provider.requiresAccount === false ? 0 : 1,
        provider.isActive === false ? 0 : 1,
        now,
        now
      )
    }
  }

  if (!hasCatalogRows(db, 'network_providers')) {
    const insertNetwork = db.prepare(`
      INSERT INTO network_providers (name, icon, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `)

    for (const provider of NETWORK_PROVIDERS) {
      insertNetwork.run(provider.name, provider.icon, now, now)
    }
  }
}

async function insertSeedCryptoAssetPostgres(client: PoolClient, asset: CryptoAsset, now: string) {
  const executionRail = getConfigurableAssetExecutionRail(asset)
  const routedConfig = isRoutedTreasuryPairId(asset.id)
    ? getRoutedTreasuryPairConfigForAsset({ ...asset, executionRail })
    : null
  const buyMargin = asset.buyMarginNgnPerUsd ?? DEFAULT_USD_MARGIN_NGN
  const sellMargin = asset.sellMarginNgnPerUsd ?? DEFAULT_USD_MARGIN_NGN
  const marketPriceUsd = asset.marketPriceUsd ?? 0

  await queryPostgresClient(client, `
    INSERT INTO crypto_pairs (
      id, symbol, name, network, icon, market_source_id, market_price_source, market_price_usd,
      market_price_updated_at, market_rate, buy_rate, sell_rate, buy_spread_bps, sell_spread_bps,
      buy_margin_ngn_per_usd, sell_margin_ngn_per_usd, buy_network_fee_ngn, sell_network_fee_ngn,
      quote_ttl_seconds, is_active, buy_enabled, sell_enabled, base_execution_enabled, execution_rail, routed_to_chain,
      routed_to_token, routed_decimals, routed_address_family, minimum_buy_ngn,
      max_quote_drift_percent, change_24h, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'seed', ?, NULL, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO NOTHING
  `, [
    asset.id, asset.symbol, asset.name, asset.network, asset.icon, asset.marketSourceId,
    asset.marketPriceUsd ?? null, asset.marketRate,
    computeBuyRate(marketPriceUsd, asset.marketRate, buyMargin),
    computeSellRate(marketPriceUsd, asset.marketRate, sellMargin), buyMargin, sellMargin,
    asset.buyNetworkFeeNgn ?? getDefaultNetworkFeeNgn(asset.network, 'buy', asset.id),
    asset.sellNetworkFeeNgn ?? getDefaultNetworkFeeNgn(asset.network, 'sell', asset.id),
    asset.quoteTtlSeconds, asset.isActive !== false,
    asset.buyEnabled ?? asset.isActive !== false,
    asset.sellEnabled ?? asset.isActive !== false,
    asset.baseExecutionEnabled === true, executionRail ?? null,
    routedConfig?.toChain ?? null, routedConfig?.toToken ?? null,
    routedConfig?.decimals ?? null, routedConfig?.addressFamily ?? null,
    routedConfig?.minimumBuyNgn ?? null, routedConfig?.maxQuoteDriftPercent ?? null,
    asset.change24h, now, now,
  ])
}

async function seedPostgresCatalogTables() {
  const now = new Date().toISOString()

  await withPostgresTransaction(async client => {
    const cryptoCount = await queryPostgresClient<{ count: string }>(client, 'SELECT COUNT(*) AS count FROM crypto_pairs')
    if (Number(cryptoCount.rows[0]?.count ?? 0) === 0) {
      for (const asset of CRYPTO_ASSETS) {
        await insertSeedCryptoAssetPostgres(client, asset, now)
      }
    }

    // Add new default pairs to existing databases without resetting admin-managed settings on conflict.
    const cngnAsset = CRYPTO_ASSETS.find(asset => asset.id === 'CNGN_BASE')
    if (cngnAsset) await insertSeedCryptoAssetPostgres(client, cngnAsset, now)
    const tonUsdtAsset = CRYPTO_ASSETS.find(asset => asset.id === 'USDT_TON')
    if (tonUsdtAsset) await insertSeedCryptoAssetPostgres(client, tonUsdtAsset, now)
    const optimismEthAsset = CRYPTO_ASSETS.find(asset => asset.id === 'ETH_OP')
    if (optimismEthAsset) await insertSeedCryptoAssetPostgres(client, optimismEthAsset, now)

    const billProviderCount = await queryPostgresClient<{ count: string }>(client, 'SELECT COUNT(*) AS count FROM bill_providers')
    if (Number(billProviderCount.rows[0]?.count ?? 0) === 0) {
      for (const provider of BILL_PROVIDERS) {
        await queryPostgresClient(client, `
          INSERT INTO bill_providers (
            id, name, icon, type, account_label, account_placeholder, helper_text, min_amount,
            max_amount, requires_network, requires_account, is_active, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO NOTHING
        `, [
          provider.id, provider.name, provider.icon, provider.type, provider.accountLabel ?? null,
          provider.accountPlaceholder ?? null, provider.helperText ?? null, provider.minAmount ?? null,
          provider.maxAmount ?? null, provider.requiresNetwork === true, provider.requiresAccount !== false,
          provider.isActive !== false, now, now,
        ])
      }
    }

    const networkProviderCount = await queryPostgresClient<{ count: string }>(client, 'SELECT COUNT(*) AS count FROM network_providers')
    if (Number(networkProviderCount.rows[0]?.count ?? 0) === 0) {
      for (const provider of NETWORK_PROVIDERS) {
        await queryPostgresClient(client, `
          INSERT INTO network_providers (name, icon, created_at, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(name) DO NOTHING
        `, [provider.name, provider.icon, now, now])
      }
    }

    const rewardRuleCount = await queryPostgresClient<{ count: string }>(client, 'SELECT COUNT(*) AS count FROM reward_rules')
    if (Number(rewardRuleCount.rows[0]?.count ?? 0) === 0) {
      for (const rule of DEFAULT_REWARD_RULES) {
        await queryPostgresClient(client, `
          INSERT INTO reward_rules (
            id, name, description, kind, trigger_event, audience, amount_ngn, requires_referral,
            allowed_transaction_types, excluded_transaction_types, daily_payout_cap_ngn,
            manual_approval_required, is_active, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO NOTHING
        `, [
          rule.id, rule.name, rule.description ?? null, rule.kind, rule.triggerEvent, rule.audience,
          rule.amountNgn, rule.requiresReferral === true,
          rule.allowedTransactionTypes ? JSON.stringify(rule.allowedTransactionTypes) : null,
          rule.excludedTransactionTypes ? JSON.stringify(rule.excludedTransactionTypes) : null,
          rule.dailyPayoutCapNgn ?? null, rule.manualApprovalRequired === true,
          rule.isActive !== false, rule.createdAt, rule.updatedAt,
        ])
      }
    }
  })
}

function writeSnapshotSync(db: DatabaseSync, snapshot: AppDatabase) {
  db.exec('BEGIN')

  try {
    db.exec(`
      DELETE FROM notifications;
      DELETE FROM sessions;
      DELETE FROM transactions;
      DELETE FROM wallets;
      DELETE FROM users;
    `)

    const insertUser = db.prepare(`
      INSERT INTO users (
        id, name, email, phone, handle, referralCode, referredByUserId, referredByReferralCode, referredAt, accountStatus, kycStatus, tier, createdAt, passwordHash, passwordSalt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    const insertWallet = db.prepare(`
      INSERT INTO wallets (user_id, balance, locked_balance, currency, virtual_accounts)
      VALUES (?, ?, ?, ?, ?)
    `)

    const insertTransaction = db.prepare(`
      INSERT INTO transactions (
        id, user_id, type, status, amount, fee, description, reference, recipient, narration, created_at, icon, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    const insertSession = db.prepare(`
      INSERT INTO sessions (token, user_id, expires_at, created_at, user_agent, ip_address)
      VALUES (?, ?, ?, ?, ?, ?)
    `)

    const insertNotification = db.prepare(`
      INSERT INTO notifications (id, user_id, title, message, type, read, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)

    const insertSecuritySettings = db.prepare(`
      INSERT INTO security_settings (
        user_id, transaction_pin_enabled, transaction_pin_hash, transaction_pin_salt, transaction_pin_failed_attempts, transaction_pin_locked_until, two_factor_enabled, biometric_enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    for (const user of snapshot.users) {
      insertUser.run(
        user.id,
        user.name,
        user.email,
        user.phone,
        user.handle,
        user.referralCode,
        user.referredByUserId ?? null,
        user.referredByReferralCode ?? null,
        user.referredAt ?? null,
        user.accountStatus ?? 'active',
        user.kycStatus,
        user.tier,
        user.createdAt,
        user.passwordHash,
        user.passwordSalt
      )

      const wallet = snapshot.wallets[user.id]
      if (wallet) {
        insertWallet.run(
          user.id,
          wallet.balance,
          wallet.lockedBalance,
          wallet.currency,
          JSON.stringify(wallet.virtualAccounts)
        )
      }

      for (const transaction of snapshot.transactions[user.id] ?? []) {
        insertTransaction.run(
          transaction.id,
          user.id,
          transaction.type,
          transaction.status,
          transaction.amount,
          transaction.fee,
          transaction.description,
          transaction.reference,
          transaction.recipient ?? null,
          transaction.narration ?? null,
          transaction.createdAt,
          transaction.icon ?? null,
          transaction.metadata ? JSON.stringify(transaction.metadata) : null
        )
      }

      for (const notification of snapshot.notifications[user.id] ?? []) {
        insertNotification.run(
          notification.id,
          user.id,
          notification.title,
          notification.message,
          notification.type,
          notification.read ? 1 : 0,
          notification.createdAt
        )
      }

      insertSecuritySettings.run(user.id, 0, null, null, 0, null, 0, 1, user.createdAt, user.createdAt)
    }

    for (const session of snapshot.sessions) {
      insertSession.run(
        session.token,
        session.userId,
        session.expiresAt,
        session.createdAt,
        session.userAgent ?? null,
        session.ipAddress ?? null
      )
    }

    seedLedgerFromWalletSnapshots(db)

    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function readSnapshotSync(db: DatabaseSync): AppDatabase {
  const users = db.prepare('SELECT * FROM users ORDER BY createdAt ASC').all() as UserRow[]
  const walletRows = db.prepare('SELECT * FROM wallets').all() as WalletRow[]
  const transactionRows = db
    .prepare('SELECT * FROM transactions ORDER BY created_at DESC')
    .all() as TransactionRow[]
  const sessionRows = db
    .prepare('SELECT * FROM sessions ORDER BY created_at DESC')
    .all() as SessionRow[]
  const notificationRows = db
    .prepare('SELECT * FROM notifications ORDER BY created_at DESC')
    .all() as NotificationRow[]

  const wallets: Record<string, Wallet> = {}
  for (const row of walletRows) {
    wallets[row.user_id] = {
      balance: Number(row.balance),
      lockedBalance: Number(row.locked_balance),
      reserveBalance: 0,
      reserveLockedBalance: 0,
      currency: row.currency,
      virtualAccounts: parseJson(row.virtual_accounts, [] as Wallet['virtualAccounts']),
    }
  }

  const transactions: Record<string, Transaction[]> = {}
  for (const row of transactionRows) {
    const entry: Transaction = {
      id: row.id,
      type: row.type,
      status: row.status,
      amount: Number(row.amount),
      fee: Number(row.fee),
      description: row.description,
      reference: row.reference,
      recipient: row.recipient ?? undefined,
      narration: row.narration ?? undefined,
      createdAt: row.created_at,
      icon: row.icon ?? undefined,
      metadata: parseJson(row.metadata, undefined as Transaction['metadata']),
    }

    transactions[row.user_id] = [...(transactions[row.user_id] ?? []), entry]
  }

  const sessions = sessionRows.map((row): SessionRecord => ({
    token: row.token,
    userId: row.user_id,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    userAgent: row.user_agent ?? undefined,
    ipAddress: row.ip_address ?? undefined,
  }))

  const notifications: Record<string, NotificationRecord[]> = {}
  for (const row of notificationRows) {
    const entry = mapNotificationRow(row)

    notifications[row.user_id] = [...(notifications[row.user_id] ?? []), entry]
  }

  for (const user of users) {
    wallets[user.id] ??= {
      balance: 0,
      lockedBalance: 0,
      reserveBalance: 0,
      reserveLockedBalance: 0,
      currency: 'NGN',
      virtualAccounts: [],
    }
    transactions[user.id] ??= []
    notifications[user.id] ??= []
  }

  return {
    users,
    wallets,
    transactions,
    sessions,
    notifications,
  }
}

async function loadSeedSnapshot(): Promise<AppDatabase> {
  try {
    await access(LEGACY_JSON_FILE)
    const raw = await readFile(LEGACY_JSON_FILE, 'utf8')
    return normalizeDb(raw)
  } catch {
    return defaultDb()
  }
}

async function ensureDbReady() {
  if (!dbReady) {
    const initialization = (async () => {
      // Vercel's function filesystem is ephemeral and the PostgreSQL path must
      // not create or seed a local SQLite database on every cold start. The
      // PostgreSQL schema is provisioned separately; built-in catalogs are seeded below.
      if (isPostgresEnabled()) {
        await queryPostgres('SELECT 1')
        await seedPostgresCatalogTables()
        return
      }

      await mkdir(DATA_DIR, { recursive: true })
      const db = getDb()
      initSchema(db)
      migrateSchema(db)

      if (!hasAnyUsers(db)) {
        writeSnapshotSync(db, await loadSeedSnapshot())
      }

      seedCatalogTables(db)
      seedLedgerFromWalletSnapshots(db)
    })()
    dbReady = initialization.catch(error => {
      // A transient database timeout must not leave this warm function instance
      // stuck with a rejected initialization promise for every later request.
      dbReady = null
      throw error
    })
  }

  await dbReady
}

export async function readDb(): Promise<AppDatabase> {
  await ensureDbReady()
  return readSnapshotSync(getDb())
}

export async function writeDb(db: AppDatabase) {
  await ensureDbReady()
  writeSnapshotSync(getDb(), db)
}

export async function getUserById(userId: string): Promise<StoredUser | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<UserRow>('SELECT * FROM users WHERE id = ? LIMIT 1', [userId])
    return result.rows[0] ?? null
  }
  const row = getDb().prepare('SELECT * FROM users WHERE id = ? LIMIT 1').get(userId) as UserRow | undefined
  return row ?? null
}

export async function getUserByEmail(email: string): Promise<StoredUser | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<UserRow>('SELECT * FROM users WHERE lower(email) = lower(?) LIMIT 1', [email.trim()])
    return result.rows[0] ?? null
  }
  const row = getDb()
    .prepare('SELECT * FROM users WHERE lower(email) = lower(?) LIMIT 1')
    .get(email.trim()) as UserRow | undefined
  return row ?? null
}

export async function getUserByPrivyId(privyUserId: string): Promise<StoredUser | null> {
  await ensureDbReady()
  if (!isPostgresEnabled()) {
    throw new Error('Privy authentication requires PostgreSQL.')
  }
  const result = await queryPostgres<{ user_id: string }>(
    'SELECT user_id FROM privy_auth_links WHERE privy_user_id = ? LIMIT 1',
    [privyUserId]
  )
  const userId = result.rows[0]?.user_id
  return userId ? getUserById(userId) : null
}

export async function linkPrivyIdentityToUser(userId: string, privyUserId: string) {
  await ensureDbReady()
  if (!isPostgresEnabled()) {
    throw new Error('Privy authentication requires PostgreSQL.')
  }

  const inserted = await queryPostgres<{ user_id: string }>(`
    INSERT INTO privy_auth_links (user_id, privy_user_id)
    VALUES (?, ?)
    ON CONFLICT DO NOTHING
    RETURNING user_id
  `, [userId, privyUserId])
  if (inserted.rows[0]?.user_id === userId) return

  const existing = await queryPostgres<{ user_id: string; privy_user_id: string }>(`
    SELECT user_id, privy_user_id
    FROM privy_auth_links
    WHERE user_id = ? OR privy_user_id = ?
  `, [userId, privyUserId])
  if (existing.rows.length === 1
      && existing.rows[0].user_id === userId
      && existing.rows[0].privy_user_id === privyUserId) return

  throw new Error('This Privy identity is already linked to another MafitaPay account.')
}

export async function getUserByPhone(phone: string): Promise<StoredUser | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<UserRow>('SELECT * FROM users WHERE phone = ? LIMIT 1', [phone.trim()])
    return result.rows[0] ?? null
  }
  const row = getDb()
    .prepare('SELECT * FROM users WHERE phone = ? LIMIT 1')
    .get(phone.trim()) as UserRow | undefined
  return row ?? null
}

export async function getUserByVirtualAccountNumber(accountNumber: string): Promise<StoredUser | null> {
  await ensureDbReady()
  const normalized = accountNumber.trim()
  if (!normalized) return null

  if (isPostgresEnabled()) {
    const wallets = await queryPostgres<Pick<WalletRow, 'user_id' | 'virtual_accounts'>>('SELECT user_id, virtual_accounts FROM wallets')
    for (const wallet of wallets.rows) {
      const accounts = parseJson(wallet.virtual_accounts, [] as Wallet['virtualAccounts'])
      if (!accounts.some(item => typeof item.accountNumber === 'string' && item.accountNumber.trim() === normalized)) continue
      return getUserById(wallet.user_id)
    }
    return null
  }

  const rows = getDb()
    .prepare('SELECT user_id, virtual_accounts FROM wallets')
    .all() as Pick<WalletRow, 'user_id' | 'virtual_accounts'>[]

  for (const row of rows) {
    const virtualAccounts = parseJson(row.virtual_accounts, [] as Wallet['virtualAccounts'])
    const matched = virtualAccounts.some(item => typeof item.accountNumber === 'string' && item.accountNumber.trim() === normalized)
    if (!matched) continue

    const userRow = getDb()
      .prepare('SELECT * FROM users WHERE id = ? LIMIT 1')
      .get(row.user_id) as UserRow | undefined
    if (userRow) return userRow
  }

  return null
}

export async function getUserByVirtualAccountReference(reference: string, provider?: 'billstack'): Promise<StoredUser | null> {
  await ensureDbReady()
  const normalized = reference.trim()
  if (!normalized) return null

  if (isPostgresEnabled()) {
    const wallets = await queryPostgres<Pick<WalletRow, 'user_id' | 'virtual_accounts'>>('SELECT user_id, virtual_accounts FROM wallets')
    for (const wallet of wallets.rows) {
      const accounts = parseJson(wallet.virtual_accounts, [] as Wallet['virtualAccounts'])
      if (!accounts.some(item => typeof item.reference === 'string' && item.reference.trim() === normalized)) continue
      return getUserById(wallet.user_id)
    }
    if (provider === 'billstack') {
      const provisioning = await queryPostgres<{ user_id: string }>(
        "SELECT user_id FROM static_virtual_account_provisioning WHERE provider = 'billstack' AND reference = ? AND status = 'ready' LIMIT 1",
        [normalized],
      )
      if (provisioning.rows[0]) return getUserById(provisioning.rows[0].user_id)
    }
    return null
  }

  const rows = getDb()
    .prepare('SELECT user_id, virtual_accounts FROM wallets')
    .all() as Pick<WalletRow, 'user_id' | 'virtual_accounts'>[]

  for (const row of rows) {
    const virtualAccounts = parseJson(row.virtual_accounts, [] as Wallet['virtualAccounts'])
    const matched = virtualAccounts.some(item => typeof item.reference === 'string' && item.reference.trim() === normalized)
    if (!matched) continue

    const userRow = getDb()
      .prepare('SELECT * FROM users WHERE id = ? LIMIT 1')
      .get(row.user_id) as UserRow | undefined
    if (userRow) return userRow
  }

  if (provider === 'billstack') {
    const provisioning = getDb()
      .prepare("SELECT user_id FROM static_virtual_account_provisioning WHERE provider = 'billstack' AND reference = ? AND status = 'ready' LIMIT 1")
      .get(normalized) as { user_id: string } | undefined
    if (provisioning) return getUserById(provisioning.user_id)
  }

  return null
}

export async function getUserByHandle(handle: string): Promise<StoredUser | null> {
  await ensureDbReady()
  const normalized = handle.trim().replace(/^@/, '')
  if (isPostgresEnabled()) {
    const result = await queryPostgres<UserRow>('SELECT * FROM users WHERE lower(handle) = lower(?) OR lower(handle) = lower(?) LIMIT 1', [`@${normalized}`, normalized])
    return result.rows[0] ?? null
  }
  const row = getDb()
    .prepare('SELECT * FROM users WHERE lower(handle) = lower(?) OR lower(handle) = lower(?) LIMIT 1')
    .get(`@${normalized}`, normalized) as UserRow | undefined
  return row ?? null
}

export async function getUserByReferralCode(referralCode: string): Promise<StoredUser | null> {
  await ensureDbReady()
  const normalized = referralCode.trim().toUpperCase()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<UserRow>('SELECT * FROM users WHERE upper("referralCode") = ? LIMIT 1', [normalized])
    return result.rows[0] ?? null
  }
  const row = getDb()
    .prepare('SELECT * FROM users WHERE upper(referralCode) = ? LIMIT 1')
    .get(normalized) as UserRow | undefined
  return row ?? null
}

export async function listUsers(): Promise<User[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) return (await queryPostgres<UserRow>('SELECT * FROM users ORDER BY "createdAt" DESC')).rows.map(sanitizeUser)
  const rows = getDb()
    .prepare('SELECT * FROM users ORDER BY createdAt DESC')
    .all() as UserRow[]
  return rows.map(sanitizeUser)
}

/**
 * Total NGN the platform owes its users, across every account.
 *
 * Summed in SQL over the whole ledger rather than by walking wallets, because the admin wallet
 * list is capped and a liability derived from a capped list understates what is owed. A coverage
 * figure built on a partial total would read as healthy while short.
 *
 * Includes locked balances: funds mid-payout are still customer money until the payout settles.
 */
export async function getTotalWalletLiability(): Promise<number> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<{ total: string }>(`SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS total FROM ledger_entries WHERE COALESCE(asset, 'NGN') = 'NGN' AND account IN ('available', 'locked')`)
    return Math.round(Number(result.rows[0]?.total ?? 0) * 100) / 100
  }
  const row = getDb()
    .prepare(`
      SELECT COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS total
      FROM ledger_entries
      WHERE COALESCE(asset, 'NGN') = 'NGN'
        AND account IN ('available', 'locked')
    `)
    .get() as { total: number } | undefined
  // Kobo-round: ledger sums are floats, so trim the drift before it reaches a coverage figure.
  return Math.round(Number(row?.total ?? 0) * 100) / 100
}

export async function getAdminAnalyticsSnapshot(days: string[]) {
  await ensureDbReady()
  const startDay = days[0] ?? new Date().toISOString().slice(0, 10)
  const dailyParams: Array<string | number> = [startDay]
  const dayExpr = 'substr(created_at, 1, 10)'

  const [userTotalsResult, newUsersResult, transactionTotalsResult, transactionDaysResult, providerResult, depositResult, payoutResult, cryptoOrderResult, cryptoDepositResult, walletResult, userLeaderboardResult] = await Promise.all([
    isPostgresEnabled()
      ? queryPostgres<{ users: string; active: string; verified: string; pending_kyc: string }>(`
          SELECT COUNT(*) AS users,
            SUM(CASE WHEN "accountStatus" = 'active' THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN "kycStatus" = 'verified' THEN 1 ELSE 0 END) AS verified,
            SUM(CASE WHEN "kycStatus" = 'pending' THEN 1 ELSE 0 END) AS pending_kyc
          FROM users
        `)
      : Promise.resolve({ rows: getDb().prepare(`
          SELECT COUNT(*) AS users,
            SUM(CASE WHEN accountStatus = 'active' THEN 1 ELSE 0 END) AS active,
            SUM(CASE WHEN kycStatus = 'verified' THEN 1 ELSE 0 END) AS verified,
            SUM(CASE WHEN kycStatus = 'pending' THEN 1 ELSE 0 END) AS pending_kyc
          FROM users
        `).all() as Array<{ users: number; active: number; verified: number; pending_kyc: number }> }),
    isPostgresEnabled()
      ? queryPostgres<{ day: string; count: string }>(`SELECT substr("createdAt", 1, 10) AS day, COUNT(*) AS count FROM users WHERE "createdAt" >= ? GROUP BY day`, [startDay])
      : Promise.resolve({ rows: getDb().prepare(`SELECT substr(createdAt, 1, 10) AS day, COUNT(*) AS count FROM users WHERE createdAt >= ? GROUP BY day`).all(startDay) as Array<{ day: string; count: number }> }),
    isPostgresEnabled()
      ? queryPostgres<{ type: string; status: string; count: string; amount: string; fee: string }>(`SELECT type, status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount, COALESCE(SUM(fee), 0) AS fee FROM transactions GROUP BY type, status`)
      : Promise.resolve({ rows: getDb().prepare(`SELECT type, status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount, COALESCE(SUM(fee), 0) AS fee FROM transactions GROUP BY type, status`).all() as Array<{ type: string; status: string; count: number; amount: number; fee: number }> }),
    isPostgresEnabled()
      ? queryPostgres<{ day: string; type: string; status: string; count: string; amount: string; fee: string }>(`SELECT ${dayExpr} AS day, type, status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount, COALESCE(SUM(fee), 0) AS fee FROM transactions WHERE created_at >= ? GROUP BY day, type, status`, dailyParams)
      : Promise.resolve({ rows: getDb().prepare(`SELECT ${dayExpr} AS day, type, status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount, COALESCE(SUM(fee), 0) AS fee FROM transactions WHERE created_at >= ? GROUP BY day, type, status`).all(...dailyParams) as Array<{ day: string; type: string; status: string; count: number; amount: number; fee: number }> }),
    isPostgresEnabled()
      ? queryPostgres<{ provider: string; status: string; processed: boolean; count: string }>(`SELECT provider, status, (processed_at IS NOT NULL) AS processed, COUNT(*) AS count FROM provider_events GROUP BY provider, status, processed`)
      : Promise.resolve({ rows: getDb().prepare(`SELECT provider, status, (processed_at IS NOT NULL) AS processed, COUNT(*) AS count FROM provider_events GROUP BY provider, status, processed`).all() as Array<{ provider: string; status: string; processed: number; count: number }> }),
    isPostgresEnabled()
      ? queryPostgres<{ status: string; count: string; volume: string }>(`SELECT status, COUNT(*) AS count, COALESCE(SUM(CASE WHEN status = 'success' THEN net_amount ELSE 0 END), 0) AS volume FROM deposit_intents GROUP BY status`)
      : Promise.resolve({ rows: getDb().prepare(`SELECT status, COUNT(*) AS count, COALESCE(SUM(CASE WHEN status = 'success' THEN net_amount ELSE 0 END), 0) AS volume FROM deposit_intents GROUP BY status`).all() as Array<{ status: string; count: number; volume: number }> }),
    isPostgresEnabled()
      ? queryPostgres<{ status: string; count: string; volume: string }>(`SELECT status, COUNT(*) AS count, COALESCE(SUM(CASE WHEN status = 'success' THEN amount ELSE 0 END), 0) AS volume FROM payout_requests GROUP BY status`)
      : Promise.resolve({ rows: getDb().prepare(`SELECT status, COUNT(*) AS count, COALESCE(SUM(CASE WHEN status = 'success' THEN amount ELSE 0 END), 0) AS volume FROM payout_requests GROUP BY status`).all() as Array<{ status: string; count: number; volume: number }> }),
    isPostgresEnabled()
      ? queryPostgres<{ status: string; count: string }>(`SELECT status, COUNT(*) AS count FROM crypto_orders GROUP BY status`)
      : Promise.resolve({ rows: getDb().prepare(`SELECT status, COUNT(*) AS count FROM crypto_orders GROUP BY status`).all() as Array<{ status: string; count: number }> }),
    isPostgresEnabled()
      ? queryPostgres<{ status: string; sweep_status: string | null; crypto_order_id: string | null; asset_symbol: string; network: string | null; pair_id: string; count: string; amount: string }>(`SELECT status, sweep_status, crypto_order_id, asset_symbol, network, pair_id, COUNT(*) AS count, COALESCE(SUM(amount_crypto), 0) AS amount FROM crypto_deposit_events GROUP BY status, sweep_status, crypto_order_id, asset_symbol, network, pair_id`)
      : Promise.resolve({ rows: getDb().prepare(`SELECT status, sweep_status, crypto_order_id, asset_symbol, network, pair_id, COUNT(*) AS count, COALESCE(SUM(amount_crypto), 0) AS amount FROM crypto_deposit_events GROUP BY status, sweep_status, crypto_order_id, asset_symbol, network, pair_id`).all() as Array<{ status: string; sweep_status: string | null; crypto_order_id: string | null; asset_symbol: string; network: string | null; pair_id: string; count: number; amount: number }> }),
    isPostgresEnabled()
      ? queryPostgres<{ user_id: string; name: string; email: string; balance: string; locked: string; virtual_accounts: string }>(`
          SELECT w.user_id, u.name, u.email, w.virtual_accounts,
            COALESCE(b.balance, 0) AS balance, COALESCE(b.locked, 0) AS locked
          FROM wallets w JOIN users u ON u.id = w.user_id
          LEFT JOIN (
            SELECT user_id,
              SUM(CASE WHEN account = 'available' THEN CASE WHEN direction = 'credit' THEN amount ELSE -amount END ELSE 0 END) AS balance,
              SUM(CASE WHEN account = 'locked' THEN CASE WHEN direction = 'credit' THEN amount ELSE -amount END ELSE 0 END) AS locked
            FROM ledger_entries
            WHERE COALESCE(asset, 'NGN') = 'NGN' AND account IN ('available', 'locked')
            GROUP BY user_id
          ) b ON b.user_id = w.user_id
        `)
      : Promise.resolve({ rows: getDb().prepare(`
          SELECT w.user_id, u.name, u.email, w.virtual_accounts,
            COALESCE(b.balance, 0) AS balance, COALESCE(b.locked, 0) AS locked
          FROM wallets w JOIN users u ON u.id = w.user_id
          LEFT JOIN (
            SELECT user_id,
              SUM(CASE WHEN account = 'available' THEN CASE WHEN direction = 'credit' THEN amount ELSE -amount END ELSE 0 END) AS balance,
              SUM(CASE WHEN account = 'locked' THEN CASE WHEN direction = 'credit' THEN amount ELSE -amount END ELSE 0 END) AS locked
            FROM ledger_entries
            WHERE COALESCE(asset, 'NGN') = 'NGN' AND account IN ('available', 'locked')
            GROUP BY user_id
          ) b ON b.user_id = w.user_id
        `).all() as Array<{ user_id: string; name: string; email: string; balance: number; locked: number; virtual_accounts: string }> }),
    isPostgresEnabled()
      ? queryPostgres<{ user_id: string; name: string; email: string; transaction_count: string; volume: string }>(`
          SELECT t.user_id, u.name, u.email, COUNT(*) AS transaction_count,
            COALESCE(SUM(ABS(t.amount)), 0) AS volume
          FROM transactions t JOIN users u ON u.id = t.user_id
          WHERE t.status = 'success'
            AND t.type NOT IN ('transfer_in', 'admin_credit', 'admin_debit', 'reward_bonus', 'referral_bonus')
          GROUP BY t.user_id, u.name, u.email
          ORDER BY volume DESC, transaction_count DESC, u.name ASC
          LIMIT 10
        `)
      : Promise.resolve({ rows: getDb().prepare(`
          SELECT t.user_id, u.name, u.email, COUNT(*) AS transaction_count,
            COALESCE(SUM(ABS(t.amount)), 0) AS volume
          FROM transactions t JOIN users u ON u.id = t.user_id
          WHERE t.status = 'success'
            AND t.type NOT IN ('transfer_in', 'admin_credit', 'admin_debit', 'reward_bonus', 'referral_bonus')
          GROUP BY t.user_id, u.name, u.email
          ORDER BY volume DESC, transaction_count DESC, u.name ASC
          LIMIT 10
        `).all() as Array<{ user_id: string; name: string; email: string; transaction_count: number; volume: number }> }),
  ])

  const userTotals = userTotalsResult.rows[0]
  const transactions = transactionTotalsResult.rows.map(row => ({ ...row, count: Number(row.count), amount: Number(row.amount), fee: Number(row.fee) }))
  const walletRows = walletResult.rows.map(row => ({
    userId: row.user_id,
    name: row.name,
    email: row.email,
    balance: Number(row.balance),
    locked: Number(row.locked),
    fundingAccounts: (parseJson(row.virtual_accounts, [] as Wallet['virtualAccounts']) ?? []).length,
  }))

  return {
    users: {
      total: Number(userTotals?.users ?? 0),
      active: Number(userTotals?.active ?? 0),
      verified: Number(userTotals?.verified ?? 0),
      pendingKyc: Number(userTotals?.pending_kyc ?? 0),
      daily: new Map(newUsersResult.rows.map(row => [row.day, Number(row.count)] as const)),
    },
    transactions: transactions.map(row => ({ ...row, status: row.status as Transaction['status'], type: row.type as Transaction['type'] })),
    dailyTransactions: transactionDaysResult.rows.map(row => ({
      ...row,
      type: row.type as Transaction['type'],
      status: row.status as Transaction['status'],
      count: Number(row.count),
      amount: Number(row.amount),
      fee: Number(row.fee),
    })),
    providerEvents: providerResult.rows.map(row => ({ ...row, count: Number(row.count), processed: Boolean(row.processed) })),
    deposits: depositResult.rows.map(row => ({ ...row, count: Number(row.count), volume: Number(row.volume) })),
    payouts: payoutResult.rows.map(row => ({ ...row, count: Number(row.count), volume: Number(row.volume) })),
    cryptoOrders: cryptoOrderResult.rows.map(row => ({ ...row, count: Number(row.count) })),
    cryptoDeposits: cryptoDepositResult.rows.map(row => ({ ...row, count: Number(row.count), amount: Number(row.amount) })),
    wallets: {
      balance: walletRows.reduce((sum, row) => sum + row.balance, 0),
      locked: walletRows.reduce((sum, row) => sum + row.locked, 0),
      withFundingAccount: walletRows.filter(row => row.fundingAccounts > 0).length,
      top: walletRows.sort((a, b) => b.balance - a.balance).slice(0, 8),
    },
    userLeaderboard: userLeaderboardResult.rows.map(row => ({
      userId: row.user_id,
      name: row.name,
      email: row.email,
      transactionCount: Number(row.transaction_count),
      volume: Number(row.volume),
    })),
  }
}

export type ProfitMarginRecord = {
  key: string
  valueNgn: number
  updatedAt: string
  updatedBy?: string
}

/**
 * Admin-set flat profit margins, keyed by product (e.g. transfer_out).
 *
 * Data plans use pricing_rules instead. A missing row means "never configured" — resolveMargin
 * treats that as 0. Absence is still distinguishable from an explicit zero via getProfitMargin
 * returning null.
 */
export async function getProfitMargins(): Promise<ProfitMarginRecord[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<{ key: string; value_ngn: number; updated_at: string; updated_by: string | null }>('SELECT key, value_ngn, updated_at, updated_by FROM profit_margins ORDER BY key ASC')
    return result.rows.map(row => ({ key: row.key, valueNgn: Number(row.value_ngn), updatedAt: row.updated_at, updatedBy: row.updated_by ?? undefined }))
  }
  const rows = getDb()
    .prepare('SELECT key, value_ngn, updated_at, updated_by FROM profit_margins ORDER BY key ASC')
    .all() as Array<{ key: string; value_ngn: number; updated_at: string; updated_by: string | null }>

  return rows.map(row => ({
    key: row.key,
    valueNgn: Number(row.value_ngn),
    updatedAt: row.updated_at,
    updatedBy: row.updated_by ?? undefined,
  }))
}

/** One margin by key, or null when the admin has never set it. */
export async function getProfitMargin(key: string): Promise<number | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<{ value_ngn: number }>('SELECT value_ngn FROM profit_margins WHERE key = ? LIMIT 1', [key])
    if (!result.rows[0]) return null
    const value = Number(result.rows[0].value_ngn)
    return Number.isFinite(value) ? value : null
  }
  const row = getDb()
    .prepare('SELECT value_ngn FROM profit_margins WHERE key = ? LIMIT 1')
    .get(key) as { value_ngn: number } | undefined

  if (!row) return null
  const value = Number(row.value_ngn)
  return Number.isFinite(value) ? value : null
}

export async function upsertProfitMargin(input: {
  key: string
  valueNgn: number
  updatedBy?: string
}): Promise<ProfitMarginRecord> {
  await ensureDbReady()
  const updatedAt = new Date().toISOString()
  const value = Math.round(input.valueNgn * 100) / 100
  if (isPostgresEnabled()) {
    await queryPostgres(`INSERT INTO profit_margins (key, value_ngn, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_ngn = excluded.value_ngn, updated_at = excluded.updated_at, updated_by = excluded.updated_by`, [input.key, value, updatedAt, input.updatedBy ?? null])
    return { key: input.key, valueNgn: value, updatedAt, updatedBy: input.updatedBy }
  }

  getDb().prepare(`
    INSERT INTO profit_margins (key, value_ngn, updated_at, updated_by)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_ngn = excluded.value_ngn,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by
  `).run(input.key, value, updatedAt, input.updatedBy ?? null)

  return { key: input.key, valueNgn: value, updatedAt, updatedBy: input.updatedBy }
}

export type PricingRuleRecord = {
  id: string
  scope: string
  vendor: string | null
  network: string | null
  planType: string | null
  variationCode: string | null
  marginBps: number
  marginKobo: number
  minMarginKobo: number
  maxMarginKobo: number | null
  roundToKobo: number
  retailPriceKobo: number | null
  active: boolean
  note: string | null
  createdBy?: string
  updatedBy?: string
  createdAt: string
  updatedAt: string
}

type PricingRuleRow = {
  id: string
  scope: string
  vendor: string
  network: string
  plan_type: string
  variation_code: string
  margin_bps: number
  margin_kobo: number
  min_margin_kobo: number
  max_margin_kobo: number | null
  round_to_kobo: number
  retail_price_kobo: number | null
  active: number
  note: string | null
  created_by: string | null
  updated_by: string | null
  created_at: string
  updated_at: string
}

function emptyToNull(value: string | null | undefined): string | null {
  if (value == null) return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function nullToEmpty(value: string | null | undefined): string {
  return value?.trim() || ''
}

function mapPricingRuleRow(row: PricingRuleRow): PricingRuleRecord {
  return {
    id: row.id,
    scope: row.scope,
    vendor: emptyToNull(row.vendor),
    network: emptyToNull(row.network),
    planType: emptyToNull(row.plan_type),
    variationCode: emptyToNull(row.variation_code),
    marginBps: Number(row.margin_bps) || 0,
    marginKobo: Number(row.margin_kobo) || 0,
    minMarginKobo: Number(row.min_margin_kobo) || 0,
    maxMarginKobo: row.max_margin_kobo == null ? null : Number(row.max_margin_kobo),
    roundToKobo: Number(row.round_to_kobo) || 0,
    retailPriceKobo: row.retail_price_kobo == null ? null : Number(row.retail_price_kobo),
  active: Boolean(row.active) || Number(row.active) === 1,
    note: row.note,
    createdBy: row.created_by ?? undefined,
    updatedBy: row.updated_by ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function getPricingRules(options?: { activeOnly?: boolean }): Promise<PricingRuleRecord[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<PricingRuleRow>(options?.activeOnly ? 'SELECT * FROM pricing_rules WHERE active = ? ORDER BY updated_at DESC' : 'SELECT * FROM pricing_rules ORDER BY scope ASC, updated_at DESC', options?.activeOnly ? [true] : [])
    return result.rows.map(mapPricingRuleRow)
  }
  const rows = options?.activeOnly
    ? getDb()
      .prepare('SELECT * FROM pricing_rules WHERE active = 1 ORDER BY updated_at DESC')
      .all() as PricingRuleRow[]
    : getDb()
      .prepare('SELECT * FROM pricing_rules ORDER BY scope ASC, updated_at DESC')
      .all() as PricingRuleRow[]

  return rows.map(mapPricingRuleRow)
}

export async function getPricingRuleById(id: string): Promise<PricingRuleRecord | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<PricingRuleRow>('SELECT * FROM pricing_rules WHERE id = ? LIMIT 1', [id])
    return result.rows[0] ? mapPricingRuleRow(result.rows[0]) : null
  }
  const row = getDb()
    .prepare('SELECT * FROM pricing_rules WHERE id = ? LIMIT 1')
    .get(id) as PricingRuleRow | undefined
  return row ? mapPricingRuleRow(row) : null
}

export async function findPricingRuleByTarget(input: {
  scope: string
  vendor?: string | null
  network?: string | null
  planType?: string | null
  variationCode?: string | null
}): Promise<PricingRuleRecord | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<PricingRuleRow>('SELECT * FROM pricing_rules WHERE scope = ? AND vendor = ? AND network = ? AND plan_type = ? AND variation_code = ? LIMIT 1', [input.scope, nullToEmpty(input.vendor), nullToEmpty(input.network), nullToEmpty(input.planType), nullToEmpty(input.variationCode)])
    return result.rows[0] ? mapPricingRuleRow(result.rows[0]) : null
  }
  const row = getDb()
    .prepare(`
      SELECT * FROM pricing_rules
      WHERE scope = ?
        AND vendor = ?
        AND network = ?
        AND plan_type = ?
        AND variation_code = ?
      LIMIT 1
    `)
    .get(
      input.scope,
      nullToEmpty(input.vendor),
      nullToEmpty(input.network),
      nullToEmpty(input.planType),
      nullToEmpty(input.variationCode),
    ) as PricingRuleRow | undefined
  return row ? mapPricingRuleRow(row) : null
}

export async function createPricingRule(input: {
  scope: string
  vendor?: string | null
  network?: string | null
  planType?: string | null
  variationCode?: string | null
  marginBps: number
  marginKobo: number
  minMarginKobo: number
  maxMarginKobo: number | null
  roundToKobo: number
  retailPriceKobo?: number | null
  note?: string | null
  createdBy?: string
}): Promise<PricingRuleRecord> {
  await ensureDbReady()
  const id = `prule_${randomBytes(8).toString('hex')}`
  const now = new Date().toISOString()

  if (isPostgresEnabled()) {
    const result = await queryPostgres<PricingRuleRow>(`
      INSERT INTO pricing_rules (id, scope, vendor, network, plan_type, variation_code, margin_bps, margin_kobo, min_margin_kobo, max_margin_kobo, round_to_kobo, retail_price_kobo, active, note, created_by, updated_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `, [id, input.scope, nullToEmpty(input.vendor), nullToEmpty(input.network), nullToEmpty(input.planType), nullToEmpty(input.variationCode), Math.round(input.marginBps), Math.round(input.marginKobo), Math.round(input.minMarginKobo), input.maxMarginKobo == null ? null : Math.round(input.maxMarginKobo), Math.round(input.roundToKobo), input.retailPriceKobo == null ? null : Math.round(input.retailPriceKobo), true, input.note?.trim() || null, input.createdBy ?? null, input.createdBy ?? null, now, now])
    if (!result.rows[0]) throw new Error('Failed to create pricing rule.')
    return mapPricingRuleRow(result.rows[0])
  }

  getDb().prepare(`
    INSERT INTO pricing_rules (
      id, scope, vendor, network, plan_type, variation_code,
      margin_bps, margin_kobo, min_margin_kobo, max_margin_kobo, round_to_kobo,
      retail_price_kobo, active, note, created_by, updated_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.scope,
    nullToEmpty(input.vendor),
    nullToEmpty(input.network),
    nullToEmpty(input.planType),
    nullToEmpty(input.variationCode),
    Math.round(input.marginBps),
    Math.round(input.marginKobo),
    Math.round(input.minMarginKobo),
    input.maxMarginKobo == null ? null : Math.round(input.maxMarginKobo),
    Math.round(input.roundToKobo),
    input.retailPriceKobo == null ? null : Math.round(input.retailPriceKobo),
    input.note?.trim() || null,
    input.createdBy ?? null,
    input.createdBy ?? null,
    now,
    now,
  )

  const created = await getPricingRuleById(id)
  if (!created) throw new Error('Failed to create pricing rule.')
  return created
}

export async function updatePricingRule(
  id: string,
  input: {
    marginBps: number
    marginKobo: number
    minMarginKobo: number
    maxMarginKobo: number | null
    roundToKobo: number
    retailPriceKobo?: number | null
    note?: string | null
    updatedBy?: string
  },
): Promise<PricingRuleRecord | null> {
  await ensureDbReady()
  const existing = await getPricingRuleById(id)
  if (!existing) return null

  const now = new Date().toISOString()
  const updateRetailPrice = Object.prototype.hasOwnProperty.call(input, 'retailPriceKobo')
  if (isPostgresEnabled()) {
    if (updateRetailPrice) {
      await queryPostgres(`UPDATE pricing_rules SET margin_bps = ?, margin_kobo = ?, min_margin_kobo = ?, max_margin_kobo = ?, round_to_kobo = ?, retail_price_kobo = ?, note = ?, updated_by = ?, updated_at = ? WHERE id = ?`, [Math.round(input.marginBps), Math.round(input.marginKobo), Math.round(input.minMarginKobo), input.maxMarginKobo == null ? null : Math.round(input.maxMarginKobo), Math.round(input.roundToKobo), input.retailPriceKobo == null ? null : Math.round(input.retailPriceKobo), input.note?.trim() || null, input.updatedBy ?? null, now, id])
    } else {
      await queryPostgres(`UPDATE pricing_rules SET margin_bps = ?, margin_kobo = ?, min_margin_kobo = ?, max_margin_kobo = ?, round_to_kobo = ?, note = ?, updated_by = ?, updated_at = ? WHERE id = ?`, [Math.round(input.marginBps), Math.round(input.marginKobo), Math.round(input.minMarginKobo), input.maxMarginKobo == null ? null : Math.round(input.maxMarginKobo), Math.round(input.roundToKobo), input.note?.trim() || null, input.updatedBy ?? null, now, id])
    }
    return getPricingRuleById(id)
  }
  const sql = updateRetailPrice ? `
    UPDATE pricing_rules SET
      margin_bps = ?, margin_kobo = ?, min_margin_kobo = ?, max_margin_kobo = ?,
      round_to_kobo = ?, retail_price_kobo = ?, note = ?, updated_by = ?, updated_at = ?
    WHERE id = ?
  ` : `
    UPDATE pricing_rules SET
      margin_bps = ?,
      margin_kobo = ?,
      min_margin_kobo = ?,
      max_margin_kobo = ?,
      round_to_kobo = ?,
      note = ?,
      updated_by = ?,
      updated_at = ?
    WHERE id = ?
  `
  const values = [
    Math.round(input.marginBps),
    Math.round(input.marginKobo),
    Math.round(input.minMarginKobo),
    input.maxMarginKobo == null ? null : Math.round(input.maxMarginKobo),
    Math.round(input.roundToKobo),
    ...(updateRetailPrice ? [input.retailPriceKobo == null ? null : Math.round(input.retailPriceKobo)] : []),
    input.note?.trim() || null,
    input.updatedBy ?? null,
    now,
    id,
  ]
  getDb().prepare(sql).run(...values)

  return getPricingRuleById(id)
}

export async function setPricingRuleActive(
  id: string,
  active: boolean,
  updatedBy?: string,
): Promise<PricingRuleRecord | null> {
  await ensureDbReady()
  const existing = await getPricingRuleById(id)
  if (!existing) return null

  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE pricing_rules SET active = ?, updated_by = ?, updated_at = ? WHERE id = ?', [active, updatedBy ?? null, now, id])
    return getPricingRuleById(id)
  }
  getDb().prepare(`
    UPDATE pricing_rules SET active = ?, updated_by = ?, updated_at = ? WHERE id = ?
  `).run(active ? 1 : 0, updatedBy ?? null, now, id)

  return getPricingRuleById(id)
}

export async function deletePricingRule(id: string): Promise<boolean> {
  await ensureDbReady()
  if (isPostgresEnabled()) return ((await queryPostgres('DELETE FROM pricing_rules WHERE id = ?', [id])).rowCount ?? 0) > 0
  const result = getDb().prepare('DELETE FROM pricing_rules WHERE id = ?').run(id)
  return Number(result.changes ?? 0) > 0
}

export async function getReferralOverviewByUserId(userId: string): Promise<ReferralOverview | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const userResult = await queryPostgres<UserRow>('SELECT * FROM users WHERE id = ? LIMIT 1', [userId])
    const user = userResult.rows[0]
    if (!user) return null
    const [referredResult, totalResult, bonusResult] = await Promise.all([
      queryPostgres<UserRow>('SELECT * FROM users WHERE "referredByUserId" = ? ORDER BY "createdAt" DESC', [userId]),
      queryPostgres<{ total: string }>(`SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE user_id = ? AND type = ? AND status = ?`, [userId, 'referral_bonus', 'success']),
      queryPostgres<Pick<TransactionRow, 'amount' | 'metadata'>>(`SELECT amount, metadata FROM transactions WHERE user_id = ? AND type = ? AND status = ? ORDER BY created_at DESC`, [userId, 'referral_bonus', 'success']),
    ])
    const bonusByUser = new Map<string, number>()
    for (const row of bonusResult.rows) {
      const metadata = readReferralBonusMetadata(parseJson(row.metadata, undefined as Record<string, unknown> | undefined))
      if (metadata.referredUserId && metadata.role === 'inviter') bonusByUser.set(metadata.referredUserId, (bonusByUser.get(metadata.referredUserId) ?? 0) + Number(row.amount))
    }
    const entries = await Promise.all(referredResult.rows.map(async row => {
      const count = await queryPostgres<{ count: string }>(`SELECT COUNT(*) AS count FROM transactions WHERE user_id = ? AND status = ? AND type NOT IN ('referral_bonus', 'reward_bonus')`, [row.id, 'success'])
      const earnedAmount = bonusByUser.get(row.id) ?? 0
      return { userId: row.id, name: row.name, joinedAt: row.referredAt ?? row.createdAt, transactionCount: Number(count.rows[0]?.count ?? 0), earnedAmount, rewardPaid: earnedAmount > 0 }
    }))
    return { referralCode: user.referralCode, totalReferrals: entries.length, totalEarned: Number(totalResult.rows[0]?.total ?? 0), entries }
  }
  const db = getDb()
  const user = db.prepare('SELECT * FROM users WHERE id = ? LIMIT 1').get(userId) as UserRow | undefined
  if (!user) return null

  const referredRows = db
    .prepare('SELECT * FROM users WHERE referredByUserId = ? ORDER BY createdAt DESC')
    .all(userId) as UserRow[]

  const totalEarnedRow = db
    .prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE user_id = ? AND type = ? AND status = ?')
    .get(userId, 'referral_bonus', 'success') as { total?: number } | undefined

  const bonusRows = db
    .prepare('SELECT amount, metadata FROM transactions WHERE user_id = ? AND type = ? AND status = ? ORDER BY created_at DESC')
    .all(userId, 'referral_bonus', 'success') as Array<Pick<TransactionRow, 'amount' | 'metadata'>>

  const bonusByReferredUserId = new Map<string, number>()
  for (const row of bonusRows) {
    const metadata = readReferralBonusMetadata(parseJson(row.metadata, undefined as Record<string, unknown> | undefined))
    if (!metadata.referredUserId || metadata.role !== 'inviter') continue
    bonusByReferredUserId.set(
      metadata.referredUserId,
      (bonusByReferredUserId.get(metadata.referredUserId) ?? 0) + Number(row.amount)
    )
  }

  const entries: ReferralEntry[] = referredRows.map(row => {
    const transactionCountRow = db
      .prepare(`
        SELECT COUNT(*) AS count
        FROM transactions
        WHERE user_id = ?
          AND status = ?
          AND type NOT IN ('referral_bonus', 'reward_bonus')
      `)
      .get(row.id, 'success') as { count?: number } | undefined

    const earnedAmount = bonusByReferredUserId.get(row.id) ?? 0

    return {
      userId: row.id,
      name: row.name,
      joinedAt: row.referredAt ?? row.createdAt,
      transactionCount: Number(transactionCountRow?.count ?? 0),
      earnedAmount,
      rewardPaid: earnedAmount > 0,
    }
  })

  return {
    referralCode: user.referralCode,
    totalReferrals: entries.length,
    totalEarned: Number(totalEarnedRow?.total ?? 0),
    entries,
  }
}

export async function getSessionByToken(token: string): Promise<SessionRecord | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('DELETE FROM sessions WHERE expires_at <= ?', [new Date().toISOString()])
    const result = await queryPostgres<SessionRow>('SELECT * FROM sessions WHERE token = ? LIMIT 1', [token])
    return result.rows[0] ? mapSessionRow(result.rows[0]) : null
  }
  getDb().prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString())
  const row = getDb()
    .prepare('SELECT * FROM sessions WHERE token = ? LIMIT 1')
    .get(token) as SessionRow | undefined
  return row ? mapSessionRow(row) : null
}

export async function getWalletByUserId(userId: string): Promise<Wallet | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const walletResult = await queryPostgres<WalletRow>('SELECT * FROM wallets WHERE user_id = ? LIMIT 1', [userId])
    const row = walletResult.rows[0]
    if (!row) return null
    const balancesResult = await queryPostgres<{ asset: string; account: 'available' | 'locked'; balance: number }>(`
      SELECT COALESCE(asset, 'NGN') AS asset, account,
        COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS balance
      FROM ledger_entries WHERE user_id = ? GROUP BY asset, account
    `, [userId])
    const balances = emptyAssetBalances()
    for (const balance of balancesResult.rows) {
      const asset: AssetBalanceKey = balance.asset === 'RESERVE' ? 'RESERVE' : 'NGN'
      if (balance.account === 'available') balances[asset].available = Number(balance.balance)
      if (balance.account === 'locked') balances[asset].locked = Number(balance.balance)
    }
    const persistedBalance = Number(row.balance)
    const persistedLockedBalance = Number(row.locked_balance)
    if (persistedBalance !== balances.NGN.available || persistedLockedBalance !== balances.NGN.locked) {
      await queryPostgres('UPDATE wallets SET balance = ?, locked_balance = ? WHERE user_id = ?', [balances.NGN.available, balances.NGN.locked, userId])
    }
    return buildWalletFromRow(row, balances)
  }
  const row = getDb()
    .prepare('SELECT * FROM wallets WHERE user_id = ? LIMIT 1')
    .get(userId) as WalletRow | undefined

  if (!row) return null

  const balances = calculateWalletBalances(getDb(), userId)
  if (Number(row.balance) !== balances.NGN.available || Number(row.locked_balance) !== balances.NGN.locked) {
    syncWalletSnapshot(getDb(), userId, balances)
  }

  return buildWalletFromRow(row, balances)
}

/**
 * Load wallet snapshots and ledger-derived balances for several users in two queries.
 * This is used by admin summaries to avoid a per-user query fan-out that can exhaust
 * the app's small PostgreSQL pool during a server render.
 */
export async function getWalletsByUserIds(userIds: string[]): Promise<Map<string, Wallet>> {
  await ensureDbReady()
  const ids = Array.from(new Set(userIds.map(id => id.trim()).filter(Boolean)))
  if (ids.length === 0) return new Map()

  // Keep each IN query below SQLite's bind-variable ceiling. This helper is also
  // used by admin pages that may load more than the first page of customers.
  const chunkSize = 500
  if (ids.length > chunkSize) {
    const wallets = new Map<string, Wallet>()
    for (let offset = 0; offset < ids.length; offset += chunkSize) {
      const chunk = await getWalletsByUserIds(ids.slice(offset, offset + chunkSize))
      for (const [userId, wallet] of chunk) wallets.set(userId, wallet)
    }
    return wallets
  }

  const placeholders = ids.map(() => '?').join(', ')
  const walletSql = `SELECT * FROM wallets WHERE user_id IN (${placeholders})`
  const balanceSql = `
    SELECT user_id, COALESCE(asset, 'NGN') AS asset, account,
      COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS balance
    FROM ledger_entries
    WHERE user_id IN (${placeholders})
    GROUP BY user_id, COALESCE(asset, 'NGN'), account
  `

  const [walletRows, balanceRows] = isPostgresEnabled()
    ? await Promise.all([
        queryPostgres<WalletRow>(walletSql, ids),
        queryPostgres<{ user_id: string; asset: string; account: 'available' | 'locked'; balance: number }>(balanceSql, ids),
      ])
    : [
        { rows: getDb().prepare(walletSql).all(...ids) as WalletRow[] },
        { rows: getDb().prepare(balanceSql).all(...ids) as Array<{ user_id: string; asset: string; account: 'available' | 'locked'; balance: number }> },
      ]

  const balancesByUserId = new Map<string, AssetBalanceSummary>()
  for (const row of balanceRows.rows) {
    const balances = balancesByUserId.get(row.user_id) ?? emptyAssetBalances()
    const asset: AssetBalanceKey = row.asset === 'RESERVE' ? 'RESERVE' : 'NGN'
    if (row.account === 'available') balances[asset].available = Number(row.balance)
    if (row.account === 'locked') balances[asset].locked = Number(row.balance)
    balancesByUserId.set(row.user_id, balances)
  }

  return new Map(walletRows.rows.map(row => [
    row.user_id,
    buildWalletFromRow(row, balancesByUserId.get(row.user_id) ?? emptyAssetBalances()),
  ]))
}

export async function getTransactionsForUser(userId: string): Promise<Transaction[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<TransactionRow>('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC', [userId])
    return result.rows.map(row => ({
      id: row.id,
      type: row.type as Transaction['type'],
      status: row.status as Transaction['status'],
      amount: Number(row.amount),
      fee: Number(row.fee),
      description: row.description,
      reference: row.reference,
      recipient: row.recipient ?? undefined,
      narration: row.narration ?? undefined,
      createdAt: row.created_at,
      icon: row.icon ?? undefined,
      metadata: parseJson(row.metadata, undefined),
    }))
  }
  const rows = getDb()
    .prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as TransactionRow[]

  return rows.map((row): Transaction => ({
    id: row.id,
    type: row.type,
    status: row.status,
    amount: Number(row.amount),
    fee: Number(row.fee),
    description: row.description,
    reference: row.reference,
    recipient: row.recipient ?? undefined,
    narration: row.narration ?? undefined,
    createdAt: row.created_at,
    icon: row.icon ?? undefined,
    metadata: parseJson(row.metadata, undefined as Transaction['metadata']),
  }))
}

export async function getTransactionById(userId: string, transactionId: string): Promise<Transaction | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<TransactionRow>('SELECT * FROM transactions WHERE id = ? AND user_id = ? LIMIT 1', [transactionId, userId])
    const row = result.rows[0]
    if (!row) return null
    return {
      id: row.id, type: row.type as Transaction['type'], status: row.status as Transaction['status'], amount: Number(row.amount), fee: Number(row.fee),
      description: row.description, reference: row.reference, recipient: row.recipient ?? undefined, narration: row.narration ?? undefined,
      createdAt: row.created_at, icon: row.icon ?? undefined, metadata: parseJson(row.metadata, undefined),
    }
  }
  const row = getDb()
    .prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ? LIMIT 1')
    .get(transactionId, userId) as TransactionRow | undefined

  if (!row) return null

  return {
    id: row.id,
    type: row.type,
    status: row.status,
    amount: Number(row.amount),
    fee: Number(row.fee),
    description: row.description,
    reference: row.reference,
    recipient: row.recipient ?? undefined,
    narration: row.narration ?? undefined,
    createdAt: row.created_at,
    icon: row.icon ?? undefined,
    metadata: parseJson(row.metadata, undefined as Transaction['metadata']),
  }
}

export async function getAnyTransactionById(transactionId: string): Promise<{ userId: string; transaction: Transaction } | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<TransactionRow>('SELECT * FROM transactions WHERE id = ? LIMIT 1', [transactionId])
    const row = result.rows[0]
    return row ? { userId: row.user_id, transaction: mapTransactionRow(row) } : null
  }
  const row = getDb()
    .prepare('SELECT * FROM transactions WHERE id = ? LIMIT 1')
    .get(transactionId) as TransactionRow | undefined

  if (!row) return null

  return {
    userId: row.user_id,
    transaction: {
      id: row.id,
      type: row.type,
      status: row.status,
      amount: Number(row.amount),
      fee: Number(row.fee),
      description: row.description,
      reference: row.reference,
      recipient: row.recipient ?? undefined,
      narration: row.narration ?? undefined,
      createdAt: row.created_at,
      icon: row.icon ?? undefined,
      metadata: parseJson(row.metadata, undefined as Transaction['metadata']),
    },
  }
}

export async function getTransactionByReference(reference: string): Promise<{ userId: string; transaction: Transaction } | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<TransactionRow>('SELECT * FROM transactions WHERE reference = ? LIMIT 1', [reference])
    const row = result.rows[0]
    return row ? { userId: row.user_id, transaction: mapTransactionRow(row) } : null
  }
  const row = getDb()
    .prepare('SELECT * FROM transactions WHERE reference = ? LIMIT 1')
    .get(reference) as TransactionRow | undefined

  if (!row) return null

  return {
    userId: row.user_id,
    transaction: {
      id: row.id,
      type: row.type,
      status: row.status,
      amount: Number(row.amount),
      fee: Number(row.fee),
      description: row.description,
      reference: row.reference,
      recipient: row.recipient ?? undefined,
      narration: row.narration ?? undefined,
      createdAt: row.created_at,
      icon: row.icon ?? undefined,
      metadata: parseJson(row.metadata, undefined as Transaction['metadata']),
    },
  }
}

export async function createStandaloneTransaction(userId: string, transaction: Transaction): Promise<Transaction> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres(`INSERT INTO transactions (id, user_id, type, status, amount, fee, description, reference, recipient, narration, created_at, icon, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [transaction.id, userId, transaction.type, transaction.status, transaction.amount, transaction.fee, transaction.description, transaction.reference, transaction.recipient ?? null, transaction.narration ?? null, transaction.createdAt, transaction.icon ?? null, transaction.metadata ? JSON.stringify(transaction.metadata) : null])
    const inserted = await getTransactionById(userId, transaction.id)
    if (!inserted) throw new Error('Unable to persist transaction.')
    await maybeApplyFirstSuccessfulTransactionRewards(userId, inserted)
    return inserted
  }
  const db = getDb()
  db.prepare(`
    INSERT INTO transactions (
      id, user_id, type, status, amount, fee, description, reference, recipient, narration, created_at, icon, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    transaction.id,
    userId,
    transaction.type,
    transaction.status,
    transaction.amount,
    transaction.fee,
    transaction.description,
    transaction.reference,
    transaction.recipient ?? null,
    transaction.narration ?? null,
    transaction.createdAt,
    transaction.icon ?? null,
    transaction.metadata ? JSON.stringify(transaction.metadata) : null
  )

  const inserted = await getTransactionById(userId, transaction.id)
  if (!inserted) {
    throw new Error('Unable to persist transaction.')
  }
  await maybeApplyFirstSuccessfulTransactionRewards(userId, inserted)
  return inserted
}

export async function updateTransactionStatus(userId: string, transactionId: string, status: Transaction['status']) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE transactions SET status = ? WHERE id = ? AND user_id = ?', [status, transactionId, userId])
    const updated = await getTransactionById(userId, transactionId)
    if (updated) await maybeApplyFirstSuccessfulTransactionRewards(userId, updated)
    return updated
  }
  getDb().prepare('UPDATE transactions SET status = ? WHERE id = ? AND user_id = ?').run(status, transactionId, userId)
  const updated = await getTransactionById(userId, transactionId)
  if (updated) {
    await maybeApplyFirstSuccessfulTransactionRewards(userId, updated)
  }
  return updated
}

export async function updatePendingTransactionMetadata(userId: string, transactionId: string, metadata: Record<string, unknown>) {
  await ensureDbReady()
  const serialized = JSON.stringify(metadata)
  if (isPostgresEnabled()) {
    await queryPostgres("UPDATE transactions SET metadata = ? WHERE id = ? AND user_id = ? AND status = 'pending'", [serialized, transactionId, userId])
  } else {
    getDb().prepare("UPDATE transactions SET metadata = ? WHERE id = ? AND user_id = ? AND status = 'pending'").run(serialized, transactionId, userId)
  }
  return getTransactionById(userId, transactionId)
}

export async function listRecentTransactions(limit = 40): Promise<Array<{ userId: string; transaction: Transaction }>> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<TransactionRow>('SELECT * FROM transactions ORDER BY created_at DESC LIMIT ?', [limit])
    return result.rows.map(row => ({ userId: row.user_id, transaction: mapTransactionRow(row) }))
  }
  const rows = getDb()
    .prepare('SELECT * FROM transactions ORDER BY created_at DESC LIMIT ?')
    .all(limit) as TransactionRow[]

  return rows.map(row => ({
    userId: row.user_id,
    transaction: mapTransactionRow(row),
  }))
}

export type OwnerFinanceEntry = {
  id: string
  direction: 'income' | 'expense'
  category: string
  amountNgn: number
  description: string
  counterparty: string | null
  reference: string | null
  occurredAt: string
  createdAt: string
}

type OwnerFinanceEntryRow = {
  id: string
  direction: 'income' | 'expense'
  category: string
  amount_ngn: number | string
  description: string
  counterparty: string | null
  reference: string | null
  occurred_at: string
  created_at: string
}

function mapOwnerFinanceEntry(row: OwnerFinanceEntryRow): OwnerFinanceEntry {
  return {
    id: row.id,
    direction: row.direction,
    category: row.category,
    amountNgn: Number(row.amount_ngn),
    description: row.description,
    counterparty: row.counterparty,
    reference: row.reference,
    occurredAt: row.occurred_at,
    createdAt: row.created_at,
  }
}

export async function listOwnerFinanceEntries(from: string, toExclusive: string, limit = 200) {
  await ensureDbReady()
  const sql = `SELECT id, direction, category, amount_ngn, description, counterparty, reference, occurred_at, created_at
    FROM owner_finance_entries WHERE voided_at IS NULL AND occurred_at >= ? AND occurred_at < ?
    ORDER BY occurred_at DESC LIMIT ?`
  if (isPostgresEnabled()) {
    return (await queryPostgres<OwnerFinanceEntryRow>(sql, [from, toExclusive, limit])).rows.map(mapOwnerFinanceEntry)
  }
  return (getDb().prepare(sql).all(from, toExclusive, limit) as OwnerFinanceEntryRow[]).map(mapOwnerFinanceEntry)
}

export async function listPurchaseTransactions(from: string, toExclusive: string, limit = 1000) {
  await ensureDbReady()
  const boundedLimit = Math.max(1, Math.min(5000, limit))
  const sql = `SELECT * FROM transactions
    WHERE created_at >= ? AND created_at < ?
      AND type IN ('crypto_buy', 'crypto_sell', 'airtime', 'data', 'electric', 'cable', 'education', 'gas', 'insurance', 'water')
    ORDER BY created_at DESC LIMIT ?`
  if (isPostgresEnabled()) {
    return (await queryPostgres<TransactionRow>(sql, [from, toExclusive, boundedLimit])).rows.map(row => ({ userId: row.user_id, transaction: mapTransactionRow(row) }))
  }
  return (getDb().prepare(sql).all(from, toExclusive, boundedLimit) as TransactionRow[]).map(row => ({ userId: row.user_id, transaction: mapTransactionRow(row) }))
}

export async function summarizeOwnerFinance(from: string, toExclusive: string) {
  await ensureDbReady()
  const entriesQuery = `SELECT direction, COALESCE(SUM(amount_ngn), 0) AS total, COUNT(*) AS count
    FROM owner_finance_entries WHERE voided_at IS NULL AND occurred_at >= ? AND occurred_at < ? GROUP BY direction`
  const feesQuery = `SELECT
      COALESCE(SUM(CASE WHEN type <> 'crypto_buy' THEN fee ELSE 0 END), 0) AS customer_fees,
      COALESCE(SUM(CASE WHEN type = 'crypto_buy' THEN fee ELSE 0 END), 0) AS crypto_fee_recovery,
      COUNT(*) AS successful_transactions
    FROM transactions WHERE status = 'success' AND created_at >= ? AND created_at < ?`
  const [entries, fees] = isPostgresEnabled()
    ? await Promise.all([
        queryPostgres<{ direction: string; total: number | string; count: number | string }>(entriesQuery, [from, toExclusive]),
        queryPostgres<{ customer_fees: number | string; crypto_fee_recovery: number | string; successful_transactions: number | string }>(feesQuery, [from, toExclusive]),
      ])
    : [
        { rows: getDb().prepare(entriesQuery).all(from, toExclusive) as Array<{ direction: string; total: number | string; count: number | string }> },
        { rows: getDb().prepare(feesQuery).all(from, toExclusive) as Array<{ customer_fees: number | string; crypto_fee_recovery: number | string; successful_transactions: number | string }> },
      ]
  const totals = { income: 0, expense: 0, incomeCount: 0, expenseCount: 0 }
  for (const row of entries.rows) {
    if (row.direction === 'income') { totals.income = Number(row.total); totals.incomeCount = Number(row.count) }
    if (row.direction === 'expense') { totals.expense = Number(row.total); totals.expenseCount = Number(row.count) }
  }
  const fee = fees.rows[0]
  return {
    ...totals,
    recordedNet: totals.income - totals.expense,
    customerFees: Number(fee?.customer_fees ?? 0),
    cryptoFeeRecovery: Number(fee?.crypto_fee_recovery ?? 0),
    successfulTransactions: Number(fee?.successful_transactions ?? 0),
  }
}

export async function createOwnerFinanceEntry(input: {
  direction: 'income' | 'expense'
  category: string
  amountNgn: number
  description: string
  counterparty?: string
  reference?: string
  occurredAt: string
  recordedBy: string
}) {
  await ensureDbReady()
  const id = `fin_${randomBytes(9).toString('hex')}`
  const createdAt = new Date().toISOString()
  const sql = `INSERT INTO owner_finance_entries
    (id, direction, category, amount_ngn, description, counterparty, reference, occurred_at, recorded_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  const values = [id, input.direction, input.category, input.amountNgn, input.description, input.counterparty ?? null, input.reference ?? null, input.occurredAt, input.recordedBy, createdAt]
  if (isPostgresEnabled()) await queryPostgres(sql, values)
  else getDb().prepare(sql).run(...values)
  return id
}

export async function voidOwnerFinanceEntry(id: string, voidedBy: string, reason: string) {
  await ensureDbReady()
  const now = new Date().toISOString()
  const sql = `UPDATE owner_finance_entries SET voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ? AND voided_at IS NULL`
  if (isPostgresEnabled()) return (await queryPostgres(sql + ' RETURNING id', [now, voidedBy, reason, id])).rowCount === 1
  return getDb().prepare(sql).run(now, voidedBy, reason, id).changes === 1
}

export async function listTransactionsByStatuses(
  statuses: Transaction['status'][],
  limit = 100,
): Promise<Array<{ userId: string; transaction: Transaction }>> {
  await ensureDbReady()
  const unique = [...new Set(statuses)]
  if (unique.length === 0) return []
  const placeholders = unique.map(() => '?').join(', ')
  const sql = `SELECT * FROM transactions WHERE status IN (${placeholders}) ORDER BY created_at DESC LIMIT ?`
  if (isPostgresEnabled()) {
    const result = await queryPostgres<TransactionRow>(sql, [...unique, limit])
    return result.rows.map(row => ({ userId: row.user_id, transaction: mapTransactionRow(row) }))
  }
  const rows = getDb().prepare(sql).all(...unique, limit) as TransactionRow[]
  return rows.map(row => ({ userId: row.user_id, transaction: mapTransactionRow(row) }))
}

export async function listPendingBillTransactions(limit = 50, userId?: string): Promise<Array<{ userId: string; transaction: Transaction }>> {
  await ensureDbReady()
  const resultLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 50
  // Fetch extra rows so the provider-specific status syncers can select their own pending items.
  // Keep the bill-type filter identical for PostgreSQL and SQLite.
  const queryLimit = Math.min(resultLimit * 5, 250)
  const userClause = userId ? 'AND user_id = ?' : ''
  const params = userId ? [userId, queryLimit] : [queryLimit]
  let rows: TransactionRow[]
  if (isPostgresEnabled()) {
    const result = await queryPostgres<TransactionRow>(`
      SELECT * FROM transactions WHERE status = 'pending'
      AND type IN ('airtime', 'data', 'electric', 'cable', 'education', 'gas', 'insurance', 'water')
      ${userClause}
      ORDER BY created_at DESC LIMIT ?
    `, params)
    rows = result.rows
  } else {
    rows = getDb()
      .prepare(`
        SELECT * FROM transactions
        WHERE status = 'pending'
          AND type IN ('airtime', 'data', 'electric', 'cable', 'education', 'gas', 'insurance', 'water')
          ${userClause}
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(...params) as TransactionRow[]
  }

  return rows
    .map(row => ({
      userId: row.user_id,
      transaction: mapTransactionRow(row),
    }))
    .filter(item => item.transaction.metadata?.settlementKind === 'provider_bill')
    .slice(0, resultLimit)
}

export async function getLedgerEntriesForTransaction(userId: string, transactionId: string): Promise<LedgerEntry[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<LedgerEntryRow>('SELECT * FROM ledger_entries WHERE user_id = ? AND transaction_id = ? ORDER BY created_at ASC', [userId, transactionId])
    return result.rows.map(mapLedgerEntryRow)
  }
  const rows = getDb()
    .prepare('SELECT * FROM ledger_entries WHERE user_id = ? AND transaction_id = ? ORDER BY created_at ASC')
    .all(userId, transactionId) as LedgerEntryRow[]
  return rows.map(mapLedgerEntryRow)
}

export type LedgerEntryBalanceSnapshot = {
  entry: LedgerEntry
  balanceBefore: number
  balanceAfter: number
}

/** Return historical account balances around each posting for selected transactions. */
export async function getLedgerEntryBalanceSnapshots(
  transactions: Array<{ userId: string; transactionId: string }>,
): Promise<LedgerEntryBalanceSnapshot[]> {
  const targets = transactions.filter(item => item.userId && item.transactionId)
  const userIds = [...new Set(targets.map(item => item.userId))]
  const transactionIds = [...new Set(targets.map(item => item.transactionId))]
  if (!userIds.length || !transactionIds.length) return []
  await ensureDbReady()

  const userPlaceholders = userIds.map(() => '?').join(', ')
  const transactionPlaceholders = transactionIds.map(() => '?').join(', ')
  const sql = `
    WITH running AS (
      SELECT ledger_entries.*,
        COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END) OVER (
          PARTITION BY user_id, asset, account
          ORDER BY created_at ASC, id ASC
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ), 0) AS balance_before
      FROM ledger_entries
      WHERE user_id IN (${userPlaceholders})
    )
    SELECT *, balance_before,
      balance_before + CASE WHEN direction = 'credit' THEN amount ELSE -amount END AS balance_after
    FROM running
    WHERE transaction_id IN (${transactionPlaceholders})
    ORDER BY user_id ASC, created_at ASC, id ASC
  `
  const params = [...userIds, ...transactionIds]
  const rows = isPostgresEnabled()
    ? (await queryPostgres<LedgerEntryRow & { balance_before: number | string; balance_after: number | string }>(sql, params)).rows
    : getDb().prepare(sql).all(...params) as Array<LedgerEntryRow & { balance_before: number | string; balance_after: number | string }>

  return rows.map(row => ({
    entry: mapLedgerEntryRow(row),
    balanceBefore: Number(row.balance_before),
    balanceAfter: Number(row.balance_after),
  }))
}

export async function listLedgerEntries(limit = 100): Promise<LedgerEntry[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) return (await queryPostgres<LedgerEntryRow>('SELECT * FROM ledger_entries ORDER BY created_at DESC LIMIT ?', [limit])).rows.map(mapLedgerEntryRow)
  const rows = getDb()
    .prepare('SELECT * FROM ledger_entries ORDER BY created_at DESC LIMIT ?')
    .all(limit) as LedgerEntryRow[]
  return rows.map(mapLedgerEntryRow)
}

async function maybeApplyRewardRulesForEvent(input: {
  event: RewardRule['triggerEvent']
  sourceUserId: string
  transaction?: Transaction
}) {
  await ensureDbReady()
  const sourceUser = isPostgresEnabled()
    ? (await queryPostgres<UserRow>('SELECT * FROM users WHERE id = ? LIMIT 1', [input.sourceUserId])).rows[0]
    : getDb().prepare('SELECT * FROM users WHERE id = ? LIMIT 1').get(input.sourceUserId) as UserRow | undefined
  if (!sourceUser) return

  const ruleRows = isPostgresEnabled()
    ? (await queryPostgres<RewardRuleRow>('SELECT * FROM reward_rules WHERE is_active = ? AND trigger_event = ? ORDER BY created_at ASC, id ASC', [true, input.event])).rows
    : getDb().prepare('SELECT * FROM reward_rules WHERE is_active = 1 AND trigger_event = ? ORDER BY created_at ASC, id ASC').all(input.event) as RewardRuleRow[]

  for (const initialRow of ruleRows) {
    const initialRule = mapRewardRuleRow(initialRow)
    if (initialRule.requiresReferral && !sourceUser.referredByUserId) continue
    if (input.event === 'first_successful_transaction') {
      if (!input.transaction || !isReferralRewardEligibleTransaction(input.transaction)) continue
      if (initialRule.allowedTransactionTypes?.length && !initialRule.allowedTransactionTypes.includes(input.transaction.type)) continue
      if (initialRule.excludedTransactionTypes?.length && initialRule.excludedTransactionTypes.includes(input.transaction.type)) continue
    }

    const beneficiaryUserId = initialRule.audience === 'inviter' ? sourceUser.referredByUserId : sourceUser.id
    if (!beneficiaryUserId) continue
    const beneficiary = isPostgresEnabled()
      ? (await queryPostgres<UserRow>('SELECT * FROM users WHERE id = ? LIMIT 1', [beneficiaryUserId])).rows[0]
      : getDb().prepare('SELECT * FROM users WHERE id = ? LIMIT 1').get(beneficiaryUserId) as UserRow | undefined
    if (!beneficiary) continue

    const claimId = `reward_claim_${randomBytes(8).toString('hex')}`
    const now = new Date().toISOString()
    const { start: dayStart, end: dayEnd } = getNigeriaRewardDayRange(new Date(now))

    const createRewardTransaction = (rule: RewardRule): Transaction => ({
      id: `tx_${randomBytes(6).toString('hex')}`,
      type: rule.kind === 'referral' ? 'referral_bonus' : 'reward_bonus',
      status: 'success',
      amount: rule.amountNgn,
      fee: 0,
      description: rule.kind === 'referral' ? `${rule.name} — ${sourceUser.name}` : rule.name,
      reference: generateRef(),
      createdAt: now,
      icon: rule.kind === 'referral' ? '₦' : '🎁',
      metadata: {
        rewardRuleId: rule.id,
        rewardRuleName: rule.name,
        rewardEvent: rule.triggerEvent,
        sourceUserId: sourceUser.id,
        sourceReferralCode: sourceUser.referredByReferralCode ?? '',
        triggerTransactionId: input.transaction?.id,
        role: rule.audience,
        referredUserId: rule.audience === 'inviter' ? sourceUser.id : undefined,
      },
    })

    let outcome: { status: 'duplicate' | 'inactive' | 'pending' | 'capped' | 'paid'; rule?: RewardRule; transaction?: Transaction; requestId?: string; reason?: string }
    if (isPostgresEnabled()) {
      outcome = await withPostgresTransaction(async client => {
        // Serializing by rule also makes the payout-cap check and credit one atomic decision.
        const lockedRuleResult = await queryPostgresClient<RewardRuleRow>(client, 'SELECT * FROM reward_rules WHERE id = ? LIMIT 1 FOR UPDATE', [initialRule.id])
        const lockedRuleRow = lockedRuleResult.rows[0]
        if (!lockedRuleRow) return { status: 'inactive' as const }
        const rule = mapRewardRuleRow(lockedRuleRow)
        if (!rule.isActive || rule.triggerEvent !== input.event) return { status: 'inactive' as const }
        if (rule.requiresReferral && !sourceUser.referredByUserId) return { status: 'inactive' as const }
        if (input.event === 'first_successful_transaction' && input.transaction) {
          if (rule.allowedTransactionTypes?.length && !rule.allowedTransactionTypes.includes(input.transaction.type)) return { status: 'inactive' as const }
          if (rule.excludedTransactionTypes?.length && rule.excludedTransactionTypes.includes(input.transaction.type)) return { status: 'inactive' as const }
        }

        const insertedClaim = await queryPostgresClient<{ id: string }>(client, `
          INSERT INTO reward_award_claims (
            id, reward_rule_id, source_user_id, beneficiary_user_id, trigger_event,
            trigger_transaction_id, reward_type, amount_ngn, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
          ON CONFLICT (reward_rule_id, source_user_id) DO NOTHING
          RETURNING id
        `, [claimId, rule.id, sourceUser.id, beneficiary.id, input.event, input.transaction?.id ?? null,
          rule.kind === 'referral' ? 'referral_bonus' : 'reward_bonus', rule.amountNgn, now, now])
        if (!insertedClaim.rows[0]) return { status: 'duplicate' as const }

        if (Number.isFinite(rule.dailyPayoutCapNgn) && (rule.dailyPayoutCapNgn ?? 0) > 0) {
          const paidResult = await queryPostgresClient<{ total: string }>(client, `
            SELECT COALESCE(SUM(amount_ngn), 0) AS total
            FROM reward_award_claims
            WHERE reward_rule_id = ? AND status = 'paid' AND paid_at >= ? AND paid_at < ?
          `, [rule.id, dayStart, dayEnd])
          const paidToday = Number(paidResult.rows[0]?.total ?? 0)
          if (paidToday + rule.amountNgn > (rule.dailyPayoutCapNgn ?? 0)) {
            const requestId = `reward_req_${randomBytes(6).toString('hex')}`
            const reason = `Daily payout cap reached at ₦${(rule.dailyPayoutCapNgn ?? 0).toLocaleString('en-NG')}.`
            await queryPostgresClient(client, `
              INSERT INTO reward_award_requests (
                id, reward_rule_id, reward_rule_name, reward_kind, reward_type, trigger_event, audience,
                beneficiary_user_id, source_user_id, trigger_transaction_id, amount_ngn, status,
                status_reason, reviewed_at, reviewed_by_user_id, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?, NULL, ?, ?)
            `, [requestId, rule.id, rule.name, rule.kind, rule.kind === 'referral' ? 'referral_bonus' : 'reward_bonus',
              rule.triggerEvent, rule.audience, beneficiary.id, sourceUser.id, input.transaction?.id ?? null,
              rule.amountNgn, reason, now, now, now])
            await queryPostgresClient(client, `
              UPDATE reward_award_claims SET status = 'capped', reward_request_id = ?, status_reason = ?, updated_at = ? WHERE id = ?
            `, [requestId, reason, now, claimId])
            return { status: 'capped' as const, rule, requestId, reason }
          }
        }

        const requiresReview = rule.manualApprovalRequired
          || input.event === 'user_signup'
          || sourceUser.kycStatus !== 'verified'
        if (requiresReview) {
          const requestId = `reward_req_${randomBytes(6).toString('hex')}`
          await queryPostgresClient(client, `
            INSERT INTO reward_award_requests (
              id, reward_rule_id, reward_rule_name, reward_kind, reward_type, trigger_event, audience,
              beneficiary_user_id, source_user_id, trigger_transaction_id, amount_ngn, status,
              status_reason, reviewed_at, reviewed_by_user_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'Waiting for admin approval.', NULL, NULL, ?, ?)
          `, [requestId, rule.id, rule.name, rule.kind, rule.kind === 'referral' ? 'referral_bonus' : 'reward_bonus',
            rule.triggerEvent, rule.audience, beneficiary.id, sourceUser.id, input.transaction?.id ?? null,
            rule.amountNgn, now, now])
          await queryPostgresClient(client, 'UPDATE reward_award_claims SET status = \'pending\', reward_request_id = ?, status_reason = ?, updated_at = ? WHERE id = ?', [requestId, 'Waiting for admin approval.', now, claimId])
          return { status: 'pending' as const, rule, requestId }
        }

        const rewardTransaction = createRewardTransaction(rule)
        await applyRewardCreditPostgresClient(client, beneficiary.id, rule.amountNgn, rewardTransaction)
        await queryPostgresClient(client, `
          UPDATE reward_award_claims
          SET status = 'paid', reward_transaction_id = ?, paid_at = ?, updated_at = ?
          WHERE id = ?
        `, [rewardTransaction.id, now, now, claimId])
        return { status: 'paid' as const, rule, transaction: rewardTransaction }
      })
    } else {
      const db = getDb()
      db.exec('BEGIN IMMEDIATE')
      try {
        const lockedRuleRow = db.prepare('SELECT * FROM reward_rules WHERE id = ? LIMIT 1').get(initialRule.id) as RewardRuleRow | undefined
        if (!lockedRuleRow) {
          db.exec('COMMIT')
          outcome = { status: 'inactive' }
        } else {
          const rule = mapRewardRuleRow(lockedRuleRow)
          if (!rule.isActive || rule.triggerEvent !== input.event) {
            db.exec('COMMIT')
            outcome = { status: 'inactive' }
          } else {
            const claimResult = db.prepare(`
              INSERT OR IGNORE INTO reward_award_claims (
                id, reward_rule_id, source_user_id, beneficiary_user_id, trigger_event,
                trigger_transaction_id, reward_type, amount_ngn, status, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
            `).run(claimId, rule.id, sourceUser.id, beneficiary.id, input.event, input.transaction?.id ?? null,
              rule.kind === 'referral' ? 'referral_bonus' : 'reward_bonus', rule.amountNgn, now, now)
            if (!claimResult.changes) {
              db.exec('COMMIT')
              outcome = { status: 'duplicate' }
            } else if (Number.isFinite(rule.dailyPayoutCapNgn) && (rule.dailyPayoutCapNgn ?? 0) > 0) {
              const paidRow = db.prepare(`
                SELECT COALESCE(SUM(amount_ngn), 0) AS total
                FROM reward_award_claims
                WHERE reward_rule_id = ? AND status = 'paid' AND paid_at >= ? AND paid_at < ?
              `).get(rule.id, dayStart, dayEnd) as { total?: number } | undefined
              const paidToday = Number(paidRow?.total ?? 0)
              if (paidToday + rule.amountNgn > (rule.dailyPayoutCapNgn ?? 0)) {
                const requestId = `reward_req_${randomBytes(6).toString('hex')}`
                const reason = `Daily payout cap reached at ₦${(rule.dailyPayoutCapNgn ?? 0).toLocaleString('en-NG')}.`
                db.prepare(`
                  INSERT INTO reward_award_requests (
                    id, reward_rule_id, reward_rule_name, reward_kind, reward_type, trigger_event, audience,
                    beneficiary_user_id, source_user_id, trigger_transaction_id, amount_ngn, status,
                    status_reason, reviewed_at, reviewed_by_user_id, created_at, updated_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?, NULL, ?, ?)
                `).run(requestId, rule.id, rule.name, rule.kind, rule.kind === 'referral' ? 'referral_bonus' : 'reward_bonus',
                  rule.triggerEvent, rule.audience, beneficiary.id, sourceUser.id, input.transaction?.id ?? null,
                  rule.amountNgn, reason, now, now, now)
                db.prepare("UPDATE reward_award_claims SET status = 'capped', reward_request_id = ?, status_reason = ?, updated_at = ? WHERE id = ?")
                  .run(requestId, reason, now, claimId)
                db.exec('COMMIT')
                outcome = { status: 'capped', rule, requestId, reason }
              } else {
                outcome = await processNonCappedSqliteReward(db, {
                  ...rule,
                  manualApprovalRequired: rule.manualApprovalRequired || input.event === 'user_signup' || sourceUser.kycStatus !== 'verified',
                }, claimId, sourceUser, beneficiary, input, now, createRewardTransaction)
              }
            } else {
              outcome = await processNonCappedSqliteReward(db, {
                ...rule,
                manualApprovalRequired: rule.manualApprovalRequired || input.event === 'user_signup' || sourceUser.kycStatus !== 'verified',
              }, claimId, sourceUser, beneficiary, input, now, createRewardTransaction)
            }
          }
        }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }

    if (outcome.status === 'paid' && outcome.rule && outcome.transaction) {
      await recordRewardPayoutSideEffects({ beneficiaryUserId: beneficiary.id, sourceUserId: sourceUser.id, rule: outcome.rule, transaction: outcome.transaction })
    } else if (outcome.status === 'pending' || outcome.status === 'capped') {
      try {
        await insertAuditLog({
          userId: beneficiary.id,
          actorUserId: sourceUser.id,
          action: outcome.status === 'pending' ? 'reward.rule_pending_manual' : 'reward.rule_rejected_cap',
          entityType: 'reward_award_request',
          entityId: outcome.requestId ?? claimId,
          metadata: { rewardRuleId: outcome.rule?.id ?? initialRule.id, sourceUserId: sourceUser.id, amount: outcome.rule?.amountNgn ?? initialRule.amountNgn, reason: outcome.reason },
        })
      } catch (error) {
        console.error('[rewards] request audit write failed', error)
      }
    }
  }
}

async function processNonCappedSqliteReward(
  db: DatabaseSync,
  rule: RewardRule,
  claimId: string,
  sourceUser: UserRow,
  beneficiary: UserRow,
  input: { event: RewardRule['triggerEvent']; sourceUserId: string; transaction?: Transaction },
  now: string,
  createRewardTransaction: (rule: RewardRule) => Transaction,
): Promise<{ status: 'pending' | 'paid'; rule: RewardRule; transaction?: Transaction; requestId?: string }> {
  if (rule.manualApprovalRequired) {
    const requestId = `reward_req_${randomBytes(6).toString('hex')}`
    db.prepare(`
      INSERT INTO reward_award_requests (
        id, reward_rule_id, reward_rule_name, reward_kind, reward_type, trigger_event, audience,
        beneficiary_user_id, source_user_id, trigger_transaction_id, amount_ngn, status,
        status_reason, reviewed_at, reviewed_by_user_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'Waiting for admin approval.', NULL, NULL, ?, ?)
    `).run(requestId, rule.id, rule.name, rule.kind, rule.kind === 'referral' ? 'referral_bonus' : 'reward_bonus',
      rule.triggerEvent, rule.audience, beneficiary.id, sourceUser.id, input.transaction?.id ?? null,
      rule.amountNgn, now, now)
    db.prepare("UPDATE reward_award_claims SET status = 'pending', reward_request_id = ?, status_reason = ?, updated_at = ? WHERE id = ?")
      .run(requestId, 'Waiting for admin approval.', now, claimId)
    db.exec('COMMIT')
    return { status: 'pending', rule, requestId }
  }

  const rewardTransaction = createRewardTransaction(rule)
  applyRewardCreditSqliteTransaction(db, beneficiary.id, rule.amountNgn, rewardTransaction)
  db.prepare(`
    UPDATE reward_award_claims
    SET status = 'paid', reward_transaction_id = ?, paid_at = ?, updated_at = ?
    WHERE id = ?
  `).run(rewardTransaction.id, now, now, claimId)
  db.exec('COMMIT')
  return { status: 'paid', rule, transaction: rewardTransaction }
}
async function maybeApplySignupRewardsForUser(userId: string) {
  await maybeApplyRewardRulesForEvent({
    event: 'user_signup',
    sourceUserId: userId,
  })
}

async function maybeApplyFirstSuccessfulTransactionRewards(userId: string, transaction: Transaction) {
  if (!isReferralRewardEligibleTransaction(transaction)) return

  await ensureDbReady()
  const firstQualifyingTransaction = isPostgresEnabled()
    ? (await queryPostgres<{ id: string }>(`
        SELECT id
        FROM transactions
        WHERE user_id = ?
          AND status = 'success'
          AND type IN ('airtime', 'data', 'electric', 'cable', 'education', 'gas', 'insurance', 'water', 'crypto_buy')
          AND amount >= ?
        ORDER BY created_at ASC, id ASC
        LIMIT 1
      `, [userId, MIN_REWARD_QUALIFYING_SPEND_NGN])).rows[0]
    : getDb()
      .prepare(`
        SELECT id
        FROM transactions
        WHERE user_id = ?
          AND status = 'success'
          AND type IN ('airtime', 'data', 'electric', 'cable', 'education', 'gas', 'insurance', 'water', 'crypto_buy')
          AND amount >= ?
        ORDER BY datetime(created_at) ASC, id ASC
        LIMIT 1
      `)
      .get(userId, MIN_REWARD_QUALIFYING_SPEND_NGN) as { id?: string } | undefined

  if (firstQualifyingTransaction?.id !== transaction.id) return

  await maybeApplyRewardRulesForEvent({
    event: 'first_successful_transaction',
    sourceUserId: userId,
    transaction,
  })
}

function getNigeriaRewardDayRange(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const value = (type: string) => Number(parts.find(part => part.type === type)?.value)
  const start = new Date(Date.UTC(value('year'), value('month') - 1, value('day')) - 60 * 60 * 1000)
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000)
  return { start: start.toISOString(), end: end.toISOString() }
}

async function applyRewardCreditPostgresClient(
  client: PoolClient,
  userId: string,
  amountNgn: number,
  transaction: Transaction,
) {
  const walletResult = await queryPostgresClient<WalletRow>(client, 'SELECT * FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE', [userId])
  const walletRow = walletResult.rows[0]
  if (!walletRow) throw new Error('Reward beneficiary wallet not found.')

  const balanceResult = await queryPostgresClient<{ asset: string; account: 'available' | 'locked'; balance: number }>(client, `
    SELECT COALESCE(asset, 'NGN') AS asset, account,
      COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS balance
    FROM ledger_entries WHERE user_id = ? GROUP BY asset, account
  `, [userId])
  const balances = emptyAssetBalances()
  for (const row of balanceResult.rows) {
    const asset: AssetBalanceKey = row.asset === 'RESERVE' ? 'RESERVE' : 'NGN'
    if (row.account === 'available') balances[asset].available = Number(row.balance)
    if (row.account === 'locked') balances[asset].locked = Number(row.balance)
  }
  balances.NGN.available += amountNgn

  await queryPostgresClient(client, `
    INSERT INTO transactions (id, user_id, type, status, amount, fee, description, reference, recipient, narration, created_at, icon, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    transaction.id, userId, transaction.type, transaction.status, transaction.amount, transaction.fee,
    transaction.description, transaction.reference, transaction.recipient ?? null, transaction.narration ?? null,
    transaction.createdAt, transaction.icon ?? null, transaction.metadata ? JSON.stringify(transaction.metadata) : null,
  ])
  await queryPostgresClient(client, `
    INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at)
    VALUES (?, ?, ?, 'NGN', 'available', 'credit', ?, ?, ?)
  `, [`ledger_${randomBytes(6).toString('hex')}`, userId, transaction.id, amountNgn, transaction.description, transaction.createdAt])
  await queryPostgresClient(client, 'UPDATE wallets SET balance = ? WHERE user_id = ?', [balances.NGN.available, userId])
  return { wallet: buildWalletFromRow(walletRow, balances), transaction }
}

function applyRewardCreditSqliteTransaction(
  db: DatabaseSync,
  userId: string,
  amountNgn: number,
  transaction: Transaction,
) {
  const walletRow = db.prepare('SELECT * FROM wallets WHERE user_id = ? LIMIT 1').get(userId) as WalletRow | undefined
  if (!walletRow) throw new Error('Reward beneficiary wallet not found.')
  const balances = calculateWalletBalances(db, userId)
  balances.NGN.available += amountNgn
  db.prepare(`
    INSERT INTO transactions (
      id, user_id, type, status, amount, fee, description, reference, recipient, narration, created_at, icon, metadata
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    transaction.id, userId, transaction.type, transaction.status, transaction.amount, transaction.fee,
    transaction.description, transaction.reference, transaction.recipient ?? null, transaction.narration ?? null,
    transaction.createdAt, transaction.icon ?? null, transaction.metadata ? JSON.stringify(transaction.metadata) : null,
  )
  db.prepare(`
    INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at)
    VALUES (?, ?, ?, 'NGN', 'available', 'credit', ?, ?, ?)
  `).run(`ledger_${randomBytes(6).toString('hex')}`, userId, transaction.id, amountNgn, transaction.description, transaction.createdAt)
  syncWalletSnapshot(db, userId, balances)
  return { wallet: buildWalletFromRow(walletRow, balances), transaction }
}

async function recordRewardPayoutSideEffects(input: {
  beneficiaryUserId: string
  sourceUserId: string
  rule: RewardRule
  transaction: Transaction
}) {
  const effects = [
    insertNotification(createNotification({
      userId: input.beneficiaryUserId,
      title: `${input.rule.name} paid`,
      message: `You earned ₦${input.rule.amountNgn.toLocaleString('en-NG')} from the "${input.rule.name}" reward rule.`,
      type: 'success',
    })),
    insertAuditLog({
      userId: input.beneficiaryUserId,
      actorUserId: input.sourceUserId,
      action: 'reward.rule_applied',
      entityType: 'transaction',
      entityId: input.transaction.id,
      metadata: {
        rewardRuleId: input.rule.id,
        rewardRuleName: input.rule.name,
        rewardEvent: input.rule.triggerEvent,
        sourceUserId: input.sourceUserId,
        triggerTransactionId: input.transaction.metadata?.triggerTransactionId,
        amount: input.rule.amountNgn,
      },
    }),
  ]
  if (input.rule.audience === 'inviter') {
    effects.push(insertNotification(createNotification({
      userId: input.sourceUserId,
      title: 'Referral reward paid',
      message: `Your qualifying activity earned your inviter ₦${input.rule.amountNgn.toLocaleString('en-NG')}.`,
      type: 'info',
    })) as never)
  }
  const results = await Promise.allSettled(effects)
  for (const result of results) {
    if (result.status === 'rejected') console.error('[rewards] post-payout notification or audit write failed', result.reason)
  }
}

export async function applyWalletMutation(input: WalletMutationInput): Promise<{ wallet: Wallet; transaction: Transaction }> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const asset = input.asset === 'RESERVE' ? 'RESERVE' : 'NGN'
    const balanceDelta = input.balanceDelta ?? 0
    const lockedBalanceDelta = input.lockedBalanceDelta ?? 0
    const result = await withPostgresTransaction(async client => {
      const walletResult = await queryPostgresClient<WalletRow>(client, 'SELECT * FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE', [input.userId])
      const walletRow = walletResult.rows[0]
      if (!walletRow) throw new Error('Wallet not found')

      const balancesResult = await queryPostgresClient<{ asset: string; account: 'available' | 'locked'; balance: number }>(client, `
        SELECT COALESCE(asset, 'NGN') AS asset, account,
          COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS balance
        FROM ledger_entries WHERE user_id = ? GROUP BY asset, account
      `, [input.userId])
      const currentBalances = emptyAssetBalances()
      for (const row of balancesResult.rows) {
        const key: AssetBalanceKey = row.asset === 'RESERVE' ? 'RESERVE' : 'NGN'
        if (row.account === 'available') currentBalances[key].available = Number(row.balance)
        if (row.account === 'locked') currentBalances[key].locked = Number(row.balance)
      }

      if (typeof input.minimumAvailableBalance === 'number' && currentBalances[asset].available < input.minimumAvailableBalance) {
        throw new Error('Insufficient balance')
      }
      const nextBalance = currentBalances[asset].available + balanceDelta
      const nextLockedBalance = currentBalances[asset].locked + lockedBalanceDelta
      if (nextBalance < 0 || nextLockedBalance < 0) throw new Error('Wallet balance cannot go negative')
      const nextBalances: AssetBalanceSummary = {
        ...currentBalances,
        [asset]: { available: nextBalance, locked: nextLockedBalance },
      }

      await queryPostgresClient(client, `
        INSERT INTO transactions (id, user_id, type, status, amount, fee, description, reference, recipient, narration, created_at, icon, metadata)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        input.transaction.id, input.userId, input.transaction.type, input.transaction.status,
        input.transaction.amount, input.transaction.fee, input.transaction.description, input.transaction.reference,
        input.transaction.recipient ?? null, input.transaction.narration ?? null, input.transaction.createdAt,
        input.transaction.icon ?? null, input.transaction.metadata ? JSON.stringify(input.transaction.metadata) : null,
      ])
      const insertLedger = async (account: 'available' | 'locked', delta: number) => {
        if (!delta) return
        await queryPostgresClient(client, `
          INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          `ledger_${randomBytes(6).toString('hex')}`, input.userId, input.transaction.id, asset, account,
          delta > 0 ? 'credit' : 'debit', Math.abs(delta), input.transaction.description, input.transaction.createdAt,
        ])
      }
      await insertLedger('available', balanceDelta)
      await insertLedger('locked', lockedBalanceDelta)
      await queryPostgresClient(client, 'UPDATE wallets SET balance = ?, locked_balance = ? WHERE user_id = ?', [nextBalances.NGN.available, nextBalances.NGN.locked, input.userId])
      return { wallet: buildWalletFromRow(walletRow, nextBalances), transaction: input.transaction }
    })
    await maybeApplyFirstSuccessfulTransactionRewards(input.userId, result.transaction)
    return result
  }
  const db = getDb()
  const asset = input.asset === 'RESERVE' ? 'RESERVE' : 'NGN'
  const balanceDelta = input.balanceDelta ?? 0
  const lockedBalanceDelta = input.lockedBalanceDelta ?? 0

  db.exec('BEGIN')

  try {
    const walletRow = db
      .prepare('SELECT * FROM wallets WHERE user_id = ? LIMIT 1')
      .get(input.userId) as WalletRow | undefined

    if (!walletRow) {
      throw new Error('Wallet not found')
    }

    const currentBalances = calculateWalletBalances(db, input.userId)
    const currentBalance = currentBalances[asset].available
    const currentLockedBalance = currentBalances[asset].locked

    if (typeof input.minimumAvailableBalance === 'number' && currentBalance < input.minimumAvailableBalance) {
      throw new Error('Insufficient balance')
    }

    const nextBalance = currentBalance + balanceDelta
    const nextLockedBalance = currentLockedBalance + lockedBalanceDelta
    const nextBalances: AssetBalanceSummary = {
      ...currentBalances,
      [asset]: {
        available: nextBalance,
        locked: nextLockedBalance,
      },
    }

    if (nextBalance < 0 || nextLockedBalance < 0) {
      throw new Error('Wallet balance cannot go negative')
    }

    db.prepare(`
      INSERT INTO transactions (
        id, user_id, type, status, amount, fee, description, reference, recipient, narration, created_at, icon, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.transaction.id,
      input.userId,
      input.transaction.type,
      input.transaction.status,
      input.transaction.amount,
      input.transaction.fee,
      input.transaction.description,
      input.transaction.reference,
      input.transaction.recipient ?? null,
      input.transaction.narration ?? null,
      input.transaction.createdAt,
      input.transaction.icon ?? null,
      input.transaction.metadata ? JSON.stringify(input.transaction.metadata) : null
    )

    const insertLedgerEntry = db.prepare(`
      INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const now = input.transaction.createdAt

    if (balanceDelta !== 0) {
      insertLedgerEntry.run(
        `ledger_${randomBytes(6).toString('hex')}`,
        input.userId,
        input.transaction.id,
        asset,
        'available',
        balanceDelta > 0 ? 'credit' : 'debit',
        Math.abs(balanceDelta),
        input.transaction.description,
        now
      )
    }

    if (lockedBalanceDelta !== 0) {
      insertLedgerEntry.run(
        `ledger_${randomBytes(6).toString('hex')}`,
        input.userId,
        input.transaction.id,
        asset,
        'locked',
        lockedBalanceDelta > 0 ? 'credit' : 'debit',
        Math.abs(lockedBalanceDelta),
        input.transaction.description,
        now
      )
    }

    syncWalletSnapshot(db, input.userId, nextBalances)

    db.exec('COMMIT')

    const result = {
      wallet: buildWalletFromRow(walletRow, nextBalances),
      transaction: input.transaction,
    }
    await maybeApplyFirstSuccessfulTransactionRewards(input.userId, result.transaction)
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function applyInternalWalletTransfer(input: {
  senderUserId: string
  recipientUserId: string
  amount: number
  senderTransaction: Transaction
  recipientTransaction: Transaction
}): Promise<{ senderWallet: Wallet; recipientWallet: Wallet }> {
  await ensureDbReady()
  if (!Number.isFinite(input.amount) || input.amount <= 0 || input.senderUserId === input.recipientUserId) {
    throw new Error('Invalid internal transfer.')
  }

  if (isPostgresEnabled()) {
    const result = await withPostgresTransaction(async client => {
      // Lock both wallets in a stable order so simultaneous transfers in opposite directions
      // cannot deadlock. The ledger remains the source of truth for available balances.
      const lockedRows = await queryPostgresClient<WalletRow>(client,
        'SELECT * FROM wallets WHERE user_id IN (?, ?) ORDER BY user_id FOR UPDATE',
        [input.senderUserId, input.recipientUserId])
      const walletRows = new Map(lockedRows.rows.map(row => [row.user_id, row]))
      const senderRow = walletRows.get(input.senderUserId)
      const recipientRow = walletRows.get(input.recipientUserId)
      if (!senderRow || !recipientRow) throw new Error('Wallet not found')

      const balancesResult = await queryPostgresClient<{ user_id: string; account: 'available' | 'locked'; balance: number }>(client, `
        SELECT user_id, account,
          COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS balance
        FROM ledger_entries WHERE user_id IN (?, ?) AND COALESCE(asset, 'NGN') = 'NGN'
        GROUP BY user_id, account
      `, [input.senderUserId, input.recipientUserId])
      const current = new Map<string, { available: number; locked: number }>([
        [input.senderUserId, { available: 0, locked: 0 }],
        [input.recipientUserId, { available: 0, locked: 0 }],
      ])
      for (const row of balancesResult.rows) {
        const balances = current.get(row.user_id)
        if (!balances) continue
        if (row.account === 'available') balances.available = Number(row.balance)
        if (row.account === 'locked') balances.locked = Number(row.balance)
      }
      const senderBalances = current.get(input.senderUserId)!
      const recipientBalances = current.get(input.recipientUserId)!
      if (senderBalances.available < input.amount) throw new Error('Insufficient balance')
      const nextSender = { ...senderBalances, available: senderBalances.available - input.amount }
      const nextRecipient = { ...recipientBalances, available: recipientBalances.available + input.amount }

      for (const [userId, transaction] of [
        [input.senderUserId, input.senderTransaction],
        [input.recipientUserId, input.recipientTransaction],
      ] as const) {
        await queryPostgresClient(client, `
          INSERT INTO transactions (id, user_id, type, status, amount, fee, description, reference, recipient, narration, created_at, icon, metadata)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [transaction.id, userId, transaction.type, transaction.status, transaction.amount, transaction.fee,
          transaction.description, transaction.reference, transaction.recipient ?? null, transaction.narration ?? null,
          transaction.createdAt, transaction.icon ?? null, transaction.metadata ? JSON.stringify(transaction.metadata) : null])
        const delta = userId === input.senderUserId ? -input.amount : input.amount
        await queryPostgresClient(client, `
          INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at)
          VALUES (?, ?, ?, 'NGN', 'available', ?, ?, ?, ?)
        `, [`ledger_${randomBytes(6).toString('hex')}`, userId, transaction.id, delta > 0 ? 'credit' : 'debit',
          input.amount, transaction.description, transaction.createdAt])
      }
      await queryPostgresClient(client, 'UPDATE wallets SET balance = ? WHERE user_id = ?', [nextSender.available, input.senderUserId])
      await queryPostgresClient(client, 'UPDATE wallets SET balance = ? WHERE user_id = ?', [nextRecipient.available, input.recipientUserId])
      return {
        senderWallet: buildWalletFromRow(senderRow, { ...emptyAssetBalances(), NGN: nextSender }),
        recipientWallet: buildWalletFromRow(recipientRow, { ...emptyAssetBalances(), NGN: nextRecipient }),
      }
    })
    await maybeApplyFirstSuccessfulTransactionRewards(input.senderUserId, input.senderTransaction)
    await maybeApplyFirstSuccessfulTransactionRewards(input.recipientUserId, input.recipientTransaction)
    return result
  }

  const db = getDb()
  db.exec('BEGIN')
  try {
    const senderRow = db.prepare('SELECT * FROM wallets WHERE user_id = ? LIMIT 1').get(input.senderUserId) as WalletRow | undefined
    const recipientRow = db.prepare('SELECT * FROM wallets WHERE user_id = ? LIMIT 1').get(input.recipientUserId) as WalletRow | undefined
    if (!senderRow || !recipientRow) throw new Error('Wallet not found')
    const senderBalances = calculateWalletBalances(db, input.senderUserId)
    const recipientBalances = calculateWalletBalances(db, input.recipientUserId)
    if (senderBalances.NGN.available < input.amount) throw new Error('Insufficient balance')
    const nextSender = { ...senderBalances.NGN, available: senderBalances.NGN.available - input.amount }
    const nextRecipient = { ...recipientBalances.NGN, available: recipientBalances.NGN.available + input.amount }
    for (const [userId, transaction, delta] of [
      [input.senderUserId, input.senderTransaction, -input.amount],
      [input.recipientUserId, input.recipientTransaction, input.amount],
    ] as const) {
      db.prepare(`
        INSERT INTO transactions (id, user_id, type, status, amount, fee, description, reference, recipient, narration, created_at, icon, metadata)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(transaction.id, userId, transaction.type, transaction.status, transaction.amount, transaction.fee,
        transaction.description, transaction.reference, transaction.recipient ?? null, transaction.narration ?? null,
        transaction.createdAt, transaction.icon ?? null, transaction.metadata ? JSON.stringify(transaction.metadata) : null)
      db.prepare(`
        INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at)
        VALUES (?, ?, ?, 'NGN', 'available', ?, ?, ?, ?)
      `).run(`ledger_${randomBytes(6).toString('hex')}`, userId, transaction.id, delta > 0 ? 'credit' : 'debit',
        input.amount, transaction.description, transaction.createdAt)
    }
    syncWalletSnapshot(db, input.senderUserId, { ...senderBalances, NGN: nextSender })
    syncWalletSnapshot(db, input.recipientUserId, { ...recipientBalances, NGN: nextRecipient })
    db.exec('COMMIT')
    await maybeApplyFirstSuccessfulTransactionRewards(input.senderUserId, input.senderTransaction)
    await maybeApplyFirstSuccessfulTransactionRewards(input.recipientUserId, input.recipientTransaction)
    return {
      senderWallet: buildWalletFromRow(senderRow, { ...senderBalances, NGN: nextSender }),
      recipientWallet: buildWalletFromRow(recipientRow, { ...recipientBalances, NGN: nextRecipient }),
    }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function resolvePendingTransaction(
  userId: string,
  transactionId: string,
  outcome: 'success' | 'failed',
  options?: {
    allowProcessing?: boolean
    audit?: {
      actorUserId: string
      action: string
      entityType: string
      entityId: string
      metadata?: Record<string, unknown>
    }
  },
): Promise<{ wallet: Wallet; transaction: Transaction } | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const settled = await withPostgresTransaction(async client => {
      const walletResult = await queryPostgresClient<WalletRow>(client, 'SELECT * FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE', [userId])
      const transactionResult = await queryPostgresClient<TransactionRow>(client, 'SELECT * FROM transactions WHERE id = ? AND user_id = ? LIMIT 1 FOR UPDATE', [transactionId, userId])
      const walletRow = walletResult.rows[0]
      const transactionRow = transactionResult.rows[0]
      if (!walletRow || !transactionRow) return null
      const isUnsettled = transactionRow.status === 'pending' || (options?.allowProcessing && transactionRow.status === 'processing')
      if (!isUnsettled) return { wallet: null, transaction: mapTransactionRow(transactionRow) }
      const balancesResult = await queryPostgresClient<{ asset: string; account: string; balance: string }>(client, `SELECT COALESCE(asset, 'NGN') AS asset, account, COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS balance FROM ledger_entries WHERE user_id = ? GROUP BY COALESCE(asset, 'NGN'), account`, [userId])
      const balances: AssetBalanceSummary = { NGN: { available: 0, locked: 0 }, RESERVE: { available: 0, locked: 0 } }
      for (const row of balancesResult.rows) {
        const asset = row.asset === 'RESERVE' ? 'RESERVE' : 'NGN'
        if (row.account === 'available' || row.account === 'locked') balances[asset][row.account] = Number(row.balance)
      }
      const amount = Math.abs(Number(transactionRow.amount))
      const metadata = parseJson(transactionRow.metadata, {} as Record<string, unknown>)
      const asset = metadata.walletAsset === 'RESERVE' ? 'RESERVE' : 'NGN'
      const flow = typeof metadata.settlementFlow === 'string' ? metadata.settlementFlow : (transactionRow.type === 'p2p_withdrawal' || transactionRow.type === 'withdrawal' ? 'release_locked' : transactionRow.type === 'deposit' ? 'credit_on_success' : 'none')
      if (flow !== 'release_locked' && flow !== 'credit_on_success') throw new Error(`Unsupported settlement flow for transaction ${transactionRow.type}`)
      const kind = typeof metadata.settlementKind === 'string' ? metadata.settlementKind : 'generic'
      const now = new Date().toISOString()
      if (flow === 'release_locked') {
        balances[asset].locked -= amount
        await queryPostgresClient(client, 'INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [`ledger_${randomBytes(6).toString('hex')}`, userId, transactionId, asset, 'locked', 'debit', amount, `${kind} settlement for ${transactionRow.description}`, now])
        if (outcome === 'failed') {
          balances[asset].available += amount
          await queryPostgresClient(client, 'INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [`ledger_${randomBytes(6).toString('hex')}`, userId, transactionId, asset, 'available', 'credit', amount, `${kind} failed refund for ${transactionRow.description}`, now])
        }
      } else if (outcome === 'success') {
        balances[asset].available += amount
        await queryPostgresClient(client, 'INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [`ledger_${randomBytes(6).toString('hex')}`, userId, transactionId, asset, 'available', 'credit', amount, `${kind} settlement for ${transactionRow.description}`, now])
      }
      if (balances[asset].available < 0 || balances[asset].locked < 0) throw new Error('Invalid wallet state during settlement')
      await queryPostgresClient(client, 'UPDATE wallets SET balance = ?, locked_balance = ? WHERE user_id = ?', [balances.NGN.available, balances.NGN.locked, userId])
      const updated = await queryPostgresClient<TransactionRow>(client, 'UPDATE transactions SET status = ? WHERE id = ? AND user_id = ? RETURNING *', [outcome, transactionId, userId])
      if (options?.audit) {
        await queryPostgresClient(client, `
          INSERT INTO audit_logs (id, user_id, actor_user_id, action, entity_type, entity_id, metadata, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          `audit_${randomBytes(6).toString('hex')}`, userId, options.audit.actorUserId,
          options.audit.action, options.audit.entityType, options.audit.entityId,
          options.audit.metadata ? JSON.stringify(options.audit.metadata) : null, now,
        ])
      }
      return { wallet: buildWalletFromRow(walletRow, balances), transaction: mapTransactionRow(updated.rows[0] ?? transactionRow) }
    })
    if (!settled) return null
    if (settled.wallet === null) {
      const wallet = await getWalletByUserId(userId)
      return wallet ? { wallet, transaction: settled.transaction } : null
    }
    await maybeApplyFirstSuccessfulTransactionRewards(userId, settled.transaction)
    return settled
  }
  const db = getDb()
  db.exec('BEGIN')

  try {
    const walletRow = db
      .prepare('SELECT * FROM wallets WHERE user_id = ? LIMIT 1')
      .get(userId) as WalletRow | undefined
    const transactionRow = db
      .prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ? LIMIT 1')
      .get(transactionId, userId) as TransactionRow | undefined

    if (!walletRow || !transactionRow) {
      db.exec('ROLLBACK')
      return null
    }

    const isUnsettled = transactionRow.status === 'pending' || (options?.allowProcessing && transactionRow.status === 'processing')
    if (!isUnsettled) {
      const wallet = buildWalletFromRow(walletRow, calculateWalletBalances(db, userId))
      const transaction = await getTransactionById(userId, transactionId)
      db.exec('ROLLBACK')
      return transaction ? { wallet, transaction } : null
    }

    const currentBalances = calculateWalletBalances(db, userId)
    const absoluteAmount = Math.abs(Number(transactionRow.amount))
    const metadata = parseJson(transactionRow.metadata, {} as Record<string, unknown>)
    const walletAsset = metadata.walletAsset === 'RESERVE' ? 'RESERVE' : 'NGN'
    let nextBalance = currentBalances[walletAsset].available
    let nextLockedBalance = currentBalances[walletAsset].locked
    const settlementFlow = typeof metadata.settlementFlow === 'string'
      ? metadata.settlementFlow
      : (transactionRow.type === 'p2p_withdrawal' || transactionRow.type === 'withdrawal'
          ? 'release_locked'
          : transactionRow.type === 'deposit'
            ? 'credit_on_success'
            : 'none')
    const settlementKind = typeof metadata.settlementKind === 'string'
      ? metadata.settlementKind
      : transactionRow.type === 'deposit'
        ? 'provider_deposit'
        : transactionRow.type === 'withdrawal'
          ? 'provider_payout'
          : transactionRow.type === 'p2p_withdrawal'
          ? 'merchant_payout'
            : 'generic'

    const supportsSettlement =
      settlementFlow === 'release_locked' ||
      settlementFlow === 'credit_on_success'

    if (!supportsSettlement) {
      throw new Error(`Unsupported settlement flow for transaction ${transactionRow.type}`)
    }

    if (settlementFlow === 'credit_on_success' && outcome === 'failed') {
      // Pending provider deposits can fail without any balance movement because funds were never credited.
    }

    const insertLedgerEntry = db.prepare(`
      INSERT INTO ledger_entries (id, user_id, transaction_id, asset, account, direction, amount, description, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    if (settlementFlow === 'release_locked') {
      nextLockedBalance -= absoluteAmount
      if (outcome === 'failed') {
        nextBalance += absoluteAmount
      }

      insertLedgerEntry.run(
        `ledger_${randomBytes(6).toString('hex')}`,
        userId,
        transactionId,
        walletAsset,
        'locked',
        'debit',
        absoluteAmount,
        `${settlementKind} settlement for ${transactionRow.description}`,
        new Date().toISOString()
      )

      if (outcome === 'failed') {
        insertLedgerEntry.run(
          `ledger_${randomBytes(6).toString('hex')}`,
          userId,
          transactionId,
          walletAsset,
          'available',
          'credit',
          absoluteAmount,
          `${settlementKind} failed refund for ${transactionRow.description}`,
          new Date().toISOString()
        )
      }
    }

    if (settlementFlow === 'credit_on_success' && outcome === 'success') {
      nextBalance += absoluteAmount
      insertLedgerEntry.run(
        `ledger_${randomBytes(6).toString('hex')}`,
        userId,
        transactionId,
        walletAsset,
        'available',
        'credit',
        absoluteAmount,
        `${settlementKind} settlement for ${transactionRow.description}`,
        new Date().toISOString()
      )
    }

    if (nextBalance < 0 || nextLockedBalance < 0) {
      throw new Error('Invalid wallet state during settlement')
    }

    const nextBalances: AssetBalanceSummary = {
      ...currentBalances,
      [walletAsset]: {
        available: nextBalance,
        locked: nextLockedBalance,
      },
    }

    syncWalletSnapshot(db, userId, nextBalances)
    db.prepare('UPDATE transactions SET status = ? WHERE id = ? AND user_id = ?')
      .run(outcome, transactionId, userId)
    if (options?.audit) {
      db.prepare(`
        INSERT INTO audit_logs (id, user_id, actor_user_id, action, entity_type, entity_id, metadata, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        `audit_${randomBytes(6).toString('hex')}`,
        userId,
        options.audit.actorUserId,
        options.audit.action,
        options.audit.entityType,
        options.audit.entityId,
        options.audit.metadata ? JSON.stringify(options.audit.metadata) : null,
        new Date().toISOString(),
      )
    }

    db.exec('COMMIT')

    const wallet = buildWalletFromRow(walletRow, nextBalances)
    const transaction = await getTransactionById(userId, transactionId)

    if (transaction) {
      await maybeApplyFirstSuccessfulTransactionRewards(userId, transaction)
      return { wallet, transaction }
    }
    return null
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function resolvePendingTransactionByReference(
  reference: string,
  outcome: 'success' | 'failed'
): Promise<{ userId: string; wallet: Wallet; transaction: Transaction } | null> {
  const match = await getTransactionByReference(reference)
  if (!match) return null

  const result = await resolvePendingTransaction(match.userId, match.transaction.id, outcome)
  return result ? { userId: match.userId, ...result } : null
}

export async function recordProviderEvent(input: {
  externalEventId: string
  provider: string
  reference: string
  status: string
  failureReason?: string
  payload?: Record<string, unknown>
}): Promise<{ event: ProviderEvent; inserted: boolean }> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const id = `pe_${randomBytes(6).toString('hex')}`
    const now = new Date().toISOString()
    // `retry_count` is passed explicitly rather than left to the column default, because on
    // PostgreSQL there is no default to fall back on: scripts/migrate-sqlite-to-postgres.mjs copies
    // each column's NOT NULL but drops its DEFAULT, so the SQLite `INTEGER NOT NULL DEFAULT 0`
    // arrived as a bare `INTEGER NOT NULL`. Omitting the column therefore inserted NULL and the
    // whole webhook threw `null value in column "retry_count" ... violates not-null constraint`,
    // which the Flutterwave handler answered with a 404 -- so deposits were never credited and
    // payouts stayed `pending` while the provider retried three times and gave up.
    const inserted = await queryPostgres<ProviderEventRow>(`
      INSERT INTO provider_events (id, external_event_id, provider, reference, status, payload, failure_reason, retry_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(external_event_id) DO NOTHING RETURNING *
    `, [id, input.externalEventId, input.provider, input.reference, input.status, input.payload ? JSON.stringify(input.payload) : null, input.failureReason ?? null, 0, now])
    const event = inserted.rows[0] ?? (await queryPostgres<ProviderEventRow>('SELECT * FROM provider_events WHERE external_event_id = ? LIMIT 1', [input.externalEventId])).rows[0]
    if (!event) throw new Error('Unable to persist provider event')
    return { event: mapProviderEventRow(event), inserted: inserted.rows.length > 0 }
  }
  const db = getDb()
  const id = `pe_${randomBytes(6).toString('hex')}`
  const now = new Date().toISOString()

  const result = db.prepare(`
    INSERT OR IGNORE INTO provider_events (
      id, external_event_id, provider, reference, status, payload, failure_reason, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.externalEventId,
    input.provider,
    input.reference,
    input.status,
    input.payload ? JSON.stringify(input.payload) : null,
    input.failureReason ?? null,
    now
  ) as { changes?: number }

  const row = db.prepare('SELECT * FROM provider_events WHERE external_event_id = ? LIMIT 1')
    .get(input.externalEventId) as ProviderEventRow | undefined

  if (!row) {
    throw new Error('Unable to persist provider event')
  }

  return {
    event: mapProviderEventRow(row),
    inserted: Number(result.changes ?? 0) > 0,
  }
}

export async function markProviderEventProcessed(externalEventId: string): Promise<ProviderEvent | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<ProviderEventRow>('UPDATE provider_events SET processed_at = ?, processing_started_at = NULL WHERE external_event_id = ? RETURNING *', [new Date().toISOString(), externalEventId])
    return result.rows[0] ? mapProviderEventRow(result.rows[0]) : null
  }
  const db = getDb()
  const processedAt = new Date().toISOString()
  db.prepare('UPDATE provider_events SET processed_at = ?, processing_started_at = NULL WHERE external_event_id = ?')
    .run(processedAt, externalEventId)
  const row = db.prepare('SELECT * FROM provider_events WHERE external_event_id = ? LIMIT 1')
    .get(externalEventId) as ProviderEventRow | undefined
  return row ? mapProviderEventRow(row) : null
}

export async function claimProviderEventProcessing(externalEventId: string, leaseMs = 120_000): Promise<boolean> {
  await ensureDbReady()
  const now = new Date()
  const startedAt = now.toISOString()
  const expiredBefore = new Date(now.getTime() - leaseMs).toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<{ external_event_id: string }>(`
      UPDATE provider_events
      SET processing_started_at = ?
      WHERE external_event_id = ? AND processed_at IS NULL
        AND (processing_started_at IS NULL OR processing_started_at <= ?)
      RETURNING external_event_id
    `, [startedAt, externalEventId, expiredBefore])
    return result.rows.length > 0
  }
  const result = getDb().prepare(`
    UPDATE provider_events SET processing_started_at = ?
    WHERE external_event_id = ? AND processed_at IS NULL
      AND (processing_started_at IS NULL OR processing_started_at <= ?)
  `).run(startedAt, externalEventId, expiredBefore) as { changes?: number }
  return Number(result.changes ?? 0) > 0
}

export async function releaseProviderEventProcessingClaim(externalEventId: string): Promise<void> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE provider_events SET processing_started_at = NULL WHERE external_event_id = ? AND processed_at IS NULL', [externalEventId])
    return
  }
  getDb().prepare('UPDATE provider_events SET processing_started_at = NULL WHERE external_event_id = ? AND processed_at IS NULL')
    .run(externalEventId)
}

export async function requeueProviderEvent(externalEventId: string): Promise<ProviderEvent | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<ProviderEventRow>('UPDATE provider_events SET processed_at = NULL, processing_started_at = NULL, retry_count = COALESCE(retry_count, 0) + 1 WHERE external_event_id = ? RETURNING *', [externalEventId])
    return result.rows[0] ? mapProviderEventRow(result.rows[0]) : null
  }
  const db = getDb()
  db.prepare('UPDATE provider_events SET processed_at = NULL, processing_started_at = NULL, retry_count = COALESCE(retry_count, 0) + 1 WHERE external_event_id = ?')
    .run(externalEventId)
  const row = db.prepare('SELECT * FROM provider_events WHERE external_event_id = ? LIMIT 1')
    .get(externalEventId) as ProviderEventRow | undefined
  return row ? mapProviderEventRow(row) : null
}

export async function listProviderEvents(input?: { status?: string; provider?: string; reference?: string; limit?: number }): Promise<ProviderEvent[]> {
  await ensureDbReady()
  const limit = Math.max(1, Math.min(100, input?.limit ?? 50))
  const where: string[] = []
  const args: Array<string | number> = []

  if (input?.status?.trim()) {
    where.push('status = ?')
    args.push(input.status.trim())
  }

  if (input?.provider?.trim()) {
    where.push('provider LIKE ?')
    args.push(`%${input.provider.trim()}%`)
  }

  if (input?.reference?.trim()) {
    where.push('reference LIKE ?')
    args.push(`%${input.reference.trim()}%`)
  }

  if (isPostgresEnabled()) {
    const result = await queryPostgres<ProviderEventRow>(`
      SELECT * FROM provider_events ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC LIMIT ?
    `, [...args, limit])
    return result.rows.map(mapProviderEventRow)
  }

  const rows = getDb()
    .prepare(`
      SELECT * FROM provider_events
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC
      LIMIT ?
    `)
    .all(...args, limit) as ProviderEventRow[]
  return rows.map(mapProviderEventRow)
}

export async function getProviderEventsByReference(reference: string): Promise<ProviderEvent[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<ProviderEventRow>('SELECT * FROM provider_events WHERE reference = ? ORDER BY created_at DESC', [reference])
    return result.rows.map(mapProviderEventRow)
  }
  const rows = getDb()
    .prepare('SELECT * FROM provider_events WHERE reference = ? ORDER BY created_at DESC')
    .all(reference) as ProviderEventRow[]
  return rows.map(mapProviderEventRow)
}

export async function getProviderDiagnosticsReport(): Promise<ProviderDiagnosticsReport> {
  await ensureDbReady()
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

  if (isPostgresEnabled()) {
    const providerRows = (await queryPostgres<{ provider: string }>(`
      SELECT DISTINCT provider
      FROM provider_events
      ORDER BY lower(provider), provider
    `)).rows

    const providers = await Promise.all(providerRows.map(async row => {
      const [countsResult, lastFailureResult, topFailureReasonsResult] = await Promise.all([
        queryPostgres<{
          total_events_24h: string | number
          pending_count: string | number
          failed_count: string | number
          retrying_count: string | number
          last_event_at: string | null
          last_processed_at: string | null
          last_success_at: string | null
          last_failure_at: string | null
        }>(`
          SELECT
            COUNT(*) FILTER (WHERE created_at >= ?) AS total_events_24h,
            COUNT(*) FILTER (WHERE processed_at IS NULL AND failure_reason IS NULL AND lower(status) != 'failed') AS pending_count,
            COUNT(*) FILTER (WHERE failure_reason IS NOT NULL OR lower(status) = 'failed') AS failed_count,
            COUNT(*) FILTER (WHERE COALESCE(retry_count, 0) > 0 AND processed_at IS NULL) AS retrying_count,
            MAX(created_at) AS last_event_at,
            MAX(processed_at) AS last_processed_at,
            MAX(created_at) FILTER (WHERE processed_at IS NOT NULL AND failure_reason IS NULL AND lower(status) != 'failed') AS last_success_at,
            MAX(created_at) FILTER (WHERE failure_reason IS NOT NULL OR lower(status) = 'failed') AS last_failure_at
          FROM provider_events
          WHERE provider = ?
        `, [since24h, row.provider]),
        queryPostgres<{ failure_reason: string | null; status: string | null }>(`
          SELECT failure_reason, status
          FROM provider_events
          WHERE provider = ? AND (failure_reason IS NOT NULL OR lower(status) = 'failed')
          ORDER BY created_at DESC
          LIMIT 1
        `, [row.provider]),
        queryPostgres<{ reason: string; count: string | number }>(`
          SELECT COALESCE(NULLIF(failure_reason, ''), status, 'failed') AS reason, COUNT(*) AS count
          FROM provider_events
          WHERE provider = ? AND (failure_reason IS NOT NULL OR lower(status) = 'failed')
          GROUP BY COALESCE(NULLIF(failure_reason, ''), status, 'failed')
          ORDER BY count DESC, reason ASC
          LIMIT 3
        `, [row.provider]),
      ])
      const counts = countsResult.rows[0]
      const lastFailureRow = lastFailureResult.rows[0]

      return {
        provider: row.provider,
        totalEvents24h: Number(counts?.total_events_24h ?? 0),
        pendingCount: Number(counts?.pending_count ?? 0),
        failedCount: Number(counts?.failed_count ?? 0),
        retryingCount: Number(counts?.retrying_count ?? 0),
        lastEventAt: counts?.last_event_at ?? undefined,
        lastProcessedAt: counts?.last_processed_at ?? undefined,
        lastSuccessAt: counts?.last_success_at ?? undefined,
        lastFailureAt: counts?.last_failure_at ?? undefined,
        lastFailureReason: lastFailureRow?.failure_reason || lastFailureRow?.status || undefined,
        topFailureReasons: topFailureReasonsResult.rows.map(item => ({ reason: item.reason, count: Number(item.count) })),
      }
    }))

    const [totalsResult, recentFailuresResult] = await Promise.all([
      queryPostgres<{ total_pending_events: string | number; total_failed_events_24h: string | number; total_retrying_events: string | number }>(`
        SELECT
          COUNT(*) FILTER (WHERE processed_at IS NULL AND failure_reason IS NULL AND lower(status) != 'failed') AS total_pending_events,
          COUNT(*) FILTER (WHERE created_at >= ? AND (failure_reason IS NOT NULL OR lower(status) = 'failed')) AS total_failed_events_24h,
          COUNT(*) FILTER (WHERE COALESCE(retry_count, 0) > 0 AND processed_at IS NULL) AS total_retrying_events
        FROM provider_events
      `, [since24h]),
      queryPostgres<ProviderEventRow>(`
        SELECT *
        FROM provider_events
        WHERE failure_reason IS NOT NULL OR lower(status) = 'failed'
        ORDER BY created_at DESC
        LIMIT 12
      `),
    ])
    const totals = totalsResult.rows[0]

    return {
      totalPendingEvents: Number(totals?.total_pending_events ?? 0),
      totalFailedEvents24h: Number(totals?.total_failed_events_24h ?? 0),
      totalRetryingEvents: Number(totals?.total_retrying_events ?? 0),
      providers,
      recentFailures: recentFailuresResult.rows.map(row => ({
        provider: row.provider,
        externalEventId: row.external_event_id,
        reference: row.reference,
        status: row.status,
        failureReason: row.failure_reason ?? undefined,
        retryCount: row.retry_count != null ? Number(row.retry_count) : undefined,
        createdAt: row.created_at,
      })),
    }
  }

  const db = getDb()

  const providerRows = db.prepare(`
    SELECT DISTINCT provider
    FROM provider_events
    ORDER BY provider COLLATE NOCASE ASC
  `).all() as Array<{ provider: string }>

  const providers: ProviderHealthSummary[] = providerRows.map((row) => {
    const provider = row.provider
    const counts = db.prepare(`
      SELECT
        COUNT(CASE WHEN created_at >= ? THEN 1 END) AS total_events_24h,
        COUNT(CASE WHEN processed_at IS NULL AND (failure_reason IS NULL AND lower(status) != 'failed') THEN 1 END) AS pending_count,
        COUNT(CASE WHEN failure_reason IS NOT NULL OR lower(status) = 'failed' THEN 1 END) AS failed_count,
        COUNT(CASE WHEN COALESCE(retry_count, 0) > 0 AND processed_at IS NULL THEN 1 END) AS retrying_count,
        MAX(created_at) AS last_event_at,
        MAX(processed_at) AS last_processed_at,
        MAX(CASE WHEN processed_at IS NOT NULL AND failure_reason IS NULL AND lower(status) != 'failed' THEN created_at END) AS last_success_at,
        MAX(CASE WHEN failure_reason IS NOT NULL OR lower(status) = 'failed' THEN created_at END) AS last_failure_at
      FROM provider_events
      WHERE provider = ?
    `).get(since24h, provider) as {
      total_events_24h?: number
      pending_count?: number
      failed_count?: number
      retrying_count?: number
      last_event_at?: string | null
      last_processed_at?: string | null
      last_success_at?: string | null
      last_failure_at?: string | null
    }

    const lastFailureRow = db.prepare(`
      SELECT failure_reason, status
      FROM provider_events
      WHERE provider = ? AND (failure_reason IS NOT NULL OR lower(status) = 'failed')
      ORDER BY created_at DESC
      LIMIT 1
    `).get(provider) as { failure_reason?: string | null; status?: string | null } | undefined

    const topFailureReasons = db.prepare(`
      SELECT
        COALESCE(NULLIF(failure_reason, ''), status, 'failed') AS reason,
        COUNT(*) AS count
      FROM provider_events
      WHERE provider = ? AND (failure_reason IS NOT NULL OR lower(status) = 'failed')
      GROUP BY COALESCE(NULLIF(failure_reason, ''), status, 'failed')
      ORDER BY count DESC, reason ASC
      LIMIT 3
    `).all(provider) as Array<{ reason: string; count: number }>

    return {
      provider,
      totalEvents24h: Number(counts.total_events_24h ?? 0),
      pendingCount: Number(counts.pending_count ?? 0),
      failedCount: Number(counts.failed_count ?? 0),
      retryingCount: Number(counts.retrying_count ?? 0),
      lastEventAt: counts.last_event_at ?? undefined,
      lastProcessedAt: counts.last_processed_at ?? undefined,
      lastSuccessAt: counts.last_success_at ?? undefined,
      lastFailureAt: counts.last_failure_at ?? undefined,
      lastFailureReason: lastFailureRow?.failure_reason || lastFailureRow?.status || undefined,
      topFailureReasons: topFailureReasons.map((item) => ({ reason: item.reason, count: Number(item.count) })),
    }
  })

  const totals = db.prepare(`
    SELECT
      COUNT(CASE WHEN processed_at IS NULL AND (failure_reason IS NULL AND lower(status) != 'failed') THEN 1 END) AS total_pending_events,
      COUNT(CASE WHEN created_at >= ? AND (failure_reason IS NOT NULL OR lower(status) = 'failed') THEN 1 END) AS total_failed_events_24h,
      COUNT(CASE WHEN COALESCE(retry_count, 0) > 0 AND processed_at IS NULL THEN 1 END) AS total_retrying_events
    FROM provider_events
  `).get(since24h) as {
    total_pending_events?: number
    total_failed_events_24h?: number
    total_retrying_events?: number
  }

  const recentFailures = db.prepare(`
    SELECT *
    FROM provider_events
    WHERE failure_reason IS NOT NULL OR lower(status) = 'failed'
    ORDER BY created_at DESC
    LIMIT 12
  `).all() as ProviderEventRow[]

  return {
    totalPendingEvents: Number(totals.total_pending_events ?? 0),
    totalFailedEvents24h: Number(totals.total_failed_events_24h ?? 0),
    totalRetryingEvents: Number(totals.total_retrying_events ?? 0),
    providers,
    recentFailures: recentFailures.map((row) => ({
      provider: row.provider,
      externalEventId: row.external_event_id,
      reference: row.reference,
      status: row.status,
      failureReason: row.failure_reason ?? undefined,
      retryCount: row.retry_count != null ? Number(row.retry_count) : undefined,
      createdAt: row.created_at,
    })),
  }
}

export async function createDepositIntent(input: {
  userId: string
  transactionId: string
  reference: string
  grossAmount: number
  netAmount: number
  fee: number
  fundingMethod: string
  provider: string
  providerReference?: string
  providerStatus?: string
  accountNumber?: string
  bankName?: string
  accountName?: string
  expiresAt?: string
  note?: string
  status?: DepositIntent['status']
}): Promise<DepositIntent> {
  await ensureDbReady()
  const now = new Date().toISOString()
  const id = `di_${randomBytes(6).toString('hex')}`
  if (isPostgresEnabled()) {
    // `retry_count` passed explicitly for the same reason as in recordProviderEvent: the Postgres
    // column carries NOT NULL without the SQLite DEFAULT 0, so omitting it inserts NULL and throws.
    // This insert is the next step after the provider event on a virtual-account credit, so it would
    // have failed the deposit identically once that one was fixed.
    const result = await queryPostgres<DepositIntentRow>(`
      INSERT INTO deposit_intents (id, user_id, transaction_id, reference, gross_amount, net_amount, fee, funding_method, provider, provider_reference, provider_status, account_number, bank_name, account_name, expires_at, note, status, retry_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `, [id, input.userId, input.transactionId, input.reference, input.grossAmount, input.netAmount, input.fee, input.fundingMethod, input.provider, input.providerReference ?? null, input.providerStatus ?? null, input.accountNumber ?? null, input.bankName ?? null, input.accountName ?? null, input.expiresAt ?? null, input.note ?? null, input.status ?? 'pending', 0, now, now])
    const row = result.rows[0]
    if (!row) throw new Error('Unable to create deposit intent')
    return mapDepositIntentRow(row)
  }
  getDb().prepare(`
    INSERT INTO deposit_intents (
      id, user_id, transaction_id, reference, gross_amount, net_amount, fee, funding_method, provider, provider_reference, provider_status, account_number, bank_name, account_name, expires_at, note, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.userId,
    input.transactionId,
    input.reference,
    input.grossAmount,
    input.netAmount,
    input.fee,
    input.fundingMethod,
    input.provider,
    input.providerReference ?? null,
    input.providerStatus ?? null,
    input.accountNumber ?? null,
    input.bankName ?? null,
    input.accountName ?? null,
    input.expiresAt ?? null,
    input.note ?? null,
    input.status ?? 'pending',
    now,
    now
  )

  const row = getDb().prepare('SELECT * FROM deposit_intents WHERE id = ? LIMIT 1').get(id) as DepositIntentRow | undefined
  if (!row) throw new Error('Unable to create deposit intent')
  return mapDepositIntentRow(row)
}

export async function getDepositIntentByReference(reference: string): Promise<DepositIntent | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<DepositIntentRow>('SELECT * FROM deposit_intents WHERE reference = ? LIMIT 1', [reference])
    return result.rows[0] ? mapDepositIntentRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM deposit_intents WHERE reference = ? LIMIT 1').get(reference) as DepositIntentRow | undefined
  return row ? mapDepositIntentRow(row) : null
}

export async function listDepositIntents(input?: { status?: DepositIntent['status']; provider?: string; reference?: string; limit?: number }): Promise<DepositIntent[]> {
  await ensureDbReady()
  const limit = Math.max(1, Math.min(100, input?.limit ?? 50))
  const where: string[] = []
  const args: unknown[] = []

  if (input?.status) {
    where.push('status = ?')
    args.push(input.status)
  }

  if (input?.reference?.trim()) {
    where.push('reference LIKE ?')
    args.push(`%${input.reference.trim()}%`)
  }

  if (input?.provider?.trim()) {
    where.push('provider LIKE ?')
    args.push(`%${input.provider.trim()}%`)
  }

  if (isPostgresEnabled()) {
    const result = await queryPostgres<DepositIntentRow>(`
      SELECT * FROM deposit_intents ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC LIMIT ?
    `, [...args, limit] as Array<string | number>)
    return result.rows.map(mapDepositIntentRow)
  }

  const rows = getDb().prepare(`
    SELECT * FROM deposit_intents
    ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY created_at DESC
    LIMIT ?
  `).all(...args, limit) as DepositIntentRow[]

  return rows.map(mapDepositIntentRow)
}

export async function getDepositIntentByTransactionId(transactionId: string): Promise<DepositIntent | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<DepositIntentRow>('SELECT * FROM deposit_intents WHERE transaction_id = ? LIMIT 1', [transactionId])
    return result.rows[0] ? mapDepositIntentRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM deposit_intents WHERE transaction_id = ? LIMIT 1').get(transactionId) as DepositIntentRow | undefined
  return row ? mapDepositIntentRow(row) : null
}

export async function updateDepositIntentStatus(reference: string, status: DepositIntent['status'], providerReference?: string, providerStatus?: string, failureReason?: string): Promise<DepositIntent | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`UPDATE deposit_intents SET status = ?, provider_reference = COALESCE(?, provider_reference), provider_status = COALESCE(?, provider_status), failure_reason = CASE WHEN ? = 'failed' THEN COALESCE(?, failure_reason, 'Settlement failed') ELSE NULL END, updated_at = ? WHERE reference = ?`, [status, providerReference ?? null, providerStatus ?? null, status, failureReason ?? null, now, reference])
    return getDepositIntentByReference(reference)
  }
  getDb().prepare(`
    UPDATE deposit_intents
    SET status = ?, provider_reference = COALESCE(?, provider_reference), provider_status = COALESCE(?, provider_status), failure_reason = CASE WHEN ? = 'failed' THEN COALESCE(?, failure_reason, 'Settlement failed') ELSE NULL END, updated_at = ?
    WHERE reference = ?
  `).run(status, providerReference ?? null, providerStatus ?? null, status, failureReason ?? null, now, reference)
  return getDepositIntentByReference(reference)
}

export async function updateWalletVirtualAccounts(userId: string, virtualAccounts: Wallet['virtualAccounts']): Promise<Wallet | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE wallets SET virtual_accounts = ? WHERE user_id = ?', [JSON.stringify(virtualAccounts), userId])
    return getWalletByUserId(userId)
  }
  const db = getDb()
  db.prepare('UPDATE wallets SET virtual_accounts = ? WHERE user_id = ?')
    .run(JSON.stringify(virtualAccounts), userId)
  return getWalletByUserId(userId)
}

function orderVirtualAccountsForDisplay(accounts: Wallet['virtualAccounts']) {
  const rank = (account: Wallet['virtualAccounts'][number]) =>
    account.provider === 'palmpay' && account.isPermanent ? 0
      : account.provider === 'flutterwave' && account.isPermanent ? 1
        : account.provider === 'billstack' && account.isPermanent ? 2
          : 3
  return [...accounts].sort((left, right) => rank(left) - rank(right))
}

export async function claimStaticVirtualAccountProvisioning(userId: string, provider: 'palmpay' | 'flutterwave' | 'billstack') {
  await ensureDbReady()
  const reference = `static_va_${generateRef()}`
  const now = new Date().toISOString()
  const staleAfterMs = 5 * 60 * 1000

  if (isPostgresEnabled()) {
    return await withPostgresTransaction(async client => {
      const walletResult = await queryPostgresClient<WalletRow>(client, 'SELECT * FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE', [userId])
      const wallet = walletResult.rows[0]
      if (!wallet) throw new Error('Wallet not found')
      const accounts = parseJson(wallet.virtual_accounts, [] as Wallet['virtualAccounts'])
      const existingAccount = accounts.find(item => item.provider === provider && item.isPermanent)
      if (existingAccount) return { state: 'ready' as const, virtualAccount: existingAccount }

      const claimResult = await queryPostgresClient<StaticVirtualAccountProvisioningRow>(client,
        'SELECT *, virtual_account::text AS virtual_account FROM static_virtual_account_provisioning WHERE user_id = ? AND provider = ? FOR UPDATE',
        [userId, provider])
      const claim = claimResult.rows[0]
      if (!claim) {
        await queryPostgresClient(client, `
          INSERT INTO static_virtual_account_provisioning (user_id, provider, reference, status, created_at, updated_at)
          VALUES (?, ?, ?, 'creating', ?, ?)
        `, [userId, provider, reference, now, now])
        return { state: 'claimed' as const, reference }
      }

      if (claim.status === 'ready') {
        const provisioned = parseJson(claim.virtual_account, null as Wallet['virtualAccounts'][number] | null)
        if (!provisioned) throw new Error('Stored virtual account provisioning record is invalid.')
        const nextAccounts = orderVirtualAccountsForDisplay([...accounts, provisioned])
        await queryPostgresClient(client, 'UPDATE wallets SET virtual_accounts = ? WHERE user_id = ?', [JSON.stringify(nextAccounts), userId])
        return { state: 'ready' as const, virtualAccount: provisioned }
      }
      if (claim.status === 'creating') {
        if (Date.now() - Date.parse(claim.created_at) > staleAfterMs) {
          await queryPostgresClient(client, "UPDATE static_virtual_account_provisioning SET status = 'uncertain', failure_reason = ?, updated_at = ? WHERE user_id = ? AND provider = ?", ['Provisioning timed out before the provider outcome was saved.', now, userId, provider])
          return { state: 'uncertain' as const }
        }
        return { state: 'in_progress' as const }
      }
      if (claim.status === 'uncertain') {
        const providerRejected = provider === 'billstack'
          && isDefinitiveBillStackProvisioningRejection(claim.failure_reason)
        if (!providerRejected) return { state: 'uncertain' as const }
      }

      await queryPostgresClient(client, `
        UPDATE static_virtual_account_provisioning
        SET reference = ?, status = 'creating', virtual_account = NULL, failure_reason = NULL, created_at = ?, updated_at = ?
        WHERE user_id = ? AND provider = ?
      `, [reference, now, now, userId, provider])
      return { state: 'claimed' as const, reference }
    })
  }

  const db = getDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    const wallet = db.prepare('SELECT * FROM wallets WHERE user_id = ? LIMIT 1').get(userId) as WalletRow | undefined
    if (!wallet) throw new Error('Wallet not found')
    const accounts = parseJson(wallet.virtual_accounts, [] as Wallet['virtualAccounts'])
    const existingAccount = accounts.find(item => item.provider === provider && item.isPermanent)
    if (existingAccount) {
      db.exec('COMMIT')
      return { state: 'ready' as const, virtualAccount: existingAccount }
    }
    const claim = db.prepare('SELECT * FROM static_virtual_account_provisioning WHERE user_id = ? AND provider = ?').get(userId, provider) as StaticVirtualAccountProvisioningRow | undefined
    if (!claim) {
      db.prepare("INSERT INTO static_virtual_account_provisioning (user_id, provider, reference, status, created_at, updated_at) VALUES (?, ?, ?, 'creating', ?, ?)").run(userId, provider, reference, now, now)
      db.exec('COMMIT')
      return { state: 'claimed' as const, reference }
    }
    if (claim.status === 'ready') {
      const provisioned = parseJson(claim.virtual_account, null as Wallet['virtualAccounts'][number] | null)
      if (!provisioned) throw new Error('Stored virtual account provisioning record is invalid.')
      db.prepare('UPDATE wallets SET virtual_accounts = ? WHERE user_id = ?').run(JSON.stringify([...accounts, provisioned]), userId)
      db.exec('COMMIT')
      return { state: 'ready' as const, virtualAccount: provisioned }
    }
    if (claim.status === 'creating') {
      if (Date.now() - Date.parse(claim.created_at) > staleAfterMs) {
        db.prepare("UPDATE static_virtual_account_provisioning SET status = 'uncertain', failure_reason = ?, updated_at = ? WHERE user_id = ? AND provider = ?").run('Provisioning timed out before the provider outcome was saved.', now, userId, provider)
        db.exec('COMMIT')
        return { state: 'uncertain' as const }
      }
      db.exec('COMMIT')
      return { state: 'in_progress' as const }
    }
    if (claim.status === 'uncertain') {
      const providerRejected = provider === 'billstack'
        && isDefinitiveBillStackProvisioningRejection(claim.failure_reason)
      if (!providerRejected) {
        db.exec('COMMIT')
        return { state: 'uncertain' as const }
      }
    }
    db.prepare("UPDATE static_virtual_account_provisioning SET reference = ?, status = 'creating', virtual_account = NULL, failure_reason = NULL, created_at = ?, updated_at = ? WHERE user_id = ? AND provider = ?").run(reference, now, now, userId, provider)
    db.exec('COMMIT')
    return { state: 'claimed' as const, reference }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function finishStaticVirtualAccountProvisioning(input: {
  userId: string
  provider: 'palmpay' | 'flutterwave' | 'billstack'
  reference: string
  outcome: 'ready' | 'failed' | 'uncertain'
  virtualAccount?: Wallet['virtualAccounts'][number]
  failureReason?: string
}) {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (input.outcome === 'ready' && !input.virtualAccount) throw new Error('Virtual account details are required.')

  if (input.outcome !== 'ready') {
    if (isPostgresEnabled()) {
      await queryPostgres("UPDATE static_virtual_account_provisioning SET status = ?, failure_reason = ?, updated_at = ? WHERE user_id = ? AND provider = ? AND reference = ? AND status = 'creating'", [input.outcome, input.failureReason ?? null, now, input.userId, input.provider, input.reference])
      return null
    }
    getDb().prepare("UPDATE static_virtual_account_provisioning SET status = ?, failure_reason = ?, updated_at = ? WHERE user_id = ? AND provider = ? AND reference = ? AND status = 'creating'").run(input.outcome, input.failureReason ?? null, now, input.userId, input.provider, input.reference)
    return null
  }

  if (isPostgresEnabled()) {
    return await withPostgresTransaction(async client => {
      const walletResult = await queryPostgresClient<WalletRow>(client, 'SELECT * FROM wallets WHERE user_id = ? LIMIT 1 FOR UPDATE', [input.userId])
      const claimResult = await queryPostgresClient<StaticVirtualAccountProvisioningRow>(client,
        'SELECT *, virtual_account::text AS virtual_account FROM static_virtual_account_provisioning WHERE user_id = ? AND provider = ? FOR UPDATE',
        [input.userId, input.provider])
      const wallet = walletResult.rows[0]
      const claim = claimResult.rows[0]
      if (!wallet || !claim || claim.reference !== input.reference) throw new Error('Virtual account provisioning claim was lost.')
      if (claim.status === 'ready') {
        const readyAccount = parseJson(claim.virtual_account, null as Wallet['virtualAccounts'][number] | null)
        if (!readyAccount) throw new Error('Stored virtual account provisioning record is invalid.')
        return { wallet: buildWalletFromRow(wallet), virtualAccount: readyAccount }
      }
      if (claim.status !== 'creating' && claim.status !== 'uncertain') throw new Error('Virtual account provisioning is no longer active.')
      const accounts = parseJson(wallet.virtual_accounts, [] as Wallet['virtualAccounts'])
      const canonical = accounts.find(item => item.provider === input.provider && item.isPermanent) ?? input.virtualAccount!
      const nextAccounts = accounts.filter(item => !(item.provider === input.provider && item.isPermanent))
      nextAccounts.push(canonical)
      const orderedAccounts = orderVirtualAccountsForDisplay(nextAccounts)
      await queryPostgresClient(client, 'UPDATE wallets SET virtual_accounts = ? WHERE user_id = ?', [JSON.stringify(orderedAccounts), input.userId])
      await queryPostgresClient(client, "UPDATE static_virtual_account_provisioning SET status = 'ready', virtual_account = ?, failure_reason = NULL, updated_at = ? WHERE user_id = ? AND provider = ? AND reference = ?", [JSON.stringify(canonical), now, input.userId, input.provider, input.reference])
      return { wallet: buildWalletFromRow({ ...wallet, virtual_accounts: JSON.stringify(orderedAccounts) }), virtualAccount: canonical }
    })
  }

  const db = getDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    const wallet = db.prepare('SELECT * FROM wallets WHERE user_id = ? LIMIT 1').get(input.userId) as WalletRow | undefined
    const claim = db.prepare('SELECT * FROM static_virtual_account_provisioning WHERE user_id = ? AND provider = ?').get(input.userId, input.provider) as StaticVirtualAccountProvisioningRow | undefined
    if (!wallet || !claim || claim.reference !== input.reference) throw new Error('Virtual account provisioning claim was lost.')
    if (claim.status === 'ready') {
      const readyAccount = parseJson(claim.virtual_account, null as Wallet['virtualAccounts'][number] | null)
      if (!readyAccount) throw new Error('Stored virtual account provisioning record is invalid.')
      db.exec('COMMIT')
      return { wallet: buildWalletFromRow(wallet), virtualAccount: readyAccount }
    }
    if (claim.status !== 'creating' && claim.status !== 'uncertain') throw new Error('Virtual account provisioning is no longer active.')
    const accounts = parseJson(wallet.virtual_accounts, [] as Wallet['virtualAccounts'])
    const canonical = accounts.find(item => item.provider === input.provider && item.isPermanent) ?? input.virtualAccount!
    const nextAccounts = accounts.filter(item => !(item.provider === input.provider && item.isPermanent))
    nextAccounts.push(canonical)
    const orderedAccounts = orderVirtualAccountsForDisplay(nextAccounts)
    db.prepare('UPDATE wallets SET virtual_accounts = ? WHERE user_id = ?').run(JSON.stringify(orderedAccounts), input.userId)
    db.prepare("UPDATE static_virtual_account_provisioning SET status = 'ready', virtual_account = ?, failure_reason = NULL, updated_at = ? WHERE user_id = ? AND provider = ? AND reference = ?").run(JSON.stringify(canonical), now, input.userId, input.provider, input.reference)
    db.exec('COMMIT')
    return { wallet: buildWalletFromRow({ ...wallet, virtual_accounts: JSON.stringify(orderedAccounts) }), virtualAccount: canonical }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function listCryptoDepositAddressesByUserId(userId: string): Promise<CryptoDepositAddress[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoDepositAddressRow>(`
      SELECT * FROM crypto_deposit_addresses WHERE user_id = ? AND is_active = ?
      ORDER BY CASE address_family WHEN 'evm' THEN 1 WHEN 'solana' THEN 2 WHEN 'ton' THEN 3 WHEN 'near' THEN 4 WHEN 'sui' THEN 5 ELSE 9 END, created_at ASC
    `, [userId, true])
    return result.rows.map(mapCryptoDepositAddressRow)
  }
  const rows = getDb().prepare(`
    SELECT * FROM crypto_deposit_addresses
    WHERE user_id = ? AND is_active = 1
    ORDER BY
      CASE address_family
        WHEN 'evm' THEN 1
        WHEN 'solana' THEN 2
        WHEN 'ton' THEN 3
        WHEN 'near' THEN 4
        WHEN 'sui' THEN 5
        ELSE 9
      END,
      created_at ASC
  `).all(userId) as CryptoDepositAddressRow[]
  return rows.map(mapCryptoDepositAddressRow)
}

export async function listCryptoDepositAddressesByFamily(addressFamily: CryptoDepositAddress['addressFamily']): Promise<CryptoDepositAddress[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoDepositAddressRow>(
      'SELECT * FROM crypto_deposit_addresses WHERE address_family = ? AND is_active = ? ORDER BY created_at ASC', [addressFamily, true]
    )
    return result.rows.map(mapCryptoDepositAddressRow)
  }
  const rows = getDb().prepare(`
    SELECT * FROM crypto_deposit_addresses
    WHERE address_family = ? AND is_active = 1
    ORDER BY created_at ASC
  `).all(addressFamily) as CryptoDepositAddressRow[]
  return rows.map(mapCryptoDepositAddressRow)
}

export async function getCryptoDepositAddressByUserAndFamily(
  userId: string,
  addressFamily: CryptoDepositAddress['addressFamily'],
): Promise<CryptoDepositAddress | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoDepositAddressRow>(`
      SELECT * FROM crypto_deposit_addresses WHERE user_id = ? AND address_family = ? AND is_active = ? LIMIT 1
    `, [userId, addressFamily, true])
    return result.rows[0] ? mapCryptoDepositAddressRow(result.rows[0]) : null
  }
  const row = getDb().prepare(`
    SELECT * FROM crypto_deposit_addresses
    WHERE user_id = ? AND address_family = ? AND is_active = 1
    LIMIT 1
  `).get(userId, addressFamily) as CryptoDepositAddressRow | undefined
  return row ? mapCryptoDepositAddressRow(row) : null
}

export async function getCryptoDepositAddressSecretById(id: string): Promise<{
  record: CryptoDepositAddress
  secret: string
  keyVersion: string
} | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoDepositAddressRow>(
      'SELECT * FROM crypto_deposit_addresses WHERE id = ? AND is_active = ? LIMIT 1', [id, true]
    )
    const row = result.rows[0]
    if (!row) return null
    return { record: mapCryptoDepositAddressRow(row), secret: decryptSensitiveValue(row.encrypted_secret), keyVersion: row.key_version }
  }
  const row = getDb().prepare(`
    SELECT * FROM crypto_deposit_addresses
    WHERE id = ? AND is_active = 1
    LIMIT 1
  `).get(id) as CryptoDepositAddressRow | undefined
  if (!row) return null

  return {
    record: mapCryptoDepositAddressRow(row),
    secret: decryptSensitiveValue(row.encrypted_secret),
    keyVersion: row.key_version,
  }
}

export async function createCryptoDepositAddress(input: {
  userId: string
  addressFamily: CryptoDepositAddress['addressFamily']
  networkLabel: string
  address: string
  secret: string
  derivationPath?: string
}): Promise<CryptoDepositAddress> {
  await ensureDbReady()
  const existing = await getCryptoDepositAddressByUserAndFamily(input.userId, input.addressFamily)
  if (existing) return existing

  const now = new Date().toISOString()
  const encrypted = encryptSensitiveValue(input.secret)
  const id = `cda_${randomBytes(6).toString('hex')}`

  if (isPostgresEnabled()) {
    await queryPostgres(`
      INSERT INTO crypto_deposit_addresses (id, user_id, address_family, network_label, address, encrypted_secret, key_version, derivation_path, is_active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, address_family) DO NOTHING
    `, [id, input.userId, input.addressFamily, input.networkLabel, input.address, encrypted.payload,
      encrypted.keyVersion, input.derivationPath ?? null, true, now, now])
    const record = await getCryptoDepositAddressByUserAndFamily(input.userId, input.addressFamily)
    if (!record) throw new Error('Unable to create crypto deposit address.')
    return record
  }

  getDb().prepare(`
    INSERT INTO crypto_deposit_addresses (
      id, user_id, address_family, network_label, address, encrypted_secret, key_version, derivation_path, is_active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, address_family) DO NOTHING
  `).run(
    id,
    input.userId,
    input.addressFamily,
    input.networkLabel,
    input.address,
    encrypted.payload,
    encrypted.keyVersion,
    input.derivationPath ?? null,
    1,
    now,
    now
  )

  const record = await getCryptoDepositAddressByUserAndFamily(input.userId, input.addressFamily)
  if (!record) throw new Error('Unable to create crypto deposit address.')
  return record
}

export async function getCryptoDepositEventByExternalId(externalEventId: string): Promise<CryptoDepositEvent | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoDepositEventRow>(
      'SELECT * FROM crypto_deposit_events WHERE external_event_id = ? LIMIT 1', [externalEventId]
    )
    return result.rows[0] ? mapCryptoDepositEventRow(result.rows[0]) : null
  }
  const row = getDb().prepare(`
    SELECT * FROM crypto_deposit_events
    WHERE external_event_id = ?
    LIMIT 1
  `).get(externalEventId) as CryptoDepositEventRow | undefined
  return row ? mapCryptoDepositEventRow(row) : null
}

export async function listCryptoDepositEvents(input: {
  limit?: number
  userId?: string
  addressId?: string
  pairId?: string
  status?: CryptoDepositEvent['status']
  sweepStatus?: string
  source?: 'onchain' | 'binance_internal' | 'cex_internal'
} = {}): Promise<CryptoDepositEvent[]> {
  await ensureDbReady()
  let sql = `SELECT * FROM crypto_deposit_events WHERE 1=1`
  const params: Array<string | number> = []
  if (input.userId) {
    sql += ` AND user_id = ?`
    params.push(input.userId)
  }
  if (input.addressId) {
    sql += ` AND address_id = ?`
    params.push(input.addressId)
  }
  if (input.pairId) {
    sql += ` AND pair_id = ?`
    params.push(input.pairId)
  }
  if (input.status) {
    sql += ` AND status = ?`
    params.push(input.status)
  }
  if (input.sweepStatus) {
    sql += ` AND sweep_status = ?`
    params.push(input.sweepStatus)
  }
  // Support filtering by CEX / source for the new Binance internal flow
  if ((input as any).source) {
    sql += ` AND source = ?`
    params.push((input as any).source)
  }
  sql += ` ORDER BY created_at DESC LIMIT ?`
  params.push(Math.min(200, input.limit ?? 50))
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoDepositEventRow>(sql, params)
    return result.rows.map(mapCryptoDepositEventRow)
  }
  const rows = getDb().prepare(sql).all(...params) as CryptoDepositEventRow[]
  return rows.map(mapCryptoDepositEventRow)
}

export async function listCryptoDepositEventsByTransactionIds(transactionIds: string[]): Promise<CryptoDepositEvent[]> {
  await ensureDbReady()
  const ids = [...new Set(transactionIds.filter(Boolean))].slice(0, 900)
  if (ids.length === 0) return []
  const placeholders = ids.map(() => '?').join(', ')
  const sql = `SELECT * FROM crypto_deposit_events WHERE transaction_id IN (${placeholders}) ORDER BY created_at DESC`
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoDepositEventRow>(sql, ids)
    return result.rows.map(mapCryptoDepositEventRow)
  }
  return (getDb().prepare(sql).all(...ids) as CryptoDepositEventRow[]).map(mapCryptoDepositEventRow)
}

export async function getCryptoDepositAddressByAddress(address: string): Promise<CryptoDepositAddress | null> {
  await ensureDbReady()
  const normalized = address.toLowerCase()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoDepositAddressRow>(`
      SELECT * FROM crypto_deposit_addresses WHERE lower(address) = ? AND is_active = ? LIMIT 1
    `, [normalized, true])
    return result.rows[0] ? mapCryptoDepositAddressRow(result.rows[0]) : null
  }
  const row = getDb().prepare(`
    SELECT * FROM crypto_deposit_addresses
    WHERE lower(address) = ? AND is_active = 1
    LIMIT 1
  `).get(normalized) as CryptoDepositAddressRow | undefined
  return row ? mapCryptoDepositAddressRow(row) : null
}

export async function createCryptoDepositEvent(input: {
  externalEventId: string
  userId: string
  addressId?: string | null
  addressFamily?: CryptoDepositEvent['addressFamily'] | null
  pairId: CryptoDepositEvent['pairId']
  network?: string | null
  assetSymbol: string
  amountCrypto: number
  amountUnits: string
  txHash?: string | null
  blockNumber?: string
  logIndex?: number
  status: CryptoDepositEvent['status']
  sweepStatus?: CryptoDepositEvent['sweepStatus']
  cryptoOrderId?: string
  transactionId?: string
  payload?: Record<string, unknown>
  // CEX fields (Binance internal first). source defaults to onchain for backward compat.
  source?: 'onchain' | 'binance_internal' | 'cex_internal'
  cexExchange?: string
  cexUid?: string
  cexTxId?: string
  memo?: string
}): Promise<CryptoDepositEvent> {
  await ensureDbReady()
  const existing = await getCryptoDepositEventByExternalId(input.externalEventId)
  if (existing) return existing

  const now = new Date().toISOString()
  const id = `cde_${randomBytes(6).toString('hex')}`
  const source = input.source ?? 'onchain'

  if (isPostgresEnabled()) {
    await queryPostgres(`
      INSERT INTO crypto_deposit_events (id, external_event_id, user_id, address_id, address_family, pair_id, network, asset_symbol, amount_crypto, amount_units, tx_hash, block_number, log_index, status, sweep_status, crypto_order_id, transaction_id, payload, source, cex_exchange, cex_uid, cex_tx_id, memo, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(external_event_id) DO NOTHING
    `, [id, input.externalEventId, input.userId, input.addressId ?? null, input.addressFamily ?? null,
      input.pairId, input.network ?? null, input.assetSymbol, input.amountCrypto, input.amountUnits,
      input.txHash ?? null, input.blockNumber ?? null, input.logIndex ?? null, input.status, input.sweepStatus ?? 'pending',
      input.cryptoOrderId ?? null, input.transactionId ?? null, input.payload ? JSON.stringify(input.payload) : null,
      source, input.cexExchange ?? null, input.cexUid ?? null, input.cexTxId ?? null, input.memo ?? null, now, now])
    const event = await getCryptoDepositEventByExternalId(input.externalEventId)
    if (!event) throw new Error('Unable to create crypto deposit event.')
    return event
  }

  getDb().prepare(`
    INSERT INTO crypto_deposit_events (
      id, external_event_id, user_id, address_id, address_family, pair_id, network, asset_symbol,
      amount_crypto, amount_units, tx_hash, block_number, log_index, status, sweep_status,
      crypto_order_id, transaction_id, payload, source, cex_exchange, cex_uid, cex_tx_id, memo,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(external_event_id) DO NOTHING
  `).run(
    id,
    input.externalEventId,
    input.userId,
    input.addressId ?? null,
    input.addressFamily ?? null,
    input.pairId,
    input.network ?? null,
    input.assetSymbol,
    input.amountCrypto,
    input.amountUnits,
    input.txHash ?? null,
    input.blockNumber ?? null,
    input.logIndex ?? null,
    input.status,
    input.sweepStatus ?? 'pending',
    input.cryptoOrderId ?? null,
    input.transactionId ?? null,
    input.payload ? JSON.stringify(input.payload) : null,
    source,
    input.cexExchange ?? null,
    input.cexUid ?? null,
    input.cexTxId ?? null,
    input.memo ?? null,
    now,
    now
  )

  const event = await getCryptoDepositEventByExternalId(input.externalEventId)
  if (!event) throw new Error('Unable to create crypto deposit event.')
  return event
}

// === CEX sender ownership and transfer records ===
export async function createCexDepositAccount(input: {
  userId: string
  exchange: CexExchange
  externalUid: string
  externalIdentifiers?: string[]
  challengeAmount: number
  challengeExpiresAt: string
}): Promise<CexDepositAccount> {
  await ensureDbReady()
  const now = new Date().toISOString()
  const id = `cda_${randomBytes(8).toString('hex')}`
  const params = [id, input.userId, input.exchange, input.externalUid, 'pending_verification', input.challengeAmount, 'USDT', input.challengeExpiresAt, null, now, now]
  const externalIdentifiers = [...new Set([input.externalUid, ...(input.externalIdentifiers ?? [])].map(value => value.trim()).filter(Boolean))]
  if (isPostgresEnabled()) {
    const row = await withPostgresTransaction(async client => {
      const result = await queryPostgresClient<CexDepositAccountRow>(client, `
        INSERT INTO cex_deposit_accounts (id, user_id, exchange, external_uid, status, challenge_amount, challenge_asset, challenge_expires_at, verified_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *
      `, params)
      for (const externalIdentifier of externalIdentifiers) {
        await queryPostgresClient(client, `
        INSERT INTO cex_deposit_account_identifiers (exchange, external_identifier, user_id, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (exchange, external_identifier) DO UPDATE SET created_at = EXCLUDED.created_at
        WHERE cex_deposit_account_identifiers.user_id = EXCLUDED.user_id
        `, [input.exchange, externalIdentifier, input.userId, now])
        const ownership = await queryPostgresClient<{ user_id: string }>(client,
        'SELECT user_id FROM cex_deposit_account_identifiers WHERE exchange = ? AND external_identifier = ? LIMIT 1',
        [input.exchange, externalIdentifier])
        if (ownership.rows[0]?.user_id !== input.userId) throw new Error('Exchange identifier is already reserved.')
        await queryPostgresClient(client, `
          INSERT INTO cex_deposit_account_active_identifiers (exchange, external_identifier, user_id, created_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT (exchange, external_identifier) DO NOTHING
        `, [input.exchange, externalIdentifier, input.userId, now])
        const activeOwner = await queryPostgresClient<{ user_id: string }>(client,
          'SELECT user_id FROM cex_deposit_account_active_identifiers WHERE exchange = ? AND external_identifier = ? LIMIT 1',
          [input.exchange, externalIdentifier])
        if (activeOwner.rows[0]?.user_id !== input.userId) throw new Error('Exchange identifier is already actively linked.')
      }
      return result.rows[0]
    })
    return mapCexDepositAccountRow(row)
  }
  const db = getDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(`
      INSERT INTO cex_deposit_accounts (id, user_id, exchange, external_uid, status, challenge_amount, challenge_asset, challenge_expires_at, verified_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(...params)
    for (const externalIdentifier of externalIdentifiers) {
      db.prepare(`
        INSERT INTO cex_deposit_account_identifiers (exchange, external_identifier, user_id, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(exchange, external_identifier) DO UPDATE SET created_at = excluded.created_at
        WHERE cex_deposit_account_identifiers.user_id = excluded.user_id
      `).run(input.exchange, externalIdentifier, input.userId, now)
      const owner = db.prepare('SELECT user_id FROM cex_deposit_account_identifiers WHERE exchange = ? AND external_identifier = ? LIMIT 1').get(input.exchange, externalIdentifier) as { user_id: string } | undefined
      if (owner?.user_id !== input.userId) throw new Error('Exchange identifier is already reserved.')
      db.prepare(`
        INSERT INTO cex_deposit_account_active_identifiers (exchange, external_identifier, user_id, created_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(exchange, external_identifier) DO NOTHING
      `).run(input.exchange, externalIdentifier, input.userId, now)
      const activeOwner = db.prepare('SELECT user_id FROM cex_deposit_account_active_identifiers WHERE exchange = ? AND external_identifier = ? LIMIT 1').get(input.exchange, externalIdentifier) as { user_id: string } | undefined
      if (activeOwner?.user_id !== input.userId) throw new Error('Exchange identifier is already actively linked.')
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const row = db.prepare('SELECT * FROM cex_deposit_accounts WHERE id = ?').get(id) as CexDepositAccountRow
  return mapCexDepositAccountRow(row)
}

export type CexDepositAccountIdentifierMatch = {
  externalUid: string
  userId: string
  accountExternalUid: string | null
  accountStatus: CexDepositAccountStatus | null
  isActive: boolean
}

export async function listCexDepositAccountIdentifiers(exchange: CexExchange): Promise<CexDepositAccountIdentifierMatch[]> {
  await ensureDbReady()
  const sql = `
    SELECT i.external_identifier AS external_uid, i.user_id, a.external_uid AS account_external_uid,
      a.status AS account_status, (active.external_identifier IS NOT NULL) AS is_active
    FROM cex_deposit_account_identifiers i
    LEFT JOIN cex_deposit_accounts a
      ON a.exchange = i.exchange AND a.user_id = i.user_id
    LEFT JOIN cex_deposit_account_active_identifiers active
      ON active.exchange = i.exchange AND active.external_identifier = i.external_identifier AND active.user_id = i.user_id
    WHERE i.exchange = ?
  `
  const result = isPostgresEnabled()
    ? await queryPostgres<{ external_uid: string; user_id: string; account_external_uid: string | null; account_status: string | null; is_active: boolean }>(sql, [exchange])
    : { rows: getDb().prepare(sql).all(exchange) as Array<{ external_uid: string; user_id: string; account_external_uid: string | null; account_status: string | null; is_active: boolean | number }> }
  return result.rows.map(row => ({
    externalUid: row.external_uid,
    userId: row.user_id,
    accountExternalUid: row.account_external_uid ?? null,
    accountStatus: row.account_status as CexDepositAccountStatus | null,
    isActive: Boolean(row.is_active),
  }))
}

export async function listCexDepositAccountActiveIdentifiers(userId: string, exchange: CexExchange): Promise<string[]> {
  await ensureDbReady()
  const sql = 'SELECT external_identifier FROM cex_deposit_account_active_identifiers WHERE user_id = ? AND exchange = ? ORDER BY created_at'
  const result = isPostgresEnabled()
    ? await queryPostgres<{ external_identifier: string }>(sql, [userId, exchange])
    : { rows: getDb().prepare(sql).all(userId, exchange) as Array<{ external_identifier: string }> }
  return result.rows.map(row => row.external_identifier)
}

export async function getCexDepositAccountByUser(userId: string, exchange: CexExchange): Promise<CexDepositAccount | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexDepositAccountRow>('SELECT * FROM cex_deposit_accounts WHERE user_id = ? AND exchange = ? LIMIT 1', [userId, exchange])
    return result.rows[0] ? mapCexDepositAccountRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM cex_deposit_accounts WHERE user_id = ? AND exchange = ? LIMIT 1').get(userId, exchange) as CexDepositAccountRow | undefined
  return row ? mapCexDepositAccountRow(row) : null
}

export async function deleteCexDepositAccount(userId: string, exchange: CexExchange): Promise<void> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, 'DELETE FROM cex_deposit_account_active_identifiers WHERE user_id = ? AND exchange = ?', [userId, exchange])
      await queryPostgresClient(client, 'DELETE FROM cex_deposit_accounts WHERE user_id = ? AND exchange = ?', [userId, exchange])
    })
    return
  }
  const db = getDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM cex_deposit_account_active_identifiers WHERE user_id = ? AND exchange = ?').run(userId, exchange)
    db.prepare('DELETE FROM cex_deposit_accounts WHERE user_id = ? AND exchange = ?').run(userId, exchange)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function getCexDepositAccountByExternalUid(exchange: CexExchange, externalUid: string): Promise<CexDepositAccount | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexDepositAccountRow>("SELECT * FROM cex_deposit_accounts WHERE exchange = ? AND external_uid = ? AND status <> 'disabled' LIMIT 1", [exchange, externalUid])
    return result.rows[0] ? mapCexDepositAccountRow(result.rows[0]) : null
  }
  const row = getDb().prepare("SELECT * FROM cex_deposit_accounts WHERE exchange = ? AND external_uid = ? AND status <> 'disabled' LIMIT 1").get(exchange, externalUid) as CexDepositAccountRow | undefined
  return row ? mapCexDepositAccountRow(row) : null
}

export async function markCexDepositAccountVerified(id: string): Promise<CexDepositAccount | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexDepositAccountRow>(`UPDATE cex_deposit_accounts SET status = 'verified', verified_at = ?, updated_at = ? WHERE id = ? AND status = 'pending_verification' RETURNING *`, [now, now, id])
    return result.rows[0] ? mapCexDepositAccountRow(result.rows[0]) : null
  }
  getDb().prepare("UPDATE cex_deposit_accounts SET status = 'verified', verified_at = ?, updated_at = ? WHERE id = ? AND status = 'pending_verification'").run(now, now, id)
  const row = getDb().prepare('SELECT * FROM cex_deposit_accounts WHERE id = ?').get(id) as CexDepositAccountRow | undefined
  return row ? mapCexDepositAccountRow(row) : null
}

export async function refreshExpiredCexDepositChallenge(input: {
  userId: string
  exchange: CexExchange
  externalUid: string
  challengeAmount: number
  challengeExpiresAt: string
}): Promise<CexDepositAccount | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexDepositAccountRow>(`
      UPDATE cex_deposit_accounts
      SET challenge_amount = ?, challenge_expires_at = ?, updated_at = ?
      WHERE user_id = ? AND exchange = ? AND external_uid = ?
        AND status = 'pending_verification' AND challenge_expires_at <= ?
      RETURNING *
    `, [input.challengeAmount, input.challengeExpiresAt, now, input.userId, input.exchange, input.externalUid, now])
    return result.rows[0] ? mapCexDepositAccountRow(result.rows[0]) : null
  }
  getDb().prepare(`
    UPDATE cex_deposit_accounts
    SET challenge_amount = ?, challenge_expires_at = ?, updated_at = ?
    WHERE user_id = ? AND exchange = ? AND external_uid = ?
      AND status = 'pending_verification' AND challenge_expires_at <= ?
  `).run(input.challengeAmount, input.challengeExpiresAt, now, input.userId, input.exchange, input.externalUid, now)
  const row = getDb().prepare('SELECT * FROM cex_deposit_accounts WHERE user_id = ? AND exchange = ? LIMIT 1').get(input.userId, input.exchange) as CexDepositAccountRow | undefined
  return row ? mapCexDepositAccountRow(row) : null
}

export async function getCexDepositSyncState(exchange: CexExchange): Promise<CexDepositSyncState | null> {
  await ensureDbReady()
  const sql = 'SELECT exchange, window_start_ms, window_end_ms, next_cursor FROM cex_deposit_sync_state WHERE exchange = ? LIMIT 1'
  const result = isPostgresEnabled()
    ? await queryPostgres<{ exchange: string; window_start_ms: string | number; window_end_ms: string | number; next_cursor: string | null }>(sql, [exchange])
    : { rows: [getDb().prepare(sql).get(exchange) as { exchange: string; window_start_ms: number; window_end_ms: number; next_cursor: string | null } | undefined].filter(Boolean) as Array<{ exchange: string; window_start_ms: number; window_end_ms: number; next_cursor: string | null }> }
  const row = result.rows[0]
  if (!row) return null
  return { exchange: row.exchange as CexExchange, windowStartMs: Number(row.window_start_ms), windowEndMs: Number(row.window_end_ms), nextCursor: row.next_cursor ?? undefined }
}

export async function saveCexDepositSyncState(state: CexDepositSyncState): Promise<void> {
  await ensureDbReady()
  const now = new Date().toISOString()
  const sql = `INSERT INTO cex_deposit_sync_state (exchange, window_start_ms, window_end_ms, next_cursor, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(exchange) DO UPDATE SET window_start_ms = excluded.window_start_ms, window_end_ms = excluded.window_end_ms, next_cursor = excluded.next_cursor, updated_at = excluded.updated_at`
  const params = [state.exchange, state.windowStartMs, state.windowEndMs, state.nextCursor ?? null, now]
  if (isPostgresEnabled()) await queryPostgres(sql, params)
  else getDb().prepare(sql).run(...params)
}

export async function upsertCexInboundTransfer(input: Omit<CexInboundTransfer, 'id' | 'createdAt' | 'updatedAt'>): Promise<CexInboundTransfer> {
  await ensureDbReady()
  const now = new Date().toISOString()
  const id = `cit_${randomBytes(8).toString('hex')}`
  const payload = input.providerPayload ? JSON.stringify(input.providerPayload) : '{}'
  const params = [id, input.exchange, input.externalTransferId, input.senderUid, input.receiverUid, input.assetSymbol, input.amount, input.providerStatus, input.attributionStatus, input.creditedUserId ?? null, input.cryptoEventId ?? null, input.transactionId ?? null, input.receivedAt, payload, now, now]
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexInboundTransferRow>(`
      INSERT INTO cex_inbound_transfers (id, exchange, external_transfer_id, sender_uid, receiver_uid, asset_symbol, amount, provider_status, attribution_status, credited_user_id, crypto_event_id, transaction_id, received_at, provider_payload, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?)
      ON CONFLICT (exchange, external_transfer_id) DO UPDATE
      SET provider_status = EXCLUDED.provider_status, updated_at = EXCLUDED.updated_at
      RETURNING *
    `, params)
    return mapCexInboundTransferRow(result.rows[0])
  }
  getDb().prepare(`
    INSERT INTO cex_inbound_transfers (id, exchange, external_transfer_id, sender_uid, receiver_uid, asset_symbol, amount, provider_status, attribution_status, credited_user_id, crypto_event_id, transaction_id, received_at, provider_payload, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(exchange, external_transfer_id) DO UPDATE SET provider_status = excluded.provider_status, updated_at = excluded.updated_at
  `).run(...params)
  const row = getDb().prepare('SELECT * FROM cex_inbound_transfers WHERE exchange = ? AND external_transfer_id = ?').get(input.exchange, input.externalTransferId) as CexInboundTransferRow
  return mapCexInboundTransferRow(row)
}

export async function updateCexInboundTransfer(input: {
  id: string
  attributionStatus: CexInboundTransferStatus
  creditedUserId?: string
  cryptoEventId?: string
  transactionId?: string
}): Promise<CexInboundTransfer | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexInboundTransferRow>(`UPDATE cex_inbound_transfers SET attribution_status = ?, credited_user_id = COALESCE(?, credited_user_id), crypto_event_id = COALESCE(?, crypto_event_id), transaction_id = COALESCE(?, transaction_id), updated_at = ? WHERE id = ? RETURNING *`, [input.attributionStatus, input.creditedUserId ?? null, input.cryptoEventId ?? null, input.transactionId ?? null, now, input.id])
    return result.rows[0] ? mapCexInboundTransferRow(result.rows[0]) : null
  }
  getDb().prepare(`UPDATE cex_inbound_transfers SET attribution_status = ?, credited_user_id = COALESCE(?, credited_user_id), crypto_event_id = COALESCE(?, crypto_event_id), transaction_id = COALESCE(?, transaction_id), updated_at = ? WHERE id = ?`).run(input.attributionStatus, input.creditedUserId ?? null, input.cryptoEventId ?? null, input.transactionId ?? null, now, input.id)
  const row = getDb().prepare('SELECT * FROM cex_inbound_transfers WHERE id = ?').get(input.id) as CexInboundTransferRow | undefined
  return row ? mapCexInboundTransferRow(row) : null
}

export async function listCexInboundTransfers(input: { limit?: number; status?: CexInboundTransferStatus; providerStatus?: string } = {}): Promise<CexInboundTransfer[]> {
  await ensureDbReady()
  const limit = Math.min(100, Math.max(1, input.limit ?? 50))
  const params: Array<string | number> = []
  let sql = 'SELECT * FROM cex_inbound_transfers'
  if (input.status) {
    sql += ' WHERE attribution_status = ?'
    params.push(input.status)
  }
  if (input.providerStatus) {
    sql += input.status ? ' AND provider_status = ?' : ' WHERE provider_status = ?'
    params.push(input.providerStatus)
  }
  sql += ' ORDER BY received_at DESC LIMIT ?'
  params.push(limit)
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexInboundTransferRow>(sql, params)
    return result.rows.map(mapCexInboundTransferRow)
  }
  return (getDb().prepare(sql).all(...params) as CexInboundTransferRow[]).map(mapCexInboundTransferRow)
}

// === Legacy CEX Deposit Intents (Binance memo matching) ===

export async function createCexDepositIntent(input: {
  userId: string
  reference: string
  exchange: 'binance'
  pairId: CryptoPairId
  expectedAmountCrypto: number
  cexUid: string
  memo?: string
  expiresAt?: string
  note?: string
}): Promise<CexDepositIntent> {
  await ensureDbReady()
  const now = new Date().toISOString()
  const id = `cei_${randomBytes(6).toString('hex')}`

  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexDepositIntentRow>(`INSERT INTO cex_deposit_intents (id, user_id, reference, exchange, pair_id, expected_amount_crypto, cex_uid, memo, status, expires_at, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`, [id, input.userId, input.reference, input.exchange, input.pairId, input.expectedAmountCrypto, input.cexUid, input.memo ?? null, 'pending', input.expiresAt ?? null, input.note ?? null, now, now])
    if (!result.rows[0]) throw new Error('Unable to create CEX deposit intent.')
    return mapCexDepositIntentRow(result.rows[0])
  }

  getDb().prepare(`
    INSERT INTO cex_deposit_intents (
      id, user_id, reference, exchange, pair_id, expected_amount_crypto, cex_uid, memo, status, expires_at, note, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.userId,
    input.reference,
    input.exchange,
    input.pairId,
    input.expectedAmountCrypto,
    input.cexUid,
    input.memo ?? null,
    'pending',
    input.expiresAt ?? null,
    input.note ?? null,
    now,
    now
  )

  const row = getDb().prepare('SELECT * FROM cex_deposit_intents WHERE id = ? LIMIT 1').get(id) as CexDepositIntentRow | undefined
  if (!row) throw new Error('Unable to create CEX deposit intent.')
  return mapCexDepositIntentRow(row)
}

export async function getCexDepositIntentByReference(reference: string): Promise<CexDepositIntent | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexDepositIntentRow>('SELECT * FROM cex_deposit_intents WHERE reference = ? LIMIT 1', [reference])
    return result.rows[0] ? mapCexDepositIntentRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM cex_deposit_intents WHERE reference = ? LIMIT 1').get(reference) as CexDepositIntentRow | undefined
  return row ? mapCexDepositIntentRow(row) : null
}

export async function listCexDepositIntents(input?: { userId?: string; status?: CexDepositIntent['status']; limit?: number }): Promise<CexDepositIntent[]> {
  await ensureDbReady()
  const limit = Math.min(100, input?.limit ?? 50)
  const where: string[] = []
  const args: any[] = []

  if (input?.userId) {
    where.push('user_id = ?')
    args.push(input.userId)
  }
  if (input?.status) {
    where.push('status = ?')
    args.push(input.status)
  }

  const sql = `
    SELECT * FROM cex_deposit_intents
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY created_at DESC
    LIMIT ?
  `
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexDepositIntentRow>(sql, [...args, limit])
    return result.rows.map(mapCexDepositIntentRow)
  }
  const rows = getDb().prepare(sql).all(...args, limit) as CexDepositIntentRow[]
  return rows.map(mapCexDepositIntentRow)
}

export async function markCexDepositIntentMatched(intentId: string, eventId: string): Promise<CexDepositIntent | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CexDepositIntentRow>(`UPDATE cex_deposit_intents SET status = 'matched', matched_event_id = ?, updated_at = ? WHERE id = ? RETURNING *`, [eventId, now, intentId])
    return result.rows[0] ? mapCexDepositIntentRow(result.rows[0]) : null
  }
  getDb().prepare(`
    UPDATE cex_deposit_intents
    SET status = 'matched', matched_event_id = ?, updated_at = ?
    WHERE id = ?
  `).run(eventId, now, intentId)

  const row = getDb().prepare('SELECT * FROM cex_deposit_intents WHERE id = ? LIMIT 1').get(intentId) as CexDepositIntentRow | undefined
  return row ? mapCexDepositIntentRow(row) : null
}

// Persisted last-scanned block for the deposit scanner (per chain/pair key like "base:ETH_BASE:native").
// This prevents large historical re-scans after restarts and ensures recent deposits are picked up promptly
// in the next watchdog cycle.
export async function getLastScannedBlock(key: string): Promise<bigint | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<{ block_number: string }>('SELECT block_number FROM scanner_state WHERE key = ? LIMIT 1', [key])
    return result.rows[0]?.block_number ? BigInt(result.rows[0].block_number) : null
  }
  const row = getDb().prepare('SELECT block_number FROM scanner_state WHERE key = ?').get(key) as { block_number?: string } | undefined
  return row?.block_number ? BigInt(row.block_number) : null
}

export async function setLastScannedBlock(key: string, block: bigint): Promise<void> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('INSERT INTO scanner_state (key, block_number) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET block_number = excluded.block_number', [key, block.toString()])
    return
  }
  getDb().prepare(`
    INSERT INTO scanner_state (key, block_number) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET block_number = excluded.block_number
  `).run(key, block.toString())
}

// Record a Binance internal transfer deposit (no on-chain address).
// This creates the event and immediately triggers NGN credit (direct or via pending sell order).
// No sweep is performed (manual control on Binance as requested).
export async function recordBinanceInternalDeposit(input: {
  userId: string
  pairId: CryptoPairId
  amountCrypto: number
  amountUnits: string
  cexTxId: string
  memo?: string
  cexUid?: string
  payload?: Record<string, unknown>
}): Promise<CryptoDepositEvent> {
  await ensureDbReady()

  const externalEventId = `binance:internal:${input.cexTxId}`
  const existing = await getCryptoDepositEventByExternalId(externalEventId)
  if (existing) return existing

  if (CEX_DEBUG) console.log(`[cex-binance] recordBinanceInternalDeposit user=${input.userId} pair=${input.pairId} amountCrypto=${input.amountCrypto} cexTxId=${input.cexTxId} memo=${input.memo || ''}`)

  // Create the CEX-sourced event (address-less)
  const event = await createCryptoDepositEvent({
    externalEventId,
    userId: input.userId,
    addressId: null,
    addressFamily: null,
    pairId: input.pairId,
    network: null,
    assetSymbol: input.pairId === 'TON_TON' ? 'GRAM' : input.pairId.split('_')[0] || 'CRYPTO',
    amountCrypto: input.amountCrypto,
    amountUnits: input.amountUnits,
    txHash: input.cexTxId,
    status: 'unmatched',
    source: 'binance_internal',
    cexExchange: 'binance',
    cexUid: input.cexUid ?? (process.env.MAFITAPAY_BINANCE_DEPOSIT_UID || 'BINANCE_UID_NOT_SET'),
    cexTxId: input.cexTxId,
    memo: input.memo,
    payload: input.payload,
  })

  // Reuse the exact same credit logic as on-chain direct deposits.
  // This will find a pending sell order (if any) or do direct NGN credit + notification.
  const settled = await (async () => {
    const order = await findPendingCryptoSellOrderForDeposit({
      userId: input.userId,
      pairId: input.pairId,
      amountCrypto: input.amountCrypto,
    })

    if (order) {
      await settleCryptoSellDeposit({
        order,
        event,
        txHash: input.cexTxId,
        amountUnits: input.amountUnits,
        amountCrypto: input.amountCrypto,
      })
      const matched = await markCryptoDepositEventMatched({
        externalEventId,
        cryptoOrderId: order.id,
        transactionId: order.transactionId,
      })
      return matched ?? event
    } else {
      // Direct NGN credit path (no pending sell order)
      // minimal asset shape is sufficient for the settle function
      return await settleDirectCryptoDeposit({ event, asset: { pairId: input.pairId } as any })
    }
  })()

  // Mark as matched if not already (for direct path)
  if (settled.status === 'unmatched') {
    await markCryptoDepositEventMatched({
      externalEventId,
      transactionId: `binance_${input.cexTxId}`,
    })
  }

  // If there was a pending intent with this memo, mark it matched too (for manual records)
  if (input.memo) {
    try {
      const intent = await getCexDepositIntentByReference(input.memo)
      if (intent && intent.status === 'pending' && settled.id) {
        await markCexDepositIntentMatched(intent.id, settled.id)
      }
    } catch {}
  }

  if (CEX_DEBUG) console.log(`[cex-binance] record complete for ${externalEventId}`)
  return (await getCryptoDepositEventByExternalId(externalEventId)) || settled
}

// === Binance CEX poller (quick win for auto-detection of internal transfers) ===
// Requires MAFITAPAY_BINANCE_API_KEY and MAFITAPAY_BINANCE_API_SECRET (read-only deposit history perms)
// Polls recent deposit history and matches pending cex_deposit_intents by memo + amount.
// Calls recordBinanceInternalDeposit on match (which handles credit, no sweep).
// Note: For prod, store keys encrypted (use SENSITIVE_DATA_KEY like deposit secrets) and decrypt on use.
//
// CEX is currently parked / skipped while focusing on on-chain deposits.
// All verbose [cex-binance] logs are gated behind MAFITAPAY_DEBUG_CEX=1 (or DEBUG_CRYPTO=1)
// so they do not pollute the on-chain scanner output.
const CEX_DEBUG = process.env.MAFITAPAY_DEBUG_CEX === '1' || process.env.MAFITAPAY_DEBUG_CRYPTO === '1';

export async function syncBinanceCexDeposits() {
  if (CEX_DEBUG) console.log('[cex-binance] syncBinanceCexDeposits starting...')
  const apiKey = process.env.MAFITAPAY_BINANCE_API_KEY?.trim()
  const apiSecret = process.env.MAFITAPAY_BINANCE_API_SECRET?.trim()
  const depositUid = process.env.MAFITAPAY_BINANCE_DEPOSIT_UID?.trim()

  if (!apiKey || !apiSecret) {
    if (CEX_DEBUG) console.warn('[cex-binance] Binance API key/secret not configured. Skipping sync. (Set MAFITAPAY_BINANCE_API_KEY and SECRET for auto CEX detection)')
    return { synced: 0, matched: 0, error: 'no_api_keys' }
  }

  if (CEX_DEBUG) console.log('[cex-binance] Binance keys present, attempting API call...')

  // Test basic public connectivity first (this will tell us if the *server process* can even reach Binance at all)
  try {
    if (CEX_DEBUG) console.log('[cex-binance] Testing basic public connectivity to api.binance.com...')
    const timeRes = await fetch('https://api.binance.com/api/v3/time', { method: 'GET' })
    const timeData = await timeRes.json().catch(() => ({}))
    if (CEX_DEBUG) console.log('[cex-binance] Basic /time test:', timeRes.status, 'serverTime:', timeData.serverTime || 'n/a')
    if (!timeRes.ok) {
      if (CEX_DEBUG) console.warn('[cex-binance] Basic connectivity test got non-OK from Binance public endpoint.')
    }
  } catch (connErr) {
    if (CEX_DEBUG) {
      console.error('[cex-binance] BASIC CONNECTIVITY TEST TO BINANCE FAILED:', connErr instanceof Error ? connErr.message : connErr)
      if (connErr instanceof Error && connErr.cause) {
        console.error('[cex-binance] Error cause:', connErr.cause)
      }
      console.error('[cex-binance] This means the Next.js server process cannot reach api.binance.com, even though your browser/machine claims internet.')

      // WSL2 DNS is the #1 cause when google etc work but api.binance.com specifically ENOTFOUNDs
      let isWSLEnv = false
      try {
        if (process.env.WSL_DISTRO_NAME || process.env.WSLENV) isWSLEnv = true
        else {
          const fs = await import('node:fs')
          const ver = fs.readFileSync('/proc/version', 'utf8')
          isWSLEnv = /microsoft-standard-WSL/i.test(ver) || /WSL2/i.test(ver)
        }
      } catch {}
      if (isWSLEnv || (connErr instanceof Error && /ENOTFOUND|getaddrinfo/i.test(connErr.message + String(connErr.cause || '')))) {
        console.error('[cex-binance] *** DETECTED WSL2 ENVIRONMENT + DNS FAILURE (common for api.binance.com subdomain) ***')
        console.error('[cex-binance] Your Windows host browser resolves fine and "has internet", but the WSL Ubuntu (where `npm run dev` runs) uses an auto-generated /etc/resolv.conf (nameserver 10.255.255.254) that fails to resolve api.binance.com.')
        console.error('[cex-binance] Binance IP whitelist + read-only key are irrelevant until DNS works from inside WSL.')
        console.error('[cex-binance] APPLY THIS FIX NOW (in the same WSL terminal where you run the dev server):')
        console.error('  sudo bash -c \'echo -e "[network]\\ngenerateResolvConf = false" > /etc/wsl.conf\'')
        console.error('  sudo rm -f /etc/resolv.conf')
        console.error('  sudo bash -c \'echo -e "nameserver 8.8.8.8\\nnameserver 1.1.1.1\\noptions edns0\\n" > /etc/resolv.conf\'')
        console.error('  # Then from a *Windows* PowerShell (not WSL):   wsl --shutdown')
        console.error('  # Re-open your WSL terminal, cd /home/mafita/mafitapay, run: npm run dev')
        console.error('[cex-binance] TEMPORARY (quick test, lost on some restarts):')
        console.error('  sudo bash -c \'echo -e "nameserver 8.8.8.8\\nnameserver 1.1.1.1" > /etc/resolv.conf\'')
        console.error('  # Then immediately test: node -e "fetch(\'https://api.binance.com/api/v3/time\').then(r=>r.json()).then(console.log)"')
      } else {
        console.error('[cex-binance] Common causes: proxy env vars (HTTP_PROXY/HTTPS_PROXY), DNS resolver differences in Node vs browser, IPv6 issues, firewall per-process, or the dev server running in a container/WSL without host net access.')
      }
    }
    return { synced: 0, matched: 0, error: 'basic_connectivity_failed' }
  }

  // Always fetch server time first for accurate timestamp (avoids clock skew / recvWindow issues)
  let serverTime = Date.now()
  try {
    const timeRes = await fetch('https://api.binance.com/api/v3/time')
    if (timeRes.ok) {
      const timeData = await timeRes.json()
      serverTime = timeData.serverTime
      if (CEX_DEBUG) console.log('[cex-binance] Binance server time fetched successfully:', serverTime)
    } else {
      if (CEX_DEBUG) console.warn('[cex-binance] Failed to fetch server time, using local time. Status:', timeRes.status)
    }
  } catch (timeErr) {
    if (CEX_DEBUG) console.warn('[cex-binance] Error fetching Binance server time (using local):', timeErr instanceof Error ? timeErr.message : timeErr)
  }

  await ensureDbReady()

  const pendingIntents = await listCexDepositIntents({ status: 'pending' })
  if (pendingIntents.length === 0) {
    return { synced: 0, matched: 0 }
  }

  if (CEX_DEBUG) console.log(`[cex-binance] ${pendingIntents.length} pending CEX intent(s) waiting for deposit. Memos: ${pendingIntents.map(i => `${i.memo} (pair=${i.pairId}, exp=${i.expectedAmountCrypto})`).join(' | ')}`)

  // Fetch recent deposits (last 24h, limit 100)
  // Use serverTime for timestamp to avoid recvWindow/timestamp errors from local clock skew.
  const timestamp = serverTime
  const recvWindow = 60000
  const startTime = timestamp - 24 * 60 * 60 * 1000 // last 24 hours
  const query = `timestamp=${timestamp}&recvWindow=${recvWindow}&startTime=${startTime}&limit=100`
  const signature = crypto.createHmac('sha256', apiSecret).update(query).digest('hex')
  const url = `https://api.binance.com/sapi/v1/capital/deposit/hisrec?${query}&signature=${signature}`

  try {
    if (CEX_DEBUG) console.log('[cex-binance] Calling Binance deposit history API (signed)...')
    const res = await fetch(url, {
      headers: {
        'X-MBX-APIKEY': apiKey,
      },
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => 'no body')
      if (CEX_DEBUG) console.warn(`[cex-binance] Binance API HTTP error ${res.status}: ${errText}`)
      return { synced: 0, matched: 0, error: `http_${res.status}` }
    }
    const deposits: any[] = await res.json()
    if (CEX_DEBUG) {
      console.log(`[cex-binance] Binance API success, got ${deposits.length} deposit records`)
      if (deposits.length === 0) {
        console.log('[cex-binance] No deposits returned for last 24h. If you just performed a UID/internal transfer with one of the memos above: (1) confirm the USDT (or asset) credit arrived in the Binance account tied to these API keys (check the account\'s Deposit/Transaction history in Binance app/web and look for the exact memo in Remark), (2) UID off-chain transfers can take a short time to index in /hisrec, (3) make sure you used "Internal Transfer / To Binance User (UID)" not a blockchain network withdraw. The poller will keep checking.')
      }
    }

    let matched = 0
    for (const d of deposits) {
      if (!d || !d.amount || !d.coin) continue
      const memo = (d.memo || d.remark || '').trim()
      if (!memo) continue

      const depAmount = Number(d.amount)
      const candidates = pendingIntents.filter(i => i.memo === memo)
      const matchingIntent = pendingIntents.find(i =>
        i.memo === memo &&
        i.pairId.toUpperCase().includes(d.coin.toUpperCase()) &&
        (i.expectedAmountCrypto <= 0 || Math.abs(i.expectedAmountCrypto - depAmount) < Math.max(0.01, depAmount * 0.01))
      )

      if (candidates.length > 0 && !matchingIntent) {
        if (CEX_DEBUG) console.warn('[cex-binance] Deposit memo matched a pending intent but pair/amount filter rejected it', { memo, coin: d.coin, amount: depAmount, candidates: candidates.map(c => ({pair: c.pairId, exp: c.expectedAmountCrypto})) })
      }

      if (matchingIntent) {
        try {
          await recordBinanceInternalDeposit({
            userId: matchingIntent.userId,
            pairId: matchingIntent.pairId,
            amountCrypto: depAmount,
            amountUnits: String(d.amount),
            cexTxId: String(d.txId || d.tranId || d.insertTime || Date.now()),
            memo,
            cexUid: depositUid,
            payload: { binanceDeposit: d },
          })
          const matchedEvent = await getCryptoDepositEventByExternalId(`binance:internal:${d.txId || d.tranId || Date.now()}`)
          if (matchedEvent) {
            await markCexDepositIntentMatched(matchingIntent.id, matchedEvent.id)
          }
          matched++
          if (CEX_DEBUG) console.log('[cex-binance] Matched and credited intent', matchingIntent.reference, 'tx', d.txId || d.tranId)
        } catch (e) {
          if (CEX_DEBUG) console.warn('[cex-binance] Failed to record matched deposit', e)
        }
      }
    }

    if (CEX_DEBUG) console.log(`[cex-binance] sync complete: checked ${deposits.length} deposits, matched ${matched}`)
    return { synced: deposits.length, matched }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (CEX_DEBUG) {
      console.error('[cex-binance] Sync failed with exception:', msg)
      if (e instanceof Error && e.cause) {
        console.error('[cex-binance] Error cause:', e.cause)
      }
      if (msg.toLowerCase().includes('fetch') || msg.includes('Failed to fetch')) {
        // Re-detect WSL for the signed-call failure path too
        let isWSLEnv2 = false
        try {
          if (process.env.WSL_DISTRO_NAME || process.env.WSLENV) isWSLEnv2 = true
          else {
            const fs = await import('node:fs')
            const ver = fs.readFileSync('/proc/version', 'utf8')
            isWSLEnv2 = /microsoft-standard-WSL/i.test(ver) || /WSL2/i.test(ver)
          }
        } catch {}
        if (isWSLEnv2 || /ENOTFOUND|getaddrinfo/i.test(msg + ' ' + String((e as any)?.cause || ''))) {
          console.warn('[cex-binance] WSL2 DNS failure (api.binance.com not resolving inside WSL). Apply the /etc/wsl.conf + resolv.conf + wsl --shutdown steps printed in the basic connectivity error above.')
        } else {
          console.warn('[cex-binance] Likely network or connectivity issue reaching api.binance.com from the *server process*. Even if browser has internet:')
          console.warn('  - Check if the Next.js dev server process can reach external sites (try node -e "fetch(\'https://api.binance.com/api/v3/time\').then(r=>r.json()).then(console.log)" )')
          console.warn('  - Corporate proxy, VPN, firewall, DNS, or IPv6 issues can affect Node but not browser.')
          console.warn('  - Binance may rate-limit or geo-block the IP. For local testing, use the manual "Record Deposit" form.')
        }
      }
    }
    return { synced: 0, matched: 0, error: 'fetch_failed' }
  }
}

let binanceCexInterval: NodeJS.Timeout | null = null

export function ensureBinanceCexDepositSyncWatchdog() {
  if (binanceCexInterval) return
  if (CEX_DEBUG) console.log('[cex-binance] starting watchdog (every 30s)')
  binanceCexInterval = setInterval(() => {
    void syncBinanceCexDeposits().catch(err => {
      if (CEX_DEBUG) console.warn('[cex-binance] watchdog error', err instanceof Error ? err.message : err)
    })
  }, 30000)
}

export async function markCryptoDepositEventMatched(input: {
  externalEventId: string
  cryptoOrderId?: string
  transactionId: string
}): Promise<CryptoDepositEvent | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`
      UPDATE crypto_deposit_events SET status = 'matched',
      sweep_status = CASE WHEN sweep_status = 'skipped' AND source = 'onchain' THEN 'pending' ELSE sweep_status END,
      crypto_order_id = ?, transaction_id = ?, updated_at = ?
      WHERE external_event_id = ? AND status = 'unmatched'
    `, [input.cryptoOrderId ?? null, input.transactionId, now, input.externalEventId])
    return getCryptoDepositEventByExternalId(input.externalEventId)
  }
  getDb().prepare(`
    UPDATE crypto_deposit_events
    SET status = 'matched',
        sweep_status = CASE WHEN sweep_status = 'skipped' AND source = 'onchain' THEN 'pending' ELSE sweep_status END,
        crypto_order_id = ?,
        transaction_id = ?,
        updated_at = ?
    WHERE external_event_id = ?
      AND status = 'unmatched'
  `).run(input.cryptoOrderId ?? null, input.transactionId, now, input.externalEventId)
  return getCryptoDepositEventByExternalId(input.externalEventId)
}

export async function claimCryptoDepositEventSweep(externalEventId: string): Promise<CryptoDepositEvent | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoDepositEventRow>(`
      UPDATE crypto_deposit_events SET sweep_status = 'sweeping', sweep_error = NULL, updated_at = ?
      WHERE external_event_id = ? AND status = 'matched'
      AND (sweep_status IS NULL OR sweep_status = 'pending' OR sweep_status = 'failed') RETURNING *
    `, [now, externalEventId])
    return result.rows[0] ? mapCryptoDepositEventRow(result.rows[0]) : null
  }
  getDb().prepare(`
    UPDATE crypto_deposit_events
    SET sweep_status = 'sweeping',
        sweep_error = NULL,
        updated_at = ?
    WHERE external_event_id = ?
      AND status = 'matched'
      AND (sweep_status IS NULL OR sweep_status = 'pending' OR sweep_status = 'failed')
  `).run(now, externalEventId)
  const event = await getCryptoDepositEventByExternalId(externalEventId)
  return event?.sweepStatus === 'sweeping' ? event : null
}

export async function claimCryptoDepositEventSweepGroup(input: { addressId: string; pairId: string }): Promise<CryptoDepositEvent[]> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoDepositEventRow>(`
      UPDATE crypto_deposit_events
      SET sweep_status = 'sweeping', sweep_error = NULL, updated_at = ?
      WHERE address_id = ? AND pair_id = ? AND status = 'matched' AND source = 'onchain'
        AND (sweep_status IS NULL OR sweep_status IN ('pending', 'failed'))
      RETURNING *
    `, [now, input.addressId, input.pairId])
    return result.rows.map(mapCryptoDepositEventRow)
  }
  const db = getDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    const rows = db.prepare(`
      UPDATE crypto_deposit_events
      SET sweep_status = 'sweeping', sweep_error = NULL, updated_at = ?
      WHERE address_id = ? AND pair_id = ? AND status = 'matched' AND source = 'onchain'
        AND (sweep_status IS NULL OR sweep_status IN ('pending', 'failed'))
      RETURNING *
    `).all(now, input.addressId, input.pairId) as CryptoDepositEventRow[]
    db.exec('COMMIT')
    return rows.map(mapCryptoDepositEventRow)
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function releaseCryptoDepositEventSweepGroup(externalEventIds: string[]): Promise<void> {
  await updateCryptoDepositEventSweepGroup(externalEventIds, { status: 'pending' })
}

export async function markCryptoDepositEventSweepGroupSwept(input: { externalEventIds: string[]; txHash: string }): Promise<void> {
  await updateCryptoDepositEventSweepGroup(input.externalEventIds, { status: 'swept', txHash: input.txHash })
}

export async function markCryptoDepositEventSweepGroupFailed(input: { externalEventIds: string[]; error: string }): Promise<void> {
  await updateCryptoDepositEventSweepGroup(input.externalEventIds, { status: 'failed', error: input.error })
}

async function updateCryptoDepositEventSweepGroup(
  externalEventIds: string[],
  input: { status: 'pending' } | { status: 'swept'; txHash: string } | { status: 'failed'; error: string },
) {
  await ensureDbReady()
  const ids = [...new Set(externalEventIds.filter(Boolean))].slice(0, 200)
  if (!ids.length) return
  const now = new Date().toISOString()
  const placeholders = ids.map(() => '?').join(', ')
  const params: Array<string> = input.status === 'pending'
    ? [now, ...ids]
    : input.status === 'swept'
      ? [input.txHash, now, now, ...ids]
      : [input.error.slice(0, 500), now, ...ids]
  const sql = input.status === 'pending'
    ? `UPDATE crypto_deposit_events SET sweep_status = 'pending', sweep_error = NULL, updated_at = ? WHERE sweep_status = 'sweeping' AND external_event_id IN (${placeholders})`
    : input.status === 'swept'
      ? `UPDATE crypto_deposit_events SET sweep_status = 'swept', sweep_tx_hash = ?, sweep_error = NULL, swept_at = ?, updated_at = ? WHERE sweep_status = 'sweeping' AND external_event_id IN (${placeholders})`
      : `UPDATE crypto_deposit_events SET sweep_status = 'failed', sweep_error = ?, updated_at = ? WHERE sweep_status = 'sweeping' AND external_event_id IN (${placeholders})`
  if (isPostgresEnabled()) await queryPostgres(sql, params)
  else getDb().prepare(sql).run(...params)
}

export async function markCryptoDepositEventSwept(input: {
  externalEventId: string
  txHash: string
}): Promise<CryptoDepositEvent | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`
      UPDATE crypto_deposit_events SET sweep_status = 'swept', sweep_tx_hash = ?, sweep_error = NULL,
      swept_at = ?, updated_at = ? WHERE external_event_id = ?
    `, [input.txHash, now, now, input.externalEventId])
    return getCryptoDepositEventByExternalId(input.externalEventId)
  }
  getDb().prepare(`
    UPDATE crypto_deposit_events
    SET sweep_status = 'swept',
        sweep_tx_hash = ?,
        sweep_error = NULL,
        swept_at = ?,
        updated_at = ?
    WHERE external_event_id = ?
  `).run(input.txHash, now, now, input.externalEventId)
  return getCryptoDepositEventByExternalId(input.externalEventId)
}

export async function markCryptoDepositEventSweepFailed(input: {
  externalEventId: string
  error: string
}): Promise<CryptoDepositEvent | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`UPDATE crypto_deposit_events SET sweep_status = 'failed', sweep_error = ?, updated_at = ? WHERE external_event_id = ?`, [input.error.slice(0, 500), now, input.externalEventId])
    return getCryptoDepositEventByExternalId(input.externalEventId)
  }
  getDb().prepare(`
    UPDATE crypto_deposit_events
    SET sweep_status = 'failed',
        sweep_error = ?,
        updated_at = ?
    WHERE external_event_id = ?
  `).run(input.error.slice(0, 500), now, input.externalEventId)
  return getCryptoDepositEventByExternalId(input.externalEventId)
}

export async function updateCryptoDepositEventConversion(externalEventId: string, conversion: any) {
  await ensureDbReady()
  const now = new Date().toISOString()
  const existing = await getCryptoDepositEventByExternalId(externalEventId)
  if (!existing) return null
  const payload = {
    ...(existing.payload || {}),
    conversion,
  }
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE crypto_deposit_events SET payload = ?, updated_at = ? WHERE external_event_id = ?', [JSON.stringify(payload), now, externalEventId])
    return getCryptoDepositEventByExternalId(externalEventId)
  }
  getDb().prepare(`
    UPDATE crypto_deposit_events
    SET payload = ?,
        updated_at = ?
    WHERE external_event_id = ?
  `).run(JSON.stringify(payload), now, externalEventId)
  return getCryptoDepositEventByExternalId(externalEventId)
}

export async function updateCryptoDepositEventSweepEconomics(externalEventId: string, costs: Record<string, unknown>[]) {
  await ensureDbReady()
  const now = new Date().toISOString()
  const existing = await getCryptoDepositEventByExternalId(externalEventId)
  if (!existing) return null
  const prior = existing.payload?.sweepEconomics
  const priorRecord = prior && typeof prior === 'object' && !Array.isArray(prior)
    ? prior as Record<string, unknown>
    : {}
  const priorCosts = Array.isArray(priorRecord.costs) ? priorRecord.costs as Array<Record<string, unknown>> : []
  const costsByKey = new Map<string, Record<string, unknown>>()
  for (const cost of [...priorCosts, ...costs]) {
    const key = `${String(cost.kind ?? '')}:${String(cost.txHash ?? '')}:${String(cost.assetId ?? '')}`
    costsByKey.set(key, cost)
  }
  const payload = {
    ...(existing.payload || {}),
    sweepEconomics: {
      version: 1,
      capturedAt: now,
      costs: [...costsByKey.values()],
    },
  }
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE crypto_deposit_events SET payload = ?, updated_at = ? WHERE external_event_id = ?', [JSON.stringify(payload), now, externalEventId])
    return getCryptoDepositEventByExternalId(externalEventId)
  }
  getDb().prepare('UPDATE crypto_deposit_events SET payload = ?, updated_at = ? WHERE external_event_id = ?')
    .run(JSON.stringify(payload), now, externalEventId)
  return getCryptoDepositEventByExternalId(externalEventId)
}

export async function appendCryptoDepositEventTreasuryConversion(externalEventId: string, conversion: Record<string, unknown>) {
  await ensureDbReady()
  const now = new Date().toISOString()
  const existing = await getCryptoDepositEventByExternalId(externalEventId)
  if (!existing) return null
  const prior = Array.isArray(existing.payload?.treasuryBatchConversions)
    ? existing.payload.treasuryBatchConversions as Array<Record<string, unknown>> : []
  const txHash = typeof conversion.txHash === 'string' ? conversion.txHash : ''
  if (txHash && prior.some(item => item.txHash === txHash)) return existing
  const payload = {
    ...(existing.payload || {}),
    treasuryBatchConversions: [...prior, conversion],
  }
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE crypto_deposit_events SET payload = ?, updated_at = ? WHERE external_event_id = ?', [JSON.stringify(payload), now, externalEventId])
    return getCryptoDepositEventByExternalId(externalEventId)
  }
  getDb().prepare('UPDATE crypto_deposit_events SET payload = ?, updated_at = ? WHERE external_event_id = ?')
    .run(JSON.stringify(payload), now, externalEventId)
  return getCryptoDepositEventByExternalId(externalEventId)
}

export async function findPendingCryptoSellOrderForDeposit(input: {
  userId: string
  pairId: CryptoOrder['pairId']
  amountCrypto: number
  tolerancePercent?: number
}): Promise<CryptoOrder | null> {
  await ensureDbReady()
  const tolerancePercent = input.tolerancePercent ?? 0.02
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoOrderRow>(`
      SELECT * FROM crypto_orders WHERE user_id = ? AND pair_id = ? AND side = 'sell' AND status = 'pending'
      ORDER BY created_at ASC LIMIT 20
    `, [input.userId, input.pairId])
    for (const row of result.rows) {
      const order = mapCryptoOrderRow(row)
      const expected = Number(order.cryptoAmount)
      if (!Number.isFinite(expected) || expected <= 0) continue
      const diff = Math.abs(expected - input.amountCrypto)
      if (diff <= Math.max(0.00000001, expected * (tolerancePercent / 100))) return order
    }
    return null
  }
  const rows = getDb().prepare(`
    SELECT * FROM crypto_orders
    WHERE user_id = ?
      AND pair_id = ?
      AND side = 'sell'
      AND status = 'pending'
    ORDER BY created_at ASC
    LIMIT 20
  `).all(input.userId, input.pairId) as CryptoOrderRow[]

  for (const row of rows) {
    const order = mapCryptoOrderRow(row)
    const expected = Number(order.cryptoAmount)
    if (!Number.isFinite(expected) || expected <= 0) continue
    const diff = Math.abs(expected - input.amountCrypto)
    const allowed = Math.max(0.00000001, expected * (tolerancePercent / 100))
    if (diff <= allowed) return order
  }

  return null
}

export async function createSettledDepositFromProvider(input: {
  userId: string
  reference: string
  provider: string
  providerReference?: string
  providerStatus?: string
  grossAmount: number
  fee: number
  fundingMethod: string
  accountNumber?: string
  bankName?: string
  accountName?: string
  note?: string
  metadata?: Record<string, unknown>
}): Promise<{ wallet: Wallet; transaction: Transaction; depositIntent: DepositIntent }> {
  const netAmount = input.grossAmount - input.fee
  if (netAmount <= 0) {
    throw new Error('Deposit amount is too small after fees.')
  }

  const now = new Date().toISOString()
  const transaction: Transaction = {
    id: input.reference,
    type: 'deposit',
    status: 'success',
    amount: netAmount,
    fee: input.fee,
    description: 'Bank Transfer Deposit',
    reference: input.reference,
    createdAt: now,
    icon: '⬇',
    metadata: {
      grossAmount: input.grossAmount,
      fundingMethod: input.fundingMethod,
      settlementFlow: 'credit_on_success',
      settlementKind: 'provider_deposit',
      walletAsset: 'NGN',
      ...input.metadata,
    },
  }

  const result = await applyWalletMutation({
    userId: input.userId,
    asset: 'NGN',
    balanceDelta: netAmount,
    transaction,
  })

  const depositIntent = await createDepositIntent({
    userId: input.userId,
    transactionId: result.transaction.id,
    reference: result.transaction.reference,
    grossAmount: input.grossAmount,
    netAmount,
    fee: input.fee,
    fundingMethod: input.fundingMethod,
    provider: input.provider,
    providerReference: input.providerReference,
    providerStatus: input.providerStatus,
    accountNumber: input.accountNumber,
    bankName: input.bankName,
    accountName: input.accountName,
    note: input.note,
    status: 'success',
  })

  return {
    wallet: result.wallet,
    transaction: result.transaction,
    depositIntent,
  }
}

export async function requeueDepositIntent(reference: string): Promise<DepositIntent | null> {
  await ensureDbReady()
  const current = await getDepositIntentByReference(reference)
  if (!current) return null
  if (current.status !== 'failed') {
    throw new Error(`Deposit intent is ${current.status} and cannot be requeued.`)
  }
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`UPDATE deposit_intents SET status = 'pending', retry_count = COALESCE(retry_count, 0) + 1, failure_reason = NULL, updated_at = ? WHERE reference = ?`, [now, reference])
    return getDepositIntentByReference(reference)
  }
  getDb().prepare(`
    UPDATE deposit_intents
    SET status = 'pending', retry_count = COALESCE(retry_count, 0) + 1, failure_reason = NULL, updated_at = ?
    WHERE reference = ?
  `).run(now, reference)
  return getDepositIntentByReference(reference)
}

export async function createPayoutRequest(input: {
  userId: string
  transactionId: string
  reference: string
  amount: number
  provider: string
  merchantId?: string
  beneficiary?: string
  providerReference?: string
  providerStatus?: string
  lastSyncAt?: string
  lastSyncStatus?: string
  status?: PayoutRequest['status']
}): Promise<PayoutRequest> {
  await ensureDbReady()
  const now = new Date().toISOString()
  const id = `po_${randomBytes(6).toString('hex')}`
  if (isPostgresEnabled()) {
    const result = await queryPostgres<PayoutRequestRow>(`
      INSERT INTO payout_requests (id, user_id, transaction_id, reference, amount, provider, merchant_id, beneficiary, provider_reference, provider_status, last_sync_at, last_sync_status, status, retry_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `, [id, input.userId, input.transactionId, input.reference, input.amount, input.provider,
      input.merchantId ?? null, input.beneficiary ?? null, input.providerReference ?? null,
      input.providerStatus ?? null, input.lastSyncAt ?? null, input.lastSyncStatus ?? null,
      input.status ?? 'pending', 0, now, now])
    if (!result.rows[0]) throw new Error('Unable to create payout request')
    return mapPayoutRequestRow(result.rows[0])
  }
  getDb().prepare(`
    INSERT INTO payout_requests (
      id, user_id, transaction_id, reference, amount, provider, merchant_id, beneficiary, provider_reference, provider_status, last_sync_at, last_sync_status, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.userId,
    input.transactionId,
    input.reference,
    input.amount,
    input.provider,
    input.merchantId ?? null,
    input.beneficiary ?? null,
    input.providerReference ?? null,
    input.providerStatus ?? null,
    input.lastSyncAt ?? null,
    input.lastSyncStatus ?? null,
    input.status ?? 'pending',
    now,
    now
  )

  const row = getDb().prepare('SELECT * FROM payout_requests WHERE id = ? LIMIT 1').get(id) as PayoutRequestRow | undefined
  if (!row) throw new Error('Unable to create payout request')
  return mapPayoutRequestRow(row)
}

export async function getPayoutRequestByReference(reference: string): Promise<PayoutRequest | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<PayoutRequestRow>('SELECT * FROM payout_requests WHERE reference = ? LIMIT 1', [reference])
    return result.rows[0] ? mapPayoutRequestRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM payout_requests WHERE reference = ? LIMIT 1').get(reference) as PayoutRequestRow | undefined
  return row ? mapPayoutRequestRow(row) : null
}

export async function listPayoutRequests(input?: { status?: PayoutRequest['status']; userId?: string; provider?: string; reference?: string; limit?: number }): Promise<PayoutRequest[]> {
  await ensureDbReady()
  const limit = Math.max(1, Math.min(100, input?.limit ?? 50))
  const where: string[] = []
  const args: unknown[] = []

  if (input?.status) {
    where.push('status = ?')
    args.push(input.status)
  }

  if (input?.userId?.trim()) {
    where.push('user_id = ?')
    args.push(input.userId.trim())
  }

  if (input?.reference?.trim()) {
    where.push('reference LIKE ?')
    args.push(`%${input.reference.trim()}%`)
  }

  if (input?.provider?.trim()) {
    where.push('provider LIKE ?')
    args.push(`%${input.provider.trim()}%`)
  }

  if (isPostgresEnabled()) {
    const result = await queryPostgres<PayoutRequestRow>(`
      SELECT * FROM payout_requests ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC LIMIT ?
    `, [...args, limit] as Array<string | number>)
    return result.rows.map(mapPayoutRequestRow)
  }

  const rows = getDb().prepare(`
    SELECT * FROM payout_requests
    ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY created_at DESC
    LIMIT ?
  `).all(...args, limit) as PayoutRequestRow[]

  return rows.map(mapPayoutRequestRow)
}

export async function getPayoutRequestByTransactionId(transactionId: string): Promise<PayoutRequest | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<PayoutRequestRow>('SELECT * FROM payout_requests WHERE transaction_id = ? LIMIT 1', [transactionId])
    return result.rows[0] ? mapPayoutRequestRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM payout_requests WHERE transaction_id = ? LIMIT 1').get(transactionId) as PayoutRequestRow | undefined
  return row ? mapPayoutRequestRow(row) : null
}

export async function updatePayoutRequestStatus(reference: string, status: PayoutRequest['status'], providerReference?: string, providerStatus?: string, failureReason?: string, lastSyncAt?: string, lastSyncStatus?: string): Promise<PayoutRequest | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`UPDATE payout_requests SET status = ?, provider_reference = COALESCE(?, provider_reference), provider_status = COALESCE(?, provider_status), last_sync_at = COALESCE(?, last_sync_at), last_sync_status = COALESCE(?, last_sync_status), failure_reason = CASE WHEN ? = 'failed' THEN COALESCE(?, failure_reason, 'Settlement failed') ELSE NULL END, updated_at = ? WHERE reference = ?`, [status, providerReference ?? null, providerStatus ?? null, lastSyncAt ?? null, lastSyncStatus ?? null, status, failureReason ?? null, now, reference])
    return getPayoutRequestByReference(reference)
  }
  getDb().prepare(`
    UPDATE payout_requests
    SET status = ?, provider_reference = COALESCE(?, provider_reference), provider_status = COALESCE(?, provider_status), last_sync_at = COALESCE(?, last_sync_at), last_sync_status = COALESCE(?, last_sync_status), failure_reason = CASE WHEN ? = 'failed' THEN COALESCE(?, failure_reason, 'Settlement failed') ELSE NULL END, updated_at = ?
    WHERE reference = ?
  `).run(status, providerReference ?? null, providerStatus ?? null, lastSyncAt ?? null, lastSyncStatus ?? null, status, failureReason ?? null, now, reference)
  return getPayoutRequestByReference(reference)
}

export async function markPayoutRequestSync(reference: string, providerStatus?: string, failureReason?: string): Promise<PayoutRequest | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`UPDATE payout_requests SET last_sync_at = ?, last_sync_status = COALESCE(?, last_sync_status), provider_status = COALESCE(?, provider_status), failure_reason = COALESCE(?, failure_reason), updated_at = ? WHERE reference = ?`, [now, providerStatus ?? null, providerStatus ?? null, failureReason ?? null, now, reference])
    return getPayoutRequestByReference(reference)
  }
  getDb().prepare(`
    UPDATE payout_requests
    SET last_sync_at = ?, last_sync_status = COALESCE(?, last_sync_status), provider_status = COALESCE(?, provider_status), failure_reason = COALESCE(?, failure_reason), updated_at = ?
    WHERE reference = ?
  `).run(now, providerStatus ?? null, providerStatus ?? null, failureReason ?? null, now, reference)
  return getPayoutRequestByReference(reference)
}

export async function requeuePayoutRequest(reference: string): Promise<PayoutRequest | null> {
  await ensureDbReady()
  const current = await getPayoutRequestByReference(reference)
  if (!current) return null
  if (current.status !== 'failed') {
    throw new Error(`Payout request is ${current.status} and cannot be requeued.`)
  }
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`UPDATE payout_requests SET status = 'pending', retry_count = COALESCE(retry_count, 0) + 1, failure_reason = NULL, updated_at = ? WHERE reference = ?`, [now, reference])
    return getPayoutRequestByReference(reference)
  }
  getDb().prepare(`
    UPDATE payout_requests
    SET status = 'pending', retry_count = COALESCE(retry_count, 0) + 1, failure_reason = NULL, updated_at = ?
    WHERE reference = ?
  `).run(now, reference)
  return getPayoutRequestByReference(reference)
}

export async function listBeneficiaries(userId: string, kind?: Beneficiary['kind'], includeArchived = false): Promise<Beneficiary[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<BeneficiaryRow>(`
      SELECT * FROM beneficiaries WHERE user_id = ?
      ${kind ? 'AND kind = ?' : ''} ${includeArchived ? '' : 'AND archived_at IS NULL'}
      ORDER BY is_default DESC, updated_at DESC
    `, kind ? [userId, kind] : [userId])
    return result.rows.map(mapBeneficiaryRow)
  }
  const rows = ((kind && includeArchived)
    ? getDb().prepare('SELECT * FROM beneficiaries WHERE user_id = ? AND kind = ? ORDER BY is_default DESC, updated_at DESC').all(userId, kind)
    : kind
      ? getDb().prepare('SELECT * FROM beneficiaries WHERE user_id = ? AND kind = ? AND archived_at IS NULL ORDER BY is_default DESC, updated_at DESC').all(userId, kind)
      : includeArchived
        ? getDb().prepare('SELECT * FROM beneficiaries WHERE user_id = ? ORDER BY is_default DESC, updated_at DESC').all(userId)
        : getDb().prepare('SELECT * FROM beneficiaries WHERE user_id = ? AND archived_at IS NULL ORDER BY is_default DESC, updated_at DESC').all(userId)
  ) as BeneficiaryRow[]
  return rows.map(mapBeneficiaryRow)
}

export async function upsertBeneficiary(input: {
  userId: string
  kind: Beneficiary['kind']
  label: string
  bankCode?: string
  bankName?: string
  accountNumber?: string
  accountName?: string
  internalUserId?: string
  handle?: string
  verifiedAt?: string
  verificationProvider?: string
  verificationStatus?: Beneficiary['verificationStatus']
  verificationReference?: string
  verificationCheckedAt?: string
  verificationReason?: string
}): Promise<Beneficiary> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    const existingResult = input.kind === 'bank' && input.accountNumber
      ? await queryPostgres<BeneficiaryRow>(`SELECT * FROM beneficiaries WHERE user_id = ? AND kind = 'bank' AND account_number = ? AND COALESCE(bank_code, '') = COALESCE(?, '') LIMIT 1`, [input.userId, input.accountNumber, input.bankCode ?? null])
      : input.kind === 'internal' && input.internalUserId
        ? await queryPostgres<BeneficiaryRow>(`SELECT * FROM beneficiaries WHERE user_id = ? AND kind = 'internal' AND internal_user_id = ? LIMIT 1`, [input.userId, input.internalUserId])
        : { rows: [] as BeneficiaryRow[] }
    const existing = existingResult.rows[0]
    const values = [input.label, input.bankCode ?? null, input.bankName ?? null, input.accountNumber ?? null,
      input.accountName ?? null, input.internalUserId ?? null, input.handle ?? null, input.verifiedAt ?? null,
      input.verificationProvider ?? null, input.verificationStatus ?? null, input.verificationReference ?? null,
      input.verificationCheckedAt ?? null, input.verificationReason ?? null, now]
    if (existing) {
      const result = await queryPostgres<BeneficiaryRow>(`
        UPDATE beneficiaries SET label = ?, bank_code = ?, bank_name = ?, account_number = ?, account_name = ?, internal_user_id = ?, handle = ?, verified_at = COALESCE(?, verified_at), verification_provider = COALESCE(?, verification_provider), verification_status = COALESCE(?, verification_status), verification_reference = COALESCE(?, verification_reference), verification_checked_at = COALESCE(?, verification_checked_at), verification_reason = ?, last_used_at = ?, archived_at = NULL, updated_at = ? WHERE id = ? RETURNING *
      `, [...values, now, existing.id])
      if (!result.rows[0]) throw new Error('Unable to update beneficiary')
      return mapBeneficiaryRow(result.rows[0])
    }
    const id = `ben_${randomBytes(6).toString('hex')}`
    const result = await queryPostgres<BeneficiaryRow>(`
      INSERT INTO beneficiaries (id, user_id, kind, label, bank_code, bank_name, account_number, account_name, internal_user_id, handle, verified_at, is_default, verification_provider, verification_status, verification_reference, verification_checked_at, verification_reason, last_used_at, archived_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `, [id, input.userId, input.kind, input.label, input.bankCode ?? null, input.bankName ?? null,
      input.accountNumber ?? null, input.accountName ?? null, input.internalUserId ?? null, input.handle ?? null,
      input.verifiedAt ?? null, false, input.verificationProvider ?? null, input.verificationStatus ?? null,
      input.verificationReference ?? null, input.verificationCheckedAt ?? null, input.verificationReason ?? null,
      now, null, now, now])
    if (!result.rows[0]) throw new Error('Unable to create beneficiary')
    return mapBeneficiaryRow(result.rows[0])
  }
  const db = getDb()
  const now = new Date().toISOString()

  let existing: BeneficiaryRow | undefined
  if (input.kind === 'bank' && input.accountNumber) {
    existing = db.prepare(`
      SELECT * FROM beneficiaries
      WHERE user_id = ? AND kind = 'bank' AND account_number = ? AND COALESCE(bank_code, '') = COALESCE(?, '')
      LIMIT 1
    `).get(input.userId, input.accountNumber, input.bankCode ?? null) as BeneficiaryRow | undefined
  }

  if (input.kind === 'internal' && input.internalUserId) {
    existing = db.prepare(`
      SELECT * FROM beneficiaries
      WHERE user_id = ? AND kind = 'internal' AND internal_user_id = ?
      LIMIT 1
    `).get(input.userId, input.internalUserId) as BeneficiaryRow | undefined
  }

  if (existing) {
    db.prepare(`
      UPDATE beneficiaries
      SET label = ?, bank_code = ?, bank_name = ?, account_number = ?, account_name = ?, internal_user_id = ?, handle = ?, verified_at = COALESCE(?, verified_at), verification_provider = COALESCE(?, verification_provider), verification_status = COALESCE(?, verification_status), verification_reference = COALESCE(?, verification_reference), verification_checked_at = COALESCE(?, verification_checked_at), verification_reason = ?, last_used_at = ?, archived_at = NULL, updated_at = ?
      WHERE id = ?
    `).run(
      input.label,
      input.bankCode ?? null,
      input.bankName ?? null,
      input.accountNumber ?? null,
      input.accountName ?? null,
      input.internalUserId ?? null,
      input.handle ?? null,
      input.verifiedAt ?? null,
      input.verificationProvider ?? null,
      input.verificationStatus ?? null,
      input.verificationReference ?? null,
      input.verificationCheckedAt ?? null,
      input.verificationReason ?? null,
      now,
      now,
      existing.id
    )
    const row = db.prepare('SELECT * FROM beneficiaries WHERE id = ? LIMIT 1').get(existing.id) as BeneficiaryRow | undefined
    if (!row) throw new Error('Unable to update beneficiary')
    return mapBeneficiaryRow(row)
  }

  const id = `ben_${randomBytes(6).toString('hex')}`
  db.prepare(`
    INSERT INTO beneficiaries (
      id, user_id, kind, label, bank_code, bank_name, account_number, account_name, internal_user_id, handle, verified_at, is_default, verification_provider, verification_status, verification_reference, verification_checked_at, verification_reason, last_used_at, archived_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.userId,
    input.kind,
    input.label,
    input.bankCode ?? null,
    input.bankName ?? null,
    input.accountNumber ?? null,
    input.accountName ?? null,
    input.internalUserId ?? null,
    input.handle ?? null,
    input.verifiedAt ?? null,
    0,
    input.verificationProvider ?? null,
    input.verificationStatus ?? null,
    input.verificationReference ?? null,
    input.verificationCheckedAt ?? null,
    input.verificationReason ?? null,
    now,
    null,
    now,
    now
  )
  const row = db.prepare('SELECT * FROM beneficiaries WHERE id = ? LIMIT 1').get(id) as BeneficiaryRow | undefined
  if (!row) throw new Error('Unable to create beneficiary')
  return mapBeneficiaryRow(row)
}

export async function getBeneficiaryById(userId: string, id: string): Promise<Beneficiary | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<BeneficiaryRow>('SELECT * FROM beneficiaries WHERE user_id = ? AND id = ? LIMIT 1', [userId, id])
    return result.rows[0] ? mapBeneficiaryRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM beneficiaries WHERE user_id = ? AND id = ? LIMIT 1').get(userId, id) as BeneficiaryRow | undefined
  return row ? mapBeneficiaryRow(row) : null
}

export async function setDefaultBeneficiary(userId: string, id: string): Promise<Beneficiary | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    return withPostgresTransaction(async client => {
      const target = await queryPostgresClient<BeneficiaryRow>(client, 'SELECT * FROM beneficiaries WHERE user_id = ? AND id = ? AND archived_at IS NULL LIMIT 1 FOR UPDATE', [userId, id])
      if (!target.rows[0]) return null
      const now = new Date().toISOString()
      await queryPostgresClient(client, 'UPDATE beneficiaries SET is_default = ?, updated_at = ? WHERE user_id = ? AND kind = ?', [false, now, userId, target.rows[0].kind])
      const updated = await queryPostgresClient<BeneficiaryRow>(client, 'UPDATE beneficiaries SET is_default = ?, updated_at = ? WHERE user_id = ? AND id = ? RETURNING *', [true, now, userId, id])
      return updated.rows[0] ? mapBeneficiaryRow(updated.rows[0]) : null
    })
  }
  const db = getDb()
  const target = db.prepare('SELECT * FROM beneficiaries WHERE user_id = ? AND id = ? AND archived_at IS NULL LIMIT 1').get(userId, id) as BeneficiaryRow | undefined
  if (!target) return null
  db.exec('BEGIN')
  try {
    db.prepare('UPDATE beneficiaries SET is_default = 0, updated_at = ? WHERE user_id = ? AND kind = ?').run(new Date().toISOString(), userId, target.kind)
    db.prepare('UPDATE beneficiaries SET is_default = 1, updated_at = ? WHERE user_id = ? AND id = ?').run(new Date().toISOString(), userId, id)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getBeneficiaryById(userId, id)
}

export async function archiveBeneficiary(userId: string, id: string): Promise<Beneficiary | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE beneficiaries SET archived_at = ?, is_default = ?, updated_at = ? WHERE user_id = ? AND id = ? AND archived_at IS NULL', [now, false, now, userId, id])
    return getBeneficiaryById(userId, id)
  }
  getDb().prepare(`
    UPDATE beneficiaries
    SET archived_at = ?, is_default = 0, updated_at = ?
    WHERE user_id = ? AND id = ? AND archived_at IS NULL
  `).run(now, now, userId, id)
  return getBeneficiaryById(userId, id)
}

export async function restoreBeneficiary(userId: string, id: string): Promise<Beneficiary | null> {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE beneficiaries SET archived_at = NULL, updated_at = ? WHERE user_id = ? AND id = ?', [now, userId, id])
    return getBeneficiaryById(userId, id)
  }
  getDb().prepare(`
    UPDATE beneficiaries
    SET archived_at = NULL, updated_at = ?
    WHERE user_id = ? AND id = ?
  `).run(now, userId, id)
  return getBeneficiaryById(userId, id)
}

export async function deleteBeneficiary(userId: string, id: string): Promise<boolean> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres('DELETE FROM beneficiaries WHERE user_id = ? AND id = ?', [userId, id])
    return (result.rowCount ?? 0) > 0
  }
  const result = getDb().prepare('DELETE FROM beneficiaries WHERE user_id = ? AND id = ?').run(userId, id)
  return Number(result.changes ?? 0) > 0
}

export async function recordBeneficiaryVerification(input: {
  beneficiaryId: string
  userId: string
  kind: BeneficiaryVerification['kind']
  provider: string
  status: BeneficiaryVerification['status']
  reference?: string
  bankCode?: string
  accountNumber?: string
  accountName?: string
  bankName?: string
  handle?: string
  errorCode?: string
  payload?: Record<string, unknown>
  reason?: string
}): Promise<BeneficiaryVerification> {
  await ensureDbReady()
  const id = `benver_${randomBytes(6).toString('hex')}`
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<BeneficiaryVerificationRow>(`
      INSERT INTO beneficiary_verifications (id, beneficiary_id, user_id, kind, provider, status, reference, bank_code, account_number, account_name, bank_name, handle, error_code, payload, reason, checked_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `, [id, input.beneficiaryId, input.userId, input.kind, input.provider, input.status,
      input.reference ?? null, input.bankCode ?? null, input.accountNumber ?? null, input.accountName ?? null,
      input.bankName ?? null, input.handle ?? null, input.errorCode ?? null,
      input.payload ? JSON.stringify(input.payload) : null, input.reason ?? null, now, now])
    if (!result.rows[0]) throw new Error('Unable to record beneficiary verification')
    return mapBeneficiaryVerificationRow(result.rows[0])
  }
  getDb().prepare(`
    INSERT INTO beneficiary_verifications (
      id, beneficiary_id, user_id, kind, provider, status, reference, bank_code, account_number, account_name, bank_name, handle, error_code, payload, reason, checked_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.beneficiaryId,
    input.userId,
    input.kind,
    input.provider,
    input.status,
    input.reference ?? null,
    input.bankCode ?? null,
    input.accountNumber ?? null,
    input.accountName ?? null,
    input.bankName ?? null,
    input.handle ?? null,
    input.errorCode ?? null,
    input.payload ? JSON.stringify(input.payload) : null,
    input.reason ?? null,
    now,
    now
  )
  const row = getDb().prepare('SELECT * FROM beneficiary_verifications WHERE id = ? LIMIT 1').get(id) as BeneficiaryVerificationRow | undefined
  if (!row) throw new Error('Unable to record beneficiary verification')
  return mapBeneficiaryVerificationRow(row)
}

export async function getSessionsForUser(userId: string): Promise<SessionRecord[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('DELETE FROM sessions WHERE expires_at <= ?', [new Date().toISOString()])
    const result = await queryPostgres<SessionRow>('SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC', [userId])
    return result.rows.map(mapSessionRow)
  }
  const db = getDb()
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString())
  const rows = db
    .prepare('SELECT * FROM sessions WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as SessionRow[]
  return rows.map(mapSessionRow)
}

export async function insertSession(session: SessionRecord) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres(`
      INSERT INTO sessions (token, user_id, expires_at, created_at, user_agent, ip_address)
      VALUES (?, ?, ?, ?, ?, ?)
    `, [session.token, session.userId, session.expiresAt, session.createdAt, session.userAgent ?? null, session.ipAddress ?? null])
    return
  }
  const db = getDb()
  db.exec('BEGIN')

  try {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString())
    db.prepare(`
      INSERT INTO sessions (token, user_id, expires_at, created_at, user_agent, ip_address)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      session.token,
      session.userId,
      session.expiresAt,
      session.createdAt,
      session.userAgent ?? null,
      session.ipAddress ?? null
    )
    const overflowRows = db
      .prepare(`
        SELECT token FROM sessions
        WHERE user_id = ?
        ORDER BY created_at DESC
        LIMIT -1 OFFSET ?
      `)
      .all(session.userId, MAX_SESSIONS_PER_USER) as Array<{ token: string }>
    for (const row of overflowRows) {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(row.token)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function createPasswordResetToken(userId: string, metadata?: { userAgent?: string; ipAddress?: string }) {
  await ensureDbReady()
  const now = new Date()
  const nowIso = now.toISOString()
  const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000).toISOString()
  const rawToken = randomBytes(24).toString('hex')
  const tokenHash = hashPasswordResetToken(rawToken)
  const id = `prt_${randomBytes(6).toString('hex')}`
  if (isPostgresEnabled()) {
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, 'DELETE FROM password_reset_tokens WHERE user_id = ?', [userId])
      await queryPostgresClient(client, `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at, used_at, user_agent, ip_address) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`, [id, userId, tokenHash, expiresAt, nowIso, metadata?.userAgent ?? null, metadata?.ipAddress ?? null])
    })
    await insertAuditLog({ userId, action: 'auth.password_reset_requested', entityType: 'user', entityId: userId, metadata: { expiresAt } })
    return { id, token: rawToken, expiresAt, createdAt: nowIso }
  }
  const db = getDb()

  db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(userId)
  db.prepare(`
    INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at, used_at, user_agent, ip_address)
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(
    id,
    userId,
    tokenHash,
    expiresAt,
    nowIso,
    metadata?.userAgent ?? null,
    metadata?.ipAddress ?? null
  )

  await insertAuditLog({
    userId,
    action: 'auth.password_reset_requested',
    entityType: 'user',
    entityId: userId,
    metadata: {
      expiresAt,
    },
  })

  return {
    id,
    token: rawToken,
    expiresAt,
    createdAt: nowIso,
  }
}

export async function getLatestEmailVerificationCreatedAt(userId: string): Promise<string | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<{ created_at: string }>(
      'SELECT created_at FROM email_verification_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 1', [userId]
    )
    return result.rows[0]?.created_at ?? null
  }
  const row = getDb().prepare(
    'SELECT created_at FROM email_verification_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 1'
  ).get(userId) as { created_at: string } | undefined
  return row?.created_at ?? null
}
export async function createEmailVerificationToken(userId: string, metadata?: { userAgent?: string; ipAddress?: string }) {
  await ensureDbReady()
  const now = new Date()
  const nowIso = now.toISOString()
  const expiresAt = new Date(now.getTime() + EMAIL_VERIFICATION_TTL_HOURS * 60 * 60 * 1000).toISOString()
  const rawToken = randomBytes(24).toString('hex')
  const tokenHash = hashEmailVerificationToken(rawToken)
  const id = `evt_${randomBytes(6).toString('hex')}`
  if (isPostgresEnabled()) {
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, 'DELETE FROM email_verification_tokens WHERE user_id = ?', [userId])
      await queryPostgresClient(client, `INSERT INTO email_verification_tokens (id, user_id, token_hash, expires_at, created_at, used_at, user_agent, ip_address) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`, [id, userId, tokenHash, expiresAt, nowIso, metadata?.userAgent ?? null, metadata?.ipAddress ?? null])
    })
    await insertAuditLog({ userId, action: 'auth.email_verification_requested', entityType: 'user', entityId: userId, metadata: { expiresAt } })
    return { id, token: rawToken, expiresAt, createdAt: nowIso }
  }
  const db = getDb()

  db.prepare('DELETE FROM email_verification_tokens WHERE user_id = ?').run(userId)
  db.prepare(`
    INSERT INTO email_verification_tokens (id, user_id, token_hash, expires_at, created_at, used_at, user_agent, ip_address)
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
  `).run(
    id,
    userId,
    tokenHash,
    expiresAt,
    nowIso,
    metadata?.userAgent ?? null,
    metadata?.ipAddress ?? null
  )

  await insertAuditLog({
    userId,
    action: 'auth.email_verification_requested',
    entityType: 'user',
    entityId: userId,
    metadata: {
      expiresAt,
    },
  })

  return {
    id,
    token: rawToken,
    expiresAt,
    createdAt: nowIso,
  }
}

export async function consumePasswordResetToken(token: string) {
  await ensureDbReady()
  const trimmed = token.trim()
  if (!trimmed) return null
  const tokenHash = hashPasswordResetToken(trimmed)
  if (isPostgresEnabled()) {
    const consumed = await withPostgresTransaction(async client => {
      const result = await queryPostgresClient<{ id: string; user_id: string; expires_at: string; used_at: string | null }>(client, 'SELECT * FROM password_reset_tokens WHERE token_hash = ? LIMIT 1 FOR UPDATE', [tokenHash])
      const row = result.rows[0]
      if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) return null
      await queryPostgresClient(client, 'UPDATE password_reset_tokens SET used_at = ? WHERE id = ?', [new Date().toISOString(), row.id])
      return { id: row.id, userId: row.user_id }
    })
    if (!consumed) return null
    await insertAuditLog({ userId: consumed.userId, action: 'auth.password_reset_consumed', entityType: 'user', entityId: consumed.userId })
    return consumed
  }
  const row = getDb()
    .prepare('SELECT * FROM password_reset_tokens WHERE token_hash = ? LIMIT 1')
    .get(tokenHash) as {
      id: string
      user_id: string
      token_hash: string
      expires_at: string
      created_at: string
      used_at: string | null
      user_agent: string | null
      ip_address: string | null
    } | undefined

  if (!row) return null
  if (row.used_at) return null
  if (new Date(row.expires_at).getTime() <= Date.now()) return null

  getDb()
    .prepare('UPDATE password_reset_tokens SET used_at = ? WHERE id = ?')
    .run(new Date().toISOString(), row.id)

  await insertAuditLog({
    userId: row.user_id,
    action: 'auth.password_reset_consumed',
    entityType: 'user',
    entityId: row.user_id,
  })

  return {
    id: row.id,
    userId: row.user_id,
  }
}

export async function consumeEmailVerificationToken(token: string) {
  await ensureDbReady()
  const trimmed = token.trim()
  if (!trimmed) return null
  const tokenHash = hashEmailVerificationToken(trimmed)
  if (isPostgresEnabled()) {
    const consumed = await withPostgresTransaction(async client => {
      const result = await queryPostgresClient<{ id: string; user_id: string; expires_at: string; used_at: string | null }>(client, 'SELECT * FROM email_verification_tokens WHERE token_hash = ? LIMIT 1 FOR UPDATE', [tokenHash])
      const row = result.rows[0]
      if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) return null
      await queryPostgresClient(client, 'UPDATE email_verification_tokens SET used_at = ? WHERE id = ?', [new Date().toISOString(), row.id])
      return { id: row.id, userId: row.user_id }
    })
    if (!consumed) return null
    await insertAuditLog({ userId: consumed.userId, action: 'auth.email_verification_consumed', entityType: 'user', entityId: consumed.userId })
    return consumed
  }
  const row = getDb()
    .prepare('SELECT * FROM email_verification_tokens WHERE token_hash = ? LIMIT 1')
    .get(tokenHash) as {
      id: string
      user_id: string
      token_hash: string
      expires_at: string
      created_at: string
      used_at: string | null
      user_agent: string | null
      ip_address: string | null
    } | undefined

  if (!row) return null
  if (row.used_at) return null
  if (new Date(row.expires_at).getTime() <= Date.now()) return null

  getDb()
    .prepare('UPDATE email_verification_tokens SET used_at = ? WHERE id = ?')
    .run(new Date().toISOString(), row.id)

  await insertAuditLog({
    userId: row.user_id,
    action: 'auth.email_verification_consumed',
    entityType: 'user',
    entityId: row.user_id,
  })

  return {
    id: row.id,
    userId: row.user_id,
  }
}

export async function activateUserAccount(userId: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE users SET "accountStatus" = ? WHERE id = ?', ['active', userId])
    await insertAuditLog({ userId, action: 'auth.email_verified', entityType: 'user', entityId: userId })
    const user = await getUserById(userId)
    if (user) await maybeApplySignupRewardsForUser(userId)
    return user
  }
  getDb().prepare('UPDATE users SET accountStatus = ? WHERE id = ?').run('active', userId)
  await insertAuditLog({
    userId,
    action: 'auth.email_verified',
    entityType: 'user',
    entityId: userId,
  })
  const user = await getUserById(userId)
  if (user) await maybeApplySignupRewardsForUser(userId)
  return user
}

export async function consumeAuthRateLimitAttempt(input: {
  action: 'login' | 'register' | 'privy_auth' | 'transaction_pin_reset' | 'forgot_password' | 'reset_password' | 'verify_email' | 'verify_email_resend' | 'device_login' | 'device_login_enroll'
  scopes: string[]
  limit: number
  windowMinutes: number
}) {
  await ensureDbReady()
  const uniqueScopes = Array.from(new Set(input.scopes.map((scope) => scope.trim()).filter(Boolean))).sort()
  if (!uniqueScopes.length) {
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: input.limit,
      blockedScope: null,
    }
  }

  if (isPostgresEnabled()) {
    const now = new Date()
    const nowIso = now.toISOString()
    const cutoffIso = new Date(now.getTime() - input.windowMinutes * 60 * 1000).toISOString()
    const retentionIso = new Date(now.getTime() - AUTH_RATE_LIMIT_RETENTION_HOURS * 60 * 60 * 1000).toISOString()
    return withPostgresTransaction(async client => {
      await queryPostgresClient(client, 'DELETE FROM auth_rate_limit_attempts WHERE created_at <= ?', [retentionIso])
      // Serialize overlapping scope checks so parallel requests cannot all pass a just-below-limit count.
      for (const scope of uniqueScopes) {
        await queryPostgresClient(client, 'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [input.action, scope])
      }
      const states = await Promise.all(uniqueScopes.map(async scope => {
        const result = await queryPostgresClient<{ count: string; oldest_created_at: string | null }>(client, 'SELECT COUNT(*) AS count, MIN(created_at) AS oldest_created_at FROM auth_rate_limit_attempts WHERE action = ? AND scope = ? AND created_at >= ?', [input.action, scope, cutoffIso])
        return { scope, count: Number(result.rows[0]?.count ?? 0), oldestCreatedAt: result.rows[0]?.oldest_created_at ?? null }
      }))
      const blocked = states.find(state => state.count >= input.limit)
      if (blocked) return { allowed: false, retryAfterSeconds: blocked.oldestCreatedAt ? Math.max(1, Math.ceil((new Date(blocked.oldestCreatedAt).getTime() + input.windowMinutes * 60 * 1000 - now.getTime()) / 1000)) : input.windowMinutes * 60, remaining: 0, blockedScope: blocked.scope }
      for (const scope of uniqueScopes) await queryPostgresClient(client, 'INSERT INTO auth_rate_limit_attempts (id, action, scope, created_at) VALUES (?, ?, ?, ?)', [`arl_${randomBytes(6).toString('hex')}`, input.action, scope, nowIso])
      return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, input.limit - (Math.max(...states.map(state => state.count), 0) + 1)), blockedScope: null }
    })
  }

  const db = getDb()
  const now = new Date()
  const nowIso = now.toISOString()
  const cutoffIso = new Date(now.getTime() - input.windowMinutes * 60 * 1000).toISOString()
  const retentionIso = new Date(now.getTime() - AUTH_RATE_LIMIT_RETENTION_HOURS * 60 * 60 * 1000).toISOString()

  db.prepare('DELETE FROM auth_rate_limit_attempts WHERE created_at <= ?').run(retentionIso)

  type ScopeState = { scope: string; count: number; oldestCreatedAt: string | null }
  const states = uniqueScopes.map((scope) => {
    const row = db
      .prepare(`
        SELECT COUNT(*) AS count, MIN(created_at) AS oldest_created_at
        FROM auth_rate_limit_attempts
        WHERE action = ? AND scope = ? AND created_at >= ?
      `)
      .get(input.action, scope, cutoffIso) as { count?: number; oldest_created_at?: string | null } | undefined
    return {
      scope,
      count: Number(row?.count ?? 0),
      oldestCreatedAt: row?.oldest_created_at ?? null,
    } satisfies ScopeState
  })

  const blockedState = states.find((state) => state.count >= input.limit)
  if (blockedState) {
    const retryAfterSeconds = blockedState.oldestCreatedAt
      ? Math.max(
        1,
        Math.ceil(
          (new Date(blockedState.oldestCreatedAt).getTime() + input.windowMinutes * 60 * 1000 - now.getTime()) / 1000
        )
      )
      : input.windowMinutes * 60
    return {
      allowed: false,
      retryAfterSeconds,
      remaining: 0,
      blockedScope: blockedState.scope,
    }
  }

  const insertAttempt = db.prepare(`
    INSERT INTO auth_rate_limit_attempts (id, action, scope, created_at)
    VALUES (?, ?, ?, ?)
  `)
  for (const scope of uniqueScopes) {
    insertAttempt.run(`arl_${randomBytes(6).toString('hex')}`, input.action, scope, nowIso)
  }

  const remaining = Math.max(0, input.limit - (Math.max(...states.map((state) => state.count), 0) + 1))
  return {
    allowed: true,
    retryAfterSeconds: 0,
    remaining,
    blockedScope: null,
  }
}

export async function clearAuthRateLimitAttempts(input: {
  action: 'login' | 'register' | 'privy_auth' | 'transaction_pin_reset' | 'forgot_password' | 'reset_password' | 'verify_email' | 'verify_email_resend' | 'device_login' | 'device_login_enroll'
  scopes: string[]
}) {
  await ensureDbReady()
  const uniqueScopes = Array.from(new Set(input.scopes.map((scope) => scope.trim()).filter(Boolean)))
  if (!uniqueScopes.length) return 0
  if (isPostgresEnabled()) {
    let removed = 0
    for (const scope of uniqueScopes) removed += (await queryPostgres('DELETE FROM auth_rate_limit_attempts WHERE action = ? AND scope = ?', [input.action, scope])).rowCount ?? 0
    return removed
  }
  const statement = getDb().prepare('DELETE FROM auth_rate_limit_attempts WHERE action = ? AND scope = ?')
  let removed = 0
  for (const scope of uniqueScopes) {
    const result = statement.run(input.action, scope) as { changes?: number }
    removed += Number(result.changes ?? 0)
  }
  return removed
}

export async function deleteSessionByToken(token: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('DELETE FROM sessions WHERE token = ?', [token])
    return
  }
  getDb().prepare('DELETE FROM sessions WHERE token = ?').run(token)
}

export type DisabledDataPlanRecord = {
  vendor: 'amigo' | 'asbdata' | 'bardetech' | 'alrahuzdata' | 'bilalsadasub' | 'flutterwave'
  networkId: number
  planId: string
  reason?: string
  disabledAt: string
  disabledBy?: string
}

async function ensureDisabledDataPlansReady() {
  const sql = `
    CREATE TABLE IF NOT EXISTS disabled_data_plans (
      vendor TEXT NOT NULL,
      network_id INTEGER NOT NULL,
      plan_id TEXT NOT NULL,
      reason TEXT,
      disabled_at TEXT NOT NULL,
      disabled_by TEXT,
      PRIMARY KEY (vendor, network_id, plan_id)
    )
  `
  if (isPostgresEnabled()) {
    await queryPostgres(sql)
    return
  }
  getDb().exec(sql)
}

export async function getDisabledDataPlans(): Promise<DisabledDataPlanRecord[]> {
  await ensureDbReady()
  await ensureDisabledDataPlansReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<{ vendor: DisabledDataPlanRecord['vendor']; network_id: number; plan_id: string; reason: string | null; disabled_at: string; disabled_by: string | null }>('SELECT * FROM disabled_data_plans ORDER BY vendor, network_id, plan_id')
    return result.rows.map(row => ({ vendor: row.vendor, networkId: Number(row.network_id), planId: row.plan_id, reason: row.reason ?? undefined, disabledAt: row.disabled_at, disabledBy: row.disabled_by ?? undefined }))
  }
  const rows = getDb().prepare('SELECT * FROM disabled_data_plans ORDER BY vendor, network_id, plan_id').all() as Array<{ vendor: DisabledDataPlanRecord['vendor']; network_id: number; plan_id: string; reason: string | null; disabled_at: string; disabled_by: string | null }>
  return rows.map(row => ({ vendor: row.vendor, networkId: Number(row.network_id), planId: row.plan_id, reason: row.reason ?? undefined, disabledAt: row.disabled_at, disabledBy: row.disabled_by ?? undefined }))
}

export async function setDataPlanDisabled(input: {
  vendor: DisabledDataPlanRecord['vendor']
  networkId: number
  planId: string
  disabled: boolean
  reason?: string
  disabledBy?: string
}) {
  await ensureDbReady()
  await ensureDisabledDataPlansReady()
  if (input.disabled) {
    const now = new Date().toISOString()
    const params = [input.vendor, input.networkId, input.planId, input.reason?.trim() || null, now, input.disabledBy ?? null]
    if (isPostgresEnabled()) await queryPostgres('INSERT INTO disabled_data_plans (vendor, network_id, plan_id, reason, disabled_at, disabled_by) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(vendor, network_id, plan_id) DO UPDATE SET reason = excluded.reason, disabled_at = excluded.disabled_at, disabled_by = excluded.disabled_by', params)
    else getDb().prepare('INSERT INTO disabled_data_plans (vendor, network_id, plan_id, reason, disabled_at, disabled_by) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(vendor, network_id, plan_id) DO UPDATE SET reason = excluded.reason, disabled_at = excluded.disabled_at, disabled_by = excluded.disabled_by').run(...params)
  } else if (isPostgresEnabled()) {
    await queryPostgres('DELETE FROM disabled_data_plans WHERE vendor = ? AND network_id = ? AND plan_id = ?', [input.vendor, input.networkId, input.planId])
  } else {
    getDb().prepare('DELETE FROM disabled_data_plans WHERE vendor = ? AND network_id = ? AND plan_id = ?').run(input.vendor, input.networkId, input.planId)
  }
  return getDisabledDataPlans()
}

export async function setDataPlansDisabled(input: {
  plans: Array<Pick<DisabledDataPlanRecord, 'vendor' | 'networkId' | 'planId'>>
  disabled: boolean
  reason?: string
  disabledBy?: string
}) {
  await ensureDbReady()
  await ensureDisabledDataPlansReady()
  const uniquePlans = Array.from(new Map(input.plans.map(plan => [`${plan.vendor}:${plan.networkId}:${plan.planId}`, plan])).values())
  const now = new Date().toISOString()

  if (isPostgresEnabled()) {
    if (input.disabled) {
      const values = uniquePlans.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')
      const params = uniquePlans.flatMap(plan => [plan.vendor, plan.networkId, plan.planId, input.reason?.trim() || null, now, input.disabledBy ?? null])
      await queryPostgres(`
        INSERT INTO disabled_data_plans (vendor, network_id, plan_id, reason, disabled_at, disabled_by)
        VALUES ${values}
        ON CONFLICT(vendor, network_id, plan_id) DO UPDATE
          SET reason = excluded.reason, disabled_at = excluded.disabled_at, disabled_by = excluded.disabled_by
      `, params)
    } else {
      const values = uniquePlans.map(() => '(?, ?, ?)').join(', ')
      const params = uniquePlans.flatMap(plan => [plan.vendor, plan.networkId, plan.planId])
      await queryPostgres(`
        DELETE FROM disabled_data_plans
        WHERE (vendor, network_id, plan_id) IN (${values})
      `, params)
    }
  } else {
    const db = getDb()
    db.exec('BEGIN')
    try {
      const statement = input.disabled
        ? db.prepare(`
            INSERT INTO disabled_data_plans (vendor, network_id, plan_id, reason, disabled_at, disabled_by)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(vendor, network_id, plan_id) DO UPDATE
              SET reason = excluded.reason, disabled_at = excluded.disabled_at, disabled_by = excluded.disabled_by
          `)
        : db.prepare('DELETE FROM disabled_data_plans WHERE vendor = ? AND network_id = ? AND plan_id = ?')
      for (const plan of uniquePlans) {
        if (input.disabled) statement.run(plan.vendor, plan.networkId, plan.planId, input.reason?.trim() || null, now, input.disabledBy ?? null)
        else statement.run(plan.vendor, plan.networkId, plan.planId)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return getDisabledDataPlans()
}

export async function isDataPlanDisabled(vendor: DisabledDataPlanRecord['vendor'], networkId: number, planId: string) {
  await ensureDbReady()
  await ensureDisabledDataPlansReady()
  if (isPostgresEnabled()) return (await queryPostgres('SELECT 1 FROM disabled_data_plans WHERE vendor = ? AND network_id = ? AND plan_id = ? LIMIT 1', [vendor, networkId, planId])).rows.length > 0
  return Boolean(getDb().prepare('SELECT 1 FROM disabled_data_plans WHERE vendor = ? AND network_id = ? AND plan_id = ? LIMIT 1').get(vendor, networkId, planId))
}

export type DisabledDataPlanCategoryRecord = {
  categoryType: DataPlanCategoryType
  categoryKey: string
  reason?: string
  disabledAt: string
  disabledBy?: string
}

async function ensureDisabledDataPlanCategoriesReady() {
  const sql = `
    CREATE TABLE IF NOT EXISTS disabled_data_plan_categories (
      category_type TEXT NOT NULL CHECK (category_type IN ('network', 'plan_type')),
      category_key TEXT NOT NULL,
      reason TEXT,
      disabled_at TEXT NOT NULL,
      disabled_by TEXT,
      PRIMARY KEY (category_type, category_key)
    )
  `
  if (isPostgresEnabled()) {
    await queryPostgres(sql)
    return
  }
  getDb().exec(sql)
}

export async function getDisabledDataPlanCategories(): Promise<DisabledDataPlanCategoryRecord[]> {
  await ensureDbReady()
  await ensureDisabledDataPlanCategoriesReady()
  const rows = isPostgresEnabled()
    ? (await queryPostgres<{ category_type: DataPlanCategoryType; category_key: string; reason: string | null; disabled_at: string; disabled_by: string | null }>(
      'SELECT category_type, category_key, reason, disabled_at, disabled_by FROM disabled_data_plan_categories ORDER BY category_type, category_key'
    )).rows
    : getDb().prepare('SELECT category_type, category_key, reason, disabled_at, disabled_by FROM disabled_data_plan_categories ORDER BY category_type, category_key').all() as Array<{
      category_type: DataPlanCategoryType; category_key: string; reason: string | null; disabled_at: string; disabled_by: string | null
    }>
  return rows.map(row => ({
    categoryType: row.category_type,
    categoryKey: row.category_key,
    reason: row.reason ?? undefined,
    disabledAt: row.disabled_at,
    disabledBy: row.disabled_by ?? undefined,
  }))
}

export async function setDataPlanCategoryDisabled(input: {
  categoryType: DataPlanCategoryType
  categoryKey: string
  disabled: boolean
  reason?: string
  disabledBy?: string
}) {
  await ensureDbReady()
  await ensureDisabledDataPlanCategoriesReady()
  if (!DATA_PLAN_CATEGORY_TYPES.includes(input.categoryType)) throw new Error('Unsupported data plan category type.')
  const categoryKey = getDataPlanCategoryKey(input.categoryType, input.categoryKey)
  if (!categoryKey || categoryKey.length > 48) throw new Error('Invalid data plan category key.')

  if (input.disabled) {
    const now = new Date().toISOString()
    const params = [input.categoryType, categoryKey, input.reason?.trim() || null, now, input.disabledBy ?? null]
    if (isPostgresEnabled()) await queryPostgres('INSERT INTO disabled_data_plan_categories (category_type, category_key, reason, disabled_at, disabled_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT (category_type, category_key) DO UPDATE SET reason = excluded.reason, disabled_at = excluded.disabled_at, disabled_by = excluded.disabled_by', params)
    else getDb().prepare('INSERT INTO disabled_data_plan_categories (category_type, category_key, reason, disabled_at, disabled_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(category_type, category_key) DO UPDATE SET reason = excluded.reason, disabled_at = excluded.disabled_at, disabled_by = excluded.disabled_by').run(...params)
  } else if (isPostgresEnabled()) {
    await queryPostgres('DELETE FROM disabled_data_plan_categories WHERE category_type = ? AND category_key = ?', [input.categoryType, categoryKey])
  } else {
    getDb().prepare('DELETE FROM disabled_data_plan_categories WHERE category_type = ? AND category_key = ?').run(input.categoryType, categoryKey)
  }
  return getDisabledDataPlanCategories()
}

export async function deleteSessionsByUserId(userId: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('DELETE FROM sessions WHERE user_id = ?', [userId])
    return
  }
  getDb().prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
}

export async function revokeUserSession(userId: string, token: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres('DELETE FROM sessions WHERE token = ? AND user_id = ?', [token, userId])
    return Number(result.rowCount ?? 0) > 0
  }
  const result = getDb()
    .prepare('DELETE FROM sessions WHERE token = ? AND user_id = ?')
    .run(token, userId) as { changes?: number }
  return Number(result.changes ?? 0) > 0
}

export async function revokeOtherUserSessions(userId: string, currentToken?: string | null) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = currentToken
      ? await queryPostgres('DELETE FROM sessions WHERE user_id = ? AND token != ?', [userId, currentToken])
      : await queryPostgres('DELETE FROM sessions WHERE user_id = ?', [userId])
    return Number(result.rowCount ?? 0)
  }
  const result = currentToken
    ? getDb()
      .prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?')
      .run(userId, currentToken) as { changes?: number }
    : getDb()
      .prepare('DELETE FROM sessions WHERE user_id = ?')
      .run(userId) as { changes?: number }
  return Number(result.changes ?? 0)
}

function mapDeviceLoginTokenRow(row: {
  id: string
  user_id: string
  token_hash: string
  previous_token_hash: string | null
  device_label: string
  platform: string
  created_at: string | Date
  last_used_at: string | Date | null
  expires_at: string | Date
  revoked_at: string | Date | null
  user_agent: string | null
  ip_address: string | null
}): DeviceLoginTokenRecord {
  const iso = (value: string | Date | null) => value == null ? null : new Date(value).toISOString()
  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    previousTokenHash: row.previous_token_hash,
    deviceLabel: row.device_label,
    platform: 'android',
    createdAt: iso(row.created_at)!,
    lastUsedAt: iso(row.last_used_at),
    expiresAt: iso(row.expires_at)!,
    revokedAt: iso(row.revoked_at),
    userAgent: row.user_agent,
    ipAddress: row.ip_address,
  }
}

export async function createDeviceLoginToken(input: DeviceLoginTokenRecord) {
  await ensureDbReady()
  const now = input.createdAt
  if (isPostgresEnabled()) {
    return withPostgresTransaction(async client => {
      const owner = await queryPostgresClient<{ id: string }>(client, 'SELECT id FROM users WHERE id = ? FOR UPDATE', [input.userId])
      if (!owner.rows[0]) return { created: false as const, reason: 'user_not_found' as const }
      const count = await queryPostgresClient<{ count: string }>(client,
        'SELECT COUNT(*) AS count FROM device_login_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?',
        [input.userId, now])
      if (Number(count.rows[0]?.count ?? 0) >= 5) return { created: false as const, reason: 'device_limit' as const }
      await queryPostgresClient(client, `
        INSERT INTO device_login_tokens
          (id, user_id, token_hash, previous_token_hash, device_label, platform, created_at, last_used_at, expires_at, revoked_at, user_agent, ip_address)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [input.id, input.userId, input.tokenHash, input.previousTokenHash ?? null, input.deviceLabel, input.platform, input.createdAt,
        input.lastUsedAt ?? null, input.expiresAt, input.revokedAt ?? null, input.userAgent ?? null, input.ipAddress ?? null])
      return { created: true as const }
    })
  }

  const db = getDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    const owner = db.prepare('SELECT id FROM users WHERE id = ?').get(input.userId)
    if (!owner) { db.exec('ROLLBACK'); return { created: false as const, reason: 'user_not_found' as const } }
    const count = db.prepare('SELECT COUNT(*) AS count FROM device_login_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?')
      .get(input.userId, now) as { count?: number } | undefined
    if (Number(count?.count ?? 0) >= 5) { db.exec('ROLLBACK'); return { created: false as const, reason: 'device_limit' as const } }
    db.prepare(`
      INSERT INTO device_login_tokens
        (id, user_id, token_hash, previous_token_hash, device_label, platform, created_at, last_used_at, expires_at, revoked_at, user_agent, ip_address)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.id, input.userId, input.tokenHash, input.previousTokenHash ?? null, input.deviceLabel, input.platform, input.createdAt,
      input.lastUsedAt ?? null, input.expiresAt, input.revokedAt ?? null, input.userAgent ?? null, input.ipAddress ?? null)
    db.exec('COMMIT')
    return { created: true as const }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function getDeviceLoginTokenById(id: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<Parameters<typeof mapDeviceLoginTokenRow>[0]>('SELECT * FROM device_login_tokens WHERE id = ? LIMIT 1', [id])
    return result.rows[0] ? mapDeviceLoginTokenRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM device_login_tokens WHERE id = ? LIMIT 1').get(id) as Parameters<typeof mapDeviceLoginTokenRow>[0] | undefined
  return row ? mapDeviceLoginTokenRow(row) : null
}

export async function listDeviceLoginTokensForUser(userId: string, now = new Date().toISOString()) {
  await ensureDbReady()
  const rows = isPostgresEnabled()
    ? (await queryPostgres<Parameters<typeof mapDeviceLoginTokenRow>[0]>(
      'SELECT * FROM device_login_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC', [userId, now])).rows
    : getDb().prepare('SELECT * FROM device_login_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC')
      .all(userId, now) as Parameters<typeof mapDeviceLoginTokenRow>[0][]
  return rows.map(mapDeviceLoginTokenRow)
}

export async function rotateDeviceLoginToken(id: string, expectedHash: string, nextHash: string, now: string, expiresAt: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<Parameters<typeof mapDeviceLoginTokenRow>[0]>(`
      UPDATE device_login_tokens SET previous_token_hash = token_hash, token_hash = ?, last_used_at = ?, expires_at = ?
      WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?
      RETURNING *
    `, [nextHash, now, expiresAt, id, expectedHash, now])
    return result.rows[0] ? mapDeviceLoginTokenRow(result.rows[0]) : null
  }
  const db = getDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = db.prepare(`
      UPDATE device_login_tokens SET previous_token_hash = token_hash, token_hash = ?, last_used_at = ?, expires_at = ?
      WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?
    `).run(nextHash, now, expiresAt, id, expectedHash, now)
    if (!result.changes) { db.exec('ROLLBACK'); return null }
    const row = db.prepare('SELECT * FROM device_login_tokens WHERE id = ?').get(id) as Parameters<typeof mapDeviceLoginTokenRow>[0] | undefined
    db.exec('COMMIT')
    return row ? mapDeviceLoginTokenRow(row) : null
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function revokeDeviceLoginTokenById(id: string, userId?: string, now = new Date().toISOString()) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = userId
      ? await queryPostgres('UPDATE device_login_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL', [now, id, userId])
      : await queryPostgres('UPDATE device_login_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [now, id])
    return Number(result.rowCount ?? 0) > 0
  }
  const result = userId
    ? getDb().prepare('UPDATE device_login_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL').run(now, id, userId)
    : getDb().prepare('UPDATE device_login_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, id)
  return Number(result.changes ?? 0) > 0
}

export async function revokeDeviceLoginTokensForUser(userId: string, now = new Date().toISOString()) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres('UPDATE device_login_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [now, userId])
    return Number(result.rowCount ?? 0)
  }
  const result = getDb().prepare('UPDATE device_login_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, userId)
  return Number(result.changes ?? 0)
}

export async function updateUserAccountStatus(input: {
  userId: string
  status: User['accountStatus']
  actorUserId?: string
  reason?: string
}) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const current = await getUserById(input.userId)
    if (!current) return null
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, 'UPDATE users SET "accountStatus" = ? WHERE id = ?', [input.status, input.userId])
      if (input.status === 'deactivated') {
        await queryPostgresClient(client, 'DELETE FROM sessions WHERE user_id = ?', [input.userId])
        await queryPostgresClient(client, 'UPDATE device_login_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [new Date().toISOString(), input.userId])
      }
    })
    await insertAuditLog({ userId: input.userId, actorUserId: input.actorUserId ?? input.userId, action: input.status === 'deactivated' ? 'account.deactivated' : 'account.reactivated', entityType: 'user', entityId: input.userId, metadata: input.reason ? { reason: input.reason } : undefined })
    return getUserById(input.userId)
  }
  const db = getDb()
  const current = await getUserById(input.userId)
  if (!current) return null

  db.exec('BEGIN')
  try {
    db.prepare('UPDATE users SET accountStatus = ? WHERE id = ?')
      .run(input.status, input.userId)

    if (input.status === 'deactivated') {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(input.userId)
      db.prepare('UPDATE device_login_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
        .run(new Date().toISOString(), input.userId)
    }

    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  await insertAuditLog({
    userId: input.userId,
    actorUserId: input.actorUserId ?? input.userId,
    action: input.status === 'deactivated' ? 'account.deactivated' : 'account.reactivated',
    entityType: 'user',
    entityId: input.userId,
    metadata: input.reason ? { reason: input.reason } : undefined,
  })

  return getUserById(input.userId)
}

export async function updateUserProfile(userId: string, updates: { name?: string; phone?: string }) {
  await ensureDbReady()
  const current = await getUserById(userId)
  if (!current) return null

  const name = typeof updates.name === 'string' && updates.name.trim() ? updates.name.trim() : current.name
  const phone = typeof updates.phone === 'string' && updates.phone.trim() ? updates.phone.trim() : current.phone
  const handle = name !== current.name ? buildHandle(name, current.email) : current.handle

  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE users SET name = ?, phone = ?, handle = ? WHERE id = ?', [name, phone, handle, userId])
    await insertAuditLog({ userId, actorUserId: userId, action: 'profile.updated', entityType: 'user', entityId: userId, metadata: { name, phone } })
    return getUserById(userId)
  }

  getDb()
    .prepare('UPDATE users SET name = ?, phone = ?, handle = ? WHERE id = ?')
    .run(name, phone, handle, userId)

  await insertAuditLog({
    userId,
    actorUserId: userId,
    action: 'profile.updated',
    entityType: 'user',
    entityId: userId,
    metadata: { name, phone },
  })

  return getUserById(userId)
}

export async function updateUserPassword(userId: string, password: string) {
  await ensureDbReady()
  const { passwordHash, passwordSalt } = createPasswordRecord(password)
  if (isPostgresEnabled()) {
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, 'UPDATE users SET "passwordHash" = ?, "passwordSalt" = ? WHERE id = ?', [passwordHash, passwordSalt, userId])
      await queryPostgresClient(client, 'UPDATE device_login_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [new Date().toISOString(), userId])
    })
    await insertAuditLog({ userId, actorUserId: userId, action: 'security.password_changed', entityType: 'user', entityId: userId })
    return
  }
  const db = getDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('UPDATE users SET passwordHash = ?, passwordSalt = ? WHERE id = ?').run(passwordHash, passwordSalt, userId)
    db.prepare('UPDATE device_login_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), userId)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  await insertAuditLog({
    userId,
    actorUserId: userId,
    action: 'security.password_changed',
    entityType: 'user',
    entityId: userId,
  })
}

export async function insertNotification(notification: NotificationRecord) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, `
        INSERT INTO notifications (id, user_id, title, message, type, read, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, [notification.id, notification.userId, notification.title, notification.message,
        notification.type, notification.read, notification.createdAt])
      await queryPostgresClient(client, `
        DELETE FROM notifications
        WHERE id IN (
          SELECT id FROM notifications
          WHERE user_id = ? ORDER BY created_at DESC OFFSET 20
        )
      `, [notification.userId])
    })
    return
  }
  const db = getDb()
  db.exec('BEGIN')

  try {
    db.prepare(`
      INSERT INTO notifications (id, user_id, title, message, type, read, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      notification.id,
      notification.userId,
      notification.title,
      notification.message,
      notification.type,
      notification.read ? 1 : 0,
      notification.createdAt
    )

    db.prepare(`
      DELETE FROM notifications
      WHERE id IN (
        SELECT id FROM notifications
        WHERE user_id = ?
        ORDER BY created_at DESC
        LIMIT -1 OFFSET 20
      )
    `).run(notification.userId)

    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export async function getNotificationsForUser(userId: string): Promise<NotificationRecord[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<NotificationRow>(
      'SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC', [userId]
    )
    return result.rows.map(mapNotificationRow)
  }
  const rows = getDb()
    .prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as NotificationRow[]
  return rows.map(mapNotificationRow)
}

export async function upsertPushToken(input: {
  userId: string
  token: string
  platform: PushTokenRecord['platform']
}): Promise<void> {
  await ensureDbReady()
  const now = new Date().toISOString()

  if (isPostgresEnabled()) {
    await queryPostgres(`
      INSERT INTO push_tokens (id, user_id, token, platform, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, token) DO UPDATE SET
        platform = excluded.platform, last_seen_at = excluded.last_seen_at
    `, [`pt_${randomBytes(6).toString('hex')}`, input.userId, input.token, input.platform, now, now])
    return
  }

  getDb()
    .prepare(`
      INSERT INTO push_tokens (id, user_id, token, platform, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, token) DO UPDATE SET
        platform = excluded.platform,
        last_seen_at = excluded.last_seen_at
    `)
    .run(`pt_${randomBytes(6).toString('hex')}`, input.userId, input.token, input.platform, now, now)
}

export async function getPushTokensByUserId(userId: string): Promise<PushTokenRecord[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<PushTokenRow>(
      'SELECT * FROM push_tokens WHERE user_id = ? ORDER BY last_seen_at DESC', [userId]
    )
    return result.rows.map(mapPushTokenRow)
  }
  const rows = getDb()
    .prepare('SELECT * FROM push_tokens WHERE user_id = ? ORDER BY last_seen_at DESC')
    .all(userId) as PushTokenRow[]
  return rows.map(mapPushTokenRow)
}

export async function deletePushToken(userId: string, token: string): Promise<void> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('DELETE FROM push_tokens WHERE user_id = ? AND token = ?', [userId, token])
    return
  }
  getDb().prepare('DELETE FROM push_tokens WHERE user_id = ? AND token = ?').run(userId, token)
}

export async function listRecentNotifications(limit = 80): Promise<Array<NotificationRecord & {
  userName?: string
  userEmail?: string
  userPhone?: string
}>> {
  await ensureDbReady()
  const safeLimit = Math.max(1, Math.min(200, limit))
  if (isPostgresEnabled()) {
    const result = await queryPostgres<NotificationRow & {
      user_name?: string | null
      user_email?: string | null
      user_phone?: string | null
    }>(`
      SELECT n.id, n.user_id, n.title, n.message, n.type, n.read, n.created_at,
             u.name AS user_name, u.email AS user_email, u.phone AS user_phone
      FROM notifications n LEFT JOIN users u ON u.id = n.user_id
      ORDER BY n.created_at DESC LIMIT ?
    `, [safeLimit])
    return result.rows.map(row => ({
      ...mapNotificationRow(row), userName: row.user_name ?? undefined,
      userEmail: row.user_email ?? undefined, userPhone: row.user_phone ?? undefined,
    }))
  }
  const rows = getDb()
    .prepare(`
      SELECT
        n.id,
        n.user_id,
        n.title,
        n.message,
        n.type,
        n.read,
        n.created_at,
        u.name AS user_name,
        u.email AS user_email,
        u.phone AS user_phone
      FROM notifications n
      LEFT JOIN users u ON u.id = n.user_id
      ORDER BY n.created_at DESC
      LIMIT ?
    `)
    .all(safeLimit) as Array<NotificationRow & {
      user_name?: string | null
      user_email?: string | null
      user_phone?: string | null
    }>

  return rows.map(row => ({
    ...mapNotificationRow(row),
    userName: row.user_name ?? undefined,
    userEmail: row.user_email ?? undefined,
    userPhone: row.user_phone ?? undefined,
  }))
}

export async function getCryptoAssets(options?: { forceRefresh?: boolean; liveOnly?: boolean }): Promise<CryptoAsset[]> {
  await ensureDbReady()
  const rows = isPostgresEnabled()
    ? (await queryPostgres<CryptoPairRow>('SELECT * FROM crypto_pairs WHERE is_active <> 0')).rows
    : getDb().prepare('SELECT * FROM crypto_pairs WHERE is_active = 1').all() as CryptoPairRow[]
  const persistedAssets = rows.map(mapCryptoPairRow)
  const shouldRefresh = options?.forceRefresh === true || persistedAssets.some(asset =>
    asset.marketSnapshotSource !== 'live' || !isCryptoMarketSnapshotFresh(asset.marketPriceUpdatedAt)
  )
  if (CRYPTO_MARKET_LOGGING_ENABLED) {
    console.log('[crypto-assets] getCryptoAssets', JSON.stringify({
      forceRefresh: options?.forceRefresh === true,
      liveOnly: options?.liveOnly === true,
      shouldRefresh,
      persistedAssets: persistedAssets.map(asset => ({
        id: asset.id,
        snapshotSource: asset.marketSnapshotSource ?? null,
        updatedAt: asset.marketPriceUpdatedAt ?? null,
      })),
    }))
  }
  if (!shouldRefresh) {
    return persistedAssets.map(mapPersistedCryptoSnapshot).sort((a, b) => a.marketRate - b.marketRate)
  }

  return await refreshCryptoAssetsSingleFlight(persistedAssets, { liveOnly: options?.liveOnly })
}

export async function getCryptoAssetsForAdmin(): Promise<CryptoAsset[]> {
  await ensureDbReady()
  const rows = isPostgresEnabled()
    ? (await queryPostgres<CryptoPairRow>('SELECT * FROM crypto_pairs ORDER BY symbol ASC, network ASC')).rows
    : getDb().prepare('SELECT * FROM crypto_pairs ORDER BY symbol ASC, network ASC').all() as CryptoPairRow[]
  const assets = rows.map(mapCryptoPairRow)
  const shouldRefresh = assets.some(asset => asset.marketSnapshotSource !== 'live' || !isCryptoMarketSnapshotFresh(asset.marketPriceUpdatedAt))
  if (shouldRefresh) return refreshCryptoAssetsSingleFlight(assets)
  return assets.map(mapPersistedCryptoSnapshot).sort((a, b) => a.marketRate - b.marketRate)
}

export type CryptoTradingSettings = {
  buysEnabled: boolean
  sellsEnabled: boolean
  quickActionEnabled: boolean
  flutterwaveAccountsVisible: boolean
  minimumSweepUsd: number
  updatedBy?: string
  updatedAt: string
}

export type SystemUpgradeSettings = {
  enabled: boolean
  updatedBy?: string
  updatedAt: string
}

export async function getSystemUpgradeSettings(): Promise<SystemUpgradeSettings> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<{ enabled: boolean; updated_by: string | null; updated_at: string }>(
      'SELECT enabled, updated_by, updated_at FROM system_upgrade_settings WHERE id = ? LIMIT 1', [1]
    )
    const row = result.rows[0]
    return row
      ? { enabled: Boolean(row.enabled), updatedBy: row.updated_by ?? undefined, updatedAt: row.updated_at }
      : { enabled: false, updatedAt: new Date(0).toISOString() }
  }
  const row = getDb().prepare('SELECT enabled, updated_by, updated_at FROM system_upgrade_settings WHERE id = 1').get() as {
    enabled: number; updated_by: string | null; updated_at: string
  } | undefined
  return row
    ? { enabled: Boolean(row.enabled), updatedBy: row.updated_by ?? undefined, updatedAt: row.updated_at }
    : { enabled: false, updatedAt: new Date(0).toISOString() }
}

export async function updateSystemUpgradeSettings(input: { enabled: boolean; updatedBy: string }): Promise<SystemUpgradeSettings> {
  await ensureDbReady()
  const updatedAt = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`
      INSERT INTO system_upgrade_settings (id, enabled, updated_by, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `, [1, input.enabled, input.updatedBy, updatedAt])
  } else {
    getDb().prepare(`
      INSERT INTO system_upgrade_settings (id, enabled, updated_by, updated_at)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `).run(input.enabled ? 1 : 0, input.updatedBy, updatedAt)
  }
  return { enabled: input.enabled, updatedBy: input.updatedBy, updatedAt }
}

export async function getCryptoTradingSettings(): Promise<CryptoTradingSettings> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<{ buys_enabled: boolean; sells_enabled: boolean; quick_action_enabled: boolean; flutterwave_accounts_visible: boolean; minimum_sweep_usd: number | string; updated_by: string | null; updated_at: string }>(
      'SELECT buys_enabled, sells_enabled, quick_action_enabled, flutterwave_accounts_visible, minimum_sweep_usd, updated_by, updated_at FROM crypto_trading_settings WHERE id = ? LIMIT 1', [1]
    )
    const row = result.rows[0]
    return row
      ? { buysEnabled: Boolean(row.buys_enabled), sellsEnabled: Boolean(row.sells_enabled), quickActionEnabled: Boolean(row.quick_action_enabled), flutterwaveAccountsVisible: Boolean(row.flutterwave_accounts_visible), minimumSweepUsd: Number(row.minimum_sweep_usd), updatedBy: row.updated_by ?? undefined, updatedAt: row.updated_at }
      : { buysEnabled: true, sellsEnabled: true, quickActionEnabled: true, flutterwaveAccountsVisible: false, minimumSweepUsd: 5, updatedAt: new Date(0).toISOString() }
  }
  const row = getDb().prepare('SELECT buys_enabled, sells_enabled, quick_action_enabled, flutterwave_accounts_visible, minimum_sweep_usd, updated_by, updated_at FROM crypto_trading_settings WHERE id = 1').get() as {
    buys_enabled: number; sells_enabled: number; quick_action_enabled: number; flutterwave_accounts_visible: number; minimum_sweep_usd: number; updated_by: string | null; updated_at: string
  } | undefined
  return row
    ? { buysEnabled: Boolean(row.buys_enabled), sellsEnabled: Boolean(row.sells_enabled), quickActionEnabled: Boolean(row.quick_action_enabled), flutterwaveAccountsVisible: Boolean(row.flutterwave_accounts_visible), minimumSweepUsd: Number(row.minimum_sweep_usd), updatedBy: row.updated_by ?? undefined, updatedAt: row.updated_at }
    : { buysEnabled: true, sellsEnabled: true, quickActionEnabled: true, flutterwaveAccountsVisible: false, minimumSweepUsd: 5, updatedAt: new Date(0).toISOString() }
}

export async function updateCryptoTradingSettings(input: { buysEnabled?: boolean; sellsEnabled?: boolean; quickActionEnabled?: boolean; flutterwaveAccountsVisible?: boolean; minimumSweepUsd?: number; updatedBy: string }) {
  const current = await getCryptoTradingSettings()
  const next = {
    buysEnabled: input.buysEnabled ?? current.buysEnabled,
    sellsEnabled: input.sellsEnabled ?? current.sellsEnabled,
    quickActionEnabled: input.quickActionEnabled ?? current.quickActionEnabled,
    flutterwaveAccountsVisible: input.flutterwaveAccountsVisible ?? current.flutterwaveAccountsVisible,
    minimumSweepUsd: input.minimumSweepUsd ?? current.minimumSweepUsd,
    updatedBy: input.updatedBy,
    updatedAt: new Date().toISOString(),
  }
  if (isPostgresEnabled()) {
    await queryPostgres(`
      INSERT INTO crypto_trading_settings (id, buys_enabled, sells_enabled, quick_action_enabled, flutterwave_accounts_visible, minimum_sweep_usd, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET buys_enabled = excluded.buys_enabled, sells_enabled = excluded.sells_enabled,
        quick_action_enabled = excluded.quick_action_enabled,
        flutterwave_accounts_visible = excluded.flutterwave_accounts_visible,
        minimum_sweep_usd = excluded.minimum_sweep_usd,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `, [1, next.buysEnabled, next.sellsEnabled, next.quickActionEnabled, next.flutterwaveAccountsVisible, next.minimumSweepUsd, next.updatedBy, next.updatedAt])
  } else {
    getDb().prepare(`
      INSERT INTO crypto_trading_settings (id, buys_enabled, sells_enabled, quick_action_enabled, flutterwave_accounts_visible, minimum_sweep_usd, updated_by, updated_at)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET buys_enabled = excluded.buys_enabled, sells_enabled = excluded.sells_enabled,
        quick_action_enabled = excluded.quick_action_enabled,
        flutterwave_accounts_visible = excluded.flutterwave_accounts_visible,
        minimum_sweep_usd = excluded.minimum_sweep_usd,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `).run(next.buysEnabled ? 1 : 0, next.sellsEnabled ? 1 : 0, next.quickActionEnabled ? 1 : 0, next.flutterwaveAccountsVisible ? 1 : 0, next.minimumSweepUsd, next.updatedBy, next.updatedAt)
  }
  return next
}

export async function getEffectiveCryptoAssets(options?: { forceRefresh?: boolean; liveOnly?: boolean }) {
  const [assets, settings] = await Promise.all([getCryptoAssets(options), getCryptoTradingSettings()])
  return assets.map(asset => ({
    ...asset,
    buyEnabled: asset.buyEnabled !== false && settings.buysEnabled,
    sellEnabled: asset.sellEnabled !== false && settings.sellsEnabled,
  }))
}

export async function assertCryptoActionEnabled(asset: CryptoAsset, side: 'buy' | 'sell') {
  const settings = await getCryptoTradingSettings()
  const enabled = side === 'buy'
    ? settings.buysEnabled && asset.buyEnabled !== false
    : settings.sellsEnabled && asset.sellEnabled !== false
  if (!enabled) {
    throw new Error(side === 'buy'
      ? `${asset.symbol} buys are temporarily unavailable.`
      : `${asset.symbol} sells are temporarily unavailable.`)
  }
}

export async function getCryptoAssetById(id: string): Promise<CryptoAsset | null> {
  await ensureDbReady()
  const row = isPostgresEnabled()
    ? (await queryPostgres<CryptoPairRow>('SELECT * FROM crypto_pairs WHERE id = ? LIMIT 1', [id])).rows[0]
    : getDb().prepare('SELECT * FROM crypto_pairs WHERE id = ? LIMIT 1').get(id) as CryptoPairRow | undefined
  if (!row) return null
  const persistedAsset = mapCryptoPairRow(row)
  const [asset] = persistedAsset.marketSnapshotSource === 'live' && isCryptoMarketSnapshotFresh(persistedAsset.marketPriceUpdatedAt)
    ? [mapPersistedCryptoSnapshot(persistedAsset)]
    : await hydrateCryptoAssetPricing([persistedAsset])
  if (asset) await persistCryptoMarketSnapshots([asset])
  return asset ?? null
}

export async function getPersistedCryptoMarketSnapshots(ids: string[]): Promise<CryptoAsset[]> {
  await ensureDbReady()
  const pairIds = [...new Set(ids.filter(Boolean))].slice(0, 50)
  if (pairIds.length === 0) return []
  const placeholders = pairIds.map(() => '?').join(', ')
  const sql = `SELECT * FROM crypto_pairs WHERE id IN (${placeholders})`
  const rows = isPostgresEnabled()
    ? (await queryPostgres<CryptoPairRow>(sql, pairIds)).rows
    : getDb().prepare(sql).all(...pairIds) as CryptoPairRow[]
  return rows.map(mapCryptoPairRow)
}

export async function getCryptoAssetBySymbol(symbol: string): Promise<CryptoAsset | null> {
  await ensureDbReady()
  const row = isPostgresEnabled()
    ? (await queryPostgres<CryptoPairRow>('SELECT * FROM crypto_pairs WHERE symbol = ? AND is_active <> 0 LIMIT 1', [symbol])).rows[0]
    : getDb().prepare('SELECT * FROM crypto_pairs WHERE symbol = ? AND is_active = 1 LIMIT 1').get(symbol) as CryptoPairRow | undefined
  if (!row) return null
  const persistedAsset = mapCryptoPairRow(row)
  const [asset] = persistedAsset.marketSnapshotSource === 'live' && isCryptoMarketSnapshotFresh(persistedAsset.marketPriceUpdatedAt)
    ? [mapPersistedCryptoSnapshot(persistedAsset)]
    : await hydrateCryptoAssetPricing([persistedAsset])
  if (asset) await persistCryptoMarketSnapshots([asset])
  return asset ?? null
}

export async function refreshCryptoMarketSnapshots(): Promise<CryptoAsset[]> {
  await ensureDbReady()
  const rows = isPostgresEnabled()
    ? (await queryPostgres<CryptoPairRow>('SELECT * FROM crypto_pairs WHERE is_active <> 0')).rows
    : getDb().prepare('SELECT * FROM crypto_pairs WHERE is_active = 1').all() as CryptoPairRow[]
  return await refreshCryptoAssetsSingleFlight(rows.map(mapCryptoPairRow))
}

export function ensureCryptoMarketAutoRefreshScheduler() {
  const state = getCryptoMarketSchedulerState()
  if (state.interval) return

  state.interval = setInterval(() => {
    void kickCryptoMarketRefresh().catch(error => {
      if (CRYPTO_MARKET_LOGGING_ENABLED) {
        console.error('[crypto-market] scheduler.error', error)
      }
    })
  }, 30_000)
}

export async function kickCryptoMarketRefresh() {
  const state = getCryptoMarketSchedulerState()
  if (state.kickPromise) return await state.kickPromise

  const promise = refreshCryptoMarketSnapshots()
  state.kickPromise = promise

  try {
    return await promise
  } finally {
    if (state.kickPromise === promise) {
      state.kickPromise = undefined
    }
  }
}

export async function createCryptoQuote(input: {
  userId: string
  pairId: CryptoAsset['id']
  side: 'buy' | 'sell'
  amountNgn: number
  unitRate?: number
  cryptoAmount?: number
  providerPayload?: Record<string, unknown>
}) {
  await ensureDbReady()
  const asset = await getCryptoAssetById(input.pairId)
  if (!asset || asset.isActive === false) {
    throw new Error('Unsupported crypto pair.')
  }
  await assertCryptoActionEnabled(asset, input.side)

  const unitRate = input.unitRate ?? (input.side === 'buy' ? asset.buyRate : asset.sellRate)
  const cryptoAmount = input.cryptoAmount ?? (input.amountNgn / unitRate)
  // Gas recovery applies to crypto buys only. Deposits/sells credit the displayed sell rate in full.
  const networkFeeNgn = input.side === 'buy' ? getCryptoNetworkFeeNgn(asset, 'buy') : 0
  const now = new Date()
  const quoteTtlSeconds = getEffectiveQuoteTtlSeconds(asset.id, asset.quoteTtlSeconds)
  const expiresAt = new Date(now.getTime() + quoteTtlSeconds * 1000).toISOString()
  const id = `cq_${randomBytes(6).toString('hex')}`

  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoQuoteRow>(`
      INSERT INTO crypto_quotes (id, user_id, pair_id, side, amount_ngn, crypto_amount, unit_rate, network_fee_ngn, provider_payload, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `, [id, input.userId, input.pairId, input.side, input.amountNgn, cryptoAmount, unitRate,
      networkFeeNgn, input.providerPayload ? JSON.stringify(input.providerPayload) : null, expiresAt, now.toISOString()])
    const row = result.rows[0]
    if (!row) throw new Error('Unable to create quote.')
    return { asset, quote: mapCryptoQuoteRow(row) }
  }

  getDb().prepare(`
    INSERT INTO crypto_quotes (
      id, user_id, pair_id, side, amount_ngn, crypto_amount, unit_rate, network_fee_ngn, provider_payload, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.userId,
    input.pairId,
    input.side,
    input.amountNgn,
    cryptoAmount,
    unitRate,
    networkFeeNgn,
    input.providerPayload ? JSON.stringify(input.providerPayload) : null,
    expiresAt,
    now.toISOString()
  )

  const row = getDb().prepare('SELECT * FROM crypto_quotes WHERE id = ? LIMIT 1').get(id) as CryptoQuoteRow | undefined
  if (!row) throw new Error('Unable to create quote.')
  return { asset, quote: mapCryptoQuoteRow(row) }
}

export async function getCryptoQuoteById(id: string): Promise<CryptoQuote | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoQuoteRow>('SELECT * FROM crypto_quotes WHERE id = ? LIMIT 1', [id])
    return result.rows[0] ? mapCryptoQuoteRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM crypto_quotes WHERE id = ? LIMIT 1').get(id) as CryptoQuoteRow | undefined
  return row ? mapCryptoQuoteRow(row) : null
}

export async function createCryptoOrder(input: {
  userId: string
  transactionId: string
  quoteId: string
  pairId: CryptoOrder['pairId']
  side: 'buy' | 'sell'
  amountNgn: number
  cryptoAmount: number
  unitRate: number
  destinationType: CryptoOrder['destinationType']
  destinationLabel?: string
  walletAddress?: string
  exchange?: string
  provider?: CryptoOrder['provider']
  providerOrderId?: string
  providerStatus?: string
  providerReference?: string
  providerPayload?: Record<string, unknown>
  executionRail?: CryptoOrder['executionRail']
  executionStatus?: CryptoOrder['executionStatus']
  executionReference?: string
  destinationTxHash?: string
  expiresAt?: string
  fulfilledAt?: string
  webhookReceivedAt?: string
  status?: CryptoOrder['status']
}) {
  await ensureDbReady()
  const now = new Date().toISOString()
  const id = `co_${randomBytes(6).toString('hex')}`
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoOrderRow>(`
      INSERT INTO crypto_orders (id, user_id, transaction_id, quote_id, pair_id, side, amount_ngn, crypto_amount, unit_rate, destination_type, destination_label, wallet_address, exchange, provider, provider_order_id, provider_status, provider_reference, provider_payload, execution_rail, execution_status, execution_reference, destination_tx_hash, expires_at, fulfilled_at, webhook_received_at, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `, [id, input.userId, input.transactionId, input.quoteId, input.pairId, input.side, input.amountNgn,
      input.cryptoAmount, input.unitRate, input.destinationType, input.destinationLabel ?? null,
      input.walletAddress ?? null, input.exchange ?? null, input.provider ?? null, input.providerOrderId ?? null,
      input.providerStatus ?? null, input.providerReference ?? null,
      input.providerPayload ? JSON.stringify(input.providerPayload) : null, input.executionRail ?? null,
      input.executionStatus ?? null, input.executionReference ?? null, input.destinationTxHash ?? null,
      input.expiresAt ?? null, input.fulfilledAt ?? null, input.webhookReceivedAt ?? null,
      input.status ?? 'fulfilled', now, now])
    const row = result.rows[0]
    if (!row) throw new Error('Unable to create crypto order.')
    return mapCryptoOrderRow(row)
  }
  getDb().prepare(`
    INSERT INTO crypto_orders (
      id, user_id, transaction_id, quote_id, pair_id, side, amount_ngn, crypto_amount, unit_rate, destination_type, destination_label, wallet_address, exchange, provider, provider_order_id, provider_status, provider_reference, provider_payload, execution_rail, execution_status, execution_reference, destination_tx_hash, expires_at, fulfilled_at, webhook_received_at, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.userId,
    input.transactionId,
    input.quoteId,
    input.pairId,
    input.side,
    input.amountNgn,
    input.cryptoAmount,
    input.unitRate,
    input.destinationType,
    input.destinationLabel ?? null,
    input.walletAddress ?? null,
    input.exchange ?? null,
    input.provider ?? null,
    input.providerOrderId ?? null,
    input.providerStatus ?? null,
    input.providerReference ?? null,
    input.providerPayload ? JSON.stringify(input.providerPayload) : null,
    input.executionRail ?? null,
    input.executionStatus ?? null,
    input.executionReference ?? null,
    input.destinationTxHash ?? null,
    input.expiresAt ?? null,
    input.fulfilledAt ?? null,
    input.webhookReceivedAt ?? null,
    input.status ?? 'fulfilled',
    now,
    now
  )

  const row = getDb().prepare('SELECT * FROM crypto_orders WHERE id = ? LIMIT 1').get(id) as CryptoOrderRow | undefined
  if (!row) throw new Error('Unable to create crypto order.')
  return mapCryptoOrderRow(row)
}

export async function updateCryptoOrderExecution(input: {
  id: string
  executionRail?: CryptoOrder['executionRail'] | null
  executionStatus?: CryptoOrder['executionStatus'] | null
  executionReference?: string | null
  destinationTxHash?: string | null
}) {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`
      UPDATE crypto_orders SET execution_rail = COALESCE(?, execution_rail), execution_status = COALESCE(?, execution_status),
      execution_reference = COALESCE(?, execution_reference), destination_tx_hash = COALESCE(?, destination_tx_hash), updated_at = ? WHERE id = ?
    `, [input.executionRail ?? null, input.executionStatus ?? null, input.executionReference ?? null,
      input.destinationTxHash ?? null, now, input.id])
    return getCryptoOrderById(input.id)
  }
  getDb().prepare(`
    UPDATE crypto_orders
    SET execution_rail = COALESCE(?, execution_rail),
        execution_status = COALESCE(?, execution_status),
        execution_reference = COALESCE(?, execution_reference),
        destination_tx_hash = COALESCE(?, destination_tx_hash),
        updated_at = ?
    WHERE id = ?
  `).run(
    input.executionRail ?? null,
    input.executionStatus ?? null,
    input.executionReference ?? null,
    input.destinationTxHash ?? null,
    now,
    input.id
  )
  return getCryptoOrderById(input.id)
}

export async function getCryptoOrderByTransactionId(transactionId: string): Promise<CryptoOrder | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoOrderRow>('SELECT * FROM crypto_orders WHERE transaction_id = ? LIMIT 1', [transactionId])
    return result.rows[0] ? mapCryptoOrderRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM crypto_orders WHERE transaction_id = ? LIMIT 1').get(transactionId) as CryptoOrderRow | undefined
  return row ? mapCryptoOrderRow(row) : null
}

export async function getCryptoOrdersByTransactionIds(transactionIds: string[]) {
  await ensureDbReady()
  const ids = [...new Set(transactionIds.filter(Boolean))].slice(0, 500)
  if (ids.length === 0) return []
  const placeholders = ids.map(() => '?').join(', ')
  if (isPostgresEnabled()) {
    return (await queryPostgres<CryptoOrderRow>(`SELECT * FROM crypto_orders WHERE transaction_id IN (${placeholders})`, ids)).rows.map(mapCryptoOrderRow)
  }
  return (getDb().prepare(`SELECT * FROM crypto_orders WHERE transaction_id IN (${placeholders})`).all(...ids) as CryptoOrderRow[]).map(mapCryptoOrderRow)
}

export async function getCryptoOrderByProviderReference(providerReference: string): Promise<CryptoOrder | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoOrderRow>('SELECT * FROM crypto_orders WHERE provider_reference = ? LIMIT 1', [providerReference])
    return result.rows[0] ? mapCryptoOrderRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM crypto_orders WHERE provider_reference = ? LIMIT 1').get(providerReference) as CryptoOrderRow | undefined
  return row ? mapCryptoOrderRow(row) : null
}

export async function getCryptoOrderByProviderOrderId(providerOrderId: string): Promise<CryptoOrder | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoOrderRow>('SELECT * FROM crypto_orders WHERE provider_order_id = ? LIMIT 1', [providerOrderId])
    return result.rows[0] ? mapCryptoOrderRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM crypto_orders WHERE provider_order_id = ? LIMIT 1').get(providerOrderId) as CryptoOrderRow | undefined
  return row ? mapCryptoOrderRow(row) : null
}

export async function getCryptoOrderById(id: string): Promise<CryptoOrder | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoOrderRow>('SELECT * FROM crypto_orders WHERE id = ? LIMIT 1', [id])
    return result.rows[0] ? mapCryptoOrderRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM crypto_orders WHERE id = ? LIMIT 1').get(id) as CryptoOrderRow | undefined
  return row ? mapCryptoOrderRow(row) : null
}

export async function listCryptoOrders(input?: { status?: CryptoOrder['status']; pairId?: string; side?: CryptoOrder['side']; limit?: number }) {
  await ensureDbReady()
  const limit = Math.max(1, Math.min(100, input?.limit ?? 50))
  const where: string[] = []
  const args: Array<string | number> = []

  if (input?.status) {
    where.push('status = ?')
    args.push(input.status)
  }
  if (input?.pairId?.trim()) {
    where.push('pair_id = ?')
    args.push(input.pairId.trim())
  }
  if (input?.side) {
    where.push('side = ?')
    args.push(input.side)
  }

  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoOrderRow>(`
      SELECT * FROM crypto_orders ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC LIMIT ?
    `, [...args, limit])
    return result.rows.map(mapCryptoOrderRow)
  }

  const rows = getDb().prepare(`
    SELECT * FROM crypto_orders
    ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY created_at DESC
    LIMIT ?
  `).all(...args, limit) as CryptoOrderRow[]

  return rows.map(mapCryptoOrderRow)
}

export async function listCryptoOrdersByUser(userId: string, input?: { status?: CryptoOrder['status']; pairId?: string; side?: CryptoOrder['side']; limit?: number }) {
  await ensureDbReady()
  const limit = Math.max(1, Math.min(100, input?.limit ?? 50))
  const where: string[] = ['user_id = ?']
  const args: Array<string | number> = [userId]

  if (input?.status) {
    where.push('status = ?')
    args.push(input.status)
  }
  if (input?.pairId?.trim()) {
    where.push('pair_id = ?')
    args.push(input.pairId.trim())
  }
  if (input?.side) {
    where.push('side = ?')
    args.push(input.side)
  }

  if (isPostgresEnabled()) {
    const result = await queryPostgres<CryptoOrderRow>(`
      SELECT * FROM crypto_orders WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?
    `, [...args, limit])
    return result.rows.map(mapCryptoOrderRow)
  }

  const rows = getDb().prepare(`
    SELECT * FROM crypto_orders
    WHERE ${where.join(' AND ')}
    ORDER BY created_at DESC
    LIMIT ?
  `).all(...args, limit) as CryptoOrderRow[]

  return rows.map(mapCryptoOrderRow)
}

export async function updateCryptoOrderStatus(id: string, status: CryptoOrder['status']) {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`UPDATE crypto_orders SET status = ?, fulfilled_at = CASE WHEN ? = 'fulfilled' THEN COALESCE(fulfilled_at, ?) ELSE fulfilled_at END, updated_at = ? WHERE id = ?`, [status, status, now, now, id])
    return getCryptoOrderById(id)
  }
  getDb().prepare(`
    UPDATE crypto_orders
    SET status = ?,
        fulfilled_at = CASE WHEN ? = 'fulfilled' THEN COALESCE(fulfilled_at, ?) ELSE fulfilled_at END,
        updated_at = ?
    WHERE id = ?
  `).run(status, status, now, now, id)
  return getCryptoOrderById(id)
}

export async function updateCryptoOrderProviderState(input: {
  id: string
  provider?: CryptoOrder['provider']
  providerOrderId?: string | null
  providerStatus?: string | null
  providerReference?: string | null
  providerPayload?: Record<string, unknown> | null
  expiresAt?: string | null
  webhookReceivedAt?: string | null
  status?: CryptoOrder['status']
}) {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`
      UPDATE crypto_orders SET provider = COALESCE(?, provider), provider_order_id = COALESCE(?, provider_order_id),
      provider_status = COALESCE(?, provider_status), provider_reference = COALESCE(?, provider_reference),
      provider_payload = COALESCE(?, provider_payload), expires_at = COALESCE(?, expires_at),
      webhook_received_at = COALESCE(?, webhook_received_at), status = COALESCE(?, status),
      fulfilled_at = CASE WHEN COALESCE(?, status) = 'fulfilled' THEN COALESCE(fulfilled_at, ?) ELSE fulfilled_at END,
      updated_at = ? WHERE id = ?
    `, [input.provider ?? null, input.providerOrderId ?? null, input.providerStatus ?? null,
      input.providerReference ?? null, input.providerPayload === undefined ? null : JSON.stringify(input.providerPayload),
      input.expiresAt ?? null, input.webhookReceivedAt ?? null, input.status ?? null, input.status ?? null, now, now, input.id])
    return getCryptoOrderById(input.id)
  }
  getDb().prepare(`
    UPDATE crypto_orders
    SET provider = COALESCE(?, provider),
        provider_order_id = COALESCE(?, provider_order_id),
        provider_status = COALESCE(?, provider_status),
        provider_reference = COALESCE(?, provider_reference),
        provider_payload = COALESCE(?, provider_payload),
        expires_at = COALESCE(?, expires_at),
        webhook_received_at = COALESCE(?, webhook_received_at),
        status = COALESCE(?, status),
        fulfilled_at = CASE WHEN COALESCE(?, status) = 'fulfilled' THEN COALESCE(fulfilled_at, ?) ELSE fulfilled_at END,
        updated_at = ?
    WHERE id = ?
  `).run(
    input.provider ?? null,
    input.providerOrderId ?? null,
    input.providerStatus ?? null,
    input.providerReference ?? null,
    input.providerPayload === undefined ? null : input.providerPayload ? JSON.stringify(input.providerPayload) : JSON.stringify(null),
    input.expiresAt ?? null,
    input.webhookReceivedAt ?? null,
    input.status ?? null,
    input.status ?? null,
    now,
    now,
    input.id
  )
  return getCryptoOrderById(input.id)
}

/** Atomically claim a pending Sui order before sending payout from treasury inventory. */
export async function claimCryptoOrderSuiInventoryPayout(input: {
  id: string
  expectedProviderStatus: string | null
}) {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres(`
      UPDATE crypto_orders
      SET provider_status = 'SUI_INVENTORY_PAYOUT_SUBMITTING', updated_at = ?
      WHERE id = ? AND status = 'pending' AND execution_status = 'broadcasted'
        AND execution_rail = 'sui_treasury' AND provider_status IS NOT DISTINCT FROM ?
    `, [now, input.id, input.expectedProviderStatus])
    return (result.rowCount ?? 0) === 1
  }

  const result = getDb().prepare(`
    UPDATE crypto_orders
    SET provider_status = 'SUI_INVENTORY_PAYOUT_SUBMITTING', updated_at = ?
    WHERE id = ? AND status = 'pending' AND execution_status = 'broadcasted'
      AND execution_rail = 'sui_treasury' AND provider_status IS ?
  `).run(now, input.id, input.expectedProviderStatus)
  return result.changes === 1
}

/** Prevent concurrent execution attempts from spending the SUI inventory for one order twice. */
export async function claimCryptoOrderSuiDirectPayout(input: {
  id: string
  expectedProviderStatus: string | null
}) {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres(`
      UPDATE crypto_orders
      SET provider_status = 'SUI_PAYOUT_SUBMITTING', updated_at = ?
      WHERE id = ? AND status = 'pending' AND execution_status = 'awaiting_swap'
        AND execution_rail = 'sui_treasury' AND provider_status IS NOT DISTINCT FROM ?
    `, [now, input.id, input.expectedProviderStatus])
    return (result.rowCount ?? 0) === 1
  }

  const result = getDb().prepare(`
    UPDATE crypto_orders
    SET provider_status = 'SUI_PAYOUT_SUBMITTING', updated_at = ?
    WHERE id = ? AND status = 'pending' AND execution_status = 'awaiting_swap'
      AND execution_rail = 'sui_treasury' AND provider_status IS ?
  `).run(now, input.id, input.expectedProviderStatus)
  return result.changes === 1
}

export async function consumeCryptoQuote(userId: string, quoteId: string, side: 'buy' | 'sell') {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    // Resolve/hydrate the asset before reserving a pool connection for the
    // quote transaction. getCryptoAssetById performs its own database queries;
    // calling it from inside this transaction deadlocks when the serverless
    // pool is correctly limited to one connection.
    const initialResult = await queryPostgres<CryptoQuoteRow>(`
      SELECT * FROM crypto_quotes WHERE id = ? AND user_id = ? AND side = ? LIMIT 1
    `, [quoteId, userId, side])
    const initialRow = initialResult.rows[0]
    if (!initialRow) throw new Error('Quote not found.')
    const asset = await getCryptoAssetById(mapCryptoQuoteRow(initialRow).pairId)
    if (!asset) throw new Error('Crypto pair no longer exists.')

    return withPostgresTransaction(async client => {
      const result = await queryPostgresClient<CryptoQuoteRow>(client, `
        SELECT * FROM crypto_quotes WHERE id = ? AND user_id = ? AND side = ? LIMIT 1 FOR UPDATE
      `, [quoteId, userId, side])
      const row = result.rows[0]
      if (!row) throw new Error('Quote not found.')
      const quote = mapCryptoQuoteRow(row)
      if (quote.usedAt) throw new Error('Quote has already been used.')
      if (new Date(quote.expiresAt).getTime() <= Date.now()) throw new Error('Quote has expired.')
      if (quote.pairId !== asset.id) throw new Error('Crypto pair changed. Please request a new quote.')
      const usedAt = new Date().toISOString()
      await queryPostgresClient(client, 'UPDATE crypto_quotes SET used_at = ? WHERE id = ?', [usedAt, quoteId])
      return { asset, quote: { ...quote, usedAt } }
    })
  }
  const row = getDb().prepare(`
    SELECT * FROM crypto_quotes
    WHERE id = ? AND user_id = ? AND side = ?
    LIMIT 1
  `).get(quoteId, userId, side) as CryptoQuoteRow | undefined

  if (!row) {
    throw new Error('Quote not found.')
  }

  const quote = mapCryptoQuoteRow(row)
  if (quote.usedAt) {
    throw new Error('Quote has already been used.')
  }
  if (new Date(quote.expiresAt).getTime() <= Date.now()) {
    throw new Error('Quote has expired.')
  }

  getDb().prepare('UPDATE crypto_quotes SET used_at = ? WHERE id = ?').run(new Date().toISOString(), quoteId)
  const asset = await getCryptoAssetById(quote.pairId)
  if (!asset) throw new Error('Crypto pair no longer exists.')
  return { asset, quote: { ...quote, usedAt: new Date().toISOString() } }
}

export type BillTypeSetting = {
  type: BillProvider['type']
  enabled: boolean
  updatedBy?: string
  updatedAt: string
}

export async function getBillTypeSettings(): Promise<BillTypeSetting[]> {
  await ensureDbReady()
  const rows = isPostgresEnabled()
    ? (await queryPostgres<{ service_type: string; is_enabled: boolean; updated_by: string | null; updated_at: string }>(
      'SELECT service_type, is_enabled, updated_by, updated_at FROM bill_type_settings'
    )).rows
    : getDb().prepare('SELECT service_type, is_enabled, updated_by, updated_at FROM bill_type_settings').all() as Array<{
      service_type: string; is_enabled: number; updated_by: string | null; updated_at: string
    }>
  const byType = new Map(rows.map(row => [row.service_type, row] as const))
  return BILL_SERVICE_TYPES.map(type => {
    const row = byType.get(type)
    return row
      ? { type, enabled: Boolean(row.is_enabled), updatedBy: row.updated_by ?? undefined, updatedAt: row.updated_at }
      : { type, enabled: true, updatedAt: new Date(0).toISOString() }
  })
}

export async function updateBillTypeSetting(input: { type: BillProvider['type']; enabled: boolean; updatedBy: string }) {
  await ensureDbReady()
  const updatedAt = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres(`
      INSERT INTO bill_type_settings (service_type, is_enabled, updated_by, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (service_type) DO UPDATE SET is_enabled = excluded.is_enabled,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `, [input.type, input.enabled, input.updatedBy, updatedAt])
  } else {
    getDb().prepare(`
      INSERT INTO bill_type_settings (service_type, is_enabled, updated_by, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(service_type) DO UPDATE SET is_enabled = excluded.is_enabled,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `).run(input.type, input.enabled ? 1 : 0, input.updatedBy, updatedAt)
  }
  return (await getBillTypeSettings()).find(item => item.type === input.type)!
}

export async function getBillProviders(): Promise<BillProvider[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) return (await queryPostgres<BillProviderRow>('SELECT * FROM bill_providers ORDER BY name ASC')).rows.map(mapBillProviderRow)
  const rows = getDb().prepare('SELECT * FROM bill_providers ORDER BY name ASC').all() as BillProviderRow[]
  return rows.map(mapBillProviderRow)
}

export async function upsertBillProviders(providers: BillProvider[]) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    await withPostgresTransaction(async client => {
      for (const provider of providers) await queryPostgresClient(client, `
        INSERT INTO bill_providers (id, name, icon, type, account_label, account_placeholder, helper_text, min_amount, max_amount, requires_network, requires_account, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, icon = excluded.icon, type = excluded.type, account_label = excluded.account_label, account_placeholder = excluded.account_placeholder, helper_text = excluded.helper_text, min_amount = excluded.min_amount, max_amount = excluded.max_amount, requires_network = excluded.requires_network, requires_account = excluded.requires_account, is_active = excluded.is_active, updated_at = excluded.updated_at
      `, [provider.id, provider.name, provider.icon, provider.type, provider.accountLabel ?? null, provider.accountPlaceholder ?? null, provider.helperText ?? null, provider.minAmount ?? null, provider.maxAmount ?? null, provider.requiresNetwork === true, provider.requiresAccount !== false, provider.isActive !== false, now, now])
    })
    return getBillProviders()
  }
  const db = getDb()
  const now = new Date().toISOString()
  const statement = db.prepare(`
    INSERT INTO bill_providers (
      id, name, icon, type, account_label, account_placeholder, helper_text,
      min_amount, max_amount, requires_network, requires_account, is_active, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      icon = excluded.icon,
      type = excluded.type,
      account_label = excluded.account_label,
      account_placeholder = excluded.account_placeholder,
      helper_text = excluded.helper_text,
      min_amount = excluded.min_amount,
      max_amount = excluded.max_amount,
      requires_network = excluded.requires_network,
      requires_account = excluded.requires_account,
      is_active = excluded.is_active,
      updated_at = excluded.updated_at
  `)

  db.exec('BEGIN')
  try {
    for (const provider of providers) {
      statement.run(
        provider.id,
        provider.name,
        provider.icon,
        provider.type,
        provider.accountLabel ?? null,
        provider.accountPlaceholder ?? null,
        provider.helperText ?? null,
        provider.minAmount ?? null,
        provider.maxAmount ?? null,
        provider.requiresNetwork === true ? 1 : 0,
        provider.requiresAccount === false ? 0 : 1,
        provider.isActive === false ? 0 : 1,
        now,
        now
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return getBillProviders()
}

export async function getRewardRules(): Promise<RewardRule[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) return (await queryPostgres<RewardRuleRow>('SELECT * FROM reward_rules ORDER BY created_at DESC, id ASC')).rows.map(mapRewardRuleRow)
  const rows = getDb()
    .prepare('SELECT * FROM reward_rules ORDER BY created_at DESC, id ASC')
    .all() as RewardRuleRow[]
  return rows.map(mapRewardRuleRow)
}

export async function upsertRewardRules(rules: RewardRule[]) {
  const validKinds = new Set(['referral', 'bonus'])
  const validEvents = new Set(['user_signup', 'first_successful_transaction'])
  const validAudiences = new Set(['actor', 'inviter'])
  const validTransactionTypes = new Set<Transaction['type']>([
    'deposit', 'withdrawal', 'transfer_in', 'transfer_out', 'airtime', 'data', 'electric', 'cable',
    'education', 'gas', 'insurance', 'water', 'crypto_buy', 'crypto_sell', 'referral_bonus',
    'reward_bonus', 'admin_credit', 'admin_debit', 'p2p_deposit', 'p2p_withdrawal',
  ])
  for (const [index, rule] of rules.entries()) {
    if (!rule || typeof rule !== 'object') throw new Error(`Reward rule ${index + 1} must be an object.`)
    if (typeof rule.id !== 'string' || !rule.id.trim()) throw new Error(`Reward rule ${index + 1}: id is required.`)
    if (typeof rule.name !== 'string' || !rule.name.trim()) throw new Error(`${rule.id}: reward rule name is required.`)
    if (!validKinds.has(rule.kind)) throw new Error(`${rule.id}: unsupported reward kind.`)
    if (!validEvents.has(rule.triggerEvent)) throw new Error(`${rule.id}: unsupported reward trigger.`)
    if (!validAudiences.has(rule.audience)) throw new Error(`${rule.id}: unsupported reward audience.`)
    if (!Number.isFinite(rule.amountNgn) || rule.amountNgn <= 0) throw new Error(`${rule.id}: reward amount must be greater than zero.`)
    if (rule.dailyPayoutCapNgn != null && (!Number.isFinite(rule.dailyPayoutCapNgn) || rule.dailyPayoutCapNgn <= 0)) throw new Error(`${rule.id}: daily payout cap must be greater than zero when set.`)
    if (rule.audience === 'inviter' && rule.requiresReferral !== true) throw new Error(`${rule.id}: inviter rewards must require referral context.`)
    if (rule.allowedTransactionTypes !== undefined && (!Array.isArray(rule.allowedTransactionTypes) || rule.allowedTransactionTypes.some(type => !validTransactionTypes.has(type)))) throw new Error(`${rule.id}: allowed transaction types are invalid.`)
    if (rule.excludedTransactionTypes !== undefined && (!Array.isArray(rule.excludedTransactionTypes) || rule.excludedTransactionTypes.some(type => !validTransactionTypes.has(type)))) throw new Error(`${rule.id}: excluded transaction types are invalid.`)
  }
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    await withPostgresTransaction(async client => {
      for (const rule of rules) {
        if (!rule.id.trim()) throw new Error('Reward rule id is required.')
        if (!rule.name.trim()) throw new Error(`${rule.id}: reward rule name is required.`)
        if (!Number.isFinite(rule.amountNgn) || rule.amountNgn <= 0) throw new Error(`${rule.id}: reward amount must be greater than zero.`)
        if (rule.dailyPayoutCapNgn != null && (!Number.isFinite(rule.dailyPayoutCapNgn) || rule.dailyPayoutCapNgn <= 0)) throw new Error(`${rule.id}: daily payout cap must be greater than zero when set.`)
        if (rule.audience === 'inviter' && rule.requiresReferral !== true) throw new Error(`${rule.id}: inviter rewards must require referral context.`)
        await queryPostgresClient(client, `
          INSERT INTO reward_rules (id, name, description, kind, trigger_event, audience, amount_ngn, requires_referral, allowed_transaction_types, excluded_transaction_types, daily_payout_cap_ngn, manual_approval_required, is_active, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, kind = excluded.kind, trigger_event = excluded.trigger_event, audience = excluded.audience, amount_ngn = excluded.amount_ngn, requires_referral = excluded.requires_referral, allowed_transaction_types = excluded.allowed_transaction_types, excluded_transaction_types = excluded.excluded_transaction_types, daily_payout_cap_ngn = excluded.daily_payout_cap_ngn, manual_approval_required = excluded.manual_approval_required, is_active = excluded.is_active, updated_at = excluded.updated_at
        `, [rule.id.trim(), rule.name.trim(), rule.description?.trim() || null, rule.kind, rule.triggerEvent, rule.audience, rule.amountNgn, rule.requiresReferral === true, rule.allowedTransactionTypes?.length ? JSON.stringify(rule.allowedTransactionTypes) : null, rule.excludedTransactionTypes?.length ? JSON.stringify(rule.excludedTransactionTypes) : null, rule.dailyPayoutCapNgn ?? null, rule.triggerEvent === 'user_signup' || rule.manualApprovalRequired === true, rule.isActive !== false, rule.createdAt || now, now])
      }
    })
    return getRewardRules()
  }
  const db = getDb()
  const now = new Date().toISOString()
  const statement = db.prepare(`
    INSERT INTO reward_rules (
      id, name, description, kind, trigger_event, audience, amount_ngn, requires_referral,
      allowed_transaction_types, excluded_transaction_types, daily_payout_cap_ngn, manual_approval_required,
      is_active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      kind = excluded.kind,
      trigger_event = excluded.trigger_event,
      audience = excluded.audience,
      amount_ngn = excluded.amount_ngn,
      requires_referral = excluded.requires_referral,
      allowed_transaction_types = excluded.allowed_transaction_types,
      excluded_transaction_types = excluded.excluded_transaction_types,
      daily_payout_cap_ngn = excluded.daily_payout_cap_ngn,
      manual_approval_required = excluded.manual_approval_required,
      is_active = excluded.is_active,
      updated_at = excluded.updated_at
  `)

  db.exec('BEGIN')
  try {
    for (const rule of rules) {
      if (!rule.id.trim()) throw new Error('Reward rule id is required.')
      if (!rule.name.trim()) throw new Error(`${rule.id}: reward rule name is required.`)
      if (!Number.isFinite(rule.amountNgn) || rule.amountNgn <= 0) {
        throw new Error(`${rule.id}: reward amount must be greater than zero.`)
      }
      if (rule.dailyPayoutCapNgn != null && (!Number.isFinite(rule.dailyPayoutCapNgn) || rule.dailyPayoutCapNgn <= 0)) {
        throw new Error(`${rule.id}: daily payout cap must be greater than zero when set.`)
      }
      if (rule.audience === 'inviter' && rule.requiresReferral !== true) {
        throw new Error(`${rule.id}: inviter rewards must require referral context.`)
      }

      statement.run(
        rule.id.trim(),
        rule.name.trim(),
        rule.description?.trim() || null,
        rule.kind,
        rule.triggerEvent,
        rule.audience,
        rule.amountNgn,
        rule.requiresReferral === true ? 1 : 0,
        rule.allowedTransactionTypes?.length ? JSON.stringify(rule.allowedTransactionTypes) : null,
        rule.excludedTransactionTypes?.length ? JSON.stringify(rule.excludedTransactionTypes) : null,
        rule.dailyPayoutCapNgn ?? null,
        rule.triggerEvent === 'user_signup' || rule.manualApprovalRequired === true ? 1 : 0,
        rule.isActive === false ? 0 : 1,
        rule.createdAt || now,
        now
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return getRewardRules()
}

export async function getRewardRuleReport(limit = 20): Promise<RewardRuleReport> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const [ruleResult, rewardResult, userResult, pendingRequestsResult, recentRequestsResult, pendingResult] = await Promise.all([
      queryPostgres<RewardRuleRow>('SELECT * FROM reward_rules ORDER BY created_at DESC, id ASC'),
      queryPostgres<TransactionRow>(`SELECT * FROM transactions WHERE type IN ('referral_bonus', 'reward_bonus') ORDER BY created_at DESC`),
      queryPostgres<UserRow>('SELECT * FROM users'),
      queryPostgres<RewardAwardRequestRow>(`SELECT * FROM reward_award_requests WHERE status = 'pending' ORDER BY created_at DESC`),
      queryPostgres<RewardAwardRequestRow>(`SELECT * FROM reward_award_requests WHERE status <> 'pending' ORDER BY created_at DESC LIMIT ?`, [limit]),
      queryPostgres<{ count: string }>(`SELECT COUNT(*) AS count FROM reward_award_requests WHERE status = 'pending'`),
    ])
    const rules = ruleResult.rows.map(mapRewardRuleRow)
    const userNameById = new Map(userResult.rows.map(user => [user.id, user.name] as const))
    const summaries = new Map<string, RewardRuleSummary>()
    for (const rule of rules) summaries.set(rule.id, { ruleId: rule.id, ruleName: rule.name, isActive: rule.isActive !== false, totalAwards: 0, totalPayoutNgn: 0, pendingManualCount: 0, lastAwardAt: undefined })
    const pendingByRule = await queryPostgres<{ reward_rule_id: string; reward_rule_name: string; count: string }>(`SELECT reward_rule_id, reward_rule_name, COUNT(*) AS count FROM reward_award_requests WHERE status = 'pending' GROUP BY reward_rule_id, reward_rule_name`)
    for (const row of pendingByRule.rows) {
      const summary = summaries.get(row.reward_rule_id) ?? { ruleId: row.reward_rule_id, ruleName: row.reward_rule_name, isActive: false, totalAwards: 0, totalPayoutNgn: 0, pendingManualCount: 0, lastAwardAt: undefined }
      summary.pendingManualCount = Number(row.count)
      summaries.set(row.reward_rule_id, summary)
    }
    let totalAwards = 0
    let totalPayoutNgn = 0
    const recentAwards: RewardAwardRecord[] = []
    for (const row of rewardResult.rows) {
      const metadata = parseJson(row.metadata, {} as Record<string, unknown>)
      const ruleId = typeof metadata.rewardRuleId === 'string' ? metadata.rewardRuleId : 'legacy_reward'
      const ruleName = typeof metadata.rewardRuleName === 'string' ? metadata.rewardRuleName : (row.type === 'referral_bonus' ? 'Legacy Referral Reward' : 'Legacy Reward')
      const summary = summaries.get(ruleId) ?? { ruleId, ruleName, isActive: false, totalAwards: 0, totalPayoutNgn: 0, pendingManualCount: 0, lastAwardAt: undefined }
      summary.totalAwards += 1
      if (row.status === 'success') { summary.totalPayoutNgn += Number(row.amount); totalPayoutNgn += Number(row.amount) }
      if (!summary.lastAwardAt || row.created_at > summary.lastAwardAt) summary.lastAwardAt = row.created_at
      summaries.set(ruleId, summary)
      totalAwards += 1
      if (recentAwards.length < limit) {
        const sourceUserId = typeof metadata.sourceUserId === 'string' ? metadata.sourceUserId : undefined
        recentAwards.push({ transactionId: row.id, rewardRuleId: ruleId, rewardRuleName: ruleName, rewardType: row.type as RewardAwardRecord['rewardType'], beneficiaryUserId: row.user_id, beneficiaryName: userNameById.get(row.user_id) ?? row.user_id, sourceUserId, sourceUserName: sourceUserId ? userNameById.get(sourceUserId) ?? sourceUserId : undefined, amountNgn: Number(row.amount), status: row.status, createdAt: row.created_at, reference: row.reference })
      }
    }
    const recentRequests = [...pendingRequestsResult.rows, ...recentRequestsResult.rows]
    return { totalAwards, totalPayoutNgn, pendingApprovalCount: Number(pendingResult.rows[0]?.count ?? 0), byRule: Array.from(summaries.values()).sort((a, b) => b.totalPayoutNgn - a.totalPayoutNgn || a.ruleName.localeCompare(b.ruleName)), recentAwards, recentRequests: recentRequests.map(row => mapRewardAwardRequestRow(row, userNameById)) }
  }
  const db = getDb()
  const ruleRows = db
    .prepare('SELECT * FROM reward_rules ORDER BY created_at DESC, id ASC')
    .all() as RewardRuleRow[]
  const rules = ruleRows.map(mapRewardRuleRow)

  const rewardRows = db
    .prepare(`
      SELECT * FROM transactions
      WHERE type IN ('referral_bonus', 'reward_bonus')
      ORDER BY created_at DESC
    `)
    .all() as TransactionRow[]

  const userRows = db.prepare('SELECT * FROM users').all() as UserRow[]
  const userNameById = new Map(userRows.map(user => [user.id, user.name] as const))

  const summaries = new Map<string, RewardRuleSummary>()
  for (const rule of rules) {
    summaries.set(rule.id, {
      ruleId: rule.id,
      ruleName: rule.name,
      isActive: rule.isActive !== false,
      totalAwards: 0,
      totalPayoutNgn: 0,
      pendingManualCount: 0,
      lastAwardAt: undefined,
    })
  }

  const pendingRewardRequestRows = db
    .prepare(`SELECT * FROM reward_award_requests WHERE status = 'pending' ORDER BY created_at DESC`)
    .all() as RewardAwardRequestRow[]
  const recentRewardRequestRows = db
    .prepare(`SELECT * FROM reward_award_requests WHERE status <> 'pending' ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as RewardAwardRequestRow[]
  const pendingByRuleRows = db
    .prepare(`
      SELECT reward_rule_id, reward_rule_name, COUNT(*) AS count
      FROM reward_award_requests
      WHERE status = 'pending'
      GROUP BY reward_rule_id, reward_rule_name
    `)
    .all() as Array<{ reward_rule_id: string; reward_rule_name: string; count?: number }>
  const pendingApprovalRow = db
    .prepare(`SELECT COUNT(*) AS count FROM reward_award_requests WHERE status = 'pending'`)
    .get() as { count?: number } | undefined
  const recentRequests = [...pendingRewardRequestRows, ...recentRewardRequestRows].map(row => mapRewardAwardRequestRow(row, userNameById))
  const recentAwards: RewardAwardRecord[] = []
  let totalAwards = 0
  let totalPayoutNgn = 0

  for (const row of pendingByRuleRows) {
    const summary = summaries.get(row.reward_rule_id) ?? {
      ruleId: row.reward_rule_id,
      ruleName: row.reward_rule_name,
      isActive: false,
      totalAwards: 0,
      totalPayoutNgn: 0,
      pendingManualCount: 0,
      lastAwardAt: undefined,
    }
    summary.pendingManualCount = Number(row.count ?? 0)
    summaries.set(row.reward_rule_id, summary)
  }

  for (const row of rewardRows) {
    const metadata = parseJson(row.metadata, {} as Record<string, unknown>)
    const rewardRuleId = typeof metadata.rewardRuleId === 'string' ? metadata.rewardRuleId : 'legacy_reward'
    const rewardRuleName = typeof metadata.rewardRuleName === 'string'
      ? metadata.rewardRuleName
      : (row.type === 'referral_bonus' ? 'Legacy Referral Reward' : 'Legacy Reward')
    const beneficiaryName = userNameById.get(row.user_id) ?? row.user_id
    const sourceUserId = typeof metadata.sourceUserId === 'string' ? metadata.sourceUserId : undefined
    const summary = summaries.get(rewardRuleId) ?? {
      ruleId: rewardRuleId,
      ruleName: rewardRuleName,
      isActive: false,
      totalAwards: 0,
      totalPayoutNgn: 0,
      pendingManualCount: 0,
      lastAwardAt: undefined,
    }

    summary.totalAwards += 1
    if (row.status === 'success') {
      summary.totalPayoutNgn += Number(row.amount)
      totalPayoutNgn += Number(row.amount)
    }
    if (!summary.lastAwardAt || row.created_at > summary.lastAwardAt) {
      summary.lastAwardAt = row.created_at
    }
    summaries.set(rewardRuleId, summary)
    totalAwards += 1

    if (recentAwards.length < limit) {
      recentAwards.push({
        transactionId: row.id,
        rewardRuleId,
        rewardRuleName,
        rewardType: row.type as RewardAwardRecord['rewardType'],
        beneficiaryUserId: row.user_id,
        beneficiaryName,
        sourceUserId,
        sourceUserName: sourceUserId ? userNameById.get(sourceUserId) ?? sourceUserId : undefined,
        amountNgn: Number(row.amount),
        status: row.status,
        createdAt: row.created_at,
        reference: row.reference,
      })
    }
  }

  return {
    totalAwards,
    totalPayoutNgn,
    pendingApprovalCount: Number(pendingApprovalRow?.count ?? 0),
    byRule: Array.from(summaries.values()).sort((a, b) => {
      if (b.totalPayoutNgn !== a.totalPayoutNgn) return b.totalPayoutNgn - a.totalPayoutNgn
      return a.ruleName.localeCompare(b.ruleName)
    }),
    recentAwards,
    recentRequests,
  }
}

export async function reviewRewardAwardRequest(input: {
  requestId: string
  action: 'approve' | 'reject'
  adminUserId: string
  reason?: string
}) {
  await ensureDbReady()
  const now = new Date().toISOString()
  let result: {
    request: RewardAwardRequestRow
    sourceUser: UserRow
    beneficiary: UserRow
    rule: RewardRule
    transaction?: Transaction
    approved: boolean
  }

  if (isPostgresEnabled()) {
    result = await withPostgresTransaction(async client => {
      const requestLookup = await queryPostgresClient<RewardAwardRequestRow>(client, 'SELECT * FROM reward_award_requests WHERE id = ? LIMIT 1', [input.requestId])
      const requestHint = requestLookup.rows[0]
      if (!requestHint) throw new Error('Reward award request not found.')
      // Keep the lock order consistent with automatic claims: rule, claim, wallet.
      await queryPostgresClient(client, 'SELECT id FROM reward_rules WHERE id = ? LIMIT 1 FOR UPDATE', [requestHint.reward_rule_id])
      const requestResult = await queryPostgresClient<RewardAwardRequestRow>(client, 'SELECT * FROM reward_award_requests WHERE id = ? LIMIT 1 FOR UPDATE', [input.requestId])
      const request = requestResult.rows[0]
      if (!request) throw new Error('Reward award request not found.')
      if (request.status !== 'pending') throw new Error(request.status === 'approved' ? 'Reward award request is already approved.' : 'Reward award request is no longer pending.')
      const users = await queryPostgresClient<UserRow>(client, 'SELECT * FROM users WHERE id IN (?, ?)', [request.source_user_id, request.beneficiary_user_id])
      const sourceUser = users.rows.find(user => user.id === request.source_user_id)
      const beneficiary = users.rows.find(user => user.id === request.beneficiary_user_id)
      if (!sourceUser || !beneficiary) throw new Error('Reward request users could not be loaded.')
      if (input.action === 'approve') {
        if (sourceUser.kycStatus !== 'verified') throw new Error('The referred user must complete KYC before this reward can be approved.')
        if (request.trigger_event === 'first_successful_transaction') {
          if (!request.trigger_transaction_id) throw new Error('The qualifying purchase is missing; this reward cannot be approved.')
          const triggerResult = await queryPostgresClient<TransactionRow>(client,
            'SELECT * FROM transactions WHERE id = ? AND user_id = ? LIMIT 1 FOR UPDATE',
            [request.trigger_transaction_id, sourceUser.id])
          const triggerTransaction = triggerResult.rows[0] ? mapTransactionRow(triggerResult.rows[0]) : null
          if (!triggerTransaction || !isReferralRewardEligibleTransaction(triggerTransaction)) {
            throw new Error('The qualifying transaction must be a successful eligible service purchase of at least ₦5,000.')
          }
          const firstQualifyingResult = await queryPostgresClient<{ id: string }>(client, `
            SELECT id FROM transactions
            WHERE user_id = ? AND status = 'success'
              AND type IN ('airtime', 'data', 'electric', 'cable', 'education', 'gas', 'insurance', 'water', 'crypto_buy')
              AND amount >= ?
            ORDER BY created_at ASC, id ASC LIMIT 1
          `, [sourceUser.id, MIN_REWARD_QUALIFYING_SPEND_NGN])
          if (firstQualifyingResult.rows[0]?.id !== triggerTransaction.id) {
            throw new Error('This reward is no longer tied to the user’s first qualifying purchase.')
          }
        }
      }
      const claimResult = await queryPostgresClient<RewardAwardClaimRow>(client, 'SELECT * FROM reward_award_claims WHERE reward_rule_id = ? AND source_user_id = ? LIMIT 1 FOR UPDATE', [request.reward_rule_id, request.source_user_id])
      const claim = claimResult.rows[0]
      if (!claim) throw new Error('Reward idempotency claim is missing. Apply the rewards migration and retry.')
      if (claim.status === 'paid') throw new Error('Reward has already been paid for this trigger.')
      if (claim.status !== 'pending' || claim.reward_request_id !== request.id) throw new Error('Reward request is no longer eligible for review.')

      if (input.action === 'reject') {
        const reason = input.reason?.trim() || 'Rejected by admin.'
        await queryPostgresClient(client, `UPDATE reward_award_requests SET status = 'rejected', status_reason = ?, reviewed_at = ?, reviewed_by_user_id = ?, updated_at = ? WHERE id = ?`, [reason, now, input.adminUserId, now, request.id])
        await queryPostgresClient(client, `UPDATE reward_award_claims SET status = 'rejected', status_reason = ?, reviewed_at = ?, reviewed_by_user_id = ?, updated_at = ? WHERE id = ?`, [reason, now, input.adminUserId, now, claim.id])
        return { request, sourceUser, beneficiary, rule: { id: request.reward_rule_id, name: request.reward_rule_name, kind: request.reward_kind, triggerEvent: request.trigger_event, audience: request.audience, amountNgn: Number(request.amount_ngn), requiresReferral: request.audience === 'inviter', isActive: false, createdAt: request.created_at, updatedAt: now }, approved: false }
      }

      const ruleResult = await queryPostgresClient<RewardRuleRow>(client, 'SELECT * FROM reward_rules WHERE id = ? LIMIT 1 FOR UPDATE', [request.reward_rule_id])
      const rule = ruleResult.rows[0] ? mapRewardRuleRow(ruleResult.rows[0]) : {
        id: request.reward_rule_id, name: request.reward_rule_name, kind: request.reward_kind,
        triggerEvent: request.trigger_event, audience: request.audience, amountNgn: Number(request.amount_ngn),
        requiresReferral: request.audience === 'inviter', isActive: false, createdAt: request.created_at, updatedAt: now,
      }
      const payoutRule = { ...rule, name: request.reward_rule_name, kind: request.reward_kind, amountNgn: Number(request.amount_ngn) }
      if (Number.isFinite(rule.dailyPayoutCapNgn) && (rule.dailyPayoutCapNgn ?? 0) > 0) {
        const { start, end } = getNigeriaRewardDayRange(new Date(now))
        const paidResult = await queryPostgresClient<{ total: string }>(client, `
          SELECT COALESCE(SUM(amount_ngn), 0) AS total
          FROM reward_award_claims
          WHERE reward_rule_id = ? AND status = 'paid' AND paid_at >= ? AND paid_at < ?
        `, [rule.id, start, end])
        if (Number(paidResult.rows[0]?.total ?? 0) + Number(request.amount_ngn) > (rule.dailyPayoutCapNgn ?? 0)) {
          throw new Error('Daily reward payout cap has been reached. The request remains pending for a later review.')
        }
      }

      const rewardTransaction: Transaction = {
        id: `tx_${randomBytes(6).toString('hex')}`,
        type: request.reward_type,
        status: 'success',
        amount: Number(request.amount_ngn),
        fee: 0,
        description: request.reward_kind === 'referral' ? `${request.reward_rule_name} — ${sourceUser.name}` : request.reward_rule_name,
        reference: generateRef(),
        createdAt: now,
        icon: request.reward_kind === 'referral' ? '₦' : '🎁',
        metadata: {
          rewardRuleId: request.reward_rule_id, rewardRuleName: request.reward_rule_name,
          rewardEvent: request.trigger_event, sourceUserId: sourceUser.id,
          sourceReferralCode: sourceUser.referredByReferralCode ?? '',
          triggerTransactionId: request.trigger_transaction_id ?? undefined,
          role: request.audience, referredUserId: request.audience === 'inviter' ? sourceUser.id : undefined,
          approvalMode: 'manual',
        },
      }
      await applyRewardCreditPostgresClient(client, beneficiary.id, Number(request.amount_ngn), rewardTransaction)
      const claimUpdate = await queryPostgresClient(client, `
        UPDATE reward_award_claims
        SET status = 'paid', reward_transaction_id = ?, paid_at = ?, status_reason = ?, reviewed_at = ?, reviewed_by_user_id = ?, updated_at = ?
        WHERE id = ? AND status = 'pending'
      `, [rewardTransaction.id, now, input.reason?.trim() || 'Approved by admin.', now, input.adminUserId, now, claim.id])
      if (claimUpdate.rowCount !== 1) throw new Error('Reward claim changed while being reviewed; no payout was committed.')
      await queryPostgresClient(client, `UPDATE reward_award_requests SET status = 'approved', status_reason = ?, reviewed_at = ?, reviewed_by_user_id = ?, updated_at = ? WHERE id = ? AND status = 'pending'`, [input.reason?.trim() || 'Approved by admin.', now, input.adminUserId, now, request.id])
      return { request, sourceUser, beneficiary, rule: payoutRule, transaction: rewardTransaction, approved: true }
    })
  } else {
    const db = getDb()
    db.exec('BEGIN IMMEDIATE')
    try {
      const request = db.prepare('SELECT * FROM reward_award_requests WHERE id = ? LIMIT 1').get(input.requestId) as RewardAwardRequestRow | undefined
      if (!request) throw new Error('Reward award request not found.')
      if (request.status !== 'pending') throw new Error(request.status === 'approved' ? 'Reward award request is already approved.' : 'Reward award request is no longer pending.')
      const sourceUser = db.prepare('SELECT * FROM users WHERE id = ? LIMIT 1').get(request.source_user_id) as UserRow | undefined
      const beneficiary = db.prepare('SELECT * FROM users WHERE id = ? LIMIT 1').get(request.beneficiary_user_id) as UserRow | undefined
      if (!sourceUser || !beneficiary) throw new Error('Reward request users could not be loaded.')
      if (input.action === 'approve') {
        if (sourceUser.kycStatus !== 'verified') throw new Error('The referred user must complete KYC before this reward can be approved.')
        if (request.trigger_event === 'first_successful_transaction') {
          if (!request.trigger_transaction_id) throw new Error('The qualifying purchase is missing; this reward cannot be approved.')
          const triggerRow = db.prepare('SELECT * FROM transactions WHERE id = ? AND user_id = ? LIMIT 1')
            .get(request.trigger_transaction_id, sourceUser.id) as TransactionRow | undefined
          const triggerTransaction = triggerRow ? mapTransactionRow(triggerRow) : null
          if (!triggerTransaction || !isReferralRewardEligibleTransaction(triggerTransaction)) {
            throw new Error('The qualifying transaction must be a successful eligible service purchase of at least ₦5,000.')
          }
          const firstQualifying = db.prepare(`
            SELECT id FROM transactions
            WHERE user_id = ? AND status = 'success'
              AND type IN ('airtime', 'data', 'electric', 'cable', 'education', 'gas', 'insurance', 'water', 'crypto_buy')
              AND amount >= ?
            ORDER BY datetime(created_at) ASC, id ASC LIMIT 1
          `).get(sourceUser.id, MIN_REWARD_QUALIFYING_SPEND_NGN) as { id?: string } | undefined
          if (firstQualifying?.id !== triggerTransaction.id) {
            throw new Error('This reward is no longer tied to the user’s first qualifying purchase.')
          }
        }
      }
      const claim = db.prepare('SELECT * FROM reward_award_claims WHERE reward_rule_id = ? AND source_user_id = ? LIMIT 1').get(request.reward_rule_id, request.source_user_id) as RewardAwardClaimRow | undefined
      if (!claim) throw new Error('Reward idempotency claim is missing. Apply the rewards migration and retry.')
      if (claim.status === 'paid') throw new Error('Reward has already been paid for this trigger.')
      if (claim.status !== 'pending' || claim.reward_request_id !== request.id) throw new Error('Reward request is no longer eligible for review.')

      const fallbackRule: RewardRule = {
        id: request.reward_rule_id, name: request.reward_rule_name, kind: request.reward_kind,
        triggerEvent: request.trigger_event, audience: request.audience, amountNgn: Number(request.amount_ngn),
        requiresReferral: request.audience === 'inviter', isActive: false, createdAt: request.created_at, updatedAt: now,
      }
      if (input.action === 'reject') {
        const reason = input.reason?.trim() || 'Rejected by admin.'
        db.prepare(`UPDATE reward_award_requests SET status = 'rejected', status_reason = ?, reviewed_at = ?, reviewed_by_user_id = ?, updated_at = ? WHERE id = ?`).run(reason, now, input.adminUserId, now, request.id)
        db.prepare(`UPDATE reward_award_claims SET status = 'rejected', status_reason = ?, reviewed_at = ?, reviewed_by_user_id = ?, updated_at = ? WHERE id = ?`).run(reason, now, input.adminUserId, now, claim.id)
        db.exec('COMMIT')
        result = { request, sourceUser, beneficiary, rule: fallbackRule, approved: false }
      } else {
        const ruleRow = db.prepare('SELECT * FROM reward_rules WHERE id = ? LIMIT 1').get(request.reward_rule_id) as RewardRuleRow | undefined
        const rule = ruleRow ? mapRewardRuleRow(ruleRow) : fallbackRule
        const payoutRule = { ...rule, name: request.reward_rule_name, kind: request.reward_kind, amountNgn: Number(request.amount_ngn) }
        if (Number.isFinite(rule.dailyPayoutCapNgn) && (rule.dailyPayoutCapNgn ?? 0) > 0) {
          const { start, end } = getNigeriaRewardDayRange(new Date(now))
          const paid = db.prepare(`SELECT COALESCE(SUM(amount_ngn), 0) AS total FROM reward_award_claims WHERE reward_rule_id = ? AND status = 'paid' AND paid_at >= ? AND paid_at < ?`).get(rule.id, start, end) as { total?: number } | undefined
          if (Number(paid?.total ?? 0) + Number(request.amount_ngn) > (rule.dailyPayoutCapNgn ?? 0)) {
            throw new Error('Daily reward payout cap has been reached. The request remains pending for a later review.')
          }
        }
        const rewardTransaction: Transaction = {
          id: `tx_${randomBytes(6).toString('hex')}`, type: request.reward_type, status: 'success',
          amount: Number(request.amount_ngn), fee: 0,
          description: request.reward_kind === 'referral' ? `${request.reward_rule_name} — ${sourceUser.name}` : request.reward_rule_name,
          reference: generateRef(), createdAt: now, icon: request.reward_kind === 'referral' ? '₦' : '🎁',
          metadata: {
            rewardRuleId: request.reward_rule_id, rewardRuleName: request.reward_rule_name,
            rewardEvent: request.trigger_event, sourceUserId: sourceUser.id,
            sourceReferralCode: sourceUser.referredByReferralCode ?? '',
            triggerTransactionId: request.trigger_transaction_id ?? undefined,
            role: request.audience, referredUserId: request.audience === 'inviter' ? sourceUser.id : undefined,
            approvalMode: 'manual',
          },
        }
        applyRewardCreditSqliteTransaction(db, beneficiary.id, Number(request.amount_ngn), rewardTransaction)
        const claimUpdate = db.prepare(`
          UPDATE reward_award_claims
          SET status = 'paid', reward_transaction_id = ?, paid_at = ?, status_reason = ?, reviewed_at = ?, reviewed_by_user_id = ?, updated_at = ?
          WHERE id = ? AND status = 'pending'
        `).run(rewardTransaction.id, now, input.reason?.trim() || 'Approved by admin.', now, input.adminUserId, now, claim.id)
        if (Number(claimUpdate.changes ?? 0) !== 1) throw new Error('Reward claim changed while being reviewed; no payout was committed.')
        db.prepare(`UPDATE reward_award_requests SET status = 'approved', status_reason = ?, reviewed_at = ?, reviewed_by_user_id = ?, updated_at = ? WHERE id = ? AND status = 'pending'`).run(input.reason?.trim() || 'Approved by admin.', now, input.adminUserId, now, request.id)
        db.exec('COMMIT')
        result = { request, sourceUser, beneficiary, rule: payoutRule, transaction: rewardTransaction, approved: true }
      }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  try {
    if (result.approved && result.transaction) {
      await recordRewardPayoutSideEffects({ beneficiaryUserId: result.beneficiary.id, sourceUserId: result.sourceUser.id, rule: result.rule, transaction: result.transaction })
    }
    await insertAuditLog({
      userId: result.beneficiary.id,
      actorUserId: input.adminUserId,
      action: result.approved ? 'reward.rule_approved_manual' : 'reward.rule_rejected_manual',
      entityType: 'reward_award_request',
      entityId: input.requestId,
      metadata: {
        rewardRuleId: result.request.reward_rule_id,
        sourceUserId: result.sourceUser.id,
        amount: Number(result.request.amount_ngn),
        reason: input.reason?.trim() || (result.approved ? 'Approved by admin.' : 'Rejected by admin.'),
      },
    })
  } catch (error) {
    console.error('[rewards] review audit write failed', error)
  }
  return getRewardRuleReport()
}
export async function getNetworkProviders(): Promise<NetworkProvider[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<NetworkProviderRow>('SELECT * FROM network_providers ORDER BY name ASC')
    return result.rows.map(row => {
      const provider = mapNetworkProviderRow(row)
      return { ...provider, icon: resolveNetworkProviderIcon(provider.name, provider.icon) }
    })
  }
  const rows = getDb().prepare('SELECT * FROM network_providers ORDER BY name ASC').all() as NetworkProviderRow[]
  return rows.map(row => {
    const provider = mapNetworkProviderRow(row)
    return {
      ...provider,
      icon: resolveNetworkProviderIcon(provider.name, provider.icon),
    }
  })
}

export async function getBankDirectory(country = 'NG', provider?: string): Promise<BankDirectoryEntry[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<BankDirectoryRow>(provider
      ? 'SELECT * FROM bank_directory WHERE country = ? AND provider = ? AND is_active = ? ORDER BY name ASC'
      : 'SELECT * FROM bank_directory WHERE country = ? AND is_active = ? ORDER BY name ASC', provider ? [country, provider, true] : [country, true])
    return result.rows.map(mapBankDirectoryRow)
  }
  const rows = (provider
    ? getDb().prepare(`
        SELECT * FROM bank_directory
        WHERE country = ? AND provider = ? AND is_active = 1
        ORDER BY name ASC
      `).all(country, provider)
    : getDb().prepare(`
        SELECT * FROM bank_directory
        WHERE country = ? AND is_active = 1
        ORDER BY name ASC
      `).all(country)
  ) as BankDirectoryRow[]
  return rows.map(mapBankDirectoryRow)
}

export async function getBankDirectoryEntryByCode(code: string, country = 'NG', provider?: string): Promise<BankDirectoryEntry | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<BankDirectoryRow>(provider
      ? 'SELECT * FROM bank_directory WHERE code = ? AND country = ? AND provider = ? LIMIT 1'
      : 'SELECT * FROM bank_directory WHERE code = ? AND country = ? ORDER BY updated_at DESC LIMIT 1', provider ? [code, country, provider] : [code, country])
    return result.rows[0] ? mapBankDirectoryRow(result.rows[0]) : null
  }
  const row = (provider
    ? getDb().prepare(`
        SELECT * FROM bank_directory
        WHERE code = ? AND country = ? AND provider = ?
        LIMIT 1
      `).get(code, country, provider)
    : getDb().prepare(`
        SELECT * FROM bank_directory
        WHERE code = ? AND country = ?
        ORDER BY updated_at DESC
        LIMIT 1
      `).get(code, country)
  ) as BankDirectoryRow | undefined
  return row ? mapBankDirectoryRow(row) : null
}

export async function upsertBankDirectory(entries: BankDirectoryEntry[]) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    await withPostgresTransaction(async client => {
      for (const item of entries) {
        await queryPostgresClient(client, `
          INSERT INTO bank_directory (code, country, name, provider, is_active, payload, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(code, country, provider) DO UPDATE SET name = excluded.name, is_active = excluded.is_active, payload = excluded.payload, updated_at = excluded.updated_at
        `, [item.code, item.country, item.name, item.provider, item.isActive !== false, null, now, now])
      }
    })
    return getBankDirectory(entries[0]?.country ?? 'NG', entries[0]?.provider)
  }
  const db = getDb()
  const now = new Date().toISOString()
  db.exec('BEGIN')
  try {
    for (const item of entries) {
      db.prepare(`
        INSERT INTO bank_directory (
          code, country, name, provider, is_active, payload, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code, country, provider) DO UPDATE SET
          name = excluded.name,
          is_active = excluded.is_active,
          payload = excluded.payload,
          updated_at = excluded.updated_at
      `).run(
        item.code,
        item.country,
        item.name,
        item.provider,
        item.isActive === false ? 0 : 1,
        null,
        now,
        now
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getBankDirectory(entries[0]?.country ?? 'NG', entries[0]?.provider)
}

export async function getLatestKycSubmissionByUserId(userId: string): Promise<KycSubmission | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<KycSubmissionRow>('SELECT * FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1', [userId])
    return result.rows[0] ? mapKycSubmissionRow(result.rows[0]) : null
  }
  const row = getDb()
    .prepare('SELECT * FROM kyc_submissions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(userId) as KycSubmissionRow | undefined
  return row ? mapKycSubmissionRow(row) : null
}

export async function getLatestSensitiveKycIdentityByUserId(userId: string): Promise<{ submissionId: string; documentType: 'bvn' | 'nin'; documentNumber: string } | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<Pick<KycSensitiveIdentityRow, 'submission_id' | 'document_type' | 'encrypted_document_number'>>(`
      SELECT ks.submission_id, ks.document_type, ks.encrypted_document_number FROM kyc_sensitive_identities ks
      INNER JOIN kyc_submissions k ON k.id = ks.submission_id WHERE ks.user_id = ? ORDER BY k.created_at DESC LIMIT 1
    `, [userId])
    const row = result.rows[0]
    return row ? { submissionId: row.submission_id, documentType: row.document_type, documentNumber: decryptSensitiveValue(row.encrypted_document_number) } : null
  }
  const row = getDb().prepare(`
    SELECT ks.submission_id, ks.document_type, ks.encrypted_document_number
    FROM kyc_sensitive_identities ks
    INNER JOIN kyc_submissions k ON k.id = ks.submission_id
    WHERE ks.user_id = ?
    ORDER BY k.created_at DESC
    LIMIT 1
  `).get(userId) as Pick<KycSensitiveIdentityRow, 'submission_id' | 'document_type' | 'encrypted_document_number'> | undefined

  if (!row) return null

  return {
    submissionId: row.submission_id,
    documentType: row.document_type,
    documentNumber: decryptSensitiveValue(row.encrypted_document_number),
  }
}

export async function getKycSubmissionByDocumentUrl(documentUrl: string): Promise<KycSubmission | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<KycSubmissionRow>('SELECT * FROM kyc_submissions WHERE document_url = ? ORDER BY created_at DESC LIMIT 1', [documentUrl])
    return result.rows[0] ? mapKycSubmissionRow(result.rows[0]) : null
  }
  const row = getDb()
    .prepare('SELECT * FROM kyc_submissions WHERE document_url = ? ORDER BY created_at DESC LIMIT 1')
    .get(documentUrl) as KycSubmissionRow | undefined
  return row ? mapKycSubmissionRow(row) : null
}

export async function listKycSubmissions(): Promise<KycSubmission[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<KycSubmissionRow>('SELECT * FROM kyc_submissions ORDER BY created_at DESC')
    return result.rows.map(mapKycSubmissionRow)
  }
  const rows = getDb()
    .prepare('SELECT * FROM kyc_submissions ORDER BY created_at DESC')
    .all() as KycSubmissionRow[]
  return rows.map(mapKycSubmissionRow)
}

export async function createKycSubmission(input: {
  userId: string
  documentType: KycSubmission['documentType']
  documentNumber: string
  documentUrl: string
  documentName?: string
  mimeType?: string
  fileSize?: number
}): Promise<KycSubmission> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    const id = `kyc_${randomBytes(6).toString('hex')}`
    const storedDocumentNumber = (input.documentType === 'bvn' || input.documentType === 'nin') ? maskDocumentNumber(input.documentType, input.documentNumber.trim()) : input.documentNumber.trim()
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, `
        INSERT INTO kyc_submissions (id, user_id, document_type, document_number, document_url, document_name, mime_type, file_size, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [id, input.userId, input.documentType, storedDocumentNumber, input.documentUrl.trim(), input.documentName?.trim() || null, input.mimeType?.trim() || null, input.fileSize ?? null, 'pending', now, now])
      if (input.documentType === 'bvn' || input.documentType === 'nin') {
        const encrypted = encryptSensitiveValue(input.documentNumber.trim())
        await queryPostgresClient(client, `INSERT INTO kyc_sensitive_identities (submission_id, user_id, document_type, encrypted_document_number, key_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [id, input.userId, input.documentType, encrypted.payload, encrypted.keyVersion, now, now])
      }
      await queryPostgresClient(client, 'UPDATE users SET "kycStatus" = ?, tier = ? WHERE id = ?', ['pending', 'basic', input.userId])
    })
    const submission = await getLatestKycSubmissionByUserId(input.userId)
    if (!submission) throw new Error('Unable to create KYC submission')
    await insertAuditLog({ userId: input.userId, actorUserId: input.userId, action: 'kyc.submitted', entityType: 'kyc_submission', entityId: submission.id, metadata: { documentType: submission.documentType, documentName: submission.documentName, documentUrl: submission.documentUrl } })
    return submission
  }
  const db = getDb()
  const now = new Date().toISOString()
  const id = `kyc_${randomBytes(6).toString('hex')}`

  db.exec('BEGIN')
  try {
    const storedDocumentNumber = (input.documentType === 'bvn' || input.documentType === 'nin')
      ? maskDocumentNumber(input.documentType, input.documentNumber.trim())
      : input.documentNumber.trim()
    db.prepare(`
      INSERT INTO kyc_submissions (
        id, user_id, document_type, document_number, document_url, document_name, mime_type, file_size, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.userId,
      input.documentType,
      storedDocumentNumber,
      input.documentUrl.trim(),
      input.documentName?.trim() || null,
      input.mimeType?.trim() || null,
      input.fileSize ?? null,
      'pending',
      now,
      now
    )

    if (input.documentType === 'bvn' || input.documentType === 'nin') {
      const encrypted = encryptSensitiveValue(input.documentNumber.trim())
      db.prepare(`
        INSERT INTO kyc_sensitive_identities (
          submission_id, user_id, document_type, encrypted_document_number, key_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.userId,
        input.documentType,
        encrypted.payload,
        encrypted.keyVersion,
        now,
        now
      )
    }

    db.prepare('UPDATE users SET kycStatus = ?, tier = ? WHERE id = ?')
      .run('pending', 'basic', input.userId)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  const submission = await getLatestKycSubmissionByUserId(input.userId)
  if (!submission) throw new Error('Unable to create KYC submission')
  await insertAuditLog({
    userId: input.userId,
    actorUserId: input.userId,
    action: 'kyc.submitted',
    entityType: 'kyc_submission',
    entityId: submission.id,
    metadata: {
      documentType: submission.documentType,
      documentName: submission.documentName,
      documentUrl: submission.documentUrl,
    },
  })
  return submission
}

export async function reviewKycSubmission(input: {
  submissionId: string
  reviewerUserId: string
  status: 'approved' | 'rejected'
  notes?: string
}): Promise<KycSubmission | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    const updated = await withPostgresTransaction(async client => {
      const selected = await queryPostgresClient<KycSubmissionRow>(client, 'SELECT * FROM kyc_submissions WHERE id = ? LIMIT 1 FOR UPDATE', [input.submissionId])
      const row = selected.rows[0]
      if (!row) return null
      const result = await queryPostgresClient<KycSubmissionRow>(client, `UPDATE kyc_submissions SET status = ?, notes = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? RETURNING *`, [input.status, input.notes?.trim() || null, input.reviewerUserId, now, now, input.submissionId])
      await queryPostgresClient(client, 'UPDATE users SET "kycStatus" = ?, tier = ? WHERE id = ?', [input.status === 'approved' ? 'verified' : 'rejected', input.status === 'approved' ? 'verified' : 'basic', row.user_id])
      return result.rows[0] ? mapKycSubmissionRow(result.rows[0]) : null
    })
    if (updated) await insertAuditLog({ userId: updated.userId, actorUserId: input.reviewerUserId, action: input.status === 'approved' ? 'kyc.approved' : 'kyc.rejected', entityType: 'kyc_submission', entityId: updated.id, metadata: { notes: input.notes?.trim() || undefined } })
    return updated
  }
  const db = getDb()
  const now = new Date().toISOString()

  db.exec('BEGIN')
  try {
    const row = db
      .prepare('SELECT * FROM kyc_submissions WHERE id = ? LIMIT 1')
      .get(input.submissionId) as KycSubmissionRow | undefined

    if (!row) {
      db.exec('ROLLBACK')
      return null
    }

    db.prepare(`
      UPDATE kyc_submissions
      SET status = ?, notes = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(
      input.status,
      input.notes?.trim() || null,
      input.reviewerUserId,
      now,
      now,
      input.submissionId
    )

    db.prepare('UPDATE users SET kycStatus = ?, tier = ? WHERE id = ?')
      .run(
        input.status === 'approved' ? 'verified' : 'rejected',
        input.status === 'approved' ? 'verified' : 'basic',
        row.user_id
      )
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  const updated = db
    .prepare('SELECT * FROM kyc_submissions WHERE id = ? LIMIT 1')
    .get(input.submissionId) as KycSubmissionRow | undefined
  const submission = updated ? mapKycSubmissionRow(updated) : null
  if (submission) {
    await insertAuditLog({
      userId: submission.userId,
      actorUserId: input.reviewerUserId,
      action: input.status === 'approved' ? 'kyc.approved' : 'kyc.rejected',
      entityType: 'kyc_submission',
      entityId: submission.id,
      metadata: {
        notes: input.notes?.trim() || undefined,
      },
    })
  }

  return submission
}

export async function upsertNetworkProviders(providers: NetworkProvider[]) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    await withPostgresTransaction(async client => {
      for (const provider of providers) {
        await queryPostgresClient(client, `INSERT INTO network_providers (name, icon, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET icon = excluded.icon, updated_at = excluded.updated_at`, [provider.name, resolveNetworkProviderIcon(provider.name, provider.icon), now, now])
      }
    })
    return getNetworkProviders()
  }
  const db = getDb()
  const now = new Date().toISOString()
  const statement = db.prepare(`
    INSERT INTO network_providers (name, icon, created_at, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      icon = excluded.icon,
      updated_at = excluded.updated_at
  `)

  db.exec('BEGIN')
  try {
    for (const provider of providers) {
      statement.run(provider.name, resolveNetworkProviderIcon(provider.name, provider.icon), now, now)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return getNetworkProviders()
}

export async function upsertCryptoAssets(assets: CryptoAsset[]) {
  await ensureDbReady()
  if (isPostgresEnabled()) return upsertCryptoAssetsPostgres(assets)
  const db = getDb()
  const now = new Date().toISOString()
  const statement = db.prepare(`
    INSERT INTO crypto_pairs (
      id, symbol, name, network, icon, market_source_id, market_price_source, market_price_usd, market_price_updated_at, market_rate, buy_rate, sell_rate, buy_spread_bps, sell_spread_bps, buy_margin_ngn_per_usd, sell_margin_ngn_per_usd, buy_network_fee_ngn, sell_network_fee_ngn, quote_ttl_seconds, is_active, buy_enabled, sell_enabled, base_execution_enabled, execution_rail, routed_to_chain, routed_to_token, routed_decimals, routed_address_family, minimum_buy_ngn, max_quote_drift_percent, change_24h, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      symbol = excluded.symbol,
      network = excluded.network,
      icon = excluded.icon,
      market_source_id = excluded.market_source_id,
      market_price_source = excluded.market_price_source,
      market_price_usd = excluded.market_price_usd,
      market_price_updated_at = excluded.market_price_updated_at,
      market_rate = excluded.market_rate,
      buy_rate = excluded.buy_rate,
      sell_rate = excluded.sell_rate,
      buy_margin_ngn_per_usd = excluded.buy_margin_ngn_per_usd,
      sell_margin_ngn_per_usd = excluded.sell_margin_ngn_per_usd,
      buy_network_fee_ngn = excluded.buy_network_fee_ngn,
      sell_network_fee_ngn = excluded.sell_network_fee_ngn,
      quote_ttl_seconds = excluded.quote_ttl_seconds,
      is_active = excluded.is_active,
      buy_enabled = excluded.buy_enabled,
      sell_enabled = excluded.sell_enabled,
      base_execution_enabled = excluded.base_execution_enabled,
      execution_rail = excluded.execution_rail,
      routed_to_chain = excluded.routed_to_chain,
      routed_to_token = excluded.routed_to_token,
      routed_decimals = excluded.routed_decimals,
      routed_address_family = excluded.routed_address_family,
      minimum_buy_ngn = excluded.minimum_buy_ngn,
      max_quote_drift_percent = excluded.max_quote_drift_percent,
      change_24h = excluded.change_24h,
      updated_at = excluded.updated_at
  `)

  db.exec('BEGIN')
  try {
    for (const asset of assets) {
      const marketSourceId = asset.marketSourceId?.trim() || getDefaultCryptoMarketSourceId(asset.symbol)
      const marketRate = Number.isFinite(asset.marketRate) && asset.marketRate > 0 ? asset.marketRate : 0
      const marketPriceUsd = Number.isFinite(asset.marketPriceUsd) && (asset.marketPriceUsd ?? 0) > 0
        ? Number(asset.marketPriceUsd)
        : 0
      const buyMargin = Number.isFinite(asset.buyMarginNgnPerUsd)
        ? Math.max(0, asset.buyMarginNgnPerUsd)
        : DEFAULT_USD_MARGIN_NGN
      const sellMargin = Number.isFinite(asset.sellMarginNgnPerUsd)
        ? normalizeSellAdjustmentNgn(asset.sellMarginNgnPerUsd)
        : DEFAULT_USD_MARGIN_NGN
      const buyRate = marketRate > 0 ? computeBuyRate(marketPriceUsd, marketRate, buyMargin) : 0
      const sellRate = marketRate > 0 ? computeSellRate(marketPriceUsd, marketRate, sellMargin) : 0
      const buyNetworkFeeNgn = asset.buyNetworkFeeNgn != null && Number.isFinite(asset.buyNetworkFeeNgn)
        ? Math.max(0, asset.buyNetworkFeeNgn)
        : getDefaultNetworkFeeNgn(asset.network, 'buy', asset.id)
      // Retain the column for backwards-compatible data, but sell/deposit fees are no longer supported.
      const sellNetworkFeeNgn = 0
      const executionRail = asset.executionRail ?? getConfigurableAssetExecutionRail(asset)
      assertSupportedAssetExecutionRail(asset, executionRail)
      const routedConfig = executionRail === 'routed_treasury'
        ? getRoutedTreasuryPairConfigForAsset({
            ...asset,
            executionRail,
          })
        : null
      const buyEnabled = asset.buyEnabled ?? asset.isActive !== false
      const sellEnabled = asset.sellEnabled ?? asset.isActive !== false
      statement.run(
        asset.id,
        asset.symbol,
        asset.name,
        asset.network,
        asset.icon,
        marketSourceId,
        asset.marketSnapshotSource ?? asset.pricingSource ?? 'seed',
        asset.marketPriceUsd ?? null,
        asset.marketPriceUpdatedAt ?? null,
        marketRate,
        buyRate,
        sellRate,
        buyMargin,
        sellMargin,
        buyNetworkFeeNgn,
        sellNetworkFeeNgn,
        asset.quoteTtlSeconds,
        buyEnabled || sellEnabled ? 1 : 0,
        buyEnabled ? 1 : 0,
        sellEnabled ? 1 : 0,
        asset.baseExecutionEnabled === true ? 1 : 0,
        executionRail ?? null,
        routedConfig?.toChain ?? null,
        routedConfig?.toToken ?? null,
        routedConfig?.decimals ?? null,
        routedConfig?.addressFamily ?? null,
        routedConfig?.minimumBuyNgn ?? null,
        routedConfig?.maxQuoteDriftPercent ?? null,
        asset.change24h,
        now,
        now
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return getCryptoAssetsForAdmin()
}

async function upsertCryptoAssetsPostgres(assets: CryptoAsset[]) {
  const now = new Date().toISOString()
  const sql = `
    INSERT INTO crypto_pairs (
      id, symbol, name, network, icon, market_source_id, market_price_source, market_price_usd, market_price_updated_at, market_rate, buy_rate, sell_rate, buy_spread_bps, sell_spread_bps, buy_margin_ngn_per_usd, sell_margin_ngn_per_usd, buy_network_fee_ngn, sell_network_fee_ngn, quote_ttl_seconds, is_active, buy_enabled, sell_enabled, base_execution_enabled, execution_rail, routed_to_chain, routed_to_token, routed_decimals, routed_address_family, minimum_buy_ngn, max_quote_drift_percent, change_24h, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, symbol = excluded.symbol, network = excluded.network, icon = excluded.icon,
      market_source_id = excluded.market_source_id, market_price_source = excluded.market_price_source,
      market_price_usd = excluded.market_price_usd, market_price_updated_at = excluded.market_price_updated_at,
      market_rate = excluded.market_rate, buy_rate = excluded.buy_rate, sell_rate = excluded.sell_rate,
      buy_spread_bps = excluded.buy_spread_bps, sell_spread_bps = excluded.sell_spread_bps,
      buy_margin_ngn_per_usd = excluded.buy_margin_ngn_per_usd, sell_margin_ngn_per_usd = excluded.sell_margin_ngn_per_usd,
      buy_network_fee_ngn = excluded.buy_network_fee_ngn, sell_network_fee_ngn = excluded.sell_network_fee_ngn,
      quote_ttl_seconds = excluded.quote_ttl_seconds, is_active = excluded.is_active,
      buy_enabled = excluded.buy_enabled, sell_enabled = excluded.sell_enabled,
      base_execution_enabled = excluded.base_execution_enabled, execution_rail = excluded.execution_rail,
      routed_to_chain = excluded.routed_to_chain, routed_to_token = excluded.routed_to_token,
      routed_decimals = excluded.routed_decimals, routed_address_family = excluded.routed_address_family,
      minimum_buy_ngn = excluded.minimum_buy_ngn, max_quote_drift_percent = excluded.max_quote_drift_percent,
      change_24h = excluded.change_24h, updated_at = excluded.updated_at
  `
  await withPostgresTransaction(async client => {
    for (const asset of assets) {
      const marketSourceId = asset.marketSourceId?.trim() || getDefaultCryptoMarketSourceId(asset.symbol)
      const marketRate = Number.isFinite(asset.marketRate) && asset.marketRate > 0 ? asset.marketRate : 0
      const marketPriceUsd = Number.isFinite(asset.marketPriceUsd) && (asset.marketPriceUsd ?? 0) > 0 ? Number(asset.marketPriceUsd) : 0
      const buyMargin = Number.isFinite(asset.buyMarginNgnPerUsd) ? Math.max(0, asset.buyMarginNgnPerUsd) : DEFAULT_USD_MARGIN_NGN
      const sellMargin = Number.isFinite(asset.sellMarginNgnPerUsd) ? normalizeSellAdjustmentNgn(asset.sellMarginNgnPerUsd) : DEFAULT_USD_MARGIN_NGN
      const buyNetworkFeeNgn = asset.buyNetworkFeeNgn != null && Number.isFinite(asset.buyNetworkFeeNgn)
        ? Math.max(0, asset.buyNetworkFeeNgn) : getDefaultNetworkFeeNgn(asset.network, 'buy', asset.id)
      const executionRail = asset.executionRail ?? getConfigurableAssetExecutionRail(asset)
      assertSupportedAssetExecutionRail(asset, executionRail)
      const routedConfig = executionRail === 'routed_treasury'
        ? getRoutedTreasuryPairConfigForAsset({ ...asset, executionRail }) : null
      const buyEnabled = asset.buyEnabled ?? asset.isActive !== false
      const sellEnabled = asset.sellEnabled ?? asset.isActive !== false
      await queryPostgresClient(client, sql, [
        asset.id, asset.symbol, asset.name, asset.network, asset.icon, marketSourceId,
        asset.marketSnapshotSource ?? asset.pricingSource ?? 'seed', asset.marketPriceUsd ?? null,
        asset.marketPriceUpdatedAt ?? null, marketRate,
        marketRate > 0 ? computeBuyRate(marketPriceUsd, marketRate, buyMargin) : 0,
        marketRate > 0 ? computeSellRate(marketPriceUsd, marketRate, sellMargin) : 0,
        0, 0, buyMargin, sellMargin, buyNetworkFeeNgn, 0, asset.quoteTtlSeconds,
        buyEnabled || sellEnabled ? 1 : 0, buyEnabled, sellEnabled, asset.baseExecutionEnabled === true, executionRail ?? null,
        routedConfig?.toChain ?? null, routedConfig?.toToken ?? null, routedConfig?.decimals ?? null,
        routedConfig?.addressFamily ?? null, routedConfig?.minimumBuyNgn ?? null,
        routedConfig?.maxQuoteDriftPercent ?? null, asset.change24h, now, now,
      ])
    }
  })
  return getCryptoAssetsForAdmin()
}

export async function getSecuritySettingsByUserId(userId: string): Promise<SecuritySettingsRecord | null> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<SecuritySettingsRow>('SELECT * FROM security_settings WHERE user_id = ? LIMIT 1', [userId])
    const row = result.rows[0]
    if (!row) return null
    const [summary, latest, nativeSummary, nativeLatest] = await Promise.all([
      queryPostgres<{ count: string; last_used_at: string | null }>('SELECT COUNT(*) AS count, MAX(last_used_at) AS last_used_at FROM biometric_credentials WHERE user_id = ?', [userId]),
      queryPostgres<{ label: string | null }>('SELECT label FROM biometric_credentials WHERE user_id = ? ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT 1', [userId]),
      queryPostgres<{ count: string; last_used_at: string | null }>('SELECT COUNT(*) AS count, MAX(last_used_at) AS last_used_at FROM native_biometric_devices WHERE user_id = ? AND revoked_at IS NULL', [userId]),
      queryPostgres<{ label: string | null }>('SELECT label FROM native_biometric_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT 1', [userId]),
    ])
    const webCount = Number(summary.rows[0]?.count ?? 0)
    const nativeCount = Number(nativeSummary.rows[0]?.count ?? 0)
    const totalCount = webCount + nativeCount
    const latestLabel = nativeLatest.rows[0]?.label ?? latest.rows[0]?.label
    const latestUsedAt = nativeSummary.rows[0]?.last_used_at ?? summary.rows[0]?.last_used_at
    return { ...mapSecuritySettingsRow(row), hasBiometricCredential: totalCount > 0, biometricCredentialCount: totalCount, hasWebBiometricCredential: webCount > 0, webBiometricCredentialCount: webCount, hasNativeBiometricCredential: nativeCount > 0, nativeBiometricCredentialCount: nativeCount, biometricCredentialLabel: latestLabel ?? undefined, biometricLastVerifiedAt: latestUsedAt ?? undefined }
  }
  const db = getDb()
  const row = db
    .prepare('SELECT * FROM security_settings WHERE user_id = ? LIMIT 1')
    .get(userId) as SecuritySettingsRow | undefined
  if (!row) return null

  const base = mapSecuritySettingsRow(row)
  const summary = db.prepare(`
    SELECT COUNT(*) AS count, MAX(last_used_at) AS last_used_at
    FROM biometric_credentials
    WHERE user_id = ?
  `).get(userId) as { count?: number; last_used_at?: string | null } | undefined
  const latestCredential = db.prepare(`
    SELECT label
    FROM biometric_credentials
    WHERE user_id = ?
    ORDER BY COALESCE(last_used_at, created_at) DESC
    LIMIT 1
  `).get(userId) as { label?: string | null } | undefined
  const nativeSummary = db.prepare('SELECT COUNT(*) AS count, MAX(last_used_at) AS last_used_at FROM native_biometric_devices WHERE user_id = ? AND revoked_at IS NULL').get(userId) as { count?: number; last_used_at?: string | null } | undefined
  const nativeLatest = db.prepare('SELECT label FROM native_biometric_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT 1').get(userId) as { label?: string | null } | undefined
  const webCount = Number(summary?.count ?? 0)
  const nativeCount = Number(nativeSummary?.count ?? 0)

  return {
    ...base,
    hasBiometricCredential: webCount + nativeCount > 0,
    biometricCredentialCount: webCount + nativeCount,
    hasWebBiometricCredential: webCount > 0,
    webBiometricCredentialCount: webCount,
    hasNativeBiometricCredential: nativeCount > 0,
    nativeBiometricCredentialCount: nativeCount,
    biometricCredentialLabel: nativeLatest?.label ?? latestCredential?.label ?? undefined,
    biometricLastVerifiedAt: nativeSummary?.last_used_at ?? summary?.last_used_at ?? undefined,
  }
}

function cleanupExpiredWebAuthnArtifacts(db: DatabaseSync) {
  const now = new Date().toISOString()
  db.prepare('DELETE FROM webauthn_challenges WHERE expires_at <= ? OR used_at IS NOT NULL').run(now)
  db.prepare('DELETE FROM biometric_approvals WHERE expires_at <= ? OR used_at IS NOT NULL').run(now)
}

export async function getBiometricCredentialsByUserId(userId: string): Promise<BiometricCredentialRecord[]> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    await Promise.all([
      queryPostgres('DELETE FROM webauthn_challenges WHERE expires_at <= ? OR used_at IS NOT NULL', [now]),
      queryPostgres('DELETE FROM biometric_approvals WHERE expires_at <= ? OR used_at IS NOT NULL', [now]),
    ])
    const result = await queryPostgres<BiometricCredentialRow>('SELECT * FROM biometric_credentials WHERE user_id = ? ORDER BY COALESCE(last_used_at, created_at) DESC', [userId])
    return result.rows.map(mapBiometricCredentialRow)
  }
  const db = getDb()
  cleanupExpiredWebAuthnArtifacts(db)
  const rows = db.prepare(`
    SELECT *
    FROM biometric_credentials
    WHERE user_id = ?
    ORDER BY COALESCE(last_used_at, created_at) DESC
  `).all(userId) as BiometricCredentialRow[]
  return rows.map(mapBiometricCredentialRow)
}

export async function saveWebAuthnChallenge(input: {
  userId: string
  purpose: string
  challenge: string
  rpId: string
  origin: string
}) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    const expiresAt = new Date(Date.now() + WEBAUTHN_CHALLENGE_TTL_MINUTES * 60_000).toISOString()
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, 'DELETE FROM webauthn_challenges WHERE expires_at <= ? OR used_at IS NOT NULL', [now])
      await queryPostgresClient(client, 'UPDATE webauthn_challenges SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL', [now, input.userId, input.purpose])
      await queryPostgresClient(client, 'INSERT INTO webauthn_challenges (id, user_id, purpose, challenge, rp_id, origin, expires_at, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)', [`wch_${randomBytes(6).toString('hex')}`, input.userId, input.purpose, input.challenge, input.rpId, input.origin, expiresAt, now])
    })
    return
  }
  const db = getDb()
  cleanupExpiredWebAuthnArtifacts(db)
  const now = new Date().toISOString()
  const expiresAt = new Date(Date.now() + WEBAUTHN_CHALLENGE_TTL_MINUTES * 60_000).toISOString()
  db.prepare('UPDATE webauthn_challenges SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL').run(now, input.userId, input.purpose)
  db.prepare(`
    INSERT INTO webauthn_challenges (id, user_id, purpose, challenge, rp_id, origin, expires_at, created_at, used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(
    `wch_${randomBytes(6).toString('hex')}`,
    input.userId,
    input.purpose,
    input.challenge,
    input.rpId,
    input.origin,
    expiresAt,
    now
  )
}

export async function consumeWebAuthnChallenge(userId: string, purpose: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) return withPostgresTransaction(async client => {
    const now = new Date().toISOString()
    await queryPostgresClient(client, 'DELETE FROM webauthn_challenges WHERE expires_at <= ? OR used_at IS NOT NULL', [now])
    const result = await queryPostgresClient<WebAuthnChallengeRow>(client, 'SELECT * FROM webauthn_challenges WHERE user_id = ? AND purpose = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE', [userId, purpose])
    const row = result.rows[0]
    if (!row || new Date(row.expires_at).getTime() <= Date.now()) throw new Error('Biometric challenge expired. Try again.')
    await queryPostgresClient(client, 'UPDATE webauthn_challenges SET used_at = ? WHERE id = ?', [now, row.id])
    return row
  })
  const db = getDb()
  cleanupExpiredWebAuthnArtifacts(db)
  const row = db.prepare(`
    SELECT *
    FROM webauthn_challenges
    WHERE user_id = ? AND purpose = ? AND used_at IS NULL
    ORDER BY created_at DESC
    LIMIT 1
  `).get(userId, purpose) as WebAuthnChallengeRow | undefined
  if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
    throw new Error('Biometric challenge expired. Try again.')
  }
  db.prepare('UPDATE webauthn_challenges SET used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id)
  return row
}

export async function saveBiometricCredential(input: {
  userId: string
  credentialId: string
  publicKey: string
  counter: number
  transports?: string[]
  deviceType?: string
  backedUp?: boolean
  label?: string
}) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres(`INSERT INTO biometric_credentials (id, user_id, credential_id, public_key, counter, transports, device_type, backed_up, label, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT(credential_id) DO UPDATE SET public_key = excluded.public_key, counter = excluded.counter, transports = excluded.transports, device_type = excluded.device_type, backed_up = excluded.backed_up, label = excluded.label`, [`bio_${randomBytes(6).toString('hex')}`, input.userId, input.credentialId, input.publicKey, Number(input.counter ?? 0), input.transports?.length ? JSON.stringify(input.transports) : null, input.deviceType ?? null, input.backedUp === true, input.label ?? null, new Date().toISOString()])
    return
  }
  const db = getDb()
  const now = new Date().toISOString()
  db.prepare(`
    INSERT INTO biometric_credentials (
      id, user_id, credential_id, public_key, counter, transports, device_type, backed_up, label, created_at, last_used_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(credential_id) DO UPDATE SET
      public_key = excluded.public_key,
      counter = excluded.counter,
      transports = excluded.transports,
      device_type = excluded.device_type,
      backed_up = excluded.backed_up,
      label = excluded.label
  `).run(
    `bio_${randomBytes(6).toString('hex')}`,
    input.userId,
    input.credentialId,
    input.publicKey,
    Number(input.counter ?? 0),
    input.transports?.length ? JSON.stringify(input.transports) : null,
    input.deviceType ?? null,
    input.backedUp ? 1 : 0,
    input.label ?? null,
    now
  )
}

export async function getBiometricCredentialByCredentialId(credentialId: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<BiometricCredentialRow>('SELECT * FROM biometric_credentials WHERE credential_id = ? LIMIT 1', [credentialId])
    return result.rows[0] ? mapBiometricCredentialRow(result.rows[0]) : null
  }
  const row = getDb().prepare('SELECT * FROM biometric_credentials WHERE credential_id = ? LIMIT 1').get(credentialId) as BiometricCredentialRow | undefined
  return row ? mapBiometricCredentialRow(row) : null
}

export async function touchBiometricCredential(credentialId: string, counter: number) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE biometric_credentials SET counter = ?, last_used_at = ? WHERE credential_id = ?', [counter, new Date().toISOString(), credentialId])
    return
  }
  getDb().prepare(`
    UPDATE biometric_credentials
    SET counter = ?, last_used_at = ?
    WHERE credential_id = ?
  `).run(counter, new Date().toISOString(), credentialId)
}

export async function removeBiometricCredential(userId: string, credentialId: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres('DELETE FROM biometric_credentials WHERE user_id = ? AND credential_id = ?', [userId, credentialId])
    if (!(result.rowCount ?? 0)) throw new Error('Biometric credential not found.')
    return
  }
  const db = getDb()
  const result = db.prepare('DELETE FROM biometric_credentials WHERE user_id = ? AND credential_id = ?').run(userId, credentialId) as { changes?: number }
  if (!Number(result.changes ?? 0)) {
    throw new Error('Biometric credential not found.')
  }
}

export async function getNativeBiometricDevicesByUserId(userId: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<NativeBiometricDeviceRow>('SELECT * FROM native_biometric_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY COALESCE(last_used_at, created_at) DESC', [userId])
    return result.rows
  }
  return getDb().prepare('SELECT * FROM native_biometric_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY COALESCE(last_used_at, created_at) DESC').all(userId) as NativeBiometricDeviceRow[]
}

export async function getNativeBiometricDevice(userId: string, deviceId: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const result = await queryPostgres<NativeBiometricDeviceRow>('SELECT * FROM native_biometric_devices WHERE user_id = ? AND id = ? AND revoked_at IS NULL LIMIT 1', [userId, deviceId])
    return result.rows[0] ?? null
  }
  return (getDb().prepare('SELECT * FROM native_biometric_devices WHERE user_id = ? AND id = ? AND revoked_at IS NULL LIMIT 1').get(userId, deviceId) as NativeBiometricDeviceRow | undefined) ?? null
}

export async function saveNativeBiometricDevice(input: { userId: string; deviceId: string; publicKey: string; label: string }) {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    await queryPostgres('INSERT INTO native_biometric_devices (id, user_id, public_key, label, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL, NULL)', [input.deviceId, input.userId, input.publicKey, input.label, now])
    return
  }
  getDb().prepare('INSERT INTO native_biometric_devices (id, user_id, public_key, label, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL, NULL)').run(input.deviceId, input.userId, input.publicKey, input.label, now)
}

export async function touchNativeBiometricDevice(userId: string, deviceId: string) {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres('UPDATE native_biometric_devices SET last_used_at = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL', [now, userId, deviceId])
    if (!(result.rowCount ?? 0)) throw new Error('Native biometric device was revoked.')
    return
  }
  const result = getDb().prepare('UPDATE native_biometric_devices SET last_used_at = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL').run(now, userId, deviceId)
  if (!Number(result.changes ?? 0)) throw new Error('Native biometric device was revoked.')
}

export async function revokeNativeBiometricDevice(userId: string, deviceId: string) {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) {
    const result = await queryPostgres('UPDATE native_biometric_devices SET revoked_at = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL', [now, userId, deviceId])
    if (!(result.rowCount ?? 0)) throw new Error('Native biometric device not found.')
    return
  }
  const result = getDb().prepare('UPDATE native_biometric_devices SET revoked_at = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL').run(now, userId, deviceId)
  if (!Number(result.changes ?? 0)) throw new Error('Native biometric device not found.')
}

export async function createNativeBiometricChallenge(userId: string, purpose: 'registration' | 'approval') {
  await ensureDbReady()
  const now = new Date().toISOString()
  const id = `nbc_${randomBytes(12).toString('hex')}`
  const challenge = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + 2 * 60_000).toISOString()
  if (isPostgresEnabled()) {
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, 'DELETE FROM native_biometric_challenges WHERE expires_at <= ? OR used_at IS NOT NULL', [now])
      await queryPostgresClient(client, 'UPDATE native_biometric_challenges SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL', [now, userId, purpose])
      await queryPostgresClient(client, 'INSERT INTO native_biometric_challenges (id, user_id, purpose, challenge, expires_at, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)', [id, userId, purpose, challenge, expiresAt, now])
    })
  } else {
    const db = getDb()
    db.prepare('DELETE FROM native_biometric_challenges WHERE expires_at <= ? OR used_at IS NOT NULL').run(now)
    db.prepare('UPDATE native_biometric_challenges SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL').run(now, userId, purpose)
    db.prepare('INSERT INTO native_biometric_challenges (id, user_id, purpose, challenge, expires_at, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)').run(id, userId, purpose, challenge, expiresAt, now)
  }
  return { id, challenge, expiresAt }
}

export async function consumeNativeBiometricChallenge(userId: string, challengeId: string, purpose: 'registration' | 'approval') {
  await ensureDbReady()
  const now = new Date().toISOString()
  if (isPostgresEnabled()) return withPostgresTransaction(async client => {
    const result = await queryPostgresClient<NativeBiometricChallengeRow>(client, 'SELECT * FROM native_biometric_challenges WHERE id = ? AND user_id = ? AND purpose = ? AND used_at IS NULL LIMIT 1 FOR UPDATE', [challengeId, userId, purpose])
    const row = result.rows[0]
    if (!row || new Date(row.expires_at).getTime() <= Date.now()) throw new Error('Biometric challenge expired. Try again.')
    await queryPostgresClient(client, 'UPDATE native_biometric_challenges SET used_at = ? WHERE id = ?', [now, challengeId])
    return row
  })
  const db = getDb()
  const row = db.prepare('SELECT * FROM native_biometric_challenges WHERE id = ? AND user_id = ? AND purpose = ? AND used_at IS NULL LIMIT 1').get(challengeId, userId, purpose) as NativeBiometricChallengeRow | undefined
  if (!row || new Date(row.expires_at).getTime() <= Date.now()) throw new Error('Biometric challenge expired. Try again.')
  const consumed = db.prepare('UPDATE native_biometric_challenges SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now, challengeId)
  if (!Number(consumed.changes ?? 0)) throw new Error('Biometric challenge has already been used.')
  return row
}

export async function createBiometricApproval(userId: string, method: 'webauthn' | 'native_android' = 'webauthn') {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const token = `bioap_${randomBytes(24).toString('hex')}`
    const now = new Date().toISOString()
    const expiresAt = new Date(Date.now() + BIOMETRIC_APPROVAL_TTL_MINUTES * 60_000).toISOString()
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, 'DELETE FROM biometric_approvals WHERE expires_at <= ? OR used_at IS NOT NULL', [now])
      await queryPostgresClient(client, 'INSERT INTO biometric_approvals (token, user_id, expires_at, created_at, used_at, method) VALUES (?, ?, ?, ?, NULL, ?)', [token, userId, expiresAt, now, method])
    })
    return { token, expiresAt }
  }
  const db = getDb()
  cleanupExpiredWebAuthnArtifacts(db)
  const token = `bioap_${randomBytes(24).toString('hex')}`
  const now = new Date().toISOString()
  const expiresAt = new Date(Date.now() + BIOMETRIC_APPROVAL_TTL_MINUTES * 60_000).toISOString()
  db.prepare(`
    INSERT INTO biometric_approvals (token, user_id, expires_at, created_at, used_at, method)
    VALUES (?, ?, ?, ?, NULL, ?)
  `).run(token, userId, expiresAt, now, method)
  return { token, expiresAt }
}

export async function consumeBiometricApproval(userId: string, token: string) {
  await ensureDbReady()
  let method: string | undefined
  if (isPostgresEnabled()) {
    await withPostgresTransaction(async client => {
      const now = new Date().toISOString()
      await queryPostgresClient(client, 'DELETE FROM biometric_approvals WHERE expires_at <= ? OR used_at IS NOT NULL', [now])
      const result = await queryPostgresClient<BiometricApprovalRow>(client, 'SELECT * FROM biometric_approvals WHERE token = ? AND user_id = ? LIMIT 1 FOR UPDATE', [token, userId])
      const row = result.rows[0]
      if (!row || row.used_at) throw new Error('Biometric approval is invalid or already used.')
      if (new Date(row.expires_at).getTime() <= Date.now()) throw new Error('Biometric approval expired. Try again.')
      await queryPostgresClient(client, 'UPDATE biometric_approvals SET used_at = ? WHERE token = ?', [now, token])
      method = row.method
    })
    return method ?? 'webauthn'
  }
  const db = getDb()
  cleanupExpiredWebAuthnArtifacts(db)
  const row = db.prepare('SELECT * FROM biometric_approvals WHERE token = ? AND user_id = ? LIMIT 1').get(token, userId) as BiometricApprovalRow | undefined
  if (!row || row.used_at) {
    throw new Error('Biometric approval is invalid or already used.')
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    throw new Error('Biometric approval expired. Try again.')
  }
  const consumed = db.prepare('UPDATE biometric_approvals SET used_at = ? WHERE token = ? AND used_at IS NULL').run(new Date().toISOString(), token)
  if (!Number(consumed.changes ?? 0)) throw new Error('Biometric approval is invalid or already used.')
  return row.method ?? 'webauthn'
}

export async function upsertSecuritySettings(
  userId: string,
  updates: Partial<Pick<SecuritySettingsRecord, 'transactionPinEnabled' | 'twoFactorEnabled' | 'biometricEnabled' | 'nativeBiometricEnabled'>>
): Promise<SecuritySettingsRecord> {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    await withPostgresTransaction(async client => {
      const selected = await queryPostgresClient<SecuritySettingsRow>(client, 'SELECT * FROM security_settings WHERE user_id = ? LIMIT 1 FOR UPDATE', [userId])
      const row = selected.rows[0]
      const existing = row ? mapSecuritySettingsRow(row) : null
      const [webCountResult, nativeCountResult] = await Promise.all([
        queryPostgresClient<{ count: string }>(client, 'SELECT COUNT(*) AS count FROM biometric_credentials WHERE user_id = ?', [userId]),
        queryPostgresClient<{ count: string }>(client, 'SELECT COUNT(*) AS count FROM native_biometric_devices WHERE user_id = ? AND revoked_at IS NULL', [userId]),
      ])
      const hasPin = Boolean(row?.transaction_pin_hash && row?.transaction_pin_salt)
      const webCredentialCount = Number(webCountResult.rows[0]?.count ?? 0)
      const nativeCredentialCount = Number(nativeCountResult.rows[0]?.count ?? 0)
      const next = {
        transactionPinEnabled: hasPin ? (typeof updates.transactionPinEnabled === 'boolean' ? updates.transactionPinEnabled : existing?.transactionPinEnabled ?? false) : false,
        twoFactorEnabled: updates.twoFactorEnabled ?? existing?.twoFactorEnabled ?? false,
        biometricEnabled: webCredentialCount > 0 ? (updates.biometricEnabled ?? existing?.biometricEnabled ?? true) : false,
        nativeBiometricEnabled: nativeCredentialCount > 0 ? (updates.nativeBiometricEnabled ?? existing?.nativeBiometricEnabled ?? false) : false,
      }
      await queryPostgresClient(client, `
        INSERT INTO security_settings (user_id, transaction_pin_enabled, transaction_pin_hash, transaction_pin_salt, transaction_pin_failed_attempts, transaction_pin_locked_until, two_factor_enabled, biometric_enabled, native_biometric_enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET transaction_pin_enabled = excluded.transaction_pin_enabled, two_factor_enabled = excluded.two_factor_enabled, biometric_enabled = excluded.biometric_enabled, native_biometric_enabled = excluded.native_biometric_enabled, updated_at = excluded.updated_at
      `, [userId, next.transactionPinEnabled, row?.transaction_pin_hash ?? null, row?.transaction_pin_salt ?? null, Number(row?.transaction_pin_failed_attempts ?? 0), row?.transaction_pin_locked_until ?? null, next.twoFactorEnabled, next.biometricEnabled, next.nativeBiometricEnabled, existing?.createdAt ?? now, now])
    })
    const record = await getSecuritySettingsByUserId(userId)
    if (!record) throw new Error('Unable to persist security settings')
    return record
  }
  const db = getDb()
  const row = db
    .prepare('SELECT * FROM security_settings WHERE user_id = ? LIMIT 1')
    .get(userId) as SecuritySettingsRow | undefined
  const existing = row ? mapSecuritySettingsRow(row) : null
  const now = new Date().toISOString()
  const hasTransactionPin = Boolean(row?.transaction_pin_hash && row?.transaction_pin_salt)
  const webBiometricCredentialCount = Number((db.prepare('SELECT COUNT(*) AS count FROM biometric_credentials WHERE user_id = ?').get(userId) as { count?: number } | undefined)?.count ?? 0)
  const nativeBiometricCredentialCount = Number((db.prepare('SELECT COUNT(*) AS count FROM native_biometric_devices WHERE user_id = ? AND revoked_at IS NULL').get(userId) as { count?: number } | undefined)?.count ?? 0)
  const requestedPinEnabled = typeof updates.transactionPinEnabled === 'boolean'
    ? updates.transactionPinEnabled
    : existing?.transactionPinEnabled ?? false
  const next = {
    transactionPinEnabled: hasTransactionPin ? requestedPinEnabled : false,
    twoFactorEnabled: updates.twoFactorEnabled ?? existing?.twoFactorEnabled ?? false,
    biometricEnabled: webBiometricCredentialCount > 0
      ? (updates.biometricEnabled ?? existing?.biometricEnabled ?? true)
      : false,
    nativeBiometricEnabled: nativeBiometricCredentialCount > 0
      ? (updates.nativeBiometricEnabled ?? existing?.nativeBiometricEnabled ?? false)
      : false,
  }

  db.prepare(`
    INSERT INTO security_settings (
      user_id, transaction_pin_enabled, transaction_pin_hash, transaction_pin_salt, transaction_pin_failed_attempts, transaction_pin_locked_until, two_factor_enabled, biometric_enabled, native_biometric_enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      transaction_pin_enabled = excluded.transaction_pin_enabled,
      two_factor_enabled = excluded.two_factor_enabled,
      biometric_enabled = excluded.biometric_enabled,
      native_biometric_enabled = excluded.native_biometric_enabled,
      updated_at = excluded.updated_at
  `).run(
    userId,
    next.transactionPinEnabled ? 1 : 0,
    row?.transaction_pin_hash ?? null,
    row?.transaction_pin_salt ?? null,
    Number(row?.transaction_pin_failed_attempts ?? 0),
    row?.transaction_pin_locked_until ?? null,
    next.twoFactorEnabled ? 1 : 0,
    next.biometricEnabled ? 1 : 0,
    next.nativeBiometricEnabled ? 1 : 0,
    existing?.createdAt ?? now,
    now
  )

  const record = await getSecuritySettingsByUserId(userId)
  if (!record) throw new Error('Unable to persist security settings')
  return record
}

export async function upsertTransactionPin(userId: string, nextPin: string, currentPin?: string) {
  await ensureDbReady()
  assertValidTransactionPin(nextPin)
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    await withPostgresTransaction(async client => {
      const selected = await queryPostgresClient<SecuritySettingsRow>(client, 'SELECT * FROM security_settings WHERE user_id = ? LIMIT 1 FOR UPDATE', [userId])
      const row = selected.rows[0]
      if (row?.transaction_pin_hash && row.transaction_pin_salt) {
        if (!currentPin) throw new Error('Current transaction PIN is required.')
        assertValidTransactionPin(currentPin)
        if (hashTransactionPin(currentPin, row.transaction_pin_salt) !== row.transaction_pin_hash) throw new Error('Current transaction PIN is incorrect.')
      }
      const pin = createTransactionPinRecord(nextPin)
      await queryPostgresClient(client, `INSERT INTO security_settings (user_id, transaction_pin_enabled, transaction_pin_hash, transaction_pin_salt, transaction_pin_failed_attempts, transaction_pin_locked_until, two_factor_enabled, biometric_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET transaction_pin_enabled = excluded.transaction_pin_enabled, transaction_pin_hash = excluded.transaction_pin_hash, transaction_pin_salt = excluded.transaction_pin_salt, transaction_pin_failed_attempts = excluded.transaction_pin_failed_attempts, transaction_pin_locked_until = excluded.transaction_pin_locked_until, updated_at = excluded.updated_at`, [userId, true, pin.transactionPinHash, pin.transactionPinSalt, 0, null, row?.two_factor_enabled ?? false, row?.biometric_enabled ?? true, row?.created_at ?? now, now])
    })
    const record = await getSecuritySettingsByUserId(userId)
    if (!record) throw new Error('Unable to save transaction PIN.')
    return record
  }
  const db = getDb()
  const row = db.prepare('SELECT * FROM security_settings WHERE user_id = ? LIMIT 1').get(userId) as SecuritySettingsRow | undefined
  const now = new Date().toISOString()

  if (row?.transaction_pin_hash && row?.transaction_pin_salt) {
    if (!currentPin) {
      throw new Error('Current transaction PIN is required.')
    }
    assertValidTransactionPin(currentPin)
    const currentHash = hashTransactionPin(currentPin, row.transaction_pin_salt)
    if (currentHash !== row.transaction_pin_hash) {
      throw new Error('Current transaction PIN is incorrect.')
    }
  }

  const { transactionPinHash, transactionPinSalt } = createTransactionPinRecord(nextPin)
  db.prepare(`
    INSERT INTO security_settings (
      user_id, transaction_pin_enabled, transaction_pin_hash, transaction_pin_salt, transaction_pin_failed_attempts, transaction_pin_locked_until, two_factor_enabled, biometric_enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      transaction_pin_enabled = excluded.transaction_pin_enabled,
      transaction_pin_hash = excluded.transaction_pin_hash,
      transaction_pin_salt = excluded.transaction_pin_salt,
      transaction_pin_failed_attempts = excluded.transaction_pin_failed_attempts,
      transaction_pin_locked_until = excluded.transaction_pin_locked_until,
      updated_at = excluded.updated_at
  `).run(
    userId,
    1,
    transactionPinHash,
    transactionPinSalt,
    0,
    null,
    row?.two_factor_enabled ?? 0,
    row?.biometric_enabled ?? 1,
    row?.created_at ?? now,
    now
  )

  const record = await getSecuritySettingsByUserId(userId)
  if (!record) throw new Error('Unable to save transaction PIN.')
  return record
}

export async function resetTransactionPin(userId: string, nextPin: string) {
  await ensureDbReady()
  assertValidTransactionPin(nextPin)
  if (isPostgresEnabled()) {
    const now = new Date().toISOString()
    await withPostgresTransaction(async client => {
      const selected = await queryPostgresClient<SecuritySettingsRow>(client, 'SELECT * FROM security_settings WHERE user_id = ? LIMIT 1 FOR UPDATE', [userId])
      const row = selected.rows[0]
      const pin = createTransactionPinRecord(nextPin)
      await queryPostgresClient(client, `INSERT INTO security_settings (user_id, transaction_pin_enabled, transaction_pin_hash, transaction_pin_salt, transaction_pin_failed_attempts, transaction_pin_locked_until, two_factor_enabled, biometric_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET transaction_pin_enabled = excluded.transaction_pin_enabled, transaction_pin_hash = excluded.transaction_pin_hash, transaction_pin_salt = excluded.transaction_pin_salt, transaction_pin_failed_attempts = excluded.transaction_pin_failed_attempts, transaction_pin_locked_until = excluded.transaction_pin_locked_until, updated_at = excluded.updated_at`, [userId, true, pin.transactionPinHash, pin.transactionPinSalt, 0, null, row?.two_factor_enabled ?? false, row?.biometric_enabled ?? true, row?.created_at ?? now, now])
    })
    const record = await getSecuritySettingsByUserId(userId)
    if (!record) throw new Error('Unable to reset transaction PIN.')
    return record
  }
  const db = getDb()
  const row = db.prepare('SELECT * FROM security_settings WHERE user_id = ? LIMIT 1').get(userId) as SecuritySettingsRow | undefined
  const now = new Date().toISOString()
  const { transactionPinHash, transactionPinSalt } = createTransactionPinRecord(nextPin)

  db.prepare(`
    INSERT INTO security_settings (
      user_id, transaction_pin_enabled, transaction_pin_hash, transaction_pin_salt, transaction_pin_failed_attempts, transaction_pin_locked_until, two_factor_enabled, biometric_enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      transaction_pin_enabled = excluded.transaction_pin_enabled,
      transaction_pin_hash = excluded.transaction_pin_hash,
      transaction_pin_salt = excluded.transaction_pin_salt,
      transaction_pin_failed_attempts = excluded.transaction_pin_failed_attempts,
      transaction_pin_locked_until = excluded.transaction_pin_locked_until,
      updated_at = excluded.updated_at
  `).run(
    userId,
    1,
    transactionPinHash,
    transactionPinSalt,
    0,
    null,
    row?.two_factor_enabled ?? 0,
    row?.biometric_enabled ?? 1,
    row?.created_at ?? now,
    now
  )

  const record = await getSecuritySettingsByUserId(userId)
  if (!record) throw new Error('Unable to reset transaction PIN.')
  return record
}

export async function disableTransactionPin(userId: string, currentPin: string) {
  await ensureDbReady()
  assertValidTransactionPin(currentPin)
  if (isPostgresEnabled()) {
    const current = await queryPostgres<SecuritySettingsRow>('SELECT * FROM security_settings WHERE user_id = ? LIMIT 1', [userId])
    const row = current.rows[0]
    if (!row?.transaction_pin_hash || !row.transaction_pin_salt) throw new Error('Transaction PIN is not set.')
    if (hashTransactionPin(currentPin, row.transaction_pin_salt) !== row.transaction_pin_hash) throw new Error('Current transaction PIN is incorrect.')
    await queryPostgres('UPDATE security_settings SET transaction_pin_enabled = ?, transaction_pin_hash = NULL, transaction_pin_salt = NULL, transaction_pin_failed_attempts = ?, transaction_pin_locked_until = NULL, updated_at = ? WHERE user_id = ?', [false, 0, new Date().toISOString(), userId])
    const record = await getSecuritySettingsByUserId(userId)
    if (!record) throw new Error('Unable to update transaction PIN.')
    return record
  }
  const db = getDb()
  const row = db.prepare('SELECT * FROM security_settings WHERE user_id = ? LIMIT 1').get(userId) as SecuritySettingsRow | undefined
  if (!row?.transaction_pin_hash || !row.transaction_pin_salt) {
    throw new Error('Transaction PIN is not set.')
  }

  const currentHash = hashTransactionPin(currentPin, row.transaction_pin_salt)
  if (currentHash !== row.transaction_pin_hash) {
    throw new Error('Current transaction PIN is incorrect.')
  }

  db.prepare(`
    UPDATE security_settings
    SET transaction_pin_enabled = 0,
        transaction_pin_hash = NULL,
        transaction_pin_salt = NULL,
        transaction_pin_failed_attempts = 0,
        transaction_pin_locked_until = NULL,
        updated_at = ?
    WHERE user_id = ?
  `).run(new Date().toISOString(), userId)

  const record = await getSecuritySettingsByUserId(userId)
  if (!record) throw new Error('Unable to update transaction PIN.')
  return record
}

export async function verifyTransactionPinForUser(userId: string, pin: string) {
  await ensureDbReady()
  assertValidTransactionPin(pin)
  if (isPostgresEnabled()) return withPostgresTransaction(async client => {
    const selected = await queryPostgresClient<SecuritySettingsRow>(client, 'SELECT * FROM security_settings WHERE user_id = ? LIMIT 1 FOR UPDATE', [userId])
    const row = selected.rows[0]
    if (!row?.transaction_pin_hash || !row.transaction_pin_salt) throw new Error('Set up a transaction PIN before continuing.')
    if (row.transaction_pin_locked_until && new Date(row.transaction_pin_locked_until).getTime() > Date.now()) throw new Error(`Transaction PIN is temporarily locked until ${new Date(row.transaction_pin_locked_until).toLocaleString('en-NG')}.`)
    const now = new Date().toISOString()
    if (hashTransactionPin(pin, row.transaction_pin_salt) !== row.transaction_pin_hash) {
      const failedAttempts = Number(row.transaction_pin_failed_attempts ?? 0) + 1
      const lockedUntil = failedAttempts >= TRANSACTION_PIN_MAX_FAILED_ATTEMPTS ? new Date(Date.now() + TRANSACTION_PIN_LOCK_MINUTES * 60_000).toISOString() : null
      await queryPostgresClient(client, 'UPDATE security_settings SET transaction_pin_failed_attempts = ?, transaction_pin_locked_until = ?, updated_at = ? WHERE user_id = ?', [failedAttempts, lockedUntil, now, userId])
      if (lockedUntil) throw new Error(`Too many failed PIN attempts. Try again after ${new Date(lockedUntil).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' })}.`)
      throw new Error('Transaction PIN is incorrect.')
    }
    const updated = await queryPostgresClient<SecuritySettingsRow>(client, 'UPDATE security_settings SET transaction_pin_failed_attempts = ?, transaction_pin_locked_until = NULL, transaction_pin_enabled = ?, updated_at = ? WHERE user_id = ? RETURNING *', [0, true, now, userId])
    if (!updated.rows[0]) throw new Error('Unable to validate transaction PIN.')
    return mapSecuritySettingsRow(updated.rows[0])
  })
  const db = getDb()
  const row = db.prepare('SELECT * FROM security_settings WHERE user_id = ? LIMIT 1').get(userId) as SecuritySettingsRow | undefined
  if (!row?.transaction_pin_hash || !row.transaction_pin_salt) {
    throw new Error('Set up a transaction PIN before continuing.')
  }

  if (row.transaction_pin_locked_until && new Date(row.transaction_pin_locked_until).getTime() > Date.now()) {
    throw new Error(`Transaction PIN is temporarily locked until ${new Date(row.transaction_pin_locked_until).toLocaleString('en-NG')}.`)
  }

  const nextHash = hashTransactionPin(pin, row.transaction_pin_salt)
  if (nextHash !== row.transaction_pin_hash) {
    const failedAttempts = Number(row.transaction_pin_failed_attempts ?? 0) + 1
    const lockedUntil = failedAttempts >= TRANSACTION_PIN_MAX_FAILED_ATTEMPTS
      ? new Date(Date.now() + TRANSACTION_PIN_LOCK_MINUTES * 60_000).toISOString()
      : null

    db.prepare(`
      UPDATE security_settings
      SET transaction_pin_failed_attempts = ?,
          transaction_pin_locked_until = ?,
          updated_at = ?
      WHERE user_id = ?
    `).run(failedAttempts, lockedUntil, new Date().toISOString(), userId)

    if (lockedUntil) {
      throw new Error(`Too many failed PIN attempts. Try again after ${new Date(lockedUntil).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' })}.`)
    }
    throw new Error('Transaction PIN is incorrect.')
  }

  db.prepare(`
    UPDATE security_settings
    SET transaction_pin_failed_attempts = 0,
        transaction_pin_locked_until = NULL,
        transaction_pin_enabled = 1,
        updated_at = ?
    WHERE user_id = ?
  `).run(new Date().toISOString(), userId)

  const record = await getSecuritySettingsByUserId(userId)
  if (!record) throw new Error('Unable to validate transaction PIN.')
  return record
}

export async function verifySensitiveActionAuthorization(
  userId: string,
  input: {
    transactionPin?: string
    biometricApprovalToken?: string
  }
) {
  const transactionPin = typeof input.transactionPin === 'string' ? input.transactionPin.trim() : ''
  const biometricApprovalToken = typeof input.biometricApprovalToken === 'string' ? input.biometricApprovalToken.trim() : ''

  if (transactionPin) {
    return verifyTransactionPinForUser(userId, transactionPin)
  }

  if (biometricApprovalToken) {
    const approvalMethod = await consumeBiometricApproval(userId, biometricApprovalToken)
    const settings = await getSecuritySettingsByUserId(userId)
    const enabled = approvalMethod === 'native_android'
      ? settings?.hasNativeBiometricCredential && settings.nativeBiometricEnabled
      : settings?.hasWebBiometricCredential && settings.biometricEnabled
    if (!enabled) {
      throw new Error('Biometric approval is not enabled for this account.')
    }
    return settings
  }

  throw new Error('Transaction PIN or biometric approval is required.')
}

export async function markNotificationsReadByUserId(userId: string) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres('UPDATE notifications SET read = ? WHERE user_id = ?', [true, userId])
    return getNotificationsForUser(userId)
  }
  getDb().prepare('UPDATE notifications SET read = 1 WHERE user_id = ?').run(userId)
  return getNotificationsForUser(userId)
}

export async function insertAuditLog(input: {
  userId?: string
  actorUserId?: string
  action: string
  entityType: string
  entityId: string
  metadata?: Record<string, unknown>
}) {
  await ensureDbReady()
  if (isPostgresEnabled()) {
    await queryPostgres(`
      INSERT INTO audit_logs (id, user_id, actor_user_id, action, entity_type, entity_id, metadata, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      `audit_${randomBytes(6).toString('hex')}`, input.userId ?? null, input.actorUserId ?? null,
      input.action, input.entityType, input.entityId, input.metadata ? JSON.stringify(input.metadata) : null,
      new Date().toISOString(),
    ])
    return
  }
  getDb().prepare(`
    INSERT INTO audit_logs (id, user_id, actor_user_id, action, entity_type, entity_id, metadata, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    `audit_${randomBytes(6).toString('hex')}`,
    input.userId ?? null,
    input.actorUserId ?? null,
    input.action,
    input.entityType,
    input.entityId,
    input.metadata ? JSON.stringify(input.metadata) : null,
    new Date().toISOString()
  )
}

export async function listAuditLogs(input?: { limit?: number; reference?: string }): Promise<AuditLog[]> {
  await ensureDbReady()
  const limit = Math.max(1, Math.min(100, input?.limit ?? 50))
  if (isPostgresEnabled()) {
    const result = input?.reference?.trim()
      ? await queryPostgres<AuditLogRow>('SELECT * FROM audit_logs WHERE entity_id = ? OR metadata LIKE ? ORDER BY created_at DESC LIMIT ?', [input.reference.trim(), `%${input.reference.trim()}%`, limit])
      : await queryPostgres<AuditLogRow>('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?', [limit])
    return result.rows.map(mapAuditLogRow)
  }
  const rows = input?.reference?.trim()
    ? getDb()
      .prepare(`
        SELECT * FROM audit_logs
        WHERE entity_id = ?
           OR metadata LIKE ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(input.reference.trim(), `%${input.reference.trim()}%`, limit) as AuditLogRow[]
    : getDb()
      .prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as AuditLogRow[]
  return rows.map(mapAuditLogRow)
}

export function sanitizeUser(user: StoredUser): User {
  const { passwordHash, passwordSalt, ...safeUser } = user
  void passwordHash
  void passwordSalt
  return {
    ...safeUser,
    accountStatus: safeUser.accountStatus ?? 'active',
    isAdmin: isAdminEmail(safeUser.email),
  }
}

export function maskDocumentNumber(documentType: string, documentNumber: string) {
  const trimmed = documentNumber.trim()
  if (!trimmed) return ''
  if (documentType !== 'bvn' && documentType !== 'nin') return trimmed
  if (trimmed.length <= 4) return trimmed
  return `${'*'.repeat(Math.max(0, trimmed.length - 4))}${trimmed.slice(-4)}`
}

export function verifyPassword(user: StoredUser, password: string): boolean {
  return hashPassword(password, user.passwordSalt) === user.passwordHash
}

export function buildHandle(name: string, email: string): string {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '') || email.split('@')[0]
  return `@${base.slice(0, 16)}`
}

export function buildReferralCode(name: string): string {
  const prefix = name.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 5).padEnd(5, 'X')
  return `${prefix}${randomBytes(2).toString('hex').toUpperCase()}`
}

export function buildVirtualAccount(userName: string, sequence: number): Wallet['virtualAccounts'][number] {
  const accountNumber = `90${String(23450000 + sequence).padStart(8, '0')}`.slice(0, 10)

  return {
    bank: 'Moniepoint',
    accountNumber,
    accountName: `${userName.toUpperCase()} MAFITAPAY`,
    provider: 'moniepoint',
  }
}

export async function createUser(input: { name: string; email: string; phone: string; password: string; referralCode?: string }) {
  const email = input.email.trim().toLowerCase()
  const phone = input.phone.trim()
  const referralCodeInput = typeof (input as { referralCode?: string }).referralCode === 'string'
    ? (input as { referralCode?: string }).referralCode?.trim().toUpperCase() || ''
    : ''

  const existingUser = await getUserByEmail(email)
  if (existingUser) {
    throw new Error('An account with this email already exists.')
  }

  const existingPhoneUser = await getUserByPhone(phone)
  if (existingPhoneUser) {
    throw new Error('An account with this phone number already exists.')
  }

  let inviter: StoredUser | null = null
  if (referralCodeInput) {
    inviter = await getUserByReferralCode(referralCodeInput)
    if (!inviter) {
      throw new Error('Referral code is invalid.')
    }
  }

  const { passwordHash, passwordSalt } = createPasswordRecord(input.password)
  const id = `u_${randomBytes(6).toString('hex')}`
  const now = new Date().toISOString()
  const user: StoredUser = {
    id,
    name: input.name.trim(),
    email,
    phone,
    handle: buildHandle(input.name, email),
    referralCode: buildReferralCode(input.name),
    referredByUserId: inviter?.id,
    referredByReferralCode: inviter?.referralCode,
    referredAt: inviter ? now : undefined,
    accountStatus: 'pending_verification',
    kycStatus: 'pending',
    tier: 'basic',
    createdAt: now,
    passwordHash,
    passwordSalt,
  }
  await ensureDbReady()
  const wallet = {
    balance: 0,
    lockedBalance: 0,
    reserveBalance: 0,
    reserveLockedBalance: 0,
    currency: 'NGN' as const,
    virtualAccounts: [],
  }

  if (isPostgresEnabled()) {
    await withPostgresTransaction(async client => {
      await queryPostgresClient(client, `
        INSERT INTO users (id, name, email, phone, handle, "referralCode", "referredByUserId", "referredByReferralCode", "referredAt", "accountStatus", "kycStatus", tier, "createdAt", "passwordHash", "passwordSalt")
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        user.id, user.name, user.email, user.phone, user.handle, user.referralCode,
        user.referredByUserId ?? null, user.referredByReferralCode ?? null, user.referredAt ?? null,
        user.accountStatus, user.kycStatus, user.tier, user.createdAt, user.passwordHash, user.passwordSalt,
      ])
      await queryPostgresClient(client, `
        INSERT INTO wallets (user_id, balance, locked_balance, currency, virtual_accounts) VALUES (?, ?, ?, ?, ?)
      `, [user.id, wallet.balance, wallet.lockedBalance, wallet.currency, JSON.stringify(wallet.virtualAccounts)])
      await queryPostgresClient(client, `
        INSERT INTO security_settings (user_id, transaction_pin_enabled, transaction_pin_hash, transaction_pin_salt, transaction_pin_failed_attempts, transaction_pin_locked_until, two_factor_enabled, biometric_enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [user.id, 0, null, null, 0, null, 0, 1, now, now])
    })
    return user
  }

  const db = getDb()
  db.exec('BEGIN')
  try {
    db.prepare(`
      INSERT INTO users (
        id, name, email, phone, handle, referralCode, referredByUserId, referredByReferralCode, referredAt, accountStatus, kycStatus, tier, createdAt, passwordHash, passwordSalt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      user.id,
      user.name,
      user.email,
      user.phone,
      user.handle,
      user.referralCode,
      user.referredByUserId ?? null,
      user.referredByReferralCode ?? null,
      user.referredAt ?? null,
      user.accountStatus,
      user.kycStatus,
      user.tier,
      user.createdAt,
      user.passwordHash,
      user.passwordSalt
    )
    db.prepare(`
      INSERT INTO wallets (user_id, balance, locked_balance, currency, virtual_accounts)
      VALUES (?, ?, ?, ?, ?)
    `).run(user.id, wallet.balance, wallet.lockedBalance, wallet.currency, JSON.stringify(wallet.virtualAccounts))
    db.prepare(`
      INSERT INTO security_settings (
        user_id, transaction_pin_enabled, transaction_pin_hash, transaction_pin_salt, transaction_pin_failed_attempts, transaction_pin_locked_until, two_factor_enabled, biometric_enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(user.id, 0, null, null, 0, null, 0, 1, now, now)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  return user
}

export function createNotification(
  input: Omit<NotificationRecord, 'id' | 'createdAt' | 'read'> &
    Partial<Pick<NotificationRecord, 'id' | 'createdAt' | 'read'>>
) {
  return {
    id: input.id ?? `n_${randomBytes(6).toString('hex')}`,
    userId: input.userId,
    title: input.title,
    message: input.message,
    type: input.type,
    read: input.read ?? false,
    createdAt: input.createdAt ?? new Date().toISOString(),
  } satisfies NotificationRecord
}
