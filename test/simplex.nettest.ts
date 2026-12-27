// Live contract tests for the Simplex reporting API, all read-only.
//
// SIMPLEX_REPORTING_API_KEY: server-side reporting key. Simplex locks it to a
//   source IP. Cases that need it are skipped when it is not set.
// SIMPLEX_REPORTING_HOST: the host that key belongs to. Required with a key, so
//   that a production key never goes to the sandbox by default.
//
// Pins these odd-input categories: rejected key, and cursor paging.

import { expect } from 'chai'
import { asArray, asJSON, asObject, asString } from 'cleaners'
import { before, describe, it } from 'mocha'
import { Response } from 'node-fetch'

import { querySimplex, SimplexIo } from '../src/partners/simplex'
import { PluginParams, PluginResult, ScopedLog } from '../src/types'
import { retryFetch, snooze } from '../src/util'

const SANDBOX_HOST = 'https://sandbox.test-simplexcc.com'
const API_KEY = process.env.SIMPLEX_REPORTING_API_KEY ?? ''
const KEY_HOST = process.env.SIMPLEX_REPORTING_HOST ?? ''
const MAX_PAGES = 2

const log: ScopedLog = Object.assign(() => undefined, {
  warn: console.log,
  error: console.log
})

const asPage = asJSON(
  asObject({ data: asArray(asObject({ payment_id: asString })) })
)
type Page = ReturnType<typeof asPage>

interface LiveQuery {
  result: PluginResult
  pages: Page[]
  statuses: number[]
}

/** Runs the plugin against `host`, ending its walk after MAX_PAGES. */
const queryLive = async (host: string, apiKey: string): Promise<LiveQuery> => {
  const pages: Page[] = []
  const statuses: number[] = []
  const io: SimplexIo = {
    fetch: async (url, init) => {
      if (pages.length >= MAX_PAGES) return new Response('{"data":[]}')
      const { pathname, search } = new URL(String(url))
      const response = await retryFetch(`${host}${pathname}${search}`, init)
      statuses.push(response.status)
      const { status } = response
      const text = await response.text()
      if (response.ok) pages.push(asPage(text))
      return new Response(text, { status })
    },
    now: Date.now,
    snooze
  }
  const params: PluginParams = {
    apiKeys: { apiKey },
    settings: { lastTimestamp: Date.now() / 1000 },
    log
  }
  return { result: await querySimplex(params, io), pages, statuses }
}

describe('Simplex reporting API', () => {
  it('rejects an invalid key with a 401', async () => {
    const { result, statuses } = await queryLive(SANDBOX_HOST, 'invalid')

    expect(statuses).to.eql([401])
    expect(result.error).to.include('Invalid API key')
    expect(result.transactions).to.have.length(0)
  })
})

describe('Simplex reporting API with a key', () => {
  let live: LiveQuery

  before(async function() {
    if (API_KEY === '' || KEY_HOST === '') {
      console.log(
        'Skipped: set SIMPLEX_REPORTING_API_KEY and SIMPLEX_REPORTING_HOST'
      )
      return this.skip()
    }
    live = await queryLive(KEY_HOST, API_KEY)
  })

  it('converts every live payment', function() {
    // Covers a rejected request, a page we cannot read and a payment with a
    // status, method or currency the plugin does not know.
    expect(live.result.error).to.equal(undefined)
    const { transactions } = live.result
    if (transactions.length === 0) {
      console.log('Skipped: the account has no payments in the last 28 days')
      return this.skip()
    }

    for (const tx of transactions) {
      expect(tx.orderId).to.not.equal('')
      expect(tx.timestamp).to.be.above(Date.UTC(2020, 0) / 1000)
      expect(tx.timestamp).to.be.below(Date.now() / 1000)
    }
  })

  it('follows the cursor to different payments', function() {
    expect(live.result.error).to.equal(undefined)
    if (live.pages.length < 2) {
      console.log('Skipped: the account has only one page of payments')
      return this.skip()
    }

    const [firstIds, secondIds] = live.pages.map(page =>
      page.data.map(payment => payment.payment_id)
    )
    expect(secondIds.filter(id => firstIds.includes(id))).to.eql([])
  })
})
