import { assert } from 'chai'
import { EdgeSpendInfo } from 'edge-core-js/types'
import { ethers } from 'ethers'

import UNISWAP_V2_ERC20_ABI from '../src/swap/defi/abi/UNISWAP_V2_ERC20_ABI'

/** The contract call a spend carries as its only memo, as `abi` reads it. */
export const decodeMemo = (
  abi: any,
  spendInfo: EdgeSpendInfo
): { name: string; args: any } => {
  const [memo, ...others] = spendInfo.memos ?? []
  assert.equal(memo.type, 'hex')
  assert.deepEqual(others, [])
  const { name, args } = new ethers.utils.Interface(abi).parseTransaction({
    data: `0x${memo.value}`
  })
  return { name, args }
}

/** Fails unless the spend approves `spender` for exactly `amount`. */
export const assertApproval = (
  spendInfo: EdgeSpendInfo,
  tokenAddress: string,
  spender: string,
  amount: string
): void => {
  const [
    { nativeAmount, publicAddress = '' },
    ...others
  ] = spendInfo.spendTargets
  assert.deepEqual(others, [])
  assert.equal(nativeAmount, '0')
  assert.equal(
    ethers.utils.getAddress(publicAddress),
    ethers.utils.getAddress(tokenAddress)
  )
  const { name, args } = decodeMemo(UNISWAP_V2_ERC20_ABI, spendInfo)
  assert.equal(name, 'approve')
  assert.deepEqual(args.map(String), [ethers.utils.getAddress(spender), amount])
}
