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
  StandardTx,
  Status
} from '../types'
import { retryFetch, smartIsoDateFromTimestamp } from '../util'
import { createTokenId } from '../util/asEdgeTokenId'
import { REVERSE_EVM_CHAIN_IDS } from '../util/chainIds'

const CHANGEANGEL_START_DATE = '2026-12-01T00:00:00.000Z'
const PAGE_LIMIT = 100
// A swap can wait for a person or a refund for some days
const QUERY_LOOKBACK = 1000 * 60 * 60 * 24 * 7

const asChangeAngelPluginParams = asObject({
  settings: asObject({
    latestIsoDate: asOptional(asString, CHANGEANGEL_START_DATE)
  }),
  apiKeys: asObject({
    // The report key, not the key inside the app
    apiKey: asOptional(asString)
  })
})

const asChangeAngelStatus = asMaybe(
  asValue(
    'deposit',
    'swapping',
    'low',
    'complete',
    'refunding',
    'refunded',
    'expired',
    'held'
  ),
  'other'
)

// Every swap stays on one EVM chain
const asChangeAngelSide = asObject({
  coin: asString,
  amount: asString,
  chainId: asNumber,
  // Null for the native coin
  contract: asEither(asString, asNull)
})

const asChangeAngelTx = asObject({
  id: asString,
  status: asChangeAngelStatus,
  send: asChangeAngelSide,
  receive: asChangeAngelSide,
  depositAddress: asString,
  destination: asString,
  createdAt: asNumber,
  depositTx: asOptional(asString),
  payoutTx: asOptional(asString)
})

type ChangeAngelStatus = ReturnType<typeof asChangeAngelStatus>
const statusMap: { [key in ChangeAngelStatus]: Status } = {
  deposit: 'pending',
  swapping: 'processing',
  low: 'processing',
  complete: 'complete',
  refunding: 'processing',
  refunded: 'refunded',
  expired: 'expired',
  held: 'blocked',
  other: 'other'
}

export async function queryChangeAngel(
  pluginParams: PluginParams
): Promise<PluginResult> {
  const { log } = pluginParams
  const { settings, apiKeys } = asChangeAngelPluginParams(pluginParams)
  const { apiKey } = apiKeys
  let { latestIsoDate } = settings

  if (apiKey == null) {
    return { settings: { latestIsoDate }, transactions: [] }
  }

  const standardTxs: StandardTx[] = []
  const start = Math.max(
    0,
    Math.floor((Date.parse(latestIsoDate) - QUERY_LOOKBACK) / 1000)
  )
  // Fixed, so that swaps made meanwhile don't move the pages
  const end = Math.floor(Date.now() / 1000)

  try {
    for (let offset = 0; ; offset += PAGE_LIMIT) {
      const response = await retryFetch(
        `https://changeangel.io/api/partner/swaps?start=${start}&end=${end}&limit=${PAGE_LIMIT}&offset=${offset}`,
        { headers: { 'X-API-Key': apiKey } }
      )
      if (!response.ok) {
        throw new Error(await response.text())
      }
      const txs = asArray(asUnknown)(await response.json())
      for (const rawTx of txs) {
        const standardTx = processChangeAngelTx(rawTx)
        standardTxs.push(standardTx)
        if (standardTx.isoDate > latestIsoDate) {
          latestIsoDate = standardTx.isoDate
        }
      }
      log(`latestIsoDate ${latestIsoDate}`)
      if (txs.length < PAGE_LIMIT) break
    }
  } catch (e) {
    log.error(String(e))
    // Do not throw: the API answers from oldest to newest, so what we have is
    // complete up to latestIsoDate.
  }

  return { settings: { latestIsoDate }, transactions: standardTxs }
}

export const changeangel: PartnerPlugin = {
  queryFunc: queryChangeAngel,
  pluginName: 'ChangeAngel',
  pluginId: 'changeangel'
}

const getAssetInfo = (
  side: ReturnType<typeof asChangeAngelSide>
): { chainPluginId: string; tokenId: string | null } => {
  const chainPluginId = REVERSE_EVM_CHAIN_IDS[side.chainId]
  if (chainPluginId == null) {
    throw new Error(
      `Unknown ChangeAngel chain ${side.chainId} for ${side.coin}. Add it to EVM_CHAIN_IDS.`
    )
  }
  return {
    chainPluginId,
    tokenId: createTokenId('evm', side.coin, side.contract)
  }
}

export function processChangeAngelTx(rawTx: unknown): StandardTx {
  const tx = asChangeAngelTx(rawTx)
  const { isoDate, timestamp } = smartIsoDateFromTimestamp(tx.createdAt)
  const depositAsset = getAssetInfo(tx.send)
  const payoutAsset = getAssetInfo(tx.receive)

  return {
    status: statusMap[tx.status],
    orderId: tx.id,
    countryCode: null,
    depositTxid: tx.depositTx,
    depositAddress: tx.depositAddress,
    depositCurrency: tx.send.coin,
    depositChainPluginId: depositAsset.chainPluginId,
    depositEvmChainId: tx.send.chainId,
    depositTokenId: depositAsset.tokenId,
    depositAmount: Number(tx.send.amount),
    direction: null,
    exchangeType: 'swap',
    paymentType: null,
    payoutTxid: tx.payoutTx,
    payoutAddress: tx.destination,
    payoutCurrency: tx.receive.coin,
    payoutChainPluginId: payoutAsset.chainPluginId,
    payoutEvmChainId: tx.receive.chainId,
    payoutTokenId: payoutAsset.tokenId,
    payoutAmount: Number(tx.receive.amount),
    timestamp,
    isoDate,
    usdValue: -1,
    rawTx
  }
}
