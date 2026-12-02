/**
 * Service Listing & Market query routes.
 */

import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { MotebitDatabase } from "@motebit/persistence";
import { asMotebitId, asListingId } from "@motebit/sdk";
import { parsePositiveMicro } from "@motebit/protocol";
import { graphRankCandidates } from "@motebit/market";
import type { TaskRouter } from "./task-routing.js";
import { fromMicro } from "./accounts.js";
import { CALLER_KEY_CLASS, requireIdentityClassFor } from "./key-class.js";

export interface ListingsDeps {
  app: Hono;
  moteDb: MotebitDatabase;
  taskRouter: TaskRouter;
}

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The refusal message for an out-of-range listing claim, or null when every present claim is in range. */
export function listingClaimRefusal(body: {
  sla?: { max_latency_ms?: unknown; availability_guarantee?: unknown } | null;
  regulatory_risk?: unknown;
}): string | null {
  const lat = body.sla?.max_latency_ms;
  if (lat != null && !(isFiniteNumber(lat) && lat > 0)) {
    return "sla.max_latency_ms must be a finite number of milliseconds greater than 0";
  }
  const avail = body.sla?.availability_guarantee;
  if (avail != null && !(isFiniteNumber(avail) && avail >= 0 && avail <= 1)) {
    return "sla.availability_guarantee must be a finite fraction in [0, 1]";
  }
  const risk = body.regulatory_risk;
  if (risk != null && !(isFiniteNumber(risk) && risk >= 0)) {
    return "regulatory_risk must be a finite number in [0, ∞)";
  }
  return null;
}

export function registerListingsRoutes(deps: ListingsDeps): void {
  const { app, moteDb, taskRouter } = deps;

  /** @spec motebit/delegation@1.0 */

  app.post("/api/v1/agents/:motebitId/listing", async (c) => {
    const motebitId = asMotebitId(c.req.param("motebitId"));
    const callerMotebitId = c.get("callerMotebitId" as never) as string | undefined;
    if (callerMotebitId && callerMotebitId !== motebitId) {
      throw new HTTPException(403, { message: "Cannot modify another agent's listing" });
    }
    // The listing names where buyers pay (`pay_to_address`): an identity act
    // (device-authority containment, key-class.ts).
    requireIdentityClassFor(c, moteDb.db, motebitId);
    const body = await c.req.json<{
      capabilities?: string[];
      pricing?: Array<{ capability: string; unit_cost: number; currency: string; per: string }>;
      sla?: { max_latency_ms?: number; availability_guarantee?: number };
      description?: string;
      pay_to_address?: string;
      regulatory_risk?: number;
    }>();

    // A listed unit_cost is a DOLLAR price every paid delegation converts with
    // `toMicro`. Validate the converted value: 0 (free) or at least 1 micro.
    // A positive sub-micro price (1e-7) rounds to 0 and would make a "paid"
    // listing settle as free; negative and non-finite prices are nonsense.
    if (body.pricing != null) {
      if (!Array.isArray(body.pricing)) {
        throw new HTTPException(400, { message: "pricing must be an array" });
      }
      for (const p of body.pricing as Array<{ capability?: unknown; unit_cost?: unknown }>) {
        const cost = p?.unit_cost;
        if (cost !== undefined && cost !== 0 && parsePositiveMicro(cost) === null) {
          throw new HTTPException(400, {
            message: `pricing unit_cost for "${String(p?.capability)}" must be 0 or a finite number of at least 0.000001 USD (1 micro-unit)`,
          });
        }
      }
    }

    // Self-declared SLA / risk claims are stored and shown as unverified
    // claims and never ranked (@motebit/market UNVERIFIED_LISTING_CLAIMS_NOTE —
    // containment under arc A's default-deny principle). What is stored must
    // still be sane: availability a fraction in [0, 1] and regulatory risk in
    // [0, ∞) (the published ranges, spec/schemas agent-service-listing), and
    // latency a positive number of ms — a bound this relay chose, stricter
    // than the published schema, which gives max_latency_ms no bound.
    // Non-finite and out-of-range values refuse before the old listing is
    // replaced.
    const claimRefusal = listingClaimRefusal(body);
    if (claimRefusal) throw new HTTPException(400, { message: claimRefusal });

    const now = Date.now();
    moteDb.db.prepare("DELETE FROM relay_service_listings WHERE motebit_id = ?").run(motebitId);

    const listingId = asListingId(`ls-${crypto.randomUUID()}`);
    moteDb.db
      .prepare(
        `INSERT INTO relay_service_listings
         (listing_id, motebit_id, capabilities, pricing, sla_max_latency_ms, sla_availability, description, pay_to_address, regulatory_risk, updated_at, pay_to_by_holder)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        listingId,
        motebitId,
        JSON.stringify(body.capabilities ?? []),
        JSON.stringify(body.pricing ?? []),
        body.sla?.max_latency_ms ?? 5000,
        body.sla?.availability_guarantee ?? 0.99,
        body.description ?? "",
        body.pay_to_address ?? null,
        body.regulatory_risk ?? null,
        now,
        // Provenance (M3): the identity key wrote this `pay_to_address`.
        // Served as `pay_to_address_verified`; the operator's write is not.
        body.pay_to_address != null && c.get(CALLER_KEY_CLASS) === "identity" ? 1 : 0,
      );

    return c.json({ listing_id: listingId, updated_at: now }, 200);
  });

  /** @spec motebit/delegation@1.0 */

  app.get("/api/v1/agents/:motebitId/listing", (c) => {
    const motebitId = asMotebitId(c.req.param("motebitId"));
    const row = moteDb.db
      .prepare(`SELECT * FROM relay_service_listings WHERE motebit_id = ?`)
      .get(motebitId) as Record<string, unknown> | undefined;

    if (!row) {
      throw new HTTPException(404, { message: "No service listing found" });
    }

    return c.json({
      listing_id: row.listing_id,
      motebit_id: row.motebit_id,
      capabilities: JSON.parse(row.capabilities as string) as string[],
      pricing: JSON.parse(row.pricing as string) as unknown[],
      sla: {
        max_latency_ms: row.sla_max_latency_ms,
        availability_guarantee: row.sla_availability,
      },
      description: row.description,
      updated_at: row.updated_at,
    });
  });

  /** @internal */

  app.get("/api/v1/market/revenue", (c) => {
    const days = Math.min(parseInt(c.req.query("days") ?? "30", 10) || 30, 365);
    const since = Date.now() - days * 86_400_000;

    const totals = moteDb.db
      .prepare(
        `SELECT
           COUNT(*) AS settlement_count,
           COALESCE(SUM(amount_settled), 0) AS total_settled,
           COALESCE(SUM(platform_fee), 0) AS total_platform_fees,
           COALESCE(SUM(amount_settled + platform_fee), 0) AS total_gross_volume
         FROM relay_settlements
         WHERE settled_at >= ?`,
      )
      .get(since) as {
      settlement_count: number;
      total_settled: number;
      total_platform_fees: number;
      total_gross_volume: number;
    };

    const daily = moteDb.db
      .prepare(
        `SELECT
           (settled_at / 86400000) AS day_epoch,
           COUNT(*) AS count,
           COALESCE(SUM(platform_fee), 0) AS fees,
           COALESCE(SUM(amount_settled + platform_fee), 0) AS volume
         FROM relay_settlements
         WHERE settled_at >= ?
         GROUP BY day_epoch
         ORDER BY day_epoch`,
      )
      .all(since) as Array<{ day_epoch: number; count: number; fees: number; volume: number }>;

    return c.json({
      period_days: days,
      settlement_count: totals.settlement_count,
      total_settled: fromMicro(totals.total_settled),
      total_platform_fees: fromMicro(totals.total_platform_fees),
      total_gross_volume: fromMicro(totals.total_gross_volume),
      daily: daily.map((d) => ({
        date: new Date(d.day_epoch * 86_400_000).toISOString().slice(0, 10),
        settlement_count: d.count,
        platform_fees: fromMicro(d.fees),
        gross_volume: fromMicro(d.volume),
      })),
    });
  });

  /** @internal */

  app.get("/api/v1/market/candidates", (c) => {
    const capability = c.req.query("capability");
    const maxBudgetStr = c.req.query("max_budget");
    const limitStr = c.req.query("limit");
    const limit = Math.min(Math.max(parseInt(limitStr ?? "20", 10) || 20, 1), 100);
    const maxBudget = maxBudgetStr ? parseFloat(maxBudgetStr) : undefined;

    const { profiles, requirements } = taskRouter.buildCandidateProfiles(
      capability ?? undefined,
      maxBudget,
      limit,
    );

    const explorationStr = c.req.query("exploration_drive");
    const explorationWeight =
      explorationStr != null ? Math.max(0, Math.min(1, parseFloat(explorationStr))) : undefined;
    const peerEdges = taskRouter.fetchPeerEdges();
    const ranked = graphRankCandidates(asMotebitId("relay"), profiles, requirements, {
      explorationWeight,
      peerEdges,
    });

    return c.json({
      candidates: ranked.map((score) => {
        const profile = profiles.find((p) => p.motebit_id === score.motebit_id);
        return {
          motebit_id: score.motebit_id,
          composite: score.composite,
          sub_scores: score.sub_scores,
          selected: score.selected,
          capabilities: profile?.listing?.capabilities ?? [],
          pricing: profile?.listing?.pricing ?? [],
          sla: profile?.listing?.sla ?? null,
          description: profile?.listing?.description ?? "",
          is_online: profile?.is_online ?? false,
          latency_stats: profile?.latency_stats ?? null,
          endpoint_url: profile?.endpoint_url ?? null,
          pay_to_address: profile?.listing?.pay_to_address ?? null,
          // Device-authority containment (M3): the identity key wrote it.
          // A sovereign pay-forward adapter must refuse an unverified one.
          pay_to_address_verified: profile?.listing?.pay_to_address_verified === true,
        };
      }),
    });
  });
}
