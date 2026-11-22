import "dotenv/config";
import { z } from "zod";

const emptyToUndefined = (v: unknown) => (v === "" ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());
const bool = (def: boolean) =>
  z.preprocess((v) => (v === undefined || v === "" ? def : String(v).toLowerCase() === "true"), z.boolean());

const EnvSchema = z.object({
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: optionalString,
  REDIS_URL: optionalString,
  WHATSAPP_ACCESS_TOKEN: optionalString,
  WHATSAPP_APP_SECRET: optionalString,
  WHATSAPP_VERIFY_TOKEN: optionalString,
  WHATSAPP_GRAPH_VERSION: z.string().default("v21.0"),
  /** phone_number_id used for messages not triggered by an inbound message (e.g. staff notifications). */
  WHATSAPP_PHONE_NUMBER_ID: optionalString,
  WHATSAPP_TASK_TEMPLATE: z.string().default("task_assigned"),
  WHATSAPP_UPDATE_TEMPLATE: z.string().default("task_update"),
  WHATSAPP_REMINDER_TEMPLATE: z.string().default("task_reminder"),
  WHATSAPP_SUMMARY_TEMPLATE: z.string().default("daily_summary"),
  WHATSAPP_PAYMENT_TEMPLATE: z.string().default("payment_reminder"),
  /** Messages per sender allowed in RATE_LIMIT_WINDOW_SECONDS before Awaaz stops processing. */
  RATE_LIMIT_MESSAGES: z.coerce.number().default(30),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().default(600),
  /** Largest voice note accepted, in bytes (Opus at WhatsApp quality ≈ 2–3 MB per 3 minutes). */
  MAX_AUDIO_BYTES: z.coerce.number().default(3_000_000),
  WHATSAPP_TEMPLATE_LANG: z.string().default("ur"),
  // Speech-to-text: "groq" (free tier) or "openai" (paid). "auto" picks whichever key is set, Groq first.
  STT_PROVIDER: z.enum(["auto", "groq", "openai"]).default("auto"),
  GROQ_API_KEY: optionalString,
  GROQ_STT_MODEL: z.string().default("whisper-large-v3"),
  OPENAI_API_KEY: optionalString,
  STT_MODEL: z.string().default("gpt-4o-transcribe"),
  // Voice replies: "none" sends text only (free); "openai" speaks replies (paid).
  TTS_PROVIDER: z.enum(["auto", "none", "openai"]).default("auto"),
  TTS_MODEL: z.string().default("gpt-4o-mini-tts"),
  TTS_VOICE: z.string().default("alloy"),
  // Understanding: "gemini" (free tier) or "claude" (paid). "auto" picks whichever key is set, Gemini first.
  NLU_PROVIDER: z.enum(["auto", "gemini", "claude"]).default("auto"),
  GEMINI_API_KEY: optionalString,
  /** Copy the exact model name from Google AI Studio if this alias stops working. */
  GEMINI_MODEL: z.string().default("gemini-flash-latest"),
  ANTHROPIC_API_KEY: optionalString,
  NLU_MODEL: z.string().default("claude-opus-5-5"),
  NLU_EFFORT: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  /**
   * WhatsApp templates (needed to message people outside the 24-hour window, and customers) cost money.
   * When false, staff notifications wait until that person next messages, and customer reminders are off.
   */
  WHATSAPP_TEMPLATES_ENABLED: bool(false),
  ALLOW_SELF_SIGNUP: bool(true),
  UNDO_WINDOW_SECONDS: z.coerce.number().default(900),
  /** Daily summaries and task reminders (runs every minute; safe with several instances). */
  SCHEDULER_ENABLED: bool(true),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${parsed.error.message}`);
  }
  return parsed.data;
}
