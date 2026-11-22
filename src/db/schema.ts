import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const roleEnum = pgEnum("member_role", ["owner", "manager", "staff"]);
export const txnTypeEnum = pgEnum("txn_type", [
  "sale", // cash sale
  "purchase", // cash purchase of stock
  "expense", // rent, bills, salaries, transport …
  "income", // other money in
  "credit_sale", // udhaar given to a customer
  "credit_purchase", // udhaar taken from a supplier
  "payment_received", // customer paid back dues
  "payment_made", // we paid a supplier's dues
]);
export const partyKindEnum = pgEnum("party_kind", ["customer", "supplier", "other"]);
export const taskStatusEnum = pgEnum("task_status", ["open", "done", "cancelled"]);
export const messageStatusEnum = pgEnum("message_status", ["received", "processing", "processed", "failed", "ignored"]);

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const businesses = pgTable(
  "businesses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    type: text("type").notNull().default("general"),
    /** Meta phone_number_id of this business's dedicated WhatsApp number (null in shared-number mode). */
    waPhoneNumberId: text("wa_phone_number_id"),
    language: text("language").notNull().default("ur"),
    voiceReplies: boolean("voice_replies").notNull().default(true),
    /** Hour (Pakistan time, 0–23) at which the owner gets the day's summary; null = off. */
    dailySummaryHour: integer("daily_summary_hour").default(21),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("businesses_wa_phone_number_id_uq").on(t.waPhoneNumberId)],
);

export const members = pgTable(
  "members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
    phone: text("phone").notNull(),
    name: text("name").notNull(),
    role: roleEnum("role").notNull().default("staff"),
    language: text("language"),
    active: boolean("active").notNull().default(true),
    lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("members_business_phone_uq").on(t.businessId, t.phone), index("members_phone_idx").on(t.phone)],
);

export const parties = pgTable(
  "parties",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Lower-cased, whitespace-collapsed name used for matching what people say. */
    nameKey: text("name_key").notNull(),
    kind: partyKindEnum("kind").notNull().default("other"),
    phone: text("phone"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("parties_business_name_uq").on(t.businessId, t.nameKey)],
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    waMessageId: text("wa_message_id").notNull(),
    waPhoneNumberId: text("wa_phone_number_id"),
    fromPhone: text("from_phone").notNull(),
    profileName: text("profile_name"),
    businessId: uuid("business_id").references(() => businesses.id, { onDelete: "set null" }),
    memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
    kind: text("kind").notNull(), // audio | text | other
    mediaId: text("media_id"),
    mediaMime: text("media_mime"),
    text: text("text"),
    transcript: text("transcript"),
    language: text("language"),
    status: messageStatusEnum("status").notNull().default("received"),
    error: text("error"),
    replyText: text("reply_text"),
    /** Set once the message's actions are committed, so a retry never applies them twice. */
    executedAt: timestamp("executed_at", { withTimezone: true }),
    results: jsonb("results"),
    attempts: integer("attempts").notNull().default(0),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("messages_wa_message_id_uq").on(t.waMessageId),
    index("messages_member_idx").on(t.memberId, t.receivedAt),
  ],
);

export const transactions = pgTable(
  "transactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
    recordedBy: uuid("recorded_by").references(() => members.id, { onDelete: "set null" }),
    type: txnTypeEnum("type").notNull(),
    amountPaisa: bigint("amount_paisa", { mode: "number" }).notNull(),
    partyId: uuid("party_id").references(() => parties.id, { onDelete: "set null" }),
    item: text("item"),
    quantity: real("quantity"),
    unit: text("unit"),
    category: text("category"),
    note: text("note"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    sourceMessageId: uuid("source_message_id").references(() => messages.id, { onDelete: "set null" }),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("transactions_business_time_idx").on(t.businessId, t.occurredAt),
    index("transactions_party_idx").on(t.partyId),
  ],
);

export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
    /** Short number per business so people can say "task 3 ho gaya". */
    number: integer("number").notNull(),
    title: text("title").notNull(),
    assigneeId: uuid("assignee_id").references(() => members.id, { onDelete: "set null" }),
    createdBy: uuid("created_by").references(() => members.id, { onDelete: "set null" }),
    dueAt: timestamp("due_at", { withTimezone: true }),
    status: taskStatusEnum("status").notNull().default("open"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
    sourceMessageId: uuid("source_message_id").references(() => messages.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("tasks_business_number_uq").on(t.businessId, t.number),
    index("tasks_assignee_status_idx").on(t.assigneeId, t.status),
  ],
);

/** Stock items. Created automatically the first time an item is bought or counted. */
export const products = pgTable(
  "products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    nameKey: text("name_key").notNull(),
    unit: text("unit"),
    quantity: real("quantity").notNull().default(0),
    /** Warn when quantity falls to or below this. */
    lowStockAt: real("low_stock_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("products_business_name_uq").on(t.businessId, t.nameKey)],
);

export const stockMovements = pgTable(
  "stock_movements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
    productId: uuid("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
    delta: real("delta").notNull(),
    reason: text("reason").notNull(), // purchase | sale | adjust | count
    transactionId: uuid("transaction_id").references(() => transactions.id, { onDelete: "set null" }),
    recordedBy: uuid("recorded_by").references(() => members.id, { onDelete: "set null" }),
    sourceMessageId: uuid("source_message_id").references(() => messages.id, { onDelete: "set null" }),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("stock_movements_product_idx").on(t.productId, t.createdAt)],
);

/**
 * Notifications held back because sending them would need a paid WhatsApp template
 * (the member is outside the 24-hour window). Delivered free the next time that member writes.
 */
export const pendingNotifications = pgTable(
  "pending_notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
    memberId: uuid("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
    result: jsonb("result").notNull(),
    createdAt: createdAt(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [index("pending_notifications_member_idx").on(t.memberId, t.deliveredAt)],
);

/** Makes scheduled jobs run once per key even with several app instances (unique kind + key). */
export const scheduledRuns = pgTable(
  "scheduled_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    ranAt: timestamp("ran_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("scheduled_runs_kind_key_uq").on(t.kind, t.key)],
);

/** Every change made because of a message, so "undo" can reverse it. */
export const actionLog = pgTable(
  "action_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
    memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
    kind: text("kind").notNull(), // transaction.create | task.create | task.complete | member.add …
    entityId: uuid("entity_id").notNull(),
    before: jsonb("before"),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("action_log_member_idx").on(t.memberId, t.createdAt)],
);

export const outboundMessages = pgTable(
  "outbound_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    businessId: uuid("business_id").references(() => businesses.id, { onDelete: "set null" }),
    toPhone: text("to_phone").notNull(),
    kind: text("kind").notNull(), // text | audio | template
    body: text("body"),
    waMessageId: text("wa_message_id"),
    inReplyTo: uuid("in_reply_to").references(() => messages.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("outbound_business_idx").on(t.businessId, t.createdAt)],
);

export type Business = typeof businesses.$inferSelect;
export type Member = typeof members.$inferSelect;
export type Party = typeof parties.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Transaction = typeof transactions.$inferSelect;
export type Task = typeof tasks.$inferSelect;
export type Product = typeof products.$inferSelect;
export type TxnType = (typeof txnTypeEnum.enumValues)[number];
export type Role = (typeof roleEnum.enumValues)[number];
