import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { members, tasks, type Task } from "../db/schema.js";
import { matchName } from "./names.js";

export async function createTask(
  db: Db,
  input: { businessId: string; title: string; assigneeId: string | null; createdBy: string | null; dueAt: Date | null; sourceMessageId: string | null },
): Promise<Task> {
  const [{ next }] = (await db
    .select({ next: sql<number>`coalesce(max(${tasks.number}), 0) + 1`.mapWith(Number) })
    .from(tasks)
    .where(eq(tasks.businessId, input.businessId))) as [{ next: number }];
  const [task] = await db.insert(tasks).values({ ...input, number: next }).returning();
  return task!;
}

export async function openTasks(db: Db, businessId: string, assigneeId?: string) {
  const where = assigneeId
    ? and(eq(tasks.businessId, businessId), eq(tasks.status, "open"), eq(tasks.assigneeId, assigneeId))
    : and(eq(tasks.businessId, businessId), eq(tasks.status, "open"));
  return db
    .select({ task: tasks, assignee: members.name })
    .from(tasks)
    .leftJoin(members, eq(tasks.assigneeId, members.id))
    .where(where)
    .orderBy(asc(tasks.number));
}

/** Finds an open task by its number, or by its spoken title among the given person's (or all) open tasks. */
export async function findOpenTask(
  db: Db,
  businessId: string,
  ref: { number?: number | null; title?: string | null; assigneeId?: string | null },
): Promise<Task | null> {
  if (ref.number) {
    const [t] = await db
      .select()
      .from(tasks)
      .where(and(eq(tasks.businessId, businessId), eq(tasks.number, ref.number), eq(tasks.status, "open")));
    return t ?? null;
  }
  const candidates = (await openTasks(db, businessId, ref.assigneeId ?? undefined)).map((r) => r.task);
  if (ref.title) {
    const byTitle = matchName(ref.title, candidates, (t) => t.title);
    if (byTitle) return byTitle;
    const words = ref.title.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
    const scored = candidates
      .map((t) => ({ t, score: words.filter((w) => t.title.toLowerCase().includes(w)).length }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    if (scored.length === 1 || (scored.length > 1 && scored[0]!.score > scored[1]!.score)) return scored[0]!.t;
  }
  return candidates.length === 1 ? candidates[0]! : null;
}

export async function setTaskStatus(db: Db, taskId: string, status: Task["status"], at: Date): Promise<Task> {
  const [t] = await db
    .update(tasks)
    .set({ status, completedAt: status === "done" ? at : null })
    .where(eq(tasks.id, taskId))
    .returning();
  return t!;
}
