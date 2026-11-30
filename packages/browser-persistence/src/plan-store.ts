import type { PlanStoreAdapter, PlanStepRelayRecord, PlanStepRelayStore } from "@motebit/planner";
import type { Plan, PlanStep } from "@motebit/sdk";
import { StepStatus, PlanStatus } from "@motebit/sdk";
import { idbRequest } from "./idb.js";

/**
 * IDB-backed PlanStore with preload+cache pattern.
 *
 * PlanStoreAdapter has sync methods but IDB is async.
 * Preload all plans/steps into Maps at bootstrap, then serve sync reads
 * from cache with write-through to IDB (fire-and-forget).
 */
export class IdbPlanStore implements PlanStoreAdapter, PlanStepRelayStore {
  private _plans = new Map<string, Plan>();
  private _steps = new Map<string, PlanStep>();
  /** The step relay table (`plan_step_relays`, v10), cached like the steps. */
  private _stepRelays = new Map<string, PlanStepRelayRecord>();
  private _goalIndex = new Map<string, string>(); // goalId -> planId

  constructor(private db: IDBDatabase) {}

  /** Preload all plans + steps for a motebit into cache. Call before runtime construction. */
  async preload(motebitId: string): Promise<void> {
    const tx = this.db.transaction(["plans", "plan_steps", "plan_step_relays"], "readonly");
    const planStore = tx.objectStore("plans");
    const stepStore = tx.objectStore("plan_steps");
    const relayStore = tx.objectStore("plan_step_relays");

    const planIndex = planStore.index("motebit_id");
    const allPlans = (await idbRequest(planIndex.getAll(motebitId))) as Plan[];

    for (const plan of allPlans) {
      this._plans.set(plan.plan_id, plan);
      this._goalIndex.set(plan.goal_id, plan.plan_id);

      const stepIndex = stepStore.index("plan_id");
      const steps = (await idbRequest(stepIndex.getAll(plan.plan_id))) as PlanStep[];
      for (const step of steps) {
        this._steps.set(step.step_id, step);
      }
    }

    const relays = (await idbRequest(relayStore.getAll())) as PlanStepRelayRecord[];
    for (const r of relays) {
      if (this._steps.has(r.step_id)) this._stepRelays.set(r.step_id, r);
    }
  }

  /** The relay a delegated step was first submitted to, or null (no row). */
  getStepRelay(stepId: string): PlanStepRelayRecord | null {
    const r = this._stepRelays.get(stepId);
    return r ? { ...r } : null;
  }

  /**
   * Insert-if-absent, in the cache and in IDB (`add` refuses an existing
   * key): a row is never replaced with another relay.
   */
  recordStepRelay(record: PlanStepRelayRecord): void {
    if (this._stepRelays.has(record.step_id)) return;
    this._stepRelays.set(record.step_id, { ...record });
    const tx = this.db.transaction("plan_step_relays", "readwrite");
    const req = tx.objectStore("plan_step_relays").add({ ...record });
    // An existing row in IDB (another tab wrote it first) stays as it is.
    req.onerror = (e) => e.preventDefault();
  }

  /**
   * A first submission's Running transition and its relay row in ONE
   * IndexedDB transaction over both stores, so IDB commits both or neither:
   * it never holds a Running step without its row (which would hold the
   * step, and block its goal, forever). Insert-if-absent for the row.
   *
   * Atomic between the two stores, NOT durable before the submit: both
   * writes land in the in-memory cache synchronously, the engine's read-back
   * reads that cache, and the transaction commits fire-and-forget — so the
   * POST can leave before IDB commits. Cost: a tab that closes after the
   * POST and before the commit reloads a Pending step with no row, whose
   * paid task nothing here then knows of; a later run may submit it again
   * (under the same idempotency key, which the relay dedupes only inside
   * its window). Main has the same exposure.
   */
  startStepUnderRelay(
    stepId: string,
    updates: Partial<PlanStep>,
    record: PlanStepRelayRecord,
  ): void {
    const existing = this._steps.get(stepId);
    if (!existing) return;
    const updated = { ...existing, ...updates };
    this._steps.set(stepId, updated);
    const writeRow = !this._stepRelays.has(record.step_id);
    if (writeRow) this._stepRelays.set(record.step_id, { ...record });
    const tx = this.db.transaction(["plan_steps", "plan_step_relays"], "readwrite");
    if (writeRow) {
      const req = tx.objectStore("plan_step_relays").add({ ...record });
      // An existing row in IDB stays as it is; the step update still commits.
      req.onerror = (e) => e.preventDefault();
    }
    tx.objectStore("plan_steps").put({ ...updated });
  }

  savePlan(plan: Plan): void {
    // A plan saved without a stamp (a sync import — the stamp is local)
    // keeps the stamp already on record; it is never erased.
    const sensitivity = plan.sensitivity ?? this._plans.get(plan.plan_id)?.sensitivity;
    const stored: Plan = sensitivity != null ? { ...plan, sensitivity } : { ...plan };
    this._plans.set(plan.plan_id, stored);
    this._goalIndex.set(plan.goal_id, plan.plan_id);
    const tx = this.db.transaction("plans", "readwrite");
    tx.objectStore("plans").put({ ...stored });
  }

  getPlan(planId: string): Plan | null {
    const p = this._plans.get(planId);
    return p ? { ...p } : null;
  }

  getPlanForGoal(goalId: string): Plan | null {
    const planId = this._goalIndex.get(goalId);
    if (planId == null) return null;
    return this.getPlan(planId);
  }

  updatePlan(planId: string, updates: Partial<Plan>): void {
    const existing = this._plans.get(planId);
    if (!existing) return;
    const updated = { ...existing, ...updates };
    this._plans.set(planId, updated);
    if (updates.goal_id != null) {
      this._goalIndex.set(updates.goal_id, planId);
    }
    const tx = this.db.transaction("plans", "readwrite");
    tx.objectStore("plans").put({ ...updated });
  }

  saveStep(step: PlanStep): void {
    this._steps.set(step.step_id, { ...step });
    const tx = this.db.transaction("plan_steps", "readwrite");
    tx.objectStore("plan_steps").put({ ...step });
  }

  getStep(stepId: string): PlanStep | null {
    const s = this._steps.get(stepId);
    return s ? { ...s } : null;
  }

  getStepsForPlan(planId: string): PlanStep[] {
    const result: PlanStep[] = [];
    for (const step of this._steps.values()) {
      if (step.plan_id === planId) result.push({ ...step });
    }
    return result.sort((a, b) => a.ordinal - b.ordinal);
  }

  updateStep(stepId: string, updates: Partial<PlanStep>): void {
    const existing = this._steps.get(stepId);
    if (!existing) return;
    const updated = { ...existing, ...updates };
    this._steps.set(stepId, updated);
    const tx = this.db.transaction("plan_steps", "readwrite");
    tx.objectStore("plan_steps").put({ ...updated });
  }

  getNextPendingStep(planId: string): PlanStep | null {
    const steps = this.getStepsForPlan(planId);
    return steps.find((s) => s.status === StepStatus.Pending) ?? null;
  }

  listActivePlans(motebitId: string): Plan[] {
    const result: Plan[] = [];
    for (const plan of this._plans.values()) {
      if (plan.motebit_id === motebitId && plan.status === PlanStatus.Active) {
        result.push({ ...plan });
      }
    }
    return result;
  }

  /** List all plans for a motebit (any status). Used by plan sync. */
  listAllPlans(motebitId: string): Plan[] {
    const result: Plan[] = [];
    for (const plan of this._plans.values()) {
      if (plan.motebit_id === motebitId) {
        result.push({ ...plan });
      }
    }
    return result;
  }
}
