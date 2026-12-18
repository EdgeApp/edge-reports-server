import { expect } from 'chai'
import { describe, it } from 'mocha'

import { parseGodexDate } from '../src/partners/godex'

describe('parseGodexDate', () => {
  it('reads an ISO string with Z', () => {
    expect(parseGodexDate('2026-10-21T15:48:04.000000Z')).deep.equals({
      isoDate: '2026-10-21T15:48:04.000Z',
      timestamp: 1792597684
    })
  })

  it('reads an ISO string without a timezone as UTC', () => {
    expect(parseGodexDate('2026-10-21T15:48:04').isoDate).equals(
      '2026-10-21T15:48:04.000Z'
    )
  })

  it('reads an ISO string with an offset', () => {
    expect(parseGodexDate('2026-10-21T17:48:04+02:00').isoDate).equals(
      '2026-10-21T15:48:04.000Z'
    )
  })

  it('reads unix seconds', () => {
    expect(parseGodexDate('1792597684')).deep.equals({
      isoDate: '2026-10-21T15:48:04.000Z',
      timestamp: 1792597684
    })
  })

  it('throws on a malformed value', () => {
    expect(() => parseGodexDate('21/10/2026')).throws(
      "Godex: unparseable created_at '21/10/2026'"
    )
  })
})
