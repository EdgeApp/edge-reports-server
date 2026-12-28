import fetch, {
  FetchError,
  RequestInfo,
  RequestInit,
  Response
} from 'node-fetch'

import { config } from './config'
import { ScopedLog } from './types'

export const SIX_DAYS = 6

const CURRENCY_CONVERSION = {
  AAVEBSC: 'AAVE',
  AWCBEP20: 'AWC',
  AWCBSC: 'AWC',
  DAIMATIC: 'DAI',
  ETHARB: 'ETH',
  ETHOP: 'ETH',
  ETHBASE: 'ETH',
  GALAERC20: 'GALA',
  WBTCMATIC: 'WBTC',
  USDCERC20: 'USDC',
  USDCSOLO: 'USDC',
  USDCBSC: 'USDC',
  USDCBASE: 'USDC',
  USDT20: 'USDT',
  USDTERC20: 'USDT',
  USDTPOLYGON: 'USDT',
  USDCARB: 'USDC',
  USDCPOLYGON: 'USDC',
  USDCSOL: 'USDC',
  USDCTRC20: 'USDC',
  USDDTRC20: 'USDD',
  USDTARB: 'USDT',
  USDTSOL: 'USDT',
  USDTTRC20: 'USDT',
  ZADDR: 'ZEC',
  BCHABC: 'BCH',
  BCHSV: 'BSV',
  FTMMAINNET: 'FTM',
  BNBMAINNET: 'BNB',
  AVAXC: 'AVAX',
  POLYGON: 'MATIC',
  ZKSYNC: 'ETH'
}

export const standardizeNames = (field: string): string => {
  if (CURRENCY_CONVERSION[field] !== undefined) {
    return CURRENCY_CONVERSION[field]
  }
  return field
}

export const promiseTimeout = async <T>(
  msg: string,
  p: Promise<T>,
  log: ScopedLog
): Promise<T> => {
  const timeoutMins = config.timeoutOverrideMins ?? 5
  return await new Promise((resolve, reject) => {
    log(`STARTING ${msg}`)
    const timeoutId = setTimeout(
      () => reject(new Error(`Timeout: ${msg}`)),
      60000 * timeoutMins
    )
    p.then(v => {
      clearTimeout(timeoutId)
      resolve(v)
    }).catch(e => {
      clearTimeout(timeoutId)
      reject(e)
    })
  })
}

export const smartIsoDateFromTimestamp = (
  timestamp: number | string
): { timestamp: number; isoDate } => {
  if (typeof timestamp === 'string') {
    timestamp = timestamp.endsWith('Z') ? timestamp : timestamp + 'Z'
    const date = new Date(timestamp)
    return {
      timestamp: date.getTime() / 1000,
      isoDate: date.toISOString()
    }
  } else {
    if (timestamp > 9999999999) {
      timestamp = timestamp / 1000
    }
    return {
      timestamp,
      isoDate: new Date(timestamp * 1000).toISOString()
    }
  }
}

/** Datelog for non-partner files. Partners should use the scoped log passed via PluginParams. */
export const datelog = function(...args: any): void {
  const date = new Date().toISOString()
  console.log(date, ...args)
}

/**
 * Creates a scoped logger that prefixes all messages with ISO date and app_partnerId
 */
export const createScopedLog = (
  appId: string,
  partnerId: string
): ScopedLog => {
  const prefix = `${appId.toLowerCase()}_${partnerId}`

  const log = (message: string, ...args: unknown[]): void => {
    const date = new Date().toISOString()
    console.log(date, prefix, message, ...args)
  }

  log.warn = (message: string, ...args: unknown[]): void => {
    const date = new Date().toISOString()
    console.warn(date, prefix, message, ...args)
  }

  log.error = (message: string, ...args: unknown[]): void => {
    const date = new Date().toISOString()
    console.error(date, prefix, message, ...args)
  }

  return log
}

export const snoozeReject = async (ms: number): Promise<void> =>
  await new Promise((resolve: Function, reject: Function) =>
    setTimeout(reject, ms)
  )

export const snooze = async (ms: number): Promise<void> =>
  await new Promise((resolve: Function) => setTimeout(resolve, ms))

/** Cuts each URL down to its host, since a path or query can hold an API key. */
const hideUrls = (text: string): string =>
  text.replace(/(https?:\/\/)(?:[^/\s@]*@)?([^/\s?#]+)\S*/g, '$1$2')

/** No error it throws, or that reading the response throws, holds an API key. */
export const retryFetch = async (
  request: RequestInfo,
  init?: RequestInit,
  maxRetries: number = 5
): Promise<Response> => {
  let retries = 0
  let err: any

  while (retries++ < maxRetries) {
    try {
      const response = await fetch(request, init)
      // node-fetch quotes this property when the body cannot be read
      Object.defineProperty(response, 'url', { value: hideUrls(response.url) })
      return response
    } catch (e) {
      err = e
      // This message quotes the whole header value, which can be an API key
      if (String(err.message).includes('is not a legal HTTP header value')) {
        throw new Error('A request header has a character HTTP does not allow')
      }
      err.message = hideUrls(String(err.message))
      err.stack = hideUrls(String(err.stack))
      if (err.code?.includes('ETIMEDOUT') !== true) {
        throw err
      }
      if (retries < maxRetries) await snooze(5000 * retries)
    }
  }
  throw err
}

export const getStartOfMonthsAgo = (
  dateString: string,
  months: number
): Date => {
  const date = new Date(dateString)
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth()

  return new Date(Date.UTC(year, month - months, 1))
}

export const getStartOfMonthsFromNow = (
  dateString: string,
  months: number
): Date => {
  const date = new Date(dateString)
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth()
  return new Date(Date.UTC(year, month + months, 1, 0, 0, 0, 0))
}

const MAX_BACKOFF_ATTEMPTS = 5
// Enough for an API's own message. An outage page can run to many kilobytes.
const MAX_ERROR_BODY_LENGTH = 300

/** A failure that a later request may not hit, such as a timeout or a 503. */
export class TransientError extends Error {}

/**
 * Reads a JSON response. Retries failed connections, bodies that cannot be read,
 * rate limiting and server errors, calling `makeRequest` again for each attempt
 * with the failure before it. Any other failed response, such as a 401 or 403,
 * throws right away. Giving up after the last attempt throws a `TransientError`.
 */
export const fetchWithBackoff = async (
  makeRequest: (lastFailure?: string) => Promise<Response>,
  errorPrefix: string,
  log: Pick<ScopedLog, 'warn'>,
  pause: typeof snooze = snooze
): Promise<unknown> => {
  let attempt = 0
  let lastFailure: string | undefined
  while (true) {
    attempt++
    let failedResponse: Response | undefined
    try {
      const response = await makeRequest(lastFailure)
      if (response.ok) {
        const body: unknown = await response.json()
        if (lastFailure != null) {
          log.warn(
            `${errorPrefix}: worked on attempt ${attempt}, last failure: ${lastFailure}`
          )
        }
        return body
      }
      failedResponse = response
      lastFailure = String(response.status)
    } catch (error) {
      if (!(error instanceof FetchError)) throw error
      lastFailure = String(error)
    }

    const isTransient =
      failedResponse == null ||
      failedResponse.status === 429 ||
      failedResponse.status >= 500
    if (!isTransient || attempt === MAX_BACKOFF_ATTEMPTS) {
      const text =
        failedResponse == null
          ? ''
          : ` - ${await readErrorText(failedResponse)}`
      const message = `${errorPrefix}: ${lastFailure}${text} (attempt ${attempt})`
      throw isTransient ? new TransientError(message) : new Error(message)
    }
    await pause(2000 * attempt)
  }
}

const readErrorText = async (response: Response): Promise<string> => {
  try {
    return (await response.text()).slice(0, MAX_ERROR_BODY_LENGTH)
  } catch (error) {
    return `the body could not be read, ${String(error)}`
  }
}

/**
 * Parses number strings, treating blank inputs as 0
 */
export const safeParseFloat = (val: string): number => {
  if (val === '') return 0
  return parseFloat(val)
}

/**
 * A one-line, log-safe description of a partner payload for a cleaner failure.
 *
 * Triage needs enough to find the record and see how its shape drifted, which
 * is its identifier plus the field names it arrived with. Serializing the whole
 * payload instead would copy counterparty addresses and transaction ids into
 * centralized logs, where anyone with log access could recover them; the full
 * record stays retrievable from Couch by that id.
 *
 * `idFields` is tried in order, since partners disagree on what the id is
 * called (orderId, id, requestId, ...).
 */
export const describeRawTx = (
  rawTx: unknown,
  idFields: string[] = ['orderId', 'id', 'requestId', 'uid', 'transactionId']
): string => {
  if (typeof rawTx !== 'object' || rawTx === null) return `<${typeof rawTx}>`
  const record = rawTx as { [key: string]: unknown }
  for (const field of idFields) {
    const value = record[field]
    if (typeof value === 'string' && value !== '') {
      return `${field}=${value} fields=[${Object.keys(record).join(',')}]`
    }
  }
  return `id=unknown fields=[${Object.keys(record).join(',')}]`
}
