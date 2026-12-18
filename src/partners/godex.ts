import {
  asArray,
  asMaybe,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue
} from 'cleaners'

import {
  PartnerPlugin,
  PluginParams,
  PluginResult,
  ScopedLog,
  StandardTx,
  Status
} from '../types'
import { retryFetch, safeParseFloat, smartIsoDateFromTimestamp } from '../util'
import {
  ChainNameToPluginIdMapping,
  createTokenId,
  EdgeTokenId,
  tokenTypes
} from '../util/asEdgeTokenId'
import { EVM_CHAIN_IDS } from '../util/chainIds'

const asGodexPluginParams = asObject({
  settings: asObject({
    latestIsoDate: asOptional(asString, '0')
  }),
  apiKeys: asObject({
    apiKey: asOptional(asString)
  })
})

// Godex started providing network_from_code/network_to_code fields on this date
// Transactions before this date are not required to have network codes
const GODEX_NETWORK_CODE_START_DATE = '2024-04-03T12:00:00.000Z'

// Godex network codes to Edge pluginIds
const GODEX_NETWORK_TO_PLUGINID: ChainNameToPluginIdMapping = {
  ADA: 'cardano',
  ALGO: 'algorand',
  ARBITRUM: 'arbitrum',
  ATOM: 'cosmoshub',
  AVAXC: 'avalanche',
  BASE: 'base',
  BCH: 'bitcoincash',
  BNB: 'binancesmartchain',
  BSC: 'binancesmartchain',
  BTC: 'bitcoin',
  BTG: 'bitcoingold',
  CELO: 'celo',
  DASH: 'dash',
  DGB: 'digibyte',
  DOGE: 'dogecoin',
  DOT: 'polkadot',
  EOS: 'eos',
  ETC: 'ethereumclassic',
  ETH: 'ethereum',
  ETHW: 'ethereumpow',
  FIL: 'filecoin',
  FIO: 'fio',
  FIRO: 'zcoin',
  FTM: 'fantom',
  HBAR: 'hedera',
  LTC: 'litecoin',
  MATIC: 'polygon',
  OP: 'optimism',
  OPTIMISM: 'optimism',
  OSMO: 'osmosis',
  PIVX: 'pivx',
  QTUM: 'qtum',
  RSK: 'rsk',
  RUNE: 'thorchainrune',
  RVN: 'ravencoin',
  SOL: 'solana',
  SUI: 'sui',
  TON: 'ton',
  TRX: 'tron',
  XEC: 'ecash',
  XLM: 'stellar',
  XMR: 'monero',
  XRP: 'ripple',
  XTZ: 'tezos',
  ZEC: 'zcash',
  ZKSYNC: 'zksync'
}

// Fallback for tokens that have orders but are missing from the Godex coins API
const DELISTED_TOKENS: Record<string, GodexAssetInfo> = {
  'PYUSD:ETH': {
    contractAddress: '0x6c3ea9036406852006290770bedfcaba0e23a0e8'
  },
  'TNSR:SOL': { contractAddress: 'TNSRxcUxoT9xBG3de7PiJyTDYu7kskLqcpddxnEJAS6' }
}

// Cleaner for Godex coins API response
const asGodexCoinNetwork = asObject({
  code: asString,
  contract_address: asOptional(asString),
  chain_id: asOptional(asString)
})

const asGodexCoin = asObject({
  code: asString,
  networks: asArray(asGodexCoinNetwork)
})

const asGodexCoinsResponse = asArray(asGodexCoin)

// Cache for Godex coins data
interface GodexAssetInfo {
  contractAddress?: string
  chainId?: number
}

/** The network calls the plugin makes, so tests can replace them. */
export interface GodexIo {
  fetch: typeof retryFetch
}

const defaultGodexIo: GodexIo = { fetch: retryFetch }

interface GodexCoinsCache {
  cache: Map<string, GodexAssetInfo>
  timestamp: number
}

// One coins cache per io, so a test's fake catalog never leaks into another
const godexCoinsCaches = new WeakMap<GodexIo, GodexCoinsCache>()
const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

async function getGodexCoinsCache(
  io: GodexIo,
  log: ScopedLog
): Promise<Map<string, GodexAssetInfo>> {
  const cached = godexCoinsCaches.get(io)
  if (cached != null && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.cache
  }

  const cache = new Map<string, GodexAssetInfo>()

  // Add delisted tokens first (can be overwritten by API if re-listed)
  for (const [key, value] of Object.entries(DELISTED_TOKENS)) {
    cache.set(key, value)
  }

  try {
    const url = 'https://api.godex.io/api/v1/coins'
    const result = await io.fetch(url, { method: 'GET' })
    if (!result.ok) {
      const text = await result.text()
      throw new Error(`Failed to fetch Godex coins: ${text}`)
    }
    const json = await result.json()
    const coins = asGodexCoinsResponse(json)

    for (const coin of coins) {
      for (const network of coin.networks) {
        // Key format: "COIN_CODE:NETWORK_CODE" e.g. "USDT:TRX"
        const key = `${coin.code}:${network.code}`
        cache.set(key, {
          contractAddress: network.contract_address ?? undefined,
          chainId:
            network.chain_id != null
              ? parseInt(network.chain_id, 10)
              : undefined
        })
      }
    }
    log(`Coins cache loaded: ${cache.size} entries`)
    godexCoinsCaches.set(io, { cache, timestamp: Date.now() })
    return cache
  } catch (e) {
    log.error(`Error loading coins cache: ${String(e)}`)
    throw e
  }
}

interface GodexEdgeAssetInfo {
  pluginId: string | undefined
  evmChainId: number | undefined
  tokenId: EdgeTokenId | undefined
}

// An asset with no chain or token ids
const NO_ASSET: GodexEdgeAssetInfo = {
  pluginId: undefined,
  evmChainId: undefined,
  tokenId: undefined
}

/**
 * Get Edge asset info from a Godex currency and network code. An asset the
 * plugin cannot resolve logs a warning and comes back empty, so the order is
 * still recorded and the rest of the run continues.
 */
async function getGodexEdgeAssetInfo(
  currencyCode: string,
  networkCode: string | undefined,
  isoDate: string,
  orderId: string,
  io: GodexIo,
  log: ScopedLog
): Promise<GodexEdgeAssetInfo> {
  const unresolved = (reason: string): GodexEdgeAssetInfo => {
    log.warn(`Godex: ${reason} for ${orderId}`)
    return NO_ASSET
  }

  if (networkCode == null) {
    // Older transactions without network codes cannot be backfilled
    if (isoDate < GODEX_NETWORK_CODE_START_DATE) return NO_ASSET
    return unresolved(`missing network code for ${currencyCode}`)
  }

  // Get pluginId from network code
  const pluginId = GODEX_NETWORK_TO_PLUGINID[networkCode]
  if (pluginId == null) {
    return unresolved(
      `unknown network code '${networkCode}' for ${currencyCode}`
    )
  }
  const result: GodexEdgeAssetInfo = { ...NO_ASSET, pluginId }

  // Get evmChainId if applicable
  result.evmChainId = EVM_CHAIN_IDS[pluginId]

  // Get contract address from cache
  const cache = await getGodexCoinsCache(io, log)
  const key = `${currencyCode}:${networkCode}`
  const assetInfo = cache.get(key)

  if (assetInfo == null) {
    // Some native coins (like SOL) aren't in Godex's coins API
    // If currencyCode matches networkCode, assume it's a native coin
    if (currencyCode === networkCode) {
      result.tokenId = null
      return result
    }
    return unresolved(
      `unknown currency code '${currencyCode}' for ${networkCode}`
    )
  }

  // Determine tokenId
  const tokenType = tokenTypes[pluginId]
  const contractAddress = assetInfo.contractAddress

  // For native assets (no contract address), tokenId is null
  // For tokens, use createTokenId
  if (contractAddress != null && contractAddress !== '') {
    try {
      result.tokenId = createTokenId(tokenType, currencyCode, contractAddress)
    } catch (e) {
      return unresolved(
        `no tokenId for ${currencyCode} on ${networkCode}: ${String(e)}`
      )
    }
  } else {
    // Native asset, tokenId is null
    result.tokenId = null
  }

  return result
}

const asGodexStatus = asMaybe(
  asValue(
    'success',
    'wait',
    'overdue',
    'refund',
    'exchanging',
    'sending_confirmation',
    'other'
  ),
  'other'
)

const asGodexTx = asObject({
  status: asGodexStatus,
  transaction_id: asString,
  hash_in: asOptional(asString, ''),
  deposit: asString,
  coin_from: asString,
  deposit_amount: asString,
  withdrawal: asString,
  coin_to: asString,
  withdrawal_amount: asString,
  created_at: asString,
  network_from_code: asOptional(asString),
  network_to_code: asOptional(asString)
})

const asGodexResult = asArray(asUnknown)

type GodexTx = ReturnType<typeof asGodexTx>
type GodexStatus = ReturnType<typeof asGodexStatus>

const LIMIT = 100
const QUERY_LOOKBACK = 1000 * 60 * 60 * 24 * 5 // 5 days
const statusMap: { [key in GodexStatus]: Status } = {
  success: 'complete',
  wait: 'pending',
  overdue: 'expired',
  refund: 'refunded',
  exchanging: 'processing',
  sending_confirmation: 'other',
  other: 'other'
}

export async function queryGodex(
  pluginParams: PluginParams,
  io: GodexIo = defaultGodexIo
): Promise<PluginResult> {
  const { log } = pluginParams
  const { settings, apiKeys } = asGodexPluginParams(pluginParams)
  const { apiKey } = apiKeys
  let { latestIsoDate } = settings
  // let latestIsoDate = '2023-01-04T19:36:46.000Z'

  if (typeof apiKey !== 'string') {
    return { settings: { latestIsoDate }, transactions: [] }
  }

  const standardTxs: StandardTx[] = []
  let previousTimestamp = new Date(latestIsoDate).getTime() - QUERY_LOOKBACK
  if (previousTimestamp < 0) previousTimestamp = 0
  const previousLatestIsoDate = new Date(previousTimestamp).toISOString()

  let done = false
  let offset = 0
  try {
    while (!done) {
      let oldestIsoDate = '999999999999999999999999999999999999'

      const url = `https://api.nrnb.io/api/v1/affiliate/history?limit=${LIMIT}&offset=${offset}`
      const headers = {
        'public-key': apiKey
      }

      const result = await io.fetch(url, { method: 'GET', headers: headers })
      const resultJSON = await result.json()
      const txs = asGodexResult(resultJSON)

      for (const rawTx of txs) {
        const standardTx = await processGodexTx(rawTx, pluginParams, io)
        standardTxs.push(standardTx)
        if (standardTx.isoDate > latestIsoDate) {
          latestIsoDate = standardTx.isoDate
        }
        if (standardTx.isoDate < oldestIsoDate) {
          oldestIsoDate = standardTx.isoDate
        }
        if (standardTx.isoDate < previousLatestIsoDate && !done) {
          log(`done: date ${standardTx.isoDate} < ${previousLatestIsoDate}`)
          done = true
        }
      }
      log(`oldestIsoDate ${oldestIsoDate}`)

      offset += LIMIT
      // this is if the end of the database is reached
      if (txs.length < LIMIT) {
        done = true
      }
    }
  } catch (e) {
    log.error(String(e))
    throw e
  }
  const out: PluginResult = {
    settings: { latestIsoDate },
    transactions: standardTxs
  }
  return out
}
export const godex: PartnerPlugin = {
  // queryFunc will take PluginSettings as arg and return PluginResult
  queryFunc: queryGodex,
  // results in a PluginResult
  pluginName: 'Godex',
  pluginId: 'godex'
}

/**
 * Parse Godex's created_at, which older orders send as unix seconds and newer
 * orders as an ISO string. A string without a timezone is UTC. Anything else
 * throws, so a run never stores a guessed date.
 */
export function parseGodexDate(
  createdAt: string
): { isoDate: string; timestamp: number } {
  if (/^\d+$/.test(createdAt)) {
    return smartIsoDateFromTimestamp(Number(createdAt))
  }
  const hasTimezone = /(Z|[+-]\d{2}:\d{2})$/.test(createdAt)
  const date = new Date(hasTimezone ? createdAt : `${createdAt}Z`)
  if (isNaN(date.getTime())) {
    throw new Error(`Godex: unparseable created_at '${createdAt}'`)
  }
  return { isoDate: date.toISOString(), timestamp: date.getTime() / 1000 }
}

export async function processGodexTx(
  rawTx: unknown,
  pluginParams: PluginParams,
  io: GodexIo = defaultGodexIo
): Promise<StandardTx> {
  const { log } = pluginParams
  const tx: GodexTx = asGodexTx(rawTx)
  const { isoDate, timestamp } = parseGodexDate(tx.created_at)

  // Extract network codes from tx
  const networkFromCode = tx.network_from_code
  const networkToCode = tx.network_to_code

  // Get deposit asset info
  const depositCurrency = tx.coin_from.toUpperCase()
  const depositAssetInfo = await getGodexEdgeAssetInfo(
    depositCurrency,
    networkFromCode,
    isoDate,
    tx.transaction_id,
    io,
    log
  )

  // Get payout asset info
  const payoutCurrency = tx.coin_to.toUpperCase()
  const payoutAssetInfo = await getGodexEdgeAssetInfo(
    payoutCurrency,
    networkToCode,
    isoDate,
    tx.transaction_id,
    io,
    log
  )

  const standardTx: StandardTx = {
    status: statusMap[tx.status],
    orderId: tx.transaction_id,
    countryCode: null,
    depositTxid: tx.hash_in,
    depositAddress: tx.deposit,
    depositCurrency,
    depositChainPluginId: depositAssetInfo.pluginId,
    depositEvmChainId: depositAssetInfo.evmChainId,
    depositTokenId: depositAssetInfo.tokenId,
    depositAmount: safeParseFloat(tx.deposit_amount),
    direction: null,
    exchangeType: 'swap',
    paymentType: null,
    payoutTxid: undefined,
    payoutAddress: tx.withdrawal,
    payoutCurrency,
    payoutChainPluginId: payoutAssetInfo.pluginId,
    payoutEvmChainId: payoutAssetInfo.evmChainId,
    payoutTokenId: payoutAssetInfo.tokenId,
    payoutAmount: safeParseFloat(tx.withdrawal_amount),
    timestamp,
    isoDate,
    usdValue: -1,
    rawTx: rawTx
  }
  return standardTx
}
