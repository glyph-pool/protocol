# 00: Overview

Status: draft for GPP/1 (`1.0.0-draft.1`). Normative unless marked
informative.

## 1. Purpose

GPP/1 defines how a Glyph Pool miner keeps a long-lived session with the Glyph
Pool service, receives epoch and job assignments, submits shares, and learns
their verdicts. It is a wire contract only: it does not prescribe the pool's
internal services, the scorer's algorithm, or the miner's scheduling.

The protocol is deliberately not a JSON-RPC dialect and not a text protocol.
A session is a WebSocket over TLS carrying one MessagePack envelope per binary
frame. That keeps large binary fields (ANN) byte-exact, makes version and
capability negotiation explicit, and allows typed errors and flow control.

## 2. Goals

1. **Persistent session.** One authenticated WSS connection per miner process,
   surviving job changes, epoch changes, and transient network faults.
2. **Byte-exact consensus inputs.** ANN is transported as MessagePack `bin`,
   never hex or base64 on the wire; task data is content-addressed and fetched
   out of band.
3. **Deterministic submission.** Every share has a client-generated UUIDv7
   idempotency key. Reconnects and retries cannot double-count work.
4. **Authoritative accounting.** The pool re-scores every accepted share, but
   the provider's solution verdict is authoritative for credit. A provider
   acceptance fixes final credit only after an on-chain commit is observed (or
   an explicit epoch-close reconciliation confirms the accepted set).
5. **Explicit failure.** Every rejection has a stable code, a retryability flag,
   and, where applicable, a retry delay.
6. **Bounded resources.** Frame sizes, collection sizes, in-flight shares, and
   rate limits are specified, so neither side can be forced into unbounded
   allocation.
7. **Mixed-version fleets.** Semver negotiation and additive evolution let old
   miners coexist with a newer pool.

## 3. Non-goals

- On-chain payout construction, wallet handling, or transaction signing.
- Direct access to a Qubic node from any Glyph Pool component.
- The provider's HTTP API shape or credentials. GPP/1 only defines how provider
  state and verdicts are projected onto a miner session.
- The scorer's algorithm, ABI, or CLI. Scorer results enter the protocol as
  numeric score and verdict fields.
- A public read-only HTTP API. Public network data is served by the Glyph API,
  not by GPP/1.
- Miner-to-miner communication, pool federation, or multiplexing several users
  onto one connection.

## 4. Actors

| Actor | Role in GPP/1 |
| --- | --- |
| **Miner** | Authenticates, declares capabilities, receives epoch/job state, hashes, reports hashrate, submits shares, consumes verdicts and credit. |
| **Pool** | Terminates WSS sessions, authenticates rig tokens, projects provider state into jobs, validates and deduplicates shares, asks the scorer to re-score, maps provider verdicts, and accounts credit. |
| **Scorer** | Native `bpp9000` scoring engine. The pool calls it over an internal HTTP service; the miner loads the same shared library through Bun FFI. Miners never reach the pool scorer service directly. |
| **Provider** | External HTTP service that owns the Qubic mining lifecycle: identities, assignments, anchors, task data, ANN trees, solution submission and verdicts, balances, and telemetry. The pool is its client. |
| **Glyph API** | Read-only Qubic network data (`/healthz`, `/v1/status`, `/v1/ticks`, `/v1/identities/...`). Never used for share submission. |
| **Web** | Browser frontend. Uses cookie sessions via better-auth; it does not open GPP/1 sessions. |
| **Operator** | Runs the pool, scorer, and infrastructure; configures limits and provider credentials. |

## 5. Trust boundaries

```
 miner process                   pool service                      external
┌──────────────┐   WSS/TLS    ┌──────────────────┐   HTTPS/TLS   ┌──────────┐
│ GPP/1 client │◄────────────►│ GPP/1 server     │◄─────────────►│ provider │
│              │  rig-token   │  auth, jobs,     │  credentials  │  (HTTP)  │
│ 0600 file    │              │  shares, credit  │               └──────────┘
└──────────────┘              │                  │
                              │  share re-score  │   internal    ┌──────────┐
                              │─────────────────►│──────────────►│ scorer   │
                              │                  │               └──────────┘
                              │  read-only       │   HTTPS       ┌──────────┐
                              │─────────────────►│──────────────►│ Glyph API│
                              └──────────────────┘               └──────────┘
```

1. **Miner ↔ pool is hostile by default.** The miner is authenticated but not
   trusted: every field is validated, sizes are capped, shares are re-scored,
   and rate limits apply per session and per IP. TLS protects confidentiality
   and integrity in transit; it does not make miner input trustworthy.
2. **Pool ↔ provider is privileged.** Provider credentials exist only in the
   pool's server-side configuration. They never appear in a GPP/1 message, a
   job, an artifact URL, or a log line.
3. **Pool ↔ scorer is internal.** Scorer input is still validated; a malformed
   share must not crash or over-allocate the scorer.
4. **Pool ↔ Glyph API is read-only and unauthenticated.** Glyph API data is
   informational and MUST NOT be used to decide share validity or credit.
5. **Browser ↔ web is a separate trust domain.** Cookie sessions and CSRF
   protection belong to the web application; a browser cookie is never a GPP/1
   credential.
6. **Task artifacts are untrusted content.** They are content-addressed,
   fetched by the miner over HTTPS, and verified before use. The protocol never
   inlines task bytes in job messages.

## 6. What the pool owns vs what the provider owns

The pool never talks to a Qubic node. All mining lifecycle state comes from the
provider's HTTP API. The split is:

| Concern | Owner | GPP/1 exposure |
| --- | --- | --- |
| Identity claim / release / mine | Provider | Pool rejects unauthenticated or unassigned miners before `welcome`. |
| Tenant and provider status | Provider | Pool maps outages/degradation to `PROVIDER_UNAVAILABLE` / `PROVIDER_DEGRADED`. |
| Assignments | Provider | Pool projects the active assignment into `epoch` and `job`. |
| Ant context, phase, events (SSE) | Provider | Pool tracks phase internally; miners see the normalized `epoch.phase`. |
| Anchor tick and digest | Provider | Carried verbatim in `job.anchor`. |
| Task data and artifact location | Provider | Pool publishes `job.task` with hashes and an HTTPS URL; bytes are out of band. |
| Root/parent ANN and tree/prediction | Provider | Parent ANN bytes are carried in `job.parent.ann`; hashes in `job.task`. |
| Solution submit / lookup / verdict | Provider | `share` is forwarded by the pool; the provider verdict is mapped to a `verdict` with `stage: "provider"`, and credit fixes only after the on-chain commit or an explicit epoch-close reconciliation. |
| Balances | Provider | Pool exposes session credit accounting in `credit`; it never claims on-chain balance. |
| ID batches, metrics, attestations, rig alerts/errors | Provider | Pool consumes them server-side for operations; they do not become miner-facing messages in v1. |

If provider state is unavailable, the pool MUST stop issuing new jobs and MUST
NOT invent anchors, task data, verdicts, or credit. See
[`05-errors.md`](05-errors.md).

## 7. Design rationale (why not stratum-style)

Classic stratum-style protocols were designed for text JSON-RPC over TCP with a
single job at a time, no version negotiation, and best-effort share submission.
GPP/1 keeps the familiar shape of jobs down, shares up, and difficulty updates, and
fixes the operational gaps:

| Stratum-style weakness | GPP/1 answer |
| --- | --- |
| Hex-encoded binary blobs, ambiguous endianness | MessagePack `bin`; hashes and the fixed-length ANN are raw bytes with schema-declared lengths. |
| No version negotiation; silent field drift | `hello.protocolVersion` (semver), `welcome.protocolVersion`, capability intersection. |
| Resent shares double-count or vanish on reconnect | UUIDv7 `shareId` idempotency plus `(jobId, sha256(solution))` uniqueness; verdict replay. |
| No resume; every disconnect loses in-flight work | Opaque single-use resume token; server replays a bounded recent-verdict window and current state. |
| Unstructured errors, no retry policy | Stable error codes with `retryable` and `retryAfterMs`; close-code registry. |
| No flow control; miners flood a struggling pool | `maxInflightShares`, `BACKPRESSURE`, per-session rate limits. |
| Task bytes inlined per job | Content-addressed descriptor with HTTPS URL, SHA-256, and size. |
| Pool decides credit without provider confirmation | Two-stage verdict; provider verdict is authoritative, and credit finalizes only after an on-chain commit or explicit epoch-close reconciliation. |
| Difficulty changes race with job delivery | Thresholds are immutable per job; `difficulty` applies to subsequent jobs only. |

## 8. Terminology

- **Epoch**: a provider-defined mining round. GPP/1 exposes an integer epoch
  number and a normalized phase: `open`, `mining`, `closing`, `closed`.
- **Job**: one unit of work with a ULID identity, anchor, parent, task
  descriptor, thresholds, nonce range, and deadline.
- **Share**: a miner's candidate solution for a job, identified by a UUIDv7
  idempotency key. `solution` is the full 32-byte Qubic nonce for bpp9000;
  `nonce` is only a uint64 search-index/dedup hint.
- **Epoch mining seed**: the provider `spectrumDigest`, carried in the verified
  `glyph-task-v1` artifact, not in a GPP/1 job field.
- **Verdict**: the pool's and/or provider's decision on a share.
- **ANN**: the provider's 34,816-byte parent payload (6,144 packed bytes,
  1,024 start trits, 27,648 LUT trits), transported verbatim as MessagePack
  `bin`. It is opaque on the wire; the miner MUST NOT interpret, resize, repack,
  or convert it.
- **Task artifact**: content-addressed data referenced by a job and fetched
  over HTTPS, never inlined.
- **Credit**: pool accounting points for accepted work. Credit is a protocol
  accounting unit; payout execution belongs to the pool ledger and external
  settlement, not to the provider.
- **Baseline message**: a message every GPP/1 implementation must support.
- **Optional capability**: a `gpp/...` feature negotiated during handshake.

## 9. Protocol shape

```
client                                              pool
  │ ── hello (auth, version, capabilities, resume) ──► │
  │ ◄──────────── welcome (session, caps, limits) ──── │
  │ ◄──────────── epoch / job / difficulty ─────────── │
  │ ── hashrate (optional) ──────────────────────────► │
  │ ── share(shareId, jobId, nonce, solution) ───────► │
  │ ◄──────────── verdict (stage=pool, provisional) ── │
  │ ◄──────────── verdict (stage=provider, final) ──── │
  │ ◄──────────── credit (optional) ────────────────── │
  │ ── ping / pong (either direction) ───────────────► │
  │ ◄──────────── error / close ────────────────────── │
```

All messages are envelopes with exactly five fields: `v`, `type`, `id`, `ts`,
`payload`. See [`03-messages.md`](03-messages.md).

## 10. Normative language

`MUST`, `MUST NOT`, `SHOULD`, `SHOULD NOT`, `MAY`, and `OPTIONAL` are used as
defined in RFC 2119. Field tables are normative; JSON examples are
illustrative unless they appear under `fixtures/`, where they are normative
vectors.

## 11. Related documents

- [`01-transport.md`](01-transport.md): WSS, frames, MessagePack, limits.
- [`02-handshake.md`](02-handshake.md): authentication and negotiation.
- [`03-messages.md`](03-messages.md): envelope and message registry.
- [`04-jobs-shares.md`](04-jobs-shares.md): work and verdict semantics.
- [`05-errors.md`](05-errors.md): error and close codes.
- [`06-security.md`](06-security.md): threats and mitigations.
- [`07-versioning.md`](07-versioning.md): compatibility rules.
- [`08-conformance.md`](08-conformance.md): vectors and self-test.
