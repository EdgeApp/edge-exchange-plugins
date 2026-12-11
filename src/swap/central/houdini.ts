import { add, ceil, floor, gt, lt, mul } from 'biggystring'
import {
  asArray,
  asBoolean,
  asDate,
  asEither,
  asJSON,
  asMaybe,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  Cleaner
} from 'cleaners'
import {
  asMaybeInsufficientFundsError,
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

import { houdini as houdiniMapping } from '../../mappings/houdini'
import { EdgeCurrencyPluginId } from '../../util/edgeCurrencyPluginIds'
import {
  checkInvalidTokenIds,
  checkWhitelistedMainnetCodes,
  CurrencyPluginIdSwapChainCodeMap,
  ensureInFuture,
  getContractAddresses,
  getMaxSwappable,
  InvalidTokenIds,
  makeSwapPluginQuote,
  mapToRecord,
  SwapOrder
} from '../../util/swapHelpers'
import {
  convertRequest,
  denominationToNative,
  getAddress,
  memoType,
  nativeToDenomination,
  promiseWithTimeout,
  snooze
} from '../../util/utils'
import { getUnifiedTransparentAddress } from '../../util/zcashUnifiedAddress'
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
  displayName: 'Houdini',
  supportEmail: 'support@houdiniswap.com'
}

// Houdini's v2 partner API. Note the auth header is `Authorization: <key>:<secret>`
// (no `Bearer`); every endpoint returns 402 without it.
const asInitOptions = asObject({
  apiKey: asString,
  apiSecret: asString,
  // The edge-autobot-server that takes dex reports and confirms them with
  // Houdini on its own schedule, which outlives an app closed right after the
  // broadcast. Without it, dex reports go to Houdini directly.
  autobotUrl: asOptional(asString)
})

// The order status page is on the app host, keyed by a query parameter. The
// marketing site has no order route.
const orderUri = 'https://app.houdini.com/order-details?houdiniId='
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
 * The Zcash address an order pays out to: a t1 address as-is, or the t1
 * receiver of a unified `u1` address. Houdini would answer anything else with
 * a bare validation failure (a unified address alone overruns its 200
 * character limit), so those fail here with a clear message instead. That
 * includes a unified address whose only transparent receiver is P2SH (t3).
 */
function getZcashOrderAddress(address: string): string {
  if (ZCASH_TRANSPARENT_ADDRESS.test(address)) return address
  let transparent: string | undefined
  try {
    transparent = getUnifiedTransparentAddress(address)
  } catch (error: unknown) {
    // Not a mainnet unified address, so it gets the same message as any
    // other address Houdini would refuse.
  }
  if (transparent == null || !ZCASH_TRANSPARENT_ADDRESS.test(transparent)) {
    throw new Error('Houdini supports transparent (t1) Zcash addresses only')
  }
  return transparent
}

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
 * Assets this plugin refuses outright. Empty: the provider's own token list is
 * the authority on what it serves, and anything absent from it already fails
 * the token-id lookup. The shared blocked-token defaults still apply.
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
  const typedAddress = addresses.find(
    address => address.addressType === addressType
  )
  return (typedAddress ?? addresses[0]).publicAddress
}

/**
 * Edge `EdgeCurrencyPluginId` -> Houdini chain `shortName`. Chains that Houdini
 * cannot serve map to `null` and are rejected up front by
 * `checkWhitelistedMainnetCodes`.
 */
export const MAINNET_CODE_TRANSCRIPTION: CurrencyPluginIdSwapChainCodeMap = mapToRecord(
  houdiniMapping
)

export const asHoudiniToken = asObject({
  id: asString,
  address: asEither(asNull, asString)
})

export const asHoudiniTokensResponse = asObject({
  tokens: asArray(asUnknown)
})

export const asHoudiniQuote = asObject({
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
  quotes: asArray(asUnknown)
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
      // `STATIC_DEPOSIT_IN_USE`, `ADDRESS_TO_IN_DEPOSIT_LOG`). Required,
      // because a gateway's own JSON error can have a `message` too, and only
      // Houdini's carry a code. Read through `asNumberString` because a
      // provider that returns amounts as either a number or a string usually
      // does the same with codes.
      code: asNumberString,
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
  /** The keys of the envelope's `fields`, naming what a validation rejected. */
  fieldKeys: string[]
  /** True when the body was the error envelope, so `message` is Houdini's. */
  fromEnvelope: boolean
  /**
   * What to report: the API's own reason, or the endpoint and status when the
   * body is not the envelope. A raw body (an HTML error page from a proxy, a
   * stack trace) means nothing to the user, so it is never part of this.
   */
  message: string
}

/**
 * Reads a failed response body once. The message is the most specific
 * human-readable reason the error envelope carries: field messages win over
 * the top-level one, which is generic exactly when they are present. A body
 * that is not the envelope reports `endpoint` and the status; callers log
 * the raw text.
 */
export function readHoudiniFailure(
  endpoint: string,
  status: number,
  text: string
): HoudiniFailure {
  const apiError = asHoudiniApiError(text)
  if (apiError == null) {
    return {
      code: undefined,
      fieldKeys: [],
      fromEnvelope: false,
      message: `Houdini ${endpoint} failed (${status})`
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
  return {
    code: apiError.code,
    fieldKeys: Object.keys(apiError.fields ?? {}),
    fromEnvelope: true,
    message: `Houdini: ${reason}`
  }
}

/** Order rejections about the request itself, which every route repeats. */
const REQUEST_SCOPED_CODES = [
  'ADDRESS_FROM_INVALID',
  'ADDRESS_FROM_INVALID_FOR_CHAIN',
  'ADDRESS_REFUND_INVALID_FOR_CHAIN',
  'ADDRESS_REFUND_SANCTIONED',
  'ADDRESS_TO_INVALID',
  'ADDRESS_TO_INVALID_FOR_CHAIN',
  'ADDRESS_TO_IN_DEPOSIT_LOG',
  'ADDRESS_TO_IS_TOKEN_ADDRESS',
  'X_ADDRESS_NOT_SUPPORTED'
]

/** Validation fields that name the request rather than the quoted route. */
const REQUEST_SCOPED_FIELDS = [
  'addressFrom',
  'body.addressFrom',
  'addressTo',
  'body.addressTo',
  'refundAddress',
  'body.refundAddress',
  'destinationTag',
  'body.destinationTag'
]

/**
 * A token Houdini does not know or has disabled, on the quote or, when it
 * happens in between, on the order.
 */
const UNSUPPORTED_TOKEN_CODES = [
  'UNSUPPORTED_FROM_TOKEN',
  'UNSUPPORTED_TO_TOKEN',
  'TOKEN_DISABLED'
]

/**
 * True when a failed order create would fail the same way on any route, so
 * trying the next candidate only burns order creates. Rejected credentials,
 * a disabled token, a rejected payout, source or refund address, and a
 * validation failure that names only request fields qualify. Every route sends
 * the same source address, as `addressFrom` on a dex order and `refundAddress`
 * on the rest. A validation failure on the quote id (an expired quote) or the
 * amount is about the route, and so are a server error and a refund leg that
 * one provider cannot create (`UNABLE_TO_CREATE_REFUND_LEG`).
 */
function failsEveryRoute(status: number, failure: HoudiniFailure): boolean {
  if (status === 401 || status === 402 || status === 403) return true
  if (failure.code == null) return false
  if (UNSUPPORTED_TOKEN_CODES.includes(failure.code)) return true
  if (REQUEST_SCOPED_CODES.includes(failure.code)) return true
  return (
    failure.code === 'VALIDATION_ERROR' &&
    failure.fieldKeys.length > 0 &&
    failure.fieldKeys.every(key => REQUEST_SCOPED_FIELDS.includes(key))
  )
}

/** Codes for an amount outside a range, without saying which end it missed. */
const OUT_OF_BOUNDS_CODES = [
  'SWAP_AMOUNT_IS_OUT_OF_BOUNDS',
  'XMR_SWAP_AMOUNT_IS_OUT_OF_BOUNDS'
]

/** The most of one reply that goes to the log, in characters. */
const LOGGED_REPLY_LENGTH = 2000

/** A reply for the log, cut short when it is long. */
function loggedReply(text: string): string {
  return text.length <= LOGGED_REPLY_LENGTH
    ? text
    : `${text.slice(0, LOGGED_REPLY_LENGTH)}... (${text.length} characters)`
}

/**
 * The body of a reply with an error status. The status alone still says what
 * to do next, so a connection that drops partway through the body leaves a
 * note for the log in its place.
 */
async function readErrorText(response: EdgeFetchResponse): Promise<string> {
  try {
    return await response.text()
  } catch (error: unknown) {
    return `(body cut off: ${String(error)})`
  }
}

/**
 * How much a route's failure tells the user, highest first. When every route
 * fails, the highest one is reported. An amount the user can change comes
 * before a reason they cannot act on, and Houdini's own words come before a
 * sentence this plugin wrote for a reply that carried none.
 */
const FAILURE_RANK = {
  belowLimit: 4,
  aboveLimit: 3,
  outOfBounds: 2,
  houdiniReason: 1,
  pluginReason: 0
}

/** An order Houdini created that this plugin turned down. */
interface RefusedOrder {
  houdiniId: string
  /** What is wrong with it, for the log, when the message does not say. */
  problem?: string
}

/**
 * One route that yielded no usable order, which leaves the next route worth
 * trying unless `endsQuote` is set. `report` is the error to surface if no
 * other route works out.
 */
class RouteFailure extends Error {
  readonly report: Error
  readonly rank: number
  /** True for a rejection every route would repeat. */
  readonly endsQuote: boolean
  /**
   * Set when Houdini created the order and this plugin turned it down. Any
   * other failure is a call that is already in the log with its reply.
   */
  readonly refusedOrder: RefusedOrder | undefined

  constructor(
    report: Error,
    rank: number,
    opts: { endsQuote?: boolean; refusedOrder?: RefusedOrder } = {}
  ) {
    super(report.message)
    this.name = 'RouteFailure'
    this.report = report
    this.rank = rank
    this.endsQuote = opts.endsQuote ?? false
    this.refusedOrder = opts.refusedOrder
  }
}

/** The end of a range that an amount missed. */
type MissedLimit = 'min' | 'max'

/**
 * What a call Houdini refused says, as the typed swap error its code stands
 * for and how much that tells the user. Houdini states its limits in USD or
 * not at all, so a limit error carries no bound and the reply in the log has
 * the number.
 *
 * An out-of-bounds code does not say which end the amount missed, so it takes
 * `missedLimit` from the caller. Without one, it is a plain error in Houdini's
 * words, since a guess could send the user the wrong way.
 *
 * Showing another provider's stated limit over one without a bound takes an
 * edge-core-js whose `pickBestError` prefers stated limits. 2.56.0 and earlier
 * pick the blank one.
 */
function asRouteFailure(
  failure: HoudiniFailure,
  request: EdgeSwapRequestPlugin,
  opts: { endsQuote?: boolean; missedLimit?: MissedLimit } = {}
): RouteFailure {
  const { code, fromEnvelope, message } = failure
  const { endsQuote, missedLimit } = opts
  const direction = request.quoteFor === 'to' ? 'to' : 'from'
  const belowLimit = (): Error =>
    new SwapBelowLimitError(swapInfo, undefined, direction)
  const aboveLimit = (): Error =>
    new SwapAboveLimitError(swapInfo, undefined, direction)

  let report = new Error(message)
  let rank = fromEnvelope
    ? FAILURE_RANK.houdiniReason
    : FAILURE_RANK.pluginReason
  if (code === 'AMOUNT_TOO_LOW') {
    report = belowLimit()
    rank = FAILURE_RANK.belowLimit
  } else if (code === 'QUOTE_OVER_LIMIT') {
    report = aboveLimit()
    rank = FAILURE_RANK.aboveLimit
  } else if (code != null && OUT_OF_BOUNDS_CODES.includes(code)) {
    rank = FAILURE_RANK.outOfBounds
    if (missedLimit === 'min') {
      report = belowLimit()
      rank = FAILURE_RANK.belowLimit
    } else if (missedLimit === 'max') {
      report = aboveLimit()
      rank = FAILURE_RANK.aboveLimit
    }
  } else if (code != null && UNSUPPORTED_TOKEN_CODES.includes(code)) {
    report = new SwapCurrencyError(swapInfo, request)
    rank = FAILURE_RANK.houdiniReason
  }
  return new RouteFailure(report, rank, { endsQuote })
}

/**
 * The end of a route's range that a refused amount most likely missed: the
 * nearer one by ratio, or the only one the route states. Houdini writes "no
 * minimum" as zero and "no maximum" as the largest safe integer.
 */
function nearerLimit(
  amount: string,
  min: number | undefined,
  max: number | undefined
): MissedLimit | undefined {
  const hasMin = min != null && min > 0
  const hasMax = max != null && max < Number.MAX_SAFE_INTEGER
  if (!hasMin && !hasMax) return
  if (!hasMax) return 'min'
  if (!hasMin) return 'max'
  const limitProduct = mul(
    floatToDecimalString(min ?? 0),
    floatToDecimalString(max ?? 0)
  )
  return gt(mul(amount, amount), limitProduct) ? 'max' : 'min'
}

/**
 * The 429 envelope as the live API sends it. `retryAfter` is in seconds and
 * names the earliest moment the window reopens; `meta` says which budget ran
 * out, for example `{ limit: 5000, windowType: 'day' }` for the daily quote
 * budget, whose `retryAfter` can be most of a day. The 429 status has already
 * said what this is, so the body's own code is not checked.
 */
const asHoudiniRateLimitError = asMaybe(
  asJSON(
    asObject({
      retryAfter: asMaybe(asNumber),
      meta: asMaybe(
        asObject({
          limit: asOptional(asNumber),
          windowType: asOptional(asString)
        }).withRest
      )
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

/**
 * The user's sentence for a rate limit. A window that reopens in a minute or
 * two is worth another try now. The daily budget can be most of a day away,
 * so a longer window says how long it lasts.
 */
export function rateLimitMessage(retryAfterMs: number): string {
  const minutes = Math.ceil(retryAfterMs / 60000)
  const when =
    minutes <= 2
      ? 'shortly'
      : minutes < 120
      ? `in about ${minutes} minutes`
      : `in about ${Math.ceil(minutes / 60)} hours`
  return `Houdini: rate limit exceeded, please try again ${when}`
}

/** Rate-limit waiting that several calls draw from, in milliseconds. */
interface RateLimitAllowance {
  waitMs: number
}

/**
 * A call the API rate limited. Callers tell it apart by type: it says nothing
 * about the route, only that the API is not taking calls right now.
 */
class HoudiniRateLimitError extends Error {
  /** The window the API gave, in seconds, when it gave one. */
  readonly retryAfterSec: number | undefined

  constructor(retryAfterSec: number | undefined) {
    super(rateLimitMessage((retryAfterSec ?? 0) * 1000))
    this.name = 'HoudiniRateLimitError'
    this.retryAfterSec = retryAfterSec
  }
}

/** What bounds the waiting behind a rate-limited call. */
interface RateLimitWait {
  /** The moment waiting stops being useful. */
  deadlineMs?: number
  /** Waiting that several calls draw from. */
  allowance?: RateLimitAllowance
  /** True once nobody wants the answer any more. */
  isAbandoned?: () => boolean
}

/**
 * A call that never got an answer: the connection failed, timed out or was
 * dropped. The underlying error names the request URL, which means nothing
 * to the user, so it goes to the log and this sentence goes to the screen.
 */
class HoudiniUnreachableError extends Error {
  /** The underlying error, for the log alone. */
  readonly detail: string

  constructor(detail: string) {
    super('Houdini: the request did not complete, please try again')
    this.name = 'HoudiniUnreachableError'
    this.detail = detail
  }
}

/** An accepted call whose reply this plugin could not read. */
class HoudiniUnreadableError extends Error {
  constructor(endpoint: string, status: number) {
    super(`Houdini ${endpoint} sent an unreadable reply (${status})`)
    this.name = 'HoudiniUnreadableError'
  }
}

/**
 * How long one quote may take, counting requests and rate-limit waits alike.
 * Past this moment no rate limit is waited out and no further route is tried.
 * A request already in flight is not cut short. The GUI stops waiting on a
 * swap provider after 60s, so this leaves time to report the real reason while
 * the user is still looking. A max quote's sizing pass and its real quote
 * share one budget, since the GUI's 60s covers both.
 */
const QUOTE_REQUEST_BUDGET_MS = 45000

// Attempts at `dex/confirmTx`, which runs after the transaction is out. The
// wait grows by one base delay per attempt (1s, then 2s).
const DEX_CONFIRM_MAX_ATTEMPTS = 3
const DEX_CONFIRM_RETRY_DELAY_MS = 1000

// How long all `dex/confirmTx` attempts together may spend waiting out rate
// limits. The report is the only link between the broadcast and the order, so
// a per-minute window (`retryAfter` near 60s) is waited out. Only the waits
// count, not requests or retry pauses, so that first window fits however long
// earlier attempts took. It runs inside `approve` after the funds have left,
// so a 429 whose window lasts an hour or a day fails the report (and lands in
// the log for support) rather than holding the send open for that window, and
// a waited window followed by a 5xx does not buy the next attempt a fresh one.
export const DEX_CONFIRM_RATE_LIMIT_WAIT_MS = 75000

// How long a dex report waits on autobot before confirming directly.
const AUTOBOT_REPORT_TIMEOUT_MS = 10000

/**
 * How long to wait before retrying a 429, given the attempt number and the
 * `retryAfter` seconds the API reported (if any).
 *
 * `retryAfter` is the window the API just gave, so it is waited out as it is:
 * doubling it on a later attempt would give up on a window that still fits the
 * quote. It has no ceiling here, since a retry inside the window only draws
 * another 429. Without one, the wait is this plugin's own doubling backoff,
 * up to `RATE_LIMIT_MAX_DELAY_MS`.
 */
export function rateLimitDelayMs(
  attempt: number,
  retryAfterSec: number | undefined
): number {
  if (retryAfterSec != null) {
    return Math.max(retryAfterSec * 1000, RATE_LIMIT_MIN_DELAY_MS)
  }
  return Math.min(
    RATE_LIMIT_MIN_DELAY_MS * 2 ** attempt,
    RATE_LIMIT_MAX_DELAY_MS
  )
}

/**
 * How far a reverse quote's order may exceed the send amount the quote priced,
 * as a multiplier. A fixed-rate order restates the quote with the provider's
 * own rounding: a live BTC order asked 0.00421549 against a quoted
 * 0.004214984832 (+0.012%).
 */
const REVERSE_DEPOSIT_ALLOWANCE = '1.01'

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

const asEvmAddress = (raw: unknown): string => {
  const address = asString(raw)
  if (!/^0x[0-9a-f]{40}$/i.test(address)) {
    throw new TypeError('Expected an EVM address')
  }
  return address
}

/**
 * Contract calldata, as whole bytes of hex without the `0x`, which is how a
 * hex memo takes it. Empty calldata is a plain transfer, so it is refused.
 */
const asCalldata = (raw: unknown): string => {
  const match = /^(?:0x)?((?:[0-9a-f]{2})+)$/i.exec(asString(raw))
  if (match == null) throw new TypeError('Expected calldata')
  return match[1]
}

/** Wei as a decimal string, from a decimal or `0x` hex string, or a number. */
const asWei = (raw: unknown): string => {
  const value =
    typeof raw === 'number' ? floatToDecimalString(raw) : asString(raw)
  if (!/^([0-9]+|0x[0-9a-f]+)$/i.test(value)) {
    throw new TypeError('Expected a wei amount')
  }
  return add(value, '0')
}

/**
 * The order behind a dex route. It has no deposit address: the source wallet
 * signs the contract call in `metadata` itself. `offChain` marks a route that
 * Houdini broadcasts on the user's behalf, which this plugin does not take. The
 * call itself is read by `asDexCall`, so that a blank or malformed part fails
 * this route alone and the log can name it with its order.
 */
const asHoudiniDexOrder = asObject({
  houdiniId: asString,
  expires: asOptional(asDate),
  outAmount: asOptional(asNumber),
  metadata: asObject({
    offChain: asOptional(asBoolean),
    to: asUnknown,
    data: asUnknown,
    value: asUnknown
  })
})

/** The contract call behind a dex route. */
const asDexCall = asObject({
  to: asEvmAddress,
  data: asCalldata,
  value: asWei
})

/** A dex order also carries what the quote needs once it is built. */
type HoudiniOrder = SwapOrder & {
  /** The id `dex/confirmTx` needs after broadcast. */
  dexOrderId?: string
  /** Why the exchange routes tried before this one failed, if any did. */
  exchangeFailure?: Error
}

/**
 * Convert a JSON float to a decimal string, expanding any scientific notation
 * (Houdini returns amounts as BSON doubles, so very small/large values can come
 * back as e.g. `2.53e-05`). biggystring needs a plain decimal string.
 */
export function floatToDecimalString(value: number): string {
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

/** What the sizing pass of a max request leaves for the real quote. */
interface MaxSizing {
  /** The kind of route the amount was sized for, once a sizing pass ran. */
  routeType?: string
  /**
   * The smallest minimum among the exchange routes that pass listed, in
   * display units. Houdini leaves a route out of a quote below its minimum, so
   * the real quote cannot name it.
   */
  smallestMin?: string
}

export function makeHoudiniPlugin(opts: EdgeCorePluginOptions): EdgeSwapPlugin {
  const { io, log } = opts
  const { fetchCors = io.fetch } = io
  const { apiKey, apiSecret, autobotUrl } = asInitOptions(opts.initOptions)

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
   * The endpoints with a spent rate-limit budget, and which budget it is. The
   * reply is logged when the budget runs out (it has the request id Houdini
   * support asks for) and the endpoint when it answers again. The calls in
   * between would only repeat the first line.
   */
  const rateLimits = new Map<string, string>()

  /**
   * Reads an accepted reply. One that is not JSON (a proxy's HTML page served
   * with a 200), or that does not fit the cleaner, goes to the log. The error
   * names the endpoint and status only, because the parser's own message
   * quotes the body and means nothing to the user. A connection that drops
   * partway through the body is a request that never got its answer.
   */
  async function readReply<T>(
    endpoint: string,
    response: EdgeFetchResponse,
    cleaner: Cleaner<T>
  ): Promise<T> {
    let text: string
    try {
      text = await response.text()
    } catch (error: unknown) {
      const detail = String(error)
      log.warn(
        `Houdini ${endpoint} reply (${response.status}) was cut off:`,
        detail
      )
      throw new HoudiniUnreachableError(detail)
    }
    try {
      return asJSON(cleaner)(text)
    } catch (error: unknown) {
      log.warn(
        `Unexpected Houdini ${endpoint} reply (${response.status}):`,
        String(error),
        loggedReply(text)
      )
      throw new HoudiniUnreadableError(endpoint, response.status)
    }
  }

  /**
   * The rows of a list this plugin can read. A list with rows but none it can
   * read is an unreadable reply, not an empty answer, which would name the
   * pair as the problem. The log gets the request and the first bad row with
   * the reason it was refused, since the rows of one reply share a shape.
   */
  function readRows<T>(
    endpoint: string,
    response: EdgeFetchResponse,
    requestPath: string,
    rows: unknown[],
    cleaner: Cleaner<T>
  ): T[] {
    const readable: T[] = []
    let firstProblem: string | undefined
    for (const row of rows) {
      try {
        readable.push(cleaner(row))
      } catch (error: unknown) {
        if (firstProblem == null) {
          firstProblem = `${String(error)} in ${JSON.stringify(row)}`
        }
      }
    }
    if (firstProblem != null) {
      log.warn(
        `Houdini ${requestPath} reply has ${
          rows.length - readable.length
        } unreadable rows of ${rows.length}, the first:`,
        loggedReply(firstProblem)
      )
      if (readable.length === 0) {
        throw new HoudiniUnreadableError(endpoint, response.status)
      }
    }
    return readable
  }

  /**
   * Reads and logs a reply the API refused with an error status. The log line
   * names `subject`, the request or route, to tell overlapping quotes apart.
   */
  async function readFailedReply(
    endpoint: string,
    response: EdgeFetchResponse,
    subject: string
  ): Promise<HoudiniFailure> {
    const text = await readErrorText(response)
    const failure = readHoudiniFailure(endpoint, response.status, text)
    const line = `Houdini ${subject} error (${response.status}):`
    // A pair Houdini does not serve is no fault, and the error says it all. A
    // limit is a warning, since the app's default log level drops anything
    // less and this line is the only record of the number Houdini stated.
    if (
      failure.code != null &&
      UNSUPPORTED_TOKEN_CODES.includes(failure.code)
    ) {
      log(line, loggedReply(text))
    } else {
      log.warn(line, loggedReply(text))
    }
    return failure
  }

  /**
   * Every call to the partner API. A rate-limited call is a
   * `HoudiniRateLimitError`, which `waitOutRateLimits` can retry. A call that
   * gets no answer at all is a `HoudiniUnreachableError`. Any other status is
   * handed back untouched for the caller to interpret.
   */
  async function requestHoudini(
    path: string,
    init: { method?: string; body?: string }
  ): Promise<EdgeFetchResponse> {
    const [endpoint] = path.split('?')
    let response: EdgeFetchResponse
    try {
      response = await fetchCors(HOUDINI_URI + path, {
        ...init,
        headers,
        corsBypass
      })
    } catch (error: unknown) {
      throw new HoudiniUnreachableError(String(error))
    }
    if (response.status !== 429) {
      if (rateLimits.delete(endpoint)) {
        log(`Houdini ${endpoint} rate limit cleared`)
      }
      return response
    }

    const text = await readErrorText(response)
    const rateLimit = asHoudiniRateLimitError(text)
    const windowType = rateLimit?.meta?.windowType ?? 'unknown'
    if (rateLimits.get(endpoint) !== windowType) {
      rateLimits.set(endpoint, windowType)
      log.warn(`Houdini ${endpoint} rate limited:`, loggedReply(text))
    }
    throw new HoudiniRateLimitError(rateLimit?.retryAfter)
  }

  /**
   * Runs a call again behind each window the API reports, until it answers or
   * the retries are spent.
   *
   * A window that outlives the deadline gains nothing, so the call fails as a
   * rate limit right away rather than hanging the user for the full window. A
   * quote's deadline is the moment its id expires (about 60s after it is
   * issued) or the user stops waiting. Each wait is taken out of an allowance,
   * and a window longer than what is left fails the same way.
   */
  async function waitOutRateLimits<T>(
    endpoint: string,
    call: () => Promise<T>,
    wait: RateLimitWait
  ): Promise<T> {
    const { deadlineMs, allowance, isAbandoned = () => false } = wait
    for (let attempt = 0; ; ++attempt) {
      try {
        return await call()
      } catch (error: unknown) {
        if (!(error instanceof HoudiniRateLimitError)) throw error

        const delayMs = rateLimitDelayMs(attempt, error.retryAfterSec)
        const waitStartMs = Date.now()
        if (
          attempt >= RATE_LIMIT_MAX_RETRIES ||
          (deadlineMs != null && waitStartMs + delayMs >= deadlineMs) ||
          (allowance != null && delayMs > allowance.waitMs)
        ) {
          log(
            `Houdini ${endpoint} still rate limited, giving up after attempt ${
              attempt + 1
            } with ${delayMs}ms to wait`
          )
          throw error
        }
        await snooze(delayMs)
        if (allowance != null) allowance.waitMs -= Date.now() - waitStartMs
        if (isAbandoned()) throw error
      }
    }
  }

  /** A `requestHoudini` call for a quote, which logs one that gets no answer. */
  async function requestForQuote(
    path: string,
    init: { method?: string; body?: string } = {}
  ): Promise<EdgeFetchResponse> {
    try {
      return await requestHoudini(path, init)
    } catch (error: unknown) {
      if (error instanceof HoudiniUnreachableError) {
        log.warn(`Houdini ${path} request failed:`, error.detail)
      }
      throw error
    }
  }

  const TOKEN_ID_CACHE_TTL_MS = 10 * 60 * 1000
  interface TokenIdCacheEntry {
    lookup: Promise<string | undefined>
    expires: number
  }

  /**
   * Memoized chain -> (addressKey -> tokenId) lookups, so repeat quotes on the
   * same assets do not re-hit `GET /tokens`.
   *
   * A cached `undefined` is a MISS the provider answered: it listed this chain's
   * tokens and none matched. That is a stable fact for the session, and caching
   * it is what keeps a chain the provider serves no native for from spending a
   * rate-limited call on every quote. This is the whole mechanism by which an
   * unserved chain declines cheaply, so the chain table never has to assert
   * which chains are served.
   *
   * Entries are the in-flight promises, so concurrent askers share one call.
   *
   * Entries EXPIRE. Houdini renames, delists and relists assets, so a hit
   * cached for the life of the plugin eventually names a token id the provider
   * has dropped, and a cached miss refuses a pair the provider has since
   * listed. `.cursor/BUGBOT.md`'s `catalog-cache-expiry` is explicit that "these
   * do not change" is not a reason to skip the TTL.
   */
  const tokenIdCache = new Map<string, TokenIdCacheEntry>()

  async function resolveTokenId(
    chain: string,
    contractAddress: string | undefined
  ): Promise<string | undefined> {
    const addressKey = contractAddress?.toLowerCase() ?? 'native'
    const cacheKey = `${chain}:${addressKey}`
    const cached = tokenIdCache.get(cacheKey)
    if (cached != null && cached.expires > Date.now()) {
      return await cached.lookup
    }

    // The IN-FLIGHT promise is what gets cached, not its result. A quote
    // resolves both legs with `Promise.all`, so a same-asset quote asks the
    // same question twice at once; caching only on completion lets both miss
    // and spend two calls on one answer.
    //
    // A shared lookup is one attempt and never waits. Each quote that shares
    // it waits out a rate limit on its own deadline, then comes back here and
    // joins or starts the next attempt.
    const lookup = fetchTokenId(chain, contractAddress, addressKey)
    const entry: TokenIdCacheEntry = {
      lookup,
      expires: Date.now() + TOKEN_ID_CACHE_TTL_MS
    }
    tokenIdCache.set(cacheKey, entry)
    // A rejected lookup must not stick, for the same reason a failure is not a
    // decline: the provider never answered. Only evict THIS entry: a retry may
    // already have replaced it, and dropping the newer one would spend an extra
    // call to learn the same answer.
    lookup.catch(() => {
      if (tokenIdCache.get(cacheKey) === entry) tokenIdCache.delete(cacheKey)
    })
    return await lookup
  }

  async function fetchTokenId(
    chain: string,
    contractAddress: string | undefined,
    addressKey: string
  ): Promise<string | undefined> {
    // The lowercased key goes on the wire, not Edge's own spelling. EVM token
    // metadata carries checksummed (mixed-case) contract addresses, and a
    // case-sensitive filter on the provider's side answers a checksummed
    // address with no tokens at all, which this plugin would then report as a
    // pair Houdini cannot route. Matching below is lowercased for the same
    // reason, so sending the same form keeps query and match in agreement.
    const query =
      contractAddress != null
        ? `tokens?chain=${chain}&address=${addressKey}&pageSize=100`
        : `tokens?chain=${chain}&mainnet=true&pageSize=100`
    const response = await requestForQuote(query)
    if (!response.ok) {
      // Nothing is cached, and nothing is RETURNED either. Returning a miss
      // here would be indistinguishable from the provider answering "no such
      // token", so a bad minute at the API would read to the user as a pair
      // Houdini cannot route. Throwing names the real cause, the same way the
      // quote path surfaces its own failures.
      // The status rides along because a lookup failure reads like a missing
      // token without it.
      const failure = await readFailedReply('tokens', response, query)
      throw new Error(
        failure.fromEnvelope
          ? `${failure.message} (${response.status})`
          : failure.message
      )
    }
    const { tokens } = await readReply(
      'tokens',
      response,
      asHoudiniTokensResponse
    )
    const readableTokens = readRows(
      'tokens',
      response,
      query,
      tokens,
      asHoudiniToken
    )

    // The query already scopes the answer: `mainnet=true` is the catalogue's own
    // definition of a chain's coin, and `address=` names one contract. Testing
    // the rows again only adds ways to miss. A coin's address field is not a
    // reliable signal (`null` on most chains, `""` on some, a contract-style
    // address on TON), and a row's `chain` is not always the name the query
    // used (a `bitcoincash` query answers with rows on `bch`).
    const match = readableTokens.find(
      token =>
        contractAddress == null || token.address?.toLowerCase() === addressKey
    )

    return match?.id
  }

  /**
   * Tells Houdini directly that a dex order's transaction is on chain, the
   * fallback for a report autobot could not take. The funds have already left
   * the wallet by then, so a failure here is logged for support rather than
   * reported as a failed send.
   *
   * The broadcast cannot be repeated and this report is the only thing tying
   * the transaction to the order on Houdini's side, so a dropped call or a 5xx
   * is retried a few times first. A 4xx is the API refusing the report, and a
   * spent rate-limit budget has already waited out its own retries, so neither
   * is tried again. The attempt that gives up is logged as an error with the
   * order and the transaction, which is the pair a manual report needs.
   */
  async function confirmDexTx(id: string, txHash: string): Promise<void> {
    const allowance = { waitMs: DEX_CONFIRM_RATE_LIMIT_WAIT_MS }
    for (let attempt = 1; attempt <= DEX_CONFIRM_MAX_ATTEMPTS; ++attempt) {
      let failure: string
      let retryable: boolean
      try {
        const response = await waitOutRateLimits(
          'dex/confirmTx',
          async () =>
            await requestHoudini('dex/confirmTx', {
              method: 'POST',
              body: JSON.stringify({ id, txHash })
            }),
          { allowance }
        )
        if (response.ok) return
        failure = `${response.status} ${loggedReply(
          await readErrorText(response)
        )}`
        retryable = response.status >= 500
      } catch (error: unknown) {
        failure =
          error instanceof HoudiniUnreachableError
            ? error.detail
            : String(error)
        retryable = !(error instanceof HoudiniRateLimitError)
      }
      if (!retryable || attempt === DEX_CONFIRM_MAX_ATTEMPTS) {
        log.error(
          `Houdini dex/confirmTx failed for order ${id}, tx ${txHash} (attempt ${attempt} of ${DEX_CONFIRM_MAX_ATTEMPTS}): ${failure}`
        )
        return
      }
      log(
        `Houdini dex/confirmTx attempt ${attempt} of ${DEX_CONFIRM_MAX_ATTEMPTS} failed for order ${id}, trying again: ${failure}`
      )
      await snooze(DEX_CONFIRM_RETRY_DELAY_MS * attempt)
    }
  }

  /**
   * Hands a dex order's transaction to autobot, which confirms it with Houdini
   * and keeps trying until Houdini accepts or refuses it. A dex order starts
   * on Houdini's side only once this report lands, and an app closed right
   * after the broadcast would drop a report made from here. Without an
   * autobot configured, or when autobot does not take the report within
   * `AUTOBOT_REPORT_TIMEOUT_MS`, the report goes to Houdini directly instead.
   */
  async function reportDexTx(orderId: string, txHash: string): Promise<void> {
    if (autobotUrl == null) {
      await confirmDexTx(orderId, txHash)
      return
    }
    let failure: string
    try {
      const response = await promiseWithTimeout(
        io.fetch(new URL('/api/houdini', autobotUrl).toString(), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId, txHash })
        }),
        AUTOBOT_REPORT_TIMEOUT_MS
      )
      if (response.ok) return
      failure = `${response.status} ${loggedReply(await response.text())}`
    } catch (error: unknown) {
      failure = String(error)
    }
    log.warn(
      `Autobot did not take the report for Houdini order ${orderId}, tx ${txHash}, confirming directly: ${failure}`
    )
    await confirmDexTx(orderId, txHash)
  }

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin,
    probeOnly: boolean,
    pricingDeadlineMs: number,
    sizing: MaxSizing
  ): Promise<HoudiniOrder> => {
    const { fromWallet, toWallet, quoteFor, nativeAmount } = request

    // A `max` request is resolved to a balance-sized `from` request by
    // `getMaxSwappable` before it reaches this function.
    const reverseQuote = quoteFor === 'to'
    const limitDirection = reverseQuote ? 'to' : 'from'

    const fromMainnet =
      MAINNET_CODE_TRANSCRIPTION[
        fromWallet.currencyInfo.pluginId as EdgeCurrencyPluginId
      ]
    const toMainnet =
      MAINNET_CODE_TRANSCRIPTION[
        toWallet.currencyInfo.pluginId as EdgeCurrencyPluginId
      ]
    if (fromMainnet == null || toMainnet == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const { fromContractAddress, toContractAddress } = getContractAddresses(
      request
    )

    const isSyntheticDestination = toWallet.id.startsWith(
      SYNTHETIC_WALLET_ID_PREFIX
    )
    // A failure on one side fails the quote, and then a lookup still waiting
    // out a rate limit on the other has nobody to answer:
    let lookupsFailed = false
    const lookUpToken = async (
      chain: string,
      contractAddress: string | undefined
    ): Promise<string | undefined> =>
      await waitOutRateLimits(
        'tokens',
        async () => await resolveTokenId(chain, contractAddress),
        { deadlineMs: pricingDeadlineMs, isAbandoned: () => lookupsFailed }
      )
    const [
      fromTokenId,
      toTokenId,
      fromAddress,
      toAddress,
      toMemos
    ] = await Promise.all([
      lookUpToken(fromMainnet, fromContractAddress),
      lookUpToken(toMainnet, toContractAddress),
      getAddress(fromWallet, addressTypeMap[fromWallet.currencyInfo.pluginId]),
      getPayoutAddress(toWallet, isSyntheticDestination),
      getDestinationMemos(toWallet)
    ]).catch((error: unknown) => {
      lookupsFailed = true
      throw error
    })

    if (fromTokenId == null || toTokenId == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    // The order pays out to an address Houdini accepts, while the saved action
    // keeps the address the user entered:
    const orderAddress =
      toWallet.currencyInfo.pluginId === 'zcash'
        ? getZcashOrderAddress(toAddress)
        : toAddress

    // The quote amount is in the display units of whichever side the caller
    // fixed: the `from` amount normally, or the `to` (receive) amount for a
    // reverse quote, which Houdini prices via `amountType=receive`.
    const exchangeAmount = reverseQuote
      ? nativeToDenomination(toWallet, nativeAmount, request.toTokenId)
      : nativeToDenomination(fromWallet, nativeAmount, request.fromTokenId)

    /**
     * True when an order's amount is the very double this request sent, which
     * makes it the requested amount. Houdini handles amounts as doubles, and a
     * wei-precise send amount (a max swap's balance less fees) does not survive
     * the trip: about a third of 18-decimal amounts read back a wei or more
     * high.
     */
    const echoesRequestAmount = (amount: string | number): boolean =>
      !reverseQuote && Number(amount) === Number(exchangeAmount)

    /**
     * The limit error for a max amount that the network fee took below every
     * exchange route the sizing pass found, when that is what happened.
     */
    const belowSizedMinimum = (): Error | undefined => {
      const { smallestMin } = sizing
      if (smallestMin == null || !lt(exchangeAmount, smallestMin)) return
      return new SwapBelowLimitError(
        swapInfo,
        // Rounds UP, so the floor is never below the provider's own:
        decimalToNativeAmount(
          fromWallet,
          smallestMin,
          request.fromTokenId,
          'up'
        ),
        limitDirection
      )
    }

    // Fetch quotes and keep the best private route. Pricing by the receive
    // amount (`amountType=receive`) is only offered on fixed-rate quotes.
    const quotesPath =
      `quotes?amount=${exchangeAmount}&from=${fromTokenId}&to=${toTokenId}` +
      (reverseQuote ? '&amountType=receive&fixed=true' : '')
    const quoteResponse = await waitOutRateLimits(
      'quotes',
      async () => await requestForQuote(quotesPath),
      { deadlineMs: pricingDeadlineMs }
    )
    if (!quoteResponse.ok) {
      const failure = await readFailedReply('quotes', quoteResponse, quotesPath)
      // A max the fee took to zero can be refused as invalid rather than as too
      // low, so the sized minimum is checked whatever the code:
      throw belowSizedMinimum() ?? asRouteFailure(failure, request).report
    }
    const quotesReply = await readReply(
      'quotes',
      quoteResponse,
      asHoudiniQuotesResponse
    )
    const quotes = readRows(
      'quotes',
      quoteResponse,
      quotesPath,
      quotesReply.quotes,
      asHoudiniQuote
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
    // Houdini prices exact-out on fixed-rate quotes alone, and lists private
    // routes for them only at some amounts, so a private request priced by the
    // receive side can find nothing and decline. That is the honest answer:
    // the caller can re-price by the send side and keep its privacy, which is
    // what the swap and send scenes' fixed-to fallbacks do.
    const privateOnly = request.privacy === 'required'

    // A dex route is an on-chain contract call that the user's own wallet
    // signs, so it links the two sides in public. That rules it out for any
    // request that asked for privacy. A plain request may take one, ranked
    // after every exchange route, because some destinations are served in no
    // other way: every route into Monad is a dex route. It is taken only in
    // the shape this plugin can execute: a native coin on an EVM chain, priced
    // on the send side (dex routes serve no receive-priced quote), with no
    // token approval to sign first.
    //
    // The sizing pass of a max request reserves gas for the route it found. A
    // dex call costs more than the transfer behind an exchange route, so an
    // amount sized for a transfer cannot pay for one, whichever routes the
    // real quote gets back. A pair with dex routes alone keeps them.
    const dexSupported =
      !privateOnly &&
      !reverseQuote &&
      request.fromTokenId == null &&
      fromWallet.currencyInfo.evmChainId != null
    const sizedForTransfer =
      sizing.routeType != null && sizing.routeType !== 'dex'
    if (
      dexSupported &&
      sizedForTransfer &&
      quotes.some(quote => quote.type === 'dex')
    ) {
      log(
        'Houdini max swap skips dex routes, which cost more gas than the amount leaves'
      )
    }
    const dexAllowed = dexSupported && !sizedForTransfer
    const routeRank = (type: string): number =>
      type === 'private' ? 0 : type === 'standard' ? 1 : 2

    const candidateQuotes = quotes
      .filter(
        quote =>
          quote.type === 'private' ||
          (!privateOnly && quote.type === 'standard') ||
          (dexAllowed &&
            quote.type === 'dex' &&
            quote.requiresApproval !== true)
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
          const aIn = floatToDecimalString(a.amountIn ?? 0)
          const bIn = floatToDecimalString(b.amountIn ?? 0)
          return lt(aIn, bIn) ? -1 : gt(aIn, bIn) ? 1 : 0
        }
        const aOut = floatToDecimalString(a.amountOut)
        const bOut = floatToDecimalString(b.amountOut)
        return gt(aOut, bOut) ? -1 : lt(aOut, bOut) ? 1 : 0
      })

    if (candidateQuotes.length === 0) {
      if (quotes.length > 0) {
        log(
          `Houdini ${quotesPath} listed ${quotes.length} routes, none of which fits the request:`,
          JSON.stringify({
            listed: quotes.map(({ type, requiresApproval }) =>
              requiresApproval === true ? `${type} (needs approval)` : type
            ),
            privateOnly,
            dexAllowed
          })
        )
      }
      throw belowSizedMinimum() ?? new SwapCurrencyError(swapInfo, request)
    }

    // The send amount a receive-priced route quotes is what bounds the deposit
    // its order asks for, so a route that quotes none is not taken. Its limits
    // still count when no route accepts the amount.
    const pricedQuotes = candidateQuotes.filter(
      quote => !reverseQuote || quote.amountIn != null
    )
    if (pricedQuotes.length < candidateQuotes.length) {
      log(
        `Houdini skipped ${candidateQuotes.length - pricedQuotes.length} of ${
          candidateQuotes.length
        } routes that quote no send amount`
      )
    }

    // The most permissive bound across the candidates, picked with biggystring
    // on the expanded decimal strings, not `Math.min`/`Math.max` over the JSON
    // floats.
    const widest = (
      pick: (candidate: HoudiniQuote) => number | undefined,
      wider: (a: string, b: string) => boolean
    ): string | undefined =>
      candidateQuotes
        .map(pick)
        .filter((value): value is number => value != null)
        .map(floatToDecimalString)
        .reduce<string | undefined>(
          (best, value) => (best == null || wider(value, best) ? value : best),
          undefined
        )

    // Keep the routes that actually accept this amount, rather than
    // rejecting the swap when only the top route is out of range.
    const inRangeQuotes = pricedQuotes.filter(isWithinLimits)
    if (inRangeQuotes.length === 0) {
      // No route accepts the amount. Surface the most permissive limit, in
      // the units (and direction) of the side the caller fixed.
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
          pricedQuotes[0]?.amountIn == null
            ? undefined
            : floatToDecimalString(pricedQuotes[0].amountIn)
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
    // Creating an order fails per route: a fixed-rate route's static deposit
    // address can be held by another live order (409 STATIC_DEPOSIT_IN_USE),
    // and Houdini intermittently cannot price one route (503
    // PRICE_QUOTES_NOT_RETRIEVED) while the next creates fine. A failed create
    // therefore falls through to the next-best in-range route, except a
    // rejection every route would repeat (`failsEveryRoute`), which reports at
    // once, and a spent rate limit, which every route shares.
    const destinationTag = toMemos.length > 0 ? toMemos[0].value : undefined

    /**
     * Creates the order behind a candidate. A failure that leaves other routes
     * worth trying is a `RouteFailure`, and one that every route would repeat
     * is a `RouteFailure` that ends the quote. So does a spent rate limit,
     * which is thrown as itself.
     *
     * A rate limit is waited out only while the quote id is still good and the
     * user is still looking, whichever ends first.
     */
    const createOrder = async <T>(
      body: object,
      candidate: HoudiniQuote,
      cleaner: Cleaner<T>
    ): Promise<T> => {
      try {
        const response = await waitOutRateLimits(
          'exchanges',
          async () =>
            await requestForQuote('exchanges', {
              method: 'POST',
              body: JSON.stringify(body)
            }),
          {
            deadlineMs: Math.min(
              quoteValidUntilMs(candidate),
              pricingDeadlineMs
            )
          }
        )
        if (response.ok) return await readReply('exchange', response, cleaner)

        const failure = await readFailedReply(
          'exchange',
          response,
          `exchange for quote ${candidate.quoteId}`
        )
        throw asRouteFailure(failure, request, {
          endsQuote: failsEveryRoute(response.status, failure),
          missedLimit: reverseQuote
            ? nearerLimit(exchangeAmount, candidate.minOut, candidate.maxOut)
            : nearerLimit(exchangeAmount, candidate.min, candidate.max)
        })
      } catch (error: unknown) {
        if (
          error instanceof HoudiniUnreachableError ||
          error instanceof HoudiniUnreadableError
        ) {
          throw new RouteFailure(error, FAILURE_RANK.pluginReason)
        }
        throw error
      }
    }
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
      sizing.routeType = best.type
      sizing.smallestMin = widest(
        candidate => (candidate.type === 'dex' ? undefined : candidate.min),
        lt
      )
      return makeHoudiniOrder(
        {
          houdiniId: '',
          depositAddress: fromAddress,
          depositTag: undefined,
          expires: undefined,
          inAmount: best.amountIn ?? 0,
          outAmount: best.amountOut
        },
        best,
        true
      )
    }

    const routes = inRangeQuotes.slice(0, 3)
    let topFailure: RouteFailure | undefined
    let exchangeFailure: Error | undefined
    for (let i = 0; i < routes.length; ++i) {
      const candidate = routes[i]
      // A slow failure can use up the time the user waits for a quote:
      if (topFailure != null && Date.now() >= pricingDeadlineMs) {
        log.warn(
          `Houdini quote ran out of time with ${
            routes.length - i
          } routes left to try`
        )
        break
      }
      try {
        if (candidate.type !== 'dex') return await createDepositOrder(candidate)
        const order = await createDexOrder(candidate)
        return { ...order, exchangeFailure }
      } catch (error: unknown) {
        if (!(error instanceof RouteFailure) || error.endsQuote) {
          const report = error instanceof RouteFailure ? error.report : error
          // A refusal and a rate limit are already in the log with the reply:
          const line = `Houdini ${candidate.type} route ${candidate.quoteId} ended the quote:`
          if (error instanceof RouteFailure) log(line, String(report))
          else if (!(error instanceof HoudiniRateLimitError)) {
            log.warn(line, String(report))
          }
          // What Houdini said about an earlier route tells the user more than
          // a rate limit does, or a refusal that carries no reason of
          // Houdini's own, such as a proxy's page. A sentence this plugin
          // wrote does not.
          const lacksReason =
            error instanceof HoudiniRateLimitError ||
            (error instanceof RouteFailure &&
              error.rank === FAILURE_RANK.pluginReason)
          if (
            lacksReason &&
            topFailure != null &&
            topFailure.rank > FAILURE_RANK.pluginReason
          ) {
            throw topFailure.report
          }
          throw report
        }
        const line = `Houdini ${candidate.type} route ${candidate.quoteId} failed`
        const { refusedOrder } = error
        if (refusedOrder == null) {
          log(`${line}:`, error.message)
        } else {
          const { houdiniId, problem = '' } = refusedOrder
          log.warn(
            `${line} with order ${houdiniId}:`,
            error.message,
            loggedReply(problem)
          )
        }
        if (topFailure == null || error.rank >= topFailure.rank) {
          topFailure = error
        }
        // Every exchange route comes before the first dex route:
        if (candidate.type !== 'dex') exchangeFailure = topFailure.report
      }
    }
    throw topFailure?.report ?? new Error('Houdini: no route created an order')

    async function createDepositOrder(
      candidate: HoudiniQuote
    ): Promise<HoudiniOrder> {
      const order = await createOrder(
        {
          addressTo: orderAddress,
          quoteId: candidate.quoteId,
          refundAddress: fromAddress,
          ...(destinationTag == null ? {} : { destinationTag })
        },
        candidate,
        asHoudiniOrder
      )
      return makeHoudiniOrder(order, candidate)
    }

    function makeHoudiniOrder(
      order: ReturnType<typeof asHoudiniOrder>,
      usedQuote: HoudiniQuote,
      isProbe: boolean = false
    ): SwapOrder {
      // Both amounts round DOWN: the deposit so it never exceeds what the user
      // asked to send, and the receive amount so the figure shown is never
      // larger than what actually arrives. An echo of the request spends
      // exactly the requested amount.
      const fromNativeAmount = echoesRequestAmount(order.inAmount)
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
      //
      // An order for less than a `from` request was priced on something else,
      // and the user would send less than they entered.
      //
      // The sizing pass signs nothing, and its amount is replaced by what the
      // wallet can spend, so neither check applies to it.
      const requestedBound =
        request.quoteFor === 'from'
          ? request.nativeAmount
          : reverseDepositBound(usedQuote)
      if (
        !isProbe &&
        requestedBound != null &&
        gt(fromNativeAmount, requestedBound)
      ) {
        throw amountMismatch(
          'Houdini returned a deposit amount above the requested amount',
          order.houdiniId
        )
      }
      if (
        !isProbe &&
        request.quoteFor === 'from' &&
        lt(fromNativeAmount, request.nativeAmount)
      ) {
        throw amountMismatch(
          'Houdini returned a deposit amount below the requested amount',
          order.houdiniId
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

    /**
     * An order whose amount disagrees with the request. Nothing has been paid,
     * so it is only this route's failure.
     */
    function amountMismatch(message: string, houdiniId: string): RouteFailure {
      return new RouteFailure(new Error(message), FAILURE_RANK.pluginReason, {
        refusedOrder: { houdiniId }
      })
    }

    /**
     * The most a reverse quote's order may ask the user to send: the smaller
     * of the route's quoted send amount, plus `REVERSE_DEPOSIT_ALLOWANCE` for
     * the provider's own rounding, and the route's from-side ceiling. A route
     * that quotes no send amount is never a candidate, so only the ceiling can
     * be missing.
     */
    function reverseDepositBound(quote: HoudiniQuote): string | undefined {
      const bounds: string[] = []
      if (quote.amountIn != null) {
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
      if (quote.max != null) {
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
     * execute it: an on-chain call with a target, calldata and a value. A
     * route Houdini would broadcast itself, or one missing any of those, is a
     * route failure, so the next candidate gets its turn.
     */
    async function createDexOrder(
      candidate: HoudiniQuote
    ): Promise<HoudiniOrder> {
      const dexOrder = await createOrder(
        {
          addressFrom: fromAddress,
          addressTo: orderAddress,
          quoteId: candidate.quoteId,
          signatures: [],
          ...(destinationTag == null ? {} : { destinationTag })
        },
        candidate,
        asHoudiniDexOrder
      )
      const { houdiniId, metadata } = dexOrder
      const { offChain = false, to, data, value } = metadata
      // Calldata is long, so it goes last, where the log cuts it short:
      const unsignable = (reason: string): RouteFailure =>
        new RouteFailure(
          new Error('Houdini: this route needs a step Edge cannot sign'),
          FAILURE_RANK.pluginReason,
          {
            refusedOrder: {
              houdiniId,
              problem: `(${reason} in ${JSON.stringify({
                offChain,
                value,
                to,
                data
              })})`
            }
          }
        )
      if (offChain) throw unsignable('Houdini broadcasts it')
      let call: ReturnType<typeof asDexCall>
      try {
        call = asDexCall(metadata)
      } catch (error: unknown) {
        throw unsignable(String(error))
      }
      return makeDexSwapOrder(dexOrder, call, candidate)
    }

    function makeDexSwapOrder(
      dexOrder: ReturnType<typeof asHoudiniDexOrder>,
      call: ReturnType<typeof asDexCall>,
      candidate: HoudiniQuote
    ): HoudiniOrder {
      const { to, data, value: fromNativeAmount } = call

      // TRUST BOUNDARY, as for a deposit: the value is signed below, so it has
      // to match what the user asked to send. A dex route is taken on a
      // send-priced request only, so the request's own amount is the bound.
      //
      // A value that echoes the request is signed as given, even a wei off,
      // since the calldata carries the same figure and the call can fail on
      // any other.
      const echoesRequest = echoesRequestAmount(
        nativeToDenomination(fromWallet, fromNativeAmount, null)
      )
      if (!echoesRequest && gt(fromNativeAmount, request.nativeAmount)) {
        throw amountMismatch(
          'Houdini returned a transaction value above the requested amount',
          dexOrder.houdiniId
        )
      }
      if (!echoesRequest && lt(fromNativeAmount, request.nativeAmount)) {
        throw amountMismatch(
          'Houdini returned a transaction value below the requested amount',
          dexOrder.houdiniId
        )
      }
      if (dexOrder.outAmount == null) {
        log(
          `Houdini dex order ${dexOrder.houdiniId} states no receive amount, showing the quoted ${candidate.amountOut}`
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
        memos: [{ type: 'hex', value: data }],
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
      checkWhitelistedMainnetCodes(
        MAINNET_CODE_TRANSCRIPTION,
        request,
        swapInfo
      )

      // The probe flag rides the extra arguments `getMaxSwappable` forwards, so
      // only the max-sizing pass skips creating an exchange. The deadline rides
      // along too, so the sizing pass and the real quote share one budget, and
      // `sizing` tells the real quote which kind of route the amount fits.
      const pricingDeadlineMs = Date.now() + QUOTE_REQUEST_BUDGET_MS
      const sizing: MaxSizing = {}
      const newRequest = await getMaxSwappable(
        fetchSwapQuoteInner,
        request,
        true,
        pricingDeadlineMs,
        sizing
      )
      const swapOrder = await fetchSwapQuoteInner(
        newRequest,
        false,
        pricingDeadlineMs,
        sizing
      )
      const { dexOrderId, exchangeFailure } = swapOrder
      const quote = await makeSwapPluginQuote(swapOrder).catch(
        (error: unknown) => {
          // The balance pays for the amount but not for the contract call's
          // gas. The user never asked for that route, so the reason the
          // exchange route failed is the useful one.
          const { fromTokenId, fromWallet, nativeAmount } = newRequest
          const balance = fromWallet.balanceMap.get(fromTokenId) ?? '0'
          if (
            exchangeFailure != null &&
            asMaybeInsufficientFundsError(error) != null &&
            !lt(balance, nativeAmount)
          ) {
            log(
              `Houdini dex order ${
                dexOrderId ?? ''
              } costs more gas than the wallet has left:`,
              String(error)
            )
            throw exchangeFailure
          }
          throw error
        }
      )
      if (dexOrderId == null) return quote

      // A dex order starts on Houdini's side only once it is told the
      // transaction is out, so the approval reports the txid after broadcast.
      return {
        ...quote,
        async approve(opts?: EdgeSwapApproveOptions): Promise<EdgeSwapResult> {
          const result = await quote.approve(opts)
          await reportDexTx(dexOrderId, result.transaction.txid)
          return result
        }
      }
    }
  }
  return out
}
