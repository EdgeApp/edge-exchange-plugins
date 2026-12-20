/**
 * Live contract tests for the MoonPay Trade API (api-v2.swaps.xyz).
 *
 * Env: MPTRADE_API_KEY. Every case skips with a printed reason when it is
 * unset. Read-only: these run the real plugin, which calls `getPaths` and
 * `getAction` for quotes. Wallets are fakes that never sign, and no quote is
 * approved, so nothing is broadcast or registered. The gas limit case also
 * calls `eth_estimateGas` on a public Ethereum node.
 *
 * Odd-input catalog entries pinned:
 * - MoonPay Trade "getPaths publishes a maximum below what getAction quotes":
 *   an amount above it still gets a standard quote.
 * - MoonPay Trade "limit errors name whole tokens, not base units": the
 *   minimum the plugin reports is the one in the live reply, scaled.
 * - MoonPay Trade "getAction: no gas for a swap behind an approval": the
 *   limit the plugin sets covers what the live router call needs.
 * Generic: match on error codes, not on sentences.
 */
import { add, ceil, div, floor, lt, mul } from 'biggystring'
import { assert } from 'chai'
import { asMaybe, asNumber, asObject, asString } from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeTransaction,
  SwapBelowLimitError
} from 'edge-core-js/types'
import { ethers } from 'ethers'
import { describe, it } from 'mocha'

import { makeMpTradePlugin } from '../src/swap/central/mptrade'
import { makeMpTradeDefiPlugin } from '../src/swap/defi/mptradeDefi'

const apiKey = process.env.MPTRADE_API_KEY

const ETH_ADDRESS = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'
const XMR_ADDRESS =
  '44AFFq5kSiGBoZ4NMDwYtN18obc8AemS33DBLWs3H7otXft3XjrpDtQGv7SqSsaBYBb98uNbr2VBBEt7f2wfn3RVGQBEP3A'
const BTC_ADDRESS = '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo'
const SOL_ADDRESS = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'
const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

const ETHEREUM_RPC = 'https://ethereum-rpc.publicnode.com'
const ETHEREUM_USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const ETHEREUM_USDC_ID = ETHEREUM_USDC.toLowerCase().replace('0x', '')
/** Storage slots of the `balances` and `allowances` mappings in USDC. */
const USDC_BALANCES_SLOT = 9
const USDC_ALLOWANCES_SLOT = 10

const WEI_PER_TOKEN = '1000000000000000000'

/** Base units of an amount with 18 decimals, rounded down to a whole unit. */
const toWei = (amount: string): string => floor(mul(amount, WEI_PER_TOKEN), 0)

const makeWallet = (
  pluginId: string,
  currencyCode: string,
  address: string,
  evmChainId?: number,
  spends: EdgeSpendInfo[] = []
): EdgeCurrencyWallet => {
  const currencyInfo = { pluginId, currencyCode, evmChainId, denominations: [] }
  const allTokens = {
    [SOLANA_USDC]: {
      currencyCode: 'USDC',
      denominations: [{ name: 'USDC', multiplier: '1000000' }],
      networkLocation: { contractAddress: SOLANA_USDC }
    },
    [ETHEREUM_USDC_ID]: {
      currencyCode: 'USDC',
      denominations: [{ name: 'USDC', multiplier: '1000000' }],
      networkLocation: { contractAddress: ETHEREUM_USDC }
    }
  }
  return ({
    id: `${pluginId}-wallet`,
    balanceMap: new Map(),
    currencyInfo,
    currencyConfig: { currencyInfo, allTokens },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress: address }]
    },
    async makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
      spends.push(spendInfo)
      return ({
        networkFee: '0',
        savedAction: spendInfo.savedAction,
        assetAction: spendInfo.assetAction,
        tokenId: spendInfo.tokenId
      } as unknown) as EdgeTransaction
    }
  } as unknown) as EdgeCurrencyWallet
}

const ethWallet = makeWallet('ethereum', 'ETH', ETH_ADDRESS, 1)
const xmrWallet = makeWallet('monero', 'XMR', XMR_ADDRESS)
const solWallet = makeWallet('solana', 'SOL', SOL_ADDRESS)

/** One `getAction` request the plugin sent, with the reply it got. */
interface ActionCall {
  flow: string | null
  body: unknown
}

/** Serve a live `getPaths` reply as a route that publishes no limits. */
const dropLimits = async (response: Response): Promise<unknown> => {
  const body = await response.json()
  delete body.srcToken.minAmount
  delete body.srcToken.maxAmount
  for (const path of body.paths) delete path.amountLimits
  return { ok: response.ok, status: response.status, json: async () => body }
}

const makePlugin = (
  factory: (opts: EdgeCorePluginOptions) => EdgeSwapPlugin,
  calls: ActionCall[],
  opts: { hideLimits?: boolean } = {}
): EdgeSwapPlugin =>
  factory(({
    io: {
      async fetchCors(uri: string, init: RequestInit) {
        const response = await fetch(uri, init)
        const url = new URL(uri)
        if (opts.hideLimits === true && url.pathname.endsWith('/getPaths')) {
          return await dropLimits(response)
        }
        if (url.pathname.endsWith('/getAction')) {
          calls.push({
            flow: url.searchParams.get('flow'),
            body: await response.clone().json()
          })
        }
        return response
      }
    },
    initOptions: { apiKey },
    log: { warn() {} }
  } as unknown) as EdgeCorePluginOptions)

const ethToXmr = (
  nativeAmount: string,
  toWallet: EdgeCurrencyWallet = xmrWallet
): EdgeSwapRequest => ({
  fromWallet: ethWallet,
  fromTokenId: null,
  toWallet,
  toTokenId: null,
  nativeAmount,
  quoteFor: 'from'
})

const fetchQuote = async (
  plugin: EdgeSwapPlugin,
  request: EdgeSwapRequest
): Promise<EdgeSwapQuote> =>
  await plugin.fetchSwapQuote(request, undefined, { infoPayload: {} })

const fetchError = async (
  plugin: EdgeSwapPlugin,
  request: EdgeSwapRequest
): Promise<unknown> =>
  await fetchQuote(plugin, request).then(
    () => assert.fail('expected the quote to fail'),
    (error: unknown) => error
  )

/** Read the raw reply here, independently of the plugin's own cleaners. */
const asLiveError = asObject({
  error: asObject({
    code: asString,
    details: asMaybe(asObject({ minAmount: asMaybe(asNumber) }))
  })
})
const asLiveAmounts = asObject({
  amountOut: asObject({ amount: asString }),
  amountOutMin: asObject({ amount: asString })
})

const getFlows = (calls: ActionCall[]): Array<string | null> =>
  calls.map(call => call.flow)

/** The minimum a rejection names, in whole tokens. */
const getMinimum = (call: ActionCall): string => {
  const { code, details } = asLiveError(call.body).error
  assert.equal(code, 'AMOUNT_TOO_LOW')
  const minimum = details?.minAmount
  if (minimum == null) throw new Error('the rejection names no minimum')
  return String(minimum)
}

/**
 * Ask for far too little, which makes each flow name its own minimum. The
 * plugin refuses such an amount against the minimum `getPaths` publishes.
 * Hiding that limit lets the request reach `getAction`.
 */
const fetchMinimums = async (): Promise<{
  error: unknown
  fixed: string
  standard: string
}> => {
  const calls: ActionCall[] = []
  const error = await fetchError(
    makePlugin(makeMpTradePlugin, calls, { hideLimits: true }),
    ethToXmr(toWei('0.0001'))
  )
  assert.deepEqual(getFlows(calls), ['fixed-rate', 'standard'])
  return { error, fixed: getMinimum(calls[0]), standard: getMinimum(calls[1]) }
}

/** The quote is an estimate taken from the standard reply, after a refusal. */
const assertFallback = (
  quote: EdgeSwapQuote,
  calls: ActionCall[],
  fixedCode: string
): void => {
  assert.deepEqual(getFlows(calls), ['fixed-rate', 'standard'])
  assert.equal(asLiveError(calls[0].body).error.code, fixedCode)
  const { amountOut, amountOutMin } = asLiveAmounts(calls[1].body)
  assert.equal(quote.isEstimate, true)
  assert.equal(quote.toNativeAmount, amountOut.amount)
  assert.equal(quote.minReceiveAmount, amountOutMin.amount)
}

/** The quote is fixed at the guaranteed amount, from a single request. */
const assertFixed = (quote: EdgeSwapQuote, calls: ActionCall[]): void => {
  assert.deepEqual(getFlows(calls), ['fixed-rate'])
  const { amountOutMin } = asLiveAmounts(calls[0].body)
  assert.equal(quote.isEstimate, false)
  assert.equal(quote.toNativeAmount, amountOutMin.amount)
  assert.equal(quote.minReceiveAmount, undefined)
}

const asGasReply = asObject({ result: asString })

/**
 * The gas a USDC router call needs once its approval is mined: the node
 * estimates it with the balance and allowance already in place.
 */
const estimateApprovedGas = async (
  router: string,
  data: string
): Promise<string> => {
  const { defaultAbiCoder, hexValue, keccak256 } = ethers.utils
  const slotOf = (key: string, slot: string | number): string =>
    keccak256(
      defaultAbiCoder.encode(
        ['address', typeof slot === 'number' ? 'uint256' : 'bytes32'],
        [key, slot]
      )
    )
  const plenty = '0x' + '0'.repeat(48) + 'f'.repeat(16)
  const stateDiff = {
    [slotOf(ETH_ADDRESS, USDC_BALANCES_SLOT)]: plenty,
    [slotOf(router, slotOf(ETH_ADDRESS, USDC_ALLOWANCES_SLOT))]: plenty
  }
  const response = await fetch(ETHEREUM_RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_estimateGas',
      params: [
        { from: ETH_ADDRESS, to: router, data, value: hexValue(0) },
        'latest',
        { [ETHEREUM_USDC]: { stateDiff } }
      ]
    })
  })
  return BigInt(asGasReply(await response.json()).result).toString()
}

describe('mptrade nettest', function () {
  this.timeout(30000)

  beforeEach(function () {
    if (apiKey == null || apiKey === '') {
      console.log('    skipped: MPTRADE_API_KEY is unset')
      this.skip()
    }
  })

  it('quotes ETH to XMR at a normal amount as fixed', async function () {
    const calls: ActionCall[] = []
    const plugin = makePlugin(makeMpTradePlugin, calls)
    assertFixed(await fetchQuote(plugin, ethToXmr(toWei('0.1'))), calls)
  })

  it('quotes ETH to XMR above the fixed maximum as an estimate', async function () {
    const calls: ActionCall[] = []
    const plugin = makePlugin(makeMpTradePlugin, calls)
    const quote = await fetchQuote(plugin, ethToXmr(toWei('100')))
    assertFallback(quote, calls, 'AMOUNT_TOO_HIGH')
    // Not clamped to the maximum `getPaths` publishes.
    assert.equal(quote.fromNativeAmount, toWei('100'))
  })

  it('quotes ETH to XMR between the standard and fixed minimums as an estimate', async function () {
    const { fixed, standard } = await fetchMinimums()
    assert.isTrue(lt(standard, fixed))

    const calls: ActionCall[] = []
    const plugin = makePlugin(makeMpTradePlugin, calls)
    const quote = await fetchQuote(
      plugin,
      ethToXmr(toWei(div(add(fixed, standard), '2', 18)))
    )
    assertFallback(quote, calls, 'AMOUNT_TOO_LOW')
  })

  it('quotes Polygon to BTC, which has no fixed route, as an estimate', async function () {
    const calls: ActionCall[] = []
    const plugin = makePlugin(makeMpTradePlugin, calls)
    const quote = await fetchQuote(plugin, {
      fromWallet: makeWallet('polygon', 'POL', ETH_ADDRESS, 137),
      fromTokenId: null,
      toWallet: makeWallet('bitcoin', 'BTC', BTC_ADDRESS),
      toTokenId: null,
      nativeAmount: toWei('1000'),
      quoteFor: 'from'
    })
    assertFallback(quote, calls, 'NO_AVAILABLE_ROUTE')
  })

  it('reports the standard minimum in base units when both flows reject', async function () {
    const { error, standard } = await fetchMinimums()
    assert.equal((error as Error).name, 'SwapBelowLimitError')
    const { nativeMin } = error as SwapBelowLimitError
    assert.equal(nativeMin, ceil(mul(standard, WEI_PER_TOKEN), 0))
  })

  it('rejects an unpayable recipient without a second request', async function () {
    const calls: ActionCall[] = []
    const error = await fetchError(
      makePlugin(makeMpTradePlugin, calls),
      ethToXmr(toWei('0.1'), makeWallet('monero', 'XMR', 'not-an-address'))
    )
    assert.equal((error as Error).name, 'SwapCurrencyError')
    assert.deepEqual(getFlows(calls), ['fixed-rate'])
    assert.equal(
      asLiveError(calls[0].body).error.code,
      'INVALID_ADDRESS_FORMAT'
    )
  })

  it('sets a gas limit that covers a USDC swap behind an approval', async function () {
    const spends: EdgeSpendInfo[] = []
    const calls: ActionCall[] = []
    await fetchQuote(makePlugin(makeMpTradePlugin, calls), {
      fromWallet: makeWallet('ethereum', 'ETH', ETH_ADDRESS, 1, spends),
      fromTokenId: ETHEREUM_USDC_ID,
      toWallet: ethWallet,
      toTokenId: null,
      nativeAmount: '50000000',
      quoteFor: 'from'
    })

    const swap = spends.find(
      spend => spend.assetAction?.assetActionType === 'swap'
    )
    assert.equal(swap?.networkFeeOption, 'custom')
    const gasLimit = String(swap?.customNetworkFee?.gasLimit)
    const router = String(swap?.spendTargets[0].publicAddress)
    const data = `0x${String(swap?.memos?.[0].value)}`

    // The reply itself names no gas, which is why the plugin has to:
    const reply = calls[calls.length - 1].body as { tx: object }
    assert.notProperty(reply.tx, 'gas')
    assert.notProperty(reply.tx, 'gasLimit')

    const needed = await estimateApprovedGas(router, data)
    console.log(`    gas limit ${gasLimit}, router call needs ${needed}`)
    assert.isTrue(lt(needed, gasLimit))
    // More than the engine's 300000 fallback, which is what used to fail:
    assert.isTrue(lt('300000', needed))
  })

  it('quotes SOL to USDC as fixed through the DEX registration', async function () {
    const calls: ActionCall[] = []
    const plugin = makePlugin(makeMpTradeDefiPlugin, calls)
    const quote = await fetchQuote(plugin, {
      fromWallet: solWallet,
      fromTokenId: null,
      toWallet: solWallet,
      toTokenId: SOLANA_USDC,
      nativeAmount: '100000000',
      quoteFor: 'from'
    })
    assert.equal(quote.pluginId, 'mptradedefi')
    assertFixed(quote, calls)
  })
})
