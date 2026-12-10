import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeFetchFunction,
  EdgeFetchResponse,
  EdgeLog,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest,
  EdgeTransaction
} from 'edge-core-js/types'

import { DEFAULT_INFO_SERVERS } from '../src/util/edgeServers'

export const EXAMPLE_INFO = 'https://info.example.test'
export const EXAMPLE_RATES = 'https://rates.example.test'
export const EXAMPLE_RATES_V3 = 'https://rates3.example.test'

/** Init options that move every Edge server list to an example host. */
export const exampleServerOptions = {
  infoServers: [EXAMPLE_INFO],
  ratesServers: [EXAMPLE_RATES],
  ratesServersV3: [EXAMPLE_RATES_V3]
}

export const makeFakeResponse = (
  status: number,
  body: unknown
): EdgeFetchResponse =>
  (({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body
  } as unknown) as EdgeFetchResponse)

interface RecordingFetch {
  fetch: EdgeFetchFunction
  /** Every URI the plugin asked for, in order. */
  uris: string[]
}

/**
 * A fetch that records each URI and answers with `reply`, or a 404 when
 * `reply` has nothing to say. A 404 from the info server leaves the plugin
 * on its built-in defaults and caches nothing, so each test sees its own
 * info request.
 */
export const makeRecordingFetch = (
  reply: (uri: string) => EdgeFetchResponse | undefined = () => undefined
): RecordingFetch => {
  const uris: string[] = []
  const fetch: EdgeFetchFunction = async uri => {
    uris.push(uri)
    return reply(uri) ?? makeFakeResponse(404, {})
  }
  return { fetch, uris }
}

/** The origin of the first recorded request whose path holds `path`. */
export const firstOriginFor = (
  uris: string[],
  path: string
): string | undefined => {
  const uri = uris.find(uri => uri.includes(path))
  return uri == null ? undefined : new URL(uri).origin
}

const silentLog = (Object.assign(() => undefined, {
  warn: () => undefined,
  error: () => undefined
}) as unknown) as EdgeLog

/** A log that keeps each warning's text. */
export const makeWarningLog = (): { log: EdgeLog; warnings: string[] } => {
  const warnings: string[] = []
  const log = (Object.assign(() => undefined, {
    warn: (...args: unknown[]) => {
      warnings.push(args.join(' '))
    },
    error: () => undefined
  }) as unknown) as EdgeLog
  return { log, warnings }
}

export const makePluginOptions = (
  fetch: EdgeFetchFunction,
  initOptions: object
): EdgeCorePluginOptions =>
  (({
    initOptions,
    io: { fetch, fetchCors: fetch },
    log: silentLog
  } as unknown) as EdgeCorePluginOptions)

/**
 * A wallet with an address and a spend, and nothing else a quote needs
 * before it reaches the Edge servers.
 */
export const makeServerTestWallet = (
  pluginId: string,
  currencyCode: string,
  publicAddress: string,
  multiplier: string = '100000000'
): EdgeCurrencyWallet => {
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier }],
    walletType: `wallet:${pluginId}`
  }
  return ({
    id: `${pluginId}-wallet`,
    type: `wallet:${pluginId}`,
    currencyInfo,
    currencyConfig: { allTokens: {}, currencyInfo },
    balanceMap: new Map([[null, '0']]),
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress }]
    },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      return ({
        networkFee: '1000',
        tokenId: spendInfo.tokenId,
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction
      } as unknown) as EdgeTransaction
    },
    otherMethods: {},
    stakingStatus: { stakePlans: [] }
  } as unknown) as EdgeCurrencyWallet
}

export const BTC_ADDRESS = 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'
const ETH_ADDRESS = '0x0b0901e9cef9eaed5753519177e3c7cfd0ef96ef'

/**
 * One BTC to ETH, the request the swapkit, swapkitV3, thorchain,
 * mayaprotocol and exolix tests quote.
 */
export const makeBtcToEthRequest = (): EdgeSwapRequest => ({
  fromWallet: makeServerTestWallet('bitcoin', 'BTC', BTC_ADDRESS),
  toWallet: makeServerTestWallet(
    'ethereum',
    'ETH',
    ETH_ADDRESS,
    '1000000000000000000'
  ),
  fromTokenId: null,
  toTokenId: null,
  nativeAmount: '100000000',
  quoteFor: 'from'
})

/**
 * Runs a quote for the requests it makes, and says how it ended: the fakes
 * answer little, so most quotes fail once they are past the Edge servers.
 */
export const runQuote = async (
  plugin: EdgeSwapPlugin,
  request: EdgeSwapRequest
): Promise<string> =>
  await plugin.fetchSwapQuote(request, undefined, { infoPayload: {} }).then(
    () => 'the quote succeeded',
    (error: unknown) => String(error)
  )

/**
 * Quotes once on a fresh plugin with a recording fetch that answers with
 * `reply`, and returns the origin of its first request to `path`. A quote
 * that never made that request fails the test with how it ended.
 */
export const quoteOriginOf = async (
  makePlugin: (opts: EdgeCorePluginOptions) => EdgeSwapPlugin,
  initOptions: object,
  path: string,
  request: EdgeSwapRequest = makeBtcToEthRequest(),
  reply?: (uri: string) => EdgeFetchResponse | undefined
): Promise<string> => {
  const { fetch, uris } = makeRecordingFetch(reply)
  const ended = await runQuote(
    makePlugin(makePluginOptions(fetch, initOptions)),
    request
  )
  const origin = firstOriginFor(uris, path)
  if (origin == null) throw new Error(`No request to ${path}: ${ended}`)
  return origin
}

/** A thorchain or mayaprotocol exchange-info slice its cleaner accepts. */
export const THORCHAIN_INFO = {
  perAssetSpread: [],
  volatilitySpread: 0,
  likeKindVolatilitySpread: 0,
  midgardServers: ['https://midgard.example.test']
}

/** An exchange-info answer that every plugin's own cleaner accepts. */
const CACHEABLE_INFO = {
  swap: {
    plugins: {
      mayaprotocol: THORCHAIN_INFO,
      swapkit: {},
      thorchain: THORCHAIN_INFO,
      xrpdex: { volatilitySpread: 0 }
    }
  }
}

/**
 * Checks that a plugin keeps one exchange info per info server list. Three
 * fresh instances quote in turn against info servers that answer: one on the
 * example list, one on the production list, and one more on the example
 * list. The second must ask production although the first got an answer, and
 * the third must reuse the first's answer and end its quote as the first did.
 * A fourth, on the example list with another app id, must ask for its own.
 *
 * `quote` runs one quote with the given options and says how it ended. Give
 * each plugin its own `appId`, so the answers cached here reach no other
 * test.
 */
export const assertInfoCachedPerList = async (
  quote: (opts: EdgeCorePluginOptions) => Promise<string>,
  appId: string
): Promise<void> => {
  const infoPath = (id: string): string => `/v1/exchangeInfo/${id}`
  const quoteOn = async (
    initOptions: object,
    id: string = appId
  ): Promise<{ infoUris: string[]; ended: string }> => {
    const { fetch, uris } = makeRecordingFetch(uri =>
      uri.includes('/v1/exchangeInfo/')
        ? makeFakeResponse(200, CACHEABLE_INFO)
        : undefined
    )
    const ended = await quote(
      makePluginOptions(fetch, { ...initOptions, appId: id })
    )
    const infoUris = uris.filter(uri => uri.endsWith(infoPath(id)))
    return { infoUris, ended }
  }

  const first = await quoteOn(exampleServerOptions)
  assert.deepEqual(
    first.infoUris,
    [`${EXAMPLE_INFO}${infoPath(appId)}`],
    first.ended
  )

  const second = await quoteOn({})
  assert.lengthOf(second.infoUris, 1, second.ended)
  assert.include(
    DEFAULT_INFO_SERVERS,
    new URL(second.infoUris[0]).origin,
    second.ended
  )

  // The example list's answer is still cached for its refresh window:
  const third = await quoteOn(exampleServerOptions)
  assert.deepEqual(third.infoUris, [], third.ended)
  assert.equal(third.ended, first.ended)

  // Another app id on the same list gets its own answer:
  const otherId = `${appId}-other`
  const fourth = await quoteOn(exampleServerOptions, otherId)
  assert.deepEqual(
    fourth.infoUris,
    [`${EXAMPLE_INFO}${infoPath(otherId)}`],
    fourth.ended
  )
}
