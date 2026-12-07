import { assert } from 'chai'
import { EdgeCorePluginOptions, EdgeSwapPlugin } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeGodexPlugin } from '../src/swap/central/godex'
import {
  BTC_ADDRESS,
  ETH_ADDRESS,
  makeBtcToEthRequest
} from './fakeSwapWallets'

const AFFILIATE_ID = 'test-affiliate'

interface SentRequest {
  endpoint: string
  body: Record<string, unknown>
}

/**
 * Canned Godex replies for a BTC to ETH swap. Records the endpoint and JSON
 * body of every request the plugin sends.
 */
const makePlugin = (sent: SentRequest[]): EdgeSwapPlugin => {
  const info = {
    min_amount: '0.0001',
    networks_from: [{ network: 'BTC' }],
    networks_to: [{ network: 'ETH' }]
  }
  const transaction = {
    transaction_id: 'order-1',
    deposit: 'bc1qgodexdepositaddress00000000000000000000',
    deposit_extra_id: null,
    deposit_amount: '0.01',
    withdrawal: ETH_ADDRESS,
    withdrawal_extra_id: null,
    withdrawal_amount: '0.2',
    return: BTC_ADDRESS,
    return_extra_id: null
  }
  const replies: Record<string, unknown> = {
    info,
    'info-revert': info,
    transaction,
    'transaction-revert': transaction
  }

  const fetchCors = async (
    uri: string,
    opts: { body: string }
  ): Promise<unknown> => {
    const endpoint = uri.replace('https://api.godex.io/api/v1/', '')
    sent.push({ endpoint, body: JSON.parse(opts.body) })
    const reply = replies[endpoint]
    if (reply == null) throw new Error(`Unexpected request to ${uri}`)
    return { ok: true, status: 200, json: async () => reply }
  }

  return makeGodexPlugin(({
    io: { fetchCors },
    initOptions: { apiKey: AFFILIATE_ID },
    log: () => {}
  } as unknown) as EdgeCorePluginOptions)
}

describe('godex', function () {
  const cases = [
    { quoteFor: 'from', endpoints: ['info', 'transaction'], amount: '0.01' },
    {
      quoteFor: 'to',
      endpoints: ['info-revert', 'transaction-revert'],
      amount: '0.2'
    }
  ] as const

  for (const { quoteFor, endpoints, amount } of cases) {
    it(`sends affiliate_id in the ${endpoints.join(
      ' and '
    )} bodies`, async function () {
      const sent: SentRequest[] = []
      await makePlugin(sent).fetchSwapQuote(
        makeBtcToEthRequest(quoteFor),
        undefined,
        { infoPayload: {} }
      )

      assert.deepEqual(
        sent.map(request => request.endpoint),
        [...endpoints]
      )
      const [info, transaction] = sent
      assert.deepEqual(info.body, {
        from: 'BTC',
        to: 'ETH',
        amount,
        affiliate_id: AFFILIATE_ID
      })
      assert.equal(transaction.body.affiliate_id, AFFILIATE_ID)
    })
  }
})
