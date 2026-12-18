// Live contract test: Godex affiliate history and /coins.
//
// Env: GODEX_API_KEY, the affiliate public key for the history endpoint. The
// history cases skip with a printed reason when it is unset. /coins is public.
//
// Pins the odd-input catalog entries "Godex affiliate history: created_at
// sent as an ISO string" and "Godex /coins: PYUSD on Ethereum missing".
//
// Run: GODEX_API_KEY=... npm run nettest -- --grep "Godex"

import { expect } from 'chai'
import { asArray, asObject, asOptional, asString, asUnknown } from 'cleaners'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import {
  parseGodexDate,
  processGodexTx,
  queryGodex
} from '../src/partners/godex'
import { PluginParams, ScopedLog } from '../src/types'

const HISTORY_URL = 'https://api.nrnb.io/api/v1/affiliate/history'
const COINS_URL = 'https://api.godex.io/api/v1/coins'
const PYUSD_ETHEREUM_CONTRACT = '0x6c3ea9036406852006290770bedfcaba0e23a0e8'

const apiKey = process.env.GODEX_API_KEY

const asHistoryPage = asArray(asObject({ created_at: asUnknown }))
const asCoins = asArray(
  asObject({
    code: asString,
    networks: asArray(
      asObject({ code: asString, contract_address: asOptional(asString) })
    )
  })
)

const makeParams = (
  key: string,
  latestIsoDate: string
): PluginParams & { warnings: string[] } => {
  const warnings: string[] = []
  const log: ScopedLog = Object.assign(() => undefined, {
    warn: (message: string) => {
      warnings.push(message)
    },
    error: () => undefined
  })
  return {
    apiKeys: { apiKey: key },
    settings: { latestIsoDate },
    log,
    warnings
  }
}

describe('Godex affiliate history (live)', () => {
  it('sends created_at as a date string the parser reads', async function() {
    if (apiKey == null) {
      console.log('    skipped: GODEX_API_KEY is not set')
      this.skip()
    }
    const url = `${HISTORY_URL}?limit=20&offset=0`
    const response = await fetch(url, { headers: { 'public-key': apiKey } })
    expect(response.ok, `GET ${url} -> ${response.status}`).to.equal(true)
    const page = asHistoryPage(await response.json())
    expect(page).to.have.length.greaterThan(0)

    for (const order of page) {
      const createdAt = String(order.created_at)
      const { isoDate } = parseGodexDate(createdAt)
      expect(isoDate > '2024', `created_at '${createdAt}'`).to.equal(true)
    }
  })

  it('stores recent orders at their real date and advances progress', async function() {
    this.timeout(120000)
    if (apiKey == null) {
      console.log('    skipped: GODEX_API_KEY is not set')
      this.skip()
    }
    const since = new Date(Date.now() - 14 * 86400000).toISOString()
    const params = makeParams(apiKey, since)
    const result = await queryGodex(params)

    expect(result.error).to.equal(undefined)
    for (const tx of result.transactions) {
      expect(tx.isoDate > '2024', `${tx.orderId} ${tx.isoDate}`).to.equal(true)
    }
    if (result.transactions.length > 0) {
      expect(result.settings.latestIsoDate > since).to.equal(true)
    }
  })
})

describe('Godex /coins PYUSD (live)', () => {
  it('resolves PYUSD on Ethereum to its ERC-20 contract', async () => {
    const response = await fetch(COINS_URL)
    expect(response.ok, `GET ${COINS_URL} -> ${response.status}`).to.equal(true)
    const coins = asCoins(await response.json())

    // When Godex lists it, its contract must match the fallback entry
    const listed = coins
      .find(coin => coin.code === 'PYUSD')
      ?.networks.find(network => network.code === 'ETH')
    if (listed != null) {
      expect(listed.contract_address?.toLowerCase()).to.equal(
        PYUSD_ETHEREUM_CONTRACT
      )
    }

    const params = makeParams('unused', '2026-10-01T00:00:00.000Z')
    const tx = await processGodexTx(
      {
        status: 'success',
        transaction_id: 'nettest-pyusd',
        hash_in: '',
        deposit: 'bc1qdeposit',
        coin_from: 'BTC',
        deposit_amount: '0.00964900',
        withdrawal: '0xwithdrawal',
        coin_to: 'PYUSD',
        withdrawal_amount: '800.039',
        created_at: '2026-10-21T15:48:04',
        network_from_code: 'BTC',
        network_to_code: 'ETH'
      },
      params
    )

    expect(tx.payoutChainPluginId).to.equal('ethereum')
    expect(tx.payoutTokenId).to.equal(PYUSD_ETHEREUM_CONTRACT.slice(2))
    expect(params.warnings).to.deep.equal([])
  })
})
