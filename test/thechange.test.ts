import { sub } from 'biggystring'
import { assert } from 'chai'
import { asJSON, asObject, asString } from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest,
  EdgeToken,
  EdgeTransaction
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  asTheChangeError,
  makeTheChangePlugin
} from '../src/swap/central/thechange'

const BTC_ADDRESS = 'bc1qakgewpdaa7ukm8kw3zcpc7n0jgu6hz2x2gjwxk'
const ETH_ADDRESS = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'
const XRP_ADDRESS = 'rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh'
const DEPOSIT_ADDRESS = 'deposit-address'

/** What the fake engines hold back for the network fee on a native spend. */
const NATIVE_FEE = '10000'

/** BTC->ETH range as the live pair endpoint answered it. */
const PAIR = { minimumAmount: '0.0001415', maximumAmount: '52.59' }
const MIN_NATIVE_BTC = '14150'
const MAX_NATIVE_BTC = '5259000000'

const USDT_ETH = '0xdAC17F958D2ee523a2206206994597C13D831ec7'
const USDT0_OPTIMISM = '0x01bFF41798a0BcF287b996046Ca68b395DbC1071'
const LEGACY_USDT_OPTIMISM = '94b008aa00579c1307b0ef2c499ad98a8ce58e58'
const ZKSYNC_ETH_CONTRACT = '0x000000000000000000000000000000000000800a'
const RLUSD_ISSUER = 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De'
const RLUSD_TOKEN_ID = `524C555344000000000000000000000000000000-${RLUSD_ISSUER}`

const record = (
  currency: string,
  network: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> => ({
  currency,
  name: currency,
  networkList: [
    {
      network,
      name: network,
      isDefault: true,
      sendStatus: true,
      receiveStatus: true,
      receiveDecimals: 8,
      hasTag: false,
      ...extra
    }
  ]
})

/** Enough of the live `/v2/currencies` reply to cover these cases. */
const CURRENCIES = [
  record('BTC', 'BTC'),
  record('ETH', 'ETH'),
  record('USDT', 'ETH', { contractAddress: USDT_ETH }),
  record('USDT', 'OPTIMISM', { contractAddress: USDT0_OPTIMISM }),
  record('ETH', 'ZKSYNCERA', { contractAddress: ZKSYNC_ETH_CONTRACT }),
  record('XRP', 'XRP', { hasTag: true, tagName: 'Destination Tag' }),
  record('RLUSD', 'XRP', { hasTag: true, contractAddress: RLUSD_ISSUER }),
  record('XLM', 'XLM', { hasTag: true, tagName: 'Memo' }),
  record('GRAM', 'TON', { hasTag: true, tagName: 'Memo' }),
  record('WAXP', 'WAX', { hasTag: true, contractAddress: 'eosio.token#WAX' }),
  record('A', 'EOS', { hasTag: true, contractAddress: 'core.vaulta' }),
  record('USDC', 'ROBINHOOD', { contractAddress: '0xabc' }),
  record('DOGE', 'DOGE', { sendStatus: false }),
  record('LTC', 'LTC', { receiveStatus: false }),
  record('BSV', 'BSV', { sendStatus: false, receiveStatus: false })
]

/** A BTC->ETH order reply captured from the live API (2026-12-18). */
const LIVE_ORDER = {
  id: 'jUhsLYKMBo96',
  send: 'BTC',
  receive: 'ETH',
  sendNetwork: 'BTC',
  receiveNetwork: 'ETH',
  sendAmount: 0.01,
  receiveAmount: 0.301076,
  estimatedSendAmount: 0.01,
  estimatedReceiveAmount: 0.301076,
  sendAddress: 'bc1qakgewpdaa7ukm8kw3zcpc7n0jgu6hz2x2gjwxk',
  receiveAddress: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
  status: 'AWAITING_DEPOSIT',
  networkFee: 0.000318,
  earn: 0,
  createdAt: 1797626409302,
  updatedAt: 1797626409302
}

interface Reply {
  status: number
  body: unknown
}

interface FakeApi {
  currencies?: unknown[]
  pair?: Reply
  order?: Reply
  /** Reject the call, as Android native fetch does on any 4xx. */
  rejectPath?: string
}

/** Every field the plugin sends to `/orders`. Keeps unknown keys, so a test
 * can assert that one is absent. */
const asOrderBody = asJSON(
  asObject({
    send: asString,
    sendNetwork: asString,
    receive: asString,
    receiveNetwork: asString,
    amount: asString,
    receiveAddress: asString,
    sourceAddress: asString,
    userDeviceId: asString
  }).withRest
)

interface FakeIoLog {
  uris: string[]
  orderBodies: Array<ReturnType<typeof asOrderBody>>
}

const errorBody = (statusCode: number, code: string): unknown => ({
  statusCode,
  statusMessage: code,
  data: { code }
})

const makeFakeIo = (log: FakeIoLog, api: FakeApi): unknown => ({
  random: (bytes: number) => new Uint8Array(bytes).map((_, i) => i * 17),
  fetchCors: async (uri: string, opts: { body?: string }) => {
    log.uris.push(uri)
    if (api.rejectPath != null && uri.includes(api.rejectPath)) {
      throw new Error(`Native fetch: ${uri}`)
    }

    const reply = (r: Reply): unknown => ({
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body,
      text: async () => JSON.stringify(r.body)
    })

    if (uri.endsWith('/currencies')) {
      return reply({ status: 200, body: api.currencies ?? CURRENCIES })
    }
    if (uri.includes('/exchange/pair')) {
      return reply(api.pair ?? { status: 200, body: PAIR })
    }
    log.orderBodies.push(asOrderBody(opts.body))
    return reply(
      api.order ?? {
        status: 200,
        body: { ...LIVE_ORDER, sendAddress: DEPOSIT_ADDRESS }
      }
    )
  }
})

const makeLog = (): FakeIoLog => ({ uris: [], orderBodies: [] })

const makePlugin = (log: FakeIoLog, api: FakeApi = {}): EdgeSwapPlugin =>
  makeTheChangePlugin(({
    io: makeFakeIo(log, api),
    initOptions: { apiKey: 'test-key' },
    log: { warn() {} }
  } as unknown) as EdgeCorePluginOptions)

interface FakeWalletOpts {
  pluginId: string
  currencyCode: string
  address: string
  multiplier: string
  balanceMap?: Map<string | null, string>
  spendLog?: EdgeSpendInfo[]
  /** Whether `getTokenId` builds an id from a bare contract (EVM style). */
  contractTokens?: boolean
}

const makeFakeWallet = (opts: FakeWalletOpts): EdgeCurrencyWallet => {
  const {
    address,
    balanceMap = new Map(),
    contractTokens = false,
    currencyCode,
    multiplier,
    pluginId,
    spendLog = []
  } = opts

  const currencyInfo = {
    pluginId,
    currencyCode,
    denominations: [{ name: currencyCode, multiplier }]
  }
  const token = {
    currencyCode: 'TOKEN',
    displayName: 'TOKEN',
    denominations: [{ name: 'TOKEN', multiplier: '1000000' }],
    networkLocation: {}
  }

  return ({
    id: `${pluginId}-wallet`,
    balanceMap,
    currencyInfo,
    currencyConfig: {
      currencyInfo,
      // Every token denominates in 6 decimals here, which is all these cases need.
      allTokens: new Proxy({}, { get: () => token }),
      async getTokenId(edgeToken: EdgeToken): Promise<string> {
        const contract = edgeToken.networkLocation?.contractAddress
        if (!contractTokens || typeof contract !== 'string') {
          throw new Error('Method not implemented.')
        }
        return contract.toLowerCase().replace(/^0x/, '')
      }
    },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: address }]
    },
    async getMaxSpendable(spendInfo: EdgeSpendInfo) {
      spendLog.push(spendInfo)
      const balance = balanceMap.get(spendInfo.tokenId) ?? '0'
      return spendInfo.tokenId == null ? sub(balance, NATIVE_FEE) : balance
    },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      spendLog.push(spendInfo)
      return ({
        networkFee: '0',
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId
      } as unknown) as EdgeTransaction
    }
  } as unknown) as EdgeCurrencyWallet
}

const wallets = {
  btc: (balanceMap?: Map<string | null, string>, spendLog?: EdgeSpendInfo[]) =>
    makeFakeWallet({
      pluginId: 'bitcoin',
      currencyCode: 'BTC',
      address: BTC_ADDRESS,
      multiplier: '100000000',
      balanceMap,
      spendLog
    }),
  eth: (spendLog?: EdgeSpendInfo[]) =>
    makeFakeWallet({
      pluginId: 'ethereum',
      currencyCode: 'ETH',
      address: ETH_ADDRESS,
      multiplier: '1000000000000000000',
      contractTokens: true,
      spendLog
    }),
  evm: (pluginId: string) =>
    makeFakeWallet({
      pluginId,
      currencyCode: 'ETH',
      address: ETH_ADDRESS,
      multiplier: '1000000000000000000',
      contractTokens: true
    }),
  other: (pluginId: string, currencyCode: string, spendLog?: EdgeSpendInfo[]) =>
    makeFakeWallet({
      pluginId,
      currencyCode,
      address: XRP_ADDRESS,
      multiplier: '1000000',
      spendLog
    })
}

const makeRequest = (
  nativeAmount: string,
  overrides: Partial<EdgeSwapRequest> = {}
): EdgeSwapRequest =>
  (({
    fromWallet: wallets.btc(),
    fromTokenId: null,
    toWallet: wallets.eth(),
    toTokenId: null,
    nativeAmount,
    quoteFor: 'from',
    ...overrides
  } as unknown) as EdgeSwapRequest)

interface Quote {
  fromNativeAmount: string
  toNativeAmount: string
}

const fetchQuote = async (
  plugin: EdgeSwapPlugin,
  request: EdgeSwapRequest
): Promise<Quote> =>
  ((await plugin.fetchSwapQuote(request, undefined, {
    infoPayload: {}
  })) as unknown) as Quote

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

const pairUris = (log: FakeIoLog): string[] =>
  log.uris.filter(uri => uri.includes('/exchange/pair'))

const lastSpend = (spendLog: EdgeSpendInfo[]): EdgeSpendInfo =>
  spendLog[spendLog.length - 1]

const IN_RANGE_BTC = '1000000' // 0.01 BTC

describe('thechange', function () {
  it('quotes BTC->ETH from the live order reply', async function () {
    const log = makeLog()
    const spendLog: EdgeSpendInfo[] = []
    const quote = await fetchQuote(
      makePlugin(log, { order: { status: 200, body: LIVE_ORDER } }),
      makeRequest(IN_RANGE_BTC, {
        fromWallet: wallets.btc(undefined, spendLog)
      })
    )

    assert.equal(quote.fromNativeAmount, IN_RANGE_BTC)
    assert.equal(quote.toNativeAmount, '301076000000000000')

    const [body] = log.orderBodies
    assert.deepInclude(body, {
      send: 'BTC',
      sendNetwork: 'BTC',
      receive: 'ETH',
      receiveNetwork: 'ETH',
      amount: '0.01',
      receiveAddress: ETH_ADDRESS,
      sourceAddress: BTC_ADDRESS
    })
    assert.notProperty(body, 'receiveTag')

    const spend = lastSpend(spendLog)
    assert.equal(spend.spendTargets[0].publicAddress, LIVE_ORDER.sendAddress)
    assert.deepEqual(spend.memos, [])
    const action = spend.savedAction
    if (action?.actionType !== 'swap') throw new Error('Expected a swap action')
    assert.equal(action.orderId, 'jUhsLYKMBo96')
    assert.equal(action.orderUri, 'https://thechange.inc/order/jUhsLYKMBo96')
    assert.isTrue(action.isEstimate)
    assert.notProperty(action, 'refundAddress')
  })

  it('sends a 32-hex device id and reuses it across quotes', async function () {
    const log = makeLog()
    const plugin = makePlugin(log)
    await fetchQuote(plugin, makeRequest(IN_RANGE_BTC))
    await fetchQuote(plugin, makeRequest(IN_RANGE_BTC))

    const [first, second] = log.orderBodies
    assert.match(first.userDeviceId, /^[0-9a-f]{32}$/)
    assert.equal(second.userDeviceId, first.userDeviceId)
  })

  it('reads a receive amount in exponent notation', async function () {
    const quote = await fetchQuote(
      makePlugin(makeLog(), {
        order: {
          status: 200,
          body: {
            ...LIVE_ORDER,
            sendAddress: DEPOSIT_ADDRESS,
            receiveAmount: 1.2e-7
          }
        }
      }),
      makeRequest(IN_RANGE_BTC)
    )
    assert.equal(quote.toNativeAmount, '120000000000')
  })

  it('resolves a token by its contract', async function () {
    const log = makeLog()
    await fetchQuote(
      makePlugin(log),
      makeRequest(IN_RANGE_BTC, {
        toTokenId: USDT_ETH.toLowerCase().replace(/^0x/, '')
      })
    )
    assert.deepInclude(log.orderBodies[0], {
      receive: 'USDT',
      receiveNetwork: 'ETH'
    })
  })

  it('does not bind Edge legacy Optimism USDT to The Change USDT0', async function () {
    const error = await expectError(
      fetchQuote(
        makePlugin(makeLog()),
        makeRequest(IN_RANGE_BTC, {
          toWallet: wallets.evm('optimism'),
          toTokenId: LEGACY_USDT_OPTIMISM
        })
      )
    )
    assert.equal(error.name, 'SwapCurrencyError')
  })

  it('treats zkSync ETH as the native, never as a token', async function () {
    const log = makeLog()
    await fetchQuote(
      makePlugin(log),
      makeRequest(IN_RANGE_BTC, { toWallet: wallets.evm('zksync') })
    )
    assert.deepInclude(log.orderBodies[0], {
      receive: 'ETH',
      receiveNetwork: 'ZKSYNCERA'
    })

    const error = await expectError(
      fetchQuote(
        makePlugin(makeLog()),
        makeRequest(IN_RANGE_BTC, {
          toWallet: wallets.evm('zksync'),
          toTokenId: ZKSYNC_ETH_CONTRACT.replace(/^0x/, '')
        })
      )
    )
    assert.equal(error.name, 'SwapCurrencyError')
  })

  it('sends GRAM for TON and WAXP for WAX to both endpoints', async function () {
    for (const [pluginId, currencyCode, send, sendNetwork] of [
      ['ton', 'TON', 'GRAM', 'TON'],
      ['wax', 'WAX', 'WAXP', 'WAX']
    ]) {
      const log = makeLog()
      await fetchQuote(
        makePlugin(log, {
          order: {
            status: 200,
            body: { ...LIVE_ORDER, sendAddress: DEPOSIT_ADDRESS, sendTag: '7' }
          }
        }),
        makeRequest('1000000', {
          fromWallet: wallets.other(pluginId, currencyCode)
        })
      )
      const [pairUri] = pairUris(log)
      assert.include(pairUri, `send=${send}&sendNetwork=${sendNetwork}`)
      assert.deepInclude(log.orderBodies[0], { send, sendNetwork })
    }
  })

  it('resolves RLUSD on XRP through the special case', async function () {
    const log = makeLog()
    await fetchQuote(
      makePlugin(log, {
        order: {
          status: 200,
          body: { ...LIVE_ORDER, sendAddress: DEPOSIT_ADDRESS, sendTag: '9' }
        }
      }),
      makeRequest('1000000', {
        fromWallet: wallets.other('ripple', 'XRP'),
        fromTokenId: RLUSD_TOKEN_ID
      })
    )
    assert.deepInclude(log.orderBodies[0], {
      send: 'RLUSD',
      sendNetwork: 'XRP'
    })
  })

  it('quotes into XRP without sending a receive tag', async function () {
    const log = makeLog()
    await fetchQuote(
      makePlugin(log),
      makeRequest(IN_RANGE_BTC, { toWallet: wallets.other('ripple', 'XRP') })
    )
    const [body] = log.orderBodies
    assert.deepInclude(body, {
      receive: 'XRP',
      receiveNetwork: 'XRP',
      receiveAddress: XRP_ADDRESS
    })
    assert.notProperty(body, 'receiveTag')
  })

  describe('deposit tags', function () {
    const quoteFrom = async (
      pluginId: string,
      currencyCode: string,
      sendTag: unknown,
      spendLog: EdgeSpendInfo[]
    ): Promise<Quote> =>
      await fetchQuote(
        makePlugin(makeLog(), {
          order: {
            status: 200,
            body: { ...LIVE_ORDER, sendAddress: DEPOSIT_ADDRESS, sendTag }
          }
        }),
        makeRequest('1000000', {
          fromWallet: wallets.other(pluginId, currencyCode, spendLog)
        })
      )

    it('turns an XLM string tag into a number memo', async function () {
      const spendLog: EdgeSpendInfo[] = []
      await quoteFrom('stellar', 'XLM', '11607251', spendLog)
      assert.deepEqual(lastSpend(spendLog).memos, [
        { type: 'number', value: '11607251' }
      ])
    })

    it('accepts an XRP tag as a JSON number or string', async function () {
      for (const sendTag of [501473509, '501473509']) {
        const spendLog: EdgeSpendInfo[] = []
        await quoteFrom('ripple', 'XRP', sendTag, spendLog)
        assert.deepEqual(lastSpend(spendLog).memos, [
          { type: 'number', value: '501473509' }
        ])
      }
    })

    it('refuses an XRP order that carries no tag, building no spend', async function () {
      for (const sendTag of [undefined, '']) {
        const spendLog: EdgeSpendInfo[] = []
        const error = await expectError(
          quoteFrom('ripple', 'XRP', sendTag, spendLog)
        )
        assert.equal(error.message, 'The Change returned no deposit tag')
        assert.lengthOf(spendLog, 0)
      }
    })

    it('quotes native TON with no tag, which uses a per-order address', async function () {
      const spendLog: EdgeSpendInfo[] = []
      await quoteFrom('ton', 'TON', undefined, spendLog)
      assert.deepEqual(lastSpend(spendLog).memos, [])
    })

    it('reads a blank tag on a tagless chain as no memo', async function () {
      const spendLog: EdgeSpendInfo[] = []
      await fetchQuote(
        makePlugin(makeLog(), {
          order: {
            status: 200,
            body: { ...LIVE_ORDER, sendAddress: DEPOSIT_ADDRESS, sendTag: '' }
          }
        }),
        makeRequest(IN_RANGE_BTC, {
          fromWallet: wallets.btc(undefined, spendLog)
        })
      )
      assert.deepEqual(lastSpend(spendLog).memos, [])
    })
  })

  describe('local refusals', function () {
    it('refuses EOS native with no network call', async function () {
      const log = makeLog()
      const error = await expectError(
        fetchQuote(
          makePlugin(log),
          makeRequest('1000', { fromWallet: wallets.other('eos', 'EOS') })
        )
      )
      assert.equal(error.name, 'SwapCurrencyError')
      assert.lengthOf(log.uris, 0)
    })

    it('refuses an unlisted native, a send-disabled asset and a receive-disabled asset without a pair call', async function () {
      for (const overrides of [
        { fromWallet: wallets.evm('robinhood') },
        { fromWallet: wallets.other('dogecoin', 'DOGE') },
        { toWallet: wallets.other('litecoin', 'LTC') }
      ]) {
        const log = makeLog()
        const error = await expectError(
          fetchQuote(makePlugin(log), makeRequest('1000000', overrides))
        )
        assert.equal(error.name, 'SwapCurrencyError')
        assert.lengthOf(pairUris(log), 0)
      }
    })

    it('rejects a reverse quote', async function () {
      const error = await expectError(
        fetchQuote(
          makePlugin(makeLog()),
          makeRequest(IN_RANGE_BTC, { quoteFor: 'to' })
        )
      )
      assert.equal(error.name, 'SwapCurrencyError')
    })

    it('fails as an outage when the catalog is empty', async function () {
      const error = await expectError(
        fetchQuote(
          makePlugin(makeLog(), { currencies: [] }),
          makeRequest(IN_RANGE_BTC)
        )
      )
      assert.equal(
        error.message,
        'The Change is unavailable: no supported assets'
      )
    })
  })

  describe('limits and errors', function () {
    it('rejects amounts outside the pair range before creating an order', async function () {
      const log = makeLog()
      const below = await expectError(
        fetchQuote(makePlugin(log), makeRequest('14000'))
      )
      assert.equal(below.name, 'SwapBelowLimitError')
      assert.equal(below.nativeMin, MIN_NATIVE_BTC)

      const above = await expectError(
        fetchQuote(makePlugin(log), makeRequest('6000000000'))
      )
      assert.equal(above.name, 'SwapAboveLimitError')
      assert.equal(above.nativeMax, MAX_NATIVE_BTC)
      assert.lengthOf(log.orderBodies, 0)
    })

    it('maps a pair CURRENCY_NOT_FOUND to an unsupported pair', async function () {
      const error = await expectError(
        fetchQuote(
          makePlugin(makeLog(), {
            pair: { status: 404, body: errorBody(404, 'CURRENCY_NOT_FOUND') }
          }),
          makeRequest(IN_RANGE_BTC)
        )
      )
      assert.equal(error.name, 'SwapCurrencyError')
    })

    const createError = async (
      code: string,
      nativeAmount: string
    ): Promise<QuoteError> =>
      await expectError(
        fetchQuote(
          makePlugin(makeLog(), {
            order: { status: 400, body: errorBody(400, code) }
          }),
          makeRequest(nativeAmount)
        )
      )

    it('reads a create NOT_ALLOWED_AMOUNT by the bound the amount sits near', async function () {
      const nearMax = await createError('NOT_ALLOWED_AMOUNT', '5200000000')
      assert.equal(nearMax.name, 'SwapAboveLimitError')
      // The amount already meets the fetched bound, so none is reported.
      assert.equal(nearMax.nativeMax, '')

      const nearMin = await createError('NOT_ALLOWED_AMOUNT', '14800')
      assert.equal(nearMin.name, 'SwapBelowLimitError')
      assert.equal(nearMin.nativeMin, '')

      const midRange = await createError('NOT_ALLOWED_AMOUNT', IN_RANGE_BTC)
      assert.equal(midRange.name, 'Error')
      assert.equal(midRange.message, 'The Change rejected the amount')
    })

    it('reads a create CURRENCY_NOT_FOUND as below-minimum only near the minimum', async function () {
      const nearMin = await createError('CURRENCY_NOT_FOUND', '14800')
      assert.equal(nearMin.name, 'SwapBelowLimitError')
      assert.equal(nearMin.nativeMin, '')

      const midRange = await createError('CURRENCY_NOT_FOUND', IN_RANGE_BTC)
      assert.equal(midRange.name, 'SwapCurrencyError')
    })

    it('reads an error code sent as a number or a string', function () {
      const read = (code: unknown): string | undefined =>
        asTheChangeError(
          JSON.stringify({ statusCode: 400, statusMessage: '', data: { code } })
        ).data?.code
      assert.equal(read(1234), '1234')
      assert.equal(read('NOT_ALLOWED_AMOUNT'), 'NOT_ALLOWED_AMOUNT')
    })

    it('replaces a rejected call with a message that carries no URL', async function () {
      const error = await expectError(
        fetchQuote(
          makePlugin(makeLog(), { rejectPath: '/exchange/pair' }),
          makeRequest(IN_RANGE_BTC)
        )
      )
      assert.equal(error.name, 'TheChangeUnreachableError')
      assert.notInclude(error.message, 'http')
    })
  })

  describe('max swap', function () {
    it('creates exactly one order for the spendable balance', async function () {
      const log = makeLog()
      const spendLog: EdgeSpendInfo[] = []
      const balance = '100000000' // 1 BTC
      const quote = await fetchQuote(
        makePlugin(log),
        makeRequest('0', {
          fromWallet: wallets.btc(new Map([[null, balance]]), spendLog),
          quoteFor: 'max'
        })
      )

      assert.equal(quote.fromNativeAmount, sub(balance, NATIVE_FEE))
      assert.lengthOf(log.orderBodies, 1)
      const [probe] = spendLog
      assert.isTrue(probe.skipChecks)
      assert.equal(probe.spendTargets[0].publicAddress, BTC_ADDRESS)
    })

    it('prices a balance above the maximum through getMaxSpendable instead of throwing in the probe', async function () {
      const log = makeLog()
      const spendLog: EdgeSpendInfo[] = []
      const error = await expectError(
        fetchQuote(
          makePlugin(log),
          makeRequest('0', {
            fromWallet: wallets.btc(new Map([[null, '9000000000']]), spendLog),
            quoteFor: 'max'
          })
        )
      )

      // The probe reached getMaxSpendable; only the real quote enforced the max.
      assert.lengthOf(spendLog, 1)
      assert.isTrue(spendLog[0].skipChecks)
      assert.equal(error.name, 'SwapAboveLimitError')
      assert.lengthOf(log.orderBodies, 0)
    })
  })
})
