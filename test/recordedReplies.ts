import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeFetchFunction,
  EdgeFetchResponse
} from 'edge-core-js/types'

// Recorded from Edge's rates server on 2026-12-18:
import exolixReplies from './recordedReplies/exolix.json'

/** One partner response, as the files in `recordedReplies/` hold it. */
export interface RecordedReply {
  status: number
  body: unknown
}

export interface SentRequest {
  uri: string
  /** The parsed JSON body, or undefined for a request without one. */
  body: any
}

/** Picks the reply for a request, or undefined if the test expects none. */
export type ReplyRoute = (uri: string, body: any) => RecordedReply | undefined

const unexpectedRequests: string[] = []

/**
 * A `fetch` that answers from `route` and never reaches the network. Records
 * every request in `sent`, without its headers.
 */
export const makeFakeFetch = (
  route: ReplyRoute,
  sent: SentRequest[] = []
): EdgeFetchFunction => async (uri, opts) => {
  const body =
    typeof opts?.body === 'string' ? JSON.parse(opts.body) : undefined
  sent.push({ uri, body })

  const reply = route(uri, body)
  if (reply == null) {
    unexpectedRequests.push(uri)
    throw new Error(`Unexpected request to ${uri}`)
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
 * Fails if any fake `fetch` received a request its route did not answer. Run
 * it in `afterEach`: several plugins catch a failed request and carry on, so
 * the error the fake throws does not always fail the test.
 */
export const assertNoUnexpectedRequests = (): void => {
  const uris = unexpectedRequests.splice(0)
  assert.deepEqual(uris, [], 'Unexpected requests')
}

/** Plugin options that send every request to `fetch`. */
export const makeFakeOpts = (
  fetch: EdgeFetchFunction,
  initOptions: object,
  warnings: string[] = []
): EdgeCorePluginOptions => {
  const log = Object.assign(() => {}, {
    warn: (...args: unknown[]) => {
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
  const error = await promise.then(
    () => undefined,
    (error: unknown) => error
  )
  if (error instanceof Error) return error
  return assert.fail('expected the quote to fail')
}

/** Answers Edge's rates server with the row for the requested pair. */
export const routeEdgeRates: ReplyRoute = (uri, body) => {
  if (!uri.endsWith('/v2/exchangeRates')) return
  const { status, body: rates } = exolixReplies.edgeRates
  const [{ currency_pair: pair }] = body.data
  return {
    status,
    body: { data: rates.data.filter(row => row.currency_pair === pair) }
  }
}

/**
 * Replaces the global `fetch`, which some plugins use for Edge's rates
 * server. Returns a function that puts the original back.
 */
export const replaceGlobalFetch = (fetch: EdgeFetchFunction): (() => void) => {
  const original = globalThis.fetch
  globalThis.fetch = (fetch as unknown) as typeof globalThis.fetch
  return () => {
    globalThis.fetch = original
  }
}
