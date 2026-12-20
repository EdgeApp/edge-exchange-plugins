import {
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapRequest,
  EdgeToken,
  EdgeTokenMap,
  EdgeTransaction
} from 'edge-core-js/types'

export const BTC_ADDRESS = 'bc1qtestrefundaddress0000000000000000000000'
export const ETH_ADDRESS = '0x9A5c4A9F9E6f3fC7f8E1B8B0C9d5e6A7B8C9d0E1'

export const makeFakeToken = (
  currencyCode: string,
  contractAddress: string,
  multiplier: string
): EdgeToken => ({
  currencyCode,
  displayName: currencyCode,
  denominations: [{ name: currencyCode, multiplier }],
  networkLocation: { contractAddress }
})

/**
 * A wallet with one denomination and one address, enough for a swap plugin
 * to quote. `makeSpend` returns the spend's actions as the transaction, and
 * adds the spend to `spendLog`.
 */
export const makeFakeWallet = (
  pluginId: string,
  currencyCode: string,
  address: string,
  multiplier: string,
  allTokens: EdgeTokenMap = {},
  spendLog: EdgeSpendInfo[] = []
): EdgeCurrencyWallet => {
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier }]
  }
  return ({
    id: `${pluginId}-wallet`,
    currencyInfo,
    currencyConfig: {
      // `SwapCurrencyError` reads the pluginId through here.
      currencyInfo,
      allTokens
    },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: address }]
    },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      spendLog.push(spendInfo)
      return ({
        networkFee: '0',
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId
      } as unknown) as EdgeTransaction
    }
  } as unknown) as EdgeCurrencyWallet
}

/**
 * A BTC to ETH swap request: 0.01 BTC for a `from` quote, or 0.2 ETH for a
 * `to` quote.
 */
export const makeBtcToEthRequest = (
  quoteFor: 'from' | 'to'
): EdgeSwapRequest => ({
  fromWallet: makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000'),
  fromTokenId: null,
  toWallet: makeFakeWallet(
    'ethereum',
    'ETH',
    ETH_ADDRESS,
    '1000000000000000000'
  ),
  toTokenId: null,
  nativeAmount: quoteFor === 'from' ? '1000000' : '200000000000000000',
  quoteFor
})
