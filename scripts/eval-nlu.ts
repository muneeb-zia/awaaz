/**
 * Measures how well the configured language model (Gemini or Claude, see NLU_PROVIDER)
 * understands multilingual voice-note transcripts. One request per case; on Gemini's free
 * tier, mind the per-minute limit (the script waits EVAL_DELAY_MS between cases).
 *
 *   npm run eval:nlu              all cases
 *   npm run eval:nlu -- ps- sd-   only cases whose id starts with these prefixes
 */
import { readFile } from "node:fs/promises";
import { loadConfig } from "../src/config.js";
import { buildLanguageModel } from "../src/container.js";
import { nameKey } from "../src/domain/names.js";
import type { Action, Understanding } from "../src/nlu/schema.js";
import { describeNowPkt } from "../src/util/time.js";

interface Case {
  id: string;
  business: string;
  transcript: string;
  expect: { language?: string; clarify?: boolean; actions?: Array<Partial<Action>> };
}

const config = loadConfig();
const prefixes = process.argv.slice(2);
const cases = (JSON.parse(await readFile("eval/cases.json", "utf8")) as Case[]).filter(
  (c) => !prefixes.length || prefixes.some((p) => c.id.startsWith(p)),
);
const log = { info() {}, warn: (_: object, m?: string) => console.warn(m), error: (_: object, m?: string) => console.error(m) };
const { extractor, name } = buildLanguageModel(config, log);
const delayMs = Number(process.env.EVAL_DELAY_MS ?? (name.startsWith("gemini") ? 6000 : 0));
const now = describeNowPkt(new Date());
console.log(`Evaluating ${cases.length} cases with ${name}\n`);

function context(business: string): string {
  return [
    `Business: Demo ${business} (type: ${business}). Sender is registered.`,
    "Speaker: Ali (owner).",
    "Team: Ali (owner), Bilal (staff), Javed (staff)",
    "Known customers/suppliers: Aslam (customer), Haji Rafiq (supplier)",
    "Open tasks: none",
  ].join("\n");
}

function sameValue(key: string, want: unknown, got: unknown): boolean {
  if (want === null || want === undefined) return true;
  if (typeof want === "string" && typeof got === "string") {
    return key.endsWith("_name") ? nameKey(got).includes(nameKey(want)) || nameKey(want).includes(nameKey(got)) : got === want;
  }
  return got === want;
}

function check(c: Case, u: Understanding): string[] {
  const problems: string[] = [];
  if (c.expect.language && u.language !== c.expect.language) problems.push(`language ${u.language} ≠ ${c.expect.language}`);
  if (c.expect.clarify) {
    if (!u.clarification_question) problems.push("expected a clarification question");
    return problems;
  }
  const want = c.expect.actions ?? [];
  if (u.actions.length !== want.length) problems.push(`${u.actions.length} actions ≠ ${want.length}`);
  want.forEach((w, i) => {
    const got = u.actions[i];
    if (!got) return;
    for (const [k, v] of Object.entries(w)) {
      const gv = (got as Record<string, unknown>)[k];
      if (!sameValue(k, v, gv)) problems.push(`action ${i + 1} ${k}: ${JSON.stringify(gv)} ≠ ${JSON.stringify(v)}`);
    }
  });
  return problems;
}

let passed = 0;
const byLang = new Map<string, { pass: number; total: number }>();
for (const c of cases) {
  const started = Date.now();
  let problems: string[];
  try {
    const u = await extractor.extract({ transcript: c.transcript, now, context: context(c.business), history: [] });
    problems = check(c, u);
  } catch (err) {
    problems = [`error: ${err instanceof Error ? err.message : String(err)}`];
  }
  const lang = c.id.split("-")[0]!;
  const stat = byLang.get(lang) ?? { pass: 0, total: 0 };
  stat.total++;
  if (!problems.length) {
    passed++;
    stat.pass++;
  }
  byLang.set(lang, stat);
  console.log(`${problems.length ? "FAIL" : "pass"}  ${c.id.padEnd(24)} ${((Date.now() - started) / 1000).toFixed(1)}s  ${problems.join("; ")}`);
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
}

console.log(`\n${passed}/${cases.length} passed (${Math.round((passed / cases.length) * 100)}%)`);
for (const [lang, s] of byLang) console.log(`  ${lang.padEnd(5)} ${s.pass}/${s.total}`);
process.exit(passed === cases.length ? 0 : 1);
