import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeSwapResult,
  EdgeTransaction,
  EdgeTxActionSwap
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeRangoPlugin } from '../src/swap/defi/rango'
import rangoTronSwaps from './rangoTronSwaps.json'

const REQUEST_ID = '1a2b3c4d-0000-4000-8000-abcdefabcdef'
const BROADCAST_TXID = '0xfeedface'
const MAX_SPENDABLE = '700'
const TO_ADDRESS = '0x2222222222222222222222222222222222222222'

interface FakeWalletOpts {
  address: string
  balance?: string
  currencyCode: string
  pluginId: string
}

const makeFakeWallet = (opts: FakeWalletOpts): EdgeCurrencyWallet => {
  const { address, balance = '0', currencyCode, pluginId } = opts
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier: '1000000000000000000' }]
  }
  return ({
    id: `${pluginId}-wallet`,
    balanceMap: new Map([[null, balance]]),
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens: {} },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: address }]
    },
    async getMaxSpendable(): Promise<string> {
      return MAX_SPENDABLE
    },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      return ({
        networkFee: '1000',
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId,
        txid: ''
      } as unknown) as EdgeTransaction
    },
    otherMethods: {
      // The Sui and Cosmos engines build the transaction, and the swap helper
      // adds the saved action
      async makeTx(): Promise<EdgeTransaction> {
        return ({ networkFee: '1000', txid: '' } as unknown) as EdgeTransaction
      }
    },
    async signTx(tx: EdgeTransaction): Promise<EdgeTransaction> {
      return tx
    },
    async broadcastTx(tx: EdgeTransaction): Promise<EdgeTransaction> {
      tx.txid = BROADCAST_TXID
      return tx
    },
    async saveTx(): Promise<void> {},
    async saveTxAction(): Promise<void> {}
  } as unknown) as EdgeCurrencyWallet
}

const ethToken = { blockchain: 'ETH', address: null, symbol: 'ETH' }
const polToken = { blockchain: 'POLYGON', address: null, symbol: 'POL' }
const swapper = { id: 'Across', title: 'Across' }

const EVM_TX = {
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

interface FakeSwap {
  balance?: string
  fromCurrencyCode?: string
  fromPluginId?: string
  nativeAmount?: string
  quoteFor?: 'from' | 'max'
  /** The order id fields of the swap reply */
  ids?: { [field: string]: string | undefined }
  /** Limits on the route */
  amountRestriction?: object
  tx?: object
}

const makePluginOpts = (fake: FakeSwap): EdgeCorePluginOptions => {
  const { amountRestriction, ids = {}, tx = EVM_TX } = fake
  const swapReply = {
    ...ids,
    resultType: 'OK',
    error: null,
    route: {
      from: ethToken,
      to: polToken,
      amountRestriction,
      outputAmount: '5000000000000000000',
      outputAmountMin: '4900000000000000000',
      outputAmountUsd: 1,
      swapper,
      path: [
        { from: ethToken, to: polToken, swapper, expectedOutput: '5000000' }
      ],
      fee: [],
      feeUsd: 0,
      estimatedTimeInSeconds: 60
    },
    tx
  }
  const log = Object.assign(() => {}, { warn: () => {}, error: () => {} })
  return ({
    initOptions: { rangoApiKey: 'key' },
    log,
    io: {
      fetch: async (uri: string) => {
        const isSwap = uri.includes('basic/swap')
        return {
          ok: isSwap,
          status: isSwap ? 200 : 404,
          json: async () => swapReply,
          text: async () => JSON.stringify(swapReply)
        }
      }
    }
  } as unknown) as EdgeCorePluginOptions
}

const fetchQuote = async (fake: FakeSwap): Promise<EdgeSwapQuote> => {
  const {
    balance,
    fromCurrencyCode = 'ETH',
    fromPluginId = 'ethereum',
    nativeAmount = '1000000000000000',
    quoteFor = 'from'
  } = fake
  const request: EdgeSwapRequest = {
    fromWallet: makeFakeWallet({
      balance,
      pluginId: fromPluginId,
      currencyCode: fromCurrencyCode,
      address: '0x1111111111111111111111111111111111111111'
    }),
    toWallet: makeFakeWallet({
      pluginId: 'polygon',
      currencyCode: 'POL',
      address: TO_ADDRESS
    }),
    fromTokenId: null,
    toTokenId: null,
    nativeAmount,
    quoteFor
  }
  return await makeRangoPlugin(makePluginOpts(fake)).fetchSwapQuote(
    request,
    undefined,
    { infoPayload: {} }
  )
}

const approveSwap = async (fake: FakeSwap): Promise<EdgeSwapResult> => {
  const quote = await fetchQuote(fake)
  return await quote.approve()
}

const swapsByType: { [type: string]: FakeSwap } = {
  COSMOS: {
    fromPluginId: 'cosmoshub',
    fromCurrencyCode: 'ATOM',
    tx: { type: 'COSMOS', data: {} }
  },
  EVM: {},
  SOLANA: {
    fromPluginId: 'solana',
    fromCurrencyCode: 'SOL',
    tx: { type: 'SOLANA', serializedMessage: [1, 2, 3] }
  },
  SUI: {
    fromPluginId: 'sui',
    fromCurrencyCode: 'SUI',
    tx: { type: 'SUI', unsignedPtbBase64: 'AAAA' }
  },
  TRON: {
    fromPluginId: 'tron',
    fromCurrencyCode: 'TRX',
    nativeAmount: rangoTronSwaps.trxToUsdt.amount,
    tx: rangoTronSwaps.trxToUsdt.tx
  }
}

describe('rango order id', function () {
  for (const type of Object.keys(swapsByType)) {
    it(`reports the request id for ${type} swaps`, async function () {
      const result = await approveSwap({
        ...swapsByType[type],
        ids: { requestId: REQUEST_ID }
      })
      const savedAction = result.transaction.savedAction as EdgeTxActionSwap
      assert.equal(result.orderId, REQUEST_ID)
      assert.equal(savedAction.orderId, REQUEST_ID)
      assert.equal(
        savedAction.orderUri,
        `https://explorer.rango.exchange/search?query=${REQUEST_ID}`
      )
    })
  }

  it('uses the other id fields in order without a request id', async function () {
    const fields = ['id', 'uuid', 'transactionId']
    while (fields.length > 0) {
      const ids: { [field: string]: string } = { requestId: '' }
      for (const field of fields) ids[field] = `${field}-1`
      const result = await approveSwap({ ids })
      assert.equal(result.orderId, `${fields[0]}-1`)
      fields.shift()
    }
  })

  it('quotes a route limited on one side', async function () {
    const result = await approveSwap({
      ids: { requestId: REQUEST_ID },
      amountRestriction: { min: '1', max: null, type: 'INCLUSIVE' }
    })
    assert.equal(result.orderId, REQUEST_ID)
  })

  it('falls back to the transaction hash without a request id', async function () {
    for (const requestId of [undefined, '']) {
      const result = await approveSwap({ ids: { requestId } })
      const savedAction = result.transaction.savedAction as EdgeTxActionSwap
      assert.equal(result.orderId, BROADCAST_TXID)
      assert.equal(
        savedAction.orderUri,
        `https://explorer.rango.exchange/search?query=${TO_ADDRESS}`
      )
    }
  })
})

describe('rango max swap of a native asset', function () {
  const cosmosWithFee = {
    type: 'COSMOS',
    data: { fee: { amount: [{ denom: 'uatom', amount: '40' }] } }
  }
  const cases = [
    {
      name: 'leaves room for the fee in the transaction',
      fake: { ...swapsByType.COSMOS, tx: cosmosWithFee },
      expected: '960'
    },
    {
      name: 'uses the balance when the transaction has no fee',
      fake: swapsByType.COSMOS,
      expected: '1000'
    },
    {
      name: 'uses the balance when the transaction is not JSON',
      fake: swapsByType.SUI,
      expected: '1000'
    },
    {
      name: 'asks the wallet when the swap is a plain spend',
      fake: swapsByType.EVM,
      expected: MAX_SPENDABLE
    }
  ]
  for (const { name, fake, expected } of cases) {
    it(name, async function () {
      const quote = await fetchQuote({
        ...fake,
        balance: '1000',
        quoteFor: 'max'
      })
      assert.equal(quote.fromNativeAmount, expected)
    })
  }
})
