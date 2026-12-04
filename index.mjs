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
    MODELS.map(([id, name]) => [id, { name, limit: { context: 1048576, output: 65536 }, tool_call: true }]),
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
      reasoning: false,
      attachment: true,
      toolcall: true,
      input: { text: true, image: true, audio: false, video: false, pdf: true },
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
// including other 400s — must keep its status.
const KEY_ERROR =
  /API_KEY_INVALID|API key (?:is )?(?:not valid|expired|not found)|API key not valid|invalid (?:auth|api) key|UNAUTHENTICATED|ACCESS_TOKEN_TYPE_UNSUPPORTED/i

/**
 * Does a Gemini error body (native or OpenAI-compatible shape) say the key
 * itself is the problem?
 * @param {string} text response body
 * @returns {boolean}
 */
export function isKeyErrorBody(text) {
  if (!text) return false
  const s = String(text)
  const parts = []
  try {
    const j = JSON.parse(s)
    const err = j && typeof j === "object" ? (j.error ?? j) : null
    if (err && typeof err === "object") {
      if (typeof err.message === "string") parts.push(err.message)
      if (typeof err.status === "string") parts.push(err.status)
      if (Array.isArray(err.details)) {
        for (const d of err.details) if (d && typeof d.reason === "string") parts.push(d.reason)
      }
    }
    if (typeof j?.message === "string") parts.push(j.message)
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

/**
 * Wrap a fetch so a key-level 400 becomes `status` (401 by default).
 * The body is kept as sent, so the agent still shows Gemini's own words.
 * @param {(input: any, init?: any) => Promise<Response>} baseFetch
 * @param {{ status?: 401 | 429 }} [options]
 */
export function guardFetch(baseFetch, options = {}) {
  const status = options.status === 429 ? 429 : 401
  return async (input, init) => {
    const res = await baseFetch(input, init)
    if (res.status !== 400) return res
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