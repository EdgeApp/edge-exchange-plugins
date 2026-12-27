import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeTransaction
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeTransferPlugin } from '../src/swap/transfer'

const makeWallet = (id: string): EdgeCurrencyWallet => {
  const currencyInfo = { pluginId: 'ethereum', currencyCode: 'ETH' }
  return ({
    id,
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens: {} },
    async getReceiveAddress() {
      return { publicAddress: `address-${id}` }
    },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      const { assetAction, savedAction, tokenId } = spendInfo
      return ({
        assetAction,
        networkFee: '1000',
        savedAction,
        tokenId,
        txid: ''
      } as unknown) as EdgeTransaction
    },
    async signTx(tx: EdgeTransaction): Promise<EdgeTransaction> {
      return tx
    },
    async broadcastTx(tx: EdgeTransaction): Promise<EdgeTransaction> {
      return { ...tx, txid: 'sent' }
    },
    async saveTx(): Promise<void> {
      throw new Error('disk full')
    }
  } as unknown) as EdgeCurrencyWallet
}

describe('transfer', function () {
  it('logs a sent transfer that could not be saved', async function () {
    const warnings: string[] = []
    const log = Object.assign(() => {}, {
      warn: (...args: unknown[]) => warnings.push(args.join(' ')),
      error: () => {}
    })
    const plugin = makeTransferPlugin(({
      log
    } as unknown) as EdgeCorePluginOptions)
    const quote = await plugin.fetchSwapQuote(
      {
        fromWallet: makeWallet('from'),
        toWallet: makeWallet('to'),
        fromTokenId: null,
        toTokenId: null,
        nativeAmount: '1000',
        quoteFor: 'from'
      },
      undefined,
      { infoPayload: {} }
    )

    const result = await quote.approve()
    assert.equal(result.transaction.txid, 'sent')
    assert.equal(warnings.length, 1)
    assert.include(warnings[0], 'disk full')
  })
})
