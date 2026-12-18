import { assert } from 'chai'
import {
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapRequest
} from 'edge-core-js/types'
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

const fantomToEthereum: EdgeSwapRequest = {
  ...makeBtcToEthRequest('from'),
  fromWallet: makeFakeWallet(
    'fantom',
    'FTM',
    ETH_ADDRESS,
    '1000000000000000000'
  ),
  nativeAmount: '100000000000000000000'
}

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
    // Only the last order is the quote's. The plugin also creates one for the
    // whole balance, which is a bug that the skipped test below covers.
    const maxOrders = getCalls(sent, 'createFixTransaction')
    assert.equal(maxOrders[maxOrders.length - 1].body.params.amount, '0.019985')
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
    const toAmounts = getCalls(sent, 'createFixTransaction')
      .map(request => request.body.params.amountTo)
      .filter(amountTo => amountTo != null)
    assert.deepEqual(toAmounts, ['0.60144825'])
    assert.equal(toQuote.fromNativeAmount, maxQuote.fromNativeAmount)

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
    const sent: SentRequest[] = []
    const changehero = makeChangeHeroPlugin(
      makeFakeOpts(makeFakeFetch(route, sent), INIT_OPTIONS)
    )
    await getQuoteError(
      changehero.fetchSwapQuote(fantomToEthereum, undefined, {
        infoPayload: {}
      })
    )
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
    const quoteUris = lifiSent
      .map(request => new URL(request.uri))
      .filter(url => url.pathname === '/v1/quote')
    assert.equal(quoteUris.length, 1)
    assert.equal(quoteUris[0].searchParams.get('fromChain'), 'ftm')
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
    const plugin = makeChangeHeroPlugin(
      makeFakeOpts(makeFakeFetch(route), INIT_OPTIONS)
    )
    const error = await getQuoteError(
      plugin.fetchSwapQuote(fantomToEthereum, undefined, { infoPayload: {} })
    )
    assert.equal(error.name, 'SwapCurrencyError', error.message)
  })
})
