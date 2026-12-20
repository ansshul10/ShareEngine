export const SAS_WORDS: readonly string[] = [
  "acorn", "alder", "amber", "anchor", "anise", "anvil", "apple", "apron",
  "arbor", "arch", "arrow", "aspen", "atlas", "attic", "aurora", "autumn",
  "badge", "baker", "bamboo", "banjo", "barge", "barley", "barn", "basalt",
  "basin", "basket", "beacon", "beam", "beech", "beetle", "bell", "bench",
  "berry", "birch", "bison", "blade", "blaze", "bloom", "bluff", "board",
  "boat", "bolt", "bonsai", "book", "boot", "border", "boulder", "branch",
  "brass", "breeze", "brick", "bridge", "brook", "brush", "bucket", "buck",
  "bugle", "cabin", "cable", "cactus", "cairn", "camel", "camera", "camp",
  "canal", "candle", "canoe", "canyon", "cape", "carbon", "card", "cargo",
  "carve", "castle", "cedar", "cellar", "chalk", "charm", "chart", "chase",
  "chess", "chime", "chord", "cider", "cinder", "circle", "citron", "clamp",
  "clasp", "clay", "cliff", "clock", "cloud", "clover", "coach", "coast",
  "cobalt", "cobble", "coffee", "coil", "coin", "collar", "comet", "compass",
  "copper", "coral", "cord", "corner", "corral", "cotton", "cougar", "cove",
  "craft", "crane", "crate", "creek", "crest", "cricket", "crown", "cruise",
  "crust", "crystal", "cubby", "current", "cypress", "daisy", "dawn", "delta",
  "denim", "depot", "desert", "desk", "dial", "dock", "dome", "donkey",
  "dove", "draft", "dragon", "drift", "drum", "dune", "dusk", "eagle",
  "earth", "easel", "echo", "eclipse", "edge", "elm", "ember", "emerald",
  "engine", "epoch", "equinox", "ermine", "estate", "etch", "fable", "falcon",
  "farm", "fathom", "feather", "fennel", "fern", "ferry", "fiber", "field",
  "finch", "fjord", "flame", "flask", "flint", "flora", "flute", "foam",
  "focus", "foil", "forest", "forge", "fork", "fossil", "fountain", "fox",
  "frame", "frost", "fruit", "fuel", "funnel", "gable", "galaxy", "galley",
  "garden", "garnet", "gate", "gauge", "gazelle", "gear", "gecko", "geyser",
  "ginger", "glacier", "glade", "glass", "glen", "glider", "globe", "glow",
  "gold", "gorge", "grain", "granite", "grape", "gravel", "grove", "guide",
  "guitar", "gull", "hammer", "harbor", "harp", "harvest", "haven", "hawk",
  "hazel", "hearth", "heather", "hedge", "helium", "helmet", "hemlock", "heron",
  "hickory", "hill", "hollow", "honey", "hood", "hook", "horizon", "horn",
  "hound", "hub", "hull", "hurdle", "husk", "icicle", "iguana", "indigo",
  "inlet", "iron", "island", "ivory", "ivy", "jacket", "jade", "jaguar",
];

const encoder = new TextEncoder();

export function canonicalSasMaterial(materialA: string, materialB: string): string {
  const pair = [materialA.trim(), materialB.trim()].sort();
  return `${pair[0]}\nShareEngine-SAS-v1\n${pair[1]}`;
}

export async function deriveSasDigestBytes(
  materialA: string,
  materialB: string,
): Promise<Uint8Array> {
  const canonical = canonicalSasMaterial(materialA, materialB);
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(canonical));
  return new Uint8Array(digest);
}

export async function deriveSasDigestHex(
  materialA: string,
  materialB: string,
): Promise<string> {
  const bytes = await deriveSasDigestBytes(materialA, materialB);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function deriveSasWords(
  materialA: string,
  materialB: string,
): Promise<string[]> {
  const bytes = await deriveSasDigestBytes(materialA, materialB);
  return [
    SAS_WORDS[bytes[0]! % SAS_WORDS.length]!,
    SAS_WORDS[bytes[1]! % SAS_WORDS.length]!,
    SAS_WORDS[bytes[2]! % SAS_WORDS.length]!,
    SAS_WORDS[bytes[3]! % SAS_WORDS.length]!,
  ];
}

export function formatSasWords(words: readonly string[]): string {
  return words.join(" · ");
}

export async function formatPubKeyShortFp(pubKeyJson: string): Promise<string> {
  if (!pubKeyJson) return "Unverified";
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(pubKeyJson)),
  );
  const groups: string[] = [];
  for (let i = 0; i < 8; i += 2) {
    groups.push(
      ((digest[i] ?? 0).toString(16).padStart(2, "0") +
        (digest[i + 1] ?? 0).toString(16).padStart(2, "0")).toUpperCase(),
    );
  }
  return groups.join(" ");
}

/**
 * Validates that a candidate string represents a safe `http:` or `https:` URL
 * without unsafe script/data/local-file schemes.
 */
export function extractSafeHttpUrl(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

