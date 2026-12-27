import { expect } from 'chai'
import { describe, it } from 'mocha'
import nano from 'nano'

import { hasCachedVolume } from '../src/cacheEngine'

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
