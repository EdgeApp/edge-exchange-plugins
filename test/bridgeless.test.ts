import { assert } from 'chai'
import {
  asMaybeSwapCurrencyError,
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapRequest,
  EdgeToken,
  EdgeTransaction,
  EdgeTxActionSwap
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeBridgelessPlugin } from '../src/swap/defi/bridgeless'

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'
// Zano's tokenId for Bridgeless-wrapped BTC
const ZANO_BTC =
  '040a180aca4194a158c17945dd115db42086f6f074c1f77838621a4927fffa91'
const REP_TOKEN_ID = '1985365e9f78359a9b6ad760e32412f4a445e862'
const BRIDGE_ADDRESS = '1E3TeJbW5iy6b2YLF427Za4HTaYQ3yFSUK'
const ZANO_ADDRESS =
  'ZxD22fFMb1qGdbyGKxVcEh8CqTRCPPEmpAuFa18GfJygRUN9jVbfJrm1JDn8VYDgCPHfAC5YNSp286Yswm999xff1rCfTgsse'
// Bitcoin engines report txids without a 0x prefix
const BROADCAST_TXID =
  '4b2554647d23fe9e204107174d7a99a4a4de8ecbaa3cf2954483926e04e8c5af'

interface FakeWalletOpts {
  pluginId: string
  currencyCode: string
  address: string
  tokens?: { [tokenId: string]: string }
}

const makeFakeWallet = (opts: FakeWalletOpts): EdgeCurrencyWallet => {
  const { address, currencyCode, pluginId, tokens = {} } = opts
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier: '100000000' }]
  }
  const allTokens: { [tokenId: string]: EdgeToken } = {}
  for (const tokenId of Object.keys(tokens)) {
    allTokens[tokenId] = {
      currencyCode: tokens[tokenId],
      displayName: tokens[tokenId],
      denominations: [{ name: tokens[tokenId], multiplier: '100000000' }],
      networkLocation: { contractAddress: tokenId }
    }
  }

  return ({
    id: `${pluginId}-wallet`,
    balanceMap: new Map(),
    currencyInfo,
    currencyConfig: {
      currencyInfo,
      allTokens,
      async getTokenId(token: EdgeToken) {
        return token.networkLocation?.contractAddress
      }
    },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: address }]
    },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      return ({
        networkFee: '1000',
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId
      } as unknown) as EdgeTransaction
    },
    async signTx(tx: EdgeTransaction): Promise<EdgeTransaction> {
      return tx
    },
    async broadcastTx(tx: EdgeTransaction): Promise<EdgeTransaction> {
      // Engines fill in the txid when they broadcast
      tx.txid = BROADCAST_TXID
      return tx
    },
    async saveTx(): Promise<void> {},
    async saveTxAction(): Promise<void> {}
  } as unknown) as EdgeCurrencyWallet
}

const tokenInfo = (
  address: string,
  chainId: string
): { [key: string]: unknown } => ({
  address,
  decimals: '8',
  chain_id: chainId,
  token_id: '1',
  commission_rate: '0.003',
  min_withdrawal_amount: '1000',
  is_wrapped: chainId === '2'
})

const makeFakeResponse = (body: unknown): unknown => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => JSON.stringify(body)
})

const listedTokens = [
  {
    id: '1',
    info: [tokenInfo(ZERO_ADDRESS, '0'), tokenInfo(ZANO_BTC, '2')]
  }
]

const makePluginOpts = (
  submitterLog: unknown[],
  tokens: unknown[] = listedTokens
): EdgeCorePluginOptions =>
  (({
    initOptions: { referralId: 2 },
    io: {
      fetch: async (uri: string, opts?: { body?: string }) => {
        if (uri.includes('/api/bridgeless')) {
          submitterLog.push(JSON.parse(opts?.body ?? '{}'))
          return makeFakeResponse({})
        }
        if (uri.includes('/chains/')) {
          return makeFakeResponse({
            chain: {
              id: '0',
              type: 'BITCOIN',
              bridge_address: BRIDGE_ADDRESS,
              operator: 'operator',
              confirmations: 6,
              name: 'Bitcoin'
            }
          })
        }
        return makeFakeResponse({
          tokens,
          pagination: { next_key: null, total: '1' }
        })
      }
    }
  } as unknown) as EdgeCorePluginOptions)

const makeRequest = (): EdgeSwapRequest => {
  return {
    fromWallet: makeFakeWallet({
      pluginId: 'bitcoin',
      currencyCode: 'BTC',
      address: 'bc1qexample'
    }),
    toWallet: makeFakeWallet({
      pluginId: 'zano',
      currencyCode: 'ZANO',
      address: ZANO_ADDRESS,
      tokens: { [ZANO_BTC]: 'BTCx' }
    }),
    fromTokenId: null,
    toTokenId: ZANO_BTC,
    nativeAmount: '7000000',
    quoteFor: 'from'
  }
}

describe('bridgeless approve', function () {
  it('returns the resolved order id instead of the quote placeholder', async function () {
    const submitterLog: unknown[] = []
    const quote = await makeBridgelessPlugin(
      makePluginOpts(submitterLog)
    ).fetchSwapQuote(makeRequest(), undefined, { infoPayload: {} })
    const result = await quote.approve()

    const orderId = `0/0x${BROADCAST_TXID}/0`
    assert.equal(result.orderId, orderId)
    const savedAction = result.transaction.savedAction as EdgeTxActionSwap
    assert.equal(savedAction.orderId, orderId)
    assert.deepEqual(submitterLog, [
      { chainId: '0', txHash: BROADCAST_TXID, txNonce: '0' }
    ])
  })
})

describe('bridgeless quote', function () {
  it('rejects a chain the bridge does not offer', async function () {
    const request = {
      ...makeRequest(),
      fromWallet: makeFakeWallet({
        pluginId: 'base',
        currencyCode: 'ETH',
        address: '0x1111111111111111111111111111111111111111'
      })
    }
    const error = await makeBridgelessPlugin(makePluginOpts([]))
      .fetchSwapQuote(request, undefined, { infoPayload: {} })
      .then(
        () => undefined,
        (error: unknown) => error
      )
    assert.exists(asMaybeSwapCurrencyError(error))
  })

  it('does not blame the pair for an empty token list', async function () {
    const error = await makeBridgelessPlugin(makePluginOpts([], []))
      .fetchSwapQuote(makeRequest(), undefined, { infoPayload: {} })
      .then(
        () => undefined,
        (error: unknown) => error
      )
    assert.equal(
      String(error),
      'Error: Bridgeless returned an empty token list'
    )
  })

  it('refuses a swap into the same asset', async function () {
    const request = { ...makeRequest(), toWallet: makeRequest().fromWallet }
    const error = await makeBridgelessPlugin(makePluginOpts([]))
      .fetchSwapQuote({ ...request, toTokenId: null }, undefined, {
        infoPayload: {}
      })
      .then(
        () => undefined,
        (error: unknown) => error
      )
    assert.exists(asMaybeSwapCurrencyError(error))
  })

  it('refuses a token that no provider may swap', async function () {
    const listing = {
      id: '2',
      info: [tokenInfo(REP_TOKEN_ID, '1'), tokenInfo(ZANO_BTC, '2')]
    }
    const request = {
      ...makeRequest(),
      fromWallet: makeFakeWallet({
        pluginId: 'ethereum',
        currencyCode: 'ETH',
        address: '0x1111111111111111111111111111111111111111',
        tokens: { [REP_TOKEN_ID]: 'REP' }
      }),
      fromTokenId: REP_TOKEN_ID
    }
    const error = await makeBridgelessPlugin(
      makePluginOpts([], [listing])
    )
      .fetchSwapQuote(request, undefined, { infoPayload: {} })
      .then(
        () => undefined,
        (error: unknown) => error
      )
    assert.exists(asMaybeSwapCurrencyError(error))
  })

  it('is an estimate', async function () {
    const quote = await makeBridgelessPlugin(
      makePluginOpts([])
    ).fetchSwapQuote(makeRequest(), undefined, { infoPayload: {} })
    assert.isTrue(quote.isEstimate)
  })
})
