import { test } from "node:test"
import assert from "node:assert/strict"

import { guardFetch, isKeyErrorBody } from "../index.mjs"

// The exact body Google returned for an expired AI Studio key (observed live).
const EXPIRED_NATIVE = JSON.stringify({
  error: {
    code: 400,
    message: "API key expired. Please renew the API key.",
    status: "INVALID_ARGUMENT",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "API_KEY_INVALID",
        domain: "googleapis.com",
        metadata: { service: "generativelanguage.googleapis.com" },
      },
    ],
  },
})

// The OpenAI-compatible shape (/v1beta/openai) of the same refusal.
const EXPIRED_OPENAI = JSON.stringify({
  error: { message: "API key not valid. Please pass a valid API key.", type: "invalid_request_error" },
})

const NOT_A_KEY_ERROR = JSON.stringify({
  error: { code: 400, message: "Invalid JSON payload received. Unknown name \"foo\".", status: "INVALID_ARGUMENT" },
})

test("isKeyErrorBody: native Google expired-key 400", () => {
  assert.equal(isKeyErrorBody(EXPIRED_NATIVE), true)
})

test("isKeyErrorBody: OpenAI-compatible key 400", () => {
  assert.equal(isKeyErrorBody(EXPIRED_OPENAI), true)
})

test("isKeyErrorBody: other 400 is not a key error", () => {
  assert.equal(isKeyErrorBody(NOT_A_KEY_ERROR), false)
})

test("isKeyErrorBody: empty and garbage bodies", () => {
  assert.equal(isKeyErrorBody(""), false)
  assert.equal(isKeyErrorBody("<html>502</html>"), false)
})

test("isKeyErrorBody: plain-text reason also matches", () => {
  assert.equal(isKeyErrorBody("API_KEY_INVALID"), true)
})

const fake = (status, body, headers = {}) => async () =>
  new Response(body, { status, statusText: "x", headers: { "content-type": "application/json", ...headers } })

test("guardFetch: key 400 becomes 401, body and content-type kept", async () => {
  const res = await guardFetch(fake(400, EXPIRED_NATIVE))(null, {})
  assert.equal(res.status, 401)
  assert.equal(await res.text(), EXPIRED_NATIVE)
  assert.equal(res.headers.get("content-type"), "application/json")
})

test("guardFetch: non-key 400 stays 400", async () => {
  const res = await guardFetch(fake(400, NOT_A_KEY_ERROR))(null, {})
  assert.equal(res.status, 400)
  assert.equal(await res.text(), NOT_A_KEY_ERROR)
})

test("guardFetch: 401 option can be 429 instead", async () => {
  const res = await guardFetch(fake(400, EXPIRED_OPENAI), { status: 429 })(null, {})
  assert.equal(res.status, 429)
  assert.equal(await res.text(), EXPIRED_OPENAI)
})

test("guardFetch: 200, 429 and 500 pass through untouched", async () => {
  for (const [status, body] of [
    [200, "{}"],
    [429, EXPIRED_NATIVE],
    [500, "boom"],
  ]) {
    const res = await guardFetch(fake(status, body))(null, {})
    assert.equal(res.status, status)
    assert.equal(await res.text(), body)
  }
})

test("guardFetch: content-length and content-encoding are dropped on a remap", async () => {
  const res = await guardFetch(fake(400, EXPIRED_NATIVE, { "content-length": "999", "content-encoding": "gzip" }))(
    null,
    {},
  )
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("content-length"), null)
  assert.equal(res.headers.get("content-encoding"), null)
})
test("isKeyErrorBody: 'Invalid Auth key.' (malformed key) is a key error", () => {
  assert.equal(
    isKeyErrorBody(JSON.stringify({ error: { code: 400, message: "Invalid Auth key.", status: "INVALID_ARGUMENT" } })),
    true,
  )
})

// ---- thought-signal normalization ------------------------------------------

const chunk = (delta, extra = {}) => JSON.stringify({ choices: [{ index: 0, delta, ...extra }] })
const sse = (...frames) =>
  frames.map((f) => `data: ${f}\n\n`).join("") + "data: [DONE]\n\n"

const sseFetch = (body) => async () =>
  new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })

async function frames(res) {
  const text = await res.text()
  return text
    .split("\n\n")
    .filter((f) => f.trim() !== "")
    .map((f) => (f.startsWith("data: ") ? f.slice(6) : f))
    .map((f) => (f === "[DONE]" ? f : JSON.parse(f)))
}

test("guardFetch: marked <thought> chunk and unmarked close become reasoning_content and clean text", async () => {
  const body = sse(
    chunk({ content: "<thought>**Thinking**\n\nI see 30 students.", extra_content: { google: { thought: true } } }),
    chunk({ content: "</thought>这是一个和差问题，两种方法：\n\n**方法一**" }),
    chunk({ role: "assistant" }, { finish_reason: "stop" }),
  )
  const out = await frames(await guardFetch(sseFetch(body))(null, {}))
  assert.deepEqual(out[0].choices[0].delta, { content: "", reasoning_content: "**Thinking**\n\nI see 30 students." })
  assert.equal(out[1].choices[0].delta.content, "这是一个和差问题，两种方法：\n\n**方法一**")
  assert.equal(out[1].choices[0].delta.extra_content, undefined)
  assert.equal(out[3], "[DONE]")
})

// a marked chunk's own text is thinking to the native decoder (markedThought
// sends everything it reads as thinking), tags included as boundaries only
test("guardFetch: a thought_signature on a content chunk is kept, the thought flag goes", async () => {
  const body = sse(
    chunk({ content: "<thought>plan", extra_content: { google: { thought: true, thought_signature: "sigA" } } }),
    chunk({ content: "</thought>done" }),
  )
  const out = await frames(await guardFetch(sseFetch(body))(null, {}))
  assert.equal(out[0].choices[0].delta.reasoning_content, "plan")
  assert.equal(out[0].choices[0].delta.content, "")
  assert.deepEqual(out[0].choices[0].delta.extra_content, { google: { thought_signature: "sigA" } })
  assert.equal(out[1].choices[0].delta.content, "done")
})

test("guardFetch: tool-call chunks and their signatures pass untouched", async () => {
  const call = {
    type: "function",
    id: "call_1",
    function: { name: "run", arguments: "{\"cmd\":\"ls\"}" },
    extra_content: { google: { thought_signature: "EqMBCqAB..." } },
  }
  const body = sse(chunk({ tool_calls: [call] }), chunk({ role: "assistant" }, { finish_reason: "tool_calls" }))
  const out = await frames(await guardFetch(sseFetch(body))(null, {}))
  assert.deepEqual(out[0].choices[0].delta.tool_calls, [call])
})

test("guardFetch: tags split across chunks are still read", async () => {
  const body = sse(
    chunk({ content: "<thou", extra_content: { google: { thought: true } } }),
    chunk({ content: "ght>hidden mid", extra_content: { google: { thought: true } } }),
    chunk({ content: "</th" }),
    chunk({ content: "ought>answer" }),
  )
  const out = await frames(await guardFetch(sseFetch(body))(null, {}))
  assert.equal(out[0].choices[0].delta.reasoning_content ?? "", "")
  assert.equal(out[1].choices[0].delta.reasoning_content, "hidden mid")
  assert.equal(out[3].choices[0].delta.content, "answer")
})

test("guardFetch: an unmarked leading <think> block is taken as thinking, like the native decoder does", async () => {
  const body = sse(chunk({ content: "<think>reasoning here</think>" }), chunk({ content: "the answer" }))
  const out = await frames(await guardFetch(sseFetch(body))(null, {}))
  assert.equal(out[0].choices[0].delta.reasoning_content, "reasoning here")
  assert.equal(out[1].choices[0].delta.content, "the answer")
})

test("guardFetch: a close tag written inside Markdown code is an example, not the close", async () => {
  const body = sse(
    chunk({ content: "<think>使用 `<think>…</think>` 标签", extra_content: { google: { thought: true } } }),
    chunk({ content: "</think>real close" }),
  )
  const out = await frames(await guardFetch(sseFetch(body))(null, {}))
  assert.equal(out[0].choices[0].delta.reasoning_content, "使用 `<think>…</think>` 标签")
  assert.equal(out[1].choices[0].delta.content, "real close")
})

test("guardFetch: a whole JSON reply is normalized the same way", async () => {
  const doc = {
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: "<thought>**Planning**</thought>the answer",
          extra_content: { google: { thought: true } },
        },
        finish_reason: "stop",
      },
    ],
  }
  const res = await guardFetch(fake(200, JSON.stringify(doc)))(null, {})
  const out = JSON.parse(await res.text())
  assert.equal(out.choices[0].message.reasoning_content, "**Planning**")
  assert.equal(out.choices[0].message.content, "the answer")
  assert.equal(out.choices[0].message.extra_content, undefined)
})

test("guardFetch: a whole JSON reply that is no chat completion passes through as text", async () => {
  const body = JSON.stringify({ error: { message: "quota", code: 429 } })
  const res = await guardFetch(fake(429, body))(null, {})
  assert.equal(await res.text(), body)
})

test("guardFetch: error and usage frames inside a stream pass untouched", async () => {
  const body = 'data: {"error":{"message":"mid"}}\n\n' + sse(chunk({ content: "<thought>t</thought>a" }))
  const out = await frames(await guardFetch(sseFetch(body))(null, {}))
  assert.deepEqual(out[0], { error: { message: "mid" } })
  assert.equal(out[1].choices[0].delta.content, "a")
})

test("guardFetch: reasoning_content Google already sent is kept and grown", async () => {
  const body = sse(
    chunk({ reasoning_content: "field thought", content: "<thought>text thought</thought>" }),
  )
  const out = await frames(await guardFetch(sseFetch(body))(null, {}))
  assert.equal(out[0].choices[0].delta.reasoning_content, "field thoughttext thought")
  assert.equal(out[0].choices[0].delta.content, "")
})

test("guardFetch: stream headers lose content-length only", async () => {
  const res = await guardFetch(async () =>
    new Response(sse(chunk({ content: "hi" })), {
      status: 200,
      headers: { "content-type": "text/event-stream", "content-length": "10" },
    }),
  )(null, {})
  assert.equal(res.headers.get("content-length"), null)
})

// ---- the 2026 "Please pass a valid API key" wording and array bodies -------

// The body Gemini's OpenAI-compatible endpoint now answers a refused key
// with (observed live, after the 2026 update): an array of error objects.
const NEW_BODY = JSON.stringify([{ error: { code: 400, message: "Please pass a valid API key", status: "INVALID_ARGUMENT" } }])

test("isKeyErrorBody: 'Please pass a valid API key' in an array body is a key error", () => {
  assert.equal(isKeyErrorBody(NEW_BODY), true)
})

test("isKeyErrorBody: a bare array of error objects is read element by element", () => {
  assert.equal(
    isKeyErrorBody(JSON.stringify([{ message: "nothing here" }, { error: { message: "API key expired. Please renew the API key." } }])),
    true,
  )
  assert.equal(isKeyErrorBody(JSON.stringify([{ message: "model not found" }])), false)
})

test("isKeyErrorBody: 'pass a valid API key' in the wrapped object shape too", () => {
  assert.equal(isKeyErrorBody(JSON.stringify({ error: { message: "Please pass a valid API key", status: "INVALID_ARGUMENT" } })), true)
})

test("guardFetch: the new body's 400 becomes 401, the array body untouched", async () => {
  const res = await guardFetch(fake(400, NEW_BODY))(null, {})
  assert.equal(res.status, 401)
  assert.equal(await res.text(), NEW_BODY)
})
