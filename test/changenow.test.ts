import { assert } from 'chai'
import {
  asMaybeSwapAboveLimitError,
  asMaybeSwapBelowLimitError,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeChangeNowPlugin } from '../src/swap/central/changenow'
import {
  BTC_ADDRESS,
  ETH_ADDRESS,
  makeBtcToEthRequest,
  makeBtcToUsdcRequest,
  makeFakeWallet,
  makeMaxBtcToEthRequest,
  makeUsdcToBtcRequest,
  makeXrpToEthRequest,
  makeZcashWallet,
  TOKEN_DEPOSIT_ADDRESS,
  USDC_TOKEN_ID,
  XRP_DEPOSIT_ADDRESS,
  ZCASH_TRANSPARENT_ADDRESS
} from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuery,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts,
  RecordedReply,
  ReplyRoute,
  requireFresh,
  SentRequest
} from './recordedReplies'
// Recorded on 2026-12-18 and trimmed to the rows used, with the rate ids
// replaced. The orders and the USDC row are hand-written.
import changenowReplies from './recordedReplies/changenow.json'

const INIT_OPTIONS = { apiKey: 'test-key' }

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

const getEstimates = (
  sent: SentRequest[]
): Array<ReturnType<typeof getQuery>> =>
  sent
    .filter(
      ({ uri }) => new URL(uri).pathname === '/v2/exchange/estimated-amount'
    )
    .map(getQuery)

/** The distinct pairs the range, estimate and order requests ask for. */
const getPairs = (sent: SentRequest[]): string[] => {
  const pairs = sent
    .filter(({ uri }) => new URL(uri).pathname !== '/v2/exchange/currencies')
    .map(({ uri, body }) => {
      const params =
        body == null ? new URL(uri).searchParams : new URLSearchParams(body)
      const get = (key: string): string => String(params.get(key))
      const from = `${get('fromNetwork')}:${get('fromCurrency')}`
      return `${from} to ${get('toNetwork')}:${get('toCurrency')}`
    })
  return Array.from(new Set(pairs))
}

const DEPOSIT_ADDRESS = 'bc1qchangenowdepositaddress0000000000000000'

/** A hand-written order, in the shape of the ones in `changenow.json`. */
const makeOrder = (fields: object): RecordedReply => ({
  status: 200,
  body: {
    id: 'order-1',
    fromAmount: 0.01,
    toAmount: 0.29850033,
    payinAddress: DEPOSIT_ADDRESS,
    payinExtraId: null,
    ...fields
  }
})

/** The recorded estimate, with another expiry. */
const makeEstimate = (validUntil: Date): RecordedReply => ({
  status: 200,
  body: {
    ...changenowReplies.estimateBtcToEthFixedRate.body,
    validUntil: validUntil.toISOString()
  }
})

/** The plugin with no asset list loaded yet. */
const makeFreshPlugin: typeof makeChangeNowPlugin = opts =>
  requireFresh(
    require.resolve('../src/swap/central/changenow')
  ).makeChangeNowPlugin(opts)

const quoteWith = async (
  route: ReplyRoute,
  request: EdgeSwapRequest,
  sent: SentRequest[] = []
): ReturnType<EdgeSwapPlugin['fetchSwapQuote']> =>
  await makeChangeNowPlugin(
    makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
  ).fetchSwapQuote(request, undefined, { infoPayload: {} })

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

    const spendLog: EdgeSpendInfo[] = []
    const quote = await plugin.fetchSwapQuote(
      {
        ...makeBtcToEthRequest('from', { spendLog }),
        nativeAmount: '11460'
      },
      undefined,
      { infoPayload: {} }
    )
    assert.equal(quote.fromNativeAmount, '11460')
    assert.equal(quote.isEstimate, false)
    const estimates = getEstimates(sent)
    assert.equal(estimates.length, 1)
    assert.deepInclude(estimates[0], {
      flow: 'fixed-rate',
      fromAmount: '0.0001146',
      type: 'direct',
      useRateId: 'true'
    })
    const orders = getOrders(sent)
    assert.equal(orders.length, 1)
    assert.deepInclude(orders[0].body, {
      flow: 'fixed-rate',
      fromAmount: '0.0001146',
      toAmount: '',
      type: 'direct',
      address: ETH_ADDRESS,
      refundAddress: BTC_ADDRESS,
      rateId: 'rate-1'
    })
    assert.deepEqual(
      spendLog.map(spendInfo => spendInfo.spendTargets),
      [
        [
          {
            nativeAmount: '11460',
            publicAddress: changenowReplies.orderBtcToEth.body.payinAddress
          }
        ]
      ]
    )
    assert.deepEqual(getPairs(sent), ['btc:BTC to eth:ETH'])
  })

  it('#780486 quotes BTC to PulseChain and rejects the reverse', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const bitcoin = makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000', {
      spendLog
    })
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
    assert.deepInclude(orders[0].body, {
      flow: 'standard',
      fromAmount: '0.0005',
      toAmount: '',
      type: 'direct',
      address: ETH_ADDRESS,
      refundAddress: BTC_ADDRESS
    })
    const estimates = getEstimates(toPulseSent)
    assert.equal(estimates.length, 1)
    assert.deepInclude(estimates[0], {
      flow: 'standard',
      fromAmount: '0.0005',
      type: 'direct'
    })
    assert.deepEqual(
      spendLog.map(spendInfo => spendInfo.spendTargets),
      [
        [
          {
            nativeAmount: '50000',
            publicAddress: changenowReplies.orderBtcToPls.body.payinAddress
          }
        ]
      ]
    )
    assert.deepEqual(getPairs(toPulseSent), ['btc:BTC to pulse:PLS'])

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
    assert.deepEqual(getPairs(fromPulseSent), ['pulse:PLS to btc:BTC'])
  })

  it('pays what the order asks for a receive amount', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const sent: SentRequest[] = []
    const validUntil = new Date(Date.now() + 10 * 60 * 1000)
    const quote = await quoteWith(
      makeRoute({
        range: {},
        estimate: { 'fixed-rate': makeEstimate(validUntil) },
        order: makeOrder({ fromAmount: 0.0067, toAmount: 0.2 })
      }),
      makeBtcToEthRequest('to', { networkFee: '1700', spendLog }),
      sent
    )
    assert.equal(quote.fromNativeAmount, '670000')
    assert.equal(quote.toNativeAmount, '200000000000000000')
    assert.equal(quote.networkFee.nativeAmount, '1700')
    assert.equal(quote.expirationDate?.valueOf(), validUntil.valueOf())
    const orders = getOrders(sent)
    assert.equal(orders.length, 1)
    assert.deepInclude(orders[0].body, {
      flow: 'fixed-rate',
      fromAmount: '',
      toAmount: '0.2',
      type: 'reverse',
      address: ETH_ADDRESS,
      refundAddress: BTC_ADDRESS,
      rateId: 'rate-1'
    })
    assert.deepEqual(
      spendLog.map(({ memos, spendTargets }) => ({ memos, spendTargets })),
      [
        {
          memos: [],
          spendTargets: [
            { nativeAmount: '670000', publicAddress: DEPOSIT_ADDRESS }
          ]
        }
      ]
    )
  })

  it('pays a token swap in the token, from either amount field', async function () {
    for (const quoteFor of ['from', 'to'] as const) {
      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRequest[] = []
      const quote = await quoteWith(
        makeRoute({
          range: {
            'fixed-rate': {
              status: 200,
              body: { minAmount: 1, maxAmount: 50000 }
            }
          },
          estimate: {
            'fixed-rate': changenowReplies.estimateBtcToEthFixedRate
          },
          order: makeOrder({
            fromAmount: 250,
            toAmount: 0.005,
            payinAddress: TOKEN_DEPOSIT_ADDRESS
          })
        }),
        makeUsdcToBtcRequest(quoteFor, { networkFee: '1700', spendLog }),
        sent
      )
      assert.equal(quote.fromNativeAmount, '250000000')
      assert.equal(quote.toNativeAmount, '500000')
      assert.equal(quote.networkFee.nativeAmount, '1700')
      assert.deepEqual(getPairs(sent), ['eth:usdc to btc:BTC'])
      const orders = getOrders(sent)
      assert.equal(orders.length, 1)
      assert.deepInclude(orders[0].body, {
        fromAmount: quoteFor === 'from' ? '250' : '',
        toAmount: quoteFor === 'from' ? '' : '0.005',
        address: BTC_ADDRESS,
        refundAddress: ETH_ADDRESS
      })
      assert.deepEqual(
        spendLog.map(({ memos, spendTargets, tokenId }) => ({
          memos,
          spendTargets,
          tokenId
        })),
        [
          {
            memos: [],
            tokenId: USDC_TOKEN_ID,
            spendTargets: [
              {
                nativeAmount: '250000000',
                publicAddress: TOKEN_DEPOSIT_ADDRESS
              }
            ]
          }
        ],
        quoteFor
      )
    }
  })

  it('shows a token payout in the decimals of the token', async function () {
    const sent: SentRequest[] = []
    const quote = await quoteWith(
      makeRoute({
        range: { 'fixed-rate': changenowReplies.rangeBtcToEthFixedRate },
        estimate: { 'fixed-rate': changenowReplies.estimateBtcToEthFixedRate },
        order: makeOrder({ toAmount: 449.123456 })
      }),
      makeBtcToUsdcRequest(),
      sent
    )
    assert.equal(quote.fromNativeAmount, '1000000')
    assert.equal(quote.toNativeAmount, '449123456')
    assert.deepEqual(getPairs(sent), ['btc:BTC to eth:usdc'])
  })

  it('uses the transparent address of a Zcash wallet', async function () {
    const route = makeRoute({
      range: { 'fixed-rate': changenowReplies.rangeBtcToEthFixedRate },
      estimate: { 'fixed-rate': changenowReplies.estimateBtcToEthFixedRate },
      order: makeOrder({})
    })
    const toZcash: SentRequest[] = []
    await quoteWith(
      route,
      { ...makeBtcToEthRequest('from'), toWallet: makeZcashWallet() },
      toZcash
    )
    assert.equal(getOrders(toZcash)[0].body.address, ZCASH_TRANSPARENT_ADDRESS)
    const fromZcash: SentRequest[] = []
    await quoteWith(
      route,
      { ...makeBtcToEthRequest('from'), fromWallet: makeZcashWallet() },
      fromZcash
    )
    assert.equal(
      getOrders(fromZcash)[0].body.refundAddress,
      ZCASH_TRANSPARENT_ADDRESS
    )
  })

  it('sends the deposit tag as a memo, from either amount field', async function () {
    for (const quoteFor of ['from', 'to'] as const) {
      const spendLog: EdgeSpendInfo[] = []
      await quoteWith(
        makeRoute({
          range: {
            'fixed-rate': {
              status: 200,
              body: { minAmount: 1, maxAmount: 500 }
            }
          },
          estimate: {
            'fixed-rate': changenowReplies.estimateBtcToEthFixedRate
          },
          order: makeOrder({
            fromAmount: 2.5,
            toAmount: 0.2,
            payinAddress: XRP_DEPOSIT_ADDRESS,
            payinExtraId: '104729'
          })
        }),
        {
          ...makeXrpToEthRequest({ spendLog }),
          ...(quoteFor === 'to'
            ? { nativeAmount: '200000000000000000', quoteFor }
            : {})
        }
      )
      assert.deepEqual(
        spendLog.map(({ memos, spendTargets }) => ({ memos, spendTargets })),
        [
          {
            memos: [{ type: 'number', value: '104729' }],
            spendTargets: [
              {
                nativeAmount: '2500000',
                publicAddress: XRP_DEPOSIT_ADDRESS
              }
            ]
          }
        ],
        quoteFor
      )
    }
  })

  it('ignores a blank deposit tag, from either amount field', async function () {
    const spendLog: EdgeSpendInfo[] = []
    for (const quoteFor of ['from', 'to'] as const) {
      await quoteWith(
        makeRoute({
          range: { 'fixed-rate': changenowReplies.rangeBtcToEthFixedRate },
          estimate: {
            'fixed-rate': changenowReplies.estimateBtcToEthFixedRate
          },
          order: makeOrder({ payinExtraId: '' })
        }),
        makeBtcToEthRequest(quoteFor, { spendLog })
      )
    }
    assert.deepEqual(
      spendLog.map(({ memos }) => memos),
      [[], []]
    )
  })

  it('reports the maximum when neither flow takes the amount, and quotes it', async function () {
    const route = makeRoute({
      range: {
        'fixed-rate': changenowReplies.rangeBtcToEthFixedRate,
        // The recorded standard flow has no maximum:
        standard: { status: 200, body: { minAmount: 0.0000197, maxAmount: 6 } }
      },
      estimate: { 'fixed-rate': changenowReplies.estimateBtcToEthFixedRate },
      order: makeOrder({ fromAmount: 6.6500192, toAmount: 198 })
    })
    const spendLog: EdgeSpendInfo[] = []
    const request = makeBtcToEthRequest('from', { spendLog })
    const sent: SentRequest[] = []
    const error = await getQuoteError(
      quoteWith(route, { ...request, nativeAmount: '665001921' }, sent)
    )
    const limitError = asMaybeSwapAboveLimitError(error)
    assert.equal(limitError?.nativeMax, '665001920', String(error))
    assert.equal(limitError?.direction, 'from')
    assert.deepEqual(getOrders(sent), [])
    assert.deepEqual(spendLog, [])

    const quote = await quoteWith(
      route,
      { ...request, nativeAmount: '665001920' },
      sent
    )
    assert.equal(quote.fromNativeAmount, '665001920')
    assert.deepEqual(
      getOrders(sent).map(({ body }) => body.fromAmount),
      ['6.6500192']
    )
    assert.deepEqual(
      spendLog.map(spendInfo => spendInfo.spendTargets),
      [[{ nativeAmount: '665001920', publicAddress: DEPOSIT_ADDRESS }]]
    )
  })

  it('makes no spend when the order fails', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const range = changenowReplies.rangeBtcToEthFixedRate
    const estimate = changenowReplies.estimateBtcToEthFixedRate
    const error = await getQuoteError(
      quoteWith(
        makeRoute({
          range: { 'fixed-rate': range, standard: range },
          estimate: { 'fixed-rate': estimate, standard: estimate },
          order: { status: 503, body: { message: 'Try later' } }
        }),
        makeBtcToEthRequest('from', { spendLog })
      )
    )
    assert.equal(error.name, 'Error')
    assert.include(error.message, 'error code 503')
    assert.deepEqual(spendLog, [])
  })

  it('gives an order whose rate has just run out 30 seconds', async function () {
    const quote = await quoteWith(
      makeRoute({
        range: { 'fixed-rate': changenowReplies.rangeBtcToEthFixedRate },
        estimate: { 'fixed-rate': makeEstimate(new Date(Date.now() - 1000)) },
        order: makeOrder({})
      }),
      makeBtcToEthRequest('from')
    )
    assert.closeTo(
      quote.expirationDate?.valueOf() ?? 0,
      Date.now() + 30000,
      5000
    )
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/546
  it.skip('shows the amounts the order holds', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const route = makeRoute({
      range: { 'fixed-rate': changenowReplies.rangeBtcToEthFixedRate },
      estimate: { 'fixed-rate': changenowReplies.estimateBtcToEthFixedRate },
      order: makeOrder({ fromAmount: 0.008, toAmount: 0.15 })
    })
    for (const quoteFor of ['from', 'to'] as const) {
      const quote = await quoteWith(
        route,
        makeBtcToEthRequest(quoteFor, { spendLog })
      )
      assert.equal(quote.fromNativeAmount, '800000', quoteFor)
      assert.equal(quote.toNativeAmount, '150000000000000000', quoteFor)
    }
    assert.deepEqual(
      spendLog.map(({ spendTargets: [target] }) => target.nativeAmount),
      ['800000', '800000']
    )
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/547
  it.skip('reports the limits of a pair that only the standard flow serves', async function () {
    const route = makeRoute({
      range: {
        'fixed-rate': changenowReplies.rangeNoFixedRate,
        standard: changenowReplies.rangeBtcToPlsStandard
      },
      estimate: {}
    })
    const request = { ...makeBtcToEthRequest('from'), toWallet: pulsechain }
    const above = await getQuoteError(
      quoteWith(route, { ...request, nativeAmount: '78931' })
    )
    assert.equal(asMaybeSwapAboveLimitError(above)?.nativeMax, '78930')
    const below = await getQuoteError(
      quoteWith(route, { ...request, nativeAmount: '1759' })
    )
    assert.equal(asMaybeSwapBelowLimitError(below)?.nativeMin, '1760')
  })

  it('pays the balance less the fee for MAX', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const sent: SentRequest[] = []
    const quote = await quoteWith(
      makeRoute({
        range: { 'fixed-rate': changenowReplies.rangeBtcToEthFixedRate },
        estimate: { 'fixed-rate': changenowReplies.estimateBtcToEthFixedRate },
        order: makeOrder({})
      }),
      makeMaxBtcToEthRequest(spendLog),
      sent
    )
    assert.equal(quote.fromNativeAmount, '1000000')
    const orders = getOrders(sent)
    assert.equal(orders[orders.length - 1].body.fromAmount, '0.01')
    assert.deepEqual(
      spendLog.map(spendInfo => spendInfo.spendTargets),
      [[{ nativeAmount: '1000000', publicAddress: DEPOSIT_ADDRESS }]]
    )
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/554
  it.skip('creates one order for a MAX quote', async function () {
    const sent: SentRequest[] = []
    await quoteWith(
      makeRoute({
        range: { 'fixed-rate': changenowReplies.rangeBtcToEthFixedRate },
        estimate: { 'fixed-rate': changenowReplies.estimateBtcToEthFixedRate },
        order: makeOrder({})
      }),
      makeMaxBtcToEthRequest(),
      sent
    )
    assert.equal(getOrders(sent).length, 1)
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/548
  it.skip('uses whole units of a token with fewer decimals', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const route = makeRoute({
      range: {
        'fixed-rate': {
          status: 200,
          body: { minAmount: 20.12345678, maxAmount: 9000.12345678 }
        },
        standard: changenowReplies.rangeNoFixedRate
      },
      estimate: { 'fixed-rate': changenowReplies.estimateBtcToEthFixedRate },
      order: makeOrder({ fromAmount: 250.12345678, toAmount: 0.005 })
    })
    const request = makeUsdcToBtcRequest('from')
    const below = await getQuoteError(
      quoteWith(route, { ...request, nativeAmount: '1000000' })
    )
    assert.equal(asMaybeSwapBelowLimitError(below)?.nativeMin, '20123457')
    const above = await getQuoteError(
      quoteWith(route, { ...request, nativeAmount: '9999000000' })
    )
    assert.equal(asMaybeSwapAboveLimitError(above)?.nativeMax, '9000123456')

    await quoteWith(route, makeUsdcToBtcRequest('to', { spendLog }))
    assert.match(spendLog[0].spendTargets[0].nativeAmount ?? '', /^\d+$/)
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/555
  it.skip('sends a numeric deposit tag as a memo', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const range = { status: 200, body: { minAmount: 1, maxAmount: 500 } }
    await quoteWith(
      makeRoute({
        range: { 'fixed-rate': range, standard: range },
        estimate: {
          'fixed-rate': changenowReplies.estimateBtcToEthFixedRate,
          standard: changenowReplies.estimateBtcToEthFixedRate
        },
        order: makeOrder({ fromAmount: 2.5, payinExtraId: 104729 })
      }),
      makeXrpToEthRequest({ spendLog })
    )
    assert.deepEqual(spendLog[0].memos, [{ type: 'number', value: '104729' }])
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/562
  it.skip('reports a receive amount that is too small as below the limit', async function () {
    const error = await getQuoteError(
      quoteWith(
        makeRoute({
          range: { 'fixed-rate': changenowReplies.rangeBtcToEthFixedRate },
          estimate: {
            'fixed-rate': {
              status: 400,
              body: { error: 'deposit_too_small', message: 'Out of min amount' }
            }
          }
        }),
        { ...makeBtcToEthRequest('to'), nativeAmount: '1000000000' }
      )
    )
    assert.equal(asMaybeSwapBelowLimitError(error)?.direction, 'to')
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/563
  it.skip('does not report a failed asset list as an unsupported pair', async function () {
    const error = await getQuoteError(
      makeFreshPlugin(
        makeFakeOpts(
          makeFakeFetch(() => ({ status: 503, body: 'Try later' })),
          INIT_OPTIONS
        )
      ).fetchSwapQuote(makeUsdcToBtcRequest('from'), undefined, {
        infoPayload: {}
      })
    )
    assert.notEqual(error.name, 'SwapCurrencyError')
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/563
  it.skip('does not report a partner that is down as an unsupported pair', async function () {
    const down = { status: 503, body: { error: 'service_unavailable' } }
    const error = await getQuoteError(
      quoteWith(
        makeRoute({
          range: { 'fixed-rate': down, standard: down },
          estimate: {}
        }),
        makeBtcToEthRequest('from')
      )
    )
    assert.notEqual(error.name, 'SwapCurrencyError')
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/564
  it.skip('quotes MAX when only the network fee is above the maximum', async function () {
    const quote = await quoteWith(
      makeRoute({
        range: {
          'fixed-rate': changenowReplies.rangeBtcToEthFixedRate,
          standard: changenowReplies.rangeBtcToEthFixedRate
        },
        estimate: { 'fixed-rate': changenowReplies.estimateBtcToEthFixedRate },
        order: makeOrder({ fromAmount: 6.6500192 })
      }),
      makeMaxBtcToEthRequest(undefined, '665001920')
    )
    assert.equal(quote.fromNativeAmount, '665001920')
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/565
  it.skip('creates no second order when the first one fails', async function () {
    const range = changenowReplies.rangeBtcToEthFixedRate
    const estimate = changenowReplies.estimateBtcToEthFixedRate
    const sent: SentRequest[] = []
    await getQuoteError(
      quoteWith(
        makeRoute({
          range: { 'fixed-rate': range, standard: range },
          estimate: { 'fixed-rate': estimate, standard: estimate },
          order: { status: 503, body: { message: 'Try later' } }
        }),
        makeBtcToEthRequest('from'),
        sent
      )
    )
    assert.deepEqual(
      getOrders(sent).map(({ body }) => body.flow),
      ['fixed-rate']
    )
  })
})
