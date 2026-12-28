import {
  EdgeCorePluginOptions,
  EdgeSwapInfo,
  EdgeSwapPlugin
} from 'edge-core-js/types'

import { thorchain as thorchainMapping } from '../../../mappings/thorchain'
import { makeInfoCache } from '../../../util/edgeServers'
import { mapToStringMap } from '../../../util/swapHelpers'
import {
  asInitOptions,
  ExchangeInfo,
  makeThorchainBasedPlugin
} from './thorchainCommon'

const swapInfo: EdgeSwapInfo = {
  pluginId: 'thorchain',
  isDex: true,
  displayName: 'Thorchain',
  supportEmail: 'support@edge.app'
}
const orderUri = 'https://track.thorchain.org/{{TXID}}'

const MIDGARD_SERVERS_DEFAULT = ['https://midgard.thorchain.info']
export const THORNODE_SERVERS_DEFAULT = [
  'https://gateway.liquify.com/chain/thorchain_api/thorchain'
]

const exchangeInfoCache = makeInfoCache<ExchangeInfo>()

// Network names that don't match parent network currency code
const MAINNET_CODE_TRANSCRIPTION: {
  [cc: string]: string
} = mapToStringMap(thorchainMapping)

export const makeThorchainPlugin = (
  opts: EdgeCorePluginOptions
): EdgeSwapPlugin => {
  const initOptions = asInitOptions(opts.initOptions)

  const thornodesFetchOptions = {
    'Content-Type': 'application/json',
    'x-client-id': initOptions.ninerealmsClientId
  }

  return makeThorchainBasedPlugin(opts, {
    MAINNET_CODE_TRANSCRIPTION,
    MIDGARD_SERVERS_DEFAULT,
    THORNODE_SERVERS_DEFAULT,
    exchangeInfoCache,
    orderUri,
    swapInfo,
    thornodesFetchOptions
  })
}
