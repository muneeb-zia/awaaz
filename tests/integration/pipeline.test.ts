import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { businesses, members, messages, tasks, transactions } from "../../src/db/schema.js";
import { allDues, partyBalance, findParty } from "../../src/domain/ledger.js";
import { createBusiness, addMember } from "../../src/domain/tenants.js";
import { SORRY_TEXT } from "../../src/pipeline/handle-message.js";
import { createHarness, inboundPayload, SHARED_NUMBER, type Harness } from "../helpers.js";

// Three pilot businesses, each with its own dedicated WhatsApp number.
const KIRYANA = { number: "PN_KIRYANA", owner: "923001111111" };
const TAILOR = { number: "PN_TAILOR", owner: "923002222222" };
const POULTRY = { number: "PN_POULTRY", owner: "923003333333" };
const BILAL = "923004444444"; // staff at the kiryana store

let h: Harness;
let kiryanaId: string;

beforeAll(async () => {
  h = await createHarness();
  const db = h.database.db;
  kiryanaId = (await createBusiness(db, { name: "Ali Kiryana Store", type: "kiryana", ownerName: "Ali", ownerPhone: KIRYANA.owner, waPhoneNumberId: KIRYANA.number })).business.id;
  await createBusiness(db, { name: "Rehman Tailors", type: "tailor", ownerName: "Rehman", ownerPhone: TAILOR.owner, waPhoneNumberId: TAILOR.number, language: "pa" });
  await createBusiness(db, { name: "Gul Poultry Farm", type: "poultry", ownerName: "Gul Khan", ownerPhone: POULTRY.owner, waPhoneNumberId: POULTRY.number, language: "ps" });
});
afterAll(() => h.close());
beforeEach(() => h.messenger.clear());

const live = (businessId: string) => and(eq(transactions.businessId, businessId), isNull(transactions.voidedAt));

describe("webhook", () => {
  it("answers Meta's verification handshake", async () => {
    const ok = await h.app.inject({ url: "/webhook?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=12345" });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe("12345");
    const bad = await h.app.inject({ url: "/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1" });
    expect(bad.statusCode).toBe(403);
  });

  it("rejects payloads with a bad signature", async () => {
    const res = await h.postWebhook(inboundPayload({ to: KIRYANA.number, from: KIRYANA.owner, message: { id: "x", type: "text", text: { body: "hi" } } }), "sha256=deadbeef");
    expect(res.statusCode).toBe(401);
  });

  it("processes a message delivered twice only once", async () => {
    h.extractor.when("das hazar ki sale", [{ type: "record_transaction", txn_type: "sale", amount_rupees: 10000 }]);
    const payload = inboundPayload({ to: TAILOR.number, from: TAILOR.owner, message: { id: "wamid.dup", type: "text", text: { body: "das hazar ki sale" } } });
    await h.postWebhook(payload);
    await h.postWebhook(payload);
    const [biz] = await h.database.db.select().from(businesses).where(eq(businesses.waPhoneNumberId, TAILOR.number));
    const rows = await h.database.db.select().from(transactions).where(live(biz!.id));
    expect(rows).toHaveLength(1);
  });
});

describe("kiryana store: ledger and khata", () => {
  it("records a cash sale and replies with text and a voice note", async () => {
    h.extractor.when("aaj barah hazar ki sale hui", [{ type: "record_transaction", txn_type: "sale", amount_rupees: 12000 }]);
    const reply = await h.voice(KIRYANA.owner, "aaj barah hazar ki sale hui", { to: KIRYANA.number });
    expect(reply).toContain("Rs 12,000");
    const kinds = h.messenger.to(KIRYANA.owner).map((m) => m.kind);
    expect(kinds).toEqual(["voice", "text"]);
    expect(h.messenger.sent[0]!.from).toBe(KIRYANA.number);
  });

  it("tracks udhaar given and paid back per customer", async () => {
    h.extractor
      .when("aslam ko dhai hazar ka saman udhaar diya", [{ type: "record_transaction", txn_type: "credit_sale", amount_rupees: 2500, party_name: "Aslam" }])
      .when("aslam bhai ne hazar rupay wapas kiye", [{ type: "record_transaction", txn_type: "payment_received", amount_rupees: 1000, party_name: "Aslam bhai" }]);
    await h.voice(KIRYANA.owner, "aslam ko dhai hazar ka saman udhaar diya", { to: KIRYANA.number });
    const reply = await h.voice(KIRYANA.owner, "aslam bhai ne hazar rupay wapas kiye", { to: KIRYANA.number });
    expect(reply).toContain("Aslam owes Rs 1,500");
    const party = await findParty(h.database.db, kiryanaId, "Aslam");
    expect(await partyBalance(h.database.db, party!.id)).toEqual({ receivable: 150000, payable: 0 });
  });

  it("handles several actions in one voice note", async () => {
    h.extractor.when("paanch hazar ki sale aur aath sau ka bijli ka bill", [
      { type: "record_transaction", txn_type: "sale", amount_rupees: 5000 },
      { type: "record_transaction", txn_type: "expense", amount_rupees: 800, category: "electricity" },
    ]);
    const reply = await h.voice(KIRYANA.owner, "paanch hazar ki sale aur aath sau ka bijli ka bill", { to: KIRYANA.number });
    expect(reply).toContain("Rs 5,000");
    expect(reply).toContain("Rs 800");
  });

  it("gives today's summary", async () => {
    h.extractor.when("aaj ka hisaab batao", [{ type: "report", report: "summary", period: "today" }]);
    const reply = await h.voice(KIRYANA.owner, "aaj ka hisaab batao", { to: KIRYANA.number });
    // sales 12,000 + 5,000 cash + 2,500 credit = 19,500; expense 800; profit 18,700
    expect(reply).toContain("sale Rs 19,500");
    expect(reply).toContain("kharcha Rs 800");
    expect(reply).toContain("munafa Rs 18,700");
  });

  it("lists who owes money", async () => {
    const dues = await allDues(h.database.db, kiryanaId);
    expect(dues).toEqual([{ party: "Aslam", receivable: 150000, payable: 0 }]);
  });

  it("asks a question instead of guessing when the amount is missing", async () => {
    h.extractor.when("rashid ko udhaar diya", [], { ask: "Rashid ko kitne rupay ka udhaar diya?" });
    const before = (await h.database.db.select().from(transactions).where(live(kiryanaId))).length;
    const reply = await h.voice(KIRYANA.owner, "rashid ko udhaar diya", { to: KIRYANA.number });
    expect(reply).toBe("Rashid ko kitne rupay ka udhaar diya?");
    expect((await h.database.db.select().from(transactions).where(live(kiryanaId))).length).toBe(before);
  });

  it("undoes the last voice note", async () => {
    h.extractor
      .when("pachaas hazar ki sale", [{ type: "record_transaction", txn_type: "sale", amount_rupees: 50000 }])
      .when("galti ho gayi cancel karo", [{ type: "undo_last" }]);
    await h.voice(KIRYANA.owner, "pachaas hazar ki sale", { to: KIRYANA.number });
    const reply = await h.voice(KIRYANA.owner, "galti ho gayi cancel karo", { to: KIRYANA.number });
    expect(reply).toContain("wapas");
    const rows = await h.database.db.select().from(transactions).where(and(live(kiryanaId), eq(transactions.amountPaisa, 5_000_000)));
    expect(rows).toHaveLength(0);
  });
});

describe("kiryana store: staff and tasks", () => {
  it("lets the owner add a staff member by voice", async () => {
    h.extractor.when("bilal ko add karo number 0300 4444444", [{ type: "add_member", member_name: "Bilal", member_phone: "0300 4444444" }]);
    const reply = await h.voice(KIRYANA.owner, "bilal ko add karo number 0300 4444444", { to: KIRYANA.number });
    expect(reply).toContain("Bilal");
    const [bilal] = await h.database.db.select().from(members).where(eq(members.phone, BILAL));
    expect(bilal).toMatchObject({ role: "staff", businessId: kiryanaId });
  });

  it("notifies staff with a template when they have not messaged in 24 hours", async () => {
    h.extractor.when("bilal ko bolo godown saaf kare", [{ type: "assign_task", task_title: "Godown saaf karna", assignee_name: "Bilal" }]);
    await h.voice(KIRYANA.owner, "bilal ko bolo godown saaf kare", { to: KIRYANA.number });
    const toBilal = h.messenger.to(BILAL);
    expect(toBilal).toHaveLength(1);
    expect(toBilal[0]).toMatchObject({ kind: "template", body: "task_assigned(Bilal | Godown saaf karna | Ali)" });
  });

  it("recognises staff, shows only their own tasks, and blocks owner-only actions", async () => {
    h.extractor
      .when("mere kaam batao", [{ type: "report", report: "open_tasks" }])
      .when("do hazar ka kharcha hua", [{ type: "record_transaction", txn_type: "expense", amount_rupees: 2000 }]);
    const tasksReply = await h.voice(BILAL, "mere kaam batao", { to: KIRYANA.number });
    expect(tasksReply).toContain("Godown saaf karna");
    const blocked = await h.voice(BILAL, "do hazar ka kharcha hua", { to: KIRYANA.number });
    expect(blocked).toContain("Only the owner or a manager");
  });

  it("sends a normal message to staff inside the 24-hour window", async () => {
    h.extractor.when("bilal ko bolo shaam ko bori utare", [
      { type: "assign_task", task_title: "Bori utarna", assignee_name: "Bilal", due_at_iso: "2026-11-22T18:00:00+05:00" },
    ]);
    await h.voice(KIRYANA.owner, "bilal ko bolo shaam ko bori utare", { to: KIRYANA.number });
    const kinds = h.messenger.to(BILAL).map((m) => m.kind);
    expect(kinds).toEqual(["voice", "text"]);
  });

  it("lets staff complete a task and tells the owner", async () => {
    h.extractor.when("godown saaf ho gaya", [{ type: "complete_task", task_title: "godown saaf" }]);
    const reply = await h.voice(BILAL, "godown saaf ho gaya", { to: KIRYANA.number });
    expect(reply).toContain("mukammal");
    const [task] = await h.database.db.select().from(tasks).where(and(eq(tasks.businessId, kiryanaId), eq(tasks.number, 1)));
    expect(task!.status).toBe("done");
    expect(h.messenger.to(KIRYANA.owner).some((m) => m.body.includes("Godown saaf karna"))).toBe(true);
  });

  it("replies to an unknown sender on a business number without processing", async () => {
    const reply = await h.voice("923009999999", "mujhe hisaab do", { to: KIRYANA.number });
    expect(reply).toContain("team mein shamil nahi");
    expect(h.extractor.calls.at(-1)?.transcript).not.toBe("mujhe hisaab do");
  });
});

describe("different businesses stay separate", () => {
  it("keeps each business's khata apart even with the same customer name", async () => {
    h.extractor
      .when("aslam nu teen hazar da suit udhaar", [{ type: "record_transaction", txn_type: "credit_sale", amount_rupees: 3000, party_name: "Aslam", item: "suit" }], { language: "pa" })
      .when("aslam ta salor zara chirgan pa udhaar warkral", [{ type: "record_transaction", txn_type: "credit_sale", amount_rupees: 4000, party_name: "Aslam", item: "chirgan" }], { language: "ps" });
    await h.voice(TAILOR.owner, "aslam nu teen hazar da suit udhaar", { to: TAILOR.number });
    await h.voice(POULTRY.owner, "aslam ta salor zara chirgan pa udhaar warkral", { to: POULTRY.number });

    const db = h.database.db;
    const ids = Object.fromEntries((await db.select().from(businesses)).map((b) => [b.name, b.id]));
    const balance = async (biz: string) => partyBalance(db, (await findParty(db, ids[biz]!, "Aslam"))!.id);
    expect((await balance("Ali Kiryana Store")).receivable).toBe(150000);
    expect((await balance("Rehman Tailors")).receivable).toBe(300000);
    expect((await balance("Gul Poultry Farm")).receivable).toBe(400000);
  });

  it("speaks the reply in the speaker's language", async () => {
    const last = h.tts.spoken.at(-1)!;
    expect(last.language).toBe("ps");
  });
});

describe("self-signup on the shared number", () => {
  const NEW_OWNER = "923005555555";

  it("registers a new business from a voice note", async () => {
    h.extractor.when("mera naam Saima hai meri boutique hai Saima Collection", [
      { type: "register_business", business_name: "Saima Collection", business_type: "boutique", owner_name: "Saima" },
    ]);
    const reply = await h.voice(NEW_OWNER, "mera naam Saima hai meri boutique hai Saima Collection", { to: SHARED_NUMBER, name: "Saima" });
    expect(reply).toContain("Saima Collection register ho gaya");
    const [m] = await h.database.db.select().from(members).where(eq(members.phone, NEW_OWNER));
    expect(m!.role).toBe("owner");
  });

  it("then works like any other business", async () => {
    h.extractor.when("aath hazar ka suit becha", [{ type: "record_transaction", txn_type: "sale", amount_rupees: 8000, item: "suit" }]);
    const reply = await h.voice(NEW_OWNER, "aath hazar ka suit becha", { to: SHARED_NUMBER });
    expect(reply).toContain("Rs 8,000");
  });

  it("gives context-aware history to the model on follow-ups", async () => {
    h.extractor.when("haan theek hai", [{ type: "help" }]);
    await h.voice(NEW_OWNER, "haan theek hai", { to: SHARED_NUMBER });
    const call = h.extractor.calls.at(-1)!;
    expect(call.history.map((t) => t.text)).toContain("aath hazar ka suit becha");
    expect(call.context).toContain("Saima Collection");
  });
});

describe("preferences and failures", () => {
  it("turns voice replies off on request", async () => {
    h.extractor.when("awaaz mein jawab mat do", [{ type: "set_preference", voice_replies: false }]);
    await h.voice(POULTRY.owner, "awaaz mein jawab mat do", { to: POULTRY.number });
    h.messenger.clear();
    h.extractor.when("sau rupay ka dana", [{ type: "record_transaction", txn_type: "expense", amount_rupees: 100, category: "feed" }]);
    await h.voice(POULTRY.owner, "sau rupay ka dana", { to: POULTRY.number });
    expect(h.messenger.to(POULTRY.owner).map((m) => m.kind)).toEqual(["text"]);
  });

  it("never applies a message twice when sending the reply fails and the job retries", async () => {
    const originalSend = h.messenger.sendText.bind(h.messenger);
    let failures = 1;
    h.messenger.sendText = async (from, to, body) => {
      if (failures-- > 0) throw new Error("WhatsApp is down");
      return originalSend(from, to, body);
    };
    h.extractor.when("chaar hazar ki sale", [{ type: "record_transaction", txn_type: "sale", amount_rupees: 4000 }]);
    const reply = await h.voice(TAILOR.owner, "chaar hazar ki sale", { to: TAILOR.number });
    h.messenger.sendText = originalSend;

    expect(reply).toContain("Rs 4,000");
    const [biz] = await h.database.db.select().from(businesses).where(eq(businesses.waPhoneNumberId, TAILOR.number));
    const rows = await h.database.db.select().from(transactions).where(and(live(biz!.id), eq(transactions.amountPaisa, 400000)));
    expect(rows).toHaveLength(1);
  });

  it("apologises after the final failed attempt", async () => {
    const original = h.deps.extractor.extract.bind(h.deps.extractor);
    h.deps.extractor.extract = async () => {
      throw new Error("model unavailable");
    };
    const reply = await h.voice(TAILOR.owner, "kuch bhi", { to: TAILOR.number });
    h.deps.extractor.extract = original;
    expect(reply).toBe(SORRY_TEXT);
    const [msg] = await h.database.db.select().from(messages).where(eq(messages.transcript, "kuch bhi"));
    expect(msg).toMatchObject({ status: "failed", attempts: 3 });
  });
});

describe("member management", () => {
  it("does not let anyone remove the owner", async () => {
    await addMember(h.database.db, kiryanaId, { name: "Usman", phone: "923006666666", role: "manager" });
    h.extractor.when("ali ko hata do", [{ type: "remove_member", member_name: "Ali" }]);
    const reply = await h.voice("923006666666", "ali ko hata do", { to: KIRYANA.number });
    expect(reply).toContain("owner cannot be removed");
  });
});
