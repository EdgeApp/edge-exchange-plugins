import { sub } from 'biggystring'
import {
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapRequest,
  EdgeToken,
  EdgeTokenId,
  EdgeTokenMap,
  EdgeTransaction
} from 'edge-core-js/types'

export const BTC_ADDRESS = 'bc1qtestrefundaddress0000000000000000000000'
export const ETH_ADDRESS = '0x9A5c4A9F9E6f3fC7f8E1B8B0C9d5e6A7B8C9d0E1'

interface FakeWalletOpts {
  balances?: Map<EdgeTokenId, string>
  /** The fee of every transaction the wallet makes, '0' by default. */
  networkFee?: string
  tokens?: EdgeTokenMap
}

/**
 * A wallet with one denomination and one address, enough for a swap plugin to
 * quote. `makeSpend` returns the spend's actions as the transaction, while
 * `makeTx` leaves them out for the plugin to fill in.
 */
export const makeFakeWallet = (
  pluginId: string,
  currencyCode: string,
  address: string,
  multiplier: string,
  opts: FakeWalletOpts = {}
): EdgeCurrencyWallet => {
  const { balances = new Map(), networkFee = '0', tokens = {} } = opts
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier }]
  }
  return ({
    id: `${pluginId}-wallet`,
    balanceMap: balances,
    currencyInfo,
    currencyConfig: {
      // `SwapCurrencyError` reads the pluginId through here.
      currencyInfo,
      allTokens: tokens,
      // Rejects an unknown contract, as an engine does.
      async getTokenId(token: EdgeToken): Promise<string> {
        const contractAddress = token.networkLocation?.contractAddress
        const tokenId = Object.keys(tokens).find(
          id => tokens[id].networkLocation?.contractAddress === contractAddress
        )
        if (tokenId == null) throw new Error('ErrorInvalidContractAddress')
        return tokenId
      }
    },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: address }]
    },
    async getMaxSpendable(spendInfo: EdgeSpendInfo): Promise<string> {
      const balance = balances.get(spendInfo.tokenId) ?? '0'
      return spendInfo.tokenId == null ? sub(balance, networkFee) : balance
    },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      return ({
        networkFee,
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId
      } as unknown) as EdgeTransaction
    },
    otherMethods: {
      async makeTx(): Promise<EdgeTransaction> {
        return ({ networkFee } as unknown) as EdgeTransaction
      }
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
