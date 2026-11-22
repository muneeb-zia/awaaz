import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { buildLanguageModel, buildSpeechToText, buildTextToSpeech } from "../../src/container.js";
import { GeminiApiError, GeminiIntentExtractor, GeminiReplyComposer, parseUnderstanding } from "../../src/nlu/gemini.js";
import { OpenAISpeechToText, GROQ_BASE } from "../../src/speech/openai.js";

const silent = { info() {}, warn() {}, error() {} };
const input = { transcript: "aaj barah hazar ki sale hui", now: "2026-11-22 (Sunday) 14:00 Pakistan time", context: "Business: Test", history: [] };

function geminiReply(text: string, status = 200) {
  return new Response(status === 200 ? JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] }) : text, {
    status,
    headers: { "content-type": "application/json" },
  });
}

const VALID = JSON.stringify({
  language: "ur",
  understood: "Record a sale of 12000",
  clarification_question: null,
  actions: [{ type: "record_transaction", txn_type: "sale", amount_rupees: 12000 }], // other fields omitted on purpose
});

describe("Gemini provider", () => {
  it("calls the REST API with the key header and returns validated actions", async () => {
    const fetchMock = vi.fn(async () => geminiReply(VALID));
    const result = await new GeminiIntentExtractor("test-key", "gemini-flash-latest", fetchMock as unknown as typeof fetch).extract(input);

    expect(result.actions[0]).toMatchObject({ type: "record_transaction", txn_type: "sale", amount_rupees: 12000, party_name: null });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-key");
    const body = JSON.parse(String(init.body));
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.systemInstruction.parts[0].text).toContain("JSON Schema");
    expect(body.contents[0].parts[0].text).toContain("aaj barah hazar ki sale hui");
  });

  it("repairs an invalid answer with one retry", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(geminiReply('{"language":"urdu","actions":"none"}')).mockResolvedValueOnce(geminiReply(VALID));
    const result = await new GeminiIntentExtractor("k", "m", fetchMock as unknown as typeof fetch).extract(input);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.language).toBe("ur");
    const retryText = JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body)).contents[0].parts[0].text;
    expect(retryText).toContain("did not match the schema");
  });

  it("fails clearly after a second invalid answer", async () => {
    const fetchMock = vi.fn(async () => geminiReply("not json at all"));
    await expect(new GeminiIntentExtractor("k", "m", fetchMock as unknown as typeof fetch).extract(input)).rejects.toThrow("invalid after retry");
  });

  it("surfaces free-tier rate limits as a retryable error", async () => {
    const fetchMock = vi.fn(async () => geminiReply('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}', 429));
    const err = await new GeminiIntentExtractor("k", "m", fetchMock as unknown as typeof fetch).extract(input).catch((e) => e);
    expect(err).toBeInstanceOf(GeminiApiError);
    expect(err.status).toBe(429);
  });

  it("accepts answers wrapped in markdown fences", () => {
    const parsed = parseUnderstanding("```json\n" + VALID + "\n```");
    expect(parsed.ok).toBe(true);
  });

  it("composes plain-text replies", async () => {
    const fetchMock = vi.fn(async () => geminiReply("12,000 روپے کی سیل لکھ لی۔"));
    const text = await new GeminiReplyComposer("k", "m", fetchMock as unknown as typeof fetch).compose({
      language: "ur",
      transcript: "x",
      results: [],
      clarificationQuestion: null,
      audience: "owner",
    });
    expect(text).toBe("12,000 روپے کی سیل لکھ لی۔");
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)).generationConfig.responseMimeType).toBeUndefined();
  });
});

describe("Groq speech-to-text", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends WhatsApp audio to Groq's OpenAI-compatible endpoint", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ text: " aaj barah hazar ki sale hui " }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const stt = new OpenAISpeechToText("gsk_test", "whisper-large-v3", GROQ_BASE);
    const out = await stt.transcribe({ data: Buffer.from("OggS..."), mimeType: "audio/ogg; codecs=opus" });

    expect(out.text).toBe("aaj barah hazar ki sale hui");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer gsk_test");
    const form = init.body as FormData;
    expect(form.get("model")).toBe("whisper-large-v3");
    expect((form.get("file") as File).name).toBe("voice.ogg");
  });
});

describe("provider selection", () => {
  it("free setup: Groq + Gemini + text replies + no templates by default", () => {
    const config = loadConfig({ GROQ_API_KEY: "g", GEMINI_API_KEY: "m" } as NodeJS.ProcessEnv);
    expect(buildSpeechToText(config, silent).name).toBe("groq:whisper-large-v3");
    expect(buildLanguageModel(config, silent).name).toBe("gemini:gemini-flash-latest");
    expect(buildTextToSpeech(config).tts).toBeNull();
    expect(config.WHATSAPP_TEMPLATES_ENABLED).toBe(false);
  });

  it("paid setup: OpenAI + Claude when those keys are given", () => {
    const config = loadConfig({ OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a", WHATSAPP_TEMPLATES_ENABLED: "true" } as NodeJS.ProcessEnv);
    expect(buildSpeechToText(config, silent).name).toBe("openai:gpt-4o-transcribe");
    expect(buildLanguageModel(config, silent).name).toBe("claude:claude-opus-5-5");
    expect(buildTextToSpeech(config).name).toBe("openai");
    expect(config.WHATSAPP_TEMPLATES_ENABLED).toBe(true);
  });

  it("explicit choice wins over auto", () => {
    const config = loadConfig({ GROQ_API_KEY: "g", OPENAI_API_KEY: "o", STT_PROVIDER: "openai", TTS_PROVIDER: "none" } as NodeJS.ProcessEnv);
    expect(buildSpeechToText(config, silent).name).toBe("openai:gpt-4o-transcribe");
    expect(buildTextToSpeech(config).tts).toBeNull();
  });
});
