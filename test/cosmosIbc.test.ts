import { toBech32 } from '@cosmjs/encoding'
import { assert } from 'chai'
import {
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { makeCosmosIbcPlugin } from '../src/swap/defi/cosmosIbc'
import { ETH_ADDRESS, makeFakeToken, makeFakeWallet } from './fakeSwapWallets'
import {
  assertNoUnexpectedRequests,
  getQuoteError,
  makeFakeFetch,
  makeFakeOpts
} from './recordedReplies'

// Placeholder addresses: twenty equal bytes, which no key is known for.
const COSMOS_ADDRESS = toBech32('cosmos', new Uint8Array(20).fill(1))
const OSMO_ADDRESS = toBech32('osmo', new Uint8Array(20).fill(2))

// The published example address of BIP 173. A placeholder with a bad checksum
// would be refused for the checksum alone:
const BTC_ADDRESS = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'

const ATOM_ON_OSMOSIS = 'ibcatom'
const BTC_ON_OSMOSIS = 'ibcbtc'
const ETH_ON_OSMOSIS = 'ibceth'

const plugin = makeCosmosIbcPlugin(
  makeFakeOpts(
    makeFakeFetch(() => undefined),
    {}
  )
)

const makeCosmosHub = (spendLog?: EdgeSpendInfo[]): EdgeCurrencyWallet =>
  makeFakeWallet('cosmoshub', 'ATOM', COSMOS_ADDRESS, '1000000', {
    balances: new Map([[null, '9000000']]),
    networkFee: '3500',
    spendLog
  })

const osmosis = makeFakeWallet('osmosis', 'OSMO', OSMO_ADDRESS, '1000000', {
  tokens: {
    [ATOM_ON_OSMOSIS]: makeFakeToken('ATOM', 'ibc/ATOM', '1000000'),
    [BTC_ON_OSMOSIS]: makeFakeToken('BTC', 'ibc/BTC', '100000000'),
    [ETH_ON_OSMOSIS]: makeFakeToken('ETH', 'ibc/ETH', '1000000000000000000')
  }
})

const makeRequest = (spendLog?: EdgeSpendInfo[]): EdgeSwapRequest => ({
  fromWallet: makeCosmosHub(spendLog),
  fromTokenId: null,
  toWallet: osmosis,
  toTokenId: ATOM_ON_OSMOSIS,
  nativeAmount: '1234567',
  quoteFor: 'from'
})

describe('cosmosibc', function () {
  afterEach(assertNoUnexpectedRequests)

  it('sends the exact amount to the address on the other chain', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await plugin.fetchSwapQuote(
      makeRequest(spendLog),
      undefined,
      { infoPayload: {} }
    )
    assert.equal(quote.fromNativeAmount, '1234567')
    assert.equal(quote.toNativeAmount, '1234567')
    assert.equal(quote.isEstimate, false)
    assert.equal(quote.networkFee.nativeAmount, '3500')
    assert.equal(spendLog.length, 1)
    const [{ memos, savedAction, spendTargets, tokenId }] = spendLog
    assert.isNull(tokenId)
    assert.isUndefined(memos)
    assert.deepEqual(spendTargets, [
      { nativeAmount: '1234567', publicAddress: OSMO_ADDRESS }
    ])
    if (savedAction?.actionType !== 'swap') {
      assert.fail(`unexpected ${String(savedAction?.actionType)}`)
    }
    assert.deepEqual(savedAction.toAsset, {
      pluginId: 'osmosis',
      tokenId: ATOM_ON_OSMOSIS,
      nativeAmount: '1234567'
    })
  })

  it('pays with the token when it swaps one', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const { fromWallet: cosmosHub } = makeRequest()
    const quote = await plugin.fetchSwapQuote(
      {
        ...makeRequest(),
        fromWallet: makeFakeWallet('osmosis', 'OSMO', OSMO_ADDRESS, '1000000', {
          networkFee: '2100',
          spendLog,
          tokens: osmosis.currencyConfig.allTokens
        }),
        fromTokenId: ATOM_ON_OSMOSIS,
        toWallet: cosmosHub,
        toTokenId: null
      },
      undefined,
      { infoPayload: {} }
    )
    assert.equal(quote.fromNativeAmount, '1234567')
    assert.equal(quote.toNativeAmount, '1234567')
    assert.equal(quote.networkFee.nativeAmount, '2100')
    assert.isUndefined(spendLog[0].memos)
    assert.deepEqual(
      spendLog.map(({ spendTargets, tokenId }) => ({ tokenId, spendTargets })),
      [
        {
          tokenId: ATOM_ON_OSMOSIS,
          spendTargets: [
            { nativeAmount: '1234567', publicAddress: COSMOS_ADDRESS }
          ]
        }
      ]
    )
  })

  it('sends the balance less the network fee for MAX', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const quote = await plugin.fetchSwapQuote(
      { ...makeRequest(spendLog), nativeAmount: '0', quoteFor: 'max' },
      undefined,
      { infoPayload: {} }
    )
    assert.equal(quote.fromNativeAmount, '8996500')
    assert.equal(spendLog.length, 1)
    assert.isNull(spendLog[0].tokenId)
    assert.isUndefined(spendLog[0].memos)
    assert.deepEqual(spendLog[0].spendTargets, [
      { nativeAmount: '8996500', publicAddress: OSMO_ADDRESS }
    ])
  })

  it('#780471 is not offered for a BTC or EVM swap', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const request = makeRequest(spendLog)
    const bitcoin = makeFakeWallet('bitcoin', 'BTC', BTC_ADDRESS, '100000000', {
      spendLog
    })
    const ethereum = makeFakeWallet(
      'ethereum',
      'ETH',
      ETH_ADDRESS,
      '1000000000000000000',
      { spendLog }
    )
    const refused: { [name: string]: EdgeSwapRequest } = {
      'BTC to ATOM': { ...request, fromWallet: bitcoin },
      'ATOM to BTC': { ...request, toWallet: bitcoin, toTokenId: null },
      // The same currency code on both sides, so only the address refuses it.
      // The app lists neither token on Osmosis; both are made up.
      'BTC to BTC on Osmosis': {
        ...request,
        fromWallet: bitcoin,
        toTokenId: BTC_ON_OSMOSIS
      },
      'ETH to ETH on Osmosis': {
        ...request,
        fromWallet: ethereum,
        toTokenId: ETH_ON_OSMOSIS
      },
      'ETH on Osmosis to ETH': {
        ...request,
        fromWallet: osmosis,
        fromTokenId: ETH_ON_OSMOSIS,
        toWallet: ethereum,
        toTokenId: null
      }
    }
    for (const [name, bad] of Object.entries(refused)) {
      const error = await getQuoteError(
        plugin.fetchSwapQuote(bad, undefined, { infoPayload: {} })
      )
      assert.equal(error.name, 'SwapCurrencyError', name)
    }
    assert.deepEqual(spendLog, [])
  })

  it('refuses one chain and two different assets', async function () {
    const spendLog: EdgeSpendInfo[] = []
    const request = makeRequest(spendLog)
    for (const bad of [
      { ...request, toWallet: makeCosmosHub(), toTokenId: null },
      { ...request, toTokenId: null }
    ]) {
      const error = await getQuoteError(
        plugin.fetchSwapQuote(bad, undefined, { infoPayload: {} })
      )
      assert.equal(error.name, 'SwapCurrencyError')
    }
    assert.deepEqual(spendLog, [])
  })
})
