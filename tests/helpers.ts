import { buildApp } from "../src/app.js";
import { openDatabase, type Database } from "../src/db/client.js";
import { TemplateReplyComposer } from "../src/nlu/fallback-composer.js";
import { action, type Action, type Language, type Understanding } from "../src/nlu/schema.js";
import type { ExtractInput, IntentExtractor } from "../src/nlu/types.js";
import { handleMessage, type PipelineDeps } from "../src/pipeline/handle-message.js";
import { InlineQueue } from "../src/queue/queue.js";
import { FakeSpeechToText, FakeTextToSpeech, fakeVoiceNote } from "../src/speech/fake.js";
import { FakeMessenger } from "../src/whatsapp/messenger.js";
import { signBody, type WebhookPayload } from "../src/whatsapp/webhook.js";

export const APP_SECRET = "test-app-secret";
export const VERIFY_TOKEN = "test-verify-token";
export const SHARED_NUMBER = "PNID_SHARED";

/** Stands in for Claude: returns a pre-scripted understanding for each transcript. */
export class ScriptedExtractor implements IntentExtractor {
  private readonly script = new Map<string, Understanding>();
  public readonly calls: ExtractInput[] = [];

  when(transcript: string, actions: Array<Partial<Action> & { type: Action["type"] }>, opts: { language?: Language; ask?: string } = {}) {
    this.script.set(transcript, {
      language: opts.language ?? "ur",
      understood: transcript,
      actions: actions.map(action),
      clarification_question: opts.ask ?? null,
    });
    return this;
  }

  async extract(input: ExtractInput): Promise<Understanding> {
    this.calls.push(input);
    return this.script.get(input.transcript) ?? { language: "ur", understood: "unknown", actions: [action({ type: "help" })], clarification_question: null };
  }
}

const silentLog = { info() {}, warn() {}, error() {} };

export interface Harness {
  database: Database;
  deps: PipelineDeps;
  messenger: FakeMessenger;
  tts: FakeTextToSpeech;
  extractor: ScriptedExtractor;
  app: ReturnType<typeof buildApp>;
  queue: InlineQueue;
  clock: { now: Date };
  /** Sends a voice note through the real webhook and waits for processing. Returns the text reply. */
  voice(from: string, transcript: string, opts?: { to?: string; name?: string }): Promise<string>;
  text(from: string, body: string, opts?: { to?: string }): Promise<string>;
  postWebhook(payload: WebhookPayload, signature?: string): Promise<{ statusCode: number }>;
  close(): Promise<void>;
}

export async function createHarness(overrides: Partial<PipelineDeps> = {}): Promise<Harness> {
  const database = await openDatabase({ migrate: true });
  const messenger = new FakeMessenger();
  const tts = new FakeTextToSpeech();
  const extractor = new ScriptedExtractor();
  const clock = { now: new Date("2026-11-22T09:00:00Z") }; // 14:00 Pakistan time
  const composer = new TemplateReplyComposer();
  const deps: PipelineDeps = {
    db: database.db,
    messenger,
    stt: new FakeSpeechToText(),
    tts,
    extractor,
    composer,
    fallbackComposer: composer,
    settings: { allowSelfSignup: true, undoWindowSeconds: 900, defaultPhoneNumberId: SHARED_NUMBER, templates: {
        taskAssigned: "task_assigned",
        taskUpdate: "task_update",
        taskReminder: "task_reminder",
        dailySummary: "daily_summary",
        paymentReminder: "payment_reminder",
      },
      templateLanguage: "ur",
      rateLimit: { messages: 30, windowSeconds: 600 },
      maxAudioBytes: 3_000_000,
      templatesEnabled: true,
    },
    now: () => clock.now,
    log: silentLog,
    ...overrides,
  };
  const queue = new InlineQueue((id, final) => handleMessage(deps, id, final), 1);
  const app = buildApp({ db: database.db, queue, appSecret: APP_SECRET, verifyToken: VERIFY_TOKEN });
  let seq = 0;

  async function postWebhook(payload: WebhookPayload, signature?: string) {
    const body = JSON.stringify(payload);
    const res = await app.inject({
      method: "POST",
      url: "/webhook",
      headers: { "content-type": "application/json", "x-hub-signature-256": signature ?? signBody(body, APP_SECRET) },
      payload: body,
    });
    await queue.drain();
    return { statusCode: res.statusCode };
  }

  function lastTextTo(phone: string): string {
    const texts = messenger.to(phone).filter((m) => m.kind === "text");
    return texts[texts.length - 1]?.body ?? "";
  }

  async function send(from: string, message: Record<string, unknown>, to: string, name?: string) {
    seq += 1;
    clock.now = new Date(clock.now.getTime() + 1000);
    await postWebhook(
      inboundPayload({ to, from, name, message: { id: `wamid.in.${seq}`, timestamp: String(Math.floor(clock.now.getTime() / 1000)), ...message } }),
    );
    return lastTextTo(from);
  }

  return {
    database,
    deps,
    messenger,
    tts,
    extractor,
    app,
    queue,
    clock,
    postWebhook,
    voice: (from, transcript, opts = {}) => {
      const mediaId = `media.${seq + 1}`;
      messenger.media.set(mediaId, fakeVoiceNote(transcript));
      return send(from, { type: "audio", audio: { id: mediaId, mime_type: "audio/ogg; codecs=opus", voice: true } }, opts.to ?? SHARED_NUMBER, opts.name);
    },
    text: (from, body, opts = {}) => send(from, { type: "text", text: { body } }, opts.to ?? SHARED_NUMBER),
    close: async () => {
      await queue.close();
      await app.close();
      await database.close();
    },
  };
}

export function inboundPayload(p: { to: string; from: string; name?: string; message: Record<string, unknown> }): WebhookPayload {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA_ID",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "923000000000", phone_number_id: p.to },
              contacts: [{ wa_id: p.from, profile: { name: p.name ?? "Test User" } }],
              messages: [{ from: p.from, ...p.message } as never],
            },
          },
        ],
      },
    ],
  };
}
