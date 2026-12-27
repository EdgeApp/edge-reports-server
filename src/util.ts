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
/** Long enough for a stack, short enough for a logged error page. */
const MAX_LOG_CHARS = 2000
const REFUSED_HEADER = ' is not a legal HTTP header value'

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
export const redactSecrets = (text: string): string => {
  // The value can span lines, so everything before the phrase goes
  const headerEnd = text.lastIndexOf(REFUSED_HEADER)
  const safeText = headerEnd < 0 ? text : `<redacted>${text.slice(headerEnd)}`
  return safeText.replace(/https?:\/\/[^\s"<>]+/gi, describeUrl)
}

const capText = (text: string, maxChars: number): string =>
  text.length > maxChars ? `${text.slice(0, maxChars)}...` : text

/** Redacts an error and caps its length, so that it is fit to post. */
export const redactError = (text: string): string =>
  capText(redactSecrets(text), MAX_ERROR_CHARS)

const redactLog = (text: string): string =>
  capText(redactSecrets(text), MAX_LOG_CHARS)

const redactLogArg = (arg: unknown): unknown => {
  if (typeof arg === 'string') return redactLog(arg)
  if (arg instanceof Error) return redactLog(arg.stack ?? String(arg))
  return arg
}

/** Adds context to an error's message, keeping where it was thrown. */
export const wrapError = (context: string, error: unknown): Error => {
  const out = new Error(`${context}: ${String(error)}`)
  const frames = getStackFrames(error)
  if (frames != null) out.stack = `${String(out)}\n${frames}`
  return out
}

/** The call sites of a thrown error, without its message. */
export const getStackFrames = (error: unknown): string | undefined => {
  if (!(error instanceof Error) || error.stack == null) return
  const frames = error.stack.split('\n').filter(line => /^\s+at /.test(line))
  return frames.length > 0 ? redactLog(frames.join('\n')) : undefined
}

/** Throws the status and reply of a failed response. */
export const checkResponse = async (response: Response): Promise<void> => {
  if (response.ok) return
  throw new Error(`HTTP ${response.status}: ${await response.text()}`)
}

/** Datelog for non-partner files. Partners should use the scoped log passed via PluginParams. */
export const datelog = function(...args: any): void {
  const date = new Date().toISOString()
  console.log(date, ...args)
}

/** Datelog to stderr, for failures. */
export const datelogError = function(...args: unknown[]): void {
  console.error(new Date().toISOString(), ...args)
}

/**
 * Creates a scoped logger that prefixes all messages with ISO date and
 * app_partnerId. Partners log request URLs and fetch errors that carry their
 * API keys, and whole response bodies, so every message is redacted and capped
 * here.
 */
export const createScopedLog = (
  appId: string,
  partnerId: string
): ScopedLog => {
  const prefix = `${appId.toLowerCase()}_${partnerId}`

  const log = (message: string, ...args: unknown[]): void => {
    const date = new Date().toISOString()
    console.log(date, prefix, redactLog(message), ...args.map(redactLogArg))
  }

  log.warn = (message: string, ...args: unknown[]): void => {
    const date = new Date().toISOString()
    console.warn(date, prefix, redactLog(message), ...args.map(redactLogArg))
  }

  log.error = (message: string, ...args: unknown[]): void => {
    const date = new Date().toISOString()
    console.error(date, prefix, redactLog(message), ...args.map(redactLogArg))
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
