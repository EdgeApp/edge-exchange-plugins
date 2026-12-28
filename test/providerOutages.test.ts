import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  SwapAboveLimitError,
  SwapBelowLimitError
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeChangeNowPlugin } from '../src/swap/central/changenow'
import { makeSideshiftPlugin } from '../src/swap/central/sideshift'

const makeFakeWallet = (
  pluginId: string,
  currencyCode: string,
  multiplier: string = '100000000',
  spends: EdgeSpendInfo[] = []
): EdgeCurrencyWallet => {
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier }]
  }
  return ({
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens: {} },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: '0x1234' }]
    },
    async makeSpend(spendInfo: EdgeSpendInfo) {
      spends.push(spendInfo)
      throw new Error(
        `spends ${String(spendInfo.spendTargets[0].nativeAmount)}`
      )
    }
  } as unknown) as EdgeCurrencyWallet
}

interface Provider {
  makePlugin: (opts: EdgeCorePluginOptions) => EdgeSwapPlugin
  /** Answers the asset list, and nothing else. */
  getAssets: (uri: string) => unknown
  /** The body of a 400 for an unsupported pair. */
  refusal: string
}

const PROVIDERS: { [name: string]: Provider } = {
  ChangeNow: {
    makePlugin: makeChangeNowPlugin,
    getAssets: uri =>
      uri.includes('/currencies')
        ? [
            { ticker: 'btc', network: 'btc', tokenContract: null },
            { ticker: 'hype', network: 'hyperevm', tokenContract: null }
          ]
        : undefined,
    refusal:
      '{"error":"not_valid_params","message":"Currency hype is not supported"}'
  },
  'SideShift.ai': {
    makePlugin: makeSideshiftPlugin,
    getAssets: uri =>
      uri.endsWith('/coins')
        ? [
            { coin: 'BTC', networks: ['bitcoin'], mainnet: 'bitcoin' },
            { coin: 'HYPE', networks: ['hyperevm'], mainnet: 'hyperevm' }
          ]
        : undefined,
    refusal: '{"error":{"message":"Invalid coin"}}'
  }
}

interface Reply {
  status: number
  text: string
}

/**
 * Requests a quote while every call but the asset list gets this reply, unless
 * `answer` has one for it.
 */
const requestQuote = async (
  provider: Provider,
  status: number,
  text: string,
  answer: (uri: string) => Reply | undefined = () => undefined,
  opts: {
    fromMultiplier?: string
    nativeAmount?: string
    quoteFor?: 'from' | 'to'
    spends?: EdgeSpendInfo[]
    toMultiplier?: string
    warnings?: unknown[][]
  } = {}
): Promise<Error> => {
  const {
    fromMultiplier,
    nativeAmount = '1000000',
    quoteFor = 'from',
    spends,
    toMultiplier,
    warnings = []
  } = opts
  const makeReply = (status: number, text: string): object => ({
    ok: status < 300,
    status,
    json: async () => JSON.parse(text),
    text: async () => text
  })
  const plugin = provider.makePlugin(({
    initOptions: { affiliateId: 'id', apiKey: 'key', privateKey: 'key' },
    io: {
      async fetch(uri: string) {
        const assets = provider.getAssets(uri)
        if (assets != null) return makeReply(200, JSON.stringify(assets))
        const reply = answer(uri) ?? { status, text }
        return makeReply(reply.status, reply.text)
      }
    },
    log: Object.assign(() => {}, {
      warn(...args: unknown[]) {
        warnings.push(args)
      },
      error() {}
    })
  } as unknown) as EdgeCorePluginOptions)
  return await plugin
    .fetchSwapQuote(
      {
        fromWallet: makeFakeWallet('bitcoin', 'BTC', fromMultiplier, spends),
        fromTokenId: null,
        toWallet: makeFakeWallet('hyperevm', 'HYPE', toMultiplier),
        toTokenId: null,
        nativeAmount,
        quoteFor
      },
      undefined,
      { infoPayload: {} }
    )
    .then(
      () => assert.fail('expected an error'),
      (error: Error) => error
    )
}

/** Answers the SideShift calls that come before the quote. */
const answerSideshift = (uri: string): Reply | undefined => {
  if (uri.includes('/pair/')) {
    return {
      status: 200,
      text:
        '{"rate":"600","min":"0.001","max":"1","depositCoin":"BTC","depositNetwork":"bitcoin","settleCoin":"HYPE","settleNetwork":"hyperevm"}'
    }
  }
  if (uri.includes('/permissions')) {
    return { status: 200, text: '{"createShift":true}' }
  }
}

describe('provider outages', function () {
  for (const [name, provider] of Object.entries(PROVIDERS)) {
    it(`${name} reports an outage with its status and text`, async function () {
      for (const status of [401, 403, 408, 429, 500, 503]) {
        for (const text of [
          '{"error":{"message":"Try later"}}',
          '<html>Try later</html>'
        ]) {
          const error = await requestQuote(provider, status, text)
          assert.equal(error.name, 'Error')
          assert.include(error.message, name)
          assert.include(error.message, String(status))
          assert.include(error.message, 'Try later')
        }
      }
    })

    it(`${name} cuts a long reply`, async function () {
      const error = await requestQuote(provider, 503, 'x'.repeat(500))
      assert.isTrue(error.message.endsWith(`503: ${'x'.repeat(200)}`))
    })

    it(`${name} reports a refused pair as unsupported`, async function () {
      const error = await requestQuote(provider, 400, provider.refusal)
      assert.equal(error.name, 'SwapCurrencyError')
    })

    it(`${name} reports a failure in another shape`, async function () {
      const text = '{"detail":"Not Found"}'
      const error = await requestQuote(provider, 404, text)
      assert.equal(error.name, 'Error')
      assert.include(error.message, `404: ${text}`)
    })
  }

  it('ChangeNow reports an outage after it named the limits', async function () {
    const error = await requestQuote(
      PROVIDERS.ChangeNow,
      503,
      '{"error":"Try later"}',
      uri =>
        uri.includes('exchange/range')
          ? { status: 200, text: '{"minAmount":0.001,"maxAmount":null}' }
          : undefined
    )
    assert.equal(error.name, 'Error')
    assert.include(error.message, '503')
    assert.include(error.message, 'Try later')
  })

  it('ChangeNow reports an outage of its floating rates', async function () {
    // The pair has no fixed rate:
    const error = await requestQuote(
      PROVIDERS.ChangeNow,
      503,
      '{"error":"Try later"}',
      uri =>
        uri.includes('flow=fixed-rate')
          ? { status: 400, text: '{"error":"pair_is_inactive"}' }
          : undefined
    )
    assert.equal(error.name, 'Error')
    assert.include(error.message, '503')
  })

  it('ChangeNow prefers the fixed-rate error', async function () {
    // Only the floating rates refuse the pair:
    const error = await requestQuote(
      PROVIDERS.ChangeNow,
      400,
      '{"error":"pair_is_inactive"}',
      uri =>
        uri.includes('flow=fixed-rate')
          ? { status: 200, text: '{"minAmount":5,"maxAmount":null}' }
          : undefined
    )
    assert.equal(error.name, 'SwapBelowLimitError')
  })

  it('ChangeNow names a limit that only its floating rates know', async function () {
    for (const [maxAmount, name] of [
      [null, 'SwapBelowLimitError'],
      [0.005, 'SwapAboveLimitError']
    ] as const) {
      const minAmount = maxAmount == null ? 5 : 0.001
      const error = await requestQuote(
        PROVIDERS.ChangeNow,
        500,
        'Try later',
        uri =>
          uri.includes('flow=standard')
            ? { status: 200, text: JSON.stringify({ minAmount, maxAmount }) }
            : undefined
      )
      assert.equal(error.name, name)
    }
  })

  it('ChangeNow reads an error in a successful reply', async function () {
    const error = await requestQuote(
      PROVIDERS.ChangeNow,
      200,
      '{"error":"pair_is_inactive"}'
    )
    assert.equal(error.name, 'SwapCurrencyError')
  })

  it('ChangeNow maps its published error codes', async function () {
    const cases: Array<[string, string | undefined, string]> = [
      ['deposit_too_small', undefined, 'SwapBelowLimitError'],
      ['deposit_too_small', 'Deposit more', 'SwapBelowLimitError'],
      [
        'out_of_range',
        'Amount is less then minimal: 0.002644 BTC',
        'SwapBelowLimitError'
      ],
      [
        'out_of_range',
        'Amount is more then maximal: 5 BTC',
        'SwapAboveLimitError'
      ],
      ['pair_is_inactive', 'Pair is inactive', 'SwapCurrencyError'],
      [
        'not_valid_params',
        'Currency btcc is not supported',
        'SwapCurrencyError'
      ]
    ]
    for (const [error, message, name] of cases) {
      const text = JSON.stringify({ error, message })
      // A receive amount skips the range check, so the quote itself refuses:
      const result = await requestQuote(
        PROVIDERS.ChangeNow,
        400,
        text,
        undefined,
        { quoteFor: 'to' }
      )
      assert.equal(result.name, name, text)
      if (name !== 'SwapCurrencyError') {
        assert.equal((result as SwapBelowLimitError).direction, 'to')
      }
    }

    const unknown = await requestQuote(
      PROVIDERS.ChangeNow,
      400,
      '{"error":"not_valid_address","message":"0x1 is not valid"}'
    )
    assert.equal(unknown.name, 'Error')
    assert.include(unknown.message, '400: {"error":"not_valid_address"')
  })

  it('ChangeNow logs only unexpected floating-rate failures', async function () {
    const warnings: unknown[][] = []
    const inactive = '{"error":"pair_is_inactive"}'
    await requestQuote(PROVIDERS.ChangeNow, 400, inactive, undefined, {
      warnings
    })
    assert.equal(warnings.length, 0)

    await requestQuote(PROVIDERS.ChangeNow, 503, 'Try later', undefined, {
      warnings
    })
    assert.equal(warnings.length, 1)
  })

  it('SideShift names a blocked country', async function () {
    // Each endpoint can turn the client away:
    for (const blocked of ['/pair/', '/permissions', '/quotes']) {
      const error = await requestQuote(
        PROVIDERS['SideShift.ai'],
        403,
        '{"error":{"message":"country-blocked"}}',
        uri => (uri.includes(blocked) ? undefined : answerSideshift(uri))
      )
      assert.equal(error.name, 'SwapPermissionError', blocked)
    }
  })

  it('SideShift reports limits and refusals it answers with a 500', async function () {
    const requestWith = async (message: string): Promise<Error> =>
      await requestQuote(
        PROVIDERS['SideShift.ai'],
        500,
        JSON.stringify({ error: { code: 'QUOTE_UNAVAILABLE', message } }),
        answerSideshift
      )

    const below = await requestWith(
      'Amount too low. Minimum deposit amount: 0.00010663.'
    )
    assert.equal(below.name, 'SwapBelowLimitError')
    assert.equal((below as SwapBelowLimitError).nativeMin, '100000')

    const above = await requestWith(
      'Amount too high. Maximum deposit amount: 1.2.'
    )
    assert.equal(above.name, 'SwapAboveLimitError')
    assert.equal((above as SwapAboveLimitError).nativeMax, '100000000')

    const refused = await requestWith('Invalid network')
    assert.equal(refused.name, 'SwapCurrencyError')
  })

  it('SideShift rounds its limits to whole units', async function () {
    const requestWith = async (message: string): Promise<Error> =>
      await requestQuote(
        PROVIDERS['SideShift.ai'],
        400,
        JSON.stringify({ error: { message } }),
        uri => {
          const reply = answerSideshift(uri)
          if (reply == null || !uri.includes('/pair/')) return reply
          const pair = {
            ...JSON.parse(reply.text),
            min: '1.23456',
            max: '6.54321'
          }
          return { status: 200, text: JSON.stringify(pair) }
        },
        { fromMultiplier: '1000' }
      )
    const below = await requestWith('Amount too low')
    assert.equal((below as SwapBelowLimitError).nativeMin, '1235')
    const above = await requestWith('Amount too high')
    assert.equal((above as SwapAboveLimitError).nativeMax, '6543')
  })

  it('ChangeNow refuses an order for another amount', async function () {
    let orders = 0
    const requestDeposit = async (
      fromAmount: number,
      warnings: unknown[][] = []
    ): Promise<Error> =>
      await requestQuote(
        PROVIDERS.ChangeNow,
        200,
        JSON.stringify({
          id: 'order',
          fromAmount,
          toAmount: 6,
          payinAddress: '0x5678'
        }),
        uri => {
          if (uri.includes('/range')) {
            return { status: 200, text: '{"minAmount":0.001,"maxAmount":null}' }
          }
          if (uri.includes('/estimated-amount')) {
            return { status: 200, text: '{"rateId":null,"validUntil":null}' }
          }
          if (uri.endsWith('/exchange')) ++orders
        },
        { warnings }
      )

    // The request is for 0.01 BTC:
    const warnings: unknown[][] = []
    const changed = await requestDeposit(0.02, warnings)
    assert.equal(changed.name, 'SwapCurrencyError')
    assert.include(
      String(warnings[0][0]),
      'takes 2000000, not the requested 1000000'
    )
    // The refused order must not lead to a second, floating one:
    assert.equal(orders, 1)

    const slightlyMore = await requestDeposit(0.01000001)
    assert.equal(slightlyMore.name, 'SwapCurrencyError')
    const same = await requestDeposit(0.01)
    assert.equal(same.message, 'spends 1000000')
  })

  it('ChangeNow makes no second order after an unreadable one', async function () {
    let orders = 0
    const error = await requestQuote(
      PROVIDERS.ChangeNow,
      200,
      '{"id":"order"}',
      uri => {
        if (uri.includes('/range')) {
          return { status: 200, text: '{"minAmount":0.001,"maxAmount":null}' }
        }
        if (uri.includes('/estimated-amount')) {
          return { status: 200, text: '{"rateId":null,"validUntil":null}' }
        }
        if (uri.endsWith('/exchange')) ++orders
      }
    )
    assert.equal(error.name, 'TypeError')
    assert.equal(orders, 1)
  })

  it('ChangeNow tries floating rates when no fixed order was made', async function () {
    let orders = 0
    const error = await requestQuote(
      PROVIDERS.ChangeNow,
      200,
      '{"id":"order","fromAmount":0.01,"toAmount":6,"payinAddress":"0x5678"}',
      uri => {
        if (uri.includes('/range')) {
          return { status: 200, text: '{"minAmount":0.001,"maxAmount":null}' }
        }
        if (uri.includes('/estimated-amount')) {
          return { status: 200, text: '{"rateId":null,"validUntil":null}' }
        }
        // ChangeNOW refuses the fixed order, and accepts the floating one:
        if (uri.endsWith('/exchange') && ++orders === 1) {
          return { status: 400, text: '{"error":"pair_is_inactive"}' }
        }
      }
    )
    assert.equal(error.message, 'spends 1000000')
    assert.equal(orders, 2)
  })

  it('SideShift refuses an order for another amount', async function () {
    const requestDeposit = async (
      depositAmount: string,
      opts: Parameters<typeof requestQuote>[4] = {}
    ): Promise<Error> =>
      await requestQuote(
        PROVIDERS['SideShift.ai'],
        200,
        JSON.stringify({
          id: 'order',
          expiresAt: '2100-01-01T00:00:00.000Z',
          depositAddress: '0x5678',
          settleAmount: '6',
          depositAmount
        }),
        answerSideshift,
        opts
      )

    // The request is for 0.01 BTC:
    const warnings: unknown[][] = []
    const changed = await requestDeposit('0.02', { warnings })
    assert.equal(changed.name, 'SwapCurrencyError')
    assert.include(warnings[0][0], 'takes 2000000, not the requested 1000000')

    const slightlyMore = await requestDeposit('0.01000001')
    assert.equal(slightlyMore.name, 'SwapCurrencyError')
    const same = await requestDeposit('0.01000000')
    assert.equal(same.message, 'spends 1000000')

    // With 18 decimals, the reply only has the first eight of them:
    const long = {
      fromMultiplier: '1000000000000000000',
      nativeAmount: '10000005500000000'
    }
    const cut = await requestDeposit('0.01000000', long)
    assert.equal(cut.message, 'spends 10000000000000000')
    const roundedUp = await requestDeposit('0.01000001', long)
    assert.equal(roundedUp.message, 'spends 10000005500000000')
    const tooFar = await requestDeposit('0.01000002', long)
    assert.equal(tooFar.name, 'SwapCurrencyError')

    // An amount to receive leaves the deposit to SideShift:
    const receive = await requestDeposit('0.02', { quoteFor: 'to' })
    assert.equal(receive.message, 'spends 2000000')
  })

  const ORDERS: Array<[string, object, (uri: string) => Reply | undefined]> = [
    [
      'ChangeNow',
      {
        id: 'order',
        fromAmount: 1.23456,
        toAmount: 6.54321,
        payinAddress: '0x5678'
      },
      uri => {
        if (uri.includes('/range')) {
          return { status: 200, text: '{"minAmount":0.001,"maxAmount":null}' }
        }
        if (uri.includes('/estimated-amount')) {
          return { status: 200, text: '{"rateId":null,"validUntil":null}' }
        }
      }
    ],
    [
      'SideShift.ai',
      {
        id: 'order',
        expiresAt: '2100-01-01T00:00:00.000Z',
        depositAddress: '0x5678',
        depositAmount: '1.23456',
        settleAmount: '6.54321'
      },
      answerSideshift
    ]
  ]
  for (const [name, order, answer] of ORDERS) {
    it(`${name} rounds order amounts to whole units`, async function () {
      const requestOrder = async (
        quoteFor: 'from' | 'to',
        changes: object = {}
      ): Promise<EdgeSpendInfo> => {
        const spends: EdgeSpendInfo[] = []
        await requestQuote(
          PROVIDERS[name],
          200,
          JSON.stringify({ ...order, ...changes }),
          answer,
          {
            fromMultiplier: '1000',
            nativeAmount: '1234',
            quoteFor,
            spends,
            toMultiplier: '1000'
          }
        )
        return spends[0]
      }

      // The deposit must cover the order, so it rounds up:
      const receive = await requestOrder('to')
      assert.equal(receive.spendTargets[0].nativeAmount, '1235')

      // The payout never shows more than the order sends:
      const send = await requestOrder('from', {
        depositAmount: '1.234',
        fromAmount: 1.234
      })
      assert.equal(send.spendTargets[0].nativeAmount, '1234')
      const { savedAction } = send
      assert(savedAction?.actionType === 'swap')
      assert.equal(savedAction.toAsset.nativeAmount, '6543')
    })
  }

  it('SideShift reads a disabled coin as unsupported', async function () {
    // The live service answers a disabled coin with a 500:
    const error = await requestQuote(
      PROVIDERS['SideShift.ai'],
      500,
      '{"error":{"message":"Settle method is disabled","code":"SHIFT_UNAVAILABLE"}}'
    )
    assert.equal(error.name, 'SwapCurrencyError')
  })
})
