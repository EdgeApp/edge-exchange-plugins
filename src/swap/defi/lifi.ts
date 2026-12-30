import { add, div, eq, lt, mul, round } from 'biggystring'
import {
  asArray,
  asJSON,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown
} from 'cleaners'
import {
  asMaybeSwapAboveLimitError,
  EdgeCorePluginOptions,
  EdgeCurrencyConfig,
  EdgeCurrencyInfo,
  EdgeCurrencyWallet,
  EdgeFetchResponse,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeTokenId,
  EdgeTransaction,
  InsufficientFundsError,
  SwapAboveLimitError,
  SwapAddressError,
  SwapBelowLimitError,
  SwapCurrencyError
} from 'edge-core-js/types'
import { base64 } from 'rfc4648'

import { lifi as lifiMapping } from '../../mappings/lifi'
import { div18 } from '../../util/biggystringplus'
import {
  checkInvalidTokenIds,
  getMaxSwappable,
  getTokenIdByAddress,
  InvalidTokenIds,
  makeSwapPluginQuote,
  mapToStringMap,
  NATIVE_ERC20_INTERFACES,
  SwapOrder,
  SYNTHETIC_WALLET_ID_PREFIX
} from '../../util/swapHelpers'
import {
  convertRequest,
  fetchInfo,
  fetchWaterfall,
  getAddress,
  hexToDecimal,
  makeQueryParams,
  promiseWithTimeout
} from '../../util/utils'
import {
  asNumberString,
  EdgeSwapRequestPlugin,
  MakeTxParams,
  StringMap
} from '../types'
import {
  bufferSwapGasPrice,
  createEvmApprovalEdgeTransactions
} from './defiUtils'

const pluginId = 'lifi'
const swapInfo: EdgeSwapInfo = {
  pluginId,
  isDex: true,
  displayName: 'LI.FI',
  supportEmail: 'support@edge.app'
}

const asInitOptions = asObject({
  affiliateFeeBasis: asOptional(asString, '50'),
  appId: asOptional(asString, 'edge'),
  integrator: asOptional(asString, 'edgeapp')
})

const LIFI_SERVERS_DEFAULT = ['https://li.quest']
const EXPIRATION_MS = 1000 * 60
const EXCHANGE_INFO_UPDATE_FREQ_MS = 60000

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

// https://li.quest/v1/chains
const getParentTokenContractAddress = (pluginId: string): string => {
  switch (pluginId) {
    // chainType UTXO
    case 'bitcoin': {
      return 'bitcoin'
    }

    // chainType SVM
    case 'solana': {
      return '11111111111111111111111111111111'
    }

    // chainType SUI
    case 'sui': {
      return '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
    }

    // chainType EVM
    case 'celo': {
      return '0x471EcE3750Da237f93B8E339c536989b8978a438'
    }
    case 'metis': {
      return '0xDeadDeAddeAddEAddeadDEaDDEAdDeaDDeAD0000'
    }
    default: {
      return ZERO_ADDRESS
    }
  }
}

/** One side of a swap, as LI.FI names and counts it. */
export interface LifiAsset {
  /** The token LI.FI quotes, such as 0x3600…0000 for Arc's USDC */
  address: string
  /** LI.FI's decimals for it, checked against the quote's `action` */
  decimals: number
  /** Wallet native units per LI.FI unit: '1' unless LI.FI counts coarser */
  scale: string
}

const getDecimals = (multiplier: string): number => multiplier.length - 1

/**
 * Resolves the asset LI.FI trades for one side of a request, or undefined
 * when the token has no contract address to quote.
 */
export const getLifiAsset = (
  currencyConfig: Pick<EdgeCurrencyConfig, 'allTokens' | 'currencyInfo'>,
  tokenId: EdgeTokenId
): LifiAsset | undefined => {
  if (tokenId != null) {
    const token = currencyConfig.allTokens[tokenId]
    const address: unknown = token?.networkLocation?.contractAddress
    if (typeof address !== 'string') return
    return {
      address,
      decimals: getDecimals(token.denominations[0].multiplier),
      scale: '1'
    }
  }

  const { denominations, pluginId } = currencyConfig.currencyInfo
  const { multiplier } = denominations[0]
  const nativeInterface = NATIVE_ERC20_INTERFACES[pluginId]
  if (nativeInterface != null) {
    return {
      address: nativeInterface.contractAddress,
      decimals: getDecimals(nativeInterface.multiplier),
      scale: div(multiplier, nativeInterface.multiplier)
    }
  }
  return {
    address: getParentTokenContractAddress(pluginId),
    decimals: getDecimals(multiplier),
    scale: '1'
  }
}

/**
 * Converts a wallet amount to LI.FI's units, dropping the digits LI.FI
 * cannot express.
 */
export const toLifiAmount = (nativeAmount: string, from: LifiAsset): string => {
  const lifiAmount = div(nativeAmount, from.scale)
  if (lifiAmount === '0') {
    throw new SwapBelowLimitError(swapInfo, from.scale, 'from')
  }
  return lifiAmount
}

/** Converts a quote's amounts from LI.FI's units to each wallet's. */
export const toWalletAmounts = (
  estimate: { fromAmount: string; toAmount: string; toAmountMin: string },
  from: LifiAsset,
  to: LifiAsset
): { fromAmount: string; toAmount: string; toAmountMin: string } => ({
  fromAmount: mul(estimate.fromAmount, from.scale),
  toAmount: mul(estimate.toAmount, to.scale),
  toAmountMin: mul(estimate.toAmountMin, to.scale)
})

/**
 * Fails the quote when LI.FI priced a different token, or the same token at
 * a different precision, than the request assumed. Every amount is scaled on
 * that assumption, so a mismatch would show amounts off by a power of ten.
 */
export const checkLifiToken = (
  token: { address: string; decimals: number },
  expected: LifiAsset,
  request: EdgeSwapRequest
): void => {
  if (
    token.address.toLowerCase() !== expected.address.toLowerCase() ||
    token.decimals !== expected.decimals
  ) {
    throw new SwapCurrencyError(swapInfo, request)
  }
}

/**
 * A swap either sends its source asset as the call's value, or has LI.FI's
 * contract pull it against an approval. Tokens are always pulled. A native
 * asset is pulled when the call carries no value, which is how LI.FI trades
 * Arc's USDC today.
 */
export const pullsFromWallet = (
  fromTokenId: EdgeTokenId,
  transactionValue: string
): boolean => fromTokenId != null || hexToDecimal(transactionValue) === '0'

/**
 * The spend and the approval both take LI.FI's amount, so a quote for any
 * other amount than was asked would not be the swap the user agreed to.
 */
export const checkQuotedAmount = (
  quotedAmount: string,
  requestedAmount: string
): void => {
  if (!eq(quotedAmount, requestedAmount)) {
    throw new Error(
      `LI.FI quoted ${quotedAmount}, not the requested ${requestedAmount}`
    )
  }
}

export const INVALID_TOKEN_IDS: InvalidTokenIds = {
  from: {},
  to: {
    zcash: [null]
  }
}

// Network names that don't match parent network currency code
// See https://docs.li.fi/list-chains-bridges-dexs#chains
const MAINNET_CODE_TRANSCRIPTION: StringMap = mapToStringMap(lifiMapping)

/**
 * Names a chain to LI.FI, or returns undefined for one Edge does not trade
 * there. LI.FI takes its own key for a chain or the numeric chain id, which
 * only EVM chains have in Edge.
 */
const getLifiChain = (
  currencyInfo: EdgeCurrencyInfo
): string | number | undefined => {
  const key = MAINNET_CODE_TRANSCRIPTION[currencyInfo.pluginId]
  if (key == null) return
  return currencyInfo.evmChainId ?? key
}

const asExchangeInfo = asObject({
  swap: asObject({
    plugins: asObject({
      lifi: asOptional(
        asObject({
          // perAssetSpread: asOptional(asArray(asAssetSpread)),
          // volatilitySpread: asOptional(asNumber),
          // likeKindVolatilitySpread: asOptional(asNumber),
          // daVolatilitySpread: asOptional(asNumber),
          lifiServers: asOptional(asArray(asString)),

          /**
           * Maximum slippage as a decimal, ie 0.01 for 1%. Overrides the
           * slippage LI.FI picks for the pair, so an unresponsive route can be
           * loosened without shipping a client release.
           *
           * The info server does not serve this yet: its own `asExchangeInfo`
           * enumerates `swap.plugins` without a `lifi` block and drops unknown
           * keys, which is also why `lifiServers` above never arrives. Adding
           * that block is what turns both into live config.
           */
          slippage: asOptional(asNumber)
        })
      )
    })
  })
})

const asToken = asObject({
  address: asString, // "0x2791bca1f2de4661ed88a30c99a7a9449aa84174",
  decimals: asNumber // 6,
})

const asAction = asObject({
  fromChainId: asNumber,
  toChainId: asNumber,
  fromToken: asToken,
  toToken: asToken
})

// const asFeeCost = asObject({
//   amount: asNumberString, // "56495962827064236208",
//   token: asToken
// })

const asEstimate = asObject({
  fromAmount: asNumberString, // "400000",
  toAmount: asNumberString, // "237318132569913",
  toAmountMin: asNumberString, // "225452225941418",
  approvalAddress: asString, // "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
  executionDuration: asNumber // 1168,
  // feeCosts: asArray(asFeeCost)
})

const asTransactionRequest = asObject({
  data: asString,
  to: asString, // '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE'
  value: asString, // '0x00'
  from: asString, // '0x0b0901e9cef9eaed5753519177e3c7cfd0ef96ef'
  chainId: asNumber, // 1
  gasPrice: asString, // '0x03aca2109d'
  gasLimit: asString // '0x08a3df'
})

const asTransactionRequestSolana = asObject({
  data: asString
})

const asTransactionRequestSui = asObject({
  data: asString
})

const asStepToken = asObject({
  address: asString,
  symbol: asString,
  /** Shared by one asset's copies on every chain, such as USDC; absent on some tokens */
  coinKey: asOptional(asString)
})

const asIncludedStep = asObject({
  /** 'swap' on one chain, 'cross' between chains, or 'protocol' (fees, wrapping) */
  type: asString,
  /** LI.FI's key for the bridge or DEX, such as 'across' */
  tool: asString,
  toolDetails: asObject({
    name: asString
  }),
  action: asObject({
    fromChainId: asNumber,
    toChainId: asNumber,
    fromToken: asStepToken,
    toToken: asStepToken
  })
})
export type LifiStep = ReturnType<typeof asIncludedStep>

export const asV1Quote = asObject({
  id: asString,
  type: asString,
  estimate: asEstimate,
  // Cleaned apart, because a same-chain swap needs no route check and stays
  // available when LI.FI changes the shape of a step:
  includedSteps: asArray(asUnknown),
  action: asAction,
  transactionRequest: asUnknown
})
export const asIncludedSteps = asArray(asIncludedStep)

/** The part of a step that names it, for a route Edge cannot read in full */
const asStepName = asObject({
  tool: asMaybe(asString),
  toolDetails: asObject({
    name: asString
  })
})

const asErrorCode = asMaybe(asNumberString)

/**
 * A refused quote. The code that explains it can sit on the reply itself or
 * on any tool LI.FI tried, listed under each hop of the routes that failed.
 */
const asV1Error = asJSON(
  asObject({
    message: asMaybe(asString),
    code: asErrorCode,
    errors: asMaybe(
      asObject({
        failed: asMaybe(
          asArray(
            asObject({
              subpaths: asMaybe(
                asObject(asArray(asObject({ code: asErrorCode })))
              )
            })
          )
        )
      })
    )
  })
)

/** LI.FI's reply code for "no route found" */
const NOT_FOUND_CODE = '1002'

/** LI.FI's reply code for a parameter it refuses, whichever one it is */
const VALIDATION_CODE = '1011'

/** Tool codes for a failure that says nothing about the pair */
const OUTAGE_CODES = new Set(['RPC_ERROR', 'TOOL_TIMEOUT', 'UNKNOWN_ERROR'])

/**
 * Bridges that fill the destination from their own liquidity, so the user
 * receives the requested asset even when it differs from the one sent.
 * Any other bridge has to deliver the asset it was given.
 */
export const SOLVER_BRIDGES = new Set([
  'chainflip',
  'gasZipBridge',
  'layerswap',
  'lifiIntents',
  'mayan',
  'mayanFastMCTP',
  'mayanMCTP',
  'mayanWH',
  'near',
  'relaydepository'
])

/** The token a route leaves the user holding when its destination swap fails */
export interface LifiFallback {
  tokenId: EdgeTokenId
  currencyCode: string
  chainName: string
}

export type LifiRouteCheck =
  | { ok: true; fallback?: LifiFallback }
  | {
      ok: false
      /** The bridge to deny on a retry, when another bridge might do */
      bridge?: string
      reason: string
    }

type LifiDestination = Pick<
  EdgeCurrencyWallet,
  | 'currencyConfig'
  | 'currencyInfo'
  | 'detectedTokenIds'
  | 'enabledTokenIds'
  | 'id'
>

/**
 * Codes LI.FI gives the same asset on different chains, as WETH and ETH are
 * one asset to a bridge that wraps or unwraps on arrival
 */
const ASSET_KEY_ALIASES: StringMap = {
  USDT0: 'USDT',
  'USD₮0': 'USDT',
  WETH: 'ETH'
}

/** Names a step token's asset, which bridges between chains keep the same */
const getAssetKey = (token: LifiStep['action']['toToken']): string => {
  // LI.FI leaves the coin key off many tokens, on some of their chains only:
  const key = token.coinKey ?? token.symbol
  return ASSET_KEY_ALIASES[key] ?? key
}

/** The tool of the step that collects LI.FI's and Edge's fee */
const FEE_TOOL = 'feeCollection'

/** The steps that move the asset, without LI.FI's fee collection */
const getRouteSteps = (includedSteps: LifiStep[]): LifiStep[] =>
  includedSteps.filter(step => step.tool !== FEE_TOOL)

/**
 * Finds the wallet asset at a LI.FI address, and whether Edge would show it
 * to the user on arrival without the user enabling it.
 */
const findFallback = async (
  toWallet: LifiDestination,
  address: string
): Promise<{ fallback: LifiFallback; shown: boolean } | undefined> => {
  const { currencyConfig, currencyInfo } = toWallet
  const { chainDisplayName } = currencyInfo

  const native = getLifiAsset(currencyConfig, null)
  if (native?.address.toLowerCase() === address.toLowerCase()) {
    return {
      fallback: {
        tokenId: null,
        currencyCode: currencyInfo.currencyCode,
        chainName: chainDisplayName
      },
      shown: true
    }
  }

  let tokenId: string
  try {
    tokenId = await getTokenIdByAddress(currencyConfig, address)
  } catch (e: unknown) {
    // The wallet's chain refuses the address, so it cannot list the token:
    return
  }
  const token = currencyConfig.allTokens[tokenId]
  if (token == null) return

  // The engine reports a detected token, and the core enables it, only
  // once: a token detected earlier and then disabled stays hidden.
  const detected = toWallet.detectedTokenIds ?? []
  const enabled = toWallet.enabledTokenIds ?? []
  const shown =
    currencyInfo.hasTokenDetection === true &&
    !toWallet.id.startsWith(SYNTHETIC_WALLET_ID_PREFIX) &&
    !(detected.includes(tokenId) && !enabled.includes(tokenId))
  return {
    fallback: {
      tokenId,
      currencyCode: token.currencyCode,
      chainName: chainDisplayName
    },
    shown
  }
}

/**
 * Decides whether a cross-chain route is safe to offer. When a swap on the
 * destination chain fails, LI.FI pays out whatever its bridge delivered, so
 * the route must bridge the asset it was given (or use a solver that fills
 * the request itself), and the bridged token must be one Edge shows the user
 * without being asked.
 */
export const checkLifiRoute = async (
  quote: {
    action: { fromChainId: number; toChainId: number }
    includedSteps: LifiStep[]
  },
  toWallet: LifiDestination
): Promise<LifiRouteCheck> => {
  const { action } = quote
  const steps = getRouteSteps(quote.includedSteps)
  const crossIndex = steps.findIndex(step => step.type === 'cross')
  if (crossIndex < 0) {
    if (action.fromChainId === action.toChainId) return { ok: true }
    return { ok: false, reason: 'cross-chain route with no bridge step' }
  }

  const cross = steps[crossIndex]
  const bridge = cross.tool
  if (steps.filter(step => step.type === 'cross').length > 1) {
    return { ok: false, bridge, reason: `${bridge}: more than one bridge` }
  }
  if (cross.action.toChainId !== action.toChainId) {
    return { ok: false, bridge, reason: `${bridge}: bridges to another chain` }
  }

  const fromKey = getAssetKey(cross.action.fromToken)
  const toKey = getAssetKey(cross.action.toToken)
  if (!SOLVER_BRIDGES.has(bridge) && fromKey !== toKey) {
    return {
      ok: false,
      bridge,
      reason: `${bridge}: bridges ${cross.action.fromToken.symbol} into ${cross.action.toToken.symbol}`
    }
  }

  // A bridge with nothing after it delivers the requested asset:
  if (crossIndex === steps.length - 1) return { ok: true }

  const { address, symbol } = cross.action.toToken
  const found = await findFallback(toWallet, address)
  if (found == null) {
    return {
      ok: false,
      bridge,
      reason: `${bridge}: falls back to ${symbol}, which the wallet does not list`
    }
  }
  if (!found.shown) {
    return {
      ok: false,
      bridge,
      reason: `${bridge}: falls back to ${symbol}, which the wallet would not show`
    }
  }
  return { ok: true, fallback: found.fallback }
}

/**
 * Names each step of a route, such as
 * `Route: USDC (Base) → [Polymer (Fast)] → USDC (Ethereum)`,
 * or returns undefined for a route with no steps to name.
 */
export const formatLifiRoute = (
  includedSteps: LifiStep[],
  chainNames: { [chainId: number]: string }
): string | undefined => {
  const steps = getRouteSteps(includedSteps)
  if (steps.length === 0) return
  const chainName = (chainId: number): string =>
    chainNames[chainId] ?? `chain ${chainId}`

  const { fromChainId, fromToken } = steps[0].action
  let route = `Route: ${fromToken.symbol} (${chainName(fromChainId)})`
  for (const { action, toolDetails } of steps) {
    route += ` → [${toolDetails.name}] → ${action.toToken.symbol} (${chainName(
      action.toChainId
    )})`
  }
  return route
}

/**
 * Names the tools of a route whose steps Edge cannot read in full, such as
 * `Route: [Sushi] → [Uniswap]`, or returns undefined when none has a name.
 */
const formatLifiTools = (includedSteps: unknown[]): string | undefined => {
  const names: string[] = []
  for (const raw of includedSteps) {
    const step = asMaybe(asStepName)(raw)
    if (step == null || step.tool === FEE_TOOL) continue
    names.push(`[${step.toolDetails.name}]`)
  }
  if (names.length === 0) return
  return `Route: ${names.join(' → ')}`
}

type ExchangeInfo = ReturnType<typeof asExchangeInfo>

/** Shared by the quotes of one `fetchSwapQuote` call */
interface LifiQuoteState {
  /** A bridge the route check refused, denied on every later quote */
  denyBridges?: string
}

/** How much of a failed reply an error quotes */
const ERROR_TEXT_LENGTH = 200

let exchangeInfo: ExchangeInfo | undefined
let exchangeInfoLastUpdate: number = 0

export function makeLifiPlugin(opts: EdgeCorePluginOptions): EdgeSwapPlugin {
  const { io, log } = opts
  const { affiliateFeeBasis } = asInitOptions(opts.initOptions)
  const affiliateFee = div18(affiliateFeeBasis, '10000')

  const headers = {
    'Content-Type': 'application/json'
  }

  /** Whether the last info server fetch failed, to log only the changes */
  let exchangeInfoFailing = false

  /**
   * `maxProbe` skips the plugin's own balance check on a pulled native asset:
   * the probe quotes the whole balance to learn the fees a max swap leaves
   * room for. The quote the user gets is checked like any other.
   *
   * `state` carries a bridge the route check denied from a max probe to the
   * final quote, which then counts as that check's one retry.
   */
  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin,
    maxProbe: boolean = false,
    state: LifiQuoteState = {}
  ): Promise<SwapOrder> => {
    const {
      fromTokenId,
      toTokenId,
      nativeAmount,
      fromWallet,
      toWallet,
      quoteFor
    } = request
    // LI.FI quotes an exact receive amount from a separate endpoint,
    // /v1/quote/toAmount, which this plugin does not implement:
    if (quoteFor !== 'from') {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const from = getLifiAsset(fromWallet.currencyConfig, fromTokenId)
    const to = getLifiAsset(toWallet.currencyConfig, toTokenId)
    if (from == null || to == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const { appId, integrator } = asInitOptions(opts.initOptions)
    const { fetchCors = io.fetch } = io

    // Do not support transfer between same assets
    if (
      fromWallet.currencyInfo.pluginId === toWallet.currencyInfo.pluginId &&
      request.fromTokenId === request.toTokenId
    ) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    let lifiServers: string[] = LIFI_SERVERS_DEFAULT

    checkInvalidTokenIds(INVALID_TOKEN_IDS, request, swapInfo)

    // Grab addresses:
    const fromAddress = await getAddress(fromWallet)
    const toAddress = await getAddress(toWallet)

    const fromChain = getLifiChain(fromWallet.currencyInfo)
    const toChain = getLifiChain(toWallet.currencyInfo)
    if (fromChain == null || toChain == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const now = Date.now()
    if (
      now - exchangeInfoLastUpdate > EXCHANGE_INFO_UPDATE_FREQ_MS ||
      exchangeInfo == null
    ) {
      try {
        const exchangeInfoResponse: EdgeFetchResponse = await promiseWithTimeout(
          fetchInfo(fetchCors, `v1/exchangeInfo/${appId}`)
        )

        if (!exchangeInfoResponse.ok) {
          const text = await exchangeInfoResponse.text()
          throw new Error(
            `HTTP ${exchangeInfoResponse.status}: ${text.slice(
              0,
              ERROR_TEXT_LENGTH
            )}`
          )
        }

        exchangeInfo = asExchangeInfo(await exchangeInfoResponse.json())
        exchangeInfoLastUpdate = now
        if (exchangeInfoFailing) log('LI.FI exchangeInfo loads again')
        exchangeInfoFailing = false
      } catch (e: unknown) {
        // The defaults work, so report an outage once rather than per quote:
        if (!exchangeInfoFailing) {
          log.warn(`LI.FI exchangeInfo failed, using defaults: ${String(e)}`)
        }
        exchangeInfoFailing = true
      }
    }

    let slippage: number | undefined
    if (exchangeInfo != null) {
      const { lifi } = exchangeInfo.swap.plugins
      lifiServers = lifi?.lifiServers ?? lifiServers
      slippage = lifi?.slippage
    }

    const lifiFromAmount = toLifiAmount(nativeAmount, from)

    const queryParams = {
      fromChain,
      toChain,
      fromToken: from.address,
      toToken: to.address,
      fromAmount: lifiFromAmount,
      fromAddress,
      toAddress,
      integrator,
      fee: affiliateFee,
      // Omitting `slippage` lets LI.FI pick it per pair, which is far tighter
      // than a blanket maximum on liquid pairs and shrinks the window a
      // sandwich bot can extract. `makeQueryParams` emits a valueless key for
      // undefined, so the param has to be left out rather than passed empty.
      ...(slippage != null ? { slippage } : {})
    }

    /** False when LI.FI does not know one of the tokens or its chain */
    const areTokensListed = async (): Promise<boolean> => {
      for (const params of [
        { chain: fromChain, token: from.address },
        { chain: toChain, token: to.address }
      ]) {
        const { status } = await fetchWaterfall(
          fetchCors,
          lifiServers,
          `v1/token?${makeQueryParams(params)}`,
          { headers }
        )
        if (status === 400 || status === 404) return false
      }
      return true
    }

    const fetchRoute = async (
      denyBridges: string | undefined
    ): Promise<{
      quote: ReturnType<typeof asV1Quote>
      /** Missing for a same-chain swap whose steps Edge cannot read */
      steps?: LifiStep[]
      check: LifiRouteCheck
    }> => {
      const params = makeQueryParams({
        ...queryParams,
        ...(denyBridges != null ? { denyBridges } : {})
      })
      const quoteResponse = await fetchWaterfall(
        fetchCors,
        lifiServers,
        `v1/quote?${params}`,
        { headers }
      )

      if (!quoteResponse.ok) {
        const text = await quoteResponse.text()
        // An unlisted token gets the same code as any bad parameter, so only
        // a look at the tokens tells an unsupported pair from a broken quote:
        if (
          asMaybe(asV1Error)(text)?.code === VALIDATION_CODE &&
          !(await areTokensListed())
        ) {
          throw new SwapCurrencyError(swapInfo, request)
        }
        throw makeQuoteError(quoteResponse.status, text, request)
      }

      const quote = asV1Quote(await quoteResponse.json())
      checkLifiToken(quote.action.fromToken, from, request)
      checkLifiToken(quote.action.toToken, to, request)
      checkQuotedAmount(quote.estimate.fromAmount, lifiFromAmount)

      const { action, id } = quote
      let steps: LifiStep[]
      try {
        steps = asIncludedSteps(quote.includedSteps)
      } catch (e: unknown) {
        // Only a cross-chain route has a fallback to check:
        if (action.fromChainId !== action.toChainId) throw e
        log.warn(`LI.FI quote ${id} has steps it cannot read: ${String(e)}`)
        return { quote, check: { ok: true } }
      }
      const check = await checkLifiRoute(
        { action, includedSteps: steps },
        toWallet
      )
      if (!check.ok) {
        log(
          `LI.FI quote ${id} (chain ${action.fromChainId} to ${action.toChainId}) refused: ${check.reason}`
        )
      }
      return { quote, steps, check }
    }

    let route = await fetchRoute(state.denyBridges)
    if (
      !route.check.ok &&
      route.check.bridge != null &&
      state.denyBridges == null
    ) {
      // One retry without the refused bridge. Its own errors stand: a minimum
      // here is a limit error, since a larger amount can reach the safe route.
      state.denyBridges = route.check.bridge
      route = await fetchRoute(state.denyBridges)
    }
    if (!route.check.ok) throw new SwapCurrencyError(swapInfo, request)

    const { quote, steps } = route
    const { fallback } = route.check
    const {
      action,
      estimate,
      transactionRequest: transactionRequestRaw
    } = quote

    const routeNote =
      steps == null
        ? formatLifiTools(quote.includedSteps)
        : formatLifiRoute(steps, {
            [action.fromChainId]: fromWallet.currencyInfo.chainDisplayName,
            [action.toChainId]: toWallet.currencyInfo.chainDisplayName
          })
    const metadataNotes =
      routeNote == null || fallback == null
        ? routeNote
        : `${routeNote}\nIf the swap on ${fallback.chainName} fails, you receive ${fallback.currencyCode} on ${fallback.chainName}.`
    const { approvalAddress } = estimate
    // Everything below is in wallet units. `estimate.fromAmount` stays in
    // LI.FI's units for the approval, which the token contract reads.
    const { fromAmount, toAmount, toAmountMin } = toWalletAmounts(
      estimate,
      from,
      to
    )

    const preTxs: EdgeTransaction[] = []
    let spendInfo: EdgeSpendInfo
    switch (fromWallet.currencyInfo.pluginId) {
      case 'solana': {
        const { data } = asTransactionRequestSolana(transactionRequestRaw)

        spendInfo = {
          tokenId: request.fromTokenId,
          spendTargets: [
            {
              nativeAmount: fromAmount,
              // The engine signs the prebuilt `unsignedTx`, and uses this
              // target only to price the spend and check balances. It charges
              // rent for a target without a token account. A token targets our
              // own address, which has one. SOL needs no token account, and
              // targets the system program:
              publicAddress:
                request.fromTokenId == null ? from.address : fromAddress
            }
          ],
          otherParams: { unsignedTx: data },
          // The engine refuses our own address otherwise. It still checks the
          // token and SOL balances:
          skipChecks: request.fromTokenId != null,
          memos: [],
          networkFeeOption: 'high',
          assetAction: {
            assetActionType: 'swap'
          },
          savedAction: {
            actionType: 'swap',
            swapInfo,
            isEstimate: true,
            toAsset: {
              pluginId: toWallet.currencyInfo.pluginId,
              tokenId: toTokenId,
              nativeAmount: toAmount
            },
            fromAsset: {
              pluginId: fromWallet.currencyInfo.pluginId,
              tokenId: fromTokenId,
              nativeAmount: fromAmount
            },
            payoutAddress: toAddress,
            payoutWalletId: toWallet.id,
            refundAddress: fromAddress
          }
        }

        break
      }
      case 'sui': {
        // SUI uses pre-built transactions via makeTx
        const { data } = asTransactionRequestSui(transactionRequestRaw)

        // Convert base64 to Uint8Array for makeTx
        const unsignedTx = base64.parse(data)

        // Create makeTxParams using the new MakeTx type
        const makeTxParams: MakeTxParams = {
          type: 'MakeTx',
          unsignedTx,
          metadata: {
            assetAction: {
              assetActionType: 'swap'
            },
            savedAction: {
              actionType: 'swap',
              swapInfo,
              isEstimate: true,
              toAsset: {
                pluginId: toWallet.currencyInfo.pluginId,
                tokenId: toTokenId,
                nativeAmount: toAmount
              },
              fromAsset: {
                pluginId: fromWallet.currencyInfo.pluginId,
                tokenId: fromTokenId,
                nativeAmount: fromAmount
              },
              payoutAddress: toAddress,
              payoutWalletId: toWallet.id,
              refundAddress: fromAddress
            }
          }
        }

        // Return SwapOrder with makeTxParams for SUI
        return {
          expirationDate: new Date(Date.now() + EXPIRATION_MS),
          fromNativeAmount: fromAmount,
          metadataNotes,
          minReceiveAmount: toAmountMin,
          makeTxParams,
          request,
          swapInfo
        }
      }
      default: {
        const transactionRequest = asTransactionRequest(transactionRequestRaw)
        const { data, gasLimit, gasPrice, value } = transactionRequest
        const pulled = pullsFromWallet(fromTokenId, value)
        const gasPriceDecimal = hexToDecimal(gasPrice)
        const gasPriceGwei = bufferSwapGasPrice(gasPriceDecimal)

        // XXX Hack. Lifi doesn't properly estimate ethereum gas limits. Increase by 40%
        const swapGasLimit = round(mul(hexToDecimal(gasLimit), '1.4'), 0)

        // A pulled native asset needs a token contract to approve, which
        // only a chain with an ERC-20 interface to its native balance has:
        if (pulled && fromTokenId == null && from.address === ZERO_ADDRESS) {
          throw new SwapCurrencyError(swapInfo, request)
        }

        if (pulled) {
          const approvalTxs = await createEvmApprovalEdgeTransactions({
            request,
            approvalAmount: estimate.fromAmount,
            savedActionAmount: fromAmount,
            tokenContractAddress: from.address,
            recipientAddress: approvalAddress,
            networkFeeOption: 'custom',
            customNetworkFee: {
              gasPrice: gasPriceGwei
            }
          })
          preTxs.push(...approvalTxs)
        }

        // A pulled token is spent as a token transfer, which the engine
        // checks against the token balance. A pulled native asset has no
        // such spend: the call sends no value, so the engine's balance check
        // covers only its fee while LI.FI's contract spends the balance.
        const pulledNative = pulled && fromTokenId == null
        if (pulledNative && !maxProbe) {
          // The swap must leave room for itself and for the approval fees.
          const swapFee = mul(swapGasLimit, mul(gasPriceGwei, '1000000000'))
          const fees = preTxs.reduce(
            (sum, preTx) => add(sum, preTx.networkFee),
            swapFee
          )
          const balance = fromWallet.balanceMap.get(null) ?? '0'
          if (lt(balance, add(fromAmount, fees))) {
            throw new InsufficientFundsError({ tokenId: null })
          }
        }

        spendInfo = {
          tokenId: request.fromTokenId,
          spendTargets: [
            {
              nativeAmount: pulledNative ? '0' : fromAmount,
              publicAddress: approvalAddress
            }
          ],
          memos: [{ type: 'hex', value: data.replace(/^0x/, '') }],
          networkFeeOption: 'custom',
          customNetworkFee: {
            gasLimit: swapGasLimit,
            gasPrice: gasPriceGwei
          },
          assetAction: {
            assetActionType: 'swap'
          },
          savedAction: {
            actionType: 'swap',
            swapInfo,
            isEstimate: true,
            toAsset: {
              pluginId: toWallet.currencyInfo.pluginId,
              tokenId: toTokenId,
              nativeAmount: toAmount
            },
            fromAsset: {
              pluginId: fromWallet.currencyInfo.pluginId,
              tokenId: fromTokenId,
              nativeAmount: fromAmount
            },
            payoutAddress: toAddress,
            payoutWalletId: toWallet.id,
            refundAddress: fromAddress
          }
        }
      }
    }

    return {
      expirationDate: new Date(Date.now() + EXPIRATION_MS),
      fromNativeAmount: fromAmount,
      metadataNotes,
      minReceiveAmount: toAmountMin,
      preTxs,
      request,
      spendInfo,
      swapInfo
    }
  }

  /**
   * Quotes a max swap to learn its network fee. A balance over LI.FI's limit
   * can still fit once that fee is subtracted, so quote half of it instead:
   * the fee is the same, and the final quote checks the limit.
   */
  const fetchMaxProbe = async (
    request: EdgeSwapRequestPlugin,
    state: LifiQuoteState
  ): Promise<SwapOrder> => {
    try {
      return await fetchSwapQuoteInner(request, true, state)
    } catch (e: unknown) {
      if (asMaybeSwapAboveLimitError(e) == null) throw e
      const nativeAmount = div(request.nativeAmount, '2')
      return await fetchSwapQuoteInner(
        { ...request, nativeAmount },
        true,
        state
      )
    }
  }

  const out: EdgeSwapPlugin = {
    swapInfo,

    async fetchSwapQuote(req: EdgeSwapRequest): Promise<EdgeSwapQuote> {
      const request = convertRequest(req)
      const state: LifiQuoteState = {}

      let newRequest = request
      if (request.quoteFor === 'max') {
        if (request.fromTokenId != null) {
          const maxAmount =
            request.fromWallet.balanceMap.get(request.fromTokenId) ?? '0'
          newRequest = {
            ...request,
            nativeAmount: maxAmount,
            quoteFor: 'from'
          }
        } else {
          newRequest = await getMaxSwappable(fetchMaxProbe, request, state)
        }
      }
      const swapOrder = await fetchSwapQuoteInner(newRequest, false, state)
      return await makeSwapPluginQuote(swapOrder)
    }
  }
  return out
}

/**
 * Explains a refused quote. A limit or an address rule outranks a missing
 * route, since another amount or wallet could still find one.
 */
const makeQuoteError = (
  status: number,
  responseText: string,
  request: EdgeSwapRequestPlugin
): Error => {
  const body = asMaybe(asV1Error)(responseText)
  const toolCodes = new Set<string>()
  for (const { subpaths = {} } of body?.errors?.failed ?? []) {
    for (const attempts of Object.values(subpaths)) {
      for (const { code } of attempts) {
        if (code != null) toolCodes.add(code)
      }
    }
  }
  const code = body?.code ?? 'none'
  const codes = new Set([code, ...toolCodes])

  if (codes.has('AMOUNT_TOO_LOW') || codes.has('FEES_HIGHER_THAN_AMOUNT')) {
    return new SwapBelowLimitError(swapInfo, undefined, 'from')
  }
  if (codes.has('AMOUNT_TOO_HIGH') || codes.has('INSUFFICIENT_LIQUIDITY')) {
    return new SwapAboveLimitError(swapInfo, undefined, 'from')
  }
  if (codes.has('DIFFERENT_RECIPIENT_NOT_SUPPORTED')) {
    return new SwapAddressError(swapInfo, { reason: 'mustMatch' })
  }

  // No route is an answer about the pair, unless every tool was down:
  const isOutage =
    toolCodes.size > 0 && [...toolCodes].every(code => OUTAGE_CODES.has(code))
  if (code === NOT_FOUND_CODE && !isOutage) {
    return new SwapCurrencyError(swapInfo, request)
  }
  const message = body?.message ?? responseText.slice(0, ERROR_TEXT_LENGTH)
  return new Error(
    `LI.FI quote failed: HTTP ${status}, code ${[...codes].join(
      ', '
    )}: ${message}`
  )
}
