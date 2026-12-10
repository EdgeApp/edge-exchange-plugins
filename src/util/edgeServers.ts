import { asArray, asMaybe, asObject, asString, Cleaner } from 'cleaners'
import { EdgeLog } from 'edge-core-js/types'

/** Edge's production info servers. */
export const DEFAULT_INFO_SERVERS: readonly string[] = [
  'https://info1.edge.app',
  'https://info2.edge.app'
]

/** Edge's production rates servers for the v2 API. */
export const DEFAULT_RATES_SERVERS: readonly string[] = [
  'https://rates1.edge.app',
  'https://rates2.edge.app'
]

/** Edge's production rates servers for the v3 API. */
export const DEFAULT_RATES_SERVERS_V3: readonly string[] = [
  'https://rates3.edge.app',
  'https://rates4.edge.app'
]

/** An http or https server address, without a trailing slash. */
const asServerUrl = (raw: unknown): string => {
  const server = asString(raw).replace(/\/+$/, '')
  const { protocol } = new URL(server)
  if (protocol !== 'https:' && protocol !== 'http:') {
    throw new TypeError(`Expected an http or https server, got ${protocol}`)
  }
  return server
}

/** A non-empty list of server addresses. */
const asServerList = (raw: unknown): readonly string[] => {
  const list = asArray(asServerUrl)(raw)
  if (list.length === 0) throw new TypeError('Expected at least one server')
  return list
}

/** A server list, or `fallback` when the list is missing or malformed. */
const asServerListOr = (
  fallback: readonly string[]
): Cleaner<readonly string[]> => asMaybe(asServerList, fallback)

const asEdgeServers = asObject({
  infoServers: asServerListOr(DEFAULT_INFO_SERVERS),
  ratesServers: asServerListOr(DEFAULT_RATES_SERVERS),
  ratesServersV3: asServerListOr(DEFAULT_RATES_SERVERS_V3)
})

/** The Edge info and rates servers a plugin talks to. */
export type EdgeServers = ReturnType<typeof asEdgeServers>

const DEFAULT_EDGE_SERVERS: EdgeServers = {
  infoServers: DEFAULT_INFO_SERVERS,
  ratesServers: DEFAULT_RATES_SERVERS,
  ratesServersV3: DEFAULT_RATES_SERVERS_V3
}

/**
 * Reads the `infoServers`, `ratesServers` and `ratesServersV3` init options.
 * Each is optional, and a plugin with no options talks to Edge's production
 * servers. A `null` list counts as missing.
 *
 * A list that is empty or malformed (not an array, or holding anything but
 * http or https addresses) is also the production default, and `log` warns
 * naming the key and what is wrong with it: the options exist for test
 * builds, and a mistake in one must never stop a release build's swaps.
 */
export function edgeServersOf(initOptions: unknown, log: EdgeLog): EdgeServers {
  const servers = asMaybe(asEdgeServers, DEFAULT_EDGE_SERVERS)(initOptions)
  if (typeof initOptions === 'object' && initOptions != null) {
    const raw: { [key: string]: unknown } = { ...initOptions }
    for (const key of Object.keys(DEFAULT_EDGE_SERVERS)) {
      if (raw[key] == null) continue
      try {
        asServerList(raw[key])
      } catch (error: unknown) {
        log.warn(
          `Ignoring a malformed ${key} init option (${String(
            error
          )}): using Edge's servers`
        )
      }
    }
  }
  return servers
}

/** An exchange-info answer and when it arrived. */
export interface CachedInfo<T> {
  info: T | undefined
  lastUpdate: number
}

/**
 * A module's exchange-info cache: the entry for one info server list and app
 * id. The app id is in the key because the info server answers per app id
 * (`v1/exchangeInfo/<appId>`).
 */
export type InfoCache<T> = (
  servers: readonly string[],
  appId: string
) => CachedInfo<T>

/**
 * Makes a module's exchange-info cache. Instances with different
 * `infoServers` lists never share an answer, and instances with the same list
 * and app id share one entry for its refresh window.
 */
export const makeInfoCache = <T>(): InfoCache<T> => {
  const entries = new Map<string, CachedInfo<T>>()
  return (servers, appId) => {
    const key = JSON.stringify([servers, appId])
    let entry = entries.get(key)
    if (entry == null) {
      entry = { info: undefined, lastUpdate: 0 }
      entries.set(key, entry)
    }
    return entry
  }
}
