import { createHmac, timingSafeEqual } from "node:crypto";

/** The subset of the WhatsApp Cloud API webhook payload Awaaz uses. */
export interface WebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        messaging_product?: string;
        metadata?: { display_phone_number?: string; phone_number_id?: string };
        contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
        messages?: Array<{
          from?: string;
          id?: string;
          timestamp?: string;
          type?: string;
          text?: { body?: string };
          audio?: { id?: string; mime_type?: string; voice?: boolean };
        }>;
        statuses?: unknown[];
      };
    }>;
  }>;
}

export interface InboundMessage {
  waMessageId: string;
  waPhoneNumberId: string | null;
  fromPhone: string;
  profileName: string | null;
  kind: "audio" | "text" | "other";
  text: string | null;
  mediaId: string | null;
  mediaMime: string | null;
  timestamp: Date;
}

/** Flattens a webhook payload into the messages it carries (status updates are ignored). */
export function parseWebhook(payload: WebhookPayload): InboundMessage[] {
  const out: InboundMessage[] = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value?.messages) continue;
      const names = new Map((value.contacts ?? []).map((c) => [c.wa_id ?? "", c.profile?.name ?? null]));
      for (const m of value.messages) {
        if (!m.id || !m.from) continue;
        const kind = m.type === "audio" ? "audio" : m.type === "text" ? "text" : "other";
        out.push({
          waMessageId: m.id,
          waPhoneNumberId: value.metadata?.phone_number_id ?? null,
          fromPhone: m.from,
          profileName: names.get(m.from) ?? null,
          kind,
          text: m.text?.body ?? null,
          mediaId: m.audio?.id ?? null,
          mediaMime: m.audio?.mime_type ?? null,
          timestamp: m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date(),
        });
      }
    }
  }
  return out;
}

/** Verifies Meta's X-Hub-Signature-256 header (HMAC-SHA256 of the raw body with the app secret). */
export function verifySignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  const given = Buffer.from(header.slice("sha256=".length), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function signBody(rawBody: Buffer | string, appSecret: string): string {
  return `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
}
