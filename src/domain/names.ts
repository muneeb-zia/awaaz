/** Honorifics people add when speaking that should not change who is meant. */
const HONORIFICS = new Set([
  "bhai", "bhaijan", "bhaiya", "sahab", "sahib", "saab", "sab", "ji", "jee", "baji", "aapa", "chacha", "mama",
  "seth", "sethi", "lala", "khan sahab", "sir", "mr", "mrs", "miss", "صاحب", "بھائی", "جی", "باجی",
]);

/** Lower-case, strip punctuation and honorifics, collapse spaces: "Aslam Bhai!" → "aslam". */
export function nameKey(name: string): string {
  const words = name
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w && !HONORIFICS.has(w));
  return words.join(" ") || name.toLowerCase().trim();
}

/** Picks the best match for a spoken name among candidates; null if none or ambiguous. */
export function matchName<T>(spoken: string, candidates: T[], getName: (c: T) => string): T | null {
  const key = nameKey(spoken);
  if (!key) return null;
  const keyed = candidates.map((c) => ({ c, k: nameKey(getName(c)) }));
  const exact = keyed.filter((x) => x.k === key);
  if (exact.length === 1) return exact[0]!.c;
  const first = key.split(" ")[0]!;
  const byFirstWord = keyed.filter((x) => x.k.split(" ")[0] === first);
  if (byFirstWord.length === 1) return byFirstWord[0]!.c;
  const contains = keyed.filter((x) => x.k.includes(key) || key.includes(x.k));
  if (contains.length === 1) return contains[0]!.c;
  return null;
}
