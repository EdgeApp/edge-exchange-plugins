import { assert } from 'chai'
import { EdgeSpendInfo } from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeExolixPlugin } from '../src/swap/central/exolix'
import {
  BTC_ADDRESS,
  ETH_ADDRESS,
  makeBtcToEthRequest
} from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuery,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts,
  ReplyRoute,
  routeEdgeRates,
  SentRequest
} from './recordedReplies'
// The rate replies were recorded on 2026-12-18. The orders are hand-written.
import exolixReplies from './recordedReplies/exolix.json'

const INIT_OPTIONS = { apiKey: 'test-key' }

const route: ReplyRoute = (uri, body) => {
  const { pathname, searchParams } = new URL(uri)
  if (pathname === '/api/v2/rate') {
    return searchParams.has('withdrawalAmount')
      ? exolixReplies.rateTo
      : exolixReplies.rateFrom
  }
  if (pathname === '/api/v2/transactions') {
    return body.withdrawalAmount != null
      ? exolixReplies.orderTo
      : exolixReplies.orderFrom
  }
  return routeEdgeRates(uri, body)
}

describe('exolix', function () {
  afterEach(assertNoUnexpectedRequests)

  it('#780482 quotes from either amount field', async function () {
    const sent: SentRequest[] = []
    const spendLog: EdgeSpendInfo[] = []
    const plugin = makeExolixPlugin(
      makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
    )

    const fromQuote = await plugin.fetchSwapQuote(
      makeBtcToEthRequest('from', { spendLog }),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(fromQuote.fromNativeAmount, '1000000')
    assert.equal(fromQuote.toNativeAmount, '288541000000000000')

    const toQuote = await plugin.fetchSwapQuote(
      makeBtcToEthRequest('to', { spendLog }),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(toQuote.fromNativeAmount, '693152')
    assert.equal(toQuote.toNativeAmount, '200000000000000000')

    const isEdgeRates = ({ uri }: SentRequest): boolean =>
      uri.endsWith('/v2/exchangeRates')
    const edgeRatesSent = sent.filter(isEdgeRates)
    const exolixSent = sent.filter(request => !isEdgeRates(request))
    assert.equal(exolixSent.length, 4)
    const [fromRate, fromOrder, toRate, toOrder] = exolixSent
    const ratePair = {
      coinFrom: 'BTC',
      coinFromNetwork: 'BTC',
      coinTo: 'ETH',
      coinToNetwork: 'ETH'
    }
    const orderPair = {
      coinFrom: 'BTC',
      networkFrom: 'BTC',
      coinTo: 'ETH',
      networkTo: 'ETH',
      withdrawalAddress: ETH_ADDRESS,
      refundAddress: BTC_ADDRESS
    }
    assert.deepInclude(getQuery(fromRate), { ...ratePair, amount: '0.01' })
    assert.notProperty(getQuery(fromRate), 'withdrawalAmount')
    assert.deepInclude(fromOrder.body, { ...orderPair, amount: 0.01 })
    assert.notProperty(fromOrder.body, 'withdrawalAmount')
    assert.deepInclude(getQuery(toRate), {
      ...ratePair,
      withdrawalAmount: '0.2'
    })
    assert.deepInclude(toOrder.body, { ...orderPair, withdrawalAmount: 0.2 })

    // The USD limit is checked on the side the amount was entered for:
    assert.deepEqual(
      edgeRatesSent.map(request => request.body.data),
      [[{ currency_pair: 'BTC_iso:USD' }], [{ currency_pair: 'ETH_iso:USD' }]]
    )

    const publicAddress = exolixReplies.orderFrom.body.depositAddress
    assert.deepEqual(
      spendLog.map(spendInfo => spendInfo.spendTargets),
      [
        [{ nativeAmount: '1000000', publicAddress }],
        [{ nativeAmount: '693152', publicAddress }]
      ]
    )
  })

  it('#781127 logs an Exolix error as readable text', async function () {
    const warnings: string[] = []
    const plugin = makeExolixPlugin(
      makeFakeOpts(
        makeFakeFetch(
          (uri, body) =>
            routeEdgeRates(uri, body) ?? exolixReplies.rateUnknownPair
        ),
        INIT_OPTIONS,
        warnings
      )
    )

    const error = await getQuoteError(
      plugin.fetchSwapQuote(makeBtcToEthRequest('from'), undefined, {
        infoPayload: {}
      })
    )
    assert.equal(error.name, 'SwapCurrencyError')
    assert.notInclude(error.message, '[object Object]')
    assert.equal(warnings.length, 1)
    assert.include(warnings[0], 'Such exchange pair is not available')
    assert.notInclude(warnings[0], '[object Object]')
  })
})
