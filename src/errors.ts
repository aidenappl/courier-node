import type { ErrorDetail, SuppressedAddress } from "./types.js";

/**
 * A refusal from Courier ({"error": {"code", "message", "doc"}}), or a call
 * that never got an answer: then status is 0 and code is "network_error",
 * "timeout" or "aborted".
 */
export class CourierError extends Error {
  /** The HTTP status; 0 when there was no answer. */
  readonly status: number;
  /** The stable machine code, e.g. "suppressed", "rate_limited", "domain_not_verified". */
  readonly code: string;
  /** The docs page explaining code. */
  readonly doc?: string;
  /** The answer's X-Request-Id: quote it when reporting. */
  readonly requestId?: string;
  /** For "suppressed": which addresses and why. */
  readonly suppressed?: SuppressedAddress[];
  /** For "suppressed": the batch the suppressed messages were recorded under. */
  readonly batchId?: string;

  constructor(init: {
    status: number;
    code: string;
    message: string;
    doc?: string;
    requestId?: string;
    suppressed?: SuppressedAddress[];
    batchId?: string;
    cause?: unknown;
  }) {
    const suffix = init.requestId ? ` (request ${init.requestId})` : "";
    super(`courier: ${init.status} ${init.code}: ${init.message}${suffix}`, { cause: init.cause });
    this.name = "CourierError";
    this.status = init.status;
    this.code = init.code;
    this.doc = init.doc;
    this.requestId = init.requestId;
    this.suppressed = init.suppressed;
    this.batchId = init.batchId;
  }
}

function asCourier(err: unknown): CourierError | undefined {
  return err instanceof CourierError ? err : undefined;
}

/** Every recipient of a send is suppressed (422 "suppressed"); err.suppressed lists them. */
export function isSuppressed(err: unknown): err is CourierError {
  return asCourier(err)?.code === "suppressed";
}

/** A missing, malformed, invalid or revoked key (401). */
export function isUnauthorized(err: unknown): err is CourierError {
  return asCourier(err)?.status === 401;
}

/** The per-minute limit ("rate_limited", after retries) or the daily limit ("daily_limit", not retried): 429. */
export function isRateLimited(err: unknown): err is CourierError {
  return asCourier(err)?.status === 429;
}

/** Refused as invalid: 400, 413, or a 422 other than "suppressed". err.code says which. */
export function isValidationError(err: unknown): err is CourierError {
  const e = asCourier(err);
  if (!e) return false;
  return e.status === 400 || e.status === 413 || (e.status === 422 && e.code !== "suppressed");
}

/** Reads an error answer; a body that isn't the envelope (a proxy's page) still gives a CourierError. */
export function errorFrom(status: number, statusText: string, requestId: string | undefined, body: string): CourierError {
  const detail = parseEnvelope(body);
  if (detail) {
    return new CourierError({
      status,
      code: detail.code,
      message: detail.message,
      doc: detail.doc,
      requestId,
      suppressed: detail.suppressed,
      batchId: detail.batch_id,
    });
  }
  const message = body.trim().slice(0, 200) || statusText || `HTTP ${status}`;
  return new CourierError({ status, code: `http_${status}`, message, requestId });
}

function parseEnvelope(body: string): ErrorDetail | undefined {
  try {
    const env = JSON.parse(body) as { error?: Partial<ErrorDetail> };
    const e = env?.error;
    if (e && typeof e.code === "string" && e.code !== "") {
      return { ...e, code: e.code, message: e.message ?? "" };
    }
  } catch {
    // not JSON
  }
  return undefined;
}
