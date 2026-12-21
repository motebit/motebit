/**
 * Consent questions are answered by the person at the keyboard, never by a
 * pipe (#1296 review). Every y/n consent read in the CLI — the REPL's
 * approval prompt (`askQuestion`, terminal.ts) and the subcommand prompts
 * read through readline (`motebit sync retire|clear-intent`, `motebit
 * migrate depart --waive`, `motebit skills run`, and the `motebit seed`
 * "written down" acknowledgment) — answers no without
 * reading when stdin is not a terminal. Each of those subcommands keeps its
 * explicit non-interactive door where it already had one (`--yes`,
 * `--auto-approve`); nothing reads a "y" from a script.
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
