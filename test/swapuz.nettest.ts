/**
 * Live contract test for the Swapuz `/coins` catalog
 * (https://api.swapuz.com/api/home/v1/coins).
 *
 * Env: SWAPUZ_API_KEY, the `api-key` header Swapuz issues. Without it every
 * case skips.
 *
 * Pins the odd-input catalog entry "Swapuz /coins: USDT on OPTIMISM names
 * USDT0; a bare `Mozilla/5.0` user agent gets a canned order body". The
 * offline replays of the same replies live in `test/swapuz.test.ts`.
 */

import { assert } from 'chai'
import { before, describe, it } from 'mocha'

import { parseSwapuzCatalog } from '../src/swap/central/swapuz'

const COINS_URL = 'https://api.swapuz.com/api/home/v1/coins'
const USDT0_CONTRACT = '0x01bff41798a0bcf287b996046ca68b395dbc1071'
const LEGACY_OP_USDT_CONTRACT = '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58'
const ETH_USDT_CONTRACT = '0xdac17f958d2ee523a2206206994597c13d831ec7'

const silentLog = { warn: () => {} }

/**
 * Swapuz answers every endpoint with one old order object under `result`
 * when the request carries the bare user agent `Mozilla/5.0`.
 */
const CANNED_REPLY_USER_AGENT = 'Mozilla/5.0'

/** The canned reply: one order object under `result`. */
const isOrderShaped = (json: unknown): boolean => {
  const result = (json as { result?: unknown } | null)?.result
  return (
    typeof result === 'object' &&
    result !== null &&
    !Array.isArray(result) &&
    'uid' in result
  )
}

describe('swapuz /coins', function () {
  this.timeout(30000)
  const apiKey = process.env.SWAPUZ_API_KEY ?? ''

  const fetchCoins = async (
    extraHeaders: Record<string, string> = {}
  ): Promise<unknown> => {
    const response = await fetch(COINS_URL, {
      headers: { 'api-key': apiKey, ...extraHeaders }
    })
    assert.isTrue(response.ok, `/coins returned ${response.status}`)
    return await response.json()
  }

  before(function () {
    if (apiKey === '') {
      console.log('    skipped: SWAPUZ_API_KEY is not set')
      this.skip()
    }
  })

  it('binds USDT on OPTIMISM to USDT0 and USDT on ETH to Tether', async function () {
    const reply = await fetchCoins()
    assert.isFalse(isOrderShaped(reply), '/coins answered with an order body')
    const map = parseSwapuzCatalog(reply, silentLog)

    const optimism = map.get('OPTIMISM') ?? []
    const opUsdt = optimism.filter(token => token.tokenCode === 'USDT')
    assert.deepEqual(
      opUsdt.map(token => token.contractAddress?.toLowerCase()),
      [USDT0_CONTRACT]
    )
    assert.notInclude(
      optimism.map(token => token.contractAddress?.toLowerCase()),
      LEGACY_OP_USDT_CONTRACT
    )

    const ethUsdt = (map.get('ETH') ?? []).filter(
      token => token.tokenCode === 'USDT'
    )
    assert.deepEqual(
      ethUsdt.map(token => token.contractAddress?.toLowerCase()),
      [ETH_USDT_CONTRACT]
    )
  })

  it('refuses the canned order body as a catalog', async function () {
    const reply = await fetchCoins({ 'User-Agent': CANNED_REPLY_USER_AGENT })
    if (!isOrderShaped(reply)) {
      console.log('    skipped: Swapuz no longer cans replies to this agent')
      this.skip()
    }
    assert.throws(() => parseSwapuzCatalog(reply, silentLog))
  })
})
