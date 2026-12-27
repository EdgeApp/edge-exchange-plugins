import { assert } from 'chai'
import {
  asMaybeSwapAboveLimitError,
  asMaybeSwapBelowLimitError,
  asMaybeSwapCurrencyError,
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSwapQuote,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeRangoPlugin } from '../src/swap/defi/rango'

interface FakeWalletOpts {
  address: string
  balance?: string
  currencyCode: string
  pluginId: string
  /** Token ids and their denomination multipliers */
  tokens?: { [tokenId: string]: string }
  /** The wallet's answer when asked for its largest spend */
  getMaxSpendable?: () => Promise<string>
}

const makeFakeWallet = (opts: FakeWalletOpts): EdgeCurrencyWallet => {
  const {
    address,
    balance = '0',
    currencyCode,
    getMaxSpendable = async () => balance,
    pluginId,
    tokens = {}
  } = opts
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier: '1000000' }]
  }
  const allTokens: { [tokenId: string]: unknown } = {}
  for (const tokenId of Object.keys(tokens)) {
    allTokens[tokenId] = {
      currencyCode: 'TOK',
      denominations: [{ name: 'TOK', multiplier: tokens[tokenId] }],
      networkLocation: { contractAddress: tokenId }
    }
  }
  return ({
    id: `${pluginId}-wallet`,
    balanceMap: new Map([[null, balance]]),
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens },
    getMaxSpendable,
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: address }]
    }
  } as unknown) as EdgeCurrencyWallet
}

interface FakeReply {
  status?: number
  body?: unknown
}

interface FakeRango {
  /** Answers the swap endpoint */
  swapReply?: object | string
  /** Answers the quote endpoint in place of `canQuote`, or throws */
  quoteReply?: () => FakeReply
  /** Answers the exchange rate request */
  rateReply?: FakeReply
  /** Log lines and warnings land here */
  logs?: string[]
  warnings?: string[]
  /** Every body sent for an exchange rate lands here */
  rateBodies?: string[]
  /** The token to sell and its multiplier, in place of the native coin */
  fromToken?: { tokenId: string; multiplier: string }
  getMaxSpendable?: () => Promise<string>
  /** The balance a max swap sells */
  balance?: string
  /** Says whether the quote endpoint has a route for an amount */
  canQuote?: (amount: number) => boolean
  /** Every quoted amount lands here */
  quoted?: number[]
}

const NO_ROUTE = {
  resultType: 'NO_ROUTE',
  error: 'No route available',
  route: null,
  tx: null
}

const REP_TOKEN_ID = '1985365e9f78359a9b6ad760e32412f4a445e862'

/** One coin costs $1, so the $300 seed is 300 coins, or 300000000 units */
const RATE_USD = 1
const SEED_AMOUNT = 300000000

const RATE_BODY = {
  targetFiat: 'USD',
  crypto: [
    {
      isoDate: '2026-12-01T00:00:00.000Z',
      asset: { pluginId: 'ethereum', tokenId: null },
      rate: RATE_USD
    }
  ],
  fiat: []
}

const TOKEN = { blockchain: 'ETH', address: null, symbol: 'ETH' }
const SWAPPER = { id: 'Across', title: 'Across' }
const ROUTE = {
  from: TOKEN,
  to: TOKEN,
  amountRestriction: null,
  outputAmount: '',
  outputAmountMin: '',
  outputAmountUsd: null,
  swapper: SWAPPER,
  path: null,
  fee: [],
  feeUsd: null,
  estimatedTimeInSeconds: 0
}

/** A swap reply naming the limits of the route */
const makeLimitReply = (
  amountRestriction: object | null,
  resultType: string = 'INPUT_LIMIT_ISSUE'
): object => {
  return {
    resultType,
    error: null,
    route: { ...ROUTE, amountRestriction },
    tx: null
  }
}

/** A swap reply with a transaction to send */
const OK_REPLY = {
  ...makeLimitReply(null, 'OK'),
  route: {
    ...ROUTE,
    outputAmount: '900000',
    outputAmountMin: '890000',
    path: [
      { from: TOKEN, to: TOKEN, swapper: SWAPPER, expectedOutput: '900000' }
    ]
  },
  tx: {
    type: 'EVM',
    approveTo: null,
    approveData: null,
    txTo: '0x3333333333333333333333333333333333333333',
    txData: '0x00',
    gasLimit: null,
    gasPrice: null,
    maxPriorityFeePerGas: null,
    maxFeePerGas: null
  }
}

const makePluginOpts = (fake: FakeRango): EdgeCorePluginOptions => {
  const {
    canQuote = () => false,
    logs = [],
    quoted = [],
    rateBodies = [],
    quoteReply,
    rateReply = { body: RATE_BODY },
    swapReply = NO_ROUTE,
    warnings = []
  } = fake
  // Like the real fetch, a failed parse quotes the URL
  const makeReply = (
    uri: string,
    body: unknown,
    status: number = 200
  ): unknown => ({
    ok: status === 200,
    status,
    json: async () => {
      if (typeof body !== 'string') return body
      throw new Error(`invalid json response body at ${uri}`)
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  })
  const addLog = (...args: unknown[]): void => {
    logs.push(args.join(' '))
  }
  const log = Object.assign(addLog, {
    warn: (...args: unknown[]) => {
      warnings.push(args.join(' '))
    },
    error: () => {}
  })
  return ({
    initOptions: { rangoApiKey: 'key' },
    log,
    io: {
      fetch: async (uri: string, opts?: { body?: string }) => {
        const reply = (body: unknown, status?: number): unknown =>
          makeReply(uri, body, status)
        if (uri.includes('basic/swap')) {
          return reply(swapReply)
        }
        if (uri.includes('basic/quote')) {
          const amount = Number(new URL(uri).searchParams.get('amount'))
          quoted.push(amount)
          if (quoteReply != null) {
            const { body, status } = quoteReply()
            return reply(body, status)
          }
          return reply({ resultType: canQuote(amount) ? 'OK' : 'NO_ROUTE' })
        }
        if (uri.includes('v3/rates')) {
          rateBodies.push(opts?.body ?? '')
          return reply(rateReply.body, rateReply.status)
        }
        return { ok: false, status: 404, text: async () => '' }
      }
    }
  } as unknown) as EdgeCorePluginOptions
}

const quoteRango = async (
  nativeAmount: string,
  fake: FakeRango,
  toPluginId: string = 'polygon'
): Promise<EdgeSwapQuote> => {
  const request: EdgeSwapRequest = {
    fromWallet: makeFakeWallet({
      pluginId: 'ethereum',
      currencyCode: 'ETH',
      address: '0x1111111111111111111111111111111111111111',
      balance: fake.balance,
      getMaxSpendable: fake.getMaxSpendable,
      tokens:
        fake.fromToken == null
          ? {}
          : { [fake.fromToken.tokenId]: fake.fromToken.multiplier }
    }),
    toWallet: makeFakeWallet({
      pluginId: toPluginId,
      currencyCode: 'POL',
      address: '0x2222222222222222222222222222222222222222'
    }),
    fromTokenId: fake.fromToken?.tokenId ?? null,
    toTokenId: null,
    nativeAmount,
    quoteFor: fake.balance == null ? 'from' : 'max'
  }
  return await makeRangoPlugin(makePluginOpts(fake)).fetchSwapQuote(
    request,
    undefined,
    { infoPayload: {} }
  )
}

const catchError = async (promise: Promise<unknown>): Promise<unknown> =>
  await promise.then(
    () => undefined,
    (error: unknown) => error
  )

describe('rango limits', function () {
  it('finds the minimum when a small amount has no route', async function () {
    const quoted: number[] = []
    const error = await catchError(
      quoteRango('1000', { canQuote: amount => amount >= 5000000, quoted })
    )
    const nativeMin = Number(asMaybeSwapBelowLimitError(error)?.nativeMin)
    // Within one percent, and never below the real minimum
    assert.isAtLeast(nativeMin, 5000000)
    assert.isAtMost(nativeMin, 5050000)
    assert.isAtMost(quoted.length, 15)
    assert.equal(new Set(quoted).size, quoted.length)
  })

  it('says a pair without any route is unsupported', async function () {
    const quoted: number[] = []
    const error = await catchError(quoteRango('1000', { quoted }))
    assert.exists(asMaybeSwapCurrencyError(error))
    assert.deepEqual(
      quoted,
      [1, 2, 4, 8, 16].map(factor => factor * SEED_AMOUNT)
    )
  })

  it('does not call a large amount too small', async function () {
    const quoted: number[] = []
    const error = await catchError(
      quoteRango('900000000000', {
        canQuote: amount => amount <= 100000000000,
        quoted
      })
    )
    assert.exists(asMaybeSwapAboveLimitError(error))
    assert.deepEqual(quoted, [SEED_AMOUNT])
  })

  it('finds a working amount between the first try and the request', async function () {
    const error = await catchError(
      quoteRango(String(3 * SEED_AMOUNT), {
        canQuote: amount => amount === 2 * SEED_AMOUNT
      })
    )
    assert.exists(asMaybeSwapAboveLimitError(error))
  })

  it('does not quote the requested amount again', async function () {
    const quoted: number[] = []
    await catchError(quoteRango(String(SEED_AMOUNT), { quoted }))
    assert.notInclude(quoted, SEED_AMOUNT)
  })

  it('uses the limits Rango returns', async function () {
    const quoted: number[] = []
    const swapReply = makeLimitReply({
      min: '5000',
      max: '9000',
      type: 'INCLUSIVE'
    })
    for (const amount of ['1000', '5000']) {
      const error = await catchError(quoteRango(amount, { quoted, swapReply }))
      assert.equal(asMaybeSwapBelowLimitError(error)?.nativeMin, '5000')
    }
    for (const amount of ['9000', '10000']) {
      const error = await catchError(quoteRango(amount, { quoted, swapReply }))
      assert.equal(asMaybeSwapAboveLimitError(error)?.nativeMax, '9000')
    }
    assert.deepEqual(quoted, [])
  })

  it('accepts a route limited on one side', async function () {
    const swapReply = makeLimitReply({
      min: '5000',
      max: null,
      type: 'INCLUSIVE'
    })
    const error = await catchError(quoteRango('1000', { swapReply }))
    assert.equal(asMaybeSwapBelowLimitError(error)?.nativeMin, '5000')
  })

  it('accepts a route limited on the other side', async function () {
    const swapReply = makeLimitReply({
      min: null,
      max: '9000',
      type: 'INCLUSIVE'
    })
    const error = await catchError(quoteRango('10000', { swapReply }))
    assert.equal(asMaybeSwapAboveLimitError(error)?.nativeMax, '9000')
  })

  it('searches when the amount is inside the listed limits', async function () {
    for (const resultType of ['NO_ROUTE', 'INPUT_LIMIT_ISSUE']) {
      const quoted: number[] = []
      const swapReply = makeLimitReply(
        { min: '5000', max: '9000', type: 'INCLUSIVE' },
        resultType
      )
      const error = await catchError(
        quoteRango('7000', {
          canQuote: amount => amount >= 5000000,
          quoted,
          swapReply
        })
      )
      const nativeMin = Number(asMaybeSwapBelowLimitError(error)?.nativeMin)
      assert.isAtLeast(nativeMin, 5000000)
      assert.isAbove(quoted.length, 0)
    }
  })

  it('starts the search at $300 of a token', async function () {
    const quoted: number[] = []
    const rateBodies: string[] = []
    const tokenId = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
    await catchError(
      quoteRango('1000', {
        fromToken: { tokenId, multiplier: '100' },
        quoted,
        rateBodies
      })
    )
    // 300 tokens at $1 each, in units of the token and not of its chain
    assert.equal(quoted[0], 30000)
    assert.deepEqual(JSON.parse(rateBodies[0]).crypto[0].asset, {
      pluginId: 'ethereum',
      tokenId
    })
  })

  it('keeps the API key out of a parse error', async function () {
    const page = '<html>Bad gateway</html>'
    const fakes: FakeRango[] = [
      { swapReply: page },
      { quoteReply: () => ({ body: page }) }
    ]
    for (const fake of fakes) {
      const error = await catchError(quoteRango('1000', fake))
      assert.match(String(error), /^SyntaxError/)
      assert.notInclude(String(error), 'apiKey')
      assert.notInclude(String(error), 'https://')
    }
  })

  it('reports a limit issue without any known limit', async function () {
    const error = await catchError(
      quoteRango('1000', { swapReply: makeLimitReply(null) })
    )
    assert.equal(asMaybeSwapBelowLimitError(error)?.nativeMin, '')
  })

  it('gives the reason for a high price impact', async function () {
    const quoted: number[] = []
    const swapReply = {
      ...makeLimitReply(null, 'HIGH_IMPACT'),
      error: 'Price impact is too high'
    }
    const error = await catchError(quoteRango('1000', { quoted, swapReply }))
    assert.equal(
      String(error),
      'Error: Rango could not proceed with the exchange: HIGH_IMPACT Price impact is too high'
    )
    assert.deepEqual(quoted, [])
  })

  it('does not take a failed quote for a missing route', async function () {
    const replies: { [name: string]: () => FakeReply } = {
      'Rango could not quote other amounts: 429 error code: 1015': () => ({
        status: 429,
        body: 'error code: 1015'
      }),
      'Could not fetch basic/quote in https://api.rango.exchange: Error: offline': () => {
        throw new Error('offline')
      },
      malformed: () => ({ body: { resultType: 7 } })
    }
    for (const [message, quoteReply] of Object.entries(replies)) {
      const error = await catchError(quoteRango('1000', { quoteReply }))
      if (message !== 'malformed') {
        assert.equal(String(error), `Error: ${message}`)
      }
      assert.exists(error)
      assert.isUndefined(asMaybeSwapCurrencyError(error))
      assert.isUndefined(asMaybeSwapBelowLimitError(error))
    }
  })

  it('searches near the requested amount without an exchange rate', async function () {
    const logs: string[] = []
    const warnings: string[] = []
    const rateReply = { status: 503, body: 'down' }
    const found = await catchError(
      quoteRango('1000', {
        canQuote: amount => amount >= 3000,
        logs,
        rateReply,
        warnings
      })
    )
    const nativeMin = Number(asMaybeSwapBelowLimitError(found)?.nativeMin)
    assert.isAtLeast(nativeMin, 3000)
    assert.isAtMost(nativeMin, 3030)
    assert.include(logs.join(), '503 down')
    assert.notInclude(warnings.join(), '503 down')

    // Amounts far from this one were never tried, so the pair is not to blame
    const missed = await catchError(quoteRango('1000', { rateReply }))
    assert.equal(
      String(missed),
      'Error: Rango could not proceed with the exchange: NO_ROUTE No route available'
    )
  })

  it('reports the limit when a max swap is too large', async function () {
    const quoted: number[] = []
    const error = await catchError(
      quoteRango('0', {
        balance: '900000000000',
        canQuote: amount => amount <= 100000000000,
        quoted
      })
    )
    assert.exists(asMaybeSwapAboveLimitError(error))
    assert.lengthOf(quoted, 1)
  })

  it('reports why a max swap could not be sized', async function () {
    const error = await catchError(
      quoteRango('0', {
        balance: '1000000',
        getMaxSpendable: async () => {
          throw new Error('node is down')
        },
        swapReply: OK_REPLY
      })
    )
    assert.equal(String(error), 'Error: node is down')
  })

  it('refuses a swap into the same asset', async function () {
    const quoted: number[] = []
    const error = await catchError(quoteRango('1000', { quoted }, 'ethereum'))
    assert.exists(asMaybeSwapCurrencyError(error))
    assert.deepEqual(quoted, [])
  })

  it('refuses a token that no provider may swap', async function () {
    const error = await catchError(
      quoteRango('1000', {
        fromToken: { tokenId: REP_TOKEN_ID, multiplier: '100' },
        swapReply: { ...NO_ROUTE, resultType: 'HIGH_IMPACT' }
      })
    )
    assert.exists(asMaybeSwapCurrencyError(error))
  })
})
