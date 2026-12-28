import { ceil, floor } from 'biggystring'
import {
  asJSON,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  Cleaner
} from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  SwapAboveLimitError,
  SwapBelowLimitError,
  SwapCurrencyError
} from 'edge-core-js/types'

import {
  checkInvalidTokenIds,
  denominationToNative,
  ensureInFuture,
  getContractAddresses,
  getMaxSwappable,
  makeSwapPluginQuote,
  nativeToDenomination,
  SwapOrder
} from '../../util/swapHelpers'
import { convertRequest, getAddress } from '../../util/utils'
import { EdgeSwapRequestPlugin } from '../types'

const pluginId = 'changeangel'

export const swapInfo: EdgeSwapInfo = {
  pluginId,
  isDex: false,
  displayName: 'ChangeAngel',
  supportEmail: 'support@changeangel.io'
}

const asInitOptions = asObject({
  apiKey: asString
})

const orderUri = 'https://changeangel.io/swap/'
const apiBaseUrl = 'https://changeangel.io/api/partner/'

// The API names the native coin of a chain by the zero address:
const NATIVE_ADDRESS = '0x0000000000000000000000000000000000000000'

// All amounts in the API are denominated, never native units.
const asErrorReply = asJSON(
  asObject({
    error: asString,
    // The smallest amount that works, in the source asset, if known:
    minimum: asOptional(asString)
  })
)

/** Prices the swap and creates nothing. */
const asQuoteReply = asObject({
  quoteId: asString,
  expiresAt: asNumber // Unix seconds
})

const asCreateReply = asObject({
  id: asString
})

const asSwapReply = asObject({
  depositAddress: asString,
  // Always an EVM chain, so there is never a memo.
  minimum: asString,
  receive: asObject({ amount: asString })
})

export function makeChangeAngelPlugin(
  opts: EdgeCorePluginOptions
): EdgeSwapPlugin {
  const { io, log } = opts
  const { fetchCors = io.fetch } = io
  const { apiKey } = asInitOptions(opts.initOptions)

  const headers = {
    'Content-Type': 'application/json',
    'X-API-Key': apiKey
  }

  /** The API answers failures with an HTTP error status and a JSON code. */
  const makeError = (
    request: EdgeSwapRequestPlugin,
    status: number,
    text: string
  ): Error => {
    const reply = asMaybe(asErrorReply)(text)
    switch (reply?.error) {
      case 'AMOUNT_TOO_SMALL': {
        const { minimum } = reply
        return new SwapBelowLimitError(
          swapInfo,
          minimum == null
            ? undefined
            : ceil(
                denominationToNative(
                  request.fromWallet,
                  minimum,
                  request.fromTokenId
                ),
                0
              ),
          'from'
        )
      }
      // Too large for the liquidity there is. The API knows no exact maximum.
      case 'TOO_MUCH_PRICE_IMPACT':
        return new SwapAboveLimitError(swapInfo, undefined, 'from')
      case 'NO_ROUTE':
      case 'INVALID_ADDRESS':
      case 'ADDRESS_BLOCKED':
        return new SwapCurrencyError(swapInfo, request)
      // Rate limits and outages are not about the pair:
      default:
        return new Error(
          `ChangeAngel returned error code ${status} ${reply?.error ?? ''}`
        )
    }
  }

  const call = async <T>(
    request: EdgeSwapRequestPlugin,
    cleaner: Cleaner<T>,
    path: string,
    body?: object
  ): Promise<T> => {
    const response = await fetchCors(apiBaseUrl + path, {
      method: body == null ? 'GET' : 'POST',
      headers,
      // No `corsBypass`: the API allows the WebView's origin, and the native
      // fetch on Android hides the body of every error, minimums included.
      body: body == null ? undefined : JSON.stringify(body)
    })
    const text = await response.text()
    if (!response.ok) {
      log.warn(`ChangeAngel ${path} error ${response.status}:`, text)
      throw makeError(request, response.status, text)
    }
    try {
      return asJSON(cleaner)(text)
    } catch (error: unknown) {
      log.warn(`Unexpected ChangeAngel ${path} response:`, text)
      throw error
    }
  }

  /**
   * Prices the network fee of a max swap. The amount does not change that fee,
   * so this asks the API for nothing and creates no order.
   */
  const fetchProbeOrder = async (
    request: EdgeSwapRequestPlugin
  ): Promise<SwapOrder> => {
    const spendInfo: EdgeSpendInfo = {
      tokenId: request.fromTokenId,
      spendTargets: [
        {
          nativeAmount: request.nativeAmount,
          // Stands in for the deposit address, which does not exist yet:
          publicAddress: await getAddress(request.fromWallet)
        }
      ],
      networkFeeOption: 'high',
      // Never broadcast. Without this, engines reject the user's own address
      // with `SpendToSelfError`:
      skipChecks: true,
      assetAction: { assetActionType: 'swap' }
    }
    return {
      request,
      spendInfo,
      swapInfo,
      fromNativeAmount: request.nativeAmount
    }
  }

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin,
    evmChainId: number
  ): Promise<SwapOrder> => {
    const { fromWallet, toWallet, fromTokenId, toTokenId } = request
    const [fromAddress, toAddress] = await Promise.all([
      getAddress(fromWallet),
      getAddress(toWallet)
    ])
    const { fromContractAddress, toContractAddress } = getContractAddresses(
      request
    )

    const quote = await call(request, asQuoteReply, 'quote', {
      from: `${evmChainId}:${fromContractAddress ?? NATIVE_ADDRESS}`,
      to: `${evmChainId}:${toContractAddress ?? NATIVE_ADDRESS}`,
      amount: nativeToDenomination(
        fromWallet,
        request.nativeAmount,
        fromTokenId
      )
    })
    const { id } = await call(request, asCreateReply, 'swaps', {
      quoteId: quote.quoteId,
      destination: toAddress,
      refund: fromAddress
    })
    const swap = await call(request, asSwapReply, `swaps/${id}`)

    // The spend is what the user asked for, never an amount from the API.
    const fromNativeAmount = request.nativeAmount
    const toNativeAmount = floor(
      denominationToNative(toWallet, swap.receive.amount, toTokenId),
      0
    )

    const spendInfo: EdgeSpendInfo = {
      tokenId: fromTokenId,
      spendTargets: [
        {
          nativeAmount: fromNativeAmount,
          publicAddress: swap.depositAddress
        }
      ],
      networkFeeOption: 'high',
      assetAction: { assetActionType: 'swap' },
      savedAction: {
        actionType: 'swap',
        swapInfo,
        orderId: id,
        orderUri: orderUri + id,
        // The rate floats down to `minReceiveAmount`, below it is no swap:
        isEstimate: true,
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
        payoutWalletId: toWallet.id,
        refundAddress: fromAddress
      }
    }

    return {
      request,
      spendInfo,
      swapInfo,
      fromNativeAmount,
      minReceiveAmount: floor(
        denominationToNative(toWallet, swap.minimum, toTokenId),
        0
      ),
      expirationDate: ensureInFuture(new Date(quote.expiresAt * 1000))
    }
  }

  return {
    swapInfo,

    async fetchSwapQuote(req: EdgeSwapRequest): Promise<EdgeSwapQuote> {
      const request = convertRequest(req)
      checkInvalidTokenIds({ from: {}, to: {} }, request, swapInfo)

      // Swaps stay on one EVM chain, only the source amount can be set, and
      // anyone can link the deposit to the payout.
      const { evmChainId } = request.fromWallet.currencyInfo
      if (
        evmChainId == null ||
        evmChainId !== request.toWallet.currencyInfo.evmChainId ||
        request.quoteFor === 'to' ||
        request.privacy === 'required'
      ) {
        throw new SwapCurrencyError(swapInfo, request)
      }

      const newRequest = await getMaxSwappable(fetchProbeOrder, request)
      const swapOrder = await fetchSwapQuoteInner(newRequest, evmChainId)
      return await makeSwapPluginQuote(swapOrder)
    }
  }
}
