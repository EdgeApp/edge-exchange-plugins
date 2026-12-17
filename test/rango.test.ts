import { gte } from 'biggystring'
import { assert } from 'chai'
import { EdgeSwapRequest } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  decodeTronApproval,
  hexToTronAddress,
  makeRangoAuthParams,
  makeRangoPlugin
} from '../src/swap/defi/rango'
import {
  DEFAULT_INFO_SERVERS,
  DEFAULT_RATES_SERVERS_V3
} from '../src/util/edgeServers'
import { makeQueryParams } from '../src/util/utils'
import {
  assertInfoCachedPerList,
  EXAMPLE_INFO,
  EXAMPLE_RATES_V3,
  exampleServerOptions,
  firstOriginFor,
  makeFakeResponse,
  makePluginOptions,
  makeRecordingFetch,
  runQuote
} from './fakeEdgeServers'
import { BTC_ADDRESS, makeFakeWallet } from './fakeSwapWallets'

describe(`rango makeRangoAuthParams`, function () {
  it('sends the key as the apikey query parameter', function () {
    const query = makeQueryParams({
      ...makeRangoAuthParams('key-123'),
      amount: '1000'
    })
    const params = new URLSearchParams(query)
    assert.equal(params.get('apikey'), 'key-123')
    assert.equal(params.get('apiKey'), 'key-123')
  })
})

describe(`rango hexToTronAddress`, function () {
  it('converts the USDT TRC20 contract', function () {
    assert.equal(
      hexToTronAddress('41a614f803b6fd780986a42c78ec9c7f77e6ded13c'),
      'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
    )
  })

  it('converts the Sun Swap router', function () {
    assert.equal(
      hexToTronAddress('414ab38f7ae7eadad03981b2a7d7883760aa63e564'),
      'TGnC7LMji8hBpyvZt1TTEJhVpAZ5HFyJ3r'
    )
  })

  it('converts an owner address', function () {
    assert.equal(
      hexToTronAddress('416c4d3cb629599f55e634bcbe08c9ffc560373d77'),
      'TKqrWJqFx9UwWS44UGxivLjeCUfuuPBT7Q'
    )
  })
})

describe(`rango decodeTronApproval`, function () {
  // A real Rango TRON approval: approve(TGnC7LMji8hBpyvZt1TTEJhVpAZ5HFyJ3r, 1000000)
  const approveData =
    '095ea7b30000000000000000000000004ab38f7ae7eadad03981b2a7d7883760aa63e56400000000000000000000000000000000000000000000000000000000000f4240'

  it('recovers the spender and allowance the approval grants', function () {
    assert.deepEqual(decodeTronApproval(approveData), {
      spender: 'TGnC7LMji8hBpyvZt1TTEJhVpAZ5HFyJ3r',
      nativeAmount: '1000000'
    })
  })

  it('tolerates a 0x prefix', function () {
    assert.equal(
      decodeTronApproval(`0x${approveData}`).spender,
      'TGnC7LMji8hBpyvZt1TTEJhVpAZ5HFyJ3r'
    )
  })

  it('decodes an unlimited allowance', function () {
    const unlimited = `${approveData.slice(0, 72)}${'f'.repeat(64)}`
    assert.equal(
      decodeTronApproval(unlimited).nativeAmount,
      // 2^256 - 1
      '115792089237316195423570985008687907853269984665640564039457584007913129639935'
    )
  })

  it('rejects call data that is not an approval', function () {
    // A swap call, not approve()
    assert.throws(() => decodeTronApproval(`cef95229${'0'.repeat(128)}`))
  })

  it('rejects a truncated approval', function () {
    assert.throws(() => decodeTronApproval('095ea7b300'))
  })

  it('rejects an approval missing its amount', function () {
    assert.throws(() => decodeTronApproval(approveData.slice(0, 72)))
  })
})

const noRoute = {
  resultType: 'NO_ROUTE',
  route: null,
  error: 'No route available',
  tx: null
}
const routeOk = { resultType: 'OK', route: null, error: null, tx: null }

// CACAO at $0.10 seeds the minimum search at $300, or 3000 CACAO:
const CACAO = '10000000000'
const SEED_NATIVE_AMOUNT = '30000000000000'
const REQUEST_NATIVE_AMOUNT = '431560000000000'

/** CACAO to BTC, the request every quote here makes. */
const makeCacaoToBtcRequest = (
  nativeAmount: string = REQUEST_NATIVE_AMOUNT
): EdgeSwapRequest => ({
  fromWallet: makeFakeWallet(
    'mayachain',
    'CACAO',
    'maya1g8spuyp5ykfedfj5ljuwzmlwarcz2sxg0qhwgu',
    CACAO
  ),
  toWallet: makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000'),
  fromTokenId: null,
  toTokenId: null,
  nativeAmount,
  quoteFor: 'from'
})

describe(`rango failed quotes`, function () {
  /** Runs a real quote against fake Rango, info, and rates servers. */
  const quoteError = async (
    reply: (amount: string) => unknown,
    opts: { hasRate?: boolean; nativeAmount?: string } = {}
  ): Promise<Error & { nativeMin?: string }> => {
    const { hasRate = true, nativeAmount = REQUEST_NATIVE_AMOUNT } = opts
    const { fetch } = makeRecordingFetch(uri => {
      if (uri.includes('basic/swap')) {
        const amount = new URL(uri).searchParams.get('amount') ?? ''
        return makeFakeResponse(200, reply(amount))
      }
      if (uri.includes('v3/rates') && hasRate) {
        return makeFakeResponse(200, {
          targetFiat: 'USD',
          crypto: [
            { asset: { pluginId: 'mayachain', tokenId: null }, rate: 0.1 }
          ],
          fiat: []
        })
      }
    })

    const plugin = makeRangoPlugin(
      makePluginOptions(fetch, { rangoApiKey: 'key' })
    )
    return await plugin
      .fetchSwapQuote(makeCacaoToBtcRequest(nativeAmount), undefined, {
        infoPayload: {}
      })
      .then(
        () => {
          throw new Error('Expected the quote to fail')
        },
        (error: Error) => error
      )
  }

  it('reports no support when no amount has a route', async function () {
    const error = await quoteError(() => noRoute)
    assert.equal(error.name, 'SwapCurrencyError')
  })

  it('reports the minimum when a higher amount has a route', async function () {
    const min = '10000000000000'
    const error = await quoteError(
      amount => (gte(amount, min) ? routeOk : noRoute),
      { nativeAmount: '1000000000000' }
    )
    assert.equal(error.name, 'SwapBelowLimitError')
    assert.isTrue(gte(error.nativeMin ?? '0', min))
  })

  it('stays generic when a smaller amount has a route', async function () {
    const error = await quoteError(amount =>
      gte(SEED_NATIVE_AMOUNT, amount) ? routeOk : noRoute
    )
    assert.notEqual(error.name, 'SwapBelowLimitError')
    assert.match(error.message, /Rango could not proceed/)
  })

  it('keeps below-limit when Rango blames the amount', async function () {
    const inputLimit = await quoteError(() => ({
      ...noRoute,
      resultType: 'INPUT_LIMIT_ISSUE'
    }))
    assert.equal(inputLimit.name, 'SwapBelowLimitError')

    const tooLow = await quoteError(() => ({
      ...noRoute,
      error: 'Your input amount might be too low!'
    }))
    assert.equal(tooLow.name, 'SwapBelowLimitError')
  })

  it('stays generic when the search could not run', async function () {
    const error = await quoteError(() => noRoute, { hasRate: false })
    assert.match(error.message, /Rango could not proceed/)
  })
})

describe('rango reads its info and v3 rates servers from init options', function () {
  /**
   * With no route at any amount, the plugin asks the v3 rates server for a
   * price to seed its minimum search. Returns the origin of its first info
   * and v3 rates requests, and how the quote ended.
   */
  const quoteOrigins = async (
    initOptions: object
  ): Promise<{ info?: string; rates?: string; ended: string }> => {
    const { fetch, uris } = makeRecordingFetch(uri =>
      uri.includes('basic/swap') ? makeFakeResponse(200, noRoute) : undefined
    )
    const plugin = makeRangoPlugin(
      makePluginOptions(fetch, { rangoApiKey: 'key', ...initOptions })
    )
    const ended = await runQuote(plugin, makeCacaoToBtcRequest())
    return {
      info: firstOriginFor(uris, 'v1/exchangeInfo/'),
      rates: firstOriginFor(uris, 'v3/rates'),
      ended
    }
  }

  it('asks the example info and v3 rates servers', async function () {
    const { info, rates, ended } = await quoteOrigins(exampleServerOptions)
    assert.equal(info, EXAMPLE_INFO, ended)
    assert.equal(rates, EXAMPLE_RATES_V3, ended)
  })

  it('asks production servers without the options', async function () {
    const { info, rates, ended } = await quoteOrigins({})
    assert.include(DEFAULT_INFO_SERVERS, info, ended)
    assert.include(DEFAULT_RATES_SERVERS_V3, rates, ended)
  })

  it('keeps one exchange info per info server list', async function () {
    await assertInfoCachedPerList(
      async opts =>
        await runQuote(
          makeRangoPlugin({
            ...opts,
            initOptions: { rangoApiKey: 'key', ...opts.initOptions }
          }),
          makeCacaoToBtcRequest()
        ),
      'rango-cache-test'
    )
  })
})
