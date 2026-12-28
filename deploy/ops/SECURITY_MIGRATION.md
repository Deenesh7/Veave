# Security hardening (Work Package 2): migration and operations

This note covers what changes for operators and users when the WP2 code is deployed, what must be done **before** the deploy, and
what needs an explicit decision. Nothing here has been run against production.

## 1. Steps that need approval before deploying (breaking or production-facing)

| # | Step | Why | Effect on users |
|---|------|-----|-----------------|
| 1 | **Rotate `JWT_SECRET`** and set a separate **`JWT_REFRESH_SECRET`** in production | The production secrets fail the new startup check (too short, placeholder-like, and identical to development). In production the backend **refuses to start** until they pass. | Every existing sign-in (old 7-day tokens) stops working at once: everyone signs in again once. |
| 2 | Run `node scripts/backfill-site-assistant.cjs` (dry run), review, then `--apply` | Published sites now answer assistant questions only from facts recorded at publish time. Sites published before this change have none recorded. | Until it runs (or the site is republished), the assistant on older published sites answers "not found". |
| 3 | Decide what happens to **ownerless projects** (`scripts/claim-projects.cjs --list`) | Projects with no owner are no longer editable by anyone signed in (F-SEC1). Only the root admin can view them. | Whoever used to reach them through the ownerless shortcut loses access until each project is assigned with `--project <id> --user <id> --apply`. |
| 4 | Deploy the updated `deploy/Caddyfile` / `Caddyfile.production` | New security headers (HSTS, CSP, framing, Permissions-Policy). | None expected (verified against the built frontend in headless Chromium). HSTS cannot be undone in browsers for a year once sent: confirm every app host is served over HTTPS first. |

Generate a secret with:

```
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Set it in the server's environment (never commit it). Startup prints only *which* rule a value breaks, never the value.

## 2. Sessions and tokens (F-SEC4)

- Sign-in sets three cookies; the JSON body no longer contains a token:
  - `token`: the access JWT (HS256, `iss`/`aud` checked, default 15 minutes, `ACCESS_TOKEN_TTL`, at most 24h), HttpOnly, SameSite=Lax.
  - `veave_refresh`: the refresh token `<session id>.<secret>` (default 7 days from sign-in, `REFRESH_TOKEN_TTL`; refreshing never extends it), HttpOnly, SameSite=Strict, path `/api/auth`. Only a SHA-256 of the secret is stored (`AuthSession`).
  - `veave_csrf`: readable by the page. Every cookie-authenticated POST/PUT/PATCH/DELETE must send it back in `X-CSRF-Token`.
- `POST /api/auth/refresh` replaces the refresh token each time. A replaced token presented again within `REFRESH_REUSE_GRACE` (default 10s, two tabs refreshing together) is refused without harm; after that it counts as theft: the session is revoked.
- Revocation: logout ends that session; **Settings → Sign out everywhere** (`POST /api/auth/logout-all`) ends all sessions; a password change ends all sessions and all older tokens. A suspended account cannot refresh or use the API; restoring the account restores its sessions (existing admin behaviour).
- `Secure` cookies are forced in production (`AUTH_COOKIE_SECURE` cannot be `false` there). `AUTH_COOKIE_DOMAIN` is optional (leave unset for host-only cookies).
- Bearer tokens in `Authorization` still work for API clients and are exempt from the CSRF check (a browser never adds them on its own).

### Older tokens (transition)

`AUTH_ACCEPT_LEGACY_TOKENS` (default `true`) keeps 7-day tokens issued before this change working until they expire, so the deploy
does not sign anybody out by itself. The app moves a browser holding one onto a cookie session on its first profile call and deletes
the token from `localStorage`. Logout of an older token puts it on a deny-list until it expires; a password change ends them all.
**Set `AUTH_ACCEPT_LEGACY_TOKENS=false` seven days after the deploy** (or immediately, if step 1 rotates the secret, which ends them anyway).

## 3. Google / Apple sign-in (F-SEC3)

- Removed: `POST /api/auth/google` and `POST /api/auth/apple` (they accepted an ID token posted by the page). Nothing in the app used them after this change.
- `GET /api/auth/google` now creates a transaction with `state`, `nonce` and PKCE (S256), bound to the browser by an HttpOnly cookie. The callback checks state (single use, expires after `OAUTH_TRANSACTION_TTL`, default 10m), verifies the ID token's signature, audience, issuer and nonce, and requires `email_verified`.
- The callback no longer puts a JWT in the URL. It redirects to `CLIENT_URL/login#oauth=<one-time code>` (a fragment, so it is not sent to servers or logged). The page exchanges it at `POST /api/auth/oauth/exchange`, from the same browser, within `OAUTH_EXCHANGE_TTL` (default 2m), once.
- **Account linking change:** signing in with Google whose email matches an existing *password* account no longer links and signs in. The owner must sign in with the password and use **Settings → Connect Google**. Accounts without a password (Google- or Apple-only) still link on a verified matching email. One Google identity can belong to one account only.
- `CLIENT_URL` is required in production (the backend refuses to build redirects without it). The Google console's redirect URI stays `GOOGLE_CALLBACK_URL`.

## 4. Project access, assistant, design settings (F-SEC1, F-SEC2, F-SEC7)

- Ownerless projects: see step 3. Guests see no projects and cannot create any.
- The public site assistant answers only for a published site whose recorded assistant matches the live version, only from the published pages' text, with per-site (`SITE_AI_DAILY_PER_SITE`, default 400) and global (`SITE_AI_DAILY_TOTAL`, default 5000) daily caps. Drafts are answered only in the editor, for people with AI access to the project (`POST /api/projects/:id/assistant-preview`).
- Theme palettes and custom fonts: `scope=global` writes need the root admin; everyone else writes only their own. Custom font CSS URLs must be `https` on an allowed host (`CUSTOM_FONT_URL_HOSTS`, default `fonts.googleapis.com`).

## 5. Outbound requests (F-SEC5)

- One policy (`src/services/security/networkPolicy.js`) decides where the server may connect: private, loopback, link-local/metadata, CGNAT, reserved, multicast and documentation ranges are refused, including IPv6 forms that carry an IPv4 address (mapped, compatible, NAT64, 6to4, Teredo).
- Server-side downloads of user- or page-supplied URLs use `untrustedFetch`: DNS answers are checked by the socket's own lookup (no rebinding window), every redirect is re-validated, size and time are bounded.
- Browsers that load untrusted pages (cloning, research, prototype crawl, document import) run each context through a local guard proxy, so redirects, sub-resources, `fetch`, WebSockets and service-worker requests are all checked at connect time. WebRTC may not send UDP outside the proxy. Preview renderers refuse WebSockets.

## 6. Headers (F-SEC8)

- API responses: `Content-Security-Policy: default-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'` plus Helmet's defaults. File-serving endpoints keep their own sandboxed policies.
- App (Caddy): HSTS, `nosniff`, `Referrer-Policy`, `X-Frame-Options: SAMEORIGIN`, COOP `same-origin-allow-popups` (Razorpay / OAuth pop-ups), Permissions-Policy, an enforced CSP of `frame-ancestors 'self'; base-uri 'self'; object-src 'none'`, and a full script/style/connect policy as **Report-Only**.
- Why Report-Only: the studio's previews are `srcdoc` frames, which inherit the app's CSP, and generated sites load scripts and pictures from any CDN. An enforced `script-src` on the app would break them. Enforcing it needs previews served from their own origin (the validated-preview hosts) first. Collect reports before switching.
- The frontend container's own web server configuration (nginx) is not in this repository; when Caddy fronts it (as in `Caddyfile.production`), Caddy's headers apply.

## 7. New and changed environment variables

| Variable | Default | Notes |
|----------|---------|-------|
| `JWT_SECRET` | required | ≥ 32 characters, not a placeholder; production refuses to start otherwise |
| `JWT_REFRESH_SECRET` | optional | if set: same rules, must differ from `JWT_SECRET` |
| `ACCESS_TOKEN_TTL` | `15m` | at most `24h` |
| `REFRESH_TOKEN_TTL` | `7d` | how long a sign-in lasts, counted from signing in |
| `AUTH_REFRESH_RATE_WINDOW` | `15m` | window of the per-session refresh limit |
| `AUTH_REFRESH_RATE_MAX` | `60` | refreshes allowed per session per window (not per IP) |
| `REFRESH_REUSE_GRACE` | `10s` | |
| `JWT_ISSUER` / `JWT_AUDIENCE` | `veave` / `veave-app` | |
| `AUTH_ACCEPT_LEGACY_TOKENS` | `true` | set `false` after the transition |
| `AUTH_COOKIE_SECURE` | production: `true` | cannot be `false` in production |
| `AUTH_COOKIE_DOMAIN` | unset | |
| `OAUTH_TRANSACTION_TTL` / `OAUTH_EXCHANGE_TTL` | `10m` / `2m` | |
| `CLIENT_URL` | dev: `http://localhost:5173` | required in production |
| `CUSTOM_FONT_URL_HOSTS` | `fonts.googleapis.com` | comma-separated |
| `SITE_AI_DAILY_PER_SITE` / `SITE_AI_DAILY_TOTAL` | `400` / `5000` | |

## 8. Dependency note (F-SEC6)

`mongoose` 8.x pins `mongodb ~6.20.0`. `package.json` `overrides` raises it to `6.22.0` (same major), which fixes GHSA-77w5-j825-v4qm.
Two newer driver advisories are fixed only in the 7.x driver (Mongoose 9): GHSA-qmhq-mh7j-xr7c (`mongodb+srv://` only; Veave's connection
strings use `mongodb://`) and GHSA-c5cf-gf4q-92vj (OIDC callbacks only; not used). Moving to Mongoose 9 is a separate, approved upgrade.
