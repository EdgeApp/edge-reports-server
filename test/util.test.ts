import { assert, expect } from 'chai'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import {
  createQuarterBuckets,
  movingAveDataSort,
  sevenDayDataMerge
} from '../src/demo/clientUtil'
import {
  createScopedLog,
  getStackFrames,
  redactError,
  redactSecrets,
  wrapError
} from '../src/util'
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

describe('redactSecrets', () => {
  it('keeps only the host of a URL with a key in its path or query', () => {
    expect(
      redactSecrets(
        'request to https://a.io/v1?apiKey=k1 failed; http://b.io/key/k2 too'
      )
    ).to.equal('request to <url a.io> failed; <url b.io> too')
  })

  it('hides all of a URL with userinfo', () => {
    expect(redactSecrets('connect http://admin:pa/ss@couch.io/db')).to.equal(
      'connect <url>'
    )
  })

  it('takes linear time on a large text with no secret', () => {
    const start = Date.now()
    redactSecrets('x\n'.repeat(500000))
    // Quadratic matching takes minutes at this size
    expect(Date.now() - start).to.be.lessThan(1500)
  })

  it('hides a header value that node-fetch refuses', async () => {
    const error = await fetch('http://127.0.0.1:1', {
      headers: { Authorization: 'Bearer key1\nkey2' }
    }).catch((e: unknown) => String(e))
    expect(error).to.include('key1')
    expect(redactSecrets(String(error))).to.equal(
      '<redacted> is not a legal HTTP header value'
    )
  })
})

describe('redactError', () => {
  it('caps a long error', () => {
    expect(redactError('x'.repeat(1000))).to.have.length(303)
  })
})

describe('getStackFrames', () => {
  it('names the call sites but not the message', () => {
    const frames = getStackFrames(new Error('key=secret1')) ?? ''
    expect(frames).to.include('util.test.ts')
    expect(frames).to.not.include('secret1')
  })

  it('returns nothing for a thrown value with no stack', () => {
    expect(getStackFrames('oops')).to.equal(undefined)
  })
})

describe('wrapError', () => {
  it('adds context and keeps where the error was thrown', () => {
    const throwIt = (): never => {
      throw new TypeError('no id')
    }
    const wrap = (): Error => {
      try {
        return throwIt()
      } catch (e) {
        return wrapError('Error inserting', e)
      }
    }
    const error = wrap()
    expect(error.message).to.equal('Error inserting: TypeError: no id')
    expect(getStackFrames(error)).to.include('throwIt')
  })

  it('takes a thrown value with no stack', () => {
    expect(wrapError('Error inserting', 'oops').message).to.equal(
      'Error inserting: oops'
    )
  })
})

describe('createScopedLog', () => {
  it('caps a logged response body', () => {
    const { error: realError } = console
    const logged: string[] = []
    console.error = (...args: unknown[]) => {
      logged.push(...args.map(String))
    }
    try {
      const page = 'x'.repeat(50000)
      createScopedLog('edge', 'partner').error(page, page)
    } finally {
      console.error = realError
    }
    expect(logged.slice(2).map(text => text.length)).to.deep.equal([2003, 2003])
  })

  it('redacts messages, string arguments and errors', () => {
    const { log: realLog, warn: realWarn, error: realError } = console
    const logged: unknown[] = []
    const record = (...args: unknown[]): void => {
      logged.push(...args)
    }
    Object.assign(console, { log: record, warn: record, error: record })
    try {
      const log = createScopedLog('edge', 'partner')
      const url = 'https://a.io/v1?apiKey=secret1'
      log(`Querying ${url}`)
      log.warn('Querying', url)
      log.error('Failed', new Error(`request to ${url} failed`))
    } finally {
      Object.assign(console, { log: realLog, warn: realWarn, error: realError })
    }
    const text = logged.map(String).join('\n')
    expect(text).to.include('request to <url a.io> failed')
    expect(text).to.not.include('secret1')
  })
})
