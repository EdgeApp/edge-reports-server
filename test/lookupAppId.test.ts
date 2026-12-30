import { expect } from 'chai'
import { readdirSync, readFileSync } from 'fs'
import { createServer, Server } from 'http'
import { afterEach, beforeEach, describe, it } from 'mocha'
import nano from 'nano'
import { AddressInfo } from 'net'
import { join } from 'path'

import { lookupAppId } from '../src/util/lookupAppId'

describe('lookupAppId', function() {
  let couch: Server
  let couchRequests: string[]
  let reportsApps: nano.DocumentScope<unknown>

  // Talks to a stand-in CouchDB through the real nano,
  // so these tests see the exact paths it would send:
  beforeEach(async function() {
    couchRequests = []
    couch = createServer((req, res) => {
      couchRequests.push(`${req.method ?? ''} ${req.url ?? ''}`)
      res.setHeader('content-type', 'application/json')
      // Before Node 19, `close` waits for idle connections:
      res.setHeader('connection', 'close')
      if (req.url === '/reports_apps/goodkey') {
        res.end(JSON.stringify({ _id: 'goodkey', appId: 'edge' }))
      } else {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not_found', reason: 'missing' }))
      }
    })
    await new Promise<void>(resolve => couch.listen(0, '127.0.0.1', resolve))
    const { port } = couch.address() as AddressInfo
    reportsApps = nano(`http://127.0.0.1:${port}`).use('reports_apps')
  })

  afterEach(async function() {
    await new Promise(resolve => couch.close(resolve))
  })

  async function lookup(apiKey: string): Promise<string> {
    return await lookupAppId(reportsApps, apiKey).catch(
      (error: unknown) => `failed: ${String(error)}`
    )
  }

  it('finds the appId for a real key', async function() {
    expect(await lookup('goodkey')).equals('edge')
  })

  it('rejects an unknown key', async function() {
    expect(await lookup('badkey')).contains('failed')
    expect(couchRequests).deep.equals(['GET /reports_apps/badkey'])
  })

  it('refuses special ids without asking CouchDB', async function() {
    for (const apiKey of [
      '_local/../../_all_dbs',
      'x_local/../../reports_apps/_changes?feed=longpoll&since=now',
      '_design/../../_all_docs?include_docs=true',
      '_all_docs',
      '..',
      '.',
      ''
    ]) {
      expect(await lookup(apiKey), apiKey).equals(
        'failed: Error: Invalid API key'
      )
    }
    expect(couchRequests).deep.equals([])
  })

  it('is the only way routes look up an API key', function() {
    for (const version of ['v1', 'v2']) {
      const folder = join(__dirname, '../src/routes', version)
      for (const file of readdirSync(folder)) {
        const source = readFileSync(join(folder, file), 'utf8')
        expect(source, file).not.contains('reportsApps.get(')
      }
    }
  })
})
