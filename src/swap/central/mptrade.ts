import { ceil, eq, floor, gt, lt, mul } from 'biggystring'
import {
  asArray,
  asBoolean,
  asEither,
  asJSON,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue
} from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeFetchResponse,
  EdgeMemo,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeTokenId,
  EdgeTransaction,
  JsonObject,
  SwapAboveLimitError,
  SwapBelowLimitError,
  SwapCurrencyError,
  SwapPermissionError
} from 'edge-core-js/types'

import { mptrade as mptradeMapping } from '../../mappings/mptrade'
import {
  checkInvalidTokenIds,
  checkWhitelistedMainnetCodes,
  getCurrencyMultiplier,
  getMaxSwappable,
  makeSwapPluginQuote,
  mapToStringMap,
  quoteFullBalance,
  SwapOrder
} from '../../util/swapHelpers'
import {
  convertRequest,
  describeReply,
  getAddress,
  makeQueryParams,
  memoType,
  snooze
} from '../../util/utils'
import { createEvmApprovalEdgeTransactions } from '../defi/defiUtils'
import { asNumberString, EdgeSwapRequestPlugin, StringMap } from '../types'
import { asOptionalBlank } from './changenow'

/**
 * One MoonPay Trade API, two Edge registrations, split by VENUE because `isDex`
 * lives on the plugin rather than the quote:
 *
 * - `mptrade` (this file, CENTRALIZED): every route whose settlement a server
 *   can gate. EVM payloads carry a MoonPay Trade server signature the router
 *   requires, `alt-vm` sources pay an operator-issued deposit address, and
 *   every cross-chain route releases funds through a bridge whose escrow is
 *   operator-run for part of their set. That is what the Edge DEX litmus asks,
 *   not whether defi shows up in the implementation.
 * - `mptradedefi` (`defi/mptradeDefi.ts`, DEX): every route settled on a
 *   permissionless venue, which today is Solana-to-Solana. MoonPay Trade
 *   invokes the underlying program directly with no router of its own, no order
 *   state depends on user identity, and delivery happens inside the user's own
 *   atomic transaction, so no party can gate it after signing. The id is
 *   venue-generic, not chain-specific: the route set can grow.
 *
 * `handlesRoute` partitions every pair between the two, so a route is quoted
 * exactly once and never by both.
 *
 * Both registrations carry the MoonPay Trade brand, and their display names say
 * which venue each covers, since Swap Settings and the preferred-provider
 * picker show `displayName` alone.
 */
export interface MpTradeVariant {
  swapInfo: EdgeSwapInfo
  handlesRoute: (fromPluginId: string, toPluginId: string) => boolean
}

/** The one route family whose settlement is the user's own atomic transaction. */
export const isSolanaSameChainRoute = (
  fromPluginId: string,
  toPluginId: string
): boolean => fromPluginId === 'solana' && toPluginId === 'solana'

export const mpTradeSwapInfo: EdgeSwapInfo = {
  pluginId: 'mptrade',
  isDex: false,
  displayName: 'MoonPay Trade (Centralized)',
  supportEmail: 'support@edge.app'
}

const centralVariant: MpTradeVariant = {
  swapInfo: mpTradeSwapInfo,
  handlesRoute: (fromPluginId, toPluginId) =>
    !isSolanaSameChainRoute(fromPluginId, toPluginId)
}

const asInitOptions = asObject({
  apiKey: asString
})

const MPTRADE_API_URL = 'https://api-v2.swaps.xyz/api'
const NATIVE_TOKEN_ADDRESS = '0x0000000000000000000000000000000000000000'
// MoonPay Trade quotes are time-sensitive on-chain routes; keep them
// short-lived.
const EXPIRATION_MS = 1000 * 60
// Slippage tiers in basis points, per MoonPay Trade's own guidance: stables
// need no more than 10, major assets 50, and the long tail 100. The band is not
// a display nicety here. The quote publishes `amountOutMin`, which IS the
// amount Edge commits to, so a tighter band directly raises the number the user
// is guaranteed to receive.
const SLIPPAGE_BPS_STABLE = 10
const SLIPPAGE_BPS_MAJOR = 50
const SLIPPAGE_BPS_DEFAULT = 100

/**
 * Codes are chain-agnostic: USDC on Base and USDC on Arbitrum carry the same
 * price risk between quote and settlement, so they share a tier. Both sets are
 * a starting point the info server can retune per route popularity without an
 * app release (see `asMpTradeInfoPayload`).
 */
const STABLE_CURRENCY_CODES = new Set([
  'DAI',
  'FDUSD',
  'GUSD',
  'PYUSD',
  'TUSD',
  'USDC',
  'USDE',
  'USDP',
  'USDS',
  'USDT'
])
const MAJOR_CURRENCY_CODES = new Set([
  'AVAX',
  'BCH',
  'BNB',
  'BTC',
  'ETH',
  'LTC',
  'SOL',
  'TRX',
  'WBTC',
  'WETH',
  'XRP'
])
// Backoff between `registerTxs` attempts, one entry per retry. The user's
// coins are already at the provider's deposit address by the time registration
// runs, so a transient failure is worth retrying, but `approve` waits on this
// budget, so it stays under four seconds.
const REGISTER_RETRY_DELAYS_MS = [250, 500, 1000, 2000]
// The HyperCore engine reports a stand-in txid while the ledger hash of a send
// is unknown, and puts the hash in the transaction's `explorerPath` later.
const HYPERCORE_STAND_IN_PREFIX = 'hypercore-nonce-'
const HYPERCORE_HASH_POLL_MS = 3000
const HYPERCORE_HASH_TIMEOUT_MS = 60000
// How far a send's ledger date may lie from the date the wallet gave it.
const HYPERCORE_DATE_MARGIN_S = 24 * 60 * 60

// MoonPay Trade explorer base for the saved swap action.
const ORDER_URI = 'https://explorer.swaps.xyz/tx/'
// Solana has no "zero address"; the system program stands in as the spend
// target's public address, matching how rango names a native SOL source. The
// engine ignores it and executes `otherParams.unsignedTx`.
const SOLANA_SYSTEM_PROGRAM_ID = '11111111111111111111111111111111'

// Maps EdgeCurrencyPluginId -> MoonPay Trade numeric chainId (as a string).
const MAINNET_CODE_TRANSCRIPTION: StringMap = mapToStringMap(mptradeMapping)

const asHyperCoreHash = asObject({
  explorerPath: (raw: unknown): string => {
    const hash = asString(raw)
    if (hash.trim() === '') throw new TypeError('Expected a transaction hash')
    return hash
  }
})

/**
 * The shape of `getAction`'s `tx` depends on the SOURCE chain's `vmId`, so each
 * one gets its own cleaner and its own spend builder:
 *
 * - `evm`: router calldata. `data` is `'0x'` when the route is a plain value
 *   send to a bridge contract (every EVM -> alt-vm route observed).
 * - `solana`: an unsigned v0 `VersionedTransaction`, base64. `SolanaEngine`
 *   deserializes it out of `otherParams.unsignedTx`.
 * - `alt-vm`: a deposit address on the source chain, with `toExtra` carrying
 *   the memo/tag when that chain needs one.
 * - `hypercore`: a Hyperliquid `sendAsset` user action paying a deposit
 *   address from the spot balance, with `amount` as a decimal string.
 */
const asMpTradeEvmTx = asObject({
  to: asString,
  data: asString,
  value: asString
})

const asMpTradeSolanaTx = asObject({
  base64Tx: asString
})

const asMpTradeAltVmTx = asObject({
  to: asString,
  // A destination tag can arrive as a number (XRP tags are numeric), and the
  // valid tag `0` must survive: accept either shape, treat only null or blank
  // as absent.
  toExtra: asOptionalBlank(asNumberString),
  value: asString
})

const asMpTradeHyperCoreTx = asObject({
  type: asValue('sendAsset'),
  destination: asString,
  sourceDex: asValue('spot'),
  destinationDex: asString,
  token: asString,
  amount: asString
})

const asMpTradeAmount = asObject({
  amount: asString,
  address: asString,
  isNative: asBoolean,
  decimals: asOptional(asNumber)
})

/**
 * Everything outside `tx`, which is identical across route models. `tx` stays
 * `unknown` here and is cleaned by the branch that knows its `vmId`.
 */
const asMpTradeAction = asObject({
  tx: asUnknown,
  txId: asString,
  amountIn: asMpTradeAmount,
  amountOut: asMpTradeAmount,
  amountOutMin: asMpTradeAmount,
  vmId: asString,
  requiresTokenApproval: asBoolean,
  // Registration is how MoonPay Trade starts tracking an order it did not
  // itself broadcast. The partner requires it on every route that sets this
  // flag, EVM included: an unregistered order sits pending in their tracking.
  requiresRegisterTransaction: asOptional(asBoolean, false),
  executionsType: asString
})

/**
 * `getPaths` amount limits. Both fields are DECIMAL strings on the SOURCE
 * token, NOT the base units a request's `nativeAmount` uses, so they have to be
 * scaled by `srcToken.decimals` before any comparison. The MoonPay Trade API
 * reference calls them base units; the live API disagrees, and a 6.4 ETH
 * ceiling read as 6.4 wei rejects every real quote. Both are `null` whenever
 * the route carries no limit.
 */
const asMpTradeAmountLimits = asObject({
  minAmount: asOptional(asString),
  maxAmount: asOptional(asString)
})

const asMpTradePath = asObject({
  chainId: asNumber,
  /** Either `'all'` or the explicit list of destination tokens. */
  tokens: asOptional(
    asEither(asValue('all'), asArray(asObject({ address: asString }))),
    'all'
  ),
  supportsExactAmountIn: asOptional(asBoolean, true),
  amountLimits: asOptional(asMpTradeAmountLimits)
})

/**
 * The source token's own limits, plus the decimals that scale them. The API
 * leaves `decimals` out for tokens it holds no metadata for, as with every
 * HyperCore source.
 */
const asMpTradeSrcToken = asObject({
  decimals: asOptional(asNumber),
  minAmount: asOptional(asString),
  maxAmount: asOptional(asString)
})

const asMpTradePaths = asObject({
  srcToken: asMpTradeSrcToken,
  paths: asArray(asMpTradePath)
})

const asMpTradeError = asObject({
  success: asValue(false),
  error: asObject({
    code: asString,
    message: asOptional(asString, ''),
    statusCode: asOptional(asNumber)
  })
})

const asMpTradeRegisterResults = asArray(
  asObject({
    success: asBoolean,
    error: asOptional(asString)
  })
)

/**
 * Runtime configuration from the info server, keyed per registration under
 * `corePlugins.<pluginId>`. Every field is optional and the whole payload is read
 * through `asMaybe`, so a malformed or absent payload silently falls back to the
 * built-in tiers rather than failing a quote.
 */
const asMpTradeInfoPayload = asObject({
  slippageBps: asOptional(
    asObject({
      stable: asOptional(asNumber),
      major: asOptional(asNumber),
      default: asOptional(asNumber)
    })
  )
})

interface SlippageTiers {
  stable: number
  major: number
  default: number
}

export const resolveSlippageTiers = (
  infoPayload: JsonObject
): SlippageTiers => {
  const payload = asMaybe(asMpTradeInfoPayload)(infoPayload)
  const slippageBps = payload?.slippageBps
  return {
    stable: slippageBps?.stable ?? SLIPPAGE_BPS_STABLE,
    major: slippageBps?.major ?? SLIPPAGE_BPS_MAJOR,
    default: slippageBps?.default ?? SLIPPAGE_BPS_DEFAULT
  }
}

const currencyTierBps = (
  currencyCode: string,
  tiers: SlippageTiers
): number => {
  const code = currencyCode.toUpperCase()
  if (STABLE_CURRENCY_CODES.has(code)) return tiers.stable
  if (MAJOR_CURRENCY_CODES.has(code)) return tiers.major
  return tiers.default
}

/**
 * A route is only as tight as its looser leg: a stablecoin paid out in a long
 * tail asset carries the long tail's price risk, so the wider band wins.
 */
export const resolveSlippageBps = (
  request: Pick<EdgeSwapRequestPlugin, 'fromCurrencyCode' | 'toCurrencyCode'>,
  tiers: SlippageTiers
): number =>
  Math.max(
    currencyTierBps(request.fromCurrencyCode, tiers),
    currencyTierBps(request.toCurrencyCode, tiers)
  )

export type MpTradeAction = ReturnType<typeof asMpTradeAction>
type MpTradeError = ReturnType<typeof asMpTradeError>

/**
 * The quote order plus the raw action it came from, so the plugin can decide
 * after broadcast whether the route needs `registerTxs`.
 */
type MpTradeSwapOrder = SwapOrder & { action: MpTradeAction }

/** What `getPaths` settles about a pair, before any order exists. */
interface MpTradeRoute {
  fromPluginId: string
  toPluginId: string
  fromChainId: string
  toChainId: string
  fromTokenAddress: string
  toTokenAddress: string
  /** The requested amount, clamped to the route ceiling on a max request. */
  swapAmount: string
}

/** Source-chain VMs this plugin knows how to execute. */
const SUPPORTED_VM_IDS = ['evm', 'solana', 'alt-vm', 'hypercore']

/**
 * Context resolved from the swap request, passed to the pure spend-info
 * builder so it can be unit tested without a wallet or network.
 */
export interface MpTradeSpendContext {
  action: MpTradeAction
  /** The registration that quoted the route; recorded on the saved action. */
  swapInfo: EdgeSwapInfo
  fromPluginId: string
  toPluginId: string
  fromTokenId: string | null
  toTokenId: string | null
  fromAddress: string
  toAddress: string
  toWalletId: string
}

/**
 * Turn a parsed MoonPay Trade `getAction` response into the `EdgeSpendInfo`
 * that executes the swap, choosing the execution model from the SOURCE chain's
 * `vmId`:
 *
 * - `evm`: send `tx.data` calldata to the router at `tx.to`. A native source
 *   funds the router with `tx.value`; an ERC20 source must first approve
 *   `tx.to` (see the plugin's `fetchSwapQuoteInner`).
 * - `solana`: hand the engine the unsigned transaction; the spend target is
 *   descriptive only.
 * - `alt-vm`: pay `tx.value` to the deposit address at `tx.to`, carrying
 *   `tx.toExtra` as the chain's memo when the route supplies one.
 * - `hypercore`: pay `amountIn` to `tx.destination`, passing the destination
 *   dex so the engine signs the same `sendAsset` the route describes.
 *
 * Pure and synchronous for testability.
 */
export const makeMpTradeSpendInfo = (
  context: MpTradeSpendContext
): EdgeSpendInfo => {
  const {
    action,
    swapInfo,
    fromPluginId,
    toPluginId,
    fromTokenId,
    toTokenId,
    fromAddress,
    toAddress,
    toWalletId
  } = context
  const { txId, amountIn, amountOutMin, vmId } = action

  let fromNativeAmount: string
  let publicAddress: string
  let memos: EdgeMemo[] = []
  let otherParams: EdgeSpendInfo['otherParams']

  switch (vmId) {
    case 'solana': {
      const tx = asMpTradeSolanaTx(action.tx)
      fromNativeAmount = amountIn.amount
      // The engine executes `unsignedTx`; this address only labels the spend.
      publicAddress = amountIn.isNative
        ? SOLANA_SYSTEM_PROGRAM_ID
        : amountIn.address
      otherParams = { unsignedTx: tx.base64Tx }
      break
    }
    case 'hypercore': {
      const tx = asMpTradeHyperCoreTx(action.tx)
      fromNativeAmount = amountIn.amount
      publicAddress = tx.destination
      otherParams = { destinationDex: tx.destinationDex }
      break
    }
    case 'alt-vm': {
      const tx = asMpTradeAltVmTx(action.tx)
      fromNativeAmount = tx.value
      publicAddress = tx.to
      if (tx.toExtra != null && tx.toExtra !== '') {
        memos = [{ type: memoType(fromPluginId), value: tx.toExtra }]
      }
      break
    }
    default: {
      const tx = asMpTradeEvmTx(action.tx)
      // For a native source the wallet must send `tx.value`; for a token source
      // the router pulls the approved amount and the tx itself carries no value.
      fromNativeAmount = fromTokenId == null ? tx.value : amountIn.amount
      publicAddress = tx.to
      // An EVM route into a non-EVM destination is a plain value send to the
      // bridge contract and carries no calldata; an empty hex memo would make
      // the engine build a data field of `0x` for no reason.
      const data = tx.data.replace(/^0x/, '')
      if (data !== '') memos = [{ type: 'hex', value: data }]
      break
    }
  }

  const spendInfo: EdgeSpendInfo = {
    tokenId: fromTokenId,
    spendTargets: [
      {
        nativeAmount: fromNativeAmount,
        publicAddress
      }
    ],
    memos,
    ...(otherParams == null ? {} : { otherParams }),
    networkFeeOption: 'high',
    assetAction: {
      assetActionType: 'swap'
    },
    savedAction: {
      actionType: 'swap',
      swapInfo,
      orderId: txId,
      orderUri: ORDER_URI + txId,
      // MoonPay Trade commits to `amountOutMin`: the route's on-chain floor,
      // which the user receives or the swap does not settle. Quoting that floor
      // rather than the expected `amountOut` is what makes this a FIXED quote,
      // on MoonPay Trade's own recommendation. The user may receive more; they
      // can never receive less, which is exactly what a fixed quote promises.
      isEstimate: false,
      toAsset: {
        pluginId: toPluginId,
        tokenId: toTokenId,
        nativeAmount: amountOutMin.amount
      },
      fromAsset: {
        pluginId: fromPluginId,
        tokenId: fromTokenId,
        nativeAmount: amountIn.amount
      },
      payoutAddress: toAddress,
      payoutWalletId: toWalletId,
      refundAddress: fromAddress
    }
  }
  return spendInfo
}

/**
 * MoonPay Trade publishes a closed `code` enum, so an error classifies on the
 * code itself rather than on words in the human-readable message. These are the
 * codes that mean the provider cannot serve the PAIR, which is how the core
 * ranks a currency error. `INVALID_ADDRESS_FORMAT` belongs here because MoonPay
 * Trade rejects address formats it cannot pay: Zcash routes take only `t3…`
 * P2SH addresses, so every `t1…` and every unified `u1…` Edge hands them comes
 * back that way, which from the user's side is the pair not being served.
 */
const CURRENCY_ERROR_CODES = new Set([
  'INVALID_ADDRESS_FORMAT',
  'INVALID_DESTINATION_TOKEN',
  'INVALID_SOURCE_TOKEN',
  'NO_AVAILABLE_ROUTE',
  'UNSUPPORTED_NETWORK',
  'UNSUPPORTED_NETWORK_PAIR',
  'UNSUPPORTED_NETWORK_TOKEN_PAIR',
  'UNSUPPORTED_SWAP_DIRECTION'
])
const BELOW_LIMIT_CODES = new Set(['AMOUNT_TOO_LOW', 'INVALID_AMOUNT_ZERO'])
const ABOVE_LIMIT_CODES = new Set(['AMOUNT_TOO_HIGH'])
/**
 * Codes where the provider serves the pair and simply failed this attempt.
 * These stay plain errors so the core ranks them below any provider that can
 * actually quote, instead of reading as an unsupported pair. `WALLET_SCREENED`
 * is deliberate rather than unmapped: it is a compliance rejection of the
 * wallet, which no Edge swap error describes, and calling it a geo restriction
 * would tell the user the wrong thing about why.
 */
const PROVIDER_ERROR_CODES = new Set([
  'INSUFFICIENT_LIQUIDITY',
  'INTERNAL_SERVER_ERROR',
  'WALLET_SCREENED'
])

// Fallback for a code outside the published enum, applied only to a 4xx (see
// `throwMpTradeError`). Limit keywords are checked BEFORE the currency ones,
// since a limit failure often names the route or token too ("amount too low for
// this route") and the limit is the more specific, more useful error. Kept as
// whole phrases rather than bare substrings: 'LOW' alone also matches
// ALLOWANCE, 'MIN' matches TERMINATED.
const BELOW_LIMIT_KEYWORDS = [
  'TOO_LOW',
  'TOO LOW',
  'TOO_SMALL',
  'TOO SMALL',
  'MINIMUM',
  'BELOW'
]
const ABOVE_LIMIT_KEYWORDS = [
  'TOO_HIGH',
  'TOO HIGH',
  'TOO_LARGE',
  'TOO LARGE',
  'MAXIMUM',
  'EXCEED',
  'ABOVE'
]
const CURRENCY_ERROR_KEYWORDS = [
  'TOKEN',
  'CHAIN',
  'ROUTE',
  'PATH',
  'PAIR',
  'UNSUPPORTED',
  'NOT_FOUND',
  'NO_QUOTE',
  'ADDRESS'
]

/**
 * Scale a decimal `getPaths` limit into the source token's base units, which is
 * what every amount on an `EdgeSwapRequest` is expressed in. A token with few
 * decimals can leave a fractional residue, so a floor limit rounds UP and a
 * ceiling limit rounds DOWN — neither may widen the range the route allows.
 */
const limitToNative = (
  limit: string,
  decimals: number,
  roundUp: boolean
): string => {
  const scaled = mul(limit, `1${'0'.repeat(decimals)}`)
  return roundUp ? ceil(scaled, 0) : floor(scaled, 0)
}

/**
 * Translate a MoonPay Trade error response into the closest Edge swap error,
 * classifying on the published `code`. `status` is the HTTP status the body
 * arrived with, used only by the keyword fallback.
 */
const throwMpTradeError = (
  swapInfo: EdgeSwapInfo,
  swapError: MpTradeError,
  request: EdgeSwapRequestPlugin,
  endpoint: string,
  status: number
): never => {
  const { code, message, statusCode } = swapError.error
  const providerError = new Error(
    `MoonPay Trade ${endpoint} failed: ${code}${
      message !== '' ? ` (${message})` : ''
    }`
  )

  if (BELOW_LIMIT_CODES.has(code)) {
    throw new SwapBelowLimitError(swapInfo, undefined, 'from')
  }
  if (ABOVE_LIMIT_CODES.has(code)) {
    throw new SwapAboveLimitError(swapInfo, undefined, 'from')
  }
  if (code === 'GEO_BLOCKED') {
    throw new SwapPermissionError(swapInfo, 'geoRestriction')
  }
  if (CURRENCY_ERROR_CODES.has(code)) {
    throw new SwapCurrencyError(swapInfo, request)
  }
  if (PROVIDER_ERROR_CODES.has(code)) throw providerError

  // An unpublished code falls back to the message, but only when the provider
  // blamed the REQUEST. A 5xx is the provider failing, and its message often
  // names the token or path it could not load, which would otherwise read as an
  // unsupported pair and outrank a provider that can still quote.
  const httpStatus = statusCode ?? status
  if (httpStatus < 400 || httpStatus >= 500) throw providerError

  const upper = `${code} ${message}`.toUpperCase()
  if (BELOW_LIMIT_KEYWORDS.some(keyword => upper.includes(keyword))) {
    throw new SwapBelowLimitError(swapInfo, undefined, 'from')
  }
  if (ABOVE_LIMIT_KEYWORDS.some(keyword => upper.includes(keyword))) {
    throw new SwapAboveLimitError(swapInfo, undefined, 'from')
  }
  if (CURRENCY_ERROR_KEYWORDS.some(keyword => upper.includes(keyword))) {
    throw new SwapCurrencyError(swapInfo, request)
  }
  throw providerError
}

/** The base units in one whole unit of a wallet's asset. */
const getMultiplier = (
  wallet: EdgeCurrencyWallet,
  tokenId: EdgeTokenId
): string =>
  getCurrencyMultiplier(
    wallet.currencyInfo,
    wallet.currencyConfig.allTokens,
    tokenId
  )

export function makeMpTradeBasedPlugin(
  opts: EdgeCorePluginOptions,
  variant: MpTradeVariant
): EdgeSwapPlugin {
  const { io, log } = opts
  const { swapInfo, handlesRoute } = variant
  const { apiKey } = asInitOptions(opts.initOptions)
  const { fetchCors = io.fetch } = io

  const headers = {
    'Content-Type': 'application/json',
    'x-api-key': apiKey
  }

  /**
   * POST the broadcast hash back to MoonPay Trade so they start tracking the
   * order. Required on every route that flags it, EVM included: it attaches the
   * hash to their order for status tracking, and an unregistered order sits
   * pending. On a deposit-address route the user's coins are already at the
   * provider's address by the time this runs, so a transient failure is retried
   * on the budget in `REGISTER_RETRY_DELAYS_MS`; once that is spent the failure
   * is logged with both ids a manual registration needs and swallowed, since
   * throwing would report a settled swap as failed.
   */
  const registerTx = async (txId: string, txHash: string): Promise<void> => {
    let failure: unknown = 'unknown error'
    let attempts = 0
    for (
      let attempt = 0;
      attempt <= REGISTER_RETRY_DELAYS_MS.length;
      ++attempt
    ) {
      ++attempts
      if (attempt > 0) await snooze(REGISTER_RETRY_DELAYS_MS[attempt - 1])
      try {
        const response = await fetchCors(`${MPTRADE_API_URL}/registerTxs`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ txId, txHash })
        })
        // Status before body: a 5xx often answers with something that is not
        // JSON, and parsing first would bury the status in a parse error.
        if (!response.ok) {
          const text = await response.text()
          failure = `status ${describeReply(response.status, text)}`
          continue
        }
        const json = await response.json()
        const results = asMaybe(asMpTradeRegisterResults)(json)
        const rejection = results?.find(result => !result.success)
        if (rejection == null) return
        // A parsed rejection is the provider's answer about this hash, not a
        // transient fault, so re-POSTing it would only be told the same thing.
        failure = rejection.error ?? 'registration rejected'
        break
      } catch (error: unknown) {
        failure = error
      }
    }
    log.warn(
      `MoonPay Trade registerTxs failed for txId ${txId} txHash ${txHash} after ${attempts} attempts:`,
      failure
    )
  }

  /**
   * Registers a HyperCore send whose ledger hash is not known yet, once the
   * wallet's history has the hash. Never throws, for the same reason as
   * `registerTx`.
   */
  const registerHyperCoreTx = async (
    txId: string,
    wallet: EdgeCurrencyWallet,
    transaction: EdgeTransaction
  ): Promise<void> => {
    const { date, tokenId, txid } = transaction
    // Reading the whole history on every poll would be slow in a busy wallet:
    const startDate =
      date == null
        ? undefined
        : new Date((date - HYPERCORE_DATE_MARGIN_S) * 1000)
    const deadline = Date.now() + HYPERCORE_HASH_TIMEOUT_MS
    let failure: unknown = 'no ledger hash in the wallet history'
    let attempts = 0
    while (true) {
      ++attempts
      try {
        const transactions = await wallet.getTransactions({
          startDate,
          tokenId
        })
        const match = transactions.find(tx => tx.txid === txid)
        const hash = asMaybe(asHyperCoreHash)(match?.otherParams)
        if (hash != null) return await registerTx(txId, hash.explorerPath)
      } catch (error: unknown) {
        failure = error
      }
      if (Date.now() >= deadline) break
      await snooze(HYPERCORE_HASH_POLL_MS)
    }
    log.warn(
      `MoonPay Trade registerTxs skipped for txId ${txId} txid ${txid} after ${attempts} attempts:`,
      failure
    )
  }

  /**
   * Reads a reply's JSON, or throws the error it carries. A failed reply may
   * not be JSON at all, such as a gateway's HTML page.
   */
  const readReply = async (
    response: EdgeFetchResponse,
    request: EdgeSwapRequestPlugin,
    endpoint: string
  ): Promise<unknown> => {
    if (!response.ok) {
      const text = await response.text()
      const error = asMaybe(asJSON(asMpTradeError))(text)
      if (error != null) {
        throwMpTradeError(swapInfo, error, request, endpoint, response.status)
      }
      throw new Error(
        `MoonPay Trade ${endpoint} failed with status ${describeReply(
          response.status,
          text
        )}`
      )
    }
    const json = await response.json()
    const error = asMaybe(asMpTradeError)(json)
    if (error != null) {
      throwMpTradeError(swapInfo, error, request, endpoint, response.status)
    }
    return json
  }

  /**
   * Everything `getPaths` settles about a pair: whether a route exists at all,
   * and what amount that route will accept. `getAction` answers both only by
   * failing, so asking first turns an unsupported pair or an out-of-bounds
   * amount into the typed error the core ranks against the other providers
   * instead of a generic route failure.
   */
  const fetchRoute = async (
    request: EdgeSwapRequestPlugin,
    isMaxRequest: boolean
  ): Promise<MpTradeRoute> => {
    const {
      fromTokenId,
      toTokenId,
      nativeAmount,
      fromWallet,
      toWallet
    } = request

    // MoonPay Trade `getAction` builds a route for an exact source amount.
    if (request.quoteFor !== 'from') {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const fromPluginId = fromWallet.currencyInfo.pluginId
    const toPluginId = toWallet.currencyInfo.pluginId

    // The other registration owns this pair; to the core that reads as this
    // provider not serving it, which is exactly the ranking wanted.
    if (!handlesRoute(fromPluginId, toPluginId)) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    // Rejects same-asset transfers plus the shared default exclusions every
    // central plugin applies. MoonPay Trade adds none of its own, so the map is
    // empty, matching nym.
    checkInvalidTokenIds({ from: {}, to: {} }, request, swapInfo)

    checkWhitelistedMainnetCodes(MAINNET_CODE_TRANSCRIPTION, request, swapInfo)
    const fromChainId = MAINNET_CODE_TRANSCRIPTION[fromPluginId]
    const toChainId = MAINNET_CODE_TRANSCRIPTION[toPluginId]

    // Resolve the on-chain token addresses (native currency uses the zero
    // address; tokens use their contract address).
    const fromToken = fromWallet.currencyConfig.allTokens[fromTokenId ?? '']
    const toToken = toWallet.currencyConfig.allTokens[toTokenId ?? '']
    const fromTokenAddress =
      fromTokenId == null
        ? NATIVE_TOKEN_ADDRESS
        : fromToken?.networkLocation?.contractAddress
    const toTokenAddress =
      toTokenId == null
        ? NATIVE_TOKEN_ADDRESS
        : toToken?.networkLocation?.contractAddress
    if (fromTokenAddress == null || toTokenAddress == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    // HyperCore lists its destination tokens explicitly, but naming one of
    // them as `dstToken` returns no paths at all, so that filter is left off
    // and the token is looked up in the route's list instead.
    const pathsParams = makeQueryParams({
      srcChainId: fromChainId,
      srcToken: fromTokenAddress,
      dstChainId: toChainId,
      ...(toPluginId === 'hypercore' ? {} : { dstToken: toTokenAddress })
    })
    const pathsResponse = await fetchCors(
      `${MPTRADE_API_URL}/getPaths?${pathsParams}`,
      { headers }
    )
    const pathsJson = await readReply(pathsResponse, request, 'getPaths')

    const { srcToken, paths } = asMpTradePaths(pathsJson)
    // An unsupported chain or token pair comes back as HTTP 200 with an empty
    // `paths` array, not as an error body.
    const path = paths.find(entry => entry.chainId === Number(toChainId))
    if (
      path == null ||
      !path.supportsExactAmountIn ||
      (path.tokens !== 'all' &&
        !path.tokens.some(
          token => token.address.toLowerCase() === toTokenAddress.toLowerCase()
        ))
    ) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    // The source token's own limits are the canonical ones; the route's
    // `amountLimits` are deprecated in the API reference and kept only as a
    // fallback. Both arrive as decimal strings, so they have to be scaled into
    // the base units `nativeAmount` uses before any compare.
    // Only HyperCore sources arrive without decimals; their limits are in the
    // token's own units:
    const decimals =
      srcToken.decimals ??
      (fromPluginId === 'hypercore'
        ? getMultiplier(fromWallet, fromTokenId).length - 1
        : undefined)
    if (decimals == null) {
      throw new Error('MoonPay Trade getPaths returned no source decimals')
    }
    const minLimit = srcToken.minAmount ?? path.amountLimits?.minAmount
    const maxLimit = srcToken.maxAmount ?? path.amountLimits?.maxAmount
    const minAmount =
      minLimit == null ? null : limitToNative(minLimit, decimals, true)
    const maxAmount =
      maxLimit == null ? null : limitToNative(maxLimit, decimals, false)
    if (minAmount != null && lt(nativeAmount, minAmount)) {
      throw new SwapBelowLimitError(swapInfo, minAmount, 'from')
    }
    // A `max` request reaches here as a `from` quote for the entire balance, so
    // a wallet richer than the route's ceiling should quote AT that ceiling.
    // Only an explicit amount above it is an error.
    let swapAmount = nativeAmount
    if (maxAmount != null && gt(swapAmount, maxAmount)) {
      if (!isMaxRequest) {
        throw new SwapAboveLimitError(swapInfo, maxAmount, 'from')
      }
      swapAmount = maxAmount
    }

    return {
      fromPluginId,
      toPluginId,
      fromChainId,
      toChainId,
      fromTokenAddress,
      toTokenAddress,
      swapAmount
    }
  }

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin,
    slippageBps: number,
    isMaxRequest: boolean = false
  ): Promise<MpTradeSwapOrder> => {
    const { fromTokenId, toTokenId, fromWallet, toWallet } = request
    const {
      fromPluginId,
      toPluginId,
      fromChainId,
      toChainId,
      fromTokenAddress,
      toTokenAddress,
      swapAmount
    } = await fetchRoute(request, isMaxRequest)

    const fromAddress = await getAddress(fromWallet)
    const toAddress = await getAddress(toWallet)

    const params = makeQueryParams({
      actionType: 'swap-action',
      sender: fromAddress,
      recipient: toAddress,
      refundTo: fromAddress,
      srcChainId: fromChainId,
      srcToken: fromTokenAddress,
      dstChainId: toChainId,
      dstToken: toTokenAddress,
      amount: swapAmount,
      swapDirection: 'exact-amount-in',
      slippage: String(slippageBps)
    })

    const response = await fetchCors(`${MPTRADE_API_URL}/getAction?${params}`, {
      headers
    })
    const responseJson = await readReply(response, request, 'getAction')

    const action = asMpTradeAction(responseJson)

    // Every route model this plugin executes is driven off the SOURCE chain's
    // `vmId`, and only the HyperCore engine can sign a `hypercore` action. A
    // non-DEFAULT execution type (gasless and friends) needs machinery we do
    // not have.
    if (
      !SUPPORTED_VM_IDS.includes(action.vmId) ||
      (action.vmId === 'hypercore') !== (fromPluginId === 'hypercore')
    ) {
      log.warn(
        `MoonPay Trade refused ${action.txId}: vmId ${action.vmId} for a ${fromPluginId} source`
      )
      throw new SwapCurrencyError(swapInfo, request)
    }
    if (action.executionsType !== 'DEFAULT') {
      throw new SwapCurrencyError(swapInfo, request)
    }
    // A zero output means the amount is below the route's usable minimum.
    if (action.amountOut.amount === '0' || action.amountOutMin.amount === '0') {
      throw new SwapBelowLimitError(swapInfo, undefined, 'from')
    }
    // The spend below is built from response fields, so never let the response
    // authorize MORE of the source asset than was asked for. `amountIn` is
    // always in the SOURCE asset's units, so it always compares; the field the
    // spend actually SPENDS differs per route model and is checked with it.
    const rejectOverRequest = (amount: string): void => {
      if (gt(amount, swapAmount)) {
        throw new Error(
          'MoonPay Trade getAction returned a source amount above the requested amount'
        )
      }
    }
    rejectOverRequest(action.amountIn.amount)

    // Make sure the HyperCore side of the action is the token we asked for:
    const isQuotedToken = (
      amount: ReturnType<typeof asMpTradeAmount>,
      address: string
    ): boolean =>
      amount.isNative
        ? address === NATIVE_TOKEN_ADDRESS
        : amount.address.toLowerCase() === address.toLowerCase()
    if (
      fromPluginId === 'hypercore' &&
      !isQuotedToken(action.amountIn, fromTokenAddress)
    ) {
      log.warn(
        `MoonPay Trade refused ${action.txId}: source token ${action.amountIn.address}, requested ${fromTokenAddress}`
      )
      throw new SwapCurrencyError(swapInfo, request)
    }
    if (
      toPluginId === 'hypercore' &&
      !isQuotedToken(action.amountOut, toTokenAddress)
    ) {
      log.warn(
        `MoonPay Trade refused ${action.txId}: payout token ${action.amountOut.address}, requested ${toTokenAddress}`
      )
      throw new SwapCurrencyError(swapInfo, request)
    }

    // MoonPay Trade scales some HyperCore tokens by their display decimals
    // rather than the chain's own, so a HyperCore leg only quotes when both
    // sides agree on the unit.
    if (action.vmId === 'hypercore') {
      const { amount, token } = asMpTradeHyperCoreTx(action.tx)
      const multiplier = getMultiplier(fromWallet, fromTokenId)
      const [, sentAddress = ''] = token.split(':')
      if (!eq(mul(amount, multiplier), action.amountIn.amount)) {
        log.warn(
          `MoonPay Trade refused ${action.txId}: sends ${amount} at ${multiplier} units each, but amountIn is ${action.amountIn.amount}`
        )
        throw new SwapCurrencyError(swapInfo, request)
      }
      if (
        fromTokenId != null &&
        sentAddress.toLowerCase() !== fromTokenAddress.toLowerCase()
      ) {
        log.warn(
          `MoonPay Trade refused ${action.txId}: sends token ${token}, requested ${fromTokenAddress}`
        )
        throw new SwapCurrencyError(swapInfo, request)
      }
    }
    if (toPluginId === 'hypercore') {
      const multiplier = getMultiplier(toWallet, toTokenId)
      const { decimals } = action.amountOut
      if (decimals !== multiplier.length - 1) {
        // Expected for the tokens it scales this way, so not a warning:
        log(
          `MoonPay Trade refused ${action.txId}: payout decimals ${String(
            decimals
          )}, wallet decimals ${multiplier.length - 1}`
        )
        throw new SwapCurrencyError(swapInfo, request)
      }
    }

    // ERC20 sources must approve the router (`tx.to`) before the swap. Only an
    // EVM route has a router to approve; the other models pay an address.
    const preTxs: EdgeTransaction[] = []
    if (action.vmId === 'alt-vm') {
      // The deposit spend sends `tx.value`, so it is the amount to bound.
      rejectOverRequest(asMpTradeAltVmTx(action.tx).value)
    }
    if (action.vmId === 'evm') {
      const evmTx = asMpTradeEvmTx(action.tx)
      // `tx.value` is native wei, comparable only when the source IS the native
      // asset. On a token route it is a protocol fee in a different unit, so
      // comparing it there would reject valid quotes.
      if (fromTokenId == null) rejectOverRequest(evmTx.value)
      if (fromTokenId != null && action.requiresTokenApproval) {
        const approvalTxs = await createEvmApprovalEdgeTransactions({
          request,
          approvalAmount: action.amountIn.amount,
          tokenContractAddress: fromTokenAddress,
          recipientAddress: evmTx.to,
          networkFeeOption: 'high'
        })
        preTxs.push(...approvalTxs)
      }
    }

    const spendInfo = makeMpTradeSpendInfo({
      action,
      swapInfo,
      fromPluginId,
      toPluginId,
      fromTokenId,
      toTokenId,
      fromAddress,
      toAddress,
      toWalletId: toWallet.id
    })

    return {
      action,
      expirationDate: new Date(Date.now() + EXPIRATION_MS),
      // The route may take less than the user asked to swap, so show the
      // amount that leaves the wallet:
      fromNativeAmount: spendInfo.spendTargets[0].nativeAmount ?? swapAmount,
      preTxs,
      request,
      spendInfo,
      swapInfo
    }
  }

  /**
   * The `getMaxSwappable` probe, which exists only to price the network fee and
   * is thrown away. Every `getAction` call allocates a deposit address and runs
   * the provider's wallet screening, so probing a source that PAYS a deposit
   * address would leave an unfunded order behind on every max swap. Such a
   * spend is a plain payment whose fee does not depend on the destination, and
   * its limits already came from `getPaths`, so the probe pays the user's own
   * address with `skipChecks` and lets `getMaxSpendable` do the rest. EVM and
   * Solana sources still quote through `getAction`, which is the only place
   * their calldata and unsigned transaction come from.
   */
  const fetchProbeOrder = async (
    request: EdgeSwapRequestPlugin,
    slippageBps: number
  ): Promise<SwapOrder> => {
    const { fromTokenId, fromWallet } = request
    // The provider reaches a few EVM chains through its alt-vm route model
    // (sonic, ethereumpow, pulsechain), and this test keeps those on the
    // calldata path they quote on today rather than guessing from the pair.
    const paysDepositAddress =
      fromWallet.currencyInfo.evmChainId == null &&
      fromWallet.currencyInfo.pluginId !== 'solana'
    if (!paysDepositAddress) {
      return await fetchSwapQuoteInner(request, slippageBps, true)
    }

    const { swapAmount } = await fetchRoute(request, true)
    const fromAddress = await getAddress(fromWallet)
    const spendInfo: EdgeSpendInfo = {
      tokenId: fromTokenId,
      spendTargets: [{ nativeAmount: swapAmount, publicAddress: fromAddress }],
      networkFeeOption: 'high',
      // The probe spends to the wallet's own address, which the engine would
      // otherwise reject, and its amount is the full balance before fees.
      skipChecks: true,
      assetAction: { assetActionType: 'swap' }
    }
    return {
      request,
      spendInfo,
      swapInfo,
      fromNativeAmount: swapAmount,
      expirationDate: new Date(Date.now() + EXPIRATION_MS)
    }
  }

  const out: EdgeSwapPlugin = {
    swapInfo,

    async fetchSwapQuote(
      req: EdgeSwapRequest,
      userSettings: JsonObject | undefined,
      opts: { infoPayload: JsonObject }
    ): Promise<EdgeSwapQuote> {
      const request = convertRequest(req)
      const slippageBps = resolveSlippageBps(
        request,
        resolveSlippageTiers(opts.infoPayload)
      )

      const isMaxRequest = request.quoteFor === 'max'
      const fetchQuote = async (
        quoteRequest: EdgeSwapRequestPlugin
      ): Promise<EdgeSwapQuote> => {
        const swapOrder = await fetchSwapQuoteInner(
          quoteRequest,
          slippageBps,
          isMaxRequest
        )
        const quote = await makeSwapPluginQuote(swapOrder)
        const { action } = swapOrder
        if (!action.requiresRegisterTransaction) return quote

        // `makeSwapPluginQuote` has no post-broadcast hook, so registration
        // wraps the quote it returns. The hash only exists once the wallet
        // broadcasts.
        return {
          ...quote,
          async approve(opts) {
            const result = await quote.approve(opts)
            const { transaction } = result
            if (transaction.txid.startsWith(HYPERCORE_STAND_IN_PREFIX)) {
              // The ledger may take a while, so approval does not wait for it:
              registerHyperCoreTx(
                action.txId,
                request.fromWallet,
                transaction
              ).catch((error: unknown) => {
                log.warn(
                  `MoonPay Trade registerTxs failed for txId ${action.txId}`,
                  error
                )
              })
            } else {
              await registerTx(action.txId, transaction.txid)
            }
            return result
          }
        }
      }

      if (!isMaxRequest) return await fetchQuote(request)
      if (request.fromTokenId != null) {
        return await quoteFullBalance(fetchQuote, request)
      }
      return await fetchQuote(
        await getMaxSwappable(
          async r => await fetchProbeOrder(r, slippageBps),
          request
        )
      )
    }
  }
  return out
}

export const makeMpTradePlugin = (
  opts: EdgeCorePluginOptions
): EdgeSwapPlugin => makeMpTradeBasedPlugin(opts, centralVariant)
