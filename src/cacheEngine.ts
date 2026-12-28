import { asBoolean, asObject, asOptional, asString } from 'cleaners'
import nano from 'nano'

import { getAnalytics } from './apiAnalytics'
import { config } from './config'
import { asDbReq } from './dbutils'
import { asApps } from './types'
import {
  createScopedLog,
  datelog,
  getStartOfMonthsAgo,
  getStartOfMonthsFromNow,
  snooze
} from './util'

const CACHE_UPDATE_LOOKBACK_MONTHS = config.cacheLookbackMonths ?? 3

const BULK_WRITE_SIZE = 50
const UPDATE_FREQUENCY_MS = 1000 * 60 * 30
const CACHE_UPDATE_BLOCK_MONTHS = 3

const nanoDb = nano(config.couchDbFullpath)

/** A revision lookup. A document that does not exist has no value. */
const asRevRow = asObject({
  value: asOptional(asObject({ rev: asString, deleted: asOptional(asBoolean) }))
})

const TIME_PERIODS = ['hour', 'day', 'month'] as const
const birthdayStart = getStartOfMonthsAgo(
  new Date('2017-01Z').toISOString(),
  0
).toISOString()

/**
 * True if this cache database still counts transactions in this range.
 */
export async function hasCachedVolume(
  database: Pick<nano.DocumentScope<unknown>, 'partitionedFind'>,
  appAndPartnerId: string,
  tsStart: number,
  tsEnd: number
): Promise<boolean> {
  const { docs } = await database.partitionedFind(appAndPartnerId, {
    selector: {
      numTxs: { $gt: 0 },
      timestamp: { $gte: tsStart, $lt: tsEnd }
    },
    fields: ['_id'],
    use_index: 'timestamp-p',
    sort: ['timestamp'],
    limit: 1
  })
  return docs.length > 0
}

interface CacheDoc {
  _id: string
  _rev?: string
  timestamp: number
  usdValue: number
  numTxs: number
  revenueUsd?: number
  currencyCodes: { [currencyCode: string]: number }
  currencyPairs: { [currencyPair: string]: number }
  chainedPairs?: { [currencyPair: string]: number }
}

/** The databases a cache update uses. Tests replace them. */
export interface CacheDatabases {
  transactions: Pick<nano.DocumentScope<unknown>, 'partitionedFind'>
  hour: CacheDatabase
  day: CacheDatabase
  month: CacheDatabase
}
type CacheDatabase = Pick<
  nano.DocumentScope<unknown>,
  'bulk' | 'fetchRevs' | 'partitionedFind'
>

/**
 * Rebuilds one block of a partner's hour, day and month cache.
 *
 * Throws at the first failure, which can leave volume in only some of the
 * caches. The next run tries the block again.
 */
export async function updateCacheBlock(
  databases: CacheDatabases,
  appId: string,
  partnerId: string,
  block: { tsStart: number; tsEnd: number }
): Promise<void> {
  const { tsStart, tsEnd } = block
  const appAndPartnerId = `${appId}_${partnerId}`
  const localStart = new Date(tsStart * 1000).toISOString()
  const localEnd = new Date(tsEnd * 1000).toISOString()

  const query = {
    selector: {
      status: { $eq: 'complete' },
      usdValue: { $gte: 0 },
      timestamp: { $gte: tsStart, $lt: tsEnd }
    },
    fields: [
      'orderId',
      'depositCurrency',
      'payoutCurrency',
      'depositChainPluginId',
      'payoutChainPluginId',
      'timestamp',
      'usdValue',
      'revenueUsd'
    ],
    use_index: 'timestamp-p',
    sort: ['timestamp'],
    limit: 1000000
  }

  datelog('find txs', appAndPartnerId, localStart, localEnd)
  const data = await databases.transactions.partitionedFind(
    appAndPartnerId,
    query
  )
  const dbTxs = asDbReq(data).docs

  // A block loses its last complete transaction when an order is refunded. Its
  // cached volume then has to be rewritten as zero. All three caches are
  // checked, since a failed write can leave volume in only one of them.
  if (
    dbTxs.length === 0 &&
    !(await hasCachedVolume(
      databases.month,
      appAndPartnerId,
      tsStart,
      tsEnd
    )) &&
    !(await hasCachedVolume(databases.day, appAndPartnerId, tsStart, tsEnd)) &&
    !(await hasCachedVolume(databases.hour, appAndPartnerId, tsStart, tsEnd))
  ) {
    return
  }

  const analytic = getAnalytics(
    dbTxs,
    tsStart,
    tsEnd,
    appId,
    appAndPartnerId,
    TIME_PERIODS.join(',')
  )
  const { result } = analytic
  if (result == null) return
  for (const timePeriod of TIME_PERIODS) {
    // Create cache docs. The analytics include a bucket at the end time,
    // which belongs to the next block. Writing it here would zero that
    // block's first hour, day and month.
    const buckets = result[timePeriod].filter(bucket => bucket.start < tsEnd)
    const cacheResult = buckets.map(bucket => {
      const doc: CacheDoc = {
        _id: `${appAndPartnerId}:${bucket.isoDate}`,
        timestamp: bucket.start,
        usdValue: bucket.usdValue,
        numTxs: bucket.numTxs,
        revenueUsd: bucket.revenueUsd,
        currencyCodes: bucket.currencyCodes,
        currencyPairs: bucket.currencyPairs,
        chainedPairs: bucket.chainedPairs
      }
      return doc
    })
    const database = databases[timePeriod]
    // Fetch existing _revs of cache
    const documentIds = cacheResult.map(cache => {
      return cache._id
    })
    const _revs = await database.fetchRevs({ keys: documentIds })
    for (let i = 0; i < _revs.rows.length; i++) {
      const { value } = asRevRow(_revs.rows[i])
      if (value != null && value.deleted !== true) {
        cacheResult[i]._rev = value.rev
      }
    }

    datelog(
      `Update cache db ${timePeriod} cache for ${appAndPartnerId}. length = ${cacheResult.length}`
    )

    for (
      let writeStart = 0;
      writeStart < cacheResult.length;
      writeStart += BULK_WRITE_SIZE
    ) {
      const writeEnd =
        writeStart + BULK_WRITE_SIZE > cacheResult.length
          ? cacheResult.length
          : writeStart + BULK_WRITE_SIZE
      // datelog(`Bulk writing docs ${start} to ${end - 1}`)
      const docs = cacheResult.slice(writeStart, writeEnd)
      datelog(
        `Bulk writing docs ${writeStart} to ${writeEnd} of ${cacheResult.length.toString()}`
      )
      const results = await database.bulk({ docs })
      const failures = results.filter(result => result.error != null)
      if (failures.length > 0) {
        // Names no document, so that blocks failing the same way read the same
        throw new Error(
          `Some ${timePeriod} documents were not written: ${failures[0].error}`
        )
      }
    }

    datelog(
      `Finished updating ${timePeriod} ${localStart} ${localEnd} cache for ${appAndPartnerId}`
    )
  }
}

/**
 * Rebuilds a partner's cache block by block. A block that fails does not hold up
 * the others, and each cause is logged once with the number of blocks it hit.
 * Returns true if every block was updated.
 */
export async function updatePartnerCache(
  databases: CacheDatabases,
  appId: string,
  partnerId: string,
  start: string,
  end: string
): Promise<boolean> {
  const failures = new Map<
    string,
    { count: number; firstStart: string; stack: string }
  >()
  let localStart = start
  while (localStart < end) {
    const localEnd = getStartOfMonthsFromNow(
      localStart,
      CACHE_UPDATE_BLOCK_MONTHS
    ).toISOString()
    try {
      await updateCacheBlock(databases, appId, partnerId, {
        tsStart: new Date(localStart).getTime() / 1000,
        tsEnd: new Date(localEnd).getTime() / 1000
      })
    } catch (error) {
      const cause = String(error)
      const stack = error instanceof Error ? error.stack ?? cause : cause
      const failure = failures.get(cause) ?? {
        count: 0,
        firstStart: localStart,
        stack
      }
      failure.count++
      failures.set(cause, failure)
    }
    localStart = localEnd
  }
  const log = createScopedLog(appId, partnerId)
  for (const { count, firstStart, stack } of Array.from(failures.values())) {
    // A database error holds its whole request, so only the stack is logged
    log.error(
      `Failed to update ${count} cache block(s), first from ${firstStart}`,
      stack
    )
  }
  return failures.size === 0
}

export async function cacheEngine(): Promise<void> {
  datelog('Starting Cache Engine')
  console.time('cacheEngine')

  const reportsApps = nanoDb.use('reports_apps')
  const reportsMonth = nanoDb.use('reports_month')
  const databases: CacheDatabases = {
    transactions: nanoDb.use('reports_transactions'),
    hour: nanoDb.use('reports_hour'),
    day: nanoDb.use('reports_day'),
    month: reportsMonth
  }

  while (true) {
    let start: string
    const now = new Date().toISOString()
    const end = getStartOfMonthsFromNow(now, 1).toISOString()

    const query = {
      selector: {
        appId: { $exists: true }
      },
      limit: 1000000
    }
    const rawApps = await reportsApps.find(query)
    const apps = asApps(rawApps.docs)
    for (const app of apps) {
      if (config.soloAppIds != null && !config.soloAppIds.includes(app.appId)) {
        continue
      }
      const partnerIds = Object.keys(app.partnerIds)

      for (const partnerId of partnerIds) {
        if (
          config.soloPartnerIds != null &&
          !config.soloPartnerIds.includes(partnerId)
        ) {
          continue
        }

        const appAndPartnerId = `${app.appId}_${partnerId}`
        const initializedDocId = `${appAndPartnerId}:00000000_initialized`

        try {
          await reportsMonth.get(initializedDocId)
          start = getStartOfMonthsAgo(
            now,
            CACHE_UPDATE_LOOKBACK_MONTHS
          ).toISOString()
        } catch (e) {
          start = birthdayStart
        }

        const isUpdated = await updatePartnerCache(
          databases,
          app.appId,
          partnerId,
          start,
          end
        )
        // Without the marker, the next run covers the whole history again
        if (!isUpdated) continue

        try {
          await reportsMonth.get(initializedDocId)
          datelog(`${initializedDocId} Cache Update Complete`)
        } catch {
          try {
            await reportsMonth.insert({ _id: initializedDocId }).then(() => {
              datelog(`${initializedDocId} Initialized Marker Created`)
            })
          } catch {
            datelog(`${initializedDocId} Initialized Marker Creation Failed`)
          }
        }
      }
    }
    console.timeEnd('cacheEngine')
    await snooze(UPDATE_FREQUENCY_MS)
  }
}
