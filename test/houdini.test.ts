/**
 * Acceptance tests for the Houdini plugin.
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
 * tests exercise token resolution, quoting (both directions), order creation
 * (including a destination tag), and `SwapOrder` construction.
 */
import { expect } from 'chai'
import { makeConfig } from 'cleaner-config'
import {
  asArray,
  asJSON,
  asNumber,
  asObject,
  asString,
  Cleaner
} from 'cleaners'
import { createHash } from 'crypto'
import {
  EdgeAddress,
  EdgeCurrencyWallet,
  EdgeMemo,
  EdgeSwapQuote,
  EdgeSwapRequest,
  InsufficientFundsError
} from 'edge-core-js/types'
import fs from 'fs'
import { describe, it } from 'mocha'
import path from 'path'

import {
  DEX_CONFIRM_RATE_LIMIT_WAIT_MS,
  makeHoudiniPlugin,
  quoteValidUntilMs,
  rateLimitDelayMs,
  rateLimitMessage
} from '../src/swap/central/houdini'
import { snooze } from '../src/util/utils'
import { asTestConfig } from './testconfig'

const config = makeConfig(asTestConfig, './testconfig.json')

const FIXTURE_DIR = path.join(__dirname, 'houdiniFixtures')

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

/**
 * A 429 in the shape the live API sends, for a per-minute budget of `limit`
 * calls of the given kind.
 */
const rateLimitReply = (
  limit: number,
  operationType: string,
  retryAfter?: number
): object => ({
  code: 'RATE_LIMIT_EXCEEDED',
  requestId: '00000000-0000-0000-0000-000000000000',
  ...(retryAfter == null ? {} : { retryAfter }),
  meta: {
    ...(retryAfter == null ? {} : { retryAfter }),
    limit,
    windowType: 'minute',
    operationType,
    tier: 'pro'
  },
  message: `PRO tier: ${limit} ${operationType} requests per minute.`
})

/** Runs `run` with `Date.now` ahead by `skewMs`, read anew on every call. */
async function withClock<T>(
  skewMs: (realNowMs: number) => number,
  run: () => Promise<T>
): Promise<T> {
  const realNow = Date.now
  Date.now = () => {
    const nowMs = realNow()
    return nowMs + skewMs(nowMs)
  }
  try {
    return await run()
  } finally {
    Date.now = realNow
  }
}

/**
 * Runs `run` with every timer firing at once and the clock moved ahead by its
 * delay. Returns the delays asked for, in order.
 */
async function withSkippedWaits(
  run: () => Promise<unknown>
): Promise<number[]> {
  const realSetTimeout = global.setTimeout
  const waits: number[] = []
  let skippedMs = 0
  global.setTimeout = ((callback: () => void, ms: number = 0) => {
    waits.push(ms)
    skippedMs += ms
    return realSetTimeout(callback, 0)
  }) as typeof setTimeout
  try {
    await withClock(() => skippedMs, run)
  } finally {
    global.setTimeout = realSetTimeout
  }
  return waits
}

/** The last create-exchange request body, for asserting what went out. */
let lastExchangeBody: string | undefined

/**
 * Disk-caching fetch. Replays a saved fixture when present; otherwise hits the
 * live API, persists the response, and retries once on a rate-limit response
 * after the server-reported backoff.
 */
const cachingFetch = async (
  url: string,
  opts: {
    method?: string
    headers?: { [key: string]: string }
    body?: string
  } = {}
): Promise<FetchResponseLike> => {
  const method = opts.method ?? 'GET'
  const body = opts.body ?? ''
  if (method === 'POST' && url.endsWith('/exchanges')) {
    lastExchangeBody = body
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

interface FakeToken {
  currencyCode: string
  denominations: Array<{ name: string; multiplier: string }>
  networkLocation: { contractAddress: string }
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
    /** What `makeSpend` throws, for a spend the wallet cannot build. */
    spendError?: Error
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
    spendError,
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
      if (spendError != null) throw spendError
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
/** A ZIP-316 test vector with a P2PKH receiver, and that receiver's t1. */
const ZCASH_UNIFIED_ADDRESS =
  'u1pg2aaph7jp8rpf6yhsza25722sg5fcn3vaca6ze27hqjw7jvvhhuxkpcg0ge9xh6drsgdkda8qjq5chpehkcpxf87rnjryjqwymdheptpvnljqqrjqzjwkc2ma6hcq666kgwfytxwac8eyex6ndgr6ezte66706e3vaqrd25dzvzkc69kw0jgywtd0cmq52q5lkw6uh7hyvzjse8ksx'
const ZCASH_UNIFIED_RECEIVER = 't1cN2ZVWzWcVRrnfeQzmkpLhzQ4dYRv8yRY'
/** A ZIP-316 test vector with shielded receivers only. */
const ZCASH_SHIELDED_UNIFIED_ADDRESS =
  'u1ay3aawlldjrmxqnjf5medr5ma6p3acnet464ht8lmwplq5cd3ugytcmlf96rrmtgwldc75x94qn4n8pgen36y8tywlq6yjk7lkf3fa8wzjrav8z2xpxqnrnmjxh8tmz6jhfh425t7f3vy6p4pd3zmqayq49efl2c4xydc0gszg660q9p'
/** A unified address whose transparent receiver is P2SH (t3). */
const ZCASH_P2SH_UNIFIED_ADDRESS =
  'u1pcx39dfudzx9uaas89vu34vgna22q0nz3hgcvx46y87uev2e0f74cr3vd2ukgj0u9fsng2j68hfdyzu0s76k4gdwj6u9mh3fla6kum859dt8z7dgsw5n747lwaxaf0n982yxw56zlxj'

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
          denominations: [{ name: 'USDC', multiplier: '1000000' }],
          networkLocation: { contractAddress: usdcContract }
        }
      }
    },
    capture
  )

  const fetchQuote = async (
    request: EdgeSwapRequest
  ): Promise<EdgeSwapQuote> => {
    capture.depositAddress = undefined
    lastExchangeBody = undefined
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
    expect(lastExchangeBody).is.a('string')
    const orderBody = JSON.parse(lastExchangeBody ?? '{}')
    expect(orderBody.addressTo).equals('rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe')
    expect(orderBody.destinationTag).equals('12345')
  })

  it('orders a token payout to a pasted address', async function () {
    // TRX -> USDT on Tron, sent to an address with no wallet behind it. The
    // destination token is found by its contract address on the synthetic
    // wallet, the same way a token in a user wallet is.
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
          denominations: [{ name: 'USDT', multiplier: '1000000' }],
          networkLocation: { contractAddress: usdtTronContract }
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
    expect(lastExchangeBody).is.a('string')
    const orderBody = JSON.parse(lastExchangeBody ?? '{}')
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

/**
 * A scripted "status" meaning the call never got an answer. The fetch rejects
 * the way the Android bridge does, naming the request URL.
 */
const TRANSPORT_FAILURE = 0

/** A scripted reply body whose connection drops before the body arrives. */
const DROPPED_BODY = Symbol('dropped body')

/** Reads a reply captured live, kept as its status and parsed body. */
function readCapturedReply<T>(
  file: string,
  asBody: Cleaner<T>
): { status: number; body: T } {
  const text = fs.readFileSync(
    path.join(__dirname, 'houdiniReplies', file),
    'utf8'
  )
  return asJSON(asObject({ status: asNumber, body: asBody }))(text)
}

/**
 * Houdini's reply when it could not price the route an order was created on,
 * captured live from `POST /v2/exchanges`. The next route created fine.
 */
const PRICE_QUOTES_NOT_RETRIEVED = readCapturedReply(
  'exchanges-503-price-quotes-not-retrieved.json',
  asObject({ code: asString, message: asString }).withRest
).body

/**
 * The amount Houdini echoed for a wei-precise send of 0.021056825373598826
 * ETH, captured live from `GET /v2/quotes`. The wire reads
 * 0.021056825373598827: the request, round-tripped through a double.
 */
const WEI_PRECISE_ECHO = readCapturedReply(
  'quotes-200-wei-precise-amount-echo.json',
  asObject({
    quotes: asArray(asObject({ type: asString, amountIn: asNumber }))
  })
).body.quotes.find(quote => quote.type === 'private')?.amountIn

/**
 * Houdini's 429 once a key's daily quote budget is spent, captured live from
 * `GET /v2/quotes`. `retryAfter` is the rest of the day.
 */
const DAILY_QUOTE_BUDGET_SPENT: ScriptedReply = readCapturedReply(
  'quotes-429-daily-quote-budget.json',
  asObject({ code: asString, retryAfter: asNumber }).withRest
)

/** A scripted reply with an explicit status and body. */
interface ScriptedReply {
  status: number
  body: unknown
  /** Send a string `body` as it is, for a reply that is not JSON at all. */
  raw?: boolean
}

/** A proxy's own page, served with a success status in place of a reply. */
const HTML_WITH_200: ScriptedReply = {
  status: 200,
  body: '<html><h1>Just a moment...</h1></html>',
  raw: true
}

/** The router a scripted dex order asks the source wallet to call. */
const DEX_ROUTER = '0x3333333333333333333333333333333333333333'

interface Script {
  /**
   * What the token list reports in the native coin's address field. Houdini
   * spells it `null` on most chains, as an empty string on others, and as a
   * contract-style address on TON, which is the whole point of these cases.
   */
  nativeAddress: string | null
  quotes: ScriptedQuote[]
  /**
   * HTTP statuses handed to successive `quotes` calls. The final entry repeats
   * once the list runs out, so `[429]` rate-limits forever and `[429, 200]`
   * rate-limits once. Every status list also takes `TRANSPORT_FAILURE`.
   */
  quoteStatuses?: Array<number | ScriptedReply>
  /**
   * Chains the provider lists tokens for but serves no native coin on. The
   * token list still answers 200 for them, it just holds nothing that matches,
   * which is how celo, fantom and polkadot actually behave.
   */
  unservedChains?: string[]
  /**
   * The chain name token rows report, keyed by the name the query used. The
   * provider does not always echo the query: a `bitcoincash` query answers
   * with rows whose `chain` is `bch`.
   */
  chainAliases?: Record<string, string>
  /**
   * An error body the create-exchange call answers with (status 400) instead of
   * an order, for asserting how a rejection is phrased to the user.
   */
  orderError?: unknown
  /**
   * HTTP statuses handed to successive `exchanges` calls, same repeat-last rule
   * as `quoteStatuses`. A 429 answers with the rate-limit envelope, a 409 with
   * the `STATIC_DEPOSIT_IN_USE` one and a 503 with the live
   * `PRICE_QUOTES_NOT_RETRIEVED` one. An entry can also give the reply whole.
   */
  orderStatuses?: Array<number | ScriptedReply>
  /**
   * HTTP statuses handed to successive `tokens` calls, same repeat-last rule as
   * `quoteStatuses`. A non-200 is the provider failing to answer, which must
   * not be mistaken for a miss.
   */
  tokenStatuses?: Array<number | ScriptedReply>
  /**
   * Holds every `tokens` reply until it settles, so a test can line up
   * overlapping quotes behind one in-flight lookup.
   */
  tokenGate?: Promise<void>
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
  /** Leaves `outAmount` off every dex order. */
  dexOmitsOutAmount?: boolean
  /**
   * HTTP statuses handed to successive `dex/confirmTx` calls, same repeat-last
   * rule as `quoteStatuses`.
   */
  confirmStatuses?: number[]
  /**
   * HTTP statuses autobot hands to successive dex reports, same repeat-last
   * rule as `quoteStatuses`.
   */
  autobotStatuses?: number[]
  /** Autobot's report call fails without an answer, as on a network error. */
  autobotThrows?: boolean
  /** Leave `autobotUrl` out of the init options. */
  noAutobot?: boolean
}

interface ScriptedRun {
  plugin: ReturnType<typeof makeHoudiniPlugin>
  /** Every `quotes` URL requested, in order. */
  quoteUrls: string[]
  /** Every `tokens` URL requested, in order, to prove lookups are cached. */
  tokenUrls: string[]
  /** Every `exchanges` body posted, in order. */
  orderBodies: string[]
  /** Every `dex/confirmTx` body posted, in order. */
  confirmBodies: string[]
  /** Every `log.error` line, joined the way a console would. */
  errors: string[]
  /** Every dex report body sent to autobot, in order. */
  autobotBodies: string[]
  warnings: string[]
  infos: string[]
}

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
    nativeAddress,
    quotes,
    quoteStatuses = [200],
    unservedChains = [],
    chainAliases = {},
    orderError,
    orderStatuses = [200],
    tokenStatuses = [200],
    tokenGate,
    retryAfter,
    orderOverrides = {},
    dexMetadata = {},
    dexOmitsOutAmount = false,
    confirmStatuses = [200],
    autobotStatuses = [200],
    autobotThrows = false,
    noAutobot = false
  } = script
  const run: ScriptedRun = {
    plugin: (undefined as unknown) as ReturnType<typeof makeHoudiniPlugin>,
    quoteUrls: [],
    tokenUrls: [],
    orderBodies: [],
    confirmBodies: [],
    autobotBodies: [],
    errors: [],
    warnings: [],
    infos: []
  }
  let quoteCall = 0
  let tokenCall = 0
  let orderCall = 0
  let confirmCall = 0
  let autobotCall = 0

  const reply = (
    status: number,
    body: unknown,
    raw: boolean = false
  ): FetchResponseLike => {
    const text = raw ? String(body) : JSON.stringify(body)
    const readText = async (): Promise<string> => {
      if (body === DROPPED_BODY) throw new TypeError('network error')
      return text
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => JSON.parse(await readText()),
      text: readText
    }
  }

  const transportFailure = (url: string): Error =>
    new Error(`Native fetch: ${url}`)

  const scriptedFetch = async (
    url: string,
    opts: { method?: string; body?: string } = {}
  ): Promise<FetchResponseLike> => {
    if (url === 'https://autobot-wusa1.edge.app/api/houdini') {
      expect(opts.method).equals('PUT')
      run.autobotBodies.push(opts.body ?? '')
      if (autobotThrows) throw new Error('socket hang up')
      const autobotStatus =
        autobotStatuses[Math.min(autobotCall++, autobotStatuses.length - 1)]
      return reply(autobotStatus, autobotStatus === 200 ? {} : 'report failed')
    }

    const path = url.slice(url.indexOf('/v2/') + 4)

    if (path.startsWith('tokens')) {
      run.tokenUrls.push(path)
      await tokenGate
      const tokenStatus =
        tokenStatuses[Math.min(tokenCall++, tokenStatuses.length - 1)]
      if (typeof tokenStatus === 'object') {
        return reply(tokenStatus.status, tokenStatus.body, tokenStatus.raw)
      }
      if (tokenStatus === TRANSPORT_FAILURE) throw transportFailure(url)
      if (tokenStatus === 429) {
        return reply(429, rateLimitReply(5, 'token', retryAfter))
      }
      if (tokenStatus !== 200)
        return reply(tokenStatus, { code: 'NOPE', message: 'nope' })
      const chain = /chain=([^&]*)/.exec(path)?.[1] ?? ''
      if (unservedChains.includes(chain)) {
        // The provider answers, it just has no native to offer:
        return reply(200, { tokens: [] })
      }
      const rowChain = chainAliases[chain] ?? chain
      const native = {
        id: `${chain}-native`,
        address: nativeAddress,
        chain: rowChain
      }
      // `mainnet=true` answers with the chain's coin alone, as the live API
      // does, whatever that coin's address field says:
      if (path.includes('mainnet=true')) return reply(200, { tokens: [native] })
      return reply(200, {
        tokens: [
          // A contract token on the same chain, to prove an address match is
          // picking the right entry rather than the first one:
          {
            id: `${chain}-token`,
            address: '0x0000000000000000000000000000000000000001',
            chain: rowChain
          },
          native
        ]
      })
    }

    if (path.startsWith('quotes')) {
      run.quoteUrls.push(path)
      const status =
        quoteStatuses[Math.min(quoteCall++, quoteStatuses.length - 1)]
      if (typeof status === 'object') {
        return reply(status.status, status.body, status.raw)
      }
      if (status === TRANSPORT_FAILURE) throw transportFailure(url)
      if (status === 429) {
        return reply(429, rateLimitReply(5, 'quote', retryAfter))
      }
      return reply(200, { quotes })
    }

    if (path.startsWith('exchanges')) {
      run.orderBodies.push(opts.body ?? '')
      const orderStatus =
        orderStatuses[Math.min(orderCall++, orderStatuses.length - 1)]
      if (typeof orderStatus === 'object') {
        return reply(orderStatus.status, orderStatus.body, orderStatus.raw)
      }
      if (orderStatus === TRANSPORT_FAILURE) throw transportFailure(url)
      if (orderStatus === 503) return reply(503, PRICE_QUOTES_NOT_RETRIEVED)
      if (orderStatus === 429) {
        return reply(429, rateLimitReply(1, 'exchange', retryAfter))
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
          outAmount: dexOmitsOutAmount ? undefined : used?.amountOut ?? 100,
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
      if (confirmStatus === TRANSPORT_FAILURE) throw transportFailure(url)
      if (confirmStatus === 429) {
        return reply(429, rateLimitReply(1, 'confirm', retryAfter))
      }
      return reply(confirmStatus, confirmStatus === 200 ? {} : 'confirm failed')
    }

    throw new Error(`Unscripted Houdini path: ${path}`)
  }

  const info = (...args: unknown[]): void => {
    run.infos.push(args.map(String).join(' '))
  }
  const log = Object.assign(info, {
    warn: (...args: unknown[]) => {
      run.warnings.push(args.map(String).join(' '))
    },
    error: (...args: unknown[]) => {
      run.errors.push(args.map(String).join(' '))
    },
    crash: async () => {},
    breadcrumb: () => {}
  })

  run.plugin = makeHoudiniPlugin(({
    initOptions: {
      apiKey: 'SCRIPTED',
      apiSecret: 'SCRIPTED',
      ...(noAutobot ? {} : { autobotUrl: 'https://autobot-wusa1.edge.app' })
    },
    io: { fetch: scriptedFetch, fetchCors: scriptedFetch },
    log
  } as unknown) as Parameters<typeof makeHoudiniPlugin>[0])

  return run
}

describe('houdini offline behaviors', function () {
  // The rate-limit cases wait out the plugin's own backoff (1s, 2s, 4s):
  this.timeout(30000)

  const capture: SpendCapture = {}

  /** Sonic and Stellar are two of the empty-string-native chains. */
  const sonicWallet = makeFakeWallet(
    {
      pluginId: 'sonic',
      currencyCode: 'S',
      decimals: 18,
      address: '0x1111111111111111111111111111111111111111',
      balance: SONIC_NATIVE_AMOUNT,
      evmChainId: 146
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

  it('resolves a native coin whose contract address is an empty string', async function () {
    // Both sides of this pair are chains Houdini reports with `address: ""`,
    // and `"" == null` is false, so a native lookup that tests the address
    // finds nothing for either and every quote fails before reaching the
    // provider.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote]
    })
    const quote = await quoteSonicToStellar(run)

    expect(quote.pluginId).equals('houdini')
    expect(capture.depositAddress).equals('DEPOSIT_ADDRESS')
    expect(run.quoteUrls[0]).contains('from=sonic-native')
    expect(run.quoteUrls[0]).contains('to=xlm-native')
  })

  it('resolves a native coin whose contract address is null', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: null,
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run)
    expect(run.quoteUrls[0]).contains('from=sonic-native')
  })

  it('resolves a native coin that carries a contract-style address', async function () {
    // TON's coin is listed with an address (`EQAA...M9c`) exactly like a
    // token. The lookup asks for the chain's coin with `mainnet=true`, so the
    // row it gets back is the native whatever its address field holds.
    const run = makeScriptedPlugin({
      nativeAddress: 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c',
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run)
    expect(run.quoteUrls[0]).contains('from=sonic-native')
    expect(run.quoteUrls[0]).contains('to=xlm-native')
  })

  it('resolves a native coin whose rows name the chain differently', async function () {
    // The provider does not always echo the chain it was asked about: a
    // `bitcoincash` query answers with rows on `bch`. A lookup that matched
    // rows against the queried name discarded the only row returned, so BCH
    // could never be quoted in either direction.
    const run = makeScriptedPlugin({
      nativeAddress: null,
      quotes: [privateQuote],
      chainAliases: { sonic: 'sonic-mainnet', xlm: 'stellar' }
    })
    await quoteSonicToStellar(run)
    expect(run.quoteUrls[0]).contains('from=sonic-native')
    expect(run.quoteUrls[0]).contains('to=xlm-native')
  })

  it('declines when privacy is required and only transparent routes exist', async function () {
    // Below Houdini's 25 USD private floor the API answers with standard and
    // dex routes only. Handing one of those to a caller that asked for privacy
    // would be a downgrade it cannot detect, so the plugin declines instead.
    const run = makeScriptedPlugin({
      nativeAddress: '',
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
      nativeAddress: '',
      quotes: [standardQuote, dexQuote]
    })
    await quoteSonicToStellar(run)
    expect(JSON.parse(run.orderBodies[0]).quoteId).equals('q-standard')
  })

  it('prefers a private route over a better-priced standard one', async function () {
    // The standard quote pays out more here. Privacy still wins the ranking,
    // because a transparent route is not a cheaper version of a private one.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [standardQuote, privateQuote]
    })
    await quoteSonicToStellar(run)
    expect(JSON.parse(run.orderBodies[0]).quoteId).equals('q-private')
  })

  it('takes a dex route for a plain send from a native EVM coin', async function () {
    // Some destinations are served by dex routes alone (every route into
    // Monad is one). A plain request takes one when nothing else is on offer:
    // the wallet signs the router call itself and reports the txid after.
    const run = makeScriptedPlugin({ nativeAddress: '', quotes: [dexQuote] })
    const quote = await quoteSonicToStellar(run)

    const orderBody = JSON.parse(run.orderBodies[0])
    expect(orderBody.quoteId).equals('q-dex')
    expect(orderBody.addressFrom).equals(
      '0x1111111111111111111111111111111111111111'
    )
    expect(capture.depositAddress).equals(DEX_ROUTER)
    expect(capture.nativeAmount).equals(SONIC_NATIVE_AMOUNT)
    expect(capture.memos).deep.equals([{ type: 'hex', value: 'abcdef' }])

    // Autobot confirms the order with Houdini, which keeps working after
    // the app closes, so the plugin does not also confirm it:
    await quote.approve()
    expect(JSON.parse(run.autobotBodies[0])).deep.equals({
      orderId: 'order-q-dex',
      txHash: '0xtxhash'
    })
    expect(run.confirmBodies.length).equals(0)
  })

  it('confirms a dex order directly when autobot cannot take the report', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      autobotStatuses: [503]
    })
    const quote = await quoteSonicToStellar(run)

    await quote.approve()
    expect(run.autobotBodies.length).equals(1)
    expect(JSON.parse(run.confirmBodies[0])).deep.equals({
      id: 'order-q-dex',
      txHash: '0xtxhash'
    })
    // The fallback names the order and the transaction:
    const fallbacks = run.warnings.filter(line => line.includes('Autobot'))
    expect(fallbacks.length).equals(1)
    expect(fallbacks[0]).contains('order-q-dex')
    expect(fallbacks[0]).contains('0xtxhash')
  })

  it('confirms a dex order directly when the autobot call throws', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      autobotThrows: true
    })
    const quote = await quoteSonicToStellar(run)

    await quote.approve()
    expect(run.autobotBodies.length).equals(1)
    expect(JSON.parse(run.confirmBodies[0])).deep.equals({
      id: 'order-q-dex',
      txHash: '0xtxhash'
    })
    const fallbacks = run.warnings.filter(line => line.includes('Autobot'))
    expect(fallbacks.length).equals(1)
    expect(fallbacks[0]).contains('socket hang up')
  })

  it('confirms a dex order directly when no autobot is configured', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      noAutobot: true
    })
    const quote = await quoteSonicToStellar(run)

    await quote.approve()
    expect(run.autobotBodies.length).equals(0)
    expect(JSON.parse(run.confirmBodies[0])).deep.equals({
      id: 'order-q-dex',
      txHash: '0xtxhash'
    })
  })

  it('retries a direct dex confirmation the provider failed to take', async function () {
    // The transaction is already out, so the report is retried rather than
    // dropped on the first 5xx.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      autobotStatuses: [503],
      confirmStatuses: [503, 200]
    })
    const quote = await quoteSonicToStellar(run)

    await quote.approve()
    expect(run.confirmBodies.length).equals(2)
    expect(run.confirmBodies[1]).equals(run.confirmBodies[0])
    // The report landed, so nothing is left for support to do, and the log
    // still says what the first attempt ran into:
    expect(run.errors.length).equals(0)
    expect(run.infos.join(' ')).contains('attempt 1 of 3 failed for order')
  })

  it('completes the send when a dex confirmation never lands', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      autobotStatuses: [503],
      confirmStatuses: [500]
    })
    const quote = await quoteSonicToStellar(run)

    // The funds have left, so the approval still resolves:
    const result = await quote.approve()
    expect(result.transaction.txid).equals('0xtxhash')
    expect(run.confirmBodies.length).equals(3)
    // The attempt that gives up names the order and the transaction:
    const failures = run.errors.filter(line =>
      line.includes('confirmTx failed')
    )
    expect(failures.length).equals(1)
    expect(failures[0]).contains('order-q-dex')
    expect(failures[0]).contains('0xtxhash')
    expect(failures[0]).contains('attempt 3 of 3')
  })

  it('does not retry a dex confirmation once the rate limit is spent', async function () {
    // The rate-limit retries already waited out their own windows, so a
    // second confirmation attempt would only queue behind the same limit.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      autobotStatuses: [503],
      confirmStatuses: [429]
    })
    const quote = await quoteSonicToStellar(run)

    await quote.approve()
    const failures = run.errors.filter(line =>
      line.includes('confirmTx failed')
    )
    expect(failures.length).equals(1)
    expect(failures[0]).contains('rate limit')
  })

  it('does not hold a dex send open behind a long rate-limit window', async function () {
    // The funds have already left by the time the confirmation runs, so a
    // window of an hour fails the report to the log instead of hanging
    // `approve` for the hour.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      autobotStatuses: [503],
      confirmStatuses: [429],
      retryAfter: 3600
    })
    const quote = await quoteSonicToStellar(run)

    const start = Date.now()
    await quote.approve()
    expect(Date.now() - start).is.lessThan(5000)
    expect(run.confirmBodies.length).equals(1)
    expect(run.warnings.join(' ')).contains('dex/confirmTx rate limited')
    const failures = run.errors.filter(line =>
      line.includes('confirmTx failed')
    )
    expect(failures.length).equals(1)
    expect(failures[0]).contains('rate limit')
  })

  it('waits out a per-minute window before reporting a dex send', async function () {
    // The confirmation is the only link between the broadcast and the order,
    // so Houdini's one-per-minute window is waited out rather than dropped.
    // The clock skips the minute instead of the test sitting through it.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      noAutobot: true,
      confirmStatuses: [429, 200],
      retryAfter: 60
    })
    const quote = await quoteSonicToStellar(run)

    const waits = await withSkippedWaits(async () => await quote.approve())
    expect(waits).deep.equals([60000])
    expect(run.confirmBodies.length).equals(2)
    expect(run.errors.length).equals(0)
  })

  it('spends one rate-limit budget across every dex confirmation attempt', async function () {
    // A fresh budget per attempt would let a slow API hold `approve` open for
    // minutes after the funds have left. The clock jumps by the whole budget halfway through
    // the first one-second wait, so that wait spends it and the second
    // attempt's 429 gives up instead of waiting again.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      autobotStatuses: [503],
      confirmStatuses: [429, 503, 429, 200],
      retryAfter: 1
    })
    const quote = await quoteSonicToStellar(run)

    let waitStartMs = 0
    await withClock(
      nowMs => {
        if (run.confirmBodies.length === 1 && waitStartMs === 0) {
          waitStartMs = nowMs
        }
        const jumped = waitStartMs !== 0 && nowMs - waitStartMs > 500
        return jumped ? DEX_CONFIRM_RATE_LIMIT_WAIT_MS : 0
      },
      async () => await quote.approve()
    )
    expect(run.confirmBodies.length).equals(3)
    const failures = run.errors.filter(line =>
      line.includes('confirmTx failed')
    )
    expect(failures.length).equals(1)
    expect(failures[0]).contains('rate limit')
  })

  it('waits out a dex rate limit however long the earlier attempts took', async function () {
    // The budget counts waits alone, so slow requests leave room for a
    // per-minute window. The clock jumps by nearly the whole budget before the
    // first answer; the wait is still taken and the report still lands.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      autobotStatuses: [503],
      confirmStatuses: [429, 200],
      retryAfter: 1
    })
    const quote = await quoteSonicToStellar(run)

    await withClock(
      () =>
        run.confirmBodies.length >= 1
          ? DEX_CONFIRM_RATE_LIMIT_WAIT_MS - 500
          : 0,
      async () => await quote.approve()
    )
    expect(run.confirmBodies.length).equals(2)
    const failures = run.errors.filter(line =>
      line.includes('confirmTx failed')
    )
    expect(failures.length).equals(0)
  })

  it('does not retry a direct dex confirmation the provider refused', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      autobotStatuses: [503],
      confirmStatuses: [400]
    })
    const quote = await quoteSonicToStellar(run)

    await quote.approve()
    expect(run.confirmBodies.length).equals(1)
  })

  it('retries a dex confirmation that never got an answer', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      autobotStatuses: [503],
      confirmStatuses: [TRANSPORT_FAILURE, 200]
    })
    const quote = await quoteSonicToStellar(run)

    await quote.approve()
    expect(run.confirmBodies.length).equals(2)
  })

  it('logs a dropped dex confirmation once, with its cause', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      noAutobot: true,
      confirmStatuses: [TRANSPORT_FAILURE]
    })
    const quote = await quoteSonicToStellar(run)

    await quote.approve()
    expect(run.confirmBodies.length).equals(3)
    expect(run.warnings.length).equals(0)
    expect(run.errors.length).equals(1)
    expect(run.errors[0]).contains('attempt 3 of 3')
    expect(run.errors[0]).contains('Native fetch')
  })

  it('reports a dropped quote request without the request URL', async function () {
    // On Android a request that never got an answer rejects with
    // "Native fetch: <url>", which is meaningless to the user.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [TRANSPORT_FAILURE]
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(String(error)).contains(
      'Houdini: the request did not complete, please try again'
    )
    expect(String(error)).does.not.contain('http')
    // The URL still reaches the log, where support can use it:
    const failures = run.warnings.filter(line => line.includes('Native fetch'))
    expect(failures.length).equals(1)
    expect(failures[0]).contains('quotes?amount=')
  })

  it('reports a quote or token reply cut off partway', async function () {
    const dropped = { status: 200, body: DROPPED_BODY }
    for (const script of [
      { quoteStatuses: [dropped] },
      { tokenStatuses: [dropped] }
    ]) {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [privateQuote],
        ...script
      })
      const error = await quoteSonicToStellar(run).then(
        () => undefined,
        (error: unknown) => error
      )
      expect(String(error)).contains(
        'Houdini: the request did not complete, please try again'
      )
      expect(run.warnings.join()).contains('was cut off: TypeError')
    }
  })

  it('goes by the status of an error reply cut off partway', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [{ status: 502, body: DROPPED_BODY }]
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(String(error)).equals('Error: Houdini quotes failed (502)')
  })

  it('waits out a rate limit whose reply is cut off partway', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [{ status: 429, body: DROPPED_BODY }, 200]
    })
    await quoteSonicToStellar(run)
    expect(run.quoteUrls.length).equals(2)
  })

  it('reports a limit on the quote as a limit error', async function () {
    // The scenes show the amount as the problem only for the typed errors.
    // Houdini states the bound in USD, so none is carried.
    for (const [code, name, bound] of [
      ['AMOUNT_TOO_LOW', 'SwapBelowLimitError', 'nativeMin'],
      ['QUOTE_OVER_LIMIT', 'SwapAboveLimitError', 'nativeMax']
    ]) {
      for (const quoteFor of ['from', 'to'] as const) {
        const run = makeScriptedPlugin({
          nativeAddress: '',
          quotes: [privateQuote],
          quoteStatuses: [
            { status: 422, body: { code, message: 'The limit is 25 USD' } }
          ]
        })
        const error = await quoteSonicToStellar(run, { quoteFor }).then(
          () => undefined,
          (error: unknown) => error as { [key: string]: unknown }
        )
        expect(error?.name).equals(name)
        expect(error?.direction).equals(quoteFor)
        expect(error?.[bound]).equals('')
        // The number is in the log, at a level the app keeps by default:
        expect(run.warnings.length).equals(1)
        expect(run.warnings[0]).contains('The limit is 25 USD')
      }
    }
  })

  it('reports a limit error on requests only Houdini serves', async function () {
    // The scenes clear a limit error when the amount changes, and translate
    // it, for private requests and sends to an address like any other.
    const pastedAddress = { ...stellarWallet, id: 'synthetic://stellar' }
    for (const [name, overrides] of [
      ['private', { privacy: 'required' }],
      ['send to an address', { toWallet: pastedAddress }]
    ] as Array<[string, Partial<EdgeSwapRequest>]>) {
      for (const [code, errorName] of [
        ['AMOUNT_TOO_LOW', 'SwapBelowLimitError'],
        ['QUOTE_OVER_LIMIT', 'SwapAboveLimitError']
      ]) {
        const limit: ScriptedReply = {
          status: 422,
          body: { code, message: 'The limit is 60 USD' }
        }
        for (const scripted of [
          { quoteStatuses: [limit] },
          { orderStatuses: [limit] }
        ]) {
          const run = makeScriptedPlugin({
            nativeAddress: '',
            quotes: [privateQuote],
            ...scripted
          })
          const error = await quoteSonicToStellar(run, overrides).then(
            () => undefined,
            (error: unknown) => error as { [key: string]: unknown }
          )
          expect(error?.name, name).equals(errorName)
          expect(error?.direction, name).equals('from')
          // Houdini's number is in the log, at a level the app keeps:
          expect(run.warnings.length, name).equals(1)
          expect(run.warnings[0], name).contains('The limit is 60 USD')
        }
      }
    }
  })

  it('reports an unreadable quote reply without its body', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [HTML_WITH_200]
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(String(error)).equals(
      'HoudiniUnreadableError: Houdini quotes sent an unreadable reply (200)'
    )
    expect(run.warnings.join(' ')).contains('Just a moment')
  })

  it('does not read rows it cannot parse as an unsupported pair', async function () {
    const badQuotes = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [],
      quoteStatuses: [
        { status: 200, body: { quotes: [{ ...privateQuote, amountOut: '1' }] } }
      ]
    })
    const badTokens = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      tokenStatuses: [{ status: 200, body: { tokens: [{ id: 7 }] } }]
    })
    for (const run of [badQuotes, badTokens]) {
      const error = await quoteSonicToStellar(run).then(
        () => undefined,
        (error: unknown) => error
      )
      expect(String(error)).contains('sent an unreadable reply')
      const warnings = run.warnings.join(' ')
      expect(warnings).contains('1 unreadable rows of 1')
      // The request, the field and the row are what a format change needs:
      expect(warnings).contains(
        run === badQuotes ? 'quotes?amount=' : 'tokens?chain='
      )
      expect(warnings).contains('Expected a')
      expect(warnings).contains(
        run === badQuotes ? '"amountOut":"1"' : '{"id":7}'
      )
    }
    // The failure is not remembered as a token Houdini does not list:
    const tokenCalls = badTokens.tokenUrls.length
    const retryError = await quoteSonicToStellar(badTokens).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(String(retryError)).contains('sent an unreadable reply')
    expect(badTokens.tokenUrls.length).is.greaterThan(tokenCalls)

    // One bad row does not cost the user the good ones:
    const mixed = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [
        {
          status: 200,
          body: { quotes: [{ ...privateQuote, amountOut: '1' }, privateQuote] }
        }
      ]
    })
    await quoteSonicToStellar(mixed)
    expect(mixed.warnings.join(' ')).contains('1 unreadable rows of 2')
  })

  it('cuts a long reply short in the log', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [{ status: 502, body: 'x'.repeat(50000), raw: true }]
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(String(error)).equals('Error: Houdini quotes failed (502)')
    expect(run.warnings.length).equals(1)
    expect(run.warnings[0]).contains('quotes?amount=')
    expect(run.warnings[0].length).is.lessThan(2200)
    expect(run.warnings[0]).contains('(50000 characters)')
  })

  it('gives up on a rate-limited quote before the user stops waiting', async function () {
    // The GUI stops waiting on a provider after 60s. Sleeping out a 60s window
    // behind the quote call would leave the user with a timeout instead of
    // the rate-limit message.
    const start = Date.now()
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [429],
      retryAfter: 60
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(String(error)).contains('rate limit')
    expect(Date.now() - start).is.lessThan(5000)
    expect(run.quoteUrls.length).equals(1)
  })

  it('declines a dex route that needs a token approval first', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [{ ...dexQuote, requiresApproval: true }]
    })
    let error: unknown
    await quoteSonicToStellar(run).catch((caught: unknown) => {
      error = caught
    })
    expect(String(error)).contains('SwapCurrencyError')
    expect(run.orderBodies).deep.equals([])
  })

  it('logs the routes it passed over when none fits the request', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [standardQuote, { ...dexQuote, requiresApproval: true }]
    })
    const error = await quoteSonicToStellar(run, ({
      privacy: 'required'
    } as unknown) as Partial<EdgeSwapRequest>).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(String(error)).contains('SwapCurrencyError')
    // Declining is a normal answer, so it warns about nothing:
    expect(run.warnings).deep.equals([])
    const listed = run.infos.filter(line => line.includes('none of which fits'))
    expect(listed.length).equals(1)
    expect(listed[0]).contains('listed 2 routes')
    expect(listed[0]).contains('["standard","dex (needs approval)"]')
    expect(listed[0]).contains('"privateOnly":true')

    // An empty reply passes nothing over:
    const empty = makeScriptedPlugin({ nativeAddress: '', quotes: [] })
    await quoteSonicToStellar(empty).then(
      () => undefined,
      () => undefined
    )
    expect(empty.warnings).deep.equals([])
    expect(empty.infos.join()).does.not.contain('none of which fits')
  })

  it('declines a dex route from a coin on a chain that is not EVM', async function () {
    const run = makeScriptedPlugin({ nativeAddress: '', quotes: [dexQuote] })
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
      nativeAddress: '',
      quotes: [dexQuote],
      dexMetadata: { offChain: true }
    })
    let error: unknown
    await quoteSonicToStellar(run).catch((caught: unknown) => {
      error = caught
    })
    expect(String(error)).contains('needs a step Edge cannot sign')
    expect(run.warnings.length).equals(1)
    expect(run.warnings[0]).contains('Houdini broadcasts it')
  })

  it('refuses a dex transaction value above the requested amount', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      dexMetadata: { value: '1300000000001000000000' }
    })
    let error: unknown
    await quoteSonicToStellar(run).catch((caught: unknown) => {
      error = caught
    })
    expect(String(error)).contains('above the requested amount')
  })

  it('refuses a dex transaction value below the requested amount', async function () {
    for (const value of [
      '650000000000000000000',
      '1299990000000000000000',
      '0',
      0
    ]) {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [dexQuote],
        dexMetadata: { value }
      })
      const error = await quoteSonicToStellar(run).then(
        () => undefined,
        (error: unknown) => error
      )
      expect(String(error)).contains('below the requested amount')
    }
  })

  it('declines a dex route whose call is blank or malformed', async function () {
    // Blank calldata would send the whole amount to the router as a plain
    // transfer.
    for (const [dexMetadata, field] of [
      [{ to: '' }, 'to'],
      [{ to: ' ' }, 'to'],
      [{ data: '' }, 'data'],
      [{ data: '0x' }, 'data'],
      [{ data: '0xabc' }, 'data'],
      [{ value: '' }, 'value'],
      [{ value: '0x' }, 'value'],
      [{ value: '1.5' }, 'value'],
      [{ value: null }, 'value']
    ] as Array<[{ [key: string]: unknown }, string]>) {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [dexQuote, { ...dexQuote, quoteId: 'q-dex-2', amountOut: 160 }],
        dexMetadata
      })
      const error = await quoteSonicToStellar(run).then(
        () => undefined,
        (error: unknown) => error
      )
      const label = JSON.stringify(dexMetadata)
      expect(String(error), label).contains('needs a step Edge cannot sign')
      // It is this route's failure alone, so the next one was tried:
      expect(run.orderBodies.length, label).equals(2)
      // The log tells a changed format from a route Houdini broadcasts:
      expect(run.warnings.length, label).equals(2)
      expect(run.warnings[0], label).contains(`at .${field}`)
      expect(run.warnings[0], label).contains('"offChain":false')
      expect(run.warnings[0], label).contains(
        JSON.stringify(dexMetadata).slice(1, -1)
      )
    }
  })

  it('reads dex calldata with any hex prefix', async function () {
    for (const data of ['0xabcdef', '0Xabcdef', 'abcdef']) {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [dexQuote],
        dexMetadata: { data }
      })
      await quoteSonicToStellar(run)
      expect(capture.memos, data).deep.equals([
        { type: 'hex', value: 'abcdef' }
      ])
    }
  })

  it('reads a dex value given in hex', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      dexMetadata: { value: '0x46791fc84e07d00000' }
    })
    const quote = await quoteSonicToStellar(run)
    expect(quote.fromNativeAmount).equals(SONIC_NATIVE_AMOUNT)
  })

  it('signs a dex value that reads one wei high', async function () {
    // Captured live: an order for 21056825373598826 wei came back with a value
    // of 21056825373598827, the same amount through a double, and the calldata
    // carries that figure too.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [dexQuote],
      dexMetadata: { value: '21056825373598827' }
    })
    const quote = await quoteSonicToStellar(run, {
      nativeAmount: '21056825373598826'
    })
    expect(quote.fromNativeAmount).equals('21056825373598827')
  })

  it('takes the next route when an order asks for the wrong amount', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [
        { ...privateQuote, amountIn: 2600 },
        { ...privateQuote, quoteId: 'q-private-2', amountOut: 140 }
      ]
    })
    const quote = await quoteSonicToStellar(run)
    expect(quote.fromNativeAmount).equals(SONIC_NATIVE_AMOUNT)
    expect(run.orderBodies.length).equals(2)
    expect(run.warnings.join(' ')).contains('with order order-q-private')
  })

  it('refuses a deposit amount below the request', async function () {
    // The user asked to send 1300 S, so an order for less, however little, was
    // priced on something else.
    for (const inAmount of [650, 1299.99]) {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [privateQuote],
        orderOverrides: { inAmount }
      })
      const error = await quoteSonicToStellar(run).then(
        () => undefined,
        (error: unknown) => error
      )
      expect(String(error)).contains('below the requested amount')
    }
  })

  it('allows a private same-asset swap, which is this provider main flow', async function () {
    // The shared `checkInvalidTokenIds` guard rejects same-asset requests for
    // every other plugin. Routing an asset to itself through the mixer is what
    // Houdini is for, so a private request opts out of that half of the guard.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote]
    })
    const quote = await quoteSonicToStellar(run, ({
      toWallet: sonicWallet,
      privacy: 'required'
    } as unknown) as Partial<EdgeSwapRequest>)
    expect(quote.pluginId).equals('houdini')
  })

  it('declines a chain the provider serves no native coin for', async function () {
    // Houdini lists celo, fantom and polkadot but has no mainnet native for
    // any of them. The chain table does not encode that: the decline comes
    // from the token lookup finding nothing, which is the same
    // `SwapCurrencyError` the whitelist check raises, so the aggregator moves
    // on to another provider either way.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      unservedChains: ['celo']
    })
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

  it('asks about an unserved chain once, then remembers', async function () {
    // The miss is the expensive part: without caching it, every quote naming
    // an unserved chain spends another call against a rate-limited API to be
    // told the same thing. Caching it is what lets the chain table stay a
    // name map instead of a hand-maintained list of what is served.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      unservedChains: ['celo']
    })
    const swallow = (): void => {}
    await quoteSonicToStellar(run, { toWallet: celoWallet }).catch(swallow)
    const afterFirst = run.tokenUrls.filter(url => url.includes('chain=celo'))
      .length
    await quoteSonicToStellar(run, { toWallet: celoWallet }).catch(swallow)
    const afterSecond = run.tokenUrls.filter(url => url.includes('chain=celo'))
      .length

    expect(afterFirst).equals(1)
    expect(afterSecond).equals(1)
  })

  it('does not cache a lookup the provider failed to answer', async function () {
    // A rate limit or a server error says nothing about whether the chain is
    // served. Caching that would turn one bad minute into a chain that stays
    // dead for the rest of the session.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      tokenStatuses: [500, 200]
    })
    const swallow = (): void => {}
    await quoteSonicToStellar(run).catch(swallow)
    const afterFailure = run.tokenUrls.length
    await quoteSonicToStellar(run).catch(swallow)

    expect(afterFailure).is.greaterThan(0)
    expect(run.tokenUrls.length).is.greaterThan(afterFailure)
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
      nativeAddress: '',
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
      nativeAddress: '',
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

  it('reports a field message repeated under two keys once', async function () {
    // A rejected payout address comes back under both `body.addressTo` and
    // `addressTo`, which read as "maxLength 200; maxLength 200".
    const run = makeScriptedPlugin({
      nativeAddress: '',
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

    expect(String(error)).equals('Error: Houdini: maxLength 200')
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
      nativeAddress: '',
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
      nativeAddress: '',
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run, { toWallet: zcashWallet })

    expect(JSON.parse(run.orderBodies[0]).addressTo).equals(
      ZCASH_TRANSPARENT_ADDRESS
    )
    const action = capture.savedAction as Record<string, unknown>
    expect(action.payoutWalletId).equals(zcashWallet.id)
  })

  it('pays a pasted unified address out to its transparent receiver', async function () {
    const zcashDestination = makeFakeSyntheticDestination({
      pluginId: 'zcash',
      currencyCode: 'ZEC',
      decimals: 8,
      toAddress: ZCASH_UNIFIED_ADDRESS
    })
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run, ({
      toWallet: zcashDestination
    } as unknown) as Partial<EdgeSwapRequest>)

    expect(JSON.parse(run.orderBodies[0]).addressTo).equals(
      ZCASH_UNIFIED_RECEIVER
    )
    const action = capture.savedAction as Record<string, unknown>
    expect(action.actionType).equals('swapSend')
    expect(action.payoutAddress).equals(ZCASH_UNIFIED_ADDRESS)
  })

  it('pays a pasted transparent address out unchanged', async function () {
    const zcashDestination = makeFakeSyntheticDestination({
      pluginId: 'zcash',
      currencyCode: 'ZEC',
      decimals: 8,
      toAddress: ZCASH_TRANSPARENT_ADDRESS
    })
    const run = makeScriptedPlugin({
      nativeAddress: '',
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

  it('refuses a Zcash address without a t1 receiver before quoting', async function () {
    for (const toAddress of [
      ZCASH_SHIELDED_UNIFIED_ADDRESS,
      ZCASH_P2SH_UNIFIED_ADDRESS,
      ZCASH_SAPLING_ADDRESS,
      `u1${'q'.repeat(211)}`
    ]) {
      const zcashDestination = makeFakeSyntheticDestination({
        pluginId: 'zcash',
        currencyCode: 'ZEC',
        decimals: 8,
        toAddress
      })
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [privateQuote]
      })
      const error = await quoteSonicToStellar(run, ({
        toWallet: zcashDestination
      } as unknown) as Partial<EdgeSwapRequest>).then(
        () => undefined,
        (error: unknown) => error
      )

      expect(String(error)).contains(
        'Houdini supports transparent (t1) Zcash addresses only'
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
      nativeAddress: '',
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run, { quoteFor: 'max' })

    expect(run.orderBodies.length).equals(1)
  })

  it('gives a max quote one rate-limit budget for both passes', async function () {
    // A budget for each pass would let a max quote wait past the GUI's 60s
    // provider timeout, so both passes share one. The clock jumps 50s once the sizing pass has priced, so the real quote's 429
    // gives up instead of waiting inside a budget of its own.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [200, 429, 200],
      retryAfter: 1
    })
    const error = await withClock(
      () => (run.quoteUrls.length >= 1 ? 50000 : 0),
      async () =>
        await quoteSonicToStellar(run, { quoteFor: 'max' }).then(
          () => undefined,
          (error: unknown) => error
        )
    )
    expect(String(error)).contains('rate limit exceeded')
    expect(run.quoteUrls.length).equals(2)
  })

  it('sets skipChecks on the max probe, so EVM max swaps work', async function () {
    // The probe stands in the user's OWN from-chain address for the deposit
    // address that does not exist yet. An EVM engine compares the spend target
    // against its own public key and rejects that with `SpendToSelfError`,
    // which escapes `getMaxSwappable` and fails every max swap from an EVM
    // wallet unless the probe's spendInfo opts out of the checks.
    const run = makeScriptedPlugin({
      nativeAddress: '',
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
      nativeAddress: '',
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

  it('names the minimum when the network fee takes a max swap under it', async function () {
    // Houdini leaves a route out of a quote below its minimum, so the real
    // quote lists only the dex route, or is refused outright when there is
    // none. Neither reply names the minimum the sizing pass saw.
    const trimmedSonicWallet = makeFakeWallet(
      {
        pluginId: 'sonic',
        currencyCode: 'S',
        decimals: 18,
        address: '0x1111111111111111111111111111111111111111',
        balance: SONIC_NATIVE_AMOUNT,
        maxSpendable: '1299000000000000000000',
        evmChainId: 146
      },
      capture
    )
    const outOfBounds = {
      code: 'SWAP_AMOUNT_IS_OUT_OF_BOUNDS',
      message: '`amount` is out of bounds'
    }
    const invalid = {
      code: 'VALIDATION_ERROR',
      message: 'Validation Failed',
      fields: { amount: { message: 'Amount must be positive' } }
    }
    for (const secondReply of [
      { status: 200, body: { quotes: [dexQuote] } },
      { status: 422, body: outOfBounds },
      { status: 400, body: invalid }
    ]) {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [
          { ...privateQuote, min: 1299.9 },
          { ...standardQuote, min: 1299.5 },
          { ...dexQuote, min: 0 }
        ],
        quoteStatuses: [200, secondReply]
      })
      const error = await quoteSonicToStellar(run, {
        fromWallet: trimmedSonicWallet,
        quoteFor: 'max'
      }).then(
        () => undefined,
        (error: unknown) => error as { [key: string]: unknown }
      )
      expect(error?.name).equals('SwapBelowLimitError')
      expect(error?.nativeMin).equals('1299500000000000000000')
      expect(error?.direction).equals('from')
      expect(run.orderBodies.length).equals(0)
    }
  })

  it('reports an unsupported pair when a max swap is above every minimum', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [{ ...standardQuote, min: 1 }],
      quoteStatuses: [200, { status: 200, body: { quotes: [] } }]
    })
    const error = await quoteSonicToStellar(run, { quoteFor: 'max' }).then(
      () => 'no error',
      (error: unknown) => String(error)
    )
    expect(error).contains('SwapCurrencyError')
  })

  it('sizes a max swap whose quote restates the balance a little high', async function () {
    // The sizing pass signs nothing, so the deposit bound has nothing to
    // protect there. The order itself is still held to the request.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [{ ...privateQuote, amountIn: 1300.01 }],
      orderOverrides: { inAmount: 1300 }
    })
    const quote = await quoteSonicToStellar(run, { quoteFor: 'max' })
    expect(quote.fromNativeAmount).equals(SONIC_NATIVE_AMOUNT)

    const inflated = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      orderOverrides: { inAmount: 1300.01 }
    })
    const error = await quoteSonicToStellar(inflated, { quoteFor: 'max' }).then(
      () => 'no error',
      (error: unknown) => String(error)
    )
    expect(error).contains('above the requested amount')
  })

  it('refuses an order whose deposit amount exceeds the request', async function () {
    // TRUST BOUNDARY: `inAmount` comes back from the provider and becomes a
    // signed spend, so a response asking for more of the source asset than the
    // user requested must not reach `makeSpend`.
    const run = makeScriptedPlugin({
      nativeAddress: '',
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

  it('spends the requested amount when the deposit echoes it as a double', async function () {
    // A max swap sends a wei-precise amount, and Houdini echoes it back as a
    // double. The live echo reads one wei high (0.021056825373598827 for
    // 0.021056825373598826), which is still the amount the request sent.
    const requested = '21056825373598826'
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [{ ...privateQuote, min: 0.01, max: 1000 }],
      orderOverrides: { inAmount: WEI_PRECISE_ECHO }
    })

    const quote = await quoteSonicToStellar(run, { nativeAmount: requested })
    expect(quote.fromNativeAmount).equals(requested)
  })

  it('accepts a numeric deposit tag and ignores a blank one', async function () {
    // A numeric destination tag is the common shape on memo chains, and the
    // valid tag `0` is numeric too. A string-only cleaner rejects both, taking
    // the whole order down; a blank one becomes an empty memo on the deposit.
    const numeric = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      orderOverrides: { depositTag: 0 }
    })
    await quoteSonicToStellar(numeric)
    expect(numeric.orderBodies.length).equals(1)

    const blank = makeScriptedPlugin({
      nativeAddress: '',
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
      nativeAddress: '',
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
      nativeAddress: '',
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
    // order (409 STATIC_DEPOSIT_IN_USE), which says nothing about the next
    // route.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote, { ...privateQuote, quoteId: 'q-private-2' }],
      orderStatuses: [409, 200]
    })
    await quoteSonicToStellar(run)

    expect(run.orderBodies.length).equals(2)
    expect(JSON.parse(run.orderBodies[0]).quoteId).equals('q-private')
    expect(JSON.parse(run.orderBodies[1]).quoteId).equals('q-private-2')
  })

  describe('when creating an order fails', function () {
    const secondQuote: ScriptedQuote = {
      ...privateQuote,
      quoteId: 'q-private-2'
    }
    const thirdQuote: ScriptedQuote = {
      ...privateQuote,
      quoteId: 'q-private-3'
    }
    const threeRoutes = [privateQuote, secondQuote, thirdQuote]
    const unpriced =
      'Houdini: Could not retrieve price quotes. Try to use a different amount or a different pair. If using Private mode, try Semi-Private'

    const quoteError = async (run: ScriptedRun): Promise<string> =>
      await quoteSonicToStellar(run).then(
        () => 'no error',
        (error: unknown) => String(error)
      )
    const createdQuoteIds = (run: ScriptedRun): string[] =>
      run.orderBodies.map(body => JSON.parse(body).quoteId)

    it('takes the next route when Houdini cannot price one', async function () {
      // Replays the live failure: candidate 1 answered 503 and candidate 2
      // created fine a moment later.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [503, 200]
      })
      await quoteSonicToStellar(run)
      expect(createdQuoteIds(run)).deep.equals(['q-private', 'q-private-2'])
    })

    it('takes the next route when a create never got an answer', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [TRANSPORT_FAILURE, 200]
      })
      await quoteSonicToStellar(run)
      expect(createdQuoteIds(run)).deep.equals(['q-private', 'q-private-2'])
    })

    it('takes the next route when an order reply is cut off', async function () {
      for (const status of [200, 502]) {
        const run = makeScriptedPlugin({
          nativeAddress: '',
          quotes: threeRoutes,
          orderStatuses: [{ status, body: DROPPED_BODY }, 200]
        })
        await quoteSonicToStellar(run)
        expect(createdQuoteIds(run)).deep.equals(['q-private', 'q-private-2'])
      }
    })

    it('stops on rejected credentials whose reply is cut off', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [{ status: 401, body: DROPPED_BODY }]
      })
      expect(await quoteError(run)).equals(
        'Error: Houdini exchange failed (401)'
      )
      expect(createdQuoteIds(run)).deep.equals(['q-private'])
    })

    it('reports Houdini reason once every route failed', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [503]
      })
      const error = await quoteError(run)
      expect(error).equals(`Error: ${unpriced}`)
      expect(error).does.not.contain('http')
      expect(run.orderBodies.length).equals(3)
    })

    it('takes the next route after a rejection about the route', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          {
            status: 400,
            body: { code: 'BAD_REQUEST', message: 'Route is unavailable' }
          },
          200
        ]
      })
      await quoteSonicToStellar(run)
      expect(createdQuoteIds(run)).deep.equals(['q-private', 'q-private-2'])
    })

    it('reports a route rejection every route repeated', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          {
            status: 400,
            body: { code: 'BAD_REQUEST', message: 'Route is unavailable' }
          }
        ]
      })
      expect(await quoteError(run)).equals(
        'Error: Houdini: Route is unavailable'
      )
      expect(run.orderBodies.length).equals(3)
    })

    it('takes the next route after an expired quote', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          {
            status: 400,
            body: {
              code: 'VALIDATION_ERROR',
              message: 'Validation Failed',
              fields: { quoteId: { message: 'Quote has expired' } }
            }
          },
          200
        ]
      })
      await quoteSonicToStellar(run)
      expect(createdQuoteIds(run)).deep.equals(['q-private', 'q-private-2'])
    })

    it('stops on a rejected payout address', async function () {
      // The next route would get the same address and the same answer, and
      // each try spends one of Houdini's one-per-minute order creates.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          {
            status: 400,
            body: {
              code: 'ADDRESS_TO_IN_DEPOSIT_LOG',
              message: 'The payout address was used as a deposit address'
            }
          },
          200
        ]
      })
      expect(await quoteError(run)).equals(
        'Error: Houdini: The payout address was used as a deposit address'
      )
      expect(run.orderBodies.length).equals(1)
    })

    it('stops on a validation failure that names the request', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          {
            status: 400,
            body: {
              code: 'VALIDATION_ERROR',
              message: 'Validation Failed',
              fields: {
                'body.refundAddress': { message: 'Invalid refund address' }
              }
            }
          },
          200
        ]
      })
      expect(await quoteError(run)).equals(
        'Error: Houdini: Invalid refund address'
      )
      expect(run.orderBodies.length).equals(1)
    })

    it('stops on rejected credentials', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          {
            status: 401,
            body: { code: 'UNAUTHORIZED', message: 'Invalid API key' }
          },
          200
        ]
      })
      expect(await quoteError(run)).equals('Error: Houdini: Invalid API key')
      expect(run.orderBodies.length).equals(1)
    })

    it('tries the next route when one cannot create the refund leg', async function () {
      // Houdini's docs: a 422 that "depends on provider availability".
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          {
            status: 422,
            body: {
              code: 'UNABLE_TO_CREATE_REFUND_LEG',
              message: 'Unable to create the refund leg'
            }
          },
          200
        ]
      })
      await quoteSonicToStellar(run)
      expect(run.orderBodies.length).equals(2)
    })

    it('reports the earlier reason when the rate limit runs out', async function () {
      // The next route would queue behind the same one-per-minute limit, and
      // what Houdini said about the first route tells the user more.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [503, 429],
        retryAfter: 60
      })
      expect(await quoteError(run)).equals(`Error: ${unpriced}`)
      expect(run.orderBodies.length).equals(2)
    })

    it('prefers Houdini reason over a dropped request', async function () {
      const dropFirst = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [privateQuote, secondQuote],
        orderStatuses: [TRANSPORT_FAILURE, 503]
      })
      expect(await quoteError(dropFirst)).equals(`Error: ${unpriced}`)

      const dropLast = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [privateQuote, secondQuote],
        orderStatuses: [503, TRANSPORT_FAILURE]
      })
      expect(await quoteError(dropLast)).equals(`Error: ${unpriced}`)
    })

    it('reports a reply that is not Houdini envelope by status alone', async function () {
      // A proxy error page means nothing to the user, so it goes to the log.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          { status: 502, body: '<html><h1>502 Bad Gateway</h1></html>' }
        ]
      })
      expect(await quoteError(run)).equals(
        'Error: Houdini exchange failed (502)'
      )
      const logged = run.warnings.filter(line => line.includes('Bad Gateway'))
      expect(logged.length).equals(3)
    })

    it('reads a message without a code as a gateway error', async function () {
      // Only Houdini's own errors carry a code. A gateway's message can name
      // the API path.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          { status: 404, body: { message: 'Cannot POST /v2/exchanges' } }
        ]
      })
      expect(await quoteError(run)).equals(
        'Error: Houdini exchange failed (404)'
      )
      expect(run.warnings.join(' ')).contains('Cannot POST /v2/exchanges')
    })

    it('keeps Houdini reason over a later proxy error', async function () {
      // A status line for a body that was not Houdini's envelope is this
      // plugin's own wording, so it must not bury what Houdini said.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          503,
          { status: 502, body: '<html><h1>502 Bad Gateway</h1></html>' }
        ]
      })
      expect(await quoteError(run)).equals(`Error: ${unpriced}`)
      expect(run.orderBodies.length).equals(3)
    })

    it('takes the next route after an order it cannot read', async function () {
      // One reply is not JSON, and one is JSON without a deposit address.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          HTML_WITH_200,
          { status: 200, body: { houdiniId: 'order-1', inAmount: 1300 } },
          200
        ]
      })
      await quoteSonicToStellar(run)
      expect(createdQuoteIds(run)).deep.equals([
        'q-private',
        'q-private-2',
        'q-private-3'
      ])
    })

    it('takes the next dex route after an order it cannot read', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [dexQuote, { ...dexQuote, quoteId: 'q-dex-2', amountOut: 160 }],
        orderStatuses: [HTML_WITH_200, 200]
      })
      await quoteSonicToStellar(run)
      expect(createdQuoteIds(run)).deep.equals(['q-dex', 'q-dex-2'])
    })

    it('names the endpoint, not the body, when no order is readable', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [privateQuote],
        orderStatuses: [HTML_WITH_200]
      })
      expect(await quoteError(run)).equals(
        'HoudiniUnreadableError: Houdini exchange sent an unreadable reply (200)'
      )
      expect(run.warnings.join(' ')).contains('Just a moment')
    })

    it('stops on every rejected address code', async function () {
      // Houdini also names a bad address by code alone, with no `fields`.
      for (const code of [
        'ADDRESS_FROM_INVALID',
        'ADDRESS_FROM_INVALID_FOR_CHAIN',
        'ADDRESS_REFUND_INVALID_FOR_CHAIN',
        'ADDRESS_REFUND_SANCTIONED',
        'ADDRESS_TO_INVALID',
        'ADDRESS_TO_INVALID_FOR_CHAIN',
        'ADDRESS_TO_IS_TOKEN_ADDRESS',
        'X_ADDRESS_NOT_SUPPORTED'
      ]) {
        const run = makeScriptedPlugin({
          nativeAddress: '',
          quotes: threeRoutes,
          orderStatuses: [
            { status: 422, body: { code, message: 'Bad address' } },
            200
          ]
        })
        expect(await quoteError(run), code).equals(
          'Error: Houdini: Bad address'
        )
        expect(run.orderBodies.length, code).equals(1)
      }
    })

    it('reports a limit on the order as a limit error', async function () {
      // The amount is what the user can change, so a limit outranks a later
      // reason, and "too low" outranks "too high".
      const tooLow: ScriptedReply = {
        status: 422,
        body: {
          code: 'AMOUNT_TOO_LOW',
          message: 'Amount is too low, minimum is 25 USD'
        }
      }
      const tooHigh: ScriptedReply = {
        status: 422,
        body: {
          code: 'QUOTE_OVER_LIMIT',
          message: 'Amount is too high, maximum is 10 USD'
        }
      }
      for (const [orderStatuses, expected] of [
        [[tooLow, 503], 'SwapBelowLimitError'],
        [[tooHigh, 503], 'SwapAboveLimitError'],
        [[tooLow, tooHigh], 'SwapBelowLimitError']
      ] as Array<[Array<number | ScriptedReply>, string]>) {
        const run = makeScriptedPlugin({
          nativeAddress: '',
          quotes: threeRoutes,
          orderStatuses
        })
        expect(await quoteError(run)).contains(expected)
        expect(run.orderBodies.length).equals(3)
        // Each refusal is logged once with its reply:
        expect(run.warnings.length).equals(3)
      }
    })

    it('reads an out-of-bounds order as the limit its route is nearer to', async function () {
      // The code does not say which end the amount missed. The order is for
      // 1300 S into 150 XLM.
      const outOfBounds = (code: string): ScriptedReply => ({
        status: 422,
        body: { code, message: '`amount` is out of bounds' }
      })
      const noLimit = Number.MAX_SAFE_INTEGER
      for (const [limits, quoteFor, expected] of [
        [{ min: 1299, max: 50000 }, 'from', 'SwapBelowLimitError'],
        [{ min: 1, max: 1301 }, 'from', 'SwapAboveLimitError'],
        [{ min: 1299, max: noLimit }, 'from', 'SwapBelowLimitError'],
        [{ min: 0, max: 50000 }, 'from', 'SwapAboveLimitError'],
        [{ max: 50000 }, 'from', 'SwapAboveLimitError'],
        [{ minOut: 149, maxOut: 9000 }, 'to', 'SwapBelowLimitError'],
        [{ minOut: 1, maxOut: 151 }, 'to', 'SwapAboveLimitError']
      ] as Array<[Partial<ScriptedQuote>, 'from' | 'to', string]>) {
        for (const code of [
          'SWAP_AMOUNT_IS_OUT_OF_BOUNDS',
          'XMR_SWAP_AMOUNT_IS_OUT_OF_BOUNDS'
        ]) {
          const run = makeScriptedPlugin({
            nativeAddress: '',
            quotes: threeRoutes.map(quote => ({ ...quote, ...limits })),
            orderStatuses: [outOfBounds(code), 503]
          })
          const error = await quoteSonicToStellar(
            run,
            quoteFor === 'to' ? { quoteFor, nativeAmount: '1500000000' } : {}
          ).then(
            () => undefined,
            (error: unknown) => error as { [key: string]: unknown }
          )
          const label = `${code} ${JSON.stringify(limits)}`
          expect(error?.name, label).equals(expected)
          expect(error?.direction, label).equals(quoteFor)
          expect(error?.nativeMin ?? error?.nativeMax, label).equals('')
          expect(run.orderBodies.length, label).equals(3)
        }
      }
    })

    it('reports a missed minimum over a missed maximum', async function () {
      const refusal = (code: string): ScriptedReply => ({
        status: 422,
        body: { code, message: 'Refused' }
      })
      for (const secondCode of [
        'SWAP_AMOUNT_IS_OUT_OF_BOUNDS',
        'QUOTE_OVER_LIMIT'
      ]) {
        // The first route is nearer to its minimum, the second to its maximum:
        const run = makeScriptedPlugin({
          nativeAddress: '',
          quotes: [
            { ...privateQuote, min: 1299, max: 50000 },
            { ...secondQuote, min: 1, max: 1301 }
          ],
          orderStatuses: [
            refusal('SWAP_AMOUNT_IS_OUT_OF_BOUNDS'),
            refusal(secondCode)
          ]
        })
        expect(await quoteError(run), secondCode).contains(
          'SwapBelowLimitError'
        )
        expect(run.orderBodies.length, secondCode).equals(2)
      }
    })

    it('keeps an out-of-bounds reason when no route states a limit', async function () {
      // Nothing says which end was missed, and a wrong guess would send the
      // user the wrong way.
      const outOfBounds = {
        status: 422,
        body: {
          code: 'SWAP_AMOUNT_IS_OUT_OF_BOUNDS',
          message: 'Amount must be between 1 and 5 ETH'
        }
      }
      const expected = 'Error: Houdini: Amount must be between 1 and 5 ETH'
      const order = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [
          privateQuote,
          { ...secondQuote, min: 0, max: Number.MAX_SAFE_INTEGER }
        ],
        orderStatuses: [503, outOfBounds]
      })
      expect(await quoteError(order)).equals(expected)

      // A refused quote lists no routes at all:
      const quote = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        quoteStatuses: [outOfBounds]
      })
      expect(await quoteError(quote)).equals(expected)
    })

    it('names the rate limit after a dropped request', async function () {
      // The dropped request says nothing the user can use, so the limit that
      // ended the quote is the reason to report.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [TRANSPORT_FAILURE, 429],
        retryAfter: 60
      })
      expect(await quoteError(run)).contains('rate limit exceeded')
      expect(run.orderBodies.length).equals(2)
    })

    it('does not wait on an order past the quote budget', async function () {
      // The quote id is good for ten minutes and the window reopens in 50s,
      // but the user stops waiting on the quote before that.
      const start = Date.now()
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [
          {
            ...privateQuote,
            validUntil: String(Math.floor(start / 1000) + 600)
          }
        ],
        orderStatuses: [429, 200],
        retryAfter: 50
      })
      expect(await quoteError(run)).contains('rate limit exceeded')
      expect(Date.now() - start).is.lessThan(1000)
      expect(run.orderBodies.length).equals(1)
    })

    it('stops trying routes once the quote budget is spent', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [503, 200]
      })
      const error = await withClock(
        () => (run.orderBodies.length >= 1 ? 50000 : 0),
        async () => await quoteError(run)
      )
      expect(error).equals(`Error: ${unpriced}`)
      expect(run.orderBodies.length).equals(1)
      expect(run.warnings.join(' ')).contains('with 2 routes left to try')
    })

    it('keeps a max swap sized for a transfer off dex routes', async function () {
      // The sizing pass reserved gas for a transfer, so the dex call would
      // fail for lack of funds and hide why the exchange route failed.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [standardQuote, dexQuote],
        orderStatuses: [503, 200]
      })
      const error = await quoteSonicToStellar(run, { quoteFor: 'max' }).then(
        () => 'no error',
        (error: unknown) => String(error)
      )
      expect(error).equals(`Error: ${unpriced}`)
      expect(createdQuoteIds(run)).deep.equals(['q-standard'])

      const dexOnly = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [dexQuote]
      })
      await quoteSonicToStellar(dexOnly, { quoteFor: 'max' })
      expect(createdQuoteIds(dexOnly)).deep.equals(['q-dex'])
    })

    it('blames gas for a skipped dex route only when gas ruled it out', async function () {
      for (const [overrides, logged] of [
        [{ quoteFor: 'max' }, true],
        [{ quoteFor: 'max', privacy: 'required' }, false]
      ] as Array<[Partial<EdgeSwapRequest>, boolean]>) {
        const run = makeScriptedPlugin({
          nativeAddress: '',
          quotes: [privateQuote, dexQuote]
        })
        await quoteSonicToStellar(run, overrides)
        expect(run.infos.join(' ').includes('skips dex routes')).equals(logged)
      }
    })

    it('takes no receive-priced route that quotes no send amount', async function () {
      // The quoted send amount is the only check on the deposit an order asks
      // for, so the order would be signed for whatever Houdini returned.
      const { amountIn, ...unpricedQuote } = privateQuote
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [
          { ...unpricedQuote, quoteId: 'q-unpriced' },
          { ...standardQuote, amountIn: 100 }
        ]
      })
      await quoteSonicToStellar(run, {
        quoteFor: 'to',
        nativeAmount: '1000000000'
      })
      expect(createdQuoteIds(run)).deep.equals(['q-standard'])
      expect(run.infos.join(' ')).contains(
        'skipped 1 of 2 routes that quote no send amount'
      )
    })

    it('names the limit of a receive-priced route that quotes no send amount', async function () {
      const { amountIn, ...unpricedQuote } = privateQuote
      for (const [limits, name, bound, native] of [
        [{ minOut: 200 }, 'SwapBelowLimitError', 'nativeMin', '2000000000'],
        [{ maxOut: 50 }, 'SwapAboveLimitError', 'nativeMax', '500000000']
      ] as Array<[Partial<ScriptedQuote>, string, string, string]>) {
        const run = makeScriptedPlugin({
          nativeAddress: '',
          quotes: [{ ...unpricedQuote, ...limits }]
        })
        const error = await quoteSonicToStellar(run, {
          quoteFor: 'to',
          nativeAmount: '1000000000' // 100 XLM
        }).then(
          () => undefined,
          (error: unknown) => error as { [key: string]: unknown }
        )
        expect(error?.name).equals(name)
        expect(error?.[bound]).equals(native)
        expect(error?.direction).equals('to')
        expect(run.orderBodies.length).equals(0)
      }
    })

    it('says in the log when a dex order states no receive amount', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [dexQuote],
        dexOmitsOutAmount: true
      })
      const quote = await quoteSonicToStellar(run)
      expect(quote.toNativeAmount).equals('1700000000')
      expect(run.infos.join(' ')).contains(
        'order-q-dex states no receive amount'
      )
    })

    it('keeps a max swap off dex routes when the exchange route drops out', async function () {
      // The balance is above what the exchange route takes, so only the dex
      // route is in range by the time the real quote runs.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [{ ...standardQuote, max: 1000 }, dexQuote]
      })
      const error = await quoteSonicToStellar(run, { quoteFor: 'max' }).then(
        () => undefined,
        (error: unknown) => error as { [key: string]: unknown }
      )
      expect(error?.name).equals('SwapAboveLimitError')
      expect(error?.nativeMax).equals('1000000000000000000000')
      expect(run.orderBodies.length).equals(0)
    })

    it('reports a disabled token as an unsupported pair', async function () {
      for (const code of ['UNSUPPORTED_FROM_TOKEN', 'UNSUPPORTED_TO_TOKEN']) {
        const run = makeScriptedPlugin({
          nativeAddress: '',
          quotes: threeRoutes,
          quoteStatuses: [{ status: 422, body: { code, message: 'No token' } }]
        })
        expect(await quoteError(run), code).contains('SwapCurrencyError')
      }
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          { status: 422, body: { code: 'TOKEN_DISABLED', message: 'Disabled' } }
        ]
      })
      expect(await quoteError(run)).contains('SwapCurrencyError')
      expect(run.orderBodies.length).equals(1)
      expect(run.warnings).deep.equals([])
    })

    it('logs which route ended the quote', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [
          { status: 403, body: { code: 'FORBIDDEN', message: 'No access' } }
        ]
      })
      await quoteError(run)
      // The refusal is a fault, logged once with its reply:
      expect(run.warnings.length).equals(1)
      expect(run.warnings[0]).contains('No access')
      expect(run.infos.join(' ')).contains(
        'private route q-private ended the quote'
      )
    })

    it('logs which route failed', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [standardQuote, dexQuote],
        orderStatuses: [503, 200],
        dexMetadata: { offChain: true }
      })
      await quoteError(run)
      // The failed call is a fault on its reply. An order turned down here has
      // no such line, so the route line is the fault:
      expect(run.infos.join(' ')).contains('standard route q-standard failed')
      const faults = run.warnings
      expect(faults.length).equals(2)
      expect(faults[0]).contains('PRICE_QUOTES_NOT_RETRIEVED')
      expect(faults[1]).contains(
        'dex route q-dex failed with order order-q-dex: Houdini: this route needs a step Edge cannot sign'
      )
    })

    it('takes a dex route after a standard one fails', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [standardQuote, dexQuote],
        orderStatuses: [503, 200]
      })
      await quoteSonicToStellar(run)
      expect(createdQuoteIds(run)).deep.equals(['q-standard', 'q-dex'])
      expect(capture.depositAddress).equals(DEX_ROUTER)
    })

    it('keeps the first failure when a dex route costs too much gas', async function () {
      // The balance pays for the amount but not the contract call's gas. The
      // user never picked that route, so a balance error explains nothing.
      for (const [balance, expected] of [
        [SONIC_NATIVE_AMOUNT, `Error: ${unpriced}`],
        ['1299999999999999999999', 'InsufficientFundsError']
      ]) {
        const gaslessWallet = makeFakeWallet(
          {
            pluginId: 'sonic',
            currencyCode: 'S',
            decimals: 18,
            address: '0x1111111111111111111111111111111111111111',
            balance,
            evmChainId: 146,
            spendError: new InsufficientFundsError({ tokenId: null })
          },
          capture
        )
        const run = makeScriptedPlugin({
          nativeAddress: '',
          quotes: [standardQuote, dexQuote],
          orderStatuses: [503, 200]
        })
        const error = await quoteSonicToStellar(run, {
          fromWallet: gaslessWallet
        }).then(
          () => 'no error',
          (error: unknown) => String(error)
        )
        expect(createdQuoteIds(run)).deep.equals(['q-standard', 'q-dex'])
        expect(error).contains(expected)

        // With no earlier failure the balance is all there is to report:
        const dexOnly = makeScriptedPlugin({
          nativeAddress: '',
          quotes: [dexQuote]
        })
        const dexError = await quoteSonicToStellar(dexOnly, {
          fromWallet: gaslessWallet
        }).then(
          () => 'no error',
          (error: unknown) => String(error)
        )
        expect(dexError).contains('InsufficientFundsError')

        // So it is when only another dex route failed first, since a smaller
        // amount is then the way through:
        const twoDex = makeScriptedPlugin({
          nativeAddress: '',
          quotes: [
            dexQuote,
            { ...dexQuote, quoteId: 'q-dex-2', amountOut: 160 }
          ],
          orderStatuses: [503, 200]
        })
        const twoDexError = await quoteSonicToStellar(twoDex, {
          fromWallet: gaslessWallet
        }).then(
          () => 'no error',
          (error: unknown) => String(error)
        )
        expect(createdQuoteIds(twoDex)).deep.equals(['q-dex', 'q-dex-2'])
        expect(twoDexError).contains('InsufficientFundsError')
      }
    })

    it('keeps an earlier Houdini reason over a proxy refusal', async function () {
      const tooLow = {
        status: 400,
        body: { code: 'BAD_REQUEST', message: 'Route is unavailable' }
      }
      const proxyPage = {
        status: 403,
        body: '<html><h1>Forbidden</h1></html>',
        raw: true
      }
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: threeRoutes,
        orderStatuses: [tooLow, proxyPage]
      })
      expect(await quoteError(run)).equals(
        'Error: Houdini: Route is unavailable'
      )
      // The refusal still ends the quote, since every route would draw it:
      expect(run.orderBodies.length).equals(2)

      // Houdini's own refusal explains itself, and a dropped connection
      // explains nothing:
      for (const [first, second, expected] of [
        [
          tooLow,
          { status: 403, body: { code: 'FORBIDDEN', message: 'No access' } },
          'Error: Houdini: No access'
        ],
        [TRANSPORT_FAILURE, proxyPage, 'Error: Houdini exchange failed (403)']
      ] as Array<[number | ScriptedReply, ScriptedReply, string]>) {
        const other = makeScriptedPlugin({
          nativeAddress: '',
          quotes: threeRoutes,
          orderStatuses: [first, second]
        })
        expect(await quoteError(other)).equals(expected)
        expect(other.orderBodies.length).equals(2)
      }
    })

    it('takes the next dex route after one fails', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [dexQuote, { ...dexQuote, quoteId: 'q-dex-2', amountOut: 160 }],
        orderStatuses: [503, 200]
      })
      await quoteSonicToStellar(run)
      expect(createdQuoteIds(run)).deep.equals(['q-dex', 'q-dex-2'])
    })

    it('stops on a rejected dex source address', async function () {
      // Every dex route sends the same `addressFrom`, so the next one would
      // draw the same rejection and spend another order create.
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [dexQuote, { ...dexQuote, quoteId: 'q-dex-2', amountOut: 160 }],
        orderStatuses: [
          {
            status: 400,
            body: {
              code: 'VALIDATION_ERROR',
              message: 'Validation Failed',
              fields: {
                'body.addressFrom': { message: 'Invalid source address' }
              }
            }
          },
          200
        ]
      })
      expect(await quoteError(run)).equals(
        'Error: Houdini: Invalid source address'
      )
      expect(run.orderBodies.length).equals(1)
    })

    it('prefers Houdini reason over an unsignable dex route', async function () {
      const run = makeScriptedPlugin({
        nativeAddress: '',
        quotes: [standardQuote, dexQuote],
        orderStatuses: [503, 200],
        dexMetadata: { offChain: true }
      })
      expect(await quoteError(run)).equals(`Error: ${unpriced}`)
    })
  })

  it('bounds a reverse quote deposit by the route from-side ceiling', async function () {
    // A reverse quote pins the RECEIVE amount, so the send side is the
    // provider's to price and `request.nativeAmount` says nothing about it.
    // The route's own published `max` is the local bound that remains, and an
    // order asking for more than it must not become a signed spend.
    const run = makeScriptedPlugin({
      nativeAddress: '',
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
      nativeAddress: '',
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
      nativeAddress: '',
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
      nativeAddress: '',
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
    // Houdini's 1-per-minute exchange budget reports `retryAfter` near 60. A
    // retry inside the window draws another 429, and a longer wait than the
    // window wastes the time the quote has.
    expect(rateLimitDelayMs(0, 60)).equals(60000)
    expect(rateLimitDelayMs(2, 60)).equals(60000)
    expect(rateLimitDelayMs(2, 0)).equals(1000)

    // Without a reported window the wait doubles, up to a cap.
    expect(rateLimitDelayMs(0, undefined)).equals(1000)
    expect(rateLimitDelayMs(2, undefined)).equals(4000)
    expect(rateLimitDelayMs(9, undefined)).equals(30000)
  })

  it('waits out two windows in a row that fit the quote', async function () {
    // 40 of the quote's 45 seconds. A doubled second wait would not fit.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [429, 429, 200],
      retryAfter: 20
    })
    const waits = await withSkippedWaits(
      async () => await quoteSonicToStellar(run)
    )
    expect(waits).deep.equals([20000, 20000])
    expect(run.orderBodies.length).equals(1)
  })

  it('asks once when both legs of a quote want the same token', async function () {
    // A quote resolves both legs with `Promise.all`, so a same-asset quote asks
    // the same question twice at once. Caching only on completion let both
    // miss and spend two calls against a rate-limited API on one answer.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote]
    })
    const swallow = (): void => {}
    await quoteSonicToStellar(run, ({
      toWallet: sonicWallet,
      privacy: 'required'
    } as unknown) as Partial<EdgeSwapRequest>).catch(swallow)

    const sonicLookups = run.tokenUrls.filter(url => url.includes('sonic'))
    expect(sonicLookups.length).equals(1)
  })

  /**
   * Starts one quote whose token lookup is held open, then `laterRequests` more
   * that join that lookup 44.5s on. The lookup answers with a 1s rate-limit
   * window once released, which outlasts the first quote's budget but not the
   * later ones'. Resolves once every quote has ended, with how long the later
   * ones took from that answer.
   */
  async function runOverlappingQuotes(
    laterRequests: Array<Partial<EdgeSwapRequest>>
  ): Promise<{
    first: string
    /** What each later quote ended with: its direction, or its error. */
    later: string[]
    laterMs: number
    sonicLookups: number
  }> {
    let openGate = (): void => {}
    const tokenGate = new Promise<void>(resolve => {
      openGate = resolve
    })
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      tokenStatuses: [429, 200],
      tokenGate,
      retryAfter: 1
    })
    let offsetMs = 0
    return await withClock(
      () => offsetMs,
      async () => {
        const first = quoteSonicToStellar(run).then(
          () => 'no error',
          (error: unknown) => String(error)
        )
        for (let i = 0; i < 200 && run.tokenUrls.length < 2; ++i) {
          await snooze(5)
        }
        offsetMs = 44500
        const later = laterRequests.map(
          async overrides =>
            await quoteSonicToStellar(run, overrides).then(
              quote => quote.request.quoteFor,
              (error: unknown) => String(error)
            )
        )
        await snooze(50)
        // The later quotes joined the open lookup instead of making their own:
        expect(run.tokenUrls.length).equals(2)
        const answeredMs = Date.now()
        openGate()
        const outcomes = {
          first: await first,
          later: await Promise.all(later),
          laterMs: Date.now() - answeredMs
        }
        // Time for a replacement lookup nobody is waiting on to show up:
        await snooze(1200)
        const sonicUrls = run.tokenUrls.filter(url => url.includes('sonic'))
        return { ...outcomes, sonicLookups: sonicUrls.length }
      }
    )
  }

  it('lets a later quote outwait a lookup an earlier quote gave up on', async function () {
    // The later quote makes its own call, once the window reopens, instead of
    // failing on the first quote's deadline.
    const { first, later, laterMs, sonicLookups } = await runOverlappingQuotes([
      {}
    ])
    expect(first).contains('rate limit exceeded')
    expect(later).deep.equals(['from'])
    expect(laterMs).is.at.least(990)
    expect(sonicLookups).equals(2)
  })

  it('shares one replacement lookup among the quotes that outwait it', async function () {
    // A replacement each would spend extra calls against an API that is
    // already rate limiting, so one quote starts it and the other joins, and
    // they share the wait for the window as well.
    const { first, later, laterMs, sonicLookups } = await runOverlappingQuotes([
      {},
      {}
    ])
    expect(first).contains('rate limit exceeded')
    expect(later).deep.equals(['from', 'from'])
    expect(laterMs).is.at.least(990)
    expect(sonicLookups).equals(2)
  })

  it('starts no replacement lookup for a quote that already failed', async function () {
    // The later quote joined both open lookups, but its wallet has no address
    // to give, so it has nothing left to look up when they give up.
    const brokenWallet = {
      ...sonicWallet,
      getAddresses: async () => {
        throw new Error('no address')
      }
    }
    const { first, later, sonicLookups } = await runOverlappingQuotes([
      ({ fromWallet: brokenWallet } as unknown) as Partial<EdgeSwapRequest>
    ])
    expect(first).contains('rate limit exceeded')
    expect(later[0]).contains('no address')
    expect(sonicLookups).equals(1)
  })

  it('blames the provider when a lookup fails, not the pair', async function () {
    // Returning a miss on a failed lookup would be indistinguishable from the
    // provider answering "no such token", so a bad minute at the API would
    // reach the user as a pair Houdini cannot route.
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      tokenStatuses: [503]
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(error == null).equals(false)
    expect(String(error)).does.not.contain('SwapCurrencyError')
    expect(String(error)).equals('Error: Houdini: nope (503)')
  })

  it('reports a floating rate on a forward quote and a fixed one on a reverse quote', async function () {
    // Houdini prices exact-out on fixed-rate quotes alone. A forward quote
    // floats whether the route is private or standard, so labelling every
    // quote fixed showed a locked receive amount for a leg that can still move.
    const forward = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(forward)
    const forwardAction = capture.savedAction as { isEstimate?: boolean }
    expect(forwardAction.isEstimate).equals(true)

    const reverse = makeScriptedPlugin({
      nativeAddress: '',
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
      nativeAddress: '',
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
      nativeAddress: '',
      quotes: [privateQuote]
    })
    await quoteSonicToStellar(run)
    const action = capture.savedAction as Record<string, unknown>
    expect(action.orderId).equals('order-q-private')
    expect(action.orderUri).equals(
      'https://app.houdini.com/order-details?houdiniId=order-q-private'
    )
  })

  it('marks a swap into a user wallet private only when privacy was required', async function () {
    // The same private route serves both requests, so the route type cannot
    // name the flow: only the request's demand does.
    for (const privacy of [undefined, 'required'] as const) {
      const run = makeScriptedPlugin({
        nativeAddress: '',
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
        nativeAddress: '',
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

  it('fails at once when the daily quote budget is spent', async function () {
    // Replays the live reply. The daily budget reports a `retryAfter` of most
    // of a day. Retrying it on a short backoff spends three more calls and
    // seven seconds of the user's wait on an answer that cannot change.
    const start = Date.now()
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [DAILY_QUOTE_BUDGET_SPENT]
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )

    // The window reopens in just over 18 hours, so "shortly" would only
    // invite retries that fail:
    expect(String(error)).contains(
      'rate limit exceeded, please try again in about 19 hours'
    )
    expect(Date.now() - start).is.lessThan(1000)
    expect(run.quoteUrls.length).equals(1)
    // The log holds the reply, so support can name the budget and the request:
    expect(run.warnings.length).equals(1)
    expect(run.warnings[0]).contains('"windowType":"day"')
    expect(run.warnings[0]).contains('requestId')
  })

  it('logs a spent budget once, then when the API answers again', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [DAILY_QUOTE_BUDGET_SPENT, DAILY_QUOTE_BUDGET_SPENT, 200]
    })
    const swallow = (): void => {}
    await quoteSonicToStellar(run).catch(swallow)
    await quoteSonicToStellar(run).catch(swallow)
    expect(run.quoteUrls.length).equals(2)
    expect(run.warnings.length).equals(1)

    await quoteSonicToStellar(run)
    expect(run.warnings.length).equals(1)
    const gaveUp = run.infos.filter(line => line.includes('giving up'))
    expect(gaveUp.length).equals(2)
    expect(gaveUp[0]).contains('quotes still rate limited')
    expect(gaveUp[0]).contains('after attempt 1')
    expect(run.infos[2]).equals('Houdini quotes rate limit cleared')
  })

  it('reads the retry window from a 429 without a code', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [
        { status: 429, body: { type: 'RATE_LIMIT_EXCEEDED', retryAfter: 600 } }
      ]
    })
    const error = await quoteSonicToStellar(run).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(String(error)).contains('please try again in about 10 minutes')
    expect(run.quoteUrls.length).equals(1)
  })

  it('says how long a long rate limit lasts', function () {
    const wait = (seconds: number): string =>
      rateLimitMessage(seconds * 1000).replace(/.*try again /, '')
    expect(wait(0)).equals('shortly')
    expect(wait(60)).equals('shortly')
    expect(wait(600)).equals('in about 10 minutes')
    expect(wait(65136)).equals('in about 19 hours')
  })

  it('retries a rate-limited call behind the window the API reports', async function () {
    const run = makeScriptedPlugin({
      nativeAddress: '',
      quotes: [privateQuote],
      quoteStatuses: [429, 200],
      retryAfter: 1
    })
    const quote = await quoteSonicToStellar(run)

    expect(quote.pluginId).equals('houdini')
    expect(run.quoteUrls.length).equals(2)
    expect(run.warnings.join(' ')).contains('rate limited')
  })

  it('names the rate limit rather than the route once retries are spent', async function () {
    // A 429 must never surface as "this pair is unavailable": the pair is
    // fine, the caller was too fast, and the two failures want different
    // handling from both the user and the send scene pair-capability cache.
    const run = makeScriptedPlugin({
      nativeAddress: '',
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
    // One line when the limit starts, and none for each retry:
    const bodies = run.warnings.filter(line => line.includes('requestId'))
    expect(bodies.length).equals(1)
    expect(run.infos.length).equals(1)
    expect(run.infos[0]).contains('giving up after attempt 4')
  })
})
