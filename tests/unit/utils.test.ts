import { describe, expect, it } from "vitest";
import { matchName, nameKey } from "../../src/domain/names.js";
import { formatRupees, rupeesToPaisa } from "../../src/util/money.js";
import { normalizePhone } from "../../src/util/phone.js";
import { describeNowPkt, periodRange, startOfDayPkt } from "../../src/util/time.js";
import { parseWebhook, signBody, verifySignature } from "../../src/whatsapp/webhook.js";
import { inboundPayload } from "../helpers.js";

describe("money", () => {
  it("stores rupees as integer paisa", () => {
    expect(rupeesToPaisa(2500)).toBe(250000);
    expect(rupeesToPaisa(0.1 + 0.2)).toBe(30);
  });
  it("formats with Pakistani lakh grouping", () => {
    expect(formatRupees(125000 * 100)).toBe("Rs 1,25,000");
    expect(formatRupees(250)).toBe("Rs 2.50");
    expect(formatRupees(-1500 * 100)).toBe("-Rs 1,500");
    expect(formatRupees(999 * 100)).toBe("Rs 999");
  });
});

describe("phone numbers", () => {
  it.each([
    ["0300-1234567", "923001234567"],
    ["+92 300 1234567", "923001234567"],
    ["00923001234567", "923001234567"],
    ["923001234567", "923001234567"],
  ])("normalises %s", (input, out) => expect(normalizePhone(input)).toBe(out));
  it("rejects garbage", () => expect(normalizePhone("123")).toBeNull());
});

describe("names", () => {
  it("ignores honorifics and case", () => {
    expect(nameKey("Aslam Bhai")).toBe("aslam");
    expect(nameKey("Haji Rafiq Sahab")).toBe("haji rafiq");
  });
  it("matches spoken names to known people", () => {
    const people = [{ n: "Aslam Butt" }, { n: "Bilal" }, { n: "Rafiq" }];
    expect(matchName("aslam", people, (p) => p.n)?.n).toBe("Aslam Butt");
    expect(matchName("Bilal bhai", people, (p) => p.n)?.n).toBe("Bilal");
    expect(matchName("Zahid", people, (p) => p.n)).toBeNull();
  });
});

describe("Pakistan time periods", () => {
  const now = new Date("2026-11-22T20:30:00Z"); // 23 Nov 01:30 PKT
  it("starts the day at midnight PKT", () => {
    expect(startOfDayPkt(now).toISOString()).toBe("2026-11-22T19:00:00.000Z");
  });
  it("computes today and yesterday", () => {
    expect(periodRange("today", now).from.toISOString()).toBe("2026-11-22T19:00:00.000Z");
    expect(periodRange("yesterday", now).from.toISOString()).toBe("2026-11-21T19:00:00.000Z");
  });
  it("starts weeks on Monday", () => {
    // 23 Nov 2026 (PKT) is a Monday
    expect(periodRange("this_week", now).from.toISOString()).toBe("2026-11-22T19:00:00.000Z");
  });
  it("describes now for the model", () => {
    expect(describeNowPkt(now)).toBe("2026-11-23 (Monday) 01:30 Pakistan time");
  });
});

describe("webhook", () => {
  it("verifies Meta signatures", () => {
    const body = Buffer.from('{"a":1}');
    expect(verifySignature(body, signBody(body, "s3cret"), "s3cret")).toBe(true);
    expect(verifySignature(body, signBody(body, "other"), "s3cret")).toBe(false);
    expect(verifySignature(body, undefined, "s3cret")).toBe(false);
  });
  it("parses voice and text messages", () => {
    const voice = parseWebhook(
      inboundPayload({ to: "PN1", from: "923001111111", name: "Ali", message: { id: "w1", type: "audio", audio: { id: "M1", mime_type: "audio/ogg" } } }),
    );
    expect(voice[0]).toMatchObject({ kind: "audio", mediaId: "M1", fromPhone: "923001111111", profileName: "Ali", waPhoneNumberId: "PN1" });
    const text = parseWebhook(inboundPayload({ to: "PN1", from: "92300", message: { id: "w2", type: "text", text: { body: "hi" } } }));
    expect(text[0]).toMatchObject({ kind: "text", text: "hi" });
  });
  it("ignores status-only payloads", () => {
    expect(parseWebhook({ entry: [{ changes: [{ value: { statuses: [{}] } }] }] })).toEqual([]);
  });
});
