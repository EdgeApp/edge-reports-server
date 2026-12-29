// Service: Slack incoming webhooks (hooks.slack.com). Needs no env vars: it
// posts to a webhook that does not exist, so that no message is ever sent.
// Pins that Slack answers a refused post with an error status and a short
// reason, which is all that postSlackAlert has to tell a lost alert from a
// delivered one, and that it redirects a malformed webhook path.

import { expect } from 'chai'
import { describe, it } from 'mocha'

import { postSlackAlert } from '../src/alerts'

describe('Slack webhook', () => {
  it('refuses a post to an unknown webhook with a status and reason', async () => {
    const error = await postSlackAlert(
      'https://hooks.slack.com/services/T0/B0/none',
      ['nettest']
    ).then(
      () => 'accepted',
      (e: unknown) => String(e)
    )
    expect(error).to.match(/^Error: status 4\d\d: \w+/)
  })

  it('refuses a malformed webhook path', async () => {
    const error = await postSlackAlert(
      'https://hooks.slack.com/services/no-such-webhook',
      ['nettest']
    ).then(
      () => 'accepted',
      (e: unknown) => String(e)
    )
    expect(error).to.match(/^Error: status 3\d\d/)
  })
})
