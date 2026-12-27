import { add, div, gt, max, mul, round } from 'biggystring'
import {
  EdgeCurrencyWallet,
  EdgeFetchFunction,
  EdgeFetchResponse,
  EdgeMemoOption,
  EdgeSwapRequest,
  EdgeToken,
  EdgeTokenId
} from 'edge-core-js/types'

import { EdgeSwapRequestPlugin } from '../swap/types'
import { getCodes } from './swapHelpers'
export const INFO_SERVERS = ['https://info1.edge.app', 'https://info2.edge.app']
const RATES_SERVERS = ['https://rates1.edge.app', 'https://rates2.edge.app']
const RATES_SERVERS_V3 = ['https://rates3.edge.app', 'https://rates4.edge.app']

export interface QueryParams {
  [key: string]: string | number | boolean | null
}

export const promiseWithTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number = 5000
): Promise<T> => {
  return await new Promise((resolve, reject) => {
    promise.then(v => resolve(v)).catch(e => reject(e))
    setTimeout(() => reject(new Error('PROMISE_TIMEOUT')), timeoutMs)
  })
}

/**
 * Wraps a task so that callers arriving while it runs share that run. The next
 * call after it ends starts a new one.
 */
export const shareInFlight = <T>(
  task: () => Promise<T>
): (() => Promise<T>) => {
  let running: Promise<T> | undefined
  return async () => {
    if (running == null) {
      running = task().finally(() => {
        running = undefined
      })
    }
    return await running
  }
}

//
// The routines below are based on edge-react-gui. The waterfalls differ from
// their originals there.
//

type AsyncFunction = () => Promise<any>

export async function snooze(ms: number): Promise<void> {
  return await new Promise((resolve: any) => setTimeout(() => resolve(), ms))
}

export const shuffleArray = <T>(array: T[]): T[] => {
  let currentIndex = array.length
  let temporaryValue, randomIndex

  // While there remain elements to shuffle...
  while (currentIndex !== 0) {
    // Pick a remaining element...
    randomIndex = Math.floor(Math.random() * currentIndex)
    currentIndex -= 1

    // And swap it with the current element.
    temporaryValue = array[currentIndex]
    array[currentIndex] = array[randomIndex]
    array[randomIndex] = temporaryValue
  }

  return array
}

/**
 * Runs the functions in order until one succeeds. The next one starts when the
 * current one fails, or after `timeoutMs` without an answer. A slow one stays
 * in the race, so its late answer still counts. A server that never answers
 * cannot hold a failing call open: once the last function has started, a new
 * failure gives the rest `timeoutMs` more before it is thrown. If one had failed
 * by then, the rest get what is left of `timeoutMs` per function, so the time a
 * quick failure did not use goes to them. With no failure to report, the wait is
 * as long as the functions themselves take.
 */
export async function asyncWaterfall(
  asyncFuncs: AsyncFunction[],
  timeoutMs: number = 5000
): Promise<any> {
  if (asyncFuncs.length === 0) throw new Error('No servers to ask')

  type Outcome =
    | { type: 'success'; value: unknown }
    | { type: 'failure'; index: number; error: unknown }
    | { type: 'timeout' }

  const lastIndex = asyncFuncs.length - 1
  const deadline = Date.now() + timeoutMs * asyncFuncs.length
  const running = new Map<number, Promise<Outcome>>()
  let lastError: unknown

  const startTimer = async (ms: number = timeoutMs): Promise<Outcome> => {
    await snooze(ms)
    return { type: 'timeout' }
  }

  /** Waits for the next event, and forgets a function that failed. */
  const nextOutcome = async (
    ...timers: Array<Promise<Outcome>>
  ): Promise<Outcome> => {
    const outcome = await Promise.race([...running.values(), ...timers])
    if (outcome.type === 'failure') {
      running.delete(outcome.index)
      lastError = outcome.error
    }
    return outcome
  }

  for (let index = 0; index < asyncFuncs.length; ++index) {
    running.set(
      index,
      asyncFuncs[index]().then(
        (value): Outcome => ({ type: 'success', value }),
        (error: unknown): Outcome => ({ type: 'failure', index, error })
      )
    )
    // The last function has no successor to start, so it needs no timer:
    if (index === lastIndex) break
    const timer = startTimer()
    let outcome: Outcome
    do {
      outcome = await nextOutcome(timer)
      if (outcome.type === 'success') return outcome.value
      // An earlier function that fails leaves the current one its full time:
    } while (outcome.type === 'failure' && running.has(index))
  }

  const finalTimers: Array<Promise<Outcome>> = []
  if (running.size < asyncFuncs.length) {
    finalTimers.push(startTimer(Math.max(timeoutMs, deadline - Date.now())))
  }
  while (running.size > 0) {
    const outcome = await nextOutcome(...finalTimers)
    if (outcome.type === 'success') return outcome.value
    if (outcome.type === 'timeout') break
    if (finalTimers.length === 0) finalTimers.push(startTimer())
  }
  throw lastError
}

export async function fetchWaterfall(
  fetch: EdgeFetchFunction,
  servers: string[],
  path: string,
  options?: any,
  timeout: number = 5000
): Promise<EdgeFetchResponse> {
  // The query can carry an API key, so no error message may include it:
  const [endpoint] = path.split('?')
  const funcs = servers.map(server => async () => {
    const result = await hideErrorQuery(fetch(server + '/' + path, options))
    if (typeof result !== 'object') {
      throw new Error(`Invalid return value ${endpoint} in ${server}`)
    }
    return result
  })
  return await asyncWaterfall(funcs, timeout)
}

async function multiFetch(
  fetch: EdgeFetchFunction,
  servers: string[],
  path: string,
  options?: any,
  timeout: number = 5000
): Promise<any> {
  if (servers == null) return
  return await fetchWaterfall(
    fetch,
    shuffleArray(servers),
    path,
    options,
    timeout
  )
}

export const fetchInfo = async (
  fetch: EdgeFetchFunction,
  path: string,
  options?: Object,
  timeout?: number
): Promise<any> => {
  return await multiFetch(fetch, INFO_SERVERS, path, options, timeout)
}
export const fetchRates = async (
  fetch: EdgeFetchFunction,
  path: string,
  options?: Object,
  timeout?: number
): Promise<EdgeFetchResponse> => {
  return await multiFetch(fetch, RATES_SERVERS, path, options, timeout)
}

export const fetchRatesV3 = async (
  fetch: EdgeFetchFunction,
  path: string,
  options?: Object,
  timeout?: number
): Promise<EdgeFetchResponse> => {
  return await multiFetch(fetch, RATES_SERVERS_V3, path, options, timeout)
}

export const prettyLogObject = (val: any): void =>
  console.log(JSON.stringify(val, null, 2))

export const makeQueryParams = (params: QueryParams): string => {
  // Sometimes we can round below 1 and pass a 0 amount.
  // Make sure we always request quotes with a nonzero amount, so that we can
  // grab the real minimum. The minimum will always be well above 1.
  params.amount = max(params.amount?.toString() ?? '1', '1')

  return Object.keys(params)
    .map(key => {
      const value = params[key]
      return value == null ? key : `${key}=${encodeURIComponent(value)}`
    })
    .join('&')
}

export const convertRequest = (
  request: EdgeSwapRequest
): EdgeSwapRequestPlugin => {
  const { fromCurrencyCode, toCurrencyCode } = getCodes(request)

  const out: EdgeSwapRequestPlugin = {
    ...request,
    fromCurrencyCode,
    toCurrencyCode
  }
  return out
}

export async function getAddress(
  wallet: EdgeCurrencyWallet,
  requiredAddressType?: string
): Promise<string> {
  const allAddresses = await wallet.getAddresses({
    tokenId: null
  })

  if (requiredAddressType != null) {
    const address = allAddresses.find(
      address => address.addressType === requiredAddressType
    )
    if (address != null) return address.publicAddress
    else throw new Error(`No address of type ${requiredAddressType}`)
  }

  const segwitAddress = allAddresses.find(
    address => address.addressType === 'segwitAddress'
  )

  if (allAddresses.length === 0) {
    throw new Error(`No address for ${wallet.currencyInfo.pluginId}`)
  }
  return (segwitAddress ?? allAddresses[0]).publicAddress
}

export const hexToDecimal = (hex: string): string => {
  if (hex.startsWith('0x')) {
    return add(hex, '0')
  } else {
    return add(`0x${hex}`, '0')
  }
}

const pluginIdMemoTypes: { [pluginId: string]: EdgeMemoOption['type'] } = {
  ripple: 'number',
  stellar: 'number',
  zano: 'hex'
}
export const memoType = (pluginId: string): EdgeMemoOption['type'] => {
  return pluginIdMemoTypes[pluginId] ?? 'text'
}

/**
 * Find the minimum native swap amount that succeeds.
 *
 * Strategy:
 * 1) Exponential search upward from a starting native amount to find a
 *    successful upper bound.
 * 2) Binary search between the last failing amount and the first
 *    successful amount to find the minimum working native amount.
 */
export async function findMinimumSwapAmount({
  startingNativeAmount,
  expandIterations = 10,
  maxIterations = 20,
  quoteTester
}: {
  startingNativeAmount?: string
  /** Max doubling steps to find an upper bound */
  expandIterations?: number
  /** Max bisection steps between bounds */
  maxIterations?: number
  /** Returns true if quote succeeds */
  quoteTester: (nativeAmount: string) => Promise<boolean>
}): Promise<string | undefined> {
  // Ensure a sane starting point >= 1
  let amount = startingNativeAmount?.toString() ?? '1'

  // 1) Exponential search to find a successful upper bound
  let lowFail = '0'
  let highSuccess: string | undefined
  for (let i = 0; i < expandIterations; i++) {
    const ok = await quoteTester(amount).catch(() => false)
    if (ok) {
      highSuccess = amount
      break
    }
    lowFail = amount
    amount = mul(amount, '2')
  }

  if (highSuccess == null) {
    // Could not find any working amount in expansion phase
    return undefined
  }

  // 2) Binary search between (lowFail, highSuccess]
  let low = lowFail
  let high = highSuccess
  let lastWorkingAmount: string | undefined = highSuccess

  for (let i = 0; i < maxIterations && gt(high, low); i++) {
    const mid = round(div(add(low, high), '2'), 0)
    if (await quoteTester(mid).catch(() => false)) {
      lastWorkingAmount = mid
      high = mid
    } else {
      // Exclude failing mid to avoid infinite loops
      low = add(mid, '1')
    }
  }

  return lastWorkingAmount
}

export function getTokenMultiplier(
  wallet: EdgeCurrencyWallet,
  tokenId: EdgeTokenId
): string {
  const currencyInfo = wallet.currencyInfo
  const allTokens = wallet.currencyConfig.allTokens
  if (tokenId == null) {
    for (const denomination of currencyInfo.denominations) {
      if (denomination.name === currencyInfo.currencyCode) {
        return denomination.multiplier
      }
    }
  } else {
    const token: EdgeToken | undefined = allTokens[tokenId]
    if (token != null) {
      for (const denomination of token.denominations) {
        if (denomination.name === token.currencyCode) {
          return denomination.multiplier
        }
      }
    }
  }

  return '1'
}
export function denominationToNative(
  wallet: EdgeCurrencyWallet,
  denominatedAmount: string,
  tokenId: EdgeTokenId
): string {
  const multiplier = getTokenMultiplier(wallet, tokenId)
  return mul(denominatedAmount, multiplier)
}
export function nativeToDenomination(
  wallet: EdgeCurrencyWallet,
  nativeAmount: string,
  tokenId: EdgeTokenId
): string {
  const multiplier = getTokenMultiplier(wallet, tokenId)
  return div(nativeAmount, multiplier, multiplier.length)
}

/**
 * Drops the query from any URL that the promise's error quotes, since it can
 * hold an API key. An error that quotes none is thrown as it is.
 */
export async function hideErrorQuery<T>(promise: Promise<T>): Promise<T> {
  return await promise.catch((error: unknown) => {
    const message = errorMessage(error)
    const safeMessage = message.replace(/(https?:\/\/[^\s?]+)\?\S*/g, '$1')
    throw safeMessage === message ? error : new Error(safeMessage)
  })
}

/** The text of anything thrown, which need not be an `Error`. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
