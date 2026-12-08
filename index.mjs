// magpie-gemini-keyguard — a magpie / OpenCode provider plugin for Gemini
// (AI Studio API keys) that turns a dead-key 400 into a sign-in refusal, so
// magpie moves to the next account or routing-group member instead of handing
// the 400 to the agent.
//
// Why this exists: magpie never retries a generic 400 ("Any other 400 is never
// asked again", docs/reference.md). Gemini answers a dead key with
// `400 INVALID_ARGUMENT / reason: API_KEY_INVALID` ("API key expired"), which
// lands in that bucket: no key rotation, no group fallback, no provider
// fallback. Re-emitting that particular 400 as 401 makes magpie treat the
// account as a refused sign-in — it is marked and skipped, and the same
// request goes to the next candidate at once.
//
// Not every 400 is a key error: request-shape 400s (bad max_tokens, invalid
// modality, safety refusals) are passed through untouched.
//
// Thought tags: for a plugin's Chat upstream magpie decodes the reply with
// the tag stripping off (chatDecoder{past: true} — "a plugin's Chat text is
// read as OpenCode reads it, as it came"), trusting the plugin to hand its
// vendor's reasoning apart. Google's OpenAI-compatible API doesn't: asked
// for its thoughts (thinking_config include_thoughts), Gemini wraps them in
// <thought>…</thought> in the text and marks the chunks that carry the
// opening tag with extra_content.google.thought — the closing tag rides the
// first unmarked text chunk (#2098). Left as they come, the tags reach the
// agent as literal text (Codex printed "</thought>" before every answer).
// The native Google Gemini provider strips them (its decoder starts with
// past: false); this fetch does the same work on the wire, so the plugin's
// replies are shaped as the native path's are: thoughts go out as
// reasoning_content, text goes out without the tags, and everything else —
// tool calls, thought signatures, usage — passes as it came.

const PROVIDER = "gemini-keyguard"
const PROVIDER_NAME = "Gemini (KeyGuard)"
const NPM = "@ai-sdk/openai-compatible"
const API = "https://generativelanguage.googleapis.com/v1beta/openai"

// A small inline icon: magpie fetches an https:// icon once and keeps it; an
// inline SVG needs no network. A four-point sparkle.
const ICON =
  "data:image/svg+xml;base64," +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
      '<path fill="#4285F4" d="M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4z"/>' +
      "</svg>",
  ).toString("base64")

// Static models: present before any account is signed in (or when the live
// catalog can't be read), otherwise the provider row shows "0 models". The
// live list (provider.models below) is what an account actually gets.
const MODELS = [
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen"],
  ["gemini-4-carbon", "Gemini 4 Carbon"],
  ["gemini-4-neon", "Gemini 4 Neon"],
  ["gemini-4-argon", "Gemini 4 Argon"],
  ["gemini-3.8-flash", "Gemini 3.8 Flash"],
  ["gemini-3.7-flash", "Gemini 3.7 Flash"],
  ["gemini-3.6-flash", "Gemini 3.6 Flash"],
  ["gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite"],
  ["gemini-3.5-flash", "Gemini 3.5 Flash"],
  ["gemini-3.1-pro-preview", "Gemini 3.1 Pro Preview"],
  ["gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite"],
  ["gemini-2.5-flash", "Gemini 2.5 Flash"],
  ["gemini-2.5-flash-lite", "Gemini 2.5 Flash Lite"],
  ["gemini-2.5-pro", "Gemini 2.5 Pro"],
  ["gemini-flash-latest", "Gemini Flash (latest)"],
  ["gemini-flash-lite-latest", "Gemini Flash Lite (latest)"],
  ["gemini-pro-latest", "Gemini Pro (latest)"],
  ["gemma-4-26b-a4b-it", "Gemma 4 26B A4B IT"],
  ["gemma-4-31b-it", "Gemma 4 31B IT"],
]

function staticModels() {
  return Object.fromEntries(
    MODELS.map(([id, name]) => [
      id,
      { name, limit: { context: 1048576, output: 65536 }, tool_call: true, reasoning: true },
    ]),
  )
}

// Modalities a chat turn can't use, even though the API lists them under
// generateContent. Everything else Gemini lists is offered.
const NOT_CHAT = /tts|live|embedding|transcribe|robotics|lyria|genie|^aqa$/i

function modelOf(provider, m) {
  const known = staticModels()[m.id]
  const name = m.displayName && m.displayName !== m.id ? m.displayName : known?.name || m.id
  return {
    id: m.id,
    providerID: provider.id,
    name,
    api: { id: m.id, url: API, npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context || known?.limit?.context || 1048576, output: m.output || 65536 },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, image: true, audio: true, video: true, pdf: true },
      output: { text: true, image: /image|banana/i.test(m.id), audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: {},
  }
}

// The account's own catalog: every model Gemini lists for this key that a chat
// turn can use, so nothing the vendor adds is missing until a plugin update.
async function liveModels(auth) {
  const res = await globalThis.fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", {
    headers: { Accept: "application/json", "x-goog-api-key": String(auth.key) },
    signal: AbortSignal.timeout(20000),
  })
  if (!res.ok) throw new Error(`the model list: HTTP ${res.status}`)
  const doc = await res.json().catch(() => ({}))
  const list = Array.isArray(doc?.models) ? doc.models : []
  return list
    .map((m) => {
      const id = String(m.name || "").replace(/^models\//, "")
      return {
        id,
        displayName: m.displayName,
        context: Number(m.inputTokenLimit) || 0,
        output: Number(m.outputTokenLimit) || 0,
        methods: m.supportedGenerationMethods || [],
      }
    })
    .filter((m) => m.id && m.methods.includes("generateContent") && !NOT_CHAT.test(m.id))
}

// Only these reasons/messages are a dead or rejected key. Everything else —
// including other 400s — must keep its status. Google's own wordings for a
// key it refuses: "Please pass a valid API key" (the OpenAI-compatible
// endpoint's wording since late 2026), the native "API_KEY_INVALID"
// reason, "API key expired", "API key not valid", "Invalid Auth key.".
const KEY_ERROR =
  /API_KEY_INVALID|API key (?:is )?(?:not valid|expired|not found)|API key not valid|invalid (?:auth|api) key|valid API key|pass a valid API key|api key (?:not )?(?:provided|missing)|missing (?:an )?API key|UNAUTHENTICATED|ACCESS_TOKEN_TYPE_UNSUPPORTED/i

/**
 * Does a Gemini error body (native or OpenAI-compatible shape) say the key
 * itself is the problem? The body may be a single error object, one wrapped
 * in `{"error": …}`, or an array of them (Google has wrapped a refused
 * request's error in a list).
 * @param {string} text response body
 * @returns {boolean}
 */
export function isKeyErrorBody(text) {
  if (!text) return false
  const s = String(text)
  const parts = []
  const say = (err) => {
    if (!err || typeof err !== "object") return
    if (typeof err.message === "string") parts.push(err.message)
    if (typeof err.status === "string") parts.push(err.status)
    if (Array.isArray(err.details)) {
      for (const d of err.details) if (d && typeof d.reason === "string") parts.push(d.reason)
    }
  }
  try {
    const j = JSON.parse(s)
    if (j && typeof j === "object") {
      if (Array.isArray(j)) {
        for (const e of j) say(typeof e === "object" && e ? e.error ?? e : null)
      } else {
        say(j.error ?? j)
      }
      if (typeof j.message === "string") parts.push(j.message)
    }
  } catch {
    // not JSON: the raw text carries the reason in practice
  }
  return KEY_ERROR.test(parts.length ? parts.join(" ") : s)
}

function withoutLength(headers) {
  const h = new Headers(headers)
  h.delete("content-length")
  h.delete("content-encoding")
  return h
}

// ---- thought signals on the wire -----------------------------------------
//
// A port of how the native provider's decoder reads a Chat reply's leading
// thinking (magpie's chatDecoder text()/markedThought()/mdCode), run on the
// reply's bytes here instead, because magpie keeps that stripping off for a
// plugin's replies (chatDecoder{past: true}) and Google still sends the
// tags. The state follows one reply's text across chunks:
//
//   lead          text held while it could still be an opening tag's start
//   thought       inside a <thought>/<thinking>/<think> block
//   close         the tag that ends it
//   past          plain text has begun: no tag is looked for now
//   trim          a block just closed: the line breaks after it are dropped
//   code          whether the text is inside Markdown code, where a close
//                 tag is an example written out, not the close
//
// Marked chunks (extra_content.google.thought) are thinking as they are,
// except that their own tags are read as boundaries. Everything they carry
// goes out as reasoning_content; text left over goes out as content.

const LEAD_SPACE = " \t\r\n"

const THOUGHT_TAGS = { "<thought>": "</thought>", "<thinking>": "</thinking>", "<think>": "</think>" }

const trimLeftSpace = (s) => s.replace(new RegExp(`^[${LEAD_SPACE}]+`), "")

// where close is first outside code in s, read on from the pieces before,
// or -1 and how many bytes at the end of s are held back for the next
// piece — a close tag or a run of backticks that may go on there. Unless
// last; then nothing is held.
function codeFind(code, s, close, last) {
  let j = 0
  while (j < s.length) {
    const c = s[j]
    if (c === "`") {
      let k = j
      while (k < s.length && s[k] === "`") k++
      if (k === s.length && !last) return [-1, s.length - j]
      const n = k - j
      if (code.fence > 0) {
        if (!code.mid && n >= code.fence) code.fence = 0
      } else if (code.span > 0) {
        if (n === code.span) code.span = 0
      } else if (!code.mid && n >= 3) {
        code.fence = n
      } else {
        code.span = n
      }
      code.mid = true
      j = k
    } else if (c === "\n") {
      code.span = 0
      code.mid = false
      j++
    } else if (c === " " || c === "\t") {
      j++
    } else if (c === "<" && code.span === 0 && code.fence === 0) {
      if (s.startsWith(close, j)) return [j, 0]
      if (!last && close.startsWith(s.slice(j))) return [-1, s.length - j]
      code.mid = true
      j++
    } else {
      code.mid = true
      j++
    }
  }
  return [-1, 0]
}

// one piece of the reply's text: kind "think" or "text"
function feedText(st, s, emit) {
  if (!st.past && !st.thought) {
    st.lead += s
    const lead = trimLeftSpace(st.lead)
    for (const open of Object.keys(THOUGHT_TAGS)) {
      if (lead.length < open.length && open.startsWith(lead)) return
    }
    let open = ""
    for (const o of Object.keys(THOUGHT_TAGS)) {
      if (lead.startsWith(o)) open = o
    }
    if (open === "") {
      st.past = true
      s = st.lead
      st.lead = ""
      emit("text", s)
      return
    }
    s = lead.slice(open.length)
    st.lead = ""
    st.thought = true
    st.close = THOUGHT_TAGS[open]
  }
  if (st.thought) {
    s = st.lead + s
    st.lead = ""
    const [at, keep] = codeFind(st.code, s, st.close, false)
    if (at >= 0) {
      if (at > 0) emit("think", s.slice(0, at))
      st.thought = false
      st.past = true
      st.trim = true
      s = s.slice(at + st.close.length)
    } else {
      const held = s.slice(0, s.length - keep)
      if (held) emit("think", held)
      st.lead = s.slice(s.length - keep)
      return
    }
  }
  if (st.trim) {
    s = s.replace(/^[\r\n]+/, "")
    if (s !== "") st.trim = false
  }
  if (s !== "") emit("text", s)
}

// a piece of text Gemini marked as a thought. Its own tags are still
// boundaries — the opening one rides the first marked chunk, the closing
// one may ride an unmarked one — so the text is read as text's is, with
// everything it leaves marked as thinking too.
function feedMarked(st, s, emit) {
  if (s === "") return
  let tagged = st.thought || st.lead !== ""
  if (!tagged && !st.past) {
    const lead = trimLeftSpace(s)
    tagged = lead === ""
    for (const open of Object.keys(THOUGHT_TAGS)) {
      tagged = tagged || lead.startsWith(open) || open.startsWith(lead)
    }
  }
  if (!tagged) {
    emit("think", s)
    return
  }
  feedText(st, s, (kind, t) => emit("think", t))
}

function newThoughtState() {
  return { lead: "", thought: false, close: "", past: false, trim: false, code: { span: 0, fence: 0, mid: false } }
}

// one chat chunk's delta, in place: its thought text moves to
// reasoning_content, its text loses the tags. Returns the delta, or null
// when there is nothing of the shape to read.
function normalizeDelta(delta, st) {
  if (!delta || typeof delta !== "object") return null
  const content = typeof delta.content === "string" ? delta.content : null
  if (content === null) return null
  const marked = delta.extra_content?.google?.thought === true
  const out = { think: "", text: "" }
  const emit = (kind, t) => {
    if (t) out[kind] += t
  }
  if (marked) feedMarked(st, content, emit)
  else feedText(st, content, emit)
  if (out.think) delta.reasoning_content = (typeof delta.reasoning_content === "string" ? delta.reasoning_content : "") + out.think
  delta.content = out.text
  // the flag said this chunk was thinking, and its text now says so in the
  // field every reader takes: the flag itself would keep the tag stripping
  // off in magpie's markedThought (d.past is already true there), and its
  // other fields — a thought_signature — stay
  if (delta.extra_content?.google && "thought" in delta.extra_content.google) delete delta.extra_content.google.thought
  if (delta.extra_content && Object.keys(delta.extra_content.google ?? {}).length === 0 && Object.keys(delta.extra_content).length === 1) delete delta.extra_content
  return delta
}

const sseData = /^data:\s?/

// one SSE frame, in place: every data line that parses as a chat chunk has
// its deltas normalized; anything else — [DONE], errors, comments — goes
// as it came. What the state still holds at the reply's end is a fragment
// of a tag or of a run of backticks, which never completes: nothing is
// written out for it.
function normalizeSSEFrame(frame, st) {
  const lines = frame.split("\n")
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    const m = sseData.exec(lines[i])
    if (!m) continue
    const payload = lines[i].slice(m[0].length)
    if (payload === "[DONE]") continue
    let chunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      continue
    }
    const choices = Array.isArray(chunk?.choices) ? chunk.choices : null
    if (!choices) continue
    for (const c of choices) {
      normalizeDelta(c.delta, st)
    }
    lines[i] = "data: " + JSON.stringify(chunk)
    changed = true
  }
  return changed ? lines.join("\n") : frame
}

function normalizeChatObject(doc, st) {
  const choices = Array.isArray(doc?.choices) ? doc.choices : null
  if (!choices) return doc
  for (const c of choices) {
    const message = c.message ?? (c.message = {})
    // a whole reply marks its message once, and its content carries the
    // thought and the answer in one string: only the tags are read here,
    // so the answer after the close stays text (a marked chunk of a stream
    // keeps the native decoder's reading, where its own text is thinking)
    const content = typeof message.content === "string" ? message.content : ""
    const out = { think: "", text: "" }
    feedText(st, content, (kind, t) => {
      if (t) out[kind] += t
    })
    if (out.think) message.reasoning_content = (typeof message.reasoning_content === "string" ? message.reasoning_content : "") + out.think
    message.content = out.text
    if (message.extra_content?.google && "thought" in message.extra_content.google) delete message.extra_content.google.thought
    if (message.extra_content && Object.keys(message.extra_content.google ?? {}).length === 0 && Object.keys(message.extra_content).length === 1) delete message.extra_content
  }
  return doc
}

// a streaming reply, its frames rewritten as they pass. The headers are
// rebuilt without the lengths, as the docs ask of a rewritten body.
function normalizeStream(res, st) {
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  let buf = ""
  const body = res.body.pipeThrough(
    new TransformStream({
      transform(chunk, ctrl) {
        buf += dec.decode(chunk, { stream: true })
        let at
        while ((at = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, at)
          buf = buf.slice(at + 2)
          ctrl.enqueue(enc.encode(normalizeSSEFrame(frame, st) + "\n\n"))
        }
      },
      flush(ctrl) {
        // a last frame with no blank line after it
        const frame = buf.replace(/\r$/, "")
        if (frame.trim() !== "") ctrl.enqueue(enc.encode(normalizeSSEFrame(frame, st) + "\n\n"))
      },
    }),
  )
  return new Response(body, { status: res.status, statusText: res.statusText, headers: withoutLength(res.headers) })
}

async function normalizeWhole(res, st) {
  const text = await res.text()
  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    return new Response(text, { status: res.status, statusText: res.statusText, headers: withoutLength(res.headers) })
  }
  normalizeChatObject(doc, st)
  return new Response(JSON.stringify(doc), { status: res.status, statusText: res.statusText, headers: withoutLength(res.headers) })
}

/**
 * Wrap a fetch so a key-level 400 becomes `status` (401 by default), and a
 * Gemini reply's thought signals are normalized the way the native Google
 * Gemini provider's decoder would read them (see the notes at the top).
 * The 400's body is kept as sent, so the agent still shows Gemini's own
 * words.
 * @param {(input: any, init?: any) => Promise<Response>} baseFetch
 * @param {{ status?: 401 | 429 }} [options]
 */
export function guardFetch(baseFetch, options = {}) {
  const status = options.status === 429 ? 429 : 401
  return async (input, init) => {
    const res = await baseFetch(input, init)
    if (res.status === 400) {
      const text = await res.text()
      const headers = withoutLength(res.headers)
      if (!isKeyErrorBody(text)) {
        return new Response(text, { status: 400, statusText: res.statusText, headers })
      }
      return new Response(text, {
        status,
        statusText: status === 429 ? "Too Many Requests" : "Unauthorized",
        headers,
      })
    }
    const ct = res.headers.get("content-type") ?? ""
    if (res.body && ct.includes("text/event-stream")) return normalizeStream(res, newThoughtState())
    if (res.body && ct.includes("json")) return normalizeWhole(res, newThoughtState())
    return res
  }
}

export const GeminiKeyGuardPlugin = async (_ctx, options = {}) => {
  const status = options?.status === 429 ? 429 : 401
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      // ??=: never overwrite what the user set in providers.json
      cfg.provider[PROVIDER] ??= { name: PROVIDER_NAME, npm: NPM, api: API, models: staticModels() }
      const p = cfg.provider[PROVIDER]
      p.name ??= PROVIDER_NAME
      p.npm ??= NPM
      p.api ??= API
      p.models = { ...staticModels(), ...(p.models ?? {}) }
    },

    // The account's live catalog, when its key answers; else the static list.
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "api" || !auth.key) return provider.models
        try {
          const ms = await liveModels(auth)
          if (!ms.length) return provider.models
          return Object.fromEntries(ms.map((m) => [m.id, modelOf(provider, m)]))
        } catch {
          return provider.models
        }
      },
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,

      // An API key is the whole sign-in; each stored account is magpie's api
      // shape { type: "api", key }. Add more keys as more accounts: the dead
      // one is marked by the 401 and the next account answers.
      methods: [
        {
          type: "api",
          label: "Gemini API key (AI Studio)",
          placeholder: "AQ.… / AIza…",
          validate: (v) => {
            const k = String(v ?? "").trim()
            if (k.length < 10) return "key 太短"
            if (!/^(AQ\.|AIza)/.test(k)) return "AI Studio key 以 AQ. 或 AIza 开头"
            return undefined
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        // globalThis.fetch is the host's: it already carries the plugin host's
        // proxy chain (HTTPS_PROXY / provider proxy), unlike a bare Bun.fetch.
        const fetch = guardFetch((input, init) => globalThis.fetch(input, init), { status })
        return { baseURL: API, apiKey: String(auth.key), fetch }
      },
    },
  }
}

export default GeminiKeyGuardPlugin