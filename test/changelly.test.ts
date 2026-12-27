import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  getTransactionsPromised,
  loadChangellyCurrencyMap,
  makeChangellyCurrencyMap,
  processChangellyTx,
  walkChangellyTxs
} from '../src/partners/changelly'
import { ScopedLog } from '../src/types'

const makeLog = (): {
  log: ScopedLog
  errors: string[]
  warnings: string[]
} => {
  const errors: string[] = []
  const warnings: string[] = []
  const log: ScopedLog = Object.assign(() => undefined, {
    warn: (message: string) => {
      warnings.push(message)
    },
    error: (message: string) => {
      errors.push(message)
    }
  })
  return { log, errors, warnings }
}

// A getCurrenciesFull response, trimmed to the fields ingestion reads.
const currencyMap = makeChangellyCurrencyMap({
  jsonrpc: '2.0',
  id: 'test',
  result: [
    {
      name: 'btc',
      ticker: 'btc',
      blockchain: 'bitcoin',
      contractAddress: null
    },
    {
      name: 'usdt20',
      ticker: 'usdt20',
      blockchain: 'ethereum',
      contractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7'
    },
    {
      name: 'usdtrx',
      ticker: 'usdtrx',
      blockchain: 'tron',
      contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
    },
    {
      name: 'eth',
      ticker: 'eth',
      blockchain: 'ethereum',
      contractAddress: ''
    },
    // The live catalog sends some blockchain codes in upper case.
    {
      name: 'usdcbase',
      ticker: 'usdcbase',
      blockchain: 'BASE',
      contractAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
    },
    {
      name: 'hype',
      ticker: 'hype',
      blockchain: 'hyperevm',
      contractAddress: null
    },
    {
      name: 'newcoin',
      ticker: 'newcoin',
      blockchain: 'some_new_chain',
      contractAddress: null
    },
    // A malformed row is dropped without failing the catalog.
    { name: 'broken' }
  ]
})

const makeOrder = (
  id: string,
  currencyFrom: string,
  currencyTo: string,
  createdAt: number = 1790000000
): unknown => ({
  id,
  status: 'finished',
  payinHash: '0xpayin',
  payoutHash: '0xpayout',
  payinAddress: 'bc1qexample',
  currencyFrom,
  amountFrom: '0.05',
  payoutAddress: '0x1111111111111111111111111111111111111111',
  currencyTo,
  amountTo: '3000',
  createdAt
})

describe('processChangellyTx', () => {
  it('stores chain ids for a BTC to USDT (ERC-20) order', () => {
    const { log, errors } = makeLog()
    const tx = processChangellyTx(
      makeOrder('cl-1', 'btc', 'usdt20'),
      currencyMap,
      log
    )

    expect(tx.depositCurrency).to.equal('BTC')
    expect(tx.depositChainPluginId).to.equal('bitcoin')
    expect(tx.depositEvmChainId).to.equal(undefined)
    expect(tx.depositTokenId).to.equal(null)
    expect(tx.payoutCurrency).to.equal('USDT20')
    expect(tx.payoutChainPluginId).to.equal('ethereum')
    expect(tx.payoutEvmChainId).to.equal(1)
    expect(tx.payoutTokenId).to.equal(
      'dac17f958d2ee523a2206206994597c13d831ec7'
    )
    expect(errors).to.deep.equal([])
  })

  it('maps a native EVM asset with an empty contract and a Tron token', () => {
    const { log } = makeLog()
    const tx = processChangellyTx(
      makeOrder('cl-2', 'ETH', 'usdtrx'),
      currencyMap,
      log
    )

    expect(tx.depositChainPluginId).to.equal('ethereum')
    expect(tx.depositEvmChainId).to.equal(1)
    expect(tx.depositTokenId).to.equal(null)
    expect(tx.payoutChainPluginId).to.equal('tron')
    expect(tx.payoutTokenId).to.equal('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t')
  })

  it('matches blockchain codes without regard to case', () => {
    const { log, errors } = makeLog()
    const tx = processChangellyTx(
      makeOrder('cl-5', 'usdcbase', 'hype'),
      currencyMap,
      log
    )

    expect(tx.depositChainPluginId).to.equal('base')
    expect(tx.depositEvmChainId).to.equal(8453)
    expect(tx.depositTokenId).to.equal(
      '833589fcd6edb6e08f4c7c32d4f71b54bda02913'
    )
    expect(tx.payoutChainPluginId).to.equal('hyperevm')
    expect(tx.payoutEvmChainId).to.equal(999)
    expect(tx.payoutTokenId).to.equal(null)
    expect(errors).to.deep.equal([])
  })

  it('keeps the order but leaves an unresolvable leg without a chain', () => {
    const { log, errors } = makeLog()
    const tx = processChangellyTx(
      makeOrder('cl-3', 'newcoin', 'unlisted'),
      currencyMap,
      log
    )

    expect(tx.orderId).to.equal('cl-3')
    expect(tx.depositChainPluginId).to.equal(undefined)
    expect(tx.depositTokenId).to.equal(undefined)
    expect(tx.payoutChainPluginId).to.equal(undefined)
    expect(tx.payoutTokenId).to.equal(undefined)
    expect(errors.some(e => e.includes('"some_new_chain"'))).to.equal(true)
    expect(errors.some(e => e.includes('ticker unlisted'))).to.equal(true)
  })

  it('stores no chain ids when the catalog failed to load', () => {
    const { log, errors } = makeLog()
    const tx = processChangellyTx(
      makeOrder('cl-4', 'btc', 'usdt20'),
      new Map(),
      log
    )

    expect(tx.depositChainPluginId).to.equal(undefined)
    expect(tx.payoutChainPluginId).to.equal(undefined)
    expect(errors).to.deep.equal([])
  })
})

describe('getTransactionsPromised', () => {
  type Callback = (err: unknown, data?: unknown) => void
  const query = async (
    answer: (callback: Callback, call: number) => void
  ): Promise<{ calls: number; reply?: unknown; error?: string }> => {
    let calls = 0
    const sdk = {
      getTransactions: (...args: unknown[]) => {
        answer(args[5] as Callback, ++calls)
      }
    }
    const { log } = makeLog()
    const args = [undefined, undefined, undefined] as const
    try {
      const reply = await getTransactionsPromised(sdk, 300, 0, ...args, log, 5)
      return { calls, reply }
    } catch (e) {
      return { calls, error: String(e) }
    }
  }

  it('throws the error of a refused request without a retry', async () => {
    const refusal = Object.assign(new Error('Bad gateway'), { code: 502 })
    const result = await query(callback => callback(refusal))
    expect(result).to.deep.equal({ calls: 1, error: 'Error: Bad gateway' })
  })

  it('asks again after a timeout', async () => {
    const result = await query((callback, call) => {
      if (call === 2) callback(null, 'page')
    })
    expect(result).to.deep.equal({ calls: 2, reply: 'page' })
  })

  it('gives up on a request that keeps timing out', async () => {
    const result = await query(() => undefined)
    expect(result.calls).to.be.greaterThan(1)
    expect(result.error).to.equal('Error: Request timed out')
  })
})

describe('walkChangellyTxs', () => {
  // A cursor rewound to 2026-06-01 for a backfill.
  const rewound = {
    latestTimeStamp: 1780272000,
    firstAttempt: false,
    offset: 0
  }

  it('keeps a rewound cursor when the walk errors before reaching it', async () => {
    const { log } = makeLog()
    const pages: unknown[] = [
      {
        result: [
          makeOrder('cl-new', 'btc', 'usdt20', 1790000000),
          makeOrder('cl-mid', 'btc', 'usdt20', 1785000000)
        ]
      },
      { jsonrpc: '2.0', id: 'x', error: { code: -32600, message: 'Denied' } }
    ]
    const result = await walkChangellyTxs(
      async offset => pages[offset / 300],
      currencyMap,
      rewound,
      log
    )

    expect(result.transactions.map(tx => tx.orderId)).to.deep.equal([
      'cl-new',
      'cl-mid'
    ])
    expect(result.settings.latestTimeStamp).to.equal(1780272000)
    expect(result.error).to.include('Changelly error -32600: Denied')
  })

  it('skips and logs an unprocessable order and walks past it', async () => {
    const { log, errors } = makeLog()
    const broken = {
      ...(makeOrder('cl-bad', 'btc', 'usdt20', 1785000000) as object),
      payinHash: undefined
    }
    const result = await walkChangellyTxs(
      async () => ({
        result: [
          makeOrder('cl-new', 'btc', 'usdt20', 1790000000),
          broken,
          makeOrder('cl-old', 'btc', 'usdt20', 1779000000)
        ]
      }),
      currencyMap,
      rewound,
      log
    )

    expect(result.transactions.map(tx => tx.orderId)).to.deep.equal([
      'cl-new',
      'cl-old'
    ])
    expect(result.settings.latestTimeStamp).to.equal(1790000000)
    expect(errors).to.have.length(1)
    expect(errors[0]).to.include('skipping unprocessable order')
    expect(errors[0]).to.include('cl-bad')
    expect(errors[0]).to.not.include('1785000000')
    expect(result.error).to.equal(undefined)
  })

  it('advances a first-attempt cursor on error, resuming from its offset', async () => {
    const { log } = makeLog()
    const pages: unknown[] = [
      { result: [makeOrder('cl-new', 'btc', 'usdt20', 1790000000)] },
      -32600
    ]
    const result = await walkChangellyTxs(
      async offset => pages[offset / 300],
      currencyMap,
      { latestTimeStamp: 0, firstAttempt: true, offset: 0 },
      log
    )

    expect(result.settings).to.deep.equal({
      latestTimeStamp: 1790000000,
      firstAttempt: true,
      offset: 300
    })
  })

  it('advances the cursor once the walk passes the lookback', async () => {
    const { log, errors } = makeLog()
    const result = await walkChangellyTxs(
      async () => ({
        result: [
          makeOrder('cl-new', 'btc', 'usdt20', 1790000000),
          makeOrder('cl-old', 'btc', 'usdt20', 1779000000)
        ]
      }),
      currencyMap,
      rewound,
      log
    )

    expect(result.transactions).to.have.length(2)
    expect(result.settings.latestTimeStamp).to.equal(1790000000)
    expect(errors).to.deep.equal([])
  })
})

// A fake SDK that answers getCurrenciesFull with each response in turn.
const makeSdk = (
  responses: Array<{ err?: unknown; data?: unknown }>
): {
  _request: (
    method: string,
    params: unknown,
    callback: (err: unknown, data: unknown) => void
  ) => void
  calls: () => number
} => {
  let count = 0
  return {
    _request: (
      _method: string,
      _params: unknown,
      callback: (err: unknown, data: unknown) => void
    ) => {
      const { err = null, data } = responses[count++]
      callback(err, data)
    },
    calls: () => count
  }
}

const btcCatalog = {
  jsonrpc: '2.0',
  id: 'test',
  result: [
    { name: 'btc', ticker: 'btc', blockchain: 'bitcoin', contractAddress: null }
  ]
}
const emptyCatalog = { jsonrpc: '2.0', id: 'test', result: [] }

describe('loadChangellyCurrencyMap', () => {
  it('retries once after a failed request', async () => {
    const { log, errors, warnings } = makeLog()
    const sdk = makeSdk([{ err: new Error('502') }, { data: btcCatalog }])
    const map = await loadChangellyCurrencyMap(sdk, log)

    expect(sdk.calls()).to.equal(2)
    expect(map.get('btc')?.blockchain).to.equal('bitcoin')
    expect(warnings).to.have.length(1)
    expect(warnings[0]).to.include('502')
    expect(errors).to.deep.equal([])
  })

  it('degrades to an empty map after a second empty catalog', async () => {
    const { log, errors, warnings } = makeLog()
    const sdk = makeSdk([{ data: emptyCatalog }, { data: emptyCatalog }])
    const map = await loadChangellyCurrencyMap(sdk, log)

    expect(sdk.calls()).to.equal(2)
    expect(map.size).to.equal(0)
    expect(warnings).to.have.length(1)
    expect(errors).to.have.length(1)
    expect(errors[0]).to.include('0 usable entries')
  })
})
