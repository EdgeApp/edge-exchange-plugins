import { assert } from 'chai'
import { after, afterEach, before, describe, it } from 'mocha'

import { makeExolixPlugin } from '../src/swap/central/exolix'
import { makeBtcToEthRequest } from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts,
  replaceGlobalFetch,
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
}

describe('exolix', function () {
  let restoreFetch: () => void
  before(function () {
    restoreFetch = replaceGlobalFetch(makeFakeFetch(routeEdgeRates))
  })
  after(function () {
    restoreFetch()
  })
  afterEach(assertNoUnexpectedRequests)

  it('#780482 quotes from either amount field', async function () {
    const sent: SentRequest[] = []
    const plugin = makeExolixPlugin(
      makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
    )

    const fromQuote = await plugin.fetchSwapQuote(
      makeBtcToEthRequest('from'),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(fromQuote.fromNativeAmount, '1000000')
    assert.equal(fromQuote.toNativeAmount, '288541000000000000')

    const toQuote = await plugin.fetchSwapQuote(
      makeBtcToEthRequest('to'),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(toQuote.fromNativeAmount, '693152')
    assert.equal(toQuote.toNativeAmount, '200000000000000000')

    assert.equal(sent.length, 4)
    const [fromRate, fromOrder, toRate, toOrder] = sent
    const fromParams = new URL(fromRate.uri).searchParams
    assert.equal(fromParams.get('amount'), '0.01')
    assert.isFalse(fromParams.has('withdrawalAmount'))
    assert.equal(fromOrder.body.amount, 0.01)
    assert.notProperty(fromOrder.body, 'withdrawalAmount')
    const toParams = new URL(toRate.uri).searchParams
    assert.equal(toParams.get('withdrawalAmount'), '0.2')
    assert.equal(toOrder.body.withdrawalAmount, 0.2)
  })

  it('#781127 logs an Exolix error as readable text', async function () {
    const warnings: string[] = []
    const plugin = makeExolixPlugin(
      makeFakeOpts(
        makeFakeFetch(() => exolixReplies.rateUnknownPair),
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
