import { assert } from 'chai'
import {
  EdgeCurrencyWallet,
  EdgeFetchFunction,
  EdgeFetchResponse,
  EdgeLog,
  EdgeSpendInfo,
  EdgeSwapQuote,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { after, before, describe, it } from 'mocha'

import { makeMayaProtocolPlugin } from '../src/swap/defi/thorchain/mayaprotocol'
import { makeThorchainPlugin } from '../src/swap/defi/thorchain/thorchain'
import {
  asInboundAddress,
  getVolatilitySpread
} from '../src/swap/defi/thorchain/thorchainCommon'
import { DEFAULT_INFO_SERVERS } from '../src/util/edgeServers'
import {
  assertInfoCachedPerList,
  EXAMPLE_INFO,
  exampleServerOptions,
  makeFakeResponse,
  makePluginOptions,
  makeRecordingFetch,
  makeWarningLog,
  quoteOriginOf,
  runQuote
} from './fakeEdgeServers'
import {
  ETH_ADDRESS,
  makeBtcToEthRequest,
  makeDepositingRuneWallet,
  makeFakeToken,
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
  { asset: 'BASE.ETH', assetPrice: '2000', assetPriceUSD: '4000' },
  { asset: 'BTC.BTC', assetPrice: '50000', assetPriceUSD: '100000' },
  {
    asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48',
    assetPrice: '0.5',
    assetPriceUSD: '1'
  },
  { asset: 'GAIA.ATOM', assetPrice: '2.5', assetPriceUSD: '5' },
  { asset: 'THOR.RUNE', assetPrice: '1', assetPriceUSD: '2' },
  { asset: 'TRON.TRX', assetPrice: '0.1', assetPriceUSD: '0.2' }
]

type FakeInbound = Partial<ReturnType<typeof asInboundAddress>>

const makeInbound = (chain: string, dustThreshold: string): FakeInbound => ({
  address: 'vault',
  chain,
  outbound_fee: '0',
  halted: false,
  pub_key: 'thorpub1test',
  dust_threshold: dustThreshold
})

const makeNodeQuote = (
  expectedAmountOut: string,
  vault: string = GAIA_VAULT,
  router?: string
): EdgeFetchResponse =>
  makeFakeResponse(200, {
    expected_amount_out: expectedAmountOut,
    expiry: 1692149478,
    inbound_address: vault,
    memo: QUOTE_MEMO,
    recommended_min_amount_in: '1000000',
    router,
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
  inbounds: object[] = [],
  makePlugin = makeThorchainPlugin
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
  const plugin = makePlugin(
    makePluginOptions(fetch, { appId: 'thorchain-node-test' })
  )
  return await plugin
    .fetchSwapQuote(request, undefined, { infoPayload: {} })
    .then(
      quote => ({ quote, asked }),
      (error: unknown) => ({ error: error as Error, asked })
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
      () => makeNodeQuote('199999990')
    )

    assert.isUndefined(error)
    assert.equal(asked[0].get('to_asset'), 'GAIA.ATOM')
    assert.equal(asked[0].get('destination'), ATOM_ADDRESS)
    assert.lengthOf(deposits, 1)
    // 1.9999999 ATOM has more digits than the chain does, so it rounds down:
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

    assert.match(String(error), /Could not get quote: .*trading is halted/)
    assert.lengthOf(spends, 0)
  })
})

describe('thorchain dust thresholds', function () {
  const makeTronWallet = (): EdgeCurrencyWallet =>
    makeFakeWallet('tron', 'TRX', 'TTestAddress', '1000000')
  const makeBitcoinWallet = (): EdgeCurrencyWallet =>
    makeFakeWallet('bitcoin', 'BTC', 'bc1qtest', '100000000')
  const makeBaseWallet = (): EdgeCurrencyWallet =>
    makeFakeWallet('base', 'ETH', '0xtest', '1000000000000000000')

  /** Fake thresholds. ETH differs from BASE to tell their lookups apart. */
  const INBOUNDS = [
    makeInbound('BASE', '1000'),
    makeInbound('BTC', '1000'),
    makeInbound('ETH', '5000'),
    makeInbound('GAIA', '1000000'),
    makeInbound('THOR', '2000000'),
    makeInbound('TRON', '10000000')
  ]

  interface SourceCase {
    name: string
    fromWallet: EdgeCurrencyWallet
    toWallet?: EdgeCurrencyWallet
    makePlugin?: typeof makeThorchainPlugin
    dust: string
    underDust: string
  }

  const sourceCases: SourceCase[] = [
    {
      name: 'ATOM',
      fromWallet: makeAtomWallet(),
      dust: '10000',
      underDust: '9999'
    },
    {
      name: 'TRX',
      fromWallet: makeTronWallet(),
      dust: '100000',
      underDust: '99999'
    },
    {
      name: 'BTC',
      fromWallet: makeBitcoinWallet(),
      dust: '1000',
      underDust: '999'
    },
    {
      name: 'ETH on Base',
      fromWallet: makeBaseWallet(),
      dust: '10000000000000',
      underDust: '9999999999999'
    },
    {
      name: 'RUNE on Maya',
      fromWallet: makeRuneWallet(),
      toWallet: makeBitcoinWallet(),
      makePlugin: makeMayaProtocolPlugin,
      dust: '2000000',
      underDust: '1999999'
    }
  ]

  for (const {
    name,
    fromWallet,
    toWallet = makeRuneWallet(),
    makePlugin,
    dust,
    underDust
  } of sourceCases) {
    it(`applies the chain's threshold to a ${name} source`, async function () {
      const quoteAmount = async (
        nativeAmount: string
      ): Promise<NodeQuoteResult> =>
        await quoteWithNode(
          {
            fromWallet,
            fromTokenId: null,
            toWallet,
            toTokenId: null,
            nativeAmount,
            quoteFor: 'from'
          },
          () => makeNodeQuote('100000000'),
          INBOUNDS,
          makePlugin
        )

      const under = await quoteAmount(underDust)
      assert.equal(under.error?.name, 'SwapBelowLimitError')
      assert.equal(under.error?.direction, 'from')
      assert.lengthOf(under.asked, 0)

      // At the threshold, the plugin goes on to ask the node:
      const atDust = await quoteAmount(dust)
      assert.isAbove(atDust.asked.length, 0, String(atDust.error))
    })
  }

  it('keeps the other thresholds when one entry is unreadable', async function () {
    const { error, asked } = await quoteWithNode(
      {
        fromWallet: makeAtomWallet(),
        fromTokenId: null,
        toWallet: makeRuneWallet(),
        toTokenId: null,
        nativeAmount: '9999',
        quoteFor: 'from'
      },
      () => makeNodeQuote('100000000'),
      [{ chain: 'NEW' }, ...INBOUNDS]
    )
    assert.equal(error?.name, 'SwapBelowLimitError')
    assert.lengthOf(asked, 0)
  })

  /** Quotes RUNE to ATOM, where the node pays `atomOut` in 1e8 units. */
  const quoteToAtom = async (
    quoteFor: 'from' | 'to',
    nativeAmount: string,
    atomOut: string
  ): Promise<NodeQuoteResult> =>
    await quoteWithNode(
      {
        fromWallet: makeDepositingRuneWallet(RUNE_ADDRESS).wallet,
        fromTokenId: null,
        toWallet: makeAtomWallet(),
        toTokenId: null,
        nativeAmount,
        quoteFor
      },
      () => makeNodeQuote(atomOut),
      INBOUNDS
    )

  it('rejects a payout under the ATOM threshold', async function () {
    const under = await quoteToAtom('from', '3000000', '999900')
    assert.equal(under.error?.name, 'SwapBelowLimitError')
    assert.equal(under.error?.direction, 'from')

    const atDust = await quoteToAtom('from', '3000000', '1000000')
    assert.isUndefined(atDust.error)
    assert.equal(atDust.quote?.toNativeAmount, '10000')
  })

  it('rejects a receive amount under the ATOM threshold', async function () {
    const under = await quoteToAtom('to', '9999', '999900')
    assert.equal(under.error?.name, 'SwapBelowLimitError')
    assert.equal(under.error?.direction, 'to')
    assert.lengthOf(under.asked, 0)

    const atDust = await quoteToAtom('to', '10000', '1000000')
    assert.isUndefined(atDust.error)
  })

  it('rejects a receive amount that needs too little ATOM', async function () {
    // 0.02 RUNE is worth 0.008 ATOM, before the node's fees raise it.
    const quoteFromAtom = async (runeOut: string): Promise<NodeQuoteResult> =>
      await quoteWithNode(
        {
          fromWallet: makeAtomWallet(),
          fromTokenId: null,
          toWallet: makeRuneWallet(),
          toTokenId: null,
          nativeAmount: '2000000',
          quoteFor: 'to'
        },
        () => makeNodeQuote(runeOut),
        // RUNE's own threshold would reject this first:
        INBOUNDS.filter(({ chain }) => chain !== 'THOR')
      )

    const under = await quoteFromAtom('2000000')
    assert.equal(under.error?.name, 'SwapBelowLimitError')
    assert.equal(under.error?.direction, 'to')

    const atDust = await quoteFromAtom('1600000')
    assert.isUndefined(atDust.error)
    assert.equal(atDust.quote?.fromNativeAmount, '10000')
  })
})

describe('thorchain below-minimum errors', function () {
  const makeNodeError = (message: string): EdgeFetchResponse =>
    makeFakeResponse(400, { code: 3, message, details: [] })

  /** Quotes ATOM to RUNE, with a node reply for each 1e8 amount asked. */
  const quoteAtom = async (
    reply: (amount: number) => EdgeFetchResponse,
    quoteFor: 'from' | 'to' = 'from'
  ): Promise<NodeQuoteResult> =>
    await quoteWithNode(
      {
        fromWallet: makeAtomWallet(),
        fromTokenId: null,
        toWallet: makeRuneWallet(),
        toTokenId: null,
        nativeAmount: '20000',
        quoteFor
      },
      params => reply(Number(params.get('amount')))
    )

  // THORNode's replies, captured 2026-12-27:
  const DUST = 'amount less than dust threshold: invalid request'
  const MIN_SWAP =
    'amount less than min swap amount (recommended_min_amount_in: 159681582): invalid request'
  const ZERO_EMIT =
    'failed to simulate swap: failed to simulate handler: zero emit asset: invalid request'

  for (const message of [DUST, MIN_SWAP, ZERO_EMIT]) {
    it(`"${message}" is below the limit`, async function () {
      const { error } = await quoteAtom(amount =>
        amount < 1e8 ? makeNodeError(message) : makeNodeQuote('100000000')
      )
      assert.equal(error?.name, 'SwapBelowLimitError')
      assert.equal(error?.direction, 'from')
    })
  }

  it('a fixed minimum needs no larger quote', async function () {
    for (const message of [DUST, MIN_SWAP]) {
      const { error, asked } = await quoteAtom(() => makeNodeError(message))
      assert.equal(error?.name, 'SwapBelowLimitError')
      // The two quotes are with and without streaming:
      assert.lengthOf(asked, 2)
    }
  })

  it('asks no larger amounts when either quote succeeds', async function () {
    const lines: string[] = []
    const log: EdgeLog = Object.assign(
      (...args: unknown[]) => {
        lines.push(args.join(' '))
      },
      {
        breadcrumb: () => undefined,
        crash: () => undefined,
        warn: () => undefined,
        error: () => undefined
      }
    )
    const { quote, asked } = await quoteWithNode(
      {
        fromWallet: makeAtomWallet(),
        fromTokenId: null,
        toWallet: makeRuneWallet(),
        toTokenId: null,
        nativeAmount: '20000',
        quoteFor: 'from'
      },
      params =>
        params.get('streaming_quantity') === '1'
          ? makeNodeQuote('100000000')
          : makeNodeError(ZERO_EMIT),
      [],
      opts => makeThorchainPlugin({ ...opts, log })
    )
    assert.exists(quote)
    assert.lengthOf(asked, 2)
    // The log still says why the other quote is missing:
    assert.isTrue(
      lines.some(
        line => line.startsWith('Quote request') && line.includes(ZERO_EMIT)
      )
    )
  })

  it('names the receive side for a receive amount', async function () {
    const { error } = await quoteAtom(() => makeNodeError(MIN_SWAP), 'to')
    assert.equal(error?.name, 'SwapBelowLimitError')
    assert.equal(error?.direction, 'to')
  })

  it('a halt found while probing is not a limit error', async function () {
    const { error } = await quoteAtom(amount =>
      amount < 1e8 ? makeNodeError(ZERO_EMIT) : HALTED_REPLY
    )
    assert.match(String(error), /Could not get quote: .*trading is halted/)
  })
})

describe('thorchain token swaps', function () {
  const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
  const LOOK_ALIKE = '0x1111111111111111111111111111111111111111'
  const USDC_POOL = `ETH.USDC-${USDC.toUpperCase()}`

  /** `usdc` is the real token, and `fake` is a custom one with its code. */
  const makeEthWallet = (): EdgeCurrencyWallet =>
    makeFakeWallet('ethereum', 'ETH', ETH_ADDRESS, '1000000000000000000', {
      usdc: makeFakeToken('USDC', USDC, '1000000'),
      fake: makeFakeToken('USDC', LOOK_ALIKE, '1000000')
    })

  const quoteToken = async (
    side: 'source' | 'destination',
    tokenWallet: EdgeCurrencyWallet,
    tokenId: string
  ): Promise<NodeQuoteResult> => {
    const runeWallet = makeDepositingRuneWallet(RUNE_ADDRESS).wallet
    const isSource = side === 'source'
    // The approval encoder rejects a mixed-case address with a bad checksum:
    const vault = ETH_ADDRESS.toLowerCase()
    return await quoteWithNode(
      {
        fromWallet: isSource ? tokenWallet : runeWallet,
        fromTokenId: isSource ? tokenId : null,
        toWallet: isSource ? runeWallet : tokenWallet,
        toTokenId: isSource ? null : tokenId,
        nativeAmount: '100000000',
        quoteFor: 'from'
      },
      () => makeNodeQuote('200000000', vault, vault)
    )
  }

  for (const side of ['source', 'destination'] as const) {
    it(`quotes a ${side} token by its contract`, async function () {
      const { quote, error, asked } = await quoteToken(
        side,
        makeEthWallet(),
        'usdc'
      )
      assert.exists(quote, String(error))
      const param = side === 'source' ? 'from_asset' : 'to_asset'
      assert.equal(asked[0].get(param), USDC_POOL)
    })

    it(`refuses a ${side} token that reuses a pool's code`, async function () {
      const { error, asked } = await quoteToken(side, makeEthWallet(), 'fake')
      assert.equal(error?.name, 'SwapCurrencyError')
      assert.lengthOf(asked, 0)
    })

    it(`refuses a ${side} token with no contract`, async function () {
      const xrpWallet = makeFakeWallet('ripple', 'XRP', 'rTest', '1000000', {
        usd: {
          ...makeFakeToken('USD', '', '1000000'),
          networkLocation: { currency: 'USD', issuer: 'rIssuer' }
        }
      })
      const { error } = await quoteToken(side, xrpWallet, 'usd')
      assert.equal(error?.name, 'SwapCurrencyError')
    })
  }
})

describe('thorchain outages', function () {
  const makeRequest = (
    fromWallet: EdgeCurrencyWallet,
    toWallet: EdgeCurrencyWallet
  ): EdgeSwapRequest => ({
    fromWallet,
    fromTokenId: null,
    toWallet,
    toTokenId: null,
    nativeAmount: '100000000',
    quoteFor: 'from'
  })

  /** Quotes with one reply for each path. A path with no reply gets a 404. */
  const quoteWith = async (
    request: EdgeSwapRequest,
    replies: { [path: string]: EdgeFetchResponse | 'stall' },
    makePlugin = makeThorchainPlugin
  ): Promise<Error | undefined> => {
    const fetch: EdgeFetchFunction = async uri => {
      const path = Object.keys(replies).find(path => uri.includes(path))
      const reply = path == null ? makeFakeResponse(404, {}) : replies[path]
      return reply === 'stall' ? await new Promise(() => undefined) : reply
    }
    return await makePlugin(makePluginOptions(fetch, {}))
      .fetchSwapQuote(request, undefined, { infoPayload: {} })
      .then(
        () => undefined,
        (error: unknown) => error as Error
      )
  }

  it('does not call an empty pool list an unsupported asset', async function () {
    const error = await quoteWith(
      makeRequest(makeAtomWallet(), makeRuneWallet()),
      { '/v2/pools': makeFakeResponse(200, []) }
    )
    assert.equal(error?.message, 'Thorchain returned no pools')
  })

  it('keeps the other pools when one entry is unreadable', async function () {
    const { log, warnings } = makeWarningLog()
    const error = await quoteWith(
      makeRequest(makeAtomWallet(), makeRuneWallet()),
      {
        '/v2/pools': makeFakeResponse(200, [{ name: 'NEW.COIN' }, ...POOLS]),
        '/quote/swap': makeNodeQuote('100000000')
      },
      opts => makeThorchainPlugin({ ...opts, log })
    )
    assert.isUndefined(error)
    assert.isTrue(
      warnings.some(text => text.startsWith('Skipped unreadable entry'))
    )
  })

  it('does not call an unreadable pool an unsupported asset', async function () {
    // The pool of the asset itself, and the one that prices RUNE:
    for (const [asset, pools] of [
      ['GAIA.ATOM', POOLS],
      ['BTC.BTC', POOLS.filter(pool => pool.asset !== 'THOR.RUNE')]
    ] as const) {
      const error = await quoteWith(
        makeRequest(makeAtomWallet(), makeRuneWallet()),
        {
          '/v2/pools': makeFakeResponse(
            200,
            pools.map(pool =>
              pool.asset === asset ? { ...pool, assetPriceUSD: null } : pool
            )
          )
        }
      )
      assert.match(
        String(error),
        new RegExp(`^Error: Unreadable pool ${asset}: .*assetPriceUSD`)
      )
    }
  })

  it('sends ZEC with the memo to the shielded address', async function () {
    const spends: EdgeSpendInfo[] = []
    const base = makeFakeWallet('zcash', 'ZEC', 't1test', '100000000')
    const zcashWallet: EdgeCurrencyWallet = {
      ...base,
      async nativeToDenomination() {
        return '1'
      },
      async makeSpend(spendInfo) {
        spends.push(spendInfo)
        return await base.makeSpend(spendInfo)
      }
    }
    const error = await quoteWith(
      makeRequest(
        zcashWallet,
        makeFakeWallet('bitcoin', 'BTC', 'bc1qtest', '100000000')
      ),
      {
        '/v2/pools': makeFakeResponse(200, [
          ...POOLS,
          { asset: 'ZEC.ZEC', assetPrice: '1000', assetPriceUSD: '500' }
        ]),
        '/quote/swap': makeNodeQuote('100000', 't1testvault'),
        '/inbound_addresses': makeFakeResponse(200, [
          {
            ...makeInbound('ZEC', '10000'),
            shielded_memo_config: {
              enabled: true,
              uivk: 'uivktest',
              unified_address: 'u1testmemo'
            }
          }
        ])
      },
      makeMayaProtocolPlugin
    )
    assert.isUndefined(error)
    assert.lengthOf(spends, 1)
    assert.deepEqual(spends[0].spendTargets, [
      { nativeAmount: '100000000', publicAddress: 't1testvault' }
    ])
    const zip321Uri = String(spends[0].otherParams?.zip321Uri)
    const uri = new URLSearchParams(zip321Uri.replace('zcash:?', ''))
    assert.equal(uri.get('address'), 't1testvault')
    assert.equal(uri.get('amount'), '1')
    assert.equal(uri.get('address.1'), 'u1testmemo')
    assert.equal(uri.get('amount.1'), '0')
    assert.equal(
      Buffer.from(uri.get('memo.1') ?? '', 'base64').toString(),
      QUOTE_MEMO
    )
  })

  it('does not call missing vaults an unsupported ZEC swap', async function () {
    const zcashWallet = makeFakeWallet('zcash', 'ZEC', 't1test', '100000000')
    const bitcoinWallet = makeFakeWallet(
      'bitcoin',
      'BTC',
      'bc1qtest',
      '100000000'
    )
    const replies = {
      '/v2/pools': makeFakeResponse(200, [
        ...POOLS,
        { asset: 'ZEC.ZEC', assetPrice: '1000', assetPriceUSD: '500' }
      ]),
      '/quote/swap': makeNodeQuote('100000', 't1testvault')
    }
    const request = makeRequest(zcashWallet, bitcoinWallet)

    // A failed list, an empty one, and one with an unreadable ZEC entry:
    for (const inboundReply of [
      makeFakeResponse(503, {}),
      makeFakeResponse(200, []),
      makeFakeResponse(200, [{ chain: 'ZEC' }])
    ]) {
      const outage = await quoteWith(
        request,
        { ...replies, '/inbound_addresses': inboundReply },
        makeMayaProtocolPlugin
      )
      assert.equal(outage?.message, 'Maya Protocol returned no ZEC vault')
    }

    // A vault list with no shielded address is a real lack of support:
    const unsupported = await quoteWith(
      request,
      {
        ...replies,
        '/inbound_addresses': makeFakeResponse(200, [
          makeInbound('ZEC', '10000')
        ])
      },
      makeMayaProtocolPlugin
    )
    assert.equal(unsupported?.name, 'SwapCurrencyError')
  })

  describe('with a server that never answers', function () {
    const realSetTimeout = globalThis.setTimeout
    before(function () {
      // Fire each timer at once, so the test need not wait it out:
      globalThis.setTimeout = ((callback: () => void) =>
        realSetTimeout(callback, 0)) as typeof setTimeout
    })
    after(function () {
      globalThis.setTimeout = realSetTimeout
    })

    it('gives up on the pools', async function () {
      const error = await quoteWith(
        makeRequest(makeAtomWallet(), makeRuneWallet()),
        { '/v2/pools': 'stall' }
      )
      assert.equal(error?.message, 'v2/pools failed: Error: PROMISE_TIMEOUT')
    })

    it('gives up on a body that never arrives', async function () {
      const stalledBody: EdgeFetchResponse = {
        ...makeFakeResponse(200, POOLS),
        json: async () => await new Promise(() => undefined)
      }
      const error = await quoteWith(
        makeRequest(makeAtomWallet(), makeRuneWallet()),
        { '/v2/pools': stalledBody }
      )
      assert.equal(error?.message, 'v2/pools failed: Error: PROMISE_TIMEOUT')
    })

    it('gives up on the quote', async function () {
      const error = await quoteWith(
        makeRequest(makeAtomWallet(), makeRuneWallet()),
        { '/v2/pools': makeFakeResponse(200, POOLS), '/quote/swap': 'stall' }
      )
      assert.match(
        String(error),
        /Could not get quote: .*quote\/swap failed: .*PROMISE_TIMEOUT/
      )
    })
  })
})
