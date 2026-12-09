# Changelog

All notable protocol changes are recorded here. The protocol version follows
[Semantic Versioning 2.0.0](https://semver.org/). Envelope major version is
carried in the integer field `v`; this changelog tracks the specification
release, not the implementation release of any consumer.

## 1.0.0-draft.1 — 2026-12-09

Initial draft of Glyph Pool Protocol, version 1 (GPP/1).

- WSS-only transport with one MessagePack envelope per binary frame, strict
  size limits, heartbeat, close-code registry, and canonical encoding rules.
- `hello`/`welcome` handshake with better-auth bearer authentication, semver
  negotiation, capability negotiation, resume tokens, and server clock.
- Envelope `{v,type,id,ts,payload}` and message registry: `hello`, `welcome`,
  `epoch`, `job`, `job_cancel`, `difficulty`, `share`, `verdict`, `hashrate`,
  `credit`, `stats`, `ping`, `pong`, `error`, `close`.
- Jobs identified by ULID with epoch, anchor tick/digest, computor identity
  public key carried in `seed`, parent
  `{tick,index,score,shift,ann bytes}` where `ann` is the canonical 34,816-byte
  provider layout (6,144 packed + 1,024 start trits + 27,648 LUT trits),
  passed through verbatim as `bin`, plus pool/network maximum-error thresholds,
  nonce range, deadline, and content-addressed task descriptor. `parent.shift`
  is required on new jobs; a legacy job omitting it decodes as shift 0.
- Depth-aware acceptance: a share clears the floor when `shift > 0` or
  `score <= thresholds.pool`, its shift may not exceed the anchor shift limit,
  and a non-root child must strictly beat its parent re-rated on the child's
  task data (higher shift, then lower error). The recorded parent score is not
  sufficient; missing parent-on-task rating fails closed.
- `verdict.shift` and `credit.creditedShift` expose the same shift data used
  for acceptance and weighting.
- Shares with UUIDv7 idempotency keys, `(jobId, sha256(solution))` uniqueness,
  duplicate replay, stale-job and deadline handling, pool re-score via the
  scorer, and provider-authoritative credit verdicts. For bpp9000,
  `share.solution` is the full 32-byte Qubic nonce; `share.nonce` is only a
  uint64 search-index/dedup hint and is never sent to the provider as the
  nonce.
- `job.seed` carries the 32-byte computor identity public key; the epoch mining
  seed is the provider `spectrumDigest` carried in the verified
  `glyph-task-v1` artifact, not a protocol field. bpp9000 scores are unsigned error
  counts: lower is better, ranking is ascending, and a share passes when
  `score <= thresholds.pool`; rejection is `SCORE_ABOVE_THRESHOLD`.
- Stable typed error code table with retryability, backoff guidance, close
  codes, and provider unavailable/degraded behavior.
- Security requirements for token handling, replay protection, ANN and
  artifact validation, rate limits, malformed input, backpressure, and logging
  redaction.
- Versioning, deprecation, and unknown-field rules.
- Conformance vectors for handshake, job, share/verdict, duplicate, stale job,
  and error cases, including canonical MessagePack hex.
- JSON Schema 2020-12 for envelope and all payload types.
