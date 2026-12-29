import {
  asArray,
  asBoolean,
  asEither,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown
} from 'cleaners'
import fetch from 'node-fetch'

import {
  FiatPaymentType,
  PartnerPlugin,
  PluginParams,
  PluginResult,
  StandardTx
} from '../types'
import { checkResponse, describeRawTx } from '../util'

const PAGE_LIMIT = 100
const OFFSET_ROLLBACK = 500

const asTransakOrder = asObject({
  status: asString,
  id: asString,
  fromWalletAddress: asOptional(asEither(asBoolean, asString)),
  fiatCurrency: asString,
  fiatAmount: asNumber,
  isBuyOrSell: asString,
  walletAddress: asString,
  cryptoCurrency: asString,
  cryptoAmount: asNumber,
  completedAt: asString,
  paymentOptionId: asString
})

type TransakOrder = ReturnType<typeof asTransakOrder>

const asPreTransakOrder = asObject({
  status: asString
})

const asTransakResult = asObject({
  response: asArray(asUnknown)
})

export async function queryTransak(
  pluginParams: PluginParams
): Promise<PluginResult> {
  const { log } = pluginParams
  const standardTxs: StandardTx[] = []
  let queryError: string | undefined
  let apiKey: string

  let { offset = 0 } = pluginParams.settings
  if (typeof pluginParams.apiKeys.transak_api_secret === 'string') {
    apiKey = pluginParams.apiKeys.transak_api_secret
  } else {
    return {
      settings: { offset },
      transactions: []
    }
  }

  const savedOffset = offset
  let resultJSON
  let done = false

  while (!done) {
    const url = `https://api.transak.com/api/v2/partners/orders/?partnerAPISecret=${apiKey}&limit=${PAGE_LIMIT}&skip=${offset}`
    try {
      const result = await fetch(url)
      await checkResponse(result)
      resultJSON = asTransakResult(await result.json())
    } catch (e) {
      queryError = String(e)
      break
    }
    const txs = resultJSON.response

    for (const rawTx of txs) {
      // One bad order must not lose the others
      try {
        if (asPreTransakOrder(rawTx).status === 'COMPLETED') {
          standardTxs.push(processTransakTx(rawTx))
        }
      } catch (e) {
        log.error(
          `Skipping unprocessable order: ${String(e)}: ${describeRawTx(rawTx)}`
        )
      }
    }
    if (txs.length < PAGE_LIMIT) {
      done = true
    }
    offset += txs.length
  }
  // A failed run must not move back past the progress it started from
  const minOffset = queryError == null ? 0 : savedOffset
  offset = Math.max(offset - OFFSET_ROLLBACK, minOffset)

  const out: PluginResult = {
    settings: { offset },
    transactions: standardTxs,
    error: queryError
  }
  return out
}

export const transak: PartnerPlugin = {
  // queryFunc will take PluginSettings as arg and return PluginResult
  queryFunc: queryTransak,
  // results in a PluginResult
  pluginName: 'Transak',
  pluginId: 'transak'
}

export function processTransakTx(rawTx: unknown): StandardTx {
  const tx: TransakOrder = asTransakOrder(rawTx)
  const date = new Date(tx.completedAt)
  const depositAddress =
    typeof tx.fromWalletAddress === 'string' ? tx.fromWalletAddress : undefined

  const direction =
    tx.isBuyOrSell === 'BUY'
      ? 'buy'
      : tx.isBuyOrSell === 'SELL'
      ? 'sell'
      : undefined

  if (direction == null) {
    throw new Error(`Unexpected isBuyOrSell '${tx.isBuyOrSell}' for ${tx.id}`)
  }

  const standardTx: StandardTx = {
    status: 'complete',
    orderId: tx.id,
    countryCode: null,
    depositTxid: undefined,
    depositAddress,
    depositCurrency: tx.fiatCurrency,
    depositChainPluginId: undefined,
    depositEvmChainId: undefined,
    depositTokenId: undefined,
    depositAmount: tx.fiatAmount,
    direction,
    exchangeType: 'fiat',
    paymentType: getFiatPaymentType(tx),
    payoutTxid: undefined,
    payoutAddress: tx.walletAddress,
    payoutCurrency: tx.cryptoCurrency,
    payoutChainPluginId: undefined,
    payoutEvmChainId: undefined,
    payoutTokenId: undefined,
    payoutAmount: tx.cryptoAmount,
    timestamp: date.getTime() / 1000,
    isoDate: date.toISOString(),
    usdValue: -1,
    rawTx
  }
  return standardTx
}

function getFiatPaymentType(tx: TransakOrder): FiatPaymentType | null {
  switch (tx.paymentOptionId) {
    case 'mobikwik_wallet':
      return 'mobikwik'
    case 'neft_bank_transfer':
      return 'neft'
    case 'upi':
      return 'upi'
    default:
      throw new Error(
        `Unknown payment method: ${tx.paymentOptionId} for ${tx.id}`
      )
  }
}
