import { gt, lt } from 'biggystring'
import {
  asArray,
  asDate,
  asJSON,
  asMaybe,
  asObject,
  asOptional,
  asString
} from 'cleaners'
import {
  asMaybeSwapAboveLimitError,
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeMemo,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  SwapAboveLimitError,
  SwapBelowLimitError,
  SwapCurrencyError,
  SwapPermissionError
} from 'edge-core-js/types'

import { nym as nymMapping } from '../../mappings/nym'
import { EdgeCurrencyPluginId } from '../../util/edgeCurrencyPluginIds'
import {
  checkInvalidTokenIds,
  checkWhitelistedMainnetCodes,
  CurrencyPluginIdSwapChainCodeMap,
  ensureInFuture,
  getContractAddresses,
  getMaxSwappable,
  makeSwapPluginQuote,
  mapToRecord,
  SwapOrder
} from '../../util/swapHelpers'
import {
  convertRequest,
  fetchProvider,
  getAddress,
  memoType,
  ProviderReply
} from '../../util/utils'
import { EdgeSwapRequestPlugin } from '../types'

// Swap plugin id. Distinct from the `nym` *currency* plugin id (edge-core-js
// keys all plugins in one namespace), mirroring how the Thorchain swap plugin
// (`thorchain`) differs from the `thorchainrune` currency plugin.
const pluginId = 'nymswap'

// Edge pluginId of the NYM *asset/currency*. NYM provides its own liquidity, so
// every swap must have the NYM asset on one side (enforced below).
const NYM_PLUGIN_ID = 'nym'

export const swapInfo: EdgeSwapInfo = {
  pluginId,
  isDex: false,
  displayName: 'NYM',
  supportEmail: 'support@nymtech.net'
}

const asInitOptions = asObject({
  apiKey: asString
})

// NYM's production ("livenet") partner API. Request/response shapes and the
// quote/order paths are identical to the earlier testnet backend; only the host
// differs.
const NYM_API_BASE = 'https://nym-swap-api.nymtech.cc'
// User-facing order-tracking page. Built from this trusted constant rather than
// the partner-supplied `statusUrl`, so a compromised upstream cannot inject an
// attacker-controlled host/scheme into the saved swap action.
const ORDER_URI = 'https://swap.nym.com/orderStatus/'

const MAINNET_CODE_TRANSCRIPTION: CurrencyPluginIdSwapChainCodeMap = mapToRecord(
  nymMapping
)

/**
 * NYM asset reference, mirroring Edge's own asset model. `chainNetwork` is the
 * NYM network-family name, `chainId` is the EVM chain id (omitted for non-EVM
 * chains), and `tokenId` is the 0x contract address (null for a native asset).
 */
interface NymAssetRef {
  chainNetwork: string
  chainId?: number
  tokenId: string | null
}

const asNymQuote = asObject({
  quoteId: asString,
  sourceAmount: asString,
  destinationAmount: asString,
  rate: asString,
  expiresAt: asDate,
  minSourceAmount: asString,
  maxSourceAmount: asString,
  minDestinationAmount: asString,
  maxDestinationAmount: asString
})

const asNymOrder = asObject({
  orderId: asString,
  status: asString,
  payinAddress: asString,
  payinExtraId: asOptional(asString),
  expiresAt: asDate
  // `statusUrl` is intentionally not consumed: the order-tracking URL is built
  // from the trusted ORDER_URI constant to avoid trusting a partner-supplied
  // host/scheme.
})

/**
 * Error codes that mean NYM cannot swap this pair. A pair without NYM on one
 * side reports as `InvalidRequest`. The other published codes are
 * `RegionRestricted`, the two limit errors, `QuoteExpired` and
 * `InsufficientLiquidity`.
 */
const UNSUPPORTED_PAIR_ERRORS = [
  'AssetNotSupported',
  'InvalidAsset',
  'InvalidRequest'
]

// Error bodies come in two shapes:
//   { errors: [{ error: '<code>', message }] }
//   { error: 'Quote rate limit exceeded ...' }
// An amount outside a NYM asset's limits reports as one of the `errors` array
// entries, carrying the boundary in native units for both sides:
//   { errors: [{ error: 'UnderLimitError' | 'OverLimitError',
//               sourceAmountLimit, destinationAmountLimit }] }
const asNymErrorArray = asObject({
  errors: asArray(
    asObject({
      error: asString,
      message: asOptional(asString),
      sourceAmountLimit: asOptional(asString),
      destinationAmountLimit: asOptional(asString)
    })
  )
})
const asNymSimpleError = asObject({ error: asString })

/**
 * Builds a NYM asset reference from an Edge wallet. `contractAddress` is the
 * token's 0x contract address (undefined for a native asset). Returns null if
 * the wallet's chain is not mapped to a NYM `chainNetwork`.
 */
const getAssetRef = (
  wallet: EdgeCurrencyWallet,
  contractAddress: string | undefined
): NymAssetRef | null => {
  const chainNetwork =
    MAINNET_CODE_TRANSCRIPTION[
      wallet.currencyInfo.pluginId as EdgeCurrencyPluginId
    ]
  if (chainNetwork == null) return null

  const evmChainId = wallet.currencyInfo.evmChainId
  return {
    chainNetwork,
    ...(evmChainId != null ? { chainId: evmChainId } : {}),
    tokenId: contractAddress ?? null
  }
}

export function makeNymPlugin(opts: EdgeCorePluginOptions): EdgeSwapPlugin {
  const { io, log } = opts
  const { apiKey } = asInitOptions(opts.initOptions)
  const fetchCors = io.fetchCors ?? io.fetch

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'x-api-key': apiKey
  }

  /**
   * Maps a non-OK NYM response to the appropriate swap error. Bodies are parsed
   * when present; otherwise classification falls back to the status code.
   */
  const handleErrorResponse = (
    { status, text }: ProviderReply,
    request: EdgeSwapRequestPlugin,
    stage: 'quote' | 'order'
  ): never => {
    const logLine = `NYM ${stage} error ${status}: ${text}`

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (e: unknown) {
      parsed = undefined
    }

    const errorArray = asMaybe(asNymErrorArray)(parsed)
    if (errorArray != null && status < 500) {
      const { errors } = errorArray
      if (errors.some(e => e.error === 'RegionRestricted')) {
        log(logLine)
        throw new SwapPermissionError(swapInfo, 'geoRestriction')
      }
      // No amount makes an unsupported pair work, so it outranks a limit:
      if (errors.some(e => UNSUPPORTED_PAIR_ERRORS.includes(e.error))) {
        log(logLine)
        throw new SwapCurrencyError(swapInfo, request)
      }
      // NYM rejects an out-of-range amount before it quotes, so the min/max
      // check on a successful quote never sees it. The bound is optional in
      // their API, and core's limit errors render without one.
      const limitError = errors.find(
        e => e.error === 'UnderLimitError' || e.error === 'OverLimitError'
      )
      if (limitError != null) {
        log(logLine)
        const side = request.quoteFor === 'to' ? 'to' : 'from'
        const limit =
          side === 'to'
            ? limitError.destinationAmountLimit
            : limitError.sourceAmountLimit
        throw limitError.error === 'UnderLimitError'
          ? new SwapBelowLimitError(swapInfo, limit, side)
          : new SwapAboveLimitError(swapInfo, limit, side)
      }
      // Too little liquidity is an everyday answer, not a fault:
      if (errors.some(e => e.error === 'InsufficientLiquidity')) log(logLine)
      else log.warn(logLine)
      throw new Error(
        `NYM ${stage} failed: ${errors
          .map(e => e.message ?? e.error)
          .join('; ')}`
      )
    }

    // { error: 'message' } (429 rate limiting, or a 401 or 403 about our API
    // key) or an outage:
    log.warn(logLine)
    const simpleError = asMaybe(asNymSimpleError)(parsed)
    throw new Error(
      `NYM ${stage} returned error code ${status}${
        simpleError != null ? `: ${simpleError.error}` : ''
      }`
    )
  }

  /**
   * Quote step: gate the pair, resolve asset refs + addresses, fetch a quote, and
   * enforce the quote's native-unit min/max. Creates NO order, so it is safe to
   * run as the `getMaxSwappable` probe, which would otherwise create (and abandon)
   * a live NYM order on every max-swap request (see `fetchProbeOrder`).
   */
  const fetchQuote = async (
    request: EdgeSwapRequestPlugin
  ): Promise<{
    quote: ReturnType<typeof asNymQuote>
    refundAddress: string
    payoutAddress: string
  }> => {
    const { fromWallet, toWallet, quoteFor } = request

    // NYM provides its own liquidity: one side of the swap must be NYM. Gate
    // locally so unrelated pairs never reach (and rate-limit) the API.
    if (
      fromWallet.currencyInfo.pluginId !== NYM_PLUGIN_ID &&
      toWallet.currencyInfo.pluginId !== NYM_PLUGIN_ID
    ) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    // NYM identifies tokens by their 0x contract address, not the Edge tokenId.
    const { fromContractAddress, toContractAddress } = getContractAddresses(
      request
    )

    const from = getAssetRef(fromWallet, fromContractAddress)
    const to = getAssetRef(toWallet, toContractAddress)
    if (from == null || to == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    // Grab addresses:
    const [refundAddress, payoutAddress] = await Promise.all([
      getAddress(fromWallet),
      getAddress(toWallet)
    ])

    // NYM amounts are in native units (matching Edge's nativeAmount), so no
    // denomination conversion is required.
    const quoteBody =
      quoteFor === 'to'
        ? { from, to, destinationAmount: request.nativeAmount }
        : { from, to, sourceAmount: request.nativeAmount }

    const quoteResponse = await fetchProvider(
      'NYM quote',
      fetchCors,
      `${NYM_API_BASE}/api/partner/v1/quote`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(quoteBody)
      }
    )

    if (!quoteResponse.ok) {
      handleErrorResponse(quoteResponse, request, 'quote')
    }

    const quote = asJSON(asNymQuote)(quoteResponse.text)

    // Enforce the min/max limits returned by the quote against the user's
    // requested amount (NYM returns native-unit limits for both sides).
    // Compare `request.nativeAmount`, not the quote's echoed amount, so a
    // clamped quote that omits an error still trips the limit error.
    const [min, max, side] =
      quoteFor === 'to'
        ? ([
            quote.minDestinationAmount,
            quote.maxDestinationAmount,
            'to'
          ] as const)
        : ([quote.minSourceAmount, quote.maxSourceAmount, 'from'] as const)
    if (lt(request.nativeAmount, min)) {
      throw new SwapBelowLimitError(swapInfo, min, side)
    }
    if (gt(request.nativeAmount, max)) {
      throw new SwapAboveLimitError(swapInfo, max, side)
    }

    // The quoted source amount is what the wallet signs, so it has to be the
    // amount the user entered. NYM echoes the pinned side back exactly.
    const quotedAmount =
      quoteFor === 'to' ? quote.destinationAmount : quote.sourceAmount
    if (quotedAmount !== request.nativeAmount) {
      throw new Error(
        `NYM quoted ${quotedAmount} for a request of ${request.nativeAmount}`
      )
    }

    return { quote, refundAddress, payoutAddress }
  }

  /**
   * `getMaxSwappable` probe: check the pair and the minimum with a quote, then
   * build a SwapOrder that targets the user's own from-chain refund address, so
   * `getMaxSpendable` can estimate fees WITHOUT creating a live NYM order. The
   * trimmed amount it computes is then run through the real
   * `fetchSwapQuoteInner`, which creates exactly one order.
   */
  const fetchProbeOrder = async (
    request: EdgeSwapRequestPlugin
  ): Promise<SwapOrder> => {
    // The fee may bring a balance above the maximum back into range, and the
    // real quote checks the trimmed amount again:
    await fetchQuote(request).catch((error: unknown) => {
      if (asMaybeSwapAboveLimitError(error) == null) throw error
    })
    const refundAddress = await getAddress(request.fromWallet)

    const spendInfo: EdgeSpendInfo = {
      tokenId: request.fromTokenId,
      spendTargets: [
        {
          nativeAmount: request.nativeAmount,
          publicAddress: refundAddress
        }
      ],
      networkFeeOption: 'high',
      // This spend is never broadcast: it exists only so `getMaxSpendable` can
      // price the network fee before the real order (and its payin address)
      // exists. Its target is the user's own from-chain address, which engines
      // that compare the spend target against their own public key reject with
      // `SpendToSelfError` (every EVM chain, where the public key *is* the
      // address). That threw out of `getMaxSwappable` and failed every max
      // swap from an EVM wallet. The real order below keeps all checks.
      skipChecks: true,
      assetAction: {
        assetActionType: 'swap'
      }
    }
    return {
      request,
      spendInfo,
      swapInfo,
      fromNativeAmount: request.nativeAmount
    }
  }

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin
  ): Promise<SwapOrder> => {
    const { fromWallet, toWallet } = request

    const { quote, refundAddress, payoutAddress } = await fetchQuote(request)

    // Create the order from the quote:
    const orderResponse = await fetchProvider(
      'NYM order',
      fetchCors,
      `${NYM_API_BASE}/api/partner/v1/order`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          quoteId: quote.quoteId,
          payoutAddress,
          refundAddress
        })
      }
    )

    if (!orderResponse.ok) {
      handleErrorResponse(orderResponse, request, 'order')
    }

    const order = asJSON(asNymOrder)(orderResponse.text)

    const fromNativeAmount = quote.sourceAmount
    const toNativeAmount = quote.destinationAmount

    const memos: EdgeMemo[] =
      order.payinExtraId == null || order.payinExtraId === ''
        ? []
        : [
            {
              type: memoType(fromWallet.currencyInfo.pluginId),
              value: order.payinExtraId
            }
          ]

    const spendInfo: EdgeSpendInfo = {
      tokenId: request.fromTokenId,
      spendTargets: [
        {
          nativeAmount: fromNativeAmount,
          publicAddress: order.payinAddress
        }
      ],
      memos,
      networkFeeOption: 'high',
      assetAction: {
        assetActionType: 'swap'
      },
      savedAction: {
        actionType: 'swap',
        swapInfo,
        orderId: order.orderId,
        orderUri: ORDER_URI + order.orderId,
        isEstimate: false,
        toAsset: {
          pluginId: toWallet.currencyInfo.pluginId,
          tokenId: request.toTokenId,
          nativeAmount: toNativeAmount
        },
        fromAsset: {
          pluginId: fromWallet.currencyInfo.pluginId,
          tokenId: request.fromTokenId,
          nativeAmount: fromNativeAmount
        },
        payoutAddress,
        payoutWalletId: toWallet.id,
        refundAddress
      }
    }

    return {
      request,
      spendInfo,
      swapInfo,
      fromNativeAmount,
      expirationDate: ensureInFuture(order.expiresAt)
    }
  }

  const out: EdgeSwapPlugin = {
    swapInfo,

    async fetchSwapQuote(req: EdgeSwapRequest): Promise<EdgeSwapQuote> {
      const request = convertRequest(req)

      checkWhitelistedMainnetCodes(
        MAINNET_CODE_TRANSCRIPTION,
        request,
        swapInfo
      )
      // Reject same-asset (self) swaps before hitting NYM's live endpoints. The
      // NYM-on-one-side gate in fetchQuote is trivially satisfied by a native-NYM
      // self-swap, so mirror the sibling central plugins' checkInvalidTokenIds
      // guard, which includes the isSameAsset check.
      checkInvalidTokenIds({ from: {}, to: {} }, request, swapInfo)

      // Probe with a quote-only order (no live NYM order) so a max-swap does not
      // create and abandon an extra order; the real order is created once below.
      const newRequest = await getMaxSwappable(fetchProbeOrder, request)
      const swapOrder = await fetchSwapQuoteInner(newRequest)
      return await makeSwapPluginQuote(swapOrder)
    }
  }

  return out
}
