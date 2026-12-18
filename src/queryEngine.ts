import { Semaphore } from 'async-mutex'
import nano from 'nano'

import {
  IngestionMonitor,
  LOOP_KEY,
  makeIngestionMonitor,
  postSlackAlert,
  withTimeout
} from './alerts'
import { config } from './config'
import { pagination } from './dbutils'
import { banxa } from './partners/banxa'
import { bitaccess } from './partners/bitaccess'
import { bitrefill } from './partners/bitrefill'
import { bitsofgold } from './partners/bitsofgold'
import { bity } from './partners/bity'
import { bridgeless } from './partners/bridgeless'
import { changehero } from './partners/changehero'
import { changelly } from './partners/changelly'
import { changenow } from './partners/changenow'
import { exolix } from './partners/exolix'
import { foxExchange } from './partners/foxExchange'
import { gebo } from './partners/gebo'
import { godex } from './partners/godex'
import {
  houdini,
  houdinisend,
  houdinistealth,
  houdinistealthsend,
  houdinistealthswapsend
} from './partners/houdini'
import { ioniaGiftCards } from './partners/ioniagiftcard'
import { ioniaVisaRewards } from './partners/ioniavisarewards'
import { kado } from './partners/kado'
import { letsexchange } from './partners/letsexchange'
import { libertyx } from './partners/libertyx'
import { lifi } from './partners/lifi'
import { moonpay } from './partners/moonpay'
import { mptrade, mptradedefi } from './partners/mptrade'
import { nexchange } from './partners/nexchange'
import { nymswap } from './partners/nym'
import { paybis } from './partners/paybis'
import { paytrie } from './partners/paytrie'
import { rango } from './partners/rango'
import { revolut } from './partners/revolut'
import { safello } from './partners/safello'
import { sideshift } from './partners/sideshift'
import { simplex } from './partners/simplex'
import { swapter } from './partners/swapter'
import { swapuz } from './partners/swapuz'
import { switchain } from './partners/switchain'
import { maya, thorchain } from './partners/thorchain'
import { transak } from './partners/transak'
import { wyre } from './partners/wyre'
import { xanpool } from './partners/xanpool'
import { xgram } from './partners/xgram'
import {
  asApp,
  asApps,
  asDisablePartnerQuery,
  asProgressSettings,
  DbTx,
  DisablePartnerQuery,
  ScopedLog,
  StandardTx
} from './types'
import {
  createScopedLog,
  datelog,
  promiseTimeout,
  standardizeNames
} from './util'
import { planTxUpdate } from './util/updateTx'

const nanoDb = nano(config.couchDbFullpath)

const plugins = [
  banxa,
  bitaccess,
  bitsofgold,
  bity,
  bitrefill,
  bridgeless,
  changelly,
  changenow,
  changehero,
  exolix,
  foxExchange,
  gebo,
  godex,
  houdini,
  houdinisend,
  houdinistealth,
  houdinistealthsend,
  houdinistealthswapsend,
  ioniaVisaRewards,
  ioniaGiftCards,
  kado,
  letsexchange,
  libertyx,
  lifi,
  maya,
  moonpay,
  mptrade,
  mptradedefi,
  nexchange,
  nymswap,
  paybis,
  paytrie,
  rango,
  revolut,
  safello,
  sideshift,
  simplex,
  swapter,
  swapuz,
  switchain,
  thorchain,
  transak,
  wyre,
  xanpool,
  xgram
]
const QUERY_FREQ_MS = 60 * 1000
const MAX_CONCURRENT_QUERIES = 3
const BULK_FETCH_SIZE = 500
const snooze: Function = async (ms: number) =>
  await new Promise((resolve: Function) => setTimeout(resolve, ms))
const ALERT_TICK_MS = 60 * 1000
const VOLUME_TIMEOUT_MS = 30 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const volumeSemaphore = new Semaphore(2)

const dbProgress = nanoDb.db.use('reports_progresscache')
const dbTransactions: nano.DocumentScope<StandardTx> = nanoDb.db.use(
  'reports_transactions'
)
const dbApps = nanoDb.db.use('reports_apps')
const dbSettings: nano.DocumentScope<unknown> = nanoDb.db.use(
  'reports_settings'
)

export async function queryEngine(): Promise<void> {
  const { slackWebhookUrl, ...alertSettings } = config.alerts
  const monitor = makeIngestionMonitor(alertSettings)
  // Runs apart from the loop, so that a hung partner query cannot hold
  // alerts back:
  setInterval(() => {
    monitor.tick()
    postSlackAlert(slackWebhookUrl, monitor.drain()).catch(() => {})
  }, ALERT_TICK_MS).unref()

  while (true) {
    await runMonitoredQueryLoop(monitor)
    datelog(`Snoozing for ${QUERY_FREQ_MS} milliseconds`)
    await snooze(QUERY_FREQ_MS)
  }
}

/**
 * Runs one query loop and reports how it ended to the monitor. Never throws,
 * so that a failure such as a Couch outage cannot end the process.
 */
export async function runMonitoredQueryLoop(
  monitor: IngestionMonitor
): Promise<void> {
  monitor.onStart(LOOP_KEY)
  try {
    await runQueryLoop(monitor)
    monitor.onQueryResult(LOOP_KEY, { skipped: false })
  } catch (error) {
    datelog('Query loop failed', error)
    monitor.onQueryResult(LOOP_KEY, { error: String(error), skipped: false })
  }
}

/**
 * Counts the partner's stored transactions in the week before the last day,
 * up to `minWeeklyTxs`, and reports the count to the monitor.
 */
const checkVolume = async (
  monitor: IngestionMonitor,
  key: string
): Promise<void> => {
  const end = Date.now() - DAY_MS
  const query = {
    selector: {
      isoDate: {
        $gte: new Date(end - 7 * DAY_MS).toISOString(),
        $lt: new Date(end).toISOString()
      }
    },
    fields: ['_id'],
    use_index: 'isodate-p',
    limit: config.alerts.minWeeklyTxs
  }
  await volumeSemaphore.runExclusive(async () => {
    try {
      const result = await withTimeout(
        dbTransactions.partitionedFind(key, query),
        VOLUME_TIMEOUT_MS,
        `Volume check timed out for ${key}`
      )
      monitor.onVolume(key, result.docs.length)
    } catch (error) {
      datelog(`Volume check failed for ${key}`, error)
    }
  })
}

/** Queries every partner of every app once. */
async function runQueryLoop(monitor: IngestionMonitor): Promise<void> {
  datelog('Starting query loop...')
  let disablePartnerQuery: DisablePartnerQuery = {
    plugins: {},
    appPartners: {}
  }
  try {
    const disablePartnerQueryDoc = await dbSettings.get('disablePartnerQuery')
    if (disablePartnerQueryDoc != null) {
      disablePartnerQuery = asDisablePartnerQuery(disablePartnerQueryDoc)
    }
  } catch (e) {
    datelog('Error getting disablePartnerQuery', e)
  }
  // get the contents of all reports_apps docs
  const query = {
    selector: {
      appId: { $exists: true }
    },
    limit: 1000000
  }
  const rawApps = await dbApps.find(query)
  const apps = asApps(rawApps.docs)
  // loop over every app
  for (const app of apps) {
    const semaphore = new Semaphore(MAX_CONCURRENT_QUERIES)
    if (config.soloAppIds != null && !config.soloAppIds.includes(app.appId)) {
      continue
    }
    let partnerStatus: string[] = []
    const runPlugins: RunPluginParams[] = []
    let remainingPlugins: RunPluginParams[] = []
    // loop over every pluginId that app uses
    for (const partnerId in app.partnerIds) {
      const pluginId = app.partnerIds[partnerId].pluginId ?? partnerId
      if (config.soloPartnerIds?.includes(partnerId) !== true) {
        if (disablePartnerQuery.plugins[pluginId]) {
          continue
        }
        const appPartnerId = `${app.appId}_${partnerId}`
        if (disablePartnerQuery.appPartners[appPartnerId]) {
          continue
        }
        if (
          config.soloPartnerIds != null &&
          !config.soloPartnerIds.includes(partnerId)
        ) {
          continue
        }
      }
      const runPluginParams: RunPluginParams = { app, partnerId, pluginId }
      runPlugins.push(runPluginParams)
      remainingPlugins.push(runPluginParams)
    }
    const promises: Array<Promise<void>> = []
    const queriedKeys: string[] = []
    for (const runPluginParams of runPlugins) {
      await semaphore.acquire()
      const key = `${app.appId}_${runPluginParams.partnerId}`
      monitor.onStart(key)
      const promise = runPluginDetailed(runPluginParams)
        .then(result => {
          partnerStatus = [...partnerStatus, result.status]
          monitor.onQueryResult(key, result)
          monitor.onInserted(key, result.newDocs)
          if (!result.skipped) queriedKeys.push(key)
        })
        .finally(() => {
          semaphore.release()
          // remove the plugin from the remaining plugins
          remainingPlugins = remainingPlugins.filter(
            plugin => plugin !== runPluginParams
          )
          if (remainingPlugins.length > 0) {
            datelog(
              `REMAINING PLUGINS for ${app.appId}:`,
              remainingPlugins.map(plugin => plugin.partnerId).join(', ')
            )
          }
        })
      promises.push(promise)
    }
    await Promise.all(promises)
    datelog(partnerStatus.join('\n'))

    // Not awaited, so that a slow count cannot delay ingestion:
    for (const key of queriedKeys) {
      if (monitor.takeVolumeCheck(key)) {
        checkVolume(monitor, key).catch(() => {})
      }
    }
  }
}

const filterAddNewTxs = async (
  pluginId: string,
  dbTransactions: nano.DocumentScope<StandardTx>,
  docIds: string[],
  transactions: StandardTx[],
  log: ScopedLog
): Promise<number> => {
  if (docIds.length < 1 || transactions.length < 1) return 0
  const queryResults = await dbTransactions.fetch(
    { keys: docIds },
    { include_docs: true }
  )

  const newDocs: DbTx[] = []
  let newDocCount = 0
  for (const docId of docIds) {
    const queryResult = queryResults.rows.find(
      doc => 'id' in doc && doc.id === docId && doc.doc != null
    )
    const orderId = docId.split(':')[1] ?? ''
    const tx = transactions.find(tx => tx.orderId === orderId)
    if (tx == null) {
      throw new Error(`Cant find tx from docId ${docId}`)
    }

    if (
      queryResult == null ||
      !('doc' in queryResult) ||
      queryResult.doc == null
    ) {
      // Get the full transaction
      const newObj = { _id: docId, _rev: undefined, ...tx }

      // replace all fields with non-standard names
      newObj.depositCurrency = standardizeNames(newObj.depositCurrency)
      newObj.payoutCurrency = standardizeNames(newObj.payoutCurrency)

      log(`[filterAddNewTxs] new doc id: ${newObj._id}`)
      newDocs.push(newObj)
      newDocCount++
    } else {
      // Chain fields this read left unknown keep their stored values, so a
      // degraded run neither counts as a change nor erases a known chain.
      const { tx: updatedTx, changedFields } = planTxUpdate(queryResult.doc, tx)
      if (changedFields.length > 0) {
        const oldStatus = queryResult.doc?.status
        const newStatus = updatedTx.status
        const newObj = {
          _id: docId,
          _rev: queryResult.doc?._rev,
          ...updatedTx
        }
        newDocs.push(newObj)
        log(
          `[filterAddNewTxs] updated doc id: ${
            newObj._id
          } ${oldStatus} -> ${newStatus} [${changedFields.join(', ')}]`
        )
      }
    }
  }

  try {
    await promiseTimeout(
      'pagination',
      pagination(newDocs, dbTransactions, log),
      log
    )
  } catch (e) {
    log.error('[filterAddNewTxs] Error doing bulk transaction insert', e)
    throw e
  }
  return newDocCount
}

/** Stores the transactions and returns how many were not stored before. */
async function insertTransactions(
  transactions: StandardTx[],
  pluginId: string,
  log: ScopedLog
): Promise<number> {
  let newDocCount = 0
  let docIds: string[] = []
  let startIndex = 0
  for (let i = 0; i < transactions.length; i++) {
    const transaction = transactions[i]
    transaction.orderId = transaction.orderId.toLowerCase()
    const key = `${pluginId}:${transaction.orderId}`
    docIds.push(key)

    // Collect a batch of docIds
    if (docIds.length < BULK_FETCH_SIZE) continue

    log(`[insertTransactions] ${startIndex} to ${i} of ${transactions.length}`)
    newDocCount += await filterAddNewTxs(
      pluginId,
      dbTransactions,
      docIds,
      transactions,
      log
    )
    docIds = []
    startIndex = i + 1
  }
  newDocCount += await filterAddNewTxs(
    pluginId,
    dbTransactions,
    docIds,
    transactions,
    log
  )
  return newDocCount
}

interface RunPluginParams {
  app: ReturnType<typeof asApp>
  partnerId: string
  pluginId: string
}

export interface RunPluginResult {
  /** The line logged for the run. */
  status: string
  /** Set when the run threw or the partner returned an error. */
  error?: string
  /** The partner was not queried. */
  skipped: boolean
  /** Transactions this run stored that were not stored before. */
  newDocs: number
}

export async function runPlugin(params: RunPluginParams): Promise<string> {
  const { status } = await runPluginDetailed(params)
  return status
}

export async function runPluginDetailed(
  params: RunPluginParams
): Promise<RunPluginResult> {
  const { app, partnerId, pluginId } = params
  const start = Date.now()
  const log = createScopedLog(app.appId, partnerId)
  let errorText = ''
  let newDocs = 0
  try {
    // obtains function that corresponds to current pluginId
    const plugin = plugins.find(plugin => plugin.pluginId === pluginId)
    // if current plugin is not within the list of partners skip to next
    if (plugin === undefined) {
      errorText = `[runPlugin] ${partnerId} Missing or disabled plugin`
      log(errorText)
      return { status: errorText, skipped: true, newDocs }
    }

    // get progress cache to see where previous query ended
    log(`[runPlugin] Starting with plugin:${pluginId}`)
    const progressCacheFileName = `${app.appId.toLowerCase()}:${partnerId}`
    const out = await dbProgress.get(progressCacheFileName).catch(e => {
      if (e.error != null && e.error === 'not_found') {
        log(`[runPlugin] Previous Progress Record Not Found`)
        return {}
      } else {
        log.error('[runPlugin] Error fetching progress', e)
      }
    })

    // initialize progress settings if unrecognized format
    let progressSettings: ReturnType<typeof asProgressSettings>
    try {
      progressSettings = asProgressSettings(out)
    } catch (e) {
      progressSettings = {
        progressCache: {},
        _id: undefined,
        _rev: undefined
      }
    }

    // set apiKeys and settings for use in partner's function
    const { apiKeys } = app.partnerIds[partnerId]
    const settings = progressSettings.progressCache
    log(`[runPlugin] Querying`)
    // run the plugin function
    const result = await promiseTimeout(
      'queryFunc',
      plugin.queryFunc({
        apiKeys,
        settings,
        log
      }),
      log
    )
    if (result.error == null) {
      log(`[runPlugin] Successful query`)
    }

    newDocs = await promiseTimeout(
      'insertTransactions',
      insertTransactions(result.transactions, `${app.appId}_${partnerId}`, log),
      log
    ).catch(e => {
      throw new Error(`Error inserting transactions: ${String(e)}`)
    })
    progressSettings.progressCache = result.settings
    progressSettings._id = progressCacheFileName

    // Attempt to insert progress with retry on conflict
    const maxAttempts = 2
    let attempt = 0
    while (attempt < maxAttempts) {
      attempt++
      try {
        await promiseTimeout(
          `dbProgress.insert (attempt ${attempt})`,
          dbProgress.insert(progressSettings),
          log
        )
        break
      } catch (e) {
        const err: any = e
        const isConflict = err.statusCode === 409 || err.error === 'conflict'
        if (isConflict && attempt < maxAttempts) {
          log(`[runPlugin] Document conflict detected, re-reading and retrying`)
          const updatedDoc = await dbProgress.get(progressCacheFileName)
          progressSettings._rev = updatedDoc._rev
          continue
        }
        throw new Error(`Error inserting progress: ${String(e)}`)
      }
    }
    if (result.error != null) {
      errorText = `[runPlugin] ${partnerId} Error: ${result.error}`
      log.error(errorText)
      return { status: errorText, error: result.error, skipped: false, newDocs }
    }

    // Returning a successful completion message
    const completionTime = (Date.now() - start) / 1000
    const successfulCompletionMessage = `[runPlugin] ${partnerId} Successful update in ${completionTime} seconds.`
    log(successfulCompletionMessage)
    return { status: successfulCompletionMessage, skipped: false, newDocs }
  } catch (e) {
    errorText = `[runPlugin] ${partnerId} Error: ${String(e)}`
    log.error(errorText)
    return { status: errorText, error: String(e), skipped: false, newDocs }
  }
}
