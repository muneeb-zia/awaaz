import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tasks } from "../../src/db/schema.js";
import { findProduct } from "../../src/domain/stock.js";
import { addMember, createBusiness } from "../../src/domain/tenants.js";
import { RATE_LIMIT_TEXT, TOO_LONG_TEXT } from "../../src/pipeline/handle-message.js";
import { runScheduledJobs } from "../../src/scheduler/scheduler.js";
import { createHarness, type Harness } from "../helpers.js";

const SHOP = { number: "PN_SHOP", owner: "923101111111" };
const MANAGER = "923102222222";
const STAFF = "923103333333";
const CUSTOMER = "923107777777";

let h: Harness;
let shopId: string;

beforeAll(async () => {
  h = await createHarness();
  const db = h.database.db;
  shopId = (await createBusiness(db, { name: "Karim General Store", type: "kiryana", ownerName: "Karim", ownerPhone: SHOP.owner, waPhoneNumberId: SHOP.number })).business.id;
  await addMember(db, shopId, { name: "Nadia", phone: MANAGER, role: "manager" });
  await addMember(db, shopId, { name: "Shahid", phone: STAFF, role: "staff" });
});
afterAll(() => h.close());
beforeEach(() => h.messenger.clear());

const say = (from: string, transcript: string) => h.voice(from, transcript, { to: SHOP.number });

describe("stock tracking", () => {
  it("adds stock when goods are bought", async () => {
    h.extractor.when("das bori cheeni li tees hazar ki", [
      { type: "record_transaction", txn_type: "purchase", amount_rupees: 30000, item: "cheeni", quantity: 10, unit: "bori" },
    ]);
    const reply = await say(SHOP.owner, "das bori cheeni li tees hazar ki");
    expect(reply).toContain("Stock: cheeni: 10 bori");
  });

  it("removes stock when sold and warns when it runs low", async () => {
    h.extractor
      .when("jab aath bori reh jaye to batana", [{ type: "update_stock", item: "cheeni", low_stock_at: 8 }])
      .when("do bori cheeni bechi chhe hazar ki", [{ type: "record_transaction", txn_type: "sale", amount_rupees: 6000, item: "cheeni", quantity: 2, unit: "bori" }]);
    await say(SHOP.owner, "jab aath bori reh jaye to batana");
    const reply = await say(SHOP.owner, "do bori cheeni bechi chhe hazar ki");
    expect(reply).toContain("cheeni: 8 bori");
    expect(reply).toContain("Stock kam hai");
  });

  it("does not create stock entries for one-off sales of untracked items", async () => {
    h.extractor.when("ek kursi bechi do hazar ki", [{ type: "record_transaction", txn_type: "sale", amount_rupees: 2000, item: "kursi", quantity: 1 }]);
    await say(SHOP.owner, "ek kursi bechi do hazar ki");
    expect(await findProduct(h.database.db, shopId, "kursi")).toBeNull();
  });

  it("lets staff record a stock count", async () => {
    h.extractor.when("godown mein chalees bori cheeni hai", [{ type: "update_stock", item: "cheeni", quantity: 40, stock_mode: "set" }]);
    const reply = await say(STAFF, "godown mein chalees bori cheeni hai");
    expect(reply).toContain("40 bori");
    expect((await findProduct(h.database.db, shopId, "cheeni"))!.quantity).toBe(40);
  });

  it("reports stock levels", async () => {
    h.extractor.when("cheeni kitni hai", [{ type: "report", report: "stock", item: "cheeni" }]);
    expect(await say(SHOP.owner, "cheeni kitni hai")).toContain("cheeni: 40 bori");
  });

  it("undo reverses the stock change together with the purchase", async () => {
    h.extractor
      .when("paanch bori aur li pandrah hazar ki", [{ type: "record_transaction", txn_type: "purchase", amount_rupees: 15000, item: "cheeni", quantity: 5, unit: "bori" }])
      .when("ye wala cancel karo", [{ type: "undo_last" }]);
    await say(SHOP.owner, "paanch bori aur li pandrah hazar ki");
    expect((await findProduct(h.database.db, shopId, "cheeni"))!.quantity).toBe(45);
    await say(SHOP.owner, "ye wala cancel karo");
    expect((await findProduct(h.database.db, shopId, "cheeni"))!.quantity).toBe(40);
  });
});

describe("customer payment reminders", () => {
  it("asks for the customer's number first", async () => {
    h.extractor
      .when("jameel ko teen hazar udhaar diya", [{ type: "record_transaction", txn_type: "credit_sale", amount_rupees: 3000, party_name: "Jameel" }])
      .when("jameel ko yaad dihani karao", [{ type: "remind_payment", party_name: "Jameel" }]);
    await say(SHOP.owner, "jameel ko teen hazar udhaar diya");
    const reply = await say(SHOP.owner, "jameel ko yaad dihani karao");
    expect(reply).toContain("No phone number saved for Jameel");
    expect(h.messenger.to(CUSTOMER)).toHaveLength(0);
  });

  it("sends the customer an approved template with the amount due", async () => {
    h.extractor.when("jameel ka number 0310 7777777", [{ type: "set_party_phone", party_name: "Jameel", party_phone: "0310 7777777" }]);
    await say(SHOP.owner, "jameel ka number 0310 7777777");
    const reply = await say(SHOP.owner, "jameel ko yaad dihani karao");
    expect(reply).toContain("Rs 3,000");
    expect(h.messenger.to(CUSTOMER)).toEqual([
      { from: SHOP.number, to: CUSTOMER, kind: "template", body: "payment_reminder(Jameel | Rs 3,000 | Karim General Store)" },
    ]);
  });

  it("is owner-only", async () => {
    const reply = await say(STAFF, "jameel ko yaad dihani karao");
    expect(reply).toContain("Only the owner or a manager");
  });
});

describe("scheduled jobs", () => {
  it("sends nothing before the summary hour", async () => {
    h.clock.now = new Date("2026-11-22T15:00:00Z"); // 20:00 PKT
    expect((await runScheduledJobs(h.deps)).summaries).toBe(0);
  });

  it("sends the daily summary to owner and manager once, using a template outside the 24-hour window", async () => {
    h.clock.now = new Date("2026-11-22T16:05:00Z"); // 21:05 PKT
    h.messenger.clear();
    const first = await runScheduledJobs(h.deps);
    expect(first.summaries).toBe(2);

    const owner = h.messenger.to(SHOP.owner);
    expect(owner.map((m) => m.kind)).toEqual(["voice", "text"]); // owner messaged today → normal message
    expect(owner[1]!.body).toContain("Aaj ka hisaab");
    const manager = h.messenger.to(MANAGER);
    expect(manager).toHaveLength(1);
    expect(manager[0]!.kind).toBe("template"); // manager never messaged → template
    expect(manager[0]!.body).toMatch(/^daily_summary\(Nadia \| Rs /);

    h.messenger.clear();
    expect((await runScheduledJobs(h.deps)).summaries).toBe(0);
    expect(h.messenger.sent).toHaveLength(0);
  });

  it("reminds the assignee once when a task is due within the hour", async () => {
    h.clock.now = new Date("2026-11-23T04:00:00Z"); // 09:00 PKT next day
    h.extractor
      .when("shahid ko bolo das baje dukaan ka shutter theek karwaye", [
        { type: "assign_task", task_title: "Shutter theek karwana", assignee_name: "Shahid", due_at_iso: "2026-11-23T10:00:00+05:00" },
      ])
      .when("nadia ko bolo shaam ko bank jaye", [
        { type: "assign_task", task_title: "Bank jana", assignee_name: "Nadia", due_at_iso: "2026-11-23T18:00:00+05:00" },
      ]);
    await say(SHOP.owner, "shahid ko bolo das baje dukaan ka shutter theek karwaye");
    await say(SHOP.owner, "nadia ko bolo shaam ko bank jaye");
    h.messenger.clear();

    const r = await runScheduledJobs(h.deps);
    expect(r.reminders).toBe(1);
    const toStaff = h.messenger.to(STAFF);
    expect(toStaff.at(-1)!.body).toContain("Shutter theek karwana");
    expect(h.messenger.to(MANAGER).some((m) => m.body.includes("Bank jana") && m.body.includes("task_reminder"))).toBe(false);

    expect((await runScheduledJobs(h.deps)).reminders).toBe(0);
    const [task] = await h.database.db.select().from(tasks).where(eq(tasks.title, "Shutter theek karwana"));
    expect(task!.reminderSentAt).not.toBeNull();
  });
});

describe("abuse and cost protection", () => {
  it("rejects voice notes that are too large", async () => {
    const previous = h.deps.settings.maxAudioBytes;
    h.deps.settings.maxAudioBytes = 10;
    const reply = await say(SHOP.owner, "ye bohat lamba voice note hai jo limit se bara hai");
    h.deps.settings.maxAudioBytes = previous;
    expect(reply).toBe(TOO_LONG_TEXT);
  });

  it("warns once, then silently ignores a sender who floods the number", async () => {
    const previous = h.deps.settings.rateLimit;
    h.deps.settings.rateLimit = { messages: 3, windowSeconds: 600 };
    const flooder = "923109999999";
    await addMember(h.database.db, shopId, { name: "Flood", phone: flooder, role: "staff" });
    const replies: string[] = [];
    for (let i = 0; i < 5; i++) {
      h.messenger.clear();
      await say(flooder, `message ${i}`);
      replies.push(h.messenger.to(flooder).filter((m) => m.kind === "text").at(-1)?.body ?? "(none)");
    }
    h.deps.settings.rateLimit = previous;
    expect(replies[3]).toBe(RATE_LIMIT_TEXT);
    expect(replies[4]).toBe("(none)");
    expect(replies.slice(0, 3).every((r) => r !== RATE_LIMIT_TEXT)).toBe(true);
  });
});
