import type { AudioClip, SpeechToText, TextToSpeech, Transcription } from "./types.js";

export const OPENAI_BASE = "https://api.openai.com/v1";
/** Groq serves Whisper behind an OpenAI-compatible API (free tier available). */
export const GROQ_BASE = "https://api.groq.com/openai/v1";

/** Helps the recogniser with vocabulary common in Pakistani shop talk. */
const STT_PROMPT =
  "Pakistani small-business voice note in Urdu, Punjabi, Pashto, Sindhi, Saraiki or English. " +
  "Words: hisaab, sale, udhaar, khata, baqaya, wasooli, kharcha, bill, rupay, hazar, lakh, dukaan, maal, bori, dozen.";

const LANGUAGE_NAMES: Record<string, string> = {
  ur: "Urdu",
  pa: "Punjabi",
  ps: "Pashto",
  sd: "Sindhi",
  skr: "Saraiki",
  bal: "Balochi",
  en: "English",
};

function extensionFor(mime: string): string {
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
  if (mime.includes("mp4") || mime.includes("m4a") || mime.includes("aac")) return "m4a";
  if (mime.includes("wav")) return "wav";
  if (mime.includes("webm")) return "webm";
  return "ogg";
}

async function failIfNotOk(res: Response, what: string): Promise<void> {
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${what} failed: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
}

/** Whisper-style transcription over the OpenAI audio API shape (OpenAI or Groq). */
export class OpenAISpeechToText implements SpeechToText {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly baseUrl: string = OPENAI_BASE,
  ) {}

  async transcribe(clip: AudioClip): Promise<Transcription> {
    const form = new FormData();
    const mime = clip.mimeType.split(";")[0]!.trim();
    form.append("file", new Blob([new Uint8Array(clip.data)], { type: mime }), `voice.${extensionFor(mime)}`);
    form.append("model", this.model);
    form.append("prompt", STT_PROMPT);
    // No `language` parameter: speakers switch languages, so let the model detect it.
    form.append("response_format", "json");

    const res = await fetch(`${this.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
    });
    await failIfNotOk(res, "Transcription");
    const json = (await res.json()) as { text?: string; language?: string };
    return { text: (json.text ?? "").trim(), language: json.language };
  }
}

export class OpenAITextToSpeech implements TextToSpeech {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly voice: string,
  ) {}

  async synthesize(text: string, language: string): Promise<AudioClip> {
    const res = await fetch(`${OPENAI_BASE}/audio/speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        voice: this.voice,
        input: text,
        response_format: "opus", // OGG container with Opus codec = WhatsApp voice note format
        instructions: `Speak in ${LANGUAGE_NAMES[language] ?? "Urdu"} with a warm, clear Pakistani accent, at a calm pace. Read numbers slowly.`,
      }),
    });
    await failIfNotOk(res, "Text-to-speech");
    return { data: Buffer.from(await res.arrayBuffer()), mimeType: "audio/ogg; codecs=opus" };
  }
}
