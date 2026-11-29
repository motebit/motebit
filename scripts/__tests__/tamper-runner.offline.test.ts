/**
 * The tamper runner's network fence for corepack: a slot's HOME is fresh,
 * so without this corepack downloads pnpm into it. The slot keeps the
 * caller's corepack cache and may never use the network.
 */
import { describe, expect, it } from "vitest";
import { offlineCorepackEnv } from "../lib/tamper-runner";

describe("tamper-runner offlineCorepackEnv", () => {
  it("keeps an explicit COREPACK_HOME and disables the network", () => {
    expect(offlineCorepackEnv({ HOME: "/h", COREPACK_HOME: "/c" })).toEqual({
      COREPACK_HOME: "/c",
      COREPACK_ENABLE_NETWORK: "0",
    });
  });

  it("defaults COREPACK_HOME to the caller's ~/.cache/node/corepack, never the slot's HOME", () => {
    expect(offlineCorepackEnv({ HOME: "/users/me" })).toEqual({
      COREPACK_HOME: "/users/me/.cache/node/corepack",
      COREPACK_ENABLE_NETWORK: "0",
    });
  });

  it("disables the network even when the caller had it on", () => {
    expect(
      offlineCorepackEnv({ HOME: "/h", COREPACK_ENABLE_NETWORK: "1" }).COREPACK_ENABLE_NETWORK,
    ).toBe("0");
  });
});
