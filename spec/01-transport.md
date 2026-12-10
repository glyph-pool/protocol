# 01: Transport

Status: normative.

## 1. Endpoint and TLS

- The only GPP/1 transport is WebSocket over TLS (WSS).
- Production endpoint: `wss://api.pool.glyphq.org/gpp/v1`.
- Development endpoint: same path on the pool service, port 4000, e.g.
  `ws://127.0.0.1:4000/gpp/v1`. Cleartext `ws://` is permitted **only** on a
  loopback interface; a pool exposed to a network MUST require TLS.
- `GLYPH_POOL_WS_URL` is the base origin without a path (for example
  `wss://api.pool.glyphq.org`); the client appends `/gpp/v1`. The path is part
  of the protocol version contract and MUST NOT be configurable independently
  of the version.
- TLS 1.2 or newer is required; TLS 1.3 is preferred. Certificate validation is
  mandatory on the miner. The pool MUST NOT offer client-certificate
  authentication in v1.
- HTTP/1.1 upgrade and HTTP/2 extended CONNECT are both acceptable if the
  resulting WebSocket semantics are identical. The pool's edge terminates TLS;
  the pool service itself may speak cleartext HTTP inside the private network.
- Query parameters are not part of the protocol. Credentials MUST NOT appear in
  the URL, query string, or path.
- Miners SHOULD offer the WebSocket subprotocol `gpp.v1`. If offered, the pool
  MUST select it. If the pool selects a different subprotocol, the miner MUST
  close the connection and report a version error. Omitting the subprotocol is
  tolerated in v1 because version negotiation also occurs in `hello`.
- `permessage-deflate` MUST NOT be negotiated. MessagePack payloads are already
  compact, and compression is an avoidable memory and CPU amplification vector.

## 2. Frames

- Every WebSocket **data** frame MUST be binary. A text frame is a protocol
  violation: the receiver MUST close with code `1003` and MAY send no envelope.
- Exactly one MessagePack envelope is encoded per WebSocket message. A sender
  MUST NOT concatenate two envelopes in one frame, and MUST NOT split one
  envelope across two WebSocket messages. WebSocket fragmentation at the
  transport layer is allowed; the receiver reassembles before decoding, while
  enforcing the size limit on the accumulated payload.
- A frame that does not decode to exactly one MessagePack map, with no trailing
  bytes, is a protocol violation (`PROTOCOL_VIOLATION`, close `4004`).
- Control frames (RFC 6455 ping/pong/close) are not data and do not carry
  envelopes. See §5.

## 3. MessagePack profile

GPP/1 uses MessagePack with a restricted, deterministic profile:

| Rule | Requirement |
| --- | --- |
| Value types | nil, bool, integer, string, binary, array, map. |
| Floats | **Forbidden** in protocol fields. Scores, thresholds, hashrates, and amounts are decimal strings; timestamps and counters are integers. A float anywhere in an envelope is `INVALID_PAYLOAD` (or `PROTOCOL_VIOLATION` for the envelope itself). |
| Extension types | **Forbidden.** No `ext`, no timestamp extension. |
| Map keys | UTF-8 strings only. One map key per object. Numbers, binaries, or arrays as keys are a protocol violation. |
| Duplicate keys | Forbidden; `PROTOCOL_VIOLATION`. |
| Nil | Nil is not a substitute for an absent optional field. Optional fields are omitted. A field whose schema type is not nullable MUST NOT be nil. |
| Integers | Unsigned values MUST fit `uint64`; signed values MUST fit `int64`. Senders SHOULD use the shortest encoding. |
| Strings | Valid UTF-8. Invalid UTF-8 is `PROTOCOL_VIOLATION`. |
| Binary | MessagePack `bin` (`bin8`/`bin16`/`bin32`). Bytes are never hex or base64 on the wire. |
| Nesting | Maximum depth 8 (envelope root = depth 1). |
| Collections | Maximum 64 entries per map, 4096 entries per array, across all payloads. |

### 3.1 JSON projection

JSON Schema files in [`../schemas/`](../schemas/) describe the **logical** value
of each message, not its MessagePack byte layout:

- MessagePack `bin` is a base64 string (standard alphabet, with padding) in
  JSON.
- MessagePack integers are JSON numbers when within the IEEE-754 safe range and
  decimal strings otherwise (notably `nonce`, scores, thresholds, credit, and
  hashrates are strings in JSON). 32-byte values are base64 strings, never
  integers.
- MessagePack maps are JSON objects; absent optional fields are absent keys in
  both representations.

This projection is used for documentation, schema validation, and fixtures. The
wire is always MessagePack.

### 3.2 Canonical encoding (fixtures and reproducibility)

A sender SHOULD encode canonically; a receiver MUST accept any valid
MessagePack encoding allowed by §3, not only canonical bytes. Canonical
encoding is:

1. map keys sorted bytewise by their UTF-8 encoding, ascending;
2. shortest possible integer, string, binary, array, and map width;
3. no extension types, no floats, no nil for absent fields;
4. binary values use the `bin` family, never `str`;
5. no trailing bytes after the single root map.

Fixture `msgpack.hex` values are the canonical encoding of the accompanying
JSON projection. They exist so independent implementations can compare bytes,
not to force canonical bytes on the wire.

## 4. Size limits

The absolute maximum MessagePack envelope size is **262144 bytes (256 KiB)**.
A receiver MUST enforce the limit while accumulating a fragmented WebSocket
message, before allocating the full buffer. Exceeding the absolute limit is
`FRAME_TOO_LARGE`, close `1009`.

Per-type limits are lower and are checked after decoding the envelope header:

| `type` | Max envelope bytes | Rationale |
| --- | ---: | --- |
| `hello` | 8192 | Auth, version, capabilities, resume token. |
| `welcome` | 8192 | Session, limits, negotiated capabilities. |
| `epoch` | 4096 | Small state transition. |
| `job` | 262144 | Parent ANN and task metadata; artifacts are never inlined. |
| `job_cancel` | 2048 | Identifier and reason. |
| `difficulty` | 1024 | Two decimals. |
| `share` | 131072 | Nonce, solution bytes, optional hashrate. |
| `verdict` | 8192 | IDs, decimals, provider reference. |
| `hashrate` | 8192 | Window plus bounded device list. |
| `credit` | 2048 | Counters and decimals. |
| `stats` | 4096 | Aggregate counters. |
| `ping` | 256 | Nonce. |
| `pong` | 256 | Nonce and server time. |
| `error` | 8192 | Code, message, optional details. |
| `close` | 1024 | Code, reason, retry hint. |

Implementations MUST also enforce schema-level bounds (for example
`share.solution` exactly 32 bytes for bpp9000, `parent.ann` exactly 34,816 bytes, capability
list ≤ 32 entries) before processing.

## 5. Liveness: ping, pong, idle timeout

Two mechanisms coexist:

1. **RFC 6455 control ping/pong** is used for transport liveness. The pool
   sends a control ping every `welcome.heartbeat.intervalMs` (default 15000 ms,
   range 5000–60000). A miner MUST answer control pings automatically, as
   WebSocket libraries do.
2. **Application `ping`/`pong` envelopes** measure round-trip time and carry
   the sender's clock. Either side MAY send `ping`; the receiver MUST answer
   with `pong` carrying the same `nonce`. The pool sends an application `ping`
   at most once per heartbeat interval.

Timeouts:

- The pool closes an authenticated session with `HEARTBEAT_TIMEOUT` (`4006`) if
  no control pong **and** no data frame has been received for
  `heartbeat.timeoutMs` (default 45000 ms, MUST be at least
  `2 × intervalMs`).
- A miner that receives no control ping, no application `ping`/`pong`, and no
  other frame for `timeoutMs` SHOULD treat the connection as dead, close it
  locally, and reconnect with backoff.
- A miner MUST NOT send application `ping` more often than once per second.
  Excess pings are rate-limited (`RATE_LIMITED`).

Heartbeat values are negotiated by the pool in `welcome`; the miner cannot
change them in v1.

## 6. Ordering, concurrency, and delivery

- WebSocket preserves message order in each direction. The pool MUST send
  `welcome` before any other message for a session.
- A miner MUST NOT send `share` before it has received `welcome` and a `job`.
- A miner MAY have multiple shares in flight, up to
  `welcome.limits.maxInflightShares` (default 8). The limit is per session, not
  per job.
- A miner MUST NOT pipeline an unbounded number of application messages while
  the socket's send buffer is backed up. If `bufferedAmount` exceeds the
  implementation's high-water mark, it MUST wait for `drain` rather than queue.
- The pool MAY process shares concurrently, but verdict order is not
  guaranteed. Verdicts are correlated by `shareId`, never by arrival order.

## 7. Backpressure

Two layers apply:

- **Transport backpressure.** Each side respects the WebSocket send buffer and
  MUST NOT grow an unbounded queue. The pool SHOULD stop reading from a
  session that is flooding it, letting TCP backpressure propagate.
- **Protocol backpressure.** If a miner exceeds
  `limits.maxInflightShares`, or exceeds the share rate limit, the pool rejects
  the excess with `BACKPRESSURE` (retryable, `retryAfterMs`) or `RATE_LIMITED`
  (retryable). The pool MUST NOT accept a share it has not recorded and then
  drop it silently.

A `BACKPRESSURE` rejection is per share. It does not close the connection.
Repeated abuse after `BACKPRESSURE` (for example continuing to send at the same
rate) escalates to `RATE_LIMITED` and then to close `4005`.

## 8. Close procedure and close codes

Application-level and WebSocket-level close are paired:

1. The closing side sends a `close` envelope with `payload.code`.
2. It then sends a WebSocket Close frame with the **same** numeric code and a
   short reason.
3. It waits up to 2 seconds for the peer's Close frame, then aborts the TCP
   connection.

The side that receives a `close` envelope MUST stop sending new application
messages, SHOULD finish sending already-queued verdicts only if the close is
graceful (`1000`), and MUST echo the WebSocket Close frame.

Application close codes:

| Code | Name | Meaning | Reconnect? |
| ---: | --- | --- | --- |
| `1000` | Normal | Session ended normally (for example miner shutdown). | Depends on miner. |
| `1001` | Going away | Pool edge is restarting or draining without a protocol error. | Yes, after `reconnectAfterMs`. |
| `1003` | Unsupported data | Text frame or unsupported WebSocket subprotocol. | No, fix the client. |
| `1009` | Message too big | Absolute frame limit exceeded. | No, fix the client. |
| `1013` | Try again later | Temporary edge or capacity condition. | Yes, with backoff. |
| `4000` | `AUTH_REQUIRED` | No rig token supplied, or no `hello` within the handshake timeout. | No, create or install a rig credential first. |
| `4001` | `AUTH_INVALID` | Rig token rejected (`AUTH_INVALID` or `AUTH_FORBIDDEN`). | No, replace the rig credential or fix access. |
| `4002` | `AUTH_EXPIRED` | Reserved for a pool session lifetime policy. Rig tokens do not expire by default. | No, reconnect with a fresh `hello` when the pool applies the policy. |
| `4003` | `VERSION_UNSUPPORTED` | Envelope major or protocol version unsupported. | No, upgrade client. |
| `4004` | `PROTOCOL_VIOLATION` | Malformed frame, duplicate keys, bad envelope, unknown required behavior. | No. |
| `4005` | `RATE_LIMITED` | Session exceeded a hard rate limit. | Yes, after backoff. |
| `4006` | `HEARTBEAT_TIMEOUT` | Peer stopped answering liveness checks. | Yes, with backoff. |
| `4007` | `SESSION_REPLACED` | Another connection authenticated or resumed this session. | No, unless it is the new connection. |
| `4008` | `RESUME_UNKNOWN` | Resume token unknown, expired, or already used. | Yes, fresh `hello` without resume. |
| `4009` | `SERVER_DRAINING` | Pool is shutting down for maintenance. | Yes, after `reconnectAfterMs`. |
| `4010` | `PROVIDER_UNAVAILABLE` | Provider outage makes new work impossible. | Yes, with backoff. |
| `4011` | `SERVER_OVERLOADED` | Admission control rejected the session. | Yes, with backoff. |
| `4012` | `SESSION_EXPIRED` | Session lifetime or idle policy exceeded. | Yes, fresh `hello`. |

Only the codes above may be used in a `close` payload. Standard codes that are
not listed (for example `1002`) are not GPP/1 application codes; a WebSocket
library may still emit them for transport-level failures, in which case no
`close` envelope is possible.

## 9. Reconnect and backoff

Unless the close code says otherwise, a miner reconnects with exponential
backoff: base 1 second, factor 2, cap 60 seconds, full jitter (random between 0
and the computed delay). It SHOULD honor `reconnectAfterMs` when present as a
lower bound.

Authentication and version errors are terminal: retrying the same token or the
same protocol version cannot succeed. The miner must re-authenticate or upgrade
before reconnecting. `RESUME_UNKNOWN` is not terminal: the miner discards the
resume token and performs a fresh `hello` (no `resume` object).

## 10. Optional future transport bindings

GPP/1 is WSS-only. Future bindings may be specified in a minor or major release
without changing the envelope or message semantics:

- a WebTransport (HTTP/3) binding, selected by URL scheme `https` and a
  capability;
- an HTTP request/response plus SSE binding for restrictive networks, with the
  same envelope bytes and explicit resume because responses are not full
  duplex;
- local bindings between a miner and its scoring library or worker. Those are
  **not** GPP/1 sessions and MUST NOT reuse the `/gpp/v1` endpoint or the rig
  token auth rules.

Any future binding MUST preserve: one envelope per transport message, the
MessagePack profile, version/capability negotiation, share idempotency,
typed errors, and close semantics. A binding that cannot preserve these is a
new protocol, not a binding.
