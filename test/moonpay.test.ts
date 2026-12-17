import { expect } from 'chai'
import { describe, it } from 'mocha'

import { processMoonpayTx, processMoonpayTxs } from '../src/partners/moonpay'
import { ScopedLog } from '../src/types'
import {
  buyMaticPolygon2022,
  buyPolEthereum2024,
  moonpayPolMaticCurrencies,
  sellPolPolygon2026
} from './moonpayFixtures'

const makeLog = (): { log: ScopedLog; errors: string[] } => {
  const errors: string[] = []
  const log: ScopedLog = Object.assign(() => undefined, {
    warn: () => undefined,
    error: (message: string) => {
      errors.push(message)
    }
  })
  return { log, errors }
}

// A completed EUR to ETH buy, shaped like a Moonpay /v1/transactions row.
const makeBuy = (id: string, paymentMethod: string): unknown => ({
  id,
  createdAt: '2026-08-27T10:00:00.000Z',
  status: 'completed',
  baseCurrency: { id: 'eur-id', type: 'fiat', name: 'Euro', code: 'eur' },
  baseCurrencyAmount: 100,
  baseCurrencyId: 'eur-id',
  country: 'DEU',
  paymentMethod,
  cryptoTransactionId: '0xpayout',
  currency: {
    id: 'eth-id',
    type: 'crypto',
    name: 'Ethereum',
    code: 'eth',
    metadata: { chainId: '1', networkCode: 'ethereum' }
  },
  walletAddress: '0x1111111111111111111111111111111111111111',
  quoteCurrencyAmount: 0.04
})

describe('processMoonpayTx', () => {
  it('maps sepa_open_banking_payment to sepa', () => {
    // The production order that stalled Moonpay ingestion at 2026-08-26.
    const tx = processMoonpayTx(
      makeBuy(
        '69e4a95b-15be-49b0-9d47-0eef0fd324ba',
        'sepa_open_banking_payment'
      )
    )
    expect(tx.paymentType).to.equal('sepa')
    expect(tx.direction).to.equal('buy')
    expect(tx.status).to.equal('complete')
    expect(tx.payoutChainPluginId).to.equal('ethereum')
    expect(tx.payoutTokenId).to.equal(null)
  })
})

describe('processMoonpayTxs', () => {
  it('skips and logs an order with an unknown payment method and keeps the rest', () => {
    const { log, errors } = makeLog()
    const result = processMoonpayTxs(
      [
        makeBuy('order-1', 'credit_debit_card'),
        makeBuy('order-bad', 'some_new_payment_method'),
        makeBuy('order-2', 'sepa_bank_transfer')
      ],
      log
    )

    expect(result.skipped).to.equal(1)
    expect(result.standardTxs.map(tx => tx.orderId)).to.deep.equal([
      'order-1',
      'order-2'
    ])
    const skipLog = errors.find(message => message.includes('skipping'))
    expect(skipLog).to.include(
      'Unknown payment method: some_new_payment_method'
    )
    expect(skipLog).to.include('id=order-bad')
  })
})

const POL_ETHEREUM_TOKEN_ID = '455e53cbb86018ac2b8092fdcd39d8444affc3f6'
const POLYGON_NATIVE_PRECOMPILE = '0x0000000000000000000000000000000000001010'

describe('Moonpay POL/MATIC rename', () => {
  it('reports a stored matic_polygon buy as native Polygon', () => {
    const tx = processMoonpayTx(buyMaticPolygon2022)
    expect(tx.direction).to.equal('buy')
    expect(tx.payoutCurrency).to.equal('MATIC_POLYGON')
    expect(tx.payoutChainPluginId).to.equal('polygon')
    expect(tx.payoutEvmChainId).to.equal(137)
    expect(tx.payoutTokenId).to.equal(null)
    expect(tx.paymentType).to.equal('credit')
  })

  it('reports a stored pol_polygon sell as native Polygon', () => {
    const tx = processMoonpayTx(sellPolPolygon2026)
    expect(tx.direction).to.equal('sell')
    expect(tx.depositCurrency).to.equal('POL_POLYGON')
    expect(tx.depositChainPluginId).to.equal('polygon')
    expect(tx.depositEvmChainId).to.equal(137)
    expect(tx.depositTokenId).to.equal(null)
    expect(tx.payoutCurrency).to.equal('USD')
  })

  it('reports a stored pol Ethereum buy as the POL token', () => {
    const tx = processMoonpayTx(buyPolEthereum2024)
    expect(tx.payoutChainPluginId).to.equal('ethereum')
    expect(tx.payoutEvmChainId).to.equal(1)
    expect(tx.payoutTokenId).to.equal(POL_ETHEREUM_TOKEN_ID)
  })

  it('reports a matic_polygon sell as native Polygon', () => {
    const tx = processMoonpayTx({
      ...sellPolPolygon2026,
      baseCurrency: moonpayPolMaticCurrencies.matic_polygon,
      baseCurrencyId: moonpayPolMaticCurrencies.matic_polygon.id
    })
    expect(tx.depositCurrency).to.equal('MATIC_POLYGON')
    expect(tx.depositChainPluginId).to.equal('polygon')
    expect(tx.depositTokenId).to.equal(null)
  })

  it('treats the precompile as native when only chainId is present', () => {
    const tx = processMoonpayTx({
      ...buyMaticPolygon2022,
      currency: {
        ...buyMaticPolygon2022.currency,
        metadata: { chainId: '137', contractAddress: POLYGON_NATIVE_PRECOMPILE }
      }
    })
    expect(tx.payoutChainPluginId).to.equal('polygon')
    expect(tx.payoutTokenId).to.equal(null)
  })

  it('treats the precompile address as a token outside Polygon', () => {
    const tx = processMoonpayTx({
      ...buyPolEthereum2024,
      currency: {
        ...buyPolEthereum2024.currency,
        metadata: {
          chainId: '1',
          networkCode: 'ethereum',
          contractAddress: POLYGON_NATIVE_PRECOMPILE
        }
      }
    })
    expect(tx.payoutChainPluginId).to.equal('ethereum')
    expect(tx.payoutTokenId).to.equal(
      '0000000000000000000000000000000000001010'
    )
  })

  it('reports every live Polygon POL/MATIC currency record as native', () => {
    const polygonRecords = [
      moonpayPolMaticCurrencies.matic_polygon,
      moonpayPolMaticCurrencies.pol_polygon
    ]
    for (const currency of polygonRecords) {
      const tx = processMoonpayTx({ ...buyMaticPolygon2022, currency })
      expect(tx.payoutChainPluginId, currency.code).to.equal('polygon')
      expect(tx.payoutTokenId, currency.code).to.equal(null)
    }
  })
})
