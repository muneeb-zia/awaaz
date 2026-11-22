import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { COMPOSE_SYSTEM, EXTRACT_SYSTEM } from "./prompt.js";
import { UnderstandingSchema, type Understanding } from "./schema.js";
import type { ComposeInput, ExtractInput, IntentExtractor, ReplyComposer } from "./types.js";

type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Server-side refusal fallback: if a safety classifier declines a request, the API re-runs it
 * on a fallback model inside the same call, so a rare false positive does not drop a user's message.
 */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export class ClaudeIntentExtractor implements IntentExtractor {
  constructor(
    private readonly client: Anthropic,
    private readonly model: string,
    private readonly effort: Effort,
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

    const response = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 8000,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
      system: [{ type: "text", text: EXTRACT_SYSTEM, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: userText }],
      output_config: { effort: this.effort, format: zodOutputFormat(UnderstandingSchema) },
    });

    if (response.stop_reason === "refusal") {
      return { language: "ur", understood: "request declined", actions: [], clarification_question: null };
    }
    if (response.stop_reason === "max_tokens" || !response.parsed_output) {
      throw new Error(`Understanding failed (stop_reason=${response.stop_reason})`);
    }
    return response.parsed_output;
  }
}

export class ClaudeReplyComposer implements ReplyComposer {
  constructor(
    private readonly client: Anthropic,
    private readonly model: string,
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

    const response = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: 4000,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
      system: [{ type: "text", text: COMPOSE_SYSTEM, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: userText }],
      output_config: { effort: "low" },
    });

    if (response.stop_reason === "refusal") throw new Error("Reply composition declined");
    const text = response.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join(" ")
      .trim();
    if (!text) throw new Error(`Empty reply (stop_reason=${response.stop_reason})`);
    return text;
  }
}
