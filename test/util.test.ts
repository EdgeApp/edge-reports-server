import { assert, expect } from 'chai'
import http from 'http'
import { describe, it } from 'mocha'
import { AddressInfo } from 'net'
import { FetchError, Response } from 'node-fetch'

import {
  createQuarterBuckets,
  movingAveDataSort,
  sevenDayDataMerge
} from '../src/demo/clientUtil'
import { fetchWithBackoff, retryFetch } from '../src/util'
import { fixtures } from './utilFixtures.js'

// add case with 1, 2, 3, 4 month bucket

const { createQuarterBuckets: quarterFixtures } = fixtures
describe.skip('createQuarterBuckets', function() {
  for (const fixture in quarterFixtures) {
    const { test, expected } = quarterFixtures[fixture]
    it(`${fixture}`, function() {
      const result = createQuarterBuckets(test)
      expect(result).to.deep.equal(expected)
    })
  }
})

describe('movingAveDataSort', () => {
  for (const testCase of fixtures.movingAveDataSort) {
    it(testCase.testDescription, () => {
      // Arrange
      const inputData = testCase.inputData
      const expectedType = testCase.outputType
      const expectedOutput = testCase.expectedOutput
      // Act
      const actualResult = movingAveDataSort(inputData)
      // Assert
      assert.typeOf(actualResult, expectedType)
      assert.deepEqual(actualResult, expectedOutput)
    })
  }
})

describe('sevenDayDataMerge', () => {
  for (const testCase of fixtures.sevenDayDataMerge) {
    it(testCase.testDescription, () => {
      // Arrange
      const inputData = testCase.inputData
      const expectedType = testCase.outputType
      const expectedOutput = testCase.expectedOutput
      // Act
      const actualResult = sevenDayDataMerge(inputData)
      // Assert
      assert.typeOf(actualResult, expectedType)
      assert.deepEqual(actualResult, expectedOutput)
    })
  }
})

const getMessage = async (promise: Promise<unknown>): Promise<string> =>
  await promise.then(
    () => 'no error',
    (error: unknown) => String(error)
  )

describe('fetchWithBackoff', () => {
  it('caps the response body in its error', async () => {
    const body = `outage ${'x'.repeat(10000)}`
    const message = await getMessage(
      fetchWithBackoff(
        async () => new Response(body, { status: 403 }),
        'Oops',
        { warn: () => undefined }
      )
    )
    expect(message).to.include('Oops: 403 - outage')
    expect(message).to.include('(attempt 1)')
    expect(message.length).to.be.below(400)
  })

  it('keeps the status when the body of a refusal cannot be read', async () => {
    let requests = 0
    const refusal = new Response('', { status: 401 })
    refusal.text = async () => {
      throw new FetchError('Premature close', 'system')
    }
    const message = await getMessage(
      fetchWithBackoff(
        async () => {
          requests++
          return refusal
        },
        'Oops',
        { warn: () => undefined }
      )
    )
    expect(requests).to.equal(1)
    expect(message).to.include('Oops: 401 - the body could not be read')
  })

  it('retries, then warns once about the last failure', async () => {
    const warnings: string[] = []
    const pauses: number[] = []
    let requests = 0
    const seen: Array<string | undefined> = []
    const cut = new Response('')
    cut.json = async () => {
      throw new FetchError('Premature close', 'system')
    }
    const body = await fetchWithBackoff(
      async lastFailure => {
        requests++
        seen.push(lastFailure)
        if (requests === 1) throw new FetchError('socket hang up', 'system')
        if (requests === 2) return new Response('', { status: 503 })
        return requests === 3 ? cut : new Response('{"a":1}')
      },
      'Oops',
      { warn: (message: string) => warnings.push(message) },
      async ms => {
        pauses.push(ms)
      }
    )
    expect(body).to.eql({ a: 1 })
    expect(warnings).to.eql([
      'Oops: worked on attempt 4, last failure: FetchError: Premature close'
    ])
    expect(seen[0]).to.equal(undefined)
    expect(seen[1]).to.include('socket hang up')
    expect(seen[2]).to.equal('503')
    expect(pauses).to.eql([2000, 4000, 6000])
  })

  it('gives up on a connection that keeps failing', async () => {
    let requests = 0
    const message = await getMessage(
      fetchWithBackoff(
        async () => {
          requests++
          throw new FetchError('socket hang up', 'system')
        },
        'Oops',
        { warn: () => undefined },
        async () => undefined
      )
    )
    expect(requests).to.equal(5)
    expect(message).to.include('Oops: FetchError: socket hang up (attempt 5)')
  })
})

describe('retryFetch', () => {
  it('leaves URLs out of its errors, since they can hold a key', async () => {
    const message = await getMessage(
      retryFetch('http://127.0.0.1:1/secretPath?token=secretQuery')
    )
    expect(message).to.include('http://127.0.0.1:1 failed')
    expect(message).to.not.include('secret')
  })

  it('leaves the URL out of an error reading the body', async () => {
    const server = http.createServer((_req, res) => res.end('<html>'))
    await new Promise<void>(resolve =>
      server.listen(0, '127.0.0.1', () => resolve())
    )
    try {
      const { port } = server.address() as AddressInfo
      const url = `http://127.0.0.1:${port}/secretPath?token=secretQuery`
      const message = await getMessage(
        retryFetch(url).then(async response => await response.json())
      )
      expect(message).to.include('invalid json response body')
      expect(message).to.not.include('secret')
    } finally {
      server.close()
    }
  })

  it('leaves a header value HTTP does not allow out of its error', async () => {
    const message = await getMessage(
      retryFetch('http://127.0.0.1:1/', {
        headers: { Authorization: 'secret\u200bKey' }
      })
    )
    expect(message).to.include('character HTTP does not allow')
    expect(message).to.not.include('secret')
  })
})
