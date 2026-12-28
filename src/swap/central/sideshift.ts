import { ceil, floor, gt, min, sub } from 'biggystring'
import {
  asArray,
  asBoolean,
  asEither,
  asJSON,
  asMaybe,
  asObject,
  asOptional,
  asString,
  asUnknown
} from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeFetchFunction,
  EdgeLog,
  EdgeMemo,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  JsonObject,
  SwapAboveLimitError,
  SwapBelowLimitError,
  SwapCurrencyError,
  SwapPermissionError
} from 'edge-core-js/types'

import { sideshift as sideshiftMapping } from '../../mappings/sideshift'
import {
  ChainCodeTickerMap,
  checkWhitelistedMainnetCodes,
  coversDeposit,
  CurrencyPluginIdSwapChainCodeMap,
  ensureInFuture,
  getChainAndTokenCodes,
  getMaxSwappable,
  makeSwapPluginQuote,
  mapToRecord,
  SwapOrder
} from '../../util/swapHelpers'
import {
  convertRequest,
  denominationToNative,
  describeReply,
  getAddress,
  isServiceError,
  memoType,
  nativeToDenomination
} from '../../util/utils'
import { EdgeSwapRequestPlugin, StringMap } from '../types'

// See https://help.sideshift.ai/en/articles/4559664-which-coins-and-tokens-are-listed for list of supported currencies
export const MAINNET_CODE_TRANSCRIPTION: CurrencyPluginIdSwapChainCodeMap = mapToRecord(
  sideshiftMapping
)

const SIDESHIFT_BASE_URL = 'https://sideshift.ai/api/v2'
const pluginId = 'sideshift'
export const swapInfo: EdgeSwapInfo = {
  pluginId,
  isDex: false,
  displayName: 'SideShift.ai',
  supportEmail: 'help@sideshift.ai'
}
const ORDER_STATUS_URL = 'https://sideshift.ai/orders/'
const COUNTRY_BLOCKED = /country-blocked/i
// SideShift answers 500 for these too, though they are about the request:
const REQUEST_REFUSED = /amount too (low|high)|invalid (coin|network)/i

async function checkQuoteError(
  rate: Rate,
  request: EdgeSwapRequestPlugin,
  quoteErrorMessage: string
): Promise<void> {
  const { fromWallet } = request

  if (quoteErrorMessage.includes('Amount too low')) {
    const nativeMin = ceil(
      denominationToNative(fromWallet, rate.min, request.fromTokenId),
      0
    )
    throw new SwapBelowLimitError(swapInfo, nativeMin)
  }

  if (quoteErrorMessage.includes('Amount too high')) {
    const nativeMax = floor(
      denominationToNative(fromWallet, rate.max, request.fromTokenId),
      0
    )
    throw new SwapAboveLimitError(swapInfo, nativeMax)
  }

  if (
    (/method/i.test(quoteErrorMessage) &&
      /disabled/i.test(quoteErrorMessage)) ||
    REQUEST_REFUSED.test(quoteErrorMessage)
  ) {
    throw new SwapCurrencyError(swapInfo, request)
  }

  throw new Error(`SideShift.ai error ${quoteErrorMessage}`)
}

interface CreateSideshiftApiResponse {
  get: <R>(path: string) => Promise<R>
  post: <R>(path: string, body: {}) => Promise<R>
}

const createSideshiftApi = (
  baseUrl: string,
  fetchCors: EdgeFetchFunction,
  privateKey?: string
): CreateSideshiftApiResponse => {
  async function request<R>(
    method: 'GET' | 'POST',
    path: string,
    body?: JsonObject
  ): Promise<R> {
    const url = `${baseUrl}${path}`

    const headers: StringMap = {
      'Content-Type': 'application/json'
    }
    if (privateKey != null) {
      headers['x-sideshift-secret'] = privateKey
    }

    const reply = await (method === 'GET'
      ? fetchCors(url, { headers })
      : fetchCors(url, {
          method,
          headers,
          body: JSON.stringify(body)
        }))

    const text = await reply.text()
    const makeError = (detail: string): Error =>
      new Error(
        `SideShift.ai returned error code ${describeReply(
          reply.status,
          detail
        )}`
      )
    let json: unknown
    try {
      json = asJSON(asUnknown)(text)
    } catch (error: unknown) {
      throw makeError(text)
    }
    const { code, message } = asMaybe(asError)(json)?.error ?? {}
    if (message != null && COUNTRY_BLOCKED.test(message)) {
      throw new SwapPermissionError(swapInfo, 'geoRestriction')
    }
    // A failed reply in any other shape says nothing the caller could read:
    if (!reply.ok && message == null) throw makeError(text)
    if (
      message != null &&
      isServiceError(reply.status) &&
      // SideShift also answers 500 for a disabled coin:
      code !== 'SHIFT_UNAVAILABLE' &&
      !REQUEST_REFUSED.test(message)
    ) {
      throw makeError(message)
    }
    return json as R
  }

  return {
    get: async <R>(path: string): Promise<R> => await request<R>('GET', path),
    post: async <R>(path: string, body: {}): Promise<R> =>
      await request<R>('POST', path, body)
  }
}

const fetchSwapQuoteInner = async (
  request: EdgeSwapRequestPlugin,
  api: SideshiftApi,
  affiliateId: string,
  log: EdgeLog
): Promise<SwapOrder> => {
  const [refundAddress, settleAddress] = await Promise.all([
    getAddress(request.fromWallet),
    getAddress(request.toWallet)
  ])

  const {
    fromCurrencyCode,
    toCurrencyCode,
    fromMainnetCode,
    toMainnetCode
  } = await getChainAndTokenCodes(
    request,
    swapInfo,
    chainCodeTickerMap,
    MAINNET_CODE_TRANSCRIPTION
  )

  const rate = asRate(
    await api.get<typeof asRate>(
      `/pair/${fromCurrencyCode}-${fromMainnetCode}/${toCurrencyCode}-${toMainnetCode}`
    )
  )

  if ('error' in rate) {
    throw new SwapCurrencyError(swapInfo, request)
  }

  const permissions = asPermissions(
    await api.get<typeof asPermissions>('/permissions')
  )

  if (!permissions.createShift) {
    throw new SwapPermissionError(swapInfo, 'geoRestriction')
  }

  const quoteAmount =
    request.quoteFor === 'from'
      ? nativeToDenomination(
          request.fromWallet,
          request.nativeAmount,
          request.fromTokenId
        )
      : nativeToDenomination(
          request.toWallet,
          request.nativeAmount,
          request.toTokenId
        )

  const fixedQuoteRequest = asFixedQuoteRequest({
    depositCoin: fromCurrencyCode,
    depositNetwork: fromMainnetCode,
    settleCoin: toCurrencyCode,
    settleNetwork: toMainnetCode,
    depositAmount: request.quoteFor === 'from' ? quoteAmount : undefined,
    settleAmount: request.quoteFor === 'to' ? quoteAmount : undefined,
    affiliateId
  })

  const fixedQuote = asFixedQuote(
    await api.post<typeof asFixedQuote>('/quotes', fixedQuoteRequest)
  )

  if ('error' in fixedQuote) {
    await checkQuoteError(rate, request, fixedQuote.error.message)
    throw new Error(`SideShift.ai error ${fixedQuote.error.message}`)
  }

  const shiftRequest = asShiftRequest({
    quoteId: fixedQuote.id,
    affiliateId,
    settleAddress,
    refundAddress
  })

  const order = asOrder(
    await api.post<typeof asOrder>('/shifts/fixed', shiftRequest)
  )

  if ('error' in order) {
    await checkQuoteError(rate, request, order.error.message)
    throw new Error(`SideShift.ai error ${order.error.message}`)
  }

  let amountExpectedFromNative = denominationToNative(
    request.fromWallet,
    order.depositAmount,
    request.fromTokenId
  )

  // The spend pays what the order echoes, which must be what the user entered.
  // An echo rounded to eight decimals still counts:
  const roundingNative = denominationToNative(
    request.fromWallet,
    '0.00000001',
    request.fromTokenId
  )
  if (request.quoteFor === 'from') {
    const { nativeAmount } = request
    if (
      !coversDeposit(
        request.fromWallet,
        request.fromTokenId,
        amountExpectedFromNative,
        nativeAmount
      ) ||
      gt(sub(nativeAmount, amountExpectedFromNative), roundingNative)
    ) {
      log.warn(
        `SideShift order ${order.id} takes ${amountExpectedFromNative}, not the requested ${nativeAmount}`
      )
      throw new SwapCurrencyError(swapInfo, request)
    }
    // Rounding must not spend more than the user entered:
    amountExpectedFromNative = min(amountExpectedFromNative, nativeAmount)
  }
  // Paying a fraction less could fall short of the order:
  amountExpectedFromNative = ceil(amountExpectedFromNative, 0)

  const amountExpectedToNative = floor(
    denominationToNative(
      request.toWallet,
      order.settleAmount,
      request.toTokenId
    ),
    0
  )

  const isEstimate = false

  const memos: EdgeMemo[] =
    order.depositMemo == null
      ? []
      : [
          {
            type: memoType(request.fromWallet.currencyInfo.pluginId),
            value: order.depositMemo
          }
        ]

  const spendInfo: EdgeSpendInfo = {
    tokenId: request.fromTokenId,
    spendTargets: [
      {
        nativeAmount: amountExpectedFromNative,
        publicAddress: order.depositAddress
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
      orderId: order.id,
      orderUri: ORDER_STATUS_URL + order.id,
      isEstimate,
      toAsset: {
        pluginId: request.toWallet.currencyInfo.pluginId,
        tokenId: request.toTokenId,
        nativeAmount: amountExpectedToNative
      },
      fromAsset: {
        pluginId: request.fromWallet.currencyInfo.pluginId,
        tokenId: request.fromTokenId,
        nativeAmount: amountExpectedFromNative
      },
      payoutAddress: settleAddress,
      payoutWalletId: request.toWallet.id,
      refundAddress
    }
  }

  return {
    request,
    spendInfo,
    swapInfo,
    fromNativeAmount: amountExpectedFromNative,
    expirationDate: ensureInFuture(new Date(order.expiresAt))
  }
}

// Provider data
let chainCodeTickerMap: ChainCodeTickerMap = new Map()
let lastUpdated = 0
const EXPIRATION = 1000 * 60 * 60 // 1 hour

async function fetchSupportedAssets(
  api: CreateSideshiftApiResponse,
  log: EdgeLog
): Promise<void> {
  if (lastUpdated > Date.now() - EXPIRATION) return

  try {
    const json = await api.get('/coins')
    const assets = asSideshiftAssets(json)

    const chaincodeArray = Object.values(MAINNET_CODE_TRANSCRIPTION)
    const out: ChainCodeTickerMap = new Map()
    for (const asset of assets) {
      const mainnetObj = asMaybe(asMainnetAsset)(asset)
      if (mainnetObj != null) {
        for (const network of mainnetObj.networks) {
          if (chaincodeArray.includes(network)) {
            const tokenCodes = out.get(network) ?? []
            tokenCodes.push({
              tokenCode: mainnetObj.coin,
              contractAddress: null
            })
            out.set(network, tokenCodes)
          }
        }
      }

      const tokenObj = asMaybe(asTokenAsset)(asset)
      if (tokenObj != null) {
        for (const network of tokenObj.networks) {
          if (chaincodeArray.includes(network)) {
            const tokenCodes = out.get(network) ?? []
            const networkObj = Object.keys(tokenObj.tokenDetails).find(
              networkName => networkName === network
            )
            if (networkObj == null) continue
            tokenCodes.push({
              tokenCode: tokenObj.coin,
              contractAddress: tokenObj.tokenDetails[networkObj].contractAddress
            })
            out.set(network, tokenCodes)
          }
        }
      }
    }

    chainCodeTickerMap = out
    lastUpdated = Date.now()
  } catch (e) {
    log.warn('SideShift: Error updating supported assets', e)
  }
}

const createFetchSwapQuote = (
  api: SideshiftApi,
  affiliateId: string,
  log: EdgeLog
) =>
  async function fetchSwapQuote(req: EdgeSwapRequest): Promise<EdgeSwapQuote> {
    const request = convertRequest(req)

    // Fetch and persist chaincode/tokencode maps from provider
    await fetchSupportedAssets(api, log)

    checkWhitelistedMainnetCodes(MAINNET_CODE_TRANSCRIPTION, request, swapInfo)

    const newRequest = await getMaxSwappable(
      fetchSwapQuoteInner,
      request,
      api,
      affiliateId,
      log
    )
    const swapOrder = await fetchSwapQuoteInner(
      newRequest,
      api,
      affiliateId,
      log
    )
    return await makeSwapPluginQuote(swapOrder)
  }

export function makeSideshiftPlugin(
  opts: EdgeCorePluginOptions
): EdgeSwapPlugin {
  const { io, initOptions } = opts
  const api = createSideshiftApi(
    SIDESHIFT_BASE_URL,
    io.fetchCors ?? io.fetch,
    initOptions.privateKey
  )
  const fetchSwapQuote = createFetchSwapQuote(
    api,
    initOptions.affiliateId,
    opts.log
  )

  return {
    swapInfo,
    fetchSwapQuote
  }
}

interface Rate {
  rate: string
  min: string
  max: string
}

interface SideshiftApi {
  get: <R>(path: string) => Promise<R>
  post: <R>(path: string, body: {}) => Promise<R>
}

const asError = asObject({
  error: asObject({ code: asOptional(asString), message: asString })
})

const asPermissions = asObject({
  createShift: asBoolean
})

const asRate = asEither(
  asObject({
    rate: asString,
    min: asString,
    max: asString,
    depositCoin: asString,
    depositNetwork: asString,
    settleCoin: asString,
    settleNetwork: asString
  }),
  asError
)

const asFixedQuoteRequest = asObject({
  depositCoin: asString,
  depositNetwork: asString,
  settleCoin: asString,
  settleNetwork: asString,
  depositAmount: asOptional(asString),
  settleAmount: asOptional(asString),
  affiliateId: asString
})

const asFixedQuote = asEither(
  asObject({
    id: asString
  }),
  asError
)

const asShiftRequest = asObject({
  quoteId: asString,
  affiliateId: asString,
  settleAddress: asString,
  refundAddress: asString
})

const asOrder = asEither(
  asObject({
    id: asString,
    expiresAt: asString,
    depositAddress: asString,
    depositMemo: asOptional(asString),
    settleAmount: asString,
    depositAmount: asString
  }),
  asError
)

const asMainnetAsset = asObject({
  networks: asArray(asString),
  coin: asString,
  mainnet: asString
})
const asTokenAsset = asObject({
  networks: asArray(asString),
  coin: asString,
  tokenDetails: asObject(
    asObject({
      contractAddress: asString
    })
  )
})
const asSideshiftAssets = asArray(asUnknown)
