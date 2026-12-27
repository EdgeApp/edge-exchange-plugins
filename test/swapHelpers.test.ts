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
import { makeSwapPluginQuote, SwapOrder } from '../src/util/swapHelpers'

const BROADCAST_TXID = 'feedface'

// Unlike the engines that update the transaction they are given, this one
// returns a new object from each step:
const makeCopyingWallet = (
  savedTxids: string[],
  failSaves: boolean
): EdgeCurrencyWallet =>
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
      if (failSaves) throw new Error('disk full')
    },
    async saveTxAction(opts: { txid: string }): Promise<void> {
      savedTxids.push(opts.txid)
      if (failSaves) throw new Error('disk full')
    }
  } as unknown) as EdgeCurrencyWallet)

interface ApproveOpts {
  failSaves?: boolean
  isDex: boolean
  orderId?: string
  savedTxids?: string[]
  tokenId?: EdgeTokenId
  /** Warnings in the plugin's own log land here */
  warnings?: string[]
}

const approveWith = async (opts: ApproveOpts): Promise<string | undefined> => {
  const {
    failSaves = false,
    isDex,
    orderId,
    savedTxids = [],
    tokenId = null,
    warnings = []
  } = opts
  const wallet = makeCopyingWallet(savedTxids, failSaves)
  const swapInfo: EdgeSwapInfo = {
    pluginId: 'fake',
    displayName: 'Fake',
    isDex,
    supportEmail: 'support@example.com'
  }
  const asset = { pluginId: 'ethereum', tokenId: null, nativeAmount: '1' }
  const log = Object.assign(() => {}, {
    breadcrumb: () => {},
    crash: () => {},
    error: () => {},
    warn: (...args: unknown[]) => {
      warnings.push(args.join(' '))
    }
  })
  const order: SwapOrder = {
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
  }
  const quote = await makeSwapPluginQuote(order, log)
  return (await quote.approve()).orderId
}

describe('makeSwapPluginQuote saved transaction', function () {
  it('saves the swap and its fee under the broadcast id', async function () {
    const savedTxids: string[] = []
    await approveWith({ isDex: true, savedTxids, tokenId: 'usdc' })
    assert.deepEqual(savedTxids, [BROADCAST_TXID, BROADCAST_TXID])
  })

  it('reports a sent swap when saving it fails', async function () {
    const savedTxids: string[] = []
    const warnings: string[] = []
    const orderId = await approveWith({
      failSaves: true,
      isDex: true,
      savedTxids,
      tokenId: 'usdc',
      warnings
    })
    assert.equal(orderId, BROADCAST_TXID)
    assert.lengthOf(savedTxids, 2)
    assert.lengthOf(warnings, 2)
    assert.equal(warnings[0], 'fake could not save feedface: Error: disk full')
  })
})

describe('makeSwapPluginQuote order id', function () {
  it('uses the broadcast transaction id for a DEX swap', async function () {
    assert.equal(await approveWith({ isDex: true }), BROADCAST_TXID)
  })

  it('keeps the order id the provider returned', async function () {
    assert.equal(
      await approveWith({ isDex: true, orderId: 'order-1' }),
      'order-1'
    )
  })

  it('has no order id for other swaps that returned none', async function () {
    assert.equal(await approveWith({ isDex: false }), undefined)
  })
})
