import { assert } from 'chai'
import { EdgeFetchFunction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { scaleNativeAmount } from '../src/swap/defi/bridgeless'
import {
  asyncWaterfall,
  fetchWaterfall,
  makeQueryParams,
  snooze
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

describe('fetchWaterfall', function () {
  it('keeps the query out of its error message', async function () {
    const badFetch = ((async () => 'text') as unknown) as EdgeFetchFunction
    const message = await fetchWaterfall(
      badFetch,
      ['https://example.com'],
      'basic/swap?apiKey=secret'
    ).catch((error: unknown) => String(error))
    assert.equal(
      message,
      'Error: Invalid return value basic/swap in https://example.com'
    )
  })

  it('keeps the query out of a failed request', async function () {
    // The wording of node-fetch, which quotes the whole URL:
    const badFetch = ((async (uri: string) => {
      throw new Error(`request to ${uri} failed, reason: ENOTFOUND`)
    }) as unknown) as EdgeFetchFunction
    const message = await fetchWaterfall(
      badFetch,
      ['https://example.com'],
      'basic/swap?apiKey=secret&amount=1'
    ).catch((error: unknown) => String(error))
    assert.equal(
      message,
      'Error: request to https://example.com/basic/swap failed, reason: ENOTFOUND'
    )
  })

  it('passes on an error that quotes no query', async function () {
    const failure = new TypeError('Network request failed')
    const badFetch = ((async () => {
      throw failure
    }) as unknown) as EdgeFetchFunction
    const error = await fetchWaterfall(
      badFetch,
      ['https://example.com'],
      'pools?apiKey=secret'
    ).catch((error: unknown) => error)
    assert.equal(error, failure)
  })
})

describe('asyncWaterfall', function () {
  const answer = (ms: number, value: string) => async (): Promise<string> => {
    await snooze(ms)
    return value
  }
  const fail = (ms: number, message: string) => async (): Promise<string> => {
    await snooze(ms)
    throw new Error(message)
  }
  const hung = async (): Promise<string> => await new Promise(() => {})
  const outcome = async (
    asyncFuncs: Array<() => Promise<string>>
  ): Promise<string> =>
    await asyncWaterfall(asyncFuncs, 20).catch((error: unknown) =>
      String(error)
    )

  it('returns the first answer without starting the next', async function () {
    let started = false
    const second = async (): Promise<string> => {
      started = true
      return 'second'
    }
    assert.equal(await outcome([answer(0, 'first'), second]), 'first')
    assert.equal(started, false)
  })

  it('starts the next function when one fails', async function () {
    assert.equal(await outcome([fail(0, 'a'), answer(0, 'second')]), 'second')
  })

  it('starts the next function when one is slow', async function () {
    assert.equal(await outcome([answer(1000, 'a'), answer(0, 'b')]), 'b')
  })

  /**
   * Two functions where the first settles only after the second has started,
   * which holds the order on a loaded machine.
   */
  const slowThen = (
    first: () => Promise<string>,
    second: () => Promise<string>
  ): Array<() => Promise<string>> => {
    let markStarted: () => void = () => {}
    const secondStarted = new Promise<void>(resolve => {
      markStarted = resolve
    })
    return [
      async () => {
        await secondStarted
        return await first()
      },
      async () => {
        markStarted()
        return await second()
      }
    ]
  }

  it('keeps a slow function when a later one fails', async function () {
    const asyncFuncs = slowThen(answer(10, 'slow'), fail(0, 'b'))
    assert.equal(await outcome(asyncFuncs), 'slow')
  })

  it('keeps a later function when a slow one fails', async function () {
    const asyncFuncs = slowThen(fail(0, 'a'), answer(10, 'later'))
    assert.equal(await outcome(asyncFuncs), 'later')
  })

  it('throws the last failure once every function has failed', async function () {
    const asyncFuncs = slowThen(fail(10, 'slow'), fail(0, 'b'))
    assert.equal(await outcome(asyncFuncs), 'Error: slow')
  })

  it('gives up on a hung function once the last one fails', async function () {
    assert.equal(await outcome([hung, fail(0, 'b')]), 'Error: b')
  })

  it('gives up on a hung last function once a slow one fails', async function () {
    const asyncFuncs = slowThen(fail(0, 'a'), hung)
    assert.equal(await outcome(asyncFuncs), 'Error: a')
  })

  it('gives up on a hung last function after an earlier failure', async function () {
    assert.equal(await outcome([fail(0, 'a'), hung]), 'Error: a')
  })

  it('gives the last function the time an early failure left', async function () {
    // The answer takes longer than one limit, and less than two:
    const asyncFuncs = [fail(0, 'a'), answer(300, 'second')]
    assert.equal(await asyncWaterfall(asyncFuncs, 200), 'second')
  })

  it('leaves the current function its time when an earlier one fails', async function () {
    let thirdStarted = false
    const third = async (): Promise<string> => {
      thirdStarted = true
      return 'third'
    }
    // A long limit, which the second answers well within:
    const [first, second] = slowThen(fail(0, 'a'), answer(50, 'second'))
    const asyncFuncs = [first, second, third]
    const result = await asyncWaterfall(asyncFuncs, 300)
    assert.equal(result, 'second')
    assert.equal(thirdStarted, false)
  })

  it('fails on an empty list', async function () {
    assert.equal(await outcome([]), 'Error: No servers to ask')
  })
})
