import { expect } from 'chai'
import { describe, it } from 'mocha'

import { processMayaTx, processThorchainTx } from '../src/partners/thorchain'
import { PluginParams, ScopedLog } from '../src/types'
import { mayaPayoutActions, proofActions } from './mayaMidgardFixtures'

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

describe('Midgard asset token ids', () => {
  const swapTo = (
    process: typeof processMayaTx,
    outAsset: string
  ): ReturnType<typeof processMayaTx> =>
    process(
      makeAction(
        { amount: '13011', asset: 'BTC.BTC' },
        { amount: '23664', asset: outAsset },
        ['BTC.BTC', outAsset]
      ),
      params
    )

  it('maps MAYA.MAYA to the maya token', () => {
    const tx = swapTo(processMayaTx, 'MAYA.MAYA')
    expect(tx?.payoutChainPluginId).equals('mayachain')
    expect(tx?.payoutTokenId).equals('maya')
  })

  it('maps THOR.TCY to the tcy token', () => {
    const tx = swapTo(processThorchainTx, 'THOR.TCY')
    expect(tx?.payoutChainPluginId).equals('thorchainrune')
    expect(tx?.payoutTokenId).equals('tcy')
  })

  it('keeps gas assets native', () => {
    expect(swapTo(processMayaTx, 'MAYA.CACAO')?.payoutTokenId).equals(null)
    expect(swapTo(processThorchainTx, 'THOR.RUNE')?.payoutTokenId).equals(null)
    expect(swapTo(processThorchainTx, 'GAIA.ATOM')?.payoutTokenId).equals(null)
    expect(swapTo(processThorchainTx, 'ARB.ETH')?.payoutTokenId).equals(null)
    expect(swapTo(processThorchainTx, 'BTC.BTC')?.depositTokenId).equals(null)
  })

  it('leaves an unknown contract-less asset unresolved', () => {
    const usk = swapTo(processMayaTx, 'KUJI.USK')
    expect(usk?.payoutChainPluginId).equals('kujira')
    expect(usk?.payoutTokenId).equals(undefined)
    expect(swapTo(processThorchainTx, 'THOR.RUJI')?.payoutTokenId).equals(
      undefined
    )
  })

  it('still reads contract tokens from the asset string', () => {
    const tx = swapTo(
      processThorchainTx,
      'ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7'
    )
    expect(tx?.payoutTokenId).equals('dac17f958d2ee523a2206206994597c13d831ec7')
  })
})

describe('processMayaTx on captured Midgard replies', () => {
  it('reads the proof order at 44,755.14 CACAO', () => {
    const tx = processMayaTx(proofActions, params)
    expect(tx?.depositAmount).to.equal(44755.1427703787)
    expect(tx?.payoutAmount).to.equal(0.07012515)
  })

  it('reads a MAYA payout at 4 decimals with the maya token id', () => {
    const tx = processMayaTx(mayaPayoutActions, params)
    expect(tx?.payoutAmount).to.equal(2.3664)
    expect(tx?.payoutTokenId).to.equal('maya')
  })
})
