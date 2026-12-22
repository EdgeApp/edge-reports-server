import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  FetchSwapuzPage,
  processSwapuzTx,
  querySwapuz,
  signSwapuzRequest,
  SwapuzQuery
} from '../src/partners/swapuz'
import { ScopedLog } from '../src/types'

const errors: string[] = []
const log: ScopedLog = Object.assign(() => undefined, {
  warn: () => undefined,
  error: (message: string) => {
    errors.push(message)
  }
})

const apiKeys = { apiKey: 'key', apiSecret: 'secret' }

const makeOrder = (uid: string, createDate: string): object => ({
  uid,
  createDate,
  from: { coin: 'BTC', network: 'BTC', amount: 0.015 },
  to: { coin: 'USDT', network: 'TRX', amount: 1350.42 },
  partnerProfitBtc: 0.000015,
  turnoverBtc: 0.015,
  status: 'Completed'
})

describe('signSwapuzRequest', function() {
  it('matches the test vector in the Swapuz docs', function() {
    const { canonicalQuery, headers } = signSwapuzRequest(
      {
        apiKey: '0123456789abcdef',
        apiSecret: '0123456789abcdef'.repeat(8)
      },
      [
        ['status', 'Exchange'],
        ['page', '1'],
        ['createdFrom', '2026-11-01T00:00:00Z'],
        ['status', 'Completed'],
        ['pageSize', '50']
      ],
      '1795046400000'
    )

    expect(canonicalQuery).to.equal(
      'createdFrom=2026-11-01T00%3A00%3A00Z&page=1&pageSize=50&status=Completed&status=Exchange'
    )
    expect(headers['X-Api-Signature']).to.equal(
      '3c4934cdaf96a22f54f429bb7f151976045776b02b3a971ce782518ab66edcb6cb077ed8760c6bdb937ab04be68172130b841f90a8297a7c967cad4fc8c0640f'
    )
  })

  it('names a user agent, since the default one gets canned data', function() {
    const { headers } = signSwapuzRequest(apiKeys, [], '1795046400000')

    expect(headers['User-Agent']).to.equal('edge-reports-server')
  })
})

describe('processSwapuzTx', function() {
  it('reads a completed order', function() {
    const tx = processSwapuzTx(makeOrder('mkc1', '2026-11-19T12:45:30.125Z'))

    expect(tx.status).to.equal('complete')
    expect(tx.isoDate).to.equal('2026-11-19T12:45:30.125Z')
    expect(tx.depositAmount).to.equal(0.015)
    expect(tx.depositChainPluginId).to.equal('bitcoin')
    expect(tx.depositTokenId).to.equal(null)
    expect(tx.payoutAmount).to.equal(1350.42)
    expect(tx.payoutChainPluginId).to.equal('tron')
    // Not null, which would report the token as TRX
    expect(tx.payoutTokenId).to.equal(undefined)
  })

  it('reads ETH on an L2 as the native coin', function() {
    const tx = processSwapuzTx({
      ...makeOrder('mkc1', '2026-11-19T12:45:30.125Z'),
      from: { coin: 'ETH', network: 'BASE', amount: 1 },
      to: { coin: 'NEW', network: 'NEWCHAIN', amount: 1 }
    })

    expect(tx.depositChainPluginId).to.equal('base')
    expect(tx.depositEvmChainId).to.equal(8453)
    expect(tx.depositTokenId).to.equal(null)
    expect(tx.payoutChainPluginId).to.equal(undefined)
  })
})

describe('querySwapuz', function() {
  it('reads every page and keeps one copy of a repeated order', async function() {
    const pages = [
      [
        makeOrder('c', '2026-12-03T00:00:00.000Z'),
        makeOrder('b', '2026-12-02T00:00:00.000Z')
      ],
      [
        makeOrder('b', '2026-12-02T00:00:00.000Z'),
        makeOrder('a', '2026-12-01T00:00:00.000Z')
      ]
    ]
    const fetchPage: FetchSwapuzPage = async (_apiKeys, query) => ({
      items: pages[Number(getParam(query, 'page')) - 1],
      totalPages: pages.length
    })
    const result = await querySwapuz({ apiKeys, settings: {}, log }, fetchPage)

    expect(result.transactions.map(tx => tx.orderId)).to.deep.equal([
      'c',
      'b',
      'a'
    ])
    expect(result.settings.latestIsoDate).to.equal('2026-12-03T00:00:00.000Z')
  })

  it('never re-reads orders stored from the previous API', async function() {
    const createdFrom = async (latestIsoDate: string): Promise<string> => {
      let out = ''
      await querySwapuz(
        { apiKeys, settings: { latestIsoDate }, log },
        async (_apiKeys, query) => {
          out = getParam(query, 'createdFrom')
          return { items: [], totalPages: 0 }
        }
      )
      return out
    }

    expect(await createdFrom('2026-07-31T21:35:03.680Z')).to.equal(
      '2026-07-31T21:35:03.681Z'
    )
    expect(await createdFrom('2026-12-20T00:00:00.000Z')).to.equal(
      '2026-12-15T00:00:00.000Z'
    )
  })

  it('skips and logs an unprocessable order', async function() {
    errors.length = 0
    const result = await querySwapuz(
      { apiKeys, settings: {}, log },
      async () => ({
        items: [{ uid: 'bad' }, makeOrder('a', '2026-12-01T00:00:00.000Z')],
        totalPages: 1
      })
    )

    expect(result.transactions.map(tx => tx.orderId)).to.deep.equal(['a'])
    expect(errors).to.have.length(1)
    expect(errors[0]).to.contain('bad')
  })
})

function getParam(query: SwapuzQuery, name: string): string {
  return query.find(([key]) => key === name)?.[1] ?? ''
}
