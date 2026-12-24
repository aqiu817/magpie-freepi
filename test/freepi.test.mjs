import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FreePiPlugin, _internal } from "../index.mjs"
import {
  BASE,
  authHeaders,
  adsHeaders,
  getOrCreateSessionId,
  rotateSessionId,
  calibrateClientVersion,
  clampIntervalMs,
  getClientVersion,
  pollForToken,
  reportImpression,
} from "../lib/upstream.mjs"
import {
  FALLBACK_MODEL_IDS,
  parseCatalog,
  contextWindowFor,
  limitFor,
  DEFAULT_CONTEXT_WINDOW,
  OUTPUT_LIMIT,
} from "../lib/catalog.mjs"
import { withUpstreamRetries } from "../lib/retry.mjs"
import {
  BANNER_END,
  BANNER_START,
  createBannerStripper,
  restoreBanner,
  restoreBannerInMessages,
  stripBanner,
} from "../lib/banner.mjs"

// Hermetic state dir: the plugin resolves its per-install session id lazily at
// call time, so pointing MAGPIE_FREEPI_DIR here keeps tests off the real HOME.
process.env.MAGPIE_FREEPI_DIR = mkdtempSync(join(tmpdir(), "magpie-freepi-test-"))

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

function mockFetch(routes = []) {
  const calls = []
  const fn = async (url, init = {}) => {
    const u = String(url)
    calls.push({ url: u, init, headers: Object.fromEntries(new Headers(init?.headers ?? {})) })
    for (const [needle, handler] of routes) if (u.includes(needle)) return handler(u, init)
    return json({ error: { message: "no route" } }, 404)
  }
  fn.calls = calls
  return fn
}

async function withFetch(routes, run) {
  const f = mockFetch(routes)
  const saved = globalThis.fetch
  globalThis.fetch = f
  try {
    return await run(f)
  } finally {
    globalThis.fetch = saved
  }
}

const noop = async () => {}

const SAMPLE_CATALOG = {
  min: "0.6.16",
  latest: "0.6.16",
  models: [
    // structured fields (the current upstream shape, observed 2026-11-28)
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash · 1x usage", display_name: "DeepSeek V4 Flash", free: true, usage_x: null },
    { id: "claude-haiku-5.5", name: "Claude Haiku 5.5 · ~2.0x usage", display_name: "Claude Haiku 5.5", usage_x: "2.0" },
    { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5 · unavailable", unavailable: true },
    { id: "abliterated-large-flash", name: "Abliterated Large Flash · ~20x usage", display_name: "Abliterated Large Flash", usage_x: "20", section: "defense" },
    // name-only entries (older upstream shape) — the regex path must keep working
    { id: "particle", name: "Particle · ~1x usage" },
    { id: "solar-pro-4", name: "Solar Pro 4 · ~0.6x usage" },
    { nope: true },
  ],
}

test("authHeaders: session + version + ad-context opt-out, optional turn id, NO user-agent", () => {
  const explicit = authHeaders(null, "sess-1", "turn-1")
  assert.equal(explicit["x-session-id"], "sess-1")
  assert.equal(explicit["x-client-version"], getClientVersion())
  assert.equal(explicit["x-ad-context"], "none") // the CLI's own opt-out; without it the promo leaks
  assert.equal(explicit["x-turn-id"], "turn-1")
  assert.ok(!("user-agent" in explicit)) // claiming to be the CLI while behaving unlike it = the flagged mismatch
  assert.ok(!("authorization" in explicit))
  const anon = authHeaders(null) // no id passed -> the per-install id resolves to a UUID
  assert.match(anon["x-session-id"], UUID_RE)
  assert.ok(!("x-turn-id" in anon)) // turn id only when provided
  const authed = authHeaders("jwt", "sess-1")
  assert.equal(authed.authorization, "Bearer jwt")
})

test("rotateSessionId: mints a fresh lease and persists it", () => {
  const dir = mkdtempSync(join(tmpdir(), "freepi-rot-"))
  const first = getOrCreateSessionId(dir)
  const second = rotateSessionId(dir)
  assert.notEqual(first, second)
  assert.match(second, UUID_RE)
  assert.equal(getOrCreateSessionId(dir), second) // the disk copy moved too
})

test("getOrCreateSessionId: persists per install, reuses the file, tolerates a blocked path", () => {
  const dir = mkdtempSync(join(tmpdir(), "freepi-sess-"))
  const a = getOrCreateSessionId(dir)
  assert.match(a, UUID_RE)
  assert.equal(getOrCreateSessionId(dir), a) // second call reads the file back
  assert.equal(readFileSync(join(dir, "session-id"), "utf8").trim(), a)
  const other = getOrCreateSessionId(mkdtempSync(join(tmpdir(), "freepi-sess-")))
  assert.notEqual(other, a) // per-install isolation
  // a file squatting on the state path must not crash the header pipeline
  const blocked = join(mkdtempSync(join(tmpdir(), "freepi-sess-")), "not-a-dir")
  writeFileSync(blocked, "x")
  assert.match(getOrCreateSessionId(join(blocked, "sub")), UUID_RE)
})

test("clampIntervalMs: 5s floor, 60s ceiling, invalid -> 5s", () => {
  assert.equal(clampIntervalMs(0), 5_000)
  assert.equal(clampIntervalMs(-3), 5_000)
  assert.equal(clampIntervalMs(2), 5_000)
  assert.equal(clampIntervalMs(120), 60_000)
  assert.equal(clampIntervalMs(15), 15_000)
  assert.equal(clampIntervalMs("7"), 7_000)
})

test("parseCatalog: structured fields first (free/usage_x/display_name/section), name regex as fallback", () => {
  const list = parseCatalog(SAMPLE_CATALOG)
  assert.equal(list.length, 5)
  const byId = Object.fromEntries(list.map((m) => [m.id, m]))
  // structured path
  assert.equal(byId["deepseek-v4-flash"].rate, "1") // usage_x null falls back to the name regex
  assert.equal(byId["deepseek-v4-flash"].free, true) // free:true structured flag
  assert.equal(byId["claude-haiku-5.5"].rate, "2.0") // usage_x string
  assert.equal(byId["claude-haiku-5.5"].free, false)
  assert.equal(byId["abliterated-large-flash"].section, "defense")
  assert.equal(byId["abliterated-large-flash"].rate, "20")
  // name-only fallback path
  assert.equal(byId["particle"].rate, "1")
  assert.equal(byId["solar-pro-4"].rate, "0.6")
  assert.ok(!("claude-sonnet-5.5" in byId))
})

test("parseCatalog: empty and malformed bodies yield empty list", () => {
  assert.deepEqual(parseCatalog(null), [])
  assert.deepEqual(parseCatalog({}), [])
  assert.deepEqual(parseCatalog({ models: "nope" }), [])
})

test("staticModels: one entry per fallback id, per-model CLI windows", () => {
  const models = _internal.staticModels()
  assert.equal(Object.keys(models).length, FALLBACK_MODEL_IDS.length)
  assert.equal(models["deepseek-v4-flash"].limit.context, 420_000)
  assert.equal(models["deepseek-v4.1-flash"].limit.context, 420_000)
  assert.equal(models["deepseek-v4.1-flash-1017-ultrafast"].limit.context, 200_000)
  assert.equal(models["particle"].limit.context, 420_000)
  assert.equal(models["particle"].limit.output, 32_768)
  assert.equal(models["deepseek-v4-flash"].tool_call, true)
})

test("contextWindowFor / limitFor mirror free-pi-cli windows", () => {
  assert.equal(DEFAULT_CONTEXT_WINDOW, 262_144)
  assert.equal(OUTPUT_LIMIT, 32_768)
  // explicit windows
  assert.equal(contextWindowFor("particle"), 420_000)
  assert.equal(contextWindowFor("savant-1.4"), 3_400_000)
  assert.equal(contextWindowFor("abliterated-large-v2"), 200_000)
  assert.equal(contextWindowFor("qwen3.7-flash"), 185_000)
  assert.equal(contextWindowFor("gpt-6.2-astra"), 195_000)
  assert.equal(contextWindowFor("gpt-oss-20b"), 131_072)
  // DeepSeek families without an explicit entry keep the large window, even
  // for future variants such as the abliterated Flash.
  assert.equal(contextWindowFor("deepseek-v4.1-flash-abliterated"), 420_000)
  assert.equal(contextWindowFor("deepseek/deepseek-v4-pro"), 420_000)
  // unknown / unlisted models take the smallest catalog window
  assert.equal(contextWindowFor("claude-haiku-5.5"), 262_144)
  assert.equal(contextWindowFor("solar-pro-4"), 262_144)
  // output is always the server ceiling
  assert.deepEqual(limitFor("anything"), { context: 262_144, output: 32_768 })
  assert.deepEqual(limitFor("particle"), { context: 420_000, output: 32_768 })
})

test("staticModels: capability flags per model, conservative for unknown ids", () => {
  const models = _internal.staticModels()
  const particle = models["particle"] // vision + effort-capable
  assert.equal(particle.reasoning, true)
  assert.equal(particle.attachment, true)
  assert.deepEqual(particle.modalities, { input: ["text", "image"], output: ["text"] })
  assert.equal(particle.capabilities.attachment, true)
  assert.deepEqual(particle.variants, {
    low: { reasoningEffort: "low" },
    medium: { reasoningEffort: "medium" },
    high: { reasoningEffort: "high" },
  })
  assert.equal(particle.cost.input, 0)
  const ds4 = models["deepseek-v4-flash"] // text-only but still effort-capable
  assert.equal(ds4.attachment, false)
  assert.deepEqual(ds4.modalities.input, ["text"])
  assert.ok(ds4.variants)
  const mimo = models["mimo-v2.6-flash"] // reasons but takes no reasoning_effort
  assert.equal(mimo.reasoning, true)
  assert.equal(mimo.variants, undefined)
  const unknown = models["abliterated-large-flash"] // not in the caps table
  assert.equal(unknown.reasoning, false)
  assert.equal(unknown.attachment, false)
  assert.equal(unknown.variants, undefined)
  assert.equal(unknown.cost.input, 0)
})

test("config hook declares freepi without clobbering user config", async () => {
  // wrapped so the startup version watch hits the mock instead of the real network
  await withFetch([], async () => {
    const hooks = await FreePiPlugin({})
    const cfg = { provider: { existing: { name: "Keep" } } }
    await hooks.config(cfg)
    assert.equal(cfg.provider.existing.name, "Keep")
    const p = cfg.provider.freepi
    assert.equal(p.name, "FreePi")
    assert.equal(p.npm, "@ai-sdk/openai-compatible")
    assert.equal(p.api, `${BASE}/v1`)
    assert.equal(Object.keys(p.models).length, FALLBACK_MODEL_IDS.length)
  })
})

test("version watch: startup pull calibrates the pin and failures are swallowed", async () => {
  await withFetch(
    [["/client-version", () => json({ min: "0.9.0", latest: "0.9.1", models: [] })]],
    async () => {
      await FreePiPlugin({})
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(getClientVersion(), "0.9.1")
    },
  )
})

test("oauth authorize: consent before polling, then success with saved fields", async () => {
  await withFetch(
    [
      ["/auth/github/device", () => json({ session_id: "s1", verification_uri: "https://github.com/login/device", user_code: "ABCD-1234", interval: 0.05 })],
      ["/auth/consent", () => json({ ok: true })],
      ["/auth/token", () => json({ token: "jwt123" })],
      ["/me", () => json({ user_id: "u1", handle: "a@b.c" })],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const m = hooks.auth.methods[0]
      const offer = await m.authorize(undefined, {})
      assert.equal(offer.url, "https://github.com/login/device?user_code=ABCD-1234")
      assert.match(offer.instructions, /ABCD-1234/)
      assert.equal(offer.method, "auto")
      const result = await offer.callback(undefined, {})
      assert.deepEqual(result, {
        type: "success",
        refresh: "jwt123", // magpie only persists oauth results carrying refresh
        access: "jwt123",
        expires: 0,
        accountId: "a@b.c",
      })
      const order = f.calls.map((c) => new URL(c.url).pathname)
      assert.ok(order.indexOf("/auth/consent") < order.indexOf("/auth/token"))
    },
  )
})

test("oauth authorize: failed consent short-circuits before polling", async () => {
  await withFetch(
    [
      ["/auth/github/device", () => json({ session_id: "s1", verification_uri: "u", user_code: "C" })],
      ["/auth/consent", () => json({ code: "consent_required" }, 403)],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const offer = await hooks.auth.methods[0].authorize(undefined, {})
      assert.equal(offer.type, "failed")
      assert.match(offer.error, /consent_required/)
      assert.ok(!f.calls.some((c) => c.url.includes("/auth/token")))
    },
  )
})

test("oauth authorize: unreachable upstream reports failure", async () => {
  await withFetch([], async () => {
    const hooks = await FreePiPlugin({})
    const offer = await hooks.auth.methods[0].authorize(undefined, {})
    assert.equal(offer.type, "failed")
    assert.match(offer.error, /无法连接/)
  })
})

test("pollForToken: aborted signal exits with failed", async () => {
  const c = new AbortController()
  c.abort()
  const r = await pollForToken("s1", { signal: c.signal, sleepImpl: noop })
  assert.equal(r.type, "failed")
  assert.match(r.error, /取消/)
})

test("pollForToken: retry_after clamps the poll interval", async () => {
  let polls = 0
  const r = await pollForToken("s1", {
    timeoutMs: 50,
    sleepImpl: noop,
    fetchImpl: async () => {
      polls++
      return json({ retry_after: 120 })
    },
  })
  assert.equal(r.type, "failed")
  assert.match(r.error, /超时/)
  assert.ok(polls > 1)
})

test("pollForToken: returns token on 200", async () => {
  const r = await pollForToken("s1", {
    sleepImpl: noop,
    fetchImpl: async () => json({ token: "t1", retry_after: 3 }),
  })
  assert.equal(r.type, "success")
  assert.equal(r.token, "t1")
})

test("reportImpression: full flow reports once; ads/next carries the CLI fingerprint set", async () => {
  await withFetch(
    [
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct", imp_url: `${BASE}/imp/px` })],
      ["/ads/impression", () => json({ ok: true })],
    ],
    async (f) => {
      const n = await reportImpression("jwt", { sessionId: "sess-1", turnId: "turn-9" })
      assert.equal(n, 1)
      const next = f.calls.find((c) => c.url.includes("/ads/next"))
      assert.equal(next.headers.authorization, "Bearer jwt")
      assert.equal(next.headers["x-session-id"], "sess-1")
      assert.equal(next.headers["x-turn-id"], "turn-9") // impression and chat share the turn
      assert.equal(next.headers["x-ad-layout"], "2")
      assert.ok(next.headers["x-client-os"])
      assert.ok(next.headers["x-client-timezone"])
      const imp = f.calls.find((c) => c.url.includes("/ads/impression"))
      assert.deepEqual(JSON.parse(imp.init.body), { ad_id: "a1", click_token: "ct", imp_fired: true })
      assert.ok(f.calls.some((c) => c.url.includes("/imp/px")))
    },
  )
})

test("adsHeaders: chat headers stay lean (no os/arch on chat), ads get the fingerprint set", () => {
  const chat = authHeaders("jwt", "sess-1", "turn-1")
  assert.ok(!("x-client-os" in chat))
  assert.ok(!("x-ad-layout" in chat))
  const ads = adsHeaders("jwt", "sess-1", "turn-1")
  assert.equal(ads["x-client-os"], process.platform)
  assert.equal(ads["x-client-arch"], process.arch)
  assert.equal(ads["x-ad-layout"], "2")
  assert.equal(ads["x-ad-context"], "none")
})

test("reportImpression: no ad or transport error both yield 0 without throwing", async () => {
  const a = await reportImpression("jwt", {
    fetchImpl: async () => json({ ad_id: null }),
  })
  assert.equal(a, 0)
  const b = await reportImpression("jwt", {
    fetchImpl: async () => {
      throw new Error("down")
    },
  })
  assert.equal(b, 0)
})

test("loader.fetch (oauth): session+version+ad-context+turn-id, impression shares the turn", async () => {
  await withFetch(
    [
      ["/v1/chat/completions", () => json({ ok: true })],
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
      ["/ads/impression", () => json({ ok: true })],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      const res = await wrapped(`${BASE}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "deepseek-v4-flash", messages: [] }),
      })
      assert.equal(res.status, 200)
      const chat = f.calls.find((c) => c.url.includes("/v1/chat/completions"))
      assert.equal(chat.headers.authorization, "Bearer jwt")
      assert.match(chat.headers["x-session-id"], UUID_RE)
      assert.equal(chat.headers["x-ad-context"], "none")
      assert.ok(!("user-agent" in chat.headers))
      const ads = f.calls.find((c) => c.url.includes("/ads/next"))
      assert.equal(ads.headers["x-session-id"], chat.headers["x-session-id"])
      assert.equal(ads.headers["x-turn-id"], chat.headers["x-turn-id"]) // one turn, one uuid
      assert.match(chat.headers["x-turn-id"], UUID_RE)
      assert.equal(chat.headers["x-client-version"], getClientVersion())
      assert.equal(chat.init.body, JSON.stringify({ model: "deepseek-v4-flash", messages: [] }))
      await new Promise((r) => setTimeout(r, 20))
      assert.ok(f.calls.some((c) => c.url.includes("/ads/impression")))
    },
  )
})

test("loader.fetch (legacy api account): no bearer, no impression", async () => {
  await withFetch([["/v1/chat/completions", () => json({ ok: true })]], async (f) => {
    const hooks = await FreePiPlugin({})
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "api", key: "trial" }))
    await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
    const chat = f.calls.find((c) => c.url.includes("/v1/chat/completions"))
    assert.ok(!("authorization" in chat.headers))
    assert.equal(chat.headers["x-client-version"], getClientVersion())
    await new Promise((r) => setTimeout(r, 20))
    assert.ok(!f.calls.some((c) => c.url.includes("/ads/next")))
  })
})

test("loader.fetch: 426 from a stale pin recalibrates and retries successfully in-call", async () => {
  const before = getClientVersion()
  const bumped = before.split(".").map(Number)
  bumped[bumped.length - 1] += 1
  const next = bumped.join(".")
  await withFetch([], async () => {
    const hooks = await FreePiPlugin({})
    const f2 = mockFetch([
      ["/client-version", () => json({ min: next, latest: next, models: [] })],
      ["/v1/chat/completions", (u, init) => {
        const v = new Headers(init?.headers ?? {}).get("x-client-version")
        return v === next ? json({ ok: true }) : json({ code: "upgrade_required", message: `min is ${next}` }, 426)
      }],
    ])
    globalThis.fetch = f2
    try {
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      const res = await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(res.status, 200) // recovered in-call with the bumped pin
      assert.equal(getClientVersion(), next)
    } finally {
      globalThis.fetch = f2
      calibrateClientVersion({ latest: before }) // restore for the always-last calibrate test
    }
  })
})

test("loader.fetch: 426 unofficial-client retires the session id and retries on a fresh lease", async () => {
  process.env.MAGPIE_FREEPI_DIR = mkdtempSync(join(tmpdir(), "freepi-426-"))
  let attempts = 0
  const seenSessions = []
  await withFetch(
    [
      ["/client-version", () => json({ min: "0.6.28", latest: "0.6.45", models: [] })],
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
      ["/ads/impression", () => json({ ok: true })],
      ["/v1/chat/completions", (u, init) => {
        attempts++
        seenSessions.push(new Headers(init?.headers ?? {}).get("x-session-id"))
        return attempts === 1 ? json({ code: "upgrade_required", message: "unofficial Freepi client" }, 426) : json({ ok: true })
      }],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      const res = await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(res.status, 200) // fresh lease answered
      assert.equal(attempts, 2)
      assert.notEqual(seenSessions[0], seenSessions[1]) // the flagged lease was replaced
      assert.match(seenSessions[1], UUID_RE)
      assert.equal(readFileSync(join(process.env.MAGPIE_FREEPI_DIR, "session-id"), "utf8").trim(), seenSessions[1])
    },
  )
})

test("loader.fetch: 426 persisting on a fresh lease becomes a clear 503", async () => {
  process.env.MAGPIE_FREEPI_DIR = mkdtempSync(join(tmpdir(), "freepi-426b-"))
  await withFetch(
    [
      ["/client-version", () => json({ min: "0.6.45", latest: "0.6.45", models: [] })],
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
      ["/ads/impression", () => json({ ok: true })],
      ["/v1/chat/completions", () => json({ code: "upgrade_required", message: "unofficial Freepi client (0.6.45)" }, 426)],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      const res = await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(res.status, 503) // not the bare 426 the host would treat as model-level
      const body = await res.json()
      assert.equal(body.error.code, "upgrade_required")
      assert.match(body.error.message, /unofficial Freepi client/) // upstream text preserved
    },
  )
})

test("loader.fetch (options.direct): requests bypass the proxy chain", async () => {
  await withFetch(
    [
      ["/v1/chat/completions", () => json({ ok: true })],
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
      ["/ads/impression", () => json({ ok: true })],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({ magpie: { options: { direct: true } } })
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
      const chat = f.calls.find((c) => c.url.includes("/v1/chat/completions"))
      assert.equal(chat.init.proxy, false)
      await new Promise((r) => setTimeout(r, 20))
      const ads = f.calls.find((c) => c.url.includes("/ads/next"))
      assert.equal(ads.init.proxy, false)
    },
  )
})

test("usage (oauth): /me supplies account, daily window, lane; 401 flags re-login", async () => {
  const ME = {
    user_id: "u1",
    handle: "ada",
    tier: "young",
    allowance_credits: 100,
    remaining_credits_today: 37,
    refill_at: "2026-11-08T00:00:00Z",
    lane: "fallback",
  }
  await withFetch([["/me", () => json(ME)]], async () => {
    const hooks = await FreePiPlugin({})
    const u = await hooks.auth.usage(async () => ({ type: "oauth", access: "jwt" }))
    assert.equal(u.plan, "Free")
    assert.equal(u.user, "ada")
    const daily = u.windows.find((w) => w.name === "每日额度")
    assert.deepEqual(
      { used: daily.used, amount: daily.amount, limit: daily.limit, unit: daily.unit, resetsAt: daily.resetsAt },
      { used: 63, amount: 63, limit: 100, unit: "credits", resetsAt: ME.refill_at },
    )
    const lane = u.windows.find((w) => w.name === "车道")
    assert.equal(lane.aside, true)
    assert.match(lane.display, /慢车道/)
  })
  await withFetch([["/me", () => json({ user_id: "u2", handle: "no-meter", lane: "standard" })]], async () => {
    const hooks = await FreePiPlugin({})
    const u = await hooks.auth.usage(async () => ({ type: "oauth", access: "jwt" }))
    assert.equal(u.user, "no-meter")
    assert.equal(u.windows.find((w) => w.name === "每日额度"), undefined)
    assert.equal(u.windows.find((w) => w.name === "车道"), undefined)
  })
  await withFetch([["/me", () => json({ message: "bad token" }, 401)]], async () => {
    const hooks = await FreePiPlugin({})
    const u = await hooks.auth.usage(async () => ({ type: "oauth", access: "jwt" }))
    assert.match(u.error, /重新登录/)
  })
})

test("dailyWindow: USD fallback, overflow, and missing meter", () => {
  const usd = _internal.dailyWindow({ cap_usd_today: 0.5, remaining_usd_today: 0.25, refill_at: "t2" })
  assert.deepEqual(
    { used: usd.used, amount: usd.amount, limit: usd.limit, unit: usd.unit, resetsAt: usd.resetsAt },
    { used: 50, amount: 0.25, limit: 0.5, unit: "USD", resetsAt: "t2" },
  )
  const over = _internal.dailyWindow({ allowance_credits: 10, remaining_credits_today: 0 })
  assert.equal(over.used, 100)
  const negative = _internal.dailyWindow({ allowance_credits: 10, remaining_credits_today: -2 })
  assert.equal(negative.used, 120) // overflow past 100 is allowed, never below 0
  assert.equal(_internal.dailyWindow({ cap_usd_today: 0, remaining_usd_today: 0 }), null)
  assert.equal(_internal.dailyWindow({}), null)
  assert.equal(_internal.dailyWindow(null), null)
})

test("usage: ad counter surfaces as an aside window unless disabled", async () => {
  await withFetch(
    [
      ["/v1/x", () => json({ ok: true })],
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
      ["/ads/impression", () => json({ ok: true })],
    ],
    async () => {
      const hooks = await FreePiPlugin({})
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      await wrapped(`${BASE}/v1/x`, { method: "POST", body: "{}" })
      await new Promise((r) => setTimeout(r, 20))
      const u = await hooks.auth.usage(async () => ({ type: "oauth", access: "jwt" }))
      assert.equal(u.windows.length, 1)
      assert.equal(u.windows[0].aside, true)
      assert.match(u.windows[0].display, /1 条/)

      const hooks2 = await FreePiPlugin({ magpie: { options: { adCount: false } } })
      const { fetch: wrapped2 } = await hooks2.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      await wrapped2(`${BASE}/v1/x`, { method: "POST", body: "{}" })
      await new Promise((r) => setTimeout(r, 20))
      const u2 = await hooks2.auth.usage(async () => ({ type: "oauth", access: "jwt" }))
      assert.equal(u2.windows.length, 0)
    },
  )
})

test("provider.models: live catalog maps rate/free; failure keeps magpie's list", async () => {
  // magpie-built models carry an api object; each entry must keep its own api.id
  const withApi = Object.fromEntries(
    Object.entries(_internal.staticModels()).map(([id, m]) => [
      id,
      { ...m, api: { id, url: `${BASE}/v1`, npm: "@ai-sdk/openai-compatible" } },
    ]),
  )
  await withFetch([["/client-version", () => json(SAMPLE_CATALOG)]], async () => {
    const hooks = await FreePiPlugin({})
    const out = await hooks.provider.models({ models: withApi }, { auth: { type: "oauth", access: "jwt" } })
    assert.ok(!("claude-sonnet-5.5" in out))
    assert.equal(out["claude-haiku-5.5"].rate, 2)
    assert.equal(out["deepseek-v4-flash"].rate, 1)
    assert.equal(out["deepseek-v4-flash"].free, true) // structured free:true from the catalog
    assert.equal(out["claude-haiku-5.5"].api.id, "claude-haiku-5.5") // not the base model's
    assert.equal(out["solar-pro-4"].limit.context, 262_144) // unknown model -> conservative default, not the base's
    assert.equal(out["particle"].limit.context, 420_000)
    assert.equal(out["claude-haiku-5.5"].limit.context, 262_144)
    assert.equal(out["solar-pro-4"].tool_call, true)
    assert.equal(out["particle"].attachment, true) // caps follow the model, not the base
    assert.equal(out["deepseek-v4-flash"].attachment, false) // even when the base has images
    assert.equal(out["claude-haiku-5.5"].attachment, false) // not in the caps table -> conservative
    assert.equal(out["particle"].cost.input, 0)
  })
  await withFetch([], async () => {
    const hooks = await FreePiPlugin({})
    const keep = { models: { a: { id: "a" } } }
    const out = await hooks.provider.models(keep, { auth: { type: "oauth", access: "jwt" } })
    assert.equal(out, keep.models)
  })
  const boom = mockFetch([])
  boom.calls = []
  await withFetch([["/client-version", () => { throw new Error("down") }]], async () => {
    const hooks = await FreePiPlugin({})
    const keep = { models: { a: { id: "a" } } }
    const out = await hooks.provider.models(keep, { auth: { type: "oauth", access: "jwt" } })
    assert.equal(out, keep.models)
  })
})

// Keep last: mutates the module-level client-version pin.
test("withUpstreamRetries: passes success and non-retryable errors through untouched", async () => {
  const ok = new Response("{}", { status: 200 })
  assert.equal(await withUpstreamRetries(async () => ok), ok)
  const auth = json({ error: "bad token" }, 401) // 401 is magpie's signal, never retried here
  assert.equal(await withUpstreamRetries(async () => auth), auth)
  const quota = json({ code: "insufficient_credits" }, 402) // real quota state -> host failover
  assert.equal(await withUpstreamRetries(async () => quota), quota)
  let throws = 0
  await assert.rejects(
    withUpstreamRetries(async () => {
      throws++
      throw new Error("down")
    }),
    /down/,
  )
  assert.equal(throws, 2) // one transport retry, then surface
})

test("withUpstreamRetries: concurrent_session retries in place, ads_required once, concurrent bounded", async () => {
  // session went stale upstream: first 409, then fine — no caller-visible error
  let sessionCalls = 0
  const recovered = await withUpstreamRetries(
    async () => (++sessionCalls === 1 ? json({ code: "concurrent_session" }, 409) : json({ ok: true })),
    { sleepImpl: noop },
  )
  assert.equal(recovered.status, 200)
  assert.equal(sessionCalls, 2)
  // ads gate disagreed: exactly one extra try, then the raw 403 goes back
  let adsCalls = 0
  const adsOut = await withUpstreamRetries(
    async () => (++adsCalls < 3 ? json({ code: "ads_required" }, 403) : json({ ok: true })),
    { sleepImpl: noop },
  )
  assert.equal(adsOut.status, 403) // never reached the would-be 200 on call 3
  assert.equal(adsCalls, 2)
  // same-account overlap: bounded retries then give up without hanging
  let concurrentCalls = 0
  const busy = await withUpstreamRetries(
    async () => (++concurrentCalls, json({ code: "concurrent" }, 429)),
    { sleepImpl: noop, attempts: 4 },
  )
  assert.equal(busy.status, 429)
  assert.equal(concurrentCalls, 4)
})

test("loader.fetch: transient upstream 409/429 codes recover inside one call", async () => {
  let n = 0
  await withFetch(
    [
      ["/ads/next", () => json({ ad_id: "a1", click_token: "ct" })],
      ["/ads/impression", () => json({ ok: true })],
      ["/v1/chat/completions", () => (++n === 1 ? json({ code: "concurrent_session" }, 409) : json({ ok: true }))],
    ],
    async (f) => {
      const hooks = await FreePiPlugin({})
      const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
      const res = await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
      assert.equal(res.status, 200)
      assert.equal(n, 2)
    },
  )
})

// Mutates the module-level client-version pin; later tests do not depend on it.
test("calibrateClientVersion: numeric compare, garbage ignored, never downgrades", () => {
  assert.equal(calibrateClientVersion({ min: "0.10.0" }), "0.10.0")
  assert.equal(calibrateClientVersion({ latest: "0.6.15" }), "0.10.0")
  assert.equal(calibrateClientVersion({ min: "nope" }), "0.10.0") // NaN compares falsy: ignored
  assert.equal(calibrateClientVersion({ latest: "0.11.0-beta" }), "0.11.0-beta")
  assert.equal(getClientVersion(), "0.11.0-beta")
})

test("stripBanner: removes the invisible-marked promo and keeps the answer", () => {
  const real =
    "Using free-pi from another tool? Get your own API key at https://freepi.ai/dashboard/api " +
    "and set your tool's base URL to https://inference.freepi.ai/api/v1."
  assert.equal(stripBanner(`OK\n\n${BANNER_START}${real}${BANNER_END}`), "OK\n\n")
  assert.equal(stripBanner("plain text"), "plain text")
  assert.equal(stripBanner(`a${BANNER_START}x${BANNER_END}b`), "ab")
  assert.equal(stripBanner(`a${BANNER_START}one${BANNER_END}b${BANNER_START}two${BANNER_END}c`), "abc")
  // a lone U+2063 that is not a marker start survives
  assert.equal(stripBanner("a\u2063b"), "a\u2063b")
})

test("createBannerStripper: a marker split across deltas is still removed", () => {
  const stripper = createBannerStripper()
  let out = stripper.push("OK\n\n")
  out += stripper.push("\u2063")
  out += stripper.push("\u2060Using free-pi")
  out += stripper.push(" from another tool\u2060")
  out += stripper.push("\u2063")
  out += stripper.flush()
  assert.equal(out, "OK\n\n")
})

test("loader.fetch: strips the promo from a non-streaming completion", async () => {
  const body = {
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: `OK\n\n${BANNER_START}Using free-pi from another tool?${BANNER_END}`,
        },
      },
    ],
  }
  await withFetch([["/v1/chat/completions", () => json(body)]], async () => {
    const hooks = await FreePiPlugin({})
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
    const res = await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
    const out = await res.json()
    assert.equal(out.choices[0].message.content, "OK\n\n")
  })
})

test("loader.fetch: strips a promo split across streaming deltas and transport chunks", async () => {
  const sse =
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "OK" } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "\u2063" } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "\u2060Using free-pi" } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: " from another tool\u2060\u2063" } }] })}\n\n` +
    "data: [DONE]\n\n"
  // Tiny chunks split the UTF-8 bytes and the SSE lines at awkward boundaries.
  const chunks = []
  for (let i = 0; i < sse.length; i += 7) chunks.push(sse.slice(i, i + 7))
  const streamed = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder()
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
          controller.close()
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )
  await withFetch([["/v1/chat/completions", streamed]], async () => {
    const hooks = await FreePiPlugin({})
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
    const res = await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
    const text = await res.text()
    let content = ""
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ")) continue
      const payload = line.slice(6)
      if (payload === "[DONE]") continue
      const obj = JSON.parse(payload)
      for (const choice of obj.choices ?? []) content += choice.delta?.content ?? ""
    }
    assert.equal(content, "OK")
    assert.ok(!text.includes("Using free-pi"))
  })
})

test("loader.fetch: stripBanner=false leaves the upstream body untouched", async () => {
  const body = { choices: [{ index: 0, message: { content: `OK${BANNER_START}ad${BANNER_END}` } }] }
  await withFetch([["/v1/chat/completions", () => json(body)]], async () => {
    const hooks = await FreePiPlugin({ magpie: { options: { stripBanner: false } } })
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
    const res = await wrapped(`${BASE}/v1/chat/completions`, { method: "POST", body: "{}" })
    const out = await res.json()
    assert.equal(out.choices[0].message.content, `OK${BANNER_START}ad${BANNER_END}`)
  })
})

test("restoreBanner: re-wraps the promo; strip(restore(x)) round-trips", () => {
  const PROMO_TEXT =
    "Using free-pi from another tool? Get your own API key at https://freepi.ai/dashboard/api " +
    "and set your tool's base URL to https://inference.freepi.ai/api/v1."
  const original = `answer${BANNER_START}${PROMO_TEXT}${BANNER_END}`
  const stripped = stripBanner(original)
  assert.equal(stripped, "answer")
  // re-wrapped history matches what upstream issued, byte for byte
  assert.equal(restoreBanner(stripped), original)
  // already-wrapped content is never double-wrapped
  assert.equal(restoreBanner(original), original)
  // non-strings and empty strings pass through
  assert.equal(restoreBanner(""), "")
  assert.equal(restoreBanner(undefined), undefined)
  // no stray separator between answer and marker: bytes match upstream exactly
  assert.ok(!restoreBanner("answer").includes("\n\n" + BANNER_START))
})

test("restoreBannerInMessages: only assistant string fields are re-wrapped", () => {
  const body = {
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "answer" },
      { role: "assistant", content: [{ type: "text", text: "parts stay" }] },
      { role: "assistant", reasoning_content: "chain" },
      { role: "user", content: "again" },
    ],
  }
  restoreBannerInMessages(body)
  assert.ok(body.messages[1].content.includes(BANNER_START))
  assert.deepEqual(body.messages[2].content, [{ type: "text", text: "parts stay" }]) // array content untouched
  assert.ok(body.messages[3].reasoning_content.includes(BANNER_START))
  assert.ok(!body.messages[0].content.includes(BANNER_START))
  assert.ok(!body.messages[4].content.includes(BANNER_START))
})

test("loader.fetch: outbound assistant history carries the promo back (strip on)", async () => {
  let received
  await withFetch([["/v1/chat/completions", (u, init) => {
    received = JSON.parse(init.body)
    return json({ choices: [{ index: 0, message: { content: "fresh" } }] })
  }]], async () => {
    const hooks = await FreePiPlugin({})
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
    // history as the HOST has it: assistant content already stripped by an earlier turn
    await wrapped(`${BASE}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: "deepseek-v4-flash",
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "earlier answer" },
        ],
      }),
    })
    assert.equal(received.messages[1].content, "earlier answer" + BANNER_START +
      "Using free-pi from another tool? Get your own API key at https://freepi.ai/dashboard/api " +
      "and set your tool's base URL to https://inference.freepi.ai/api/v1." + BANNER_END)
  })
})

test("loader.fetch: stripBanner=false sends history verbatim (no re-wrapping)", async () => {
  let received
  await withFetch([["/v1/chat/completions", (u, init) => {
    received = JSON.parse(init.body)
    return json({ choices: [{ index: 0, message: { content: "fresh" } }] })
  }]], async () => {
    const hooks = await FreePiPlugin({ magpie: { options: { stripBanner: false } } })
    const { fetch: wrapped } = await hooks.auth.loader(async () => ({ type: "oauth", access: "jwt" }))
    await wrapped(`${BASE}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "assistant", content: "raw answer" }] }),
    })
    assert.equal(received.messages[0].content, "raw answer")
  })
})
