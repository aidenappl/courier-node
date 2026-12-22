// Types mirror Courier's OpenAPI description (/v1/openapi.json, checked in
// as test/openapi.json). test/spec.test.ts fails when a field is added,
// renamed or dropped on either side, or a required field turns optional.
// Fields the spec marks required are required here; nullable ones are
// `?: T | null`.

/** A JSON object: template data, metadata. */
export type JsonObject = { [key: string]: unknown };

/** One addressee; data, subject, headers and metadata override the message's (spec: Recipient). */
export interface Recipient {
  email: string;
  name?: string;
  data?: JsonObject;
  subject?: string;
  headers?: Record<string, string>;
  metadata?: JsonObject;
}

/** One address ("sam@example.com" or "Sam <sam@example.com>"), a recipient, or a list of either (spec: Addresses). */
export type Addresses = string | Recipient | Array<string | Recipient>;

/** Recipients sharing data, subject, headers and metadata, for sendMany (spec: Personalization). */
export interface Personalization {
  to: Addresses;
  data?: JsonObject;
  subject?: string;
  headers?: Record<string, string>;
  metadata?: JsonObject;
}

/** A file; content is base64. Attachments total at most 20 MB decoded (spec: Attachment). */
export interface Attachment {
  filename: string;
  content_type?: string;
  content: string;
  /** Makes an inline image, referenced as cid:<content_id>. */
  content_id?: string;
  inline?: boolean;
}

/** Per-send override of the app's open and click tracking; omit a field to use the app's setting (spec: SendRequest.tracking). */
export interface Tracking {
  /** Add the open pixel. */
  opens?: boolean;
  /** Rewrite http(s) links through the click redirect (never mailto: or unsubscribe links). */
  clicks?: boolean;
}

/** The body of POST /v1/send (spec: SendRequest). */
export interface SendRequest {
  /** On a domain granted to the app; omitted uses the app's default_from. */
  from?: string;
  from_name?: string;
  to?: Addresses;
  personalizations?: Personalization[];
  subject?: string;
  html?: string;
  text?: string;
  /** A template slug; replaces html and text. */
  template?: string;
  /** Template version; omitted or 0 is the published one. */
  version?: number;
  data?: JsonObject;
  /** An unsubscribe group slug (default: the template's). */
  group?: string;
  reply_to?: string;
  headers?: Record<string, string>;
  tags?: string[];
  metadata?: JsonObject;
  /** Schedule the send, up to 72 hours ahead (a Date or an RFC 3339 string). */
  send_at?: string | Date;
  attachments?: Attachment[];
  /** Validate and record without sending: messages end "shadowed". */
  sandbox?: boolean;
  tracking?: Tracking;
}

/** What send takes: a SendRequest with recipients in `to`. */
export type Message = Omit<SendRequest, "personalizations">;

export type SentStatus = "queued" | "suppressed" | "shadowed" | "captured" | "rejected";

/** One recipient's outcome (spec: SentMessage). id is absent for a rejected recipient. */
export interface SentMessage {
  id?: string;
  to: string;
  status: SentStatus;
  reason?: string;
}

/** A send's answer (spec: SendResult). */
export interface SendResult {
  batch_id: string;
  messages: SentMessage[];
}

/** validate's answer (spec: Validation). */
export interface Validation {
  email: string;
  result: "valid" | "risky" | "invalid";
  reason?: string;
  suggestion?: string;
  suppressed: boolean;
  disposable: boolean;
  mx: boolean;
}

export type SuppressionReason = "bounce" | "complaint" | "unsubscribe" | "manual" | "import";

/** The answer to `resubscribe`. */
export interface Resubscribed {
  email: string;
  group: string;
  /** Unsubscribe rows removed (0 or 1). */
  removed: number;
  /** Why the address is still suppressed for the group, or null when it can be sent to. */
  suppressed: SuppressionReason | null;
}

/** A suppressed recipient (spec: SuppressedAddress). */
export interface SuppressedAddress {
  email: string;
  reason: SuppressionReason;
}

/** The refusal envelope's detail (spec: ErrorDetail). */
export interface ErrorDetail {
  code: string;
  message: string;
  doc?: string;
  suppressed?: SuppressedAddress[];
  batch_id?: string;
}

/** The app a key acts on (spec: App). */
export interface App {
  id: number;
  org_id: number;
  slug: string;
  name: string;
  mode: "live" | "shadow" | "paused";
  paused_reason?: string | null;
  default_from?: string | null;
  tracking_opens?: boolean;
  tracking_clicks?: boolean;
  daily_limit?: number;
  minute_limit?: number;
  created_at?: string;
}

export type EventType =
  | "delivered"
  | "deferred"
  | "bounced"
  | "expired"
  | "failed"
  | "complained"
  | "opened"
  | "clicked"
  | "relayed";

/**
 * A delivery event (spec: Event). For opened the detail is the user agent,
 * for clicked the URL; classification "machine:<why>" marks an automated
 * open or click.
 */
export interface EventData {
  id: string;
  message_id?: string | null;
  type: EventType;
  recipient?: string | null;
  code?: number | null;
  enhanced_code?: string | null;
  detail?: string | null;
  mx?: string | null;
  classification?: string | null;
  occurred_at: string;
}

/** A message's rendered content, kept 30 days (spec: Body). */
export interface Body {
  from_name?: string;
  to_name?: string;
  reply_to?: string;
  headers?: Record<string, string>;
  html?: string;
  text?: string;
  attachments?: Attachment[];
}

export type MessageStatus =
  | "queued"
  | "injected"
  | "deferred"
  | "delivered"
  | "bounced"
  | "expired"
  | "failed"
  | "suppressed"
  | "shadowed"
  | "complained"
  | "captured";

/** A stored message, one recipient's (spec: Message). */
export interface MessageRecord {
  id: string;
  app_id?: number;
  app?: string;
  batch_id: string;
  from: string;
  to: string;
  subject: string;
  template_id?: number | null;
  template_version?: number | null;
  group_id?: number | null;
  tags?: string[] | null;
  metadata?: JsonObject | null;
  status: MessageStatus;
  status_detail?: string | null;
  source: string;
  egress?: string;
  send_at: string;
  injected_at?: string | null;
  delivered_at?: string | null;
  /** First open, with tracking on. */
  opened_at?: string | null;
  /** First click, with tracking on. */
  clicked_at?: string | null;
  /** Includes machine opens (Apple Mail Privacy Protection, image proxies). */
  open_count?: number;
  click_count?: number;
  created_at: string;
  events?: EventData[];
  body?: Body;
}
