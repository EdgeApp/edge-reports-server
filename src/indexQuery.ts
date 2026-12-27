import { startIngestionAlerts } from './alerts'
import { config } from './config'
import { queryEngine } from './queryEngine'
import { makeShutdown } from './shutdown'

const alerts = startIngestionAlerts(config.alerts)

// Sends the alerts still queued before a restart ends the process:
const shutdown = makeShutdown(alerts.stop)
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)

queryEngine(alerts.monitor).catch((e: unknown) => {
  console.log(e)
})
