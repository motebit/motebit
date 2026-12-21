/**
 * The singleton wiring over process.stdin, on a TERMINAL (#1296 review).
 *
 * terminal-piped-input-1296.test.ts pins `parseChunk` and the renderer with
 * the TTY/pipe choice passed in. These tests drive the real `initTerminal`
 * wiring through a fake stdin whose `isTTY` is true, so the two places that
 * read `process.stdin.isTTY` are pinned where they are made:
 *   - `onStdinData` must parse a terminal's bytes as a terminal (piped=false),
 *     so Ctrl+J (\n) is part of the line, as on main;
 *   - the shared renderer's typeahead must be off on a terminal, so keys
 *     typed while no prompt is up are dropped, as on main.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { destroyTerminal, initTerminal, readInput } from "../terminal.js";

class FakeTtyStdin extends EventEmitter {
  isTTY = true;
  setRawMode(): this {
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
}

describe("terminal wiring on a TTY stdin (#1296 review)", () => {
  let stdin: FakeTtyStdin;
  const origStdin = process.stdin;
  const origWrite = process.stdout.write.bind(process.stdout);

  beforeEach(() => {
    stdin = new FakeTtyStdin();
    Object.defineProperty(process, "stdin", { configurable: true, value: stdin });
    Object.defineProperty(process.stdout, "write", {
      configurable: true,
      value: (() => true) as typeof process.stdout.write,
    });
    initTerminal();
  });

  afterEach(() => {
    destroyTerminal();
    Object.defineProperty(process, "stdin", { configurable: true, value: origStdin });
    Object.defineProperty(process.stdout, "write", { configurable: true, value: origWrite });
  });

  it('a TTY\'s "ab\\ncd\\r" through onStdinData is ONE line "abcd"', async () => {
    const line = readInput("you> ");
    stdin.emit("data", Buffer.from("ab\ncd\r", "utf-8"));
    await expect(line).resolves.toBe("abcd");
  });

  it("keys typed on a TTY while no prompt is up are not replayed into the next read", async () => {
    stdin.emit("data", Buffer.from("x\r", "utf-8"));
    const line = readInput("you> ");
    stdin.emit("data", Buffer.from("y\r", "utf-8"));
    await expect(line).resolves.toBe("y");
  });
});
