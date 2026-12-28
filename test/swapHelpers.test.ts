import { assert } from 'chai'
import {
  EdgeCurrencyWallet,
  EdgeSwapQuote,
  EdgeTokenId,
  EdgeTransaction,
  InsufficientFundsError
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { EdgeSwapRequestPlugin } from '../src/swap/types'
import {
  getSwapNetworkFee,
  isRequestedDeposit,
  quoteFullBalance
} from '../src/util/swapHelpers'

const wallet = ({
  currencyInfo: { currencyCode: 'HYPE' },
  currencyConfig: {
    allTokens: {
      usdc: { currencyCode: 'USDC' }
    }
  }
} as unknown) as EdgeCurrencyWallet

const makeTx = (tx: Partial<EdgeTransaction>): EdgeTransaction =>
  (({ networkFee: '0', networkFees: [], ...tx } as unknown) as EdgeTransaction)

describe(`isRequestedDeposit`, function () {
  const makeWallet = (multiplier: string): EdgeCurrencyWallet => {
    const currencyInfo = {
      currencyCode: 'TEST',
      denominations: [{ name: 'TEST', multiplier }]
    }
    return ({
      currencyInfo,
      currencyConfig: { currencyInfo, allTokens: {} }
    } as unknown) as EdgeCurrencyWallet
  }

  it('accepts up to 0.1% less, but nothing more', function () {
    const wallet = makeWallet('100000000')
    const cases: Array<[string, boolean]> = [
      ['100000000', true],
      ['100000001', false],
      ['100100000', false],
      ['99900000', true],
      ['99899999', false],
      ['0', false]
    ]
    for (const [orderNativeAmount, expected] of cases) {
      assert.equal(
        isRequestedDeposit(wallet, null, orderNativeAmount, '100000000'),
        expected,
        orderNativeAmount
      )
    }
  })

  it('accepts more only by what rounding adds', function () {
    const wallet = makeWallet('1000000000000000000')
    const cases: Array<[string, string, boolean]> = [
      // Rounded up at the eighth decimal:
      ['10000010000000000', '10000005500000000', true],
      ['10000015499999999', '10000005500000000', true],
      ['10000015500000000', '10000005500000000', false],
      // An amount with more digits than a float holds:
      ['1234567890123456800000000000', '1234567890123456789000000000', true],
      ['1234567890125000000000000000', '1234567890123456789000000000', false]
    ]
    for (const [order, request, expected] of cases) {
      assert.equal(
        isRequestedDeposit(wallet, null, order, request),
        expected,
        order
      )
    }
  })
})

describe(`getSwapNetworkFee`, function () {
  it('totals parent currency fees', function () {
    const fee = getSwapNetworkFee(wallet, [
      makeTx({ networkFee: '5' }),
      makeTx({ networkFee: '100', parentNetworkFee: '7' })
    ])
    assert.deepEqual(fee, {
      currencyCode: 'HYPE',
      nativeAmount: '12',
      tokenId: null
    })
  })

  it('reports a fee charged in the sent token', function () {
    const fee = getSwapNetworkFee(wallet, [
      makeTx({
        networkFee: '100000000',
        networkFees: [{ nativeAmount: '100000000', tokenId: 'usdc' }]
      })
    ])
    assert.deepEqual(fee, {
      currencyCode: 'USDC',
      nativeAmount: '100000000',
      tokenId: 'usdc'
    })
  })

  it('reports a token fee when sending a different asset', function () {
    const fee = getSwapNetworkFee(wallet, [
      makeTx({
        networkFee: '0',
        networkFees: [{ nativeAmount: '100000000', tokenId: 'usdc' }]
      })
    ])
    assert.deepEqual(fee, {
      currencyCode: 'USDC',
      nativeAmount: '100000000',
      tokenId: 'usdc'
    })
  })

  it('counts only the parent currency when fee assets differ', function () {
    const fee = getSwapNetworkFee(wallet, [
      makeTx({
        networkFee: '3',
        networkFees: [{ nativeAmount: '3', tokenId: null }]
      }),
      makeTx({
        networkFee: '4',
        networkFees: [{ nativeAmount: '100000000', tokenId: 'usdc' }]
      })
    ])
    assert.deepEqual(fee, {
      currencyCode: 'HYPE',
      nativeAmount: '3',
      tokenId: null
    })
  })

  it('ignores empty fee entries', function () {
    const fee = getSwapNetworkFee(wallet, [
      makeTx({
        networkFee: '0',
        networkFees: [
          { nativeAmount: '0', tokenId: null },
          { nativeAmount: '100000000', tokenId: 'usdc' }
        ]
      })
    ])
    assert.deepEqual(fee, {
      currencyCode: 'USDC',
      nativeAmount: '100000000',
      tokenId: 'usdc'
    })
  })

  it('keeps the gas of a token send that also pays a token fee', function () {
    const fee = getSwapNetworkFee(wallet, [
      makeTx({
        networkFee: '100000000',
        networkFees: [
          { nativeAmount: '100000000', tokenId: 'usdc' },
          { nativeAmount: '5', tokenId: null }
        ],
        parentNetworkFee: '5'
      })
    ])
    assert.deepEqual(fee, {
      currencyCode: 'HYPE',
      nativeAmount: '5',
      tokenId: null
    })
  })

  it('leaves out a fee in a token the wallet does not know', function () {
    const warnings: string[] = []
    const realWarn = console.warn
    console.warn = (message: string) => {
      warnings.push(message)
    }
    try {
      const fee = getSwapNetworkFee(wallet, [
        makeTx({
          networkFee: '0',
          networkFees: [{ nativeAmount: '100000000', tokenId: 'unknown' }]
        })
      ])
      assert.deepEqual(fee, {
        currencyCode: 'HYPE',
        nativeAmount: '0',
        tokenId: null
      })
    } finally {
      console.warn = realWarn
    }
    assert.equal(warnings.length, 1)
    assert.include(warnings[0], '100000000 is in unknown token unknown')
  })

  it('tolerates transactions without networkFees', function () {
    const fee = getSwapNetworkFee(wallet, [
      ({ networkFee: '9' } as unknown) as EdgeTransaction
    ])
    assert.deepEqual(fee, {
      currencyCode: 'HYPE',
      nativeAmount: '9',
      tokenId: null
    })
  })
})

describe(`quoteFullBalance`, function () {
  /** Quotes a max swap of 100 USDC units, failing with each error in turn. */
  const quoteMax = async (
    ...errors: Error[]
  ): Promise<{ amounts: string[]; error: unknown }> => {
    const amounts: string[] = []
    const request = ({
      fromTokenId: 'usdc',
      fromWallet: {
        balanceMap: new Map<EdgeTokenId, string>([['usdc', '100']])
      },
      quoteFor: 'max'
    } as unknown) as EdgeSwapRequestPlugin
    const error = await quoteFullBalance(async request => {
      assert.equal(request.quoteFor, 'from')
      amounts.push(request.nativeAmount)
      const error = errors.shift()
      if (error != null) throw error
      return (undefined as unknown) as EdgeSwapQuote
    }, request).then(
      () => undefined,
      (error: unknown) => error
    )
    return { amounts, error }
  }

  it('quotes the whole balance', async function () {
    const { amounts, error } = await quoteMax()
    assert.deepEqual(amounts, ['100'])
    assert.isUndefined(error)
  })

  it('leaves room for a fee in the sent asset, once', async function () {
    const feeError = new InsufficientFundsError({
      tokenId: 'usdc',
      networkFee: '30'
    })
    const once = await quoteMax(feeError)
    assert.deepEqual(once.amounts, ['100', '70'])
    assert.isUndefined(once.error)

    const twice = await quoteMax(feeError, feeError)
    assert.deepEqual(twice.amounts, ['100', '70'])
    assert.equal(twice.error, feeError)
  })

  it('passes on errors that a lower amount cannot fix', async function () {
    const cases = [
      new Error('offline'),
      new InsufficientFundsError({ tokenId: 'usdc' }),
      new InsufficientFundsError({ tokenId: null, networkFee: '30' }),
      new InsufficientFundsError({ tokenId: 'usdc', networkFee: '100' })
    ]
    for (const failure of cases) {
      const { amounts, error } = await quoteMax(failure)
      assert.deepEqual(amounts, ['100'])
      assert.equal(error, failure)
    }
  })
})
