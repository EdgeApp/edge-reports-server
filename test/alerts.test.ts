import { expect } from 'chai'
import { describe, it } from 'mocha'
import fetch, { Response } from 'node-fetch'

import {
  AlertSettings,
  LOOP_KEY,
  makeIngestionMonitor,
  postSlackAlert,
  redactError
} from '../src/alerts'
import { asConfig } from '../src/config'

const MINUTE = 1000 * 60
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const settings: AlertSettings = {
  errorCount: 3,
  minWeeklyTxs: 35,
  stuckMinutes: 180,
  mutedPartners: [],
  repeatHours: 6
}

/** A monitor on a clock the test moves by hand. */
const makeClockedMonitor = (
  overrides: Partial<AlertSettings> = {}
): {
  monitor: ReturnType<typeof makeIngestionMonitor>
  advance: (ms: number) => void
} => {
  let time = Date.parse('2026-12-01T00:00:00Z')
  const monitor = makeIngestionMonitor({
    ...settings,
    ...overrides,
    now: () => time
  })
  return {
    monitor,
    advance: ms => {
      time += ms
    }
  }
}

const KEY = 'edge_moonpay'

const fail = (
  monitor: ReturnType<typeof makeIngestionMonitor>,
  error = 'Error: 503',
  key = KEY
): void => {
  monitor.onStart(key)
  monitor.onQueryResult(key, { error, skipped: false })
}

const succeed = (
  monitor: ReturnType<typeof makeIngestionMonitor>,
  key = KEY
): void => {
  monitor.onStart(key)
  monitor.onQueryResult(key, { skipped: false })
}

describe('makeIngestionMonitor errors', () => {
  it('alerts on the third failure in a row and not before', () => {
    const { monitor } = makeClockedMonitor()
    fail(monitor)
    fail(monitor)
    expect(monitor.drain()).to.deep.equal([])

    fail(monitor)
    const lines = monitor.drain()
    expect(lines).to.have.length(1)
    expect(lines[0]).to.include('edge_moonpay failed 3 runs in a row')
    expect(lines[0]).to.include('Error: 503')
  })

  it('does not count a failure followed by a success', () => {
    const { monitor } = makeClockedMonitor()
    fail(monitor)
    fail(monitor)
    succeed(monitor)
    fail(monitor)
    fail(monitor)
    expect(monitor.drain()).to.deep.equal([])
  })

  it('repeats a failure alert only after the repeat window', () => {
    const { monitor, advance } = makeClockedMonitor()
    for (let i = 0; i < 3; i++) fail(monitor)
    expect(monitor.drain()).to.have.length(1)

    advance(5 * HOUR)
    fail(monitor)
    expect(monitor.drain()).to.deep.equal([])

    advance(HOUR)
    fail(monitor)
    expect(monitor.drain()[0]).to.include('failed 5 runs in a row')
  })

  it('posts a recovery only after a failure alert', () => {
    const { monitor } = makeClockedMonitor()
    fail(monitor)
    succeed(monitor)
    expect(monitor.drain()).to.deep.equal([])

    for (let i = 0; i < 3; i++) fail(monitor)
    monitor.drain()
    succeed(monitor)
    expect(monitor.drain()).to.deep.equal([
      'edge_moonpay recovered after 3 failed runs'
    ])
    succeed(monitor)
    expect(monitor.drain()).to.deep.equal([])
  })

  it('leaves a skipped run out of the count', () => {
    const { monitor } = makeClockedMonitor()
    fail(monitor)
    fail(monitor)
    monitor.onQueryResult(KEY, { skipped: true })
    expect(monitor.drain()).to.deep.equal([])
    fail(monitor)
    expect(monitor.drain()).to.have.length(1)
  })

  it('never alerts for a muted partner', () => {
    const { monitor } = makeClockedMonitor({ mutedPartners: [KEY] })
    for (let i = 0; i < 5; i++) fail(monitor)
    expect(monitor.drain()).to.deep.equal([])
  })

  it('counts loop failures under the loop key', () => {
    const { monitor } = makeClockedMonitor()
    for (let i = 0; i < 3; i++) {
      fail(monitor, 'Error: connect ECONNREFUSED', LOOP_KEY)
    }
    expect(monitor.drain()[0]).to.include('loop failed 3 runs in a row')
  })

  it('redacts a URL in the error it posts', () => {
    const { monitor } = makeClockedMonitor()
    const error =
      'FetchError: request to https://api.example.com/v1/orders?apiKey=secret123 failed, reason: socket hang up'
    for (let i = 0; i < 3; i++) fail(monitor, error)
    const [line] = monitor.drain()
    expect(line).to.not.include('secret123')
    expect(line).to.include('request to <url> failed')
  })

  it('applies its defaults from a config with no alerts block', () => {
    const { alerts } = asConfig({})
    const monitor = makeIngestionMonitor(alerts)
    for (let i = 0; i < 2; i++) fail(monitor)
    expect(monitor.drain()).to.deep.equal([])
    fail(monitor)
    expect(monitor.drain()).to.have.length(1)
  })
})

describe('makeIngestionMonitor volume', () => {
  it('asks for a count once the partner is silent for a day', () => {
    const { monitor, advance } = makeClockedMonitor()
    expect(monitor.takeVolumeCheck(KEY)).to.equal(false)

    advance(DAY)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(true)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(false)
    advance(DAY)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(true)
  })

  it('does not ask for a count while new transactions arrive', () => {
    const { monitor, advance } = makeClockedMonitor()
    advance(DAY)
    monitor.onInserted(KEY, 1)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(false)
  })

  it('counts only new transactions as arriving', () => {
    const { monitor, advance } = makeClockedMonitor()
    advance(DAY)
    monitor.onInserted(KEY, 0)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(true)
  })

  it('alerts for a busy partner that went silent', () => {
    const { monitor, advance } = makeClockedMonitor()
    advance(DAY)
    monitor.onVolume(KEY, 35)
    const lines = monitor.drain()
    expect(lines).to.have.length(1)
    expect(lines[0]).to.include('edge_moonpay stored no new transactions')
  })

  it('stays silent for a partner with a quiet week', () => {
    const { monitor, advance } = makeClockedMonitor()
    advance(DAY)
    monitor.onVolume(KEY, 34)
    expect(monitor.drain()).to.deep.equal([])
  })

  it('stays silent during the first day of the process', () => {
    const { monitor, advance } = makeClockedMonitor()
    advance(DAY - MINUTE)
    monitor.onVolume(KEY, 100)
    expect(monitor.drain()).to.deep.equal([])
  })

  it('stays silent for a muted partner', () => {
    const { monitor, advance } = makeClockedMonitor({ mutedPartners: [KEY] })
    advance(DAY)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(false)
    monitor.onVolume(KEY, 100)
    expect(monitor.drain()).to.deep.equal([])
  })
})

describe('makeIngestionMonitor stuck jobs', () => {
  it('alerts for a job that never finishes, once per repeat window', () => {
    const { monitor, advance } = makeClockedMonitor()
    monitor.onStart(KEY)
    advance(179 * MINUTE)
    monitor.tick()
    expect(monitor.drain()).to.deep.equal([])

    advance(MINUTE)
    monitor.tick()
    expect(monitor.drain()).to.deep.equal([
      'edge_moonpay has been running for 180 minutes'
    ])
    advance(HOUR)
    monitor.tick()
    expect(monitor.drain()).to.deep.equal([])
  })

  it('alerts for a loop that never finishes', () => {
    const { monitor, advance } = makeClockedMonitor()
    monitor.onStart(LOOP_KEY)
    advance(3 * HOUR)
    monitor.tick()
    expect(monitor.drain()).to.deep.equal([
      'loop has been running for 180 minutes'
    ])
  })

  it('forgets a job once it finishes', () => {
    const { monitor, advance } = makeClockedMonitor()
    monitor.onStart(KEY)
    advance(HOUR)
    monitor.onQueryResult(KEY, { skipped: false })
    advance(3 * HOUR)
    monitor.tick()
    expect(monitor.drain()).to.deep.equal([])
  })

  it('hands out queued lines once', () => {
    const { monitor } = makeClockedMonitor()
    for (let i = 0; i < 3; i++) fail(monitor)
    expect(monitor.drain()).to.have.length(1)
    expect(monitor.drain()).to.deep.equal([])
  })
})

describe('redactError', () => {
  it('strips URLs with keys in their userinfo, path or query', () => {
    const text = redactError(
      'request to https://user:pass@x.io/a failed; http://y.io/key/abc?k=1 too'
    )
    expect(text).to.equal('request to <url> failed; <url> too')
  })

  it('caps a long error', () => {
    expect(redactError('x'.repeat(1000))).to.have.length(303)
  })
})

describe('postSlackAlert', () => {
  const makeFetch = (
    respond: () => Promise<Response>
  ): { fetch: typeof fetch; bodies: string[] } => {
    const bodies: string[] = []
    const fakeFetch = async (
      url: unknown,
      init?: { body?: unknown }
    ): Promise<Response> => {
      bodies.push(String(init?.body))
      return await respond()
    }
    return { fetch: (fakeFetch as unknown) as typeof fetch, bodies }
  }

  it('posts every line in one message', async () => {
    const io = makeFetch(async () => new Response('ok'))
    await postSlackAlert('https://hooks.slack.test/x', ['a', 'b'], io)
    expect(io.bodies).to.have.length(1)
    expect(JSON.parse(io.bodies[0]).text).to.include('a\nb')
  })

  it('posts nothing without a webhook or without lines', async () => {
    const io = makeFetch(async () => new Response('ok'))
    await postSlackAlert(undefined, ['a'], io)
    await postSlackAlert('https://hooks.slack.test/x', [], io)
    expect(io.bodies).to.deep.equal([])
  })

  it('swallows a failed post', async () => {
    const io = makeFetch(async () => {
      throw new Error('network down')
    })
    await postSlackAlert('https://hooks.slack.test/x', ['a'], io)
    const rejected = makeFetch(async () => new Response('no', { status: 500 }))
    await postSlackAlert('https://hooks.slack.test/x', ['a'], rejected)
  })
})
