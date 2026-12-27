import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeSwapPlugin,
  EdgeSwapRequest
} from 'edge-core-js/types'
import { afterEach, beforeEach, describe, it } from 'mocha'

import { makeHoudiniPlugin } from '../src/swap/central/houdini'
import { makeNymPlugin } from '../src/swap/central/nym'
import { makeSwapterPlugin } from '../src/swap/central/swapter'
import { makeTemplatePlugin } from '../src/swap/central/template'
import { PROVIDER_TIMEOUT_MS } from '../src/util/utils'
import { makeFakeWallet } from './fakeSwapWallets'

const swapterCoin = (currency: string): unknown => ({
  currency,
  networks: {
    deposit: [{ network: currency, contract: null }],
    withdraw: [{ network: currency, contract: null }]
  }
})
const swapterCoins = { assets: [swapterCoin('BTC'), swapterCoin('LTC')] }
const swapterRange = { min: '0.001', max: '100' }

const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
const nymQuote = {
  quoteId: 'quote-1',
  sourceAmount: '100000000',
  destinationAmount: '762710000',
  rate: '54.4',
  expiresAt,
  minSourceAmount: '1000000',
  maxSourceAmount: '10000000000',
  minDestinationAmount: '1000000',
  maxDestinationAmount: '100000000000'
}
const templateQuote = {
  quoteId: 'quote-1',
  sourceAmount: '1',
  destinationAmount: '1200',
  expirationIsoDate: expiresAt
}

interface TimeoutCase {
  makePlugin: (opts: EdgeCorePluginOptions) => EdgeSwapPlugin
  toPluginId: string
  /** Bodies by the end of the URI. Every other call never answers. */
  replies: { [uriEnding: string]: unknown }
  message: string
}

const cases: { [title: string]: TimeoutCase } = {
  'houdini at its token list': {
    makePlugin: makeHoudiniPlugin,
    toPluginId: 'litecoin',
    replies: {},
    message: 'Houdini tokens timed out after 30 seconds'
  },
  'nym at its quote': {
    makePlugin: makeNymPlugin,
    toPluginId: 'nym',
    replies: {},
    message: 'NYM quote timed out after 30 seconds'
  },
  'nym at its order': {
    makePlugin: makeNymPlugin,
    toPluginId: 'nym',
    replies: { '/quote': nymQuote },
    message: 'NYM order timed out after 30 seconds'
  },
  'swapter at its coin list': {
    makePlugin: makeSwapterPlugin,
    toPluginId: 'litecoin',
    replies: {},
    message: 'Swapter is unavailable'
  },
  'swapter at its deposit range': {
    makePlugin: makeSwapterPlugin,
    toPluginId: 'litecoin',
    replies: { '/data/coins': swapterCoins },
    message: 'Swapter deposit range timed out after 30 seconds'
  },
  'swapter at its create': {
    makePlugin: makeSwapterPlugin,
    toPluginId: 'litecoin',
    replies: { '/data/coins': swapterCoins, '/deposit-range': swapterRange },
    message: 'Swapter create timed out after 30 seconds'
  },
  'template at its quote': {
    makePlugin: makeTemplatePlugin,
    toPluginId: 'litecoin',
    replies: {},
    message: 'Template getQuote timed out after 30 seconds'
  },
  'template at its order': {
    makePlugin: makeTemplatePlugin,
    toPluginId: 'litecoin',
    replies: { '/getQuote': templateQuote },
    message: 'Template createOrder timed out after 30 seconds'
  }
}

describe('provider timeouts', function () {
  const realSetTimeout = global.setTimeout

  // Fires the provider timeout soon, and leaves every other timer alone. The
  // short wait lets the calls that do answer go first:
  beforeEach(function () {
    global.setTimeout = (((callback: () => void, ms: number) =>
      realSetTimeout(
        callback,
        ms === PROVIDER_TIMEOUT_MS ? 20 : ms
      )) as unknown) as typeof setTimeout
  })
  afterEach(function () {
    global.setTimeout = realSetTimeout
  })

  for (const [title, testCase] of Object.entries(cases)) {
    it(`fails the quote when the provider never answers ${title}`, async function () {
      const { makePlugin, message, replies, toPluginId } = testCase
      const uris: string[] = []
      const fetch = async (uri: string): Promise<unknown> => {
        uris.push(uri)
        const ending = Object.keys(replies).find(key => uri.endsWith(key))
        if (ending == null) return await new Promise(() => {})
        const text = JSON.stringify(replies[ending])
        return { ok: true, status: 200, text: async () => text }
      }
      const plugin = makePlugin(({
        io: { fetch, fetchCors: fetch },
        initOptions: { apiKey: 'key', apiSecret: 'secret' },
        log: Object.assign(() => {}, { warn() {} })
      } as unknown) as EdgeCorePluginOptions)

      const request: EdgeSwapRequest = {
        fromWallet: makeFakeWallet('bitcoin', 'BTC', 'address', '100000000'),
        fromTokenId: null,
        toWallet: makeFakeWallet(toPluginId, 'LTC', 'address', '100000000'),
        toTokenId: null,
        nativeAmount: '100000000',
        quoteFor: 'from'
      }
      const error = await plugin
        .fetchSwapQuote(request, undefined, { infoPayload: {} })
        .then(
          () => assert.fail('expected a timeout'),
          (error: unknown) => error
        )
      assert.include(String(error), message)

      // The provider may have taken an order it did not confirm in time, so a
      // second one is never sent:
      const creates = uris.filter(uri => /\/(create|order)$/.test(uri))
      assert.isAtMost(creates.length, 1)
    })
  }
})
