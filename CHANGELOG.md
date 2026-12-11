# Changelog

All notable protocol changes are recorded here. The protocol version follows
[Semantic Versioning 2.0.0](https://semver.org/). Envelope major version is
carried in the integer field `v`; this changelog tracks the specification
release, not the implementation release of any consumer.

## Unreleased

Fixes and conformance checks that do not change any published fixture bytes.

- `job.schema.json` now encodes the prose rule for `parent.shift`: a
  virtual-root parent (tick 0, index 4294967295) has shift 0 and may omit it
  for legacy jobs; every non-root parent requires it. A root reference with a
  nonzero shift is invalid.
- `job.schema.json` adds the optional `walk` recipe: weighted `arms`
  (`[L, K, weight]` with integer weights because floats are forbidden), a
  uint64 `salt` as a decimal string, and an optional root `cut`/`cutSteps`
  pair. Jobs without `walk` are unchanged, and the new fixture `job-walk.json`
  covers the additive vector.
- `verdict.schema.json` now encodes the finality table: a pool-stage
  acceptance is provisional, pool-stage local rejections are final, and every
  provider-stage verdict is final. Credit is accepted only on a
  provider-stage accepted verdict, so provisional and non-accepted verdicts
  cannot carry it.
- `job.schema.json` rejects an `artifactUrl` whose authority carries userinfo
  credentials (`user:pass@`), as required by the artifact-security rules.
- `welcome.schema.json` requires the negotiated `protocolVersion` to be
  `1.<minor>.0`, never a different major and never a nonzero patch.
- `scripts/validate.mjs` now checks message directions against the registry,
  fixture `metadata.annBytes`, index `covers`/`mandatory` against the fixtures
  and the mandatory-vector table, and non-canonical-but-valid MessagePack
  widths. It also constructs envelope, payload, and MessagePack negatives in
  memory, never as fixture files, and enforces the cross-field rules JSON
  Schema cannot express (job deadline order, epoch order, heartbeat ratio,
  uint64 decimal bounds, unique hashrate device ids, provider-status
  agreement, and resume-token/capability parity). Constructed schema negatives,
  including unknown fields, check
  published-vector integrity; they do not change the wire rule that receivers
  ignore unknown fields.

## 1.0.0-draft.1 — 2026-12-09

Initial draft of Glyph Pool Protocol, version 1 (GPP/1).

- WSS-only transport with one MessagePack envelope per binary frame, strict
  size limits, heartbeat, close-code registry, and canonical encoding rules.
- `hello`/`welcome` handshake with rig-token authentication, semver
  negotiation, capability negotiation, resume tokens, and server clock.
  Optional `welcome.rigId` and `welcome.userId` identify the authenticated rig
  and its owner; they are informational, never authorizing, and a miner accepts
  a welcome both with and without them.
- Optional `hello.accountingMode` (`solo` | `pplns`) lets a miner choose the
  accounting mode for its own authenticated rig. The pool records it for that
  rig before `welcome`; omission keeps the stored rig mode or owner default.
  This is an additive optional field: older pools ignore it, older miners omit
  it, and it does not change any required handshake field. An unknown value is
  `INVALID_PAYLOAD`.
- Envelope `{v,type,id,ts,payload}` and message registry: `hello`, `welcome`,
  `epoch`, `job`, `job_cancel`, `difficulty`, `share`, `verdict`, `hashrate`,
  `credit`, `stats`, `ping`, `pong`, `error`, `close`.
- Jobs identified by ULID with epoch, anchor tick/digest, computor identity
  public key carried in `seed`, parent
  `{tick,index,score,shift,ann bytes}` where `ann` is the canonical 34,816-byte
  provider layout (6,144 packed + 1,024 start trits + 27,648 LUT trits),
  passed through verbatim as `bin`, plus pool/network maximum-error thresholds,
  nonce range, deadline, and content-addressed task descriptor. `parent.shift`
  is required on new jobs; only a legacy virtual-root parent may omit it, where
  it decodes as shift 0.
- Depth-aware acceptance: a share clears the floor when `shift > 0` or
  `score <= thresholds.pool`, its shift may not exceed the anchor shift limit,
  and a non-root child must strictly beat its parent re-rated on the child's
  task data (higher shift, then lower error). The recorded parent score is not
  sufficient; missing parent-on-task rating fails closed.
- `verdict.shift` and `credit.creditedShift` expose the same shift data used
  for acceptance and weighting.
- Shares with UUIDv7 idempotency keys scoped to the authenticated user,
  `(jobId, sha256(solution))` uniqueness, duplicate replay, stale-job and
  deadline handling, pool re-score via the scorer, and provider-authoritative
  credit verdicts. For bpp9000,
  `share.solution` is the full 32-byte Qubic nonce; `share.nonce` is only a
  uint64 search-index/dedup hint and is never sent to the provider as the
  nonce.
- `job.seed` carries the 32-byte computor identity public key; the epoch mining
  seed is the provider `spectrumDigest` carried in the verified
  `glyph-task-v1` artifact, not a protocol field. bpp9000 scores are unsigned error
  counts: lower is better, ranking is ascending, and a share clears the
  frame-0 floor when `shift > 0 || score <= thresholds.pool`; rejection is
  `SCORE_ABOVE_THRESHOLD`.
- Stable typed error code table with retryability, backoff guidance, close
  codes, and provider unavailable/degraded behavior.
- Security requirements for token handling, replay protection, ANN and
  artifact validation, rate limits, malformed input, backpressure, and logging
  redaction.
- Versioning, deprecation, and unknown-field rules.
- Conformance vectors for handshake, job, share/verdict, duplicate, stale job,
  and error cases, including canonical MessagePack hex. The draft-1 `verdict`
  vectors were corrected to carry the `shift` value already required by the
  prose and encoded by the schema.
- JSON Schema 2020-12 for envelope and all payload types.
- Dependency-free `scripts/validate.mjs` for JSON, fixture index integrity,
  schema validation, and canonical MessagePack checks.
