import { and, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { parties, transactions, type Party, type Transaction, type TxnType } from "../db/schema.js";
import { matchName, nameKey } from "./names.js";

const CUSTOMER_TYPES: TxnType[] = ["credit_sale", "payment_received"];
const SUPPLIER_TYPES: TxnType[] = ["credit_purchase", "payment_made"];

export function partyKindFor(type: TxnType): Party["kind"] {
  if (CUSTOMER_TYPES.includes(type) || type === "sale") return "customer";
  if (SUPPLIER_TYPES.includes(type) || type === "purchase") return "supplier";
  return "other";
}

export async function listParties(db: Db, businessId: string): Promise<Party[]> {
  return db.select().from(parties).where(eq(parties.businessId, businessId));
}

export async function findParty(db: Db, businessId: string, spokenName: string): Promise<Party | null> {
  return matchName(spokenName, await listParties(db, businessId), (p) => p.name);
}

export async function findOrCreateParty(
  db: Db,
  businessId: string,
  spokenName: string,
  kind: Party["kind"],
): Promise<{ party: Party; created: boolean }> {
  const found = await findParty(db, businessId, spokenName);
  if (found) {
    if (found.kind === "other" && kind !== "other") {
      await db.update(parties).set({ kind }).where(eq(parties.id, found.id));
    }
    return { party: found, created: false };
  }
  const [party] = await db
    .insert(parties)
    .values({ businessId, name: spokenName.trim(), nameKey: nameKey(spokenName), kind })
    .onConflictDoNothing()
    .returning();
  if (party) return { party, created: true };
  const [existing] = await db
    .select()
    .from(parties)
    .where(and(eq(parties.businessId, businessId), eq(parties.nameKey, nameKey(spokenName))));
  return { party: existing!, created: false };
}

export interface NewTransaction {
  businessId: string;
  recordedBy: string | null;
  type: TxnType;
  amountPaisa: number;
  partyId?: string | null;
  item?: string | null;
  quantity?: number | null;
  unit?: string | null;
  category?: string | null;
  note?: string | null;
  occurredAt: Date;
  sourceMessageId?: string | null;
}

export async function recordTransaction(db: Db, input: NewTransaction): Promise<Transaction> {
  if (!Number.isInteger(input.amountPaisa) || input.amountPaisa <= 0) {
    throw new Error("Amount must be a positive number");
  }
  const [row] = await db.insert(transactions).values(input).returning();
  return row!;
}

const live = isNull(transactions.voidedAt);

/** Positive receivable = they owe us; positive payable = we owe them. */
export async function partyBalance(db: Db, partyId: string): Promise<{ receivable: number; payable: number }> {
  const rows = await db
    .select({ type: transactions.type, total: sql<number>`coalesce(sum(${transactions.amountPaisa}), 0)`.mapWith(Number) })
    .from(transactions)
    .where(and(eq(transactions.partyId, partyId), live))
    .groupBy(transactions.type);
  const t = Object.fromEntries(rows.map((r) => [r.type, r.total])) as Partial<Record<TxnType, number>>;
  return {
    receivable: (t.credit_sale ?? 0) - (t.payment_received ?? 0),
    payable: (t.credit_purchase ?? 0) - (t.payment_made ?? 0),
  };
}

export interface Summary {
  sale: number;
  purchase: number;
  expense: number;
  income: number;
  credit_sale: number;
  credit_purchase: number;
  payment_received: number;
  payment_made: number;
  cashIn: number;
  cashOut: number;
  netCash: number;
  /** Simple trading result: all sales (cash + credit) + income − purchases (cash + credit) − expenses. */
  profit: number;
  count: number;
}

export async function summarize(db: Db, businessId: string, from: Date, to: Date): Promise<Summary> {
  const rows = await db
    .select({
      type: transactions.type,
      total: sql<number>`coalesce(sum(${transactions.amountPaisa}), 0)`.mapWith(Number),
      n: sql<number>`count(*)`.mapWith(Number),
    })
    .from(transactions)
    .where(and(eq(transactions.businessId, businessId), live, gte(transactions.occurredAt, from), lt(transactions.occurredAt, to)))
    .groupBy(transactions.type);
  const s = { sale: 0, purchase: 0, expense: 0, income: 0, credit_sale: 0, credit_purchase: 0, payment_received: 0, payment_made: 0 };
  let count = 0;
  for (const r of rows) {
    s[r.type] = r.total;
    count += r.n;
  }
  const cashIn = s.sale + s.income + s.payment_received;
  const cashOut = s.purchase + s.expense + s.payment_made;
  return {
    ...s,
    cashIn,
    cashOut,
    netCash: cashIn - cashOut,
    profit: s.sale + s.credit_sale + s.income - s.purchase - s.credit_purchase - s.expense,
    count,
  };
}

export interface Due {
  party: string;
  receivable: number;
  payable: number;
}

/** Everyone with an open balance, largest first. */
export async function allDues(db: Db, businessId: string): Promise<Due[]> {
  const rows = await db
    .select({
      partyId: transactions.partyId,
      name: parties.name,
      type: transactions.type,
      total: sql<number>`coalesce(sum(${transactions.amountPaisa}), 0)`.mapWith(Number),
    })
    .from(transactions)
    .innerJoin(parties, eq(transactions.partyId, parties.id))
    .where(
      and(
        eq(transactions.businessId, businessId),
        live,
        inArray(transactions.type, [...CUSTOMER_TYPES, ...SUPPLIER_TYPES]),
      ),
    )
    .groupBy(transactions.partyId, parties.name, transactions.type);
  const byParty = new Map<string, Due>();
  for (const r of rows) {
    const d = byParty.get(r.partyId!) ?? { party: r.name, receivable: 0, payable: 0 };
    if (r.type === "credit_sale") d.receivable += r.total;
    if (r.type === "payment_received") d.receivable -= r.total;
    if (r.type === "credit_purchase") d.payable += r.total;
    if (r.type === "payment_made") d.payable -= r.total;
    byParty.set(r.partyId!, d);
  }
  return [...byParty.values()]
    .filter((d) => d.receivable !== 0 || d.payable !== 0)
    .sort((a, b) => Math.abs(b.receivable) + Math.abs(b.payable) - (Math.abs(a.receivable) + Math.abs(a.payable)));
}

export async function recentTransactions(db: Db, businessId: string, limit = 5) {
  return db
    .select({ txn: transactions, party: parties.name })
    .from(transactions)
    .leftJoin(parties, eq(transactions.partyId, parties.id))
    .where(and(eq(transactions.businessId, businessId), live))
    .orderBy(desc(transactions.createdAt))
    .limit(limit);
}
