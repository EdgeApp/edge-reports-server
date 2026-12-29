import { expect } from 'chai'
import { createServer, Server } from 'http'
import { after, before, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'
import { Response } from 'node-fetch'

import { IngestionMonitor, makeIngestionMonitor } from '../src/alerts'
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
      partnerId: 'edge',
      partnerUrl: 'https://banxa.test',
      secret: 'secret'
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

/**
 * Answers the orders endpoint from `respondToOrders`, called with the zero-based
 * request count, and the coin catalog from `respondToCatalog`. Snoozes return at
 * once and are recorded rather than slept.
 */
const makeIo = (
  respondToOrders: (requestIndex: number) => Response,
  respondToCatalog: (requestIndex: number) => Response = () =>
    jsonResponse(coinCatalog)
): BanxaIo & { orderUrls: string[]; snoozes: number[] } => {
  const orderUrls: string[] = []
  const snoozes: number[] = []
  let catalogRequests = 0
  return {
    orderUrls,
    snoozes,
    fetch: async request => {
      const url = String(request)
      if (url.includes('/v2/crypto/')) {
        return respondToCatalog(catalogRequests++)
      }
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
    expect(result.error).to.include('500 - down')
  })

  for (const status of [401, 403]) {
    it(`fails on a ${status} without retrying`, async () => {
      const io = makeIo(() => new Response('denied', { status }))
      const params = makeParams(daysAgo(1))
      const result = await queryBanxa(params, io)

      expect(io.orderUrls).to.have.length(1)
      expect(io.snoozes).to.deep.equal([])
      expect(result.error).to.include(`${status} - denied`)
    })
  }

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
  let runPlugin: typeof import('../src/queryEngine').runPlugin
  let runPluginDetailed: typeof import('../src/queryEngine').runPluginDetailed
  let runMonitoredQueryLoop: typeof import('../src/queryEngine').runMonitoredQueryLoop
  let server: Server
  let serverUrl: string

  // Stands in for both Couch and Banxa, since runPlugin talks to them directly
  let progressDoc: { progressCache: { latestIsoDate: string } } | undefined
  let malformedProgress: unknown
  let progressSaves: number
  let orderRequests: number
  let orderStatus: (requestIndex: number) => number
  let orderList: (requestIndex: number) => unknown[]
  let progressSaveStatus: number
  let existingDocs: { [id: string]: unknown }
  let storedDocs: Array<{ _id: string }>
  let bulkError: boolean
  let progressReadStatus: number
  let settingsStatus: number
  let appDocs: unknown[] | undefined
  let volumeStatus: number
  let heldVolumeReplies: Array<() => void> | undefined
  let settingsDoc: unknown
  let volumeQueries: Array<{
    url: string
    limit: number
    selector: unknown
  }>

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
      const readBody = <T>(onBody: (body: T) => void): void => {
        let body = ''
        request.on('data', chunk => {
          body += String(chunk)
        })
        request.on('end', () => onBody(JSON.parse(body)))
      }
      const url = request.url ?? ''
      if (url.startsWith('/reports_transactions/_all_docs')) {
        readBody(({ keys }: { keys: string[] }) => {
          const rows = keys.map(key =>
            existingDocs[key] == null
              ? { key, error: 'not_found' }
              : { id: key, key, value: {}, doc: existingDocs[key] }
          )
          send(200, { rows })
        })
      } else if (url.startsWith('/reports_transactions/_bulk_docs')) {
        readBody(({ docs }: { docs: Array<{ _id: string }> }) => {
          storedDocs.push(...docs)
          send(
            201,
            docs.map(doc =>
              bulkError
                ? { id: doc._id, error: 'conflict', reason: 'conflict' }
                : { ok: true, id: doc._id, rev: '1-rev' }
            )
          )
        })
      } else if (url.includes('/_partition/')) {
        readBody((query: { limit: number; selector: unknown }) => {
          const { limit, selector } = query
          volumeQueries.push({ url, limit, selector })
          if (volumeStatus !== 200) {
            send(volumeStatus, { error: 'unavailable' })
            return
          }
          const docs = Array.from({ length: query.limit }, (_, i) => ({
            _id: `edge_banxa:${i}`
          }))
          if (heldVolumeReplies == null) send(200, { docs })
          else heldVolumeReplies.push(() => send(200, { docs }))
        })
      } else if (url.startsWith('/reports_apps')) {
        if (appDocs == null) {
          send(500, { error: 'unavailable', reason: 'Couch is down' })
        } else {
          send(200, { docs: appDocs })
        }
      } else if (url.startsWith('/reports_settings')) {
        if (settingsStatus === 200) send(200, settingsDoc)
        else if (settingsStatus === 404) send(404, { error: 'not_found' })
        else send(settingsStatus, { error: 'unavailable' })
      } else if (!url.startsWith('/reports_progresscache')) {
        const requestIndex = orderRequests++
        const status = orderStatus(requestIndex)
        send(
          status,
          status === 200
            ? { data: { orders: orderList(requestIndex) } }
            : 'denied'
        )
      } else if (request.method === 'GET') {
        if (progressReadStatus !== 200) {
          send(progressReadStatus, { error: 'unavailable' })
        } else if (malformedProgress != null) send(200, malformedProgress)
        else if (progressDoc == null) send(404, { error: 'not_found' })
        else send(200, progressDoc)
      } else {
        let body = ''
        request.on('data', chunk => {
          body += String(chunk)
        })
        request.on('end', () => {
          if (progressSaveStatus !== 201) {
            send(progressSaveStatus, { error: 'unavailable' })
            return
          }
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
    ;({ runPlugin, runPluginDetailed, runMonitoredQueryLoop } = await import(
      '../src/queryEngine'
    ))
  })

  after(done => {
    config.couchDbFullpath = realCouchDbFullpath
    server.close(done)
  })

  beforeEach(() => {
    progressSaves = 0
    orderRequests = 0
    orderList = () => []
    progressSaveStatus = 201
    existingDocs = {}
    storedDocs = []
    bulkError = false
    progressReadStatus = 200
    malformedProgress = undefined
    settingsStatus = 404
    settingsDoc = undefined
    appDocs = undefined
    volumeStatus = 200
    heldVolumeReplies = undefined
    volumeQueries = []
  })

  const banxaParams = (): Parameters<typeof runPlugin>[0] => ({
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
            partnerId: 'edge',
            partnerUrl: serverUrl,
            secret: 'secret'
          }
        }
      }
    },
    partnerId: 'banxa',
    pluginId: 'banxa'
  })

  const runBanxa = async (): Promise<string> => await runPlugin(banxaParams())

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

  describe('runPluginDetailed', () => {
    it('reports a returned partner error as a failure', async () => {
      startProgressAt(daysAgo(30))
      orderStatus = () => 401

      const result = await runPluginDetailed(banxaParams())

      expect(result.skipped).to.equal(false)
      expect(result.error).to.include('401')
    })

    it('reports a thrown error as a failure', async () => {
      startProgressAt(daysAgo(1))
      orderStatus = () => 200
      progressSaveStatus = 500

      const result = await runPluginDetailed(banxaParams())

      expect(result.error).to.include('Error inserting progress')
      expect(result.status).to.include('banxa Error:')
    })

    it('reports success with no error', async () => {
      startProgressAt(daysAgo(1))
      orderStatus = () => 200

      const result = await runPluginDetailed(banxaParams())

      expect(result.error).to.equal(undefined)
      expect(result.skipped).to.equal(false)
      expect(result.newDocs).to.equal(0)
    })

    it('starts a partner that has no saved progress', async () => {
      progressDoc = undefined
      orderStatus = () => 200

      const result = await runPluginDetailed(banxaParams())

      expect(result.error).to.equal(undefined)
      expect(orderRequests).to.be.greaterThan(0)
      expect(progressSaves).to.equal(1)
    })

    it('reports a partner error beside a refused order', async () => {
      startProgressAt(daysAgo(30))
      orderStatus = requestIndex => (requestIndex === 0 ? 200 : 401)
      orderList = () => [makeOrder()]
      bulkError = true

      const result = await runPluginDetailed(banxaParams())

      expect(result.error).to.include('Couch refused 1 transaction')
      expect(result.error).to.include('401')
    })

    it('reports a missing plugin as skipped', async () => {
      const result = await runPluginDetailed({
        ...banxaParams(),
        pluginId: 'nonexistent'
      })

      expect(result.skipped).to.equal(true)
      expect(result.error).to.equal(undefined)
    })

    it('fails and holds progress when Couch refuses an order', async () => {
      startProgressAt(daysAgo(1))
      orderStatus = () => 200
      orderList = requestIndex => (requestIndex === 0 ? [makeOrder()] : [])
      bulkError = true

      const result = await runPluginDetailed(banxaParams())

      expect(storedDocs).to.have.length(1)
      expect(result.error).to.include('Couch refused 1 transaction')
      expect(result.newDocs).to.equal(0)
      expect(progressSaves).to.equal(0)
    })

    it('stores an order listed twice once', async () => {
      startProgressAt(daysAgo(1))
      orderStatus = () => 200
      orderList = requestIndex =>
        requestIndex === 0 ? [makeOrder(), makeOrder()] : []

      const result = await runPluginDetailed(banxaParams())

      expect(storedDocs).to.have.length(1)
      expect(result.newDocs).to.equal(1)
      expect(result.error).to.equal(undefined)
    })

    it('fails without a query when progress is malformed', async () => {
      malformedProgress = { _id: 'edge:banxa', progressCache: 'oops' }

      const result = await runPluginDetailed(banxaParams())

      expect(result.error).to.include('Malformed progress document')
      expect(orderRequests).to.equal(0)
      expect(progressSaves).to.equal(0)
    })

    it('fails without a query when progress cannot be read', async () => {
      startProgressAt(daysAgo(1))
      progressReadStatus = 500

      const result = await runPluginDetailed(banxaParams())

      expect(result.error).to.include('Error fetching progress')
      expect(orderRequests).to.equal(0)
      expect(progressSaves).to.equal(0)
    })

    it('counts new transactions but not updates to stored ones', async () => {
      startProgressAt(daysAgo(1))
      orderStatus = () => 200
      orderList = requestIndex => (requestIndex === 0 ? [makeOrder()] : [])

      const first = await runPluginDetailed(banxaParams())
      expect(first.newDocs).to.equal(1)

      const [stored] = storedDocs
      existingDocs[stored._id] = { ...stored, _rev: '1-rev', status: 'pending' }
      storedDocs = []
      orderRequests = 0
      startProgressAt(daysAgo(1))

      const second = await runPluginDetailed(banxaParams())
      expect(storedDocs).to.have.length(1)
      expect(second.newDocs).to.equal(0)
    })
  })

  describe('runMonitoredQueryLoop', () => {
    let time: number
    const makeMonitor = (): IngestionMonitor =>
      makeIngestionMonitor({
        errorCount: 3,
        minWeeklyTxs: 35,
        stuckMinutes: 180,
        mutedPartners: [],
        repeatHours: 6,
        now: () => time
      })
    const until = async (isDone: () => boolean): Promise<void> => {
      while (!isDone()) await new Promise(resolve => setTimeout(resolve, 5))
    }

    beforeEach(() => {
      time = Date.now()
      orderStatus = () => 200
      startProgressAt(daysAgo(1))
    })

    it('reports a failed loop to the monitor and resolves', async () => {
      const monitor = makeMonitor()

      for (let run = 0; run < 3; run++) await runMonitoredQueryLoop(monitor)

      const lines = monitor.drain()
      expect(lines).to.have.length(1)
      expect(lines[0]).to.include('loop failed 3 runs in a row')
    })

    /** Runs some work and returns what it wrote to one console method. */
    const captureConsole = async (
      method: 'log' | 'error',
      work: () => Promise<void>
    ): Promise<string[]> => {
      const { [method]: real } = console
      const logged: string[] = []
      console[method] = (...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      }
      try {
        await work()
      } finally {
        console[method] = real
      }
      return logged
    }

    it('logs the error a partner returned', async () => {
      const monitor = makeMonitor()
      appDocs = [banxaParams().app]
      orderStatus = () => 401
      const logged = await captureConsole('error', async () => {
        await runMonitoredQueryLoop(monitor)
      })
      const failures = logged.filter(line => line.includes('edge_banxa failed'))
      expect(failures).to.have.length(1)
      expect(failures[0]).to.include('401')
    })

    it('logs a failed count', async () => {
      const monitor = makeMonitor()
      appDocs = [banxaParams().app]
      volumeStatus = 500
      time += DAY
      const logged: string[] = await captureConsole('error', async () => {
        let isFailed = false
        const onVolumeError = (key: string, error: string): string => {
          isFailed = true
          return `count of ${key}: ${error}`
        }
        await runMonitoredQueryLoop({ ...monitor, onVolumeError })
        await until(() => isFailed)
      })
      expect(logged.join()).to.include('count of edge_banxa')
    })

    it('does not wait for the count', async () => {
      const monitor = makeMonitor()
      appDocs = [banxaParams().app]
      heldVolumeReplies = []
      const counts: number[] = []
      const onVolume = (_key: string, count: number): string | undefined => {
        counts.push(count)
        return undefined
      }
      time += DAY
      await runMonitoredQueryLoop({ ...monitor, onVolume })
      expect(counts).to.deep.equal([])

      await until(() => heldVolumeReplies?.length === 1)
      heldVolumeReplies.forEach(reply => reply())
      await until(() => counts.length === 1)
    })

    it('keeps a misplaced API key out of the alert', async () => {
      const monitor = makeMonitor()
      const partnerIds = { banxa: { apiKeys: 'sk_live_1 at 2' } }
      appDocs = [{ ...banxaParams().app, _id: 'broken', partnerIds }]
      const logged = await captureConsole('error', async () => {
        for (let run = 0; run < 3; run++) await runMonitoredQueryLoop(monitor)
      })
      const lines = monitor.drain()
      expect(lines).to.have.length(1)
      expect(lines[0]).to.include('reports_apps/broken failed 3 runs')
      expect(lines[0]).to.include('apiKeys')
      expect([...lines, ...logged].join()).to.not.include('sk_live_1')
    })

    it('logs a plugin that goes missing again', async () => {
      const monitor = makeMonitor()
      const { app } = banxaParams()
      const { banxa } = app.partnerIds
      const logged = await captureConsole('log', async () => {
        for (const pluginId of ['gone', 'banxa', 'gone']) {
          const partnerIds = { flappy: { ...banxa, pluginId } }
          appDocs = [{ ...app, partnerIds }]
          await runMonitoredQueryLoop(monitor)
        }
      })
      const missing = logged.filter(line =>
        line.includes('Missing or disabled')
      )
      expect(missing).to.have.length(2)
    })

    it('skips a plugin the settings switch off', async () => {
      const monitor = makeMonitor()
      appDocs = [banxaParams().app]
      settingsStatus = 200
      settingsDoc = { plugins: { banxa: true } }

      for (let run = 0; run < 3; run++) await runMonitoredQueryLoop(monitor)

      expect(orderRequests).to.equal(0)
      expect(monitor.drain()).to.deep.equal([])
    })

    it('fails the loop when the disabled partners cannot be read', async () => {
      const monitor = makeMonitor()
      appDocs = [banxaParams().app]
      settingsStatus = 500

      for (let run = 0; run < 3; run++) await runMonitoredQueryLoop(monitor)

      expect(monitor.drain()[0]).to.include('Cannot read disablePartnerQuery')
      expect(orderRequests).to.equal(0)
    })

    it('fails the loop when the disabled partners are malformed', async () => {
      const monitor = makeMonitor()
      appDocs = [banxaParams().app]
      settingsStatus = 200
      settingsDoc = { plugins: { banxa: 'yes' } }

      for (let run = 0; run < 3; run++) await runMonitoredQueryLoop(monitor)

      expect(monitor.drain()[0]).to.include('Cannot read disablePartnerQuery')
      expect(orderRequests).to.equal(0)
    })

    it('skips a partner the settings switch off', async () => {
      appDocs = [banxaParams().app]
      settingsStatus = 200
      settingsDoc = { appPartners: { edge_banxa: true } }

      await runMonitoredQueryLoop(makeMonitor())

      expect(orderRequests).to.equal(0)
    })

    it('queries the other apps beside a malformed one', async () => {
      const monitor = makeMonitor()
      appDocs = [{ _id: 'broken', appId: 'broken' }, banxaParams().app]

      for (let run = 0; run < 3; run++) await runMonitoredQueryLoop(monitor)

      expect(orderRequests).to.be.greaterThan(0)
      const lines = monitor.drain()
      expect(lines).to.have.length(1)
      expect(lines[0]).to.include('reports_apps/broken failed 3 runs in a row')
    })

    it('reports the start of the loop and of each partner', async () => {
      const monitor = makeMonitor()
      const started: string[] = []
      appDocs = [banxaParams().app]
      const onStart = (key: string): void => {
        started.push(key)
      }
      await runMonitoredQueryLoop({ ...monitor, onStart })
      expect(started).to.deep.equal(['loop', 'edge_banxa'])
    })

    it('counts nothing for a partner with no plugin', async () => {
      const monitor = makeMonitor()
      const { app } = banxaParams()
      const { banxa } = app.partnerIds
      const partnerIds = { gone: { ...banxa, pluginId: 'gone' } }
      const { log: realLog } = console
      const logged: string[] = []
      console.log = (...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      }
      time += DAY
      try {
        for (const appId of ['edge', 'other', 'edge', 'other']) {
          appDocs = [{ ...app, _id: appId, appId, partnerIds }]
          await runMonitoredQueryLoop(monitor)
        }
      } finally {
        console.log = realLog
      }

      // Still due, so the skipped runs never asked for it:
      expect(monitor.takeVolumeCheck('edge_gone')).to.equal(35)
      expect(monitor.drain()).to.deep.equal([])
      // Logged once for each app
      const missing = logged.filter(line =>
        line.includes('Missing or disabled')
      )
      expect(missing).to.have.length(2)
    })

    it('logs where a failure was thrown, once', async () => {
      const { error: realError } = console
      const logged: string[] = []
      console.error = (...args: unknown[]) => {
        logged.push(args.map(String).join(' '))
      }
      const monitor = makeMonitor()
      try {
        for (let run = 0; run < 2; run++) await runMonitoredQueryLoop(monitor)
      } finally {
        console.error = realError
      }
      const failures = logged.filter(line => line.includes('loop failed'))
      expect(failures).to.have.length(1)
      expect(failures[0]).to.match(/\n\s+at /)
    })

    it('reports partner failures and recoveries by partner key', async () => {
      const monitor = makeMonitor()
      appDocs = [banxaParams().app]
      orderStatus = () => 401
      for (let run = 0; run < 3; run++) await runMonitoredQueryLoop(monitor)

      const lines = monitor.drain()
      expect(lines).to.have.length(1)
      expect(lines[0]).to.include('edge_banxa failed 3 runs in a row')

      orderStatus = () => 200
      await runMonitoredQueryLoop(monitor)
      expect(monitor.drain()).to.deep.equal([
        'edge_banxa recovered after 3 failed runs'
      ])

      // Both the partner and the loop ended, so neither can look stuck:
      time += DAY
      monitor.tick()
      expect(monitor.drain()).to.deep.equal([])
    })

    it('counts the prior week for a silent partner and alerts', async () => {
      const monitor = makeMonitor()
      appDocs = [banxaParams().app]
      time += DAY
      await runMonitoredQueryLoop(monitor)

      const lines: string[] = []
      await until(() => lines.push(...monitor.drain()) > 0)
      expect(lines[0]).to.include('edge_banxa stored no new transactions')
      expect(volumeQueries).to.have.length(1)
      expect(volumeQueries[0].url).to.include('_partition/edge_banxa/_find')
      expect(volumeQueries[0].limit).to.equal(35)
      const { isoDate } = volumeQueries[0].selector as {
        isoDate: { $gte: string; $lt: string }
      }
      const [from, to] = [isoDate.$gte, isoDate.$lt].map(Date.parse)
      // The week that ended a day ago
      expect(to - from).to.equal(7 * DAY)
      expect(Date.now() - DAY - to).to.be.within(0, 60000)
    })

    it('does not count while the partner stores new orders', async () => {
      const monitor = makeMonitor()
      appDocs = [banxaParams().app]
      orderList = requestIndex => (requestIndex === 0 ? [makeOrder()] : [])
      const inserted: Array<[string, number]> = []
      const onInserted = (key: string, newDocs: number): void => {
        inserted.push([key, newDocs])
        monitor.onInserted(key, newDocs)
      }
      const checks: Array<number | undefined> = []
      const takeVolumeCheck = (key: string): number | undefined => {
        const limit = monitor.takeVolumeCheck(key)
        checks.push(limit)
        return limit
      }
      time += DAY
      await runMonitoredQueryLoop({ ...monitor, onInserted, takeVolumeCheck })

      expect(storedDocs).to.have.length(1)
      expect(inserted).to.deep.equal([['edge_banxa', 1]])
      expect(checks).to.deep.equal([undefined])
    })

    it('counts again an hour after a failed count', async () => {
      const monitor = makeMonitor()
      appDocs = [banxaParams().app]
      volumeStatus = 500
      time += DAY
      let isFailed = false
      const onVolumeError = (
        key: string,
        error: string
      ): string | undefined => {
        isFailed = true
        return monitor.onVolumeError(key, error)
      }
      await runMonitoredQueryLoop({ ...monitor, onVolumeError })
      await until(() => isFailed)
      expect(monitor.drain()).to.deep.equal([])

      time += DAY / 24
      expect(monitor.takeVolumeCheck('edge_banxa')).to.equal(35)
    })
  })
})
