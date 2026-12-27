import fetch, { RequestInfo, RequestInit, Response } from 'node-fetch'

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

const MAX_ERROR_CHARS = 300

/** Names a URL's host only, or nothing when the host cannot be told safely. */
const describeUrl = (url: string): string => {
  // An unescaped slash in a password moves the host, so userinfo hides it all
  if (url.includes('@')) return '<url>'
  try {
    return `<url ${new URL(url).host}>`
  } catch (e) {
    return '<url>'
  }
}

/**
 * Removes the places a partner credential shows up in errors and logs: a URL's
 * path, query or userinfo, and the header value node-fetch quotes when it
 * refuses one.
 */
export const redactSecrets = (text: string): string =>
  text
    .replace(
      /[\s\S]* is not a legal HTTP header value/,
      '<redacted> is not a legal HTTP header value'
    )
    .replace(/https?:\/\/[^\s"<>]+/gi, describeUrl)

/** Redacts an error and caps its length, so that it is fit to post. */
export const redactError = (text: string): string => {
  const redacted = redactSecrets(text)
  return redacted.length > MAX_ERROR_CHARS
    ? `${redacted.slice(0, MAX_ERROR_CHARS)}...`
    : redacted
}

const redactLogArg = (arg: unknown): unknown => {
  if (typeof arg === 'string') return redactSecrets(arg)
  if (arg instanceof Error) return redactSecrets(arg.stack ?? String(arg))
  return arg
}

/** Datelog for non-partner files. Partners should use the scoped log passed via PluginParams. */
export const datelog = function(...args: any): void {
  const date = new Date().toISOString()
  console.log(date, ...args)
}

/**
 * Creates a scoped logger that prefixes all messages with ISO date and
 * app_partnerId. Partners log request URLs and fetch errors that carry their
 * API keys, so every message is redacted here.
 */
export const createScopedLog = (
  appId: string,
  partnerId: string
): ScopedLog => {
  const prefix = `${appId.toLowerCase()}_${partnerId}`

  const log = (message: string, ...args: unknown[]): void => {
    const date = new Date().toISOString()
    console.log(date, prefix, redactSecrets(message), ...args.map(redactLogArg))
  }

  log.warn = (message: string, ...args: unknown[]): void => {
    const date = new Date().toISOString()
    console.warn(
      date,
      prefix,
      redactSecrets(message),
      ...args.map(redactLogArg)
    )
  }

  log.error = (message: string, ...args: unknown[]): void => {
    const date = new Date().toISOString()
    console.error(
      date,
      prefix,
      redactSecrets(message),
      ...args.map(redactLogArg)
    )
  }

  return log
}

export const snoozeReject = async (ms: number): Promise<void> =>
  await new Promise((resolve: Function, reject: Function) =>
    setTimeout(reject, ms)
  )

export const snooze = async (ms: number): Promise<void> =>
  await new Promise((resolve: Function) => setTimeout(resolve, ms))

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
      return response
    } catch (e) {
      err = e
      // Errors such as a refused header value have no code
      if (err.code?.includes('ETIMEDOUT') !== true) {
        throw err
      }
      await snooze(5000 * retries)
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
