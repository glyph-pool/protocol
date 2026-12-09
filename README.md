# Glyph Pool Protocol (GPP/1)

Canonical specification, JSON Schema, and conformance fixtures for the Glyph Pool
mining protocol, version **1.0.0-draft.1**.

GPP/1 is a persistent, binary, full-duplex miner session between a Glyph Pool
miner and the Glyph Pool service. It keeps the familiar stratum-style shape —
jobs down, shares up — but deliberately fixes the parts that stratum-style
protocols leave underspecified: binary ANN transport, explicit version and
capability negotiation, idempotent share submission, credit and backpressure
signalling, session resume, typed errors, and content-addressed task artifacts.

## Status: scaffold

This repository contains **no runtime code**. It is the single source of truth
for the wire protocol:

- normative prose specifications in [`spec/`](spec/),
- machine-readable JSON Schema (2020-12) in [`schemas/`](schemas/),
- byte-exact conformance vectors in [`fixtures/`](fixtures/).

There is **no npm package, no `package.json`, and no shared library**. Pool,
miner, scorer, and web implement the protocol from these documents and vendor
or regenerate the schemas locally. See [`IMPLEMENTERS.md`](IMPLEMENTERS.md).

## Why a spec repository instead of a package

- **Zero runtime coupling.** The pool is TypeScript, the scorer is C++20, and
  the miner is a Bun TUI. A shared npm package would only serve one of them and
  would turn a wire contract into a dependency upgrade problem.
- **Language-neutral truth.** MessagePack bytes, close codes, and error codes
  are the contract. JSON Schema plus fixtures check any implementation, in any
  language, without importing anything.
- **Independent release cadence.** Miners upgrade slower than the pool. The
  spec's compatibility and deprecation rules (see
  [`spec/07-versioning.md`](spec/07-versioning.md)) make mixed-version fleets a
  supported state, not an incident.
- **Reviewable diffs.** A protocol change is a prose diff, a schema diff, and a
  new fixture — visible in review, not buried in a package release.

## Layout

```
protocol/
├── README.md                 this file
├── IMPLEMENTERS.md           implementation guidance for pool and miner authors
├── CHANGELOG.md              protocol release history
├── spec/
│   ├── 00-overview.md        goals, actors, trust boundaries
│   ├── 01-transport.md       WSS, frames, MessagePack, limits, keepalive
│   ├── 02-handshake.md       hello/welcome, auth, capabilities, resume
│   ├── 03-messages.md        envelope, message registry, field tables
│   ├── 04-jobs-shares.md     jobs, tasks, shares, dedup, verdicts, credit
│   ├── 05-errors.md          error/close codes, retry and provider states
│   ├── 06-security.md        tokens, replay, validation, limits, redaction
│   ├── 07-versioning.md      semver, negotiation, additive fields, deprecation
│   └── 08-conformance.md     mandatory vectors, self-test, interop matrix
├── schemas/                  JSON Schema 2020-12, one file per message payload
└── fixtures/                 conformance vectors and canonical MessagePack hex
```

## Compatibility and versioning (summary)

- Envelope major version is the integer `v` (`1`). Spec releases use semver.
- A connection negotiates `1.x.y`; a major mismatch is rejected with
  `VERSION_UNSUPPORTED` and WebSocket close code `4003`.
- Within major version 1, new optional fields and new optional capabilities are
  additive. Unknown fields MUST be ignored by receivers; unknown capabilities
  MUST be dropped from the negotiated set; unknown *message types* are a typed
  error, never a silent drop.
- Removals and semantic changes require a new major (`v: 2`) and a new URL path
  (`/gpp/v2`). Version 1 stays deployable for the deprecation window.

The full rules, including deprecation windows and schema evolution, are in
[`spec/07-versioning.md`](spec/07-versioning.md).

## Implementer checklist

Before claiming GPP/1 conformance:

- [ ] Read [`spec/00-overview.md`](spec/00-overview.md) and
      [`spec/01-transport.md`](spec/01-transport.md); reject text frames, enforce
      the frame-size table, and speak MessagePack only.
- [ ] Implement `hello`/`welcome` with bearer auth, semver negotiation, and
      capability intersection ([`spec/02-handshake.md`](spec/02-handshake.md)).
- [ ] Implement every baseline message in
      [`spec/03-messages.md`](spec/03-messages.md); validate payloads with the
      schemas in [`schemas/`](schemas/).
- [ ] Generate share IDs as UUIDv7, deduplicate by `shareId` and by
      `(jobId, sha256(solution))`, and map verdicts and error codes exactly as specified in
      [`spec/04-jobs-shares.md`](spec/04-jobs-shares.md) and
      [`spec/05-errors.md`](spec/05-errors.md).
- [ ] Treat ANN and task artifacts as untrusted content-addressed bytes. ANN
      is exactly 34,816 bytes passed through verbatim; never convert its layout.
      Fetch artifacts over HTTPS and verify `artifactSha256`
      ([`spec/06-security.md`](spec/06-security.md)).
- [ ] Pass every mandatory vector in [`fixtures/`](fixtures/) as described in
      [`spec/08-conformance.md`](spec/08-conformance.md).
- [ ] Document the GPP/1 version you implement and any optional capabilities you
      grant or consume.

## Relationship to the rest of Glyph Pool

- **Pool** terminates GPP/1 sessions and is the only party that talks to the
  mining provider. The provider is authoritative for identity, assignments,
  anchors, solutions, and credit. The pool never accesses a Qubic node.
- **Scorer** re-scores accepted shares. The protocol carries the result; the
  scorer's native `bpp9000` engine is not part of the wire contract.
- **Miner** consumes jobs, fetches task artifacts out of band, submits shares,
  and reports hashrate. It stores its bearer token via `Bun.secrets`.
- **Web** uses cookie sessions and does not speak GPP/1.

Endpoint: `wss://api.pool.glyphq.org/gpp/v1` on the pool service (port 4000 in
development).

## Configuration

This repository has no runtime and no build step. Consumers use:

| Variable | Scope | Value |
| --- | --- | --- |
| `GLYPH_POOL_WS_URL` | miner | Base origin without a path, e.g. `wss://api.pool.glyphq.org`; the miner appends `/gpp/v1`. |
| `PROVIDER_BASE_URL` | pool only | `https://provider.example`; never sent to miners, never committed with a real host. |
| `GLYPH_API_URL` | pool/web | `https://api.glyphq.org`; read-only Qubic network data, never share submission. |

## Validation

```sh
# JSON syntax: every schema and fixture must parse
jq empty schemas/*.json fixtures/*.json

# Fixture index integrity: recompute and compare SHA-256 values
cd fixtures && jq -r '.fixtures[] | "\(.sha256)  \(.file)"' index.json | sha256sum -c -

# Schema and MessagePack vector checks are implementation-side; see
# spec/08-conformance.md for the decode/validate/re-encode procedure.
```

There is no `bun install`, no test runner, and no lockfile: the repository is
data plus prose. `bunx` may be used ad hoc for schema validation, but nothing
from it is committed.

## License

Apache-2.0. See [`LICENSE`](LICENSE).
