/**
 * Live contract test: how Rango answers a normal amount, amounts outside a
 * route's limits, and a pair it cannot route.
 *
 * Service: api.rango.exchange `basic/swap` and `basic/quote`, with rates from
 * the Edge rates servers.
 * Env vars: RANGO_API_KEY (the cases skip without it).
 * Catalog: "Rango basic/swap: a route limited on one side" and "Rango
 * basic/swap: an amount outside the limits has no route".
 *
 * Every call is a quote. The fake wallets cannot sign or broadcast.
 */
import { assert } from 'chai'
import {
  asMaybeSwapAboveLimitError,
  asMaybeSwapBelowLimitError,
  asMaybeSwapCurrencyError,
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeTransaction
} from 'edge-core-js/types'
import { before, describe, it } from 'mocha'

import { makeRangoPlugin } from '../src/swap/defi/rango'

const ETH_ADDRESS = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'
const BTC_ADDRESS = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'

const makeWallet = (
  pluginId: string,
  currencyCode: string,
  publicAddress: string,
  multiplier: string
): EdgeCurrencyWallet => {
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier }]
  }
  return ({
    id: `${pluginId}-wallet`,
    balanceMap: new Map(),
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens: {} },
    getAddresses: async () => [{ addressType: 'publicAddress', publicAddress }],
    makeSpend: async (spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> =>
      (({
        networkFee: '1',
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId,
        txid: ''
      } as unknown) as EdgeTransaction)
  } as unknown) as EdgeCurrencyWallet
}

const ETH_MULTIPLIER = '1000000000000000000'
const ethereum = makeWallet('ethereum', 'ETH', ETH_ADDRESS, ETH_MULTIPLIER)
const bitcoin = makeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000')
// Rango answers this route with a minimum and a null maximum
const sonic = makeWallet('sonic', 'S', ETH_ADDRESS, ETH_MULTIPLIER)
// Rango lists Celo, with no route from Ethereum
const celo = makeWallet('celo', 'CELO', ETH_ADDRESS, ETH_MULTIPLIER)

describe('Rango limits (live)', function () {
  this.timeout(120000)
  const rangoApiKey = process.env.RANGO_API_KEY ?? ''

  before(function () {
    if (rangoApiKey === '') {
      console.log('    skipped: RANGO_API_KEY is not set')
      this.skip()
    }
  })

  const quote = async (
    toWallet: EdgeCurrencyWallet,
    nativeAmount: string
  ): Promise<EdgeSwapQuote> => {
    const request: EdgeSwapRequest = {
      fromWallet: ethereum,
      toWallet,
      fromTokenId: null,
      toTokenId: null,
      nativeAmount,
      quoteFor: 'from'
    }
    const log = Object.assign(() => {}, { warn: console.log, error: () => {} })
    const opts = ({
      initOptions: { rangoApiKey },
      log,
      io: { fetch }
    } as unknown) as EdgeCorePluginOptions
    return await makeRangoPlugin(opts).fetchSwapQuote(request, undefined, {
      infoPayload: {}
    })
  }

  const catchError = async (promise: Promise<unknown>): Promise<unknown> =>
    await promise.then(
      () => undefined,
      (error: unknown) => error
    )

  it('quotes a route limited on one side', async function () {
    const { toNativeAmount } = await quote(sonic, '100000000000000000')
    assert.isAbove(Number(toNativeAmount), 0)
  })

  it('names the minimum for a tiny amount', async function () {
    const error = await catchError(quote(bitcoin, '100000000000'))
    const nativeMin = asMaybeSwapBelowLimitError(error)?.nativeMin ?? '0'
    assert.isAbove(Number(nativeMin), 100000000000, String(error))
  })

  it('says a huge amount is too large', async function () {
    const error = await catchError(quote(bitcoin, '100000000000000000000000'))
    assert.exists(asMaybeSwapAboveLimitError(error), String(error))
  })

  it('says a pair it cannot route is unsupported', async function () {
    const error = await catchError(quote(celo, '100000000000000000'))
    assert.exists(asMaybeSwapCurrencyError(error), String(error))
  })
})
