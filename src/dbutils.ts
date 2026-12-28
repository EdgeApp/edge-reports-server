import {
  asArray,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString
} from 'cleaners'
import nano from 'nano'

import { config } from './config'
import {
  AnalyticsResult,
  asCacheQuery,
  asProgressSettings,
  ScopedLog
} from './types'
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

/**
 * Writes documents in batches. Throws after the last batch if the database
 * refused any document, such as one that changed since it was read. The error
 * holds the count and the first cause, and the caller logs it.
 */
export const pagination = async <T>(
  txArray: any[],
  partition: Pick<nano.DocumentScope<T>, 'bulk'>,
  log: ScopedLog
): Promise<void> => {
  let numErrors = 0
  let firstError: string | undefined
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
        numErrors++
        firstError = firstError ?? `${doc.id}: ${doc.error}`
      }
    }
  }
  if (firstError != null) {
    throw new Error(
      `${numErrors} document(s) were not written, first ${firstError}`
    )
  }
}

const asNanoError = asObject({ error: asString })

/**
 * Reads a partner's saved progress, which is empty before its first run. Throws
 * if the read fails or the record is malformed, since a run without its progress
 * would start from the beginning and then save over the record.
 */
export const fetchProgress = async (
  database: Pick<nano.DocumentScope<unknown>, 'get'>,
  progressId: string,
  log: ScopedLog
): Promise<ReturnType<typeof asProgressSettings>> => {
  try {
    return asProgressSettings(await database.get(progressId))
  } catch (error) {
    if (asMaybe(asNanoError)(error)?.error !== 'not_found') {
      throw new Error(`Error fetching progress: ${String(error)}`)
    }
    log(`[runPlugin] Previous Progress Record Not Found`)
    return { _id: undefined, _rev: undefined, progressCache: {} }
  }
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
