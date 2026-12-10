# 02: Handshake

Status: normative.

## 1. Sequence

```
client                                                    pool
  │ TLS + WebSocket upgrade to /gpp/v1 ──────────────────► │
  │ ── hello { auth, protocolVersion, capabilities } ────► │
  │ ◄────────────── welcome { session, limits, caps } ──── │
  │ ◄────────────── epoch / job / difficulty ───────────── │
  │ ── ready: shares and optional hashrate ──────────────► │
```

The pool has 10 seconds from WebSocket establishment to receive a valid
`hello`. If no `hello` arrives, the pool closes with `AUTH_REQUIRED` (`4000`).
If a data frame other than `hello` arrives first, the pool closes with
`PROTOCOL_VIOLATION` (`4004`). A connection accepts exactly one `hello`; a
second `hello` is `PROTOCOL_VIOLATION` and closes `4004`. To renegotiate, the
miner reconnects.

Before `welcome`, the pool MUST NOT send any message except `hello`-rejection
`error`/`close` traffic. The miner MUST NOT send `share` or `hashrate` before
`welcome`.

## 2. Authentication

GPP/1 uses a **rig token**: a secret credential created by a signed-in dashboard
user and installed in one miner.

- The token has the shape `gpr_<43 base64url characters>`, where the body is 32
  random bytes without padding. The pool stores only its SHA-256 hash and a short
  display prefix. The plaintext is shown once when the rig is created or rotated.
- The token is sent in `hello.payload.auth.rigToken` and nowhere else. It MUST
  NOT be placed in the URL, query string, HTTP header, `Sec-WebSocket-Protocol`,
  job fields, or artifact URLs.
- The pool validates the token against the rig table on every new session and
  updates `last_seen_at`. Revocation takes effect on the next handshake. The
  miner has no browser login, session cookie, or password flow on the mining
  path.
- A token that is unknown, revoked, or malformed is `AUTH_INVALID` (`4001`). A
  valid token whose owner lacks pool access (disabled tenant, no assignment) is
  `AUTH_FORBIDDEN` (`4001` at the WebSocket level).
- Re-authentication within a live connection is not defined in v1. To change the
  credential, rotate the rig in the dashboard, replace the local value, and
  reconnect.
- Rig tokens do not expire on their own. `AUTH_EXPIRED` (`4002`) and
  `SESSION_EXPIRED` (`4012`) remain registered for a pool session lifetime or
  idle policy, not for a credential TTL.
- Admin sessions are better-auth cookie sessions for the web application. They
  grant no additional GPP/1 capabilities.

Browser sign-up may use the synthetic email
`<username>@id.glyph-pool.invalid`. That is an account detail, not a protocol
field; GPP/1 never sees an email. Captcha/Turnstile applies to web auth forms,
not to an established WebSocket session.

### 2.1 Auth failure responses

All auth and version failures occur **before** `welcome` and use the same
sequence: send `error` with the matching code, then `close` with the matching
application close code, then the WebSocket Close frame.

| Condition | Error code | Close code |
| --- | --- | --- |
| No `auth` object, empty `rigToken` | `AUTH_REQUIRED` | `4000` |
| Malformed/unknown/revoked token | `AUTH_INVALID` | `4001` |
| Session lifetime policy expired | `AUTH_EXPIRED` | `4002` |
| Valid token, no pool access | `AUTH_FORBIDDEN` | `4001` |
| Unsupported `protocolVersion` / envelope `v` | `VERSION_UNSUPPORTED` | `4003` |
| Invalid resume token | `RESUME_UNKNOWN` | `4008` |

The `error.payload.message` is human-readable and unstable; clients branch on
`code` only.

## 3. `hello`

Sent by the miner as the first message on every connection.

| Field | Type | Required | Constraints | Meaning |
| --- | --- | --- | --- | --- |
| `protocolVersion` | string | yes | semver `MAJOR.MINOR.PATCH`, ≤ 32 bytes | Miner's implemented GPP/1 version. |
| `client` | object | yes | see below | Miner identity for telemetry and support. |
| `capabilities` | string[] | yes | ≤ 32 entries, unique, ≤ 64 bytes each, `^gpp/[a-z0-9]+(-[a-z0-9]+)*$` | Optional capabilities the miner understands and wants. |
| `auth` | object | yes | `{ "rigToken": string }`, 1–4096 bytes | Secret rig credential created in the dashboard. |
| `lane` | integer | no | 0–31 | GPU index for one lease per GPU. Omit for one rig-level lease across all GPUs. Each GPU may hold at most one lane; CPU rigs never send it. |
| `accountingMode` | string enum | no | `solo` or `pplns` | Requested accounting mode for this rig. |
| `resume` | object | no | `{ "token": string }`, 1–512 bytes | Resume token from a previous `welcome`. Only if `gpp/resume-1` was granted. |

`client` fields:

| Field | Type | Required | Constraints | Meaning |
| --- | --- | --- | --- | --- |
| `name` | string | yes | `^[a-z0-9][a-z0-9._-]{0,63}$` | Stable miner name, e.g. `glyph-tui`. |
| `version` | string | yes | `^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$` | Miner release. |
| `platform` | string enum | yes | `linux`, `macos`, `windows`, `other` | Operating system family. |
| `arch` | string enum | no | `x86_64`, `aarch64`, `other` | CPU architecture. |

Rules:

- Unknown fields in `client`, `auth`, or `resume` are ignored.
- `accountingMode` is optional. When present after successful rig
  authentication, the pool records it for that authenticated rig before
  sending `welcome`; the rig credential cannot change any other subject. When
  absent, the pool keeps the rig's existing mode or its owner's default. An
  unknown value is `INVALID_PAYLOAD`.
- Unknown capability identifiers are ignored (not an error); the server simply
  does not grant them.
- A known capability that the miner marks as **required** is not expressible in
  v1. If the miner cannot operate without a capability, it closes the connection
  itself after inspecting `welcome.capabilities`.
- `hello` MUST NOT exceed 8192 bytes.

Example:

```json
{
  "v": 1,
  "type": "hello",
  "id": "01JAV3XA8Q4W2M6K7P5R1C8N0",
  "ts": 1765278000000,
  "payload": {
    "protocolVersion": "1.0.0",
    "client": {
      "name": "glyph-tui",
      "version": "0.1.0",
      "platform": "linux",
      "arch": "x86_64"
    },
    "capabilities": ["gpp/resume-1", "gpp/two-stage-verdict-1", "gpp/hashrate-1"],
    "auth": { "rigToken": "gpr_..." },
    "accountingMode": "pplns"
  }
}
```

## 4. `welcome`

Sent by the pool after a successful `hello`. Exactly one `welcome` per
connection.

| Field | Type | Required | Constraints | Meaning |
| --- | --- | --- | --- | --- |
| `sessionId` | ULID | yes | 26 chars, Crockford base32 | Server-side session identity. |
| `protocolVersion` | string | yes | semver | Negotiated version (see §5). |
| `capabilities` | string[] | yes | subset of the miner's request ∩ pool's enabled set | Granted optional capabilities. |
| `serverTime` | integer | yes | unix ms, `uint64` | Pool wall clock at `welcome` emission. |
| `heartbeat` | object | yes | `{ intervalMs, timeoutMs }` | Liveness parameters. |
| `resumeToken` | string | no | 1–512 bytes | Single-use resume token, present only if `gpp/resume-1` was granted. |
| `resumed` | boolean | yes | n/a | True if this connection resumed a previous session. |
| `limits` | object | yes | see below | Per-session limits. |
| `rigId` | string | no | 1–128 bytes | Authenticated rig identity. |
| `userId` | string | no | 1–128 bytes | Owner of the authenticated rig. |

`heartbeat`:

| Field | Constraints | Default | Meaning |
| --- | --- | --- | --- |
| `intervalMs` | 5000–60000 | 15000 | Control ping and application ping cadence. |
| `timeoutMs` | 10000–180000, ≥ `2 × intervalMs` | 45000 | Silence before the session is considered dead. |

`limits`:

| Field | Constraints | Default | Meaning |
| --- | --- | --- | --- |
| `maxFrameBytes` | exactly 262144 in v1 | 262144 | Absolute envelope cap; mirrors transport. |
| `maxInflightShares` | 1–64 | 8 | Shares awaiting a verdict, concurrently. |
| `shareDeadlineGraceMs` | 0–30000 | 2000 | Transit/clock tolerance added to `job.deadline`. |

`rigId` and `userId` are optional additive identification fields emitted by the
pool when it knows an authenticated rig. They are present in
`welcome.schema.json` but not required, and the canonical
`handshake-welcome` fixture omits them. They are informational only; a miner
MUST ignore them when it does not use them and MUST ignore any other
unrecognized `welcome` field rather than reject the message. A strict validator
therefore accepts a welcome both with and without these fields.

After `welcome`, and on a resumed session after the verdict replay, the pool
sends the current `epoch`, the active `job` (if any), and the current
`difficulty` in that order. It does so even when the state is unchanged, so the
miner always has a complete snapshot after connecting. The miner is ready to
submit shares only after it has a job.

Example:

```json
{
  "v": 1,
  "type": "welcome",
  "id": "01JAV3XB1K6N8P2Q4R7S9T3V5W",
  "ts": 1765278000123,
  "payload": {
    "sessionId": "01JAV3X9A2B3C4D5E6F7G8H9J0",
    "protocolVersion": "1.0.0",
    "capabilities": ["gpp/resume-1", "gpp/two-stage-verdict-1", "gpp/hashrate-1"],
    "serverTime": 1765278000123,
    "heartbeat": { "intervalMs": 15000, "timeoutMs": 45000 },
    "resumeToken": "...",
    "resumed": false,
    "limits": {
      "maxFrameBytes": 262144,
      "maxInflightShares": 8,
      "shareDeadlineGraceMs": 2000
    }
  }
}
```

## 5. Version negotiation

- Envelope `v` MUST be the integer `1`. Any other value is
  `VERSION_UNSUPPORTED`, close `4003`, without a `welcome`.
- `hello.protocolVersion` MUST parse as semver. The major version MUST match
  the pool's major version (1). A different major is `VERSION_UNSUPPORTED`,
  close `4003`.
- Within major 1, the negotiated feature level is
  `1.<min(client.minor, server.minor)>.0`. Patches do not change semantics;
  the pool MUST reject a *lower* major even if the string compares oddly, and
  MUST NOT accept prerelease versions as stable.
- `welcome.protocolVersion` is the negotiated value, not the pool's full
  internal version. A miner MUST verify it has the same major and does not
  exceed its own minor.
- New optional fields introduced in a minor version are only meaningful when
  the negotiated minor includes them; otherwise the sender MUST omit them and
  the receiver MUST ignore them. Capabilities are the primary feature switch;
  version negotiation is the backstop.

Examples:

| Client | Pool | Negotiated | Result |
| --- | --- | --- | --- |
| `1.0.0` | `1.2.3` | `1.0.0` | Pool omits v1.2-only optional fields. |
| `1.3.0` | `1.2.5` | `1.2.0` | Client must tolerate pool's older minor. |
| `2.0.0` | `1.2.5` | n/a | `VERSION_UNSUPPORTED`, close `4003`. |
| `1.0.0-rc.1` | `1.0.0` | n/a | Rejected: prerelease is not a stable protocol version. |

## 6. Capability negotiation

Capabilities are optional features layered on the baseline message set. The
client lists what it wants in `hello.capabilities`; the pool grants the subset
it supports and has enabled for that account; `welcome.capabilities` is the
exact granted set, in any order, without duplicates.

If a capability appears in neither side's lists, its messages and fields MUST
NOT be sent. Sending a message that belongs only to a non-granted capability is
`CAPABILITY_UNSUPPORTED` (non-fatal for `hashrate`; fatal for handshake-level
misuse). Receiving a message for a capability you granted but the peer did not
is a peer bug: ignore the message and MAY send `CAPABILITY_UNSUPPORTED`.

Registry for v1:

| Capability | Requested by | Granted by | Enables |
| --- | --- | --- | --- |
| `gpp/resume-1` | miner | pool | `hello.resume`, `welcome.resumeToken`, `welcome.resumed`, verdict replay after reconnect. |
| `gpp/two-stage-verdict-1` | miner | pool | Provisional pool-stage `verdict` for accepted shares, followed by the final provider-stage verdict. |
| `gpp/hashrate-1` | miner | pool | `hashrate` messages from miner to pool. |
| `gpp/credit-1` | miner | pool | `credit` messages from pool to miner. |
| `gpp/stats-1` | miner | pool | `stats` messages from pool to miner. |

Baseline, always supported and not negotiated: `hello`, `welcome`, `epoch`,
`job`, `job_cancel`, `difficulty`, `share`, `verdict`, `ping`, `pong`, `error`,
`close`.

Without `gpp/two-stage-verdict-1`, the pool sends exactly one verdict per
share: a pool-stage final verdict for shares rejected locally, or a
provider-stage final verdict for shares accepted and resolved by the provider.
With the capability, accepted shares get a provisional `stage: "pool"`,
`final: false` verdict first.

Without `gpp/hashrate-1`, a miner MUST NOT send `hashrate`; the pool responds
with `CAPABILITY_UNSUPPORTED` and otherwise ignores it. Without
`gpp/credit-1`/`gpp/stats-1`, the pool MUST NOT send those messages.

The pool MAY grant a capability and later stop using it during the same
session (for example stats during a provider outage); it does not need to
renegotiate. It MUST NOT grant a new capability mid-session in v1.

## 7. Resume

Resume avoids losing verdicts across a transient disconnect.

- `welcome.resumeToken` is an opaque, single-use token bound to the
  authenticated user, the client identity (`name`/`platform`), and the server
  session. It is valid for 5 minutes after the connection closes.
- The miner stores the latest token in memory. On reconnect it sends
  `hello.payload.resume.token`. It MUST NOT reuse a token that the pool has
  already accepted.
- On success the pool replies with `welcome.resumed: true`, a new
  `resumeToken`, and then replays, at least once:
  - verdicts decided in the replay window (5 minutes before the disconnect,
    capped at 1000 messages, oldest omitted first),
  - every non-final pending share for the session, represented by its latest
    provisional verdict when one exists (never by replaying the share itself),
  - the current `epoch`, `job`, and `difficulty`.
- There is no in-band verdict acknowledgement in v1. Replay is therefore
  bounded by the time window and message cap, not by delivery tracking. A
  miner that did not receive a verdict inside the window can resend the share;
  if the pool still retains its record, the stored verdict is returned, and if
  not, the share is reprocessed under the same `shareId`, with the provider
  submission idempotency key preventing a second provider submission.
- Replayed verdicts carry `duplicate: true`. A miner MUST deduplicate verdicts
  by `payload.shareId` plus `payload.final` (and by `stage` when both stages are
  granted).
- On failure the pool sends `RESUME_UNKNOWN` and closes `4008`. The miner
  discards the token and reconnects with a fresh `hello` without `resume`.
  This is not an authentication failure.
- A resumed session keeps the same `sessionId`. A fresh session gets a new
  `sessionId`.
- If another connection authenticates as the same user while a session is
  live, the pool closes the older connection with `SESSION_REPLACED` (`4007`).
  A successful resume counts as such a connection.

Resume does not replay shares. Shares are client-originated and idempotent by
`shareId`; a miner that did not observe a verdict may resend the same share
after resume, and the pool MUST return the stored verdict with
`duplicate: true` rather than scoring it twice.

## 8. Clock and time

- All envelope `ts` values are unix milliseconds, UTC.
- `welcome.serverTime` and `pong.payload.serverTime` let the miner estimate
  offset: `offset ≈ serverTime − localReceiveTime + RTT/2`.
- The miner SHOULD log a warning when `|offset| > 30s`. It MUST NOT reject a
  session for offset alone.
- If `hello.ts` differs from pool time by more than 120 seconds, the pool sends
  a non-fatal `CLOCK_SKEW` error (with `details.skewMs`) after `welcome`, then
  continues the session. Clock skew never invalidates a share by itself.
- Job deadlines are evaluated against the pool's receipt clock, not the
  miner's `ts`. See [`04-jobs-shares.md`](04-jobs-shares.md).

## 9. Failure and retry summary

| Situation | Action |
| --- | --- |
| No rig token | Create or install a rig credential; do not retry the same connection. |
| Invalid/revoked rig token | Rotate the rig, replace the local value, reconnect. |
| Unsupported major version | Upgrade the miner; do not retry. |
| Capability missing | Degrade gracefully or close locally if essential. |
| Resume token rejected | Reconnect fresh, no `resume` object. |
| Heartbeat timeout | Reconnect with exponential backoff and resume. |
| Pool draining / overloaded | Reconnect after `reconnectAfterMs`, with jitter. |
| Provider unavailable | Keep the session if possible; wait for jobs; backoff on reconnect if closed with `4010`. |
