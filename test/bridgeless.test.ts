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
const BAD_ADDRESS = 'not-an-address'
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
  /** Makes saving the action fail */
  saveError?: Error
  savedActions?: EdgeTxActionSwap[]
  tokens?: { [tokenId: string]: string }
}

const makeFakeWallet = (opts: FakeWalletOpts): EdgeCurrencyWallet => {
  const {
    address,
    currencyCode,
    pluginId,
    saveError,
    savedActions = [],
    tokens = {}
  } = opts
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
        const { contractAddress } = token.networkLocation ?? {}
        if (contractAddress === BAD_ADDRESS) throw new Error('bad address')
        return contractAddress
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
    async saveTxAction(opts: { savedAction: EdgeTxActionSwap }) {
      if (saveError != null) throw saveError
      savedActions.push(opts.savedAction)
    }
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

interface FakeBridge {
  /** What the submitter answers, in order, and 200 once they run out */
  submitterReplies?: Array<number | 'offline' | 'stalled'>
  logs?: string[]
  tokens?: unknown[]
  warnings?: string[]
}

const makePluginOpts = (
  submitterLog: unknown[],
  fake: FakeBridge = {}
): EdgeCorePluginOptions => {
  const {
    logs = [],
    submitterReplies = [],
    tokens = listedTokens,
    warnings = []
  } = fake
  const replies = [...submitterReplies]
  const addLog = (...args: unknown[]): void => {
    logs.push(args.join(' '))
  }
  return ({
    initOptions: { referralId: 2 },
    log: Object.assign(addLog, {
      warn: (...args: unknown[]) => {
        warnings.push(args.join(' '))
      }
    }),
    io: {
      fetch: async (uri: string, opts?: { body?: string }) => {
        if (uri.includes('/api/bridgeless')) {
          submitterLog.push(JSON.parse(opts?.body ?? '{}'))
          const status = replies.shift() ?? 200
          if (status === 'offline') throw new Error('connection refused')
          if (status === 'stalled') return await new Promise(() => {})
          return {
            ok: status === 200,
            status,
            text: async () => 'submitter is down'
          }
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
  } as unknown) as EdgeCorePluginOptions
}

const makeRequest = (
  savedActions: EdgeTxActionSwap[] = [],
  saveError?: Error
): EdgeSwapRequest => {
  return {
    fromWallet: makeFakeWallet({
      pluginId: 'bitcoin',
      currencyCode: 'BTC',
      address: 'bc1qexample',
      saveError,
      savedActions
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

  it('keeps a sent swap when the submitter is down', async function () {
    this.timeout(5000)
    const orderId = `0/0x${BROADCAST_TXID}/0`
    const savedActions: EdgeTxActionSwap[] = []
    const submitterLog: unknown[] = []
    const warnings: string[] = []
    const quote = await makeBridgelessPlugin(
      makePluginOpts(submitterLog, {
        submitterReplies: ['offline', 'offline', 503],
        warnings
      })
    ).fetchSwapQuote(makeRequest(savedActions), undefined, { infoPayload: {} })

    const result = await quote.approve()
    assert.equal(result.orderId, orderId)
    assert.equal(savedActions[0].orderId, orderId)
    assert.lengthOf(submitterLog, 3)
    assert.deepEqual(warnings, [
      `Bridgeless submitter failed 3 times for ${BROADCAST_TXID}: Error: 503 submitter is down`
    ])
  })

  it('does not wait for a submitter that never answers', async function () {
    this.timeout(10000)
    const submitterLog: unknown[] = []
    const quote = await makeBridgelessPlugin(
      makePluginOpts(submitterLog, { submitterReplies: ['stalled'] })
    ).fetchSwapQuote(makeRequest(), undefined, { infoPayload: {} })
    const result = await quote.approve()
    assert.equal(result.orderId, `0/0x${BROADCAST_TXID}/0`)
    assert.lengthOf(submitterLog, 2)
  })

  it('submits a sent swap when saving its action fails', async function () {
    const submitterLog: unknown[] = []
    const warnings: string[] = []
    const quote = await makeBridgelessPlugin(
      makePluginOpts(submitterLog, { warnings })
    ).fetchSwapQuote(makeRequest([], new Error('disk full')), undefined, {
      infoPayload: {}
    })
    const result = await quote.approve()
    assert.equal(result.orderId, `0/0x${BROADCAST_TXID}/0`)
    assert.lengthOf(submitterLog, 1)
    assert.deepEqual(warnings, [
      `Bridgeless could not save ${BROADCAST_TXID}: Error: disk full`
    ])
  })

  it('tries the submitter again after a failure', async function () {
    const submitterLog: unknown[] = []
    const quote = await makeBridgelessPlugin(
      makePluginOpts(submitterLog, { submitterReplies: [503] })
    ).fetchSwapQuote(makeRequest(), undefined, { infoPayload: {} })
    await quote.approve()
    assert.lengthOf(submitterLog, 2)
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
    const error = await makeBridgelessPlugin(makePluginOpts([], { tokens: [] }))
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

  it('skips a listing with a bad address', async function () {
    const logs: string[] = []
    const warnings: string[] = []
    const tokens = [
      { id: '9', info: [tokenInfo(BAD_ADDRESS, '0')] },
      ...listedTokens
    ]
    const quote = await makeBridgelessPlugin(
      makePluginOpts([], { logs, tokens, warnings })
    ).fetchSwapQuote(makeRequest(), undefined, { infoPayload: {} })
    assert.equal(quote.pluginId, 'bridgeless')
    assert.include(
      logs,
      'Bridgeless token not-an-address skipped: Error: bad address'
    )
    assert.deepEqual(warnings, [])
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
      makePluginOpts([], { tokens: [listing] })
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
