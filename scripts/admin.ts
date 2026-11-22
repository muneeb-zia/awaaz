/**
 * Provisioning CLI.
 *   npm run admin -- create-business --name "Ali Kiryana Store" --type kiryana --owner-name Ali --owner-phone 03001234567 [--wa-number-id 1234567890] [--language ur]
 *   npm run admin -- add-member --business "Ali Kiryana Store" --name Bilal --phone 03004444444 [--role staff|manager]
 *   npm run admin -- list
 */
import { parseArgs } from "node:util";
import { eq } from "drizzle-orm";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db/client.js";
import { businesses } from "../src/db/schema.js";
import { addMember, createBusiness, listMembers } from "../src/domain/tenants.js";
import { normalizePhone } from "../src/util/phone.js";

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    name: { type: "string" },
    type: { type: "string" },
    "owner-name": { type: "string" },
    "owner-phone": { type: "string" },
    "wa-number-id": { type: "string" },
    language: { type: "string" },
    business: { type: "string" },
    phone: { type: "string" },
    role: { type: "string" },
  },
});

const config = loadConfig();
const { db, close } = await openDatabase({ url: config.DATABASE_URL, pgliteDir: ".data/pglite", migrate: true });

function required(key: keyof typeof values): string {
  const v = values[key];
  if (!v) throw new Error(`--${key} is required`);
  return v;
}
function phone(raw: string): string {
  const p = normalizePhone(raw);
  if (!p) throw new Error(`Invalid phone number: ${raw}`);
  return p;
}

try {
  switch (command) {
    case "create-business": {
      const { business, owner } = await createBusiness(db, {
        name: required("name"),
        type: values.type ?? "general",
        ownerName: required("owner-name"),
        ownerPhone: phone(required("owner-phone")),
        waPhoneNumberId: values["wa-number-id"] ?? null,
        language: values.language ?? "ur",
      });
      console.log(`Created ${business.name} (${business.id}); owner ${owner.name} +${owner.phone}`);
      break;
    }
    case "add-member": {
      const [business] = await db.select().from(businesses).where(eq(businesses.name, required("business")));
      if (!business) throw new Error(`No business named ${values.business}`);
      const role = values.role === "manager" ? "manager" : "staff";
      const { member } = await addMember(db, business.id, { name: required("name"), phone: phone(required("phone")), role });
      console.log(`Added ${member.name} (+${member.phone}) as ${member.role} to ${business.name}`);
      break;
    }
    case "list": {
      for (const b of await db.select().from(businesses)) {
        console.log(`${b.name} [${b.type}] number=${b.waPhoneNumberId ?? "shared"} id=${b.id}`);
        for (const m of await listMembers(db, b.id)) console.log(`   ${m.role.padEnd(7)} ${m.name} +${m.phone}`);
      }
      break;
    }
    default:
      console.log("Commands: create-business | add-member | list  (see the comment at the top of scripts/admin.ts)");
  }
} finally {
  await close();
}
