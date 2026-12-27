import { base64urlnopad, utf8 } from '@scure/base'
import { add, ceil, floor, gt, lt, max, mul, round, sub } from 'biggystring'
import {
  asArray,
  asBoolean,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  Cleaner
} from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeFetchFunction,
  EdgeFetchOptions,
  EdgeLog,
  EdgeMemo,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTxActionSwap,
  JsonObject,
  SwapBelowLimitError,
  SwapCurrencyError
} from 'edge-core-js/types'

import { div18 } from '../../../util/biggystringplus'
import { edgeServersOf, InfoCache } from '../../../util/edgeServers'
import {
  checkInvalidTokenIds,
  getContractAddresses,
  getMaxSwappable,
  InvalidTokenIds,
  isLikeKind,
  makeSwapPluginQuote,
  SwapOrder
} from '../../../util/swapHelpers'
import {
  convertRequest,
  denominationToNative,
  fetchInfo,
  fetchWaterfall,
  getAddress,
  getTokenMultiplier,
  makeQueryParams,
  nativeToDenomination,
  promiseWithTimeout,
  QueryParams
} from '../../../util/utils'
import { EdgeSwapRequestPlugin, MakeTxParams } from '../../types'
import {
  createEvmApprovalEdgeTransactions,
  getDepositWithExpiryData
} from '../defiUtils'

export const EXPIRATION_MS = 1000 * 60
const NODE_TIMEOUT_MS = 15000
export const EXCHANGE_INFO_UPDATE_FREQ_MS = 60000
export const EVM_SEND_GAS = '80000'
export const EVM_TOKEN_SEND_GAS = '80000'
export const THOR_LIMIT_UNITS = '100000000'
export const AFFILIATE_FEE_BASIS_DEFAULT = '50'

// Both nodes normalize bridged assets to THOR_LIMIT_UNITS (1e8) in their quote
// APIs, regardless of the asset's own precision. Mayanode's only exception is
// MAYAChain's own assets, which it expresses in their native precision (CACAO
// is 1e10, MAYA is 1e4). Resolve the multiplier that converts between an
// asset's exchange-denominated amount and the units the node API expects.
export const getNodeLimitUnits = (
  swapInfo: EdgeSwapInfo,
  wallet: EdgeCurrencyWallet,
  tokenId: EdgeTokenId
): string =>
  swapInfo.pluginId === 'mayaprotocol' &&
  wallet.currencyInfo.pluginId === 'mayachain'
    ? getTokenMultiplier(wallet, tokenId)
    : THOR_LIMIT_UNITS

/** Each provider's own protocol chain, by swap pluginId */
const PROVIDER_NATIVE_PLUGIN_ID: { [swapPluginId: string]: string } = {
  thorchain: 'thorchainrune',
  mayaprotocol: 'mayachain'
}

// The MsgDeposit path only applies when spending an asset native to the swap
// provider's own protocol chain: RUNE (or THOR-chain tokens) via THORChain,
// CACAO (or MAYA-chain tokens) via Maya. An asset from the *other* protocol's
// chain — e.g. RUNE swapped through Maya — is just another external asset to
// that provider and must be sent to the quote's inbound address. Depositing it
// instead hands the memo to the wrong protocol: THORChain executes Maya's
// `=:d:<dashAddr>` as a DOGE swap and fails to parse the DASH address.
export const isProviderNativeDeposit = (
  swapInfo: EdgeSwapInfo,
  fromWallet: EdgeCurrencyWallet
): boolean =>
  PROVIDER_NATIVE_PLUGIN_ID[swapInfo.pluginId] ===
  fromWallet.currencyInfo.pluginId

const STREAMING_INTERVAL_DEFAULT = 10
const STREAMING_QUANTITY_DEFAULT = 10
const STREAMING_INTERVAL_NOSTREAM = 1
const STREAMING_QUANTITY_NOSTREAM = 1

// ----------------------------------------------------------------------------
// Volatility spread logic
//
// BTC/BCH have 10 min block times which can lead to more volatility
// so set them at the highest volatility of 1.5%
//
// LTC/DOGE have ~2min block time creating medium volatility so set to 1%
// Remaining chains are faster EVM chains so use the default 0.75% for most
// assets and 0.5% for like-kind assets
//
// These are all defaults and can be changed via the info server
// ----------------------------------------------------------------------------
export const VOLATILITY_SPREAD_DEFAULT = 0.0075
export const LIKE_KIND_VOLATILITY_SPREAD_DEFAULT = 0.005
export const VOLATILITY_SPREAD_STREAMING_DEFAULT = 0.001
export const LIKE_KIND_VOLATILITY_SPREAD_STREAMING_DEFAULT = 0
export const PER_ASSET_SPREAD_DEFAULT: AssetSpread[] = [
  {
    sourcePluginId: 'bitcoin',
    volatilitySpread: 0.015,
    sourceTokenId: undefined,
    sourceCurrencyCode: undefined,
    destPluginId: undefined,
    destTokenId: undefined,
    destCurrencyCode: undefined
  },
  {
    sourcePluginId: 'bitcoincash',
    volatilitySpread: 0.015,
    sourceTokenId: undefined,
    sourceCurrencyCode: undefined,
    destPluginId: undefined,
    destTokenId: undefined,
    destCurrencyCode: undefined
  },
  {
    sourcePluginId: 'dash',
    volatilitySpread: 0.01,
    sourceTokenId: undefined,
    sourceCurrencyCode: undefined,
    destPluginId: undefined,
    destTokenId: undefined,
    destCurrencyCode: undefined
  },
  {
    sourcePluginId: 'dogecoin',
    volatilitySpread: 0.01,
    sourceTokenId: undefined,
    sourceCurrencyCode: undefined,
    destPluginId: undefined,
    destTokenId: undefined,
    destCurrencyCode: undefined
  },
  {
    sourcePluginId: 'litecoin',
    volatilitySpread: 0.01,
    sourceTokenId: undefined,
    sourceCurrencyCode: undefined,
    destPluginId: undefined,
    destTokenId: undefined,
    destCurrencyCode: undefined
  }
]

export const INVALID_TOKEN_IDS: InvalidTokenIds = {
  from: {
    optimism: ['9560e827af36c94d2ac33a39bce1fe78631088db' /* VELO */]
  },
  to: {}
}

export type ChainType = 'evm' | 'utxo' | 'cosmos' | 'other'

/** Chain type classification for THORChain/Maya supported chains */
export const CHAIN_TYPE_MAP: { [cc: string]: ChainType } = {
  // EVM chains
  ARB: 'evm',
  AVAX: 'evm',
  BASE: 'evm',
  BSC: 'evm',
  ETC: 'evm',
  ETH: 'evm',
  FTM: 'evm',
  OP: 'evm',
  POL: 'evm',

  // UTXO chains
  BCH: 'utxo',
  BTC: 'utxo',
  DASH: 'utxo',
  DOGE: 'utxo',
  LTC: 'utxo',
  ZEC: 'utxo',

  // Cosmos chains
  GAIA: 'cosmos',
  THOR: 'cosmos',
  MAYA: 'cosmos',
  KUJI: 'cosmos',

  // Other chain types
  DOT: 'other',
  SOL: 'other',
  SUI: 'other',
  TRON: 'other',
  XRP: 'other'
}

export const asInitOptions = asObject({
  appId: asOptional(asString, 'edge'),
  affiliateFeeBasis: asOptional(asString, AFFILIATE_FEE_BASIS_DEFAULT),
  ninerealmsClientId: asOptional(asString, ''),
  thorname: asOptional(asString, 'ej')
})

export const asInboundAddress = asObject({
  address: asString,
  chain: asString,
  outbound_fee: asString,
  halted: asBoolean,
  pub_key: asString,
  router: asOptional(asString),
  dust_threshold: asString,
  shielded_memo_config: asOptional(
    asObject({
      enabled: asBoolean,
      uivk: asString,
      unified_address: asString
    })
  )
})

const asEntryChain = asMaybe(asObject({ chain: asString }))

/** Cleans each entry alone, so an unreadable one does not hide the others. */
const cleanEntries = <T>(
  json: unknown,
  asEntry: Cleaner<T>,
  log: EdgeLog
): T[] => {
  const entries: T[] = []
  for (const raw of asArray(asUnknown)(json)) {
    try {
      entries.push(asEntry(raw))
    } catch (error: unknown) {
      const name = asEntryChain(raw)?.chain ?? 'unnamed'
      log.warn(`Skipped unreadable entry ${name}: ${String(error)}`)
    }
  }
  return entries
}

export const asPool = asObject({
  asset: asString,
  // status: asString,
  assetPrice: asString,
  assetPriceUSD: asString
  // assetDepth: asString,
  // runeDepth: asString
})

/** A pool with only its name checked. `readPool` checks the rest. */
const asPoolEntry = asObject({ asset: asString }).withRest

export const asAssetSpread = asObject({
  sourcePluginId: asOptional(asString),
  sourceTokenId: asOptional(asString),
  sourceCurrencyCode: asOptional(asString),
  destPluginId: asOptional(asString),
  destTokenId: asOptional(asString),
  destCurrencyCode: asOptional(asString),
  volatilitySpread: asNumber
})

const asExchangeInfo = asObject({
  perAssetSpread: asArray(asAssetSpread),
  perAssetSpreadStreaming: asOptional(asArray(asAssetSpread)),
  volatilitySpread: asNumber,
  volatilitySpreadStreaming: asOptional(asNumber),
  likeKindVolatilitySpread: asNumber,
  likeKindVolatilitySpreadStreaming: asOptional(asNumber),
  midgardServers: asArray(asString),
  affiliateFeeBasis: asOptional(asString),
  streamingInterval: asOptional(asNumber),
  streamingQuantity: asOptional(asNumber),
  thornodeServersWithPath: asOptional(asArray(asString))
})

const asExchangeInfoMap = asObject({
  swap: asObject({
    plugins: asObject(asMaybe(asExchangeInfo))
  })
})

export const asPools = asArray(asPool)

const asQuoteSwap = asObject({
  expected_amount_out: asOptional(asString), // "61409897"
  /** @deprecated */
  expected_amount_out_streaming: asOptional(asString),
  expiry: asNumber, // 1692149478
  // fees: asObject({
  //   affiliate: asString, // "0"
  //   asset: asString, // "ETH.WBTC-0X2260FAC5E5542A773AA44FBCFEDF7C193BC2C599",
  //   outbound: asString // "22117"
  // }),
  inbound_address: asOptional(asString), // "0x88e8def37dc9d2acd67f1c1574ad09ca49827374",
  // max_streaming_quantity: asNumber, // 18,
  memo: asString, // "=:ETH.WBTC-0X2260FAC5E5542A773AA44FBCFEDF7C193BC2C599:0x04c5998ded94f89263370444ce64a99b7dbc9f46:0/10/0",
  // outbound_delay_blocks: asNumber, // 114,
  // outbound_delay_seconds: asNumber, // 684,
  recommended_min_amount_in: asString, // "1440032",
  recommended_gas_rate: asOptional(asString), // "4"
  gas_rate_units: asOptional(asString), // "satsperbyte"
  router: asOptional(asString), // "0xD37BbE5744D730a1d98d8DC97c42F0Ca46aD7146",
  // slippage_bps: asNumber, // 92,
  // streaming_slippage_bps: asNumber, // 5,
  streaming_swap_blocks: asNumber, // 170,
  total_swap_seconds: asOptional(asNumber) // 1020,
})

const asQuoteErrorBody = asMaybe(asObject({ error: asString }))

/**
 * A too-small amount is retried at 10x to see whether a larger one would
 * quote. This bounds the retries for a pool that never quotes, and still
 * reaches the minimum from a 1 atomic unit request.
 */
const MAX_MIN_AMOUNT_PROBES = 15

type QuoteSwap = ReturnType<typeof asQuoteSwap>
type AssetSpread = ReturnType<typeof asAssetSpread>
type Pool = ReturnType<typeof asPool>
type PoolEntry = ReturnType<typeof asPoolEntry>
export type ExchangeInfo = ReturnType<typeof asExchangeInfo>
interface CalcSwapParams {
  swapInfo: EdgeSwapInfo
  log: EdgeLog
  fetch: EdgeFetchFunction
  thornodes: string[]
  thornodesFetchOptions: Record<string, string>
  fromWallet: EdgeCurrencyWallet
  fromCurrencyCode: string
  fromTokenId: EdgeTokenId
  toWallet: EdgeCurrencyWallet
  toCurrencyCode: string
  toTokenId: EdgeTokenId
  toAddress: string
  isEstimate: boolean
  nativeAmount: string
  quoteFor: EdgeSwapRequestPlugin['quoteFor']
  sourcePool: Pool
  destPool: Pool
  thorname: string
  volatilitySpreadFinal: string
  volatilitySpreadStreamingFinal: string
  affiliateFeeBasis: string
  streamingInterval: number
  streamingQuantity: number
}

interface CalcSwapResponse {
  // canBePartial: boolean
  fromNativeAmount: string
  fromExchangeAmount: string
  maxFulfillmentSeconds?: number
  toNativeAmount: string
  toExchangeAmount: string
  thorAddress?: string
  router?: string
  memo: string
  recommendedGasRate?: string
  gasRateUnits?: string
}

interface ThorchainOpts {
  MAINNET_CODE_TRANSCRIPTION: { [cc: string]: string }
  MIDGARD_SERVERS_DEFAULT: string[]
  THORNODE_SERVERS_DEFAULT: string[]
  /**
   * The calling plugin's own exchange-info cache. An entry holds only that
   * plugin's slice of the answer (`swap.plugins[pluginId]`), and its key has
   * no plugin id, so thorchain and mayaprotocol must each pass their own.
   */
  exchangeInfoCache: InfoCache<ExchangeInfo>
  orderUri: string
  swapInfo: EdgeSwapInfo
  thornodesFetchOptions?: Record<string, string>
}

export function makeThorchainBasedPlugin(
  opts: EdgeCorePluginOptions,
  thorchainOpts: ThorchainOpts
): EdgeSwapPlugin {
  const { io, log } = opts
  const { fetchCors = io.fetch } = io
  const { infoServers } = edgeServersOf(opts.initOptions, log)
  const initOptions = asInitOptions(opts.initOptions)
  const { appId, thorname } = initOptions
  let { affiliateFeeBasis = AFFILIATE_FEE_BASIS_DEFAULT } = initOptions

  const {
    MAINNET_CODE_TRANSCRIPTION,
    MIDGARD_SERVERS_DEFAULT,
    THORNODE_SERVERS_DEFAULT,
    exchangeInfoCache,
    orderUri,
    swapInfo,
    thornodesFetchOptions = {}
  } = thorchainOpts

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin,
    isEstimate: boolean
  ): Promise<SwapOrder> => {
    const {
      fromCurrencyCode,
      fromTokenId,
      toCurrencyCode,
      toTokenId,
      nativeAmount,
      fromWallet,
      toWallet,
      quoteFor
    } = request
    // Do not support transfer between same assets
    if (
      fromWallet.currencyInfo.pluginId === toWallet.currencyInfo.pluginId &&
      request.fromTokenId === request.toTokenId
    ) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    let midgardServers: string[] = MIDGARD_SERVERS_DEFAULT
    let thornodeServersWithPath: string[] = THORNODE_SERVERS_DEFAULT
    let likeKindVolatilitySpread: number = LIKE_KIND_VOLATILITY_SPREAD_DEFAULT
    let likeKindVolatilitySpreadStreaming: number = LIKE_KIND_VOLATILITY_SPREAD_STREAMING_DEFAULT
    let volatilitySpread: number = VOLATILITY_SPREAD_DEFAULT
    let volatilitySpreadStreaming: number = VOLATILITY_SPREAD_STREAMING_DEFAULT
    let perAssetSpread: AssetSpread[] = PER_ASSET_SPREAD_DEFAULT
    let perAssetSpreadStreaming: AssetSpread[] = PER_ASSET_SPREAD_DEFAULT
    let streamingInterval: number = STREAMING_INTERVAL_DEFAULT
    let streamingQuantity: number = STREAMING_QUANTITY_DEFAULT

    checkInvalidTokenIds(INVALID_TOKEN_IDS, request, swapInfo)

    // Grab addresses:
    // For Zcash receives, prefer a transparent address as Maya requires
    // t-addresses for inbound/outbound routing.
    const toAddress = await getAddress(
      toWallet,
      toWallet.currencyInfo.pluginId === 'zcash'
        ? 'transparentAddress'
        : undefined
    )

    const fromMainnetCode =
      MAINNET_CODE_TRANSCRIPTION[fromWallet.currencyInfo.pluginId]
    const toMainnetCode =
      MAINNET_CODE_TRANSCRIPTION[toWallet.currencyInfo.pluginId]

    if (fromMainnetCode == null || toMainnetCode == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const cachedInfo = exchangeInfoCache(infoServers, appId)

    const now = Date.now()
    if (
      now - cachedInfo.lastUpdate > EXCHANGE_INFO_UPDATE_FREQ_MS ||
      cachedInfo.info == null
    ) {
      try {
        const exchangeInfoResponse = await promiseWithTimeout(
          fetchInfo(fetchCors, infoServers, `v1/exchangeInfo/${appId}`)
        )

        if (exchangeInfoResponse.ok === true) {
          const exchangeInfoMap = asExchangeInfoMap(
            await exchangeInfoResponse.json()
          )
          cachedInfo.info = asExchangeInfo(
            exchangeInfoMap.swap.plugins[swapInfo.pluginId]
          )
          cachedInfo.lastUpdate = now
        } else {
          // Error is ok. We just use defaults
          log('Error getting info server exchangeInfo. Using defaults...')
        }
      } catch (e: any) {
        log(
          'Error getting info server exchangeInfo. Using defaults...',
          e.message
        )
      }
    }

    if (cachedInfo.info != null) {
      likeKindVolatilitySpread = cachedInfo.info.likeKindVolatilitySpread
      volatilitySpread = cachedInfo.info.volatilitySpread
      likeKindVolatilitySpreadStreaming =
        cachedInfo.info.likeKindVolatilitySpreadStreaming ??
        likeKindVolatilitySpreadStreaming
      volatilitySpreadStreaming =
        cachedInfo.info.volatilitySpreadStreaming ?? volatilitySpreadStreaming
      midgardServers = cachedInfo.info.midgardServers
      thornodeServersWithPath =
        cachedInfo.info.thornodeServersWithPath ?? thornodeServersWithPath
      perAssetSpread = cachedInfo.info.perAssetSpread
      perAssetSpreadStreaming =
        cachedInfo.info.perAssetSpreadStreaming ?? perAssetSpreadStreaming
      affiliateFeeBasis = cachedInfo.info.affiliateFeeBasis ?? affiliateFeeBasis
      streamingInterval = cachedInfo.info.streamingInterval ?? streamingInterval
      streamingQuantity = cachedInfo.info.streamingQuantity ?? streamingQuantity
    }

    const volatilitySpreadFinal = isEstimate
      ? '0'
      : getVolatilitySpread({
          fromPluginId: fromWallet.currencyInfo.pluginId,
          fromTokenId,
          fromCurrencyCode,
          toPluginId: toWallet.currencyInfo.pluginId,
          toTokenId,
          toCurrencyCode,
          likeKindVolatilitySpread,
          volatilitySpread,
          perAssetSpread
        })

    const volatilitySpreadStreamingFinal = isEstimate
      ? '0'
      : getVolatilitySpread({
          fromPluginId: fromWallet.currencyInfo.pluginId,
          fromTokenId,
          fromCurrencyCode,
          toPluginId: toWallet.currencyInfo.pluginId,
          toTokenId,
          toCurrencyCode,
          likeKindVolatilitySpread: likeKindVolatilitySpreadStreaming,
          volatilitySpread: volatilitySpreadStreaming,
          perAssetSpread: perAssetSpreadStreaming
        })

    log(`volatilitySpreadFinal: ${volatilitySpreadFinal.toString()}`)
    log(
      `volatilitySpreadStreamingFinal: ${volatilitySpreadStreamingFinal.toString()}`
    )

    // Fetch `inbound_addresses` for dust thresholds and shielded memo config
    // Node amounts, keyed by the node's chain code (GAIA, not ATOM):
    const dustThresholds: Record<string, string> = {}
    const shieldedMemoUnifiedAddressByChain: Record<string, string> = {}
    try {
      const inboundJson = await fetchNodeJson(
        fetchCors,
        thornodeServersWithPath,
        'inbound_addresses',
        thornodesFetchOptions
      )
      for (const inbound of cleanEntries(inboundJson, asInboundAddress, log)) {
        dustThresholds[inbound.chain] = inbound.dust_threshold
        if (inbound.shielded_memo_config?.enabled === true) {
          const ua = inbound.shielded_memo_config.unified_address
          if (ua != null && ua !== '') {
            shieldedMemoUnifiedAddressByChain[inbound.chain] = ua
          }
        }
      }
    } catch (error: unknown) {
      // Most swaps can go on without this:
      log.warn('Error fetching inbound_addresses:', String(error))
    }

    /** The chain's dust threshold in the native units of its wallet. */
    const getChainDust = (
      chainCode: string,
      wallet: EdgeCurrencyWallet
    ): string | undefined => {
      const dust = dustThresholds[chainCode]
      if (dust == null) return
      const nativeDust = denominationToNative(
        wallet,
        div18(dust, getNodeLimitUnits(swapInfo, wallet, null)),
        null
      )
      return ceil(nativeDust, 0)
    }

    // Get current pool
    const poolJson = await fetchNodeJson(
      fetchCors,
      midgardServers,
      'v2/pools',
      thornodesFetchOptions
    )
    const pools = cleanEntries(poolJson, asPoolEntry, log)
    if (pools.length === 0) {
      throw new Error(`${swapInfo.displayName} returned no pools`)
    }

    // Tokens without a contract, such as those on XRP Ledger, have no pool:
    const getTokenContracts = (): ReturnType<typeof getContractAddresses> => {
      try {
        return getContractAddresses(request)
      } catch (error: unknown) {
        log(String(error))
        throw new SwapCurrencyError(swapInfo, request)
      }
    }
    const { fromContractAddress, toContractAddress } = getTokenContracts()
    const sourcePool = getPool(
      request,
      swapInfo,
      fromMainnetCode,
      fromCurrencyCode,
      fromContractAddress,
      pools
    )
    const [
      fromAsset,
      sourceTokenContractAddressAllCaps
    ] = sourcePool.asset.split('-')
    const sourceTokenContractAddress =
      sourceTokenContractAddressAllCaps != null
        ? sourceTokenContractAddressAllCaps.toLowerCase()
        : undefined
    log(`fromAsset: ${fromAsset}`)

    const destPool = getPool(
      request,
      swapInfo,
      toMainnetCode,
      toCurrencyCode,
      toContractAddress,
      pools
    )

    let calcResponse: CalcSwapResponse
    if (quoteFor === 'from' || quoteFor === 'max') {
      // Enforce dust threshold when sending native mainnet coins.
      if (fromTokenId == null) {
        const chainDust = getChainDust(fromMainnetCode, fromWallet)
        if (chainDust != null && lt(nativeAmount, chainDust)) {
          log(
            `From ${fromCurrencyCode} below dust threshold (${nativeAmount} < ${chainDust})`
          )
          throw new SwapBelowLimitError(swapInfo, undefined, 'from')
        }
      }

      calcResponse = await calcSwapFrom({
        swapInfo,
        log,
        fetch: fetchCors,
        thornodes: thornodeServersWithPath,
        thornodesFetchOptions,
        fromWallet,
        fromCurrencyCode,
        fromTokenId,
        toWallet,
        toCurrencyCode,
        toTokenId,
        toAddress,
        isEstimate,
        nativeAmount,
        quoteFor,
        sourcePool,
        destPool,
        thorname,
        volatilitySpreadFinal,
        volatilitySpreadStreamingFinal,
        affiliateFeeBasis,
        streamingInterval,
        streamingQuantity
      })

      // Check dust thresholds once more to account for the quote that includes
      // whatever slippage. We don't know what the limit should be in this case.
      if (toTokenId == null) {
        const chainDust = getChainDust(toMainnetCode, toWallet)
        if (chainDust != null && lt(calcResponse.toNativeAmount, chainDust)) {
          log(
            `Calculated quote to ${toCurrencyCode} below dust threshold (${calcResponse.toNativeAmount} < ${chainDust})`
          )
          throw new SwapBelowLimitError(swapInfo, undefined, 'from')
        }
      }
    } else {
      // Enforce dust threshold when receiving native mainnet coins.
      if (toTokenId == null) {
        const chainDust = getChainDust(toMainnetCode, toWallet)
        if (chainDust != null && lt(nativeAmount, chainDust)) {
          log(
            `To ${toCurrencyCode} below dust threshold (${nativeAmount} < ${chainDust})`
          )
          throw new SwapBelowLimitError(swapInfo, undefined, 'to')
        }
      }

      calcResponse = await calcSwapTo({
        swapInfo,
        log,
        fetch: fetchCors,
        thornodes: thornodeServersWithPath,
        thornodesFetchOptions,
        fromWallet,
        fromCurrencyCode,
        fromTokenId,
        toWallet,
        toCurrencyCode,
        toTokenId,
        toAddress,
        isEstimate,
        nativeAmount,
        quoteFor,
        sourcePool,
        destPool,
        thorname,
        volatilitySpreadFinal,
        volatilitySpreadStreamingFinal,
        affiliateFeeBasis,
        streamingInterval,
        streamingQuantity
      })

      // Check dust thresholds once more to account for the quote that includes
      // whatever slippage. We don't know what the limit should be in this case.
      if (fromTokenId == null) {
        const chainDust = getChainDust(fromMainnetCode, fromWallet)
        if (chainDust != null && lt(calcResponse.fromNativeAmount, chainDust)) {
          log(
            `Calculated quote from ${fromCurrencyCode} below dust threshold (${calcResponse.fromNativeAmount} < ${chainDust})`
          )
          throw new SwapBelowLimitError(swapInfo, undefined, 'to')
        }
      }
    }
    const {
      // canBePartial,
      fromNativeAmount,
      maxFulfillmentSeconds,
      toNativeAmount,
      router,
      thorAddress,
      recommendedGasRate,
      gasRateUnits
    } = calcResponse
    let { memo } = calcResponse

    let publicAddress = thorAddress
    const preTxs: EdgeTransaction[] = []
    let memoType: EdgeMemo['type']

    const savedAction: EdgeTxActionSwap = {
      actionType: 'swap',
      swapInfo,
      orderUri,
      isEstimate,
      toAsset: {
        pluginId: toWallet.currencyInfo.pluginId,
        tokenId: toTokenId,
        nativeAmount: toNativeAmount
      },
      fromAsset: {
        pluginId: fromWallet.currencyInfo.pluginId,
        tokenId: fromTokenId,
        nativeAmount: fromNativeAmount
      },
      payoutAddress: toAddress,
      payoutWalletId: toWallet.id
    }

    // ZIP-321 URI for ZEC transactions (populated in UTXO path if applicable)
    let zip321Uri: string | undefined

    if (CHAIN_TYPE_MAP[fromMainnetCode] === 'evm') {
      if (router == null)
        throw new Error(`Missing router address for ${fromMainnetCode}`)
      if (thorAddress == null) {
        throw new Error('Invalid vault address')
      }

      memoType = 'hex'
      let assetAddress = '0x0000000000000000000000000000000000000000' // mainnet
      publicAddress = router

      if (fromTokenId != null) {
        if (sourceTokenContractAddress == null)
          throw new Error(
            `Missing sourceTokenContractAddress for ${fromMainnetCode}`
          )
        assetAddress = sourceTokenContractAddress

        const approvalTxs = await createEvmApprovalEdgeTransactions({
          request,
          approvalAmount: nativeAmount,
          tokenContractAddress: sourceTokenContractAddress,
          recipientAddress: router,
          networkFeeOption: 'high'
        })
        preTxs.push(...approvalTxs)
      }

      // Need to use ethers.js to craft a proper tx that calls Thorchain contract, then extract the data payload
      memo = await getDepositWithExpiryData({
        assetAddress,
        amountToSwapWei: Number(fromNativeAmount),
        contractAddress: router,
        vaultAddress: thorAddress,
        memo
      })
      memo = memo.replace(/^0x/, '')
    } else if (isProviderNativeDeposit(swapInfo, fromWallet)) {
      const chainPrefix =
        fromWallet.currencyInfo.pluginId === 'thorchainrune' ? 'THOR' : 'MAYA'
      const makeTxParams: MakeTxParams = {
        type: 'MakeTxDeposit',
        assets: [
          {
            amount: fromNativeAmount,
            asset: `${chainPrefix}.${fromCurrencyCode}`,
            // The deposit amount is in the source asset's native precision, so
            // tag it with that asset's multiplier. For RUNE this equals
            // THOR_LIMIT_UNITS (1e8); CACAO needs its own 1e10 multiplier.
            decimals: getTokenMultiplier(fromWallet, fromTokenId)
          }
        ],
        memo,
        assetAction: { assetActionType: 'swap' },
        savedAction
      }

      // If this is a max quote. Call getMaxTx and modify the request
      if (quoteFor === 'max') {
        if (fromTokenId != null) {
          throw new Error(
            'fetchSwapQuoteInner max quote only for RUNE or CACAO'
          )
        }
        const maxNativeAmount = await fromWallet.otherMethods.getMaxTx(
          makeTxParams
        )
        return await fetchSwapQuoteInner(
          {
            ...request,
            nativeAmount: maxNativeAmount,
            quoteFor: 'from'
          },
          isEstimate
        )
      }

      return {
        canBePartial: false, // Partial quotes are disabled for now
        maxFulfillmentSeconds,
        request,
        makeTxParams,
        swapInfo,
        fromNativeAmount,
        expirationDate: new Date(Date.now() + EXPIRATION_MS)
      }
    } else if (fromWallet.currencyInfo.pluginId === 'zcash') {
      // Handle ZEC swaps separately from UTXO chains.
      // Build a ZIP-321 URI to satisfy Maya's requirements.
      memoType = 'text'

      if (fromTokenId != null) {
        // Cannot yet do tokens on ZEC
        throw new SwapCurrencyError(swapInfo, request)
      }

      if (thorAddress == null) {
        throw new Error('Invalid vault address')
      }

      // Inbound address must be transparent (t-address)
      if (!(thorAddress.startsWith('t1') || thorAddress.startsWith('t3'))) {
        throw new SwapCurrencyError(swapInfo, request)
      }

      // Shielded memo recipient must be available from inbound_addresses
      const memoRecipient = shieldedMemoUnifiedAddressByChain[fromCurrencyCode]
      if (dustThresholds[fromCurrencyCode] == null) {
        // The entry is missing or unreadable, which says nothing about support:
        throw new Error(
          `${swapInfo.displayName} returned no ${fromCurrencyCode} vault`
        )
      }
      if (memoRecipient == null || memoRecipient === '') {
        throw new SwapCurrencyError(swapInfo, request)
      }

      // Convert native to a decimal string per ZIP-321 spec
      const amountZec = await fromWallet.nativeToDenomination(
        fromNativeAmount,
        fromCurrencyCode
      )

      // Debug logging for Maya ZEC ZIP-321 construction
      log(
        '[MAYA ZEC] zip321 components ' +
          JSON.stringify({
            chain: fromCurrencyCode,
            inbound_address: thorAddress,
            memo_ascii: memo,
            memo_recipient: memoRecipient,
            amount_native: fromNativeAmount,
            amount_decimal: amountZec
          })
      )

      // Encode memo per ZIP-321 as base64url (unpadded).
      const memoBase64Url = base64urlnopad.encode(utf8.decode(memo))

      // ZIP-321 requires grouping parameters by payment using paramindex.
      // Payment 0 (unindexed): transparent vault recipient & swap amount.
      // Payment 1 (indexed .1): shielded memo recipient with zero amount.
      zip321Uri =
        `zcash:?address=${encodeURIComponent(thorAddress)}` + // output 1: transparent vault
        `&amount=${encodeURIComponent(amountZec)}` +
        `&address.1=${encodeURIComponent(memoRecipient)}` + // output 2: shielded memo note
        `&amount.1=0` +
        `&memo.1=${memoBase64Url}`

      // Clear memo since it's already embedded in zip321Uri
      memo = ''

      // Set publicAddress for spendTargets
      publicAddress = thorAddress
    } else {
      // For UTXO chains and bank sends to the provider's inbound address
      // (e.g. RUNE swapped through Maya), we send the memo as text which gets
      // encoded by the plugins
      memoType = 'text'

      if (fromTokenId != null) {
        // Cannot yet do tokens on utxo chains
        throw new SwapCurrencyError(swapInfo, request)
      }
    }

    if (publicAddress == null) {
      throw new Error('Invalid publicAddress')
    }

    const spendInfo: EdgeSpendInfo = {
      tokenId: request.fromTokenId,
      memos: [
        {
          type: memoType,
          value: memo
        }
      ],
      spendTargets: [
        {
          // The amount spent from the wallet, always denominated in the
          // from-asset. For EVM token swaps this is the token amount even though
          // the router contract call sends zero parent-currency value (the
          // currency engine forces value to 0 for token contract calls). Using
          // the token amount here keeps the pending transaction metadata
          // (amount, fiat, percent) correct instead of showing 0.
          nativeAmount: fromNativeAmount,
          publicAddress
        }
      ],
      networkFeeOption: 'high',
      assetAction: { assetActionType: 'swap' },
      savedAction,
      otherParams: {
        outputSort: 'targets',
        // Pass ZIP-321 if present for ZEC:
        zip321Uri
      }
    }

    // Apply recommended gas rate if available
    if (recommendedGasRate == null) {
      log.warn(
        `Recommended gas rate not available for ${fromWallet.currencyInfo.pluginId}`
      )
    } else {
      let customNetworkFee: JsonObject | undefined

      // Convert gas rate based on plugin and units
      const pluginId = fromWallet.currencyInfo.pluginId
      switch (pluginId) {
        case 'bitcoin':
        case 'bitcoincash':
        case 'litecoin':
        case 'dogecoin':
        case 'dash':
          if (gasRateUnits === 'satsperbyte') {
            customNetworkFee = { satPerByte: recommendedGasRate }
          }
          break
        // The recommendation for EVM is bad
        // case 'arbitrum':
        // case 'avalanche':
        // case 'base':
        // case 'binancesmartchain':
        // case 'ethereum':
        default:
          log.warn(`Gas rate units not available for ${pluginId}`)
      }

      if (customNetworkFee != null) {
        log(
          `Using recommended network fee: ${JSON.stringify(customNetworkFee)}`
        )
        spendInfo.networkFeeOption = 'custom'
        spendInfo.customNetworkFee = {
          ...spendInfo.customNetworkFee,
          ...customNetworkFee
        }
      }
    }

    if (CHAIN_TYPE_MAP[fromMainnetCode] === 'evm') {
      if (fromTokenId == null) {
        // For mainnet coins of EVM chains, use gasLimit override since makeSpend doesn't
        // know how to estimate an ETH spend with extra data
        const gasLimit = getGasLimit(fromMainnetCode, fromTokenId)
        if (gasLimit != null) {
          spendInfo.networkFeeOption = 'custom'
          spendInfo.customNetworkFee = {
            ...spendInfo.customNetworkFee,
            gasLimit
          }
        }
      }
    }

    return {
      canBePartial: false, // Partial quotes are disabled for now
      maxFulfillmentSeconds,
      request,
      spendInfo,
      swapInfo,
      fromNativeAmount,
      expirationDate: new Date(Date.now() + EXPIRATION_MS),
      preTxs
    }
  }

  const out: EdgeSwapPlugin = {
    swapInfo,

    async fetchSwapQuote(req: EdgeSwapRequest): Promise<EdgeSwapQuote> {
      const request = convertRequest(req)
      const { quoteFor, fromWallet } = request

      let swapOrder
      if (
        quoteFor === 'max' &&
        isProviderNativeDeposit(swapInfo, fromWallet) &&
        request.fromTokenId == null
      ) {
        // fetchSwapQuoteInner has unique logic to handle 'max' quotes but
        // only for the provider's own deposit path (RUNE via THORChain,
        // CACAO via Maya)
        swapOrder = await fetchSwapQuoteInner(request, true)
      } else {
        const newRequest = await getMaxSwappable(
          fetchSwapQuoteInner,
          request,
          true
        )
        swapOrder = await fetchSwapQuoteInner(newRequest, true)
      }

      return await makeSwapPluginQuote(swapOrder)
    }
  }
  return out
}

/**
 * Each provider's own base asset. A provider prices every pool in this asset,
 * so it never lists a pool for the asset itself.
 */
const PROVIDER_BASE_ASSET: { [swapPluginId: string]: string } = {
  thorchain: 'THOR.RUNE',
  mayaprotocol: 'MAYA.CACAO'
}

/** These chains' own tokens have pool names with no contract, like THOR.TCY. */
const UNSUFFIXED_TOKEN_CHAINS = ['MAYA', 'THOR']

/**
 * Create a fake pool for a provider's own base asset, which has no pool of its
 * own. Its price in itself is 1; the BTC pool supplies the USD price.
 */
const createNativePool = (
  request: EdgeSwapRequestPlugin,
  swapInfo: EdgeSwapInfo,
  asset: string,
  pools: PoolEntry[]
): Pool => {
  const btcPool = pools.find(pool => pool.asset === 'BTC.BTC')
  if (btcPool == null) {
    throw new SwapCurrencyError(swapInfo, request)
  }
  const { assetPrice, assetPriceUSD } = readPool(btcPool)
  return {
    asset,
    assetPrice: '1',
    assetPriceUSD: div18(assetPriceUSD, assetPrice)
  }
}

/** An unreadable pool is a server fault, not an unsupported asset. */
const readPool = (pool: PoolEntry): Pool => {
  try {
    return asPool(pool)
  } catch (error: unknown) {
    throw new Error(`Unreadable pool ${pool.asset}: ${String(error)}`)
  }
}

export const getPool = (
  request: EdgeSwapRequestPlugin,
  swapInfo: EdgeSwapInfo,
  mainnetCode: string,
  tokenCode: string,
  /** Undefined for a chain's main asset. */
  contractAddress: string | undefined,
  pools: PoolEntry[]
): Pool => {
  const wantedAsset = `${mainnetCode}.${tokenCode}`
  const isUnsuffixed =
    contractAddress == null || UNSUFFIXED_TOKEN_CHAINS.includes(mainnetCode)

  // A custom token can use any code, so the contract has to match too:
  const pool = pools.find(pool => {
    const [asset, poolContract] = pool.asset.split('-')
    if (asset !== wantedAsset) return false
    if (poolContract == null) return isUnsuffixed
    return poolContract.toLowerCase() === contractAddress?.toLowerCase()
  })
  if (pool != null) return readPool(pool)

  // Only the provider's OWN base asset is missing a pool. Another protocol's
  // base asset is an ordinary bridged asset here, with a real pool: Maya lists
  // THOR.RUNE, and pricing it as a base asset (1 CACAO per RUNE instead of the
  // pool's rate) skewed 'to' quotes by the whole RUNE/CACAO ratio.
  if (PROVIDER_BASE_ASSET[swapInfo.pluginId] === wantedAsset) {
    return createNativePool(request, swapInfo, wantedAsset, pools)
  }

  throw new SwapCurrencyError(swapInfo, request)
}

const calcSwapFrom = async ({
  swapInfo,
  log,
  fetch,
  thornodes,
  thornodesFetchOptions,
  fromWallet,
  fromCurrencyCode,
  fromTokenId,
  toWallet,
  toCurrencyCode,
  toTokenId,
  toAddress,
  isEstimate,
  nativeAmount,
  quoteFor,
  sourcePool,
  destPool,
  thorname,
  volatilitySpreadFinal,
  volatilitySpreadStreamingFinal,
  affiliateFeeBasis,
  streamingInterval,
  streamingQuantity
}: CalcSwapParams): Promise<CalcSwapResponse> => {
  // Max quotes start by probing the rate with a small fixed amount that must
  // clear the provider's minimum. 10 RUNE works for Thorchain; CACAO is lower
  // value and 10-decimal, so probe with ~1000 CACAO to stay above Maya's min.
  const isNativeDeposit =
    isProviderNativeDeposit(swapInfo, fromWallet) && fromTokenId == null
  const maxSeedAmount =
    fromWallet.currencyInfo.pluginId === 'mayachain'
      ? mul('1000', getTokenMultiplier(fromWallet, fromTokenId))
      : '1000000000'
  const fromNativeAmount =
    quoteFor === 'max' && isNativeDeposit ? maxSeedAmount : nativeAmount

  // Get exchange rate from source to destination asset
  const fromExchangeAmount = nativeToDenomination(
    fromWallet,
    fromNativeAmount,
    fromTokenId
  )

  log(`fromExchangeAmount: ${fromExchangeAmount}`)

  const fromLimitUnits = getNodeLimitUnits(swapInfo, fromWallet, fromTokenId)
  const toLimitUnits = getNodeLimitUnits(swapInfo, toWallet, toTokenId)

  const fromThorAmountDecimal = mul(fromExchangeAmount, fromLimitUnits)
  const fromThorAmount = round(fromThorAmountDecimal, 0)

  const noStreamParams = {
    amount: fromThorAmount,
    from_asset: sourcePool.asset,
    to_asset: destPool.asset,
    destination: toAddress,
    affiliate: thorname,
    affiliate_bps: affiliateFeeBasis,
    streaming_interval: STREAMING_INTERVAL_NOSTREAM,
    streaming_quantity: STREAMING_QUANTITY_NOSTREAM
  }

  const streamParams = {
    ...noStreamParams,
    streaming_interval: streamingInterval,
    streaming_quantity: streamingQuantity
  }
  const bestQuote = await getBestQuote(
    swapInfo,
    [noStreamParams, streamParams],
    fetch,
    thornodes,
    thornodesFetchOptions,
    log,
    'from'
  )

  const {
    inbound_address: thorAddress,
    memo: preMemo,
    router,
    streaming_swap_blocks: streamingSwapBlocks,
    total_swap_seconds: maxFulfillmentSeconds
  } = bestQuote
  const toThorAmount = getExpectedAmount(bestQuote)

  const canBePartial = !isEstimate || streamingSwapBlocks > 1

  let toThorAmountWithSpread: string
  if (canBePartial) {
    log(`volatilitySpreadStreamingFinal: ${volatilitySpreadStreamingFinal}`)
    toThorAmountWithSpread = round(
      mul(sub('1', volatilitySpreadStreamingFinal), toThorAmount),
      0
    )
  } else {
    log(`volatilitySpreadFinal: ${volatilitySpreadFinal}`)
    toThorAmountWithSpread = round(
      mul(sub('1', volatilitySpreadFinal), toThorAmount),
      0
    )
  }

  log(`toThorAmountWithSpread = limit: ${toThorAmountWithSpread}`)

  const toExchangeAmount = div18(toThorAmountWithSpread, toLimitUnits)
  log(`toExchangeAmount: ${toExchangeAmount}`)

  const toNativeAmountFloat = denominationToNative(
    toWallet,
    toExchangeAmount,
    toTokenId
  )
  // Never promise more than the node will pay:
  const toNativeAmount = floor(toNativeAmountFloat, 0)
  log(`toNativeAmount: ${toNativeAmount}`)

  const memo = isEstimate
    ? preMemo
    : preMemo.replace(':0/', `:${toThorAmountWithSpread}/`)

  log(
    `recommendedGasRate: ${
      bestQuote.recommended_gas_rate ?? 'not provided'
    }, gasRateUnits: ${bestQuote.gas_rate_units ?? 'not provided'}`
  )

  return {
    // canBePartial,
    fromNativeAmount,
    fromExchangeAmount,
    maxFulfillmentSeconds,
    toNativeAmount,
    toExchangeAmount,
    memo,
    router,
    thorAddress,
    recommendedGasRate: bestQuote.recommended_gas_rate,
    gasRateUnits: bestQuote.gas_rate_units
  }
}

const calcSwapTo = async ({
  swapInfo,
  log,
  fetch,
  thornodes,
  thornodesFetchOptions,
  fromWallet,
  fromCurrencyCode,
  fromTokenId,
  toWallet,
  toCurrencyCode,
  toTokenId,
  toAddress,
  nativeAmount,
  isEstimate,
  sourcePool,
  destPool,
  thorname,
  volatilitySpreadFinal,
  volatilitySpreadStreamingFinal,
  affiliateFeeBasis,
  streamingInterval,
  streamingQuantity
}: CalcSwapParams): Promise<CalcSwapResponse> => {
  const toNativeAmount = nativeAmount

  // Get exchange rate from source to destination asset
  const toExchangeAmount = nativeToDenomination(
    toWallet,
    nativeAmount,
    toTokenId
  )

  const fromLimitUnits = getNodeLimitUnits(swapInfo, fromWallet, fromTokenId)
  const toLimitUnits = getNodeLimitUnits(swapInfo, toWallet, toTokenId)

  const requestedToThorAmount = mul(toExchangeAmount, toLimitUnits)

  log(`toExchangeAmount: ${toExchangeAmount}`)

  // Convert to a 'from' amount using pool rates
  const sourcePrice = sourcePool.assetPrice
  const destPrice = destPool.assetPrice

  const requestedFromExchangeAmount = mul(
    toExchangeAmount,
    div18(destPrice, sourcePrice)
  )

  const requestedFromThorAmount = round(
    mul(requestedFromExchangeAmount, fromLimitUnits),
    0
  )

  const noStreamParams = {
    amount: requestedFromThorAmount,
    from_asset: sourcePool.asset,
    to_asset: destPool.asset,
    destination: toAddress,
    affiliate: thorname,
    affiliate_bps: affiliateFeeBasis,
    streaming_interval: STREAMING_INTERVAL_NOSTREAM,
    streaming_quantity: STREAMING_QUANTITY_NOSTREAM
  }
  const streamParams = {
    ...noStreamParams,
    streaming_interval: streamingInterval,
    streaming_quantity: streamingQuantity
  }

  const bestQuote = await getBestQuote(
    swapInfo,
    [noStreamParams, streamParams],
    fetch,
    thornodes,
    thornodesFetchOptions,
    log,
    'to'
  )

  const {
    inbound_address: thorAddress,
    memo: preMemo,
    router,
    streaming_swap_blocks: streamingSwapBlocks,
    total_swap_seconds: maxFulfillmentSeconds
  } = bestQuote

  const toThorAmount = getExpectedAmount(bestQuote)

  // If we get a streaming quote, this should be considered a fully executing
  // transaction since we don't put a slippage limit
  const canBePartial = !isEstimate || streamingSwapBlocks > 1

  // Get the percent drop from the 'to' amount the user wanted compared to the
  // 'to' amount returned by the API. Add that percent to the 'from' amount to
  // estimate how much more the user has to send.
  const feeRatio = div18(requestedToThorAmount, toThorAmount)
  log(`feeRatio: ${feeRatio}`)

  const fromThorAmount = mul(requestedFromThorAmount, feeRatio)

  let fromThorAmountWithSpread: string
  if (canBePartial) {
    log(`volatilitySpreadStreamingFinal: ${volatilitySpreadStreamingFinal}`)
    fromThorAmountWithSpread = round(
      mul(add('1', volatilitySpreadStreamingFinal), fromThorAmount),
      0
    )
  } else {
    log(`volatilitySpreadFinal: ${volatilitySpreadFinal}`)
    fromThorAmountWithSpread = round(
      mul(add('1', volatilitySpreadFinal), fromThorAmount),
      0
    )
  }

  log(`fromThorAmountWithSpread = limit: ${fromThorAmountWithSpread}`)

  const fromExchangeAmount = div18(fromThorAmountWithSpread, fromLimitUnits)
  log(`fromExchangeAmount: ${fromExchangeAmount}`)

  const fromNativeAmountFloat = denominationToNative(
    fromWallet,
    fromExchangeAmount,
    fromTokenId
  )
  const fromNativeAmount = round(fromNativeAmountFloat, 0)
  log(`fromNativeAmount: ${fromNativeAmount}`)

  const memo = isEstimate
    ? preMemo
    : preMemo.replace(':0/', `:${requestedToThorAmount}/`)

  log(
    `recommendedGasRate: ${
      bestQuote.recommended_gas_rate ?? 'not provided'
    }, gasRateUnits: ${bestQuote.gas_rate_units ?? 'not provided'}`
  )

  return {
    // canBePartial,
    fromNativeAmount,
    fromExchangeAmount,
    toNativeAmount,
    toExchangeAmount,
    maxFulfillmentSeconds,
    memo,
    router,
    thorAddress,
    recommendedGasRate: bestQuote.recommended_gas_rate,
    gasRateUnits: bestQuote.gas_rate_units
  }
}

export const getBestQuote = async (
  swapInfo: EdgeSwapInfo,
  params: QueryParams[],
  fetch: EdgeFetchFunction,
  thornodes: string[],
  thornodesFetchOptions: EdgeFetchOptions,
  log: EdgeLog,
  direction: 'from' | 'to'
): Promise<QuoteSwap> => {
  const ask = async (queryParams: QueryParams): Promise<NodeReply> =>
    await askNode(queryParams, fetch, thornodes, thornodesFetchOptions)

  let bestQuote: QuoteSwap | undefined
  const errorTexts: string[] = []
  let noPayoutParams: QueryParams | undefined
  const replies = await Promise.all(params.map(ask))
  for (const [i, reply] of replies.entries()) {
    if (reply.quote == null) {
      const { errorText } = reply
      log(`Quote request ${i + 1} failed: ${errorText}`)
      if (!errorTexts.includes(errorText)) errorTexts.push(errorText)
      if (includesAny(errorText, NO_PAYOUT_ERRORS)) noPayoutParams = params[i]
      continue
    }
    if (
      bestQuote == null ||
      gt(getExpectedAmount(reply.quote), getExpectedAmount(bestQuote))
    ) {
      bestQuote = reply.quote
    }
  }
  if (bestQuote != null) return bestQuote

  // The minimum the nodes recommend tends to be higher than the true one, so
  // these errors name no amount:
  if (errorTexts.some(text => includesAny(text, FIXED_MINIMUM_ERRORS))) {
    throw new SwapBelowLimitError(swapInfo, undefined, direction)
  }
  if (noPayoutParams != null) {
    const probeError = await probeLargerAmounts(noPayoutParams, ask, log)
    if (probeError == null) {
      throw new SwapBelowLimitError(swapInfo, undefined, direction)
    }
    errorTexts.push(probeError)
  }
  throw new Error(`Could not get quote: ${errorTexts.join(', ')}`)
}

/**
 * Only a pool that quotes a larger amount has a minimum. Returns undefined if
 * this one does, or the reason it does not.
 */
const probeLargerAmounts = async (
  params: QueryParams,
  ask: (params: QueryParams) => Promise<NodeReply>,
  log: EdgeLog
): Promise<string | undefined> => {
  // Growing from 0 would never leave it:
  let amount = max(String(params.amount), '1')
  for (let i = 0; i < MAX_MIN_AMOUNT_PROBES; ++i) {
    amount = mul(amount, '10')
    const { errorText } = await ask({ ...params, amount })
    if (errorText == null) return
    if (isBelowMinimumError(errorText)) continue
    if (errorText.includes('trading is halted')) return errorText

    // This says nothing about the pool, so the first reply stands:
    log.warn(`Quote probe ${i + 1} failed: ${errorText}`)
    return
  }
  return `no quote after ${MAX_MIN_AMOUNT_PROBES} larger amounts`
}

/**
 * The nodes' replies to an amount under a fixed minimum. Every THORNode quote
 * error has the same code, so only the text tells them apart.
 */
const FIXED_MINIMUM_ERRORS = [
  'amount less than dust threshold',
  'amount less than min swap amount'
]

/**
 * The nodes' replies to an amount that is too small to pay out. A pool that
 * cannot swap any amount gives these too.
 */
const NO_PAYOUT_ERRORS = [
  'not enough asset to pay for fees',
  'swap too small',
  'zero emit asset'
]

const includesAny = (errorText: string, texts: string[]): boolean =>
  texts.some(text => errorText.includes(text))

export const isBelowMinimumError = (errorText: string): boolean =>
  includesAny(errorText, [...FIXED_MINIMUM_ERRORS, ...NO_PAYOUT_ERRORS])

type NodeReply =
  | { quote: QuoteSwap; errorText?: undefined }
  | { quote?: undefined; errorText: string }

/** Sends one quote request. A failure of any kind returns as `errorText`. */
const askNode = async (
  queryParams: QueryParams,
  fetch: EdgeFetchFunction,
  thornodes: string[],
  thornodesFetchOptions: EdgeFetchOptions
): Promise<NodeReply> => {
  try {
    const json = await fetchNodeJson(
      fetch,
      thornodes,
      `quote/swap?${makeQueryParams({ ...queryParams })}`,
      thornodesFetchOptions
    )
    // Mayanode reports a failed quote as HTTP 200 with an `error` field,
    // while Thornode uses an HTTP error status:
    const errorText = asQuoteErrorBody(json)?.error
    if (errorText != null) return { errorText }
    return { quote: asQuoteSwap(json) }
  } catch (error: unknown) {
    return { errorText: String(error) }
  }
}

/**
 * Fetches and reads one reply. The timeout covers the body too, since a single
 * server could otherwise keep the quote waiting forever.
 */
const fetchNodeJson = async (
  fetch: EdgeFetchFunction,
  servers: string[],
  path: string,
  options: EdgeFetchOptions
): Promise<unknown> => {
  const fetchJson = async (): Promise<unknown> => {
    const response = await fetchWaterfall(fetch, servers, path, options)
    if (response.ok) return await response.json()
    throw new Error(`HTTP ${response.status}: ${await response.text()}`)
  }
  try {
    return await promiseWithTimeout(fetchJson(), NODE_TIMEOUT_MS)
  } catch (error: unknown) {
    const [endpoint] = path.split('?')
    throw new Error(`${endpoint} failed: ${String(error)}`)
  }
}

export const getGasLimit = (
  chain: string,
  tokenId: string | null
): string | undefined => {
  if (CHAIN_TYPE_MAP[chain] === 'evm') {
    if (tokenId == null) {
      return EVM_SEND_GAS
    } else {
      return EVM_TOKEN_SEND_GAS
    }
  }
}

export const getVolatilitySpread = ({
  fromPluginId,
  fromTokenId,
  fromCurrencyCode,
  toPluginId,
  toTokenId,
  toCurrencyCode,
  likeKindVolatilitySpread,
  volatilitySpread,
  perAssetSpread
}: {
  fromPluginId: string
  fromTokenId: string | null
  fromCurrencyCode: string
  toPluginId: string
  toTokenId: string | null
  toCurrencyCode: string
  likeKindVolatilitySpread: number
  volatilitySpread: number
  perAssetSpread: AssetSpread[]
}): string => {
  let volatilitySpreadFinal: number | undefined

  for (const spread of perAssetSpread) {
    const {
      sourcePluginId,
      sourceTokenId,
      sourceCurrencyCode,
      destPluginId,
      destTokenId,
      destCurrencyCode,
      volatilitySpread
    } = spread
    if (sourcePluginId != null && sourcePluginId !== fromPluginId) continue
    if (sourceTokenId != null && sourceTokenId !== fromTokenId) continue
    if (sourceCurrencyCode != null && sourceCurrencyCode !== fromCurrencyCode)
      continue
    if (destPluginId != null && destPluginId !== toPluginId) continue
    if (destTokenId != null && destTokenId !== toTokenId) continue
    if (destCurrencyCode != null && destCurrencyCode !== toCurrencyCode)
      continue
    volatilitySpreadFinal = volatilitySpread
    break
  }

  if (volatilitySpreadFinal == null) {
    const likeKind = isLikeKind(fromCurrencyCode, toCurrencyCode)

    volatilitySpreadFinal = likeKind
      ? likeKindVolatilitySpread
      : volatilitySpread
  }

  return volatilitySpreadFinal.toString()
}

/**
 * This will return the expected amount out from the quote maintaining backwards
 * compatibility with deprecated `expected_amount_out_streaming` field.
 */
function getExpectedAmount(quote: QuoteSwap): string {
  const amount =
    quote.expected_amount_out ?? quote.expected_amount_out_streaming
  if (amount == null) {
    throw new Error('Missing expected amount out from Thorchain API response')
  }
  return amount
}
