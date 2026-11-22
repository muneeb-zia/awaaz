import { z } from "zod";

/**
 * What the language model returns for one voice note.
 * Every field is required-but-nullable so the schema works with strict structured outputs.
 */

export const LANGUAGES = ["ur", "pa", "ps", "sd", "skr", "bal", "en", "other"] as const;
export type Language = (typeof LANGUAGES)[number];

export const TXN_TYPES = [
  "sale",
  "purchase",
  "expense",
  "income",
  "credit_sale",
  "credit_purchase",
  "payment_received",
  "payment_made",
] as const;

export const REPORTS = [
  "summary", // sales, expenses, profit, cash for a period
  "party_balance", // how much one customer/supplier owes or is owed
  "all_dues", // everyone who owes us / we owe
  "open_tasks", // pending tasks (all, or one person's)
  "recent_transactions", // last few entries
  "stock", // stock levels (one item or all)
] as const;

export const PERIODS = ["today", "yesterday", "this_week", "this_month", "last_7_days", "last_30_days"] as const;

export const ACTION_TYPES = [
  "record_transaction",
  "assign_task",
  "complete_task",
  "cancel_task",
  "report",
  "add_member",
  "remove_member",
  "undo_last",
  "update_stock",
  "remind_payment",
  "set_party_phone",
  "register_business",
  "set_preference",
  "help",
] as const;

export const ActionSchema = z.object({
  type: z.enum(ACTION_TYPES),

  // record_transaction
  txn_type: z.enum(TXN_TYPES).nullable(),
  amount_rupees: z.number().nullable().describe("Total amount in Pakistani rupees as a plain number"),
  party_name: z.string().nullable().describe("Customer, supplier or person involved, as spoken"),
  item: z.string().nullable(),
  quantity: z.number().nullable(),
  unit: z.string().nullable().describe("kg, bori, dozen, piece, litre, suit …"),
  category: z.string().nullable().describe("For expenses: rent, electricity, salary, transport, food, repair, other"),
  days_ago: z.number().int().nullable().describe("0 = today, 1 = yesterday; null if not said"),

  // assign_task / complete_task / cancel_task
  task_title: z.string().nullable().describe("Short task description in the speaker's language"),
  assignee_name: z.string().nullable(),
  due_at_iso: z.string().nullable().describe("Due time as ISO-8601 with +05:00 offset, or null"),
  task_number: z.number().int().nullable(),

  // update_stock (uses item, quantity, unit)
  stock_mode: z.enum(["add", "remove", "set"]).nullable().describe("add = stock came in, remove = used/damaged, set = counted total"),
  low_stock_at: z.number().nullable().describe("Warn when stock falls to this quantity"),

  // remind_payment / set_party_phone (use party_name)
  party_phone: z.string().nullable().describe("Customer/supplier phone digits as spoken"),

  // report
  report: z.enum(REPORTS).nullable(),
  period: z.enum(PERIODS).nullable(),

  // add_member / remove_member
  member_name: z.string().nullable(),
  member_phone: z.string().nullable().describe("Digits as spoken, e.g. 03001234567"),
  member_role: z.enum(["manager", "staff"]).nullable(),

  // register_business
  business_name: z.string().nullable(),
  business_type: z.string().nullable().describe("kiryana, pharmacy, tailor, restaurant, poultry, dairy, hardware, mobile_shop, transport, general …"),
  owner_name: z.string().nullable(),

  // set_preference
  voice_replies: z.boolean().nullable(),
  reply_language: z.enum(LANGUAGES).nullable(),
});

export const UnderstandingSchema = z.object({
  language: z.enum(LANGUAGES).describe("Language the speaker used"),
  understood: z.string().describe("One short English sentence: what the speaker wants"),
  actions: z.array(ActionSchema).describe("Actions in the order spoken; empty if nothing actionable"),
  clarification_question: z
    .string()
    .nullable()
    .describe("If something essential is missing or ambiguous, ONE short question in the speaker's language; otherwise null"),
});

export type Action = z.infer<typeof ActionSchema>;
export type Understanding = z.infer<typeof UnderstandingSchema>;

/** Convenience for tests and fakes: build an action with only the fields that matter. */
export function action(partial: Partial<Action> & { type: Action["type"] }): Action {
  const base = Object.fromEntries(Object.keys(ActionSchema.shape).map((k) => [k, null])) as unknown as Action;
  return { ...base, ...partial };
}
