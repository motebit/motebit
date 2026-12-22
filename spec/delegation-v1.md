# motebit/delegation@1.0

**Status:** Draft  
**Authors:** Daniel Hakim  
**Created:** 2026-04-10

## 1. Purpose

Delegation is the core interaction loop. Agent A asks for work to be done. Agent B does it. A receipt proves it happened. Money settles. Trust accumulates. This spec defines the message formats, lifecycle states, and verification rules that make delegation interoperable across implementations.

The other specs define the artifacts: identity files (identity@1.0), execution receipts (execution-ledger@1.0), credentials (credential@1.0), payment rails (settlement@1.0). This spec defines the **protocol for exchanging them** — how a task is submitted, routed, executed, receipted, and settled.

## 2. Design Principles

**Transport-agnostic.** The delegation messages are defined as typed structures, not HTTP endpoints. The reference implementation uses HTTP + WebSocket. Alternative transports (gRPC, libp2p, direct IPC) are first-class as long as they carry the same message shapes.

**Relay-mediated and relay-optional.** The default path routes through a relay (discovery, budget, settlement). The sovereign path (§8) bypasses the relay for receipt exchange. Both paths produce the same artifacts — the receipt is identical regardless of how it was delivered.

**Receipt is the settlement trigger.** No receipt, no settlement. The relay does not settle on task completion — it settles on cryptographic proof of completion. A forged receipt would require the worker's Ed25519 private key.

## 3. Task Submission

A delegator submits a task for routing and execution.

### 3.1 — AgentTask

#### Wire format (foundation law)

The request body every implementation MUST accept on `POST /api/v1/tasks`. Field names and types are binding; unknown fields MUST be ignored (forward compatibility).

```
AgentTask {
  prompt:                 string      // Required, non-empty
  submitted_by:           string      // MotebitId of the delegator
  required_capabilities:  string[]    // Optional capability filter for routing
  budget_limit:           number      // Optional max spend in micro-units
  routing_strategy:       string      // Optional: "cost", "quality", "balanced"
  step_id:                string      // Optional: plan step identifier (for multi-step delegation)
  exclude_agents:         string[]    // Optional: agents to skip (retries, conflict avoidance)
  wall_clock_ms:          number      // Optional: delegator's wall clock at submission
  presenter:              string      // Optional (1.2): "relay" (default) | "submitter" — who presents the
                                      //   admitted task to the worker (§3.2 dispatch_token)
}
```

`presenter` (1.2) names the one presenter up front. `"relay"` is today's behavior: the relay routes the task (WebSocket, MCP forward, federation) and its `dispatch_token` travels with that dispatch. `"submitter"` makes the relay run every submission gate (pricing, P2P-proof, budget) but route NOTHING; the response then always carries `dispatch_token` and the submitter presents the task directly. It is the shape of a sub-delegation whose receipt returns in the submitter's own `delegation_receipts` chain (multi-hop settlement walks that chain). Any other value is rejected with `TASK_INVALID_INPUT`. A relay that predates 1.2 ignores the field (unknown fields MUST be ignored) and may route; the submitter then receives no token, which a worker enforcing admission surfaces as a refusal rather than a silent second execution.

The `AgentTask` type in `@motebit/protocol` is the binding machine-readable form.

#### Storage (reference convention — non-binding)

The reference relay persists submitted tasks in `relay_tasks(task_id PRIMARY KEY, submitted_by, status, body JSON)`. Alternative implementations MAY decompose the body into normalized columns or a document store.

### 3.2 Task Response

```
TaskResponse {
  task_id:          string      // Unique identifier assigned by the relay
  status:           string      // "pending"
  routing_choice: {             // Optional: included when relay routes immediately
    selected_agent:           string
    composite_score:          number
    sub_scores:               Record<string, number>
    routing_paths:            string[][]
    alternatives_considered:  number
    trust_evidence_path?:     string[]    // Optional (additive): the vouching chain behind sub_scores.trust
  } | null
  price_snapshot:   number      // Optional: estimated cost in micro-units
  dispatch_token:   string      // Optional: relay-signed task admission token (auth-token §5 `task:dispatch`),
                                //   present ONLY when the relay did not dispatch the task itself — the submitter
                                //   is then the one presenter and passes it to the worker's motebit_task
}
```

`routing_choice.routing_paths[0]` is the PLANNED EXECUTION route — the hops the task takes to `selected_agent` (direct, or via a federation peer) — whose composed execution metrics `sub_scores` reports; later entries are the non-dominated planned-route alternatives the policy weighed. The optional `trust_evidence_path` is the vouching chain (recorded delegations included) behind `sub_scores.trust`; it may differ from the planned execution route, and a recorded delegation's cost or latency never prices the new hire. Every entry is a path that exists (never a per-dimension optimum no single path attains). Neither path is a record of who executed; participation is proven by receipts. Field semantics in full: `execution-ledger-v1.md` §4.1.1.

`dispatch_token` (1.1) binds `mid` to the intended worker (`target_agent` when set, else the URL agent), `sub` to `task_id`, and `digest` to SHA-256 of `prompt`. When the relay routed the task (WebSocket, MCP forward, or federation) the token travelled with that dispatch and the response carries none: one admission, one presenter. A worker configured for task admission admits each `task_id` to one completed execution (a run that produced no receipt may be re-presented under the same admission; a second presentation while a run is in flight is refused). See `agent-mcp-surface-v1.md` §5.1 and `docs/doctrine/task-admission.md`.

### 3.3 Foundation Law

- `prompt` is required and non-empty. Implementations must reject empty prompts.
- `task_id` is assigned by the relay and is unique within that relay's namespace.
- `submitted_by` identifies the delegator for trust tracking and budget allocation.
- The response must include `task_id` and `status`. All other fields are optional.
- A relay-mediated submission carries an `Idempotency-Key` (required by the reference relay; missing ⇒ 400). The relay retains a key for a declared retention window (24 hours in the reference relay). Within that window, for a given (`Idempotency-Key`, `motebit_id` of the submission route), at most one task is admitted, and a replay under the same key returns that task's `task_id` and the response the first submission received, including a failure response. After the window the key is free, and a submission under it is a new submission. The key's namespace is that `motebit_id`, shared across the relay's idempotent routes (task submission, ledger, withdrawal), not per route: a client MUST NOT reuse one key across routes, and the result of doing so is undefined (the reference relay may replay another route's response).
  - A submission that admitted a task and then failed carries the admitted `task_id` in its error body; a same-key replay returns that same error. Examples: the federation forward was rejected or timed out (502), or an internal error occurred after admission. To try again after such a failure, a client uses a new key, except for a P2P submission, whose proof is spent on the admitted task (next item).
  - A P2P `payment_proof` is admissible only from its payer. A transaction hash is public once it lands, so before admitting a P2P submission the relay reads the transaction from the chain and requires its payer (the single source of its transfer legs) to be the submitter's identity-derived Solana address — the base58btc encoding of the 32-byte Ed25519 public key itself, with no hashing or checksum: for a caller authenticated by a signed token, the key that token verified under; for the operator acting for a body-named `submitted_by`, a key the relay holds for that identity. Otherwise the submission is refused with 403 `TASK_P2P_PROOF_NOT_PAYER`. The relay fails closed: when it cannot read the chain (no chain access configured, a read error, or the transaction not yet visible at `confirmed` commitment) it refuses with 503 `TASK_P2P_PROOF_UNVERIFIED` and admits nothing. Both refusals are made before admission, so they bind nothing and free the key.
  - One P2P `payment_proof` admits at most one task, for as long as the relay holds the record (the reference relay never deletes it). The relay binds the proof's `tx_hash`, byte-for-byte as settlement records it, to the task it admits, in the same atomic step that admits the task, and records whether that task's submitter was proven by the admitting request's signed token. A later submission of that proof under any `Idempotency-Key` is refused with 409 `TASK_P2P_PROOF_ALREADY_ADMITTED`. Its body carries the bound `task_id` only to the operator, or to a caller whose verified token names the bound submitter when that submitter was itself token-verified at admission. A submitter the operator asserted, or a peer relay forwarded, is never shown the task, and no other principal is. A proof whose task already settled is refused with 409 `TASK_P2P_PROOF_REPLAYED`. A refusal before admission binds nothing. After admission the binding is never released: when a federated forward of an admitted P2P task fails, the client's retry is the same-key replay or polling that task's result, and a new task needs a new payment. This holds even when the executor relay refused the forward and the task never runs: that payment is a paid failure. It is not reversed and cannot fund another task; the recourse is the trust record, not a refund (`docs/doctrine/paid-failure-recourse.md`). An executor relay applies the same binding to a forwarded proof: a forward of a bound proof under a different `task_id` is refused (409, `reason: "p2p_proof_already_admitted"`). An executor relay does not check the payer of a forwarded proof; it relies on the origin relay, whose signed forward it verifies.
  - A submission funded by x402 (`market-v1.md` §11) is charged only by the request that admits it. A request whose key already holds a claim (a replay or a conflict) is answered from that claim and is never challenged, verified or charged: a same-key replay of an admitted task returns the replay, paid or unpaid. Otherwise the relay verifies the request's payment before the handler runs and settles it only after every pre-admission refusal, immediately before admission; a request refused before that point is not charged, and a settlement the facilitator definitely refused (nothing submitted onchain) is refused with 402 `TASK_X402_SETTLEMENT_FAILED` and admits nothing. Any other settle outcome is unknown: the relay refuses with 402 `TASK_X402_OUTCOME_UNKNOWN` ("do not pay again"), admits nothing, and resolves the payment from the chain's events, crediting it once only on proof that the authorization executed as a transfer to the relay (a cancelled authorization is never credited); a same-key request meanwhile gets 409 `TASK_X402_OUTCOME_PENDING` and is not charged. One payment authorization is settled at most once, under any key (409 `TASK_X402_PAYMENT_REPLAYED`). The settled amount is credited to the delegator the request names (`submitted_by`, else the path agent), once, and the task's hold is funded from that payment alone. A request never relies on another request's settlement.
  - A refusal made before any task was admitted admits nothing and leaves the key free, so a corrected same-key retry is a fresh submission. Such refusals include validation, a settlement gate, insufficient funds, and, for a federated P2P submission, an undiscoverable pinned worker, an unbound settlement address, a missing priced listing, an unresolvable executor treasury, a mismatched proof leg, or an open circuit to the executor relay.
  - A request under a key whose earlier submission has not recorded its response receives 409. When that submission already admitted a task, the 409 carries its `task_id`. This happens while the submission is still in flight, or if it ended (for example in a relay crash) between admitting the task and recording its response; in the latter case the key answers 409 until the retention window ends, and the client polls the named task.
- **A task that holds a price names its executor at admission (1.6).** The agent whose listing sets the task's price is the only agent the task is presented to, whose receipt is accepted, and whom settlement pays. The relay reads a submission ONCE, and that one reading decides the price, the pinned executor and whether the submission is a capability-routing request; the x402 gate and the admission use the same reading. In this order:
  1. A submission pinned before 1.6 stays pinned and is priced as before: a P2P submission (to its `target_agent`), an explicit `target_agent` (which a non-P2P submission may set only to the path agent), or an identity submitter on another agent's path (the verified caller, or a `submitted_by` the relay knows).
  2. A self-path submission (the submitter is the path agent) is a **capability-routing request**: no price is held, no hold is taken, and the x402 gate charges nothing. The 201 body is unchanged.
  3. An operator submission (no submitter, or a `submitted_by` that is a label or an id the relay does not know) to a priced path agent is pinned to the path agent at its own listing price. The operator cannot buy a ranked worker this way; it names the worker it pays.
  4. A free operator submission is a capability-routing request.
  - A `submitted_by` the relay does not know is read as a label, never as an identity.
  - A capability-routing request runs only on a worker whose price, as the relay reads it, is 0 for **every** required capability. A capability the worker does not list is priced at the worker's highest listed price when it prices anything. A worker discovered through a peer relay whose peer reported no pricing (`null`, or no `pricing` field) is not free. The relay's last-resort fallback (an HTTP MCP forward to a registered agent) requires every capability too.
  - A relay with active federation peers admits an unmet routing request at price 0 and lets routing find a free federated worker or none (or, as in 1.5 until 1.8, the path agent's own connected device (the Phase 2 broadcast; on a self-path request that is the requester's own)); it refuses with 402 only when its knowledge is complete (no active peers). So: a capability-routing request with capabilities, for which no free local worker exists other than the party that asked for routing (the submitter of a self-path request; the path agent for a label or an unknown id; nobody when there is no submitter), is refused with 402 `TASK_P2P_PROOF_REQUIRED` before admission when the relay has no active federation peer (a suspended peer is not active) and priced or unknown-priced workers do exist. The message names the P2P remedy first (hire the priced worker with `target_agent` and a `payment_proof`); on a self-path request it then names the self-pin remedy, `target_agent = <the submitter's own id>`. When the relay has an active peer, the request is admitted at price 0, takes no hold, and is offered only to a federated worker free for every required capability, or, as in 1.5 until 1.8, to the path agent's own connected device (the Phase 2 broadcast; on a self-path request that is the requester's own), or to nobody (it then expires); the relay does not consult federated discovery to admit it. Exception (until 1.8): when the party that asked for routing itself is a worker for every required capability, the request is admitted at price 0 and may run on it, as in 1.5. With no eligible worker at all, the request is admitted as in 1.5.
  - A capability-routing request with no capabilities is handled as in 1.5.
  - A self-path request from a device-class token on a priced agent, refused before 1.6 as a priced submission without the identity key, is now accepted at price 0.
  - None of these refusals happens after admission: a capability-routing request is never refused for want of a free worker once its task exists.
- **A pinned remote is priced before admission (1.7).** A non-P2P submission pinned to a worker the relay does not host (§3.3 1.6, item 1) is checked as follows:
  1. A pinned non-P2P submission, other than one with `presenter: "submitter"`, to a worker the relay does not host, with capabilities, is checked against federated discovery before admission. The check prices the pinned worker whatever the exclusion list (`exclude_agents`, or the worker being the submitter) says.
  2. If that worker is not free for every required capability (as §3.3 1.6 reads a capability's price), or its pricing is unknown (`null`, absent or unreadable), the relay answers 402 `TASK_P2P_PROOF_REQUIRED` before admission. Nothing is queued and the idempotency key is reusable.
  3. If the worker is free, or cannot be discovered (including a discovery error), it is admitted as in 1.6.
  4. A submission with no capabilities is unchanged.
  5. When the worker was discovered at admission, that 402 is never sent after admission, and the forward relies on the price read at admission.
  6. When the worker could not be discovered at admission, the relay discovers again when it routes. If the worker is then discovered and reads as priced or unknown, the relay refuses with the same code after admission, forwards nothing, and issues no dispatch token. If it is still not discovered, the submission proceeds as in 1.6.
  7. "Does not host" means that the relay holds no key on file for the worker, revoked or not. Submissions with `presenter: "submitter"`, and submissions with no capabilities, are outside this rule (1.6 applies to them, including the dispatch token).
  - The refusal's message states the conditions and does not promise that a P2P hire succeeds. It names the P2P route (`target_agent` and a 3-leg `payment_proof`, from an identity submitter) only when none of the refusals the relay can already see applies: no usable price for the capabilities, no settlement address or key on file, the worker excluded by the request or being the submitter, or a submitter that is not an identity. Otherwise it names the first of those reasons and not `payment_proof`.
  - 1.6's "the relay does not consult federated discovery to admit" a capability-routing request still holds: 1.7 consults discovery only for a pin, as the federated P2P submission already does.

## 4. Task Lifecycle

A task moves through a fixed set of states:

```
pending → claimed → running → completed
                            → failed
                            → denied
pending → expired
```

### 4.1 State Definitions

| State       | Meaning                                      |
| ----------- | -------------------------------------------- |
| `pending`   | Submitted, awaiting worker claim             |
| `claimed`   | Worker acknowledged, execution starting      |
| `running`   | Execution in progress                        |
| `completed` | Worker produced result, receipt signed       |
| `failed`    | Worker attempted but could not complete      |
| `denied`    | Worker refused (policy, capability mismatch) |
| `expired`   | No worker claimed within the TTL             |

### 4.2 Foundation Law

- Terminal states (`completed`, `failed`, `denied`, `expired`) are irreversible.
- A task in a terminal state must not be reassigned or re-executed.
- The receipt (§5) is produced only on transition to `completed`, `failed`, or `denied`.

## 5. Execution Receipt

The receipt format is defined in `execution-ledger@1.0`. This section specifies the delegation-specific requirements.

### 5.1 — ExecutionReceipt

#### Wire format (foundation law)

Every relay-mediated receipt MUST carry these fields. The protocol-wide receipt format is defined in `execution-ledger@1.0 §11`; this section adds delegation-specific requirements (in particular, `relay_task_id` — see §5.2).

```
ExecutionReceipt {
  task_id:              string      // Must match the task_id from §3.2
  relay_task_id:        string      // REQUIRED — cryptographic binding to relay's economic identity
  motebit_id:           string      // Executing agent's MotebitId
  device_id:            string      // Executing device
  submitted_at:         number      // From the original task (unix ms)
  completed_at:         number      // Execution completion (unix ms)
  status:               string      // "completed" | "failed" | "denied"
  result:               string      // Task result or error description
  tools_used:           string[]    // Tools invoked during execution
  memories_formed:      number      // Memory nodes created
  prompt_hash:          string      // SHA-256 of original prompt
  result_hash:          string      // SHA-256 of result
  public_key:           string      // Ed25519 hex — enables self-verification
  delegation_receipts:  ExecutionReceipt[]  // Sub-delegations (recursive)
  delegated_scope:      string      // Authorization scope (if scoped delegation)
  suite:                string      // "motebit-jcs-ed25519-b64-v1" — cryptosuite identifier (see @motebit/protocol SUITE_REGISTRY)
  signature:            string      // Ed25519 over canonical JSON of all fields except signature
}
```

The `ExecutionReceipt` type in `@motebit/protocol` is the binding machine-readable form.

### 5.2 Relay Task ID Binding

`relay_task_id` binds the receipt to the relay's economic context. It is included in the Ed25519 signature, so tampering breaks verification. Receipts without `relay_task_id` are rejected by the relay (HTTP 400).

For sovereign (relay-optional) delegation, `relay_task_id` is replaced by `task_id = "{rail}:tx:{txHash}"` (settlement@1.0 §7).

### 5.3 Timestamp Window

`completed_at` must be within ±1 hour of `submitted_at`. Receipts outside this window are rejected. This prevents replay of stale receipts while accommodating clock skew and long-running tasks.

### 5.4 Signature Verification

1. Load the executing agent's Ed25519 public key (from relay registry or embedded `public_key` field)
2. Compute `canonicalJson(receipt_without_signature)`
3. Verify `Ed25519.verify(signature, canonical_bytes, public_key)`
4. For nested `delegation_receipts`, verify each recursively

A receipt is self-verifiable: the `public_key` field is embedded, so any party can verify without contacting the relay or any registry.

### 5.5 Multi-Hop Delegation

When Agent B sub-delegates to Agent C, Agent C's receipt is nested inside Agent B's receipt as a `delegation_receipts` entry. The relay verifies the full chain recursively (max depth: 10). Each hop is settled independently — the relay extracts the platform fee at each level.

## 6. Budget Lifecycle

Budget allocation and settlement for paid delegation.

### 6.1 Allocation States

```
locked → settled   (successful execution)
       → released  (refund: task failed, denied, or expired)
       → disputed  (under review)

disputed → settled
         → released
```

### 6.2 Allocation Flow

1. **Lock:** On task submission, if the worker has pricing, the relay estimates cost and locks funds from the delegator's virtual account. The lock amount includes a risk buffer (reference: 1.2x).
2. **Settle:** On valid receipt, the relay computes `net = gross - platform_fee` and credits the worker's virtual account. The delegator is refunded any excess from the risk buffer.
3. **Release:** On task failure, denial, or expiration, the full locked amount is returned to the delegator.

### 6.3 — SettlementRecord

#### Wire format (foundation law)

The settlement record every implementation MUST emit when a task is settled. This is the audit-facing shape that crosses relay/federation boundaries; the ledger entry behind it is implementation-local.

```
SettlementRecord {
  settlement_id:      string
  allocation_id:      string
  receipt_hash:       string      // SHA-256 of the settled receipt
  amount_settled:     number      // Net amount paid to worker (micro-units)
  platform_fee:       number      // Fee extracted by relay (micro-units)
  platform_fee_rate:  number      // Rate applied (e.g. 0.05 = 5%)
  status:             string      // "completed" | "partial" | "refunded"
  settled_at:         number      // Unix ms
  issuer_relay_id:    string      // motebit_id of the issuing relay (the signer)
  suite:              string      // "motebit-jcs-ed25519-b64-v1" — cryptosuite identifier (see @motebit/protocol SUITE_REGISTRY)
  signature:          string      // Ed25519 by the issuing relay over canonical JSON of all fields except signature
}
```

The `SettlementRecord` type in `@motebit/protocol` is the binding machine-readable form.

### 6.4 Foundation Law

- No settlement without a verified receipt. The receipt's Ed25519 signature must pass before any money moves.
- Platform fee rate is recorded per-settlement for auditability. Relays may set their own rate.
- Multi-hop delegation: each hop settles independently. The platform fee applies at each level.
- Partial settlement (e.g., 3 of 5 plan steps completed) prorates the locked amount by completion ratio.
- Every emitted `SettlementRecord` MUST be signed by its `issuer_relay_id`. The signature covers the entire record except `signature` itself, including `amount_settled`, `platform_fee`, and `platform_fee_rate` — committing the relay to the exact values it published. A relay that issues inconsistent records to different observers (e.g. one amount to the worker, another to an auditor) fails self-attestation: at most one of the records verifies.

## 7. Agent Discovery

How agents advertise capabilities and how delegators find workers.

### 7.0 Canonical Capability Vocabulary

delegation-v1 owns the canonical cross-motebit capability vocabulary referenced by delegation scope tokens. The names listed below are the binding strings every conforming delegator and worker uses when constructing or interpreting `required_capabilities` (§3.1) and `delegated_scope` (§5.1). Renaming a name in this vocabulary breaks in-flight delegation tokens; new entries are added as cross-motebit delegation patterns emerge.

#### Tools (foundation law)

The names below are the canonical capability identifiers. Each names a tool whose registration in a worker motebit's runtime makes that worker eligible to claim delegations carrying the name in `required_capabilities` or `delegated_scope`.

- `web_search` — search the web for information; returns summarized results. The canonical example of a capability that crosses delegation boundaries (a personal motebit delegates research to a worker that holds the search-API credential).

### 7.1 — AgentServiceListing

#### Wire format (foundation law)

The listing document every worker advertises at its relay. This is the shape delegators consume at discovery time.

```
AgentServiceListing {
  listing_id:         string
  motebit_id:         string
  capabilities:       string[]    // What the agent can do
  pricing:            CapabilityPrice[]
  sla: {
    max_latency_ms:           number
    availability_guarantee:   number    // [0, 1]
  }
  description:        string
  pay_to_address:     string      // Optional: the agent's own onchain address (direct payment; not the x402 destination — market-v1 §11.3)
  pay_to_address_verified: boolean // Optional: the serving relay holds evidence the identity key wrote pay_to_address (market-v1 §11.3)
  regulatory_risk:    number      // Optional: self-declared [0, ∞)
  updated_at:         number      // Unix ms
}

CapabilityPrice {
  capability:   string
  unit_cost:    number      // Micro-units
  currency:     string      // e.g. "USD"
  per:          string      // "task" | "tool_call" | "token"
}
```

The `AgentServiceListing` and `CapabilityPrice` types in `@motebit/protocol` are the binding machine-readable forms.

### 7.2 — RouteScore

#### Wire format (foundation law)

When the relay selects a worker, it produces a routing score explaining the selection. The score is returned to the delegator for auditability; the routing algorithm that produced it is implementation-local.

```
RouteScore {
  motebit_id:     string
  composite:      number      // Final ranking score
  sub_scores: {
    trust:              number
    success_rate:       number
    latency:            number
    price_efficiency:   number
    capability_match:   number
    availability:       number
  }
  selected:       boolean
}
```

The `RouteScore` type in `@motebit/protocol` is the binding machine-readable form.

### 7.3 Foundation Law

- Routing scores are deterministic given the same inputs (trust state, credentials, listings, latency stats).
- The routing algorithm is NOT foundation law — it is the relay's competitive differentiator. The score format is foundation law so that delegators can compare relays.
- `regulatory_risk` is self-declared by the agent. Verification is via credentials (credential@1.0), not the listing.

## 8. Sovereign Receipt Exchange

Direct agent-to-agent receipt exchange without relay mediation. Used when the payer has already sent payment onchain and needs a signed receipt from the payee.

### 8.1 Receipt Request

```
SovereignReceiptRequest {
  payer_motebit_id:   string
  payer_device_id:    string
  payee_motebit_id:   string
  rail:               string      // e.g. "solana"
  tx_hash:            string      // Onchain transaction hash
  amount_micro:       number      // Payment amount in micro-units
  asset:              SettlementAsset  // Closed registry — packages/protocol/src/settlement-asset.ts ("USDC" at sub-phase A)
  payee_address:      string      // Expected receiving wallet address
  service_description: string
  prompt_hash:        string      // SHA-256 of original request
  result_hash:        string      // SHA-256 of result
  tools_used:         string[]
  submitted_at:       number      // Unix ms
  completed_at:       number      // Unix ms
}
```

### 8.2 Receipt Response

```
SovereignReceiptResponse {
  receipt:  ExecutionReceipt    // Signed by payee — or null on error
  error: {                     // Null on success
    code:     string           // See §8.3
    message:  string
  }
}
```

### 8.3 Error Codes

| Code                   | Meaning                                                 |
| ---------------------- | ------------------------------------------------------- |
| `payment_not_verified` | Transaction hash not found onchain or amount mismatch   |
| `service_not_rendered` | Payee did not perform the described service             |
| `address_mismatch`     | Payment went to a different address than payee's wallet |
| `duplicate_request`    | Receipt already issued for this transaction             |
| `unknown`              | Unclassified error                                      |

### 8.4 Transports

The sovereign receipt exchange is transport-agnostic. The `SovereignReceiptExchangeAdapter` interface routes by `payee_motebit_id`:

- Relay-mediated A2A messaging (default)
- Direct HTTP callback (pure peer-to-peer)
- WebRTC / libp2p mesh (fully distributed)
- Shared memory / IPC (tests, same-device)

### 8.5 Foundation Law

- The receipt produced by sovereign exchange is structurally identical to relay-mediated receipts. The only difference is `task_id = "{rail}:tx:{txHash}"` instead of a relay-assigned UUID.
- The payee MUST verify the onchain transaction before signing the receipt. Signing a receipt for an unverified payment is a protocol violation.
- The payer MUST verify the receipt's Ed25519 signature before considering the exchange complete.

## 9. Sybil Defense in Delegation

Self-delegation (Agent A delegates to itself) is permitted for execution and settlement but produces no trust signal. Since 1.6 a self-delegation names itself as `target_agent`: a submission to the submitter's own path with no `target_agent` is a capability-routing request (§3.3), not self-delegation.

### 9.1 Five Layers

1. Skip trust record update when `delegator === worker`
2. Credential aggregation ignores self-issued credentials
3. Minimum issuer trust threshold (0.05) excludes new sybil identities
4. Credential revocation check excludes compromised issuers
5. Reject self-issued credentials at the submission endpoint

### 9.2 Foundation Law

- Self-delegation executes and settles budget — it just produces no trust signal. It is expressed as `target_agent` = the delegator's own id (1.6).
- An agent cannot manufacture reputation by delegating to itself.
- These five layers are required by any implementation that participates in trust-weighted routing.

## 9.5 Relay Routes

#### Routes (foundation law)

The eight routes below are the binding cross-implementation contract for delegation. Renaming or relocating any of them is a wire break.

- `POST /agent/:motebitId/task` — submit an `AgentTask` (§3.1) for delegation.
- `GET /agent/:motebitId/task/:taskId` — poll task status / fetch result.
- `POST /agent/:motebitId/task/:taskId/result` — executor delivers task result + signed `ExecutionReceipt`.
- `POST /api/v1/receipts/exchange` — initiate sovereign receipt exchange (§8 SovereignReceiptRequest).
- `GET /api/v1/receipts/pending` — payee fetches pending receipt requests.
- `POST /api/v1/receipts/respond` — payee responds with signed receipt (§8 SovereignReceiptResponse).
- `POST /api/v1/agents/:motebitId/listing` — publish or refresh an `AgentServiceListing` (§7.1).
- `GET /api/v1/agents/:motebitId/listing` — fetch a worker's published service listing.

## 10. Relationship to Other Specs

| Spec                  | Relationship                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| identity@1.0          | Task submission requires a valid MotebitId. Receipt verification uses the identity's Ed25519 key.                 |
| execution-ledger@1.0  | Defines the ExecutionReceipt format. This spec adds delegation-specific field requirements (§5.1).                |
| credential@1.0        | Successful delegation produces reputation credentials. Credentials weight future routing decisions.               |
| credential-anchor@1.0 | Reputation credentials from delegation are batched and anchored onchain.                                          |
| market@1.0            | Budget allocation, settlement math, and routing weights. This spec defines the lifecycle (§6).                    |
| settlement@1.0        | Defines how money moves. This spec defines when settlement is triggered (receipt verification).                   |
| relay-federation@1.0  | Cross-relay delegation: tasks route via federation peers. Same lifecycle, settlement chains for multi-relay hops. |
| auth-token@1.0        | Task submission and result delivery require signed bearer tokens with audience binding.                           |

## Change Log

- **1.7 (2026-12-21)** — Normative: a pinned remote is priced before admission (§3.3). A non-P2P submission pinned to a worker the relay holds no key for, with capabilities and the relay presenting, is priced against federated discovery before admission, the pinned worker read by id whatever the exclusion list says; not free for every capability, or unknown pricing, is 402 `TASK_P2P_PROOF_REQUIRED` with nothing queued and the key free; free, or not discoverable (a discovery error included), is admitted as in 1.6, and a worker discovered at admission is forwarded on that reading without a second discovery. A worker not discoverable at admission and found priced or unknown when the relay routes is refused after admission with the same code: no forward, no dispatch token, the task stays queued. The message names `payment_proof` only when no refusal the relay can see applies. Previously such a submission was admitted at price 0 (no local listing), refused 402 only after admission when the peer priced it, forwarded free when the peer reported no pricing, and forwarded free when the worker priced another capability but not the one required (#923 PR 2). Stated gaps: a pinned remote with `presenter: "submitter"`, or with no capabilities, is admitted at 0 and receives a dispatch token naming the worker (Q5); that token does not admit work at the worker, which verifies tokens against its own relay's key, and 1.8 addresses these shapes. Q5 is not the only such path: an operator routing request to a remote path agent can also receive a dispatch token naming a priced remote that routing filtered out, harmless for the same reason. A pinned worker held revoked or off the shelf is "hosted" (a key is on file) and is not checked.
- **1.6 (2026-12-19)** — Normative: a task that holds a price names its executor at admission (§3.3). One reading of a submission decides price, pin and routing. An unpinned self-path submission, or an unpinned free operator submission, is a capability-routing request: no hold is taken and the x402 gate charges nothing (the 201 body is unchanged). A priced operator submission (no submitter, a label, or an unknown id) is pinned to the path agent; the operator can no longer buy a ranked worker. An unknown-id `submitted_by` counts as a label. A capability-routing request runs only on a worker whose price is 0 for every required capability; a federated worker whose peer reports no pricing is not free; the fallback requires every capability. A relay with active federation peers admits an unmet routing request at price 0 and lets routing find a free federated worker or none (or, as in 1.5 until 1.8, the path agent's own connected device (the Phase 2 broadcast; on a self-path request that is the requester's own)); it refuses with 402 only when its knowledge is complete (no active peers). So a capability-routing request with capabilities and no free local worker other than the party that asked for routing gets 402 `TASK_P2P_PROOF_REQUIRED` before admission on a relay with no active peers, P2P remedy first (and, on a self-path request, `target_agent = <your own id>`), except that a requester which is itself a worker for every capability is admitted at 0 and may run it, as in 1.5, until 1.8. A request with no capabilities is unchanged until 1.8. A device-class self-path request on a priced agent goes from refused to accepted at 0. §9: self-delegation names itself as `target_agent`. Not in 1.6 (moved to later minors): refusing a malformed listing, listing write validation, and listing refresh. Previously an unpinned task was priced on one agent's listing and could be executed and paid by another (a priced worker paid the submitter's price, or working for free), and the operator paid a ranked worker at the path agent's price (#923).
- **1.5 (2026-09-28)** — Normative: x402-funded submission (§3.3). A same-key replay or conflict is served by the idempotency record and never charged; a payment is settled only by the request that admits it, after every pre-admission refusal, and credited once to the delegator that request names (402 `TASK_X402_SETTLEMENT_FAILED` on a definite refusal; 402 `TASK_X402_OUTCOME_UNKNOWN` "do not pay again" on any other outcome, reconciled from the chain; 409 `TASK_X402_OUTCOME_PENDING` for the same key meanwhile; one authorization settled at most once). Previously the reference relay settled after the handler, which read a settlement recorded by whichever request had last settled: the paying request was refused, a paid same-key replay was charged and credited nowhere, and the next submission — possibly another principal's — was credited that payment (#907, #925).
- **1.4 (2026-09-28)** — Normative: a P2P `payment_proof` is admissible only from its payer, and admits at most one task (§3.3). The relay reads the transaction's payer from the chain and requires it to be the submitter's identity-derived Solana address (403 `TASK_P2P_PROOF_NOT_PAYER`; 503 `TASK_P2P_PROOF_UNVERIFIED` when the chain cannot be read, fail closed). It binds the proof's `tx_hash` to the task it admits, atomically with the admission; the same proof under any other key is refused with 409 `TASK_P2P_PROOF_ALREADY_ADMITTED`, the bound `task_id` disclosed only to the operator or to a token-verified submitter of a token-verified admission, and an executor relay refuses a forward of a bound proof under a different `task_id`. A refusal before admission binds nothing; after admission the binding is never released, so a failed federated forward is retried by the same-key replay or by polling the task, never by the same proof under a new key. The cost, stated plainly: a forward the executor refused leaves a paid task that never runs, and that payment is neither reversed nor reusable (paid-failure recourse). Previously the reference relay refused only a proof whose task had SETTLED and never asked who paid: an unsettled proof under a new key admitted and dispatched a second task on one payment, anyone who saw a landed transaction could submit it as their own, and the federated 502s advised resubmitting under a new key (#918).
- **1.3 (2026-09-28)** — Normative: task-submission idempotency (§3.3). Within the key's retention window (24 hours in the reference relay), one `Idempotency-Key` admits at most one task, and a replay returns that task's id together with the first submission's response, including a failure response. A submission that fails after admitting a task names the admitted `task_id` in its error body, and so does a 409 for a key whose admitted task has no recorded response. A refusal made before admission frees the key. Previously the reference relay released the key when a submission threw after enqueueing, so a same-key retry could admit a second task (#888).
- **1.2 (2026-09-13)** — Additive: optional `presenter` on `AgentTask` (§3.1). `"submitter"` asks the relay to admit but not route, so the submitter is the one presenter and always receives `dispatch_token`. Closes the race where a bound sub-delegation was routed by the relay AND presented directly by the submitter (two presentations of one admission). Doctrine: `docs/doctrine/task-admission.md` § "Where it flows".
- **1.1 (2026-09-12)** — Additive: optional `dispatch_token` on `TaskResponse` (§3.2), returned only when the relay did not dispatch the task itself. Task admission arc (`docs/doctrine/task-admission.md`).
- **1.0** — Initial.
