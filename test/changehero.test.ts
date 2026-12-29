import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  CurrencyInfo,
  FetchChangeHeroPage,
  makeChangeHeroTx,
  queryChangeHero
} from '../src/partners/changehero'
import { PluginParams, ScopedLog } from '../src/types'

const warnings: string[] = []
const log: ScopedLog = Object.assign(() => undefined, {
  warn: (message: string) => {
    warnings.push(message)
  },
  error: () => undefined
})

// Entries as getCurrenciesFull returns them (USDC is native on Arc)
const currencyCache = new Map<string, CurrencyInfo>([
  ['USDC_arc', { contractAddress: null }],
  ['MON_monad', { contractAddress: null }],
  [
    'USDC_monad',
    { contractAddress: '0x754704bc059f8c67012fed69bc8a327a5aafb603' }
  ],
  ['XLM_stellar', { contractAddress: null }],
  ['BTC_bitcoin', { contractAddress: null }]
])
const loadCurrencies = async (): Promise<Map<string, CurrencyInfo>> =>
  currencyCache

const makeRawTx = (
  id: string,
  createdAt: number,
  from: [string, string],
  to: [string, string]
): unknown => ({
  id,
  status: 'finished',
  payinHash: 'in',
  payoutHash: 'out',
  payinAddress: 'payin',
  currencyFrom: from[0],
  amountFrom: '1',
  payoutAddress: 'payout',
  currencyTo: to[0],
  amountTo: '2',
  createdAt,
  chainFrom: from[1],
  chainTo: to[1]
})

// 2026-12-01 in seconds, the unit Changehero uses
const DEC_1 = 1796083200

describe('makeChangeHeroTx', function() {
  it('maps Arc USDC as the native coin', function() {
    const tx = makeChangeHeroTx(
      makeRawTx('a1', DEC_1, ['usdc', 'arc'], ['xlm', 'stellar']),
      currencyCache,
      log
    )
    expect(tx.depositChainPluginId).to.equal('arc')
    expect(tx.depositEvmChainId).to.equal(5042)
    expect(tx.depositTokenId).to.equal(null)
    expect(tx.payoutChainPluginId).to.equal('stellar')
  })

  it('maps Monad MON and Monad USDC', function() {
    const tx = makeChangeHeroTx(
      makeRawTx('m1', DEC_1, ['mon', 'monad'], ['usdc', 'monad']),
      currencyCache,
      log
    )
    expect(tx.depositChainPluginId).to.equal('monad')
    expect(tx.depositEvmChainId).to.equal(143)
    expect(tx.depositTokenId).to.equal(null)
    expect(tx.payoutTokenId).to.equal(
      '754704bc059f8c67012fed69bc8a327a5aafb603'
    )
  })

  it('records an order on an unmapped chain with no ids', function() {
    warnings.length = 0
    const tx = makeChangeHeroTx(
      makeRawTx('u1', DEC_1, ['abc', 'newchain'], ['btc', 'bitcoin']),
      currencyCache,
      log
    )
    expect(tx.status).to.equal('complete')
    expect(tx.depositChainPluginId).to.equal(undefined)
    expect(tx.depositEvmChainId).to.equal(undefined)
    expect(tx.depositTokenId).to.equal(undefined)
    expect(tx.payoutChainPluginId).to.equal('bitcoin')
    expect(warnings).to.have.length(1)
    expect(warnings[0]).to.include('u1')
  })
})

describe('queryChangeHero cursor', function() {
  const params = (latestIsoDate: string): PluginParams => ({
    apiKeys: { apiKey: 'key' },
    settings: { latestIsoDate },
    log
  })
  const DAY = 24 * 60 * 60

  it('keeps an order on an unmapped chain and advances the cursor', async function() {
    const page = [
      makeRawTx('new', DEC_1, ['abc', 'newchain'], ['btc', 'bitcoin']),
      makeRawTx('old', DEC_1 - 10 * DAY, ['xlm', 'stellar'], ['btc', 'bitcoin'])
    ]
    const fetchPage: FetchChangeHeroPage = async (apiKey, offset) =>
      offset === 0 ? page : []

    const result = await queryChangeHero(
      params('2026-11-25T00:00:00.000Z'),
      fetchPage,
      loadCurrencies
    )
    expect(result.transactions.map(tx => tx.orderId)).to.deep.equal([
      'new',
      'old'
    ])
    expect(result.settings.latestIsoDate).to.equal('2026-12-01T00:00:00.000Z')
    expect(result.error).to.equal(undefined)
  })

  it('keeps the cursor when a later page fails', async function() {
    const fetchPage: FetchChangeHeroPage = async (apiKey, offset) => {
      if (offset > 0) throw new Error('page failed')
      return [makeRawTx('new', DEC_1, ['xlm', 'stellar'], ['btc', 'bitcoin'])]
    }

    const result = await queryChangeHero(
      params('2026-11-01T00:00:00.000Z'),
      fetchPage,
      loadCurrencies
    )
    // The newer order is kept, but the unfetched range stays ahead of the cursor
    expect(result.transactions.map(tx => tx.orderId)).to.deep.equal(['new'])
    expect(result.settings.latestIsoDate).to.equal('2026-11-01T00:00:00.000Z')
    expect(result.error).to.equal('Error: page failed')
  })
})
