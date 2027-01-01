import { assert } from 'chai'
import {
  asMaybeSwapAboveLimitError,
  asMaybeSwapBelowLimitError,
  asMaybeSwapPermissionError,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeNexchangePlugin } from '../src/swap/central/nexchange'
import { nativeToDenomination } from '../src/util/swapHelpers'
import {
  BTC_ADDRESS,
  ETH_ADDRESS,
  makeBtcToEthRequest,
  makeBtcToUsdcRequest,
  makeMaxBtcToEthRequest,
  makeUsdcToBtcRequest,
  makeXrpToEthRequest,
  makeZcashWallet,
  TOKEN_DEPOSIT_ADDRESS,
  USDC_TOKEN_ID,
  XRP_DEPOSIT_ADDRESS,
  ZCASH_TRANSPARENT_ADDRESS
} from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuery,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts,
  RecordedReply,
  ReplyRoute,
  SentRequest
} from './recordedReplies'

// The API needs a partner key, so these replies are hand-written in the shape
// of the examples in
// https://docs.n.exchange/docs/current/api-reference/rates and
// https://docs.n.exchange/docs/current/api-reference/orders.

const DEPOSIT_ADDRESS = 'bc1qnexchangedepositaddress0000000000000000'
const FEE = '1700'

const makeRate = (secondsLeft: number = 60): RecordedReply => ({
  status: 200,
  body: [
    {
      pair: 'ETHBTC',
      from: 'BTC',
      to: 'ETH',
      withdrawal_fee: '0.00100000',
      rate: '0.03333333',
      rate_id: 'rate-1',
      max_withdraw_amount: '150.00000000',
      min_withdraw_amount: '0.01500000',
      max_deposit_amount: '5.00000000',
      min_deposit_amount: '0.00050000',
      expiration_time_unix: String(Math.floor(Date.now() / 1000) + secondsLeft),
      flow: 'cefi',
      rate_type: 'fixed'
    }
  ]
})

const makeOrder = (fields: object = {}): RecordedReply => ({
  status: 201,
  body: {
    unique_reference: 'ORDER1',
    created_on: new Date().toISOString(),
    side: 'BUY',
    status: 'INITIAL',
    deposit_amount: '0.01000000',
    withdraw_amount: '0.29900000',
    deposit_currency: 'BTC',
    withdraw_currency: 'ETH',
    deposit_address: DEPOSIT_ADDRESS,
    deposit_address_extra_id: '',
    withdraw_address: ETH_ADDRESS,
    withdraw_address_extra_id: '',
    refund_address: BTC_ADDRESS,
    refund_address_extra_id: '',
    payment_window_minutes: 60,
    fixed_rate_deadline: null,
    rate: '0.03333333',
    deposit_transaction: '',
    withdraw_transaction: '',
    ...fields
  }
})

const makeRoute = (
  rate: RecordedReply,
  order?: RecordedReply
): ReplyRoute => uri => {
  switch (new URL(uri).pathname) {
    case '/en/api/v2/rate/':
      return rate
    case '/en/api/v2/orders/':
      return order
  }
}

const quoteWith = async (
  route: ReplyRoute,
  request: EdgeSwapRequest,
  sent: SentRequest[] = []
): ReturnType<EdgeSwapPlugin['fetchSwapQuote']> =>
  await makeNexchangePlugin(
    makeFakeOpts(makeFakeFetch(route, sent), { apiKey: 'test-key' })
  ).fetchSwapQuote(request, undefined, { infoPayload: {} })

const getOrders = (sent: SentRequest[]): SentRequest[] =>
  sent.filter(({ uri }) => uri.endsWith('/orders/'))

describe('nexchange', function () {
  afterEach(assertNoUnexpectedRequests)

  it('pays the order for a send amount', async function () {
    const sent: SentRequest[] = []
    const spendLog: EdgeSpendInfo[] = []
    const quote = await quoteWith(
      makeRoute(makeRate(), makeOrder()),
      makeBtcToEthRequest('from', { networkFee: FEE, spendLog }),
      sent
    )
    assert.equal(quote.fromNativeAmount, '1000000')
    assert.equal(quote.toNativeAmount, '299000000000000000')
    assert.equal(quote.networkFee.nativeAmount, FEE)
    assert.equal(quote.isEstimate, false)

    assert.equal(sent.length, 2)
    assert.deepEqual(getQuery(sent[0]), {
      from_contract_address: '',
      from_network: 'BTC',
      to_contract_address: '',
      to_network: 'ETH'
    })
    assert.deepEqual(sent[1].body, {
      deposit_currency: { contract_address: null, network: 'BTC' },
      withdraw_currency: { contract_address: null, network: 'ETH' },
      withdraw_address: ETH_ADDRESS,
      refund_address: BTC_ADDRESS,
      rate_id: 'rate-1',
      deposit_amount: '0.01'
    })
    assert.equal(spendLog.length, 1)
    assert.isNull(spendLog[0].tokenId)
    assert.deepEqual(spendLog[0].memos, [])
    assert.deepEqual(spendLog[0].spendTargets, [
      { nativeAmount: '1000000', publicAddress: DEPOSIT_ADDRESS }
    ])
  })

  it('pays the order for a receive amount', async function () {
    const sent: SentRequest[] = []
    const spendLog: EdgeSpendInfo[] = []
    const quote = await quoteWith(
      makeRoute(
        makeRate(),
        makeOrder({
          // More decimals than BTC has. The plugin rounds down, which pays less
          // than one satoshi under the order:
          deposit_amount: '0.0066888899',
          withdraw_amount: '0.20000000'
        })
      ),
      makeBtcToEthRequest('to', { networkFee: FEE, spendLog }),
      sent
    )
    assert.equal(quote.networkFee.nativeAmount, FEE)
    assert.equal(quote.fromNativeAmount, '668888')
    assert.equal(quote.toNativeAmount, '200000000000000000')
    const [order] = getOrders(sent)
    assert.equal(order.body.withdraw_amount, '0.2')
    assert.notProperty(order.body, 'deposit_amount')
    assert.equal(spendLog.length, 1)
    assert.isNull(spendLog[0].tokenId)
    assert.deepEqual(spendLog[0].memos, [])
    assert.deepEqual(spendLog[0].spendTargets, [
      { nativeAmount: '668888', publicAddress: DEPOSIT_ADDRESS }
    ])
  })

  it('names a token by its contract', async function () {
    const sent: SentRequest[] = []
    const quote = await quoteWith(
      makeRoute(makeRate(), makeOrder({ withdraw_amount: '449.123456' })),
      makeBtcToUsdcRequest(),
      sent
    )
    assert.equal(quote.toNativeAmount, '449123456')
    assert.equal(getQuery(sent[0]).to_contract_address, `0x${USDC_TOKEN_ID}`)
    assert.deepEqual(getOrders(sent)[0].body.withdraw_currency, {
      contract_address: `0x${USDC_TOKEN_ID}`,
      network: 'ETH'
    })
  })

  it('pays a token swap in the token, and names its contract', async function () {
    const rate = makeRate()
    const [row] = rate.body as object[]
    const spendLog: EdgeSpendInfo[] = []
    const sent: SentRequest[] = []
    const quote = await quoteWith(
      makeRoute(
        { ...rate, body: [{ ...row, max_deposit_amount: '9000' }] },
        makeOrder({
          deposit_amount: '250.000000',
          withdraw_amount: '0.00500000',
          deposit_address: TOKEN_DEPOSIT_ADDRESS
        })
      ),
      makeUsdcToBtcRequest('from', { networkFee: FEE, spendLog }),
      sent
    )
    assert.equal(quote.fromNativeAmount, '250000000')
    assert.equal(quote.toNativeAmount, '500000')
    assert.equal(quote.networkFee.nativeAmount, FEE)
    const contract = `0x${USDC_TOKEN_ID}`
    assert.equal(getQuery(sent[0]).from_contract_address, contract)
    assert.deepInclude(getOrders(sent)[0].body, {
      deposit_currency: { contract_address: contract, network: 'ETH' },
      withdraw_currency: { contract_address: null, network: 'BTC' },
      deposit_amount: '250',
      withdraw_address: BTC_ADDRESS,
      refund_address: ETH_ADDRESS
    })
    assert.deepEqual(
      spendLog.map(({ memos, spendTargets, tokenId }) => ({
        memos,
        spendTargets,
        tokenId
      })),
      [
        {
          memos: [],
          tokenId: USDC_TOKEN_ID,
          spendTargets: [
            { nativeAmount: '250000000', publicAddress: TOKEN_DEPOSIT_ADDRESS }
          ]
        }
      ]
    )
  })

  it('uses the transparent address of a Zcash wallet', async function () {
    const route = makeRoute(makeRate(), makeOrder())
    const toZcash: SentRequest[] = []
    await quoteWith(
      route,
      { ...makeBtcToEthRequest('from'), toWallet: makeZcashWallet() },
      toZcash
    )
    assert.equal(
      getOrders(toZcash)[0].body.withdraw_address,
      ZCASH_TRANSPARENT_ADDRESS
    )
    const fromZcash: SentRequest[] = []
    await quoteWith(
      route,
      { ...makeBtcToEthRequest('from'), fromWallet: makeZcashWallet() },
      fromZcash
    )
    assert.equal(
      getOrders(fromZcash)[0].body.refund_address,
      ZCASH_TRANSPARENT_ADDRESS
    )
  })

  it('sends the deposit tag as a memo', async function () {
    const spendLog: EdgeSpendInfo[] = []
    await quoteWith(
      makeRoute(
        makeRate(),
        makeOrder({
          deposit_amount: '2.500000',
          deposit_address: XRP_DEPOSIT_ADDRESS,
          deposit_address_extra_id: '104729'
        })
      ),
      makeXrpToEthRequest({ spendLog })
    )
    assert.equal(spendLog.length, 1)
    assert.deepEqual(spendLog[0].memos, [{ type: 'number', value: '104729' }])
    assert.deepEqual(spendLog[0].spendTargets, [
      {
        nativeAmount: '2500000',
        publicAddress: XRP_DEPOSIT_ADDRESS
      }
    ])
  })

  it('reports all four limits, and quotes at each', async function () {
    const cases = [
      { quoteFor: 'from', limit: '50000', outside: '49999', isMin: true },
      {
        quoteFor: 'from',
        limit: '500000000',
        outside: '500000001',
        isMin: false
      },
      {
        quoteFor: 'to',
        limit: '15000000000000000',
        outside: '14999999999999999',
        isMin: true
      },
      {
        quoteFor: 'to',
        limit: '150000000000000000000',
        outside: '150000000000000000001',
        isMin: false
      }
    ] as const
    for (const { quoteFor, limit, outside, isMin } of cases) {
      const name = `${quoteFor} ${limit}`
      const spendLog: EdgeSpendInfo[] = []
      const request = makeBtcToEthRequest(quoteFor, { spendLog })
      const sent: SentRequest[] = []
      const error = await getQuoteError(
        quoteWith(
          makeRoute(makeRate()),
          { ...request, nativeAmount: outside },
          sent
        )
      )
      const reported = isMin
        ? asMaybeSwapBelowLimitError(error)
        : asMaybeSwapAboveLimitError(error)
      assert.equal(reported?.direction, quoteFor, `${name}: ${error.name}`)
      assert.deepInclude(
        reported,
        isMin ? { nativeMin: limit } : { nativeMax: limit },
        name
      )
      assert.deepEqual(getOrders(sent), [], name)
      assert.deepEqual(spendLog, [], name)

      const large = nativeToDenomination(
        quoteFor === 'from' ? request.fromWallet : request.toWallet,
        limit,
        null
      )
      const field = quoteFor === 'from' ? 'deposit_amount' : 'withdraw_amount'
      const quote = await quoteWith(
        makeRoute(makeRate(), makeOrder({ [field]: large })),
        { ...request, nativeAmount: limit },
        sent
      )
      assert.equal(getOrders(sent)[0].body[field], large, name)
      assert.equal(
        quoteFor === 'from' ? quote.fromNativeAmount : quote.toNativeAmount,
        limit,
        name
      )
      assert.equal(spendLog.length, 1, name)
      assert.equal(
        spendLog[0].spendTargets[0].nativeAmount,
        quote.fromNativeAmount,
        name
      )
    }
  })

  it('refuses a pair the partner does not offer', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const request = makeBtcToEthRequest('from', { spendLog })
    for (const reply of [
      { status: 404, body: { detail: 'No trading pairs found' } },
      { status: 200, body: [] }
    ]) {
      const sent: SentRequest[] = []
      const error = await getQuoteError(
        quoteWith(makeRoute(reply), request, sent)
      )
      assert.equal(error.name, 'SwapCurrencyError')
      assert.deepEqual(getOrders(sent), [])
    }
    assert.deepEqual(spendLog, [])
  })

  it('reports a restricted region, and any other error by its status', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const request = makeBtcToEthRequest('from', { spendLog })
    const restricted = await getQuoteError(
      quoteWith(
        makeRoute(makeRate(), {
          status: 400,
          body: { non_field_errors: ["User's IP has risk."] }
        }),
        request
      )
    )
    assert.equal(
      asMaybeSwapPermissionError(restricted)?.reason,
      'geoRestriction',
      restricted.name
    )
    for (const status of [400, 503]) {
      const error = await getQuoteError(
        quoteWith(
          makeRoute(makeRate(), { status, body: { detail: 'Try later' } }),
          request
        )
      )
      assert.equal(error.name, 'Error')
      assert.include(error.message, `error code ${status}`)
    }
    assert.deepEqual(spendLog, [])
  })

  it('makes no order at an expired rate', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const sent: SentRequest[] = []
    const error = await getQuoteError(
      quoteWith(
        makeRoute(makeRate(-1)),
        makeBtcToEthRequest('from', { spendLog }),
        sent
      )
    )
    assert.include(error.message, 'expired')
    assert.deepEqual(getOrders(sent), [])
    assert.deepEqual(spendLog, [])
  })

  it('expires at the deadline of the order, or at its payment window', async function () {
    const request = makeBtcToEthRequest('from')
    const deadline = new Date(Date.now() + 10 * 60 * 1000)
    const fixed = await quoteWith(
      makeRoute(
        makeRate(),
        makeOrder({ fixed_rate_deadline: deadline.toISOString() })
      ),
      request
    )
    assert.equal(fixed.expirationDate?.valueOf(), deadline.valueOf())

    const created = new Date()
    const windowed = await quoteWith(
      makeRoute(makeRate(), makeOrder({ created_on: created.toISOString() })),
      request
    )
    assert.equal(
      windowed.expirationDate?.valueOf(),
      created.valueOf() + 60 * 60 * 1000
    )
  })

  it('gives an order whose deadline has just passed 30 seconds', async function () {
    const quote = await quoteWith(
      makeRoute(
        makeRate(),
        makeOrder({
          fixed_rate_deadline: new Date(Date.now() - 1000).toISOString()
        })
      ),
      makeBtcToEthRequest('from')
    )
    assert.closeTo(
      quote.expirationDate?.valueOf() ?? 0,
      Date.now() + 30000,
      5000
    )
  })

  it('shows what the wallet pays when the order asks for less', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await quoteWith(
      makeRoute(
        makeRate(),
        makeOrder({
          deposit_amount: '0.00800000',
          withdraw_amount: '0.25000000'
        })
      ),
      makeBtcToEthRequest('from', { spendLog })
    )
    assert.equal(quote.fromNativeAmount, '800000')
    assert.equal(quote.toNativeAmount, '250000000000000000')
    assert.deepEqual(spendLog[0].spendTargets, [
      { nativeAmount: '800000', publicAddress: DEPOSIT_ADDRESS }
    ])
  })

  it('pays the balance less the fee for MAX', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const sent: SentRequest[] = []
    const quote = await quoteWith(
      makeRoute(makeRate(), makeOrder()),
      makeMaxBtcToEthRequest(spendLog),
      sent
    )
    assert.equal(quote.fromNativeAmount, '1000000')
    const orders = getOrders(sent)
    assert.equal(orders[orders.length - 1].body.deposit_amount, '0.01')
    assert.deepEqual(
      spendLog.map(spendInfo => spendInfo.spendTargets),
      [[{ nativeAmount: '1000000', publicAddress: DEPOSIT_ADDRESS }]]
    )
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/554
  it.skip('creates one order for a MAX quote', async function () {
    const sent: SentRequest[] = []
    await quoteWith(
      makeRoute(makeRate(), makeOrder()),
      makeMaxBtcToEthRequest(),
      sent
    )
    assert.equal(getOrders(sent).length, 1)
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/548
  it.skip('reports limits in whole units of a token with fewer decimals', async function () {
    const rate = makeRate()
    const [row] = rate.body as object[]
    const fields = {
      min_deposit_amount: '20.12345678',
      max_deposit_amount: '9000.12345678'
    }
    const route = makeRoute({ ...rate, body: [{ ...row, ...fields }] })
    const request = makeUsdcToBtcRequest('from')
    const below = await getQuoteError(
      quoteWith(route, { ...request, nativeAmount: '1000000' })
    )
    assert.equal(asMaybeSwapBelowLimitError(below)?.nativeMin, '20123457')
    const above = await getQuoteError(
      quoteWith(route, { ...request, nativeAmount: '9999000000' })
    )
    assert.equal(asMaybeSwapAboveLimitError(above)?.nativeMax, '9000123456')
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/555
  it.skip('sends a numeric deposit tag as a memo', async function () {
    const spendLog: EdgeSpendInfo[] = []
    await quoteWith(
      makeRoute(
        makeRate(),
        makeOrder({ deposit_amount: '2.5', deposit_address_extra_id: 104729 })
      ),
      makeXrpToEthRequest({ spendLog })
    )
    assert.deepEqual(spendLog[0].memos, [{ type: 'number', value: '104729' }])
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/560
  it.skip('sends amounts with at most 8 decimals', async function () {
    const { fromWallet, toWallet, ...request } = makeBtcToEthRequest('from')
    const rate = makeRate()
    const [row] = rate.body as object[]
    const sent: SentRequest[] = []
    await quoteWith(
      makeRoute(
        { ...rate, body: [{ ...row, max_deposit_amount: '99' }] },
        makeOrder()
      ),
      {
        ...request,
        fromWallet: toWallet,
        toWallet: fromWallet,
        nativeAmount: '1234567890123456789'
      },
      sent
    )
    // The pattern of the amount fields in the API's schema:
    assert.match(getOrders(sent)[0].body.deposit_amount, /^\d+(\.\d{1,8})?$/)
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/561
  it.skip('shows a floating rate as an estimate', async function () {
    const rate = makeRate()
    const [row] = rate.body as object[]
    const floating = { ...row, rate_type: 'floating' }
    // A centralized floating row has neither of these fields:
    const cefi = {
      ...floating,
      rate_id: undefined,
      expiration_time_unix: undefined
    }
    for (const body of [[{ ...floating, flow: 'defi' }], [cefi]]) {
      const quote = await quoteWith(
        makeRoute({ ...rate, body }, makeOrder({ rate_type: 'floating' })),
        makeBtcToEthRequest('from')
      )
      assert.equal(quote.isEstimate, true)
    }
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/564
  it.skip('quotes MAX when only the network fee is above the maximum', async function () {
    const quote = await quoteWith(
      makeRoute(makeRate(), makeOrder({ deposit_amount: '5' })),
      makeMaxBtcToEthRequest(undefined, '500000000')
    )
    assert.equal(quote.fromNativeAmount, '500000000')
  })
})
