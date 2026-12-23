# AGENTS.md — courier-node

## 1. What this repo is

`@aidenappleby/courier`, the official Node/TypeScript client for Courier (appleby.cloud's
transactional email service, `courier.appleby.cloud`). It wraps the public, key-authenticated
`/v1` API: `send`, `sendMany`, `validate`, `resubscribe`, `app`, `message`, with idempotent retries, one error
type, and webhook verification for both webhook formats.

It owns the client only. It does not wrap the dashboard's `/admin/v1` API, templates,
suppressions or webhooks management (yet). Releases publish from CI on a version tag only.

`message.template` is passed through as is: the API resolves it (the app's own template,
then its organization's; `org:<slug>` for the organization's explicitly; courier-api
AGENTS.md *Org templates*). The client needs no change for organization templates.

## 2. Stack & dependencies

- TypeScript 5.9 (`strict`, `noUncheckedIndexedAccess`), built twice by `tsc`: ESM to
  `dist/esm`, CommonJS to `dist/cjs` (marked by `scripts/cjs-package.mjs`). `exports` maps
  `import`/`require` with their own `.d.ts`.
- Runtime: Node 18+. **Zero runtime dependencies**: global `fetch`/`Response`/`AbortController`,
  `node:crypto`. eslint enforces it (`no-restricted-imports` in `src/`).
- Dev: vitest 5, eslint 10 + typescript-eslint, @types/node.

## 3. Project structure

```text
src/index.ts      the public surface (everything exported from here)
src/client.ts     Courier class, options, retries, backoff, Retry-After, key redaction
src/errors.ts     CourierError, errorFrom (envelope parsing), isSuppressed/… helpers
src/webhooks.ts   verifyWebhook(Signature), verifySendGridWebhook, verifySendGridSignature
src/types.ts      request/response types, one per OpenAPI schema
src/version.ts    VERSION (User-Agent); a test keeps it equal to package.json
test/client.test.ts    mocked fetch: requests, retries, idempotency, errors, timeouts, aborts
test/webhooks.test.ts  both signature schemes, tolerance, tampering
test/spec.test.ts      types vs test/openapi.json (fields, required, enums)
test/contract.test.ts  against a running courier-api; skipped without COURIER_TEST_*
test/openapi.json      courier-api's /v1/openapi.json (from courier-api 2fba59e)
scripts/cjs-package.mjs  writes dist/cjs/package.json {"type":"commonjs"}
scripts/smoke.mjs        imports and requires the built package by name
.github/workflows/ci.yml typecheck, lint, test, build, smoke (Node 24) + runtime smoke on Node 18
.github/workflows/release.yml  stages on npm on a v* tag (trusted publishing, no token)
```

## 4. Running, building & testing

```sh
npm install
npm run check          # typecheck, lint, test, build, smoke: what CI runs
npm test               # unit + spec tests (contract test skips)
npm run spec           # refresh test/openapi.json (COURIER_SPEC_URL=http://localhost:8110/v1/openapi.json for a dev API)
```

### Contract tests

`test/contract.test.ts` runs the client against a real courier-api. **courier-api's CI runs
them** (its `.github/workflows/contract.yml`, on every courier-api PR and push to `main`): it
checks out this repo at `main`, starts the API under test, bootstraps an app with
`scripts/contract/bootstrap.sh` and runs `npm ci && npm run test:contract`. This repo's own CI
doesn't (it is public, courier-api is private). To run them by hand before a release:

1. In courier-api: `dev up`, then run the API (`dev run` on 8110, or your own port and DB).
2. In courier-api, `COURIER_URL=http://localhost:8110 COURIER_ADMIN_TOKEN=<dev admin token>
   scripts/contract/bootstrap.sh` prints the `COURIER_TEST_*` values (an org, an app in
   shadow mode so nothing is delivered, a granted domain, a `crr_live_` and a `crr_test_` key).
3. Run:

   ```sh
   COURIER_TEST_URL=http://localhost:8110 COURIER_TEST_KEY=crr_live_… \
   COURIER_TEST_FROM=hello@<domain> COURIER_TEST_CAPTURE_KEY=crr_test_… npm run test:contract
   ```

They cover the app, a bad key, validate, send and fetch, the tracking override, a test key
capturing, idempotent replay, sendMany, and the all-suppressed 422 (each run adds one
suppression for a random `@example.com` address). Never point them at production.

## 5. How code is written here

- **Types follow the spec.** Each type in `types.ts` names its schema. Spec-required fields
  are required; nullable fields are `?: T | null`. `test/spec.test.ts` lists each type's fields
  and required fields; the compiler checks the lists are exactly the type's keys, the test that
  they are exactly the spec's. When the API changes: `npm run spec`, then fix types and lists.
- **Field names are the wire names** (`batch_id`, `send_at`): no camelCase mapping layer, so
  the types read like the API docs. Options and error properties are camelCase.
- **Read the courier-api handler, never infer from a struct**, when adding a call.
- **Retries:** 429 (except `daily_limit`), 5xx, network errors and per-attempt timeouts, at most
  `maxRetries`, with the same body and `Idempotency-Key`. A caller's `AbortSignal` ends the call.
- **One error type.** Everything thrown by a call is a `CourierError`; add `is*` helpers rather
  than subclasses. Webhook failures are `WebhookVerificationError` with a `code`.
- **The key never prints:** `toString`, `toJSON` and `util.inspect` redact it.
- Functions stay under complexity 15 (eslint).

## 6. Domain & architecture

- `POST /v1/send` takes `to` (Addresses: string, recipient, or a list) or `personalizations`;
  the answer lists each recipient's outcome (`queued`, `suppressed`, `shadowed`, `captured`,
  `rejected`). When every recipient is suppressed the API answers 422 `suppressed` with
  `suppressed[]` and `batch_id`. `Idempotency-Key` replays a stored answer for 24 hours;
  since courier-api APL-1097 only answers of a send that ran (202, 422 `suppressed`) or of
  an invalid request (400, 413) are stored, so a refusal that sent nothing (403, 404, other
  422s, 423, 429, 5xx) may be retried with the same key.
- Errors are `{"error": {"code","message","doc", …}}` with `X-Request-Id`.
- Webhooks (courier-api `services/webhooks.go`): every delivery has
  `Courier-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. `courier` format
  posts `{id,type,created_at,message?,data}`; `sendgrid` format posts SendGrid's one-event array
  (metadata merged as top-level keys) and also signs it SendGrid's way:
  `X-Twilio-Email-Event-Webhook-Signature` = base64 ASN.1 ECDSA P-256 over SHA-256 of
  timestamp + body, with `X-Twilio-Email-Event-Webhook-Timestamp`; the webhook's `public_key`
  is base64 DER SPKI. Both checks refuse timestamps more than 300 s from now.

## 7. Ecosystem & related repos

- **courier-api** (private): the API. `openapi/openapi.json` is the source of the types.
- **courier-go**: the Go client; keep the two in step (surface, retry rules, webhook scheme).
- **courier-web**: the dashboard, where keys and webhook secrets are created.

## 8. Operations

No deployment. CI (`.github/workflows/ci.yml`, GitHub-hosted, actions pinned to SHAs) runs on
pull requests and pushes to `main`. `.github/workflows/release.yml` stages a release on npm when
a `v*` tag is pushed, with npm trusted publishing (OIDC: `id-token: write`, npm >= 11.15.0, no
token, provenance automatic). It fails unless the tag equals `v` + `package.json` `version`,
then runs `npm ci`, `npm run check` and `npm stage publish --access public`. The trusted
publisher is stage-only, so nothing is public until the user approves the staged version with
2FA. **Pushing a release tag and approving it are the user's call**: together they are
publishing.

### Releasing

1. In a PR: bump `version` in `package.json` and `src/version.ts` (a test keeps them equal),
   run `npm run check`, merge.
2. From the merged `main`: `git tag vX.Y.Z && git push origin vX.Y.Z`. The Release workflow
   stages the version; check its run.
3. The user approves it with 2FA: npmjs.com → the package → **Staged Packages** → Approve, or
   `npm stage approve <stage-id>` (`npm stage list @aidenappleby/courier` shows the id; these
   subcommands need an interactive login, not OIDC). Then check
   `npm view @aidenappleby/courier version`.
4. Write release notes on the tag: what changed, and the courier-api commit `test/openapi.json`
   came from.

Trusted publisher (set up 2026-12-23 on npmjs.com): package `@aidenappleby/courier` → Settings →
Trusted Publisher → GitHub Actions: `aidenappl` / `courier-node` / `release.yml`, no
environment, allowed actions `npm stage publish` only (npm's default since 2026-09). A new
configuration expires unless a publish through it succeeds within 2 days; an expired one must be
deleted and recreated. Afterwards, publishing access can be set to "Require two-factor
authentication and disallow tokens".

## 9. Rules & guardrails

- No runtime dependencies. Only `release.yml` stages releases, and only from a pushed `v*` tag; no
  workflow tags, deploys or uses an npm token.
- Never commit a real key or webhook secret, even in tests.
- Never run the contract tests against production.
- Don't hand-edit `test/openapi.json`; refresh it with `npm run spec`.

### Nexus

Namespace `appleby` (`.nexus.toml`), tag `repo:courier-node`. Check Nexus before starting, and
record pain points and follow-ups there.

## 10. Verification

```sh
npm run check
```

Typecheck, lint, tests, build and the ESM/CJS smoke must pass. After an API change, also run the
contract tests (section 4).

## 11. Keeping this file updated

Any change to structure, stack, commands, conventions, the public surface or the API contract
updates this file (and README.md where setup or usage changed) in the same change.
