import { and, desc, eq, gte, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { actionLog, members, tasks, transactions } from "../db/schema.js";
import { voidMovement } from "./stock.js";

export type ActionKind =
  | "transaction.create"
  | "task.create"
  | "task.complete"
  | "task.cancel"
  | "member.add"
  | "member.remove"
  | "stock.move";

export async function logAction(
  db: Db,
  entry: { businessId: string; memberId: string | null; messageId: string | null; kind: ActionKind; entityId: string; at: Date; before?: unknown },
): Promise<void> {
  const { at, ...rest } = entry;
  // Use the application clock (not the database's) so the undo window is measured consistently.
  await db.insert(actionLog).values({ ...rest, before: entry.before ?? null, createdAt: at });
}

/**
 * Reverses every change made by the member's most recent message that changed something,
 * if it happened within the undo window. Returns how many changes were reversed.
 */
export async function undoLast(db: Db, memberId: string, now: Date, windowSeconds: number): Promise<number> {
  const since = new Date(now.getTime() - windowSeconds * 1000);
  const [latest] = await db
    .select()
    .from(actionLog)
    .where(and(eq(actionLog.memberId, memberId), isNull(actionLog.undoneAt), gte(actionLog.createdAt, since)))
    .orderBy(desc(actionLog.createdAt))
    .limit(1);
  if (!latest) return 0;

  const batch = await db
    .select()
    .from(actionLog)
    .where(
      latest.messageId
        ? and(eq(actionLog.messageId, latest.messageId), isNull(actionLog.undoneAt))
        : eq(actionLog.id, latest.id),
    );

  for (const entry of batch) {
    switch (entry.kind as ActionKind) {
      case "transaction.create":
        await db.update(transactions).set({ voidedAt: now }).where(eq(transactions.id, entry.entityId));
        break;
      case "task.create":
        await db.update(tasks).set({ status: "cancelled" }).where(eq(tasks.id, entry.entityId));
        break;
      case "task.complete":
      case "task.cancel":
        await db.update(tasks).set({ status: "open", completedAt: null }).where(eq(tasks.id, entry.entityId));
        break;
      case "member.add":
        await db.update(members).set({ active: false }).where(eq(members.id, entry.entityId));
        break;
      case "member.remove":
        await db.update(members).set({ active: true }).where(eq(members.id, entry.entityId));
        break;
      case "stock.move":
        await voidMovement(db, entry.entityId, now);
        break;
    }
    await db.update(actionLog).set({ undoneAt: now }).where(eq(actionLog.id, entry.id));
  }
  return batch.length;
}
