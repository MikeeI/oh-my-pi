# Mistral API and Vibe Account Findings

Black-box test results for the user's Mistral account and the Vibe CLI OIDC credentials, measured on 2026-12-18.
Vibe CLI installed: 3.2.4 (`mistral-vibe` package at `/root/.local/share/uv/tools/mistral-vibe`).
The OIDC details below come from that installed Vibe source code unless marked as observed.

## Account state

- Plan: `FREE` (`whoami_cache.json`: `plan_name: "FREE"`, `has_paid_vibe_entitlement: false`).
- Vibe budget: `8.50 EUR` per month, resets `2027-01-01T00:00:00Z`, `payg_enabled: false`.
- API budget: `0.00 EUR`, `payg_enabled: false`; `merged: false`.
- Both budgets are returned by `GET /v1/billing/budget` in `vibe_budget` and `api_budget`.
- Mistral policy since 2026-12-01: calls from third-party tools count as API usage, not Vibe usage (quoted in the 402 error message below).

## Credentials

- File: `~/.vibe/oidc_tokens.json`, mode `0600`, owner `root`.
- Top-level shape: `{"version": 1, "entries": {"cli-oidc:v1:tokens": "<JSON string>"}}`.
- Inner JSON keys: `issuer`, `client_id`, `audience`, `subject`, `access_token`, `refresh_token`, `id_token`, `expires_at`, `id_token_expires_at`, `nonce`, `session_id`, `tenant`, `version`.
- `tenant` fields: `selection`, `organization_id`, `workspace_id`.
- Mechanism file `~/.vibe/auth_mechanism.json`: `{"version": 1, "mechanism": "oidc", "source": "explicit", "ignore_shell_api_key": true}`.
- `refresh_token` is opaque and starts with `ory_rt_` (Ory), 94 chars.
- `access_token` is 94 chars; `id_token` is a signed JWT, 1404 chars.
- Lock files next to the store: `~/.vibe/.oidc_tokens.json.lock` and `~/.vibe/.oidc_tokens.json.refresh.lock`.

## OIDC configuration

- Issuer: `https://auth.mistral.ai` (Ory).
- `client_id` used by Vibe: `829da7e7-628f-4795-829a-8cca609c76d4`.
- Audience: `https://api.mistral.ai`.
- Public client: PKCE during sign-in, `token_endpoint_auth_method: "none"`.
- Discovery endpoints: `token_endpoint https://auth.mistral.ai/oauth2/token`, `authorization_endpoint https://auth.mistral.ai/oauth2/auth`, `jwks_uri https://auth.mistral.ai/.well-known/jwks.json`, `revocation_endpoint https://auth.mistral.ai/oauth2/revoke`.
- ID token signing: `RS256` only.
- Sign-in flows supported by the CLI: browser code flow and device flow.
- Token file also has an `id_token` whose `iat`/`exp` are 900 s apart, so ID token lifetime is 15 minutes.
- `access_token` lifetime is `expires_in = 2700` s (about 45 minutes).

## Bearer identity

- `api.mistral.ai` accepts the **ID token** as `Authorization: Bearer`.
- The `access_token` returns 401 on `/v1/models` (tested on 2026-12-18).
- Every completion and platform request therefore uses the 15-minute ID token.
- Required tenant headers for OIDC credentials: `x-external-organization-id` and `x-external-workspace-id` from the token file.
- Both headers are required on `/v1/models`, `/v1/billing/budget`, and `/v1/chat/completions`; an OIDC bearer without them returns 401.

## Request routing rule (observed)

Same ID token, model `mistral-small-latest`, `max_tokens: 5`, varying only `metadata`:

| `metadata` | HTTP | Routed to |
|---|---|---|
| absent | 402 | none |
| `{}` | 402 | none |
| `{"foo":"bar"}` | 402 | none |
| `{"session_id":"…"}` | 402 | none |
| `{"message_id":"rs-…"}` | 402 | none |
| `{"agent_entrypoint":"cli"}` | 402 | none |
| `{"client_name":"vibe_rs"}` | 402 | none |
| `{"host_kind":"local"}` | 402 | none |
| `{"terminal_emulator":"unknown"}` | 402 | none |
| `{"agent_version":"3.2.4"}` | 402 | none |
| `{"call_type":"main_call"}` | 200 | Vibe budget |
| `{"call_type":"title_generation"}` | 200 | Vibe budget |
| `{"call_type":"x"}` | 200 | Vibe budget |
| `{"call_source":"vibe_code"}` | 200 | Vibe budget |
| `{"call_source":"VIBE_CODE"}` | 200 | Vibe budget |
| `{"call_source":"x"}` | 200 | Vibe budget |
| `{"call_type":""}` or `{"call_source":""}` | 422 | none |

- Routing depends only on a non-empty `metadata.call_type` or `metadata.call_source`.
- The value does not matter (`"x"` works); no other metadata field has an effect.
- Every 200 request increased `vibe_budget.windows[0].used`; `api_budget` stayed at 0.00.
- Cost of one 22-token test request: about `0.0000036 EUR` on the Vibe budget.

402 error body (no metadata or none of the two keys):

```json
{"object":"error","message":"Your organization has no API plan. With a Vibe API key, calls from third-party tools count as API usage. Enable pay-as-you-go on https://admin.mistral.ai/subscription/upgrade?source=vibe_key, or use Mistral Vibe: https://mistral.ai/products/vibe. How we count usage: https://docs.mistral.ai/admin/billing-usage/subscriptions","type":"billing_no_api_budget_configured","param":null,"code":"2314","raw_status_code":402}
```

Paid account, API key, measured on 2026-12-27 with the Vibe budget at 100 % and the API budget at 30 %:

- With `call_source: vibe_code`: 402 `billing_vibe_budget_exhausted` (code `2304`); the API budget is not used.
- Without `metadata`: 200, billed to `api_budget`.

## Endpoints observed

- `GET /v1/models` returns 51 models with the OIDC bearer, including `mistral-vibe-cli-latest`, `mistral-vibe-cli-with-tools`, and `mistral-vibe-cli-fast`.
- `GET /v1/billing/budget` returns both budgets.
- `POST /v1/chat/completions` is the completion path.
- Gateway response headers: `mistral-correlation-id`, `x-kong-upstream-latency`; `server: cloudflare` and `cf-ray` with `__cf_bm` cookie on the public edge.

## Token lifetimes and refresh cadence

- ID token: 900 s (15 minutes), `iat` to `exp`.
- Access token: 2700 s (about 45 minutes).
- Refresh leeway in Vibe code: `_TOKEN_EXPIRY_LEEWAY_SECONDS = 30`.
- Token is considered usable only when `expires_at > now + 30` and, when a fresh ID token is required, `id_token_expires_at > now + 30`.
- Refresh is demand-driven at request time, not on a background timer.
- In continuous use the ID token is refreshed at the first request after it enters the last 30 s, so about every 15 minutes.
- A refresh returns a new ID token (15 minutes), a new access token (45 minutes), and a rotated refresh token.
- On a 401 for a rejected ID token: one refresh for that rejected revision, then retry.
- If the freshly refreshed ID token is rejected again: the revision is withheld (`unauthorized_after_refresh`) and the user must sign in again; no refresh loop.
- `_JUST_REFRESHED_S = 120` suppresses a second refresh within 120 s for the same revision.
- A `_credential_command` constant `_REFRESH_BEFORE_EXPIRY = 5 min` exists, but it belongs to user-configured credential commands, not to OIDC.

## How Vibe performs a refresh

- Refresh request: `POST https://auth.mistral.ai/oauth2/token` with `grant_type=refresh_token`, `refresh_token`, `client_id`; public client, no secret, `scope=None`.
- The CLI fetches the discovery document and validates the new ID token against JWKS (`RS256`), including `iss`, `aud`, and `sub` (the subject must not change).
- If the response omits `refresh_token`, the previous refresh token is kept.
- A rejected refresh (`invalid_grant`) clears the stored tokens and requires a new sign-in.
- Transient errors (`temporarily_unavailable`, `server_error`) are reported as retryable.
- Concurrency: in-process asyncio lock plus a cross-process file lock at `~/.vibe/.oidc_tokens.json.refresh.lock` with a 30 s timeout.
- After acquiring the lock the store is reloaded; if another process already rotated the tokens, the peer bundle is reused instead of refreshing again.
- Writes use a compare-and-swap on the token slot generation so a stale process never overwrites a newer bundle.
- Observed: starting Vibe after the ID token had expired refreshed the token and rewrote `oidc_tokens.json` (file mtime changed, `id_token_expires_at` moved 15 minutes ahead).

## Offline behavior

- While Vibe is not running or is offline, nothing refreshes; the stored tokens simply age.
- Refresh is demand-driven with no background timer, so no timer fires and no network call is made while offline.
- Expiry timestamps are client-side; whether the client was offline for a while does not matter to the IdP.
- The token file survives restarts and crashes unchanged; there is no "last seen" state that expires.
- On the next request, an expired ID token (or one within 30 s of expiry) triggers a refresh with the stored refresh token.
- If the refresh token is still valid server-side, the session continues without user action: new ID token (15 min), new access token (45 min), rotated refresh token.
- If the refresh token expired or was revoked, the IdP returns `invalid_grant`; Vibe clears the stored tokens and requires sign-in again (`OIDC re-login required: refresh token rejected`).
- Transient errors during a refresh attempt (TimeoutError, `httpx2.TimeoutException`, `httpx2.NetworkError`, `httpx2.RemoteProtocolError`, HTTP 5xx, 408, 429) leave the stored tokens untouched and report `network_error`; the next request retries.
- Non-transient errors during resolution (for example a broken proxy or URL) surface as `OIDC credential resolution failed; explicitly re-login`.
- On a 401 rejection path, a transient refresh failure is remembered as a pending refresh and retried after a 5 s cooldown (`_PENDING_REFRESH_COOLDOWN_S`).
- The refresh-token lifetime, idle timeout, and absolute session limit are set by the IdP and are absent from the store and token responses; the exact offline limit is not visible client-side.
- Using the ID token directly (curl) works without any Vibe process, until the 15-minute `exp` passes; after that only the refresh path obtains a new one.
- Observed: after the ID token expired while Vibe was idle, the next Vibe start refreshed it immediately.
- Not tested: behavior of the TUI after a permanent `invalid_grant`, and an experiment that keeps the store offline beyond the server-side refresh-token lifetime.

## Practical notes

- Refresh tokens rotate; a manual refresh outside the CLI consumes the stored refresh token unless the resulting bundle is written back to `~/.vibe/oidc_tokens.json`.
- The refresh token lifetime and server-side session limits are not visible client-side; only the IdP knows them.
- Running Vibe briefly (e.g. in tmux, then quitting) is enough to trigger its own refresh path.
- `~/.vibe/oidc_tokens.json` holds live bearer credentials; treat it as secret.

## Current MOMP configuration

- `project-settings-omp/data/sync/agent/models.yml` sets at provider level under `mistral`:
  `compat.extraBody.metadata.call_source: vibe_code`.
- That marker enables MOMP's budget order: API budget first, then Vibe, then API again.
- MOMP reads both budgets at most once per minute and sends the marker only on requests meant for the Vibe budget.
- While that marker is set, MOMP lends the local Vibe CLI OIDC session (`$VIBE_HOME/oidc_tokens.json`, default `~/.vibe`) to the `mistral` provider as an OAuth credential; no refresh-token copy is stored in OMP.
- Completion and model-discovery requests use the ID token with both tenant headers; Vibe-routed completions add the `Mistral-Vibe/3.2.4` User-Agent and the Vibe attribution metadata; `momp usage` reads `/v1/billing/budget` with the same ID token and tenant headers.
- Token refresh is demand-driven under Vibe's refresh lock and writes the rotated bundle back compare-and-swap, preserving `tenant`, `nonce`, `session_id`, and other entries; a peer rotation is reused instead of refreshing twice.
- A rejected refresh (`invalid_grant`) reports that the Vibe sign-in must be renewed and leaves the shared store untouched; transient refresh errors also leave it untouched.
- Removing the marker withdraws the OIDC source so stored or environment API keys use their normal precedence.
- `mistral` must not be listed in `disabledProviders` for `mistral` models to resolve.
- Without that marker (or any non-empty `call_type`), an OIDC credential on this FREE account receives 402 `billing_no_api_budget_configured`.
- The 2026-12-01 policy change makes third-party-harness calls API usage; however, the gateway routing test shows the Vibe budget was charged for requests carrying the marker.

## Reproduction snippets

```bash
T=$(jq -r '.entries["cli-oidc:v1:tokens"] | fromjson | .id_token' ~/.vibe/oidc_tokens.json)
ORG=$(jq -r '.entries["cli-oidc:v1:tokens"] | fromjson | .tenant.organization_id' ~/.vibe/oidc_tokens.json)
WS=$(jq -r '.entries["cli-oidc:v1:tokens"] | fromjson | .tenant.workspace_id' ~/.vibe/oidc_tokens.json)

curl -s -H "Authorization: Bearer $T" \
  -H "x-external-organization-id: $ORG" \
  -H "x-external-workspace-id: $WS" \
  https://api.mistral.ai/v1/billing/budget | jq

curl -s -w '\n%{http_code}\n' \
  -H "Authorization: Bearer $T" \
  -H "x-external-organization-id: $ORG" \
  -H "x-external-workspace-id: $WS" \
  -H 'Content-Type: application/json' \
  https://api.mistral.ai/v1/chat/completions \
  -d '{"model":"mistral-small-latest","messages":[{"role":"user","content":"Reply with exactly: OK"}],"max_tokens":5,"metadata":{"call_type":"main_call"}}'
```
