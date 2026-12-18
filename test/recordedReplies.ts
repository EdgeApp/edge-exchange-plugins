import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeFetchFunction,
  EdgeFetchResponse
} from 'edge-core-js/types'

// Recorded from Edge's rates server on 2026-12-18:
import edgeRatesReplies from './recordedReplies/edgeRates.json'

/** One partner response, as the files in `recordedReplies/` hold it. */
export interface RecordedReply {
  status: number
  body: unknown
}

export interface SentRequest {
  uri: string
  /** The parsed JSON body, the raw body if it is not JSON, or undefined. */
  body: any
}

/**
 * Picks the reply for a request, or undefined if the test expects none. `body`
 * is undefined for a request without one.
 */
export type ReplyRoute = (uri: string, body?: any) => RecordedReply | undefined

/** A request's query parameters, as a plain object to compare. */
export const getQuery = ({ uri }: SentRequest): { [key: string]: string } => {
  const out: { [key: string]: string } = {}
  new URL(uri).searchParams.forEach((value, key) => {
    out[key] = value
  })
  return out
}

const unexpectedRequests: string[] = []

/**
 * A `fetch` that answers from `route` and never reaches the network. Records
 * every request in `sent`, without its headers.
 */
export const makeFakeFetch = (
  route: ReplyRoute,
  sent: SentRequest[] = []
): EdgeFetchFunction => async (uri, opts) => {
  const request: SentRequest = { uri, body: opts?.body }
  sent.push(request)

  let reply: RecordedReply
  try {
    if (typeof opts?.body === 'string') request.body = JSON.parse(opts.body)
    const found = route(uri, request.body)
    if (found == null) throw new Error('the route has no reply')
    reply = found
  } catch (error: unknown) {
    const message = `Unexpected request to ${uri}: ${String(error)}`
    unexpectedRequests.push(message)
    throw new Error(message)
  }
  const { status } = reply
  return ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => reply.body,
    text: async () => JSON.stringify(reply.body)
  } as unknown) as EdgeFetchResponse
}

/**
 * Fails if any fake `fetch` received a request its route did not answer or
 * threw on. Run it in `afterEach`: several plugins catch a failed request and
 * carry on, so the error the fake throws does not always fail the test.
 */
export const assertNoUnexpectedRequests = (): void => {
  const messages = unexpectedRequests.splice(0)
  assert.deepEqual(messages, [], 'Unexpected requests')
}

/**
 * Plugin options that send every `io` request to `fetch`. A plugin that calls
 * the global `fetch` also needs `replaceGlobalFetch`.
 *
 * `warnings` receives each `log.warn` call as one line of text.
 */
export const makeFakeOpts = (
  fetch: EdgeFetchFunction,
  initOptions: object,
  warnings: string[] = []
): EdgeCorePluginOptions => {
  const log = Object.assign(() => {}, {
    warn: (...args: unknown[]) => {
      // `String`, so that an object logged without formatting shows up as
      // `[object Object]`, which the Exolix test checks for.
      warnings.push(args.map(String).join(' '))
    },
    error: () => {}
  })
  return ({
    initOptions,
    io: { fetch, fetchCors: fetch },
    log
  } as unknown) as EdgeCorePluginOptions
}

/** The error a quote fails with. Fails the test if the quote succeeds. */
export const getQuoteError = async (
  promise: Promise<unknown>
): Promise<Error> => {
  try {
    await promise
  } catch (error: unknown) {
    if (error instanceof Error) return error
    return assert.fail(`the quote failed without an Error: ${String(error)}`)
  }
  return assert.fail('expected the quote to fail')
}

/** Answers Edge's rates server with the row for the requested pair. */
export const routeEdgeRates: ReplyRoute = (uri, body) => {
  if (!uri.endsWith('/v2/exchangeRates')) return
  const { status, body: rates } = edgeRatesReplies.rates
  const [{ currency_pair: pair }] = body.data
  const row = rates.data.find(row => row.currency_pair === pair)
  if (row == null) return
  return { status, body: { data: [row] } }
}

/**
 * Answers Edge's info server with a 404, so a plugin uses its defaults and
 * caches nothing.
 */
export const routeInfoServer: ReplyRoute = uri => {
  if (new URL(uri).pathname.startsWith('/v1/exchangeInfo/')) {
    return { status: 404, body: 'not found' }
  }
}

/**
 * Replaces the global `fetch`, which the Exolix plugin uses for Edge's rates
 * server. Returns a function that puts the original back.
 */
export const replaceGlobalFetch = (fetch: EdgeFetchFunction): (() => void) => {
  const original = globalThis.fetch
  globalThis.fetch = (fetch as unknown) as typeof globalThis.fetch
  return () => {
    globalThis.fetch = original
  }
}
