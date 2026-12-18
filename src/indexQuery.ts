import { startIngestionAlerts } from './alerts'
import { config } from './config'
import { queryEngine } from './queryEngine'
import { datelog } from './util'

const alerts = startIngestionAlerts(config.alerts)

// Sends the alerts still queued before a restart ends the process:
const shutdown = (): void => {
  alerts
    .stop()
    .catch(e => datelog(String(e)))
    .finally(() => process.exit(0))
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)

queryEngine(alerts.monitor).catch(e => {
  console.log(e)
})
