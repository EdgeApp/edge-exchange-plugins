import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapRequest,
  EdgeToken,
  SwapAboveLimitError,
  SwapBelowLimitError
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
    async makeSpend(spendInfo: EdgeSpendInfo) {
      throw new Error(`spends ${spendInfo.spendTargets[0].nativeAmount ?? ''}`)
    },
    currencyConfig: {
      // `SwapCurrencyError` reads the pluginId through here.
      currencyInfo,
      allTokens: {
        [USDT0_CONTRACT]: {
          currencyCode: 'USDT0',
          denominations: [{ name: 'USDT0', multiplier: '1000000' }],
          networkLocation: { contractAddress: USDT0_CONTRACT }
        }
      },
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

// These cases run first, while the plugin module has no asset list cached.
describe('LetsExchange asset list', function () {
  const COINS = [
    { code: 'ETH', networks: [{ code: 'ETH', contract_address: null }] },
    {
      code: 'USDT0',
      networks: [{ code: 'HYPEEVM', contract_address: USDT0_CONTRACT }]
    }
  ]

  /** Requests a token quote while the asset list replies with `coins`, or fails. */
  const requestQuote = async (coins?: unknown): Promise<Error> => {
    const plugin = makeLetsExchangePlugin(({
      io: {
        fetchCors: async (uri: string) =>
          uri.endsWith('/v2/coins') && coins != null
            ? { ok: true, status: 200, json: async () => coins }
            : { ok: false, status: 503, text: async () => 'offline' }
      },
      initOptions: { apiKey: 'test-key' },
      log: Object.assign(() => {}, { warn() {} })
    } as unknown) as EdgeCorePluginOptions)
    return await plugin
      .fetchSwapQuote(makeRequest(USDT0_CONTRACT), undefined, {
        infoPayload: {}
      })
      .then(
        () => assert.fail('expected an error'),
        (error: Error) => error
      )
  }

  it('reports a list that never loaded as a provider error', async function () {
    const error = await requestQuote()
    assert.equal(error.name, 'Error')
    assert.include(error.message, 'asset list is not available')
  })

  it('keeps using a stale list when the refresh fails', async function () {
    await requestQuote(COINS)
    const realNow = Date.now
    Date.now = () => realNow() + 2 * 60 * 60 * 1000
    try {
      // The codes resolve, so the quote request itself is what fails:
      const error = await requestQuote()
      assert.include(error.message, 'error code 503')
    } finally {
      Date.now = realNow
    }
  })
})

describe('LetsExchange limits', function () {
  /** Requests 0.1 ETH, or that much HYPE, against the given limits. */
  const requestLimits = async (
    minAmount: string,
    maxAmount: string
  ): Promise<Error & Partial<SwapAboveLimitError & SwapBelowLimitError>> => {
    const coins = [
      { code: 'ETH', networks: [{ code: 'ETH', contract_address: null }] },
      { code: 'HYPE', networks: [{ code: 'HYPEEVM', contract_address: null }] }
    ]
    const info = { min_amount: minAmount, max_amount: maxAmount, amount: '1' }
    const plugin = makeLetsExchangePlugin(({
      io: {
        fetchCors: async (uri: string) => ({
          ok: true,
          status: 200,
          json: async () => (uri.endsWith('/v2/coins') ? coins : info)
        })
      },
      initOptions: { apiKey: 'test-key' },
      log: Object.assign(() => {}, { warn() {} })
    } as unknown) as EdgeCorePluginOptions)

    return await plugin
      .fetchSwapQuote(makeRequest(null), undefined, { infoPayload: {} })
      .then(
        () => assert.fail('expected an error'),
        (error: Error) => error
      )
  }

  it('reports the maximum when the amount is above it', async function () {
    const error = await requestLimits('0.01', '0.05')
    assert.equal(error.name, 'SwapAboveLimitError')
    assert.equal(error.nativeMax, '50000000000000000')
  })

  it('rounds its limits to whole units', async function () {
    const below = await requestLimits('0.2000000000000000001', '1')
    assert.equal(below.name, 'SwapBelowLimitError')
    assert.equal(below.nativeMin, '200000000000000001')
    const above = await requestLimits('0.01', '0.0500000000000000019')
    assert.equal(above.name, 'SwapAboveLimitError')
    assert.equal(above.nativeMax, '50000000000000001')
  })
})

describe('LetsExchange orders', function () {
  /** Requests a quote from 0.1 ETH, for an order that asks for `deposit`. */
  const requestDeposit = async (
    deposit: string,
    quoteFor: 'from' | 'to' = 'from'
  ): Promise<Error> => {
    const coins = [
      { code: 'ETH', networks: [{ code: 'ETH', contract_address: null }] },
      { code: 'HYPE', networks: [{ code: 'HYPEEVM', contract_address: null }] }
    ]
    const info = { min_amount: '0.01', max_amount: '0', amount: '1' }
    const order = {
      transaction_id: 'order',
      deposit_amount: deposit,
      deposit: '0x5678',
      withdrawal_amount: '6'
    }
    const plugin = makeLetsExchangePlugin(({
      io: {
        fetchCors: async (uri: string) => ({
          ok: true,
          status: 200,
          json: async () =>
            uri.endsWith('/v2/coins')
              ? coins
              : /\/info(-revert)?$/.test(uri)
              ? info
              : order
        })
      },
      initOptions: { apiKey: 'test-key' },
      log: Object.assign(() => {}, { warn() {} })
    } as unknown) as EdgeCorePluginOptions)

    const request = makeRequest(null)
    return await plugin
      .fetchSwapQuote({ ...request, quoteFor }, undefined, { infoPayload: {} })
      .then(
        () => assert.fail('expected an error'),
        (error: Error) => error
      )
  }

  it('refuses an order for another amount', async function () {
    // An order that asks for even slightly more would be paid short:
    for (const deposit of ['0.2', '0.10005', '0.10000001', '0.05']) {
      const error = await requestDeposit(deposit)
      assert.equal(error.name, 'SwapCurrencyError')
    }
  })

  it('never spends more than the requested amount', async function () {
    const roundedUp = await requestDeposit('0.100000009')
    assert.equal(roundedUp.message, 'spends 100000000000000000')
    const roundedDown = await requestDeposit('0.09999999')
    assert.equal(roundedDown.message, 'spends 99999990000000000')
  })

  it('takes the deposit of an order for an amount to receive', async function () {
    const error = await requestDeposit('0.2', 'to')
    assert.equal(error.message, 'spends 200000000000000000')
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
