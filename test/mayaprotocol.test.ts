import { assert } from 'chai'
import {
  EdgeCurrencyWallet,
  EdgeFetchFunction,
  EdgeFetchResponse,
  EdgeSwapInfo,
  EdgeTokenId
} from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeMayaProtocolPlugin } from '../src/swap/defi/thorchain/mayaprotocol'
import { makeThorchainPlugin } from '../src/swap/defi/thorchain/thorchain'
import {
  getBestQuote,
  getNodeLimitUnits,
  getPool,
  isProviderNativeDeposit
} from '../src/swap/defi/thorchain/thorchainCommon'
import { EdgeSwapRequestPlugin, MakeTxParams } from '../src/swap/types'
import { DEFAULT_INFO_SERVERS } from '../src/util/edgeServers'
import {
  assertInfoCachedPerList,
  EXAMPLE_INFO,
  exampleServerOptions,
  makeFakeResponse as makeJsonResponse,
  makePluginOptions,
  makeRecordingFetch,
  quoteOriginOf,
  runQuote,
  THORCHAIN_INFO
} from './fakeEdgeServers'
import {
  makeBtcToEthRequest,
  makeFakeWallet as makeFakeSwapWallet
} from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuery,
  makeFakeFetch,
  makeFakeOpts,
  ReplyRoute,
  routeInfoServer,
  SentRequest
} from './recordedReplies'
// Recorded on 2026-12-18 and trimmed to the rows used:
import mayaReplies from './recordedReplies/mayaprotocol.json'

const mayaSwapInfo: EdgeSwapInfo = {
  pluginId: 'mayaprotocol',
  isDex: true,
  displayName: 'Maya Protocol',
  supportEmail: 'support@edge.app'
}
const thorSwapInfo: EdgeSwapInfo = {
  pluginId: 'thorchain',
  isDex: true,
  displayName: 'Thorchain',
  supportEmail: 'support@edge.app'
}

interface FakeToken {
  tokenId: string
  currencyCode: string
  multiplier: string
}

const makeFakeWallet = (
  pluginId: string,
  currencyCode: string,
  multiplier: string,
  tokens: FakeToken[] = []
): EdgeCurrencyWallet => {
  const allTokens: {
    [tokenId: string]: {
      currencyCode: string
      denominations: Array<{ name: string; multiplier: string }>
    }
  } = {}
  for (const token of tokens) {
    allTokens[token.tokenId] = {
      currencyCode: token.currencyCode,
      denominations: [
        { name: token.currencyCode, multiplier: token.multiplier }
      ]
    }
  }

  // Only the fields getNodeLimitUnits/getTokenMultiplier read are needed:
  return ({
    currencyInfo: {
      pluginId,
      currencyCode,
      denominations: [{ name: currencyCode, multiplier }]
    },
    currencyConfig: { allTokens }
  } as unknown) as EdgeCurrencyWallet
}

const ethWallet = makeFakeWallet('ethereum', 'ETH', '1000000000000000000', [
  { tokenId: 'usdttokenid', currencyCode: 'USDT', multiplier: '1000000' }
])
const dashWallet = makeFakeWallet('dash', 'DASH', '100000000')
const mayachainWallet = makeFakeWallet('mayachain', 'CACAO', '10000000000', [
  { tokenId: 'mayatokenid', currencyCode: 'MAYA', multiplier: '10000' }
])
const thorchainruneWallet = makeFakeWallet('thorchainrune', 'RUNE', '100000000')

describe(`getNodeLimitUnits`, function () {
  // Mayanode normalizes bridged assets to 1e8 no matter their own precision,
  // so these must NOT resolve to the asset's native multiplier. Using USDT's
  // native 1e6 here over-estimated Maya quotes by 100x.
  const bridgedCases: Array<[string, EdgeCurrencyWallet, EdgeTokenId]> = [
    ['ethereum USDT token', ethWallet, 'usdttokenid'],
    ['ethereum mainnet', ethWallet, null],
    ['dash mainnet', dashWallet, null]
  ]
  for (const [name, wallet, tokenId] of bridgedCases) {
    it(`maya uses 1e8 for ${name}`, function () {
      assert.equal(
        getNodeLimitUnits(mayaSwapInfo, wallet, tokenId),
        '100000000'
      )
    })
  }

  // MAYAChain's own assets are the exception: Mayanode expresses those in
  // their native precision.
  it('maya uses native 1e10 for CACAO', function () {
    assert.equal(
      getNodeLimitUnits(mayaSwapInfo, mayachainWallet, null),
      '10000000000'
    )
  })

  it('maya uses native 1e4 for the MAYA token', function () {
    assert.equal(
      getNodeLimitUnits(mayaSwapInfo, mayachainWallet, 'mayatokenid'),
      '10000'
    )
  })

  // Thornode normalizes everything, including MAYAChain assets.
  it('thorchain always uses 1e8', function () {
    assert.equal(
      getNodeLimitUnits(thorSwapInfo, ethWallet, 'usdttokenid'),
      '100000000'
    )
    assert.equal(
      getNodeLimitUnits(thorSwapInfo, mayachainWallet, null),
      '100000000'
    )
  })
})

describe(`isProviderNativeDeposit`, function () {
  // The MsgDeposit path only applies on the provider's own protocol chain.
  it('thorchain deposits RUNE', function () {
    assert.equal(
      isProviderNativeDeposit(thorSwapInfo, thorchainruneWallet),
      true
    )
  })

  it('maya deposits CACAO', function () {
    assert.equal(isProviderNativeDeposit(mayaSwapInfo, mayachainWallet), true)
  })

  // RUNE is an external asset to Maya. It must be sent to Maya's inbound
  // address like any other chain — depositing it hands Maya's memo to
  // THORChain, which misparses it (e.g. `=:d:<dashAddr>` becomes a DOGE swap
  // with an unparseable address).
  it('maya must NOT deposit RUNE', function () {
    assert.equal(
      isProviderNativeDeposit(mayaSwapInfo, thorchainruneWallet),
      false
    )
  })

  it('thorchain must NOT deposit CACAO', function () {
    assert.equal(isProviderNativeDeposit(thorSwapInfo, mayachainWallet), false)
  })

  it('external chains never deposit', function () {
    assert.equal(isProviderNativeDeposit(mayaSwapInfo, dashWallet), false)
    assert.equal(isProviderNativeDeposit(thorSwapInfo, ethWallet), false)
  })
})

// Only the fields SwapCurrencyError reads:
const fakeRequest = ({
  fromWallet: {
    currencyConfig: { currencyInfo: { pluginId: 'thorchainrune' } }
  },
  toWallet: { currencyConfig: { currencyInfo: { pluginId: 'dash' } } },
  fromTokenId: null,
  toTokenId: null
} as unknown) as EdgeSwapRequestPlugin

// Real prices from midgard.mayachain.info. Maya lists a THOR.RUNE pool but no
// MAYA.CACAO pool, since it prices everything in CACAO.
const mayaPools = [
  { asset: 'BTC.BTC', assetPrice: '545667.63', assetPriceUSD: '65051.66' },
  {
    asset: 'THOR.RUNE',
    assetPrice: '3.578525528664948',
    assetPriceUSD: '0.42'
  },
  { asset: 'DASH.DASH', assetPrice: '276.94', assetPriceUSD: '33.01' },
  { asset: 'MAYA.MAYA', assetPrice: '1234.5', assetPriceUSD: '147.2' }
]

// Real shape from THORChain's midgard: no THOR.RUNE pool (everything is priced
// in RUNE), but THOR-native tokens do get their own pools.
const thorPools = [
  { asset: 'BTC.BTC', assetPrice: '152503.1', assetPriceUSD: '65051.66' },
  { asset: 'THOR.TCY', assetPrice: '0.0189', assetPriceUSD: '0.008' },
  {
    asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48',
    assetPrice: '2.34',
    assetPriceUSD: '1.00'
  }
]

describe(`getPool`, function () {
  // Maya treats RUNE as an ordinary bridged asset with a real pool. Pricing it
  // as a base asset (assetPrice '1') put the 'to' quote out by the whole
  // RUNE/CACAO ratio — ~3.58x here.
  it('maya prices RUNE from its real pool, not as a base asset', function () {
    const pool = getPool(fakeRequest, mayaSwapInfo, 'THOR', 'RUNE', mayaPools)
    assert.equal(pool.asset, 'THOR.RUNE')
    assert.equal(pool.assetPrice, '3.578525528664948')
  })

  // THORChain lists no pool for its own base asset, so it still gets a
  // synthetic one priced at 1.
  it('thorchain synthesizes a RUNE pool priced at 1', function () {
    const pool = getPool(fakeRequest, thorSwapInfo, 'THOR', 'RUNE', thorPools)
    assert.equal(pool.asset, 'THOR.RUNE')
    assert.equal(pool.assetPrice, '1')
  })

  it('maya synthesizes a CACAO pool priced at 1', function () {
    const pool = getPool(fakeRequest, mayaSwapInfo, 'MAYA', 'CACAO', mayaPools)
    assert.equal(pool.asset, 'MAYA.CACAO')
    assert.equal(pool.assetPrice, '1')
  })

  it('uses the real pool for a provider-native token', function () {
    const thorTcy = getPool(fakeRequest, thorSwapInfo, 'THOR', 'TCY', thorPools)
    assert.equal(thorTcy.assetPrice, '0.0189')
    const mayaMaya = getPool(
      fakeRequest,
      mayaSwapInfo,
      'MAYA',
      'MAYA',
      mayaPools
    )
    assert.equal(mayaMaya.assetPrice, '1234.5')
  })

  it('matches a token pool despite its contract-address suffix', function () {
    const pool = getPool(fakeRequest, thorSwapInfo, 'ETH', 'USDC', thorPools)
    assert.equal(pool.assetPrice, '2.34')
  })

  it('throws for an asset with no pool', function () {
    assert.throws(
      () => getPool(fakeRequest, mayaSwapInfo, 'LTC', 'LTC', mayaPools),
      /does not support/
    )
  })

  // CACAO is not a base asset to THORChain, so it must not be synthesized
  // there — it would price CACAO at 1 RUNE.
  it('does not synthesize another protocol base asset', function () {
    assert.throws(
      () => getPool(fakeRequest, thorSwapInfo, 'MAYA', 'CACAO', thorPools),
      /does not support/
    )
  })
})

interface FakeNodeReply {
  status: number
  body: string
}

// Only the fields getQuote reads:
const makeFakeResponse = ({ status, body }: FakeNodeReply): EdgeFetchResponse =>
  (({
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    json: async () => JSON.parse(body)
  } as unknown) as EdgeFetchResponse)

describe(`getBestQuote`, function () {
  const validReply: FakeNodeReply = {
    status: 200,
    body: JSON.stringify({
      expected_amount_out: '61409897',
      expiry: 1692149478,
      memo: '=:ARB.ETH:0x0',
      recommended_min_amount_in: '36523853588',
      streaming_swap_blocks: 0
    })
  }

  /** Replies per amount, and records the amounts the plugin asked about. */
  const quote = async (
    reply: (amount: number) => FakeNodeReply
  ): Promise<{ result: unknown; amounts: number[] }> => {
    const amounts: number[] = []
    const fetch: EdgeFetchFunction = async uri => {
      const amount = Number(new URL(uri).searchParams.get('amount'))
      amounts.push(amount)
      return makeFakeResponse(reply(amount))
    }
    const result = await getBestQuote(
      mayaSwapInfo,
      [{ amount: '100000000', from_asset: 'MAYA.CACAO' }],
      fetch,
      ['https://node.example'],
      {},
      mayachainWallet,
      'CACAO'
    ).catch((error: unknown) => error)
    return { result, amounts }
  }

  // Mayanode's real replies, which all arrive as HTTP 200:
  const mayaError = (error: string): FakeNodeReply => ({
    status: 200,
    body: JSON.stringify({ error })
  })

  for (const text of [
    'failed to simulate swap: not enough asset to pay for fees',
    'failed to simulate swap: zero emit asset'
  ]) {
    it(`maya HTTP 200 "${text}" is below the limit`, async function () {
      const { result, amounts } = await quote(amount =>
        amount < 1e10 ? mayaError(text) : validReply
      )
      assert.equal((result as Error).name, 'SwapBelowLimitError')
      assert.deepEqual(amounts, [1e8, 1e9, 1e10])
    })
  }

  it('maya HTTP 200 halted trading is not a limit error', async function () {
    const { result } = await quote(() =>
      mayaError(
        "failed to simulate swap: trading is halted, can't process swap"
      )
    )
    assert.equal((result as Error).message, 'Could not get quote')
  })

  it('thornode HTTP 400 too-small is below the limit', async function () {
    const { result } = await quote(amount =>
      amount < 1e10
        ? {
            status: 400,
            body: JSON.stringify({
              code: 3,
              message: 'not enough asset to pay for fees'
            })
          }
        : validReply
    )
    assert.equal((result as Error).name, 'SwapBelowLimitError')
  })

  it('thornode HTTP 400 halted trading is not a limit error', async function () {
    const { result } = await quote(() => ({
      status: 400,
      body: JSON.stringify({ code: 3, message: 'trading is halted' })
    }))
    assert.equal((result as Error).message, 'Could not get quote')
  })

  it('stops probing a pool that is too small at any amount', async function () {
    const { result, amounts } = await quote(() =>
      mayaError('not enough asset to pay for fees')
    )
    assert.equal((result as Error).message, 'Could not get quote')
    assert.lengthOf(amounts, 16)
  })

  it('returns a valid quote', async function () {
    const { result } = await quote(() => validReply)
    assert.deepInclude(result, { memo: '=:ARB.ETH:0x0' })
  })
})

describe('mayaprotocol reads its info servers from init options', function () {
  it('asks the example info server', async function () {
    assert.equal(
      await quoteOriginOf(
        makeMayaProtocolPlugin,
        exampleServerOptions,
        'v1/exchangeInfo/'
      ),
      EXAMPLE_INFO
    )
  })

  it('asks a production info server without the option', async function () {
    assert.include(
      DEFAULT_INFO_SERVERS,
      await quoteOriginOf(makeMayaProtocolPlugin, {}, 'v1/exchangeInfo/')
    )
  })

  it('keeps one exchange info per info server list', async function () {
    await assertInfoCachedPerList(
      async opts =>
        await runQuote(
          makeMayaProtocolPlugin(opts),
          makeBtcToEthRequest('from')
        ),
      'mayaprotocol-cache-test'
    )
  })

  it("keeps its own exchange info apart from thorchain's", async function () {
    // Both plugins look up the same list and app id, and each entry holds
    // only its plugin's slice, so each plugin needs its own cache:
    const appId = 'thorchain-maya-cache-test'
    const { fetch, uris } = makeRecordingFetch(uri =>
      uri.endsWith(`/v1/exchangeInfo/${appId}`)
        ? makeJsonResponse(200, {
            swap: {
              plugins: {
                thorchain: {
                  ...THORCHAIN_INFO,
                  midgardServers: ['https://midgard-thor.example.test']
                },
                mayaprotocol: {
                  ...THORCHAIN_INFO,
                  midgardServers: ['https://midgard-maya.example.test']
                }
              }
            }
          })
        : undefined
    )
    const options = makePluginOptions(fetch, {
      ...exampleServerOptions,
      appId
    })

    await runQuote(makeThorchainPlugin(options), makeBtcToEthRequest('from'))
    const mayaStart = uris.length
    const ended = await runQuote(
      makeMayaProtocolPlugin(options),
      makeBtcToEthRequest('from')
    )
    const mayaUris = uris.slice(mayaStart)

    assert.deepEqual(
      mayaUris.filter(uri => uri.includes('/v1/exchangeInfo/')),
      [`${EXAMPLE_INFO}/v1/exchangeInfo/${appId}`],
      ended
    )
    assert.isFalse(
      mayaUris.some(uri => uri.includes('midgard-thor')),
      ended
    )
    assert.isTrue(
      mayaUris.some(uri => uri.includes('midgard-maya')),
      ended
    )
  })
})

describe('mayaprotocol', function () {
  afterEach(assertNoUnexpectedRequests)

  it('#790158 quotes CACAO to BTC with no false below-minimum error', async function () {
    const route: ReplyRoute = uri => {
      const { pathname, searchParams } = new URL(uri)
      if (pathname.endsWith('/inbound_addresses')) {
        return mayaReplies.inboundAddresses
      }
      if (pathname.endsWith('/v2/pools')) return mayaReplies.pools
      if (pathname.endsWith('/quote/swap')) {
        return searchParams.get('streaming_quantity') === '1'
          ? mayaReplies.quoteCacaoToBtc
          : mayaReplies.quoteCacaoToBtcStreaming
      }
      return routeInfoServer(uri)
    }
    const sent: SentRequest[] = []
    const makeTxLog: MakeTxParams[] = []
    // The published example address the quotes were recorded with:
    const bitcoinAddress = 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh'
    const quote = await makeMayaProtocolPlugin(
      makeFakeOpts(makeFakeFetch(route, sent), {})
    ).fetchSwapQuote(
      {
        fromWallet: makeFakeSwapWallet(
          'mayachain',
          'CACAO',
          'maya1testrefundaddress',
          '10000000000',
          { makeTxLog }
        ),
        fromTokenId: null,
        toWallet: makeFakeSwapWallet(
          'bitcoin',
          'BTC',
          bitcoinAddress,
          '100000000'
        ),
        toTokenId: null,
        nativeAmount: '431560000000000',
        quoteFor: 'from'
      },
      undefined,
      { infoPayload: {} }
    )

    // Mayanode takes CACAO in its own 10 decimals. Scaling the amount to the
    // usual 8 caused the false below-minimum error. The recorded replies do not
    // depend on the amount, so only this assertion catches that. The plugin
    // asks twice, without and with streaming.
    const quoteRequests = sent.filter(({ uri }) => uri.includes('/quote/swap?'))
    assert.equal(quoteRequests.length, 2)
    for (const request of quoteRequests) {
      assert.deepInclude(getQuery(request), {
        from_asset: 'MAYA.CACAO',
        to_asset: 'BTC.BTC',
        amount: '431560000000000',
        destination: bitcoinAddress
      })
    }
    assert.equal(quote.fromNativeAmount, '431560000000000')
    // The streaming reply, which pays more than the other's 6749755:
    assert.equal(quote.toNativeAmount, '6786566')

    assert.equal(makeTxLog.length, 1)
    const [params] = makeTxLog
    if (params.type !== 'MakeTxDeposit') {
      assert.fail(`unexpected ${params.type}`)
    }
    assert.deepEqual(params.assets, [
      {
        amount: '431560000000000',
        asset: 'MAYA.CACAO',
        decimals: '10000000000'
      }
    ])
    assert.equal(params.memo, mayaReplies.quoteCacaoToBtcStreaming.body.memo)
  })
})
