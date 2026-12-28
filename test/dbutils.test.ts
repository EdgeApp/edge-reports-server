import { expect } from 'chai'
import { describe, it } from 'mocha'

import { pagination } from '../src/dbutils'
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
