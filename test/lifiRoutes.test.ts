import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeTokenId,
  EdgeTransaction
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  asIncludedSteps,
  checkLifiRoute,
  formatLifiRoute,
  LifiRouteCheck,
  LifiStep,
  makeLifiPlugin
} from '../src/swap/defi/lifi'
import lifiRouteQuotes from './lifiRouteQuotes.json'

// Captured 2026-12-16 from https://li.quest/v1/quote, trimmed to the fields
// the plugin reads. `routes` holds the steps of the 11 Edge transfers LI.FI
// reported PARTIAL between 2026-01-29 and 2026-12-14, keyed by their source
// transaction. `quotes` holds live quotes, where `-deny*` names a quote
// fetched with the bridge of its sibling denied.
const { routes, quotes } = lifiRouteQuotes

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const OUR_ADDRESS = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045'

const ETH_USDC = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const ETH_UNI = '1f9840a85d5af5bf1d1762f925bdaddc4201f984'
const BASE_USDC = '833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const BSC_ETH = '2170ed0880ac9a755fd29b2688956bd959f933f8'
const BSC_USDT = '55d398326f99059ff775485246999027b3197955'
const ARB_WETH = '82af49447d8a07e3bd95bd0d56f35241523fbab1'
const ARB_USDC = 'af88d065e77c8cc2239327c5edb3a432268e5831'
const POL_WETH = '7ceb23fd6bc0add59e62ac25578270cff1b9f619'

interface WalletSpec {
  pluginId: string
  currencyCode: string
  chainDisplayName: string
  /** tokenId to [currencyCode, decimals] */
  tokens: { [tokenId: string]: [string, number] }
  hasTokenDetection?: boolean
  detectedTokenIds?: string[]
  enabledTokenIds?: string[]
  id?: string
}

interface FakeWallet {
  wallet: EdgeCurrencyWallet
  signed: EdgeTransaction[]
}

const ethereum: WalletSpec = {
  pluginId: 'ethereum',
  currencyCode: 'ETH',
  chainDisplayName: 'Ethereum',
  tokens: { [ETH_USDC]: ['USDC', 6], [ETH_UNI]: ['UNI', 18] },
  hasTokenDetection: true
}
const base: WalletSpec = {
  pluginId: 'base',
  currencyCode: 'ETH',
  chainDisplayName: 'Base',
  tokens: { [BASE_USDC]: ['USDC', 6] },
  hasTokenDetection: true
}
const bsc: WalletSpec = {
  pluginId: 'binancesmartchain',
  currencyCode: 'BNB',
  chainDisplayName: 'BNB Smart Chain',
  tokens: { [BSC_ETH]: ['ETH', 18], [BSC_USDT]: ['USDT', 18] },
  hasTokenDetection: true
}
const arbitrum: WalletSpec = {
  pluginId: 'arbitrum',
  currencyCode: 'ETH',
  chainDisplayName: 'Arbitrum One',
  tokens: { [ARB_WETH]: ['WETH', 18], [ARB_USDC]: ['USDC', 6] },
  hasTokenDetection: true
}
const polygon: WalletSpec = {
  pluginId: 'polygon',
  currencyCode: 'POL',
  chainDisplayName: 'Polygon',
  tokens: { [POL_WETH]: ['WETH', 18] },
  hasTokenDetection: true
}
// Edge lists neither HyperEVM USDC nor UETH:
const hyperevm: WalletSpec = {
  pluginId: 'hyperevm',
  currencyCode: 'HYPE',
  chainDisplayName: 'HyperEVM',
  tokens: {},
  hasTokenDetection: true
}

const makeWallet = (spec: WalletSpec, balance: string = '0'): FakeWallet => {
  const signed: EdgeTransaction[] = []
  const denomination = (code: string, decimals: number): unknown => ({
    name: code,
    multiplier: '1' + '0'.repeat(decimals)
  })
  const currencyInfo = {
    pluginId: spec.pluginId,
    currencyCode: spec.currencyCode,
    chainDisplayName: spec.chainDisplayName,
    denominations: [denomination(spec.currencyCode, 18)],
    hasTokenDetection: spec.hasTokenDetection
  }
  const allTokens: { [tokenId: string]: unknown } = {}
  for (const [tokenId, [code, decimals]] of Object.entries(spec.tokens)) {
    allTokens[tokenId] = {
      currencyCode: code,
      displayName: code,
      denominations: [denomination(code, decimals)],
      networkLocation: { contractAddress: `0x${tokenId}` }
    }
  }

  const makeTx = (spendInfo: EdgeSpendInfo): EdgeTransaction =>
    (({
      networkFee: '1000000000000000',
      savedAction: spendInfo.savedAction,
      assetAction: spendInfo.assetAction,
      tokenId: spendInfo.tokenId,
      txid: '0x01'
    } as unknown) as EdgeTransaction)

  const wallet = ({
    id: spec.id ?? `${spec.pluginId}-wallet`,
    balanceMap: new Map([[null, balance]]),
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens },
    detectedTokenIds: spec.detectedTokenIds ?? [],
    enabledTokenIds: spec.enabledTokenIds ?? [],
    getAddresses: async () => [
      { addressType: 'publicAddress', publicAddress: OUR_ADDRESS }
    ],
    getMaxSpendable: async () => balance,
    makeSpend: async (spendInfo: EdgeSpendInfo) => makeTx(spendInfo),
    signTx: async (tx: EdgeTransaction) => {
      signed.push(tx)
      return tx
    },
    broadcastTx: async (tx: EdgeTransaction) => tx,
    saveTx: async () => {}
  } as unknown) as EdgeCurrencyWallet
  return { wallet, signed }
}

/** A copy of fixture JSON, safe to change */
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))

/** Builds the route check's input from a bare list of steps */
const route = (
  steps: unknown[]
): {
  action: { fromChainId: number; toChainId: number }
  includedSteps: LifiStep[]
} => {
  const includedSteps = asIncludedSteps(steps)
  return {
    action: {
      fromChainId: includedSteps[0].action.fromChainId,
      toChainId: includedSteps[includedSteps.length - 1].action.toChainId
    },
    includedSteps
  }
}

const quoteRoute = (
  quote: typeof quotes[keyof typeof quotes]
): ReturnType<typeof route> => ({
  action: quote.action,
  includedSteps: asIncludedSteps(quote.includedSteps)
})

const check = (
  steps: ReturnType<typeof route>,
  spec: WalletSpec
): LifiRouteCheck => checkLifiRoute(steps, makeWallet(spec).wallet)

const assertRejected = (result: LifiRouteCheck, bridge?: string): void => {
  if (result.ok) throw new Error('Expected a rejection')
  assert.equal(result.bridge, bridge)
}

interface StepJson {
  type: string
  action: {
    toChainId: number
    toToken: { address: string; symbol: string; coinKey?: string }
  }
}

/** The cross step of a copied route, to change */
const crossOf = (steps: StepJson[]): StepJson => {
  const cross = steps.find(step => step.type === 'cross')
  if (cross == null) throw new Error('No cross step')
  return cross
}

describe('lifi checkLifiRoute', function () {
  it('accepts a USDC fallback Ethereum detects (UNI by way of USDC)', function () {
    assert.deepEqual(check(quoteRoute(quotes['usdcbase-unieth']), ethereum), {
      ok: true,
      fallback: {
        tokenId: ETH_USDC,
        currencyCode: 'USDC',
        chainName: 'Ethereum'
      }
    })
    assert.deepEqual(check(quoteRoute(quotes['usdcbase-icp']), ethereum), {
      ok: true,
      fallback: {
        tokenId: ETH_USDC,
        currencyCode: 'USDC',
        chainName: 'Ethereum'
      }
    })
  })

  it('rejects the reported INX route', function () {
    assertRejected(check(route(routes['0x9ed9ba13']), ethereum), 'near')
  })

  it('rejects a fallback on a chain without token detection', function () {
    const result = check(quoteRoute(quotes['usdcbase-unieth']), {
      ...ethereum,
      hasTokenDetection: false
    })
    assertRejected(result, 'polymer')
    assert.include(result.ok ? '' : result.reason, 'would not show')
  })

  it('rejects a fallback the user detected and then disabled', function () {
    assertRejected(
      check(quoteRoute(quotes['usdcbase-unieth']), {
        ...ethereum,
        detectedTokenIds: [ETH_USDC],
        enabledTokenIds: []
      }),
      'polymer'
    )
    // Detected and still enabled is shown:
    assert.isTrue(
      check(quoteRoute(quotes['usdcbase-unieth']), {
        ...ethereum,
        detectedTokenIds: [ETH_USDC],
        enabledTokenIds: [ETH_USDC]
      }).ok
    )
  })

  it('rejects a token fallback into a synthetic wallet', function () {
    assertRejected(
      check(quoteRoute(quotes['usdcbase-unieth']), {
        ...ethereum,
        id: 'synthetic://ethereum'
      }),
      'polymer'
    )
  })

  it('accepts a native fallback on a chain without token detection', function () {
    // The SESH route, bridging ETH as ETH rather than WETH:
    const steps = copy(routes['0x38537744'])
    crossOf(steps).action.toToken = {
      address: ZERO_ADDRESS,
      symbol: 'ETH',
      coinKey: 'ETH'
    }
    assert.deepEqual(
      check(route(steps), { ...arbitrum, hasTokenDetection: false }),
      {
        ok: true,
        fallback: {
          tokenId: null,
          currencyCode: 'ETH',
          chainName: 'Arbitrum One'
        }
      }
    )
  })

  it('rejects and names a bridge that changes the asset', function () {
    assertRejected(
      check(quoteRoute(quotes['eth-bscusdt-symbiosis']), bsc),
      'symbiosis'
    )
    assertRejected(check(quoteRoute(quotes['usdcarb-bnb-squid']), bsc), 'squid')
  })

  it('accepts the routes Edge gets on a retry', function () {
    assert.deepEqual(check(quoteRoute(quotes['eth-bscusdt-denysym']), bsc), {
      ok: true
    })
    assert.deepEqual(check(quoteRoute(quotes['usdcarb-bnb-denysquid']), bsc), {
      ok: true
    })
  })

  it('accepts a bridge that delivers the asset it was given', function () {
    assert.deepEqual(check(quoteRoute(quotes['eth-arb-eth']), arbitrum), {
      ok: true
    })
    assert.deepEqual(check(quoteRoute(quotes['usdcbase-usdceth']), ethereum), {
      ok: true
    })
  })

  it('accepts a solver that fills the requested asset itself', function () {
    assert.deepEqual(check(quoteRoute(quotes['eth-bnb']), bsc), { ok: true })
    assert.deepEqual(check(quoteRoute(quotes['eth-arbtoken']), arbitrum), {
      ok: true
    })
    assert.deepEqual(check(quoteRoute(quotes['eth-pol']), polygon), {
      ok: true
    })
    assert.deepEqual(check(quoteRoute(quotes['eth-hype-denysym']), hyperevm), {
      ok: true
    })
    assert.deepEqual(check(quoteRoute(quotes['eth-bnb-denylayerswap']), bsc), {
      ok: true
    })
  })

  it('accepts the 8 PARTIAL routes that delivered WETH', function () {
    const cases: Array<[keyof typeof routes, WalletSpec, string, string]> = [
      ['0x17ae623c', bsc, BSC_ETH, 'ETH'],
      ['0x999a9b4d', bsc, BSC_ETH, 'ETH'],
      ['0x9e00aafc', bsc, BSC_ETH, 'ETH'],
      ['0xe02bf601', bsc, BSC_ETH, 'ETH'],
      ['0x38537744', arbitrum, ARB_WETH, 'WETH'],
      ['0x84301c73', arbitrum, ARB_WETH, 'WETH'],
      ['0xd833b2bb', arbitrum, ARB_WETH, 'WETH'],
      ['0x7d3cc9ab', polygon, POL_WETH, 'WETH']
    ]
    for (const [name, spec, tokenId, currencyCode] of cases) {
      assert.deepEqual(
        check(route(routes[name]), spec),
        {
          ok: true,
          fallback: { tokenId, currencyCode, chainName: spec.chainDisplayName }
        },
        name
      )
    }
  })

  it('rejects the 3 PARTIAL routes that delivered unlisted tokens', function () {
    assertRejected(check(route(routes['0x9ed9ba13']), ethereum), 'near')
    assertRejected(check(route(routes['0x8a357dc8']), hyperevm), 'across')
    assertRejected(check(route(routes['0x9118b72e']), hyperevm), 'symbiosis')
  })

  it('accepts a same-chain swap', function () {
    const steps = copy(routes['0x38537744']).filter(
      step => step.type === 'swap'
    )
    assert.deepEqual(check(route(steps), arbitrum), { ok: true })
  })

  it('rejects a cross-chain route with no bridge step, with nothing to deny', function () {
    const steps = copy(routes['0x38537744']).filter(
      step => step.type === 'swap'
    )
    const result = checkLifiRoute(
      {
        action: { fromChainId: 1, toChainId: 42161 },
        includedSteps: asIncludedSteps(steps)
      },
      makeWallet(arbitrum).wallet
    )
    assertRejected(result, undefined)
  })

  it('rejects a route with two bridges', function () {
    // A fee, then the Arbitrum bridge, which this bridges again:
    const steps = copy(quotes['eth-arb-eth'].includedSteps)
    steps.push(copy(steps[1]))
    assertRejected(check(route(steps), arbitrum), 'arbitrum')
  })

  it('rejects a bridge to another chain than the route ends on', function () {
    const quote = copy(quotes['usdcbase-unieth'])
    crossOf(quote.includedSteps).action.toChainId = 10
    assertRejected(check(quoteRoute(quote), ethereum), 'polymer')
  })

  it('rejects an asset-changing bridge with no coin key', function () {
    const quote = copy(quotes['usdcbase-unieth'])
    delete crossOf(quote.includedSteps).action.toToken.coinKey
    assertRejected(check(quoteRoute(quote), ethereum), 'polymer')
  })
})

describe('lifi formatLifiRoute', function () {
  const chainNames = { 1: 'Ethereum', 8453: 'Base' }

  it('names each step and chain, without the fee', function () {
    assert.equal(
      formatLifiRoute(
        asIncludedSteps(quotes['usdcbase-unieth'].includedSteps),
        chainNames
      ),
      'Route: USDC (Base) → [Polymer (Fast)] → USDC (Ethereum) → [Smart Deposits] → UNI (Ethereum)'
    )
  })

  it('names a chain it has no name for by its id', function () {
    assert.equal(
      formatLifiRoute(asIncludedSteps(routes['0x9118b72e']), chainNames),
      'Route: ETH (Ethereum) → [Symbiosis] → HYPE (chain 999)'
    )
  })

  it('returns undefined for a route with only a fee', function () {
    const steps = asIncludedSteps(routes['0x9118b72e']).slice(0, 1)
    assert.isUndefined(formatLifiRoute(steps, chainNames))
  })
})

describe('lifi fetchSwapQuote route check', function () {
  interface Reply {
    status?: number
    text?: string
    json?: unknown
  }

  interface Harness {
    quoteUrls: string[]
    fetchQuote: (nativeAmount: string) => Promise<EdgeSwapQuote>
    fetchMaxQuote: () => Promise<EdgeSwapQuote>
    signed: EdgeTransaction[]
  }

  const makeHarness = (
    replies: Reply[],
    fromSpec: WalletSpec,
    fromTokenId: EdgeTokenId,
    toSpec: WalletSpec,
    toTokenId: EdgeTokenId,
    balance: string = '0'
  ): Harness => {
    const quoteUrls: string[] = []
    const fetch = async (url: string): Promise<unknown> => {
      if (url.includes('v1/quote')) {
        quoteUrls.push(url)
        const reply = replies.shift()
        if (reply == null) throw new Error('No reply left')
        const { status = 200, json, text = '' } = reply
        return {
          ok: status === 200,
          status,
          json: async () => json,
          text: async () => text
        }
      }
      // The info server is optional, and the plugin falls back to defaults:
      return { ok: false, text: async () => 'not found' }
    }

    const from = makeWallet(fromSpec, balance)
    const to = makeWallet(toSpec)
    const plugin = makeLifiPlugin(({
      initOptions: {},
      io: { fetch, fetchCors: fetch },
      log: { warn: () => {} }
    } as unknown) as EdgeCorePluginOptions)

    const fetchWith = async (
      nativeAmount: string,
      quoteFor: 'from' | 'max'
    ): Promise<EdgeSwapQuote> => {
      const request: EdgeSwapRequest = {
        fromWallet: from.wallet,
        toWallet: to.wallet,
        fromTokenId,
        toTokenId,
        nativeAmount,
        quoteFor
      }
      return await plugin.fetchSwapQuote(request, undefined, {
        infoPayload: {},
        promoCode: undefined
      })
    }

    return {
      quoteUrls,
      fetchQuote: async nativeAmount => await fetchWith(nativeAmount, 'from'),
      fetchMaxQuote: async () => await fetchWith('0', 'max'),
      signed: from.signed
    }
  }

  const expectSwapError = async (
    promise: Promise<unknown>,
    name = 'SwapCurrencyError'
  ): Promise<void> => {
    let error: unknown
    await promise.catch((e: unknown) => {
      error = e
    })
    if (error == null) throw new Error('Expected a rejection')
    assert.equal((error as Error).name, name)
  }

  const ETH_AMOUNT = '200000000000000000'

  it('notes the route and the fallback on the transaction', async function () {
    const { quoteUrls, fetchQuote, signed } = makeHarness(
      [{ json: quotes['usdcbase-unieth'] }],
      base,
      BASE_USDC,
      ethereum,
      ETH_UNI
    )
    const quote = await fetchQuote('500000000')
    assert.equal(quoteUrls.length, 1)
    assert.notInclude(quoteUrls[0], 'denyBridges')

    await quote.approve()
    assert.equal(
      signed[signed.length - 1].metadata?.notes,
      'Route: USDC (Base) → [Polymer (Fast)] → USDC (Ethereum) → [Smart Deposits] → UNI (Ethereum)\n' +
        'If the swap on Ethereum fails, you receive USDC on Ethereum.'
    )
  })

  it('notes only the route when no swap follows the bridge', async function () {
    const { fetchQuote, signed } = makeHarness(
      [{ json: quotes['eth-arb-eth'] }],
      ethereum,
      null,
      arbitrum,
      null
    )
    const quote = await fetchQuote('100000000000000000')
    await quote.approve()
    assert.equal(
      signed[signed.length - 1].metadata?.notes,
      'Route: ETH (Ethereum) → [Arbitrum Bridge] → ETH (Arbitrum One)'
    )
  })

  it('retries without a rejected Symbiosis bridge', async function () {
    const { quoteUrls, fetchQuote } = makeHarness(
      [
        { json: quotes['eth-bscusdt-symbiosis'] },
        { json: quotes['eth-bscusdt-denysym'] }
      ],
      ethereum,
      null,
      bsc,
      BSC_USDT
    )
    const quote = await fetchQuote(ETH_AMOUNT)
    assert.equal(quoteUrls.length, 2)
    assert.notInclude(quoteUrls[0], 'denyBridges')
    assert.include(quoteUrls[1], 'denyBridges=symbiosis')
    assert.equal(
      quote.toNativeAmount,
      quotes['eth-bscusdt-denysym'].estimate.toAmount
    )
  })

  it('retries without a rejected Squid bridge', async function () {
    const { quoteUrls, fetchQuote } = makeHarness(
      [
        { json: quotes['usdcarb-bnb-squid'] },
        { json: quotes['usdcarb-bnb-denysquid'] }
      ],
      arbitrum,
      ARB_USDC,
      bsc,
      null
    )
    await fetchQuote('500000000')
    assert.equal(quoteUrls.length, 2)
    assert.include(quoteUrls[1], 'denyBridges=squid')
  })

  it('gives up when the retry is rejected too', async function () {
    const { quoteUrls, fetchQuote } = makeHarness(
      [
        { json: quotes['eth-bscusdt-symbiosis'] },
        { json: quotes['eth-bscusdt-symbiosis'] }
      ],
      ethereum,
      null,
      bsc,
      BSC_USDT
    )
    await expectSwapError(fetchQuote(ETH_AMOUNT))
    assert.equal(quoteUrls.length, 2)
  })

  it('gives up without a retry when no bridge is to blame', async function () {
    const json = copy(quotes['eth-bscusdt-symbiosis']) as {
      includedSteps: Array<{ type: string }>
    }
    for (const step of json.includedSteps) step.type = 'swap'
    const { quoteUrls, fetchQuote } = makeHarness(
      [{ json }],
      ethereum,
      null,
      bsc,
      BSC_USDT
    )
    await expectSwapError(fetchQuote(ETH_AMOUNT))
    assert.equal(quoteUrls.length, 1)
  })

  it('refuses a route whose steps it cannot read', async function () {
    const json = copy(quotes['eth-bscusdt-symbiosis']) as {
      includedSteps: Array<{ action?: unknown }>
    }
    delete json.includedSteps[0].action
    const { quoteUrls, fetchQuote } = makeHarness(
      [{ json }],
      ethereum,
      null,
      bsc,
      BSC_USDT
    )
    await expectSwapError(fetchQuote(ETH_AMOUNT))
    assert.equal(quoteUrls.length, 1)
  })

  it('gives up when the retry finds no route', async function () {
    const { quoteUrls, fetchQuote } = makeHarness(
      [
        { json: quotes['eth-bscusdt-symbiosis'] },
        { status: 404, text: '{"message":"No available quotes"}' }
      ],
      ethereum,
      null,
      bsc,
      BSC_USDT
    )
    await expectSwapError(fetchQuote(ETH_AMOUNT))
    assert.equal(quoteUrls.length, 2)
  })

  it('keeps the limit error when the retry is below its minimum', async function () {
    const { fetchQuote } = makeHarness(
      [
        { json: quotes['eth-bscusdt-symbiosis'] },
        { status: 400, text: '{"code":"AMOUNT_TOO_LOW"}' }
      ],
      ethereum,
      null,
      bsc,
      BSC_USDT
    )
    await expectSwapError(fetchQuote(ETH_AMOUNT), 'SwapBelowLimitError')
  })

  it('retries without the bridge that stranded INX', async function () {
    const quote = {
      ...copy(quotes['usdcbase-icp']),
      includedSteps: copy(routes['0x9ed9ba13'])
    }
    const { quoteUrls, fetchQuote } = makeHarness(
      [{ json: quote }, { json: quotes['usdcbase-icp'] }],
      base,
      BASE_USDC,
      {
        ...ethereum,
        tokens: {
          ...ethereum.tokens,
          '00f3c42833c3170159af4e92dbb451fb3f708917': ['ICP', 8]
        }
      },
      '00f3c42833c3170159af4e92dbb451fb3f708917'
    )
    // The retry denies the near bridge and finds the USDC route:
    await fetchQuote('1800000000')
    assert.equal(quoteUrls.length, 2)
    assert.include(quoteUrls[1], 'denyBridges=near')
  })

  it('keeps a max probe and its final quote on one retry', async function () {
    const { quoteUrls, fetchMaxQuote } = makeHarness(
      [
        { json: quotes['eth-bscusdt-symbiosis'] },
        { json: quotes['eth-bscusdt-denysym'] },
        { json: quotes['eth-bscusdt-denysym'] }
      ],
      ethereum,
      null,
      bsc,
      BSC_USDT,
      ETH_AMOUNT
    )
    await fetchMaxQuote()
    assert.equal(quoteUrls.length, 3)
    assert.notInclude(quoteUrls[0], 'denyBridges')
    assert.include(quoteUrls[1], 'denyBridges=symbiosis')
    assert.include(quoteUrls[2], 'denyBridges=symbiosis')
  })
})
