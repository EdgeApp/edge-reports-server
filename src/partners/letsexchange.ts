import {
  asArray,
  asEither,
  asMaybe,
  asNull,
  asNumber,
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
import { retryFetch, safeParseFloat, snooze } from '../util'
import { createTokenId, EdgeTokenId, tokenTypes } from '../util/asEdgeTokenId'
import { EVM_CHAIN_IDS } from '../util/chainIds'

const MAX_RETRIES = 5
const QUERY_INTERVAL_MS = 1000 * 60 * 60 * 24 * 30 // 30 days in milliseconds
const QUERY_ROLLBACK_MS = 1000 * 60 * 60 * 24 * 7 // 7 days in milliseconds
const LETSEXCHANGE_START_DATE = '2022-02-01T00:00:00.000Z'

/**
 * Max number of new transactions to save. This is to prevent overloading the db
 * write and potentially causing a timeout or failure. The query will be retried
 * starting from where it left off.
 */
const MAX_NEW_TRANSACTIONS = 100000

export const asLetsExchangePluginParams = asObject({
  settings: asObject({
    latestIsoDate: asOptional(asString, LETSEXCHANGE_START_DATE)
  }),
  apiKeys: asObject({
    affiliateId: asString,
    apiKey: asString
  })
})

const asLetsExchangeStatus = asMaybe(
  asValue(
    'wait',
    'confirmation',
    'confirmed',
    'exchanging',
    'overdue',
    'refund',
    'sending',
    'transferring',
    'sending_confirmation',
    'success',
    'aml_check_failed',
    'error',
    'canceled'
  ),
  'other'
)

// Cleaner for the new v2 API response
const asLetsExchangeTx = asObject({
  status: asLetsExchangeStatus,
  transaction_id: asString,
  hash_in: asMaybe(asString, ''),
  deposit: asString,
  coin_from: asString,
  deposit_amount: asString,
  withdrawal: asString,
  coin_to: asString,
  withdrawal_amount: asString,
  created_at: asString,
  // Older network fields from v1 API
  network_from_code: asOptional(asEither(asString, asNull), null),
  network_to_code: asOptional(asEither(asString, asNull), null),
  // Network fields for asset info from v2 API
  coin_from_network: asOptional(asEither(asString, asNull), null),
  coin_to_network: asOptional(asEither(asString, asNull), null),
  // Contract addresses from v2 API
  coin_from_contract_address: asOptional(asEither(asString, asNull), null),
  coin_to_contract_address: asOptional(asEither(asString, asNull), null)
})

// Pagination response from v2 API
const asLetsExchangeV2Result = asObject({
  current_page: asNumber,
  last_page: asNumber,
  data: asArray(asUnknown)
})

// Cleaner for coins API response
const asLetsExchangeCoin = asObject({
  code: asString,
  network_code: asString,
  contract_address: asEither(asString, asNull),
  chain_id: asEither(asString, asNull)
})

const asLetsExchangeCoinsResult = asArray(asUnknown)

type LetsExchangeStatus = ReturnType<typeof asLetsExchangeStatus>

const LIMIT = 1000

// Date when LetsExchange API started providing coin_from_network/coin_to_network fields.
// Based on direct API testing (Dec 2024), network fields are available for all
// transactions back to approximately Feb 23, 2022.
// Transactions before this date may be missing network fields and won't be backfilled.
// Transactions on or after this date MUST have network fields or will throw.
const NETWORK_FIELDS_AVAILABLE_DATE = '2022-02-24T00:00:00.000Z'

const statusMap: { [key in LetsExchangeStatus]: Status } = {
  wait: 'pending',
  confirmation: 'confirming',
  confirmed: 'processing',
  exchanging: 'processing',
  overdue: 'expired',
  refund: 'refunded',
  sending: 'processing',
  transferring: 'processing',
  sending_confirmation: 'withdrawing',
  success: 'complete',
  aml_check_failed: 'blocked',
  canceled: 'cancelled',
  error: 'failed',
  other: 'other'
}

// Map LetsExchange network codes to Edge pluginIds
// Values from coin_from_network / coin_to_network fields
const LETSEXCHANGE_NETWORK_TO_PLUGIN_ID: Record<string, string> = {
  ADA: 'cardano',
  ALGO: 'algorand',
  ARBITRUM: 'arbitrum',
  ARRR: 'piratechain',
  ATOM: 'cosmoshub',
  AVAX: 'avalanche',
  AVAXC: 'avalanche',
  BASE: 'base',
  BCH: 'bitcoincash',
  BEP2: 'binance',
  BEP20: 'binancesmartchain',
  BNB: 'binancesmartchain',
  BSV: 'bitcoinsv',
  BTC: 'bitcoin',
  BTG: 'bitcoingold',
  CELO: 'celo',
  CORE: 'coreum',
  COREUM: 'coreum',
  CTXC: 'cortex',
  DASH: 'dash',
  DGB: 'digibyte',
  DOGE: 'dogecoin',
  DOT: 'polkadot',
  EOS: 'eos',
  ERC20: 'ethereum',
  ETC: 'ethereumclassic',
  ETH: 'ethereum',
  ETHW: 'ethereumpow',
  EVER: 'everscale', // Everscale - not supported by Edge
  FIL: 'filecoin',
  FIO: 'fio',
  FIRO: 'zcoin',
  FTM: 'fantom',
  GRS: 'groestlcoin',
  HBAR: 'hedera',
  HYPEEVM: 'hyperevm',
  LTC: 'litecoin',
  MATIC: 'polygon',
  OPTIMISM: 'optimism',
  OSMO: 'osmosis',
  PIVX: 'pivx',
  QTUM: 'qtum',
  PLS: 'pulsechain',
  POL: 'polygon',
  ROBINHOOD: 'robinhood',
  RSK: 'rsk',
  RUNE: 'thorchainrune',
  RVN: 'ravencoin',
  SOL: 'solana',
  SONIC: 'sonic',
  SUI: 'sui',
  TLOS: 'telos',
  TON: 'ton',
  TRC20: 'tron',
  TRX: 'tron',
  WAXL: 'axelar',
  XEC: 'ecash',
  XLM: 'stellar',
  XMR: 'monero',
  XRP: 'ripple',
  XTZ: 'tezos',
  ZANO: 'zano',
  ZEC: 'zcash',
  ZKSERA: 'zksync',
  ZKSYNC: 'zksync'
}

// When the API omits network fields, infer native chain from currency code.
// Only unambiguous 1:1 native-ticker cases (not USDT, USDC, BNB, etc.).
const LETSEXCHANGE_CURRENCY_TO_DEFAULT_NETWORK: Record<string, string> = {
  ADA: 'ADA',
  ALGO: 'ALGO',
  ARRR: 'ARRR',
  ATOM: 'ATOM',
  AVAX: 'AVAXC',
  BCH: 'BCH',
  BSV: 'BSV',
  BTC: 'BTC',
  BTG: 'BTG',
  CELO: 'CELO',
  COREUM: 'COREUM',
  DASH: 'DASH',
  DGB: 'DGB',
  DOGE: 'DOGE',
  DOT: 'DOT',
  EOS: 'EOS',
  ETC: 'ETC',
  ETH: 'ETH',
  ETHW: 'ETHW',
  FIL: 'FIL',
  FIO: 'FIO',
  FIRO: 'FIRO',
  FTM: 'FTM',
  GRS: 'GRS',
  HBAR: 'HBAR',
  LTC: 'LTC',
  MATIC: 'MATIC',
  PIVX: 'PIVX',
  POL: 'POL',
  PLS: 'PLS',
  QTUM: 'QTUM',
  RUNE: 'RUNE',
  RVN: 'RVN',
  SOL: 'SOL',
  SONIC: 'SONIC',
  SUI: 'SUI',
  TLOS: 'TLOS',
  TON: 'TON',
  TRX: 'TRX',
  XEC: 'XEC',
  XLM: 'XLM',
  XMR: 'XMR',
  XRP: 'XRP',
  XTZ: 'XTZ',
  ZANO: 'ZANO',
  ZEC: 'ZEC'
}

/**
 * Resolves the network for an order.
 *
 * Returns `null` for the two cases that mean different things, so the caller
 * can tell them apart: an order predating the API's network fields is an
 * expected gap, while a recent order we cannot resolve is a mapping hole that
 * must be reported rather than absorbed. `unresolved` marks the second.
 */
function resolveNetworkCode(
  network: string | null,
  currencyCode: string,
  isoDate: string
): { network: string | null; unresolved: boolean } {
  if (network != null) return { network, unresolved: false }
  // Predates the API exposing network fields at all: nothing to report.
  if (isoDate < NETWORK_FIELDS_AVAILABLE_DATE) {
    return { network: null, unresolved: false }
  }
  const currencyUpper = currencyCode.toUpperCase()
  const fallback = LETSEXCHANGE_CURRENCY_TO_DEFAULT_NETWORK[currencyUpper]
  if (fallback != null) return { network: fallback, unresolved: false }
  return { network: null, unresolved: true }
}

// Native token placeholder addresses that should be treated as null (native coin)
// All values should be lowercase for case-insensitive matching
const NATIVE_TOKEN_ADDRESSES = new Set([
  '0', // Native token placeholder
  '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', // Common EVM native placeholder
  'so11111111111111111111111111111111111111111', // Wrapped SOL (treat as native)
  'arbieth',
  'cchain',
  'eosio.token',
  'hjgfhj',
  'matic',
  'pol',
  'xmr1'
])

// Mapping of chain plugin IDs and currency code to contract address.
const LETSEXCHANGE_NETWORK_CURRENCY_CODE_TO_CONTRACT_ADDRESS: Record<
  string,
  Record<string, string>
> = {
  binance: {
    COTI: 'COTI-CBB'
  }
}

// In-memory cache for currency contract addresses
// Key format: `${code}_${network_code}` (both lowercase)
interface CoinInfo {
  contractAddress: string | null
  chainId: string | null
}

let coinCache: Map<string, CoinInfo> | null = null
let coinCacheApiKey: string | null = null
let coinCacheTimestamp = 0
const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

async function fetchCoinCache(apiKey: string, log: ScopedLog): Promise<void> {
  if (
    coinCache != null &&
    coinCacheApiKey === apiKey &&
    Date.now() - coinCacheTimestamp < CACHE_TTL_MS
  ) {
    return // Already cached
  }

  log('Fetching coins for cache...')

  const response = await retryFetch(
    'https://api.letsexchange.io/api/v1/coins',
    {
      headers: {
        Authorization: `Bearer ${apiKey}`
      },
      method: 'GET'
    }
  )

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`Failed to fetch LetsExchange coins: ${text}`)
  }

  setLetsExchangeCoins(apiKey, await response.json())
  log(`Cached ${coinCache?.size ?? 0} coins`)
}

/**
 * Seed the coin cache for an API key from a /v1/coins response. Split out of
 * fetchCoinCache so tests can seed the cache without the network.
 */
export function setLetsExchangeCoins(apiKey: string, response: unknown): void {
  const coins = asLetsExchangeCoinsResult(response)
  const newCache = new Map<string, CoinInfo>()
  for (const rawCoin of coins) {
    try {
      const coin = asLetsExchangeCoin(rawCoin)
      // Create key from code and network_code (both lowercase)
      const key = `${coin.code.toLowerCase()}_${coin.network_code.toLowerCase()}`
      newCache.set(key, {
        contractAddress: coin.contract_address,
        chainId: coin.chain_id
      })
    } catch {
      // Skip coins that don't match our cleaner
    }
  }

  coinCache = newCache
  coinCacheApiKey = apiKey
  coinCacheTimestamp = Date.now()
}

interface AssetInfo {
  chainPluginId: string
  evmChainId: number | undefined
  tokenId: EdgeTokenId
}

function getAssetInfo(
  initialNetwork: string | null,
  currencyCode: string,
  contractAddress: string | null,
  isoDate: string,
  log: PluginParams['log']
): AssetInfo | undefined {
  const { network, unresolved } = resolveNetworkCode(
    initialNetwork,
    currencyCode,
    isoDate
  )
  if (network == null) {
    // A recent order whose network we cannot resolve loses chainPluginId,
    // evmChainId and tokenId permanently, and the asset then gets priced by
    // currency code alone. Silently is the one way that must not happen (see
    // the same policy stated in changenow.ts and nexchange.ts), so name the
    // currency that needs adding to LETSEXCHANGE_CURRENCY_TO_DEFAULT_NETWORK.
    if (unresolved) {
      // The fallback map is native-ticker only, on purpose, so pointing every
      // case at it would be wrong advice: inventing a default network for a
      // multi-chain ticker like USDT or USDC would mis-attribute the asset
      // rather than fix anything. Which remedy applies depends on the ticker,
      // so say so instead of guessing.
      log.error(
        `LetsExchange: no network for ${currencyCode} on a ${isoDate} order; chain and token data dropped. If ${currencyCode} exists on exactly one chain, add it to LETSEXCHANGE_CURRENCY_TO_DEFAULT_NETWORK; if it is multi-chain, the API omitted the network field and the gap has to be raised with LetsExchange.`
      )
    }
    return undefined
  }

  const networkUpper = network.toUpperCase()
  const chainPluginId = LETSEXCHANGE_NETWORK_TO_PLUGIN_ID[networkUpper]

  if (chainPluginId == null) {
    throw new Error(
      `Unknown network "${initialNetwork}" for currency ${currencyCode}. Add mapping to LETSEXCHANGE_NETWORK_TO_PLUGIN_ID.`
    )
  }

  // Get evmChainId if this is an EVM chain
  const evmChainId = EVM_CHAIN_IDS[chainPluginId]
  const tokenType = tokenTypes[chainPluginId]

  // Determine tokenId from the contract address in the response
  let tokenId: EdgeTokenId = null
  const overrideContractAddress =
    LETSEXCHANGE_NETWORK_CURRENCY_CODE_TO_CONTRACT_ADDRESS[chainPluginId]?.[
      currencyCode
    ]
  if (overrideContractAddress != null) {
    contractAddress = overrideContractAddress
  }

  if (contractAddress == null) {
    // Try to lookup contract address from cache
    const key = `${currencyCode.toLowerCase()}_${network.toLowerCase()}`
    const coinInfo = coinCache?.get(key)
    if (coinInfo != null) {
      contractAddress = coinInfo.contractAddress
    } else {
      // Try appending the network to the currency code
      const backupKey = `${currencyCode.toLowerCase()}-${network.toLowerCase()}_${network.toLowerCase()}`
      const backupCoinInfo = coinCache?.get(backupKey)
      if (backupCoinInfo != null) {
        contractAddress = backupCoinInfo.contractAddress
      }
    }
  }

  if (
    contractAddress != null &&
    !NATIVE_TOKEN_ADDRESSES.has(contractAddress.toLowerCase()) &&
    contractAddress.toLowerCase() !== currencyCode.toLowerCase()
  ) {
    if (tokenType == null) {
      throw new Error(
        `Unknown tokenType for chainPluginId "${chainPluginId}" (currency: ${currencyCode}, contract: ${contractAddress}). Add tokenType to tokenTypes.`
      )
    }
    // createTokenId will throw if the chain doesn't support tokens
    tokenId = createTokenId(tokenType, currencyCode, contractAddress)
  }

  return { chainPluginId, evmChainId, tokenId }
}

export async function queryLetsExchange(
  pluginParams: PluginParams
): Promise<PluginResult> {
  const { log } = pluginParams
  const { settings, apiKeys } = asLetsExchangePluginParams(pluginParams)
  const { apiKey } = apiKeys
  let { latestIsoDate } = settings

  const standardTxs: StandardTx[] = []
  let queryError: string | undefined
  const headers = {
    Authorization: 'Bearer ' + apiKey
  }

  // Query from the saved date forward in 30-day chunks (oldest to newest)
  let windowStart = new Date(latestIsoDate).getTime() - QUERY_ROLLBACK_MS
  const now = Date.now()
  let done = false
  // Index of the first tx newer than the saved progress. -1 until we see one.
  // Using -1 (not 0) prevents the MAX_NEW_TRANSACTIONS counter from counting
  // old rollback-window txs before any new tx is encountered.
  let newTxStart: number = -1

  // Outer loop: iterate over 30-day windows
  while (windowStart < now && !done) {
    const windowEnd = Math.min(windowStart + QUERY_INTERVAL_MS, now)
    const startTimestamp = Math.floor(windowStart / 1000)
    const endTimestamp = Math.floor(windowEnd / 1000)

    const windowStartIso = new Date(windowStart).toISOString()
    const windowEndIso = new Date(windowEnd).toISOString()
    log(`Querying ${windowStartIso} to ${windowEndIso}`)

    let page = 1
    let retry = 0

    // Inner loop: paginate through results within this window
    while (!done) {
      const url = `https://api.letsexchange.io/api/v2/transactions-list?limit=${LIMIT}&page=${page}&start_date=${startTimestamp}&end_date=${endTimestamp}`

      try {
        const result = await retryFetch(url, { headers, method: 'GET' })
        if (!result.ok) {
          const text = await result.text()
          log.error(`error at page ${page}: ${text}`)
          throw new Error(text)
        }
        const resultJSON = await result.json()
        const resultData = asLetsExchangeV2Result(resultJSON)
        const txs = resultData.data
        const currentPage = resultData.current_page
        const lastPage = resultData.last_page

        for (const rawTx of txs) {
          const standardTx = await processLetsExchangeTx(rawTx, pluginParams)
          standardTxs.push(standardTx)
          if (standardTx.isoDate > latestIsoDate) {
            if (newTxStart === -1) {
              newTxStart = standardTxs.length - 1
            }
            latestIsoDate = standardTx.isoDate
          }
        }

        const newTxs = newTxStart === -1 ? 0 : standardTxs.length - newTxStart
        log(
          `page ${page}/${lastPage} latestIsoDate ${latestIsoDate} newTxs: ${newTxs}/${MAX_NEW_TRANSACTIONS}`
        )

        // Check if we've reached the last page for this window
        if (currentPage >= lastPage || txs.length === 0) {
          break
        }

        page++
        retry = 0
        if (newTxs >= MAX_NEW_TRANSACTIONS) {
          latestIsoDate = windowStartIso
          log.warn(
            `Max new transactions reached, saving progress at ${latestIsoDate}`
          )
          done = true
          break
        }
      } catch (e) {
        log.error(String(e))
        // Retry a few times with time delay to prevent throttling
        retry++
        if (retry <= MAX_RETRIES) {
          log.warn(`Snoozing ${5 * retry}s`)
          await snooze(5000 * retry)
        } else {
          // We can safely save our progress since we go from oldest to newest.
          queryError = String(e)
          latestIsoDate = windowStartIso
          done = true
          log.error(`Max retries reached, saving progress at ${latestIsoDate}`)
        }
      }
    }

    // Move to the next 30-day window
    windowStart = windowEnd
  }

  const out: PluginResult = {
    settings: { latestIsoDate },
    transactions: standardTxs,
    error: queryError
  }
  return out
}

export const letsexchange: PartnerPlugin = {
  // queryFunc will take PluginSettings as arg and return PluginResult
  queryFunc: queryLetsExchange,
  // results in a PluginResult
  pluginName: 'LetsExchange',
  pluginId: 'letsexchange'
}

export async function processLetsExchangeTx(
  rawTx: unknown,
  pluginParams: PluginParams
): Promise<StandardTx> {
  const { apiKeys } = asLetsExchangePluginParams(pluginParams)
  const { apiKey } = apiKeys
  const { log } = pluginParams

  await fetchCoinCache(apiKey, log)

  const tx = asLetsExchangeTx(rawTx)

  // created_at is in format "2025-12-13 07:22:50" (UTC assumed) or UNIX timestamp (10 digits)
  let date: Date
  if (/^\d{10}$/.test(tx.created_at)) {
    date = new Date(parseInt(tx.created_at) * 1000)
  } else {
    date = new Date(tx.created_at.replace(' ', 'T') + 'Z')
  }
  const timestamp = Math.floor(date.getTime() / 1000)
  const isoDate = date.toISOString()

  // Get deposit asset info using contract address from API response
  const depositAsset = getAssetInfo(
    tx.coin_from_network ?? tx.network_from_code,
    tx.coin_from,
    tx.coin_from_contract_address,
    isoDate,
    log
  )
  // Get payout asset info using contract address from API response
  const payoutAsset = getAssetInfo(
    tx.coin_to_network ?? tx.network_to_code,
    tx.coin_to,
    tx.coin_to_contract_address,
    isoDate,
    log
  )

  const status = statusMap[tx.status]
  if (status == null) {
    throw new Error(`Unknown LetsExchange status "${tx.status}"`)
  }

  const standardTx: StandardTx = {
    status,
    orderId: tx.transaction_id,
    countryCode: null,
    depositTxid: tx.hash_in,
    depositAddress: tx.deposit,
    depositCurrency: tx.coin_from.toUpperCase(),
    depositChainPluginId: depositAsset?.chainPluginId,
    depositEvmChainId: depositAsset?.evmChainId,
    depositTokenId: depositAsset?.tokenId,
    depositAmount: safeParseFloat(tx.deposit_amount),
    direction: null,
    exchangeType: 'swap',
    paymentType: null,
    payoutTxid: undefined,
    payoutAddress: tx.withdrawal,
    payoutCurrency: tx.coin_to.toUpperCase(),
    payoutChainPluginId: payoutAsset?.chainPluginId,
    payoutEvmChainId: payoutAsset?.evmChainId,
    payoutTokenId: payoutAsset?.tokenId,
    payoutAmount: safeParseFloat(tx.withdrawal_amount),
    timestamp,
    isoDate,
    usdValue: -1,
    rawTx
  }
  return standardTx
}
