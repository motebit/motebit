/**
 * The tamper runner's network fence for corepack: a slot's HOME is fresh,
 * so without this corepack downloads pnpm into it. Every child the runner
 * spawns through pnpm (a slot's test run, its own workspace lookup) keeps
 * the caller's corepack cache and may never use the network.
 */
import { execFileSync as realExecFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const spawned: Array<{ cmd: string; env: NodeJS.ProcessEnv | undefined }> = [];
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (cmd: string, args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      if (cmd === "pnpm") {
        spawned.push({ cmd, env: opts?.env });
        // The lookup prints the package dir: answer without running pnpm.
        return `${join(ROOT, "packages", "planner")}\n`;
      }
      return (actual.execFileSync as typeof realExecFileSync)(cmd, args, opts as never);
    },
  };
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

import {
  makePlanCanary,
  offlineCorepackEnv,
  packageLookupEnv,
  slotEnvCanary,
} from "../lib/tamper-runner";

vi.setConfig({ testTimeout: 60_000 });

describe("tamper-runner offlineCorepackEnv", () => {
  it("keeps an explicit COREPACK_HOME and disables the network", () => {
    expect(offlineCorepackEnv({ HOME: "/h", COREPACK_HOME: "/c", XDG_CACHE_HOME: "/x" })).toEqual({
      COREPACK_HOME: "/c",
      COREPACK_ENABLE_NETWORK: "0",
    });
  });

  it("unset COREPACK_HOME: $XDG_CACHE_HOME/node/corepack first", () => {
    expect(
      offlineCorepackEnv({ HOME: "/h", XDG_CACHE_HOME: "/xdg", LOCALAPPDATA: "/lad" })
        .COREPACK_HOME,
    ).toBe("/xdg/node/corepack");
  });

  it("then $LOCALAPPDATA/node/corepack", () => {
    expect(offlineCorepackEnv({ HOME: "/h", LOCALAPPDATA: "/lad" }).COREPACK_HOME).toBe(
      "/lad/node/corepack",
    );
  });

  it("then the caller's ~/.cache/node/corepack", () => {
    expect(offlineCorepackEnv({ HOME: "/users/me" }).COREPACK_HOME).toBe(
      "/users/me/.cache/node/corepack",
    );
  });

  it("disables the network even when the caller had it on", () => {
    expect(
      offlineCorepackEnv({ HOME: "/h", COREPACK_ENABLE_NETWORK: "1" }).COREPACK_ENABLE_NETWORK,
    ).toBe("0");
  });
});

describe("tamper-runner applies the fence where it spawns", () => {
  it("a slot's child env: the caller's corepack cache (never the slot's HOME) and no network", () => {
    // A caller with no corepack settings of its own (inside a tamper slot
    // the ambient env already carries the fence, which would mask a slotEnv
    // that drops it): the fence must come from slotEnv itself.
    const keys = [
      "COREPACK_HOME",
      "COREPACK_ENABLE_NETWORK",
      "XDG_CACHE_HOME",
      "LOCALAPPDATA",
      "HOME",
    ];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) delete process.env[k];
      process.env.HOME = "/caller-home";
      const env = slotEnvCanary({ tmp: "/slot/tmp", home: "/slot/home", token: "t" });
      expect(env.HOME).toBe("/slot/home");
      expect(env.COREPACK_ENABLE_NETWORK).toBe("0");
      expect(env.COREPACK_HOME).toBe("/caller-home/.cache/node/corepack");
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it("the runner's workspace lookup env carries the fence", () => {
    expect(packageLookupEnv({ HOME: "/h", PATH: "/bin" })).toMatchObject({
      PATH: "/bin",
      COREPACK_HOME: "/h/.cache/node/corepack",
      COREPACK_ENABLE_NETWORK: "0",
    });
  });

  it("makePlan's pnpm lookup is spawned with that env", () => {
    // Same reasoning as the slotEnv test: scrub the caller's corepack settings
    // so a lookup that spawns with the ambient env (or no fence) goes red.
    const keys = [
      "COREPACK_HOME",
      "COREPACK_ENABLE_NETWORK",
      "XDG_CACHE_HOME",
      "LOCALAPPDATA",
      "HOME",
    ];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) delete process.env[k];
      process.env.HOME = "/caller-home";
      spawned.length = 0;
      const plan = makePlanCanary(ROOT, ["@motebit/planner"]);
      expect(plan.pkgDirs.get("@motebit/planner")).toBe("packages/planner");
      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.env?.COREPACK_ENABLE_NETWORK).toBe("0");
      expect(spawned[0]!.env?.COREPACK_HOME).toBe("/caller-home/.cache/node/corepack");
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
});
