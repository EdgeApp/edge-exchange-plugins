import { assert } from 'chai'
import {
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeTokenId,
  EdgeTransaction
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { EdgeSwapRequestPlugin } from '../src/swap/types'
import { makeSwapPluginQuote } from '../src/util/swapHelpers'

const BROADCAST_TXID = 'feedface'

// Unlike the engines that update the transaction they are given, this one
// returns a new object from each step:
const makeCopyingWallet = (savedTxids: string[]): EdgeCurrencyWallet =>
  (({
    id: 'wallet',
    currencyInfo: { pluginId: 'ethereum', currencyCode: 'ETH' },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      return ({
        networkFee: '1',
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId,
        parentNetworkFee: '1',
        txid: ''
      } as unknown) as EdgeTransaction
    },
    signTx: async (tx: EdgeTransaction) => ({ ...tx }),
    broadcastTx: async (tx: EdgeTransaction) => ({
      ...tx,
      txid: BROADCAST_TXID
    }),
    async saveTx(tx: EdgeTransaction): Promise<void> {
      savedTxids.push(tx.txid)
    },
    async saveTxAction(opts: { txid: string }): Promise<void> {
      savedTxids.push(opts.txid)
    }
  } as unknown) as EdgeCurrencyWallet)

interface ApproveOpts {
  isDex: boolean
  orderId?: string
  savedTxids?: string[]
  tokenId?: EdgeTokenId
}

const approveWith = async (opts: ApproveOpts): Promise<string | undefined> => {
  const { isDex, orderId, savedTxids = [], tokenId = null } = opts
  const wallet = makeCopyingWallet(savedTxids)
  const swapInfo: EdgeSwapInfo = {
    pluginId: 'fake',
    displayName: 'Fake',
    isDex,
    supportEmail: 'support@example.com'
  }
  const asset = { pluginId: 'ethereum', tokenId: null, nativeAmount: '1' }
  const quote = await makeSwapPluginQuote({
    fromNativeAmount: '1',
    request: ({
      fromWallet: wallet,
      toWallet: wallet,
      fromTokenId: tokenId,
      toTokenId: tokenId,
      nativeAmount: '1',
      quoteFor: 'from'
    } as unknown) as EdgeSwapRequestPlugin,
    swapInfo,
    spendInfo: {
      tokenId,
      spendTargets: [],
      assetAction: { assetActionType: 'swap' },
      savedAction: {
        actionType: 'swap',
        swapInfo,
        orderId,
        fromAsset: asset,
        toAsset: asset,
        payoutAddress: '0x1',
        payoutWalletId: 'wallet'
      }
    }
  })
  return (await quote.approve()).orderId
}

describe('makeSwapPluginQuote saved transaction', function () {
  it('saves the swap and its fee under the broadcast id', async function () {
    const savedTxids: string[] = []
    await approveWith({ isDex: true, savedTxids, tokenId: 'usdc' })
    assert.deepEqual(savedTxids, [BROADCAST_TXID, BROADCAST_TXID])
  })
})
