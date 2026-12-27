// Live contract tests for LI.FI's /v1/quote, run by `npm run nettest`.
//
// Service: https://li.quest/v1/quote (keyless). Read-only: every case asks
// for quotes, and the one approval signs into a fake wallet that never
// broadcasts.
//
// Pins the odd-input catalog entry "LI.FI /v1/quote: bridge output differs
// from the requested token; a failed destination swap pays it out".

import { assert } from 'chai'
import { asJSON } from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeSwapRequest,
  EdgeTokenId
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  asIncludedSteps,
  asV1Quote,
  checkLifiRoute,
  makeLifiPlugin,
  SOLVER_BRIDGES
} from '../src/swap/defi/lifi'
import {
  ARB_USDT,
  arbitrum,
  base,
  BASE_USDC,
  BSC_USDT,
  ETH_ICP,
  ethereum,
  ethereumIcp,
  hyperevm,
  makeWallet,
  WalletSpec
} from './fakeLifiWallets'

const LIFI_QUOTE = 'https://li.quest/v1/quote'
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
// A public address, used only as the quote's sender and receiver:
const ADDRESS = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'

const ETH_USDT = 'dac17f958d2ee523a2206206994597c13d831ec7'

const fetchLiveQuote = async (params: {
  [key: string]: string
}): Promise<ReturnType<typeof asV1Quote>> => {
  const query = new URLSearchParams({
    fromAddress: ADDRESS,
    toAddress: ADDRESS,
    integrator: 'edgeapp',
    ...params
  })
  const response = await fetch(`${LIFI_QUOTE}?${query.toString()}`)
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`)
  return asJSON(asV1Quote)(text)
}

describe('lifi nettest', function () {
  this.timeout(60000)

  it('quotes USDC on Base to ICP on Ethereum only through a route Edge shows', async function () {
    const replies: unknown[] = []
    const logs: string[] = []
    const log = (...args: unknown[]): void => {
      logs.push(args.join(' '))
    }
    const io = {
      fetch: async (url: string, opts?: RequestInit) => {
        const response = await fetch(url, opts)
        if (!url.includes('v1/quote') || !response.ok) return response
        const json: unknown = await response.json()
        replies.push(json)
        return { ok: true, status: 200, json: async () => json }
      }
    }
    const plugin = makeLifiPlugin(({
      initOptions: {},
      io: { ...io, fetchCors: io.fetch },
      log: Object.assign(log, { warn: log })
    } as unknown) as EdgeCorePluginOptions)

    const from = makeWallet(base)
    const to = makeWallet(ethereumIcp)
    const request: EdgeSwapRequest = {
      fromWallet: from.wallet,
      toWallet: to.wallet,
      fromTokenId: BASE_USDC,
      toTokenId: ETH_ICP as EdgeTokenId,
      nativeAmount: '500000000',
      quoteFor: 'from'
    }
    const quote = await plugin.fetchSwapQuote(request, undefined, {
      infoPayload: {},
      promoCode: undefined
    })
    console.log(`      quote replies: ${replies.length}`)
    for (const line of logs) console.log(`      logged: ${line}`)

    // The route Edge offered passes the production check on its own:
    const offered = asV1Quote(replies[replies.length - 1])
    const check = await checkLifiRoute(
      { ...offered, includedSteps: asIncludedSteps(offered.includedSteps) },
      to.wallet
    )
    assert.isTrue(check.ok)

    await quote.approve()
    const notes = from.signed[from.signed.length - 1].metadata?.notes ?? ''
    console.log(`      notes: ${notes.replace(/\n/g, ' | ')}`)
    assert.match(notes, /^Route: USDC \(Base\) → \[/)
    assert.match(notes, /→ ICP \(Ethereum\)/)
    if (check.ok && check.fallback != null) {
      assert.include(
        notes,
        `\nIf the swap on Ethereum fails, you receive ${check.fallback.currencyCode} on Ethereum.`
      )
      assert.include(['USDC', 'ICP', 'ETH'], check.fallback.currencyCode)
    }
  })

  it('maps live refusals to the errors Edge shows', async function () {
    const plugin = makeLifiPlugin(({
      initOptions: {},
      io: { fetch, fetchCors: fetch },
      log: Object.assign(() => {}, { warn: () => {} })
    } as unknown) as EdgeCorePluginOptions)
    // Dust is left out: LI.FI quotes it on some routes and refuses it on others
    const unlistedToken = '00000000000000000000000000000000000000ab'
    const cases: Array<{
      from: WalletSpec
      fromTokenId: EdgeTokenId
      to: WalletSpec
      toTokenId: EdgeTokenId
      nativeAmount: string
      name: string
    }> = [
      {
        from: base,
        fromTokenId: BASE_USDC,
        to: hyperevm,
        toTokenId: null,
        nativeAmount: '50000000000000',
        name: 'SwapAboveLimitError'
      },
      {
        from: ethereum,
        fromTokenId: null,
        to: { ...base, tokens: { [unlistedToken]: ['FAKE', 18] } },
        toTokenId: unlistedToken,
        nativeAmount: '100000000000000000',
        name: 'SwapCurrencyError'
      }
    ]
    for (const {
      from,
      fromTokenId,
      to,
      toTokenId,
      nativeAmount,
      name
    } of cases) {
      const request: EdgeSwapRequest = {
        fromWallet: makeWallet(from).wallet,
        toWallet: makeWallet(to).wallet,
        fromTokenId,
        toTokenId,
        nativeAmount,
        quoteFor: 'from'
      }
      const error = await plugin
        .fetchSwapQuote(request, undefined, {
          infoPayload: {},
          promoCode: undefined
        })
        .then(
          () => 'a quote',
          (e: unknown) => String(e)
        )
      console.log(`      ${error}`)
      assert.isTrue(error.startsWith(`${name}: `), error)
    }
  })

  it('leaves out a denied bridge', async function () {
    const params = {
      fromChain: 'ETH',
      toChain: 'BSC',
      fromToken: ZERO_ADDRESS,
      toToken: `0x${BSC_USDT}`,
      fromAmount: '200000000000000000'
    }
    const fetchBridges = async (
      extraParams: { denyBridges?: string } = {}
    ): Promise<string[]> => {
      const quote = await fetchLiveQuote({ ...params, ...extraParams })
      return asIncludedSteps(quote.includedSteps)
        .filter(step => step.type === 'cross')
        .map(step => step.tool)
    }

    // Deny whichever bridge LI.FI prefers today, so the denial has an effect:
    const [preferred] = await fetchBridges()
    const retried = await fetchBridges({ denyBridges: preferred })
    console.log(`      ${preferred}, then ${retried.join(', ')}`)
    assert.lengthOf(retried, 1)
    assert.notInclude(retried, preferred)
  })

  it('bridges USDT into its USDT0 copy on a route Edge accepts', async function () {
    const quote = await fetchLiveQuote({
      fromChain: 'ETH',
      toChain: 'ARB',
      fromToken: `0x${ETH_USDT}`,
      toToken: `0x${ARB_USDT}`,
      fromAmount: '500000000',
      // A solver may deliver any asset, so only other bridges are compared:
      denyBridges: [...SOLVER_BRIDGES].join(',')
    })
    const includedSteps = asIncludedSteps(quote.includedSteps)
    const [cross] = includedSteps.filter(step => step.type === 'cross')
    const { fromToken, toToken } = cross.action
    console.log(
      `      ${cross.tool}: ${String(fromToken.coinKey)} to ${String(
        toToken.coinKey
      )}`
    )
    assert.isFalse(SOLVER_BRIDGES.has(cross.tool))
    assert.equal(fromToken.coinKey, 'USDT')
    assert.include(['USDT0', 'USD₮0'], toToken.coinKey)

    const check = await checkLifiRoute(
      { ...quote, includedSteps },
      makeWallet(arbitrum).wallet
    )
    assert.isTrue(check.ok)
  })

  it('names the coin of each step on a bridge that keeps the asset', async function () {
    const pairs: Array<{ [key: string]: string }> = [
      {
        fromChain: 'BAS',
        toChain: 'ETH',
        fromToken: `0x${BASE_USDC}`,
        toToken: `0x${ETH_ICP}`,
        fromAmount: '500000000'
      },
      {
        fromChain: 'ETH',
        toChain: 'ARB',
        fromToken: ZERO_ADDRESS,
        toToken: ZERO_ADDRESS,
        fromAmount: '100000000000000000'
      },
      {
        fromChain: 'ETH',
        toChain: 'BSC',
        fromToken: ZERO_ADDRESS,
        toToken: `0x${BSC_USDT}`,
        fromAmount: '200000000000000000'
      }
    ]
    for (const pair of pairs) {
      const quote = await fetchLiveQuote({
        ...pair,
        // The route check never reads the coin a solver delivers:
        denyBridges: [...SOLVER_BRIDGES].join(',')
      })
      const steps = asIncludedSteps(quote.includedSteps)
      const crosses = steps.filter(step => step.type === 'cross')
      console.log(
        `      ${pair.fromChain} to ${pair.toChain}: ${steps
          .map(
            step =>
              `${step.type}:${step.tool} ${
                step.action.fromToken.coinKey ?? '?'
              }>${step.action.toToken.coinKey ?? '?'}`
          )
          .join(', ')}`
      )
      assert.lengthOf(crosses, 1)
      assert.equal(crosses[0].action.toChainId, quote.action.toChainId)
      assert.isString(crosses[0].action.fromToken.coinKey)
      assert.isString(crosses[0].action.toToken.coinKey)
    }
  })
})
