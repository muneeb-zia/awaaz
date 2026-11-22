import { and, eq, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import { businesses, members, scheduledRuns, tasks } from "../db/schema.js";
import { allDues, summarize } from "../domain/ledger.js";
import { isLow, listProducts } from "../domain/stock.js";
import { formatPkt } from "../pipeline/executor.js";
import { deliverNotification, sendingNumber, type PipelineDeps } from "../pipeline/handle-message.js";
import { formatRupees } from "../util/money.js";
import { periodRange, PKT_OFFSET_MS } from "../util/time.js";

/** How early before a task's due time the assignee is reminded. */
const REMINDER_LEAD_MS = 60 * 60 * 1000;

export interface ScheduleResult {
  summaries: number;
  reminders: number;
}

/**
 * Runs every due scheduled job once. Safe to call every minute from several app instances:
 * each job is claimed in the database (unique run key / conditional update) before it sends anything.
 */
export async function runScheduledJobs(deps: PipelineDeps, now: Date = deps.now()): Promise<ScheduleResult> {
  return { summaries: await dailySummaries(deps, now), reminders: await taskReminders(deps, now) };
}

async function dailySummaries(deps: PipelineDeps, now: Date): Promise<number> {
  const { db } = deps;
  const local = new Date(now.getTime() + PKT_OFFSET_MS);
  const hour = local.getUTCHours();
  const day = local.toISOString().slice(0, 10);
  let sent = 0;

  const due = await db.select().from(businesses).where(and(isNotNull(businesses.dailySummaryHour), lte(businesses.dailySummaryHour, hour)));
  for (const business of due) {
    const [claimed] = await db
      .insert(scheduledRuns)
      .values({ kind: "daily_summary", key: `${business.id}:${day}`, ranAt: now })
      .onConflictDoNothing()
      .returning({ id: scheduledRuns.id });
    if (!claimed) continue;

    const { from, to } = periodRange("today", now);
    const s = await summarize(db, business.id, from, to);
    if (s.count === 0) continue; // nothing happened today: don't send an empty summary

    const dues = await allDues(db, business.id);
    const toCollect = dues.reduce((sum, d) => sum + Math.max(d.receivable, 0), 0);
    const low = (await listProducts(db, business.id)).filter(isLow).map((p) => p.name);
    const details = {
      business: business.name,
      date: day,
      entries: s.count,
      sales: formatRupees(s.sale + s.credit_sale),
      expenses: formatRupees(s.expense),
      profit: formatRupees(s.profit),
      net_cash: formatRupees(s.netCash),
      total_dues_to_collect: formatRupees(toCollect),
      running_low: low,
    };

    const recipients = await db
      .select()
      .from(members)
      .where(and(eq(members.businessId, business.id), eq(members.active, true), inArray(members.role, ["owner", "manager"])));
    for (const r of recipients) {
      try {
        await deliverNotification(
          deps,
          business,
          sendingNumber(deps, business),
          {
            memberId: r.id,
            result: { action: "daily_summary", ok: true, details },
            template: "dailySummary",
            templateParams: [r.name, details.sales, details.expenses, details.profit],
          },
          now,
        );
        sent++;
      } catch (err) {
        deps.log.warn({ businessId: business.id, error: err instanceof Error ? err.message : String(err) }, "daily summary failed");
      }
    }
  }
  return sent;
}

async function taskReminders(deps: PipelineDeps, now: Date): Promise<number> {
  const { db } = deps;
  const soon = new Date(now.getTime() + REMINDER_LEAD_MS);
  const due = await db
    .select({ task: tasks, business: businesses })
    .from(tasks)
    .innerJoin(businesses, eq(tasks.businessId, businesses.id))
    .where(and(eq(tasks.status, "open"), isNotNull(tasks.dueAt), isNotNull(tasks.assigneeId), isNull(tasks.reminderSentAt), lte(tasks.dueAt, soon)));

  let sent = 0;
  for (const { task, business } of due) {
    // Claim the reminder first so a parallel run cannot send it too.
    const [claimed] = await db
      .update(tasks)
      .set({ reminderSentAt: now })
      .where(and(eq(tasks.id, task.id), isNull(tasks.reminderSentAt)))
      .returning({ id: tasks.id });
    if (!claimed) continue;

    const [assignee] = await db.select().from(members).where(eq(members.id, task.assigneeId!));
    if (!assignee) continue;
    const due = formatPkt(task.dueAt!);
    try {
      const delivered = await deliverNotification(
        deps,
        business,
        sendingNumber(deps, business),
        {
          memberId: assignee.id,
          result: { action: "task_reminder", ok: true, details: { task_number: task.number, title: task.title, due, overdue: task.dueAt! < now } },
          template: "taskReminder",
          templateParams: [assignee.name, task.title, due],
        },
        now,
      );
      if (delivered) sent++;
    } catch (err) {
      deps.log.warn({ taskId: task.id, error: err instanceof Error ? err.message : String(err) }, "task reminder failed");
    }
  }
  return sent;
}

/** Starts a once-a-minute loop. Returns a function that stops it. */
export function startScheduler(deps: PipelineDeps, intervalMs = 60_000): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await runScheduledJobs(deps);
      if (r.summaries || r.reminders) deps.log.info(r, "scheduled jobs sent");
    } catch (err) {
      deps.log.error({ error: err instanceof Error ? err.message : String(err) }, "scheduler tick failed");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  void tick();
  return () => clearInterval(timer);
}
