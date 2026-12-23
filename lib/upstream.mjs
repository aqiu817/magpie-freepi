// api.freepi.ai upstream contract: constants, headers, GitHub device-flow auth,
// ad-impression gate. Reverse-engineered from free-pi-cli; same shape as
// ErfanBagheri404/FreePi2API but pinned ahead of the server's update gate.

import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, arch, platform } from "node:os"
import { join } from "node:path"

export const BASE = "https://api.freepi.ai"
export const POLL_MIN_MS = 5_000
export const POLL_MAX_MS = 60_000
export const LOGIN_TIMEOUT_MS = 900_000

let clientVersion = "0.6.45" // calibrated from /client-version at startup + every 12h

const compareVersions = (a, b) => {
  const pa = String(a).split(".").map(Number)
  const pb = String(b).split(".").map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d
  }
  return 0
}

export function getClientVersion() {
  return clientVersion
}

// /client-version reports min (forced-update gate) and latest; keep our pin ahead of min.
export function calibrateClientVersion({ min, latest } = {}) {
  if (typeof latest === "string" && compareVersions(latest, clientVersion) > 0) clientVersion = latest
  if (typeof min === "string" && compareVersions(min, clientVersion) > 0) clientVersion = min
  return clientVersion
}

// Per-install session id — the lease the ad-funded allowance is accounted
// against. Persisted under ~/.magpie-freepi/ so it survives restarts.
// MAGPIE_FREEPI_DIR relocates the state dir (tests use this).
export function getOrCreateSessionId(dir = process.env.MAGPIE_FREEPI_DIR || join(homedir(), ".magpie-freepi")) {
  const file = join(dir, "session-id")
  try {
    const existing = readFileSync(file, "utf8").trim()
    if (existing) return existing
  } catch {}
  const id = randomUUID()
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, id + "\n", { mode: 0o600 })
  } catch {} // unwritable home: the in-memory id still works for this process
  return id
}

// The 2026-12-23 gate blacklists a session id outright: once it answers 426
// "unofficial Freepi client", every later request with the SAME id refuses
// while a fresh uuid answers 200 (measured by pingmike2/freepi-magpie-plugin).
// A flagged lease is retired on disk so restarts don't resurrect it.
export function rotateSessionId(dir = process.env.MAGPIE_FREEPI_DIR || join(homedir(), ".magpie-freepi")) {
  const file = join(dir, "session-id")
  const id = randomUUID()
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, id + "\n", { mode: 0o600 })
  } catch {}
  return id
}

// The CLI does NOT set a user-agent on its requests (the node default goes out).
// Advertising `free-pi-cli/<v>` while behaving unlike the CLI is exactly the
// mismatch the unofficial-client gate looks for — send nothing.
export function authHeaders(token, sessionId, turnId) {
  const h = {
    "x-session-id": sessionId ?? getOrCreateSessionId(),
    "x-client-version": clientVersion,
    // The CLI's own opt-out value (AD_CONTEXT_OPT_OUT) — relayed chat never
    // carries ad context, and without this header the upstream appends its
    // promo tail to the answer (measured 2026-12-23 by pingmike2).
    "x-ad-context": "none",
  }
  if (turnId) h["x-turn-id"] = turnId // one uuid per turn, shared with the impression
  if (token) h.authorization = `Bearer ${token}`
  return h
}

// Fingerprint headers the CLI adds to /ads/next only (never to chat).
export function adsHeaders(token, sessionId, turnId) {
  let tz, locale
  try {
    const o = Intl.DateTimeFormat().resolvedOptions()
    tz = o.timeZone
    locale = o.locale
  } catch {}
  return {
    ...authHeaders(token, sessionId, turnId),
    ...(tz ? { "x-client-timezone": tz } : {}),
    ...(locale ? { "x-client-locale": locale } : {}),
    "x-client-os": platform(),
    "x-client-arch": arch(),
    "x-ad-layout": "2",
  }
}

async function readJson(res) {
  const text = await res.text()
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

export async function postJson(url, body, { fetchImpl = fetch, signal, headers } = {}) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  })
  return { status: res.status, body: await readJson(res) }
}

export async function getJson(url, headers, { fetchImpl = fetch, signal } = {}) {
  const res = await fetchImpl(url, { headers, signal })
  return { status: res.status, body: await readJson(res) }
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(t)
      resolve()
    }, { once: true })
  })

export function clampIntervalMs(retryAfterSec) {
  const sec = Number(retryAfterSec)
  if (!(sec > 0)) return POLL_MIN_MS
  return Math.min(Math.max(sec * 1000, POLL_MIN_MS), POLL_MAX_MS)
}

// Device flow, steps 1+2: request the code and record consent BEFORE polling —
// the server 403s every token poll with consent_required until consent is on file.
export async function startDeviceFlow({ fetchImpl = fetch, signal } = {}) {
  const device = await postJson(`${BASE}/auth/github/device`, {}, { fetchImpl, signal })
  if (device.status !== 200 || !device.body?.session_id)
    throw new Error(`device flow failed: HTTP ${device.status}`)
  const consent = await postJson(
    `${BASE}/auth/consent`,
    { session_id: device.body.session_id, consent_version: "4" },
    { fetchImpl, signal },
  )
  return {
    device: device.body,
    consentError: consent.status >= 400 ? (consent.body?.code ?? `HTTP ${consent.status}`) : null,
  }
}

export async function pollForToken(sessionId, {
  fetchImpl = fetch,
  signal,
  sleepImpl = sleep,
  initialIntervalMs = POLL_MIN_MS,
  timeoutMs = LOGIN_TIMEOUT_MS,
} = {}) {
  const deadline = Date.now() + timeoutMs
  let interval = initialIntervalMs
  while (Date.now() < deadline) {
    if (signal?.aborted) return { type: "failed", error: "登录已取消" }
    await sleepImpl(interval, signal)
    if (signal?.aborted) return { type: "failed", error: "登录已取消" }
    const r = await postJson(`${BASE}/auth/token`, { session_id: sessionId }, { fetchImpl, signal })
    if (r.status === 200 && r.body?.token) return { type: "success", token: r.body.token, body: r.body }
    if (r.body?.retry_after != null) interval = clampIntervalMs(r.body.retry_after)
  }
  return { type: "failed", error: "等待 GitHub 授权超时（15 分钟）" }
}

// Ad gate: the server answers 403 {"code":"ads_required"} on completions unless the
// client serves and reports banner impressions (the CLI shows real ads via its Gravity
// SDK; we mirror FreePi2API's headless approach — fetch, log, report, never click).
// Never throws; returns 1 when an impression was reported, else 0.
export async function reportImpression(token, { fetchImpl = fetch, sessionId, turnId } = {}) {
  try {
    const { status, body: ad } = await getJson(`${BASE}/ads/next?slot=banner`, adsHeaders(token, sessionId, turnId), { fetchImpl })
    if (status !== 200 || !ad?.ad_id) return 0
    await postJson(
      `${BASE}/ads/impression`,
      { ad_id: ad.ad_id, click_token: ad.click_token, imp_fired: true },
      { fetchImpl, headers: authHeaders(token, sessionId, turnId) },
    )
    if (ad.imp_url) {
      await fetchImpl(ad.imp_url, { headers: authHeaders(token, sessionId, turnId) }).catch(() => {})
    }
    return 1
  } catch {
    return 0
  }
}
