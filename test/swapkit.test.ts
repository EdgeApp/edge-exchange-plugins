import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeSpendInfo,
  EdgeSwapPlugin,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeSwapKitPlugin } from '../src/swap/defi/thorchain/swapkit'
import { makeSwapKitV3Plugin } from '../src/swap/defi/thorchain/swapkitV3'
import { BTC_ADDRESS, ETH_ADDRESS, makeFakeWallet } from './fakeSwapWallets'

const ROUTER = '0x3333333333333333333333333333333333333333'

const route = {
  routeId: 'route-1',
  expectedBuyAmount: '0.03',
  providers: ['THORCHAIN'],
  meta: {},
  targetAddress: ROUTER,
  tx: { data: '0xabcdef' }
}

const exchangeInfo = { swap: { plugins: { swapkit: {} } } }

/**
 * Quotes a native swap to BTC and returns the spend handed to the engine. The
 * info server is down unless `isInfoUp` is set, and `logLines` collects the log.
 */
const getSpendInfo = async (
  makePlugin: (opts: EdgeCorePluginOptions) => EdgeSwapPlugin,
  pluginId: string,
  currencyCode: string,
  isInfoUp: boolean = false,
  logLines: string[] = []
): Promise<EdgeSpendInfo> => {
  const fetch = async (uri: string): Promise<unknown> => {
    const isSwapKit = uri.startsWith('https://api.swapkit.dev')
    const body = uri.includes('exchangeInfo')
      ? exchangeInfo
      : uri.endsWith('v3/swap')
      ? route
      : { routes: [route] }
    const ok = isSwapKit || isInfoUp
    return {
      ok,
      status: ok ? 200 : 500,
      json: async () => body,
      text: async () => JSON.stringify(body)
    }
  }
  const plugin = makePlugin(({
    io: { fetch, fetchCors: fetch },
    initOptions: {},
    log: Object.assign(
      (...args: unknown[]) => {
        logLines.push(args.map(String).join(' '))
      },
      {
        warn: (...args: unknown[]) => {
          logLines.push(`warn ${args.map(String).join(' ')}`)
        }
      }
    )
  } as unknown) as EdgeCorePluginOptions)

  const spendLog: EdgeSpendInfo[] = []
  const request = ({
    fromWallet: makeFakeWallet(
      pluginId,
      currencyCode,
      ETH_ADDRESS,
      '100000000',
      {},
      spendLog
    ),
    fromTokenId: null,
    toWallet: makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000'),
    toTokenId: null,
    nativeAmount: '100000000',
    quoteFor: 'from'
  } as unknown) as EdgeSwapRequest
  await plugin.fetchSwapQuote(request, undefined, { infoPayload: {} })
  return spendLog[0]
}

describe('swapkit', function () {
  const plugins = { swapkit: makeSwapKitPlugin, swapkitv3: makeSwapKitV3Plugin }
  const chains = { ethereum: 'ETH', avalanche: 'AVAX' }
  for (const [name, makePlugin] of Object.entries(plugins)) {
    for (const [pluginId, currencyCode] of Object.entries(chains)) {
      it(`${name} leaves the gas limit of a router call from ${currencyCode} to the engine`, async function () {
        const spendInfo = await getSpendInfo(makePlugin, pluginId, currencyCode)
        assert.equal(spendInfo.networkFeeOption, 'high')
        assert.isUndefined(spendInfo.customNetworkFee)
        assert.equal(spendInfo.spendTargets[0].publicAddress, ROUTER)
      })
    }

    it(`${name} warns once while the info server is down`, async function () {
      const realNow = Date.now
      const start = realNow()
      let days = 0
      Date.now = () => start + days * 24 * 60 * 60 * 1000
      const lines: string[] = []
      const quote = async (isInfoUp: boolean): Promise<unknown> =>
        await getSpendInfo(makePlugin, 'ethereum', 'ETH', isInfoUp, lines)
      try {
        await quote(true)
        lines.length = 0

        days = 1
        await quote(false)
        await quote(false)
        assert.deepEqual(lines, [
          'warn Error getting info server exchangeInfo. Using defaults... status 500'
        ])

        await quote(true)
        assert.equal(lines[1], 'exchangeInfo updated again')
      } finally {
        Date.now = realNow
      }
    })
  }
})
