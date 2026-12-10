# 06: Security

Status: normative.

## 1. Threat model

GPP/1 assumes:

- The network between miner and pool is untrusted; TLS provides confidentiality
  and integrity.
- The miner is **authenticated but untrusted**. It may be buggy, modified,
  flooded, or adversarial.
- Rig tokens can be stolen from a compromised host, a screenshot, shell
  history, or a debug log.
- Task artifacts and ANN are untrusted content produced upstream and relayed by
  the pool.
- The provider is privileged infrastructure. Its credentials and hostnames must
  never reach a miner.
- The pool's logs, metrics, and traces are accessible to operators and possibly
  to third-party observability; they must be safe to retain.

Out of scope: physical attacks, a compromised pool host, Qubic L1 consensus
security, and browser session security (owned by the web application).

## 2. Credentials and tokens

### 2.1 Rig token lifecycle

- The secret is a **rig token** created in the dashboard by a signed-in user
  and installed in one miner. Its shape is `gpr_<43 base64url characters>`
  (32 random bytes); the pool stores only its SHA-256 hash and a display
  prefix. The plaintext is shown once at creation or rotation.
- The TUI miner stores it in a `0600` credential file (or an equivalent
  operator-managed secret store). It MUST NOT write it to a config file,
  environment dump, crash report, telemetry event, terminal output, or shell
  history.
- The token is transmitted only in `hello.payload.auth.rigToken`, inside the
  TLS session. It MUST NOT appear in the URL, query string, HTTP headers,
  subprotocol, cookies, job fields, artifact URLs, or error details.
- The pool validates the token against the rig table on every new session
  (SHA-256 lookup plus constant-time comparison) and updates `last_seen_at`.
  An unknown, malformed, or revoked token is `AUTH_INVALID`; a valid token
  whose owner lacks pool access is `AUTH_FORBIDDEN`. Validation happens before
  `welcome` only.
- Rig tokens do not expire on their own, and there is no in-session credential
  expiry. `AUTH_EXPIRED` and `SESSION_EXPIRED` describe a pool session
  lifetime or idle policy, not a credential TTL. There is no in-band refresh
  message.
- Rotation happens in the dashboard: issue a new token, replace the local
  value, and reconnect. Revocation takes effect on the next handshake; to
  terminate the live session of a revoked rig, the pool closes it explicitly
  (`AUTH_INVALID`, `SESSION_REPLACED`, or a drain close).

### 2.2 Account model

- The dashboard uses better-auth username + password for people. The miner has
  no login, session cookie, or username/password fallback on the mining path.
- Username-only sign-up may use the synthetic email
  `<username>@id.glyph-pool.invalid`. This is an account implementation detail;
  it is never sent over GPP/1.
- Turnstile/captcha and edge rate limits protect the web sign-in forms. They do
  not replace WebSocket authentication: every WS connection presents a rig
  token.
- Admin roles grant no additional GPP/1 capabilities in v1. Admin sessions are
  browser cookie sessions and never reach GPP/1.
- One active GPP/1 session per user. A new authenticated connection replaces
  the old one (`SESSION_REPLACED`, close `4007`); this prevents token sharing
  from silently duplicating accounting and makes session ownership explicit.

### 2.3 Logging and memory

- Never log the `Authorization` header, `hello.payload.auth.rigToken`, cookies,
  query strings containing tokens, or full WebSocket upgrade requests.
- Redact `rigToken`, `token`, `authorization`, `cookie`, `provider_key`, and
  `password` keys in structured logs.
- Do not dump raw frames. If frame capture is required for debugging, it must
  be explicit, time-bounded, access-controlled, and disabled by default.
- Miners should avoid keeping the token in long-lived strings where the
  language makes zeroization practical; this is defense in depth, not a
  substitute for host security.

## 3. Replay protection

| Vector | Protection |
| --- | --- |
| Replayed `share` after reconnect | `shareId` is a client-generated UUIDv7 and MUST be stable across retransmissions; the pool returns the stored verdict and never re-scores. |
| Replayed work under a new `shareId` | `(jobId, sha256(solution))` uniqueness; second claim is `SHARE_DUPLICATE`, no credit. |
| Replayed `hello` / resume token | Resume token is single-use, bound to user + client identity + session, random ≥ 128 bits, valid ≤ 5 minutes after disconnect; reuse is `RESUME_UNKNOWN`. |
| Replayed envelope `id` | Not a security boundary. `id` is for tracing only; no dedup or authorization depends on it. |
| Replayed job/solution across epochs | Job includes epoch, anchor digest, identity public key (`seed`), and ULID identity; shares bind to those values. |
| Clock manipulation | Business validity uses the pool receipt clock; `ts` is informational. Clock skew is reported but never trusted for deadline extension beyond the fixed grace window. |
| Token replay from another host | TLS + rig revocation + single active session per user. This is detection and blast-radius reduction, not prevention of a stolen valid token. |

`shareId` is not a capability. Knowing another miner's `shareId` does not let
you claim its credit: the pool binds shares to the authenticated session and
job, and rejects idempotency-key reuse with different content.

## 4. ANN validation

ANN is opaque provider data, and the pool is the only party that can validate it
against the provider's parent.

- The pool MUST compare the job's `parent.ann` bytes, length, tick, index, and
  score with provider parent data before issuing the job. A mismatch means the
  job is not issued.
- ANN is exactly 34,816 bytes in v1: 6,144 bytes of packed data
  (`1024 × 3 × 2`), 1,024 start trits, and 27,648 LUT trits (`1024 × 27`).
  A different length is a provider/projection bug; implementations MUST NOT
  pad, truncate, resize, or "repair" it. Conformance fixtures declare
  `metadata.annBytes: 34816` and carry the full vector. A truncated fixture
  would be a separately declared non-production vector.
- Miners MUST treat ANN as opaque bytes. They MUST NOT parse, decompress,
  deserialize, hash, display, resize, or repack it. Passing it to the local
  scorer as bytes is the only permitted use. The pool and miners MUST NOT
  convert the ANN layout in TypeScript or any other runtime.
- ANN MUST NOT be logged, attached to error `details`, used as a metric label,
  or included in crash reports. A hash of ANN, if needed for dedup, is computed
  server-side and is not exposed in v1.
- The pool MUST NOT accept a miner-supplied ANN. There is no message field for
  it; a job always carries the pool's validated bytes.
- A malformed or wrong-length ANN in a provider response causes the pool to
  withhold the job and surface `PROVIDER_DEGRADED`, not to truncate or repair
  the data.

## 5. Share and solution validation

- The pool validates the share payload before touching the scorer: UUIDv7
  shape, ULID shape, nonce-hint range, solution length (exactly 32 bytes for
  bpp9000), and message size.
- The scorer receives only validated bytes and a bounded job context. It must
  enforce its own time and memory limits; a share cannot be allowed to pin a
  worker indefinitely.
- Solutions are never executed as code, never interpreted as a path, and never
  interpolated into queries or shell commands.
- The pool MUST NOT trust a miner-computed score. `share` has no score field;
  the pool computes it.
- A solution that crashes the scorer is `SHARE_INVALID` for that share and an
  internal incident; it must not affect other sessions.

## 6. Task artifact validation

Task artifacts are fetched by the miner, out of band.

- Scheme MUST be `https`. Reject `http`, `file`, `ftp`, `data`, and custom
  schemes.
- The URL MUST NOT contain `user:pass@` credentials or a rig token in the
  query. A short-lived signed URL MAY be used only if unavoidable; its lifetime
  must not exceed the job deadline, and it must not grant write access.
- The pool SHOULD pin artifact URLs to its own R2/CDN hosts and reject provider
  URLs that resolve to private address space. When the **pool** fetches an
  artifact for validation, it MUST block loopback, link-local, and private
  ranges (SSRF protection) and must not follow redirects to them.
- Redirects: at most 3, HTTPS only, no cross-scheme downgrade.
- Connect and read timeouts: bounded (for example 10 s connect, 60 s total).
- Size: enforce `sizeBytes` while streaming; abort before buffering beyond a
  configured cap.
- Integrity: SHA-256 must equal `artifactSha256` and the received length must
  equal `sizeBytes`. Verify before parsing or scoring.
- Parsing: treat the artifact as hostile input. If it is an archive, defend
  against path traversal, symlinks, zip bombs, and excessive entry counts; do
  not extract outside a dedicated directory.
- Caching: key by `artifactSha256`, not URL; an artifact with a different hash
  is a different object.
- Execution: artifacts are data. No artifact may be executed, sourced, or
  loaded as a plugin.
- A miner MUST NOT submit shares derived from an artifact it could not verify.
  Failing closed is required; the pool would reject the score anyway.

## 7. Message parsing and resource limits

- Enforce the absolute 262144-byte frame cap while streaming a fragmented
  message; never concatenate unbounded fragments.
- Reject text frames (`1003`), binary frames that do not decode to exactly one
  map, trailing bytes, duplicate map keys, float values, extension types, and
  invalid UTF-8.
- Enforce MessagePack depth ≤ 8, ≤ 64 map entries, ≤ 4096 array entries, and
  the per-type size table in [`01-transport.md`](01-transport.md) §4.
- Reject non-minimal or oversized numeric widths only when they would overflow
  the declared type; otherwise accept valid MessagePack widths.
- Do not allocate based on a length prefix before checking it against the
  remaining frame and the per-type cap.
- Validate envelope fields before payload fields. Validate auth before version
  warnings, and version before capability use.
- A parser error is fatal (`PROTOCOL_VIOLATION`, `4004`) or for a payload,
  `INVALID_PAYLOAD`. Do not echo raw attacker bytes in the error message.

## 8. Rate limits and admission control

Defaults below are operator-configurable; a pool MAY be stricter. They are
per-session unless stated otherwise.

| Surface | Default limit | Excess behavior |
| --- | --- | --- |
| TCP/WS handshakes per IP | 10 per minute | Edge 429 / WS close `4011`. |
| Failed auth attempts per IP/account | 5 per minute, exponential lockout | `AUTH_INVALID` then edge block. |
| `hello` | 1 per connection | `PROTOCOL_VIOLATION`, close `4004`. |
| `share` | 120 per minute per session | `RATE_LIMITED`; persistent abuse closes `4005`. |
| In-flight shares | 8 (`maxInflightShares`) | `BACKPRESSURE`. |
| `hashrate` | 1 per second | `RATE_LIMITED` (message error). |
| application `ping` | 1 per second | `RATE_LIMITED`. |
| `UNKNOWN_TYPE` | 10 per minute | After cap, close `4004`. |
| Malformed frames | 3 per connection | Close `4004`. |
| Concurrent sessions per account | 1 | Older closed `4007`. |
| Verdict replay on resume | ≤ 1000 messages from the 5-minute window | Excess deferred or omitted oldest-first; never unbounded. |

Rate-limit accounting must not be bypassable by changing `shareId`, opening
more connections, or alternating between `ping` and `healthz`-style probes.
Edge rate limits are a second layer, not the only one.

## 9. Backpressure and denial of service

- Bounded queues everywhere: per-session outbound queue, verdict replay queue,
  scorer queue, provider submission queue.
- When a miner's socket is slow, the pool drops advisory traffic (`stats`,
  `hashrate` aggregation) before dropping verdicts. It MUST NOT drop a
  `verdict` silently; if the queue is full, it closes the session with
  `SERVER_OVERLOADED`/`4011` so the miner can resume and replay.
- The pool MUST NOT let one session's malformed input block the event loop of
  others. Decode in bounded chunks and enforce timeouts.
- Error responses are rate-limited; a malformed-message flood must not create
  an amplification loop of error envelopes.
- Resume replay is capped per session and served from a bounded store. A
  resume token that would replay an unbounded backlog is rejected as
  `RESUME_UNKNOWN`.
- Dedup tables have retention bounds (epoch + grace + margin) and are pruned;
  they must not grow without limit across epochs.
- The pool MUST limit the number of concurrent provider submissions per
  session and globally, so a share flood cannot exhaust provider quota.

## 10. Isolation of provider and scorer

- Provider credentials are server-side only. They MUST NOT be logged, returned
  in errors, embedded in artifact URLs, or included in a job.
- The provider's base URL is configured via `PROVIDER_BASE_URL`. The provider
  hostname and vendor name MUST NOT appear in miner-facing messages, errors,
  logs intended for miners, or this specification's protocol surface.
- Provider responses are untrusted input: bound sizes, timeouts, and schema
  validation apply. A malformed provider response means "degraded", never
  "trust it".
- Error messages exposed to miners are generic: "mining provider unavailable",
  not the provider's raw error body.
- Scorer and provider are separate trust domains; a scorer failure must not
  trigger provider retries with fabricated data, and a provider outage must not
  bypass scoring.

## 11. Wallet and key material

- GPP/1 has no wallet fields. Miners MUST NOT send private keys, seeds, wallet
  passwords, or keystore files. The pool MUST NOT store or log unknown fields
  that look like key material, and MAY reject the message with
  `INVALID_PAYLOAD`.
- The pool never asks for a wallet secret. Payout configuration belongs to the
  account/web layer, not the mining protocol.
- If a miner detects that operator configuration would place a wallet secret in
  a `hello`, it MUST refuse to connect.

## 12. Logging redaction rules

Forbidden in any log, trace, metric label, or error detail:

- `auth.rigToken`, `hello.payload.auth`, `Authorization`, `Cookie`, resume
  tokens;
- ANN bytes and solution bytes;
- raw WebSocket frames;
- provider API keys, provider hostnames, provider error bodies;
- artifact URLs containing signatures or credentials;
- passwords and wallet secrets.

Allowed: envelope `id`, `type`, `shareId`, `jobId` (ULIDs/UUIDs), `code`,
`retryAfterMs`, aggregate score, hashrate, session ID, coarse IP (hashed or
truncated for abuse handling). Log retention must be defined by the operator;
security logs and debug logs have different retention.

## 13. Incident response hooks

The protocol supports these operator actions without a version change:

- revoke all rig tokens for an account (rig service) and all browser sessions
  (auth layer);
- invalidate resume tokens (session store);
- close sessions with `AUTH_EXPIRED`, `AUTH_INVALID`, `SESSION_REPLACED`, or
  `SERVER_DRAINING`;
- pause jobs during provider investigation (`job_cancel` with `draining`);
- rotate provider credentials without touching miner sessions;
- drain the pool for deployment (`4009` + reconnect hint).

A miner must treat all of these as normal, typed outcomes rather than crashes.

## 14. Miner hardening checklist

- [ ] Store the rig token only in a `0600` file or an equivalent protected
      secret store; never print it.
- [ ] Verify TLS certificates; do not disable verification for convenience.
- [ ] Enforce the frame-size and MessagePack profile limits.
- [ ] Keep `shareId` stable across retries; never regenerate it to bypass a
      rejection.
- [ ] Verify `artifactSha256` and `sizeBytes`; sandbox artifact parsing.
- [ ] Do not parse or log ANN.
- [ ] Stop at `deadline`, `job_cancel`, epoch close, and provider outage.
- [ ] Apply backoff and honor `retryAfterMs`.
- [ ] Deduplicate verdicts by `shareId` + stage + `final`.
- [ ] Never send wallet secrets or unrelated credentials.
