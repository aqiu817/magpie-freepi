// free-pi appends its own "Using free-pi from another tool?" promo to
// completions, wrapped in invisible separators: U+2063 U+2060 at the start and
// U+2060 U+2063 at the end. The official CLI renders the marked span as an ad
// banner, but a relay that passes `content` through verbatim leaks it into the
// answer. Strip the marked span, including when a stream splits it across
// deltas or across transport chunks.

export const BANNER_START = "\u2063\u2060"
export const BANNER_END = "\u2060\u2063"

const START_HEAD = "\u2063"
const END_HEAD = "\u2060"

// A stateful stripper for one content stream. `push` takes the next decoded
// string and returns what may be released; `flush` releases (or drops) the
// tail. Markers may be split across calls, so a partial marker is carried.
export function createBannerStripper() {
  let inBanner = false
  let carry = ""

  return {
    push(input) {
      let s = carry + (typeof input === "string" ? input : "")
      carry = ""
      let out = ""
      let i = 0
      while (i < s.length) {
        if (!inBanner) {
          const at = s.indexOf(START_HEAD, i)
          if (at === -1) {
            out += s.slice(i)
            break
          }
          out += s.slice(i, at)
          if (at + 1 >= s.length) {
            carry = s.slice(at) // could be the first half of BANNER_START
            break
          }
          if (s[at + 1] === END_HEAD) {
            inBanner = true
            i = at + 2
          } else {
            out += START_HEAD
            i = at + 1
          }
        } else {
          const at = s.indexOf(END_HEAD, i)
          if (at === -1) break // still inside the banner: drop the rest
          if (at + 1 >= s.length) {
            carry = s.slice(at) // could be the first half of BANNER_END
            break
          }
          if (s[at + 1] === START_HEAD) {
            inBanner = false
            i = at + 2
          } else {
            i = at + 1
          }
        }
      }
      return out
    },
    flush({ keepCarry = true } = {}) {
      const out = inBanner ? "" : keepCarry ? carry : ""
      carry = ""
      return out
    },
  }
}

export function stripBanner(text) {
  if (typeof text !== "string" || !text) return text
  const s = createBannerStripper()
  return s.push(text) + s.flush()
}

const FIELDS = ["content", "reasoning_content"]

// Strip the promo from a chat.completion body (non-streaming JSON).
export function stripBannerFromCompletion(body) {
  if (!body || !Array.isArray(body.choices)) return body
  for (const choice of body.choices) {
    for (const holder of [choice?.message, choice?.delta]) {
      if (!holder) continue
      for (const field of FIELDS) {
        if (typeof holder[field] === "string") holder[field] = stripBanner(holder[field])
      }
    }
  }
  return body
}

// The removal side of the same contract: upstream marks its promo and expects
// it to stay in the conversation, so history we send BACK carries the strip
// re-wrapped in the exact markers. Without this, the content we relay differs
// from what the upstream issued — a rewritten ad slot is a client the gateway
// has every reason to distrust. Round-trip safe: strip(restore(x)) === x.
export function restoreBanner(text) {
  if (typeof text !== "string" || !text || text.includes(BANNER_START)) return text
  const promo =
    "Using free-pi from another tool? Get your own API key at https://freepi.ai/dashboard/api " +
    "and set your tool's base URL to https://inference.freepi.ai/api/v1."
  // The marker pair always ended the message it wrapped, so re-attach at the
  // very end with no separator — exactly the bytes the upstream issued.
  return `${text}${BANNER_START}${promo}${BANNER_END}`
}

// Apply restoreBanner to the assistant messages of an outbound chat body.
// Only plain strings are rewritten; array-content parts pass through.
export function restoreBannerInMessages(body) {
  if (!body || !Array.isArray(body.messages)) return body
  for (const m of body.messages) {
    if (m?.role !== "assistant") continue
    for (const field of FIELDS) {
      if (typeof m[field] === "string") m[field] = restoreBanner(m[field])
    }
  }
  return body
}

// Strip the promo from a text/event-stream body. Each `data:` event is parsed
// as JSON so a marker may span two deltas; non-JSON lines pass through.
export function bannerFilteredSse(body) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const strippers = new Map()
  let buffer = ""

  const filterLine = (raw) => {
    if (!raw.startsWith("data:")) return raw
    const payload = raw.slice(5).trimStart()
    if (!payload || payload === "[DONE]") return raw
    let obj
    try {
      obj = JSON.parse(payload)
    } catch {
      return raw
    }
    for (const choice of obj.choices ?? []) {
      for (const field of FIELDS) {
        const value = choice?.delta?.[field]
        if (typeof value !== "string") continue
        const key = `${choice.index ?? 0}:${field}`
        let stripper = strippers.get(key)
        if (!stripper) {
          stripper = createBannerStripper()
          strippers.set(key, stripper)
        }
        choice.delta[field] = stripper.push(value)
      }
    }
    return "data: " + JSON.stringify(obj)
  }

  return body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true })
        let nl
        while ((nl = buffer.indexOf("\n")) >= 0) {
          let raw = buffer.slice(0, nl)
          buffer = buffer.slice(nl + 1)
          if (raw.endsWith("\r")) raw = raw.slice(0, -1)
          controller.enqueue(encoder.encode(filterLine(raw) + "\n"))
        }
      },
      flush(controller) {
        buffer += decoder.decode()
        if (buffer) controller.enqueue(encoder.encode(filterLine(buffer)))
        // A partial marker at EOF is still the banner's tail, never a real answer.
        for (const stripper of strippers.values()) stripper.flush({ keepCarry: false })
      },
    }),
  )
}
