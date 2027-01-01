import { add, div, gte, mul, round } from 'biggystring'
import { assert } from 'chai'
import {
  asMaybeSwapBelowLimitError,
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { ethers } from 'ethers'
import { afterEach, describe, it } from 'mocha'

import UNISWAP_V2_ROUTER_ABI from '../src/swap/defi/abi/UNISWAP_V2_ROUTER_ABI'
import VELODROME_V1_ROUTER_ABI from '../src/swap/defi/abi/VELODROME_V1_ROUTER_ABI'
import VELODROME_V2_ROUTER_ABI from '../src/swap/defi/abi/VELODROME_V2_ROUTER_ABI'
import WRAPPED_FTM_ABI from '../src/swap/defi/abi/WRAPPED_FTM_ABI'
import WRAPPED_OPTIMISM_ETH_ABI from '../src/swap/defi/abi/WRAPPED_OPTIMISM_ETH_ABI'
import { makeSpookySwapPlugin } from '../src/swap/defi/uni-v2-based/plugins/spookySwap'
import { makeTombSwapPlugin } from '../src/swap/defi/uni-v2-based/plugins/tombSwap'
import { makeVelodromePlugin } from '../src/swap/defi/uni-v2-based/plugins/velodrome'
import { assertApproval, decodeMemo } from './evmCalls'
import {
  replaceJsonRpc,
  RPC_OFFLINE,
  RPC_REVERT,
  RpcRoute,
  SentRpc
} from './fakeRpc'
import {
  ETH_ADDRESS,
  makeFakeToken,
  makeFakeWallet,
  PAYOUT_ADDRESS
} from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts
} from './recordedReplies'
// Recorded from Optimism's public node on 2026-12-31. The gas estimate is
// hand-written, because the node estimates only for a funded sender.
import velodromeReplies from './recordedReplies/velodrome.json'

const E18 = '1000000000000000000'
const WALLET_FEE = '4321'

const addressOf = (tokenId: string): string =>
  ethers.utils.getAddress(`0x${tokenId}`)
const toHex = (value: string): string => ethers.utils.hexValue(BigInt(value))
const addressIs = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase()

/**
 * A node cannot estimate a swap of a token whose approval it has not seen, so
 * it reverts, and the plugin has to use its own limit.
 */
const estimateGas = (
  { to, data }: { to: string; data: string },
  abi: any,
  router: string,
  gas: string
): unknown => {
  if (!addressIs(to, router)) return toHex(gas)
  const { name } = new ethers.utils.Interface(abi).parseTransaction({ data })
  return name.startsWith('swapExactTokens') ? RPC_REVERT : toHex(gas)
}

const encodeAmounts = (amounts: string[]): string =>
  ethers.utils.defaultAbiCoder.encode(['uint256[]'], [amounts])

/** The same request, paid out to the wallet that sends. */
const makeOneWalletRequest = (request: EdgeSwapRequest): EdgeSwapRequest => ({
  ...request,
  toWallet: request.fromWallet
})

const assertDeadline = (deadline: unknown, expirationDate?: Date): void => {
  const expiry = expirationDate?.valueOf() ?? 0
  assert.equal(String(deadline), String(Math.round(expiry / 1000)))
  assert.closeTo(expiry, Date.now() + 60000, 5000)
}

let restoreRpc = async (): Promise<void> => {}

const quoteWith = async (
  makePlugin: (opts: EdgeCorePluginOptions) => EdgeSwapPlugin,
  route: RpcRoute,
  request: EdgeSwapRequest,
  sent: SentRpc[] = []
): ReturnType<EdgeSwapPlugin['fetchSwapQuote']> => {
  await restoreRpc()
  restoreRpc = replaceJsonRpc(route, sent)
  const fetch = makeFakeFetch(() => undefined)
  return await makePlugin(makeFakeOpts(fetch, {})).fetchSwapQuote(
    request,
    undefined,
    { infoPayload: {} }
  )
}

// Hand-written, because Fantom's public node no longer answers. One pool pairs
// 1 FTM with 0.5 USDC, holds 1000 USDC, and takes no fee.
const FTM_USDC = '04068da6c83afcfa0e13ba15a6696662335d5b75'
const WFTM = '21be370d5312f44cb42ce377bc9b8a0cef1a4c83'
// Two more 18-decimal tokens. USDC has a pool with the first, at FTM's price,
// and nothing has one with the second:
const OTHER = '2222222222222222222222222222222222222222'
const NO_POOL = '1111111111111111111111111111111111111111'
const GAS_PRICE = '7000000000'
const USDC_RESERVE = '1000000000'

const isUsdc = (address: string): boolean =>
  addressIs(address, addressOf(FTM_USDC))

const ftmToUsdc = (wei: string): string => div(wei, '2000000000000')
const usdcToFtm = (units: string): string => mul(units, '2000000000000')

const makeFantomRoute = (router: string): RpcRoute => ({ method, params }) => {
  switch (method) {
    case 'eth_chainId':
      return '0xfa'
    case 'eth_gasPrice':
      return toHex(GAS_PRICE)
    case 'eth_estimateGas':
      return estimateGas(params[0], UNISWAP_V2_ROUTER_ABI, router, '160000')
    case 'eth_call': {
      const [{ to, data }] = params
      if (!addressIs(to, router)) return
      const { name, args } = new ethers.utils.Interface(
        UNISWAP_V2_ROUTER_ABI
      ).parseTransaction({ data })
      const [amount, path] = args
      const [from, dest] = path
      if (!isUsdc(from) && !isUsdc(dest)) return RPC_REVERT
      if ([from, dest].includes(addressOf(NO_POOL))) return RPC_REVERT
      const price = (value: string, isUsdcAmount: boolean): string =>
        isUsdcAmount ? usdcToFtm(value) : ftmToUsdc(value)
      if (name === 'getAmountsOut') {
        return encodeAmounts([
          String(amount),
          price(String(amount), isUsdc(from))
        ])
      }
      if (name === 'getAmountsIn') {
        // A pool cannot pay out more than it holds:
        if (isUsdc(dest) && gte(String(amount), USDC_RESERVE)) return RPC_REVERT
        return encodeAmounts([
          price(String(amount), isUsdc(dest)),
          String(amount)
        ])
      }
    }
  }
}

const makeFantomRequest = (spendLog: EdgeSpendInfo[]): EdgeSwapRequest => {
  const opts = {
    balances: new Map([[null, mul('10', E18)]]),
    networkFee: WALLET_FEE,
    spendLog,
    tokens: {
      [FTM_USDC]: makeFakeToken('USDC', `0x${FTM_USDC}`, '1000000'),
      [WFTM]: makeFakeToken('WFTM', `0x${WFTM}`, E18),
      [OTHER]: makeFakeToken('OTHER', `0x${OTHER}`, E18),
      [NO_POOL]: makeFakeToken('NONE', `0x${NO_POOL}`, E18)
    }
  }
  return {
    fromWallet: makeFakeWallet('fantom', 'FTM', ETH_ADDRESS, E18, opts),
    fromTokenId: null,
    // Another wallet, so a test can tell the payout address from the sender's:
    toWallet: makeFakeWallet('fantom', 'FTM', PAYOUT_ADDRESS, E18, opts),
    toTokenId: FTM_USDC,
    nativeAmount: mul('3', E18),
    quoteFor: 'from'
  }
}

/**
 * An Ethereum wallet that lists the tokens of the request's own chain, so that
 * only the chain can be what a plugin refuses.
 */
const makeOtherChain = (request: EdgeSwapRequest): EdgeCurrencyWallet =>
  makeFakeWallet('ethereum', 'ETH', ETH_ADDRESS, E18, {
    tokens: request.fromWallet.currencyConfig.allTokens
  })

const fantomSwaps = [
  {
    makePlugin: makeSpookySwapPlugin,
    pluginId: 'spookySwap',
    router: '0xF491e7B69E4244ad4002BC14e878a34207E38c29'
  },
  {
    makePlugin: makeTombSwapPlugin,
    pluginId: 'tombSwap',
    router: '0x6D0176C5ea1e44b08D3dd001b0784cE42F47a3A7'
  }
]

for (const { makePlugin, pluginId, router } of fantomSwaps) {
  describe(pluginId, function () {
    afterEach(async function () {
      await restoreRpc()
    })
    afterEach(assertNoUnexpectedRequests)

    const route = makeFantomRoute(router)
    const customNetworkFee = { gasPrice: '7.0', gasLimit: '200000' }

    it('swaps FTM for a token through the router', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const quote = await quoteWith(
        makePlugin,
        route,
        makeFantomRequest(spendLog)
      )
      assert.equal(quote.fromNativeAmount, mul('3', E18))
      assert.equal(quote.toNativeAmount, '1500000')
      assert.equal(quote.isEstimate, true)
      assert.equal(quote.networkFee.nativeAmount, WALLET_FEE)

      assert.equal(spendLog.length, 1)
      const [spend] = spendLog
      assert.isNull(spend.tokenId)
      assert.deepEqual(spend.spendTargets, [
        { nativeAmount: mul('3', E18), publicAddress: router }
      ])
      assert.equal(spend.networkFeeOption, 'custom')
      assert.deepEqual(spend.customNetworkFee, customNetworkFee)
      const { name, args } = decodeMemo(UNISWAP_V2_ROUTER_ABI, spend)
      assert.equal(name, 'swapExactETHForTokens')
      const [minimum, path, payout, deadline] = args
      // The quoted 1.5 USDC less the 5% slippage:
      assert.equal(String(minimum), '1425000')
      assert.deepEqual(path, [addressOf(WFTM), addressOf(FTM_USDC)])
      assert.equal(payout, PAYOUT_ADDRESS)
      assertDeadline(deadline, quote.expirationDate)
    })

    it('approves the exact token amount, then swaps it for FTM', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const quote = await quoteWith(makePlugin, route, {
        ...makeFantomRequest(spendLog),
        fromTokenId: FTM_USDC,
        toTokenId: null,
        nativeAmount: '2500000'
      })
      assert.equal(quote.fromNativeAmount, '2500000')
      assert.equal(quote.toNativeAmount, mul('5', E18))
      // The approval pays a fee too:
      assert.equal(quote.networkFee.nativeAmount, mul(WALLET_FEE, '2'))

      assert.equal(spendLog.length, 2)
      const [approval, swap] = spendLog
      assertApproval(approval, addressOf(FTM_USDC), router, '2500000')
      assert.deepEqual(approval.customNetworkFee, customNetworkFee)
      assert.equal(approval.tokenId, FTM_USDC)
      assert.equal(swap.tokenId, FTM_USDC)
      assert.deepEqual(swap.customNetworkFee, {
        gasPrice: '7.0',
        gasLimit: '250000'
      })
      assert.equal(swap.pendingTxs?.length, 1)
      assert.deepEqual(swap.spendTargets, [
        { nativeAmount: '2500000', publicAddress: router }
      ])
      const { name, args } = decodeMemo(UNISWAP_V2_ROUTER_ABI, swap)
      assert.equal(name, 'swapExactTokensForETH')
      const [amountIn, minimum, path, payout, deadline] = args
      assert.equal(String(amountIn), '2500000')
      assert.equal(String(minimum), '4750000000000000000')
      assert.deepEqual(path, [addressOf(FTM_USDC), addressOf(WFTM)])
      assert.equal(payout, PAYOUT_ADDRESS)
      assertDeadline(deadline, quote.expirationDate)
    })

    it('swaps a token for a token', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const quote = await quoteWith(makePlugin, route, {
        ...makeFantomRequest(spendLog),
        fromTokenId: FTM_USDC,
        toTokenId: OTHER,
        nativeAmount: '2500000'
      })
      assert.equal(quote.fromNativeAmount, '2500000')
      assert.equal(quote.toNativeAmount, mul('5', E18))
      assert.equal(quote.networkFee.nativeAmount, mul(WALLET_FEE, '2'))
      assert.equal(spendLog.length, 2)
      const [approval, swap] = spendLog
      assert.equal(approval.tokenId, FTM_USDC)
      assert.equal(swap.tokenId, FTM_USDC)
      assert.deepEqual(swap.customNetworkFee, {
        gasPrice: '7.0',
        gasLimit: '600000'
      })
      assertApproval(approval, addressOf(FTM_USDC), router, '2500000')
      assert.deepEqual(swap.spendTargets, [
        { nativeAmount: '2500000', publicAddress: router }
      ])
      const { name, args } = decodeMemo(UNISWAP_V2_ROUTER_ABI, swap)
      assert.equal(name, 'swapExactTokensForTokens')
      const [amountIn, minimum, path, payout, deadline] = args
      assert.equal(String(amountIn), '2500000')
      assert.equal(String(minimum), '4750000000000000000')
      assert.deepEqual(path, [addressOf(FTM_USDC), addressOf(OTHER)])
      assert.equal(payout, PAYOUT_ADDRESS)
      assertDeadline(deadline, quote.expirationDate)
    })

    it('spends what the router asks for a receive amount', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const quote = await quoteWith(makePlugin, route, {
        ...makeFantomRequest(spendLog),
        nativeAmount: '4000000',
        quoteFor: 'to'
      })
      assert.equal(quote.fromNativeAmount, mul('8', E18))
      assert.equal(quote.toNativeAmount, '4000000')
      assert.equal(spendLog.length, 1)
      assert.isNull(spendLog[0].tokenId)
      assert.deepEqual(spendLog[0].spendTargets, [
        { nativeAmount: mul('8', E18), publicAddress: router }
      ])
      assert.equal(
        decodeMemo(UNISWAP_V2_ROUTER_ABI, spendLog[0]).name,
        'swapExactETHForTokens'
      )
    })

    it('spends the balance less the fee for MAX, at one gas price', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const sent: SentRpc[] = []
      const quote = await quoteWith(
        makePlugin,
        route,
        {
          ...makeFantomRequest(spendLog),
          nativeAmount: '0',
          quoteFor: 'max'
        },
        sent
      )
      const amount = add(mul('10', E18), `-${WALLET_FEE}`)
      assert.equal(quote.fromNativeAmount, amount)
      assert.equal(spendLog.length, 1)
      assert.isNull(spendLog[0].tokenId)
      assert.deepEqual(spendLog[0].spendTargets, [
        { nativeAmount: amount, publicAddress: router }
      ])
      assert.equal(
        decodeMemo(UNISWAP_V2_ROUTER_ABI, spendLog[0]).name,
        'swapExactETHForTokens'
      )
      // The fee was worked out at this price, so the swap has to use it too:
      assert.equal(
        sent.filter(({ method }) => method === 'eth_gasPrice').length,
        1
      )
    })

    it('wraps FTM one for one at the token contract', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const quote = await quoteWith(makePlugin, route, {
        ...makeOneWalletRequest(makeFantomRequest(spendLog)),
        toTokenId: WFTM
      })
      assert.equal(quote.toNativeAmount, quote.fromNativeAmount)
      assert.equal(spendLog.length, 1)
      assert.deepEqual(spendLog[0].spendTargets, [
        { nativeAmount: mul('3', E18), publicAddress: addressOf(WFTM) }
      ])
      assert.equal(decodeMemo(WRAPPED_FTM_ABI, spendLog[0]).name, 'deposit')
    })

    it('unwraps WFTM one for one, with no approval', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const quote = await quoteWith(makePlugin, route, {
        ...makeOneWalletRequest(makeFantomRequest(spendLog)),
        fromTokenId: WFTM,
        toTokenId: null
      })
      assert.equal(quote.toNativeAmount, quote.fromNativeAmount)
      assert.equal(spendLog.length, 1)
      assert.equal(spendLog[0].tokenId, WFTM)
      assert.deepEqual(spendLog[0].spendTargets, [
        { nativeAmount: mul('3', E18), publicAddress: addressOf(WFTM) }
      ])
      const { name, args } = decodeMemo(WRAPPED_FTM_ABI, spendLog[0])
      assert.equal(name, 'withdraw')
      assert.deepEqual(args.map(String), [mul('3', E18)])
    })

    // Skipped until this is fixed:
    // https://github.com/EdgeApp/edge-exchange-plugins/issues/552
    it.skip('refuses to wrap or unwrap into another wallet', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const request = makeFantomRequest(spendLog)
      for (const wrap of [
        { ...request, toTokenId: WFTM },
        { ...request, fromTokenId: WFTM, toTokenId: null }
      ]) {
        await getQuoteError(quoteWith(makePlugin, route, wrap))
      }
      assert.deepEqual(spendLog, [])
    })

    it('reports an amount too small to trade as below the limit', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const error = await getQuoteError(
        quoteWith(makePlugin, route, {
          ...makeFantomRequest(spendLog),
          nativeAmount: '1000'
        })
      )
      assert.equal(asMaybeSwapBelowLimitError(error)?.direction, 'from')
      assert.deepEqual(spendLog, [])
    })

    // Skipped until this is fixed:
    // https://github.com/EdgeApp/edge-exchange-plugins/issues/545
    it.skip('does not report a receive amount above the pool as too small', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const error = await getQuoteError(
        quoteWith(makePlugin, route, {
          ...makeFantomRequest(spendLog),
          nativeAmount: '2000000000',
          quoteFor: 'to'
        })
      )
      assert.isUndefined(asMaybeSwapBelowLimitError(error), error.name)
      assert.deepEqual(spendLog, [])
    })

    it('refuses a pair with no pool, and another chain', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const request = makeFantomRequest(spendLog)
      for (const bad of [
        { ...request, toTokenId: NO_POOL },
        { ...request, fromWallet: makeOtherChain(request) },
        { ...request, toWallet: makeOtherChain(request) }
      ]) {
        const error = await getQuoteError(quoteWith(makePlugin, route, bad))
        assert.equal(error.name, 'SwapCurrencyError')
      }
      assert.deepEqual(spendLog, [])
    })

    it('makes no spend when the node cannot price the swap', async function () {
      const spendLog: EdgeSpendInfo[] = []
      const error = await getQuoteError(
        quoteWith(
          makePlugin,
          // Only the prices fail, so the rest of a quote could still be made:
          request =>
            request.method === 'eth_call' ? RPC_OFFLINE : route(request),
          makeFantomRequest(spendLog)
        )
      )
      // The wrong error for an outage, which the skipped test below covers:
      assert.equal(error.name, 'SwapCurrencyError')
      assert.deepEqual(spendLog, [])
    })

    // Skipped until this is fixed:
    // https://github.com/EdgeApp/edge-exchange-plugins/issues/553
    it.skip('does not report a node that is down as an unsupported pair', async function () {
      const error = await getQuoteError(
        quoteWith(makePlugin, () => RPC_OFFLINE, makeFantomRequest([]))
      )
      assert.notEqual(error.name, 'SwapCurrencyError')
    })
  })
}

const WETH = '4200000000000000000000000000000000000006'
const OP = '4200000000000000000000000000000000000042'
const OP_USDCE = '7f5c764cbc14f9669b88837ca1490cca17c31607'
const OP_USDC = '0b2c639c533813f4aa9d7837caf62653d097ff85'
const VELODROME_V1_ROUTER = '0x9c12939390052919aF3155f41Bf4160Fd3666A6f'
const VELODROME_V2_ROUTER = '0xa062aE8A9c5e11aaA026fc2670B0D65cCc8B2858'
const VELODROME_V2_FACTORY = '0xF1046053aa5682b4F9a81b5481394DA16BE5FF5a'

interface PoolReplies {
  amountIn: string
  v1Stable: string
  v1Volatile: string
  v2Stable: string
  v2Volatile: string
}

/**
 * Answers with the recorded amounts of the pools, by pair and amount. With
 * `isAnyAmount`, a pair's first recorded prices stand for every amount.
 */
const makeVelodromeRoute = (isAnyAmount: boolean = false): RpcRoute => ({
  method,
  params
}) => {
  if (method === 'eth_chainId') return '0xa'
  if (method === 'eth_gasPrice') return velodromeReplies.gasPrice
  if (method === 'eth_estimateGas') {
    const isV2 = addressIs(params[0].to, VELODROME_V2_ROUTER)
    return estimateGas(
      params[0],
      isV2 ? VELODROME_V2_ROUTER_ABI : VELODROME_V1_ROUTER_ABI,
      isV2 ? VELODROME_V2_ROUTER : VELODROME_V1_ROUTER,
      '240000'
    )
  }
  if (method !== 'eth_call') return
  const [{ to, data }] = params
  const isV2 = addressIs(to, VELODROME_V2_ROUTER)
  if (!isV2 && !addressIs(to, VELODROME_V1_ROUTER)) return
  const { args } = new ethers.utils.Interface(
    isV2 ? VELODROME_V2_ROUTER_ABI : VELODROME_V1_ROUTER_ABI
  ).parseTransaction({ data })
  const [amount, [hop]] = args
  const [from, dest, isStable, factory] = hop
  if (isV2 && factory !== VELODROME_V2_FACTORY) return
  const pairs: { [pair: string]: PoolReplies[] } = {
    [`${addressOf(WETH)} ${addressOf(OP)}`]: [velodromeReplies.ethToOp],
    [`${addressOf(OP)} ${addressOf(WETH)}`]: [velodromeReplies.opToEth],
    [`${addressOf(OP)} ${addressOf(OP_USDCE)}`]: [velodromeReplies.opToUsdce],
    // The plugin asks again with one whole coin when a pool answers zero:
    [`${addressOf(WETH)} ${addressOf(OP_USDC)}`]: [
      velodromeReplies.ethToUsdc,
      velodromeReplies.oneEthToUsdc
    ]
  }
  const replies = pairs[`${String(from)} ${String(dest)}`]?.find(
    ({ amountIn }) => isAnyAmount || amountIn === String(amount)
  )
  if (replies == null) return
  const version = isV2 ? 'v2' : 'v1'
  const pool = `${version}${
    isStable === true ? 'Stable' : 'Volatile'
  }` as keyof PoolReplies
  return encodeAmounts([String(amount), replies[pool]])
}

const velodromeRoute = makeVelodromeRoute()

const makeOptimismRequest = (spendLog: EdgeSpendInfo[]): EdgeSwapRequest => {
  const opts = {
    balances: new Map([[null, mul('2', E18)]]),
    networkFee: WALLET_FEE,
    spendLog,
    tokens: {
      [WETH]: makeFakeToken('WETH', addressOf(WETH), E18),
      [OP_USDCE]: makeFakeToken('USDC.e', addressOf(OP_USDCE), '1000000'),
      [OP]: makeFakeToken('OP', addressOf(OP), E18),
      [OP_USDC]: makeFakeToken('USDC', addressOf(OP_USDC), '1000000')
    }
  }
  return {
    fromWallet: makeFakeWallet('optimism', 'ETH', ETH_ADDRESS, E18, opts),
    fromTokenId: null,
    toWallet: makeFakeWallet('optimism', 'ETH', PAYOUT_ADDRESS, E18, opts),
    toTokenId: OP,
    nativeAmount: velodromeReplies.ethToOp.amountIn,
    quoteFor: 'from'
  }
}

describe('velodrome', function () {
  afterEach(async function () {
    await restoreRpc()
  })
  afterEach(assertNoUnexpectedRequests)

  it('swaps ETH through the best of the four pools', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await quoteWith(
      makeVelodromePlugin,
      velodromeRoute,
      makeOptimismRequest(spendLog)
    )
    const { amountIn, v2Volatile } = velodromeReplies.ethToOp
    assert.equal(quote.fromNativeAmount, amountIn)
    assert.equal(quote.toNativeAmount, v2Volatile)
    assert.equal(quote.networkFee.nativeAmount, WALLET_FEE)

    assert.equal(spendLog.length, 1)
    const [spend] = spendLog
    assert.isNull(spend.tokenId)
    assert.deepEqual(spend.spendTargets, [
      { nativeAmount: amountIn, publicAddress: VELODROME_V2_ROUTER }
    ])
    assert.deepEqual(spend.customNetworkFee, {
      gasPrice: '0.001005258',
      gasLimit: '300000'
    })
    const { name, args } = decodeMemo(VELODROME_V2_ROUTER_ABI, spend)
    assert.equal(name, 'swapExactETHForTokens')
    const [minimum, [hop], payout, deadline] = args
    assert.equal(String(minimum), round(mul(v2Volatile, '0.95'), 0))
    assert.deepEqual(
      [...hop],
      [addressOf(WETH), addressOf(OP), false, VELODROME_V2_FACTORY]
    )
    assert.equal(payout, PAYOUT_ADDRESS)
    assertDeadline(deadline, quote.expirationDate)
  })

  it('approves the router it swaps the token through', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const { amountIn, v1Volatile } = velodromeReplies.opToEth
    const quote = await quoteWith(makeVelodromePlugin, velodromeRoute, {
      ...makeOptimismRequest(spendLog),
      fromTokenId: OP,
      toTokenId: null,
      nativeAmount: amountIn
    })
    assert.equal(quote.toNativeAmount, v1Volatile)
    assert.equal(quote.networkFee.nativeAmount, mul(WALLET_FEE, '2'))

    assert.equal(spendLog.length, 2)
    const [approval, swap] = spendLog
    assertApproval(approval, addressOf(OP), VELODROME_V1_ROUTER, amountIn)
    assert.equal(approval.tokenId, OP)
    assert.equal(swap.tokenId, OP)
    assert.deepEqual(swap.customNetworkFee, {
      gasPrice: '0.001005258',
      gasLimit: '250000'
    })
    assert.deepEqual(swap.spendTargets, [
      { nativeAmount: amountIn, publicAddress: VELODROME_V1_ROUTER }
    ])
    const { name, args } = decodeMemo(VELODROME_V1_ROUTER_ABI, swap)
    assert.equal(name, 'swapExactTokensForETH')
    const [spent, minimum, [hop], payout] = args
    assert.equal(String(spent), amountIn)
    assert.equal(String(minimum), round(mul(v1Volatile, '0.95'), 0))
    assert.deepEqual([...hop], [addressOf(OP), addressOf(WETH), false])
    assert.equal(payout, PAYOUT_ADDRESS)
  })

  it('swaps a token for a token', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const { amountIn, v1Volatile } = velodromeReplies.opToUsdce
    const quote = await quoteWith(makeVelodromePlugin, velodromeRoute, {
      ...makeOptimismRequest(spendLog),
      fromTokenId: OP,
      toTokenId: OP_USDCE,
      nativeAmount: amountIn
    })
    assert.equal(quote.fromNativeAmount, amountIn)
    assert.equal(quote.toNativeAmount, v1Volatile)
    assert.equal(quote.networkFee.nativeAmount, mul(WALLET_FEE, '2'))
    assert.equal(spendLog.length, 2)
    const [approval, swap] = spendLog
    assertApproval(approval, addressOf(OP), VELODROME_V1_ROUTER, amountIn)
    assert.equal(approval.tokenId, OP)
    assert.equal(swap.tokenId, OP)
    assert.deepEqual(swap.customNetworkFee, {
      gasPrice: '0.001005258',
      gasLimit: '600000'
    })
    assert.deepEqual(swap.spendTargets, [
      { nativeAmount: amountIn, publicAddress: VELODROME_V1_ROUTER }
    ])
    const { name, args } = decodeMemo(VELODROME_V1_ROUTER_ABI, swap)
    assert.equal(name, 'swapExactTokensForTokens')
    const [spent, minimum, [hop], payout] = args
    assert.equal(String(spent), amountIn)
    assert.equal(String(minimum), round(mul(v1Volatile, '0.95'), 0))
    assert.deepEqual([...hop], [addressOf(OP), addressOf(OP_USDCE), false])
    assert.equal(payout, PAYOUT_ADDRESS)
  })

  it('spends the balance less the fee for MAX', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const sent: SentRpc[] = []
    const quote = await quoteWith(
      makeVelodromePlugin,
      makeVelodromeRoute(true),
      {
        ...makeOptimismRequest(spendLog),
        nativeAmount: '0',
        quoteFor: 'max'
      },
      sent
    )
    const amount = add(mul('2', E18), `-${WALLET_FEE}`)
    assert.equal(quote.fromNativeAmount, amount)
    assert.equal(spendLog.length, 1)
    assert.isNull(spendLog[0].tokenId)
    assert.deepEqual(spendLog[0].spendTargets, [
      { nativeAmount: amount, publicAddress: VELODROME_V2_ROUTER }
    ])
    assert.equal(
      decodeMemo(VELODROME_V2_ROUTER_ABI, spendLog[0]).name,
      'swapExactETHForTokens'
    )
    // The fee was worked out at this price, so the swap has to use it too:
    assert.equal(
      sent.filter(({ method }) => method === 'eth_gasPrice').length,
      1
    )
  })

  it('wraps and unwraps ETH one for one at the token contract', async function () {
    const amount = mul('1', E18)
    for (const { fromTokenId, toTokenId, call, callArgs } of [
      { fromTokenId: null, toTokenId: WETH, call: 'deposit', callArgs: [] },
      {
        fromTokenId: WETH,
        toTokenId: null,
        call: 'withdraw',
        callArgs: [amount]
      }
    ]) {
      const spendLog: EdgeSpendInfo[] = []
      const quote = await quoteWith(makeVelodromePlugin, velodromeRoute, {
        ...makeOneWalletRequest(makeOptimismRequest(spendLog)),
        fromTokenId,
        toTokenId,
        nativeAmount: amount
      })
      assert.equal(quote.fromNativeAmount, amount)
      assert.equal(quote.toNativeAmount, amount)
      assert.equal(spendLog.length, 1)
      assert.equal(spendLog[0].tokenId, fromTokenId)
      assert.deepEqual(spendLog[0].spendTargets, [
        { nativeAmount: amount, publicAddress: addressOf(WETH) }
      ])
      const { name, args } = decodeMemo(WRAPPED_OPTIMISM_ETH_ABI, spendLog[0])
      assert.equal(name, call)
      assert.deepEqual(args.map(String), callArgs)
    }
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/544
  it.skip('quotes a pair that has only some of the four pools', async function () {
    const quote = await quoteWith(makeVelodromePlugin, velodromeRoute, {
      ...makeOptimismRequest([]),
      toTokenId: OP_USDC
    })
    assert.equal(quote.toNativeAmount, velodromeReplies.ethToUsdc.v2Volatile)
  })

  it('refuses a receive amount and another chain', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const request = makeOptimismRequest(spendLog)
    const sent: SentRpc[] = []
    for (const bad of [
      { ...request, quoteFor: 'to' as const },
      { ...request, fromWallet: makeOtherChain(request) },
      { ...request, toWallet: makeOtherChain(request) }
    ]) {
      const error = await getQuoteError(
        quoteWith(makeVelodromePlugin, velodromeRoute, bad, sent)
      )
      assert.equal(error.name, 'SwapCurrencyError')
    }
    assert.deepEqual(sent, [])
    assert.deepEqual(spendLog, [])
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/552
  it.skip('refuses to wrap or unwrap into another wallet', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const request = makeOptimismRequest(spendLog)
    for (const wrap of [
      { ...request, toTokenId: WETH },
      { ...request, fromTokenId: WETH, toTokenId: null }
    ]) {
      await getQuoteError(quoteWith(makeVelodromePlugin, velodromeRoute, wrap))
    }
    assert.deepEqual(spendLog, [])
  })

  // Skipped until this is fixed:
  // https://github.com/EdgeApp/edge-exchange-plugins/issues/553
  it.skip('does not report a node that is down as an unsupported pair', async function () {
    const error = await getQuoteError(
      quoteWith(makeVelodromePlugin, () => RPC_OFFLINE, makeOptimismRequest([]))
    )
    assert.notEqual(error.name, 'SwapCurrencyError')
  })
})
