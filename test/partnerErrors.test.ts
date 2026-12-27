import { expect } from 'chai'
import https from 'https'
import { after, before, describe, it } from 'mocha'

import { bitrefill } from '../src/partners/bitrefill'
import { changehero } from '../src/partners/changehero'
import { changenow } from '../src/partners/changenow'
import { exolix } from '../src/partners/exolix'
import { houdini } from '../src/partners/houdini'
import { kado } from '../src/partners/kado'
import { letsexchange } from '../src/partners/letsexchange'
import { lifi } from '../src/partners/lifi'
import { moonpay } from '../src/partners/moonpay'
import { mptrade } from '../src/partners/mptrade'
import { nexchange } from '../src/partners/nexchange'
import { nymswap } from '../src/partners/nym'
import { paybis } from '../src/partners/paybis'
import { rango } from '../src/partners/rango'
import { revolut } from '../src/partners/revolut'
import { sideshift } from '../src/partners/sideshift'
import { swapter } from '../src/partners/swapter'
import { thorchain } from '../src/partners/thorchain'
import { transak } from '../src/partners/transak'
import { xanpool } from '../src/partners/xanpool'
import { xgram } from '../src/partners/xgram'
import { ScopedLog } from '../src/types'

const log: ScopedLog = Object.assign(() => undefined, {
  warn: () => undefined,
  error: () => undefined
})

const apiKeys = {
  affiliateAddress: 'ej',
  affiliateId: 'edge',
  apiKey: 'key',
  apiSecret: 'secret',
  secret: 'secret',
  signature: 'signature',
  sideshiftAffiliateId: 'edge',
  sideshiftAffiliateSecret: 'secret',
  transak_api_secret: 'key'
}

// The engine only learns of a failure through the returned error, so a partner
// that swallows one looks healthy for as long as its API is down. Changelly's
// SDK opens its own socket, and changelly.test.ts covers its error.
describe('a partner whose API is unreachable', () => {
  const { request } = https
  const { setTimeout: realSetTimeout } = global

  before(() => {
    const refuse = (): never => {
      throw new Error('network down')
    }
    Object.assign(https, { request: refuse })
    // Skips the waits between retries
    const immediately = (callback: () => void): unknown =>
      realSetTimeout(callback, 0)
    Object.assign(global, { setTimeout: immediately })
  })
  after(() => {
    Object.assign(https, { request })
    Object.assign(global, { setTimeout: realSetTimeout })
  })

  for (const plugin of [
    bitrefill,
    changehero,
    changenow,
    exolix,
    houdini,
    kado,
    letsexchange,
    lifi,
    moonpay,
    mptrade,
    nexchange,
    nymswap,
    paybis,
    rango,
    revolut,
    sideshift,
    swapter,
    thorchain,
    transak,
    xanpool,
    xgram
  ]) {
    it(`reports an error from ${plugin.pluginId}`, async function() {
      this.timeout(10000)
      const latestIsoDate = new Date(Date.now() - 1000 * 60 * 60).toISOString()
      // The engine treats a thrown error like a returned one
      const error = await plugin
        .queryFunc({ apiKeys, settings: { latestIsoDate }, log })
        .then(
          result => result.error,
          (e: unknown) => String(e)
        )
      expect(error ?? 'no error').to.include('network down')
    })
  }
})
