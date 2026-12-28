import {
  add,
  ceil,
  div,
  eq,
  floor,
  gt,
  gte,
  lt,
  mul,
  round,
  sub
} from 'biggystring'
import {
  asArray,
  asJSON,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue
} from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeSwapApproveOptions,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeSwapResult,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTxActionSwap,
  SwapAboveLimitError,
  SwapBelowLimitError,
  SwapCurrencyError
} from 'edge-core-js/types'
import { base64 } from 'rfc4648'

import { lifi as lifiMapping } from '../../mappings/lifi'
import { div18 } from '../../util/biggystringplus'
import {
  addSwapNotes,
  checkInvalidTokenIds,
  denominationToNative,
  getCurrencyMultiplier,
  getMaxSwappable,
  getSwapNetworkFee,
  InvalidTokenIds,
  makeSwapPluginQuote,
  mapToStringMap,
  quoteFullBalance,
  SwapOrder
} from '../../util/swapHelpers'
import {
  convertRequest,
  describeReply,
  fetchInfo,
  fetchWaterfall,
  getAddress,
  makeQueryParams,
  promiseWithTimeout,
  snooze
} from '../../util/utils'
import { asOptionalBlank } from '../central/changenow'
import {
  asNumberString,
  EdgeSwapRequestPlugin,
  MakeTxParams,
  StringMap
} from '../types'
import {
  bufferSwapGasPrice,
  createEvmApprovalEdgeTransactions
} from './defiUtils'

const pluginId = 'lifi'
const swapInfo: EdgeSwapInfo = {
  pluginId,
  isDex: true,
  displayName: 'LI.FI',
  supportEmail: 'support@edge.app'
}

const asInitOptions = asObject({
  affiliateFeeBasis: asOptional(asString, '50'),
  appId: asOptional(asString, 'edge'),
  integrator: asOptional(asString, 'edgeapp')
})

const LIFI_SERVERS_DEFAULT = ['https://li.quest']
const EXPIRATION_MS = 1000 * 60
const EXCHANGE_INFO_UPDATE_FREQ_MS = 60000

// https://li.quest/v1/chains
const getParentTokenContractAddress = (pluginId: string): string => {
  switch (pluginId) {
    // chainType UTXO
    case 'bitcoin': {
      return 'bitcoin'
    }

    // chainType SVM
    case 'solana': {
      return '11111111111111111111111111111111'
    }

    // chainType SUI
    case 'sui': {
      return '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
    }

    // chainType EVM
    case 'celo': {
      return '0x471EcE3750Da237f93B8E339c536989b8978a438'
    }
    case 'metis': {
      return '0xDeadDeAddeAddEAddeadDEaDDEAdDeaDDeAD0000'
    }

    // chainType HyperCore, addressed like its spot tokens (see below)
    case 'hypercore': {
      return '0x0D01DC56DcaaCa66aD901c959B4011ec00000000'
    }
    default: {
      return '0x0000000000000000000000000000000000000000'
    }
  }
}

/**
 * LI.FI names a HyperCore spot token by its 16-byte token id, zero-padded to
 * an EVM-sized address. Edge stores the bare 16-byte id.
 */
const getLifiTokenAddress = (
  pluginId: string,
  contractAddress: string
): string =>
  pluginId === 'hypercore' ? `${contractAddress}00000000` : contractAddress

export const INVALID_TOKEN_IDS: InvalidTokenIds = {
  from: {},
  to: {
    zcash: [null]
  }
}

// Network names that don't match parent network currency code
// See https://docs.li.fi/list-chains-bridges-dexs#chains
const MAINNET_CODE_TRANSCRIPTION: StringMap = mapToStringMap(lifiMapping)

const asExchangeInfo = asObject({
  swap: asObject({
    plugins: asObject({
      lifi: asOptional(
        asObject({
          // perAssetSpread: asOptional(asArray(asAssetSpread)),
          // volatilitySpread: asOptional(asNumber),
          // likeKindVolatilitySpread: asOptional(asNumber),
          // daVolatilitySpread: asOptional(asNumber),
          lifiServers: asOptional(asArray(asString)),

          /**
           * Maximum slippage as a decimal, ie 0.01 for 1%. Overrides the
           * slippage LI.FI picks for the pair, so an unresponsive route can be
           * loosened without shipping a client release.
           *
           * The info server does not serve this yet: its own `asExchangeInfo`
           * enumerates `swap.plugins` without a `lifi` block and drops unknown
           * keys, which is also why `lifiServers` above never arrives. Adding
           * that block is what turns both into live config.
           */
          slippage: asOptional(asNumber)
        })
      )
    })
  })
})

const asToken = asObject({
  address: asString, // "0x2791bca1f2de4661ed88a30c99a7a9449aa84174",
  // chainId: asNumber, // 137,
  // symbol: asString, // "USDC",
  decimals: asNumber // 6,
  // name: asString, // "USDC",
  // priceUSD: asNumberString, // "1",
  // coinKey: asString // "USDC"
})

const asAction = asObject({
  // fromChainId: asNumber,
  // fromAmount: asNumberString,
  fromToken: asToken,
  // toChainId: asNumber,
  toToken: asToken
})

// const asFeeCost = asObject({
//   amount: asNumberString, // "56495962827064236208",
//   token: asToken
// })

const asEstimate = asObject({
  fromAmount: asNumberString, // "400000",
  toAmount: asNumberString, // "237318132569913",
  toAmountMin: asNumberString, // "225452225941418",
  // Message routes have nothing to approve:
  approvalAddress: asOptional(asString), // "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE",
  executionDuration: asNumber // 1168,
  // feeCosts: asArray(asFeeCost)
})

const asTransactionRequest = asObject({
  data: asString,
  to: asString, // '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE'
  value: asString, // '0x00'
  from: asString, // '0x0b0901e9cef9eaed5753519177e3c7cfd0ef96ef'
  chainId: asNumber, // 1
  gasPrice: asString, // '0x03aca2109d'
  gasLimit: asString // '0x08a3df'
})

/** Stands in as the spend target of a native SOL source. */
const SOLANA_SYSTEM_PROGRAM_ID = '11111111111111111111111111111111'

const asTransactionRequestSolana = asObject({
  data: asString
})

const asTransactionRequestSui = asObject({
  data: asString
})

const asIncludedStep = asObject({
  toolDetails: asObject({
    name: asString
  })
})

const asV1Quote = asObject({
  id: asString,
  type: asString,
  estimate: asEstimate,
  includedSteps: asArray(asIncludedStep),
  action: asOptional(asAction),
  transactionRequest: asUnknown
})

/**
 * A step that runs by signing messages LI.FI relays, rather than by sending a
 * transaction. This is how LI.FI moves funds out of HyperCore.
 */
const asV1MessageStep = asObject({
  executionType: asValue('message'),
  typedData: asArray(
    asObject({ primaryType: asString, message: asUnknown }).withRest
  )
})

/** Ties the relay's deposit to our address. */
const asNonceMapping = asObject({
  wallet: asString,
  depositor: asString
})

/** The HyperCore transfer that funds the route. */
const asSendAsset = asObject({
  destination: asString,
  sourceDex: asValue('spot'),
  destinationDex: asString,
  fromSubAccount: asValue(''),
  token: asString,
  amount: asString,
  nonce: asNumber
})

const asMaybeNonceMapping = asMaybe(asNonceMapping)
const asMaybeSendAsset = asMaybe(asSendAsset)

/** LI.FI truncates transfers to six decimals, so less than this may go missing. */
const SEND_PRECISION = '0.000001'
const MIN_LIMIT_DIGITS = 3
const SCALE_DIGITS = 18

interface CheckedSend {
  send: ReturnType<typeof asSendAsset>
  /** What the transfer moves, in native units. */
  sendNativeAmount: string
}

/**
 * Checks that a message route signs only a nonce mapping for our own address
 * and one spot transfer of the quoted token, for the amount the user
 * requested. Anything else, such as the agent keys and orders of Hyperliquid
 * trading steps, would let LI.FI's payload move funds the user never saw.
 * Returns the transfer, or a string saying why the route is refused.
 */
const checkMessageStep = (
  typedData: Array<{ primaryType: string; message: unknown }>,
  fromWallet: EdgeCurrencyWallet,
  fromTokenId: EdgeTokenId,
  fromAddress: string,
  lifiTokenAddress: string,
  requestedAmount: string
): CheckedSend | string => {
  // LI.FI pads the 16-byte token id that HyperCore names tokens by:
  const hyperCoreTokenId = lifiTokenAddress.toLowerCase().slice(0, -8)
  const sends: Array<ReturnType<typeof asSendAsset>> = []
  for (const { primaryType, message } of typedData) {
    if (primaryType === 'NonceMapping') {
      const mapping = asMaybeNonceMapping(message)
      if (mapping == null) return 'unrecognized nonce mapping'
      const { depositor, wallet } = mapping
      if (
        wallet.toLowerCase() !== fromAddress.toLowerCase() ||
        depositor.toLowerCase() !== fromAddress.toLowerCase()
      ) {
        return `nonce mapping for wallet ${wallet} and depositor ${depositor}, not ${fromAddress}`
      }
    } else if (primaryType === 'HyperliquidTransaction:SendAsset') {
      const send = asMaybeSendAsset(message)
      if (send == null) return 'transfer is not a plain spot transfer'
      if (send.token.split(':')[1]?.toLowerCase() !== hyperCoreTokenId) {
        return `transfer of ${send.token}, not ${hyperCoreTokenId}`
      }
      sends.push(send)
    } else {
      return `unexpected message ${primaryType}`
    }
  }
  if (sends.length !== 1) return `${sends.length} transfers, not 1`

  const [send] = sends
  const exactAmount = denominationToNative(fromWallet, send.amount, fromTokenId)
  const tolerance = denominationToNative(
    fromWallet,
    SEND_PRECISION,
    fromTokenId
  )
  if (
    gt(exactAmount, requestedAmount) ||
    gte(sub(requestedAmount, exactAmount), tolerance)
  ) {
    return `transfer of ${exactAmount} native units, not ${requestedAmount}`
  }
  return { send, sendNativeAmount: round(exactAmount, 0) }
}

const asRelayResponse = asObject({
  status: asValue('ok'),
  data: asObject({
    taskId: asOptionalBlank(asString)
  })
})

const asRelayStatus = asObject({
  status: asString,
  substatusMessage: asOptional(asString),
  sending: asOptional(
    asObject({
      txHash: asOptionalBlank(asString)
    })
  )
})

const asRelayError = asObject({ message: asString })

/** LI.FI's documented refusal, which it sends with a success status. */
const asRelayRefusal = asObject({
  status: asValue('error'),
  data: asObject({ message: asString })
})

/** How long to wait for the relay to answer before assuming it may have sent. */
const RELAY_TIMEOUT_MS = 1000 * 30
const RELAY_STATUS_POLL_MS = 2000
const RELAY_STATUS_TIMEOUT_MS = 1000 * 30

const asMaybeV1MessageStep = asMaybe(asV1MessageStep)
const asMaybeRelayResponse = asMaybe(asJSON(asRelayResponse))
const asMaybeRelayError = asMaybe(asJSON(asRelayError))
const asMaybeRelayRefusal = asMaybe(asJSON(asRelayRefusal))

/**
 * True if a relay reply proves that nothing was sent. A timeout or a rate
 * limit counts only when LI.FI itself answered, and not a proxy.
 */
const isRelayRefusal = (status: number, text: string): boolean => {
  if (status >= 200 && status < 300) return asMaybeRelayRefusal(text) != null
  if (status < 400 || status >= 500) return false
  if (status !== 408 && status !== 429) return true
  return asMaybeRelayError(text) != null
}

type ExchangeInfo = ReturnType<typeof asExchangeInfo>

let exchangeInfo: ExchangeInfo | undefined
let exchangeInfoLastUpdate: number = 0

/** LI.FI's code for a pair or an amount that no route serves. */
const NO_QUOTE_CODE = 1002
const asMaybeQuoteError = asMaybe(asJSON(asObject({ code: asNumber })))

/**
 * Throws the limit error behind a failed quote, if an amount limit caused it.
 *
 * LI.FI names the limits of each route it filtered out in the units of the
 * token that route moves at that point, which may not be the source token. The
 * amount it transferred is in the same units, so the two scale a limit back.
 */
const throwLimitError = (responseText: string, nativeAmount: string): void => {
  let below = responseText.includes('AMOUNT_TOO_LOW')
  let above = responseText.includes('AMOUNT_TOO_HIGH')
  let nativeMin: string | undefined
  let nativeMax: string | undefined

  for (const match of responseText.matchAll(
    /amount \((\d+)\) out of acceptable range \(min: (\d+), max: (\d+|Infinity)\)/g
  )) {
    const [, amount, min, max] = match
    // Too few digits would make the scaled limit wrong:
    const canScale = amount.length >= MIN_LIMIT_DIGITS
    const scale = (limit: string): string =>
      div(mul(limit, nativeAmount), amount, SCALE_DIGITS)

    if (lt(amount, min)) {
      below = true
      if (!canScale) continue
      const limit = ceil(scale(min), 0)
      if (nativeMin == null || lt(limit, nativeMin)) nativeMin = limit
    } else if (max !== 'Infinity' && gt(amount, max)) {
      above = true
      if (!canScale) continue
      const limit = floor(scale(max), 0)
      if (nativeMax == null || gt(limit, nativeMax)) nativeMax = limit
    }
  }

  if (below) throw new SwapBelowLimitError(swapInfo, nativeMin, 'from')
  if (above) throw new SwapAboveLimitError(swapInfo, nativeMax, 'from')
}

export function makeLifiPlugin(opts: EdgeCorePluginOptions): EdgeSwapPlugin {
  const { io, log } = opts
  const { fetchCors = io.fetch } = io
  const { affiliateFeeBasis } = asInitOptions(opts.initOptions)
  const affiliateFee = div18(affiliateFeeBasis, '10000')

  const headers = {
    'Content-Type': 'application/json'
  }

  /**
   * Hands a signed transfer to LI.FI. Returns the task id, or undefined if
   * there was no usable answer, in which case the transfer may have been sent.
   * Throws if LI.FI refused it. The transfer must reach one server only, since
   * a second one would refuse the nonce that the first one used.
   */
  const relayTransfer = async (
    server: string,
    body: string,
    txid: string
  ): Promise<string | undefined> => {
    let status: number
    let text: string
    try {
      const response = await promiseWithTimeout(
        fetchCors(`${server}/v1/advanced/relay`, {
          method: 'POST',
          headers,
          body
        }),
        RELAY_TIMEOUT_MS
      )
      status = response.status
      text = await promiseWithTimeout(
        response.text(),
        RELAY_TIMEOUT_MS
      ).catch((error: unknown) => String(error))
    } catch (error: unknown) {
      log.warn(`LI.FI: no relay answer for ${txid}, may have been sent`, error)
      return
    }
    if (isRelayRefusal(status, text)) {
      throw new Error(
        `Lifi could not relay the swap: ${describeReply(status, text)}`
      )
    }
    const taskId =
      status >= 200 && status < 300
        ? asMaybeRelayResponse(text)?.data.taskId
        : undefined
    if (taskId == null) {
      log.warn(
        `LI.FI: unusable relay answer for ${txid}, may have been sent`,
        new Error(`HTTP ${describeReply(status, text)}`)
      )
    }
    return taskId
  }

  /**
   * Gives the relay a moment to report the ledger hash, or a failure that
   * moved no funds. Returns neither if it reports nothing in time.
   */
  const pollRelay = async (
    servers: string[],
    taskId: string,
    fromChain: string,
    toChain: string
  ): Promise<{ failure?: string; hash?: string }> => {
    const statusParams = makeQueryParams({ taskId, fromChain, toChain })
    const problems = new Map<string, number>()
    const logProblem = (problem: string, detail: unknown): void => {
      const count = problems.get(problem) ?? 0
      if (count === 0) {
        log.warn(`LI.FI: relay task ${taskId} status: ${problem}`, detail)
      }
      problems.set(problem, count + 1)
    }

    const deadline = Date.now() + RELAY_STATUS_TIMEOUT_MS
    const withDeadline = async <T>(promise: Promise<T>): Promise<T> =>
      await promiseWithTimeout(promise, Math.max(0, deadline - Date.now()))

    let attempts = 0
    const poll = async (): Promise<{ failure?: string; hash?: string }> => {
      while (true) {
        const remaining = Math.max(0, deadline - Date.now())
        await snooze(Math.min(RELAY_STATUS_POLL_MS, remaining))
        if (Date.now() >= deadline) break
        ++attempts
        try {
          const response = await withDeadline(
            fetchWaterfall(fetchCors, servers, `v1/status?${statusParams}`, {
              headers
            })
          )
          if (!response.ok) {
            const text = await withDeadline(response.text())
            logProblem(`HTTP ${response.status}`, new Error(text.slice(0, 200)))
            continue
          }
          const reply = asRelayStatus(await withDeadline(response.json()))
          const hash = reply.sending?.txHash
          if (hash != null) return { hash }
          if (reply.status === 'FAILED') {
            return { failure: reply.substatusMessage ?? 'unknown' }
          }
          if (reply.status !== 'PENDING') {
            logProblem(
              `${reply.status} without a hash`,
              reply.substatusMessage ?? 'no message'
            )
          }
        } catch (error: unknown) {
          // Losing the connection here does not undo the transfer:
          logProblem('no usable answer', error)
        }
      }
      log.warn(
        `LI.FI: relay task ${taskId} reported no hash in time (${attempts} attempts)`
      )
      return {}
    }

    const out = await poll()
    if (problems.size > 0) {
      const counts = [...problems].map(([problem, n]) => `${problem} (${n}x)`)
      log.warn(`LI.FI: relay task ${taskId} problems: ${counts.join(', ')}`)
    }
    return out
  }

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin
  ): Promise<SwapOrder | EdgeSwapQuote> => {
    const {
      fromTokenId,
      toTokenId,
      nativeAmount,
      fromWallet,
      toWallet,
      quoteFor
    } = request
    // LI.FI quotes an amount to receive through `v1/quote/toAmount`, which this
    // plugin does not support:
    if (quoteFor !== 'from') {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const fromToken = fromWallet.currencyConfig.allTokens[fromTokenId ?? '']
    let fromContractAddress
    let sendingToken = false
    if (fromTokenId == null) {
      fromContractAddress = getParentTokenContractAddress(
        fromWallet.currencyInfo.pluginId
      )
    } else {
      sendingToken = true
      const contractAddress: string | undefined =
        fromToken?.networkLocation?.contractAddress
      fromContractAddress =
        contractAddress == null
          ? undefined
          : getLifiTokenAddress(
              fromWallet.currencyInfo.pluginId,
              contractAddress
            )
    }

    const toToken = toWallet.currencyConfig.allTokens[toTokenId ?? '']
    let toContractAddress
    if (toTokenId == null) {
      toContractAddress = getParentTokenContractAddress(
        toWallet.currencyInfo.pluginId
      )
    } else {
      const contractAddress: string | undefined =
        toToken?.networkLocation?.contractAddress
      toContractAddress =
        contractAddress == null
          ? undefined
          : getLifiTokenAddress(toWallet.currencyInfo.pluginId, contractAddress)
    }

    if (fromContractAddress == null || toContractAddress == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const { appId, integrator } = asInitOptions(opts.initOptions)

    // Do not support transfer between same assets
    if (
      fromWallet.currencyInfo.pluginId === toWallet.currencyInfo.pluginId &&
      request.fromTokenId === request.toTokenId
    ) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    let lifiServers: string[] = LIFI_SERVERS_DEFAULT

    checkInvalidTokenIds(INVALID_TOKEN_IDS, request, swapInfo)

    // Grab addresses:
    const fromAddress = await getAddress(fromWallet)
    const toAddress = await getAddress(toWallet)

    const fromMainnetCode =
      MAINNET_CODE_TRANSCRIPTION[fromWallet.currencyInfo.pluginId]
    const toMainnetCode =
      MAINNET_CODE_TRANSCRIPTION[toWallet.currencyInfo.pluginId]

    if (fromMainnetCode == null || toMainnetCode == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const now = Date.now()
    if (
      now - exchangeInfoLastUpdate > EXCHANGE_INFO_UPDATE_FREQ_MS ||
      exchangeInfo == null
    ) {
      try {
        const exchangeInfoResponse = await promiseWithTimeout(
          fetchInfo(fetchCors, `v1/exchangeInfo/${appId}`)
        )

        if (exchangeInfoResponse.ok === true) {
          exchangeInfo = asExchangeInfo(await exchangeInfoResponse.json())
          exchangeInfoLastUpdate = now
        } else {
          // Error is ok. We just use defaults
          const text: string = await exchangeInfoResponse.text()
          log.warn(
            `Error getting info server exchangeInfo. Using defaults... Error: ${text.slice(
              0,
              200
            )}`
          )
        }
      } catch (e: any) {
        log.warn(
          'Error getting info server exchangeInfo. Using defaults...',
          e.message
        )
      }
    }

    let slippage: number | undefined
    if (exchangeInfo != null) {
      const { lifi } = exchangeInfo.swap.plugins
      lifiServers = lifi?.lifiServers ?? lifiServers
      slippage = lifi?.slippage
    }

    const params = makeQueryParams({
      fromChain: fromMainnetCode,
      toChain: toMainnetCode,
      fromToken: fromContractAddress,
      toToken: toContractAddress,
      fromAmount: nativeAmount,
      fromAddress,
      toAddress,
      integrator,
      fee: affiliateFee,
      // Routes out of HyperCore only exist as signed messages:
      ...(fromWallet.currencyInfo.pluginId === 'hypercore'
        ? { executionType: 'all' }
        : {}),
      // LI.FI scales Mayan's 6-decimal HyperCore USDC amounts by its own
      // 8-decimal token, quoting 100 times too little, so Mayan stays off
      // HyperCore routes:
      ...(fromWallet.currencyInfo.pluginId === 'hypercore' ||
      toWallet.currencyInfo.pluginId === 'hypercore'
        ? { denyBridges: 'mayan' }
        : {}),
      // Omitting `slippage` lets LI.FI pick it per pair, which is far tighter
      // than a blanket maximum on liquid pairs and shrinks the window a
      // sandwich bot can extract. `makeQueryParams` emits a valueless key for
      // undefined, so the param has to be left out rather than passed empty.
      ...(slippage != null ? { slippage } : {})
    })
    // Get current pool
    const [quoteResponse] = await Promise.all([
      fetchWaterfall(fetchCors, lifiServers, `v1/quote?${params}`, {
        headers
      })
    ])

    if (!quoteResponse.ok) {
      const responseText = await quoteResponse.text()

      throwLimitError(responseText, nativeAmount)
      if (asMaybeQuoteError(responseText)?.code === NO_QUOTE_CODE) {
        throw new SwapCurrencyError(swapInfo, request)
      }
      throw new Error(
        `Lifi could not fetch v1/quote: ${describeReply(
          quoteResponse.status,
          responseText
        )}`
      )
    }

    const quoteJson = await quoteResponse.json()

    const quote = asV1Quote(quoteJson)
    const {
      action,
      estimate,
      includedSteps,
      transactionRequest: transactionRequestRaw
    } = quote
    const providers = includedSteps.map(s => s.toolDetails.name)
    const providersStr = providers.join(' -> ')
    const metadataNotes = `DEX Providers: ${providersStr}`
    const { approvalAddress, toAmount, toAmountMin, fromAmount } = estimate

    // LI.FI lists HyperCore's perp and spot USDC on one chain with different
    // decimals, so make sure it quoted the token we asked for:
    const isQuotedToken = (
      wallet: EdgeCurrencyWallet,
      tokenId: EdgeTokenId,
      address: string,
      token?: ReturnType<typeof asToken>
    ): boolean => {
      const { currencyConfig, currencyInfo } = wallet
      if (currencyInfo.pluginId !== 'hypercore') return true
      const multiplier = getCurrencyMultiplier(
        currencyInfo,
        currencyConfig.allTokens,
        tokenId
      )
      const decimals = multiplier.length - 1
      if (
        token != null &&
        token.address.toLowerCase() === address.toLowerCase() &&
        token.decimals === decimals
      ) {
        return true
      }
      log.warn(
        `LI.FI: refused quote ${quote.id} for HyperCore token ${
          token == null ? 'unknown' : `${token.address} (${token.decimals})`
        }, not ${address} (${decimals})`
      )
      return false
    }
    if (
      !isQuotedToken(
        fromWallet,
        fromTokenId,
        fromContractAddress,
        action?.fromToken
      ) ||
      !isQuotedToken(toWallet, toTokenId, toContractAddress, action?.toToken)
    ) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const savedAction: EdgeTxActionSwap = {
      actionType: 'swap',
      swapInfo,
      isEstimate: true,
      toAsset: {
        pluginId: toWallet.currencyInfo.pluginId,
        tokenId: toTokenId,
        nativeAmount: toAmount
      },
      fromAsset: {
        pluginId: fromWallet.currencyInfo.pluginId,
        tokenId: fromTokenId,
        nativeAmount: fromAmount
      },
      payoutAddress: toAddress,
      payoutWalletId: toWallet.id,
      refundAddress: fromAddress
    }

    const messageStep = asMaybeV1MessageStep(quoteJson)
    if (
      messageStep == null &&
      fromWallet.currencyInfo.pluginId === 'hypercore'
    ) {
      // HyperCore has no transactions, so only a message route can run:
      log.warn(
        `LI.FI: refused quote ${quote.id}, a HyperCore route that is not a message route`
      )
      throw new SwapCurrencyError(swapInfo, request)
    }
    if (messageStep != null) {
      const { typedData } = messageStep
      const checked =
        fromWallet.currencyInfo.pluginId === 'hypercore'
          ? checkMessageStep(
              typedData,
              fromWallet,
              fromTokenId,
              fromAddress,
              fromContractAddress,
              nativeAmount
            )
          : `source is ${fromWallet.currencyInfo.pluginId}, not hypercore`
      if (typeof checked === 'string') {
        log.warn(`LI.FI: refused message route ${quote.id}: ${checked}`)
        throw new SwapCurrencyError(swapInfo, request)
      }
      const { send, sendNativeAmount } = checked

      // The relay submits the transfer, but HyperCore charges us for it all the
      // same if the destination is a new account. Building the same transfer
      // ourselves prices that fee and checks that we can pay it:
      const pricedTx = await fromWallet.makeSpend({
        tokenId: fromTokenId,
        spendTargets: [
          { nativeAmount: sendNativeAmount, publicAddress: send.destination }
        ],
        otherParams: { destinationDex: send.destinationDex }
      })

      const sentAction: EdgeTxActionSwap = {
        ...savedAction,
        fromAsset: { ...savedAction.fromAsset, nativeAmount: sendNativeAmount }
      }

      const approve = async (
        approveOpts?: EdgeSwapApproveOptions
      ): Promise<EdgeSwapResult> => {
        const signedTypedData: unknown[] = []
        for (const entry of typedData) {
          const signature = await fromWallet.signMessage(
            JSON.stringify(entry),
            { otherParams: { typedData: true } }
          )
          signedTypedData.push({ ...entry, signature })
        }

        // The HyperCore engine reserves this stand-in txid when it signs the
        // transfer, and files the ledger entry with this nonce under it:
        const txid = `hypercore-nonce-${send.nonce}`

        // The engine can find the transfer on the ledger before the relay
        // answers, and the core drops the swap details of a transaction that
        // the engine reports first. So save it before handing it over:
        const transaction: EdgeTransaction = {
          assetAction: { assetActionType: 'swap' },
          blockHeight: 0,
          currencyCode: request.fromCurrencyCode,
          date: Date.now() / 1000,
          isSend: true,
          memos: [],
          metadata: addSwapNotes({ ...approveOpts?.metadata }, metadataNotes),
          nativeAmount: pricedTx.nativeAmount,
          networkFee: pricedTx.networkFee,
          networkFees: pricedTx.networkFees,
          otherParams: {},
          ourReceiveAddresses: [],
          parentNetworkFee: pricedTx.parentNetworkFee,
          savedAction: sentAction,
          signedTx: '',
          tokenId: fromTokenId,
          txid,
          walletId: fromWallet.id
        }
        await fromWallet.saveTx(transaction)
        const saveFailure = async (tx: EdgeTransaction): Promise<void> => {
          // The engine keeps the failed height only alongside the failed state:
          await fromWallet
            .saveTx({ ...tx, blockHeight: -1, confirmations: 'failed' })
            .catch((error: unknown) => {
              log.warn(`LI.FI: could not mark ${txid} as failed`, error)
            })
        }

        const taskId = await relayTransfer(
          lifiServers[0],
          JSON.stringify({ ...quoteJson, typedData: signedTypedData }),
          txid
        ).catch(async (error: unknown) => {
          await saveFailure(transaction)
          throw error
        })
        if (taskId == null) return { transaction }

        const orderAction: EdgeTxActionSwap = { ...sentAction, orderId: taskId }
        const relayedTx = { ...transaction, savedAction: orderAction }
        await fromWallet
          .saveTxAction({
            txid,
            tokenId: fromTokenId,
            assetAction: { assetActionType: 'swap' },
            savedAction: orderAction
          })
          .catch((error: unknown) => {
            // The transfer is under way, so this must not look like a failure:
            log.warn(`LI.FI: could not save task ${taskId} on ${txid}`, error)
          })

        const { failure, hash } = await pollRelay(
          lifiServers,
          taskId,
          fromMainnetCode,
          toMainnetCode
        )
        if (failure != null) {
          await saveFailure(relayedTx)
          throw new Error(`Lifi relay task ${taskId} failed: ${failure}`)
        }
        return {
          orderId: taskId,
          transaction:
            hash == null
              ? relayedTx
              : { ...relayedTx, otherParams: { explorerPath: hash } }
        }
      }

      return {
        approve,
        close: async () => {},
        expirationDate: new Date(Date.now() + EXPIRATION_MS),
        fromNativeAmount: sendNativeAmount,
        isEstimate: true,
        minReceiveAmount: toAmountMin,
        networkFee: getSwapNetworkFee(fromWallet, [pricedTx]),
        pluginId,
        request,
        swapInfo,
        toNativeAmount: toAmount
      }
    }

    // What we approve and spend comes from the quote, so it must not exceed or
    // fall short of what the user asked to swap:
    if (!eq(fromAmount, nativeAmount)) {
      log.warn(
        `LI.FI: refused quote ${quote.id} for ${fromAmount} native units, not ${nativeAmount}`
      )
      throw new SwapCurrencyError(swapInfo, request)
    }

    const preTxs: EdgeTransaction[] = []
    let spendInfo: EdgeSpendInfo
    switch (fromWallet.currencyInfo.pluginId) {
      case 'solana': {
        // The engine executes the prebuilt transaction, and uses the spend
        // target only to price the spend and check balances. It charges rent
        // for a target without a token account, so a token targets our own
        // address, which has one:
        const publicAddress = sendingToken
          ? fromAddress
          : SOLANA_SYSTEM_PROGRAM_ID
        const { data } = asTransactionRequestSolana(transactionRequestRaw)

        spendInfo = {
          tokenId: request.fromTokenId,
          spendTargets: [
            {
              nativeAmount: fromAmount,
              publicAddress: publicAddress
            }
          ],
          otherParams: { unsignedTx: data },
          // The engine refuses our own address otherwise. It still checks the
          // token and SOL balances:
          skipChecks: sendingToken,
          memos: [],
          networkFeeOption: 'high',
          assetAction: {
            assetActionType: 'swap'
          },
          savedAction
        }

        break
      }
      case 'sui': {
        // SUI uses pre-built transactions via makeTx
        const { data } = asTransactionRequestSui(transactionRequestRaw)

        // Convert base64 to Uint8Array for makeTx
        const unsignedTx = base64.parse(data)

        // Create makeTxParams using the new MakeTx type
        const makeTxParams: MakeTxParams = {
          type: 'MakeTx',
          unsignedTx,
          metadata: {
            assetAction: {
              assetActionType: 'swap'
            },
            savedAction
          }
        }

        // Return SwapOrder with makeTxParams for SUI
        return {
          expirationDate: new Date(Date.now() + EXPIRATION_MS),
          fromNativeAmount: nativeAmount,
          metadataNotes,
          minReceiveAmount: toAmountMin,
          makeTxParams,
          request,
          swapInfo
        }
      }
      default: {
        const transactionRequest = asTransactionRequest(transactionRequestRaw)
        const { data, to } = transactionRequest
        // Most routes give hex gas values, but some give decimal ones, such as
        // HyperEVM to HyperCore. Adding zero reads both:
        const gasLimit = add(transactionRequest.gasLimit, '0')
        const gasPrice = add(transactionRequest.gasPrice, '0')
        const gasPriceGwei = bufferSwapGasPrice(gasPrice)

        // Some routes charge a fee in the native asset on top of the swap. The
        // wallet sends the swapped amount only, so that call would revert:
        const value = add(transactionRequest.value, '0')
        if (!eq(value, sendingToken ? '0' : fromAmount)) {
          // Expected for those routes, so not a warning:
          log(
            `LI.FI: refused quote ${quote.id}, which needs a native value of ${value}`
          )
          throw new SwapCurrencyError(swapInfo, request)
        }

        if (sendingToken) {
          if (approvalAddress == null) {
            log.warn(`LI.FI: no approval address in quote ${quote.id}`)
            throw new SwapCurrencyError(swapInfo, request)
          }
          const approvalTxs = await createEvmApprovalEdgeTransactions({
            request,
            approvalAmount: fromAmount,
            tokenContractAddress: fromContractAddress,
            recipientAddress: approvalAddress,
            networkFeeOption: 'custom',
            customNetworkFee: {
              gasPrice: gasPriceGwei
            }
          })
          preTxs.push(...approvalTxs)
        }

        spendInfo = {
          tokenId: request.fromTokenId,
          spendTargets: [
            {
              nativeAmount: fromAmount,
              // The contract to call, which can differ from the one that
              // `approvalAddress` lets take the tokens:
              publicAddress: to
            }
          ],
          memos: [{ type: 'hex', value: data.replace(/^0x/, '') }],
          networkFeeOption: 'custom',
          customNetworkFee: {
            // XXX Hack. Lifi doesn't properly estimate ethereum gas limits. Increase by 40%
            gasLimit: round(mul(gasLimit, '1.4'), 0),
            gasPrice: gasPriceGwei
          },
          assetAction: {
            assetActionType: 'swap'
          },
          savedAction
        }
      }
    }

    return {
      expirationDate: new Date(Date.now() + EXPIRATION_MS),
      fromNativeAmount: nativeAmount,
      metadataNotes,
      minReceiveAmount: toAmountMin,
      preTxs,
      request,
      spendInfo,
      swapInfo
    }
  }

  const fetchQuote = async (
    request: EdgeSwapRequestPlugin
  ): Promise<EdgeSwapQuote> => {
    const order = await fetchSwapQuoteInner(request)
    return 'approve' in order ? order : await makeSwapPluginQuote(order)
  }

  const out: EdgeSwapPlugin = {
    swapInfo,

    async fetchSwapQuote(req: EdgeSwapRequest): Promise<EdgeSwapQuote> {
      const request = convertRequest(req)

      let newRequest = request
      if (request.quoteFor === 'max') {
        // HyperCore charges no gas, so only an account activation fee can keep
        // its whole balance from being swappable:
        if (
          request.fromTokenId != null ||
          request.fromWallet.currencyInfo.pluginId === 'hypercore'
        ) {
          return await quoteFullBalance(fetchQuote, request)
        }
        newRequest = await getMaxSwappable(async r => {
          const order = await fetchSwapQuoteInner(r)
          if ('approve' in order) throw new SwapCurrencyError(swapInfo, r)
          return order
        }, request)
      }
      return await fetchQuote(newRequest)
    }
  }
  return out
}
