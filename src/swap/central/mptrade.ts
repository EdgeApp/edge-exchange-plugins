import { ceil, floor, gt, lt, max, mul } from 'biggystring'
import {
  asArray,
  asBoolean,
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
  EdgeFetchResponse,
  EdgeMemo,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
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
  getMaxSwappable,
  makeSwapPluginQuote,
  mapToStringMap,
  SwapOrder
} from '../../util/swapHelpers'
import {
  convertRequest,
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
// short-lived. How long a `fixed-rate` quote stays locked is undocumented.
const EXPIRATION_MS = 1000 * 60
// Slippage tiers in basis points, per MoonPay Trade's own guidance: stables
// need no more than 10, major assets 50, and the long tail 100. The band is not
// a display nicety here. A fixed quote publishes `amountOutMin`, which IS the
// amount Edge commits to, so a tighter band directly raises the number the user
// is guaranteed to receive (see `isMpTradeFixedQuote`).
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

// A swap behind an approval is built before the approval is mined, so nodes
// cannot estimate its gas, and `getAction` reports none. Calldata carries every
// hop of the route, so its size bounds the gas: across 192 live quotes on nine
// chains, this limit was 1.15 to 4.2 times what the router call needed, which
// ran from 0.38 to 5.4 million.
const APPROVED_SWAP_GAS_PER_BYTE = '600'
const APPROVED_SWAP_MIN_GAS = '1500000'

// MoonPay Trade explorer base for the saved swap action.
const ORDER_URI = 'https://scan.swaps.xyz/transactions/'
// Solana has no "zero address"; the system program stands in as the spend
// target's public address, matching how rango names a native SOL source. The
// engine ignores it and executes `otherParams.unsignedTx`.
const SOLANA_SYSTEM_PROGRAM_ID = '11111111111111111111111111111111'

// Maps EdgeCurrencyPluginId -> MoonPay Trade numeric chainId (as a string).
const MAINNET_CODE_TRANSCRIPTION: StringMap = mapToStringMap(mptradeMapping)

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

const asMpTradeAmount = asObject({
  amount: asString,
  address: asString,
  isNative: asBoolean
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
  supportsExactAmountIn: asOptional(asBoolean, true),
  amountLimits: asOptional(asMpTradeAmountLimits)
})

/** The source token's own limits, plus the decimals that scale them. */
const asMpTradeSrcToken = asObject({
  decimals: asNumber,
  minAmount: asOptional(asString),
  maxAmount: asOptional(asString)
})

const asMpTradePaths = asObject({
  srcToken: asMpTradeSrcToken,
  paths: asArray(asMpTradePath)
})

/**
 * The limit a rejected amount was measured against, as a JSON number in whole
 * source tokens. Read through `asMaybe` at both levels, since a rejection is
 * worth classifying whatever shape its details take.
 */
const asMpTradeErrorDetails = asObject({
  minAmount: asMaybe(asNumber),
  maxAmount: asMaybe(asNumber)
})

const asMpTradeError = asObject({
  success: asValue(false),
  error: asObject({
    code: asString,
    details: asMaybe(asMpTradeErrorDetails),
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

/**
 * The rate mode a `getAction` request asks for. `fixed-rate` returns only
 * routes that guarantee their rate, and `standard` is floating. No response
 * field says which one answered, so the request is the only record of it.
 */
export type MpTradeFlow = 'fixed-rate' | 'standard'

/**
 * Whether a route's `amountOutMin` is enforced on chain, which makes its quote
 * fixed on either flow.
 *
 * The `standard` flow makes no rate guarantee of its own: `amountOut` is the
 * "expected" payout and `amountOutMin` only the slippage floor. A same-chain
 * EVM or Solana route enforces that floor itself, because the swap settles
 * inside the user's own transaction and reverts if it would pay less. Every
 * other route settles after the user's transaction, through a bridge or a
 * deposit address the provider operates, and its payout can land below the
 * floor. A standard ETH-to-XMR order quoted at a 7.8984257 XMR floor paid
 * 7.87781621 XMR.
 */
export const isMpTradeFixedRoute = (
  fromPluginId: string,
  toPluginId: string,
  vmId: string
): boolean =>
  fromPluginId === toPluginId && (vmId === 'evm' || vmId === 'solana')

/**
 * Whether Edge may present a quote as fixed: either MoonPay Trade guarantees
 * the rate, or the user's own transaction enforces the floor.
 */
export const isMpTradeFixedQuote = (
  flow: MpTradeFlow,
  fromPluginId: string,
  toPluginId: string,
  vmId: string
): boolean =>
  flow === 'fixed-rate' || isMpTradeFixedRoute(fromPluginId, toPluginId, vmId)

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
  /** The source token's decimals, which scale the limits `getAction` reports. */
  fromDecimals: number
  /** The requested amount, clamped to the published maximum on a max request. */
  swapAmount: string
}

/** One `getAction` reply, with the flow that was requested. */
interface MpTradeActionReply {
  flow: MpTradeFlow
  response: EdgeFetchResponse
  responseJson: unknown
  swapError?: MpTradeError
}

/** Source-chain VMs this plugin knows how to execute. */
const SUPPORTED_VM_IDS = ['evm', 'solana', 'alt-vm']

/**
 * Context resolved from the swap request, passed to the pure spend-info
 * builder so it can be unit tested without a wallet or network.
 */
export interface MpTradeSpendContext {
  action: MpTradeAction
  /** The flow the action was requested with. */
  flow: MpTradeFlow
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
 *   `tx.to` (see the plugin's `fetchSwapQuoteInner`) and sets its own gas
 *   limit, since the engine's fallback is sized for a token transfer.
 * - `solana`: hand the engine the unsigned transaction; the spend target is
 *   descriptive only.
 * - `alt-vm`: pay `tx.value` to the deposit address at `tx.to`, carrying
 *   `tx.toExtra` as the chain's memo when the route supplies one.
 *
 * Pure and synchronous for testability.
 */
export const makeMpTradeSpendInfo = (
  context: MpTradeSpendContext
): EdgeSpendInfo => {
  const {
    action,
    flow,
    swapInfo,
    fromPluginId,
    toPluginId,
    fromTokenId,
    toTokenId,
    fromAddress,
    toAddress,
    toWalletId
  } = context
  const { txId, amountIn, amountOut, amountOutMin, vmId } = action
  const isFixed = isMpTradeFixedQuote(flow, fromPluginId, toPluginId, vmId)

  let fromNativeAmount: string
  let publicAddress: string
  let memos: EdgeMemo[] = []
  let otherParams: EdgeSpendInfo['otherParams']
  let gasLimit: string | undefined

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
      if (fromTokenId != null && action.requiresTokenApproval) {
        const byteLength = Math.ceil(data.length / 2).toString()
        gasLimit = max(
          APPROVED_SWAP_MIN_GAS,
          mul(byteLength, APPROVED_SWAP_GAS_PER_BYTE)
        )
      }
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
    ...(gasLimit == null
      ? { networkFeeOption: 'high' }
      : { networkFeeOption: 'custom', customNetworkFee: { gasLimit } }),
    assetAction: {
      assetActionType: 'swap'
    },
    savedAction: {
      actionType: 'swap',
      swapInfo,
      orderId: txId,
      orderUri: ORDER_URI + txId,
      // A fixed quote shows `amountOutMin`, the amount that is guaranteed: a
      // `fixed-rate` reply can still expect to pay more than that. Any other
      // quote shows the expected `amountOut` as an estimate, since nothing
      // holds its payout to the floor.
      isEstimate: !isFixed,
      toAsset: {
        pluginId: toPluginId,
        tokenId: toTokenId,
        nativeAmount: isFixed ? amountOutMin.amount : amountOut.amount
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
  'TOKEN_LOW_LIQUIDITY_OR_MARKET_CAP',
  'TOKEN_NOT_SUPPORTED',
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
 * would tell the user the wrong thing about why. The two fee codes mean the
 * amount is too small to carry the route's fee, but they name no minimum, and
 * the core ranks a limit error without an amount above another provider's real
 * limit.
 */
const PROVIDER_ERROR_CODES = new Set([
  'EXCESSIVE_FEE',
  'EXCESSIVE_RELAYER_FEE',
  'INSUFFICIENT_LIQUIDITY',
  'INTERNAL_SERVER_ERROR',
  'WALLET_SCREENED'
])

/**
 * Codes that reject the `fixed-rate` flow for the amount or the route, where
 * the `standard` flow can still quote. The second request exists because
 * MoonPay Trade has no way to ask which flows serve a route, or between which
 * amounts: `getPaths` takes no `flow` and reports no rate type. It has already
 * confirmed the pair, which leaves the flow as what does not serve it. Every
 * other code would answer the same on either flow: the request itself is
 * invalid, the caller is refused, or the provider is failing. An unpublished
 * code is not retried.
 */
const FIXED_RATE_FALLBACK_CODES = new Set([
  'AMOUNT_TOO_HIGH',
  'AMOUNT_TOO_LOW',
  'EXCESSIVE_FEE',
  'EXCESSIVE_RELAYER_FEE',
  'INSUFFICIENT_LIQUIDITY',
  'NO_AVAILABLE_ROUTE',
  'TOKEN_LOW_LIQUIDITY_OR_MARKET_CAP',
  'TOKEN_NOT_SUPPORTED',
  'UNSUPPORTED_NETWORK',
  'UNSUPPORTED_NETWORK_PAIR',
  'UNSUPPORTED_NETWORK_TOKEN_PAIR',
  'UNSUPPORTED_SWAP_DIRECTION'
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
 * Scale a limit in whole source tokens, as `getPaths` and a `getAction`
 * rejection both report it, into the base units every `EdgeSwapRequest` amount
 * uses. A token with few decimals can leave a fractional residue. A floor limit
 * rounds UP and a ceiling limit rounds DOWN, because neither may widen the
 * range the route allows.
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
 * arrived with, used only by the keyword fallback. `fromDecimals` scales the
 * limit a rejection names; without it, or without a limit above zero, the limit
 * error carries no amount.
 */
const throwMpTradeError = (
  swapInfo: EdgeSwapInfo,
  swapError: MpTradeError,
  request: EdgeSwapRequestPlugin,
  endpoint: string,
  status: number,
  fromDecimals?: number
): never => {
  const { code, details, message, statusCode } = swapError.error
  const providerError = new Error(
    `MoonPay Trade ${endpoint} failed: ${code}${
      message !== '' ? ` (${message})` : ''
    }`
  )
  const toNativeLimit = (
    limit: number | undefined,
    roundUp: boolean
  ): string | undefined =>
    fromDecimals == null || limit == null || limit <= 0
      ? undefined
      : limitToNative(String(limit), fromDecimals, roundUp)
  const nativeMin = toNativeLimit(details?.minAmount, true)
  const nativeMax = toNativeLimit(details?.maxAmount, false)

  if (BELOW_LIMIT_CODES.has(code)) {
    throw new SwapBelowLimitError(swapInfo, nativeMin, 'from')
  }
  if (ABOVE_LIMIT_CODES.has(code)) {
    throw new SwapAboveLimitError(swapInfo, nativeMax, 'from')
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
    throw new SwapBelowLimitError(swapInfo, nativeMin, 'from')
  }
  if (ABOVE_LIMIT_KEYWORDS.some(keyword => upper.includes(keyword))) {
    throw new SwapAboveLimitError(swapInfo, nativeMax, 'from')
  }
  if (CURRENCY_ERROR_KEYWORDS.some(keyword => upper.includes(keyword))) {
    throw new SwapCurrencyError(swapInfo, request)
  }
  throw providerError
}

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
    let failure = 'unknown error'
    for (
      let attempt = 0;
      attempt <= REGISTER_RETRY_DELAYS_MS.length;
      ++attempt
    ) {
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
          failure = `status ${response.status}`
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
        failure = String(error)
      }
    }
    log.warn(
      `MoonPay Trade registerTxs failed for txId ${txId} txHash ${txHash}: ${failure}`
    )
  }

  /**
   * Everything `getPaths` settles about a pair: whether a route exists at all,
   * and the smallest amount it will accept. `getAction` answers both only by
   * failing, so asking first turns an unsupported pair or a too-small amount
   * into the typed error the core ranks against the other providers instead of
   * a generic route failure. The published maximum is only a suggestion, which
   * a max request quotes at.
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

    const fromChainId = MAINNET_CODE_TRANSCRIPTION[fromPluginId]
    const toChainId = MAINNET_CODE_TRANSCRIPTION[toPluginId]
    if (fromChainId == null || toChainId == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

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

    const pathsParams = makeQueryParams({
      srcChainId: fromChainId,
      srcToken: fromTokenAddress,
      dstChainId: toChainId,
      dstToken: toTokenAddress
    })
    const pathsResponse = await fetchCors(
      `${MPTRADE_API_URL}/getPaths?${pathsParams}`,
      { headers }
    )
    const pathsJson = await pathsResponse.json()

    const pathsError = asMaybe(asMpTradeError)(pathsJson)
    if (pathsError != null) {
      throwMpTradeError(
        swapInfo,
        pathsError,
        request,
        'getPaths',
        pathsResponse.status
      )
    }
    if (!pathsResponse.ok) {
      throw new Error(
        `MoonPay Trade getPaths failed with status ${pathsResponse.status}`
      )
    }

    const { srcToken, paths } = asMpTradePaths(pathsJson)
    // An unsupported chain or token pair comes back as HTTP 200 with an empty
    // `paths` array, not as an error body.
    const path = paths.find(entry => entry.chainId === Number(toChainId))
    if (path == null || !path.supportsExactAmountIn) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    // The source token's own limits are the canonical ones; the route's
    // `amountLimits` are deprecated in the API reference and kept only as a
    // fallback. Both arrive as decimal strings, so they have to be scaled into
    // the base units `nativeAmount` uses before any compare.
    const { decimals } = srcToken
    const minLimit = srcToken.minAmount ?? path.amountLimits?.minAmount
    const maxLimit = srcToken.maxAmount ?? path.amountLimits?.maxAmount
    const minAmount =
      minLimit == null ? null : limitToNative(minLimit, decimals, true)
    const maxAmount =
      maxLimit == null ? null : limitToNative(maxLimit, decimals, false)
    if (minAmount != null && lt(nativeAmount, minAmount)) {
      throw new SwapBelowLimitError(swapInfo, minAmount, 'from')
    }
    // `getAction` quotes amounts above the published maximum, which makes it
    // the only authority on an explicit amount. A `max` request reaches here as
    // a `from` quote for the entire balance, and a wallet richer than the
    // published maximum quotes AT that maximum.
    const swapAmount =
      isMaxRequest && maxAmount != null && gt(nativeAmount, maxAmount)
        ? maxAmount
        : nativeAmount

    return {
      fromPluginId,
      toPluginId,
      fromChainId,
      toChainId,
      fromTokenAddress,
      toTokenAddress,
      fromDecimals: decimals,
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
      fromDecimals,
      swapAmount
    } = await fetchRoute(request, isMaxRequest)

    const fromAddress = await getAddress(fromWallet)
    const toAddress = await getAddress(toWallet)

    const requestAction = async (
      flow: MpTradeFlow
    ): Promise<MpTradeActionReply> => {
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
        slippage: String(slippageBps),
        flow
      })
      const response = await fetchCors(
        `${MPTRADE_API_URL}/getAction?${params}`,
        { headers }
      )
      const responseJson = await response.json()
      const swapError = asMaybe(asMpTradeError)(responseJson)
      return { flow, response, responseJson, swapError }
    }

    // The core ranks every fixed quote above every estimate, so ask for a
    // guaranteed rate first. When both flows refuse, the standard reply is the
    // one reported, because its limits are the wider ones.
    let reply = await requestAction('fixed-rate')
    if (
      reply.swapError != null &&
      FIXED_RATE_FALLBACK_CODES.has(reply.swapError.error.code)
    ) {
      reply = await requestAction('standard')
    }

    const { flow, response, responseJson, swapError } = reply
    if (swapError != null) {
      throwMpTradeError(
        swapInfo,
        swapError,
        request,
        'getAction',
        response.status,
        fromDecimals
      )
    }
    if (!response.ok) {
      throw new Error(
        `MoonPay Trade getAction failed with status ${response.status}`
      )
    }

    const action = asMpTradeAction(responseJson)

    // Every route model this plugin executes is driven off the SOURCE chain's
    // `vmId`. `hypercore` has no Edge currency plugin, and a non-DEFAULT
    // execution type (gasless and friends) needs machinery we do not have.
    if (!SUPPORTED_VM_IDS.includes(action.vmId)) {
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
      flow,
      swapInfo,
      fromPluginId,
      toPluginId,
      fromTokenId,
      toTokenId,
      fromAddress,
      toAddress,
      toWalletId: toWallet.id
    })

    // A variable quote shows the expected payout, so the slippage floor is
    // advertised beside it as the minimum. A fixed quote already shows
    // `amountOutMin`.
    const minReceiveAmount = isMpTradeFixedQuote(
      flow,
      fromPluginId,
      toPluginId,
      action.vmId
    )
      ? undefined
      : action.amountOutMin.amount

    return {
      action,
      expirationDate: new Date(Date.now() + EXPIRATION_MS),
      fromNativeAmount: swapAmount,
      minReceiveAmount,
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
      let newRequest = request
      if (isMaxRequest) {
        if (request.fromTokenId != null) {
          const maxAmount =
            request.fromWallet.balanceMap.get(request.fromTokenId) ?? '0'
          newRequest = {
            ...request,
            nativeAmount: maxAmount,
            quoteFor: 'from'
          }
        } else {
          newRequest = await getMaxSwappable(
            async r => await fetchProbeOrder(r, slippageBps),
            request
          )
        }
      }
      const swapOrder = await fetchSwapQuoteInner(
        newRequest,
        slippageBps,
        isMaxRequest
      )
      const quote = await makeSwapPluginQuote(swapOrder)
      const { action } = swapOrder
      if (!action.requiresRegisterTransaction) return quote

      // `makeSwapPluginQuote` has no post-broadcast hook, so registration wraps
      // the quote it returns. The hash only exists once the wallet broadcasts.
      return {
        ...quote,
        async approve(opts) {
          const result = await quote.approve(opts)
          await registerTx(action.txId, result.transaction.txid)
          return result
        }
      }
    }
  }
  return out
}

export const makeMpTradePlugin = (
  opts: EdgeCorePluginOptions
): EdgeSwapPlugin => makeMpTradeBasedPlugin(opts, centralVariant)
