// Contract tests against a running courier-api. Skipped unless
// COURIER_TEST_URL (e.g. http://localhost:8110), COURIER_TEST_KEY (a crr_
// key for an app in shadow mode, so nothing is delivered) and
// COURIER_TEST_FROM (an address on a domain the app may send from) are set;
// COURIER_TEST_CAPTURE_KEY (a crr_test_ key for the same app) is optional.
// See AGENTS.md "Contract tests". Each run adds one suppression for a random
// @example.com address. Never point them at production.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Courier, CourierError, isSuppressed, isUnauthorized } from "../src/index.js";

const url = process.env.COURIER_TEST_URL ?? "";
const key = process.env.COURIER_TEST_KEY ?? "";
const from = process.env.COURIER_TEST_FROM ?? "";
const captureKey = process.env.COURIER_TEST_CAPTURE_KEY ?? "";
const enabled = url !== "" && key !== "" && from !== "";

const address = () => `courier-node-${randomBytes(6).toString("hex")}@example.com`;

async function suppress(email: string) {
  const res = await fetch(url + "/v1/suppressions", {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ email, detail: "courier-node contract test" }),
  });
  expect(res.status, "suppress").toBeLessThan(300);
}

describe.skipIf(!enabled)("contract", () => {
  const c = new Courier({ key, baseUrl: url, maxRetries: 0 });

  it("reads the app", async () => {
    const app = await c.app();
    expect(app.slug).not.toBe("");
  });

  it("refuses a bad key with a request id", async () => {
    const err = await new Courier({ key: "crr_live_" + "0".repeat(32), baseUrl: url }).app().catch((e: unknown) => e);
    expect(isUnauthorized(err)).toBe(true);
    expect((err as CourierError).requestId).toBeTruthy();
  });

  it("validates", async () => {
    const v = await c.validate("someone@gmial.com");
    expect(v.email).toBe("someone@gmial.com");
    expect(["valid", "risky", "invalid"]).toContain(v.result);
  });

  it("sends and fetches", async () => {
    const to = address();
    const res = await c.send({ from, to, subject: "courier-node {{n}}", text: "contract test {{n}}", data: { n: 1 }, tags: ["courier-node-contract"], sandbox: true });
    expect(res.messages).toHaveLength(1);
    const m = await c.message(res.messages[0]!.id!);
    expect(m).toMatchObject({ to, subject: "courier-node 1", batch_id: res.batch_id });
  });

  it("takes a tracking override", async () => {
    const res = await c.send({ from, to: address(), subject: "x", html: '<a href="https://example.com">x</a>', sandbox: true, tracking: { opens: true, clicks: false } });
    expect(res.messages).toHaveLength(1);
  });

  it.skipIf(captureKey === "")("captures with a test key", async () => {
    const res = await new Courier({ key: captureKey, baseUrl: url }).send({ from, to: address(), subject: "x", text: "x" });
    expect(res.messages[0]!.status).toBe("captured");
  });

  it("replays an idempotent send", async () => {
    const msg = { from, to: address(), subject: "x", text: "x", sandbox: true };
    const idempotencyKey = "courier-node-" + randomBytes(8).toString("hex");
    const a = await c.send(msg, { idempotencyKey });
    const b = await c.send(msg, { idempotencyKey });
    expect(b.batch_id).toBe(a.batch_id);
  });

  it("sends many", async () => {
    const res = await c.sendMany({ from, subject: "default", text: "hi {{who}}", sandbox: true }, [
      { to: address(), data: { who: "a" } },
      { to: [address(), address()], subject: "for b" },
    ]);
    expect(res.messages).toHaveLength(3);
  });

  it("refuses an all-suppressed send and marks a partly suppressed one", async () => {
    const gone = address();
    await suppress(gone);
    const err = await c.send({ from, to: gone, subject: "x", text: "x" }).catch((e: unknown) => e);
    expect(isSuppressed(err)).toBe(true);
    const e = err as CourierError;
    expect(e.suppressed?.[0]?.email).toBe(gone);
    expect(e.batchId).toBeTruthy();
    const res = await c.send({ from, to: [gone, address()], subject: "x", text: "x", sandbox: true });
    expect(res.messages[0]!.status).toBe("suppressed");
  });
});
