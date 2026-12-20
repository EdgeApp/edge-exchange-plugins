import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest,
  EdgeTransaction,
  SwapAboveLimitError,
  SwapBelowLimitError
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  isMpTradeFixedQuote,
  isMpTradeFixedRoute,
  makeMpTradePlugin,
  makeMpTradeSpendInfo,
  MpTradeAction,
  mpTradeSwapInfo,
  resolveSlippageBps,
  resolveSlippageTiers
} from '../src/swap/central/mptrade'
import {
  makeMpTradeDefiPlugin,
  mpTradeDefiSwapInfo
} from '../src/swap/defi/mptradeDefi'
import { EdgeSwapRequestPlugin } from '../src/swap/types'

const USDC = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const USDT = 'dac17f958d2ee523a2206206994597c13d831ec7'
// A token in neither slippage tier, exercising the long-tail band.
const LONGTAIL = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
// A token that resolves in the wallet but carries no on-chain contract
// address, exercising the plugin's "no address to send to" guard.
const NO_CONTRACT = 'ffffffffffffffffffffffffffffffffffffffff'
const ROUTER = '0x1b6257CAE4192e62B629eFCa21771be3D759183D'
const BROADCAST_TXID = '0xbroadcasted'
// A deposit address and memo in the shape live alt-vm routes return.
const LTC_DEPOSIT = 'MNhq86t59aShiEmD8uieSN4Tozp5s8FL45'
const LTC_SENDER = 'ltc1qexample'
const XRP_DEPOSIT = 'rKKbNYZRqwPgZYkFWvqNUFBuscEyiFyCE'
const SOLANA_SYSTEM_PROGRAM = '11111111111111111111111111111111'
const SENDER = '0x0b0901e9cef9eaed5753519177e3c7cfd0ef96ef'
const RECIPIENT = '0x1234567890123456789012345678901234567890'

const makeAmount = (
  amount: string,
  address: string,
  isNative: boolean
): MpTradeAction['amountIn'] => ({
  amount,
  address,
  isNative
})

/**
 * A `getAction` envelope with EVM defaults; each test overrides only the fields
 * its route model cares about.
 */
const makeAction = (overrides: Partial<MpTradeAction> = {}): MpTradeAction => ({
  tx: { to: ROUTER, data: '0x', value: '0', chainId: 1 },
  txId: '0x99b16cbed2445ffdc34133e030cdda451bcdd73c',
  amountIn: makeAmount('1', '0x0', true),
  amountOut: makeAmount('1', '0x0', true),
  amountOutMin: makeAmount('1', '0x0', true),
  vmId: 'evm',
  requiresTokenApproval: false,
  requiresRegisterTransaction: false,
  executionsType: 'DEFAULT',
  ...overrides
})

describe('mptrade makeMpTradeSpendInfo', function () {
  it('native ethereum to usdc token', function () {
    const action = makeAction({
      tx: {
        to: ROUTER,
        data: '0x9be111d1deadbeef',
        value: '10000000000000000',
        chainId: 1
      },
      amountIn: makeAmount(
        '10000000000000000',
        '0x0000000000000000000000000000000000000000',
        true
      ),
      amountOut: makeAmount('19156417', `0x${USDC}`, false),
      amountOutMin: makeAmount('18964852', `0x${USDC}`, false)
    })

    const spendInfo = makeMpTradeSpendInfo({
      action,
      flow: 'standard',
      swapInfo: mpTradeSwapInfo,
      fromPluginId: 'ethereum',
      toPluginId: 'ethereum',
      fromTokenId: null,
      toTokenId: USDC,
      fromAddress: SENDER,
      toAddress: RECIPIENT,
      toWalletId: 'wallet-eth'
    })

    assert.deepEqual(spendInfo, {
      tokenId: null,
      // Native source: the wallet must forward tx.value with the calldata.
      spendTargets: [
        { nativeAmount: '10000000000000000', publicAddress: ROUTER }
      ],
      memos: [{ type: 'hex', value: '9be111d1deadbeef' }],
      networkFeeOption: 'high',
      assetAction: { assetActionType: 'swap' },
      savedAction: {
        actionType: 'swap',
        swapInfo: {
          pluginId: 'mptrade',
          isDex: false,
          displayName: 'MoonPay Trade (Centralized)',
          supportEmail: 'support@edge.app'
        },
        orderId: '0x99b16cbed2445ffdc34133e030cdda451bcdd73c',
        orderUri:
          'https://scan.swaps.xyz/transactions/0x99b16cbed2445ffdc34133e030cdda451bcdd73c',
        isEstimate: false,
        toAsset: {
          pluginId: 'ethereum',
          tokenId: USDC,
          nativeAmount: '18964852'
        },
        fromAsset: {
          pluginId: 'ethereum',
          tokenId: null,
          nativeAmount: '10000000000000000'
        },
        payoutAddress: RECIPIENT,
        payoutWalletId: 'wallet-eth',
        refundAddress: SENDER
      }
    })
  })

  it('usdc token to usdt token', function () {
    const action = makeAction({
      tx: {
        to: ROUTER,
        data: '0x9be111d1cafe',
        value: '0',
        chainId: 1
      },
      txId: '0xbd5a71f0d86a654a5bb8ed647cf2a9d2f27629ba',
      amountIn: makeAmount('100000000', `0x${USDC}`, false),
      amountOut: makeAmount('100054660', `0x${USDT}`, false),
      amountOutMin: makeAmount('99054113', `0x${USDT}`, false),
      requiresTokenApproval: true
    })

    const spendInfo = makeMpTradeSpendInfo({
      action,
      flow: 'standard',
      swapInfo: mpTradeSwapInfo,
      fromPluginId: 'ethereum',
      toPluginId: 'ethereum',
      fromTokenId: USDC,
      toTokenId: USDT,
      fromAddress: SENDER,
      toAddress: SENDER,
      toWalletId: 'wallet-eth'
    })

    // Token source: nativeAmount is the ERC20 amount (tx.value is 0) and the
    // spend is scoped to the source tokenId.
    assert.strictEqual(spendInfo.tokenId, USDC)
    assert.deepEqual(spendInfo.spendTargets, [
      { nativeAmount: '100000000', publicAddress: ROUTER }
    ])
    assert.deepEqual(spendInfo.memos, [{ type: 'hex', value: '9be111d1cafe' }])
    const savedAction = spendInfo.savedAction
    assert.isNotNull(savedAction)
    if (savedAction != null && savedAction.actionType === 'swap') {
      assert.strictEqual(savedAction.fromAsset.nativeAmount, '100000000')
      assert.strictEqual(savedAction.toAsset.nativeAmount, '99054113')
      assert.strictEqual(savedAction.orderId, action.txId)
    }
  })
})

describe('mptrade makeMpTradeSpendInfo gas limit', function () {
  const makeTokenSpend = (
    dataBytes: number,
    overrides: Partial<MpTradeAction> = {},
    fromTokenId: string | null = USDC
  ): EdgeSpendInfo =>
    makeMpTradeSpendInfo({
      action: makeAction({
        tx: {
          to: ROUTER,
          data: '0x' + 'ab'.repeat(dataBytes),
          value: '0',
          chainId: 1
        },
        amountIn: makeAmount('12563771', `0x${USDC}`, false),
        requiresTokenApproval: true,
        ...overrides
      }),
      flow: 'fixed-rate',
      swapInfo: mpTradeSwapInfo,
      fromPluginId: 'ethereum',
      toPluginId: 'ethereum',
      fromTokenId,
      toTokenId: null,
      fromAddress: SENDER,
      toAddress: SENDER,
      toWalletId: 'wallet-eth'
    })

  it('scales with the calldata when an approval comes first', function () {
    // The 12.563771 USDC route that ran out of gas at the engine's 300,000.
    const spendInfo = makeTokenSpend(4005)
    assert.strictEqual(spendInfo.networkFeeOption, 'custom')
    assert.deepEqual(spendInfo.customNetworkFee, { gasLimit: '2403000' })
  })

  it('keeps a floor under short calldata', function () {
    // zkSync needs 1.1 million gas for a 1,221 byte route.
    const spendInfo = makeTokenSpend(1221)
    assert.strictEqual(spendInfo.networkFeeOption, 'custom')
    assert.deepEqual(spendInfo.customNetworkFee, { gasLimit: '1500000' })
  })

  it('leaves the estimate to the engine without an approval', function () {
    const transfer = makeTokenSpend(68, { requiresTokenApproval: false })
    assert.strictEqual(transfer.networkFeeOption, 'high')
    assert.notProperty(transfer, 'customNetworkFee')

    const native = makeTokenSpend(4005, {}, null)
    assert.strictEqual(native.networkFeeOption, 'high')
    assert.notProperty(native, 'customNetworkFee')
  })
})

describe('mptrade makeMpTradeSpendInfo route models', function () {
  it('sends no memo when an EVM route carries no calldata', function () {
    // Every EVM -> alt-vm route observed is a plain value send to the bridge
    // contract with `data: '0x'`. An empty hex memo would be meaningless.
    const spendInfo = makeMpTradeSpendInfo({
      action: makeAction({
        tx: {
          to: ROUTER,
          data: '0x',
          value: '5000000000000000',
          chainId: 8453
        }
      }),
      flow: 'standard',
      swapInfo: mpTradeSwapInfo,
      fromPluginId: 'base',
      toPluginId: 'monero',
      fromTokenId: null,
      toTokenId: null,
      fromAddress: SENDER,
      toAddress: RECIPIENT,
      toWalletId: 'wallet-xmr'
    })

    assert.deepEqual(spendInfo.memos, [])
    assert.deepEqual(spendInfo.spendTargets, [
      { nativeAmount: '5000000000000000', publicAddress: ROUTER }
    ])
  })

  it('builds a solana route from the unsigned transaction', function () {
    const spendInfo = makeMpTradeSpendInfo({
      action: makeAction({
        vmId: 'solana',
        tx: {
          base64Tx: 'AQAAAAAAAAdeadbeef',
          recentBlockhash: '8WnmUy6URoNdrEibEZAhCdsgX4pYcuuuz7rP3rP8u9om',
          payer: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'
        },
        amountIn: makeAmount('100000000', '0x0', true)
      }),
      flow: 'standard',
      swapInfo: mpTradeSwapInfo,
      fromPluginId: 'solana',
      toPluginId: 'base',
      fromTokenId: null,
      toTokenId: null,
      fromAddress: ' 9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
      toAddress: RECIPIENT,
      toWalletId: 'wallet-base'
    })

    // The engine executes `unsignedTx`; the spend target only labels the spend,
    // so a native source names the system program (matching rango).
    assert.deepEqual(spendInfo.otherParams, {
      unsignedTx: 'AQAAAAAAAAdeadbeef'
    })
    assert.deepEqual(spendInfo.spendTargets, [
      { nativeAmount: '100000000', publicAddress: SOLANA_SYSTEM_PROGRAM }
    ])
    assert.deepEqual(spendInfo.memos, [])
  })

  it('names the token mint on a solana token route', function () {
    const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
    const spendInfo = makeMpTradeSpendInfo({
      action: makeAction({
        vmId: 'solana',
        tx: {
          base64Tx: 'AQAAAAAAAAdeadbeef',
          recentBlockhash: '8WnmUy6URoNdrEibEZAhCdsgX4pYcuuuz7rP3rP8u9om',
          payer: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'
        },
        amountIn: makeAmount('3000000', mint, false)
      }),
      flow: 'standard',
      swapInfo: mpTradeSwapInfo,
      fromPluginId: 'solana',
      toPluginId: 'base',
      fromTokenId: 'solana-usdc',
      toTokenId: null,
      fromAddress: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
      toAddress: RECIPIENT,
      toWalletId: 'wallet-base'
    })

    assert.deepEqual(spendInfo.spendTargets, [
      { nativeAmount: '3000000', publicAddress: mint }
    ])
  })

  it('pays the deposit address on an alt-vm route', function () {
    const spendInfo = makeMpTradeSpendInfo({
      action: makeAction({
        vmId: 'alt-vm',
        tx: {
          to: LTC_DEPOSIT,
          toExtra: null,
          value: '100000000',
          chainId: 999000323
        },
        amountIn: makeAmount('100000000', '0x0', true)
      }),
      flow: 'standard',
      swapInfo: mpTradeSwapInfo,
      fromPluginId: 'litecoin',
      toPluginId: 'base',
      fromTokenId: null,
      toTokenId: null,
      fromAddress: 'ltc1qexample',
      toAddress: RECIPIENT,
      toWalletId: 'wallet-base'
    })

    assert.deepEqual(spendInfo.spendTargets, [
      { nativeAmount: '100000000', publicAddress: LTC_DEPOSIT }
    ])
    // No memo slot on this chain, and no calldata to attach either.
    assert.deepEqual(spendInfo.memos, [])
    assert.isUndefined(spendInfo.otherParams)
  })

  it('carries toExtra as the chain memo when an alt-vm route needs one', function () {
    // XRP routes return the destination tag in `toExtra`; dropping it sends the
    // deposit to the bridge with no way to attribute it.
    const spendInfo = makeMpTradeSpendInfo({
      action: makeAction({
        vmId: 'alt-vm',
        tx: {
          to: XRP_DEPOSIT,
          toExtra: '927778164',
          value: '100000000',
          chainId: 999000346
        },
        amountIn: makeAmount('100000000', '0x0', true)
      }),
      flow: 'standard',
      swapInfo: mpTradeSwapInfo,
      fromPluginId: 'ripple',
      toPluginId: 'base',
      fromTokenId: null,
      toTokenId: null,
      fromAddress: 'rExample',
      toAddress: RECIPIENT,
      toWalletId: 'wallet-base'
    })

    assert.deepEqual(spendInfo.memos, [{ type: 'number', value: '927778164' }])
  })

  it('carries a NUMERIC toExtra, including the tag 0', function () {
    // A destination tag can arrive as a JSON number, and 0 is a valid tag.
    const spendInfo = makeMpTradeSpendInfo({
      action: makeAction({
        vmId: 'alt-vm',
        tx: {
          to: XRP_DEPOSIT,
          toExtra: 0,
          value: '100000000',
          chainId: 999000346
        },
        amountIn: makeAmount('100000000', '0x0', true)
      }),
      flow: 'standard',
      swapInfo: mpTradeSwapInfo,
      fromPluginId: 'ripple',
      toPluginId: 'base',
      fromTokenId: null,
      toTokenId: null,
      fromAddress: 'rExample',
      toAddress: RECIPIENT,
      toWalletId: 'wallet-base'
    })

    assert.deepEqual(spendInfo.memos, [{ type: 'number', value: '0' }])
  })
})

// ---------------------------------------------------------------------------
// End-to-end error-condition coverage
//
// These drive the real `fetchSwapQuote` with a faked `io.fetchCors` and faked
// wallets (mirroring test/nym.test.ts) so the guard logic and the getAction
// error classification are exercised through the actual plugin, asserting the
// TYPED swap errors edge-core-js ranks. Each swap error subclass has a distinct
// `.name`, which is what the assertions key on.
// ---------------------------------------------------------------------------

interface FakeWalletOpts {
  pluginId: string
  currencyCode: string
  address: string
  /** Present on every EVM currency plugin, absent everywhere else. */
  evmChainId?: number
  /** Balances keyed by tokenId (or `null` for the native asset). */
  balanceMap?: Map<string | null, string>
  /** Records every spend the plugin asks the engine to price. */
  spendLog?: EdgeSpendInfo[]
}

const TOKENS: {
  [tokenId: string]: { currencyCode: string; contractAddress?: string }
} = {
  [USDC]: { currencyCode: 'USDC', contractAddress: `0x${USDC}` },
  [USDT]: { currencyCode: 'USDT', contractAddress: `0x${USDT}` },
  [LONGTAIL]: { currencyCode: 'PEPE', contractAddress: `0x${LONGTAIL}` },
  // Resolvable currencyCode, but no contractAddress on its networkLocation.
  [NO_CONTRACT]: { currencyCode: 'NOC' }
}

const makeFakeWallet = (opts: FakeWalletOpts): EdgeCurrencyWallet => {
  const {
    address,
    balanceMap = new Map(),
    currencyCode,
    evmChainId,
    pluginId,
    spendLog = []
  } = opts

  const currencyInfo = {
    pluginId,
    currencyCode,
    evmChainId,
    denominations: [{ name: currencyCode, multiplier: '1000000000000000000' }]
  }

  const allTokens: {
    [tokenId: string]: {
      currencyCode: string
      denominations: Array<{ name: string; multiplier: string }>
      networkLocation: { contractAddress?: string }
    }
  } = {}
  for (const tokenId of Object.keys(TOKENS)) {
    const { currencyCode: code, contractAddress } = TOKENS[tokenId]
    allTokens[tokenId] = {
      currencyCode: code,
      denominations: [{ name: code, multiplier: '1000000' }],
      networkLocation: { contractAddress }
    }
  }

  return ({
    id: `${pluginId}-wallet`,
    balanceMap,
    currencyInfo,
    currencyConfig: {
      // `SwapCurrencyError` reads the pluginId through here.
      currencyInfo,
      allTokens
    },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: address }]
    },
    async getMaxSpendable(spendInfo: EdgeSpendInfo) {
      spendLog.push(spendInfo)
      return balanceMap.get(spendInfo.tokenId) ?? '0'
    },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      spendLog.push(spendInfo)
      return ({
        networkFee: '0',
        parentNetworkFee: '21000000000000',
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId
      } as unknown) as EdgeTransaction
    },
    async signTx(tx: EdgeTransaction): Promise<EdgeTransaction> {
      return tx
    },
    async broadcastTx(tx: EdgeTransaction): Promise<EdgeTransaction> {
      return { ...tx, txid: BROADCAST_TXID }
    },
    async saveTx(): Promise<void> {},
    async saveTxAction(): Promise<void> {}
  } as unknown) as EdgeCurrencyWallet
}

/** A getAction response body plus the HTTP metadata to return it with. */
interface FakeResponse {
  body: unknown
  ok?: boolean
  status?: number
}

/** What `getAction` answers: one reply for both flows, or one for each. */
type FakeActionReply =
  | FakeResponse
  | { fixed: FakeResponse; standard: FakeResponse }

/** Pick the reply for the flow a `getAction` request names. */
const pickActionReply = (reply: FakeActionReply, uri: string): FakeResponse => {
  const flow = new URL(uri).searchParams.get('flow')
  if (flow !== 'fixed-rate' && flow !== 'standard') {
    throw new Error(`unexpected getAction flow: ${String(flow)}`)
  }
  if (!('fixed' in reply)) return reply
  return flow === 'fixed-rate' ? reply.fixed : reply.standard
}

/**
 * A `getPaths` body offering an unlimited exact-amount-in route to the
 * destination chain. Every quote now calls `getPaths` before `getAction`, so
 * the getAction-focused tests serve this permissive default.
 */
const openPaths = (
  overrides: {
    paths?: unknown[]
    srcToken?: {
      decimals?: number
      minAmount?: string | null
      maxAmount?: string | null
    }
  } = {}
): FakeResponse => ({
  body: {
    srcChainId: 1,
    srcToken: {
      decimals: 18,
      minAmount: null,
      maxAmount: null,
      ...overrides.srcToken
    },
    paths: overrides.paths ?? [
      {
        chainId: 1,
        tokens: 'all',
        supportsExactAmountIn: true,
        supportsExactAmountOut: true,
        amountLimits: { minAmount: null, maxAmount: null }
      }
    ]
  }
})

/** Every `/registerTxs` POST body the plugin sent, in order. */
interface RegisterLog {
  calls: unknown[]
  /** Replies to serve, one per call; the last one repeats. Default: success. */
  responses?: FakeResponse[]
}

/**
 * `json()` parses a string body the way a real response does, so a test can
 * serve a non-JSON error page and see it fail where the plugin parses it.
 */
const makeFakeResponse = (response: FakeResponse): unknown => {
  const { body, ok = true, status = 200 } = response
  return {
    ok,
    status,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  }
}

const makeFakeIo = (
  actionReply: FakeActionReply,
  pathsResponse: FakeResponse,
  registerLog?: RegisterLog,
  uriLog?: string[]
): { fetchCors: Function } => ({
  fetchCors: async (uri: string, opts: any) => {
    uriLog?.push(uri)
    if (uri.includes('/registerTxs')) {
      registerLog?.calls.push(JSON.parse(opts.body))
      const queue = registerLog?.responses
      const next =
        queue == null ? undefined : queue.length > 1 ? queue.shift() : queue[0]
      return makeFakeResponse(
        next ?? { body: [{ success: true, error: null }] }
      )
    }
    return makeFakeResponse(
      uri.includes('/getPaths')
        ? pathsResponse
        : pickActionReply(actionReply, uri)
    )
  }
})

const makePluginOpts = (
  response: FakeActionReply,
  pathsResponse: FakeResponse,
  registerLog?: RegisterLog,
  uriLog?: string[],
  warnLog?: string[]
): EdgeCorePluginOptions =>
  (({
    io: makeFakeIo(response, pathsResponse, registerLog, uriLog),
    initOptions: { apiKey: 'test-key' },
    log: {
      warn(message: string) {
        warnLog?.push(message)
      }
    }
  } as unknown) as EdgeCorePluginOptions)

/** The centralized registration, which quotes every route but Solana-to-Solana. */
const makePlugin = (
  response: FakeActionReply,
  pathsResponse: FakeResponse = openPaths(),
  registerLog?: RegisterLog,
  uriLog?: string[],
  warnLog?: string[]
): EdgeSwapPlugin =>
  makeMpTradePlugin(
    makePluginOpts(response, pathsResponse, registerLog, uriLog, warnLog)
  )

/** The DEX registration, which quotes only Solana-to-Solana. */
const makeSolanaPlugin = (
  response: FakeActionReply,
  pathsResponse: FakeResponse = openPaths(),
  registerLog?: RegisterLog,
  uriLog?: string[]
): EdgeSwapPlugin =>
  makeMpTradeDefiPlugin(
    makePluginOpts(response, pathsResponse, registerLog, uriLog)
  )

/**
 * A getAction error body: `{ success: false, error: { code, message, details } }`.
 * `details` is left out unless given, as on a rejection that names no limit.
 */
const errorBody = (
  code: string,
  message = '',
  status = 400,
  details?: unknown
): FakeResponse => ({
  body: { success: false, error: { code, message, details } },
  ok: false,
  status
})

const ethWallet = (
  balanceMap?: Map<string | null, string>
): EdgeCurrencyWallet =>
  makeFakeWallet({
    pluginId: 'ethereum',
    currencyCode: 'ETH',
    address: SENDER,
    evmChainId: 1,
    balanceMap
  })

const usdcRequest = (
  overrides: Partial<EdgeSwapRequest> = {}
): EdgeSwapRequest => ({
  fromWallet: ethWallet(new Map([[null, '1000000000000000000']])),
  fromTokenId: null,
  toWallet: makeFakeWallet({
    pluginId: 'ethereum',
    currencyCode: 'ETH',
    address: RECIPIENT,
    evmChainId: 1
  }),
  toTokenId: USDC,
  nativeAmount: '10000000000000000',
  quoteFor: 'from',
  ...overrides
})

const expectErrorName = async (
  plugin: EdgeSwapPlugin,
  request: EdgeSwapRequest,
  expectedName: string
): Promise<void> => {
  await plugin.fetchSwapQuote(request, undefined, { infoPayload: {} }).then(
    () => assert.fail(`expected ${expectedName}`),
    (error: unknown) => assert.equal((error as Error).name, expectedName)
  )
}

const fetchQuoteError = async (
  plugin: EdgeSwapPlugin,
  request: EdgeSwapRequest
): Promise<unknown> =>
  await plugin.fetchSwapQuote(request, undefined, { infoPayload: {} }).then(
    () => assert.fail('expected the quote to fail'),
    (error: unknown) => error
  )

// An otherwise-valid getAction success body, reused by the success-guard tests.
const okAction = (overrides: Partial<MpTradeAction> = {}): FakeResponse => ({
  body: {
    tx: {
      to: ROUTER,
      data: '0x9be111d1deadbeef',
      value: '10000000000000000',
      chainId: 1
    },
    txId: '0x99b16cbed2445ffdc34133e030cdda451bcdd73c',
    amountIn: makeAmount(
      '10000000000000000',
      '0x0000000000000000000000000000000000000000',
      true
    ),
    amountOut: makeAmount('19156417', `0x${USDC}`, false),
    amountOutMin: makeAmount('18964852', `0x${USDC}`, false),
    vmId: 'evm',
    requiresTokenApproval: false,
    executionsType: 'DEFAULT',
    ...overrides
  }
})

/** 0.01 ETH into Monero, a cross-chain route settled off the user's transaction. */
const xmrRequest = (): EdgeSwapRequest =>
  usdcRequest({
    toWallet: makeFakeWallet({
      pluginId: 'monero',
      currencyCode: 'XMR',
      address: '48xmrexample'
    }),
    toTokenId: null
  })

const xmrPaths = (): FakeResponse =>
  openPaths({ paths: [{ chainId: 999000343, supportsExactAmountIn: true }] })

const xmrAction = (
  amountOut: string,
  amountOutMin: string,
  overrides: Partial<MpTradeAction> = {}
): FakeResponse =>
  okAction({
    tx: { to: ROUTER, data: '0x', value: '10000000000000000', chainId: 1 },
    amountOut: makeAmount(amountOut, '0x0', true),
    amountOutMin: makeAmount(amountOutMin, '0x0', true),
    requiresRegisterTransaction: true,
    ...overrides
  })

/** The `getAction` requests the plugin sent, in order. */
const sentActions = (uriLog: string[]): URLSearchParams[] =>
  uriLog
    .filter(uri => uri.includes('/getAction'))
    .map(uri => new URL(uri).searchParams)

const sentFlows = (uriLog: string[]): Array<string | null> =>
  sentActions(uriLog).map(params => params.get('flow'))

describe('mptrade fetchSwapQuote guards (no network)', function () {
  it('rejects a non-"from" quote direction with SwapCurrencyError', async function () {
    // getAction only builds an exact-source-amount route; 'to' is unsupported.
    const plugin = makePlugin(okAction())
    await expectErrorName(
      plugin,
      usdcRequest({ quoteFor: 'to' }),
      'SwapCurrencyError'
    )
  })

  it('rejects a same-asset swap with SwapCurrencyError', async function () {
    const wallet = ethWallet(new Map([[null, '1000000000000000000']]))
    const plugin = makePlugin(okAction())
    await expectErrorName(
      plugin,
      usdcRequest({ fromWallet: wallet, toWallet: wallet, toTokenId: null }),
      'SwapCurrencyError'
    )
  })

  it('rejects an unmapped source chain with SwapCurrencyError', async function () {
    // piratechain is absent from the chain mapping (MoonPay Trade does not list
    // it), so no route can exist and the plugin rejects before any request.
    const piratechain = makeFakeWallet({
      pluginId: 'piratechain',
      currencyCode: 'ARRR',
      address: 'zs1exampleexampleexampleexampleexampleexxx',
      balanceMap: new Map([[null, '100000000']])
    })
    const plugin = makePlugin(okAction())
    await expectErrorName(
      plugin,
      usdcRequest({ fromWallet: piratechain, fromTokenId: null }),
      'SwapCurrencyError'
    )
  })

  it('rejects a source token with no contract address with SwapCurrencyError', async function () {
    // The token resolves in the wallet but exposes no on-chain contract
    // address, so there is nothing to hand MoonPay Trade as the source token.
    const plugin = makePlugin(okAction())
    await expectErrorName(
      plugin,
      usdcRequest({ fromTokenId: NO_CONTRACT }),
      'SwapCurrencyError'
    )
  })
})

describe('mptrade fetchSwapQuote getPaths pre-check', function () {
  it('rejects a pair with no route (empty paths) with SwapCurrencyError', async function () {
    // MoonPay Trade reports an unroutable pair as HTTP 200 with `paths: []`,
    // which is also how a chain mapped for futureproofing but not yet offered
    // looks.
    await expectErrorName(
      makePlugin(okAction(), openPaths({ paths: [] })),
      usdcRequest(),
      'SwapCurrencyError'
    )
  })

  it('rejects a route that cannot do exact-amount-in with SwapCurrencyError', async function () {
    // The plugin only quotes an exact source amount.
    await expectErrorName(
      makePlugin(
        okAction(),
        openPaths({
          paths: [{ chainId: 1, supportsExactAmountIn: false }]
        })
      ),
      usdcRequest(),
      'SwapCurrencyError'
    )
  })

  it('throws SwapBelowLimitError before getAction when under the route minimum', async function () {
    // Limits are DECIMAL strings on the source token; the request sends
    // 0.01 ETH against a 0.05 ETH minimum.
    await expectErrorName(
      makePlugin(
        okAction(),
        openPaths({
          paths: [
            {
              chainId: 1,
              supportsExactAmountIn: true,
              amountLimits: {
                minAmount: '0.05',
                maxAmount: null
              }
            }
          ]
        })
      ),
      usdcRequest(),
      'SwapBelowLimitError'
    )
  })

  it('sends an explicit amount above the published maximum to getAction', async function () {
    // 0.01 ETH against a 0.001 ETH published maximum. MoonPay Trade quotes
    // amounts well above it, which leaves the answer to getAction.
    const uriLog: string[] = []
    const quote = await makePlugin(
      okAction(),
      openPaths({
        paths: [
          {
            chainId: 1,
            supportsExactAmountIn: true,
            amountLimits: {
              minAmount: null,
              maxAmount: '0.001'
            }
          }
        ]
      }),
      undefined,
      uriLog
    ).fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })

    assert.equal(quote.fromNativeAmount, '10000000000000000')
    const actionUri = uriLog.find(uri => uri.includes('/getAction')) ?? ''
    assert.include(actionUri, 'amount=10000000000000000&')
  })

  it('reports the below-limit minimum in base units, not the decimal string', async function () {
    // The error travels to the GUI, which formats `nativeMin` as a native
    // amount. Handing it the raw '0.05' would render 0.05 wei.
    await makePlugin(
      okAction(),
      openPaths({
        paths: [
          {
            chainId: 1,
            supportsExactAmountIn: true,
            amountLimits: { minAmount: '0.05', maxAmount: null }
          }
        ]
      })
    )
      .fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })
      .then(
        () => assert.fail('expected SwapBelowLimitError'),
        (error: unknown) => {
          assert.equal(
            (error as SwapBelowLimitError).nativeMin,
            '50000000000000000'
          )
        }
      )
  })

  it('quotes inside a published decimal ceiling instead of rejecting it', async function () {
    // The regression: MoonPay Trade publishes limits as decimals, so a live
    // ethereum route ceiling of 6.404342 ETH was compared against a wei
    // amount and rejected every real quote as above-limit.
    const quote = await makePlugin(
      okAction(),
      openPaths({
        paths: [
          {
            chainId: 1,
            supportsExactAmountIn: true,
            amountLimits: { minAmount: '0.0001325', maxAmount: '6.404342' }
          }
        ]
      })
    ).fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })
    assert.equal(quote.fromNativeAmount, '10000000000000000')
  })

  it('scales a decimal limit by the source token decimals, not by 18', async function () {
    // A 6-decimal source token: 5.5 USDC is 5500000 base units, so a 3 USDC
    // request is under the floor and a 6 USDC request would be over it.
    await expectErrorName(
      makePlugin(
        okAction(),
        openPaths({
          srcToken: { decimals: 6 },
          paths: [
            {
              chainId: 1,
              supportsExactAmountIn: true,
              amountLimits: { minAmount: '5.5', maxAmount: null }
            }
          ]
        })
      ),
      usdcRequest({
        fromWallet: ethWallet(new Map([[USDC, '10000000']])),
        fromTokenId: USDC,
        toTokenId: USDT,
        nativeAmount: '3000000'
      }),
      'SwapBelowLimitError'
    )
  })

  it('falls back to the source token limits when the route carries none', async function () {
    await expectErrorName(
      makePlugin(
        okAction(),
        openPaths({
          srcToken: { minAmount: '0.05', maxAmount: null },
          paths: [{ chainId: 1, supportsExactAmountIn: true }]
        })
      ),
      usdcRequest(),
      'SwapBelowLimitError'
    )
  })

  it('clamps a max request to the route ceiling instead of failing', async function () {
    // A `max` quote arrives as a `from` quote for the whole balance. A wallet
    // richer than the route's ceiling must quote AT the ceiling; only an
    // explicit amount is sent as asked.
    const wallet = ethWallet(new Map([[USDC, '10000000']]))
    const quote = await makePlugin(
      // The response echoes the CLAMPED source amount, as the live API does.
      okAction({
        tx: {
          to: ROUTER,
          data: '0x9be111d1deadbeef',
          value: '0',
          chainId: 1
        },
        amountIn: makeAmount('5000000', `0x${USDC}`, false)
      }),
      openPaths({
        srcToken: { decimals: 6 },
        paths: [
          {
            chainId: 1,
            supportsExactAmountIn: true,
            amountLimits: { minAmount: null, maxAmount: '5' }
          }
        ]
      })
    ).fetchSwapQuote(
      usdcRequest({
        fromWallet: wallet,
        fromTokenId: USDC,
        toTokenId: USDT,
        quoteFor: 'max'
      }),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(quote.fromNativeAmount, '5000000')
  })

  it('surfaces a getPaths error body with the endpoint named', async function () {
    const plugin = makePlugin(
      okAction(),
      errorBody('INTERNAL_SERVER_ERROR', 'boom')
    )
    await plugin
      .fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })
      .then(
        () => assert.fail('expected a plain Error'),
        (error: unknown) => {
          assert.equal((error as Error).name, 'Error')
          assert.include((error as Error).message, 'getPaths')
        }
      )
  })
})

describe('mptrade fetchSwapQuote getAction error classification', function () {
  it('maps a below-minimum error code to SwapBelowLimitError', async function () {
    await expectErrorName(
      makePlugin(errorBody('AMOUNT_TOO_LOW', 'Amount is below the minimum')),
      usdcRequest(),
      'SwapBelowLimitError'
    )
  })

  it('maps an above-maximum error code to SwapAboveLimitError', async function () {
    await expectErrorName(
      makePlugin(errorBody('AMOUNT_TOO_HIGH', 'Amount is too large')),
      usdcRequest(),
      'SwapAboveLimitError'
    )
  })

  it('reports the limits getAction names in base units', async function () {
    // Live replies carry the limit as a number in whole source tokens.
    const below = await fetchQuoteError(
      makePlugin(
        errorBody('AMOUNT_TOO_LOW', '', 400, { minAmount: 0.00552884 })
      ),
      usdcRequest()
    )
    assert.equal((below as Error).name, 'SwapBelowLimitError')
    assert.equal((below as SwapBelowLimitError).nativeMin, '5528840000000000')

    const above = await fetchQuoteError(
      makePlugin(errorBody('AMOUNT_TOO_HIGH', '', 400, { maxAmount: 28.56 })),
      usdcRequest()
    )
    assert.equal((above as Error).name, 'SwapAboveLimitError')
    assert.equal(
      (above as SwapAboveLimitError).nativeMax,
      '28560000000000000000'
    )
  })

  it('reports a limit small enough to print as an exponent', async function () {
    // `String(1e-7)` is '1e-7', which still has to scale to base units.
    const error = await fetchQuoteError(
      makePlugin(errorBody('AMOUNT_TOO_LOW', '', 400, { minAmount: 1e-7 })),
      usdcRequest()
    )
    assert.equal((error as SwapBelowLimitError).nativeMin, '100000000000')
  })

  it('rounds a reported limit into the range the route allows', async function () {
    // A 6-decimal source cannot express these limits exactly: the minimum
    // rounds up and the maximum rounds down.
    const request = usdcRequest({
      fromWallet: ethWallet(new Map([[USDC, '10000000']])),
      fromTokenId: USDC,
      toTokenId: USDT,
      nativeAmount: '3000000'
    })
    const paths = openPaths({ srcToken: { decimals: 6 } })
    const below = await fetchQuoteError(
      makePlugin(
        errorBody('AMOUNT_TOO_LOW', '', 400, { minAmount: 5.5000001 }),
        paths
      ),
      request
    )
    assert.equal((below as SwapBelowLimitError).nativeMin, '5500001')
    const above = await fetchQuoteError(
      makePlugin(
        errorBody('AMOUNT_TOO_HIGH', '', 400, { maxAmount: 2.9999999 }),
        paths
      ),
      request
    )
    assert.equal((above as SwapAboveLimitError).nativeMax, '2999999')
  })

  it('reports the limit of an unpublished code classified by its message', async function () {
    const below = await fetchQuoteError(
      makePlugin(
        errorBody('NO_QUOTE', 'Amount too low', 400, { minAmount: 0.02 })
      ),
      usdcRequest()
    )
    assert.equal((below as SwapBelowLimitError).nativeMin, '20000000000000000')
    const above = await fetchQuoteError(
      makePlugin(
        errorBody('NO_QUOTE', 'Amount too high', 400, { maxAmount: 0.005 })
      ),
      usdcRequest()
    )
    assert.equal((above as SwapAboveLimitError).nativeMax, '5000000000000000')
  })

  it('still classifies a limit error whose details are unusable', async function () {
    // The code alone settles the error type, so odd details only cost the
    // amount. A limit of zero bounds nothing.
    const unusable = [
      undefined,
      null,
      'n/a',
      {},
      { minAmount: 'abc', maxAmount: '1,000' },
      { minAmount: 0, maxAmount: 0 }
    ]
    for (const details of unusable) {
      const below = await fetchQuoteError(
        makePlugin(errorBody('AMOUNT_TOO_LOW', '', 400, details)),
        usdcRequest()
      )
      assert.equal((below as Error).name, 'SwapBelowLimitError')
      assert.equal((below as SwapBelowLimitError).nativeMin, '')
      const above = await fetchQuoteError(
        makePlugin(errorBody('AMOUNT_TOO_HIGH', '', 400, details)),
        usdcRequest()
      )
      assert.equal((above as Error).name, 'SwapAboveLimitError')
      assert.equal((above as SwapAboveLimitError).nativeMax, '')
    }
  })

  it('maps an unsupported-route error code to SwapCurrencyError', async function () {
    await expectErrorName(
      makePlugin(errorBody('NO_AVAILABLE_ROUTE', 'No route for this pair')),
      usdcRequest(),
      'SwapCurrencyError'
    )
  })

  it('maps an unsupported-token error code to SwapCurrencyError', async function () {
    await expectErrorName(
      makePlugin(errorBody('INVALID_SOURCE_TOKEN')),
      usdcRequest(),
      'SwapCurrencyError'
    )
  })

  it('maps a token the provider will not trade to SwapCurrencyError', async function () {
    // "too small" in the first message would otherwise read as a minimum.
    const bodies = [
      errorBody(
        'TOKEN_LOW_LIQUIDITY_OR_MARKET_CAP',
        `Token 0x${LONGTAIL} on chain 1 has low liquidity or its market cap is too small to be supported.`
      ),
      errorBody('TOKEN_NOT_SUPPORTED', 'Token not supported.')
    ]
    for (const body of bodies) {
      await expectErrorName(
        makePlugin(body),
        usdcRequest(),
        'SwapCurrencyError'
      )
    }
  })

  it('leaves a fee rejection a plain Error, not a limit error', async function () {
    // "too high" and "too large" describe the fee. Read as a limit, they would
    // tell the user to lower an amount that is already too small.
    const bodies = [
      errorBody(
        'EXCESSIVE_RELAYER_FEE',
        'The relayer fee (50.0% of the input amount) is too high to execute this swap.'
      ),
      errorBody(
        'EXCESSIVE_FEE',
        'The inputted flat fee is too large (over 50% of tx input).'
      )
    ]
    for (const body of bodies) {
      await expectErrorName(makePlugin(body), usdcRequest(), 'Error')
    }
  })

  it('ranks a limit failure as a limit error even when it names the route', async function () {
    // Limit keywords are checked before the currency keywords, so a message
    // mentioning the route does not hide the actionable below-limit error.
    await expectErrorName(
      makePlugin(errorBody('NO_QUOTE', 'Amount too low for this route')),
      usdcRequest(),
      'SwapBelowLimitError'
    )
  })

  it('maps an unpayable destination address to SwapCurrencyError', async function () {
    // MoonPay Trade will not pay a Zcash `t1…` or unified `u1…` address, so an
    // Edge zcash wallet is a pair this provider cannot serve.
    await expectErrorName(
      makePlugin(
        errorBody(
          'INVALID_ADDRESS_FORMAT',
          'The format of the specified address is invalid.'
        )
      ),
      usdcRequest(),
      'SwapCurrencyError'
    )
  })

  it('does not read ALLOWANCE as a below-limit error', async function () {
    // 'ALLOWANCE' contains the substring 'LOW'; matching whole phrases keeps it
    // out of the limit buckets.
    const plugin = makePlugin(errorBody('ALLOWANCE_REQUIRED', 'Set allowance'))
    await plugin
      .fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })
      .then(
        () => assert.fail('expected a plain Error'),
        (error: unknown) => assert.equal((error as Error).name, 'Error')
      )
  })

  it('rejects a response whose source amount exceeds the request', async function () {
    // The spend and approval are built from response fields, so a larger
    // amountIn than requested must never reach a signed transaction.
    const plugin = makePlugin(
      okAction({
        amountIn: makeAmount(
          '99000000000000000',
          '0x0000000000000000000000000000000000000000',
          true
        )
      })
    )
    await plugin
      .fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })
      .then(
        () => assert.fail('expected a plain Error'),
        (error: unknown) => {
          assert.equal((error as Error).name, 'Error')
          assert.include((error as Error).message, 'above the requested amount')
        }
      )
  })

  it("does not compare a token route's native tx.value against the token amount", async function () {
    // On an ERC20 source `tx.value` is a native-wei protocol fee, a different
    // unit from the token `swapAmount`, so it must not trip the over-request
    // guard. `amountIn` (token units) is what is checked there.
    const wallet = ethWallet(new Map([[USDC, '10000000']]))
    const quote = await makePlugin(
      okAction({
        tx: {
          to: ROUTER,
          data: '0x9be111d1deadbeef',
          value: '30000000000000',
          chainId: 1
        },
        amountIn: makeAmount('3000000', `0x${USDC}`, false)
      })
    ).fetchSwapQuote(
      usdcRequest({
        fromWallet: wallet,
        fromTokenId: USDC,
        toTokenId: USDT,
        nativeAmount: '3000000'
      }),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(quote.fromNativeAmount, '3000000')
  })

  it('leaves an unrecognized error code as a plain Error, not a mis-typed swap error', async function () {
    // An unknown failure must NOT be dressed up as a currency/limit error; the
    // core would otherwise mis-rank it against real providers.
    const plugin = makePlugin(errorBody('INTERNAL_SERVER_ERROR', 'boom'))
    await plugin
      .fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })
      .then(
        () => assert.fail('expected a plain Error'),
        (error: unknown) => {
          assert.equal((error as Error).name, 'Error')
          assert.include((error as Error).message, 'INTERNAL_SERVER_ERROR')
        }
      )
  })

  it('maps a geo block to SwapPermissionError', async function () {
    // The GUI knows how to present a region restriction; as a plain Error the
    // user is told the provider broke, which is not what happened.
    await expectErrorName(
      makePlugin(
        errorBody('GEO_BLOCKED', 'Service unavailable in your region')
      ),
      usdcRequest(),
      'SwapPermissionError'
    )
  })

  it('leaves a screened wallet a plain Error, not a region block', async function () {
    // A compliance rejection of the WALLET has no Edge swap error, and calling
    // it a geo restriction would tell the user the wrong reason.
    const plugin = makePlugin(errorBody('WALLET_SCREENED', 'Wallet screened'))
    await plugin
      .fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })
      .then(
        () => assert.fail('expected a plain Error'),
        (error: unknown) => {
          assert.equal((error as Error).name, 'Error')
          assert.include((error as Error).message, 'WALLET_SCREENED')
        }
      )
  })

  it('falls back to the message for a code outside the enum', async function () {
    // A 4xx is the provider blaming the request, so the message is the only
    // thing left to classify an unpublished code on.
    await expectErrorName(
      makePlugin(errorBody('PATHS_UNAVAILABLE', 'No route for this pair', 400)),
      usdcRequest(),
      'SwapCurrencyError'
    )
  })

  it('reads a 5xx as a provider failure, never an unsupported pair', async function () {
    // The same message on a 500 means the provider could not answer. Typing it
    // as a currency error would rank this provider as unable to serve a pair it
    // serves fine, and hide a real outage.
    const plugin = makePlugin(
      okAction(),
      errorBody('PATHS_UNAVAILABLE', 'Failed to load paths for token', 500)
    )
    await plugin
      .fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })
      .then(
        () => assert.fail('expected a plain Error'),
        (error: unknown) => {
          assert.equal((error as Error).name, 'Error')
          assert.include((error as Error).message, 'getPaths')
        }
      )
  })
})

describe('mptrade fetchSwapQuote success-response guards', function () {
  it('rejects a hypercore route (vmId) with SwapCurrencyError', async function () {
    // The plugin executes evm, solana and alt-vm routes; hypercore has no Edge
    // currency plugin, so there is nothing to execute it with.
    await expectErrorName(
      makePlugin(okAction({ vmId: 'hypercore' })),
      usdcRequest(),
      'SwapCurrencyError'
    )
  })

  it('rejects a gasless execution type with SwapCurrencyError', async function () {
    await expectErrorName(
      makePlugin(okAction({ executionsType: 'GASLESS' })),
      usdcRequest(),
      'SwapCurrencyError'
    )
  })

  it('rejects an alt-vm deposit above the requested amount', async function () {
    // The alt-vm spend sends `tx.value`, so a response inflating it past the
    // request must not build a spend, even when `amountIn` looks correct.
    const litecoin = makeFakeWallet({
      pluginId: 'litecoin',
      currencyCode: 'LTC',
      address: 'ltc1qexample',
      balanceMap: new Map([[null, '1000000000']])
    })
    await makePlugin(
      okAction({
        vmId: 'alt-vm',
        tx: {
          to: LTC_DEPOSIT,
          toExtra: null,
          value: '900000000',
          chainId: 999000323
        },
        amountIn: makeAmount('100000000', '0x0', true)
      }),
      openPaths({ srcToken: { decimals: 8 } })
    )
      .fetchSwapQuote(
        usdcRequest({
          fromWallet: litecoin,
          fromTokenId: null,
          nativeAmount: '100000000'
        }),
        undefined,
        { infoPayload: {} }
      )
      .then(
        () => assert.fail('expected a plain Error'),
        (error: unknown) => {
          assert.equal((error as Error).name, 'Error')
          assert.include((error as Error).message, 'above the requested amount')
        }
      )
  })

  it('maps a zero-output route to SwapBelowLimitError', async function () {
    // A zero amountOut means the input is below the route's usable minimum.
    await expectErrorName(
      makePlugin(
        okAction({
          amountOut: makeAmount('0', `0x${USDC}`, false)
        })
      ),
      usdcRequest(),
      'SwapBelowLimitError'
    )
  })
})

describe('mptrade fetchSwapQuote success', function () {
  it('builds a quote for a native EVM source', async function () {
    const quote = await makePlugin(okAction()).fetchSwapQuote(
      usdcRequest(),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(quote.pluginId, 'mptrade')
    assert.equal(quote.fromNativeAmount, '10000000000000000')
    // The quote publishes the route's guaranteed floor, so there is no separate
    // minimum to advertise; a non-null minReceiveAmount would render the quote
    // as variable in the GUI.
    assert.equal(quote.minReceiveAmount, undefined)
    assert.equal(quote.toNativeAmount, '18964852')
    assert.equal(quote.isEstimate, false)
  })

  it('builds a floating quote for an alt-vm source', async function () {
    // A litecoin source pays a deposit address; there is no router to approve
    // and no calldata to attach.
    const litecoin = makeFakeWallet({
      pluginId: 'litecoin',
      currencyCode: 'LTC',
      address: 'ltc1qexample',
      balanceMap: new Map([[null, '1000000000']])
    })
    const quote = await makePlugin(
      {
        fixed: errorBody('NO_AVAILABLE_ROUTE'),
        standard: okAction({
          vmId: 'alt-vm',
          tx: {
            to: LTC_DEPOSIT,
            toExtra: null,
            value: '100000000',
            chainId: 999000323
          },
          amountIn: makeAmount('100000000', '0x0', true),
          amountOut: makeAmount('44742031', `0x${USDC}`, false),
          amountOutMin: makeAmount('44294610', `0x${USDC}`, false)
        })
      },
      openPaths({ srcToken: { decimals: 8 } })
    ).fetchSwapQuote(
      usdcRequest({
        fromWallet: litecoin,
        fromTokenId: null,
        nativeAmount: '100000000'
      }),
      undefined,
      { infoPayload: {} }
    )

    assert.equal(quote.fromNativeAmount, '100000000')
    // A deposit-address route settles off the user's transaction, so nothing
    // enforces the floor: quote the expected payout as an estimate, with the
    // floor as the advertised minimum.
    assert.equal(quote.isEstimate, true)
    assert.equal(quote.toNativeAmount, '44742031')
    assert.equal(quote.minReceiveAmount, '44294610')
  })

  it('quotes a floating cross-chain EVM source into Monero as an estimate', async function () {
    // The reported case: an ETH-to-XMR order whose payout landed below
    // `amountOutMin`. The EVM leg is the user's transaction, but delivery
    // happens off it, so a standard quote must not read as fixed.
    const quote = await makePlugin(
      {
        fixed: errorBody('AMOUNT_TOO_HIGH'),
        standard: xmrAction('35181434000', '34829619660')
      },
      xmrPaths()
    ).fetchSwapQuote(xmrRequest(), undefined, { infoPayload: {} })

    assert.equal(quote.isEstimate, true)
    assert.equal(quote.toNativeAmount, '35181434000')
    assert.equal(quote.minReceiveAmount, '34829619660')
  })

  it('registers the broadcast hash when the route requires it', async function () {
    // MoonPay Trade cannot track an order it did not broadcast itself, so a
    // route flagged `requiresRegisterTransaction` gets a POST once the hash
    // exists.
    const registerLog: RegisterLog = { calls: [] }
    const quote = await makePlugin(
      okAction({ requiresRegisterTransaction: true }),
      openPaths(),
      registerLog
    ).fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })

    assert.deepEqual(registerLog.calls, [])
    await quote.approve()
    assert.deepEqual(registerLog.calls, [
      {
        txId: '0x99b16cbed2445ffdc34133e030cdda451bcdd73c',
        txHash: BROADCAST_TXID
      }
    ])
  })

  it('does not register a route that does not require it', async function () {
    const registerLog: RegisterLog = { calls: [] }
    const quote = await makePlugin(
      okAction(),
      openPaths(),
      registerLog
    ).fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })

    await quote.approve()
    assert.deepEqual(registerLog.calls, [])
  })

  it('prices a native max from getMaxSpendable, with no probe order', async function () {
    // Every `getAction` call allocates a deposit address and screens the wallet
    // on the provider's side, so the probe quote a max request throws away must
    // not make one. The route's limits already came from `getPaths`, and the
    // probe spend only has to be priceable.
    const spendLog: EdgeSpendInfo[] = []
    const litecoin = makeFakeWallet({
      pluginId: 'litecoin',
      currencyCode: 'LTC',
      address: LTC_SENDER,
      balanceMap: new Map([[null, '1000000000']]),
      spendLog
    })
    const uriLog: string[] = []
    const quote = await makePlugin(
      okAction({
        vmId: 'alt-vm',
        tx: { to: LTC_DEPOSIT, toExtra: null, value: '1000000000' },
        amountIn: makeAmount('1000000000', '0x0', true),
        amountOut: makeAmount('447420310', `0x${USDC}`, false),
        amountOutMin: makeAmount('442946100', `0x${USDC}`, false)
      }),
      openPaths({ srcToken: { decimals: 8 } }),
      undefined,
      uriLog
    ).fetchSwapQuote(
      usdcRequest({
        fromWallet: litecoin,
        fromTokenId: null,
        nativeAmount: '0',
        quoteFor: 'max'
      }),
      undefined,
      { infoPayload: {} }
    )

    // One `getAction`, for the quote the user actually gets.
    assert.equal(uriLog.filter(uri => uri.includes('/getAction')).length, 1)
    const probe = spendLog[0]
    assert.equal(probe.spendTargets[0].publicAddress, LTC_SENDER)
    assert.equal(probe.skipChecks, true)
    assert.equal(quote.fromNativeAmount, '1000000000')
  })

  it('still prices an EVM max through getAction, which owns the calldata', async function () {
    const uriLog: string[] = []
    const quote = await makePlugin(
      okAction(),
      openPaths(),
      undefined,
      uriLog
    ).fetchSwapQuote(usdcRequest({ quoteFor: 'max' }), undefined, {
      infoPayload: {}
    })

    assert.equal(uriLog.filter(uri => uri.includes('/getAction')).length, 2)
    assert.equal(quote.fromNativeAmount, '1000000000000000000')
  })

  it('resolves approve() after registration fails every attempt', async function () {
    // The user's coins are already at the provider's deposit address by the
    // time registration runs, so a failure must never report a settled swap as
    // failed. The final log carries both ids a manual registration needs.
    this.timeout(10000)
    const registerLog: RegisterLog = {
      calls: [],
      // Not JSON: a 5xx page must be recognized by its status, before any
      // attempt to parse the body.
      responses: [{ body: '<html>503</html>', ok: false, status: 503 }]
    }
    const warnLog: string[] = []
    const quote = await makePlugin(
      okAction({ requiresRegisterTransaction: true }),
      openPaths(),
      registerLog,
      undefined,
      warnLog
    ).fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })

    const result = await quote.approve()
    assert.equal(result.transaction.txid, BROADCAST_TXID)
    assert.equal(registerLog.calls.length, 5)
    assert.equal(warnLog.length, 1)
    assert.include(warnLog[0], '0x99b16cbed2445ffdc34133e030cdda451bcdd73c')
    assert.include(warnLog[0], BROADCAST_TXID)
    assert.include(warnLog[0], 'status 503')
  })

  it('retries a transient registration failure until it lands', async function () {
    const registerLog: RegisterLog = {
      calls: [],
      responses: [
        { body: '<html>502</html>', ok: false, status: 502 },
        { body: [{ success: true, error: null }] }
      ]
    }
    const warnLog: string[] = []
    const quote = await makePlugin(
      okAction({ requiresRegisterTransaction: true }),
      openPaths(),
      registerLog,
      undefined,
      warnLog
    ).fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })

    await quote.approve()
    assert.equal(registerLog.calls.length, 2)
    assert.deepEqual(warnLog, [])
  })

  it('does not re-POST a hash the provider answered on', async function () {
    // A parsed rejection is the provider's answer about this hash, so retrying
    // would only be told the same thing.
    const registerLog: RegisterLog = {
      calls: [],
      responses: [
        { body: [{ success: false, error: 'txHash already registered' }] }
      ]
    }
    const warnLog: string[] = []
    const quote = await makePlugin(
      okAction({ requiresRegisterTransaction: true }),
      openPaths(),
      registerLog,
      undefined,
      warnLog
    ).fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })

    await quote.approve()
    assert.equal(registerLog.calls.length, 1)
    assert.include(warnLog[0], 'txHash already registered')
  })
})

// ---------------------------------------------------------------------------
// Venue split
//
// `isDex` is per plugin, so MoonPay Trade ships two registrations that
// partition its routes: Solana-to-Solana is the DEX half, everything else the
// CEX half. These assert the partition from both sides, and that neither side
// needs the network to decline a pair it does not own.
// ---------------------------------------------------------------------------

const SOLANA_CHAIN_ID = 1399811149
const SOL_ADDRESS = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'

const solanaWallet = (address: string = SOL_ADDRESS): EdgeCurrencyWallet =>
  makeFakeWallet({
    pluginId: 'solana',
    currencyCode: 'SOL',
    address,
    balanceMap: new Map([[null, '1000000000']])
  })

/** 0.005 SOL into USDC on Solana, the shape the live same-chain route returns. */
const solanaSameChainRequest = (): EdgeSwapRequest =>
  usdcRequest({
    fromWallet: solanaWallet(),
    fromTokenId: null,
    toWallet: solanaWallet(),
    toTokenId: USDC,
    nativeAmount: '5000000'
  })

const solanaAction = (): FakeResponse =>
  okAction({
    vmId: 'solana',
    tx: {
      base64Tx: 'AQAAAAAAAAdeadbeef',
      recentBlockhash: 'XMWMqoNf1oYxGxB8E18F7tyF3mrWPGSbbHcNd85BwSN',
      payer: SOL_ADDRESS
    },
    amountIn: makeAmount('5000000', '0x0', true),
    amountOut: makeAmount('500937', `0x${USDC}`, false),
    amountOutMin: makeAmount('498432', `0x${USDC}`, false)
  })

const solanaPaths = (): FakeResponse =>
  openPaths({
    srcToken: { decimals: 9 },
    paths: [{ chainId: SOLANA_CHAIN_ID, supportsExactAmountIn: true }]
  })

describe('mptrade isMpTradeFixedRoute', function () {
  it('is fixed only where the route settles in the user transaction', function () {
    assert.isTrue(isMpTradeFixedRoute('ethereum', 'ethereum', 'evm'))
    assert.isTrue(isMpTradeFixedRoute('solana', 'solana', 'solana'))
    // Cross-chain: delivery runs through a bridge after the user's tx.
    assert.isFalse(isMpTradeFixedRoute('ethereum', 'monero', 'evm'))
    assert.isFalse(isMpTradeFixedRoute('ethereum', 'base', 'evm'))
    assert.isFalse(isMpTradeFixedRoute('solana', 'ethereum', 'solana'))
    // Same chain, but paid through a provider deposit address.
    assert.isFalse(isMpTradeFixedRoute('sonic', 'sonic', 'alt-vm'))
  })
})

describe('mptrade isMpTradeFixedQuote', function () {
  it('is fixed on the fixed-rate flow, whatever the route', function () {
    assert.isTrue(
      isMpTradeFixedQuote('fixed-rate', 'ethereum', 'monero', 'evm')
    )
    assert.isTrue(
      isMpTradeFixedQuote('fixed-rate', 'bitcoin', 'ethereum', 'alt-vm')
    )
  })

  it('leaves the standard flow to the route', function () {
    assert.isTrue(
      isMpTradeFixedQuote('standard', 'ethereum', 'ethereum', 'evm')
    )
    assert.isFalse(isMpTradeFixedQuote('standard', 'ethereum', 'monero', 'evm'))
  })
})

describe('mptrade fetchSwapQuote fixed-rate flow', function () {
  // Each flow answers with its own amounts, which shows whose reply was quoted.
  const fixedAction = (overrides?: Partial<MpTradeAction>): FakeResponse =>
    xmrAction('35000000000', '34900000000', overrides)
  const standardAction = (): FakeResponse =>
    xmrAction('35181434000', '34829619660')

  it('quotes the guaranteed amount as fixed, in one request', async function () {
    const uriLog: string[] = []
    const quote = await makePlugin(
      { fixed: fixedAction(), standard: standardAction() },
      xmrPaths(),
      undefined,
      uriLog
    ).fetchSwapQuote(xmrRequest(), undefined, { infoPayload: {} })

    assert.deepEqual(sentFlows(uriLog), ['fixed-rate'])
    assert.equal(quote.isEstimate, false)
    // A fixed-rate reply can expect more than it guarantees.
    assert.equal(quote.toNativeAmount, '34900000000')
    assert.equal(quote.minReceiveAmount, undefined)
  })

  const retryCodes = [
    'AMOUNT_TOO_HIGH',
    'AMOUNT_TOO_LOW',
    'EXCESSIVE_FEE',
    'EXCESSIVE_RELAYER_FEE',
    'INSUFFICIENT_LIQUIDITY',
    'NO_AVAILABLE_ROUTE',
    'TOKEN_LOW_LIQUIDITY_OR_MARKET_CAP',
    'TOKEN_NOT_SUPPORTED',
    'UNSUPPORTED_NETWORK',
    'UNSUPPORTED_NETWORK_PAIR',
    'UNSUPPORTED_NETWORK_TOKEN_PAIR',
    'UNSUPPORTED_SWAP_DIRECTION'
  ]
  for (const code of retryCodes) {
    it(`falls back to an estimate on ${code}`, async function () {
      const uriLog: string[] = []
      const quote = await makePlugin(
        { fixed: errorBody(code), standard: standardAction() },
        xmrPaths(),
        undefined,
        uriLog
      ).fetchSwapQuote(xmrRequest(), undefined, { infoPayload: {} })

      assert.equal(quote.isEstimate, true)
      assert.equal(quote.toNativeAmount, '35181434000')
      assert.equal(quote.minReceiveAmount, '34829619660')

      // The retry changes the flow and nothing else.
      assert.deepEqual(sentFlows(uriLog), ['fixed-rate', 'standard'])
      const [fixed, standard] = sentActions(uriLog).map(params => {
        params.delete('flow')
        return params.toString()
      })
      assert.equal(fixed, standard)
    })
  }

  const finalReplies: Array<[string, FakeResponse]> = [
    ...[
      'AMOUNT_INVALID',
      'CROSS_VM_RECEIVER_REQUIRED',
      'GEO_BLOCKED',
      'INVALID_ADDRESS_FORMAT',
      'INVALID_AMOUNT_ZERO',
      'INVALID_API_KEY',
      'INVALID_DESTINATION_TOKEN',
      'INVALID_PARAMETER',
      'INVALID_SOURCE_TOKEN',
      'METHOD_NOT_ALLOWED',
      'MISSING_API_KEY',
      'MISSING_REQUIRED_FIELD',
      'WALLET_SCREENED'
    ].map((code): [string, FakeResponse] => [code, errorBody(code)]),
    ['INTERNAL_SERVER_ERROR', errorBody('INTERNAL_SERVER_ERROR', 'boom', 500)],
    [
      'an unpublished code with an amount message',
      errorBody('NO_QUOTE', 'Amount too high for this route')
    ],
    ['a non-JSON body', { body: '<html>502</html>', ok: false, status: 502 }],
    [
      'a zero output',
      fixedAction({ amountOutMin: makeAmount('0', '0x0', true) })
    ],
    ['an unsupported vmId', fixedAction({ vmId: 'hypercore' })],
    [
      'an unsupported execution type',
      fixedAction({ executionsType: 'GASLESS' })
    ]
  ]
  for (const [name, fixed] of finalReplies) {
    it(`does not retry ${name}`, async function () {
      const uriLog: string[] = []
      await fetchQuoteError(
        makePlugin(
          { fixed, standard: standardAction() },
          xmrPaths(),
          undefined,
          uriLog
        ),
        xmrRequest()
      )
      assert.deepEqual(sentFlows(uriLog), ['fixed-rate'])
    })
  }

  it('reports the standard error when both flows refuse', async function () {
    await expectErrorName(
      makePlugin(
        {
          fixed: errorBody('AMOUNT_TOO_HIGH'),
          standard: errorBody('NO_AVAILABLE_ROUTE')
        },
        xmrPaths()
      ),
      xmrRequest(),
      'SwapCurrencyError'
    )
  })

  it('reports the standard minimum when both flows call the amount too low', async function () {
    const error = await fetchQuoteError(
      makePlugin(
        {
          fixed: errorBody('AMOUNT_TOO_LOW', '', 400, { minAmount: 0.055 }),
          standard: errorBody('AMOUNT_TOO_LOW', '', 400, { minAmount: 0.049 })
        },
        xmrPaths()
      ),
      xmrRequest()
    )
    assert.equal((error as Error).name, 'SwapBelowLimitError')
    assert.equal((error as SwapBelowLimitError).nativeMin, '49000000000000000')
  })

  it('keeps a same-chain EVM route fixed after a fallback', async function () {
    const uriLog: string[] = []
    const quote = await makePlugin(
      { fixed: errorBody('NO_AVAILABLE_ROUTE'), standard: okAction() },
      openPaths(),
      undefined,
      uriLog
    ).fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })

    assert.deepEqual(sentFlows(uriLog), ['fixed-rate', 'standard'])
    assert.equal(quote.isEstimate, false)
    assert.equal(quote.toNativeAmount, '18964852')
    assert.equal(quote.minReceiveAmount, undefined)
  })

  it('falls back at the clamped amount on a token max request', async function () {
    const uriLog: string[] = []
    const quote = await makePlugin(
      {
        fixed: errorBody('AMOUNT_TOO_HIGH'),
        standard: okAction({
          tx: { to: ROUTER, data: '0x9be111d1', value: '0', chainId: 1 },
          amountIn: makeAmount('5000000', `0x${USDC}`, false)
        })
      },
      openPaths({ srcToken: { decimals: 6, maxAmount: '5' } }),
      undefined,
      uriLog
    ).fetchSwapQuote(
      usdcRequest({
        fromWallet: ethWallet(new Map([[USDC, '10000000']])),
        fromTokenId: USDC,
        toTokenId: USDT,
        quoteFor: 'max'
      }),
      undefined,
      { infoPayload: {} }
    )

    assert.deepEqual(sentFlows(uriLog), ['fixed-rate', 'standard'])
    assert.deepEqual(
      sentActions(uriLog).map(params => params.get('amount')),
      ['5000000', '5000000']
    )
    assert.equal(quote.fromNativeAmount, '5000000')
  })

  it('falls back in both the probe and the quote of a native EVM max', async function () {
    const uriLog: string[] = []
    await makePlugin(
      { fixed: errorBody('AMOUNT_TOO_HIGH'), standard: okAction() },
      openPaths(),
      undefined,
      uriLog
    ).fetchSwapQuote(usdcRequest({ quoteFor: 'max' }), undefined, {
      infoPayload: {}
    })
    assert.deepEqual(sentFlows(uriLog), [
      'fixed-rate',
      'standard',
      'fixed-rate',
      'standard'
    ])
  })

  it('uses the same flows for the DEX registration', async function () {
    const fixedLog: string[] = []
    await makeSolanaPlugin(
      solanaAction(),
      solanaPaths(),
      undefined,
      fixedLog
    ).fetchSwapQuote(solanaSameChainRequest(), undefined, { infoPayload: {} })
    assert.deepEqual(sentFlows(fixedLog), ['fixed-rate'])

    const fallbackLog: string[] = []
    const quote = await makeSolanaPlugin(
      { fixed: errorBody('NO_AVAILABLE_ROUTE'), standard: solanaAction() },
      solanaPaths(),
      undefined,
      fallbackLog
    ).fetchSwapQuote(solanaSameChainRequest(), undefined, { infoPayload: {} })
    assert.deepEqual(sentFlows(fallbackLog), ['fixed-rate', 'standard'])
    assert.equal(quote.isEstimate, false)
  })
})

describe('mptrade venue split', function () {
  it('publishes a centralized and a DEX swapInfo under distinct ids', function () {
    assert.equal(makePlugin(okAction()).swapInfo.isDex, false)
    assert.equal(makePlugin(okAction()).swapInfo.pluginId, 'mptrade')
    assert.equal(makeSolanaPlugin(okAction()).swapInfo.isDex, true)
    assert.equal(makeSolanaPlugin(okAction()).swapInfo.pluginId, 'mptradedefi')
    // Swap Settings and the preferred-provider picker show displayName alone.
    assert.notEqual(
      mpTradeSwapInfo.displayName,
      mpTradeDefiSwapInfo.displayName
    )
  })

  it('centralized registration declines Solana-to-Solana before any request', async function () {
    const uriLog: string[] = []
    await expectErrorName(
      makePlugin(solanaAction(), solanaPaths(), undefined, uriLog),
      solanaSameChainRequest(),
      'SwapCurrencyError'
    )
    assert.deepEqual(uriLog, [])
  })

  it('DEX registration declines an EVM route before any request', async function () {
    const uriLog: string[] = []
    await expectErrorName(
      makeSolanaPlugin(okAction(), openPaths(), undefined, uriLog),
      usdcRequest(),
      'SwapCurrencyError'
    )
    assert.deepEqual(uriLog, [])
  })

  it('DEX registration declines a Solana cross-chain route before any request', async function () {
    // A Solana source into another chain releases funds through a bridge, so
    // it belongs to the centralized half even though the payload is identical.
    const uriLog: string[] = []
    await expectErrorName(
      makeSolanaPlugin(solanaAction(), solanaPaths(), undefined, uriLog),
      usdcRequest({
        fromWallet: solanaWallet(),
        fromTokenId: null,
        nativeAmount: '5000000'
      }),
      'SwapCurrencyError'
    )
    assert.deepEqual(uriLog, [])
  })

  it('DEX registration builds a fixed Solana-to-Solana quote under its own id', async function () {
    const quote = await makeSolanaPlugin(
      solanaAction(),
      solanaPaths()
    ).fetchSwapQuote(solanaSameChainRequest(), undefined, { infoPayload: {} })

    assert.equal(quote.pluginId, 'mptradedefi')
    assert.equal(quote.swapInfo.isDex, true)
    assert.equal(quote.fromNativeAmount, '5000000')
    assert.equal(quote.toNativeAmount, '498432')
    assert.equal(quote.isEstimate, false)
    assert.equal(quote.minReceiveAmount, undefined)
  })

  it('records the quoting registration on the saved action', function () {
    const spendInfo = makeMpTradeSpendInfo({
      action: makeAction({
        vmId: 'solana',
        tx: {
          base64Tx: 'AQAAAAAAAAdeadbeef',
          recentBlockhash: 'XMWMqoNf1oYxGxB8E18F7tyF3mrWPGSbbHcNd85BwSN',
          payer: SOL_ADDRESS
        },
        amountIn: makeAmount('5000000', '0x0', true)
      }),
      flow: 'standard',
      swapInfo: mpTradeDefiSwapInfo,
      fromPluginId: 'solana',
      toPluginId: 'solana',
      fromTokenId: null,
      toTokenId: 'solana-usdc',
      fromAddress: SOL_ADDRESS,
      toAddress: SOL_ADDRESS,
      toWalletId: 'wallet-sol'
    })

    const savedAction = spendInfo.savedAction
    assert.isNotNull(savedAction)
    if (savedAction != null && savedAction.actionType === 'swap') {
      // Tx history attributes the swap to the DEX entry, not the CEX one.
      assert.deepEqual(savedAction.swapInfo, mpTradeDefiSwapInfo)
    }
  })
})

// ---------------------------------------------------------------------------
// Slippage tiering
//
// The quote publishes `amountOutMin`, so the slippage band is the difference
// between what Edge can guarantee and what the route is expected to deliver.
// These assert the band that actually reaches `getAction`, not just the helper.
// ---------------------------------------------------------------------------

/** The `slippage` query param on the getAction request the plugin sent. */
const sentSlippage = (uriLog: string[]): string | null => {
  const actionUri = uriLog.find(uri => uri.includes('/getAction'))
  if (actionUri == null) return null
  return new URL(actionUri).searchParams.get('slippage')
}

describe('mptrade slippage tiers', function () {
  it('uses the stable band when both legs are stablecoins', async function () {
    const uriLog: string[] = []
    await makePlugin(
      okAction({
        amountIn: makeAmount('100000000', `0x${USDC}`, false),
        amountOut: makeAmount('99900000', `0x${USDT}`, false),
        amountOutMin: makeAmount('99800000', `0x${USDT}`, false)
      }),
      openPaths({ srcToken: { decimals: 6 } }),
      undefined,
      uriLog
    ).fetchSwapQuote(
      usdcRequest({
        fromWallet: ethWallet(new Map([[USDC, '100000000']])),
        fromTokenId: USDC,
        toTokenId: USDT,
        nativeAmount: '100000000'
      }),
      undefined,
      { infoPayload: {} }
    )

    assert.equal(sentSlippage(uriLog), '10')
  })

  it('uses the major band for a major-to-stable route', async function () {
    const uriLog: string[] = []
    await makePlugin(
      okAction(),
      openPaths(),
      undefined,
      uriLog
    ).fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })

    // ETH is a major and USDC a stable, so the looser of the two legs wins.
    assert.equal(sentSlippage(uriLog), '50')
  })

  it('uses the long-tail band when either leg is untiered', async function () {
    const uriLog: string[] = []
    await makePlugin(
      okAction({
        amountOut: makeAmount('5000000', `0x${LONGTAIL}`, false),
        amountOutMin: makeAmount('4950000', `0x${LONGTAIL}`, false)
      }),
      openPaths(),
      undefined,
      uriLog
    ).fetchSwapQuote(usdcRequest({ toTokenId: LONGTAIL }), undefined, {
      infoPayload: {}
    })

    assert.equal(sentSlippage(uriLog), '100')
  })

  it('lets the info server retune a band without an app release', async function () {
    const uriLog: string[] = []
    await makePlugin(okAction(), openPaths(), undefined, uriLog).fetchSwapQuote(
      usdcRequest(),
      undefined,
      {
        infoPayload: { slippageBps: { major: 25 } }
      }
    )

    assert.equal(sentSlippage(uriLog), '25')
  })

  it('falls back to the built-in tiers on a malformed payload', function () {
    const tiers = resolveSlippageTiers({ slippageBps: 'nonsense' })

    assert.deepEqual(tiers, { stable: 10, major: 50, default: 100 })
  })

  it('takes the looser leg when the two legs differ', function () {
    const tiers = resolveSlippageTiers({})
    const request: Pick<
      EdgeSwapRequestPlugin,
      'fromCurrencyCode' | 'toCurrencyCode'
    > = {
      fromCurrencyCode: 'USDC',
      toCurrencyCode: 'PEPE'
    }

    assert.equal(resolveSlippageBps(request, tiers), 100)
  })
})
