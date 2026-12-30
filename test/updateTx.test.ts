import { expect } from 'chai'
import { asMaybe, asObject, asString } from 'cleaners'
import { describe, it } from 'mocha'

import { StandardTx } from '../src/types'
import {
  describeLostPayments,
  findLostPayments,
  keepNewestPerOrder,
  missingChainFields,
  planTxUpdate
} from '../src/util/updateTx'

const storedTx: StandardTx = {
  status: 'complete',
  orderId: 'qjl6mh4xv0inshu7',
  countryCode: null,
  depositTxid: 'deposit-txid',
  depositAddress: undefined,
  depositCurrency: 'BTC',
  depositChainPluginId: 'bitcoin',
  depositEvmChainId: undefined,
  depositTokenId: null,
  depositAmount: 0.01,
  direction: null,
  exchangeType: 'swap',
  paymentType: null,
  payoutTxid: 'payout-txid',
  payoutAddress: undefined,
  payoutCurrency: 'USDT',
  payoutChainPluginId: 'ethereum',
  payoutEvmChainId: 1,
  payoutTokenId: 'dac17f958d2ee523a2206206994597c13d831ec7',
  payoutAmount: 1000,
  timestamp: 1762300800,
  isoDate: '2025-11-05T00:00:00.000Z',
  usdValue: 1000,
  rawTx: {}
}

// The same order read during a catalog outage: every chain field unknown.
const degradedTx: StandardTx = {
  ...storedTx,
  depositChainPluginId: undefined,
  depositEvmChainId: undefined,
  depositTokenId: undefined,
  payoutChainPluginId: undefined,
  payoutEvmChainId: undefined,
  payoutTokenId: undefined
}

const getId = (rawTx: unknown): string | undefined =>
  asMaybe(asObject({ id: asString }))(rawTx)?.id

describe('planTxUpdate', () => {
  it('leaves a newer stored payment of the same order alone', () => {
    const refund: StandardTx = { ...storedTx, status: 'refunded' }
    const older = { ...refund, timestamp: storedTx.timestamp - 1 }
    const plan = (stored: unknown, fresh: unknown): string[] =>
      planTxUpdate(
        { ...storedTx, rawTx: stored },
        { ...older, rawTx: fresh },
        getId
      ).changedFields

    expect(plan({ id: 'b' }, { id: 'a' })).to.eql([])
    // The same payment, or one that names no id, still updates
    expect(plan({ id: 'a' }, { id: 'a' })).to.eql(['status'])
    expect(plan({}, { id: 'a' })).to.eql(['status'])
    expect(planTxUpdate(storedTx, older).changedFields).to.eql(['status'])
  })

  it('replaces a stored payment with a newer one of the same order', () => {
    const newer: StandardTx = {
      ...storedTx,
      depositAmount: 999,
      paymentType: null,
      timestamp: storedTx.timestamp + 1,
      rawTx: { id: 'b' }
    }
    const stored = { ...storedTx, rawTx: { id: 'a' } }
    const { tx, changedFields, lostTx } = planTxUpdate(stored, newer, getId)
    expect(changedFields).to.eql(['rawTx'])
    expect(tx).to.equal(newer)
    expect(lostTx).to.equal(stored)
  })

  it('keeps a stored price while the amounts stay the same', () => {
    const fresh = { ...storedTx, status: 'refunded' as const, usdValue: -1 }
    const plan = planTxUpdate(storedTx, fresh)
    expect(plan.changedFields).to.eql(['status'])
    expect(plan.tx.usdValue).to.equal(1000)

    const unfilled = planTxUpdate(storedTx, { ...fresh, payoutAmount: 0 })
    expect(unfilled.tx.usdValue).to.equal(1000)
    const moved = planTxUpdate(storedTx, { ...fresh, depositAmount: 0.02 })
    expect(moved.tx.usdValue).to.equal(-1)
    const priced = planTxUpdate(storedTx, { ...fresh, usdValue: 990 })
    expect(priced.tx.usdValue).to.equal(990)
  })

  it('compares creation times when the stored payment names no id', () => {
    const fresh = (seconds: number): StandardTx => ({
      ...storedTx,
      status: 'refunded',
      timestamp: storedTx.timestamp + seconds,
      rawTx: { id: 'a' }
    })
    const older = fresh(-3600)
    const newer = fresh(3600)
    const same = fresh(-0.5)

    const olderPlan = planTxUpdate(storedTx, older, getId)
    expect(olderPlan.changedFields).to.eql([])
    expect(olderPlan.lostTx).to.equal(older)

    const newerPlan = planTxUpdate(storedTx, newer, getId)
    expect(newerPlan.tx).to.equal(newer)
    expect(newerPlan.lostTx).to.equal(storedTx)

    const samePlan = planTxUpdate(storedTx, same, getId)
    expect(samePlan.changedFields).to.eql(['status'])
    expect(samePlan.lostTx).to.equal(undefined)
  })

  it('does not rewrite a stored order whose re-read lost its chains', () => {
    const { tx, changedFields } = planTxUpdate(storedTx, degradedTx)

    expect(changedFields).to.deep.equal([])
    expect(tx.depositChainPluginId).to.equal('bitcoin')
    expect(tx.payoutChainPluginId).to.equal('ethereum')
  })

  it('keeps stored chains when another field changes', () => {
    const { tx, changedFields } = planTxUpdate(storedTx, {
      ...degradedTx,
      status: 'refunded'
    })

    expect(changedFields).to.deep.equal(['status'])
    expect(tx.status).to.equal('refunded')
    expect(tx.depositChainPluginId).to.equal('bitcoin')
    expect(tx.depositTokenId).to.equal(null)
    expect(tx.payoutChainPluginId).to.equal('ethereum')
    expect(tx.payoutEvmChainId).to.equal(1)
    expect(tx.payoutTokenId).to.equal(
      'dac17f958d2ee523a2206206994597c13d831ec7'
    )
  })

  it('fills chains a stored order is missing', () => {
    const { tx, changedFields } = planTxUpdate(degradedTx, storedTx)

    expect(changedFields).to.deep.equal([
      'depositChainPluginId',
      'depositTokenId',
      'payoutChainPluginId',
      'payoutEvmChainId',
      'payoutTokenId'
    ])
    expect(tx.payoutChainPluginId).to.equal('ethereum')
  })

  it('replaces a stored chain with a different defined value', () => {
    const { tx, changedFields } = planTxUpdate(storedTx, {
      ...storedTx,
      payoutChainPluginId: 'tron',
      payoutEvmChainId: undefined,
      payoutTokenId: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
    })

    // A new chain takes the leg as read: the old EVM chain id does not stay.
    expect(changedFields).to.deep.equal([
      'payoutChainPluginId',
      'payoutEvmChainId',
      'payoutTokenId'
    ])
    expect(tx.payoutChainPluginId).to.equal('tron')
    expect(tx.payoutEvmChainId).to.equal(undefined)
  })

  it('never pairs a stored token with a different chain', () => {
    const { tx } = planTxUpdate(storedTx, {
      ...storedTx,
      payoutChainPluginId: 'polygon',
      payoutEvmChainId: 137,
      payoutTokenId: undefined
    })

    expect(tx.payoutChainPluginId).to.equal('polygon')
    expect(tx.payoutEvmChainId).to.equal(137)
    expect(tx.payoutTokenId).to.equal(undefined)
    // The deposit leg is untouched by the payout change.
    expect(tx.depositChainPluginId).to.equal('bitcoin')
  })

  it('keeps a stored token when the read names the same chain', () => {
    const { tx, changedFields } = planTxUpdate(storedTx, {
      ...storedTx,
      payoutTokenId: undefined
    })

    expect(changedFields).to.deep.equal([])
    expect(tx.payoutTokenId).to.equal(
      'dac17f958d2ee523a2206206994597c13d831ec7'
    )
  })

  it('treats a null tokenId as known', () => {
    const { tx, changedFields } = planTxUpdate(storedTx, {
      ...storedTx,
      payoutTokenId: null
    })

    expect(changedFields).to.deep.equal(['payoutTokenId'])
    expect(tx.payoutTokenId).to.equal(null)
  })
})

describe('planTxUpdate payment types', () => {
  it('fills a payment type the stored order lacks', () => {
    for (const paymentType of [null, undefined]) {
      const { tx, changedFields } = planTxUpdate(
        { ...storedTx, paymentType },
        { ...storedTx, paymentType: 'credit' }
      )
      expect(changedFields).to.deep.equal(['paymentType'])
      expect(tx.paymentType).to.equal('credit')
    }
  })

  it('keeps a stored payment type the re-read could not map', () => {
    const { tx, changedFields } = planTxUpdate(
      { ...storedTx, paymentType: 'credit' },
      { ...storedTx, status: 'refunded', paymentType: null }
    )
    expect(changedFields).to.deep.equal(['status'])
    expect(tx.paymentType).to.equal('credit')
  })

  it('treats a null and a missing payment type as equal', () => {
    const { changedFields } = planTxUpdate(
      { ...storedTx, paymentType: undefined },
      { ...storedTx, paymentType: null }
    )
    expect(changedFields).to.deep.equal([])
  })
})

describe('keepNewestPerOrder', () => {
  it('keeps the newest of an order without regard to case', () => {
    const older = { ...storedTx, orderId: 'ABC', timestamp: 1 }
    const newer = { ...storedTx, orderId: 'abc', timestamp: 2 }
    const other = { ...storedTx, orderId: 'other', timestamp: 0 }

    for (const input of [
      [older, newer, other],
      [newer, older, other]
    ]) {
      const { transactions, replaced } = keepNewestPerOrder(input)
      expect(transactions).to.have.members([newer, other])
      expect(replaced).to.deep.equal([older])
    }
  })

  it('keeps the first of two equal timestamps', () => {
    const first = { ...storedTx }
    const second: StandardTx = { ...storedTx, status: 'refunded' }
    const again = { ...storedTx }
    const { transactions, replaced } = keepNewestPerOrder([
      first,
      second,
      again
    ])
    expect(transactions).to.deep.equal([first])
    expect(transactions[0]).to.equal(first)
    expect(replaced).to.deep.equal([second])
  })
})

describe('findLostPayments', () => {
  it('leaves out a payment that was read twice', () => {
    const makeTx = (id?: string): StandardTx => ({ ...storedTx, rawTx: { id } })
    const other = makeTx('b')
    const unknown = makeTx()
    expect(
      findLostPayments([makeTx('a'), other, unknown], [makeTx('a')], getId)
    ).to.eql([other, unknown])
  })
})

describe('describeLostPayments', () => {
  const lost = (orderId: string, id?: string): StandardTx => ({
    ...storedTx,
    orderId,
    rawTx: { id }
  })

  it('names the payments, and the order of one without an id', () => {
    const out = describeLostPayments(
      [lost('x', 'a'), lost('y')],
      new Set(),
      getId
    )
    expect(out).to.include('2 payment(s) not kept')
    expect(out).to.include('a (order x), no payment id (order y)')
  })

  it('says nothing when no payment was lost', () => {
    expect(describeLostPayments([], new Set(), getId)).to.equal(undefined)
  })

  it('names a payment once, though the run read it and replaced it', () => {
    const reported = new Set<string>()
    const both = [lost('X', 'a'), lost('x', 'a')]
    const out = describeLostPayments(both, reported, getId)
    expect(out).to.include('1 payment(s) not kept')
    expect(describeLostPayments(both, reported, getId)).to.equal(undefined)
  })
})

describe('missingChainFields', () => {
  it('fills only the chain fields a stored order is missing', () => {
    const fill = missingChainFields(
      {
        ...storedTx,
        payoutChainPluginId: undefined,
        payoutEvmChainId: undefined,
        payoutTokenId: undefined
      },
      storedTx
    )

    expect(fill).to.deep.equal({
      payoutChainPluginId: 'ethereum',
      payoutEvmChainId: 1,
      payoutTokenId: 'dac17f958d2ee523a2206206994597c13d831ec7'
    })
  })

  it('returns nothing when the reprocessed read knows no more', () => {
    expect(missingChainFields(storedTx, degradedTx)).to.deep.equal({})
    expect(missingChainFields(degradedTx, degradedTx)).to.deep.equal({})
  })

  it('never replaces a stored value', () => {
    const fill = missingChainFields(
      { ...storedTx, payoutTokenId: undefined },
      { ...storedTx, payoutEvmChainId: 10, payoutTokenId: null }
    )

    expect(fill).to.deep.equal({ payoutTokenId: null })
  })

  it('skips a leg whose stored chain differs from the reprocessed one', () => {
    const fill = missingChainFields(
      { ...storedTx, payoutTokenId: undefined },
      {
        ...storedTx,
        payoutChainPluginId: 'tron',
        payoutTokenId: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
      }
    )

    expect(fill).to.deep.equal({})
  })
})
