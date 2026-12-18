import { expect } from 'chai'
import { describe, it } from 'mocha'

import { processMayaTx, processThorchainTx } from '../src/partners/thorchain'
import { PluginParams, ScopedLog } from '../src/types'

const log: ScopedLog = Object.assign(() => undefined, {
  warn: () => undefined,
  error: () => undefined
})

const params: PluginParams = {
  apiKeys: { affiliateAddress: 'ej' },
  settings: {},
  log
}

interface Coin {
  amount: string
  asset: string
}

const makeAction = (inCoin: Coin, outCoin: Coin, pools: string[]): unknown => ({
  date: '1793978704917329759',
  in: [
    {
      address: 'maya1kp68vjldscfw5ke6gktyaufkvq8gzh2ky76sjr',
      coins: [inCoin],
      txID: '82B3E5BE5ED49C85532BBC795AFC0E77634CD138521ABA33F072072687BD3CE5'
    }
  ],
  metadata: { swap: { affiliateAddress: 'ej' } },
  out: [
    {
      address: 'maya1kp68vjldscfw5ke6gktyaufkvq8gzh2ky76sjr',
      affiliate: true,
      coins: [{ amount: '3364442911963', asset: 'MAYA.CACAO' }],
      txID: ''
    },
    {
      address: 'bc1q5fjap883afa42m2x0qjtmch7armddx3lk8xvdn',
      coins: [outCoin],
      txID: '9A73170E'
    }
  ],
  pools,
  status: 'success',
  type: 'swap'
})

// Maya order 82b3e5be..., the task's proof case: the app showed 44,755.14 CACAO
const proofAction = makeAction(
  { amount: '447551427703787', asset: 'MAYA.CACAO' },
  { amount: '7012515', asset: 'BTC.BTC' },
  ['BTC.BTC']
)

describe('processMayaTx amounts', () => {
  it('reads CACAO at 10 decimals', () => {
    const tx = processMayaTx(proofAction, params)
    expect(tx?.depositCurrency).equals('CACAO')
    expect(tx?.depositAmount).closeTo(44755.1427703787, 1e-9)
  })

  it('keeps 8 decimals for a non-Maya asset', () => {
    const tx = processMayaTx(proofAction, params)
    expect(tx?.payoutCurrency).equals('BTC')
    expect(tx?.payoutAmount).equals(0.07012515)
  })

  it('sums streaming fragments at each fragment unit', () => {
    const fragment = makeAction(
      { amount: '200000000000', asset: 'MAYA.CACAO' },
      { amount: '7012515', asset: 'BTC.BTC' },
      ['BTC.BTC']
    )
    const tx = processMayaTx([fragment, fragment], params)
    expect(tx?.depositAmount).equals(40)
  })

  it('reads MAYA at 4 decimals', () => {
    const action = makeAction(
      { amount: '13011', asset: 'BTC.BTC' },
      { amount: '23664', asset: 'MAYA.MAYA' },
      ['BTC.BTC', 'MAYA.MAYA']
    )
    const tx = processMayaTx(action, params)
    expect(tx?.depositAmount).equals(0.00013011)
    expect(tx?.payoutCurrency).equals('MAYA')
    expect(tx?.payoutAmount).equals(2.3664)
  })
})

describe('processThorchainTx amounts', () => {
  it('reads RUNE at 8 decimals', () => {
    const action = makeAction(
      { amount: '150000000', asset: 'THOR.RUNE' },
      { amount: '7012515', asset: 'BTC.BTC' },
      ['BTC.BTC']
    )
    const tx = processThorchainTx(action, params)
    expect(tx?.depositCurrency).equals('RUNE')
    expect(tx?.depositAmount).equals(1.5)
  })
})
