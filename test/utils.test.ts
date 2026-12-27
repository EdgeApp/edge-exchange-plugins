import { assert } from 'chai'
import { EdgeFetchFunction } from 'edge-core-js/types'
import { afterEach, beforeEach, describe, it } from 'mocha'

import { scaleNativeAmount } from '../src/swap/defi/bridgeless'
import { DEFAULT_RATES_SERVERS_V3 } from '../src/util/edgeServers'
import {
  fetchProvider,
  fetchUsdRate,
  makeQueryParams,
  promiseWithTimeout,
  PROVIDER_TIMEOUT_MS
} from '../src/util/utils'

describe(`makeQueryParams`, function () {
  it('simple query params', function () {
    const queryString = makeQueryParams({
      stringKey: 'value1',
      numberKey: 100,
      nullKey: null,
      boolKey: false
    })
    assert.equal(
      queryString,
      'stringKey=value1&numberKey=100&nullKey&boolKey=false&amount=1'
    )
  })
})

describe(`scaleNativeAmount`, function () {
  it('returns the same amount when decimals match', function () {
    assert.equal(scaleNativeAmount('12345', 6, 6, 'down'), '12345')
  })

  it('expands amount when destination has more decimals', function () {
    assert.equal(scaleNativeAmount('12345', 6, 18, 'down'), '12345000000000000')
  })

  it('truncates amount when destination has fewer decimals', function () {
    assert.equal(
      scaleNativeAmount('20005000000000000000', 18, 6, 'down'),
      '20005000'
    )
  })

  it('rounds up when truncated remainder is non-zero', function () {
    assert.equal(scaleNativeAmount('1234567', 6, 3, 'up'), '1235')
  })

  it('does not round up when truncated remainder is zero', function () {
    assert.equal(scaleNativeAmount('1234000', 6, 3, 'up'), '1234')
  })

  it('returns one when rounding up a tiny amount below precision', function () {
    assert.equal(scaleNativeAmount('1', 18, 6, 'up'), '1')
  })

  it('returns zero when rounding down a tiny amount below precision', function () {
    assert.equal(scaleNativeAmount('1', 18, 6, 'down'), '0')
  })
})

describe('promiseWithTimeout', function () {
  const realSetTimeout = global.setTimeout
  const realClearTimeout = global.clearTimeout
  let started: unknown[] = []
  let cleared: unknown[] = []

  beforeEach(function () {
    started = []
    cleared = []
    global.setTimeout = (((callback: () => void, ms: number) => {
      const timer = realSetTimeout(callback, ms)
      started.push(timer)
      return timer
    }) as unknown) as typeof setTimeout
    global.clearTimeout = ((timer: NodeJS.Timeout) => {
      cleared.push(timer)
      realClearTimeout(timer)
    }) as typeof clearTimeout
  })
  afterEach(function () {
    global.setTimeout = realSetTimeout
    global.clearTimeout = realClearTimeout
  })

  it('stops its timer once the promise settles', async function () {
    assert.equal(
      await promiseWithTimeout(Promise.resolve('done'), 60000),
      'done'
    )
    await promiseWithTimeout(Promise.reject(new Error('refused')), 60000).then(
      () => assert.fail('expected a rejection'),
      (error: unknown) => assert.equal(String(error), 'Error: refused')
    )
    assert.lengthOf(started, 2)
    assert.deepEqual(cleared, started)
  })
})

describe('fetchProvider', function () {
  const realSetTimeout = global.setTimeout

  // Fires the provider timeout at once, and leaves every other timer alone:
  beforeEach(function () {
    global.setTimeout = (((callback: () => void, ms: number) =>
      realSetTimeout(
        callback,
        ms === PROVIDER_TIMEOUT_MS ? 0 : ms
      )) as unknown) as typeof setTimeout
  })
  afterEach(function () {
    global.setTimeout = realSetTimeout
  })

  const getError = async (fetch: Function): Promise<string> =>
    await fetchProvider(
      'Acme quote',
      (fetch as unknown) as EdgeFetchFunction,
      'https://acme.example/quote'
    ).then(
      () => assert.fail('expected a rejection'),
      (error: unknown) => String(error)
    )

  it('names the call that timed out', async function () {
    const expected = 'Error: Acme quote timed out after 30 seconds'
    const never = async (): Promise<unknown> => await new Promise(() => {})
    assert.equal(await getError(never), expected)

    // The headers arrive, and the body never does:
    const stalled = async (): Promise<unknown> => ({
      ok: true,
      status: 200,
      text: never
    })
    assert.equal(await getError(stalled), expected)
  })

  it('passes a network error through', async function () {
    const error = await getError(async () => {
      throw new Error('socket hang up')
    })
    assert.equal(error, 'Error: socket hang up')
  })
})

describe('fetchUsdRate', function () {
  const reply = async (): Promise<unknown> => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        targetFiat: 'USD',
        crypto: [
          {
            isoDate: '2027-01-26T00:00:00.000Z',
            asset: { pluginId: 'ethereum', tokenId: null },
            rate: 3000
          }
        ],
        fiat: []
      })
  })
  const never = async (): Promise<any> => await new Promise(() => {})
  const getRate = async (fetch: Function): Promise<number | undefined> =>
    await fetchUsdRate(
      (fetch as unknown) as EdgeFetchFunction,
      DEFAULT_RATES_SERVERS_V3,
      'ethereum',
      null,
      20
    )

  it('asks the second server when the first one hangs', async function () {
    const uris: string[] = []
    const rate = await getRate(async (uri: string) => {
      uris.push(uri)
      return await (uris.length === 1 ? never() : reply())
    })
    assert.equal(rate, 3000)
    assert.lengthOf(new Set(uris), 2)
  })

  it('stops waiting for a body that never arrives', async function () {
    const error = await getRate(async () => ({
      ok: true,
      status: 200,
      text: never
    })).then(
      () => assert.fail('expected a rejection'),
      (error: unknown) => String(error)
    )
    assert.equal(error, 'Error: PROMISE_TIMEOUT')
  })
})
