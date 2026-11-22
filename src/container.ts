import Anthropic from "@anthropic-ai/sdk";
import type { Config } from "./config.js";
import type { Db } from "./db/client.js";
import { ClaudeIntentExtractor, ClaudeReplyComposer } from "./nlu/claude.js";
import { TemplateReplyComposer } from "./nlu/fallback-composer.js";
import type { IntentExtractor, ReplyComposer } from "./nlu/types.js";
import type { Logger, PipelineDeps } from "./pipeline/handle-message.js";
import { FakeSpeechToText, FakeTextToSpeech } from "./speech/fake.js";
import { OpenAISpeechToText, OpenAITextToSpeech } from "./speech/openai.js";
import { FakeMessenger, WhatsAppCloudMessenger, type Messenger } from "./whatsapp/messenger.js";

/** Builds the real providers when keys are configured, otherwise fakes (with a warning). */
export function buildPipelineDeps(config: Config, db: Db, log: Logger, overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  const warn = (what: string) => log.warn({}, `${what} not configured — using a fake (development only)`);

  let messenger: Messenger;
  if (config.WHATSAPP_ACCESS_TOKEN) messenger = new WhatsAppCloudMessenger(config.WHATSAPP_ACCESS_TOKEN, config.WHATSAPP_GRAPH_VERSION);
  else {
    warn("WhatsApp");
    messenger = new FakeMessenger();
  }

  const stt = config.OPENAI_API_KEY ? new OpenAISpeechToText(config.OPENAI_API_KEY, config.STT_MODEL) : (warn("Speech-to-text"), new FakeSpeechToText());
  const tts = config.OPENAI_API_KEY
    ? new OpenAITextToSpeech(config.OPENAI_API_KEY, config.TTS_MODEL, config.TTS_VOICE)
    : (warn("Text-to-speech"), new FakeTextToSpeech());

  // With no ANTHROPIC_API_KEY the SDK falls back to other credentials (e.g. an `ant auth login` profile).
  const client = new Anthropic(config.ANTHROPIC_API_KEY ? { apiKey: config.ANTHROPIC_API_KEY } : {});
  const extractor: IntentExtractor = new ClaudeIntentExtractor(client, config.NLU_MODEL, config.NLU_EFFORT);
  const composer: ReplyComposer = new ClaudeReplyComposer(client, config.NLU_MODEL);
  const fallbackComposer = new TemplateReplyComposer();
  if (!config.ANTHROPIC_API_KEY) {
    log.warn({}, "ANTHROPIC_API_KEY not set — using other Anthropic credentials if available (e.g. `ant auth login`)");
  }

  return {
    db,
    messenger,
    stt,
    tts,
    extractor,
    composer,
    fallbackComposer,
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
      rateLimit: { messages: config.RATE_LIMIT_MESSAGES, windowSeconds: config.RATE_LIMIT_WINDOW_SECONDS },
      maxAudioBytes: config.MAX_AUDIO_BYTES,
      templateLanguage: config.WHATSAPP_TEMPLATE_LANG,
    },
    now: () => new Date(),
    log,
    ...overrides,
  };
}
