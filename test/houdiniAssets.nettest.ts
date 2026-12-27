/**
 * Live contract tests for the HoudiniSwap asset list: the Edge info server's
 * `/v1/houdiniAssets` and Houdini's partner API (read-only: token lookups and
 * quotes; no order is created).
 *
 * Env vars: HOUDINI_API_KEY and HOUDINI_API_SECRET. Without them the Houdini
 * cases skip with a printed reason. EDGE_INFO_SERVERS (comma-separated)
 * replaces the production info servers, to run against a local one.
 *
 * Budget: Houdini allows 5 quotes a minute on a partner key, and this file
 * makes 2, so run it at most twice a minute.
 *
 * Covers the generic odd inputs "error body under HTTP 200" and "empty reply":
 * a list that is either one fails the cleaner or the four assets below.
 */
import { expect } from 'chai'
import { asJSON, asUnknown } from 'cleaners'
import { EdgeTokenId } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  asHoudiniAssetTable,
  asHoudiniQuotesResponse,
  ASSET_TABLE_PATH,
  findHoudiniId,
  HOUDINI_URI
} from '../src/swap/central/houdini'
import { INFO_SERVERS } from '../src/util/utils'

const USDT_TRON = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
const USDC_SOLANA = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

/** An asset, with the Houdini lookup that names its id independently. */
interface LiveAsset {
  name: string
  pluginId: string
  tokenId: EdgeTokenId
  lookup: string
}

const TRX: LiveAsset = {
  name: 'TRX',
  pluginId: 'tron',
  tokenId: null,
  lookup: 'tokens?chain=tron&mainnet=true&pageSize=100'
}
const USDT: LiveAsset = {
  name: 'USDT on Tron',
  pluginId: 'tron',
  tokenId: USDT_TRON,
  lookup: `tokens?chain=tron&address=${USDT_TRON}&pageSize=100`
}
const SOL: LiveAsset = {
  name: 'SOL',
  pluginId: 'solana',
  tokenId: null,
  lookup: 'tokens?chain=solana&mainnet=true&pageSize=100'
}
const USDC: LiveAsset = {
  name: 'USDC on Solana',
  pluginId: 'solana',
  tokenId: USDC_SOLANA,
  lookup: `tokens?chain=solana&address=${USDC_SOLANA}&pageSize=100`
}

const apiKey = process.env.HOUDINI_API_KEY ?? ''
const apiSecret = process.env.HOUDINI_API_SECRET ?? ''
const infoServers = process.env.EDGE_INFO_SERVERS?.split(',') ?? INFO_SERVERS

type HoudiniAssetTable = ReturnType<typeof asHoudiniAssetTable>

async function getAssetTable(server: string): Promise<HoudiniAssetTable> {
  const response = await fetch(`${server}/${ASSET_TABLE_PATH}`)
  expect(response.status, server).equals(200)
  return asHoudiniAssetTable(await response.json())
}

async function getHoudini(path: string): Promise<unknown> {
  const response = await fetch(HOUDINI_URI + path, {
    headers: {
      Accept: 'application/json',
      Authorization: `${apiKey}:${apiSecret}`
    }
  })
  const text = await response.text()
  expect(response.status, text).equals(200)
  return asJSON(asUnknown)(text)
}

function servedId(table: HoudiniAssetTable, asset: LiveAsset): string {
  const id = findHoudiniId(table, asset.pluginId, asset.tokenId)
  if (id == null) throw new Error(`${asset.name} is not in the asset list`)
  return id
}

describe('HoudiniSwap asset list', function () {
  this.timeout(30000)

  const keyed = (): boolean => {
    if (apiKey !== '' && apiSecret !== '') return true
    console.log('    skipped: HOUDINI_API_KEY or HOUDINI_API_SECRET is not set')
    this.ctx.skip()
    return false
  }

  for (const server of infoServers) {
    it(`${server} lists TRX, SOL and their dollar tokens`, async function () {
      const table = await getAssetTable(server)
      for (const asset of [TRX, USDT, SOL, USDC]) {
        expect(servedId(table, asset)).not.equals('')
      }
    })
  }

  it("serves the ids Houdini's own lookup names", async function () {
    if (!keyed()) return
    const table = await getAssetTable(infoServers[0])
    for (const asset of [TRX, USDT, SOL, USDC]) {
      const reply = JSON.stringify(await getHoudini(asset.lookup))
      expect(reply, asset.name).contains(`"id":"${servedId(table, asset)}"`)
    }
  })

  for (const [from, to, amount] of [
    [TRX, USDT, 1000],
    [SOL, USDC, 1]
  ] as Array<[LiveAsset, LiveAsset, number]>) {
    it(`quotes ${from.name} to ${to.name} with served ids`, async function () {
      if (!keyed()) return
      const table = await getAssetTable(infoServers[0])
      const { quotes } = asHoudiniQuotesResponse(
        await getHoudini(
          `quotes?amount=${amount}&from=${servedId(table, from)}` +
            `&to=${servedId(table, to)}`
        )
      )
      // The plugin takes a dex route only from an EVM coin, so these two pairs
      // need a route with a deposit address:
      const usable = quotes.filter(
        quote => quote?.type === 'private' || quote?.type === 'standard'
      )
      expect(usable.length).greaterThan(0)
      console.log(`    ${quotes.length} quotes, ${usable.length} not dex`)
    })
  }
})
