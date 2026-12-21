/**
 * The daemon's served-task receipt bearer (#827, #836 review): a configured
 * master token first — a relay with device auth off refuses device tokens on
 * the result route, and main's master bearer worked there — else a minted
 * `task:result`. Desktop already orders them this way (SyncController
 * serving bearer tests); `motebit run` and `motebit serve` both route through
 * this helper.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { postTaskResult, taskResultBearer } from "../task-result-bearer.js";

describe("taskResultBearer", () => {
  it("prefers a configured master token and does not mint", async () => {
    const mint = vi.fn(async () => "minted:task:result");
    expect(await taskResultBearer({ masterToken: "MASTER", mintTaskResult: mint })).toBe("MASTER");
    expect(mint).not.toHaveBeenCalled();
  });

  it("mints task:result when no master token is configured", async () => {
    const mint = vi.fn(async () => "minted:task:result");
    expect(await taskResultBearer({ masterToken: undefined, mintTaskResult: mint })).toBe(
      "minted:task:result",
    );
    expect(await taskResultBearer({ masterToken: "", mintTaskResult: mint })).toBe(
      "minted:task:result",
    );
  });

  it("returns null with neither", async () => {
    expect(await taskResultBearer({ masterToken: null, mintTaskResult: null })).toBeNull();
  });

  it("both daemon receipt posts (run and serve) go through it", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "daemon.ts"), "utf8");
    expect(src.match(/await taskResultBearer\(\{/g)?.length).toBe(2);
    expect(src.match(/masterToken: operator\?\.token,/g)?.length).toBe(2);
  });

  it("both daemon receipt posts send through postTaskResult, never a hand-built header (#1300)", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "daemon.ts"), "utf8");
    expect(src.match(/await postTaskResult\(\{/g)?.length).toBe(2);
    expect(src).not.toMatch(/Bearer \$\{resultToken\}/);
  });
});

describe("postTaskResult (#1300)", () => {
  const receipt = { task_id: "t-1", status: "completed" };

  it("never sends `Bearer null`: with no bearer it skips the post and says why", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 200 }));
    for (const bearer of [null, ""]) {
      const out = await postTaskResult({
        resultUrl: "http://relay.invalid/agent/m/task/t-1/result",
        receipt,
        bearer,
        fetchImpl,
      });
      expect(out.posted).toBe(false);
      if (!out.posted) expect(out.reason).toMatch(/no credential/);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("posts the receipt with the bearer when there is one", async () => {
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(null, { status: 202 }),
    );
    const out = await postTaskResult({
      resultUrl: "http://relay.invalid/agent/m/task/t-1/result",
      receipt,
      bearer: "TOKEN",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out).toEqual({ posted: true, status: 202 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const init = fetchImpl.mock.calls[0]![1]!;
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer TOKEN");
    expect(init.body).toBe(JSON.stringify(receipt));
  });
});
