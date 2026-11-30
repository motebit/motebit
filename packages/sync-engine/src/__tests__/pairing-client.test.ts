import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  buildKeyTransferPayload,
  bytesToHex,
  generateKeypair,
  generateX25519Keypair,
  hexToBytes,
} from "@motebit/encryption";
import {
  PairingClient,
  PairingSuspendedError,
  PAIRING_SUSPENDED,
  PAIRING_SUSPENDED_MESSAGE,
} from "../pairing-client.js";

// Mock fetch
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function mockResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    json: () => Promise.resolve(body),
  } as Response;
}

describe("PairingClient", () => {
  let client: PairingClient;

  beforeEach(() => {
    client = new PairingClient({ relayUrl: "https://relay.example.com" });
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("initiate", () => {
    it("[pairing suspended] refuses with PAIRING_SUSPENDED and sends nothing, even when the relay would answer 201", async () => {
      mockFetch.mockResolvedValue(
        mockResponse(201, {
          pairing_id: "pid-1",
          pairing_code: "ABC123",
          expires_at: Date.now() + 300000,
        }),
      );

      const err = await client.initiate("my-auth-token").then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(PairingSuspendedError);
      expect((err as PairingSuspendedError).code).toBe(PAIRING_SUSPENDED);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("claim", () => {
    it("sends POST to /pairing/claim without auth", async () => {
      mockFetch.mockResolvedValue(mockResponse(200, { pairing_id: "pid-1", motebit_id: "mote-1" }));

      const result = await client.claim("ABC123", "Mobile", "a".repeat(64));

      expect(mockFetch).toHaveBeenCalledWith(
        "https://relay.example.com/pairing/claim",
        expect.objectContaining({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pairing_code: "ABC123",
            device_name: "Mobile",
            public_key: "a".repeat(64),
          }),
        }),
      );
      expect(result.pairingId).toBe("pid-1");
      expect(result.motebitId).toBe("mote-1");
    });

    it("throws on invalid code", async () => {
      mockFetch.mockResolvedValue(mockResponse(404, { error: "Invalid pairing code" }));
      await expect(client.claim("ZZZZZZ", "Mobile", "a".repeat(64))).rejects.toThrow(
        "Invalid pairing code",
      );
    });
  });

  describe("getSession", () => {
    it("fetches session with auth", async () => {
      mockFetch.mockResolvedValue(
        mockResponse(200, {
          pairing_id: "pid-1",
          motebit_id: "mote-1",
          status: "claimed",
          pairing_code: "ABC123",
          claiming_device_name: "Mobile",
          claiming_public_key: "a".repeat(64),
          created_at: Date.now(),
          expires_at: Date.now() + 300000,
        }),
      );

      const session = await client.getSession("pid-1", "my-token");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://relay.example.com/pairing/pid-1",
        expect.objectContaining({
          headers: { Authorization: "Bearer my-token" },
        }),
      );
      expect(session.status).toBe("claimed");
      expect(session.claiming_device_name).toBe("Mobile");
    });

    it("[pairing suspended] drops a valid-looking relay-supplied claiming X25519 key", async () => {
      const claimer = generateX25519Keypair();
      mockFetch.mockResolvedValue(
        mockResponse(200, {
          pairing_id: "pid-1",
          motebit_id: "mote-1",
          status: "claimed",
          pairing_code: "ABC123",
          claiming_device_name: "Mobile",
          claiming_public_key: "a".repeat(64),
          claiming_x25519_pubkey: bytesToHex(claimer.publicKey),
          created_at: Date.now(),
          expires_at: Date.now() + 300000,
        }),
      );

      const session = await client.getSession("pid-1", "my-token");

      expect("claiming_x25519_pubkey" in session).toBe(false);
      expect(session.claiming_device_name).toBe("Mobile");
    });
  });

  describe("approve", () => {
    it("[pairing suspended] refuses without a key transfer and sends nothing", async () => {
      mockFetch.mockResolvedValue(mockResponse(200, { device_id: "dev-2", motebit_id: "mote-1" }));

      await expect(client.approve("pid-1", "my-token")).rejects.toBeInstanceOf(
        PairingSuspendedError,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("[pairing suspended] refuses a fully built key transfer and sends nothing", async () => {
      mockFetch.mockResolvedValue(mockResponse(200, { device_id: "dev-2", motebit_id: "mote-1" }));
      const identity = await generateKeypair();
      const relayKey = generateX25519Keypair();
      const keyTransfer = await buildKeyTransferPayload(
        identity.privateKey,
        bytesToHex(identity.publicKey),
        relayKey.publicKey,
        "ABC123",
      );

      await expect(client.approve("pid-1", "my-token", keyTransfer)).rejects.toBeInstanceOf(
        PairingSuspendedError,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // The approve flow every surface runs (web `WebApp.approvePairing`, desktop
  // `IdentityManager.approvePairing`, mobile `MobilePairingManager.approvePairing`):
  // read the session, build a key transfer only when it carries a claiming
  // X25519 key, then approve. Here the relay is the adversary: it returns a
  // valid-looking claiming key of its own.
  describe("[pairing suspended] the shared surface approve flow against a relay that supplies its own key", () => {
    async function surfaceApprove(build: typeof buildKeyTransferPayload) {
      const identity = await generateKeypair();
      const session = await client.getSession("pid-1", "my-token");
      let keyTransfer: Awaited<ReturnType<typeof buildKeyTransferPayload>> | undefined;
      if (session.claiming_x25519_pubkey) {
        keyTransfer = await build(
          identity.privateKey,
          bytesToHex(identity.publicKey),
          hexToBytes(session.claiming_x25519_pubkey),
          session.pairing_code,
        );
      }
      return client.approve("pid-1", "my-token", keyTransfer);
    }

    it("builds no ciphertext, sends no approve, and tells the owner to restore from the recovery seed on a native surface", async () => {
      const relayKey = generateX25519Keypair();
      mockFetch.mockImplementation(async (url: string) => {
        if (url.endsWith("/approve")) {
          return mockResponse(200, { device_id: "dev-2", motebit_id: "mote-1" });
        }
        return mockResponse(200, {
          pairing_id: "pid-1",
          motebit_id: "mote-1",
          status: "claimed",
          pairing_code: "ABC123",
          claiming_device_name: "Mobile",
          claiming_public_key: "a".repeat(64),
          claiming_x25519_pubkey: bytesToHex(relayKey.publicKey),
          created_at: Date.now(),
          expires_at: Date.now() + 300000,
        });
      });
      const build = vi.fn(buildKeyTransferPayload);

      const err = await surfaceApprove(build).then(
        () => null,
        (e: unknown) => e,
      );

      expect(build).not.toHaveBeenCalled();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0]![0]).toBe("https://relay.example.com/pairing/pid-1");
      expect(err).toBeInstanceOf(PairingSuspendedError);
      const message = (err as Error).message;
      expect(message).toBe(PAIRING_SUSPENDED_MESSAGE);
      expect(message).toMatch(/recovery seed/);
      expect(message).toMatch(/CLI, desktop, or mobile app \(not the web app\)/);
      expect(message).toMatch(/does not restore memories or responsibilities/);
    });
  });

  // Device B's completion of a session approved before the suspension still
  // reaches the relay: the suspension refuses only what sends the seed.
  describe("updateDeviceKey", () => {
    it("POSTs the new key to /pairing/:id/update-key", async () => {
      mockFetch.mockResolvedValue(mockResponse(200, { ok: true }));

      await client.updateDeviceKey("pid-1", "b".repeat(64));

      expect(mockFetch).toHaveBeenCalledWith(
        "https://relay.example.com/pairing/pid-1/update-key",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ public_key: "b".repeat(64) }),
        }),
      );
    });
  });

  describe("deny", () => {
    it("sends POST to deny", async () => {
      mockFetch.mockResolvedValue(mockResponse(200, { status: "denied" }));

      await client.deny("pid-1", "my-token");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://relay.example.com/pairing/pid-1/deny",
        expect.objectContaining({ method: "POST" }),
      );
    });
  });

  describe("pollStatus", () => {
    it("fetches status without auth", async () => {
      mockFetch.mockResolvedValue(
        mockResponse(200, {
          status: "approved",
          motebit_id: "mote-1",
          device_id: "dev-2",
        }),
      );

      const status = await client.pollStatus("pid-1");

      expect(mockFetch).toHaveBeenCalledWith("https://relay.example.com/pairing/pid-1/status");
      expect(status.status).toBe("approved");
      expect(status.motebit_id).toBe("mote-1");
      expect(status.device_id).toBe("dev-2");
    });

    it("returns pending status without extra fields", async () => {
      mockFetch.mockResolvedValue(mockResponse(200, { status: "pending" }));

      const status = await client.pollStatus("pid-1");

      expect(status.status).toBe("pending");
      expect(status.motebit_id).toBeUndefined();
    });
  });

  describe("URL normalization", () => {
    it("strips trailing slash from relay URL", async () => {
      const clientWithSlash = new PairingClient({ relayUrl: "https://relay.example.com/" });
      mockFetch.mockResolvedValue(mockResponse(200, { status: "pending" }));

      await clientWithSlash.pollStatus("pid-1");

      expect(mockFetch).toHaveBeenCalledWith("https://relay.example.com/pairing/pid-1/status");
    });
  });
  describe("getSuccessionChain", () => {
    it("GETs the public succession route for the id and returns its chain", async () => {
      const chain = [{ old_public_key: "aa", new_public_key: "bb", timestamp: 1 }];
      mockFetch.mockResolvedValue(mockResponse(200, { motebit_id: "m/1", chain }));
      await expect(client.getSuccessionChain("m/1")).resolves.toEqual(chain);
      expect(mockFetch).toHaveBeenCalledWith(
        "https://relay.example.com/api/v1/agents/m%2F1/succession",
      );
    });

    it("throws on a non-OK response or a body with no chain array", async () => {
      mockFetch.mockResolvedValue(mockResponse(404, { error: "nope" }));
      await expect(client.getSuccessionChain("m")).rejects.toThrow();
      mockFetch.mockResolvedValue(mockResponse(200, { chain: "x" }));
      await expect(client.getSuccessionChain("m")).rejects.toThrow(/chain/);
    });
  });
});
