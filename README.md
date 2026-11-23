# Laurence Lab Bot

Chat-based food ordering platform for **Laurence Lab**, Benin City, Nigeria. Customers browse, order,
pay (Paystack), track delivery and get support entirely inside Telegram and WhatsApp. Staff run the
business through a separate Telegram admin bot. There is no web front end.

> **Status:** phases 1–4 merged and **live on Vercel since 2026-10-21** (@LaurencelabBot, Supabase
> London, Paystack test mode). Owner guide for the hosted setup: [docs/DEPLOY_VERCEL.md](docs/DEPLOY_VERCEL.md).
> See [CHANGELOG.md](CHANGELOG.md) for what each tagged release contains and `docs/` for
> architecture, decisions and owner reports.

## Stack

- **Runtime:** Node.js LTS (22+), TypeScript in strict mode, ES modules.
- **HTTP:** Fastify (webhooks + versioned internal API, OpenAPI generated from route schemas).
- **Database:** Supabase managed Postgres in staging/production; plain PostgreSQL locally. Same
  migrations everywhere. Our server is the only thing that talks to the database.
- **Core:** framework-independent domain/services/state machine in `src/core`, unit-testable without
  starting the server. Routes only validate, authenticate and call the core.
- **Tooling:** Vitest, ESLint (type-aware), Prettier, secretlint pre-commit hook, gitleaks in CI.

Full reasoning for every choice lives in `docs/DECISION_RECORD.md` (phase 1).

## Local setup

Works on a low-powered laptop and on Android/Termux. Docker is **not** required.

```bash
# 1. Node 22+ (Termux: pkg install nodejs-lts postgresql)
node --version

# 2. Install exact pinned dependencies
npm ci

# 3. Environment
cp .env.example .env     # edit DATABASE_URL_* for your local Postgres

# 4. Checks — this is the one command that must pass before any merge
npm run verify
```

### Local database (plain PostgreSQL, no Docker)

```bash
# Ubuntu/Debian: sudo apt install postgresql     Termux: pkg install postgresql
# Start the server (Termux: initdb $PREFIX/var/lib/postgresql && pg_ctl -D $PREFIX/var/lib/postgresql start)

# 1. Roles (once per machine) — pick two passwords and put them in .env afterwards
psql -h localhost -U postgres -d postgres \
  -v migrate_password="'choose-one'" -v runtime_password="'choose-another'" \
  -f src/db/setup/roles.sql

# 2. Databases + the Supabase API roles used by the lockdown test (once)
psql -h localhost -U postgres -d postgres -f src/db/setup/local-dev.sql

# 3. Apply migrations and load seed data
npm run migrate
npm run seed

# 4. Everything, including the database integration tests
npm run verify
```

`npm run migrate -- status` lists applied and pending migrations. Tests that need a database are
skipped automatically when `DATABASE_URL_TEST` is unset.

### Supabase (staging / production)

1. Create the project in **London (eu-west-2)**; see `docs/DECISION_RECORD.md` DR-004/DR-005.
2. In the SQL editor run `src/db/setup/roles.sql` with the two `:'…'` variables replaced by strong
   passwords, then delete them from the editor history.
3. Set `DATABASE_URL_MIGRATE` to the **session pooler** (port 5432) as `app_migrate`, and
   `DATABASE_URL` / `DATABASE_URL_DIRECT` as `app_runtime` (transaction pooler on 6543 is fine for
   `DATABASE_URL` only). Run `npm run migrate`.
4. Verify the lockdown over HTTP: `SUPABASE_URL=… SUPABASE_ANON_KEY=… node scripts/check-anon-lockdown.mjs`.
5. Dashboard → Settings → API: leave `app` out of the exposed schemas (default) or disable the
   Data API entirely; the app never uses it.

### Run it

```bash
npm run dev                                   # server on :3000; OpenAPI UI at /internal/v1/docs
node scripts/mint-token.mjs system laptop     # bearer token for curl / the docs "Authorize" button
curl -H "Authorization: Bearer $TOKEN" localhost:3000/internal/v1/menu
```

State-changing requests need an `Idempotency-Key` header. Adapter tokens also send `X-Customer-Id`.

## Run the Telegram customer bot locally (Windows PowerShell)

Nothing needs a public URL: the bot long-polls Telegram and Paystack is a local mock.

```powershell
# 0. One-time: Node 22+, PostgreSQL 16 (installer from postgresql.org), Git
git clone https://github.com/Laurencejaboro19/Laurence-lab.git; cd Laurence-lab
npm ci

# 1. Database roles + databases (enter the postgres password you chose at install)
psql -h localhost -U postgres -d postgres -v migrate_password="'migrate-dev'" -v runtime_password="'runtime-dev'" -f src/db/setup/roles.sql
psql -h localhost -U postgres -d postgres -f src/db/setup/local-dev.sql

# 2. Environment
Copy-Item .env.example .env
notepad .env
#   Put the two passwords from step 1 after the role name, e.g. app_runtime:runtime-dev@
#   DATABASE_URL=postgres://app_runtime@localhost:5432/laurence_lab
#   DATABASE_URL_DIRECT=postgres://app_runtime@localhost:5432/laurence_lab
#   DATABASE_URL_MIGRATE=postgres://app_migrate@localhost:5432/laurence_lab
#   DATABASE_URL_TEST=postgres://app_migrate@localhost:5432/laurence_lab_test
#   DATABASE_URL_TEST_RUNTIME=postgres://app_runtime@localhost:5432/laurence_lab_test
#   INTERNAL_API_SECRET=<paste output of: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))">
#   TELEGRAM_CUSTOMER_BOT_TOKEN=<your @BotFather token>
#   PAYSTACK_SECRET_KEY=sk_test_mock            (any sk_test_ value works with the local mock)
#   PAYSTACK_BASE_URL=http://127.0.0.1:4010

# 3. Schema + menu
npm run migrate
npm run seed

# 4. Two terminals
npm run mock:paystack      # terminal A — fake Paystack with a checkout page on :4010
npm run dev                # terminal B — API on :3000 + the bot polling Telegram
```

Open your bot's `t.me/...` link, send `/start`, order "2 jollof and 1 chicken", share a location
(anywhere near UNIBEN, e.g. 6.40, 5.61 — Zone A), tap **Pay**. The mock checkout page opens; tap
**Pay** there and Telegram receives the receipt. Kitchen steps are driven from the admin bot
(see "One kitchen: payments, delivery and the admin bot" below) or the API
(`POST /internal/v1/orders/{id}/transition`).

**Real Paystack test mode:** set `PAYSTACK_SECRET_KEY=sk_test_…` from your Paystack dashboard and
`PAYSTACK_BASE_URL=https://api.paystack.co`. Webhooks need a public URL: run a tunnel
(`cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`) and set the webhook URL in
the Paystack dashboard to `https://<tunnel>/webhooks/paystack`. Even without the webhook, the
one-minute maintenance sweep and the "verify" endpoint settle payments.

**Webhook mode for Telegram (production):** `TELEGRAM_MODE=webhook`, `PUBLIC_BASE_URL=https://…`,
`TELEGRAM_WEBHOOK_SECRET=<random>`. The path is derived from the token and never logged. Use a
separate staging bot pair (two more BotFather bots) for staging.

## One kitchen: payments, delivery and the admin bot

This is a single-kitchen system: one menu table (read by the customer bot, the mobile app and the
admin bot), one ordering flow, Paystack as the only way to pay, one delivery handler. There is no
restaurant id anywhere in the schema; `src/config/kitchen.ts` holds the one `KITCHEN_ID` and the
kitchen's pickup point.

Customer journey: greet → browse the menu → build the cart → delivery address → total (items +
delivery fee) → pay with Paystack → receipt → tracking.

### Admin bot (one admin role)

1. Create a second bot with @BotFather and set `TELEGRAM_ADMIN_BOT_TOKEN`.
2. Start the server and send the admin bot any message: it replies with your chat id.
3. Put that id in `TELEGRAM_ADMIN_CHAT_IDS` (comma-separated for more people) and restart.
   On Vercel, open `/setup/telegram?key=…` again so the admin bot's webhook is installed.

`/orders` lists open orders (tap one, then Accept → Start preparing → Ready), `/menu` switches
items on and off, `/stats` shows orders and paid revenue. The same chats receive every new paid
order and every alert (payment needs attention, delivery problem).

### Testing payments with Paystack test keys

1. Paystack dashboard → switch to **Test Mode** → Settings → API Keys & Webhooks. Copy the test
   secret key into `.env`: `PAYSTACK_SECRET_KEY=sk_test_…`, `PAYSTACK_PUBLIC_KEY=pk_test_…`,
   `PAYSTACK_BASE_URL=https://api.paystack.co`. The server refuses to start with a live key
   outside production.
2. Expose the webhook (next section) and set the **test** webhook URL in the same dashboard page
   to `https://<your-tunnel>/webhooks/paystack`. Test and live mode have separate webhook URLs.
3. Order through the bot and tap **Pay**. On Paystack's checkout page use a test card with any
   future expiry (from Paystack's "Test payments" page, checked 2026-11-23):

   | Scenario | Card number         | CVV |
   | -------- | ------------------- | --- |
   | Success  | 4084 0840 8408 4081 | 408 |
   | Declined | 4084 0800 0000 5408 | 001 |

4. What you should see:
   - **Success**: the chat gets the receipt (items, total, Paystack reference, estimate) and the
     admin bot gets the order card. The order is confirmed only after the server has called
     Paystack's Verify endpoint and the amount and currency (NGN) match.
   - **Declined**: the chat says the payment did not go through and offers **New payment link**
     (same order, new reference). The order stays unpaid.
   - **Abandoned**: leave the checkout page; after `orders.payment_timeout_minutes` (15 by
     default, change it in settings) the order expires, stock is released and the chat is told.
   - **Paid after expiry / wrong amount**: nothing is confirmed; the admin chats get an alert
     saying what to refund in the Paystack dashboard.

No keys yet? `npm run mock:paystack` with `PAYSTACK_BASE_URL=http://127.0.0.1:4010` gives a fake
checkout page that posts a correctly signed webhook back. `npm test` covers signature
verification, duplicate webhooks, amount/currency mismatch and expiry without any network.

### Exposing the webhooks locally (tunnel)

Paystack and a delivery partner must reach your machine; Telegram does not (the bots long-poll
when `TELEGRAM_MODE=polling`). Any tunnel works — for example Cloudflare's, which needs no account:

```bash
# Termux:  pkg install cloudflared        Windows:  winget install Cloudflare.cloudflared
cloudflared tunnel --url http://localhost:3000
```

It prints a `https://….trycloudflare.com` address. Use it as:

- Paystack test webhook URL: `https://<tunnel>/webhooks/paystack`
- Delivery partner callback: `https://<tunnel>/webhooks/delivery/<provider>`

The address changes every time the tunnel restarts, so update the Paystack dashboard when it
does. If a webhook is missed while the tunnel is down, the maintenance sweep (every minute in
`npm run dev`) verifies pending payments with Paystack directly, so the order is still confirmed.

### Delivery partner

**Chosen today: `DELIVERY_PROVIDER=manual`** — the kitchen's own rider, fees from the delivery-zone
table, staff press _Rider has it_ / _Delivered_ in the admin bot. The reason is coverage, checked
on 2026-11-23:

| Provider           | API                                                        | Same-day, on-demand in Benin City?                                 | Verdict                                                      |
| ------------------ | ---------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------ |
| Kwik Delivery      | Public (quote, create, status, cancel); no signed webhooks | **No** — Lagos, Abuja and Ibadan only                              | Adapter written (`kwik`), unusable from a Benin City kitchen |
| GIG Logistics      | On request (not examined)                                  | Hubs in Benin City, but built for inter-city parcels, not hot food | Not suitable                                                 |
| Sendbox            | Public aggregator API                                      | Couriers quote 2–3 working days                                    | Not suitable                                                 |
| Kwikpik (not Kwik) | Public (estimate, create, track, webhooks)                 | Office and riders in Benin City; restaurants are a stated use      | **Best candidate** — adapter not written yet (see below)     |

Everything except the partner's own HTTP calls is already in place and provider-neutral
(`src/core/ports` → `DeliveryProvider`, `src/core/services/delivery.ts`):

- the fee is quoted from the kitchen (`KITCHEN_ADDRESS`, `KITCHEN_PHONE`, `KITCHEN_LATITUDE`,
  `KITCHEN_LONGITUDE`) to the customer's address and added to the total **before** the Paystack
  transaction is initialised; if the partner cannot quote, the zone fee is used;
- a delivery is created only when the order is paid **and** the kitchen has marked it READY;
- the partner's delivery id and tracking link are stored on `delivery_tasks` and the link is sent
  to the customer; status updates arrive at `POST /webhooks/delivery/<provider>` (authenticated)
  or by polling, and move the order READY → DISPATCHED → DELIVERED with a message at each step;
- if the booking fails after payment the order stays paid and READY, the booking is retried after
  1, 2, 5, 10 and then every 15 minutes, the admin chats are alerted at once and asked to arrange
  a rider by hand after four failures, and the customer is told once about the delay.

To try that whole flow without any account set `DELIVERY_PROVIDER=mock` (plus the four `KITCHEN_*`
values): an in-memory partner that prices by distance, hands out tracking links and accepts
`POST /webhooks/delivery/mock` with header `x-mock-delivery-secret: $DELIVERY_WEBHOOK_SECRET` and a
body like `{"delivery_id":"mock-1","status":"picked_up","rider_name":"Osas"}`.

Switching partner later is one new file in `src/providers/delivery/` implementing
`DeliveryProvider` and one line in `src/providers/delivery/index.ts`; order logic does not change.
The `kwik` adapter is written from Kwik's public API reference and has **not** been run against
Kwik's sandbox — verify its field names with a test account before using it in a city Kwik serves.

## Hosting the pilot on Vercel

The owner's existing Vercel project runs the same code in serverless mode (`api/index.js` →
`src/http/serverless.ts`): Telegram webhooks, inline processing, request-driven maintenance,
browser-based `/setup/*` bootstrap. Step-by-step owner guide: `docs/DEPLOY_VERCEL.md`. Trade-offs
versus an always-on host: `docs/DECISION_RECORD.md` DR-012.

## npm scripts

| Script          | What it does                                                       |
| --------------- | ------------------------------------------------------------------ |
| `dev`           | start server + workers with hot reload (`tsx watch`)               |
| `build`         | compile to `dist/`                                                 |
| `start`         | run compiled server                                                |
| `test`          | run unit and integration tests (Vitest)                            |
| `lint`          | ESLint + Prettier check                                            |
| `typecheck`     | `tsc --noEmit`                                                     |
| `migrate`       | apply pending SQL migrations                                       |
| `seed`          | load realistic Nigerian menu seed data                             |
| `verify`        | typecheck + lint + secret scan + tests, prints PASS/FAIL table     |
| `mock:paystack` | local Paystack look-alike with a checkout page and signed webhooks |
| `secrets:scan`  | secretlint over the whole tree                                     |

## Database connections

Supabase's **transaction-mode** pooler cannot do prepared statements, session settings or advisory
locks. So:

| Variable               | Used by                                    | Mode required          |
| ---------------------- | ------------------------------------------ | ---------------------- |
| `DATABASE_URL`         | request-time queries (API, webhooks)       | transaction pooler OK  |
| `DATABASE_URL_DIRECT`  | job queue, scheduler locks, LISTEN/NOTIFY  | direct or session mode |
| `DATABASE_URL_MIGRATE` | migrations (separate least-privilege role) | direct or session mode |

Locally all three point at the same Postgres with different roles.

## Repository rules

- `main` only receives merge commits from feature branches (`--no-ff`), each tagged.
- Pre-commit hook runs secretlint on staged files. CI runs `npm run verify`, `npm audit` and gitleaks
  over history.
- Never commit `.env`, live keys or real customer data.

## Documents (filled in as phases complete)

`docs/ARCHITECTURE.md` · `docs/DECISION_RECORD.md` · `docs/ASSUMPTIONS.md` · `docs/OWNER_REPORT.md` ·
`docs/HANDOVER.md` · `docs/REVIEW_GUIDE.md` · `docs/SECURITY.md` · `docs/COSTS.md` ·
`docs/changes/<branch>.md`
