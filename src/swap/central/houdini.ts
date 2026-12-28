import { add, ceil, floor, gt, lt, mul } from 'biggystring'
import {
  asArray,
  asBoolean,
  asDate,
  asEither,
  asJSON,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
  Cleaner
} from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeFetchResponse,
  EdgeMemo,
  EdgeSpendInfo,
  EdgeSwapApproveOptions,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeSwapResult,
  EdgeTokenId,
  EdgeTxAction,
  SwapAboveLimitError,
  SwapBelowLimitError,
  SwapCurrencyError
} from 'edge-core-js/types'

import {
  checkInvalidTokenIds,
  ensureInFuture,
  getMaxSwappable,
  InvalidTokenIds,
  makeSwapPluginQuote,
  SwapOrder
} from '../../util/swapHelpers'
import {
  asyncWaterfall,
  convertRequest,
  denominationToNative,
  errorMessage,
  getAddress,
  INFO_SERVERS,
  memoType,
  nativeToDenomination,
  promiseWithTimeout,
  shareInFlight,
  shuffleArray,
  snooze
} from '../../util/utils'
import {
  asNumberString,
  EdgeSwapRequestPlugin,
  EdgeTxActionSwapPlugin,
  StringMap
} from '../types'
import { asOptionalBlank } from './changenow'

const pluginId = 'houdini'

export const swapInfo: EdgeSwapInfo = {
  pluginId,
  isDex: false,
  displayName: 'HoudiniSwap',
  supportEmail: 'support@houdiniswap.com'
}

// Houdini's v2 partner API. Note the auth header is `Authorization: <key>:<secret>`
// (no `Bearer`); every endpoint returns 402 without it.
const asInitOptions = asObject({
  apiKey: asString,
  apiSecret: asString
})

// The order status page is on the app host, keyed by a query parameter. The
// marketing site (houdiniswap.com) has no order route.
const orderUri = 'https://app.houdiniswap.com/order-details?houdiniId='
export const HOUDINI_URI = 'https://api-partner.houdiniswap.com/v2/'

// Houdini quotes/exchanges are keyed by an opaque token id, so destination
// addresses pass straight through. Zcash is the lone exception: Houdini only
// accepts transparent `t1` addresses, mirroring how ChangeNow special-cases it.
const addressTypeMap: StringMap = {
  zcash: 'transparentAddress'
}

/**
 * Houdini's own validation for a Zcash payout address. Anything else (a
 * unified `u1` or a Sapling `zs` address) fails the order request.
 */
const ZCASH_TRANSPARENT_ADDRESS = /^t1[1-9A-HJ-NP-Za-km-z]{33}$/

/**
 * A swap-to-address destination arrives as a core-built synthetic wallet whose
 * id carries this prefix. Synthetic wallets hold the caller's destination
 * addresses (already validated by the caller), first entry being the caller's
 * preferred payout address, and they may expose destination memos through a
 * `getMemos` method. A chain that needs a specific address type takes it from
 * the list instead (see `getPayoutAddress`).
 */
const SYNTHETIC_WALLET_ID_PREFIX = 'synthetic://'

/**
 * Assets this plugin refuses outright. Empty: the info server's asset table
 * (see `asHoudiniAssetTable`) is the authority on what the provider serves,
 * and anything absent from it already declines before any Houdini call. The
 * shared blocked-token defaults still apply.
 */
const INVALID_TOKEN_IDS: InvalidTokenIds = { from: {}, to: {} }

interface SyntheticDestinationMethods {
  getMemos?: () => Promise<EdgeMemo[]>
}

/**
 * Reads the destination memos (e.g. an XRP destination tag) off a core-built
 * synthetic destination wallet. Real wallets have no `getMemos`; their payout
 * goes to the user's own address, which needs no tag.
 */
async function getDestinationMemos(
  toWallet: EdgeCurrencyWallet
): Promise<EdgeMemo[]> {
  const synthetic = toWallet as EdgeCurrencyWallet & SyntheticDestinationMethods
  if (synthetic.getMemos == null) return []
  // Called on the wallet rather than destructured first: the destination is a
  // bridged object, and a bridge proxy's methods need their receiver to route
  // the call. Every other wallet call in this plugin reads the same way.
  return await synthetic.getMemos()
}

/**
 * The payout address. A real wallet must hold the address type Houdini needs
 * for its chain. A synthetic destination holds whatever the caller passed: a
 * pasted address alone, or a picked wallet's full address list. The needed
 * type wins when the list carries it, and the first entry is used otherwise.
 */
async function getPayoutAddress(
  toWallet: EdgeCurrencyWallet,
  isSyntheticDestination: boolean
): Promise<string> {
  const addressType = addressTypeMap[toWallet.currencyInfo.pluginId]
  if (!isSyntheticDestination) {
    return await getAddress(toWallet, addressType)
  }

  const addresses = await toWallet.getAddresses({ tokenId: null })
  if (addresses.length === 0) {
    throw new Error(`No address for ${toWallet.currencyInfo.pluginId}`)
  }
  const typedAddress = addresses.find(
    address => address.addressType === addressType
  )
  return (typedAddress ?? addresses[0]).publicAddress
}

const asNonEmptyString: Cleaner<string> = raw => {
  const text = asString(raw)
  if (text === '') throw new TypeError('Expected a non-empty string')
  return text
}

/**
 * The assets Houdini can route, as the Edge info server publishes them at
 * `v1/houdiniAssets`: the provider's id for each chain's coin and tokens,
 * keyed by Edge pluginId and tokenId. The info server builds this from
 * Houdini's catalogue every hour, so the plugin never has to translate an Edge
 * asset into a Houdini one itself.
 *
 * A chain without a `coin` lists tokens only (Houdini serves no native coin
 * there). The id rides in an object so the info server can add fields without
 * breaking a plugin that predates them. A malformed entry reads as `null`,
 * which tells it apart from an absent one, and declines that asset alone.
 */
const asHoudiniAssetId = asObject({ houdiniId: asNonEmptyString })
type HoudiniAssetId = ReturnType<typeof asHoudiniAssetId>
const asAssetEntry: Cleaner<HoudiniAssetId | null> = raw =>
  asMaybe(asHoudiniAssetId)(raw) ?? null
export const asHoudiniAssetTable = asObject(
  asMaybe(
    asObject({
      coin: asOptional(asAssetEntry),
      tokens: asObject(asAssetEntry)
    })
  )
)
type HoudiniAssetTable = ReturnType<typeof asHoudiniAssetTable>
/** Reads a reply's text, or answers `undefined` when it holds no table. */
const asMaybeAssetTableReply = asMaybe(asJSON(asHoudiniAssetTable))
/** One info server's table, with the names of the entries it got wrong. */
interface AssetTableReply {
  table: HoudiniAssetTable
  malformed: string[]
}
/** How many malformed entries one log line names. */
const MALFORMED_NAMES_MAX = 10

export const ASSET_TABLE_PATH = 'v1/houdiniAssets'
/**
 * How long a loaded table is used before it is fetched again. Houdini lists,
 * renames and delists assets, so the table expires like any other catalogue
 * (`.cursor/BUGBOT.md` `catalog-cache-expiry`). The info server itself only
 * refreshes hourly, so ten minutes costs little.
 */
const ASSET_TABLE_TTL_MS = 10 * 60 * 1000
/**
 * How long a stale table is kept after a failed refresh before the next
 * attempt, so an info server outage is not asked again on every quote.
 */
const ASSET_TABLE_RETRY_MS = 60 * 1000
/**
 * The limit on a whole load, body included. `asyncWaterfall` gives the first
 * server 5 seconds before it asks the second, so this leaves the second as long.
 */
const ASSET_TABLE_TIMEOUT_MS = 10 * 1000
/** How much of a refused info server reply goes to the log. */
const REFUSED_REPLY_MAX = 200

/**
 * The provider's id for an Edge asset, or `undefined` when the table does not
 * list it. Own-property lookups only: a pluginId or tokenId such as
 * `constructor` must not resolve to something on the object prototype.
 */
export function findHoudiniId(
  table: HoudiniAssetTable,
  pluginId: string,
  tokenId: EdgeTokenId
): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(table, pluginId)) return
  const chain = table[pluginId]
  if (chain == null) return
  if (tokenId == null) return chain.coin?.houdiniId
  if (!Object.prototype.hasOwnProperty.call(chain.tokens, tokenId)) return
  return chain.tokens[tokenId]?.houdiniId
}

const asHoudiniQuote = asObject({
  quoteId: asString,
  type: asString,
  amountOut: asNumber,
  amountIn: asOptional(asNumber),
  min: asOptional(asNumber),
  max: asOptional(asNumber),
  minOut: asOptional(asNumber),
  maxOut: asOptional(asNumber),
  validUntil: asOptional(asString),
  /** On a dex route: whether a token approval must be signed first. */
  requiresApproval: asOptional(asBoolean)
})

type HoudiniQuote = ReturnType<typeof asHoudiniQuote>

export const asHoudiniQuotesResponse = asObject({
  quotes: asArray(asMaybe(asHoudiniQuote))
})

/**
 * The API's error envelope. `message` is human-readable, EXCEPT on a
 * `VALIDATION_ERROR`, where it is the generic "Validation Failed" and the
 * actionable text (an expired quote, a rejected address) sits under
 * `fields.<name>.message`.
 */
const asHoudiniApiError = asMaybe(
  asJSON(
    asObject({
      message: asString,
      // The machine-readable half of the envelope (`VALIDATION_ERROR`,
      // `STATIC_DEPOSIT_IN_USE`, `ADDRESS_TO_IN_DEPOSIT_LOG`). Read through
      // `asNumberString` because a provider that returns amounts as either a
      // number or a string usually does the same with codes.
      code: asOptional(asNumberString),
      fields: asOptional(
        asObject(asMaybe(asObject({ message: asString }).withRest))
      )
    }).withRest
  )
)

interface HoudiniFailure {
  /**
   * The API's machine-readable error code, or `undefined` when the body is not
   * the error envelope. Classification reads THIS rather than searching the
   * raw response text: a code that also appears inside a human-readable
   * message would match a substring test on a body that means something else.
   */
  code: string | undefined
  /** What to report: the API's own reason, or the status and raw body. */
  message: string
}

/**
 * Reads a failed response body once. The message is the most specific
 * human-readable reason the error envelope carries: field messages win over
 * the top-level one, which is generic exactly when they are present. A body
 * that is not the envelope reports `endpoint`, the status and the raw text.
 */
function readHoudiniFailure(
  endpoint: string,
  status: number,
  text: string
): HoudiniFailure {
  const apiError = asHoudiniApiError(text)
  if (apiError == null) {
    return {
      code: undefined,
      message: `Houdini ${endpoint} returned ${status}: ${text}`
    }
  }

  // The API can report one failure under several keys (`body.addressTo` and
  // `addressTo`), so each distinct message is reported once:
  const fieldMessages = Object.values(apiError.fields ?? {})
    .map(field => field?.message)
    .filter((message): message is string => message != null && message !== '')
    .filter((message, index, messages) => messages.indexOf(message) === index)
  const reason =
    fieldMessages.length > 0 ? fieldMessages.join('; ') : apiError.message
  return { code: apiError.code, message: `HoudiniSwap: ${reason}` }
}

/**
 * The error a failed call throws. The two codes that name a side of the limit
 * become Edge's limit errors. Those hold a bound in the asset's own units, and
 * Houdini states its bound in USD ("minimum is 60 USD"), so a message with a
 * figure in it is thrown as is: the app shows it, and the user learns the
 * bound. `SWAP_AMOUNT_IS_OUT_OF_BOUNDS` does not say which bound was crossed,
 * so it keeps the API's own message too.
 */
function makeHoudiniError(
  failure: HoudiniFailure,
  direction: 'from' | 'to'
): Error {
  if (/\d/.test(failure.message)) return new Error(failure.message)
  switch (failure.code) {
    case 'AMOUNT_TOO_LOW':
      return new SwapBelowLimitError(swapInfo, undefined, direction)
    case 'QUOTE_OVER_LIMIT':
      return new SwapAboveLimitError(swapInfo, undefined, direction)
    default:
      return new Error(failure.message)
  }
}

/**
 * The 429 envelope, per Houdini's rate-limits-and-tiers doc. `retryAfter` is
 * in seconds and names the earliest moment the window reopens.
 */
const asHoudiniRateLimitError = asMaybe(
  asJSON(
    asObject({
      type: asValue('RATE_LIMIT_EXCEEDED'),
      retryAfter: asOptional(asNumber),
      limit: asOptional(asNumber),
      windowMs: asOptional(asNumber)
    }).withRest
  )
)

// Backoff for a rate-limited call. Houdini is an aggregator whose per-pair
// availability fluctuates, so a 429 must never be mistaken for a missing
// route: the call is retried behind `retryAfter` and, once the retries are
// spent, fails with a message that says rate limit rather than unavailable.
const RATE_LIMIT_MAX_RETRIES = 3
const RATE_LIMIT_MIN_DELAY_MS = 1000
const RATE_LIMIT_MAX_DELAY_MS = 30000
const RATE_LIMIT_MESSAGE =
  'HoudiniSwap: rate limit exceeded, please try again shortly'

/** The most characters of an unexpected response that reach the log. */
const MAX_LOGGED_RESPONSE = 500

// Attempts at `dex/confirmTx`, which runs after the transaction is out. The
// wait grows by one base delay per attempt (1s, then 2s).
const DEX_CONFIRM_MAX_ATTEMPTS = 3
const DEX_CONFIRM_RETRY_DELAY_MS = 1000

/**
 * How long to wait before retrying a 429, given the attempt number and the
 * `retryAfter` seconds the API reported (if any).
 *
 * `RATE_LIMIT_MAX_DELAY_MS` bounds OUR OWN doubling; it is not a ceiling on
 * the window the provider asked for. Houdini's 1-per-minute exchange budget
 * reports `retryAfter` near 60, so capping that at 30s retried while still
 * inside the window, drew another 429, and spent the retries for nothing.
 */
export function rateLimitDelayMs(
  attempt: number,
  retryAfterSec: number | undefined
): number {
  // `retryAfter` is the floor the API asked for; the doubling on top of it
  // keeps a burst from re-colliding at the moment the window reopens.
  const apiFloorMs = retryAfterSec == null ? 0 : retryAfterSec * 1000
  const baseMs = Math.max(apiFloorMs, RATE_LIMIT_MIN_DELAY_MS)
  const backoffMs = Math.min(baseMs * 2 ** attempt, RATE_LIMIT_MAX_DELAY_MS)
  return Math.max(backoffMs, apiFloorMs)
}

/**
 * How far a reverse quote's order may exceed the send amount the quote priced,
 * as a multiplier. A fixed-rate order restates the quote with the provider's
 * own rounding: a live BTC order asked 0.00421549 against a quoted
 * 0.004214984832 (+0.012%).
 */
const REVERSE_DEPOSIT_ALLOWANCE = '1.01'

/**
 * The least a send-priced order may ask the user to send, as a multiplier on
 * the requested amount. It leaves room for the provider's own rounding only:
 * an order for less than this is a different swap than the one requested.
 */
const FORWARD_DEPOSIT_ALLOWANCE = '0.99'

/**
 * Houdini quotes live about a minute. `validUntil` is the API's own word on it
 * when present; the constant is the documented default for when it is not.
 */
const QUOTE_LIFETIME_MS = 60000

export function quoteValidUntilMs(quote: HoudiniQuote): number {
  const { validUntil } = quote
  if (validUntil != null) {
    // The API reports this as Unix SECONDS inside a string ("1783037880"),
    // which `new Date` reads as an invalid date rather than as a timestamp.
    const seconds = Number(validUntil)
    if (isFinite(seconds) && seconds > 0) return seconds * 1000

    const parsed = new Date(validUntil).valueOf()
    if (!isNaN(parsed)) return parsed
  }
  return Date.now() + QUOTE_LIFETIME_MS
}

const asHoudiniOrder = asObject({
  houdiniId: asString,
  depositAddress: asString,
  /**
   * Deposit tag/memo for a memo-based deposit chain (an XRP destination tag,
   * an XLM memo). `asOptionalBlank(asNumberString)` rather than
   * `asOptional(asString)`: a NUMERIC tag (the common shape, including the
   * valid tag `0`) fails a string-only cleaner and takes the whole order down
   * with it, and an EMPTY STRING becomes an empty `EdgeMemo` on the deposit,
   * which sends an effectively untagged deposit. Both are lost-funds paths on
   * those chains. No response Houdini has returned in testing carried this
   * field, so its shape is the repo convention rather than observed.
   */
  depositTag: asOptionalBlank(asNumberString),
  expires: asOptional(asDate),
  inAmount: asNumber,
  outAmount: asNumber
})

/**
 * The order behind a dex route. It has no deposit address: the source wallet
 * signs the contract call in `metadata` itself. `offChain` marks a route that
 * Houdini broadcasts on the user's behalf, which this plugin does not take.
 */
const asHoudiniDexOrder = asObject({
  houdiniId: asString,
  expires: asOptional(asDate),
  outAmount: asOptional(asNumber),
  metadata: asObject({
    offChain: asOptional(asBoolean),
    to: asOptional(asString),
    data: asOptional(asString),
    /** Wei, as a decimal or `0x` hex string, or a number. */
    value: asOptional(asEither(asString, asNumber))
  })
})

/** A dex order also carries the id `dex/confirmTx` needs after broadcast. */
type HoudiniSwapOrder = SwapOrder & { dexOrderId?: string }

/**
 * Convert a JSON float to a decimal string, expanding any scientific notation
 * (Houdini returns amounts as BSON doubles, so very small/large values can come
 * back as e.g. `2.53e-05`). biggystring needs a plain decimal string.
 */
function floatToDecimalString(value: number): string {
  if (!isFinite(value)) return '0'
  const str = String(value)
  if (!str.includes('e') && !str.includes('E')) return str

  // `toFixed` only expands the small end: at magnitudes >= 1e21 it returns the
  // same exponential string it was given, so a large amount would reach
  // biggystring still in scientific notation. Expand the mantissa by hand for
  // those, and let `toFixed` handle the negative exponents it does cover.
  const [mantissa, exponent] = str.split(/[eE]/)
  const power = Number(exponent)
  if (power < 0) return value.toFixed(20).replace(/0+$/, '').replace(/\.$/, '')

  const sign = mantissa.startsWith('-') ? '-' : ''
  const [whole, fraction = ''] = mantissa.replace('-', '').split('.')
  const digits = whole + fraction
  const zeros = power - fraction.length
  return zeros >= 0
    ? sign + digits + '0'.repeat(zeros)
    : sign + digits.slice(0, digits.length + zeros) + '.' + digits.slice(zeros)
}

/**
 * Convert a provider amount in display units to a WHOLE atomic-unit native
 * string. `denominationToNative` is a plain multiply, so a Houdini amount
 * carrying more decimals than the asset's denomination yields a fractional
 * native string, which Edge's native-amount contract does not allow.
 *
 * The rounding DIRECTION is load-bearing, per the pre-PR checklist in
 * `docs/CREATING_AN_EXCHANGE_PLUGIN.md`:
 * - `'up'` for a minimum, so the floor Edge enforces never lands BELOW the
 *   provider's real floor and the deposit is rejected on arrival
 * - `'down'` for a maximum, for the receive amount and for the deposit
 *   amount, so none of them is ever larger than what the provider honors
 */
function decimalToNativeAmount(
  wallet: EdgeCurrencyWallet,
  decimalAmount: string,
  tokenId: EdgeTokenId,
  rounding: 'up' | 'down'
): string {
  const native = denominationToNative(wallet, decimalAmount, tokenId)
  return rounding === 'up' ? ceil(native, 0) : floor(native, 0)
}

function floatToNativeAmount(
  wallet: EdgeCurrencyWallet,
  value: number,
  tokenId: EdgeTokenId,
  rounding: 'up' | 'down'
): string {
  return decimalToNativeAmount(
    wallet,
    floatToDecimalString(value),
    tokenId,
    rounding
  )
}

export function makeHoudiniPlugin(opts: EdgeCorePluginOptions): EdgeSwapPlugin {
  const { io, log } = opts
  const { fetchCors = io.fetch } = io
  const { apiKey, apiSecret } = asInitOptions(opts.initOptions)

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `${apiKey}:${apiSecret}`
  }

  // Houdini's partner API is server-to-server and rejects browser-origin
  // requests: the core runs plugins inside a WebView, so `io.fetch` carries an
  // Origin / Sec-Fetch-* header set that Houdini answers with HTTP 403. Force
  // Edge's CORS proxy (`corsBypass: 'always'`) so each call is made host-side,
  // matching the server-to-server contract the API expects.
  const corsBypass = 'always' as const

  /**
   * Run a cleaner over a response body, logging the start of the payload when
   * it does not fit. A cleaner failure is the one error whose message says nothing about
   * what actually arrived, and the payload is what a report needs to be
   * actionable. Prescribed by `src/swap/central/template.ts`.
   */
  function cleanResponse<T>(cleaner: Cleaner<T>, raw: unknown): T {
    try {
      return cleaner(raw)
    } catch (error: unknown) {
      log.warn(
        'Unexpected Houdini API response:',
        String(JSON.stringify(raw)).slice(0, MAX_LOGGED_RESPONSE)
      )
      throw error
    }
  }

  /**
   * Every call to the partner API. Retries a rate-limited call behind the
   * window the API reports, and turns an exhausted retry budget into an error
   * that names the rate limit. Any other status is handed back untouched for
   * the caller to interpret.
   *
   * `validUntilMs` is the moment the thing being sent goes stale (a quote id
   * expires about 60s after it is issued). Waiting out a window that outlives
   * it retries something the API will reject anyway, so the call fails as a
   * rate limit right away rather than hanging the user for the full window and
   * then reporting an expired quote.
   */
  async function fetchHoudini(
    path: string,
    init: { method?: string; body?: string } = {},
    validUntilMs?: number
  ): Promise<EdgeFetchResponse> {
    for (let attempt = 0; ; ++attempt) {
      const response = await fetchCors(HOUDINI_URI + path, {
        ...init,
        headers,
        corsBypass
      })
      if (response.status !== 429) return response

      const text = await response.text()
      const rateLimit = asHoudiniRateLimitError(text)
      if (attempt >= RATE_LIMIT_MAX_RETRIES) {
        log.warn(
          `Houdini rate limited (${
            rateLimit?.limit ?? '?'
          }/window), gave up after ${attempt + 1} attempts`
        )
        throw new Error(RATE_LIMIT_MESSAGE)
      }

      const delayMs = rateLimitDelayMs(attempt, rateLimit?.retryAfter)
      if (validUntilMs != null && Date.now() + delayMs >= validUntilMs) {
        log.warn(
          `Houdini rate limited for ${delayMs}ms, longer than this quote lives`
        )
        throw new Error(RATE_LIMIT_MESSAGE)
      }
      await snooze(delayMs)
    }
  }

  /**
   * The asset table, loaded from the info server on first use. Once it expires
   * the loaded copy keeps answering while a refresh runs in the background, so
   * a slow info server never delays a quote whose ids are already known.
   *
   * A failed refresh keeps the copy already loaded, however old: the table
   * changes slowly, and an old list beats declining every pair during an info
   * server outage. With no copy loaded there is nothing to resolve against, so
   * the quote fails with an error naming the info server. That is an outage,
   * not an unsupported pair, so it is deliberately not a `SwapCurrencyError`
   * (`.cursor/BUGBOT.md` `outage-is-not-unsupported`).
   */
  let assetTable: HoudiniAssetTable | undefined
  let assetTableExpires = 0
  /** The info servers whose failure to serve the table is already logged. */
  const failingAssetServers = new Set<string>()
  /** The malformed entries last logged, so a lasting set logs once. */
  let malformedAssets = ''

  async function getAssetTable(): Promise<HoudiniAssetTable> {
    if (assetTable == null) return await loadAssetTable()
    if (assetTableExpires <= Date.now()) {
      loadAssetTable().catch(() => {
        // The load logs its own failure. Hold off before the next try:
        assetTableExpires = Date.now() + ASSET_TABLE_RETRY_MS
      })
    }
    return assetTable
  }

  /** Loads the table. Concurrent callers share one load. */
  const loadAssetTable = shareInFlight(
    async (): Promise<HoudiniAssetTable> => {
      const servers = shuffleArray([...INFO_SERVERS])
      const failures: { [server: string]: string } = {}
      const requests = servers.map(server => async () =>
        await requestAssetTable(server).then(
          reply => {
            if (failingAssetServers.delete(server)) {
              log(`Houdini asset list loads again from ${server}`)
            }
            return reply
          },
          (error: unknown) => {
            failures[server] = errorMessage(error)
            logAssetFailure(server, failures[server])
            throw error
          }
        )
      )
      try {
        const { table, malformed }: AssetTableReply = await promiseWithTimeout(
          asyncWaterfall(requests),
          ASSET_TABLE_TIMEOUT_MS
        )
        logMalformedAssets(malformed)
        assetTable = table
        assetTableExpires = Date.now() + ASSET_TABLE_TTL_MS
        return table
      } catch (error: unknown) {
        const reasons = servers.map(server => {
          const reason = failures[server] ?? 'no answer'
          logAssetFailure(server, reason)
          return `${server} ${reason}`
        })
        throw new Error(
          `HoudiniSwap could not load its asset list from the Edge info server: ${reasons.join(
            '; '
          )}`
        )
      }
    }
  )

  /** Logs that a server does not serve the table, once per outage. */
  function logAssetFailure(server: string, reason: string): void {
    if (failingAssetServers.has(server)) return
    failingAssetServers.add(server)
    log.warn(`Houdini asset list failed to load from ${server}: ${reason}`)
  }

  /**
   * Asks one info server for the table. An error status, a body that is not a
   * table and a table with no usable id all throw, which makes the load ask
   * the other server.
   *
   * The app shows these errors to the user, so none of them quotes the body: a
   * missing route or a proxy answers with an HTML page, and both the JSON parser
   * and the cleaner can quote the text they refused. The start of a refused body
   * goes to the log instead.
   */
  async function requestAssetTable(server: string): Promise<AssetTableReply> {
    const response = await fetchCors(`${server}/${ASSET_TABLE_PATH}`)
    const text = await response.text()
    const table = response.ok ? asMaybeAssetTableReply(text) : undefined
    const refuse = (reason: string): Error => {
      logAssetFailure(
        server,
        `${reason}, sent: ${text.slice(0, REFUSED_REPLY_MAX)}`
      )
      return new Error(reason)
    }
    if (!response.ok) throw refuse(`HTTP ${response.status}`)
    if (table == null) throw refuse('the reply is not an asset list')
    const malformed: string[] = []
    let usable = 0
    const check = (name: string, entry: HoudiniAssetId | null): void => {
      if (entry == null) malformed.push(name)
      else ++usable
    }
    for (const [pluginId, chain] of Object.entries(table)) {
      if (chain == null) {
        malformed.push(pluginId)
        continue
      }
      if (chain.coin !== undefined) check(`${pluginId} coin`, chain.coin)
      for (const [tokenId, entry] of Object.entries(chain.tokens)) {
        check(`${pluginId} ${tokenId}`, entry)
      }
    }
    // Without a usable id, every pair would be declined as unsupported:
    if (usable === 0) {
      throw refuse(`empty asset list (${malformed.length} malformed entries)`)
    }
    return { table, malformed }
  }

  /** Names the entries the table in use had to skip, when that set changes. */
  function logMalformedAssets(malformed: string[]): void {
    const names = malformed.join(', ')
    if (names === malformedAssets) return
    malformedAssets = names
    if (malformed.length === 0) {
      log('Houdini asset list has no malformed entries')
      return
    }
    const shown = malformed.slice(0, MALFORMED_NAMES_MAX).join(', ')
    const rest = malformed.length - MALFORMED_NAMES_MAX
    log.warn(
      `Houdini asset list has ${malformed.length} malformed entries: ${shown}${
        rest > 0 ? ` and ${rest} more` : ''
      }`
    )
  }

  /**
   * Tells Houdini a dex order's transaction is on chain, which is what starts
   * the order on its side. The funds have already left the wallet by then, so
   * a failure here is logged for support rather than reported as a failed
   * send.
   *
   * The broadcast cannot be repeated and this report is the only thing tying
   * the transaction to the order on Houdini's side, so a dropped call or a 5xx
   * is retried a few times first. A 4xx is the API refusing the report, and a
   * spent rate-limit budget has already waited out its own retries, so neither
   * is tried again. Every failure line names the order and the transaction,
   * which is the pair a manual report needs.
   */
  async function confirmDexTx(id: string, txHash: string): Promise<void> {
    for (let attempt = 1; attempt <= DEX_CONFIRM_MAX_ATTEMPTS; ++attempt) {
      let failure: string
      let retryable: boolean
      try {
        const response = await fetchHoudini('dex/confirmTx', {
          method: 'POST',
          body: JSON.stringify({ id, txHash })
        })
        if (response.ok) return
        failure = `${response.status} ${await response.text()}`
        retryable = response.status >= 500
      } catch (error: unknown) {
        failure = String(error)
        retryable = !failure.includes(RATE_LIMIT_MESSAGE)
      }
      log.warn(
        `Houdini dex/confirmTx failed for order ${id}, tx ${txHash} (attempt ${attempt} of ${DEX_CONFIRM_MAX_ATTEMPTS}): ${failure}`
      )
      if (!retryable || attempt === DEX_CONFIRM_MAX_ATTEMPTS) return
      await snooze(DEX_CONFIRM_RETRY_DELAY_MS * attempt)
    }
  }

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin,
    probeOnly: boolean = false
  ): Promise<HoudiniSwapOrder> => {
    const { fromWallet, toWallet, quoteFor, nativeAmount } = request

    // A `max` request is resolved to a balance-sized `from` request by
    // `getMaxSwappable` before it reaches this function.
    const reverseQuote = quoteFor === 'to'
    const limitDirection = reverseQuote ? 'to' : 'from'

    // An asset the table does not list is one Houdini cannot route, so the
    // pair declines before any address work or Houdini call:
    const table = await getAssetTable()
    const fromHoudiniId = findHoudiniId(
      table,
      fromWallet.currencyInfo.pluginId,
      request.fromTokenId
    )
    const toHoudiniId = findHoudiniId(
      table,
      toWallet.currencyInfo.pluginId,
      request.toTokenId
    )
    if (fromHoudiniId == null || toHoudiniId == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const isSyntheticDestination = toWallet.id.startsWith(
      SYNTHETIC_WALLET_ID_PREFIX
    )

    const [fromAddress, toAddress, toMemos] = await Promise.all([
      getAddress(fromWallet, addressTypeMap[fromWallet.currencyInfo.pluginId]),
      getPayoutAddress(toWallet, isSyntheticDestination),
      getDestinationMemos(toWallet)
    ])

    // A unified address is longer than Houdini's address field allows, so the
    // API would only answer with a bare "maxLength 200":
    if (
      toWallet.currencyInfo.pluginId === 'zcash' &&
      !ZCASH_TRANSPARENT_ADDRESS.test(toAddress)
    ) {
      throw new Error(
        'HoudiniSwap supports transparent (t1) Zcash addresses only'
      )
    }

    // The quote amount is in the display units of whichever side the caller
    // fixed: the `from` amount normally, or the `to` (receive) amount for a
    // reverse quote, which Houdini prices via `amountType=receive`.
    const exchangeAmount = reverseQuote
      ? nativeToDenomination(toWallet, nativeAmount, request.toTokenId)
      : nativeToDenomination(fromWallet, nativeAmount, request.fromTokenId)

    // The route the order was created on, for the trust boundary below: on a
    // reverse quote its published from-side ceiling is the only local bound
    // the deposit amount has.
    let usedQuote: HoudiniQuote | undefined

    // Fetch quotes and keep the best private route. Pricing by the receive
    // amount (`amountType=receive`) is only offered on fixed-rate quotes.
    const quoteResponse = await fetchHoudini(
      `quotes?amount=${exchangeAmount}&from=${fromHoudiniId}&to=${toHoudiniId}` +
        (reverseQuote ? '&amountType=receive&fixed=true' : '')
    )
    if (!quoteResponse.ok) {
      const failure = readHoudiniFailure(
        'quotes',
        quoteResponse.status,
        await quoteResponse.text()
      )
      // A `max` probe prices the whole balance, before fees. Over the limit,
      // it still has a spend to size, and the real quote enforces the limit:
      if (probeOnly && failure.code === 'QUOTE_OVER_LIMIT') {
        return makeProbeOrder(0, 0)
      }
      throw makeHoudiniError(failure, limitDirection)
    }
    const { quotes } = cleanResponse(
      asHoudiniQuotesResponse,
      await quoteResponse.json()
    )

    // A `max` probe deliberately quotes the full PRE-FEE balance to discover
    // the ceiling, so its answer must CLAMP through `getMaxSpendable` rather
    // than reject the swap outright: a balance above the route's maximum still
    // makes a perfectly good max swap once the network fee is subtracted.
    // Minimums still apply to the probe, since no amount below the floor is
    // reachable by trimming.
    const enforceMax = !probeOnly

    // Forward limits (`min`/`max`) are in the `from` token's display units;
    // reverse limits (`minOut`/`maxOut`) are in the `to` token's. A reverse
    // quote must also clear the route's from-side bounds with its own priced
    // send amount (`amountIn`), which the API enforces at order creation.
    const isWithinLimits = (candidate: HoudiniQuote): boolean => {
      if (reverseQuote) {
        const amountIn =
          candidate.amountIn == null
            ? undefined
            : floatToDecimalString(candidate.amountIn)
        return (
          (candidate.minOut == null ||
            !lt(exchangeAmount, floatToDecimalString(candidate.minOut))) &&
          (!enforceMax ||
            candidate.maxOut == null ||
            !gt(exchangeAmount, floatToDecimalString(candidate.maxOut))) &&
          (amountIn == null ||
            candidate.min == null ||
            !lt(amountIn, floatToDecimalString(candidate.min))) &&
          (!enforceMax ||
            amountIn == null ||
            candidate.max == null ||
            !gt(amountIn, floatToDecimalString(candidate.max)))
        )
      }
      return (
        (candidate.min == null ||
          !lt(exchangeAmount, floatToDecimalString(candidate.min))) &&
        (!enforceMax ||
          candidate.max == null ||
          !gt(exchangeAmount, floatToDecimalString(candidate.max)))
      )
    }

    // A request that demands privacy takes `private` (multi-exchange) routes
    // only, since a `standard` route settles through a single exchange leg
    // that can relink the two sides. Everything else may also take standard
    // routes, which matters below Houdini's 25 USD private floor, where
    // standard is the only thing on offer down to 10 USD. Private stays
    // preferred wherever the API offers it.
    //
    // Houdini prices exact-out on fixed-rate quotes alone, which its private
    // routing does not serve, so a private request priced by the receive side
    // finds nothing and declines. That is the honest answer: the caller can
    // re-price by the send side and keep its privacy, which is what the send
    // scene's fixed-to fallback does.
    const privateOnly = request.privacy === 'required'

    // A dex route is an on-chain contract call that the user's own wallet
    // signs, so it links the two sides in public. That rules it out for any
    // request that asked for privacy. A plain request may take one, ranked
    // after every exchange route, because some destinations are served in no
    // other way: every route into Monad is a dex route. It is taken only in
    // the shape this plugin can execute: a native coin on an EVM chain, priced
    // on the send side (dex routes serve no receive-priced quote), with no
    // token approval to sign first.
    const dexAllowed =
      !privateOnly &&
      !reverseQuote &&
      request.fromTokenId == null &&
      fromWallet.currencyInfo.evmChainId != null
    const routeRank = (type: string): number =>
      type === 'private' ? 0 : type === 'standard' ? 1 : 2

    const candidateQuotes = quotes
      .filter(
        (quote): quote is HoudiniQuote =>
          quote != null &&
          (quote.type === 'private' ||
            (!privateOnly && quote.type === 'standard') ||
            (dexAllowed &&
              quote.type === 'dex' &&
              quote.requiresApproval !== true))
      )
      // Rank private routes first, then standard, then dex, and within a type
      // by best rate: highest output for a
      // fixed input, or lowest input for a fixed output. Comparison runs
      // through biggystring on the expanded decimal strings rather than on the
      // JSON floats, per `.cursor/BUGBOT.md`'s `biggystring-not-floats`, which
      // covers sorting as well as arithmetic.
      .sort((a, b) => {
        if (a.type !== b.type) return routeRank(a.type) - routeRank(b.type)
        if (reverseQuote) {
          // A route that priced no send amount sorts last: there is nothing to
          // rank it by, and the order call would have no amount to bound.
          if (a.amountIn == null || b.amountIn == null) {
            return a.amountIn == null ? (b.amountIn == null ? 0 : 1) : -1
          }
          const aIn = floatToDecimalString(a.amountIn)
          const bIn = floatToDecimalString(b.amountIn)
          return lt(aIn, bIn) ? -1 : gt(aIn, bIn) ? 1 : 0
        }
        const aOut = floatToDecimalString(a.amountOut)
        const bOut = floatToDecimalString(b.amountOut)
        return gt(aOut, bOut) ? -1 : lt(aOut, bOut) ? 1 : 0
      })

    if (candidateQuotes.length === 0) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    // Keep the routes that actually accept this amount, rather than
    // rejecting the swap when only the top route is out of range.
    const inRangeQuotes = candidateQuotes.filter(isWithinLimits)
    if (inRangeQuotes.length === 0) {
      // No route accepts the amount. Surface the most permissive limit, in
      // the units (and direction) of the side the caller fixed. The widest
      // bound is picked with biggystring on the expanded decimal strings, not
      // `Math.min`/`Math.max` over the JSON floats.
      const widest = (
        pick: (candidate: HoudiniQuote) => number | undefined,
        wider: (a: string, b: string) => boolean
      ): string | undefined =>
        candidateQuotes
          .map(pick)
          .filter((value): value is number => value != null)
          .map(floatToDecimalString)
          .reduce<string | undefined>(
            (best, value) =>
              best == null || wider(value, best) ? value : best,
            undefined
          )
      const smallestMin = widest(
        candidate => (reverseQuote ? candidate.minOut : candidate.min),
        lt
      )
      const largestMax = widest(
        candidate => (reverseQuote ? candidate.maxOut : candidate.max),
        gt
      )
      const limitWallet = reverseQuote ? toWallet : fromWallet
      const limitTokenId = reverseQuote
        ? request.toTokenId
        : request.fromTokenId
      if (smallestMin != null && lt(exchangeAmount, smallestMin)) {
        throw new SwapBelowLimitError(
          swapInfo,
          // A minimum rounds UP, so the floor Edge enforces is never below the
          // provider's own.
          decimalToNativeAmount(limitWallet, smallestMin, limitTokenId, 'up'),
          limitDirection
        )
      }
      if (largestMax != null && gt(exchangeAmount, largestMax)) {
        throw new SwapAboveLimitError(
          swapInfo,
          // A maximum rounds DOWN, so the ceiling Edge offers is never above
          // the provider's own.
          decimalToNativeAmount(limitWallet, largestMax, limitTokenId, 'down'),
          limitDirection
        )
      }

      // A reverse quote can also fail the route's from-side bounds with its
      // priced send amount. Report those in from units, and against the WIDEST
      // from-side bound across the candidates rather than the top route's own:
      // the to-side check above already reads every candidate, and reporting
      // the best-ranked route's narrower floor told the user a limit no route
      // actually imposes.
      if (reverseQuote) {
        const bestIn =
          candidateQuotes[0].amountIn == null
            ? undefined
            : floatToDecimalString(candidateQuotes[0].amountIn)
        const smallestFromMin = widest(candidate => candidate.min, lt)
        const largestFromMax = widest(candidate => candidate.max, gt)
        if (
          bestIn != null &&
          smallestFromMin != null &&
          lt(bestIn, smallestFromMin)
        ) {
          throw new SwapBelowLimitError(
            swapInfo,
            decimalToNativeAmount(
              fromWallet,
              smallestFromMin,
              request.fromTokenId,
              'up'
            ),
            'from'
          )
        }
        if (
          bestIn != null &&
          largestFromMax != null &&
          gt(bestIn, largestFromMax)
        ) {
          throw new SwapAboveLimitError(
            swapInfo,
            decimalToNativeAmount(
              fromWallet,
              largestFromMax,
              request.fromTokenId,
              'down'
            ),
            'from'
          )
        }
      }
      throw new SwapCurrencyError(swapInfo, request)
    }

    // Create the exchange. Assets and amounts ride on the quote; only the
    // destination (and optional refund) addresses go on the order, plus the
    // destination memo (e.g. an XRP destination tag) when one was provided.
    // A fixed-rate route's static deposit address can be held by another live
    // order (HTTP 409 STATIC_DEPOSIT_IN_USE); fall through to the next-best
    // in-range route when that happens.
    const destinationTag = toMemos.length > 0 ? toMemos[0].value : undefined
    let order: ReturnType<typeof asHoudiniOrder> | undefined
    let lastError = ''

    if (probeOnly) {
      // A `max` request runs this function twice: once for `getMaxSwappable`
      // to learn the shape of the spend, then again for the real quote at the
      // adjusted amount. `getMaxSwappable` reads nothing but `spendInfo`, so
      // creating a real exchange for that probe spends one of Houdini's
      // one-per-minute exchange slots and guarantees the follow-up create is
      // rate limited, stalling every max quote for the retry window. Stand in
      // the user's own refund address, which is on the from chain exactly as
      // the deposit address would be, so fee estimation sees the same shape.
      //
      // That holds for an exchange route, whose deposit is a plain transfer. A
      // dex route is a contract call, and its target and calldata exist only
      // on a created order, so a probe whose best route is dex prices a
      // transfer and reserves too little gas. A max request over a dex-only
      // pair therefore fails at `makeSpend` with insufficient funds, before
      // anything is signed, and an entered amount is the way through.
      const best = inRangeQuotes[0]
      usedQuote = best
      return makeProbeOrder(best.amountIn ?? 0, best.amountOut)
    }

    for (const candidate of inRangeQuotes.slice(0, 3)) {
      if (candidate.type === 'dex') {
        const dexOrder = await createDexOrder(candidate)
        if (dexOrder != null) return makeDexSwapOrder(dexOrder, candidate)
        continue
      }
      const orderBody = {
        addressTo: toAddress,
        quoteId: candidate.quoteId,
        refundAddress: fromAddress,
        ...(destinationTag == null ? {} : { destinationTag })
      }
      const orderResponse = await fetchHoudini(
        'exchanges',
        { method: 'POST', body: JSON.stringify(orderBody) },
        quoteValidUntilMs(candidate)
      )
      if (orderResponse.ok) {
        order = cleanResponse(asHoudiniOrder, await orderResponse.json())
        usedQuote = candidate
        break
      }
      const failure = readHoudiniFailure(
        'exchange',
        orderResponse.status,
        await orderResponse.text()
      )
      lastError = failure.message
      if (
        orderResponse.status !== 409 ||
        failure.code !== 'STATIC_DEPOSIT_IN_USE'
      ) {
        throw makeHoudiniError(failure, limitDirection)
      }
    }
    if (order == null) {
      throw new Error(lastError)
    }
    return makeHoudiniSwapOrder(order)

    /** A stand-in order that pays the user's own address, to price the fee. */
    function makeProbeOrder(inAmount: number, outAmount: number): SwapOrder {
      return makeHoudiniSwapOrder(
        {
          houdiniId: '',
          depositAddress: fromAddress,
          depositTag: undefined,
          expires: undefined,
          inAmount,
          outAmount
        },
        true
      )
    }

    function makeHoudiniSwapOrder(
      order: ReturnType<typeof asHoudiniOrder>,
      isProbe: boolean = false
    ): SwapOrder {
      // Both amounts round DOWN: the deposit so it never exceeds what the user
      // asked to send, and the receive amount so the figure shown is never
      // larger than what actually arrives.
      //
      // Houdini repeats the requested amount as a JSON number, which keeps
      // about 16 digits and can round an 18-decimal amount up by a few wei. An
      // order for that same number asks for exactly what the user entered.
      const fromNativeAmount =
        !reverseQuote && order.inAmount === Number(exchangeAmount)
          ? request.nativeAmount
          : floatToNativeAmount(
              fromWallet,
              order.inAmount,
              request.fromTokenId,
              'down'
            )
      const toNativeAmount = floatToNativeAmount(
        toWallet,
        order.outAmount,
        request.toTokenId,
        'down'
      )

      // TRUST BOUNDARY. `order.inAmount` comes back from Houdini and becomes a
      // SIGNED SPEND below, so it is bounded before it can move funds: a
      // malformed or compromised response must not be able to spend more of
      // the source asset than the quote justified.
      //
      // A `from` quote pins the source amount locally, so the request's own
      // amount is the bound. A reverse (`to`) quote pins the RECEIVE amount
      // instead, so the send side is Houdini's to price, and two bounds come
      // from the route the order was created on: the send amount it quoted,
      // and its published from-side ceiling, which the API enforces at order
      // creation anyway. The ceiling alone is often no bound at all (routes
      // publish `max: 9007199254740991`), so the quoted amount is what catches
      // an order that disagrees with its own quote.
      const requestedBound =
        request.quoteFor === 'from'
          ? request.nativeAmount
          : reverseDepositBound(usedQuote)
      if (requestedBound != null && gt(fromNativeAmount, requestedBound)) {
        throw new Error(
          'HoudiniSwap returned a deposit amount above the requested amount'
        )
      }
      // A probe carries the quoted amount, which `getMaxSwappable` discards:
      if (
        !isProbe &&
        request.quoteFor === 'from' &&
        isShortDeposit(fromNativeAmount)
      ) {
        throw new Error(
          'HoudiniSwap returned a deposit amount below the requested amount'
        )
      }

      const memos: EdgeMemo[] =
        order.depositTag == null
          ? []
          : [
              {
                type: memoType(fromWallet.currencyInfo.pluginId),
                value: order.depositTag
              }
            ]

      const spendInfo: EdgeSpendInfo = {
        tokenId: request.fromTokenId,
        spendTargets: [
          {
            nativeAmount: fromNativeAmount,
            publicAddress: order.depositAddress
          }
        ],
        memos,
        networkFeeOption: 'high',
        // The probe spend is NEVER broadcast: it exists only so
        // `getMaxSpendable` can price the network fee before a real order (and
        // its deposit address) exists, so it targets the user's OWN from-chain
        // address. Engines that compare the spend target against their own
        // public key reject that with `SpendToSelfError` (every EVM chain,
        // where the public key IS the address), and that error escapes
        // `getMaxSwappable` and fails every max swap from an EVM wallet. The
        // real order below keeps all checks.
        ...(isProbe ? { skipChecks: true } : {}),
        assetAction: {
          assetActionType: 'swap'
        },
        savedAction: makeSwapAction(
          order.houdiniId,
          fromNativeAmount,
          toNativeAmount
        )
      }

      return {
        request,
        spendInfo,
        swapInfo,
        fromNativeAmount,
        expirationDate: ensureInFuture(order.expires)
      }
    }

    /** Whether a send-priced order asks for less than the user entered. */
    function isShortDeposit(depositNativeAmount: string): boolean {
      return lt(
        depositNativeAmount,
        mul(request.nativeAmount, FORWARD_DEPOSIT_ALLOWANCE)
      )
    }

    /**
     * The most a reverse quote's order may ask the user to send: the smaller
     * of the route's quoted send amount, plus `REVERSE_DEPOSIT_ALLOWANCE` for
     * the provider's own rounding, and the route's from-side ceiling. Either
     * half the route does not publish drops out; neither leaves no bound.
     */
    function reverseDepositBound(
      quote: HoudiniQuote | undefined
    ): string | undefined {
      const bounds: string[] = []
      if (quote?.amountIn != null) {
        bounds.push(
          decimalToNativeAmount(
            fromWallet,
            mul(
              floatToDecimalString(quote.amountIn),
              REVERSE_DEPOSIT_ALLOWANCE
            ),
            request.fromTokenId,
            'up'
          )
        )
      }
      if (quote?.max != null) {
        bounds.push(
          floatToNativeAmount(
            fromWallet,
            quote.max,
            request.fromTokenId,
            'down'
          )
        )
      }
      return bounds.reduce<string | undefined>(
        (least, bound) => (least == null || lt(bound, least) ? bound : least),
        undefined
      )
    }

    /**
     * Creates the order behind a dex route and returns it when this plugin can
     * execute it: an on-chain call with a target, calldata and a value. A route
     * Houdini would broadcast itself, or one missing any of those, sets
     * `lastError` and yields nothing, so the next candidate gets its turn.
     */
    async function createDexOrder(
      candidate: HoudiniQuote
    ): Promise<ReturnType<typeof asHoudiniDexOrder> | undefined> {
      const orderResponse = await fetchHoudini(
        'exchanges',
        {
          method: 'POST',
          body: JSON.stringify({
            addressFrom: fromAddress,
            addressTo: toAddress,
            quoteId: candidate.quoteId,
            signatures: [],
            ...(destinationTag == null ? {} : { destinationTag })
          })
        },
        quoteValidUntilMs(candidate)
      )
      if (!orderResponse.ok) {
        const failure = readHoudiniFailure(
          'exchange',
          orderResponse.status,
          await orderResponse.text()
        )
        throw makeHoudiniError(failure, limitDirection)
      }
      const dexOrder = cleanResponse(
        asHoudiniDexOrder,
        await orderResponse.json()
      )
      const { offChain = false, to = '', data = '', value } = dexOrder.metadata
      // Without call data, the spend would be a plain transfer to the contract:
      const hasCall = to !== '' && /^(0x)?[0-9a-f]+$/i.test(data)
      if (offChain || !hasCall || value == null) {
        lastError = 'HoudiniSwap: this route needs a step Edge cannot sign'
        return undefined
      }
      return dexOrder
    }

    function makeDexSwapOrder(
      dexOrder: ReturnType<typeof asHoudiniDexOrder>,
      candidate: HoudiniQuote
    ): HoudiniSwapOrder {
      const { to = '', data = '', value = '0' } = dexOrder.metadata

      // TRUST BOUNDARY, as for a deposit: the value is signed below, so it may
      // not exceed what the user asked to send. A dex route is taken on a
      // send-priced request only, so the request's own amount is the bound.
      const fromNativeAmount = add(String(value), '0')
      if (gt(fromNativeAmount, request.nativeAmount)) {
        throw new Error(
          'HoudiniSwap returned a transaction value above the requested amount'
        )
      }
      if (isShortDeposit(fromNativeAmount)) {
        throw new Error(
          'HoudiniSwap returned a transaction value below the requested amount'
        )
      }
      const toNativeAmount = floatToNativeAmount(
        toWallet,
        dexOrder.outAmount ?? candidate.amountOut,
        request.toTokenId,
        'down'
      )

      const spendInfo: EdgeSpendInfo = {
        tokenId: null,
        spendTargets: [{ nativeAmount: fromNativeAmount, publicAddress: to }],
        memos: [{ type: 'hex', value: data.replace(/^0x/, '') }],
        networkFeeOption: 'high',
        assetAction: {
          assetActionType: 'swap'
        },
        savedAction: makeSwapAction(
          dexOrder.houdiniId,
          fromNativeAmount,
          toNativeAmount
        )
      }

      return {
        request,
        spendInfo,
        swapInfo,
        fromNativeAmount,
        expirationDate: ensureInFuture(dexOrder.expires),
        dexOrderId: dexOrder.houdiniId
      }
    }

    // `spendInfo.savedAction` takes the installed core's `EdgeTxAction`, which
    // predates `swapSend` and the swap `privacy` flag, so both shapes are cast
    // through it.
    function makeSwapAction(
      orderId: string,
      fromNativeAmount: string,
      toNativeAmount: string
    ): EdgeTxAction {
      const action = {
        swapInfo,
        orderId,
        orderUri: orderUri + orderId,
        // Only the exact-out path asks for `fixed=true`, and Houdini serves
        // fixed rates on that path alone: a forward quote floats, private,
        // standard or dex. Reporting every quote as fixed showed users a
        // locked receive amount for a leg whose rate can still move.
        isEstimate: !reverseQuote,
        toAsset: {
          pluginId: toWallet.currencyInfo.pluginId,
          tokenId: request.toTokenId,
          nativeAmount: toNativeAmount
        },
        fromAsset: {
          pluginId: fromWallet.currencyInfo.pluginId,
          tokenId: request.fromTokenId,
          nativeAmount: fromNativeAmount
        },
        payoutAddress: toAddress,
        refundAddress: fromAddress
      }
      // A synthetic destination is a pasted address, so the order is a send:
      // there is no payout wallet to name, and the recipient stays on the
      // action for the transaction details to show or hide. Either shape says
      // whether the caller demanded a private route, which is the only record
      // of it: this provider serves transparent routes too.
      const privacy = request.privacy === 'required'
      const swapAction: EdgeTxActionSwapPlugin = isSyntheticDestination
        ? { ...action, actionType: 'swapSend', privacy }
        : {
            ...action,
            actionType: 'swap',
            payoutWalletId: toWallet.id,
            privacy
          }
      return swapAction as EdgeTxAction
    }
  }

  const out: EdgeSwapPlugin = {
    swapInfo,

    async fetchSwapQuote(req: EdgeSwapRequest): Promise<EdgeSwapQuote> {
      const request = convertRequest(req)

      // A private request may route an asset to itself: moving it through
      // the mixer is this provider's main flow, not a user mistake. Any other
      // same-asset request is the no-op every plugin rejects, and quoting it
      // would charge exchange fees to hand the user back what they had. The
      // blocked-token checks apply either way.
      checkInvalidTokenIds(INVALID_TOKEN_IDS, request, swapInfo, {
        allowSameAsset: request.privacy === 'required'
      })

      // The probe flag rides the extra argument `getMaxSwappable` forwards, so
      // only the max-sizing pass skips creating an exchange.
      const newRequest = await getMaxSwappable(
        fetchSwapQuoteInner,
        request,
        true
      )
      const swapOrder = await fetchSwapQuoteInner(newRequest)
      const quote = await makeSwapPluginQuote(swapOrder)
      const { dexOrderId } = swapOrder
      if (dexOrderId == null) return quote

      // A dex order starts on Houdini's side only once it is told the
      // transaction is out, so the approval reports the txid after broadcast.
      return {
        ...quote,
        async approve(opts?: EdgeSwapApproveOptions): Promise<EdgeSwapResult> {
          const result = await quote.approve(opts)
          await confirmDexTx(dexOrderId, result.transaction.txid)
          return result
        }
      }
    }
  }
  return out
}
