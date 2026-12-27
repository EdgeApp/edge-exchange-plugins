import { assert } from 'chai'
import {
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeTokenId
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { EdgeSwapRequestPlugin } from '../src/swap/types'
import { getMaxSwappable } from '../src/util/swapHelpers'

const OWN_ADDRESS = '0x742d35Cc6634C0532925a3b844Bc454e4438f44e'
const DEPOSIT_ADDRESS = '0x1111111111111111111111111111111111111111'
const TOKEN_ID = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'

const swapInfo: EdgeSwapInfo = {
  pluginId: 'test',
  displayName: 'Test',
  supportEmail: 'support@example.com'
}

/** Runs a max swap paying `target` and returns the address the engine prices. */
const getPricedAddress = async (
  pluginId: string,
  fromTokenId: EdgeTokenId,
  target: string
): Promise<string | undefined> => {
  let priced: string | undefined
  const fromWallet = ({
    balanceMap: new Map([[fromTokenId, '1000']]),
    currencyInfo: { pluginId, currencyCode: 'ETH' },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: OWN_ADDRESS }]
    },
    async getMaxSpendable(spendInfo: EdgeSpendInfo) {
      priced = spendInfo.spendTargets[0].publicAddress
      return '900'
    }
  } as unknown) as EdgeCurrencyWallet

  const request = ({
    fromWallet,
    fromTokenId,
    fromCurrencyCode: 'ETH',
    quoteFor: 'max'
  } as unknown) as EdgeSwapRequestPlugin
  const out = await getMaxSwappable(
    async request => ({
      request,
      swapInfo,
      fromNativeAmount: request.nativeAmount,
      spendInfo: {
        tokenId: fromTokenId,
        spendTargets: [
          { nativeAmount: request.nativeAmount, publicAddress: target }
        ]
      }
    }),
    request
  )
  assert.equal(out.nativeAmount, '900')
  return priced
}

describe('getMaxSwappable', function () {
  for (const pluginId of ['ethereum', 'sepolia']) {
    it(`prices a new account for a native ${pluginId} probe`, async function () {
      for (const target of [OWN_ADDRESS, OWN_ADDRESS.toLowerCase()]) {
        const priced = await getPricedAddress(pluginId, null, target)
        assert.match(priced ?? '', /^0x[0-9a-f]{40}$/)
        assert.notEqual(priced, OWN_ADDRESS.toLowerCase())
      }
    })
  }

  it('keeps a real deposit address', async function () {
    const priced = await getPricedAddress('ethereum', null, DEPOSIT_ADDRESS)
    assert.equal(priced, DEPOSIT_ADDRESS)
  })

  it('keeps the own address where a new account costs nothing extra', async function () {
    assert.equal(
      await getPricedAddress('ethereum', TOKEN_ID, OWN_ADDRESS),
      OWN_ADDRESS
    )
    assert.equal(
      await getPricedAddress('polygon', null, OWN_ADDRESS),
      OWN_ADDRESS
    )
  })
})
