/**
 * Acceptance tests for the HoudiniSwap plugin.
 *
 * Runs the real `makeHoudiniPlugin` quote -> create-exchange flow. Every
 * Houdini API response is cached to disk (`test/houdiniFixtures/`) on first
 * fetch and replayed afterwards, so repeat runs make zero live calls and stay
 * inside the partner API budget (5/min, 20/hr, 50/day quotes; 1/min, 5/hr,
 * 10/day exchanges). On a live first run, a single backoff retry handles the
 * 1-per-minute exchange limit.
 *
 * Live re-recording needs credentials in `testconfig.json` -> `HOUDINI_INIT`,
 * the same way other partners are wired; cached replays run with placeholder
 * credentials (the fixture key ignores headers). The on-device pieces a swap
 * quote does not depend on (address derivation, `makeSpend`) are stubbed; the
 * tests exercise asset resolution, quoting (both directions), order creation
 * (including a destination tag), and `SwapOrder` construction.
 *
 * The info server's asset table is served from a committed snapshot
 * (`houdiniFixtures/houdiniAssets.json`) rather than recorded, so the ids it
 * holds stay the ones the recorded quotes were made with.
 */
import { expect } from 'chai'
import { makeConfig } from 'cleaner-config'
import { createHash } from 'crypto'
import {
  EdgeAddress,
  EdgeCurrencyWallet,
  EdgeMemo,
  EdgeSwapQuote,
  EdgeSwapRequest
} from 'edge-core-js/types'
import fs from 'fs'
import { describe, it } from 'mocha'
import path from 'path'

import {
  makeHoudiniPlugin,
  quoteValidUntilMs,
  rateLimitDelayMs
} from '../src/swap/central/houdini'
import { INFO_SERVERS } from '../src/util/utils'
import { asTestConfig } from './testconfig'

const config = makeConfig(asTestConfig, './testconfig.json')

const FIXTURE_DIR = path.join(__dirname, 'houdiniFixtures')
const ASSET_TABLE_FIXTURE = path.join(FIXTURE_DIR, 'houdiniAssets.json')

interface CachedResponse {
  status: number
  ok: boolean
  body: string
}

interface FetchResponseLike {
  ok: boolean
  status: number
  json: () => Promise<unknown>
  text: () => Promise<string>
}

const sleep = async (ms: number): Promise<void> =>
  await new Promise(resolve => setTimeout(resolve, ms))

const fixturePath = (method: string, url: string, body: string): string => {
  const hash = createHash('sha256')
    .update(`${method} ${url} ${body}`)
    .digest('hex')
    .slice(0, 24)
  return path.join(FIXTURE_DIR, `${hash}.json`)
}

const toResponse = (cached: CachedResponse): FetchResponseLike => ({
  ok: cached.ok,
  status: cached.status,
  json: async () => JSON.parse(cached.body),
  text: async () => cached.body
})

/** The last create-exchange request body, for asserting what went out. */
interface ExchangeCapture {
  body?: string
}

/**
 * Disk-caching fetch. Replays a saved fixture when present; otherwise hits the
 * live API, persists the response, and retries once on a rate-limit response
 * after the server-reported backoff.
 */
const makeCachingFetch = (exchange: ExchangeCapture) => async (
  url: string,
  opts: {
    method?: string
    headers?: { [key: string]: string }
    body?: string
  } = {}
): Promise<FetchResponseLike> => {
  if (url.endsWith('/v1/houdiniAssets')) {
    return toResponse({
      status: 200,
      ok: true,
      body: fs.readFileSync(ASSET_TABLE_FIXTURE, 'utf8')
    })
  }

  const method = opts.method ?? 'GET'
  const body = opts.body ?? ''
  if (method === 'POST' && url.endsWith('/exchanges')) {
    exchange.body = body
  }
  const file = fixturePath(method, url, body)

  if (fs.existsSync(file)) {
    const cached: CachedResponse = JSON.parse(fs.readFileSync(file, 'utf8'))
    return toResponse(cached)
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const live = await fetch(url, {
      method,
      headers: opts.headers,
      body: opts.body
    })
    const text = await live.text()

    if (live.status === 429 || text.includes('RATE_LIMIT_EXCEEDED')) {
      let retryAfter = 15
      try {
        retryAfter = JSON.parse(text).retryAfter ?? 15
      } catch (error: unknown) {}
      if (attempt === 0) {
        await sleep((retryAfter + 2) * 1000)
        continue
      }
    }

    const cached: CachedResponse = {
      status: live.status,
      ok: live.ok,
      body: text
    }
    fs.mkdirSync(FIXTURE_DIR, { recursive: true })
    fs.writeFileSync(file, JSON.stringify(cached, null, 2))
    return toResponse(cached)
  }
  throw new Error('Unreachable')
}

const fakeLog = Object.assign(() => {}, {
  warn: () => {},
  error: () => {},
  crash: async () => {},
  breadcrumb: () => {}
})

/**
 * No `networkLocation`, so a plugin that reads the contract address from it
 * instead of resolving the `tokenId` fails these tests.
 */
interface FakeToken {
  currencyCode: string
  denominations: Array<{ name: string; multiplier: string }>
}

// Records the last spend the plugin built, so the tests can prove the order's
// deposit address and swap action landed on the transaction.
interface SpendCapture {
  depositAddress?: string
  nativeAmount?: string
  memos?: EdgeMemo[]
  savedAction?: unknown
  /** The spendInfo `getMaxSwappable` priced, so the probe can be asserted. */
  maxSpendInfo?: { skipChecks?: boolean }
}

const makeFakeWallet = (
  params: {
    pluginId: string
    currencyCode: string
    decimals: number
    address: string
    tokens?: { [tokenId: string]: FakeToken }
    /** Native balance, for the `max` path that sizes a quote off it. */
    balance?: string
    /**
     * What `getMaxSpendable` reports, when it differs from the balance. A real
     * engine subtracts the network fee here, which is what lets a max swap off
     * an above-limit balance land inside the route's range.
     */
    maxSpendable?: string
    /** Set on an EVM chain, which is what makes a dex route executable. */
    evmChainId?: number
    /** What `getAddresses` reports, when the wallet holds several kinds. */
    addresses?: EdgeAddress[]
  },
  capture: SpendCapture
): EdgeCurrencyWallet => {
  const {
    pluginId,
    currencyCode,
    decimals,
    address,
    tokens = {},
    balance = '0',
    maxSpendable = balance,
    evmChainId,
    addresses = [
      { publicAddress: address, addressType: 'publicAddress' },
      { publicAddress: address, addressType: 'transparentAddress' }
    ]
  } = params
  const multiplier = `1${'0'.repeat(decimals)}`
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier }],
    evmChainId
  }
  const wallet = {
    id: `${pluginId}-wallet`,
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens: tokens },
    balanceMap: new Map([[null, balance]]),
    // The whole balance is spendable; these tests care about how many calls
    // the max path makes, not about fee arithmetic. The spend-to-self guard
    // mirrors an EVM engine, where the public key IS the address: without
    // `skipChecks` on the probe, that engine rejects the max-sizing spend and
    // the error escapes `getMaxSwappable`.
    getMaxSpendable: async (spendInfo: {
      skipChecks?: boolean
      spendTargets: Array<{ publicAddress: string }>
    }) => {
      capture.maxSpendInfo = spendInfo
      const { skipChecks = false } = spendInfo
      for (const spendTarget of spendInfo.spendTargets) {
        if (!skipChecks && spendTarget.publicAddress === address) {
          throw new Error('SpendToSelfError')
        }
      }
      return maxSpendable
    },
    getAddresses: async () => addresses,
    makeSpend: async (spendInfo: {
      tokenId: string | null
      spendTargets: Array<{ nativeAmount: string; publicAddress: string }>
      memos?: EdgeMemo[]
      savedAction: unknown
    }) => {
      capture.depositAddress = spendInfo.spendTargets[0].publicAddress
      capture.nativeAmount = spendInfo.spendTargets[0].nativeAmount
      capture.memos = spendInfo.memos
      capture.savedAction = spendInfo.savedAction
      return {
        savedAction: spendInfo.savedAction,
        nativeAmount: `-${spendInfo.spendTargets[0].nativeAmount}`,
        networkFee: '0',
        tokenId: spendInfo.tokenId,
        currencyCode,
        metadata: {}
      }
    },
    // Enough of the signing surface for `approve` to run to its end:
    signTx: async (tx: object) => tx,
    broadcastTx: async (tx: object) => ({ ...tx, txid: '0xtxhash' }),
    saveTx: async () => {}
  }
  // The tests only need the wallet surface the plugin and swap helpers touch.
  return (wallet as unknown) as EdgeCurrencyWallet
}

/**
 * Mirrors the core-built synthetic destination wallet of a swap-to-address
 * request: the caller's destination addresses (by default one pasted address
 * of `publicAddress` type), a `synthetic://` id, no spend methods, and
 * destination memos exposed through `getMemos`.
 */
const makeFakeSyntheticDestination = (params: {
  pluginId: string
  currencyCode: string
  decimals: number
  toAddress: string
  /** A picked wallet's full address list, in place of `toAddress` alone. */
  toAddresses?: EdgeAddress[]
  toMemos?: EdgeMemo[]
  /** Core backs the synthetic wallet with the chain's real token list. */
  tokens?: { [tokenId: string]: FakeToken }
}): EdgeCurrencyWallet => {
  const {
    pluginId,
    currencyCode,
    decimals,
    toAddress,
    toAddresses = [{ publicAddress: toAddress, addressType: 'publicAddress' }],
    toMemos = [],
    tokens = {}
  } = params
  const multiplier = `1${'0'.repeat(decimals)}`
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier }]
  }
  const wallet = {
    id: `synthetic://${pluginId}`,
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens: tokens },
    getAddresses: async () => toAddresses,
    getMemos: async () => toMemos
  }
  return (wallet as unknown) as EdgeCurrencyWallet
}

/** Zcash payout addresses of each kind. Houdini accepts only the `t1` one. */
const ZCASH_TRANSPARENT_ADDRESS = 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs'
const ZCASH_SAPLING_ADDRESS =
  'zs1z7rejlpsa98s2rrrfkwmaxu53e4ue0ulcrw0h4x5g8jl04tak0d3mm47vdtahatqrlkngh9sly'
const ZCASH_UNIFIED_ADDRESS = `u1${'q'.repeat(211)}`

/** 1300 S, the send amount the sim drive used. */
const SONIC_NATIVE_AMOUNT = '1300000000000000000000'

describe('houdini', function () {
  // Live re-recording waits out the 1/min exchange budget:
  this.timeout(120000)

  // Live calls need real credentials from `testconfig.json` -> `HOUDINI_INIT`.
  // Cache hits do not (the fixture key ignores headers), so committed fixtures
  // replay anywhere with placeholder credentials.
  const initOptions =
    config.HOUDINI_INIT === false
      ? { apiKey: 'CACHE_REPLAY', apiSecret: 'CACHE_REPLAY' }
      : config.HOUDINI_INIT

  const exchange: ExchangeCapture = {}
  const cachingFetch = makeCachingFetch(exchange)

  // Minimal plugin options: only `initOptions`, `io.fetch`/`io.fetchCors`, and
  // `log` are touched by the plugin.
  const pluginOpts = ({
    initOptions,
    io: { fetch: cachingFetch, fetchCors: cachingFetch },
    log: fakeLog
  } as unknown) as Parameters<typeof makeHoudiniPlugin>[0]
  const plugin = makeHoudiniPlugin(pluginOpts)

  const usdcContract = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
  const usdcTokenId = usdcContract.slice(2)

  const capture: SpendCapture = {}

  const btcWallet = makeFakeWallet(
    {
      pluginId: 'bitcoin',
      currencyCode: 'BTC',
      decimals: 8,
      address: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'
    },
    capture
  )
  const ethWallet = makeFakeWallet(
    {
      pluginId: 'ethereum',
      currencyCode: 'ETH',
      decimals: 18,
      address: '0x9f1f9a5c0f1d9a5c0f1d9a5c0f1d9a5c0f1d9a5c',
      tokens: {
        [usdcTokenId]: {
          currencyCode: 'USDC',
          denominations: [{ name: 'USDC', multiplier: '1000000' }]
        }
      }
    },
    capture
  )

  const fetchQuote = async (
    request: EdgeSwapRequest
  ): Promise<EdgeSwapQuote> => {
    capture.depositAddress = undefined
    exchange.body = undefined
    return await plugin.fetchSwapQuote(request, undefined, { infoPayload: {} })
  }

  it('quotes and orders a forward BTC -> ETH private swap', async function () {
    const quote = await fetchQuote({
      fromWallet: btcWallet,
      toWallet: ethWallet,
      fromTokenId: null,
      toTokenId: null,
      nativeAmount: '5000000', // 0.05 BTC
      quoteFor: 'from'
    })

    expect(quote.fromNativeAmount).is.a('string').and.not.equals('0')
    expect(quote.toNativeAmount).is.a('string').and.not.equals('0')
    expect(capture.depositAddress).is.a('string')
    expect(quote.pluginId).equals('houdini')
  })

  it('quotes and orders a forward ETH -> USDC private swap', async function () {
    const quote = await fetchQuote({
      fromWallet: ethWallet,
      toWallet: ethWallet,
      fromTokenId: null,
      toTokenId: usdcTokenId,
      nativeAmount: '300000000000000000', // 0.3 ETH
      quoteFor: 'from'
    })

    expect(quote.fromNativeAmount).equals('300000000000000000')
    expect(quote.toNativeAmount).is.a('string').and.not.equals('0')
    expect(capture.depositAddress).is.a('string')
  })

  it('quotes a reverse BTC -> ETH swap by the receive amount', async function () {
    const quote = await fetchQuote({
      fromWallet: btcWallet,
      toWallet: ethWallet,
      fromTokenId: null,
      toTokenId: null,
      nativeAmount: '150000000000000000', // 0.15 ETH, the amount the recipient gets
      quoteFor: 'to'
    })

    // The provider prices the send side for the fixed receive amount:
    expect(quote.fromNativeAmount).is.a('string').and.not.equals('0')
    expect(quote.toNativeAmount).is.a('string').and.not.equals('0')
    expect(capture.depositAddress).is.a('string')
  })

  it('passes a destination tag through to order creation for a synthetic memo-chain destination', async function () {
    const xrpDestination = makeFakeSyntheticDestination({
      pluginId: 'ripple',
      currencyCode: 'XRP',
      decimals: 6,
      toAddress: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe',
      toMemos: [{ type: 'number', value: '12345' }]
    })

    const quote = await fetchQuote({
      fromWallet: ethWallet,
      toWallet: xrpDestination,
      fromTokenId: null,
      toTokenId: null,
      nativeAmount: '100000000000000000', // 0.1 ETH
      quoteFor: 'from'
    })

    expect(quote.fromNativeAmount).is.a('string').and.not.equals('0')
    expect(capture.depositAddress).is.a('string')

    // The order carried the pasted address and the destination tag:
    expect(exchange.body).is.a('string')
    const orderBody = JSON.parse(exchange.body ?? '{}')
    expect(orderBody.addressTo).equals('rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe')
    expect(orderBody.destinationTag).equals('12345')
  })

  it('orders a token payout to a pasted address', async function () {
    // TRX -> USDT on Tron, sent to an address with no wallet behind it. The
    // destination token resolves by its tokenId, the same way a token in a
    // user wallet does.
    const usdtTronContract = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
    const toAddress = 'TGnZMLjixwXGR2WUWAuo81AuBjXA7F74qw'
    const trxWallet = makeFakeWallet(
      {
        pluginId: 'tron',
        currencyCode: 'TRX',
        decimals: 6,
        address: 'TFs8neQAL35CVf96qDnHbdf6tLV9GKUbk8'
      },
      capture
    )
    const usdtDestination = makeFakeSyntheticDestination({
      pluginId: 'tron',
      currencyCode: 'TRX',
      decimals: 6,
      toAddress,
      tokens: {
        [usdtTronContract]: {
          currencyCode: 'USDT',
          denominations: [{ name: 'USDT', multiplier: '1000000' }]
        }
      }
    })

    const quote = await fetchQuote({
      fromWallet: trxWallet,
      toWallet: usdtDestination,
      fromTokenId: null,
      toTokenId: usdtTronContract,
      nativeAmount: '1000000000', // 1000 TRX
      quoteFor: 'from'
    })

    expect(quote.fromNativeAmount).equals('1000000000')
    // The recorded order pays out 325.587589 USDT, in the token's 6 decimals:
    expect(quote.toNativeAmount).equals('325587589')
    expect(capture.depositAddress).is.a('string')

    // The order pays the pasted address:
    expect(exchange.body).is.a('string')
    const orderBody = JSON.parse(exchange.body ?? '{}')
    expect(orderBody.addressTo).equals(toAddress)

    // The transaction records a send of the token, not of TRX:
    const action = capture.savedAction as {
      actionType: string
      payoutAddress: string
      toAsset: { pluginId: string; tokenId: string | null }
    }
    expect(action.actionType).equals('swapSend')
    expect(action.payoutAddress).equals(toAddress)
    expect(action.toAsset.pluginId).equals('tron')
    expect(action.toAsset.tokenId).equals(usdtTronContract)
  })

  it('quotes and orders SOL -> USDC on Solana', async function () {
    const usdcSolanaContract = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
    const solWallet = makeFakeWallet(
      {
        pluginId: 'solana',
        currencyCode: 'SOL',
        decimals: 9,
        address: 'A1TMhSGzQxMr1TboBKtgixKz1sS6REASMxPo1qsyTSJd',
        tokens: {
          [usdcSolanaContract]: {
            currencyCode: 'USDC',
            denominations: [{ name: 'USDC', multiplier: '1000000' }]
          }
        }
      },
      capture
    )

    const quote = await fetchQuote({
      fromWallet: solWallet,
      toWallet: solWallet,
      fromTokenId: null,
      toTokenId: usdcSolanaContract,
      nativeAmount: '1000000000', // 1 SOL
      quoteFor: 'from'
    })

    expect(quote.fromNativeAmount).equals('1000000000')
    expect(quote.toNativeAmount).equals('58795362')
    expect(capture.depositAddress).is.a('string')
  })
})

/**
 * A canned `quotes` entry, in the shape the API returns.
 */
interface ScriptedQuote {
  quoteId: string
  type: string
  amountOut: number
  amountIn?: number
  min?: number
  max?: number
  minOut?: number
  maxOut?: number
  /** ISO timestamp the quote id stops being accepted. */
  validUntil?: string
  /** On a dex route: whether a token approval must be signed first. */
  requiresApproval?: boolean
}

/** The router a scripted dex order asks the source wallet to call. */
const DEX_ROUTER = '0x3333333333333333333333333333333333333333'

/**
 * The asset table the scripted info server serves unless a case swaps in its
 * own: a coin on each chain the wallets below use, one Sonic token, and a
 * chain (celo) that lists tokens but no coin.
 */
const SONIC_TOKEN_ID = '29219dd400f2bf60e5a23d13be72b486d4038894'
const UNLISTED_SONIC_TOKEN_IDS = [
  'ffffffffffffffffffffffffffffffffffffffff',
  'constructor'
]
const SCRIPTED_ASSETS = {
  sonic: {
    chain: 'sonic',
    coin: { houdiniId: 'sonic-native' },
    tokens: { [SONIC_TOKEN_ID]: { houdiniId: 'sonic-usdc' } }
  },
  stellar: { chain: 'xlm', coin: { houdiniId: 'xlm-native' }, tokens: {} },
  zcash: { chain: 'zcash', coin: { houdiniId: 'zec-native' }, tokens: {} },
  celo: {
    chain: 'celo',
    tokens: {
      '765de816845861e75a25fca122bb6898b8b1282a': { houdiniId: 'celo-cusd' }
    }
  }
}

interface Script {
  quotes: ScriptedQuote[]
  /**
   * HTTP statuses handed to successive `quotes` calls. The final entry repeats
   * once the list runs out, so `[429]` rate-limits forever and `[429, 200]`
   * rate-limits once.
   */
  quoteStatuses?: number[]
  /**
   * The tables the info server serves to successive successful fetches, same
   * repeat-last rule as `quoteStatuses`. `SCRIPTED_ASSETS` unless given.
   */
  assetBodies?: unknown[]
  /**
   * Milliseconds each successive asset-table fetch takes to answer, same
   * repeat-last rule. `Infinity` never answers.
   */
  assetDelays?: number[]
  /** The asset table's headers arrive but its body never does. */
  assetBodyStalls?: boolean
  /** An error body the quotes call answers with (status 422). */
  quoteError?: unknown
  /** How many `quotes` calls answer `quoteError`. All of them unless given. */
  quoteErrorCalls?: number
  /**
   * An error body the create-exchange call answers with (status 400) instead of
   * an order, for asserting how a rejection is phrased to the user.
   */
  orderError?: unknown
  /**
   * HTTP statuses handed to successive `exchanges` calls, same repeat-last rule
   * as `quoteStatuses`. A 429 answers with the rate-limit envelope and a 409
   * with the `STATIC_DEPOSIT_IN_USE` one.
   */
  orderStatuses?: number[]
  /**
   * HTTP statuses successive asset-table fetches answer with, same
   * repeat-last rule as `quoteStatuses`. A bad status makes the plugin ask the
   * other info server, so one failed load spends two entries.
   */
  assetStatuses?: number[]
  /** Seconds the rate-limit envelope asks the caller to wait. */
  retryAfter?: number
  /**
   * Fields merged into every successful create-exchange response, for the
   * cases that need a specific order shape (an inflated `inAmount` that the
   * trust boundary has to reject, a numeric or blank `depositTag`).
   */
  orderOverrides?: { [key: string]: unknown }
  /**
   * Fields merged into the `metadata` of a dex order (any create-exchange call
   * that names `addressFrom`), for an off-chain route or an inflated value.
   */
  dexMetadata?: { [key: string]: unknown }
  /**
   * HTTP statuses handed to successive `dex/confirmTx` calls, same repeat-last
   * rule as `quoteStatuses`.
   */
  confirmStatuses?: number[]
}

interface ScriptedRun {
  plugin: ReturnType<typeof makeHoudiniPlugin>
  /** Every `quotes` URL requested, in order. */
  quoteUrls: string[]
  /** Every info server asset-table URL requested, to prove it is cached. */
  assetUrls: string[]
  /** The options of every asset-table request, to prove what they carry. */
  assetOptions: unknown[]
  /** Every `exchanges` body posted, in order. */
  orderBodies: string[]
  /** Every `dex/confirmTx` body posted, in order. */
  confirmBodies: string[]
  warnings: string[]
  /** Plain log lines, which ask nothing of a reader. */
  notes: string[]
}

/** What an info server without the asset route answers with. */
const HTML_PAGE =
  '<!DOCTYPE html>\n<html lang="en">\n<body>\n<pre>Cannot GET /v1/houdiniAssets</pre>\n</body>\n</html>\n'

/**
 * A plugin whose every HTTP call is answered locally.
 *
 * The recorded-fixture tests above replay one canned answer per URL, which
 * cannot express what these cases need: a specific SEQUENCE of statuses (the
 * rate-limit backoff), or a route mix the live API will not produce on demand
 * (a pair that offers standard routes and no private one). Answering locally
 * also keeps them deterministic and free of partner-API budget.
 */
const makeScriptedPlugin = (script: Script): ScriptedRun => {
  const {
    quotes,
    quoteStatuses = [200],
    assetBodies = [SCRIPTED_ASSETS],
    assetDelays = [0],
    assetBodyStalls = false,
    quoteError,
    quoteErrorCalls = Infinity,
    orderError,
    orderStatuses = [200],
    assetStatuses = [200],
    retryAfter,
    orderOverrides = {},
    dexMetadata = {},
    confirmStatuses = [200]
  } = script
  const run: ScriptedRun = {
    plugin: (undefined as unknown) as ReturnType<typeof makeHoudiniPlugin>,
    quoteUrls: [],
    assetUrls: [],
    assetOptions: [],
    orderBodies: [],
    confirmBodies: [],
    warnings: [],
    notes: []
  }
  let quoteCall = 0
  let assetCall = 0
  let assetBodyCall = 0
  let orderCall = 0
  let confirmCall = 0

  const reply = (status: number, body: unknown): FetchResponseLike => {
    const text = body === HTML_PAGE ? HTML_PAGE : JSON.stringify(body)
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => JSON.parse(text),
      text: async () => text
    }
  }

  const scriptedFetch = async (
    url: string,
    opts: { method?: string; body?: string } = {}
  ): Promise<FetchResponseLike> => {
    if (url.endsWith('/v1/houdiniAssets')) {
      run.assetUrls.push(url)
      run.assetOptions.push(opts)
      const call = assetCall++
      const assetStatus =
        assetStatuses[Math.min(call, assetStatuses.length - 1)]
      const delay = assetDelays[Math.min(call, assetDelays.length - 1)]
      if (delay === Infinity) return await new Promise(() => {})
      if (delay > 0) await sleep(delay)
      if (assetStatus !== 200) return reply(assetStatus, HTML_PAGE)
      const response = reply(
        200,
        assetBodies[Math.min(assetBodyCall++, assetBodies.length - 1)]
      )
      if (assetBodyStalls) {
        response.text = async () => await new Promise(() => {})
      }
      return response
    }

    const path = url.slice(url.indexOf('/v2/') + 4)

    if (path.startsWith('quotes')) {
      run.quoteUrls.push(path)
      const status =
        quoteStatuses[Math.min(quoteCall++, quoteStatuses.length - 1)]
      if (status === 429) {
        return reply(429, {
          type: 'RATE_LIMIT_EXCEEDED',
          limit: 5,
          windowMs: 60000,
          ...(retryAfter == null ? {} : { retryAfter })
        })
      }
      if (quoteError != null && quoteCall <= quoteErrorCalls) {
        return reply(422, quoteError)
      }
      return reply(200, { quotes })
    }

    if (path.startsWith('exchanges')) {
      run.orderBodies.push(opts.body ?? '')
      const orderStatus =
        orderStatuses[Math.min(orderCall++, orderStatuses.length - 1)]
      if (orderStatus === 429) {
        return reply(429, {
          type: 'RATE_LIMIT_EXCEEDED',
          limit: 1,
          windowMs: 60000,
          ...(retryAfter == null ? {} : { retryAfter })
        })
      }
      if (orderStatus === 409) {
        // A fixed-rate route's static deposit address held by another live
        // order. The plugin falls through to the next in-range route.
        return reply(409, {
          code: 'STATIC_DEPOSIT_IN_USE',
          message: 'Deposit address for ch BTC is in use by another live order'
        })
      }
      if (orderError != null) return reply(400, orderError)
      const orderRequest = JSON.parse(opts.body ?? '{}')
      const { quoteId } = orderRequest
      const used = quotes.find(quote => quote.quoteId === quoteId)
      if (orderRequest.addressFrom != null) {
        // A dex order: no deposit address, just the contract call the source
        // wallet signs itself.
        return reply(200, {
          houdiniId: `order-${String(quoteId)}`,
          outAmount: used?.amountOut ?? 100,
          metadata: {
            offChain: false,
            to: DEX_ROUTER,
            data: '0xabcdef',
            value: SONIC_NATIVE_AMOUNT,
            ...dexMetadata
          }
        })
      }
      return reply(200, {
        houdiniId: `order-${String(quoteId)}`,
        depositAddress: 'DEPOSIT_ADDRESS',
        inAmount: used?.amountIn ?? 100,
        outAmount: used?.amountOut ?? 100,
        ...orderOverrides
      })
    }

    if (path.startsWith('dex/confirmTx')) {
      run.confirmBodies.push(opts.body ?? '')
      const confirmStatus =
        confirmStatuses[Math.min(confirmCall++, confirmStatuses.length - 1)]
      return reply(confirmStatus, confirmStatus === 200 ? {} : 'confirm failed')
    }

    throw new Error(`Unscripted Houdini path: ${path}`)
  }

  const note = (...args: unknown[]): void => {
    run.notes.push(args.map(String).join(' '))
  }
  const log = Object.assign(note, {
    warn: (...args: unknown[]) => {
      run.warnings.push(args.map(String).join(' '))
    },
    error: () => {},
    crash: async () => {},
    breadcrumb: () => {}
  })

  run.plugin = makeHoudiniPlugin(({
    initOptions: { apiKey: 'SCRIPTED', apiSecret: 'SCRIPTED' },
    io: { fetch: scriptedFetch, fetchCors: scriptedFetch },
    log
  } as unknown) as Parameters<typeof makeHoudiniPlugin>[0])

  return run
}

/** Lets background work that waits on no timer run to its end. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; ++turn) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

/**
 * Runs `body` with `Date.now` reporting a time `offsetMs` in the future, so a
 * cache expiry can be crossed without waiting it out.
 */
const withClockAhead = async (
  offsetMs: number,
  body: () => Promise<void>
): Promise<void> => {
  const realNow = Date.now
  Date.now = () => realNow() + offsetMs
  try {
    await body()
  } finally {
    Date.now = realNow
  }
}

/**
 * Runs `body` on virtual timers: whenever the pending work goes quiet, the
 * timer due soonest fires at once. The plugin's 5 and 10 second limits are
 * crossed in order without waiting, however slow the machine is.
 */
const withVirtualTimers = async (body: () => Promise<void>): Promise<void> => {
  const realSetTimeout = global.setTimeout
  const timers: Array<{ due: number; callback: () => void }> = []
  const clock = { now: 0, stopped: false }
  const virtualSetTimeout = (callback: () => void, ms: number = 0): unknown => {
    const timer = { due: clock.now + ms, callback }
    timers.push(timer)
    timers.sort((a, b) => a.due - b.due)
    return timer
  }
  const runTimers = async (): Promise<void> => {
    while (!clock.stopped) {
      await new Promise(resolve => setImmediate(resolve))
      const timer = timers.shift()
      if (timer == null) continue
      clock.now = timer.due
      timer.callback()
    }
  }

  global.setTimeout = (virtualSetTimeout as unknown) as typeof setTimeout
  const timersDone = runTimers()
  try {
    await body()
  } finally {
    clock.stopped = true
    global.setTimeout = realSetTimeout
    await timersDone
  }
}

describe('houdini offline behaviors', function () {
  // The rate-limit cases wait out the plugin's own backoff (1s, 2s, 4s):
  this.timeout(30000)

  const capture: SpendCapture = {}

  /** One EVM and one memo chain, both in the scripted asset table. */
  const sonicWallet = makeFakeWallet(
    {
      pluginId: 'sonic',
      currencyCode: 'S',
      decimals: 18,
      address: '0x1111111111111111111111111111111111111111',
      balance: SONIC_NATIVE_AMOUNT,
      evmChainId: 146,
      tokens: {
        [SONIC_TOKEN_ID]: {
          currencyCode: 'USDC',
          denominations: [{ name: 'USDC', multiplier: '1000000' }]
        },
        // Tokens the wallet holds but the info server does not list:
        ...Object.fromEntries(
          UNLISTED_SONIC_TOKEN_IDS.map(tokenId => [
            tokenId,
            {
              currencyCode: 'UNL',
              denominations: [{ name: 'UNL', multiplier: '1' }]
            }
          ])
        )
      }
    },
    capture
  )
  const stellarWallet = makeFakeWallet(
    {
      pluginId: 'stellar',
      currencyCode: 'XLM',
      decimals: 7,
      address: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
    },
    capture
  )
  const celoWallet = makeFakeWallet(
    {
      pluginId: 'celo',
      currencyCode: 'CELO',
      decimals: 18,
      address: '0x2222222222222222222222222222222222222222'
    },
    capture
  )

  const privateQuote: ScriptedQuote = {
    quoteId: 'q-private',
    type: 'private',
    amountOut: 150,
    amountIn: 1300
  }
  const standardQuote: ScriptedQuote = {
    quoteId: 'q-standard',
    type: 'standard',
    amountOut: 160,
    amountIn: 1300
  }
  const dexQuote: ScriptedQuote = {
    quoteId: 'q-dex',
    type: 'dex',
    amountOut: 170,
    amountIn: 1300
  }

  const quoteSonicToStellar = async (
    run: ScriptedRun,
    overrides: Partial<EdgeSwapRequest> = {}
  ): Promise<EdgeSwapQuote> => {
    capture.depositAddress = undefined
    capture.savedAction = undefined
    const request = ({
      fromWallet: sonicWallet,
      toWallet: stellarWallet,
      fromTokenId: null,
      toTokenId: null,
      nativeAmount: SONIC_NATIVE_AMOUNT,
      quoteFor: 'from',
      ...overrides
    } as unknown) as EdgeSwapRequest
    return await run.plugin.fetchSwapQuote(request, undefined, {
      infoPayload: {}
    })
  }

  it('resolves both legs to the ids the info server lists', async function () {
    const run = makeScriptedPlugin({ quotes: [privateQuote] })
    const quote = await quoteSonicToStellar(run)

    expect(quote.pluginId).equals('houdini')
    expect(capture.depositAddress).equals('DEPOSIT_ADDRESS')
    expect(run.quoteUrls[0]).contains('from=sonic-native')
    expect(run.quoteUrls[0]).contains('to=xlm-native')
  })

  it('resolves a token by its Edge tokenId', async function () {
    // The table is keyed by tokenId, so a token needs no contract-address
    // lookup against the provider: the id comes straight off the table.
    const run = makeScriptedPlugin({ quotes: [privateQuote] })
    await quoteSonicToStellar(run, {
      fromTokenId: SONIC_TOKEN_ID,
      // 1300 USDC, at the token's 6 decimals:
      nativeAmount: '1300000000'
    })
    expect(run.quoteUrls[0]).contains('from=sonic-usdc')
    expect(run.quoteUrls[0]).contains('to=xlm-native')
  })

  it('declines when privacy is required and only transparent routes exist', async function () {
    // Below Houdini's 25 USD private floor the API answers with standard and
    // dex routes only. Handing one of those to a caller that asked for privacy
    // would be a downgrade it cannot detect, so the plugin declines instead.
    const run = makeScriptedPlugin({
      quotes: [standardQuote, dexQuote]
    })
    let error: unknown
    await quoteSonicToStellar(run, ({
      privacy: 'required'
    } as unknown) as Partial<EdgeSwapRequest>).catch((caught: unknown) => {
      error = caught
    })

    expect(String(error)).contains('SwapCurrencyError')
    expect(run.orderBodies).deep.equals([])
  })

  it('takes a standard route when privacy was not requested', async function () {
    const run = makeScriptedPlugin({
      quotes: [standardQuote, dexQuote]
    })
    await quoteSonicToStellar(run)
    expect(JSON.parse(run.orderBodies[0]).quoteId).equals('q-standard')
  })

  it('prefers a private route over a better-priced standard one', async function () {
    // The standard quote pays out more here. Privacy still wins the ranking,
    // because a transparent route is not a cheaper version of a private one.
    const run = makeScriptedPlugin({
      quotes: [standardQuote, privateQuote]
    })
    await quoteSonicToStellar(run)
    expect(JSON.parse(run.orderBodies[0]).quoteId).equals('q-private')
  })

  it('takes a dex route for a plain send from a native EVM coin', async function () {
    // Some destinations are served by dex routes alone (every route into
    // Monad is one). A plain request takes one when nothing else is on offer:
    // the wallet signs the router call itself and reports the txid after.
    const run = makeScriptedPlugin({ quotes: [dexQuote] })
    const quote = await quoteSonicToStellar(run)

    const orderBody = JSON.parse(run.orderBodies[0])
    expect(orderBody.quoteId).equals('q-dex')
    expect(orderBody.addressFrom).equals(
      '0x1111111111111111111111111111111111111111'
    )
    expect(capture.depositAddress).equals(DEX_ROUTER)
    expect(capture.nativeAmount).equals(SONIC_NATIVE_AMOUNT)
    expect(capture.memos).deep.equals([{ type: 'hex', value: 'abcdef' }])

    await quote.approve()
    expect(JSON.parse(run.confirmBodies[0])).deep.equals({
      id: 'order-q-dex',
      txHash: '0xtxhash'
    })
  })

  it('retries a dex confirmation the provider failed to take', async function () {
    // The transaction is already out, so the report is retried rather than
    // dropped on the first 5xx.
    const run = makeScriptedPlugin({
      quotes: [dexQuote],
      confirmStatuses: [503, 200]
    })
    const quote = await quoteSonicToStellar(run)

    await quote.approve()
    expect(run.confirmBodies.length).equals(2)
    expect(run.confirmBodies[1]).equals(run.confirmBodies[0])
    // The failed attempt names the order and the transaction:
    const failures = run.warnings.filter(line => line.includes('confirmTx'))
    expect(failures.length).equals(1)
    expect(failures[0]).contains('order-q-dex')
    expect(failures[0]).contains('0xtxhash')
  })

  it('completes the send when a dex confirmation never lands', async function () {
    const run = makeScriptedPlugin({
      quotes: [dexQuote],
      confirmStatuses: [500]
    })
    const quote = await quoteSonicToStellar(run)

    // The funds have left, so the approval still resolves:
    const result = await quote.approve()
    expect(result.transaction.txid).equals('0xtxhash')
    expect(run.confirmBodies.length).equals(3)
    expect(
      run.warnings.filter(line => line.includes('confirmTx')).length
    ).equals(3)
  })

  it('does not retry a dex confirmation the provider refused', async function () {
    const run = makeScriptedPlugin({
      quotes: [dexQuote],
      confirmStatuses: [400]
    })
    const quote = await quoteSonicToStellar(run)

    await quote.approve()
    expect(run.confirmBodies.length).equals(1)
  })

  it('declines a dex route that needs a token approval first', async function () {
    const run = makeScriptedPlugin({
      quotes: [{ ...dexQuote, requiresApproval: true }]
    })
    let error: unknown
    await quoteSonicToStellar(run).catch((caught: unknown) => {
      error = caught
    })
    expect(String(error)).contains('SwapCurrencyError')
    expect(run.orderBodies).deep.equals([])
  })

  it('declines a dex route from a coin on a chain that is not EVM', async function () {
    const run = makeScriptedPlugin({ quotes: [dexQuote] })
    let error: unknown
    await quoteSonicToStellar(run, {
      fromWallet: stellarWallet,
      toWallet: sonicWallet,
      nativeAmount: '100000000'
    }).catch((caught: unknown) => {
      error = caught
    })
    expect(String(error)).contains('SwapCurrencyError')
    expect(run.orderBodies).deep.equals([])
  })

  it('declines a dex route that Houdini would broadcast itself', async function () {
    const run = makeScriptedPlugin({
      quotes: [dexQuote],
      dexMetadata: { offChain: true }
    })
    let error: unknown
    await quoteSonicToStellar(run).catch((caught: unknown) => {
      error = caught
    })
    expect(String(error)).contains('needs a step Edge cannot sign')
  })

  it('declines a dex route with no contract call to sign', async function () {
    const badMetadata = [{ data: '' }, { data: '0x' }, { to: '' }]
    for (const dexMetadata of badMetadata) {
      const run = makeScriptedPlugin({ quotes: [dexQuote], dexMetadata })
      const error = await quoteSonicToStellar(run).then(
        () => undefined,
        (error: unknown) => error
      )
      expect(String(error)).contains('needs a step Edge cannot sign')
    }
  })

  it('refuses a dex transaction value above the requested amount', async function () {
    const run = makeScriptedPlugin({
      quotes: [dexQuote],
      dexMetadata: { value: '1300000000000000000001' }
    })
    let error: unknown
    await quoteSonicToStellar(run).catch((caught: unknown) => {
      error = caught
    })
    expect(String(error)).contains('above the requested amount')
  })

  it('allows a private same-asset swap, which is this provider main flow', async function () {
    // The shared `checkInvalidTokenIds` guard rejects same-asset requests for
    // every other plugin. Routing an asset to itself through the mixer is what
    // Houdini is for, so a private request opts out of that half of the guard.
    const run = makeScriptedPlugin({
      quotes: [privateQuote]
    })
    const quote = await quoteSonicToStellar(run, ({
      toWallet: sonicWallet,
      privacy: 'required'
    } as unknown) as Partial<EdgeSwapRequest>)
    expect(quote.pluginId).equals('houdini')
  })

  it('declines a chain the provider serves no native coin for', async function () {
    // Houdini lists celo tokens but no celo coin. The table says so by leaving
    // `coin` out, and the decline is the same `SwapCurrencyError` any
    // unlisted asset gets, so the aggregator moves on to another provider.
    const run = makeScriptedPlugin({ quotes: [privateQuote] })
    let error: unknown
    await quoteSonicToStellar(run, { toWallet: celoWallet }).catch(
      (caught: unknown) => {
        error = caught
      }
    )
    expect(String(error)).contains('SwapCurrencyError')
    // It declined before pricing anything:
    expect(run.quoteUrls).deep.equals([])
  })

  it('declines a token the info server does not list', async function () {
    // `constructor` proves the lookup reads only the table's own keys, not
    // something inherited from `Object.prototype`.
    const run = makeScriptedPlugin({ quotes: [privateQuote] })
    for (const tokenId of UNLISTED_SONIC_TOKEN_IDS) {
      let error: unknown
      await quoteSonicToStellar(run, { fromTokenId: tokenId }).catch(
        (caught: unknown) => {
          error = caught
        }
      )
      expect(String(error)).contains('SwapCurrencyError')
    }
    expect(run.quoteUrls).deep.equals([])
  })

  it('loads the asset table once across quotes, concurrent or not', async function () {
    const run = makeScriptedPlugin({ quotes: [privateQuote] })
    await Promise.all([quoteSonicToStellar(run), quoteSonicToStellar(run)])
    await quoteSonicToStellar(run)
    expect(run.assetUrls.length).equals(1)
  })

  it('keeps the Houdini credentials out of the info server request', async function () {
    const run = makeScriptedPlugin({ quotes: [privateQuote] })
    await quoteSonicToStellar(run)
    expect(run.assetOptions).deep.equals([{}])
  })

  it('names the chain when a wallet has no address', async function () {
    const run = makeScriptedPlugin({ quotes: [privateQuote] })
    const wallets = [
      stellarWallet,
      makeFakeSyntheticDestination({
        pluginId: 'stellar',
        currencyCode: 'XLM',
        decimals: 7,
        toAddress: ''
      })
    ]
    for (const wallet of wallets) {
      let error: unknown
      await quoteSonicToStellar(run, {
        toWallet: { ...wallet, getAddresses: async () => [] }
      }).catch((caught: unknown) => {
        error = caught
      })
      expect(String(error)).equals('Error: No address for stellar')
    }
  })

  it('declines an unlisted chain before reading its address', async function () {
    const run = makeScriptedPlugin({ quotes: [privateQuote] })
    const unlistedWallet: EdgeCurrencyWallet = {
      ...makeFakeWallet(
        { pluginId: 'zano', currencyCode: 'ZANO', decimals: 12, address: 'Zx' },
        capture
      ),
      getAddresses: async () => {
        throw new Error('address read failed')
      }
    }
    let error: unknown
    await quoteSonicToStellar(run, { toWallet: unlistedWallet }).catch(
      (caught: unknown) => {
        error = caught
      }
    )
    expect(String(error)).contains('SwapCurrencyError')
  })

  it('refetches the asset table once it expires', async function () {
    // The second table lists a coin the first one lacks and drops another:
    const { stellar, sonic, zcash } = SCRIPTED_ASSETS
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetBodies: [
        { sonic, stellar },
        { sonic, zcash }
      ]
    })
    const zcashWallet = makeFakeWallet(
      {
        pluginId: 'zcash',
        currencyCode: 'ZEC',
        decimals: 8,
        address: ZCASH_TRANSPARENT_ADDRESS
      },
      capture
    )
    const outcome = async (toWallet: EdgeCurrencyWallet): Promise<string> =>
      await quoteSonicToStellar(run, { toWallet }).then(
        quote => quote.pluginId,
        (error: unknown) => String(error)
      )

    expect(await outcome(stellarWallet)).equals('houdini')
    await withClockAhead(9 * 60 * 1000, async () => {
      expect(await outcome(zcashWallet)).contains('SwapCurrencyError')
      expect(run.assetUrls.length).equals(1)
    })
    await withClockAhead(11 * 60 * 1000, async () => {
      // The expired copy answers this quote and starts the refresh:
      expect(await outcome(stellarWallet)).equals('houdini')
      await settle()
      expect(await outcome(zcashWallet)).equals('houdini')
      expect(await outcome(stellarWallet)).contains('SwapCurrencyError')
    })
    expect(run.assetUrls.length).equals(2)
  })

  it('quotes from the expired table while a refresh hangs', async function () {
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetDelays: [0, Infinity]
    })
    await quoteSonicToStellar(run)
    await withClockAhead(11 * 60 * 1000, async () => {
      const quote = await quoteSonicToStellar(run)
      expect(quote.pluginId).equals('houdini')
    })
    expect(run.assetUrls.length).equals(2)
  })

  it('asks the other info server when the first answers with an unusable body', async function () {
    // The last one has a chain, but no id the plugin can use:
    const noUsableId = { sonic: { coin: { id: 'x' }, tokens: {} } }
    for (const badBody of ['<html>', { error: 'x' }, {}, noUsableId]) {
      const run = makeScriptedPlugin({
        quotes: [privateQuote],
        assetBodies: [badBody, SCRIPTED_ASSETS]
      })
      const quote = await quoteSonicToStellar(run)
      expect(quote.pluginId).equals('houdini')
      expect(new Set(run.assetUrls).size).equals(2)
    }
  })

  it('skips malformed asset entries and keeps the rest', async function () {
    const { sonic, stellar } = SCRIPTED_ASSETS
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetBodies: [
        {
          sonic: { ...sonic, tokens: { [SONIC_TOKEN_ID]: { houdiniId: '' } } },
          // The plugin does not read the chain name, so it may be absent:
          stellar: { coin: stellar.coin, tokens: {} },
          zcash: { chain: 'zcash' },
          celo: { coin: { houdiniId: '' }, tokens: {} }
        }
      ]
    })
    const quote = await quoteSonicToStellar(run)
    expect(quote.pluginId).equals('houdini')
    expect(run.warnings).deep.equals([
      `Houdini asset list has 3 malformed entries: sonic ${SONIC_TOKEN_ID}, zcash, celo coin`
    ])

    const zcashWallet = makeFakeWallet(
      {
        pluginId: 'zcash',
        currencyCode: 'ZEC',
        decimals: 8,
        address: ZCASH_TRANSPARENT_ADDRESS
      },
      capture
    )
    for (const overrides of [
      { fromTokenId: SONIC_TOKEN_ID },
      { toWallet: zcashWallet }
    ]) {
      let error: unknown
      await quoteSonicToStellar(run, overrides).catch((caught: unknown) => {
        error = caught
      })
      expect(String(error)).contains('SwapCurrencyError')
    }
    expect(run.quoteUrls.length).equals(1)
  })

  it('logs the malformed asset entries only when they change', async function () {
    const { sonic, stellar } = SCRIPTED_ASSETS
    const malformed = { sonic, stellar, zcash: { coin: {}, tokens: {} } }
    // The same count as above, but another asset:
    const other = { sonic, stellar, celo: { coin: {}, tokens: {} } }
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetBodies: [malformed, malformed, other, SCRIPTED_ASSETS]
    })
    await quoteSonicToStellar(run)
    for (const minutes of [11, 22, 33]) {
      await withClockAhead(minutes * 60 * 1000, async () => {
        await quoteSonicToStellar(run)
        await settle()
      })
    }
    expect(run.assetUrls.length).equals(4)
    expect(run.warnings).deep.equals([
      'Houdini asset list has 1 malformed entries: zcash coin',
      'Houdini asset list has 1 malformed entries: celo coin'
    ])
    expect(run.notes).deep.equals([
      'Houdini asset list has no malformed entries'
    ])
  })

  it('names at most ten malformed asset entries', async function () {
    const badTokens = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`token${index}`, {}])
    )
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetBodies: [{ ...SCRIPTED_ASSETS, celo: { tokens: badTokens } }]
    })
    await quoteSonicToStellar(run)
    expect(run.warnings.length).equals(1)
    expect(run.warnings[0]).contains('12 malformed entries')
    expect(run.warnings[0]).contains('celo token9 and 2 more')
  })

  it('asks the other info server when the first answers with an error', async function () {
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetStatuses: [503, 200]
    })
    const quote = await quoteSonicToStellar(run)
    expect(quote.pluginId).equals('houdini')
    expect(new Set(run.assetUrls).size).equals(2)
  })

  it('asks the other info server when the first never answers', async function () {
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      // The second server needs a second of its own, past the 5 the first had:
      assetDelays: [Infinity, 1000]
    })
    await withVirtualTimers(async () => {
      const quote = await quoteSonicToStellar(run)
      expect(quote.pluginId).equals('houdini')
    })
    expect(new Set(run.assetUrls).size).equals(2)
  })

  it('keeps the second info server when the first errors late', async function () {
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetStatuses: [503, 200],
      assetDelays: [6000, 2000]
    })
    await withVirtualTimers(async () => {
      const quote = await quoteSonicToStellar(run)
      expect(quote.pluginId).equals('houdini')
    })
    expect(run.assetUrls.length).equals(2)
  })

  it('keeps a slow first info server when the second errors', async function () {
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetStatuses: [200, 503],
      assetDelays: [6000, 0]
    })
    await withVirtualTimers(async () => {
      const quote = await quoteSonicToStellar(run)
      expect(quote.pluginId).equals('houdini')
    })
    expect(run.assetUrls.length).equals(2)
  })

  it('gives up on an asset table whose body never arrives', async function () {
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetBodyStalls: true
    })
    await withVirtualTimers(async () => {
      for (let loads = 1; loads <= 2; ++loads) {
        let error: unknown
        await quoteSonicToStellar(run).catch((caught: unknown) => {
          error = caught
        })
        for (const server of INFO_SERVERS) {
          expect(String(error)).contains(`${server} no answer`)
        }
        // Each load asks both servers, and the next quote starts another:
        expect(run.assetUrls.length).equals(2 * loads)
      }
    })
  })

  it('names a silent info server beside one that failed', async function () {
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetStatuses: [503],
      assetDelays: [0, Infinity]
    })
    let error: unknown
    await withVirtualTimers(async () => {
      await quoteSonicToStellar(run).catch((caught: unknown) => {
        error = caught
      })
    })
    const [failed, silent] = run.assetUrls.map(url => new URL(url).origin)
    expect(String(error)).contains(
      `info server: ${failed} HTTP 503; ${silent} no answer`
    )
  })

  it('treats an empty asset table as a failed load', async function () {
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetBodies: [{}, {}, SCRIPTED_ASSETS, {}]
    })
    let error: unknown
    await quoteSonicToStellar(run).catch((caught: unknown) => {
      error = caught
    })
    expect(String(error)).contains('empty asset list')
    expect(String(error)).does.not.contain('SwapCurrencyError')

    // Nothing was cached, and a loaded table outlives a later empty one:
    await quoteSonicToStellar(run)
    await withClockAhead(11 * 60 * 1000, async () => {
      const quote = await quoteSonicToStellar(run)
      expect(quote.pluginId).equals('houdini')
      await settle()
      await quoteSonicToStellar(run)
    })
    expect(run.assetUrls.length).equals(5)
  })

  it('keeps the loaded table when a refresh fails, then retries later', async function () {
    // An info server outage after a good load must not take Houdini offline:
    // the last good copy keeps quoting, and the refresh is retried after a
    // short hold rather than on every quote.
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetStatuses: [200, 503, 503, 503, 503, 200]
    })
    const quoteAt = async (minutes: number): Promise<void> =>
      await withClockAhead(minutes * 60 * 1000, async () => {
        const quote = await quoteSonicToStellar(run)
        expect(quote.pluginId).equals('houdini')
        await settle()
      })

    await quoteAt(0)
    await quoteAt(11)
    expect(run.assetUrls.length).equals(3)
    const outage = INFO_SERVERS.map(
      server =>
        `Houdini asset list failed to load from ${server}: HTTP 503, sent: `
    )
    expect(run.warnings.length).equals(outage.length)
    for (const line of outage) {
      expect(run.warnings.some(text => text.startsWith(line))).equals(true)
    }

    // Inside the hold, no new fetch:
    await quoteAt(11.5)
    expect(run.assetUrls.length).equals(3)

    // The outage goes on without a second warning, then its end is logged:
    await quoteAt(13)
    expect(run.assetUrls.length).equals(5)
    expect(run.warnings.length).equals(outage.length)
    await quoteAt(15)
    expect(run.assetUrls.length).equals(6)
    expect(run.warnings.length).equals(outage.length)
    const server = new URL(run.assetUrls[5]).origin
    expect(run.notes).deep.equals([
      `Houdini asset list loads again from ${server}`
    ])
  })

  it('blames the info server when no table was ever loaded', async function () {
    // With nothing loaded there is no way to tell a routable pair from an
    // unroutable one, so the error names the outage rather than declining the
    // pair, and the next quote tries the fetch again.
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      assetStatuses: [503, 503, 200]
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(error == null).equals(false)
    expect(String(error)).does.not.contain('SwapCurrencyError')
    expect(String(error)).contains(
      'HoudiniSwap could not load its asset list from the Edge info server: https://info'
    )
    // The app shows this text, so it names the status and not the HTML body:
    for (const server of INFO_SERVERS) {
      expect(String(error)).contains(`${server} HTTP 503`)
    }
    expect(String(error)).does.not.contain('<')
    expect(run.quoteUrls).deep.equals([])

    const quote = await quoteSonicToStellar(run)
    expect(quote.pluginId).equals('houdini')
    expect(run.assetUrls.length).equals(3)
  })

  it('names a reply that is not an asset table without quoting it', async function () {
    // A proxy can answer 200 with its own page. V8 quotes the text it cannot
    // parse in the error it throws, and a cleaner quotes a string it refuses.
    const text = 'Service unavailable'
    for (const body of [HTML_PAGE, text]) {
      const run = makeScriptedPlugin({
        quotes: [privateQuote],
        assetBodies: [body]
      })
      const error = await quoteSonicToStellar(run).then(
        () => undefined,
        (error: unknown) => error
      )

      for (const server of INFO_SERVERS) {
        expect(String(error)).contains(
          `${server} the reply is not an asset list`
        )
      }
      expect(String(error)).does.not.contain('<')
      expect(String(error)).does.not.contain(text)
      // The log does say what the server sent:
      const sent = body === text ? JSON.stringify(text) : body
      expect(run.warnings).has.members(
        INFO_SERVERS.map(
          server =>
            `Houdini asset list failed to load from ${server}: the reply is not an asset list, sent: ${sent.slice(
              0,
              200
            )}`
        )
      )
      expect(run.assetUrls.length).equals(2)
    }
  })

  it('logs a server that fails while the other one serves the list', async function () {
    const refusals = [
      { status: 404, body: SCRIPTED_ASSETS, reason: 'HTTP 404' },
      {
        status: 200,
        body: { error: 'Internal' },
        reason: 'empty asset list (1 malformed entries)'
      }
    ]
    for (const { status, body, reason } of refusals) {
      const run = makeScriptedPlugin({
        quotes: [privateQuote],
        assetStatuses: [status, 200],
        assetBodies: [body, SCRIPTED_ASSETS]
      })
      const quote = await quoteSonicToStellar(run)
      expect(quote.pluginId).equals('houdini')
      const server = new URL(run.assetUrls[0]).origin
      expect(run.warnings.length).equals(1)
      expect(run.warnings[0]).contains(
        `failed to load from ${server}: ${reason}, sent: `
      )
    }
  })

  it('reads the quote expiry the API actually sends', function () {
    // Live fixtures record `validUntil` as Unix SECONDS in a string
    // ("1783037880"), which `new Date` reads as an invalid date. Parsing it
    // that way silently fell back to a fresh 60s window on every quote, so
    // the expiry guard could never fire.
    const at = 1783037880
    const quote = ({ validUntil: String(at) } as unknown) as Parameters<
      typeof quoteValidUntilMs
    >[0]
    expect(quoteValidUntilMs(quote)).equals(at * 1000)

    // An absent expiry still falls back to the documented lifetime:
    const noExpiry = ({} as unknown) as Parameters<typeof quoteValidUntilMs>[0]
    expect(quoteValidUntilMs(noExpiry)).is.greaterThan(Date.now())
  })

  it('does not wait out a window that outlives the quote', async function () {
    // Houdini's one-per-minute exchange budget reports `retryAfter` near 60,
    // and a quote id lives about that long. Waiting the full window and then
    // POSTing the same quote id hangs the user for a minute only to fail as an
    // expired quote, so the rate limit is reported straight away instead.
    const start = Date.now()
    const run = makeScriptedPlugin({
      quotes: [
        {
          ...privateQuote,
          // Unix seconds in a string, exactly as the API reports it:
          validUntil: String(Math.floor((start + 20000) / 1000))
        }
      ],
      orderStatuses: [429],
      retryAfter: 60
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(String(error)).contains('rate limit')
    // It failed rather than sleeping out the window:
    expect(Date.now() - start).is.lessThan(5000)
    // And it did not burn the remaining candidates on the same dead window:
    expect(run.orderBodies.length).equals(1)
  })

  it('reads the field message out of a validation failure', async function () {
    // A `VALIDATION_ERROR` sets the top-level message to a generic "Validation
    // Failed" and puts the real reason under `fields.<name>.message`, so
    // reading the top level alone told the user nothing they could act on.
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      orderError: {
        code: 'VALIDATION_ERROR',
        message: 'Validation Failed',
        fields: { quoteId: { message: 'Quote has expired' } }
      }
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(String(error)).contains('Quote has expired')
    expect(String(error)).does.not.contain('Validation Failed')
  })

  it('turns the published limit codes into limit errors', async function () {
    const cases = [
      ['AMOUNT_TOO_LOW', 'SwapBelowLimitError: Amount is too low'],
      ['QUOTE_OVER_LIMIT', 'SwapAboveLimitError: Amount is too high'],
      ['SWAP_AMOUNT_IS_OUT_OF_BOUNDS', 'Error: HoudiniSwap: reason']
    ]
    for (const [code, expected] of cases) {
      const body = { code, message: 'reason' }
      for (const script of [
        { quotes: [privateQuote], quoteError: body },
        { quotes: [privateQuote], orderError: body },
        { quotes: [dexQuote], orderError: body }
      ]) {
        let error: unknown
        await quoteSonicToStellar(makeScriptedPlugin(script)).catch(
          (caught: unknown) => {
            error = caught
          }
        )
        expect(String(error)).equals(expected)
      }
    }

    // The app shows a stated bound to the user, so it stays in the error:
    const message = 'Amount is too low, minimum is 60 USD'
    const statedBound = await quoteSonicToStellar(
      makeScriptedPlugin({
        quotes: [],
        quoteError: { code: 'AMOUNT_TOO_LOW', message }
      })
    ).catch((caught: unknown) => String(caught))
    expect(statedBound).equals(`Error: HoudiniSwap: ${message}`)

    // A receive-priced request is out of range on its receive side:
    let error: unknown
    await quoteSonicToStellar(
      makeScriptedPlugin({
        quotes: [],
        quoteError: { code: 'AMOUNT_TOO_LOW', message: 'reason' }
      }),
      { quoteFor: 'to' }
    ).catch((caught: unknown) => {
      error = caught
    })
    expect(error).deep.includes({ direction: 'to', nativeMin: '' })
  })

  it('reports a field message repeated under two keys once', async function () {
    // A rejected payout address comes back under both `body.addressTo` and
    // `addressTo`, which read as "maxLength 200; maxLength 200".
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      orderError: {
        code: 'VALIDATION_ERROR',
        message: 'Validation Failed',
        fields: {
          'body.addressTo': { message: 'maxLength 200' },
          addressTo: { message: 'maxLength 200' }
        }
      }
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(String(error)).equals('Error: HoudiniSwap: maxLength 200')
  })

  it('pays a picked Zcash wallet out to its transparent address', async function () {
    // A wallet picked as a send destination arrives with its whole address
    // list, unified first, and Houdini only pays out to the `t1` one.
    const zcashDestination = makeFakeSyntheticDestination({
      pluginId: 'zcash',
      currencyCode: 'ZEC',
      decimals: 8,
      toAddress: ZCASH_UNIFIED_ADDRESS,
      toAddresses: [
        { publicAddress: ZCASH_UNIFIED_ADDRESS, addressType: 'unifiedAddress' },
        { publicAddress: ZCASH_SAPLING_ADDRESS, addressType: 'saplingAddress' },
        {
          publicAddress: ZCASH_TRANSPARENT_ADDRESS,
          addressType: 'transparentAddress'
        }
      ]
    })
    const run = makeScriptedPlugin({
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run, ({
      toWallet: zcashDestination
    } as unknown) as Partial<EdgeSwapRequest>)

    expect(JSON.parse(run.orderBodies[0]).addressTo).equals(
      ZCASH_TRANSPARENT_ADDRESS
    )
    const action = capture.savedAction as Record<string, unknown>
    expect(action.payoutAddress).equals(ZCASH_TRANSPARENT_ADDRESS)
  })

  it('pays a swap into a Zcash wallet out to its transparent address', async function () {
    // A real wallet (an Exchange scene swap into ZEC) reports its unified
    // address first. Taking the first entry would hit the t1 guard.
    const zcashWallet = makeFakeWallet(
      {
        pluginId: 'zcash',
        currencyCode: 'ZEC',
        decimals: 8,
        address: ZCASH_UNIFIED_ADDRESS,
        addresses: [
          {
            publicAddress: ZCASH_UNIFIED_ADDRESS,
            addressType: 'unifiedAddress'
          },
          {
            publicAddress: ZCASH_SAPLING_ADDRESS,
            addressType: 'saplingAddress'
          },
          {
            publicAddress: ZCASH_TRANSPARENT_ADDRESS,
            addressType: 'transparentAddress'
          }
        ]
      },
      capture
    )
    const run = makeScriptedPlugin({
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run, { toWallet: zcashWallet })

    expect(JSON.parse(run.orderBodies[0]).addressTo).equals(
      ZCASH_TRANSPARENT_ADDRESS
    )
    const action = capture.savedAction as Record<string, unknown>
    expect(action.payoutWalletId).equals(zcashWallet.id)
  })

  it('refuses a Zcash address that is not transparent before quoting', async function () {
    for (const toAddress of [ZCASH_UNIFIED_ADDRESS, ZCASH_SAPLING_ADDRESS]) {
      const zcashDestination = makeFakeSyntheticDestination({
        pluginId: 'zcash',
        currencyCode: 'ZEC',
        decimals: 8,
        toAddress
      })
      const run = makeScriptedPlugin({
        quotes: [privateQuote]
      })
      const error = await quoteSonicToStellar(run, ({
        toWallet: zcashDestination
      } as unknown) as Partial<EdgeSwapRequest>).then(
        () => undefined,
        (error: unknown) => error
      )

      expect(String(error)).contains(
        'HoudiniSwap supports transparent (t1) Zcash addresses only'
      )
      expect(run.quoteUrls.length).equals(0)
      expect(run.orderBodies.length).equals(0)
    }
  })

  it('creates one exchange for a max quote, not two', async function () {
    // `getMaxSwappable` runs the quote function once to size the spend, then
    // the real quote runs it again. Creating an exchange on the sizing pass
    // spends one of Houdini's one-per-minute exchange slots, so the real
    // create is rate limited and the whole max quote stalls for the window.
    const run = makeScriptedPlugin({
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run, { quoteFor: 'max' })

    expect(run.orderBodies.length).equals(1)
  })

  it('sets skipChecks on the max probe, so EVM max swaps work', async function () {
    // The probe stands in the user's OWN from-chain address for the deposit
    // address that does not exist yet. An EVM engine compares the spend target
    // against its own public key and rejects that with `SpendToSelfError`,
    // which escapes `getMaxSwappable` and fails every max swap from an EVM
    // wallet unless the probe's spendInfo opts out of the checks.
    const run = makeScriptedPlugin({
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run, { quoteFor: 'max' })

    expect(capture.maxSpendInfo?.skipChecks).equals(true)
  })

  it('clamps an above-limit balance on the max probe instead of throwing', async function () {
    // The probe deliberately quotes the full PRE-FEE balance to find the
    // ceiling. Throwing `SwapAboveLimitError` there aborts a max swap that
    // fits perfectly well once the network fee comes off, so the maximum is
    // enforced on the real quote only. This wallet holds 1300 S, above the
    // route's 1000 ceiling, and reports 900 S spendable once the fee is out.
    const trimmedSonicWallet = makeFakeWallet(
      {
        pluginId: 'sonic',
        currencyCode: 'S',
        decimals: 18,
        address: '0x1111111111111111111111111111111111111111',
        balance: SONIC_NATIVE_AMOUNT,
        maxSpendable: '900000000000000000000'
      },
      capture
    )
    const run = makeScriptedPlugin({
      quotes: [{ ...privateQuote, min: 1, max: 1000 }],
      // The scripted exchange echoes the quote's `amountIn` for every request,
      // so the real (trimmed) create needs the trimmed amount spelled out. A
      // live provider prices the order off the amount it was asked for.
      orderOverrides: { inAmount: 900 }
    })

    const quote = await run.plugin.fetchSwapQuote(
      ({
        fromWallet: trimmedSonicWallet,
        toWallet: stellarWallet,
        fromTokenId: null,
        toTokenId: null,
        nativeAmount: SONIC_NATIVE_AMOUNT,
        quoteFor: 'max'
      } as unknown) as EdgeSwapRequest,
      undefined,
      { infoPayload: {} }
    )
    expect(quote.pluginId).equals('houdini')
    expect(quote.fromNativeAmount).equals('900000000000000000000')
  })

  it('sizes a max swap whose whole balance Houdini calls over the limit', async function () {
    const overLimit = { code: 'QUOTE_OVER_LIMIT', message: 'reason' }
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      quoteError: overLimit,
      quoteErrorCalls: 1
    })
    const quote = await quoteSonicToStellar(run, { quoteFor: 'max' })
    expect(quote.pluginId).equals('houdini')
    expect(run.quoteUrls.length).equals(2)
    expect(run.orderBodies.length).equals(1)

    // The limit still holds once the fee is out:
    const stillOver = await quoteSonicToStellar(
      makeScriptedPlugin({ quotes: [privateQuote], quoteError: overLimit }),
      { quoteFor: 'max' }
    ).catch((error: unknown) => String(error))
    expect(stillOver).equals('SwapAboveLimitError: Amount is too high')
  })

  it('refuses an order whose deposit amount exceeds the request', async function () {
    // TRUST BOUNDARY: `inAmount` comes back from the provider and becomes a
    // signed spend, so a response asking for more of the source asset than the
    // user requested must not reach `makeSpend`.
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      orderOverrides: { inAmount: 2600 }
    })

    let error: unknown
    try {
      await quoteSonicToStellar(run)
    } catch (caught: unknown) {
      error = caught
    }
    expect(String(error)).contains('above the requested amount')
  })

  it('accepts an order that repeats the amount with float rounding', async function () {
    // The nearest JSON number is above the request:
    const nativeAmount = '1300123456789012345678'
    const inAmount = 1300.1234567890124
    for (const quoteFor of ['from', 'max'] as const) {
      const wallet = makeFakeWallet(
        {
          pluginId: 'sonic',
          currencyCode: 'S',
          decimals: 18,
          address: '0x1111111111111111111111111111111111111111',
          balance: nativeAmount
        },
        capture
      )
      const run = makeScriptedPlugin({
        quotes: [{ ...privateQuote, amountIn: inAmount }]
      })
      const quote = await quoteSonicToStellar(run, {
        fromWallet: wallet,
        nativeAmount,
        quoteFor
      })
      expect(quote.fromNativeAmount).equals(nativeAmount)
    }
  })

  it('refuses an order for less than the request, past rounding', async function () {
    const outcome = async (script: Script): Promise<string> =>
      await quoteSonicToStellar(makeScriptedPlugin(script)).then(
        quote => quote.fromNativeAmount,
        (error: unknown) => String(error)
      )

    // The request is for 1300 S:
    expect(
      await outcome({
        quotes: [privateQuote],
        orderOverrides: { inAmount: 650 }
      })
    ).contains('deposit amount below the requested amount')
    expect(
      await outcome({
        quotes: [privateQuote],
        orderOverrides: { inAmount: 1299.99 }
      })
    ).equals('1299990000000000000000')
    expect(
      await outcome({
        quotes: [dexQuote],
        dexMetadata: { value: '650000000000000000000' }
      })
    ).contains('transaction value below the requested amount')
  })

  it('accepts a numeric deposit tag and ignores a blank one', async function () {
    // A numeric destination tag is the common shape on memo chains, and the
    // valid tag `0` is numeric too. A string-only cleaner rejects both, taking
    // the whole order down; a blank one becomes an empty memo on the deposit.
    const numeric = makeScriptedPlugin({
      quotes: [privateQuote],
      orderOverrides: { depositTag: 0 }
    })
    await quoteSonicToStellar(numeric)
    expect(numeric.orderBodies.length).equals(1)

    const blank = makeScriptedPlugin({
      quotes: [privateQuote],
      orderOverrides: { depositTag: '' }
    })
    await quoteSonicToStellar(blank)
    expect(blank.orderBodies.length).equals(1)
  })

  it('rounds a minimum up and a maximum down', async function () {
    // A minimum that rounds DOWN lets a deposit through that the provider then
    // rejects; a maximum that rounds UP offers a ceiling the provider will not
    // honor. XLM's 7 decimals make both directions visible: each limit below
    // carries an eighth decimal place, so the native value is fractional and
    // the rounding has to pick a side.
    const quoteStellarToSonic = async (
      run: ScriptedRun,
      overrides: Partial<EdgeSwapRequest> = {}
    ): Promise<EdgeSwapQuote> =>
      await run.plugin.fetchSwapQuote(
        ({
          fromWallet: stellarWallet,
          toWallet: sonicWallet,
          fromTokenId: null,
          toTokenId: null,
          nativeAmount: '10000000', // 1 XLM
          quoteFor: 'from',
          ...overrides
        } as unknown) as EdgeSwapRequest,
        undefined,
        { infoPayload: {} }
      )

    const belowRun = makeScriptedPlugin({
      quotes: [{ ...privateQuote, min: 1.00000004, max: 1000 }]
    })
    let belowError: any
    try {
      await quoteStellarToSonic(belowRun)
    } catch (caught: unknown) {
      belowError = caught
    }
    expect(belowError?.name).equals('SwapBelowLimitError')
    // 1.00000004 XLM is 10000000.4 stroops, which rounds UP:
    expect(belowError?.nativeMin).equals('10000001')

    const aboveRun = makeScriptedPlugin({
      quotes: [{ ...privateQuote, min: 0.0001, max: 0.90000005 }]
    })
    let aboveError: any
    try {
      await quoteStellarToSonic(aboveRun)
    } catch (caught: unknown) {
      aboveError = caught
    }
    expect(aboveError?.name).equals('SwapAboveLimitError')
    // 0.90000005 XLM is 9000000.5 stroops, which rounds DOWN:
    expect(aboveError?.nativeMax).equals('9000000')
  })

  it('falls through to the next route when a deposit address is in use', async function () {
    // A fixed-rate route's static deposit address can be held by another live
    // order (409 STATIC_DEPOSIT_IN_USE). That is the one order failure worth
    // retrying on a different route, and it is recognized by the envelope's
    // machine-readable `code`, not by searching the raw body: a code that also
    // appeared inside a human-readable message would match a substring test on
    // a response that meant something else.
    const run = makeScriptedPlugin({
      quotes: [privateQuote, { ...privateQuote, quoteId: 'q-private-2' }],
      orderStatuses: [409, 200]
    })
    await quoteSonicToStellar(run)

    expect(run.orderBodies.length).equals(2)
    expect(JSON.parse(run.orderBodies[0]).quoteId).equals('q-private')
    expect(JSON.parse(run.orderBodies[1]).quoteId).equals('q-private-2')
  })

  it('bounds a reverse quote deposit by the route from-side ceiling', async function () {
    // A reverse quote pins the RECEIVE amount, so the send side is the
    // provider's to price and `request.nativeAmount` says nothing about it.
    // The route's own published `max` is the local bound that remains, and an
    // order asking for more than it must not become a signed spend.
    const run = makeScriptedPlugin({
      quotes: [
        {
          ...privateQuote,
          amountIn: 1000,
          minOut: 0.01,
          maxOut: 1000,
          min: 1,
          max: 1200
        }
      ],
      orderOverrides: { inAmount: 5000 }
    })

    let error: unknown
    try {
      await quoteSonicToStellar(run, {
        quoteFor: 'to',
        nativeAmount: '1500000' // 0.15 XLM, inside minOut/maxOut
      })
    } catch (caught: unknown) {
      error = caught
    }
    expect(String(error)).contains('above the requested amount')
  })

  it('bounds a reverse quote deposit by its quoted send amount', async function () {
    // Routes commonly publish `max: 9007199254740991`, which bounds nothing.
    // The send amount the route quoted is the bound that remains: an order
    // asking for more than it (beyond rounding) disagrees with its own quote.
    const run = makeScriptedPlugin({
      quotes: [
        {
          ...privateQuote,
          amountIn: 1000,
          minOut: 0.01,
          maxOut: 1000,
          min: 1,
          max: 9007199254740991
        }
      ],
      orderOverrides: { inAmount: 1020 }
    })

    let error: unknown
    try {
      await quoteSonicToStellar(run, {
        quoteFor: 'to',
        nativeAmount: '1500000' // 0.15 XLM, inside minOut/maxOut
      })
    } catch (caught: unknown) {
      error = caught
    }
    expect(String(error)).contains('above the requested amount')
  })

  it('accepts a reverse quote order that restates its quote with rounding', async function () {
    const run = makeScriptedPlugin({
      quotes: [
        {
          ...privateQuote,
          amountIn: 1000,
          minOut: 0.01,
          maxOut: 1000,
          min: 1
        }
      ],
      orderOverrides: { inAmount: 1000.12 }
    })

    const quote = await quoteSonicToStellar(run, {
      quoteFor: 'to',
      nativeAmount: '1500000'
    })
    expect(quote.fromNativeAmount).equals('1000120000000000000000')
  })

  it('declines a same-asset request that did not ask for privacy', async function () {
    // Every other plugin rejects a swap from an asset to itself as a no-op.
    // Only a private request makes that route worth paying for.
    const run = makeScriptedPlugin({
      quotes: [privateQuote]
    })
    const error = await quoteSonicToStellar(run, {
      toWallet: sonicWallet
    }).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(String(error)).contains('SwapCurrencyError')
    expect(run.quoteUrls.length).equals(0)
  })

  it('never retries before the window the API asked for', function () {
    // Houdini's 1-per-minute exchange budget reports `retryAfter` near 60. The
    // 30s cap on our own doubling used to truncate that, so the retry fired
    // while still inside the window, drew another 429, and spent the retries
    // for nothing.
    expect(rateLimitDelayMs(0, 60)).is.at.least(60000)
    expect(rateLimitDelayMs(2, 60)).is.at.least(60000)

    // Without a reported window the cap still bounds our own growth.
    expect(rateLimitDelayMs(0, undefined)).equals(1000)
    expect(rateLimitDelayMs(9, undefined)).equals(30000)
  })

  it('reports a floating rate on a forward quote and a fixed one on a reverse quote', async function () {
    // Houdini prices exact-out on fixed-rate quotes alone. A forward quote
    // floats whether the route is private or standard, so labelling every
    // quote fixed showed a locked receive amount for a leg that can still move.
    const forward = makeScriptedPlugin({
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(forward)
    const forwardAction = capture.savedAction as { isEstimate?: boolean }
    expect(forwardAction.isEstimate).equals(true)

    const reverse = makeScriptedPlugin({
      quotes: [{ ...standardQuote, minOut: 0.01, maxOut: 1000 }]
    })
    await quoteSonicToStellar(reverse, {
      quoteFor: 'to',
      nativeAmount: '1500000' // 0.15 XLM, priced on the receive side
    })
    const reverseAction = capture.savedAction as { isEstimate?: boolean }
    expect(reverseAction.isEstimate).equals(false)
    expect(reverse.quoteUrls[0]).contains('amountType=receive')
    expect(reverse.quoteUrls[0]).contains('fixed=true')
  })

  it('names the payout wallet on a swap into one of the user wallets', async function () {
    const run = makeScriptedPlugin({
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run)
    const action = capture.savedAction as Record<string, unknown>
    expect(action.actionType).equals('swap')
    expect(action.payoutWalletId).equals(stellarWallet.id)
  })

  it('links an order to its status page on the Houdini app', async function () {
    // The status page is served by the app host and reads the order id from a
    // query parameter. The marketing site has no order route.
    const run = makeScriptedPlugin({
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run)
    const action = capture.savedAction as Record<string, unknown>
    expect(action.orderId).equals('order-q-private')
    expect(action.orderUri).equals(
      'https://app.houdiniswap.com/order-details?houdiniId=order-q-private'
    )
  })

  it('marks a swap into a user wallet private only when privacy was required', async function () {
    // The same private route serves both requests, so the route type cannot
    // name the flow: only the request's demand does.
    for (const privacy of [undefined, 'required'] as const) {
      const run = makeScriptedPlugin({
        quotes: [privateQuote]
      })
      await quoteSonicToStellar(run, ({
        privacy
      } as unknown) as Partial<EdgeSwapRequest>)
      const action = capture.savedAction as Record<string, unknown>
      expect(action.actionType).equals('swap')
      expect(action.privacy).equals(privacy === 'required')
    }
  })

  it('writes a send action for a pasted-address destination', async function () {
    // A pasted address has no wallet behind it, so the action is a send: it
    // carries the recipient and whether the route was private, and names no
    // payout wallet (the synthetic id resolves to nothing).
    const toAddress = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H'
    const stellarDestination = makeFakeSyntheticDestination({
      pluginId: 'stellar',
      currencyCode: 'XLM',
      decimals: 7,
      toAddress
    })

    for (const privacy of [undefined, 'required'] as const) {
      const run = makeScriptedPlugin({
        quotes: [privateQuote]
      })
      await quoteSonicToStellar(run, ({
        toWallet: stellarDestination,
        privacy
      } as unknown) as Partial<EdgeSwapRequest>)
      const action = capture.savedAction as Record<string, unknown>
      expect(action.actionType).equals('swapSend')
      expect(action.payoutAddress).equals(toAddress)
      expect(action.privacy).equals(privacy === 'required')
      expect(action).not.to.have.property('payoutWalletId')
    }
  })

  it('retries a rate-limited call behind the window the API reports', async function () {
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      quoteStatuses: [429, 200],
      retryAfter: 1
    })
    const quote = await quoteSonicToStellar(run)

    expect(quote.pluginId).equals('houdini')
    expect(run.quoteUrls.length).equals(2)
    expect(run.warnings).deep.equals([])
  })

  it('names the rate limit rather than the route once retries are spent', async function () {
    // A 429 must never surface as "this pair is unavailable": the pair is
    // fine, the caller was too fast, and the two failures want different
    // handling from both the user and the send scene pair-capability cache.
    const run = makeScriptedPlugin({
      quotes: [privateQuote],
      quoteStatuses: [429],
      retryAfter: 0
    })
    let error: unknown
    await quoteSonicToStellar(run).catch((caught: unknown) => {
      error = caught
    })

    expect(String(error)).contains('rate limit exceeded')
    expect(String(error)).does.not.contain('SwapCurrencyError')
    // Three retries on top of the first attempt, then it gives up:
    expect(run.quoteUrls.length).equals(4)
    expect(run.warnings.length).equals(1)
    expect(run.warnings[0]).contains('gave up after 4 attempts')
  })
})
