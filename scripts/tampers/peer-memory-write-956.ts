/**
 * Tamper checks for #956 PR-1 — the governed peer-memory write
 * (`MotebitRuntime.storePeerMemory`) and its doors. Each entry removes one
 * piece of the fix and must turn a BEHAVIOUR test red:
 *
 *   - runtime: the fixed peer floor (D1) swapped back to the owner's governor;
 *     secret rejection off; EPHEMERAL written again (D2); the session tier
 *     ignored (D3 + the stamp); the malformed-sensitivity refusal removed
 *     (D4); the provenance stamp changed; a throwing governor rethrown;
 *   - attached frame: the retired `memory_store` kind accepted again;
 *   - mcp-server adapter: the per-principal text, the empty-args refusal log
 *     (A1), the infrastructure-error catch, the result-shape guard (A2);
 *   - daemon: the attached forwarder's act kind and its result-shape guard;
 *   - end to end: the service path's event log (A1) and the molecule-runner
 *     composition root.
 *
 * The structural half (no other door exists) is check-peer-memory-write-
 * chokepoint and its check-gates-effective probes (a)–(m).
 *
 *   node scripts/tampers/peer-memory-write-956.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const RUNTIME = "packages/runtime/src/motebit-runtime.ts";
const ATTACHED = "packages/runtime/src/attached-surface.ts";
const ADAPTER = "packages/mcp-server/src/index.ts";
const DAEMON = "apps/cli/src/daemon.ts";

const T_STORE = "src/__tests__/store-peer-memory.test.ts";
const T_ATTACHED = "src/__tests__/attached-surface.test.ts";
const T_REFUSAL = "src/__tests__/remember-refusal.test.ts";
const T_DAEMON = "src/__tests__/daemon-peer-memory-956.test.ts";
const T_MOLECULE = "src/__tests__/run-molecule.test.ts";

const STORE = "#956 storePeerMemory — the governed peer write";
const TEXT = "#956 motebit_remember — refusal text by principal and class";
const ATTACH = "#956 attached serve — through a real runtime-host socket";

const TAMPERS: TamperEntry[] = [
  // ── runtime: storePeerMemory ──
  {
    name: "D1: the peer write evaluates under the owner's (swappable) governor",
    edits: [
      {
        file: RUNTIME,
        from: "      decision = this.peerMemoryGovernor.evaluate([candidate])[0];",
        to: "      decision = this.memoryGovernor.evaluate([candidate])[0];",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_STORE,
    red: `${STORE} D1: the owner's relaxed governance never relaxes a peer write (construction and swap)`,
  },
  {
    name: "the peer floor stops rejecting secrets",
    edits: [
      {
        file: RUNTIME,
        from: "    ...DEFAULT_MEMORY_GOVERNANCE,\n    rejectSecrets: true,\n",
        to: "    ...DEFAULT_MEMORY_GOVERNANCE,\n    rejectSecrets: false,\n",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_STORE,
    red: `${STORE} secret-bearing content is refused: no embed, no write, no reason`,
  },
  {
    name: "D2: an EPHEMERAL (injection-capped) decision is written again",
    edits: [
      {
        file: RUNTIME,
        from: "    if (decision === undefined || decision.memoryClass !== MemoryClass.PERSISTENT) {",
        to: "    if (decision === undefined || decision.memoryClass === MemoryClass.REJECTED) {",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_STORE,
    red: `${STORE} D2: injection-flagged content is refused, never stored capped (EPHEMERAL is not written)`,
  },
  {
    name: "D3: the write tier ignores the session tier",
    edits: [
      {
        file: RUNTIME,
        from: "    const writeTier = this.interiorWriteSensitivity();\n    const candidate = {",
        to: "    const writeTier = SensitivityLevel.Personal;\n    const candidate = {",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_STORE,
    red: `${STORE} D3: at the Secret session tier every peer write is refused`,
  },
  {
    name: "D4: a malformed declared sensitivity is floored silently again",
    edits: [
      {
        file: RUNTIME,
        from: '      declaredSensitivity !== undefined &&\n      (typeof declaredSensitivity !== "string" || !isSensitivityLevel(declaredSensitivity))\n',
        to: '      declaredSensitivity === "never-a-tier"\n',
      },
      {
        file: RUNTIME,
        from: "        declaredSensitivity === undefined\n          ? writeTier\n          : maxSensitivity(writeTier, declaredSensitivity),",
        to: "        isSensitivityLevel(declaredSensitivity)\n          ? maxSensitivity(writeTier, declaredSensitivity)\n          : writeTier,",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_STORE,
    red: `${STORE} D4: a malformed declared sensitivity — including the empty string — is an input refusal`,
  },
  {
    name: "provenance is no longer hard-coded peer_agent",
    edits: [
      {
        file: RUNTIME,
        from: '        source: "peer_agent",\n      },\n      embedding,',
        to: '        source: "user_stated",\n      },\n      embedding,',
      },
    ],
    pkg: "@motebit/runtime",
    test: T_STORE,
    red: `${STORE} a benign write is stored at the write tier, confidence 0.7, source peer_agent`,
  },
  {
    name: "a throwing governor is rethrown instead of refused",
    edits: [
      {
        file: RUNTIME,
        from: '    } catch {\n      return { ok: false, refusal: "governance" };\n    }\n    if (decision === undefined',
        to: "    } catch (err) {\n      throw err;\n    }\n    if (decision === undefined",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_STORE,
    red: `${STORE} fails closed when the governor throws or returns no decision`,
  },
  // ── the attached frame ──
  {
    name: "the retired memory_store kind is accepted again",
    edits: [
      {
        file: ATTACHED,
        from: '    case "peer_memory_store": {',
        to: '    case "memory_store":\n    case "peer_memory_store": {',
      },
      {
        file: ATTACHED,
        from: '  "peer_memory_store",\n',
        to: '  "memory_store",\n  "peer_memory_store",\n',
      },
    ],
    pkg: "@motebit/runtime",
    test: T_ATTACHED,
    red: "serve-and-slash kinds #956: the retired memory_store kind is refused as unknown (fail closed across version skew)",
  },
  // ── the motebit_remember adapter ──
  {
    name: "a non-owner reads the owner's refusal text",
    edits: [
      {
        file: ADAPTER,
        from: '                { type: "text" as const, text: owner ? ownerText : FOREIGN_REFUSAL_MESSAGE },',
        to: '                { type: "text" as const, text: ownerText },',
      },
    ],
    pkg: "@motebit/mcp-server",
    test: T_REFUSAL,
    red: `${TEXT} another principal gets FOREIGN_REFUSAL_MESSAGE for a governance refusal`,
  },
  {
    name: "A1: a refused write logs its arguments",
    edits: [
      {
        file: ADAPTER,
        from: '            this.deps.logToolCall("motebit_remember", {}, { ok: false, error: "refused" });',
        to: '            this.deps.logToolCall("motebit_remember", args, { ok: false, error: "refused" });',
      },
    ],
    pkg: "@motebit/mcp-server",
    test: T_REFUSAL,
    red: "#956 A1 — a refused write never logs its content a governance refusal is logged with empty args, ok:false, and no content",
  },
  {
    name: "an infrastructure error escapes the adapter",
    edits: [
      {
        file: ADAPTER,
        from: "            return refuseRemember(\n              `Memory write failed: ${err instanceof Error ? err.message : String(err)}`,\n            );",
        to: "            throw err;",
      },
    ],
    pkg: "@motebit/mcp-server",
    test: T_REFUSAL,
    red: `${TEXT} an infrastructure error reaches the owner as 'Memory write failed: <error>'`,
  },
  {
    name: "the result-shape guard accepts anything that is not ok:true",
    edits: [
      {
        file: ADAPTER,
        from: '  return v["ok"] === false && (v["refusal"] === "governance" || v["refusal"] === "input");',
        to: "  return true;",
      },
    ],
    pkg: "@motebit/mcp-server",
    test: T_REFUSAL,
    red: `${TEXT} a malformed backend result fails closed for the owner`,
  },
  // ── the daemon's attached forwarder ──
  {
    name: "the forwarder sends the retired act kind",
    edits: [
      {
        file: DAEMON,
        from: '      const result: unknown = await client.act("peer_memory_store", {',
        to: '      const result: unknown = await client.act("memory_store", {',
      },
    ],
    pkg: "motebit",
    test: T_DAEMON,
    red: `${ATTACH} Secret tier: the refusal crosses as data and the text is content-free for both principals`,
  },
  {
    name: "the forwarder trusts an unrecognised result",
    edits: [
      {
        file: DAEMON,
        from: '      if (!isPeerMemoryWriteResult(result)) {\n        throw new Error("peer_memory_store: unrecognised result from the coordinator");\n      }\n      return result;',
        to: '      if (result === null) {\n        throw new Error("peer_memory_store: unrecognised result from the coordinator");\n      }\n      return result as never;',
      },
    ],
    pkg: "motebit",
    test: T_DAEMON,
    red: `${ATTACH} a coordinator answering the retired { node_id } shape fails closed`,
  },
  // ── end to end, through the built packages ──
  {
    name: "A1 end to end: the service path's event log keeps a refused secret",
    edits: [
      {
        file: ADAPTER,
        from: '            this.deps.logToolCall("motebit_remember", {}, { ok: false, error: "refused" });',
        to: '            this.deps.logToolCall("motebit_remember", args, { ok: false, error: "refused" });',
      },
    ],
    pkg: "motebit",
    test: T_DAEMON,
    rebuild: ["@motebit/mcp-server"],
    red: "#956 A1 — service path: a refused write never reaches the event log the stranger's secret is absent from every persisted event payload",
  },
  {
    name: "activation: the molecule-runner composition root stores a stranger's secret",
    edits: [
      {
        file: RUNTIME,
        from: "    ...DEFAULT_MEMORY_GOVERNANCE,\n    rejectSecrets: true,\n",
        to: "    ...DEFAULT_MEMORY_GOVERNANCE,\n    rejectSecrets: false,\n",
      },
    ],
    pkg: "@motebit/molecule-runner",
    test: T_MOLECULE,
    rebuild: ["@motebit/runtime"],
    only: true,
    red: "runMolecule #956 activation: the real builder's motebit_remember backend is the governed peer write",
  },
];

void runTampers(TAMPERS, { root: ROOT });
