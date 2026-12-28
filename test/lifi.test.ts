import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSaveTxActionOptions,
  EdgeSpendInfo,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeTokenMap,
  EdgeTransaction,
  EdgeTxAction,
  InsufficientFundsError,
  SwapAboveLimitError,
  SwapBelowLimitError
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeLifiPlugin } from '../src/swap/defi/lifi'

/** HyperCore USDC, as the currency plugin stores its 16-byte token id. */
const HYPERCORE_USDC = '0x6d1e7cde53ba9467b783cb7c530ce054'
const HYPERCORE_HYPE = '0x0d01dc56dcaaca66ad901c959b4011ec'
const ARBITRUM_USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831'
const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

const makeFakeWallet = (
  pluginId: string,
  currencyCode: string,
  allTokens: EdgeTokenMap = {}
): EdgeCurrencyWallet => {
  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier: '100000000' }]
  }
  return ({
    id: `${pluginId}-wallet`,
    currencyInfo,
    currencyConfig: {
      // `SwapCurrencyError` reads the pluginId through here.
      currencyInfo,
      allTokens
    },
    async getAddresses() {
      return [
        {
          addressType: 'publicAddress',
          publicAddress: '0x1234567890123456789012345678901234567890'
        }
      ]
    }
  } as unknown) as EdgeCurrencyWallet
}

const makeToken = (
  currencyCode: string,
  contractAddress: string,
  multiplier = '1000000'
): EdgeTokenMap[string] => ({
  currencyCode,
  displayName: currencyCode,
  denominations: [{ name: currencyCode, multiplier }],
  networkLocation: { contractAddress }
})

const arbitrumWallet = makeFakeWallet('arbitrum', 'ETH', {
  usdc: makeToken('USDC', ARBITRUM_USDC)
})
const hyperCoreWallet = makeFakeWallet('hypercore', 'HYPE', {
  usdc: makeToken('USDC', HYPERCORE_USDC, '100000000')
})

/**
 * Records every requested URI and fails each one, so a quote stops right
 * after LI.FI is asked for it.
 */
const makePlugin = (uris: string[]): ReturnType<typeof makeLifiPlugin> =>
  makeLifiPlugin(({
    io: {
      fetchCors: async (uri: string) => {
        uris.push(uri)
        return { ok: false, status: 400, text: async () => 'test' }
      }
    },
    initOptions: {},
    log: Object.assign(() => {}, { warn() {} })
  } as unknown) as EdgeCorePluginOptions)

const fetchQuoteParams = async (
  request: EdgeSwapRequest
): Promise<URLSearchParams> => {
  const uris: string[] = []
  await makePlugin(uris)
    .fetchSwapQuote(request, undefined, { infoPayload: {} })
    // The fake fails every request, so the quote always rejects:
    .catch(() => {})
  const quoteUri = uris.find(uri => uri.includes('v1/quote?'))
  if (quoteUri == null) throw new Error('No quote was requested')
  return new URLSearchParams(quoteUri.split('?')[1])
}

const WALLET_ADDRESS = '0x1234567890123456789012345678901234567890'

/** The nonce of `makeTypedData`, as the HyperCore engine names it. */
const STAND_IN_TXID = 'hypercore-nonce-1759200000000'

/** Shaped like the typed data LI.FI returns for a 15 USDC route. */
const makeTypedData = (
  sendAsset: { [key: string]: unknown } = {}
): Array<{ primaryType: string; message: { [key: string]: unknown } }> => [
  {
    primaryType: 'NonceMapping',
    message: {
      chainId: 'hyperliquid',
      wallet: WALLET_ADDRESS,
      depositor: WALLET_ADDRESS,
      nonce: 1759200000000,
      id: '0xrequest'
    }
  },
  {
    primaryType: 'HyperliquidTransaction:SendAsset',
    message: {
      type: 'sendAsset',
      hyperliquidChain: 'Mainnet',
      destination: '0x00000000000000000000000000000000000000de',
      sourceDex: 'spot',
      destinationDex: '',
      token: `USDC:${HYPERCORE_USDC}`,
      amount: '15',
      fromSubAccount: '',
      nonce: 1759200000000,
      ...sendAsset
    }
  }
]

const makeReply = (status: number, text: string): unknown => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => JSON.parse(text),
  text: async () => text
})

/** Runs a test with a clock it can move ahead of the real one. */
const withClock = async (
  run: (advance: (ms: number) => void) => Promise<void>
): Promise<void> => {
  const realNow = Date.now
  let offset = 0
  Date.now = () => realNow() + offset
  try {
    await run(ms => {
      offset += ms
    })
  } finally {
    Date.now = realNow
  }
}

/** Runs a test with every timer firing at once, so time limits pass quickly. */
const withInstantTimers = async (run: () => Promise<void>): Promise<void> => {
  const realSetTimeout = global.setTimeout
  global.setTimeout = (((callback: () => void) =>
    realSetTimeout(callback, 0)) as unknown) as typeof global.setTimeout
  try {
    await run()
  } finally {
    global.setTimeout = realSetTimeout
  }
}

const expectRefusal = async (
  route: Promise<unknown>,
  name: string = 'SwapCurrencyError'
): Promise<void> => {
  const error = await route.then(
    () => undefined,
    (error: unknown) => error
  )
  assert.equal((error as Error | undefined)?.name, name)
}

/** What the plugin posts to the relay. */
interface RelayBody {
  id: string
  typedData: Array<{ signature: string }>
}

/**
 * Quotes 15 HyperCore USDC to Arbitrum through a LI.FI message step,
 * recording what the wallet signs and saves and what the relay receives.
 */
const quoteMessageRoute = async (
  typedData: unknown[],
  statusBody: unknown = { status: 'PENDING', sending: { txHash: '0xhash' } },
  opts: {
    /** What the wallet says the relay's transfer costs. */
    fees?: Partial<EdgeTransaction>
    fromWallet?: EdgeCurrencyWallet
    /** Replaces the wallet's fee estimate, such as to throw. */
    makeSpend?: (spendInfo: EdgeSpendInfo) => Partial<EdgeTransaction>
    /** Answers the relay POST. */
    relay?: () => Promise<unknown>
    /** Fails the wallet's `saveTxAction`. */
    saveActionError?: Error
    /** Answers the quote request. */
    quoteReply?: unknown
    /** The LI.FI servers the info server names. */
    servers?: string[]
    /** Fails the first save of the transfer. */
    saveError?: Error
    /** Fails the save of a transfer the relay refused. */
    saveFailureError?: Error
    /** Changes to the swap request. */
    request?: Partial<EdgeSwapRequest>
    /** Changes to the LI.FI step. */
    step?: { [key: string]: unknown }
    /** Collects what the plugin logs. */
    warnings?: string[]
  } = {}
): Promise<{
  priced: EdgeSpendInfo[]
  quote: EdgeSwapQuote
  relayBodies: RelayBody[]
  saved: EdgeTransaction[]
  savedActions: EdgeSaveTxActionOptions[]
  signed: string[]
  warnings: string[]
}> => {
  const step = {
    id: 'step-id',
    type: 'lifi',
    tool: 'relaydepository',
    executionType: 'message',
    action: {
      fromToken: { address: `${HYPERCORE_USDC}00000000`, decimals: 8 },
      toToken: { address: ARBITRUM_USDC, decimals: 6 }
    },
    estimate: {
      fromAmount: '1500000000',
      toAmount: '14992534',
      toAmountMin: '14917572',
      approvalAddress: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
      executionDuration: 10
    },
    includedSteps: [{ toolDetails: { name: 'Relay' } }],
    transactionRequest: null,
    typedData,
    ...opts.step
  }

  const priced: EdgeSpendInfo[] = []
  const relayBodies: RelayBody[] = []
  const signed: string[] = []
  const saved: EdgeTransaction[] = []
  const savedActions: EdgeSaveTxActionOptions[] = []
  const { warnings = [] } = opts
  const fromWallet = ({
    ...(opts.fromWallet ?? hyperCoreWallet),
    async signMessage(
      message: string,
      signOpts: { otherParams: { typedData: boolean } }
    ) {
      assert.isTrue(signOpts.otherParams.typedData)
      signed.push(JSON.parse(message).primaryType)
      return `0xsig${signed.length}`
    },
    async makeSpend(spendInfo: EdgeSpendInfo) {
      priced.push(spendInfo)
      const nativeAmount = spendInfo.spendTargets[0].nativeAmount ?? '0'
      return {
        nativeAmount: `-${nativeAmount}`,
        networkFee: '0',
        networkFees: [],
        ...opts.fees,
        ...opts.makeSpend?.(spendInfo)
      }
    },
    async saveTx(tx: EdgeTransaction) {
      if (opts.saveError != null) throw opts.saveError
      if (opts.saveFailureError != null && tx.confirmations === 'failed') {
        throw opts.saveFailureError
      }
      saved.push(tx)
    },
    async saveTxAction(actionOpts: EdgeSaveTxActionOptions) {
      if (opts.saveActionError != null) throw opts.saveActionError
      savedActions.push(actionOpts)
    }
  } as unknown) as EdgeCurrencyWallet

  const plugin = makeLifiPlugin(({
    io: {
      fetchCors: async (uri: string, fetchOpts: { body?: string } = {}) => {
        const json = (body: unknown): unknown =>
          makeReply(200, JSON.stringify(body))
        if (opts.servers != null && uri.includes('v1/exchangeInfo')) {
          const lifi = { lifiServers: opts.servers }
          return json({ swap: { plugins: { lifi } } })
        }
        if (uri.includes('v1/quote?')) return opts.quoteReply ?? json(step)
        if (uri.includes('v1/advanced/relay')) {
          relayBodies.push(JSON.parse(fetchOpts.body ?? ''))
          if (opts.relay != null) return await opts.relay()
          return json({ status: 'ok', data: { taskId: 'task-id' } })
        }
        if (uri.includes('v1/status?taskId=task-id')) {
          const body = Array.isArray(statusBody)
            ? statusBody.shift()
            : statusBody
          if (body instanceof Error) throw body
          if (typeof body === 'function') return body()
          return json(body)
        }
        return { ok: false, status: 400, text: async () => 'test' }
      }
    },
    initOptions: {},
    log: Object.assign(() => {}, {
      warn(...args: unknown[]) {
        const warning = args.map(arg => String(arg)).join(' ')
        // The fake info server fails, which every quote warns about:
        if (!warning.includes('exchangeInfo')) warnings.push(warning)
      }
    })
  } as unknown) as EdgeCorePluginOptions)

  const quote = await plugin.fetchSwapQuote(
    {
      fromWallet,
      fromTokenId: 'usdc',
      toWallet: arbitrumWallet,
      toTokenId: 'usdc',
      nativeAmount: '1500000000',
      quoteFor: 'from',
      ...opts.request
    },
    undefined,
    { infoPayload: {} }
  )
  return {
    priced,
    quote,
    relayBodies,
    saved,
    savedActions,
    signed,
    warnings
  }
}

/** The one transaction a relayed swap saves, before the relay adds to it. */
const withoutRelayDetails = (tx: EdgeTransaction): EdgeTransaction => {
  const { savedAction } = tx
  if (savedAction?.actionType !== 'swap') throw new Error('Not a swap')
  const { orderId, ...sentAction } = savedAction
  return { ...tx, otherParams: {}, savedAction: sentAction }
}

describe('lifi HyperCore', function () {
  it('names HyperCore tokens by their padded token id', async function () {
    const params = await fetchQuoteParams({
      fromWallet: arbitrumWallet,
      fromTokenId: 'usdc',
      toWallet: hyperCoreWallet,
      toTokenId: 'usdc',
      nativeAmount: '10000000',
      quoteFor: 'from'
    })
    assert.equal(params.get('toChain'), 'hpl')
    assert.equal(params.get('toToken'), `${HYPERCORE_USDC}00000000`)
    assert.equal(params.get('denyBridges'), 'mayan')
  })

  it('names HyperCore HYPE by its padded token id', async function () {
    const params = await fetchQuoteParams({
      fromWallet: arbitrumWallet,
      fromTokenId: 'usdc',
      toWallet: hyperCoreWallet,
      toTokenId: null,
      nativeAmount: '10000000',
      quoteFor: 'from'
    })
    assert.equal(
      params.get('toToken'),
      '0x0D01DC56DcaaCa66aD901c959B4011ec00000000'
    )
  })

  it('asks for message routes out of HyperCore', async function () {
    const params = await fetchQuoteParams({
      fromWallet: hyperCoreWallet,
      fromTokenId: 'usdc',
      toWallet: arbitrumWallet,
      toTokenId: 'usdc',
      nativeAmount: '1500000000',
      quoteFor: 'from'
    })
    assert.equal(params.get('fromChain'), 'hpl')
    assert.equal(params.get('fromToken'), `${HYPERCORE_USDC}00000000`)
    assert.equal(params.get('executionType'), 'all')
    assert.equal(params.get('denyBridges'), 'mayan')
  })

  it('restricts nothing between other chains', async function () {
    const params = await fetchQuoteParams({
      fromWallet: arbitrumWallet,
      fromTokenId: 'usdc',
      toWallet: makeFakeWallet('ethereum', 'ETH', {}),
      toTokenId: null,
      nativeAmount: '10000000',
      quoteFor: 'from'
    })
    assert.isFalse(params.has('executionType'))
    assert.isFalse(params.has('denyBridges'))
  })

  it('relays signed messages out of HyperCore', async function () {
    this.timeout(10000)
    const route = await quoteMessageRoute(makeTypedData())
    const { priced, quote, relayBodies, saved, savedActions, signed } = route
    assert.equal(quote.toNativeAmount, '14992534')
    assert.equal(quote.networkFee.nativeAmount, '0')
    assert.deepEqual(priced, [
      {
        tokenId: 'usdc',
        spendTargets: [
          {
            nativeAmount: '1500000000',
            publicAddress: '0x00000000000000000000000000000000000000de'
          }
        ],
        otherParams: { destinationDex: '' }
      }
    ])

    const result = await quote.approve({
      metadata: { name: 'Swap', notes: 'caller note' }
    })
    assert.deepEqual(signed, [
      'NonceMapping',
      'HyperliquidTransaction:SendAsset'
    ])
    assert.deepEqual(
      relayBodies[0].typedData.map(entry => entry.signature),
      ['0xsig1', '0xsig2']
    )
    assert.equal(relayBodies[0].id, 'step-id')
    assert.equal(result.orderId, 'task-id')
    // The txid the HyperCore engine files the ledger entry under:
    assert.equal(result.transaction.txid, STAND_IN_TXID)
    assert.deepEqual(result.transaction.otherParams, {
      explorerPath: '0xhash'
    })
    assert.deepInclude(result.transaction.savedAction, {
      orderId: 'task-id',
      fromAsset: {
        pluginId: 'hypercore',
        tokenId: 'usdc',
        nativeAmount: '1500000000'
      }
    })
    assert.equal(result.transaction.nativeAmount, '-1500000000')
    assert.equal(result.transaction.metadata?.name, 'Swap')
    assert.match(
      result.transaction.metadata?.notes ?? '',
      /^DEX Providers: [^\n]+\n\ncaller note$/
    )
    // Saved before the relay had it, then given the order id:
    assert.deepEqual(saved, [withoutRelayDetails(result.transaction)])
    assert.deepEqual(savedActions, [
      {
        txid: STAND_IN_TXID,
        tokenId: 'usdc',
        assetAction: { assetActionType: 'swap' },
        savedAction: result.transaction.savedAction as EdgeTxAction
      }
    ])
  })

  it('finishes a swap whose order id could not be saved', async function () {
    this.timeout(10000)
    const { quote, warnings } = await quoteMessageRoute(
      makeTypedData(),
      undefined,
      { saveActionError: new Error('disk full') }
    )
    const result = await quote.approve()
    assert.equal(result.orderId, 'task-id')
    assert.equal(warnings.length, 1)
    assert.include(warnings[0], 'could not save task task-id')
    assert.include(warnings[0], 'disk full')
  })

  it('saves a relayed transfer that failed after sending', async function () {
    this.timeout(10000)
    const { quote, saved } = await quoteMessageRoute(makeTypedData(), {
      status: 'FAILED',
      sending: { txHash: '0xhash' }
    })
    const result = await quote.approve()
    assert.equal(result.transaction.txid, STAND_IN_TXID)
    assert.deepEqual(saved, [withoutRelayDetails(result.transaction)])
  })

  it('saves a relayed transfer when a status check fails', async function () {
    this.timeout(10000)
    const { quote, saved } = await quoteMessageRoute(makeTypedData(), [
      new Error('offline'),
      { status: 'PENDING', sending: { txHash: '0xhash' } }
    ])
    const result = await quote.approve()
    assert.equal(result.transaction.txid, STAND_IN_TXID)
    assert.deepEqual(saved, [withoutRelayDetails(result.transaction)])
  })

  it('reports a relay that failed before sending', async function () {
    this.timeout(10000)
    const route = await quoteMessageRoute(makeTypedData(), {
      status: 'FAILED',
      substatusMessage: 'no liquidity'
    })
    const { quote, saved, savedActions } = route
    const error = await quote.approve().catch((error: unknown) => error)
    assert.include(String(error), 'no liquidity')
    assert.equal(saved.length, 2)
    assert.equal(saved[0].txid, STAND_IN_TXID)
    assert.equal(saved[0].blockHeight, 0)
    assert.isUndefined(saved[0].confirmations)
    assert.deepEqual(saved[1], {
      ...saved[0],
      blockHeight: -1,
      confirmations: 'failed',
      savedAction: savedActions[0].savedAction
    })
  })

  it('saves the transfer before the relay has it', async function () {
    this.timeout(10000)
    // The core drops the swap details of a transfer the engine reports first:
    let savedAtRelay: number | undefined
    const { quote, saved } = await quoteMessageRoute(
      makeTypedData(),
      undefined,
      {
        relay: async () => {
          savedAtRelay = saved.length
          return makeReply(200, '{"status":"ok","data":{"taskId":"task-id"}}')
        }
      }
    )
    await quote.approve()
    assert.equal(savedAtRelay, 1)
  })

  it('relays nothing when the transfer cannot be saved', async function () {
    const { quote, relayBodies } = await quoteMessageRoute(
      makeTypedData(),
      undefined,
      { saveError: new Error('disk full') }
    )
    const error = await quote.approve().catch((error: unknown) => error)
    assert.include(String(error), 'disk full')
    assert.deepEqual(relayBodies, [])
  })

  it('treats a blank task id as no answer', async function () {
    const { quote, saved, warnings } = await quoteMessageRoute(
      makeTypedData(),
      undefined,
      {
        relay: async () =>
          makeReply(200, '{"status":"ok","data":{"taskId":""}}')
      }
    )
    const result = await quote.approve()
    assert.isUndefined(result.orderId)
    assert.equal(saved.length, 1)
    assert.equal(warnings.length, 1)
    assert.include(warnings[0], 'unusable relay answer')
  })

  it('keeps waiting while the hash is blank', async function () {
    this.timeout(10000)
    const { quote } = await quoteMessageRoute(makeTypedData(), [
      { status: 'PENDING', sending: { txHash: '' } },
      { status: 'PENDING', sending: { txHash: '0xhash' } }
    ])
    const result = await quote.approve()
    assert.deepEqual(result.transaction.otherParams, { explorerPath: '0xhash' })
  })

  const refusals = [
    { title: 'a client error', status: 400, text: 'bad signature' },
    {
      title: 'a JSON rate limit',
      status: 429,
      text: '{"message":"slow down"}'
    },
    {
      title: 'a JSON timeout',
      status: 408,
      text: '{"message":"too slow"}'
    },
    {
      title: 'an error in a successful reply',
      status: 200,
      text: '{"status":"error","data":{"code":1003,"message":"expired"}}'
    }
  ]
  for (const { title, status, text } of refusals) {
    it(`marks the transfer failed when the relay refuses with ${title}`, async function () {
      const { quote, relayBodies, saved } = await quoteMessageRoute(
        makeTypedData(),
        undefined,
        {
          relay: async () => makeReply(status, text)
        }
      )
      const error = await quote.approve().catch((error: unknown) => error)
      assert.include(
        String(error),
        `could not relay the swap: ${status}: ${text}`
      )
      assert.equal(relayBodies.length, 1)
      assert.equal(saved.length, 2)
      assert.equal(saved[0].blockHeight, 0)
      assert.deepEqual(saved[1], {
        ...saved[0],
        blockHeight: -1,
        confirmations: 'failed'
      })
    })
  }

  it('reports the refusal when the failed transfer cannot be saved', async function () {
    const { quote, saved, warnings } = await quoteMessageRoute(
      makeTypedData(),
      undefined,
      {
        relay: async () => makeReply(400, '{"message":"bad nonce"}'),
        saveFailureError: new Error('disk full')
      }
    )
    const error = await quote.approve().catch((error: unknown) => error)
    assert.include(String(error), 'could not relay the swap')
    assert.include(String(error), 'bad nonce')
    assert.equal(saved.length, 1)
    assert.isTrue(warnings.some(warning => warning.includes('disk full')))
  })

  const unknownOutcomes = [
    {
      title: 'a lost connection',
      relay: async () => {
        throw new Error('offline')
      }
    },
    {
      title: 'a server error',
      relay: async () => makeReply(502, '{"message":"oops"}')
    },
    {
      title: 'a rate limit page',
      relay: async () => makeReply(429, '<html>')
    },
    {
      title: 'a timeout page',
      relay: async () => makeReply(408, '<html>')
    },
    {
      title: 'a reply that is not JSON',
      relay: async () => makeReply(200, '')
    },
    {
      title: 'a reply with no task id',
      relay: async () => makeReply(200, '{"status":"ok"}')
    },
    {
      title: 'an error status',
      relay: async () =>
        makeReply(200, '{"status":"error","data":{"taskId":"task-id"}}')
    }
  ]
  for (const { title, relay } of unknownOutcomes) {
    it(`saves a transfer that may have been sent after ${title}`, async function () {
      const route = await quoteMessageRoute(makeTypedData(), undefined, {
        relay
      })
      const { quote, relayBodies, saved, warnings } = route
      const result = await quote.approve()
      assert.equal(relayBodies.length, 1)
      assert.isUndefined(result.orderId)
      assert.equal(result.transaction.txid, STAND_IN_TXID)
      assert.notProperty(result.transaction.savedAction, 'orderId')
      assert.deepEqual(saved, [result.transaction])
      assert.equal(warnings.length, 1)
      assert.include(warnings[0], STAND_IN_TXID)
    })
  }

  const hungReplies = [
    {
      title: 'the relay',
      relay: async () => await new Promise(() => {}),
      warning: 'no relay answer'
    },
    {
      title: 'the body of its reply',
      relay: async () => ({
        ...(makeReply(200, '') as object),
        text: async () => await new Promise(() => {})
      }),
      warning: 'unusable relay answer'
    }
  ]
  for (const { title, relay, warning } of hungReplies) {
    it(`stops waiting for ${title}`, async function () {
      const route = await quoteMessageRoute(makeTypedData(), undefined, {
        relay
      })
      const { quote, saved, warnings } = route
      await withInstantTimers(async () => {
        const result = await quote.approve()
        assert.isUndefined(result.orderId)
        assert.deepEqual(saved, [result.transaction])
      })
      assert.equal(warnings.length, 1)
      assert.include(warnings[0], warning)
      assert.include(warnings[0], 'PROMISE_TIMEOUT')
    })
  }

  it('checks nothing more once the deadline has passed', async function () {
    this.timeout(10000)
    await withClock(async advance => {
      let polls = 0
      const poll = async (): Promise<unknown> => {
        ++polls
        // The next wait ends at the deadline:
        advance(29000 - 2000)
        return makeReply(200, '{"status":"PENDING"}')
      }
      const route = await quoteMessageRoute(makeTypedData(), [poll, poll])
      const { quote, warnings } = route
      await quote.approve()
      assert.equal(polls, 1)
      assert.equal(warnings.length, 1)
      assert.include(warnings[0], 'no hash in time (1 attempts)')
    })
  })

  it('stops waiting for a hash at the deadline', async function () {
    this.timeout(20000)
    await withClock(async advance => {
      const route = await quoteMessageRoute(makeTypedData(), [
        async () => makeReply(500, 'oops'),
        async () => makeReply(500, 'oops'),
        async () => {
          advance(20500)
          return makeReply(200, '{"status":"INVALID"}')
        },
        // Never answers, so only the deadline ends the wait:
        async () => await new Promise(() => {})
      ])
      const { quote, saved, warnings } = route
      const start = Date.now()
      const result = await quote.approve()
      assert.isAtMost(Date.now() - start, 31000)
      assert.equal(result.orderId, 'task-id')
      assert.deepEqual(result.transaction.otherParams, {})
      assert.deepEqual(saved, [withoutRelayDetails(result.transaction)])

      // Each distinct problem once, then the timeout and the counts:
      assert.equal(warnings.length, 5)
      for (const warning of warnings) assert.include(warning, 'task-id')
      assert.include(warnings[0], 'HTTP 500 Error: oops')
      assert.include(warnings[1], 'INVALID')
      assert.include(warnings[2], 'PROMISE_TIMEOUT')
      assert.include(warnings[3], 'no hash in time (4 attempts)')
      assert.include(
        warnings[4],
        'HTTP 500 (2x), INVALID without a hash (1x), no usable answer (1x)'
      )
    })
  })

  it('shows and saves the fee for a new destination account', async function () {
    this.timeout(10000)
    const { quote } = await quoteMessageRoute(makeTypedData(), undefined, {
      fees: {
        nativeAmount: '-1600000000',
        networkFee: '100000000',
        networkFees: [{ nativeAmount: '100000000', tokenId: 'usdc' }]
      }
    })
    assert.deepEqual(quote.networkFee, {
      currencyCode: 'USDC',
      nativeAmount: '100000000',
      tokenId: 'usdc'
    })
    const { transaction } = await quote.approve()
    assert.equal(transaction.nativeAmount, '-1600000000')
    assert.equal(transaction.networkFee, '100000000')
  })

  it('needs no approval address for a message route', async function () {
    const { quote } = await quoteMessageRoute(makeTypedData(), undefined, {
      step: {
        estimate: {
          fromAmount: '1500000000',
          toAmount: '14992534',
          toAmountMin: '14917572',
          executionDuration: 10
        }
      }
    })
    assert.equal(quote.toNativeAmount, '14992534')
  })

  it('refuses a quote for the perp token', async function () {
    const error = await quoteMessageRoute(makeTypedData(), undefined, {
      step: {
        action: {
          fromToken: { address: ARBITRUM_USDC, decimals: 6 },
          toToken: { address: ARBITRUM_USDC, decimals: 6 }
        }
      }
    }).catch((error: unknown) => error)
    assert.equal((error as Error).name, 'SwapCurrencyError')
  })

  it('refuses a transaction route out of HyperCore', async function () {
    const error = await quoteMessageRoute([], undefined, {
      step: { executionType: 'transaction' }
    }).catch((error: unknown) => error)
    assert.equal((error as Error).name, 'SwapCurrencyError')
  })

  it('refuses an unidentified destination token', async function () {
    // Arbitrum USDC to HyperCore, where the perp USDC is the look-alike:
    const quoteInto = async (action: unknown): Promise<unknown> =>
      await quoteMessageRoute([], undefined, {
        fromWallet: arbitrumWallet,
        request: { toWallet: hyperCoreWallet },
        step: { action, executionType: 'transaction' }
      })
    const fromToken = { address: ARBITRUM_USDC, decimals: 6 }
    const spotUsdc = `${HYPERCORE_USDC}00000000`
    // The right token gets past the check, to fail on the missing transaction:
    await expectRefusal(
      quoteInto({ fromToken, toToken: { address: spotUsdc, decimals: 8 } }),
      'TypeError'
    )
    await expectRefusal(
      quoteInto({ fromToken, toToken: { address: ARBITRUM_USDC, decimals: 8 } })
    )
    await expectRefusal(
      quoteInto({ fromToken, toToken: { address: spotUsdc, decimals: 6 } })
    )
    await expectRefusal(quoteInto(undefined))
  })

  it('logs why it refused a route', async function () {
    const warnings: string[] = []
    const refuse = async (
      typedData: unknown[],
      step?: { [key: string]: unknown }
    ): Promise<string> => {
      const count = warnings.length
      await expectRefusal(
        quoteMessageRoute(typedData, undefined, { step, warnings })
      )
      assert.equal(warnings.length, count + 1)
      assert.include(warnings[count], 'step-id')
      return warnings[count]
    }
    assert.include(
      await refuse(makeTypedData({ amount: '14' })),
      'transfer of 1400000000 native units, not 1500000000'
    )
    assert.include(
      await refuse(makeTypedData({ token: 'HYPE:0xother' })),
      'HYPE:0xother'
    )
    assert.include(
      await refuse(makeTypedData(), {
        action: {
          fromToken: { address: ARBITRUM_USDC, decimals: 6 },
          toToken: { address: ARBITRUM_USDC, decimals: 6 }
        }
      }),
      `${ARBITRUM_USDC} (6)`
    )
    const [mapping, send] = makeTypedData()
    assert.include(
      await refuse([{ ...mapping, message: { wallet: WALLET_ADDRESS } }, send]),
      'unrecognized nonce mapping'
    )
    assert.include(
      await refuse(makeTypedData(), { executionType: 'transaction' }),
      'not a message route'
    )
  })

  it('refuses a transfer that falls short of the request', async function () {
    await expectRefusal(quoteMessageRoute(makeTypedData({ amount: '0.15' })))
    await expectRefusal(
      quoteMessageRoute(makeTypedData({ amount: '14.999999' }))
    )
  })

  it('reports the amount LI.FI truncates the transfer to', async function () {
    this.timeout(10000)
    const { priced, quote } = await quoteMessageRoute(
      makeTypedData(),
      undefined,
      { request: { nativeAmount: '1500000099' } }
    )
    assert.equal(quote.fromNativeAmount, '1500000000')
    assert.equal(priced[0].spendTargets[0].nativeAmount, '1500000000')
    const { transaction } = await quote.approve()
    const { savedAction } = transaction
    if (savedAction?.actionType !== 'swap') throw new Error('Not a swap')
    assert.equal(savedAction.fromAsset.nativeAmount, '1500000000')
  })

  it('rounds the transfer to a whole native unit', async function () {
    const { priced } = await quoteMessageRoute(
      makeTypedData({ amount: '14.9999999999' })
    )
    assert.equal(priced[0].spendTargets[0].nativeAmount, '1500000000')
  })

  it('swaps the whole native HYPE balance', async function () {
    const { quote } = await quoteMessageRoute(
      makeTypedData({ token: `HYPE:${HYPERCORE_HYPE}`, amount: '2.5' }),
      undefined,
      {
        fromWallet: {
          ...hyperCoreWallet,
          balanceMap: new Map([[null, '250000000']])
        },
        request: { fromTokenId: null, quoteFor: 'max' },
        step: {
          action: {
            fromToken: { address: `${HYPERCORE_HYPE}00000000`, decimals: 8 },
            toToken: { address: ARBITRUM_USDC, decimals: 6 }
          }
        }
      }
    )
    assert.equal(quote.fromNativeAmount, '250000000')
  })

  it('leaves room for the activation fee in a max swap', async function () {
    let charged = false
    const { priced, quote } = await quoteMessageRoute(
      makeTypedData(),
      undefined,
      {
        fromWallet: {
          ...hyperCoreWallet,
          balanceMap: new Map([['usdc', '1500000050']])
        },
        makeSpend() {
          if (!charged) {
            charged = true
            throw new InsufficientFundsError({
              tokenId: 'usdc',
              networkFee: '20'
            })
          }
          return {}
        },
        request: { quoteFor: 'max' }
      }
    )
    assert.equal(priced.length, 2)
    assert.equal(quote.request.nativeAmount, '1500000030')
  })

  it('refuses a transfer larger than the quote', async function () {
    const error = await quoteMessageRoute(
      makeTypedData({ amount: '15.00000001' })
    ).catch((error: unknown) => error)
    assert.equal((error as Error).name, 'SwapCurrencyError')
  })

  it('refuses a transfer of another token', async function () {
    const error = await quoteMessageRoute(
      makeTypedData({ token: 'HYPE:0x0d01dc56dcaaca66ad901c959b4011ec' })
    ).catch((error: unknown) => error)
    assert.equal((error as Error).name, 'SwapCurrencyError')
  })

  it('refuses a nonce mapping for another wallet', async function () {
    const typedData = makeTypedData()
    typedData[0].message.depositor =
      '0x0000000000000000000000000000000000000001'
    const error = await quoteMessageRoute(typedData).catch(
      (error: unknown) => error
    )
    assert.equal((error as Error).name, 'SwapCurrencyError')
  })

  it('refuses a nonce mapping of another wallet', async function () {
    const typedData = makeTypedData()
    typedData[0].message.wallet = '0x0000000000000000000000000000000000000001'
    await expectRefusal(quoteMessageRoute(typedData))
  })

  it('matches addresses whatever their case', async function () {
    const address = '0x0B0901e9CEf9eaed5753519177E3c7CfD0eF96Ef'
    const typedData = makeTypedData()
    typedData[0].message.wallet = address.toLowerCase()
    typedData[0].message.depositor = address.toLowerCase()
    const { quote } = await quoteMessageRoute(typedData, undefined, {
      fromWallet: {
        ...hyperCoreWallet,
        async getAddresses() {
          return [
            {
              addressType: 'publicAddress',
              publicAddress: address,
              nativeBalance: '0'
            }
          ]
        }
      }
    })
    assert.equal(quote.fromNativeAmount, '1500000000')
  })

  it('signs exactly one transfer', async function () {
    const [mapping, send] = makeTypedData()
    await expectRefusal(quoteMessageRoute([mapping]))
    await expectRefusal(quoteMessageRoute([mapping, send, send]))
  })

  it('refuses a transfer from another balance', async function () {
    await expectRefusal(quoteMessageRoute(makeTypedData({ sourceDex: '' })))
    await expectRefusal(
      quoteMessageRoute(makeTypedData({ fromSubAccount: WALLET_ADDRESS }))
    )
  })

  it('refuses Hyperliquid trading steps', async function () {
    const typedData = [
      ...makeTypedData(),
      {
        primaryType: 'HyperliquidTransaction:ApproveAgent',
        message: { agentAddress: '0x0000000000000000000000000000000000000001' }
      }
    ]
    const error = await quoteMessageRoute(typedData).catch(
      (error: unknown) => error
    )
    assert.equal((error as Error).name, 'SwapCurrencyError')
  })

  it('refuses message routes from other chains', async function () {
    // A transfer that passes every other check, padded like a HyperCore token:
    const route = quoteMessageRoute(
      makeTypedData({ token: `USDC:${ARBITRUM_USDC.slice(0, -8)}` }),
      undefined,
      {
        fromWallet: arbitrumWallet,
        request: { nativeAmount: '15000000', toTokenId: null }
      }
    )
    await expectRefusal(route)
  })

  // The plugin keeps these servers for a minute, so this test comes last:
  it('relays a transfer to one server only', async function () {
    const { quote, relayBodies, saved } = await quoteMessageRoute(
      makeTypedData(),
      undefined,
      {
        relay: async () => {
          throw new Error('offline')
        },
        servers: ['https://one.test', 'https://two.test']
      }
    )
    await quote.approve()
    assert.equal(relayBodies.length, 1)
    assert.equal(saved.length, 1)
  })
})

describe('lifi Solana', function () {
  it('targets an address that costs no rent', async function () {
    const SOLANA_ADDRESS = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'
    const spends: Array<Partial<EdgeSpendInfo>> = []
    const currencyInfo = {
      pluginId: 'solana',
      currencyCode: 'SOL',
      denominations: [{ name: 'SOL', multiplier: '1000000000' }]
    }
    const solanaWallet = ({
      id: 'solana-wallet',
      currencyInfo,
      currencyConfig: {
        currencyInfo,
        allTokens: { [SOLANA_USDC]: makeToken('USDC', SOLANA_USDC) }
      },
      async getAddresses() {
        return [{ addressType: 'publicAddress', publicAddress: SOLANA_ADDRESS }]
      },
      async makeSpend(spendInfo: EdgeSpendInfo) {
        const { skipChecks, spendTargets } = spendInfo
        spends.push({ skipChecks, spendTargets })
        return ({
          networkFees: [],
          networkFee: '0',
          savedAction: spendInfo.savedAction
        } as unknown) as EdgeTransaction
      }
    } as unknown) as EdgeCurrencyWallet

    const estimate = {
      fromAmount: '7000000',
      toAmount: '6900000',
      toAmountMin: '6800000',
      approvalAddress: '0x0000000000000000000000000000000000000000',
      executionDuration: 1
    }
    const plugin = makeLifiPlugin(({
      io: {
        fetchCors: async (uri: string) =>
          uri.includes('v1/quote?')
            ? {
                ok: true,
                status: 200,
                json: async () => ({
                  id: 'step-id',
                  type: 'lifi',
                  action: {
                    fromToken: { address: SOLANA_USDC, decimals: 6 },
                    toToken: {
                      address: `${HYPERCORE_USDC}00000000`,
                      decimals: 8
                    }
                  },
                  estimate,
                  includedSteps: [
                    {
                      estimate,
                      toolDetails: { name: 'Mayan (Swift)' }
                    }
                  ],
                  transactionRequest: { data: 'AQ==' }
                })
              }
            : { ok: false, status: 400, text: async () => 'test' }
      },
      initOptions: {},
      log: Object.assign(() => {}, { warn() {} })
    } as unknown) as EdgeCorePluginOptions)

    const quoteFrom = async (fromTokenId: string | null): Promise<void> => {
      await plugin.fetchSwapQuote(
        {
          fromWallet: solanaWallet,
          fromTokenId,
          toWallet: hyperCoreWallet,
          toTokenId: 'usdc',
          nativeAmount: '7000000',
          quoteFor: 'from'
        },
        undefined,
        { infoPayload: {} }
      )
    }
    await quoteFrom(SOLANA_USDC)
    await quoteFrom(null)
    assert.deepEqual(spends, [
      // The engine charges rent for a target without a token account. Ours has
      // one, but the engine only takes our own address without its checks:
      {
        skipChecks: true,
        spendTargets: [
          { nativeAmount: '7000000', publicAddress: SOLANA_ADDRESS }
        ]
      },
      // Native SOL needs no token account, so the system program stands in:
      {
        skipChecks: false,
        spendTargets: [
          {
            nativeAmount: '7000000',
            publicAddress: '11111111111111111111111111111111'
          }
        ]
      }
    ])
  })
})

describe('LI.FI transaction routes', function () {
  const requestRoute = async (
    estimate: { [key: string]: unknown },
    request: Partial<EdgeSwapRequest> = {},
    transactionRequest: { [key: string]: unknown } = {}
  ): Promise<{
    error: unknown
    priced: number
    spends: EdgeSpendInfo[]
    warnings: string[]
  }> => {
    const spends: EdgeSpendInfo[] = []
    const warnings: string[] = []
    let priced = 0
    const error = await quoteMessageRoute([], undefined, {
      fromWallet: arbitrumWallet,
      makeSpend: spendInfo => {
        ++priced
        spends.push(spendInfo)
        const { assetAction, savedAction } = spendInfo
        return { assetAction, savedAction }
      },
      request: { toWallet: hyperCoreWallet, fromTokenId: null, ...request },
      step: {
        action: {
          fromToken: { address: ARBITRUM_USDC, decimals: 6 },
          toToken: { address: `${HYPERCORE_USDC}00000000`, decimals: 8 }
        },
        estimate: {
          fromAmount: '1500000000',
          toAmount: '14992534',
          toAmountMin: '14917572',
          approvalAddress: ARBITRUM_USDC,
          executionDuration: 10,
          ...estimate
        },
        executionType: 'transaction',
        transactionRequest: {
          data: '0x00',
          to: ARBITRUM_USDC,
          // A token route sends no native value:
          value: request.fromTokenId == null ? '0x59682f00' : '0x00',
          from: WALLET_ADDRESS,
          chainId: 42161,
          gasPrice: '0x3b9aca00',
          gasLimit: '0x5208',
          ...transactionRequest
        }
      },
      warnings
    }).then(
      () => undefined,
      (error: unknown) => error
    )
    return { error, priced, spends, warnings }
  }

  it('spends the requested amount', async function () {
    const { error, priced } = await requestRoute({})
    assert.isUndefined(error)
    assert.equal(priced, 1)
  })

  it('refuses a quote for another amount', async function () {
    for (const fromAmount of ['1500000001', '1499999999']) {
      const { error, priced, warnings } = await requestRoute({ fromAmount })
      assert.equal((error as Error).name, 'SwapCurrencyError')
      assert.equal(priced, 0)
      assert.equal(warnings.length, 1)
      assert.include(warnings[0], `step-id for ${fromAmount} native units`)
    }
  })

  it('refuses a token quote without an approval address', async function () {
    const { error, warnings } = await requestRoute(
      { approvalAddress: undefined },
      { fromTokenId: 'usdc' }
    )
    assert.equal((error as Error).name, 'SwapCurrencyError')
    assert.deepEqual(warnings, ['LI.FI: no approval address in quote step-id'])
  })

  it('needs no approval address to send the native asset', async function () {
    const { error, priced } = await requestRoute({ approvalAddress: undefined })
    assert.isUndefined(error)
    assert.equal(priced, 1)
  })

  it('sends to the call target, not the approval address', async function () {
    // A HyperEVM transfer to HyperCore names two different contracts:
    const { error, spends } = await requestRoute(
      { approvalAddress: '0x6b9e773128f453f5c2c60935ee2de2cbc5390a24' },
      {},
      { data: '0x', to: '0x2222222222222222222222222222222222222222' }
    )
    assert.isUndefined(error)
    assert.deepEqual(spends[0].spendTargets, [
      {
        nativeAmount: '1500000000',
        publicAddress: '0x2222222222222222222222222222222222222222'
      }
    ])
  })

  it('refuses a call that needs another native value', async function () {
    const cases: Array<[string | null, string]> = [
      [null, '0x59682f01'],
      [null, '0'],
      ['usdc', '0x01']
    ]
    for (const [fromTokenId, value] of cases) {
      const { error, priced, warnings } = await requestRoute(
        {},
        { fromTokenId },
        { value }
      )
      assert.equal((error as Error).name, 'SwapCurrencyError')
      assert.equal(priced, 0)
      assert.deepEqual(warnings, [])
    }
    const decimal = await requestRoute({}, {}, { value: '1500000000' })
    assert.isUndefined(decimal.error)
  })

  it('approves the approval address to take a token', async function () {
    const spender = '6b9e773128f453f5c2c60935ee2de2cbc5390a24'
    const { error, spends } = await requestRoute(
      { approvalAddress: `0x${spender}` },
      { fromTokenId: 'usdc' },
      { to: '0x2222222222222222222222222222222222222222' }
    )
    assert.isUndefined(error)
    const approval = spends[0]
    assert.equal(approval.spendTargets[0].publicAddress, ARBITRUM_USDC)
    assert.include(approval.memos?.[0].value.toLowerCase(), spender)
    assert.equal(
      spends[spends.length - 1].spendTargets[0].publicAddress,
      '0x2222222222222222222222222222222222222222'
    )
  })

  it('reads hex and decimal gas values alike', async function () {
    const hex = await requestRoute({})
    const decimal = await requestRoute(
      {},
      {},
      { gasPrice: '1000000000', gasLimit: '21000' }
    )
    assert.equal(hex.spends[0].customNetworkFee?.gasLimit, '29400')
    assert.deepEqual(
      decimal.spends[0].customNetworkFee,
      hex.spends[0].customNetworkFee
    )
  })

  it('tells the native asset from a token with its ticker', async function () {
    const lookAlike = makeFakeWallet('arbitrum', 'ETH', {
      fake: makeToken('ETH', ARBITRUM_USDC)
    })
    const outOf = await fetchQuoteParams({
      fromWallet: lookAlike,
      fromTokenId: 'fake',
      toWallet: hyperCoreWallet,
      toTokenId: 'usdc',
      nativeAmount: '10000000',
      quoteFor: 'from'
    })
    assert.equal(outOf.get('fromToken'), ARBITRUM_USDC)
    const into = await fetchQuoteParams({
      fromWallet: hyperCoreWallet,
      fromTokenId: 'usdc',
      toWallet: lookAlike,
      toTokenId: 'fake',
      nativeAmount: '10000000',
      quoteFor: 'from'
    })
    assert.equal(into.get('toToken'), ARBITRUM_USDC)
  })
})

describe('LI.FI amount limits', function () {
  /** Requests 1500000000 units, and returns the error a reply leads to. */
  const requestQuote = async (
    reply: unknown
  ): Promise<Error & Partial<SwapAboveLimitError & SwapBelowLimitError>> =>
    await quoteMessageRoute([], undefined, {
      quoteReply: makeReply(404, JSON.stringify(reply))
    }).then(
      () => assert.fail('expected an error'),
      (error: Error) => error
    )

  /** The reply LI.FI gives when limits filter out every route. */
  const filteredOut = (...ranges: string[]): unknown => ({
    message: 'No available quotes for the requested transfer',
    code: 1002,
    errors: {
      filteredOut: ranges.map(range => ({
        overallPath: '1337:USDC-relaydepository-42161:USDC',
        reason: `Transferred amount ${range}`
      }))
    }
  })

  it('reports the lowest minimum in the source units', async function () {
    // The first route counts in 6 decimals, where the source has 8:
    const error = await requestQuote(
      filteredOut(
        '(15000000) out of acceptable range (min: 20000001, max: Infinity)',
        '(1500000000) out of acceptable range (min: 5000000000, max: 9000000000)'
      )
    )
    assert.equal(error.name, 'SwapBelowLimitError')
    assert.equal(error.nativeMin, '2000000100')
    assert.equal(error.direction, 'from')
  })

  it('reports the highest maximum in the source units', async function () {
    const error = await requestQuote(
      filteredOut(
        '(15000000) out of acceptable range (min: 1, max: 10000000)',
        '(1500000000) out of acceptable range (min: 1, max: 900000000)'
      )
    )
    assert.equal(error.name, 'SwapAboveLimitError')
    assert.equal(error.nativeMax, '1000000000')
    assert.equal(error.direction, 'from')
  })

  it('leaves out a maximum it cannot scale precisely', async function () {
    const error = await requestQuote(
      filteredOut('(10) out of acceptable range (min: 1, max: 5)')
    )
    assert.equal(error.name, 'SwapAboveLimitError')
    assert.equal(error.nativeMax, '')
  })

  it('leaves out a minimum it cannot scale precisely', async function () {
    const error = await requestQuote(
      filteredOut('(10) out of acceptable range (min: 2000000, max: Infinity)')
    )
    assert.equal(error.name, 'SwapBelowLimitError')
    assert.equal(error.nativeMin, '')
  })

  it('maps the tool error codes', async function () {
    const toolError = (code: string): unknown => ({
      message: 'No available quotes for the requested transfer',
      code: 1002,
      errors: { failed: [{ subpaths: { path: [{ code }] } }] }
    })
    const low = await requestQuote(toolError('AMOUNT_TOO_LOW'))
    assert.equal(low.name, 'SwapBelowLimitError')
    const high = await requestQuote(toolError('AMOUNT_TOO_HIGH'))
    assert.equal(high.name, 'SwapAboveLimitError')
  })

  it('reports a pair without a route as unsupported', async function () {
    const error = await requestQuote({
      message: 'No available quotes for the requested transfer',
      code: 1002
    })
    assert.equal(error.name, 'SwapCurrencyError')
  })

  it('keeps any other failure as a plain error', async function () {
    const error = await requestQuote({
      message: `Rate limit exceeded${'.'.repeat(300)}end`,
      code: 1005
    })
    assert.equal(error.name, 'Error')
    assert.include(error.message, '404: {"message":"Rate limit exceeded')
    assert.notInclude(error.message, 'end')
  })
})
