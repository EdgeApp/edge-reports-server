// Live contract test: Moonpay /v3/currencies (public, no API key needed).
//
// Pins the odd-input catalog entry "Moonpay: native Polygon reported as the
// 0x...1010 precompile": matic_polygon carries the Polygon native-token
// precompile as its contract address while pol_polygon carries the zero
// address, and both must parse as native Polygon. Also pins the Ethereum
// POL/MATIC ERC-20 contract stated in Moonpay's rename notice.
//
// Run: npm run nettest -- --grep "POL/MATIC"

import { expect } from 'chai'
import { asArray, asBoolean, asObject, asOptional, asString } from 'cleaners'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { processMoonpayTx } from '../src/partners/moonpay'
import { buyMaticPolygon2022 } from './moonpayFixtures'

const CURRENCIES_URL = 'https://api.moonpay.io/v3/currencies'
const POL_ETHEREUM_TOKEN_ID = '455e53cbb86018ac2b8092fdcd39d8444affc3f6'
const POLYGON_NATIVE_CONTRACTS = [
  '0x0000000000000000000000000000000000000000',
  '0x0000000000000000000000000000000000001010'
]
const POL_MATIC_CODES = ['pol', 'pol_polygon', 'matic', 'matic_polygon']

const asLiveCurrency = asObject({
  id: asString,
  type: asString,
  name: asString,
  code: asString,
  isSuspended: asOptional(asBoolean, false),
  metadata: asOptional(
    asObject({
      chainId: asOptional(asString),
      networkCode: asOptional(asString),
      contractAddress: asOptional(asString)
    })
  )
})
type LiveCurrency = ReturnType<typeof asLiveCurrency>

const fetchCurrencies = async (): Promise<LiveCurrency[]> => {
  const response = await fetch(CURRENCIES_URL)
  expect(response.ok, `GET ${CURRENCIES_URL} -> ${response.status}`).to.equal(
    true
  )
  return asArray(asLiveCurrency)(await response.json())
}

// Runs a live currency record through the production buy parser.
const parseAsBuyPayout = (
  currency: LiveCurrency
): ReturnType<typeof processMoonpayTx> =>
  processMoonpayTx({ ...buyMaticPolygon2022, currency })

const isPolygonNativeRecord = (currency: LiveCurrency): boolean => {
  const contract = currency.metadata?.contractAddress?.toLowerCase()
  return (
    currency.metadata?.networkCode === 'polygon' &&
    contract != null &&
    POLYGON_NATIVE_CONTRACTS.includes(contract)
  )
}

describe('Moonpay POL/MATIC currencies (live)', () => {
  it('parses every Polygon native record as native Polygon', async () => {
    const currencies = await fetchCurrencies()
    const polygonNative = currencies.filter(
      currency =>
        isPolygonNativeRecord(currency) ||
        (POL_MATIC_CODES.includes(currency.code) &&
          currency.metadata?.networkCode === 'polygon')
    )
    expect(polygonNative.length).to.be.greaterThan(0)
    for (const currency of polygonNative) {
      const tx = parseAsBuyPayout(currency)
      expect(tx.payoutChainPluginId, currency.code).to.equal('polygon')
      expect(tx.payoutTokenId, currency.code).to.equal(null)
    }
  })

  it('lists an active Polygon native record', async () => {
    const currencies = await fetchCurrencies()
    const active = currencies.filter(
      currency => isPolygonNativeRecord(currency) && !currency.isSuspended
    )
    expect(
      active.map(currency => currency.code),
      'no active Polygon native currency (pol_polygon or matic_polygon)'
    ).to.not.have.length(0)
  })

  it('parses active Ethereum POL/MATIC records as the POL token', async () => {
    const currencies = await fetchCurrencies()
    const activeEthereum = currencies.filter(
      currency =>
        POL_MATIC_CODES.includes(currency.code) &&
        currency.metadata?.networkCode === 'ethereum' &&
        !currency.isSuspended
    )
    expect(activeEthereum.length).to.be.greaterThan(0)
    for (const currency of activeEthereum) {
      const tx = parseAsBuyPayout(currency)
      expect(tx.payoutChainPluginId, currency.code).to.equal('ethereum')
      expect(
        tx.payoutTokenId,
        `${currency.code} points at ${currency.metadata?.contractAddress ??
          'no contract'}, not the POL token 0x455e...; Moonpay data drift`
      ).to.equal(POL_ETHEREUM_TOKEN_ID)
    }
  })
})
