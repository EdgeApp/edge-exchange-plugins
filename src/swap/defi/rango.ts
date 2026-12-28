import { div, gte, lt, lte, mul, round, sub } from 'biggystring'
import {
  asArray,
  asEither,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asTuple,
  asUnknown,
  asValue
} from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeSpendInfo,
  EdgeSwapInfo,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeTokenId,
  EdgeTransaction,
  SwapAboveLimitError,
  SwapBelowLimitError,
  SwapCurrencyError
} from 'edge-core-js/types'
import { ethers } from 'ethers'
import { base64 } from 'rfc4648'

import { rango as rangoMapping } from '../../mappings/rango'
import {
  getMaxSwappable,
  makeSwapPluginQuote,
  mapToStringMap,
  SwapOrder
} from '../../util/swapHelpers'
import {
  convertRequest,
  errorMessage,
  fetchInfo,
  fetchRatesV3,
  fetchWaterfall,
  findMinimumSwapAmount,
  getAddress,
  hexToDecimal,
  hideErrorQuery,
  makeQueryParams,
  promiseWithTimeout
} from '../../util/utils'
import {
  asV3RatesParams,
  EdgeSwapRequestPlugin,
  MakeTxParams,
  StringMap
} from '../types'
import {
  bufferSwapGasPrice,
  createEvmApprovalEdgeTransactions,
  decodeEvmApprovalData
} from './defiUtils'

const swapInfo: EdgeSwapInfo = {
  pluginId: 'rango',
  isDex: true,
  displayName: 'Rango Exchange',
  supportEmail: 'support@edge.app'
}
const orderUri = 'https://explorer.rango.exchange/search?query='

const EXPIRATION_MS = 1000 * 60
const EXCHANGE_INFO_UPDATE_FREQ_MS = 60000

const MAINNET_CODE_TRANSCRIPTION: StringMap = mapToStringMap(rangoMapping)

const RANGO_SERVERS_DEFAULT = ['https://api.rango.exchange']

const PARENT_TOKEN_CONTRACT_ADDRESS = '0x0'

const DEFAULT_SLIPPAGE = '5'

/**
 * Rango authenticates with the `apikey` query parameter. Its gateway still
 * rejects that name on its own, so the legacy `apiKey` spelling rides along
 * until the lowercase parameter is accepted alone.
 */
export const makeRangoAuthParams = (
  rangoApiKey: string
): { apikey: string; apiKey: string } => ({
  apikey: rangoApiKey,
  apiKey: rangoApiKey
})

/**
 * Tron contract payloads carry hex addresses, while wallets and spend targets
 * speak base58check.
 */
export const hexToTronAddress = (hexAddress: string): string => {
  const payload = Buffer.from(hexAddress, 'hex')
  const checksum = Buffer.from(
    ethers.utils.sha256(ethers.utils.sha256(payload)).slice(2, 10),
    'hex'
  )
  return ethers.utils.base58.encode(Buffer.concat([payload, checksum]))
}

const TRON_APPROVE_SELECTOR = '095ea7b3'
const TRON_ADDRESS_PREFIX = '41'

// TRC20 calls that move or expose a balance directly. A swap goes through a
// router and never makes one of these itself.
const TRC20_MOVE_SELECTORS = [
  TRON_APPROVE_SELECTOR,
  'a9059cbb', // transfer(address,uint256)
  '23b872dd', // transferFrom(address,address,uint256)
  '39509351', // increaseAllowance(address,uint256)
  'd73dd623' // increaseApproval(address,uint256)
]

/**
 * Recovers the spender and allowance an `approve(address,uint256)` call
 * grants, so an approval can be checked against the swap it is supposed to
 * serve rather than against whatever the provider says it is for.
 */
export const decodeTronApproval = (
  callData: string
): { spender: string; nativeAmount: string } => {
  const data = callData.replace(/^0x/, '').toLowerCase()
  if (!data.startsWith(TRON_APPROVE_SELECTOR) || data.length < 136) {
    throw new Error('Rango returned an approval that is not an approve() call')
  }
  const spender = data.slice(32, 72)
  return {
    spender: hexToTronAddress(`${TRON_ADDRESS_PREFIX}${spender}`),
    nativeAmount: hexToDecimal(data.slice(72, 136))
  }
}

interface Asset {
  blockchain: string
  address: string
}

const createAssetString = (
  mainnetCode: string,
  contractAddress: string,
  currencyCode: string
): string => {
  if (['COSMOS', 'MAYA', 'OSMOSIS', 'THOR', 'AXELAR'].includes(mainnetCode)) {
    // For Cosmos chains, Rango expects BLOCKCHAIN.SYMBOL format
    if (contractAddress === PARENT_TOKEN_CONTRACT_ADDRESS) {
      // Native tokens: BLOCKCHAIN.SYMBOL (e.g., COSMOS.ATOM, OSMOSIS.OSMO)
      return `${mainnetCode}.${currencyCode}`
    } else {
      // Contract tokens: BLOCKCHAIN.SYMBOL--address (e.g., OSMOSIS.ATOM--ibc/123...)
      return `${mainnetCode}.${currencyCode}--${contractAddress}`
    }
  }
  // For all other chains, use the standard blockchain/blockchain--address format
  return assetToString({
    blockchain: mainnetCode,
    address: contractAddress
  })
}

export function assetToString(asset: Asset): string {
  return `${asset.blockchain}${
    asset.address === PARENT_TOKEN_CONTRACT_ADDRESS ? '' : '--' + asset.address
  }`
}

const asInitOptions = asObject({
  appId: asOptional(asString, 'edge'),
  rangoApiKey: asString,
  referrerAddress: asOptional(asString),
  referrerFee: asOptional(asString)
})

const asExchangeInfo = asObject({
  swap: asObject({
    plugins: asObject({
      rango: asOptional(
        asObject({
          rangoServers: asOptional(asArray(asString))
        })
      )
    })
  })
})

const asToken = asObject({
  blockchain: asString,
  address: asEither(asString, asNull),
  symbol: asString
})

const asSwapperMeta = asObject({
  id: asString,
  title: asString
})

const asSwapPath = asObject({
  from: asToken,
  to: asToken,
  swapper: asSwapperMeta,
  expectedOutput: asString
})

const asSwapFee = asObject({
  name: asString,
  token: asToken,
  expenseType: asValue(
    'FROM_SOURCE_WALLET',
    'DECREASE_FROM_OUTPUT',
    'FROM_DESTINATION_WALLET'
  ),
  amount: asString
})

const asAmountRestriction = asObject({
  min: asOptional(asString),
  max: asOptional(asString),
  type: asString // "EXCLUSIVE"
})

const asSwapSimulationResult = asObject({
  from: asToken,
  to: asToken,
  amountRestriction: asOptional(asAmountRestriction),
  outputAmount: asString,
  outputAmountMin: asString,
  outputAmountUsd: asEither(asNumber, asNull),
  swapper: asSwapperMeta,
  path: asEither(asArray(asSwapPath), asNull),
  fee: asArray(asSwapFee),
  feeUsd: asEither(asNumber, asNull),
  estimatedTimeInSeconds: asNumber
})

const asRoutingResultType = asValue(
  'OK',
  'HIGH_IMPACT',
  'NO_ROUTE',
  'INPUT_LIMIT_ISSUE'
)

const asEvmTransaction = asObject({
  type: asValue('EVM'),
  // from: asEither(asString, asNull), // Unused
  approveTo: asEither(asString, asNull),
  approveData: asEither(asString, asNull),
  txTo: asString,
  txData: asEither(asString, asNull),
  // value: asEither(asString, asNull), // Unused
  gasLimit: asEither(asString, asNull),
  gasPrice: asEither(asString, asNull),
  maxPriorityFeePerGas: asEither(asString, asNull),
  maxFeePerGas: asEither(asString, asNull)
})

const asSolanaTransaction = asObject({
  type: asValue('SOLANA'),
  serializedMessage: asEither(asArray(asNumber), asNull)
})

const asCosmosTransaction = asObject({
  type: asValue('COSMOS'),
  // fromWalletAddress: asEither(asString, asNull), // Unused
  // blockChain: asEither(asString, asNull), // Unused
  // Preserve provider payload as-is; parsed downstream in core
  data: asOptional(asUnknown)
  // rawTransfer: asEither(asString, asNull), // Unused
  // expectedOutput: asOptional(asString) // Unused
})

const asSuiTransaction = asObject({
  type: asValue('SUI'),
  unsignedPtbBase64: asString
})

/**
 * Tron transactions arrive as a finished `TriggerSmartContract` call. The
 * payload passes through to the currency plugin untouched, since only the
 * exact call Rango built will execute the swap.
 */
const asTronContract = asObject({
  type: asValue('TriggerSmartContract'),
  parameter: asObject({
    value: asObject({
      owner_address: asString,
      contract_address: asString,
      data: asString,
      call_value: asOptional(asNumber, 0),
      call_token_value: asOptional(asNumber, 0)
    }).withRest
  }).withRest
}).withRest

const asTronRawData = asObject({
  contract: asTuple(asTronContract),
  fee_limit: asOptional(asNumber)
}).withRest

export const asTronTransaction = asObject({
  type: asValue('TRON'),
  raw_data: asTronRawData,
  // Present when the sold token still needs an allowance for the router
  approve_raw_data: asOptional(asEither(asTronRawData, asNull))
})

export type RangoTronTransaction = ReturnType<typeof asTronTransaction>
type RangoTronContract = RangoTronTransaction['raw_data']['contract'][0]

export interface CheckedRangoTronTransaction {
  routerAddress: string
  swapContract: RangoTronContract
  swapFeeLimit?: number
  /** Present when the sold token still needs an allowance for the router */
  approval?: {
    contract: RangoTronContract
    feeLimit?: number
    spenderAddress: string
    tokenAddress: string
  }
}

/**
 * Checks the TRON calls Rango built against the quote they are meant to carry
 * out. Both calls are signed exactly as Rango built them, so this is what
 * stops a payload that moves more than the user is shown from being signed.
 */
export const checkRangoTronTransaction = (
  tronTransaction: RangoTronTransaction,
  fromContractAddress: string | undefined,
  fromTokenId: EdgeTokenId,
  nativeAmount: string
): CheckedRangoTronTransaction => {
  const {
    approve_raw_data: approveRawData,
    raw_data: rawData
  } = tronTransaction
  const swapContract = rawData.contract[0]
  const routerAddress = hexToTronAddress(
    swapContract.parameter.value.contract_address
  )

  // The chain debits `call_value`, not the quoted amount, so the call may not
  // move more TRX than the user is shown selling.
  const callValue = String(swapContract.parameter.value.call_value)
  const maxCallValue = fromTokenId == null ? nativeAmount : '0'
  if (!lte(callValue, maxCallValue)) {
    throw new Error(
      `Rango swap sends ${callValue} sun, above the quoted ${maxCallValue}`
    )
  }

  // Neither call may attach a TRC10 balance, which no quote accounts for.
  if (
    swapContract.parameter.value.call_token_value !== 0 ||
    (approveRawData != null &&
      approveRawData.contract[0].parameter.value.call_token_value !== 0)
  ) {
    throw new Error('Rango TRON call attaches a TRC10 token')
  }

  // Only the approval below may touch the sold token directly. A swap call
  // aimed at the token itself, or shaped like a transfer or an approval, could
  // move or expose more than the quoted amount.
  const swapSelector = swapContract.parameter.value.data
    .replace(/^0x/, '')
    .slice(0, 8)
    .toLowerCase()
  if (routerAddress === fromContractAddress) {
    throw new Error('Rango swap calls the sold token contract directly')
  }
  if (TRC20_MOVE_SELECTORS.includes(swapSelector)) {
    throw new Error(
      `Rango swap is a token transfer or approval (${swapSelector}), not a swap`
    )
  }

  const checked: CheckedRangoTronTransaction = {
    routerAddress,
    swapContract,
    swapFeeLimit: rawData.fee_limit
  }
  if (approveRawData == null) return checked

  const approveContract = approveRawData.contract[0]
  const tokenAddress = hexToTronAddress(
    approveContract.parameter.value.contract_address
  )

  // Read the spender and allowance out of the approval's own call data rather
  // than trusting the swap it arrived with. An approval that grants an
  // allowance to anyone but this router, over a token other than the one being
  // sold, or for more than the quoted sell amount, is not the approval this
  // swap needs.
  const {
    spender: spenderAddress,
    nativeAmount: allowance
  } = decodeTronApproval(approveContract.parameter.value.data)
  if (spenderAddress !== routerAddress) {
    throw new Error(
      `Rango approval grants ${spenderAddress} rather than the swap contract ${routerAddress}`
    )
  }
  if (tokenAddress !== fromContractAddress) {
    throw new Error(
      `Rango approval covers ${tokenAddress} rather than the asset being sold`
    )
  }
  if (!lte(allowance, nativeAmount)) {
    throw new Error(
      `Rango approval allows ${allowance}, above the quoted ${nativeAmount}`
    )
  }
  if (approveContract.parameter.value.call_value !== 0) {
    throw new Error('Rango approval sends TRX along with the approve()')
  }

  checked.approval = {
    contract: approveContract,
    feeLimit: approveRawData.fee_limit,
    spenderAddress,
    tokenAddress
  }
  return checked
}

const asSwapResponse = asObject({
  resultType: asRoutingResultType,
  route: asEither(asSwapSimulationResult, asNull),
  error: asEither(asString, asNull),
  tx: asEither(
    asEvmTransaction,
    asSolanaTransaction,
    asCosmosTransaction,
    asSuiTransaction,
    asTronTransaction,
    asNull
  ),
  // Common tracking fields that might be in the response
  requestId: asOptional(asString),
  id: asOptional(asString),
  uuid: asOptional(asString),
  transactionId: asOptional(asString)
})

type ExchangeInfo = ReturnType<typeof asExchangeInfo>

export function makeRangoPlugin(opts: EdgeCorePluginOptions): EdgeSwapPlugin {
  const { io, log } = opts
  const { fetchCors = io.fetch } = io
  let exchangeInfo: ExchangeInfo | undefined
  let exchangeInfoLastUpdate = 0
  const { appId, rangoApiKey, referrerAddress, referrerFee } = asInitOptions(
    opts.initOptions
  )

  const headers = {
    'Content-Type': 'application/json'
  }

  let rangoServers: string[] = RANGO_SERVERS_DEFAULT

  const fetchSwapQuoteInner = async (
    request: EdgeSwapRequestPlugin
  ): Promise<SwapOrder> => {
    const {
      fromTokenId,
      toTokenId,
      nativeAmount,
      fromWallet,
      toWallet,
      quoteFor
    } = request
    if (quoteFor !== 'from') {
      throw new SwapCurrencyError(swapInfo, request)
    }

    const fromToken =
      fromTokenId != null
        ? fromWallet.currencyConfig.allTokens[fromTokenId]
        : undefined
    let fromContractAddress
    if (fromTokenId === null) {
      fromContractAddress = PARENT_TOKEN_CONTRACT_ADDRESS
    } else {
      fromContractAddress = fromToken?.networkLocation?.contractAddress
    }

    const toToken =
      toTokenId != null
        ? toWallet.currencyConfig.allTokens[toTokenId]
        : undefined
    let toContractAddress
    if (toTokenId === null) {
      toContractAddress = PARENT_TOKEN_CONTRACT_ADDRESS
    } else {
      toContractAddress = toToken?.networkLocation?.contractAddress
    }

    if (fromContractAddress == null || toContractAddress == null) {
      throw new SwapCurrencyError(swapInfo, request)
    }

    // Do not support transfer between same assets
    if (
      fromWallet.currencyInfo.pluginId === toWallet.currencyInfo.pluginId &&
      request.fromTokenId === request.toTokenId
    ) {
      throw new SwapCurrencyError(swapInfo, request)
    }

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
          const json = await exchangeInfoResponse.json()
          exchangeInfo = asExchangeInfo(json)
          exchangeInfoLastUpdate = now
        } else {
          // Error is ok. We just use defaults
          const text: string = await exchangeInfoResponse.text()
          log.warn(
            `Error getting info server exchangeInfo. Using defaults... Error: ${text}`
          )
        }
      } catch (e: any) {
        log.warn(
          'Error getting info server exchangeInfo. Using defaults...',
          e.message
        )
      }
    }

    if (exchangeInfo != null) {
      const { rango } = exchangeInfo.swap.plugins
      rangoServers = rango?.rangoServers ?? rangoServers
    }

    let referrer: { referrerFee: string; referrerAddress: string } | undefined

    if (
      referrerAddress != null &&
      referrerAddress !== '' &&
      referrerFee != null &&
      referrerFee !== ''
    ) {
      referrer = {
        referrerAddress: referrerAddress.toLowerCase(),
        referrerFee
      }
    }

    const swapParameters = {
      ...makeRangoAuthParams(rangoApiKey),
      from: createAssetString(
        fromMainnetCode,
        fromContractAddress,
        request.fromCurrencyCode
      ),
      to: createAssetString(
        toMainnetCode,
        toContractAddress,
        request.toCurrencyCode
      ),
      fromAddress,
      toAddress,
      amount: nativeAmount,
      disableEstimate: true,
      avoidNativeFee: true,
      slippage: DEFAULT_SLIPPAGE,
      ...(referrer != null ? referrer : undefined)
    }

    const params = makeQueryParams(swapParameters)

    const swapResponse = await fetchWaterfall(
      fetchCors,
      rangoServers,
      `basic/swap?${params}`,
      {
        headers
      }
    )

    // A body error can quote the URL, whose query holds the API key:
    if (!swapResponse.ok) {
      const responseText = await hideErrorQuery(swapResponse.text())
      throw new Error(`Rango could not fetch quote: ${responseText}`)
    }

    const swapResponseJson = await hideErrorQuery(swapResponse.json())
    const swap = asSwapResponse(swapResponseJson)
    const { route, tx } = swap
    log(
      `Rango swap response: ${swap.resultType}, request ${
        swap.requestId ?? 'unknown'
      }, tx ${tx?.type ?? 'none'}, output ${route?.outputAmount ?? 'none'}`
    )

    if (swap.resultType !== 'OK') {
      const noExchangeError = new Error(
        `Rango could not proceed with the exchange: ${swap.resultType} ${
          swap.error ?? ''
        }`
      )
      const blamesAmount =
        swap.resultType === 'INPUT_LIMIT_ISSUE' ||
        (swap.error?.includes('Your input amount might be too low!') ?? false)

      // Try to handle failed result
      if (swap.resultType === 'NO_ROUTE' || blamesAmount) {
        const amountRestriction = swap.route?.amountRestriction
        const fromTo = request.quoteFor === 'to' ? 'to' : 'from'

        if (amountRestriction == null) {
          // Try to find the actual minimum using binary search
          log(
            `Amount appears too low (${
              swap.error ?? 'unknown error'
            }), attempting binary search for minimum`
          )

          // For Rango, we're always searching for minimum 'from' amount since it only supports 'from' quotes
          const searchWallet = fromWallet
          const searchTokenId = request.fromTokenId

          // A failed request says nothing about the amount, so the first one
          // ends the search and leaves the minimum unknown:
          let probeFailed = false
          const failProbe = (reason: string): boolean => {
            probeFailed = true
            log.warn(`Rango minimum search stopped: ${reason}`)
            return false
          }

          // Create a quote tester function that varies the from amount
          const quoteTester = async (
            testNativeAmount: string
          ): Promise<boolean> => {
            if (probeFailed) return false
            try {
              const testSwapParameters = {
                ...swapParameters,
                amount: testNativeAmount
              }
              const testParams = makeQueryParams(testSwapParameters)
              const testResponse = await fetchWaterfall(
                fetchCors,
                rangoServers,
                `basic/swap?${testParams}`,
                { headers }
              )

              if (testResponse.ok) {
                const testJson = await hideErrorQuery(testResponse.json())
                const testSwap = asSwapResponse(testJson)
                return testSwap.resultType === 'OK'
              }
              return failProbe(`HTTP ${testResponse.status}`)
            } catch (error: unknown) {
              return failProbe(errorMessage(error))
            }
          }

          // Seed the search at ~$300 USD equivalent in native units when possible
          let startingNativeAmount: string | undefined
          try {
            // Determine multiplier for native units
            const { currencyInfo } = searchWallet
            let multiplier: string
            if (searchTokenId == null) {
              multiplier = currencyInfo.denominations[0].multiplier
            } else {
              const token = searchWallet.currencyConfig.allTokens[searchTokenId]
              if (token == null) throw new Error('token not found')
              multiplier = token.denominations[0].multiplier
            }

            // Determine currency code for rate lookup
            const searchCurrencyCode =
              searchTokenId == null
                ? searchWallet.currencyInfo.currencyCode
                : searchWallet.currencyConfig.allTokens[searchTokenId]
                    ?.currencyCode

            if (searchCurrencyCode != null) {
              let exchangeRate: string | undefined
              try {
                const v3Body = {
                  targetFiat: 'USD',
                  crypto: [
                    {
                      isoDate: new Date().toISOString(),
                      asset: {
                        pluginId: searchWallet.currencyInfo.pluginId,
                        tokenId: searchTokenId
                      }
                    }
                  ],
                  fiat: []
                }
                const v3Response = await fetchRatesV3(fetchCors, 'v3/rates', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(v3Body)
                })
                if (v3Response.ok) {
                  const v3Json = await v3Response.json()
                  const v3 = asV3RatesParams(v3Json)
                  const v3Rate = v3.crypto?.[0]?.rate
                  if (v3Rate != null) exchangeRate = v3Rate.toString()
                }
              } catch (e) {
                log.warn(
                  'rango: Error getting exchange rate for minimum lookup: ',
                  JSON.stringify(e)
                )
              }

              if (exchangeRate != null && exchangeRate !== '0') {
                const startingExchangeAmount = div('300', exchangeRate, 20)
                startingNativeAmount = round(
                  mul(startingExchangeAmount, multiplier),
                  0
                )
              }
            }
          } catch (e) {
            log.warn(
              'rango: Error during swap minimum binary search: ',
              JSON.stringify(e)
            )
          }

          // Find minimum using exponential + binary search in native units
          const foundMinimum: string | undefined =
            startingNativeAmount == null
              ? undefined
              : await findMinimumSwapAmount({
                  startingNativeAmount,
                  quoteTester
                })

          if (foundMinimum != null && !probeFailed) {
            // A working amount at or below this request means something other
            // than the minimum stopped it, such as a maximum:
            if (lt(nativeAmount, foundMinimum)) {
              throw new SwapBelowLimitError(swapInfo, foundMinimum, fromTo)
            }
            throw noExchangeError
          }

          if (blamesAmount) {
            throw new SwapBelowLimitError(swapInfo, undefined, fromTo)
          }

          // Without a rate or a complete search, nothing is known:
          if (startingNativeAmount == null || probeFailed) {
            throw noExchangeError
          }

          // No amount works, so the limit is not what stopped this swap:
          throw new SwapCurrencyError(swapInfo, request)
        }
        const { min, max } = amountRestriction

        if (max != null && gte(nativeAmount, max)) {
          throw new SwapAboveLimitError(swapInfo, max, fromTo)
        } else if (min != null && lte(nativeAmount, min)) {
          throw new SwapBelowLimitError(swapInfo, min, fromTo)
        }
      }
      throw noExchangeError
    }

    if (route?.path == null || route.outputAmount === '' || tx == null) {
      throw new Error('Rango could not proceed with the exchange')
    }

    const providers = route.path.map(p => p.swapper.title)

    const preTxs: EdgeTransaction[] = []
    let spendInfo: EdgeSpendInfo
    const providersStr = providers?.join(' -> ')
    const metadataNotes = `DEX Providers: ${providersStr}`

    const swapOrderBase = {
      expirationDate: new Date(Date.now() + EXPIRATION_MS),
      fromNativeAmount: nativeAmount,
      metadataNotes,
      minReceiveAmount: route.outputAmountMin,
      preTxs,
      request,
      swapInfo
    }

    // Use Rango's request ID for the order URI so the explorer link opens the
    // specific swap. Fall back to the destination address (an address-history
    // link) when no request ID is returned. Applies to every chain Rango
    // supports, not just Cosmos.
    const trackingId =
      swap.requestId ?? swap.id ?? swap.uuid ?? swap.transactionId ?? ''
    const orderUriValue =
      trackingId !== '' ? `${orderUri}${trackingId}` : `${orderUri}${toAddress}`
    log(`Rango tracking: id=${trackingId}, uri=${orderUriValue}`)

    switch (tx.type) {
      case 'SOLANA': {
        const solanaTransaction = asSolanaTransaction(tx)
        if (solanaTransaction.serializedMessage === null) {
          throw new SwapCurrencyError(swapInfo, request)
        }
        const SOLANA_PARENT_TOKEN_PROGRAM_ID =
          '11111111111111111111111111111111'

        spendInfo = {
          tokenId: request.fromTokenId,
          spendTargets: [
            {
              nativeAmount,
              publicAddress:
                fromContractAddress === PARENT_TOKEN_CONTRACT_ADDRESS
                  ? SOLANA_PARENT_TOKEN_PROGRAM_ID
                  : fromContractAddress
            }
          ],
          otherParams: {
            unsignedTx: Buffer.from(
              solanaTransaction.serializedMessage
            ).toString('base64')
          },
          memos: [],
          networkFeeOption: 'high',
          assetAction: {
            assetActionType: 'swap'
          },
          savedAction: {
            actionType: 'swap',
            swapInfo,
            orderUri: orderUriValue,
            isEstimate: true,
            toAsset: {
              pluginId: toWallet.currencyInfo.pluginId,
              tokenId: toTokenId,
              nativeAmount: route.outputAmount
            },
            fromAsset: {
              pluginId: fromWallet.currencyInfo.pluginId,
              tokenId: fromTokenId,
              nativeAmount: nativeAmount
            },
            payoutAddress: toAddress,
            payoutWalletId: toWallet.id,
            refundAddress: fromAddress
          }
        }

        break
      }
      case 'SUI': {
        const { unsignedPtbBase64 } = asSuiTransaction(tx)
        const unsignedTx = base64.parse(unsignedPtbBase64)

        const makeTxParams: MakeTxParams = {
          type: 'MakeTx',
          unsignedTx,
          metadata: {
            assetAction: {
              assetActionType: 'swap'
            },
            savedAction: {
              actionType: 'swap',
              swapInfo,
              orderUri: orderUriValue,
              isEstimate: true,
              toAsset: {
                pluginId: toWallet.currencyInfo.pluginId,
                tokenId: toTokenId,
                nativeAmount: route.outputAmount
              },
              fromAsset: {
                pluginId: fromWallet.currencyInfo.pluginId,
                tokenId: fromTokenId,
                nativeAmount
              },
              payoutAddress: toAddress,
              payoutWalletId: toWallet.id,
              refundAddress: fromAddress
            }
          }
        }

        return { ...swapOrderBase, makeTxParams }
      }
      case 'TRON': {
        const {
          approval,
          routerAddress,
          swapContract,
          swapFeeLimit
        } = checkRangoTronTransaction(
          asTronTransaction(tx),
          fromContractAddress,
          fromTokenId,
          nativeAmount
        )

        // The router needs an allowance before it can pull a TRC20 balance.
        // Rango hands us that approval alongside the swap itself.
        if (approval != null) {
          const approvalTx = await fromWallet.makeSpend({
            tokenId: null,
            spendTargets: [
              {
                nativeAmount: '0',
                publicAddress: approval.tokenAddress
              }
            ],
            otherParams: {
              contractJson: approval.contract,
              feeLimit: approval.feeLimit
            },
            assetAction: {
              assetActionType: 'tokenApproval'
            },
            savedAction: {
              actionType: 'tokenApproval',
              tokenApproved: {
                pluginId: fromWallet.currencyInfo.pluginId,
                tokenId: fromTokenId,
                nativeAmount
              },
              tokenContractAddress: approval.tokenAddress,
              contractAddress: approval.spenderAddress
            }
          })
          preTxs.push(approvalTx)
        }

        spendInfo = {
          tokenId: request.fromTokenId,
          spendTargets: [
            {
              nativeAmount,
              publicAddress: routerAddress
            }
          ],
          otherParams: {
            contractJson: swapContract,
            feeLimit: swapFeeLimit
          },
          memos: [],
          assetAction: {
            assetActionType: 'swap'
          },
          savedAction: {
            actionType: 'swap',
            swapInfo,
            orderUri: orderUriValue,
            isEstimate: true,
            toAsset: {
              pluginId: toWallet.currencyInfo.pluginId,
              tokenId: toTokenId,
              nativeAmount: route.outputAmount
            },
            fromAsset: {
              pluginId: fromWallet.currencyInfo.pluginId,
              tokenId: fromTokenId,
              nativeAmount
            },
            payoutAddress: toAddress,
            payoutWalletId: toWallet.id,
            refundAddress: fromAddress
          }
        }

        break
      }
      case 'COSMOS': {
        const cosmosTransaction = asCosmosTransaction(tx)
        if (cosmosTransaction.data == null) {
          throw new SwapCurrencyError(swapInfo, request)
        }

        // Create the saved action for the swap
        const savedAction = {
          actionType: 'swap' as const,
          swapInfo,
          orderUri: orderUriValue,
          isEstimate: true,
          toAsset: {
            pluginId: toWallet.currencyInfo.pluginId,
            tokenId: toTokenId,
            nativeAmount: route.outputAmount
          },
          fromAsset: {
            pluginId: fromWallet.currencyInfo.pluginId,
            tokenId: fromTokenId,
            nativeAmount: nativeAmount
          },
          payoutAddress: toAddress,
          payoutWalletId: toWallet.id,
          refundAddress: fromAddress
        }

        // Create makeTxParams for COSMOS swap
        const makeTxParams: MakeTxParams = {
          type: 'MakeTxDexSwap' as const,
          assetAction: { assetActionType: 'swap' as const },
          savedAction,
          fromTokenId: request.fromTokenId,
          fromNativeAmount: nativeAmount,
          toTokenId: request.toTokenId,
          toNativeAmount: route.outputAmount,
          txData: JSON.stringify(cosmosTransaction.data)
        }

        // Return SwapOrder with makeTxParams directly (not spendInfo)
        return { ...swapOrderBase, makeTxParams }
      }
      default: {
        const evmTransaction = asEvmTransaction(tx)
        if (evmTransaction.txData == null) {
          throw new Error('Rango could not proceed with the exchange')
        }
        const { approveData, approveTo } = evmTransaction
        if (approveData != null && approveTo != null) {
          const { spendingAddress } = decodeEvmApprovalData(approveData)
          const approvalTxs = await createEvmApprovalEdgeTransactions({
            request,
            approvalAmount: nativeAmount,
            tokenContractAddress: fromContractAddress,
            recipientAddress: spendingAddress
          })
          preTxs.push(...approvalTxs)
        }
        const customNetworkFee = {
          gasLimit:
            evmTransaction.gasLimit != null
              ? hexToDecimal(evmTransaction.gasLimit)
              : undefined,
          gasPrice:
            evmTransaction.gasPrice != null
              ? bufferSwapGasPrice(evmTransaction.gasPrice)
              : undefined,
          maxFeePerGas: evmTransaction.maxFeePerGas ?? undefined,
          maxPriorityFeePerGas: evmTransaction.maxPriorityFeePerGas ?? undefined
        }

        const networkFeeOption: EdgeSpendInfo['networkFeeOption'] =
          customNetworkFee.gasLimit != null || customNetworkFee.gasPrice != null
            ? 'custom'
            : 'high'

        const value = evmTransaction.txData.replace('0x', '')
        spendInfo = {
          tokenId: request.fromTokenId,
          memos: [{ type: 'hex', value }],
          customNetworkFee,
          spendTargets: [
            {
              memo: evmTransaction.txData,
              nativeAmount: nativeAmount,
              publicAddress: evmTransaction.txTo
            }
          ],
          networkFeeOption,
          assetAction: {
            assetActionType: 'swap'
          },
          savedAction: {
            actionType: 'swap',
            swapInfo,
            orderUri: orderUriValue,
            isEstimate: true,
            toAsset: {
              pluginId: toWallet.currencyInfo.pluginId,
              tokenId: toTokenId,
              nativeAmount: route.outputAmount
            },
            fromAsset: {
              pluginId: fromWallet.currencyInfo.pluginId,
              tokenId: fromTokenId,
              nativeAmount: nativeAmount
            },
            payoutAddress: toAddress,
            payoutWalletId: toWallet.id,
            refundAddress: fromAddress
          }
        }
      }
    }

    return { ...swapOrderBase, spendInfo }
  }

  const out: EdgeSwapPlugin = {
    swapInfo,

    async fetchSwapQuote(req: EdgeSwapRequest): Promise<EdgeSwapQuote> {
      const request = convertRequest(req)

      let newRequest = request
      if (request.quoteFor === 'max') {
        if (request.fromTokenId != null) {
          const maxAmount =
            request.fromWallet.balanceMap.get(request.fromTokenId) ?? '0'
          newRequest = {
            ...request,
            nativeAmount: maxAmount,
            quoteFor: 'from'
          }
        } else {
          // Native-asset max: probe with full balance, then subtract on-chain fee if available
          const balance = request.fromWallet.balanceMap.get(null) ?? '0'
          const probeRequest = {
            ...request,
            nativeAmount: balance,
            quoteFor: 'from' as const
          }
          try {
            const probeOrder = await fetchSwapQuoteInner(probeRequest)
            if ('makeTxParams' in probeOrder) {
              const txData = (probeOrder as any).makeTxParams?.txData
              if (typeof txData === 'string' && txData.length > 0) {
                try {
                  const data = JSON.parse(txData)
                  const feeAmt: string | undefined =
                    data?.fee?.amount?.[0]?.amount
                  if (feeAmt != null) {
                    const maxAmount = sub(balance, feeAmt)
                    newRequest = {
                      ...request,
                      nativeAmount: maxAmount,
                      quoteFor: 'from'
                    }
                  } else {
                    newRequest = probeRequest
                  }
                } catch {
                  newRequest = probeRequest
                }
              } else {
                newRequest = probeRequest
              }
            } else {
              // For spendInfo-based paths, use generic helper
              newRequest = await getMaxSwappable(
                async r => await fetchSwapQuoteInner(r),
                request
              )
            }
          } catch {
            newRequest = probeRequest
          }
        }
      }
      const swapOrder = await fetchSwapQuoteInner(newRequest)
      const quote = await makeSwapPluginQuote(swapOrder)
      return quote
    }
  }
  return out
}
