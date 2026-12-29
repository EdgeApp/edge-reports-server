import { Mutex } from 'async-mutex'
import fetch from 'node-fetch'

import { datelog, redactError } from './util'

const HOUR = 1000 * 60 * 60
const DAY = 24 * HOUR
const SLACK_TIMEOUT_MS = 10 * 1000
const ALERT_TICK_MS = 60 * 1000
const MAX_UNSENT_LINES = 50

interface AlertIo {
  fetch: typeof fetch
}

/** The monitor's state key for the query loop as a whole. */
export const LOOP_KEY = 'loop'

export interface AlertSettings {
  /** Failed runs in a row before a partner's failure alerts. */
  errorCount: number
  /** Stored transactions in the prior week that make a silent day alert. */
  minWeeklyTxs: number
  /** Minutes a partner job or the whole loop may run before it alerts. */
  stuckMinutes: number
  /** `<appId>_<partnerId>` keys that never alert. */
  mutedPartners: string[]
  /** Hours before the same alert repeats. */
  repeatHours: number
}

export interface QueryOutcome {
  /** Set when the run threw or the partner returned an error. */
  error?: string
  /** Where the error was thrown, to log beside it. */
  stack?: string
  /** The partner was not queried, such as a missing plugin. */
  skipped: boolean
}

export interface IngestionMonitor {
  /** A partner job, or the loop, began. */
  onStart: (key: string) => void
  /**
   * A partner job, or the loop, ended. Returns a line to log when that changed
   * the key's health: a different error than last time, or a recovery. An error
   * that repeats every loop is logged once this way.
   */
  onQueryResult: (key: string, outcome: QueryOutcome) => string | undefined
  /** A partner run stored this many transactions that were not stored before. */
  onInserted: (key: string, newDocs: number) => void
  /**
   * How many of the partner's stored transactions from the prior week to count
   * now, or undefined for no count. Asks at most once a day, and only once the
   * partner has stored nothing new for a day while the process has been up for
   * one.
   */
  takeVolumeCheck: (key: string) => number | undefined
  /**
   * The partner's stored transaction count for the prior week. Returns a line
   * to log when the count works again after failing.
   */
  onVolume: (key: string, priorWeekTxs: number) => string | undefined
  /**
   * The count failed, so that the next one is due in an hour, not a day.
   * Returns a line to log when the error differs from the last one.
   */
  onVolumeError: (key: string, error: string) => string | undefined
  /** Checks for partner jobs, or a loop, running past `stuckMinutes`. */
  tick: () => void
  /** Returns the alert lines queued so far and clears them. */
  drain: () => string[]
}

interface KeyState {
  failures: number
  /** The error of the current run of failures. */
  lastError?: string
  /** Whether the current run of failures has alerted. */
  isErrorAlerted: boolean
  /** When the last failure alert went out. A recovery does not clear it. */
  errorAlertAt?: number
  /** When the running job started, if one is running. */
  startedAt?: number
  stuckAlertAt?: number
  lastNewDocAt?: number
  /** When the next volume count is due. */
  volumeCheckDueAt?: number
  volumeAlertAt?: number
  /** The error of the last volume count, if it failed. */
  lastVolumeError?: string
}

/**
 * Tracks partner ingestion in memory and queues an alert line when a partner
 * fails `errorCount` runs in a row, recovers after such an alert, runs past
 * `stuckMinutes`, or stores nothing new for a day despite a busy prior week.
 * The state resets when the process restarts.
 */
export const makeIngestionMonitor = (
  settings: AlertSettings & { now?: () => number }
): IngestionMonitor => {
  const {
    errorCount,
    minWeeklyTxs,
    stuckMinutes,
    mutedPartners,
    repeatHours,
    now = Date.now
  } = settings
  const createdAt = now()
  const states = new Map<string, KeyState>()
  let lines: string[] = []

  const getState = (key: string): KeyState => {
    let state = states.get(key)
    if (state == null) {
      state = { failures: 0, isErrorAlerted: false }
      states.set(key, state)
    }
    return state
  }
  const isMuted = (key: string): boolean => mutedPartners.includes(key)
  const canRepeat = (lastAlertAt: number | undefined): boolean =>
    lastAlertAt == null || now() - lastAlertAt >= repeatHours * HOUR
  const isSilentForADay = (state: KeyState): boolean =>
    now() - createdAt >= DAY &&
    (state.lastNewDocAt == null || now() - state.lastNewDocAt >= DAY)

  return {
    onStart(key) {
      getState(key).startedAt = now()
    },

    onQueryResult(key, outcome) {
      const state = getState(key)
      state.startedAt = undefined
      state.stuckAlertAt = undefined
      if (outcome.skipped) return

      if (outcome.error != null) {
        const error = redactError(outcome.error)
        const isNewError = error !== state.lastError
        state.failures++
        state.lastError = error
        if (
          state.failures >= errorCount &&
          !isMuted(key) &&
          canRepeat(state.errorAlertAt)
        ) {
          lines.push(`${key} failed ${state.failures} runs in a row: ${error}`)
          state.isErrorAlerted = true
          state.errorAlertAt = now()
        }
        return isNewError ? `${key} failed: ${error}` : undefined
      }

      if (state.failures === 0) return
      const recovery = `${key} recovered after ${state.failures} failed runs`
      const { isErrorAlerted } = state
      if (isErrorAlerted) lines.push(recovery)
      state.failures = 0
      state.lastError = undefined
      state.isErrorAlerted = false
      // An alert line is logged when it is sent
      return isErrorAlerted ? undefined : recovery
    },

    onInserted(key, newDocs) {
      if (newDocs > 0) getState(key).lastNewDocAt = now()
    },

    takeVolumeCheck(key) {
      const state = getState(key)
      if (isMuted(key) || !isSilentForADay(state)) return
      if (now() < (state.volumeCheckDueAt ?? 0)) return
      state.volumeCheckDueAt = now() + DAY
      return minWeeklyTxs
    },

    onVolumeError(key, rawError) {
      const state = getState(key)
      const error = redactError(rawError)
      const isNewError = error !== state.lastVolumeError
      state.lastVolumeError = error
      state.volumeCheckDueAt = now() + HOUR
      return isNewError ? `${key} volume check failed: ${error}` : undefined
    },

    onVolume(key, priorWeekTxs) {
      const state = getState(key)
      const recovery =
        state.lastVolumeError == null
          ? undefined
          : `${key} volume check recovered`
      state.lastVolumeError = undefined
      if (
        !isMuted(key) &&
        isSilentForADay(state) &&
        priorWeekTxs >= minWeeklyTxs &&
        canRepeat(state.volumeAlertAt)
      ) {
        lines.push(
          `${key} stored no new transactions in 24 hours, after ${priorWeekTxs}+ in the week before`
        )
        state.volumeAlertAt = now()
      }
      return recovery
    },

    tick() {
      for (const [key, state] of states) {
        if (state.startedAt == null || isMuted(key)) continue
        const minutes = Math.floor((now() - state.startedAt) / 60000)
        if (minutes < stuckMinutes || !canRepeat(state.stuckAlertAt)) continue
        lines.push(`${key} has been running for ${minutes} minutes`)
        state.stuckAlertAt = now()
      }
    },

    drain() {
      const out = lines
      lines = []
      return out
    }
  }
}

/** Slack reads these three characters as markup, such as `<!channel>`. */
const escapeSlack = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

/** Posts the alert lines as one Slack message. Throws if Slack refuses it. */
export const postSlackAlert = async (
  webhookUrl: string,
  alertLines: string[],
  io: AlertIo = { fetch }
): Promise<void> => {
  const response = await io.fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: `Reports ingestion:\n${alertLines.map(escapeSlack).join('\n')}`
    }),
    // Slack redirects a malformed webhook path to its home page, whose 200
    // would look like a delivered alert
    redirect: 'manual',
    timeout: SLACK_TIMEOUT_MS
  })
  if (!response.ok) {
    throw new Error(`status ${response.status}: ${await response.text()}`)
  }
}

/**
 * Returns a function that checks for stuck jobs, logs the queued alert lines
 * and posts them when a webhook is configured. It never throws. Lines from a
 * failed post go out with the next call, up to `MAX_UNSENT_LINES` of them.
 */
export const makeAlertSender = (
  monitor: IngestionMonitor,
  webhookUrl: string | undefined,
  io: AlertIo = { fetch }
): (() => Promise<void>) => {
  let unsent: string[] = []
  let lastPostError: string | undefined
  let droppedCount = 0
  // One send at a time, so that a slow post cannot be repeated by the next one
  const sendMutex = new Mutex()

  const send = async (): Promise<void> => {
    monitor.tick()
    const lines = monitor.drain()
    for (const line of lines) datelog(`[alert] ${line}`)
    if (webhookUrl == null) return

    unsent.push(...lines)
    const excess = Math.max(0, unsent.length - MAX_UNSENT_LINES)
    droppedCount += excess
    unsent = unsent.slice(excess)
    if (unsent.length === 0) return
    const dropNotes =
      droppedCount > 0 ? [`${droppedCount} earlier alerts dropped`] : []
    try {
      await postSlackAlert(webhookUrl, [...dropNotes, ...unsent], io)
      if (lastPostError != null) datelog('[alert] Slack post recovered')
      unsent = []
      droppedCount = 0
      lastPostError = undefined
    } catch (e) {
      const postError = redactError(String(e))
      if (postError !== lastPostError) {
        datelog(`[alert] Slack post failed, retrying each minute: ${postError}`)
      }
      lastPostError = postError
    }
  }

  return async () => await sendMutex.runExclusive(send)
}

export interface IngestionAlerts {
  monitor: IngestionMonitor
  /** Stops the timer and sends what is queued. */
  stop: () => Promise<void>
}

/**
 * Starts sending alerts once a minute. The timer runs apart from the query
 * loop, so that a hung partner query cannot hold alerts back.
 */
export const startIngestionAlerts = (
  settings: AlertSettings & { slackWebhookUrl?: string },
  io: AlertIo = { fetch }
): IngestionAlerts => {
  const { slackWebhookUrl, ...alertSettings } = settings
  const monitor = makeIngestionMonitor(alertSettings)
  const sendAlerts = makeAlertSender(monitor, slackWebhookUrl, io)
  const timer = setInterval(() => {
    sendAlerts().catch((e: unknown) =>
      datelog(`[alert] ${redactError(String(e))}`)
    )
  }, ALERT_TICK_MS)
  timer.unref()

  return {
    monitor,
    async stop() {
      clearInterval(timer)
      await sendAlerts()
    }
  }
}
