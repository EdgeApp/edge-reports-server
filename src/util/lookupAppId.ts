import { asObject, asString } from 'cleaners'
import nano from 'nano'

import { isSafeCouchId } from './couchId'

const asApiKeyDbResult = asObject({
  appId: asString
})

/**
 * Looks up the app document for an untrusted API key, which is its id.
 * Every route that takes an API key must use this instead of calling
 * `reportsApps.get` directly. Throws an error if there is no such document.
 */
export async function getAppDoc(
  reportsApps: nano.DocumentScope<unknown>,
  apiKey: string
): Promise<unknown> {
  if (!isSafeCouchId(apiKey)) throw new Error('Invalid API key')
  return await reportsApps.get(apiKey)
}

/**
 * Looks up the appId for an untrusted API key.
 * Throws an error if the API key is not recognized.
 */
export async function lookupAppId(
  reportsApps: nano.DocumentScope<unknown>,
  apiKey: string
): Promise<string> {
  const dbResult = await getAppDoc(reportsApps, apiKey)
  const { appId } = asApiKeyDbResult(dbResult)
  return appId
}
