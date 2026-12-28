import { PartnerPlugin, StandardTx } from '../types'

/**
 * List the tracked fields that differ between a stored order and a fresh
 * read of it. An empty list means the stored doc is left as is.
 */
export const checkUpdateTx = (
  oldTx: StandardTx,
  newTx: StandardTx
): string[] => {
  const fields = [
    'status',
    'depositTxid',
    'depositChainPluginId',
    'depositEvmChainId',
    'depositTokenId',
    'payoutTxid',
    'payoutChainPluginId',
    'payoutEvmChainId',
    'payoutTokenId',
    // Partner-reported revenue arrives late: a partner can settle the fee after
    // the order row already exists. Without these the engine sees no tracked
    // change, skips the write, and the revenue never reaches Couch or the
    // analytics cache.
    'revenueUsd',
    'revenueSource'
  ] as const
  const changedFields: string[] = []
  for (const field of fields) {
    if (oldTx[field] !== newTx[field]) changedFields.push(field)
  }
  // A missing payment type and a null one both mean unknown
  if ((oldTx.paymentType ?? null) !== (newTx.paymentType ?? null)) {
    changedFields.push('paymentType')
  }
  return changedFields
}

/**
 * Carry over chain fields that a fresh read of an order leaves unknown.
 *
 * `undefined` means "this read could not tell" (a partner catalog outage, an
 * unmapped code), never "the order has no chain", so a degraded run must not
 * erase stored chain ids and move the volume to "Unknown network". A defined
 * new value, including a `null` tokenId for the chain's native asset, still
 * replaces the stored one.
 *
 * The carry-over is per leg: stored fields are kept only while the fresh read
 * names the same chain or no chain. A read that moves a leg to another chain
 * takes that leg as read, so a token contract or EVM chain id from the old
 * chain is never paired with the new one.
 */
export function keepKnownChainFields<T extends StandardTx>(
  storedTx: StandardTx,
  newTx: T
): T {
  const out: T = { ...newTx }
  for (const leg of ['deposit', 'payout'] as const) {
    const chainKey = `${leg}ChainPluginId` as const
    const freshChain = newTx[chainKey]
    if (freshChain !== undefined && freshChain !== storedTx[chainKey]) continue
    for (const key of [
      chainKey,
      `${leg}EvmChainId`,
      `${leg}TokenId`
    ] as const) {
      if (newTx[key] === undefined) {
        // The keys of one leg share a value type with the same keys of out.
        ;(out as Record<string, unknown>)[key] = storedTx[key]
      }
    }
  }
  return out
}

// Documents from a partner's older API may name no payment. A creation time this
// close is then the same payment, since two APIs can round it differently.
const SAME_PAYMENT_SECONDS = 60
const MAX_NAMED_PAYMENTS = 10

/**
 * Decide how a fresh read of an order updates its stored doc. Returns the
 * order to write and the tracked fields that changed; no changed fields
 * means the stored doc is left as is. A payment type this read could not map
 * keeps its stored value, as unknown chain fields do. When `getPaymentId` tells
 * the two apart as different payments of the order, the newer one is kept whole
 * and the other one is returned as `lostTx`.
 */
export function planTxUpdate<T extends StandardTx>(
  storedTx: StandardTx,
  newTx: T,
  getPaymentId?: PartnerPlugin['getPaymentId']
): { tx: T; changedFields: string[]; lostTx?: StandardTx } {
  const storedId = getPaymentId?.(storedTx.rawTx)
  const newId = getPaymentId?.(newTx.rawTx)
  const secondsApart = Math.abs(newTx.timestamp - storedTx.timestamp)
  const isOtherPayment =
    newId != null &&
    (storedId != null
      ? storedId !== newId
      : secondsApart > SAME_PAYMENT_SECONDS)
  if (isOtherPayment) {
    return newTx.timestamp > storedTx.timestamp
      ? { tx: newTx, changedFields: ['rawTx'], lostTx: storedTx }
      : { tx: newTx, changedFields: [], lostTx: newTx }
  }
  const tx = keepKnownChainFields(storedTx, {
    ...newTx,
    paymentType: newTx.paymentType ?? storedTx.paymentType,
    usdValue: isPriceKept(storedTx, newTx) ? storedTx.usdValue : newTx.usdValue
  })
  return { tx, changedFields: checkUpdateTx(storedTx, tx) }
}

/**
 * True if a read without a USD value names the amounts that were priced before.
 * Writing it as read would drop the order from the volume until the rates
 * engine prices it again. The rates engine also fills in a payout amount of 0.
 */
const isPriceKept = (storedTx: StandardTx, newTx: StandardTx): boolean =>
  newTx.usdValue < 0 &&
  storedTx.usdValue >= 0 &&
  newTx.depositAmount === storedTx.depositAmount &&
  (newTx.payoutAmount === 0 || newTx.payoutAmount === storedTx.payoutAmount)

/**
 * Keep the newest transaction of each order, since the database holds one
 * document per lowercased order id. On equal timestamps the first one stays. An
 * identical second read of one is left out of `replaced`.
 */
export function keepNewestPerOrder(
  transactions: StandardTx[]
): { transactions: StandardTx[]; replaced: StandardTx[] } {
  const newest = new Map<string, StandardTx>()
  const replaced: StandardTx[] = []
  for (const tx of transactions) {
    const key = tx.orderId.toLowerCase()
    const other = newest.get(key)
    if (other == null) {
      newest.set(key, tx)
    } else if (tx.timestamp > other.timestamp) {
      newest.set(key, tx)
      replaced.push(other)
    } else if (
      tx.timestamp !== other.timestamp ||
      checkUpdateTx(other, tx).length > 0
    ) {
      replaced.push(tx)
    }
  }
  return { transactions: Array.from(newest.values()), replaced }
}

/**
 * The replaced transactions that are other payments than the one kept for their
 * order. A payment read twice in one run is not lost.
 */
export function findLostPayments(
  replaced: StandardTx[],
  kept: StandardTx[],
  getPaymentId?: PartnerPlugin['getPaymentId']
): StandardTx[] {
  if (replaced.length === 0) return []
  const keptIds = new Set(kept.map(tx => getPaymentId?.(tx.rawTx)))
  return replaced.filter(tx => {
    const id = getPaymentId?.(tx.rawTx)
    return id == null || !keptIds.has(id)
  })
}

/**
 * Describes payments that lost their order's document to a newer payment. Adds
 * them to `reported`, and leaves out the ones it already holds.
 */
export function describeLostPayments(
  allLostTxs: StandardTx[],
  reported: Set<string>,
  getPaymentId?: PartnerPlugin['getPaymentId']
): string | undefined {
  const lostTxs = allLostTxs.filter(tx => {
    const orderId = tx.orderId.toLowerCase()
    const key = getPaymentId?.(tx.rawTx) ?? `${orderId}:${tx.timestamp}`
    if (reported.has(key)) return false
    reported.add(key)
    return true
  })
  if (lostTxs.length === 0) return
  const names = lostTxs
    .slice(0, MAX_NAMED_PAYMENTS)
    .map(tx => {
      const id = getPaymentId?.(tx.rawTx) ?? 'no payment id'
      return `${id} (order ${tx.orderId})`
    })
    .join(', ')
  const more = lostTxs.length > MAX_NAMED_PAYMENTS ? ', ...' : ''
  return `${lostTxs.length} payment(s) not kept, a newer payment has the same order id: ${names}${more}`
}

type ChainFields = Pick<
  StandardTx,
  | 'depositChainPluginId'
  | 'depositEvmChainId'
  | 'depositTokenId'
  | 'payoutChainPluginId'
  | 'payoutEvmChainId'
  | 'payoutTokenId'
>

/**
 * List the chain fields a stored order is missing that a reprocessed read of
 * its rawTx now knows. Fields the stored order already has are never
 * touched, and a leg whose stored chain differs from the reprocessed one is
 * skipped whole, so a fill never mixes two chains in one leg.
 */
export function missingChainFields(
  storedTx: StandardTx,
  freshTx: StandardTx
): Partial<ChainFields> {
  const out: Partial<ChainFields> = {}
  for (const leg of ['deposit', 'payout'] as const) {
    const chainKey = `${leg}ChainPluginId` as const
    const storedChain = storedTx[chainKey]
    if (storedChain !== undefined && storedChain !== freshTx[chainKey]) continue
    for (const key of [
      chainKey,
      `${leg}EvmChainId`,
      `${leg}TokenId`
    ] as const) {
      if (storedTx[key] === undefined && freshTx[key] !== undefined) {
        // The keys of one leg share a value type with the same keys of freshTx.
        ;(out as Record<string, unknown>)[key] = freshTx[key]
      }
    }
  }
  return out
}
