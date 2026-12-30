import {
  asArray,
  asDate,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue
} from 'cleaners'
import { Response } from 'node-fetch'

import {
  FiatPaymentType,
  PartnerPlugin,
  PluginParams,
  PluginResult,
  ScopedLog,
  StandardTx
} from '../types'
import { fetchWithBackoff, retryFetch, snooze, TransientError } from '../util'
import { getSimplexAsset } from './simplexCodes'

const REPORTING_URL =
  'https://backend-wallet-api.simplexcc.com/reporting/v1/payments'
const API_START_DATE = new Date('2020-08-10T00:00:00.000Z').getTime() / 1000
// The API filters by creation date, so a refund is only seen while its payment
// is inside this range. Shorter than a window, so a normal run is one query.
const QUERY_LOOKBACK = 60 * 60 * 24 * 28 // 28 days
const QUERY_WINDOW = 60 * 60 * 24 * 30 // 30 days
// Bounds a catch-up run (about 3 months) so that a long backlog saves progress
// in steps instead of holding every payment and the app's query cycle at once.
// It counts only once a payment has been converted: ending a run on nothing but
// skipped payments would hold progress there and never reach the newer ones.
const MAX_WINDOWS_PER_RUN = 3
const LIMIT = 100
// Bounds both the response and its body. A connection cut partway through a body
// otherwise never settles, which would hold the app's whole query loop.
const REQUEST_TIMEOUT_MS = 1000 * 60
// The query engine drops a run's payments after 5 minutes. No request starts
// after this limit, which leaves room for the last one and its body to time out.
const RUN_LIMIT_MS = 1000 * 60 * 3
const MAX_NAMED_IDS = 10
const MAX_REPEATED_ERROR_LENGTH = 100
const NO_ID = 'no payment_id'
const NO_KEY = 'No apiKey is set, nothing was queried'

/** Accepts numeric strings too, which Simplex's transactions API sends. */
const asAmount = (raw: unknown): number => {
  const isText = typeof raw === 'string' && raw.trim() !== ''
  const amount = isText ? Number(raw) : asNumber(raw)
  if (!Number.isFinite(amount)) throw new TypeError('Expected an amount')
  return amount
}

/** Treats a blank string as missing. */
const asOptionalText = (raw: unknown): string | undefined => {
  const text = asOptional(asString)(raw)?.trim()
  return text === '' ? undefined : text
}

const asText = (raw: unknown): string => {
  const text = asOptionalText(raw)
  if (text == null) throw new TypeError('Expected text')
  return text
}

const asSimplexStatus = asValue('approved', 'refunded')

const asSimplexPayment = asObject({
  payment_id: asString,
  created_at: asDate,
  payment_status: asSimplexStatus,
  blockchain_txn_id: asOptionalText,
  payment_method: asOptionalText,
  fiat_total: asObject({
    amount: asAmount,
    amount_usd: asAmount,
    currency: asText
  }),
  crypto_total: asObject({
    amount: asAmount,
    currency: asText
  }),
  references: asOptional(
    asObject({
      order_id: asOptionalText
    })
  ),
  country: asOptionalText
})
type SimplexPayment = ReturnType<typeof asSimplexPayment>

/** Reads what a report needs from a row that may not convert. */
const asRowSummary = asObject({
  payment_id: asMaybe(asOptionalText),
  payment_status: asMaybe(asString),
  created_at: asMaybe(asDate)
})
type RowSummary = ReturnType<typeof asRowSummary>

/** The retired API could leave an amount blank, which counts as 0. */
const asLegacyAmount = (raw: unknown): number =>
  asString(raw).trim() === '' ? 0 : asAmount(raw)

/**
 * A row from Simplex's retired transactions API. Documents stored before the
 * switch keep this shape as their `rawTx`, and scripts reprocess them.
 */
const asLegacySimplexTx = asObject({
  amount_usd: asLegacyAmount,
  amount_crypto: asLegacyAmount,
  fiat_total_amount: asLegacyAmount,
  created_at: asNumber,
  order_id: asString,
  country: asString,
  crypto_currency: asString,
  currency: asString
})
type LegacySimplexTx = ReturnType<typeof asLegacySimplexTx>

const asSimplexPage = asObject({
  data: asArray(asUnknown),
  paging: asOptional(
    asObject({
      cursors: asOptional(
        asObject({
          after: asOptional(asString)
        })
      )
    })
  )
})

/**
 * Payment ids by cause, for the problems earlier runs reported. Every run
 * re-reads the lookback, and would report one bad payment for weeks without it.
 */
const asReportedProblems = asObject(asArray(asString))
type ReportedProblems = ReturnType<typeof asReportedProblems>

/** The last run's error, so that the runs after it do not repeat it in full. */
const asLastError = asObject({
  since: asString,
  text: asString
})

/**
 * The page a run stopped at inside a window, if a later request for it may work.
 * It holds only for the progress it was saved with, which a rewind changes.
 */
const asResumePoint = asObject({
  cursor: asString,
  endTime: asNumber,
  lastTimestamp: asNumber,
  startTime: asNumber
})
type ResumePoint = ReturnType<typeof asResumePoint>

const asSimplexParams = asObject({
  apiKeys: asObject({
    apiKey: asOptionalText
  }),
  settings: asObject({
    lastError: asMaybe(asLastError),
    lastTimestamp: asOptional(asNumber, API_START_DATE),
    reported: asMaybe(asReportedProblems, {}),
    resume: asMaybe(asResumePoint)
  })
})

const statusMap = {
  approved: 'complete',
  refunded: 'refunded'
} as const

// Keys have no separators. The reference shows only `credit_card`; the others
// are the methods Edge sells through Simplex, spelled as we expect them.
const paymentTypeMap: { [key: string]: FiatPaymentType } = {
  applepay: 'applepay',
  creditcard: 'credit',
  debitcard: 'credit',
  googlepay: 'googlepay'
}

/** What the plugin takes from outside, so tests can replace it. */
export interface SimplexIo {
  fetch: typeof retryFetch
  now: () => number
  snooze: typeof snooze
}

const defaultSimplexIo: SimplexIo = {
  fetch: retryFetch,
  now: Date.now,
  snooze
}

/** One run's results, filled in as pages arrive. */
interface QueryRun {
  apiKey: string
  /** The next page of the current window, once its first page is read. */
  cursor?: string
  deadline: number
  io: SimplexIo
  log: ScopedLog
  problems: Map<string, Set<string>>
  rowCount: number
  standardTxs: StandardTx[]
}

export async function querySimplex(
  pluginParams: PluginParams,
  io: SimplexIo = defaultSimplexIo
): Promise<PluginResult> {
  const { apiKeys, settings } = asSimplexParams(pluginParams)
  const { apiKey } = apiKeys
  const { lastError, lastTimestamp, reported } = settings
  const resume =
    settings.resume?.lastTimestamp === lastTimestamp
      ? settings.resume
      : undefined

  if (apiKey == null) {
    return {
      settings: { lastTimestamp, reported: { ...reported, [NO_KEY]: [] } },
      transactions: [],
      error: reported[NO_KEY] == null ? NO_KEY : undefined
    }
  }

  const run: QueryRun = {
    apiKey,
    cursor: resume?.cursor,
    deadline: io.now() + RUN_LIMIT_MS,
    io,
    log: pluginParams.log,
    problems: new Map(),
    rowCount: 0,
    standardTxs: []
  }
  const { problems, standardTxs } = run
  const errors: string[] = []
  const now = io.now() / 1000
  const firstStartTime = Math.max(
    lastTimestamp - QUERY_LOOKBACK,
    API_START_DATE
  )
  let startTime = resume?.startTime ?? firstStartTime

  // Each query re-reads the lookback so refunds reach recent payments, so its
  // start is not progress. Only a completed window moves this, never backward.
  let progress = lastTimestamp
  let nextResume: ResumePoint | undefined
  let windows = 0
  while (
    startTime < now &&
    (windows < MAX_WINDOWS_PER_RUN || standardTxs.length === 0)
  ) {
    windows++
    const endTime = resume?.endTime ?? Math.min(startTime + QUERY_WINDOW, now)
    try {
      await queryWindow(toIso(startTime), toIso(endTime), run)
      progress = Math.max(progress, endTime)
      startTime = endTime
      // A resumed run reads only the rest of its window, so the checks below
      // for an unreadable range always judge a run that started from the top.
      if (resume != null) break
    } catch (error) {
      errors.push(String(error))
      // A refused cursor is dropped, so the next run starts the window over
      if (error instanceof TransientError && run.cursor != null) {
        const { cursor } = run
        nextResume = { cursor, endTime, lastTimestamp: progress, startTime }
      }

      // Every payment already read is safe to save, since a re-read updates the
      // same document. Progress stays at the last completed window, because
      // pages run newest first and this window's older pages are still unread.
      break
    }
  }

  // When no payment at all could be processed, the schema has changed rather
  // than one row being bad, and moving on would leave the whole range unread.
  const isUnreadable =
    resume == null && problems.size > 0 && standardTxs.length === 0

  // An empty answer over more than a window is likely a wrong key or account
  const isEmpty =
    resume == null && run.rowCount === 0 && now - firstStartTime > QUERY_WINDOW
  const isHeld = isUnreadable || isEmpty
  if (isHeld) progress = lastTimestamp
  if (isUnreadable) {
    errors.push('No payment could be processed, progress is held')
  } else if (isEmpty && errors.length === 0) {
    errors.push(`No payments since ${toIso(firstStartTime)}, progress is held`)
  }
  const isComplete = errors.length === 0 && resume == null

  // A failed or held run is likely to fail the same way until someone acts.
  // Payment problems are left whole, as rows without an id read the same.
  const isFailedRun = errors.length > 0

  // While progress is held, every run says why
  errors.push(...describeProblems(problems, isHeld ? {} : reported))
  const text = errors.join('; ')
  const isRepeat = isFailedRun && text === lastError?.text
  const since = isRepeat ? lastError?.since : undefined
  return {
    settings: {
      lastError: text === '' ? undefined : { since: since ?? toIso(now), text },
      lastTimestamp: progress,
      reported: isHeld
        ? reported
        : updateReported(problems, isComplete ? {} : reported),
      resume: isHeld ? undefined : nextResume
    },
    transactions: standardTxs,
    error:
      text === ''
        ? undefined
        : since != null
        ? `Same error since ${since}: ${shorten(text)}`
        : text
  }
}

const shorten = (text: string): string =>
  text.length > MAX_REPEATED_ERROR_LENGTH
    ? `${text.slice(0, MAX_REPEATED_ERROR_LENGTH)}...`
    : text

const toIso = (seconds: number): string =>
  new Date(seconds * 1000).toISOString()

/** Names a row in a report, without the rest of its payload. */
const describeRow = (row?: RowSummary): string => {
  if (row?.payment_id != null) return row.payment_id
  if (row?.created_at == null) return NO_ID
  return `${NO_ID}, created ${row.created_at.toISOString()}`
}

const addProblem = (
  problems: QueryRun['problems'],
  cause: string,
  row?: RowSummary
): void => {
  const ids = problems.get(cause) ?? new Set()
  problems.set(cause, ids.add(describeRow(row)))
}

/** Describes the problems missing from `reported`, one line per cause. */
function describeProblems(
  problems: QueryRun['problems'],
  reported: ReportedProblems
): string[] {
  const out: string[] = []
  for (const [cause, allIds] of Array.from(problems)) {
    const known = new Set(reported[cause] ?? [])
    const ids = Array.from(allIds).filter(id => !known.has(id))
    if (ids.length === 0) continue
    const more = ids.length > MAX_NAMED_IDS ? ', ...' : ''
    const names = ids.slice(0, MAX_NAMED_IDS).join(', ')
    out.push(`${ids.length} payment(s) ${cause}: ${names}${more}`)
  }
  return out
}

/**
 * Adds this run's problems to `reported`. Rows that cannot be told apart stay
 * out, so that a new one is still reported.
 */
function updateReported(
  problems: QueryRun['problems'],
  reported: ReportedProblems
): ReportedProblems {
  const out = { ...reported }
  for (const [cause, ids] of Array.from(problems)) {
    const known = new Set([...(out[cause] ?? []), ...Array.from(ids)])
    known.delete(NO_ID)
    out[cause] = Array.from(known)
  }
  return out
}

/**
 * Reads a window from `run.cursor` on, which is its start when not set. Adds
 * each page to `run` as it arrives, so a failure keeps the earlier pages.
 */
async function queryWindow(
  startAt: string,
  endAt: string,
  run: QueryRun
): Promise<void> {
  const { problems, standardTxs } = run

  const seenPayments = new Set<string>()
  while (true) {
    const params = new URLSearchParams({
      start_at: startAt,
      end_at: endAt,
      limit: String(LIMIT)
    })
    if (run.cursor != null) params.set('cursor', run.cursor)
    const url = `${REPORTING_URL}?${params.toString()}`

    const reply = await fetchWithBackoff(
      async lastFailure => await fetchPage(url, run, lastFailure),
      `Failed to fetch Simplex payments from ${startAt}`,
      run.log,
      run.io.snooze
    )

    const page = asSimplexPage(reply)
    const rows = page.data.map(rawTx => ({
      rawTx,
      row: asMaybe(asRowSummary)(rawTx)
    }))
    run.rowCount += rows.length
    const cursor = page.paging?.cursors?.after
    const isLastPage = cursor == null || cursor === '' || page.data.length === 0

    if (page.paging == null && page.data.length >= LIMIT) {
      throw new Error(`Simplex sent a full page without paging from ${startAt}`)
    }

    // Pages that only repeat earlier rows would go on forever
    const seenBefore = seenPayments.size
    rows.forEach(({ rawTx, row }) =>
      seenPayments.add(row?.payment_id ?? JSON.stringify(rawTx))
    )
    if (!isLastPage && seenPayments.size === seenBefore) {
      throw new Error(`Simplex repeated a page of payments from ${startAt}`)
    }

    for (const { rawTx, row } of rows) {
      // An order's stored document may hold a completed sale, which a payment in
      // an unknown state must not replace.
      const status = row?.payment_status
      if (status != null && asMaybe(asSimplexStatus)(status) == null) {
        addProblem(
          problems,
          `not stored, unknown payment_status ${status}`,
          row
        )
        continue
      }

      // The API only guarantees payment_id on a row. Quarantine one it cannot
      // process, since throwing would fail the same row on every later run and
      // stop anything newer from being recorded.
      try {
        standardTxs.push(
          processSimplexTx(rawTx, cause => addProblem(problems, cause, row))
        )
      } catch (error) {
        // The value a cleaner quotes would make every row its own cause
        const reason = String(error).replace(/, got [^]*(?= at )/, '')
        addProblem(
          problems,
          `skipped, needs a mapping fix and a rewindProgress run (${reason})`,
          row
        )
      }
    }

    run.cursor = isLastPage ? undefined : cursor
    if (isLastPage) break
  }
}

/** Makes one page request, unless the run limit has passed. */
async function fetchPage(
  url: string,
  run: QueryRun,
  lastFailure: string = 'none'
): Promise<Response> {
  const { apiKey, deadline, io } = run
  const timeLeft = deadline - io.now()
  if (timeLeft <= 0) {
    throw new TransientError(
      `Simplex run reached its time limit, last failure: ${lastFailure}`
    )
  }
  return await io.fetch(
    url,
    {
      headers: { Authorization: `ApiKey ${apiKey}` },
      timeout: Math.min(REQUEST_TIMEOUT_MS, timeLeft)
    },
    1
  )
}

export const simplex: PartnerPlugin = {
  // queryFunc will take PluginSettings as arg and return PluginResult
  queryFunc: async pluginParams => await querySimplex(pluginParams),
  // results in a PluginResult
  pluginName: 'Simplex',
  pluginId: 'simplex',
  getPaymentId: rawTx => asMaybe(asRowSummary)(rawTx)?.payment_id
}

/**
 * Handles rows from both the current API and the retired one. `warn` gets each
 * cause that left a field of the payment unknown.
 */
export function processSimplexTx(
  rawTx: unknown,
  warn?: (cause: string) => void
): StandardTx {
  const legacyTx = asMaybe(asLegacySimplexTx)(rawTx)
  const tx =
    legacyTx != null ? upgradeLegacyTx(legacyTx) : asSimplexPayment(rawTx)

  let paymentType: FiatPaymentType | null = null
  if (tx.payment_method != null) {
    const method = tx.payment_method.toLowerCase().replace(/[^a-z0-9]/g, '')
    paymentType = paymentTypeMap[method] ?? null
    if (paymentType == null) {
      warn?.(
        `stored without a payment type, unknown payment_method ${tx.payment_method}`
      )
    }
  }

  // Older documents are keyed by the order id, so it stays the id when present.
  // A blank id cannot key a document and would fail the whole insert.
  const orderId = tx.references?.order_id ?? tx.payment_id.trim()
  if (orderId === '') throw new Error('Simplex payment has a blank id')

  const asset = getSimplexAsset(tx.crypto_total.currency)
  if (asset == null) {
    warn?.(
      `stored without a payout chain, unmapped crypto currency ${tx.crypto_total.currency}`
    )
  }

  const standardTx: StandardTx = {
    status: statusMap[tx.payment_status],
    orderId,
    countryCode: tx.country ?? null,
    depositTxid: undefined,
    depositAddress: undefined,
    depositCurrency: tx.fiat_total.currency,
    depositChainPluginId: undefined,
    depositEvmChainId: undefined,
    depositTokenId: undefined,
    depositAmount: tx.fiat_total.amount,
    direction: 'buy',
    exchangeType: 'fiat',
    paymentType,
    payoutTxid: tx.blockchain_txn_id,
    payoutAddress: undefined,
    payoutCurrency: tx.crypto_total.currency,
    payoutChainPluginId: asset?.chainPluginId,
    payoutEvmChainId: asset?.evmChainId,
    payoutTokenId: asset?.tokenId,
    payoutAmount: tx.crypto_total.amount,
    timestamp: tx.created_at.getTime() / 1000,
    isoDate: tx.created_at.toISOString(),
    usdValue: tx.fiat_total.amount_usd,
    rawTx
  }
  return standardTx
}

/** The retired API's rows were only stored when approved. */
const upgradeLegacyTx = (tx: LegacySimplexTx): SimplexPayment => ({
  payment_id: tx.order_id,
  created_at: new Date(tx.created_at * 1000),
  payment_status: 'approved',
  blockchain_txn_id: undefined,
  payment_method: undefined,
  fiat_total: {
    amount: tx.fiat_total_amount,
    amount_usd: tx.amount_usd,
    currency: tx.currency
  },
  crypto_total: {
    amount: tx.amount_crypto,
    currency: tx.crypto_currency
  },
  references: undefined,
  country: tx.country
})
