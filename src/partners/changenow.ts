import {
  asArray,
  asMaybe,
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
import { describeRawTx, retryFetch, snooze } from '../util'
import {
  ChainNameToPluginIdMapping,
  createTokenId,
  EdgeTokenId,
  tokenTypes
} from '../util/asEdgeTokenId'
import { EVM_CHAIN_IDS } from '../util/chainIds'

// Map ChangeNow network names to Edge pluginIds
const CHANGENOW_NETWORK_TO_PLUGIN_ID: ChainNameToPluginIdMapping = {
  ada: 'cardano',
  algo: 'algorand',
  arbitrum: 'arbitrum',
  atom: 'cosmoshub',
  avaxc: 'avalanche',
  axl: 'axelar',
  base: 'base',
  bch: 'bitcoincash',
  binance: 'binance',
  bnb: 'binance',
  bsc: 'binancesmartchain',
  bsv: 'bitcoinsv',
  btg: 'bitcoingold',
  btc: 'bitcoin',
  celo: 'celo',
  cchain: 'avalanche',
  coreum: 'coreum',
  dash: 'dash',
  dgb: 'digibyte',
  dgtx: 'dgtx',
  doge: 'dogecoin',
  dot: 'polkadot',
  ebst: 'eboost',
  eos: 'eos',
  etc: 'ethereumclassic',
  eth: 'ethereum',
  ethw: 'ethereumpow',
  eurs: 'eurs',
  fct: 'factom',
  fil: 'filecoin',
  fio: 'fio',
  firo: 'zcoin',
  ftm: 'fantom',
  grs: 'groestlcoin',
  hbar: 'hedera',
  hood: 'robinhood',
  kin: 'kin',
  ltc: 'litecoin',
  matic: 'polygon',
  mon: 'monad',
  noah: 'noah',
  one: 'harmony',
  op: 'optimism',
  opbnb: 'opbnb',
  optimism: 'optimism',
  osmo: 'osmosis',
  pivx: 'pivx',
  pls: 'pulsechain',
  ptoy: 'ptoy',
  pulse: 'pulsechain',
  qtum: 'qtum',
  rune: 'thorchain',
  rvn: 'ravencoin',
  smart: 'smartcash',
  sol: 'solana',
  sonic: 'sonic',
  stx: 'stacks',
  sui: 'sui',
  theta: 'theta',
  ton: 'ton',
  trx: 'tron',
  vet: 'vechain',
  vtc: 'vertcoin',
  waxp: 'wax',
  xchain: 'avalanchexchain',
  xec: 'ecash',
  xlm: 'stellar',
  xmr: 'monero',
  xrp: 'ripple',
  xtz: 'tezos',
  xzc: 'zcoin',
  zec: 'zcash',
  zksync: 'zksync'
}

// Cleaner for ChangeNow currency API response
const asChangeNowCurrency = asObject({
  ticker: asString,
  network: asString,
  tokenContract: asOptional(asString),
  legacyTicker: asOptional(asString)
})

const asChangeNowCurrencyArray = asArray(asChangeNowCurrency)

export type ChangeNowCurrency = ReturnType<typeof asChangeNowCurrency>

// In-memory cache for currency lookups
// Key format: "ticker:network" -> tokenContract
interface CurrencyCache {
  currencies: Map<string, string | null> // ticker:network -> tokenContract
  loaded: boolean
}

const currencyCache: CurrencyCache = {
  currencies: new Map<string, string | null>(),
  loaded: false
}
let currencyCacheTimestamp = 0
const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

/**
 * Replace the currency cache with the given ChangeNow currency list. Tests
 * seed the cache through this instead of the network.
 */
export function setChangeNowCurrencies(currencies: ChangeNowCurrency[]): void {
  // Build a fresh map and swap atomically so concurrent readers never see
  // a partially-populated cache (clearing the existing map in-place would
  // race with other callers reading mid-refresh).
  const newMap = new Map<string, string | null>()
  for (const currency of currencies) {
    const key = `${currency.ticker.toLowerCase()}:${currency.network.toLowerCase()}`
    newMap.set(key, currency.tokenContract ?? null)

    // Also cache by legacyTicker if different from ticker
    if (
      currency.legacyTicker != null &&
      currency.legacyTicker !== currency.ticker
    ) {
      const legacyKey = `${currency.legacyTicker.toLowerCase()}:${currency.network.toLowerCase()}`
      newMap.set(legacyKey, currency.tokenContract ?? null)
    }
  }

  currencyCache.currencies = newMap
  currencyCache.loaded = true
  currencyCacheTimestamp = Date.now()
}

/**
 * Fetch all currencies from ChangeNow API and populate the cache
 */
async function loadCurrencyCache(
  log: ScopedLog,
  apiKey?: string
): Promise<void> {
  if (
    currencyCache.loaded &&
    Date.now() - currencyCacheTimestamp < CACHE_TTL_MS
  ) {
    return
  }

  try {
    // The exchange/currencies endpoint doesn't require authentication.
    // Fetch the full list (omit `active=true`): historical transactions can
    // reference currencies that ChangeNow has since deactivated/delisted (e.g.
    // DASH). Filtering to active-only drops those entries, causing a cache miss
    // and a fail-closed halt on otherwise-valid historical transactions.
    const url = 'https://api.changenow.io/v2/exchange/currencies'
    const response = await retryFetch(url, {
      method: 'GET'
    })

    if (!response.ok) {
      const text = await response.text()
      throw new Error(`Failed to fetch currencies: ${text}`)
    }

    const result = await response.json()
    const currencies = asChangeNowCurrencyArray(result)

    setChangeNowCurrencies(currencies)
    log(`Currency cache loaded with ${currencies.length} entries`)
  } catch (e) {
    log.error(`Error loading currency cache: ${e}`)
    throw e
  }
}

/**
 * Look up contract address from cache
 */
function getContractFromCache(
  ticker: string,
  network: string
): string | null | undefined {
  const key = `${ticker.toLowerCase()}:${network.toLowerCase()}`
  if (currencyCache.currencies.has(key)) {
    return currencyCache.currencies.get(key)
  }
  // Return undefined if not in cache (different from null which means native token)
  return undefined
}

const asChangeNowStatus = asMaybe(
  asValue('finished', 'waiting', 'expired'),
  'other'
)

const asChangeNowTx = asObject({
  createdAt: asString,
  requestId: asString,
  status: asChangeNowStatus,
  payin: asObject({
    currency: asString,
    network: asString,
    address: asString,
    amount: asOptional(asNumber),
    expectedAmount: asOptional(asNumber),
    hash: asOptional(asString)
  }),
  payout: asObject({
    currency: asString,
    network: asString,
    address: asString,
    amount: asOptional(asNumber),
    expectedAmount: asOptional(asNumber),
    hash: asOptional(asString)
  })
})

const asChangeNowResult = asObject({ exchanges: asArray(asUnknown) })

type ChangeNowTx = ReturnType<typeof asChangeNowTx>
type ChangeNowStatus = ReturnType<typeof asChangeNowStatus>

// Custom plugin params cleaner
const asChangeNowPluginParams = asObject({
  apiKeys: asObject({
    apiKey: asOptional(asString)
  }),
  settings: asObject({
    latestIsoDate: asOptional(asString, '1970-01-01T00:00:00.000Z')
  })
})

type ChangeNowPluginParams = ReturnType<typeof asChangeNowPluginParams>

const MAX_RETRIES = 5
const LIMIT = 200
const QUERY_LOOKBACK = 1000 * 60 * 60 * 24 * 5 // 5 days

// Hard ceiling on pages per run, matching the sibling plugins: without it the
// offset walk is bounded only by the partner's own "no more rows" signal.
const MAX_PAGES = 200

const statusMap: { [key in ChangeNowStatus]: Status } = {
  finished: 'complete',
  waiting: 'pending',
  expired: 'expired',
  other: 'other'
}

export const queryChangeNow = async (
  pluginParams: PluginParams
): Promise<PluginResult> => {
  const { log } = pluginParams
  const cleanParams = asChangeNowPluginParams(pluginParams)
  const { apiKey } = cleanParams.apiKeys
  let { latestIsoDate } = cleanParams.settings

  if (apiKey == null) {
    return { settings: { latestIsoDate }, transactions: [] }
  }

  const standardTxs: StandardTx[] = []
  let queryError: string | undefined
  let previousTimestamp = new Date(latestIsoDate).getTime() - QUERY_LOOKBACK
  if (previousTimestamp < 0) previousTimestamp = 0
  const previousLatestIsoDate = new Date(previousTimestamp).toISOString()

  let offset = 0
  let retry = 0
  // Orders dropped because they could not be processed. Surfaced after the
  // walk so a recurring mapping gap is visible as a count, not just as
  // scattered error lines.
  let skipped = 0
  let page = 0

  // Load the shared currency cache ONCE, here, and let a failure propagate.
  // processChangeNowTx also calls this, but inside the per-order guard below a
  // currencies-endpoint outage would be indistinguishable from an unmappable
  // order: every row would be "skipped" while the offset kept advancing, so a
  // transient outage would quietly walk the whole window and record nothing.
  // Failing the run here keeps that an abort, which is what it is.
  await loadCurrencyCache(log)

  while (page < MAX_PAGES) {
    const url = `https://api.changenow.io/v2/exchanges?sortDirection=ASC&limit=${LIMIT}&dateFrom=${previousLatestIsoDate}&offset=${offset}`

    try {
      const response = await retryFetch(url, {
        method: 'GET',
        headers: {
          'x-changenow-api-key': apiKey,
          'Content-Type': 'application/json'
        }
      })
      if (!response.ok) {
        const text = await response.text()
        log.error(`Error in offset:${offset}`)
        throw new Error(text)
      }
      const result = await response.json()
      const txs = asChangeNowResult(result).exchanges

      if (txs.length === 0) {
        break
      }
      for (const rawTx of txs) {
        // Quarantine, rather than either of the two failure modes that look
        // like opposites but are both data loss. Letting the error propagate
        // stalls the whole partner: the outer catch retries the same
        // deterministic failure, breaks, and every later poll re-fetches the
        // same range and dies on the same row, so nothing newer is ever
        // recorded. Emitting the row anyway would price a token with the
        // chain's gas-token rate. So the row is dropped and reported LOUDLY,
        // and ingestion continues past it.
        let standardTx: StandardTx
        try {
          standardTx = await processChangeNowTx(rawTx, pluginParams)
        } catch (e) {
          skipped++
          log.error(
            `ChangeNow: skipping unprocessable order, ingestion continues: ${String(
              e
            )}: ${describeRawTx(rawTx)}`
          )
          continue
        }
        standardTxs.push(standardTx)
        if (standardTx.isoDate > latestIsoDate) {
          latestIsoDate = standardTx.isoDate
        }
      }
      log(`offset ${offset} latestIsoDate ${latestIsoDate}`)
      offset += txs.length
      page++
      retry = 0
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
        break
      }
    }
  }
  if (page >= MAX_PAGES) {
    log.warn(
      `ChangeNow hit the ${MAX_PAGES}-page cap; the remainder resumes next run from the saved watermark`
    )
  }
  if (skipped > 0) {
    log.error(
      `ChangeNow: ${skipped} order(s) skipped as unprocessable this run; each is logged above and needs a mapping fix plus a backfill`
    )
  }

  const out: PluginResult = {
    settings: { latestIsoDate },
    transactions: standardTxs,
    error: queryError
  }
  return out
}

export const changenow: PartnerPlugin = {
  // queryFunc will take PluginSettings as arg and return PluginResult
  queryFunc: queryChangeNow,
  // results in a PluginResult
  pluginName: 'Changenow',
  pluginId: 'changenow'
}

interface EdgeAssetInfo {
  chainPluginId: string | undefined
  evmChainId: number | undefined
  tokenId: EdgeTokenId | undefined
}

/**
 * Get the Edge asset info for a given network and currency code.
 * Uses the cached currency data from the ChangeNow API.
 */
function getAssetInfo(network: string, currencyCode: string): EdgeAssetInfo {
  // Map network to pluginId
  const chainPluginId = CHANGENOW_NETWORK_TO_PLUGIN_ID[network.toLowerCase()]
  if (chainPluginId == null) {
    throw new Error(`Unknown network: ${network}`)
  }

  const evmChainId = EVM_CHAIN_IDS[chainPluginId]

  // Look up contract address from cache
  const contractAddress = getContractFromCache(currencyCode, network)

  // null means native token, undefined means cache miss
  if (contractAddress === null) {
    return {
      chainPluginId,
      evmChainId,
      tokenId: null
    }
  }
  if (contractAddress === undefined) {
    throw new Error(`Currency info not found for ${currencyCode} on ${network}`)
  }

  // Create tokenId from contract address
  const tokenType = tokenTypes[chainPluginId]
  if (tokenType == null) {
    throw new Error(
      `Unknown tokenType for chainPluginId ${chainPluginId} (currency: ${currencyCode}, network: ${network})`
    )
  }

  // Let createTokenId throw if the contract address cannot be converted: a
  // token must never be silently downgraded to a native (tokenId: null)
  // mapping, which would price it with the chain's gas-token rate and
  // overcount volume whenever the token is worth less than the gas token.
  const tokenId = createTokenId(
    tokenType,
    currencyCode.toUpperCase(),
    contractAddress
  )
  return {
    chainPluginId,
    evmChainId,
    tokenId
  }
}

export async function processChangeNowTx(
  rawTx: unknown,
  pluginParams: PluginParams
): Promise<StandardTx> {
  const { log } = pluginParams
  // Load currency cache before processing transactions
  await loadCurrencyCache(log)

  const tx: ChangeNowTx = asChangeNowTx(rawTx)
  const date = new Date(
    tx.createdAt.endsWith('Z') ? tx.createdAt : tx.createdAt + 'Z'
  )
  const timestamp = date.getTime() / 1000

  // Get deposit asset info
  const depositAsset = getAssetInfo(tx.payin.network, tx.payin.currency)

  // Get payout asset info
  const payoutAsset = getAssetInfo(tx.payout.network, tx.payout.currency)

  const standardTx: StandardTx = {
    status: statusMap[tx.status],
    orderId: tx.requestId,
    countryCode: null,
    depositTxid: tx.payin.hash,
    depositAddress: tx.payin.address,
    depositCurrency: tx.payin.currency.toUpperCase(),
    depositChainPluginId: depositAsset.chainPluginId,
    depositEvmChainId: depositAsset.evmChainId,
    depositTokenId: depositAsset.tokenId,
    depositAmount: tx.payin.amount ?? tx.payin.expectedAmount ?? 0,
    direction: null,
    exchangeType: 'swap',
    paymentType: null,
    payoutTxid: tx.payout.hash,
    payoutAddress: tx.payout.address,
    payoutCurrency: tx.payout.currency.toUpperCase(),
    payoutChainPluginId: payoutAsset.chainPluginId,
    payoutEvmChainId: payoutAsset.evmChainId,
    payoutTokenId: payoutAsset.tokenId,
    payoutAmount: tx.payout.amount ?? tx.payout.expectedAmount ?? 0,
    timestamp,
    isoDate: date.toISOString(),
    usdValue: -1,
    rawTx
  }

  return standardTx
}
