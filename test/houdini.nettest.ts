/**
 * Live contract tests for Houdini's partner API (read-only: token lookups and
 * quotes; no order is created).
 *
 * Env vars: HOUDINI_API_KEY and HOUDINI_API_SECRET. Without them the keyed
 * cases skip with a printed reason.
 *
 * Budget: Houdini allows 5 quotes a minute on a partner key, and this file
 * makes 7 keyed quote calls, so run it at most once a minute. The case that
 * makes two of them waits out a 429 when the key's minute is spent.
 *
 * Pins the odd-input catalog entries "Houdini partner API: per-route order
 * failures on the Stealth quote path" (every failed reply reads as Houdini's
 * error envelope, so the user sees Houdini's reason and never a request URL),
 * "Houdini partner API: amounts echoed as JSON doubles" (a wei-precise amount
 * comes back as the double the request parses to) and "Houdini partner API: a
 * quote leaves out routes below their minimum" (the real quote of a max swap
 * cannot name the minimum its fee took it under).
 */
import { lte, max, mul, toFixed } from 'biggystring'
import { expect } from 'chai'
import { asArray, asJSON } from 'cleaners'
import { describe, it } from 'mocha'

import {
  asHoudiniQuote,
  asHoudiniQuotesResponse,
  asHoudiniToken,
  asHoudiniTokensResponse,
  floatToDecimalString,
  HOUDINI_URI,
  readHoudiniFailure
} from '../src/swap/central/houdini'
import { snooze } from '../src/util/utils'

const ETH = '6689b73ec90e45f3b3e51566'
const POL = '6689b73ec90e45f3b3e51559'
const BTC = '6689b73ec90e45f3b3e51551'

const apiKey = process.env.HOUDINI_API_KEY ?? ''
const apiSecret = process.env.HOUDINI_API_SECRET ?? ''

interface LiveReply {
  status: number
  ok: boolean
  text: string
}

async function getHoudini(
  path: string,
  authorization: string
): Promise<LiveReply> {
  const response = await fetch(HOUDINI_URI + path, {
    headers: {
      Accept: 'application/json',
      Authorization: authorization
    }
  })
  return {
    status: response.status,
    ok: response.ok,
    text: await response.text()
  }
}

/** Asserts a failed reply reads as Houdini's envelope, with no URL in it. */
function expectEnvelope(endpoint: string, reply: LiveReply): string {
  const failure = readHoudiniFailure(endpoint, reply.status, reply.text)
  expect(failure.fromEnvelope, reply.text).equals(true)
  expect(failure.message).does.not.contain('http')
  return failure.message
}

describe('Houdini partner API', function () {
  this.timeout(30000)

  const keyed = (): boolean => {
    if (apiKey !== '' && apiSecret !== '') return true
    console.log('    skipped: HOUDINI_API_KEY or HOUDINI_API_SECRET is not set')
    this.ctx.skip()
    return false
  }
  const authorization = (): string => `${apiKey}:${apiSecret}`

  it('lists the ETH and POL mainnet tokens the quote path resolves', async function () {
    if (!keyed()) return
    for (const [chain, id] of [
      ['ethereum', ETH],
      ['polygon', POL]
    ]) {
      const reply = await getHoudini(
        `tokens?chain=${chain}&mainnet=true&pageSize=100`,
        authorization()
      )
      expect(reply.status, reply.text).equals(200)
      const { tokens } = asJSON(asHoudiniTokensResponse)(reply.text)
      const ids = asArray(asHoudiniToken)(tokens).map(token => token.id)
      expect(ids).to.include(id)
    }
  })

  it('answers each QA fixed-receive amount with quotes or its envelope', async function () {
    // Amounts near Houdini's private minimum, where the route mix changes.
    if (!keyed()) return
    for (const amount of ['687.28', '916.36', '1145.45']) {
      const reply = await getHoudini(
        `quotes?amount=${amount}&from=${ETH}&to=${POL}&amountType=receive&fixed=true`,
        authorization()
      )
      if (reply.ok) {
        // The plugin reads a list of nothing but unreadable rows as a broken
        // reply, so no ordinary row may fail the cleaner:
        const quotes = asArray(asHoudiniQuote)(
          asJSON(asHoudiniQuotesResponse)(reply.text).quotes
        )
        for (const quote of quotes) {
          expect(quote.quoteId).not.equals('')
          expect(quote.amountOut).greaterThan(0)
          // The plugin takes no receive-priced route without a send amount:
          expect(quote.amountIn, reply.text).greaterThan(0)
        }
        const privateCount = quotes.filter(quote => quote.type === 'private')
          .length
        console.log(
          `    ${amount} POL: ${quotes.length} quotes, ${privateCount} private`
        )
      } else {
        const message = expectEnvelope('quotes', reply)
        console.log(`    ${amount} POL: ${reply.status} ${message}`)
      }
    }
  })

  it('echoes a wei-precise send amount as the double the request parses to', async function () {
    // A max swap sends every wei of the balance. Houdini echoes amounts as
    // JSON doubles, so 18 decimals come back rounded: the plugin's deposit
    // check must compare the echo with the request's double, not its digits.
    if (!keyed()) return
    const amount = '0.021056825373598826'
    const reply = await getHoudini(
      `quotes?amount=${amount}&from=${ETH}&to=${BTC}`,
      authorization()
    )
    expect(reply.status, reply.text).equals(200)
    const { quotes } = asJSON(asHoudiniQuotesResponse)(reply.text)
    const echoes = asArray(asHoudiniQuote)(quotes)
      .map(quote => quote.amountIn)
      .filter((amountIn): amountIn is number => amountIn != null)
    expect(echoes.length, reply.text).greaterThan(0)
    for (const amountIn of echoes) expect(amountIn).equals(Number(amount))
    console.log(`    ${amount} ETH echoed as ${String(echoes[0])}`)
  })

  it('reads a quote for an unknown token as its envelope', async function () {
    if (!keyed()) return
    const reply = await getHoudini(
      `quotes?amount=1&from=000000000000000000000000&to=${POL}&amountType=send`,
      authorization()
    )
    expect(reply.ok, reply.text).equals(false)
    console.log(`    ${reply.status} ${expectEnvelope('quotes', reply)}`)
  })

  it('leaves out of a quote every route whose minimum is above the amount', async function () {
    // The plugin keeps the smallest minimum from a max swap's sizing pass,
    // because the quote for the amount less the fee no longer lists it.
    this.timeout(100000)
    if (!keyed()) return
    const quoteMinimums = async (amount: string): Promise<number[]> => {
      const path = `quotes?amount=${amount}&from=${ETH}&to=${BTC}`
      let reply = await getHoudini(path, authorization())
      if (reply.status === 429) {
        await snooze(61000)
        reply = await getHoudini(path, authorization())
      }
      expect(reply.status, reply.text).equals(200)
      return asArray(asHoudiniQuote)(
        asJSON(asHoudiniQuotesResponse)(reply.text).quotes
      )
        .map(quote => quote.min)
        .filter((min): min is number => min != null)
    }

    const above = await quoteMinimums('0.05')
    // Some route has to be ruled out for the second quote to prove anything:
    expect(above.length).greaterThan(0)
    const highest = above
      .map(floatToDecimalString)
      .reduce((a, b) => max(a, b), '0')
    const amount = toFixed(mul(highest, '0.9'), 0, 8)
    const below = await quoteMinimums(amount)
    for (const min of below) {
      expect(lte(floatToDecimalString(min), amount), String(min)).equals(true)
    }
    console.log(
      `    0.05 ETH: ${above.length} minimums, ${amount} ETH: ${below.length}`
    )
  })

  it('reads rejected credentials as its envelope', async function () {
    const reply = await getHoudini(
      `quotes?amount=0.1&from=${ETH}&to=${POL}&amountType=send`,
      'not-a-key:not-a-secret'
    )
    expect(reply.ok, reply.text).equals(false)
    console.log(`    ${reply.status} ${expectEnvelope('quotes', reply)}`)
  })
})
