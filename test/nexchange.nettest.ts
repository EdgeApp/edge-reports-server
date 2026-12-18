// Live contract test: n.exchange /api/v2/currency/ and the audit orders query.
//
// Env: NEXCHANGE_API_KEY. The keyed cases skip with a printed reason when it
// is unset; the keyless case always runs.
//
// Pins the odd-input catalog entry "n.exchange /api/v2/currency/: 401 without
// x-api-key".
//
// Run: NEXCHANGE_API_KEY=... npm run nettest -- --grep "n.exchange"

import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  fetchNexchangeCurrencyMap,
  queryNexchange
} from '../src/partners/nexchange'
import { PluginParams, ScopedLog } from '../src/types'

const apiKey = process.env.NEXCHANGE_API_KEY

const log: ScopedLog = Object.assign(() => undefined, {
  warn: () => undefined,
  error: () => undefined
})

describe('n.exchange currency catalog (live)', () => {
  it('rejects the catalog request without an api key', async () => {
    let error: unknown
    try {
      await fetchNexchangeCurrencyMap('')
    } catch (e) {
      error = e
    }
    expect(String(error)).to.match(/^Error: HTTP 401: /)
  })

  it('loads the catalog with the api key', async function() {
    if (apiKey == null) {
      console.log('    skipped: NEXCHANGE_API_KEY is not set')
      this.skip()
    }
    const map = await fetchNexchangeCurrencyMap(apiKey)

    expect(Object.keys(map).length).to.be.greaterThan(50)
    expect(map.BTC).to.not.equal(undefined)
  })

  it('reports no error for a recent orders query', async function() {
    this.timeout(120000)
    if (apiKey == null) {
      console.log('    skipped: NEXCHANGE_API_KEY is not set')
      this.skip()
    }
    const since = new Date(Date.now() - 3 * 86400000).toISOString()
    const params: PluginParams = {
      apiKeys: { apiKey },
      settings: { latestIsoDate: since },
      log
    }
    const result = await queryNexchange(params)

    expect(result.error).to.equal(undefined)
  })
})
