import { assert } from 'chai'
import { after, afterEach, before, describe, it } from 'mocha'

import { makeChangeHeroPlugin } from '../src/swap/central/changehero'
import { makeExolixPlugin } from '../src/swap/central/exolix'
import { makeLifiPlugin } from '../src/swap/defi/lifi'
import {
  ETH_ADDRESS,
  makeBtcToEthRequest,
  makeFakeWallet
} from './fakeSwapWallets'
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
// Recorded on 2026-12-18 and trimmed to the rows used, with the rate ids
// replaced. The orders are hand-written.
import changeheroReplies from './recordedReplies/changehero.json'
import exolixReplies from './recordedReplies/exolix.json'

const INIT_OPTIONS = { apiKey: 'test-key' }

// The Exolix route answers only requests that name the receive amount, 0.2 ETH.
// The ChangeHero route does so for the order, because its other two requests
// carry no amount.
const exolixRoute: ReplyRoute = (uri, body) => {
  const { pathname, searchParams } = new URL(uri)
  if (pathname === '/api/v2/rate') {
    if (searchParams.get('withdrawalAmount') === '0.2') {
      return exolixReplies.rateTo
    }
  }
  if (pathname === '/api/v2/transactions') {
    if (body.withdrawalAmount === 0.2) return exolixReplies.orderTo
  }
}

const changeheroRoute: ReplyRoute = (uri, body) => {
  switch (body.method) {
    case 'getCurrenciesFull':
      return changeheroReplies.currencies
    case 'getFixRate':
      return changeheroReplies.rateBtcToEth
    case 'createFixTransaction':
      if (body.params.amountTo === '0.2') return changeheroReplies.orderTo
  }
}

describe('receive-side quotes', function () {
  let restoreFetch: () => void
  before(function () {
    restoreFetch = replaceGlobalFetch(makeFakeFetch(routeEdgeRates))
  })
  after(function () {
    restoreFetch()
  })
  afterEach(assertNoUnexpectedRequests)

  it('#790091 quotes a receive amount on two-sided providers only', async function () {
    const request = makeBtcToEthRequest('to')
    const twoSided = [
      makeExolixPlugin(makeFakeOpts(makeFakeFetch(exolixRoute), INIT_OPTIONS)),
      makeChangeHeroPlugin(
        makeFakeOpts(makeFakeFetch(changeheroRoute), INIT_OPTIONS)
      )
    ]
    for (const plugin of twoSided) {
      const quote = await plugin.fetchSwapQuote(request, undefined, {
        infoPayload: {}
      })
      assert.equal(
        quote.toNativeAmount,
        request.nativeAmount,
        plugin.swapInfo.pluginId
      )
    }

    // LI.FI serves Polygon to Ethereum, and the plugin's mapping has both, so
    // only the receive amount can be refused:
    const sent: SentRequest[] = []
    const error = await getQuoteError(
      makeLifiPlugin(
        makeFakeOpts(
          makeFakeFetch(() => undefined, sent),
          {}
        )
      ).fetchSwapQuote(
        {
          ...request,
          fromWallet: makeFakeWallet(
            'polygon',
            'POL',
            ETH_ADDRESS,
            '1000000000000000000'
          )
        },
        undefined,
        { infoPayload: {} }
      )
    )
    assert.equal(error.name, 'SwapCurrencyError')
    assert.deepEqual(sent, [])
  })
})
