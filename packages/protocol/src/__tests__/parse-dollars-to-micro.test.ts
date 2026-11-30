/**
 * `parseDollarsToMicro` — an exact decimal-dollar string to integer
 * micro-units, or `null`. The CLI `--budget` ceiling is parsed with it, so a
 * malformed value must come back `null` (refuse), never `NaN` (which a
 * downstream `>` compare reads as "no ceiling").
 */
import { describe, expect, it } from "vitest";
import { parseDollarsToMicro } from "../index.js";

describe("parseDollarsToMicro", () => {
  it("converts exactly, with no float rounding (off by one micro through toMicro(parseFloat))", () => {
    expect(parseDollarsToMicro("8940727984.451137")).toBe(8940727984451137);
    expect(parseDollarsToMicro("8999999999.999999")).toBe(8999999999999999);
    expect(parseDollarsToMicro("0.000001")).toBe(1);
    expect(parseDollarsToMicro("0")).toBe(0);
    expect(parseDollarsToMicro("0.5")).toBe(500000);
    expect(parseDollarsToMicro("5")).toBe(5000000);
    expect(parseDollarsToMicro("9007199254.740991")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("refuses every string outside the grammar or above the safe-integer bound", () => {
    for (const bad of [
      "$5",
      "abc",
      "",
      "-1",
      "+1",
      "1e3",
      "5abc",
      "Infinity",
      "NaN",
      "0.0000001",
      " 5",
      "5\n",
      "5.",
      ".5",
      "0x10",
      "1,000",
      "9007199254.740992",
    ]) {
      expect(parseDollarsToMicro(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});
