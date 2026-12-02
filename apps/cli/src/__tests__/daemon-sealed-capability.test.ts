/**
 * `motebit run` and `motebit serve` ANNOUNCE `sealed_commands`
 * (spec/signed-request-envelope-v1.md §11.5) — read from the socket each
 * real daemon opens, not from a harness that adds it.
 *
 * The relay routes a sealed request only to a peer announcing it, and
 * otherwise answers "device needs update". A daemon that answers sealed
 * commands but stops saying so is unreachable for every updated requester,
 * and the multi-runtime harness cannot see that: it announces the
 * capability itself. So each daemon runs here as a subprocess against a
 * fake relay, and the test reads the `capabilities` query of the socket it
 * opened.
 */
import { vi } from "vitest";

await vi.hoisted(async () => {
  // CONFIG_DIR is read at module load: nothing here reads the developer's ~/.motebit.
  const fs = await import("node:fs");
  const os = await import("node:os");
  const p = await import("node:path");
  process.env["MOTEBIT_CONFIG_DIR"] = fs.mkdtempSync(p.join(os.tmpdir(), "mb-sealed-cap-"));
  for (const k of ["MOTEBIT_SYNC_URL", "MOTEBIT_API_TOKEN", "MOTEBIT_SYNC_TOKEN", "PROBE_OUT"])
    delete process.env[k];
});

import { describe, expect, it } from "vitest";
import { controlRow, site } from "./operator-token.probe.js";

/** The capabilities a socket URL announced. */
function announced(url: string): string[] {
  const caps = new URL(url, "ws://relay.test").searchParams.get("capabilities");
  return caps == null ? [] : caps.split(",");
}

describe("the daemons announce sealed_commands on the socket they open", () => {
  it.each([
    ["motebit run", "run WebSocket first frame (key, no device id)"],
    ["motebit serve", "serve WebSocket first frame (key, no device id)"],
  ])(
    "%s",
    async (_label, siteId) => {
      const o = await controlRow(site(siteId));
      expect(o.socketUrls.length, o.output).toBeGreaterThan(0);
      for (const url of o.socketUrls) {
        expect(announced(url), o.output).toContain("sealed_commands");
      }
    },
    120_000,
  );
});
