import { reportsApps } from '../indexApi'
import { lookupAppId } from './lookupAppId'

/**
 * Validates an API key and returns the corresponding appId.
 * Throws an error if the API key is not recognized.
 */
export async function validateApiKey(apiKey: string): Promise<string> {
  return await lookupAppId(reportsApps, apiKey)
}
