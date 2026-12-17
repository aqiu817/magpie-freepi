// Model catalog: /client-version parsing plus a static fallback for when the
// upstream catalog is unreachable, so magpie always has a usable model list.

// Ids observed live on GET /client-version (anonymous), 2026-11-10 — currently
// available ones only (unavailable entries are filtered out at parse time too).
export const FALLBACK_MODEL_IDS = [
  "particle", "deepseek-v4.1-flash", "glm-5.3-flash", "deepseek-v4-flash",
  "abliterated-large-flash", "abliterated-large-v2",
  "deepseek-v4.1-flash-1017-ultrafast", "deepseek-v4.1-flash-abliterated",
  "deepseek-v4-pro", "gemma-4-uncensored", "glm-4.7-flash-heretic", "kimi-k3.1-pro",
  "mimo-v2.6-flash", "qwen3.5-35b-darkbloom", "qwen3.6-plus-uncensored",
  "solar-pro-4", "uncensored-1.2",
]

// Per-model context windows. The free-pi CLI is the source of truth: it reports
// these windows to its agent so compaction fires at window - reserve, while the
// server enforces its own per-model prompt cap. Keep this table in sync with
// CONTEXT_WINDOWS / contextWindowFor() in free-pi-cli src/provider.ts.
// Checked against free-pi-cli v0.6.36 (2026-12-15): 1M-class models report 420K
// (server cap 500K), Savant 1.4 reports 3.4M (server cap 4M), and unknown models
// fall back to 262,144, the smallest upstream window in the catalog. Output is
// 32,768 for every model (MAX_OUTPUT_TOKENS in src/output-limit.ts).
export const MODEL_CONTEXT_WINDOWS = {
  particle: 420_000,
  "deepseek-v4-flash": 420_000,
  "deepseek-v4-pro": 420_000,
  "glm-5.3-flash": 420_000,
  "hy4-flash": 420_000,
  "ling-3.1-flash": 420_000,
  "solar-mini-4": 420_000,
  fusion: 420_000,
  "🧨 fusion": 420_000,
  "gemini-4-hydrogen": 420_000,
  "gemini-4-argon": 420_000,
  "gemini-4-argon-flex": 420_000,
  "ling-3.0-tiny": 262_144,
  "ling-3.0-flash": 262_144,
  "qwen3.5-35b-darkbloom": 262_144,
  "gpt-oss-20b": 131_072,
  "qwen3.7-flash": 185_000,
  "gpt-6.2-astra": 195_000,
  "savant-1.4": 3_400_000,
  // Real windows unverified; pinned low until confirmed.
  "deepseek-v4.1-flash-1017-ultrafast": 200_000,
  "deepseek-v4.1-flash-600tps": 200_000,
  "abliterated-large-v2": 200_000,
}

export const DEFAULT_CONTEXT_WINDOW = 262_144
export const OUTPUT_LIMIT = 32_768
const LARGE_CONTEXT_WINDOW = 420_000

// Mirrors contextWindowFor() in free-pi-cli: strip any provider prefix, prefer
// an explicit entry, otherwise use the large window for the DeepSeek V4/4.1
// families and the conservative default for anything else.
export function contextWindowFor(id) {
  const bare = String(id).slice(String(id).lastIndexOf("/") + 1)
  return (
    MODEL_CONTEXT_WINDOWS[bare] ??
    (bare.startsWith("deepseek-v4.1-flash") || bare.startsWith("deepseek-v4-flash")
      ? LARGE_CONTEXT_WINDOW
      : DEFAULT_CONTEXT_WINDOW)
  )
}

export const MODEL_LIMITS = {
  default: { context: DEFAULT_CONTEXT_WINDOW, output: OUTPUT_LIMIT },
  ...Object.fromEntries(
    Object.entries(MODEL_CONTEXT_WINDOWS).map(([id, context]) => [id, { context, output: OUTPUT_LIMIT }]),
  ),
}

export function limitFor(id) {
  return { context: contextWindowFor(id), output: OUTPUT_LIMIT }
}

// Capability flags per model id, curated from each entry's upstream spec (the
// catalogue's stats_id points at the matching OpenRouter entry) and verified
// live against the gateway (2026-11-10, cross-checked with wawaTuna/magpie-free-pi):
// reasoning_effort is honoured on effort-capable models, image_url parts work on
// the vision models, and deepseek-v4-flash rejects image parts (HTTP 400).
// Unknown ids stay conservative: text only, no reasoning control, no variants.
export const MODEL_CAPS = {
  "deepseek-v4.1-flash": { reasoning: true, effort: true, image: true },
  "deepseek-v4.1-flash-1017-ultrafast": { reasoning: true, effort: true, image: true },
  "glm-5.3-flash": { reasoning: true, effort: true, image: true },
  "deepseek-v4-flash": { reasoning: true, effort: true, image: false },
  "deepseek-v4-pro": { reasoning: true, effort: true, image: false },
  "kimi-k3.1-pro": { reasoning: true, effort: true, image: true },
  "mimo-v2.6-flash": { reasoning: true, effort: false, image: true },
  "particle": { reasoning: true, effort: true, image: true },
  "solar-pro-4": { reasoning: true, effort: true, image: false },
  "solar-pro4": { reasoning: true, effort: true, image: false }, // upstream has used both spellings
}

// Catalog entry shape (observed 2026-11-28): { id, name, display_name?, free?,
// access?, usage_x? (string number, null on free models), note?, section?
// ("defense" for the uncensored group), stats_id?, unavailable? }. The
// structured fields are read first; the name-text regex stays as a fallback
// for older catalog shapes.
export function parseCatalog(body) {
  const list = Array.isArray(body?.models) ? body.models : []
  const out = []
  for (const m of list) {
    if (!m || typeof m.id !== "string" || !m.id) continue
    if (m.unavailable) continue
    const raw = typeof m.name === "string" && m.name ? m.name : m.id
    let rate = m.usage_x != null && String(m.usage_x).trim() !== "" ? String(m.usage_x).trim() : null
    if (rate == null) {
      const fromName = /~?(\d+(?:\.\d+)?)x\s*usage/.exec(raw)
      rate = fromName ? fromName[1] : null
    }
    const free = m.free === true || raw.includes("Free Unlimited")
    out.push({
      id: m.id,
      name: m.display_name || raw.split(" · ")[0] || m.id,
      rate,
      free,
      ...(m.section ? { section: m.section } : {}),
    })
  }
  return out
}
