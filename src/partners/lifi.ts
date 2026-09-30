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
  asStandardPluginParams,
  EDGE_APP_START_DATE,
  PartnerPlugin,
  PluginParams,
  PluginResult,
  StandardTx,
  Status
} from '../types'
import { retryFetch, smartIsoDateFromTimestamp, snooze } from '../util'
import { createTokenId, tokenTypes } from '../util/asEdgeTokenId'
import { EVM_CHAIN_IDS, REVERSE_EVM_CHAIN_IDS } from '../util/chainIds'

const PLUGIN_START_DATE = '2023-01-01T00:00:00.000Z'
const asStatuses = asMaybe(asValue('DONE'), 'other')
const asToken = asObject({
  address: asOptional(asString),
  chainId: asOptional(asNumber),
  symbol: asString,
  decimals: asNumber,
  // name: asString,
  coinKey: asOptional(asString)
  // logoURI: asString,
  // priceUSD: asString
})

const asTransaction = asObject({
  txHash: asString,
  // txLink: asString,
  amount: asString,
  token: asOptional(asToken),
  // chainId: asNumber,
  // gasPrice: asString,
  // gasUsed: asString,
  gasToken: asOptional(asToken),
  // gasAmount: asString,
  // gasAmountUSD: asString,
  amountUSD: asOptional(asString),
  // value: asString,
  timestamp: asOptional(asNumber)
})

const asTransfer = asObject({
  // transactionId: asString,
  sending: asTransaction,
  receiving: asTransaction,
  // lifiExplorerLink: asString,
  // fromAddress: asString,
  toAddress: asString,
  // tool: asString,
  status: asStatuses
  // substatus: asString,
  // substatusMessage: asString,
  // metadata: asObject({
  //   integrator: asString
  // })
})

// Define the cleaner for the whole JSON
const asTransfersResult = asObject({
  transfers: asArray(asUnknown)
})

type PartnerStatuses = ReturnType<typeof asStatuses>

const MAX_RETRIES = 5
const QUERY_LOOKBACK = 1000 * 60 * 60 * 24 * 30 // 30 days
const QUERY_TIME_BLOCK_MS = QUERY_LOOKBACK

const statusMap: { [key in PartnerStatuses]: Status } = {
  DONE: 'complete',
  other: 'other'
}

export async function queryLifi(
  pluginParams: PluginParams
): Promise<PluginResult> {
  const { log } = pluginParams
  const { settings, apiKeys } = asStandardPluginParams(pluginParams)
  const { apiKey } = apiKeys
  let { latestIsoDate } = settings

  if (latestIsoDate === EDGE_APP_START_DATE) {
    latestIsoDate = new Date(PLUGIN_START_DATE).toISOString()
  }

  let lastCheckedTimestamp = new Date(latestIsoDate).getTime() - QUERY_LOOKBACK
  if (lastCheckedTimestamp < 0) lastCheckedTimestamp = 0

  const standardTxs: StandardTx[] = []
  let retry = 0
  let startTime = lastCheckedTimestamp

  while (true) {
    const endTime = startTime + QUERY_TIME_BLOCK_MS
    const now = Date.now()

    const startTimeS = startTime / 1000
    const endTimeS = endTime / 1000

    const url = `https://li.quest/v1/analytics/transfers?integrator=${apiKey}&fromTimestamp=${startTimeS}&toTimestamp=${endTimeS}`
    try {
      const response = await retryFetch(url)
      if (!response.ok) {
        const text = await response.text()
        throw new Error(text)
      }
      const jsonObj = await response.json()
      const transferResults = asTransfersResult(jsonObj)
      for (const rawTx of transferResults.transfers) {
        const standardTx = processLifiTx(rawTx, pluginParams)
        standardTxs.push(standardTx)
        if (standardTx.isoDate > latestIsoDate) {
          latestIsoDate = standardTx.isoDate
        }
      }
      const endDate = new Date(endTime)
      startTime = endTime
      log(`endDate:${endDate.toISOString()} latestIsoDate:${latestIsoDate}`)
      if (endTime > now) {
        break
      }
      retry = 0
    } catch (e) {
      log.error(String(e))
      // Retry a few times with time delay to prevent throttling
      retry++
      if (retry <= MAX_RETRIES) {
        log.warn(`Snoozing ${60 * retry}s`)
        await snooze(60000 * retry)
      } else {
        // We can safely save our progress since we go from oldest to newest.
        break
      }
    }
    await snooze(3000)
  }

  const out = {
    settings: { latestIsoDate },
    transactions: standardTxs
  }
  return out
}

export const lifi: PartnerPlugin = {
  queryFunc: queryLifi,
  pluginName: 'Li.Fi',
  pluginId: 'lifi'
}

export function processLifiTx(
  rawTx: unknown,
  pluginParams: PluginParams
): StandardTx {
  const { log } = pluginParams
  let tx: ReturnType<typeof asTransfer>
  try {
    tx = asTransfer(rawTx)
  } catch (e) {
    log.error(String(e))
    throw e
  }
  const txTimestamp = tx.receiving.timestamp ?? tx.sending.timestamp ?? 0
  if (txTimestamp === 0) {
    throw new Error('No timestamp')
  }
  const { isoDate, timestamp } = smartIsoDateFromTimestamp(txTimestamp)

  const depositToken = tx.sending.token ?? tx.sending.gasToken
  const payoutToken = tx.receiving.token ?? tx.receiving.gasToken
  if (depositToken == null || payoutToken == null) {
    throw new Error('Missing token details')
  }
  const depositAmount = Number(tx.sending.amount) / 10 ** depositToken.decimals
  const payoutAmount = Number(tx.receiving.amount) / 10 ** payoutToken.decimals
  if (
    tx.sending.amount.trim() === '' ||
    tx.receiving.amount.trim() === '' ||
    !Number.isFinite(depositAmount) ||
    !Number.isFinite(payoutAmount)
  ) {
    throw new Error(`Invalid amount in ${tx.sending.txHash}`)
  }
  // An empty string means LI.FI has no price, not a price of zero:
  const amountUsd = [tx.sending.amountUSD, tx.receiving.amountUSD].find(
    amount => amount != null && amount.trim() !== ''
  )
  const usdValue = Number(amountUsd ?? '-1')

  // Get the currencCode of the gasToken as we'll use this to determine if this is
  // a token swap. If there's not gasToken object, use the token object.
  const depositChainCodeUnmapped =
    tx.sending.gasToken?.coinKey ??
    tx.sending.gasToken?.symbol ??
    depositToken.coinKey ??
    depositToken.symbol
  const payoutChainCodeUnmapped =
    tx.receiving.gasToken?.coinKey ??
    tx.receiving.gasToken?.symbol ??
    payoutToken.coinKey ??
    payoutToken.symbol

  // For some reason, some gasToken like Solana are given as "wSOL", so map them to SOL
  const depositChainCode =
    TOKEN_CODE_MAPPINGS[depositChainCodeUnmapped] ?? depositChainCodeUnmapped
  const payoutChainCode =
    TOKEN_CODE_MAPPINGS[payoutChainCodeUnmapped] ?? payoutChainCodeUnmapped

  const depositTokenCode = depositToken.coinKey ?? depositToken.symbol
  const payoutTokenCode = payoutToken.coinKey ?? payoutToken.symbol

  // If the token code and chain code match, this is a gas token so
  // tokenId = null
  const depositTokenAddress =
    depositToken.chainId === HYPERCORE_CHAIN_ID
      ? getHyperCoreAddress(depositToken)
      : depositTokenCode !== depositChainCode
      ? depositToken.address
      : null
  const payoutTokenAddress =
    payoutToken.chainId === HYPERCORE_CHAIN_ID
      ? getHyperCoreAddress(payoutToken)
      : payoutTokenCode !== payoutChainCode
      ? payoutToken.address
      : null

  // Try to determine the EVM chain id from the token chain id. Lifi
  // has chainIds for non-EVM chains like Solana so we have to filter them out.
  let depositEvmChainId =
    REVERSE_EVM_CHAIN_IDS[depositToken.chainId ?? 0] != null
      ? depositToken.chainId
      : undefined
  let payoutEvmChainId =
    REVERSE_EVM_CHAIN_IDS[payoutToken.chainId ?? 0] != null
      ? payoutToken.chainId
      : undefined

  // Determine the chain plugin id and token id.
  // Try using the chain id first, then the gas token code.
  const depositChainPluginId =
    REVERSE_EVM_CHAIN_IDS[depositEvmChainId ?? 0] ??
    NON_EVM_CHAIN_IDS[depositToken.chainId ?? 0] ??
    MAINNET_CODE_TRANSCRIPTION[depositChainCode]
  const payoutChainPluginId =
    REVERSE_EVM_CHAIN_IDS[payoutEvmChainId ?? 0] ??
    NON_EVM_CHAIN_IDS[payoutToken.chainId ?? 0] ??
    MAINNET_CODE_TRANSCRIPTION[payoutChainCode]

  if (depositChainPluginId == null || payoutChainPluginId == null) {
    throw new Error('Missing chain plugin id')
  }

  // If we weren't able to determine an EVM chain id, try to get it from the
  // chain plugin id.
  depositEvmChainId =
    depositEvmChainId == null
      ? EVM_CHAIN_IDS[depositChainPluginId]
      : depositEvmChainId
  payoutEvmChainId =
    payoutEvmChainId == null
      ? EVM_CHAIN_IDS[payoutChainPluginId]
      : payoutEvmChainId

  const depositTokenType = tokenTypes[depositChainPluginId]
  const payoutTokenType = tokenTypes[payoutChainPluginId]

  if (depositTokenType == null || payoutTokenType == null) {
    throw new Error('Missing token type')
  }

  try {
    const depositTokenId = createTokenId(
      depositTokenType,
      depositToken.symbol,
      depositTokenAddress ?? undefined
    )
    const payoutTokenId = createTokenId(
      payoutTokenType,
      payoutToken.symbol,
      payoutTokenAddress ?? undefined
    )

    const standardTx: StandardTx = {
      status: statusMap[tx.status],
      orderId: tx.sending.txHash,
      countryCode: null,
      depositTxid: tx.sending.txHash,
      depositAddress: undefined,
      depositCurrency: depositToken.symbol,
      depositChainPluginId,
      depositEvmChainId,
      depositTokenId,
      depositAmount,
      direction: null,
      exchangeType: 'swap',
      paymentType: null,
      payoutTxid: tx.receiving.txHash,
      payoutAddress: tx.toAddress,
      payoutCurrency: payoutToken.symbol,
      payoutChainPluginId,
      payoutEvmChainId,
      payoutTokenId,
      payoutAmount,
      timestamp,
      isoDate,
      usdValue: Number.isFinite(usdValue) ? usdValue : -1,
      rawTx
    }
    if (statusMap[tx.status] === 'complete') {
      const { orderId, depositCurrency, payoutCurrency } = standardTx
      log(
        `${orderId} ${depositCurrency} ${depositChainPluginId} ${depositEvmChainId} ${depositTokenId?.slice(
          0,
          6
        ) ??
          ''} ${depositAmount} -> ${payoutCurrency} ${payoutChainPluginId} ${payoutEvmChainId} ${payoutTokenId?.slice(
          0,
          6
        ) ?? ''} ${payoutAmount}`
      )
    }
    return standardTx
  } catch (e) {
    log.error(String(e))
    throw e
  }
}

const HYPERCORE_CHAIN_ID = 1337

// LI.FI chain ids for non-EVM chains whose gas token code is ambiguous.
// HyperCore reports either HYPE or USDC as its gas token, and HyperEVM pays gas
// in HYPE too:
const NON_EVM_CHAIN_IDS: Record<number, string> = {
  [HYPERCORE_CHAIN_ID]: 'hypercore'
}

// LI.FI lists USDC in a HyperCore perps account under its Arbitrum address. It
// is the same asset as USDC in the spot account:
const HYPERCORE_PERPS_USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831'
const HYPERCORE_SPOT_USDC = '0x6d1e7cde53ba9467b783cb7c530ce054'

/**
 * Every HyperCore asset has a token id, HYPE included, and the gas token says
 * nothing about which one is native. `createTokenId` maps the HYPE id to null.
 */
function getHyperCoreAddress(token: ReturnType<typeof asToken>): string {
  if (token.address == null) {
    throw new Error(`Missing HyperCore token id for ${token.symbol}`)
  }
  return token.address.toLowerCase() === HYPERCORE_PERPS_USDC
    ? HYPERCORE_SPOT_USDC
    : token.address
}

const MAINNET_CODE_TRANSCRIPTION: Record<string, string> = {
  ARBITRUM: 'arbitrum',
  AVAX: 'avalanche',
  BNB: 'binancesmartchain',
  CELO: 'celo',
  ETH: 'ethereum',
  FTM: 'fantom',
  HYPE: 'hyperevm',
  MON: 'monad',
  OP: 'optimism',
  POL: 'polygon',
  PLS: 'pulsechain',
  RBTC: 'rsk',
  SOL: 'solana',
  wSOL: 'solana',
  SUI: 'sui',
  SONIC: 'sonic',
  ZKSYNC: 'zksync'
}

const TOKEN_CODE_MAPPINGS: Record<string, string> = {
  wSOL: 'SOL'
}
