/**
 * The relay binding `motebit run` (the daemon) and `motebit serve` make for
 * the hardware-attestation capabilities read (design runtime-relay-binding
 * 4b §3.5).
 *
 * Since #1307 the capabilities fetcher holds no relay: the runtime names the
 * bound relay per fetch and fetches nothing while none is bound. The daemon
 * and `serve` bound nothing, so the read was lost. This binds the configured
 * relay with `tools: false, invokeCapability: false`: no delegation tool is
 * registered, no tap path, and no plan-step adapter is installed (no
 * `planSteps`) — goals stay adapterless. The token is a device token minted
 * per request, else the operator token only when it is bound to this relay.
 */
import { mintAudienceToken } from "@motebit/encryption";
import type { MotebitRuntime } from "@motebit/runtime";
import type { BoundOperatorToken } from "./relay-operator-token.js";

export interface CapabilitiesRelayBindingOptions {
  /** The configured relay. */
  syncUrl: string;
  /** The operator token bound to this relay, if any (`operatorTokenFor`). */
  operator: BoundOperatorToken | undefined;
  motebitId: string;
  /** This device's id, when registered. */
  deviceId: string | undefined;
  /** Read per request: the identity key, once unlocked. */
  privateKey: () => Uint8Array | undefined;
}

export function bindRelayForCapabilitiesRead(
  runtime: Pick<MotebitRuntime, "bindRelay">,
  opts: CapabilitiesRelayBindingOptions,
): void {
  const { operator, motebitId, deviceId } = opts;
  runtime.bindRelay({
    syncUrl: operator?.relayUrl ?? opts.syncUrl,
    authToken: async (audience = "task:submit"): Promise<string> => {
      const pk = opts.privateKey();
      if (!pk || !deviceId) return operator?.token ?? "";
      try {
        return (await mintAudienceToken({ mid: motebitId, did: deviceId, aud: audience }, pk))
          .token;
      } catch {
        return operator?.token ?? "";
      }
    },
    tools: false,
    invokeCapability: false,
  });
}
