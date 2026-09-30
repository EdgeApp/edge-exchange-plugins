import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSwapRequest,
  EdgeToken
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  MAINNET_CODE_TRANSCRIPTION,
  makeLetsExchangePlugin,
  SPECIAL_MAINNET_CASES,
  swapInfo
} from '../src/swap/central/letsexchange'
import {
  ChainCodeTickerMap,
  getChainAndTokenCodes
} from '../src/util/swapHelpers'

const USDT0_CONTRACT = '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb'

const makeFakeWallet = (
  pluginId: string,
  currencyCode: string
): EdgeCurrencyWallet => {
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier: '1000000000000000000' }]
  }
  return ({
    currencyInfo,
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: '0x1234' }]
    },
    currencyConfig: {
      // `SwapCurrencyError` reads the pluginId through here.
      currencyInfo,
      allTokens: {},
      async getTokenId(token: EdgeToken) {
        return String(token.networkLocation?.contractAddress).toLowerCase()
      }
    }
  } as unknown) as EdgeCurrencyWallet
}

const makeRequest = (
  toTokenId: string | null,
  toPluginId: string = 'hyperevm'
): EdgeSwapRequest => ({
  fromWallet: makeFakeWallet('ethereum', 'ETH'),
  toWallet: makeFakeWallet(toPluginId, 'HYPE'),
  fromTokenId: null,
  toTokenId,
  nativeAmount: '100000000000000000',
  quoteFor: 'from'
})

/**
 * LetsExchange lists HyperEVM as `HYPEEVM` and Hyperliquid's HyperCore as
 * `HYPE`, each with its own assets.
 */
const TICKERS: ChainCodeTickerMap = new Map([
  ['ETH', [{ tokenCode: 'ETH', contractAddress: null }]],
  [
    'HYPEEVM',
    [
      { tokenCode: 'HYPE', contractAddress: null },
      { tokenCode: 'USDT0', contractAddress: USDT0_CONTRACT }
    ]
  ],
  ['HYPE', [{ tokenCode: 'USDC', contractAddress: '0xhypercoreusdc' }]]
])

const getCodes = async (
  request: EdgeSwapRequest
): ReturnType<typeof getChainAndTokenCodes> =>
  await getChainAndTokenCodes(
    request,
    swapInfo,
    TICKERS,
    MAINNET_CODE_TRANSCRIPTION,
    SPECIAL_MAINNET_CASES
  )

describe('LetsExchange Hyperliquid codes', function () {
  it('sends native HYPE on the HYPEEVM network', async function () {
    const codes = await getCodes(makeRequest(null))
    assert.equal(codes.toMainnetCode, 'HYPEEVM')
    assert.equal(codes.toCurrencyCode, 'HYPE')
  })

  it('resolves HyperEVM tokens on the HYPEEVM network', async function () {
    const codes = await getCodes(makeRequest(USDT0_CONTRACT))
    assert.equal(codes.toMainnetCode, 'HYPEEVM')
    assert.equal(codes.toCurrencyCode, 'USDT0')
  })

  it('never resolves a HyperEVM token against HyperCore', async function () {
    await getCodes(makeRequest('0xhypercoreusdc')).then(
      () => assert.fail('expected SwapCurrencyError'),
      (error: unknown) => {
        assert.equal((error as Error).name, 'SwapCurrencyError')
      }
    )
  })
})

describe('LetsExchange HyperCore', function () {
  it('refuses HyperCore without asking for a quote', async function () {
    const uris: string[] = []
    const plugin = makeLetsExchangePlugin(({
      io: {
        async fetchCors(uri: string) {
          uris.push(uri)
          return { ok: true, status: 200, json: async () => [] }
        }
      },
      initOptions: { apiKey: 'test-key' },
      log: Object.assign(() => {}, { warn() {} })
    } as unknown) as EdgeCorePluginOptions)

    const error = await plugin
      .fetchSwapQuote(makeRequest(null, 'hypercore'), undefined, {
        infoPayload: {}
      })
      .catch((error: unknown) => error)
    assert.equal((error as Error).name, 'SwapCurrencyError')
    assert.deepEqual(
      uris.filter(uri => !uri.endsWith('/v2/coins')),
      []
    )
  })
})
