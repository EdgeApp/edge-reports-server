import { Semaphore } from 'async-mutex'
import { asMaybe, asObject, asValue } from 'cleaners'
import nano from 'nano'

import { IngestionMonitor, LOOP_KEY, QueryOutcome } from './alerts'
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
  datelogError,
  getStackFrames,
  promiseTimeout,
  redactError,
  standardizeNames,
  wrapError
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
const VOLUME_TIMEOUT_MS = 30 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const volumeSemaphore = new Semaphore(2)
/** `<appId>_<partnerId>` keys already logged as having no plugin. */
const missingPluginKeys = new Set<string>()

const dbProgress = nanoDb.db.use('reports_progresscache')
const dbTransactions: nano.DocumentScope<StandardTx> = nanoDb.db.use(
  'reports_transactions'
)
/** Gives up on a slow request, which also ends the query on the Couch side. */
const dbVolume = nano({
  url: config.couchDbFullpath,
  requestDefaults: { timeout: VOLUME_TIMEOUT_MS }
}).use<StandardTx>('reports_transactions')
const dbApps = nanoDb.db.use('reports_apps')
const dbSettings: nano.DocumentScope<unknown> = nanoDb.db.use(
  'reports_settings'
)

/** Runs query loops forever, reporting to the monitor. */
export async function queryEngine(monitor: IngestionMonitor): Promise<void> {
  while (true) {
    await runMonitoredQueryLoop(monitor)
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
  const outcome = await runQueryLoop(monitor).then(
    () => ({ skipped: false }),
    (e: unknown) => ({
      error: String(e),
      stack: getStackFrames(e),
      skipped: false
    })
  )
  reportResult(monitor, LOOP_KEY, outcome)
}

const reportResult = (
  monitor: IngestionMonitor,
  key: string,
  outcome: QueryOutcome
): void => {
  const line = monitor.onQueryResult(key, outcome)
  if (line == null) return
  if (outcome.error == null) datelog(line)
  else if (outcome.stack == null) datelogError(line)
  else datelogError(`${line}\n${outcome.stack}`)
}

/**
 * Counts the partner's stored transactions in the week before the last day,
 * up to `limit`, and reports the count to the monitor. Never throws.
 */
const checkVolume = async (
  monitor: IngestionMonitor,
  key: string,
  limit: number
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
    limit
  }
  await volumeSemaphore.runExclusive(async () => {
    try {
      const result = await dbVolume.partitionedFind(key, query)
      const line = monitor.onVolume(key, result.docs.length)
      if (line != null) datelog(line)
    } catch (e) {
      const line = monitor.onVolumeError(key, String(e))
      if (line != null) datelogError(line)
    }
  })
}

/** Couch names a missing document in the `error` field of what nano throws. */
const asNotFoundError = asObject({ error: asValue('not_found') })
const isNotFound = (error: unknown): boolean =>
  asMaybe(asNotFoundError)(error) != null

/** Reads which partners are switched off. A missing document means none. */
const getDisablePartnerQuery = async (): Promise<DisablePartnerQuery> => {
  try {
    return asDisablePartnerQuery(await dbSettings.get('disablePartnerQuery'))
  } catch (e) {
    if (isNotFound(e)) return { plugins: {}, appPartners: {} }
    throw wrapError('Cannot read disablePartnerQuery', e)
  }
}

/** Queries every partner of every app once. */
async function runQueryLoop(monitor: IngestionMonitor): Promise<void> {
  const disablePartnerQuery = await getDisablePartnerQuery()
  // get the contents of all reports_apps docs
  const query = {
    selector: {
      appId: { $exists: true }
    },
    limit: 1000000
  }
  const rawApps = await dbApps.find(query)
  const apps: Array<ReturnType<typeof asApp>> = []
  for (const rawApp of rawApps.docs) {
    const key = `reports_apps/${rawApp._id}`
    try {
      apps.push(asApp(rawApp))
      reportResult(monitor, key, { skipped: false })
    } catch (e) {
      // One malformed app must not stop the others. The cleaner's message
      // quotes the value it refused, which can be a misplaced API key.
      const error = String(e).replace(/, got [^]*?( at [.[]\S*)?$/, '$1')
      reportResult(monitor, key, { error, skipped: false })
    }
  }
  // loop over every app
  for (const app of apps) {
    const semaphore = new Semaphore(MAX_CONCURRENT_QUERIES)
    if (config.soloAppIds != null && !config.soloAppIds.includes(app.appId)) {
      continue
    }
    const runPlugins: RunPluginParams[] = []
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
      runPlugins.push({ app, partnerId, pluginId })
    }
    const promises: Array<Promise<void>> = []
    for (const runPluginParams of runPlugins) {
      await semaphore.acquire()
      const key = `${app.appId}_${runPluginParams.partnerId}`
      monitor.onStart(key)
      const promise = runPluginDetailed(runPluginParams)
        .then(result => {
          reportResult(monitor, key, result)
          if (result.skipped) return
          monitor.onInserted(key, result.newDocs)
          const limit = monitor.takeVolumeCheck(key)
          if (limit == null) return
          // Not awaited, so that a slow count cannot delay ingestion:
          checkVolume(monitor, key, limit).catch((e: unknown) =>
            datelogError(redactError(String(e)))
          )
        })
        .finally(() => semaphore.release())
      promises.push(promise)
    }
    await Promise.all(promises)
  }
}

interface InsertResult {
  /** Transactions stored that were not stored before. */
  newDocs: number
  /** Transactions Couch refused to store. */
  refusedDocs: number
}

const filterAddNewTxs = async (
  pluginId: string,
  dbTransactions: nano.DocumentScope<StandardTx>,
  docIds: string[],
  transactions: StandardTx[],
  log: ScopedLog
): Promise<InsertResult> => {
  if (docIds.length < 1 || transactions.length < 1) {
    return { newDocs: 0, refusedDocs: 0 }
  }
  const queryResults = await dbTransactions.fetch(
    { keys: docIds },
    { include_docs: true }
  )

  const newDocs: DbTx[] = []
  const newDocIds = new Set<string>()
  // An order listed twice would conflict with itself and look refused
  for (const docId of new Set(docIds)) {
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
      newDocIds.add(docId)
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
    const refusedIds = await promiseTimeout(
      'pagination',
      pagination(newDocs, dbTransactions, log),
      log
    )
    for (const id of refusedIds) newDocIds.delete(id)
    return { newDocs: newDocIds.size, refusedDocs: refusedIds.length }
  } catch (e) {
    log.error('[filterAddNewTxs] Error doing bulk transaction insert', e)
    throw e
  }
}

async function insertTransactions(
  transactions: StandardTx[],
  pluginId: string,
  log: ScopedLog
): Promise<InsertResult> {
  const total: InsertResult = { newDocs: 0, refusedDocs: 0 }
  const insertBatch = async (docIds: string[]): Promise<void> => {
    const batch = await filterAddNewTxs(
      pluginId,
      dbTransactions,
      docIds,
      transactions,
      log
    )
    total.newDocs += batch.newDocs
    total.refusedDocs += batch.refusedDocs
  }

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
    await insertBatch(docIds)
    docIds = []
    startIndex = i + 1
  }
  await insertBatch(docIds)
  return total
}

interface RunPluginParams {
  app: ReturnType<typeof asApp>
  partnerId: string
  pluginId: string
}

export interface RunPluginResult {
  /** One line on how the run ended. */
  status: string
  /** Set when the run threw or the partner returned an error. */
  error?: string
  /** Where the error was thrown, when the run threw. */
  stack?: string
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
  const partnerKey = `${app.appId}_${partnerId}`
  let errorText = ''
  let newDocs = 0
  try {
    // obtains function that corresponds to current pluginId
    const plugin = plugins.find(plugin => plugin.pluginId === pluginId)
    // if current plugin is not within the list of partners skip to next
    if (plugin === undefined) {
      errorText = `[runPlugin] ${partnerId} Missing or disabled plugin`
      if (!missingPluginKeys.has(partnerKey)) log(errorText)
      missingPluginKeys.add(partnerKey)
      return { status: errorText, skipped: true, newDocs }
    }
    missingPluginKeys.delete(partnerKey)

    // get progress cache to see where previous query ended
    log(`[runPlugin] Starting with plugin:${pluginId}`)
    const progressCacheFileName = `${app.appId.toLowerCase()}:${partnerId}`
    const out = await dbProgress
      .get(progressCacheFileName)
      .catch((e: unknown) => {
        if (isNotFound(e)) {
          log(`[runPlugin] Previous Progress Record Not Found`)
          return { progressCache: {} }
        }
        // Starting over from empty progress would re-query the full history
        throw wrapError('Error fetching progress', e)
      })

    let progressSettings: ReturnType<typeof asProgressSettings>
    try {
      progressSettings = asProgressSettings(out)
    } catch (e) {
      throw wrapError('Malformed progress document', e)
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

    const inserted = await promiseTimeout(
      'insertTransactions',
      insertTransactions(result.transactions, partnerKey, log),
      log
    ).catch((e: unknown) => {
      throw wrapError('Error inserting transactions', e)
    })
    newDocs = inserted.newDocs
    if (inserted.refusedDocs > 0) {
      // Saving progress would skip the refused transactions for good
      const refusal = `Couch refused ${inserted.refusedDocs} transaction(s), progress is held`
      throw new Error(
        result.error == null ? refusal : `${refusal}; ${result.error}`
      )
    }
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
        throw wrapError('Error inserting progress', e)
      }
    }
    if (result.error != null) {
      const error = redactError(result.error)
      errorText = `[runPlugin] ${partnerId} Error: ${error}`
      return { status: errorText, error, skipped: false, newDocs }
    }

    // Returning a successful completion message
    const completionTime = (Date.now() - start) / 1000
    const successfulCompletionMessage = `[runPlugin] ${partnerId} Successful update in ${completionTime} seconds.`
    log(successfulCompletionMessage)
    return { status: successfulCompletionMessage, skipped: false, newDocs }
  } catch (e) {
    const error = redactError(String(e))
    errorText = `[runPlugin] ${partnerId} Error: ${error}`
    const stack = getStackFrames(e)
    return { status: errorText, error, stack, skipped: false, newDocs }
  }
}
