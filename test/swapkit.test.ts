import { assert } from 'chai'
import {
  asMaybeSwapBelowLimitError,
  EdgeCorePluginOptions,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { ethers } from 'ethers'
import { afterEach, describe, it } from 'mocha'

import UNISWAP_V2_ERC20_ABI from '../src/swap/defi/abi/UNISWAP_V2_ERC20_ABI'
import { makeSwapKitPlugin } from '../src/swap/defi/thorchain/swapkit'
import { makeSwapKitV3Plugin } from '../src/swap/defi/thorchain/swapkitV3'
import { assertApproval } from './evmCalls'
import {
  BTC_ADDRESS,
  ETH_ADDRESS,
  makeBtcToEthRequest,
  makeBtcToUsdcRequest,
  makeFakeWallet,
  makeMaxBtcToEthRequest,
  makeUsdcWallet,
  USDC_TOKEN_ID as USDC
} from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts,
  RecordedReply,
  ReplyRoute,
  routeInfoServer,
  SentRequest
} from './recordedReplies'

// The API needs a partner key, so these replies are hand-written in the shape
// of the examples in https://docs.swapkit.dev. The provider names are the ones
// the plugins look for. The docs now list others, which a skipped test covers.

const E18 = '1000000000000000000'
const FEE = '1700'
const VAULT = 'bc1qswapkitvaultaddress000000000000000000000'
const ROUTER = '0xe3985e6b61b814f7cdb188766562ba71b446b46d'
const APPROVAL = '0x62b54578b77d0ccfe74b4a009d9ecbc82777c9ff'
const CALL_DATA = '0x44bc937b0000000000000000000000000000000000000001'

const expiration = Math.floor(Date.now() / 1000) + 3600

interface Route {
  expectedBuyAmount: string
  providers: string[]
  [field: string]: unknown
}

const utxoRoute: Route = {
  routeId: 'route-1',
  providers: ['THORCHAIN'],
  expectedBuyAmount: '0.29912345',
  expectedBuyAmountMaxSlippage: '0.28416727',
  targetAddress: VAULT,
  inboundAddress: VAULT,
  expiration: String(expiration),
  memo: `=:e:${ETH_ADDRESS}:28416727:ej:75`,
  meta: { tags: [] }
}

const evmRoute: Route = {
  routeId: 'route-1',
  providers: ['MAYACHAIN'],
  expectedBuyAmount: '0.00275103',
  expectedBuyAmountMaxSlippage: '0.00247592',
  targetAddress: ROUTER,
  expiration: String(expiration),
  memo: `=:b:${BTC_ADDRESS}:247592:ej:75`,
  tx: {
    to: ROUTER,
    from: ETH_ADDRESS,
    value: '100000000000000000',
    data: CALL_DATA
  },
  meta: { approvalAddress: APPROVAL }
}

/** The same route for a token, whose transaction sends no ETH. */
const tokenRoute: Route = {
  ...evmRoute,
  tx: { to: ROUTER, from: ETH_ADDRESS, value: '0', data: CALL_DATA }
}

const makeEthToBtcRequest = (spendLog?: EdgeSpendInfo[]): EdgeSwapRequest => ({
  fromWallet: makeUsdcWallet({ networkFee: FEE, spendLog }),
  fromTokenId: null,
  toWallet: makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000'),
  toTokenId: null,
  nativeAmount: '100000000000000000',
  quoteFor: 'from'
})

const versions: Array<{
  pluginId: string
  makePlugin: (opts: EdgeCorePluginOptions) => EdgeSwapPlugin
  quotePath: string
}> = [
  {
    pluginId: 'swapkit',
    makePlugin: makeSwapKitPlugin,
    quotePath: '/quote'
  },
  {
    pluginId: 'swapkitv3',
    makePlugin: makeSwapKitV3Plugin,
    quotePath: '/v3/quote'
  }
]

const pathOf = ({ uri }: SentRequest): string => new URL(uri).pathname

/** Answers a quote with `routes`, and V3's second step with the route asked for. */
const makeRoute = (routes: Route[], swapFields: object = {}): ReplyRoute => (
  uri,
  body
) => {
  switch (new URL(uri).pathname) {
    case '/quote':
    case '/v3/quote':
      return { status: 200, body: { quoteId: 'quote-1', routes } }
    case '/v3/swap': {
      const route = routes.find(({ routeId }) => routeId === body.routeId)
      if (route == null) return
      return { status: 200, body: { ...route, ...swapFields } }
    }
  }
  return routeInfoServer(uri)
}

/** Answers a quote with `reply`. */
const makeErrorRoute = (reply: RecordedReply): ReplyRoute => uri =>
  uri.endsWith('/quote') ? reply : routeInfoServer(uri)

const quoteWith = async (
  makePlugin: (opts: EdgeCorePluginOptions) => EdgeSwapPlugin,
  route: ReplyRoute,
  request: EdgeSwapRequest,
  sent: SentRequest[] = []
): ReturnType<EdgeSwapPlugin['fetchSwapQuote']> =>
  await makePlugin(
    makeFakeOpts(makeFakeFetch(route, sent), { thorswapApiKey: 'test-key' })
  ).fetchSwapQuote(request, undefined, { infoPayload: {} })

for (const { pluginId, makePlugin, quotePath } of versions) {
  const isV3 = pluginId === 'swapkitv3'

  /** The addresses go in the only request of V2, and in the second of V3. */
  const assertRequests = (
    sent: SentRequest[],
    quote: object,
    addresses: object,
    isUtxo: boolean = false
  ): void => {
    const requests = sent.filter(
      request => !pathOf(request).startsWith('/v1/exchangeInfo/')
    )
    assert.deepEqual(
      requests.map(pathOf),
      isV3 ? [quotePath, '/v3/swap'] : [quotePath]
    )
    const [quoteRequest, swapRequest] = requests
    if (isV3) {
      assert.deepEqual(quoteRequest.body, {
        ...quote,
        slippage: 5,
        affiliateFee: 50,
        providers: ['THORCHAIN', 'MAYACHAIN']
      })
      assert.deepEqual(swapRequest.body, {
        ...addresses,
        routeId: 'route-1',
        disableBalanceCheck: true,
        // The plugin needs the call data of an EVM swap, and builds a UTXO one
        // itself:
        disableBuildTx: isUtxo
      })
    } else {
      assert.deepEqual(quoteRequest.body, {
        ...quote,
        ...addresses,
        slippage: 5,
        includeTx: true,
        referer: 'test-key',
        affiliate: 'ej',
        affiliateFee: 50
      })
    }
  }

  describe(pluginId, function () {
    afterEach(assertNoUnexpectedRequests)

    it('pays the vault from BTC, with the memo of the route', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRequest[] = []
      const quote = await quoteWith(
        makePlugin,
        makeRoute([utxoRoute]),
        makeBtcToEthRequest('from', { networkFee: FEE, spendLog }),
        sent
      )
      assert.equal(quote.fromNativeAmount, '1000000')
      assert.equal(quote.toNativeAmount, '299123450000000000')
      assert.equal(quote.networkFee.nativeAmount, FEE)
      assert.equal(quote.isEstimate, true)
      assert.equal(quote.expirationDate?.valueOf(), expiration * 1000)
      assertRequests(
        sent,
        {
          sellAsset: 'BTC.BTC',
          buyAsset: 'ETH.ETH',
          sellAmount: '0.01'
        },
        { sourceAddress: BTC_ADDRESS, destinationAddress: ETH_ADDRESS },
        true
      )
      assert.equal(spendLog.length, 1)
      const [{ memos, spendTargets, tokenId }] = spendLog
      assert.isNull(tokenId)
      assert.deepEqual(memos, [{ type: 'text', value: utxoRoute.memo as any }])
      assert.deepEqual(spendTargets, [
        { nativeAmount: '1000000', publicAddress: VAULT }
      ])
    })

    it('pays the router from ETH, with its call data', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRequest[] = []
      const quote = await quoteWith(
        makePlugin,
        makeRoute([evmRoute]),
        makeEthToBtcRequest(spendLog),
        sent
      )
      assert.equal(quote.fromNativeAmount, '100000000000000000')
      assert.equal(quote.toNativeAmount, '275103')
      assert.equal(quote.networkFee.nativeAmount, FEE)
      assertRequests(
        sent,
        { sellAsset: 'ETH.ETH', buyAsset: 'BTC.BTC', sellAmount: '0.1' },
        { sourceAddress: ETH_ADDRESS, destinationAddress: BTC_ADDRESS }
      )
      assert.equal(spendLog.length, 1)
      const [{ customNetworkFee, memos, spendTargets, tokenId }] = spendLog
      assert.isNull(tokenId)
      assert.deepEqual(memos, [{ type: 'hex', value: CALL_DATA.slice(2) }])
      assert.deepEqual(spendTargets, [
        { nativeAmount: '100000000000000000', publicAddress: ROUTER }
      ])
      assert.deepEqual(customNetworkFee, { gasLimit: '80000' })
    })

    it('approves the exact token amount first', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRequest[] = []
      const quote = await quoteWith(
        makePlugin,
        makeRoute([tokenRoute]),
        {
          ...makeEthToBtcRequest(spendLog),
          fromTokenId: USDC,
          nativeAmount: '123456789'
        },
        sent
      )
      assert.equal(quote.fromNativeAmount, '123456789')
      assert.equal(quote.toNativeAmount, '275103')
      // The approval pays a fee too:
      assert.equal(quote.networkFee.nativeAmount, '3400')
      assertRequests(
        sent,
        {
          sellAsset: `ETH.USDC-0x${USDC}`,
          buyAsset: 'BTC.BTC',
          sellAmount: '123.456789'
        },
        { sourceAddress: ETH_ADDRESS, destinationAddress: BTC_ADDRESS }
      )
      assert.equal(spendLog.length, 2)
      const [approval, swap] = spendLog
      assert.isNull(approval.tokenId)
      assertApproval(approval, `0x${USDC}`, APPROVAL, '123456789')
      assert.equal(swap.tokenId, USDC)
      assert.equal(swap.pendingTxs?.length, 1)
      assert.deepEqual(swap.spendTargets, [
        { nativeAmount: '123456789', publicAddress: ROUTER }
      ])
      assert.deepEqual(swap.memos, [{ type: 'hex', value: CALL_DATA.slice(2) }])
    })

    it('shows a token payout in the decimals of the token', async function () {
      const sent: SentRequest[] = []
      const quote = await quoteWith(
        makePlugin,
        makeRoute([{ ...utxoRoute, expectedBuyAmount: '449.123456' }]),
        makeBtcToUsdcRequest(),
        sent
      )
      assert.equal(quote.fromNativeAmount, '1000000')
      assert.equal(quote.toNativeAmount, '449123456')
      const request = sent.find(request => pathOf(request) === quotePath)
      assert.deepInclude(request?.body, {
        sellAsset: 'BTC.BTC',
        buyAsset: `ETH.USDC-0x${USDC}`
      })
    })

    it('uses the slippage and the fee the info server gives', async function () {
      const route = makeRoute([utxoRoute])
      const sent: SentRequest[] = []
      await makePlugin(
        makeFakeOpts(
          makeFakeFetch(
            (uri, body) =>
              uri.endsWith(`/v1/exchangeInfo/${pluginId}-info-test`)
                ? {
                    status: 200,
                    body: {
                      swap: {
                        plugins: {
                          swapkit: {
                            daVolatilitySpread: 0.03,
                            affiliateFeeBasis: '75'
                          }
                        }
                      }
                    }
                  }
                : route(uri, body),
            sent
          ),
          // The plugins cache the answer by app id, so this test has its own:
          { appId: `${pluginId}-info-test`, thorswapApiKey: 'test-key' }
        )
      ).fetchSwapQuote(makeBtcToEthRequest('from'), undefined, {
        infoPayload: {}
      })
      const request = sent.find(request => pathOf(request) === quotePath)
      assert.deepInclude(request?.body, { slippage: 3, affiliateFee: 75 })
    })

    it('takes the best THORChain or Maya route', async function () {
      const other = {
        ...utxoRoute,
        routeId: 'route-other',
        targetAddress: 'other'
      }
      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRequest[] = []
      const quote = await quoteWith(
        makePlugin,
        makeRoute([
          { ...other, expectedBuyAmount: '0.28' },
          utxoRoute,
          // Better, but not from a provider the plugin supports:
          { ...other, expectedBuyAmount: '0.31', providers: ['CHAINFLIP'] }
        ]),
        makeBtcToEthRequest('from', { spendLog }),
        sent
      )
      assert.equal(quote.toNativeAmount, '299123450000000000')
      assert.deepEqual(
        spendLog.map(spendInfo => spendInfo.spendTargets),
        [[{ nativeAmount: '1000000', publicAddress: VAULT }]]
      )
      assert.deepEqual(
        sent
          .filter(request => pathOf(request) === '/v3/swap')
          .map(({ body }) => body.routeId),
        isV3 ? ['route-1'] : []
      )
    })

    it('lasts a minute when the route has no expiry', async function () {
      const quote = await quoteWith(
        makePlugin,
        makeRoute([{ ...utxoRoute, expiration: undefined }]),
        makeBtcToEthRequest('from')
      )
      assert.closeTo(
        quote.expirationDate?.valueOf() ?? 0,
        Date.now() + 60000,
        5000
      )
    })

    // Skipped until this is fixed:
    // https://github.com/EdgeApp/edge-exchange-plugins/issues/556
    it.skip('gives a route whose expiry has just passed 30 seconds', async function () {
      const quote = await quoteWith(
        makePlugin,
        makeRoute([
          {
            ...utxoRoute,
            expiration: String(Math.floor(Date.now() / 1000) - 1)
          }
        ]),
        makeBtcToEthRequest('from')
      )
      assert.closeTo(
        quote.expirationDate?.valueOf() ?? 0,
        Date.now() + 30000,
        5000
      )
    })

    it('pays the balance less the fee for MAX', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRequest[] = []
      const quote = await quoteWith(
        makePlugin,
        makeRoute([utxoRoute]),
        makeMaxBtcToEthRequest(spendLog),
        sent
      )
      assert.equal(quote.fromNativeAmount, '1000000')
      const quotes = sent.filter(request => pathOf(request) === quotePath)
      assert.equal(quotes[quotes.length - 1].body.sellAmount, '0.01')
      assert.deepEqual(
        spendLog.map(spendInfo => spendInfo.spendTargets),
        [[{ nativeAmount: '1000000', publicAddress: VAULT }]]
      )
    })

    it('refuses a receive amount and a chain it does not map', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const request = makeBtcToEthRequest('from', { spendLog })
      for (const bad of [
        makeBtcToEthRequest('to', { spendLog }),
        { ...request, toWallet: makeFakeWallet('zano', 'ZANO', 'Zx', E18) }
      ]) {
        const sent: SentRequest[] = []
        const error = await getQuoteError(
          quoteWith(makePlugin, makeRoute([utxoRoute]), bad, sent)
        )
        assert.equal(error.name, 'SwapCurrencyError')
        assert.notInclude(sent.map(pathOf), quotePath)
      }
      assert.deepEqual(spendLog, [])
    })

    it('refuses a pair with no route, and reports any other error', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const request = makeBtcToEthRequest('from', { spendLog })
      const noRoutes = {
        status: 404,
        body: {
          errorCode: 'noRoutesFound',
          message: 'No routes found for swap from BTC.BTC to ETH.ETH'
        }
      }
      for (const route of [makeErrorRoute(noRoutes), makeRoute([])]) {
        const error = await getQuoteError(quoteWith(makePlugin, route, request))
        assert.equal(error.name, 'SwapCurrencyError')
      }
      const failed = await getQuoteError(
        quoteWith(
          makePlugin,
          makeErrorRoute({ status: 400, body: { message: 'Try later' } }),
          request
        )
      )
      assert.equal(failed.name, 'Error')
      assert.include(failed.message, 'Try later')
      assert.deepEqual(spendLog, [])
    })

    // Skipped until this is fixed:
    // https://github.com/EdgeApp/edge-exchange-plugins/issues/557
    it.skip('takes a route under the provider names the API now lists', async function () {
      const sent: SentRequest[] = []
      const quote = await quoteWith(
        makePlugin,
        makeRoute([{ ...utxoRoute, providers: ['THORCHAIN_STREAMING'] }]),
        makeBtcToEthRequest('from'),
        sent
      )
      assert.equal(quote.toNativeAmount, '299123450000000000')
      const request = sent.find(request => pathOf(request) === quotePath)
      if (isV3) assert.include(request?.body.providers, 'THORCHAIN_STREAMING')
    })

    // Skipped until this is fixed:
    // https://github.com/EdgeApp/edge-exchange-plugins/issues/559
    it.skip('reports the minimum of an amount that is too small', async function () {
      const error = await getQuoteError(
        quoteWith(
          makePlugin,
          makeErrorRoute({
            status: 200,
            body: {
              routes: [],
              providerErrors: [
                {
                  provider: 'THORCHAIN_STREAMING',
                  errorCode: 'sellAssetAmountTooSmall',
                  message: 'Sell asset amount too small',
                  minAmount: '0.0012'
                }
              ]
            }
          }),
          { ...makeBtcToEthRequest('from'), nativeAmount: '100000' }
        )
      )
      assert.equal(asMaybeSwapBelowLimitError(error)?.nativeMin, '120000')
    })

    it('makes no spend from BTC without a memo', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const error = await getQuoteError(
        quoteWith(
          makePlugin,
          makeRoute([{ ...utxoRoute, memo: undefined }]),
          makeBtcToEthRequest('from', { spendLog })
        )
      )
      if (isV3) assert.include(error.message, 'Missing memo')
      else assert.equal(error.name, 'SwapCurrencyError')
      assert.deepEqual(spendLog, [])
    })

    // Skipped until this is fixed:
    // https://github.com/EdgeApp/edge-exchange-plugins/issues/550
    it.skip('pays the native coin of a chain with another code', async function () {
      for (const [chain, code] of [
        ['arbitrum', 'ETH'],
        ['base', 'ETH'],
        ['optimism', 'ETH'],
        ['binancesmartchain', 'BNB']
      ]) {
        const spendLog: EdgeSpendInfo[] = []
        await quoteWith(makePlugin, makeRoute([evmRoute]), {
          ...makeEthToBtcRequest(),
          fromWallet: makeUsdcWallet({ spendLog }, ETH_ADDRESS, chain, code)
        })
        assert.deepEqual(
          spendLog.map(spendInfo => spendInfo.spendTargets),
          [[{ nativeAmount: '100000000000000000', publicAddress: ROUTER }]],
          chain
        )
      }
    })
  })
}

describe('swapkit approvals', function () {
  afterEach(assertNoUnexpectedRequests)

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/558
  it.skip('does not call a token without an allowance an unsupported pair', async function () {
    // V2 leaves `tx` out until the token is approved:
    const error = await getQuoteError(
      quoteWith(
        makeSwapKitPlugin,
        makeRoute([{ ...tokenRoute, tx: undefined }]),
        {
          ...makeEthToBtcRequest(),
          fromTokenId: USDC,
          nativeAmount: '123456789'
        }
      )
    )
    assert.notEqual(error.name, 'SwapCurrencyError')
  })
})

describe('swapkitv3 second step', function () {
  afterEach(assertNoUnexpectedRequests)

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/558
  it.skip('approves the spender the approval transaction names', async function () {
    const proxy = '0x4444444444444444444444444444444444444444'
    const data = new ethers.utils.Interface(
      UNISWAP_V2_ERC20_ABI as any
    ).encodeFunctionData('approve', [proxy, '123456789'])
    const spendLog: EdgeSpendInfo[] = []
    await quoteWith(
      makeSwapKitV3Plugin,
      makeRoute([tokenRoute], {
        approvalTx: { to: `0x${USDC}`, from: ETH_ADDRESS, value: '0', data }
      }),
      {
        ...makeEthToBtcRequest(spendLog),
        fromTokenId: USDC,
        nativeAmount: '123456789'
      }
    )
    assertApproval(spendLog[0], `0x${USDC}`, proxy, '123456789')
  })

  it('makes no spend from ETH without call data', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const error = await getQuoteError(
      quoteWith(
        makeSwapKitV3Plugin,
        makeRoute([{ ...evmRoute, tx: undefined }]),
        makeEthToBtcRequest(spendLog)
      )
    )
    assert.include(error.message, 'Missing EVM transaction data')
    assert.deepEqual(spendLog, [])
  })

  it('makes no spend when the route cannot be built', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const route = makeRoute([utxoRoute])
    const error = await getQuoteError(
      quoteWith(
        makeSwapKitV3Plugin,
        (uri, body) =>
          uri.endsWith('/v3/swap')
            ? { status: 404, body: { errorCode: 'swapRouteNotFound' } }
            : route(uri, body),
        makeBtcToEthRequest('from', { spendLog })
      )
    )
    assert.include(error.message, 'swapRouteNotFound')
    assert.deepEqual(spendLog, [])
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/551
  it.skip('shows the receive amount of the built transaction', async function () {
    const quote = await quoteWith(
      makeSwapKitV3Plugin,
      makeRoute([utxoRoute], { expectedBuyAmount: '0.25' }),
      makeBtcToEthRequest('from')
    )
    assert.equal(quote.toNativeAmount, '250000000000000000')
  })
})
