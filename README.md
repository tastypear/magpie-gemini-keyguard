# magpie-gemini-keyguard

magpie / OpenCode provider plugin for **Gemini AI Studio API keys**, with one
job: when Gemini rejects a *key*, hand magpie a failure it can fail over on.

## The problem

magpie never retries a generic `400` (`docs/reference.md`: "Any other 400 is
never asked again"). Gemini answers a dead key with exactly that:

```
HTTP 400  INVALID_ARGUMENT  reason: API_KEY_INVALID  "API key expired."
```

So a retired key in a routing group or a key pool sticks: magpie surfaces the
400 to the agent and never asks the next account or the group's next member.

## What this plugin does

A provider plugin's `loader` returns its own `fetch`, so this plugin sees every
response before magpie does. It re-emits **only key-level 400s** as `401`:

| Gemini answers | plugin returns | magpie then |
|---|---|---|
| `400` key invalid / expired / not found | **`401`** | marks that account refused and moves on at once — next key, next group member |
| `400` anything else (shape, modality, safety) | `400` as-is | unchanged (never asked again, same as before) |
| any other status | as-is | unchanged |

The body is passed through untouched, so the agent still shows Gemini's own
message.

Set `status=429` instead if you prefer the key to rest for a while rather than
be marked until it is signed in again:

```sh
magpie plugin options gemini-keyguard '{"status": 429}'
```

## Install

```sh
magpie plugin add D:/program/magpie-gemini-keyguard
# or, once this repo is on GitHub:
magpie plugin add github:tastypear/magpie-gemini-keyguard
```

Then add one **account per API key** (the plugin's “Gemini API key (AI Studio)”
sign-in): `magpie plugin login gemini-keyguard`, or *Add account* in the app.
Every key becomes its own account, so a dead one is skipped and the next one
answers.

Network: the plugin's fetch is the plugin host's `globalThis.fetch`, so it
follows the host's `HTTPS_PROXY` / `HTTP_PROXY` environment (and magpie's MITM
CA). Set a provider proxy if you need one for the app too:

```sh
magpie provider set gemini-keyguard proxy=socks5://127.0.0.1:4220
```

## Models

Static list (present before sign-in): `gemini-3.5-flash-lite`,
`gemini-3.5-flash`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`,
`gemini-2.5-pro`, `gemini-flash-latest`, `gemini-flash-lite-latest`.
Override or extend them in the provider block of `providers.json`.

## Verify

```sh
node --test test/
```

End to end: a routing group whose first member is this provider with one expired
key and one good key, followed by another provider as the last member. The log
shows `on gemini-keyguard failed: 401`, then the next candidate answers — the
group no longer surfaces the 400.

## Limits

- Only `400` is reclassified. A revoked key that Gemini answers with `403` already
  fails over natively.
- Accounts marked by a 401 stay marked until you sign the key in again (add the
  same key as a new account after renewing it). `status: 429` avoids the mark at
  the cost of periodic re-probing.
- Depends on the plugin contract as documented in magpie's
  `docs/subsystems/provider-plugins.md`; the `fetch` in `loader` is the hook that
  makes the reclassification possible. There is no gateway-module alternative:
  middleware never sees a provider's non-2xx response.

## License

MIT © tastypear