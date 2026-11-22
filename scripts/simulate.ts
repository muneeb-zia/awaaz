/**
 * Chat with Awaaz from the terminal, without WhatsApp. Uses real Claude for understanding,
 * a local database in .data/sim, and prints what would be sent on WhatsApp.
 *
 *   npm run sim
 *
 * Type what the person "says" (the typed text stands in for the voice-note transcript), or:
 *   /as 03004444444     switch sender (default: the demo owner)
 *   /audio path.ogg     send a real audio file (needs OPENAI_API_KEY for transcription)
 *   /list               show businesses and members
 *   /quit
 */
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { eq } from "drizzle-orm";
import { loadConfig } from "../src/config.js";
import { buildPipelineDeps } from "../src/container.js";
import { openDatabase } from "../src/db/client.js";
import { businesses, messages } from "../src/db/schema.js";
import { createBusiness, listMembers } from "../src/domain/tenants.js";
import { handleMessage } from "../src/pipeline/handle-message.js";
import { FakeSpeechToText, FakeTextToSpeech } from "../src/speech/fake.js";
import { OpenAISpeechToText } from "../src/speech/openai.js";
import { normalizePhone } from "../src/util/phone.js";
import { FakeMessenger } from "../src/whatsapp/messenger.js";

const DEMO_NUMBER = "SIM_NUMBER";
const DEMO_OWNER = "923001234567";

const config = loadConfig();
const { db, close } = await openDatabase({ pgliteDir: ".data/sim", migrate: true });
const messenger = new FakeMessenger();
const quietLog = { info() {}, warn: (o: object, m?: string) => console.warn("  [warn]", m, o), error: (o: object, m?: string) => console.error("  [error]", m, o) };
const deps = buildPipelineDeps(config, db, quietLog, {
  messenger,
  stt: new FakeSpeechToText(),
  tts: new FakeTextToSpeech(),
  settings: { ...buildPipelineDeps(config, db, quietLog).settings, defaultPhoneNumberId: DEMO_NUMBER },
});
const realStt = config.OPENAI_API_KEY ? new OpenAISpeechToText(config.OPENAI_API_KEY, config.STT_MODEL) : null;

if ((await db.select().from(businesses).where(eq(businesses.waPhoneNumberId, DEMO_NUMBER))).length === 0) {
  await createBusiness(db, { name: "Demo Kiryana Store", type: "kiryana", ownerName: "Ali", ownerPhone: DEMO_OWNER, waPhoneNumberId: DEMO_NUMBER });
  console.log("Created 'Demo Kiryana Store' with owner Ali (+923001234567).");
}

let sender = DEMO_OWNER;
let counter = Date.now();
const rl = createInterface({ input, output });
console.log("Awaaz simulator. Type what the person says. /as <phone>, /audio <file>, /list, /quit\n");

while (true) {
  const line = (await rl.question(`[+${sender}] > `)).trim();
  if (!line) continue;
  if (line === "/quit") break;
  if (line === "/list") {
    for (const b of await db.select().from(businesses)) {
      console.log(`${b.name}: ${(await listMembers(db, b.id)).map((m) => `${m.name} (${m.role}) +${m.phone}`).join(", ")}`);
    }
    continue;
  }
  if (line.startsWith("/as ")) {
    sender = normalizePhone(line.slice(4)) ?? sender;
    continue;
  }

  let kind = "text";
  let text: string | null = line;
  let mediaId: string | null = null;
  if (line.startsWith("/audio ")) {
    if (!realStt) {
      console.log("  Set OPENAI_API_KEY to transcribe real audio.");
      continue;
    }
    const data = await readFile(line.slice(7).trim());
    mediaId = `sim-media-${++counter}`;
    messenger.media.set(mediaId, { data, mimeType: "audio/ogg" });
    deps.stt = realStt;
    kind = "audio";
    text = null;
  } else {
    deps.stt = new FakeSpeechToText();
  }

  messenger.clear();
  const [row] = await db
    .insert(messages)
    .values({ waMessageId: `sim.${++counter}`, waPhoneNumberId: DEMO_NUMBER, fromPhone: sender, kind, text, mediaId, mediaMime: mediaId ? "audio/ogg" : null })
    .returning();
  const started = Date.now();
  await handleMessage(deps, row!.id, true);
  const [done] = await db.select().from(messages).where(eq(messages.id, row!.id));
  if (done?.transcript && kind === "audio") console.log(`  heard: ${done.transcript}`);
  for (const m of messenger.sent) {
    if (m.kind === "voice") continue;
    const label = m.to === sender ? "reply" : `to +${m.to}`;
    console.log(`  ${label} (${m.kind}): ${m.body}`);
  }
  console.log(`  (${((Date.now() - started) / 1000).toFixed(1)} s)\n`);
}

rl.close();
await close();
