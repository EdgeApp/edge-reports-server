import { expect } from 'chai'
import { describe, it } from 'mocha'

import { makeShutdown } from '../src/shutdown'

describe('makeShutdown', () => {
  it('exits only after the stop finishes', async () => {
    const events: string[] = []
    await new Promise<void>(resolve => {
      const stop = async (): Promise<void> => {
        await new Promise(resolve => setImmediate(resolve))
        events.push('stopped')
      }
      makeShutdown(stop, code => {
        events.push(`exit ${code}`)
        resolve()
      })()
    })
    expect(events).to.deep.equal(['stopped', 'exit 0'])
  })

  it('exits when the stop fails', async () => {
    const { error: realError } = console
    const logged: string[] = []
    console.error = (...args: unknown[]) => {
      logged.push(args.join(' '))
    }
    try {
      const code = await new Promise<number>(resolve => {
        const stop = async (): Promise<void> => {
          throw new Error('Slack is down')
        }
        makeShutdown(stop, resolve)()
      })
      expect(code).to.equal(0)
    } finally {
      console.error = realError
    }
    expect(logged.join()).to.include('Slack is down')
  })
})
