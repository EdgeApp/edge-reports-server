import { expect } from 'chai'
import { describe, it } from 'mocha'

import { FetchSwapterPage, querySwapter } from '../src/partners/swapter'
import { PluginParams, ScopedLog } from '../src/types'

const log: ScopedLog = Object.assign(() => undefined, {
  warn: () => undefined,
  error: () => undefined
})

const DEC_1 = Date.parse('2026-12-01T00:00:00.000Z')

// Newest first, one minute apart, like the live tool-history endpoint
const orders = Array.from({ length: 450 }, (_, i) => ({
  info: { uid: `o${i}`, status: 'Success', equivalent: 100 },
  deposit: { coin: 'btc', amount: 1, address: 'in' },
  withdraw: { coin: 'xlm', amount: 2, address: 'out' },
  time: { create: DEC_1 - i * 60000 }
}))

// `total` is a page count at the requested size, as the live API reports it
const fetchPage: FetchSwapterPage = async (apiKey, request) => {
  const start = (request.page - 1) * request.items
  return {
    page: request.page,
    total: Math.ceil(orders.length / request.items),
    data: orders.slice(start, start + request.items)
  }
}

describe('querySwapter paging', function() {
  it('reads every page when total is a page count', async function() {
    const params: PluginParams = {
      apiKeys: { apiKey: 'key' },
      settings: {},
      log
    }
    const result = await querySwapter(params, fetchPage)

    expect(result.transactions).to.have.length(450)
    expect(result.transactions[449].orderId).to.equal('o449')
    expect(result.settings.latestIsoDate).to.equal('2026-12-01T00:00:00.000Z')
    expect(result.error).to.equal(undefined)
  })

  it('fails and holds progress at the page cap', async function() {
    const latestIsoDate = '2026-11-30T00:00:00.000Z'
    const result = await querySwapter(
      { apiKeys: { apiKey: 'key' }, settings: { latestIsoDate }, log },
      async (apiKey, request) => ({
        page: request.page,
        total: 100000,
        data: orders.slice(0, 1)
      })
    )

    expect(result.error).to.include('more than 200 pages')
    expect(result.settings.latestIsoDate).to.equal(latestIsoDate)
  })
})
