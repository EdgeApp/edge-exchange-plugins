/**
 * Live contract tests for the swap providers that reach Hyperliquid. They ask
 * for quotes, listings and statuses, and never create an order or send funds.
 * The one relay request carries no signature, so it cannot move anything.
 *
 * Services: LI.FI (`li.quest`), MoonPay Trade, SideShift, ChangeNOW, Exolix,
 *   Swapter
 * Env vars: MPTRADE_API_KEY (its cases are skipped without it)
 * Catalog: "LI.FI lists HyperCore's perp and spot USDC on one chain", "LI.FI
 *   names a separate call target and decimal gas out of HyperEVM"
 */
import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapQuote,
  EdgeTransaction,
  SwapBelowLimitError
} from 'edge-core-js/types'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { changenow } from '../src/mappings/changenow'
import { exolix } from '../src/mappings/exolix'
import { sideshift } from '../src/mappings/sideshift'
import { asRateResponse } from '../src/swap/central/exolix'
import { makeMpTradePlugin } from '../src/swap/central/mptrade'
import { makeLifiPlugin } from '../src/swap/defi/lifi'

/** A public address that holds spot USDC. Nothing here can spend from it. */
const ADDRESS = '0x0b0901e9cef9eaed5753519177e3c7cfd0ef96ef'
/** LI.FI only quotes a HyperEVM sender that holds the HYPE, as this one does. */
const BURN_ADDRESS = '0x000000000000000000000000000000000000dEaD'
const ARBITRUM_USDC = 'af88d065e77c8cc2239327c5edb3a432268e5831'
const HYPERCORE_USDC = '6d1e7cde53ba9467b783cb7c530ce054'

const makeWallet = (
  pluginId: string,
  evmChainId: number | undefined,
  usdcTokenId: string,
  usdcMultiplier: string,
  spends: EdgeSpendInfo[] = [],
  publicAddress: string = ADDRESS
): EdgeCurrencyWallet => {
  const currencyInfo = {
    pluginId,
    evmChainId,
    currencyCode: 'NATIVE',
    denominations: [{ name: 'NATIVE', multiplier: '100000000' }]
  }
  return ({
    id: pluginId,
    balanceMap: new Map([[usdcTokenId, '1000000000000']]),
    currencyInfo,
    currencyConfig: {
      currencyInfo,
      allTokens: {
        [usdcTokenId]: {
          currencyCode: 'USDC',
          displayName: 'USD Coin',
          denominations: [{ name: 'USDC', multiplier: usdcMultiplier }],
          networkLocation: { contractAddress: `0x${usdcTokenId}` }
        }
      }
    },
    async getAddresses() {
      return [{ addressType: 'publicAddress', publicAddress }]
    },
    async makeSpend(spendInfo: EdgeSpendInfo) {
      spends.push(spendInfo)
      const { nativeAmount = '0' } = spendInfo.spendTargets[0]
      return ({
        nativeAmount: `-${nativeAmount}`,
        networkFee: '0',
        networkFees: [],
        savedAction: spendInfo.savedAction,
        tokenId: spendInfo.tokenId
      } as unknown) as EdgeTransaction
    }
  } as unknown) as EdgeCurrencyWallet
}

const makeOpts = (initOptions: object): EdgeCorePluginOptions =>
  (({
    infoPayload: {},
    initOptions,
    io: { fetch, fetchCors: fetch },
    log: Object.assign(() => {}, { warn() {}, error() {} })
  } as unknown) as EdgeCorePluginOptions)

describe('Hyperliquid swap providers', function () {
  this.timeout(60000)

  /**
   * Quotes 20 USDC by default, and returns the spends the wallet was asked to
   * build.
   */
  const quoteUsdc = async (
    provider: 'lifi' | 'mptrade',
    fromHyperCore: boolean,
    nativeAmount: string = fromHyperCore ? '2000000000' : '20000000'
  ): Promise<{ quote: EdgeSwapQuote; spends: EdgeSpendInfo[] }> => {
    const spends: EdgeSpendInfo[] = []
    const core = makeWallet(
      'hypercore',
      undefined,
      HYPERCORE_USDC,
      '100000000',
      spends
    )
    const arbitrum = makeWallet(
      'arbitrum',
      42161,
      ARBITRUM_USDC,
      '1000000',
      spends
    )
    const plugin =
      provider === 'lifi'
        ? makeLifiPlugin(makeOpts({}))
        : makeMpTradePlugin(
            makeOpts({ apiKey: process.env.MPTRADE_API_KEY ?? '' })
          )
    const quote = await plugin.fetchSwapQuote(
      {
        fromWallet: fromHyperCore ? core : arbitrum,
        fromTokenId: fromHyperCore ? HYPERCORE_USDC : ARBITRUM_USDC,
        toWallet: fromHyperCore ? arbitrum : core,
        toTokenId: fromHyperCore ? ARBITRUM_USDC : HYPERCORE_USDC,
        nativeAmount,
        quoteFor: 'from'
      },
      undefined,
      { infoPayload: {} }
    )
    return { quote, spends }
  }

  /** 20 USDC should come out as 18 to 20.1 USDC in the target's own unit. */
  const assertUsdcPayout = (quote: EdgeSwapQuote, multiplier: number): void => {
    assert.isAbove(Number(quote.toNativeAmount), 18 * multiplier)
    assert.isBelow(Number(quote.toNativeAmount), 20.1 * multiplier)
  }

  for (const provider of ['lifi', 'mptrade'] as const) {
    const needsKey = provider === 'mptrade'

    it(`${provider} sends USDC out of HyperCore`, async function () {
      if (needsKey && process.env.MPTRADE_API_KEY == null) {
        console.log('      skipped: MPTRADE_API_KEY is not set')
        this.skip()
      }
      const { quote, spends } = await quoteUsdc(provider, true)
      assertUsdcPayout(quote, 1e6)
      assert.isAtLeast(spends.length, 1)
      assert.equal(spends[0].tokenId, HYPERCORE_USDC)
      assert.equal(spends[0].spendTargets[0].nativeAmount, '2000000000')
      assert.isString(spends[0].otherParams?.destinationDex)
    })

    it(`${provider} pays USDC out on HyperCore`, async function () {
      if (needsKey && process.env.MPTRADE_API_KEY == null) {
        console.log('      skipped: MPTRADE_API_KEY is not set')
        this.skip()
      }
      const { quote } = await quoteUsdc(provider, false)
      assertUsdcPayout(quote, 1e8)
    })
  }

  it('LI.FI moves HYPE from HyperEVM to HyperCore', async function () {
    const spends: EdgeSpendInfo[] = []
    await makeLifiPlugin(makeOpts({})).fetchSwapQuote(
      {
        fromWallet: makeWallet(
          'hyperevm',
          999,
          'usdc',
          '1000000',
          spends,
          BURN_ADDRESS
        ),
        fromTokenId: null,
        toWallet: makeWallet(
          'hypercore',
          undefined,
          HYPERCORE_USDC,
          '100000000',
          [],
          BURN_ADDRESS
        ),
        toTokenId: null,
        nativeAmount: '10000000000000000',
        quoteFor: 'from'
      },
      undefined,
      { infoPayload: {} }
    )
    // HyperEVM credits HyperCore for HYPE sent to this system address:
    assert.deepEqual(spends[0].spendTargets, [
      {
        nativeAmount: '10000000000000000',
        publicAddress: '0x2222222222222222222222222222222222222222'
      }
    ])
    // This transfer uses about 46000 gas, at a price of at most a few gwei:
    const { gasLimit, gasPrice } = spends[0].customNetworkFee ?? {}
    assert.isBelow(Number(gasLimit), 200000)
    assert.isBelow(Number(gasPrice), 100)
  })

  it('LI.FI names the minimum for an amount that is too low', async function () {
    const error = await quoteUsdc('lifi', true, '100000').then(
      () => assert.fail('expected an error'),
      (error: SwapBelowLimitError) => error
    )
    assert.equal(error.name, 'SwapBelowLimitError')
    assert.isAbove(Number(error.nativeMin), 100000)
  })

  it('LI.FI refuses the status of an unknown task', async function () {
    const response = await fetch(
      `https://li.quest/v1/status?taskId=0x${'0'.repeat(
        63
      )}1&fromChain=hpl&toChain=ARB`
    )
    // The status poll reads this as "not known yet", never as a failed swap:
    assert.isFalse(response.ok)
    const body = await response.json()
    assert.isString(body.message)
    assert.isUndefined(body.status)
  })

  it('LI.FI refuses an unsigned relay with a JSON error', async function () {
    const response = await fetch('https://li.quest/v1/advanced/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    })
    // A 4xx with a JSON message is what marks a transfer as never sent:
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.isString(body.message)
    assert.isUndefined(body.data)
  })

  it('SideShift lists HYPE and USDC on HyperEVM', async function () {
    const response = await fetch('https://sideshift.ai/api/v2/coins')
    const coins: any[] = await response.json()
    const network = sideshift.get('hyperevm') ?? ''
    const find = (coin: string): any =>
      coins.find(row => row.coin === coin && row.networks.includes(network))
    assert.isUndefined(find('HYPE').tokenDetails?.[network])
    assert.equal(
      find('USDC').tokenDetails[network].contractAddress,
      '0xb88339cb7199b77e23db6e890353e22632ba630f'
    )
  })

  it('ChangeNOW lists native HYPE on HyperEVM', async function () {
    const response = await fetch(
      'https://api.changenow.io/v2/exchange/currencies?active=true'
    )
    const coins: any[] = await response.json()
    const network = changenow.get('hyperevm')
    const hype = coins.find(
      row => row.ticker === 'hype' && row.network === network
    )
    assert.isNull(hype.tokenContract)
  })

  it('SideShift quotes native HYPE both ways', async function () {
    const hype = `hype-${sideshift.get('hyperevm') ?? ''}`
    for (const pair of [`btc-bitcoin/${hype}`, `${hype}/btc-bitcoin`]) {
      const response = await fetch(`https://sideshift.ai/api/v2/pair/${pair}`)
      assert.equal(response.status, 200)
      const { min, rate } = await response.json()
      assert.isAbove(Number(min), 0)
      assert.isAbove(Number(rate), 0)
    }
  })

  it('ChangeNOW has a range for native HYPE both ways', async function () {
    const network = changenow.get('hyperevm') ?? ''
    for (const pair of [
      `fromCurrency=btc&fromNetwork=btc&toCurrency=hype&toNetwork=${network}`,
      `fromCurrency=hype&fromNetwork=${network}&toCurrency=btc&toNetwork=btc`
    ]) {
      // Fixed rates need an API key, but the floating range does not:
      const response = await fetch(
        `https://api.changenow.io/v2/exchange/range?flow=standard&${pair}`
      )
      assert.equal(response.status, 200)
      const { minAmount } = await response.json()
      assert.isAbove(minAmount, 0)
    }
  })

  it('Exolix lists HYPE on HyperCore', async function () {
    const response = await fetch(
      'https://exolix.com/api/v2/currencies?search=HYPE&withNetworks=true'
    )
    const { data }: { data: any[] } = await response.json()
    const hype = data.find(row => row.code === 'HYPE')
    const network = hype.networks.find(
      (row: any) => row.network === exolix.get('hypercore')
    )
    // This is HyperCore's token id for HYPE, so it isn't a HyperEVM payout:
    assert.equal(network.contract, '0x0d01dc56dcaaca66ad901c959b4011ec')
  })

  it('Exolix answers a rate with its limits in both directions', async function () {
    const params: { [key: string]: string } = {
      coinFrom: 'BTC',
      coinFromNetwork: 'BTC',
      coinTo: 'HYPE',
      coinToNetwork: exolix.get('hypercore') ?? '',
      rateType: 'fixed'
    }
    const fetchRate = async (amounts: {
      [key: string]: string
    }): Promise<ReturnType<typeof asRateResponse>> => {
      const query = new URLSearchParams({ ...params, ...amounts }).toString()
      const response = await fetch(`https://exolix.com/api/v2/rate?${query}`)
      return asRateResponse(await response.json())
    }

    // The plugin checks these before it creates an order:
    const send = await fetchRate({ amount: '0.01' })
    assert.isAbove(send.minAmount, 0)
    assert.isNumber(send.maxAmount)
    const receive = await fetchRate({ amount: '10', withdrawalAmount: '10' })
    assert.isAbove(receive.withdrawMin, 0)
    assert.isNumber(receive.withdrawMax)
  })

  it('Swapter names one network for HYPE payouts', async function () {
    const response = await fetch('https://api.swapter.io/data/coins')
    const { assets }: { assets: any[] } = await response.json()
    const payouts = assets
      .reduce((rows: any[], row) => [...rows, ...row.networks.withdraw], [])
      .filter((row: any) => /^HYPE/i.test(row.network) && row.contract == null)
    // The plugin turns this one payout into HyperCore HYPE:
    assert.deepEqual(
      payouts.map((row: any) => row.network),
      ['HYPEREVM']
    )
  })
})
