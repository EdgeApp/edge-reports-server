import { DbTx, StandardTx } from '../types'

/** The stored fields a correction compares against a fresh reprocess. */
export type CorrectionField =
  | 'depositAmount'
  | 'payoutAmount'
  | 'depositTokenId'
  | 'payoutTokenId'
  | 'depositChainPluginId'
  | 'payoutChainPluginId'
  | 'depositEvmChainId'
  | 'payoutEvmChainId'
  | 'isoDate'
  | 'timestamp'
  | 'status'

export const COMPARED_FIELDS: readonly CorrectionField[] = [
  'depositAmount',
  'payoutAmount',
  'depositTokenId',
  'payoutTokenId',
  'depositChainPluginId',
  'payoutChainPluginId',
  'depositEvmChainId',
  'payoutEvmChainId',
  'isoDate',
  'timestamp',
  'status'
]

// A fresh value of undefined means the processor could not tell, so the
// stored value stays (the keepKnownChainFields rule).
const UNKNOWN_WHEN_UNDEFINED: ReadonlySet<CorrectionField> = new Set([
  'depositTokenId',
  'payoutTokenId',
  'depositChainPluginId',
  'payoutChainPluginId',
  'depositEvmChainId',
  'payoutEvmChainId'
])

const DEPOSIT_FIELDS: ReadonlySet<CorrectionField> = new Set([
  'depositAmount',
  'depositTokenId',
  'depositChainPluginId',
  'depositEvmChainId'
])

const PAYOUT_FIELDS: ReadonlySet<CorrectionField> = new Set([
  'payoutAmount',
  'payoutTokenId',
  'payoutChainPluginId',
  'payoutEvmChainId'
])

// A payout-only check replaces the stored usdValue only past this difference.
const CHECK_TOLERANCE = 0.02

export interface FieldChange {
  field: CorrectionField
  from: unknown
  to: unknown
}

/** What a correction target writes back from the fresh reprocess. */
export interface CorrectionTarget {
  writeFields: readonly CorrectionField[]
}

/**
 * The USD value of a doc, from a rates lookup. `failed` means the lookup
 * itself failed (HTTP error, bad response); a lookup that worked but found no
 * rate returns `usdValue: undefined` with `failed: false`.
 */
export interface RepriceResult {
  usdValue: number | undefined
  failed: boolean
}

export type Reprice = (doc: DbTx) => Promise<RepriceResult>

/**
 * - repriced: a deposit field changed and the new usdValue came from rates.
 * - unpriced: a deposit field changed and no rate was available, so usdValue
 *   is -1 and the rates engine prices it later.
 * - checkedKept: only payout fields changed, and a check reprice agreed with
 *   the stored usdValue, found no rate, or failed.
 * - checkedReplaced: only payout fields changed, and the check reprice
 *   differed by more than 2%, so its value replaces the stored one.
 * - kept: no reprice ran (nothing changed, the doc is not complete, or only
 *   non-amount fields such as the date changed).
 */
export type PricingOutcome =
  | 'repriced'
  | 'unpriced'
  | 'checkedKept'
  | 'checkedReplaced'
  | 'kept'

export interface CorrectionPlan {
  corrected: DbTx
  /** Written fields whose value changes. */
  changes: FieldChange[]
  /** Compared fields that differ but the target does not write. */
  ignoredDiffs: FieldChange[]
  pricing: PricingOutcome
  /** The reprice call failed, as opposed to finding no rate. */
  repriceFailed: boolean
  /**
   * The oldest date the reports cache has to recompute for this doc, or
   * undefined when nothing the cache reads changes or the cache never counts
   * the doc (not complete and priced, before or after).
   */
  cacheDate: string | undefined
}

/**
 * Decide how a stored order changes given a fresh reprocess of its rawTx.
 * Only the target's write fields are copied from the fresh read; usdValue is
 * recomputed only for a complete doc whose amounts or assets changed.
 */
export async function planCorrection(
  stored: DbTx,
  fresh: StandardTx,
  target: CorrectionTarget,
  reprice: Reprice
): Promise<CorrectionPlan> {
  const changes: FieldChange[] = []
  const ignoredDiffs: FieldChange[] = []
  const corrected: DbTx = { ...stored }

  for (const field of COMPARED_FIELDS) {
    const from = stored[field]
    const to = fresh[field]
    if (to === undefined && UNKNOWN_WHEN_UNDEFINED.has(field)) continue
    if (from === to) continue
    if (target.writeFields.includes(field)) {
      changes.push({ field, from, to })
      Object.assign(corrected, { [field]: to })
    } else {
      ignoredDiffs.push({ field, from, to })
    }
  }

  const plan: CorrectionPlan = {
    corrected,
    changes,
    ignoredDiffs,
    pricing: 'kept',
    repriceFailed: false,
    cacheDate: undefined
  }
  if (changes.length === 0) return plan

  if (corrected.status === 'complete') {
    const depositChanged = changes.some(c => DEPOSIT_FIELDS.has(c.field))
    const payoutChanged = changes.some(c => PAYOUT_FIELDS.has(c.field))
    if (depositChanged || payoutChanged) {
      const result = await safeReprice(reprice, { ...corrected, usdValue: -1 })
      plan.repriceFailed = result.failed
      const usdValue =
        !result.failed && result.usdValue != null && result.usdValue > 0
          ? result.usdValue
          : undefined

      if (depositChanged) {
        corrected.usdValue = usdValue ?? -1
        plan.pricing = usdValue != null ? 'repriced' : 'unpriced'
      } else if (usdValue != null && disagrees(stored.usdValue, usdValue)) {
        corrected.usdValue = usdValue
        plan.pricing = 'checkedReplaced'
      } else {
        plan.pricing = 'checkedKept'
      }
    }
  }

  if (
    (isCacheCounted(stored) || isCacheCounted(corrected)) &&
    changesCacheFields(stored, corrected)
  ) {
    plan.cacheDate =
      corrected.isoDate < stored.isoDate ? corrected.isoDate : stored.isoDate
  }
  return plan
}

async function safeReprice(
  reprice: Reprice,
  doc: DbTx
): Promise<RepriceResult> {
  try {
    return await reprice(doc)
  } catch (e) {
    return { usdValue: undefined, failed: true }
  }
}

function disagrees(storedUsd: number, checkedUsd: number): boolean {
  if (storedUsd <= 0) return true
  return Math.abs(checkedUsd - storedUsd) / storedUsd > CHECK_TOLERANCE
}

/** Whether a field the reports cache reads differs between two docs. */
function changesCacheFields(a: DbTx, b: DbTx): boolean {
  return (
    a.usdValue !== b.usdValue ||
    a.timestamp !== b.timestamp ||
    a.depositChainPluginId !== b.depositChainPluginId ||
    a.payoutChainPluginId !== b.payoutChainPluginId
  )
}

/** The reports cache counts only complete, priced orders. */
function isCacheCounted(doc: DbTx): boolean {
  return doc.status === 'complete' && doc.usdValue >= 0
}
