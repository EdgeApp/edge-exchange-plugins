import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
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
  currencyCode: string,
  balance: string = '0',
  multiplier: string = '100000000'
): EdgeCurrencyWallet => {
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier }]
  }
  return ({
    balanceMap: new Map([[null, balance]]),
    currencyInfo,
    // The network fee is 100 units:
    async getMaxSpendable() {
      return String(Number(balance) - 100)
    },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: '0x1234' }]
    },
    async makeSpend(spendInfo: EdgeSpendInfo) {
      return { networkFee: '0', networkFees: [], ...spendInfo }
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

describe('Exolix orders', function () {
  interface Reply {
    status?: number
    body: unknown
  }

  interface Replies {
    order?: Reply
    rate?: Reply
    usdRate?: Reply
  }

  const RATE = {
    fromAmount: 0.01,
    toAmount: 1,
    message: null,
    minAmount: 0.001,
    withdrawMin: 0.001,
    maxAmount: 10,
    withdrawMax: 6000
  }
  const ORDER = {
    id: 'exabc',
    amount: 0.01,
    amountTo: 1,
    depositAddress: 'bc1deposit',
    depositExtraId: null
  }

  const makeUsdRate = (exchangeRate: string, code = 'BTC'): object => ({
    currency_pair: `${code}_iso:USD`,
    date: '2026-01-01T00:00:00.000Z',
    exchangeRate
  })

  /** The fields of a quote or a swap error, whichever came back. */
  interface QuoteResult {
    direction: string
    fromNativeAmount: string
    message: string
    name: string
    nativeMax: string
    nativeMin: string
    toNativeAmount: string
  }

  interface Order {
    amount: number
    withdrawalAmount?: number
  }

  interface Outcome {
    result: QuoteResult
    calls: string[]
    orders: Order[]
    warnings: string[]
  }

  /** Swaps 0.01 BTC, and returns the outcome and the requests it took. */
  const requestQuote = async (
    replies: Replies,
    changes: Partial<EdgeSwapRequest> = {}
  ): Promise<Outcome> => {
    const { order = { body: ORDER }, rate = { body: RATE } } = replies
    const {
      usdRate = {
        body: { data: [makeUsdRate('100000')] }
      }
    } = replies
    const calls: string[] = []
    const orders: Order[] = []
    const warnings: string[] = []

    const answer = async (
      uri: string,
      opts: { body?: string } = {}
    ): Promise<object> => {
      const [reply, name] = uri.includes('exchangeRates')
        ? [usdRate, 'usdRate']
        : uri.includes('/transactions')
        ? [order, 'order']
        : [rate, 'rate']
      calls.push(name)
      if (name === 'order') orders.push(JSON.parse(opts.body ?? ''))
      const { body, status = 200 } = reply
      const text = typeof body === 'string' ? body : JSON.stringify(body)
      return {
        ok: status < 300,
        status,
        json: async () => JSON.parse(text),
        text: async () => text
      }
    }

    // The USD rates come through the global `fetch`:
    const globals = (global as unknown) as { fetch: unknown }
    const realFetch = globals.fetch
    globals.fetch = answer
    try {
      const plugin = makeExolixPlugin(({
        initOptions: { apiKey: '' },
        io: { fetch: answer },
        log: Object.assign(() => {}, {
          warn(message: string) {
            warnings.push(message)
          },
          error() {}
        })
      } as unknown) as EdgeCorePluginOptions)
      const result: unknown = await plugin
        .fetchSwapQuote(
          {
            fromWallet: makeFakeWallet('bitcoin', 'BTC'),
            fromTokenId: null,
            toWallet: makeFakeWallet('hypercore', 'HYPE'),
            toTokenId: null,
            nativeAmount: '1000000',
            quoteFor: 'from',
            ...changes
          },
          undefined,
          { infoPayload: {} }
        )
        .catch((error: unknown) => error)
      return { result: result as QuoteResult, calls, orders, warnings }
    } finally {
      globals.fetch = realFetch
    }
  }

  it('checks the value of a swap before it creates the order', async function () {
    const { result, calls } = await requestQuote({})
    assert.equal(result.fromNativeAmount, '1000000')
    assert.equal(result.toNativeAmount, '100000000')
    assert.deepEqual(calls, ['usdRate', 'rate', 'order'])
  })

  it('creates no order above the maximum value', async function () {
    const { result, calls } = await requestQuote({
      usdRate: {
        body: {
          data: [makeUsdRate('14000000')]
        }
      }
    })
    assert.equal(result.name, 'SwapAboveLimitError')
    // $70,000 at $14,000,000 per BTC:
    assert.equal(result.nativeMax, '500000')
    assert.equal(result.direction, 'from')
    assert.deepEqual(calls, ['usdRate', 'rate'])
  })

  it('rounds the maximum down to a whole unit', async function () {
    const { result } = await requestQuote({
      usdRate: { body: { data: [makeUsdRate('13000000')] } }
    })
    // $70,000 at $13,000,000 per BTC is 538461.5 units:
    assert.equal(result.nativeMax, '538461')
  })

  it('creates no order above the maximum Exolix names', async function () {
    const { result, calls } = await requestQuote({
      rate: {
        status: 422,
        body: {
          fromAmount: 0.01,
          toAmount: 0,
          message: 'Amount to exchange is higher',
          minAmount: 0.001,
          maxAmount: 0.005
        }
      }
    })
    assert.equal(result.name, 'SwapAboveLimitError')
    assert.equal(result.nativeMax, '500000')
    assert.equal(result.direction, 'from')
    assert.deepEqual(calls, ['usdRate', 'rate'])
  })

  it('rounds fractional limits toward the amounts Exolix accepts', async function () {
    // One BTC or HYPE is 1000 units here, so 0.0015 is 1.5 units:
    const wallets = {
      fromWallet: makeFakeWallet('bitcoin', 'BTC', '0', '1000'),
      toWallet: makeFakeWallet('hypercore', 'HYPE', '0', '1000')
    }
    const cases: Array<[object, 'from' | 'to', Partial<QuoteResult>]> = [
      [
        { minAmount: 0.0015 },
        'from',
        { name: 'SwapBelowLimitError', nativeMin: '2' }
      ],
      [
        { withdrawMin: 0.0015 },
        'to',
        { name: 'SwapBelowLimitError', nativeMin: '2' }
      ],
      [
        { minAmount: 0, maxAmount: 0.0005 },
        'from',
        { name: 'SwapAboveLimitError', nativeMax: '0' }
      ]
    ]
    for (const [rate, quoteFor, expected] of cases) {
      const { result, orders } = await requestQuote(
        { rate: { body: { ...RATE, ...rate } } },
        { ...wallets, nativeAmount: '1', quoteFor }
      )
      assert.equal(result.name, expected.name)
      assert.equal(result.nativeMin, expected.nativeMin)
      assert.equal(result.nativeMax, expected.nativeMax)
      assert.equal(result.direction, quoteFor)
      assert.deepEqual(orders, [])
    }
  })

  it('never spends more than the request', async function () {
    // The request goes out as a float, which rounds this amount up to 1:
    const nativeAmount = '999999999999999999'
    const { result, orders } = await requestQuote(
      {
        order: { body: { ...ORDER, amount: 1 } },
        usdRate: { body: { data: [makeUsdRate('1000')] } }
      },
      {
        fromWallet: makeFakeWallet(
          'bitcoin',
          'BTC',
          '0',
          '1000000000000000000'
        ),
        nativeAmount
      }
    )
    assert.equal(orders[0].amount, 1)
    assert.equal(result.fromNativeAmount, nativeAmount)
  })

  it('quotes a swap by the amount to receive', async function () {
    const { result, orders } = await requestQuote(
      {
        order: { body: { ...ORDER, amount: 0.05 } },
        usdRate: { body: { data: [makeUsdRate('70', 'HYPE')] } }
      },
      { nativeAmount: '100000000', quoteFor: 'to' }
    )
    assert.equal(result.fromNativeAmount, '5000000')
    assert.equal(result.toNativeAmount, '100000000')
    assert.equal(orders[0].withdrawalAmount, 1)
  })

  it('rounds order amounts to whole units', async function () {
    const { result } = await requestQuote(
      {
        order: { body: { ...ORDER, amount: 1.23456, amountTo: 6.54321 } },
        usdRate: { body: { data: [makeUsdRate('70', 'HYPE')] } }
      },
      {
        fromWallet: makeFakeWallet('bitcoin', 'BTC', '0', '1000'),
        toWallet: makeFakeWallet('hypercore', 'HYPE', '0', '1000'),
        nativeAmount: '6543',
        quoteFor: 'to'
      }
    )
    assert.equal(result.fromNativeAmount, '1235')
    assert.equal(result.toNativeAmount, '6543')
  })

  it('quotes a pair without a maximum', async function () {
    const { result } = await requestQuote({
      rate: { body: { ...RATE, maxAmount: null } }
    })
    assert.equal(result.fromNativeAmount, '1000000')

    const byReceipt = await requestQuote(
      {
        order: { body: { ...ORDER, amountTo: 0.01 } },
        rate: { body: { ...RATE, withdrawMax: undefined } },
        usdRate: { body: { data: [makeUsdRate('70', 'HYPE')] } }
      },
      { nativeAmount: '1000000', quoteFor: 'to' }
    )
    assert.equal(byReceipt.result.toNativeAmount, '1000000')
  })

  it('names the limits of Exolix before a failed value check', async function () {
    const usdRates = [
      { status: 404, body: 'no such route' },
      { body: { data: [makeUsdRate('100000000')] } }
    ]
    for (const usdRate of usdRates) {
      const { result } = await requestQuote({
        rate: { body: { ...RATE, minAmount: 0.02 } },
        usdRate
      })
      assert.equal(result.name, 'SwapBelowLimitError')
      assert.equal(result.nativeMin, '2000000')
    }
  })

  it('checks the maximums of the amount to receive', async function () {
    const usdRate = { body: { data: [makeUsdRate('70', 'HYPE')] } }
    const toWallet = makeFakeWallet('hypercore', 'HYPE', '0', '1000000')
    // $70,000 is 1000 HYPE:
    const byValue = await requestQuote(
      { usdRate },
      { nativeAmount: '1000000001', quoteFor: 'to', toWallet }
    )
    assert.equal(byValue.result.name, 'SwapAboveLimitError')
    assert.equal(byValue.result.nativeMax, '1000000000')
    assert.equal(byValue.result.direction, 'to')
    assert.deepEqual(byValue.orders, [])

    const byAmount = await requestQuote(
      { rate: { body: { ...RATE, withdrawMax: 0.5 } }, usdRate },
      { nativeAmount: '1000000', quoteFor: 'to', toWallet }
    )
    assert.equal(byAmount.result.name, 'SwapAboveLimitError')
    assert.equal(byAmount.result.nativeMax, '500000')
    assert.equal(byAmount.result.direction, 'to')
    assert.deepEqual(byAmount.orders, [])
  })

  it('swaps a maximum that only its fee puts above the limits', async function () {
    // The balance is 50 units above each limit, and the fee takes 100:
    const max: Partial<EdgeSwapRequest> = {
      fromWallet: makeFakeWallet('bitcoin', 'BTC', '1000050'),
      nativeAmount: '0',
      quoteFor: 'max'
    }
    const byValue = await requestQuote(
      {
        order: { body: { ...ORDER, amount: 0.0099995 } },
        usdRate: { body: { data: [makeUsdRate('7000000')] } }
      },
      max
    )
    assert.equal(byValue.result.fromNativeAmount, '999950')
    assert.deepEqual(byValue.calls, [
      'rate',
      'order',
      'usdRate',
      'rate',
      'order'
    ])

    const byAmount = await requestQuote(
      {
        order: { body: { ...ORDER, amount: 0.0099995 } },
        rate: { body: { ...RATE, maxAmount: 0.01 } }
      },
      max
    )
    assert.equal(byAmount.result.fromNativeAmount, '999950')
    assert.deepEqual(
      byAmount.orders.map(order => order.amount),
      [0.01, 0.0099995]
    )
  })

  it('has no quote without a USD rate', async function () {
    const { result, orders } = await requestQuote({
      usdRate: { body: { data: [] } }
    })
    assert.equal(result.name, 'SwapCurrencyError')
    assert.deepEqual(orders, [])
  })

  it('names the cause when the USD rate fails', async function () {
    const { result, calls } = await requestQuote({
      usdRate: { status: 404, body: 'no such route' }
    })
    assert.equal(result.name, 'Error')
    assert.include(result.message, 'could not fetch rates')
    assert.include(result.message, '404')
    assert.notInclude(calls, 'order')
  })

  it('refuses an order for another amount', async function () {
    for (const amount of [0.02, 0.01000001, 0.005]) {
      const { result, warnings } = await requestQuote({
        order: { body: { ...ORDER, amount } }
      })
      assert.equal(result.name, 'SwapCurrencyError')
      assert.equal(warnings.length, 1)
      assert.include(warnings[0], 'exabc')
    }
  })

  it('accepts an order that rounds the amount', async function () {
    const { result } = await requestQuote({
      order: { body: { ...ORDER, amount: 0.00999999 } }
    })
    assert.equal(result.fromNativeAmount, '999999')
  })

  it('reports the text of a failed reply', async function () {
    const outage = await requestQuote({
      rate: { status: 503, body: 'down for maintenance' }
    })
    assert.equal(outage.result.name, 'Error')
    assert.include(outage.result.message, '503: down for maintenance')

    const refusal = await requestQuote({
      rate: { status: 422, body: { error: 'Pair is disabled' } }
    })
    assert.equal(refusal.result.name, 'SwapCurrencyError')
    // A pair without a quote is no problem:
    assert.deepEqual(refusal.warnings, [])
  })
})
