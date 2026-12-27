/**
 * Live contract test: Houdini refuses an out-of-range quote with a USD bound
 * and no amount in the asset the user is entering.
 *
 * Service: Houdini's v2 partner API, `GET quotes`. Read-only, no order is
 * created. The file makes 3 quote calls out of the 5 a minute a partner key
 * gets, so run it at most once a minute.
 * Env vars: HOUDINI_API_KEY and HOUDINI_API_SECRET. Without them every case
 * skips with a printed reason.
 * Catalog: "Houdini partner API: quote limits come in USD only". A failure
 * means the code or the wording changed, and the plugin would show Houdini's
 * raw text in place of the limit in the entered asset.
 */
import { expect } from 'chai'
import { asJSON, asObject, asUnknown } from 'cleaners'
import { before, describe, it } from 'mocha'
import fetch from 'node-fetch'

import {
  AMOUNT_TOO_HIGH_CODE,
  AMOUNT_TOO_LOW_CODE,
  HOUDINI_URI,
  readHoudiniFailure,
  readUsdLimit
} from '../src/swap/central/houdini'

const ETH = '6689b73ec90e45f3b3e51566'
const BTC = '6689b73ec90e45f3b3e51551'

const apiKey = process.env.HOUDINI_API_KEY ?? ''
const apiSecret = process.env.HOUDINI_API_SECRET ?? ''

const asReply = asJSON(asObject(asUnknown))

describe('Houdini quote limits', function () {
  this.timeout(30000)

  before(function () {
    if (apiKey === '' || apiSecret === '') {
      console.log('    skipped: HOUDINI_API_KEY or HOUDINI_API_SECRET is unset')
      this.skip()
    }
  })

  const cases = [
    ['a send below the minimum', '0.0001', '', AMOUNT_TOO_LOW_CODE],
    [
      'a receive below the minimum',
      '0.000001',
      '&amountType=receive&fixed=true',
      AMOUNT_TOO_LOW_CODE
    ],
    ['a send above the maximum', '100000', '', AMOUNT_TOO_HIGH_CODE]
  ] as const

  for (const [name, amount, params, code] of cases) {
    it(`names a USD bound only for ${name}`, async function () {
      const response = await fetch(
        `${HOUDINI_URI}quotes?amount=${amount}&from=${ETH}&to=${BTC}${params}`,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `${apiKey}:${apiSecret}`
          }
        }
      )
      const text = await response.text()
      console.log(`    ${response.status} ${text.slice(0, 300)}`)
      expect(response.ok, text).equals(false)

      const failure = readHoudiniFailure('quotes', response.status, text)
      expect(failure.code).equals(code)
      expect(Number(readUsdLimit(failure.message))).greaterThan(0)

      // No bound in the asset, which is why the plugin converts the USD one:
      const reply = asReply(text)
      for (const key of ['min', 'max', 'minOut', 'maxOut']) {
        expect(reply).not.to.have.property(key)
      }
    })
  }
})
