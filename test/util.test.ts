import { assert, expect } from 'chai'
import http from 'http'
import { describe, it } from 'mocha'
import { AddressInfo } from 'net'
import { Response } from 'node-fetch'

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
      fetchWithBackoff(async () => new Response(body, { status: 403 }), 'Oops')
    )
    expect(message).to.include('Oops: 403 - outage')
    expect(message).to.include('(attempt 1)')
    expect(message.length).to.be.below(400)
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
