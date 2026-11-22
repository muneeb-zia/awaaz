import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { businesses, members, type Business, type Member, type Role } from "../db/schema.js";
import { matchName } from "./names.js";

export interface Sender {
  business: Business | null;
  member: Member | null;
}

/**
 * Dedicated-number mode: the WhatsApp number that received the message selects the business.
 * Shared-number mode: the sender's phone selects their (first) active membership.
 */
export async function resolveSender(db: Db, waPhoneNumberId: string | null, fromPhone: string): Promise<Sender> {
  if (waPhoneNumberId) {
    const [business] = await db.select().from(businesses).where(eq(businesses.waPhoneNumberId, waPhoneNumberId));
    if (business) {
      const [member] = await db
        .select()
        .from(members)
        .where(and(eq(members.businessId, business.id), eq(members.phone, fromPhone), eq(members.active, true)));
      return { business, member: member ?? null };
    }
  }
  const rows = await db
    .select({ member: members, business: businesses })
    .from(members)
    .innerJoin(businesses, eq(members.businessId, businesses.id))
    .where(and(eq(members.phone, fromPhone), eq(members.active, true)))
    .orderBy(asc(members.createdAt))
    .limit(1);
  const row = rows[0];
  return row ? { business: row.business, member: row.member } : { business: null, member: null };
}

export async function createBusiness(
  db: Db,
  input: { name: string; type?: string; ownerName: string; ownerPhone: string; waPhoneNumberId?: string | null; language?: string },
): Promise<{ business: Business; owner: Member }> {
  const [business] = await db
    .insert(businesses)
    .values({
      name: input.name,
      type: input.type ?? "general",
      waPhoneNumberId: input.waPhoneNumberId ?? null,
      language: input.language ?? "ur",
    })
    .returning();
  const [owner] = await db
    .insert(members)
    .values({ businessId: business!.id, phone: input.ownerPhone, name: input.ownerName, role: "owner", language: input.language ?? null })
    .returning();
  return { business: business!, owner: owner! };
}

export async function addMember(
  db: Db,
  businessId: string,
  input: { name: string; phone: string; role: Role },
): Promise<{ member: Member; reactivated: boolean }> {
  const [existing] = await db
    .select()
    .from(members)
    .where(and(eq(members.businessId, businessId), eq(members.phone, input.phone)));
  if (existing) {
    const [member] = await db
      .update(members)
      .set({ active: true, name: input.name, role: existing.role === "owner" ? "owner" : input.role })
      .where(eq(members.id, existing.id))
      .returning();
    return { member: member!, reactivated: true };
  }
  const [member] = await db.insert(members).values({ businessId, ...input }).returning();
  return { member: member!, reactivated: false };
}

export async function listMembers(db: Db, businessId: string): Promise<Member[]> {
  return db
    .select()
    .from(members)
    .where(and(eq(members.businessId, businessId), eq(members.active, true)))
    .orderBy(asc(members.createdAt));
}

export async function findMemberByName(db: Db, businessId: string, name: string): Promise<Member | null> {
  return matchName(name, await listMembers(db, businessId), (m) => m.name);
}

export async function touchInbound(db: Db, memberId: string, at: Date): Promise<void> {
  await db.update(members).set({ lastInboundAt: at }).where(eq(members.id, memberId));
}
