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
import { Response } from 'node-fetch'

import { config } from '../config'
import {
  EDGE_APP_START_DATE,
  FiatPaymentType,
  PartnerPlugin,
  PluginParams,
  PluginResult,
  ScopedLog,
  StandardTx,
  Status
} from '../types'
import { retryFetch, smartIsoDateFromTimestamp, snooze } from '../util'
import {
  ChainNameToPluginIdMapping,
  createTokenId,
  EdgeTokenId,
  tokenTypes
} from '../util/asEdgeTokenId'
import { EVM_CHAIN_IDS, REVERSE_EVM_CHAIN_IDS } from '../util/chainIds'

// Map Banxa blockchain.id (from v2 API) to Edge pluginId
// First we try to use the numeric chain ID from the 'network' field,
// falling back to this mapping for non-EVM chains
const BANXA_BLOCKCHAIN_TO_PLUGIN_ID: ChainNameToPluginIdMapping = {
  ALGO: 'algorand',
  ARB: 'arbitrum',
  AVAX: 'avalanche',
  'AVAX-C': 'avalanche',
  BASE: 'base',
  BCH: 'bitcoincash',
  BOB: 'bobevm',
  BSC: 'binancesmartchain',
  BTC: 'bitcoin',
  CELO: 'celo',
  DOGE: 'dogecoin',
  DOT: 'polkadot',
  ETC: 'ethereumclassic',
  ETH: 'ethereum',
  FTM: 'fantom',
  HBAR: 'hedera',
  LN: 'bitcoin', // Lightning Network maps to bitcoin
  LTC: 'litecoin',
  MATIC: 'polygon',
  OP: 'optimism',
  OPTIMISM: 'optimism',
  POL: 'polygon',
  SOL: 'solana',
  SUI: 'sui',
  TON: 'ton',
  TRX: 'tron',
  XLM: 'stellar',
  XRP: 'ripple',
  XTZ: 'tezos',
  ZEC: 'zcash',
  ZKSYNC: 'zksync',
  ZKSYNC2: 'zksync'
}

// Cleaner for Banxa v2 API blockchain
const asBanxaBlockchain = asObject({
  id: asString,
  address: asOptional(asString),
  network: asOptional(asString)
})

// Cleaner for Banxa v2 API coin
const asBanxaCoin = asObject({
  id: asString,
  blockchains: asArray(asBanxaBlockchain)
})

// Cleaner for Banxa v2 API response (array of coins)
const asBanxaCryptoResponse = asArray(asBanxaCoin)

// Cache for Banxa coins data from v2 API
// Key: `${coinId}-${blockchainId}` -> { contractAddress, pluginId }
interface CachedAssetInfo {
  contractAddress: string | null
  pluginId: string | undefined
}
let banxaCoinsCache: Map<string, CachedAssetInfo> | null = null
let banxaCoinsCacheTimestamp = 0
const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

// Static fallback for historical coins no longer in the v2 API
const BANXA_HISTORICAL_COINS: Record<string, CachedAssetInfo> = {
  // MATIC was renamed to POL
  'MATIC-MATIC': { contractAddress: null, pluginId: 'polygon' },
  'MATIC-ETH': {
    contractAddress: '0x7d1afa7b718fb893db30a3abc0cfc608aacfebb0',
    pluginId: 'ethereum'
  },
  // OMG (OmiseGO) delisted
  'OMG-ETH': {
    contractAddress: '0xd26114cd6EE289AccF82350c8d8487fedB8A0C07',
    pluginId: 'ethereum'
  },
  // RLUSD on XRP Ledger
  'RLUSD-XRP': {
    contractAddress: 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De',
    pluginId: 'ripple'
  },
  // Delisted from the Banxa v2 catalog but present in order history
  'DAI-ETH': {
    contractAddress: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
    pluginId: 'ethereum'
  },
  'FIL-FIL': { contractAddress: null, pluginId: 'filecoin' },
  // Native TON only; USDT on TON is still listed
  'TON-TON': { contractAddress: null, pluginId: 'ton' },
  'XTZ-XTZ': { contractAddress: null, pluginId: 'tezos' },
  'ZEC-ZEC': { contractAddress: null, pluginId: 'zcash' }
}

/**
 * Fetch coins from Banxa v2 API and build cache
 */
async function fetchBanxaCoins(
  partnerId: string,
  apiKeyV2: string,
  log: ScopedLog,
  io: BanxaIo
): Promise<Map<string, CachedAssetInfo>> {
  if (
    banxaCoinsCache != null &&
    Date.now() - banxaCoinsCacheTimestamp < CACHE_TTL_MS
  ) {
    return banxaCoinsCache
  }

  const cache = new Map<string, CachedAssetInfo>()

  // Fetch both buy and sell to get all coins
  for (const orderType of ['buy', 'sell']) {
    const url = `https://api.banxa.com/${partnerId}/v2/crypto/${orderType}`
    const response = await fetchWithBackoff(
      async () =>
        await io.fetch(url, {
          headers: {
            'x-api-key': apiKeyV2,
            Accept: 'application/json'
          }
        }),
      `Failed to fetch Banxa ${orderType} coins`,
      log,
      io
    )

    const rawCoins = await response.json()
    const coins = asBanxaCryptoResponse(rawCoins)

    for (const coin of coins) {
      for (const blockchain of coin.blockchains) {
        const key = `${coin.id.toUpperCase()}-${blockchain.id.toUpperCase()}`

        // Skip if already cached
        if (cache.has(key)) continue

        // Determine pluginId from network (chain ID) or blockchain id
        let pluginId: string | undefined
        const networkId = blockchain.network
        if (networkId != null) {
          // Try to parse as numeric chain ID
          const chainIdNum = parseInt(networkId, 10)
          if (!isNaN(chainIdNum)) {
            pluginId = REVERSE_EVM_CHAIN_IDS[chainIdNum]
          }
        }
        // Fall back to blockchain ID mapping
        if (pluginId == null) {
          pluginId = BANXA_BLOCKCHAIN_TO_PLUGIN_ID[blockchain.id.toUpperCase()]
        }

        if (pluginId == null) {
          continue
        }

        // Determine contract address
        // null, empty, "0x0000...", or non-hex addresses (like bip122:...) mean native gas token
        // Also, if coin ID matches blockchain ID (e.g. HBAR-HBAR), it's the native coin
        let contractAddress: string | null = null
        const isNativeCoin =
          coin.id.toUpperCase() === blockchain.id.toUpperCase()
        if (
          !isNativeCoin &&
          blockchain.address != null &&
          blockchain.address !== '' &&
          blockchain.address !== '0x0000000000000000000000000000000000000000' &&
          blockchain.address.startsWith('0x') // Only EVM-style addresses are contracts
        ) {
          contractAddress = blockchain.address
        }

        cache.set(key, { contractAddress, pluginId })
      }
    }
  }

  banxaCoinsCache = cache
  banxaCoinsCacheTimestamp = Date.now()
  log(`Loaded ${cache.size} coin/blockchain combinations from API`)
  return cache
}

interface EdgeAssetInfo {
  chainPluginId: string | undefined
  evmChainId: number | undefined
  tokenId: EdgeTokenId | undefined
}

// The fiat side of an order, and a crypto side we cannot resolve
const NO_ASSET: EdgeAssetInfo = {
  chainPluginId: undefined,
  evmChainId: undefined,
  tokenId: undefined
}

/**
 * Get Edge asset info from Banxa blockchain code and coin code
 * Uses cached data from v2 API. An unresolved asset logs a warning and comes
 * back empty, so the order is still recorded (as an unknown network) and the
 * rest of the run continues.
 */
function getAssetInfo(
  coinsCache: Map<string, CachedAssetInfo>,
  blockchainCode: string,
  coinCode: string,
  orderId: string,
  log: ScopedLog
): EdgeAssetInfo {
  const unresolved = (reason: string): EdgeAssetInfo => {
    log.warn(`${reason} for ${orderId}`)
    return NO_ASSET
  }

  const cacheKey = `${coinCode.toUpperCase()}-${blockchainCode.toUpperCase()}`

  // Try API cache first, then historical fallback
  let cachedInfo: CachedAssetInfo | undefined = coinsCache.get(cacheKey)
  if (cachedInfo == null) {
    cachedInfo = BANXA_HISTORICAL_COINS[cacheKey]
  }
  if (cachedInfo == null) {
    return unresolved(
      `Unknown Banxa coin/blockchain: ${coinCode} on ${blockchainCode}`
    )
  }

  const { contractAddress, pluginId: chainPluginId } = cachedInfo

  if (chainPluginId == null) {
    return unresolved(`Unknown Banxa blockchain: ${blockchainCode}`)
  }

  // Get evmChainId if this is an EVM chain
  const evmChainId = EVM_CHAIN_IDS[chainPluginId]

  // Determine tokenId
  let tokenId: EdgeTokenId = null
  if (contractAddress != null) {
    const tokenType = tokenTypes[chainPluginId]
    if (tokenType == null) {
      return unresolved(
        `Unknown tokenType for chainPluginId ${chainPluginId} (coin: ${coinCode})`
      )
    }
    tokenId = createTokenId(tokenType, coinCode.toUpperCase(), contractAddress)
  }

  return { chainPluginId, evmChainId, tokenId }
}

export const asBanxaParams = asObject({
  settings: asObject({
    latestIsoDate: asOptional(asString, EDGE_APP_START_DATE)
  }),
  apiKeys: asObject({
    apiKey: asString,
    partnerId: asString,
    apiKeyV2: asString,
    /**
     * Names the info server's `createHmac` provider, whose secret must pair with
     * `apiKey`. It must not require attestation, which only the app can supply.
     */
    hmacUser: asOptional(asString, 'banxa'),
    partnerUrl: asString
  })
})

type BanxaStatus = ReturnType<typeof asBanxaStatus>
const asBanxaStatus = asMaybe(
  asValue(
    'complete',
    'pendingPayment',
    'cancelled',
    'expired',
    'declined',
    'refunded'
  ),
  'other'
)

type BanxaTx = ReturnType<typeof asBanxaTx>
const asBanxaTx = asObject({
  id: asString,
  status: asBanxaStatus,
  created_at: asString,
  country: asEither(asString, asNull),
  fiat_amount: asNumber,
  fiat_code: asString,
  coin_amount: asNumber,
  coin_code: asString,
  order_type: asString,
  payment_type: asString,
  wallet_address: asMaybe(asString, ''),
  tx_hash: asMaybe(asString),
  blockchain: asObject({
    code: asString,
    description: asString
  })
})

const asBanxaResult = asObject({
  data: asObject({
    orders: asArray(asUnknown)
  })
})

const asCreateHmacResponse = asObject({
  signature: asString
})

const MAX_ATTEMPTS = 5
const PAGE_LIMIT = 200
const ONE_DAY_MS = 1000 * 60 * 60 * 24
const ROLLBACK = ONE_DAY_MS * 7 // 7 days
// Bounds a catch-up run (about 3 months) so a long backlog saves progress in
// steps instead of holding every order and the app's query cycle in one run.
const MAX_WINDOWS_PER_RUN = 12

/** The network and timer calls the plugin makes, so tests can replace them. */
export interface BanxaIo {
  fetch: typeof retryFetch
  snooze: typeof snooze
}

const defaultBanxaIo: BanxaIo = { fetch: retryFetch, snooze }

const statusMap: { [key in BanxaStatus]: Status } = {
  complete: 'complete',
  expired: 'expired',
  cancelled: 'other',
  declined: 'blocked',
  refunded: 'refunded',
  pendingPayment: 'pending',
  other: 'other'
}

export async function queryBanxa(
  pluginParams: PluginParams,
  io: BanxaIo = defaultBanxaIo
): Promise<PluginResult> {
  const { log } = pluginParams
  const ssFormatTxs: StandardTx[] = []
  const { settings, apiKeys } = asBanxaParams(pluginParams)
  const { apiKey, hmacUser, partnerId, partnerUrl } = apiKeys
  const { latestIsoDate } = settings

  if (apiKey == null) {
    return { settings: { latestIsoDate }, transactions: [] }
  }

  const today = new Date().toISOString()
  let startDate = new Date(
    new Date(latestIsoDate).getTime() - ROLLBACK
  ).toISOString()

  // Each query re-reads the rollback window, so its start is not progress. Only
  // a completed window moves this, and never earlier than where the run started.
  let progress = latestIsoDate
  let queryError: string | undefined
  let windows = 0
  while (startDate < today && windows < MAX_WINDOWS_PER_RUN) {
    windows++
    let endDate = new Date(
      new Date(startDate).getTime() + ROLLBACK
    ).toISOString()
    if (endDate > today) {
      endDate = today
    }

    let page = 1
    try {
      while (true) {
        log(
          `Querying ${startDate}->${endDate}, limit=${PAGE_LIMIT} page=${page}`
        )
        const currentPage = page
        const response = await fetchWithBackoff(
          async () =>
            await fetchBanxaAPI(
              partnerUrl,
              startDate,
              endDate,
              PAGE_LIMIT,
              currentPage,
              apiKey,
              hmacUser,
              log,
              io
            ),
          `Failed to fetch Banxa orders from ${startDate}`,
          log,
          io
        )

        const reply = await response.json()
        const jsonObj = asBanxaResult(reply)
        const txs = jsonObj.data.orders
        await processBanxaOrders(txs, ssFormatTxs, pluginParams, log, io)
        if (txs.length < PAGE_LIMIT) {
          break
        }
        page++
      }
      if (endDate > progress) {
        progress = endDate
      }
      startDate = endDate
    } catch (e) {
      queryError = String(e)
      log.error(queryError)

      // We can safely save our progress since we go from oldest to newest.
      break
    }
  }

  const out: PluginResult = {
    settings: { latestIsoDate: progress },
    transactions: ssFormatTxs,
    error: queryError
  }
  return out
}

export const banxa: PartnerPlugin = {
  // queryFunc will take PluginSettings as arg and return PluginResult
  queryFunc: async pluginParams => await queryBanxa(pluginParams),
  // results in a PluginResult
  pluginName: 'Banxa',
  pluginId: 'banxa'
}

/**
 * Retries rate limiting and server errors, calling `makeRequest` again for each
 * attempt. Any other failed response, such as a 401 or 403, throws right away.
 */
async function fetchWithBackoff(
  makeRequest: () => Promise<Response>,
  errorPrefix: string,
  log: ScopedLog,
  io: BanxaIo
): Promise<Response> {
  let attempt = 0
  while (true) {
    attempt++
    const response = await makeRequest()
    if (response.ok) return response

    const isTransient = response.status === 429 || response.status >= 500
    if (!isTransient || attempt === MAX_ATTEMPTS) {
      const text = await response.text()
      throw new Error(`${errorPrefix}: ${response.status} - ${text}`)
    }

    const delay = 2000 * attempt
    log.warn(
      `Response code ${response.status}. Retrying after ${delay /
        1000} second snooze...`
    )
    await io.snooze(delay)
  }
}

interface BanxaSignature {
  nonce: number
  signature: string
}

/**
 * Asks the info server, which holds the Banxa secret, to sign a GET request.
 * Each attempt signs a new nonce, so a retry never returns a stale one.
 */
async function signBanxaRequest(
  hmacUser: string,
  apiQuery: string,
  log: ScopedLog,
  io: BanxaIo
): Promise<BanxaSignature> {
  let nonce = 0
  const response = await fetchWithBackoff(
    async () => {
      nonce = Math.floor(Date.now() / 1000)
      return await io.fetch(
        `${config.infoServerAddress}/v1/createHmac/${hmacUser}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: `GET\n${apiQuery}\n${nonce}` })
        }
      )
    },
    `Failed to sign the Banxa request as ${hmacUser}`,
    log,
    io
  )
  const { signature } = asCreateHmacResponse(await response.json())
  return { nonce, signature }
}

async function fetchBanxaAPI(
  partnerUrl: string,
  startDate: string,
  endDate: string,
  pageLimit: number,
  page: number,
  apiKey: string,
  hmacUser: string,
  log: ScopedLog,
  io: BanxaIo
): Promise<Response> {
  const apiQuery = `/api/orders?start_date=${startDate}&end_date=${endDate}&per_page=${pageLimit}&page=${page}`

  const { nonce, signature } = await signBanxaRequest(
    hmacUser,
    apiQuery,
    log,
    io
  )
  const authHeader = `${apiKey}:${signature}:${nonce}`

  const headers = {
    Authorization: 'Bearer ' + authHeader,
    'Content-Type': 'application/json'
  }

  return await io.fetch(`${partnerUrl}${apiQuery}`, { headers: headers })
}

async function processBanxaOrders(
  rawtxs: unknown[],
  ssFormatTxs: StandardTx[],
  pluginParams: PluginParams,
  log: ScopedLog,
  io: BanxaIo
): Promise<void> {
  let numComplete = 0
  let newestIsoDate = new Date(0).toISOString()
  let oldestIsoDate = new Date(9999999999999).toISOString()
  for (const rawTx of rawtxs) {
    let standardTx: StandardTx
    try {
      standardTx = await processBanxaTx(rawTx, pluginParams, io)
    } catch (e) {
      log.error(String(e))
      throw e
    }

    ssFormatTxs.push(standardTx)

    if (standardTx.status === 'complete') {
      numComplete++
    }
    if (standardTx.isoDate > newestIsoDate) {
      newestIsoDate = standardTx.isoDate
    }
    if (standardTx.isoDate < oldestIsoDate) {
      oldestIsoDate = standardTx.isoDate
    }
  }
  if (rawtxs.length > 1) {
    log(
      `Processed ${
        rawtxs.length
      }, #complete=${numComplete} oldest=${oldestIsoDate.slice(
        0,
        16
      )} newest=${newestIsoDate.slice(0, 16)}`
    )
  } else {
    log(`Processed ${rawtxs.length}`)
  }
}

export async function processBanxaTx(
  rawTx: unknown,
  pluginParams: PluginParams,
  io: BanxaIo = defaultBanxaIo
): Promise<StandardTx> {
  const { log } = pluginParams
  const banxaTx: BanxaTx = asBanxaTx(rawTx)
  const { isoDate, timestamp } = smartIsoDateFromTimestamp(banxaTx.created_at)
  const { apiKeys } = asBanxaParams(pluginParams)
  const { apiKeyV2, partnerId } = apiKeys

  // Flip the amounts if the order is a SELL
  let payoutAddress
  let inputAmount = banxaTx.fiat_amount
  let inputCurrency = banxaTx.fiat_code
  let outputAmount = banxaTx.coin_amount
  let outputCurrency = banxaTx.coin_code
  if (banxaTx.order_type === 'CRYPTO-SELL') {
    inputAmount = banxaTx.coin_amount
    inputCurrency = banxaTx.coin_code
    outputAmount = banxaTx.fiat_amount
    outputCurrency = banxaTx.fiat_code
  } else {
    payoutAddress = banxaTx.wallet_address
  }

  const direction = banxaTx.order_type === 'CRYPTO-SELL' ? 'sell' : 'buy'

  const paymentType = getFiatPaymentType(banxaTx, log)

  // Get asset info for the crypto side
  // For buy: payout is crypto
  // For sell: deposit is crypto
  const blockchainCode = banxaTx.blockchain.code
  const coinCode = banxaTx.coin_code

  const coinsCache = await fetchBanxaCoins(partnerId, apiKeyV2, log, io)

  const cryptoAssetInfo = getAssetInfo(
    coinsCache,
    blockchainCode,
    coinCode,
    banxaTx.id,
    log
  )

  // For buy transactions: deposit is fiat (no crypto info), payout is crypto
  // For sell transactions: deposit is crypto, payout is fiat (no crypto info)
  const depositAsset = direction === 'sell' ? cryptoAssetInfo : NO_ASSET
  const payoutAsset = direction === 'buy' ? cryptoAssetInfo : NO_ASSET

  const standardTx: StandardTx = {
    status: statusMap[banxaTx.status],
    orderId: banxaTx.id,
    countryCode: banxaTx.country,
    // A buy's hash is Banxa's crypto payout, and a sell's is the customer's send
    depositTxid: direction === 'sell' ? banxaTx.tx_hash : undefined,
    depositAddress: undefined,
    depositCurrency: inputCurrency,
    depositChainPluginId: depositAsset.chainPluginId,
    depositEvmChainId: depositAsset.evmChainId,
    depositTokenId: depositAsset.tokenId,
    depositAmount: inputAmount,
    direction,
    exchangeType: 'fiat',
    paymentType,
    payoutTxid: direction === 'buy' ? banxaTx.tx_hash : undefined,
    payoutAddress,
    payoutCurrency: outputCurrency,
    payoutChainPluginId: payoutAsset.chainPluginId,
    payoutEvmChainId: payoutAsset.evmChainId,
    payoutTokenId: payoutAsset.tokenId,
    payoutAmount: outputAmount,
    timestamp,
    isoDate,
    usdValue: -1,
    rawTx
  }

  return standardTx
}

function getFiatPaymentType(
  tx: BanxaTx,
  log: ScopedLog
): FiatPaymentType | null {
  switch (tx.payment_type) {
    case 'AusPost Retail':
      return 'auspost'
    case 'BPay':
      return 'bpay'
    case 'Blueshyft Online':
      return 'blueshyft'
    case 'POLi Transfer':
      return 'poli'
    case 'Sofort Transfer':
      return 'sofort'
    case 'Checkout Credit Card':
    case 'Checkout Payouts':
    case 'CHECKOUTPO':
    case 'Primer Credit Card':
    case 'WorldPay Credit Card':
      return 'credit'
    case 'ClearJunction Fast Pay':
    case 'ClearJunction Sell Fast Pay':
      return 'fasterpayments'
    case 'ClearJunction Sepa':
    case 'Ten31 Sepa':
      return 'sepa'
    case 'DCBank Interac':
    case 'DCBank Interac Sell':
      return 'interac'
    case 'Enumis Transfer':
      return 'fasterpayments'
    case 'Monoova Sell':
      return 'banktransfer'
    case 'NPP PayID':
    case 'PayID via Monoova':
      return 'payid'
    case 'WorldPay ApplePay':
    case 'Primer Apple Pay':
      return 'applepay'
    case 'Primer Paypal Pay':
      return 'paypal'
    case 'WorldPay GooglePay':
    case 'Primer Google Pay':
      return 'googlepay'
    case 'iDEAL Transfer':
      return 'ideal'
    case 'KLARNA Checkout':
      return 'klarna'
    case 'ZeroHash ACH Sell':
    case 'Fortress/Plaid ACH':
      return 'ach'
    case 'Manual Payment (Turkey)':
      return 'turkishbank'
    case 'ClearJunction Sell Sepa':
      return 'sepa'
    case 'DLocal Brazil PIX Payout':
    case 'DLOCALPIXPO':
    case 'Dlocal Brazil PIX':
      return 'pix'
    case 'DLocal South Africa IO':
      return 'ozow'
    default:
      // One unmapped order must not stop all Banxa reporting. The order's volume
      // still counts, so keep it and log the gap to get the type mapped.
      log.warn(`Unknown payment method: ${tx.payment_type} for ${tx.id}`)
      return null
  }
}
