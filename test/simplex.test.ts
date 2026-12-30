import { expect } from 'chai'
import { createServer, RequestListener } from 'http'
import { describe, it } from 'mocha'
import { AddressInfo, Socket } from 'net'
import { FetchError, Response } from 'node-fetch'

import {
  processSimplexTx,
  querySimplex,
  simplex,
  SimplexIo
} from '../src/partners/simplex'
import { PluginParams, ScopedLog, StandardTx } from '../src/types'
import { retryFetch } from '../src/util'
import { findLostPayments, keepNewestPerOrder } from '../src/util/updateTx'

const DAY = 60 * 60 * 24
const nowSeconds = (): number => Date.now() / 1000

// The sample response Simplex sent us, with the placeholder fields filled in.
const makePayment = (overrides: { [key: string]: unknown } = {}): unknown => ({
  payment_id: '3fa85224-5717-4562-b3fc-2c963f66afa6',
  created_at: '2024-10-14T12:24:19.719Z',
  payment_status: 'approved',
  blockchain_txn_id: 'c8358813047e32a24ab88dbeed5452a81f3cbdb299bc33dc603fe07c',
  network_fee: { amount: 0.0045, currency: 'BTC' },
  payment_method: 'credit_card',
  fiat_total: { amount: 123.45, amount_usd: 200.5, currency: 'GBP' },
  crypto_total: { amount: 0.0036443, currency: 'BTC' },
  crypto_fee_total: { amount: 0.0045, currency: 'BTC' },
  references: {
    tracking_reference_id: 'tracking1',
    original_http_ref_url: 'https://url.com',
    order_id: 'order1'
  },
  country: 'GB',
  ...overrides
})

const makePage = (data: unknown[], after?: string): Response =>
  new Response(
    JSON.stringify({
      request_id: 'request1',
      paging: { cursors: { before: 'before1', after } },
      data
    }),
    { status: 200 }
  )

interface Request {
  url: URL
  headers: { [key: string]: string }
}

const makeIo = (
  respond: (requestIndex: number, request: Request) => Response
): SimplexIo & { requests: Request[]; snoozes: number[] } => {
  const requests: Request[] = []
  const snoozes: number[] = []
  return {
    requests,
    snoozes,
    fetch: async (url, init) => {
      const request: Request = {
        url: new URL(String(url)),
        headers: init?.headers as { [key: string]: string }
      }
      requests.push(request)
      return respond(requests.length - 1, request)
    },
    now: () => Date.now() + snoozes.reduce((total, ms) => total + ms, 0),
    snooze: async ms => {
      snoozes.push(ms)
    }
  }
}

const makeLog = (): ScopedLog & { errors: string[]; warnings: string[] } => {
  const errors: string[] = []
  const warnings: string[] = []
  return Object.assign(() => undefined, {
    warn: (message: string) => {
      warnings.push(message)
    },
    error: (message: string) => {
      errors.push(message)
    },
    errors,
    warnings
  })
}

const makeParams = (
  lastTimestamp: number | undefined,
  apiKey: string | undefined = 'testKey'
): PluginParams & { log: ReturnType<typeof makeLog> } => ({
  apiKeys: { apiKey },
  settings: { lastTimestamp },
  log: makeLog()
})

/**
 * Runs a query against a loopback server, since only a real socket reproduces a
 * body that never finishes. The plugin's own timeout is recorded, then shortened
 * so the test does not wait it out.
 */
const queryLoopback = async (
  params: PluginParams,
  handler: RequestListener
): Promise<{
  result: Awaited<ReturnType<typeof querySimplex>>
  timeouts: Array<number | undefined>
}> => {
  const sockets: Socket[] = []
  const server = createServer(handler)
  server.on('connection', socket => sockets.push(socket))
  await new Promise<void>(resolve =>
    server.listen(0, '127.0.0.1', () => resolve())
  )
  const { port } = server.address() as AddressInfo

  const timeouts: Array<number | undefined> = []
  const io: SimplexIo = {
    fetch: async (_url, init) => {
      timeouts.push(init?.timeout)
      return await retryFetch(`http://127.0.0.1:${port}/`, {
        ...init,
        timeout: 200
      })
    },
    now: Date.now,
    snooze: async () => undefined
  }
  try {
    return { result: await querySimplex(params, io), timeouts }
  } finally {
    sockets.forEach(socket => socket.destroy())
    server.close()
  }
}

describe('querySimplex', () => {
  it('maps the sample response to a standard transaction', async () => {
    const payment = makePayment()
    const io = makeIo(() => makePage([payment]))
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)

    expect(result.error).to.equal(undefined)
    expect(result.transactions).to.deep.equal([
      {
        status: 'complete',
        orderId: 'order1',
        countryCode: 'GB',
        depositTxid: undefined,
        depositAddress: undefined,
        depositCurrency: 'GBP',
        depositChainPluginId: undefined,
        depositEvmChainId: undefined,
        depositTokenId: undefined,
        depositAmount: 123.45,
        direction: 'buy',
        exchangeType: 'fiat',
        paymentType: 'credit',
        payoutTxid: 'c8358813047e32a24ab88dbeed5452a81f3cbdb299bc33dc603fe07c',
        payoutAddress: undefined,
        payoutCurrency: 'BTC',
        payoutChainPluginId: 'bitcoin',
        payoutEvmChainId: undefined,
        payoutTokenId: null,
        payoutAmount: 0.0036443,
        timestamp: 1728908659.719,
        isoDate: '2024-10-14T12:24:19.719Z',
        usdValue: 200.5,
        rawTx: payment
      }
    ])
  })

  it('sends the documented host, auth header and range', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const io = makeIo(() => makePage([]))
    await querySimplex(makeParams(lastTimestamp), io)

    expect(io.requests).to.have.length(1)
    const { url, headers } = io.requests[0]
    expect(url.origin + url.pathname).to.equal(
      'https://backend-wallet-api.simplexcc.com/reporting/v1/payments'
    )
    expect(headers.Authorization).to.equal('ApiKey testKey')
    expect(url.searchParams.get('limit')).to.equal('100')
    expect(url.searchParams.has('cursor')).to.equal(false)
    expect(url.searchParams.get('start_at')).to.equal(
      new Date((lastTimestamp - 28 * DAY) * 1000).toISOString()
    )
  })

  it('walks the cursor until the last page omits it', async () => {
    const io = makeIo(requestIndex =>
      requestIndex === 0
        ? makePage([makePayment({ payment_id: 'p1', references: {} })], 'next1')
        : makePage([makePayment({ payment_id: 'p2', references: {} })])
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)

    expect(
      io.requests.map(({ url }) => url.searchParams.get('cursor'))
    ).to.eql([null, 'next1'])
    expect(result.transactions.map(tx => tx.orderId)).to.eql(['p1', 'p2'])
  })

  it('stops on an empty page that still returns a cursor', async () => {
    const io = makeIo(() => makePage([], 'next1'))
    await querySimplex(makeParams(nowSeconds() - DAY), io)
    expect(io.requests).to.have.length(1)
  })

  it('splits a long range into windows, oldest first', async () => {
    const io = makeIo(() => makePage([]))
    await querySimplex(makeParams(nowSeconds() - 60 * DAY), io)

    const starts = io.requests.map(({ url }) =>
      String(url.searchParams.get('start_at'))
    )
    expect(starts).to.have.length(3)
    expect(starts[0] < starts[1]).to.equal(true)
    expect(starts[1] < starts[2]).to.equal(true)
    expect(io.requests[0].url.searchParams.get('end_at')).to.equal(starts[1])
  })

  it('stops a long catch-up after 3 windows and saves where it got', async () => {
    const lastTimestamp = nowSeconds() - 365 * DAY
    const io = makeIo(() => makePage([makePayment()]))
    const result = await querySimplex(makeParams(lastTimestamp), io)

    expect(io.requests).to.have.length(3)
    expect(result.settings.lastTimestamp).to.be.closeTo(
      lastTimestamp - 28 * DAY + 90 * DAY,
      1
    )
    expect(result.error).to.equal(undefined)
  })

  it('reaches newer payments past a long stretch with only a bad one', async () => {
    const io = makeIo(requestIndex =>
      makePage(
        requestIndex === 0
          ? [makePayment({ fiat_total: { currency: 'GBP' } })]
          : requestIndex === 5
          ? [makePayment({ payment_id: 'newer' })]
          : []
      )
    )
    const lastTimestamp = nowSeconds() - 365 * DAY
    const result = await querySimplex(makeParams(lastTimestamp), io)

    expect(io.requests).to.have.length(6)
    expect(result.transactions).to.have.length(1)
    expect(result.settings.lastTimestamp).to.be.above(lastTimestamp)
    expect(result.error).to.include('1 payment(s) skipped')
  })

  it('fails instead of paging forever on repeated payments', async () => {
    const lastTimestamp = nowSeconds() - DAY
    // The 403 ends the test when the guard is missing
    const io = makeIo(requestIndex =>
      requestIndex < 10
        ? makePage([makePayment()], `cursor${requestIndex}`)
        : new Response('{}', { status: 403 })
    )
    const result = await querySimplex(makeParams(lastTimestamp), io)

    expect(io.requests).to.have.length(2)
    expect(result.error).to.include('repeated a page of payments')
    expect(result.settings.lastTimestamp).to.equal(lastTimestamp)
    expect(result.transactions).to.have.length(1)
  })

  it('advances progress on a run with no payments', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const io = makeIo(() => makePage([]))
    const result = await querySimplex(makeParams(lastTimestamp), io)

    expect(result.settings.lastTimestamp).to.be.greaterThan(lastTimestamp)
    expect(result.error).to.equal(undefined)
  })

  it('floors the query at the API start date', async () => {
    const io = makeIo(() => makePage([]))
    await querySimplex(makeParams(0), io)
    expect(io.requests[0].url.searchParams.get('start_at')).to.equal(
      '2020-08-10T00:00:00.000Z'
    )
  })

  it('starts from the API start date with no saved progress', async () => {
    const io = makeIo(() => makePage([]))
    await querySimplex(makeParams(undefined), io)
    expect(io.requests[0].url.searchParams.get('start_at')).to.equal(
      '2020-08-10T00:00:00.000Z'
    )
  })

  it('makes no request without an API key, and says so once', async () => {
    const io = makeIo(() => makePage([]))
    for (const apiKeys of [{}, { apiKey: '' }, { apiKey: ' ' }]) {
      const params = { ...makeParams(1000), apiKeys }
      const first = await querySimplex(params, io)
      const { settings } = first
      const second = await querySimplex({ ...params, settings }, io)

      expect(settings.lastTimestamp).to.equal(1000)
      expect(second.settings).to.deep.equal(settings)
      expect(first.transactions).to.have.length(0)
      expect(first.error).to.include('No apiKey')
      expect(second.error).to.equal(undefined)
    }
    expect(io.requests).to.have.length(0)
  })

  it('trims the API key', async () => {
    const io = makeIo(() => makePage([]))
    await querySimplex(makeParams(nowSeconds(), 'testKey\n'), io)
    expect(io.requests[0].headers.Authorization).to.equal('ApiKey testKey')
  })

  it('never reports a key that cannot be sent', async () => {
    const io = {
      ...makeIo(() => makePage([])),
      fetch: retryFetch
    }
    const params = makeParams(nowSeconds(), 'secret\u200bKey')
    const result = await querySimplex(params, io)

    expect(result.error).to.include('character HTTP does not allow')
    expect(result.error).to.not.include('secret')
  })

  it('retries a failed connection, then gives up', async () => {
    const failures: number[] = []
    const io = {
      ...makeIo(() => makePage([])),
      fetch: async () => {
        failures.push(1)
        throw new FetchError('socket hang up', 'system')
      }
    }
    const result = await querySimplex(makeParams(nowSeconds()), io)

    expect(failures).to.have.length(5)
    expect(io.snoozes).to.eql([2000, 4000, 6000, 8000])
    expect(result.error).to.include('socket hang up (attempt 5)')
  })

  it('stops at the run limit and keeps what it read', async () => {
    let time = Date.now()
    const start = time
    const timeouts: number[] = []
    const lastTimestamp = nowSeconds() - DAY
    const fake = makeIo(requestIndex =>
      makePage([makePayment({ payment_id: `p${requestIndex}` })], 'next')
    )
    const io: SimplexIo = {
      ...fake,
      now: () => time,
      fetch: async (url, init) => {
        timeouts.push(init?.timeout ?? 0)
        time += 50 * 1000
        return await fake.fetch(url, init)
      }
    }
    const result = await querySimplex(makeParams(lastTimestamp), io)

    expect(timeouts).to.eql([60000, 60000, 60000, 30000])
    expect(time - start).to.be.below(5 * 60 * 1000)
    expect(result.error).to.include('time limit')
    expect(result.transactions).to.have.length(4)
    expect(result.settings.lastTimestamp).to.equal(lastTimestamp)
  })

  it('reports an auth failure without moving progress', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const io = makeIo(
      () => new Response('{"message":"Invalid API key"}', { status: 401 })
    )
    const params = makeParams(lastTimestamp)
    const result = await querySimplex(params, io)

    expect(result.settings.lastTimestamp).to.equal(lastTimestamp)
    expect(result.transactions).to.have.length(0)
    expect(result.error).to.include('401')
    expect(result.error).to.not.include('testKey')
    expect(params.log.errors).to.have.length(0)
    expect(io.requests).to.have.length(1)
  })

  it('retries a transient response', async () => {
    const io = makeIo(requestIndex =>
      requestIndex === 0
        ? new Response('unavailable', { status: 503 })
        : makePage([makePayment()])
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)

    expect(io.snoozes).to.eql([2000])
    expect(result.error).to.equal(undefined)
    expect(result.transactions).to.have.length(1)
  })

  it('keeps completed windows when a later one fails', async () => {
    const lastTimestamp = nowSeconds() - 60 * DAY
    const io = makeIo(requestIndex =>
      requestIndex === 0
        ? makePage([makePayment()])
        : new Response('{"message":"Forbidden"}', { status: 403 })
    )
    const result = await querySimplex(makeParams(lastTimestamp), io)

    expect(result.transactions).to.have.length(1)
    expect(result.error).to.include('403')
    expect(result.settings.lastTimestamp).to.be.closeTo(
      lastTimestamp - 28 * DAY + 30 * DAY,
      1
    )
  })

  it('keeps the pages read before a failure and holds progress', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const io = makeIo(requestIndex =>
      requestIndex === 0
        ? makePage([makePayment()], 'next1')
        : new Response('{"message":"Forbidden"}', { status: 403 })
    )
    const result = await querySimplex(makeParams(lastTimestamp), io)

    expect(result.settings.lastTimestamp).to.equal(lastTimestamp)
    expect(result.transactions).to.have.length(1)
    expect(result.error).to.include('403')
  })

  it('reports skipped payments along with a failed page', async () => {
    const io = makeIo(requestIndex =>
      requestIndex === 0
        ? makePage([makePayment(), { payment_id: 'p2' }], 'next1')
        : new Response('{"message":"Forbidden"}', { status: 403 })
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)

    expect(result.error).to.include('403')
    expect(result.error).to.include('1 payment(s) skipped')
  })

  it('treats null or missing paging as the last page', async () => {
    const pagings = [undefined, null, {}, { cursors: null }]
    for (const paging of [...pagings, { cursors: { after: null } }]) {
      const io = makeIo(
        () => new Response(JSON.stringify({ paging, data: [makePayment()] }))
      )
      const result = await querySimplex(makeParams(nowSeconds() - DAY), io)

      expect(io.requests).to.have.length(1)
      expect(result.error).to.equal(undefined)
      expect(result.transactions).to.have.length(1)
    }
  })

  it('reports a connection cut partway through a page', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const { result, timeouts } = await queryLoopback(
      makeParams(lastTimestamp),
      (_request, response) => {
        response.writeHead(200, { 'Content-Length': '1000' })
        response.write('{"data":[', () => response.socket?.destroy())
      }
    )

    expect(timeouts[0]).to.be.greaterThan(0)
    expect(result.settings.lastTimestamp).to.equal(lastTimestamp)
    expect(result.transactions).to.have.length(0)
    expect(result.error).to.include('Response timeout')
  })

  it('reports a server that never responds', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const { result, timeouts } = await queryLoopback(
      makeParams(lastTimestamp),
      () => undefined
    )

    expect(timeouts[0]).to.be.greaterThan(0)
    expect(result.settings.lastTimestamp).to.equal(lastTimestamp)
    expect(result.transactions).to.have.length(0)
    expect(result.error).to.include('network timeout')
  })

  it('quarantines a malformed payment and keeps the rest', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const io = makeIo(() =>
      makePage([
        makePayment({ fiat_total: { currency: 'GBP' } }),
        makePayment({ payment_id: 'p2', references: {} })
      ])
    )
    const params = makeParams(lastTimestamp)
    const result = await querySimplex(params, io)

    expect(result.transactions.map(tx => tx.orderId)).to.eql(['p2'])
    expect(result.settings.lastTimestamp).to.be.greaterThan(lastTimestamp)
    expect(result.error).to.include('1 payment(s) skipped')
    expect(result.error).to.include('3fa85224-5717-4562-b3fc-2c963f66afa6')
    expect(result.error).to.include('.fiat_total.amount')
    expect(result.error).to.not.include('c8358813')
  })

  it('holds progress when no payment can be processed', async () => {
    const lastTimestamp = nowSeconds() - 60 * DAY
    const io = makeIo(() =>
      makePage([makePayment({ fiat_total: { currency: 'GBP' } })])
    )
    const result = await querySimplex(makeParams(lastTimestamp), io)

    expect(result.transactions).to.have.length(0)
    expect(result.settings.lastTimestamp).to.equal(lastTimestamp)
    expect(result.error).to.include('progress is held')
    expect(result.error).to.include('1 payment(s) skipped')

    const { settings } = result
    const second = await querySimplex({ ...makeParams(0), settings }, io)
    expect(second.error).to.include('Same error since')
    expect(second.error).to.include('progress is held')
    expect(second.settings).to.deep.equal(settings)
  })

  it('repeats an error in short until it changes', async () => {
    const statuses = [403, 403, 401, 200, 401]
    const io = makeIo(requestIndex =>
      statuses[requestIndex] === 200
        ? makePage([makePayment()])
        : new Response('x'.repeat(200), { status: statuses[requestIndex] })
    )
    const errors: Array<string | undefined> = []
    let params: PluginParams = makeParams(nowSeconds() - DAY)
    for (let i = 0; i < statuses.length; i++) {
      const { error, settings } = await querySimplex(params, io)
      errors.push(error)
      params = { ...params, settings }
    }

    expect(errors[0]).to.include('403')
    expect(errors[0]).to.not.include('Same error')
    expect(errors[1]).to.include('Same error since')
    expect(errors[1]?.length).to.be.below(errors[0]?.length ?? 0)
    expect(errors[2]).to.include('401')
    expect(errors[2]).to.not.include('Same error')
    expect(errors[3]).to.equal(undefined)
    expect(errors[4]).to.not.include('Same error')
  })

  // Each request takes 100 seconds, so a run reads 2 pages before its limit
  const makeSlowIo = (
    respond: (requestIndex: number, request: Request) => Response
  ): ReturnType<typeof makeIo> => {
    let elapsed = 0
    const fake = makeIo(respond)
    return {
      ...fake,
      now: () => Date.now() + elapsed,
      fetch: async (url, init) => {
        elapsed += 100 * 1000
        return await fake.fetch(url, init)
      }
    }
  }

  it('finishes a window longer than the run limit over several runs', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const io = makeSlowIo(requestIndex =>
      makePage(
        [
          makePayment({ payment_id: `p${requestIndex}`, references: {} }),
          { payment_id: `bad${requestIndex}` }
        ],
        requestIndex < 4 ? `cursor${requestIndex}` : undefined
      )
    )
    const first = await querySimplex(makeParams(lastTimestamp), io)
    expect(first.error).to.include('time limit')
    expect(first.settings.lastTimestamp).to.equal(lastTimestamp)

    let params: PluginParams = makeParams(0)
    params = { ...params, settings: first.settings }
    const second = await querySimplex(params, io)
    expect(second.settings.lastTimestamp).to.equal(lastTimestamp)

    params = { ...params, settings: second.settings }
    const third = await querySimplex(params, io)
    expect(third.error).to.not.include('time limit')
    expect(third.settings.lastTimestamp).to.be.above(lastTimestamp)
    expect(third.settings.resume).to.equal(undefined)
    // The first run's problems stay known, though this run did not see them:
    expect(Object.values(third.settings.reported)[0]).to.include('bad0')

    expect(
      io.requests.map(({ url }) => url.searchParams.get('cursor'))
    ).to.eql([null, 'cursor0', 'cursor1', 'cursor2', 'cursor3'])
    const ends = io.requests.map(({ url }) => url.searchParams.get('end_at'))
    expect(new Set(ends).size).to.equal(1)
  })

  it('starts the window over after a rewind or a refused cursor', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const io = makeSlowIo((requestIndex, { url }) =>
      requestIndex === 2 && url.searchParams.has('cursor')
        ? new Response('bad cursor', { status: 400 })
        : makePage(
            [makePayment({ payment_id: `p${requestIndex}` })],
            requestIndex < 2 ? `cursor${requestIndex}` : undefined
          )
    )
    const { settings } = await querySimplex(makeParams(lastTimestamp), io)
    expect(settings.resume).to.not.equal(undefined)

    const refused = await querySimplex({ ...makeParams(0), settings }, io)
    expect(refused.error).to.include('400')
    expect(refused.settings.resume).to.equal(undefined)
    expect(refused.settings.lastTimestamp).to.equal(lastTimestamp)

    const rewound = { ...settings, lastTimestamp: lastTimestamp - DAY }
    await querySimplex({ ...makeParams(0), settings: rewound }, io)
    expect(io.requests[3].url.searchParams.has('cursor')).to.equal(false)
  })

  it('goes on from the same page after an outage', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const io = makeIo(requestIndex => {
      if (requestIndex === 0) return makePage([makePayment()], 'next')
      return requestIndex < 6
        ? new Response('down', { status: 503 })
        : makePage([makePayment({ payment_id: 'p2' })])
    })
    const down = await querySimplex(makeParams(lastTimestamp), io)
    expect(down.error).to.include('503 - down (attempt 5)')
    expect(down.settings.resume?.cursor).to.equal('next')
    expect(down.settings.lastTimestamp).to.equal(lastTimestamp)

    const { settings } = down
    const up = await querySimplex({ ...makeParams(0), settings }, io)
    expect(io.requests[6].url.searchParams.get('cursor')).to.equal('next')
    expect(up.error).to.equal(undefined)
    expect(up.settings.lastTimestamp).to.be.above(lastTimestamp)
  })

  it('holds progress when a long catch-up finds nothing at all', async () => {
    const lastTimestamp = nowSeconds() - 90 * DAY
    const io = makeIo(() => makePage([]))
    const result = await querySimplex(makeParams(lastTimestamp), io)

    expect(result.settings.lastTimestamp).to.equal(lastTimestamp)
    expect(result.error).to.include('No payments since')
  })

  it('names the last failure when the run limit cuts retries short', async () => {
    const failures = [
      async () => new Response('down', { status: 503 }),
      async () => {
        throw new FetchError('socket hang up', 'system')
      }
    ]
    const errors: Array<string | undefined> = []
    for (const fetch of failures) {
      let time = Date.now()
      const io: SimplexIo = {
        fetch,
        now: () => time,
        snooze: async () => {
          time += 4 * 60 * 1000
        }
      }
      errors.push((await querySimplex(makeParams(nowSeconds()), io)).error)
    }

    expect(errors[0]).to.include('time limit, last failure: 503')
    expect(errors[1]).to.include('socket hang up')
  })

  it('completes when the last page repeats earlier payments', async () => {
    const io = makeIo(requestIndex =>
      makePage([makePayment()], requestIndex === 0 ? 'next' : undefined)
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)

    expect(io.requests).to.have.length(2)
    expect(result.error).to.equal(undefined)
  })

  it('quarantines a payment with a blank currency', async () => {
    const totals = [
      { fiat_total: { amount: 1, amount_usd: 1, currency: ' ' } },
      { crypto_total: { amount: 1, currency: '' } }
    ]
    for (const total of totals) {
      const io = makeIo(() => makePage([makePayment(total)]))
      const result = await querySimplex(makeParams(nowSeconds() - DAY), io)
      expect(result.transactions).to.have.length(0)
      expect(result.error).to.include('.currency')
    }
  })

  it('treats blank optional fields as missing', async () => {
    const io = makeIo(() =>
      makePage([
        makePayment({ blockchain_txn_id: '', payment_method: '', country: '' })
      ])
    )
    const params = makeParams(nowSeconds() - DAY)
    const result = await querySimplex(params, io)
    const [tx] = result.transactions

    expect(tx.payoutTxid).to.equal(undefined)
    expect(tx.paymentType).to.equal(null)
    expect(tx.countryCode).to.equal(null)
    expect(result.error).to.equal(undefined)
  })

  it('holds progress when the page itself is malformed', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const io = makeIo(
      () => new Response(JSON.stringify({ rows: [] }), { status: 200 })
    )
    const result = await querySimplex(makeParams(lastTimestamp), io)

    expect(result.settings.lastTimestamp).to.equal(lastTimestamp)
    expect(result.error).to.include('data')
  })

  it('maps a refund', async () => {
    const io = makeIo(() =>
      makePage([makePayment({ payment_status: 'refunded' })])
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)
    expect(result.transactions.map(tx => tx.status)).to.eql(['refunded'])
  })

  it('keeps an approved order when a newer payment is declined', async () => {
    const io = makeIo(() =>
      makePage([
        { payment_id: 'p2', payment_status: 'declined' },
        makePayment({ payment_id: 'p1' })
      ])
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)

    expect(result.transactions.map(tx => tx.status)).to.eql(['complete'])
    expect(result.error).to.equal(
      '1 payment(s) not stored, unknown payment_status declined: p2'
    )
  })

  it('groups payments that fail the same way with different values', async () => {
    const io = makeIo(() =>
      makePage([
        makePayment(),
        makePayment({ payment_id: 'p1', created_at: 1728908659 }),
        makePayment({ payment_id: 'p2', created_at: 1728908660 })
      ])
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)
    expect(result.error).to.include('2 payment(s) skipped')
    expect(result.error).to.include('.created_at): p1, p2')
  })

  it('fails on a full page that has no paging object', async () => {
    const rows = Array.from({ length: 100 }, (_, i) =>
      makePayment({ payment_id: `p${i}` })
    )
    const io = makeIo(() => new Response(JSON.stringify({ data: rows })))
    const lastTimestamp = nowSeconds() - DAY
    const result = await querySimplex(makeParams(lastTimestamp), io)
    expect(result.error).to.include('full page without paging')
    expect(result.settings.lastTimestamp).to.equal(lastTimestamp)
  })

  it('quarantines a payment with no status', async () => {
    const io = makeIo(() =>
      makePage([
        makePayment({ payment_id: 'p1' }),
        makePayment({ payment_id: 'p2', payment_status: undefined })
      ])
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)

    expect(result.transactions).to.have.length(1)
    expect(result.error).to.include('1 payment(s) skipped')
  })

  it('reports each problem payment once, naming at most 10', async () => {
    const bad = Array.from({ length: 11 }, (_, i) => ({ payment_id: `p${i}` }))
    const pages = [bad, bad, [...bad, { payment_id: 'new' }]]
    const io = makeIo(requestIndex =>
      makePage([makePayment(), ...pages[requestIndex]])
    )
    const errors: Array<string | undefined> = []
    let params: PluginParams = makeParams(nowSeconds() - DAY)
    for (let i = 0; i < pages.length; i++) {
      const { error, settings } = await querySimplex(params, io)
      errors.push(error)
      params = { ...params, settings }
    }

    expect(errors[0]).to.include('11 payment(s) skipped')
    expect(errors[0]).to.include('p8, p9, ...')
    expect(errors[1]).to.equal(undefined)
    expect(errors[2]).to.include('1 payment(s) skipped')
    expect(errors[2]).to.include(': new')
  })

  it('forgets a reported problem only once a full run is without it', async () => {
    const bad = { payment_id: 'bad' }
    const io = makeIo(requestIndex => {
      if (requestIndex === 1) return new Response('no', { status: 403 })
      return makePage(
        requestIndex === 3 ? [makePayment()] : [makePayment(), bad]
      )
    })
    const errors: Array<string | undefined> = []
    let params: PluginParams = makeParams(nowSeconds() - DAY)
    for (let i = 0; i < 5; i++) {
      const { error, settings } = await querySimplex(params, io)
      errors.push(error)
      params = { ...params, settings }
    }

    expect(errors[0]).to.include(': bad')
    expect(errors[1]).to.include('403')
    expect(errors[1]).to.not.include(': bad')
    expect(errors[2]).to.equal(undefined)
    expect(errors[3]).to.equal(undefined)
    expect(errors[4]).to.include(': bad')
  })

  it('reports every payment that has no id', async () => {
    const dated = (created: string): object => ({ created_at: created })
    const pages = [
      [dated('2026-01-01T00:00:00Z')],
      [dated('2026-01-01T00:00:00Z'), dated('2026-01-02T00:00:00Z')],
      [{}],
      [{}]
    ]
    const io = makeIo(requestIndex =>
      makePage([makePayment(), ...pages[requestIndex]])
    )
    const errors: Array<string | undefined> = []
    let params: PluginParams = makeParams(nowSeconds() - DAY)
    for (let i = 0; i < pages.length; i++) {
      const { error, settings } = await querySimplex(params, io)
      errors.push(error)
      params = { ...params, settings }
    }

    expect(errors[0]).to.include('created 2026-01-01')
    expect(errors[1]).to.not.include('created 2026-01-01')
    expect(errors[1]).to.include('created 2026-01-02')
    expect(errors[2]).to.include('no payment_id')
    expect(errors[3]).to.include('no payment_id')
  })

  /** Splits payments the way the query engine does before it stores them. */
  const pickPayments = (
    payments: StandardTx[]
  ): { kept: StandardTx[]; lost: StandardTx[] } => {
    const { transactions, replaced } = keepNewestPerOrder(payments)
    const { getPaymentId } = simplex
    const lost = findLostPayments(replaced, transactions, getPaymentId)
    return { kept: transactions, lost }
  }

  it('stores a payment that two windows return once', async () => {
    const io = makeIo(() => makePage([makePayment()]))
    const result = await querySimplex(makeParams(nowSeconds() - 30 * DAY), io)

    expect(io.requests).to.have.length(2)
    expect(result.error).to.equal(undefined)
    const { kept, lost } = pickPayments(result.transactions)
    expect(kept).to.have.length(1)
    expect(lost).to.eql([])
  })

  it('keeps the newest payment of an order across windows', async () => {
    const io = makeIo(requestIndex =>
      makePage([
        requestIndex === 0
          ? makePayment({ references: { order_id: 'ABC' } })
          : makePayment({
              payment_id: 'p2',
              payment_status: 'refunded',
              created_at: '2024-10-15T12:24:19.719Z',
              references: { order_id: 'abc' }
            })
      ])
    )
    const params = makeParams(nowSeconds() - 30 * DAY)
    const result = await querySimplex(params, io)

    expect(io.requests).to.have.length(2)
    expect(result.error).to.equal(undefined)
    const { kept, lost } = pickPayments(result.transactions)
    expect(kept.map(tx => tx.status)).to.eql(['refunded'])
    expect(lost.map(tx => simplex.getPaymentId?.(tx.rawTx))).to.eql([
      '3fa85224-5717-4562-b3fc-2c963f66afa6'
    ])
  })

  it('falls back to payment_id when there is no order id', async () => {
    const io = makeIo(() =>
      makePage([
        makePayment({ payment_id: 'p1', references: undefined }),
        makePayment({ payment_id: 'p2', references: {} }),
        makePayment({ payment_id: 'p3', references: { order_id: null } }),
        makePayment({ payment_id: 'p4', references: { order_id: '' } }),
        makePayment({ payment_id: 'p5', references: { order_id: '  ' } }),
        makePayment({ payment_id: 'p6', references: { order_id: 'order6' } })
      ])
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)

    expect(result.transactions.map(tx => tx.orderId)).to.eql([
      'p1',
      'p2',
      'p3',
      'p4',
      'p5',
      'order6'
    ])
    expect(result.error).to.equal(undefined)
  })

  it('quarantines a payment with no usable id', async () => {
    const lastTimestamp = nowSeconds() - DAY
    const io = makeIo(() =>
      makePage([
        makePayment({ payment_id: '', references: { order_id: '' } }),
        makePayment({ payment_id: 'p2', references: {} })
      ])
    )
    const params = makeParams(lastTimestamp)
    const result = await querySimplex(params, io)

    expect(result.transactions.map(tx => tx.orderId)).to.eql(['p2'])
    expect(result.settings.lastTimestamp).to.be.greaterThan(lastTimestamp)
    expect(result.error).to.include('1 payment(s) skipped')
    expect(result.error).to.include('blank id')
    expect(result.error).to.include('no payment_id')
  })

  it('accepts amounts as strings and rejects non-numeric ones', async () => {
    const io = makeIo(() =>
      makePage([
        makePayment({
          fiat_total: {
            amount: '100.0000',
            amount_usd: '75.5',
            currency: 'USD'
          }
        })
      ])
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)
    expect(result.transactions[0].depositAmount).to.equal(100)
    expect(result.transactions[0].usdValue).to.equal(75.5)

    for (const amount of ['not a number', '1,234.50', '12abc', '', ' ']) {
      const badIo = makeIo(() =>
        makePage([makePayment({ crypto_total: { amount, currency: 'BTC' } })])
      )
      const badResult = await querySimplex(
        makeParams(nowSeconds() - DAY),
        badIo
      )
      expect(badResult.transactions).to.have.length(0)
      expect(badResult.error).to.include('.crypto_total.amount')
    }
  })

  it('maps payment methods however they are spelled', async () => {
    const methods = {
      credit_card: 'credit',
      'Apple Pay': 'applepay',
      google_pay: 'googlepay'
    }
    for (const [method, paymentType] of Object.entries(methods)) {
      const tx = processSimplexTx(makePayment({ payment_method: method }))
      expect(tx.paymentType).to.equal(paymentType)
    }
  })

  it('keeps a payment with an unknown method and reports it', async () => {
    const io = makeIo(() =>
      makePage([makePayment({ payment_method: 'carrier_pigeon' })])
    )
    const params = makeParams(nowSeconds() - DAY)
    const result = await querySimplex(params, io)

    expect(result.transactions[0].paymentType).to.equal(null)
    expect(result.error).to.include('carrier_pigeon')
  })

  it('tolerates a null txid and a missing country', async () => {
    const io = makeIo(() =>
      makePage([makePayment({ blockchain_txn_id: null, country: undefined })])
    )
    const result = await querySimplex(makeParams(nowSeconds() - DAY), io)

    expect(result.transactions[0].payoutTxid).to.equal(undefined)
    expect(result.transactions[0].countryCode).to.equal(null)
  })
})

// An approved order as the retired Simplex transactions API returned it, trimmed
// to the fields ingestion reads. Stored documents keep this shape.
const makeOrder = (cryptoCurrency: string): unknown => ({
  amount_usd: '250.00',
  amount_crypto: '249.1',
  fiat_total_amount: '250.00',
  created_at: 1762300800,
  order_id: 'e75aa09c-0000-4000-8000-000000000000',
  country: 'US',
  crypto_currency: cryptoCurrency,
  currency: 'USD',
  status_name: 'approved'
})

const payoutOf = (
  cryptoCurrency: string
): {
  chain: string | undefined
  evm: number | undefined
  token: string | null | undefined
  warnings: string[]
} => {
  const warnings: string[] = []
  const tx = processSimplexTx(makeOrder(cryptoCurrency), cause =>
    warnings.push(cause)
  )
  return {
    chain: tx.payoutChainPluginId,
    evm: tx.payoutEvmChainId,
    token: tx.payoutTokenId,
    warnings
  }
}

describe('processSimplexTx', () => {
  it('maps the payout chain and token of a current payment', () => {
    const warnings: string[] = []
    const tx = processSimplexTx(
      makePayment({ crypto_total: { amount: 10, currency: 'USDT-POL' } }),
      cause => warnings.push(cause)
    )
    expect(tx.payoutChainPluginId).to.equal('polygon')
    expect(tx.payoutEvmChainId).to.equal(137)
    expect(tx.payoutTokenId).to.equal(
      'c2132d05d31c914a87c6611c10748aeb04b58e8f'
    )
    expect(warnings).to.have.length(0)
  })

  it('warns about an unmapped code on a current payment', () => {
    const warnings: string[] = []
    const tx = processSimplexTx(
      makePayment({ crypto_total: { amount: 10, currency: 'XMR' } }),
      cause => warnings.push(cause)
    )
    expect(tx.payoutCurrency).to.equal('XMR')
    expect(tx.payoutChainPluginId).to.equal(undefined)
    expect(warnings).to.have.length(1)
    expect(warnings[0]).to.include('XMR')
  })

  it('maps a suffixed token code to its chain and token', () => {
    expect(payoutOf('USDT-TRC20')).to.deep.equal({
      chain: 'tron',
      evm: undefined,
      token: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      warnings: []
    })
    expect(payoutOf('USDT-POL')).to.deep.equal({
      chain: 'polygon',
      evm: 137,
      token: 'c2132d05d31c914a87c6611c10748aeb04b58e8f',
      warnings: []
    })
  })

  it('maps a bare token code to its Ethereum token', () => {
    expect(payoutOf('USDT')).to.deep.equal({
      chain: 'ethereum',
      evm: 1,
      token: 'dac17f958d2ee523a2206206994597c13d831ec7',
      warnings: []
    })
  })

  it('maps native codes to a null tokenId', () => {
    expect(payoutOf('BTC')).to.deep.equal({
      chain: 'bitcoin',
      evm: undefined,
      token: null,
      warnings: []
    })
    expect(payoutOf('ETH-OPTIMISM')).to.deep.equal({
      chain: 'optimism',
      evm: 10,
      token: null,
      warnings: []
    })
  })

  it('maps BNB to BNB Smart Chain, not the retired Beacon Chain', () => {
    expect(payoutOf('BNB')).to.deep.equal({
      chain: 'binancesmartchain',
      evm: 56,
      token: null,
      warnings: []
    })
  })

  it('matches codes without regard to case', () => {
    expect(payoutOf('usdc-sol').chain).to.equal('solana')
  })

  it('stores the chain of a token that has no Edge builtin', () => {
    expect(payoutOf('USDT-TON')).to.deep.equal({
      chain: 'ton',
      evm: undefined,
      token: undefined,
      warnings: []
    })
  })

  it('reads a blank amount of a retired row as 0', () => {
    const order = { ...(makeOrder('BTC') as object), amount_usd: '' }
    expect(processSimplexTx(order).usdValue).to.equal(0)
  })

  it('warns about a code missing from the table and keeps the order', () => {
    const warnings: string[] = []
    const tx = processSimplexTx(makeOrder('XMR'), cause => warnings.push(cause))

    expect(tx.orderId).to.equal('e75aa09c-0000-4000-8000-000000000000')
    expect(tx.payoutCurrency).to.equal('XMR')
    expect(tx.payoutChainPluginId).to.equal(undefined)
    expect(tx.payoutTokenId).to.equal(undefined)
    expect(tx.usdValue).to.equal(250)
    expect(warnings).to.have.length(1)
    expect(warnings[0]).to.include('XMR')
  })
})
