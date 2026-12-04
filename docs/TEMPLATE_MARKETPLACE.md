# COMPASS template marketplace

The founder's current direction replaces the prompt-first homepage with a small,
white template storefront. The existing Builder, reference planner, accounts,
private projects and Studio remain available. Shared `/?start=app` links open
the reference planner in Builder without generating or replacing a draft.

The initial catalog contains three original website templates (Atlas, Forma and
Mono) and three mobile template families (Pulse, Field and Venue). Each mobile
family includes a responsive web edition and editable Expo / React Native source
for iOS and Android. These are starters, not published apps or connected services.
The native packages have source and behavior checks; a simulator/device build is
not verified by a browser preview. Package dependency provenance is included in
the source bundles.

Every browser preview uses engineer-authored code. Websites are scriptless;
interactive mobile web previews allow only their exact trusted script hash in an
opaque iframe. Network access, form submission, remote resources and external
framing are blocked. Demo selections and records stay in memory and reset on
reload. Venue reviews a local selection; it never books a real appointment.

Storefront API:

- `GET /api/templates` returns the catalog and the current purchase availability.
- `GET /api/templates/:id` returns the allowlisted product.
- `GET` or `HEAD /api/templates/:id/preview` serves the isolated real preview.
- `GET /api/templates/terms` returns the configured purchase and license terms.
- `POST /api/templates/:id/checkout` creates a one-time Stripe Checkout session for a signed-in owner. It requires an idempotency key and the accepted terms version.
- `GET /api/templates/:id/purchase` returns only the current owner's order status.
- `GET /api/templates/:id/download` sends the family ZIP to its paid owner. The mobile ZIP includes both browser and iOS/Android source editions.
- `POST /api/templates/webhook` verifies Stripe signatures against the raw body. Only confirmed paid sessions authorize downloads. Full refunds and disputes revoke future downloads.

The dedicated template ledger is independent of credit and subscription billing.
Server settings control the price and return URLs. The browser's post-payment
redirect only returns the buyer to their product. The account store keeps the
accepted license for each order and applies duplicate Stripe events idempotently.

`marketplace/delivery.mjs` prepares deterministic source bundles. Author previews
retain their preview-only notices. Purchased packages contain the terms snapshot
from the order. Delivery source stays outside Vite's public assets.

## Activation

The founder approved one-time prices of **$29 USD** per website and **$59 USD**
per mobile family. Use the following approved terms for the launch configuration.

> A purchase grants the buyer a license to modify and use the supplied source in one project of their own or one client project, including commercial projects. Redistribution or resale of the source as a template is prohibited. Send refund requests to info@aimedia.global. Your rights under applicable law are preserved.

Use `COMPASS_TEMPLATE_CHECKOUT_MODE=test` for an isolated staging account store.
For production use `live` only after completing test-mode Checkout with the
official Stripe sandbox and verifying the site's paid fulfillment. Each account
store binds to a single merchant and mode. Before enabling on production, verify
that `https://mycompass.world/api/templates/webhook` is registered in the same
live Stripe merchant account and accepts signed snapshot events.

The destination subscribes to `checkout.session.completed`,
`checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
`checkout.session.expired`, `charge.refunded`, and `charge.dispute.created`.
Keep the restricted key and destination signing secret in protected Railway
settings. The service needs account read, Checkout Session read/write, and
Charge read for dispute validation. `compass/.env.example` lists the variable
names. Set checkout mode to `off` to pause new sales. Keep the merchant and
webhook credentials configured so existing orders continue receiving updates.

[Stripe Checkout fulfillment](https://docs.stripe.com/checkout/fulfillment) and
[Stripe webhook setup](https://docs.stripe.com/webhooks) describe the external
steps and test-mode behavior.
