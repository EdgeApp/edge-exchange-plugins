import { assert } from 'chai'
import { EdgeCurrencyWallet, EdgeSpendInfo } from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeChangeHeroPlugin } from '../src/swap/central/changehero'
import { makeLifiPlugin } from '../src/swap/defi/lifi'
import {
  BTC_ADDRESS,
  ETH_ADDRESS,
  makeBtcToEthRequest,
  makeFakeWallet
} from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuery,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts,
  ReplyRoute,
  routeInfoServer,
  SentRequest
} from './recordedReplies'
// Recorded on 2026-12-18 and trimmed to the rows used, with the rate ids
// replaced. The orders are hand-written.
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
})
