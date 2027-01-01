import { ethers } from 'ethers'

import { noteUnexpectedRequest } from './recordedReplies'

/** Answer of a route for a call the node reverts. */
export const RPC_REVERT = Symbol('revert')

/** Answer of a route for a node that is down. */
export const RPC_OFFLINE = Symbol('offline')

export interface SentRpc {
  method: string
  params: any[]
}

/** The result of an RPC request, or undefined if the test expects none. */
export type RpcRoute = (request: SentRpc) => unknown

/**
 * Answers every `JsonRpcProvider` from `route`. The Uniswap v2 plugins build
 * their own providers, and ethers does not go through `fetch`.
 *
 * Returns a function that puts the original back. A new provider asks for its
 * chain id two timers after it is built, even in a test that ends sooner, so
 * the function waits for those timers: the request would otherwise reach the
 * real node.
 */
export const replaceJsonRpc = (
  route: RpcRoute,
  sent: SentRpc[] = []
): (() => Promise<void>) => {
  const { prototype } = ethers.providers.JsonRpcProvider
  const original = prototype.send
  prototype.send = async (method, params) => {
    const request: SentRpc = { method, params }
    sent.push(request)
    let result: unknown
    try {
      result = route(request)
      if (result === undefined) throw new Error('the route has no reply')
    } catch (error: unknown) {
      throw noteUnexpectedRequest(`${method} ${JSON.stringify(params)}`, error)
    }
    if (result === RPC_REVERT) {
      // The shape of a node's answer, which ethers tells from an outage:
      throw Object.assign(new Error('execution reverted'), {
        code: 3,
        data: '0x'
      })
    }
    if (result === RPC_OFFLINE) throw new Error('could not detect network')
    return result
  }
  return async () => {
    for (let i = 0; i < 3; ++i) {
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    prototype.send = original
  }
}
