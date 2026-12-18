import { base58 } from '@scure/base'
import { add } from 'biggystring'
import { assert } from 'chai'
import {
  asMaybeSwapAboveLimitError,
  asMaybeSwapBelowLimitError,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapQuote,
  EdgeSwapRequest,
  SwapAboveLimitError,
  SwapBelowLimitError
} from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import {
  getBridgelessAmounts,
  makeBridgelessPlugin
} from '../src/swap/defi/bridgeless'
import { MakeTxParams } from '../src/swap/types'
import { BTC_ADDRESS, ETH_ADDRESS, makeFakeWallet } from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts,
  ReplyRoute
} from './recordedReplies'
// Recorded on 2026-12-18 and trimmed to the rows used:
import bridgelessReplies from './recordedReplies/bridgeless.json'

// Limits as returned by the live /cosmos/bridge/tokens endpoint:
const usdt = {
  fromDecimals: 6,
  toDecimals: 6,
  commissionRate: '0.003',
  minWithdrawalAmount: '20000000',
  maxWithdrawalAmount: '2000212022'
}

// Ethereum ETH (18 decimals) to Zano ETH (6 decimals):
const ethToZano = {
  fromDecimals: 18,
  toDecimals: 6,
  commissionRate: '0.003',
  minWithdrawalAmount: '4900',
  maxWithdrawalAmount: '77541620'
}

// Zano ETH (6 decimals) to Ethereum ETH (18 decimals):
const zanoToEth = {
  fromDecimals: 6,
  toDecimals: 18,
  commissionRate: '0.003',
  minWithdrawalAmount: '49000000000',
  maxWithdrawalAmount: '775416204647844730'
}

const catchError = (fn: () => unknown): unknown => {
  try {
    fn()
  } catch (error: unknown) {
    return error
  }
  assert.fail('Expected an error')
}

const catchBelowLimit = (fn: () => unknown): SwapBelowLimitError => {
  const error = asMaybeSwapBelowLimitError(catchError(fn))
  if (error == null) assert.fail('Expected a SwapBelowLimitError')
  return error
}

const catchAboveLimit = (fn: () => unknown): SwapAboveLimitError => {
  const error = asMaybeSwapAboveLimitError(catchError(fn))
  if (error == null) assert.fail('Expected a SwapAboveLimitError')
  return error
}

describe('getBridgelessAmounts', function () {
  it('rejects a payout below the minimum', function () {
    const { nativeMin, direction } = catchBelowLimit(() =>
      getBridgelessAmounts({
        ...usdt,
        quoteFor: 'to',
        nativeAmount: '20199999'
      })
    )
    assert.equal(nativeMin, '20200000')
    assert.equal(direction, 'to')

    const amounts = getBridgelessAmounts({
      ...usdt,
      quoteFor: 'to',
      nativeAmount: nativeMin
    })
    assert.deepEqual(amounts, { fromAmount: '20260782', toAmount: '20200000' })
  })

  it('rejects a deposit below the minimum', function () {
    const { nativeMin, direction } = catchBelowLimit(() =>
      getBridgelessAmounts({
        ...usdt,
        quoteFor: 'from',
        nativeAmount: '20260781'
      })
    )
    assert.equal(nativeMin, '20260782')
    assert.equal(direction, 'from')

    // The reported minimum pays out exactly the minimum after commission:
    const amounts = getBridgelessAmounts({
      ...usdt,
      quoteFor: 'from',
      nativeAmount: nativeMin
    })
    assert.equal(amounts.toAmount, '20200000')
  })

  it('quotes a deposit at the cap', function () {
    const amounts = getBridgelessAmounts({
      ...usdt,
      quoteFor: 'from',
      nativeAmount: '1980209901'
    })
    assert.deepEqual(amounts, {
      fromAmount: '1980209901',
      toAmount: '1974269272'
    })
  })

  it('rejects a deposit over the cap', function () {
    const { nativeMax, direction } = catchAboveLimit(() =>
      getBridgelessAmounts({
        ...usdt,
        quoteFor: 'from',
        nativeAmount: '1980209902'
      })
    )
    assert.equal(nativeMax, '1980209901')
    assert.equal(direction, 'from')
  })

  it('keeps a margin inside the published limits', function () {
    const above = catchAboveLimit(() =>
      getBridgelessAmounts({
        ...usdt,
        quoteFor: 'from',
        nativeAmount: usdt.maxWithdrawalAmount
      })
    )
    assert.equal(above.nativeMax, '1980209901')

    const below = catchBelowLimit(() =>
      getBridgelessAmounts({
        ...usdt,
        quoteFor: 'to',
        nativeAmount: usdt.minWithdrawalAmount
      })
    )
    assert.equal(below.nativeMin, '20200000')
  })

  it('quotes a payout under the cap', function () {
    const amounts = getBridgelessAmounts({
      ...usdt,
      quoteFor: 'to',
      nativeAmount: '1000000000'
    })
    assert.deepEqual(amounts, {
      fromAmount: '1003009027',
      toAmount: '1000000000'
    })

    // The deposit is the smallest that pays out the requested amount:
    const short = getBridgelessAmounts({
      ...usdt,
      quoteFor: 'from',
      nativeAmount: '1003009026'
    })
    assert.equal(short.toAmount, '999999999')
  })

  it('rejects a payout whose deposit is over the cap', function () {
    const { nativeMax, direction } = catchAboveLimit(() =>
      getBridgelessAmounts({
        ...usdt,
        quoteFor: 'to',
        nativeAmount: '2000212022'
      })
    )
    assert.equal(nativeMax, '1974269272')
    assert.equal(direction, 'to')

    // The reported limit itself quotes, and one unit more does not:
    const amounts = getBridgelessAmounts({
      ...usdt,
      quoteFor: 'to',
      nativeAmount: nativeMax
    })
    assert.equal(amounts.fromAmount, '1980209901')
    catchAboveLimit(() =>
      getBridgelessAmounts({
        ...usdt,
        quoteFor: 'to',
        nativeAmount: '1974269273'
      })
    )
  })

  it('caps a deposit with more decimals than the payout', function () {
    // Dust below the payout's precision is dropped, so it stays in the cap:
    const amounts = getBridgelessAmounts({
      ...ethToZano,
      quoteFor: 'from',
      nativeAmount: '76766203999999999999'
    })
    assert.equal(amounts.toAmount, '76535905')

    const { nativeMax, direction } = catchAboveLimit(() =>
      getBridgelessAmounts({
        ...ethToZano,
        quoteFor: 'from',
        nativeAmount: '76766204000000000000'
      })
    )
    assert.equal(nativeMax, '76766203000000000000')
    assert.equal(direction, 'from')
    getBridgelessAmounts({
      ...ethToZano,
      quoteFor: 'from',
      nativeAmount: nativeMax
    })
  })

  it('caps a payout with more decimals than the deposit', function () {
    const { nativeMax, direction } = catchAboveLimit(() =>
      getBridgelessAmounts({
        ...zanoToEth,
        quoteFor: 'to',
        nativeAmount: '775000000000000000'
      })
    )
    assert.equal(nativeMax, '765359014000000000')
    assert.equal(direction, 'to')

    // The deposit rounds up to the next Zano unit and still fits the cap:
    const amounts = getBridgelessAmounts({
      ...zanoToEth,
      quoteFor: 'to',
      nativeAmount: nativeMax
    })
    assert.equal(amounts.fromAmount, '767662')
    catchAboveLimit(() =>
      getBridgelessAmounts({
        ...zanoToEth,
        quoteFor: 'to',
        nativeAmount: '765359014000000001'
      })
    )

    const fromError = catchAboveLimit(() =>
      getBridgelessAmounts({
        ...zanoToEth,
        quoteFor: 'from',
        nativeAmount: '767663'
      })
    )
    assert.equal(fromError.nativeMax, '767662')
  })

  it('treats a zero or missing cap as no limit', function () {
    for (const maxWithdrawalAmount of ['0', undefined]) {
      const amounts = getBridgelessAmounts({
        ...usdt,
        maxWithdrawalAmount,
        quoteFor: 'from',
        nativeAmount: '1000000000000'
      })
      assert.equal(amounts.fromAmount, '1000000000000')
    }
  })
})

// Bitcoin wrapped on Zano, by its Zano asset id:
const BTCX_TOKEN_ID =
  '040a180aca4194a158c17945dd115db42086f6f074c1f77838621a4927fffa91'

// Ethereum's ETH wrapped on Zano, by its Zano asset id:
const ZANO_ETH_TOKEN_ID =
  '93da681503353509367e241cda3234299dedbbad9ec851de31e900490807bf0c'

// A made-up address. It is valid Base58, since the plugin decodes it:
const ZANO_ADDRESS = 'ZxTestPayoutAddress1111111111111111111111111'

const bridgelessRoute: ReplyRoute = uri => {
  if (uri.endsWith('/chains/0')) return bridgelessReplies.chainBitcoin
  if (uri.endsWith('/chains/2')) return bridgelessReplies.chainZano
  if (uri.endsWith('/tokens')) return bridgelessReplies.tokens
}

const makeBitcoinWallet = (
  balance: string = '0',
  networkFee?: string,
  spendLog?: EdgeSpendInfo[]
): EdgeCurrencyWallet =>
  makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000', {
    balances: new Map([[null, balance]]),
    networkFee,
    spendLog
  })

const makeZanoWallet = (
  btcxBalance: string = '0',
  makeTxLog?: MakeTxParams[]
): EdgeCurrencyWallet =>
  makeFakeWallet('zano', 'ZANO', ZANO_ADDRESS, '1000000000000', {
    balances: new Map([[BTCX_TOKEN_ID, btcxBalance]]),
    makeTxLog,
    tokens: {
      [BTCX_TOKEN_ID]: {
        currencyCode: 'BTCx',
        denominations: [{ name: 'BTCx', multiplier: '100000000' }],
        displayName: 'Bitcoin',
        networkLocation: { contractAddress: BTCX_TOKEN_ID }
      },
      [ZANO_ETH_TOKEN_ID]: {
        currencyCode: 'ETH',
        denominations: [{ name: 'ETH', multiplier: '1000000' }],
        displayName: 'Ethereum',
        networkLocation: { contractAddress: ZANO_ETH_TOKEN_ID }
      }
    }
  })

const makeBtcToBtcxRequest = (
  quoteFor: 'from' | 'to',
  nativeAmount: string
): EdgeSwapRequest => ({
  fromWallet: makeBitcoinWallet(),
  fromTokenId: null,
  toWallet: makeZanoWallet(),
  toTokenId: BTCX_TOKEN_ID,
  nativeAmount,
  quoteFor
})

const fetchBridgelessQuote = async (
  request: EdgeSwapRequest
): Promise<EdgeSwapQuote> =>
  await makeBridgelessPlugin(
    makeFakeOpts(makeFakeFetch(bridgelessRoute), {})
  ).fetchSwapQuote(request, undefined, { infoPayload: {} })

describe('bridgeless', function () {
  afterEach(assertNoUnexpectedRequests)

  it('#779627 quotes MAX from BTC to BTCx for the balance less the fee', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await fetchBridgelessQuote({
      ...makeBtcToBtcxRequest('from', '0'),
      fromWallet: makeBitcoinWallet('50000000', '1500', spendLog),
      quoteFor: 'max'
    })
    assert.equal(quote.fromNativeAmount, '49998500')
    assert.equal(quote.toNativeAmount, '49848505')
    assert.equal(
      add(quote.fromNativeAmount, quote.networkFee.nativeAmount),
      '50000000'
    )
    assert.equal(spendLog.length, 1)
    assert.deepEqual(spendLog[0].spendTargets, [
      {
        nativeAmount: '49998500',
        publicAddress: bridgelessReplies.chainBitcoin.body.chain.bridge_address
      }
    ])

    // The memo tells the bridge where to pay. Its first bytes are the length
    // of the chain id, the chain id '2' (Zano), a zero referral id and the
    // Base58 address type. The payout address follows.
    const { memos = [] } = spendLog[0]
    assert.equal(memos.length, 1)
    assert.equal(memos[0].type, 'hex')
    const memo = Buffer.from(memos[0].value, 'hex')
    assert.equal(memo.slice(0, 5).toString('hex'), '0132000004')
    assert.equal(base58.encode(memo.slice(5)), ZANO_ADDRESS)
  })

  it('#779642 quotes MAX from BTCx to BTC for the whole balance', async function () {
    const makeTxLog: MakeTxParams[] = []
    const quote = await fetchBridgelessQuote({
      fromWallet: makeZanoWallet('20000', makeTxLog),
      fromTokenId: BTCX_TOKEN_ID,
      toWallet: makeBitcoinWallet(),
      toTokenId: null,
      nativeAmount: '0',
      quoteFor: 'max'
    })
    assert.equal(quote.fromNativeAmount, '20000')
    // Above the 18180 minimum, which #790081 explains:
    assert.equal(quote.toNativeAmount, '19940')

    assert.equal(makeTxLog.length, 1)
    const [params] = makeTxLog
    if (params.type !== 'MakeTx') assert.fail(`unexpected ${params.type}`)
    const zanoAction = JSON.parse(new TextDecoder().decode(params.unsignedTx))
    assert.equal(zanoAction.assetId, BTCX_TOKEN_ID)
    assert.equal(zanoAction.burnAmount, 20000)
    assert.equal(zanoAction.nativeAmount, 20000)
    assert.equal(
      zanoAction.pointTxToAddress,
      bridgelessReplies.chainZano.body.chain.bridge_address
    )
    // The burn's body tells the bridge where to pay: chain 0 is Bitcoin.
    assert.equal(zanoAction.serviceEntries.length, 1)
    const burnBody = JSON.parse(
      Buffer.from(zanoAction.serviceEntries[0].body, 'hex').toString('utf8')
    )
    assert.equal(burnBody.dst_add, BTC_ADDRESS)
    assert.equal(burnBody.dst_net_id, '0')
  })

  it('#790081 reports the exact limits from either amount field', async function () {
    // The recorded limits, 18000 and 100000000, each tightened by the plugin's
    // 1% `LIMIT_MARGIN`: a payout of at least 18180 and a deposit of at most
    // 99000000. The 0.3% commission gives the limit on the other side of each.
    const above = [
      { quoteFor: 'from', nativeAmount: '99000001', nativeMax: '99000000' },
      { quoteFor: 'to', nativeAmount: '98703001', nativeMax: '98703000' }
    ] as const
    for (const { quoteFor, nativeAmount, nativeMax } of above) {
      const error = await getQuoteError(
        fetchBridgelessQuote(makeBtcToBtcxRequest(quoteFor, nativeAmount))
      )
      const limitError = asMaybeSwapAboveLimitError(error)
      assert.equal(limitError?.nativeMax, nativeMax, String(error))
      assert.equal(limitError?.direction, quoteFor)
    }

    const below = [
      { quoteFor: 'from', nativeAmount: '18233', nativeMin: '18234' },
      { quoteFor: 'to', nativeAmount: '18179', nativeMin: '18180' }
    ] as const
    for (const { quoteFor, nativeAmount, nativeMin } of below) {
      const error = await getQuoteError(
        fetchBridgelessQuote(makeBtcToBtcxRequest(quoteFor, nativeAmount))
      )
      const limitError = asMaybeSwapBelowLimitError(error)
      assert.equal(limitError?.nativeMin, nativeMin, String(error))
      assert.equal(limitError?.direction, quoteFor)
    }
  })

  it('#790082 quotes exactly the minimum from either amount field', async function () {
    const requests = [
      makeBtcToBtcxRequest('from', '18234'),
      makeBtcToBtcxRequest('to', '18180')
    ]
    for (const request of requests) {
      const quote = await fetchBridgelessQuote(request)
      assert.equal(quote.fromNativeAmount, '18234', request.quoteFor)
      assert.equal(quote.toNativeAmount, '18180', request.quoteFor)
    }
  })

  it('takes the limits from the chain that pays out', async function () {
    // BTC has the same limits on both chains, so the tests above cannot tell
    // which side the plugin reads. ETH has 6 decimals on Zano and 18 on
    // Ethereum, and its limits differ to match.
    const zanoEthToEth: EdgeSwapRequest = {
      fromWallet: makeZanoWallet(),
      fromTokenId: ZANO_ETH_TOKEN_ID,
      toWallet: makeFakeWallet(
        'ethereum',
        'ETH',
        ETH_ADDRESS,
        '1000000000000000000'
      ),
      toTokenId: null,
      nativeAmount: '767663',
      quoteFor: 'from'
    }
    const aboveError = await getQuoteError(fetchBridgelessQuote(zanoEthToEth))
    assert.equal(
      asMaybeSwapAboveLimitError(aboveError)?.nativeMax,
      '767662',
      String(aboveError)
    )

    const belowError = await getQuoteError(
      fetchBridgelessQuote({
        ...zanoEthToEth,
        nativeAmount: '49489999999',
        quoteFor: 'to'
      })
    )
    assert.equal(
      asMaybeSwapBelowLimitError(belowError)?.nativeMin,
      '49490000000',
      String(belowError)
    )
  })
})
