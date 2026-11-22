import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { ClaudeIntentExtractor, ClaudeReplyComposer } from "./nlu/claude.js";
import { TemplateReplyComposer } from "./nlu/fallback-composer.js";
import { GeminiIntentExtractor, GeminiReplyComposer } from "./nlu/gemini.js";
import type { IntentExtractor, ReplyComposer } from "./nlu/types.js";
import type { Logger, PipelineDeps } from "./pipeline/handle-message.js";
import { FakeSpeechToText } from "./speech/fake.js";
import { GROQ_BASE, OpenAISpeechToText, OpenAITextToSpeech } from "./speech/openai.js";
import type { SpeechToText, TextToSpeech } from "./speech/types.js";
import { FakeMessenger, WhatsAppCloudMessenger, type Messenger } from "./whatsapp/messenger.js";

/**
 * Chooses providers from config. Free setup: Groq (speech-to-text) + Gemini (understanding)
 * + text-only replies + no paid templates. Paid options: OpenAI speech/voice, Claude.
 */

export function buildSpeechToText(config: Config, log: Logger): { stt: SpeechToText; name: string } {
  const p = config.STT_PROVIDER === "auto" ? (config.GROQ_API_KEY ? "groq" : config.OPENAI_API_KEY ? "openai" : null) : config.STT_PROVIDER;
  if (p === "groq" && config.GROQ_API_KEY) return { stt: new OpenAISpeechToText(config.GROQ_API_KEY, config.GROQ_STT_MODEL, GROQ_BASE), name: `groq:${config.GROQ_STT_MODEL}` };
  if (p === "openai" && config.OPENAI_API_KEY) return { stt: new OpenAISpeechToText(config.OPENAI_API_KEY, config.STT_MODEL), name: `openai:${config.STT_MODEL}` };
  log.warn({}, "No speech-to-text key (GROQ_API_KEY or OPENAI_API_KEY) — using a fake that treats audio as text (development only)");
  return { stt: new FakeSpeechToText(), name: "fake" };
}

export function buildTextToSpeech(config: Config): { tts: TextToSpeech | null; name: string } {
  const p = config.TTS_PROVIDER === "auto" ? (config.OPENAI_API_KEY ? "openai" : "none") : config.TTS_PROVIDER;
  if (p === "openai" && config.OPENAI_API_KEY) return { tts: new OpenAITextToSpeech(config.OPENAI_API_KEY, config.TTS_MODEL, config.TTS_VOICE), name: "openai" };
  return { tts: null, name: "none (text replies)" };
}

export function buildLanguageModel(config: Config, log: Logger): { extractor: IntentExtractor; composer: ReplyComposer; name: string } {
  const p = config.NLU_PROVIDER === "auto" ? (config.GEMINI_API_KEY ? "gemini" : "claude") : config.NLU_PROVIDER;
  if (p === "gemini") {
    if (!config.GEMINI_API_KEY) log.warn({}, "NLU_PROVIDER=gemini but GEMINI_API_KEY is empty — requests will fail");
    const key = config.GEMINI_API_KEY ?? "";
    return { extractor: new GeminiIntentExtractor(key, config.GEMINI_MODEL), composer: new GeminiReplyComposer(key, config.GEMINI_MODEL), name: `gemini:${config.GEMINI_MODEL}` };
  }
  // With no ANTHROPIC_API_KEY the SDK falls back to other credentials (e.g. an `ant auth login` profile).
  if (!config.ANTHROPIC_API_KEY) log.warn({}, "No GEMINI_API_KEY or ANTHROPIC_API_KEY — trying other Anthropic credentials");
  const client = new Anthropic(config.ANTHROPIC_API_KEY ? { apiKey: config.ANTHROPIC_API_KEY } : {});
  return {
    extractor: new ClaudeIntentExtractor(client, config.NLU_MODEL, config.NLU_EFFORT),
    composer: new ClaudeReplyComposer(client, config.NLU_MODEL),
    name: `claude:${config.NLU_MODEL}`,
  };
}

export function buildPipelineDeps(config: Config, db: Db, log: Logger, overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  let messenger: Messenger;
  if (config.WHATSAPP_ACCESS_TOKEN) messenger = new WhatsAppCloudMessenger(config.WHATSAPP_ACCESS_TOKEN, config.WHATSAPP_GRAPH_VERSION);
  else {
    log.warn({}, "WHATSAPP_ACCESS_TOKEN not set — using a fake messenger (development only)");
    messenger = new FakeMessenger();
  }
  const { stt, name: sttName } = buildSpeechToText(config, log);
  const { tts, name: ttsName } = buildTextToSpeech(config);
  const { extractor, composer, name: nluName } = buildLanguageModel(config, log);
  log.info(
    { speechToText: sttName, understanding: nluName, voiceReplies: ttsName, paidTemplates: config.WHATSAPP_TEMPLATES_ENABLED },
    "providers",
  );

  return {
    db,
    messenger,
    stt,
    tts,
    extractor,
    composer,
    fallbackComposer: new TemplateReplyComposer(),
    settings: {
      allowSelfSignup: config.ALLOW_SELF_SIGNUP,
      undoWindowSeconds: config.UNDO_WINDOW_SECONDS,
      defaultPhoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID ?? null,
      templates: {
        taskAssigned: config.WHATSAPP_TASK_TEMPLATE,
        taskUpdate: config.WHATSAPP_UPDATE_TEMPLATE,
        taskReminder: config.WHATSAPP_REMINDER_TEMPLATE,
        dailySummary: config.WHATSAPP_SUMMARY_TEMPLATE,
        paymentReminder: config.WHATSAPP_PAYMENT_TEMPLATE,
      },
      templateLanguage: config.WHATSAPP_TEMPLATE_LANG,
      templatesEnabled: config.WHATSAPP_TEMPLATES_ENABLED,
      rateLimit: { messages: config.RATE_LIMIT_MESSAGES, windowSeconds: config.RATE_LIMIT_WINDOW_SECONDS },
      maxAudioBytes: config.MAX_AUDIO_BYTES,
    },
    now: () => new Date(),
    log,
    ...overrides,
  };
}
