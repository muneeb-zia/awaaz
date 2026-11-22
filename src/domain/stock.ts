import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { products, stockMovements, type Product } from "../db/schema.js";
import { matchName, nameKey } from "./names.js";

export async function listProducts(db: Db, businessId: string): Promise<Product[]> {
  return db.select().from(products).where(eq(products.businessId, businessId)).orderBy(asc(products.name));
}

export async function findProduct(db: Db, businessId: string, spoken: string): Promise<Product | null> {
  return matchName(spoken, await listProducts(db, businessId), (p) => p.name);
}

export async function findOrCreateProduct(db: Db, businessId: string, spoken: string, unit: string | null): Promise<Product> {
  const found = await findProduct(db, businessId, spoken);
  if (found) {
    if (!found.unit && unit) await db.update(products).set({ unit }).where(eq(products.id, found.id));
    return found;
  }
  const [created] = await db
    .insert(products)
    .values({ businessId, name: spoken.trim(), nameKey: nameKey(spoken), unit })
    .onConflictDoNothing()
    .returning();
  if (created) return created;
  const [existing] = await db.select().from(products).where(and(eq(products.businessId, businessId), eq(products.nameKey, nameKey(spoken))));
  return existing!;
}

export interface MoveInput {
  businessId: string;
  productId: string;
  delta: number;
  reason: "purchase" | "sale" | "adjust" | "count";
  transactionId?: string | null;
  recordedBy: string | null;
  sourceMessageId: string | null;
}

/** Applies a stock change atomically (quantity = quantity + delta) and records the movement. */
export async function moveStock(db: Db, input: MoveInput): Promise<{ movementId: string; product: Product }> {
  const [product] = await db
    .update(products)
    .set({ quantity: sql`${products.quantity} + ${input.delta}` })
    .where(eq(products.id, input.productId))
    .returning();
  const [movement] = await db.insert(stockMovements).values(input).returning({ id: stockMovements.id });
  return { movementId: movement!.id, product: product! };
}

/** Reverses a movement (used by undo). */
export async function voidMovement(db: Db, movementId: string, at: Date): Promise<void> {
  const [m] = await db.update(stockMovements).set({ voidedAt: at }).where(eq(stockMovements.id, movementId)).returning();
  if (m) await db.update(products).set({ quantity: sql`${products.quantity} - ${m.delta}` }).where(eq(products.id, m.productId));
}

export function isLow(p: Product): boolean {
  return p.lowStockAt !== null && p.quantity <= p.lowStockAt;
}

export function describeQuantity(p: Product): string {
  const q = Number.isInteger(p.quantity) ? String(p.quantity) : p.quantity.toFixed(2);
  return `${q}${p.unit ? ` ${p.unit}` : ""}`;
}
