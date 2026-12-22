/**
 * A pipe never answers a y/n consent question (#1296 review).
 *
 * SCOPE — y/n consent reads, and only these five:
 *   - the REPL's `Allow? (y/n)` approval prompt (`askQuestion`, terminal.ts);
 *   - `askYesNo` in subcommands/sync.ts (`motebit sync retire|clear-intent`;
 *     the non-interactive door is `--yes`);
 *   - `confirmWaiver` in subcommands/migrate.ts (`motebit migrate depart
 *     --waive`; it has no non-interactive door, so a piped run cancels);
 *   - `promptYesNo` in subcommands/skills.ts (`motebit skills run`; the
 *     non-interactive door is `--auto-approve` / `MOTEBIT_AUTO_APPROVE=1`);
 *   - the "written down" acknowledgment in subcommands/seed.ts (a piped run
 *     records nothing).
 * Each answers no without reading when stdin is not a terminal.
 *
 * The callers of `askQuestion` are stream.ts and attached-repl.ts.
 *
 * OUT OF SCOPE, deliberately: type-to-confirm gates, such as `motebit
 * restore`'s "Type REPLACE IDENTITY to continue". A pipe can still type
 * that phrase, as on main. Changing it changes who may replace an identity
 * and needs its own design, which is tracked separately from this file.
 * Passphrase prompts are secrets, not consent, and are out of scope too.
 * The stdin readers out of scope, by file: subcommands/restore.ts
 * (`askVisible`, type-to-confirm, plus its passphrase), and the passphrase
 * reads in identity.ts, subcommands/rotate.ts, subcommands/attest.ts,
 * subcommands/export.ts and subcommands/skills.ts (the unlock prompt).
 *
 * `__tests__/consent-scope.test.ts` scans every non-test source file for
 * stdin reads and y/n prompts and fails on any not accounted for here.
 */
/** What the CLI prints when a consent question cannot be asked. */
export const NON_INTERACTIVE_CONSENT_LINE =
  "  Approval needs an interactive terminal; stdin is not one, so the answer is no.";

/**
 * True when a consent question may be asked on `stdin`. When it may not,
 * prints why (to stderr) and the caller answers no.
 */
export function consentReadable(
  stdin: { isTTY?: boolean } = process.stdin,
  warn: (line: string) => void = (line) => console.error(line),
): boolean {
  if (stdin.isTTY === true) return true;
  warn(NON_INTERACTIVE_CONSENT_LINE);
  return false;
}
