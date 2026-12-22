import {
  asArray,
  asEither,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown
} from 'cleaners'
import { createHmac } from 'crypto'

import {
  PartnerPlugin,
  PluginParams,
  PluginResult,
  StandardTx,
  Status
} from '../types'
import { retryFetch, smartIsoDateFromTimestamp, snooze } from '../util'
import { ChainNameToPluginIdMapping, EdgeTokenId } from '../util/asEdgeTokenId'
import { EVM_CHAIN_IDS } from '../util/chainIds'

const asSwapuzPluginParams = asObject({
  apiKeys: asObject({ apiKey: asString, apiSecret: asString }),
  settings: asObject({
    latestIsoDate: asOptional(asString, '1970-01-01T00:00:00.000Z')
  })
})

const asSwapuzLeg = asObject({
  coin: asString,
  network: asEither(asString, asNull),
  amount: asNumber
})

const asSwapuzTx = asObject({
  uid: asString,
  createDate: asString,
  from: asSwapuzLeg,
  to: asSwapuzLeg,
  status: asString
})

const asSwapuzResponse = asObject({
  result: asObject({
    items: asArray(asUnknown),
    totalPages: asNumber
  })
})

type SwapuzPage = ReturnType<typeof asSwapuzResponse>['result']
export type SwapuzQuery = Array<[string, string]>
export type FetchSwapuzPage = (
  apiKeys: { apiKey: string; apiSecret: string },
  query: SwapuzQuery
) => Promise<SwapuzPage>

const API_HOST = 'https://api.swapuz.com'
const ORDERS_PATH = '/api/partner-api/v1/orders'
const PAGE_SIZE = 100

/**
 * Swapuz answers some user agents, node-fetch's default among them, with
 * status 200 and an unrelated canned order.
 */
const USER_AGENT = 'edge-reports-server'

const QUERY_LOOKBACK = 1000 * 60 * 60 * 24 * 5 // 5 days

/**
 * Orders up to this date are stored with the txids and deposit addresses of
 * the previous Swapuz API. The Partner API returns neither, so re-reading
 * those orders would erase them.
 */
const PARTNER_API_START = Date.parse('2026-07-31T21:35:03.681Z')

// The API allows 30 requests per minute
const RATE_LIMIT_WAIT_MS = 30000
const MAX_RATE_LIMIT_RETRIES = 4

/**
 * Every status an order can have once the user has paid. The remaining ones
 * (Created, Remaining, Overdue) are quotes that were never funded. Those are
 * about 97% of all orders, too many to page through at the API's rate limit.
 */
const FUNDED_STATUSES: Record<string, Status> = {
  Completed: 'complete',
  Exchange: 'processing',
  Hold: 'blocked',
  Pay: 'other',
  Profit: 'other',
  Returned: 'refunded',
  Withdrawal: 'withdrawing'
}

// Swapuz network codes to Edge pluginIds
const SWAPUZ_NETWORK_TO_PLUGIN_ID: ChainNameToPluginIdMapping = {
  ADA: 'cardano',
  ALGO: 'algorand',
  ARB: 'arbitrum',
  ARBITRUM: 'arbitrum',
  ATOM: 'cosmoshub',
  AVAX: 'avalanche',
  BASE: 'base',
  BCH: 'bitcoincash',
  BSC: 'binancesmartchain',
  BTC: 'bitcoin',
  CELO: 'celo',
  DASH: 'dash',
  DGB: 'digibyte',
  DOGE: 'dogecoin',
  DOT: 'polkadot',
  EOS: 'eos',
  ETC: 'ethereumclassic',
  ETH: 'ethereum',
  FIL: 'filecoin',
  FTM: 'fantom',
  HBAR: 'hedera',
  LTC: 'litecoin',
  MATIC: 'polygon',
  OPTIMISM: 'optimism',
  OSMO: 'osmosis',
  QTUM: 'qtum',
  RAVENCOIN: 'ravencoin',
  ROBINHOOD: 'robinhood',
  SOL: 'solana',
  SONIC: 'sonic',
  SUI: 'sui',
  THORCHAIN: 'thorchainrune',
  TLOS: 'telos',
  TON: 'ton',
  TRX: 'tron',
  WAXP: 'wax',
  XEC: 'ecash',
  XLM: 'stellar',
  XMR: 'monero',
  XRP: 'ripple',
  XTZ: 'tezos',
  ZEC: 'zcash'
}

// Native coins of networks whose code is not the coin's own code
const NATIVE_COINS: Record<string, string[]> = {
  ARB: ['ETH'],
  ARBITRUM: ['ETH'],
  BASE: ['ETH'],
  BSC: ['BNB'],
  MATIC: ['MATIC', 'POL'],
  OPTIMISM: ['ETH'],
  RAVENCOIN: ['RVN'],
  ROBINHOOD: ['ETH'],
  SONIC: ['S'],
  THORCHAIN: ['RUNE'],
  WAXP: ['WAX', 'WAXP']
}

export const querySwapuz = async (
  pluginParams: PluginParams,
  fetchPage: FetchSwapuzPage = fetchSwapuzPage
): Promise<PluginResult> => {
  const { log } = pluginParams
  const { settings, apiKeys } = asSwapuzPluginParams(pluginParams)
  let { latestIsoDate } = settings

  const createdFrom = new Date(
    Math.max(
      new Date(latestIsoDate).getTime() - QUERY_LOOKBACK,
      PARTNER_API_START
    )
  ).toISOString()

  // Keyed by order, since an order repeats on the next page when a newer one
  // arrives between two reads
  const transactions = new Map<string, StandardTx>()

  let page = 1
  let totalPages = 1
  while (page <= totalPages) {
    const result = await fetchPage(apiKeys, [
      ['createdFrom', createdFrom],
      ['page', page.toString()],
      ['pageSize', PAGE_SIZE.toString()],
      ...Object.keys(FUNDED_STATUSES).map((status): [string, string] => [
        'status',
        status
      ])
    ])
    totalPages = result.totalPages
    for (const rawTx of result.items) {
      let standardTx: StandardTx
      try {
        standardTx = processSwapuzTx(rawTx)
      } catch (e) {
        // One unreadable order must not hold back the orders behind it
        log.error(
          `Skipping unprocessable order ${JSON.stringify(rawTx)}: ${String(e)}`
        )
        continue
      }
      transactions.set(standardTx.orderId, standardTx)
      if (standardTx.isoDate > latestIsoDate) {
        latestIsoDate = standardTx.isoDate
      }
    }
    log(`page=${page}/${totalPages} createdFrom: ${createdFrom}`)
    page++
  }

  return {
    settings: { latestIsoDate },
    transactions: [...transactions.values()]
  }
}

export const swapuz: PartnerPlugin = {
  // queryFunc will take PluginSettings as arg and return PluginResult
  queryFunc: querySwapuz,
  // results in a PluginResult
  pluginName: 'Swapuz',
  pluginId: 'swapuz'
}

export function processSwapuzTx(rawTx: unknown): StandardTx {
  const tx = asSwapuzTx(rawTx)
  const { isoDate, timestamp } = smartIsoDateFromTimestamp(tx.createDate)
  const deposit = getAssetInfo(tx.from)
  const payout = getAssetInfo(tx.to)

  return {
    status: FUNDED_STATUSES[tx.status] ?? 'other',
    orderId: tx.uid,
    countryCode: null,
    depositTxid: undefined,
    depositCurrency: tx.from.coin.toUpperCase(),
    depositAddress: undefined,
    depositChainPluginId: deposit.chainPluginId,
    depositEvmChainId: deposit.evmChainId,
    depositTokenId: deposit.tokenId,
    depositAmount: tx.from.amount,
    direction: null,
    exchangeType: 'swap',
    paymentType: null,
    payoutTxid: undefined,
    payoutCurrency: tx.to.coin.toUpperCase(),
    payoutAddress: undefined,
    payoutChainPluginId: payout.chainPluginId,
    payoutEvmChainId: payout.evmChainId,
    payoutTokenId: payout.tokenId,
    payoutAmount: tx.to.amount,
    timestamp,
    isoDate,
    usdValue: -1,
    rawTx
  }
}

/**
 * Builds the query string and signature headers of a Partner API request.
 * See https://partner.swapuz.com/api-docs#partnerAuthentication
 */
export function signSwapuzRequest(
  apiKeys: { apiKey: string; apiSecret: string },
  query: SwapuzQuery,
  timestamp: string
): { canonicalQuery: string; headers: Record<string, string> } {
  const canonicalQuery = [...query]
    .sort(([nameA, valueA], [nameB, valueB]) =>
      nameA === nameB
        ? compareOrdinal(valueA, valueB)
        : compareOrdinal(nameA, nameB)
    )
    .map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`)
    .join('&')
  const canonicalRequest = [timestamp, 'GET', ORDERS_PATH, canonicalQuery].join(
    '\n'
  )

  return {
    canonicalQuery,
    headers: {
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
      'X-Api-Key': apiKeys.apiKey,
      'X-Api-Timestamp': timestamp,
      'X-Api-Signature': createHmac('sha512', apiKeys.apiSecret)
        .update(canonicalRequest, 'utf8')
        .digest('hex')
    }
  }
}

async function fetchSwapuzPage(
  apiKeys: { apiKey: string; apiSecret: string },
  query: SwapuzQuery
): Promise<SwapuzPage> {
  for (let attempt = 0; ; attempt++) {
    // The signature covers the timestamp, so every attempt is signed anew
    const { canonicalQuery, headers } = signSwapuzRequest(
      apiKeys,
      query,
      Date.now().toString()
    )
    const response = await retryFetch(
      `${API_HOST}${ORDERS_PATH}?${canonicalQuery}`,
      { method: 'GET', headers }
    )
    if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      await snooze(RATE_LIMIT_WAIT_MS)
      continue
    }
    if (!response.ok) {
      const text = await response.text()
      throw new Error(`Swapuz orders error ${response.status}: ${text}`)
    }
    return asSwapuzResponse(await response.json()).result
  }
}

/**
 * The chain comes from the order's network code. Swapuz does not return token
 * contracts, so only native coins get a tokenId.
 */
function getAssetInfo(
  leg: ReturnType<typeof asSwapuzLeg>
): {
  chainPluginId?: string
  evmChainId?: number
  tokenId?: EdgeTokenId
} {
  const coin = leg.coin.toUpperCase()
  const network = leg.network?.toUpperCase() ?? ''
  const chainPluginId = SWAPUZ_NETWORK_TO_PLUGIN_ID[network]
  if (chainPluginId == null) return {}

  const nativeCoins = NATIVE_COINS[network] ?? [network]
  return {
    chainPluginId,
    evmChainId: EVM_CHAIN_IDS[chainPluginId],
    tokenId: nativeCoins.includes(coin) ? null : undefined
  }
}

function compareOrdinal(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    character =>
      `%${character
        .charCodeAt(0)
        .toString(16)
        .toUpperCase()}`
  )
}
