import { config } from '../config'
import { datelog } from '../util'

/**
 * Print what the reports_hour/day/month cache needs after a script changes
 * stored orders, given the oldest date the change touches. Dashboard v2 reads
 * that cache, so a change older than its lookback window stays invisible
 * until the cache is rebuilt back to it.
 */
export function printCacheRebuildHint(
  oldest: string | undefined,
  applied: boolean
): void {
  if (oldest == null) {
    datelog('No docs to change, so the cache needs no rebuild.')
    return
  }
  // Each cache pass starts at the first of the month `cacheLookbackMonths`
  // before the current one (getStartOfMonthsAgo), so that many months back
  // covers the oldest changed doc.
  const now = new Date()
  const from = new Date(oldest)
  const months =
    (now.getUTCFullYear() - from.getUTCFullYear()) * 12 +
    now.getUTCMonth() -
    from.getUTCMonth()
  const lookback = config.cacheLookbackMonths
  datelog(
    `Oldest ${
      applied ? 'changed' : 'affected'
    } doc: ${oldest}, ${months} months back.`
  )
  if (months <= lookback) {
    datelog(
      `  The cache engine recomputes the last ${lookback} months (cacheLookbackMonths) on every pass, so its next pass picks these up.`
    )
    return
  }
  datelog(
    `  The cache engine recomputes only the last ${lookback} months (cacheLookbackMonths). To rebuild back to this doc, either:`
  )
  datelog(
    `  - set "cacheLookbackMonths": ${months} in config.json, let start.cache finish one pass, then restore it, or`
  )
  datelog(
    '  - delete the <partition>:00000000_initialized doc from reports_month for each changed partition; the next pass recomputes it from the start.'
  )
}
