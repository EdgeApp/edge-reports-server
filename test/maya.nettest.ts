// Live contract test: Maya Midgard /v2/actions (public, no API key needed).
//
// Pins the odd-input catalog entry "Maya Midgard: CACAO and MAYA amounts in
// their own units": Midgard reports MAYA.CACAO in 1e10 units and MAYA.MAYA in
// 1e4, while every other asset uses 1e8.
//
// Run: npm run nettest -- --grep "Maya Midgard"

import { expect } from 'chai'
import { asArray, asObject, asOptional, asString, asUnknown } from 'cleaners'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { processMayaTx } from '../src/partners/thorchain'
import { PluginParams, ScopedLog } from '../src/types'

const MIDGARD_URL = 'https://midgard.mayachain.info/v2/actions'

// Order 82b3e5be: the app showed 44,755.14 CACAO for this swap
const PROOF_TXID =
  '82B3E5BE5ED49C85532BBC795AFC0E77634CD138521ABA33F072072687BD3CE5'
// Order f31de6e1: BTC to MAYA, paid out in MAYA.MAYA
const MAYA_PAYOUT_TXID =
  'F31DE6E1562AAA4B6BEAC84577B320282CD574214DFB209EB38EEDF8B74E2BD4'

const asActionsReply = asObject({ actions: asArray(asUnknown) })
const asAffiliate = asObject({
  metadata: asObject({
    swap: asOptional(asObject({ affiliateAddress: asOptional(asString) }))
  })
})

const log: ScopedLog = Object.assign(() => undefined, {
  warn: () => undefined,
  error: () => undefined
})

const fetchActions = async (txid: string): Promise<unknown[]> => {
  const url = `${MIDGARD_URL}?txid=${txid}`
  const response = await fetch(url)
  expect(response.ok, `GET ${url} -> ${response.status}`).to.equal(true)
  const { actions } = asActionsReply(await response.json())
  expect(actions).to.have.length.greaterThan(0)
  return actions
}

// The order's own thorname, read from the reply, so the parser's affiliate
// check passes without a configured key.
const paramsFor = (actions: unknown[]): PluginParams => {
  const affiliateAddress = asAffiliate(actions[0]).metadata.swap
    ?.affiliateAddress
  expect(affiliateAddress, 'swap.affiliateAddress').to.be.a('string')
  return { apiKeys: { affiliateAddress }, settings: {}, log }
}

describe('Maya Midgard amounts (live)', () => {
  it('reads a CACAO deposit at 10 decimals', async () => {
    const actions = await fetchActions(PROOF_TXID)
    const tx = processMayaTx(actions, paramsFor(actions))

    expect(tx?.depositCurrency).to.equal('CACAO')
    expect(tx?.depositAmount).to.equal(44755.1427703787)
    expect(tx?.depositTokenId).to.equal(null)
    expect(tx?.payoutCurrency).to.equal('BTC')
    expect(tx?.payoutAmount).to.equal(0.07012515)
  })

  it('reads a MAYA payout at 4 decimals with the maya token id', async () => {
    const actions = await fetchActions(MAYA_PAYOUT_TXID)
    const tx = processMayaTx(actions, paramsFor(actions))

    expect(tx?.payoutCurrency).to.equal('MAYA')
    expect(tx?.payoutAmount).to.equal(2.3664)
    expect(tx?.payoutTokenId).to.equal('maya')
    expect(tx?.depositAmount).to.equal(0.00013011)
  })
})
