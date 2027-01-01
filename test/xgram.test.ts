import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeXgramPlugin } from '../src/swap/central/xgram'
import {
  ETH_ADDRESS,
  makeBtcToEthRequest,
  makeFakeToken,
  makeFakeWallet
} from './fakeSwapWallets'

const depositAddress = 'bc1qxgramdepositaddress00000000000000000000'
const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString()

interface Amounts {
  ccyAmountFrom?: string | number
  ccyAmountToExpected?: string
}

interface PluginOpts {
  /** Collects the endpoint, amount, and rate type of each request. */
  sent?: string[]
  /** Collects the logged warnings. */
  warnings?: string[]
  /** Fields to add to the accepted-order reply, or replace. */
  extra?: object
  /** The rate types to answer with an error reply. */
  refuse?: Array<'fixed' | 'float'>
  /** The body of that error reply. */
  refusal?: object
  /** The HTTP status of that error reply. */
  refusalStatus?: number
}

/**
 * Replies to order requests with the given amounts, except for the rate types
 * in `refuse`.
 */
const makePlugin = (
  amounts: Amounts,
  {
    sent = [],
    warnings = [],
    extra = {},
    refuse = [],
    refusal = { error: 'Error while creating exchange' },
    refusalStatus = 400
  }: PluginOpts = {}
): EdgeSwapPlugin => {
  const fetchCors = async (uri: string): Promise<unknown> => {
    const url = new URL(uri)
    const endpoint = url.pathname.replace('/api/v2/', '')
    const amount = url.searchParams.get('ccyAmount') ?? ''
    const type = url.searchParams.get('type') ?? ''
    sent.push(`${endpoint} ${amount} ${type}`)
    if (refuse.some(rateType => rateType === type)) {
      return {
        ok: refusalStatus < 400,
        status: refusalStatus,
        json: async () => refusal
      }
    }
    const reply = {
      result: true,
      id: 'order-1',
      depositAddress,
      depositTag: '',
      expiresAt,
      ...amounts,
      ...extra
    }
    return { ok: true, status: 200, json: async () => reply }
  }

  return makeXgramPlugin(({
    io: { fetchCors },
    initOptions: { apiKey: 'test-key' },
    log: {
      warn: (...args: unknown[]) => warnings.push(args.join(' '))
    }
  } as unknown) as EdgeCorePluginOptions)
}

const fetchQuote = async (
  plugin: EdgeSwapPlugin,
  quoteFor: 'from' | 'to',
  spends: EdgeSpendInfo[] = [],
  request: EdgeSwapRequest = makeBtcToEthRequest(quoteFor)
): Promise<EdgeSwapQuote> => {
  const fromWallet = {
    ...request.fromWallet,
    async makeSpend(spendInfo: EdgeSpendInfo) {
      spends.push(spendInfo)
      return await request.fromWallet.makeSpend(spendInfo)
    }
  }
  return await plugin.fetchSwapQuote({ ...request, fromWallet }, undefined, {
    infoPayload: {}
  })
}

const USDT = 'dac17f958d2ee523a2206206994597c13d831ec7'
const DAI = '6b175474e89094c44da98b954eedeac495271d0f'

/** Receive 1000 DAI, which has 18 decimals, for USDT, which has 6. */
const makeTokenRequest = (): EdgeSwapRequest => {
  const wallet = makeFakeWallet(
    'ethereum',
    'ETH',
    ETH_ADDRESS,
    '1000000000000000000',
    {
      tokens: {
        [USDT]: makeFakeToken('USDT', `0x${USDT}`, '1000000'),
        [DAI]: makeFakeToken('DAI', `0x${DAI}`, '1000000000000000000')
      }
    }
  )
  return {
    fromWallet: wallet,
    fromTokenId: USDT,
    toWallet: wallet,
    toTokenId: DAI,
    nativeAmount: '1000000000000000000000',
    quoteFor: 'to'
  }
}

/** Checks what the wallet is asked to sign and record. */
const assertSpend = (
  spends: EdgeSpendInfo[],
  deposit: string,
  payout: string
): void => {
  assert.equal(spends.length, 1)
  const [{ memos, savedAction, spendTargets }] = spends
  assert.deepEqual(memos, [])
  assert.deepEqual(spendTargets, [
    { nativeAmount: deposit, publicAddress: depositAddress }
  ])
  if (savedAction?.actionType !== 'swap') throw new Error('not a swap')
  assert.equal(savedAction.orderId, 'order-1')
  assert.equal(savedAction.fromAsset.nativeAmount, deposit)
  assert.equal(savedAction.toAsset.nativeAmount, payout)
}

const getError = async (promise: Promise<unknown>): Promise<string> =>
  await promise.then(
    () => 'no error',
    (error: unknown) => String(error)
  )

describe('xgram', function () {
  it('deposits the requested amount on a forward quote', async function () {
    const sent: string[] = []
    const plugin = makePlugin(
      { ccyAmountFrom: '0.01', ccyAmountToExpected: '0.19' },
      { sent }
    )
    const spends: EdgeSpendInfo[] = []
    const quote = await fetchQuote(plugin, 'from', spends)

    assert.deepEqual(sent, ['launch-new-exchange-edge 0.01 fixed'])
    assertSpend(spends, '1000000', '190000000000000000')
    assert.equal(quote.fromNativeAmount, '1000000')
    assert.equal(quote.toNativeAmount, '190000000000000000')
    assert.equal(quote.expirationDate?.toISOString(), expiresAt)
    assert.equal(quote.isEstimate, false)
  })

  it('deposits ccyAmountFrom on a reverse quote', async function () {
    const sent: string[] = []
    const plugin = makePlugin(
      // The live endpoint returns the reverse deposit as a number.
      { ccyAmountFrom: 0.0105, ccyAmountToExpected: '0.2' },
      { sent }
    )
    const spends: EdgeSpendInfo[] = []
    const quote = await fetchQuote(plugin, 'to', spends)

    assert.deepEqual(sent, ['launch-new-payment-exchange-edge 0.2 fixed'])
    assertSpend(spends, '1050000', '200000000000000000')
    assert.equal(quote.isEstimate, false)
    assert.equal(quote.fromNativeAmount, '1050000')
    assert.equal(quote.toNativeAmount, '200000000000000000')
  })

  it('converts each amount with its own token decimals', async function () {
    const spends: EdgeSpendInfo[] = []
    const plugin = makePlugin({
      ccyAmountFrom: 1006.782168,
      ccyAmountToExpected: '1000'
    })
    await fetchQuote(plugin, 'to', spends, makeTokenRequest())

    assertSpend(spends, '1006782168', '1000000000000000000000')
  })

  it('converts a limit with the token decimals', async function () {
    const plugin = makePlugin(
      {},
      { refuse: ['fixed'], refusal: { error: 'ccyAmount must be > 2000' } }
    )
    // USDT has 6 decimals, where its wallet's own currency has 18.
    const request: EdgeSwapRequest = {
      ...makeTokenRequest(),
      nativeAmount: '1000000000',
      quoteFor: 'from'
    }
    const error = await fetchQuote(plugin, 'from', [], request).catch(
      (error: unknown) => error
    )

    assert.include(error, { nativeMin: '2000000000' })
  })

  for (const blank of [undefined, '']) {
    it(`gives a quote with expiresAt ${String(
      blank
    )} an expiry`, async function () {
      const plugin = makePlugin(
        { ccyAmountFrom: '0.01', ccyAmountToExpected: '0.19' },
        { extra: { expiresAt: blank } }
      )
      const { expirationDate } = await fetchQuote(plugin, 'from')

      assert.isAbove(expirationDate?.valueOf() ?? 0, Date.now())
    })
  }

  it('accepts a reverse payout exactly 0.1% off the request', async function () {
    const plugin = makePlugin({
      ccyAmountFrom: '0.0105',
      ccyAmountToExpected: '0.1998'
    })
    const quote = await fetchQuote(plugin, 'to')

    assert.equal(quote.toNativeAmount, '199800000000000000')
  })

  it('accepts a forward deposit exactly 0.1% below the request', async function () {
    const plugin = makePlugin({
      ccyAmountFrom: '0.00999',
      ccyAmountToExpected: '0.19'
    })
    const quote = await fetchQuote(plugin, 'from')

    assert.equal(quote.fromNativeAmount, '999000')
  })

  it('rounds extra decimals to whole native units', async function () {
    const plugin = makePlugin({
      ccyAmountFrom: '0.010500001',
      ccyAmountToExpected: '0.2000000000000000019'
    })
    const quote = await fetchQuote(plugin, 'to')

    assert.equal(quote.fromNativeAmount, '1050001')
    assert.equal(quote.toNativeAmount, '200000000000000001')
  })

  const mismatches = [
    {
      name: 'with the amounts on opposite sides',
      amounts: { ccyAmountFrom: '0.2', ccyAmountToExpected: '0.0105' }
    },
    {
      name: 'that spends the requested payout as the deposit',
      amounts: { ccyAmountFrom: '0.2', ccyAmountToExpected: '3.9' }
    },
    {
      // The gap between the two sides of the live USDT to USDC quote.
      name: 'with the amounts of a near 1:1 pair on opposite sides',
      amounts: { ccyAmountFrom: '0.2', ccyAmountToExpected: '0.20135' }
    },
    {
      name: 'with a payout just under the limit',
      amounts: { ccyAmountFrom: '0.0105', ccyAmountToExpected: '0.1997' }
    },
    {
      name: 'with a payout just over the limit',
      amounts: { ccyAmountFrom: '0.0105', ccyAmountToExpected: '0.2003' }
    }
  ]
  for (const { name, amounts } of mismatches) {
    it(`rejects a reverse reply ${name}`, async function () {
      const sent: string[] = []
      const error = await getError(
        fetchQuote(makePlugin(amounts, { sent }), 'to')
      )

      assert.include(error, 'does not match requested 0.2')
      // The order exists by now, so a float retry would only create another.
      assert.equal(sent.length, 1)
    })
  }

  const floatMismatches = [
    {
      quoteFor: 'from',
      request: 'launch-new-exchange-edge 0.01',
      amounts: { ccyAmountFrom: '0.02', ccyAmountToExpected: '0.19' }
    },
    {
      quoteFor: 'to',
      request: 'launch-new-payment-exchange-edge 0.2',
      amounts: { ccyAmountFrom: '0.2', ccyAmountToExpected: '0.0105' }
    }
  ] as const
  for (const { quoteFor, request, amounts } of floatMismatches) {
    it(`rejects a mismatched '${quoteFor}' float reply`, async function () {
      const sent: string[] = []
      const plugin = makePlugin(amounts, { sent, refuse: ['fixed'] })
      const error = await getError(fetchQuote(plugin, quoteFor))

      assert.include(error, 'does not match requested')
      assert.deepEqual(sent, [`${request} fixed`, `${request} float`])
    })
  }

  for (const ccyAmountFrom of ['0.01000001', '0.00998', '0.0003']) {
    it(`rejects a forward deposit of ${ccyAmountFrom} for 0.01`, async function () {
      const sent: string[] = []
      const plugin = makePlugin(
        { ccyAmountFrom, ccyAmountToExpected: '0.19' },
        { sent }
      )
      const error = await getError(fetchQuote(plugin, 'from'))

      assert.include(error, 'does not match requested 0.01')
      assert.equal(sent.length, 1)
    })
  }

  it('sends the deposit tag as a memo', async function () {
    const spends: EdgeSpendInfo[] = []
    const plugin = makePlugin(
      { ccyAmountFrom: '0.01', ccyAmountToExpected: '0.19' },
      // Tags are numeric on some chains.
      { extra: { depositTag: 12345 } }
    )
    await fetchQuote(plugin, 'from', spends)

    assert.deepEqual(
      spends[0].memos?.map(memo => memo.value),
      ['12345']
    )
  })

  it('creates one order when an accepted reply is malformed', async function () {
    const sent: string[] = []
    const warnings: string[] = []
    const plugin = makePlugin(
      { ccyAmountFrom: '0.01', ccyAmountToExpected: '0.19' },
      { sent, warnings, extra: { depositAddress: undefined } }
    )
    const error = await getError(fetchQuote(plugin, 'from'))

    assert.include(error, 'depositAddress')
    assert.equal(sent.length, 1)
    assert.equal(warnings.length, 1)
    assert.include(warnings[0], 'order-1')
  })

  it('creates one order when an accepted reply has a blank error', async function () {
    const sent: string[] = []
    const plugin = makePlugin(
      { ccyAmountFrom: '0.01', ccyAmountToExpected: '0.19' },
      { sent, extra: { error: '' } }
    )
    await fetchQuote(plugin, 'from')

    assert.equal(sent.length, 1)
  })

  const unexpectedRefusals = [
    { result: false, message: 'Rate unavailable' },
    // The limit that a forward quote needs is missing.
    { errors: [{ code: 'BELOW_LIMIT', destinationAmountLimit: '0.4' }] }
  ]
  for (const refusal of unexpectedRefusals) {
    const body = JSON.stringify(refusal)
    it(`logs the unexpected refusal ${body}`, async function () {
      const warnings: string[] = []
      const plugin = makePlugin(
        {},
        {
          warnings,
          refuse: ['fixed', 'float'],
          refusal,
          refusalStatus: 400
        }
      )
      const error = await getError(fetchQuote(plugin, 'from'))

      assert.include(error, 'HTTP 400')
      assert.equal(warnings.length, 2)
      assert.include(warnings[0], body)
    })
  }

  const refusals = [
    { refusal: { error: 'Error while creating exchange' }, refusalStatus: 200 },
    { refusal: { result: false, message: 'Refused' }, refusalStatus: 200 },
    { refusal: { message: 'Bad gateway' }, refusalStatus: 502 },
    {
      // A limit reply that does not say what the limit is.
      refusal: { errors: [{ code: 'BELOW_LIMIT', sourceAmountLimit: '' }] },
      refusalStatus: 400
    }
  ]
  for (const { refusal, refusalStatus } of refusals) {
    const body = JSON.stringify(refusal)
    it(`falls back to float on HTTP ${refusalStatus} ${body}`, async function () {
      const sent: string[] = []
      const plugin = makePlugin(
        { ccyAmountFrom: '0.01', ccyAmountToExpected: '0.19' },
        { sent, refuse: ['fixed'], refusal, refusalStatus }
      )
      const quote = await fetchQuote(plugin, 'from')

      assert.equal(sent.length, 2)
      assert.equal(quote.isEstimate, true)
    })
  }

  const limitReply = {
    // Xgram sends some amounts as numbers.
    sourceAmountLimit: 0.020000001,
    destinationAmountLimit: '0.4'
  }
  const reverseLimit = {
    name: 'SwapBelowLimitError',
    direction: 'to',
    nativeMin: '400000000000000000'
  }
  const typedErrors: Array<{
    quoteFor?: 'from' | 'to'
    refusal: object
    expected: { name: string; [key: string]: string }
  }> = [
    {
      quoteFor: 'to',
      refusal: { error: 'ccyAmount must be > 0.4' },
      expected: reverseLimit
    },
    {
      quoteFor: 'to',
      refusal: { errors: [{ code: 'BELOW_LIMIT', ...limitReply }] },
      expected: reverseLimit
    },
    {
      refusal: { error: 'ccyAmount must be > 0.020000001' },
      expected: { name: 'SwapBelowLimitError', nativeMin: '2000001' }
    },
    {
      refusal: { error: 'ccyAmount must be < 0.020000001' },
      expected: { name: 'SwapAboveLimitError', nativeMax: '2000000' }
    },
    {
      refusal: { errors: [{ code: 'BELOW_LIMIT', ...limitReply }] },
      expected: { name: 'SwapBelowLimitError', nativeMin: '2000001' }
    },
    {
      // Only the limit for the quoted side.
      refusal: { errors: [{ code: 'BELOW_LIMIT', sourceAmountLimit: '0.02' }] },
      expected: { name: 'SwapBelowLimitError', nativeMin: '2000000' }
    },
    {
      quoteFor: 'to',
      refusal: {
        errors: [{ code: 'BELOW_LIMIT', destinationAmountLimit: '0.4' }]
      },
      expected: reverseLimit
    },
    {
      refusal: { errors: [{ code: 'ABOVE_LIMIT', ...limitReply }] },
      expected: { name: 'SwapAboveLimitError', nativeMax: '2000000' }
    },
    {
      refusal: { errors: [{ code: 'REGION_UNSUPPORTED' }] },
      expected: { name: 'SwapPermissionError', reason: 'geoRestriction' }
    },
    {
      refusal: { errors: [{ code: 'CURRENCY_UNSUPPORTED' }] },
      expected: { name: 'SwapCurrencyError' }
    }
  ]
  for (const { quoteFor = 'from', refusal, expected } of typedErrors) {
    const body = JSON.stringify(refusal)
    it(`throws ${expected.name} without a retry on '${quoteFor}' ${body}`, async function () {
      const sent: string[] = []
      const plugin = makePlugin({}, { sent, refuse: ['fixed'], refusal })
      const error = await fetchQuote(plugin, quoteFor).catch(
        (error: unknown) => error
      )

      assert.include(error, expected)
      assert.equal(sent.length, 1)
    })
  }

  const directions = [
    {
      quoteFor: 'from',
      request: 'launch-new-exchange-edge 0.01',
      amounts: { ccyAmountFrom: '0.01', ccyAmountToExpected: '0.19' },
      deposit: '1000000'
    },
    {
      quoteFor: 'to',
      request: 'launch-new-payment-exchange-edge 0.2',
      amounts: { ccyAmountFrom: 0.0105, ccyAmountToExpected: '0.2' },
      deposit: '1050000'
    }
  ] as const
  for (const { quoteFor, request, amounts, deposit } of directions) {
    it(`falls back to a float estimate on a '${quoteFor}' quote`, async function () {
      const sent: string[] = []
      const plugin = makePlugin(amounts, { sent, refuse: ['fixed'] })
      const quote = await fetchQuote(plugin, quoteFor)

      assert.deepEqual(sent, [`${request} fixed`, `${request} float`])
      assert.equal(quote.fromNativeAmount, deposit)
      assert.equal(quote.isEstimate, true)
    })

    for (const field of ['ccyAmountFrom', 'ccyAmountToExpected'] as const) {
      for (const value of [undefined, '', 0, '-1']) {
        it(`rejects a '${quoteFor}' reply with ${field} ${JSON.stringify(
          value
        )}`, async function () {
          const sent: string[] = []
          const plugin = makePlugin({ ...amounts, [field]: value }, { sent })
          const error = await getError(fetchQuote(plugin, quoteFor))

          assert.include(error, `.${field}`)
          assert.deepEqual(sent, [`${request} fixed`])
        })
      }
    }
  }
})
