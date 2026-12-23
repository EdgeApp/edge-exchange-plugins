import { abs, ceil, floor, gt, lte, mul, sub } from 'biggystring'
import {
  asArray,
  asDate,
  asEither,
  asMaybe,
  asObject,
  asString,
  asValue
} from 'cleaners'
import {
  EdgeCorePluginOptions,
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

import { xgram as xgramMapping } from '../../mappings/xgram'
import { EdgeCurrencyPluginId } from '../../util/edgeCurrencyPluginIds'
import {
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
  denominationToNative,
  getAddress,
  memoType,
  nativeToDenomination
} from '../../util/utils'
import { asNumberString, EdgeSwapRequestPlugin, StringMap } from '../types'
import { asOptionalBlank } from './changenow'

const pluginId = 'xgram'

export const swapInfo: EdgeSwapInfo = {
  pluginId,
  isDex: false,
  displayName: 'Xgram',
  supportEmail: 'support@xgram.io'
}

const asInitOptions = asObject({
  apiKey: asString
})

const orderUri = 'https://xgram.io/exchange/order?id='
const uri = 'https://xgram.io/api/v2/'
const newExchange = 'launch-new-exchange-edge'
const newRevExchange = 'launch-new-payment-exchange-edge'

export const MAINNET_CODE_TRANSCRIPTION: CurrencyPluginIdSwapChainCodeMap = mapToRecord(
  xgramMapping
)

const addressTypeMap: StringMap = {
  zcash: 'transparentAddress'
}

type XgramRateType = 'fixed' | 'float'
// Allows the side of a quote that the user picked to differ from the request by
// 1/1000, which covers Xgram rounding to fewer decimals than the asset has.
const AMOUNT_TOLERANCE_DIVISOR = '1000'
const ccyAmountLimitRegex = /ccyAmount must be ([><])\s*([\d.]+)/

const TYPED_SWAP_ERROR_NAMES = [
  'SwapAboveLimitError',
  'SwapBelowLimitError',
  'SwapCurrencyError',
  'SwapPermissionError'
]

// The edge-core-js swap error constructors return a plain `Error` with a
// `name`, so `instanceof` never matches them.
const isTypedSwapError = (error: unknown): boolean =>
  error instanceof Error && TYPED_SWAP_ERROR_NAMES.includes(error.name)

const matchesRequest = (amount: string, requested: string): boolean =>
  lte(mul(abs(sub(amount, requested)), AMOUNT_TOLERANCE_DIVISOR), requested)

export function makeXgramPlugin(opts: EdgeCorePluginOptions): EdgeSwapPlugin {
  const { io, log } = opts

  const { fetchCors = io.fetch } = io
  const { apiKey } = asInitOptions(opts.initOptions)

  const headers = {
    'Content-Type': 'application/json',
    'x-api-key': apiKey
  }

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin,
    opts: { promoCode?: string }
  ): Promise<SwapOrder> => {
    const { fromWallet, toWallet, nativeAmount } = request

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

    const { fromContractAddress, toContractAddress } = getContractAddresses(
      request
    )

    const fromNetwork =
      MAINNET_CODE_TRANSCRIPTION[
        fromWallet.currencyInfo.pluginId as EdgeCurrencyPluginId
      ] ?? ''
    const toNetwork =
      MAINNET_CODE_TRANSCRIPTION[
        toWallet.currencyInfo.pluginId as EdgeCurrencyPluginId
      ] ?? ''

    if (fromNetwork === '' || toNetwork === '') {
      throw new SwapCurrencyError(swapInfo, request)
    }

    // Returns the raw reply to an accepted order, so that the caller can clean it
    // outside the rate-type fallback. Throws when Xgram refuses the order.
    async function createOrder(
      isSelling: boolean,
      largeDenomAmount: string,
      rateType: XgramRateType
    ): Promise<unknown> {
      const createExchangeUrl = isSelling ? newExchange : newRevExchange

      const qs = new URLSearchParams({
        toAddress: String(toAddress),
        refundAddress: String(fromAddress),
        ccyAmount: largeDenomAmount,
        type: rateType,
        fromContractAddress: fromContractAddress ?? '',
        toContractAddress: toContractAddress ?? '',
        fromNetwork,
        toNetwork
      }).toString()

      const orderResponse = await fetchCors(
        uri + createExchangeUrl + `?${qs}`,
        {
          headers
        }
      )

      // Parse the body even on a non-OK status: Xgram returns structured
      // limit/region/currency errors with 4xx codes, and surfacing those
      // (below) gives the user a real message instead of a generic failure.
      const orderResponseJson = await orderResponse.json().catch(() => {
        throw new Error(
          `Xgram create order failed: HTTP ${orderResponse.status}`
        )
      })
      if (asMaybe(asXgramAccepted)(orderResponseJson) != null) {
        return orderResponseJson
      }

      const logUnexpectedReply = (): Error => {
        log.warn(
          `Unexpected Xgram API response: HTTP ${orderResponse.status}`,
          JSON.stringify(orderResponseJson)
        )
        return new Error(
          `Xgram create order failed: HTTP ${orderResponse.status}`
        )
      }

      const errorReply = asMaybe(asXgramErrorReply)(orderResponseJson)
      if (errorReply == null) throw logUnexpectedReply()

      const quoteFor = request.quoteFor === 'from' ? 'from' : 'to'
      // Rounds inward, so that a limit never admits an amount Xgram rejects.
      const throwLimitError = (bound: 'min' | 'max', limit: string): never => {
        const nativeLimit = denominationToNative(
          isSelling ? request.fromWallet : request.toWallet,
          limit,
          isSelling ? request.fromTokenId : request.toTokenId
        )
        if (bound === 'min') {
          throw new SwapBelowLimitError(
            swapInfo,
            ceil(nativeLimit, 0),
            quoteFor
          )
        }
        throw new SwapAboveLimitError(swapInfo, floor(nativeLimit, 0), quoteFor)
      }

      if ('errors' in errorReply) {
        const errors = errorReply.errors

        if (errors.find(error => error.code === 'REGION_UNSUPPORTED') != null) {
          throw new SwapPermissionError(swapInfo, 'geoRestriction')
        }

        if (
          errors.find(error => error.code === 'CURRENCY_UNSUPPORTED') != null
        ) {
          throw new SwapCurrencyError(swapInfo, request)
        }
        const limitError = errors
          .map(e => asMaybe(asXgramLimitError)(e))
          .find(e => e != null)

        const limit = isSelling
          ? limitError?.sourceAmountLimit
          : limitError?.destinationAmountLimit
        if (limitError != null && limit != null) {
          throwLimitError(
            limitError.code === 'BELOW_LIMIT' ? 'min' : 'max',
            limit
          )
        }
        throw logUnexpectedReply()
      }

      const match = ccyAmountLimitRegex.exec(errorReply.error)
      if (match != null) {
        const [, direction, limitStr] = match
        throwLimitError(direction === '>' ? 'min' : 'max', limitStr)
      }

      throw new Error(`Xgram: ${errorReply.error}`)
    }

    function cleanOrderReply(orderReply: unknown): XgramQuote {
      try {
        return asXgramQuote(orderReply)
      } catch (error: unknown) {
        log.warn('Unexpected Xgram API response:', JSON.stringify(orderReply))
        throw error
      }
    }

    async function swapExchange(isSelling: boolean): Promise<SwapOrder> {
      const largeDenomAmount = nativeToDenomination(
        isSelling ? request.fromWallet : request.toWallet,
        nativeAmount,
        isSelling ? request.fromTokenId : request.toTokenId
      )

      // Xgram intermittently rejects every fixed-rate creation provider-side
      // with a generic "Error while creating exchange", so fall back to a
      // float-rate order when the fixed-rate attempt fails. Typed swap errors
      // (limits, unsupported pair, geo restriction) apply to both rate types
      // and are rethrown without a retry. Float orders lock no rate, so the
      // resulting quote is flagged as an estimate.
      let orderReply: unknown
      let isEstimate = false
      try {
        orderReply = await createOrder(isSelling, largeDenomAmount, 'fixed')
      } catch (error: unknown) {
        if (isTypedSwapError(error)) throw error
        orderReply = await createOrder(isSelling, largeDenomAmount, 'float')
        isEstimate = true
      }

      // The order exists by now, so the checks from here on sit outside the
      // rate-type fallback above, where a failure would create a second order.
      //
      // Both endpoints label the amounts the same way: ccyAmountFrom is the
      // deposit Xgram requires, and ccyAmountToExpected is the payout. On
      // 2026-12-23 a reverse request for 1000 USDC, paid in USDT, returned
      // ccyAmountToExpected "1000" and ccyAmountFrom 1006.782168.
      const {
        ccyAmountFrom,
        ccyAmountToExpected,
        depositAddress,
        depositTag,
        expiresAt,
        id
      } = cleanOrderReply(orderReply)

      // Xgram can return more decimals than the asset has. Round the deposit up
      // so it never falls short of the order, and the payout down.
      const fromNativeAmount = ceil(
        denominationToNative(
          request.fromWallet,
          ccyAmountFrom,
          request.fromTokenId
        ),
        0
      )
      const toNativeAmount = floor(
        denominationToNative(
          request.toWallet,
          ccyAmountToExpected,
          request.toTokenId
        ),
        0
      )

      // The deposit is about to become a signed spend, so a forward quote may
      // not deposit more than the user asked to send. A deposit well below the
      // request means Xgram did not quote what we asked for.
      if (
        isSelling &&
        (gt(fromNativeAmount, nativeAmount) ||
          !matchesRequest(fromNativeAmount, nativeAmount))
      ) {
        throw new Error(
          `Xgram deposit ${ccyAmountFrom} does not match requested ${largeDenomAmount}`
        )
      }

      // A reverse request names the payout at either rate type, so this covers
      // float replies too. A different payout means Xgram did not quote what we
      // asked for, and the deposit amount cannot be trusted either.
      if (!isSelling && !matchesRequest(toNativeAmount, nativeAmount)) {
        throw new Error(
          `Xgram payout ${ccyAmountToExpected} does not match requested ${largeDenomAmount}`
        )
      }

      const memos: EdgeMemo[] =
        depositTag == null
          ? []
          : [
              {
                type: memoType(request.fromWallet.currencyInfo.pluginId),
                value: depositTag
              }
            ]

      const spendInfo: EdgeSpendInfo = {
        tokenId: request.fromTokenId,
        spendTargets: [
          {
            nativeAmount: fromNativeAmount,
            publicAddress: depositAddress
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
          orderId: id,
          orderUri: orderUri + id,
          isEstimate,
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
        expirationDate:
          expiresAt != null
            ? ensureInFuture(expiresAt)
            : new Date(Date.now() + 1000 * 60)
      }
    }

    const { quoteFor } = request

    if (quoteFor === 'from') {
      return await swapExchange(true)
    } else {
      return await swapExchange(false)
    }
  }

  const out: EdgeSwapPlugin = {
    swapInfo,

    async fetchSwapQuote(
      req: EdgeSwapRequest,
      userSettings: Object | undefined,
      opts: { promoCode?: string }
    ): Promise<EdgeSwapQuote> {
      const request = convertRequest(req)

      checkWhitelistedMainnetCodes(
        MAINNET_CODE_TRANSCRIPTION,
        request,
        swapInfo
      )
      const newRequest = await getMaxSwappable(
        fetchSwapQuoteInner,
        request,
        opts
      )
      const swapOrder = await fetchSwapQuoteInner(newRequest, opts)
      return await makeSwapPluginQuote(swapOrder)
    }
  }
  return out
}

const asXgramLimitError = asObject({
  code: asValue('BELOW_LIMIT', 'ABOVE_LIMIT'),
  destinationAmountLimit: asOptionalBlank(asNumberString),
  sourceAmountLimit: asOptionalBlank(asNumberString)
})

const asXgramRegionError = asObject({
  code: asValue('REGION_UNSUPPORTED')
})

const asXgramCurrencyError = asObject({
  code: asValue('CURRENCY_UNSUPPORTED')
})
const asXgramError = asObject({
  errors: asArray(
    asEither(asXgramLimitError, asXgramRegionError, asXgramCurrencyError)
  )
})
const asXgramStringError = asObject({
  error: asString
})
const asXgramAccepted = asObject({
  result: asValue(true)
})
// Rejects a blank amount too, since biggystring reads '' as 0.
const asPositiveAmount = (raw: unknown): string => {
  const amount = asNumberString(raw)
  if (!gt(amount, '0')) {
    throw new TypeError(`Expected a positive amount, got "${amount}"`)
  }
  return amount
}
const asXgramQuote = asObject({
  ccyAmountToExpected: asPositiveAmount,
  depositAddress: asString,
  depositTag: asOptionalBlank(asNumberString),
  id: asString,
  expiresAt: asOptionalBlank(asDate),
  ccyAmountFrom: asPositiveAmount
})
type XgramQuote = ReturnType<typeof asXgramQuote>
const asXgramErrorReply = asEither(asXgramError, asXgramStringError)
