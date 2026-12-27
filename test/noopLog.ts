import { ScopedLog } from '../src/types'

// Silent logger so test output stays clean; the plugins never branch on it.
export const noopLog: ScopedLog = Object.assign(() => undefined, {
  warn: () => undefined,
  error: () => undefined
})
