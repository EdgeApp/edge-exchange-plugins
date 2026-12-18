import { ceil, floor, gt, gte, lt, lte, mul } from 'biggystring'
import {
  asArray,
  asBoolean,
  asEither,
  asJSON,
  asMaybe,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  Cleaner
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
  SwapAboveLimitError,
  SwapBelowLimitError,
  SwapCurrencyError
} from 'edge-core-js/types'

import { thechange as thechangeMapping } from '../../mappings/thechange'
import {
  ChainCodeTickerMap,
  checkInvalidTokenIds,
  checkWhitelistedMainnetCodes,
  CurrencyPluginIdSwapChainCodeMap,
  denominationToNative,
  EdgeIdSwapIdMap,
  ensureInFuture,
  getChainAndTokenCodes,
  getMaxSwappable,
  InvalidTokenIds,
  makeSwapPluginQuote,
  mapToRecord,
  nativeToDenomination,
  SwapOrder
} from '../../util/swapHelpers'
import { convertRequest, getAddress, memoType } from '../../util/utils'
import { asNumberString, EdgeSwapRequestPlugin, StringMap } from '../types'
import { asOptionalBlank } from './changenow'

const pluginId = 'thechange'
export const apiBaseUrl = 'https://api.thechange.ltd/v2'
const orderUri = 'https://thechange.inc/order/'

/** The Change returns no quote expiration, so bound it locally. Orders stay
 * open for deposit longer than this (still awaiting deposit at 34 minutes). */
const EXPIRATION_MS = 1000 * 60 * 30

/** How long a fetched `/currencies` catalog is reused. */
const ASSET_CACHE_MS = 1000 * 60 * 60 // 1 hour

/**
 * How close to a pair bound an amount must be for a create rejection to be
 * read as that bound. Live limits move about 0.04% between the pair call and
 * create, so 5% covers that drift while staying far from a mid-range amount.
 */
const NEAR_MIN_FACTOR = '1.05'
const NEAR_MAX_FACTOR = '0.95'

/**
 * EOS lists only Vaulta's `A` token on its network, and its native answers
 * `CURRENCY_NOT_FOUND`. Refuse it locally rather than spending a pair call.
 */
const INVALID_TOKEN_IDS: InvalidTokenIds = {
  from: { eos: [null] },
  to: { eos: [null] }
}

/**
 * Natives The Change lists WITH a contract field. `createEdgeIdToSwapIdMap`
 * turns every record with a contract into a token id, so these must stay out
 * of the ticker map or they would become fake tokens.
 */
export const NATIVE_CONTRACT_RECORDS = new Set([
  'ZKSYNCERA:0x000000000000000000000000000000000000800a',
  'WAX:eosio.token#WAX'
])

/**
 * The only native whose order carries no deposit tag although its catalog
 * record says `hasTag`: TON (`GRAM`) orders use a fresh deposit address per
 * order instead.
 */
const TAGLESS_NATIVE_PLUGIN_IDS = ['ton']

/** Edge's RLUSD token id: currency hex, then the issuer. */
export const RLUSD_TOKEN_ID =
  '524C555344000000000000000000000000000000-rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De'

export const swapInfo: EdgeSwapInfo = {
  pluginId,
  isDex: false,
  displayName: 'The Change',
  supportEmail: 'support@thechange.inc'
}

const asInitOptions = asObject({ apiKey: asString })

/**
 * Chains whose default address is not the one a CEX can pay to. Zcash lists
 * its unified address first. Matches `changenow` and `swapter`.
 */
const addressTypeMap: StringMap = {
  zcash: 'transparentAddress'
}

const asTheChangeNetwork = asObject({
  network: asString,
  sendStatus: asBoolean,
  receiveStatus: asBoolean,
  hasTag: asOptional(asBoolean, false),
  contractAddress: asOptional(asEither(asString, asNull), null)
})

const asTheChangeCurrency = asObject({
  currency: asString,
  // One malformed network record should not drop the whole catalog.
  networkList: asArray(asMaybe(asTheChangeNetwork))
})

export const asTheChangeCurrencies = asArray(asMaybe(asTheChangeCurrency))

export const asTheChangePair = asObject({
  minimumAmount: asNumberString,
  maximumAmount: asNumberString
})

const asTheChangeOrder = asObject({
  id: asString,
  sendAddress: asString,
  /**
   * Present on tag chains (XRP, XLM, HBAR) as a numeric string. Accept number
   * or string so a type change cannot drop the tag and strand the deposit.
   */
  sendTag: asOptionalBlank(asNumberString),
  /** A JSON number, possibly in exponent notation; biggystring parses both. */
  receiveAmount: asNumberString
})

export const asTheChangeError = asJSON(
  asObject({
    statusCode: asNumber,
    statusMessage: asOptional(asString, ''),
    data: asMaybe(asObject({ code: asOptional(asNumberString) }))
  })
)

/**
 * A call that returned no response. The Change rejects CORS from the app, so
 * every call runs through native fetch, and on Android native fetch rejects
 * any 4xx as `Native fetch: <url>` without the body. That text is not for
 * users, so it is logged and replaced with a plain sentence.
 */
class TheChangeUnreachableError extends Error {
  constructor() {
    super('The Change: the request did not complete, please try again')
    this.name = 'TheChangeUnreachableError'
  }
}

export const MAINNET_CODE_TRANSCRIPTION: CurrencyPluginIdSwapChainCodeMap = mapToRecord(
  thechangeMapping
)

/**
 * Assets whose The Change code is not the Edge mainnet ticker, or tokens the
 * contract lookup cannot build. Built per quote, because
 * `createEdgeIdToSwapIdMap` writes token ids into the inner map it is given.
 *
 * - TON's native is listed as `GRAM`, WAX's as `WAXP`.
 * - Edge's RLUSD token id is currency hex plus issuer, which the contract-only
 *   lookup cannot produce. A special-case map replaces the default native
 *   entry, so XRP itself is repeated.
 */
export const makeSpecialMainnetCases = (): EdgeIdSwapIdMap =>
  new Map([
    [
      'ripple',
      new Map([
        [null, { chainCode: 'XRP', tokenCode: 'XRP' }],
        [RLUSD_TOKEN_ID, { chainCode: 'XRP', tokenCode: 'RLUSD' }]
      ])
    ],
    ['ton', new Map([[null, { chainCode: 'TON', tokenCode: 'GRAM' }]])],
    ['wax', new Map([[null, { chainCode: 'WAX', tokenCode: 'WAXP' }]])]
  ])

export interface AssetStatus {
  send: boolean
  receive: boolean
  hasTag: boolean
}

export const assetKey = (network: string, currency: string): string =>
  `${network}:${currency}`

/**
 * Split the `/currencies` catalog, on mapped networks only, into the token
 * map `getChainAndTokenCodes` reads and the per-asset direction flags the
 * quote gate reads. Natives listed with a contract stay out of the token map.
 */
export const parseTheChangeCurrencies = (
  currencies: ReturnType<typeof asTheChangeCurrencies>
): {
  tickers: ChainCodeTickerMap
  statuses: Map<string, AssetStatus>
} => {
  const chaincodeArray = Object.values(MAINNET_CODE_TRANSCRIPTION)
  const tickers: ChainCodeTickerMap = new Map()
  const statuses = new Map<string, AssetStatus>()

  for (const currency of currencies) {
    if (currency == null) continue
    for (const network of currency.networkList) {
      if (network == null) continue
      if (!chaincodeArray.includes(network.network)) continue
      if (!network.sendStatus && !network.receiveStatus) continue

      statuses.set(assetKey(network.network, currency.currency), {
        send: network.sendStatus,
        receive: network.receiveStatus,
        hasTag: network.hasTag
      })

      const contractAddress =
        network.contractAddress == null || network.contractAddress === ''
          ? null
          : network.contractAddress
      if (contractAddress == null) continue
      if (
        NATIVE_CONTRACT_RECORDS.has(assetKey(network.network, contractAddress))
      ) {
        continue
      }

      const tokenCodes = tickers.get(network.network) ?? []
      tokenCodes.push({ tokenCode: currency.currency, contractAddress })
      tickers.set(network.network, tokenCodes)
    }
  }

  return { tickers, statuses }
}

/**
 * Convert a deposit-side limit to native units, rounding INWARD (minimums up,
 * maximums down) so rounding never widens the range The Change accepts.
 */
const toNativeLimit = (
  request: EdgeSwapRequestPlugin,
  amount: string,
  bound: 'min' | 'max'
): string => {
  const native = denominationToNative(
    request.fromWallet,
    amount,
    request.fromTokenId
  )
  return bound === 'min' ? ceil(native, 0) : floor(native, 0)
}

export function makeTheChangePlugin(
  opts: EdgeCorePluginOptions
): EdgeSwapPlugin {
  const { io, log } = opts
  const { fetchCors = io.fetch } = io
  const initOptions = asInitOptions(opts.initOptions)

  let chainCodeTickerMap: ChainCodeTickerMap = new Map()
  let assetStatusMap = new Map<string, AssetStatus>()
  let lastUpdated = 0

  /**
   * The order endpoint requires a device id. A random id per plugin instance
   * (one app session) links only that session's orders and never derives from
   * a wallet, address or account.
   */
  const userDeviceId = Array.from(io.random(16))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'TC-API-KEY': initOptions.apiKey
  }

  function cleanResponse<T>(cleaner: Cleaner<T>, raw: unknown): T {
    try {
      return cleaner(raw)
    } catch (error: unknown) {
      log.warn('Unexpected The Change API response:', JSON.stringify(raw))
      throw error
    }
  }

  /**
   * Every call to The Change. Its CORS policy only admits its own site, so
   * the WebView attempt can never succeed: go straight to native fetch.
   */
  async function fetchTheChange(
    path: string,
    init: { method?: string; body?: string } = {}
  ): Promise<EdgeFetchResponse> {
    try {
      return await fetchCors(apiBaseUrl + path, {
        ...init,
        headers,
        corsBypass: 'always'
      })
    } catch (error: unknown) {
      log.warn(`The Change ${path.split('?')[0]} did not complete:`, error)
      throw new TheChangeUnreachableError()
    }
  }

  async function fetchSupportedAssets(): Promise<void> {
    if (lastUpdated > Date.now() - ASSET_CACHE_MS) return

    try {
      const response = await fetchTheChange('/currencies')
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`)
      }
      const { tickers, statuses } = parseTheChangeCurrencies(
        cleanResponse(asTheChangeCurrencies, await response.json())
      )

      // Stamp the cache ONLY on a usable result, so an outage answering an
      // empty list is retried on the next quote instead of cached for an hour.
      if (statuses.size > 0) {
        chainCodeTickerMap = tickers
        assetStatusMap = statuses
        lastUpdated = Date.now()
      } else {
        log.warn('The Change: /currencies returned no usable assets')
      }
    } catch (e: unknown) {
      log.warn('The Change: Error updating supported assets', e)
    }
  }

  /**
   * Read a non-ok reply. Only iOS ever gets here with an error body: Android
   * rejects 4xx before the plugin sees it (see `TheChangeUnreachableError`).
   */
  const readErrorCode = async (
    stage: string,
    response: EdgeFetchResponse
  ): Promise<string | undefined> => {
    const text = await response.text()
    const reply = asMaybe(asTheChangeError)(text)
    log.warn(`The Change ${stage} error ${response.status}:`, text)
    return reply?.data?.code
  }

  /**
   * Resolve codes, refuse anything the catalog rules out, and enforce the
   * pair's range. Creates NO order, so the max probe can call it too.
   *
   * `enforceMax` is false only for the probe: it quotes the whole balance to
   * discover the ceiling, so a balance above the range must clamp through
   * `getMaxSpendable` rather than throw.
   */
  const fetchQuoteBase = async (
    request: EdgeSwapRequestPlugin,
    enforceMax: boolean
  ): Promise<{
    codes: {
      fromCurrencyCode: string
      fromMainnetCode: string
      toCurrencyCode: string
      toMainnetCode: string
    }
    sourceAmount: string
    min: string
    max: string
    fromAddress: string
    toAddress: string
  }> => {
    const { fromWallet, toWallet, quoteFor } = request

    // The order endpoint only takes a send amount. `max` never reaches here:
    // `getMaxSwappable` rewrites it into a `from` quote first.
    if (quoteFor !== 'from') {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const codes = await getChainAndTokenCodes(
      request,
      swapInfo,
      chainCodeTickerMap,
      MAINNET_CODE_TRANSCRIPTION,
      makeSpecialMainnetCases()
    )

    // Refuse disabled directions and unlisted assets locally. The server's
    // own answer (`CURRENCY_NOT_FOUND`, a 404) is unreadable on Android.
    const fromStatus = assetStatusMap.get(
      assetKey(codes.fromMainnetCode, codes.fromCurrencyCode)
    )
    const toStatus = assetStatusMap.get(
      assetKey(codes.toMainnetCode, codes.toCurrencyCode)
    )
    if (fromStatus?.send !== true || toStatus?.receive !== true) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const [fromAddress, toAddress] = await Promise.all([
      getAddress(fromWallet, addressTypeMap[fromWallet.currencyInfo.pluginId]),
      getAddress(toWallet, addressTypeMap[toWallet.currencyInfo.pluginId])
    ])

    const sourceAmount = nativeToDenomination(
      fromWallet,
      request.nativeAmount,
      request.fromTokenId
    )

    const query = new URLSearchParams({
      send: codes.fromCurrencyCode,
      sendNetwork: codes.fromMainnetCode,
      receive: codes.toCurrencyCode,
      receiveNetwork: codes.toMainnetCode
    }).toString()
    const pairResponse = await fetchTheChange(`/exchange/pair?${query}`)
    if (!pairResponse.ok) {
      const code = await readErrorCode('pair', pairResponse)
      if (code === 'CURRENCY_NOT_FOUND') {
        throw new SwapCurrencyError(swapInfo, request)
      }
      throw new Error(`The Change pair returned error ${pairResponse.status}`)
    }
    const { minimumAmount: min, maximumAmount: max } = cleanResponse(
      asTheChangePair,
      await pairResponse.json()
    )

    if (lt(sourceAmount, min)) {
      throw new SwapBelowLimitError(
        swapInfo,
        toNativeLimit(request, min, 'min')
      )
    }
    if (enforceMax && gt(sourceAmount, max)) {
      throw new SwapAboveLimitError(
        swapInfo,
        toNativeLimit(request, max, 'max')
      )
    }

    return { codes, sourceAmount, min, max, fromAddress, toAddress }
  }

  /**
   * `getMaxSwappable` probe: a spend to the user's own address, so
   * `getMaxSpendable` can price fees WITHOUT creating an abandoned order.
   */
  const fetchProbeOrder = async (
    request: EdgeSwapRequestPlugin
  ): Promise<SwapOrder> => {
    const { fromAddress } = await fetchQuoteBase(request, false)

    const spendInfo: EdgeSpendInfo = {
      tokenId: request.fromTokenId,
      spendTargets: [
        { nativeAmount: request.nativeAmount, publicAddress: fromAddress }
      ],
      networkFeeOption: 'high',
      // Never broadcast. EVM engines reject a spend to the wallet's own
      // address, which would fail every max swap from an EVM wallet.
      skipChecks: true,
      assetAction: { assetActionType: 'swap' }
    }

    return {
      request,
      spendInfo,
      swapInfo,
      fromNativeAmount: request.nativeAmount,
      expirationDate: ensureInFuture(new Date(Date.now() + EXPIRATION_MS))
    }
  }

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin
  ): Promise<SwapOrder> => {
    const { fromWallet, toWallet } = request
    const {
      codes,
      sourceAmount,
      min,
      max,
      fromAddress,
      toAddress
    } = await fetchQuoteBase(request, true)

    const response = await fetchTheChange('/orders', {
      method: 'POST',
      body: JSON.stringify({
        send: codes.fromCurrencyCode,
        sendNetwork: codes.fromMainnetCode,
        receive: codes.toCurrencyCode,
        receiveNetwork: codes.toMainnetCode,
        // The exact denomination string: a number would round 18 decimals.
        amount: sourceAmount,
        receiveAddress: toAddress,
        sourceAddress: fromAddress,
        userDeviceId
      })
    })

    if (!response.ok) {
      // The range moves with the rate, so an amount that passed the pair
      // check can still be refused. Name the side the amount sits near, but
      // not the fetched bound: the amount already meets that one, and the
      // reply does not say what the new bound is.
      const code = await readErrorCode('order', response)
      const nearMin = lte(sourceAmount, mul(min, NEAR_MIN_FACTOR))
      const nearMax = gte(sourceAmount, mul(max, NEAR_MAX_FACTOR))
      if (code === 'NOT_ALLOWED_AMOUNT' || code === 'CURRENCY_NOT_FOUND') {
        // A below-minimum create can answer CURRENCY_NOT_FOUND too.
        if (nearMin) {
          throw new SwapBelowLimitError(swapInfo, undefined)
        }
        if (code === 'NOT_ALLOWED_AMOUNT' && nearMax) {
          throw new SwapAboveLimitError(swapInfo, undefined)
        }
        if (code === 'CURRENCY_NOT_FOUND') {
          throw new SwapCurrencyError(swapInfo, request)
        }
        throw new Error('The Change rejected the amount')
      }
      throw new Error(`The Change order returned error ${response.status}`)
    }

    const order = cleanResponse(asTheChangeOrder, await response.json())

    // A deposit to a tag chain without its tag cannot be credited. Fail the
    // quote rather than build that spend.
    const fromStatus = assetStatusMap.get(
      assetKey(codes.fromMainnetCode, codes.fromCurrencyCode)
    )
    const fromPluginId = fromWallet.currencyInfo.pluginId
    const taglessNative =
      request.fromTokenId == null &&
      TAGLESS_NATIVE_PLUGIN_IDS.includes(fromPluginId)
    if (
      fromStatus?.hasTag === true &&
      order.sendTag == null &&
      !taglessNative
    ) {
      log.warn(`The Change order ${order.id} has no deposit tag`)
      throw new Error('The Change returned no deposit tag')
    }

    const memos: EdgeMemo[] =
      order.sendTag == null
        ? []
        : [{ type: memoType(fromPluginId), value: order.sendTag }]

    const fromNativeAmount = request.nativeAmount
    // Floor the payout so the displayed amount never exceeds what is sent.
    const toNativeAmount = floor(
      denominationToNative(toWallet, order.receiveAmount, request.toTokenId),
      0
    )

    const spendInfo: EdgeSpendInfo = {
      tokenId: request.fromTokenId,
      spendTargets: [
        { nativeAmount: fromNativeAmount, publicAddress: order.sendAddress }
      ],
      memos,
      networkFeeOption: 'high',
      assetAction: { assetActionType: 'swap' },
      savedAction: {
        actionType: 'swap',
        swapInfo,
        orderId: order.id,
        orderUri: orderUri + order.id,
        // Market orders only: The Change has no fixed-rate option.
        isEstimate: true,
        toAsset: {
          pluginId: toWallet.currencyInfo.pluginId,
          tokenId: request.toTokenId,
          nativeAmount: toNativeAmount
        },
        fromAsset: {
          pluginId: fromPluginId,
          tokenId: request.fromTokenId,
          nativeAmount: fromNativeAmount
        },
        payoutAddress: toAddress,
        payoutWalletId: toWallet.id
      }
    }

    return {
      request,
      spendInfo,
      swapInfo,
      fromNativeAmount,
      expirationDate: ensureInFuture(new Date(Date.now() + EXPIRATION_MS))
    }
  }

  const out: EdgeSwapPlugin = {
    swapInfo,

    async fetchSwapQuote(req: EdgeSwapRequest): Promise<EdgeSwapQuote> {
      const request = convertRequest(req)

      checkInvalidTokenIds(INVALID_TOKEN_IDS, request, swapInfo)
      checkWhitelistedMainnetCodes(
        MAINNET_CODE_TRANSCRIPTION,
        request,
        swapInfo
      )

      await fetchSupportedAssets()

      // An empty catalog is an outage, not an unsupported pair.
      if (assetStatusMap.size === 0) {
        throw new Error('The Change is unavailable: no supported assets')
      }

      const newRequest = await getMaxSwappable(fetchProbeOrder, request)
      const swapOrder = await fetchSwapQuoteInner(newRequest)
      return await makeSwapPluginQuote(swapOrder)
    }
  }

  return out
}
