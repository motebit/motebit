/**
 * `RelayClient.sendAgentCommand` — a production minter of agent-command
 * envelopes, and (since sealing, spec/signed-request-envelope-v1.md §11)
 * a requester that seals runtime verbs and opens their answers.
 *
 * The test that matters is the round trip: what this mints must be what
 * `verifyAgentCommandEnvelope` accepts as the SEALED shape, carry no
 * plaintext argument, and must be rejected the moment anything about the
 * command changes; and an answer is shown only if it opens for this
 * request, or as a refusal from the closed set.
 */
import { describe, it, expect, vi } from "vitest";
import { RelayClient, RelayClientError } from "../index.js";
import { generateKeypair, verifyAgentCommandEnvelope, type KeyPair } from "@motebit/crypto";
import {
  AGENT_COMMAND_REFUSALS,
  deriveCommandFrameKey,
  openAgentCommandArgs,
  sealAgentCommandResult,
} from "@motebit/encryption";

const MOTEBIT_ID = "mote-remote-1";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The relay and the runtime, as one fake: reads the sealed request, opens
 * it the way a responder does, and answers `{sealed}` bound to it.
 */
function sealedRuntime(
  kp: KeyPair,
  answer: (command: string, args: string | undefined) => unknown,
  seen?: { body?: Record<string, unknown>; args?: string | undefined },
) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
      string,
      unknown
    >;
    const envelope = body.envelope as { nonce: string; signature: string };
    const key = deriveCommandFrameKey(kp.privateKey);
    const binding = {
      key,
      motebitId: MOTEBIT_ID,
      command: body.command as string,
      nonce: envelope.nonce,
    };
    const args = await openAgentCommandArgs({ ...binding, sealedArgs: body.sealed_args as string });
    if (seen) {
      seen.body = body;
      seen.args = args;
    }
    return jsonResponse(
      await sealAgentCommandResult({
        ...binding,
        requestSignature: envelope.signature,
        result: answer(body.command as string, args),
      }),
    );
  }) as unknown as typeof fetch;
}

describe("sendAgentCommand", () => {
  it("seals a runtime verb: the runtime's own verifier accepts it as sealed, no plaintext arg crosses, and the answer opens", async () => {
    const kp = await generateKeypair();
    const seen: { body?: Record<string, unknown>; args?: string | undefined } = {};
    const client = new RelayClient({
      baseUrl: "https://relay.example",
      fetchImpl: sealedRuntime(kp, () => ({ summary: "Stopped all unattended execution." }), seen),
      auth: { staticToken: "t" },
    });
    const result = await client.sendAgentCommand({
      motebitId: MOTEBIT_ID,
      command: "halt",
      args: "Medical: SENTINEL",
      identityPrivateKey: kp.privateKey,
    });

    expect(result.summary).toBe("Stopped all unattended execution.");
    expect(seen.body?.command).toBe("halt");
    expect(seen.body?.args).toBeUndefined();
    expect(JSON.stringify(seen.body)).not.toContain("SENTINEL");
    expect(seen.args).toBe("Medical: SENTINEL");

    const verdict = await verifyAgentCommandEnvelope({
      envelope: seen.body?.envelope,
      command: "halt",
      sealedArgs: seen.body?.sealed_args as string,
      motebitId: MOTEBIT_ID,
      identityPublicKey: kp.publicKey,
    });
    expect(verdict).toEqual({ ok: true, sealed: true });
  });

  it("the envelope is bound to the exact command and sealed args — a swap is refused", async () => {
    const kp = await generateKeypair();
    const seen: { body?: Record<string, unknown> } = {};
    const client = new RelayClient({
      baseUrl: "https://relay.example",
      fetchImpl: sealedRuntime(kp, () => ({ summary: "ok" }), seen),
      auth: { staticToken: "t" },
    });
    await client.sendAgentCommand({
      motebitId: MOTEBIT_ID,
      command: "halt",
      identityPrivateKey: kp.privateKey,
    });

    // Same envelope, different verb: a relay that swapped `halt` for
    // `resume` in transit would be caught here.
    const swapped = await verifyAgentCommandEnvelope({
      envelope: seen.body?.envelope,
      command: "resume",
      sealedArgs: seen.body?.sealed_args as string,
      motebitId: MOTEBIT_ID,
      identityPublicKey: kp.publicKey,
    });
    expect(swapped.ok).toBe(false);

    // …and a different signer is not this motebit.
    const other = await generateKeypair();
    const foreign = await verifyAgentCommandEnvelope({
      envelope: seen.body?.envelope,
      command: "halt",
      sealedArgs: seen.body?.sealed_args as string,
      motebitId: MOTEBIT_ID,
      identityPublicKey: other.publicKey,
    });
    expect(foreign.ok).toBe(false);
  });

  it("carries transport auth — without it the relay refuses before it ever looks at the envelope", async () => {
    const kp = await generateKeypair();
    let headers: Headers | undefined;
    const inner = sealedRuntime(kp, () => ({ summary: "ok" }));
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      headers = new Headers(init?.headers);
      return (inner as unknown as (u: string, i?: RequestInit) => Promise<Response>)(url, init);
    }) as unknown as typeof fetch;
    const client = new RelayClient({
      baseUrl: "https://relay.example",
      fetchImpl,
      auth: { staticToken: "operator-token" },
    });
    await client.sendAgentCommand({
      motebitId: MOTEBIT_ID,
      command: "halt",
      identityPrivateKey: kp.privateKey,
    });
    // `/api/v1/agents/*` is behind the agent auth middleware and this
    // path is not public: no header, no handler, and the whole feature
    // silently fails with "not delivered".
    expect(headers?.get("Authorization")).toBe("Bearer operator-token");
  });

  it("without any credential it fails as an auth error rather than sending an unauthenticated request", async () => {
    const kp = await generateKeypair();
    const fetchImpl = vi.fn(async () => jsonResponse({ summary: "ok" })) as unknown as typeof fetch;
    const client = new RelayClient({ baseUrl: "https://relay.example", fetchImpl });
    await expect(
      client.sendAgentCommand({
        motebitId: MOTEBIT_ID,
        command: "halt",
        identityPrivateKey: kp.privateKey,
      }),
    ).rejects.toMatchObject({ kind: "auth" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a runtime that is not connected surfaces as an http error, never as a result", async () => {
    const kp = await generateKeypair();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ message: "Agent not connected" }, 503),
    ) as unknown as typeof fetch;
    const client = new RelayClient({
      baseUrl: "https://relay.example",
      fetchImpl,
      auth: { staticToken: "t" },
    });
    await expect(
      client.sendAgentCommand({
        motebitId: MOTEBIT_ID,
        command: "halt",
        identityPrivateKey: kp.privateKey,
      }),
    ).rejects.toMatchObject({ kind: "http", status: 503 });
  });

  it("an expected-sealed verb answered in plaintext is an error, never shown as a result", async () => {
    const kp = await generateKeypair();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ summary: "Stopped. (a relay could have written this)" }),
    ) as unknown as typeof fetch;
    const client = new RelayClient({
      baseUrl: "https://relay.example",
      fetchImpl,
      auth: { staticToken: "t" },
    });
    await expect(
      client.sendAgentCommand({
        motebitId: MOTEBIT_ID,
        command: "halt-status",
        identityPrivateKey: kp.privateKey,
      }),
    ).rejects.toMatchObject({ kind: "parse" });
    await expect(
      client.sendAgentCommand({
        motebitId: MOTEBIT_ID,
        command: "halt-status",
        identityPrivateKey: kp.privateKey,
      }),
    ).rejects.toBeInstanceOf(RelayClientError);
  });

  it("a closed refusal is shown as a refusal, in this client's own words", async () => {
    const kp = await generateKeypair();
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ refused: "requires_sealed", summary: "anything at all" }),
    ) as unknown as typeof fetch;
    const client = new RelayClient({
      baseUrl: "https://relay.example",
      fetchImpl,
      auth: { staticToken: "t" },
    });
    await expect(
      client.sendAgentCommand({
        motebitId: MOTEBIT_ID,
        command: "halt",
        identityPrivateKey: kp.privateKey,
      }),
    ).rejects.toMatchObject({ kind: "refused", message: AGENT_COMMAND_REFUSALS.requires_sealed });
  });

  it("a sealed answer without a summary is a parse failure, not a silent success", async () => {
    const kp = await generateKeypair();
    const client = new RelayClient({
      baseUrl: "https://relay.example",
      fetchImpl: sealedRuntime(kp, () => ({ nope: true })),
      auth: { staticToken: "t" },
    });
    await expect(
      client.sendAgentCommand({
        motebitId: MOTEBIT_ID,
        command: "halt-status",
        identityPrivateKey: kp.privateKey,
      }),
    ).rejects.toMatchObject({ kind: "parse" });
  });
});
