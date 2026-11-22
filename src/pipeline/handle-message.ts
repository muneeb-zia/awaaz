import { and, desc, eq, gte, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { members, messages, outboundMessages, pendingNotifications, type Business, type Member, type Message } from "../db/schema.js";
import { listParties } from "../domain/ledger.js";
import { openTasks } from "../domain/tasks.js";
import { createBusiness, listMembers, resolveSender, touchInbound } from "../domain/tenants.js";
import { HELP_TEXT } from "../nlu/fallback-composer.js";
import type { Language, Understanding } from "../nlu/schema.js";
import type { ActionResult, ConversationTurn, IntentExtractor, ReplyComposer } from "../nlu/types.js";
import type { SpeechToText, TextToSpeech } from "../speech/types.js";
import { describeNowPkt } from "../util/time.js";
import type { Messenger } from "../whatsapp/messenger.js";
import { executeActions, type Notification, type TemplateKey } from "./executor.js";

export interface PipelineSettings {
  allowSelfSignup: boolean;
  undoWindowSeconds: number;
  defaultPhoneNumberId: string | null;
  /** Approved WhatsApp template names used outside the 24-hour window and for customers. */
  templates: Record<TemplateKey, string>;
  templateLanguage: string;
  /** Per-sender flood protection (protects cost and the business's WhatsApp quality rating). */
  rateLimit: { messages: number; windowSeconds: number };
  maxAudioBytes: number;
  /**
   * Paid WhatsApp templates allowed? When false, notifications for members outside the 24-hour
   * window are held and delivered when they next write, and customer reminders are off.
   */
  templatesEnabled: boolean;
}

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface PipelineDeps {
  db: Db;
  messenger: Messenger;
  stt: SpeechToText;
  /** null = text-only replies (no text-to-speech provider configured). */
  tts: TextToSpeech | null;
  extractor: IntentExtractor;
  composer: ReplyComposer;
  /** Used when `composer` fails, so the user always gets an answer. */
  fallbackComposer: ReplyComposer;
  settings: PipelineSettings;
  now: () => Date;
  log: Logger;
}

const WINDOW_MS = 24 * 60 * 60 * 1000;
const HISTORY_TURNS = 3;

export const SORRY_TEXT = "Maazrat, abhi aap ka paigham process nahi ho saka. Thori dair baad dobara voice note bhejein.";
const NOT_MEMBER_TEXT = "Aap is business ki team mein shamil nahi hain. Malik se kahein ke aap ka number add kare.";
const NOT_REGISTERED_TEXT = "Aap ka number register nahi hai. Awaaz istemal karne ke liye apne business ka admin se rabta karein.";
const UNSUPPORTED_TEXT = "Meherbani kar ke voice note ya text bhejein.";
export const RATE_LIMIT_TEXT = "Bohat zyada paigham aa gaye hain. Thori dair ruk kar dobara bhejein.";
export const TOO_LONG_TEXT = "Voice note bohat lamba hai. Meherbani kar ke 2 minute se chhota voice note bhejein.";

/**
 * Processes one stored inbound message end to end. Safe to call again for the same message:
 * actions are applied at most once (guarded by `executed_at`), and a processed message is skipped.
 * Throws on unexpected errors so the queue can retry; `isFinalAttempt` makes it apologise to the user instead.
 */
export async function handleMessage(deps: PipelineDeps, messageId: string, isFinalAttempt = true): Promise<void> {
  const { db, log } = deps;
  const [msg] = await db.select().from(messages).where(eq(messages.id, messageId));
  if (!msg || msg.status === "processed" || msg.status === "ignored") return;

  await db.update(messages).set({ status: "processing", attempts: msg.attempts + 1 }).where(eq(messages.id, msg.id));
  const now = deps.now();
  const { business, member } = await resolveSender(db, msg.waPhoneNumberId, msg.fromPhone);
  const from = msg.waPhoneNumberId ?? business?.waPhoneNumberId ?? deps.settings.defaultPhoneNumberId ?? "default";

  try {
    await deps.messenger.markRead(from, msg.waMessageId);

    // Unknown sender on a business's own number.
    if (business && !member) return await finishSimple(deps, msg, business, from, NOT_MEMBER_TEXT);
    if (!member && !deps.settings.allowSelfSignup) return await finishSimple(deps, msg, null, from, NOT_REGISTERED_TEXT);
    if (msg.kind === "other") return await finishSimple(deps, msg, business, from, UNSUPPORTED_TEXT);

    const recent = await countRecentFrom(db, msg.fromPhone, new Date(now.getTime() - deps.settings.rateLimit.windowSeconds * 1000));
    if (recent > deps.settings.rateLimit.messages) {
      // Warn once when the limit is first crossed; after that, ignore silently.
      if (recent === deps.settings.rateLimit.messages + 1) return await finishSimple(deps, msg, business, from, RATE_LIMIT_TEXT);
      await db.update(messages).set({ status: "ignored", error: "rate limited" }).where(eq(messages.id, msg.id));
      return;
    }

    let transcript: string;
    try {
      transcript = msg.transcript ?? (await getTranscript(deps, msg));
    } catch (err) {
      if (err instanceof AudioTooLargeError) return await finishSimple(deps, msg, business, from, TOO_LONG_TEXT);
      throw err;
    }
    await db.update(messages).set({ transcript, businessId: business?.id ?? null, memberId: member?.id ?? null }).where(eq(messages.id, msg.id));
    if (!transcript.trim()) return await finishSimple(deps, msg, business, from, "Awaaz saaf sunai nahi di. Dobara voice note bhejein.");

    if (member) await touchInbound(db, member.id, now);

    let results: ActionResult[];
    let notifications: Notification[] = [];
    let understanding: Understanding;
    let biz = business;
    let speaker = member;

    if (msg.executedAt && msg.results) {
      // Retry after the actions were already committed: reuse them, never apply twice.
      const saved = msg.results as { understanding: Understanding; results: ActionResult[]; notifications: Notification[] };
      ({ understanding, results, notifications } = saved);
    } else {
      understanding = await deps.extractor.extract({
        transcript,
        now: describeNowPkt(now),
        context: biz && speaker ? await businessContext(db, biz, speaker) : unregisteredContext(msg),
        history: speaker ? await recentHistory(db, speaker.id, msg.id) : [],
      });

      const outcome = await db.transaction(async (tx) => {
        if (!biz || !speaker) return registerFromVoice(tx as unknown as Db, msg, understanding);
        const executed = understanding.clarification_question
          ? { results: [], notifications: [] }
          : await executeActions(
              {
                db: tx as unknown as Db,
                business: biz,
                member: speaker,
                messageId: msg.id,
                now,
                undoWindowSeconds: deps.settings.undoWindowSeconds,
                templatesEnabled: deps.settings.templatesEnabled,
              },
              understanding.actions,
            );
        await tx
          .update(messages)
          .set({ executedAt: now, language: understanding.language, results: { understanding, ...executed } })
          .where(eq(messages.id, msg.id));
        return { ...executed, business: biz, member: speaker };
      });
      results = outcome.results;
      notifications = outcome.notifications;
      biz = outcome.business;
      speaker = outcome.member;
    }

    const language = (speaker?.language as Language | null) ?? understanding.language;
    const reply = await composeSafely(deps, {
      language,
      transcript,
      results,
      clarificationQuestion: understanding.clarification_question,
      audience: speaker && biz ? `${speaker.role} ${speaker.name} of ${biz.name}` : "a new user who is not registered yet",
    });

    await sendReply(deps, biz, from, msg.fromPhone, reply, language, msg.id);
    if (biz) await sendNotifications(deps, biz, from, notifications, now);
    // They just wrote, so they are inside the free 24-hour window: deliver anything held for them.
    if (biz && speaker) await deliverHeld(deps, biz, from, speaker);

    await db.update(messages).set({ status: "processed", replyText: reply, processedAt: deps.now(), error: null }).where(eq(messages.id, msg.id));
    log.info({ messageId: msg.id, actions: results.map((r) => `${r.action}:${r.ok ? "ok" : "fail"}`) }, "message processed");
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.error({ messageId: msg.id, error }, "message failed");
    await db.update(messages).set({ status: "failed", error }).where(eq(messages.id, msg.id));
    if (!isFinalAttempt) throw err;
    await deps.messenger.sendText(from, msg.fromPhone, SORRY_TEXT).catch(() => undefined);
  }
}

class AudioTooLargeError extends Error {}

async function getTranscript(deps: PipelineDeps, msg: Message): Promise<string> {
  if (msg.kind === "text") return msg.text ?? "";
  if (!msg.mediaId) return "";
  const clip = await deps.messenger.downloadMedia(msg.mediaId);
  if (clip.data.length > deps.settings.maxAudioBytes) throw new AudioTooLargeError();
  const { text } = await deps.stt.transcribe(clip);
  return text;
}

async function countRecentFrom(db: Db, phone: string, since: Date): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(messages)
    .where(and(eq(messages.fromPhone, phone), gte(messages.receivedAt, since)));
  return row?.n ?? 0;
}

/** Shared-number self-signup: an unknown sender describes their business and becomes its owner. */
async function registerFromVoice(db: Db, msg: Message, u: Understanding) {
  const reg = u.actions.find((a) => a.type === "register_business");
  if (!reg || !reg.business_name) {
    return {
      results: [{ action: "help", ok: true, details: { registered: false, how_to_start: "Tell me your name, your business name and what you sell" } }],
      notifications: [] as Notification[],
      business: null,
      member: null,
    };
  }
  const { business, owner } = await createBusiness(db, {
    name: reg.business_name,
    type: reg.business_type ?? "general",
    ownerName: reg.owner_name ?? msg.profileName ?? "Owner",
    ownerPhone: msg.fromPhone,
    language: u.language === "other" ? "ur" : u.language,
  });
  const results: ActionResult[] = [
    { action: "register_business", ok: true, details: { business: business.name, type: business.type, owner: owner.name } },
  ];
  await db
    .update(messages)
    .set({ businessId: business.id, memberId: owner.id, executedAt: new Date(), language: u.language, results: { understanding: u, results, notifications: [] } })
    .where(eq(messages.id, msg.id));
  return { results, notifications: [] as Notification[], business, member: owner };
}

async function businessContext(db: Db, business: Business, member: Member): Promise<string> {
  const team = await listMembers(db, business.id);
  const parties = (await listParties(db, business.id)).slice(0, 60);
  const tasks = (await openTasks(db, business.id)).slice(0, 15);
  return [
    `Business: ${business.name} (type: ${business.type}). Sender is registered.`,
    `Speaker: ${member.name} (${member.role}).`,
    `Team: ${team.map((m) => `${m.name} (${m.role})`).join(", ")}`,
    `Known customers/suppliers: ${parties.map((p) => `${p.name} (${p.kind})`).join(", ") || "none yet"}`,
    `Open tasks: ${tasks.map((t) => `#${t.task.number} ${t.task.title}${t.assignee ? ` → ${t.assignee}` : ""}`).join("; ") || "none"}`,
  ].join("\n");
}

function unregisteredContext(msg: Message): string {
  return [
    "The sender is NOT registered with any business yet.",
    `Their WhatsApp profile name: ${msg.profileName ?? "unknown"}.`,
    "If they describe their business (name and what they sell), return register_business with business_name, business_type and owner_name.",
    "Otherwise return help and ask for their name and business name in clarification_question.",
  ].join("\n");
}

async function recentHistory(db: Db, memberId: string, currentId: string): Promise<ConversationTurn[]> {
  const rows = await db
    .select({ id: messages.id, transcript: messages.transcript, reply: messages.replyText })
    .from(messages)
    .where(and(eq(messages.memberId, memberId), eq(messages.status, "processed"), isNotNull(messages.transcript)))
    .orderBy(desc(messages.receivedAt))
    .limit(HISTORY_TURNS + 1);
  return rows
    .filter((r) => r.id !== currentId)
    .slice(0, HISTORY_TURNS)
    .reverse()
    .flatMap((r) => [
      { role: "user" as const, text: r.transcript ?? "" },
      ...(r.reply ? [{ role: "assistant" as const, text: r.reply }] : []),
    ]);
}

async function composeSafely(deps: PipelineDeps, input: Parameters<ReplyComposer["compose"]>[0]): Promise<string> {
  try {
    return await deps.composer.compose(input);
  } catch (err) {
    deps.log.warn({ error: err instanceof Error ? err.message : String(err) }, "composer failed, using template");
    return deps.fallbackComposer.compose(input);
  }
}

async function sendReply(deps: PipelineDeps, business: Business | null, from: string, to: string, text: string, language: string, inReplyTo: string | null) {
  const { messenger, db } = deps;
  const voice = (business?.voiceReplies ?? true) && deps.tts !== null;
  if (voice && deps.tts) {
    try {
      const clip = await deps.tts.synthesize(text, language);
      const id = await messenger.sendVoice(from, to, clip);
      await db.insert(outboundMessages).values({ businessId: business?.id ?? null, toPhone: to, kind: "audio", body: text, waMessageId: id ?? null, inReplyTo });
    } catch (err) {
      deps.log.warn({ error: err instanceof Error ? err.message : String(err) }, "voice reply failed, sending text only");
    }
  }
  const id = await messenger.sendText(from, to, text);
  await db.insert(outboundMessages).values({ businessId: business?.id ?? null, toPhone: to, kind: "text", body: text, waMessageId: id ?? null, inReplyTo });
}

/**
 * WhatsApp only allows free-form messages within 24 hours of the member's last message;
 * outside that window an approved template must be used.
 */
async function sendNotifications(deps: PipelineDeps, business: Business, from: string, notifications: Notification[], now: Date) {
  for (const n of notifications) {
    try {
      await deliverNotification(deps, business, from, n, now);
    } catch (err) {
      deps.log.warn({ memberId: n.memberId, error: err instanceof Error ? err.message : String(err) }, "notification failed");
    }
  }
}

/** Sends one notification. Returns false if the target member no longer exists or is inactive. */
export async function deliverNotification(deps: PipelineDeps, business: Business, from: string, n: Notification, now: Date): Promise<boolean> {
  if (n.phone) {
    if (!deps.settings.templatesEnabled) return false; // customers can only be reached with a paid template
    await sendTemplate(deps, business, from, n.phone, n);
    return true;
  }
  if (!n.memberId) return false;
  const [target] = await deps.db.select().from(members).where(eq(members.id, n.memberId));
  if (!target || !target.active) return false;
  const inWindow = target.lastInboundAt && now.getTime() - target.lastInboundAt.getTime() < WINDOW_MS;
  if (!inWindow) {
    if (deps.settings.templatesEnabled) await sendTemplate(deps, business, from, target.phone, n);
    else await deps.db.insert(pendingNotifications).values({ businessId: business.id, memberId: target.id, result: n.result, createdAt: now });
    return true;
  }
  const language = (target.language ?? business.language) as Language;
  const text = await composeSafely(deps, {
    language,
    transcript: "",
    results: [n.result],
    clarificationQuestion: null,
    audience: `${target.role} ${target.name} of ${business.name} (this is a notification, not a reply)`,
  });
  await sendReply(deps, business, from, target.phone, text, language, null);
  return true;
}

/** Sends a member every notification that was held while they were outside the 24-hour window. */
async function deliverHeld(deps: PipelineDeps, business: Business, from: string, member: Member) {
  const held = await deps.db
    .select()
    .from(pendingNotifications)
    .where(and(eq(pendingNotifications.memberId, member.id), isNull(pendingNotifications.deliveredAt)))
    .orderBy(pendingNotifications.createdAt);
  for (const h of held) {
    try {
      const language = (member.language ?? business.language) as Language;
      const text = await composeSafely(deps, {
        language,
        transcript: "",
        results: [h.result as ActionResult],
        clarificationQuestion: null,
        audience: `${member.role} ${member.name} of ${business.name} (an update that arrived while they were away, not a reply)`,
      });
      await sendReply(deps, business, from, member.phone, text, language, null);
      await deps.db.update(pendingNotifications).set({ deliveredAt: deps.now() }).where(eq(pendingNotifications.id, h.id));
    } catch (err) {
      deps.log.warn({ pendingId: h.id, error: err instanceof Error ? err.message : String(err) }, "held notification failed");
    }
  }
}

async function sendTemplate(deps: PipelineDeps, business: Business, from: string, to: string, n: Notification) {
  const template = deps.settings.templates[n.template];
  const id = await deps.messenger.sendTemplate(from, to, template, deps.settings.templateLanguage, n.templateParams);
  await deps.db.insert(outboundMessages).values({
    businessId: business.id,
    toPhone: to,
    kind: "template",
    body: `${template}: ${n.templateParams.join(" | ")}`,
    waMessageId: id ?? null,
  });
}

/** The phone_number_id to send from for a business when no inbound message is involved. */
export function sendingNumber(deps: PipelineDeps, business: Business): string {
  return business.waPhoneNumberId ?? deps.settings.defaultPhoneNumberId ?? "default";
}

async function finishSimple(deps: PipelineDeps, msg: Message, business: Business | null, from: string, text: string) {
  await deps.messenger.sendText(from, msg.fromPhone, text);
  await deps.db.insert(outboundMessages).values({ businessId: business?.id ?? null, toPhone: msg.fromPhone, kind: "text", body: text, inReplyTo: msg.id });
  await deps.db.update(messages).set({ status: "ignored", replyText: text, processedAt: deps.now() }).where(eq(messages.id, msg.id));
}

export { HELP_TEXT };
