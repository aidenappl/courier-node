import { describe, expect, it } from "vitest";
import { Courier, CourierError, isRateLimited, isSuppressed, isUnauthorized, isValidationError, VERSION } from "../src/index.js";
import { retryAfter } from "../src/client.js";
import pkg from "../package.json" with { type: "json" };

interface Call {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A fetch that answers from replies in order and records each call. */
function fakeFetch(...replies: Reply[]) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = init.headers as Record<string, string>;
    calls.push({ url, init, headers, body: init.body ? JSON.parse(init.body as string) : undefined });
    const r = replies.shift() ?? { status: 500 };
    if (r instanceof Error) throw r;
    const text = r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(text, { status: r.status, headers: r.headers });
  };
  return { fetch, calls };
}

function client(...replies: Reply[]) {
  const f = fakeFetch(...replies);
  const c = new Courier({ key: "crr_live_abc", baseUrl: "http://courier.test/", fetch: f.fetch });
  c.backoff = () => 1;
  return { c, calls: f.calls };
}

const sent = { batch_id: "b1", messages: [{ id: "m1", to: "sam@example.com", status: "queued" }] };

describe("send", () => {
  it("posts the message with auth, user agent and an idempotency key", async () => {
    const { c, calls } = client({ status: 202, body: sent });
    const res = await c.send({ from: "a@x.test", to: "sam@example.com", subject: "Hi {{n}}", text: "t", data: { n: 1 } });
    expect(res).toEqual(sent);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe("http://courier.test/v1/send");
    expect(call.init.method).toBe("POST");
    expect(call.headers.Authorization).toBe("Bearer crr_live_abc");
    expect(call.headers["Content-Type"]).toBe("application/json");
    expect(call.headers["User-Agent"]).toBe(`courier-node/${VERSION}`);
    expect(call.headers["Idempotency-Key"]).toMatch(/^courier-node-[0-9a-f]{32}$/);
    expect(call.body).toEqual({ from: "a@x.test", to: "sam@example.com", subject: "Hi {{n}}", text: "t", data: { n: 1 } });
  });

  it("serializes send_at dates as RFC 3339", async () => {
    const { c, calls } = client({ status: 202, body: sent });
    await c.send({ to: "a@x.test", text: "t", send_at: new Date("2026-12-24T09:00:00Z") });
    expect((calls[0]!.body as { send_at: string }).send_at).toBe("2026-12-24T09:00:00.000Z");
  });

  it("uses the caller's idempotency key", async () => {
    const { c, calls } = client({ status: 202, body: sent });
    await c.send({ to: "a@x.test", text: "t" }, { idempotencyKey: "order-42" });
    expect(calls[0]!.headers["Idempotency-Key"]).toBe("order-42");
  });

  it("refuses no recipients without a request", async () => {
    const { c, calls } = client();
    await expect(c.send({ text: "t" })).rejects.toMatchObject({ code: "no_recipients", status: 400 });
    await expect(c.send({ to: [], text: "t" })).rejects.toBeInstanceOf(CourierError);
    expect(calls).toHaveLength(0);
  });

  it("never sends personalizations", async () => {
    const { c, calls } = client({ status: 202, body: sent });
    await c.send({ to: "a@x.test", text: "t", personalizations: [{ to: "b@x.test" }] } as never);
    expect(calls[0]!.body).not.toHaveProperty("personalizations");
  });
});

describe("sendMany", () => {
  it("sends the personalizations", async () => {
    const { c, calls } = client({ status: 202, body: sent });
    await c.sendMany({ subject: "default", text: "hi {{who}}" }, [{ to: "a@x.test", data: { who: "a" } }, { to: ["b@x.test", { email: "c@x.test", name: "C" }] }]);
    expect(calls[0]!.body).toEqual({
      subject: "default",
      text: "hi {{who}}",
      personalizations: [{ to: "a@x.test", data: { who: "a" } }, { to: ["b@x.test", { email: "c@x.test", name: "C" }] }],
    });
  });

  it("needs a personalization", async () => {
    const { c } = client();
    await expect(c.sendMany({ text: "t" }, [])).rejects.toMatchObject({ code: "no_recipients" });
  });
});

describe("retries", () => {
  it("retries 5xx and network errors with the same idempotency key and body", async () => {
    const { c, calls } = client({ status: 502, body: "bad gateway" }, new TypeError("fetch failed"), { status: 202, body: sent });
    await expect(c.send({ to: "a@x.test", text: "t" })).resolves.toEqual(sent);
    expect(calls).toHaveLength(3);
    const keys = new Set(calls.map((x) => x.headers["Idempotency-Key"]));
    expect(keys.size).toBe(1);
    expect(new Set(calls.map((x) => x.init.body)).size).toBe(1);
  });

  it("honours Retry-After on 429", async () => {
    const { c, calls } = client({ status: 429, body: { error: { code: "rate_limited", message: "slow down" } }, headers: { "Retry-After": "0" } }, { status: 202, body: sent });
    await c.send({ to: "a@x.test", text: "t" });
    expect(calls).toHaveLength(2);
  });

  it("does not retry the daily limit", async () => {
    const { c, calls } = client({ status: 429, body: { error: { code: "daily_limit", message: "done for today" } } });
    const err = await c.send({ to: "a@x.test", text: "t" }).catch((e: unknown) => e);
    expect(isRateLimited(err)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("does not retry a 4xx", async () => {
    const { c, calls } = client({ status: 422, body: { error: { code: "domain_not_verified", message: "verify it" } } });
    const err = await c.send({ to: "a@x.test", text: "t" }).catch((e: unknown) => e);
    expect(isValidationError(err)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("gives up after maxRetries", async () => {
    const f = fakeFetch({ status: 503 }, { status: 503 }, { status: 503 }, { status: 503 });
    const c = new Courier({ key: "k", fetch: f.fetch, maxRetries: 1 });
    c.backoff = () => 1;
    await expect(c.app()).rejects.toMatchObject({ status: 503, code: "http_503" });
    expect(f.calls).toHaveLength(2);
  });

  it("maxRetries 0 disables retries", async () => {
    const f = fakeFetch({ status: 500 }, { status: 200, body: {} });
    const c = new Courier({ key: "k", fetch: f.fetch, maxRetries: 0 });
    await expect(c.app()).rejects.toBeInstanceOf(CourierError);
    expect(f.calls).toHaveLength(1);
  });

  it("times an attempt out and retries", async () => {
    let n = 0;
    const fetch = (_url: string, init: RequestInit) => {
      n++;
      if (n === 1) {
        return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      return Promise.resolve(new Response(JSON.stringify({ id: 1 }), { status: 200 }));
    };
    const c = new Courier({ key: "k", fetch, timeout: 20 });
    c.backoff = () => 1;
    await expect(c.app()).resolves.toEqual({ id: 1 });
    expect(n).toBe(2);
  });

  it("stops when the caller aborts", async () => {
    const ctl = new AbortController();
    const fetch = (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    const c = new Courier({ key: "k", fetch });
    const p = c.app({ signal: ctl.signal });
    ctl.abort();
    await expect(p).rejects.toMatchObject({ code: "aborted", status: 0 });
  });

  it("parses Retry-After", () => {
    expect(retryAfter(null)).toBe(0);
    expect(retryAfter("3")).toBe(3000);
    expect(retryAfter("600")).toBe(60_000);
    const now = Date.parse("2026-12-22T00:00:00Z");
    expect(retryAfter("Tue, 22 Dec 2026 00:00:05 GMT", now)).toBe(5000);
    expect(retryAfter("garbage")).toBe(0);
  });
});

describe("errors", () => {
  it("reads the envelope, request id and suppressed list", async () => {
    const { c } = client({
      status: 422,
      headers: { "X-Request-Id": "req-1" },
      body: { error: { code: "suppressed", message: "every recipient is suppressed", doc: "https://d", suppressed: [{ email: "a@x.test", reason: "bounce" }], batch_id: "b9" } },
    });
    const err = await c.send({ to: "a@x.test", text: "t" }).catch((e: unknown) => e);
    expect(isSuppressed(err)).toBe(true);
    expect(isValidationError(err)).toBe(false);
    const e = err as CourierError;
    expect(e.requestId).toBe("req-1");
    expect(e.suppressed).toEqual([{ email: "a@x.test", reason: "bounce" }]);
    expect(e.batchId).toBe("b9");
    expect(e.doc).toBe("https://d");
    expect(e.message).toContain("(request req-1)");
  });

  it("handles a non-envelope answer", async () => {
    const { c } = client({ status: 401, body: "<html>nope</html>" });
    const err = await c.app().catch((e: unknown) => e);
    expect(isUnauthorized(err)).toBe(true);
    expect(err).toMatchObject({ code: "http_401", message: "courier: 401 http_401: <html>nope</html>" });
  });

  it("refuses with no key", async () => {
    const f = fakeFetch();
    const old = process.env.COURIER_KEY;
    delete process.env.COURIER_KEY;
    try {
      const err = await new Courier({ fetch: f.fetch }).app().catch((e: unknown) => e);
      expect(isUnauthorized(err)).toBe(true);
      expect(f.calls).toHaveLength(0);
    } finally {
      if (old !== undefined) process.env.COURIER_KEY = old;
    }
  });
});

describe("other calls", () => {
  it("validate posts the email and group", async () => {
    const v = { email: "a@gmial.com", result: "risky", suggestion: "a@gmail.com", suppressed: false, disposable: false, mx: true };
    const { c, calls } = client({ status: 200, body: v });
    await expect(c.validate("a@gmial.com", { group: "news" })).resolves.toEqual(v);
    expect(calls[0]!.url).toBe("http://courier.test/v1/validate");
    expect(calls[0]!.body).toEqual({ email: "a@gmial.com", group: "news" });
    expect(calls[0]!.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("resubscribe posts the email and group, no idempotency key", async () => {
    const r = { email: "a@example.org", group: "newsletter", removed: 1, suppressed: null };
    const { c, calls } = client({ status: 200, body: r });
    await expect(c.resubscribe("a@example.org", { group: "newsletter" })).resolves.toEqual(r);
    expect(calls[0]!.url).toBe("http://courier.test/v1/suppressions/resubscribe");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.body).toEqual({ email: "a@example.org", group: "newsletter" });
    expect(calls[0]!.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("resubscribe without a group lifts the app-wide unsubscribe", async () => {
    const { c, calls } = client({ status: 200, body: { email: "b@example.org", group: "", removed: 0, suppressed: "bounce" } });
    const r = await c.resubscribe("b@example.org");
    expect(r.suppressed).toBe("bounce");
    expect(calls[0]!.body).toEqual({ email: "b@example.org" });
  });

  it("message escapes the id", async () => {
    const { c, calls } = client({ status: 200, body: { id: "a/b" } });
    await c.message("a/b");
    expect(calls[0]!.url).toBe("http://courier.test/v1/messages/a%2Fb");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.body).toBeUndefined();
  });
});

describe("the key", () => {
  it("reads COURIER_KEY", async () => {
    const old = process.env.COURIER_KEY;
    process.env.COURIER_KEY = "crr_test_env";
    try {
      const f = fakeFetch({ status: 200, body: {} });
      await new Courier({ fetch: f.fetch }).app();
      expect(f.calls[0]!.headers.Authorization).toBe("Bearer crr_test_env");
    } finally {
      if (old === undefined) delete process.env.COURIER_KEY;
      else process.env.COURIER_KEY = old;
    }
  });

  it("never prints", () => {
    const c = new Courier({ key: "crr_live_secretsecret" });
    expect(String(c)).not.toContain("secret");
    expect(JSON.stringify(c)).not.toContain("secret");
    expect(String(c)).toContain("crr_live_[redacted]");
  });

  it("VERSION matches package.json", () => {
    expect(VERSION).toBe(pkg.version);
  });
});
