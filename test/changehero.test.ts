import { ceil, floor } from 'biggystring'
import { assert } from 'chai'
import {
  asMaybeSwapAboveLimitError,
  asMaybeSwapBelowLimitError,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeChangeHeroPlugin } from '../src/swap/central/changehero'
import { makeLifiPlugin } from '../src/swap/defi/lifi'
import { nativeToDenomination } from '../src/util/swapHelpers'
import {
  BTC_ADDRESS,
  ETH_ADDRESS,
  makeBtcToEthRequest,
  makeBtcToUsdcRequest,
  makeFakeWallet,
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
  requireFresh,
  routeInfoServer,
  SentRequest
} from './recordedReplies'
// Recorded on 2026-12-18 and trimmed to the rows used, with the rate ids
// replaced. The orders and the USDC row are hand-written.
import changeheroReplies from './recordedReplies/changehero.json'
// Hand-written in the shape of `lifiArcQuotes.json`: LI.FI no longer serves
// Fantom, so there is no live quote to record.
import lifiReplies from './recordedReplies/lifi.json'

const INIT_OPTIONS = { apiKey: 'test-key' }

const route: ReplyRoute = (uri, body) => {
  const { method, params } = body
  switch (method) {
    case 'getCurrenciesFull':
      return changeheroReplies.currencies
    case 'getFixRate':
      return params.from === 'FTM'
        ? changeheroReplies.rateUnsupportedPair
        : changeheroReplies.rateBtcToEth
    case 'createFixTransaction':
      if (params.amount === '0.02') return changeheroReplies.orderWholeBalance
      if (params.amount === '0.019985' || params.amountTo === '0.60144825') {
        return changeheroReplies.orderMax
      }
  }
}

const getCalls = (sent: SentRequest[], method: string): SentRequest[] =>
  sent.filter(request => request.body.method === method)

/** A wallet with 0.02 BTC, of which 0.000015 BTC pays the network fee. */
const makeMaxWallet = (spendLog?: EdgeSpendInfo[]): EdgeCurrencyWallet =>
  makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000', {
    balances: new Map([[null, '2000000']]),
    networkFee: '1500',
    spendLog
  })

// Not the Ethereum wallet's address, so the tests can tell the two apart:
const FTM_ADDRESS = '0x1B2c3D4e5F60718293a4B5c6D7e8F90123456789'

/** The recorded assets and rate, with a hand-written order reply. */
const makeOrderRoute = (order?: RecordedReply): ReplyRoute => (uri, body) =>
  body.method === 'createFixTransaction' ? order : route(uri, body)

const makeOrder = (fields: object): RecordedReply => ({
  status: 200,
  body: { result: { ...changeheroReplies.orderTo.body.result, ...fields } }
})

/** The plugin with no asset list loaded yet. */
const makeFreshPlugin: typeof makeChangeHeroPlugin = opts =>
  requireFresh(
    require.resolve('../src/swap/central/changehero')
  ).makeChangeHeroPlugin(opts)

const quoteWith = async (
  route: ReplyRoute,
  request: EdgeSwapRequest,
  sent: SentRequest[] = []
): ReturnType<EdgeSwapPlugin['fetchSwapQuote']> =>
  await makeChangeHeroPlugin(
    makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
  ).fetchSwapQuote(request, undefined, { infoPayload: {} })

// An amount just outside each limit of the recorded BTC to ETH rate:
const limitCases = [
  { quoteFor: 'from', isMin: true, limit: '77665', outside: '77664' },
  { quoteFor: 'from', isMin: false, limit: '308882572', outside: '308882573' },
  {
    quoteFor: 'to',
    isMin: true,
    limit: '23744323050000000',
    outside: '23744323049999999'
  },
  {
    quoteFor: 'to',
    isMin: false,
    limit: '94434564816000019500',
    outside: '94434564816000019501'
  }
] as const

const getLimit = (error: Error): string =>
  asMaybeSwapBelowLimitError(error)?.nativeMin ??
  asMaybeSwapAboveLimitError(error)?.nativeMax ??
  assert.fail(`not a limit error: ${String(error)}`)

describe('changehero', function () {
  afterEach(assertNoUnexpectedRequests)

  it('#780409 quotes MAX for the spendable balance, and its receive amount quotes back', async function () {
    const sent: SentRequest[] = []
    const plugin = makeChangeHeroPlugin(
      makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
    )
    const spendLog: EdgeSpendInfo[] = []
    const fromWallet = makeMaxWallet(spendLog)

    const maxQuote = await plugin.fetchSwapQuote(
      {
        ...makeBtcToEthRequest('from'),
        fromWallet,
        nativeAmount: '0',
        quoteFor: 'max'
      },
      undefined,
      { infoPayload: {} }
    )
    const pair = {
      from: 'BTC',
      to: 'ETH',
      chainFrom: 'bitcoin',
      chainTo: 'ethereum'
    }
    const order = {
      ...pair,
      address: ETH_ADDRESS,
      refundAddress: BTC_ADDRESS,
      rateId: 'rate-1'
    }
    // Only the last order is the quote's. The plugin also creates one for the
    // whole balance, which is a bug that the skipped test below covers.
    const maxOrders = getCalls(sent, 'createFixTransaction')
    assert.deepInclude(maxOrders[maxOrders.length - 1].body.params, {
      ...order,
      amount: '0.019985'
    })
    assert.equal(maxQuote.fromNativeAmount, '1998500')
    assert.equal(maxQuote.toNativeAmount, '601448250000000000')

    const toQuote = await plugin.fetchSwapQuote(
      {
        ...makeBtcToEthRequest('to'),
        fromWallet,
        nativeAmount: maxQuote.toNativeAmount
      },
      undefined,
      { infoPayload: {} }
    )
    const toOrders = getCalls(sent, 'createFixTransaction').filter(
      request => request.body.params.amountTo != null
    )
    assert.equal(toOrders.length, 1)
    assert.deepInclude(toOrders[0].body.params, {
      ...order,
      amountTo: '0.60144825'
    })
    assert.equal(toQuote.fromNativeAmount, maxQuote.fromNativeAmount)
    for (const request of getCalls(sent, 'getFixRate')) {
      assert.deepEqual(request.body.params, pair)
    }

    const { payinAddress } = changeheroReplies.orderMax.body.result
    const spendTargets = [
      { nativeAmount: '1998500', publicAddress: payinAddress }
    ]
    assert.deepEqual(
      spendLog.map(spendInfo => spendInfo.spendTargets),
      [spendTargets, spendTargets]
    )
  })

  it('#780412 rejects an unsupported pair without requesting a quote', async function () {
    const sent: SentRequest[] = []
    const plugin = makeChangeHeroPlugin(
      makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
    )

    const error = await getQuoteError(
      plugin.fetchSwapQuote(
        {
          ...makeBtcToEthRequest('from'),
          toWallet: makeFakeWallet(
            'zano',
            'ZANO',
            'ZxTestAddress',
            '1000000000000'
          )
        },
        undefined,
        { infoPayload: {} }
      )
    )
    assert.equal(error.name, 'SwapCurrencyError')
    assert.include(error.message, 'bitcoin:null to zano:null')
    assert.deepEqual(getCalls(sent, 'getFixRate'), [])
    assert.deepEqual(getCalls(sent, 'createFixTransaction'), [])
  })

  it('#780485 gives no Fantom quote, while LI.FI quotes the same pair', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const fantomToEthereum = {
      ...makeBtcToEthRequest('from'),
      fromWallet: makeFakeWallet(
        'fantom',
        'FTM',
        FTM_ADDRESS,
        '1000000000000000000',
        { spendLog }
      ),
      nativeAmount: '100000000000000000000'
    }
    const sent: SentRequest[] = []
    const changehero = makeChangeHeroPlugin(
      makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
    )
    const error = await getQuoteError(
      changehero.fetchSwapQuote(fantomToEthereum, undefined, {
        infoPayload: {}
      })
    )
    // The generic error is how the plugin reports ChangeHero's refusal until
    // issue 534 is fixed. The skipped test below covers that.
    if (error.name !== 'SwapCurrencyError') {
      assert.equal(error.message, 'ChangeHero returned error code 500')
    }
    assert.deepEqual(getCalls(sent, 'createFixTransaction'), [])

    const lifiSent: SentRequest[] = []
    const lifiRoute: ReplyRoute = uri => {
      if (new URL(uri).pathname === '/v1/quote') {
        return lifiReplies.quoteFtmToEth
      }
      return routeInfoServer(uri)
    }
    const quote = await makeLifiPlugin(
      makeFakeOpts(makeFakeFetch(lifiRoute, lifiSent), {})
    ).fetchSwapQuote(fantomToEthereum, undefined, { infoPayload: {} })
    assert.equal(quote.pluginId, 'lifi')
    assert.equal(quote.fromNativeAmount, fantomToEthereum.nativeAmount)
    assert.equal(quote.toNativeAmount, '20000000000000000')
    const quoteRequests = lifiSent.filter(
      request => new URL(request.uri).pathname === '/v1/quote'
    )
    assert.equal(quoteRequests.length, 1)
    const { action, estimate } = lifiReplies.quoteFtmToEth.body
    assert.deepInclude(getQuery(quoteRequests[0]), {
      fromChain: 'ftm',
      toChain: 'eth',
      fromToken: action.fromToken.address,
      toToken: action.toToken.address,
      fromAmount: fantomToEthereum.nativeAmount,
      fromAddress: FTM_ADDRESS,
      toAddress: ETH_ADDRESS
    })
    assert.equal(spendLog.length, 1)
    assert.deepEqual(spendLog[0].spendTargets, [
      {
        nativeAmount: fantomToEthereum.nativeAmount,
        publicAddress: estimate.approvalAddress
      }
    ])
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/535
  it.skip('creates no order for the whole balance on a MAX quote', async function () {
    const sent: SentRequest[] = []
    await makeChangeHeroPlugin(
      makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
    ).fetchSwapQuote(
      {
        ...makeBtcToEthRequest('from'),
        fromWallet: makeMaxWallet(),
        nativeAmount: '0',
        quoteFor: 'max'
      },
      undefined,
      { infoPayload: {} }
    )
    assert.deepEqual(
      getCalls(sent, 'createFixTransaction').map(
        request => request.body.params.amount
      ),
      ['0.019985']
    )
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/534
  it.skip('reports an unsupported pair as a SwapCurrencyError', async function () {
    // BTC to ETH, because the plugin's mapping can refuse Fantom by itself
    // without ever reading ChangeHero's reply.
    const refusingRoute: ReplyRoute = (uri, body) =>
      body.method === 'getFixRate'
        ? changeheroReplies.rateUnsupportedPair
        : route(uri, body)
    const plugin = makeChangeHeroPlugin(
      makeFakeOpts(makeFakeFetch(refusingRoute), INIT_OPTIONS)
    )
    const error = await getQuoteError(
      plugin.fetchSwapQuote(makeBtcToEthRequest('from'), undefined, {
        infoPayload: {}
      })
    )
    assert.equal(error.name, 'SwapCurrencyError', error.message)
  })

  it('reports all four limits, and quotes just inside each', async function () {
    for (const { quoteFor, isMin, limit, outside } of limitCases) {
      const name = `${quoteFor} ${limit}`
      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRequest[] = []
      const request = makeBtcToEthRequest(quoteFor, { spendLog })
      const error = await getQuoteError(
        quoteWith(makeOrderRoute(), { ...request, nativeAmount: outside }, sent)
      )
      const reported = isMin
        ? asMaybeSwapBelowLimitError(error)
        : asMaybeSwapAboveLimitError(error)
      assert.equal(reported?.direction, quoteFor, `${name}: ${error.name}`)
      // Rounded, because the plugin reports fractions of a satoshi. The
      // skipped test below covers that.
      const nativeLimit = getLimit(error)
      assert.equal(
        isMin ? ceil(nativeLimit, 0) : floor(nativeLimit, 0),
        limit,
        name
      )
      assert.deepEqual(getCalls(sent, 'createFixTransaction'), [], name)
      assert.deepEqual(spendLog, [], name)

      const large = nativeToDenomination(
        quoteFor === 'from' ? request.fromWallet : request.toWallet,
        limit,
        null
      )
      const [asked, held] =
        quoteFor === 'from'
          ? ['amount', 'amountExpectedFrom']
          : ['amountTo', 'amountExpectedTo']
      const quote = await quoteWith(
        makeOrderRoute(makeOrder({ [held]: large })),
        { ...request, nativeAmount: limit },
        sent
      )
      const [order] = getCalls(sent, 'createFixTransaction')
      assert.equal(order.body.params[asked], large, name)
      assert.equal(
        quoteFor === 'from' ? quote.fromNativeAmount : quote.toNativeAmount,
        limit,
        name
      )
      assert.equal(spendLog.length, 1, name)
      assert.equal(
        spendLog[0].spendTargets[0].nativeAmount,
        quote.fromNativeAmount,
        name
      )
    }
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/548
  it.skip('reports limits in whole native units', async function () {
    for (const { quoteFor, limit, outside } of limitCases) {
      const error = await getQuoteError(
        quoteWith(makeOrderRoute(), {
          ...makeBtcToEthRequest(quoteFor),
          nativeAmount: outside
        })
      )
      assert.equal(getLimit(error), limit)
    }
  })

  it('pays a token swap in the token', async function () {
    const usdcRate = {
      status: 200,
      body: {
        result: [
          {
            id: 'rate-1',
            minFrom: '1',
            maxFrom: '9000',
            minTo: '0',
            maxTo: '1'
          }
        ]
      }
    }
    const order = makeOrder({
      amountExpectedFrom: '250',
      amountExpectedTo: '0.005',
      payinAddress: TOKEN_DEPOSIT_ADDRESS
    })
    const spendLog: EdgeSpendInfo[] = []
    const sent: SentRequest[] = []
    const quote = await quoteWith(
      (uri, body) =>
        body.method === 'getFixRate'
          ? usdcRate
          : makeOrderRoute(order)(uri, body),
      makeUsdcToBtcRequest('from', { networkFee: '1700', spendLog }),
      sent
    )
    assert.equal(quote.fromNativeAmount, '250000000')
    assert.equal(quote.toNativeAmount, '500000')
    assert.equal(quote.networkFee.nativeAmount, '1700')
    const orders = getCalls(sent, 'createFixTransaction')
    assert.equal(orders.length, 1)
    assert.deepInclude(orders[0].body.params, {
      amount: '250',
      from: 'USDC',
      to: 'BTC',
      chainFrom: 'ethereum',
      chainTo: 'bitcoin',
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
            { nativeAmount: '250000000', publicAddress: TOKEN_DEPOSIT_ADDRESS }
          ]
        }
      ]
    )
  })

  it('shows a token payout in the decimals of the token', async function () {
    const sent: SentRequest[] = []
    const quote = await quoteWith(
      makeOrderRoute(
        makeOrder({
          amountExpectedFrom: '0.01',
          amountExpectedTo: '449.123456'
        })
      ),
      makeBtcToUsdcRequest(),
      sent
    )
    assert.equal(quote.fromNativeAmount, '1000000')
    assert.equal(quote.toNativeAmount, '449123456')
    const [order] = getCalls(sent, 'createFixTransaction')
    assert.deepInclude(order.body.params, {
      from: 'BTC',
      to: 'USDC',
      chainFrom: 'bitcoin',
      chainTo: 'ethereum'
    })
  })

  it('sends the deposit tag as a memo', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await quoteWith(
      makeOrderRoute(
        makeOrder({
          amountExpectedFrom: '2.5',
          payinAddress: XRP_DEPOSIT_ADDRESS,
          payinExtraId: '104729'
        })
      ),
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
    const request = makeBtcToEthRequest('from', { spendLog })
    const refused = await getQuoteError(
      quoteWith(
        makeOrderRoute({
          status: 200,
          body: { error: { code: -32603, message: 'Rate has expired' } }
        }),
        request
      )
    )
    assert.equal(refused.name, 'Error')
    assert.include(refused.message, 'Rate has expired')
    const failed = await getQuoteError(
      quoteWith(makeOrderRoute({ status: 503, body: 'Try later' }), request)
    )
    assert.include(failed.message, 'error code 503')
    assert.deepEqual(spendLog, [])
  })

  it('shows what the wallet pays when the order asks for less', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await quoteWith(
      makeOrderRoute(
        makeOrder({ amountExpectedFrom: '0.008', amountExpectedTo: 0.25 })
      ),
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
            publicAddress: changeheroReplies.orderTo.body.result.payinAddress
          }
        ]
      ]
    )
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/548
  it.skip('spends whole native units', async function () {
    const spendLog: EdgeSpendInfo[] = []
    await quoteWith(
      makeOrderRoute(makeOrder({ amountExpectedFrom: '0.0066888899' })),
      makeBtcToEthRequest('to', { spendLog })
    )
    assert.match(spendLog[0].spendTargets[0].nativeAmount ?? '', /^\d+$/)
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/555
  it.skip('takes a numeric deposit tag, and ignores a blank one', async function () {
    const spendLog: EdgeSpendInfo[] = []
    for (const payinExtraId of [104729, '']) {
      await quoteWith(
        makeOrderRoute(makeOrder({ amountExpectedFrom: '2.5', payinExtraId })),
        makeXrpToEthRequest({ spendLog })
      )
    }
    assert.deepEqual(
      spendLog.map(({ memos }) => memos),
      [[{ type: 'number', value: '104729' }], []]
    )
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
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/564
  it.skip('quotes MAX when only the network fee is above the maximum', async function () {
    const quote = await quoteWith(
      makeOrderRoute(makeOrder({ amountExpectedFrom: '3.08882572' })),
      makeMaxBtcToEthRequest(undefined, '308882572')
    )
    assert.equal(quote.fromNativeAmount, '308882572')
  })
})
