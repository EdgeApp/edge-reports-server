import { expect } from 'chai'
import http from 'http'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'
import fetch, { Response } from 'node-fetch'

import {
  AlertSettings,
  LOOP_KEY,
  makeAlertSender,
  makeIngestionMonitor,
  postSlackAlert,
  startIngestionAlerts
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

/** A fake Slack that records each posted body. */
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

  it('does not repeat an alert early for a partner that flaps', () => {
    const { monitor, advance } = makeClockedMonitor()
    for (let i = 0; i < 3; i++) fail(monitor)
    succeed(monitor)
    expect(monitor.drain()).to.have.length(2)

    // It breaks again within the window: no alert, and no recovery for it
    for (let i = 0; i < 3; i++) fail(monitor)
    succeed(monitor)
    expect(monitor.drain()).to.deep.equal([])

    advance(6 * HOUR)
    for (let i = 0; i < 3; i++) fail(monitor)
    expect(monitor.drain()).to.have.length(1)
  })

  it('returns a line to log only when the health changes', () => {
    const { monitor } = makeClockedMonitor()
    const run = (error?: string): string | undefined =>
      monitor.onQueryResult(KEY, { error, skipped: false })

    expect(run()).to.equal(undefined)
    expect(run('Error: 503')).to.equal('edge_moonpay failed: Error: 503')
    expect(run('Error: 503')).to.equal(undefined)
    expect(run('Error: 401')).to.equal('edge_moonpay failed: Error: 401')
    expect(run('Error: 503')).to.equal('edge_moonpay failed: Error: 503')
    // The recovery alert is logged when it is sent
    expect(run()).to.equal(undefined)
    expect(run('Error: 503')).to.equal('edge_moonpay failed: Error: 503')
    expect(run()).to.equal('edge_moonpay recovered after 1 failed runs')
  })

  it('leaves a skipped run out of the count', () => {
    const { monitor } = makeClockedMonitor()
    fail(monitor)
    fail(monitor)
    expect(monitor.onQueryResult(KEY, { skipped: true })).to.equal(undefined)
    expect(monitor.drain()).to.deep.equal([])
    // Neither a failure nor a success, so this is the third in a row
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
    expect(line).to.include('request to <url api.example.com> failed')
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
    expect(monitor.takeVolumeCheck(KEY)).to.equal(undefined)

    advance(DAY)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(35)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(undefined)
    advance(DAY)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(35)
  })

  it('does not ask for a count while new transactions arrive', () => {
    const { monitor, advance } = makeClockedMonitor()
    advance(DAY)
    monitor.onInserted(KEY, 1)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(undefined)
  })

  it('counts only new transactions as arriving', () => {
    const { monitor, advance } = makeClockedMonitor()
    advance(DAY)
    monitor.onInserted(KEY, 0)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(35)
  })

  it('asks again a day after the last new transaction', () => {
    const { monitor, advance } = makeClockedMonitor()
    advance(DAY)
    monitor.onInserted(KEY, 1)
    advance(DAY - MINUTE)
    monitor.onVolume(KEY, 35)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(undefined)
    expect(monitor.drain()).to.deep.equal([])

    advance(MINUTE)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(35)
    monitor.onVolume(KEY, 35)
    expect(monitor.drain()).to.have.length(1)
  })

  it('asks again an hour after a failed count', () => {
    const { monitor, advance } = makeClockedMonitor()
    advance(DAY)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(35)
    monitor.onVolumeError(KEY, 'Error: 500')
    expect(monitor.takeVolumeCheck(KEY)).to.equal(undefined)
    advance(HOUR)
    expect(monitor.takeVolumeCheck(KEY)).to.equal(35)
  })

  it('returns a failed count to log once, and its recovery', () => {
    const { monitor } = makeClockedMonitor()
    expect(monitor.onVolumeError(KEY, 'Error: 500')).to.equal(
      'edge_moonpay volume check failed: Error: 500'
    )
    expect(monitor.onVolumeError(KEY, 'Error: 500')).to.equal(undefined)
    expect(monitor.onVolume(KEY, 0)).to.equal(
      'edge_moonpay volume check recovered'
    )
    expect(monitor.onVolume(KEY, 0)).to.equal(undefined)
  })

  it('repeats a silence alert only after the repeat window', () => {
    const { monitor, advance } = makeClockedMonitor()
    advance(DAY)
    monitor.onVolume(KEY, 35)
    monitor.drain()
    advance(5 * HOUR)
    monitor.onVolume(KEY, 35)
    expect(monitor.drain()).to.deep.equal([])
    advance(HOUR)
    monitor.onVolume(KEY, 35)
    expect(monitor.drain()).to.have.length(1)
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
    expect(monitor.takeVolumeCheck(KEY)).to.equal(undefined)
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
    advance(5 * HOUR)
    monitor.tick()
    expect(monitor.drain()).to.deep.equal([])
    advance(HOUR)
    monitor.tick()
    expect(monitor.drain()).to.deep.equal([
      'edge_moonpay has been running for 540 minutes'
    ])
  })

  it('alerts again when the next run of the job is stuck too', () => {
    const { monitor, advance } = makeClockedMonitor()
    monitor.onStart(KEY)
    advance(3 * HOUR)
    monitor.tick()
    expect(monitor.drain()).to.have.length(1)

    succeed(monitor)
    monitor.onStart(KEY)
    advance(3 * HOUR)
    monitor.tick()
    expect(monitor.drain()).to.have.length(1)
  })

  it('never alerts for a muted partner', () => {
    const { monitor, advance } = makeClockedMonitor({ mutedPartners: [KEY] })
    monitor.onStart(KEY)
    advance(3 * HOUR)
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

describe('makeAlertSender', () => {
  const WEBHOOK = 'https://hooks.slack.test/services/T0/B0/webhook-secret'
  const { log: realLog } = console
  let logged: string[]

  beforeEach(() => {
    logged = []
    console.log = (...args: unknown[]) => {
      logged.push(args.map(String).join(' '))
    }
  })
  afterEach(() => {
    console.log = realLog
  })

  it('checks for stuck jobs, logs the line and posts it', async () => {
    const { monitor, advance } = makeClockedMonitor()
    const io = makeFetch(async () => new Response('ok'))
    monitor.onStart(KEY)
    advance(3 * HOUR)

    await makeAlertSender(monitor, WEBHOOK, io)()

    expect(io.bodies).to.have.length(1)
    expect(io.bodies[0]).to.include('has been running for 180 minutes')
    expect(logged.join()).to.include('[alert] edge_moonpay has been running')
  })

  it('logs lines but posts nothing without a webhook', async () => {
    const { monitor } = makeClockedMonitor()
    const io = makeFetch(async () => new Response('ok'))
    for (let i = 0; i < 3; i++) fail(monitor)

    await makeAlertSender(monitor, undefined, io)()

    expect(io.bodies).to.deep.equal([])
    expect(logged.join()).to.include('failed 3 runs in a row')
  })

  it('posts nothing without lines', async () => {
    const { monitor } = makeClockedMonitor()
    const io = makeFetch(async () => new Response('ok'))
    await makeAlertSender(monitor, WEBHOOK, io)()
    expect(io.bodies).to.deep.equal([])
  })

  it('sends the lines of a failed post again with the next lines', async () => {
    const { monitor } = makeClockedMonitor()
    let isDown = true
    const io = makeFetch(async () =>
      isDown
        ? new Response('no_active_hooks', { status: 500 })
        : new Response('ok')
    )
    const sendAlerts = makeAlertSender(monitor, WEBHOOK, io)

    for (let i = 0; i < 3; i++) fail(monitor)
    await sendAlerts()
    await sendAlerts()
    isDown = false
    succeed(monitor)
    await sendAlerts()
    await sendAlerts()

    expect(io.bodies).to.have.length(3)
    expect(io.bodies[2]).to.include('failed 3 runs in a row')
    expect(io.bodies[2]).to.include('recovered after 3 failed runs')
    // One outage is one log line
    const failures = logged.filter(line => line.includes('Slack post failed'))
    expect(failures).to.have.length(1)
    expect(failures[0]).to.include('status 500: no_active_hooks')
    const recoveries = logged.filter(line => line.includes('post recovered'))
    expect(recoveries).to.have.length(1)
  })

  it('says how many lines a long outage dropped', async () => {
    const { monitor } = makeClockedMonitor()
    let isDown = true
    const io = makeFetch(
      async () => new Response('', { status: isDown ? 500 : 200 })
    )
    const sendAlerts = makeAlertSender(monitor, WEBHOOK, io)

    for (let partner = 0; partner < 60; partner++) {
      for (let i = 0; i < 3; i++) fail(monitor, 'Error: 503', `edge_${partner}`)
      if (partner === 54) await sendAlerts()
    }
    isDown = false
    await sendAlerts()

    const { text } = JSON.parse(io.bodies[1])
    const lines = text.split('\n')
    // A heading, the marker and the 50 newest lines
    expect(lines).to.have.length(52)
    expect(lines[1]).to.equal('10 earlier alerts dropped')
    expect(lines[2]).to.include('edge_10 failed')

    for (let i = 0; i < 3; i++) fail(monitor, 'Error: 503', 'edge_next')
    await sendAlerts()
    expect(io.bodies[2]).to.not.include('dropped')
  })

  it('keeps the webhook URL out of the log', async () => {
    const { monitor } = makeClockedMonitor()
    const io = makeFetch(async () => {
      throw new Error(`request to ${WEBHOOK} failed, reason: network down`)
    })
    for (let i = 0; i < 3; i++) fail(monitor)

    await makeAlertSender(monitor, WEBHOOK, io)()

    expect(logged.join()).to.include('reason: network down')
    expect(logged.join()).to.not.include('webhook-secret')
  })

  it('does not post the same lines twice while a post is slow', async () => {
    const { monitor } = makeClockedMonitor()
    let finishPost = (): void => undefined
    const io = makeFetch(
      async () =>
        await new Promise(resolve => {
          finishPost = () => resolve(new Response('ok'))
        })
    )
    const sendAlerts = makeAlertSender(monitor, WEBHOOK, io)
    for (let i = 0; i < 3; i++) fail(monitor)

    const first = sendAlerts()
    const second = sendAlerts()
    await new Promise(resolve => setImmediate(resolve))
    finishPost()
    await Promise.all([first, second])

    expect(io.bodies).to.have.length(1)
  })
})

describe('startIngestionAlerts', () => {
  it('sends the queued lines once a minute', async () => {
    const { setInterval: realSetInterval } = global
    const timers: Array<{ callback: () => void; ms: number }> = []
    const fakeSetInterval = (callback: () => void, ms: number): unknown => {
      timers.push({ callback, ms })
      return { unref: () => undefined }
    }
    Object.assign(global, { setInterval: fakeSetInterval })
    let onPost = (): void => undefined
    const posted = new Promise<void>(resolve => {
      onPost = resolve
    })
    const io = makeFetch(async () => {
      onPost()
      return new Response('ok')
    })
    try {
      const { monitor } = startIngestionAlerts(
        { ...settings, slackWebhookUrl: 'https://hooks.slack.test/x' },
        io
      )
      for (let i = 0; i < 3; i++) fail(monitor)
    } finally {
      Object.assign(global, { setInterval: realSetInterval })
    }

    expect(timers.map(timer => timer.ms)).to.deep.equal([MINUTE])
    timers[0].callback()
    await posted
    expect(io.bodies[0]).to.include('failed 3 runs in a row')
  })

  it('sends the queued lines when it stops', async () => {
    const io = makeFetch(async () => new Response('ok'))
    const { monitor, stop } = startIngestionAlerts(
      { ...settings, slackWebhookUrl: 'https://hooks.slack.test/x' },
      io
    )
    for (let i = 0; i < 3; i++) fail(monitor)
    await stop()
    expect(io.bodies).to.have.length(1)
    expect(io.bodies[0]).to.include('failed 3 runs in a row')
  })
})

describe('postSlackAlert', () => {
  it('posts every line in one message', async () => {
    const io = makeFetch(async () => new Response('ok'))
    await postSlackAlert('https://hooks.slack.test/x', ['a', 'b'], io)
    expect(io.bodies).to.have.length(1)
    expect(JSON.parse(io.bodies[0]).text).to.include('a\nb')
  })

  it('escapes the characters Slack reads as markup', async () => {
    const io = makeFetch(async () => new Response('ok'))
    await postSlackAlert('https://hooks.slack.test/x', ['<!channel> a & b'], io)
    expect(JSON.parse(io.bodies[0]).text).to.include(
      '&lt;!channel&gt; a &amp; b'
    )
  })

  it('throws the status and reply of a refused post', async () => {
    const io = makeFetch(async () => new Response('no_text', { status: 400 }))
    const error = await postSlackAlert(
      'https://hooks.slack.test/x',
      ['a'],
      io
    ).catch((e: unknown) => String(e))
    expect(error).to.equal('Error: status 400: no_text')
  })

  it('does not take a redirect to a working page for a delivery', async () => {
    const server = http.createServer((request, response) => {
      if (request.url === '/home') response.end('welcome')
      else response.writeHead(302, { Location: '/home' }).end()
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const { port } = server.address() as AddressInfo
    const error = await postSlackAlert(`http://127.0.0.1:${port}/typo`, ['a'])
      .then(
        () => 'accepted',
        (e: unknown) => String(e)
      )
      .finally(() => server.close())
    expect(error).to.match(/^Error: status 302/)
  })
})
