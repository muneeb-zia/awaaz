import { z } from "zod";
import { COMPOSE_SYSTEM, EXTRACT_SYSTEM } from "./prompt.js";
import { ActionSchema, UnderstandingSchema, type Understanding } from "./schema.js";
import type { ComposeInput, ExtractInput, IntentExtractor, ReplyComposer } from "./types.js";

/**
 * Google Gemini over the public REST API (generativelanguage.googleapis.com), usable on the free tier
 * with a Google AI Studio key. JSON mode plus our own Zod validation keeps the output exact.
 */

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

/** The JSON Schema the model must follow, appended to the (static, cache-friendly) system prompt. */
const SCHEMA_TEXT = JSON.stringify(z.toJSONSchema(UnderstandingSchema));
const EXTRACT_INSTRUCTIONS = `${EXTRACT_SYSTEM}

Reply with ONLY a JSON object (no markdown fences, no commentary) that matches this JSON Schema exactly. Include every property of every action; use null for properties that do not apply.
${SCHEMA_TEXT}`;

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
}

export class GeminiApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function generate(apiKey: string, model: string, system: string, user: string, json: boolean, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(`${BASE}/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig: { temperature: 0.1, ...(json ? { responseMimeType: "application/json" } : {}) },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    // 429 = free-tier rate limit; the job queue retries with backoff.
    throw new GeminiApiError(`Gemini ${model} failed: HTTP ${res.status} ${body.slice(0, 300)}`, res.status);
  }
  const data = (await res.json()) as GeminiResponse;
  if (data.promptFeedback?.blockReason) throw new GeminiApiError(`Gemini blocked the request: ${data.promptFeedback.blockReason}`, 400);
  const text = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
  if (!text) throw new GeminiApiError(`Gemini returned no text (finishReason=${data.candidates?.[0]?.finishReason ?? "unknown"})`, 502);
  return text;
}

/** Fills missing nullable fields so a slightly loose answer still validates. */
function normalize(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as Record<string, unknown>;
  const nullAction = Object.fromEntries(Object.keys(ActionSchema.shape).map((k) => [k, null]));
  return {
    ...obj,
    clarification_question: obj.clarification_question ?? null,
    understood: obj.understood ?? "",
    actions: Array.isArray(obj.actions) ? obj.actions.map((a) => ({ ...nullAction, ...(a as object) })) : [],
  };
}

function stripFences(text: string): string {
  return text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
}

export function parseUnderstanding(text: string): { ok: true; value: Understanding } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(stripFences(text));
  } catch {
    return { ok: false, error: "Response was not valid JSON" };
  }
  const parsed = UnderstandingSchema.safeParse(normalize(raw));
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.message.slice(0, 800) };
}

export class GeminiIntentExtractor implements IntentExtractor {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async extract(input: ExtractInput): Promise<Understanding> {
    const history = input.history.length
      ? input.history.map((t) => `${t.role === "user" ? "Speaker" : "Awaaz"}: ${t.text}`).join("\n")
      : "(none)";
    const userText = [
      `Current time: ${input.now}`,
      `Business context:\n${input.context}`,
      `Recent conversation:\n${history}`,
      `Voice note transcript:\n"""${input.transcript}"""`,
    ].join("\n\n");

    const first = await generate(this.apiKey, this.model, EXTRACT_INSTRUCTIONS, userText, true, this.fetchImpl);
    const parsed = parseUnderstanding(first);
    if (parsed.ok) return parsed.value;

    // One repair attempt: show the model what was wrong.
    const retry = await generate(
      this.apiKey,
      this.model,
      EXTRACT_INSTRUCTIONS,
      `${userText}\n\nYour previous answer did not match the schema (${parsed.error}). Previous answer:\n${first}\n\nReturn the corrected JSON object only.`,
      true,
      this.fetchImpl,
    );
    const second = parseUnderstanding(retry);
    if (second.ok) return second.value;
    throw new Error(`Gemini output invalid after retry: ${second.error}`);
  }
}

export class GeminiReplyComposer implements ReplyComposer {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async compose(input: ComposeInput): Promise<string> {
    const userText = [
      `Reply language: ${input.language}`,
      `Reply is for: ${input.audience}`,
      `What they said (transcript): """${input.transcript}"""`,
      `Results of the actions (JSON): ${JSON.stringify(input.results)}`,
      input.clarificationQuestion ? `Question to ask them: ${input.clarificationQuestion}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return stripFences(await generate(this.apiKey, this.model, COMPOSE_SYSTEM, userText, false, this.fetchImpl));
  }
}
