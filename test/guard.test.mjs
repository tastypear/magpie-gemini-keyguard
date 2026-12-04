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
