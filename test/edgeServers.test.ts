import { assert } from 'chai'
import { EdgeFetchFunction, EdgeFetchResponse } from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeExolixPlugin } from '../src/swap/central/exolix'
import { makeSwapKitPlugin } from '../src/swap/defi/thorchain/swapkit'
import { makeSwapKitV3Plugin } from '../src/swap/defi/thorchain/swapkitV3'
import {
  DEFAULT_INFO_SERVERS,
  DEFAULT_RATES_SERVERS,
  DEFAULT_RATES_SERVERS_V3,
  EdgeServers,
  edgeServersOf,
  makeInfoCache
} from '../src/util/edgeServers'
import { fetchInfo, fetchRates, fetchRatesV3 } from '../src/util/utils'
import {
  assertInfoCachedPerList,
  EXAMPLE_INFO,
  EXAMPLE_RATES,
  EXAMPLE_RATES_V3,
  exampleServerOptions,
  makeFakeResponse,
  makeRecordingFetch,
  makeWarningLog,
  quoteOriginOf,
  runQuote
} from './fakeEdgeServers'
import { BTC_ADDRESS, makeBtcToEthRequest } from './fakeSwapWallets'

const defaults = {
  infoServers: DEFAULT_INFO_SERVERS,
  ratesServers: DEFAULT_RATES_SERVERS,
  ratesServersV3: DEFAULT_RATES_SERVERS_V3
}

describe('edgeServersOf', function () {
  /** Reads the lists with a log nobody checks. */
  const serversOf = (initOptions: unknown): EdgeServers =>
    edgeServersOf(initOptions, makeWarningLog().log)

  it('gives the production lists for empty options', function () {
    assert.deepEqual(serversOf({}), defaults)
    assert.deepEqual(serversOf(undefined), defaults)
    assert.deepEqual(serversOf('not an object'), defaults)
  })

  it("production lists are Edge's info and rates hosts", function () {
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
    assert.deepEqual(serversOf({ infoServers: [EXAMPLE_INFO] }), {
      ...defaults,
      infoServers: [EXAMPLE_INFO]
    })
    assert.deepEqual(serversOf({ ratesServers: [EXAMPLE_RATES] }), {
      ...defaults,
      ratesServers: [EXAMPLE_RATES]
    })
    assert.deepEqual(serversOf({ ratesServersV3: [EXAMPLE_RATES_V3] }), {
      ...defaults,
      ratesServersV3: [EXAMPLE_RATES_V3]
    })
    assert.deepEqual(serversOf(exampleServerOptions), exampleServerOptions)
  })

  it('ignores the plugin options it does not own', function () {
    assert.deepEqual(
      serversOf({ apiKey: 'key', infoServers: [EXAMPLE_INFO] }),
      {
        ...defaults,
        infoServers: [EXAMPLE_INFO]
      }
    )
  })

  for (const [name, bad, reason] of [
    ['an empty array', [], 'Expected at least one server'],
    ['a non-array', EXAMPLE_INFO, 'Expected an array'],
    [
      'an array with a non-string',
      [EXAMPLE_INFO, 7],
      'Expected a string, got 7 at [1]'
    ],
    ['an empty address', [''], 'Invalid URL at [0]'],
    ['an address with no scheme', ['info.example.test'], 'Invalid URL at [0]'],
    [
      'an address that is not http or https',
      ['ftp://info.example.test'],
      'Expected an http or https server, got ftp: at [0]'
    ]
  ] as Array<[string, unknown, string]>) {
    it(`gives the default for ${name}, and says which key and why`, function () {
      const { log, warnings } = makeWarningLog()
      assert.deepEqual(
        edgeServersOf(
          { infoServers: bad, ratesServers: bad, ratesServersV3: bad },
          log
        ),
        defaults
      )
      assert.lengthOf(warnings, 3)
      for (const [i, key] of [
        'infoServers',
        'ratesServers',
        'ratesServersV3'
      ].entries()) {
        assert.match(
          warnings[i],
          new RegExp(`^Ignoring a malformed ${key} init option \\(TypeError: `)
        )
        assert.include(warnings[i], reason)
        assert.match(warnings[i], /\): using Edge's servers$/)
      }
    })
  }

  it('keeps a good list beside a malformed one', function () {
    const { log, warnings } = makeWarningLog()
    assert.deepEqual(
      edgeServersOf({ infoServers: [EXAMPLE_INFO], ratesServers: 'bad' }, log),
      { ...defaults, infoServers: [EXAMPLE_INFO] }
    )
    assert.lengthOf(warnings, 1)
    assert.match(warnings[0], /^Ignoring a malformed ratesServers init option/)
  })

  it('reads each list once, for both the value and the warning', function () {
    const { log, warnings } = makeWarningLog()
    let reads = 0
    const initOptions = {
      get ratesServers(): unknown {
        ++reads
        return 'bad'
      }
    }
    assert.deepEqual(edgeServersOf(initOptions, log), defaults)
    assert.equal(reads, 1)
    assert.lengthOf(warnings, 1)
  })

  it('warns about nothing for missing, null or well-formed lists', function () {
    const { log, warnings } = makeWarningLog()
    edgeServersOf({ apiKey: 'key' }, log)
    edgeServersOf({ infoServers: null }, log)
    edgeServersOf(true, log)
    edgeServersOf(exampleServerOptions, log)
    assert.deepEqual(warnings, [])
  })

  it('keeps an http address', function () {
    assert.deepEqual(serversOf({ infoServers: ['http://localhost:8008'] }), {
      ...defaults,
      infoServers: ['http://localhost:8008']
    })
  })

  it('drops a trailing slash from each address', function () {
    assert.deepEqual(
      serversOf({ infoServers: [`${EXAMPLE_INFO}/`, `${EXAMPLE_INFO}//`] })
        .infoServers,
      [EXAMPLE_INFO, EXAMPLE_INFO]
    )
  })

  it('gives the production lists for a plugin enabled with `true`', function () {
    assert.deepEqual(serversOf(true), defaults)
  })
})

describe('makeInfoCache', function () {
  it('keeps one entry per server list and app id', function () {
    const cache = makeInfoCache<string>()
    const example = cache([EXAMPLE_INFO], 'edge')
    example.info = 'example'
    example.lastUpdate = 1

    assert.strictEqual(cache([EXAMPLE_INFO], 'edge'), example)
    assert.deepEqual(cache(DEFAULT_INFO_SERVERS, 'edge'), {
      info: undefined,
      lastUpdate: 0
    })
    assert.deepEqual(cache([EXAMPLE_INFO], 'other'), {
      info: undefined,
      lastUpdate: 0
    })
  })

  it('keeps each cache to itself', function () {
    makeInfoCache<string>()([EXAMPLE_INFO], 'edge').info = 'one'
    assert.isUndefined(makeInfoCache<string>()([EXAMPLE_INFO], 'edge').info)
  })
})

describe('fetchInfo, fetchRates and fetchRatesV3', function () {
  const helpers = [
    { name: 'fetchInfo', helper: fetchInfo },
    { name: 'fetchRates', helper: fetchRates },
    { name: 'fetchRatesV3', helper: fetchRatesV3 }
  ]

  for (const { name, helper } of helpers) {
    it(`${name} refuses an empty list`, async function () {
      const { fetch, uris } = makeRecordingFetch()
      const error = await helper(fetch, [], 'v1/path').catch(
        (error: unknown) => error
      )
      assert.equal(String(error), 'Error: No servers for v1/path')
      assert.deepEqual(uris, [])
    })

    it(`${name} uses only the passed list, and leaves it as it was`, async function () {
      // Frozen, so shuffling the caller's list in place would throw:
      const servers = Object.freeze([
        'https://a.example.test',
        'https://b.example.test'
      ])
      // Every server fails, so the waterfall tries them all:
      const { fetch, uris } = makeRecordingFetch(() => {
        throw new Error('offline')
      })
      const error = await helper(fetch, servers, 'v1/path').catch(
        (error: unknown) => error
      )
      assert(error instanceof Error, String(error))
      assert.equal(error.message, 'offline')
      assert.sameMembers(
        uris.map(uri => new URL(uri).origin),
        [...servers]
      )
      assert.deepEqual(
        uris.map(uri => new URL(uri).pathname),
        ['/v1/path', '/v1/path']
      )
    })
  }
})

describe('swapkit reads its info servers from init options', function () {
  it('asks the example info server', async function () {
    assert.equal(
      await quoteOriginOf(
        makeSwapKitPlugin,
        exampleServerOptions,
        'v1/exchangeInfo/'
      ),
      EXAMPLE_INFO
    )
  })

  it('asks a production info server without the option', async function () {
    assert.include(
      DEFAULT_INFO_SERVERS,
      await quoteOriginOf(makeSwapKitPlugin, {}, 'v1/exchangeInfo/')
    )
  })

  it('keeps one exchange info per info server list', async function () {
    await assertInfoCachedPerList(
      async opts =>
        await runQuote(makeSwapKitPlugin(opts), makeBtcToEthRequest('from')),
      'swapkit-cache-test'
    )
  })
})

describe('swapkitV3 reads its info servers from init options', function () {
  it('asks the example info server', async function () {
    assert.equal(
      await quoteOriginOf(
        makeSwapKitV3Plugin,
        exampleServerOptions,
        'v1/exchangeInfo/'
      ),
      EXAMPLE_INFO
    )
  })

  it('asks a production info server without the option', async function () {
    assert.include(
      DEFAULT_INFO_SERVERS,
      await quoteOriginOf(makeSwapKitV3Plugin, {}, 'v1/exchangeInfo/')
    )
  })

  it('keeps one exchange info per info server list', async function () {
    await assertInfoCachedPerList(
      async opts =>
        await runQuote(makeSwapKitV3Plugin(opts), makeBtcToEthRequest('from')),
      'swapkitV3-cache-test'
    )
  })
})

describe('exolix reads its v2 rates servers from init options', function () {
  // The rates request must go through `fetchCors`, which falls back to a
  // native fetch where CORS blocks the WebView's own. Only `fetchCors`
  // records, so the global fetch and `io.fetch` fail the test if the rates
  // request uses either:
  const realFetch = globalThis.fetch
  afterEach(function () {
    globalThis.fetch = realFetch
  })

  const exolixReply = (uri: string): EdgeFetchResponse | undefined => {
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
  }

  const ioFetch: EdgeFetchFunction = async () => {
    throw new Error('exolix used io.fetch')
  }

  const quoteRatesOrigin = async (initOptions: object): Promise<string> => {
    globalThis.fetch = async () => {
      throw new Error('exolix used the global fetch')
    }
    return await quoteOriginOf(
      opts =>
        makeExolixPlugin({
          ...opts,
          io: { ...opts.io, fetch: ioFetch }
        }),
      { apiKey: 'key', ...initOptions },
      'v2/exchangeRates',
      makeBtcToEthRequest('from'),
      exolixReply
    )
  }

  it('asks the example rates server', async function () {
    assert.equal(await quoteRatesOrigin(exampleServerOptions), EXAMPLE_RATES)
  })

  it('asks a production rates server without the option', async function () {
    assert.include(DEFAULT_RATES_SERVERS, await quoteRatesOrigin({}))
  })
})
