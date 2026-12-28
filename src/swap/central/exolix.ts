import { ceil, floor, gt, lt, min, mul } from 'biggystring'
import {
  asEither,
  asMaybe,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString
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
  EdgeTokenId,
  SwapAboveLimitError,
  SwapBelowLimitError,
  SwapCurrencyError
} from 'edge-core-js/types'

import { exolix as exolixMapping } from '../../mappings/exolix'
import { div18 } from '../../util/biggystringplus'
import {
  checkInvalidTokenIds,
  checkWhitelistedMainnetCodes,
  CurrencyPluginIdSwapChainCodeMap,
  getCodesWithTranscription,
  getMaxSwappable,
  InvalidTokenIds,
  makeSwapPluginQuote,
  mapToRecord,
  SwapOrder
} from '../../util/swapHelpers'
import {
  convertRequest,
  denominationToNative,
  describeReply,
  fetchRates,
  getAddress,
  memoType,
  nativeToDenomination
} from '../../util/utils'
import {
  asRatesResponse,
  EdgeSwapRequestPlugin,
  RatesRespose,
  StringMap
} from '../types'

const pluginId = 'exolix'

const swapInfo: EdgeSwapInfo = {
  pluginId,
  isDex: false,
  displayName: 'Exolix',
  supportEmail: 'support@exolix.com'
}

const asInitOptions = asObject({
  apiKey: asString
})

const MAX_USD_VALUE = '70000'
/** The least an order may ask for, as a share of the request. */
const MIN_ORDER_SHARE = '0.999'
const INVALID_TOKEN_IDS: InvalidTokenIds = {
  from: {
    polygon: [
      '3c499c542cef5e3811e1192ce70d8cc03d5c3359' /* USDC */,
      '2791bca1f2de4661ed88a30c99a7a9449aa84174' /* USDC.e */
    ]
  },
  to: {
    polygon: [
      '3c499c542cef5e3811e1192ce70d8cc03d5c3359' /* USDC */,
      '2791bca1f2de4661ed88a30c99a7a9449aa84174' /* USDC.e */
    ]
  }
}

// Exolix identifies assets by ticker alone, so only the HyperCore assets it
// lists may be quoted:
const HYPERCORE_TOKEN_IDS: EdgeTokenId[] = [
  null,
  'c1fb593aeffbeb02f85e0308e9956a90' /* PURR */,
  'baf265ef389da684513d98d68edf4eae' /* HFUN */
]

const addressTypeMap: StringMap = {
  digibyte: 'publicAddress',
  zcash: 'transparentAddress'
}

// See https://exolix.com/currencies for list of supported currencies
// Or `curl -X GET "https://exolix.com/api/v2/currencies?size=100&page=1"`
// Use the following script to get all currencies:
/*
n=1; 
while true; do
  response=$(curl -s -X GET "https://exolix.com/api/v2/currencies?size=100&page=$n");
  if echo "$response" | grep -q '"data":\[\]'; then 
    echo "Empty data array found on page $n, stopping.";
    break;
  fi;
  echo "$response" | jq .; 
  ((n++));
done
*/
const MAINNET_CODE_TRANSCRIPTION: CurrencyPluginIdSwapChainCodeMap = mapToRecord(
  exolixMapping
)

const orderUri = 'https://exolix.com/transaction/'
const uri = 'https://exolix.com/api/v2/'

const expirationMs = 1000 * 60

export const asRateResponse = asObject({
  minAmount: asNumber,
  withdrawMin: asOptional(asNumber, 0),
  maxAmount: asOptional(asEither(asNumber, asNull), null),
  withdrawMax: asOptional(asEither(asNumber, asNull), null),
  fromAmount: asNumber,
  toAmount: asNumber,
  message: asEither(asString, asNull)
})

const asQuoteInfo = asObject({
  id: asString,
  amount: asNumber,
  amountTo: asNumber,
  depositAddress: asString,
  depositExtraId: asOptional(asString)
})

export function makeExolixPlugin(opts: EdgeCorePluginOptions): EdgeSwapPlugin {
  const { io, log } = opts
  const { fetchCors = io.fetch } = io
  const { apiKey } = asInitOptions(opts.initOptions)

  /** Limits Exolix to $70k USD. */
  const checkMaxValue = async (
    request: EdgeSwapRequestPlugin
  ): Promise<void> => {
    const isFrom = request.quoteFor === 'from'
    const wallet = isFrom ? request.fromWallet : request.toWallet
    const tokenId = isFrom ? request.fromTokenId : request.toTokenId
    const currencyCode = isFrom
      ? request.fromCurrencyCode
      : request.toCurrencyCode
    const exchangeAmount = nativeToDenomination(
      wallet,
      request.nativeAmount,
      tokenId
    )
    const data = [{ currency_pair: `${currencyCode}_iso:USD` }]

    const options = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data })
    }
    let rates: RatesRespose
    try {
      const response = await fetchRates(fetch, 'v2/exchangeRates', options)
      if (!response.ok) {
        const text = await response.text()
        throw new Error(`status ${describeReply(response.status, text)}`)
      }
      const reply = await response.json()
      rates = asRatesResponse(reply)
    } catch (error: unknown) {
      throw new Error(`Exolix could not fetch rates: ${String(error)}`)
    }

    const exchangeRate = rates.data[0]?.exchangeRate
    if (exchangeRate == null) throw new SwapCurrencyError(swapInfo, request)

    if (gt(mul(exchangeAmount, exchangeRate), MAX_USD_VALUE)) {
      const maxExchangeAmount = div18(MAX_USD_VALUE, exchangeRate)
      throw new SwapAboveLimitError(
        swapInfo,
        floor(denominationToNative(wallet, maxExchangeAmount, tokenId), 0),
        isFrom ? 'from' : 'to'
      )
    }
  }

  /**
   * A max swap first asks for an order to price its network fee. The whole
   * balance can be above a limit that the spendable amount is not, so
   * `isMaxProbe` stays within the maximum instead of refusing.
   */
  const getFixedQuote = async (
    request: EdgeSwapRequestPlugin,
    isMaxProbe: boolean
  ): Promise<SwapOrder> => {
    async function call(
      method: 'GET' | 'POST',
      route: string,
      params: any
    ): Promise<Object> {
      const headers: { [header: string]: string } = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `${apiKey}`
      }

      let response: EdgeFetchResponse

      if (method === 'POST') {
        const body = JSON.stringify(params)
        response = await fetchCors(uri + route, {
          method,
          headers,
          body
        })
      } else {
        const url = `${uri}${route}?${new URLSearchParams(params).toString()}`
        response = await fetchCors(url, {
          method,
          headers
        })
      }

      if (!response.ok) {
        if (response.status === 422) {
          // Exolix inconsistently returns a !ok response for a 'from' quote
          // under minimum amount, while the status is OK for a 'to' quote under
          // minimum amount.
          // Handle this inconsistency and ensure parse the proper under min error
          // and we don't exit early with the wrong 'unsupported' error message.
          const resJson = await response.json()
          const maybeMinError = asMaybe(asRateResponse)(resJson)
          if (maybeMinError != null) {
            return resJson
          }

          const text = JSON.stringify(resJson).slice(0, 200)
          log(`Exolix has no quote: ${text}`)
          throw new SwapCurrencyError(swapInfo, request)
        }
        const text = await response.text()
        throw new Error(
          `Exolix returned error code ${describeReply(response.status, text)}`
        )
      }

      return await response.json()
    }

    const [fromAddress, toAddress] = await Promise.all([
      getAddress(
        request.fromWallet,
        addressTypeMap[request.fromWallet.currencyInfo.pluginId]
      ),
      getAddress(
        request.toWallet,
        addressTypeMap[request.toWallet.currencyInfo.pluginId]
      )
    ])

    const exchangeQuoteAmount =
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

    let quoteAmount = parseFloat(exchangeQuoteAmount)

    const {
      fromCurrencyCode,
      toCurrencyCode,
      fromMainnetCode,
      toMainnetCode
    } = getCodesWithTranscription(request, MAINNET_CODE_TRANSCRIPTION)

    const quoteParams: Record<string, any> = {
      coinFrom: fromCurrencyCode,
      coinFromNetwork: fromMainnetCode,
      coinTo: toCurrencyCode,
      coinToNetwork: toMainnetCode,
      amount: quoteAmount,
      rateType: 'fixed'
    }

    // Set the withdrawal amount if we are quoting for the toCurrencyCode
    if (request.quoteFor === 'to') {
      quoteParams.withdrawalAmount = quoteAmount
    }

    // Check the value alongside, but let the limits Exolix names win:
    const valueCheck = isMaxProbe
      ? undefined
      : checkMaxValue(request).catch((error: unknown) => ({ error }))

    // Get Rate
    const rateResponse = asRateResponse(await call('GET', 'rate', quoteParams))

    // Check rate minimum:
    if (request.quoteFor === 'from') {
      const nativeMin = ceil(
        denominationToNative(
          request.fromWallet,
          rateResponse.minAmount.toString(),
          request.fromTokenId
        ),
        0
      )

      if (lt(request.nativeAmount, nativeMin)) {
        throw new SwapBelowLimitError(swapInfo, nativeMin, 'from')
      }
    } else {
      const nativeMin = ceil(
        denominationToNative(
          request.toWallet,
          rateResponse.withdrawMin.toString(),
          request.toTokenId
        ),
        0
      )

      if (lt(request.nativeAmount, nativeMin)) {
        throw new SwapBelowLimitError(swapInfo, nativeMin, 'to')
      }
    }

    // The next call creates an order, so check the maximums first:
    const isFrom = request.quoteFor === 'from'
    const maxAmount = isFrom ? rateResponse.maxAmount : rateResponse.withdrawMax
    if (maxAmount != null) {
      const nativeMax = floor(
        denominationToNative(
          isFrom ? request.fromWallet : request.toWallet,
          maxAmount.toString(),
          isFrom ? request.fromTokenId : request.toTokenId
        ),
        0
      )
      if (gt(request.nativeAmount, nativeMax)) {
        if (!isMaxProbe) {
          throw new SwapAboveLimitError(
            swapInfo,
            nativeMax,
            isFrom ? 'from' : 'to'
          )
        }
        quoteAmount = maxAmount
      }
    }
    const valueFailure = await valueCheck
    if (valueFailure != null) throw valueFailure.error

    // Make the transaction:
    const exchangeParams: Record<string, any> = {
      coinFrom: quoteParams.coinFrom,
      networkFrom: quoteParams.coinFromNetwork,
      coinTo: quoteParams.coinTo,
      networkTo: quoteParams.coinToNetwork,
      amount: quoteAmount,
      withdrawalAddress: toAddress,
      withdrawalExtraId: '',
      refundAddress: fromAddress,
      refundExtraId: '',
      rateType: 'fixed'
    }

    // Set the withdrawal amount if we are quoting for the toCurrencyCode
    if (request.quoteFor === 'to') {
      exchangeParams.withdrawalAmount = quoteAmount
    }

    const callJson = await call('POST', 'transactions', exchangeParams)
    const quoteInfo = asQuoteInfo(callJson)

    let fromNativeAmount = denominationToNative(
      request.fromWallet,
      quoteInfo.amount.toString(),
      request.fromTokenId
    )

    // The wallet pays the amount in the reply, so it must be the requested one,
    // unless Exolix rounds it down:
    if (isFrom) {
      const sentNativeAmount = denominationToNative(
        request.fromWallet,
        quoteAmount.toString(),
        request.fromTokenId
      )
      if (
        gt(fromNativeAmount, sentNativeAmount) ||
        lt(fromNativeAmount, mul(sentNativeAmount, MIN_ORDER_SHARE))
      ) {
        log.warn(
          `Exolix order ${quoteInfo.id} asks for ${quoteInfo.amount}, not ${quoteAmount}`
        )
        throw new SwapCurrencyError(swapInfo, request)
      }
      // The request goes out as a float, which can round up the last digits:
      fromNativeAmount = min(fromNativeAmount, request.nativeAmount)
    }
    // Paying a fraction less could fall short of the order:
    fromNativeAmount = ceil(fromNativeAmount, 0)

    const toNativeAmount = floor(
      denominationToNative(
        request.toWallet,
        quoteInfo.amountTo.toString(),
        request.toTokenId
      ),
      0
    )

    const memos: EdgeMemo[] =
      quoteInfo.depositExtraId == null
        ? []
        : [
            {
              type: memoType(request.fromWallet.currencyInfo.pluginId),
              value: quoteInfo.depositExtraId
            }
          ]

    const spendInfo: EdgeSpendInfo = {
      tokenId: request.fromTokenId,
      spendTargets: [
        {
          nativeAmount: fromNativeAmount,
          publicAddress: quoteInfo.depositAddress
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
        orderId: quoteInfo.id,
        orderUri: orderUri + quoteInfo.id,
        isEstimate: false,
        toAsset: {
          pluginId: request.toWallet.currencyInfo.pluginId,
          tokenId: request.toTokenId,
          nativeAmount: toNativeAmount
        },
        fromAsset: {
          pluginId: request.fromWallet.currencyInfo.pluginId,
          tokenId: request.fromTokenId,
          nativeAmount: fromNativeAmount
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
      fromNativeAmount,
      expirationDate: new Date(Date.now() + expirationMs)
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
      const { fromTokenId, fromWallet, toTokenId, toWallet } = request
      if (
        (fromWallet.currencyInfo.pluginId === 'hypercore' &&
          !HYPERCORE_TOKEN_IDS.includes(fromTokenId)) ||
        (toWallet.currencyInfo.pluginId === 'hypercore' &&
          !HYPERCORE_TOKEN_IDS.includes(toTokenId))
      ) {
        throw new SwapCurrencyError(swapInfo, request)
      }

      const newRequest = await getMaxSwappable(getFixedQuote, request, true)
      const fixedOrder = await getFixedQuote(newRequest, false)
      return await makeSwapPluginQuote(fixedOrder)
    }
  }

  return out
}
