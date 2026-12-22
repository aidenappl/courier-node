import { createHmac, createPublicKey, createVerify, timingSafeEqual } from "node:crypto";
import type { EventData, EventType, MessageRecord } from "./types.js";

/** The header Courier signs every webhook delivery in: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">. */
export const SIGNATURE_HEADER = "courier-signature";
/** sendgrid-format webhooks also carry SendGrid's ECDSA signature in these. */
export const SENDGRID_SIGNATURE_HEADER = "x-twilio-email-event-webhook-signature";
export const SENDGRID_TIMESTAMP_HEADER = "x-twilio-email-event-webhook-timestamp";
/** How far a signature's timestamp may be from now, in seconds. */
export const WEBHOOK_TOLERANCE = 300;

/** A "courier"-format delivery: the event and, when Courier still has it, its message. */
export interface WebhookEvent {
  id: string;
  type: EventType;
  created_at: string;
  message?: MessageRecord;
  data: EventData;
}

/**
 * One event of a "sendgrid"-format delivery, SendGrid's event webhook
 * shape. The message's metadata is merged in as top-level keys, as SendGrid
 * does with custom_args.
 */
export interface SendGridEvent {
  email: string;
  timestamp: number;
  "smtp-id"?: string;
  event: "processed" | "delivered" | "deferred" | "bounce" | "dropped" | "spamreport" | "open" | "click" | (string & {});
  category?: string[];
  sg_event_id: string;
  sg_message_id: string;
  response?: string;
  reason?: string;
  status?: string;
  type?: "bounce" | "blocked";
  bounce_classification?: string;
  asm_group_id?: number;
  url?: string;
  useragent?: string;
  sg_machine_open?: boolean;
  [customArg: string]: unknown;
}

export type WebhookErrorCode = "no_signature" | "bad_signature" | "stale_signature" | "bad_payload";

/** A delivery that failed verification: answer 400 and don't handle it. */
export class WebhookVerificationError extends Error {
  readonly code: WebhookErrorCode;
  constructor(code: WebhookErrorCode, message: string, cause?: unknown) {
    super(`courier: ${message}`, { cause });
    this.name = "WebhookVerificationError";
    this.code = code;
  }
}

export interface VerifyOptions {
  /** Seconds a timestamp may be from now (default 300). */
  tolerance?: number;
  /** Now, in milliseconds since the epoch (tests). */
  now?: number;
}

/** The raw request body: the exact bytes Courier sent, never a re-serialized object. */
export type RawBody = string | Uint8Array;

function bytes(body: RawBody): Buffer {
  return typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

function parseHeader(header: string): { ts: string; sigs: string[] } {
  let ts = "";
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") ts = v;
    else if (k === "v1") sigs.push(v);
  }
  return { ts, sigs };
}

function checkFresh(ts: number, opts: VerifyOptions): void {
  const now = (opts.now ?? Date.now()) / 1000;
  if (Math.abs(now - ts) > (opts.tolerance ?? WEBHOOK_TOLERANCE)) {
    throw new WebhookVerificationError("stale_signature", "webhook timestamp is outside the tolerance");
  }
}

function hmacMatches(want: Buffer, sig: string): boolean {
  if (!/^[0-9a-fA-F]+$/.test(sig)) return false;
  const got = Buffer.from(sig, "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Checks a Courier-Signature header for rawBody with the webhook's secret
 * (the whsec_... shown when it was created), whatever the webhook's format.
 * Throws a WebhookVerificationError when it fails.
 */
export function verifyWebhookSignature(rawBody: RawBody, signatureHeader: string | null | undefined, secret: string, opts: VerifyOptions = {}): void {
  const { ts, sigs } = parseHeader(signatureHeader ?? "");
  if (!/^\d+$/.test(ts) || sigs.length === 0) {
    throw new WebhookVerificationError("no_signature", "webhook has no valid Courier-Signature");
  }
  const want = createHmac("sha256", secret).update(ts + ".").update(bytes(rawBody)).digest();
  if (!sigs.some((s) => hmacMatches(want, s))) {
    throw new WebhookVerificationError("bad_signature", "webhook signature doesn't match");
  }
  checkFresh(Number(ts), opts);
}

function ecdsaVerifies(v: ReturnType<typeof createVerify>, key: ReturnType<typeof createPublicKey>, signature: string): boolean {
  try {
    return v.verify(key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

function parseJson<T>(rawBody: RawBody): T {
  try {
    return JSON.parse(bytes(rawBody).toString("utf8")) as T;
  } catch (cause) {
    throw new WebhookVerificationError("bad_payload", "webhook body isn't JSON", cause);
  }
}

/**
 * Verifies a "courier"-format delivery and returns its event.
 *
 *     app.post("/courier", express.raw({ type: "application/json" }), (req, res) => {
 *       const event = verifyWebhook(req.body, req.get("courier-signature"), process.env.COURIER_WEBHOOK_SECRET!);
 *       ...
 *     });
 */
export function verifyWebhook(rawBody: RawBody, signatureHeader: string | null | undefined, secret: string, opts: VerifyOptions = {}): WebhookEvent {
  verifyWebhookSignature(rawBody, signatureHeader, secret, opts);
  return parseJson<WebhookEvent>(rawBody);
}

/**
 * Verifies a "sendgrid"-format delivery by its Courier-Signature and returns
 * its events (SendGrid posts an array).
 */
export function verifySendGridWebhook(rawBody: RawBody, signatureHeader: string | null | undefined, secret: string, opts: VerifyOptions = {}): SendGridEvent[] {
  verifyWebhookSignature(rawBody, signatureHeader, secret, opts);
  return parseJson<SendGridEvent[]>(rawBody);
}

/**
 * Verifies a "sendgrid"-format delivery the way SendGrid's own libraries
 * do: the ECDSA P-256 signature (X-Twilio-Email-Event-Webhook-Signature)
 * over timestamp + body, with the webhook's public_key (base64 DER, as
 * SendGrid shows its verification key). For handlers already written
 * against SendGrid.
 */
export function verifySendGridSignature(
  rawBody: RawBody,
  signature: string | null | undefined,
  timestamp: string | null | undefined,
  publicKey: string,
  opts: VerifyOptions = {},
): SendGridEvent[] {
  if (!signature || !timestamp || !/^\d+$/.test(timestamp)) {
    throw new WebhookVerificationError("no_signature", "webhook has no SendGrid signature and timestamp");
  }
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  const v = createVerify("sha256");
  v.update(Buffer.from(timestamp, "utf8"));
  v.update(bytes(rawBody));
  if (!ecdsaVerifies(v, key, signature)) throw new WebhookVerificationError("bad_signature", "webhook signature doesn't match");
  checkFresh(Number(timestamp), opts);
  return parseJson<SendGridEvent[]>(rawBody);
}
