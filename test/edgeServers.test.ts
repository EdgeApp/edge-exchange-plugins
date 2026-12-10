import { assert } from 'chai'
import { EdgeFetchFunction, EdgeSwapRequest } from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeExolixPlugin } from '../src/swap/central/exolix'
import { makeRangoPlugin } from '../src/swap/defi/rango'
import { makeSwapKitPlugin } from '../src/swap/defi/thorchain/swapkit'
import { makeSwapKitV3Plugin } from '../src/swap/defi/thorchain/swapkitV3'
import {
  DEFAULT_INFO_SERVERS,
  DEFAULT_RATES_SERVERS,
  DEFAULT_RATES_SERVERS_V3,
  edgeServersOf
} from '../src/util/edgeServers'
import { fetchInfo, fetchRates, fetchRatesV3 } from '../src/util/utils'
import {
  BTC_ADDRESS,
  EXAMPLE_INFO,
  EXAMPLE_RATES,
  EXAMPLE_RATES_V3,
  exampleServerOptions,
  firstOriginFor,
  makeBtcToEthRequest,
  makeFakeResponse,
  makePluginOptions,
  makeRecordingFetch,
  makeServerTestWallet,
  quoteIgnoringResult
} from './fakeEdgeServers'

const defaults = {
  infoServers: DEFAULT_INFO_SERVERS,
  ratesServers: DEFAULT_RATES_SERVERS,
  ratesServersV3: DEFAULT_RATES_SERVERS_V3
}

describe('edgeServersOf', function () {
  it('gives the production lists for empty options', function () {
    assert.deepEqual(edgeServersOf({}), defaults)
    assert.deepEqual(edgeServersOf(undefined), defaults)
    assert.deepEqual(edgeServersOf('not an object'), defaults)
  })

  it('production lists are the servers the plugins used before', function () {
    assert.deepEqual(DEFAULT_INFO_SERVERS, [
      'https://info1.edge.app',
      'https://info2.edge.app'
    ])
    assert.deepEqual(DEFAULT_RATES_SERVERS, [
      'https://rates1.edge.app',
      'https://rates2.edge.app'
    ])
    assert.deepEqual(DEFAULT_RATES_SERVERS_V3, [
      'https://rates3.edge.app',
      'https://rates4.edge.app'
    ])
  })

  it('lets each list override only itself', function () {
    assert.deepEqual(edgeServersOf({ infoServers: [EXAMPLE_INFO] }), {
      ...defaults,
      infoServers: [EXAMPLE_INFO]
    })
    assert.deepEqual(edgeServersOf({ ratesServers: [EXAMPLE_RATES] }), {
      ...defaults,
      ratesServers: [EXAMPLE_RATES]
    })
    assert.deepEqual(edgeServersOf({ ratesServersV3: [EXAMPLE_RATES_V3] }), {
      ...defaults,
      ratesServersV3: [EXAMPLE_RATES_V3]
    })
    assert.deepEqual(edgeServersOf(exampleServerOptions), exampleServerOptions)
  })

  it('ignores the plugin options it does not own', function () {
    assert.deepEqual(
      edgeServersOf({ apiKey: 'key', infoServers: [EXAMPLE_INFO] }),
      { ...defaults, infoServers: [EXAMPLE_INFO] }
    )
  })

  for (const [name, bad] of [
    ['an empty array', []],
    ['a non-array', EXAMPLE_INFO],
    ['an array with a non-string', [EXAMPLE_INFO, 7]]
  ] as Array<[string, unknown]>) {
    it(`gives the default for ${name}`, function () {
      assert.deepEqual(
        edgeServersOf({
          infoServers: bad,
          ratesServers: bad,
          ratesServersV3: bad
        }),
        defaults
      )
    })
  }
})

describe('fetchInfo, fetchRates and fetchRatesV3', function () {
  const helpers = [
    { name: 'fetchInfo', helper: fetchInfo, list: DEFAULT_INFO_SERVERS },
    { name: 'fetchRates', helper: fetchRates, list: DEFAULT_RATES_SERVERS },
    {
      name: 'fetchRatesV3',
      helper: fetchRatesV3,
      list: DEFAULT_RATES_SERVERS_V3
    }
  ]

  /** A fetch that records each URI and fails, so the waterfall tries all. */
  const makeFailingFetch = (): {
    fetch: EdgeFetchFunction
    uris: string[]
  } => {
    const uris: string[] = []
    const fetch: EdgeFetchFunction = async uri => {
      uris.push(uri)
      throw new Error('offline')
    }
    return { fetch, uris }
  }

  for (const { name, helper, list } of helpers) {
    it(`${name} uses the production list when no list is passed`, async function () {
      const { fetch, uris } = makeRecordingFetch()
      await helper(fetch, 'v1/path')
      assert.lengthOf(uris, 1)
      assert.include(list, new URL(uris[0]).origin)
      assert.equal(new URL(uris[0]).pathname, '/v1/path')
    })

    it(`${name} uses only the passed list`, async function () {
      const servers = ['https://a.example.test', 'https://b.example.test']
      const { fetch, uris } = makeFailingFetch()
      const error = await helper(
        fetch,
        'v1/path',
        undefined,
        undefined,
        servers
      ).catch((error: Error) => error)
      assert.equal((error as Error).message, 'offline')
      assert.sameMembers(
        uris.map(uri => new URL(uri).origin),
        servers
      )
      // The waterfall shuffles a copy, never the caller's list:
      assert.deepEqual(servers, [
        'https://a.example.test',
        'https://b.example.test'
      ])
    })
  }
})

/**
 * Builds a plugin with the example lists (or none), runs a quote, and
 * returns the origin of its first request to `path`.
 */
const originOfFirst = async (
  makePlugin: typeof makeSwapKitPlugin,
  initOptions: object,
  path: string,
  request: EdgeSwapRequest = makeBtcToEthRequest()
): Promise<string | undefined> => {
  const { fetch, uris } = makeRecordingFetch()
  await quoteIgnoringResult(
    makePlugin(makePluginOptions(fetch, initOptions)),
    request
  )
  return firstOriginFor(uris, path)
}

describe('swapkit reads its info servers from init options', function () {
  it('asks the example info server', async function () {
    const origin = await originOfFirst(
      makeSwapKitPlugin,
      exampleServerOptions,
      'v1/exchangeInfo/'
    )
    assert.equal(origin, EXAMPLE_INFO)
  })

  it('asks a production info server without the option', async function () {
    const origin = await originOfFirst(
      makeSwapKitPlugin,
      {},
      'v1/exchangeInfo/'
    )
    assert.include(DEFAULT_INFO_SERVERS, origin)
  })
})

describe('swapkitV3 reads its info servers from init options', function () {
  it('asks the example info server', async function () {
    const origin = await originOfFirst(
      makeSwapKitV3Plugin,
      exampleServerOptions,
      'v1/exchangeInfo/'
    )
    assert.equal(origin, EXAMPLE_INFO)
  })

  it('asks a production info server without the option', async function () {
    const origin = await originOfFirst(
      makeSwapKitV3Plugin,
      {},
      'v1/exchangeInfo/'
    )
    assert.include(DEFAULT_INFO_SERVERS, origin)
  })
})

describe('rango reads its info and v3 rates servers from init options', function () {
  /**
   * CACAO to BTC with no route at any amount, so the plugin asks the v3
   * rates server for a price to seed its minimum search.
   */
  const makeRangoRequest = (): EdgeSwapRequest => ({
    fromWallet: makeServerTestWallet(
      'mayachain',
      'CACAO',
      'maya1g8spuyp5ykfedfj5ljuwzmlwarcz2sxg0qhwgu',
      '10000000000'
    ),
    toWallet: makeServerTestWallet('bitcoin', 'BTC', BTC_ADDRESS),
    fromTokenId: null,
    toTokenId: null,
    nativeAmount: '431560000000000',
    quoteFor: 'from'
  })

  const quoteUris = async (initOptions: object): Promise<string[]> => {
    const { fetch, uris } = makeRecordingFetch(uri =>
      uri.includes('basic/swap')
        ? makeFakeResponse(200, {
            resultType: 'NO_ROUTE',
            route: null,
            error: 'No route available',
            tx: null
          })
        : undefined
    )
    const plugin = makeRangoPlugin(
      makePluginOptions(fetch, { rangoApiKey: 'key', ...initOptions })
    )
    await quoteIgnoringResult(plugin, makeRangoRequest())
    return uris
  }

  it('asks the example info and v3 rates servers', async function () {
    const uris = await quoteUris(exampleServerOptions)
    assert.equal(firstOriginFor(uris, 'v1/exchangeInfo/'), EXAMPLE_INFO)
    assert.equal(firstOriginFor(uris, 'v3/rates'), EXAMPLE_RATES_V3)
  })

  it('asks production servers without the options', async function () {
    const uris = await quoteUris({})
    assert.include(
      DEFAULT_INFO_SERVERS,
      firstOriginFor(uris, 'v1/exchangeInfo/')
    )
    assert.include(DEFAULT_RATES_SERVERS_V3, firstOriginFor(uris, 'v3/rates'))
  })
})

describe('exolix reads its v2 rates servers from init options', function () {
  // Exolix fetches its rates with the global fetch, not the core's io:
  const realFetch = globalThis.fetch
  afterEach(function () {
    globalThis.fetch = realFetch
  })

  const quoteRatesOrigin = async (
    initOptions: object
  ): Promise<string | undefined> => {
    const exolix = makeRecordingFetch(uri => {
      if (uri.includes('/rate?')) {
        return makeFakeResponse(200, {
          minAmount: 0.001,
          withdrawMin: 0,
          fromAmount: 1,
          toAmount: 20,
          message: null
        })
      }
      if (uri.endsWith('/transactions')) {
        return makeFakeResponse(200, {
          id: 'order-1',
          amount: 1,
          amountTo: 20,
          depositAddress: BTC_ADDRESS
        })
      }
    })
    const rates = makeRecordingFetch()
    globalThis.fetch = (rates.fetch as unknown) as typeof globalThis.fetch

    const plugin = makeExolixPlugin(
      makePluginOptions(exolix.fetch, { apiKey: 'key', ...initOptions })
    )
    await quoteIgnoringResult(plugin, makeBtcToEthRequest())
    return firstOriginFor(rates.uris, 'v2/exchangeRates')
  }

  it('asks the example rates server', async function () {
    assert.equal(await quoteRatesOrigin(exampleServerOptions), EXAMPLE_RATES)
  })

  it('asks a production rates server without the option', async function () {
    assert.include(DEFAULT_RATES_SERVERS, await quoteRatesOrigin({}))
  })
})
