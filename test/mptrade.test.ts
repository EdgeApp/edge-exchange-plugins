import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest,
  EdgeTransaction,
  InsufficientFundsError,
  SwapBelowLimitError
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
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
// A HyperCore route in the shape live getAction returns: a `sendAsset` from
// the spot balance to a Relay deposit address's perp balance.
const HYPERCORE_DEPOSIT = '0xdf1a80dc7f9525414c389ed10ec1da690d9e3dea'
const HYPERCORE_USDC_ID = '6d1e7cde53ba9467b783cb7c530ce054'
const HYPERCORE_USDC = `0x${HYPERCORE_USDC_ID}`
const HYPERCORE_TX = {
  type: 'sendAsset',
  destination: HYPERCORE_DEPOSIT,
  amount: '5.0',
  chainId: 1337,
  sourceDex: 'spot',
  destinationDex: '',
  token: `USDC:${HYPERCORE_USDC}`,
  fromSubAccount: ''
}
const STAND_IN_TXID = 'hypercore-nonce-1700000000000'
const RECIPIENT = '0x1234567890123456789012345678901234567890'

const makeAmount = (
  amount: string,
  address: string,
  isNative: boolean,
  decimals?: number
): MpTradeAction['amountIn'] => ({
  amount,
  address,
  isNative,
  decimals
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
          'https://explorer.swaps.xyz/tx/0x99b16cbed2445ffdc34133e030cdda451bcdd73c',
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

  it('pays the deposit address with a sendAsset on a hypercore route', function () {
    const spendInfo = makeMpTradeSpendInfo({
      action: makeAction({
        vmId: 'hypercore',
        tx: HYPERCORE_TX,
        amountIn: makeAmount('500000000', HYPERCORE_USDC, false, 8)
      }),
      swapInfo: mpTradeSwapInfo,
      fromPluginId: 'hypercore',
      toPluginId: 'arbitrum',
      fromTokenId: USDC,
      toTokenId: USDC,
      fromAddress: SENDER,
      toAddress: SENDER,
      toWalletId: 'wallet-arbitrum'
    })

    assert.deepEqual(spendInfo.spendTargets, [
      { nativeAmount: '500000000', publicAddress: HYPERCORE_DEPOSIT }
    ])
    assert.deepEqual(spendInfo.memos, [])
    assert.deepEqual(spendInfo.otherParams, { destinationDex: '' })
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
  [HYPERCORE_USDC_ID]: {
    currencyCode: 'USDC',
    contractAddress: HYPERCORE_USDC
  },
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
  actionResponse: FakeResponse,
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
      uri.includes('/getPaths') ? pathsResponse : actionResponse
    )
  }
})

const makePluginOpts = (
  response: FakeResponse,
  pathsResponse: FakeResponse,
  registerLog?: RegisterLog,
  uriLog?: string[],
  warnLog?: string[]
): EdgeCorePluginOptions =>
  (({
    io: makeFakeIo(response, pathsResponse, registerLog, uriLog),
    initOptions: { apiKey: 'test-key' },
    log: Object.assign(
      (...args: unknown[]) => {
        warnLog?.push(`info: ${args.map(String).join(' ')}`)
      },
      {
        warn(...args: unknown[]) {
          warnLog?.push(args.map(String).join(' '))
        }
      }
    )
  } as unknown) as EdgeCorePluginOptions)

/** The centralized registration, which quotes every route but Solana-to-Solana. */
const makePlugin = (
  response: FakeResponse,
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
  response: FakeResponse,
  pathsResponse: FakeResponse = openPaths(),
  registerLog?: RegisterLog,
  uriLog?: string[]
): EdgeSwapPlugin =>
  makeMpTradeDefiPlugin(
    makePluginOpts(response, pathsResponse, registerLog, uriLog)
  )

/** A getAction error body: `{ success: false, error: { code, message } }`. */
const errorBody = (code: string, message = '', status = 400): FakeResponse => ({
  body: { success: false, error: { code, message } },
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

/** Paths that reach one destination chain, for routes off Ethereum mainnet. */
const pathsTo = (chainId: number): FakeResponse =>
  openPaths({
    paths: [
      {
        chainId,
        tokens: 'all',
        supportsExactAmountIn: true,
        supportsExactAmountOut: true,
        amountLimits: { minAmount: null, maxAmount: null }
      }
    ]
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

const hypercoreWallet = (spendLog?: EdgeSpendInfo[]): EdgeCurrencyWallet =>
  makeFakeWallet({
    pluginId: 'hypercore',
    currencyCode: 'HYPE',
    address: SENDER,
    balanceMap: new Map([[HYPERCORE_USDC_ID, '1000000000']]),
    spendLog
  })

/** HyperCore USDC to Arbitrum USDC, the route live getAction serves. */
const hypercoreRequest = (
  overrides: Partial<EdgeSwapRequest> & { spendLog?: EdgeSpendInfo[] } = {}
): EdgeSwapRequest => {
  const { spendLog, ...rest } = overrides
  return {
    fromWallet: hypercoreWallet(spendLog),
    fromTokenId: HYPERCORE_USDC_ID,
    toWallet: makeFakeWallet({
      pluginId: 'arbitrum',
      currencyCode: 'ETH',
      address: SENDER,
      evmChainId: 42161
    }),
    toTokenId: USDC,
    nativeAmount: '5000000',
    quoteFor: 'from',
    ...rest
  }
}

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

const okEvmTx = {
  to: ROUTER,
  data: '0x9be111d1deadbeef',
  value: '10000000000000000',
  chainId: 1
}

// An otherwise-valid getAction success body, reused by the success-guard tests.
const okAction = (overrides: Partial<MpTradeAction> = {}): FakeResponse => ({
  body: {
    tx: okEvmTx,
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

  it('throws SwapAboveLimitError before getAction when over the route maximum', async function () {
    // 0.01 ETH against a 0.001 ETH ceiling.
    await expectErrorName(
      makePlugin(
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
        })
      ),
      usdcRequest(),
      'SwapAboveLimitError'
    )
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

  it('scales HyperCore limits by the wallet decimals when getPaths omits them', async function () {
    // The live API leaves `srcToken.decimals` out for HyperCore tokens. The
    // fake USDC has 6 decimals, so a 10 USDC floor is 10000000.
    await expectErrorName(
      makePlugin(
        okAction(),
        openPaths({
          srcToken: { decimals: undefined, minAmount: '10', maxAmount: null },
          paths: [
            { chainId: 42161, tokens: 'all', supportsExactAmountIn: true }
          ]
        })
      ),
      hypercoreRequest(),
      'SwapBelowLimitError'
    )
  })

  it('rejects other sources when getPaths omits their decimals', async function () {
    await makePlugin(
      okAction(),
      openPaths({
        srcToken: { decimals: undefined, minAmount: '0.05', maxAmount: null },
        paths: [{ chainId: 1, supportsExactAmountIn: true }]
      })
    )
      .fetchSwapQuote(
        usdcRequest({ nativeAmount: '40000000000000000' }),
        undefined,
        { infoPayload: {} }
      )
      .then(
        () => assert.fail('expected an error'),
        (error: unknown) => assert.match(String(error), /no source decimals/)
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
    // explicit over-limit amount is an error.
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
  it('reports the status and text of a reply that is not JSON', async function () {
    const page = { body: '<html>Bad gateway</html>', ok: false, status: 502 }
    for (const [endpoint, plugin] of [
      ['getPaths', makePlugin(okAction(), page)],
      ['getAction', makePlugin(page)]
    ] as const) {
      const error = await plugin
        .fetchSwapQuote(usdcRequest(), undefined, { infoPayload: {} })
        .catch((error: unknown) => error)
      assert.equal(
        (error as Error).message,
        `MoonPay Trade ${endpoint} failed with status 502: <html>Bad gateway</html>`
      )
    }
  })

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

/** A valid getAction body for `hypercoreRequest`. */
const hypercoreAction = (
  overrides: Partial<MpTradeAction> = {}
): FakeResponse =>
  okAction({
    vmId: 'hypercore',
    tx: HYPERCORE_TX,
    amountIn: makeAmount('5000000', HYPERCORE_USDC, false, 6),
    ...overrides
  })

describe('mptrade fetchSwapQuote success-response guards', function () {
  /** Expects one logged refusal of a quote that names the given values. */
  const expectLoggedRefusal = async (
    action: FakeResponse,
    paths: FakeResponse,
    request: EdgeSwapRequest,
    values: string[]
  ): Promise<void> => {
    const warnLog: string[] = []
    await expectErrorName(
      makePlugin(action, paths, undefined, undefined, warnLog),
      request,
      'SwapCurrencyError'
    )
    assert.equal(warnLog.length, 1)
    for (const value of values) assert.include(warnLog[0], value)
  }

  it('rejects a calldata action for a HyperCore source', async function () {
    await expectLoggedRefusal(
      hypercoreAction({ vmId: 'evm', tx: okEvmTx }),
      pathsTo(42161),
      hypercoreRequest(),
      ['vmId evm', 'hypercore source']
    )
  })

  it('rejects a HyperCore action priced in another token', async function () {
    await expectLoggedRefusal(
      hypercoreAction({
        amountIn: makeAmount('5000000', `0x${USDT}`, false, 6)
      }),
      pathsTo(42161),
      hypercoreRequest(),
      ['source token', USDT, HYPERCORE_USDC]
    )
  })

  it('rejects a hypercore route (vmId) from another chain with SwapCurrencyError', async function () {
    // Only the HyperCore engine can sign a hypercore action.
    await expectErrorName(
      makePlugin(okAction({ vmId: 'hypercore' })),
      usdcRequest(),
      'SwapCurrencyError'
    )
  })

  it('rejects a hypercore action scaled by other decimals', async function () {
    // The fake USDC has 6 decimals, so `5.0` is 5000000, not 500000000.
    await expectLoggedRefusal(
      okAction({
        vmId: 'hypercore',
        tx: HYPERCORE_TX,
        amountIn: makeAmount('500000000', HYPERCORE_USDC, false, 8)
      }),
      pathsTo(42161),
      hypercoreRequest({ nativeAmount: '500000000' }),
      ['sends 5.0', '500000000']
    )
  })

  it('rejects a hypercore action that sends another token', async function () {
    await expectLoggedRefusal(
      okAction({
        vmId: 'hypercore',
        tx: { ...HYPERCORE_TX, token: `USDT0:0x${USDT}` },
        amountIn: makeAmount('5000000', HYPERCORE_USDC, false, 6)
      }),
      pathsTo(42161),
      hypercoreRequest(),
      ['sends token', USDT, HYPERCORE_USDC]
    )
  })

  it('rejects a HyperCore action it cannot sign as described', async function () {
    // The engine sends spot balances with `sendAsset`, and nothing else:
    for (const change of [{ sourceDex: '' }, { type: 'usdSend' }]) {
      await makePlugin(
        hypercoreAction({ tx: { ...HYPERCORE_TX, ...change } }),
        pathsTo(42161)
      )
        .fetchSwapQuote(hypercoreRequest(), undefined, { infoPayload: {} })
        .then(
          () => assert.fail('expected a TypeError'),
          (error: unknown) => assert.equal((error as Error).name, 'TypeError')
        )
    }
  })

  it('rejects a HyperCore payout in another token', async function () {
    await expectLoggedRefusal(
      okAction({
        amountOut: makeAmount('997000000', `0x${USDT}`, false, 6)
      }),
      pathsTo(1337),
      usdcRequest({
        toWallet: hypercoreWallet(),
        toTokenId: HYPERCORE_USDC_ID
      }),
      ['payout token', USDT, HYPERCORE_USDC]
    )
  })

  it('rejects the native asset in place of a HyperCore token', async function () {
    const native = '0x0000000000000000000000000000000000000000'
    await expectLoggedRefusal(
      hypercoreAction({ amountIn: makeAmount('5000000', native, true, 6) }),
      pathsTo(42161),
      hypercoreRequest(),
      ['source token', HYPERCORE_USDC]
    )
    await expectLoggedRefusal(
      okAction({ amountOut: makeAmount('997000000', native, true, 6) }),
      pathsTo(1337),
      usdcRequest({
        toWallet: hypercoreWallet(),
        toTokenId: HYPERCORE_USDC_ID
      }),
      ['payout token', HYPERCORE_USDC]
    )
  })

  it('rejects a HyperCore payout scaled by other decimals', async function () {
    await expectLoggedRefusal(
      okAction({
        amountOut: makeAmount('997000000', HYPERCORE_USDC, false, 8)
      }),
      pathsTo(1337),
      usdcRequest({
        toWallet: hypercoreWallet(),
        toTokenId: HYPERCORE_USDC_ID
      }),
      ['info: ', 'payout decimals 8', 'wallet decimals 6']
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

  it('builds a sendAsset quote for a HyperCore source', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await makePlugin(
      okAction({
        vmId: 'hypercore',
        tx: HYPERCORE_TX,
        amountIn: makeAmount('5000000', HYPERCORE_USDC, false, 6),
        amountOut: makeAmount('4838720', `0x${USDC}`, false, 6),
        amountOutMin: makeAmount('4790332', `0x${USDC}`, false, 6)
      }),
      pathsTo(42161)
    ).fetchSwapQuote(hypercoreRequest({ spendLog }), undefined, {
      infoPayload: {}
    })

    assert.equal(quote.fromNativeAmount, '5000000')
    assert.equal(quote.toNativeAmount, '4790332')
    const [spendInfo] = spendLog
    assert.deepEqual(spendInfo.spendTargets, [
      { nativeAmount: '5000000', publicAddress: HYPERCORE_DEPOSIT }
    ])
    assert.deepEqual(spendInfo.otherParams, { destinationDex: '' })
  })

  it('matches HyperCore token ids whatever their case', async function () {
    const token = HYPERCORE_USDC.toUpperCase().replace('0X', '0x')
    const quote = await makePlugin(
      hypercoreAction({
        tx: { ...HYPERCORE_TX, token: `USDC:${token}` },
        amountIn: makeAmount('5000000', token, false, 6)
      }),
      pathsTo(42161)
    ).fetchSwapQuote(hypercoreRequest(), undefined, { infoPayload: {} })
    assert.equal(quote.fromNativeAmount, '5000000')
  })

  it('builds a quote sending and receiving native HYPE', async function () {
    const native = '0x0000000000000000000000000000000000000000'
    const fromWallet = makeFakeWallet({
      pluginId: 'hypercore',
      currencyCode: 'HYPE',
      address: SENDER,
      balanceMap: new Map([[null, '9000000000000000000']])
    })
    const sent = await makePlugin(
      hypercoreAction({
        tx: { ...HYPERCORE_TX, amount: '1.5', token: 'HYPE:0x0d01dc56' },
        amountIn: makeAmount('1500000000000000000', native, true, 18)
      }),
      pathsTo(42161)
    ).fetchSwapQuote(
      hypercoreRequest({
        fromWallet,
        fromTokenId: null,
        nativeAmount: '1500000000000000000'
      }),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(sent.fromNativeAmount, '1500000000000000000')

    const received = await makePlugin(
      okAction({
        amountOut: makeAmount('2000000000000000000', native, true, 18),
        amountOutMin: makeAmount('1900000000000000000', native, true, 18)
      }),
      pathsTo(1337)
    ).fetchSwapQuote(
      usdcRequest({ toWallet: hypercoreWallet(), toTokenId: null }),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(received.toNativeAmount, '1900000000000000000')
  })

  it('quotes the amount a route takes when it is below the request', async function () {
    const quote = await makePlugin(
      hypercoreAction(),
      pathsTo(42161)
    ).fetchSwapQuote(hypercoreRequest({ nativeAmount: '5000001' }), undefined, {
      infoPayload: {}
    })
    assert.equal(quote.fromNativeAmount, '5000000')
  })

  it('builds a quote paying out to HyperCore', async function () {
    const quote = await makePlugin(
      okAction({
        amountOut: makeAmount('997000000', HYPERCORE_USDC, false, 6),
        amountOutMin: makeAmount('997000000', HYPERCORE_USDC, false, 6)
      }),
      pathsTo(1337)
    ).fetchSwapQuote(
      usdcRequest({
        toWallet: hypercoreWallet(),
        toTokenId: HYPERCORE_USDC_ID
      }),
      undefined,
      {
        infoPayload: {}
      }
    )
    assert.equal(quote.toNativeAmount, '997000000')
  })

  it('looks a HyperCore destination up in the route token list', async function () {
    // Live getPaths returns no paths when `dstToken` names a HyperCore token,
    // so the request leaves it off and the listed tokens decide.
    const uriLog: string[] = []
    const listing = (address: string): FakeResponse =>
      openPaths({
        paths: [
          {
            chainId: 1337,
            tokens: [{ address, symbol: 'USDC', decimals: 8 }],
            supportsExactAmountIn: true
          }
        ]
      })
    const quote = await makePlugin(
      okAction({
        amountOut: makeAmount('997000000', HYPERCORE_USDC, false, 6),
        amountOutMin: makeAmount('997000000', HYPERCORE_USDC, false, 6)
      }),
      listing(HYPERCORE_USDC),
      undefined,
      uriLog
    ).fetchSwapQuote(
      usdcRequest({
        toWallet: hypercoreWallet(),
        toTokenId: HYPERCORE_USDC_ID
      }),
      undefined,
      {
        infoPayload: {}
      }
    )
    assert.equal(quote.toNativeAmount, '997000000')
    const pathsUri = uriLog.find(uri => uri.includes('/getPaths')) ?? ''
    assert.notInclude(pathsUri, 'dstToken')

    await expectErrorName(
      makePlugin(
        okAction(),
        listing('0x2222222222222222222222222222222222222222')
      ),
      usdcRequest({
        toWallet: hypercoreWallet(),
        toTokenId: HYPERCORE_USDC_ID
      }),
      'SwapCurrencyError'
    )
  })

  it('builds a quote for an alt-vm source', async function () {
    // A litecoin source pays a deposit address; there is no router to approve
    // and no calldata to attach.
    const litecoin = makeFakeWallet({
      pluginId: 'litecoin',
      currencyCode: 'LTC',
      address: 'ltc1qexample',
      balanceMap: new Map([[null, '1000000000']])
    })
    const quote = await makePlugin(
      okAction({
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
      }),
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
    assert.equal(quote.toNativeAmount, '44294610')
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

    const amounts = uriLog
      .filter(uri => uri.includes('/getAction'))
      .map(uri => new URL(uri).searchParams.get('amount'))
    assert.deepEqual(amounts, ['1000000000000000000', '1000000000000000000'])
    // The stubbed route takes less than that:
    assert.equal(quote.fromNativeAmount, '10000000000000000')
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
    assert.include(warnLog[0], 'after 5 attempts')
    assert.include(warnLog[0], 'status 503: <html>503</html>')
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

  /**
   * Approves a HyperCore swap whose send returns a stand-in txid. The wallet
   * history answers with `histories` in turn, and the last one repeats.
   */
  const approveStandIn = async (
    histories: Array<() => Array<Partial<EdgeTransaction>>>,
    warnLog: string[] = [],
    historyLog: object[] = []
  ): Promise<RegisterLog> => {
    const registerLog: RegisterLog = { calls: [] }
    const fromWallet: any = hypercoreWallet()
    fromWallet.broadcastTx = async (tx: EdgeTransaction) => ({
      ...tx,
      date: 1700000000,
      txid: STAND_IN_TXID
    })
    fromWallet.getTransactions = async (opts: object) => {
      historyLog.push(opts)
      // Slower than `approve`, which must not wait for the history:
      await new Promise(resolve => setTimeout(resolve, 20))
      return (histories.length > 1 ? histories.shift() : histories[0])?.()
    }
    const quote = await makePlugin(
      hypercoreAction({ requiresRegisterTransaction: true }),
      pathsTo(42161),
      registerLog,
      undefined,
      warnLog
    ).fetchSwapQuote(hypercoreRequest({ fromWallet }), undefined, {
      infoPayload: {}
    })
    const result = await quote.approve()
    assert.equal(result.transaction.txid, STAND_IN_TXID)
    assert.deepEqual(registerLog.calls, [])
    return registerLog
  }

  /** Lets work that outlives `approve` finish. */
  const waitFor = async (check: () => boolean): Promise<void> => {
    while (!check()) await new Promise(resolve => setTimeout(resolve, 10))
  }

  it('registers the ledger hash of a stand-in HyperCore txid', async function () {
    this.timeout(10000)
    const registerLog = await approveStandIn([
      () => [{ txid: STAND_IN_TXID, otherParams: {} }],
      () => [
        { txid: '0xother', otherParams: { explorerPath: '0xother' } },
        { txid: STAND_IN_TXID, otherParams: { explorerPath: '0xledger' } }
      ]
    ])
    await waitFor(() => registerLog.calls.length > 0)
    assert.deepEqual(registerLog.calls, [
      {
        txId: '0x99b16cbed2445ffdc34133e030cdda451bcdd73c',
        txHash: '0xledger'
      }
    ])
  })

  it('reads only the recent history for a stand-in txid', async function () {
    const historyLog: object[] = []
    const registerLog = await approveStandIn(
      [
        () => [
          { txid: STAND_IN_TXID, otherParams: { explorerPath: '0xledger' } }
        ]
      ],
      [],
      historyLog
    )
    await waitFor(() => registerLog.calls.length > 0)
    // One day before the date of the send:
    assert.deepEqual(historyLog, [
      { startDate: new Date(1699913600000), tokenId: HYPERCORE_USDC_ID }
    ])
  })

  it('looks again after a failed or blank history entry', async function () {
    this.timeout(15000)
    const registerLog = await approveStandIn([
      () => {
        throw new Error('disk error')
      },
      () => [{ txid: STAND_IN_TXID, otherParams: { explorerPath: ' ' } }],
      () => [{ txid: STAND_IN_TXID, otherParams: { explorerPath: '0xledger' } }]
    ])
    await waitFor(() => registerLog.calls.length > 0)
    assert.deepEqual(registerLog.calls, [
      {
        txId: '0x99b16cbed2445ffdc34133e030cdda451bcdd73c',
        txHash: '0xledger'
      }
    ])
  })

  it('logs a stand-in HyperCore txid that never gets a hash', async function () {
    const realNow = Date.now
    let offset = 0
    Date.now = () => realNow() + offset
    try {
      const warnLog: string[] = []
      const registerLog = await approveStandIn(
        [
          () => {
            offset = 61000
            return [{ txid: STAND_IN_TXID, otherParams: {} }]
          }
        ],
        warnLog
      )
      await waitFor(() => warnLog.length > 0)
      assert.deepEqual(registerLog.calls, [])
      assert.include(warnLog[0], '0x99b16cbed2445ffdc34133e030cdda451bcdd73c')
      assert.include(warnLog[0], STAND_IN_TXID)
      assert.include(warnLog[0], 'after 1 attempts')
    } finally {
      Date.now = realNow
    }
  })

  it('leaves room for a fee in the token on a max HyperCore swap', async function () {
    const uriLog: string[] = []
    const fromWallet: any = hypercoreWallet()
    const { makeSpend } = fromWallet
    let failed = false
    fromWallet.makeSpend = async (spendInfo: EdgeSpendInfo) => {
      if (!failed) {
        failed = true
        throw new InsufficientFundsError({
          tokenId: HYPERCORE_USDC_ID,
          networkFee: '1000000'
        })
      }
      return makeSpend(spendInfo)
    }
    await makePlugin(
      hypercoreAction(),
      pathsTo(42161),
      undefined,
      uriLog
    ).fetchSwapQuote(
      hypercoreRequest({ fromWallet, quoteFor: 'max' }),
      undefined,
      { infoPayload: {} }
    )
    const amounts = uriLog
      .filter(uri => uri.includes('/getAction'))
      .map(uri => new URL(uri).searchParams.get('amount'))
    assert.deepEqual(amounts, ['1000000000', '999000000'])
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
