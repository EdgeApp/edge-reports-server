import fetch from 'node-fetch'

import { datelog } from './util'

const HOUR = 1000 * 60 * 60
const DAY = 24 * HOUR
const SLACK_TIMEOUT_MS = 10 * 1000
const MAX_ERROR_CHARS = 300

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
  /** The partner was not queried, such as a missing plugin. */
  skipped: boolean
}

export interface IngestionMonitor {
  /** A partner job, or the loop, began. */
  onStart: (key: string) => void
  /** A partner job, or the loop, ended. */
  onQueryResult: (key: string, outcome: QueryOutcome) => void
  /** A partner run stored this many transactions that were not stored before. */
  onInserted: (key: string, newDocs: number) => void
  /**
   * Whether to count the partner's prior week of stored transactions now. True
   * at most once a day, and only once the partner has stored nothing new for a
   * day while the process has been up for one.
   */
  takeVolumeCheck: (key: string) => boolean
  /** The partner's stored transaction count for the prior week. */
  onVolume: (key: string, priorWeekTxs: number) => void
  /** Checks for partner jobs, or a loop, running past `stuckMinutes`. */
  tick: () => void
  /** Returns the alert lines queued so far and clears them. */
  drain: () => string[]
}

interface KeyState {
  failures: number
  lastError: string
  /** When the last failure alert went out, until a success clears it. */
  errorAlertAt?: number
  /** When the running job started, if one is running. */
  startedAt?: number
  stuckAlertAt?: number
  lastNewDocAt?: number
  volumeCheckAt?: number
  volumeAlertAt?: number
}

/**
 * Strips URLs, which can carry API keys in their path, query or userinfo, and
 * caps the length, so that an error is safe and short enough to post.
 */
export const redactError = (text: string): string => {
  const redacted = text.replace(/https?:\/\/\S+/g, '<url>')
  return redacted.length > MAX_ERROR_CHARS
    ? `${redacted.slice(0, MAX_ERROR_CHARS)}...`
    : redacted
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
      state = { failures: 0, lastError: '' }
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
        state.failures++
        state.lastError = redactError(outcome.error)
        if (
          state.failures >= errorCount &&
          !isMuted(key) &&
          canRepeat(state.errorAlertAt)
        ) {
          lines.push(
            `${key} failed ${state.failures} runs in a row: ${state.lastError}`
          )
          state.errorAlertAt = now()
        }
        return
      }

      if (state.errorAlertAt != null) {
        lines.push(`${key} recovered after ${state.failures} failed runs`)
      }
      state.failures = 0
      state.errorAlertAt = undefined
    },

    onInserted(key, newDocs) {
      if (newDocs > 0) getState(key).lastNewDocAt = now()
    },

    takeVolumeCheck(key) {
      const state = getState(key)
      if (isMuted(key) || !isSilentForADay(state)) return false
      if (state.volumeCheckAt != null && now() - state.volumeCheckAt < DAY) {
        return false
      }
      state.volumeCheckAt = now()
      return true
    },

    onVolume(key, priorWeekTxs) {
      const state = getState(key)
      if (isMuted(key) || !isSilentForADay(state)) return
      if (priorWeekTxs < minWeeklyTxs || !canRepeat(state.volumeAlertAt)) {
        return
      }
      lines.push(
        `${key} stored no new transactions in 24 hours, after ${priorWeekTxs}+ in the week before`
      )
      state.volumeAlertAt = now()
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

/**
 * Rejects with a timeout error once `ms` pass, so that a slow call cannot hold
 * up the caller.
 */
export const withTimeout = async <T>(
  promise: Promise<T>,
  ms: number,
  message: string
): Promise<T> => {
  let timeoutId: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((resolve, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timeoutId)
  }
}

/**
 * Logs the alert lines and posts them as one Slack message when a webhook is
 * configured. Never throws: a failed post is logged.
 */
export const postSlackAlert = async (
  webhookUrl: string | undefined,
  alertLines: string[],
  io: { fetch: typeof fetch } = { fetch }
): Promise<void> => {
  if (alertLines.length === 0) return
  for (const line of alertLines) datelog(`[alert] ${line}`)
  if (webhookUrl == null) return

  try {
    const response = await io.fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `Reports ingestion:\n${alertLines.join('\n')}`
      }),
      timeout: SLACK_TIMEOUT_MS
    })
    if (!response.ok) {
      datelog(`[alert] Slack post failed with status ${response.status}`)
    }
  } catch (error) {
    datelog(`[alert] Slack post failed: ${redactError(String(error))}`)
  }
}
