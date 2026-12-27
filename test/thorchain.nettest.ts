/**
 * Live contract tests for the THORChain swap plugin.
 *
 * Services: Edge's info server, and the THORNode and Midgard gateways it names.
 * Every call only reads: a quote moves no funds.
 * Environment variables: none.
 * Catalog entry: "THORNode /quote/swap: new wording for too-small amounts".
 */

import { assert } from 'chai'
import { asArray } from 'cleaners'
import {
  EdgeCurrencyWallet,
  EdgeFetchFunction,
  EdgeSwapQuote
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  makeThorchainPlugin,
  THORNODE_SERVERS_DEFAULT
} from '../src/swap/defi/thorchain/thorchain'
import {
  asInboundAddress,
  asPools,
  isBelowMinimumError
} from '../src/swap/defi/thorchain/thorchainCommon'
import { makePluginOptions } from './fakeEdgeServers'
import { makeDepositingRuneWallet, makeFakeWallet } from './fakeSwapWallets'

const [THORNODE] = THORNODE_SERVERS_DEFAULT
const MIDGARD = 'https://gateway.liquify.com/chain/thorchain_midgard'

// Each chain's own protocol account, so no user's address is sent:
const ATOM_ADDRESS = 'cosmos1fl48vsnmsdzcv85q5d2q4z5ajdha8yu34mf0eh'
const RUNE_ADDRESS = 'thor1dheycdevq39qlkxs2a6wuuzyn4aqxhve4qxtxt'

const liveFetch = (fetch as unknown) as EdgeFetchFunction

const atomWallet = makeFakeWallet('cosmoshub', 'ATOM', ATOM_ADDRESS, '1000000')
const { wallet: runeWallet } = makeDepositingRuneWallet(RUNE_ADDRESS)
const ethWallet = makeFakeWallet(
  'ethereum',
  'ETH',
  '0x000000000000000000000000000000000000dEaD',
  '1000000000000000000'
)

const quote = async (
  fromWallet: EdgeCurrencyWallet,
  toWallet: EdgeCurrencyWallet,
  nativeAmount: string
): Promise<EdgeSwapQuote> =>
  await makeThorchainPlugin(makePluginOptions(liveFetch, {})).fetchSwapQuote(
    {
      fromWallet,
      fromTokenId: null,
      toWallet,
      toTokenId: null,
      nativeAmount,
      quoteFor: 'from'
    },
    undefined,
    { infoPayload: {} }
  )

const getJson = async (uri: string): Promise<unknown> => {
  const response = await liveFetch(uri)
  if (!response.ok) {
    throw new Error(`${uri} HTTP ${response.status}: ${await response.text()}`)
  }
  return await response.json()
}

/** The plugin skips an entry it cannot read, so this reads every one. */
const getInbounds = async (): Promise<
  Array<ReturnType<typeof asInboundAddress>>
> => asArray(asInboundAddress)(await getJson(`${THORNODE}/inbound_addresses`))

describe('thorchain live services', function () {
  it('lists a GAIA.ATOM pool', async function () {
    const pools = asPools(await getJson(`${MIDGARD}/v2/pools`))
    assert.include(
      pools.map(pool => pool.asset),
      'GAIA.ATOM'
    )
  })

  it('reports a GAIA dust threshold', async function () {
    const gaia = (await getInbounds()).find(({ chain }) => chain === 'GAIA')
    assert.match(gaia?.dust_threshold ?? '', /^\d+$/)
  })

  it('quotes ATOM to RUNE and RUNE to ATOM', async function () {
    const gaia = (await getInbounds()).find(({ chain }) => chain === 'GAIA')
    if (gaia?.halted === true) {
      console.log('Skipped, not passed: THORChain has halted the Cosmos chain')
      this.skip()
    }

    // 20 ATOM, then 100 RUNE:
    const fromAtom = await quote(atomWallet, runeWallet, '20000000')
    assert.match(fromAtom.toNativeAmount, /^[1-9]\d*$/)
    const toAtom = await quote(runeWallet, atomWallet, '10000000000')
    assert.match(toAtom.toNativeAmount, /^[1-9]\d*$/)
  })

  it('reports a too-small amount as below minimum', async function () {
    // 0.01 RUNE cannot pay for an Ethereum payout:
    const error = await quote(runeWallet, ethWallet, '1000000').catch(
      (error: unknown) => error
    )
    assert.equal((error as Error).name, 'SwapBelowLimitError')

    // The node checks dust before the halt, so this holds during one:
    const response = await liveFetch(
      `${THORNODE}/quote/swap?from_asset=GAIA.ATOM&to_asset=THOR.RUNE&amount=999900`
    )
    const reply = await response.text()
    assert.isTrue(isBelowMinimumError(reply), reply)
  })
})
