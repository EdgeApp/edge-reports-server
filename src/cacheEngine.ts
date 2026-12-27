import nano from 'nano'

import { getAnalytics } from './apiAnalytics'
import { config } from './config'
import { asDbReq } from './dbutils'
import { asApps } from './types'
import {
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

const TIME_PERIODS = ['hour', 'day', 'month']
const birthdayStart = getStartOfMonthsAgo(
  new Date('2017-01Z').toISOString(),
  0
).toISOString()

/**
 * True if the month cache still counts transactions in this range.
 *
 * The month database is the last one written for a block, so it shows whether
 * the block's day and hour documents may hold volume too.
 */
export async function hasCachedVolume(
  reportsMonth: Pick<nano.DocumentScope<unknown>, 'partitionedFind'>,
  appAndPartnerId: string,
  tsStart: number,
  tsEnd: number
): Promise<boolean> {
  const { docs } = await reportsMonth.partitionedFind(appAndPartnerId, {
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

export async function cacheEngine(): Promise<void> {
  datelog('Starting Cache Engine')
  console.time('cacheEngine')

  const reportsApps = nanoDb.use('reports_apps')
  const reportsTransactions = nanoDb.use('reports_transactions')
  const reportsHour = nanoDb.use('reports_hour')
  const reportsDay = nanoDb.use('reports_day')
  const reportsMonth = nanoDb.use('reports_month')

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

        for (
          let localStart: string = start;
          localStart < end;
          localStart = getStartOfMonthsFromNow(
            localStart,
            CACHE_UPDATE_BLOCK_MONTHS
          ).toISOString()
        ) {
          const localEnd = getStartOfMonthsFromNow(
            localStart,
            CACHE_UPDATE_BLOCK_MONTHS
          ).toISOString()

          const tsStart = new Date(localStart).getTime() / 1000
          const tsEnd = new Date(localEnd).getTime() / 1000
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

          let data
          let isStale = false
          try {
            datelog('find txs', appAndPartnerId, localStart, localEnd)
            data = await reportsTransactions.partitionedFind(
              appAndPartnerId,
              query
            )
            // A block loses its last complete transaction when an order is
            // refunded. Its cached volume then has to be rewritten as zero.
            if (data.docs.length === 0) {
              isStale = await hasCachedVolume(
                reportsMonth,
                appAndPartnerId,
                tsStart,
                tsEnd
              )
            }
          } catch (e) {
            datelog('Error fetching transactions', e)
            console.error(e)
            break
          }

          const dbReq = asDbReq(data)
          const dbTxs = dbReq.docs

          if (dbTxs.length === 0 && !isStale) continue

          const analytic = getAnalytics(
            dbTxs,
            tsStart,
            tsEnd,
            app.appId,
            appAndPartnerId,
            TIME_PERIODS.join(',')
          )
          const { result } = analytic
          if (result == null) continue
          for (const timePeriod of TIME_PERIODS) {
            // Create cache docs. The analytics include a bucket at the end time,
            // which belongs to the next block. Writing it here would zero that
            // block's first month, and hasCachedVolume would then miss it.
            const buckets = result[timePeriod].filter(
              bucket => bucket.start < tsEnd
            )
            const cacheResult = buckets.map(bucket => {
              return {
                _id: `${app.appId}_${partnerId}:${bucket.isoDate}`,
                timestamp: bucket.start,
                usdValue: bucket.usdValue,
                numTxs: bucket.numTxs,
                revenueUsd: bucket.revenueUsd,
                currencyCodes: bucket.currencyCodes,
                currencyPairs: bucket.currencyPairs,
                chainedPairs: bucket.chainedPairs
              }
            })
            try {
              let database
              if (timePeriod === 'hour') database = reportsHour
              else if (timePeriod === 'day') database = reportsDay
              else {
                database = reportsMonth
              }
              // Fetch existing _revs of cache
              if (localStart !== birthdayStart) {
                const documentIds = cacheResult.map(cache => {
                  return cache._id
                })
                const _revs = await database.fetchRevs({ keys: documentIds })
                for (let i = 0; i < _revs.rows.length; i++) {
                  if (
                    _revs.rows[i].error == null &&
                    _revs.rows[i].value.deleted !== true
                  ) {
                    cacheResult[i]._rev = _revs.rows[i].value.rev
                  }
                }
              }

              datelog(
                `Update cache db ${timePeriod} cache for ${app.appId}_${partnerId}. length = ${cacheResult.length}`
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
                await database.bulk({ docs })
              }

              datelog(
                `Finished updating ${timePeriod} ${localStart} ${localEnd} cache for ${app.appId}_${partnerId}`
              )
            } catch (e) {
              datelog('Error doing bulk cache update', e)
              throw e
            }
          }
        }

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
