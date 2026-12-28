import { add, div, eq, gt, lt, max, mul, sub } from 'biggystring'
import {
  asMaybeInsufficientFundsError,
  EdgeAssetActionType,
  EdgeCurrencyInfo,
  EdgeCurrencyWallet,
  EdgeMetadata,
  EdgeSpendInfo,
  EdgeSwapApproveOptions,
  EdgeSwapInfo,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeSwapResult,
  EdgeToken,
  EdgeTokenId,
  EdgeTokenMap,
  EdgeTransaction,
  JsonObject,
  SwapCurrencyError
} from 'edge-core-js/types'

import { EdgeSwapRequestPlugin, MakeTxParams, StringMap } from '../swap/types'
import { EdgeCurrencyPluginId } from './edgeCurrencyPluginIds'

const likeKindAssets = [
  ['BTC', 'WBTC', 'SBTC', 'RBTC'],
  ['ETH', 'WETH'],
  ['USDC', 'USDT', 'DAI']
]

/**
 * Ensures that a date is in the future by at least the given amount.
 */
export function ensureInFuture(
  date?: Date,
  marginSeconds: number = 30
): Date | undefined {
  if (date == null) return
  const target = Date.now() + marginSeconds * 1000
  return target < date.valueOf() ? date : new Date(target)
}

interface SwapOrderSpendInfo {
  spendInfo: EdgeSpendInfo
}

interface SwapOrderMakeTx {
  makeTxParams: MakeTxParams
}

type SwapOrderInner = SwapOrderMakeTx | SwapOrderSpendInfo

export type SwapOrder = SwapOrderInner & {
  canBePartial?: boolean
  expirationDate?: Date
  fromNativeAmount: string
  maxFulfillmentSeconds?: number
  metadataNotes?: string
  minReceiveAmount?: string
  preTxs?: EdgeTransaction[]
  request: EdgeSwapRequestPlugin
  swapInfo: EdgeSwapInfo
}

/** Puts a swap's own notes ahead of any notes the metadata has. */
export const addSwapNotes = (
  metadata: EdgeMetadata,
  swapNotes?: string
): EdgeMetadata => {
  if (swapNotes == null) return metadata
  const { notes } = metadata
  return {
    ...metadata,
    notes: notes != null ? `${swapNotes}\n\n${notes}` : swapNotes
  }
}

export async function makeSwapPluginQuote(
  order: SwapOrder
): Promise<EdgeSwapQuote> {
  const {
    canBePartial,
    expirationDate,
    fromNativeAmount,
    maxFulfillmentSeconds,
    metadataNotes,
    minReceiveAmount,
    preTxs = [],
    request,
    swapInfo
  } = order
  const { fromWallet, toWallet } = request

  let tx: EdgeTransaction
  if ('spendInfo' in order) {
    const { spendInfo } = order
    const spend =
      preTxs.length > 0 ? { ...spendInfo, pendingTxs: preTxs } : spendInfo
    tx = await fromWallet.makeSpend(spend)
  } else {
    const { makeTxParams } = order

    // Handle the new MakeTx type for SUI
    if (makeTxParams.type === 'MakeTx') {
      tx = await fromWallet.otherMethods.makeTx(makeTxParams)
      if (
        tx.savedAction == null &&
        makeTxParams.metadata?.savedAction != null
      ) {
        tx.savedAction = makeTxParams.metadata.savedAction
      }
      if (
        tx.assetAction == null &&
        makeTxParams.metadata?.assetAction != null
      ) {
        tx.assetAction = makeTxParams.metadata.assetAction
      }
    } else {
      const { assetAction, savedAction } = makeTxParams
      const params =
        preTxs.length > 0
          ? { ...makeTxParams, pendingTxs: preTxs }
          : makeTxParams
      tx = await fromWallet.otherMethods.makeTx(params)
      if (tx.savedAction == null) {
        tx.savedAction = savedAction
      }
      if (tx.assetAction == null) {
        tx.assetAction = assetAction
      }
    }
    if (tx.tokenId == null) {
      tx.tokenId = request.fromTokenId
    }
    if (tx.currencyCode == null) {
      tx.currencyCode = request.fromCurrencyCode
    }
  }
  const action = tx.savedAction

  if (action?.actionType !== 'swap') throw new Error(`Invalid swap action type`)

  const toNativeAmount = action?.toAsset.nativeAmount
  const destinationAddress = action?.payoutAddress
  const isEstimate = action?.isEstimate ?? false
  let quoteId = action?.orderId
  if (
    fromNativeAmount == null ||
    toNativeAmount == null ||
    destinationAddress == null
  ) {
    throw new Error(
      `Invalid makeSwapPluginQuote args from ${swapInfo.pluginId}`
    )
  }

  const out: EdgeSwapQuote = {
    canBePartial,
    expirationDate,
    fromNativeAmount,
    isEstimate,
    maxFulfillmentSeconds,
    minReceiveAmount,
    networkFee: getSwapNetworkFee(fromWallet, [...preTxs, tx]),
    pluginId: swapInfo.pluginId,
    request,
    swapInfo,
    toNativeAmount,
    async approve(opts?: EdgeSwapApproveOptions): Promise<EdgeSwapResult> {
      for (const preTx of preTxs) {
        const signedTransaction = await fromWallet.signTx(preTx)
        const broadcastedTransaction = await fromWallet.broadcastTx(
          signedTransaction
        )
        await fromWallet.saveTx(broadcastedTransaction)
      }
      tx.metadata = addSwapNotes(
        { ...(opts?.metadata ?? {}), ...tx.metadata },
        metadataNotes
      )

      const signedTransaction = await fromWallet.signTx(tx)
      const broadcastedTransaction = await fromWallet.broadcastTx(
        signedTransaction
      )

      if (quoteId == null && swapInfo.isDex === true) {
        quoteId = tx.txid
      }

      await fromWallet.saveTx(signedTransaction)

      // For token transactions that spend the parent gas currency, add
      // a fee action
      if (
        signedTransaction.tokenId != null &&
        signedTransaction.parentNetworkFee != null &&
        signedTransaction.assetAction != null &&
        signedTransaction.savedAction != null
      ) {
        // Only tag the network fee if any of the following is true:
        // 1. Not a DEX transaction
        // 2. Swapping across wallets
        // 3. Both assets are tokens
        if (
          !(swapInfo.isDex ?? false) ||
          fromWallet.id !== toWallet.id ||
          (request.fromTokenId != null && request.toTokenId != null)
        ) {
          const assetActionType: EdgeAssetActionType = signedTransaction.assetAction.assetActionType.startsWith(
            'swap'
          )
            ? 'swapNetworkFee'
            : 'transferNetworkFee'
          await fromWallet.saveTxAction({
            txid: signedTransaction.txid,
            tokenId: null,
            assetAction: { assetActionType },
            savedAction: signedTransaction.savedAction
          })
        }
      }

      return {
        transaction: broadcastedTransaction,
        orderId: quoteId,
        destinationAddress
      }
    },

    async close() {}
  }
  return out
}

/**
 * Totals the network fees of a swap's transactions. Fees normally come
 * out of the parent currency, but some chains charge them in a token
 * (such as the HyperCore account activation fee), which the transactions
 * report through `networkFees`. A quote shows one fee, so this never adds
 * amounts of different assets: the parent currency's total wins, then the
 * first token's.
 */
export function getSwapNetworkFee(
  wallet: EdgeCurrencyWallet,
  txs: EdgeTransaction[]
): EdgeSwapQuote['networkFee'] {
  let parentTotal = '0'
  const tokenTotals = new Map<string, string>()
  for (const tx of txs) {
    // Transactions from `otherMethods.makeTx` may predate `networkFees`:
    const { networkFee, networkFees = [], parentNetworkFee } = tx
    let paidInToken = false
    let parentFee = '0'
    for (const { nativeAmount, tokenId } of networkFees) {
      if (tokenId == null) {
        parentFee = add(parentFee, nativeAmount)
      } else if (gt(nativeAmount, '0')) {
        paidInToken = true
        tokenTotals.set(
          tokenId,
          add(tokenTotals.get(tokenId) ?? '0', nativeAmount)
        )
      }
    }
    parentTotal = add(
      parentTotal,
      parentNetworkFee ?? (paidInToken ? parentFee : networkFee)
    )
  }

  if (eq(parentTotal, '0')) {
    for (const [tokenId, nativeAmount] of tokenTotals) {
      const token = wallet.currencyConfig.allTokens[tokenId]
      if (token == null) {
        // Without the token's code the quote has no way to show this fee:
        console.warn(
          `Swap fee of ${nativeAmount} is in unknown token ${tokenId} on ${wallet.currencyInfo.pluginId}`
        )
        continue
      }
      return { currencyCode: token.currencyCode, nativeAmount, tokenId }
    }
  }
  return {
    currencyCode: wallet.currencyInfo.currencyCode,
    nativeAmount: parentTotal,
    tokenId: null
  }
}

export const getMaxSwappable = async <T extends any[]>(
  fetchSwap: (request: EdgeSwapRequestPlugin, ...args: T) => Promise<SwapOrder>,
  request: EdgeSwapRequestPlugin,
  ...args: T
): Promise<EdgeSwapRequestPlugin> => {
  if (request.quoteFor !== 'max') return request

  const requestCopy = { ...request }
  const { fromWallet, fromCurrencyCode, fromTokenId } = requestCopy

  // First attempt a swap that uses the entire balance
  const balance = fromWallet.balanceMap.get(fromTokenId) ?? '0'
  requestCopy.nativeAmount = balance
  requestCopy.quoteFor = 'from'
  const swapOrder = await fetchSwap(requestCopy, ...args)
  const hasSpendInfo = 'spendInfo' in swapOrder

  // If the partner flow provides a spendInfo, compute getMaxSpendable. Otherwise,
  // fall back to using the full balance (minus any preTx fees if applicable).
  if (hasSpendInfo) {
    // Then use getMaxSpendable with the partner's address
    delete swapOrder.spendInfo.spendTargets[0].nativeAmount
    let maxAmount = await fromWallet.getMaxSpendable(swapOrder.spendInfo)

    // Subtract fee from pretx
    if (fromCurrencyCode === fromWallet.currencyInfo.currencyCode) {
      for (const preTx of swapOrder.preTxs ?? []) {
        maxAmount = sub(maxAmount, preTx.networkFee)
      }
    }

    // Update and return the request object
    requestCopy.nativeAmount = maxAmount
    return requestCopy
  } else {
    // Fallback for makeTx paths: engines that build custom transactions can
    // report the true spendable max (balance minus fees); otherwise use the
    // full balance.
    let maxAmount = balance
    if (
      'makeTxParams' in swapOrder &&
      fromWallet.otherMethods?.getMaxTx != null
    ) {
      maxAmount = await fromWallet.otherMethods.getMaxTx(swapOrder.makeTxParams)
    }
    if (fromCurrencyCode === fromWallet.currencyInfo.currencyCode) {
      for (const preTx of swapOrder.preTxs ?? []) {
        maxAmount = sub(maxAmount, preTx.networkFee)
      }
    }
    requestCopy.nativeAmount = maxAmount
    return requestCopy
  }
}

/**
 * Answers a max request for an asset that does not pay its own chain's gas, by
 * quoting its whole balance. Some transfers still charge a fee in the asset
 * they send (such as the HyperCore account activation fee). The engine names
 * that fee when the balance cannot cover it, so this then quotes what is left.
 */
export const quoteFullBalance = async (
  fetchQuote: (request: EdgeSwapRequestPlugin) => Promise<EdgeSwapQuote>,
  request: EdgeSwapRequestPlugin
): Promise<EdgeSwapQuote> => {
  const { fromTokenId, fromWallet } = request
  const balance = fromWallet.balanceMap.get(fromTokenId) ?? '0'
  const fullRequest: EdgeSwapRequestPlugin = {
    ...request,
    nativeAmount: balance,
    quoteFor: 'from'
  }
  try {
    return await fetchQuote(fullRequest)
  } catch (error: unknown) {
    const fundsError = asMaybeInsufficientFundsError(error)
    if (
      fundsError?.networkFee == null ||
      fundsError.tokenId !== fromTokenId ||
      !gt(balance, fundsError.networkFee)
    ) {
      throw error
    }
    return await fetchQuote({
      ...fullRequest,
      nativeAmount: sub(balance, fundsError.networkFee)
    })
  }
}

// Store custom fees so a request can use consistent fees when calling makeSpend multiple times
export const customFeeCacheMap: {
  [uid: string]: { customNetworkFee?: JsonObject; timestamp: number }
} = {}

let swapId = '0'
export const customFeeCache = {
  createUid: (): string => {
    swapId = add(swapId, '1')
    customFeeCacheMap[swapId] = { timestamp: Date.now() }
    return swapId
  },
  getFees: (uid: string): JsonObject | undefined => {
    return customFeeCacheMap?.[uid]?.customNetworkFee
  },
  setFees: (uid: string, customNetworkFee?: JsonObject): void => {
    for (const id of Object.keys(customFeeCacheMap)) {
      if (Date.now() > customFeeCacheMap[id].timestamp + 30000) {
        delete customFeeCacheMap[id]; // eslint-disable-line
      }
    }
    customFeeCacheMap[uid] = { customNetworkFee, timestamp: Date.now() }
  }
}

interface AllCodes {
  fromMainnetCode: string
  toMainnetCode: string
  fromCurrencyCode: string
  toCurrencyCode: string
}

export const getCurrencyCode = (
  wallet: EdgeCurrencyWallet,
  tokenId: string | null
): string => {
  const { currencyCode } =
    tokenId == null
      ? wallet.currencyInfo
      : wallet.currencyConfig.allTokens[tokenId]

  return currencyCode
}

export const getCodes = (request: EdgeSwapRequest): AllCodes => {
  const { fromTokenId, fromWallet, toTokenId, toWallet } = request
  return {
    fromMainnetCode: fromWallet.currencyInfo.currencyCode,
    toMainnetCode: toWallet.currencyInfo.currencyCode,
    fromCurrencyCode: getCurrencyCode(fromWallet, fromTokenId),
    toCurrencyCode: getCurrencyCode(toWallet, toTokenId)
  }
}

const getPluginIds = (
  request: EdgeSwapRequest
): { fromPluginId: string; toPluginId: string } => ({
  fromPluginId: request.fromWallet.currencyInfo.pluginId,
  toPluginId: request.toWallet.currencyInfo.pluginId
})

export interface InvalidTokenIds {
  from: { [pluginId: string]: 'allCodes' | 'allTokens' | EdgeTokenId[] }
  to: { [pluginId: string]: 'allCodes' | 'allTokens' | EdgeTokenId[] }
}

const defaultInvalidCodes: InvalidTokenIds = {
  from: { ethereum: ['1985365e9f78359a9b6ad760e32412f4a445e862' /* REP */] },
  to: { ethereum: ['1985365e9f78359a9b6ad760e32412f4a445e862' /* REP */] }
}

/**
 * Throws if either currency code has been disabled by the plugin
 */
export function checkInvalidTokenIds(
  invalidCodes: InvalidTokenIds,
  request: EdgeSwapRequestPlugin,
  swapInfo: EdgeSwapInfo
): void {
  const { fromPluginId, toPluginId } = getPluginIds(request)
  const { fromTokenId, toTokenId } = request

  const isSameAsset = (request: EdgeSwapRequestPlugin): boolean =>
    request.fromWallet.currencyInfo.pluginId ===
      request.toWallet.currencyInfo.pluginId &&
    request.fromTokenId === request.toTokenId

  function check(
    codeMap: InvalidTokenIds,
    direction: 'from' | 'to',
    pluginId: string,
    tokenId: EdgeTokenId
  ): boolean {
    const codes = codeMap[direction][pluginId]
    if (codes == null) return false
    if (codes === 'allCodes') return true
    if (codes === 'allTokens') return tokenId !== null
    return codes.some(code => code === tokenId)
  }

  if (
    check(invalidCodes, 'from', fromPluginId, fromTokenId) ||
    check(defaultInvalidCodes, 'from', fromPluginId, fromTokenId) ||
    check(invalidCodes, 'to', toPluginId, toTokenId) ||
    check(defaultInvalidCodes, 'to', toPluginId, toTokenId) ||
    isSameAsset(request)
  )
    throw new SwapCurrencyError(swapInfo, request)
}

export const checkWhitelistedMainnetCodes = (
  currencyPluginIdSwapNetworkMap: CurrencyPluginIdSwapChainCodeMap | StringMap,
  request: EdgeSwapRequest,
  swapInfo: EdgeSwapInfo
): void => {
  const whitelist = toStringMap(currencyPluginIdSwapNetworkMap)
  if (
    whitelist[request.fromWallet.currencyInfo.pluginId] == null ||
    whitelist[request.toWallet.currencyInfo.pluginId] == null
  ) {
    throw new SwapCurrencyError(swapInfo, request)
  }
}

export interface CurrencyCodeTranscriptions {
  [code: string]: {
    [code: string]: string
  }
}

export interface MainnetPluginIdTranscriptionMap {
  [pluginId: string]: string
}

export interface CurrencyCodeTranscriptionMap {
  [pluginId: string]: {
    [currencyCode: string]: string
  }
}

const defaultCurrencyCodeTranscriptionMap: CurrencyCodeTranscriptionMap = {
  ethereum: {
    REPV2: 'REP'
  }
}

const defaultMainnetTranscriptionMap: MainnetPluginIdTranscriptionMap = {
  optimism: 'OP', // mainnet code is ETH
  zksync: 'ZKSYNC' // mainnet code is also ETH
}

/**
 * Returns all four codes with transcription
 */
export const getCodesWithTranscription = (
  request: EdgeSwapRequestPlugin,
  currencyPluginIdSwapNetworkMap: CurrencyPluginIdSwapChainCodeMap,
  currencyCodeTranscriptionMap: CurrencyCodeTranscriptionMap = {}
): AllCodes => {
  const mainnetTranscriptionMap = toStringMap(currencyPluginIdSwapNetworkMap)
  const {
    fromCurrencyCode,
    toCurrencyCode,
    fromMainnetCode,
    toMainnetCode
  } = getCodes(request)

  for (const pluginId of Object.keys(defaultCurrencyCodeTranscriptionMap)) {
    if (currencyCodeTranscriptionMap[pluginId] == null)
      currencyCodeTranscriptionMap[pluginId] =
        defaultCurrencyCodeTranscriptionMap[pluginId]
    else
      currencyCodeTranscriptionMap[pluginId] = {
        ...defaultCurrencyCodeTranscriptionMap[pluginId],
        ...currencyCodeTranscriptionMap[pluginId]
      }
  }

  for (const pluginId of Object.keys(defaultMainnetTranscriptionMap)) {
    if (mainnetTranscriptionMap[pluginId] == null)
      mainnetTranscriptionMap[pluginId] =
        defaultMainnetTranscriptionMap[pluginId]
  }

  return {
    fromMainnetCode:
      mainnetTranscriptionMap[request.fromWallet.currencyInfo.pluginId] ??
      fromMainnetCode,
    toMainnetCode:
      mainnetTranscriptionMap[request.toWallet.currencyInfo.pluginId] ??
      toMainnetCode,
    fromCurrencyCode:
      currencyCodeTranscriptionMap[request.fromWallet.currencyInfo.pluginId]?.[
        fromCurrencyCode
      ] ?? fromCurrencyCode,
    toCurrencyCode:
      currencyCodeTranscriptionMap[request.toWallet.currencyInfo.pluginId]?.[
        toCurrencyCode
      ] ?? toCurrencyCode
  }
}

export const isLikeKind = (
  fromCurrencyCode: string,
  toCurrencyCode: string
): boolean => {
  // Check if the swap is Like Kind
  for (const assetList of likeKindAssets) {
    const matchFrom = assetList.find(cc => cc === fromCurrencyCode)
    if (matchFrom != null) {
      const matchTo = assetList.find(cc => cc === toCurrencyCode)
      if (matchTo != null) {
        return true
      }
    }
  }
  return false
}

export const consify = (val: any): void =>
  console.log(JSON.stringify(val, null, 2))

export const toStringMap = (
  map: CurrencyPluginIdSwapChainCodeMap | StringMap
): StringMap => {
  const out: StringMap = {}
  for (const [key, value] of Object.entries(map)) {
    if (value === null) continue
    out[key] = value
  }
  return out
}

/**
 * Converts a Map<EdgeCurrencyPluginId, string | null> to CurrencyPluginIdSwapChainCodeMap
 */
export const mapToRecord = (
  map: Map<EdgeCurrencyPluginId, string | null>
): CurrencyPluginIdSwapChainCodeMap => {
  const record: Partial<Record<EdgeCurrencyPluginId, string | null>> = {}
  map.forEach((value, key) => {
    record[key] = value
  })
  return record as CurrencyPluginIdSwapChainCodeMap
}

/**
 * Converts a Map<EdgeCurrencyPluginId, string | null> to StringMap
 * Filters out null values since StringMap doesn't allow null
 */
export const mapToStringMap = (
  map: Map<EdgeCurrencyPluginId, string | null>
): StringMap => {
  const record: StringMap = {}
  map.forEach((value, key) => {
    if (value != null && value !== '') {
      record[key] = value
    }
  })
  return record
}

export type CurrencyPluginIdSwapChainCodeMap = Record<
  EdgeCurrencyPluginId,
  string | null
>

// Map of swap provider's chain codes and the tokens they support
export type ChainCodeTickerMap = Map<
  string,
  Array<{ tokenCode: string; contractAddress: string | null }>
>

/**
 * A map of EdgeCurrencyPluginId to a swap provider's chain/token code pair
 */
export type EdgeIdSwapIdMap = Map<
  EdgeCurrencyPluginId,
  Map<EdgeTokenId, { chainCode: string; tokenCode: string }>
>

const createEdgeIdToSwapIdMap = async (
  wallet: EdgeCurrencyWallet,
  chainCode: string | null,
  tickerSet: Array<{ tokenCode: string; contractAddress: string | null }>,
  defaultSwapChainCodeTokenCodeMap: EdgeIdSwapIdMap = new Map()
): Promise<EdgeIdSwapIdMap> => {
  const out: EdgeIdSwapIdMap = new Map(
    defaultSwapChainCodeTokenCodeMap.entries()
  )
  if (chainCode === null) return out

  const edgePluginId = wallet.currencyInfo.pluginId as EdgeCurrencyPluginId
  const tokenIdMap =
    out.get(edgePluginId) ??
    new Map([
      [null, { chainCode, tokenCode: wallet.currencyInfo.currencyCode }]
    ])
  for (const { tokenCode, contractAddress } of tickerSet) {
    if (contractAddress !== null) {
      const fakeToken: EdgeToken = {
        currencyCode: 'FAKE',
        denominations: [{ name: 'FAKE', multiplier: '1' }],
        displayName: 'FAKE',
        networkLocation: {
          contractAddress
        }
      }
      try {
        const tokenId = await wallet.currencyConfig.getTokenId(fakeToken)
        tokenIdMap.set(tokenId, { chainCode, tokenCode })
      } catch (e) {
        // ignore tokens that fail validation
      }
    }
  }
  out.set(edgePluginId, tokenIdMap)

  return out
}

export const getChainAndTokenCodes = async (
  request: EdgeSwapRequest,
  swapInfo: EdgeSwapInfo,
  chainCodeTickerMap: ChainCodeTickerMap,
  MAINNET_CODE_TRANSCRIPTION: CurrencyPluginIdSwapChainCodeMap,
  SPECIAL_MAINNET_CASES: EdgeIdSwapIdMap = new Map()
): Promise<{
  fromCurrencyCode: string
  toCurrencyCode: string
  fromMainnetCode: string
  toMainnetCode: string
}> => {
  let supportedAssetsMap = new Map(SPECIAL_MAINNET_CASES)

  const fromPluginId = request.fromWallet.currencyInfo
    .pluginId as EdgeCurrencyPluginId
  supportedAssetsMap = await createEdgeIdToSwapIdMap(
    request.fromWallet,
    MAINNET_CODE_TRANSCRIPTION[fromPluginId],
    chainCodeTickerMap.get(MAINNET_CODE_TRANSCRIPTION[fromPluginId] ?? '') ??
      [],
    supportedAssetsMap
  )

  const toPluginId = request.toWallet.currencyInfo
    .pluginId as EdgeCurrencyPluginId
  supportedAssetsMap = await createEdgeIdToSwapIdMap(
    request.toWallet,
    MAINNET_CODE_TRANSCRIPTION[toPluginId],
    chainCodeTickerMap.get(MAINNET_CODE_TRANSCRIPTION[toPluginId] ?? '') ?? [],
    supportedAssetsMap
  )

  const fromCodes = supportedAssetsMap
    .get(fromPluginId)
    ?.get(request.fromTokenId)

  const toCodes = supportedAssetsMap.get(toPluginId)?.get(request.toTokenId)

  if (fromCodes == null || toCodes == null) {
    // Without an asset list, a missing code says nothing about the pair:
    if (chainCodeTickerMap.size === 0) {
      throw new Error(`${swapInfo.displayName} asset list is not available`)
    }
    throw new SwapCurrencyError(swapInfo, request)
  }

  return {
    fromCurrencyCode: fromCodes.tokenCode,
    fromMainnetCode: fromCodes.chainCode,
    toCurrencyCode: toCodes.tokenCode,
    toMainnetCode: toCodes.chainCode
  }
}

export const nativeToDenomination = (
  wallet: EdgeCurrencyWallet,
  nativeAmount: string,
  tokenId: EdgeTokenId
): string => {
  const { currencyInfo } = wallet
  const { currencyConfig } = wallet
  const { allTokens } = currencyConfig
  const multiplier = getCurrencyMultiplier(currencyInfo, allTokens, tokenId)
  return div(nativeAmount, multiplier, multiplier.length)
}

export const getCurrencyMultiplier = (
  currencyInfo: EdgeCurrencyInfo,
  allTokens: EdgeTokenMap,
  tokenId: EdgeTokenId
): string => {
  if (tokenId == null) {
    return currencyInfo.denominations[0].multiplier
  }

  const token = allTokens[tokenId]
  return token.denominations[0].multiplier
}

/**
 * @param request - The swap request
 * @returns The contract addresses for the from and to tokens, or undefined if the token is native
 */
export const getContractAddresses = (
  request: EdgeSwapRequest
): {
  fromContractAddress: string | undefined
  toContractAddress: string | undefined
} => {
  let fromContractAddress: string | undefined
  let toContractAddress: string | undefined

  if (request.fromTokenId != null) {
    fromContractAddress =
      request.fromWallet.currencyConfig.allTokens[request.fromTokenId]
        ?.networkLocation?.contractAddress
    if (fromContractAddress == null) {
      throw new Error(
        `Missing contract address for fromTokenId: ${request.fromTokenId}`
      )
    }
  }

  if (request.toTokenId != null) {
    toContractAddress =
      request.toWallet.currencyConfig.allTokens[request.toTokenId]
        ?.networkLocation?.contractAddress
    if (toContractAddress == null) {
      throw new Error(
        `Missing contract address for toTokenId: ${request.toTokenId}`
      )
    }
  }

  return {
    fromContractAddress,
    toContractAddress
  }
}

export const denominationToNative = (
  wallet: EdgeCurrencyWallet,
  denominatedAmount: string,
  tokenId: EdgeTokenId
): string => {
  const multiplier = getCurrencyMultiplier(
    wallet.currencyInfo,
    wallet.currencyConfig.allTokens,
    tokenId
  )
  return mul(denominatedAmount, multiplier)
}

/**
 * True if paying the requested amount covers the deposit an order asks for.
 * The order may only ask for more by what rounding the request adds: less than
 * one unit of the eighth decimal, or of a float's 15th digit.
 */
export const coversDeposit = (
  wallet: EdgeCurrencyWallet,
  tokenId: EdgeTokenId,
  orderNativeAmount: string,
  requestNativeAmount: string
): boolean => {
  const shortfall = sub(orderNativeAmount, requestNativeAmount)
  if (!gt(shortfall, '0')) return true
  const rounding = max(
    denominationToNative(wallet, '0.00000001', tokenId),
    mul(requestNativeAmount, '0.000000000000001')
  )
  return lt(shortfall, rounding)
}

/**
 * True if the deposit an order asks for is the one the user requested. An
 * order for up to 0.1% less still counts, but the request must cover it.
 */
export const isRequestedDeposit = (
  wallet: EdgeCurrencyWallet,
  tokenId: EdgeTokenId,
  orderNativeAmount: string,
  requestNativeAmount: string
): boolean =>
  coversDeposit(wallet, tokenId, orderNativeAmount, requestNativeAmount) &&
  !gt(
    sub(requestNativeAmount, orderNativeAmount),
    mul(requestNativeAmount, '0.001')
  )
