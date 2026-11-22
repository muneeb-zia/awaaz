import { isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pendingNotifications } from "../../src/db/schema.js";
import { addMember, createBusiness } from "../../src/domain/tenants.js";
import { createHarness, type Harness } from "../helpers.js";

// Zero-cost configuration: no text-to-speech and no paid WhatsApp templates.
const SHOP = { number: "PN_FREE", owner: "923201111111" };
const STAFF = "923202222222";
const CUSTOMER = "923207777777";

let h: Harness;

beforeAll(async () => {
  h = await createHarness({ tts: null });
  h.deps.settings.templatesEnabled = false;
  const { business } = await createBusiness(h.database.db, { name: "Free Mode Store", type: "kiryana", ownerName: "Rafay", ownerPhone: SHOP.owner, waPhoneNumberId: SHOP.number });
  await addMember(h.database.db, business.id, { name: "Hamza", phone: STAFF, role: "staff" });
});
afterAll(() => h.close());

const say = (from: string, t: string) => h.voice(from, t, { to: SHOP.number });

describe("free mode", () => {
  it("replies with text only", async () => {
    h.extractor.when("teen hazar ki sale", [{ type: "record_transaction", txn_type: "sale", amount_rupees: 3000 }]);
    await say(SHOP.owner, "teen hazar ki sale");
    expect(h.messenger.to(SHOP.owner).map((m) => m.kind)).toEqual(["text"]);
  });

  it("holds a task notification instead of sending a paid template", async () => {
    h.messenger.clear();
    h.extractor.when("hamza ko bolo shelf saaf kare", [{ type: "assign_task", task_title: "Shelf saaf karna", assignee_name: "Hamza" }]);
    await say(SHOP.owner, "hamza ko bolo shelf saaf kare");
    expect(h.messenger.to(STAFF)).toHaveLength(0);
    expect(h.messenger.sent.some((m) => m.kind === "template")).toBe(false);
    const held = await h.database.db.select().from(pendingNotifications);
    expect(held).toHaveLength(1);
    expect(held[0]!.deliveredAt).toBeNull();
  });

  it("delivers held notifications free the next time the member writes", async () => {
    h.messenger.clear();
    h.extractor.when("salam", [{ type: "help" }]);
    await say(STAFF, "salam");
    const toStaff = h.messenger.to(STAFF).filter((m) => m.kind === "text");
    expect(toStaff).toHaveLength(2); // reply to "salam", then the held task
    expect(toStaff[1]!.body).toContain("Shelf saaf karna");
    const [held] = await h.database.db.select().from(pendingNotifications);
    expect(held!.deliveredAt).not.toBeNull();

    h.messenger.clear();
    await say(STAFF, "salam");
    expect(h.messenger.to(STAFF).filter((m) => m.kind === "text")).toHaveLength(1); // not delivered twice
  });

  it("sends normally when the member is inside the 24-hour window", async () => {
    h.messenger.clear();
    h.extractor.when("hamza ko bolo bori utare", [{ type: "assign_task", task_title: "Bori utarna", assignee_name: "Hamza" }]);
    await say(SHOP.owner, "hamza ko bolo bori utare");
    expect(h.messenger.to(STAFF).some((m) => m.kind === "text" && m.body.includes("Bori utarna"))).toBe(true);
    // Nothing new was held: the only row is the one already delivered.
    expect((await h.database.db.select().from(pendingNotifications).where(isNull(pendingNotifications.deliveredAt))).length).toBe(0);
    expect((await h.database.db.select().from(pendingNotifications)).length).toBe(1);
  });

  it("explains that customer reminders are off", async () => {
    h.messenger.clear();
    h.extractor
      .when("asif ko do hazar udhaar", [{ type: "record_transaction", txn_type: "credit_sale", amount_rupees: 2000, party_name: "Asif" }])
      .when("asif ka number 0320 7777777", [{ type: "set_party_phone", party_name: "Asif", party_phone: "0320 7777777" }])
      .when("asif ko yaad dihani karao", [{ type: "remind_payment", party_name: "Asif" }]);
    await say(SHOP.owner, "asif ko do hazar udhaar");
    await say(SHOP.owner, "asif ka number 0320 7777777");
    const reply = await say(SHOP.owner, "asif ko yaad dihani karao");
    expect(reply).toContain("switched off");
    expect(h.messenger.to(CUSTOMER)).toHaveLength(0);
  });
});
