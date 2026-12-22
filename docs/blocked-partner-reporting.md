# Blocked partner reporting APIs

Simplex has no working reporting plugin, and it is not blocked on work this
repo can do alone. Bridgeless has no partner API either, but a chain scan
replaces it; its section records what that scan relies on. This records what
each one actually needs, with the evidence, so that the next person does not
repeat the investigation.

Everything below was established by a live request against the partner's own
API, not from documentation. Requests were read-only and used the credentials
already in `edge-react-gui/env.json`. Every claim here is reproducible with the
commands shown.

Last verified 2026-07-31.

## Summary

| Partner | Plugin state | Blocked on | Who unblocks it |
| --- | --- | --- | --- |
| Simplex | `src/partners/simplex.ts`, wrong host and auth | A server-side reporting key that does not exist yet | Simplex partner support |

## Simplex

The shipped plugin is wrong in three independent ways, and only the first two can
be fixed without a key.

**Host and path.** `turnkey.api.simplex.com/transactions` is not the reporting
API any more. The current one is `/reporting/v1/payments`, and it is not on the
turnkey host:

```
GET https://turnkey.api.simplex.com/reporting/v1/payments
-> HTTP 403 {"message":"Missing Authentication Token"}     # API Gateway for "no such route"

GET https://sandbox.test-simplexcc.com/reporting/v1/payments
-> HTTP 401 {"message":"Authorization header is missing"}  # route exists, wants auth
```

**Auth scheme.** The plugin sends `X-API-KEY`. The reporting API ignores that
header entirely and wants `Authorization: ApiKey <key>`. The error text
distinguishes the two cases exactly:

```
-H 'x-api-key: <anything>'            -> 401 "Authorization header is missing"
-H 'Authorization: Bearer <anything>' -> 401 "Authorization Apikey has invalid format"
-H 'Authorization: <anything>'        -> 401 "Authorization Apikey has invalid format"
-H 'Authorization: ApiKey <anything>' -> 401 "Invalid API key"
```

Only the last one gets past format validation to key validation, which is what
identifies it as the correct scheme.

**Credential.** This is the blocker. `env.json` holds only the publishable
checkout credentials (`PLUGIN_API_KEYS.simplex.publicKey`, a `pk_live_` value,
plus the `jwtTokenProvider` flow). Reporting needs a separate server-side
partner key that Simplex issues on request and locks to a source IP. There is no
dashboard that mints one.

The plugin is not rewritten here because the response body has never been seen.
Writing cleaners for an unobserved payload would be inventing the schema, and a
half-migrated plugin is worse than the current one.

**Ask:** request a server-side reporting ApiKey from Simplex partner support,
supply the reports-server egress IP for their allowlist, and ask for one sample
`/reporting/v1/payments` response. The sample alone unblocks the rewrite; the key
unblocks verification. The IP lock also answers the key-exposure concern that got
Simplex reporting disabled in the first place.

## Bridgeless

Reported by `src/partners/bridgeless.ts` since 2026-10-21, with no partner API
and no key. Bridgeless is a public Cosmos-SDK L1 and Edge is referral 2
(`BRIDGELESS_INIT.referralId` in `env.json`, confirmed by
`GET /cosmos/bridge/referrals/2` on the LCD).

The LCD's `/cosmos/bridge/transactions` list cannot drive a report. It has no
referral filter, no timestamp and no cursor, and it is hash-ordered: every run
would rescan 100,000+ records. The chain's own transactions can, though. Every
deposit is recorded on chain by a
`/core.bridge.MsgSubmitTransactions` transaction (one per validator) carrying
the full bridge record, `referral_id` included, and the archive node's
Tendermint RPC can find those by height:

```
GET https://rpc.node0.mainnet.bridgeless.com/tx_search
  ?query="message.action='/core.bridge.MsgSubmitTransactions' AND tx.height>=A AND tx.height<B"
```

The plugin builds the report from three reads:

- **Find.** Scan height windows from the last run's height, decode each
  transaction's protobuf locally and keep `referral_id == 2`. Event attributes
  do not carry the referral id, which leaves the filter to the client. Height
  6,400,000 (2026-06-20) predates Edge's referral id, and the first run starts
  there. A 200,000 block window takes about 3 seconds; the first run reads the
  whole history in under two minutes.
- **Date.** The block time of the Submit transaction, from `/blockchain`.
- **Status.** The bridge state record,
  `GET /cosmos/bridge/transactions/{chain}/{hash}/{index}` on the LCD. A
  withdrawal hash is a finished payout; a signature without one is a payout
  approved but not yet claimed. Unfinished orders are re-read every run.

A full scan of the bridge store on 2026-10-21 found 49 records with
`referral_id == 2`, and the plugin's first run reported the same 49.

Commission is not reported per order. The record's `commission_amount` is the
bridge's fee in payout token units, and the referral's `commission_rate` sets
Edge's share of it. The dashboard estimates revenue from the app's
`revShareRate`, as for any other partner.
