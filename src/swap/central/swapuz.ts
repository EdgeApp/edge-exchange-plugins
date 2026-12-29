import { add, ceil, floor, gt, gte, mul, sub } from 'biggystring'
import {
  asArray,
  asBoolean,
  asDate,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  Cleaner
} from 'cleaners'
import {
  asMaybeSwapAboveLimitError,
  asMaybeSwapBelowLimitError,
  EdgeCorePluginOptions,
  EdgeLog,
  EdgeMemo,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  SwapAboveLimitError,
  SwapBelowLimitError,
  SwapCurrencyError
} from 'edge-core-js/types'

import { swapuz as swapuzMapping } from '../../mappings/swapuz'
import { div18 } from '../../util/biggystringplus'
import {
  AllCodes,
  ChainCodeTickerMap,
  checkInvalidTokenIds,
  checkWhitelistedMainnetCodes,
  CurrencyPluginIdSwapChainCodeMap,
  ensureInFuture,
  getChainAndTokenCodes,
  getMaxSwappable,
  InvalidTokenIds,
  isLikeKind,
  makeSwapPluginQuote,
  mapToRecord,
  SwapOrder,
  toNativeLimit
} from '../../util/swapHelpers'
import {
  convertRequest,
  denominationToNative,
  getAddress,
  memoType,
  nativeToDenomination,
  promiseWithTimeout
} from '../../util/utils'
import { EdgeSwapRequestPlugin, StringMap } from '../types'

const pluginId = 'swapuz'

const swapInfo: EdgeSwapInfo = {
  pluginId,
  isDex: false,
  displayName: 'Swapuz',
  supportEmail: 'support@swapuz.com'
}

const asInitOptions = asObject({
  apiKey: asString
})

const orderUri = 'https://swapuz.com/order/'
const uri = 'https://api.swapuz.com/api/home/v1/'

/** The address type Swapuz can refund to. ZEC is not offered as a payout. */
const addressTypeMap: StringMap = {
  zcash: 'transparentAddress'
}

const INVALID_TOKEN_IDS: InvalidTokenIds = {
  from: {
    ethereum: ['08d967bb0134f2d07f7cfb6e246680c53927dd30' /* MATH */],
    optimism: ['9560e827af36c94d2ac33a39bce1fe78631088db' /* VELO */],
    polygon: [
      '3c499c542cef5e3811e1192ce70d8cc03d5c3359' /* USDC */,
      '2791bca1f2de4661ed88a30c99a7a9449aa84174' /* USDC.e */
    ]
  },
  to: {
    ethereum: ['08d967bb0134f2d07f7cfb6e246680c53927dd30' /* MATH */],
    polygon: [
      '3c499c542cef5e3811e1192ce70d8cc03d5c3359' /* USDC */,
      '2791bca1f2de4661ed88a30c99a7a9449aa84174' /* USDC.e */
    ],
    zcash: [null],
    zksync: 'allCodes'
  }
}

// Network names that don't match parent network currency code
// See https://swapuz.com/ for list of supported currencies
const MAINNET_CODE_TRANSCRIPTION: CurrencyPluginIdSwapChainCodeMap = mapToRecord(
  swapuzMapping
)

/** How long a fetched coin catalog is used before it is fetched again. */
const ASSET_CACHE_MS = 10 * 60 * 1000

/**
 * How long the last good catalog survives failed refreshes. Past this age
 * token quotes stop, because a contract Swapuz has since migrated could
 * still pass against a stale entry.
 */
const MAX_CATALOG_AGE_MS = 60 * 60 * 1000

/** How long a token quote waits for `/coins` before using the last copy. */
const COINS_TIMEOUT_MS = 5000

/** How long the last good catalog is used before a failed refresh is retried. */
const COINS_RETRY_MS = 60 * 1000

/** Bounds on what one log line carries. */
const MAX_LOGGED_REPLY = 200
const MAX_LOGGED_NAMES = 10

/**
 * Build the token map from the Swapuz coin catalog. Swapuz identifies an asset
 * on the wire by ticker and network only, so each (ticker, network) pair is
 * bound to the one contract the catalog names for it. A pair the catalog
 * lists with more than one contract is left out, because the wire codes
 * cannot say which of them Swapuz would credit.
 */
const makeSwapuzTickerMap = (
  coins: SwapuzCoin[],
  log: Pick<EdgeLog, 'warn'>
): ChainCodeTickerMap => {
  const chainCodes = Object.values(MAINNET_CODE_TRANSCRIPTION)

  // network -> ticker -> contracts, keyed so that one EVM contract written in
  // two letter cases counts once. Other chains' addresses are case-sensitive.
  const contracts = new Map<string, Map<string, Map<string, string>>>()
  for (const coin of coins) {
    for (const network of coin.network) {
      const contract = network.smartContract?.trim() ?? ''
      if (contract === '') continue
      if (network.isActive === false) continue
      if (!chainCodes.includes(network.shortName)) continue

      const tickers =
        contracts.get(network.shortName) ??
        new Map<string, Map<string, string>>()
      const tickerContracts =
        tickers.get(coin.shortName) ?? new Map<string, string>()
      const key = /^0x/i.test(contract) ? contract.toLowerCase() : contract
      tickerContracts.set(key, contract)
      tickers.set(coin.shortName, tickerContracts)
      contracts.set(network.shortName, tickers)
    }
  }

  const out: ChainCodeTickerMap = new Map()
  for (const [chainCode, tickers] of contracts) {
    const tokenCodes: Array<{ tokenCode: string; contractAddress: string }> = []
    for (const [tokenCode, tickerContracts] of tickers) {
      if (tickerContracts.size > 1) {
        log.warn(
          `Swapuz: ${tokenCode} on ${chainCode} names ${tickerContracts.size} contracts, skipping`
        )
        continue
      }
      for (const contractAddress of tickerContracts.values()) {
        tokenCodes.push({ tokenCode, contractAddress })
      }
    }
    if (tokenCodes.length > 0) out.set(chainCode, tokenCodes)
  }
  return out
}

/**
 * Swapuz created an order for a different asset, amount or payout address
 * than the one requested. Retrying in another rate mode cannot fix that, so the
 * quote stops here.
 */
class SwapuzOrderMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SwapuzOrderMismatchError'
  }
}

/**
 * Compare addresses the way Swapuz may echo them back: case aside, and with
 * any URI scheme prefix (such as `bitcoincash:`) removed.
 */
const normalizeAddress = (address: string): string =>
  address
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:/, '')

/** True when Swapuz echoed what was sent, case aside, or echoed nothing. */
const echoMatches = (echo: string | undefined, sent: string): boolean =>
  echo == null || echo.toUpperCase() === sent.toUpperCase()

const isLimitError = (error: unknown): boolean =>
  asMaybeSwapAboveLimitError(error) != null ||
  asMaybeSwapBelowLimitError(error) != null

/**
 * Throw the limit error an error reply describes, if it describes one. Swapuz
 * sends status 400 for every refusal and no code that tells them apart, so the
 * message text is the only signal.
 */
const throwLimitError = (
  request: EdgeSwapRequestPlugin,
  text: string
): void => {
  if (/below the possible min amount to exchange/i.test(text)) {
    const min = text.match(/required (\d+(?:\.\d+)?)/)?.[1]
    if (min != null) {
      throw new SwapBelowLimitError(
        swapInfo,
        toNativeLimit(request, min, 'min')
      )
    }
    throw new SwapBelowLimitError(
      swapInfo,
      undefined,
      request.quoteFor === 'to' ? 'to' : 'from'
    )
  }

  // 'create order: BTC -> BCH amount > maxAmount  = 0.00916125 > 0.00916149'
  const max = text.match(
    /amount > maxAmount\s*=\s*[\d.]+\s*>\s*(\d+(?:\.\d+)?)/
  )?.[1]
  if (max != null) {
    throw new SwapAboveLimitError(swapInfo, toNativeLimit(request, max, 'max'))
  }
  if (/above the effective maximum/i.test(text)) {
    throw new SwapAboveLimitError(swapInfo, undefined)
  }
}

export function makeSwapuzPlugin(opts: EdgeCorePluginOptions): EdgeSwapPlugin {
  const { io, log } = opts
  const { fetchCors = io.fetch } = io
  const { apiKey } = asInitOptions(opts.initOptions)

  const headers = {
    'Content-Type': 'application/json',
    'api-key': apiKey
  }

  // Per plugin instance, so a second instance (a test) starts empty.
  let chainCodeTickerMap: ChainCodeTickerMap = new Map()
  let lastUpdated = 0
  let lastFailed = 0

  let refreshing: Promise<void> | undefined
  let lastProblems = ''

  // The same refusal repeats on every quote, so each message is logged once.
  const loggedRejections = new Set<string>()
  const logRejected = (message: string): void => {
    if (loggedRejections.has(message)) return
    loggedRejections.add(message)
    log(message)
  }

  const fetchCatalog = async (): Promise<unknown> => {
    const response = await fetchCors(uri + 'coins', { headers })
    if (!response.ok) {
      const text = await response.text()
      throw new Error(
        `Swapuz coins returned error code ${response.status}: ${text.slice(
          0,
          MAX_LOGGED_REPLY
        )}`
      )
    }
    return await response.json()
  }

  const refreshCatalog = async (): Promise<void> => {
    const started = Date.now()
    const problems: string[] = []
    try {
      // A reply that arrives after the timeout is discarded.
      const json = await promiseWithTimeout(fetchCatalog(), COINS_TIMEOUT_MS)
      const out = parseSwapuzCatalog(json, {
        warn: (message: string) => problems.push(message)
      })

      // Replace the catalog only with one that carries tokens. An outage
      // answering 200 with nothing usable keeps the last good catalog.
      if (out.size > 0) {
        chainCodeTickerMap = out
        lastUpdated = started
      } else {
        lastFailed = Date.now()
        problems.push('Swapuz: coins returned no usable assets')
      }
    } catch (e: unknown) {
      lastFailed = Date.now()
      problems.push(`Swapuz: Error updating supported assets: ${String(e)}`)
    }

    if (Date.now() - lastUpdated > MAX_CATALOG_AGE_MS) {
      chainCodeTickerMap = new Map()
      problems.push('Swapuz: token quotes stopped, no recent supported assets')
    }

    // Log a problem when it starts, changes or clears, not on every refresh.
    const summary = problems.join('\n')
    if (summary === lastProblems) return
    if (summary === '') log('Swapuz: supported assets updated cleanly again')
    else log.warn(summary)
    lastProblems = summary
  }

  /** Overlapping quotes share one refresh, so replies cannot land out of order. */
  async function fetchSupportedAssets(): Promise<void> {
    const now = Date.now()
    if (now - lastUpdated < ASSET_CACHE_MS) return
    if (
      now - lastUpdated < MAX_CATALOG_AGE_MS &&
      now - lastFailed < COINS_RETRY_MS
    ) {
      return
    }
    if (refreshing == null) {
      refreshing = refreshCatalog().finally(() => {
        refreshing = undefined
      })
    }
    await refreshing
  }

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin,
    codes: AllCodes
  ): Promise<SwapOrder> => {
    const { fromWallet, toWallet } = request

    // Grab addresses:
    const [fromAddress, toAddress] = await Promise.all([
      getAddress(fromWallet, addressTypeMap[fromWallet.currencyInfo.pluginId]),
      getAddress(toWallet)
    ])

    const {
      fromCurrencyCode,
      toCurrencyCode,
      fromMainnetCode,
      toMainnetCode
    } = codes

    const getQuote = async (mode: 'fix' | 'float'): Promise<SwapOrder> => {
      const { nativeAmount } = request

      const largeDenomAmount = nativeToDenomination(
        fromWallet,
        nativeAmount,
        request.fromTokenId
      )

      const getRateResponse = await fetchCors(
        uri +
          `rate/?mode=${mode}&amount=${largeDenomAmount}&from=${fromCurrencyCode}&to=${toCurrencyCode}&fromNetwork=${fromMainnetCode}&toNetwork=${toMainnetCode}`,
        { headers }
      )
      if (!getRateResponse.ok) {
        const text = await getRateResponse.text()
        throwLimitError(request, text)
        throw new Error(
          `Swapuz rate returned error code ${getRateResponse.status}: ${text}`
        )
      }

      const getRateJson = asApiResponse(asGetRate)(await getRateResponse.json())

      if (getRateJson.result == null)
        throw new SwapCurrencyError(swapInfo, request)

      const { maxAmount, minAmount } = getRateJson.result

      if (gt(minAmount.toString(), largeDenomAmount)) {
        throw new SwapBelowLimitError(
          swapInfo,
          toNativeLimit(request, minAmount.toString(), 'min')
        )
      }
      if (maxAmount != null && gt(largeDenomAmount, maxAmount.toString())) {
        throw new SwapAboveLimitError(
          swapInfo,
          toNativeLimit(request, maxAmount.toString(), 'max')
        )
      }

      // Create order
      const orderBody = {
        from: fromCurrencyCode,
        fromNetwork: fromMainnetCode,
        to: toCurrencyCode,
        toNetwork: toMainnetCode,
        address: toAddress,
        amount: parseFloat(largeDenomAmount),
        mode,
        addressUserFrom: fromAddress,
        addressRefund: fromAddress
      }

      const createOrderResponse = await fetchCors(uri + 'order', {
        method: 'POST',
        body: JSON.stringify(orderBody),
        headers
      })
      if (!createOrderResponse.ok) {
        const text = await createOrderResponse.text()

        throwLimitError(request, text)
        throw new Error(
          `Swapuz call returned error code ${createOrderResponse.status}\n${text}`
        )
      }

      const createOrderJson = asApiResponse(asCreateOrder)(
        await createOrderResponse.json()
      )

      if (createOrderJson.result == null) {
        throw new SwapCurrencyError(swapInfo, request)
      }

      const {
        addressFrom,
        addressTo,
        addressFromNetwork,
        addressToNetwork,
        amount,
        finishPayment,
        from,
        to,
        amountResult,
        uid,
        memoFrom
      } = createOrderJson.result

      // The order must be for the assets, amount and payout address requested. A
      // reply without the echo fields is still accepted.
      if (!echoMatches(from?.shortName, fromCurrencyCode)) {
        throw new SwapuzOrderMismatchError(
          `Swapuz order ${uid} is from ${String(
            from?.shortName
          )}, not ${fromCurrencyCode}`
        )
      }
      if (!echoMatches(to?.shortName, toCurrencyCode)) {
        throw new SwapuzOrderMismatchError(
          `Swapuz order ${uid} is to ${String(
            to?.shortName
          )}, not ${toCurrencyCode}`
        )
      }
      if (normalizeAddress(addressTo) !== normalizeAddress(toAddress)) {
        throw new SwapuzOrderMismatchError(
          `Swapuz order ${uid} pays out to a different address`
        )
      }
      // Swapuz echoes the deposit amount exactly as sent.
      if (amount !== orderBody.amount) {
        throw new SwapuzOrderMismatchError(
          `Swapuz order ${uid} is for ${amount} ${fromCurrencyCode}, not ${orderBody.amount}`
        )
      }
      if (from == null || to == null) {
        log.warn(`Swapuz: order ${uid} did not echo its assets`)
      }

      // Network labels are display names that Swapuz does not keep in step
      // with the network codes, so a difference is only logged.
      if (
        !echoMatches(addressFromNetwork, fromMainnetCode) ||
        !echoMatches(addressToNetwork, toMainnetCode)
      ) {
        log(
          `Swapuz: order ${uid} names networks ${String(
            addressFromNetwork
          )} -> ${String(
            addressToNetwork
          )}, requested ${fromMainnetCode} -> ${toMainnetCode}`
        )
      }

      const toNativeAmount = floor(
        denominationToNative(
          toWallet,
          amountResult.toString(),
          request.toTokenId
        ),
        0
      )

      const memos: EdgeMemo[] =
        memoFrom == null
          ? []
          : [
              {
                type: memoType(request.fromWallet.currencyInfo.pluginId),
                value: memoFrom
              }
            ]

      const spendInfo: EdgeSpendInfo = {
        tokenId: request.fromTokenId,
        spendTargets: [
          {
            nativeAmount: request.nativeAmount,
            publicAddress: addressFrom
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
          orderId: uid,
          orderUri: orderUri + uid,
          isEstimate: mode === 'float',
          toAsset: {
            pluginId: request.toWallet.currencyInfo.pluginId,
            tokenId: request.toTokenId,
            nativeAmount: toNativeAmount
          },
          fromAsset: {
            pluginId: request.fromWallet.currencyInfo.pluginId,
            tokenId: request.fromTokenId,
            nativeAmount: request.nativeAmount
          },
          payoutAddress: toAddress,
          payoutWalletId: request.toWallet.id,
          refundAddress: fromAddress
        }
      }

      return {
        request,
        spendInfo,
        swapInfo,
        fromNativeAmount: request.nativeAmount,
        expirationDate: ensureInFuture(finishPayment)
      }
    }

    // Try them all
    try {
      return await getQuote('fix')
    } catch (fixError: unknown) {
      if (fixError instanceof SwapuzOrderMismatchError) throw fixError
      try {
        return await getQuote('float')
      } catch (floatError: unknown) {
        // Swapuz created the wrong order, which must not read as an ordinary
        // failure of the fixed rate.
        if (floatError instanceof SwapuzOrderMismatchError) throw floatError
        // An amount limit tells the user what to change, so it outranks any
        // other failure. Otherwise the fixed-rate error is the one to show.
        if (!isLimitError(fixError) && isLimitError(floatError)) {
          throw floatError
        }
        log.warn('Swapuz: the floating rate failed too:', floatError)
        throw fixError
      }
    }
  }

  const out: EdgeSwapPlugin = {
    swapInfo,

    async fetchSwapQuote(req: EdgeSwapRequest): Promise<EdgeSwapQuote> {
      const requestTop = convertRequest(req)
      const {
        fromCurrencyCode,
        fromTokenId,
        fromWallet,
        toWallet,
        toCurrencyCode,
        toTokenId,
        nativeAmount,
        quoteFor
      } = requestTop

      checkInvalidTokenIds(INVALID_TOKEN_IDS, requestTop, swapInfo)
      checkWhitelistedMainnetCodes(
        MAINNET_CODE_TRANSCRIPTION,
        requestTop,
        swapInfo
      )

      // Exit early if a reverse quote isn't between like kind assets
      if (quoteFor === 'to' && !isLikeKind(fromCurrencyCode, toCurrencyCode)) {
        throw new SwapCurrencyError(swapInfo, requestTop)
      }

      // A token leg is quoted only against a contract the catalog names, so
      // without a catalog it cannot be quoted at all. Native pairs need no
      // catalog and never wait for one.
      const hasTokenLeg = fromTokenId != null || toTokenId != null
      if (hasTokenLeg) {
        await fetchSupportedAssets()
        if (chainCodeTickerMap.size === 0) {
          throw new Error('Swapuz is unavailable: no supported assets')
        }
      }
      const codes = await getChainAndTokenCodes(
        requestTop,
        swapInfo,
        hasTokenLeg ? chainCodeTickerMap : new Map(),
        MAINNET_CODE_TRANSCRIPTION,
        undefined,
        logRejected
      )

      if (quoteFor !== 'to') {
        const newRequest = await getMaxSwappable(
          fetchSwapQuoteInner,
          requestTop,
          codes
        )
        const swapOrder = await fetchSwapQuoteInner(newRequest, codes)
        return await makeSwapPluginQuote(swapOrder)
      } else {
        // Must make a copy of the request because this is a shared object
        // reused between requests to other exchange plugins
        const requestToHack = { ...requestTop }
        const requestToExchangeAmount = nativeToDenomination(
          toWallet,
          nativeAmount,
          requestTop.toTokenId
        )
        // Start from the same amount of the source asset, which may have other
        // decimals than the destination.
        let fromQuoteNativeAmount = ceil(
          denominationToNative(
            fromWallet,
            requestToExchangeAmount,
            fromTokenId
          ),
          0
        )
        let attempts = 0
        while (attempts < 4) {
          ++attempts
          requestToHack.nativeAmount = fromQuoteNativeAmount
          const swapOrder = await fetchSwapQuoteInner(requestToHack, codes)
          if (!('spendInfo' in swapOrder)) break
          if (swapOrder.spendInfo.savedAction?.actionType !== 'swap') {
            throw new Error(
              `Swapuz: Invalid action type ${String(
                swapOrder.spendInfo.savedAction?.actionType
              )}`
            )
          }
          const destNativeAmount =
            swapOrder.spendInfo.savedAction?.toAsset.nativeAmount
          if (destNativeAmount == null) break

          const toExchangeAmount = nativeToDenomination(
            toWallet,
            destNativeAmount,
            requestTop.toTokenId
          )
          if (gte(toExchangeAmount, requestToExchangeAmount)) {
            return await makeSwapPluginQuote(swapOrder)
          } else {
            // Get the % difference between the FROM and TO amounts and increase the FROM amount
            // by that %
            const diff = sub(requestToExchangeAmount, toExchangeAmount)
            const percentDiff = div18(diff, requestToExchangeAmount)
            const diffMultiplier = add('1.001', percentDiff)
            fromQuoteNativeAmount = ceil(
              mul(diffMultiplier, fromQuoteNativeAmount),
              0
            )
          }
        }
        log.warn(
          `Swapuz: gave up on a reverse quote after ${attempts} orders, last tried ${String(
            requestToHack.nativeAmount
          )}`
        )
        throw new Error(
          `Swapuz found no order that pays out ${requestToExchangeAmount} ${toCurrencyCode}`
        )
      }
    }
  }
  return out
}

interface ApiResponse<T> {
  result: T | undefined
  status: number
}

const asApiResponse = <T>(cleaner: Cleaner<T>): Cleaner<ApiResponse<T>> =>
  asObject({
    result: asOptional(cleaner),
    status: asNumber
  })

const asGetRate = asObject({
  // result: asNumber,
  // amount: asNumber,
  // rate: asNumber,
  // withdrawFee: asNumber,
  minAmount: asNumber,
  maxAmount: asMaybe(asNumber)
})

const asSwapuzCoin = asObject({
  shortName: asString,
  network: asArray(
    asObject({
      shortName: asString,
      isActive: asOptional(asBoolean),
      smartContract: asOptional(asString)
    })
  )
})

type SwapuzCoin = ReturnType<typeof asSwapuzCoin>

/** The part of a malformed coin row that names it in the log. */
const asNamedCoin = asObject({ shortName: asString })

// A malformed coin row drops that coin, not the whole catalog.
const asSwapuzCoinsResponse = asObject({
  result: asArray(asUnknown)
})

/**
 * Read a `/coins` reply into the token map. Throws when the reply is not a
 * catalog, such as the order body Swapuz has answered `/coins` with.
 */
export const parseSwapuzCatalog = (
  json: unknown,
  log: Pick<EdgeLog, 'warn'>
): ChainCodeTickerMap => {
  const { result } = asSwapuzCoinsResponse(json)
  const coins: SwapuzCoin[] = []
  const dropped: string[] = []
  for (const row of result) {
    const coin = asMaybe(asSwapuzCoin)(row)
    if (coin != null) coins.push(coin)
    else dropped.push(asMaybe(asNamedCoin)(row)?.shortName ?? 'unnamed')
  }
  if (dropped.length > 0) {
    log.warn(
      `Swapuz: dropped ${dropped.length} malformed coins: ${dropped
        .slice(0, MAX_LOGGED_NAMES)
        .join(', ')}`
    )
  }
  return makeSwapuzTickerMap(coins, log)
}

const asOrderCoin = asObject({ shortName: asString })

const asCreateOrder = asObject({
  uid: asString,
  from: asMaybe(asOrderCoin),
  to: asMaybe(asOrderCoin),
  amount: asNumber,
  amountResult: asNumber,
  addressFrom: asString,
  addressTo: asString,
  addressFromNetwork: asMaybe(asString),
  addressToNetwork: asMaybe(asString),
  memoFrom: asMaybe(asString),
  // memoTo: asMaybe(asString),
  // createDate: asString,
  finishPayment: asDate
})
