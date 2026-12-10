# 07: Versioning and Compatibility

Status: normative.

## 1. Two version numbers

GPP/1 has two independent version concepts:

| Concept | Where | Values | Changes |
| --- | --- | --- | --- |
| **Envelope major** | `envelope.v` (integer) | `1` | Only a new major protocol. |
| **Specification release** | `hello.protocolVersion`, `welcome.protocolVersion`, CHANGELOG, schema path | semver, e.g. `1.0.0` | Minor and patch releases within a major. |

`1.0.0-draft.1` is a draft. Drafts may change incompatibly before `1.0.0` and
MUST NOT be used in production. Once `1.0.0` is published, the rules below
apply.

The URL path is versioned with the major: `/gpp/v1`. A future major uses a new
path (`/gpp/v2`) and a new envelope `v: 2`; `/gpp/v1` remains available for the
deprecation window.

## 2. Semantic versioning rules

- **MAJOR** — incompatible wire changes: removing or renaming fields or
  messages, changing field meaning, changing required/optional status, changing
  enum semantics, changing error/close code meaning, changing dedup or credit
  semantics, changing the transport profile.
- **MINOR** — backwards-compatible additions: new optional fields, new message
  types behind a new capability, new capability identifiers, new error codes,
  new close codes, new schema files. A minor MUST NOT require a v1
  implementation to change to keep working.
- **PATCH** — editorial clarifications, fixture corrections that do not change
  valid wire behavior, and documentation fixes. A patch MUST NOT add a field or
  change validation.

A sender MUST NOT send a field introduced in a minor that the negotiated minor
does not include. A receiver MUST ignore unknown fields, including fields from
a newer minor. Version negotiation is the backstop; capabilities are the
primary feature switch.

## 3. Negotiation

1. The miner sends its implementation version in `hello.protocolVersion` and
   the features it understands in `hello.capabilities`.
2. The pool rejects a different major or a prerelease with
   `VERSION_UNSUPPORTED` and close `4003`. It never silently downgrades across
   majors.
3. Within major 1, the negotiated feature level is
   `1.<min(client.minor, server.minor)>.0`. Patches do not change semantics.
4. The pool echoes the negotiated version in `welcome.protocolVersion` and the
   granted capabilities in `welcome.capabilities`.
5. The miner verifies the major matches and does not exceed its own minor. It
   disables any feature that requires a newer minor or a capability that was not
   granted.

A pool MUST support at least the previous two minor releases of major 1 for
miners, and SHOULD support every minor still inside the deprecation window.

## 4. Additive changes

Allowed in a minor:

- a new **optional** field in an existing payload, ignored by old receivers;
- a new message type that is only sent when a new capability is negotiated;
- a new capability identifier, ignored by peers that do not know it;
- a new error code or close code, handled generically by old clients;
- a new schema file, a new fixture, or a new `$defs` entry;
- a new optional field inside a capability-gated message.

Not allowed in a minor (requires major):

- making an optional field required, or a required field optional;
- changing a field's type, units, precision, signedness, byte order, or
  encoding;
- renaming a field, message, capability, error code, or close code;
- adding a value to a **closed enum** (see §5);
- changing idempotency, dedup, deadline, credit, or verdict-finality semantics;
- changing which side may send a message;
- changing frame-size limits or the MessagePack profile.

## 5. Enums and unknown values

The following enums are **closed** in major 1: `type`, `epoch.phase`,
`job_cancel.reason`, `verdict.status`, `verdict.stage`,
`verdict.provider.status`, `hashrate` device shape, `hello.client.platform`,
`hello.client.arch`, `hello.accountingMode`, and close codes.

- A receiver MUST reject an unknown value in a closed enum with
  `INVALID_PAYLOAD` (or `PROTOCOL_VIOLATION` for the envelope `type`).
- Extending a closed enum requires a new major, unless the value is carried by
  a newly negotiated capability that redefines the field for that capability.
- `error.code` is the exception: it is an open string registry. Old clients
  must tolerate unknown error codes.

This strictness is deliberate: silently accepting an unknown verdict status
could mis-account credit.

## 6. Unknown fields, unknown messages

| Input | Rule |
| --- | --- |
| Unknown field in a known payload | Ignore at the wire layer; do not reject the message. Local schema validation may flag it. |
| Unknown field in the envelope | Ignore; only `v`, `type`, `id`, `ts`, `payload` are defined. |
| Unknown capability identifier | Ignore; do not grant it. |
| Unknown optional-capability message | `CAPABILITY_UNSUPPORTED`; do not process. |
| Unknown `type` | `UNKNOWN_TYPE`; do not guess. |
| Unknown `error.code` | Log, continue; do not crash. |
| Unknown close code | Log; treat as protocol violation for retry policy; no tight loop. |
| Unknown enum value in a closed field | `INVALID_PAYLOAD`; do not guess. |

Unknown fields must not change the meaning of known fields. A receiver MUST NOT
use an unknown field to alter auth, credit, or job validity.

## 7. Capability lifecycle

- A capability name is immutable and versioned in its suffix
  (`gpp/resume-1`). It is introduced in a minor release.
- A capability may be deprecated, but remains negotiable and functional until
  the next major. The pool MUST continue to grant it to miners that request it
  for the deprecation window.
- A capability is removed only in a new major. The old path stops granting it.
- New capabilities may be granted only during `welcome`; v1 has no mid-session
  capability upgrade.
- A pool MAY refuse to grant a capability it still supports (for example during
  degradation); miners must handle a smaller granted set than requested.

## 8. Deprecation policy

- Deprecation is announced in `CHANGELOG.md` and in this document at least one
  minor release before the earliest removal, and never less than **180 days**
  before removal for a stable major.
- Deprecated fields remain accepted and functional for the whole window. The
  pool SHOULD log their use; it MUST NOT reject them before removal.
- Removal requires a new major and a new path. There is no in-place removal in
  major 1.
- JSON Schema marks deprecated fields with `"deprecated": true`; that is an
  annotation, not a validation rule.
- Fixtures for deprecated behavior remain until the major that removes it.

## 9. Error and close code evolution

- New error codes may be added in a minor. Clients must treat them generically:
  use `retryable` and `retryAfterMs`, not the code string, for policy.
- Existing codes never change meaning within a major. A semantic change is a
  new code; the old code may be deprecated.
- New application close codes may be added in a minor. Old clients treat
  unknown close codes as non-retryable loops and log once. Standard WebSocket
  codes are not extended.
- Authentication, framing, and protocol-shape errors are never renumbered.

## 10. Schema versioning

- Schemas are published under a major path:
  `https://pool.glyphq.org/protocol/schemas/v1/`.
- Schema `$id` values are stable within major 1.
- A minor may add optional properties, new `$defs`, new schema files, and
  `deprecated` annotations. It MUST NOT tighten validation on existing fields.
- A patch may fix a schema typo that does not change valid payloads.
- Breaking schema changes require a new major directory (`v2/`) and a new URL
  path. The old directory remains published for the deprecation window.
- The JSON projection rules (base64 for bytes, decimal strings for large
  integers) are part of the major and do not change in a minor.

## 11. Fixtures and conformance versions

- Every fixture records the spec release it was generated for.
- Fixtures are additive. An existing fixture's message bytes are not edited
  within a major; a changed behavior gets a new fixture.
- A minor may add fixtures for new optional fields or capabilities.
- A patch may correct a fixture that was internally inconsistent with the
  spec; the changelog must state it.
- Implementations declare the spec release they conform to and the
  capabilities they implement.

## 12. Compatibility matrix (informative)

| Miner | Pool | Expected |
| --- | --- | --- |
| `1.0.x` | `1.0.x` | Full baseline. |
| `1.0.x` | `1.2.x` | Baseline; miner sees negotiated `1.0.0`; pool omits 1.2 additions. |
| `1.2.x` | `1.0.x` | Negotiated `1.0.0`; miner must not use 1.2-only fields; capabilities determine features. |
| `1.0.x`, no `gpp/credit-1` | `1.2.x` | No `credit` messages; baseline verdicts still work. |
| `2.x` | `1.x` | `VERSION_UNSUPPORTED` / close `4003`; must connect to `/gpp/v2`. |
| `1.x` | `2.x` only | `VERSION_UNSUPPORTED`; v1 path may remain for the window. |

## 13. Change process

A protocol change proposal MUST include:

1. the motivation and affected actors;
2. whether it is patch, minor, or major, with justification;
3. updated prose in `spec/`;
4. updated or new JSON Schema;
5. at least one new or updated conformance fixture, including canonical
   MessagePack hex where the bytes change;
6. a `CHANGELOG.md` entry;
7. a migration note for pool and miner implementers.

Changes affecting share idempotency, verdict finality, credit, authentication,
or framing are major by default. When in doubt, add a capability and make it
optional rather than changing baseline behavior.

## 14. Draft releases

While the version is `1.0.0-draft.N`:

- the envelope remains `v: 1`, but wire compatibility between drafts is not
  promised;
- fixtures and schemas may change without deprecation;
- production pools SHOULD reject draft clients with `VERSION_UNSUPPORTED`
  unless explicitly configured for development;
- the first stable release is `1.0.0`; entries are collapsed into the `1.0.0`
  changelog section at that point.
