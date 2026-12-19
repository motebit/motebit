/**
 * #923 straddle census (design rev 7.1 §4.6, PR 3a-0). Read-only.
 *
 *   node dist/scripts/straddle-census.js      (inside the relay machine)
 *
 * PR 3a's workflow step must invoke it by ABSOLUTE path
 * (`node /app/dist/scripts/straddle-census.js`): an SSH session's working
 * directory is not the image's WORKDIR. It also relies on `MOTEBIT_DB_PATH`
 * being present in that session's environment (the image sets it with ENV);
 * without it the census refuses (exit 1), it never guesses a path.
 *
 * Prints `{ db_path, total_rows, blocking_count, blocking: [{ task_id, state }] }`
 * and exits 0, or prints the reason on stderr and exits 1 with nothing on
 * stdout. The logic and its guards are `src/straddle-census.ts`; this file
 * only binds the real environment and the read-only open.
 *
 * Built by `scripts/tsconfig.json` to `dist/scripts/`. The imports below name
 * `../<module>.js`: in the image that is `dist/<module>.js`, the relay's own
 * compiled module; at compile time `rootDirs` maps it to `src/<module>.ts`.
 */
import { relayEnv } from "../env.js";
import { straddleCensusMain } from "../straddle-census.js";
import { openRelayDbReadOnly } from "./straddle-census-open.js";

process.exitCode = straddleCensusMain({
  env: relayEnv(),
  open: openRelayDbReadOnly,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
