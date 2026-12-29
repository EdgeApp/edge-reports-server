import { asArray, asNumber, asObject, asOptional, asString } from 'cleaners'
import nano from 'nano'

import { config } from './config'
import { AnalyticsResult, asCacheQuery, ScopedLog } from './types'
import { promiseTimeout } from './util'

const BATCH_ADVANCE = 100
const SIX_DAYS_IN_SECONDS = 6 * 24 * 60 * 60

export const asDbReq = asObject({
  docs: asArray(
    asObject({
      orderId: asString,
      depositCurrency: asString,
      payoutCurrency: asString,
      depositChainPluginId: asOptional(asString),
      payoutChainPluginId: asOptional(asString),
      timestamp: asNumber,
      usdValue: asNumber,
      revenueUsd: asOptional(asNumber)
    })
  )
})

export type DbReq = ReturnType<typeof asDbReq>

/** Stores the documents in batches and returns the ids Couch refused. */
export const pagination = async <T>(
  txArray: any[],
  partition: nano.DocumentScope<T>,
  log: ScopedLog
): Promise<string[]> => {
  const refusedIds: string[] = []
  for (let offset = 0; offset < txArray.length; offset += BATCH_ADVANCE) {
    let advance = BATCH_ADVANCE
    if (offset + BATCH_ADVANCE > txArray.length) {
      advance = txArray.length - offset
    }
    const docs = await promiseTimeout(
      'partition.bulk',
      partition.bulk({
        docs: txArray.slice(offset, offset + advance)
      }),
      log
    )
    log(`[pagination] Processed ${offset + advance} txArray.`)
    for (const doc of docs) {
      if (doc.error != null) {
        log.error(
          `[pagination] There was an error in the batch ${doc.error}.  id: ${doc.id}. revision: ${doc.rev}`
        )
        refusedIds.push(doc.id)
      }
    }
  }
  if (refusedIds.length > 0) {
    log.error(`[pagination] total errors: ${refusedIds.length}`)
  }
  return refusedIds
}

export const cacheAnalytic = async (
  start: number,
  end: number,
  appId: string,
  partnerIds: string[],
  timePeriod: string
): Promise<any> => {
  const nanoDb = nano(config.couchDbFullpath)
  const reportsHour = nanoDb.use('reports_hour')
  const reportsDay = nanoDb.use('reports_day')
  const reportsMonth = nanoDb.use('reports_month')
  const timePeriods: string[] = []
  if (timePeriod.includes('hour')) timePeriods.push('hour')
  if (timePeriod.includes('day')) timePeriods.push('day')
  if (timePeriod.includes('month')) timePeriods.push('month')
  const analyticResultArray: AnalyticsResult[] = []
  for (const partnerId of partnerIds) {
    const analyticResult: AnalyticsResult = {
      start,
      end,
      app: appId,
      partnerId,
      result: { hour: [], day: [], month: [], numAllTxs: 0 }
    }
    let startForDayTimePeriod
    for (timePeriod of timePeriods) {
      let database
      if (timePeriod === 'hour') database = reportsHour
      else if (timePeriod === 'day') {
        database = reportsDay
        startForDayTimePeriod = start - SIX_DAYS_IN_SECONDS
      } else {
        database = reportsMonth
      }
      const query = {
        selector: {
          usdValue: { $gte: 0 },
          timestamp: { $gte: startForDayTimePeriod ?? start, $lt: end }
        },
        use_index: 'timestamp-p',
        sort: ['timestamp'],
        limit: 1000000
      }
      try {
        const appAndPluginId = `${appId}_${partnerId}`
        const result = await database.partitionedFind(appAndPluginId, query)
        const cacheResults = asCacheQuery(result)
        analyticResult.result[timePeriod] = cacheResults.docs.map(cacheObj => {
          analyticResult.result.numAllTxs += cacheObj.numTxs
          return {
            start: cacheObj.timestamp,
            usdValue: cacheObj.usdValue,
            numTxs: cacheObj.numTxs,
            revenueUsd: cacheObj.revenueUsd,
            isoDate: new Date(cacheObj.timestamp).toISOString(),
            currencyCodes: cacheObj.currencyCodes,
            currencyPairs: cacheObj.currencyPairs,
            chainedPairs: cacheObj.chainedPairs
          }
        })
        console.time(`${partnerId} ${timePeriod} cache fetched`)
        console.timeEnd(`${partnerId} ${timePeriod} cache fetched`)
      } catch (e) {
        console.log(e)
        return `Internal server error.`
      }
    }
    analyticResult.result.numAllTxs /= timePeriods.length
    analyticResultArray.push(analyticResult)
  }
  return analyticResultArray
}
