import Fastify, { type FastifyInstance } from "fastify";
import type { Db } from "./db/client.js";
import { messages } from "./db/schema.js";
import type { JobQueue } from "./queue/queue.js";
import { parseWebhook, verifySignature, type WebhookPayload } from "./whatsapp/webhook.js";

export interface AppOptions {
  db: Db;
  queue: JobQueue;
  verifyToken?: string;
  /** When set, every POST must carry a valid X-Hub-Signature-256. Required in production. */
  appSecret?: string;
  logger?: boolean;
}

export function buildApp(opts: AppOptions): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 1024 * 1024 });

  // Keep the raw bytes: the signature is computed over the exact body Meta sent.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  app.get("/health", async () => ({ ok: true }));

  // Meta's one-time verification handshake when the webhook URL is registered.
  app.get<{ Querystring: Record<string, string> }>("/webhook", async (req, reply) => {
    const q = req.query;
    if (q["hub.mode"] === "subscribe" && opts.verifyToken && q["hub.verify_token"] === opts.verifyToken) {
      return reply.type("text/plain").send(q["hub.challenge"] ?? "");
    }
    return reply.code(403).send("Forbidden");
  });

  app.post("/webhook", async (req, reply) => {
    const raw = req.body as Buffer;
    if (opts.appSecret && !verifySignature(raw, req.headers["x-hub-signature-256"] as string | undefined, opts.appSecret)) {
      return reply.code(401).send({ error: "invalid signature" });
    }
    let payload: WebhookPayload;
    try {
      payload = JSON.parse(raw.toString("utf8")) as WebhookPayload;
    } catch {
      return reply.code(400).send({ error: "invalid json" });
    }

    for (const m of parseWebhook(payload)) {
      // Meta retries deliveries: the unique wa_message_id makes repeats a no-op.
      const [row] = await opts.db
        .insert(messages)
        .values({
          waMessageId: m.waMessageId,
          waPhoneNumberId: m.waPhoneNumberId,
          fromPhone: m.fromPhone,
          profileName: m.profileName,
          kind: m.kind,
          text: m.text,
          mediaId: m.mediaId,
          mediaMime: m.mediaMime,
          receivedAt: m.timestamp,
        })
        .onConflictDoNothing({ target: messages.waMessageId })
        .returning({ id: messages.id });
      if (row) await opts.queue.enqueue(row.id);
    }
    // Always 200 quickly; processing happens in the worker.
    return reply.code(200).send({ ok: true });
  });

  return app;
}
