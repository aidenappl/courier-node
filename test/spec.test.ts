// The types mirror the API's OpenAPI description, checked in from
// https://courier.appleby.cloud/v1/openapi.json as test/openapi.json
// (refresh it with `npm run spec`). For each schema the test lists the
// type's fields and its required fields; the compiler checks the lists are
// exactly the type's keys (typecheck covers test/), and this test checks
// they are exactly the spec's. A field renamed, added or dropped on either
// side, or a required one turned optional, fails.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type {
  App,
  Attachment,
  Body,
  ErrorDetail,
  EventData,
  MessageRecord,
  Personalization,
  Recipient,
  SendRequest,
  SendResult,
  SentMessage,
  SuppressedAddress,
  Tracking,
  Validation,
} from "../src/index.js";

type RequiredKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T];

/** Missing keys turn into a type error naming them. */
type Exhaustive<All, K extends readonly PropertyKey[]> = [Exclude<All, K[number]>] extends [never] ? unknown : { missing: Exclude<All, K[number]> };

function fields<T>() {
  return <const F extends readonly (keyof T & string)[], const R extends readonly (RequiredKeys<T> & string)[]>(
    all: F & Exhaustive<keyof T, F>,
    required: R & Exhaustive<RequiredKeys<T>, R>,
  ) => ({ all: [...all] as string[], required: [...required] as string[] });
}

const mirrors: Record<string, { all: string[]; required: string[] }> = {
  SendRequest: fields<SendRequest>()(
    ["from", "from_name", "to", "personalizations", "subject", "html", "text", "template", "version", "data", "group", "reply_to", "headers", "tags", "metadata", "send_at", "attachments", "sandbox", "tracking"],
    [],
  ),
  "SendRequest.tracking": fields<Tracking>()(["opens", "clicks"], []),
  Recipient: fields<Recipient>()(["email", "name", "data", "subject", "headers", "metadata"], ["email"]),
  Personalization: fields<Personalization>()(["to", "data", "subject", "headers", "metadata"], ["to"]),
  Attachment: fields<Attachment>()(["filename", "content_type", "content", "content_id", "inline"], ["filename", "content"]),
  SendResult: fields<SendResult>()(["batch_id", "messages"], ["batch_id", "messages"]),
  SentMessage: fields<SentMessage>()(["id", "to", "status", "reason"], ["to", "status"]),
  Validation: fields<Validation>()(
    ["email", "result", "reason", "suggestion", "suppressed", "disposable", "mx"],
    ["email", "result", "suppressed", "disposable", "mx"],
  ),
  SuppressedAddress: fields<SuppressedAddress>()(["email", "reason"], ["email", "reason"]),
  ErrorDetail: fields<ErrorDetail>()(["code", "message", "doc", "suppressed", "batch_id"], ["code", "message"]),
  App: fields<App>()(
    ["id", "org_id", "slug", "name", "mode", "paused_reason", "default_from", "tracking_opens", "tracking_clicks", "daily_limit", "minute_limit", "created_at"],
    ["id", "org_id", "slug", "name", "mode"],
  ),
  Event: fields<EventData>()(
    ["id", "message_id", "type", "recipient", "code", "enhanced_code", "detail", "mx", "classification", "occurred_at"],
    ["id", "type", "occurred_at"],
  ),
  Body: fields<Body>()(["from_name", "to_name", "reply_to", "headers", "html", "text", "attachments"], []),
  Message: fields<MessageRecord>()(
    [
      "id", "app_id", "app", "batch_id", "from", "to", "subject", "template_id", "template_version", "group_id", "tags", "metadata", "status",
      "status_detail", "source", "egress", "send_at", "injected_at", "delivered_at", "opened_at", "clicked_at", "open_count", "click_count",
      "created_at", "events", "body",
    ],
    ["id", "batch_id", "from", "to", "subject", "status", "source", "send_at", "created_at"],
  ),
};

interface Schema {
  properties?: Record<string, { enum?: string[] }>;
  required?: string[];
}

const raw = readFileSync(new URL("./openapi.json", import.meta.url), "utf8");
const doc = JSON.parse(raw) as { openapi: string; components: { schemas: Record<string, Schema> } };
const schemas = doc.components.schemas;
schemas["SendRequest.tracking"] = schemas.SendRequest!.properties!.tracking as Schema;

const sorted = (xs: string[] | undefined) => [...(xs ?? [])].sort();

describe("types match the OpenAPI spec", () => {
  it("is OpenAPI 3.1", () => {
    expect(doc.openapi).toMatch(/^3\.1/);
  });

  for (const [name, mirror] of Object.entries(mirrors)) {
    it(name, () => {
      const s = schemas[name];
      expect(s, `schema ${name} is not in the spec`).toBeDefined();
      expect(sorted(mirror.all), "fields").toEqual(sorted(Object.keys(s!.properties ?? {})));
      expect(sorted(mirror.required), "required fields").toEqual(sorted(s!.required));
    });
  }

  it("names the error codes the helpers rely on", () => {
    for (const code of ["suppressed", "rate_limited", "daily_limit"]) {
      expect(raw.includes(`"${code}"`) || raw.includes("`" + code + "`"), code).toBe(true);
    }
  });

  it("enums match", () => {
    const sent: SentMessage["status"][] = ["queued", "suppressed", "shadowed", "captured", "rejected"];
    expect(sorted(schemas.SentMessage!.properties!.status!.enum)).toEqual(sorted(sent));
    const ev: EventData["type"][] = ["delivered", "deferred", "bounced", "expired", "failed", "complained", "opened", "clicked", "relayed"];
    expect(sorted(schemas.Event!.properties!.type!.enum)).toEqual(sorted(ev));
    const st: MessageRecord["status"][] = ["queued", "injected", "deferred", "delivered", "bounced", "expired", "failed", "suppressed", "shadowed", "complained", "captured"];
    expect(sorted(schemas.Message!.properties!.status!.enum)).toEqual(sorted(st));
    const mode: App["mode"][] = ["live", "shadow", "paused"];
    expect(sorted(schemas.App!.properties!.mode!.enum)).toEqual(sorted(mode));
  });
});
