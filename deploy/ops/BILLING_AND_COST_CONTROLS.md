# Billing and AI cost controls (Work Package 3)

## Stage 0: billing audit (before any WP3 change)

Inventory of every paid AI path in `backend/src`, made from the code (WP3 baseline: `main` @ `af05671` plus the uncommitted WP1/WP2 work).
"ORC" = an `OpenRouterCall` usage row. "Pre-check" = the read-only `assertCanUseAI` / `assertCanSpendCredits` checks. **No path held
(reserved) credits before work began; every charge was taken afterwards with `chargeCredits`, which clamps at 0 (silently forgives any
amount the balance cannot cover) and has no idempotency key of its own.**

### Endpoints and workers

| # | Path | Auth | Project authz | Pre-check | Provider path | ORC | Charge | Failure | Idempotency / concurrency |
|---|------|------|---------------|-----------|---------------|-----|--------|---------|---------------------------|
| 1 | `POST /api/ai/enhance-prompt` | optional (guests) | – | none | central wrapper, no budget | yes | **none** | – | in-memory IP limiter |
| 2 | `POST /api/ai/generate` | login | – | none | central + unbudgeted repairs | yes | after success, first call's tokens only | none | none |
| 3 | `POST /api/ai/stream-generate` | login | – | none | repairs only (unbudgeted) | yes | **none** | – | none |
| 4 | `POST /api/ai/screenshot`, `/recreate-screenshot` | login | – | none | **direct axios**, no fallback/budget; vision repairs | yes | **none** (AIUsage row only) | – | **no rate limiter** |
| 5 | `POST /api/ai/github-import` | login | – | none | repairs only | yes | **none** | – | none |
| 6 | `POST /api/ai/figma-import` | login | – | none | repairs only | yes | **none** | – | none |
| 7 | `POST /api/ai/slide-deck` | login | – | – | **no AI call** (static) | – | – | – | – |
| 8 | `POST /api/ai/modify` | login (in `begin`) | editor + AI | yes | central, edit budget | yes | after success (all metered calls) | not charged; **failed charge → completes unpaid** | exclusive `BilledAIRequest` (unique partial index) |
| 9 | `POST /api/agent/:projectId` (stream) | login | editor + AI | yes | central stream, edit budget | yes | same as 8 | same as 8 | same as 8 |
| 10 | `POST /api/agent/:projectId/plan-build` | login | editor + AI | yes | central, build budget | yes | same as 8 | same as 8 | same as 8 |
| 11 | `POST /api/ai/jobs/start` → GenerationJob worker | login | editor + AI | yes (estimate) | central, edit/build budget | yes | `chargeOnce` **before** `markCompleted`; manually summed tokens (repairs not counted) | **charged even if completion fails and is rolled back; failed charge → completes unpaid** | `jobId` unique; `assertCanStart` **read-then-create** |
| 12 | `POST /api/ai/jobs/:id/decision` | job owner | job access | yes | continues 11 | yes | 11 | 11 | 11 |
| 13 | `POST /api/projects/:id/assistant-preview` | login | editor + AI | none | central, no budget | yes | **none** | – | in-memory daily cap |
| 14 | `POST /api/site-ai/ask` (public) | none | published site | – | central, 380 tokens | yes | platform-funded | – | IP limiter + **in-memory** daily caps |
| 15 | `POST /api/prompt/generate`, `/preview` | optional (guests) | – | none | **direct axios** (fixed model) | yes | **none** | – | aiLimiter only |
| 16 | `POST /api/ai/whisper`, `/transcribe` | optional | – | – | local Whisper (not paid) | – | – | – | – |
| 17 | `POST /api/template-sites/transcribe` | login | – | none | **direct axios** audio | yes | **none** | – | – |
| 18 | Template generate / regenerate / retry / integrate → template worker | login | site guard + AI | yes (switchable off) | central, template budget | yes | per-page delta CAS, final charge **before** completed | failed charge reverted and only logged | `activeKey` per page/site, `idempotencyKey` unique |
| 19 | Template image from prompt | login | AI | yes | direct images API | yes | fixed credits after success; failure only logged | – | none |
| 20 | Site pictures in template jobs | job | – | in-memory counter | direct images API | yes | fixed credits per image | – | – |
| 21 | Template image enhance | login | yes | yes | direct image enhancer | yes | fixed credits on success | – | claim on `enhancement.chargedAt` |
| 22 | Template section library (AI) | login | yes | yes | central, no budget | yes | fixed credits | – | – |
| 23 | Template uploads / documents (captions, understanding, mode) | login | yes | none | **direct axios** | yes | **none** | – | – |
| 24 | Document project process / plan / instructions / pictures | login | owner | none | central, no budget | yes | **none** | – | in-process set |
| 25 | Document project generate | login | owner | yes | GenerationJob (11) | yes | 11 | 11 | 11 |

### Findings verified

| Finding | Verdict | Evidence |
|---------|---------|----------|
| F-COST1 enhance-prompt unbilled | CONFIRMED | guests allowed, no pre-check/charge/budget (`routes/aiCreation.js`, `aiCreationController.enhancePrompt`) |
| F-COST2 screenshot direct calls | CONFIRMED | direct `axios.post` to OpenRouter, no fallback/budget/charge/limiter |
| F-COST3 missing pre-checks | PARTIAL | generate has no pre-check; stream/GitHub/Figma make only repair calls and are unbilled; slide deck makes no AI call; further unbilled paths: 13, 15, 17, 23, 24 |
| F-COST4 unlimited budgets | CONFIRMED | `maxTokens`/`maxCredits` 0 = unlimited in all profiles; build = 80 calls × 16K output; no budget outside jobs; charges clamp at 0 |
| F-AI1 charge before completion | CONFIRMED | GenerationJob and visual-review approval charge before completion; rollback never refunds |
| F-AI2 charge failure | CONFIRMED | `chargeOnce` / `aiRequestBilling.charge` / template `chargeUsage` release the claim and the job completes unpaid; crash after claim loses the charge |
| F-AI3 concurrent admission | CONFIRMED (GenerationJob), protected for BilledAIRequest | `assertCanStart` reads, then `create` |

Other facts that shape the design: MongoDB runs standalone (no replica set, so no multi-document transactions); the test database
is a single-node memory server; no platform or per-user daily spend cap and no emergency stop exist; requested model is not stored
per call; credits are token-based (`TOKENS_PER_CREDIT`) and never derived from provider cost.

## What WP3 changed

### Credit lifecycle (`backend/src/services/billing/billingService.js`)

The credit ledger (`CreditTransaction`) is still the only record of money. There is no second credit system: a reservation
(`CreditReservation`) only decides when ledger rows are written, and each row has an idempotency key taken from the reservation
(`reserve:<ref>`, `release:<ref>`).

| Step | What happens | Atomicity |
|---|---|---|
| `reserve` | Before any provider call, credits are held: the project's own `creditBalance` first (a `creditHolds` entry), then the account (one guarded ledger change). Too few credits gives a 403 `PLAN_LIMIT_REACHED` and nothing stays held. The hold also counts against the account's daily credit allowance. | Conditional `findOneAndUpdate`; the ledger update is guarded on balance ≥ amount |
| `settle` | The work succeeded. The charge is the credits for the tokens really used (or a fixed price), never more than the hold. The rest is returned. Usage above the hold is recorded as `uncoveredCredits`, which the platform absorbs. | Compare-and-set (CAS) RESERVED → SETTLING → SETTLED; every step can be repeated |
| `release` | The work failed, was cancelled, or its result was a degraded fallback. The whole hold is returned. | CAS RESERVED → RELEASING → RELEASED |
| `recover` | Runs at start-up and every `BILLING_RECOVERY_INTERVAL_MS`. A stuck SETTLING or RELEASING is retried. An expired RESERVED is settled or released from the state of the work behind it (`job:` website job, `req:` in-request edit, `op:` synchronous request). | Same CAS steps |

- **Flexible holds.** Token-priced work holds what its execution budget allows at most. When the balance is short it holds what the balance has, but never less than the operation's estimate. The run's execution budget is then capped at the credits held, so an operation cannot use more than it holds.
- **Transactions.** Production MongoDB is a standalone server, so multi-document transactions are not used. Correctness comes from the CAS steps and the idempotent ledger keys.
- **Failure policy.** Users are not charged for failed, cancelled or degraded work. The provider cost of those calls is still logged (`OpenRouterCall`) and still counts against the spend limits.

### Where billing now applies

| Work | How it is billed |
|---|---|
| `/api/ai/enhance-prompt` | Login, a per-account per-minute limit, then a billed operation. The free synthesizer fallback is not charged. |
| `/api/ai/generate`, `stream-generate`, `github-import`, `figma-import` | Billed operation (`billedHandler`). Every model call is charged, repairs included. A degraded result is not charged. |
| `/api/ai/screenshot`, `/recreate-screenshot` | Now go through the central OpenRouter client (routing, budget, spend limits, call log), plus `aiLimiter` and billing. |
| `/api/prompt/generate`, `/preview` | Login required, billed. |
| `/api/template-sites/transcribe`, `/api/projects/:id/assistant-preview` | Billed. |
| Document processing and plan regeneration | Held before the 202 answer; settled or released when the background work ends. `place-pictures` is billed in the request. |
| Background website jobs (`GenerationJob`) | Held at creation, together with an atomic job slot. Usage is written to the reservation, then the job is marked completed, then the hold is settled. Failed, cancelled, expired and discarded jobs release the hold. |
| In-request edits (`/ai/modify`, agent chat, plan-build) | `aiRequestBilling` now holds, settles and releases through reservations instead of charging after the fact. |
| Template Studio jobs | Keep the existing rule: each page is charged when it is saved, so the user pays only for pages they keep. A failed charge is no longer dropped: the job is marked `billingPending`, recovery retries it, and admins get a `BILLING` notification. |
| `/api/ai/whisper`, `/api/ai/transcribe` | Free: local Whisper, no provider cost. |
| Slide deck | Free: no AI call. |

### Spend limits (`backend/src/services/billing/spendGuard.js`)

- **Admission.** Every provider attempt (primary or fallback, chat, stream, image, audio, prompt engine) is admitted first.
  - It is refused when the emergency stop is on, or when a platform (day or month), account (day), model or category counter has no room.
  - Each attempt reserves `AI_CALL_RESERVE_USD` and records the reported cost when it ends. When no cost is reported, it records `AI_UNKNOWN_CALL_COST_USD` as an estimate, never as free.
- **Counters.** These are MongoDB documents (`AiSpendCounter`) with guarded `$inc`, so every app instance shares them.
- **Alerts.** Admins get notifications at `AI_BUDGET_ALERT_PERCENTS`, once per counter and threshold.
- **Emergency stop.** Set `AI_EMERGENCY_STOP=true`, or use `PUT /api/admin/billing/emergency-stop` (root admin with step-up; written to the audit log).
- **No database.** If the database is unreachable in production, every AI call is refused. Outside production (a developer machine, or a unit test without a database) calls go through without limits and with one warning. Nothing is charged there either.

### Execution budgets

- `maxTokens` and `maxCredits` now have finite defaults: edit 600k / 30, template 4M / 200, build 6M / 300.
- 0 is rejected, so no setting means "no limit".
- Per-call `max_tokens` is capped by `AI_MAX_OUTPUT_TOKENS_PER_CALL`.

### Cost accuracy

- `OpenRouterCall` records:
  - `requestedModel` (what Veave asked for) next to `model` (what answered);
  - `costReported` (false means the provider gave no cost; the cost stays 0 and is not invented);
  - `billingRef` (the reservation the call was made for).
- Billing meters count calls, tokens, reported cost, unknown-cost calls, and the requested and served models.

### Admin endpoints (read-only, except the stop switch)

- `GET /api/admin/billing/reservations?status=&open=true&userId=`
- `GET /api/admin/billing/unsettled` (pending ledger rows, stuck reservations, expired reservations)
- `GET /api/admin/billing/platform` (spend against limits, emergency stop, configured limits)
- `GET /api/admin/billing/models?days=` (requested vs served models; calls without a reported cost)
- `PUT /api/admin/billing/emergency-stop` `{ on, reason }`

### Configuration (central config `backend/src/config/billingConfig.js`)

| Variable | Default outside production | Meaning |
|---|---|---|
| `AI_PLATFORM_DAILY_USD` / `AI_PLATFORM_MONTHLY_USD` | 25 / 300 (**required in production**) | Platform provider spend limits |
| `AI_USER_DAILY_USD` | 10 | One account's provider spend per day |
| `AI_USER_DAILY_CREDITS` | 1000 | Credits one account may hold or spend per day |
| `AI_MODEL_DAILY_USD`, `AI_CATEGORY_DAILY_USD` | none | JSON maps, e.g. `{"openai/gpt-6-luna":50}` |
| `AI_MAX_CREDITS_PER_OPERATION` | 400 | Largest single hold |
| `AI_MAX_OUTPUT_TOKENS_PER_CALL` | 16000 | Cap on `max_tokens` |
| `AI_CALL_RESERVE_USD` / `AI_UNKNOWN_CALL_COST_USD` | 0.5 / 0.1 | Per-call admission hold; estimate when no cost is reported |
| `AI_OPERATION_PER_MINUTE` | 20 | Paid requests of one kind per account per minute (shared by all instances) |
| `AI_ESTIMATE_TOKENS_<OPERATION>` | per operation | Minimum hold estimate; `generate` keeps `CREATION_ESTIMATED_TOKENS` |
| `BILLING_RESERVATION_TTL_MINUTES` | 240 | When recovery looks at an open hold |
| `BILLING_RECOVERY_INTERVAL_MS` | 300000 | Recovery sweep interval |
| `AI_BUDGET_ALERT_PERCENTS` | 50,80,100 | Alert thresholds |
| `AI_EMERGENCY_STOP` | off | Pauses all AI when set |

Every value must be positive, and the daily limit may not exceed the monthly limit. `server.js` refuses to start in production when one is
missing or invalid.

### Before deploying (needs approval; not done)

1. Set `AI_PLATFORM_DAILY_USD` and `AI_PLATFORM_MONTHLY_USD` in the production environment, otherwise the server will not start. Review
   the other limits above against real traffic.
2. Jobs running across the deploy have no reservation. When they complete, `settleJob` charges them once the old way (`chargeOnce`, from
   their stored usage), so nothing is lost. Visual reviews held before the deploy are handled the same way.
3. Clients that retry AI requests should send an `Idempotency-Key` header. A repeated key returns 409 and is not run or charged again.
4. Guests can no longer use `/api/ai/enhance-prompt` or `/api/prompt/generate|preview` (401 `LOGIN_REQUIRED`).

### Known limits

- Template Studio charges per saved page instead of holding first (see above). Its own `activeKey` index keeps site and page runs from
  overlapping, but a free account's template job and website job still rely on the non-atomic check between lanes.
- The image tools that run inside template jobs are metered by spend limits but charged through the template job's existing per-page
  rule.
