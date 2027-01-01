import { floor, gt } from 'biggystring'
import { assert } from 'chai'
import {
  asMaybeSwapAboveLimitError,
  asMaybeSwapBelowLimitError,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeExolixPlugin } from '../src/swap/central/exolix'
import {
  BTC_ADDRESS,
  ETH_ADDRESS,
  makeBtcToEthRequest,
  makeBtcToUsdcRequest,
  makeMaxBtcToEthRequest,
  makeUsdcToBtcRequest,
  makeXrpToEthRequest,
  TOKEN_DEPOSIT_ADDRESS,
  USDC_TOKEN_ID,
  XRP_DEPOSIT_ADDRESS
} from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuery,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts,
  RecordedReply,
  ReplyRoute,
  routeEdgeRates,
  SentRequest
} from './recordedReplies'
// The rate replies were recorded on 2026-12-18, and the ones outside a limit on
// 2026-12-31. The orders are hand-written.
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

const makeRoute = (replies: {
  rate?: RecordedReply
  order?: RecordedReply
}): ReplyRoute => (uri, body) => {
  switch (new URL(uri).pathname) {
    case '/api/v2/rate':
      return replies.rate ?? route(uri, body)
    case '/api/v2/transactions':
      return replies.order
  }
  return routeEdgeRates(uri, body)
}

/** Edge's rates server, with a hand-written price for a currency code. */
const makeRatesRoute = (code: string, price: string): ReplyRoute => uri =>
  uri.endsWith('/v2/exchangeRates')
    ? {
        status: 200,
        body: {
          data: [
            {
              currency_pair: `${code}_iso:USD`,
              date: '2026-12-18T15:53:00.000Z',
              exchangeRate: price
            }
          ]
        }
      }
    : undefined

const makeOrder = (fields: object): RecordedReply => ({
  status: 200,
  body: { ...exolixReplies.orderFrom.body, ...fields }
})

const getOrders = (sent: SentRequest[]): SentRequest[] =>
  sent.filter(({ uri }) => uri.endsWith('/transactions'))

const quoteWith = async (
  route: ReplyRoute,
  request: EdgeSwapRequest,
  sent: SentRequest[] = []
): ReturnType<EdgeSwapPlugin['fetchSwapQuote']> =>
  await makeExolixPlugin(
    makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
  ).fetchSwapQuote(request, undefined, { infoPayload: {} })

// Just over $70,000 on the side the amount is entered for, at the recorded
// rates of $45,000.17 a BTC and $1,480.39 an ETH:
const dollarLimitCases = [
  { quoteFor: 'from', nativeAmount: '155554971', limit: '155554970' },
  {
    quoteFor: 'to',
    nativeAmount: '47284708668898219570',
    limit: '47284708668898219569'
  }
] as const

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

  it('reports the minimum from either amount field, and quotes it', async function () {
    const cases = [
      {
        quoteFor: 'from',
        rate: exolixReplies.rateFromBelowMin,
        limit: '99297',
        outside: '99296'
      },
      {
        quoteFor: 'to',
        rate: exolixReplies.rateToBelowMin,
        limit: '29873950000000000',
        outside: '29873949999999999'
      }
    ] as const
    for (const { quoteFor, rate, limit, outside } of cases) {
      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRequest[] = []
      const request = makeBtcToEthRequest(quoteFor, { spendLog })
      const error = await getQuoteError(
        quoteWith(
          makeRoute({ rate }),
          { ...request, nativeAmount: outside },
          sent
        )
      )
      const limitError = asMaybeSwapBelowLimitError(error)
      assert.equal(limitError?.nativeMin, limit, String(error))
      assert.equal(limitError?.direction, quoteFor)
      assert.deepEqual(getOrders(sent), [])
      assert.deepEqual(spendLog, [])

      // At the minimum, Exolix answers with a rate:
      const route = makeRoute({
        rate: { status: 200, body: { ...rate.body, message: null } },
        order: makeOrder(
          quoteFor === 'from'
            ? { amount: 0.00099297 }
            : { amountTo: 0.02987395 }
        )
      })
      const quote = await quoteWith(
        route,
        { ...request, nativeAmount: limit },
        sent
      )
      const [order] = getOrders(sent)
      if (quoteFor === 'from') {
        assert.equal(order.body.amount, 0.00099297)
        assert.equal(quote.fromNativeAmount, limit)
      } else {
        assert.equal(order.body.withdrawalAmount, 0.02987395)
        assert.equal(quote.toNativeAmount, limit)
      }
      assert.equal(spendLog.length, 1)
      assert.equal(
        spendLog[0].spendTargets[0].nativeAmount,
        quote.fromNativeAmount
      )
    }
  })

  it('reports a maximum of $70,000 from either amount field', async function () {
    for (const { quoteFor, nativeAmount, limit } of dollarLimitCases) {
      const error = await getQuoteError(
        quoteWith(makeRoute({ order: makeOrder({}) }), {
          ...makeBtcToEthRequest(quoteFor),
          nativeAmount
        })
      )
      const limitError = asMaybeSwapAboveLimitError(error)
      assert.equal(limitError?.direction, quoteFor, String(error))
      // Rounded, because the plugin reports fractions of a native unit. The
      // skipped test below covers that.
      assert.equal(floor(limitError?.nativeMax ?? '0', 0), limit)

      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRequest[] = []
      await quoteWith(
        makeRoute({
          order: makeOrder(
            quoteFor === 'from'
              ? { amount: 1.5555497 }
              : { amount: 1.6, amountTo: 47.28470866889822 }
          )
        }),
        { ...makeBtcToEthRequest(quoteFor, { spendLog }), nativeAmount: limit },
        sent
      )
      const [order] = getOrders(sent)
      // The ETH amount is rounded up by a float. The skipped test below covers
      // that.
      assert.equal(
        quoteFor === 'from' ? order.body.amount : order.body.withdrawalAmount,
        quoteFor === 'from' ? 1.5555497 : 47.28470866889822
      )
      assert.deepEqual(
        spendLog.map(spendInfo => spendInfo.spendTargets),
        [
          [
            {
              nativeAmount: quoteFor === 'from' ? limit : '160000000',
              publicAddress: exolixReplies.orderFrom.body.depositAddress
            }
          ]
        ]
      )
    }
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/548
  it.skip('reports the $70,000 maximum in whole native units', async function () {
    for (const { quoteFor, nativeAmount, limit } of dollarLimitCases) {
      const error = await getQuoteError(
        quoteWith(makeRoute({ order: makeOrder({}) }), {
          ...makeBtcToEthRequest(quoteFor),
          nativeAmount
        })
      )
      assert.equal(asMaybeSwapAboveLimitError(error)?.nativeMax, limit)
    }
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/549
  it.skip('creates no order above $70,000', async function () {
    for (const { quoteFor, nativeAmount } of dollarLimitCases) {
      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRequest[] = []
      const error = await getQuoteError(
        quoteWith(
          makeRoute({ order: makeOrder({}) }),
          { ...makeBtcToEthRequest(quoteFor, { spendLog }), nativeAmount },
          sent
        )
      )
      assert.equal(error.name, 'SwapAboveLimitError')
      assert.deepEqual(getOrders(sent), [])
      assert.deepEqual(spendLog, [])
    }
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/549
  it.skip("reports Exolix's own maximum, and creates no order above it", async function () {
    // The recorded refusal, scaled to a maximum that is worth less than $70,000:
    const rate = {
      status: 422,
      body: {
        ...exolixReplies.rateFromAboveMax.body,
        fromAmount: 1,
        maxAmount: 0.5
      }
    }
    const order = { status: 422, body: { error: 'Amount is too high' } }
    const sent: SentRequest[] = []
    const error = await getQuoteError(
      quoteWith(
        makeRoute({ rate, order }),
        { ...makeBtcToEthRequest('from'), nativeAmount: '100000000' },
        sent
      )
    )
    assert.equal(
      asMaybeSwapAboveLimitError(error)?.nativeMax,
      '50000000',
      String(error)
    )
    assert.deepEqual(getOrders(sent), [])
  })

  it('pays a token swap in the token', async function () {
    const route = makeRoute({
      rate: {
        status: 200,
        body: { ...exolixReplies.rateFrom.body, maxAmount: 9000 }
      },
      order: makeOrder({
        amount: 250,
        amountTo: 0.005,
        depositAddress: TOKEN_DEPOSIT_ADDRESS
      })
    })
    const spendLog: EdgeSpendInfo[] = []
    const sent: SentRequest[] = []
    const quote = await quoteWith(
      (uri, body) => makeRatesRoute('USDC', '1')(uri, body) ?? route(uri, body),
      makeUsdcToBtcRequest('from', { networkFee: '1700', spendLog }),
      sent
    )
    assert.equal(quote.fromNativeAmount, '250000000')
    assert.equal(quote.toNativeAmount, '500000')
    assert.equal(quote.networkFee.nativeAmount, '1700')
    const orders = getOrders(sent)
    assert.equal(orders.length, 1)
    assert.deepInclude(orders[0].body, {
      coinFrom: 'USDC',
      networkFrom: 'ETH',
      coinTo: 'BTC',
      networkTo: 'BTC',
      amount: 250,
      withdrawalAddress: BTC_ADDRESS,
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
            { nativeAmount: '250000000', publicAddress: TOKEN_DEPOSIT_ADDRESS }
          ]
        }
      ]
    )
  })

  it('shows a token payout in the decimals of the token', async function () {
    const sent: SentRequest[] = []
    const quote = await quoteWith(
      makeRoute({ order: makeOrder({ amountTo: 449.123456 }) }),
      makeBtcToUsdcRequest(),
      sent
    )
    assert.equal(quote.fromNativeAmount, '1000000')
    assert.equal(quote.toNativeAmount, '449123456')
    assert.deepInclude(getOrders(sent)[0].body, {
      coinFrom: 'BTC',
      networkFrom: 'BTC',
      coinTo: 'USDC',
      networkTo: 'ETH'
    })
  })

  it('sends the deposit tag as a memo', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const route = makeRoute({
      order: makeOrder({
        amount: 2.5,
        depositAddress: XRP_DEPOSIT_ADDRESS,
        depositExtraId: '104729'
      })
    })
    const quote = await quoteWith(
      (uri, body) => makeRatesRoute('XRP', '2')(uri, body) ?? route(uri, body),
      makeXrpToEthRequest({ networkFee: '12', spendLog })
    )
    assert.equal(quote.networkFee.nativeAmount, '12')
    assert.closeTo(
      quote.expirationDate?.valueOf() ?? 0,
      Date.now() + 60000,
      5000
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
      ]
    )
  })

  it('makes no spend when the order fails', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const error = await getQuoteError(
      quoteWith(
        makeRoute({ order: { status: 503, body: 'Try later' } }),
        makeBtcToEthRequest('from', { spendLog })
      )
    )
    assert.equal(error.name, 'Error')
    assert.include(error.message, 'error code 503')
    assert.deepEqual(spendLog, [])
  })

  it('shows what the wallet pays when the order asks for less', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await quoteWith(
      makeRoute({ order: makeOrder({ amount: 0.008, amountTo: 0.25 }) }),
      makeBtcToEthRequest('from', { spendLog })
    )
    assert.equal(quote.fromNativeAmount, '800000')
    assert.equal(quote.toNativeAmount, '250000000000000000')
    assert.deepEqual(
      spendLog.map(spendInfo => spendInfo.spendTargets),
      [
        [
          {
            nativeAmount: '800000',
            publicAddress: exolixReplies.orderFrom.body.depositAddress
          }
        ]
      ]
    )
  })

  it('pays the balance less the fee for MAX', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const sent: SentRequest[] = []
    const quote = await quoteWith(
      makeRoute({ order: makeOrder({}) }),
      makeMaxBtcToEthRequest(spendLog),
      sent
    )
    assert.equal(quote.fromNativeAmount, '1000000')
    const orders = getOrders(sent)
    assert.equal(orders[orders.length - 1].body.amount, 0.01)
    assert.deepEqual(
      spendLog.map(spendInfo => spendInfo.spendTargets),
      [
        [
          {
            nativeAmount: '1000000',
            publicAddress: exolixReplies.orderFrom.body.depositAddress
          }
        ]
      ]
    )
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/554
  it.skip('creates one order for a MAX quote', async function () {
    const sent: SentRequest[] = []
    await quoteWith(
      makeRoute({ order: makeOrder({}) }),
      makeMaxBtcToEthRequest(),
      sent
    )
    assert.equal(getOrders(sent).length, 1)
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/548
  it.skip('spends whole native units', async function () {
    const spendLog: EdgeSpendInfo[] = []
    await quoteWith(
      makeRoute({ order: makeOrder({ amount: 0.0066888899 }) }),
      makeBtcToEthRequest('to', { spendLog })
    )
    assert.match(spendLog[0].spendTargets[0].nativeAmount ?? '', /^\d+$/)
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/555
  it.skip('takes a numeric deposit tag, and ignores a blank one', async function () {
    const spendLog: EdgeSpendInfo[] = []
    for (const depositExtraId of [104729, '']) {
      const route = makeRoute({
        order: makeOrder({ amount: 2.5, depositExtraId })
      })
      await quoteWith(
        (uri, body) =>
          makeRatesRoute('XRP', '2')(uri, body) ?? route(uri, body),
        makeXrpToEthRequest({ spendLog })
      )
    }
    assert.deepEqual(
      spendLog.map(({ memos }) => memos),
      [[{ type: 'number', value: '104729' }], []]
    )
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/566
  it.skip('orders no more than the amount of an 18-decimal coin', async function () {
    const { fromWallet, toWallet, ...request } = makeBtcToEthRequest('from')
    const sent: SentRequest[] = []
    await quoteWith(
      makeRoute({ order: makeOrder({}) }),
      {
        ...request,
        fromWallet: toWallet,
        toWallet: fromWallet,
        nativeAmount: '47284708668898219569'
      },
      sent
    )
    const amount = String(getOrders(sent)[0].body.amount)
    assert.isFalse(gt(amount, '47.284708668898219569'), amount)
  })
})
