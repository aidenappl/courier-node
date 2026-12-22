import { randomBytes } from "node:crypto";
import { CourierError, errorFrom } from "./errors.js";
import type { App, Message, MessageRecord, Personalization, Resubscribed, SendRequest, SendResult, Validation } from "./types.js";
import { VERSION } from "./version.js";

/** Courier's public origin. */
export const DEFAULT_BASE_URL = "https://courier.appleby.cloud";
/** Per-attempt timeout, in milliseconds. */
export const DEFAULT_TIMEOUT = 30_000;
/** Retries after a 429, a 5xx or a network error (so 3 attempts). */
export const DEFAULT_MAX_RETRIES = 2;
/** The longest Retry-After honoured, in milliseconds. */
const MAX_RETRY_AFTER = 60_000;

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface CourierOptions {
  /** A crr_live_ or crr_test_ server key. Default: process.env.COURIER_KEY. */
  key?: string;
  /** Another Courier, e.g. a dev API ("http://localhost:8110"). */
  baseUrl?: string;
  /** Bounds each attempt, in milliseconds (default 30 000). The call's signal bounds the whole call. */
  timeout?: number;
  /** Retries after a 429, a 5xx or a network error (default 2). 0 disables them. */
  maxRetries?: number;
  /** The fetch to send with (default globalThis.fetch). */
  fetch?: FetchFn;
}

export interface CallOptions {
  /** Ends the call, retries included. */
  signal?: AbortSignal;
}

export interface SendOptions extends CallOptions {
  /**
   * Identifies the send: a repeat with the same key gets the first answer
   * back for 24 hours. Default: one generated per call, reused across that
   * call's retries, so a retried send is never sent twice.
   */
  idempotencyKey?: string;
}

interface Attempt {
  method: string;
  path: string;
  body?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

type AttemptResult = { ok: true; value: unknown } | { ok: false; error: CourierError; retry: boolean; wait: number };

/**
 * Calls Courier's /v1 API with one app's server key.
 *
 *     const courier = new Courier(); // reads COURIER_KEY
 *     await courier.send({ from: "Ledger <hello@ledger.appleby.cloud>", to: "sam@example.com",
 *       subject: "Welcome, {{name}}", html: "<p>Hi {{name}}</p>", data: { name: "Sam" } });
 */
export class Courier {
  readonly #key: string;
  readonly baseUrl: string;
  readonly timeout: number;
  readonly maxRetries: number;
  readonly #fetch: FetchFn;
  /** The delay before retry n (0-based) when the answer names none; tests shorten it. */
  backoff: (n: number) => number = defaultBackoff;

  constructor(opts: CourierOptions = {}) {
    this.#key = opts.key || envKey();
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeout = opts.timeout ?? DEFAULT_TIMEOUT;
    this.maxRetries = opts.maxRetries !== undefined && opts.maxRetries >= 0 ? opts.maxRetries : DEFAULT_MAX_RETRIES;
    this.#fetch = opts.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /**
   * Sends msg to msg.to, one message per recipient. A suppressed recipient
   * comes back with status "suppressed"; when every recipient is suppressed
   * it throws a CourierError matching isSuppressed, listing them.
   */
  async send(msg: Message, opts: SendOptions = {}): Promise<SendResult> {
    if (msg.to === undefined || (Array.isArray(msg.to) && msg.to.length === 0)) {
      throw noRecipients("send needs to; use sendMany for personalizations");
    }
    const body: SendRequest = { ...msg };
    delete (body as { personalizations?: unknown }).personalizations;
    return this.#send(body, opts);
  }

  /**
   * Sends msg once per personalization: each names its recipients and the
   * data, subject, headers and metadata they get instead of msg's. msg.to,
   * if set, are sent the shared content too. 1 to 1000 recipients in all.
   */
  async sendMany(msg: Message, personalizations: Personalization[], opts: SendOptions = {}): Promise<SendResult> {
    if (personalizations.length === 0) {
      throw noRecipients("sendMany needs at least one personalization");
    }
    return this.#send({ ...msg, personalizations }, opts);
  }

  async #send(body: SendRequest, opts: SendOptions): Promise<SendResult> {
    const idempotencyKey = opts.idempotencyKey || newIdempotencyKey();
    return (await this.#call({ method: "POST", path: "/v1/send", body: JSON.stringify(body), idempotencyKey, signal: opts.signal })) as SendResult;
  }

  /** Checks an address without sending: syntax, a likely typo, disposable domains, MX and the app's (and group's) suppressions. */
  async validate(email: string, opts: CallOptions & { group?: string } = {}): Promise<Validation> {
    const body = JSON.stringify(opts.group ? { email, group: opts.group } : { email });
    return (await this.#call({ method: "POST", path: "/v1/validate", body, signal: opts.signal })) as Validation;
  }

  /**
   * Lifts the app's unsubscribe for an address when the person opts in again (a confirmed
   * newsletter sign-up, a notification setting turned back on): in `group`, or the app-wide
   * unsubscribe without one. Bounces, complaints and manual blocks are never lifted;
   * `suppressed` says whether the address is still blocked for the group and why.
   */
  async resubscribe(email: string, opts: CallOptions & { group?: string } = {}): Promise<Resubscribed> {
    const body = JSON.stringify(opts.group ? { email, group: opts.group } : { email });
    return (await this.#call({ method: "POST", path: "/v1/suppressions/resubscribe", body, signal: opts.signal })) as Resubscribed;
  }

  /** The app the key acts on: a cheap way to check a key. */
  async app(opts: CallOptions = {}): Promise<App> {
    return (await this.#call({ method: "GET", path: "/v1/app", signal: opts.signal })) as App;
  }

  /** One message with its delivery events and body. */
  async message(id: string, opts: CallOptions = {}): Promise<MessageRecord> {
    const path = "/v1/messages/" + encodeURIComponent(id);
    return (await this.#call({ method: "GET", path, signal: opts.signal })) as MessageRecord;
  }

  /** Keeps the key out of logs. */
  toString(): string {
    return `Courier{${this.baseUrl}, key ${redact(this.#key)}}`;
  }

  toJSON(): object {
    return { baseUrl: this.baseUrl, key: redact(this.#key) };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  /** One call, retried on 429 (not daily_limit), 5xx and network errors with the same body and Idempotency-Key. */
  async #call(a: Attempt): Promise<unknown> {
    if (!this.#key) {
      throw new CourierError({ status: 401, code: "unauthorized", message: "no key: pass one to new Courier or set COURIER_KEY" });
    }
    for (let attempt = 0; ; attempt++) {
      const res = await this.#attempt(a);
      if (res.ok) return res.value;
      if (!res.retry || attempt >= this.maxRetries) throw res.error;
      await sleep(res.wait > 0 ? res.wait : this.backoff(attempt), a.signal, res.error);
    }
  }

  async #attempt(a: Attempt): Promise<AttemptResult> {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(a.signal?.reason);
    if (a.signal?.aborted) return { ok: false, error: aborted(a.signal.reason), retry: false, wait: 0 };
    a.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = this.timeout > 0 ? setTimeout(() => ctl.abort(new TimeoutMarker()), this.timeout) : undefined;
    try {
      const res = await this.#fetch(this.baseUrl + a.path, { method: a.method, headers: this.#headers(a), body: a.body, signal: ctl.signal });
      const text = await res.text();
      return answer(res, text);
    } catch (err) {
      return failure(err, ctl.signal, a);
    } finally {
      clearTimeout(timer);
      a.signal?.removeEventListener("abort", onAbort);
    }
  }

  #headers(a: Attempt): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: "Bearer " + this.#key,
      Accept: "application/json",
      "User-Agent": `courier-node/${VERSION}`,
    };
    if (a.body !== undefined) h["Content-Type"] = "application/json";
    if (a.idempotencyKey) h["Idempotency-Key"] = a.idempotencyKey;
    return h;
  }
}

class TimeoutMarker extends Error {}

function answer(res: Response, text: string): AttemptResult {
  if (res.ok) {
    if (text === "") return { ok: true, value: undefined };
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (cause) {
      const error = new CourierError({ status: res.status, code: "bad_response", message: "decoding the answer failed", cause });
      return { ok: false, error, retry: false, wait: 0 };
    }
  }
  const error = errorFrom(res.status, res.statusText, res.headers.get("x-request-id") ?? undefined, text);
  // A daily limit won't lift within the retries; a per-minute one will.
  const retry = (res.status === 429 && error.code !== "daily_limit") || res.status >= 500;
  return { ok: false, error, retry, wait: retryAfter(res.headers.get("retry-after")) };
}

function failure(err: unknown, signal: AbortSignal, a: Attempt): AttemptResult {
  if (a.signal?.aborted) return { ok: false, error: aborted(a.signal.reason), retry: false, wait: 0 };
  const timedOut = signal.aborted && signal.reason instanceof TimeoutMarker;
  const code = timedOut ? "timeout" : "network_error";
  const message = timedOut ? `${a.method} ${a.path} timed out` : `${a.method} ${a.path}: ${String((err as Error)?.message ?? err)}`;
  return { ok: false, error: new CourierError({ status: 0, code, message, cause: err }), retry: true, wait: 0 };
}

function aborted(reason: unknown): CourierError {
  return new CourierError({ status: 0, code: "aborted", message: "the call was aborted", cause: reason });
}

function noRecipients(message: string): CourierError {
  return new CourierError({ status: 400, code: "no_recipients", message });
}

/** Parses Retry-After (seconds or an HTTP date) into milliseconds, capped at a minute. */
export function retryAfter(v: string | null, now = Date.now()): number {
  if (!v) return 0;
  const trimmed = v.trim();
  let ms = 0;
  if (/^\d+$/.test(trimmed)) {
    ms = Number(trimmed) * 1000;
  } else {
    const t = Date.parse(trimmed);
    if (!Number.isNaN(t)) ms = t - now;
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER);
}

/** 500 ms, 1 s, 2 s, ... capped at 8 s, with up to 25% jitter. */
export function defaultBackoff(n: number): number {
  const d = Math.min(500 * 2 ** n, 8000);
  return d + Math.floor(Math.random() * (d / 4 + 1));
}

function sleep(ms: number, signal: AbortSignal | undefined, last: CourierError): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(last);
    const onAbort = () => {
      clearTimeout(t);
      reject(last);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function newIdempotencyKey(): string {
  return "courier-node-" + randomBytes(16).toString("hex");
}

function envKey(): string {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.COURIER_KEY ?? "";
}

function redact(key: string): string {
  if (key === "") return "(none)";
  for (const p of ["crr_live_", "crr_test_"]) {
    if (key.startsWith(p)) return p + "[redacted]";
  }
  return "[redacted]";
}
