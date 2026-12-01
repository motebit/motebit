/**
 * Which registered `settlement_address` the relay may PAY (device-authority
 * containment increment 1, M3 — design §2).
 *
 * A paired device's own key could write the register `settlement_address`,
 * and with no provenance the relay could not tell that write from the
 * identity's own. So an address is honoured only when it is
 *
 *   - `deriveSolanaAddress(holder)` — the identity key's own wallet (the
 *     derived rung of settlement-authority-binding), or
 *   - HOLDER-WRITTEN: `agent_registry.settlement_address_by_holder = 1`, set
 *     only by an identity-class write (sweep-config, or a register whose
 *     bearer is the holder — migration v62).
 *
 * The one test, at all three places that pay a settlement address:
 *
 *   - the sweep (sweep.ts) skips a row that fails it;
 *   - local P2P admission (tasks.ts) treats a failing address as absent, so
 *     the proof must pay the holder's derived address — and a worker with no
 *     holder is refused (`worker_has_no_identity_key`: its registry key, the
 *     only other key a derived address could come from, a device may have
 *     written);
 *   - the payer binding (`GET …/p2p-eligibility`, agents.ts) serves `{}`, and
 *     the payer refuses with `worker_settlement_unbound`.
 */
import type { DatabaseDriver } from "@motebit/persistence";
import { isDerivedSettlementBinding } from "@motebit/wallet-solana";
import { holderKeyOf } from "./identity-keys.js";

/**
 * Whether `address`, registered for `motebitId` with provenance flag
 * `byHolder`, is a destination the relay may pay.
 */
export function settlementAddressHonoured(
  db: DatabaseDriver,
  motebitId: string,
  address: string | null | undefined,
  byHolder: number | boolean | null | undefined,
): boolean {
  if (address == null || address === "") return false;
  if (byHolder === 1 || byHolder === true) return true;
  const holder = holderKeyOf(db, motebitId);
  return holder !== null && isDerivedSettlementBinding(address, holder.toLowerCase());
}

/** The registered address the relay may pay for `motebitId`, else null. */
export function honouredSettlementAddress(db: DatabaseDriver, motebitId: string): string | null {
  const row = db
    .prepare(
      "SELECT settlement_address, settlement_address_by_holder FROM agent_registry WHERE motebit_id = ?",
    )
    .get(motebitId) as
    { settlement_address: string | null; settlement_address_by_holder: number | null } | undefined;
  if (row == null) return null;
  return settlementAddressHonoured(
    db,
    motebitId,
    row.settlement_address,
    row.settlement_address_by_holder,
  )
    ? row.settlement_address
    : null;
}
