import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeExolixPlugin } from '../src/swap/central/exolix'

const HYPERCORE_USDC = '6d1e7cde53ba9467b783cb7c530ce054'
const PURR = 'c1fb593aeffbeb02f85e0308e9956a90'
const HFUN = 'baf265ef389da684513d98d68edf4eae'
/** A made-up token that reuses the PURR ticker. */
const FAKE_PURR = '00000000000000000000000000000bad'

const makeToken = (currencyCode: string, tokenId: string): object => ({
  currencyCode,
  denominations: [{ name: currencyCode, multiplier: '100000000' }],
  networkLocation: { contractAddress: `0x${tokenId}` }
})

const makeFakeWallet = (
  pluginId: string,
  currencyCode: string
): EdgeCurrencyWallet => {
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier: '100000000' }]
  }
  return ({
    currencyInfo,
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: '0x1234' }]
    },
    currencyConfig: {
      // `SwapCurrencyError` reads the pluginId through here.
      currencyInfo,
      allTokens: {
        [HYPERCORE_USDC]: makeToken('USDC', HYPERCORE_USDC),
        [PURR]: makeToken('PURR', PURR),
        [HFUN]: makeToken('HFUN', HFUN),
        [FAKE_PURR]: makeToken('PURR', FAKE_PURR)
      }
    }
  } as unknown) as EdgeCurrencyWallet
}

/** Asks for a quote, and returns the rate query plus the resulting error. */
const requestRate = async (
  pluginId: string,
  tokenId: string | null,
  /** Swaps the asset into BTC instead of out of it. */
  reverse: boolean = false
): Promise<{ error: unknown; queries: URLSearchParams[] }> => {
  const queries: URLSearchParams[] = []
  const plugin = makeExolixPlugin(({
    initOptions: { apiKey: '' },
    io: {
      async fetch(uri: string) {
        queries.push(new URL(uri).searchParams)
        return { ok: false, status: 422, json: async () => ({}) }
      }
    },
    log: Object.assign(() => {}, { warn() {}, error() {} })
  } as unknown) as EdgeCorePluginOptions)
  const btcWallet = makeFakeWallet('bitcoin', 'BTC')
  const otherWallet = makeFakeWallet(pluginId, 'HYPE')
  const request: EdgeSwapRequest = {
    fromWallet: reverse ? otherWallet : btcWallet,
    fromTokenId: reverse ? tokenId : null,
    toWallet: reverse ? btcWallet : otherWallet,
    toTokenId: reverse ? null : tokenId,
    nativeAmount: '1000000',
    quoteFor: 'from'
  }
  const error = await plugin
    .fetchSwapQuote(request, undefined, { infoPayload: {} })
    .catch((error: unknown) => error)
  return { error, queries }
}

describe('Exolix Hyperliquid codes', function () {
  it('sends native HyperCore HYPE on the HYPE network', async function () {
    const { queries } = await requestRate('hypercore', null)
    assert.equal(queries[0].get('coinTo'), 'HYPE')
    assert.equal(queries[0].get('coinToNetwork'), 'HYPE')
  })

  it('sends listed HyperCore tokens on the HYPE network', async function () {
    for (const [tokenId, code] of [
      [PURR, 'PURR'],
      [HFUN, 'HFUN']
    ]) {
      const into = await requestRate('hypercore', tokenId)
      assert.equal(into.queries[0].get('coinTo'), code)
      assert.equal(into.queries[0].get('coinToNetwork'), 'HYPE')
      const outOf = await requestRate('hypercore', tokenId, true)
      assert.equal(outOf.queries[0].get('coinFrom'), code)
      assert.equal(outOf.queries[0].get('coinFromNetwork'), 'HYPE')
    }
  })

  it('refuses any other HyperCore token', async function () {
    for (const tokenId of [HYPERCORE_USDC, FAKE_PURR]) {
      for (const reverse of [false, true]) {
        const { error, queries } = await requestRate(
          'hypercore',
          tokenId,
          reverse
        )
        assert.equal((error as Error).name, 'SwapCurrencyError')
        assert.deepEqual(queries, [])
      }
    }
  })

  it('never asks for a HyperEVM payout', async function () {
    // Exolix only pays HYPE out on HyperCore:
    const { error, queries } = await requestRate('hyperevm', null)
    assert.equal((error as Error).name, 'SwapCurrencyError')
    assert.deepEqual(queries, [])
  })
})
