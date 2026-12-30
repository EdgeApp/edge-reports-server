import { expect } from 'chai'
import { createServer, Server } from 'http'
import { after, before, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'

import { config } from '../src/config'
import { simplex } from '../src/partners/simplex'
import { StandardTx } from '../src/types'

interface StoredDoc extends StandardTx {
  _id: string
}

const makeTx = (
  orderId: string,
  paymentId: string,
  timestamp: number
): StandardTx => ({
  status: 'complete',
  orderId,
  countryCode: null,
  depositTxid: undefined,
  depositAddress: undefined,
  depositCurrency: 'USD',
  depositChainPluginId: undefined,
  depositEvmChainId: undefined,
  depositTokenId: undefined,
  depositAmount: 100,
  direction: 'buy',
  exchangeType: 'fiat',
  paymentType: null,
  payoutTxid: undefined,
  payoutAddress: undefined,
  payoutCurrency: 'BTC',
  payoutChainPluginId: 'bitcoin',
  payoutEvmChainId: undefined,
  payoutTokenId: null,
  payoutAmount: 0.001,
  timestamp,
  isoDate: new Date(timestamp * 1000).toISOString(),
  usdValue: 100,
  rawTx: { payment_id: paymentId }
})

describe('runPlugin', () => {
  const enginePath = require.resolve('../src/queryEngine')
  const realCouchDbFullpath = config.couchDbFullpath
  const realQueryFunc = simplex.queryFunc
  let runPlugin: typeof import('../src/queryEngine').runPlugin
  let server: Server

  // Stands in for CouchDB, since runPlugin talks to it directly
  let stored: Map<string, StoredDoc>
  let refusedId: string | undefined
  let progressSaves: unknown[]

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
      let text = ''
      request.on('data', chunk => {
        text += String(chunk)
      })
      request.on('end', () => {
        const url = request.url ?? ''
        if (url.includes('/_all_docs')) {
          const keys: string[] = JSON.parse(text).keys
          const rows = keys.map(key => {
            const doc = stored.get(key)
            return doc == null
              ? { key, error: 'not_found' }
              : { id: key, key, value: { rev: '1-a' }, doc }
          })
          send(200, { rows })
        } else if (url.includes('/_bulk_docs')) {
          const docs: StoredDoc[] = JSON.parse(text).docs
          const results = docs.map(doc => {
            if (doc._id === refusedId) return { id: doc._id, error: 'conflict' }
            stored.set(doc._id, doc)
            return { id: doc._id, ok: true, rev: '1-a' }
          })
          send(201, results)
        } else if (request.method === 'GET') {
          send(404, { error: 'not_found', reason: 'missing' })
        } else {
          progressSaves.push(JSON.parse(text).progressCache)
          send(201, { ok: true, id: 'progress', rev: '1-a' })
        }
      })
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const { port } = server.address() as AddressInfo

    // The engine binds its database connection to this value when it loads
    config.couchDbFullpath = `http://127.0.0.1:${port}`
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete require.cache[enginePath]
    ;({ runPlugin } = await import('../src/queryEngine'))
  })

  after(done => {
    config.couchDbFullpath = realCouchDbFullpath
    simplex.queryFunc = realQueryFunc
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete require.cache[enginePath]
    server.close(done)
  })

  beforeEach(() => {
    stored = new Map()
    refusedId = undefined
    progressSaves = []
  })

  const run = async (
    appId: string,
    transactions: StandardTx[]
  ): Promise<string> => {
    simplex.queryFunc = async () => ({
      transactions,
      settings: { lastTimestamp: 1 }
    })
    return await runPlugin({
      app: {
        _id: appId,
        _rev: '1-a',
        appId,
        appName: appId,
        partnerIds: {
          simplex: { pluginId: 'simplex', revShareRate: undefined, apiKeys: {} }
        }
      },
      partnerId: 'simplex',
      pluginId: 'simplex'
    })
  }

  it('keeps the newer stored payment and reports the other one once', async () => {
    const newer = makeTx('order', 'newer', 2000)
    expect(await run('kept', [newer])).to.include('Successful update')

    const older = makeTx('ORDER', 'older', 1000)
    const status = await run('kept', [older])
    expect(status).to.include('Error:')
    expect(status).to.include('older')
    expect(stored.get('kept_simplex:order')?.rawTx).to.eql({
      payment_id: 'newer'
    })
    expect(progressSaves).to.have.length(2)

    expect(await run('kept', [older])).to.include('Successful update')
  })

  it('stores an order whose id contains a colon', async () => {
    await run('colon', [makeTx('edge:123', 'p1', 1000)])
    expect(stored.get('colon_simplex:edge:123')?.orderId).to.equal('edge:123')
  })

  it('writes the other orders when one is refused, and holds progress', async () => {
    const transactions = Array.from({ length: 1100 }, (_, i) =>
      makeTx(`order${i}`, `p${i}`, 2000)
    )
    transactions.push(makeTx('order1', 'lost', 1000))
    refusedId = 'refused_simplex:order0'

    const status = await run('refused', transactions)
    expect(status).to.include('Error inserting transactions')
    expect(status).to.include('refused_simplex:order0: conflict')
    expect(status).to.include('lost')
    expect(stored.size).to.equal(1099)
    expect(progressSaves).to.eql([])
  })
})
