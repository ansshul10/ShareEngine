//! Canonical Short Authentication String (SAS) derivation matching `apps/web/src/lib/engine/sas.ts`.

use sha2::{Digest, Sha256};

/// 256-word vocabulary shared verbatim with the web client for cross-device SAS parity.
pub const SAS_WORDS: [&str; 256] = [
    "acorn", "alder", "amber", "anchor", "anise", "anvil", "apple", "apron", "arbor", "arch",
    "arrow", "aspen", "atlas", "attic", "aurora", "autumn", "badge", "baker", "bamboo", "banjo",
    "barge", "barley", "barn", "basalt", "basin", "basket", "beacon", "beam", "beech", "beetle",
    "bell", "bench", "berry", "birch", "bison", "blade", "blaze", "bloom", "bluff", "board",
    "boat", "bolt", "bonsai", "book", "boot", "border", "boulder", "branch", "brass", "breeze",
    "brick", "bridge", "brook", "brush", "bucket", "buck", "bugle", "cabin", "cable", "cactus",
    "cairn", "camel", "camera", "camp", "canal", "candle", "canoe", "canyon", "cape", "carbon",
    "card", "cargo", "carve", "castle", "cedar", "cellar", "chalk", "charm", "chart", "chase",
    "chess", "chime", "chord", "cider", "cinder", "circle", "citron", "clamp", "clasp", "clay",
    "cliff", "clock", "cloud", "clover", "coach", "coast", "cobalt", "cobble", "coffee", "coil",
    "coin", "collar", "comet", "compass", "copper", "coral", "cord", "corner", "corral", "cotton",
    "cougar", "cove", "craft", "crane", "crate", "creek", "crest", "cricket", "crown", "cruise",
    "crust", "crystal", "cubby", "current", "cypress", "daisy", "dawn", "delta", "denim", "depot",
    "desert", "desk", "dial", "dock", "dome", "donkey", "dove", "draft", "dragon", "drift", "drum",
    "dune", "dusk", "eagle", "earth", "easel", "echo", "eclipse", "edge", "elm", "ember",
    "emerald", "engine", "epoch", "equinox", "ermine", "estate", "etch", "fable", "falcon", "farm",
    "fathom", "feather", "fennel", "fern", "ferry", "fiber", "field", "finch", "fjord", "flame",
    "flask", "flint", "flora", "flute", "foam", "focus", "foil", "forest", "forge", "fork",
    "fossil", "fountain", "fox", "frame", "frost", "fruit", "fuel", "funnel", "gable", "galaxy",
    "galley", "garden", "garnet", "gate", "gauge", "gazelle", "gear", "gecko", "geyser", "ginger",
    "glacier", "glade", "glass", "glen", "glider", "globe", "glow", "gold", "gorge", "grain",
    "granite", "grape", "gravel", "grove", "guide", "guitar", "gull", "hammer", "harbor", "harp",
    "harvest", "haven", "hawk", "hazel", "hearth", "heather", "hedge", "helium", "helmet",
    "hemlock", "heron", "hickory", "hill", "hollow", "honey", "hood", "hook", "horizon", "horn",
    "hound", "hub", "hull", "hurdle", "husk", "icicle", "iguana", "indigo", "inlet", "iron",
    "island", "ivory", "ivy", "jacket", "jade", "jaguar",
];

/// Builds the canonical SAS domain-separated input string regardless of argument order.
#[must_use]
pub fn canonical_sas_material(material_a: &str, material_b: &str) -> String {
    let a = material_a.trim();
    let b = material_b.trim();
    if a <= b {
        format!("{a}\nShareEngine-SAS-v1\n{b}")
    } else {
        format!("{b}\nShareEngine-SAS-v1\n{a}")
    }
}

/// Computes the full SHA-256 SAS digest bytes.
#[must_use]
pub fn derive_sas_digest(material_a: &str, material_b: &str) -> [u8; 32] {
    let canonical = canonical_sas_material(material_a, material_b);
    let digest = Sha256::digest(canonical.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

/// Derives 4 deterministic human-readable SAS words from two endpoint identities/fingerprints.
#[must_use]
pub fn derive_sas_words(material_a: &str, material_b: &str) -> Vec<String> {
    let digest = derive_sas_digest(material_a, material_b);
    (0..4)
        .map(|i| SAS_WORDS[usize::from(digest[i]) % SAS_WORDS.len()].to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sas_is_order_independent_and_matches_web_algorithm() {
        let fp_a = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let fp_b = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

        let w1 = derive_sas_words(fp_a, fp_b);
        let w2 = derive_sas_words(fp_b, fp_a);
        assert_eq!(w1, w2);
        assert_eq!(w1.len(), 4);

        let digest = derive_sas_digest("alpha", "beta");
        assert_eq!(
            hex::encode(digest),
            hex::encode(Sha256::digest(b"alpha\nShareEngine-SAS-v1\nbeta"))
        );
    }
}
