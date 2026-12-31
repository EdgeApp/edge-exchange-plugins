import { add, sub } from 'biggystring'
import {
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapRequest,
  EdgeToken,
  EdgeTokenId,
  EdgeTokenMap,
  EdgeTransaction
} from 'edge-core-js/types'

import { MakeTxParams } from '../src/swap/types'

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

interface FakeWalletOpts {
  balances?: Map<EdgeTokenId, string>
  /** Receives the argument of every `makeTx` call. */
  makeTxLog?: MakeTxParams[]
  /** The fee of every transaction the wallet makes, '0' by default. */
  networkFee?: string
  /** Receives the argument of every `makeSpend` call. */
  spendLog?: EdgeSpendInfo[]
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
  const {
    balances = new Map(),
    makeTxLog = [],
    networkFee = '0',
    spendLog = [],
    tokens = {}
  } = opts
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier }]
  }
  return ({
    // Two wallets on one chain are different wallets:
    id: `${pluginId}-${address}`,
    balanceMap: balances,
    currencyInfo,
    currencyConfig: {
      // `SwapCurrencyError` reads the pluginId through here.
      currencyInfo,
      allTokens: tokens,
      // An engine returns an id for any well-formed contract, listed or not.
      // An EVM engine drops the `0x`. Engines also reject malformed contracts,
      // which this fake does not check.
      async getTokenId(token: EdgeToken): Promise<string> {
        const contractAddress = token.networkLocation?.contractAddress
        if (contractAddress == null) {
          throw new Error('ErrorInvalidContractAddress')
        }
        return contractAddress.toLowerCase().replace(/^0x/, '')
      }
    },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: address }]
    },
    async getReceiveAddress() {
      return { publicAddress: address }
    },
    async getMaxSpendable(spendInfo: EdgeSpendInfo): Promise<string> {
      const balance = balances.get(spendInfo.tokenId) ?? '0'
      return spendInfo.tokenId == null ? sub(balance, networkFee) : balance
    },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      spendLog.push(spendInfo)
      return ({
        networkFee,
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId
      } as unknown) as EdgeTransaction
    },
    // There is no `getMaxTx`, because the Zano engine has none: a Zano MAX then
    // swaps the whole balance. The Solana, TON and Cosmos engines do have it, so
    // a test of one of those needs it as an option here.
    otherMethods: {
      async makeTx(params: MakeTxParams): Promise<EdgeTransaction> {
        makeTxLog.push(params)
        return ({ networkFee } as unknown) as EdgeTransaction
      }
    }
  } as unknown) as EdgeCurrencyWallet
}

/**
 * A BTC to ETH swap request: 0.01 BTC for a `from` quote, or 0.2 ETH for a
 * `to` quote. `fromWalletOpts` are the BTC wallet's options.
 */
export const makeBtcToEthRequest = (
  quoteFor: 'from' | 'to',
  fromWalletOpts?: FakeWalletOpts
): EdgeSwapRequest => ({
  fromWallet: makeFakeWallet(
    'bitcoin',
    'BTC',
    BTC_ADDRESS,
    '100000000',
    fromWalletOpts
  ),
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

/** A second wallet's address, to tell a payout from a refund. */
export const PAYOUT_ADDRESS = '0x1b2c3D4E5f60718293A4B5C6D7e8F90123456789'

/** USDC on Ethereum, a token with 6 decimals. */
export const USDC_TOKEN_ID = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'

/** An EVM wallet that lists USDC. */
export const makeUsdcWallet = (
  opts: Omit<FakeWalletOpts, 'tokens'> = {},
  address: string = ETH_ADDRESS,
  pluginId: string = 'ethereum',
  currencyCode: string = 'ETH'
): EdgeCurrencyWallet =>
  makeFakeWallet(pluginId, currencyCode, address, '1000000000000000000', {
    ...opts,
    tokens: {
      [USDC_TOKEN_ID]: makeFakeToken('USDC', `0x${USDC_TOKEN_ID}`, '1000000')
    }
  })

/** Where a partner takes the deposit of `makeUsdcToBtcRequest`. */
export const TOKEN_DEPOSIT_ADDRESS =
  '0x5555555555555555555555555555555555555555'

/**
 * A USDC to BTC swap request: 250 USDC for a `from` quote, or 0.005 BTC for a
 * `to` quote. `fromWalletOpts` are the Ethereum wallet's options.
 */
export const makeUsdcToBtcRequest = (
  quoteFor: 'from' | 'to',
  fromWalletOpts?: Omit<FakeWalletOpts, 'tokens'>
): EdgeSwapRequest => ({
  fromWallet: makeUsdcWallet(fromWalletOpts),
  fromTokenId: USDC_TOKEN_ID,
  toWallet: makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000'),
  toTokenId: null,
  nativeAmount: quoteFor === 'from' ? '250000000' : '500000',
  quoteFor
})

/** A swap of 0.01 BTC to USDC, whose payout has 6 decimals. */
export const makeBtcToUsdcRequest = (
  fromWalletOpts?: FakeWalletOpts
): EdgeSwapRequest => ({
  ...makeBtcToEthRequest('from', fromWalletOpts),
  toWallet: makeUsdcWallet(),
  toTokenId: USDC_TOKEN_ID
})

export const ZCASH_TRANSPARENT_ADDRESS = 't1testtransparentaddress00000000000'

/** A Zcash wallet, which lists its unified address first. */
export const makeZcashWallet = (opts?: FakeWalletOpts): EdgeCurrencyWallet => ({
  ...makeFakeWallet('zcash', 'ZEC', 'u1testunifiedaddress', '100000000', opts),
  async getAddresses() {
    return [
      { addressType: 'unifiedAddress', publicAddress: 'u1testunifiedaddress' },
      {
        addressType: 'transparentAddress',
        publicAddress: ZCASH_TRANSPARENT_ADDRESS
      }
    ]
  }
})

/** Where a partner takes the deposit of `makeXrpToEthRequest`. */
export const XRP_DEPOSIT_ADDRESS = 'rPartnerDepositAddress000000000000'

/** A swap of 2.5 XRP to ETH, whose deposit can need a tag. */
export const makeXrpToEthRequest = (
  fromWalletOpts?: FakeWalletOpts
): EdgeSwapRequest => ({
  ...makeBtcToEthRequest('from'),
  fromWallet: makeFakeWallet(
    'ripple',
    'XRP',
    'rTestRefundAddress0000000000000000',
    '1000000',
    fromWalletOpts
  ),
  nativeAmount: '2500000'
})

/** The network fee of `makeMaxBtcToEthRequest`. */
const MAX_REQUEST_FEE = '1700'

/**
 * A MAX swap of BTC to ETH. The balance is `spendable`, 0.01 BTC by default,
 * plus the network fee.
 */
export const makeMaxBtcToEthRequest = (
  spendLog?: EdgeSpendInfo[],
  spendable: string = '1000000'
): EdgeSwapRequest => ({
  ...makeBtcToEthRequest('from', {
    balances: new Map([[null, add(spendable, MAX_REQUEST_FEE)]]),
    networkFee: MAX_REQUEST_FEE,
    spendLog
  }),
  nativeAmount: '0',
  quoteFor: 'max'
})
