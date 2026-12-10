# 08: Conformance

Status: normative.

## 1. Conformance levels

An implementation declares a level and the optional capabilities it supports.

| Level | Applies to | Requirements |
| --- | --- | --- |
| **A — baseline miner** | miner | Decode/encode every baseline message, handshake/auth, job/share/verdict loop, deadline and cancel handling, typed errors, close codes, transport limits. |
| **B — baseline pool** | pool | Everything in A plus server-side job projection, dedup, scorer re-score, provider-final verdict mapping, rate limits, resume token issuance. |
| **C — optional capabilities** | either | Each of `gpp/resume-1`, `gpp/two-stage-verdict-1`, `gpp/hashrate-1`, `gpp/credit-1`, `gpp/stats-1` implemented and correctly negotiated, or explicitly declined. |
| **D — provider mapping** | pool | Behavior under provider operational/degraded/unavailable states, verified against a provider sandbox or recorded transcripts. Not fully observable from the wire; requires the pool's own tests. |

A miner MUST pass A; a pool MUST pass A and B. Level C is per-capability. Level
D is required for a production pool but cannot be certified by fixtures alone.

## 2. Fixture format

Every fixture file in [`../fixtures/`](../fixtures/) except `index.json` is a
JSON object:

```json
{
  "fixture": "share-verdict",
  "specVersion": "1.0.0-draft.1",
  "protocol": "GPP/1",
  "description": "Accepted share: provisional pool verdict, then provider final.",
  "covers": ["share", "verdict", "two-stage-verdict"],
  "messages": [
    {
      "direction": "client-to-pool",
      "payloadSchema": "share.schema.json",
      "message": { "v": 1, "type": "share", "id": "...", "ts": 0, "payload": {} },
      "msgpack": { "hex": "...", "bytes": 241 }
    }
  ]
}
```

- `message` is the complete envelope, not just the payload.
- `payloadSchema` names the file in `schemas/` that validates
  `message.payload`.
- `msgpack.hex` is the canonical MessagePack encoding of `message`; `bytes` is
  its length. Decoding the hex MUST produce exactly the JSON projection.
- `direction` is `client-to-pool` or `pool-to-client`.
- `metadata.annBytes` is present when a fixture contains ANN bytes. Its value
  is `34816`, the production ANN length; future truncated vectors would declare
  their own reduced length and must be marked non-production. It is never a
  license to shrink the production field.
- `covers` names behaviors, not error codes. Assertions are in the `description`
  and in the mandatory-vector table below.
- Files are normative. Do not edit published bytes within a major; add a new
  fixture.
- `welcome.rigId` and `welcome.userId` are optional additive identification
  fields. `welcome.schema.json` accepts them, the canonical
  `handshake-welcome` fixture omits them, and a miner MUST accept a welcome both
  with and without them. Unrecognized `welcome` fields are ignored, so neither
  presence nor absence is a conformance failure.

`fixtures/index.json` lists every fixture, its spec version, and its SHA-256.

## 3. Mandatory vectors

Every implementation MUST decode each message, validate the envelope and
payload schema, reproduce the canonical MessagePack bytes when encoding the
same JSON (if it claims a canonical encoder), and satisfy the assertion.

| Fixture | Messages | Assertion |
| --- | --- | --- |
| `handshake-hello.json` | `hello` | Version, client identity, capabilities, auth, and optional resume are parsed; a missing or empty `auth.rigToken` is rejected `AUTH_REQUIRED`. |
| `handshake-welcome.json` | `welcome` | Session ID, negotiated version, granted capabilities, heartbeat, resume token, resumed flag, and limits are accepted; a miner disables features not granted. |
| `epoch.json` | `epoch` | Phase parsing; `closed`/`closing` accept no shares. |
| `job.json` | `job` | ULID job ID, epoch, anchor, 32-byte identity public key in `seed`, parent tick/index/score/shift, 34,816-byte parent ANN (6,144 packed + 1,024 start + 27,648 LUT trits; base64 in JSON, `bin` on the wire), task descriptor, pool/network thresholds, nonce range, and algorithm parse; ANN is not hex and not truncated. A decoder MUST accept a legacy virtual-root parent without `shift` as 0; a legacy non-root parent without `shift`, and any virtual-root parent with a nonzero `shift`, are invalid. |
| `difficulty.json` | `difficulty` | Thresholds apply only to subsequent jobs; an issued job is unchanged. |
| `share-verdict.json` | `share`, `verdict`, `verdict` | The 32-byte full Qubic nonce is in `solution`, the uint64 hint in `nonce`; pool verdict is `stage: "pool"`, `final: false`, carries `score` and `shift`, and clears the floor (`shift > 0` or `score <= job.thresholds.pool`); provider verdict is final, accepted, carries the same `shift`, and carries credit. |
| `duplicate.json` | `share`, `verdict` | Same `shareId` is retransmitted with a new envelope `id`; the returned verdict has `duplicate: true`, the same status/score/shift/credit, and no double credit. |
| `stale-job.json` | `share`, `verdict` | A share for a retired job gets a final `stale` verdict with `reasonCode: "JOB_STALE"`, no score, no credit. |
| `error.json` | `error` | `INVALID_PAYLOAD` is non-fatal, has `retryable: false`, references the offending envelope id, and carries only flat scalar `details`. |

Advisory vectors: `hashrate.json`, `credit.json`, `stats.json`,
`job-cancel.json`, `ping.json`, `pong.json`, `close.json`, and
`handshake-hello-accounting-mode.json`. They are normative for implementations
that claim the corresponding message, field, or capability, but are not
required for Level A/B baseline certification.

`job.json` is intentionally larger than the other vectors: it carries the full
34,816-byte ANN so implementations verify the exact production length and the
`bin` encoding, rather than a resized placeholder.

## 4. Decoding procedure

For each message in a fixture:

1. Hex-decode `msgpack.hex`.
2. Decode as exactly one MessagePack map; reject trailing bytes.
3. Enforce the MessagePack profile from
   [`01-transport.md`](01-transport.md) §3: no floats, no ext, string map
   keys, no duplicate keys, depth ≤ 8, collection caps.
4. Convert the MessagePack value to the JSON projection:
   `bin` → base64 string, integer → JSON number or decimal string per the
   field's schema.
5. Compare the result to `message` structurally. Key order is irrelevant;
   absent optional keys must be absent.
6. Validate `message` against `envelope.schema.json`; validate
   `message.payload` against the named `payloadSchema`. JSON Schema validation
   is definitive for known fields and bounds in **this release**. Schemas use
   `additionalProperties: false`; a field from a newer minor is ignored on the
   wire per [`07-versioning.md`](07-versioning.md) §6, not treated as a
   protocol failure. Fixtures never contain such fields, so strict validation
   passes for every published vector.
7. Check the message size against the per-type limit in
   [`03-messages.md`](03-messages.md) §3.

For canonical encoding:

1. JSON projection → MessagePack with `bin` for base64 fields.
2. Sort map keys bytewise by UTF-8.
3. Use shortest integer/string/bin/array/map widths.
4. Re-encode and compare to `msgpack.hex` byte-for-byte.

An implementation that does not claim canonical output may skip step 4 of the
encoding check, but MUST decode every fixture correctly. The pool SHOULD encode
canonically in tests; canonical bytes are not required on the production wire.

## 5. Behavioral self-test

A no-network harness built from the fixtures:

```
for fixture in fixtures:
  for message in fixture.messages:
    decoded = decode_hex(message.msgpack.hex)
    assert json_projection(decoded) == message.message
    validate(message.message, envelope.schema.json)
    validate(message.message.payload, schemas/message.payloadSchema)
```

`scripts/validate.mjs` also constructs the envelope, payload, and MessagePack
negatives from §6 that are expressible without a live implementation, and
asserts each is rejected; malformed bytes are never shipped as fixtures. It
checks the cross-field constraints JSON Schema cannot express — job deadline
order, epoch order, heartbeat ratio, uint64 decimal bounds, unique hashrate
device ids, provider-status agreement, and resume-token/capability parity —
the same way. Some constructed cases exercise release-pinned schema rules such
as `additionalProperties: false`; those are vector-integrity checks, not a
receiver's wire-rejection rule (§18 of [`03-messages.md`](03-messages.md)).

Then drive a local implementation:

1. **Handshake** — feed `hello`; produce a `welcome` with:
   - the same or lower minor version, never a higher major;
   - granted capabilities ⊆ requested capabilities;
   - limits inside the specified ranges;
   - `resumeToken` present iff `gpp/resume-1` is granted.
2. **Job** — feed `epoch`, then `job`; the miner must emit no share before a
   job. The pool must reject a share before `welcome`.
3. **Share** — feed `share`; expect a verdict. With two-stage granted, expect a
   provisional pool acceptance then a provider final. Without it, expect
   exactly one final verdict when the share resolves. A shift-0 score at or
   below `thresholds.pool` is accepted; a shift-0 score above it is a final
   `SCORE_ABOVE_THRESHOLD` rejection. A shifted child may exceed the ceiling,
   but its shift MUST NOT exceed the task-data limit and, unless it is a root
   child, it MUST strictly beat its parent re-rated on the child's task data.
   Missing shift or parent-on-task rating yields retryable
   `SCORER_UNAVAILABLE` and no recorded share.
4. **Duplicate** — feed the same `shareId` again (new envelope id); expect
   `duplicate: true` and unchanged credit. Feed a different `shareId` with the
   same `(jobId, solution)`; expect a final stale verdict (`SHARE_DUPLICATE`).
   A different solution with the same uint64 `nonce` hint is normal work.
5. **Stale** — feed a share for a cancelled/retired job; expect a final stale
   verdict, no score, no credit.
6. **Error** — feed an invalid payload; expect `INVALID_PAYLOAD`, a `ref` to the
   offending envelope, and a live connection.
7. **Negative transport** — send a text frame, an oversized frame, a frame with
   duplicate map keys, a float, an unknown `type`, and a wrong envelope `v`.
   Expect the matching error/close per [`05-errors.md`](05-errors.md).
8. **Resume** — disconnect after a provisional verdict, reconnect with the
   token, expect `resumed: true` and at-least-once replay; resend the share and
   expect a duplicate verdict, not a second provider submission.
9. **Clock** — send `hello.ts` skewed by > 120 s; expect `CLOCK_SKEW` and a
   working session.

## 6. Negative vectors (not shipped as bytes)

These must be tested by construction, because shipping malformed bytes as
fixtures invites accidental use:

| Input | Expected |
| --- | --- |
| Text WebSocket frame | Close `1003`, no envelope. |
| Envelope > 262144 bytes | `FRAME_TOO_LARGE`, close `1009`. |
| Two envelopes concatenated in one frame | `PROTOCOL_VIOLATION`, close `4004`. |
| One envelope split across two frames | Valid if WebSocket fragmentation; invalid only if sent as two messages. |
| MessagePack map with duplicate keys | `PROTOCOL_VIOLATION`, close `4004`. |
| MessagePack float in `score` | `INVALID_PAYLOAD`. |
| Unknown `type` | `UNKNOWN_TYPE`, connection stays up. |
| Unknown enum in `verdict.status` | `INVALID_PAYLOAD`; no credit. |
| Missing `auth.rigToken` | `AUTH_REQUIRED`, close `4000`. |
| Wrong major in `protocolVersion` | `VERSION_UNSUPPORTED`, close `4003`. |
| `hashrate` without `gpp/hashrate-1` | `CAPABILITY_UNSUPPORTED`; no processing. |
| Second `hello` on one connection | `PROTOCOL_VIOLATION`, close `4004`. |
| Reused `shareId` with different content | `INVALID_PAYLOAD`; stored record unchanged. |
| Share after deadline + grace | Final stale verdict, `DEADLINE_PASSED`. |
| Share for `(jobId, solution)` already used | Final stale verdict, `SHARE_DUPLICATE`. |
| Solution not exactly 32 bytes for bpp9000 | `INVALID_PAYLOAD`; share is not recorded. |
| Shift-0 score above `thresholds.pool` | Final rejected verdict, `SCORE_ABOVE_THRESHOLD`, no credit. |
| Child shift above the task-data shift limit | Final rejected verdict, `SHIFT_ABOVE_LIMIT`, no credit. |
| Non-root child not better than its parent re-rated on the child's task data | Final rejected verdict, `PARENT_NOT_BEATEN`, no credit. |
| Scorer omits the child shift or the parent-on-task rating | Retryable `SCORER_UNAVAILABLE`; share is not recorded, so the same `shareId` may be resent. |
| Provider accepted but no on-chain commit within the reconciliation window | Final stale verdict, `PROVIDER_UNCOMMITTED`, no credit. |

## 7. Interoperability matrix

Run each cell with the fixture suite and a live harness.

| Miner capability set | Pool capability set | Expected |
| --- | --- | --- |
| none (baseline) | none | Baseline loop works; no `hashrate`/`credit`/`stats`; one final verdict per share. |
| `gpp/resume-1` | `gpp/resume-1` | Resume replays verdicts; token reuse fails `4008`; fresh reconnect works. |
| `gpp/two-stage-verdict-1` | granted | Provisional then final; provisional never counted as credit. |
| requested, pool declines | any | Miner degrades; no capability messages in either direction. |
| `gpp/hashrate-1` | granted | Reports accepted; malformed report is `INVALID_PAYLOAD`, session survives. |
| all five | all five | Full feature set; credit snapshots and stats are advisory, verdicts authoritative. |
| `1.0.x` | `1.2.x` | Negotiated `1.0.0`; pool omits newer optional fields. |
| `1.3.x` | `1.2.x` | Negotiated `1.2.0`; miner disables its 1.3-only behavior. |
| `2.x` | `1.x` | `VERSION_UNSUPPORTED`, close `4003`. |

## 8. What is not tested by fixtures

- Provider behavior and mapping (Level D). Requires a sandbox or recorded
  provider transcripts, plus assertions that no credit is fabricated during an
  outage.
- Scorer numerical correctness. Fixtures assert that a score exists, is a
  decimal, that accepted vectors carry a `shift`, and that any accepted vector
  either has `shift > 0` or satisfies `score <= thresholds.pool`; the scorer's
  algorithm has its own conformance suite. The fixture solution is
  the 32-byte full Qubic nonce; provider submission of that nonce is not
  observable from the wire.
- Rate-limit exact thresholds; only the behavior (typed error, retryability,
  eventual close) is normative.
- TLS, DNS, CDN, and artifact hosting availability.
- Frontend cookie auth; GPP/1 never sees it.

## 9. Reporting conformance

An implementation should publish:

- spec release (`1.0.0-draft.1` or later),
- conformance level (A/B/C/D),
- granted/consumed capabilities,
- fixture results by fixture name,
- whether canonical MessagePack output is implemented,
- known deviations, with the exact vector or section.

Do not claim GPP/1 conformance while failing a mandatory vector. Partial
support is reported as a lower level or as a documented deviation, never as
"v1 compatible" with silent exceptions.

## 10. Validation commands for this repository

The repository itself is data plus one dependency-free script:

```sh
# JSON syntax, schema/registry/direction consistency, fixture index hashes,
# JSON Schema validation, canonical MessagePack hex, constructed negative
# vectors, and the cross-field constraints JSON Schema cannot express.
node scripts/validate.mjs

# Shell fallbacks when Node is unavailable:
jq empty schemas/*.json fixtures/*.json
cd fixtures && jq -r '.fixtures[] | "\(.sha256)  \(.file)"' index.json | sha256sum -c -
```

`scripts/validate.mjs` uses only Node built-ins (Node 20+) and can also run
under Bun. It validates this release's canonical vectors; an implementation
MUST still decode the same vectors with its own decoder and run the behavioral
self-test in §5. JSON Schema meta-validation against a full 2020-12 evaluator
and implementation-specific negative tests remain implementation-side checks
and SHOULD run in the pool's and miner's CI.
