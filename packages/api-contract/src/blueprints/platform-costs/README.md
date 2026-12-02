# Platform cost review

Install this runtime app in a private workspace. Its manifest declares
`billing.platformCosts`; the OS host calls `billing.getPlatformCostMargin`
with the signed-in viewer's own credentials on every Reload. The API requires
platform administration and fleet billing authority. Organization roles and
app access never grant that authority. Share-link viewers cannot call it.
The app stores no report and exposes no server methods or exports.

The window is today and the preceding 29 UTC days. Products are the daily
Cloudflare job's rows. Meter revenue values settled credits at EUR 0.01,
including included credits and internal organizations. This is list-price
usage value, not cash receipts. Cost attribution maps Cloudflare products to
meters; unmatched products remain visible. Other providers are not included.
Margin is unavailable without an observed product cost or a pinned FX rate.
The screen names this partial coverage rather than presenting net profit.

Copy and locale are manifest settings. The client uses the shared Tedix UI
kit and host theme variables, with no network or credentials. Verify the API
access boundary and calculator, and check light/dark, phone/desktop, empty,
loading and denied states after installing a pinned revision.
