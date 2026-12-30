import { asObject, asString } from 'cleaners'
import Router from 'express-promise-router'

import { validateApiKey } from '../../util/validateApiKey'

const asAppIdReq = asObject({
  apiKey: asString
})

export const getAppIdRouter = Router()

getAppIdRouter.get('/', async function(req, res) {
  let queryResult
  try {
    queryResult = asAppIdReq(req.query)
  } catch (e) {
    res.status(400).send(`Missing Request fields.`)
    return
  }
  let appId
  try {
    appId = await validateApiKey(queryResult.apiKey)
  } catch (e) {
    res.status(400).send(`API KEY UNRECOGNIZED.`)
    return
  }
  res.json(appId)
})
