/**
 * Live contract tests for The Change API v2 (api.thechange.ltd).
 *
 * Env: THECHANGE_API_KEY. Cases that need it skip with a printed reason when
 * it is unset. Read-only: these call `/currencies` and `/exchange/pair` and
 * send one CORS preflight. They never create an order; the order reply is
 * pinned by the live fixture in `thechange.test.ts`.
 *
 * Odd-input catalog entries pinned:
 * - The Change "natives listed under another ticker, with a contract, or not
 *   at all": TON is `GRAM`, WAX is `WAXP`, and EOS's native is unlisted.
 * - The Change "below-minimum amounts answer CURRENCY_NOT_FOUND": the
 *   unknown-asset half is live here, the create half in `thechange.test.ts`.
 * - The Change "TON says hasTag but its orders carry no tag": needs an order,
 *   so `thechange.test.ts` pins it.
 * - MoonPay "native token under a precompile address": The Change lists
 *   zkSync ETH and WAX's WAXP with a contract, which must not become tokens.
 * - Swapuz "USDT on OPTIMISM names USDT0": The Change's OPTIMISM USDT is
 *   USDT0, not Edge's legacy Optimism USDT, so the two must not bind.
 * - Houdini "per-route order failures on the Stealth quote path": the CORS
 *   preflight still rejects `TC-API-KEY`, so every call is a native fetch and
 *   Android loses 4xx bodies.
 * Generic: renamed network or native codes (mapping drift), limits as strings.
 */
import { assert } from 'chai'
import { asArray, asUnknown } from 'cleaners'
import { describe, it } from 'mocha'

import { thechange as thechangeMapping } from '../src/mappings/thechange'
import {
  apiBaseUrl,
  assetKey,
  asTheChangeCurrencies,
  asTheChangeError,
  asTheChangePair,
  makeSpecialMainnetCases,
  NATIVE_CONTRACT_RECORDS,
  parseTheChangeCurrencies,
  RLUSD_TOKEN_ID
} from '../src/swap/central/thechange'
import { EdgeCurrencyPluginId } from '../src/util/edgeCurrencyPluginIds'

const apiKey = process.env.THECHANGE_API_KEY

/**
 * Edge's native `currencyCode` per mapped plugin, read from each currency
 * plugin's currencyInfo. TON and WAX send a special-case code instead.
 */
const EDGE_NATIVE_CODES: { [pluginId: string]: string } = {
  algorand: 'ALGO',
  arbitrum: 'ETH',
  avalanche: 'AVAX',
  axelar: 'AXL',
  base: 'ETH',
  binancesmartchain: 'BNB',
  bitcoin: 'BTC',
  bitcoincash: 'BCH',
  cardano: 'ADA',
  celo: 'CELO',
  cosmoshub: 'ATOM',
  dash: 'DASH',
  dogecoin: 'DOGE',
  eos: 'EOS',
  ethereum: 'ETH',
  ethereumclassic: 'ETC',
  filecoin: 'FIL',
  hedera: 'HBAR',
  hyperevm: 'HYPE',
  litecoin: 'LTC',
  monad: 'MON',
  monero: 'XMR',
  optimism: 'ETH',
  polkadot: 'DOT',
  polygon: 'POL',
  qtum: 'QTUM',
  ravencoin: 'RVN',
  ripple: 'XRP',
  robinhood: 'ETH',
  solana: 'SOL',
  sonic: 'S',
  stellar: 'XLM',
  sui: 'SUI',
  tezos: 'XTZ',
  thorchainrune: 'RUNE',
  ton: 'TON',
  tron: 'TRX',
  wax: 'WAX',
  zcash: 'ZEC',
  zksync: 'ETH'
}

/**
 * Mapped plugins whose native The Change does not list on that network, so
 * the quote gate refuses it. A provider listing one later fails this test,
 * which is the cue to drop it from the plugin's refusals.
 */
const UNLISTED_NATIVES = ['eos', 'robinhood']

const USDT0_OPTIMISM = '0x01bFF41798a0BcF287b996046Ca68b395DbC1071'
const LEGACY_USDT_OPTIMISM = '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58'

const mappedPluginIds = (): EdgeCurrencyPluginId[] =>
  Array.from(thechangeMapping.entries())
    .filter(([, code]) => code != null)
    .map(([pluginId]) => pluginId)

/** The native code the plugin sends for a mapped plugin. */
const sentNativeCode = (pluginId: EdgeCurrencyPluginId): string =>
  makeSpecialMainnetCases().get(pluginId)?.get(null)?.tokenCode ??
  EDGE_NATIVE_CODES[pluginId]

const fetchJson = async (path: string): Promise<unknown> => {
  if (apiKey == null) throw new Error('THECHANGE_API_KEY is unset')
  const response = await fetch(apiBaseUrl + path, {
    headers: { Accept: 'application/json', 'TC-API-KEY': apiKey }
  })
  const text = await response.text()
  return { ok: response.ok, status: response.status, text }
}

const getPair = async (
  query: Record<string, string>
): Promise<{ ok: boolean; status: number; text: string }> =>
  (await fetchJson(
    `/exchange/pair?${new URLSearchParams(query).toString()}`
  )) as { ok: boolean; status: number; text: string }

let catalogCache: ReturnType<typeof asTheChangeCurrencies> | undefined
let rawCatalogCache: unknown[] | undefined

const getCatalog = async (): Promise<{
  raw: unknown[]
  currencies: ReturnType<typeof asTheChangeCurrencies>
}> => {
  if (catalogCache == null || rawCatalogCache == null) {
    const reply = (await fetchJson('/currencies')) as {
      ok: boolean
      text: string
    }
    assert.isTrue(reply.ok, `/currencies failed: ${reply.text.slice(0, 200)}`)
    rawCatalogCache = asArray(asUnknown)(JSON.parse(reply.text))
    catalogCache = asTheChangeCurrencies(rawCatalogCache)
  }
  return { raw: rawCatalogCache, currencies: catalogCache }
}

describe('thechange nettest', function () {
  this.timeout(30000)

  beforeEach(function () {
    if (
      apiKey == null &&
      this.currentTest?.title !== 'CORS preflight still rejects TC-API-KEY'
    ) {
      console.log('    skipped: THECHANGE_API_KEY is unset')
      this.skip()
    }
  })

  it('currencies parse into a ticker map', async function () {
    const { raw, currencies } = await getCatalog()

    // The cleaner drops malformed records one by one, so count what it lost.
    const dropped = currencies.filter(currency => currency == null).length
    const droppedNetworks = currencies.reduce(
      (sum, currency) =>
        sum +
        (currency?.networkList.filter(network => network == null).length ?? 0),
      0
    )
    assert.equal(dropped, 0, 'currency records failed the cleaner')
    assert.equal(droppedNetworks, 0, 'network records failed the cleaner')
    assert.isAbove(raw.length, 100)

    const { tickers, statuses } = parseTheChangeCurrencies(currencies)
    assert.isAbove(statuses.size, 0)
    const ethTokens = tickers.get('ETH') ?? []
    assert.isTrue(
      ethTokens.some(token => token.tokenCode === 'USDT'),
      'USDT on ETH missing from the ticker map'
    )
  })

  it('pair limits parse for BTC->ETH', async function () {
    const reply = await getPair({
      send: 'BTC',
      sendNetwork: 'BTC',
      receive: 'ETH',
      receiveNetwork: 'ETH'
    })
    assert.isTrue(reply.ok, reply.text)
    const pair = asTheChangePair(JSON.parse(reply.text))
    assert.isAbove(Number(pair.minimumAmount), 0)
    assert.isAbove(Number(pair.maximumAmount), Number(pair.minimumAmount))
  })

  it('token pair resolves for USDT(ETH)->XRP', async function () {
    const reply = await getPair({
      send: 'USDT',
      sendNetwork: 'ETH',
      receive: 'XRP',
      receiveNetwork: 'XRP'
    })
    assert.isTrue(reply.ok, reply.text)
    const pair = asTheChangePair(JSON.parse(reply.text))
    assert.isAbove(Number(pair.maximumAmount), Number(pair.minimumAmount))
  })

  it('unknown pair answers CURRENCY_NOT_FOUND', async function () {
    const reply = await getPair({
      send: 'NOTACOIN',
      sendNetwork: 'ETH',
      receive: 'XRP',
      receiveNetwork: 'XRP'
    })
    assert.isFalse(reply.ok)
    assert.equal(asTheChangeError(reply.text).data?.code, 'CURRENCY_NOT_FOUND')
  })

  it('native-under-contract records are the known set', async function () {
    const { currencies } = await getCatalog()
    const found = new Set<string>()
    for (const pluginId of mappedPluginIds()) {
      const network = thechangeMapping.get(pluginId) as string
      const native = sentNativeCode(pluginId)
      for (const currency of currencies) {
        if (currency?.currency !== native) continue
        for (const record of currency.networkList) {
          if (record?.network !== network) continue
          if (record.contractAddress == null || record.contractAddress === '')
            continue
          found.add(assetKey(network, record.contractAddress))
        }
      }
    }
    assert.deepEqual(
      Array.from(found).sort((a, b) => a.localeCompare(b)),
      Array.from(NATIVE_CONTRACT_RECORDS).sort((a, b) => a.localeCompare(b))
    )
  })

  it('every mapped network lists the native code the plugin sends', async function () {
    const { currencies } = await getCatalog()
    const { statuses } = parseTheChangeCurrencies(currencies)

    const missing: string[] = []
    for (const pluginId of mappedPluginIds()) {
      const network = thechangeMapping.get(pluginId) as string
      const native = sentNativeCode(pluginId)
      assert.isString(native, `no Edge native code for ${pluginId}`)
      if (!statuses.has(assetKey(network, native))) missing.push(pluginId)
    }
    assert.deepEqual(
      missing.sort((a, b) => a.localeCompare(b)),
      [...UNLISTED_NATIVES].sort((a, b) => a.localeCompare(b))
    )
  })

  it('OPTIMISM USDT is the USDT0 contract, not Edge legacy USDT', async function () {
    const { currencies } = await getCatalog()
    const { tickers } = parseTheChangeCurrencies(currencies)
    const contracts = (tickers.get('OPTIMISM') ?? [])
      .filter(token => token.tokenCode === 'USDT')
      .map(token => token.contractAddress?.toLowerCase())
    assert.include(contracts, USDT0_OPTIMISM.toLowerCase())
    assert.notInclude(contracts, LEGACY_USDT_OPTIMISM.toLowerCase())
  })

  it('RLUSD on XRP carries Edge issuer', async function () {
    const { currencies } = await getCatalog()
    const { tickers } = parseTheChangeCurrencies(currencies)
    const rlusd = (tickers.get('XRP') ?? []).find(
      token => token.tokenCode === 'RLUSD'
    )
    assert.equal(rlusd?.contractAddress, RLUSD_TOKEN_ID.split('-')[1])
  })

  it('CORS preflight still rejects TC-API-KEY', async function () {
    const origin = 'file://'
    const response = await fetch(apiBaseUrl + '/currencies', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'tc-api-key'
      }
    })
    const allowOrigin = response.headers.get('access-control-allow-origin')
    const allowHeaders = (
      response.headers.get('access-control-allow-headers') ?? ''
    ).toLowerCase()
    const originAllowed = allowOrigin === '*' || allowOrigin === origin
    const keyAllowed = allowHeaders.split(/\s*,\s*/).includes('tc-api-key')

    // If both ever pass, the WebView fetch could work and the plugin's
    // `corsBypass: 'always'` is no longer required.
    assert.isFalse(
      originAllowed && keyAllowed,
      `preflight now admits the key: origin=${String(
        allowOrigin
      )} headers=${allowHeaders}`
    )
  })
})
