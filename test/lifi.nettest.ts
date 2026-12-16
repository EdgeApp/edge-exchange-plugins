// Live contract tests for LI.FI's /v1/quote, run by `npm run nettest`.
//
// Service: https://li.quest/v1/quote (keyless). Read-only: every case asks
// for quotes, and the one approval signs into a fake wallet that never
// broadcasts.
//
// Pins the odd-input catalog entry "LI.FI /v1/quote: bridge output differs
// from the requested token; a failed destination swap pays it out".

import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapRequest,
  EdgeTokenId,
  EdgeTransaction
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  asIncludedSteps,
  asV1Quote,
  checkLifiRoute,
  makeLifiPlugin
} from '../src/swap/defi/lifi'

const LIFI_QUOTE = 'https://li.quest/v1/quote'
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
// A public address, used only as the quote's sender and receiver:
const ADDRESS = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'

const ETH_USDC = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const ETH_ICP = '00f3c42833c3170159af4e92dbb451fb3f708917'
const BASE_USDC = '833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const BSC_USDT = '55d398326f99059ff775485246999027b3197955'

interface WalletSpec {
  pluginId: string
  currencyCode: string
  chainDisplayName: string
  tokens: { [tokenId: string]: [string, number] }
}

const makeWallet = (
  spec: WalletSpec
): { wallet: EdgeCurrencyWallet; signed: EdgeTransaction[] } => {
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
    hasTokenDetection: true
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
  const wallet = ({
    id: `${spec.pluginId}-wallet`,
    balanceMap: new Map([[null, '0']]),
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens },
    detectedTokenIds: [],
    enabledTokenIds: [],
    getAddresses: async () => [
      { addressType: 'publicAddress', publicAddress: ADDRESS }
    ],
    makeSpend: async (spendInfo: EdgeSpendInfo) =>
      (({
        networkFee: '0',
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId,
        txid: '0x01'
      } as unknown) as EdgeTransaction),
    signTx: async (tx: EdgeTransaction) => {
      signed.push(tx)
      return tx
    },
    broadcastTx: async (tx: EdgeTransaction) => tx,
    saveTx: async () => {}
  } as unknown) as EdgeCurrencyWallet
  return { wallet, signed }
}

const base: WalletSpec = {
  pluginId: 'base',
  currencyCode: 'ETH',
  chainDisplayName: 'Base',
  tokens: { [BASE_USDC]: ['USDC', 6] }
}
const ethereum: WalletSpec = {
  pluginId: 'ethereum',
  currencyCode: 'ETH',
  chainDisplayName: 'Ethereum',
  tokens: { [ETH_USDC]: ['USDC', 6], [ETH_ICP]: ['ICP', 8] }
}

const fetchQuoteJson = async (params: {
  [key: string]: string
}): Promise<unknown> => {
  const query = new URLSearchParams({
    fromAddress: ADDRESS,
    toAddress: ADDRESS,
    integrator: 'edgeapp',
    ...params
  })
  const response = await fetch(`${LIFI_QUOTE}?${query.toString()}`)
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`)
  return JSON.parse(text)
}

describe('lifi nettest', function () {
  this.timeout(60000)

  it('quotes USDC on Base to ICP on Ethereum only through a route Edge shows', async function () {
    const replies: unknown[] = []
    const warnings: string[] = []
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
      log: { warn: (...args: unknown[]) => warnings.push(args.join(' ')) }
    } as unknown) as EdgeCorePluginOptions)

    const from = makeWallet(base)
    const to = makeWallet(ethereum)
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
    for (const warning of warnings) console.log(`      warned: ${warning}`)

    // The route Edge offered passes the production check on its own:
    const offered = asV1Quote(replies[replies.length - 1])
    const check = checkLifiRoute(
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

  it('leaves out a denied bridge', async function () {
    const json = await fetchQuoteJson({
      fromChain: 'ETH',
      toChain: 'BSC',
      fromToken: ZERO_ADDRESS,
      toToken: `0x${BSC_USDT}`,
      fromAmount: '200000000000000000',
      denyBridges: 'symbiosis'
    })
    const steps = asIncludedSteps(asV1Quote(json).includedSteps)
    console.log(`      tools: ${steps.map(step => step.tool).join(', ')}`)
    assert.notInclude(
      steps.map(step => step.tool),
      'symbiosis'
    )
  })

  it('names the coin of each bridge step it routes', async function () {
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
      const quote = asV1Quote(await fetchQuoteJson(pair))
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
