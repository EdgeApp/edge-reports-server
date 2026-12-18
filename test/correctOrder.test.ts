import { expect } from 'chai'
import { describe, it } from 'mocha'

import { DbTx } from '../src/types'
import {
  CorrectionTarget,
  planCorrection,
  Reprice,
  RepriceResult
} from '../src/util/correctOrder'

const baseDoc: DbTx = {
  _id: 'edge_maya:0x82b3e5be',
  _rev: '1-abc',
  orderId: '0x82B3E5BE',
  countryCode: null,
  depositCurrency: 'CACAO',
  depositChainPluginId: 'mayachain',
  depositEvmChainId: undefined,
  depositTokenId: null,
  depositAmount: 4475514.27703787,
  direction: null,
  exchangeType: 'swap',
  paymentType: null,
  payoutCurrency: 'BTC',
  payoutChainPluginId: 'bitcoin',
  payoutEvmChainId: undefined,
  payoutTokenId: null,
  payoutAmount: 0.07012515,
  status: 'complete',
  isoDate: '2026-11-05T12:00:00.000Z',
  timestamp: 1793880000,
  usdValue: 550500,
  depositTxid: undefined,
  depositAddress: undefined,
  payoutTxid: undefined,
  payoutAddress: undefined,
  revenueUsd: undefined,
  revenueSource: undefined,
  rawTx: {}
}

const makeDoc = (overrides: Partial<DbTx> = {}): DbTx => ({
  ...baseDoc,
  ...overrides
})

const amountsAndTokens: CorrectionTarget = {
  writeFields: [
    'depositAmount',
    'payoutAmount',
    'depositTokenId',
    'payoutTokenId'
  ]
}

const fixedReprice = (
  result: RepriceResult
): { reprice: Reprice; seen: DbTx[] } => {
  const seen: DbTx[] = []
  const reprice: Reprice = async doc => {
    seen.push(doc)
    return result
  }
  return { reprice, seen }
}

const neverReprice: Reprice = async () => {
  throw new Error('reprice should not run')
}

describe('planCorrection', () => {
  it('reprices a deposit change on a copy and keeps the doc identity', async () => {
    const stored = makeDoc()
    const fresh = makeDoc({ depositAmount: 44755.1427703787 })
    const { reprice, seen } = fixedReprice({ usdValue: 5505.2, failed: false })
    const plan = await planCorrection(stored, fresh, amountsAndTokens, reprice)

    expect(plan.changes).deep.equals([
      { field: 'depositAmount', from: 4475514.27703787, to: 44755.1427703787 }
    ])
    expect(plan.pricing).equals('repriced')
    expect(plan.corrected.usdValue).equals(5505.2)
    expect(plan.corrected._id).equals('edge_maya:0x82b3e5be')
    expect(plan.corrected._rev).equals('1-abc')
    expect(plan.corrected.depositCurrency).equals('CACAO')
    expect(seen[0].usdValue).equals(-1)
    expect(seen[0].depositAmount).equals(44755.1427703787)
    expect(stored.depositAmount).equals(4475514.27703787)
  })

  it('leaves usdValue at -1 when the reprice finds no rate', async () => {
    const { reprice } = fixedReprice({ usdValue: undefined, failed: false })
    const plan = await planCorrection(
      makeDoc(),
      makeDoc({ depositTokenId: 'maya', depositCurrency: 'MAYA' }),
      amountsAndTokens,
      reprice
    )
    expect(plan.pricing).equals('unpriced')
    expect(plan.repriceFailed).equals(false)
    expect(plan.corrected.usdValue).equals(-1)
  })

  it('counts a failed reprice call apart from no rate', async () => {
    const failing: Reprice = async () => {
      throw new Error('Rates v3 error (502)')
    }
    const plan = await planCorrection(
      makeDoc(),
      makeDoc({ depositAmount: 1 }),
      amountsAndTokens,
      failing
    )
    expect(plan.pricing).equals('unpriced')
    expect(plan.repriceFailed).equals(true)
    expect(plan.corrected.usdValue).equals(-1)
  })

  it('keeps the stored usdValue when a payout-only check agrees', async () => {
    const { reprice } = fixedReprice({ usdValue: 555000, failed: false })
    const plan = await planCorrection(
      makeDoc(),
      makeDoc({ payoutAmount: 0.07 }),
      amountsAndTokens,
      reprice
    )
    expect(plan.pricing).equals('checkedKept')
    expect(plan.corrected.usdValue).equals(550500)
  })

  it('keeps the stored usdValue when a payout-only check finds no rate', async () => {
    const { reprice } = fixedReprice({ usdValue: undefined, failed: false })
    const plan = await planCorrection(
      makeDoc(),
      makeDoc({ payoutTokenId: 'maya' }),
      amountsAndTokens,
      reprice
    )
    expect(plan.pricing).equals('checkedKept')
    expect(plan.corrected.usdValue).equals(550500)
  })

  it('replaces the stored usdValue when a payout-only check disagrees', async () => {
    const { reprice } = fixedReprice({ usdValue: 43, failed: false })
    const plan = await planCorrection(
      makeDoc({ usdValue: 165.32 }),
      makeDoc({ payoutTokenId: 'tcy' }),
      amountsAndTokens,
      reprice
    )
    expect(plan.pricing).equals('checkedReplaced')
    expect(plan.corrected.usdValue).equals(43)
  })

  it('keeps usdValue on a doc that is not complete', async () => {
    const plan = await planCorrection(
      makeDoc({ status: 'refunded', usdValue: -1 }),
      makeDoc({ status: 'refunded', depositTokenId: 'tcy' }),
      amountsAndTokens,
      neverReprice
    )
    expect(plan.pricing).equals('kept')
    expect(plan.corrected.depositTokenId).equals('tcy')
    expect(plan.corrected.usdValue).equals(-1)
    expect(plan.cacheDate).equals(undefined)
  })

  it('reports differing fields outside the target as ignored', async () => {
    const plan = await planCorrection(
      makeDoc({ depositTokenId: null }),
      makeDoc({ depositTokenId: 'tcy', depositAmount: 3.8 }),
      { writeFields: ['depositTokenId', 'payoutTokenId'] },
      fixedReprice({ usdValue: 43, failed: false }).reprice
    )
    expect(plan.changes.map(c => c.field)).deep.equals(['depositTokenId'])
    expect(plan.ignoredDiffs).deep.equals([
      { field: 'depositAmount', from: 4475514.27703787, to: 3.8 }
    ])
    expect(plan.corrected.depositAmount).equals(4475514.27703787)
  })

  it('keeps a stored chain or token id the fresh read leaves undefined', async () => {
    const plan = await planCorrection(
      makeDoc({ payoutTokenId: 'maya' }),
      makeDoc({ payoutTokenId: undefined }),
      amountsAndTokens,
      neverReprice
    )
    expect(plan.changes).deep.equals([])
    expect(plan.corrected.payoutTokenId).equals('maya')
  })

  it('returns no changes and no cache date when nothing differs', async () => {
    const plan = await planCorrection(
      makeDoc(),
      makeDoc({ orderId: '0x82b3e5be', usdValue: -1 }),
      amountsAndTokens,
      neverReprice
    )
    expect(plan.changes).deep.equals([])
    expect(plan.ignoredDiffs).deep.equals([])
    expect(plan.pricing).equals('kept')
    expect(plan.cacheDate).equals(undefined)
  })

  it('moves a Godex date without repricing or asking for a cache rebuild', async () => {
    const plan = await planCorrection(
      makeDoc({
        isoDate: '1970-01-01T00:33:46.000Z',
        timestamp: 2026,
        usdValue: -1
      }),
      makeDoc({ isoDate: '2026-11-05T12:00:00.000Z', timestamp: 1793880000 }),
      { writeFields: ['isoDate', 'timestamp'] },
      neverReprice
    )
    expect(plan.corrected.isoDate).equals('2026-11-05T12:00:00.000Z')
    expect(plan.corrected.timestamp).equals(1793880000)
    expect(plan.pricing).equals('kept')
    expect(plan.corrected.usdValue).equals(-1)
    expect(plan.cacheDate).equals(undefined)
  })

  it('gives the earlier of the stored and corrected date for a priced doc', async () => {
    const plan = await planCorrection(
      makeDoc({ isoDate: '2026-12-01T00:00:00.000Z', usdValue: 100 }),
      makeDoc({ isoDate: '2026-11-05T12:00:00.000Z', timestamp: 1 }),
      { writeFields: ['isoDate', 'timestamp'] },
      neverReprice
    )
    expect(plan.cacheDate).equals('2026-11-05T12:00:00.000Z')
  })

  it('gives no cache date when only fields the cache ignores change', async () => {
    const { reprice } = fixedReprice({ usdValue: 555000, failed: false })
    const plan = await planCorrection(
      makeDoc(),
      makeDoc({ payoutAmount: 0.07 }),
      amountsAndTokens,
      reprice
    )
    expect(plan.pricing).equals('checkedKept')
    expect(plan.cacheDate).equals(undefined)
  })

  it('gives a cache date when a reprice changes usdValue', async () => {
    const { reprice } = fixedReprice({ usdValue: 5505.2, failed: false })
    const plan = await planCorrection(
      makeDoc(),
      makeDoc({ depositAmount: 44755.1427703787 }),
      amountsAndTokens,
      reprice
    )
    expect(plan.cacheDate).equals('2026-11-05T12:00:00.000Z')
  })
})
