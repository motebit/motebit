/**
 * Child process for terminal-piped-input-1296.test.ts: the REPL's read loop
 * over the REAL stdin wiring (`initTerminal` → parseChunk → renderer), the
 * way `index.ts` drives it — `/quit` exits, end of input exits. A live
 * interval stands in for the REPL's open handles (relay sockets, MCP), so
 * the child only ends through one of those two paths, never by the event
 * loop draining.
 */
import {
  InputClosedError,
  askQuestion,
  destroyTerminal,
  initTerminal,
  readInput,
} from "../../terminal.js";

const keepAlive = setInterval(() => {}, 1_000);

function done(marker: string): void {
  clearInterval(keepAlive);
  destroyTerminal();
  process.stderr.write(`${marker}\n`);
  process.exit(0);
}

function next(): void {
  readInput("you> ").then(
    (line) => {
      if (line.trim() === "/quit") return done("QUIT");
      if (line.trim() === "/ask") {
        // The approval prompt, as stream.ts asks it.
        void askQuestion("Allow? (y/n) ").then((answer) => {
          process.stderr.write(`ANSWER:${answer}\n`);
          setTimeout(next, 5);
        });
        return;
      }
      process.stderr.write(`LINE:${line}\n`);
      // The REPL hands the line to an async handler before prompting again.
      setTimeout(next, 5);
    },
    (err: unknown) => {
      if (err instanceof InputClosedError) done("CLOSED");
      else done(`ERROR:${String(err)}`);
    },
  );
}

initTerminal();
next();
