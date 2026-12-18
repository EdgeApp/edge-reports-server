/**
 * Correct stored Maya, THORChain and Godex orders by reprocessing each doc's
 * rawTx with the current partner processor.
 *
 *   npm run correctOrders -- [maya|thorchain|godex] [--apply]
 *
 * Targets:
 * - maya: orders with a CACAO or MAYA leg get their amounts in native units
 *   (CACAO has 10 decimals, MAYA 4) and the MAYA token id. A complete order
 *   is repriced from its corrected deposit. Prints every doc.
 * - thorchain: orders with a THORChain leg other than RUNE (TCY) get their
 *   token id, so they stop being priced as RUNE. Only token ids are written;
 *   any amount difference is printed as a warning. Runs only when named.
 * - godex: orders stored at a 1970 date get their real date. They stay
 *   unpriced, and the rates engine prices the complete ones afterward.
 *
 * With no target, maya and godex run. Dry run by default: prints what would
 * change and the USD the dashboard would gain or lose. `--apply` writes the
 * changed docs. Repricing calls the rates server one doc at a time.
 *
 * Dashboard v2 reads the reports_hour/day/month cache, so after `--apply` the
 * cache engine has to recompute the affected months; the script prints how.
 */
import nano from 'nano'

import { config } from '../config'
import { processGodexTx } from '../partners/godex'
import { processMayaTx, processThorchainTx } from '../partners/thorchain'
import { updateTxValuesV3 } from '../ratesEngine'
import { asApps, DbTx, PluginParams, ScopedLog, StandardTx } from '../types'
import { createScopedLog, datelog, snooze } from '../util'
import { printCacheRebuildHint } from '../util/cacheRebuild'
import {
  CorrectionField,
  CorrectionPlan,
  planCorrection,
  PricingOutcome,
  RepriceResult
} from '../util/correctOrder'

const QUERY_LIMIT = 500
const REPRICE_PAUSE_MS = 250
const APPLY = process.argv.includes('--apply')
const ONLY_TARGET = process.argv.slice(2).find(arg => !arg.startsWith('--'))

type Reprocess = (rawTx: unknown) => Promise<StandardTx | null>

interface Target {
  name: string
  /** The partner plugin whose partitions this target reads. */
  pluginId: string
  runByDefault: boolean
  writeFields: readonly CorrectionField[]
  selector: nano.MangoSelector
  printEachDoc: boolean
  makeReprocess: (params: PluginParams) => Reprocess
}

const TARGETS: Target[] = [
  {
    name: 'maya',
    pluginId: 'maya',
    runByDefault: true,
    writeFields: [
      'depositAmount',
      'payoutAmount',
      'depositTokenId',
      'payoutTokenId'
    ],
    selector: {
      $or: [
        { depositCurrency: { $in: ['CACAO', 'MAYA'] } },
        { payoutCurrency: { $in: ['CACAO', 'MAYA'] } }
      ]
    },
    printEachDoc: true,
    makeReprocess: params => async rawTx => processMayaTx(rawTx, params)
  },
  {
    name: 'thorchain',
    pluginId: 'thorchain',
    runByDefault: false,
    writeFields: ['depositTokenId', 'payoutTokenId'],
    selector: {
      $or: [
        {
          depositChainPluginId: 'thorchainrune',
          depositCurrency: { $ne: 'RUNE' }
        },
        {
          payoutChainPluginId: 'thorchainrune',
          payoutCurrency: { $ne: 'RUNE' }
        }
      ]
    },
    printEachDoc: false,
    makeReprocess: params => async rawTx => processThorchainTx(rawTx, params)
  },
  {
    name: 'godex',
    pluginId: 'godex',
    runByDefault: true,
    writeFields: ['isoDate', 'timestamp'],
    selector: { isoDate: { $lt: '1971' } },
    printEachDoc: false,
    makeReprocess: params => async rawTx => await processGodexTx(rawTx, params)
  }
]

interface PartitionStats {
  scanned: number
  changed: number
  /** Docs the processor no longer returns an order for, by doc id. */
  skipped: string[]
  errors: number
  pricing: Record<PricingOutcome, number>
  repriceFailed: number
  /** Dashboard USD of the changed docs, before and after. */
  usdBefore: number
  usdAfter: number
  warnings: string[]
  cacheDate: string | undefined
}

// Per-doc processor warnings would flood the output; the summary reports
// what changed instead.
const quietLog: ScopedLog = Object.assign(() => undefined, {
  warn: () => undefined,
  error: () => undefined
})

const nanoDb = nano(config.couchDbFullpath)

main().then(
  () => process.stdout.write('', () => process.exit(0)),
  (error: unknown) => {
    datelog(error)
    process.exit(1)
  }
)

async function main(): Promise<void> {
  const targets = pickTargets()
  datelog(
    APPLY
      ? 'APPLY: changed docs will be written'
      : 'DRY RUN: nothing is written'
  )
  const reportsApps = nanoDb.use('reports_apps')
  const reportsTransactions = nanoDb.use<DbTx>('reports_transactions')

  const rawApps = await reportsApps.find({
    selector: { appId: { $exists: true } },
    limit: 1000000
  })
  const apps = asApps(rawApps.docs)

  const results: Array<[string, PartitionStats]> = []
  for (const target of targets) {
    for (const app of apps) {
      for (const partnerId of Object.keys(app.partnerIds)) {
        const { pluginId = partnerId, apiKeys } = app.partnerIds[partnerId]
        if (pluginId !== target.pluginId) continue
        const partition = `${app.appId}_${partnerId}`
        const log = createScopedLog(app.appId, partnerId)
        const reprocess = target.makeReprocess({
          apiKeys,
          settings: {},
          log: quietLog
        })
        const stats = await correctPartition(
          reportsTransactions,
          partition,
          target,
          reprocess,
          log
        )
        results.push([`${target.name} ${partition}`, stats])
      }
    }
  }

  printSummary(results)
}

function pickTargets(): Target[] {
  if (ONLY_TARGET == null) return TARGETS.filter(t => t.runByDefault)
  const target = TARGETS.find(t => t.name === ONLY_TARGET)
  if (target == null) {
    const names = TARGETS.map(t => t.name).join(', ')
    throw new Error(`Unknown target '${ONLY_TARGET}', expected one of ${names}`)
  }
  return [target]
}

async function correctPartition(
  reportsTransactions: nano.DocumentScope<DbTx>,
  partition: string,
  target: Target,
  reprocess: Reprocess,
  log: ScopedLog
): Promise<PartitionStats> {
  const stats: PartitionStats = {
    scanned: 0,
    changed: 0,
    skipped: [],
    errors: 0,
    pricing: {
      repriced: 0,
      unpriced: 0,
      checkedKept: 0,
      checkedReplaced: 0,
      kept: 0
    },
    repriceFailed: 0,
    usdBefore: 0,
    usdAfter: 0,
    warnings: [],
    cacheDate: undefined
  }

  // Read every matching doc before writing any, since a write can take a doc
  // out of the selector and shift the bookmark pages.
  const docs = await findAll(reportsTransactions, partition, target.selector)
  if (docs == null) {
    log('Partition not found, skipping')
    return stats
  }
  stats.scanned = docs.length

  const docsToWrite: DbTx[] = []
  for (const doc of docs) {
    const id = String(doc._id)
    let plan: CorrectionPlan
    try {
      const fresh = await reprocess(doc.rawTx)
      if (fresh == null) {
        stats.skipped.push(id)
        continue
      }
      plan = await planCorrection(doc, fresh, target, reprice)
    } catch (e) {
      log.error(`Cannot reprocess ${id}: ${String(e)}`)
      stats.errors++
      continue
    }

    for (const diff of plan.ignoredDiffs) {
      stats.warnings.push(
        `${id} ${diff.field} ${String(diff.from)} -> ${String(
          diff.to
        )} (not written)`
      )
    }
    if (plan.changes.length === 0) continue

    const { corrected } = plan
    docsToWrite.push(corrected)
    stats.changed++
    stats.pricing[plan.pricing]++
    if (plan.repriceFailed) stats.repriceFailed++
    stats.usdBefore += dashboardUsd(doc)
    stats.usdAfter += dashboardUsd(corrected)
    if (
      plan.cacheDate != null &&
      (stats.cacheDate == null || plan.cacheDate < stats.cacheDate)
    ) {
      stats.cacheDate = plan.cacheDate
    }
    if (target.printEachDoc) printDoc(doc, plan)
  }

  if (APPLY && docsToWrite.length > 0) {
    for (let i = 0; i < docsToWrite.length; i += QUERY_LIMIT) {
      const batch = docsToWrite.slice(i, i + QUERY_LIMIT)
      const response = await reportsTransactions.bulk({ docs: batch })
      const failed = response.filter(row => row.error != null)
      stats.errors += failed.length
      for (const row of failed) {
        log.error(`Write failed for ${String(row.id)}: ${String(row.error)}`)
      }
    }
  }
  return stats
}

/** Every doc in the partition matching the selector, or undefined when the partition does not exist. */
async function findAll(
  reportsTransactions: nano.DocumentScope<DbTx>,
  partition: string,
  selector: nano.MangoSelector
): Promise<DbTx[] | undefined> {
  const docs: DbTx[] = []
  let bookmark: string | undefined
  while (true) {
    let result: nano.MangoResponse<DbTx>
    try {
      result = await reportsTransactions.partitionedFind(partition, {
        selector,
        bookmark,
        limit: QUERY_LIMIT
      })
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 404) return undefined
      throw e
    }
    docs.push(...result.docs)
    if (typeof result.bookmark !== 'string' || result.docs.length < QUERY_LIMIT)
      break
    bookmark = result.bookmark
  }
  return docs
}

/**
 * Price a doc the way the rates engine does for orders with plugin info on
 * both legs. A throw is a failed call; a doc left without a positive
 * usdValue had no rate.
 */
async function reprice(doc: DbTx): Promise<RepriceResult> {
  await snooze(REPRICE_PAUSE_MS)
  await updateTxValuesV3(doc)
  return {
    usdValue: doc.usdValue > 0 ? doc.usdValue : undefined,
    failed: false
  }
}

/** The USD the dashboard counts for a doc: complete and priced, else 0. */
function dashboardUsd(doc: DbTx): number {
  return doc.status === 'complete' && doc.usdValue >= 0 ? doc.usdValue : 0
}

function printDoc(doc: DbTx, plan: CorrectionPlan): void {
  const { corrected } = plan
  const leg = (amount: number, code: string, tokenId: unknown): string =>
    `${amount} ${code} (tokenId ${String(tokenId)})`
  datelog(`${String(doc._id)} ${doc.status} ${doc.isoDate}`)
  datelog(
    `  deposit ${leg(
      doc.depositAmount,
      doc.depositCurrency,
      doc.depositTokenId
    )} -> ${leg(
      corrected.depositAmount,
      corrected.depositCurrency,
      corrected.depositTokenId
    )}`
  )
  datelog(
    `  payout  ${leg(
      doc.payoutAmount,
      doc.payoutCurrency,
      doc.payoutTokenId
    )} -> ${leg(
      corrected.payoutAmount,
      corrected.payoutCurrency,
      corrected.payoutTokenId
    )}`
  )
  datelog(
    `  usdValue ${doc.usdValue} -> ${corrected.usdValue} (${plan.pricing}${
      plan.repriceFailed ? ', rates call failed' : ''
    })`
  )
}

function printSummary(results: Array<[string, PartitionStats]>): void {
  const usd = (n: number): string => `$${Math.round(n).toLocaleString('en-US')}`
  datelog('=== Summary ===')
  let oldest: string | undefined
  for (const [name, stats] of results) {
    const pricing = Object.entries(stats.pricing)
      .filter(([, count]) => count > 0)
      .map(([outcome, count]) => `${outcome} ${count}`)
      .join(', ')
    datelog(
      `${name}: scanned ${stats.scanned}, ${
        APPLY ? 'changed' : 'would change'
      } ${stats.changed}, skipped ${stats.skipped.length}, errors ${
        stats.errors
      }`
    )
    if (stats.changed > 0) {
      datelog(
        `  dashboard USD ${usd(stats.usdBefore)} -> ${usd(
          stats.usdAfter
        )}; pricing: ${pricing}; failed rates calls ${stats.repriceFailed}`
      )
    }
    if (stats.skipped.length > 0) {
      datelog(`  skipped (no order returned): ${stats.skipped.join(', ')}`)
    }
    for (const warning of stats.warnings) datelog(`  warning: ${warning}`)
    const date = stats.cacheDate
    if (date != null && (oldest == null || date < oldest)) oldest = date
  }

  if (oldest == null) {
    datelog('No changed doc is counted by the cache, so it needs no rebuild.')
    return
  }
  printCacheRebuildHint(oldest, APPLY)
}
