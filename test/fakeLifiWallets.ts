import {
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeToken,
  EdgeTransaction
} from 'edge-core-js/types'

// A public address, used only as the sender and receiver of quotes:
const OUR_ADDRESS = '0xd8da6bf26964af9d7eed9e03e53415d37aa96045'

export const ETH_USDC = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
export const ETH_ICP = '00f3c42833c3170159af4e92dbb451fb3f708917'
export const ETH_UNI = '1f9840a85d5af5bf1d1762f925bdaddc4201f984'
export const BASE_USDC = '833589fcd6edb6e08f4c7c32d4f71b54bda02913'
export const ARB_WETH = '82af49447d8a07e3bd95bd0d56f35241523fbab1'
export const ARB_USDC = 'af88d065e77c8cc2239327c5edb3a432268e5831'
export const ARB_USDT = 'fd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9'
export const BSC_USDT = '55d398326f99059ff775485246999027b3197955'

export interface WalletSpec {
  pluginId: string
  currencyCode: string
  chainDisplayName: string
  evmChainId?: number
  /** tokenId to [currencyCode, decimals] */
  tokens: { [tokenId: string]: [string, number] }
  hasTokenDetection?: boolean
  detectedTokenIds?: string[]
  enabledTokenIds?: string[]
  id?: string
}

export interface FakeWallet {
  wallet: EdgeCurrencyWallet
  signed: EdgeTransaction[]
}

export const ethereum: WalletSpec = {
  pluginId: 'ethereum',
  currencyCode: 'ETH',
  chainDisplayName: 'Ethereum',
  evmChainId: 1,
  tokens: { [ETH_USDC]: ['USDC', 6], [ETH_UNI]: ['UNI', 18] },
  hasTokenDetection: true
}
export const ethereumIcp: WalletSpec = {
  ...ethereum,
  tokens: { ...ethereum.tokens, [ETH_ICP]: ['ICP', 8] }
}
export const base: WalletSpec = {
  pluginId: 'base',
  currencyCode: 'ETH',
  chainDisplayName: 'Base',
  evmChainId: 8453,
  tokens: { [BASE_USDC]: ['USDC', 6] },
  hasTokenDetection: true
}
export const arbitrum: WalletSpec = {
  pluginId: 'arbitrum',
  currencyCode: 'ETH',
  chainDisplayName: 'Arbitrum One',
  evmChainId: 42161,
  tokens: {
    [ARB_WETH]: ['WETH', 18],
    [ARB_USDC]: ['USDC', 6],
    [ARB_USDT]: ['USDT', 6]
  },
  hasTokenDetection: true
}
// Edge lists neither HyperEVM USDC nor UETH:
export const hyperevm: WalletSpec = {
  pluginId: 'hyperevm',
  currencyCode: 'HYPE',
  chainDisplayName: 'HyperEVM',
  evmChainId: 999,
  tokens: {},
  hasTokenDetection: true
}

export const makeWallet = (
  spec: WalletSpec,
  balance: string = '0'
): FakeWallet => {
  const signed: EdgeTransaction[] = []
  const denomination = (code: string, decimals: number): unknown => ({
    name: code,
    multiplier: '1' + '0'.repeat(decimals)
  })
  const currencyInfo = {
    pluginId: spec.pluginId,
    currencyCode: spec.currencyCode,
    chainDisplayName: spec.chainDisplayName,
    evmChainId: spec.evmChainId,
    denominations: [denomination(spec.currencyCode, 18)],
    hasTokenDetection: spec.hasTokenDetection
  }
  const allTokens: { [tokenId: string]: unknown } = {}
  for (const [tokenId, [code, decimals]] of Object.entries(spec.tokens)) {
    allTokens[tokenId] = {
      currencyCode: code,
      displayName: code,
      denominations: [denomination(code, decimals)],
      networkLocation: {
        contractAddress: spec.pluginId === 'solana' ? tokenId : `0x${tokenId}`
      }
    }
  }

  // Names a token by its address as each engine does: case matters to Solana,
  // and an EVM chain refuses anything but a hex address.
  const getTokenId = async (token: EdgeToken): Promise<string> => {
    const address = String(token.networkLocation?.contractAddress)
    if (spec.pluginId === 'solana') return address
    if (!/^0x[0-9a-f]{40}$/i.test(address)) {
      throw new Error('ErrorInvalidContractAddress')
    }
    return address.toLowerCase().replace('0x', '')
  }

  const makeTx = (spendInfo: EdgeSpendInfo): EdgeTransaction =>
    (({
      networkFee: '1000000000000000',
      savedAction: spendInfo.savedAction,
      assetAction: spendInfo.assetAction,
      tokenId: spendInfo.tokenId,
      txid: '0x01'
    } as unknown) as EdgeTransaction)

  const wallet = ({
    id: spec.id ?? `${spec.pluginId}-wallet`,
    balanceMap: new Map([[null, balance]]),
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens, getTokenId },
    detectedTokenIds: spec.detectedTokenIds ?? [],
    enabledTokenIds: spec.enabledTokenIds ?? [],
    getAddresses: async () => [
      { addressType: 'publicAddress', publicAddress: OUR_ADDRESS }
    ],
    getMaxSpendable: async () => balance,
    makeSpend: async (spendInfo: EdgeSpendInfo) => makeTx(spendInfo),
    signTx: async (tx: EdgeTransaction) => {
      signed.push(tx)
      return tx
    },
    broadcastTx: async (tx: EdgeTransaction) => tx,
    saveTx: async () => {}
  } as unknown) as EdgeCurrencyWallet
  return { wallet, signed }
}
