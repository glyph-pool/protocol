# Implementing GPP/1

Guidance for pool and miner engineers. This file is informative; the normative
rules are in [`spec/`](spec/) and [`schemas/`](schemas/).

## 1. Read this first

1. [`spec/00-overview.md`](spec/00-overview.md) — actors, trust boundaries, what
   the pool owns vs what the provider owns.
2. [`spec/01-transport.md`](spec/01-transport.md) — frames, MessagePack profile,
   limits, heartbeat, close codes.
3. [`spec/02-handshake.md`](spec/02-handshake.md) — auth, version, capabilities,
   resume.
4. [`spec/03-messages.md`](spec/03-messages.md) and the schemas — fields.
5. [`spec/04-jobs-shares.md`](spec/04-jobs-shares.md) — the part that must be
   exactly right: jobs, dedup, verdicts, credit.
6. [`spec/05-errors.md`](spec/05-errors.md) — branch on codes, not messages.

## 2. There is no shared package

GPP/1 ships **no npm package, no `package.json`, and no generated library**.
Do not add a dependency on this repository. Consumers:

- **Vendor the schemas.** Copy `schemas/*.schema.json` into the consumer at a
  pinned path such as `vendor/gpp/1.0.0-draft.1/schemas/`, or download them from
  the protocol repository tag in CI. Record the source revision and verify the
  SHA-256 of each file.
- **Vendor the fixtures.** Copy `fixtures/` into the consumer's test data, or
  fetch them by tag. Fixtures are static JSON; they do not need a runtime.
- **Generate types locally if useful.** Any JSON Schema → TypeScript, Rust, C++,
  or Go generator may be used at build time. The generated code belongs to the
  consumer repository; the protocol repository never publishes it.
- **Pin the spec release.** Declare `1.0.0-draft.1` (or later) in the consumer's
  README and CI matrix. A floating "latest" is not a version.

Vendoring is deliberate: a wire protocol is a contract, not a dependency graph.
A miner should not break because a transitive package bumped a decoder.

## 3. Endpoints and configuration

| Setting | Value | Notes |
| --- | --- | --- |
| Pool WS base | `GLYPH_POOL_WS_URL` = `wss://api.pool.glyphq.org` (no path) | Miner appends `/gpp/v1`. |
| Development | `ws://127.0.0.1:4000/gpp/v1` | Cleartext only on loopback. |
| Pool service port | `4000` | Internal; edge terminates TLS. |
| Provider base URL | `PROVIDER_BASE_URL` = `https://provider.example` | Pool-side only. Never sent to miners. |
| Glyph API | `GLYPH_API_URL` = `https://api.glyphq.org` | Read-only Qubic network data. Never for submission. |

No component may talk to a Qubic node. The pool uses the provider for identity,
assignments, anchors, task data, ANN, solution submission, verdicts, balances,
and telemetry. The Glyph API is for read-only status/tick/identity display.

Never write the provider's real hostname or vendor name into protocol files,
consumer docs, errors, or logs that miners can see. "The provider" is enough.

## 4. Miner implementer guidance

### 4.1 Session state machine

```
DISCONNECTED
  -> CONNECTING            (TLS + WSS /gpp/v1)
  -> HANDSHAKING           (send hello, wait welcome)
  -> READY                 (epoch/job may arrive)
  -> MINING                (current job, shares allowed)
  -> DRAINING              (job_cancel / epoch closing)
  -> BACKOFF               (reconnect with jitter, optionally resume)
```

- One `hello` per connection. To renegotiate, reconnect.
- Never submit a share before `welcome` and a `job`.
- Keep a single `currentJob`. On `job_cancel`, stop hashing immediately; on a
  new `job`, switch to it only after validating its immutable fields.
- Keep the last `resumeToken` in memory, not on disk.
- Treat `SESSION_REPLACED` as terminal for this process; do not fight another
  instance.

### 4.2 Auth and secrets

- Create the rig in the dashboard and copy its `gpr_...` token once.
- Store it in a `0600` credential file (the reference miner uses
  `~/.config/glyph-pool/credentials`) or an equivalent operator-managed secret
  store. Do not put it in a config file, environment dump, or log. A command
  line flag is a one-shot bootstrap; the miner persists it to the `0600` file.
- Send it only in `hello.payload.auth.rigToken`.
- On `AUTH_INVALID`/`AUTH_FORBIDDEN`, the token is unknown, revoked, or lacks
  pool access. Rotate the rig in the dashboard, replace the local value, and
  reconnect; do not retry the same token. `AUTH_EXPIRED` is a session policy,
  not a credential TTL.
- Username-only signup may use `<username>@id.glyph-pool.invalid`; the miner
  never needs to send or know the email.

### 4.3 MessagePack

- Use a decoder that supports `bin`, rejects extension types and floats, and
  enforces depth and size limits. In Bun, `@msgpack/msgpack` is a reasonable
  decoder; pin and audit it in the miner repository.
- Represent hashes and ANN as `Uint8Array`; never convert ANN to hex for
  transport, storage keys, or logs.
- `parent.ann` is exactly 34,816 bytes (6,144 packed + 1,024 start trits +
  27,648 LUT trits). Treat it as opaque: do not resize, pad, truncate, repack,
  or reconstruct the layout in TypeScript or any other runtime. Pass the bytes
  straight from the decoded envelope to the scorer.
- Encode scores, thresholds, nonce, and hashrates exactly as specified: decimal
  strings for large integers, binary for bytes. Do not use JS `number` for
  scores or nonces above `Number.MAX_SAFE_INTEGER`.
- Cap frames before decoding. A decoder that allocates from an attacker-declared
  length is a DoS vector.
- Canonical encoding is recommended for tests, not required on the wire.

### 4.4 Shares

- Generate `shareId` as a UUIDv7 at the moment a share is created. Keep it
  stable for every retransmission. Never regenerate it to get past a rejection.
- Persist or retain enough state to resend the exact same `(shareId, jobId,
  nonce, solution)` after a reconnect. If you cannot resend the exact solution,
  do not resend; wait for the verdict or let the deadline expire.
- `share.nonce` is only a uint64 search-index hint; `share.solution` is the
  full 32-byte Qubic nonce for bpp9000. Partition the hint range across
  GPUs/devices. Never reuse `(jobId, solution)` for a different share; distinct
  solutions may share a hint.
- Stop at `job.deadline`. Do not mine into the grace window; it is a transit
  tolerance, not extra time.
- Verify the artifact before scoring: HTTPS, `sizeBytes`, SHA-256. Never score
  from a partially downloaded or mismatched artifact. The verified
  `glyph-task-v1` artifact also supplies the epoch mining seed
  (`spectrumDigest`); initialize the scorer with it and with `job.seed` (the
  identity public key).
- Do not count a provisional verdict as credit. Show it as pending.
- An accepted verdict carries `shift`; display or rank with `verdict.shift`
  rather than re-deriving it. `credit.creditedShift` is the epoch sum for
  already-final credited shares and may be omitted while zero.
- Deduplicate verdicts by `(shareId, stage, final)`. A final verdict replaces a
  provisional one and is idempotent on replay.

### 4.5 Resume and reconnect

```
on close:
  if code in {4000,4001,4002,4003,4004,4007,4009?}: handle explicitly
  else: backoff(attempt) + jitter
  if resumeToken and gpp/resume-1:
     hello.resume = { token }
  else:
     fresh hello
```

- Honor `reconnectAfterMs` as a lower bound.
- On `RESUME_UNKNOWN`, reconnect immediately with a fresh `hello` (no resume).
- Resume replays verdicts at least once. Do not treat replay as double credit.
- `SESSION_REPLACED` is not retryable by the replaced connection.
- Reset the backoff attempt counter after a successful `welcome`.

### 4.6 Optional capabilities

- Request only capabilities you implement.
- Gate sending `hashrate` on `gpp/hashrate-1`; gate display of provisional
  verdicts on `gpp/two-stage-verdict-1`; gate `credit` and `stats` displays on
  their grants.
- If the pool grants fewer capabilities than requested, run in the reduced
  mode. Do not error out unless your product cannot function at baseline.
- Hashrate is advisory; never block share submission on a hashrate send.

### 4.7 Error handling

- Branch on `error.code`; `message` is not stable.
- `retryable: true` + `retryAfterMs` → wait, then retry the same operation
  (except `JOB_STALE`/`DEADLINE_PASSED`, where the operation is obsolete).
- `INVALID_PAYLOAD` on a share means the share was not recorded. Fix the payload
  before resending; an invalid share does not burn the `shareId`.
- `SCORER_UNAVAILABLE` means the pool did not record the share, either because
  the scorer is unavailable or because its result lacked the shift/parent
  inputs needed to prove acceptance; resend the same `shareId` after the delay.
- `BACKPRESSURE`/`RATE_LIMITED` means reduce concurrency. Do not spawn
  connections to compensate.
- Never convert an `error` into a verdict.

### 4.8 Logging

Log `type`, `id`, `shareId`, `jobId`, `error.code`, `retryAfterMs`, and close
codes. Redact rig tokens, cookies, ANN bytes, solution bytes, and signed
artifact URLs. Do not log raw frames in production.

### 4.9 Miner conformance checklist

- [ ] Decodes all fixture hex, validates payload schemas.
- [ ] Sends a valid `hello` and handles every auth/version failure.
- [ ] Respects frame sizes, binary-only frames, heartbeat, and close codes.
- [ ] Hashes only a current job; stops at deadline and cancel.
- [ ] Generates stable UUIDv7 share IDs and resends idempotently.
- [ ] Verifies artifacts and never parses/logs ANN.
- [ ] Deduplicates verdicts and never counts provisional credit.
- [ ] Backs off with jitter and honors `retryAfterMs`.
- [ ] Reports hashrate only when granted.
- [ ] Has no wallet secrets in the protocol path.

## 5. Pool implementer guidance

### 5.1 Session and auth

- Validate the rig token against the rig table before `welcome`: SHA-256 lookup
  and constant-time comparison. Unknown, malformed, or revoked is
  `AUTH_INVALID`; valid without pool access is `AUTH_FORBIDDEN`. Revocation
  takes effect on the next handshake, and there is no in-session credential
  expiry.
- Keep one active session per user; close the previous connection with
  `SESSION_REPLACED`.
- Issue a fresh resume token in every `welcome` when `gpp/resume-1` is granted.
  Tokens are opaque, random ≥ 128 bits, single-use, bound to user + client
  identity + session, and expire 5 minutes after disconnect.
- The pool MAY include optional `welcome.rigId` and `welcome.userId`
  identification fields. They are informational, never authorization, and a
  miner MUST accept a welcome both with and without them and ignore any
  unrecognized `welcome` field.
- Store sessions in Redis (fast lookup, TTL) and durable dedup/verdict state in
  PostgreSQL. Resume tokens must survive a pool restart at least to their TTL.
- Validate `hello` size and shape before auth; never log the rig token.

### 5.2 Job projection

- Build jobs only from provider-confirmed state: tenant/status, assignment,
  anchor tick/digest, parent `(tick,index,shift)` and ANN, task data, thresholds.
- Page the identity tree to the frontier before choosing a parent. Prefer a
  parent that can still advance the frame (`parent.shift < taskData.shiftLimit`)
  and rank by higher shift, then lower error. Use the virtual root only to
  bootstrap an empty tree or as an explicit exploration decision.
- Set `parent.shift` on every new job. Only a legacy virtual-root parent
  (`tick` 0, `index` 4294967295) may omit it, where it means 0; never infer 0
  for a non-root parent. Reject a parent whose shift exceeds the anchor shift
  limit or whose ANN is unavailable, the wrong length, or bound to a different
  tick/index/epoch.
- Never compute an anchor from a Qubic node; there is no node access.
- Use provider SSE with `Last-Event-ID` resume for context/phase/events. Use
  `ETag`/`If-None-Match` for context fetches and treat `304` as unchanged. Poll
  assignments every 30 seconds as a backstop. Deduplicate provider event IDs.
- Cancel and replace jobs when the epoch, anchor, assignment, parent, or
  thresholds change. Never mutate an issued job.
- Accept a share only when it clears the frame-0 floor
  (`shift > 0 || score <= thresholds.pool`), its shift is within the task limit,
  and a non-root child strictly beats its parent re-rated on the child's task
  data. If that parent rating is unavailable, return retryable
  `SCORER_UNAVAILABLE` and record nothing instead of using the recorded parent
  score.
- Convert provider values to protocol decimals and bytes exactly once, at the
  projection boundary. Do not leak provider field names into GPP/1.
- Publish artifacts to R2/CDN with immutable content-addressed keys. Never put
  provider credentials or long-lived signatures in `artifactUrl`.

### 5.3 Share intake

- Validate in the order of [`spec/05-errors.md`](spec/05-errors.md) §8. The
  order determines whether a share is recorded and whether a retry is safe.
- Durable dedup:
  - unique key `(userId, shareId)` → stored verdict/provisional/score/credit/state;
  - unique key `(jobId, sha256(solution))` → first claimant; the uint64 hint is
    not the work identity;
  - retention at least `deadline + grace + 10 min`, preferably epoch-wide.
- A duplicate `shareId` returns the stored verdict; a new `shareId` on the same
  `(jobId, solution)` gets `SHARE_DUPLICATE`. Never re-score a duplicate. The
  same uint64 hint with a different solution is normal work.
- Enforce `maxInflightShares`, share rate limits, and connection admission at
  the edge and in the pool.
- Do not accept a share you cannot persist. Do not emit a verdict you did not
  durably record.

### 5.4 Scorer

- Every accepted share is re-scored by the native `bpp9000` scorer. Do not trust
  miner-computed values; `share` carries none.
- Treat scorer unavailability as `SCORER_UNAVAILABLE`: do not record the share,
  do not emit a verdict, tell the miner to resend with the same `shareId`.
- The same rule applies when a scorer result omits the child `shift` or the
  parent rated on the child's task data: the share cannot be proven acceptable,
  so record nothing and return retryable `SCORER_UNAVAILABLE`. Do not emit
  `SHIFT_UNAVAILABLE`/`PARENT_RATING_UNAVAILABLE` as standalone wire errors and
  never accept from the recorded parent score.
- Bound scorer time and memory; a crash must degrade only the share path.
- Persist the pool score with the share record so provider disagreement is
  auditable.

### 5.5 Provider submission and verdicts

- Submit solutions through the provider API with an idempotency key derived
  deterministically from the immutable submit payload (epoch, identity, parent,
  anchor, claimed score, and the full 32-byte solution sent as the provider
  nonce). The key is not the GPP/1 `shareId`: it must remain stable even if the
  client ID or transport retry changes. The provider returns its own dedup
  reference, which the pool stores for receipt lookup. Retry transient provider
  failures server-side; do not ask the miner to resubmit a recorded share.
- Map provider outcomes exactly:
  accepted → `accepted` but still provisional until an on-chain commit (or an
  explicit epoch-close reconciliation) is observed; then credit. Duplicate
  submission → `rejected`/`SHARE_DUPLICATE`; bad/pre-epoch anchor →
  `ANCHOR_MISMATCH`; above the provider threshold → `rejected`/
  `SCORE_ABOVE_THRESHOLD`; expired/parent-gone/not-mining →
  `stale`/`PROVIDER_STALE`; any other rejection →
  `rejected`/`PROVIDER_REJECTED`.
- The provider verdict is authoritative for credit, but acceptance is not
  final by itself. Until the on-chain commit is confirmed, hold the share
  non-final with no credit; never credit solely from a provider acceptance.
- With `gpp/two-stage-verdict-1`, send the provisional pool verdict promptly and
  the provider verdict when final. Without it, send one final verdict per share.
- On provider outage, keep accepted shares pending. Never fabricate accepted,
  rejected, or credit.
- Use provider balances only server-side; do not expose on-chain balances as
  protocol credit.

### 5.6 Credit

- `credit` is a snapshot per epoch: `creditedScore` (final), `pendingScore`
  (held, or `"0"` when the pool has no estimate), `acceptedShares` (final), and
  optional `creditedShift` for final credited shares. Send only when
  `gpp/credit-1`.
- Credit only provider-final accepted shares after the on-chain commit or an
  explicit epoch-close reconciliation. Duplicate and provisional verdicts never
  add credit.
- Keep credit monotonic within an epoch for a given share.
- Do not present credit as Qubic, a token, or a payout promise.

### 5.7 Health, draining, and operations

- Track provider state (operational/degraded/unavailable) and project it as
  described in [`spec/05-errors.md`](spec/05-errors.md) §5.
- Consume provider metrics/attestations and rig alerts/errors server-side; do
  not invent miner-facing messages for them in v1.
- Graceful deploy: stop accepting connections, cancel jobs with `draining`,
  send `close` `4009` with `reconnectAfterMs`, flush verdicts, then close.
- Health endpoints: pool `/healthz` (liveness) and a readiness check that
  includes Postgres, Redis, scorer, and provider reachability. Do not serve
  `/gpp/v1` while unready.
- Rate-limit handshakes and failed auth at the edge; enforce the same limits
  in-process.

### 5.8 Pool conformance checklist

- [ ] Sends valid `welcome`, limits within ranges, version ≤ client's minor.
- [ ] Only issues provider-confirmed jobs; cancels on anchor/epoch changes.
- [ ] Enforces frame sizes and MessagePack profile; closes correctly.
- [ ] Durable `shareId` dedup and `(jobId, sha256(solution))` uniqueness.
- [ ] Re-scores with the scorer; no acceptance without a score, shift, and
      parent-on-task rating.
- [ ] Enforces the frame-0 floor, the task-data shift limit, and the
      parent-beaten rule; fails closed when an input is unavailable.
- [ ] Provider-final verdicts only; no fabricated credit during outages.
- [ ] Correct two-stage behavior when granted, single final otherwise.
- [ ] Resume replays the bounded recent-verdict window at least once.
- [ ] Backpressure and rate limits produce typed errors, not silent drops.
- [ ] Logs never contain rig tokens, ANN, solutions, or provider credentials.

## 6. Vendoring and schema workflow

```
consumer/
  vendor/gpp/1.0.0-draft.1/
    schemas/*.schema.json
    fixtures/*.json
    SOURCE          # protocol repo URL + commit SHA
    SHA256SUMS      # sha256 of every vendored file
```

- Download by tag/commit, never from a moving branch.
- Verify `fixtures/index.json` hashes when vendoring.
- Keep the vendored copy read-only in the consumer; regenerate types from it.
- When upgrading, diff the schemas, read `CHANGELOG.md`, and re-run the fixture
  suite before changing behavior.
- Do not patch vendored schemas. If a schema is wrong, fix the protocol repo or
  document a local deviation; do not silently fork the contract.

If you generate TypeScript types, exclude `additionalProperties: false` from
becoming a runtime validation that rejects future optional fields on the wire;
wire receivers ignore unknown fields per [`spec/07-versioning.md`](spec/07-versioning.md).
Use the schema for the release you negotiated.

## 7. Fixture-driven development

Minimum harness:

1. Load every `fixtures/*.json`.
2. Hex → MessagePack → JSON projection; compare structurally to `message`.
3. Validate envelope and payload against the named schema.
4. Encode back canonically and compare hex if you claim a canonical encoder.
5. Drive a local session with the fixture messages and assert the outcomes in
   [`spec/08-conformance.md`](spec/08-conformance.md) §3.

Useful one-off commands (do not add a package to the protocol repo):

```sh
jq empty schemas/*.json fixtures/*.json
jq '.messages[0].message' fixtures/handshake-hello.json > /tmp/gpp-hello.json
jq '.messages[0].message.payload' fixtures/handshake-hello.json > /tmp/gpp-hello-payload.json
bunx ajv-cli validate -s schemas/envelope.schema.json -d /tmp/gpp-hello.json
bunx ajv-cli validate -s schemas/hello.schema.json -d /tmp/gpp-hello-payload.json
```

The envelope schema validates the wrapper; the payload schema validates
`.messages[].message.payload`. For a whole fixture, extract and validate each
message and payload in your harness. `bunx` downloads tools to a cache; nothing
is committed here.

## 8. Common mistakes

| Mistake | Correct behavior |
| --- | --- |
| ANN encoded as hex/base64 on the wire | `bin`; base64 only in JSON projection. |
| Parsing, hashing, resizing, or repacking ANN | Opaque 34,816 bytes; pass verbatim to the scorer. |
| Using JS `number` for scores/nonces | Decimal strings in JSON, `uint64` in MessagePack, big integers in code. |
| New `shareId` on retry | Keep the original; duplicate returns the stored verdict. |
| Re-scoring a duplicate share | Return the stored verdict, `duplicate: true`. |
| Counting provisional credit | Only provider-final accepted credit counts. |
| Fabricating work/credit during provider outage | Pause jobs, keep shares pending, retry server-side. |
| Regenerating a job on threshold change | New job ID; never mutate an issued job. |
| Treating `job.deadline + grace` as mining time | Stop at the deadline. |
| Ignoring unknown fields | Ignore at the wire layer; schema is release-pinned. |
| Branching on `error.message` | Branch on `error.code`. |
| Token in URL/query/header | Token only in `hello.payload.auth.rigToken`. |
| One account, many parallel sessions | One active session; older is replaced. |
| Cookie auth on the WS | Rig token only; cookies are web-only. |
| Logging raw frames | Log IDs, types, and codes; redact secrets. |

## 9. Provider integration notes (pool only)

These are protocol-relevant obligations, not a provider API specification:

- Use the provider's HTTP API for every mining-lifecycle fact. No direct Qubic
  node access anywhere.
- SSE: reconnect with `Last-Event-ID`, resume from the last processed event,
  deduplicate by event ID, and ignore replayed events you already applied.
- Context: use `ETag`/`If-None-Match`; a `304` means no change.
- Assignments: poll every 30 seconds as a backstop to SSE.
- Solutions: submit with idempotency keys, look up uncertain submissions before
  retrying, and record the provider reference.
- Balances: check server-side for accounting dashboards; never invent an
  on-chain balance in `credit`.
- Metrics/attestations: consume for operations and health; do not map raw
  provider metrics to `stats` values you did not aggregate.
- Rig alerts/errors: keep server-side for operations; v1 has no miner-facing
  alert message.
- The provider base URL comes only from `PROVIDER_BASE_URL`. Never hardcode a
  hostname in a schema, fixture, example, error, or test.

If provider behavior cannot be confirmed, do not synthesize a job, share
verdict, anchor, or credit. Surface `PROVIDER_UNAVAILABLE` or
`PROVIDER_DEGRADED` and let the miner back off.
