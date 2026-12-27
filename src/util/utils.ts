import { add, div, gt, max, mul, round } from 'biggystring'
import { asJSON } from 'cleaners'
import {
  EdgeCurrencyWallet,
  EdgeFetchFunction,
  EdgeFetchOptions,
  EdgeFetchResponse,
  EdgeMemoOption,
  EdgeSwapRequest,
  EdgeToken,
  EdgeTokenId
} from 'edge-core-js/types'

import { asV3RatesParams, EdgeSwapRequestPlugin } from '../swap/types'
import { getCodes } from './swapHelpers'

export interface QueryParams {
  [key: string]: string | number | boolean | null
}

/**
 * How long a provider gets to answer one quote or order call. A provider that
 * never answers must fail its own quote, not hold up the whole request.
 */
export const PROVIDER_TIMEOUT_MS = 30000

export const promiseWithTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number = 5000
): Promise<T> => {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('PROMISE_TIMEOUT')),
      timeoutMs
    )
    promise.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

export interface ProviderReply {
  ok: boolean
  status: number
  text: string
}

/**
 * Makes one provider call and reads its body, all within
 * `PROVIDER_TIMEOUT_MS`. A provider can also stall after sending its headers,
 * so the body counts against the same limit. The `callName`, such as
 * "NYM quote", names the call in the timeout error, which core logs.
 */
export const fetchProvider = async (
  callName: string,
  fetch: EdgeFetchFunction,
  uri: string,
  init?: EdgeFetchOptions
): Promise<ProviderReply> => {
  const readReply = async (): Promise<ProviderReply> => {
    const response = await fetch(uri, init)
    const text = await response.text()
    return { ok: response.ok, status: response.status, text }
  }
  return await promiseWithTimeout(readReply(), PROVIDER_TIMEOUT_MS).catch(
    (error: unknown) => {
      if (error instanceof Error && error.message === 'PROMISE_TIMEOUT') {
        throw new Error(
          `${callName} timed out after ${PROVIDER_TIMEOUT_MS / 1000} seconds`
        )
      }
      throw error
    }
  )
}

//
// All routines below borrowed verbatim from edge-react-gui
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

export async function asyncWaterfall(
  asyncFuncs: AsyncFunction[],
  timeoutMs: number = 5000
): Promise<any> {
  let pending = asyncFuncs.length
  const promises: Array<Promise<any>> = []
  for (const func of asyncFuncs) {
    const index = promises.length
    promises.push(
      func().catch(e => {
        e.index = index
        throw e
      })
    )
    if (pending > 1) {
      promises.push(
        new Promise((resolve, reject) => {
          snooze(timeoutMs)
            .then(() => {
              resolve('async_waterfall_timed_out')
            })
            .catch(e => reject(e))
        })
      )
    }
    try {
      const result = await Promise.race(promises)
      if (result === 'async_waterfall_timed_out') {
        const p = promises.pop()
        p?.then().catch()
        --pending
      } else {
        return result
      }
    } catch (e: any) {
      const i = e.index
      promises.splice(i, 1)
      const p = promises.pop()
      p?.then().catch()
      --pending
      if (pending === 0) {
        throw e
      }
    }
  }
}

export async function fetchWaterfall(
  fetch: EdgeFetchFunction,
  servers: readonly string[],
  path: string,
  options?: any,
  timeout: number = 5000
): Promise<EdgeFetchResponse> {
  const funcs = servers.map(server => async () => {
    const result = await fetch(server + '/' + path, options)
    if (typeof result !== 'object') {
      const msg = `Invalid return value ${path} in ${server}`
      throw new Error(msg)
    }
    return result
  })
  return await asyncWaterfall(funcs, timeout)
}

async function multiFetch(
  fetch: EdgeFetchFunction,
  servers: readonly string[],
  path: string,
  options?: EdgeFetchOptions,
  timeout: number = 5000
): Promise<any> {
  // An empty waterfall would resolve undefined, failing later at `.ok`:
  if (servers.length === 0) throw new Error(`No servers for ${path}`)
  // shuffleArray works in place, and `servers` is a plugin's init option or
  // a shared default list, so shuffle a copy:
  return await fetchWaterfall(
    fetch,
    shuffleArray([...servers]),
    path,
    options,
    timeout
  )
}

// The Edge server helpers. `servers` has no default, so every call names its
// list, and a new call site cannot silently skip the plugin's
// `edgeServersOf` options:

export const fetchInfo = async (
  fetch: EdgeFetchFunction,
  servers: readonly string[],
  path: string,
  options?: EdgeFetchOptions,
  timeout?: number
): Promise<any> => {
  return await multiFetch(fetch, servers, path, options, timeout)
}
export const fetchRates = async (
  fetch: EdgeFetchFunction,
  servers: readonly string[],
  path: string,
  options?: EdgeFetchOptions,
  timeout?: number
): Promise<EdgeFetchResponse> => {
  return await multiFetch(fetch, servers, path, options, timeout)
}

export const fetchRatesV3 = async (
  fetch: EdgeFetchFunction,
  servers: readonly string[],
  path: string,
  options?: EdgeFetchOptions,
  timeout?: number
): Promise<EdgeFetchResponse> => {
  return await multiFetch(fetch, servers, path, options, timeout)
}

/**
 * The current USD price of one whole coin, or undefined when the rates servers
 * have none. `serverTimeoutMs` is how long one server gets before the next is
 * asked too, and the whole lookup, body included, gets room for all of them.
 */
export const fetchUsdRate = async (
  fetch: EdgeFetchFunction,
  servers: readonly string[],
  pluginId: string,
  tokenId: EdgeTokenId,
  serverTimeoutMs: number = 5000
): Promise<number | undefined> => {
  const readRate = async (): Promise<number | undefined> => {
    const response = await fetchRatesV3(
      fetch,
      servers,
      'v3/rates',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetFiat: 'USD',
          crypto: [
            { isoDate: new Date().toISOString(), asset: { pluginId, tokenId } }
          ],
          fiat: []
        })
      },
      serverTimeoutMs
    )
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`Rates server error ${response.status}: ${text}`)
    }
    const rate = asJSON(asV3RatesParams)(text).crypto[0]?.rate
    return rate != null && rate > 0 ? rate : undefined
  }
  return await promiseWithTimeout(
    readRate(),
    serverTimeoutMs * (servers.length + 1)
  )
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
