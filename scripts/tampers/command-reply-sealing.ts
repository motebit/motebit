/**
 * Tamper checks for sealed agent commands and the keyless CLI's plaintext
 * containment (design command-reply-and-cli-plaintext-containment rev 3.1;
 * spec/signed-request-envelope-v1.md §11; gate check-cli-keyed-sync,
 * invariant #184). Each entry removes one piece of the fix and must turn a
 * BEHAVIOUR test red:
 *
 *   - the envelope: the audience AND payload key reverted to the rev 2 shape
 *     (sealed text in `args` under `agent-command/…`, so an OLD verifier
 *     accepts it); the audience→shape rule (a frame with both fields); the
 *     mandatory nonce;
 *   - the seal: the AAD dropped (request and response); a plaintext answer
 *     to a sealed request shown as a result; runtime verbs sent unsealed
 *     (the encryption package, the relay-client and the phone);
 *   - the responder: a plaintext runtime verb executed (here and through
 *     the CLI responder end to end); an error answered in plaintext; the
 *     replay store's error text in a refusal;
 *   - the relay: a frame with both fields accepted; `args` forwarded in
 *     place of `sealed_args`; sealed requests routed to a peer that never
 *     announced `sealed_commands`;
 *   - the requester's refusal kind (relay-client);
 *   - the surfaces' `sealed_commands` announcement (desktop, web, mobile,
 *     spatial);
 *   - (d) the keyless CLI: the keyed factory's predicate removed at the
 *     socket, the event transport (through the daemon and REPL readers) and
 *     the plan remote; the REPL `/sync` guard; and the gate itself.
 *
 *   node scripts/tampers/command-reply-sealing.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const AC = "packages/crypto/src/agent-command.ts";
const SEAL = "packages/encryption/src/command-seal.ts";
const FRAME = "packages/runtime/src/commands/remote-frame.ts";
const GUARD = "packages/runtime/src/command-replay-guard.ts";
const ROUTE = "services/relay/src/command-route.ts";
const CLIENT = "packages/relay-client/src/client.ts";
const SOCK = "apps/cli/src/relay-sync-socket.ts";
const SLASH = "apps/cli/src/slash-commands.ts";

const T_AC = "src/__tests__/agent-command-sealed.test.ts";
const T_SEAL = "src/__tests__/command-seal.test.ts";
const T_FRAME = "src/__tests__/remote-frame-sealed.test.ts";
const T_RELAY = "src/__tests__/command-sealed.test.ts";
const T_CLIENT = "src/__tests__/agent-command.test.ts";
const T_KEYLESS = "src/__tests__/keyless-cli-offline.test.ts";

/** The rev 2 shape: sealed text in `args` under the plain audience. */
const REV2_SHAPE = [
  {
    file: AC,
    from: "      ? agentCommandSealedPayload(opts.command, sealedArgs)\n      : agentCommandPayload(opts.command, opts.args),\n    {",
    to: "      ? agentCommandPayload(opts.command, sealedArgs)\n      : agentCommandPayload(opts.command, opts.args),\n    {",
  },
  {
    file: AC,
    from: "          ? agentCommandSealedAudience(opts.motebitId)\n          : agentCommandAudience(opts.motebitId),\n      ...(opts.nonce",
    to: "          ? agentCommandAudience(opts.motebitId)\n          : agentCommandAudience(opts.motebitId),\n      ...(opts.nonce",
  },
];

const NO_AAD = [
  {
    file: SEAL,
    from: "  const p = await encryptWithAad(new TextEncoder().encode(plaintext), key, aad);",
    to: "  const p = await encryptWithAad(new TextEncoder().encode(plaintext), key, new Uint8Array(0));",
  },
  {
    file: SEAL,
    from: "    key,\n    aad,\n  );\n  return new TextDecoder",
    to: "    key,\n    new Uint8Array(0),\n  );\n  return new TextDecoder",
  },
];

const UNSEALED_REQUESTS = [
  {
    file: SEAL,
    from: "  if (!AGENT_COMMAND_RUNTIME_VERBS.includes(opts.command)) {",
    to: "  if ((true as boolean) || !AGENT_COMMAND_RUNTIME_VERBS.includes(opts.command)) {",
  },
];

const PLAINTEXT_EXECUTED = [
  {
    file: FRAME,
    from: '    if (verdict.sealed !== true) return agentCommandRefusal("requires_sealed");',
    to: '    if (verdict.sealed !== true)\n      return (await executeRemoteCommand(\n        deps.runtime,\n        frame.command,\n        typeof args === "string" ? args : undefined,\n      )) as never;',
  },
];

const SOCKET_PREDICATE = [
  {
    file: SOCK,
    from: "): WebSocketEventStoreAdapter | null {\n  if (!opts.encKey) return null;\n",
    to: "): WebSocketEventStoreAdapter | null {\n",
  },
];

/** main's fallback: a transport built with no key (a raw one, in effect). */
const TRANSPORT_PREDICATE = [
  {
    file: SOCK,
    from: "): RelayEventTransport | null {\n  if (!opts.encKey) return null;\n",
    to: "): RelayEventTransport | null {\n",
  },
  {
    file: SOCK,
    from: "    remote: new EncryptedEventStoreAdapter({ inner: http, key: opts.encKey }),",
    to: "    remote: new EncryptedEventStoreAdapter({ inner: http, key: opts.encKey ?? new Uint8Array(32) }),",
  },
];

const TAMPERS: TamperEntry[] = [
  // ── the envelope (@motebit/crypto) ──
  {
    name: "crypto: audience AND payload key reverted to rev 2 (sealed text in args, plain audience)",
    edits: REV2_SHAPE,
    pkg: "@motebit/crypto",
    test: T_AC,
    red: "sealed shape — audience and payload an OLD responder rejects a sealed halt on audience — it never runs halt with ciphertext as the reason",
  },
  {
    name: "crypto: the audience→shape rule removed (a frame with both fields verifies)",
    edits: [
      {
        file: AC,
        from: "  const shapeMatches = sealed\n    ? sealedArgs !== undefined && opts.args === undefined\n    : sealedArgs === undefined;",
        to: "  const shapeMatches = true as boolean;",
      },
    ],
    pkg: "@motebit/crypto",
    test: T_AC,
    red: "exactly one of args / sealed_args, chosen by the audience rejects a sealed envelope whose frame also carries args",
  },
  {
    name: "crypto: the mandatory nonce on a sealed envelope removed",
    edits: [
      {
        file: AC,
        from: '  if (sealed && (typeof candidate.nonce !== "string" || candidate.nonce === "")) {',
        to: "  if (sealed && (false as boolean)) {",
      },
    ],
    pkg: "@motebit/crypto",
    test: T_AC,
    red: "exactly one of args / sealed_args, chosen by the audience a sealed envelope with no nonce is rejected, even correctly signed",
  },

  // ── the seal (@motebit/encryption) ──
  {
    name: "encryption: the request AAD dropped (a swapped nonce or verb opens)",
    edits: NO_AAD,
    pkg: "@motebit/encryption",
    test: T_SEAL,
    red: "request seal — AAD binding a swapped nonce or verb fails to decrypt",
  },
  {
    name: "encryption: the response AAD dropped (an answer opens for another request)",
    edits: NO_AAD,
    pkg: "@motebit/encryption",
    test: T_SEAL,
    red: "response seal — AAD binding opens only for the request it answers",
  },
  {
    name: "encryption: a plaintext answer to a sealed request shown as a result",
    edits: [
      {
        file: SEAL,
        from: '  throw new Error(\n    `"${binding.command}" is answered only sealed, and this answer arrived in plaintext — refusing to show it`,\n  );',
        to: '  return { kind: "result", result: body };',
      },
    ],
    pkg: "@motebit/encryption",
    test: T_SEAL,
    red: "prepareAgentCommandRequest — the requester an expected-sealed verb answered in plaintext is an error, never a result",
  },
  {
    name: "encryption: runtime verbs sent unsealed",
    edits: UNSEALED_REQUESTS,
    pkg: "@motebit/encryption",
    test: T_SEAL,
    red: "prepareAgentCommandRequest — the requester seals a runtime verb: no plaintext arg in the body, and the envelope verifies sealed",
  },
  {
    name: "relay-client: runtime verbs sent unsealed",
    edits: UNSEALED_REQUESTS,
    pkg: "@motebit/relay-client",
    test: T_CLIENT,
    rebuild: ["@motebit/encryption"],
    red: "sendAgentCommand seals a runtime verb: the runtime's own verifier accepts it as sealed, no plaintext arg crosses, and the answer opens",
  },
  {
    name: "mobile: the phone's remote command sent unsealed",
    edits: UNSEALED_REQUESTS,
    pkg: "@motebit/mobile",
    test: "src/__tests__/mobile-app.test.ts",
    rebuild: ["@motebit/encryption"],
    only: true,
    red: "MobileApp.sendRemoteCommand posts a SEALED envelope with the command to the runtime's command route, and opens the answer",
  },

  // ── the responder (@motebit/runtime) ──
  {
    name: "runtime: a plaintext runtime verb executed",
    edits: PLAINTEXT_EXECUTED,
    pkg: "@motebit/runtime",
    test: T_FRAME,
    red: "answerAgentCommandFrame — refusals (the closed set) an OLD requester's plaintext-shape halt is refused with the fixed reply, and NOT executed",
  },
  {
    name: "CLI responder end to end: a plaintext halt executed (nothing must stop)",
    edits: PLAINTEXT_EXECUTED,
    pkg: "motebit",
    test: "src/__tests__/multi-runtime-relay.test.ts",
    rebuild: ["@motebit/runtime"],
    only: true,
    red: "sealed commands — what crosses the relay an OLD requester's plaintext halt is refused by a new responder with the fixed reply — and nothing stops",
  },
  {
    name: "runtime: an execution error answered in plaintext",
    edits: [
      {
        file: FRAME,
        from: "    result = { summary: `Error: ${err instanceof Error ? err.message : String(err)}` };",
        to: "    return { summary: `Error: ${err instanceof Error ? err.message : String(err)}` } as never;",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_FRAME,
    red: "answerAgentCommandFrame — sealed an execution error is sealed too — never plaintext text",
  },
  {
    name: "runtime: the replay store's error text back in its refusal",
    edits: [
      {
        file: GUARD,
        from: "      } catch {\n        // Refuse, do not degrade.",
        to: "      } catch (err) {\n        // Refuse, do not degrade.",
      },
      {
        file: GUARD,
        from: '          message:\n            "the replay record could not be read, so this command was refused rather than run unchecked",',
        to: "          message: `the replay record could not be read (${err instanceof Error ? err.message : String(err)})`,",
      },
    ],
    pkg: "@motebit/runtime",
    test: "src/__tests__/command-replay-guard.test.ts",
    red: "CommandReplayGuard a store_unavailable refusal carries no text from the store's error",
  },

  // ── the relay ──
  {
    name: "relay: a frame with both args and sealed_args accepted",
    edits: [
      {
        file: ROUTE,
        from: "    if (sealedArgs !== undefined && body.args !== undefined && body.args !== null) {",
        to: "    if (sealedArgs !== undefined && body.args !== undefined && body.args !== null && (false as boolean)) {",
      },
    ],
    pkg: "@motebit/relay",
    test: T_RELAY,
    red: "the relay accepts, verifies and forwards sealed_args a frame carrying both args and sealed_args is rejected 400 and nothing is delivered",
  },
  {
    name: "relay: args forwarded in place of sealed_args",
    edits: [
      {
        file: ROUTE,
        from: "          sealed ? { sealed_args: sealedArgs } : { args },",
        to: "          { args: sealedArgs ?? args },",
      },
    ],
    pkg: "@motebit/relay",
    test: T_RELAY,
    red: "the relay accepts, verifies and forwards sealed_args result.sealed reaches the requester intact, and no Medical sentinel crosses the relay for any runtime verb",
  },
  {
    name: "relay: sealed requests routed without the sealed_commands capability",
    edits: [
      {
        file: ROUTE,
        from: "    if (sealed && candidates.length > 0) {",
        to: "    if (sealed && candidates.length > 0 && (false as boolean)) {",
      },
    ],
    pkg: "@motebit/relay",
    test: T_RELAY,
    red: "sealed_commands capability routing no connected runtime announces sealed_commands ⇒ 404 'device needs update', nothing delivered",
  },

  // ── the requester's refusal ──
  {
    name: "relay-client: a closed refusal surfaced as a parse error",
    edits: [
      {
        file: CLIENT,
        from: '      throw new RelayClientError("refused", path, reply.summary);',
        to: '      throw new RelayClientError("parse", path, reply.summary);',
      },
    ],
    pkg: "@motebit/relay-client",
    test: T_CLIENT,
    red: "sendAgentCommand a closed refusal is shown as a refusal, in this client's own words",
  },

  // ── the surfaces announce sealed_commands ──
  {
    name: "desktop: sealed_commands not announced",
    edits: [
      {
        file: "apps/desktop/src/sync-controller.ts",
        from: "      // Answers sealed commands (spec/signed-request-envelope-v1.md §11).\n      AGENT_COMMAND_SEALED_CAPABILITY,\n",
        to: "",
      },
    ],
    pkg: "@motebit/desktop",
    test: "src/__tests__/sync-refresh-socket.test.ts",
    only: true,
    red: "desktop answers sealed commands announces sealed_commands, and a sealed answer carries no Medical text and opens for the request",
  },
  {
    name: "web: sealed_commands not announced",
    edits: [
      {
        file: "apps/web/src/web-app.ts",
        from: "      credentialSource: syncCredentialSource,\n      capabilities: [DeviceCapability.HttpMcp, AGENT_COMMAND_SEALED_CAPABILITY],",
        to: "      credentialSource: syncCredentialSource,\n      capabilities: [DeviceCapability.HttpMcp],",
      },
      {
        file: "apps/web/src/web-app.ts",
        from: "            authToken: freshToken,\n            capabilities: [DeviceCapability.HttpMcp, AGENT_COMMAND_SEALED_CAPABILITY],",
        to: "            authToken: freshToken,\n            capabilities: [DeviceCapability.HttpMcp],",
      },
    ],
    pkg: "@motebit/web",
    test: "src/__tests__/sync-refresh-socket.test.ts",
    only: true,
    red: "web answers sealed commands announces sealed_commands; a sealed answer carries no Medical text and opens for the request",
  },
  {
    name: "spatial: sealed_commands not announced",
    edits: [
      {
        file: "apps/spatial/src/sync-controller.ts",
        from: "          authToken,\n          capabilities: [DeviceCapability.HttpMcp, AGENT_COMMAND_SEALED_CAPABILITY],",
        to: "          authToken,\n          capabilities: [DeviceCapability.HttpMcp],",
      },
      {
        file: "apps/spatial/src/sync-controller.ts",
        from: "                authToken: freshToken,\n                capabilities: [DeviceCapability.HttpMcp, AGENT_COMMAND_SEALED_CAPABILITY],",
        to: "                authToken: freshToken,\n                capabilities: [DeviceCapability.HttpMcp],",
      },
    ],
    pkg: "@motebit/spatial",
    test: "src/__tests__/sync-refresh-socket.test.ts",
    only: true,
    red: "spatial answers sealed commands announces sealed_commands; a sealed answer carries no Medical text and opens for the request",
  },
  {
    name: "mobile: sealed_commands not announced",
    edits: [
      {
        file: "apps/mobile/src/sync-controller.ts",
        from: "        // Answers sealed commands (spec/signed-request-envelope-v1.md §11).\n        AGENT_COMMAND_SEALED_CAPABILITY,\n",
        to: "",
      },
    ],
    pkg: "@motebit/mobile",
    test: "src/__tests__/sealed-commands-responder.test.ts",
    red: "mobile answers sealed commands announces sealed_commands; a sealed answer carries no Medical text and opens for the request",
  },

  // ── (d) the keyless CLI ──
  {
    name: "CLI: the socket built without the sync key",
    edits: SOCKET_PREDICATE,
    pkg: "motebit",
    test: "src/__tests__/relay-sync-socket.test.ts",
    only: true,
    red: "deviceSyncCredentialSource with no SYNC key there is no socket at all — a keyless daemon holds nothing open",
  },
  {
    name: "CLI: the keyless daemon's socket built (a remote command would be delivered to a deaf socket)",
    edits: SOCKET_PREDICATE,
    pkg: "motebit",
    test: T_KEYLESS,
    only: true,
    red: "keyless daemon: no socket, so a remote command is 'nothing delivered' no socket is built, the relay holds no connection, and a sealed halt answers 404 — nothing delivered",
  },
  {
    name: "CLI gate: a sync transport built outside the encKey predicate",
    edits: SOCKET_PREDICATE,
    command: ["pnpm", "exec", "tsx", "scripts/check-cli-keyed-sync.ts"],
    redMarker: "are built where a missing sync key would not stop them",
  },
  {
    name: "CLI gate: a raw WebSocketEventStoreAdapter constructed outside the keyed factory",
    edits: [
      {
        file: "apps/cli/src/daemon-relay-sync.ts",
        from: 'import { PlanSyncEngine } from "@motebit/sync-engine";',
        to: 'import { PlanSyncEngine, WebSocketEventStoreAdapter } from "@motebit/sync-engine";\nexport const rawSocket = (): WebSocketEventStoreAdapter =>\n  new WebSocketEventStoreAdapter({ url: "ws://relay.invalid", motebitId: "m" });',
      },
    ],
    command: ["pnpm", "exec", "tsx", "scripts/check-cli-keyed-sync.ts"],
    redMarker: "are built where a missing sync key would not stop them",
  },
  {
    name: "CLI: the event transport built without the sync key (the daemons' reader)",
    edits: TRANSPORT_PREDICATE,
    pkg: "motebit",
    test: "src/__tests__/relay-event-transport-928.test.ts",
    only: true,
    red: "the daemons' relay event transport without the sync key there is NO transport — never a raw one",
  },
  {
    name: "CLI: the event transport built without the sync key (the REPL's reader)",
    edits: TRANSPORT_PREDICATE,
    pkg: "motebit",
    test: "src/__tests__/repl-sync-928.test.ts",
    only: true,
    red: "REPL event remote (createReplEventRemote, what createRuntime connects) without a key there is NO remote — the session stays local, nothing is sent",
  },
  {
    name: "CLI: the plan remote built without the sync key",
    edits: [
      {
        file: SOCK,
        from: "): EncryptedPlanSyncAdapter | null {\n  if (!opts.encKey) return null;\n",
        to: "): EncryptedPlanSyncAdapter | null {\n",
      },
      {
        file: SOCK,
        from: "  return new EncryptedPlanSyncAdapter({ inner: http, key: opts.encKey });",
        to: "  return new EncryptedPlanSyncAdapter({ inner: http, key: opts.encKey ?? new Uint8Array(32) });",
      },
    ],
    pkg: "motebit",
    test: T_KEYLESS,
    only: true,
    red: "keyless CLI: each sync site builds nothing the plan and conversation remotes are null without the sync key",
  },
  {
    name: "CLI: REPL /sync runs with a keyless session",
    edits: [
      {
        file: SLASH,
        from: "      if (repl != null && !repl.privateKeyBytes) {",
        to: "      if (repl != null && !repl.privateKeyBytes && (false as boolean)) {",
      },
    ],
    pkg: "motebit",
    test: T_KEYLESS,
    only: true,
    red: "keyless CLI: each sync site builds nothing REPL `/sync` with a keyless session: prints the line, sends nothing",
  },
  // ── review round: M1, L1, L2, P1 ──
  {
    name: "CLI run: sealed_commands not announced on its socket",
    edits: [
      {
        file: "apps/cli/src/daemon.ts",
        from: "        // §11); the relay routes a sealed request only to a peer saying so.\n        AGENT_COMMAND_SEALED_CAPABILITY,\n",
        to: "        // §11); the relay routes a sealed request only to a peer saying so.\n",
      },
    ],
    pkg: "motebit",
    test: "src/__tests__/daemon-sealed-capability.test.ts",
    only: true,
    red: "the daemons announce sealed_commands on the socket they open motebit run",
  },
  {
    name: "CLI serve: sealed_commands not announced on its socket",
    edits: [
      {
        file: "apps/cli/src/daemon.ts",
        from: "            DeviceCapability.UnattendedRuntime,\n            AGENT_COMMAND_SEALED_CAPABILITY,\n",
        to: "            DeviceCapability.UnattendedRuntime,\n",
      },
    ],
    pkg: "motebit",
    test: "src/__tests__/daemon-sealed-capability.test.ts",
    only: true,
    red: "the daemons announce sealed_commands on the socket they open motebit serve",
  },
  {
    name: "relay: args:null beside sealed_args refused (disagrees with the responder)",
    edits: [
      {
        file: ROUTE,
        from: "    if (sealedArgs !== undefined && body.args !== undefined && body.args !== null) {",
        to: "    if (sealedArgs !== undefined && body.args !== undefined) {",
      },
    ],
    pkg: "@motebit/relay",
    test: T_RELAY,
    red: "the relay accepts, verifies and forwards sealed_args `args: null` beside sealed_args is absent — accepted, as the responder reads it",
  },
  {
    name: "runtime: the responder's command key left unzeroed",
    edits: [
      {
        file: FRAME,
        from: "      // The key is this frame's alone: zeroed on every path, a throw included.\n      commandKey.fill(0);\n",
        to: "",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_FRAME,
    red: "answerAgentCommandFrame — the command key is zeroed on every path when sealing the answer throws",
  },
  {
    name: "encryption: the requester's key left unzeroed when signing throws",
    edits: [
      {
        file: SEAL,
        from: "    // A failed seal or signature leaves no key behind.\n    dispose();\n",
        to: "",
      },
    ],
    pkg: "@motebit/encryption",
    test: "src/__tests__/command-seal-dispose.test.ts",
    red: "prepareAgentCommandRequest — the command-frame key is zeroed on every path when signing throws",
  },
  {
    name: "desktop: no replay guard",
    edits: [
      {
        file: "apps/desktop/src/sync-controller.ts",
        from: "            checkReplay: (sig) => this.commandReplay.check(sig),",
        to: "            checkReplay: () => ({ accepted: true }),",
      },
    ],
    pkg: "@motebit/desktop",
    test: "src/__tests__/sync-refresh-socket.test.ts",
    only: true,
    red: "desktop answers sealed commands the same sealed frame delivered twice: the second is refused as a replay",
  },
  {
    name: "web: no replay guard",
    edits: [
      {
        file: "apps/web/src/web-app.ts",
        from: "            checkReplay: (sig) => this.commandReplay.check(sig),",
        to: "            checkReplay: () => ({ accepted: true }),",
      },
    ],
    pkg: "@motebit/web",
    test: "src/__tests__/sync-refresh-socket.test.ts",
    only: true,
    red: "web answers sealed commands the same sealed frame delivered twice: the second is refused as a replay",
  },
  {
    name: "spatial: no replay guard",
    edits: [
      {
        file: "apps/spatial/src/sync-controller.ts",
        from: "              checkReplay: (sig) => this.commandReplay.check(sig),",
        to: "              checkReplay: () => ({ accepted: true }),",
      },
    ],
    pkg: "@motebit/spatial",
    test: "src/__tests__/sync-refresh-socket.test.ts",
    only: true,
    red: "spatial answers sealed commands the same sealed frame delivered twice: the second is refused as a replay",
  },
  {
    name: "mobile: no replay guard",
    edits: [
      {
        file: "apps/mobile/src/sync-controller.ts",
        from: "              checkReplay: (sig) => this.commandReplay.check(sig),",
        to: "              checkReplay: () => ({ accepted: true }),",
      },
    ],
    pkg: "@motebit/mobile",
    test: "src/__tests__/sealed-commands-responder.test.ts",
    red: "mobile answers sealed commands the same sealed frame delivered twice: the second is refused as a replay",
  },
  // ── delta review: the replay key is the canonical signature ──
  {
    name: "runtime: replay keyed on the raw signature string (trailing == passes as new)",
    edits: [
      {
        file: FRAME,
        from: "    if (!deps.checkReplay(agentCommandReplayKey(envelope)).accepted) {",
        to: "    if (!deps.checkReplay(envelope.signature).accepted) {",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_FRAME,
    red: "answerAgentCommandFrame — a re-spelled signature is the same envelope trailing == => replay, and the verb runs once",
  },
  {
    name: "runtime: replay keyed on the raw signature string (a changed last character passes as new)",
    edits: [
      {
        file: FRAME,
        from: "    if (!deps.checkReplay(agentCommandReplayKey(envelope)).accepted) {",
        to: "    if (!deps.checkReplay(envelope.signature).accepted) {",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_FRAME,
    red: "answerAgentCommandFrame — a re-spelled signature is the same envelope a changed last character => replay, and the verb runs once",
  },
  {
    name: "runtime: replay keyed on the raw signature string (embedded whitespace passes as new)",
    edits: [
      {
        file: FRAME,
        from: "    if (!deps.checkReplay(agentCommandReplayKey(envelope)).accepted) {",
        to: "    if (!deps.checkReplay(envelope.signature).accepted) {",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_FRAME,
    red: "answerAgentCommandFrame — a re-spelled signature is the same envelope embedded whitespace => replay, and the verb runs once",
  },
];

void runTampers(TAMPERS, { root: ROOT });
