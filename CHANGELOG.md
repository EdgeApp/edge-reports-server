# edge-reports-server

## Unreleased

- added: CI job that runs the mocha test suite on every pull request
- added: Add Revolut fiat payment provider
- added: Add Swapter reporting
- added: Add NYM Swap (nymswap) reporting
- added: Add MoonPay Trade (mptrade) reporting
- added: Add HoudiniSwap (houdini) reporting, including private swaps and stealth sends
- added: Add Bridgeless (bridgeless) reporting
- added: Report MoonPay Trade DeFi (mptradedefi) swaps apart from centralized MoonPay Trade
- added: Report Houdini swaps by app mode: swap, Swap & Send, stealth swap, stealth Swap & Send, stealth send, each named on the v2 dashboard
- added: Isolated v2 reports dashboard at /v2/ (real /v1 API data, apiKey auth with redirect on a bad key)
- added: Partner-reported revenue (revenueUsd/revenueSource) on StandardTx, summed through the analytics cache; Revolut reports it, and the v2 dashboard uses reported figures where present with volume x revShareRate as the estimate elsewhere
- added: Document the verified reporting-API status and unblock path for nexchange, Simplex and Bridgeless
- added: v2 dashboard chain filter, using chained pair keys (CODE@pluginId) in the analytics cache
- added: v2 dashboard Networks section and a per-chart Day/Week/Month interval with range-based defaults
- added: rewindProgress script to rewind partner query cursors for a backfill
- added: v2 dashboard Campaigns section: settled volume by installer campaign or promotion, with per-provider join rates
- changed: Query Simplex through its /reporting/v1/payments API, recording refunds, payout transaction hashes and payment types
- changed: Update sideshift plugin with new optional API fields
- changed: Query both old and new Sideshift affiliate accounts and merge completed orders to preserve full shift history across an affiliate-account rotation
- changed: Add signature header support to Exolix
- changed: Add index for orderId
- changed: Add EVM chainId, pluginId, and tokenId fields to StandardTx
- changed: Update Lifi to provide chainId, pluginId, and tokenId
- changed: Use rates V3 for transactions with pluginId/tokenId
- changed: Store chain pluginIds on new Paybis, Nym, and Kado orders
- changed: v2 Select all applies only to the currently filtered providers and pairs
- changed: Show ChangeNOW with that spelling in the v2 provider list
- changed: v2 filter dropdowns read "Select filtered" while searching, and it selects exactly the matching rows
- changed: Save Banxa backfill progress every 12 weeks of orders
- fixed: Update the stored payment type of an order when a later query can map it
- fixed: Drop a refunded order's volume from the dashboard when it was the only order in its period
- fixed: Keep an order's USD value when a later query updates the order
- fixed: Keep updating a partner's dashboard cache after one period fails
- fixed: Report a failed query run when an order is not saved or the saved progress cannot be read
- fixed: Sideshift queries stop once an account has no newer completed orders
- fixed: Changehero records orders on Arc, Monad and unmapped chains instead of losing older orders
- fixed: Swapuz orders are recorded again through the new Swapuz Partner API
- fixed: Swapter queries read every page instead of stopping after the first 200 orders
- fixed: Show Simplex, LibertyX and Changelly volume under its real network in the v2 dashboard instead of "Unknown network"
- fixed: Record Banxa orders for TON, FIL, XTZ and DAI on Ethereum
- fixed: Record Banxa orders for an unrecognized coin under an unknown network instead of halting the Banxa query
- fixed: Classify banxa2, banxa3, gebo and Ionia gift cards as fiat in the v2 dashboard filter, by projecting the provider types from the v1 partner registry instead of a second hand-written copy
- fixed: Quarantine an unprocessable partner transaction instead of halting ingestion behind it in ChangeNow, Rango and Xgram, so one bad row no longer stops every newer transaction from being recorded
- fixed: Report LetsExchange orders whose network cannot be resolved instead of silently dropping their chain and token data
- fixed: Tolerate unexpected types on nexchange's nullable response fields, and treat a zero contract address as the chain's native asset instead of minting a tokenId for the gas asset
- fixed: Moonpay by adding Revolut payment type
- fixed: Use v2 rates API
- fixed: Repair the broken mocha test suite (correct util.test.ts import and stale analytics fixtures) so npm test passes
- fixed: Record Robinhood Chain orders from ChangeNOW, Rango, LI.FI, SideShift, LetsExchange and Nexchange
- fixed: Skip and log an unprocessable LI.FI transfer instead of stalling LI.FI ingestion
- fixed: Map Moonpay sepa_open_banking_payment to SEPA and skip unprocessable Moonpay orders
- fixed: Store chain and token ids on Changelly orders
- fixed: Map the Paybis TON blockchain and skip unprocessable Paybis orders instead of stalling Paybis ingestion
- fixed: checkTxs finds orders stored under an aliased or numbered partner id, a 0x-less hash, or Paybis's own id
- fixed: v2 dashboard custom range inputs show the active range instead of resetting to fixed dates
- fixed: v2 dashboard Share column bars line up across rows
- fixed: Stop a failed Banxa query from moving reports progress backward or logging as a success

## 0.2.0

- added: Add Lifi reporting
- added: Added `/v1/getTxInfo` route.
- added: Paybis support
- added: Kado reporting
- changed: Paginate caching engine to prevent timeouts
- changed: Create caching engine 'initialized' document entry for each app:partner pair
- fixed: Properly handle null values in 'number' typed fields

## 0.1.0

- Initial release
