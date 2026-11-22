import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { businesses, members, parties, products, type Business, type Member, type TxnType } from "../db/schema.js";
import { describeQuantity, findOrCreateProduct, findProduct, isLow, listProducts, moveStock } from "../domain/stock.js";
import { addMember, findMemberByName } from "../domain/tenants.js";
import { allDues, findOrCreateParty, findParty, partyBalance, partyKindFor, recentTransactions, recordTransaction, summarize } from "../domain/ledger.js";
import { createTask, findOpenTask, openTasks, setTaskStatus } from "../domain/tasks.js";
import { logAction, undoLast } from "../domain/undo.js";
import type { Action } from "../nlu/schema.js";
import type { ActionResult } from "../nlu/types.js";
import { formatRupees, rupeesToPaisa } from "../util/money.js";
import { normalizePhone } from "../util/phone.js";
import { addDays, periodRange, PKT_OFFSET_MS, type Period } from "../util/time.js";

export interface ExecContext {
  db: Db;
  business: Business;
  member: Member;
  messageId: string;
  now: Date;
  undoWindowSeconds: number;
  /** Paid WhatsApp templates allowed (needed to message customers). */
  templatesEnabled: boolean;
}

export type TemplateKey = "taskAssigned" | "taskUpdate" | "taskReminder" | "dailySummary" | "paymentReminder";

/**
 * A message to someone other than the sender because of an action: a team member
 * (e.g. a task was assigned to them) or an outside phone (e.g. a customer payment reminder).
 */
export interface Notification {
  /** Team member to notify (free-form inside the 24-hour window, template outside it). */
  memberId?: string;
  /** Outside phone to notify; always uses a template, since customers never message the bot. */
  phone?: string;
  result: ActionResult;
  template: TemplateKey;
  templateParams: string[];
}

const STAFF_ALLOWED = new Set<Action["type"]>(["record_transaction", "complete_task", "report", "undo_last", "help", "set_preference", "update_stock"]);
const STOCK_IN = new Set<TxnType>(["purchase", "credit_purchase"]);
const STOCK_OUT = new Set<TxnType>(["sale", "credit_sale"]);
const STAFF_TXN_TYPES = new Set<TxnType>(["sale", "credit_sale", "payment_received"]);
const PARTY_REQUIRED = new Set<TxnType>(["credit_sale", "credit_purchase", "payment_received", "payment_made"]);
const OWNER_ONLY = "Only the owner or a manager can do this";

class ActionError extends Error {}

export async function executeActions(ctx: ExecContext, actions: Action[]): Promise<{ results: ActionResult[]; notifications: Notification[] }> {
  const results: ActionResult[] = [];
  const notifications: Notification[] = [];
  for (const a of actions) {
    try {
      if (ctx.member.role === "staff" && !STAFF_ALLOWED.has(a.type)) throw new ActionError(OWNER_ONLY);
      results.push(await runOne(ctx, a, notifications));
    } catch (err) {
      if (!(err instanceof ActionError)) throw err; // unexpected → roll back the whole message
      results.push({ action: a.type, ok: false, details: {}, error: err.message });
    }
  }
  return { results, notifications };
}

async function runOne(ctx: ExecContext, a: Action, notifications: Notification[]): Promise<ActionResult> {
  const { db, business, member, now } = ctx;
  const isManager = member.role !== "staff";

  switch (a.type) {
    case "record_transaction": {
      const type = a.txn_type;
      if (!type) throw new ActionError("Transaction type unclear");
      if (!a.amount_rupees || a.amount_rupees <= 0) throw new ActionError("Amount missing");
      if (!isManager && !STAFF_TXN_TYPES.has(type)) throw new ActionError(OWNER_ONLY);
      if (PARTY_REQUIRED.has(type) && !a.party_name) throw new ActionError("Customer or supplier name missing");

      const party = a.party_name ? (await findOrCreateParty(db, business.id, a.party_name, partyKindFor(type))).party : null;
      const occurredAt = a.days_ago && a.days_ago > 0 ? addDays(now, -a.days_ago) : now;
      const txn = await recordTransaction(db, {
        businessId: business.id,
        recordedBy: member.id,
        type,
        amountPaisa: rupeesToPaisa(a.amount_rupees),
        partyId: party?.id ?? null,
        item: a.item,
        quantity: a.quantity,
        unit: a.unit,
        category: a.category,
        occurredAt,
        sourceMessageId: ctx.messageId,
      });
      await logAction(db, { businessId: business.id, memberId: member.id, messageId: ctx.messageId, kind: "transaction.create", entityId: txn.id, at: now });

      const details: Record<string, unknown> = {
        txn_type: type,
        amount: formatRupees(txn.amountPaisa),
        party: party?.name ?? null,
        item: a.item,
        quantity: a.quantity,
        unit: a.unit,
        category: a.category,
        date: a.days_ago ? `${a.days_ago} day(s) ago` : "today",
      };
      if (party) {
        const bal = await partyBalance(db, party.id);
        if (bal.receivable) details.party_balance = `${party.name} owes ${formatRupees(bal.receivable)}`;
        if (bal.payable) details.party_balance = `we owe ${party.name} ${formatRupees(bal.payable)}`;
        if (!bal.receivable && !bal.payable && PARTY_REQUIRED.has(type)) details.party_balance = `${party.name} account is settled (0)`;
      }

      // Stock follows purchases (in) and sales (out) when an item and quantity were spoken.
      // Sales only move items already tracked, so one-off sales don't create stock entries.
      if (a.item && a.quantity && a.quantity > 0 && (STOCK_IN.has(type) || STOCK_OUT.has(type))) {
        const product = STOCK_IN.has(type) ? await findOrCreateProduct(db, business.id, a.item, a.unit) : await findProduct(db, business.id, a.item);
        if (product) {
          const moved = await moveStock(db, {
            businessId: business.id,
            productId: product.id,
            delta: STOCK_IN.has(type) ? a.quantity : -a.quantity,
            reason: STOCK_IN.has(type) ? "purchase" : "sale",
            transactionId: txn.id,
            recordedBy: member.id,
            sourceMessageId: ctx.messageId,
          });
          await logAction(db, { businessId: business.id, memberId: member.id, messageId: ctx.messageId, kind: "stock.move", entityId: moved.movementId, at: now });
          details.stock_now = `${moved.product.name}: ${describeQuantity(moved.product)}`;
          if (isLow(moved.product)) details.low_stock_warning = `${moved.product.name} is running low (${describeQuantity(moved.product)})`;
        }
      }
      return { action: a.type, ok: true, details };
    }

    case "update_stock": {
      if (!a.item) throw new ActionError("Which item?");
      const product = await findOrCreateProduct(db, business.id, a.item, a.unit);
      const details: Record<string, unknown> = { item: product.name };
      if (a.low_stock_at !== null && a.low_stock_at >= 0) {
        if (!isManager) throw new ActionError(OWNER_ONLY);
        await db.update(products).set({ lowStockAt: a.low_stock_at }).where(eq(products.id, product.id));
        details.low_stock_alert_at = `${a.low_stock_at}${product.unit ? ` ${product.unit}` : ""}`;
      }
      if (a.quantity !== null) {
        const mode = a.stock_mode ?? "add";
        if (a.quantity < 0 || (mode !== "set" && a.quantity === 0)) throw new ActionError("Quantity missing");
        const delta = mode === "set" ? a.quantity - product.quantity : mode === "add" ? a.quantity : -a.quantity;
        const moved = await moveStock(db, {
          businessId: business.id,
          productId: product.id,
          delta,
          reason: mode === "set" ? "count" : "adjust",
          recordedBy: member.id,
          sourceMessageId: ctx.messageId,
        });
        await logAction(db, { businessId: business.id, memberId: member.id, messageId: ctx.messageId, kind: "stock.move", entityId: moved.movementId, at: now });
        details.change = mode;
        details.stock_now = describeQuantity(moved.product);
        if (isLow(moved.product)) details.low_stock_warning = `${moved.product.name} is running low`;
      } else if (details.low_stock_alert_at === undefined) {
        throw new ActionError("Quantity missing");
      }
      return { action: a.type, ok: true, details };
    }

    case "set_party_phone": {
      if (!a.party_name) throw new ActionError("Whose number?");
      const phone = a.party_phone ? normalizePhone(a.party_phone) : null;
      if (!phone) throw new ActionError("Phone number missing or invalid");
      const { party } = await findOrCreateParty(db, business.id, a.party_name, "customer");
      await db.update(parties).set({ phone }).where(eq(parties.id, party.id));
      return { action: a.type, ok: true, details: { party: party.name, phone: `+${phone}` } };
    }

    case "remind_payment": {
      if (!ctx.templatesEnabled) {
        throw new ActionError("Customer reminders are switched off because they need paid WhatsApp templates. Call or message the customer yourself");
      }
      if (!a.party_name) throw new ActionError("Who should be reminded?");
      const party = await findParty(db, business.id, a.party_name);
      if (!party) throw new ActionError(`No account found for ${a.party_name}`);
      if (!party.phone) throw new ActionError(`No phone number saved for ${party.name}. Say: "${party.name} ka number 03xx..."`);
      const bal = await partyBalance(db, party.id);
      if (bal.receivable <= 0) throw new ActionError(`${party.name} does not owe anything`);
      const amount = formatRupees(bal.receivable);
      notifications.push({
        phone: party.phone,
        result: { action: "payment_reminder", ok: true, details: { party: party.name, amount, business: business.name } },
        template: "paymentReminder",
        templateParams: [party.name, amount, business.name],
      });
      return { action: a.type, ok: true, details: { party: party.name, amount_due: amount, sent_to: `+${party.phone}` } };
    }

    case "assign_task": {
      if (!a.task_title) throw new ActionError("Task description missing");
      let assignee: Member | null = null;
      if (a.assignee_name) {
        assignee = await findMemberByName(db, business.id, a.assignee_name);
        if (!assignee) throw new ActionError(`No team member named ${a.assignee_name}. Add them first with their phone number`);
      }
      const dueAt = parseDue(a.due_at_iso);
      const task = await createTask(db, {
        businessId: business.id,
        title: a.task_title,
        assigneeId: assignee?.id ?? null,
        createdBy: member.id,
        dueAt,
        sourceMessageId: ctx.messageId,
      });
      await logAction(db, { businessId: business.id, memberId: member.id, messageId: ctx.messageId, kind: "task.create", entityId: task.id, at: now });
      const details = { task_number: task.number, title: task.title, assignee: assignee?.name ?? member.name, due: dueAt ? formatPkt(dueAt) : null };
      if (assignee && assignee.id !== member.id) {
        notifications.push({
          memberId: assignee.id,
          result: { action: "task_assigned_to_you", ok: true, details: { ...details, assigned_by: member.name, business: business.name } },
          template: "taskAssigned",
          templateParams: [assignee.name, task.title, member.name],
        });
      }
      return { action: a.type, ok: true, details };
    }

    case "complete_task":
    case "cancel_task": {
      const status = a.type === "complete_task" ? "done" : "cancelled";
      const task = await findOpenTask(db, business.id, {
        number: a.task_number,
        title: a.task_title,
        assigneeId: isManager ? null : member.id,
      });
      if (!task) throw new ActionError("Could not find which open task was meant. Say the task number");
      if (!isManager && task.assigneeId !== member.id) throw new ActionError("This task is assigned to someone else");
      await setTaskStatus(db, task.id, status, now);
      await logAction(db, {
        businessId: business.id,
        memberId: member.id,
        messageId: ctx.messageId,
        kind: status === "done" ? "task.complete" : "task.cancel",
        entityId: task.id,
        at: now,
      });
      const details = { task_number: task.number, title: task.title, done_by: member.name };
      if (status === "done" && task.createdBy && task.createdBy !== member.id) {
        notifications.push({
          memberId: task.createdBy,
          result: { action: "task_completed_by_staff", ok: true, details },
          template: "taskUpdate",
          templateParams: [member.name, task.title],
        });
      }
      return { action: a.type, ok: true, details };
    }

    case "report":
      return { action: a.type, ok: true, details: await report(ctx, a) };

    case "add_member": {
      if (!a.member_name) throw new ActionError("Name of the new member missing");
      const phone = a.member_phone ? normalizePhone(a.member_phone) : null;
      if (!phone) throw new ActionError("Phone number missing or invalid");
      const { member: added } = await addMember(db, business.id, { name: a.member_name, phone, role: a.member_role ?? "staff" });
      await logAction(db, { businessId: business.id, memberId: member.id, messageId: ctx.messageId, kind: "member.add", entityId: added.id, at: now });
      return {
        action: a.type,
        ok: true,
        details: { name: added.name, phone: `+${phone}`, role: added.role, next_step: `${added.name} should send any voice note to this WhatsApp number to start` },
      };
    }

    case "remove_member": {
      if (!a.member_name) throw new ActionError("Which member to remove?");
      const target = await findMemberByName(db, business.id, a.member_name);
      if (!target) throw new ActionError(`No team member named ${a.member_name}`);
      if (target.role === "owner") throw new ActionError("The owner cannot be removed");
      await db.update(members).set({ active: false }).where(eq(members.id, target.id));
      await logAction(db, { businessId: business.id, memberId: member.id, messageId: ctx.messageId, kind: "member.remove", entityId: target.id, at: now });
      return { action: a.type, ok: true, details: { name: target.name } };
    }

    case "undo_last": {
      const undone = await undoLast(db, member.id, now, ctx.undoWindowSeconds);
      if (!undone) throw new ActionError("Nothing recent to undo");
      return { action: a.type, ok: true, details: { undone } };
    }

    case "set_preference": {
      const details: Record<string, unknown> = {};
      if (a.voice_replies !== null) {
        if (!isManager) throw new ActionError(OWNER_ONLY);
        await db.update(businesses).set({ voiceReplies: a.voice_replies }).where(eq(businesses.id, business.id));
        business.voiceReplies = a.voice_replies;
        details.voice_replies = a.voice_replies;
      }
      if (a.reply_language) {
        await db.update(members).set({ language: a.reply_language }).where(eq(members.id, member.id));
        member.language = a.reply_language;
        details.reply_language = a.reply_language;
      }
      return { action: a.type, ok: true, details };
    }

    case "register_business":
      throw new ActionError("You are already registered");

    case "help":
      return { action: a.type, ok: true, details: { role: member.role } };
  }
}

async function report(ctx: ExecContext, a: Action): Promise<Record<string, unknown>> {
  const { db, business, member, now } = ctx;
  const isManager = member.role !== "staff";
  const kind = a.report ?? "summary";
  if (!isManager && kind !== "open_tasks" && kind !== "stock") throw new ActionError(OWNER_ONLY);

  switch (kind) {
    case "summary": {
      const period: Period = a.period ?? "today";
      const { from, to } = periodRange(period, now);
      const s = await summarize(db, business.id, from, to);
      const f = formatRupees;
      return {
        report: "summary",
        period,
        entries: s.count,
        sales: f(s.sale),
        credit_sales: f(s.credit_sale),
        purchases: f(s.purchase + s.credit_purchase),
        expenses: f(s.expense),
        other_income: f(s.income),
        payments_received: f(s.payment_received),
        payments_made: f(s.payment_made),
        profit: f(s.profit),
        cash_in: f(s.cashIn),
        cash_out: f(s.cashOut),
        net_cash: f(s.netCash),
        spoken: `${period}: sale ${f(s.sale + s.credit_sale)}, kharcha ${f(s.expense)}, munafa ${f(s.profit)}, cash ${f(s.netCash)}.`,
      };
    }
    case "party_balance": {
      if (!a.party_name) throw new ActionError("Whose balance?");
      const party = await findParty(db, business.id, a.party_name);
      if (!party) throw new ActionError(`No account found for ${a.party_name}`);
      const bal = await partyBalance(db, party.id);
      return {
        report: "party_balance",
        party: party.name,
        they_owe_us: formatRupees(Math.max(bal.receivable, 0)),
        we_owe_them: formatRupees(Math.max(bal.payable, 0)),
        spoken: `${party.name}: lene ${formatRupees(Math.max(bal.receivable, 0))}, dene ${formatRupees(Math.max(bal.payable, 0))}.`,
      };
    }
    case "all_dues": {
      const dues = await allDues(db, business.id);
      const receivable = dues.filter((d) => d.receivable > 0);
      const payable = dues.filter((d) => d.payable > 0);
      const total = (xs: number[]) => formatRupees(xs.reduce((s, x) => s + x, 0));
      return {
        report: "all_dues",
        total_to_collect: total(receivable.map((d) => d.receivable)),
        total_to_pay: total(payable.map((d) => d.payable)),
        top_to_collect: receivable.slice(0, 5).map((d) => ({ party: d.party, amount: formatRupees(d.receivable) })),
        top_to_pay: payable.slice(0, 5).map((d) => ({ party: d.party, amount: formatRupees(d.payable) })),
        spoken: `Lene hain ${total(receivable.map((d) => d.receivable))}, dene hain ${total(payable.map((d) => d.payable))}.`,
      };
    }
    case "open_tasks": {
      let assigneeId: string | undefined = isManager ? undefined : member.id;
      if (isManager && a.assignee_name) {
        const who = await findMemberByName(db, business.id, a.assignee_name);
        if (!who) throw new ActionError(`No team member named ${a.assignee_name}`);
        assigneeId = who.id;
      }
      const rows = await openTasks(db, business.id, assigneeId);
      return {
        report: "open_tasks",
        count: rows.length,
        tasks: rows.slice(0, 10).map((r) => ({
          number: r.task.number,
          title: r.task.title,
          assignee: r.assignee,
          due: r.task.dueAt ? formatPkt(r.task.dueAt) : null,
        })),
        spoken: rows.length ? `${rows.length} kaam baqi: ${rows.slice(0, 3).map((r) => `#${r.task.number} ${r.task.title}`).join(", ")}.` : "Koi kaam baqi nahi.",
      };
    }
    case "stock": {
      if (a.item) {
        const p = await findProduct(db, business.id, a.item);
        if (!p) throw new ActionError(`${a.item} is not being tracked in stock yet`);
        return { report: "stock", item: p.name, quantity: describeQuantity(p), low: isLow(p), spoken: `${p.name}: ${describeQuantity(p)}.` };
      }
      const all = await listProducts(db, business.id);
      const low = all.filter(isLow);
      return {
        report: "stock",
        items: all.slice(0, 15).map((p) => ({ item: p.name, quantity: describeQuantity(p), low: isLow(p) })),
        running_low: low.map((p) => p.name),
        spoken: all.length ? `Stock: ${all.slice(0, 5).map((p) => `${p.name} ${describeQuantity(p)}`).join(", ")}.` : "Abhi koi stock darj nahi.",
      };
    }
    case "recent_transactions": {
      const rows = await recentTransactions(db, business.id, 5);
      return {
        report: "recent_transactions",
        entries: rows.map((r) => ({ type: r.txn.type, amount: formatRupees(r.txn.amountPaisa), party: r.party, item: r.txn.item })),
        spoken: rows.map((r) => `${r.txn.type} ${formatRupees(r.txn.amountPaisa)}`).join(", ") || "Koi entry nahi.",
      };
    }
  }
}

function parseDue(iso: string | null): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "22 Nov 2026, 09:00" in Pakistan time */
export function formatPkt(d: Date): string {
  const local = new Date(d.getTime() + PKT_OFFSET_MS);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${local.getUTCDate()} ${months[local.getUTCMonth()]} ${local.getUTCFullYear()}, ${local.toISOString().slice(11, 16)}`;
}
