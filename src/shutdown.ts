import { datelogError, redactError } from './util'

/**
 * Returns a signal handler that runs `stop` and then ends the process, even
 * when `stop` fails. It does not wait for running queries, which can take
 * hours: progress is saved only after the transactions it covers, so the next
 * start reads an interrupted run again.
 */
export const makeShutdown = (
  stop: () => Promise<void>,
  exit: (code: number) => void = code => process.exit(code)
): (() => void) => () => {
  stop()
    .catch((e: unknown) => datelogError(redactError(String(e))))
    .finally(() => exit(0))
}
