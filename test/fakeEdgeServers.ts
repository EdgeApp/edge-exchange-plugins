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

export interface RecordingFetch {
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

export const silentLog = (Object.assign(() => undefined, {
  warn: () => undefined,
  error: () => undefined
}) as unknown) as EdgeLog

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
export const ETH_ADDRESS = '0x0b0901e9cef9eaed5753519177e3c7cfd0ef96ef'

/** One BTC to ETH, a pair every cross-chain plugin here supports. */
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

/** Runs a quote for the requests it makes, ignoring how it ends. */
export const quoteIgnoringResult = async (
  plugin: EdgeSwapPlugin,
  request: EdgeSwapRequest
): Promise<void> => {
  await plugin
    .fetchSwapQuote(request, undefined, { infoPayload: {} })
    .catch(() => undefined)
}
