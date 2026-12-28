import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeFetchOptions,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest,
  EdgeTransaction
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeChangeAngelPlugin } from '../src/swap/central/changeangel'
import { ETH_ADDRESS, makeFakeToken, makeFakeWallet } from './fakeSwapWallets'

const USDC = '833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const NATIVE = '0x0000000000000000000000000000000000000000'
const DEPOSIT_ADDRESS = '0x3333333333333333333333333333333333333333'
const NETWORK_FEE = 21000

interface Sent {
  method: string
  path: string
  key?: string
  body?: Record<string, unknown>
}
interface Reply {
  status?: number
  body: unknown
}

const makePlugin = (
  sent: Sent[],
  replies: Record<string, Reply> = {},
  warnings: unknown[][] = []
): EdgeSwapPlugin => {
  const all: Record<string, Reply> = {
    quote: {
      body: { quoteId: 'q1', expiresAt: Math.floor(Date.now() / 1000) + 110 }
    },
    swaps: { body: { id: 'abc' } },
    'swaps/abc': {
      body: {
        depositAddress: DEPOSIT_ADDRESS,
        // Finer than the 6 decimals of USDC, to see the rounding:
        receive: { amount: '1999.12345678' },
        minimum: '1979.98765432'
      }
    },
    ...replies
  }
  const fetchCors = async (
    uri: string,
    opts: EdgeFetchOptions = {}
  ): Promise<unknown> => {
    // The native fetch on Android would hide the errors:
    assert.notEqual(opts.corsBypass, 'always')
    const path = uri.replace('https://changeangel.io/api/partner/', '')
    sent.push({
      method: opts.method ?? 'GET',
      path,
      key: opts.headers?.['X-API-Key'],
      body: opts.body == null ? undefined : JSON.parse(String(opts.body))
    })
    const { status = 200, body } = all[path]
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    return {
      ok: status < 400,
      status,
      text: async () => text
    }
  }
  return makeChangeAngelPlugin(({
    io: { fetchCors },
    initOptions: { apiKey: 'ca_test' },
    log: Object.assign(() => {}, {
      warn: (...args: unknown[]) => warnings.push(args)
    })
  } as unknown) as EdgeCorePluginOptions)
}

const makeWallet = (
  spends: EdgeSpendInfo[],
  evmChainId: number | undefined = 8453
): EdgeCurrencyWallet => {
  const fake = makeFakeWallet(
    'base',
    'ETH',
    ETH_ADDRESS,
    '1000000000000000000',
    { [USDC]: makeFakeToken('USDC', `0x${USDC}`, '1000000') }
  )
  const balance = '1000000000000000001'
  return {
    ...fake,
    currencyInfo: { ...fake.currencyInfo, evmChainId },
    balanceMap: new Map([[null, balance]]),
    getMaxSpendable: async (spendInfo: EdgeSpendInfo): Promise<string> => {
      assert.equal(spendInfo.skipChecks, true)
      return (BigInt(balance) - BigInt(NETWORK_FEE)).toString()
    },
    makeSpend: async (spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> => {
      spends.push(spendInfo)
      return await fake.makeSpend(spendInfo)
    }
  }
}

const makeRequest = (
  wallet: EdgeCurrencyWallet,
  opts: Partial<EdgeSwapRequest> = {}
): EdgeSwapRequest => ({
  fromWallet: wallet,
  fromTokenId: null,
  toWallet: wallet,
  toTokenId: USDC,
  nativeAmount: '1000000000000000001',
  quoteFor: 'from',
  ...opts
})

const getError = async (
  plugin: EdgeSwapPlugin,
  request: EdgeSwapRequest
): Promise<Error & { nativeMin?: string }> =>
  await plugin.fetchSwapQuote(request, undefined, { infoPayload: {} }).then(
    () => assert.fail('expected an error'),
    error => error
  )

describe('changeangel', function () {
  it('quotes, creates one swap and spends the exact amount', async function () {
    const sent: Sent[] = []
    const spends: EdgeSpendInfo[] = []
    const quote = await makePlugin(sent).fetchSwapQuote(
      makeRequest(makeWallet(spends)),
      undefined,
      { infoPayload: {} }
    )

    assert.deepEqual(sent, [
      {
        method: 'POST',
        path: 'quote',
        key: 'ca_test',
        body: {
          from: `8453:${NATIVE}`,
          to: `8453:0x${USDC}`,
          amount: '1.000000000000000001'
        }
      },
      {
        method: 'POST',
        path: 'swaps',
        key: 'ca_test',
        body: { quoteId: 'q1', destination: ETH_ADDRESS, refund: ETH_ADDRESS }
      },
      { method: 'GET', path: 'swaps/abc', key: 'ca_test', body: undefined }
    ])
    assert.deepEqual(spends[0].spendTargets, [
      { nativeAmount: '1000000000000000001', publicAddress: DEPOSIT_ADDRESS }
    ])
    assert.equal(quote.toNativeAmount, '1999123456')
    assert.equal(quote.minReceiveAmount, '1979987654')
    assert.equal(quote.isEstimate, true)
    const action = spends[0].savedAction
    if (action?.actionType !== 'swap') assert.fail('expected a swap action')
    assert.equal(action.orderId, 'abc')
    assert.equal(action.orderUri, 'https://changeangel.io/swap/abc')
  })

  it('creates a single swap for a max quote, less the network fee', async function () {
    const sent: Sent[] = []
    const spends: EdgeSpendInfo[] = []
    await makePlugin(sent).fetchSwapQuote(
      makeRequest(makeWallet(spends), { quoteFor: 'max' }),
      undefined,
      { infoPayload: {} }
    )
    assert.deepEqual(
      sent.map(({ path }) => path),
      ['quote', 'swaps', 'swaps/abc']
    )
    assert.equal(sent[0].body?.amount, '0.999999999999979001')
    assert.equal(spends[0].spendTargets[0].nativeAmount, '999999999999979001')
  })

  it('refuses reverse, private, cross-chain and non-EVM swaps without a call', async function () {
    const sent: Sent[] = []
    const plugin = makePlugin(sent)
    const wallet = makeWallet([])
    const bitcoin = makeFakeWallet('bitcoin', 'BTC', 'bc1q', '100000000')
    for (const request of [
      makeRequest(wallet, { quoteFor: 'to' }),
      makeRequest(wallet, { toWallet: makeWallet([], 1) }),
      makeRequest(wallet, { toWallet: bitcoin, toTokenId: null }),
      makeRequest(bitcoin, { toTokenId: null, toWallet: wallet }),
      makeRequest(wallet, { toTokenId: null }),
      { ...makeRequest(wallet), privacy: 'required' as const }
    ]) {
      const error = await getError(plugin, request)
      assert.equal(error.name, 'SwapCurrencyError')
    }
    assert.deepEqual(sent, [])
  })

  const cases: Array<[string, Reply, string, string?]> = [
    [
      'rounds the minimum up',
      {
        status: 400,
        body: { error: 'AMOUNT_TOO_SMALL', minimum: '3.2000001' }
      },
      'SwapBelowLimitError',
      '3200001'
    ],
    [
      'takes an unknown minimum',
      { status: 400, body: { error: 'AMOUNT_TOO_SMALL' } },
      'SwapBelowLimitError',
      ''
    ],
    [
      'reports too large an amount',
      { status: 400, body: { error: 'TOO_MUCH_PRICE_IMPACT' } },
      'SwapAboveLimitError'
    ],
    [
      'reports an unknown pair',
      { status: 400, body: { error: 'NO_ROUTE' } },
      'SwapCurrencyError'
    ],
    [
      'keeps a rate limit a real error',
      { status: 429, body: { error: 'TOO_MANY_REQUESTS' } },
      'Error'
    ],
    [
      'keeps an outage a real error',
      { status: 502, body: '<html>Bad gateway</html>' },
      'Error'
    ]
  ]
  for (const [title, reply, name, nativeMin] of cases) {
    it(title, async function () {
      const error = await getError(
        makePlugin([], { quote: reply }),
        makeRequest(makeWallet([]), { fromTokenId: USDC, toTokenId: null })
      )
      assert.equal(error.name, name)
      if (nativeMin != null) assert.equal(error.nativeMin, nativeMin)
    })
  }

  it('logs an answer it does not understand', async function () {
    const warnings: unknown[][] = []
    const error = await getError(
      makePlugin([], { quote: { body: { surprise: 1 } } }, warnings),
      makeRequest(makeWallet([]))
    )
    assert.equal(error.name, 'TypeError')
    assert.deepEqual(warnings, [
      ['Unexpected ChangeAngel quote response:', '{"surprise":1}']
    ])
  })

  it('reports a refused address', async function () {
    const error = await getError(
      makePlugin([], {
        swaps: { status: 403, body: { error: 'ADDRESS_BLOCKED' } }
      }),
      makeRequest(makeWallet([]))
    )
    assert.equal(error.name, 'SwapCurrencyError')
  })
})
