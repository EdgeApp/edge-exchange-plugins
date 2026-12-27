import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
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
import {
  ARB_USDC,
  ARB_WETH,
  arbitrum,
  base,
  BASE_USDC,
  BSC_USDT,
  ETH_ICP,
  ETH_UNI,
  ETH_USDC,
  ethereum,
  ethereumIcp,
  hyperevm,
  makeWallet,
  WalletSpec
} from './fakeLifiWallets'
import lifiRouteQuotes from './lifiRouteQuotes.json'

// Captured 2026-12-16 from https://li.quest/v1/quote, trimmed to the fields
// the plugin reads. `routes` holds the steps of the 11 Edge transfers LI.FI
// reported PARTIAL between 2026-01-29 and 2026-12-14, keyed by their source
// transaction. `quotes` holds live quotes, where `-deny*` names a quote
// fetched with the bridge of its sibling denied.
const { routes, quotes } = lifiRouteQuotes

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
const BSC_ETH = '2170ed0880ac9a755fd29b2688956bd959f933f8'
const POL_WETH = '7ceb23fd6bc0add59e62ac25578270cff1b9f619'
const SOL_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

// LI.FI's id for a chain that has no EVM one:
const SOLANA_CHAIN_ID = 1151111081099710

const bsc: WalletSpec = {
  pluginId: 'binancesmartchain',
  currencyCode: 'BNB',
  chainDisplayName: 'BNB Smart Chain',
  evmChainId: 56,
  tokens: { [BSC_ETH]: ['ETH', 18], [BSC_USDT]: ['USDT', 18] },
  hasTokenDetection: true
}
const polygon: WalletSpec = {
  pluginId: 'polygon',
  currencyCode: 'POL',
  chainDisplayName: 'Polygon',
  evmChainId: 137,
  tokens: { [POL_WETH]: ['WETH', 18] },
  hasTokenDetection: true
}
const solana: WalletSpec = {
  pluginId: 'solana',
  currencyCode: 'SOL',
  chainDisplayName: 'Solana',
  tokens: { [SOL_USDC]: ['USDC', 6] },
  hasTokenDetection: true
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

const check = async (
  steps: ReturnType<typeof route>,
  spec: WalletSpec
): Promise<LifiRouteCheck> =>
  await checkLifiRoute(steps, makeWallet(spec).wallet)

const assertRejected = (result: LifiRouteCheck, bridge?: string): void => {
  if (result.ok) throw new Error('Expected a rejection')
  assert.equal(result.bridge, bridge)
}

interface TokenJson {
  address: string
  symbol: string
  coinKey?: string
}

interface StepJson {
  type: string
  tool: string
  action: { toChainId: number; fromToken: TokenJson; toToken: TokenJson }
}

/** The cross step of a copied route, to change */
const crossOf = (steps: StepJson[]): StepJson => {
  const cross = steps.find(step => step.type === 'cross')
  if (cross == null) throw new Error('No cross step')
  return cross
}

describe('lifi checkLifiRoute', function () {
  it('accepts a USDC fallback Ethereum detects (UNI by way of USDC)', async function () {
    assert.deepEqual(
      await check(quoteRoute(quotes['usdcbase-unieth']), ethereum),
      {
        ok: true,
        fallback: {
          tokenId: ETH_USDC,
          currencyCode: 'USDC',
          chainName: 'Ethereum'
        }
      }
    )
    assert.deepEqual(
      await check(quoteRoute(quotes['usdcbase-icp']), ethereum),
      {
        ok: true,
        fallback: {
          tokenId: ETH_USDC,
          currencyCode: 'USDC',
          chainName: 'Ethereum'
        }
      }
    )
  })

  it('rejects a fallback on a chain without token detection', async function () {
    const result = await check(quoteRoute(quotes['usdcbase-unieth']), {
      ...ethereum,
      hasTokenDetection: false
    })
    assertRejected(result, 'polymer')
    assert.include(result.ok ? '' : result.reason, 'would not show')
  })

  it('rejects a fallback the user detected and then disabled', async function () {
    assertRejected(
      await check(quoteRoute(quotes['usdcbase-unieth']), {
        ...ethereum,
        detectedTokenIds: [ETH_USDC],
        enabledTokenIds: []
      }),
      'polymer'
    )
    // Detected and still enabled is shown:
    const enabled = await check(quoteRoute(quotes['usdcbase-unieth']), {
      ...ethereum,
      detectedTokenIds: [ETH_USDC],
      enabledTokenIds: [ETH_USDC]
    })
    assert.isTrue(enabled.ok)
  })

  it('rejects a token fallback into a synthetic wallet', async function () {
    assertRejected(
      await check(quoteRoute(quotes['usdcbase-unieth']), {
        ...ethereum,
        id: 'synthetic://ethereum'
      }),
      'polymer'
    )
  })

  it('accepts a native fallback on a chain without token detection', async function () {
    // The SESH route, bridging ETH as ETH rather than WETH:
    const steps = copy(routes['0x38537744'])
    crossOf(steps).action.toToken = {
      address: ZERO_ADDRESS,
      symbol: 'ETH',
      coinKey: 'ETH'
    }
    assert.deepEqual(
      await check(route(steps), { ...arbitrum, hasTokenDetection: false }),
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

  it('rejects and names a bridge that changes the asset', async function () {
    assertRejected(
      await check(quoteRoute(quotes['eth-bscusdt-symbiosis']), bsc),
      'symbiosis'
    )
    assertRejected(
      await check(quoteRoute(quotes['usdcarb-bnb-squid']), bsc),
      'squid'
    )
  })

  it('accepts the routes Edge gets on a retry', async function () {
    assert.deepEqual(
      await check(quoteRoute(quotes['eth-bscusdt-denysym']), bsc),
      {
        ok: true
      }
    )
    assert.deepEqual(
      await check(quoteRoute(quotes['usdcarb-bnb-denysquid']), bsc),
      {
        ok: true
      }
    )
  })

  it('accepts a bridge that delivers the asset it was given', async function () {
    assert.deepEqual(await check(quoteRoute(quotes['eth-arb-eth']), arbitrum), {
      ok: true
    })
    assert.deepEqual(
      await check(quoteRoute(quotes['usdcbase-usdceth']), ethereum),
      {
        ok: true
      }
    )
  })

  it('accepts a solver that fills the requested asset itself', async function () {
    assert.deepEqual(await check(quoteRoute(quotes['eth-bnb']), bsc), {
      ok: true
    })
    assert.deepEqual(
      await check(quoteRoute(quotes['eth-arbtoken']), arbitrum),
      {
        ok: true
      }
    )
    assert.deepEqual(await check(quoteRoute(quotes['eth-pol']), polygon), {
      ok: true
    })
    assert.deepEqual(
      await check(quoteRoute(quotes['eth-hype-denysym']), hyperevm),
      {
        ok: true
      }
    )
    assert.deepEqual(
      await check(quoteRoute(quotes['eth-bnb-denylayerswap']), bsc),
      {
        ok: true
      }
    )
  })

  it('accepts the 8 PARTIAL routes that delivered WETH', async function () {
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
        await check(route(routes[name]), spec),
        {
          ok: true,
          fallback: { tokenId, currencyCode, chainName: spec.chainDisplayName }
        },
        name
      )
    }
  })

  it('rejects the 3 PARTIAL routes that delivered unlisted tokens', async function () {
    assertRejected(await check(route(routes['0x9ed9ba13']), ethereum), 'near')
    assertRejected(await check(route(routes['0x8a357dc8']), hyperevm), 'across')
    assertRejected(
      await check(route(routes['0x9118b72e']), hyperevm),
      'symbiosis'
    )
  })

  it('accepts a same-chain swap', async function () {
    const steps = copy(routes['0x38537744']).filter(
      step => step.type === 'swap'
    )
    assert.deepEqual(await check(route(steps), arbitrum), { ok: true })
  })

  it('rejects a cross-chain route with no bridge step, with nothing to deny', async function () {
    const steps = copy(routes['0x38537744']).filter(
      step => step.type === 'swap'
    )
    const result = await checkLifiRoute(
      {
        action: { fromChainId: 1, toChainId: 42161 },
        includedSteps: asIncludedSteps(steps)
      },
      makeWallet(arbitrum).wallet
    )
    assertRejected(result, undefined)
  })

  it('rejects a route with two bridges', async function () {
    // A fee, then the Arbitrum bridge, which this bridges again:
    const steps = copy(quotes['eth-arb-eth'].includedSteps)
    steps.push(copy(steps[1]))
    assertRejected(await check(route(steps), arbitrum), 'arbitrum')
  })

  it('rejects a bridge to another chain than the route ends on', async function () {
    const quote = copy(quotes['usdcbase-unieth'])
    crossOf(quote.includedSteps).action.toChainId = 10
    assertRejected(await check(quoteRoute(quote), ethereum), 'polymer')
  })

  it('accepts USDT bridged into its USDT0 copies', async function () {
    for (const copyKey of ['USDT0', 'USD₮0']) {
      const steps = copy(quotes['eth-arb-eth'].includedSteps)
      const { fromToken, toToken } = crossOf(steps).action
      Object.assign(fromToken, { symbol: 'USDT', coinKey: 'USDT' })
      Object.assign(toToken, { symbol: copyKey, coinKey: copyKey })
      crossOf(steps).tool = 'glacis'
      assert.deepEqual(await check(route(steps), arbitrum), { ok: true })
    }
  })

  it('compares a token with no coin key by its symbol', async function () {
    const bridgeTokens = async (
      from: { symbol: string; coinKey?: string },
      to: { symbol: string; coinKey?: string }
    ): Promise<LifiRouteCheck> => {
      const steps = copy(quotes['eth-arb-eth'].includedSteps)
      const { action } = crossOf(steps)
      action.fromToken = { address: ZERO_ADDRESS, ...from }
      action.toToken = { address: ZERO_ADDRESS, ...to }
      return await check(route(steps), arbitrum)
    }
    // LI.FI gives UNI a coin key on some chains, but not on Ethereum:
    const accepted = await bridgeTokens(
      { symbol: 'UNI' },
      { symbol: 'UNI', coinKey: 'UNI' }
    )
    assert.isTrue(accepted.ok)
    const same = await bridgeTokens({ symbol: 'PEPE' }, { symbol: 'PEPE' })
    assert.isTrue(same.ok)
    assertRejected(
      await bridgeTokens({ symbol: 'UNI' }, { symbol: 'INX' }),
      'arbitrum'
    )
  })

  it('ignores a fee collected after the bridge', async function () {
    const [fee, cross] = copy(quotes['eth-arb-eth'].includedSteps)
    assert.equal(fee.tool, 'feeCollection')
    // With no fallback named, the bridge counts as the last step:
    const result = await check(
      {
        action: quotes['eth-arb-eth'].action,
        includedSteps: asIncludedSteps([cross, fee])
      },
      arbitrum
    )
    assert.deepEqual(result, { ok: true })
  })

  it('matches a Solana fallback by its exact mint', async function () {
    const solanaRoute = (mint: string): ReturnType<typeof route> => {
      const quote = copy(quotes['usdcbase-unieth'])
      const { action } = crossOf(quote.includedSteps)
      action.toChainId = SOLANA_CHAIN_ID
      action.toToken.address = mint
      quote.action.toChainId = SOLANA_CHAIN_ID
      return quoteRoute(quote)
    }
    assert.deepEqual(await check(solanaRoute(SOL_USDC), solana), {
      ok: true,
      fallback: { tokenId: SOL_USDC, currencyCode: 'USDC', chainName: 'Solana' }
    })
    assertRejected(
      await check(solanaRoute(SOL_USDC.toLowerCase()), solana),
      'polymer'
    )
  })

  it('rejects a fallback address the chain refuses', async function () {
    const quote = copy(quotes['usdcbase-unieth'])
    crossOf(quote.includedSteps).action.toToken.address = SOL_USDC
    assertRejected(await check(quoteRoute(quote), ethereum), 'polymer')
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
    logs: string[]
    warnings: string[]
    /** What the info server answers, 'not found' unless a test sets it */
    info: { json?: unknown }
    /** Tokens LI.FI does not know, by address */
    unlistedTokens: Set<string>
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
    const info: Harness['info'] = {}
    const unlistedTokens = new Set<string>()
    const logs: string[] = []
    const warnings: string[] = []
    const log = Object.assign(
      (...args: unknown[]) => logs.push(args.join(' ')),
      { warn: (...args: unknown[]) => warnings.push(args.join(' ')) }
    )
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
      if (url.includes('v1/token')) {
        const token = new URL(url).searchParams.get('token') ?? ''
        const isUnlisted = unlistedTokens.has(token)
        return { ok: !isUnlisted, status: isUnlisted ? 404 : 200 }
      }
      // The info server is optional, and the plugin falls back to defaults:
      if (info.json == null) {
        return {
          ok: false,
          status: 404,
          text: async () => 'Unknown app' + '.'.repeat(1000)
        }
      }
      return { ok: true, status: 200, json: async () => info.json }
    }

    const from = makeWallet(fromSpec, balance)
    const to = makeWallet(toSpec)
    const plugin = makeLifiPlugin(({
      initOptions: {},
      io: { fetch, fetchCors: fetch },
      log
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
      signed: from.signed,
      logs,
      warnings,
      info,
      unlistedTokens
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

  it('logs an info server outage when it starts and clears', async function () {
    const json = quotes['usdcbase-unieth']
    const { fetchQuote, info, logs, warnings } = makeHarness(
      [{ json }, { json }, { json }],
      base,
      BASE_USDC,
      ethereum,
      ETH_UNI
    )
    await fetchQuote('500000000')
    await fetchQuote('500000000')
    assert.deepEqual(warnings, [
      `LI.FI exchangeInfo failed, using defaults: Error: HTTP 404: Unknown app${'.'.repeat(
        189
      )}`
    ])

    info.json = { swap: { plugins: {} } }
    await fetchQuote('500000000')
    assert.lengthOf(warnings, 1)
    assert.deepEqual(logs, ['LI.FI exchangeInfo loads again'])
  })

  it('names EVM chains by id and others by LI.FI key', async function () {
    const evm = makeHarness([], base, BASE_USDC, ethereum, ETH_UNI)
    await expectSwapError(evm.fetchQuote('500000000'), 'Error')
    assert.include(evm.quoteUrls[0], 'fromChain=8453&toChain=1&')

    const sol = makeHarness([], base, BASE_USDC, solana, SOL_USDC)
    await expectSwapError(sol.fetchQuote('500000000'), 'Error')
    assert.include(sol.quoteUrls[0], 'fromChain=8453&toChain=sol&')
  })

  it('refuses an EVM chain Edge does not trade on LI.FI', async function () {
    const pulsechain: WalletSpec = {
      pluginId: 'pulsechain',
      currencyCode: 'PLS',
      chainDisplayName: 'PulseChain',
      evmChainId: 369,
      tokens: {}
    }
    const { quoteUrls, fetchQuote } = makeHarness(
      [],
      base,
      BASE_USDC,
      pulsechain,
      null
    )
    await expectSwapError(fetchQuote('500000000'))
    assert.lengthOf(quoteUrls, 0)
  })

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
    const { logs, quoteUrls, fetchQuote, warnings } = makeHarness(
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

    // A refusal is an expected outcome, traceable by LI.FI's quote id:
    const { id } = quotes['eth-bscusdt-symbiosis']
    const refusal = `LI.FI quote ${id} (chain 1 to 56) refused: symbiosis: bridges USDC into USDT`
    assert.deepEqual(logs, [refusal, refusal])
    assert.isFalse(warnings.some(warning => warning.includes('refused')))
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

  it('fails a cross-chain route whose steps it cannot read', async function () {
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
    // The cleaner's own error, since the pair may well be supported:
    await expectSwapError(fetchQuote(ETH_AMOUNT), 'TypeError')
    assert.equal(quoteUrls.length, 1)
  })

  it('quotes a same-chain swap whose steps it cannot read', async function () {
    const json = copy(quotes['usdcbase-unieth'])
    json.action.fromChainId = 1
    json.action.fromToken.address = `0x${ETH_USDC}`
    const includedSteps = [
      { tool: 'feeCollection', toolDetails: { name: 'Integrator Fee' } },
      { tool: 'sushiswap', toolDetails: { name: 'SushiSwap' } },
      { type: 'swap' }
    ]
    const { fetchQuote, signed, warnings } = makeHarness(
      [{ json: { ...json, includedSteps } }],
      ethereum,
      ETH_USDC,
      ethereum,
      ETH_UNI
    )
    const quote = await fetchQuote('500000000')
    await quote.approve()
    assert.equal(
      signed[signed.length - 1].metadata?.notes,
      'Route: [SushiSwap]'
    )
    assert.isTrue(
      warnings.some(warning => warning.includes(`${json.id} has steps`))
    )
  })

  it('leaves the note out when no unreadable step has a name', async function () {
    const json = copy(quotes['usdcbase-unieth'])
    json.action.fromChainId = 1
    json.action.fromToken.address = `0x${ETH_USDC}`
    const includedSteps = [
      { tool: 'feeCollection', toolDetails: { name: 'Integrator Fee' } },
      { type: 'swap' }
    ]
    const { fetchQuote, signed } = makeHarness(
      [{ json: { ...json, includedSteps } }],
      ethereum,
      ETH_USDC,
      ethereum,
      ETH_UNI
    )
    const quote = await fetchQuote('500000000')
    await quote.approve()
    assert.isUndefined(signed[signed.length - 1].metadata?.notes)
  })

  it('surfaces an outage on the retry', async function () {
    const { quoteUrls, fetchQuote } = makeHarness(
      [
        { json: quotes['eth-bscusdt-symbiosis'] },
        { status: 429, text: '{"message":"Rate limit exceeded","code":1005}' }
      ],
      ethereum,
      null,
      bsc,
      BSC_USDT
    )
    await expectSwapError(fetchQuote(ETH_AMOUNT), 'Error')
    assert.equal(quoteUrls.length, 2)
  })

  /** Quotes against a single refusal, returning the error it becomes as text */
  const fetchRefusal = async (
    status: number,
    text: string,
    unlistedToken?: string
  ): Promise<string> => {
    const { fetchQuote, unlistedTokens } = makeHarness(
      [{ status, text }],
      ethereum,
      null,
      bsc,
      BSC_USDT
    )
    if (unlistedToken != null) unlistedTokens.add(unlistedToken)
    return await fetchQuote(ETH_AMOUNT).then(
      () => 'a quote',
      (e: unknown) => String(e)
    )
  }

  /** LI.FI's reply when it tried tools and each failed with its own code */
  const failedTools = (...codes: string[]): string =>
    JSON.stringify({
      message: 'No available quotes for the requested transfer',
      code: 1002,
      errors: {
        filteredOut: [],
        failed: codes.map(code => ({
          overallPath: '1:ETH-near-56:USDT',
          subpaths: { '1:ETH-near-56:USDT': [{ errorType: 'NO_QUOTE', code }] }
        }))
      }
    })

  it('maps a refused quote by the codes of the tools LI.FI tried', async function () {
    const cases: Array<[number, string, string]> = [
      [404, failedTools('NO_POSSIBLE_ROUTE'), 'SwapCurrencyError'],
      [400, '{"message":"No route","code":1002}', 'SwapCurrencyError'],
      [400, '{"message":"No route","code":"1002"}', 'SwapCurrencyError'],
      [
        404,
        failedTools('NO_POSSIBLE_ROUTE', 'TOOL_TIMEOUT'),
        'SwapCurrencyError'
      ],
      [404, '<html>Not found</html>', 'Error'],
      [
        404,
        failedTools('NO_POSSIBLE_ROUTE', 'AMOUNT_TOO_LOW'),
        'SwapBelowLimitError'
      ],
      [404, failedTools('FEES_HIGHER_THAN_AMOUNT'), 'SwapBelowLimitError'],
      [404, failedTools('AMOUNT_TOO_HIGH'), 'SwapAboveLimitError'],
      [404, failedTools('INSUFFICIENT_LIQUIDITY'), 'SwapAboveLimitError'],
      [
        404,
        failedTools('DIFFERENT_RECIPIENT_NOT_SUPPORTED', 'NO_POSSIBLE_ROUTE'),
        'SwapAddressError'
      ],
      [
        404,
        failedTools('DIFFERENT_RECIPIENT_NOT_SUPPORTED', 'AMOUNT_TOO_LOW'),
        'SwapBelowLimitError'
      ],
      [
        404,
        failedTools('AMOUNT_TOO_HIGH', 'AMOUNT_TOO_LOW'),
        'SwapBelowLimitError'
      ]
    ]
    for (const [status, text, name] of cases) {
      const error = await fetchRefusal(status, text)
      assert.isTrue(error.startsWith(`${name}: `), `${text} gave ${error}`)
    }
  })

  it('blames the pair for a refused parameter only when a token is unlisted', async function () {
    const text = '{"message":"Invalid parameter","code":1011}'
    for (const unlistedToken of [ZERO_ADDRESS, `0x${BSC_USDT}`]) {
      const error = await fetchRefusal(400, text, unlistedToken)
      assert.match(error, /^SwapCurrencyError: /)
    }
    assert.equal(
      await fetchRefusal(400, text),
      'Error: LI.FI quote failed: HTTP 400, code 1011: Invalid parameter'
    )
  })

  it('does not blame the pair when every tool was down', async function () {
    assert.equal(
      await fetchRefusal(404, failedTools('TOOL_TIMEOUT', 'RPC_ERROR')),
      'Error: LI.FI quote failed: HTTP 404, code 1002, TOOL_TIMEOUT, RPC_ERROR: No available quotes for the requested transfer'
    )
  })

  it('names an outage without its whole reply', async function () {
    const limited = await fetchRefusal(
      429,
      '{"message":"Rate limit exceeded","code":1005,"trace":"abc"}'
    )
    assert.equal(
      limited,
      'Error: LI.FI quote failed: HTTP 429, code 1005: Rate limit exceeded'
    )
    assert.equal(
      await fetchRefusal(502, '<html>' + 'x'.repeat(1000)),
      `Error: LI.FI quote failed: HTTP 502, code none: <html>${'x'.repeat(194)}`
    )
  })

  it('gives up when the retry finds no route', async function () {
    const { quoteUrls, fetchQuote } = makeHarness(
      [
        { json: quotes['eth-bscusdt-symbiosis'] },
        { status: 404, text: failedTools('NO_POSSIBLE_ROUTE') }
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
      ethereumIcp,
      ETH_ICP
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

  it('lets a max swap fit under the limit once its fee is off', async function () {
    const json = copy(quotes['eth-bscusdt-denysym'])
    json.estimate.fromAmount = '100000000000000000'
    const { quoteUrls, fetchMaxQuote } = makeHarness(
      [
        { status: 404, text: failedTools('AMOUNT_TOO_HIGH') },
        { json },
        { json: quotes['eth-bscusdt-denysym'] }
      ],
      ethereum,
      null,
      bsc,
      BSC_USDT,
      ETH_AMOUNT
    )
    await fetchMaxQuote()
    assert.deepEqual(
      quoteUrls.map(url => new URL(url).searchParams.get('fromAmount')),
      [ETH_AMOUNT, '100000000000000000', ETH_AMOUNT]
    )
  })

  it('refuses a max swap whose final amount is over the limit', async function () {
    const json = copy(quotes['eth-bscusdt-denysym'])
    json.estimate.fromAmount = '100000000000000000'
    const refusal = { status: 404, text: failedTools('AMOUNT_TOO_HIGH') }
    const { fetchMaxQuote } = makeHarness(
      [refusal, { json }, refusal],
      ethereum,
      null,
      bsc,
      BSC_USDT,
      ETH_AMOUNT
    )
    await expectSwapError(fetchMaxQuote(), 'SwapAboveLimitError')
  })

  it('gives a max probe and its final quote one retry between them', async function () {
    const { quoteUrls, fetchMaxQuote } = makeHarness(
      [
        { json: quotes['eth-bscusdt-symbiosis'] },
        { json: quotes['eth-bscusdt-denysym'] },
        // A second bridge to blame, which only a second retry would deny:
        { json: quotes['eth-bscusdt-symbiosis'] }
      ],
      ethereum,
      null,
      bsc,
      BSC_USDT,
      ETH_AMOUNT
    )
    await expectSwapError(fetchMaxQuote())
    assert.equal(quoteUrls.length, 3)
  })
})
