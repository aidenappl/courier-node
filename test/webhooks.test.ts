import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifySendGridSignature, verifySendGridWebhook, verifyWebhook, WebhookVerificationError } from "../src/index.js";

const secret = "whsec_test";
const now = Date.parse("2026-12-22T12:00:00Z");
const t = Math.floor(now / 1000);

/** courier-api's SignWebhook: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">. */
function sign(body: string, ts = t, key = secret) {
  return `t=${ts},v1=${createHmac("sha256", key).update(`${ts}.${body}`).digest("hex")}`;
}

const event = {
  id: "ev1",
  type: "delivered",
  created_at: "2026-12-22T11:59:58Z",
  data: { id: "ev1", message_id: "m1", type: "delivered", recipient: "sam@example.com", occurred_at: "2026-12-22T11:59:58Z" },
};
const body = JSON.stringify(event);

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(WebhookVerificationError);
    return (e as WebhookVerificationError).code;
  }
  return undefined;
}

describe("verifyWebhook", () => {
  it("returns the event for a good signature", () => {
    expect(verifyWebhook(body, sign(body), secret, { now })).toEqual(event);
  });

  it("takes bytes too", () => {
    expect(verifyWebhook(new TextEncoder().encode(body), sign(body), secret, { now }).id).toBe("ev1");
  });

  it("accepts any matching v1 among several (secret rotation)", () => {
    const header = `t=${t},v1=${"00".repeat(32)},${sign(body).split(",")[1]}`;
    expect(verifyWebhook(body, header, secret, { now }).type).toBe("delivered");
  });

  it("rejects a missing or malformed header", () => {
    expect(code(() => verifyWebhook(body, undefined, secret, { now }))).toBe("no_signature");
    expect(code(() => verifyWebhook(body, "v1=abc", secret, { now }))).toBe("no_signature");
    expect(code(() => verifyWebhook(body, `t=${t}`, secret, { now }))).toBe("no_signature");
  });

  it("rejects a wrong secret, a changed body and non-hex", () => {
    expect(code(() => verifyWebhook(body, sign(body, t, "whsec_other"), secret, { now }))).toBe("bad_signature");
    expect(code(() => verifyWebhook(body + " ", sign(body), secret, { now }))).toBe("bad_signature");
    expect(code(() => verifyWebhook(body, `t=${t},v1=zz`, secret, { now }))).toBe("bad_signature");
  });

  it("rejects timestamps more than 5 minutes off", () => {
    expect(code(() => verifyWebhook(body, sign(body, t - 301), secret, { now }))).toBe("stale_signature");
    expect(code(() => verifyWebhook(body, sign(body, t + 301), secret, { now }))).toBe("stale_signature");
    expect(verifyWebhook(body, sign(body, t - 299), secret, { now }).id).toBe("ev1");
  });

  it("rejects a signed body that isn't JSON", () => {
    expect(code(() => verifyWebhook("nope", sign("nope"), secret, { now }))).toBe("bad_payload");
  });
});

const sgBody = JSON.stringify([{ email: "sam@example.com", timestamp: t, event: "bounce", type: "bounce", sg_event_id: "ev2", sg_message_id: "b1.m1", order: 42 }]);

describe("verifySendGridWebhook", () => {
  it("verifies the Courier-Signature and returns the array", () => {
    const evs = verifySendGridWebhook(sgBody, sign(sgBody), secret, { now });
    expect(evs).toHaveLength(1);
    expect(evs[0]!.event).toBe("bounce");
    expect(evs[0]!.order).toBe(42);
  });
});

describe("verifySendGridSignature", () => {
  // courier-api's SignSendGrid: base64 ASN.1 ECDSA P-256 over SHA-256 of timestamp + body;
  // the public key is base64 DER SubjectPublicKeyInfo.
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pub = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const sgSign = (b: string, ts: string) => createSign("sha256").update(ts + b).sign(privateKey).toString("base64");

  it("verifies and returns the events", () => {
    expect(verifySendGridSignature(sgBody, sgSign(sgBody, String(t)), String(t), pub, { now })[0]!.sg_event_id).toBe("ev2");
  });

  it("rejects a bad or missing signature and a stale timestamp", () => {
    expect(code(() => verifySendGridSignature(sgBody + "x", sgSign(sgBody, String(t)), String(t), pub, { now }))).toBe("bad_signature");
    expect(code(() => verifySendGridSignature(sgBody, "bm9wZQ==", String(t), pub, { now }))).toBe("bad_signature");
    expect(code(() => verifySendGridSignature(sgBody, null, String(t), pub, { now }))).toBe("no_signature");
    const old = String(t - 600);
    expect(code(() => verifySendGridSignature(sgBody, sgSign(sgBody, old), old, pub, { now }))).toBe("stale_signature");
  });
});
