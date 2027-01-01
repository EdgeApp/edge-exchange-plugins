import { assert } from 'chai'
import { EdgeSpendInfo, EdgeSwapRequest } from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeTransferPlugin } from '../src/swap/transfer'
import {
  BTC_ADDRESS,
  makeFakeWallet,
  makeUsdcWallet,
  PAYOUT_ADDRESS,
  USDC_TOKEN_ID as USDC
} from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts
} from './recordedReplies'

const plugin = makeTransferPlugin(
  makeFakeOpts(
    makeFakeFetch(() => undefined),
    {}
  )
)

const makeRequest = (spendLog: EdgeSpendInfo[]): EdgeSwapRequest => {
  const opts = {
    balances: new Map([[null, '5000000']]),
    networkFee: '21000',
    spendLog
  }
  return {
    fromWallet: makeUsdcWallet(opts),
    fromTokenId: USDC,
    toWallet: makeUsdcWallet(opts, PAYOUT_ADDRESS),
    toTokenId: USDC,
    nativeAmount: '2500000',
    quoteFor: 'from'
  }
}

describe('transfer', function () {
  afterEach(assertNoUnexpectedRequests)

  it('sends the exact token amount to the other wallet', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await plugin.fetchSwapQuote(
      makeRequest(spendLog),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(quote.fromNativeAmount, '2500000')
    assert.equal(quote.toNativeAmount, '2500000')
    assert.equal(quote.networkFee.nativeAmount, '21000')
    assert.equal(spendLog.length, 1)
    assert.equal(spendLog[0].tokenId, USDC)
    assert.isUndefined(spendLog[0].memos)
    assert.deepEqual(spendLog[0].spendTargets, [
      { nativeAmount: '2500000', publicAddress: PAYOUT_ADDRESS }
    ])
  })

  it('sends the balance less the network fee for MAX', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await plugin.fetchSwapQuote(
      {
        ...makeRequest(spendLog),
        fromTokenId: null,
        toTokenId: null,
        nativeAmount: '0',
        quoteFor: 'max'
      },
      undefined,
      { infoPayload: {} }
    )
    assert.equal(quote.fromNativeAmount, '4979000')
    assert.equal(spendLog.length, 1)
    assert.isNull(spendLog[0].tokenId)
    assert.isUndefined(spendLog[0].memos)
    assert.deepEqual(spendLog[0].spendTargets, [
      { nativeAmount: '4979000', publicAddress: PAYOUT_ADDRESS }
    ])
  })

  it('refuses another chain and another asset', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const request = makeRequest(spendLog)
    const refused: EdgeSwapRequest[] = [
      { ...request, toTokenId: null },
      {
        ...request,
        fromTokenId: null,
        toWallet: makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000'),
        toTokenId: null
      }
    ]
    for (const bad of refused) {
      const error = await getQuoteError(
        plugin.fetchSwapQuote(bad, undefined, { infoPayload: {} })
      )
      assert.equal(error.name, 'SwapCurrencyError')
    }
    assert.deepEqual(spendLog, [])
  })
})
