# courier-node

`@aidenappleby/courier`, the Node/TypeScript client for Courier, appleby.cloud's transactional email API.

> **appleby.cloud platform** · Node SDK · `@aidenappleby/courier` on npm (unpublished, 0.1.0)

---

## Overview

Send mail through [Courier](https://courier.appleby.cloud) with one app's server key (`crr_live_…`, or `crr_test_…` to capture instead of deliver):

```ts
import { Courier, isSuppressed } from "@aidenappleby/courier";

const courier = new Courier(); // reads COURIER_KEY

try {
  const res = await courier.send({
    from: "Ledger <hello@ledger.appleby.cloud>",
    to: "sam@example.com",
    subject: "Welcome, {{name}}",
    html: "<p>Hi {{name}}</p>",
    data: { name: "Sam" },
  });
  console.log(res.batch_id, res.messages);
} catch (err) {
  if (isSuppressed(err)) console.log("every recipient is suppressed", err.suppressed);
  else throw err;
}
```

- **`send(message, { idempotencyKey?, signal? })`**: one message per recipient. `to` is an address (`"sam@example.com"` or `"Sam <sam@example.com>"`), a `{ email, name, data, … }` recipient, or a list of either. Templates: `template: "welcome"` (and `version`) instead of `html`/`text`.
- **`sendMany(message, personalizations)`**: one message per personalization, each with its own recipients, data, subject, headers and metadata. 1 to 1000 recipients in all.
- **`validate(email, { group? })`**: syntax, a likely typo, disposable domains, MX and the app's suppressions, without sending.
- **`resubscribe(email, { group? })`**: lifts the app's unsubscribe when the person opts in again (in `group`, or app-wide without one). Never lifts bounces, complaints or manual blocks; `suppressed` says if the address is still blocked and why.
- **`app()`** checks the key; **`message(id)`** fetches one message with its events and body.

### Templates

`template` names a template of the key's app **or of its organization**. Courier looks for the app's own template first (by slug, id or alias such as a SendGrid `d-…` id), then the organization's. `"org:<slug>"` names the organization's explicitly, past an app template of the same slug:

```ts
await courier.send({ to: "sam@example.com", template: "welcome", data: { name: "Sam" } });       // the app's own "welcome", else the org's
await courier.send({ to: "sam@example.com", template: "org:welcome", data: { name: "Sam" } });   // always the org's
```

App first means that adding an organization template never changes what an app with its own template of that name sends. The message records the template id and version actually sent (`message(id)`), and an organization template's unsubscribe group is looked up in the sending app.

This client doesn't wrap the template endpoints (`/v1/templates…`). Called directly, they return each template's `scope` (`app` or `org`), `overridden` (an org template hidden by the app's own of the same slug), `test_data`, and `app_id: null` for an org template. Nothing in this client reads those fields, so current versions work unchanged.

### Options

```ts
new Courier({
  key: "crr_live_…",        // default: process.env.COURIER_KEY
  baseUrl: "http://localhost:8110", // default: https://courier.appleby.cloud
  timeout: 30_000,           // per attempt, ms
  maxRetries: 2,             // after a 429, a 5xx or a network error; 0 disables
});
```

Every send carries an `Idempotency-Key` (yours, or one generated per call) that is **the same on every retry**, so a retried send is never sent twice. Retries back off (500 ms, 1 s, 2 s … with jitter) and honour `Retry-After`. The daily limit (`daily_limit`) is not retried.

Courier replays a stored answer for the same key for 24 hours, but stores only answers of a send that ran (202, and the all-suppressed 422 `suppressed`) or of an invalid request (400, 413). A refusal that sent nothing is not stored: 403 `domain_not_granted`, 404 `unknown_template`/`unknown_template_version`, 422 `domain_not_verified`/`template_not_published`/`template_error`, 423 `app_paused`, 429 `rate_limited`/`daily_limit` and 5xx. Retry those with the **same** `idempotencyKey` once the cause is fixed; you don't need a new one.

### Errors

Every failure is a `CourierError` with `status`, `code`, `message`, `doc` and `requestId` (quote it when reporting). A call that never got an answer has status `0` and code `network_error`, `timeout` or `aborted`. Helpers: `isSuppressed` (with `err.suppressed` and `err.batchId`), `isUnauthorized`, `isRateLimited`, `isValidationError`.

### Webhooks

Courier signs every delivery with `Courier-Signature: t=<unix>,v1=<hex>`, an HMAC-SHA256 of `"<t>.<body>"` with the webhook's `whsec_…` secret. Verify against the **raw** body; deliveries more than 5 minutes old are refused.

```ts
import express from "express";
import { verifyWebhook, WebhookVerificationError } from "@aidenappleby/courier";

app.post("/courier/events", express.raw({ type: "application/json" }), (req, res) => {
  try {
    const event = verifyWebhook(req.body, req.get("courier-signature"), process.env.COURIER_WEBHOOK_SECRET!);
    // event.type: delivered, bounced, complained, opened, clicked, …; event.message, event.data
    res.sendStatus(204);
  } catch (err) {
    if (err instanceof WebhookVerificationError) return res.status(400).send(err.code);
    throw err;
  }
});
```

Webhooks in the `sendgrid` format post SendGrid's event array: verify it with `verifySendGridWebhook` (the same Courier-Signature) or, for handlers already written against SendGrid, `verifySendGridSignature(body, signature, timestamp, publicKey)` with the webhook's `public_key` (ECDSA, as SendGrid signs).

## Role in the appleby.cloud ecosystem

The Node counterpart of [courier-go](https://github.com/aidenappl/courier-go): same surface, same retry and idempotency rules, same webhook scheme. It talks to courier-api's public `/v1` API; its types mirror courier-api's OpenAPI description (`/v1/openapi.json`), checked in as `test/openapi.json` and compared field by field in the tests.

## Tech stack

- TypeScript 5.9, built to ESM (`dist/esm`) and CommonJS (`dist/cjs`) with types
- Node 18+; **no runtime dependencies** (global `fetch`, `node:crypto`)
- vitest, eslint (typescript-eslint)

## Getting started

### Prerequisites

Node 20+ to develop (the package runs on 18+).

### Setup

```sh
npm install
npm run check
```

## Development

| Command | What it does |
|---------|--------------|
| `dev test` | Unit tests (the contract test skips without `COURIER_TEST_*`) |
| `dev contract` | Contract test against a running courier-api (see AGENTS.md) |
| `dev vet` | Typecheck and lint |
| `dev build` | ESM, CJS and types into `dist/` |
| `dev check` | Everything CI runs |
| `dev spec` | Refresh `test/openapi.json` from Courier |
| `dev tidy` | `npm install` |

## Project structure

```text
src/
  index.ts      public exports
  client.ts     Courier: send, sendMany, validate, resubscribe, app, message; retries
  errors.ts     CourierError and the is* helpers
  webhooks.ts   verifyWebhook and the SendGrid-format verifiers
  types.ts      request/response types (mirror the OpenAPI spec)
  version.ts    VERSION, sent in the User-Agent
test/           unit tests, spec test, contract test, openapi.json
scripts/        cjs-package.mjs (marks dist/cjs CommonJS), smoke.mjs (loads the build both ways)
```

## Deployment

Published to npm as `@aidenappleby/courier` by `.github/workflows/release.yml` (npm trusted
publishing, no token) when a `vX.Y.Z` tag matching `package.json` is pushed.

### Releasing

1. Bump `version` in `package.json` and `src/version.ts` in a PR; merge it.
2. `git tag vX.Y.Z && git push origin vX.Y.Z` from the merged `main`.

One-time setup on npmjs.com: the package's trusted publisher is GitHub Actions, `aidenappl` /
`courier-node`, workflow `release.yml`. Details in AGENTS.md *Operations*.

## Contributing & further reading

- [AGENTS.md](AGENTS.md): conventions, verification, releasing
- [courier-go](https://github.com/aidenappl/courier-go): the Go client
- Courier docs: https://courier.appleby.cloud
