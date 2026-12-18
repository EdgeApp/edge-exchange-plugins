import { assert } from 'chai'
import { asMaybeSwapBelowLimitError, EdgeSwapRequest } from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeChangeNowPlugin } from '../src/swap/central/changenow'
import {
  BTC_ADDRESS,
  ETH_ADDRESS,
  makeBtcToEthRequest,
  makeFakeWallet
} from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts,
  RecordedReply,
  ReplyRoute,
  SentRequest
} from './recordedReplies'
// Recorded on 2026-12-18 and trimmed to the rows used, with the rate ids
// replaced. The orders are hand-written.
import changenowReplies from './recordedReplies/changenow.json'

const INIT_OPTIONS = { apiKey: 'test-key' }

const bitcoin = makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000')
const pulsechain = makeFakeWallet(
  'pulsechain',
  'PLS',
  ETH_ADDRESS,
  '1000000000000000000'
)

/**
 * Answers the asset list, then the range and estimate replies by flow. A flow
 * left out of `replies` is an unexpected request.
 */
const makeRoute = (replies: {
  range: { [flow: string]: RecordedReply }
  estimate: { [flow: string]: RecordedReply }
  order?: RecordedReply
}): ReplyRoute => uri => {
  const { pathname, searchParams } = new URL(uri)
  const flow = searchParams.get('flow') ?? ''
  switch (pathname) {
    case '/v2/exchange/currencies':
      return changenowReplies.currencies
    case '/v2/exchange/range':
      return replies.range[flow]
    case '/v2/exchange/estimated-amount':
      return replies.estimate[flow]
    case '/v2/exchange':
      return replies.order
  }
}

const getOrders = (sent: SentRequest[]): SentRequest[] =>
  sent.filter(request => request.uri.endsWith('/v2/exchange'))

describe('changenow', function () {
  afterEach(assertNoUnexpectedRequests)

  it('#780421 reports the minimum of a below-minimum amount, and that minimum quotes', async function () {
    // The estimate was recorded for 0.01 BTC, not for the minimum. The plugin
    // reads only `rateId` and `validUntil` from it.
    const route = makeRoute({
      range: {
        'fixed-rate': changenowReplies.rangeBtcToEthFixedRate,
        standard: changenowReplies.rangeBtcToEthStandard
      },
      estimate: { 'fixed-rate': changenowReplies.estimateBtcToEthFixedRate },
      order: changenowReplies.orderBtcToEth
    })
    const sent: SentRequest[] = []
    const plugin = makeChangeNowPlugin(
      makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
    )

    const error = await getQuoteError(
      plugin.fetchSwapQuote(
        { ...makeBtcToEthRequest('from'), nativeAmount: '1000' },
        undefined,
        { infoPayload: {} }
      )
    )
    const limitError = asMaybeSwapBelowLimitError(error)
    assert.equal(limitError?.nativeMin, '11460', String(error))
    assert.equal(limitError?.direction, 'from')
    assert.deepEqual(getOrders(sent), [])

    const quote = await plugin.fetchSwapQuote(
      { ...makeBtcToEthRequest('from'), nativeAmount: '11460' },
      undefined,
      { infoPayload: {} }
    )
    assert.equal(quote.fromNativeAmount, '11460')
    assert.equal(quote.isEstimate, false)
    const [order] = getOrders(sent)
    assert.equal(order.body.flow, 'fixed-rate')
    assert.equal(order.body.fromAmount, '0.0001146')
    assert.equal(order.body.rateId, 'rate-1')
  })

  it('#780486 quotes BTC to PulseChain and rejects the reverse', async function () {
    const toPulse: EdgeSwapRequest = {
      fromWallet: bitcoin,
      fromTokenId: null,
      toWallet: pulsechain,
      toTokenId: null,
      nativeAmount: '50000',
      quoteFor: 'from'
    }
    const toPulseSent: SentRequest[] = []
    const toPulseRoute = makeRoute({
      range: {
        'fixed-rate': changenowReplies.rangeNoFixedRate,
        standard: changenowReplies.rangeBtcToPlsStandard
      },
      estimate: { standard: changenowReplies.estimateBtcToPlsStandard },
      order: changenowReplies.orderBtcToPls
    })
    const quote = await makeChangeNowPlugin(
      makeFakeOpts(makeFakeFetch(toPulseRoute, toPulseSent), INIT_OPTIONS)
    ).fetchSwapQuote(toPulse, undefined, { infoPayload: {} })
    assert.equal(quote.fromNativeAmount, '50000')
    assert.equal(quote.toNativeAmount, '4182293047755000000000000')
    assert.equal(quote.isEstimate, true)
    const orders = getOrders(toPulseSent)
    assert.equal(orders.length, 1)
    assert.equal(orders[0].body.toNetwork, 'pulse')

    // ChangeNOW now quotes this direction on its standard flow. Both flows
    // answer with the refusal recorded from the fixed-rate flow, to stand for a
    // pair ChangeNOW does not offer.
    const fromPulseSent: SentRequest[] = []
    const fromPulseRoute = makeRoute({
      range: {
        'fixed-rate': changenowReplies.rangeNoFixedRate,
        standard: changenowReplies.rangeNoFixedRate
      },
      estimate: {}
    })
    const error = await getQuoteError(
      makeChangeNowPlugin(
        makeFakeOpts(makeFakeFetch(fromPulseRoute, fromPulseSent), INIT_OPTIONS)
      ).fetchSwapQuote(
        {
          ...toPulse,
          fromWallet: pulsechain,
          toWallet: bitcoin,
          nativeAmount: '1000000000000000000000000'
        },
        undefined,
        { infoPayload: {} }
      )
    )
    assert.equal(error.name, 'SwapCurrencyError')
    assert.deepEqual(getOrders(fromPulseSent), [])
  })
})
