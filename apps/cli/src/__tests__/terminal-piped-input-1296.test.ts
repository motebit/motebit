/**
 * #1296: piped input drives the REPL. `printf '/quit\n' | motebit` used to
 * hang: the stdin parser took only `\r` as Enter (a raw-mode terminal's), so
 * a pipe's `\n` never submitted, and end of input rejected the pending read
 * into a no-op handler, so nothing ever exited.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  InputClosedError,
  createTerminalRenderer,
  parseChunk,
  type TerminalEvent,
  type TerminalRenderer,
} from "../terminal.js";

const noEsc = (): void => {};
const returns = (events: TerminalEvent[]): number =>
  events.filter((e) => e.type === "key" && e.key === "return").length;
const parse = (s: string): TerminalEvent[] => parseChunk(Buffer.from(s, "utf-8"), noEsc);

function pipedRenderer(typeahead = true): TerminalRenderer {
  return createTerminalRenderer(
    { write: () => {}, columns: () => 80, isTTY: false },
    { typeahead },
  );
}

function feed(r: TerminalRenderer, s: string): void {
  for (const e of parse(s)) r.handleEvent(e);
}

describe("parseChunk Enter keys (#1296)", () => {
  it("a pipe's \\n is Enter", () => {
    const events = parse("/quit\n");
    expect(returns(events)).toBe(1);
    expect(events.at(-1)).toEqual({ type: "key", key: "return", ctrl: false });
  });

  it("\\r\\n is one Enter, and \\r alone is still Enter", () => {
    expect(returns(parse("a\r\nb\r\n"))).toBe(2);
    expect(returns(parse("c\rd\r"))).toBe(2);
    // Leave the parser's carried state clean for the next test.
    parse("x");
  });

  it("\\r\\n split across two chunks is still one Enter", () => {
    expect(returns(parse("a\r"))).toBe(1);
    expect(returns(parse("\nb"))).toBe(0);
  });

  it("empty lines each submit", () => {
    expect(returns(parse("x\n\n\n"))).toBe(3);
  });
});

describe("renderer: piped typeahead and end of input (#1296)", () => {
  it("lines that arrive before the read is active are delivered in order", async () => {
    const r = pipedRenderer();
    feed(r, "hello\n/quit\n");
    await expect(r.readInput("you> ")).resolves.toBe("hello");
    await expect(r.readInput("you> ")).resolves.toBe("/quit");
  });

  it("without typeahead (a terminal) keystrokes outside a read are dropped, as before", async () => {
    const r = pipedRenderer(false);
    feed(r, "lost\n");
    const read = r.readInput("you> ");
    feed(r, "kept\n");
    await expect(read).resolves.toBe("kept");
  });

  it("end of input rejects the active read with InputClosedError", async () => {
    const r = pipedRenderer();
    const read = r.readInput("you> ");
    r.endOfInput();
    await expect(read).rejects.toBeInstanceOf(InputClosedError);
  });

  it("after end of input, queued lines drain first, then every read rejects", async () => {
    const r = pipedRenderer();
    feed(r, "one\n");
    r.endOfInput();
    await expect(r.readInput("you> ")).resolves.toBe("one");
    await expect(r.readInput("you> ")).rejects.toBeInstanceOf(InputClosedError);
    await expect(r.readInput("you> ")).rejects.toBeInstanceOf(InputClosedError);
  });

  it("a final line with no trailing newline is submitted at end of input", async () => {
    const r = pipedRenderer();
    feed(r, "/quit");
    r.endOfInput();
    await expect(r.readInput("you> ")).resolves.toBe("/quit");
  });
});

// A real child over the real process.stdin wiring (initTerminal). The child
// holds a live interval, so it ends only through `/quit` or end of input.
const CHILD = join(import.meta.dirname, "helpers", "piped-repl-child.ts");

function runPiped(
  input: string,
  opts: { end: boolean },
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
      stdio: ["pipe", "ignore", "pipe"],
      cwd: join(import.meta.dirname, "..", ".."),
    });
    let stderr = "";
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf-8")));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child did not exit; stderr so far:\n${stderr}`));
    }, 20_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
    child.stdin.write(input);
    if (opts.end) child.stdin.end();
  });
}

describe("piped REPL process (#1296)", () => {
  it("printf '/quit\\n' | repl exits through /quit (stdin left open)", async () => {
    const { code, stderr } = await runPiped("/quit\n", { end: false });
    expect(code).toBe(0);
    expect(stderr).toContain("QUIT");
  });

  it("every piped line is read, then /quit exits", async () => {
    const { code, stderr } = await runPiped("a\r\nb\n/quit\n", { end: true });
    expect(code).toBe(0);
    expect(stderr.split("\n").filter((l) => l !== "")).toEqual(["LINE:a", "LINE:b", "QUIT"]);
  });

  it("end of input with no /quit ends the REPL", async () => {
    const { code, stderr } = await runPiped("hello\n", { end: true });
    expect(code).toBe(0);
    expect(stderr.split("\n").filter((l) => l !== "")).toEqual(["LINE:hello", "CLOSED"]);
  });
});

describe("the coordinator REPL exits on end of input (#1296)", () => {
  it("index.ts routes InputClosedError from readInput to the /quit exit path", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8");
    expect(src).toMatch(/if \(err instanceof InputClosedError\) void exitRepl\(\);/);
    // /quit and end of input share one exit: Goodbye, shutdown, process.exit.
    expect(src).toMatch(/if \(isExitInput\(trimmed\)\) \{\s*await exitRepl\(\);/);
  });
});
