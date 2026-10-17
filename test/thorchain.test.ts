import { assert } from 'chai'
import {
  EdgeCurrencyWallet,
  EdgeFetchResponse,
  EdgeSpendInfo,
  EdgeSwapQuote,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeThorchainPlugin } from '../src/swap/defi/thorchain/thorchain'
import { getVolatilitySpread } from '../src/swap/defi/thorchain/thorchainCommon'
import { DEFAULT_INFO_SERVERS } from '../src/util/edgeServers'
import {
  assertInfoCachedPerList,
  EXAMPLE_INFO,
  exampleServerOptions,
  makeFakeResponse,
  makePluginOptions,
  makeRecordingFetch,
  quoteOriginOf,
  runQuote
} from './fakeEdgeServers'
import {
  makeBtcToEthRequest,
  makeDepositingRuneWallet,
  makeFakeWallet
} from './fakeSwapWallets'

describe(`getVolatilitySpread`, function () {
  it('bitcoin source', function () {
    const result = getVolatilitySpread({
      fromPluginId: 'bitcoin',
      fromTokenId: null,
      fromCurrencyCode: 'BTC',
      toPluginId: 'ethereum',
      toTokenId: null,
      toCurrencyCode: 'ETH',
      likeKindVolatilitySpread: 0.01,
      volatilitySpread: 0.02,
      perAssetSpread: [
        {
          sourcePluginId: 'ethereum',
          sourceTokenId: undefined,
          destPluginId: undefined,
          destTokenId: undefined,
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.001
        },
        {
          sourcePluginId: 'bitcoin',
          sourceTokenId: undefined,
          destPluginId: undefined,
          destTokenId: undefined,
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.003
        }
      ]
    })
    assert.equal(result, '0.003')
  })
})

describe(`getVolatilitySpread`, function () {
  it('eth.usdc dest', function () {
    const result = getVolatilitySpread({
      fromPluginId: 'bitcoin',
      fromTokenId: null,
      fromCurrencyCode: 'BTC',
      toPluginId: 'ethereum',
      toTokenId: 'usdctokenid',
      toCurrencyCode: 'USDC',
      likeKindVolatilitySpread: 0.01,
      volatilitySpread: 0.02,
      perAssetSpread: [
        {
          sourcePluginId: 'litecoin',
          sourceTokenId: undefined,
          destPluginId: 'ethereum',
          destTokenId: 'someothertokenid',
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.001
        },
        {
          sourcePluginId: 'dogecoin',
          sourceTokenId: undefined,
          destPluginId: undefined,
          destTokenId: undefined,
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.003
        },
        {
          sourcePluginId: 'bitcoin',
          sourceTokenId: undefined,
          destPluginId: 'ethereum',
          destTokenId: 'usdctokenid',
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.00321
        }
      ]
    })
    assert.equal(result, '0.00321')
  })
})

describe(`getVolatilitySpread`, function () {
  it('like kind', function () {
    const result = getVolatilitySpread({
      fromPluginId: 'bitcoin',
      fromTokenId: null,
      fromCurrencyCode: 'BTC',
      toPluginId: 'ethereum',
      toTokenId: 'wbtctokenid',
      toCurrencyCode: 'WBTC',
      likeKindVolatilitySpread: 0.001,
      volatilitySpread: 0.002,
      perAssetSpread: [
        {
          sourcePluginId: 'ethereum',
          sourceTokenId: undefined,
          destPluginId: undefined,
          destTokenId: undefined,
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.001
        },
        {
          sourcePluginId: 'litecoin',
          sourceTokenId: undefined,
          destPluginId: undefined,
          destTokenId: undefined,
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.003
        },
        {
          sourcePluginId: undefined,
          sourceTokenId: undefined,
          destPluginId: 'ethereum',
          destTokenId: 'usdctokenid',
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.00321
        }
      ]
    })
    assert.equal(result, '0.001')
  })
})

describe(`getVolatilitySpread`, function () {
  it('non like kind', function () {
    const result = getVolatilitySpread({
      fromPluginId: 'bitcoin',
      fromTokenId: null,
      fromCurrencyCode: 'BTC',
      toPluginId: 'litecoin',
      toTokenId: null,
      toCurrencyCode: 'LTC',
      likeKindVolatilitySpread: 1,
      volatilitySpread: 2,
      perAssetSpread: [
        {
          sourcePluginId: 'ethereum',
          sourceTokenId: undefined,
          destPluginId: undefined,
          destTokenId: undefined,
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.1
        },
        {
          sourcePluginId: 'litecoin',
          sourceTokenId: undefined,
          destPluginId: undefined,
          destTokenId: undefined,
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.3
        },
        {
          sourcePluginId: undefined,
          sourceTokenId: undefined,
          destPluginId: 'ethereum',
          destTokenId: 'usdctokenid',
          sourceCurrencyCode: undefined,
          destCurrencyCode: undefined,
          volatilitySpread: 0.321
        }
      ]
    })
    assert.equal(result, '2')
  })
})

describe('thorchain reads its info servers from init options', function () {
  it('asks the example info server', async function () {
    assert.equal(
      await quoteOriginOf(
        makeThorchainPlugin,
        exampleServerOptions,
        'v1/exchangeInfo/'
      ),
      EXAMPLE_INFO
    )
  })

  it('asks a production info server without the option', async function () {
    assert.include(
      DEFAULT_INFO_SERVERS,
      await quoteOriginOf(makeThorchainPlugin, {}, 'v1/exchangeInfo/')
    )
  })

  it('keeps one exchange info per info server list', async function () {
    await assertInfoCachedPerList(
      async opts =>
        await runQuote(makeThorchainPlugin(opts), makeBtcToEthRequest('from')),
      'thorchain-cache-test'
    )
  })
})

const ATOM_ADDRESS = 'cosmos1testaddress000000000000000000000000'
const RUNE_ADDRESS = 'thor1testaddress00000000000000000000000000'
const GAIA_VAULT = 'cosmos1testvault00000000000000000000000000'
const QUOTE_MEMO = '=:r:thor1testaddress00000000000000000000000000:0/1/0'

const makeAtomWallet = (): EdgeCurrencyWallet =>
  makeFakeWallet('cosmoshub', 'ATOM', ATOM_ADDRESS, '1000000')

const makeRuneWallet = (): EdgeCurrencyWallet =>
  makeFakeWallet('thorchainrune', 'RUNE', RUNE_ADDRESS, '100000000')

/** 1 ATOM is worth 2.5 RUNE in these pools. */
const POOLS = [
  { asset: 'BTC.BTC', assetPrice: '50000', assetPriceUSD: '100000' },
  { asset: 'GAIA.ATOM', assetPrice: '2.5', assetPriceUSD: '5' }
]

const makeNodeQuote = (expectedAmountOut: string): EdgeFetchResponse =>
  makeFakeResponse(200, {
    expected_amount_out: expectedAmountOut,
    expiry: 1692149478,
    inbound_address: GAIA_VAULT,
    memo: QUOTE_MEMO,
    recommended_min_amount_in: '1000000',
    streaming_swap_blocks: 0
  })

/** THORNode's reply while the Cosmos chain is halted, captured 2026-12-27. */
const HALTED_REPLY = makeFakeResponse(400, {
  code: 3,
  message:
    "failed to simulate swap: failed to simulate handler: trading is halted, can't process swap: invalid request",
  details: []
})

interface NodeQuoteResult {
  quote?: EdgeSwapQuote
  /** `direction` is on a below-minimum error. */
  error?: Error & { direction?: 'from' | 'to' }
  /** The parameters of each `quote/swap` request, in order. */
  asked: URLSearchParams[]
}

/** Quotes against fake Midgard and THORNode servers. */
const quoteWithNode = async (
  request: EdgeSwapRequest,
  reply: (params: URLSearchParams) => EdgeFetchResponse,
  inbounds: object[] = []
): Promise<NodeQuoteResult> => {
  const asked: URLSearchParams[] = []
  const { fetch } = makeRecordingFetch(uri => {
    const { pathname, searchParams } = new URL(uri)
    if (pathname.endsWith('/v2/pools')) return makeFakeResponse(200, POOLS)
    if (pathname.endsWith('/inbound_addresses')) {
      return makeFakeResponse(200, inbounds)
    }
    if (pathname.endsWith('/quote/swap')) {
      asked.push(searchParams)
      return reply(searchParams)
    }
  })
  const plugin = makeThorchainPlugin(
    makePluginOptions(fetch, { appId: 'thorchain-node-test' })
  )
  return await plugin
    .fetchSwapQuote(request, undefined, { infoPayload: {} })
    .then(
      quote => ({ quote, asked }),
      (error: Error) => ({ error, asked })
    )
}

describe('thorchain ATOM swaps', function () {
  /** An ATOM wallet that keeps each spend it is asked to make. */
  const makeSpendingAtomWallet = (): {
    wallet: EdgeCurrencyWallet
    spends: EdgeSpendInfo[]
  } => {
    const spends: EdgeSpendInfo[] = []
    const base = makeAtomWallet()
    const wallet: EdgeCurrencyWallet = {
      ...base,
      balanceMap: new Map([[null, '11000000']]),
      async getMaxSpendable() {
        return '10990000'
      },
      async makeSpend(spendInfo) {
        spends.push(spendInfo)
        return await base.makeSpend(spendInfo)
      }
    }
    return { wallet, spends }
  }

  it('sends ATOM to the vault with a text memo', async function () {
    const { wallet, spends } = makeSpendingAtomWallet()
    const { quote, error, asked } = await quoteWithNode(
      {
        fromWallet: wallet,
        fromTokenId: null,
        toWallet: makeRuneWallet(),
        toTokenId: null,
        nativeAmount: '11000000',
        quoteFor: 'from'
      },
      () => makeNodeQuote('2700000000')
    )

    assert.isUndefined(error)
    assert.equal(quote?.fromNativeAmount, '11000000')
    assert.equal(quote?.toNativeAmount, '2700000000')
    // 6-decimal ATOM goes to the node in 1e8 units:
    assert.equal(asked[0].get('from_asset'), 'GAIA.ATOM')
    assert.equal(asked[0].get('to_asset'), 'THOR.RUNE')
    assert.equal(asked[0].get('amount'), '1100000000')

    assert.lengthOf(spends, 1)
    assert.deepEqual(spends[0].spendTargets, [
      { nativeAmount: '11000000', publicAddress: GAIA_VAULT }
    ])
    assert.deepEqual(spends[0].memos, [{ type: 'text', value: QUOTE_MEMO }])
    assert.equal(spends[0].networkFeeOption, 'high')
  })

  it('deposits RUNE to receive ATOM at a cosmos address', async function () {
    const { wallet, deposits } = makeDepositingRuneWallet(RUNE_ADDRESS)
    const { quote, error, asked } = await quoteWithNode(
      {
        fromWallet: wallet,
        fromTokenId: null,
        toWallet: makeAtomWallet(),
        toTokenId: null,
        nativeAmount: '500000000',
        quoteFor: 'from'
      },
      () => makeNodeQuote('199999949')
    )

    assert.isUndefined(error)
    assert.equal(asked[0].get('to_asset'), 'GAIA.ATOM')
    assert.equal(asked[0].get('destination'), ATOM_ADDRESS)
    assert.lengthOf(deposits, 1)
    // 1.99999949 ATOM has more digits than the chain does:
    assert.equal(quote?.toNativeAmount, '1999999')
  })

  it('quotes the RUNE needed to receive an ATOM amount', async function () {
    const { wallet } = makeDepositingRuneWallet(RUNE_ADDRESS)
    const { quote, error, asked } = await quoteWithNode(
      {
        fromWallet: wallet,
        fromTokenId: null,
        toWallet: makeAtomWallet(),
        toTokenId: null,
        nativeAmount: '2000000',
        quoteFor: 'to'
      },
      // The node pays 1.6 of the 2 ATOM, so the source grows by 2 / 1.6:
      () => makeNodeQuote('160000000')
    )

    assert.isUndefined(error)
    assert.equal(asked[0].get('amount'), '500000000')
    assert.equal(quote?.fromNativeAmount, '625000000')
    assert.equal(quote?.toNativeAmount, '2000000')
  })

  it('sends the spendable maximum of an ATOM wallet', async function () {
    const { wallet, spends } = makeSpendingAtomWallet()
    const { quote, error } = await quoteWithNode(
      {
        fromWallet: wallet,
        fromTokenId: null,
        toWallet: makeRuneWallet(),
        toTokenId: null,
        nativeAmount: '0',
        quoteFor: 'max'
      },
      () => makeNodeQuote('2700000000')
    )

    assert.isUndefined(error)
    assert.equal(quote?.fromNativeAmount, '10990000')
    assert.equal(spends[0].spendTargets[0].nativeAmount, '10990000')
  })

  it('makes no spend while the chain is halted', async function () {
    const { wallet, spends } = makeSpendingAtomWallet()
    const { error } = await quoteWithNode(
      {
        fromWallet: wallet,
        fromTokenId: null,
        toWallet: makeRuneWallet(),
        toTokenId: null,
        nativeAmount: '11000000',
        quoteFor: 'from'
      },
      () => HALTED_REPLY
    )

    assert.equal(error?.message, 'Could not get quote')
    assert.lengthOf(spends, 0)
  })
})
