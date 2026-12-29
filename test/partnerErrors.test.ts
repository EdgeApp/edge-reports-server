import { expect } from 'chai'
import http, { createServer, Server } from 'http'
import https from 'https'
import { after, before, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'

import { bitrefill } from '../src/partners/bitrefill'
import { changehero } from '../src/partners/changehero'
import { changenow } from '../src/partners/changenow'
import { exolix } from '../src/partners/exolix'
import { houdini } from '../src/partners/houdini'
import { kado } from '../src/partners/kado'
import { letsexchange } from '../src/partners/letsexchange'
import { lifi } from '../src/partners/lifi'
import { moonpay } from '../src/partners/moonpay'
import { mptrade } from '../src/partners/mptrade'
import { nexchange } from '../src/partners/nexchange'
import { nymswap } from '../src/partners/nym'
import { paybis } from '../src/partners/paybis'
import { rango } from '../src/partners/rango'
import { queryRevolut, revolut } from '../src/partners/revolut'
import { sideshift } from '../src/partners/sideshift'
import { swapter } from '../src/partners/swapter'
import { thorchain } from '../src/partners/thorchain'
import { transak } from '../src/partners/transak'
import { xanpool } from '../src/partners/xanpool'
import { xgram } from '../src/partners/xgram'
import { ScopedLog } from '../src/types'

const errors: string[] = []
const log: ScopedLog = Object.assign(() => undefined, {
  warn: () => undefined,
  error: (message: string) => {
    errors.push(message)
  }
})

const apiKeys = {
  affiliateAddress: 'ej',
  affiliateId: 'edge',
  apiKey: 'key',
  apiSecret: 'secret',
  secret: 'secret',
  signature: 'signature',
  sideshiftAffiliateId: 'edge',
  sideshiftAffiliateSecret: 'secret',
  transak_api_secret: 'key'
}

// The engine only learns of a failure through the returned error, so a partner
// that swallows one looks healthy for as long as its API is down. Changelly's
// SDK opens its own socket, and changelly.test.ts covers its error.
describe('a partner whose API is unreachable', () => {
  const { request } = https
  const { setTimeout: realSetTimeout } = global

  before(() => {
    const refuse = (): never => {
      throw new Error('network down')
    }
    Object.assign(https, { request: refuse })
    // Skips the waits between retries
    const immediately = (callback: () => void): unknown =>
      realSetTimeout(callback, 0)
    Object.assign(global, { setTimeout: immediately })
  })
  after(() => {
    Object.assign(https, { request })
    Object.assign(global, { setTimeout: realSetTimeout })
  })

  for (const plugin of [
    bitrefill,
    changehero,
    changenow,
    exolix,
    houdini,
    kado,
    letsexchange,
    lifi,
    moonpay,
    mptrade,
    nexchange,
    nymswap,
    paybis,
    rango,
    revolut,
    sideshift,
    swapter,
    thorchain,
    transak,
    xanpool,
    xgram
  ]) {
    it(`reports an error from ${plugin.pluginId}`, async function() {
      this.timeout(10000)
      const latestIsoDate = new Date(Date.now() - 1000 * 60 * 60).toISOString()
      // The engine treats a thrown error like a returned one
      const error = await plugin
        .queryFunc({ apiKeys, settings: { latestIsoDate }, log })
        .then(
          result => result.error,
          (e: unknown) => String(e)
        )
      expect(error ?? 'no error').to.include('network down')
    })
  }
})

describe('a partner whose API answers', () => {
  const { request } = https
  let server: Server
  let status: number
  let reply: string
  let failingPath: string | undefined

  before(async () => {
    server = createServer((request, response) => {
      const isFailing =
        failingPath != null && request.url?.startsWith(failingPath) === true
      response.writeHead(isFailing ? 503 : status, { Connection: 'close' })
      response.end(isFailing ? 'Down for maintenance' : reply)
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const { port } = server.address() as AddressInfo
    // Sends every HTTPS request to the server above
    const redirect = (options: http.RequestOptions): http.ClientRequest =>
      http.request({
        method: options.method,
        path: options.path,
        headers: options.headers,
        host: '127.0.0.1',
        port
      })
    Object.assign(https, { request: redirect })
  })
  after(done => {
    Object.assign(https, { request })
    server.close(done)
  })
  beforeEach(() => {
    errors.length = 0
    status = 200
    failingPath = undefined
  })

  const latestIsoDate = new Date(Date.now() - 1000 * 60 * 60).toISOString()
  const params = { apiKeys, settings: { latestIsoDate }, log }

  for (const plugin of [bitrefill, moonpay, transak, xanpool]) {
    it(`reports the HTTP status and reply from ${plugin.pluginId}`, async () => {
      status = 503
      reply = 'Down for maintenance'
      const result = await plugin.queryFunc(params)
      expect(result.error).to.include('HTTP 503: Down for maintenance')
      // The engine logs the returned error, once
      expect(errors).to.deep.equal([])
    })
  }

  it('reports a failure of the MoonPay buy endpoint', async () => {
    reply = '[]'
    failingPath = '/v1/transactions'
    const result = await moonpay.queryFunc(params)
    expect(result.error).to.include('HTTP 503: Down for maintenance')
  })

  it('does not move MoonPay progress back on a failure', async () => {
    status = 503
    reply = 'Down for maintenance'
    const result = await moonpay.queryFunc(params)
    expect(result.settings.latestIsoDate).to.equal(latestIsoDate)
  })

  it('does not move Transak progress back on a failure', async () => {
    status = 503
    reply = 'Down for maintenance'
    const settings = { offset: 1000 }
    const failed = await transak.queryFunc({ ...params, settings })
    expect(failed.settings.offset).to.equal(1000)

    // A good run still re-reads the latest orders
    status = 200
    reply = JSON.stringify({ response: [] })
    const good = await transak.queryFunc({ ...params, settings })
    expect(good.settings.offset).to.equal(500)
  })

  it('keeps the good Transak orders beside a bad one', async () => {
    const order = {
      status: 'COMPLETED',
      id: 'order1',
      fiatCurrency: 'EUR',
      fiatAmount: 100,
      isBuyOrSell: 'BUY',
      walletAddress: 'address',
      cryptoCurrency: 'BTC',
      cryptoAmount: 0.001,
      completedAt: latestIsoDate,
      paymentOptionId: 'upi'
    }
    const badOrder = { ...order, id: 'order2', isBuyOrSell: 'GIFT' }
    reply = JSON.stringify({ response: [badOrder, order] })
    const result = await transak.queryFunc(params)
    expect(result.transactions.map(tx => tx.orderId)).to.deep.equal(['order1'])
    expect(result.error).to.equal(undefined)
    expect(errors).to.have.length(1)
    expect(errors[0]).to.include('id=order2')
  })

  it('keeps the good Exolix orders beside a bad one', async () => {
    const coin = { coinCode: 'BTC', network: 'BTC', contract: null }
    const order = {
      id: 'order1',
      status: 'success',
      coinFrom: coin,
      coinTo: coin,
      amount: 1,
      amountTo: 1,
      depositAddress: 'address',
      withdrawalAddress: 'address',
      hashIn: { hash: null },
      hashOut: { hash: null },
      createdAt: latestIsoDate
    }
    const badOrder = { ...order, id: 'order2', amount: null }
    reply = JSON.stringify({ data: [badOrder, order] })
    const result = await exolix.queryFunc(params)
    expect(result.transactions.map(tx => tx.orderId)).to.deep.equal(['order1'])
    expect(result.error).to.equal(undefined)
    expect(errors).to.have.length(1)
    expect(errors[0]).to.include('id=order2')
  })

  it('keeps the good Xanpool orders beside a bad one', async () => {
    const order = {
      id: 'order1',
      type: 'buy',
      status: 'completed',
      method: 'paynow',
      crypto: 1,
      fiat: 1,
      total: 1,
      currency: 'SGD',
      cryptoCurrency: 'BTC',
      serviceCharge: 0,
      cryptoPrice: 1,
      cryptoPriceUsd: 1,
      userCountry: 'SG',
      // Older than the lookback, which ends the walk
      createdAt: '2020-01-01T00:00:00.000Z'
    }
    const badOrder = { ...order, id: 'order2', type: 'gift' }
    reply = JSON.stringify({ data: [badOrder, order] })
    const result = await xanpool.queryFunc(params)
    expect(result.transactions.map(tx => tx.orderId)).to.deep.equal(['order1'])
    expect(result.error).to.equal(undefined)
    expect(errors).to.have.length(1)
    expect(errors[0]).to.include('id=order2')
  })

  const bitrefillOrder = {
    status: 'delivered',
    paymentReceived: true,
    expired: false,
    sent: true,
    invoiceTime: 1790000000000,
    btcPrice: '0.001',
    value: '10',
    currency: 'USD',
    country: 'argentina',
    coinCurrency: 'BTC',
    paymentMethod: 'bitcoin',
    orderId: 'order1',
    usdPrice: 10
  }

  it('keeps the good Bitrefill orders beside a bad one', async () => {
    const badOrder = {
      ...bitrefillOrder,
      orderId: 'order2',
      btcPrice: null,
      email: 'person@example.com'
    }
    reply = JSON.stringify({ orders: [badOrder, bitrefillOrder] })
    // Every run reads the same orders
    for (let run = 0; run < 2; run++) {
      const { error, transactions } = await bitrefill.queryFunc(params)
      expect(transactions.map(tx => tx.orderId)).to.deep.equal(['order1'])
      expect(error).to.equal(undefined)
    }
    expect(errors).to.have.length(1)
    expect(errors[0]).to.include('orderId=order2')
    // The raw order holds customer data
    expect(errors[0]).to.not.include('person@example.com')
  })

  it('reports a NYM walk that reaches the page cap', async function() {
    this.timeout(20000)
    reply = JSON.stringify({ transactions: [], nextCursor: 'more' })
    const result = await nymswap.queryFunc(params)
    expect(result.error).to.include('more than 200 pages')
    expect(result.settings.latestIsoDate).to.equal(latestIsoDate)
  })

  it('reports a Revolut walk that reaches the page cap', async () => {
    const order = {
      id: 'order1',
      fiat: { amount: 100, currency: 'EUR' },
      crypto: { amount: 0.001, currencyId: 'BTC' },
      created_at: new Date().toISOString(),
      status: 'COMPLETED'
    }
    reply = JSON.stringify(Array.from({ length: 1000 }, () => order))
    const result = await queryRevolut(params, 2)
    expect(result.error).to.include('more than 2 pages')
    expect(result.settings.latestIsoDate).to.equal(latestIsoDate)
  })
})
