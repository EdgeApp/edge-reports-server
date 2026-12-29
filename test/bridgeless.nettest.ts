// Service: the Bridgeless Cosmos LCD and Tendermint RPC nodes. Needs no env
// vars. Pins that the bridge module answers for a deposit it has no record of
// with "transaction not found", which is how queryBridgeless tells an order
// still waiting for validators from an endpoint that is failing.

import { expect } from 'chai'
import { describe, it } from 'mocha'

import { bridgeless } from '../src/partners/bridgeless'

describe('Bridgeless bridge records', () => {
  it('keeps an order with no record without failing the run', async () => {
    const txHash = `0x${'0'.repeat(63)}1`
    const pendingOrders = {
      [`2/${txHash}/0`]: {
        chainId: '2',
        txHash,
        txIndex: '0',
        isoDate: new Date().toISOString()
      }
    }
    const errors: string[] = []
    const log = Object.assign(() => undefined, {
      warn: () => undefined,
      error: (message: string) => {
        errors.push(message)
      }
    })
    const result = await bridgeless.queryFunc({
      apiKeys: {},
      // Past the chain tip, so there is nothing to scan
      settings: { latestHeight: Number.MAX_SAFE_INTEGER, pendingOrders },
      log
    })
    expect(result.error).equals(undefined)
    expect(result.settings.pendingOrders).deep.equals(pendingOrders)
    expect(errors).to.have.length(1)
    expect(errors[0]).contains('Bridgeless error 404')
  })
})
