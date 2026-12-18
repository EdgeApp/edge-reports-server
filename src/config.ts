import { makeConfig } from 'cleaner-config'
import { asArray, asNumber, asObject, asOptional, asString } from 'cleaners'
import { asCouchCredentials } from 'edge-server-tools'

const asAlerts = asObject({
  /** Slack incoming webhook. Without one, alerts are only logged. */
  slackWebhookUrl: asOptional(asString),
  errorCount: asOptional(asNumber, 3),
  minWeeklyTxs: asOptional(asNumber, 35),
  stuckMinutes: asOptional(asNumber, 180),
  /** `<appId>_<partnerId>` keys that never alert. */
  mutedPartners: asOptional(asArray(asString), []),
  repeatHours: asOptional(asNumber, 6)
})

export const asConfig = asObject({
  couchDbFullpath: asOptional(
    asString,
    'http://username:password@localhost:5984'
  ),
  httpPort: asOptional(asNumber, 8008),
  bog: asOptional(asObject({ apiKey: asString }), { apiKey: '' }),

  /** Only run specific appIds (e.g. edge, coinhub, etc) */
  soloAppIds: asOptional(asArray(asString), null),
  /** Only run specific partnerIds (e.g. moonpay, paybis, etc) */
  soloPartnerIds: asOptional(asArray(asString), null),

  timeoutOverrideMins: asOptional(asNumber, 1200),
  cacheLookbackMonths: asOptional(asNumber, 24),
  couchMainCluster: asOptional(asString, 'wusa'),
  /**
   * Conversion event feed for the v2 dashboard's campaign section. The feed
   * carries one app's events, so only that app's keys may read it.
   */
  referralServer: asOptional(
    asObject({ url: asString, masterKey: asString, appId: asString })
  ),
  /**
   * PostHog project the app logs swap events to. The Houdini partners read
   * each order's swap mode from it; without it they split on Houdini's
   * private-route flag alone.
   */
  posthog: asOptional(
    asObject({ host: asString, projectId: asString, apiKey: asString })
  ),
  /**
   * Partner ingestion alerts. The fallback runs the cleaner on an empty
   * object, so that its defaults apply when the config has no `alerts` block.
   */
  alerts: asOptional(asAlerts, () => asAlerts({})),
  couchUris: asOptional(asCouchCredentials, {
    wusa: 'http://username:password@localhost:5984'
  })
})

export const config = makeConfig(asConfig, 'config.json')
