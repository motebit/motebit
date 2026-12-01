/**
 * Device authority containment, increment 1 — which KEY a relay route
 * demands of a signed bearer token.
 *
 * `verifySignedTokenForDevice` (auth.ts) checks a token against the device
 * row its `did` names, else the agent-registry fallback. It never asked what
 * CLASS of key verified it, so a token signed by a paired device's own key
 * (a wallet-warning device, a failed transfer, a stolen non-seed key)
 * withdrew the identity's balance, wrote its listing's `pay_to` and its
 * register `settlement_address` (design
 * device-authority-containment-2026-11-30 rev 4.2, §0).
 *
 * Two key classes a verified token can achieve:
 *
 *   - `identity` — the key it verified under IS the identity's holder
 *     (`identity_keys`, #703), compared case-folded (a legacy uppercase
 *     holder spelling still matches its own lowercased token key);
 *   - `device`   — any other key the relay verifies (today's rule).
 *
 * Four route classes (§1):
 *
 *   - `ID`        — only an `identity`-class token passes;
 *   - `SIG`       — a signed body is the authority; the bearer is `device`;
 *   - `DEV`       — `device` (everything else the relay accepts);
 *   - `not_relay` — the relay never accepts the audience.
 *
 * The class is decided per AUDIENCE (an exhaustive `Record<TokenAudience, …>`,
 * so a new audience is a compile error until classified) and refined per ROUTE
 * (the sub-table below, keyed by a `RELAY_ROUTE_AUDIENCES` row). A
 * (method, path) the table does not resolve is `ID` — fail closed.
 */
import {
  RELAY_PUBLIC_ROUTES,
  RELAY_ROUTE_AUDIENCES,
  type RelayRouteAudience,
  type TokenAudience,
} from "@motebit/protocol";
import { OPERATOR_PRESENTED, type AuthEvent } from "./auth-events.js";
import type { DatabaseDriver } from "@motebit/persistence";
import { RelayError } from "./errors.js";
import { holderKeyOf } from "./identity-keys.js";

/** The class of key a verified token achieved. */
export type KeyClass = "identity" | "device";

/** The class a route demands (§1). */
export type RouteKeyClass = "ID" | "SIG" | "DEV" | "not_relay";

/** The two refusals (§1), each 403 and recorded in the auth-event log. */
export const IDENTITY_KEY_REQUIRED = "identity_key_required";
export const NO_IDENTITY_KEY_ON_FILE = "no_identity_key_on_file";
export type IdentityClassRefusal = typeof IDENTITY_KEY_REQUIRED | typeof NO_IDENTITY_KEY_ON_FILE;

export function isIdentityClassRefusal(reason: string): reason is IdentityClassRefusal {
  return reason === IDENTITY_KEY_REQUIRED || reason === NO_IDENTITY_KEY_ON_FILE;
}

/**
 * Every audience, classified. Exhaustive by type: adding a `TokenAudience`
 * without a class here is a compile error.
 */
export const AUDIENCE_KEY_CLASS: Readonly<Record<TokenAudience, RouteKeyClass>> = Object.freeze({
  sync: "DEV",
  "device:auth": "DEV",
  pair: "not_relay",
  "rotate-key": "SIG",
  "push:register": "DEV",
  // Priced submission demands the identity key in the handler (§3), before
  // any x402 settle or P2P payer read; a free submission stays DEV.
  "task:submit": "DEV",
  "task:query": "DEV",
  "task:result": "DEV",
  "task:dispatch": "not_relay",
  "admin:query": "DEV",
  proposal: "DEV",
  "receipts:read": "DEV",
  "market:listing": "DEV",
  "market:query": "DEV",
  credentials: "DEV",
  "credentials:present": "DEV",
  "account:balance": "DEV",
  "account:deposit": "not_relay",
  "account:withdraw": "ID",
  "account:withdrawals": "DEV",
  // Checkout and the subscription owner routes (cancel / resubscribe).
  "account:checkout": "ID",
  // DEV until increment 2 (the device spend cap) ships.
  "proxy:token": "DEV",
  "browser-sandbox-grant": "DEV",
  "browser-sandbox": "not_relay",
  "runtime:attach": "not_relay",
  "mcp:call": "not_relay",
});

const A = "/api/v1/agents/:motebitId";

/**
 * The per-route refinement: a `RELAY_ROUTE_AUDIENCES` row (method + path
 * pattern, exactly as the table spells it) whose class differs from its
 * audience's. Every key must name a row of the table (the conformance test
 * proves it).
 */
export const ROUTE_KEY_CLASS: Readonly<Record<string, RouteKeyClass>> = Object.freeze({
  // ID — the money and identity routes (§1).
  [`PATCH ${A}/sweep-config`]: "ID",
  [`POST ${A}/listing`]: "ID",
  [`POST ${A}/revoke`]: "ID",
  [`POST ${A}/revoke-credential`]: "ID",
  [`POST ${A}/migrate/depart`]: "ID",
  "DELETE /api/v1/agents/deregister": "ID",
  // Operator-only at the handler; ID if a device token ever reaches them.
  [`POST ${A}/revoke-listing`]: "ID",
  [`POST ${A}/restore-listing`]: "ID",
  "POST /pairing/:pairingId/approve": "ID",
  // SIG — a signed body is the authority; the bearer is checked as DEV.
  [`POST ${A}/command`]: "SIG",
  [`POST ${A}/bond`]: "SIG",
  [`POST ${A}/migrate`]: "SIG",
  [`POST ${A}/approvals/:approvalId/vote`]: "SIG",
  [`POST ${A}/roster`]: "SIG",
});

function segments(path: string): string[] {
  const q = path.search(/[?#]/);
  const bare = q === -1 ? path : path.slice(0, q);
  return bare.split("/").filter((s) => s.length > 0);
}

/** Literal segments matched, or -1 (the same rule as `relayRouteAudience`). */
function specificity(pattern: string, path: string): number {
  const p = segments(pattern);
  const s = segments(path);
  if (p.length !== s.length) return -1;
  let literals = 0;
  for (let i = 0; i < p.length; i++) {
    const want = p[i]!;
    if (want.startsWith(":")) continue;
    if (want !== s[i]) return -1;
    literals++;
  }
  return literals;
}

/** The `RELAY_ROUTE_AUDIENCES` row a request resolves to, or undefined. */
export function resolveRelayRoute(method: string, path: string): RelayRouteAudience | undefined {
  const upper = method.toUpperCase();
  const m = upper === "HEAD" ? "GET" : upper;
  for (const pub of RELAY_PUBLIC_ROUTES) {
    if (pub.method === m && specificity(pub.path, path) >= 0) return undefined;
  }
  let best: RelayRouteAudience | undefined;
  let bestScore = -1;
  for (const entry of RELAY_ROUTE_AUDIENCES) {
    if (entry.method !== m) continue;
    const score = specificity(entry.path, path);
    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}

/** A table row's class: its sub-table entry, else its audience's. */
export function rowKeyClass(row: RelayRouteAudience): RouteKeyClass {
  return ROUTE_KEY_CLASS[`${row.method} ${row.path}`] ?? AUDIENCE_KEY_CLASS[row.audience];
}

/**
 * The key class a request must present. Unresolved ⇒ `identity` (fail
 * closed, §1); `not_relay` resolving here is a table defect ⇒ `identity`.
 */
export function requiredKeyClass(method: string, path: string): KeyClass {
  const row = resolveRelayRoute(method, path);
  if (row === undefined) return "identity";
  const cls = rowKeyClass(row);
  return cls === "SIG" || cls === "DEV" ? "device" : "identity";
}

/** The class a verified key achieved: the holder's, compared case-folded. */
export function achievedKeyClass(verifiedKey: string, holder: string | null): KeyClass {
  return holder !== null && verifiedKey.toLowerCase() === holder.toLowerCase()
    ? "identity"
    : "device";
}

/** The slice of a Hono context the handler checks read. */
export interface RequestLike {
  get(key: never): unknown;
  req: { method: string; path: string; header(name: string): string | undefined };
}

/** The per-request slot both auth layers set to the class the token achieved. */
export const CALLER_KEY_CLASS = "authCallerKeyClass" as never;

/** The per-request slot naming why the identity class was refused (set by the auth layers). */
export const CALLER_HOLDER_ON_FILE = "authCallerHolderOnFile" as never;

/**
 * A handler's own check on an ID-class act: the auth layer set
 * `identity`, or the operator's master token authenticated the request.
 * Anything else — including the class left UNSET with no operator mark —
 * is refused 403 and recorded (§1).
 */
export function requireIdentityClass(
  c: RequestLike,
  record: ((event: AuthEvent) => void) | undefined,
  holderOnFile: boolean,
): void {
  if (c.get(CALLER_KEY_CLASS) === "identity") return;
  if (c.get(CALLER_KEY_CLASS) == null && c.get(OPERATOR_PRESENTED) === true) return;
  const reason = holderOnFile ? IDENTITY_KEY_REQUIRED : NO_IDENTITY_KEY_ON_FILE;
  const caller = c.get("callerMotebitId" as never) as string | undefined;
  record?.({
    kind: "agent_token_rejected",
    method: c.req.method,
    path: c.req.path,
    motebitId: caller ?? null,
    reason,
    correlationId: c.req.header("x-correlation-id") ?? null,
  });
  throw identityClassError(reason);
}

/** `requireIdentityClass` with the holder read from `db` for `motebitId`. */
export function requireIdentityClassFor(
  c: RequestLike,
  db: DatabaseDriver,
  motebitId: string,
  record?: (event: AuthEvent) => void,
): void {
  requireIdentityClass(c, record, holderKeyOf(db, motebitId) !== null);
}

/** The 403 an identity-class refusal answers; `code` is the refusal itself. */
export class IdentityClassError extends RelayError {
  constructor(readonly reason: IdentityClassRefusal) {
    super(
      reason,
      reason === IDENTITY_KEY_REQUIRED
        ? `${IDENTITY_KEY_REQUIRED}: this act requires a token signed by the identity key; a device's own key cannot perform it`
        : `${NO_IDENTITY_KEY_ON_FILE}: this identity has no identity key on file, so no token can perform this act (the operator path remains)`,
      403,
    );
    this.name = "IdentityClassError";
  }
}

export function identityClassError(reason: IdentityClassRefusal): IdentityClassError {
  return new IdentityClassError(reason);
}
