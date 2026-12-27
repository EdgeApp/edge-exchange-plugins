import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSwapPlugin,
  SwapAboveLimitError,
  SwapBelowLimitError
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeChangeNowPlugin } from '../src/swap/central/changenow'
import { makeSideshiftPlugin } from '../src/swap/central/sideshift'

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
    currencyConfig: { currencyInfo, allTokens: {} },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: '0x1234' }]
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
  opts: { quoteFor?: 'from' | 'to'; warnings?: unknown[][] } = {}
): Promise<Error> => {
  const { quoteFor = 'from', warnings = [] } = opts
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
        fromWallet: makeFakeWallet('bitcoin', 'BTC'),
        fromTokenId: null,
        toWallet: makeFakeWallet('hyperevm', 'HYPE'),
        toTokenId: null,
        nativeAmount: '1000000',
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
