import { expect } from 'chai'
import { describe, it } from 'mocha'

import { fetchProgress, pagination } from '../src/dbutils'
import { ScopedLog } from '../src/types'

const log: ScopedLog = Object.assign(() => undefined, {
  warn: () => undefined,
  error: () => undefined
})
const makeDocs = (count: number): Array<{ _id: string }> =>
  Array.from({ length: count }, (_, i) => ({ _id: `doc${i}` }))

describe('pagination', () => {
  it('writes every batch, then fails if a document was refused', async () => {
    const written: string[] = []
    const bulk = async ({
      docs
    }: {
      docs: Array<{ _id: string }>
    }): Promise<Array<{ id: string; error?: string }>> =>
      docs.map(({ _id }) => {
        if (_id === 'doc1' || _id === 'doc150') {
          return { id: _id, error: 'conflict' }
        }
        written.push(_id)
        return { id: _id }
      })
    // The mock answers without the revisions and reasons nano's type names
    const database = ({ bulk } as unknown) as Parameters<typeof pagination>[1]

    let message = ''
    await pagination(makeDocs(250), database, log).catch((error: unknown) => {
      message = String(error)
    })
    expect(written).to.have.length(248)
    expect(message).to.include('2 document(s) were not written')
    expect(message).to.include('first doc1: conflict')

    written.length = 0
    await pagination(makeDocs(1), database, log)
    expect(written).to.eql(['doc0'])
  })
})

describe('fetchProgress', () => {
  const failWith = (error: Error): Parameters<typeof fetchProgress>[0] => ({
    get: async () => {
      throw error
    }
  })

  it('is empty before the first run', async () => {
    const missing = Object.assign(new Error('missing'), { error: 'not_found' })
    const out = await fetchProgress(failWith(missing), 'edge:simplex', log)
    expect(out.progressCache).to.eql({})
  })

  it('fails instead of starting over on a malformed record', async () => {
    const database = { get: async () => ({ _id: 'edge:simplex', _rev: '1' }) }
    let message = ''
    await fetchProgress(database, 'edge:simplex', log).catch(
      (error: unknown) => {
        message = String(error)
      }
    )
    expect(message).to.include('Error fetching progress')
    expect(message).to.include('progressCache')
  })

  it('fails instead of starting over when the database does not answer', async () => {
    let message = ''
    await fetchProgress(
      failWith(new Error('connect ECONNREFUSED')),
      'edge:simplex',
      log
    ).catch((error: unknown) => {
      message = String(error)
    })
    expect(message).to.include('Error fetching progress')
    expect(message).to.include('ECONNREFUSED')
  })
})
