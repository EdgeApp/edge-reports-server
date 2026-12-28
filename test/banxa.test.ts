import { expect } from 'chai'
import { createHmac } from 'crypto'
import { createServer, Server } from 'http'
import { after, before, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'
import { RequestInit, Response } from 'node-fetch'

import { config } from '../src/config'
import { BanxaIo, queryBanxa } from '../src/partners/banxa'
import { PluginParams, ScopedLog, StandardTx } from '../src/types'

const DAY = 1000 * 60 * 60 * 24

const daysAgo = (days: number): string =>
  new Date(Date.now() - days * DAY).toISOString()

const makeParams = (
  latestIsoDate: string
): PluginParams & { errors: string[]; warnings: string[] } => {
  const errors: string[] = []
  const warnings: string[] = []
  const log: ScopedLog = Object.assign(() => undefined, {
    warn: (message: string) => {
      warnings.push(message)
    },
    error: (message: string) => {
      errors.push(message)
    }
  })
  return {
    apiKeys: {
      apiKey: 'key',
      apiKeyV2: 'keyV2',
      hmacUser: 'banxaTest',
      partnerId: 'edge',
      partnerUrl: 'https://banxa.test'
    },
    settings: { latestIsoDate },
    log,
    errors,
    warnings
  }
}

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200 })

const ordersResponse = (orders: unknown[] = []): Response =>
  jsonResponse({ data: { orders } })

const makeOrder = (overrides: { [key: string]: unknown } = {}): unknown => ({
  id: 'order1',
  status: 'complete',
  created_at: '01-Oct-2026 10:00:00',
  country: 'US',
  fiat_amount: 100,
  fiat_code: 'USD',
  coin_amount: 0.001,
  coin_code: 'BTC',
  order_type: 'CRYPTO-BUY',
  payment_type: 'Primer Credit Card',
  wallet_address: 'bc1qexample',
  blockchain: { code: 'BTC', description: 'Bitcoin' },
  ...overrides
})

const coinCatalog = [{ id: 'BTC', blockchains: [{ id: 'BTC' }] }]

const sign = (data: string): string =>
  createHmac('sha256', 'info server secret')
    .update(data)
    .digest('hex')

/** Signs the way the info server's `createHmac` route does. */
const signResponse = (init?: RequestInit): Response =>
  jsonResponse({ signature: sign(JSON.parse(String(init?.body)).data) })

interface RecordedRequest {
  url: string
  init?: RequestInit
}

interface TestIo extends BanxaIo {
  orderRequests: RecordedRequest[]
  orderUrls: string[]
  signRequests: RecordedRequest[]
  snoozes: number[]
}

/**
 * Answers the orders endpoint from `respondToOrders`, called with the zero-based
 * request count, the coin catalog from `respondToCatalog`, and the info server
 * from `respondToSign`. Snoozes return at once and are recorded rather than
 * slept.
 */
const makeIo = (
  respondToOrders: (requestIndex: number) => Response,
  respondToCatalog: (requestIndex: number) => Response = () =>
    jsonResponse(coinCatalog),
  respondToSign: (requestIndex: number, init?: RequestInit) => Response = (
    _requestIndex,
    init
  ) => signResponse(init)
): TestIo => {
  const orderRequests: RecordedRequest[] = []
  const signRequests: RecordedRequest[] = []
  const orderUrls: string[] = []
  const snoozes: number[] = []
  let catalogRequests = 0
  return {
    orderRequests,
    orderUrls,
    signRequests,
    snoozes,
    fetch: async (request, init) => {
      const url = String(request)
      if (url.includes('/v2/crypto/')) {
        return respondToCatalog(catalogRequests++)
      }
      if (url.includes('/v1/createHmac/')) {
        signRequests.push({ url, init })
        return respondToSign(signRequests.length - 1, init)
      }
      orderRequests.push({ url, init })
      orderUrls.push(url)
      return respondToOrders(orderUrls.length - 1)
    },
    snooze: async ms => {
      snoozes.push(ms)
    }
  }
}

describe('queryBanxa', () => {
  // Stays first: the plugin caches the catalog for later tests once it loads
  it('retries a transient coin catalog response', async () => {
    const io = makeIo(
      () => ordersResponse([makeOrder()]),
      requestIndex =>
        requestIndex === 0
          ? new Response('unavailable', { status: 503 })
          : jsonResponse(coinCatalog)
    )
    const result = await queryBanxa(makeParams(daysAgo(1)), io)

    expect(result.transactions.length).to.be.greaterThan(0)
    expect(io.snoozes).to.deep.equal([2000])
  })

  it('turns a complete order into a transaction', async () => {
    const io = makeIo(() => ordersResponse([makeOrder()]))
    const result = await queryBanxa(makeParams(daysAgo(1)), io)

    expect(result.transactions.length).to.be.greaterThan(0)
    const [tx] = result.transactions
    expect(tx.orderId).to.equal('order1')
    expect(tx.direction).to.equal('buy')
    expect(tx.paymentType).to.equal('credit')
    expect(tx.payoutChainPluginId).to.equal('bitcoin')
  })

  it('leaves latestIsoDate unchanged when the first window fails', async () => {
    const latestIsoDate = daysAgo(30)
    const io = makeIo(() => new Response('unauthorized', { status: 401 }))
    const result = await queryBanxa(makeParams(latestIsoDate), io)

    expect(result.settings.latestIsoDate).to.equal(latestIsoDate)
    expect(result.error).to.include('401 - unauthorized')
  })

  it('does not move latestIsoDate back when it is in the future', async () => {
    const latestIsoDate = new Date(Date.now() + 30 * DAY).toISOString()
    const io = makeIo(() => ordersResponse())
    const result = await queryBanxa(makeParams(latestIsoDate), io)

    expect(io.orderUrls).to.have.length(0)
    expect(result.settings.latestIsoDate).to.equal(latestIsoDate)
  })

  it('keeps earlier windows when a later window fails', async () => {
    const latestIsoDate = daysAgo(30)
    // The first window only re-reads the rollback, the second and third advance
    const io = makeIo(requestIndex =>
      requestIndex < 3
        ? ordersResponse([makeOrder({ id: `order${requestIndex}` })])
        : new Response('unauthorized', { status: 401 })
    )
    const result = await queryBanxa(makeParams(latestIsoDate), io)

    const expected = new Date(
      new Date(latestIsoDate).getTime() + 14 * DAY
    ).toISOString()
    expect(result.settings.latestIsoDate).to.equal(expected)
    expect(result.error).to.include('401 - unauthorized')
    expect(result.transactions.map(tx => tx.orderId)).to.deep.equal([
      'order0',
      'order1',
      'order2'
    ])
  })

  it('retries a 429 with backoff and then succeeds', async () => {
    const io = makeIo(requestIndex =>
      requestIndex === 0
        ? new Response('rate limited', { status: 429 })
        : ordersResponse([makeOrder()])
    )
    const params = makeParams(daysAgo(1))
    const result = await queryBanxa(params, io)

    expect(io.snoozes).to.deep.equal([2000])
    expect(io.orderUrls[0]).to.equal(io.orderUrls[1])
    expect(result.transactions.length).to.be.greaterThan(0)
    expect(params.errors).to.deep.equal([])
    expect(params.warnings).to.have.length(1)
  })

  it('gives up on a persistent 5xx after the retry limit', async () => {
    const latestIsoDate = daysAgo(1)
    const io = makeIo(() => new Response('down', { status: 500 }))
    const params = makeParams(latestIsoDate)
    const result = await queryBanxa(params, io)

    expect(io.orderUrls).to.have.length(5)
    expect(io.snoozes).to.deep.equal([2000, 4000, 6000, 8000])
    expect(result.settings.latestIsoDate).to.equal(latestIsoDate)
    expect(params.errors[0]).to.include('500 - down')
  })

  for (const status of [401, 403]) {
    it(`fails on a ${status} without retrying`, async () => {
      const io = makeIo(() => new Response('denied', { status }))
      const params = makeParams(daysAgo(1))
      await queryBanxa(params, io)

      expect(io.orderUrls).to.have.length(1)
      expect(io.snoozes).to.deep.equal([])
      expect(params.errors[0]).to.include(`${status} - denied`)
    })
  }

  it('authorizes each orders request with an info server signature', async () => {
    const io = makeIo(() => ordersResponse())
    await queryBanxa(makeParams(daysAgo(1)), io)

    expect(io.orderRequests.length).to.be.greaterThan(1)
    expect(io.signRequests).to.have.length(io.orderRequests.length)
    io.orderRequests.forEach(({ url, init }, i) => {
      const signRequest = io.signRequests[i]
      expect(signRequest.url).to.equal(
        `${config.infoServerAddress}/v1/createHmac/banxaTest`
      )
      expect(signRequest.init?.method).to.equal('POST')

      const { data } = JSON.parse(String(signRequest.init?.body))
      const [method, path, nonce] = data.split('\n')
      expect(method).to.equal('GET')
      expect(`https://banxa.test${path}`).to.equal(url)
      expect(nonce).to.match(/^\d{10}$/)
      expect(init?.headers).to.deep.include({
        Authorization: `Bearer key:${sign(data)}:${nonce}`
      })
    })
  })

  it('signs with the unattested banxa key by default', async () => {
    const params = makeParams(daysAgo(1))
    delete params.apiKeys.hmacUser
    const io = makeIo(() => ordersResponse())
    await queryBanxa(params, io)

    expect(io.signRequests[0].url).to.equal(
      `${config.infoServerAddress}/v1/createHmac/banxa`
    )
  })

  it('retries a transient info server failure', async () => {
    const io = makeIo(
      () => ordersResponse(),
      undefined,
      (requestIndex, init) =>
        requestIndex === 0
          ? new Response('unavailable', { status: 503 })
          : signResponse(init)
    )
    const result = await queryBanxa(makeParams(daysAgo(1)), io)

    expect(io.snoozes).to.deep.equal([2000])
    expect(io.signRequests).to.have.length(io.orderRequests.length + 1)
    expect(result.error).to.equal(undefined)
  })

  it('does not call Banxa when the info server refuses to sign', async () => {
    const latestIsoDate = daysAgo(1)
    const io = makeIo(
      () => ordersResponse(),
      undefined,
      () => new Response('Missing attestation token', { status: 403 })
    )
    const result = await queryBanxa(makeParams(latestIsoDate), io)

    expect(io.orderRequests).to.have.length(0)
    expect(io.signRequests).to.have.length(1)
    expect(result.settings.latestIsoDate).to.equal(latestIsoDate)
    expect(result.error).to.include(
      'Failed to sign the Banxa request as banxaTest: 403 - Missing attestation token'
    )
  })

  it('keeps an order with an unmapped payment type', async () => {
    const io = makeIo(requestIndex =>
      requestIndex === 0
        ? ordersResponse([
            makeOrder({ id: 'unmapped', payment_type: 'Mystery Pay' }),
            makeOrder({ id: 'mapped' })
          ])
        : ordersResponse()
    )
    const before = new Date().toISOString()
    const params = makeParams(daysAgo(1))
    const result = await queryBanxa(params, io)

    expect(result.transactions.map(tx => tx.paymentType)).to.deep.equal([
      null,
      'credit'
    ])
    expect(result.transactions[0].orderId).to.equal('unmapped')
    expect(result.error).to.equal(undefined)
    expect(result.settings.latestIsoDate >= before).to.equal(true)
    expect(params.warnings).to.deep.equal([
      'Unknown payment method: Mystery Pay for unmapped'
    ])
  })

  it('keeps an order with an unknown coin and finishes the run', async () => {
    const io = makeIo(requestIndex =>
      requestIndex === 0
        ? ordersResponse([
            makeOrder({
              id: 'unknown',
              coin_code: 'NOPE',
              blockchain: { code: 'NOPE', description: 'Nope' }
            }),
            makeOrder({ id: 'known' })
          ])
        : ordersResponse()
    )
    const before = new Date().toISOString()
    const params = makeParams(daysAgo(1))
    const result = await queryBanxa(params, io)

    const [unknown, known] = result.transactions
    expect(unknown.orderId).to.equal('unknown')
    expect(unknown.payoutChainPluginId).to.equal(undefined)
    expect(unknown.payoutTokenId).to.equal(undefined)
    expect(known.payoutChainPluginId).to.equal('bitcoin')
    expect(result.error).to.equal(undefined)
    expect(result.settings.latestIsoDate >= before).to.equal(true)
    expect(params.warnings).to.deep.equal([
      'Unknown Banxa coin/blockchain: NOPE on NOPE for unknown'
    ])
  })

  const queryOneOrder = async (overrides: {
    [key: string]: unknown
  }): Promise<StandardTx> => {
    const io = makeIo(() => ordersResponse([makeOrder(overrides)]))
    const result = await queryBanxa(makeParams(daysAgo(1)), io)
    return result.transactions[0]
  }

  it('sets payoutTxid from tx_hash on a complete buy', async () => {
    const tx = await queryOneOrder({ tx_hash: 'hash1' })

    expect(tx.payoutTxid).to.equal('hash1')
    expect(tx.depositTxid).to.equal(undefined)
  })

  it('sets depositTxid from tx_hash on a sell', async () => {
    const tx = await queryOneOrder({
      order_type: 'CRYPTO-SELL',
      tx_hash: 'hash1'
    })

    expect(tx.depositTxid).to.equal('hash1')
    expect(tx.payoutTxid).to.equal(undefined)
  })

  it('accepts a null or missing tx_hash', async () => {
    for (const overrides of [{ tx_hash: null }, {}]) {
      const tx = await queryOneOrder(overrides)

      expect(tx.orderId).to.equal('order1')
      expect(tx.payoutTxid).to.equal(undefined)
    }
  })

  it('maps coins the catalog no longer lists', async () => {
    const cases = [
      { coin: 'TON', chain: 'TON', pluginId: 'ton', tokenId: null },
      { coin: 'FIL', chain: 'FIL', pluginId: 'filecoin', tokenId: null },
      { coin: 'XTZ', chain: 'XTZ', pluginId: 'tezos', tokenId: null },
      {
        coin: 'DAI',
        chain: 'ETH',
        pluginId: 'ethereum',
        tokenId: '6b175474e89094c44da98b954eedeac495271d0f'
      }
    ]
    for (const { coin, chain, pluginId, tokenId } of cases) {
      const tx = await queryOneOrder({
        coin_code: coin,
        blockchain: { code: chain, description: chain }
      })

      expect(tx.payoutChainPluginId).to.equal(pluginId)
      expect(tx.payoutTokenId).to.equal(tokenId)
    }
  })

  it('stops a long catch-up after 12 windows and saves where it got', async () => {
    const latestIsoDate = daysAgo(365)
    const io = makeIo(() => ordersResponse())
    const result = await queryBanxa(makeParams(latestIsoDate), io)

    // The first window re-reads the rollback, the other 11 advance
    const expected = new Date(
      new Date(latestIsoDate).getTime() + 11 * 7 * DAY
    ).toISOString()
    expect(io.orderUrls).to.have.length(12)
    expect(result.settings.latestIsoDate).to.equal(expected)
    expect(result.error).to.equal(undefined)
  })

  it('finishes at the current time when every window succeeds', async () => {
    const before = new Date().toISOString()
    const io = makeIo(() => ordersResponse())
    const result = await queryBanxa(makeParams(daysAgo(30)), io)

    expect(result.settings.latestIsoDate >= before).to.equal(true)
    expect(result.error).to.equal(undefined)
  })
})

describe('runPlugin with the Banxa plugin', () => {
  const realCouchDbFullpath = config.couchDbFullpath
  const realInfoServerAddress = config.infoServerAddress
  let runPlugin: typeof import('../src/queryEngine').runPlugin
  let server: Server
  let serverUrl: string

  // Stands in for Couch, Banxa and the info server, since runPlugin talks to them directly
  let progressDoc: { progressCache: { latestIsoDate: string } } | undefined
  let progressSaves: number
  let orderRequests: number
  let orderStatus: (requestIndex: number) => number

  before(async function() {
    this.timeout(60000)
    server = createServer((request, response) => {
      const send = (status: number, body: unknown): void => {
        response.writeHead(status, {
          Connection: 'close',
          'Content-Type': 'application/json'
        })
        response.end(JSON.stringify(body))
      }
      const url = request.url ?? ''
      if (url.startsWith('/v1/createHmac/')) {
        send(200, { signature: 'signature' })
      } else if (!url.startsWith('/reports_progresscache')) {
        const status = orderStatus(orderRequests++)
        send(status, status === 200 ? { data: { orders: [] } } : 'denied')
      } else if (request.method === 'GET') {
        if (progressDoc == null) send(404, { error: 'not_found' })
        else send(200, progressDoc)
      } else {
        let body = ''
        request.on('data', chunk => {
          body += String(chunk)
        })
        request.on('end', () => {
          progressDoc = JSON.parse(body)
          progressSaves++
          send(201, { ok: true, id: 'progress', rev: `${progressSaves}-rev` })
        })
      }
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const { port } = server.address() as AddressInfo
    serverUrl = `http://127.0.0.1:${port}`

    // The engine binds its database connection to this value when it loads
    config.couchDbFullpath = serverUrl
    config.infoServerAddress = serverUrl
    ;({ runPlugin } = await import('../src/queryEngine'))
  })

  after(done => {
    config.couchDbFullpath = realCouchDbFullpath
    config.infoServerAddress = realInfoServerAddress
    server.close(done)
  })

  beforeEach(() => {
    progressSaves = 0
    orderRequests = 0
  })

  const runBanxa = async (): Promise<string> =>
    await runPlugin({
      app: {
        _id: 'edge',
        _rev: '1-rev',
        appId: 'edge',
        appName: 'Edge',
        partnerIds: {
          banxa: {
            pluginId: 'banxa',
            revShareRate: undefined,
            apiKeys: {
              apiKey: 'key',
              apiKeyV2: 'keyV2',
              hmacUser: 'banxaTest',
              partnerId: 'edge',
              partnerUrl: serverUrl
            }
          }
        }
      },
      partnerId: 'banxa',
      pluginId: 'banxa'
    })

  const startProgressAt = (latestIsoDate: string): void => {
    progressDoc = { progressCache: { latestIsoDate } }
  }

  it('reports repeated 401s as failures and keeps progress', async () => {
    const latestIsoDate = daysAgo(30)
    startProgressAt(latestIsoDate)
    orderStatus = () => 401

    for (let run = 1; run <= 3; run++) {
      const status = await runBanxa()

      expect(status).to.include('banxa Error:')
      expect(status).to.include('401')
      expect(status).to.not.include('Successful')
      expect(progressDoc?.progressCache.latestIsoDate).to.equal(latestIsoDate)
    }
    expect(orderRequests).to.equal(3)
  })

  it('saves completed windows and then reports the failure', async () => {
    const latestIsoDate = daysAgo(30)
    startProgressAt(latestIsoDate)
    orderStatus = requestIndex => (requestIndex < 3 ? 200 : 401)

    const status = await runBanxa()

    expect(status).to.include('banxa Error:')
    expect(progressSaves).to.equal(1)
    expect(progressDoc?.progressCache.latestIsoDate).to.equal(
      new Date(new Date(latestIsoDate).getTime() + 14 * DAY).toISOString()
    )
  })

  it('reports success when every window completes', async () => {
    const latestIsoDate = daysAgo(30)
    startProgressAt(latestIsoDate)
    orderStatus = () => 200

    const status = await runBanxa()

    expect(status).to.include('Successful update')
    const savedDate = progressDoc?.progressCache.latestIsoDate ?? ''
    expect(savedDate > latestIsoDate).to.equal(true)
  })
})
