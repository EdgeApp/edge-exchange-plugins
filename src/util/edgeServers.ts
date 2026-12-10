import { asArray, asMaybe, asObject, asString, asUnknown } from 'cleaners'

/** Edge's production info servers. */
export const DEFAULT_INFO_SERVERS = [
  'https://info1.edge.app',
  'https://info2.edge.app'
]

/** Edge's production rates servers for the v1 and v2 APIs. */
export const DEFAULT_RATES_SERVERS = [
  'https://rates1.edge.app',
  'https://rates2.edge.app'
]

/** Edge's production rates servers for the v3 API. */
export const DEFAULT_RATES_SERVERS_V3 = [
  'https://rates3.edge.app',
  'https://rates4.edge.app'
]

/** The Edge info and rates servers a plugin talks to. */
export interface EdgeServers {
  infoServers: string[]
  ratesServers: string[]
  ratesServersV3: string[]
}

const asEdgeServerOptions = asObject({
  infoServers: asUnknown,
  ratesServers: asUnknown,
  ratesServersV3: asUnknown
})

/** A non-empty list of strings, or undefined for anything else. */
const asServerList = (raw: unknown): string[] | undefined => {
  const list = asMaybe(asArray(asString))(raw)
  return list != null && list.length > 0 ? list : undefined
}

/**
 * Reads the `infoServers`, `ratesServers` and `ratesServersV3` init options.
 * Each is optional. A missing, empty or malformed list is the production
 * default, so a plugin with no options talks to the servers it always has.
 */
export function edgeServersOf(initOptions: unknown): EdgeServers {
  const options = asMaybe(asEdgeServerOptions)(initOptions)
  return {
    infoServers: asServerList(options?.infoServers) ?? DEFAULT_INFO_SERVERS,
    ratesServers: asServerList(options?.ratesServers) ?? DEFAULT_RATES_SERVERS,
    ratesServersV3:
      asServerList(options?.ratesServersV3) ?? DEFAULT_RATES_SERVERS_V3
  }
}
