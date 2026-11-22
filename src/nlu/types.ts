import type { Language, Understanding } from "./schema.js";

export interface ConversationTurn {
  role: "user" | "assistant";
  text: string;
}

export interface ExtractInput {
  transcript: string;
  /** e.g. "2026-11-22 (Sunday) 14:05 Pakistan time" */
  now: string;
  /** Business name/type, the speaker, known staff and parties, registration status. */
  context: string;
  history: ConversationTurn[];
}

export interface IntentExtractor {
  extract(input: ExtractInput): Promise<Understanding>;
}

/** Result of executing one action, handed to the reply composer. */
export interface ActionResult {
  action: string;
  ok: boolean;
  /** Machine-readable facts for the reply: amounts already formatted, names, balances … */
  details: Record<string, unknown>;
  /** Why it failed, in English, if ok = false. */
  error?: string;
}

export interface ComposeInput {
  language: Language;
  transcript: string;
  results: ActionResult[];
  clarificationQuestion: string | null;
  /** Who the reply is for, e.g. "owner Ali of Ali Kiryana Store". */
  audience: string;
}

export interface ReplyComposer {
  compose(input: ComposeInput): Promise<string>;
}
