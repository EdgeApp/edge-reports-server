import { expect } from 'chai'
import { describe, it } from 'mocha'
import nano from 'nano'

import {
  CacheDatabases,
  hasCachedVolume,
  updateCacheBlock,
  updatePartnerCache
} from '../src/cacheEngine'

interface FindCall {
  partition: string
  query: nano.MangoQuery
}

const makeMonthDb = (
  docs: Array<{ _id: string; _rev: string }>,
  calls: FindCall[] = []
): Parameters<typeof hasCachedVolume>[0] => ({
  partitionedFind: async (partition: string, query: nano.MangoQuery) => {
    calls.push({ partition, query })
    return { docs, bookmark: 'nil' }
  }
})

describe('hasCachedVolume', () => {
  it('finds a month that still counts a transaction', async () => {
    const calls: FindCall[] = []
    const monthDb = makeMonthDb(
      [{ _id: 'edge_simplex:2026-12-01T00:00:00.000Z', _rev: '1-a' }],
      calls
    )
    const out = await hasCachedVolume(monthDb, 'edge_simplex', 100, 200)
    expect(out).equals(true)
    expect(calls.length).equals(1)
    expect(calls[0].partition).equals('edge_simplex')
    // The end is the next block's first month, so it stays out:
    expect(calls[0].query.selector).deep.equals({
      numTxs: { $gt: 0 },
      timestamp: { $gte: 100, $lt: 200 }
    })
  })

  it('reports nothing to clear when no month counts one', async () => {
    const out = await hasCachedVolume(makeMonthDb([]), 'edge_simplex', 100, 200)
    expect(out).equals(false)
  })
})

const DECEMBER = new Date('2026-12-01T00:00:00.000Z').getTime() / 1000
const JANUARY = new Date('2027-01-01T00:00:00.000Z').getTime() / 1000

interface CacheDoc {
  _id: string
  _rev?: string
  numTxs: number
  usdValue: number
}

/** Databases that hold these transactions and record what is written. */
const makeDatabases = (
  txs: object[],
  cachedMonths: Array<{ _id: string; _rev: string }> = []
): { databases: CacheDatabases; written: { [period: string]: CacheDoc[] } } => {
  const written: { [period: string]: CacheDoc[] } = {
    hour: [],
    day: [],
    month: []
  }
  const makeCacheDb = (period: string): CacheDatabases['month'] => ({
    ...makeMonthDb(cachedMonths),
    fetchRevs: async ({ keys }) => ({
      offset: 0,
      total_rows: keys.length,
      rows: keys.map(key => ({ id: key, key, value: { rev: '1-a' } }))
    }),
    bulk: async ({ docs }) => {
      written[period].push(...docs)
      return docs.map((doc: CacheDoc) => ({ id: doc._id, rev: '2-b' }))
    }
  })
  return {
    written,
    databases: {
      transactions: {
        partitionedFind: async <T>() => ({
          docs: (txs as unknown) as Array<T & { _id: string; _rev: string }>,
          bookmark: 'nil'
        })
      },
      hour: makeCacheDb('hour'),
      day: makeCacheDb('day'),
      month: makeCacheDb('month')
    }
  }
}

const sale = {
  orderId: 'order1',
  depositCurrency: 'USD',
  payoutCurrency: 'BTC',
  timestamp: DECEMBER + 3600,
  usdValue: 100
}
const cachedMonth = {
  _id: 'edge_simplex:2026-12-01T00:00:00.000Z',
  _rev: '1-a'
}

describe('updateCacheBlock', () => {
  const block = { tsStart: DECEMBER, tsEnd: JANUARY }

  it('writes a sale to its hour, day and month', async () => {
    const { databases, written } = makeDatabases([sale])
    await updateCacheBlock(databases, 'edge', 'simplex', block)

    for (const docs of Object.values(written)) {
      const volumes = docs.filter(doc => doc.numTxs > 0)
      expect(volumes.map(doc => doc.usdValue)).to.eql([100])
      expect(docs.every(doc => doc._rev === '1-a')).to.equal(true)
    }
  })

  it('leaves the end bucket to the next block', async () => {
    const { databases, written } = makeDatabases([sale])
    await updateCacheBlock(databases, 'edge', 'simplex', block)
    expect(written.month.map(doc => doc._id)).to.eql([cachedMonth._id])
    expect(written.day).to.have.length(31)
    expect(written.hour).to.have.length(31 * 24)
  })

  it('writes zeros over a block that lost its last sale', async () => {
    const { databases, written } = makeDatabases([], [cachedMonth])
    await updateCacheBlock(databases, 'edge', 'simplex', block)
    expect(written.month).to.have.length(1)
    for (const docs of Object.values(written)) {
      expect(docs.length).to.be.above(0)
      expect(docs.every(doc => doc.numTxs === 0)).to.equal(true)
      expect(docs.every(doc => doc.usdValue === 0)).to.equal(true)
    }
  })

  it('keeps the month volume when another document is refused', async () => {
    const { databases, written } = makeDatabases([], [cachedMonth])
    databases.day.bulk = async ({ docs }) =>
      docs.map(({ _id }: CacheDoc) => ({ id: _id, error: 'conflict' }))

    let message = ''
    await updateCacheBlock(databases, 'edge', 'simplex', block).catch(
      (error: unknown) => {
        message = String(error)
      }
    )
    expect(message).to.include('Some day documents were not written')
    expect(message).to.include('conflict')
    expect(written.month).to.eql([])
  })

  it('clears hours and days left by a write that failed', async () => {
    const stored: { [period: string]: Map<string, number> } = {}
    const { databases } = makeDatabases([])
    let txs: object[] = [sale]
    databases.transactions.partitionedFind = async <T>() => ({
      docs: (txs as unknown) as Array<T & { _id: string; _rev: string }>,
      bookmark: 'nil'
    })
    let failing = ''
    for (const period of ['hour', 'day', 'month'] as const) {
      const volumes = new Map<string, number>()
      stored[period] = volumes
      databases[period].partitionedFind = async <T>() => ({
        docs: (Array.from(volumes)
          .filter(([, numTxs]) => numTxs > 0)
          .map(([_id]) => ({ _id, _rev: '1-a' })) as unknown) as Array<
          T & { _id: string; _rev: string }
        >,
        bookmark: 'nil'
      })
      databases[period].bulk = async ({ docs }) =>
        docs.map(({ _id, numTxs }: CacheDoc) => {
          if (period === failing) return { id: _id, error: 'conflict' }
          volumes.set(_id, numTxs)
          return { id: _id, rev: '2-b' }
        })
    }
    const countStored = (): number[] =>
      Object.values(stored).map(volumes =>
        Array.from(volumes.values()).reduce((sum, numTxs) => sum + numTxs, 0)
      )
    const update = async (failingPeriod: string): Promise<void> => {
      failing = failingPeriod
      await updateCacheBlock(databases, 'edge', 'simplex', block).catch(
        () => undefined
      )
    }

    await update('month')
    expect(countStored()).to.eql([1, 1, 0])

    // The refund arrives, and the first attempt to clear it stops halfway
    txs = []
    await update('day')
    expect(countStored()).to.eql([0, 1, 0])
    await update('')
    expect(countStored()).to.eql([0, 0, 0])

    // The same with volume in the hour cache only
    txs = [sale]
    await update('day')
    expect(countStored()).to.eql([1, 0, 0])
    txs = []
    await update('')
    expect(countStored()).to.eql([0, 0, 0])
  })

  it('writes nothing for a block with no sales and no volume', async () => {
    const { databases, written } = makeDatabases([])
    await updateCacheBlock(databases, 'edge', 'simplex', block)
    expect(Object.values(written)).to.eql([[], [], []])
  })
})

describe('updatePartnerCache', () => {
  it('logs a cause once, with its stack and the number of blocks', async () => {
    const { databases } = makeDatabases([])
    databases.transactions.partitionedFind = async () => {
      throw new Error('timeout')
    }
    const lines: string[] = []
    const consoleError = console.error
    console.error = (...args: unknown[]) => lines.push(args.join(' '))
    try {
      await updatePartnerCache(
        databases,
        'edge',
        'simplex',
        '2026-01-01T00:00:00.000Z',
        '2027-01-01T00:00:00.000Z'
      )
    } finally {
      console.error = consoleError
    }
    expect(lines).to.have.length(1)
    expect(lines[0]).to.include(
      'edge_simplex Failed to update 4 cache block(s)'
    )
    expect(lines[0]).to.include('first from 2026-01-01')
    expect(lines[0]).to.include('Error: timeout\n    at ')
  })

  it('updates the blocks after one that fails', async () => {
    const { databases, written } = makeDatabases([sale])
    const { partitionedFind } = databases.transactions
    let reads = 0
    databases.transactions.partitionedFind = async (partition, query) => {
      reads++
      if (reads === 1) throw new Error('timeout')
      return await partitionedFind(partition, query)
    }
    const isUpdated = await updatePartnerCache(
      databases,
      'edge',
      'simplex',
      '2026-09-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z'
    )
    expect(isUpdated).to.equal(false)
    expect(reads).to.equal(2)
    const volumes = written.month.filter(doc => doc.numTxs > 0)
    expect(volumes.map(doc => doc._id)).to.eql([cachedMonth._id])
  })

  it('reports a partner whose blocks were all updated', async () => {
    const { databases } = makeDatabases([sale])
    const isUpdated = await updatePartnerCache(
      databases,
      'edge',
      'simplex',
      '2026-12-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z'
    )
    expect(isUpdated).to.equal(true)
  })
})
