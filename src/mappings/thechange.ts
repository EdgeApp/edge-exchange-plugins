/**
 * The Change Exchange Plugin Chain Mapping
 *
 * See https://thechange.inc for the service. Currency list endpoint:
 *
 * curl -H 'TC-API-KEY: <key>' 'https://api.thechange.ltd/v2/currencies'
 *
 * This file maps EdgeCurrencyPluginId -> The Change network identifier
 * (`networkList[].network` in that reply).
 *
 * Notes:
 * - Only networks present in `/v2/currencies` are mapped; everything else is
 *   `null`. Networks listed with every direction disabled and no live tokens
 *   (`BSV`, `XEC`, `OSMO`, `PIVX`) are `null` too.
 * - EVM chains are mapped directly because The Change identifies them by
 *   network name, not chain id.
 * - Network codes that differ from the chain's ticker: Arbitrum `ARBITRUM`,
 *   Avalanche C-Chain `AVAXC`, BNB Smart Chain `BSC`, Polygon `MATIC` (native
 *   asset `POL`), Optimism `OPTIMISM`, Tron `TRX`, zkSync Era `ZKSYNCERA`.
 * - Polkadot is `STATEMINT` (Asset Hub, where Edge's polkadot wallet lives),
 *   not `DOTASSETHUB`, whose receive direction is disabled.
 * - A native whose asset code differs from Edge's `currencyCode` needs a
 *   `SPECIAL_MAINNET_CASES` entry in the plugin: TON's native is `GRAM` and
 *   WAX's native is `WAXP`. A stale code here is invisible to the type system;
 *   re-verify against `/v2/currencies` (or run the nettest) before editing.
 * - A mapped network does NOT imply its native is listed: `EOS` carries only
 *   Vaulta's `A` and `ROBINHOOD` carries only tokens. The plugin refuses
 *   unlisted assets locally from the same `/v2/currencies` reply.
 */

import { EdgeCurrencyPluginId } from '../util/edgeCurrencyPluginIds'

export const thechange = new Map<EdgeCurrencyPluginId, string | null>()

thechange.set('abstract', null)
thechange.set('algorand', 'ALGO')
thechange.set('amoy', null)
thechange.set('arbitrum', 'ARBITRUM')
thechange.set('arc', null)
thechange.set('avalanche', 'AVAXC')
thechange.set('axelar', 'AXL')
thechange.set('badcoin', null)
thechange.set('base', 'BASE')
thechange.set('binance', null)
thechange.set('binancesmartchain', 'BSC')
thechange.set('bitcoin', 'BTC')
thechange.set('bitcoincash', 'BCH')
thechange.set('bitcoincashtestnet', null)
thechange.set('bitcoingold', null)
thechange.set('bitcoingoldtestnet', null)
thechange.set('bitcoinsv', null)
thechange.set('bitcointestnet', null)
thechange.set('bitcointestnet4', null)
thechange.set('bobevm', null)
thechange.set('botanix', null)
thechange.set('calibration', null)
thechange.set('cardano', 'ADA')
thechange.set('cardanotestnet', null)
thechange.set('celo', 'CELO')
thechange.set('coreum', null)
thechange.set('cosmoshub', 'ATOM')
thechange.set('dash', 'DASH')
thechange.set('digibyte', null)
thechange.set('dogecoin', 'DOGE')
thechange.set('eboost', null)
thechange.set('ecash', null)
thechange.set('eos', 'EOS')
thechange.set('ethDev', null)
thechange.set('ethereum', 'ETH')
thechange.set('ethereumclassic', 'ETC')
thechange.set('ethereumpow', null)
thechange.set('fantom', null)
thechange.set('feathercoin', null)
thechange.set('filecoin', 'FIL')
thechange.set('filecoinfevm', null)
thechange.set('filecoinfevmcalibration', null)
thechange.set('fio', null)
thechange.set('groestlcoin', null)
thechange.set('hedera', 'HBAR')
thechange.set('holesky', null)
thechange.set('hyperevm', 'HYPEREVM')
thechange.set('liberland', null)
thechange.set('liberlandtestnet', null)
thechange.set('litecoin', 'LTC')
thechange.set('mayachain', null)
thechange.set('monad', 'MONAD')
thechange.set('monero', 'XMR')
thechange.set('nym', null)
thechange.set('opbnb', null)
thechange.set('optimism', 'OPTIMISM')
thechange.set('osmosis', null)
thechange.set('piratechain', null)
thechange.set('pivx', null)
thechange.set('polkadot', 'STATEMINT')
thechange.set('polygon', 'MATIC')
thechange.set('pulsechain', null)
thechange.set('qtum', 'QTUM')
thechange.set('ravencoin', 'RVN')
thechange.set('ripple', 'XRP')
thechange.set('robinhood', 'ROBINHOOD')
thechange.set('rsk', null)
thechange.set('sepolia', null)
thechange.set('smartcash', null)
thechange.set('solana', 'SOL')
thechange.set('sonic', 'SONIC')
thechange.set('stellar', 'XLM')
thechange.set('sui', 'SUI')
thechange.set('suitestnet', null)
thechange.set('telos', null)
thechange.set('tezos', 'XTZ')
thechange.set('thorchainrune', 'RUNE')
thechange.set('thorchainrunestagenet', null)
thechange.set('ton', 'TON')
thechange.set('tron', 'TRX')
thechange.set('ufo', null)
thechange.set('vertcoin', null)
thechange.set('wax', 'WAX')
thechange.set('zano', null)
thechange.set('zcash', 'ZEC')
thechange.set('zcoin', null)
thechange.set('zksync', 'ZKSYNCERA')
