import { expect } from 'chai'
import { describe, it } from 'mocha'
import { Response } from 'node-fetch'

import {
  GodexIo,
  parseGodexDate,
  processGodexTx,
  queryGodex
} from '../src/partners/godex'
import { PluginParams, ScopedLog } from '../src/types'

const makeParams = (
  latestIsoDate: string
): PluginParams & { warnings: string[] } => {
  const warnings: string[] = []
  const log: ScopedLog = Object.assign(() => undefined, {
    warn: (message: string) => {
      warnings.push(message)
    },
    error: () => undefined
  })
  return {
    apiKeys: { apiKey: 'test-key' },
    settings: { latestIsoDate },
    log,
    warnings
  }
}

const coinCatalog = [
  { code: 'BTC', networks: [{ code: 'BTC' }] },
  {
    code: 'USDT',
    networks: [
      {
        code: 'ETH',
        contract_address: '0xdac17f958d2ee523a2206206994597c13d831ec7'
      }
    ]
  }
]

const makeOrder = (
  transactionId: string,
  createdAt: string,
  overrides: object = {}
): object => ({
  status: 'success',
  transaction_id: transactionId,
  hash_in: '',
  deposit: 'bc1qdeposit',
  coin_from: 'BTC',
  deposit_amount: '0.00964900',
  withdrawal: '0xwithdrawal',
  coin_to: 'USDT',
  withdrawal_amount: '800.039',
  created_at: createdAt,
  network_from_code: 'BTC',
  network_to_code: 'ETH',
  ...overrides
})

/** Serves the coins catalog and one page of orders, newest first. */
const makeIo = (
  orders: object[],
  catalog: unknown[] = coinCatalog
): GodexIo & { historyHeaders: unknown[] } => {
  const historyHeaders: unknown[] = []
  const io: GodexIo & { historyHeaders: unknown[] } = {
    historyHeaders,
    fetch: async (url, init) => {
      const href = String(url)
      if (href.includes('/coins')) {
        return new Response(JSON.stringify(catalog), { status: 200 })
      }
      historyHeaders.push(init?.headers)
      const page = href.includes('offset=0') ? orders : []
      return new Response(JSON.stringify(page), { status: 200 })
    }
  }
  return io
}

describe('parseGodexDate', () => {
  it('reads an ISO string with Z', () => {
    expect(parseGodexDate('2026-10-21T15:48:04.000000Z')).deep.equals({
      isoDate: '2026-10-21T15:48:04.000Z',
      timestamp: 1792597684
    })
  })

  it('reads an ISO string without a timezone as UTC', () => {
    expect(parseGodexDate('2026-10-21T15:48:04').isoDate).equals(
      '2026-10-21T15:48:04.000Z'
    )
  })

  it('reads an ISO string with an offset', () => {
    expect(parseGodexDate('2026-10-21T17:48:04+02:00').isoDate).equals(
      '2026-10-21T15:48:04.000Z'
    )
  })

  it('reads unix seconds', () => {
    expect(parseGodexDate('1792597684')).deep.equals({
      isoDate: '2026-10-21T15:48:04.000Z',
      timestamp: 1792597684
    })
  })

  it('throws on a malformed value', () => {
    expect(() => parseGodexDate('21/10/2026')).throws(
      "Godex: unparseable created_at '21/10/2026'"
    )
  })
})

describe('queryGodex', () => {
  it('stores ISO-dated orders at their real date and advances progress', async () => {
    const io = makeIo([
      makeOrder('newer', '2026-10-21T15:48:04.000000Z'),
      makeOrder('older', '1792000000')
    ])
    const result = await queryGodex(makeParams('2026-10-20T00:00:00.000Z'), io)
    expect(result.transactions.map(tx => tx.isoDate)).deep.equals([
      '2026-10-21T15:48:04.000Z',
      '2026-10-14T17:46:40.000Z'
    ])
    expect(result.settings.latestIsoDate).equals('2026-10-21T15:48:04.000Z')
    expect(io.historyHeaders).deep.equals([{ 'public-key': 'test-key' }])
  })

  it('fails the run on a malformed created_at', async () => {
    const io = makeIo([makeOrder('bad', 'not a date')])
    let error: unknown
    try {
      await queryGodex(makeParams('2026-10-20T00:00:00.000Z'), io)
    } catch (e) {
      error = e
    }
    expect(String(error)).contains("Godex: unparseable created_at 'not a date'")
  })
})

describe('Godex asset resolution', () => {
  it('maps PYUSD on Ethereum when the coins API omits it', async () => {
    const params = makeParams('2026-10-20T00:00:00.000Z')
    const tx = await processGodexTx(
      makeOrder('c6ad8deb46b713', '2026-10-21T15:48:04.000000Z', {
        coin_to: 'PYUSD'
      }),
      params,
      makeIo([])
    )
    expect(tx.payoutChainPluginId).equals('ethereum')
    expect(tx.payoutEvmChainId).equals(1)
    expect(tx.payoutTokenId).equals('6c3ea9036406852006290770bedfcaba0e23a0e8')
    expect(params.warnings).deep.equals([])
  })

  it('keeps an order on an unknown network with a warning', async () => {
    const params = makeParams('2026-10-20T00:00:00.000Z')
    const io = makeIo([
      makeOrder('unknown-net', '2026-10-21T15:48:04.000000Z', {
        network_to_code: 'NEWCHAIN'
      }),
      makeOrder('next', '2026-10-21T15:00:00.000000Z')
    ])
    const result = await queryGodex(params, io)
    expect(result.transactions.map(tx => tx.orderId)).deep.equals([
      'unknown-net',
      'next'
    ])
    const [unknown] = result.transactions
    expect(unknown.payoutChainPluginId).equals(undefined)
    expect(unknown.payoutTokenId).equals(undefined)
    expect(unknown.depositChainPluginId).equals('bitcoin')
    expect(params.warnings).deep.equals([
      "Godex: unknown network code 'NEWCHAIN' for USDT for unknown-net"
    ])
  })

  it('leaves no partial ids for an unknown currency', async () => {
    const params = makeParams('2026-10-20T00:00:00.000Z')
    const tx = await processGodexTx(
      makeOrder('unknown-coin', '2026-10-21T15:48:04.000000Z', {
        coin_to: 'NEWCOIN'
      }),
      params,
      makeIo([])
    )
    expect(tx.payoutChainPluginId).equals(undefined)
    expect(tx.payoutEvmChainId).equals(undefined)
    expect(tx.payoutTokenId).equals(undefined)
    expect(params.warnings).deep.equals([
      "Godex: unknown currency code 'NEWCOIN' for ETH for unknown-coin"
    ])
  })
})
