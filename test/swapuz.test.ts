import { gt } from 'biggystring'
import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeToken,
  EdgeTokenMap
} from 'edge-core-js/types'
import { afterEach, beforeEach, describe, it } from 'mocha'

import { makeSwapuzPlugin } from '../src/swap/central/swapuz'
import {
  BTC_ADDRESS,
  ETH_ADDRESS,
  makeFakeToken,
  makeFakeWallet as makeSharedFakeWallet
} from './fakeSwapWallets'
import cannedOrderReply from './swapuzFixtures/cannedOrderReply.json'
import coinsUsdtEth from './swapuzFixtures/coinsUsdtEth.json'
import recordedOrder from './swapuzFixtures/order.json'

const OP_ADDRESS = '0x2B3c4D5e6F7a8B9c0D1e2F3a4B5c6D7e8F9a0B1c'
const OSMO_ADDRESS = 'osmo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq'
const DEPOSIT_ADDRESS = '0x1111111111111111111111111111111111111111'

/** USDT0, the token Swapuz now means by USDT on OPTIMISM. */
const USDT0_CONTRACT = '0x01bff41798a0bcf287b996046ca68b395dbc1071'
/** Legacy bridged USDT on Optimism, a distinct asset from USDT0. */
const LEGACY_OP_USDT_CONTRACT = '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58'
/** Tether on Ethereum mainnet. */
const ETH_USDT_CONTRACT = '0xdac17f958d2ee523a2206206994597c13d831ec7'
/** A contract USDT/OPTIMISM could move to in a later migration. */
const NEXT_OP_USDT_CONTRACT = '0x3333333333333333333333333333333333333333'

const USDT0_TOKEN_ID = USDT0_CONTRACT.slice(2)
const LEGACY_OP_USDT_TOKEN_ID = LEGACY_OP_USDT_CONTRACT.slice(2)
const ETH_USDT_TOKEN_ID = ETH_USDT_CONTRACT.slice(2)

const ONE_MINUTE = 60 * 1000
const TEN_MINUTES = 10 * 60 * 1000
const ONE_HOUR = 60 * 60 * 1000

interface FakeToken {
  tokenId: string
  currencyCode: string
  contractAddress: string
  multiplier: string
}

interface FakeWalletOpts {
  pluginId: string
  currencyCode: string
  address: string
  multiplier: string
  tokens?: FakeToken[]
}

/**
 * Turn a contract into a token id the way the wallet's engine does. EVM
 * engines lowercase the hex and drop `0x`; Cosmos engines refuse the chain's
 * own denom, which is how a native row in the catalog is kept out.
 */
const fakeGetTokenId = (pluginId: string) => async (
  token: EdgeToken
): Promise<string> => {
  const contract: unknown = token.networkLocation?.contractAddress
  if (typeof contract !== 'string') throw new Error('No contract')
  if (pluginId === 'osmosis') throw new Error('Native denom is not a token')
  if (pluginId === 'bitcoin') throw new Error('Tokens not supported')
  if (!/^0x[0-9a-fA-F]{40}$/.test(contract)) throw new Error('Bad contract')
  return contract.slice(2).toLowerCase()
}

/** The shared fake wallet, plus the token lookup the catalog binding calls. */
const makeFakeWallet = (opts: FakeWalletOpts): EdgeCurrencyWallet => {
  const { address, currencyCode, multiplier, pluginId, tokens = [] } = opts

  const allTokens: EdgeTokenMap = {}
  for (const token of tokens) {
    allTokens[token.tokenId] = makeFakeToken(
      token.currencyCode,
      token.contractAddress,
      token.multiplier
    )
  }

  const wallet = makeSharedFakeWallet(
    pluginId,
    currencyCode,
    address,
    multiplier,
    { tokens: allTokens }
  )
  return ({
    ...wallet,
    balanceMap: new Map(),
    currencyConfig: {
      ...wallet.currencyConfig,
      getTokenId: fakeGetTokenId(pluginId)
    }
  } as unknown) as EdgeCurrencyWallet
}

const makeOptimismWallet = (): EdgeCurrencyWallet =>
  makeFakeWallet({
    pluginId: 'optimism',
    currencyCode: 'ETH',
    address: OP_ADDRESS,
    multiplier: '1000000000000000000',
    tokens: [
      {
        tokenId: USDT0_TOKEN_ID,
        currencyCode: 'USDT0',
        contractAddress: USDT0_CONTRACT,
        multiplier: '1000000'
      },
      {
        tokenId: LEGACY_OP_USDT_TOKEN_ID,
        currencyCode: 'USDT',
        contractAddress: LEGACY_OP_USDT_CONTRACT,
        multiplier: '1000000'
      },
      {
        // Mainnet Tether's contract, as a custom token on Optimism.
        tokenId: ETH_USDT_TOKEN_ID,
        currencyCode: 'USDTX',
        contractAddress: ETH_USDT_CONTRACT,
        multiplier: '1000000'
      }
    ]
  })

const makeEthWallet = (address: string = ETH_ADDRESS): EdgeCurrencyWallet =>
  makeFakeWallet({
    pluginId: 'ethereum',
    currencyCode: 'ETH',
    address,
    multiplier: '1000000000000000000',
    tokens: [
      {
        tokenId: ETH_USDT_TOKEN_ID,
        currencyCode: 'USDT',
        contractAddress: ETH_USDT_CONTRACT,
        multiplier: '1000000'
      }
    ]
  })

const makeBtcWallet = (): EdgeCurrencyWallet =>
  makeFakeWallet({
    pluginId: 'bitcoin',
    currencyCode: 'BTC',
    address: BTC_ADDRESS,
    multiplier: '100000000'
  })

const makeOsmoWallet = (): EdgeCurrencyWallet =>
  makeFakeWallet({
    pluginId: 'osmosis',
    currencyCode: 'OSMO',
    address: OSMO_ADDRESS,
    multiplier: '1000000'
  })

interface CatalogNetwork {
  shortName: string
  smartContract: string | null
  isActive?: boolean
}

const coin = (
  shortName: string,
  network: CatalogNetwork[]
): Record<string, unknown> => ({
  shortName,
  // The live catalog marks coins as neither depositable nor withdrawable even
  // when their networks are live, so the plugin reads only the network rows.
  isDeposit: false,
  isWithdraw: false,
  network: network.map(row => ({ isActive: true, ...row }))
})

/** Enough of the live `/coins` catalog to cover the pairs these cases quote. */
const makeCatalog = (
  opUsdtRows: CatalogNetwork[] = [
    { shortName: 'OPTIMISM', smartContract: USDT0_CONTRACT }
  ]
): Array<Record<string, unknown>> => [
  coin('ETH', [
    { shortName: 'ETH', smartContract: null },
    { shortName: 'OPTIMISM', smartContract: null }
  ]),
  coin('BTC', [{ shortName: 'BTC', smartContract: null }]),
  coin('OSMO', [{ shortName: 'OSMO', smartContract: 'uosmo' }]),
  coin('USDT', [
    { shortName: 'ETH', smartContract: ETH_USDT_CONTRACT },
    ...opUsdtRows
  ])
]

/** What the fake `/coins` endpoint answers with. */
type CatalogReply =
  | { kind: 'ok'; coins: Array<Record<string, unknown>> }
  | { kind: 'status'; status: number }
  | { kind: 'body'; body: unknown }
  | { kind: 'hang' }

interface FakeIoLog {
  uris: string[]
  orderBodies: Array<Record<string, unknown>>
  warnings: string[]
  infos: string[]
}

interface FakeIo {
  log: FakeIoLog
  /** Error reply for a `/rate` call, given its query. By default it is ok. */
  rateError: (query: URLSearchParams) => string | undefined
  /** The result of a `/rate` call that succeeds. */
  rateLimits: { minAmount: number; maxAmount?: number }
  /** Swap the `/coins` reply for the next fetch. */
  catalog: CatalogReply
  /**
   * Fields Swapuz echoes back on a created order, given the order request.
   * By default the reply carries no echo of the assets, as older replies did.
   */
  orderEcho: (body: Record<string, unknown>) => Record<string, unknown>
  plugin: EdgeSwapPlugin
}

const ok = (body: unknown): unknown => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => JSON.stringify(body)
})

const makeFakeIo = (
  catalog: CatalogReply = { kind: 'ok', coins: makeCatalog() }
): FakeIo => {
  const io: FakeIo = {
    log: { uris: [], orderBodies: [], warnings: [], infos: [] },
    catalog,
    rateError: () => undefined,
    rateLimits: { minAmount: 0.001 },
    orderEcho: () => ({}),
    plugin: (undefined as unknown) as EdgeSwapPlugin
  }

  const fetchCors = async (
    uri: string,
    opts: { body?: string }
  ): Promise<unknown> => {
    io.log.uris.push(uri)

    if (uri.endsWith('/coins')) {
      const reply = io.catalog
      if (reply.kind === 'hang') return await new Promise(() => {})
      if (reply.kind === 'status') {
        return {
          ok: false,
          status: reply.status,
          json: async () => ({ error: 'forbidden' }),
          text: async () => '{"error":"forbidden"}'
        }
      }
      if (reply.kind === 'body') return ok(reply.body)
      return ok({ result: reply.coins, status: 200 })
    }

    if (uri.includes('/rate/')) {
      const message = io.rateError(new URLSearchParams(uri.split('?')[1]))
      if (message != null) {
        const text = JSON.stringify({ result: null, status: 400, message })
        return {
          ok: false,
          status: 400,
          json: async () => JSON.parse(text),
          text: async () => text
        }
      }
      return ok({ result: io.rateLimits, status: 200 })
    }

    const body: Record<string, unknown> = JSON.parse(opts.body ?? '{}')
    io.log.orderBodies.push(body)
    return ok({
      result: {
        uid: 'order-1',
        amount: body.amount,
        amountResult: 0.5,
        addressFrom: DEPOSIT_ADDRESS,
        addressTo: body.address,
        memoFrom: null,
        finishPayment: '2099-01-01T00:00:00',
        ...io.orderEcho(body)
      },
      status: 200
    })
  }

  io.plugin = makeSwapuzPlugin(({
    io: { fetchCors },
    initOptions: { apiKey: 'test-key' },
    log: Object.assign(
      (...args: unknown[]) => {
        io.log.infos.push(args.map(String).join(' '))
      },
      {
        warn(...args: unknown[]) {
          io.log.warnings.push(args.map(String).join(' '))
        }
      }
    )
  } as unknown) as EdgeCorePluginOptions)
  return io
}

const makeRequest = (
  fromWallet: EdgeCurrencyWallet,
  fromTokenId: string | null,
  toWallet: EdgeCurrencyWallet,
  toTokenId: string | null,
  nativeAmount: string
): EdgeSwapRequest =>
  (({
    fromWallet,
    fromTokenId,
    toWallet,
    toTokenId,
    nativeAmount,
    quoteFor: 'from'
  } as unknown) as EdgeSwapRequest)

/** 150 USDT0 from Optimism to native ETH. */
const usdt0ToEth = (): EdgeSwapRequest =>
  makeRequest(
    makeOptimismWallet(),
    USDT0_TOKEN_ID,
    makeEthWallet(),
    null,
    '150000000'
  )

const legacyUsdtToEth = (): EdgeSwapRequest =>
  makeRequest(
    makeOptimismWallet(),
    LEGACY_OP_USDT_TOKEN_ID,
    makeEthWallet(),
    null,
    '150000000'
  )

const fetchQuote = async (
  plugin: EdgeSwapPlugin,
  request: EdgeSwapRequest
): Promise<EdgeSwapQuote> =>
  await plugin.fetchSwapQuote(request, undefined, { infoPayload: {} })

interface QuoteError {
  name: string
  message: string
  nativeMax?: string
  nativeMin?: string
}

const expectError = async (promise: Promise<unknown>): Promise<QuoteError> => {
  try {
    await promise
  } catch (error: unknown) {
    return error as QuoteError
  }
  throw new Error('Expected the quote to throw')
}

/** The query of the one rate call a quote made. */
const rateQuery = (log: FakeIoLog): URLSearchParams => {
  const rateUris = log.uris.filter(uri => uri.includes('/rate/'))
  assert.isAtLeast(rateUris.length, 1)
  return new URLSearchParams(rateUris[0].split('?')[1])
}

const swapCalls = (log: FakeIoLog): string[] =>
  log.uris.filter(uri => !uri.endsWith('/coins'))

describe('swapuz', function () {
  // The catalog cache runs on `Date.now`, so the cases set the clock.
  const realNow = Date.now
  let clock = 0
  beforeEach(function () {
    clock = realNow()
    Date.now = () => clock
  })
  afterEach(function () {
    Date.now = realNow
  })

  it('quotes USDT0 as the USDT that Swapuz lists on OPTIMISM', async function () {
    const io = makeFakeIo()
    await fetchQuote(io.plugin, usdt0ToEth())

    const query = rateQuery(io.log)
    assert.equal(query.get('from'), 'USDT')
    assert.equal(query.get('fromNetwork'), 'OPTIMISM')
    assert.equal(query.get('to'), 'ETH')
    assert.equal(query.get('toNetwork'), 'ETH')
    assert.equal(query.get('amount'), '150')
    assert.deepInclude(io.log.orderBodies[0], {
      from: 'USDT',
      fromNetwork: 'OPTIMISM',
      to: 'ETH',
      toNetwork: 'ETH',
      amount: 150
    })
  })

  it('quotes USDT0 as a destination', async function () {
    const io = makeFakeIo()
    await fetchQuote(
      io.plugin,
      makeRequest(
        makeEthWallet(),
        null,
        makeOptimismWallet(),
        USDT0_TOKEN_ID,
        '100000000000000000'
      )
    )

    const query = rateQuery(io.log)
    assert.equal(query.get('to'), 'USDT')
    assert.equal(query.get('toNetwork'), 'OPTIMISM')
  })

  it('refuses legacy Optimism USDT as a source without calling Swapuz', async function () {
    const io = makeFakeIo()
    const error = await expectError(fetchQuote(io.plugin, legacyUsdtToEth()))

    assert.equal(error.name, 'SwapCurrencyError')
    assert.deepEqual(swapCalls(io.log), [])
  })

  it('refuses legacy Optimism USDT as a destination without calling Swapuz', async function () {
    const io = makeFakeIo()
    const error = await expectError(
      fetchQuote(
        io.plugin,
        makeRequest(
          makeEthWallet(),
          null,
          makeOptimismWallet(),
          LEGACY_OP_USDT_TOKEN_ID,
          '100000000000000000'
        )
      )
    )

    assert.equal(error.name, 'SwapCurrencyError')
    assert.deepEqual(swapCalls(io.log), [])
  })

  it('binds each network to its own contract', async function () {
    const io = makeFakeIo()

    // Mainnet Tether and USDT0 share a ticker but resolve on their own networks.
    await fetchQuote(
      io.plugin,
      makeRequest(
        makeEthWallet(),
        ETH_USDT_TOKEN_ID,
        makeOptimismWallet(),
        USDT0_TOKEN_ID,
        '150000000'
      )
    )
    const query = rateQuery(io.log)
    assert.equal(query.get('fromNetwork'), 'ETH')
    assert.equal(query.get('toNetwork'), 'OPTIMISM')

    // Mainnet Tether's contract on Optimism is not what USDT/OPTIMISM names.
    const error = await expectError(
      fetchQuote(
        io.plugin,
        makeRequest(
          makeOptimismWallet(),
          ETH_USDT_TOKEN_ID,
          makeEthWallet(),
          null,
          '150000000'
        )
      )
    )
    assert.equal(error.name, 'SwapCurrencyError')
  })

  it('binds USDT on OPTIMISM to USDT0 in a recorded catalog', async function () {
    // The USDT and ETH rows of a live `/coins` reply.
    const io = makeFakeIo({ kind: 'body', body: coinsUsdtEth })
    await fetchQuote(io.plugin, usdt0ToEth())

    const query = rateQuery(io.log)
    assert.equal(query.get('from'), 'USDT')
    assert.equal(query.get('fromNetwork'), 'OPTIMISM')

    const error = await expectError(fetchQuote(io.plugin, legacyUsdtToEth()))
    assert.equal(error.name, 'SwapCurrencyError')
    assert.lengthOf(io.log.orderBodies, 1)
  })

  it('quotes native coins by their chain codes', async function () {
    const io = makeFakeIo()
    await fetchQuote(
      io.plugin,
      makeRequest(
        makeOptimismWallet(),
        null,
        makeBtcWallet(),
        null,
        '100000000000000000'
      )
    )

    const query = rateQuery(io.log)
    assert.equal(query.get('from'), 'ETH')
    assert.equal(query.get('fromNetwork'), 'OPTIMISM')
    assert.equal(query.get('to'), 'BTC')
    assert.equal(query.get('toNetwork'), 'BTC')
  })

  it('quotes native coins while the catalog request hangs', async function () {
    const io = makeFakeIo({ kind: 'hang' })
    await fetchQuote(
      io.plugin,
      makeRequest(makeBtcWallet(), null, makeEthWallet(), null, '100000000')
    )

    assert.isFalse(io.log.uris.some(uri => uri.endsWith('/coins')))
    assert.lengthOf(io.log.orderBodies, 1)
  })

  it('keeps a native coin whose catalog row names a denom', async function () {
    const io = makeFakeIo()
    // The token leg makes the plugin load the catalog.
    await fetchQuote(
      io.plugin,
      makeRequest(
        makeOsmoWallet(),
        null,
        makeOptimismWallet(),
        USDT0_TOKEN_ID,
        '100000000'
      )
    )

    const query = rateQuery(io.log)
    assert.equal(query.get('from'), 'OSMO')
    assert.equal(query.get('fromNetwork'), 'OSMO')
  })

  it('refuses a ticker the catalog lists with two contracts on one network', async function () {
    const io = makeFakeIo({
      kind: 'ok',
      coins: makeCatalog([
        { shortName: 'OPTIMISM', smartContract: USDT0_CONTRACT },
        { shortName: 'OPTIMISM', smartContract: LEGACY_OP_USDT_CONTRACT }
      ])
    })
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))

    assert.equal(error.name, 'SwapCurrencyError')
    assert.deepEqual(swapCalls(io.log), [])
  })

  it('leaves out a network row that is not active', async function () {
    const io = makeFakeIo({
      kind: 'ok',
      coins: makeCatalog([
        {
          shortName: 'OPTIMISM',
          smartContract: USDT0_CONTRACT,
          isActive: false
        }
      ])
    })
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))

    assert.equal(error.name, 'SwapCurrencyError')
    assert.deepEqual(swapCalls(io.log), [])
  })

  it('stops token quotes but not native quotes when the catalog is down', async function () {
    const io = makeFakeIo({ kind: 'status', status: 403 })

    // An outage is not an unsupported pair, so it must not read as one.
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))
    assert.notEqual(error.name, 'SwapCurrencyError')
    assert.include(error.message, 'Swapuz is unavailable')
    assert.deepEqual(swapCalls(io.log), [])

    await fetchQuote(
      io.plugin,
      makeRequest(makeBtcWallet(), null, makeEthWallet(), null, '100000000')
    )
    const query = rateQuery(io.log)
    assert.equal(query.get('from'), 'BTC')
    assert.equal(query.get('to'), 'ETH')
  })

  it('keeps the last good catalog through a failed refresh', async function () {
    const io = makeFakeIo()
    await fetchQuote(io.plugin, usdt0ToEth())

    clock += TEN_MINUTES + 1
    io.catalog = { kind: 'status', status: 403 }
    await fetchQuote(io.plugin, usdt0ToEth())

    assert.lengthOf(
      io.log.uris.filter(uri => uri.endsWith('/coins')),
      2
    )
    assert.lengthOf(io.log.orderBodies, 2)
  })

  it('keeps the last good catalog through an empty or order-shaped reply', async function () {
    const io = makeFakeIo()
    await fetchQuote(io.plugin, usdt0ToEth())

    clock += TEN_MINUTES + 1
    io.catalog = { kind: 'ok', coins: [] }
    await fetchQuote(io.plugin, usdt0ToEth())

    // The canned order body Swapuz answers `/coins` with when the request
    // carries the bare user agent `Mozilla/5.0`, addresses replaced.
    clock += ONE_MINUTE
    io.catalog = { kind: 'body', body: cannedOrderReply }
    await fetchQuote(io.plugin, usdt0ToEth())

    assert.lengthOf(io.log.orderBodies, 3)
  })

  it('drops a catalog that refreshes have failed to replace for an hour', async function () {
    const io = makeFakeIo()
    await fetchQuote(io.plugin, usdt0ToEth())

    clock += ONE_HOUR + 1
    io.catalog = { kind: 'status', status: 403 }
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))

    assert.include(error.message, 'Swapuz is unavailable')
    assert.lengthOf(io.log.orderBodies, 1)
    assert.isTrue(
      io.log.warnings.some(line => line.includes('token quotes stopped'))
    )
  })

  /** Run with every timer firing at once, so that a timeout costs no time. */
  const withInstantTimers = async <T>(f: () => Promise<T>): Promise<T> => {
    const realSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((callback: () => void) =>
      realSetTimeout(callback, 0)) as typeof setTimeout
    try {
      return await f()
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  }

  const coinsCalls = (log: FakeIoLog): string[] =>
    log.uris.filter(uri => uri.endsWith('/coins'))

  it('uses the last good catalog when a refresh hangs', async function () {
    const io = makeFakeIo()
    await fetchQuote(io.plugin, usdt0ToEth())

    clock += TEN_MINUTES + 1
    io.catalog = { kind: 'hang' }
    await withInstantTimers(
      async () => await fetchQuote(io.plugin, usdt0ToEth())
    )
    assert.lengthOf(io.log.orderBodies, 2)

    // The next quote does not wait on the failing endpoint again.
    await fetchQuote(io.plugin, usdt0ToEth())
    assert.lengthOf(coinsCalls(io.log), 2)

    // The hung request does not block a later refresh.
    clock += ONE_MINUTE
    io.catalog = { kind: 'ok', coins: makeCatalog() }
    await fetchQuote(io.plugin, usdt0ToEth())
    assert.lengthOf(coinsCalls(io.log), 3)
  })

  it('drops a catalog that passes an hour old while its refresh fails', async function () {
    const io = makeFakeIo()
    await fetchQuote(io.plugin, usdt0ToEth())

    clock += ONE_HOUR - 1000
    io.catalog = { kind: 'hang' }
    const error = await withInstantTimers(async () => {
      const quote = expectError(fetchQuote(io.plugin, usdt0ToEth()))
      clock += 90 * 1000
      return await quote
    })
    assert.include(error.message, 'Swapuz is unavailable')
  })

  it('shares one catalog request between overlapping quotes', async function () {
    const io = makeFakeIo()
    await Promise.all([
      fetchQuote(io.plugin, usdt0ToEth()),
      fetchQuote(io.plugin, usdt0ToEth())
    ])
    assert.lengthOf(coinsCalls(io.log), 1)
    assert.lengthOf(io.log.orderBodies, 2)
  })

  it('logs a catalog outage once, with the reply, and once when it clears', async function () {
    const io = makeFakeIo({ kind: 'status', status: 403 })
    await expectError(fetchQuote(io.plugin, usdt0ToEth()))
    await expectError(fetchQuote(io.plugin, usdt0ToEth()))
    const outage = io.log.warnings.filter(line => line.includes('403'))
    assert.lengthOf(outage, 1)
    assert.include(outage[0], '{"error":"forbidden"}')

    io.catalog = { kind: 'ok', coins: makeCatalog() }
    await fetchQuote(io.plugin, usdt0ToEth())
    assert.lengthOf(
      io.log.infos.filter(line => line.includes('cleanly again')),
      1
    )
  })

  it('names the malformed coins it drops', async function () {
    const io = makeFakeIo({
      kind: 'ok',
      coins: [
        ...makeCatalog(),
        { shortName: 'BAD', network: [{ shortName: null }] }
      ]
    })
    await fetchQuote(io.plugin, usdt0ToEth())
    assert.isTrue(
      io.log.warnings.some(line => line.includes('1 malformed coins: BAD'))
    )
  })

  it('counts one contract in two letter cases once', async function () {
    const io = makeFakeIo({
      kind: 'ok',
      coins: makeCatalog([
        { shortName: 'OPTIMISM', smartContract: USDT0_CONTRACT },
        {
          shortName: 'OPTIMISM',
          smartContract: `0x${USDT0_CONTRACT.slice(2).toUpperCase()}`
        }
      ])
    })
    await fetchQuote(io.plugin, usdt0ToEth())
    assert.lengthOf(io.log.orderBodies, 1)
  })

  /** Echo the order exactly as requested, the way a good order replies. */
  const faithfulEcho = (
    body: Record<string, unknown>
  ): Record<string, unknown> => ({
    from: { shortName: body.from },
    to: { shortName: body.to },
    addressFromNetwork: body.fromNetwork,
    addressToNetwork: body.toNetwork
  })

  it('accepts an order that echoes the requested assets', async function () {
    const io = makeFakeIo()
    io.orderEcho = faithfulEcho
    await fetchQuote(io.plugin, usdt0ToEth())

    assert.lengthOf(io.log.orderBodies, 1)
    assert.deepEqual(io.log.warnings, [])
  })

  // A live order for 150 USDT on OPTIMISM to USDT on ETH, as Swapuz created it.
  const recordedOrderAddress = recordedOrder.result.addressTo

  it('accepts the recorded order for the assets it names', async function () {
    const io = makeFakeIo()
    io.orderEcho = () => recordedOrder.result
    const quote = await fetchQuote(
      io.plugin,
      makeRequest(
        makeOptimismWallet(),
        USDT0_TOKEN_ID,
        makeEthWallet(recordedOrderAddress),
        ETH_USDT_TOKEN_ID,
        '150000000'
      )
    )

    assert.equal(quote.toNativeAmount, '142710000')
    assert.deepEqual(io.log.warnings, [])
  })

  it('refuses the recorded order for a native ETH request', async function () {
    const io = makeFakeIo()
    io.orderEcho = () => recordedOrder.result
    const error = await expectError(
      fetchQuote(
        io.plugin,
        makeRequest(
          makeOptimismWallet(),
          USDT0_TOKEN_ID,
          makeEthWallet(recordedOrderAddress),
          null,
          '150000000'
        )
      )
    )

    assert.equal(error.name, 'SwapuzOrderMismatchError')
  })

  it('refuses an order for another source asset without a float retry', async function () {
    const io = makeFakeIo()
    io.orderEcho = body => ({
      ...faithfulEcho(body),
      from: { shortName: 'USDC' }
    })
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))

    assert.equal(error.name, 'SwapuzOrderMismatchError')
    // The fixed-rate order is refused without trying a floating-rate one.
    assert.lengthOf(io.log.orderBodies, 1)
    assert.equal(io.log.orderBodies[0].mode, 'fix')
  })

  it('refuses an order for another destination asset', async function () {
    const io = makeFakeIo()
    io.orderEcho = body => ({ ...faithfulEcho(body), to: { shortName: 'BTC' } })
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))

    assert.equal(error.name, 'SwapuzOrderMismatchError')
    assert.lengthOf(io.log.orderBodies, 1)
  })

  it('refuses an order that pays out to another address', async function () {
    const io = makeFakeIo()
    io.orderEcho = body => ({
      ...faithfulEcho(body),
      addressTo: '0x4444444444444444444444444444444444444444'
    })
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))

    assert.equal(error.name, 'SwapuzOrderMismatchError')
    assert.lengthOf(io.log.orderBodies, 1)
  })

  it('reports a wrong floating-rate order after the fixed rate fails', async function () {
    const io = makeFakeIo()
    io.rateError = query =>
      query.get('mode') === 'fix' ? 'Rate not Available' : undefined
    io.orderEcho = body => ({ ...faithfulEcho(body), to: { shortName: 'BTC' } })
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))

    assert.equal(error.name, 'SwapuzOrderMismatchError')
    assert.equal(io.log.orderBodies[0].mode, 'float')
  })

  it('retries a reverse quote with a whole atomic amount', async function () {
    const io = makeFakeIo()
    // The first order pays 3% less than asked, the second pays enough.
    io.orderEcho = body => ({
      ...faithfulEcho(body),
      amountResult: io.log.orderBodies.length > 1 ? 1.01 : 0.97
    })
    const requested = '1000000000000000001'
    const quote = await fetchQuote(io.plugin, {
      ...makeRequest(
        makeOptimismWallet(),
        null,
        makeEthWallet(),
        null,
        requested
      ),
      quoteFor: 'to'
    })

    assert.lengthOf(io.log.orderBodies, 2)
    assert.match(quote.fromNativeAmount, /^\d+$/)
    assert.isTrue(gt(quote.fromNativeAmount, requested))
  })

  it('starts a reverse quote from the amount in source decimals', async function () {
    const io = makeFakeIo()
    io.orderEcho = body => ({ ...faithfulEcho(body), amountResult: 100 })
    // The same Optimism USDT0, in a wallet that lists it as USDT with 18 decimals.
    const base = makeOptimismWallet()
    const { allTokens } = base.currencyConfig
    const fromWallet: EdgeCurrencyWallet = {
      ...base,
      currencyConfig: {
        ...base.currencyConfig,
        allTokens: {
          ...allTokens,
          [USDT0_TOKEN_ID]: {
            ...allTokens[USDT0_TOKEN_ID],
            currencyCode: 'USDT',
            denominations: [{ name: 'USDT', multiplier: '1000000000000000000' }]
          }
        }
      }
    }
    const quote = await fetchQuote(io.plugin, {
      ...makeRequest(
        fromWallet,
        USDT0_TOKEN_ID,
        makeEthWallet(),
        ETH_USDT_TOKEN_ID,
        '100000000'
      ),
      quoteFor: 'to'
    })

    assert.equal(quote.fromNativeAmount, '100000000000000000000')
    assert.equal(io.log.orderBodies[0].amount, 100)
  })

  it('says so when no reverse quote pays out enough', async function () {
    const io = makeFakeIo()
    io.orderEcho = body => ({ ...faithfulEcho(body), amountResult: 0.5 })
    const error = await expectError(
      fetchQuote(io.plugin, {
        ...makeRequest(
          makeOptimismWallet(),
          null,
          makeEthWallet(),
          null,
          '1000000000000000000'
        ),
        quoteFor: 'to'
      })
    )
    assert.lengthOf(io.log.orderBodies, 4)
    assert.notEqual(error.name, 'SwapCurrencyError')
    assert.include(error.message, 'pays out 1 ETH')
    assert.isTrue(
      io.log.warnings.some(line => line.includes('after 4 orders')),
      io.log.warnings.join()
    )
  })

  it('refuses an unlike reverse quote without loading the catalog', async function () {
    const io = makeFakeIo()
    const error = await expectError(
      fetchQuote(io.plugin, { ...usdt0ToEth(), quoteFor: 'to' })
    )
    assert.equal(error.name, 'SwapCurrencyError')
    assert.deepEqual(io.log.uris, [])
  })

  it('names the transparent address for Zcash refunds', async function () {
    const io = makeFakeIo()
    const zcashWallet: EdgeCurrencyWallet = {
      ...makeFakeWallet({
        pluginId: 'zcash',
        currencyCode: 'ZEC',
        address: 'u1unified',
        multiplier: '100000000'
      }),
      getAddresses: async () => [
        { addressType: 'unifiedAddress', publicAddress: 'u1unified' },
        { addressType: 'transparentAddress', publicAddress: 't1transparent' }
      ]
    }
    await fetchQuote(
      io.plugin,
      makeRequest(zcashWallet, null, makeEthWallet(), null, '100000000')
    )

    assert.deepInclude(io.log.orderBodies[0], {
      addressUserFrom: 't1transparent',
      addressRefund: 't1transparent'
    })
  })

  it('logs the contracts a wallet rejects when the pair fails', async function () {
    const io = makeFakeIo()
    const base = makeOptimismWallet()
    const fromWallet: EdgeCurrencyWallet = {
      ...base,
      currencyConfig: {
        ...base.currencyConfig,
        getTokenId: async () => {
          throw new Error('ErrorInvalidContractAddress')
        }
      }
    }
    for (let i = 0; i < 2; ++i) {
      const error = await expectError(
        fetchQuote(io.plugin, { ...usdt0ToEth(), fromWallet })
      )
      assert.equal(error.name, 'SwapCurrencyError')
    }

    // Logged once, however often the pair is asked for.
    const lines = io.log.infos.filter(line =>
      line.includes('OPTIMISM USDT: Error: ErrorInvalidContractAddress')
    )
    assert.lengthOf(lines, 1)
  })

  it('counts a contract once when both wallets are on its chain', async function () {
    const io = makeFakeIo()
    io.catalog = {
      kind: 'ok',
      coins: makeCatalog([{ shortName: 'OPTIMISM', smartContract: 'bad' }])
    }
    await expectError(
      fetchQuote(
        io.plugin,
        makeRequest(
          makeOptimismWallet(),
          USDT0_TOKEN_ID,
          makeOptimismWallet(),
          null,
          '100000000'
        )
      )
    )
    assert.isTrue(
      io.log.infos.some(line => line.includes('rejected 1 contracts')),
      io.log.infos.join()
    )
  })

  /** Quote with every `/rate` call in the given modes refused. */
  const quoteRefused = async (
    message: string,
    modes: string[] = ['fix', 'float']
  ): Promise<QuoteError> => {
    const io = makeFakeIo()
    io.rateError = query =>
      modes.includes(query.get('mode') ?? '') ? message : 'Rate not Available'
    return await expectError(fetchQuote(io.plugin, usdt0ToEth()))
  }

  it('reports the minimum Swapuz names', async function () {
    const error = await quoteRefused(
      'Amount to exchange is below the possible min amount to exchange, required 200.5'
    )
    assert.deepInclude(error, {
      name: 'SwapBelowLimitError',
      nativeMin: '200500000'
    })
  })

  it('reports an amount above the maximum', async function () {
    // The live reply, which names no amount.
    const unnamed = await quoteRefused(
      'Amount to exchange is above the effective maximum.'
    )
    assert.deepInclude(unnamed, { name: 'SwapAboveLimitError', nativeMax: '' })

    const named = await quoteRefused(
      'create order: USDT -> ETH amount > maxAmount  = 150 > 99.12345678'
    )
    assert.deepInclude(named, {
      name: 'SwapAboveLimitError',
      nativeMax: '99123456'
    })
  })

  it('reports the maximum a rate reply carries', async function () {
    const io = makeFakeIo()
    io.rateLimits = { minAmount: 0.001, maxAmount: 99.5 }
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))
    assert.deepInclude(error, {
      name: 'SwapAboveLimitError',
      nativeMax: '99500000'
    })
    assert.lengthOf(io.log.orderBodies, 0)
  })

  it('prefers a floating-rate limit over another fixed-rate failure', async function () {
    const error = await quoteRefused(
      'Amount to exchange is above the effective maximum.',
      ['float']
    )
    assert.equal(error.name, 'SwapAboveLimitError')
  })

  it('names the reply when a rate call fails', async function () {
    const error = await quoteRefused('Rate not Available')
    assert.include(error.message, '400')
    assert.include(error.message, 'Rate not Available')
  })

  it('logs the floating-rate failure it does not show', async function () {
    const io = makeFakeIo()
    io.rateError = query =>
      query.get('mode') === 'fix' ? 'Rate not Available' : undefined
    io.orderEcho = () => ({ addressFrom: null })
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))
    assert.include(error.message, 'Rate not Available')
    assert.isTrue(
      io.log.warnings.some(line => line.includes('addressFrom')),
      io.log.warnings.join()
    )
  })

  it('names the field when an order reply cannot be read', async function () {
    const io = makeFakeIo()
    io.orderEcho = () => ({ addressFrom: null })
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))
    assert.notEqual(error.name, 'SwapCurrencyError')
    assert.include(error.message, 'addressFrom')
  })

  it('refuses an order for another deposit amount', async function () {
    const io = makeFakeIo()
    io.orderEcho = body => ({ ...faithfulEcho(body), amount: 149.5 })
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))

    assert.equal(error.name, 'SwapuzOrderMismatchError')
    assert.lengthOf(io.log.orderBodies, 1)
  })

  it('accepts a payout address echoed in another case or with a scheme', async function () {
    const io = makeFakeIo()
    io.orderEcho = body => ({
      ...faithfulEcho(body),
      addressTo: `ethereum:${String(body.address).toLowerCase()}`
    })
    await fetchQuote(io.plugin, usdt0ToEth())

    assert.lengthOf(io.log.orderBodies, 1)
  })

  it('accepts an order with no asset echo and logs it', async function () {
    const io = makeFakeIo()
    await fetchQuote(io.plugin, usdt0ToEth())

    assert.lengthOf(io.log.orderBodies, 1)
    assert.isTrue(io.log.warnings.some(line => line.includes('did not echo')))
  })

  it('only logs an order whose network labels differ', async function () {
    const io = makeFakeIo()
    io.orderEcho = body => ({
      ...faithfulEcho(body),
      addressFromNetwork: 'Optimism Mainnet'
    })
    await fetchQuote(io.plugin, usdt0ToEth())

    assert.lengthOf(io.log.orderBodies, 1)
    assert.isTrue(io.log.infos.some(line => line.includes('names networks')))
  })

  it('follows a contract migration on the next refresh', async function () {
    const io = makeFakeIo()
    await fetchQuote(io.plugin, usdt0ToEth())

    clock += TEN_MINUTES + 1
    io.catalog = {
      kind: 'ok',
      coins: makeCatalog([
        { shortName: 'OPTIMISM', smartContract: NEXT_OP_USDT_CONTRACT }
      ])
    }
    const callsBefore = swapCalls(io.log).length
    const error = await expectError(fetchQuote(io.plugin, usdt0ToEth()))

    assert.equal(error.name, 'SwapCurrencyError')
    assert.lengthOf(swapCalls(io.log), callsBefore)
  })
})
