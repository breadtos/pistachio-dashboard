# Pistachio Sweets — live dashboard

**Page:** https://breadtos.github.io/pistachio-dashboard/
**Proxy:** https://pistachio-proxy.almarzooqh.workers.dev (Cloudflare Worker, source in `worker/`)

Five tabs — Today, Month, Money, Drivers, Customers — reading Pistachio's Odoo 19
production database through a guarded proxy. The page itself holds no credentials.

## Credentials — where each one lives

Nothing secret is in this repo, and `wrangler.toml` has no `[vars]` block on
purpose: anything there would be committed and readable in the Cloudflare
dashboard.

| Secret | Lives in | Read it back with |
|---|---|---|
| `PISTA_DASH_KEY` | **User environment variable** on the owner's PC | `[Environment]::GetEnvironmentVariable('PISTA_DASH_KEY','User')` |
| `PISTA_ODOO_APIKEY` | **User environment variable** on the owner's PC | `[Environment]::GetEnvironmentVariable('PISTA_ODOO_APIKEY','User')` |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | **User environment variables** | same pattern |

PowerShell tool calls do not inherit these between invocations, so set
`$env:CLOUDFLARE_API_TOKEN` from the User scope **in the same command** as any
`wrangler` call, or wrangler falls back to a stale login and reports
"Not logged in".

## Worker secrets

Set once, from the `worker/` folder:

```
wrangler secret put DASH_KEY    ->  the value of PISTA_DASH_KEY
wrangler secret put ODOO_URL    ->  https://pistachios-swwets-pistachio-sweet.odoo.com
wrangler secret put ODOO_DB     ->  pistachios-swwets-pistachio-sweet-production-35058874
wrangler secret put ODOO_USER   ->  pistachiossweet@gmail.com
wrangler secret put ODOO_PASS   ->  the value of PISTA_ODOO_APIKEY
wrangler deploy
```

`wrangler secret put` refuses while the latest version is undeployed — deploy
first, then set secrets. That order is also the safe one: without `DASH_KEY` the
Worker fails **closed** (500), never open.

**`ODOO_URL` must be the odoo.com hostname.** `pistachiosweet.com` does **not**
serve XML-RPC — it 307-redirects `/xmlrpc/2/*` into the website's language path
`/en/xmlrpc/2/...`, which never answers RPC. `www.pistachiosweet.com` 301s to it.

## Key expiry — the thing that will break this

`ODOO_PASS` holds an Odoo **API key** named `pistachio-dashboard-worker`, created
18 Dec 2026 on uid 2's own account. **Odoo API keys expire, and the dashboard
stops dead on that date with no warning.** Note the expiry in a calendar.

To rotate: Preferences → Account Security → New API Key, then
`wrangler secret put ODOO_PASS`, then **delete the old key in Odoo** — a replaced
key keeps working until it is removed there. API keys survive a password change,
so the admin password can be changed freely.

The key belongs to **uid 2, a full administrator**. The allowlist in
`worker/index.js` is the only thing keeping this proxy read-only, so review any
change to it as carefully as a change to a password. A dedicated read-only Odoo
user would be better, and was declined only to avoid a paid seat.

## The Worker's three gates

1. `Origin` must be `https://breadtos.github.io`
2. `X-Dash-Key` must match the `DASH_KEY` secret
3. methodName, model and ORM method must all be allowlisted —
   12 models, and only `search_read`, `read_group`, `search_count`, `read`,
   `fields_get`. No writer is listed.

`allowed_company_ids` is forced to `[1]` on every call. Run `node test-worker.mjs`
in `worker/` after any change: 65 tests cover the gates, and they stub `fetch`,
so nothing touches Odoo.

## Layout

```
index.html            the dashboard (the only page; v1/v2 redirect here)
site.webmanifest      PWA manifest
assets/               icons, generated from the res.company logo
worker/index.js       the proxy
worker/test-worker.mjs 65 gate tests
```

Everything else in the working folder is operational scripts and audit dumps and
is **ignored by git on purpose** — `.gitignore` is deny-by-default, so a new file
is untracked unless a rule is added for it. Those scripts read the Odoo key from
`process.env.PISTA_ODOO_APIKEY`; none of them carries a credential.

## Before every push: `npm run verify`

```
npm install                 # eslint + playwright-core, both dev-only
$env:PISTA_DASH_KEY=[Environment]::GetEnvironmentVariable('PISTA_DASH_KEY','User')
npm run verify              # the published page
npm run verify:local        # this working tree, before you push it
npm run test:worker         # 65 Worker gate tests, no network
```

`verify-page.mjs` does two passes:

1. **Static** — every inline script is parsed, then eslint's `no-undef`,
   `no-redeclare`, `no-dupe-keys` and friends run over it.
2. **Rendered** — a real headless Chromium at 390×844 unlocks the gate with
   `PISTA_DASH_KEY` and opens all five tabs on three dates: today, 12 Dec 2026
   and 18 Nov 2026. It fails on any console error, any uncaught exception, any
   failed request to Odoo or the Worker, any "Could not load" banner, and on the
   Drivers tab it additionally asserts that every driver **and** the Unassigned
   row are listed.

It uses a Chromium already on the machine (Playwright's cache, or an installed
Chrome) — nothing is downloaded. Set `PLAYWRIGHT_CHROMIUM` to override.

When the page under test is not served from `https://breadtos.github.io`
(`--local`, a preview URL), the script supplies that Origin and relaxes the CORS
answer **for the test client only**. The deployed Worker is untouched, and the
key still has to be right.

**Why both passes.** A port once shipped `escd.driver` — a typo that ate the
opening parenthesis of `esc(...)`. It is valid syntax, so `node --check` passed;
the data layer was fine, because the bug was in the HTML builder; and it only
threw on a day a driver had sales, so "today" looked healthy. Only rendering
every tab on a day with data would have caught it — hence the three dates.
