/**
 * Credential-weight CONTAINMENT at the relay's routing call site (2026-11-30,
 * "contain the credential weight"; not the end-game — arc A).
 *
 * `buildCandidateProfiles` (task-routing.ts) weighs a candidate's stored
 * reputation credentials with `aggregateCredentialReputation`, passing
 * `observedHiresByIssuer(db, candidate)`: the distinct depth-0 receipts this
 * relay admitted from the candidate for tasks whose settlement row names a
 * delegator holding the credential's issuer key. A credential's claimed
 * `task_count` is capped at that number; an issuer the relay never saw hire
 * the candidate contributes nothing; one credential per issuer.
 *
 * Hires are made two ways: through the real routes (a pinned free task the
 * worker answers — proves the join sees a real admitted hire), and by seeding
 * the archive rows directly (for shapes the routes no longer write, such as a
 * pre-v50 nested copy at a plain task key).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  generateKeypair,
  bytesToHex,
  hexPublicKeyToDidKey,
  signExecutionReceipt,
  signVerifiableCredential,
  hash as sha256,
  type KeyPair,
  // eslint-disable-next-line no-restricted-imports -- tests need direct keypair generation
} from "@motebit/encryption";
import type { SyncRelay } from "../index.js";
import { createTaskRouter, observedHiresByIssuer } from "../task-routing.js";
import type { RelayIdentity } from "../federation.js";
import {
  createAgent,
  createTestRelay,
  JSON_AUTH,
  jsonAuthWithIdempotency,
} from "./test-helpers.js";

const CAP = "containment_cap";

interface Agent {
  motebitId: string;
  deviceId: string;
  kp: KeyPair;
  did: string;
}

let relay: SyncRelay;

beforeEach(async () => {
  relay = await createTestRelay();
});
afterEach(async () => {
  await relay.close();
});

async function newAgent(): Promise<Agent> {
  const kp = await generateKeypair();
  const hex = bytesToHex(kp.publicKey);
  const { motebitId, deviceId } = await createAgent(relay, hex);
  return { motebitId, deviceId, kp, did: hexPublicKeyToDidKey(hex) };
}

/** Put `agent` on the discovery shelf with a free listing for CAP. */
async function list(agent: Agent): Promise<void> {
  const reg = await relay.app.request("/api/v1/agents/register", {
    method: "POST",
    headers: JSON_AUTH,
    body: JSON.stringify({
      motebit_id: agent.motebitId,
      endpoint_url: "http://127.0.0.1:1/mcp",
      capabilities: [CAP],
      public_key: bytesToHex(agent.kp.publicKey),
    }),
  });
  expect(reg.status, "arrange: register").toBeLessThan(300);
  const listing = await relay.app.request(`/api/v1/agents/${agent.motebitId}/listing`, {
    method: "POST",
    headers: JSON_AUTH,
    body: JSON.stringify({
      capabilities: [CAP],
      pricing: [{ capability: CAP, unit_cost: 0, currency: "USD", per: "task" }],
      sla: { max_latency_ms: 5000, availability_guarantee: 0.99 },
      description: "containment test worker",
    }),
  });
  expect(listing.status, "arrange: listing").toBeLessThan(300);
}

/** A real free hire: `delegator` submits a task pinned to `worker`, who answers it. */
async function realHire(delegator: Agent, worker: Agent): Promise<string> {
  const prompt = `containment ${crypto.randomUUID()}`;
  const sub = await relay.app.request(`/agent/${worker.motebitId}/task`, {
    method: "POST",
    headers: jsonAuthWithIdempotency(),
    body: JSON.stringify({
      prompt,
      submitted_by: delegator.motebitId,
      required_capabilities: [CAP],
    }),
  });
  expect(sub.status, "arrange: submit").toBeLessThan(300);
  const { task_id: taskId } = (await sub.json()) as { task_id: string };
  const enc = new TextEncoder();
  const result = "done";
  const receipt = await signExecutionReceipt(
    {
      task_id: taskId,
      relay_task_id: taskId,
      motebit_id: worker.motebitId as never,
      device_id: worker.deviceId as never,
      public_key: bytesToHex(worker.kp.publicKey),
      submitted_at: Date.now() - 1000,
      completed_at: Date.now(),
      status: "completed" as const,
      result,
      tools_used: [],
      memories_formed: 0,
      prompt_hash: await sha256(enc.encode(prompt)),
      result_hash: await sha256(enc.encode(result)),
    },
    worker.kp.privateKey,
  );
  const res = await relay.app.request(`/agent/${worker.motebitId}/task/${taskId}/result`, {
    method: "POST",
    headers: JSON_AUTH,
    body: JSON.stringify(receipt),
  });
  expect(res.status, "arrange: result").toBe(200);
  return taskId;
}

/**
 * Seed an archived receipt by `worker` for `taskId` at `depth`, and the task's
 * settlement row naming `delegatorId`.
 */
function seedHire(worker: Agent, delegatorId: string, taskId: string, depth: number): void {
  const db = relay.moteDb.db;
  const sig = `sig-${crypto.randomUUID()}`;
  db.prepare(
    `INSERT INTO relay_receipts
       (motebit_id, task_id, parent_task_id, depth, status, suite, public_key, signature,
        invocation_origin, receipt_json, received_at)
     VALUES (?, ?, ?, ?, 'completed', 'motebit-jcs-ed25519-b64-v1', ?, ?, NULL, '{}', ?)`,
  ).run(
    worker.motebitId,
    taskId,
    depth > 0 ? `parent-${taskId}` : null,
    depth,
    bytesToHex(worker.kp.publicKey),
    sig,
    Date.now(),
  );
  db.prepare(
    `INSERT INTO relay_settlements
       (settlement_id, allocation_id, task_id, motebit_id, receipt_hash, amount_settled,
        platform_fee, platform_fee_rate, status, settled_at, settlement_mode, delegator_id,
        receipt_signature)
     VALUES (?, ?, ?, ?, '', 0, 0, 0.05, 'completed', ?, 'relay', ?, ?)`,
  ).run(
    crypto.randomUUID(),
    `alloc-${taskId}`,
    taskId,
    worker.motebitId,
    Date.now(),
    delegatorId,
    sig,
  );
}

/** Store `count` signed reputation credentials from `issuer` about `subject`. */
async function storeCredentials(
  issuer: Agent,
  subject: Agent,
  count: number,
  taskCount: number,
): Promise<void> {
  for (let i = 0; i < count; i++) {
    const now = Date.now() - i;
    const vc = (await signVerifiableCredential(
      {
        "@context": ["https://www.w3.org/ns/credentials/v2"],
        type: ["VerifiableCredential", "AgentReputationCredential"],
        id: `urn:uuid:${crypto.randomUUID()}`,
        issuer: issuer.did,
        credentialSubject: {
          id: `did:motebit:${subject.motebitId}`,
          success_rate: 1,
          avg_latency_ms: 5,
          task_count: taskCount,
          trust_score: 1,
          availability: 1,
          sample_size: taskCount,
          measured_at: now,
        },
        validFrom: new Date(now).toISOString(),
      } as never,
      issuer.kp.privateKey,
      issuer.kp.publicKey,
    )) as unknown as { id: string };
    relay.moteDb.db
      .prepare(
        "INSERT INTO relay_credentials (credential_id, subject_motebit_id, issuer_did, credential_type, credential_json, issued_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        vc.id,
        subject.motebitId,
        issuer.did,
        "AgentReputationCredential",
        JSON.stringify(vc),
        now,
      );
  }
}

/** Store a signed AgentTrustCredential from `issuer` about `subject` claiming secure_enclave hardware. */
async function storeHardwareCredential(issuer: Agent, subject: Agent): Promise<void> {
  const now = Date.now();
  const vc = (await signVerifiableCredential(
    {
      "@context": ["https://www.w3.org/ns/credentials/v2"],
      type: ["VerifiableCredential", "AgentTrustCredential"],
      id: `urn:uuid:${crypto.randomUUID()}`,
      issuer: issuer.did,
      credentialSubject: {
        id: `did:motebit:${subject.motebitId}`,
        trust_level: "verified",
        interaction_count: 1,
        successful_tasks: 1,
        failed_tasks: 0,
        first_seen_at: now,
        last_seen_at: now,
        hardware_attestation: { platform: "secure_enclave", key_exported: false },
      },
      validFrom: new Date(now).toISOString(),
    } as never,
    issuer.kp.privateKey,
    issuer.kp.publicKey,
  )) as unknown as { id: string };
  relay.moteDb.db
    .prepare(
      "INSERT INTO relay_credentials (credential_id, subject_motebit_id, issuer_did, credential_type, credential_json, issued_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(vc.id, subject.motebitId, issuer.did, "AgentTrustCredential", JSON.stringify(vc), now);
}

/** What scored routing computes for `subject`, asked by `caller` (an issuer it does not know). */
function credentialReputationOf(subject: Agent, caller: Agent) {
  return profileOf(subject, caller).credential_reputation;
}

function profileOf(subject: Agent, caller: Agent) {
  const idRow = relay.moteDb.db.prepare("SELECT * FROM relay_identity").get() as {
    relay_motebit_id: string;
    public_key: string;
    private_key_hex: string;
    did: string;
  };
  const relayIdentity: RelayIdentity = {
    relayMotebitId: idRow.relay_motebit_id,
    publicKey: Uint8Array.from(Buffer.from(idRow.public_key, "hex")),
    privateKey: Uint8Array.from(Buffer.from(idRow.private_key_hex, "hex")),
    publicKeyHex: idRow.public_key,
    did: idRow.did,
  };
  const router = createTaskRouter({ db: relay.moteDb.db, relayIdentity });
  const { profiles } = router.buildCandidateProfiles(CAP, undefined, 20, caller.motebitId);
  const profile = profiles.find((p) => p.motebit_id === subject.motebitId);
  expect(profile, "arrange: the subject is a routing candidate").toBeDefined();
  return profile!;
}

describe("credential-weight containment at the routing call site", () => {
  it("the cold-review probe: one issuer with one real hire and 20 credentials at task_count 50 weighs as one hire", async () => {
    const [issuer, subject, caller] = [await newAgent(), await newAgent(), await newAgent()];
    await list(subject);
    const taskId = await realHire(issuer, subject);
    expect(observedHiresByIssuer(relay.moteDb.db, subject.motebitId)(issuer.did)).toBe(1);
    expect(
      relay.moteDb.db
        .prepare("SELECT delegator_id FROM relay_settlements WHERE task_id = ?")
        .get(taskId),
      "a free hire writes its settlement row, naming the delegator",
    ).toEqual({ delegator_id: issuer.motebitId });

    await storeCredentials(issuer, subject, 20, 50);
    const rep = credentialReputationOf(subject, caller);
    expect(rep).toBeDefined();
    expect(rep!.issuer_count).toBe(1);
    expect(rep!.effective_task_count).toBeCloseTo(1, 9);
    // Unknown issuer trust 0.1 × fresh × 1/50 — main gave ≈ 2.0 here.
    expect(rep!.total_weight).toBeLessThanOrEqual(0.1 * (1 / 50) + 1e-9);
  });

  it("a credential from an issuer with zero relay-observed hires of the subject contributes nothing", async () => {
    const [issuer, stranger, subject, caller] = [
      await newAgent(),
      await newAgent(),
      await newAgent(),
      await newAgent(),
    ];
    await list(subject);
    // `stranger` hired the subject; `issuer` never did.
    await realHire(stranger, subject);
    await storeCredentials(issuer, subject, 3, 50);
    expect(observedHiresByIssuer(relay.moteDb.db, subject.motebitId)(issuer.did)).toBe(0);
    expect(credentialReputationOf(subject, caller)).toBeUndefined();
  });

  it("an archived depth-0 receipt with its settlement row counts as one observed hire", async () => {
    const [issuer, subject, caller] = [await newAgent(), await newAgent(), await newAgent()];
    await list(subject);
    seedHire(subject, issuer.motebitId, `task-${crypto.randomUUID()}`, 0);
    await storeCredentials(issuer, subject, 1, 50);
    expect(observedHiresByIssuer(relay.moteDb.db, subject.motebitId)(issuer.did)).toBe(1);
    expect(credentialReputationOf(subject, caller)?.effective_task_count).toBeCloseTo(1, 9);
  });

  it("depth>0 nested receipt copies do not count toward N_observed", async () => {
    const [issuer, subject, caller] = [await newAgent(), await newAgent(), await newAgent()];
    await list(subject);
    // Pre-v50 shape: a nested child copied out of another task's tree, archived
    // at its plain task key, joined by a settlement row naming the issuer.
    seedHire(subject, issuer.motebitId, `nested-${crypto.randomUUID()}`, 1);
    seedHire(subject, issuer.motebitId, `nested-${crypto.randomUUID()}`, 2);
    await storeCredentials(issuer, subject, 1, 50);
    expect(observedHiresByIssuer(relay.moteDb.db, subject.motebitId)(issuer.did)).toBe(0);
    expect(credentialReputationOf(subject, caller)).toBeUndefined();
  });

  it("regression: an honest issuer with N real hires and a matching credential contributes min(N, claim)", async () => {
    const [issuer, subject, caller] = [await newAgent(), await newAgent(), await newAgent()];
    await list(subject);
    for (let i = 0; i < 3; i++) await realHire(issuer, subject);
    await storeCredentials(issuer, subject, 1, 3);
    const rep = credentialReputationOf(subject, caller);
    expect(rep?.effective_task_count).toBeCloseTo(3, 9);
    expect(rep!.total_weight).toBeCloseTo(0.1 * (3 / 50), 6);
  });

  it("regression: a candidate with no credentials has no credential reputation", async () => {
    const [issuer, subject, caller] = [await newAgent(), await newAgent(), await newAgent()];
    await list(subject);
    await realHire(issuer, subject);
    expect(credentialReputationOf(subject, caller)).toBeUndefined();
  });
});

describe("hardware-attestation containment at the routing call site", () => {
  it("a peer hardware claim from an issuer that never hired the subject sets no attestation score", async () => {
    const [unhired, subject, caller] = [await newAgent(), await newAgent(), await newAgent()];
    await list(subject);
    await storeHardwareCredential(unhired, subject);
    expect(profileOf(subject, caller).hardware_attestation_aggregate).toBeUndefined();
  });

  it("regression: a peer hardware claim from an issuer that hired the subject still scores", async () => {
    const [issuer, subject, caller] = [await newAgent(), await newAgent(), await newAgent()];
    await list(subject);
    await realHire(issuer, subject);
    await storeHardwareCredential(issuer, subject);
    const agg = profileOf(subject, caller).hardware_attestation_aggregate;
    expect(agg).toBeDefined();
    expect(agg!.attestation_score).toBeCloseTo(1, 9);
    expect(agg!.issuer_count).toBe(1);
  });
});
