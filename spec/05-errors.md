# 05: Errors, Close Codes, and Degraded Modes

Status: normative.

## 1. Error model

GPP/1 distinguishes:

- **Fatal errors**: the connection cannot continue. The pool sends `error`,
  then `close`, then the WebSocket Close frame. Auth, version, framing, and
  protocol-shape failures are fatal.
- **Message errors**: one message is rejected; the session continues. Invalid
  payloads, unknown types, stale jobs, duplicate shares, and backpressure are
  message errors.
- **Warnings**: machine-visible but not failures. `CLOCK_SKEW` is the only
  warning in v1.

An error payload always carries `code`, `message`, and `retryable`. `ref`, when
present, is the envelope `id` of the offending message. `retryAfterMs`, when
present, is the minimum delay before retrying. `message` is human-readable and
unstable; clients MUST branch on `code`.

`retryable: true` means the **same operation** may succeed later without
changing its meaning. It does not mean "resend immediately", and it does not
mean a stale job becomes current. A client honors `retryAfterMs` when present
and otherwise applies exponential backoff.

## 2. Stable error codes

Codes are stable within major version 1. They are never renamed or reused. New
codes may be added in a minor release; clients MUST map unknown codes to a
generic non-fatal error and MUST NOT crash.

`Close` is the WebSocket close code normally paired with the error. `n/a` means
the error is non-fatal and does not close the connection. `Retry` is the
default `retryable` value; individual messages may set it explicitly, but MUST
NOT claim retryability where the table says terminal.

### 2.1 Authentication, version, and protocol

| Code | Close | Retry | Meaning | Client behavior |
| --- | ---: | --- | --- | --- |
| `AUTH_REQUIRED` | 4000 | no | No `rigToken` in `hello`, or no `hello` within the handshake timeout. | Install or create a rig credential, then reconnect. |
| `AUTH_INVALID` | 4001 | no | Rig token malformed, unknown, revoked, or account disabled. | Rotate the rig or fix access; do not retry the same token. |
| `AUTH_EXPIRED` | 4002 | no | Pool session lifetime policy expired. Rig tokens do not expire by default. | Reconnect with a fresh `hello`. |
| `AUTH_FORBIDDEN` | 4001 | no | Valid rig token, but no pool access (tenant/assignment). | Fix account state; do not hammer. |
| `VERSION_UNSUPPORTED` | 4003 | no | Envelope `v` or `protocolVersion` major unsupported, or prerelease version. | Upgrade or downgrade the miner. |
| `CAPABILITY_UNSUPPORTED` | n/a | no | Message or field belongs to a capability not granted. | Stop sending that feature; continue baseline. |
| `PROTOCOL_VIOLATION` | 4004 | no | Malformed frame, duplicate map keys, bad envelope, extra `hello`, data before `hello`. | Fix the client; do not retry blindly. |
| `FRAME_TOO_LARGE` | 1009 | no | Absolute 262144-byte limit exceeded. | Fix the client; never send oversized frames. |
| `UNKNOWN_TYPE` | n/a | no | Envelope `type` is not in the registry. | Ignore the message; do not guess semantics. |
| `INVALID_PAYLOAD` | n/a | no | Payload fails schema or semantic constraints. | Fix the message. For a share, it was not recorded. |
| `RATE_LIMITED` | 4005 | yes | Per-session rate limit exceeded. | Back off; honor `retryAfterMs`. Repeated abuse closes. |
| `BACKPRESSURE` | n/a | yes | In-flight share limit or send queue exceeded. | Reduce concurrency; retry after delay. |
| `CLOCK_SKEW` | n/a | no | Sender clock differs from pool by > 120 s. | Log a warning; correct NTP. Session continues. |
| `RESUME_UNKNOWN` | 4008 | yes | Resume token unknown, expired, or already used. | Reconnect with a fresh `hello` and no `resume`. |
| `SESSION_REPLACED` | 4007 | no | Another connection took over this session. | Stop; do not fight the new connection. |
| `SESSION_EXPIRED` | 4012 | yes | Session lifetime/idle policy exceeded. | Fresh `hello`, possibly with resume. |

### 2.2 Jobs and shares

| Code | Close | Retry | Meaning | Client behavior |
| --- | ---: | --- | --- | --- |
| `JOB_UNKNOWN` | n/a | no | `jobId` unknown to this session/pool. | Drop the share; wait for the current job. |
| `JOB_STALE` | n/a | no | Job retired, epoch changed, or anchor superseded. | Stop the job; use the latest job/job_cancel. |
| `JOB_EXPIRED` | n/a | no | Job deadline passed before cancellation. | Stop the job. |
| `JOB_CANCELLED` | n/a | no | Job explicitly cancelled. | Stop; follow `job_cancel`. |
| `DEADLINE_PASSED` | n/a | no | Share received after `deadline + grace`. | Do not resubmit; tighten scheduling. |
| `NONCE_OUT_OF_RANGE` | n/a | no | Search-index hint (`share.nonce`) outside the job's inclusive range. | Fix hint partitioning. |
| `SHARE_INVALID` | n/a | no | Solution shape or content invalid; scorer refused. | Fix miner; this share gets no credit. |
| `SHARE_DUPLICATE` | n/a | no | A different `shareId` submits an already-used `(jobId, solution)` work claim. | Stop duplicate work claims. |
| `ANCHOR_MISMATCH` | n/a | no | Solution does not bind to the job's anchor. | Discard the share; check job inputs. |
| `ARTIFACT_MISSING` | n/a | no | Job references an artifact that cannot be fetched/verified by the pool. | Stop the job; wait for a replacement. |
| `ARTIFACT_HASH_MISMATCH` | n/a | no | Downloaded artifact failed size/SHA-256 verification. | Discard artifact; do not score from it. |
| `SCORE_ABOVE_THRESHOLD` | n/a | no | A shift-0 share's error count is above `thresholds.pool` (the frame-0 floor). | Expected rejection; keep mining. |
| `SHIFT_UNAVAILABLE` | n/a | no | Diagnostic reason: the local scorer or provider snapshot did not supply a child shift or shift limit. Not sent as a standalone wire error in v1; the pool returns retryable `SCORER_UNAVAILABLE` instead. | Resend the same `shareId` after the delay. |
| `SHIFT_ABOVE_LIMIT` | n/a | no | Child shift exceeds the anchor's task-data shift limit. | Stop that branch; wait for a higher limit. |
| `PARENT_RATING_UNAVAILABLE` | n/a | no | Diagnostic reason: the parent could not be re-rated on the child's task data. Not sent as a standalone wire error in v1; the pool returns retryable `SCORER_UNAVAILABLE` instead. | Resend the same `shareId` after the delay; never fall back to the recorded parent score. |
| `PARENT_NOT_BEATEN` | n/a | no | Child does not strictly beat its parent on the same task data. | No submission; work a better branch. |
| `PROVIDER_REJECTED` | n/a | no | Provider rejected the solution. | No credit; do not resubmit. |
| `PROVIDER_STALE` | n/a | no | Provider reports the solution as stale. | No credit; stop that work. |
| `PROVIDER_UNCOMMITTED` | n/a | no | Provider accepted a solution that never acquired an on-chain commit within the reconciliation window. | No credit; final history is not rewritten if it commits later. |

### 2.3 Provider and server health

| Code | Close | Retry | Meaning | Client behavior |
| --- | ---: | --- | --- | --- |
| `PROVIDER_UNAVAILABLE` | n/a (MAY close `4010`) | yes | Provider is unreachable; no new jobs or verdicts. The pool MAY close `4010` when the session cannot be served. | Keep session if open; back off; do not fabricate work. |
| `PROVIDER_DEGRADED` | n/a | yes | Provider reachable but delayed/partial. | Continue only on pool-issued jobs; verdicts may lag. |
| `PROVIDER_TIMEOUT` | n/a | yes | A provider call timed out. | Treat as degraded; retry server-side. |
| `SCORER_UNAVAILABLE` | n/a | yes | Scorer unavailable, or its result omits an input needed to prove acceptance; share was not recorded. | Resend the same `shareId` after `retryAfterMs`. |
| `SERVER_OVERLOADED` | 4011 | yes | Admission control rejected the connection. | Back off with jitter. |
| `SERVER_DRAINING` | 4009 | yes | Pool is shutting down or draining. | Reconnect after `reconnectAfterMs`. |
| `HEARTBEAT_TIMEOUT` | 4006 | yes | Peer missed liveness deadlines. | Reconnect with backoff and resume. |
| `INTERNAL` | n/a | yes | Unexpected pool error; no side effect assumed. | Back off; report with `ref` if available. |

## 3. Close codes

The authoritative close-code registry is in
[`01-transport.md`](01-transport.md) §8. Rules:

- A `close` payload MUST carry one of the registered codes and the paired
  WebSocket Close frame MUST use the same code.
- Code `1000` means an intentional, normal end. Code `1001`, `1013`, `4009`,
  `4010`, and `4011` invite reconnection after the indicated delay.
- `4001` is used for both `AUTH_INVALID` and `AUTH_FORBIDDEN`; the preceding
  `error.code` disambiguates.
- `1003` (text frame/subprotocol) and `1009` (oversized) are terminal for the
  connection. A miner that receives either must be fixed, not retried.
- A WebSocket Close frame without a prior `close` envelope is a transport
  failure; apply the same trust rules to the code, but do not expect a
  reason.
- Unknown application codes (`4000`–`4999`) must be treated as
  `PROTOCOL_VIOLATION` for retry purposes: log and do not reconnect in a tight
  loop.

## 4. Backoff

For every retryable operation and every reconnect:

```
delay = min(cap, base * 2^attempt)
sleep = random(0, delay)            // full jitter
sleep = max(sleep, retryAfterMs)    // server hint is a lower bound
```

Defaults: `base = 1s`, `cap = 60s` for reconnects; `base = 250ms`, `cap = 10s`
for message-level retries. `retryAfterMs` is clamped to 1 hour. A client MUST
reset its attempt counter after a successful `welcome` or after a successful
operation of the same class.

Permanent failures (auth, version, protocol shape) MUST NOT be retried. A
client that keeps retrying `AUTH_INVALID` is subject to edge rate limiting.

## 5. Provider states

The pool tracks provider health server-side and projects it onto GPP/1. The
miner never sees provider URLs, credentials, or raw provider error bodies.

| Provider state | Pool behavior | GPP/1 signal | Miner behavior |
| --- | --- | --- | --- |
| **Operational** | Normal assignments, anchors, verdicts. | Normal traffic. | Mine. |
| **Degraded** | Assignments may still flow; solution verdicts/anchors are delayed or partially available. Existing shares stay pending. New jobs are issued only if anchor/task are confirmed. | `PROVIDER_DEGRADED` error (retryable), fewer/no new jobs, delayed verdicts. | Keep the session; finish valid jobs; do not invent work; expect verdict lag. |
| **Unavailable** | No assignments, anchors, task data, or verdicts. Pool cancels or withholds jobs and keeps accepted shares pending. | `PROVIDER_UNAVAILABLE` error; possibly `job_cancel`; close `4010` if the session cannot be served. | Stop hashing when no job is current; keep retrying with backoff; credit is never fabricated. |
| **Recovering** | Reconciles anchors, tasks, submissions, and verdicts; replays pending verdicts. | Normal traffic resumes; delayed verdicts arrive. | Deduplicate by `shareId`; final verdicts win. |

Hard rules:

1. The pool MUST NOT issue a job without a provider-confirmed anchor, parent,
   and task descriptor.
2. The pool MUST NOT finalize a provider-pending accepted share as rejected
   solely because the provider is unavailable.
3. The pool MUST NOT credit a share without a provider acceptance, and MUST NOT
   fix final credit until the solution has an on-chain commit or an explicit
   epoch-close reconciliation confirms the accepted set.
4. A miner MUST NOT treat `PROVIDER_UNAVAILABLE`/`PROVIDER_DEGRADED` as a
   reason to submit shares for a job it no longer has, or to reuse solutions.
5. Provider error text, vendor names, hostnames, and credentials MUST NOT be
   forwarded in `error.message` or `details`.

## 6. Scorer failure

The scorer is mandatory for acceptance:

- If the scorer is unavailable, the pool MUST NOT accept the share and MUST NOT
  record it. It returns `SCORER_UNAVAILABLE` with `retryable: true` and
  `retryAfterMs`.
- A scorer result that omits the child shift, or omits the parent re-rated on
  the child's task data, is an unavailable acceptance input. The pool MUST
  treat it exactly like scorer unavailability: no record, no verdict, and
  retryable `SCORER_UNAVAILABLE`. It MUST NOT reject the share on those grounds
  and MUST NOT accept it from the recorded parent score.
- The miner MAY resend the same `shareId` after the delay; because the share
  was not recorded, this is not a duplicate.
- If the scorer returns an invalid or non-numeric result, the pool treats it as
  `SHARE_INVALID` for that share and logs an internal incident. It MUST NOT
  guess a score.
- A scorer crash must not close miner sessions; it degrades share acceptance
  only.

## 7. Error handling rules for receivers

- Validate `code`, `message`, and `retryable`; ignore unknown `details` keys.
- Match `ref` against the `id` of a message you sent to attribute the error.
  Do not assume `ref` is present for handshake failures.
- Never retry a message with `retryable: false`. "Try a different job" is a new
  operation, not a retry.
- Never convert an error into a verdict or credit. Only `verdict` fixes a
  share's outcome.
- On a fatal error, wait for the paired `close`/WebSocket close, then follow
  the close code.
- Log `code`, `ref`, and `retryAfterMs`; do not log `auth.rigToken`, ANN bytes,
  solution bytes, or full artifact URLs with signatures.
- Unknown error codes: log once, treat as non-fatal unless a close follows.

## 8. Error precedence

When multiple problems apply, the pool reports the first in this order:

1. transport/envelope validity (`PROTOCOL_VIOLATION`, `FRAME_TOO_LARGE`);
2. authentication/session state;
3. version/capability;
4. payload schema;
5. idempotency (`shareId` replay or idempotency-key misuse);
6. job existence;
7. currency and deadline;
8. bounds and shape (nonce-hint range, solution length);
9. solution uniqueness (`(jobId, sha256(solution))`);
10. anchor binding;
11. scorer availability and result;
12. depth gate (frame-0 floor, shift limit, parent not beaten);
13. provider result.

The ordering is normative because it determines whether a share is recorded,
whether a retry can reuse the same `shareId`, and whether an error is fatal.
For example, a duplicate `shareId` is resolved before job and deadline checks:
a retransmission after the deadline, or after the job was retired, still
returns the stored verdict, because the work was received in time and the
verdict already exists.
